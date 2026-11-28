const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const repo = path.resolve(__dirname, '..');
const binary = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(repo, '.electron', process.platform + '-' + process.arch, binary);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-comfyui-collections-'));

function main() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { registerFileIpc, registerProjectStorage, runtimePath, setWorkspaceRoot } = require('./product.cjs');
  app.setName('ensoul-comfyui-collections-test');
  app.setPath('home', process.env.USERPROFILE);
  app.setPath('userData', process.env.APPDATA);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const favorites = '.ensoul/state/gallery-favorites.json';
  const first = process.env.ENSOUL_WORKSPACE;
  const second = path.join(first, 'second');
  fs.mkdirSync(second, { recursive: true });
  registerProjectStorage('fixture', [favorites, '.ensoul/comfyui']);

  let workspace = first;
  const windows = [];
  const writes = [];
  const reads = [];
  const heldReads = [];
  let holdRead;
  let holdWrite;
  const put = (rel, content, where = workspace) => {
    const file = rel.startsWith('.ensoul/') ? runtimePath(rel, where) : path.join(where, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const get = (rel, where = workspace) => fs.readFileSync(runtimePath(rel, where), 'utf8');
  const json = (rel, where) => JSON.parse(get(rel, where));
  const snapshot = () => ({ workspace, panels: {} });
  const switchTo = root => {
    workspace = root;
    setWorkspaceRoot(root, { trust: true });
    for (const win of windows) win.webContents.send('ws:state', snapshot());
  };
  ipcMain.handle('ws:state', snapshot);
  switchTo(first);
  registerFileIpc({
    handle(channel, handler) {
      ipcMain.handle(channel, async (event, ...args) => {
        const [file] = args;
        if (channel === 'fs:write' && holdWrite?.file === file) {
          const gate = holdWrite;
          holdWrite = undefined;
          await gate.promise;
        }
        const reply = await handler(event, ...args);
        if (channel === 'fs:readVersioned') reads.push({ file, sender: event.sender.id });
        if ((channel === 'fs:read' || channel === 'fs:readVersioned') && holdRead?.file === file) {
          const gate = holdRead;
          heldReads.push(event.sender.id);
          gate.remaining -= 1;
          if (!gate.remaining) holdRead = undefined;
          await gate.promise;
        }
        if (channel === 'fs:write') writes.push({ file, reply });
        return reply;
      });
    },
  }, { refresh() {}, openFile() {} });

  const paint = name => 'comfyui/out/paint-' + name + '_00001_.png';
  function barrier(file, remaining) {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { file, remaining, promise, release };
  }
  const until = async (label, read) => {
    const deadline = Date.now() + 3500;
    do {
      const value = await read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw new Error('等待 ' + label + ' 超时');
  };
  const x = (win, js) => win.webContents.executeJavaScript(js);
  const select = value => JSON.stringify(value);
  const click = (win, selector) => x(win, 'document.querySelector(' + select(selector) + ').click()');
  const current = async (win, selector) => x(win, '[...document.querySelectorAll(' + select(selector) + ')].map(el => el.textContent.trim())');
  const tab = async (win, index) => {
    await click(win, '.cm-tab:nth-child(' + index + ')');
    await until('tab ' + index, () => x(win, 'document.querySelector(".cm-tab:nth-child(' + index + ').is-on") !== null'));
  };
  const work = (win, part, action) => x(win, 'document.querySelector(".cm-work img[alt*='
    + part + ']").closest(".cm-work").querySelector("' + action + '").click()');
  const loadedWorks = win => until('作品列表', () => x(win, 'document.querySelectorAll(".cm-work").length >= 2'));
  const changed = (file, since) => until('写入或报错', () => writes.slice(since).some(w => w.file === file));
  const warn = async (win, re) => (await current(win, '.cm-tip-warn')).some(text => re.test(text));
  const fromSameVersion = async (file, actions) => {
    const gate = barrier(file, actions.length);
    const before = heldReads.length;
    holdRead = gate;
    try {
      await Promise.all(actions.map(action => action()));
      await until('两窗口都已读到同一版本', () => heldReads.length === before + actions.length);
    } finally {
      gate.release();
    }
  };

  async function run() {
    await app.whenReady();
    for (const project of [first, second]) {
      put(paint('a'), 'image fixture', project);
      put(paint('b'), 'image fixture', project);
      put('.ensoul/comfyui/workflows/fixture.json', '{}', project);
    }
    put(favorites, '{"items":[],"owner":"keep"}', first);
    put(favorites, '{"items":[],"owner":"keep"}', second);

    const session = require('electron').session.defaultSession;
    session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
      done({ cancel: !/^(file|data):/.test(url) });
    });
    for (let i = 0; i < 2; i++) {
      const win = new BrowserWindow({ show: false, webPreferences: {
        offscreen: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs'),
      } });
      windows.push(win);
      await win.loadFile(path.join(__dirname, 'fixture.html'));
      await until('ComfyUI 首屏', () => x(win, 'document.querySelector(".cm-tab:nth-child(1)")?.textContent.includes("作品") && document.querySelector(".cm-tab:nth-child(2)")?.textContent.includes("工作流")'));
    }
    const [left, right] = windows;
    assert.notEqual(left.webContents.getOSProcessId(), right.webContents.getOSProcessId());
    const errors = [];
    async function check(label, action) {
      try {
        await action();
        console.log('PASS ' + label);
      } catch (error) {
        errors.push(label + '\n' + error.stack);
      } finally {
        holdRead?.release();
        holdWrite?.release();
        holdRead = holdWrite = undefined;
      }
    }

    await check('两个窗口从相同版本收藏不同作品', async () => {
      await Promise.all(windows.map(win => tab(win, 1).then(() => loadedWorks(win))));
      await until('两窗口收藏首读', () => windows.every(win =>
        reads.some(read => read.file === favorites && read.sender === win.webContents.id),
      ));
      const since = writes.length;
      await fromSameVersion(favorites, [
        () => work(left, 'paint-a', '.cm-work-fav'),
        () => work(right, 'paint-b', '.cm-work-fav'),
      ]);
      await until('两个收藏都落盘', () => json(favorites).items.length === 2);
      assert.deepEqual(json(favorites).items.map(item => item.path).sort(), [paint('a'), paint('b')]);
      assert.equal(json(favorites).owner, 'keep');
      assert.ok(writes.slice(since).some(w => w.file === favorites && w.reply.conflict));
    });

    await check('收藏读取失败时保留原始字节', async () => {
      const broken = '{bad favorites';
      put(favorites, broken);
      await work(left, 'paint-a', '.cm-work-fav');
      await until('收藏收到回执', async () => await warn(left, /收藏没写进去/) || get(favorites) !== broken);
      assert.equal(get(favorites), broken);
      assert.ok(await warn(left, /收藏没写进去/));
    });

    await check('识别绝对路径旧收藏，取消时只移除同一作品', async () => {
      const other = { path: paint('b'), at: 2, said: '保留说明' };
      put(favorites, JSON.stringify({
        items: [{ path: path.join(first, paint('a')), at: 1 }, other], owner: 'keep',
      }));
      await tab(left, 2);
      await tab(left, 1);
      await loadedWorks(left);
      await until('绝对路径标为已收藏', () => x(left, 'document.querySelector(".cm-work img[alt*=paint-a]").closest(".cm-work").querySelector(".cm-work-fav").classList.contains("is-on")'));
      await work(left, 'paint-a', '.cm-work-fav');
      await until('取消收藏落盘', () => json(favorites).items.length === 1);
      assert.deepEqual(json(favorites), { items: [other], owner: 'keep' });
    });
    put(favorites, '{"items":[],"owner":"keep"}');

    await check('切换项目后晚到的收藏写入不会串项目', async () => {
      const source = '{"items":[],"owner":"keep"}';
      put(favorites, source, first);
      put(favorites, source, second);
      await tab(left, 1);
      await loadedWorks(left);
      await until('收藏状态已读取', () => reads.some(read => read.file === favorites && read.sender === left.webContents.id));
      const gate = barrier(favorites, 1);
      holdWrite = gate;
      await work(left, 'paint-b', '.cm-work-fav');
      await until('收藏请求在途', () => !holdWrite);
      switchTo(second);
      const since = writes.length;
      gate.release();
      await changed(favorites, since);
      assert.equal(get(favorites, second), source);
      assert.equal(get(favorites, first), source);
    });

    for (const win of windows) assert.deepEqual(await x(win, 'window.fixtureErrors'), []);
    assert.equal(errors.length, 0, errors.join('\n\n'));
  }
  run().then(() => app.exit(0), error => {
    console.error(error.stack);
    app.exit(1);
  });
}

