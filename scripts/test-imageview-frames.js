const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');
const sharp = require('sharp');

/**
 * 看图那层的**帧门禁**。
 *
 * 这一层出过的事故都不报错，只在这里"看起来不太对"：
 *   1. 实时预览里一个半截写完的坏帧顶着上屏，把上一张已经解好的帧顶掉；
 *   2. 任何一次 `<img>` 失败把整块预览推进"这张图读不出来"，而且卸载之后再也回不来；
 *   3. 收工时**先报完成、后去解码** —— 成品那次读不出来就永远停在一个假的完成态。
 *
 * 所以这里用真的 Electron + 真的 ImageView + 真的磁盘文件验收三条：
 *   · 正常帧 → 不可读帧 → 正常帧：画面停在上一好帧，之后继续跟着换；
 *   · 成品先失败 → 重试后成功：只有成功了才切图、才标「已完成」；
 *   · 从一张打不开的图切到有效图：不用关窗，且换图之后旧那一路的迟到回调不覆盖新图。
 *
 * 跑：node scripts/test-imageview-frames.js
 * （要 .electron 运行时在；不需要 build —— 它自己用 esbuild 现打包源码）
 */

const root = path.resolve(__dirname, '..');
const electronName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
  : process.platform === 'win32' ? 'electron.exe' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronName);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-imageview-'));
const media = path.join(box, 'media');
fs.mkdirSync(media);

/** 一张真的能解码的小 PNG */
async function makePng(name, color) {
  const raw = Buffer.alloc(16 * 16 * 3);
  for (let i = 0; i < raw.length; i += 3) {
    raw[i] = color[0];
    raw[i + 1] = color[1];
    raw[i + 2] = color[2];
  }
  const p = path.join(media, name);
  await sharp(raw, { raw: { width: 16, height: 16, channels: 3 } }).png().toFile(p);
  return p;
}

