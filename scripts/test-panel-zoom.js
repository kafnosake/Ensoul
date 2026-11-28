'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-panel-zoom-'));
isolateTestProfile(box);
process.env.ENSOUL_WORKSPACE = path.join(box, 'workspace');
fs.mkdirSync(process.env.ENSOUL_WORKSPACE);
const preload = path.join(process.env.ENSOUL_ZOOM_DIST || path.join(root, 'dist'), 'preload/index.js');

const renderer = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { createPortal } from 'react-dom';",
  "import { PanelSurface } from './src/renderer/panel/PanelSurface';",
  "import { PanelZoomChip, usePanelZoom } from './src/renderer/ui/ZoomOverlay';",
  "import { defaultLook, defaultSpec } from './src/shared/types';",
  "function Fixture() {",
  "  usePanelZoom();",
  "  const [zoom, setZoom] = React.useState(1);",
  "  const [visible, setVisible] = React.useState(true);",
  "  const [surface, setSurface] = React.useState(null);",
  "  React.useEffect(() => window.ensoul.workspace.onState(ws => setZoom(ws.panels.test.uiZoom)), []);",
  "  React.useEffect(() => setSurface(document.querySelector('.panel-surface')), [visible]);",
  "  window.hideSurface = () => setVisible(false);",
  "  const panel = {id:'test',kind:'fixture-only',title:'test',spec:defaultSpec('chat'),look:{...defaultLook(),showChat:false},chat:[],float:{host:'main'},uiZoom:zoom};",
  "  return <div className='fixture'>{visible ? <PanelSurface panel={panel} hostKey='main' /> : <PanelZoomChip panelId='test' uiZoom={zoom} />}{visible && surface && createPortal(<PanelZoomChip panelId='test' uiZoom={zoom} />, surface)}</div>;",
  "}",
  "let heldFrames, nextFrame = -1;",
  "const request = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);",
  "window.holdFrames = () => { heldFrames = new Map(); };",
  "window.releaseFrames = () => { const callbacks = heldFrames; heldFrames = null; callbacks.forEach(cb => cb(performance.now())); };",
  "window.requestAnimationFrame = cb => { if (!heldFrames) return request(cb); const id = nextFrame--; heldFrames.set(id, cb); return id; };",
  "window.cancelAnimationFrame = id => { if (id < 0) heldFrames?.delete(id); else cancel(id); };",
  "window.trustedWheels = [];",
  "window.addEventListener('wheel', e => { if (e.isTrusted && e.ctrlKey) window.trustedWheels.push(e.deltaY); }, true);",
  "createRoot(document.getElementById('root')).render(<Fixture />);",
].join('\n');

