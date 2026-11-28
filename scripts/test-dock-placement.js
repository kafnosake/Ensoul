const test = require('node:test');
const assert = require('node:assert/strict');
const { bootTestHost } = require('./headless-test-host.cjs');

test('拖动标签和分组时，目标仍存在才更新布局', async (t) => {
  const { store, invoke } = await bootTestHost(t);
  const { firstTabGroup, findPanel, tabGroupsOf } = require('../dist/main/workspace');
  const main = () => ({ where: 'main', tabId: firstTabGroup(store.state.layout).id, mode: 'center' });
  const create = (target) => invoke('panel:create', { kind: 'markdown' }, target).id;
  const at = (id) => findPanel(store.state, id);
  const split = () => create({ ...main(), mode: 'right', root: true });
  const target = (id) => ({ where: 'main', tabId: at(id).tab.id, mode: 'tabs' });
  const allPositions = () => [store.state.layout, ...store.state.floating.map((win) => win.root)]
    .flatMap((root) => tabGroupsOf(root).flatMap((tab) => tab.panels));

  await t.test('切换标签只修改所属分支，再点一次保留当前布局', () => {
    const first = split();
    const second = create(target(first));
    const before = store.state.layout;
    const remoteBranch = before.children[0];
    invoke('panel:activate', first);
    assert.equal(at(first).tab.active, first);
    assert.notEqual(store.state.layout, before);
    assert.equal(store.state.layout.children[0], remoteBranch);
    const selected = store.state;
    assert.equal(invoke('panel:activate', first), true);
    assert.equal(store.state, selected);
    assert.equal(invoke('panel:activate', 'missing-active-tab'), false);
    assert.equal(store.state, selected);
    assert.ok(at(second));
  });

  await t.test('同窗整组合并到指定分区，保留标签顺序和正在看的标签', () => {
    create(main());
    const destination = split();
    const first = split();
    const source = target(first);
    const second = create(source);
    invoke('panel:activate', first);
    const drop = target(destination);
    assert.equal(invoke('dock:dropTab', source.tabId, drop), true);
    assert.deepEqual(at(destination).tab.panels, [destination, first, second]);
    assert.equal(at(first).tab.active, first);
    assert.ok(!tabGroupsOf(store.state.layout).some((tab) => tab.id === source.tabId));
    assert.equal(new Set(allPositions()).size, allPositions().length);
  });

  await t.test('目标在松手前消失时，单标签与整组均留在原位', () => {
    const first = split();
    const source = target(first);
    create(source);
    const before = structuredClone(store.state.layout);
    for (const drop of [{ ...main(), tabId: '已关闭的分区' }, { where: 'floating', windowId: '已关闭的浮窗', tabId: '原来的标签组', mode: 'tabs' }]) {
      assert.equal(invoke('dock:drop', first, drop), false);
      assert.deepEqual(store.state.layout, before);
      assert.equal(invoke('dock:dropTab', source.tabId, drop), false);
      assert.deepEqual(store.state.layout, before);
    }
  });

  await t.test('悬浮便签的目标分区已经关闭时保留悬浮位置', () => {
    const id = create(main());
    const anchor = main().tabId;
    invoke('panel:float', id, 'main', anchor, { x: 10, y: 25, width: 200, height: 120 });
    const original = structuredClone(store.panel(id).float);
    assert.ok(original);
    assert.equal(invoke('panel:dockFloat', id, { ...main(), tabId: '已关闭的分区' }), false);
    assert.deepEqual(store.panel(id).float, original);
    assert.equal(at(id), null);
    assert.equal(invoke('panel:dockFloat', id, main()), true);
    assert.equal(store.panel(id).float, undefined);
    assert.ok(at(id));
  });

  await t.test('浮窗整组并入主窗后保持所选标签并收掉空窗', () => {
    const destination = split();
    const first = create(main());
    const win = store.detachPanel(first);
    const second = create({ where: 'floating', windowId: win.id, tabId: win.root.id, mode: 'center' });
    invoke('panel:activate', first);
    assert.equal(invoke('dock:dropTab', win.root.id, target(destination), win.id), true);
    assert.deepEqual(at(first).tab.panels, [destination, first, second]);
    assert.equal(at(first).tab.active, first);
    assert.ok(!store.state.floating.some((w) => w.id === win.id));
  });

  await t.test('新的面板遇到过期落点时仍出现在可见标签组', () => {
    const keeper = create(main());
    const win = store.detachPanel(keeper);
    const first = create({ where: 'floating', windowId: win.id, tabId: '已关闭分区', mode: 'center' });
    assert.equal(at(first)?.windowId, win.id);
    const second = create({ where: 'floating', windowId: '已关闭的浮窗', tabId: win.root.id, mode: 'center' });
    assert.equal(at(second)?.where, 'main');
  });

  await t.test('整组撕出并靠回主窗时，便签跟随同一分区且保留坐标与锁定状态', () => {
    const first = split();
    const source = target(first);
    const second = create(source);
    const note = create(main());
    const box = { rx: 0.15, ry: 0.4, width: 300, height: 220 };
    store.floatPanel(note, 'main', source.tabId, box);
    store.moveFloat(note, { locked: false });
    invoke('panel:activate', first);
    const original = structuredClone(store.panel(note).float);

    const win = store.detachTabGroup(source.tabId);
    assert.ok(win);
    assert.deepEqual(at(first).tab.panels, [first, second]);
    assert.equal(at(first).tab.active, first);
    assert.deepEqual(store.panel(note).float, { ...original, host: win.id });
    assert.equal(at(note), null);

    store.dockWindowBeside(win.id, { where: 'main' }, main().tabId, 'right');
    assert.equal(store.state.floating.some(window => window.id === win.id), false);
    assert.equal(at(first).where, 'main');
    assert.equal(at(first).tab.id, source.tabId);
    assert.deepEqual(store.panel(note).float, original);
    assert.equal(at(note), null);
  });

  await t.test('旧便签按仍存在的分区修复宿主，分区随浮窗关闭后回主窗', () => {
    const first = create(main());
    const win = store.detachPanel(first);
    const note = create(main());
    const box = { rx: 0.2, ry: 0.5, width: 300, height: 220 };
    store.floatPanel(note, win.id, win.root.id, box);
    store.panel(note).float.host = '已关闭的旧宿主';
    assert.equal(store.flushNow(), true);
    store.load();

    assert.deepEqual(store.panel(note).float, { host: win.id, anchor: win.root.id, ...box });
    assert.equal(at(note), null);
    store.attachWindow(win.id);
    assert.equal(store.panel(note).float, undefined);
    assert.equal(at(note).where, 'main');
    assert.equal(allPositions().filter(id => id === note).length, 1);
  });

  await t.test('最后一个标签离开浮窗时，松手回收空宿主后让便签可见', () => {
    const first = create(main());
    const source = store.detachPanel(first);
    const note = create(main());
    const box = { rx: 0.3, ry: 0.45, width: 280, height: 200 };
    store.floatPanel(note, source.id, source.root.id, box);

    const detached = store.detachPanel(first, undefined, undefined, true);
    assert.ok(detached);
    assert.equal(store.panel(note).float.host, source.id);
    assert.equal(at(note), null);
    store.reapEmptyWindows(source.id);

    assert.equal(store.state.floating.some(window => window.id === source.id), false);
    assert.equal(at(first).windowId, detached.id);
    assert.equal(store.panel(note).float, undefined);
    assert.equal(at(note).where, 'main');
    assert.equal(allPositions().filter(id => id === note).length, 1);
  });

  await t.test('重新打开旧布局时，以真实窗口为准清除重复的便签位置', () => {
    const anchor = main().tabId;
    const box = { rx: 0, ry: 0, width: 480, height: 320 };
    const keeper = create(main());
    store.floatPanel(keeper, 'main', anchor, box);
    const docked = create(main());
    const detached = create(main());
    const win = store.detachPanel(detached);
    // 旧版开窗会把面板写进树，同时保留原来的便签位置。两个锚点分别仍在和已删除。
    store.panel(detached).float = { host: 'main', anchor, ...box };
    store.panel(docked).float = { host: 'main', anchor: 'removed-anchor', ...box };
    assert.equal(store.flushNow(), true);
    store.load();
    assert.equal(store.panel(detached).float, undefined);
    assert.equal(at(detached)?.windowId, win.id);
    assert.equal(store.panel(docked).float, undefined);
    assert.equal(at(docked)?.where, 'main');
    for (const id of [detached, docked]) assert.equal(allPositions().filter(p => p === id).length, 1);
    assert.deepEqual(store.panel(keeper).float, { host: 'main', anchor, ...box });
    assert.equal(at(keeper), null);
  });

  await t.test('showPanel 把桌面挂件放回默认组或指定浮窗后只保留标签', () => {
    const first = create(main());
    const second = create(main());
    const neighbor = create(main());
    const win = store.detachPanel(neighbor);
    for (const id of [first, second]) {
      assert.equal(invoke('panel:widget', id, { x: 54, y: 72, width: 250, height: 160, card: true }), true);
      assert.equal(at(id), null);
    }

    assert.equal(store.showPanel(first), true);
    assert.equal(at(first)?.tab.id, main().tabId);
    const drop = { where: 'floating', windowId: win.id, tabId: win.root.id, mode: 'center' };
    assert.equal(store.showPanel(second, drop), true);
    assert.equal(at(second)?.windowId, win.id);
    assert.deepEqual(at(second).tab.panels, [neighbor, second]);
    assert.deepEqual(store.widgetList().filter(item => [first, second].includes(item.panelId)), []);
  });

  await t.test('showPanel 激活已经停靠但误标后台的面板时不额外插入标签', () => {
    const id = split();
    const original = at(id).tab.id;
    invoke('panel:patch', id, { hidden: true });
    assert.equal(store.showPanel(id), true);

    assert.equal(allPositions().filter(value => value === id).length, 1);
    assert.equal(at(id)?.tab.id, original);
    assert.notEqual(store.panel(id).hidden, true);
  });

  await t.test('旧存档的真实标签可领取草稿，后台和桌面挂件仍保留各自的位置', () => {
    const mainPanel = create(main());
    const floatingPanel = create(main());
    const win = store.detachPanel(floatingPanel);
    const hidden = invoke('panel:create', { kind: 'chat', hidden: true }).id;
    const widget = create(main());
    invoke('panel:widget', widget, { x: 36, y: 80, width: 260, height: 140, card: true });
    const geometry = { ...store.panel(widget).widget };
    // 旧档有标签，却残留后台标记。通过实际保存和重新加载还原旧档。
    invoke('panel:patch', mainPanel, { hidden: true });
    invoke('panel:patch', floatingPanel, { hidden: true });
    assert.equal(store.flushNow(), true);
    store.load();

    assert.equal(at(mainPanel)?.where, 'main');
    assert.equal(at(floatingPanel)?.windowId, win.id);
    const { DraftMedia } = require('../dist/main/draft-media');
    const drafts = new DraftMedia(() => store.state);
    const mainOwner = { webContentsId: 101, hostKey: 'main' };
    const floatingOwner = { webContentsId: 102, hostKey: win.id };
    assert.ok(drafts.claim(mainPanel, 'shots', mainOwner), '主窗口的实际标签能领取草稿');
    assert.deepEqual(drafts.getReads(floatingPanel, floatingOwner), { pending: 0, ready: [] });
    assert.equal(drafts.claim(floatingPanel, 'shots', mainOwner), null);
    assert.equal(at(hidden), null);
    assert.equal(store.panel(hidden).hidden, true);
    assert.equal(drafts.claim(hidden, 'shots', mainOwner), null);
    assert.equal(at(widget), null);
    assert.deepEqual(store.panel(widget).widget, geometry);
  });

  await t.test('旧存档中已经停靠的面板只恢复标签，独立桌面挂件保留原位', () => {
    const docked = create(main());
    const win = store.detachPanel(docked);
    const widget = create(main());
    store.floatWidget(widget, { x: 60, y: 70, width: 400, height: 220, onTop: false });
    const box = { ...store.panel(widget).widget };
    // 两处旧冲突：已经入树的桌面挂件，以及只在桌面、却还挂着旧便签坐标的面板。
    store.panel(widget).float = { host: 'main', anchor: main().tabId, rx: 0, ry: 0, width: 300, height: 220 };
    store.panel(docked).widget = { ...box };
    assert.equal(store.flushNow(), true);
    store.load();
    assert.equal(at(docked)?.windowId, win.id);
    assert.equal(allPositions().filter(id => id === docked).length, 1);
    assert.equal(store.widgetList().some(item => item.panelId === docked), false);
    assert.equal(at(widget), null);
    assert.deepEqual(store.panel(widget).widget, box);
    assert.equal(store.panel(widget).float, undefined);
  });
});
