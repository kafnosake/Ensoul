const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');
const sharp = require('sharp');

/**
 * 看图层「Esc 按层级退出」的门禁。
 *
 * 盯的是这一种错：批注输入框自己也响应 Esc，却没拦事件 —— 同一个 Esc 既取消
 * 正在写的那一处，又把**整块看图**关掉，同一张图上下一次还没应用的批注全丢。
 *
 * 用真的 Electron + 真的 ImageView + 真的鼠标输入（sendInputEvent，不是合成
 * PointerEvent —— 那条路 `setPointerCapture` 会抛 NotFoundError，走不通）验收：
 *   1. 拖两处框、各写一句「记下」→ 两处批注都在；「记下」之后焦点回到画布；
 *   2. 拖第三处、什么也不写 → 在输入框上按一次 Esc：只关第三处输入，
 *      前两处还在、整块看图还在（这是本单的正题）；
 *   3. 同一个局面，Esc 直接打在 document 上（模拟内层没接住）：仍只关第三处 ——
 *      外层按**同步真值**分层，不读还停在上一帧的 state；
 *   4. 输入法组合期间的 Esc：批注与窗口都不动；compositionend 同拍的 Esc 也不动；
 *   5. 内层一个都没有时（无正在写的批注）Esc 仍能关掉看图（原行为不许丢）；
 *   6. 点「取消」那颗也走同一条：只关这一处、焦点回画布；画布上没有可聚焦时不许抛错。
 *
 * 跑：node scripts/test-imageview-esc.js
 */

const root = path.resolve(__dirname, '..');
const electronName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
  : process.platform === 'win32' ? 'electron.exe' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronName);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-imageview-esc-'));
const media = path.join(box, 'media');
fs.mkdirSync(media);

const mock = `
(() => {
  const listeners = new Map();
  const on = (event, cb) => {
    const callbacks = listeners.get(event) || new Set();
    callbacks.add(cb); listeners.set(event, callbacks);
    return () => callbacks.delete(cb);
  };
  const emit = (event, value) => {
    for (const cb of [...(listeners.get(event) || [])]) cb(value);
  };
  const subscribe = event => cb => on(event, cb);
  const workspace = ${JSON.stringify(box)};
  window.__fixtureErrors = [];
  window.addEventListener('error', event => window.__fixtureErrors.push(event.message));
  window.addEventListener('unhandledrejection', event => window.__fixtureErrors.push(String(event.reason)));
  window.__fixtureBus = { on, emit };
  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => ({ workspace, panels: {}, models: {}, status: {}, commands: [] }), onState: subscribe('state') },
    panel: { patch: async () => true, body: async () => window.__fixturePanel },
    fs: {
      root: async () => workspace,
      list: async () => [],
      read: async () => '',
      readVersioned: async () => ({ text: '', version: { hash: 'missing', size: 0, mtimeMs: 0 } }),
      readJson: async () => ({ status: 'missing' }),
      write: async () => ({ ok: true }),
    },
    tasks: { list: async () => [], onChanged: subscribe('tasks') },
    ui: { onLang: subscribe('lang') },
    shell: { open: async () => null, reveal: async () => null, saveCopy: async () => ({ ok: true }) },
    chat: {
      running: async () => [],
      liveState: async () => ({ tasks: [], images: [] }),
      askState: async () => ({ ask: null }), outbox: async () => ({ queue: [], steer: [] }),
      onDelta: subscribe('delta'), onProgress: subscribe('progress'), onRetract: subscribe('retract'),
      onRunning: subscribe('running'), onReasoning: subscribe('reasoning'), onMessage: subscribe('message'),
      onLive: subscribe('live'), onAsk: subscribe('ask'), onSteer: subscribe('steer'),
    },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ImageView } from ${JSON.stringify(path.join(root, 'src/renderer/ui/ImageView.tsx').replace(/\\/g, '/'))};
import { openImage, closeImage } from ${JSON.stringify(path.join(root, 'src/renderer/ui/image-open.ts').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

window.__openImg = (p, panel) => openImage(p, panel || 'view-fixture');
window.__close = () => closeImage();
createRoot(document.getElementById('root')).render(<ImageView panel="view-fixture" />);
window.__fixtureReady = true;
`;

