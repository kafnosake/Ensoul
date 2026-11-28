const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

if (process.versions.electron) {
  run().catch((error) => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  const { spawn } = require('node:child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const binary = process.platform === 'win32' ? 'electron.exe'
    : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  const electron = path.join(root, '.electron', process.platform + '-' + process.arch, binary);
  const child = spawn(electron, [__filename], { env, stdio: 'inherit', windowsHide: true });
  child.on('error', (error) => { console.error(error); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}

async function run() {
  const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
  const vm = require('node:vm');
  const ts = require('typescript');
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-run-hud-ui-'));
  app.setName('ensoul-run-hud-ui-test');
  app.setPath('userData', path.join(output, 'profile'));
  app.setPath('sessionData', path.join(output, 'profile'));
  await app.whenReady();

  const plugin = path.join(root, 'plugins/run-hud');
  const file = path.join(plugin, 'index.js');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const page = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'pageHtml');
  assert(page, 'HUD page template is present');
  const names = ['ROWS_MAX', 'ROW_H', 'DOT_W', 'DOT_H', 'HUD_W'];
  const constants = Object.fromEntries(source.statements
    .filter(ts.isVariableStatement)
    .flatMap((node) => [...node.declarationList.declarations])
    .filter((node) => names.includes(node.name.getText(source)))
    .map((node) => {
      assert(node.initializer && ts.isNumericLiteral(node.initializer), 'HUD size is a numeric constant');
      return [node.name.getText(source), Number(node.initializer.text)];
    }));
  assert.deepEqual(Object.keys(constants).sort(), names.sort());
  const { ROW_H, DOT_W, DOT_H, HUD_W } = constants;
  const html = vm.runInNewContext(page.getText(source) + '\npageHtml()', constants);
  const actions = [];
  const jumps = [];
  const layouts = [];
  const errors = [];
  let asks = [];
  let ready = false;
  let closed = 0;
  let shown = false;
  ipcMain.handle('chat:asks', () => asks);
  ipcMain.on('run-hud:action', (_event, action) => actions.push(action));
  ipcMain.on('run-hud:jump', (_event, id) => jumps.push(id));
  ipcMain.on('run-hud:layout', (_event, layout) => layouts.push(layout));
  ipcMain.on('run-hud:ready', () => { ready = true; });
  ipcMain.on('run-hud:close', () => { closed++; });

  const win = new BrowserWindow({
    width: HUD_W, height: 320, show: false, frame: false, transparent: true, skipTaskbar: true,
    webPreferences: {
      preload: path.join(plugin, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      offscreen: true, backgroundThrottling: false,
    },
  });
  try {
    win.on('show', () => { shown = true; });
    const wc = win.webContents;
    wc.on('console-message', (event) => {
      if (event.level === 'error') errors.push(event.message);
    });
    wc.on('render-process-gone', (_event, details) => errors.push(details.reason));
    await wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const js = (source) => wc.executeJavaScript(source);
    const push = (payload) => js('window.__hud(' + JSON.stringify(payload) + ')');
    const visible = (id) => js('!document.getElementById(' + JSON.stringify(id) + ').hidden');
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function until(predicate, label) {
      for (let attempt = 0; attempt < 125; attempt++) {
        if (await predicate()) return;
        await delay(24);
      }
      assert.fail(label);
    }
    async function inputMove(id, button = 'left', travel = false) {
      const selector = JSON.stringify(id);
      const { x, y } = await js('(() => { const r = document.querySelector(' + selector + ').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()');
      wc.sendInputEvent({ type: 'mouseMove', x, y });
      wc.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 });
      if (travel) {
        await delay(30);
        wc.sendInputEvent({ type: 'mouseMove', x: x + 14, y, button });
        await delay(30);
        wc.sendInputEvent({ type: 'mouseMove', x, y, button });
        await delay(30);
      }
      wc.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 });
    }
    async function key(id, keyCode, modifiers) {
      assert.equal(await js('document.querySelector(' + JSON.stringify(id) + ').focus(); document.activeElement.matches(' + JSON.stringify(id) + ')'), true);
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      wc.sendInputEvent({ type: 'char', keyCode, modifiers });
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    }
    async function capture(name, width, height) {
      await js('document.activeElement.blur()');
      wc.sendInputEvent({ type: 'mouseLeave', x: 0, y: 0 });
      const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      const crop = image.crop({ x: 0, y: 0, width, height });
      assert.equal(crop.isEmpty(), false, name + ' compositor capture');
      fs.writeFileSync(path.join(output, name + '.png'), crop.toPNG());
    }

    await until(() => ready, 'preload announces readiness');

    // 产品的缩放入口只改变工作台窗口。HUD 和截图使用各自的像素坐标。
    const zoom = require('../dist/main/zoom');
    zoom.setZoom(1.65);
    assert.equal(wc.getZoomFactor(), 1, '改变工作台缩放时小圆点要保持原始点击尺寸');
    const rendererPage = path.join(output, 'zoom-fixture.html');
    fs.writeFileSync(rendererPage, '<!doctype html><title>zoom fixture</title>');
    const createHidden = scale => new BrowserWindow({
      show: false, webPreferences: { offscreen: true, zoomFactor: scale },
    });
    const shell = createHidden(1.65), widget = createHidden(1), captureWindow = createHidden(1.25);
    try {
      zoom.registerWindowZoom(shell, false);
      zoom.registerWindowZoom(widget, true);
      await Promise.all([
        shell.loadFile(rendererPage, { query: { mode: 'main' } }),
        widget.loadFile(rendererPage, { query: { mode: 'widget', panel: 'fixture-widget' } }),
        captureWindow.loadFile(rendererPage, { query: { mode: 'shot', shotPanel: 'fixture-panel' } }),
      ]);
      zoom.setZoom(1.5);
      assert.equal(shell.webContents.getZoomFactor(), 1.5, '工作台跟随设置');
      assert.equal(widget.webContents.getZoomFactor(), 1, '桌面组件保留 100%');
      assert.equal(captureWindow.webContents.getZoomFactor(), 1.25, '截图保留调用方指定的比例');
      assert.equal(wc.getZoomFactor(), 1);
    } finally {
      for (const other of [shell, widget, captureWindow]) other.destroy();
      zoom.setZoom(1);
    }

    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });

    await push({ dot: true, rows: [], total: 0, more: 0, origin: 'br' });
    assert.equal(await js('document.querySelector("button#hud-dot") instanceof HTMLButtonElement'), true, 'idle dot is an actual button');
    assert.equal(await visible('hud-dot'), true);
    assert.equal(await visible('hud-card'), false);
    assert.deepEqual(await js('(() => { const dot = document.getElementById("hud-dot"); return [dot.offsetWidth, dot.offsetHeight, getComputedStyle(dot).getPropertyValue("-webkit-app-region")]; })()'), [DOT_W, DOT_H, 'no-drag']);
    const dotAnimationState = () => js('document.querySelector("#hud-dot").getAnimations()[0]?.playState || ""');
    await delay(180);
    assert.equal(await dotAnimationState(), 'paused', 'the first entrance waits through hidden loading');
    wc.send('run-hud:shown');
    await until(async () => await dotAnimationState() === 'running', 'the first entrance plays on reveal');
    await until(async () => await dotAnimationState() === '', 'the first entrance finishes');
    wc.send('run-hud:shown');
    await push({ dot: true, rows: [], total: 0, more: 0, origin: 'br' });
    assert.equal(await dotAnimationState(), '', 'repeated reveal and identical data do not replay the entrance');
    await capture('dot', DOT_W, DOT_H);
    for (const scale of [1, 1.25, 1.5]) {
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: HUD_W, height: 320, deviceScaleFactor: scale, mobile: false,
      });
      await push({ dot: false });
      await push({ dot: true });
      const x = 2;
      const y = DOT_H / 2;
      assert.equal(await js(`(() => {
        const dot = document.getElementById('hud-dot');
        const animation = dot.getAnimations()[0];
        animation.pause();
        animation.currentTime = 0;
        return document.elementFromPoint(${x}, ${y})?.closest('button')?.id;
      })()`), 'hud-dot', 'the painted dot edge is clickable on the first keyframe at ' + scale);
      wc.sendInputEvent({ type: 'mouseMove', x, y });
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      await until(() => actions.at(-1) === 'expand', 'first frame edge click reaches main at ' + scale);
      actions.length = 0;
      await js('document.querySelector("#hud-dot").getAnimations()[0].finish()');
    }
    await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    await inputMove('#hud-dot', 'left', true);
    await delay(50);
    assert.deepEqual(actions, [], 'moving across the button and back never expands it');
    await inputMove('#hud-dot');
    await until(() => actions.length === 1, 'pointer click requests expand');
    await key('#hud-dot', 'Enter');
    await until(() => actions.length === 2, 'Enter requests expand');
    await key('#hud-dot', 'Space');
    await until(() => actions.length === 3, 'Space requests expand');
    await inputMove('#hud-dot', 'right');
    await until(() => actions.length === 4, 'right click requests native menu');
    assert.deepEqual(actions, ['expand', 'expand', 'expand', 'menu']);
    await key('#hud-dot', 'F10', ['shift']);
    await until(() => actions.length === 5 && actions.at(-1) === 'menu', 'Shift+F10 requests native menu');
    await js('window.hudBridge.action("unrecognized")');

    await push({ dot: false, rows: [], total: 0, more: 0 });
    assert.equal(await visible('hud-dot'), false);
    assert.equal(await visible('hud-card'), true);
    assert.match(await js('document.querySelector("#hud-card").innerText'), /暂无运行中的会话/);
    assert.equal(await js('getComputedStyle(document.querySelector("#hud-drag")).getPropertyValue("-webkit-app-region")'), 'drag');
    assert.equal(await js('getComputedStyle(document.querySelector("#hud-open")).getPropertyValue("-webkit-app-region")'), 'no-drag');
    assert.equal(await js('getComputedStyle(document.querySelector("#hud-card")).animationName !== "none"'), true);
    await until(() => layouts.some((item) => !item.dot && item.cardH >= 44 && item.rows === 0), 'idle card sends measured content height');
    const firstFrame = await js(`(() => {
      const card = document.querySelector('#hud-card');
      window.__hud({ dot: true });
      void card.offsetWidth;
      window.__hud({ dot: false });
      const animation = card.getAnimations().find(a => a.animationName === 'expand');
      animation.pause();
      animation.currentTime = 0;
      const rect = card.getBoundingClientRect();
      const full = Math.abs(rect.width - card.offsetWidth) < 0.5 && Math.abs(rect.left) < 0.5;
      animation.finish();
      return full;
    })()`);
    assert.equal(firstFrame, true, 'the card covers the native hit area even on its first frame');
    const cardSize = () => js('(() => { const card = document.querySelector("#hud-card"); return [card.offsetWidth, card.offsetHeight, getComputedStyle(card).transformOrigin]; })()');
    for (const origin of ['tl', 'tr', 'bl', 'br']) {
      await push({ origin });
      const [width, height, actual] = await cardSize();
      const x = origin.endsWith('r') ? width - DOT_W / 2 : DOT_W / 2;
      const y = origin.startsWith('b') ? height - DOT_H / 2 : DOT_H / 2;
      const [actualX, actualY] = actual.split(' ').map(parseFloat);
      assert(Math.abs(actualX - x) <= 0.5 && Math.abs(actualY - y) <= 0.5,
        'card animation starts at the dot center in ' + origin);
    }
    await push({ origin: 'tl', originX: 143, originY: 40 });
    const [, , customOrigin] = await cardSize();
    assert.equal(customOrigin, '143px 40px', 'a dragged dot can anchor the transition inside the card');
    await delay(200);
    await capture('idle', HUD_W, layouts.at(-1).cardH);
    const [grip, closeControl] = await js(`['#hud-drag', '#hud-close'].map(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
    })`);
    const actionCountBeforeDrag = actions.length;
    wc.sendInputEvent({ type: 'mouseMove', ...grip });
    wc.sendInputEvent({ type: 'mouseDown', ...grip, button: 'left', clickCount: 1 });
    await delay(30);
    wc.sendInputEvent({ type: 'mouseMove', ...closeControl, button: 'left' });
    wc.sendInputEvent({ type: 'mouseUp', ...closeControl, button: 'left', clickCount: 1 });
    await delay(50);
    assert.equal(closed, 0, 'releasing a drag over the close control does not close the HUD');
    assert.equal(actions.length, actionCountBeforeDrag, 'releasing a drag does not trigger a control');
    await inputMove('#hud-open');
    await until(() => actions.at(-1) === 'open-main', 'open button reaches main IPC');
    await inputMove('#hud-close');
    await until(() => closed === 1, 'close button reaches existing close IPC');
    const priorActionCount = actions.length;
    await inputMove('#hud-collapse');
    await until(() => actions.length === priorActionCount + 1 && actions.at(-1) === 'collapse', 'collapse button requests fold');
    await key('#hud-open', 'Escape');
    await until(() => actions.length === priorActionCount + 2 && actions.at(-1) === 'collapse', 'Escape requests collapse');

    await push({ dot: true, rows: [], total: 0 });
    assert.equal(await js('getComputedStyle(document.querySelector("#hud-dot")).animationName !== "none"'), true);
    const job = { panelId: 'running', title: '检查构建', step: '验证布局', elapsed: '8s' };
    await push({ dot: false, rows: [job], total: 1 });
    await until(() => layouts.at(-1)?.cardH > 0 && layouts.at(-1)?.rows === 1, 'running card reports rows');
    assert.equal(await js('document.querySelector("[data-pid=running]").offsetHeight'), ROW_H, 'running row uses production sizing');
    await delay(210);
    const priorLayoutCount = layouts.length;
    await js('document.querySelector("[data-pid=running]").focus(); window.beforeTick = document.activeElement');
    await push({ dot: false, rows: [{ ...job, elapsed: '9s' }], total: 1 });
    assert.deepEqual(await js('[window.beforeTick === document.activeElement, document.activeElement.textContent.includes("9s"), document.querySelector("#hud-card").getAnimations().length]'), [true, true, 0]);
    assert.equal(layouts.length, priorLayoutCount, 'elapsed tick does not trigger another layout report');
    await key('[data-pid=running]', 'Enter');
    await until(() => jumps.includes('running'), 'running row still jumps to its panel');

    asks = [{ panelId: 'approval', title: '整理会议纪要' }];
    await until(() => layouts.at(-1)?.asks === 1, 'polled approvals feed layout');
    assert.match(await js('document.querySelector("[data-pid=approval]").innerText'), /等你确认/);
    await inputMove('[data-pid=approval]');
    await until(() => jumps.includes('approval'), 'approval row still jumps to its panel');
    await capture('running', HUD_W, layouts.at(-1).cardH);

    const maxCardHeight = 360;
    win.setContentSize(HUD_W, maxCardHeight);
    await until(() => js('innerHeight >= ' + maxCardHeight), 'test viewport matches the native height limit');
    const running = [job, { ...job, panelId: 'runtime-two' }, { ...job, panelId: 'runtime-three' }];
    await push({ rows: running, total: 5, more: 2 });
    asks = Array.from({ length: 12 }, (_, index) => ({ panelId: 'approval-' + (index + 1), title: '待确认 ' + (index + 1) }));
    await until(() => layouts.at(-1)?.asks === asks.length, 'all 12 approvals reach the main process');
    assert.equal(await js('document.querySelectorAll("#hud-asks .row").length'), asks.length);
    assert.match(await js('document.getElementById("hud-label").textContent'), /12.*待确认/);
    assert(layouts.at(-1).cardH <= maxCardHeight, 'the card height stays within the native limit');

    const scroller = '#hud-content';
    const scrollPosition = () => js('(() => { const list = document.querySelector("#hud-content"); return [list.scrollTop, list.scrollHeight - list.clientHeight]; })()');
    const headerY = () => js('document.querySelector("#hud-open").getBoundingClientRect().y');
    const beforeScroll = await headerY();
    const [top, bottom] = await scrollPosition();
    assert.equal(top, 0);
    assert(bottom > 0, 'an overflowing card provides a scroll range');
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 80, y: 85, deltaY: 1200, deltaX: 0 });
    await until(async () => Math.abs((await scrollPosition())[0] - bottom) <= 1, 'real wheel input reaches the bottom');
    assert.equal(await headerY(), beforeScroll, 'the top controls stay pinned');
    assert.equal(await js('document.querySelector("#hud-more").getBoundingClientRect().bottom <= document.querySelector(' + JSON.stringify(scroller) + ').getBoundingClientRect().bottom + 1'), true, 'the final running summary is visible at the bottom');
    await inputMove('[data-pid=approval-12]');
    await until(() => jumps.includes('approval-12'), 'the final approval is clickable after scrolling');
    const afterScrollActions = actions.length;
    await inputMove('#hud-open');
    await until(() => actions.length === afterScrollActions + 1 && actions.at(-1) === 'open-main', 'header controls are usable after scrolling');

    await push({ dot: true, rows: running, total: 5, more: 2 });
    assert.equal(await visible('hud-dot'), true);
    assert.equal(await visible('hud-card'), false, 'a populated payload preserves the explicit collapsed state');
    await until(() => layouts.at(-1)?.dot && layouts.at(-1)?.asks === asks.length && layouts.at(-1)?.cardH === 0, 'collapsed approval count remains visible to main');

    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    assert.equal(await js('matchMedia("(prefers-reduced-motion: reduce)").matches'), true);
    await push({ dot: false, rows: [job], total: 1 });
    assert.equal(await js('document.querySelector("#hud-card").getAnimations().length'), 0);
    await until(() => !layouts.at(-1)?.dot, 'reduced motion preserves sizing');
    assert.equal(await js('document.querySelector("#hud-card").offsetHeight'), layouts.at(-1).cardH);
    await push({ dot: true });
    assert.equal(await js('document.getElementById("hud-dot").getAnimations({subtree:true}).length'), 0,
      'reduced motion skips both the dot and its inner animation');
    assert.equal(shown, false, 'test window never appeared on the desktop');
    assert.deepEqual(errors, [], 'renderer errors');
    console.log('Run HUD hidden Electron UI passed. Screenshots: ' + output);
  } finally {
    win.destroy();
  }
  app.exit(0);
}
