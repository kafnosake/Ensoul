'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

async function realRenderer() {
  const Module = require('node:module');
  const electron = require('electron');
  const { app, BrowserWindow, ipcMain, session } = electron;
  const made = [];
  const dist = process.env.ENSOUL_LEGACY_DRAFT_DIST || path.join(root, 'dist');
  const main = name => require(path.join(dist, 'main', name));
  app.setPath('userData', process.env.APPDATA);
  app.setPath('sessionData', process.env.LOCALAPPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  for (const flag of ['disable-background-networking', 'disable-component-update', 'no-proxy-server']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  class Hidden extends BrowserWindow {
    constructor(options) {
      super({ ...options, show: false, webPreferences: {
        ...options.webPreferences, offscreen: true, backgroundThrottling: false,
      } });
      made.push(this);
    }
    show() {}
    showInactive() {}
  }

  const load = Module._load;
  Module._load = function (name, ...args) {
    return name === 'electron' ? { ...electron, BrowserWindow: Hidden } : load.call(this, name, ...args);
  };
  const requests = [];
  const draftHandlers = new Map();
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (name, handler) => {
    if (/^chat:(claimDraftMedia|setDraftMedia|startDraftRead|finishDraftRead|getDraftReads|getRejectedDrafts|resolveRejectedDrafts)$/.test(name)) {
      draftHandlers.set(name, handler);
      return;
    }
    if (name !== 'chat:send') return register(name, handler);
    register(name, (event, panelId, text, images) => {
      requests.push({ panelId, text, images });
      event.sender.send('chat:running', { panelId, running: false });
      return { ok: true };
    });
  };
  globalThis.fetch = async () => { throw new Error('fixture blocks network'); };
  main('toast-identity').ensureToastIdentity = () => {};
  main('crash').installCrashGuard = () => {};
  main('host').setHost(main('host-electron').electronHost);
  main('index');

  const wait = async (predicate, label, view) => {
    for (let attempt = 0; attempt < 140; attempt++) {
      try { if (await predicate()) return; } catch { /* The window might still be loading. */ }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(label + (view ? ': ' + await view() : ''));
  };

  try {
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, reply) =>
      reply({ cancel: !/^(file|data):/.test(url) }));
    await wait(() => main('rpc').rpcPick('panel:create'), '主进程尚未注册基础 IPC');
    const { store } = main('store');
    const { windows } = main('windows');
    const { id } = store.createPanel({ kind: 'chat', title: '旧桥发送夹具' });
    store.activate(id);
    const win = windows.createMainWindow();
    const wc = win.webContents;
    const js = script => wc.executeJavaScript(script);
    const field = selector => 'document.querySelector(' + JSON.stringify(`[data-panel-id="${id}"] ${selector}`) + ')';
    const editor = field('.composer textarea');
    const send = field('.composer .send.primary');
    const lastError = () => js(field('.composer-send-err[role=status]') + '?.textContent || ""');
    const canSend = async () => wait(() => js(send + '?.disabled === false'), '发送键不可用', lastError);
    const type = (text) => js(`(() => {
      const input = ${editor};
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', { bubbles:true }));
    })()`);
    const click = () => js(send + '.click()');
    const enter = async () => {
      await js(editor + '.focus()');
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      wc.sendInputEvent({ type: 'char', keyCode: 'Return' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    };
    const ready = async (count) => {
      await wait(() => requests.length === count, '旧发送处理器没有收到第 ' + count + ' 条');
      await wait(() => js(`!!${send} && ${editor}.value === "" && !document.querySelector(".composer .shot img")`),
        '正常提交后待发框没有清空');
    };
    const addImage = (from, color) => js(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 4; canvas.height = 4;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = ${JSON.stringify(color)}; ctx.fillRect(0, 0, 4, 4);
      const image = canvas.toDataURL('image/png');
      const bytes = Uint8Array.from(atob(image.split(',')[1]), ch => ch.charCodeAt(0));
      const file = new File([bytes], "fixture.png", { type: "image/png" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const event = ${JSON.stringify(from)} === "拖放"
        ? new DragEvent("drop", { bubbles:true, cancelable:true, dataTransfer:transfer })
        : new ClipboardEvent("paste", { bubbles:true, cancelable:true, clipboardData:transfer });
      ${editor}.dispatchEvent(event);
      return { image, accepted:event.defaultPrevented };
    })()`);

    await wait(() => js('!!' + editor), '产品 Composer 尚未挂载');
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    for (const [index, via] of [click, enter].entries()) {
      const text = '纯文字发送 ' + index;
      await type(text);
      await canSend();
      await via();
      await ready(index + 1);
      assert.deepEqual(requests[index], { panelId: id, text, images: [] });
    }

    for (const [index, [from, color, via]] of [['拖放', '#b23175', click], ['粘贴', '#417ae8', enter]].entries()) {
      const { image, accepted } = await addImage(from, color);
      assert.equal(accepted, true);
      await wait(() => js('document.querySelector(".composer .shot img")?.getAttribute("src") === ' + JSON.stringify(image)),
        from + '图片未完成实际 FileReader 读取');
      await canSend();
      await via();
      await ready(index + 3);
      assert.deepEqual(requests[index + 2], { panelId: id, text: '', images: [image] });
    }
    // 新主进程收回宿主时可能返回 null，临时读取错误则 reject；两种情况都应允许重新同步。
    let readFailure = 'denied';
    for (const [name, handler] of draftHandlers) {
      register(name, (event, ...args) => {
        if (name === 'chat:getDraftReads' && args[0] === id) {
          if (readFailure === 'denied') return null;
          if (readFailure === 'offline') throw new Error('fixture read interrupted');
        }
        return handler(event, ...args);
      });
    }
    const reloaded = new Promise(resolve => wc.once('did-finish-load', resolve));
    wc.reload();
    await reloaded;
    await wait(() => js('!!' + editor), '新版输入框重新加载');
    await type('保留这份草稿');
    const retryButton = field('.composer-send-err[role=status] button');
    const retryAvailable = () => wait(() => js('!!' + retryButton), '附件状态无法获取时应提供重试', lastError);
    await retryAvailable();
    assert.equal(await js(send + '.disabled'), true);
    await enter();
    assert.equal(requests.length, 4);
    readFailure = 'offline';
    await js(retryButton + '.click()');
    await retryAvailable();
    readFailure = null;
    await js(retryButton + '.click()');
    await canSend();
    await enter();
    await ready(5);
    assert.deepEqual(requests[4], { panelId: id, text: '保留这份草稿', images: [] });
    assert.equal(win.isVisible(), false);
  } finally {
    for (const win of made) if (!win.isDestroyed()) win.destroy();
  }
}

if (process.versions.electron) {
  realRenderer().then(() => require('electron').app.exit(0), (error) => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  require('node:test')('缺少附件 IPC 的旧端仍可用真实 Composer 点击／回车发送纯文字和拖放／粘贴图片', () => {
    const { spawnSync } = require('node:child_process');
    const { testProfileEnv } = require('./isolated-test-profile.cjs');
    const executable = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
      : process.platform === 'win32' ? 'electron.exe' : 'electron';
    const electron = path.join(root, '.electron', process.platform + '-' + process.arch, executable);
    const base = path.resolve(os.tmpdir());
    const box = fs.mkdtempSync(path.join(base, 'ensoul-legacy-draft-'));
    const workspace = path.join(box, 'workspace');
    fs.mkdirSync(workspace);
    const env = { ...process.env, ...testProfileEnv(box), ENSOUL_HEADLESS: '1', ENSOUL_SOURCE_ROOT: box, ENSOUL_WORKSPACE: workspace };
    delete env.ENSOUL_DEV_URL;
    delete env.ELECTRON_RUN_AS_NODE;
    const run = spawnSync(electron, [__filename], { cwd: box, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, box + '\n' + run.stdout + run.stderr);
    assert.equal(path.dirname(box), base);
    fs.rmSync(box, { recursive: true, force: true });
  });
}
