/*
 * 「切换工作区后旧文件树回执不许写回新工作区」的组件级验收（tk-tzigtdrb）
 *
 *   node scripts/test-filetree-ws-gen.js
 *
 * 缺陷：切换项目后，尚未完成的旧目录 / 根目录请求回来后
 * 仍然无条件写进 kids 缓存 —— 旧项目的文件名落进新项目的树里（相对路径同名极易误点）；
 * 连续 A→B→A 时第一轮 A 的老请求还可能盖掉最后一轮的数据。
 *
 * 手法与既有渲染层验收一致（离屏 Electron + 真 React + 真 DOM + esbuild 现编译，不新增依赖）。
 * 「可控延迟」怎么造的：把 window.ensoul.fs 的 list / root 换成受控替身 —— 每次请求先记一笔
 * （记下**发起时**是哪一版工作区数据），什么时候兑现由测试脚本按 serve 键放行。
 * 于是"旧工作区的回执晚到"被拉成无限长，切换工作区那一下必定落在它回来之前。
 *
 * 验收各条：
 *   1. A 的根目录与根列表都压着 → 切到 B：界面只出现 B 的名称与条目；
 *   2. 放行 A 的旧回执：树里不出现 A 的文件名；
 *   3. 旧工作区的**子目录**回执晚到：切到新工作区后展开同名目录，拿到的是新工作区的孩子，
 *      老回执到达后也不覆盖；
 *   4. 过滤器扫描的旧回执：切工作区后命中不上屏，查询框已清空、屏上不见旧工作区缓存；
 *   5. 同一 tick 里"切工作区 + 点旧行"：点击门前校验拦下，一个文件都不打开；
 *   6. 连续 A→B→A：第一轮 A 的老请求晚于最后一轮 A 返回 → 不得覆盖最后一轮数据。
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
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-filetree-wsgen-'));

/* ── 页面那一层：受控 fs + 最小 api 面 ───────────────────────────────── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__page = { errors: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  const mk = (name, dir, p) => ({ name, dir, path: p, size: dir ? 0 : 8 });
  window.__fx = {
    /* 此刻"主进程认为"的工作区标签；切换它就是切工作区 */
    root: 'A',
    rootName: { A: 'D:/ws/A', A2: 'D:/ws/A', B: 'D:/ws/B' },
    /* 这一次请求该给哪一版数据（同一个工作区可以有新旧两版，用来验"老盖新"） */
    serve: { A: 'a1', A2: 'a2', B: 'b1' },
    data: {
      a1: {
        '.': [mk('onlyA.txt', false, 'onlyA.txt'), mk('sub', true, 'sub'), mk('shared.txt', false, 'shared.txt')],
        sub: [mk('a-inside.txt', false, 'sub/a-inside.txt')],
      },
      a2: {
        '.': [mk('fresh-A.txt', false, 'fresh-A.txt'), mk('sub', true, 'sub')],
        sub: [mk('a2-inside.txt', false, 'sub/a2-inside.txt')],
      },
      b1: {
        '.': [mk('onlyB.txt', false, 'onlyB.txt'), mk('sub', true, 'sub')],
        sub: [mk('b-inside.txt', false, 'sub/b-inside.txt')],
      },
    },
    log: [],     /* 每次 fs 请求一笔：kind:label:serve:rel */
    opens: [],   /* 任何"打开文件"的尝试（fs.resolve / panel.openFile）都记这儿 */
    wsState: { workspace: 'D:/ws/A', panels: {}, layout: null, floating: [], models: {}, status: {}, commands: [] },
    wsCb: null,
  };

  window.__gate = { on: true, q: [] };
  const push = (rec) => { if (!window.__gate.on) { rec.go(); return; } window.__gate.q.push(rec); };
  /* 放行：sel = 字符串 \`kind:serve:rel\`，或者一个判定函数；返回放行了几笔 */
  window.__gate.release = (sel) => {
    const match = typeof sel === 'function' ? sel : (r) => (\`\${r.kind}:\${r.serve}:\${r.rel}\`) === sel;
    const out = window.__gate.q.filter(match);
    window.__gate.q = window.__gate.q.filter((r) => !out.includes(r));
    out.forEach((r) => r.go());
    return out.length;
  };
  window.__gate.releaseAll = () => window.__gate.release(() => true);
  window.__gate.pending = () => window.__gate.q.map((r) => \`\${r.kind}:\${r.serve}:\${r.rel}\`);
  window.__gate.on = true;

  window.ensoul = {
    mode: 'main',
    workspace: {
      get: async () => window.__fx.wsState,
      onState: (cb) => { window.__fx.wsCb = cb; },
    },
    panel: {
      patch: async () => true, body: async () => null, activate: async () => true, create: async () => null,
      openFile: async (abs) => { window.__fx.opens.push('openFile:' + abs); return true; },
    },
    fs: {
      root: () => {
        const at = window.__fx.root;
        const name = window.__fx.rootName[at];
        window.__fx.log.push('root:' + at);
        return new Promise((res) => push({ kind: 'root', serve: at, rel: '', go: () => res(name) }));
      },
      list: (rel, from) => {
        const at = window.__fx.root;
        const serve = window.__fx.serve[at];
        const body = (window.__fx.data[serve] || {})[String(rel)] || [];
        window.__fx.log.push('list:' + at + ':' + serve + ':' + rel);
        /* 注意：数据在**兑现那一刻**按发起时记下的 serve 取，不会因为中途切工作区而变 */
        return new Promise((res) => push({ kind: 'list', serve, rel: String(rel), go: () => res(body.map((e) => ({ ...e }))) }));
      },
      resolve: async (rel) => { window.__fx.opens.push('resolve:' + rel); return { path: 'D:/ws/' + window.__fx.root + '/' + rel }; },
      read: async () => '', readJson: async () => ({}), write: async () => ({ ok: false }),
    },
    chat: { outbox: async () => ({ queue: [], steer: [] }), onSteer: () => () => {}, onRunning: () => () => {}, onMessage: () => () => {}, stop: async () => true },
    ui: { onLang: () => () => {}, getLang: async () => 'zh', setLang: async () => 'zh' },
    settings: { setFullAccess: async () => true, setPanelMode: async () => true },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { FileTree } from ${JSON.stringify(path.join(root, 'src/renderer/panel/FileTree.tsx').replace(/\\/g, '/'))};

createRoot(document.getElementById('root')).render(<FileTree />);
window.__ready = true;
`;

/* ── Electron 主进程：把验收各条真的走一遍 ──────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-filetree-wsgen-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 900, height: 720, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = (script) => win.webContents.executeJavaScript(script);
    for (let i = 0; i < 80; i += 1) {
      if (await x('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await x('Boolean(window.__ready)'), true, 'FileTree 挂上了');
    await delay(120);

    /* 页面侧的小动作集合 */
    const setGate = (on) => x(`window.__gate.on = ${on ? 'true' : 'false'}; true`);
    const setServe = (label, key) => x(`window.__fx.serve[${JSON.stringify(label)}] = ${JSON.stringify(key)}; true`);
    const releaseServe = (sel) => x(`window.__gate.release(${JSON.stringify(sel)})`);
    const releaseWhere = (fnSource) => x(`window.__gate.release(${fnSource})`);
    const pending = () => x('window.__gate.pending()');
    const switchWs = (label) => x(`(() => {
      window.__fx.root = ${JSON.stringify(label)};
      if (window.__fx.wsCb) window.__fx.wsCb({ ...window.__fx.wsState, workspace: window.__fx.rootName[${JSON.stringify(label)}] });
      return true;
    })()`);
    const clickRow = (name) => x(`(() => {
      const rows = [...document.querySelectorAll('.ft-row')];
      const hit = rows.find((r) => ((r.querySelector('.ft-name') || {}).textContent || '') === ${JSON.stringify(name)});
      if (!hit) return false;
      hit.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);
    /** 同一 tick：切工作区，紧接着点一行（React 还没把新状态刷上屏那一瞬） */
    const switchAndClick = (label, name) => x(`(() => {
      window.__fx.root = ${JSON.stringify(label)};
      if (window.__fx.wsCb) window.__fx.wsCb({ ...window.__fx.wsState, workspace: window.__fx.rootName[${JSON.stringify(label)}] });
      const rows = [...document.querySelectorAll('.ft-row')];
      const hit = rows.find((r) => ((r.querySelector('.ft-name') || {}).textContent || '') === ${JSON.stringify(name)});
      if (!hit) return { clicked: false };
      hit.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return { clicked: true };
    })()`);
    const typeQuery = (text) => x(`(() => {
      const inp = document.querySelector('.ft-filter');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(text)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    const STATE = `(() => {
      const rows = [...document.querySelectorAll('.ft-row')];
      return {
        rows: rows.map((r) => (r.querySelector('.ft-name') || {}).textContent || ''),
        ups: rows.map((r) => ((r.querySelector('.ft-up') || {}).textContent || '')),
        rootLabel: (document.querySelector('.ft-root') || {}).textContent || '',
        rootTitle: (document.querySelector('.ft-root') || {}).title || '',
        filter: (document.querySelector('.ft-filter') || {}).value || '',
        empties: [...document.querySelectorAll('.ft-empty')].map((e) => e.textContent || ''),
        log: window.__fx.log.slice(),
        opens: window.__fx.opens.slice(),
        pending: window.__gate.pending(),
        errors: window.__page.errors,
      };
    })()`;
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

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 0. 挂载（一切都压着）：A 的请求在途，界面还没有条目 ──────────── */
    await step('挂载：A 的根与根列表都还在途', async () => {
      const s = await state();
      assert.deepEqual(s.rows, [], '一个条目都还没有：' + JSON.stringify(s.rows));
      assert.equal(s.rootLabel, '…', '根目录名也还没回来');
      return { rows: s.rows, rootLabel: s.rootLabel, pending: s.pending.length };
    });

    /* ── 1. 切到 B：只出现 B 的名称与条目 ─────────────────────────────── */
    await step('切到 B（A 的回执仍压着）：界面只显示 B', async () => {
      await switchWs('B');
      await delay(80);
      const released = await releaseWhere("(r) => r.serve === 'b1' || r.serve === 'B'");
      const s = await waitFor('B 的条目到位', (v) => v.rows.length >= 2);
      assert.deepEqual([...s.rows].sort(), ['onlyB.txt', 'sub'].sort(), '树里只有 B 的条目：' + JSON.stringify(s.rows));
      assert.equal(/ws\/B/g.test(s.rootTitle), true, '抬头写的是 B 的根目录：' + s.rootTitle);
      assert.match(s.rootLabel, /B/);
      return { rows: s.rows, rootLabel: s.rootLabel, released };
    });

    /* ── 2. 放行 A 的旧回执：树里不出现 A 的文件名 ────────────────────── */
    await step('放行 A 的旧回执：A 的名字一个都不许进树', async () => {
      const left = await pending();
      const released = await releaseWhere("(r) => r.serve === 'A' || r.serve === 'a1'");
      await delay(200);
      const s = await state();
      assert.equal(released > 0, true, 'A 的旧请求确实还在途（否则这条不算验到）：' + JSON.stringify(left));
      assert.equal(s.rows.includes('onlyA.txt'), false, 'A 的文件名不许写回：' + JSON.stringify(s.rows));
      assert.equal(s.rows.includes('shared.txt'), false, '同上（同名相对路径正是误点来源）');
      assert.deepEqual([...s.rows].sort(), ['onlyB.txt', 'sub'].sort(), '树仍是 B 的：' + JSON.stringify(s.rows));
      assert.equal(s.errors.length, 0, '无未捕获错误：' + JSON.stringify(s.errors));
      return { released, rows: s.rows };
    });

    /* ── 3. 旧工作区的子目录回执晚到：不覆盖新工作区的孩子 ───────────── */
    await step('旧子目录回执晚到：展开同名目录拿到的是新工作区的孩子', async () => {
      /* 在 B 里展开 sub：请求压着，先不兑现 */
      assert.equal(await clickRow('sub'), true, 'B 里有 sub');
      await delay(80);
      const before = await pending();
      assert.equal(before.some((k) => k.endsWith(':sub')), true, 'B 的 sub 请求在途：' + JSON.stringify(before));
      /* 切回 A（第二版数据），放行 A 的根与根列表 */
      await setServe('A', 'a2');
      await switchWs('A');
      await delay(80);
      await releaseWhere("(r) => r.serve === 'a2' || r.serve === 'A'");
      const a = await waitFor('A 的条目到位', (v) => v.rows.includes('fresh-A.txt'));
      assert.equal(a.rows.includes('a-inside.txt'), false, 'B 的旧回执到达前，屏上不该有它');
      /* 展开 A 里的 sub：同样压着，先兑现 A 的，再放 B 的老回执 */
      assert.equal(await clickRow('sub'), true, 'A 里也有 sub');
      await delay(80);
      await releaseWhere("(r) => r.serve === 'a2' && r.rel === 'sub'");
      const a2 = await waitFor('A 的 sub 到位', (v) => v.rows.includes('a2-inside.txt'));
      const releasedOld = await releaseWhere("(r) => r.serve === 'b1' && r.rel === 'sub'");
      await delay(200);
      const s = await state();
      assert.equal(releasedOld > 0, true, 'B 的旧 sub 请求确实还在途（否则不算验到）');
      assert.equal(s.rows.includes('a2-inside.txt'), true, 'A 的子目录孩子还在：' + JSON.stringify(s.rows));
      assert.equal(s.rows.includes('b-inside.txt'), false, 'B 的旧子目录回执不许覆盖：' + JSON.stringify(s.rows));
      return { rows: s.rows, releasedOld };
    });

    /* ── 4. 过滤器扫描的旧回执：切工作区后命中不上屏、查询框清空 ─────── */
    await step('过滤器旧回执：切工作区后不上屏，查询框已清空', async () => {
      /* 先切到 B 再切回 A（第二版数据）—— 两次 ws·workspace 真的变了，缓存才会被清空，
         这样扫描真会发请求，而不是走已有缓存 */
      await setServe('A', 'a2');
      await setGate(true);
      await switchWs('B');
      await delay(60);
      await switchWs('A');
      await delay(80);
      assert.equal(await typeQuery('inside'), true, '查询框在');
      await delay(200); /* 越过 120ms 的防抖窗口，扫描已经发出请求 */
      const pendingNow = await pending();
      assert.equal(pendingNow.some((k) => k.includes(':a2:')), true, '扫描确实发出了旧工作区的目录请求：' + JSON.stringify(pendingNow));
      await switchWs('B');
      await delay(80);
      await releaseWhere("(r) => true"); /* 旧工作区那一轮连同 B 的一起放行 */
      await delay(200);
      const s = await state();
      assert.equal(s.filter, '', '切工作区后查询框已清空：' + JSON.stringify(s.filter));
      assert.equal(s.rows.includes('a2-inside.txt'), false, '平铺结果里不许有旧工作区命中：' + JSON.stringify(s.rows));
      assert.equal(s.rows.includes('fresh-A.txt'), false, '同上（根一级命中也不许留）');
      assert.deepEqual([...s.rows].sort(), ['onlyB.txt', 'sub'].sort(), '屏上是 B 的树：' + JSON.stringify(s.rows));
      assert.equal(s.errors.length, 0, '无未捕获错误：' + JSON.stringify(s.errors));
      return { filter: s.filter, rows: s.rows };
    });

    /* ── 5. 同一 tick 里"切工作区 + 点旧行"：被点击门拦下 ────────────── */
    await step('切工作区同一 tick 点旧行：一个文件都不打开', async () => {
      await setGate(true);
      const base = (await state()).opens.length;
      const out = await switchAndClick('A', 'onlyB.txt');
      await delay(200);
      const s = await state();
      assert.equal(out.clicked, true, '这一行当时确实还在屏上（否则这条没验到）');
      assert.equal(s.opens.length, base, '不该有任何打开尝试：' + JSON.stringify(s.opens));
      assert.equal(s.rows.includes('onlyB.txt'), false, '切到 A 之后 B 的条目必须消失：' + JSON.stringify(s.rows));
      return { clicked: out.clicked, opens: s.opens.length - base, rows: s.rows };
    });

    /* ── 6. 连续 A→B→A：第一轮 A 的老请求不得覆盖最后一轮 ───────────── */
    await step('A→B→A：第一轮 A 的老请求不许盖掉最后一轮', async () => {
      /* 让 A 的请求回到第一版数据，制造"第一轮 A"的在途请求（必须先离开 A，effect 才会重跑） */
      await setServe('A', 'a1');
      await setGate(true);
      await switchWs('B');
      await delay(60);
      await switchWs('A');
      await delay(80);
      const oldPending = await pending();
      assert.equal(oldPending.some((k) => k.includes(':a1:')), true, '第一轮 A 的请求在途：' + JSON.stringify(oldPending));
      /* 再切走、再切回来（第二版数据），先兑现最后一轮 */
      await switchWs('B');
      await delay(80);
      await releaseWhere("(r) => r.serve === 'b1'");
      const b = await waitFor('B 到位', (v) => v.rows.includes('onlyB.txt'));
      assert.equal(b.rows.includes('onlyA.txt'), false, 'B 里不许有 A 的东西');
      await setServe('A', 'a2');
      await switchWs('A');
      await delay(80);
      await releaseWhere("(r) => r.serve === 'a2'");
      const a = await waitFor('最后一轮 A 到位', (v) => v.rows.includes('fresh-A.txt'));
      /* 现在放行第一轮 A 的老回执 */
      const releasedOld = await releaseWhere("(r) => r.serve === 'a1'");
      await delay(250);
      const s = await state();
      assert.equal(releasedOld > 0, true, '第一轮 A 的老回执确实晚到（否则不算验到）');
      assert.equal(s.rows.includes('fresh-A.txt'), true, '最后一轮的数据还在：' + JSON.stringify(s.rows));
      assert.equal(s.rows.includes('onlyA.txt'), false, '第一轮 A 的老回执不许覆盖：' + JSON.stringify(s.rows));
      assert.equal(s.errors.length, 0, '无未捕获错误：' + JSON.stringify(s.errors));
      return { releasedOld, rows: s.rows };
    });

    report.ok = true;
    report.opens = await x('window.__fx.opens');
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
  }, 90000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root")?.innerHTML?.slice(0, 900), errors: window.__page?.errors })').catch(() => null)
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
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'filetree-wsgen-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
    nodePaths: [path.join(root, 'node_modules')], jsx: 'automatic',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <style>html,body{margin:0;height:100%;}#root{display:flex;flex-direction:column;height:100%;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);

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
  console.log(JSON.stringify({ ok: true, steps: report.steps.map((s) => s.name) }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
