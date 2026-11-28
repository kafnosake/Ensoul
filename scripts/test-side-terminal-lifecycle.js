const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const esbuild = require('esbuild');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const root = path.resolve(__dirname, '..');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-term-lifecycle-'));
isolateTestProfile(box);
const renderer = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { Terminal } from '@xterm/xterm';",
  "import { SideTerminal } from './src/renderer/panel/SideTerminal';",
  "window.painted = [];",
  "const write = Terminal.prototype.write;",
  "Terminal.prototype.write = function(data, ...args) { window.painted.push(data); return write.call(this, data, ...args); };",
  "function Fixture() {",
  "  const [panel, setPanel] = React.useState('A');",
  "  window.switchPanel = setPanel;",
  "  return <SideTerminal panelId={panel} cwd={'fixture-' + panel} />;",
  "}",
  "localStorage.setItem('ensoul.lang', 'zh');",
  "createRoot(document.getElementById('root')).render(<Fixture />);",
].join('\n');

function preload() {
  const { contextBridge, ipcRenderer } = require('electron');
  const exits = [];
  const on = (channel, callback) => {
    const listener = (_event, value) => {
      if (channel === 'term:exit') exits.push(value.exitCode);
      callback(value);
    };
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.off(channel, listener);
  };
  const invoke = name => (...args) => ipcRenderer.invoke('term:' + name, ...args);
  contextBridge.exposeInMainWorld('ensoul', {
    mode: 'main',
    term: {
      start: invoke('start'), restart: invoke('restart'), write: invoke('write'), resize: invoke('resize'),
      onData: callback => on('term:data', callback), onExit: callback => on('term:exit', callback),
      observedExit: code => exits.includes(code),
      writesSent: invoke('fixture-writes'),
    },
  });
}

