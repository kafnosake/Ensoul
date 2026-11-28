const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

test('读回旧布局时每块面板只保留第一个标签位置', async (t) => {
  const { store, userData, invoke, handlers } = await bootTestHost(t);
  const { findPanel, firstTabGroup, tabGroupsOf } = require('../dist/main/workspace');
  const { setHost } = require('../dist/main/host');
  const { windows } = require('../dist/main/windows');
  const mainTabId = firstTabGroup(store.state.layout).id;
  const create = (title, target) => {
    const { id } = invoke('panel:create', { kind: 'chat', title }, target);
    assert.equal(invoke('panel:patch', id, { draft: title }).draft, title);
    return id;
  };
  const mainFirst = create('主窗优先');
  const mainOther = create('主窗同组普通标签');
  const right = create('主窗第二组普通标签', { where: 'main', tabId: mainTabId, mode: 'right', root: true });
  const rightTabId = findPanel(store.state, right).tab.id;
  const rightTarget = { where: 'main', tabId: rightTabId, mode: 'center' };
  const archive = create('应回到原组的关闭记录', rightTarget);
  const rightLast = create('历史记录的右邻', rightTarget);
  assert.equal(invoke('panel:close', archive).closed, true);

  const floatFirst = create('首个独立窗优先');
  const floatOther = create('首个独立窗普通标签');
  const floatOnly = create('第二个独立窗的唯一标签');
  const firstWindow = store.detachPanel(floatFirst);
  const secondWindow = store.detachPanel(floatOnly);

  assert.equal(store.flushNow(), true);
  const file = path.join(userData, 'workspace.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const placed = new Set([mainFirst, mainOther, right, rightLast, floatFirst, floatOther, floatOnly]);
  const seeded = Object.keys(saved.panels).filter(id => !placed.has(id));
  const tabs = (id, panels, active) => ({ type: 'tabs', id, panels, active });
  saved.layout = {
    type: 'split', id: 'fixture-split', direction: 'row', ratio: 0.5,
    children: [
      tabs(mainTabId, [mainFirst, mainOther, ...seeded, mainFirst], mainFirst),
      tabs(rightTabId, [mainFirst, right, rightLast], mainFirst),
    ],
  };
  saved.floating = [
    { ...firstWindow, root: tabs(firstWindow.root.id, [mainFirst, floatFirst, floatOther, floatFirst], mainFirst) },
    { ...secondWindow, root: tabs(secondWindow.root.id, [floatFirst, floatOnly, mainFirst], floatOnly) },
    { ...secondWindow, id: 'empty-after-recovery', root: tabs('last-tabs', [mainFirst, floatFirst], floatFirst) },
  ];
  fs.writeFileSync(file, JSON.stringify(saved));
  store.load();

  const mainGroups = tabGroupsOf(store.state.layout);
  assert.deepEqual(mainGroups[0].panels, [mainFirst, mainOther, ...seeded]);
  assert.equal(mainGroups[0].active, mainFirst);
  assert.deepEqual(mainGroups[1].panels, [right, rightLast]);
  assert.equal(mainGroups[1].active, rightLast);
  assert.deepEqual(store.state.floating.map(win => win.id), [firstWindow.id, secondWindow.id]);
  assert.deepEqual(store.state.floating.map(win => [win.root.panels, win.root.active]), [
    [[floatFirst, floatOther], floatOther],
    [[floatOnly], floatOnly],
  ]);

  const realHosts = new Map([[102, firstWindow.id], [103, secondWindow.id]]);
  t.mock.method(windows, 'isMain', sender => sender === 101);
  t.mock.method(windows, 'windowIdOf', sender => realHosts.get(sender) ?? null);
  setHost({
    windowFromEvent: event => ({ webContentsId: event.sender.id, isDestroyed: () => false }),
    broadcast() {},
  });
  const claim = (sender, id) => handlers.get('chat:claimDraftMedia')({ sender: { id: sender } }, id, 'shots');
  assert.ok(claim(101, mainFirst));
  assert.equal(claim(102, mainFirst), null);
  assert.ok(claim(102, floatFirst));
  assert.equal(claim(103, floatFirst), null);
  assert.deepEqual(handlers.get('chat:getDraftReads')({ sender: { id: 103 } }, floatOnly), { pending: 0, ready: [] });

  assert.equal(store.panel(mainOther).draft, '主窗同组普通标签');
  assert.equal(store.panel(floatOnly).draft, '第二个独立窗的唯一标签');
  assert.ok(invoke('closed:list').some(entry => entry.id === archive));
  assert.equal(invoke('closed:reopen', archive), true);
  assert.deepEqual(findPanel(store.state, archive).tab.panels, [right, archive, rightLast]);
  assert.equal(store.panel(archive).draft, '应回到原组的关闭记录');
});
