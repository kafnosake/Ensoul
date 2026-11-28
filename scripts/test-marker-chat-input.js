'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGioAAAAASUVORK5CYII=';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function testWindow() {
  const Module = require('node:module');
  const electron = require('electron');
  const { app, BrowserWindow, ipcMain, session } = electron;
  const windowsMade = [];
  const main = name => require(path.join(root, 'dist/main', name));

  class Hidden extends BrowserWindow {
    constructor(options) {
      super({ ...options, show: false, webPreferences: {
        ...options.webPreferences, offscreen: true, backgroundThrottling: false,
      } });
      windowsMade.push(this);
    }
    show() {}
    showInactive() {}
    static getAllWindows() { return windowsMade.filter(win => !win.isDestroyed()); }
  }

  const load = Module._load;
  Module._load = function (name, ...args) {
    return name === 'electron' ? { ...electron, BrowserWindow: Hidden } : load.call(this, name, ...args);
  };
  app.setPath('userData', process.env.APPDATA);
  app.setPath('sessionData', process.env.LOCALAPPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  for (const flag of ['disable-background-networking', 'disable-component-update', 'no-proxy-server']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
  globalThis.fetch = async () => { throw new Error('fixture blocks network'); };
  main('toast-identity').ensureToastIdentity = () => {};
  main('crash').installCrashGuard = () => {};
  main('host').setHost(main('host-electron').electronHost);

  const sends = [];
  const captures = [];
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (name, handler) => {
    if (['chat:send', 'chat:steer', 'chat:enqueue'].includes(name)) {
      return register(name, (_event, panelId, text) => {
        sends.push({ name, panelId, text });
        return { ok: true, accepted: true };
      });
    }
    if (name === 'ui:captureRect') {
      return register(name, (_event, rect) => new Promise(resolve => captures.push({ rect, resolve })));
    }
    return register(name, handler);
  };
  main('index');

  async function wait(predicate, description) {
    for (let retry = 0; retry < 140; retry++) {
      if (await predicate()) return;
      await pause(25);
    }
    assert.fail(description);
  }

  try {
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, reply) =>
      reply({ cancel: !/^(file|data):/.test(url) }));
    await wait(() => main('rpc').rpcPick('panel:create'), '主端尚未注册接线');
    const { store } = main('store');
    const { windows } = main('windows');
    const panel = store.createPanel({ kind: 'chat', title: '标记目标' });
    const other = store.createPanel({ kind: 'chat', title: '另一个会话' });
    const right = store.createPanel({ kind: 'chat', title: '右侧会话' });
    const leftTab = node => node.type === 'tabs' ? node.panels.includes(panel.id) && node.id
      : node.children.map(leftTab).find(Boolean);
    assert.equal(store.dock(right.id, { where: 'main', tabId: leftTab(store.publicState().layout), mode: 'right' }), true);
    store.patchPanel(panel.id, { draft: 'abcdef' });
    store.activate(panel.id);
    const win = windows.createMainWindow();
    const wc = win.webContents;
    const js = code => wc.executeJavaScript(code);
    const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
    const editorFor = id => find('.panel-surface[data-panel-id="' + id + '"] .composer textarea');
    const editor = editorFor(panel.id);
    const state = (id = panel.id) => js(`(() => {
      const field = ${editorFor(id)};
      const box = field.closest('.composer');
      return {
        text: field.value,
        start: field.selectionStart,
        end: field.selectionEnd,
        quotes: box.querySelectorAll('.composer-quotes .quote-badge').length,
        images: box.querySelectorAll('.shots-row .shot').length,
      };
    })()`);
    await new Promise(resolve => wc.once('did-finish-load', resolve));
    await wait(() => js(editor + '?.value === "abcdef"'), '真实输入框未加载');
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const mouse = (type, x, y, modifiers = 0, pressed = false) =>
      wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, x, y, modifiers, button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: pressed ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1,
      });
    const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
      const input = { key, code, windowsVirtualKeyCode, modifiers };
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...input });
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...input });
    };
    const select = async id => {
      await js(find('.tab[data-panel-id="' + id + '"] .tab-select') + '.click()');
      await wait(() => js('Boolean(' + editorFor(id) + ')'), '标签未切换到目标');
    };
    const point = expression => js(`(() => {
      const r = ${expression}.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    })()`);
    const mark = async (over = editor) => {
      await js(`${editor}.focus(); ${editor}.setSelectionRange(3, 3)`);
      await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
      const r = await point(over);
      await mouse('mouseMoved', r.x + 4, r.y + 4);
      await mouse('mousePressed', r.x + 2, r.y + 2, 1, true);
      await mouse('mouseMoved', r.x + r.w - 2, r.y + r.h - 2, 1, true);
      await mouse('mouseReleased', r.x + r.w - 2, r.y + r.h - 2, 1);
      const candidate = find('.ensoul-mark-box');
      await wait(() => js('Boolean(' + candidate + ')'), 'Alt 拖动未框出候选');
      const p = await point(candidate);
      const x = p.x + p.w / 2;
      const y = p.y + p.h / 2;
      await mouse('mouseMoved', x, y);
      await mouse('mousePressed', x, y, 0, true);
      await mouse('mouseReleased', x, y);
      await wait(() => js('Boolean(document.querySelector(".ensoul-mark-box.is-picked"))'), '候选未编号');
    };

    const rightEditor = editorFor(right.id);
    await mark(rightEditor);
    assert.equal(await js('document.activeElement === ' + editor), true);
    await key('Enter', 'Enter', 13, 2);
    await wait(() => captures.length === 1, '标记快捷键未请求截图');
    await pause(80);
    assert.deepEqual(sends, [], '标记快捷键不应发送聊天草稿');
    await key('Enter', 'Enter', 13, 2);
    await pause(50);
    assert.equal(captures.length, 1, '重复按键不能重复截图');
    captures[0].resolve({ ok: true, file: image });
    await wait(async () => (await state()).quotes === 1, '说明未进引用徽章');
    assert.deepEqual(await state(), { text: 'abcdef', start: 3, end: 3, quotes: 1, images: 1 });
    assert.equal((await state(right.id)).quotes, 0, '标注的右侧控件不应成为快捷键的收件人');

    const applyByMouse = async () => {
      const r = await point(find('.ensoul-mark-btn.is-primary'));
      const x = r.x + r.w / 2;
      const y = r.y + r.h / 2;
      await mouse('mouseMoved', x, y);
      await mouse('mousePressed', x, y, 0, true);
      await mouse('mouseReleased', x, y);
    };
    await mark(rightEditor);
    await applyByMouse();
    await wait(() => captures.length === 2, '标记按钮未请求截图');
    captures[1].resolve({ ok: true, file: image });
    await wait(async () => (await state()).quotes === 2, '标记按钮没有投递给左侧聚焦会话');
    assert.equal((await state(right.id)).quotes, 0);

    await mark();
    await js(rightEditor + '.focus()');
    await applyByMouse();
    await wait(() => captures.length === 3, '焦点切换后标记按钮未请求截图');
    captures[2].resolve({ ok: true, file: image });
    await wait(async () => (await state(right.id)).quotes === 1, '换焦后的右侧会话没有收到图和说明');
    assert.equal((await state(right.id)).images, 1);
    assert.equal((await state()).quotes, 2);

    await mark();
    await applyByMouse();
    await wait(() => captures.length === 4, '屏幕截图未开始');
    await select(other.id);
    await select(panel.id);
    await js(`${editor}.focus(); ${editor}.setSelectionRange(3, 3)`);
    await wc.debugger.sendCommand('Input.insertText', { text: '中' });
    captures[3].resolve({ ok: true, file: image });
    await wait(() => js(find('.ensoul-mark-hint') + '?.textContent.includes("输入框")'), '切标签后应说明截图未加入新草稿');
    assert.deepEqual(await state(), { text: 'abc中def', start: 4, end: 4, quotes: 2, images: 2 });
    await key('Escape', 'Escape', 27, 0);
    await wait(() => js('!document.querySelector(".ensoul-mark-root")'), '已保留的标记未关闭');

    await mark();
    await applyByMouse();
    await wait(() => captures.length === 5, '截图未开始，无法验证等待期间换焦');
    await js(rightEditor + '.focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: '右侧草稿' });
    await js(rightEditor + ".setSelectionRange(1, 3, 'backward')");
    captures[4].resolve({ ok: true, file: image });
    await wait(async () => (await state()).quotes === 3, '截图仍应进入提交时选择的草稿');
    assert.equal(await js('document.activeElement === ' + rightEditor), true, '送达引用不能打断另一边正在输入的文字');
    assert.equal(await js(rightEditor + '.selectionDirection'), 'backward');
    await wc.debugger.sendCommand('Input.insertText', { text: '新' });
    assert.equal((await state(right.id)).text, '右新稿');
    assert.equal((await state()).text, 'abc中def');
    assert.deepEqual(sends, []);
    assert.equal(win.isVisible(), false);
  } finally {
    for (const win of windowsMade) if (!win.isDestroyed()) win.destroy();
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  testWindow().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else {
  require('node:test')('控件标记专用快捷键不发送草稿，迟到截图不会写到切回后新挂载的输入框', () => {
    const { spawnSync } = require('node:child_process');
    const { testProfileEnv } = require('./isolated-test-profile.cjs');
    const name = process.platform === 'win32' ? 'electron.exe'
      : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
    const electron = path.join(root, '.electron', process.platform + '-' + process.arch, name);
    const base = path.resolve(os.tmpdir());
    const box = fs.mkdtempSync(path.join(base, 'ensoul-marker-chat-'));
    const workspace = path.join(box, 'workspace');
    const tmp = path.join(box, 'tmp');
    fs.mkdirSync(workspace);
    fs.mkdirSync(tmp);
    const env = { ...process.env, ...testProfileEnv(box), TEMP: tmp, TMP: tmp, TMPDIR: tmp,
      ENSOUL_HEADLESS: '1', ENSOUL_SOURCE_ROOT: box, ENSOUL_WORKSPACE: workspace };
    delete env.ENSOUL_DEV_URL;
    delete env.ELECTRON_RUN_AS_NODE;
    const run = spawnSync(electron, [__filename], { cwd: box, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, box + '\n' + run.stdout + run.stderr);
    assert.equal(path.dirname(box), base);
    fs.rmSync(box, { recursive: true, force: true });
  });
}
