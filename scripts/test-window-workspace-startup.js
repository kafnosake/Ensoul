const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
const compiled = Object.fromEntries(['main/windows.ts', 'preload/index.ts', 'renderer/core/useWorkspace.ts'].map(file =>
  [file, ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText],
));
function load(file, dependencies, globals = {}) {
  const exports = {};
  vm.runInNewContext(compiled[file], {
    exports,
    __dirname: path.dirname(path.join(root, 'src', file)),
    process: { env: {}, argv: [] },
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), 'unexpected module ' + name);
      return dependencies[name];
    },
    ...globals,
  }, { filename: file });
  return exports;
}

function fixture() {
  const openWindows = [];
  const timers = new Set();
  const handlers = new Map();
  const box = { x: 0, y: 0, width: 800, height: 620 };
  let workspace = 'D:/virtual-first';
  let snapshots = 0;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.rendererEvents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = (channel, ...args) => this.rendererEvents.emit(channel, {}, ...args);
      this.webContents.reload = () => { this.rendererEvents = new EventEmitter(); };
      openWindows.push(this);
    }
    static getAllWindows() { return openWindows; }
    getPosition() { return [this.options.x, this.options.y]; }
    isDestroyed() { return false; }
    loadFile(_file, { query }) { this.query = query; }
  }
  const store = {
    state: { floating: [{ id: 'floating', rect: box }], panels: { card: { widget: box } } },
    publicState() {
      snapshots++;
      return { workspace, panels: {}, floating: [] };
    },
  };
  const handler = read('main/index.ts').match(/^\s*ipcMain\.handle\('ws:state',.*$/m)?.[0];
  assert.ok(handler, 'workspace IPC handler');
  vm.runInNewContext(handler, { store, ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) } });
  const screen = { getPrimaryDisplay: () => ({ workArea: box }), getDisplayNearestPoint: () => ({ workArea: box }) };
  const { windows } = load('main/windows.ts', {
    electron: { BrowserWindow, screen },
    fs: {},
    path,
    './store': { store },
    '../shared/widget-editor': { WIDGET_EDIT_REQUEST: 'ui:editWidget' },
    './crash': {},
    './zoom': { registerWindowZoom() {}, getZoom: () => 1 },
    './paths': { appDir: () => root },
    './host-electron': {
      sendToAllWindows(channel, state) {
        for (const win of openWindows) win.webContents.send(channel, state);
      },
    },
    '../shared/types': { MAIN_HOST: 'main' },
    './workspace': {},
  }, {
    setInterval: () => 0,
    setTimeout: callback => { timers.add(callback); return callback; },
    clearTimeout: callback => timers.delete(callback),
  });

  function preload(win) {
    let api;
    const ipcRenderer = win.rendererEvents;
    ipcRenderer.invoke = async (channel, ...args) => handlers.get(channel)({}, ...args);
    load('preload/index.ts', {
      electron: { ipcRenderer, contextBridge: { exposeInMainWorld(_name, bridge) { api = bridge; } } },
    }, { location: { search: '?' + new URLSearchParams(win.query) }, URLSearchParams });
    return api;
  }

  function connect(win) {
    const api = preload(win);
    const renderer = load('renderer/core/useWorkspace.ts', { react: {}, './api': { api } });
    return { api, renderer, readRoot: renderer.readWorkspaceRoot() };
  }

  return {
    windows, connect, preload, snapshots: () => snapshots,
    setWorkspace(value) { workspace = value; },
    flushBroadcasts() {
      for (const timer of [...timers]) {
        timers.delete(timer);
        timer();
      }
    },
  };
}

for (const [mode, open] of [
  ['main', windows => windows.createMainWindow()],
  ['floating', windows => windows.openFloating('floating')],
  ['widget', windows => windows.openWidget('card')],
]) {
  test(`${mode} pulls its first state once without broadcasting it to another window`, async () => {
    const f = fixture();
    const other = f.preload(f.windows.createMainWindow());
    const seen = [];
    other.workspace.onState(state => seen.push(state.workspace));
    const win = open(f.windows);
    assert.equal(win.query.mode, mode);
    const next = f.connect(win);
    win.webContents.emit('dom-ready');
    assert.equal(await next.readRoot, 'D:/virtual-first');
    assert.equal(f.snapshots(), 1);
    assert.deepEqual(seen, []);
  });
}

test('a renderer refresh pulls fresh state even when DOM readiness comes first', async () => {
  const f = fixture();
  const win = f.windows.createMainWindow();
  assert.equal(await f.connect(win).readRoot, 'D:/virtual-first');
  f.setWorkspace('D:/virtual-next');
  f.windows.reloadAll();
  win.webContents.emit('dom-ready');
  assert.equal(await f.connect(win).readRoot, 'D:/virtual-next');
  assert.equal(f.snapshots(), 2);
});

test('real broadcasts coalesce and still reach the current renderer and event-only listeners', async () => {
  const f = fixture();
  const win = f.windows.createMainWindow();
  const current = f.connect(win);
  assert.equal(await current.readRoot, 'D:/virtual-first');
  const seen = [];
  current.api.workspace.onState(state => seen.push(state.workspace));

  f.setWorkspace('D:/virtual-intermediate');
  f.windows.broadcast();
  f.setWorkspace('D:/virtual-latest');
  f.windows.broadcast();
  f.flushBroadcasts();

  assert.equal(f.snapshots(), 2);
  assert.equal(current.renderer.workspaceRootSnapshot(), 'D:/virtual-latest');
  assert.deepEqual(seen, ['D:/virtual-latest']);
});