function preload() {
  const { contextBridge, ipcRenderer } = require('electron');
  const listen = (channel, fn) => {
    const callback = (_, value) => fn(value);
    ipcRenderer.on(channel, callback);
    return () => ipcRenderer.removeListener(channel, callback);
  };
  const request = channel => (...args) => ipcRenderer.invoke(channel, ...args);
  contextBridge.exposeInMainWorld('ensoul', {
    workspace: { get: request('ws:state'), onState: fn => listen('ws:state', fn) },
    chat: { onMessage: fn => listen('chat:message', fn) },
    fs: {
      root: request('fs:root'),
      list: request('fs:list'),
      read: request('fs:read'),
      readVersioned: request('fs:readVersioned'),
      write: request('fs:write'),
    },
  });
}

const renderer = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import ComfyUI from './plugins/comfyui/panel';",
  "import { useWorkspace } from './src/renderer/core/useWorkspace';",
  "const panel = { id: 'fixture-comfyui' };",
  "const fs = window.ensoul.fs;",
  "window.fixtureErrors = [];",
  "window.addEventListener('error', e => window.fixtureErrors.push(e.message));",
  "window.addEventListener('unhandledrejection', e => window.fixtureErrors.push(String(e.reason)));",
  "function Fixture() { return useWorkspace() && <ComfyUI panel={panel} fs={fs} />; }",
  "createRoot(document.querySelector('#app')).render(<Fixture />);",
].join('\n');

