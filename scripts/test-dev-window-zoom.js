'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

async function verifyDevZoom() {
  const http = require('node:http');
  const Module = require('node:module');
  const electron = require('electron');
  const { app, BrowserWindow, session } = electron;
  const made = [];
  app.setName('ensoul-dev-zoom-test');
  app.setPath('userData', process.env.APPDATA);
  app.setPath('sessionData', process.env.LOCALAPPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  for (const flag of ['disable-background-networking', 'disable-component-update', 'no-proxy-server']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');

  // Keep the real BrowserWindow constructors, preload and navigations. Suppress reveal
  // and add offscreen rendering without providing any zoom preferences from the fixture.
  class HiddenWindow extends BrowserWindow {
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
    if (name === 'electron') return { ...electron, BrowserWindow: HiddenWindow };
    return load.call(this, name, ...args);
  };

  const page = `<!doctype html><style>html,body{height:100%;margin:0;
    background:repeating-linear-gradient(37deg,#113050 0px,#167290 20px,#651a10 21px,#223331 39px)}
    h1{color:white;font-size:42px}</style><h1>Loopback workshop</h1>`;
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith('/?mode=')) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  });
  const views = () => made.map(win => Math.round(win.webContents.getZoomFactor() * 100) / 100);
  const landed = async (win, mode) => {
    assert.ok(win);
    for (let tries = 0; tries < 120; tries++) {
      try {
        if (!win.webContents.isLoadingMainFrame() && await win.webContents.executeJavaScript(
          'window.ensoul?.mode === ' + JSON.stringify(mode) + ' && document.querySelector("h1") !== null',
        )) return;
      } catch { /* The document can be replaced during its initial navigation. */ }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(mode + ' did not finish loading its real preload');
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    process.env.ENSOUL_DEV_URL = origin;
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, reply) => {
      reply({ cancel: new URL(url).origin !== origin });
    });
    const { setWorkspaceRoot } = require('../dist/main/fsapi');
    const { store } = require('../dist/main/store');
    const zoom = require('../dist/main/zoom');
    const { windows } = require('../dist/main/windows');
    const { shootPanel } = require('../dist/main/shot');
    setWorkspaceRoot(process.env.ENSOUL_WORKSPACE, { trust: true });
    store.setWorkspaceRoot(process.env.ENSOUL_WORKSPACE);
    const panel = store.createPanel({ kind: 'chat', title: 'Loopback zoom panel' });
    store.floatWidget(panel.id, { x: 200, y: 220, width: 500, height: 330, onTop: false, skipTaskbar: true });

    zoom.setZoom(1.65);
    const shell = windows.createMainWindow();
    await landed(shell, 'main');
    await shell.webContents.executeJavaScript('localStorage.setItem("ensoul.theme", "light")');
    const widget = windows.openWidget(panel.id);
    await landed(widget, 'widget');
    const afterWidget = views();
    const shooting = shootPanel({ panelId: panel.id, scale: 1.25, width: 600, height: 440 });
    const shot = made.at(-1);
    assert.notEqual(shot, widget);
    await landed(shot, 'shot');
    const afterShot = views();

    zoom.setZoom(1.5);
    for (const win of [shell, widget, shot]) {
      assert.equal(new URL(win.webContents.getURL()).origin, origin);
      assert.equal(win.webContents.session, session.defaultSession);
      assert.equal(await win.webContents.executeJavaScript('localStorage.getItem("ensoul.theme")'), 'light');
      assert.equal(win.isVisible(), false);
    }
    const afterGlobalZoom = views();
    await shot.webContents.executeJavaScript('window.ensoul.shot.ready(); true');
    const capture = await shooting;
    assert.equal(capture.ok, true, capture.error);
    assert.equal(path.dirname(capture.abs), path.join(process.env.ENSOUL_WORKSPACE, '.ensoul', 'captures'));
    assert.deepEqual({ afterWidget, afterShot, afterGlobalZoom }, {
      afterWidget: [1.65, 1],
      afterShot: [1.65, 1, 1.25],
      afterGlobalZoom: [1.5, 1, 1.25],
    });
  } finally {
    for (const win of made) if (!win.isDestroyed()) win.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

if (process.versions.electron) {
  verifyDevZoom().then(() => require('electron').app.exit(0), (error) => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  require('node:test')('开发工作台、挂件和截图共用 origin 与主题，各自维持原生缩放', () => {
    const { spawnSync } = require('node:child_process');
    const { testProfileEnv } = require('./isolated-test-profile.cjs');
    const executable = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
      : process.platform === 'win32' ? 'electron.exe' : 'electron';
    const electron = path.join(root, '.electron', process.platform + '-' + process.arch, executable);
    const parent = path.resolve(os.tmpdir());
    const box = fs.mkdtempSync(path.join(parent, 'ensoul-loopback-zoom-'));
    const workspace = path.join(box, 'workspace');
    fs.mkdirSync(workspace);
    const env = { ...process.env, ...testProfileEnv(box), ENSOUL_SOURCE_ROOT: box, ENSOUL_WORKSPACE: workspace };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = spawnSync(electron, [__filename], { cwd: box, env, encoding: 'utf8', windowsHide: true, timeout: 25000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, box + '\n' + run.stdout + run.stderr);
    assert.equal(path.dirname(box), parent);
    fs.rmSync(box, { recursive: true, force: true });
  });
}
