const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

const GET = 'chat:getRejectedDrafts';
const RESOLVE = 'chat:resolveRejectedDrafts';
const NOTICE = 'chat:rejectedDraftsChanged';
const MAIN = 201;
const FLOAT = 202;

test('仅在主进程未接纳发送时保留原草稿', async (t) => {
  let finishCommand;
  const command = Symbol.for('ensoul.test.draftRecoveryCommand');
  globalThis[command] = () => new Promise((resolve) => { finishCommand = resolve; });
  t.after(() => { delete globalThis[command]; });
  const { root, userData, store, handlers, invoke } = await bootTestHost(t, { prepare(root) {
    const plugin = path.join(root, 'plugins', 'draft-recovery-command');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'index.js'), [
      'module.exports = { setup(api) {',
      '  api.addCommand({ id: "draft-recovery-test" }, () => globalThis[Symbol.for("ensoul.test.draftRecoveryCommand")]());',
      '} };',
    ].join('\n'));
  } });

  const { setHost } = require('../dist/main/host');
  const { windows } = require('../dist/main/windows');
  const { rpcPick } = require('../dist/main/rpc');
  const attachments = require('../dist/main/chat-attachments');
  const notices = [];
  let floatingWindowId;
  let failNextRefresh = false;
  let failNextSteerNotice = false;
  t.mock.method(windows, 'isMain', (id) => id === MAIN);
  t.mock.method(windows, 'windowIdOf', (id) => id === FLOAT ? floatingWindowId : null);
  t.mock.method(windows, 'broadcast', () => {
    if (!failNextRefresh) return;
    failNextRefresh = false;
    throw new Error('测试：队列刷新失败');
  });
  setHost({
    windowFromEvent: (event) => event?.sender ? {
      webContentsId: event.sender.id,
      isDestroyed: () => Boolean(event.sender.destroyed),
    } : null,
    broadcast: (channel, payload) => {
      if (channel === NOTICE) notices.push(payload);
      if (channel === 'chat:steer' && failNextSteerNotice) {
        failNextSteerNotice = false;
        throw new Error('测试：插话提醒失败');
      }
    },
  });
  const main = { sender: { id: MAIN } };
  const float = { sender: { id: FLOAT } };
  const call = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  const snapshot = (id) => ({
    id, draft: '多行原稿\n第二行',
    shots: ['data:image/png;base64,cmVqZWN0ZWQtZHJhZnQ='],
    quoted: [{ id: 'ref-1', type: 'card', content: '卡片正文', card: { title: '原卡片', workflow: 'fixture' } }],
  });

  await t.test('忙碌拒绝后浮窗退场，新宿主按 ID 原子取回完整输入', async () => {
    const { id } = invoke('panel:create', { kind: 'chat' });
    const running = invoke('chat:send', id, '/draft-recovery-test');
    assert.equal(typeof finishCommand, 'function');
    const rejected = snapshot('original');
    try {
      floatingWindowId = store.detachPanel(id).id;
      invoke('panel:patch', id, { title: '已浮出' });
      const pending = call('chat:send', float, id, '已拼接的发送文本', undefined, 0, rejected);
      assert.equal(invoke('window:attach', floatingWindowId), true);
      float.sender.destroyed = true;

      const result = await pending;
      assert.equal(result.ok, false);
      assert.equal(result.accepted, false, '忙碌拒绝发生在消息写入历史之前');
      assert.equal(result.retainedDraftId, rejected.id);
      assert.deepEqual(notices, [{ panelId: id }]);
      assert.deepEqual(call(GET, float, id), []);
      assert.deepEqual(call(GET, main, id), [rejected], '新宿主晚加载仍能查询，无需收到旧回执');
      assert.equal(rpcPick(GET), undefined);
      assert.equal(rpcPick(RESOLVE), undefined);
      const rpcRejected = await invoke('chat:send', id, 'HTTP 送入的数据', undefined, 0, snapshot('rpc'));
      assert.equal(rpcRejected.accepted, undefined);
      assert.equal(rpcRejected.retainedDraftId, undefined);
      const duplicate = await call('chat:send', main, id, '同一请求', undefined, 0, rejected);
      assert.equal(duplicate.retainedDraftId, rejected.id);
      assert.deepEqual(call(GET, main, id), [rejected]);
      assert.equal(notices.length, 1);

      assert.equal(store.flushNow(), true);
      const persisted = fs.readFileSync(path.join(userData, 'workspace.json'), 'utf8');
      assert.ok(!persisted.includes(rejected.shots[0]));
      assert.ok(!persisted.includes(rejected.quoted[0].content));

      const merged = { draft: '现在的输入\n' + rejected.draft, shots: rejected.shots, quoted: rejected.quoted };
      assert.equal(call(RESOLVE, float, id, [rejected.id], merged), false);
      assert.equal(call(RESOLVE, main, id, [rejected.id, 'absent'], merged), false);
      assert.equal(call(RESOLVE, main, id, [rejected.id], { ...merged, shots: [null] }), false);
      assert.deepEqual(call(GET, main, id), [rejected]);

      const shotLease = call('chat:claimDraftMedia', main, id, 'shots');
      assert.equal(call(RESOLVE, main, id, [rejected.id], merged), true);
      assert.equal(store.panel(id).draft, merged.draft);
      assert.equal(call('chat:setDraftMedia', main, id, 'shots', shotLease.token, merged.shots), true,
        '当前窗口接回后仍能继续修改媒体');
      assert.deepEqual(call('chat:claimDraftMedia', main, id, 'quotes').value, merged.quoted);
      assert.deepEqual(call('chat:claimDraftMedia', main, id, 'shots').value, merged.shots);
      assert.equal(call(RESOLVE, main, id, [rejected.id], { ...merged, draft: '迟到的写入' }), false);
      assert.equal(store.panel(id).draft, merged.draft);
      assert.deepEqual(call(GET, main, id), []);
      await call('chat:send', main, id, '迟到的重复拒绝', undefined, 0, rejected);
      assert.deepEqual(call(GET, main, id), []);
      assert.deepEqual(notices, [{ panelId: id }, { panelId: id }]);
      assert.deepEqual(store.panel(id).chat.filter((item) => item.role === 'user').map((item) => item.content),
        ['/draft-recovery-test']);
    } finally {
      finishCommand('命令成功');
      await running;
    }
  });

  await t.test('已进入历史，命令失败也不会重复恢复为待发输入', async () => {
    const { id } = invoke('panel:create', { kind: 'chat' });
    const pending = call('chat:send', main, id, '/draft-recovery-test', undefined, 0, snapshot('accepted-send'));
    finishCommand('工具执行失败：测试故障');
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.accepted, true);
    assert.equal(result.retainedDraftId, undefined);
    assert.deepEqual(call(GET, main, id), []);
    assert.deepEqual(store.panel(id).chat.filter((item) => item.role === 'user').map((item) => item.content),
      ['/draft-recovery-test']);
  });

  await t.test('入队前失败可取回，入队后刷新失败仍是已接纳', async () => {
    const { id } = invoke('panel:create', { kind: 'chat' });
    const running = invoke('chat:send', id, '/draft-recovery-test');
    const rejected = snapshot('rejected-queue');
    try {
      const keepShot = t.mock.method(attachments, 'keepShot', () => { throw new Error('测试：入队前附件准备失败'); });
      try {
        const refused = await call('chat:enqueue', main, id, '没入队', rejected.shots, 0, rejected);
        assert.equal(refused.ok, false);
        assert.equal(refused.accepted, false);
        assert.equal(refused.retainedDraftId, rejected.id);
      } finally {
        keepShot.mock.restore();
      }
      assert.deepEqual(invoke('chat:outbox', id).queue, []);
      assert.deepEqual(call(GET, main, id), [rejected]);
      assert.equal(call(RESOLVE, main, id, [rejected.id], null), true);
      assert.equal(store.panel(id).draft ?? '', '');

      failNextRefresh = true;
      const accepted = await call('chat:enqueue', main, id, '已入队', undefined, 0, snapshot('accepted-queue'));
      assert.equal(accepted.ok, false);
      assert.equal(accepted.accepted, true);
      assert.equal(accepted.retainedDraftId, undefined);
      assert.deepEqual(invoke('chat:outbox', id).queue.map((item) => item.text), ['已入队']);
      assert.deepEqual(call(GET, main, id), []);
    } finally {
      finishCommand('工具执行失败：停止测试队列');
      await running;
    }
  });

  await t.test('更换文件根和关闭后恢复保留拒绝草稿，换掉面板集合会释放', async () => {
    const createRejectedDraft = async (id, rejected) => {
      const running = invoke('chat:send', id, '/draft-recovery-test');
      try {
        const refused = await call('chat:send', main, id, '忙碌时拒绝', undefined, 0, rejected);
        assert.equal(refused.retainedDraftId, rejected.id);
      } finally {
        finishCommand('命令成功');
        await running;
      }
    };

    const { id } = invoke('panel:create', { kind: 'chat' });
    const rejected = snapshot('workspace-root');
    await createRejectedDraft(id, rejected);
    const anotherWorkspace = path.join(root, 'another-workspace');
    fs.mkdirSync(anotherWorkspace);
    assert.equal(await invoke('ws:open', anotherWorkspace), anotherWorkspace);
    assert.deepEqual(call(GET, main, id), [rejected]);

    const oldPanel = store.panel(id);
    assert.equal(store.flushNow(), true);
    store.load();
    assert.equal(store.panel(id).createdAt, oldPanel.createdAt);
    assert.deepEqual(call(GET, main, id), []);

    const pending = snapshot('close-panel');
    await createRejectedDraft(id, pending);
    assert.equal(invoke('panel:close', id).closed, true);
    assert.deepEqual(call(GET, main, id), []);
    assert.equal(invoke('closed:reopen', id), true);
    assert.deepEqual(call(GET, main, id), [pending]);
  });

  await t.test('关闭或收纳组件时，原面板保留附件、引用、失败稿和读图任务', async () => {
    const sender = Object.assign(new (require('node:events').EventEmitter)(), { id: MAIN });
    const source = { sender };
    const read = (id, field) => call('chat:claimDraftMedia', source, id, field);
    for (const mode of ['close', 'save', 'group']) {
      const { id, createdAt } = invoke('panel:create', { kind: 'chat', title: '待收纳 ' + mode });
      if (mode === 'close') assert.ok(invoke('cmp:declare', id, '已声明'));
      const draft = snapshot('stow-' + mode);
      const stale = await call('chat:steer', source, id, '已过期的插话', undefined, 'ended-run', 'stow-' + mode, 0, draft);
      assert.equal(stale.retainedDraftId, draft.id);
      for (const [field, media] of [['shots', draft.shots], ['quotes', draft.quoted]]) {
        assert.equal(call('chat:setDraftMedia', source, id, field, read(id, field).token, media), true);
      }
      assert.equal(call('chat:startDraftRead', source, id, 'reading', 1), true);
      const text = '收纳前的最新文字：' + mode;
      if (mode === 'close') assert.equal(call('panel:close', source, id, text).closed, true);
      else if (mode === 'save') assert.ok(call('cmp:save', source, id, '', undefined, text));
      else {
        const { findPanel } = require('../dist/main/workspace');
        const group = findPanel(store.state, id).tab.id;
        assert.ok(call('cmp:saveGroup', source, group, undefined, undefined, { [id]: text }));
      }
      assert.equal(store.panel(id), undefined);
      assert.equal(call(GET, source, id).length, 0, '休眠时宿主还没有读权限');
      assert.equal(call('chat:finishDraftRead', source, id, 'reading', draft.shots, ''), true);
      const clone = invoke('cmp:clone', id);
      assert.ok(clone && clone !== id);
      assert.equal(read(clone, 'shots').value, null);
      assert.equal(read(clone, 'quotes').value, null);
      assert.deepEqual(call(GET, source, clone), []);
      assert.equal(invoke('cmp:create', id), id);
      assert.equal(store.panel(id).createdAt, createdAt);
      assert.equal(store.panel(id).draft, text);
      assert.deepEqual(read(id, 'shots').value, draft.shots);
      assert.deepEqual(read(id, 'quotes').value, draft.quoted);
      assert.deepEqual(call(GET, source, id), [draft]);
      assert.equal(call('chat:getDraftReads', source, id).ready[0].id, 'reading');

      assert.equal(call('chat:startDraftRead', source, id, 'to-discard', 1), true);
      assert.ok(invoke('cmp:save', id, ''));
      assert.equal(sender.listenerCount('destroyed'), 1);
      invoke('cmp:remove', id);
      assert.equal(sender.listenerCount('destroyed'), 0, '永久删除释放暂存和源渲染器监听');
      assert.equal(call('chat:finishDraftRead', source, id, 'to-discard', draft.shots, ''), false);
    }
  });

  await t.test('隐私会话不能声明或被收纳，开启隐私撤除之前的组件本体', () => {
    const { findPanel, firstTabGroup } = require('../dist/main/workspace');
    const privateText = 'PRIVATE-CHAT-ONLY-405';
    const privateDraft = 'PRIVATE-DRAFT-ONLY-405';
    const first = firstTabGroup(store.state.layout);
    const { id } = invoke('panel:create', { kind: 'chat', title: '隐私测试', privacy: true,
      chat: [{ id: 'm-private', role: 'user', content: privateText }] }, { where: 'main', tabId: first.id, mode: 'right' });
    invoke('panel:patch', id, { draft: privateDraft });
    const stowFile = path.join(userData, 'components', id + '.json');
    assert.equal(invoke('cmp:declare', id, '不能声明'), null);
    assert.equal(call('cmp:save', main, id, '', undefined, privateDraft), null);
    const group = findPanel(store.state, id).tab.id;
    const normal = invoke('panel:create', { kind: 'chat', title: '普通同组' }, { where: 'main', tabId: group, mode: 'center' });
    assert.equal(call('cmp:saveGroup', main, group, undefined, undefined, { [id]: privateDraft }), 1);
    assert.ok(store.panel(id));
    assert.equal(store.panel(normal.id), undefined);
    assert.ok(!fs.existsSync(stowFile));
    assert.ok(!invoke('cmp:list').some((ref) => ref.id === id));
    const dir = path.join(userData, 'components');
    for (const name of fs.readdirSync(dir)) {
      const data = fs.readFileSync(path.join(dir, name), 'utf8');
      assert.ok(!data.includes(privateText) && !data.includes(privateDraft));
    }

    const former = invoke('panel:create', { kind: 'chat', title: '先声明再无痕',
      chat: [{ id: 'm-former', role: 'user', content: '原组件中含对话' }] });
    assert.ok(invoke('cmp:declare', former.id, '原组件本体'));
    const formerFile = path.join(userData, 'components', former.id + '.json');
    assert.ok(fs.existsSync(formerFile));
    const unlink = fs.unlinkSync;
    const lock = t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === formerFile) throw new Error('夹具锁住原组件本体');
      return unlink(file);
    });
    try {
      assert.throws(() => invoke('settings:setPrivacy', former.id, true), /夹具锁住原组件本体/);
      assert.equal(store.panelPrivacy(former.id), false);
      assert.ok(fs.existsSync(formerFile));
    } finally {
      lock.mock.restore();
    }
    assert.equal(invoke('settings:setPrivacy', former.id, true), true);
    assert.ok(!fs.existsSync(formerFile));
    assert.ok(!invoke('cmp:list').some((ref) => ref.id === former.id));
    assert.equal(store.panel(former.id).chat[0].content, '原组件中含对话');
  });

  await t.test('插话目标轮次结束后马上归位，原发件窗关闭也可接回', async () => {
    const { id } = invoke('panel:create', { kind: 'chat' });
    const running = invoke('chat:send', id, '/draft-recovery-test');
    const oldRun = invoke('chat:outbox', id).runId;
    const detached = { sender: { id: FLOAT } };
    floatingWindowId = store.detachPanel(id).id;
    invoke('panel:patch', id, { title: '浮窗中的插话' });
    finishCommand('命令成功');
    await running;

    const original = snapshot('stale-steer');
    const pending = call('chat:steer', detached, id, '旧轮插话', undefined, oldRun, 'old-steer', 0, original);
    assert.equal(invoke('window:attach', floatingWindowId), true);
    detached.sender.destroyed = true;
    const refused = await pending;
    assert.equal(refused.stale, true);
    assert.deepEqual(call(GET, detached, id), []);
    assert.deepEqual(call(GET, main, id), [original], '已经关闭发件窗时，原始插话只能从当前宿主接回');
    assert.equal(refused.accepted, false);
    assert.equal(refused.retainedDraftId, original.id);

    const another = invoke('chat:send', id, '/draft-recovery-test');
    try {
      const tagged = snapshot('stale-tagged-steer');
      const stale = await call('chat:steer', main, id, '@部门:「夹具」 也属于旧轮',
        undefined, oldRun, 'old-tagged-steer', 0, tagged);
      assert.equal(stale.stale, true);
      assert.equal(stale.accepted, false);
      assert.equal(stale.retainedDraftId, tagged.id);
      const outbox = invoke('chat:outbox', id);
      assert.deepEqual(outbox.steer, []);
      assert.deepEqual(outbox.queue, []);
      assert.deepEqual(call(GET, main, id), [original, tagged]);

      const oldRpc = invoke('chat:steer', id, 'HTTP 旧轮', undefined, oldRun, 'old-rpc-steer', 0, snapshot('rpc-steer'));
      assert.equal(oldRpc.stale, true);
      assert.equal(oldRpc.accepted, undefined);
      assert.equal(oldRpc.retainedDraftId, undefined);
      const rpcTagged = invoke('chat:steer', id, '@部门:「夹具」 HTTP 旧行为',
        undefined, oldRun, 'old-rpc-tagged', 0, snapshot('rpc-tagged-steer'));
      assert.deepEqual(rpcTagged, { ok: true, queued: true });
      assert.equal(invoke('chat:outbox', id).queue.length, 1);
      assert.deepEqual(call(GET, main, id), [original, tagged]);
    } finally {
      finishCommand('工具执行失败：保留测试队列');
      await another;
    }
  });

  await t.test('插话入盒后通知失败仍算接纳，相同 clientId 不会再插入', async () => {
    const { id } = invoke('panel:create', { kind: 'chat' });
    const running = invoke('chat:send', id, '/draft-recovery-test');
    const run = invoke('chat:outbox', id).runId;
    const original = snapshot('accepted-steer');
    try {
      failNextSteerNotice = true;
      const accepted = await call('chat:steer', main, id, '插进收件盒', undefined, run, 'accepted-steer', 0, original);
      assert.equal(accepted.ok, false);
      assert.equal(accepted.accepted, true);
      assert.equal(accepted.retainedDraftId, undefined);
      assert.deepEqual(invoke('chat:outbox', id).steer.map((item) => item.text), ['插进收件盒']);
      assert.deepEqual(call(GET, main, id), []);

      const duplicate = await call('chat:steer', main, id, '重试同一插话',
        undefined, '过期轮次', 'accepted-steer', 0, original);
      assert.deepEqual(duplicate, { ok: true, duplicate: true, accepted: true });
      assert.equal(invoke('chat:outbox', id).steer.length, 1);
      assert.deepEqual(call(GET, main, id), []);
    } finally {
      finishCommand('工具执行失败：保留测试队列');
      await running;
    }
  });

  await t.test('现行轮次的点名插话按真实入队位置确认 clientId', async () => {
    const { id } = invoke('panel:create', { kind: 'chat' });
    const running = invoke('chat:send', id, '/draft-recovery-test');
    const run = invoke('chat:outbox', id).runId;
    const original = snapshot('rejected-tagged-steer');
    const tagged = '@预设:「coder」 留给下轮';
    try {
      const keepShot = t.mock.method(attachments, 'keepShot', () => { throw new Error('测试：点名插话入队前附件准备失败'); });
      try {
        const refused = await call('chat:steer', main, id, tagged, original.shots, run, 'tagged-steer', 0, original);
        assert.equal(refused.ok, false);
        assert.equal(refused.accepted, false);
        assert.equal(refused.retainedDraftId, original.id);
      } finally {
        keepShot.mock.restore();
      }
      assert.deepEqual(invoke('chat:outbox', id).queue, []);
      assert.deepEqual(call(GET, main, id), [original]);
      assert.equal(call(RESOLVE, main, id, [original.id], null), true);

      const retry = snapshot('retry-tagged-steer');
      failNextRefresh = true;
      const queued = await call('chat:steer', main, id, tagged, undefined, run, 'tagged-steer', 0, retry);
      assert.equal(queued.ok, false);
      assert.equal(queued.accepted, true);
      assert.equal(queued.retainedDraftId, undefined);
      assert.deepEqual(invoke('chat:outbox', id).queue.map((item) => item.text), [tagged]);
      assert.deepEqual(call(GET, main, id), []);

      const duplicate = await call('chat:steer', main, id, tagged, undefined, '过期轮次', 'tagged-steer', 0, retry);
      assert.deepEqual(duplicate, { ok: true, duplicate: true, accepted: true });
      assert.equal(invoke('chat:outbox', id).queue.length, 1);
    } finally {
      finishCommand('工具执行失败：保留测试队列');
      await running;
    }
  });
});
