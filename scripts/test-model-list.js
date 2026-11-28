/*
 * 模型面板（ModelList）的「加载中 / 成功 / 失败」三态验收
 *
 *   node scripts/test-model-list.js
 *
 * 用户报的现象：
 *   聊天里那枚模型按钮一点，只要 `model:get` 或 `model:catalog` 任一条 IPC 失败，
 *   界面就**永久**停在「正在读取提供方…」——「刷新」又被 busy 禁着，
 *   只能关掉浮层重开；而且分不出"还在读"和"读坏了"。
 *
 * 这条测试盯六件事（真 React + 真组件 + 真 DOM，只 mock 掉三条 IPC）：
 *
 *   1. 开局：两条 IPC 各发一次，显示加载中，「刷新」禁用。
 *   2. get 失败 + catalog 失败 → 失败态：加载指示消失、出现「读取失败：」与可点的「重试」，
 *      **不显示「还没有可用的提供方」**（空列表不许冒充"没有提供方"）。
 *   3. 点「重试」→ 两条 IPC 都真的重发一次，重试期间回到加载中、错误提示收起。
 *   4. 重试成功 → 列表画出来、错误消失、「刷新」恢复可点。
 *   5. 已有一份列表之后再让 catalog 失败 → **列表不清空**（保留已知），
 *      而 get 这一次的成功结果照常应用（选中的那一行 is-on 挪到新的那条）。
 *   6. 全程一次 `api.model.set` 都不许有 —— 这条路径只是读，不能悄悄改会话模型。
 *
 * 为什么用离屏 Electron 而不是 react-test-renderer：仓库里没那依赖，
 * 渲染层的既有验收（test-chat-renderer / test-file-ref-picker）都是这套路子。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const electronName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
  : process.platform === 'win32' ? 'electron.exe' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronName);
/* 产物落在系统临时目录：不当成仓库里的文件，也不弄脏 .gitignore */
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-model-list-'));

/** 一份给出两个模型的提供方目录 */
const PROVIDERS = [
  {
    key: 'P',
    label: 'Provider',
    api: 'openai',
    baseUrl: 'http://127.0.0.1:1',
    hasKey: true,
    builtin: true,
    models: [
      { id: 'm1', name: 'M1' },
      { id: 'm2', name: 'M2' },
    ],
  },
];

/* ── 页面那一层 mock：两条 IPC 各留一条在飞的请求，按调用顺序手动兑现 ── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__mock = {
    calls: [],
    sets: 0,
    push(kind, arg) {
      return new Promise((resolve, reject) => {
        window.__mock.calls.push({ kind, arg, resolve, reject, done: false });
      });
    },
    /** 兑现**最近一次**还没回的同 kind 请求 */
    settleLast(kind, ok, payload) {
      for (let i = window.__mock.calls.length - 1; i >= 0; i -= 1) {
        const c = window.__mock.calls[i];
        if (c.kind !== kind || c.done) continue;
        c.done = true;
        if (ok) c.resolve(payload); else c.reject(new Error(payload));
        return i;
      }
      throw new Error('没有在飞的请求：' + kind);
    },
    count(kind) { return window.__mock.calls.filter(c => c.kind === kind).length; },
    unresolved(kind) { return window.__mock.calls.filter(c => c.kind === kind && !c.done).length; },
  };
  window.__pageErrors = [];
  window.addEventListener('error', e => window.__pageErrors.push(e.message));
  window.addEventListener('unhandledrejection', e => window.__pageErrors.push(String(e.reason)));
  window.ensoul = {
    model: {
      get: panelId => window.__mock.push('get', panelId),
      catalog: () => window.__mock.push('catalog'),
      set: (panelId, patch) => {
        window.__mock.sets += 1;
        return Promise.resolve({ pick: patch.pick || '', provider: '', name: '', hasKey: true, think: patch.think || '' });
      },
    },
    ui: { onLang: () => () => {} },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ModelList } from ${JSON.stringify(path.join(root, 'src/renderer/panel/ModelList.tsx').replace(/\\/g, '/'))};

