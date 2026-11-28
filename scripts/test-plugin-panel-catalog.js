'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');
const { transformSync } = require('esbuild');
const React = require('react');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const compile = text => ts.transpileModule(text, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
} }).outputText;
const plugins = compile(read('src/main/plugins.ts'));
const preload = compile(read('src/preload/index.ts'));
const rpc = compile(read('src/main/rpc.ts'));
const main = read('src/main/index.ts').replaceAll('\r\n', '\n');
const start = main.indexOf("  // ---------------------------------------------------------- 技能与插件");
const end = main.indexOf("  /**\n   * 改一个插件参数", start);
assert.ok(start >= 0 && end > start);
const registration = compile(main.slice(start, end));
const renderer = transformSync(read('src/renderer/panel/pluginPanels.tsx'), {
  loader: 'tsx', format: 'cjs', define: { 'import.meta.glob': 'pluginGlob' },
}).code;

function fixture() {
  const project = path.join(root, 'virtual-plugin-catalog-project');
  const trace = [];
  const noop = () => {};
  let folder = 'A';
  let phase = 'v1';
  let disabled = [];
  let locale = 'zh';
  let present = true;
  let broken = false;
  let busy;
  const lang = { t: value => value, getLang: () => locale };
  const workspaceRoot = () => path.join(project, folder);
  const store = { disabledSkills: () => [], disabledPlugins: () => disabled };
  const pluginDir = path.join(project, 'app', 'plugins', 'sample');
  const source = {
    './plugin-discovery': {
      discoverPlugins() {
        trace.push('discover');
        return present ? [{ name: 'sample', dir: pluginDir, file: path.join(pluginDir, 'index.js'), source: 'fixture', stamp: phase }] : [];
      },
      pluginDependenciesChanged() { trace.push('dependencies'); return false; },
      loadFreshPluginModule() {
        trace.push('require');
        if (broken) throw new Error('bad entry');
        return { exports: { name: 'sample', description: 'unrelated metadata',
          panel: { kind: 'sample', label: [folder, phase, locale].join(':') }, setup: () => busy } };
      },
      capturePluginDependencies() { trace.push('capture'); return {}; },
    },
    fs: { existsSync: () => false, statSync() { trace.push('stat'); return { mtimeMs: 1 }; } },
    path,
    './paths': { appPath: (...parts) => path.join(project, 'app', ...parts), userDataPath: (...parts) => path.join(project, 'data', ...parts) },
    './host': { isHeadlessHost: () => true },
    './storage': { registerWorkspaceStorage: noop, registerProjectStorage: noop, clearStorageRegistrations: noop,
      hasMigratedRuntimeData() { trace.push('migration check'); return true; }, runtimePath: x => path.join(project, x) },
    './fsapi': { workspaceRoot },
    './store': { store },
    './plugin-views': { publishPluginViews: noop },
    '../shared/i18n': lang,
  };
  const core = {};
  vm.runInNewContext(plugins, { exports: core, require: name => source[name] ?? {}, console: { log: noop, warn: noop, error: noop } });
  const bridge = {};
  vm.runInNewContext(rpc, { exports: bridge, require: () => lang });
  const handlers = new Map();
  const ipcMain = bridge.wrapIpcMain({ handle: (name, fn) => handlers.set(name, fn) });
  vm.runInNewContext(registration, {
    ipcMain, ...core, workspaceRoot, path, store, fs: source.fs, userDataPath: source['./paths'].userDataPath,
    scanSkills() { trace.push('skills'); return []; }, skillsDir: () => '', skillRoots: () => [],
  });
  let api;
  vm.runInNewContext(preload, {
    exports: {}, URLSearchParams, location: { search: '' }, process: { argv: [] },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(name, exposed) { assert.equal(name, 'ensoul'); api = exposed; } },
        ipcRenderer: { async invoke(name, ...args) {
          trace.push(name);
          const fn = handlers.get(name);
          if (!fn) throw new Error('old host: missing handler');
          return fn(null, ...args);
        } },
      };
    },
  });
  function newRenderer(type = 'navigate') {
    const module = { exports: {} };
    const registry = new Map();
    const imports = { react: React, '../../shared/types': { BUILTIN_KINDS: [] }, '../core/api': { api },
      '../core/useWorkspace': {}, '../core/lazy-chunk': { lazyChunk: React.lazy },
      './registry': { panelType: kind => registry.get(kind), registerPanelType: item => registry.set(item.kind, item),
        unregisterPanelType: kind => registry.delete(kind) } };
    vm.runInNewContext(renderer, { module, exports: module.exports,
      require(name) { assert.ok(imports[name], name); return imports[name]; },
      pluginGlob: () => ({ '/plugins/sample/panel.tsx': async () => ({ default: () => null }) }),
      performance: { getEntriesByType: () => [{ type }] },
    });
    return { load: module.exports.refreshPluginPanels, view: () => registry.get('sample')?.label };
  }
  return { api, trace, bridge, handlers, newRenderer,
    init: () => core.loadPlugins(disabled),
    project: value => { folder = value; }, lang: value => { locale = value; },
    update: (version, { error = false } = {}) => { phase = version; broken = error; },
    disable: value => { disabled = value ? ['sample'] : []; }, remove: () => { present = false; },
    setup: value => { busy = value; },
  };
}

