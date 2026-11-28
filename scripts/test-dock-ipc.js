const test = require('node:test');
const assert = require('node:assert/strict');
const { registerDockIpc } = require('../dist/main/dock-ipc');
const { rpcPick, wrapIpcMain } = require('../dist/main/rpc');

const main = { webContentsId: 1, isDestroyed: () => false };
const floating = { webContentsId: 2, isDestroyed: () => false };
const root = { type: 'tabs', id: 'target-tabs', panels: ['p1', 'p2'], active: 'p1' };
const position = { x: 400, y: 600 };
const size = { width: 540, height: 540 };
const rect = { x: 0, y: 0, width: 100, height: 50 };

function fixture({ result, shown = true, opened = true, live = true } = {}) {
  const handles = new Map();
  const listeners = new Map();
  const calls = [];
  const record = (name, value) => (...args) => { calls.push([name, ...args]); return value; };
  const ipc = wrapIpcMain({
    handle(channel, fn) { handles.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, fn); },
  });
  const panels = { p1: { id: 'p1' }, p2: { id: 'p2' } };
  const state = { panels, layout: root, floating: [{ id: 'float', root, parent: 'host-panel' }] };
  const pending = { id: 'new', root, rect };
  const detach = name => (...args) => {
    const open = args.at(-1);
    calls.push([name, ...(typeof open === 'function' ? args.slice(0, -1) : args)]);
    if (typeof open === 'function' && !open(pending)) return null;
    state.floating.push(pending);
    return pending;
  };
  const store = {
    state,
    panel: (id) => state.panels[id],
    dock: record('dock'), dockTab: record('dockTab'),
    detachPanel: detach('detachPanel'), detachTabGroup: detach('detachTabGroup'),
    rollbackTear: record('rollbackTear', true),
    attachWindow: record('attachWindow'), setRatio: record('setRatio'),
    sketchLayout: record('sketchLayout', root), applySketch: record('applySketch', true),
    closeTabGroup: record('closeTabGroup'),
    stowPanels: record('stowPanels'), setWindowParent: record('setWindowParent'),
    mergeWindowInto: record('mergeWindowInto'), floatWindowInto: record('floatWindowInto'),
    dockWindowBeside: record('dockWindowBeside'), dockWindowAtSide: record('dockWindowAtSide'),
    reapEmptyWindows: record('reapEmptyWindows'),
  };
  const windows = {
    windowIdOf: (id) => ({ 2: 'float', 3: 'new' })[id] || null,
    isMain: (id) => id === 1,
    cursorPoint: () => position,
    windowAt: () => ({ kind: 'main' }),
    cursorInside: () => false,
    floatSize: () => size, tearSize: () => size,
    probeAt: record('probeAt', Promise.resolve(result)), answerProbe: record('answerProbe'),
    beginGrab: record('beginGrab'), moveGrab: record('moveGrab'), endGrab: record('endGrab'),
    markLive: record('markLive'), openFloating: record('openFloating', opened),
    abandonLive: record('abandonLive'), closeFloating: record('closeFloating'), revealFloating: record('revealFloating'),
    beginLive: record('beginLive'), moveLive: record('moveLive'), tickLive: record('tickLive'),
    setAnchor: record('setAnchor'), endLive: record('endLive'),
    isLive: () => live, isShown: () => shown, sendAll: record('sendAll'),
    beginResize: record('beginResize'), resizeMove: record('resizeMove'), endResize: record('endResize'),
    toggleMaximize: record('toggleMaximize'),
  };
  registerDockIpc(ipc, {
    store, windows, host: { windowFromEvent: (source) => source, broadcast: record('broadcast') },
    getZoom: () => 1.5, refresh: record('refresh'),
  });
  return { handles, listeners, calls, windows, pending };
}

test('拖拽请求登记进 RPC，鼠标信号经同一包装器透传', async () => {
  const hit = { tabId: 'target-tabs', mode: 'tabs', index: 1, rect };
  const { handles, listeners, calls } = fixture({ result: { target: 'main', hit } });
  const result = await handles.get('win:probeCursor')(main, true);
  assert.deepEqual(result, { target: 'main', hit, own: true });
  assert.equal(rpcPick('win:probeCursor'), handles.get('win:probeCursor'));
  assert.equal(rpcPick('drop:probe:reply'), undefined);
  listeners.get('drop:probe:reply')(floating, 19, hit);
  assert.deepEqual(calls, [['probeAt', position, undefined, true], ['answerProbe', 19, hit]]);
  assert.equal(await handles.get('dock:drop')(main, 'unknown', {}, 1), false);
});

test('整个浮窗落到主窗口收纳区，先结束抓取再按顺序收好面板', async () => {
  const hit = { bar: true, barIndex: 2, rect };
  const { listeners, calls } = fixture({ result: { target: 'main', hit } });
  listeners.get('float:dragBegin')(floating);
  listeners.get('float:dragMove')(floating);
  await listeners.get('float:dragEnd')(floating);
  assert.deepEqual(calls, [
    ['beginGrab', 'float'], ['moveGrab', 'float'], ['probeAt', position, 'float', false, true],
    ['endGrab', 'float'], ['stowPanels', ['p1', 'p2'], 2], ['reapEmptyWindows'], ['refresh'],
  ]);
});

test('旧窗口边缘落点仍可从 IPC 把浮窗并到主布局边上', async () => {
  const { listeners, calls } = fixture({ result: { target: 'main', hit: { side: 'right' } } });
  await listeners.get('float:dragEnd')(floating);
  assert.deepEqual(calls[2], ['dockWindowAtSide', 'float', { where: 'main' }, 'right']);
});

