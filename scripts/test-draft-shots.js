const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { bootTestHost } = require('./headless-test-host.cjs');

const CLAIM = 'chat:claimDraftMedia';
const SET = 'chat:setDraftMedia';
const MAIN = 101;
const FLOAT = 102;
const stranger = 103;

test('未发送附件只随面板在原生窗口中交接', async (t) => {
  const { root, workspace, userData, handlers, invoke, store } = await bootTestHost(t);
  assert.equal(typeof handlers.get(CLAIM), 'function', '原生草稿领取入口已经注册');
  assert.equal(typeof handlers.get(SET), 'function', '原生草稿更新入口已经注册');
  const { rpcPick } = require('../dist/main/rpc');
  assert.equal(rpcPick(CLAIM), undefined);
  assert.equal(rpcPick(SET), undefined);

  const { setHost } = require('../dist/main/host');
  const { windows } = require('../dist/main/windows');
  const { firstTabGroup } = require('../dist/main/workspace');
  let floatingWindowId = null;
  t.mock.method(windows, 'isMain', (id) => id === MAIN);
  t.mock.method(windows, 'windowIdOf', (id) => (id === FLOAT ? floatingWindowId : null));
  const broadcasts = [];
  t.mock.method(windows, 'broadcast', () => broadcasts.push('workspace'));
  setHost({
    windowFromEvent: (event) => event?.sender ? {
      webContentsId: event.sender.id,
      isDestroyed: () => Boolean(event.sender.destroyed),
    } : null,
    broadcast: (...message) => broadcasts.push(message),
  });
  const call = (channel, senderId, ...args) => handlers.get(channel)(
    senderId == null ? null : { sender: { id: senderId } },
    ...args,
  );
  const claim = (sender, panelId, field = 'shots') => call(CLAIM, sender, panelId, field);
  const set = (sender, panelId, token, value, field = 'shots') => call(SET, sender, panelId, field, token, value);
  // 原生停靠会在修改布局后提交 refresh；这里用真实 Store 与 IPC 同样走一次刷新。
  const refreshPanel = (id) => invoke('panel:patch', id, { title: '测试面板' });

  const panel = invoke('panel:create', { kind: 'chat' });
  const id = panel.id;
  assert.equal(invoke('panel:patch', id, { draft: '文本草稿' }).draft, '文本草稿');
  const firstImage = 'data:image/png;base64,aXNvbGF0ZWQtZHJhZnQ=';
  const secondImage = path.join(workspace, 'fixture.png');

  await t.test('只给当前宿主发凭据，保持 unset 和明确清空的区别', () => {
    assert.equal(claim(FLOAT, id), null);
    assert.equal(claim(stranger, id), null);
    assert.equal(claim(null, id), null);
    assert.equal(claim(MAIN, 'absent'), null);
    assert.equal(claim(MAIN, ['invalid']), null);

    const initial = claim(MAIN, id);
    assert.equal(initial.value, null);
    assert.ok(Number.isSafeInteger(initial.token));
    const second = claim(MAIN, id);
    assert.notEqual(second.token, initial.token);
    assert.equal(second.value, null);
    assert.equal(set(MAIN, id, initial.token, [firstImage]), false);
    assert.equal(set(stranger, id, second.token, [firstImage]), false);
    assert.equal(set(MAIN, id, second.token, firstImage), false);
    assert.equal(set(MAIN, id, second.token, [4]), false);
    assert.equal(set(MAIN, id, second.token, Array(1)), false);
    assert.equal(set(MAIN, id, String(second.token), [firstImage]), false);
    assert.equal(set(MAIN, id, second.token, [firstImage, secondImage]), true);
    const held = claim(MAIN, id);
    assert.deepEqual(held.value, [firstImage, secondImage]);
    assert.equal(set(MAIN, id, held.token, []), true);
    assert.deepEqual(claim(MAIN, id).value, []);
  });

  await t.test('引用与附件使用不同凭据，引用字段完整保留', () => {
    const shots = claim(MAIN, id);
    const refs = claim(MAIN, id, 'quotes');
    const quoted = [
      { id: 'q-text', type: 'text', content: '原始引用', source: '助手' },
      { id: 'q-second', type: 'text', content: '第二条引用', source: '用户' },
    ];
    assert.equal(refs.value, null);
    assert.notEqual(shots.token, refs.token);
    assert.equal(claim(MAIN, id, 'bad-field'), null);
    assert.equal(set(MAIN, id, refs.token, quoted, 'bad-field'), false);
    assert.equal(set(MAIN, id, refs.token, quoted), false);
    assert.equal(set(MAIN, id, refs.token, [firstImage], 'quotes'), false);
    assert.equal(set(MAIN, id, refs.token, [{ id: 'invalid' }], 'quotes'), false);
    assert.equal(set(MAIN, id, shots.token, [firstImage]), true);
    assert.equal(set(MAIN, id, refs.token, quoted, 'quotes'), true);
    assert.deepEqual(claim(MAIN, id, 'quotes').value, quoted);
    assert.deepEqual(claim(MAIN, id).value, [firstImage]);
  });

  await t.test('浮出和归位只转移快照，限制旧窗口与旧凭据', () => {
    const before = claim(MAIN, id);
    assert.equal(set(MAIN, id, before.token, [firstImage, secondImage]), true);
    floatingWindowId = store.detachPanel(id).id;
    refreshPanel(id);

    assert.equal(set(MAIN, id, before.token, []), false, '新窗口尚未领取时旧窗口也失去写入资格');
    assert.equal(claim(MAIN, id), null);
    const detached = claim(FLOAT, id);
    assert.deepEqual(detached.value, [firstImage, secondImage]);
    assert.equal(set(FLOAT, id, before.token, []), false);
    assert.equal(set(FLOAT, id, detached.token, [secondImage]), true);
    assert.equal(invoke('window:attach', floatingWindowId), true);
    assert.equal(set(FLOAT, id, detached.token, []), false);
    assert.equal(set(MAIN, id, before.token, []), false, '回到原窗后不能复活第一次的凭据');
    const back = claim(MAIN, id);
    assert.deepEqual(back.value, [secondImage]);

    // 即便浮窗从未 claim，转出再转回也不能恢复旧凭据。
    const temporary = store.detachPanel(id);
    floatingWindowId = temporary.id;
    refreshPanel(id);
    assert.equal(invoke('window:attach', floatingWindowId), true);
    assert.equal(set(MAIN, id, back.token, []), false);
    assert.deepEqual(claim(MAIN, id).value, [secondImage]);
  });

  await t.test('挂在浮窗里的悬浮面板仍认实际所属窗口', () => {
    const base = invoke('panel:create', { kind: 'code', look: { showChat: true } });
    assert.ok(claim(MAIN, base.id), '带对话侧栏的功能面板也可以领取媒体');
    const stay = store.detachPanel(base.id);
    floatingWindowId = stay.id;
    const initial = claim(MAIN, id);
    assert.equal(set(MAIN, id, initial.token, [firstImage]), true);
    invoke('panel:float', id, stay.id, stay.root.id, { rx: 0, ry: 0, width: 400, height: 400 });
    assert.equal(store.panel(id).float.host, stay.id);
    assert.equal(claim(MAIN, id), null);
    assert.deepEqual(claim(FLOAT, id).value, [firstImage]);
    invoke('panel:dockFloat', id, { where: 'main', tabId: firstTabGroup(store.state.layout).id, mode: 'center' });
    assert.deepEqual(claim(MAIN, id).value, [firstImage]);
  });

  await t.test('便签开成独立窗，失败仍在原宿主，成功后转移媒体和读取状态', (detachTest) => {
    const memo = invoke('panel:create', { kind: 'chat', title: '便签转窗夹具' });
    const anchor = firstTabGroup(store.state.layout).id;
    const oldWindowId = floatingWindowId;
    const quotes = [{ id: 'memo-quote', type: 'text', content: '便签里的引用' }];
    const getReads = (sender) => call('chat:getDraftReads', sender, memo.id);
    const source = Object.assign(new EventEmitter(), { id: MAIN });
    const event = { sender: source };
    let attempted;
    let allowOpen = false;
    detachTest.mock.method(windows, 'openFloating', (windowId) => {
      attempted = windowId;
      if (!allowOpen) return null;
      floatingWindowId = windowId;
      return {};
    });

    try {
      assert.equal(invoke('panel:float', memo.id, 'main', anchor, { rx: 0, ry: 0, width: 400, height: 400 }), true);
      const originalFloat = { ...store.panel(memo.id).float };
      assert.equal(originalFloat.host, 'main');
      assert.equal(originalFloat.anchor, anchor);
      const shotLease = claim(MAIN, memo.id);
      const quoteLease = claim(MAIN, memo.id, 'quotes');
      assert.equal(set(MAIN, memo.id, shotLease.token, [firstImage]), true);
      assert.equal(set(MAIN, memo.id, quoteLease.token, quotes, 'quotes'), true);
      assert.equal(handlers.get('chat:startDraftRead')(event, memo.id, 'memo-read', 1), true);
      const inProgress = { pending: 1, ready: [] };
      assert.deepEqual(getReads(MAIN), inProgress);

      assert.equal(call('panel:openFloat', MAIN, memo.id), false);
      assert.ok(attempted);
      assert.equal(store.state.floating.some(win => win.id === attempted), false);
      assert.deepEqual(store.panel(memo.id).float, originalFloat);
      assert.equal(set(MAIN, memo.id, shotLease.token, [firstImage, secondImage]), true);
      assert.equal(set(MAIN, memo.id, quoteLease.token, quotes, 'quotes'), true);
      assert.deepEqual(getReads(MAIN), inProgress);

      allowOpen = true;
      assert.equal(call('panel:openFloat', MAIN, memo.id), true);
      const newWindow = store.state.floating.find(win => win.id === attempted);
      assert.deepEqual(newWindow?.root.panels, [memo.id]);
      const newShots = claim(FLOAT, memo.id);
      assert.ok(newShots, '显示这块便签的独立窗必须能领取原图片');
      assert.deepEqual(newShots.value, [firstImage, secondImage]);
      assert.deepEqual(claim(FLOAT, memo.id, 'quotes')?.value, quotes);
      assert.deepEqual(getReads(FLOAT), inProgress);
      assert.equal(store.panel(memo.id).float, undefined);

      assert.equal(set(MAIN, memo.id, shotLease.token, []), false);
      assert.equal(set(MAIN, memo.id, quoteLease.token, [], 'quotes'), false);
      assert.equal(claim(MAIN, memo.id), null);
      assert.equal(claim(MAIN, memo.id, 'quotes'), null);
      assert.equal(getReads(MAIN), null);
    } finally {
      handlers.get('chat:finishDraftRead')(event, memo.id, 'memo-read', [], '');
      invoke('panel:close', memo.id);
      invoke('closed:forget', memo.id);
      floatingWindowId = oldWindowId;
    }
  });

  await t.test('附件没有进入面板、持久化状态或广播', () => {
    broadcasts.length = 0;
    const ticket = claim(MAIN, id);
    assert.equal(set(MAIN, id, ticket.token, [firstImage]), true);
    assert.deepEqual(broadcasts, []);
    assert.equal(store.panel(id).draft, '文本草稿');
    assert.equal(JSON.stringify(invoke('ws:state')).includes(firstImage), false);
    assert.equal(store.flushNow(), true);
    assert.equal(fs.readFileSync(path.join(userData, 'workspace.json'), 'utf8').includes(firstImage), false);
  });

  await t.test('仅切换文件根时，原面板、凭据和待发附件仍有效', async () => {
    const panels = store.state.panels;
    const first = claim(MAIN, id);
    assert.equal(set(MAIN, id, first.token, [firstImage]), true);
    const anotherWorkspace = path.join(root, 'second-workspace');
    fs.mkdirSync(anotherWorkspace);
    assert.equal(await invoke('ws:open', anotherWorkspace), anotherWorkspace);
    assert.equal(store.state.panels, panels, '文件根切换保留会话面板表');
    assert.equal(set(MAIN, id, first.token, [secondImage]), true, '文件根切换保留原持有窗口的凭据');
    const switched = claim(MAIN, id);
    assert.deepEqual(switched.value, [secondImage]);
    assert.equal(await invoke('ws:open', workspace), workspace);
    assert.equal(set(MAIN, id, switched.token, [firstImage, secondImage]), true);
    assert.deepEqual(claim(MAIN, id).value, [firstImage, secondImage]);
  });

  await t.test('重新载入释放旧媒体，可恢复关闭保留媒体并换掉旧凭据，彻底删除释放媒体', () => {
    const panels = store.state.panels;
    const createdAt = store.panel(id).createdAt;
    const beforeLoad = claim(MAIN, id);
    assert.equal(set(MAIN, id, beforeLoad.token, [firstImage]), true);
    assert.equal(store.flushNow(), true);
    store.load();
    assert.notEqual(store.state.panels, panels);
    assert.equal(store.panel(id).createdAt, createdAt);
    assert.equal(set(MAIN, id, beforeLoad.token, []), false);
    const afterLoad = claim(MAIN, id);
    assert.equal(afterLoad.value, null);
    assert.equal(set(MAIN, id, afterLoad.token, [firstImage]), true);
    assert.equal(invoke('panel:close', id).closed, true);
    assert.equal(claim(MAIN, id), null);
    assert.equal(invoke('closed:reopen', id), true);
    assert.deepEqual(claim(MAIN, id).value, [firstImage]);
    assert.equal(set(MAIN, id, afterLoad.token, []), false);

    assert.equal(invoke('panel:close', id).closed, true);
    const { closedFile } = require('../dist/main/store-panel-archive');
    const archive = fs.readFileSync(closedFile(id), 'utf8');
    assert.ok(!archive.includes(firstImage), '待发媒体不能进入归档文件');
    invoke('closed:forget', id);
    assert.equal(invoke('closed:reopen', id), false);
    // 模拟外部恢复同一归档文件，再验证已彻底删除的内存图不再关联。
    fs.writeFileSync(closedFile(id), archive);
    assert.equal(invoke('closed:reopen', id), true);
    assert.equal(claim(MAIN, id).value, null);
  });

  await t.test('同一来源重试完成时只确认首次图片', () => {
    const source = Object.assign(new EventEmitter(), { id: MAIN });
    const event = { sender: source };
    const fresh = invoke('panel:create', { kind: 'chat' });
    invoke('panel:patch', fresh.id, { draft: '完成回执夹具' });
    const readId = 'lost-finish-receipt';
    const finish = (images, error) => handlers.get('chat:finishDraftRead')(event, fresh.id, readId, images, error);
    const peek = () => handlers.get('chat:getDraftReads')(event, fresh.id);

    assert.equal(handlers.get('chat:startDraftRead')(event, fresh.id, readId, 1), true);
    assert.equal(finish([firstImage], '首次结果'), true);
    assert.equal(call('chat:finishDraftRead', FLOAT, fresh.id, readId, [secondImage], ''), false);
    assert.equal(finish([firstImage, secondImage], ''), false, '重试也遵守原批次张数');
    const beforeConsumption = finish([secondImage], '重试不能覆盖首次结果');
    assert.deepEqual(peek(), { pending: 0, ready: [{ id: readId, shots: [firstImage], error: '首次结果' }] });

    const lease = claim(MAIN, fresh.id);
    assert.equal(handlers.get(SET)(event, fresh.id, 'shots', lease.token, [firstImage], [readId]), true);
    assert.deepEqual(peek(), { pending: 0, ready: [] });
    assert.equal(call('chat:finishDraftRead', FLOAT, fresh.id, readId, [secondImage], ''), false);
    const afterConsumption = finish([secondImage], '已消费的结果也不能再发布');
    assert.deepEqual(peek(), { pending: 0, ready: [] });
    assert.deepEqual(claim(MAIN, fresh.id).value, [firstImage]);

    assert.equal(invoke('panel:close', fresh.id).closed, true);
    assert.equal(invoke('closed:forget', fresh.id).report.failed.length, 0);
    assert.equal(invoke('closed:reopen', fresh.id), false);
    assert.equal(finish([secondImage], ''), false);
    assert.deepEqual({ beforeConsumption, afterConsumption }, { beforeConsumption: true, afterConsumption: true });
  });

  await t.test('未完成的读取只接受原来源，崩溃和超时解锁，彻底删除拒绝迟到回调', (readingTest) => {
    const CREATE = 'chat:startDraftRead';
    const COMPLETE = 'chat:finishDraftRead';
    const GET = 'chat:getDraftReads';
    const source = new EventEmitter();
    source.id = MAIN;
    const sender = channel => (...args) => handlers.get(channel)({ sender: source }, ...args);
    const starter = sender(CREATE);
    const finish = sender(COMPLETE);
    const peek = sender(GET);
    const fresh = invoke('panel:create', { kind: 'chat' });
    assert.equal(starter(fresh.id, 'first', 1), true);
    assert.equal(starter(fresh.id, 'first', 1), false);
    assert.deepEqual(peek(fresh.id), { pending: 1, ready: [] });
    assert.equal(call(COMPLETE, FLOAT, fresh.id, 'first', [firstImage], ''), false);
    source.emit('render-process-gone');
    assert.equal(peek(fresh.id).pending, 0);
    assert.match(peek(fresh.id).ready[0].error, /图片读取已中断/);
    assert.equal(finish(fresh.id, 'first', [firstImage], ''), false);
    const token = sender(CLAIM)(fresh.id, 'shots').token;
    assert.equal(sender(SET)(fresh.id, 'shots', token, [], ['first']), true);
    assert.deepEqual(peek(fresh.id), { pending: 0, ready: [] });
    assert.equal(starter(fresh.id, 'first', 1), false);

    assert.equal(starter(fresh.id, 'destroyed', 1), true);
    source.emit('destroyed');
    assert.equal(finish(fresh.id, 'destroyed', [firstImage], ''), false);
    assert.equal(sender(SET)(fresh.id, 'shots', token, [], ['destroyed']), true);

    const { DRAFT_READ_TIMEOUT_MS } = require('../dist/shared/chat-draft');
    readingTest.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(starter(fresh.id, 'deadline', 1), true);
    readingTest.mock.timers.tick(DRAFT_READ_TIMEOUT_MS - 1);
    assert.equal(peek(fresh.id).pending, 1);
    readingTest.mock.timers.tick(1);
    assert.equal(peek(fresh.id).pending, 0);
    assert.match(peek(fresh.id).ready[0].error, /图片读取已中断/);
    assert.equal(finish(fresh.id, 'deadline', [firstImage], ''), false);
    assert.equal(sender(SET)(fresh.id, 'shots', token, [], ['deadline']), true);
    assert.equal(finish(fresh.id, 'deadline', [firstImage], ''), false);
    readingTest.mock.timers.reset();

    assert.equal(starter(fresh.id, 'forget', 1), true);
    assert.equal(invoke('panel:close', fresh.id).closed, true);
    invoke('closed:forget', fresh.id);
    assert.equal(finish(fresh.id, 'forget', [firstImage], ''), false);
    assert.equal(invoke('closed:reopen', fresh.id), false);
    assert.equal(source.listenerCount('render-process-gone'), 0);
    assert.equal(source.listenerCount('destroyed'), 0);
  });

  await t.test('不留痕会话关闭不能留下归档，就算仅有图片草稿', () => {
    const privatePanel = invoke('panel:create', { kind: 'chat', privacy: true });
    const lease = claim(MAIN, privatePanel.id);
    assert.equal(set(MAIN, privatePanel.id, lease.token, [firstImage]), true);
    assert.equal(invoke('panel:close', privatePanel.id).closed, true);
    assert.equal(invoke('closed:reopen', privatePanel.id), false);
    assert.equal(claim(MAIN, privatePanel.id), null);
  });
});
