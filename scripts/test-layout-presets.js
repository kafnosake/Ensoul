const test = require('node:test');
const assert = require('node:assert/strict');
const { bootTestHost } = require('./headless-test-host.cjs');

test('顶栏布局切片恢复主窗、浮窗和挂件', async (t) => {
  const { store, invoke } = await bootTestHost(t);
  const { findPanel, firstTabGroup, tabGroupsOf } = require('../dist/main/workspace');
  const create = (title, target) => {
    const { id } = invoke('panel:create', { kind: 'chat', title }, target);
    invoke('panel:patch', id, { draft: title });
    return id;
  };
  const close = (id) => assert.equal(invoke('panel:close', id).closed, true);
  // LayoutBar 以同样的 sketch、浮窗和挂件构建切片，点击时把三项一起交回 layout:apply。
  const capture = () => {
    const sketch = invoke('layout:sketch');
    const { floating, widgets } = invoke('ws:state');
    return JSON.parse(JSON.stringify({ sketch, floating, widgets }));
  };
  const apply = ({ sketch, floating, widgets }) =>
    assert.equal(invoke('layout:apply', sketch, { floating, widgets }), true);
  const placements = (id) => [
    ...tabGroupsOf(store.state.layout),
    ...store.state.floating.flatMap((w) => tabGroupsOf(w.root)),
  ].flatMap((tab) => tab.panels.filter((panelId) => panelId === id));

  await t.test('预设里的已归档浮窗标签只复活到该浮窗', () => {
    const id = create('从预设接回');
    const win = store.detachPanel(id);
    const preset = capture();
    assert.equal(invoke('window:attach', win.id), true);
    close(id);
    assert.equal(store.panel(id), undefined);

    apply(preset);
    assert.equal(store.panel(id).draft, '从预设接回');
    assert.equal(findPanel(store.state, id).windowId, win.id);
    assert.deepEqual(placements(id), [id]);
    apply(preset);
    assert.deepEqual(placements(id), [id]);
  });

  await t.test('恢复旧预设时独立窗内重复标签只保留第一次', () => {
    const first = create('浮窗里重复的标签');
    const win = store.detachPanel(first);
    const target = { where: 'floating', windowId: win.id, tabId: win.root.id, mode: 'center' };
    const middle = create('普通选中标签', target);
    const last = create('最后的普通标签', target);
    const preset = capture();
    const saved = preset.floating.find(item => item.id === win.id);
    saved.root.panels = [first, middle, first, last];
    saved.root.active = middle;

    apply(preset);
    const { tab } = findPanel(store.state, first);
    assert.deepEqual(tab.panels, [first, middle, last]);
    assert.equal(tab.active, middle);
  });

  await t.test('已彻底遗忘的标签不留下空白浮窗，存活标签重新成为选中项', () => {
    const survivor = create('存活浮窗');
    const retained = store.detachPanel(survivor);
    const removedSibling = create('不再存在的邻居',
      { where: 'floating', windowId: retained.id, tabId: retained.root.id, mode: 'center' });
    const removedWindow = create('整窗被永久遗忘');
    const empty = store.detachPanel(removedWindow);
    const preset = capture();
    assert.equal(preset.floating.find((w) => w.id === retained.id).root.active, removedSibling);
    for (const id of [removedSibling, removedWindow]) {
      close(id);
      assert.equal(invoke('closed:forget', id).report.failed.length, 0);
    }

    apply(preset);
    assert.ok(!store.state.floating.some((w) => w.id === empty.id));
    const home = store.state.floating.find((w) => w.id === retained.id);
    assert.deepEqual(home.root.panels, [survivor]);
    assert.equal(home.root.active, survivor);
    for (const id of [removedSibling, removedWindow]) assert.deepEqual(placements(id), []);
  });

  await t.test('切到没有某浮窗的新版预设时面板退后台，切回时按 ID 恢复', () => {
    const without = capture();
    const id = create('只属于另一片的浮窗');
    const win = store.detachPanel(id);
    const withFloating = capture();
    apply(without);
    assert.ok(!store.state.floating.some((w) => w.id === win.id));
    assert.equal(store.panel(id).hidden, true);
    assert.deepEqual(placements(id), []);
    assert.equal(store.panel(id).draft, '只属于另一片的浮窗');

    apply(withFloating);
    assert.equal(findPanel(store.state, id).windowId, win.id);
    assert.equal(store.panel(id).hidden, undefined);
    assert.deepEqual(placements(id), [id]);

    // 旧版切片只存主窗口布局，应用时按原契约保留未提及的浮窗。
    assert.equal(invoke('layout:apply', without.sketch), true);
    assert.equal(findPanel(store.state, id).windowId, win.id);
  });

  await t.test('从预设接回已关闭挂件，只恢复挂件，不在主窗放第二份', () => {
    const id = create('可恢复挂件');
    const box = { x: 30, y: 40, width: 240, height: 160 };
    store.floatWidget(id, box);
    const withWidget = capture();
    assert.ok(withWidget.widgets.some((widget) => widget.panelId === id));
    close(id);
    apply(withWidget);
    const panel = store.panel(id);
    assert.ok(panel.widget);
    assert.equal(panel.draft, '可恢复挂件');
    assert.deepEqual(placements(id), []);
    assert.equal(firstTabGroup(store.state.layout).panels.includes(id), false);
  });

  await t.test('旧预设省略挂件列表时保留独立桌面挂件', () => {
    const preset = capture();
    const id = create('旧预设保留的挂件');
    store.floatWidget(id, { x: 84, y: 112, width: 260, height: 180, onTop: false });
    const widget = invoke('ws:state').widgets.find((item) => item.panelId === id);
    assert.ok(widget);

    assert.equal(invoke('layout:apply', preset.sketch), true);
    assert.deepEqual(invoke('ws:state').widgets.find((item) => item.panelId === id), widget);
    assert.notEqual(store.panel(id).hidden, true);
    assert.deepEqual(placements(id), []);
  });

  await t.test('显式把桌面挂件退到后台时保留草稿并移除挂件', () => {
    const draft = '退到后台的挂件草稿';
    const id = create(draft);
    store.floatWidget(id, { x: 48, y: 72, width: 240, height: 160 });
    assert.ok(invoke('ws:state').widgets.some((item) => item.panelId === id));

    assert.equal(store.hidePanel(id), true);
    assert.equal(store.panel(id).hidden, true);
    assert.equal(store.panel(id).draft, draft);
    assert.equal(invoke('ws:state').widgets.some((item) => item.panelId === id), false);
    assert.deepEqual(placements(id), []);
  });
});
