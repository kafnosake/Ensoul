'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');

const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function loadTs(file, imports, globals = {}) {
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(read(file), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Error, ...globals,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected import ' + name);
      return imports[name];
    },
  }, { filename: file });
  return module.exports;
}

const missing = new Error("Error invoking remote method 'panel:focus': Error: No handler registered for 'panel:focus'");
const other = new Error("Error invoking remote method 'panel:focus': Error: host refused");
const spoofedSuffix = new Error("The target error quoted No handler registered for 'panel:focus'");

function native(invoke) {
  let api;
  loadTs('src/preload/index.ts', { electron: {
    contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } },
    ipcRenderer: { invoke },
  } }, { location: { search: '' }, URLSearchParams, process: { argv: [] } });
  return api;
}

const focusFrom = api => loadTs('src/renderer/ui/panel-focus.ts', { '../core/api': { api } }).focusConversationPanel;

test('the real preload sends a single native focus request and never re-activates on refusal', async () => {
  const calls = [];
  let outcome = true;
  const api = native(async (channel, id) => {
    calls.push([channel, id]);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  assert.equal(typeof api.panel.focus, 'function');
  const focus = focusFrom(api);
  for (const value of [true, false, other, spoofedSuffix]) {
    outcome = value;
    assert.equal(await focus('detached'), value === true);
    assert.deepEqual(calls.splice(0), [['panel:focus', 'detached']]);
  }
});

test('only an absent preload method or the exact native missing-handler error uses legacy activation', async () => {
  const calls = [];
  const api = native(async (channel, id) => {
    calls.push([channel, id]);
    if (channel === 'panel:focus') throw missing;
    if (channel === 'ws:state') return { panels: { detached: { id: 'detached' } } };
    assert.equal(channel, 'panel:activate');
    return true;
  });
  const focus = focusFrom(api);
  assert.equal(await focus('detached'), true);
  assert.deepEqual(calls.splice(0), [['panel:focus', 'detached'], ['ws:state', undefined], ['panel:activate', 'detached']]);
  delete api.panel.focus;
  assert.equal(await focus('missing'), false);
  assert.deepEqual(calls.splice(0), [['ws:state', undefined]]);
  assert.equal(await focus('detached'), true);
  assert.deepEqual(calls.splice(0), [['ws:state', undefined], ['panel:activate', 'detached']]);
});

test('the monitor focuses visible panels, reopens archived panels and queues detached employees', async () => {
  const file = 'src/renderer/shell/SidebarMonitor.tsx';
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'openOrWakeUnit');
  assert.ok(declaration);
  const { outputText } = ts.transpileModule(declaration.getText(source), { compilerOptions: {
    target: ts.ScriptTarget.ES2022,
  } });
  const calls = [];
  const openOrWakeUnit = vm.runInNewContext(outputText + '\nopenOrWakeUnit;', {
    api: {
      panel: {
        async reopen(id) { calls.push(['reopen', id]); return id === 'archived'; },
        async activate(id) { calls.push(['activate', id]); return true; },
      },
      fs: {
        async read(file) { calls.push(['read', file]); return '{"cmds":[]}'; },
        async write(file, contents) { calls.push(['write', file, JSON.parse(contents)]); return { ok: true }; },
      },
    },
    CMD_FILE: 'fake-dispatch.json',
    async focusConversationPanel(id) { calls.push(['focus', id]); return true; },
  });
  const ws = { panels: { local: { id: 'local' } } };
  assert.equal(await openOrWakeUnit({ id: 'local', panelId: 'local' }, ws, true), true);
  assert.deepEqual(calls.splice(0), [['focus', 'local']]);
  assert.equal(await openOrWakeUnit({ id: 'local', panelId: 'local' }, ws), true);
  assert.deepEqual(calls.splice(0), [['activate', 'local']]);
  assert.equal(await openOrWakeUnit({ id: 'archived', panelId: 'archived' }, ws, true), true);
  assert.deepEqual(calls.splice(0), [['reopen', 'archived'], ['focus', 'archived']]);

  assert.equal(await openOrWakeUnit({ id: 'employee', panelId: 'gone' }, ws, true), true);
  assert.deepEqual(calls.slice(0, 2), [['reopen', 'gone'], ['read', 'fake-dispatch.json']]);
  assert.deepEqual(calls[2].slice(0, 2), ['write', 'fake-dispatch.json']);
  assert.equal(calls[2][2].cmds[0].cmd, 'openPanel');
  assert.equal(calls[2][2].cmds[0].panelId, 'gone');
});
