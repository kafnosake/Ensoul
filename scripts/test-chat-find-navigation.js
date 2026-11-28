'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const transpile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const ast = ts.createSourceFile('ChatDock.tsx', read('src/renderer/panel/ChatDock.tsx'), ts.ScriptTarget.Latest, true);
const dock = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ChatDock');

function find(root, predicate) {
  function visit(node) { return predicate(node) ? node : ts.forEachChild(node, visit); }
  return visit(root);
}

function declaration(root, name) {
  const node = find(root, item => ts.isVariableDeclaration(item) && item.name.getText(ast) === name);
  return node ? 'const ' + node.getText(ast) + ';' : '';
}

const layout = find(dock, node => ts.isCallExpression(node) && node.expression.getText(ast) === 'useLayoutEffect' &&
  node.arguments[0]?.getText(ast).includes('hCache.current.set'));
const pick = find(dock, node => ts.isFunctionDeclaration(node) && node.name?.text === 'pickFindResult');
const picker = find(dock, node => ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === 'ChatFind');
const onPick = picker?.attributes.properties.find(node => ts.isJsxAttribute(node) && node.name.getText(ast) === 'onPick');
const pageExports = {};
new Function('exports', transpile(read('src/renderer/panel/chat/constants.ts')))(pageExports);

const program = transpile([
  '(() => {',
  ...['OVERSCAN', 'ITEM_GAP', 'ITEM_EST'].map(name => declaration(ast, name)),
  ...['keyOf', 'keyIdx', 'readingScope', 'savedReading', 'savedIndex', 'tail', 'start',
    'heights', 'absOffsets', 'offsets', 'loadedHeight', 'n', 'bootstrap',
    'firstVisible', 'lastVisible', 'winStart0', 'winEnd0', 'keepNear', 'winStart', 'winEnd',
    'visibleTimeline', 'mountedItems'].map(name => declaration(dock, name)),
  pick?.getText(ast) ?? declaration(dock, 'pickFindResult'),
  'return { start, winStart, winEnd, visibleTimeline, offsets, loadedHeight, ITEM_GAP,' +
    ' pick: ' + (onPick?.initializer?.expression?.getText(ast) ?? 'undefined') +
    ', layout: ' + (layout?.arguments[0]?.getText(ast) ?? 'undefined') + ' };',
  '})()',
].filter(Boolean).join('\n'));
const script = new vm.Script(program, { filename: 'chat-dock-find-navigation' });

function findPainter() {
  const exports = {};
  const marks = new Map();
  const painter = {};
  vm.runInNewContext(transpile(read('src/renderer/ui/find-highlight.ts')), {
    exports: painter, CSS: { highlights: marks }, Highlight: Set,
  });
  vm.runInNewContext(transpile(read('src/renderer/panel/chat/highlight-dom.ts')), {
    exports, CSS: { highlights: marks }, Highlight: Set,
    require: name => name.endsWith('/find-highlight') ? painter : { findTextRange: (body, query) => query ? body.range : null },
  });
  return { reveal: exports.revealFindResult, marks };
}

