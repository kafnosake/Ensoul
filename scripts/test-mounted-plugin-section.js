'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
const ts = createRequire(path.join(root, 'package.json'))('typescript');

function compile(source) {
  return ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText;
}
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const preload = compile(read('src/preload/index.ts'));
const pluginsSource = compile(read('src/main/plugins.ts'));
const rpcSource = compile(read('src/main/rpc.ts'));
const main = read('src/main/index.ts');
const invokeLines = main.split('\n').filter(line => /^\s*ipcMain\.handle\('ext:(section|mountedSection)',/.test(line));
assert.ok(invokeLines.length, 'settings IPC registration missing');
const registerIpc = compile(invokeLines.join('\n'));

function fixture() {
  const trace = [];
  const i18n = { t: (text, params) => text.replace('{e}', params?.e ?? '{e}'), getLang: () => 'zh' };
  const project = path.join(root, 'virtual-mount-section-project');
  const candidate = { name: 'test-folder', dir: path.join(project, 'app', 'plugins', 'test-folder'), source: 'fixture', stamp: '1' };
  candidate.file = path.join(candidate.dir, 'index.js');
  const nothing = () => {};
  let workspace = path.join(project, 'a');
  let disabled = [];
  let version = '1';
  let viewError = false;
  let pause;
  let setup;
  let brokenEntry = false;
  let brokenSetup = false;
  let present = true;
  let migrationsReady = true;
  const dataReads = [];
  const hosted = {
    registerView() {
      const scope = workspace;
      const id = version;
      setup.addSettingsSection({ id: 'data', hidden: true, view(query) {
        dataReads.push(scope);
        if (viewError) throw Error('fixture view failed');
        const data = { rows: [], empty: scope + '|' + id + (query === undefined ? '' : '|' + query) };
        return pause ? pause.then(() => data) : data;
      } });
    },
  };
  const mocked = {
    './plugin-discovery': {
      discoverPlugins() { trace.push('discover'); return present ? [{ ...candidate, stamp: version }] : []; },
      pluginDependenciesChanged() { trace.push('dependencies'); return false; },
      loadFreshPluginModule() {
        trace.push('require');
        if (brokenEntry) throw Error('fixture module broken');
        return { exports: { name: 'declared-name', setup(host) {
          setup = host;
          hosted.registerView();
          host.addSettingsSection({ id: 'actions', view: () => ({ rows: [] }), onAction: () => { throw Error('unexpected action'); } });
          if (brokenSetup) throw Error('fixture setup failed');
        } } };
      },
      capturePluginDependencies() { trace.push('capture'); return {}; },
    },
    fs: { existsSync: () => false, statSync() { trace.push('stat'); return { mtimeMs: 1 }; } },
    path,
    './paths': { appPath: (...parts) => path.join(project, 'app', ...parts), userDataPath: (...parts) => path.join(project, 'data', ...parts) },
    './host': { isHeadlessHost: () => true },
    './storage': {
      clearStorageRegistrations() { trace.push('prepare'); }, registerProjectStorage: nothing, registerWorkspaceStorage: nothing,
      hasMigratedRuntimeData() { trace.push('migration check'); return migrationsReady; },
      async migrateRuntimeData() { trace.push('migration'); return { errors: [] }; },
      runtimePath: filename => path.join(project, 'data', filename),
    },
    './fsapi': { workspaceRoot: () => workspace },
    './store': { store: { disabledPlugins: () => disabled } },
    './plugin-views': { publishPluginViews() { trace.push('publish'); } },
    '../shared/i18n': i18n,
  };
  const plugins = {};
  vm.runInNewContext(pluginsSource, { exports: plugins, require: name => mocked[name] ?? {}, console: { log: nothing, warn: nothing, error: nothing } });
  const rpc = {};
  vm.runInNewContext(rpcSource, { exports: rpc, require: () => i18n });
  const handlers = new Map();
  const ipcMain = rpc.wrapIpcMain({ handle: (channel, fn) => handlers.set(channel, fn) });
  vm.runInNewContext(registerIpc, { ipcMain, ...plugins });
  let api;
  vm.runInNewContext(preload, {
    exports: {}, location: { search: '' }, URLSearchParams, process: { argv: [] },
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'ensoul'); api = value; } },
        ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)(null, ...args) } };
    },
  });
  const load = () => plugins.loadPlugins(disabled);
  return {
    api, trace, dataReads, load, rpc, hosted, setWorkspace: ws => { workspace = path.join(project, ws); },
    disable: names => { disabled = names; }, setViewError: value => { viewError = value; }, defer: () => {
      let release;
      pause = new Promise(resolve => { release = resolve; });
      return () => { pause = undefined; release(); };
    },
    update: (id, { badEntry = false, badSetup = false } = {}) => { version = id; brokenEntry = badEntry; brokenSetup = badSetup; },
    remove: () => { present = false; },
    notMigrated: () => { migrationsReady = false; },
  };
}

