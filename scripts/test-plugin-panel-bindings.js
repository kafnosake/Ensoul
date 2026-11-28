const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const React = require('react');
const { transformSync } = require('esbuild');

const filename = path.resolve(__dirname, '../src/renderer/panel/pluginPanels.tsx');
const { code } = transformSync(fs.readFileSync(filename, 'utf8'), {
  loader: 'tsx', format: 'cjs', define: { 'import.meta.glob': 'pluginGlob' },
});

// Render the registered face in memory. Each fixture represents one mounted panel.
async function fixture(kind = 'sample') {
  let workspace = 'first';
  let index = 0;
  const slots = [];
  const calls = [];
  const defs = new Map();
  const implementations = names => Object.fromEntries(names.map(name => [name, (...args) => {
    calls.push([name, ...args]);
    return Promise.resolve();
  }]));
  const api = { fs: implementations(['read', 'readJson', 'write', 'list']), panel: implementations(['patch', 'patchNote']) };
  const memo = (create, deps) => {
    const old = slots[index];
    if (!old || !deps.every((value, i) => Object.is(old.deps[i], value))) slots[index] = { deps, value: create() };
    return slots[index++].value;
  };
  const imports = {
    react: { ...React, useMemo: memo, useCallback: (f, deps) => memo(() => f, deps), useState: init => [memo(init, [])] },
    '../../shared/types': { BUILTIN_KINDS: [] },
    '../core/api': { api },
    '../core/useWorkspace': { workspaceNow: () => ({ workspace }) },
    '../core/lazy-chunk': { lazyChunk: React.lazy },
    './registry': { panelType: kind => defs.get(kind), registerPanelType: def => defs.set(def.kind, def) },
  };
  function Capture() {}
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, require: name => { assert.ok(imports[name], name); return imports[name]; },
    pluginGlob: () => ({ '/plugins/sample/panel.tsx': async () => ({ default: Capture }) }),
  }, { filename });
  module.exports.installPluginPanels([{ name: 'sample', enabled: true, panel: { kind, label: kind } }]);
  await module.exports.preloadPanelFace(kind);
  return {
    calls,
    switchWorkspace: () => { workspace = 'second'; },
    render(panel, setText = () => {}) {
      index = 0;
      const patchNote = kind === 'desktop-ui' ? (...args) => api.panel.patchNote(panel.id, ...args) : undefined;
      let element = defs.get(kind).body({ panel, setText, patchNote });
      while (element.type !== Capture) {
        element = element.type === React.Suspense ? element.props.children : element.type(element.props);
      }
      return element.props;
    },
  };
}

test('plugin file subscriptions survive unrelated redraws and refresh for a different panel or workspace', async () => {
  const view = await fixture();
  const first = view.render({ id: 'a' });
  let previous;
  for (let i = 0; i < 12; i++) {
    const props = view.render({ id: 'a', title: String(i) });
    if (previous !== props.fs) await props.fs.read('state.json');
    previous = props.fs;
  }
  assert.equal(view.calls.length, 1);
  assert.equal(previous, first.fs);
  const newPanel = view.render({ id: 'b' });
  assert.notEqual(newPanel.fs, previous);
  view.switchWorkspace();
  assert.notEqual(view.render({ id: 'b' }).fs, newPanel.fs);
  await newPanel.fs.list('folder');
  await newPanel.fs.list('pictures', { includeSize: false });
  await newPanel.fs.readJson('meta');
  await first.fs.write('draft', 'old panel');
  await first.patch({ title: 'bound to a' });
  assert.deepEqual(view.calls, [
    ['read', 'state.json', 'a'], ['list', 'folder', 'b'],
    ['list', 'pictures', 'b', { includeSize: false }], ['readJson', 'meta', 'b'],
    ['write', 'draft', 'old panel', 'a'], ['patch', 'a', { title: 'bound to a' }],
  ]);
  assert.equal(typeof first.patchNote, 'undefined');
});

test('a desktop note keeps its targeted patch and the current render supplies its text handler', async () => {
  const view = await fixture('desktop-ui');
  const panel = { id: 'note' };
  view.render(panel);
  const props = view.render({ ...panel }, text => view.calls.push(['text', text]));
  props.setText('updated');
  await props.patchNote([0, 1], 'updated', 'original');
  assert.deepEqual(view.calls, [['text', 'updated'], ['patchNote', 'note', [0, 1], 'updated', 'original']]);
});
