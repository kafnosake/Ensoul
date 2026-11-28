'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function load(relative, modules, globals) {
  const filename = path.resolve(__dirname, '../src/renderer', relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, { ...globals, exports, require: name => modules[name] ?? {} }, { filename });
  return exports;
}
const nextTurn = () => new Promise(setImmediate);

function fixture() {
  const records = new Map();
  const metaReads = [], pngReads = [];
  let liveFrame;
  const listeners = new Set();
  const focus = [];
  const patches = [];
  const doc = {
    activeElement: null,
    body: {},
    addEventListener(name, fn) { if (name === 'keydown') listeners.add(fn); },
    removeEventListener(name, fn) { if (name === 'keydown') listeners.delete(fn); },
  };
  class Element {
    constructor(tag, parent = null) {
      Object.assign(this, { tag, parent, isConnected: true, clientWidth: 800, clientHeight: 600, scrollTop: 0 });
    }
    focus(options) {
      if (!options?.preventScroll && this.parent) this.parent.scrollTop = 0;
      doc.activeElement = this;
      focus.push([this.tag, options?.preventScroll === true]);
    }
    contains(child) { return child === this || !!child?.parent && this.contains(child.parent); }
    closest(selector) { return this.tag === 'input' && selector.includes('input') ? this : null; }
    getBoundingClientRect() { return { left: 0, right: 40, top: 0, bottom: 40 }; }
    addEventListener() {}
    removeEventListener() {}
  }
  const log = new Element('chat');
  log.scrollTop = 425;
  const opener = new Element('original-thumbnail', log);
  const outside = new Element('other-panel');
  const globals = { document: doc, Element, HTMLElement: Element, queueMicrotask, AbortController, crypto,
    window: { document: doc, addEventListener() {}, removeEventListener() {}, setTimeout() {} },
    ResizeObserver: class { observe() {} disconnect() {} } };
  const instances = new Map();
  const elements = new Map();
  const ime = load('panel/chat/imeKeys.ts', {}, globals);
  const images = load('ui/image-open.ts', { '../panel/chat/imeKeys': ime }, globals);
  let active, dirty, results, layout, effects;

  const equal = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const slot = () => active.slots[active.index++] ??= {};
  function effect(run, dependencies, queue) {
    const state = slot();
    if (!equal(dependencies, state.dependencies)) queue.push(() => {
      state.cleanup?.();
      Object.assign(state, { dependencies, cleanup: run() });
    });
  }
  function memo(run, dependencies) {
    const state = slot();
    if (!equal(dependencies, state.dependencies)) Object.assign(state, { dependencies, value: run() });
    return state.value;
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const state = slot();
      if (!Object.hasOwn(state, 'value')) state.value = typeof initial === 'function' ? initial() : initial;
      return [state.value, change => {
        const next = typeof change === 'function' ? change(state.value) : change;
        if (!Object.is(state.value, next)) { state.value = next; dirty = true; }
      }];
    },
    useRef: current => slot().ref ??= { current },
    useEffect: (run, dependencies) => effect(run, dependencies, active.effects),
    useLayoutEffect: (run, dependencies) => effect(run, dependencies, active.layout),
    useMemo: memo,
    useCallback: (fn, dependencies) => memo(() => fn, dependencies),
  };
  const ws = { workspace: '/', panels: { p: { chat: [{ images: ['/older.png', '/original.png', '/newer.png'] }] } } };
  const api = {
    fs: { root: async () => ws.workspace, read: async () => '{}' },
    ext: { async mountedSection(_plugin, _id, query) {
      const workspace = ws.workspace;
      metaReads.push(query);
      await Promise.resolve();
      const meta = records.get(query);
      const data = { workspace, query, status: meta ? 'ready' : 'missing', meta };
      return { rows: [{ id: 'json', value: JSON.stringify(data) }] };
    } },
    panel: { patch(id, value) { patches.push([id, value.file]); } },
  };
  const store = load('panel/chat/shot-store.ts', {
    react, '../../core/api': { api },
    '../../ui/png-prompt': { pngPromptFromFile(file, signal) {
      if (!file.endsWith("pending.png")) return Promise.resolve(null);
      return new Promise(resolve => pngReads.push({ file, signal, resolve }));
    } },
    '../../core/versioned-json': { readVersionedJson: async () => ({ data: undefined }) },
  }, globals);
  const { ImageView } = load('ui/ImageView.tsx', {
    react,
    './image-open': images,
    './image-frames': { useImageFrames: ({ path }) => ({ frame: liveFrame ?? { path, url: path }, onLoad() {}, onError() {} }) },
    '../core/api': { api },
    '../core/useWorkspace': { useWorkspace: () => ws },
    './file-open': { fileUrl: value => value, isImagePath: value => value.endsWith('.png'), nameOf: value => value.split('/').at(-1),
      toAbs: value => value, useWorkspaceRoot: () => '/' },
    '../panel/chat/shot-store': store,
    '../panel/chat/imeKeys': ime,
    '../core/i18n': { t: value => value },
  }, globals);

  function visit(jsx, address, parent) {
    if (Array.isArray(jsx)) {
      jsx.forEach((child, i) => visit(child, address + '/' + i, parent));
      return;
    }
    if (!jsx?.type) return;
    if (jsx.type === react.Fragment) return visit(jsx.children, address + '/fragment', parent);
    if (typeof jsx.type === 'function') {
      const key = address + '/' + jsx.type.name + ':' + (jsx.props.key ?? '');
      const instance = instances.get(key) ?? { slots: [] };
      Object.assign(instance, { live: true, index: 0, layout: [], effects: [] });
      instances.set(key, instance);
      active = instance;
      visit(jsx.type(jsx.props), key, parent);
      layout.push(...instance.layout);
      effects.push(...instance.effects);
      return;
    }
    const node = elements.get(address) ?? new Element(jsx.type, parent);
    node.live = true;
    elements.set(address, node);
    if (jsx.props.ref) jsx.props.ref.current = node;
    results.push({ node, props: jsx.props });
    visit(jsx.children, address + '/children', node);
  }

  function render() {
    for (let count = 0; count < 15; count++) {
      dirty = false; results = []; layout = []; effects = [];
      for (const node of elements.values()) node.live = false;
      for (const instance of instances.values()) instance.live = false;
      const tree = react.createElement(ImageView, { panel: 'p' });
      visit(tree, 'root', null);
      for (const [key, instance] of instances) {
        if (instance.live) continue;
        for (const state of instance.slots) state.cleanup?.();
        instances.delete(key);
      }
      for (const [key, node] of elements) {
        if (node.live) continue;
        node.isConnected = false;
        if (doc.activeElement === node) doc.activeElement = null;
        elements.delete(key);
      }
      for (const run of layout) run();
      for (const run of effects) run();
      if (!dirty) return;
    }
    assert.fail('image viewer did not settle');
  }
  render();
  const classed = name => results.find(row => row.props.className?.split(' ').includes(name));
  return {
    opener, outside, log, focus, patches, doc, images, records, metaReads, pngReads, render,
    has: name => !!classed(name),
    live(path, url = path) { liveFrame = { path, url }; render(); },
    switchWorkspace(next) { ws.workspace = next; render(); },
    viewer: () => classed('imgview')?.node,
    shown: () => classed('imgview-name')?.props.title,
    open(value = '/original.png', from = opener) { images.openImage(value, 'p', from); render(); },
    clickOriginal() { images.imageTriggerProps('/original.png', 'p').onClick({ currentTarget: opener }); render(); },
    activateOriginal(key, extra) {
      const props = images.imageTriggerProps('/original.png', 'p');
      const event = {
        key, currentTarget: opener, nativeEvent: {},
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        ...extra,
      };
      props.onKeyDown(event);
      render();
      return event;
    },
    select(value) {
      const button = results.find(row => row.props.title === value && row.props.className?.startsWith('imgview-thumb'));
      assert.ok(button);
      button.node.focus({ preventScroll: true });
      button.props.onClick();
      render();
    },
    key(key, overrides = {}) {
      const event = { key, target: doc.activeElement, preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; }, ...overrides };
      for (const callback of [...listeners]) callback(event);
      render();
      return event;
    },
    input() { return new Element('input', classed('imgview')?.node); },
    close() { images.closeImage(); render(); },
  };
}

