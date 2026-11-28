'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const renderer = path.resolve(__dirname, '../src/renderer');
const read = file => fs.readFileSync(path.join(renderer, file), 'utf8');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function load(file) {
  const exports = {};
  vm.runInNewContext(compile(read(file)), { exports });
  return exports;
}

const ast = ts.createSourceFile('MainShell.tsx', read('shell/MainShell.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  return predicate(node) ? node : ts.forEachChild(node, child => find(child, predicate));
}
const shortcuts = find(ast, node => ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect'
  && node.arguments[0]?.getText(ast).includes("window.addEventListener('keydown', onKey)"));
assert.ok(shortcuts, 'exercise the handler registered by the real MainShell');

class Element {
  constructor(selectors = [], parent = null, editable = false) {
    this.selectors = selectors;
    this.parent = parent;
    this.isContentEditable = editable;
  }
  closest(selectors) {
    return selectors.split(',').some(selector => this.selectors.includes(selector.trim())) ? this
      : this.parent?.closest(selectors) ?? null;
  }
  getClientRects() { return this.laidOut === false ? [] : [{}]; }
}

function fixture() {
  const layers = [];
  const body = new Element();
  const document = {
    body, activeElement: body,
    querySelectorAll(selector) { return layers.filter(layer => layer.closest(selector)); },
  };
  const window = Object.assign(new EventTarget(), { document, getComputedStyle: node => ({ visibility: node.visibility ?? 'visible' }) });
  const left = { current: true };
  const right = { current: true };
  const hits = [];
  let cleanup;
  vm.runInNewContext(compile(shortcuts.getText(ast)), {
    ...load('panel/chat/imeKeys.ts'), ...load('ui/shortcut-layers.ts'),
    window, document, Element, HTMLElement: Element,
    useEffect(run) { cleanup = run(); },
    showMonitorRef: left, showRightRef: right,
    setMonitor(value) { left.current = value; hits.push(['left', value]); },
    setRight(value) { right.current = value; hits.push(['right', value]); },
  });
  function dispatch(type, values = {}, { target = document.activeElement, inner = target, consumed = false } = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), values);
    Object.defineProperty(event, 'target', { value: target });
    event.composedPath = () => [inner, body, document, window];
    if (consumed) event.preventDefault();
    window.dispatchEvent(event);
    return event;
  }
  return {
    hits, layers, document, cleanup,
    key: (values = {}, options) => dispatch('keydown', { key: 'b', ctrlKey: true, ...values }, options),
    composition: (type, options) => dispatch('composition' + type, {}, options),
  };
}

test('普通工作台 Ctrl/⌘+B 切左栏，Shift+B 切右栏', () => {
  const f = fixture();
  assert.equal(f.key().defaultPrevented, true);
  assert.equal(f.key({ key: 'B', ctrlKey: false, metaKey: true, shiftKey: true }).defaultPrevented, true);
  assert.equal(f.key({ key: 'B', ctrlKey: false, metaKey: true }).defaultPrevented, true);
  assert.deepEqual(f.hits, [['left', false], ['right', false], ['left', true]]);
  f.cleanup();
  assert.equal(f.key().defaultPrevented, false);
});

test('输入框、富文本、终端及插件内部输入得到原按键', () => {
  const f = fixture();
  const editor = new Element(['[contenteditable]'], null, true);
  for (const target of [
    new Element(['input']), new Element(['textarea']), new Element(['select']),
    new Element(['[role="textbox"]']), new Element([], editor), new Element([], new Element(['.xterm'])),
    new Element(['.term-host']), new Element(['webview']),
  ]) {
    assert.equal(f.key({}, { target }).defaultPrevented, false);
    assert.equal(f.key({ shiftKey: true }, { target }).defaultPrevented, false);
  }
  assert.equal(f.key({}, { target: f.document.body, inner: new Element(['input']) }).defaultPrevented, false);
  f.document.activeElement = new Element(['textarea']);
  assert.equal(f.key({}, { target: new EventTarget() }).defaultPrevented, false);
  assert.deepEqual(f.hits, []);
});

test('已经处理、重复、Alt 组合和输入法按键不会改变边栏', () => {
  const f = fixture();
  f.key({}, { consumed: true });
  for (const values of [
    { repeat: true }, { repeat: true, shiftKey: true }, { altKey: true }, { altKey: true, shiftKey: true },
    { isComposing: true }, { keyCode: 229 }, { ctrlKey: false }, { key: 'x' },
  ]) assert.equal(f.key(values).defaultPrevented, false);
  f.composition('start');
  assert.equal(f.key().defaultPrevented, false);
  assert.deepEqual(f.hits, []);
  f.composition('end');
  assert.equal(f.key().defaultPrevented, true);
  assert.deepEqual(f.hits, [['left', false]]);
});

test('可见设置或模型弹层保有快捷键，隐藏的浮层不阻拦', () => {
  const f = fixture();
  const modal = new Element(['[aria-modal="true"]']);
  const model = new Element(['.is-floating']);
  for (const layer of [modal, model]) {
    f.layers.push(layer);
    assert.equal(f.key().defaultPrevented, false);
    assert.equal(f.key({ shiftKey: true }).defaultPrevented, false);
    f.layers.pop();
  }
  assert.deepEqual(f.hits, []);
  Object.assign(model, { visibility: 'hidden' });
  f.layers.push(model);
  assert.equal(f.key({ shiftKey: true }).defaultPrevented, true);
  assert.deepEqual(f.hits, [['right', false]]);
});