function fixture(remembered = null) {
  const zoom = 1.5;
  const timeline = Array.from({ length: 280 }, (_, i) => ({ type: 'msg', msg: { id: 'msg-' + i } }));
  const workspace = '/project';
  const panel = { id: 'chat', createdAt: 1 };
  const hostKey = 'main';
  const state = { from: remembered?.from ?? null, findOpen: true, foundId: '', away: false, focused: [] };
  const slots = {
    follow: { current: !remembered }, pendingFind: { current: '' }, scrollRef: { current: 0 },
    pendingReading: { current: remembered
      ? { scope: JSON.stringify([workspace, panel.id, panel.createdAt, hostKey]), position: remembered }
      : null },
    anchor: { current: { key: remembered?.key ?? 'm:msg-270', delta: remembered?.delta ?? 14, geo: 0 } },
  };
  const viewport = {
    clientHeight: 260, scrollHeight: 0, children: [], top: 0, writes: 0,
    get scrollTop() { return this.top; },
    set scrollTop(value) {
      this.writes++;
      this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
    },
    getBoundingClientRect: () => ({ top: 120 }),
  };
  const winRef = { current: { items: [] } };
  const context = vm.createContext({
    ...pageExports, ...slots, workspace, panel, hostKey, timeline, log: { current: viewport },
    winRef, keepIndices: [], MAX_KEEP: 40, needBody: false,
    React: { useMemo: fn => fn(), useCallback: fn => fn },
    zoomScale: () => zoom,
    revealFindResult: findPainter().reveal, findQuery: { current: '' }, releaseFindMark: { current: undefined },
    hCache: { current: new Map() }, hVer: 0, geo: { current: 0 }, viewH: viewport.clientHeight,
    findOrigin: { current: {} }, scrollDriven: { current: false }, keepAt: { current: 0 },
    lastTop: { current: 0 }, roRef: { current: null },
    setFrom(value) { state.from = value; },
    setFindOpen(value) { state.findOpen = value; },
    setFoundId(value) { state.foundId = value; },
    setAway(value) { state.away = value; },
    setViewH(value) { context.viewH = value; },
    setHVer(update) { context.hVer = update(context.hVer); },
    setTick() {}, clearNewBelow() {},
  });
  function render() {
    context.from = state.from;
    const page = script.runInContext(context);
    viewport.scrollHeight = page.loadedHeight;
    winRef.current = { items: page.visibleTimeline };
    // The measured row positions differ from the estimate and are physical screen coordinates.
    let rowTop = page.offsets[page.winStart] + (page.start > 0 ? 28 : 0);
    viewport.children = [{ className: 'dock-spacer' }, ...page.visibleTimeline.map(({ msg }, i) => {
      const offset = rowTop;
      const height = 43 + ((page.winStart + i) % 4) * 10;
      rowTop += height + page.ITEM_GAP;
      return {
        className: 'msg', dataset: { msgId: msg.id }, querySelector: () => null,
        getBoundingClientRect: () => ({ top: 120 + (offset - viewport.scrollTop) * zoom, height: height * zoom }),
        focus(options) { state.focused.push([msg.id, options?.preventScroll]); },
      };
    })];
    return page;
  }
  const first = render();
  if (!remembered) viewport.top = first.loadedHeight - viewport.clientHeight;
  slots.scrollRef.current = viewport.top;
  context.lastTop.current = viewport.top;
  let page = render();

  function mounted(id) { return viewport.children.find(node => node.dataset?.msgId === id); }
  function expectLanded(id) {
    const node = mounted(id);
    assert.ok(node, 'selected message is in the mounted virtual window');
    const gap = (node.getBoundingClientRect().top - viewport.getBoundingClientRect().top) / zoom;
    assert.ok(gap >= 0 && gap <= 24, 'measured position near the viewport top, got ' + gap);
    assert.deepEqual(state.focused, [[id, true]]);
    assert.equal(slots.pendingFind.current, '');
    assert.equal(slots.scrollRef.current, viewport.scrollTop);
  }
  return {
    ...slots, state, viewport, mounted, expectLanded,
    start: () => page.start,
    insertBefore(id) {
      const index = timeline.findIndex(item => item.msg.id === id);
      assert.ok(index >= 0);
      timeline.splice(index, 0, { type: 'msg', msg: { id: 'later-row' } });
    },
    pick(id) {
      assert.equal(typeof page.pick, 'function', 'ChatFind results must be wired to ChatDock navigation');
      page.pick(id);
    },
    commit() {
      page = render();
      assert.equal(typeof page.layout, 'function', 'ChatDock measures and positions mounted rows in a layout effect');
      page.layout();
    },
  };
}

test('选择第一页的搜索结果，挂载目标后按实际位置和缩放滚动并聚焦', () => {
  const f = fixture();
  const id = 'msg-19';
  assert.ok(f.start() > 19);
  assert.equal(f.mounted(id), undefined);
  const oldTop = f.viewport.scrollTop;

  f.pick(id);
  assert.equal(f.state.findOpen, false);
  assert.equal(f.state.foundId, id);
  assert.equal(f.follow.current, false);
  assert.ok(f.state.from != null && f.state.from <= 19);
  assert.ok(f.scrollRef.current < oldTop, 'estimated position moves the virtual window before commit');
  assert.equal(f.pendingFind.current, id);
  assert.deepEqual(f.state.focused, [], 'nothing is focused before the row is mounted');

  f.commit();
  f.expectLanded(id);
});

test('已挂载的搜索结果保留加载范围，仍然靠近顶端并接收焦点', () => {
  const f = fixture();
  const id = 'msg-273';
  const before = f.start();
  assert.ok(f.mounted(id));
  f.pick(id);
  f.commit();
  assert.equal(f.start(), before);
  f.expectLanded(id);
});

