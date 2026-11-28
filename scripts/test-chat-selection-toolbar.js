'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../src/renderer');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText;
const flush = () => new Promise(setImmediate);
const old = { x: 30, y: 40, selectedText: '第一段' };
const next = { x: 80, y: 70, selectedText: '第二段' };

function toolbar(start = old) {
  let pos = start;
  let tree;
  let cursor;
  let changed;
  let effects;
  let nextTimer = 0;
  let failSynchronously = false;
  const slots = [];
  const writes = [];
  const closes = [];
  const timers = new Map();
  const effect = (run, deps) => {
    const index = cursor++;
    const before = slots[index];
    if (before && deps.length === before.deps.length && deps.every((value, i) => Object.is(value, before.deps[i]))) return;
    effects.push(() => {
      before?.cleanup?.();
      slots[index] = { deps, cleanup: run() };
    });
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: current => slots[cursor++] ??= { current },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: initial };
      return [slot.value, value => {
        if (!Object.is(slot.value, value)) changed = true;
        slot.value = value;
      }];
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
  const window = {
    innerWidth: 700, innerHeight: 500,
    setTimeout(run) { timers.set(++nextTimer, run); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
  };
  const exports = {};
  const modules = { react, '../../core/i18n': { t: text => text },
    '../../ui/icons': { IconCheck() {}, IconCopy() {}, IconHighlight() {}, IconQuote() {} },
  };
  vm.runInNewContext(compile(read('panel/chat/SelectionToolbar.tsx')), {
    exports, window,
    require(name) { assert.ok(Object.hasOwn(modules, name), 'unexpected import ' + name); return modules[name]; },
  });
  const { SelectionToolbar } = exports;
  function render() {
    let passes = 0;
    do {
      assert.ok(++passes < 10, 'fixture settles');
      cursor = 0;
      effects = [];
      changed = false;
      const shown = pos;
      tree = SelectionToolbar({
        pos, onQuote() {}, onHighlight() {},
        onClose() { closes.push(shown.selectedText); },
        onCopy(text) {
          const call = { text };
          writes.push(call);
          if (failSynchronously) throw Error('synthetic clipboard error');
          return new Promise((resolve, reject) => Object.assign(call, { resolve, reject }));
        },
      });
      effects.forEach(run => run());
    } while (changed);
  }
  render();
  const button = () => tree.children[1];
  return {
    writes, timers, closes,
    select(selection) { pos = selection; render(); },
    copy(detail = 1) {
      button().props.onClick({ detail, stopPropagation() {} });
      render();
    },
    label() { return button().children[1].children[0]; },
    async settle(which, value) { writes[which].resolve(value); await flush(); render(); },
    async flush() { await flush(); render(); },
    failSync(value) { failSynchronously = value; },
  };
}

test('选中 B 但没点 B 的复制时，A 的迟到回执不改 B 的提示也不关闭它', async () => {
  for (const result of [true, false]) {
    const f = toolbar();
    f.copy();
    f.select(next);
    await f.settle(0, result);
    assert.equal(f.label(), '复制');
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.closes, []);
  }
});

test('新选区清理已经安排的旧关闭，即使回调排入队列也不关闭新工具条', async () => {
  const f = toolbar();
  f.copy();
  await f.settle(0, true);
  assert.equal(f.label(), '已复制');
  const queued = [...f.timers.values()][0];
  assert.ok(queued);
  f.select(next);
  assert.equal(f.label(), '复制');
  assert.equal(f.timers.size, 0);
  queued();
  assert.deepEqual(f.closes, []);
});

test('同选区连点只写一次，失败后仍可用键盘触发重试', async () => {
  const f = toolbar();
  f.copy();
  f.copy();
  assert.deepEqual(f.writes.map(call => call.text), ['第一段']);
  await f.settle(0, false);
  assert.equal(f.label(), '复制失败，可重试');
  assert.equal(f.timers.size, 0);
  f.copy(0);
  await f.settle(1, true);
  assert.equal(f.label(), '已复制');
  [...f.timers.values()][0]();
  assert.deepEqual(f.closes, ['第一段']);
});

test('第二段可立即单独复制，第一段晚到的失败不盖第二段成功', async () => {
  const f = toolbar();
  f.copy();
  f.select(next);
  f.copy();
  await f.settle(1, true);
  await f.settle(0, false);
  assert.deepEqual(f.writes.map(call => call.text), ['第一段', '第二段']);
  assert.equal(f.label(), '已复制');
  [...f.timers.values()][0]();
  assert.deepEqual(f.closes, ['第二段']);
});