async function run() {
  assert.ok(fs.existsSync(electron), '需先准备仓库的 Electron 运行时');
  const env = { ...process.env, NODE_PATH: path.join(repo, 'node_modules'), ENSOUL_SOURCE_ROOT: box };
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'ENSOUL_WORKSPACE']) {
    env[key] = path.join(box, key.toLowerCase());
    fs.mkdirSync(env[key]);
  }
  delete env.ELECTRON_RUN_AS_NODE;
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: repo, loader: 'tsx' },
    bundle: true, outfile: path.join(box, 'renderer.js'), platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await esbuild.build({
    stdin: { contents: [
      "export { registerFileIpc } from './src/main/file-ipc';",
      "export { setWorkspaceRoot } from './src/main/fsapi';",
      "export { registerProjectStorage, runtimePath } from './src/main/storage';",
    ].join('\n'), resolveDir: repo },
    bundle: true, platform: 'node', packages: 'external', outfile: path.join(box, 'product.cjs'),
  });
  fs.writeFileSync(path.join(box, 'preload.cjs'), '(' + preload.toString() + ')();');
  fs.writeFileSync(path.join(box, 'fixture.html'), '<!doctype html><html><meta charset="utf-8">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'self\' data:; connect-src \'none\'">'
    + '<body><div id="app"></div><script src="renderer.js"></script></body></html>');
  const entry = path.join(box, 'main.cjs');
  fs.writeFileSync(entry, '(' + main.toString() + ')();');
  const child = spawn(electron, [entry], { cwd: box, env, stdio: 'inherit', windowsHide: true });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(code, 0, 'ComfyUI 收藏回归失败，测试目录 ' + box);
}

run().catch(error => { console.error(error.stack); process.exitCode = 1; });