test('无效搜索结果保留搜索、跟随和滚动状态', () => {
  const f = fixture();
  const snapshot = () => [f.state.from, f.state.findOpen, f.state.foundId, f.follow.current,
    f.scrollRef.current, f.pendingFind.current, f.viewport.scrollTop, f.viewport.writes];
  const before = snapshot();
  f.pick('not-on-the-timeline');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(f.state.focused, []);
});

test('查找跳到另一行后，待恢复的阅读位置和旧锚点都不会把视口拉回', () => {
  const previous = { key: 'm:msg-235', delta: -28, from: 120 };
  const f = fixture(previous);
  assert.ok(f.mounted('msg-235'));
  assert.equal(f.pendingReading.current.position, previous);
  assert.equal(f.anchor.current.key, previous.key);

  const id = 'msg-42';
  f.pick(id);
  assert.equal(f.pendingReading.current, null);
  assert.equal(f.anchor.current, null);
  f.commit();
  f.expectLanded(id);
  assert.equal(f.anchor.current.key, 'm:' + id);

  const before = f.anchor.current.geo;
  f.insertBefore(id); // A new stream/history row changes the virtual offsets after the jump.
  f.commit();
  f.expectLanded(id);
  assert.equal(f.anchor.current.key, 'm:' + id);
  assert.ok(f.anchor.current.geo > before, 'the new anchor handled the geometry change');
});

test('长代码块中找到的词同时进入代码区和对话视口，并且只清除本面板的标记', () => {
  const { reveal, marks } = findPainter();
  const viewport = { scrollTop: 0, clientHeight: 300, getBoundingClientRect: () => ({ top: 80 }) };
  const code = {
    scrollTop: 0, scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 360 - viewport.scrollTop, bottom: 500 - viewport.scrollTop, left: 0, right: 100 }),
  };
  function hit() {
    return {
      startContainer: { parentElement: { closest: tag => tag === 'pre' ? code : null } },
      getClientRects() {
        const top = 800 - viewport.scrollTop - code.scrollTop;
        const left = 320 - code.scrollLeft;
        return [{ top, bottom: top + 16, left, right: left + 40 }];
      },
    };
  }
  const first = hit(), second = hit();
  const message = range => ({ querySelector: () => ({ range }), getBoundingClientRect: () => ({ top: 100 }) });
  const clearFirst = reveal(viewport, message(first), 'needle', 1);
  const line = first.getClientRects()[0];
  assert.ok(line.top > 80 && line.bottom < 380);
  assert.ok(line.left >= 0 && line.right <= 100);
  const clearSecond = reveal(viewport, message(second), 'other', 1);
  assert.equal(marks.get('ensoul-find-match').size, 2);
  clearFirst();
  assert.ok(marks.get('ensoul-find-match').has(second));
  clearSecond();
  assert.equal(marks.size, 0);
});

test('在对话里选词后打开查找会带入选词，关闭后回到原来的输入位置', () => {
  class Element {
    isConnected = true;
    focus() { document.activeElement = this; }
  }
  const editor = Object.assign(new Element(), { value: '给接口补注释', selectionStart: 1, selectionEnd: 3 });
  const field = Object.assign(new Element(), { selected: false, select() { this.selected = true; } });
  const document = { activeElement: editor };
  const context = {
    document, HTMLElement: Element, input: { current: editor }, log: { current: { contains: () => false } },
    window: { getSelection: () => null }, findOrigin: { current: null }, findQuery: { current: '上次的词' },
    sess: { root: { current: { querySelector: () => context.open ? field : null } } },
    setOpen() {}, setSelectionPos() {}, setFindOpen(open) { context.open = open; }, open: false,
  };
  const functions = ['openFind', 'closeFind'].map(name =>
    find(dock, node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(ast));
  const entry = vm.runInNewContext(transpile('(() => {' + functions.join('\n') + ';return {openFind,closeFind};})()'), context);
  entry.openFind();
  assert.equal(context.findQuery.current, '接口');
  assert.equal(context.open, true);
  entry.openFind();
  assert.equal(document.activeElement, field);
  assert.equal(field.selected, true);
  entry.closeFind();
  assert.equal(document.activeElement, editor);
  assert.equal(context.open, false);
  editor.selectionEnd = editor.selectionStart;
  entry.openFind();
  assert.equal(context.findQuery.current, '接口');
});
