const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

test('面板生命周期、文件和终端通过原有 IPC 与 RPC 通道调用', async (t) => {
  // 测参数兼容和关闭顺序，无需启动真实终端或执行用户的启动脚本。
  const terminalCalls = [];
  const { root, workspace, handlers, store } = await bootTestHost(t, { prepare() {
    const terminal = require('../dist/main/terminal');
    for (const name of ['startTerminal', 'writeTerminal', 'resizeTerminal', 'readTerminal', 'restartTerminal', 'closeTerminal']) {
      terminal[name] = (...args) => { terminalCalls.push([name, ...args]); return { ok: true }; };
    }
  } });
  const { rpcCall, rpcPick, rpcChannels } = require('../dist/main/rpc');
  const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);
  const remote = (channel, ...args) => rpcCall(channel, args);

  await t.test('现有通道在 Electron 和外部 RPC 上注册同一个处理器', () => {
    const channels = [
      'panel:create', 'panel:close', 'panel:patch', 'panel:patchNote', 'panel:activate', 'panel:body',
      'panel:rollback', 'panel:redo', 'panel:history', 'panel:restore', 'panel:openFile',
      'closed:list', 'closed:reopen', 'closed:forget',
      'fs:root', 'fs:list', 'fs:read', 'fs:readVersioned', 'fs:readJson', 'fs:resolve', 'fs:write', 'fs:saveCopy',
      'term:start', 'term:write', 'term:resize', 'term:read', 'term:restart', 'term:close',
      'layout:sketch', 'layout:apply', 'tabs:close', 'win:control', 'panel:float', 'panel:dockFloat', 'panel:moveFloat',
      'panel:widget', 'widget:edit', 'widget:menu', 'widget:move', 'widget:restore', 'widget:close',
      'cmp:list', 'cmp:where', 'cmp:save', 'cmp:saveGroup', 'cmp:reorder', 'cmp:declare', 'cmp:rename', 'cmp:remove',
      'cmp:pin', 'cmp:unpin', 'cmp:clone', 'cmp:create', 'cmp:setBarMax', 'cmp:export', 'cmp:import',
    ];
    for (const channel of channels) {
      assert.equal(typeof handlers.get(channel), 'function', channel);
      assert.equal(rpcPick(channel), handlers.get(channel), channel);
    }
    const nativeOnly = [
      'panel:focus',
      'chat:claimDraftMedia', 'chat:setDraftMedia', 'chat:getRejectedDrafts', 'chat:resolveRejectedDrafts',
      'chat:startDraftRead', 'chat:finishDraftRead', 'chat:getDraftReads',
    ];
    for (const channel of nativeOnly) {
      assert.equal(typeof handlers.get(channel), 'function');
      assert.equal(rpcPick(channel), undefined);
    }
    assert.deepEqual(rpcChannels(), [...handlers.keys()].filter((channel) => !nativeOnly.includes(channel)).sort());
  });

  await t.test('全窗口通知略过销毁中的窗口，仍送达后续窗口', (broadcastTest) => {
    const { BrowserWindow } = require('electron');
    const { windows } = require('../dist/main/windows');
    const { electronHost } = require('../dist/main/host-electron');
    const delivered = [];
    const dead = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => true,
        send() { throw new TypeError('Object has been destroyed'); },
      },
    };
    const closing = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send() { throw new TypeError('Object has been destroyed'); },
      },
    };
    const live = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (...args) => delivered.push(args) },
    };
    const windowsList = broadcastTest.mock.method(BrowserWindow, 'getAllWindows', () => [dead, closing, live]);
    electronHost.broadcast('chat:test', { panelId: 'original' });
    windows.sendAll('ui:test');
    windows.broadcastNow();
    assert.deepEqual(delivered[0], ['chat:test', { panelId: 'original' }]);
    assert.deepEqual(delivered[1], ['ui:test']);
    assert.equal(delivered[2][0], 'ws:state');

    windowsList.mock.mockImplementation(() => [{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send() { throw new Error('另一个 IPC 错误'); } },
    }]);
    assert.throws(() => electronHost.broadcast('chat:test'), /另一个 IPC 错误/);
  });

  await t.test('关闭归档、退到后台与归档失败有不同结果', async () => {
    const p = invoke('panel:create', { kind: 'chat', title: '可恢复', chat: [
      { id: 'm', role: 'user', content: '原消息', createdAt: 100 },
    ] });
    assert.equal((await remote('panel:body', p.id)).chat[0].content, '原消息');
    const old = invoke('panel:create', { kind: 'chat', title: '持续工作', longFlow: true });
    assert.deepEqual(invoke('panel:close', old.id), { ok: true, closed: false });
    assert.equal(store.panel(old.id).hidden, true);
    assert.deepEqual(terminalCalls.splice(0), []);

    const warn = t.mock.method(console, 'warn', () => {});
    assert.deepEqual(invoke('panel:close', 'missing'), { ok: false, closed: false, kept: false, reason: 'panel-not-found' });
    const close = store.closePanel;
    store.closePanel = () => false;
    try {
      assert.deepEqual(invoke('panel:close', p.id), { ok: false, closed: false, kept: true, reason: 'archive-write-failed' });
    } finally {
      store.closePanel = close;
      warn.mock.restore();
    }
    assert.deepEqual(terminalCalls.splice(0), []);
    assert.deepEqual(invoke('panel:close', p.id), { ok: true, closed: true });
    assert.deepEqual(terminalCalls.splice(0), [['closeTerminal', p.id]]);
    assert.ok((await remote('closed:list')).some(item => item.id === p.id));
    assert.equal(await remote('closed:reopen', p.id), true);
    assert.equal(invoke('panel:body', p.id).chat[0].content, '原消息');
  });

  await t.test('回退兼容未记录 kind 的旧修订，重做恢复标题和配置', () => {
    const p = invoke('panel:create', { kind: 'chat', title: '新版', look: { accent: 'new' }, spec: { body: 'messages', text: '新版正文' } });
    assert.equal(invoke('panel:rollback', p.id), false);
    const current = store.panel(p.id);
    current.revisions.push({ at: 100, title: '旧版', look: { accent: 'old' }, spec: { body: 'messages', text: '旧版正文' }, note: '改动' });
    assert.equal(invoke('panel:rollback', p.id), true);
    assert.equal(current.kind, 'chat');
    assert.equal(current.title, '旧版');
    assert.equal(current.spec.text, '旧版正文');
    assert.equal(current.redoRevisions[0].note, '改动前：改动');
    assert.equal(invoke('panel:redo', p.id), true);
    assert.equal(current.title, '新版');
    assert.equal(current.spec.text, '新版正文');
    assert.equal(current.look.accent, 'new');
    assert.equal(invoke('panel:redo', p.id), false);
  });

  await t.test('旧文件调用保持原文和位置，版本写入仍拒绝覆盖后续变动', async () => {
    assert.equal(invoke('fs:root'), workspace);
    const target = path.join(workspace, 'note.txt');
    fs.writeFileSync(target, '第一版');
    assert.equal(invoke('fs:read', 'note.txt'), '第一版');
    assert.equal(await remote('fs:read', 'note.txt'), '第一版');
    assert.ok((await remote('fs:list')).some(row => row.name === 'note.txt' && row.path === 'note.txt'));
    const first = await remote('fs:readVersioned', 'note.txt');
    assert.equal(first.text, '第一版');
    assert.equal(invoke('panel:openFile', 'note.txt'), true);
    const panel = Object.values(store.state.panels).find(p => p.file === 'note.txt');
    assert.equal(panel.spec.text, '第一版');
    assert.equal(panel.fileVersion.hash, first.version.hash);
    assert.equal(invoke('fs:write', 'note.txt', '第二版').ok, true);
    assert.equal((await remote('fs:write', 'note.txt', '旧草稿', panel.id, first.version)).conflict, true);
    assert.equal(await remote('fs:read', 'note.txt'), '第二版');

    const readError = await remote('fs:readVersioned', 'absent.txt');
    assert.equal(readError.version.hash, 'missing');
    assert.match(readError.text, /^读取失败：/);
    assert.match(await remote('fs:read', 'absent.txt'), /^读取失败：/);
    const external = path.join(root, 'outside.json');
    fs.writeFileSync(external, '{"version":1}');
    assert.match(invoke('fs:read', external), /^读取失败：/);
    const unrestricted = invoke('panel:create', { kind: 'chat', fullAccess: true });
    assert.equal(invoke('fs:read', external, unrestricted.id), '{"version":1}');
    assert.ok((await invoke('fs:list', root, unrestricted.id)).some(row => row.name === 'outside.json'));
    assert.match((await invoke('fs:list', root))[0].name, /^打不开：/);
  });

  await t.test('终端旧调用默认工作区和尺寸，保留原始回车及显式参数', async () => {
    invoke('term:start', 'legacy');
    await remote('term:write', 'legacy', '\r');
    invoke('term:resize', 'legacy', '90', '27');
    await remote('term:read', 'legacy');
    invoke('term:restart', 'legacy', root, 70, 20);
    await remote('term:close', 'legacy');
    assert.deepEqual(terminalCalls.splice(0), [
      ['startTerminal', 'legacy', workspace, 100, 30],
      ['writeTerminal', 'legacy', '\r'],
      ['resizeTerminal', 'legacy', 90, 27],
      ['readTerminal', 'legacy'],
      ['restartTerminal', 'legacy', root, 70, 20],
      ['closeTerminal', 'legacy'],
    ]);
  });

  await t.test('老布局骨架接口、挂件回收及窗口消息的来源检查保持原样', async () => {
    const sketch = invoke('layout:sketch');
    assert.equal(await remote('layout:apply', sketch), true);
    assert.equal(invoke('layout:apply', null), false);
    assert.equal(await remote('win:control', 'maximize'), false);

    const p = invoke('panel:create', { kind: 'chat', title: '桌面挂件' });
    assert.equal(invoke('panel:widget', 'missing', {}), false);
    assert.equal(invoke('panel:widget', p.id), true);
    assert.ok(store.panel(p.id).widget);
    const event = { sender: { getURL: () => 'file:///index.html?mode=main&panel=' + p.id } };
    assert.equal(handlers.get('widget:edit')(event, p.id), false);
    assert.equal(handlers.get('widget:menu')(event, p.id), false);
    assert.equal(invoke('widget:restore', p.id), false);
    assert.equal(invoke('widget:close', p.id), true);
    assert.equal(store.panel(p.id).widget, undefined);
  });

  await t.test('组件声明、钉住、打开和克隆仍经原有通道，取消选文件可辨认', async () => {
    const p = invoke('panel:create', { kind: 'chat', title: '组件台' });
    const declared = invoke('cmp:declare', p.id, '常用组件');
    assert.equal(declared.id, p.id);
    assert.equal(invoke('cmp:pin', p.id), true);
    assert.ok((await remote('cmp:list')).some(ref => ref.id === p.id && ref.pinned));
    assert.equal(invoke('cmp:create', p.id), p.id);
    const clone = await remote('cmp:clone', p.id);
    assert.ok(clone && clone !== p.id);
    assert.deepEqual(await remote('cmp:export', p.id), { ok: false, canceled: true });
    assert.deepEqual(await remote('cmp:import'), { ok: false, canceled: true });
    assert.equal((await remote('cmp:export', 'missing')).ok, false);
  });

});