async function electronMain() {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  const main = path.join(path.dirname(process.env.ENSOUL_ZOOM_PRELOAD), '../main');
  const { registerPanelIpc } = require(path.join(main, 'panel-ipc.js'));
  const { DraftMedia } = require(path.join(main, 'draft-media.js'));
  app.setPath('userData', process.env.APPDATA);
  app.setPath('sessionData', process.env.LOCALAPPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] },
    ({ url }, answer) => answer({ cancel: !/^(file|data):/.test(url) }));

  let panel = { id: 'test', uiZoom: 1, privacy: true };
  let hostKey = 'main';
  let refreshes = 0;
  let parent;
  const sourceHosts = new Map();
  const draftMedia = new DraftMedia(() => {
    const tabs = { type: 'tabs', id: 'tabs', panels: parent ? [panel.id, parent.id] : [panel.id], active: panel.id };
    return {
      panels: parent ? { test: panel, parent } : { test: panel },
      layout: hostKey === 'main' ? tabs : { type: 'tabs', id: 'main-empty', panels: [], active: null },
      floating: hostKey === 'main' ? [] : [{ id: hostKey, root: tabs }],
    };
  });
  const writes = [];
  const calls = [];
  const windows = [];
  const adapter = {
    handle(channel, fn) {
      ipcMain.handle(channel, (e, ...args) => {
        if (channel === 'panel:patch' || channel === 'panel:zoom') calls.push({ channel, args });
        return fn(e, ...args);
      });
    },
  };
  registerPanelIpc(adapter, {
    store: {
      panel: id => id === panel.id ? panel : id === parent?.id ? parent : null,
      patchPanel(id, patch) {
        assert.equal(id, panel.id);
        panel = { ...panel, ...patch };
        writes.push(panel.uiZoom);
        return panel;
      },
    },
    // Isolate the renderer race: both windows may be displaying an earlier snapshot.
    refresh() { refreshes++; },
    ownsDraft: (id, event) => draftMedia.isOwnedBy(id, sourceHosts.get(event.sender.id) ?? null),
  });

  const until = async (label, read) => {
    for (let i = 0; i < 130; ++i) {
      if (await read()) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error(label);
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 100));
  const opened = async () => {
    const win = new BrowserWindow({
      show: false, width: 640, height: 420,
      webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true,
        contextIsolation: true, preload: process.env.ENSOUL_ZOOM_PRELOAD },
    });
    windows.push(win);
    await win.loadFile(path.join(__dirname, 'index.html'));
    await until('panel did not mount', () => win.webContents.executeJavaScript('Boolean(document.querySelector(".panel-zoom-hud"))'));
    assert.equal(win.isVisible(), false);
    win.webContents.debugger.attach('1.3');
    return win.webContents;
  };
  const shown = wc => wc.executeJavaScript('Number(document.querySelector(".panel-zoom-inner").style.zoom)');
  const publish = wc => wc.send('ws:state', { panels: { test: panel } });
  const sendWheel = (wc, deltaY = -80) => wc.debugger.sendCommand('Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: 100, y: 88, deltaX: 0, deltaY, modifiers: 2 });
  const clickReset = async wc => {
    const point = await wc.executeJavaScript('(() => { const r = document.querySelector(".panel-zoom-hud").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };

  try {
    const a = await opened();
    const b = await opened();
    sourceHosts.set(a.id, { webContentsId: a.id, hostKey: 'main' });
    sourceHosts.set(b.id, { webContentsId: b.id, hostKey: 'float' });
    await a.executeJavaScript('window.holdFrames()');
    for (let i = 0; i < 6; i++) await sendWheel(a);
    assert.equal((await a.executeJavaScript('window.trustedWheels')).length, 6);
    await a.executeJavaScript('window.releaseFrames()');
    await settle();
    const burst = { zoom: panel.uiZoom, writes: [...writes], ipc: calls.length };
    console.log(JSON.stringify({ burst }));
    assert.deepEqual(burst, { zoom: 1.3, writes: [1.3], ipc: 1 }, 'all six wheel steps should produce one lasting update');

    // The new host still displays 100%, while the other host has a late wheel in its frame.
    panel = { ...panel, uiZoom: 1.25 };
    await a.executeJavaScript('window.holdFrames()');
    await sendWheel(a);
    hostKey = 'float';
    await a.executeJavaScript('window.releaseFrames()');
    await settle();
    assert.equal(panel.uiZoom, 1.25, 'the old host cannot change the moved panel');
    await sendWheel(b);
    await until('new host did not apply its step', () => panel.uiZoom === 1.3);
    publish(b);
    await until('main snapshot did not arrive', async () => await shown(b) === 1.3);
    assert.equal(panel.privacy, true);

    await b.executeJavaScript('window.holdFrames()');
    await sendWheel(b);
    await clickReset(b);
    await b.executeJavaScript('window.releaseFrames()');
    await until('reset did not reach main', () => panel.uiZoom === 1);
    publish(b);
    await until('reset snapshot did not arrive', async () => await shown(b) === 1);
    await settle();
    assert.equal(panel.uiZoom, 1, 'click reset must win over a previously queued scroll');

    panel = { ...panel, uiZoom: 2 };
    const beforeClamp = refreshes;
    await sendWheel(b);
    await settle();
    assert.equal(refreshes, beforeClamp, 'a step beyond the bound must skip refresh and write');
    await b.executeJavaScript('window.holdFrames()');
    await sendWheel(b);
    await sendWheel(b);
    await sendWheel(b, 80);
    await b.executeJavaScript('window.releaseFrames()');
    await until('reverse step did not move away from the bound', () => panel.uiZoom === 1.95);
    assert.equal(refreshes, beforeClamp + 1);

    for (const invalid of ['[Infinity]', '[]', 'Array(65).fill(1)']) {
      assert.equal(await b.executeJavaScript('window.ensoul.panel.zoom("test",' + invalid + ')'), false);
    }
    assert.equal(panel.uiZoom, 1.95);
    parent = { id: 'parent', sideView: 'panel', sideActive: 'show', sideTabs: [{ id: 'show', kind: 'panel', panel: 'test' }] };
    assert.equal(await b.executeJavaScript('window.ensoul.panel.zoom("test",[-1],"parent")'), true);
    assert.equal(panel.uiZoom, 1.9);
    parent.sideView = undefined;
    assert.equal(await b.executeJavaScript('window.ensoul.panel.zoom("test",[-1],"parent")'), false);

    await b.executeJavaScript('window.holdFrames()');
    await sendWheel(b);
    await b.executeJavaScript('window.hideSurface()');
    await until('unmount did not flush the acknowledged owner’s latest wheel', () => panel.uiZoom === 1.95);
    publish(b);
    await until('legacy chip did not show latest zoom', () => b.executeJavaScript('document.querySelector(".panel-zoom-hud")?.textContent === "195%"'));
    await clickReset(b);
    await until('standalone reset did not reach main', () => panel.uiZoom === 1);
    assert.equal(calls.at(-1).channel, 'panel:patch', 'standalone views retain reset');
    console.log(JSON.stringify({ movedHost: 1.3, reset: 1, reverseAtLimit: 1.95, refreshes }));
  } finally {
    for (const win of windows) win.destroy();
  }
}

try {
  esbuild.buildSync({
    stdin: { contents: renderer, resolveDir: root, loader: 'tsx' },
    bundle: true, platform: 'browser', logLevel: 'error', outfile: path.join(box, 'renderer.js'),
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), '(' + electronMain.toString() + ')().then(() => require("electron").app.exit(0), error => { console.error(error); require("electron").app.exit(1); });');
  const html = '<!doctype html><meta charset="utf-8"><style>.panel-surface{width:410px;height:290px;overflow:hidden}</style><div id="root"></div><script src="renderer.js"></script>';
  fs.writeFileSync(path.join(box, 'index.html'), html);
  assert.ok(fs.existsSync(preload), 'build the main process and preload before running the fixture');
  const program = process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  const electron = path.join(root, '.electron', process.platform + '-' + process.arch, program);
  const env = { ...process.env, ENSOUL_ZOOM_PRELOAD: preload };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [path.join(box, 'main.cjs')], { cwd: box, env, encoding: 'utf8', windowsHide: true, timeout: 25000 });
  assert.ifError(result.error);
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  assert.equal(result.status, 0, 'panel zoom fixture failed');
} finally {
  fs.rmSync(box, { recursive: true, force: true, maxRetries: 4 });
}
