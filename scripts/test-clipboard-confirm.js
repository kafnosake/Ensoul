#!/usr/bin/env node
/*
 * 复制动作只认系统剪贴板回执 —— 自检。
 *
 *   node scripts/test-clipboard-confirm.js
 *
 * 验什么：
 *   1. ui/clipboard.ts 的 copyText 三种结局：写成功 true / 写入被拒 false / 没有 API false
 *      （以及 writeText 不是函数、同步抛这两种变体）
 *   2. 真组件：把 SelectionToolbar 挂进 Electron（离屏窗，真 DOM），逐个模拟
 *      · 成功      → 按钮显示「已复制」，600ms 后 onClose
 *      · 写入被拒  → 显示「复制失败，可重试」，**浮窗不关**（onClose 一次都不许调）
 *      · 没有 API  → 同上
 *      · 新选区连续复制 → 只认最后一次的回执，迟到的旧失败不许盖掉新的成功
 *   3. 接线（静态）：消息和回复脚注接入同一个按回执展示结果的按钮，
 *      词典里有「复制失败，可重试」。
 *
 * 不是新测试框架：node:test + esbuild + 仓库自带的离屏 Electron，和 scripts/test-chat-renderer.js 同一套路。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel) => read(rel).replace(/\r\n/g, '\n');

/** 把一个 .ts 转成 CJS 在沙箱里求值（同 scripts/test-outbox-edit.js 的做法） */
function loadTs(relative, globals) {
  const file = path.join(ROOT, relative);
  const out = ts.transpileModule(read(relative), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(out, { module, exports: module.exports, require: () => ({}) , ...globals }, { filename: file });
  return module.exports;
}

/* ① copyText 的三种结局 ───────────────────────────────────────────── */

test('copyText：写进去了 → true', async () => {
  const seen = [];
  const { copyText } = loadTs('src/renderer/ui/clipboard.ts', {
    navigator: { clipboard: { writeText: (t) => { seen.push(t); return Promise.resolve(); } } },
  });
  assert.equal(await copyText('第一段'), true);
  assert.deepEqual(seen, ['第一段']);
});

test('copyText：写入被拒（Promise rejected）→ false，不抛给调用方', async () => {
  const { copyText } = loadTs('src/renderer/ui/clipboard.ts', {
    navigator: {
      clipboard: {
        writeText: () => Promise.reject(new Object({ name: 'NotAllowedError', message: 'denied' })),
      },
    },
  });
  assert.equal(await copyText('第一段'), false, '被拒不许静默当成成功');
});

test('copyText：同步抛（DataCloneError 那种）→ false', async () => {
  const { copyText } = loadTs('src/renderer/ui/clipboard.ts', {
    navigator: { clipboard: { writeText: () => { throw new Error('DataCloneError'); } } },
  });
  assert.equal(await copyText('第一段'), false);
});

test('copyText：没有 navigator.clipboard → false', async () => {
  const { copyText } = loadTs('src/renderer/ui/clipboard.ts', { navigator: {} });
  assert.equal(await copyText('第一段'), false);
});

test('copyText：clipboard 在但 writeText 不是函数 → false', async () => {
  const { copyText } = loadTs('src/renderer/ui/clipboard.ts', { navigator: { clipboard: {} } });
  assert.equal(await copyText('第一段'), false);
});

/* ② 接线（静态） ─────────────────────────────────────────────────── */

test('三处复制入口都走回执结论，没有"发出去就当成功"的写法', () => {
  const toolbar = flat('src/renderer/panel/chat/SelectionToolbar.tsx');
  const dock = flat('src/renderer/panel/ChatDock.tsx');
  const message = flat('src/renderer/panel/chat/Message.tsx');
  const footer = flat('src/renderer/panel/chat/MessageFooter.tsx');
  const helper = flat('src/renderer/ui/clipboard.ts');
  /** 注释里会提到旧写法（"从前无条件 setCopied(true)"），判代码不能把它算进去 */
  const codeOf = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /* 不许再三处各写一套 —— 统一走 copyText */
  for (const [name, src] of [['ChatDock', codeOf(dock)], ['Message', codeOf(message)], ['MessageFooter', codeOf(footer)]]) {
    assert.equal(/void navigator\.clipboard\?\.writeText/.test(src), false, name + ' 里还有裸 writeText');
  }
  assert.match(dock, /onCopy=\{\(txt\) => copyText\(txt\)\}/, 'SelectionToolbar 的 onCopy 要回真实的 Promise<boolean>');
  assert.match(footer, /\{ copyText \} from '\.\.\/\.\.\/ui\/clipboard'/, '消息复制按钮要走共用的 copyText');
  assert.match(message, /<MessageCopyButton text=\{body\}/, '用户消息要走共用复制按钮');
  assert.match(message, /<MessageCopyButton text=\{content\}/, '普通助手回复要走共用复制按钮');
  assert.match(footer, /<MessageCopyButton text=\{content\}/, '有统计的助手回复要走共用复制按钮');
  assert.match(helper, /export async function copyText/, 'helper 只该有一份');

  // test-chat-selection-toolbar.js exercises the real component's receipts and dismissal.
  assert.match(toolbar, /onCopy: \(text: string\) => Promise<boolean>/, 'SelectionToolbar 的 onCopy 要返回写入回执');

  /* 共用按钮的失败反馈不能被省略；交错回执由 test-message-copy.js 验证。 */
  assert.match(footer, /copyState === 'failed' \? ' is-copy-failed' : ''/, '失败态要能被看见（红态 class）');
  assert.match(footer, /copyState === 'failed' \? t\('复制失败，可重试'\)/, '失败态要说清可重试');

  /* 词典 */
  assert.match(flat('src/shared/locales/core.en.ts'), /"复制失败，可重试":/, '英文词典缺这句');

  /* 行尾：改过的三个源文件不许被搅成混排 */
  for (const rel of [
    'src/renderer/panel/chat/SelectionToolbar.tsx',
    'src/renderer/ui/styles/chat.css',
    'src/shared/locales/core.en.ts',
  ]) {
    assertUniformLineEndings(read(rel), rel);
  }
});

/* ③ 真组件：离屏 Electron 里挂 SelectionToolbar ─────────────────── */

const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

const fixtureMock = `
(() => {
  // 场景全部使用模拟剪贴板。缺少异步接口时也不触碰本机剪贴板。
  document.execCommand = () => false;
  window.__fixtureErrors = [];
  window.addEventListener('error', (e) => window.__fixtureErrors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => window.__fixtureErrors.push(String(e.reason)));

  window.__calls = [];
  window.__mode = 'ok';
  window.__sim = {
    /* 按场景换掉 navigator.clipboard：真 DOM 里跑真 copyText，只换系统那一层 */
    clip(mode) {
      window.__mode = mode;
      const clipboard = {
        writeText(text) {
          window.__calls.push(text);
          const settle = (text) => {
            if (window.__mode === 'reject') return Promise.reject(new DOMException('denied', 'NotAllowedError'));
            return Promise.resolve();
          };
          if (window.__mode === 'rejectSlow') {
            return new Promise((_res, rej) => setTimeout(() => rej(new DOMException('denied', 'NotAllowedError')), 120));
          }
          if (window.__mode === 'slow') return new Promise((res) => setTimeout(res, 120));
          return settle(text);
        },
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: mode === 'noapi' ? undefined : clipboard,
        configurable: true,
        writable: true,
      });
    },
    copyBtn() { return document.querySelectorAll('.st-btn')[1]; },
    label() { const b = window.__sim.copyBtn(); return b ? b.textContent.replace(/\\s+/g, '') : null; },
    title() { const b = window.__sim.copyBtn(); return b ? b.getAttribute('title') : null; },
    cls() { const b = window.__sim.copyBtn(); return b ? b.className : null; },
    click() { window.__sim.copyBtn().click(); },
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { SelectionToolbar } from ${JSON.stringify(path.join(ROOT, 'src/renderer/panel/chat/SelectionToolbar.tsx').replace(/\\/g, '/'))};
import { copyText } from ${JSON.stringify(path.join(ROOT, 'src/renderer/ui/clipboard.ts').replace(/\\/g, '/'))};

function Harness() {
  const [pos, setPos] = React.useState({ x: 120, y: 120, selectedText: '第一段' });
  const [closes, setCloses] = React.useState(0);
  window.__setPos = (next) => flushSync(() => setPos({ x: 120, y: 120, ...next }));
  window.__pos = () => pos;
  window.__closes = () => closes;
  return (
    <SelectionToolbar
      pos={pos}
      onQuote={() => {}}
      onCopy={(txt) => copyText(txt)}
      onHighlight={() => {}}
      onClose={() => setCloses((n) => n + 1)}
    />
  );
}
const root = createRoot(document.getElementById('root'));
flushSync(() => root.render(<Harness />));
window.__ready = true;
`;

function electronMain() {
/* eslint-disable no-undef */
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

app.setName('ensoul-clipboard-confirm-test');
app.setPath('userData', path.join(__dirname, 'userData'));
app.disableHardwareAcceleration();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const resultFile = path.join(__dirname, 'result.json');
let window;
let timeout;

async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:/.test(d.url) }));
  window = new BrowserWindow({
    width: 900, height: 500, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  window.webContents.on('console-message', (_e, _l, m) => console.log(m));
  await window.loadFile(path.join(__dirname, 'fixture.html'));
  const js = (code) => window.webContents.executeJavaScript(code);
  for (let i = 0; i < 40; i++) {
    if (await js('Boolean(window.__ready)')) break;
    await delay(50);
  }
  assert.equal(await js('Boolean(window.__ready)'), true, 'SelectionToolbar mounts');

  const reports = [];

  /* ── 成功 ── */
  await js(`window.__sim.clip('ok')`);
  await js(`window.__sim.click()`);
  await delay(120);
  let snap = await js(`({ label: window.__sim.label(), title: window.__sim.title(), cls: window.__sim.cls(), closes: window.__closes(), calls: window.__calls.slice(), errors: window.__fixtureErrors })`);
  assert.equal(snap.label, '已复制', '写成功才显示已复制');
  assert.equal(snap.closes, 0, '成功这一刻还没到 600ms，浮窗不收');
  assert.match(snap.cls, /is-copied/);
  await delay(700);
  snap = await js(`({ closes: window.__closes(), calls: window.__calls.slice() })`);
  assert.equal(snap.closes, 1, '成功之后才延时关浮窗');
  assert.deepEqual(snap.calls, ['第一段']);
  reports.push({ scenario: 'success', closes: snap.closes, calls: snap.calls });

  /* ── 写入被拒：不显示成功、浮窗不关、选区（pos）不动 ── */
  await js(`window.__calls.length = 0; window.__setPos({ selectedText: '第一段' }); window.__sim.clip('reject'); window.__sim.click()`);
  await delay(150);
  snap = await js(`({ label: window.__sim.label(), title: window.__sim.title(), cls: window.__sim.cls(), closes: window.__closes(), pos: window.__pos().selectedText, errors: window.__fixtureErrors })`);
  assert.equal(snap.label, '复制失败，可重试', '被拒要显示失败');
  assert.match(snap.cls, /is-copy-failed/);
  assert.equal(snap.label === '已复制', false, '失败时不许出现成功提示');
  assert.equal(snap.pos, '第一段', '选中的那段文本还在，可以手动复制');
  await delay(900);
  snap = await js(`({ closes: window.__closes(), label: window.__sim.label(), there: Boolean(document.querySelector('.selection-toolbar')) })`);
  assert.equal(snap.closes, 1, '失败不该再关浮窗（1 是上一场景成功那一次）');
  assert.equal(snap.there, true, '工具条仍在页面上');
  assert.equal(snap.label, '复制失败，可重试');
  reports.push({ scenario: 'reject', closes: snap.closes, label: snap.label, toolbarAlive: snap.there });

  /* ── 没有 API ── */
  await js(`window.__calls.length = 0; window.__sim.clip('noapi'); window.__sim.click()`);
  await delay(150);
  snap = await js(`({ label: window.__sim.label(), cls: window.__sim.cls(), calls: window.__calls.slice(), closes: window.__closes() })`);
  assert.equal(snap.label, '复制失败，可重试', 'API 不存在也走失败');
  assert.deepEqual(snap.calls, [], '没 API 时根本没写进去');
  assert.equal(snap.closes, 1);
  reports.push({ scenario: 'noapi', label: snap.label, calls: snap.calls });

  /* ── 新选区连续复制：迟到的旧失败不许盖掉新的成功 ── */
  await js(`window.__calls.length = 0; window.__sim.clip('rejectSlow'); window.__sim.click()`);
  await delay(20);
  await js(`window.__setPos({ selectedText: '第二段' }); window.__sim.clip('ok')`);
  await delay(30); // 等 React 渲染出新选区再点 —— 同一 tick 里 setPos + click，组件读到的还是旧 pos
  await js(`window.__sim.click()`);
  await delay(60);
  snap = await js(`({ label: window.__sim.label(), calls: window.__calls.slice(), closes: window.__closes() })`);
  assert.deepEqual(snap.calls, ['第一段', '第二段'], '两次都真的调了写入');
  assert.equal(snap.label, '已复制', '当下这次是成功');
  await delay(200); // 第一段那次 reject 在这期间落地
  snap = await js(`({ label: window.__sim.label(), closes: window.__closes() })`);
  assert.equal(snap.label, '已复制', '迟到的那次失败不许改写现在这一格');
  await delay(700);
  snap = await js(`({ closes: window.__closes() })`);
  assert.equal(snap.closes, 2, '只有最后这次成功该收浮窗');
  reports.push({ scenario: 'consecutive', calls: ['第一段', '第二段'], closes: snap.closes });

  const errors = await js(`window.__fixtureErrors`);
  assert.deepEqual(errors, [], '页面里不该有未处理异常');

  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, reports }, null, 2));
  clearTimeout(timeout);
  window.destroy();
  app.quit();
}

timeout = setTimeout(() => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'clipboard toolbar test timed out' }));
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
}, 30000);

run().catch(async (error) => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
  clearTimeout(timeout);
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
});
/* eslint-enable no-undef */
}

test('真组件：SelectionToolbar 逐场景验回执（成功 / 被拒 / 无 API / 连续复制）', () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-clipboard-'));
  esbuild.buildSync({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'clipboard-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
<style>html,body,#root{margin:0;height:100%;} .st-btn{font:12px sans-serif;}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const reportFile = path.join(box, 'result.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (!report || !report.ok) {
    throw new Error(JSON.stringify({ box, status: r.status, report, output: out.slice(-4000) }, null, 2));
  }
  fs.rmSync(box, { recursive: true, force: true });
  console.log('组件场景全过：' + JSON.stringify(report.reports));
});
