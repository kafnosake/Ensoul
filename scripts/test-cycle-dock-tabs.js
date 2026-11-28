const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
function load(relative, imports, globals) {
  const filename = path.join(renderer, relative);
  assert.ok(fs.existsSync(filename), relative + ' must wire native dock tab cycling');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    ...globals, exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected dependency ' + name);
      return imports[name];
    },
  }, { filename });
  return exports;
}

const group = (id, active, ...panels) => ({ type: 'tabs', id, active, panels });
const split = (...children) => ({ type: 'split', children });
function groups(root) { return root.type === 'tabs' ? [root] : root.children.flatMap(groups); }

function fixture({ windowId, blocked = false, delayed = false } = {}) {
  const workspace = {
    layout: split(group('main-left', 'a', 'a', 'lost', 'widget', 'hidden', 'b', 'overlay', 'c'),
      group('main-right', 'x', 'x', 'y')),
    panels: Object.fromEntries(['a', 'b', 'c', 'x', 'y', 'float-a', 'float-b', 'other-a', 'other-b'].map(id => [id, { id }])),
    floating: [
      { id: 'f1', root: group('float-group', 'float-a', 'float-a', 'float-b') },
      { id: 'f2', root: group('other-group', 'other-a', 'other-a', 'other-b') },
    ],
  };
  Object.assign(workspace.panels, {
    widget: { id: 'widget', widget: {} }, hidden: { id: 'hidden', hidden: true }, overlay: { id: 'overlay', float: {} },
  });
  const localRoot = windowId === undefined ? workspace.layout : workspace.floating.find(item => item.id === windowId)?.root;
  const hits = [];
  const replies = [];
  let fallbackPanel = 'a';
  let visibleLayer = false;
  let cleanup;
  class Element {
    constructor(groupId, panelId) {
      this.groupId = groupId;
      this.dataset = { tabId: groupId, panelId };
    }
    closest(selector) {
      if (selector === '.tabs-group[data-tab-id]') return this.groupId ? this : null;
      if (selector === '.tab[data-panel-id]') return this.dataset.panelId ? this : null;
      return null;
    }
    getClientRects() { return [{}]; }
  }
  const layer = new Element();
  const document = { body: new Element(), activeElement: new Element(), querySelectorAll: () => visibleLayer ? [layer] : [] };
  const window = Object.assign(new EventTarget(), { getComputedStyle: element => ({ visibility: element.visibility ?? 'visible' }) });
  window.document = document;
  const globals = { window, document, Element };
  const shell = { contains: element => !element.portal && (!element.groupId || Boolean(localRoot && groups(localRoot).some(group => group.id === element.groupId))) };
  const { useCycleDockTabs } = load('ui/useCycleDockTabs.ts', {
    react: { useRef: current => ({ current }), useEffect: run => { cleanup = run(); } },
    '../core/useWorkspace': { workspaceNow: () => workspace },
    '../panel/chat/imeKeys': load('panel/chat/imeKeys.ts', {}, globals),
    './shortcut-layers': load('ui/shortcut-layers.ts', {}, globals),
    './active-panel': {
      activePanelId: () => fallbackPanel,
      activateDockTab(id) {
        hits.push(id);
        const target = localRoot && groups(localRoot).find(group => group.panels.includes(id));
        assert.ok(target, 'activation cannot escape this window');
        document.activeElement = new Element(target.id, id);
        if (delayed) return new Promise(resolve => replies.push(() => { target.active = id; resolve(true); }));
        target.active = id;
        return Promise.resolve(true);
      },
    },
  }, globals);
  useCycleDockTabs({ current: shell }, { windowId, blocked });
  function dispatch(type, props = {}, prevent = false) {
    const event = Object.assign(new Event(type, { cancelable: true }), props);
    Object.defineProperty(event, 'target', { value: document.activeElement });
    if (prevent) event.preventDefault();
    window.dispatchEvent(event);
    return event;
  }
  return {
    workspace, hits, replies,
    focus: (groupId, panelId) => { document.activeElement = new Element(groupId, panelId); },
    focusTitle: () => { document.activeElement = new Element(); },
    focusPortal: () => { document.activeElement = Object.assign(new Element(), { portal: true }); },
    fallback: id => { fallbackPanel = id; },
    visibleLayer: (value, visibility = 'visible') => { visibleLayer = value; layer.visibility = visibility; },
    key: (props = {}, prevent = false) => dispatch('keydown', { key: 'Tab', ctrlKey: true, ...props }, prevent),
    composition: type => dispatch('composition' + type),
    cleanup: () => cleanup?.(),
  };
}