async function electronMain() {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  app.setPath('userData', process.env.APPDATA);
  app.setPath('sessionData', process.env.APPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');

  const pending = [];
  const writes = [];
  const resizes = [];
  for (const name of ['start', 'restart']) {
    ipcMain.handle('term:' + name, (_event, panelId, cwd) =>
      new Promise(resolve => pending.push({ name, panelId, cwd, resolve })));
  }
  ipcMain.handle('term:write', (_event, panelId, data) => { writes.push({ panelId, data }); return { ok: true }; });
  ipcMain.handle('term:fixture-writes', () => writes.length);
  ipcMain.handle('term:resize', (_event, panelId, cols, rows) => { resizes.push({ panelId, cols, rows }); return true; });

  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] },
    ({ url }, answer) => answer({ cancel: !/^(file|data):/.test(url) }));
  const window = new BrowserWindow({
    show: false,
    width: 850,
    height: 560,
    webPreferences: {
      offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      preload: path.join(__dirname, 'bridge.cjs'),
    },
  });

  try {
    await window.loadFile(path.join(__dirname, 'index.html'));
    const contents = window.webContents;
    const execute = source => contents.executeJavaScript(source);
    contents.debugger.attach('1.3');
    const control = (command, parameters) => contents.debugger.sendCommand(command, parameters);
    const until = async (label, check) => {
      for (let i = 0; i < 90; i += 1) {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      throw new Error(label);
    };
    const request = async (name, panelId) => {
      await until('缺少真实 IPC 请求 ' + name + ' ' + panelId, () => pending.length > 0);
      const next = pending.shift();
      assert.equal(next.name, name);
      assert.equal(next.panelId, panelId);
      assert.equal(next.cwd, 'fixture-' + panelId);
      return next.resolve;
    };
    const status = () => execute('({head:document.querySelector(".term-bar-path")?.textContent, dead:document.querySelector(".term-dead")?.textContent, error:document.querySelector(".term-err")?.textContent, busy:document.querySelector(".term-restart")?.disabled})');
    const emitExit = async (panelId, instanceAt, exitCode) => {
      contents.send('term:exit', { panelId, instanceAt, exitCode });
      await until('退出通知未进入原生 bridge ' + exitCode, () => execute('window.ensoul.term.observedExit(' + exitCode + ')'));
    };
    const snap = (shell, instanceAt, text, extra = {}) => ({ ok: true, alive: true, shell, cwd: '/profile', instanceAt, seqAt: 1, text, ...extra });
    const type = async (key) => {
      await execute('document.querySelector(".xterm-helper-textarea").focus()');
      const parameters = { key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
      await control('Input.dispatchKeyEvent', { ...parameters, type: 'rawKeyDown' });
      await control('Input.dispatchKeyEvent', { ...parameters, type: 'char', text: key });
      await control('Input.dispatchKeyEvent', { ...parameters, type: 'keyUp' });
    };
    const restart = async panelId => {
      const point = await execute('(() => {const r=document.querySelector(".term-restart").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
      for (const phase of ['mousePressed', 'mouseReleased']) {
        await control('Input.dispatchMouseEvent', { ...point, type: phase, button: 'left', clickCount: 1 });
      }
      return request('restart', panelId);
    };
    const writesSent = () => execute('window.ensoul.term.writesSent()');
    const expectDead = async (shell, code) => {
      await until('未收到 ' + shell + ' 的回执', async () => { const current = await status(); return !current.busy && current.head.startsWith(shell); });
      const view = await status();
      assert.match(view.head, new RegExp('退出码 ' + code));
      assert.match(view.dead, new RegExp('退出码 ' + code));
      const before = await writesSent();
      await type('x');
      assert.equal(await writesSent(), before, '已退出的实例不能向 IPC 写入');
    };

    const bootA = await request('start', 'A');
    contents.send('term:data', { panelId: 'A', instanceAt: 10, seq: 1, data: 'duplicate-covered' });
    contents.send('term:data', { panelId: 'A', instanceAt: 10, seq: 2, data: 'boot-tail' });
    await emitExit('A', 10, 17);
    await emitExit('A', 9, 99);
    bootA(snap('boot-A', 10, 'boot-snapshot'));
    await expectDead('boot-A', 17);
    assert.equal(resizes.length, 0, '回执对应的实例已退出，无需再请求 resize');
    const playback = await execute('window.painted.join("|")');
    assert.match(playback, /boot-snapshot\|boot-tail/);
    assert.doesNotMatch(playback, /duplicate-covered/);

    const restartA = await restart('A');
    contents.send('term:data', { panelId: 'A', instanceAt: 10, seq: 11, data: 'old-tail' });
    contents.send('term:data', { panelId: 'A', instanceAt: 11, seq: 2, data: 'new-tail' });
    await emitExit('A', 10, 98);
    restartA(snap('restart-A', 11, 'new-snapshot'));
    await until('重开后的终端不可用', async () => { const current = await status(); return !current.busy && current.head.startsWith('restart-A') && !current.dead; });
    await emitExit('A', 10, 97);
    await type('a');
    await until('活着的新实例未收到真实键入', () => writes.some(record => record.panelId === 'A' && record.data === 'a'));
    const restartedPlayback = await execute('window.painted.join("|")');
    assert.match(restartedPlayback, /new-snapshot\|new-tail/);
    assert.doesNotMatch(restartedPlayback, /old-tail/);

    const shortRestart = await restart('A');
    await emitExit('A', 12, 0);
    shortRestart(snap('short-A', 12, 'short-snapshot'));
    await expectDead('short-A', 0);

    const staleRestart = await restart('A');
    await execute('window.switchPanel("B")');
    const bootB = await request('start', 'B');
    staleRestart(snap('obsolete-A', 13, 'obsolete-output'));
    await execute('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal((await status()).busy, true, '旧的重开回执不能结束 B 的启动状态');
    const count = await writesSent();
    await type('q');
    assert.equal(await writesSent(), count, 'B 还未启动，旧回执不能替它打开输入');
    bootB(snap('boot-B', 20, 'output-B'));
    await until('B 的终端没有启动', async () => (await status()).head.startsWith('boot-B'));
    await emitExit('B', 19, 41);
    assert.equal((await status()).dead, undefined);
    await type('b');
    await until('B 未收到真实键入', () => writes.some(record => record.panelId === 'B' && record.data === 'b'));
    assert.doesNotMatch(await execute('window.painted.join("|")'), /obsolete-output/);

    await execute('window.switchPanel("C")');
    const bootC = await request('start', 'C');
    bootC(snap('stopped-C', 21, 'ended-snapshot', { alive: false, exitCode: 24 }));
    await expectDead('stopped-C', 24);
    assert.equal(window.isVisible(), false);
    console.log('通过真实离屏终端的回执、退出、键入、回放和会话切换验证');
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

esbuild.buildSync({
  stdin: { contents: renderer, resolveDir: root, loader: 'tsx' },
  bundle: true, platform: 'browser', logLevel: 'error', outfile: path.join(box, 'renderer.js'),
});
fs.writeFileSync(path.join(box, 'bridge.cjs'), '(' + preload.toString() + ')();');
fs.writeFileSync(path.join(box, 'main.cjs'), '(' + electronMain.toString() + ')().then(() => require("electron").app.exit(0), error => { console.error(error); require("electron").app.exit(1); });');
fs.writeFileSync(path.join(box, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>.term-page{width:780px;height:490px}.term-host{width:760px;height:410px}</style><div id="root"></div><script src="renderer.js"></script>');
const program = process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(root, '.electron', process.platform + '-' + process.arch, program);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(electron, [path.join(box, 'main.cjs')], { cwd: box, env, encoding: 'utf8', windowsHide: true, timeout: 25000 });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
assert.ifError(result.error);
assert.equal(result.status, 0, '终端生命周期夹具失败，记录在 ' + box);
fs.rmSync(box, { recursive: true, force: true });
