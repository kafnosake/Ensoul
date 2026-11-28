const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const filename = path.join(root, 'src/renderer/panel/ChatDock.tsx');
const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
const compile = text => ts.transpileModule(text, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function find(predicate) {
  function visit(node) {
    return predicate(node) ? node : ts.forEachChild(node, visit);
  }
  const found = visit(source);
  assert.ok(found, 'find the actual ChatDock scroll code');
  return found.getText(source);
}
function effect(name, marker) {
  return find(node => ts.isCallExpression(node) && node.expression.getText(source) === name
    && node.arguments[0]?.getText(source).includes(marker));
}

test('用正在读历史的位置重挂尾块观察时，仍停在历史；贴底的会话会跟上新内容', () => {
  const source = effect('useEffect', 'mo.observe(el, { childList: true })');
  for (const following of [false, true]) {
    let jumps = 0;
    const el = { lastElementChild: {}, scrollTop: following ? 800 : 224, scrollHeight: 1500, clientHeight: 300 };
    const resize = [];
    const frames = [];
    const scope = {
      open: true, follow: { current: following }, log: { current: el },
      pinBottom() { jumps++; el.scrollTop = el.scrollHeight - el.clientHeight; },
      stick() { if (scope.follow.current) el.scrollTop = el.scrollHeight - el.clientHeight; },
      useEffect(run) { run(); },
      ResizeObserver: class { constructor(fn) { resize.push(fn); } observe() {} unobserve() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      requestAnimationFrame(fn) { frames.push(fn); return frames.length; },
      cancelAnimationFrame() {},
    };
    vm.runInNewContext(compile(source), scope);
    assert.equal(jumps, following ? 1 : 0);
    el.scrollHeight = 1900;
    resize.forEach(fn => fn());
    frames.forEach(fn => fn());
    assert.equal(el.scrollTop, following ? 1600 : 224);
  }
});

function variable(name) {
  return find(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(declaration => declaration.name.getText(source) === name));
}

function positions() {
  const filename = path.join(root, 'src/renderer/panel/chat/read-position.ts');
  const exports = {};
  vm.runInNewContext(compile(fs.readFileSync(filename, 'utf8')), { exports });
  return exports;
}

function identity(workspace, id, createdAt = 1, hostKey = 'main') {
  return vm.runInNewContext(compile(variable('readingScope') + '\nreadingScope;'), { workspace, panel: { id, createdAt }, hostKey });
}

function saveReading(memory, scope, { anchor, following, from, privacy }) {
  let cleanup;
  vm.runInNewContext(compile(effect('useLayoutEffect', 'rememberChatPosition(readingScope, null)')), {
    readingScope: scope, panel: { privacy }, ...memory,
    follow: { current: following },
    anchor: { current: anchor },
    pendingReading: { current: null },
    startRef: { current: from },
    useLayoutEffect(run) { cleanup = run(); },
  });
  cleanup?.();
}

function restore(savedReading, { needBody = false, savedIndex, itemTop = 416 } = {}) {
  const el = { scrollTop: 0, clientHeight: 240, getBoundingClientRect: () => ({ top: 40 }) };
  const item = { getBoundingClientRect: () => ({ top: itemTop - el.scrollTop * 2, height: 240 }) };
  const scope = {
    savedReading, savedIndex, needBody, open: true, log: { current: el }, zoomScale: () => 2,
    mountedItems: () => savedIndex == null ? [] : [item],
    winRef: { current: { items: [{ id: 'old' }] } }, keyOf: it => 'm:' + it.id,
    hCache: { current: new Map() }, geo: { current: 0 }, winStart: savedIndex ?? 0, winEnd: savedIndex ?? 0,
    scrollDriven: { current: false }, pendingFind: { current: '' },
    pendingReading: { current: { position: savedReading } }, lastTop: { current: 0 },
    follow: { current: false }, anchor: { current: null }, scrollRef: { current: 0 },
    from: savedReading.from, start: savedReading.from, timeline: [], hVer: 0, viewH: 240, foundId: '', findOpen: false,
    useLayoutEffect(run) { run(); }, setViewH() {}, setHVer() {}, setFrom() {},
    pinBottom() {
      scope.follow.current = true;
      scope.pendingReading.current = null;
    },
  };
  vm.runInNewContext(compile(effect('useLayoutEffect', 'const userScroll = scrollDriven.current;')), scope);
  return scope;
}

test('切到另一会话再回来，按消息 ID 恢复旧页和当时的像素偏移', () => {
  const memory = positions();
  const A = identity('/project', 'A');
  const B = identity('/project', 'B');
  saveReading(memory, A, { anchor: { key: 'm:old', delta: -28 }, following: false, from: 40 });
  assert.equal(memory.readChatPosition(B), null);
  assert.equal(memory.readChatPosition(identity('/new-project', 'A')), null);
  assert.equal(memory.readChatPosition(identity('/project', 'A', 2)), null);
  assert.equal(memory.readChatPosition(identity('/project', 'A', 1, 'floating')), null);
  const reading = memory.readChatPosition(A);
  assert.equal(reading.from, 40);
  const index = 81; // More stream/history entries arrived underneath or before the anchor.
  const window = vm.runInNewContext(compile(variable('winStart0') + '\n' + variable('winEnd0') + '\n[winStart0, winEnd0];'), {
    savedIndex: index, start: 40, n: 250, OVERSCAN: 6, bootstrap: true, PAGE: 100,
  });
  assert.deepEqual(Array.from(window), [75, 87]);
  const landed = restore(reading, { savedIndex: index });
  assert.equal(landed.log.current.scrollTop, 216);
  assert.equal(landed.scrollRef.current, 216);
  assert.equal(landed.lastTop.current, 216);
  assert.equal(landed.pendingReading.current, null);
  assert.equal(landed.follow.current, false);
  assert.equal(landed.anchor.current.key, 'm:old');
  assert.equal(landed.anchor.current.delta, -28);

  saveReading(memory, A, { anchor: { key: 'm:old', delta: -28 }, following: true, from: 40 });
  assert.equal(memory.readChatPosition(A), null, '返回最新之后不再复用历史位置');
  saveReading(memory, A, { anchor: { key: 'm:old', delta: -28 }, following: false, from: 40 });
  saveReading(memory, A, { privacy: true });
  assert.equal(memory.readChatPosition(A), null);
});

test('先等历史正文补回，再尝试恢复；确认旧消息已删才回到最新', () => {
  const position = { key: 'm:old', delta: -28, from: 40 };
  const waiting = restore(position, { needBody: true });
  assert.equal(waiting.follow.current, false);
  assert.equal(waiting.pendingReading.current.position, position);
  const missing = restore(position);
  assert.equal(missing.follow.current, true);
  assert.equal(missing.pendingReading.current, null);
});

test('恢复后浏览器同位滚动事件不抢回跟随，用户向下走到尾部才重新跟随', () => {
  const attribute = find(node => ts.isJsxAttribute(node) && node.name.getText(source) === 'onScroll'
    && node.initializer?.getText(source).includes('const prev = Math.min(lastTop.current, bottom)'));
  const handler = attribute.slice('onScroll={'.length, -1);
  const follow = { current: false };
  const el = { scrollTop: 960, scrollHeight: 1300, clientHeight: 300 };
  const onScroll = vm.runInNewContext(compile(handler), {
    FOLLOW_SLACK: 80, follow, lastTop: { current: 960 }, anchor: { current: { key: 'm:old' } },
    pendingReading: { current: null }, scrollRef: { current: 960 }, tickRef: { current: 0 },
    setAway() {}, clearNewBelow() {}, setFrom() {}, captureAnchor() {},
    requestAnimationFrame() { return 1; },
  });
  onScroll({ currentTarget: el });
  assert.equal(follow.current, false);
  el.scrollTop = 1000;
  onScroll({ currentTarget: el });
  assert.equal(follow.current, true);
});

function dockToggle({ privacy = false, pending = null, following = false, full = false } = {}) {
  const click = find(node => ts.isJsxAttribute(node) && node.name.getText(source) === 'onClick'
    && node.parent.properties.some(prop => ts.isJsxAttribute(prop)
      && prop.name.getText(source) === 'className' && prop.initializer?.getText(source) === '"dock-head"'));
  const scope = {
    open: true, full, panel: { privacy },
    readingScope: identity('/project', 'A'),
    log: { current: {} },
    start: 40,
    anchor: { current: null },
    pendingReading: { current: pending },
    follow: { current: following },
    keepAt: { current: 0 },
    newBelow: true,
    pins: 0,
    captures: 0,
    pinBottom() {
      scope.pins++;
      scope.follow.current = true;
      scope.pendingReading.current = null;
      scope.newBelow = false;
    },
    captureAnchor() {
      scope.captures++;
      scope.anchor.current = { key: 'm:old', delta: -28, geo: 3 };
    },
    setOpen(next) { scope.open = typeof next === 'function' ? next(scope.open) : next; },
  };
  const toggle = vm.runInNewContext(compile(click.slice('onClick={'.length, -1)), scope);
  return {
    toggle, scope,
    reading() {
      return vm.runInNewContext(compile(variable('savedReading') + '\nsavedReading;'), scope);
    },
  };
}

test('收起再展开对话时，复原旧消息视口偏移并保留尾部新内容提示', () => {
  for (const privacy of [false, true]) {
    const { toggle, scope, reading } = dockToggle({ privacy });
    toggle();
    assert.equal(scope.open, false);
    assert.equal(scope.pins, 0, '收起消息区不等于跳到最新');
    assert.equal(scope.follow.current, false);
    assert.equal(scope.newBelow, true);
    assert.equal(scope.captures, 1);

    toggle();
    assert.equal(scope.open, true);
    const saved = reading();
    assert.ok(saved, '恢复只使用这个现存会话持有的内存位置');
    assert.equal(saved.key, 'm:old');
    assert.equal(saved.from, 40);
    const landed = restore(saved, { savedIndex: 81 });
    assert.equal(landed.log.current.scrollTop, 216);
    assert.equal(landed.follow.current, false);
    assert.equal(landed.pendingReading.current, null);
  }
});

test('收起时已等待正文的锚点不会被临时内容覆盖，贴在尾部时仍跟随最新', () => {
  const position = { key: 'm:already-bookmarked', delta: 8, from: 25 };
  const pending = { scope: identity('/project', 'A'), position };
  const delayed = dockToggle({ pending });
  delayed.toggle();
  delayed.toggle();
  assert.equal(delayed.scope.captures, 0);
  assert.equal(delayed.reading(), position);

  const tail = dockToggle({ following: true });
  tail.toggle();
  tail.toggle();
  assert.equal(tail.scope.follow.current, true);
  assert.equal(tail.scope.pendingReading.current, null);
  assert.equal(tail.scope.captures, 0);
});