/** 一个"读不出来"的帧：扩展名是 png，内容却是半截字节（正是生成中途写到一半的那种） */
function makeBroken(name) {
  const p = path.join(media, name);
  fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00]));
  return p;
}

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
  window.__fixtureBus = { on, emit, current: event => [...(listeners.get(event) || [])] };
  const NativeImage = window.Image;
  const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  const load = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onload');
  window.__decodeSources = [];
  window.__heldImageLoads = [];
  window.Image = function(...args) {
    const image = new NativeImage(...args);
    Object.defineProperty(image, 'src', {
      get: () => source.get.call(image),
      set: value => { window.__decodeSources.push(decodeURIComponent(value)); source.set.call(image, value); },
    });
    Object.defineProperty(image, 'onload', {
      get: () => load.get.call(image),
      set: callback => load.set.call(image, callback && (event => {
        if (window.__holdImageLoads) window.__heldImageLoads.push(() => callback.call(image, event));
        else callback.call(image, event);
      })),
    });
    return image;
  };
  window.__liveInitial = { tasks: [], images: [] };
  window.__favoriteReads = 0;
  window.__setHistory = (old, recent) => {
    window.__historyVisits = 0;
    const model = p => ({ get images() { window.__historyVisits++; return [p]; } });
    const chat = [...Array.from({length: 1200}, () => model(old)), ...recent.map(model)];
    emit('state', { workspace, panels: { 'view-fixture': { chat } }, models: {}, status: {}, commands: [] });
  };

  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => ({ workspace, panels: {}, models: {}, status: {}, commands: [] }), onState: subscribe('state') },
    panel: { patch: async () => true, body: async () => window.__fixturePanel },
    fs: {
      root: async () => workspace,
      list: async () => [],
      read: async rel => {
        if (rel.endsWith('gallery-favorites.json')) window.__favoriteReads++;
        return '';
      },
      readVersioned: async rel => {
        if (rel.endsWith('gallery-favorites.json')) window.__favoriteReads++;
        return { text: '', version: { hash: 'missing', size: 0, mtimeMs: 0 } };
      },
      readJson: async () => ({ status: 'missing' }),
      write: async () => ({ ok: true }),
    },
    tasks: { list: async () => [], onChanged: subscribe('tasks') },
    ui: { onLang: subscribe('lang') },
    shell: { open: async () => null, reveal: async () => null, saveCopy: async () => ({ ok: true }) },
    chat: {
      running: async () => [],
      /* 首帧由这个 Promise 给：真机上它也是"挂载时取一次现况"，所以必须走同一条路 */
      liveState: () => window.__holdSnapshot
        ? new Promise(resolve => { window.__completeSnapshot = resolve; })
        : Promise.resolve(window.__liveInitial),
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
import { usePanelZoom } from ${JSON.stringify(path.join(root, 'src/renderer/ui/ZoomOverlay.tsx').replace(/\\/g, '/'))};
import { ImageView } from ${JSON.stringify(path.join(root, 'src/renderer/ui/ImageView.tsx').replace(/\\/g, '/'))};
import { openImage, openLiveImage, closeImage } from ${JSON.stringify(path.join(root, 'src/renderer/ui/image-open.ts').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

window.__openLive = (p, k) => openLiveImage(p, 'view-fixture', k);
window.__openImg = (p) => openImage(p, 'view-fixture');
window.__close = () => closeImage();
window.__live = (v) => window.__fixtureBus.emit('live', { panelId: 'view-fixture', ...v });

const panels = ['view-fixture', ...Array.from({ length: 7 }, (_, i) => 'idle-' + i)];
function GalleryFixture() {
  usePanelZoom();
  React.useEffect(() => {
    window.__panelZoom = [];
    const record = event => window.__panelZoom.push(event.detail);
    window.addEventListener('ensoul:panel-zoom', record);
    return () => window.removeEventListener('ensoul:panel-zoom', record);
  }, []);
  return <div className="panel-surface" data-panel-id="view-fixture" style={{ height: '100%' }}>
    {panels.map(id => <ImageView panel={id} key={id} />)}
  </div>;
}
createRoot(document.getElementById('root')).render(<GalleryFixture />);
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
/*
 * 子进程是**另一个 Node 上下文**（`(${electronMain.toString()})()` 进去的），
 * 父进程那几条路径的变量它看不见 —— 所以从环境变量把同一份 JSON 带下来。
 */
const { FRAME_A, FRAME_BROKEN, FRAME_C, FRAME_D, FINAL_MISSING, FINAL_REUSED, MEDIA } = JSON.parse(process.env.ENSOUL_IV_PATHS || '{}');
let window;
let timeout;
async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }));
  window = new BrowserWindow({
    width: 1100, height: 800, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  window.webContents.on('render-process-gone', (_event, details) => { throw new Error('renderer gone: ' + details.reason); });
  await window.loadFile(path.join(__dirname, 'fixture.html'));
  const execute = script => window.webContents.executeJavaScript(script);
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await execute('Boolean(window.__fixtureReady)')) break;
    await delay(50);
  }

  /**
   * 画面上此刻"真正显示"的那张图 + 顶栏那句状态。
   * 判据只认**画出来的东西**：`.imgview-frame img` 的 src 与 `.imgview-live` 的文字，
   * 不去读组件内部的 ref —— 内部对而画面对才叫修好了。
   */
  const probe = () => execute(`(() => {
    const img = document.querySelector('.imgview-frame img');
    const blank = document.querySelector('.imgview-blank');
    return {
      src: img ? decodeURIComponent(img.getAttribute('src') || '') : '',
      blank: blank ? blank.textContent : '',
      status: (document.querySelector('.imgview-live') || {}).textContent || '',
      retry: Boolean([...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '重试')),
    };
  })()`);

  const stages = {};

  // ── 1. 正常帧 → 不可读帧 → 正常帧 ────────────────────────────────
  await execute(`window.__liveInitial = { tasks: [{ key: 'k1', preview: ${JSON.stringify(FRAME_A)} }], images: [] }; window.__openLive(${JSON.stringify(FRAME_A)}, 'k1')`);
  await delay(400);
  const first = await probe();
  assert.match(first.src, /frame-a\.png/, '首帧要真的上屏');
  assert.equal(first.blank, '', '首帧正常时不该有错误块');
  const ownerReads = await execute('window.__favoriteReads');
  assert.equal(ownerReads, 1, '一次查看图片只允许所属面板读取收藏清单');
  stages['八块面板打开一张图'] = { favoriteReads: ownerReads };
  window.webContents.debugger.attach('1.3');
  const wheelAt = async selector => {
    const point = await execute(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x:r.x+r.width/2, y:r.y+r.height/2 }; })()`);
    await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseWheel', ...point, deltaX: 0, deltaY: -80, modifiers: 2,
    });
  };
  const zoomPct = () => execute("document.querySelector('.imgview-top .pct, .imgview .pct')?.textContent");
  const initialZoom = await zoomPct();
  await wheelAt('.imgview-stage');
  for (let i = 0; i < 40 && (await zoomPct()) === initialZoom; i++) await delay(20);
  assert.notEqual(await zoomPct(), initialZoom, '滚轮确实缩放了图像');
  assert.deepEqual(await execute('window.__panelZoom'), [], '画布处理后的滚轮不能同时缩放整个面板');
  await wheelAt('.imgview-x');
  for (let i = 0; i < 40 && !await execute('window.__panelZoom.length'); i++) await delay(20);
  assert.deepEqual(await execute('window.__panelZoom'), [{ panelId: 'view-fixture', delta: 0.05 }]);
  stages['Ctrl 滚轮的归属'] = { image: await zoomPct(), panelGestures: 1 };
  window.webContents.debugger.detach();



  await execute(`window.__live({ tasks: [{ key: 'k1', preview: ${JSON.stringify(FRAME_BROKEN)}, note: '采样中' }], images: [] })`);
  await delay(500);
  const duringBroken = await probe();
  assert.match(duringBroken.src, /frame-a\.png/, '不可读的中间帧不许顶掉上一好帧');
  assert.equal(duringBroken.blank, '', '中间掉帧不该把整块预览推进读不出来的错误态');
  assert.equal(duringBroken.status, '采样中', '中间帧失败只不换图，状态照旧说采样中');

  await execute(`window.__live({ tasks: [{ key: 'k1', preview: ${JSON.stringify(FRAME_C)} }], images: [] })`);
  await delay(500);
  const afterBroken = await probe();
  assert.match(afterBroken.src, /frame-c\.png/, '坏帧之后的下一个好帧要照常更新上来');
  stages['正常帧→不可读帧→正常帧'] = { first: first.src, broken: duringBroken.src, next: afterBroken.src };

  // ── 2. 成品先失败 → 重试后成功 ───────────────────────────────────
  await execute(`window.__live({ tasks: [], images: [${JSON.stringify(FINAL_MISSING)}] })`);
  await delay(500);
  const finalFailed = await probe();
  assert.match(finalFailed.src, /frame-c\.png/, '成品读不出来时画面留在上一好帧');
  assert.equal(finalFailed.status, '成品暂不可读', '成品失败要亮出"成品暂不可读"，不能报已完成');
  assert.equal(finalFailed.retry, true, '要给一颗能点的重试');
  assert.ok(!finalFailed.blank.includes('这张图读不出来'), '成品失败不该把整块预览打成读不出来');

  /*
   * 成品「先失败 → 后恢复」：上面那一条是在文件**不存在**时读的（真失败），
   * 这里由测试把它写到盘上（字节从父进程经环境变量传进来，子进程不依赖 sharp），
   * 再点那颗重试 —— 才是真机上"文件后到"的那条时序。
   */
  fs.writeFileSync(path.join(MEDIA, 'final.png'), Buffer.from(String(process.env.ENSOUL_IV_FINAL_B64 || ''), 'base64'));
  await execute(`[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '重试').click()`);
  await delay(600);
  const finalOk = await probe();
  assert.match(finalOk.src, /final\.png/, '重试成功之后才切到成品');
  assert.equal(finalOk.status, '已完成', '只在这时候才标完成');
  assert.equal(finalOk.retry, false, '成功后那颗重试要收掉');
  stages['成品先失败→恢复'] = { failed: finalFailed.status, ok: finalOk.status };

  // ── 3. 打不开的图 → 有效图；换图之后旧回调不覆盖 ────────────────
  await execute(`window.__close(); window.__openImg(${JSON.stringify(FRAME_BROKEN)})`);
  await delay(500);
  const unreadable = await probe();
  assert.ok(unreadable.blank.includes('这张图读不出来'), '打不开的图要如实报出来');
  assert.match(unreadable.blank, /broken/, '报的时候要写清是哪张');
  assert.equal(unreadable.retry, true, '这一页也要留一颗重试（不再是一卸载就锁死）');

  await execute(`window.__openImg(${JSON.stringify(FRAME_D)})`);
  await delay(500);
  const recovered = await probe();
  assert.match(recovered.src, /frame-d\.png/, '从打不开的图切到有效图，不用关窗就能出画面');
  assert.equal(recovered.blank, '', '切过去之后错误块要清掉');

  // 换图之前那一路的迟到帧：不许覆盖新图
  await execute(`window.__live({ tasks: [{ key: 'k1', preview: ${JSON.stringify(FRAME_C)} }], images: [] })`);
  await delay(400);
  const afterLate = await probe();
  assert.match(afterLate.src, /frame-d\.png/, '换图之后旧那一路的迟到回调不许覆盖新图');
  stages['坏图→好图 + 迟到回调'] = { unreadable: unreadable.blank, recovered: recovered.src, late: afterLate.src };

  const galleryPaths = Array.from({ length: 70 }, (_, i) => path.join(MEDIA, 'rail-' + i + '.png'));
  for (const p of galleryPaths) fs.copyFileSync(FRAME_A, p);
  await execute(`window.__setHistory(${JSON.stringify(FRAME_D)}, ${JSON.stringify(galleryPaths)})`);
  await delay(180);
  const history = await execute(`({
    visits: window.__historyVisits,
    rows: [...document.querySelectorAll('.imgview-thumb')].map(b => b.title),
    current: document.querySelector('.imgview-thumb.is-on')?.title,
  })`);
  assert.equal(history.rows.length, 60);
  assert.equal(history.current, 'frame-d.png', '从旧消息打开的那张图必须在缩略图列里可见');
  assert.ok(history.visits <= 65, '缩略图达到显示上限后继续扫描旧消息：' + history.visits);
  stages['长会话缩略图'] = { reads: history.visits, thumbnails: history.rows.length, current: history.current };

  await execute(`window.__liveInitial = { tasks: [{ key: 'k2', preview: ${JSON.stringify(FRAME_A)} }], images: [] }; window.__openLive(${JSON.stringify(FRAME_A)}, 'k2')`);
  await delay(180);
  await execute(`document.querySelector('.imgview-thumb[title="rail-69.png"]').click()`);
  await delay(180);
  await execute(`window.__live({ tasks: [{ key: 'k2', preview: ${JSON.stringify(FRAME_C)} }], images: [] })`);
  await delay(180);
  assert.match((await probe()).src, /rail-69\.png/, '手动查看历史图片后，生成中的下一帧不能覆盖它');
  stages['手动选图退出跟随'] = 'rail-69.png';

  await execute(`window.__holdSnapshot = true; window.__openLive(${JSON.stringify(FRAME_A)}, 'k3')`);
  for (let n = 0; n < 50 && !await execute('typeof window.__completeSnapshot === "function"'); n++) await delay(20);
  await execute(`window.__live({ tasks: [{ key: 'k3', preview: ${JSON.stringify(FRAME_C)} }], images: [] })`);
  for (let n = 0; n < 50 && !(await probe()).src.endsWith('frame-c.png'); n++) await delay(20);
  assert.match((await probe()).src, /frame-c\.png/);
  await execute(`window.__completeSnapshot({ tasks: [{ key: 'k3', preview: ${JSON.stringify(FRAME_A)} }], images: [] })`);
  await delay(200);
  assert.match((await probe()).src, /frame-c\.png/, '迟到的启动快照不能倒退已经显示的实时帧');
  stages['新帧先于初始回执'] = 'frame-c.png';

  const until = async (label, matches) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await matches()) return;
      await delay(20);
    }
    throw new Error('等待 ' + label + ' 超时');
  };
  const decodeCount = name => execute('window.__decodeSources.filter(url => url.split("?")[0].endsWith(' + JSON.stringify(name) + ')).length');
  const openLive = (p, k) => execute('window.__holdSnapshot = false; window.__liveInitial = { tasks: [{ key: '
    + JSON.stringify(k) + ' }], images: [] }; window.__openLive(' + JSON.stringify(p) + ',' + JSON.stringify(k) + ')');
  const preview = (p, k) => ({ tasks: [{ key: k, preview: p }], images: [] });
  const finished = p => ({ tasks: [], images: [p] });
  const broadcast = state => execute('window.__live(' + JSON.stringify(state) + ')');
  const retryFinal = () => execute('document.querySelector(".imgview-acts button.imgview-tool[title*=成品]").click()');
  const errors = [];
  const verify = async (label, test) => {
    try { stages[label] = await test(); }
    catch (error) { errors.push(label + '\n' + error.stack); }
  };

  await verify('同一待解码预览只入队一次', async () => {
    await openLive(FRAME_A, 'dedup');
    await until('第一帧显示', async () => (await probe()).src.includes('frame-a.png'));
    const before = await decodeCount('frame-c.png');
    await execute('for (let i = 0; i < 12; i++) window.__live(' + JSON.stringify(preview(FRAME_C, 'dedup')) + ')');
    const allocated = (await decodeCount('frame-c.png')) - before;
    await until('新帧显示', async () => (await probe()).src.includes('frame-c.png'));
    assert.equal(allocated, 1, '同步连发十二次同一候选只需一次解码');
    return { allocated };
  });

  await verify('初始损坏图同路径成品失败后需显式重试', async () => {
    await openLive(FRAME_BROKEN, 'final-on-broken');
    await until('初始损坏图报错', async () => (await probe()).blank.includes('这张图读不出来'));
    await broadcast(finished(FRAME_BROKEN));
    await until('成品解码得出结果', async () => ['已完成', '成品暂不可读'].includes((await probe()).status));
    assert.equal((await probe()).status, '成品暂不可读', '初始 path 仅挂载且解码失败，不能算完成');
    const before = await decodeCount('frame-broken.png');
    await execute('for (let i = 0; i < 12; i++) window.__live(' + JSON.stringify(finished(FRAME_BROKEN)) + ')');
    assert.equal(await decodeCount('frame-broken.png'), before, '失败的成品应等待用户显式重试');
    fs.copyFileSync(FRAME_D, FRAME_BROKEN);
    await retryFinal();
    await until('同名损坏图重新解码后完成', async () => {
      const view = await probe();
      return view.status === '已完成' && view.blank === '' && view.src.includes('frame-broken.png');
    });
    return { retried: true };
  });

  await verify('已显示的预览被同路径成品替换时读取新字节', async () => {
    await openLive(FRAME_A, 'upgrade');
    await until('初始帧显示', async () => (await probe()).src.includes('frame-a.png'));
    await broadcast(preview(FINAL_REUSED, 'upgrade'));
    const currentSize = () => execute('document.querySelector(".imgview-frame img")?.naturalWidth || 0');
    await until('同名预览显示', async () => (await probe()).src.includes('same-file.png') && await currentSize() === 16);
    const previousSrc = (await probe()).src;
    fs.writeFileSync(FINAL_REUSED, Buffer.from(String(process.env.ENSOUL_IV_FINAL_B64 || ''), 'base64'));
    await broadcast(finished(FINAL_REUSED));
    await until('读取替换后的 24 像素成品', async () => (await probe()).status === '已完成' && await currentSize() === 24);
    assert.notEqual((await probe()).src, previousSrc);
    return { width: await currentSize() };
  });

  const applyAnnotation = 'document.querySelector(".imgview-tools button[title^=合成一张]")';
  const drawMark = async () => {
    await execute('document.querySelector(".imgview-tools button[title^=用笔]").click()');
    await until('画笔工具启用', () => execute('Boolean(document.querySelector(".imgview-draw.is-drawing"))'));
    const point = await execute('(() => { const box = document.querySelector(".imgview-draw").getBoundingClientRect();'
      + 'return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }; })()');
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
    await until('已有笔迹可合成', () => execute('!' + applyAnnotation + '.disabled'));
  };

  await verify('浏览器拒绝导出时保留批注并给出可执行提示', async () => {
    await drawMark();
    await execute('window.__savedCanvasExport = HTMLCanvasElement.prototype.toDataURL; window.__exportDenied = false;'
      + 'HTMLCanvasElement.prototype.toDataURL = function() { window.__exportDenied = true;'
      + 'throw new DOMException("Tainted canvases may not be exported.", "SecurityError"); }; void 0;');
    try {
      await execute(applyAnnotation + '.click()');
      await until('导出已失败并重新就绪', () => execute('window.__exportDenied && !' + applyAnnotation + '.disabled'));
      assert.match((await probe()).status, /浏览器限制了画布导出。请用系统看图器确认原图可读，再重试应用批注。/);
      assert.ok(await execute('Boolean(document.querySelector(".imgview-draw.is-drawing"))'));
      assert.ok(await execute('!' + applyAnnotation + '.disabled'), '失败后可以重试');
      assert.ok(await execute('!document.querySelector(".imgview-tools button[title^=撤销最后一笔]").disabled'), '失败后仍能撤销原来的笔迹');
      return { canRetry: true };
    } finally {
      await execute('void (HTMLCanvasElement.prototype.toDataURL = window.__savedCanvasExport)');
    }
  });

  await verify('批注使用舞台显示的同名成品像素', async () => {
    await execute('window.__annotated = ""; window.addEventListener("ensoul:composer-annotate", event => {'
      + 'window.__annotated = event.detail.url; window.dispatchEvent(new CustomEvent("ensoul:composer-annotate-ack", { detail: { opId: event.detail.opId, ok: true } }));'
      + '}, { once: true });');
    await execute(applyAnnotation + '.click()');
    await until('草稿收到真实合成的 PNG', () => execute('Boolean(window.__annotated)'));
    const pixel = await execute('new Promise((resolve, reject) => {'
      + 'const img = document.createElement("img"); img.onload = () => { const cv = document.createElement("canvas");'
      + 'cv.width = img.naturalWidth; cv.height = img.naturalHeight; const ctx = cv.getContext("2d"); ctx.drawImage(img, 0, 0);'
      + 'resolve([...ctx.getImageData(0, 0, 1, 1).data]); }; img.onerror = reject; img.src = window.__annotated; })');
    assert.deepEqual(pixel, [240, 240, 40, 255]);
    return { pixel };
  });

  await verify('同一路径再次入队时忽略它上一次的解码回执', async () => {
    await openLive(FRAME_A, 'repeat-candidate');
    await until('第一帧显示', async () => (await probe()).src.includes('frame-a.png'));
    await execute('window.__holdImageLoads = true; window.__heldImageLoads = [];');
    try {
      for (const [i, frame] of [FRAME_C, FRAME_D, FRAME_C].entries()) {
        await broadcast(preview(frame, 'repeat-candidate'));
        await until('原生图像解码回执 ' + (i + 1), () => execute('window.__heldImageLoads.length === ' + (i + 1)));
      }
      await execute('window.__heldImageLoads.shift()(); window.__heldImageLoads.shift()();');
      await delay(80);
      assert.match((await probe()).src, /frame-a\.png/, '同路径的旧回执也不能提前覆盖正在显示的帧');
      await execute('window.__heldImageLoads.shift()();');
      await until('只显示最新那次的回执', async () => (await probe()).src.includes('frame-c.png'));
      return { ignored: 2 };
    } finally {
      await execute('window.__holdImageLoads = false; window.__heldImageLoads = [];');
    }
  });

  await verify('成品已送达后清空实时任务仍完成当次解码', async () => {
    await openLive(FRAME_A, 'finish-before-clear');
    await until('清理前订阅就绪', () => execute('window.__fixtureBus.current("live").length === 1'));
    const before = await decodeCount('frame-c.png');
    await execute('window.__live(' + JSON.stringify(preview(FRAME_C, 'finish-before-clear')) + ');'
      + 'for (let i = 0; i < 12; i++) window.__live(' + JSON.stringify(finished(FRAME_C)) + ');'
      + 'window.__live({ tasks: [], images: [] });');
    await until('清空后成品仍完成', async () => {
      const view = await probe();
      return view.status === '已完成' && view.src.includes('frame-c.png');
    });
    const allocated = (await decodeCount('frame-c.png')) - before;
    assert.ok(allocated <= 2, '成品换版本只需一次新解码，重复成品广播不得继续读磁盘');
    return { allocated };
  });

  await verify('手动查看历史时丢弃旧监听已排队的回调', async () => {
    await openLive(FRAME_A, 'old-listener');
    await until('跟随订阅已经安装', () => execute('window.__fixtureBus.current("live").length === 1'));
    await execute('void (window.__oldViewerLive = window.__fixtureBus.current("live")[0])');
    await execute('document.querySelector(' + JSON.stringify('.imgview-thumb[title="rail-69.png"]') + ').click()');
    await until('历史帧上屏', async () => (await probe()).src.includes('rail-69.png'));
    const before = await decodeCount('frame-c.png');
    await execute('window.__oldViewerLive(' + JSON.stringify({ panelId: 'view-fixture', ...preview(FRAME_C, 'old-listener') }) + ')');
    assert.equal(await decodeCount('frame-c.png'), before);
    assert.match((await probe()).src, /rail-69\.png/);
    return { ignored: true };
  });

  await verify('明确点击正在显示的历史缩略图也退出跟随', async () => {
    await execute('window.__setHistory(' + JSON.stringify(FRAME_D) + ', [' + JSON.stringify(FRAME_D) + '])');
    await openLive(FRAME_D, 'same-history');
    await until('同路径历史缩略图还可点击', () => execute('Boolean(document.querySelector(".imgview-thumb.is-on"))'));
    await execute('document.querySelector(".imgview-thumb.is-on").click()');
    await broadcast(preview(FRAME_C, 'same-history'));
    await delay(150);
    assert.match((await probe()).src, /frame-d\.png/);
    assert.equal((await probe()).status, '');
    return { stopped: true };
  });

  assert.deepEqual((await execute('window.__fixtureErrors')) || [], [], '整个过程中不许有渲染层未捕获错误');
  assert.equal(errors.length, 0, errors.join('\n\n'));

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
}, 40000);
run().catch(async error => {
  const diagnostics = window && !window.isDestroyed()
    ? await window.webContents.executeJavaScript('({ errors: window.__fixtureErrors, html: document.getElementById("root")?.innerHTML?.slice(0, 2000) })').catch(() => null)
    : null;
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diagnostics }));
  clearTimeout(timeout);
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
});
}

let FRAME_A, FRAME_BROKEN, FRAME_C, FRAME_D, FINAL_MISSING, FINAL_REUSED, PNG_24;

async function run() {
  assert.ok(fs.existsSync(electron), 'isolated Electron runtime exists');
  FRAME_A = await makePng('frame-a.png', [200, 60, 60]);
  FRAME_BROKEN = makeBroken('frame-broken.png');
  // 生成中的下一帧常常跟上一帧同名（同一个 preview 文件被反复改）：这里刻意让 C 是一个
  // **新名字**，因为真机上预览帧本来就是每帧一个文件；下面 FINAL 那条才验同名替换。
  FRAME_C = await makePng('frame-c.png', [60, 200, 60]);
  FRAME_D = await makePng('frame-d.png', [60, 60, 200]);
  FINAL_MISSING = path.join(media, 'final.png');
  FINAL_REUSED = await makePng('same-file.png', [180, 60, 120]);
  PNG_24 = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 240, g: 240, b: 40 } } })
    .png().toBuffer();

  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'imageview-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data: file:; img-src 'self' data: file:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <link rel="stylesheet" href="bundle.css"><style>html,body,#root{height:100%;margin:0;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);

  // 成品一开始**不存在**（这就是"读不出来"的真原因），中途由测试写到盘上再点重试
  const childEnv = {
    ...process.env,
    ENSOUL_IV_FINAL_B64: PNG_24.toString('base64'),
    ENSOUL_IV_PATHS: JSON.stringify({ FRAME_A, FRAME_BROKEN, FRAME_C, FRAME_D, FINAL_MISSING, FINAL_REUSED, MEDIA: media }),
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], {
    cwd: box, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json'))
    ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8')) : null;
  if (!report?.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report, output }, null, 2));
  console.log(JSON.stringify({
    ok: true, artifactDirectory: box, checks: Object.keys(report.stages), stages: report.stages,
  }, null, 2));
}

run().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
