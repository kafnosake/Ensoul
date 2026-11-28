#!/usr/bin/env node
/*
 * 产物右键菜单「另存为…」只认主进程回执 —— 自检。
 *
 *   node scripts/test-artifact-saveas-note.js
 *
 * ── 它盯的是哪一种假动作 ──────────────────────────────────────────────
 * `ui/artifact-menu.tsx` 的 saveas 分支从前是：
 *
 *     run: async () => {
 *       const abs = await absOf(raw);
 *       await api.shell.saveCopy(abs);      // ← 回执直接扔了
 *     },
 *
 * 而主进程（`src/main/index.ts` 的 `shell:saveCopy`）早就把三支分清楚：
 *   { ok: true, path }        拷过去了
 *   { ok: false, canceled: true }   用户在保存框按了取消
 *   { ok: false, error }      没拷成（没给路径 / 文件已经不在 / 写不进去）
 * 界面一个字都不显示 —— 用户分不出「已保存 / 已取消 / 复制失败」，也没法重试。
 *
 * ── 验什么 ────────────────────────────────────────────────────────────
 *   1. 成功：回执条出现、写着目标路径、有「在文件夹里显示」且点它真的 reveal 那个路径；
 *      菜单关掉了（回执不跟着菜单一起消失）；几秒后自己收掉。
 *   2. 取消：**一个提示都不出现**（既不许报错，也不许说"已完成"）。
 *   3. 写不进去（目标目录不可写）：红态 + 主进程那句原因 + 「重试」；
 *      点「重试」且这次成功 → 回执改成成功那条。
 *   4. 选好目标后源文件被移走：同样走失败分支（主进程那句「这个文件已经不在了」原样显示）。
 *   5. IPC 直接抛（主进程没应答）：也算失败，不许静默吞掉。
 *   6. 连点两次：先慢失败、后成功 —— 迟到的旧失败**不许**盖掉新的成功。
 *
 * 手法同 scripts/test-clipboard-confirm.js：esbuild 现编译真组件，离屏 Electron 跑真 DOM，
 * 只把 `window.ensoul.shell.saveCopy` 那一层换成按场景应答的替身。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel) => read(rel).replace(/\r\n/g, '\n');

const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

/* ── 接线（静态） ─────────────────────────────────────────────────────── */

test('saveas 走回执：三支分开判、失败可重试、取消不提示', () => {
  const src = flat('src/renderer/ui/artifact-menu.tsx');
  /** 注释里会提到旧写法（"await api.shell.saveCopy(abs); 回执直接扔了"），判代码前先剥掉 */
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  assert.match(code, /const r = await api\.shell\.saveCopy\(abs\)/, '要拿回执，不许裸 await');
  assert.equal(
    /await api\.shell\.saveCopy\([^)]*\);\s*\n\s*\}\s*,?\s*\n\s*\}\s*,/.test(code),
    false,
    '不许再退回"await 一下就算完"',
  );
  /*
   * 三支必须分开判：成功带 path、取消单独 return、其余当失败。
   *
   * **只在 `runSaveAs` 的函数体里比位置**：`kind: 'fail'` 这个串在别处也出现过
   * （SaveNote 的取值域、`landed` 的形参类型），拿整份文件比会误判成本单写错。
   */
  const fnStart = code.indexOf('async function runSaveAs(');
  const fnBody = fnStart >= 0 ? code.slice(fnStart) : '';
  assert.ok(fnBody.length > 0, 'runSaveAs 还在');
  const okIdx = fnBody.indexOf('if (r.ok && r.path)');
  const cancelIdx = fnBody.indexOf('if (r.canceled) return;');
  /* 取**最后一处**：函数开头还有一条"主进程没给回执"的兜底也用同样的字面量，
     它本来就排在取消之前（它是空回执，跟 canceled 不是一件事） */
  const failIdx = fnBody.lastIndexOf("kind: 'fail',");
  assert.ok(okIdx > 0, '成功要单独一支（判 path）');
  assert.ok(cancelIdx > okIdx, '取消要单独一支，且排在成功之后');
  assert.ok(failIdx > cancelIdx, '失败排在取消之后：canceled 先 return，不许落到失败里');
  assert.match(code, /retry/, '失败那条要能重试');
  assert.match(code, /api\.shell\.reveal\(p\)/, '成功那条要能「在文件夹里显示」');
  /* 序号守卫：迟到的旧回执不许改写现场 */
  assert.match(code, /const seq = \+\+noteSeq/, '每次另存为要领一个序号');
  assert.match(code, /if \(noteSeq !== seq\) return/, '回执落地前要判序号');

  /* 词典 */
  assert.match(flat('src/shared/locales/core.en.ts'), /"已保存到 \{p\}":/, '英文词典缺「已保存到 {p}」');

  const menu = read('src/renderer/ui/artifact-menu.tsx');
  assertUniformLineEndings(menu, 'artifact-menu.tsx');
  // 只检查回执样式段，避免受文件中其他历史样式的行尾影响。
  const css = read('src/renderer/ui/styles/chrome.css');
  const startAt = css.indexOf('「另存为」的回执条');
  assert.ok(startAt > 0, 'chrome.css 里要有回执条那一节注释');
  const tail = css.slice(css.lastIndexOf('\n', startAt) + 1);
  assertUniformLineEndings(tail, 'chrome.css 的另存为回执样式');
  assertUniformLineEndings(read('src/shared/locales/core.en.ts'), 'core.en.ts');
});