test('opening a window reuses mounted declarations, projects only panel fields and keeps explicit settings refresh', async () => {
  const f = fixture();
  f.init();
  f.trace.length = 0;
  const view = f.newRenderer();
  assert.equal(await view.load(), 1);
  assert.equal(view.view(), 'A:v1:zh');
  assert.deepEqual(f.trace, ['ext:panels']);
  const browser = await f.bridge.rpcCall('ext:panels', [false]);
  assert.equal(browser.length, 1);
  assert.deepEqual(Object.keys(browser[0]).sort(), ['enabled', 'name', 'panel']);
  assert.deepEqual(f.trace, ['ext:panels']);
  const settings = await f.api.ext.list();
  assert.equal(settings.plugins[0].description, 'unrelated metadata');
  assert.ok(f.trace.includes('skills'));
  assert.ok(f.trace.includes('discover'));
});

test('cold, switched, and disabled contexts discover only when required and keep empty catalogs ready', async () => {
  const f = fixture();
  const discover = () => f.trace.filter(call => call === 'discover').length;
  const cold = f.newRenderer();
  assert.equal(await cold.load(), 1);
  assert.equal(cold.view(), 'A:v1:zh');
  assert.equal(discover(), 1);
  f.project('B');
  const switched = f.newRenderer();
  assert.equal(await switched.load(), 1);
  assert.equal(switched.view(), 'B:v1:zh');
  assert.equal(discover(), 2);
  f.disable(true);
  assert.equal(await switched.load(), 1);
  assert.equal(switched.view(), undefined);
  assert.equal(discover(), 3);
  await f.newRenderer().load();
  assert.equal(discover(), 3, 'empty catalog is a known result');
  f.disable(false);
  assert.equal(await switched.load(), 1);
  assert.equal(switched.view(), 'B:v1:zh');
  assert.equal(discover(), 4);
  assert.equal(f.trace.includes('skills'), false);
});

test('explicit renderer reload discovers updates and keeps the still effective older declaration after a bad edit', async () => {
  const f = fixture();
  f.init();
  f.update('v2', { error: true });
  const stale = f.newRenderer('reload');
  assert.equal(await stale.load(), 1);
  assert.equal(stale.view(), 'A:v1:zh');
  f.update('v3');
  const repaired = f.newRenderer('reload');
  assert.equal(await repaired.load(), 1);
  assert.equal(repaired.view(), 'A:v3:zh');
  f.lang('en');
  const translated = f.newRenderer();
  assert.equal(await translated.load(), 1);
  assert.equal(translated.view(), 'A:v3:en');
  f.remove();
  const removed = f.newRenderer('reload');
  assert.equal(await removed.load(), 0);
  assert.equal(removed.view(), undefined);
  assert.equal(f.trace.includes('skills'), false);
});

test('an asynchronous setup failure stops contributing its declaration without rediscovering plugins', async () => {
  const f = fixture();
  let rejectSetup;
  f.setup(new Promise((_, reject) => { rejectSetup = reject; }));
  f.init();
  const open = f.newRenderer();
  assert.equal(await open.load(), 1);
  rejectSetup(new Error('fixture setup failure'));
  await Promise.resolve();
  f.trace.length = 0;
  assert.equal(await open.load(), 1);
  assert.equal(open.view(), undefined);
  assert.deepEqual(f.trace, ['ext:panels']);
});

test('an older preload without the panel call or host without its handler still uses the legacy resource list', async () => {
  const f = fixture();
  f.handlers.delete('ext:panels');
  const oldMain = f.newRenderer();
  assert.equal(await oldMain.load(), 1);
  assert.equal(oldMain.view(), 'A:v1:zh');
  delete f.api.ext.panels;
  const oldPreload = f.newRenderer();
  assert.equal(await oldPreload.load(), 1);
  assert.equal(oldPreload.view(), 'A:v1:zh');
  assert.deepEqual(f.trace.filter(key => key.startsWith('ext:')), ['ext:panels', 'ext:list', 'ext:list']);
});
