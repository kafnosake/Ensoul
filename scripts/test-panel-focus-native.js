const test = require('node:test');
const assert = require('node:assert/strict');
const { bootTestHost } = require('./headless-test-host.cjs');

test('panel navigation activates the panel and focuses its actual native host', async (t) => {
  const { store, handlers, invoke } = await bootTestHost(t);
  const { windows } = require('../dist/main/windows');
  const { findPanel } = require('../dist/main/workspace');
  const calls = [];
  const native = (name, { visible = true, minimized = false } = {}) => ({
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    restore() { calls.push(['restore', name]); minimized = false; visible = true; },
    show() { calls.push(['show', name]); visible = true; },
    showInactive() { calls.push(['show-inactive', name]); visible = true; },
    focus() { calls.push(['focus', name]); },
    setParentWindow() {},
    setSkipTaskbar() {},
  });

  windows.main = native('main');
  t.mock.method(windows, 'createMainWindow', () => {
    calls.push(['open', 'main']);
    return (windows.main = native('main'));
  });
  t.mock.method(windows, 'openFloating', (id) => {
    calls.push(['open', id]);
    const win = native(id);
    windows.floating.set(id, win);
    return win;
  });
  t.mock.method(windows, 'openWidget', (id) => {
    calls.push(['open-widget', id]);
    const win = native(id);
    windows.widgets.set(id, win);
    return win;
  });
  const trace = (id, expected) => {
    assert.equal(windows.focusPanel(id), true);
    assert.deepEqual(calls.splice(0), expected);
  };

  const primary = store.createPanel({ kind: 'chat' });
  const seed = store.createPanel({ kind: 'chat' });
  const floating = store.detachPanel(seed.id);
  const target = store.createPanel({ kind: 'chat' },
    { where: 'floating', windowId: floating.id, tabId: floating.root.id, mode: 'center' });
  store.activate(seed.id);
  windows.floating.set(floating.id, native(floating.id, { visible: false, minimized: true }));
  trace(target.id, [['restore', floating.id], ['focus', floating.id]]);
  assert.equal(findPanel(store.state, target.id).tab.active, target.id);

  const memo = store.createPanel({ kind: 'chat' });
  store.floatPanel(memo.id, floating.id, floating.root.id, { rx: 0, ry: 0, width: 240, height: 160 });
  windows.floating.set(floating.id, native(floating.id, { visible: false }));
  trace(memo.id, [['show', floating.id], ['focus', floating.id]]);
  assert.equal(store.panel(memo.id).float.host, floating.id);

  windows.main = native('main', { visible: false, minimized: true });
  store.setWindowParent(floating.id, 'main');
  windows.floating.set(floating.id, native(floating.id, { visible: false }));
  trace(target.id, [['restore', 'main'], ['show', floating.id], ['focus', floating.id]]);

  windows.main = null;
  windows.floating.delete(floating.id);
  trace(target.id, [['open', floating.id]]);
  assert.equal(windows.main, null, 'opening the actual floating host need not open a main window');

  const desktop = store.createPanel({ kind: 'chat' });
  store.floatWidget(desktop.id, { x: 0, y: 0, width: 200, height: 150 });
  trace(desktop.id, [['open-widget', desktop.id]]);
  trace(desktop.id, [['focus', desktop.id]]);
  assert.equal(windows.main, null);

  trace(primary.id, [['open', 'main']]);
  const hidden = store.createPanel({ kind: 'chat', hidden: true });
  trace(hidden.id, [['focus', 'main']]);
  assert.equal(findPanel(store.state, hidden.id).tab.active, hidden.id);
  assert.notEqual(store.panel(hidden.id).hidden, true);

  assert.equal(windows.focusPanel('missing-panel'), false);
  assert.deepEqual(calls, []);

  // 主窗内点击消息提及，会送到目标原来的宿主；同条 IPC 不发布到 Web/RPC。
  const { setHost } = require('../dist/main/host');
  const { rpcPick } = require('../dist/main/rpc');
  t.mock.method(windows, 'broadcast', () => {});
  setHost({ windowFromEvent: event => event?.sender?.id === 11 ? { isDestroyed: () => false } : null });
  const follow = (id, sender = 11) => handlers.get('panel:focus')({ sender: { id: sender } }, id);
  assert.equal(typeof handlers.get('panel:focus'), 'function');
  assert.equal(rpcPick('panel:focus'), undefined);
  assert.equal(follow(target.id), true);
  assert.deepEqual(calls.splice(0), [['focus', floating.id]]);
  store.patchPanel(target.id, { hidden: true });
  assert.equal(follow(target.id), true);
  assert.deepEqual(calls.splice(0), [['focus', floating.id]]);
  assert.equal(store.panel(target.id).hidden, undefined);

  store.patchPanel(target.id, { draft: '引用中的旧草稿' });
  assert.equal(invoke('panel:close', target.id).closed, true);
  assert.equal(follow(target.id, 99), false);
  assert.equal(store.panel(target.id), undefined);
  assert.equal(follow(target.id), true);
  assert.equal(store.panel(target.id).draft, '引用中的旧草稿');
  assert.equal(findPanel(store.state, target.id).tab.active, target.id);
  assert.deepEqual(calls.splice(0), [['focus', floating.id]]);
  assert.equal(follow('permanently-gone'), false);
  assert.deepEqual(calls, []);

});
