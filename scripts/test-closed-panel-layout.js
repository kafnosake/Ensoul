const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

test('从关闭记录恢复标签回到已有分组', async (t) => {
  const { store, userData, invoke } = await bootTestHost(t);
  const { findPanel, firstTabGroup, tabGroupsOf } = require('../dist/main/workspace');
  const placement = (id) => findPanel(store.state, id);
  const create = (title, target) => {
    const { id } = invoke('panel:create', { kind: 'chat', title }, target);
    invoke('panel:patch', id, { draft: title });
    return id;
  };
  const close = (id) => assert.deepEqual(invoke('panel:close', id), { ok: true, closed: true });
  const reopen = (id) => invoke('closed:reopen', id);
  const archivePath = (id) => path.join(userData, 'closed', id + '.json');
  const main = () => ({ where: 'main', tabId: firstTabGroup(store.state.layout).id, mode: 'center' });
  const split = (title) => create(title, { ...main(), mode: 'right', root: true });

  await t.test('旁边增加标签之后仍插回原标签组的邻居之间', () => {
    const before = split('主窗左邻');
    const original = { ...main(), tabId: placement(before).tab.id };
    const target = create('主窗关闭项', original);
    const after = create('主窗右邻', original);

    close(target);
    const newPanel = create('后来放到最前面', original);
    store.dock(newPanel, original, 0);
    assert.deepEqual(placement(before).tab.panels, [newPanel, before, after]);
    assert.equal(reopen(target), true);
    assert.deepEqual(placement(target).tab.panels, [newPanel, before, target, after]);
    assert.equal(placement(target).tab.id, original.tabId);
    assert.equal(placement(target).tab.active, target);
    assert.equal(reopen(target), false);
  });

  await t.test('原浮窗还有标签，读回工作区后仍恢复在该窗原位置', () => {
    const before = create('浮窗左邻');
    const win = store.detachPanel(before);
    const original = { where: 'floating', windowId: win.id, tabId: win.root.id, mode: 'center' };
    const target = create('浮窗关闭项', original);
    const after = create('浮窗右邻', original);
    close(target);
    assert.deepEqual(placement(before).tab.panels, [before, after]);
    assert.equal(store.flushNow(), true);
    store.load();

    assert.equal(reopen(target), true);
    const at = placement(target);
    assert.equal(at.where, 'floating');
    assert.equal(at.windowId, win.id);
    assert.equal(at.tab.id, original.tabId);
    assert.deepEqual(at.tab.panels, [before, target, after]);
  });

  await t.test('原标签组被整个浮出时跟随仍存在的标签组', () => {
    const before = split('会浮出的分组');
    const tabId = placement(before).tab.id;
    const target = create('关闭后原组浮出', { ...main(), tabId });
    const after = create('和分组一起浮出', { ...main(), tabId });
    close(target);
    const win = store.detachTabGroup(tabId);
    assert.ok(win);
    assert.equal(reopen(target), true);
    assert.equal(placement(target).windowId, win.id);
    assert.deepEqual(placement(target).tab.panels, [before, target, after]);
  });

  await t.test('原分组或原浮窗已消失时落到现有主窗口，不另建空窗', () => {
    const inSplit = split('原单标签分区');
    const tabId = placement(inSplit).tab.id;
    close(inSplit);
    assert.ok(!tabGroupsOf(store.state.layout).some((tab) => tab.id === tabId));
    assert.equal(reopen(inSplit), true);
    assert.equal(placement(inSplit).where, 'main');
    assert.equal(placement(inSplit).tab.id, main().tabId);

    const detached = create('唯一浮窗标签');
    const win = store.detachPanel(detached);
    close(detached);
    assert.ok(!store.state.floating.some((floating) => floating.id === win.id));
    assert.equal(reopen(detached), true);
    assert.equal(placement(detached).where, 'main');
    assert.equal(placement(detached).tab.id, main().tabId);
    assert.ok(!store.state.floating.some((floating) => floating.id === win.id));
  });

  await t.test('原浮窗还在但原分组已剪掉，从关闭记录恢复到浮窗现有组', () => {
    const survivor = create('保留浮窗的分区');
    const home = store.detachPanel(survivor);
    const id = create('即将收掉的浮窗分区',
      { where: 'floating', windowId: home.id, tabId: home.root.id, mode: 'right', root: true });
    assert.equal(placement(id).windowId, home.id);
    assert.notEqual(placement(id).tab.id, home.root.id);
    close(id);
    assert.equal(placement(survivor).tab.id, home.root.id);

    assert.equal(reopen(id), true);
    assert.equal(placement(id).windowId, home.id);
    assert.deepEqual(placement(id).tab.panels, [survivor, id]);
  });

  await t.test('历史记录恢复挂件只放回挂件窗口，还能来回归位', () => {
    const id = create('历史挂件');
    const geometry = { x: 28, y: 40, width: 240, height: 160 };
    assert.equal(invoke('panel:widget', id, geometry), true);
    const originalWidget = store.panel(id).widget;
    assert.equal(placement(id), null);
    close(id);

    assert.equal(reopen(id), true);
    assert.deepEqual(store.panel(id).widget, originalWidget);
    assert.equal(placement(id), null);
    assert.equal(invoke('widget:close', id), true);
    assert.equal(store.panel(id).widget, undefined);
    assert.equal(placement(id).where, 'main');
    assert.equal(invoke('widget:restore', id), true);
    assert.deepEqual(store.panel(id).widget, originalWidget);
    assert.equal(placement(id), null);
  });

  await t.test('桌面挂件转独立窗失败时保留旧位置和草稿', (windowTest) => {
    const id = create('不动的桌面挂件');
    const { windows } = require('../dist/main/windows');
    assert.equal(invoke('panel:widget', id, { x: 48, y: 72, width: 280, height: 190, card: true }), true);
    const widget = store.panel(id).widget;
    let attempted;
    windowTest.mock.method(windows, 'openFloating', (windowId) => { attempted = windowId; return null; });

    assert.equal(invoke('panel:openFloat', id), false);
    assert.ok(attempted, '经过独立窗构造入口');
    assert.ok(!store.state.floating.some(win => win.id === attempted));
    assert.deepEqual(store.panel(id).widget, widget);
    assert.deepEqual(invoke('ws:state').widgets.filter(item => item.panelId === id), [{ panelId: id, box: widget }]);
    assert.equal(placement(id), null);
    assert.equal(store.panel(id).draft, '不动的桌面挂件');
  });

  await t.test('明确开到独立窗时只留下新窗中的标签', (windowTest) => {
    const id = create('转去独立窗的桌面挂件');
    const { windows } = require('../dist/main/windows');
    assert.equal(invoke('panel:widget', id, { x: 40, y: 52, width: 260, height: 180, card: true }), true);
    assert.equal(placement(id), null);
    const createdAt = store.panel(id).createdAt;
    let opened;
    windowTest.mock.method(windows, 'openFloating', (windowId) => { opened = windowId; return {}; });

    assert.equal(invoke('panel:openFloat', id), true);
    const { where, windowId, tab } = placement(id);
    assert.equal(where, 'floating');
    assert.equal(windowId, opened);
    assert.deepEqual(tab.panels, [id]);
    assert.equal(store.panel(id).widget, undefined, '新窗接管后桌面挂件必须退出');
    assert.ok(!invoke('ws:state').widgets.some(item => item.panelId === id));
    assert.equal(store.panel(id).createdAt, createdAt);
    assert.equal(store.panel(id).draft, '转去独立窗的桌面挂件');
  });

  await t.test('明确停到已有分组时只留下那个组里的标签', () => {
    const neighbor = split('指定落点的邻居');
    const target = { ...main(), tabId: placement(neighbor).tab.id };
    const id = create('转去停靠树的桌面挂件');
    assert.equal(invoke('panel:widget', id, { x: 54, y: 66, width: 300, height: 200, card: true }), true);
    assert.equal(placement(id), null);

    assert.equal(invoke('dock:drop', id, target, 1), true);
    assert.equal(placement(id).where, 'main');
    assert.equal(placement(id).tab.id, target.tabId);
    assert.deepEqual(placement(id).tab.panels, [neighbor, id]);
    assert.equal(store.panel(id).widget, undefined, '停靠后桌面挂件必须退出');
    assert.ok(!invoke('ws:state').widgets.some(item => item.panelId === id));
    assert.equal(store.panel(id).draft, '转去停靠树的桌面挂件');
  });

  await t.test('宿主内便签转桌面挂件后移除旧贴片', () => {
    const id = create('转成桌面挂件的便签');
    const { tabId } = main();
    assert.equal(invoke('panel:float', id, 'main', tabId, { rx: 0.2, ry: 0.3, width: 320, height: 220 }), true);
    assert.equal(store.panel(id).float?.anchor, tabId);
    assert.equal(placement(id), null);

    assert.equal(invoke('panel:widget', id, { x: 62, y: 86, width: 220, height: 140, card: true }), true);
    const state = invoke('ws:state');
    assert.equal(state.panels[id].float, undefined, '桌面挂件不能继续在旧分区显示为贴片');
    assert.equal(placement(id), null);
    assert.deepEqual(state.widgets.filter(item => item.panelId === id), [{ panelId: id, box: store.panel(id).widget }]);
    assert.equal(store.panel(id).draft, '转成桌面挂件的便签');
  });

  await t.test('桌面挂件转成主窗内便签后退出桌面列表', () => {
    const neighbor = split('便签要贴到的分区');
    const anchor = placement(neighbor).tab.id;
    const id = create('转成主窗内便签的挂件');
    assert.equal(invoke('panel:widget', id, { x: 68, y: 92, width: 240, height: 160, card: true }), true);
    assert.equal(placement(id), null);
    const box = { rx: 0.25, ry: 0.4, width: 280, height: 180 };

    assert.equal(invoke('panel:float', id, 'main', anchor, box), true);
    const state = invoke('ws:state');
    assert.deepEqual(state.panels[id].float, { host: 'main', anchor, ...box });
    assert.equal(placement(id), null);
    assert.ok(!state.widgets.some(item => item.panelId === id), '主窗口的贴片已接管同一个面板');
  });

  await t.test('旧归档同时有标签位置和残留挂件时恢复原标签', () => {
    const neighbor = split('旧档对应的标签组');
    const tabId = placement(neighbor).tab.id;
    const id = create('旧档同时残留两种表示', { ...main(), tabId });
    close(id);
    const file = archivePath(id);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(record.closedPlacement.tabId, tabId);
    record.widget = { x: 31, y: 75, width: 260, height: 160, card: true, onTop: true, skipTaskbar: true, transparent: false };
    fs.writeFileSync(file, JSON.stringify(record));

    assert.equal(reopen(id), true);
    assert.deepEqual(placement(id)?.tab.panels, [neighbor, id]);
    assert.equal(placement(id).tab.id, tabId);
    assert.ok(!invoke('ws:state').widgets.some(item => item.panelId === id));
    assert.equal(store.panel(id).draft, '旧档同时残留两种表示');
  });

  await t.test('收纳组件打开时遵循布局落点，桌面上已经开着的实例保留原位置', () => {
    const geometry = { x: 88, y: 94, width: 260, height: 170, card: true };
    const makeWidget = (name) => {
      const id = create(name);
      assert.ok(invoke('cmp:declare', id, name));
      assert.equal(invoke('panel:widget', id, geometry), true);
      assert.equal(placement(id), null);
      return id;
    };
    const widgetIds = () => invoke('ws:state').widgets.map(item => item.panelId);
    const alreadyOpen = makeWidget('已经显示在桌面的组件');
    const existingGeometry = { ...store.panel(alreadyOpen).widget };
    assert.equal(invoke('cmp:create', alreadyOpen), alreadyOpen);
    assert.equal(placement(alreadyOpen), null);
    assert.deepEqual(store.panel(alreadyOpen).widget, existingGeometry);
    assert.ok(widgetIds().includes(alreadyOpen));

    const neighbor = split('收纳组件的指定分组');
    const target = { ...main(), tabId: placement(neighbor).tab.id };
    const defaultName = '从收纳打开到默认分组的旧挂件';
    const specifiedName = '从收纳拖到指定分组的旧挂件';
    const intoMain = makeWidget(defaultName);
    const intoTarget = makeWidget(specifiedName);
    for (const id of [intoMain, intoTarget]) {
      close(id);
      assert.equal(store.panel(id), undefined);
      const archive = JSON.parse(fs.readFileSync(path.join(userData, 'components', id + '.json'), 'utf8'));
      assert.deepEqual(archive.widget, existingGeometry, '真实组件存档保留原来的桌面位置');
    }

    assert.equal(invoke('cmp:create', intoMain), intoMain);
    assert.equal(invoke('cmp:create', intoTarget, target, 0), intoTarget);
    assert.equal(placement(intoMain).tab.id, main().tabId);
    assert.deepEqual(placement(intoTarget).tab.panels, [intoTarget, neighbor]);
    assert.deepEqual([store.panel(intoMain).draft, store.panel(intoTarget).draft], [defaultName, specifiedName]);
    assert.deepEqual(widgetIds().filter(id => [alreadyOpen, intoMain, intoTarget].includes(id)), [alreadyOpen],
      '已归档组件按收纳入口打开为标签，只有原先仍显示的组件留在桌面');
  });

  await t.test('没有布局元数据的旧归档仍能从历史记录打开', () => {
    const id = create('旧档兼容');
    close(id);
    const archived = JSON.parse(fs.readFileSync(archivePath(id), 'utf8'));
    delete archived.closedPlacement;
    fs.writeFileSync(archivePath(id), JSON.stringify(archived));
    assert.equal(reopen(id), true);
    assert.equal(placement(id).tab.id, main().tabId);
    assert.equal(store.panel(id).draft, '旧档兼容');
    assert.equal(store.panel(id).createdAt, archived.createdAt);
  });

  await t.test('归档删不掉时重复恢复保留现有面板文字和布局', () => {
    const id = create('有残留归档的面板');
    const oldFile = archivePath(id);
    close(id);
    const originalUnlink = fs.unlinkSync;
    const unlink = t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === oldFile) throw new Error('模拟归档无法删除');
      return originalUnlink(file);
    });
    try {
      assert.equal(reopen(id), true);
      assert.equal(store.flushNow(), true);
      assert.ok(fs.existsSync(oldFile));
      const live = store.panel(id);
      invoke('panel:patch', id, { draft: '接回后新写的内容' });
      const moved = store.detachPanel(id);
      assert.equal(placement(id).windowId, moved.id);

      assert.equal(reopen(id), false);
      assert.equal(store.panel(id), live);
      assert.equal(store.panel(id).draft, '接回后新写的内容');
      assert.equal(placement(id).windowId, moved.id);
      assert.ok(tabGroupsOf(store.state.layout).every((tab) => !tab.panels.includes(id)));
    } finally {
      unlink.mock.restore();
    }
  });

  await t.test('刚恢复但尚未常规落盘时至少有一种可恢复的状态', () => {
    const id = create('恢复后不能消失');
    close(id);
    assert.equal(store.flushNow(), true);
    const disk = path.join(userData, 'workspace.json');
    const persisted = () => JSON.parse(fs.readFileSync(disk, 'utf8')).panels;
    assert.ok(!persisted()[id]);
    assert.equal(reopen(id), true);
    assert.ok(fs.existsSync(archivePath(id)) || persisted()[id],
      '已恢复的面板不能既没有归档也没有已经落盘的布局');
    assert.ok(!invoke('closed:list').some((entry) => entry.id === id));

    const rename = fs.renameSync;
    const commit = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === disk) throw new Error('模拟恢复后的工作区提交失败');
      return rename(from, to);
    });
    try {
      assert.equal(store.flushNow(), false);
      assert.ok(!persisted()[id]);
      assert.ok(fs.existsSync(archivePath(id)), '提交失败仍可从归档恢复');
    } finally {
      commit.mock.restore();
    }

    assert.equal(store.flushNow(), true);
    assert.ok(persisted()[id]);
    assert.ok(!fs.existsSync(archivePath(id)));
  });
});