test('同步写入异常留住选区并报告可重试，不丢出异常', async () => {
  const f = toolbar();
  f.failSync(true);
  assert.doesNotThrow(() => f.copy());
  await f.flush();
  assert.equal(f.label(), '复制失败，可重试');
  assert.deepEqual(f.closes, []);
});

const dockFile = read('panel/ChatDock.tsx');
const dock = ts.createSourceFile('ChatDock.tsx', dockFile, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  return predicate(node) ? node : ts.forEachChild(node, child => find(child, predicate));
}
function findHandler(tag, prop, sourceMarker) {
  const attr = find(dock, node => ts.isJsxAttribute(node) && node.name.getText(dock) === prop
    && node.parent.parent.tagName?.getText(dock) === tag && node.parent.getText(dock).includes(sourceMarker));
  assert.ok(attr?.initializer?.expression, 'find the real ' + tag + ' ' + prop);
  return attr.initializer.expression.getText(dock);
}

test('对话关闭旧工具条的回调只能关闭创建它的选区', () => {
  let current = next;
  const close = vm.runInNewContext(compile(findHandler('SelectionToolbar', 'onClose', 'pos={selectionPos}')), {
    selectionPos: old,
    setSelectionPos(update) { current = typeof update === 'function' ? update(current) : update; },
  });
  close();
  assert.equal(current, next);
  current = old;
  close();
  assert.equal(current, null);
});

test('键盘或其他面板已经换到另一段时撤掉旧工具条，Tab 到当前工具条仍可操作', () => {
  const effect = find(dock, node => ts.isCallExpression(node) && node.expression.getText(dock) === 'useEffect'
    && node.arguments[0]?.getText(dock).includes("document.addEventListener('selectionchange'"));
  assert.ok(effect);
  const node = {};
  const range = { startContainer: node, endContainer: node, startOffset: 0, endOffset: 8 };
  const selectionPos = { ...old, range };
  let current = selectionPos;
  let selectionRange = { ...range };
  let callback;
  const focused = { closest: selector => selector === '.selection-toolbar' ? focused : null };
  const document = {
    activeElement: null,
    addEventListener(name, listen) { assert.equal(name, 'selectionchange'); callback = listen; },
    removeEventListener() {},
  };
  vm.runInNewContext(compile(effect.getText(dock)), {
    document, selectionPos, sess: { root: { current: { contains: element => element === focused } } },
    window: { getSelection: () => ({
      isCollapsed: !selectionRange, rangeCount: Number(Boolean(selectionRange)), getRangeAt: () => selectionRange,
    }) },
    useEffect(run) { run(); },
    setSelectionPos(update) { current = update(current); },
  });
  callback();
  assert.equal(current, selectionPos);
  document.activeElement = focused;
  selectionRange = null;
  callback();
  assert.equal(current, selectionPos, 'browser collapse while focusing the attached toolbar does not dismiss it');
  selectionRange = { ...range, startContainer: {}, endContainer: {} };
  callback();
  assert.equal(current, null, 'the same words in a different DOM range are a different selection');
  current = next;
  callback();
  assert.equal(current, next, 'an old selection observer cannot close a replacement');
});

test('实际划词回调交给工具条的文字保留缩进、空格和换行', () => {
  const text = '  if (ready) {\n    go();  \n  }\n';
  let captured;
  let scheduled;
  const msg = { closest: () => msg, querySelector: () => ({ textContent: text }), getAttribute: () => 'id' };
  const node = { nodeType: 3, parentElement: msg };
  const range = {
    commonAncestorContainer: msg, startContainer: node, endContainer: node, startOffset: 0, endOffset: text.length,
    getClientRects: () => [{ right: 70, bottom: 40 }], cloneRange() { return { ...this }; },
  };
  const defer = callback => { scheduled = callback; return 1; };
  const onMouseUp = vm.runInNewContext(compile(findHandler('div', 'onMouseUp', 'className="dock-log"')), {
    log: { current: { contains: () => true } },
    window: { setTimeout: defer, getSelection: () => ({
      isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => text,
    }) },
    setTimeout: defer, Node: { TEXT_NODE: 3 }, absOffset: (_body, _node, offset) => offset,
    highlights: [], selectionTimer: { current: undefined }, cancelSelectionRead() {},
    setSelectionPos(value) { captured = value; },
  });
  onMouseUp({ button: 0, clientX: 70, clientY: 40 });
  scheduled();
  assert.equal(captured.selectedText, text);
});