test('Ctrl+Tab follows the actually focused split and wraps the visible dock order in either direction', () => {
  const view = fixture();
  view.focus('main-right'); // Body focus, while the previous activity came from the left.
  assert.equal(view.key().defaultPrevented, true);
  assert.deepEqual(view.hits, ['y']);
  view.key({ shiftKey: true });
  assert.deepEqual(view.hits, ['y', 'x']);

  view.focus('main-left');
  view.key();
  view.key();
  view.key();
  view.key({ shiftKey: true });
  assert.deepEqual(view.hits, ['y', 'x', 'b', 'c', 'a', 'c']);
});

test('native floating windows cycle their own root and never fall back to main or another popup', () => {
  const view = fixture({ windowId: 'f1' });
  view.focus('other-group');
  assert.equal(view.key().defaultPrevented, false);
  view.focusTitle();
  assert.equal(view.key().defaultPrevented, true);
  assert.deepEqual(view.hits, ['float-b']);
  view.focus('float-group');
  view.key({ shiftKey: true });
  assert.deepEqual(view.hits, ['float-b', 'float-a']);
  const gone = fixture({ windowId: 'gone' });
  assert.equal(gone.key().defaultPrevented, false);
});

test('two deliberate keys can advance twice before the native snapshot comes back', async () => {
  const view = fixture({ delayed: true });
  view.focus('main-left');
  assert.equal(view.key().defaultPrevented, true);
  assert.equal(view.key().defaultPrevented, true);
  assert.deepEqual(view.hits, ['b', 'c']);
  for (const reply of view.replies) reply();
  await new Promise(setImmediate);
  view.key();
  assert.deepEqual(view.hits, ['b', 'c', 'a']);
});

test('host overlays, plugin-consumed keys, IME and operating system shortcuts keep ownership', () => {
  const view = fixture();
  view.focus('main-left');
  view.visibleLayer(true);
  assert.equal(view.key().defaultPrevented, false);
  view.visibleLayer(false);
  view.focusPortal();
  assert.equal(view.key().defaultPrevented, false);
  view.focus('main-left');
  assert.equal(view.key({}, true).defaultPrevented, true);
  assert.equal(view.key({ altKey: true }).defaultPrevented, false);
  assert.equal(view.key({ metaKey: true }).defaultPrevented, false);
  assert.equal(view.key({ ctrlKey: false }).defaultPrevented, false);
  assert.equal(view.key({ keyCode: 229 }).defaultPrevented, false);
  assert.equal(view.key({ isComposing: true }).defaultPrevented, false);
  view.composition('start');
  assert.equal(view.key().defaultPrevented, false);
  view.composition('end');
  assert.deepEqual(view.hits, []);
  view.visibleLayer(true, 'hidden');
  assert.equal(view.key().defaultPrevented, true);
  assert.deepEqual(view.hits, ['b']);

  view.cleanup();
  assert.equal(view.key().defaultPrevented, false);
  const blocked = fixture({ blocked: true });
  blocked.focus('main-left');
  assert.equal(blocked.key().defaultPrevented, false);
  assert.deepEqual(blocked.hits, []);
});

test('a focused group with one ordinary tab leaves the keystroke alone', () => {
  const view = fixture();
  view.workspace.layout.children[0].panels = ['a', 'widget', 'hidden', 'overlay', 'lost'];
  view.focus('main-left');
  assert.equal(view.key().defaultPrevented, false);
  assert.deepEqual(view.hits, []);
});

test('the hotkey is mounted by native dock shells and not widget or shot shells', () => {
  const read = name => fs.readFileSync(path.join(renderer, 'shell', name + '.tsx'), 'utf8');
  assert.ok(/useCycleDockTabs\(shellRef,/.test(read('MainShell')));
  assert.ok(/useCycleDockTabs\(shellRef,\s*\{\s*windowId,/.test(read('FloatingShell')));
  assert.doesNotMatch(read('WidgetShell'), /useCycleDockTabs/);
  assert.doesNotMatch(read('ShotShell'), /useCycleDockTabs/);
});