function electronMain() {
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.setPath('userData', path.join(__dirname, 'userData'));
const resultFile = path.join(__dirname, 'result.json');
const { IMG } = JSON.parse(process.env.ENSOUL_IVESC_PATHS || '{}');
let window;
let timeout;

async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }));
  window = new BrowserWindow({
    width: 900, height: 720, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  window.webContents.on('render-process-gone', (_e, d) => { throw new Error('renderer gone: ' + d.reason); });
  await window.loadFile(path.join(__dirname, 'fixture.html'));
  const execute = script => window.webContents.executeJavaScript(script);
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await execute('Boolean(window.__fixtureReady)')) break;
    await delay(50);
  }

  /** 画面此刻的真相：只认**画出来的东西**，不读组件内部 ref */
  const probe = () => execute(`(() => {
    const root = document.querySelector('.imgview');
    const ta = document.querySelector('.imgview-ask textarea');
    const canvas = document.querySelector('.imgview-draw');
    const active = document.activeElement;
    return {
      open: Boolean(root),
      askInput: Boolean(ta),
      askText: ta ? ta.value : '',
      comments: document.querySelectorAll('.imgview-comment').length,
      commentTexts: [...document.querySelectorAll('.imgview-comment .txt')].map(n => n.textContent),
      canvasFocused: Boolean(canvas && active === canvas),
      activeTag: active ? (active.tagName || '') : '',
    };
  })()`);

  const canvasRect = () => execute(`(() => {
    const c = document.querySelector('.imgview-draw');
    if (!c) return null;
    const b = c.getBoundingClientRect();
    return { x: b.left, y: b.top, w: b.width, h: b.height };
  })()`);

  /** 用手指头（真输入）在画布上拖一个框：走真实路径，pointer capture 才不抛 */
  const drag = async (name, fromU, toU) => {
    /*
     * 「记下」之后工具会自己退回 none（下一处要重新点「添加评论」）——
     * 真机上人也是这么用的，所以每次拖框前先把它点亮，只点亮、不来回开关。
     */
    const ensured = await ensureCommentTool();
    assert.notEqual(ensured, 'missing', name + '：要能找到「添加评论」这颗');
    await delay(120);
    const r = await canvasRect();
    assert.ok(r && r.w > 20 && r.h > 20, '画布量得出来才能拖框');
    const x0 = r.x + Math.round(fromU[0] * r.w);
    const y0 = r.y + Math.round(fromU[1] * r.h);
    const x1 = r.x + Math.round(toU[0] * r.w);
    const y1 = r.y + Math.round(toU[1] * r.h);
    window.webContents.sendInputEvent({ type: 'mouseDown', x: x0, y: y0, button: 'left', clickCount: 1 });
    await delay(40);
    for (let i = 1; i <= 4; i++) {
      window.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x0 + (x1 - x0) * i / 4), y: Math.round(y0 + (y1 - y0) * i / 4), button: 'left' });
      await delay(35);
    }
    window.webContents.sendInputEvent({ type: 'mouseUp', x: x1, y: y1, button: 'left', clickCount: 1 });
    await delay(350);
    const p = await probe();
    assert.equal(p.askInput, true, name + '：拖完框要弹出这一处的输入');
    return p;
  };

  /** 往那一处的输入框里填字（走原生 setter + input 事件，React 的 onChange 才收得到） */
  const typeInto = text => execute(`(() => {
    const ta = document.querySelector('.imgview-ask textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return ta.value;
  })()`);

  const clickByText = text => execute(`(() => {
    const b = [...document.querySelectorAll('button')].find(n => (n.textContent || '').trim() === ${JSON.stringify(text)});
    if (!b) return false;
    b.click();
    return true;
  })()`);

  /** 「添加评论」是个开关：只在没亮时才点一下（记下之后工具会自己关掉） */
  const ensureCommentTool = () => execute(`(() => {
    const b = [...document.querySelectorAll('.imgview-tool')].find(n => (n.textContent || '').trim() === '添加评论');
    if (!b) return 'missing';
    if (b.classList.contains('is-on')) return 'already';
    b.click();
    return 'clicked';
  })()`);

  /** 在这一处的输入框上敲一下键（就按真机那一下：焦点在输入框里，事件冒泡到 document） */
  const keyOnInput = (key, opts) => execute(`(() => {
    const ta = document.querySelector('.imgview-ask textarea');
    if (!ta) return false;
    ta.focus();
    const init = Object.assign({ key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, bubbles: true, cancelable: true }, ${JSON.stringify(opts || {})});
    const ev = new KeyboardEvent('keydown', init);
    ta.dispatchEvent(ev);
    return { defaultPrevented: ev.defaultPrevented };
  })()`);

  /** 同一个键直接打在 document 上（模拟内层没接住 —— 验外层那一道分层） */
  const keyOnDocument = (key, opts) => execute(`(() => {
    const init = Object.assign({ key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, bubbles: true, cancelable: true }, ${JSON.stringify(opts || {})});
    const ev = new KeyboardEvent('keydown', init);
    document.dispatchEvent(ev);
    return { defaultPrevented: ev.defaultPrevented };
  })()`);

  const stages = {};
  await execute(`window.__openImg(${JSON.stringify(IMG)})`);
  await delay(500);
  let p = await probe();
  assert.equal(p.open, true, '图要先开出来');
  assert.ok((await canvasRect()).w > 20, '图解码之后画布要有尺寸');

  // ── 1. 两处批注：拖框 → 写一句 → 记下 ─────────────────────────────
  assert.equal(await clickByText('添加评论'), true, '要能找到「添加评论」这颗');
  await drag('第一处', [0.08, 0.1], [0.35, 0.35]);
  await typeInto('这里太暗了');
  assert.equal(await clickByText('记下'), true);
  await delay(300);
  p = await probe();
  assert.equal(p.comments, 1, '第一处要记下');
  assert.equal(p.askInput, false, '记下之后输入要收起来');
  assert.equal(p.canvasFocused, true, '记下之后焦点要回到画布（接着拖下一个框）');

  await drag('第二处', [0.5, 0.55], [0.8, 0.85]);
  await typeInto('这里雾太重');
  assert.equal(await clickByText('记下'), true);
  await delay(300);
  p = await probe();
  assert.equal(p.comments, 2, '两处批注都在');

  // ── 2. 第三处正在写时按 Esc：只关这一处 ───────────────────────────
  await drag('第三处', [0.15, 0.6], [0.45, 0.9]);
  await typeInto('这一处先不写');
  const escRes = await keyOnInput('Escape');
  await delay(300);
  p = await probe();
  assert.equal(p.askInput, false, 'Esc 要关掉这一处的输入');
  assert.equal(p.open, true, 'Esc 不许把关看图的窗口关掉（这是本单的正题）');
  assert.equal(p.comments, 2, '前两处批注一个都不许丢');
  assert.deepEqual(p.commentTexts.map(s => s.replace(/.*：/, '')), ['这里太暗了', '这里雾太重'], '两处批注的文字要原样留着');
  stages['输入框上 Esc → 只取消这一处'] = { escRes, comments: p.comments, open: p.open };

  // ── 3. 同一个局面，Esc 直接打在 document 上（外层按同步真值分层）──
  await drag('第四处', [0.2, 0.2], [0.5, 0.5]);
  await typeInto('也不写');
  const docEsc = await keyOnDocument('Escape');
  await delay(300);
  p = await probe();
  assert.equal(p.askInput, false, '外层这一道也要能取消这一处');
  assert.equal(p.open, true, '外层也不许关窗（不许读还停在上一帧的 state）');
  assert.equal(p.comments, 2, '两处批注仍然都在');
  stages['document 上 Esc → 仍只取消这一处'] = { docEsc, comments: p.comments, open: p.open };

  // ── 4. 输入法：组合期间 / 组合刚结束同拍的 Esc 都不许动 ───────────────
  await drag('第五处', [0.3, 0.1], [0.6, 0.3]);
  await execute(`(() => {
    const ta = document.querySelector('.imgview-ask textarea');
    ta.focus();
    ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  })()`);
  await keyOnInput('Escape', { isComposing: true });
  await delay(200);
  p = await probe();
  assert.equal(p.askInput, true, '组合期间的 Esc 归输入法，输入框不许没');
  assert.equal(p.open, true, '组合期间的 Esc 也不许关窗');

  // Chromium 在 Windows 上的次序：compositionend 排在 keydown 之前 → 同拍那只仍是普通 Esc
  await execute(`(() => {
    const ta = document.querySelector('.imgview-ask textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '组合出来的字');
    ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '组合出来的字' }));
  })()`);
  await keyOnInput('Escape');
  await delay(200);
  p = await probe();
  assert.equal(p.askInput, true, '组合刚结束同拍的 Esc 仍归输入法（不许取消这一处）');
  assert.equal(p.askText, '组合出来的字', '同拍那一下不许清掉刚上屏的字');

  // 宽限过去之后，Esc 才是人的意思
  await delay(200);
  await keyOnInput('Escape');
  await delay(300);
  p = await probe();
  assert.equal(p.askInput, false, '宽限之后的 Esc 照常取消这一处');
  assert.equal(p.open, true, '仍然不许关窗');
  stages['输入法闸门'] = { comments: p.comments, open: p.open };

  // ── 5. 「取消」那颗：只关这一处、焦点回画布 ───────────────────────
  await drag('第六处', [0.6, 0.6], [0.9, 0.9]);
  await typeInto('不写了');
  assert.equal(await clickByText('取消'), true);
  await delay(300);
  p = await probe();
  assert.equal(p.askInput, false, '「取消」只关这一处');
  assert.equal(p.open, true, '「取消」更不许关窗');
  assert.equal(p.comments, 2, '批注仍在');
  assert.equal(p.canvasFocused, true, '「取消」之后焦点也要回画布');

  // ── 6. 没有正在写的批注时，Esc 仍能关掉看图（原行为不许丢）────────
  await clickByText('清空');
  await delay(200);
  p = await probe();
  assert.equal(p.comments, 0, '清空要生效（这一条只是为了让下面那条判据干净）');
  await keyOnDocument('Escape');
  await delay(300);
  p = await probe();
  assert.equal(p.open, false, '没有内层编辑时，Esc 照旧关掉看图');
  stages['无内层时 Esc 关窗'] = { open: p.open };

  assert.deepEqual((await execute('window.__fixtureErrors')) || [], [], '整个过程中不许有渲染层未捕获错误');

  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, stages }, null, 2));
  clearTimeout(timeout);
  window.destroy();
  app.quit();
}

timeout = setTimeout(() => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'renderer test timed out' }));
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
}, 90000);

run().catch(async error => {
  const diagnostics = window && !window.isDestroyed()
    ? await window.webContents.executeJavaScript('({ errors: window.__fixtureErrors, html: document.getElementById("root")?.innerHTML?.slice(0, 3000) })').catch(() => null)
    : null;
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diagnostics }));
  clearTimeout(timeout);
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
});
}

let IMG;

async function run() {
  assert.ok(fs.existsSync(electron), 'isolated Electron runtime exists');
  IMG = path.join(media, 'esc-target.png');
  await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .png().toFile(IMG);

  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'imageview-esc-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data: file:; img-src 'self' data: file:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <link rel="stylesheet" href="bundle.css"><style>html,body,#root{height:100%;margin:0;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);

  const childEnv = { ...process.env, ENSOUL_IVESC_PATHS: JSON.stringify({ IMG, MEDIA: media }) };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], {
    cwd: box, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json'))
    ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8')) : null;
  if (!report || !report.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report, output }, null, 2));
  console.log(JSON.stringify({ ok: true, artifactDirectory: box, checks: Object.keys(report.stages), stages: report.stages }, null, 2));
}

run().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