test('opening and flipping a chat image gives the viewer focus, then Escape returns to the original thumbnail', async () => {
  const view = fixture();
  view.clickOriginal();
  assert.equal(view.doc.activeElement, view.viewer());
  assert.equal(view.shown(), '/original.png');

  const next = view.key('ArrowRight');
  assert.equal(next.defaultPrevented, true);
  assert.equal(view.shown(), '/older.png');
  assert.equal(view.doc.activeElement, view.viewer());
  view.key('ArrowLeft');
  assert.equal(view.shown(), '/original.png');
  view.select('newer.png');
  assert.equal(view.shown(), '/newer.png');
  assert.equal(view.doc.activeElement, view.viewer());

  assert.equal(view.key('Escape', { isComposing: true }).defaultPrevented, undefined);
  assert.equal(view.shown(), '/newer.png');
  view.key('Escape');
  await nextTurn();
  assert.equal(view.viewer(), undefined);
  assert.equal(view.doc.activeElement, view.opener);
  assert.equal(view.log.scrollTop, 425);
  assert.deepEqual(view.focus.at(-1), ['original-thumbnail', true]);
  assert.deepEqual(view.patches, [['p', '/older.png'], ['p', '/original.png'], ['p', '/newer.png']]);
});

test('arrow keys outside the viewer stay put and closing does not refocus a removed opener', async () => {
  const view = fixture();
  view.open();
  view.outside.focus({ preventScroll: true });
  assert.equal(view.key('ArrowRight').defaultPrevented, undefined);
  assert.equal(view.key('Escape').defaultPrevented, undefined);
  assert.equal(view.shown(), '/original.png');
  view.opener.isConnected = false;
  view.close();
  await nextTurn();
  assert.equal(view.doc.activeElement, view.outside);
  assert.deepEqual(view.patches, []);
});

