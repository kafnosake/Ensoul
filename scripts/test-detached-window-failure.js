const test = require('node:test');
const assert = require('node:assert/strict');
const { bootTestHost } = require('./headless-test-host.cjs');

test('创建和撕下浮窗失败时只处置本次操作', async (t) => {
  const { store, handlers } = await bootTestHost(t);
  const { windows } = require('../dist/main/windows');
  const { setHost } = require('../dist/main/host');
  const { findPanel, firstTabGroup } = require('../dist/main/workspace');
  const from = (channel, owner, ...args) => handlers.get(channel)({ sender: { id: owner } }, ...args);
  const main = 101;
  const floating = 102;
  let sourceWindow;
  let provisional;
  let outcome = 'missing';
  const revealed = [];
  t.mock.method(windows, 'isMain', id => id === main);
  t.mock.method(windows, 'windowIdOf', id => id === floating ? sourceWindow : null);
  t.mock.method(windows, 'cursorPoint', () => ({ x: 400, y: 400 }));
  t.mock.method(windows, 'tearSize', () => ({ width: 400, height: 400 }));
  t.mock.method(windows, 'beginLive', () => {});
  t.mock.method(windows, 'broadcast', () => {});
  t.mock.method(windows, 'openFloating', id => {
    provisional = id;
    if (outcome === 'throw') throw new Error('native window factory failed');
    return outcome === 'hidden' ? {} : null;
  });
  if (typeof windows.revealFloating === 'function') {
    t.mock.method(windows, 'revealFloating', id => revealed.push(id));
  }
  setHost({
    windowFromEvent: event => event?.sender && ({ webContentsId: event.sender.id, isDestroyed: () => false }),
    broadcast() {},
  });

  const first = firstTabGroup(store.state.layout).id;
  const addPanel = title => store.createPanel({ kind: 'chat', title });
  const placement = panelId => {
    const at = findPanel(store.state, panelId);
    return at && { host: at.where, window: at.windowId, tab: at.tab.id, active: at.tab.active, order: [...at.tab.panels] };
  };
  const inSplit = (title, keepSibling = true) => {
    const p = addPanel(title);
    assert.equal(store.dock(p.id, { where: 'main', tabId: first, mode: 'right' }), true);
    if (keepSibling) {
      const other = addPanel(title + '-right');
      assert.equal(store.dock(other.id, { where: 'main', tabId: placement(p.id).tab, mode: 'center' }), true);
    }
    store.activate(p.id);
    return p;
  };
  const inFloat = (title, keepSibling = true) => {
    const p = addPanel(title);
    const win = store.detachPanel(p.id);
    sourceWindow = win.id;
    if (keepSibling) {
      const other = addPanel(title + '-right');
      assert.equal(store.dock(other.id, { where: 'floating', windowId: win.id, tabId: win.root.id, mode: 'center' }), true);
    }
    return p;
  };
  const checkFailure = (panel, operation) => {
    const before = placement(panel.id);
    const windowsBefore = store.state.floating.map(window => window.id);
    assert.equal(operation(), false);
    assert.deepEqual(placement(panel.id), before);
    assert.deepEqual(store.state.floating.map(window => window.id), windowsBefore);
    assert.equal(windows.isLive(provisional), false);
  };

  await t.test('系统拒绝创建时保留非首组、原浮窗、标签顺序与选中', () => {
    const inMain = inSplit('non-first');
    checkFailure(inMain, () => from('panel:openFloat', main, inMain.id));
    const onlyInFloat = inFloat('one-tab-float', false);
    checkFailure(onlyInFloat, () => from('panel:openFloat', floating, onlyInFloat.id));
    const side = inFloat('two-tab-float');
    checkFailure(side, () => from('panel:tear', floating, side.id));
    const group = inSplit('group');
    checkFailure(group, () => from('tabs:tear', main, placement(group.id).tab));
  });

  await t.test('构造抛错不留下无窗布局或拖拽标记', () => {
    outcome = 'throw';
    const group = inSplit('throw-main', false);
    checkFailure(group, () => from('panel:openFloat', main, group.id));
    const side = inFloat('throw-float', false);
    checkFailure(side, () => from('panel:tear', floating, side.id));
  });

  await t.test('未显示又无后续改动时恢复整组、所选标签和跟随的便签到原位', (timerTest) => {
    outcome = 'hidden';
    const group = inSplit('hidden-group');
    const anchor = placement(group.id).tab;
    const note = addPanel('carried-note');
    store.floatPanel(note.id, 'main', anchor, { rx: 0.25, ry: 0.5, width: 280, height: 200 });
    store.activate(group.id);
    const before = placement(group.id);
    const original = { ...store.panel(note.id).float };
    timerTest.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(from('tabs:tear', main, before.tab), true);
    assert.notDeepEqual(placement(group.id), before);
    const windowId = provisional;
    assert.deepEqual(store.panel(note.id).float, { ...original, host: windowId });
    // 同一个任务再次被选中，没有移动面板或切到其他标签。
    assert.equal(from('panel:activate', main, group.id), true);
    timerTest.mock.timers.tick(1600);
    assert.deepEqual(placement(group.id), before);
    assert.deepEqual(store.panel(note.id).float, original);
    assert.equal(placement(note.id), null);
    assert.equal(store.state.floating.some(window => window.id === windowId), false);
    assert.equal(windows.isLive(windowId), false);
  });

  await t.test('超时不收走已经搬出或后来搬入的面板', (timerTest) => {
    outcome = 'hidden';
    const moved = inSplit('move-out');
    const destination = inSplit('destination');
    const target = placement(destination.id).tab;
    timerTest.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(from('panel:tear', main, moved.id), true);
    const movedWindow = provisional;
    from('dock:drop', main, moved.id, { where: 'main', tabId: target, mode: 'center' }, 0);
    const placed = placement(moved.id);
    timerTest.mock.timers.tick(1600);
    assert.deepEqual(placement(moved.id), placed);
    assert.equal(windows.isLive(movedWindow), false);

    const torn = inSplit('one-torn');
    const later = inSplit('later-arrival');
    assert.equal(from('panel:tear', main, torn.id), true);
    const newWindow = provisional;
    from('dock:drop', main, later.id, { where: 'floating', windowId: newWindow, tabId: placement(torn.id).tab, mode: 'center' });
    const laterPlacement = placement(later.id);
    timerTest.mock.timers.tick(1600);
    assert.deepEqual(placement(later.id), laterPlacement);
    assert.equal(windows.isLive(newWindow), false);
    assert.deepEqual(revealed, [newWindow]);
  });

  await t.test('超时保留后来添加的便签，或位置在撕下后被调整的原便签', (timerTest) => {
    outcome = 'hidden';
    timerTest.mock.timers.enable({ apis: ['setTimeout'] });
    const box = { rx: 0.25, ry: 0.5, width: 280, height: 200 };
    for (const kind of ['new-note', 'moved-note']) {
      const group = inSplit(kind + '-group');
      const anchor = placement(group.id).tab;
      const note = addPanel(kind);
      store.floatPanel(note.id, 'main', kind === 'new-note' ? first : anchor, box);
      assert.equal(from('tabs:tear', main, anchor), true);
      const destination = provisional;
      const patch = kind === 'new-note' ? { host: destination, anchor } : { rx: 0.65 };
      store.moveFloat(note.id, patch);
      const later = { ...store.panel(note.id).float };
      assert.equal(later.host, destination);

      timerTest.mock.timers.tick(1600);
      assert.equal(placement(group.id).window, destination);
      assert.deepEqual(store.panel(note.id).float, later);
      assert.equal(windows.isLive(destination), false);
      assert.equal(revealed.at(-1), destination);
    }
  });

  await t.test('超时保留后来附属到临时窗的窗口', (timerTest) => {
    outcome = 'hidden';
    const torn = inFloat('float-source-with-companion');
    const source = placement(torn.id).window;
    const child = inFloat('later-companion');
    const childId = placement(child.id).window;
    sourceWindow = source;
    timerTest.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(from('panel:tear', floating, torn.id), true);
    const destination = provisional;
    store.setWindowParent(childId, destination);
    timerTest.mock.timers.tick(1600);
    assert.equal(placement(torn.id).window, destination);
    assert.equal(store.state.floating.find(window => window.id === childId).parent, destination);
    assert.equal(windows.isLive(destination), false);
    assert.equal(revealed.at(-1), destination);
  });
});