function Fixture() {
  const anchor = document.getElementById('anchor');
  return <ModelList panelId="panel-test" anchor={anchor} onClose={() => { window.__closed = (window.__closed || 0) + 1; }} />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把步骤真的走一遍 ──────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  const PROVIDERS = __PROVIDERS__;

  app.setName('ensoul-model-list-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  /** 页面里的现状：加载中 / 失败 / 空态 / 可点行 / 刷新按钮 / 有没有写过设置 */
  const STATE = `(() => {
    const notes = [...document.querySelectorAll('.ml-items .ml-note')].map(n => ({
      text: n.textContent || '',
      error: n.classList.contains('is-error'),
    }));
    const rows = [...document.querySelectorAll('.ml-row')].map(b => ({
      name: b.querySelector('.ml-name')?.textContent || '',
      on: b.classList.contains('is-on'),
    }));
    return {
      notes,
      loading: notes.some(n => !n.error && n.text.includes('正在读取提供方')),
      error: notes.some(n => n.error),
      errorText: (notes.find(n => n.error) || {}).text || '',
      empty: notes.some(n => !n.error && n.text.includes('还没有可用的提供方')),
      retry: Boolean(document.querySelector('.ml-note.is-error button')),
      refreshDisabled: Boolean(document.querySelector('.ml-head button')?.disabled),
      rows,
      names: rows.map(r => r.name),
      on: rows.filter(r => r.on).map(r => r.name),
      sets: window.__mock.sets,
      errors: window.__pageErrors || [],
    };
  })()`;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 900, height: 700, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = (script) => win.webContents.executeJavaScript(script);
    for (let i = 0; i < 40; i += 1) {
      if (await x('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await x('Boolean(window.__ready)'), true, 'ModelList 挂上了');
    await delay(80);

    const state = () => x(STATE);
    const waitFor = async (label, fn, ms = 4000) => {
      const end = Date.now() + ms;
      let last = null;
      while (Date.now() < end) {
        last = await state();
        if (fn(last)) return last;
        await delay(40);
      }
      throw new Error('等不到：' + label + ' —— 现状 ' + JSON.stringify(last));
    };
    const clickRetry = () => x(`document.querySelector('.ml-note.is-error button').click()`);
    const clickRefresh = () => x(`document.querySelector('.ml-head button').click()`);
    const resolveGet = (value) => x(`window.__mock.settleLast('get', true, ${JSON.stringify(value)})`);
    const rejectGet = (msg) => x(`window.__mock.settleLast('get', false, ${JSON.stringify(msg)})`);
    const resolveCatalog = (value) => x(`window.__mock.settleLast('catalog', true, ${JSON.stringify(value)})`);
    const rejectCatalog = (msg) => x(`window.__mock.settleLast('catalog', false, ${JSON.stringify(msg)})`);
    const count = (kind) => x(`window.__mock.count(${JSON.stringify(kind)})`);
    const unresolved = (kind) => x(`window.__mock.unresolved(${JSON.stringify(kind)})`);

    const report = { steps: [] };
    const step = async (name, fn) => {
      const value = await fn();
      report.steps.push({ name, value });
      console.log('· ' + name + ' → ' + JSON.stringify(value));
      return value;
    };

    /* ── 1. 开局：两条 IPC 各一次，加载中，刷新禁用 ───────────────────── */
    await step('开局加载中', async () => {
      const s = await state();
      assert.equal(s.loading, true, '该显示「正在读取提供方…」：' + JSON.stringify(s.notes));
      assert.equal(s.error, false, '还没失败，不该有错误分支');
      assert.equal(s.refreshDisabled, true, '加载中「刷新」该禁着');
      assert.equal(s.rows.length, 0, '没拿到目录前不该画任何行');
      assert.equal(await unresolved('get'), 1, 'get 应有且只有一条在飞');
      assert.equal(await unresolved('catalog'), 1, 'catalog 应有且只有一条在飞');
      return { loading: s.loading, refreshDisabled: s.refreshDisabled };
    });

    /* ── 2. 两条都失败：失败态，且不许冒充"没有提供方" ────────────────── */
    await step('两条都失败', async () => {
      await rejectGet('model:get 挂了');
      await rejectCatalog('model:catalog 挂了');
      const s = await waitFor('失败提示', (v) => v.error === true);
      assert.equal(s.loading, false, '失败态不许同时显示加载中');
      assert.equal(s.retry, true, '失败要给「重试」按钮');
      assert.equal(s.empty, false, '失败时不许显示「还没有可用的提供方」：' + JSON.stringify(s.notes));
      assert.equal(s.rows.length, 0, '一条都没读到，就没有可点的行');
      assert.ok(s.errorText.includes('读取失败：'), '失败那句话要带上「读取失败：」：' + s.errorText);
      assert.ok(s.errorText.includes('model:get 挂了'), '两条 IPC 的错都得露面：' + s.errorText);
      return { errorText: s.errorText, retry: s.retry, empty: s.empty };
    });

    /* ── 3. 点「重试」：两条都真的重发，期间回到加载中 ────────────────── */
    await step('重试真的重发', async () => {
      const beforeGet = await count('get');
      const beforeCat = await count('catalog');
      await clickRetry();
      await delay(60);
      const s = await state();
      assert.equal(await count('get'), beforeGet + 1, '重试必须真的再发一次 model:get');
      assert.equal(await count('catalog'), beforeCat + 1, '重试必须真的再发一次 model:catalog');
      assert.equal(s.error, false, '重试期间错误提示收起');
      assert.equal(s.loading, true, '重试期间显示加载中');
      assert.equal(s.refreshDisabled, true, '重试期间刷新禁用');
      return { beforeGet, beforeCat, loading: s.loading };
    });

    /* ── 4. 重试成功：列表画出来、可点 ───────────────────────────────── */
    await step('重试成功', async () => {
      await resolveGet({ pick: 'P::m1', provider: 'P', name: 'M1', hasKey: true, think: '' });
      await resolveCatalog(PROVIDERS);
      const s = await waitFor('列表画出来', (v) => v.names.length === 2 && v.error === false);
      assert.deepEqual(s.names, ['M1', 'M2'], '目录里的两个模型都该在：' + JSON.stringify(s.names));
      assert.deepEqual(s.on, ['M1'], '已选中的那一行要亮起来：' + JSON.stringify(s.on));
      assert.equal(s.loading, false, '成功后不该还挂着加载中');
      assert.equal(s.empty, false, '有目录就不是空态');
      assert.equal(s.refreshDisabled, false, '成功后「刷新」恢复可点');
      return { names: s.names, on: s.on, refreshDisabled: s.refreshDisabled };
    });

    /* ── 5. 已有列表之后再失败：列表保留，get 的成功照样应用 ──────────── */
    await step('已有一份列表后 catalog 失败', async () => {
      await clickRefresh();
      await delay(60);
      assert.equal(await unresolved('get'), 1, '刷新发了 model:get');
      assert.equal(await unresolved('catalog'), 1, '刷新发了 model:catalog');
      // get 成功（换成 m2），catalog 失败 —— 两件事必须各算各的账
      await resolveGet({ pick: 'P::m2', provider: 'P', name: 'M2', hasKey: true, think: '' });
      await rejectCatalog('model:catalog 又挂了');
      const s = await waitFor('保留列表 + 失败提示', (v) => v.error === true);
      assert.deepEqual(s.names, ['M1', 'M2'], '目录读失败不许把已知列表清空：' + JSON.stringify(s.names));
      assert.deepEqual(s.on, ['M2'], 'get 这一次的成功结果照常应用：' + JSON.stringify(s.on));
      assert.equal(s.empty, false, '更不许把保留下来的列表换成「还没有可用的提供方」');
      assert.equal(s.retry, true, '仍然给重试');
      assert.equal(s.loading, false, '此时是在失败态，不是在读');
      return { names: s.names, on: s.on, error: s.errorText.slice(0, 60) };
    });

    /* ── 6. 再重试成功：状态正常，且全程没写过模型设置 ───────────────── */
    await step('再重试成功', async () => {
      await clickRetry();
      await delay(40);
      await resolveGet({ pick: 'P::m2', provider: 'P', name: 'M2', hasKey: true, think: '' });
      await resolveCatalog(PROVIDERS);
      const s = await waitFor('恢复正常', (v) => v.error === false && v.names.length === 2);
      assert.deepEqual(s.on, ['M2'], '选中的仍是 m2');
      assert.equal(s.refreshDisabled, false, '恢复可交互');
      assert.equal(s.sets, 0, '这条路径一个 api.model.set 都不许调（不许隐式写会话模型）');
      assert.deepEqual(s.errors, [], '全程不该有未捕获错误：' + JSON.stringify(s.errors));
      return { names: s.names, on: s.on, sets: s.sets };
    });

    report.ok = true;
    report.totalCalls = { get: await count('get'), catalog: await count('catalog') };
    fs.writeFileSync(resultFile, JSON.stringify(report, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 40000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root")?.innerHTML?.slice(0, 800), errors: window.__pageErrors })').catch(() => null)
      : null;
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
    console.error(error.stack || String(error));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

async function main() {
  assert.ok(fs.existsSync(electron), '隔离的 Electron 运行时必须在（node scripts/ensure-electron.js）');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'model-list-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString().replace('__PROVIDERS__', JSON.stringify(PROVIDERS))})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <style>html,body{margin:0;height:100%;}#anchor{position:fixed;left:40px;top:300px;width:60px;height:24px;}
    .ml-items{max-height:none;} .ml-row::after{content:attr(class);}</style>
    </head><body><div id="anchor"></div><div id="root"></div>
    <script>${mock}</script><script src="bundle.js"></script></body></html>`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], { cwd: box, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json'))
    ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8'))
    : null;
  console.log(output);
  if (!report || !report.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report }, null, 2));
  console.log(JSON.stringify({ ok: true, steps: report.steps.map((s) => s.name), calls: report.totalCalls }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