test('标签撕下使用缩放锚点，松手即取消回并定时并按落点合并', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const hit = { tabId: 'target-tabs', mode: 'tabs', index: 1, rect };
  const { handles, listeners, calls, pending } = fixture({ result: { target: 'float', hit }, shown: false });
  assert.equal(handles.get('panel:tear')(main, 'p1', { width: 360, height: 360, dx: 80, dy: 12 }), true);
  assert.deepEqual(calls.slice(0, 5), [
    ['detachPanel', 'p1', { x: 280, y: 582 }, size, true], ['markLive', 'new'],
    ['openFloating', 'new', pending], ['refresh'], ['beginLive', 'main', 'new', { dx: 80, dy: 12 }],
  ]);
  await listeners.get('win:tearEnd')(main);
  context.mock.timers.tick(2000);
  assert.deepEqual(calls.slice(5), [
    ['endLive', 'main'], ['probeAt', position, 'new', false, true], ['mergeWindowInto', 'new', 'float', 'target-tabs', 1],
    ['reapEmptyWindows'], ['refresh'],
  ]);
});

test('浮窗未上屏时退回原布局，过期松手只广播状态清理', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { handles, listeners, calls } = fixture({ shown: false });
  assert.equal(handles.get('tabs:tear')(floating, 'source-tabs'), true);
  context.mock.timers.tick(1600);
  assert.deepEqual(calls.slice(-5), [
    ['rollbackTear', 'new', root, 'float', root, root, new Map()],
    ['abandonLive', 'new', true], ['closeFloating', 'new'], ['reapEmptyWindows', 'float'], ['refresh'],
  ]);
  await listeners.get('win:tearEnd')(floating);
  assert.deepEqual(calls.slice(-2), [['endLive', 'float'], ['sendAll', 'drag:end']]);
});

test('取消整窗拖动只清理抓取，不探测落点', async () => {
  const { listeners, calls } = fixture({ result: { target: 'main', hit: { bar: true, barIndex: 0, rect } } });
  listeners.get('float:dragBegin')(floating);
  await listeners.get('float:dragEnd')(floating, true);
  assert.deepEqual(calls, [['beginGrab', 'float'], ['endGrab', 'float']]);
});

test('旧的整窗落点晚到时不会改动已经开始下一轮拖动的窗口', async () => {
  let answer;
  const pending = new Promise(resolve => { answer = resolve; });
  const { listeners, calls } = fixture({ result: pending });
  const start = listeners.get('float:dragBegin');
  start(floating);
  const first = listeners.get('float:dragEnd')(floating);
  start(floating);
  answer({ target: 'main', hit: { bar: true, barIndex: 0, rect } });
  await first;
  assert.deepEqual(calls.map(call => call[0]), ['beginGrab', 'probeAt', 'endGrab', 'beginGrab']);
});

test('撕出后取消保留已开的窗口，不把它并到光标底下', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const hit = { tabId: 'target-tabs', mode: 'tabs', index: 1, rect };
  const { handles, listeners, calls } = fixture({ result: { target: 'float', hit } });
  assert.equal(handles.get('panel:tear')(main, 'p1'), true);
  await listeners.get('win:tearEnd')(main, true);
  context.mock.timers.tick(2000);
  assert.deepEqual(calls.slice(5), [['endLive', 'main'], ['reapEmptyWindows'], ['refresh']]);
});

test('早先撕窗的探测返回时不能收走正在搬动的独立浮窗', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let answer;
  const pending = new Promise(resolve => { answer = resolve; });
  const { handles, listeners, calls } = fixture({ result: pending });
  assert.equal(handles.get('panel:tear')(main, 'p1'), true);
  const release = listeners.get('win:tearEnd')(main);
  listeners.get('float:dragBegin')({ ...floating, webContentsId: 3 });
  answer({ target: 'float', hit: { tabId: 'target-tabs', mode: 'tabs', index: 1, rect } });
  await release;
  assert.deepEqual(calls.slice(5), [
    ['endLive', 'main'], ['probeAt', position, 'new', false, true], ['beginGrab', 'new'],
  ]);
});

test('布局端点转发原有调用并登记到 RPC 表', () => {
  const { handles, calls } = fixture();
  assert.equal(handles.get('layout:sketch')(main), root);
  assert.equal(handles.get('layout:apply')(main, root), true);
  assert.equal(handles.get('tabs:close')(floating, 'target-tabs', 'float'), true);
  assert.deepEqual(calls, [
    ['sketchLayout'], ['applySketch', root, undefined], ['refresh'],
    ['closeTabGroup', 'target-tabs', 'float'], ['refresh'],
  ]);
  assert.equal(rpcPick('layout:apply'), handles.get('layout:apply'));
});

test('原生窗口走系统最大化，浮窗则交给工作区窗口控制器', () => {
  const { handles, calls } = fixture();
  const win = {
    ...main, raw: { id: 1 }, isResizable: () => true, isMaximized: () => false,
    maximize: () => calls.push(['maximize']), unmaximize: () => calls.push(['unmaximize']),
  };
  const control = handles.get('win:control');
  assert.equal(control(null, 'maximize'), false);
  assert.equal(control(win, 'maximize'), true);
  assert.equal(control({ ...win, isMaximized: () => true }, 'maximize'), true);
  assert.equal(control({ ...win, isResizable: () => false }, 'maximize'), true);
  assert.deepEqual(calls, [['maximize'], ['unmaximize'], ['toggleMaximize', win.raw]]);
});