test('mounted section uses native IPC and RPC with zero plugin scans or migrations', async () => {
  const f = fixture();
  const channel = 'ext:mountedSection';
  assert.equal(await f.api.ext.mountedSection('declared-name', 'data'), null);
  assert.deepEqual(f.trace, []);
  assert.match((await f.api.ext.section('declared-name', 'data')).empty, /a\|1$/);
  assert.ok(f.trace.includes('discover'), 'ordinary settings view still discovers plugins');
  f.trace.length = 0;
  f.notMigrated();
  assert.match((await f.api.ext.mountedSection('declared-name', 'data', 'wanted.png')).empty, /a\|1\|wanted\.png$/);
  assert.match((await f.rpc.rpcCall(channel, ['declared-name', 'data', 'wanted.png'])).empty, /a\|1\|wanted\.png$/);
  for (let n = 0; n < 3; n++) {
    assert.match((await f.api.ext.mountedSection('declared-name', 'data')).empty, /a\|1$/);
    assert.match((await f.rpc.rpcCall(channel, ['declared-name', 'data'])).empty, /a\|1$/);
    assert.equal(await f.api.ext.mountedSection('declared-name', 'missing'), null);
  }
  assert.deepEqual(f.trace, []);
});

test('mounted section suppresses disabled and old-workspace views even before remount', async () => {
  const f = fixture();
  f.load();
  f.trace.length = 0;
  f.disable(['declared-name']);
  assert.equal(await f.api.ext.mountedSection('declared-name', 'data'), null);
  f.disable([]);
  f.setWorkspace('b');
  assert.equal(await f.api.ext.mountedSection('declared-name', 'data'), null);
  assert.deepEqual(f.trace, []);
  assert.deepEqual(f.dataReads, []);
  f.load();
  assert.match((await f.api.ext.mountedSection('declared-name', 'data')).empty, /b\|1$/);
});

test('mounted section follows effective stale, repaired, failed, and removed plugin instances', async () => {
  const f = fixture();
  f.load();
  f.update('2', { badEntry: true });
  assert.equal(f.load().info[0].stale, true);
  assert.match((await f.api.ext.mountedSection('declared-name', 'data')).empty, /a\|1$/);
  f.update('3');
  f.load();
  assert.match((await f.api.ext.mountedSection('declared-name', 'data')).empty, /a\|3$/);
  f.update('4', { badSetup: true });
  assert.equal(f.load().info[0].enabled, false);
  assert.equal(await f.api.ext.mountedSection('declared-name', 'data'), null);
  f.remove();
  f.load();
  assert.equal(await f.api.ext.mountedSection('declared-name', 'data'), null);
});

test('pending view replies are discarded after a workspace, instance, or section change', async () => {
  const f = fixture();
  f.load();
  for (const change of [
    () => f.disable(['declared-name']),
    () => { f.setWorkspace('b'); f.load(); },
    () => { f.update('2'); f.load(); },
    () => f.hosted.registerView(),
  ]) {
    const release = f.defer();
    const pending = f.api.ext.mountedSection('declared-name', 'data');
    change();
    release();
    assert.equal(await pending, null);
    f.disable([]);
  }
  f.setViewError(true);
  assert.match((await f.api.ext.mountedSection('declared-name', 'data')).empty, /fixture view failed/);
  assert.match((await f.api.ext.section('declared-name', 'data')).empty, /fixture view failed/);
});