/* ── 页面那一层：最小 api 面 + 可按场景应答的 saveCopy ─────────────────── */

const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__errors = [];
  window.addEventListener('error', (e) => window.__errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));

  const noop = () => () => {};
  window.__saveCalls = [];
  window.__reveals = [];
  /**
   * 下一次（或下几次）saveCopy 的应答。每条是
   *   { result } 或 { throw: '...' }，可选 ms 表示"迟这么久才回来"。
   * 队列空了就用 __defaultEntry。
   */
  window.__queue = [];
  window.__defaultEntry = { result: { ok: true, path: 'C:/out/b.png' } };

  window.ensoul = {
    fs: { root: async () => 'C:/ws', list: async () => [], read: async () => '', readJson: async () => ({ status: 'missing' }), write: async () => { throw new Error('no'); } },
    workspace: { get: async () => ({ panels: {}, models: {}, status: {}, commands: [] }), onState: noop },
    panel: { patch: async () => null, body: async () => null },
    ui: { onLang: noop },
    shell: {
      open: async () => '',
      reveal: async (p) => { window.__reveals.push(p); return ''; },
      openWith: async () => '',
      copyImage: async () => '',
      saveCopy(p) {
        window.__saveCalls.push(p);
        const e = window.__queue.length ? window.__queue.shift() : window.__defaultEntry;
        return new Promise((resolve, reject) => {
          const finish = () => {
            if (e.throw) reject(new Error(e.throw));
            else resolve(e.result);
          };
          if (e.ms) setTimeout(finish, e.ms);
          else finish();
        });
      },
    },
  };

  /** 现场快照：回执条长什么样、菜单还在不在 */
  window.__snap = () => {
    const note = document.querySelector('.art-note');
    const btns = note ? [...note.querySelectorAll('button')].map((b) => b.textContent.trim()) : [];
    return {
      menu: Boolean(document.querySelector('.art-menu')),
      note: Boolean(note),
      cls: note ? note.className : null,
      text: note ? (note.querySelector('.art-note-text') || {}).textContent : null,
      title: note ? (note.querySelector('.art-note-text') || {}).getAttribute('title') : null,
      reveal: btns.includes('在文件夹里显示'),
      retry: btns.includes('重试'),
      saveCalls: window.__saveCalls.slice(),
      reveals: window.__reveals.slice(),
      errors: window.__errors.slice(),
    };
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ArtifactMenuHost, openArtifactMenu } from ${JSON.stringify(path.join(ROOT, 'src/renderer/ui/artifact-menu.tsx').replace(/\\/g, '/'))};

