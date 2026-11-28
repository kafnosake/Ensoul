'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const group = (id, active, ...panels) => ({ type: 'tabs', id, active, panels });
const split = (left, right) => ({ type: 'split', id: 'split', direction: 'row', ratio: 0.5, children: [left, right] });
const defer = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
};
const flush = () => new Promise(setImmediate);
const native = {};
vm.runInNewContext(compile(read('src/main/workspace.ts')), {
  exports: native,
  require(name) {
    assert.equal(name, '../shared/types');
    return { isTabGroup: node => node.type === 'tabs', isSplit: node => node.type === 'split' };
  },
});

test('桌面关闭当前标签优先打开右邻，合适时退到左邻', () => {
  let layout = group('g', 'b', 'a', 'b', 'c', 'd', 'e');
  layout = native.removePanel(layout, 'b');
  assert.equal(layout.active, 'c');
  assert.deepEqual(Array.from(layout.panels), ['a', 'c', 'd', 'e']);
  const tail = native.removePanel({ ...layout, active: 'e' }, 'e');
  assert.equal(tail.active, 'd');
  assert.equal(native.removePanel(tail, 'c').active, 'd');
});

test('浮窗关闭当前标签也原地接上邻居，其他区域原样保留', () => {
  const other = group('other', 'outside', 'outside');
  const original = split(group('floating-tabs', 'first', 'first', 'second', 'third'), other);
  const state = { layout: group('main', 'main-tab', 'main-tab'), floating: [{ id: 'float', root: original }] };
  const result = native.removeEverywhere(state, 'first');
  assert.equal(result.layout, state.layout);
  assert.equal(result.floating[0].root.children[0].active, 'second');
  assert.equal(result.floating[0].root.children[1], other);
  assert.equal(native.removePanel(group('only', 'last', 'last'), 'last').active, null);
});

const dock = ts.createSourceFile('DockTree.tsx', read('src/renderer/dock/DockTree.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  return predicate(node) ? node : ts.forEachChild(node, child => find(child, predicate));
}
const closeFunction = find(dock, node => ts.isVariableDeclaration(node) && node.name.getText(dock) === 'closeAndFocus');
const button = find(dock, node => ts.isJsxOpeningElement(node) && node.attributes.getText(dock).includes('className="tab-x"'));
const click = button.attributes.properties.find(node => ts.isJsxAttribute(node) && node.name.getText(dock) === 'onClick');
const pointerDown = button.attributes.properties.find(node => ts.isJsxAttribute(node) && node.name.getText(dock) === 'onPointerDown');
function dockTabs({ initialFocus = 'close', active = 'a' } = {}) {
  const receipt = defer();
  const focus = [];
  const frames = [];
  let shown = active;
  const document = { body: {}, documentElement: {} };
  const editor = { name: 'editor' };
  const tabs = Object.fromEntries(['a', 'c', 'd'].map(id => [id, {
    focus(options) { focus.push([id, options?.preventScroll]); document.activeElement = this; },
  }]));
  const closedTab = {
    isConnected: true,
    contains(element) { return element === closeButton; },
  };
  const closeButton = { closest: selector => selector === '.tab' ? closedTab : null };
  document.activeElement = initialFocus === 'close' ? closeButton : editor;
  const section = {
    contains: () => true,
    querySelector(selector) {
      if (selector === '.tab.is-on .tab-select') return tabs[shown] ?? null;
      return tabs[/data-panel-id="([^"]+)"/.exec(selector)?.[1]] ?? null;
    },
  };
  document.contains = target => target === section;
  const onClick = vm.runInNewContext(compile('(() => { const ' + closeFunction.getText(dock)
    + '; return (' + click.initializer.expression.getText(dock) + '); })()'), {
    root: { current: section }, document,
    id: 'b', i: 1, p: { title: 'Close this' }, node: { panels: ['a','b','c','d'] },
    ws: { panels: { a: {}, b: {}, c: {}, d: {} } },
    closePanel(id) { assert.equal(id, 'b'); return receipt.promise; },
    requestAnimationFrame(fn) { frames.push(fn); },
  });
  const onPointerDown = vm.runInNewContext(compile('(' + pointerDown.initializer.expression.getText(dock) + ');'), {
    id: 'b', node: { active },
  });
  return {
    focus, editor, document,
    click: () => onClick({ currentTarget: closeButton }),
    pointerClick() {
      let prevented = false;
      onPointerDown({ button: 0, stopPropagation() {}, preventDefault() { prevented = true; } });
      if (!prevented) document.activeElement = closeButton;
      onClick({ currentTarget: closeButton });
    },
    accept: () => receipt.resolve({ ok: true, closed: true }),
    commit(active = shown) {
      shown = active;
      closedTab.isConnected = false;
      if (document.activeElement === closeButton) document.activeElement = document.body;
      frames.splice(0).forEach(fn => fn());
    },
  };
}

test('关掉聚焦的后台标签后，焦点回实际已选标签，而不是相邻的另一个后台标签', async () => {
  const f = dockTabs();
  f.click();
  f.accept();
  await flush();
  assert.deepEqual(f.focus, [], 'do not focus another tab before the published layout');
  f.commit('a');
  assert.deepEqual(f.focus, [['a', true]]);
});

test('关闭后台标签时仍在正文编辑就不抢焦点，等待关闭期间转向正文也一样', async () => {
  for (const initialFocus of ['editor', 'close']) {
    const f = dockTabs({ initialFocus });
    f.click();
    f.document.activeElement = f.editor;
    f.accept();
    await flush();
    f.commit('a');
    assert.deepEqual(f.focus, []);
    assert.equal(f.document.activeElement, f.editor);
  }
});

test('点关闭后台标签时保留正文焦点，点关闭当前标签可正常衔接', async () => {
  for (const active of ['a', 'b']) {
    const f = dockTabs({ initialFocus: 'editor', active });
    f.pointerClick();
    f.accept();
    await flush();
    f.commit('c');
    if (active === 'a') {
      assert.equal(f.document.activeElement, f.editor);
      assert.deepEqual(f.focus, []);
    } else {
      assert.deepEqual(f.focus, [['c', true]]);
    }
  }
});