test('Space opens the image accessibly and typing or switching to another view owns its own focus', async () => {
  const view = fixture();
  assert.equal(view.activateOriginal('Enter', { nativeEvent: { isComposing: true } }).defaultPrevented, undefined);
  assert.equal(view.viewer(), undefined);
  assert.ok(view.activateOriginal(' ', { repeat: true }).defaultPrevented);
  assert.equal(view.viewer(), undefined);
  assert.ok(view.activateOriginal(' ').defaultPrevented);
  assert.equal(view.shown(), '/original.png');
  assert.equal(view.key('ArrowLeft', { target: view.input() }).defaultPrevented, undefined);
  assert.deepEqual(view.patches, []);

  view.close();
  view.open('/newer.png', view.outside);
  await nextTurn();
  assert.equal(view.doc.activeElement, view.viewer());
  view.key('Escape');
  await nextTurn();
  assert.equal(view.doc.activeElement, view.outside);
});

test('live 画面切换时隐藏上一帧资料，关闭时取消当前 PNG 读取', async () => {
  const view = fixture();
  view.records.set('/original.png', { workflow: 'original', prompt: 'original prompt' });
  view.open();
  await nextTurn();
  view.render();
  assert.equal(view.has('imgview-prompt'), true);
  view.live('/pending.png');
  assert.equal(view.shown(), '/pending.png');
  assert.equal(view.has('imgview-prompt'), false);
  await nextTurn();
  const pending = view.pngReads[0];
  assert.ok(pending?.signal);
  view.live('/another-pending.png');
  assert.equal(pending.signal.aborted, true);
  pending.resolve({ positive: 'late callback' });
  await nextTurn();
  view.render();
  assert.equal(view.has('imgview-prompt'), false);
  const last = view.pngReads[1];
  assert.ok(last?.signal);
  view.close();
  assert.equal(last.signal.aborted, true);
  last.resolve({ positive: 'late after close' });
  await nextTurn();
  view.render();
  assert.equal(view.viewer(), undefined);
});

test('同路径的 live 成品替换预览时，按帧版本重新读取元数据', async () => {
  const view = fixture();
  view.records.set('/original.png', { workflow: 'preview', prompt: 'preview prompt' });
  view.open();
  await nextTurn();
  view.render();
  view.records.set('/original.png', { workflow: 'final', prompt: 'final prompt' });
  view.live('/original.png', '/original.png?ensoul-image=1');
  assert.equal(view.has('imgview-prompt'), false);
  await nextTurn();
  view.render();
  assert.deepEqual(view.metaReads, ['/original.png', '/original.png']);
  assert.equal(view.has('imgview-prompt'), true);
});

test('同一图片切换到另一工作区时，停止旧读取并重新加载元数据', async () => {
  const view = fixture();
  view.open('/pending.png');
  await nextTurn();
  assert.equal(view.pngReads.length, 1);
  const previous = view.pngReads[0];
  view.switchWorkspace('/another');
  assert.ok(previous.signal.aborted);
  await nextTurn();
  assert.equal(view.pngReads.length, 2);
  previous.resolve({ positive: '旧工作区的词', negative: '', params: {} });
  view.pngReads[1].resolve(null);
  await nextTurn();
  view.render();
  assert.equal(view.has('imgview-prompt'), false);
});