function Fixture() {
  React.useEffect(() => {
    /* 右键那一刻只要 clientX / clientY 与路径，事件对象的其余部分用不到 */
    window.__open = () => openArtifactMenu(
      { preventDefault() {}, stopPropagation() {}, clientX: 60, clientY: 60 } as any,
      'out/a.png',
    );
  }, []);
  return <ArtifactMenuHost />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：四种结局真的点一遍 ───────────────────────────────── */

function electronMain() {
/* eslint-disable no-undef */
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

app.setName('ensoul-artifact-saveas-test');
app.setPath('userData', path.join(__dirname, 'userData'));
app.disableHardwareAcceleration();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const resultFile = path.join(__dirname, 'result.json');
let win;
let timeout;

async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:/.test(d.url) }));
  win = new BrowserWindow({
    width: 900, height: 600, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  win.webContents.on('console-message', (_e, _l, m) => console.log(m));
  await win.loadFile(path.join(__dirname, 'fixture.html'));
  const js = (code) => win.webContents.executeJavaScript(code);
  for (let i = 0; i < 40; i++) {
    if (await js('Boolean(window.__ready)')) break;
    await delay(50);
  }
  assert.equal(await js('Boolean(window.__ready)'), true, 'ArtifactMenuHost mounts');

  const steps = [];
  const step = async (name, fn) => {
    const out = await fn();
    steps.push({ name, out });
    console.log('· ' + name + ' → ' + JSON.stringify(out));
    return out;
  };

  /** 右键一次 → 点「另存为…」→ 等回执落地 */
  const saveAs = async (wait = 160) => {
    await js('window.__open()');
    await delay(120);
    const clicked = await js(`(() => {
      const b = [...document.querySelectorAll('.art-menu-item')].find((x) => x.textContent.includes('另存为'));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    assert.equal(clicked, true, '菜单里要有「另存为…」');
    await delay(wait);
  };
  const snap = () => js('window.__snap()');

  /* ── 1. 成功 ─────────────────────────────────────────────────────────── */
  await step('保存成功 → 回执写目标路径 + 可「在文件夹里显示」', async () => {
    await js(`window.__queue.length = 0; window.__defaultEntry = { result: { ok: true, path: 'C:/out/b.png' } }`);
    await saveAs();
    const s = await snap();
    assert.equal(s.menu, false, '菜单该收掉了：' + JSON.stringify(s));
    assert.equal(s.note, true, '菜单关掉后回执必须还在：' + JSON.stringify(s));
    assert.match(String(s.cls), /art-note-ok/, '成功态要能被看见：' + JSON.stringify(s));
    assert.equal(s.text, '已保存到 C:/out/b.png', '回执要写目标路径：' + JSON.stringify(s));
    assert.equal(s.reveal, true, '成功要给「在文件夹里显示」');
    assert.equal(s.retry, false, '成功不该有「重试」');
    assert.deepEqual(s.saveCalls, ['C:/ws/out/a.png'], '源路径要解析成绝对路径');
    return { text: s.text, cls: s.cls };
  });

  await step('点「在文件夹里显示」→ reveal 的是目标文件', async () => {
    await js(`(() => {
      const b = [...document.querySelectorAll('.art-note button')].find((x) => x.textContent.trim() === '在文件夹里显示');
      if (!b) throw new Error('没有那颗按钮');
      b.click();
    })()`);
    await delay(120);
    const s = await snap();
    assert.deepEqual(s.reveals, ['C:/out/b.png'], '要定位到另存出来那一份：' + JSON.stringify(s));
    assert.equal(s.note, false, '点完这条回执就收掉');
    return { reveals: s.reveals };
  });

  /* ── 2. 取消：一个字都不许显示 ─────────────────────────────────────────── */
  await step('用户取消 → 不弹任何提示', async () => {
    await js(`window.__queue.length = 0; window.__defaultEntry = { result: { ok: false, canceled: true } }`);
    await saveAs();
    const s = await snap();
    assert.equal(s.note, false, '取消不许弹提示：' + JSON.stringify(s));
    assert.deepEqual(s.errors, [], '取消不该在页面里留异常');
    assert.equal(s.saveCalls.length, 2, '确实发过一次：' + JSON.stringify(s.saveCalls));
    return { note: s.note };
  });

  /* ── 3. 目标目录不可写 → 失败 + 重试成功 ─────────────────────────────── */
  await step('写不进去 → 红态 + 原因 + 「重试」', async () => {
    await js(`window.__queue.length = 0; window.__defaultEntry = { result: { ok: false, error: '写不进去：EACCES: permission denied' } }`);
    await saveAs();
    const s = await snap();
    assert.equal(s.note, true, '失败必须显示：' + JSON.stringify(s));
    assert.match(String(s.cls), /art-note-fail/, '失败态要能被看见：' + JSON.stringify(s));
    assert.equal(s.text, '另存失败：写不进去：EACCES: permission denied', '主进程那句原样显示：' + JSON.stringify(s));
    assert.equal(s.retry, true, '失败要给「重试」');
    assert.equal(s.reveal, false, '失败不给「在文件夹里显示」');
    return { text: s.text };
  });

  await step('点「重试」且这次成功 → 回执改成成功那条', async () => {
    await js(`window.__defaultEntry = { result: { ok: true, path: 'D:/elsewhere/a.png' } }`);
    await js(`(() => {
      const b = document.querySelector('.art-note-retry');
      if (!b) throw new Error('没有重试按钮');
      b.click();
    })()`);
    await delay(200);
    const s = await snap();
    assert.match(String(s.cls), /art-note-ok/, '重试成功要变成功态：' + JSON.stringify(s));
    assert.equal(s.text, '已保存到 D:/elsewhere/a.png', '显示新的目标：' + JSON.stringify(s));
    assert.equal(s.saveCalls.length, 4, '重试就是再发一次（两次触发各一次）：' + JSON.stringify(s.saveCalls));
    assert.equal(s.saveCalls[3], 'C:/ws/out/a.png', '重试还是同一份源文件');
    return { text: s.text };
  });

  /* ── 4. 选好目标后源文件被移走 ───────────────────────────────────────── */
  await step('源文件已经不在了 → 失败分支，原因原样显示', async () => {
    await js(`window.__queue.length = 0; window.__defaultEntry = { result: { ok: false, error: '这个文件已经不在了：C:/ws/out/a.png' } }`);
    await saveAs();
    const s = await snap();
    assert.equal(s.note, true);
    assert.match(String(s.cls), /art-note-fail/);
    assert.equal(s.text, '另存失败：这个文件已经不在了：C:/ws/out/a.png');
    assert.equal(s.retry, true);
    return { text: s.text };
  });

  /* ── 5. IPC 直接抛（主进程没应答） → 也算失败 ────────────────────────── */
  await step('saveCopy 抛异常 → 按失败处理', async () => {
    await js(`(() => {
      const b = document.querySelector('.art-note-x');
      if (b) b.click();
      window.__queue.length = 0;
      window.__defaultEntry = { throw: 'IPC 断了' };
    })()`);
    await delay(80);
    await saveAs();
    const s = await snap();
    assert.equal(s.note, true, '抛异常也要有回执：' + JSON.stringify(s));
    assert.match(String(s.cls), /art-note-fail/);
    assert.match(String(s.text), /另存失败：IPC 断了/);
    return { text: s.text };
  });

  /* ── 6. 连点两次：迟到的旧失败不许盖掉新的成功 ───────────────────────── */
  await step('先慢失败、后成功 → 只认最后一次', async () => {
    await js(`(() => {
      const b = document.querySelector('.art-note-x');
      if (b) b.click();
      window.__errors.length = 0;
      window.__queue.length = 0;
      /* 第一次：200ms 后失败；第二次：立刻成功 */
      window.__queue.push({ ms: 200, result: { ok: false, error: '写不进去：被占用' } });
      window.__queue.push({ result: { ok: true, path: 'C:/out/z.png' } });
    })()`);
    await delay(60);
    /* 两次触发挤在同一拍里：先点一次，再点一次（都取到上面那两条应答） */
    await js('window.__open()');
    await delay(60);
    await js(`[...document.querySelectorAll('.art-menu-item')].find((x) => x.textContent.includes('另存为')).click()`);
    await delay(60);
    await js('window.__open()');
    await delay(60);
    await js(`[...document.querySelectorAll('.art-menu-item')].find((x) => x.textContent.includes('另存为')).click()`);
    await delay(320);
    const s = await snap();
    assert.match(String(s.cls), /art-note-ok/, '迟到的旧失败不许改写新的成功：' + JSON.stringify(s));
    assert.equal(s.text, '已保存到 C:/out/z.png');
    assert.deepEqual(s.errors, [], '页面里不该有未处理异常');
    return { text: s.text, cls: s.cls };
  });

  /* ── 7. 成功那条自己收掉（6s） ───────────────────────────────────────── */
  await step('成功回执几秒后自己收', async () => {
    await delay(6400);
    const s = await snap();
    assert.equal(s.note, false, '成功那条到点要自己收：' + JSON.stringify(s));
    return { note: s.note };
  });

  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, steps }, null, 2));
  clearTimeout(timeout);
  win.destroy();
  app.quit();
}

timeout = setTimeout(() => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'artifact saveas note test timed out' }));
  if (win && !win.isDestroyed()) win.destroy();
  process.exitCode = 1;
  app.quit();
}, 60000);

run().catch((error) => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
  clearTimeout(timeout);
  if (win && !win.isDestroyed()) win.destroy();
  process.exitCode = 1;
  app.quit();
});
}

/* ── 起动 ─────────────────────────────────────────────────────────────── */

test('真组件：「另存为」六种结局在离屏 Electron 里逐场景点一遍', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-artifact-saveas-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'artifact-saveas-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'),
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  });

  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:;">
<style>html,body,#root{margin:0;height:100%;}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 90000, windowsHide: true,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const reportFile = path.join(box, 'result.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (!report || !report.ok) {
    throw new Error(JSON.stringify({ box, status: r.status, report, output: out.slice(-4000) }, null, 2));
  }
  fs.rmSync(box, { recursive: true, force: true });
  console.log('组件场景全过：' + JSON.stringify(report.steps));
});
