const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

test('真实主进程待发与插话入口', async (t) => {
  let resolveCommand;
  const command = Symbol.for('ensoul.test.chatQueueCommand');
  globalThis[command] = () => new Promise((resolve) => { resolveCommand = resolve; });
  t.after(() => { delete globalThis[command]; });
  const { store, tasks, invoke } = await bootTestHost(t, { prepare(root) {
    const fixturePlugin = path.join(root, 'plugins', 'chat-queue-command');
    fs.mkdirSync(fixturePlugin, { recursive: true });
    fs.writeFileSync(path.join(fixturePlugin, 'index.js'), [
      'module.exports = { name: "Queue fixture", setup(api) {',
      '  api.addCommand({ id: "queue-test" }, () => globalThis[Symbol.for("ensoul.test.chatQueueCommand")]());',
      '  api.addCommand({ id: "queue-restart" }, (_args, ctx) => {',
      '    api.ask({ panelId: ctx.panelId, text: "测试重启闸门", defer: { label: "稍后" }, then: { tool: "restart_project" } });',
      '    return "已提交";',
      '  });',
      '  api.addTool({ name: "queue-answer", description: "测试回答", parameters: {} }, ({ cancelled }) => cancelled ? "已跳过" : "已回答");',
      '  api.addCommand({ id: "queue-question" }, (_args, ctx) => {',
      '    api.ask({ panelId: ctx.panelId, text: "测试问答", questions: [{ id: "choice", label: "是否继续？" }], then: { tool: "queue-answer" } });',
      '    return "已提问";',
      '  });',
      '} };',
    ].join('\n'));
  } });

  const restart = t.mock.method(require('../dist/main/project'), 'restart', async () => {
    throw new Error('待发测试夹具不执行真实重启');
  });
  t.after(() => { assert.equal(restart.mock.callCount(), 0); });

  await t.test('批量审批包含结构化问题，原 HUD 摘要保持原样', async () => {
    const { id } = invoke('panel:create', { kind: 'chat', title: '审批批量测试' });
    assert.equal((await invoke('chat:send', id, '/queue-question')).ok, true);
    try {
      const legacy = invoke('chat:asks').find((row) => row.panelId === id);
      assert.deepEqual(legacy, { panelId: id, title: '审批批量测试', text: '测试问答', confirm: '确认' });
      const withDetails = invoke('chat:asks', true).find((row) => row.panelId === id);
      assert.deepEqual(withDetails.ask, invoke('chat:askState', id).ask);
      assert.ok(withDetails.ask.questions.length);
    } finally {
      assert.equal(await invoke('chat:askCancel', id), true);
    }
    assert.ok(!invoke('chat:asks', true).some((row) => row.panelId === id));
  });

  await t.test('恢复归档时已撤单的队首不会复活或阻塞新的待发消息', async () => {
    const owner = invoke('panel:create', { kind: 'chat', title: '发起人' });
    const worker = invoke('panel:create', { kind: 'chat', title: '承办人' });
    const task = tasks.submit({ panelId: worker.id, requestId: 'queued', text: '待撤的任务' }, { panelId: owner.id }).task;
    assert.equal(invoke('chat:outbox', worker.id).queue[0].taskId, task.id);
    assert.equal(invoke('panel:close', worker.id).closed, true);
    assert.equal(invoke('tasks:cancel', task.id, owner.id).ok, true);
    assert.equal(invoke('closed:reopen', worker.id), true);
    await new Promise(setImmediate);

    assert.equal(invoke('chat:enqueue', worker.id, '恢复后发送的消息').ok, true);
    await new Promise(setImmediate);
    assert.ok(store.panel(worker.id).chat.some((message) => message.role === 'user' && message.content === '恢复后发送的消息'));
    assert.deepEqual(invoke('chat:outbox', worker.id).queue, []);
    assert.deepEqual(store.panel(worker.id).outbox, []);
    assert.equal(invoke('tasks:get', task.id, owner.id).status, 'cancelled');
  });

  await t.test('成功收尾接续待发首条，重复和过期插话按轮次处理', async () => {
    const panel = invoke('panel:create', { kind: 'chat', title: '正常接力' });
    const running = invoke('chat:send', panel.id, '/queue-test');
    assert.equal(typeof resolveCommand, 'function');
    const runId = invoke('chat:outbox', panel.id).runId;
    assert.ok(runId);

    const first = invoke('chat:enqueue', panel.id, '先发待发条目').item;
    assert.equal(invoke('chat:queueEdit', panel.id, first.id, '编辑后的首条').ok, true);
    const removable = invoke('chat:enqueue', panel.id, '待移除的手写消息').item;
    assert.equal(invoke('chat:queueRemove', panel.id, removable.id).ok, true);
    const owner = invoke('panel:create', { kind: 'chat', title: '派单发起人' });
    const task = tasks.submit({ panelId: panel.id, requestId: 'cancel-via-outbox', text: '待撤任务' }, { panelId: owner.id }).task;
    assert.equal(invoke('chat:queueEdit', panel.id, task.id, '不支持改写').ok, false);
    assert.equal(invoke('chat:queueSteer', panel.id, task.id, runId).ok, false);
    assert.equal(invoke('chat:queueRemove', panel.id, task.id).ok, true);
    assert.equal(invoke('tasks:get', task.id, owner.id).status, 'cancelled');
    const second = invoke('chat:enqueue', panel.id, '优先插话').item;
    assert.equal(invoke('chat:queueSteer', panel.id, second.id, 'earlier-run').stale, true);
    assert.equal(invoke('chat:queueSteer', panel.id, second.id, runId).ok, true);
    assert.equal(invoke('chat:steer', panel.id, '插话只记一次', undefined, runId, 'client-1').ok, true);
    assert.equal(invoke('chat:steer', panel.id, '插话只记一次', undefined, runId, 'client-1').duplicate, true);
    assert.deepEqual(invoke('chat:outbox', panel.id).steer.map((item) => item.text), ['优先插话', '插话只记一次']);

    resolveCommand('命令成功');
    assert.equal((await running).ok, true);
    await new Promise(setImmediate);
    const state = invoke('chat:outbox', panel.id);
    assert.equal(state.runId, '');
    assert.deepEqual(state.steer, []);
    assert.deepEqual(state.queue.map((item) => item.text), ['优先插话', '插话只记一次']);
    assert.deepEqual(store.panel(panel.id).chat.filter((item) => item.role === 'user').map((item) => item.content),
      ['/queue-test', '编辑后的首条']);
  });

  await t.test('命令失败时保留待发首条，未领走的插话重投在它后面', async () => {
    const panel = invoke('panel:create', { kind: 'chat', title: '失败收尾' });
    const running = invoke('chat:send', panel.id, '/queue-test');
    const runId = invoke('chat:outbox', panel.id).runId;
    assert.ok(runId);
    assert.equal(invoke('chat:enqueue', panel.id, '先排队').ok, true);
    assert.equal(invoke('chat:steer', panel.id, '后插话', undefined, runId).ok, true);

    resolveCommand('工具执行失败：测试故障');
    assert.equal((await running).ok, false);
    await new Promise(setImmediate);
    const state = invoke('chat:outbox', panel.id);
    assert.equal(state.runId, '');
    assert.deepEqual(state.steer, []);
    assert.deepEqual(state.queue.map((item) => item.text), ['先排队', '后插话']);
    assert.deepEqual(store.panel(panel.id).chat.filter((item) => item.role === 'user').map((item) => item.content),
      ['/queue-test']);
  });

  for (const armBeforeStop of [false, true]) {
    await t.test(armBeforeStop ? '重启挂起期间按停的会话在撤销重启后仍暂停'
      : '重启挂起前按停的会话在撤销重启后仍暂停', async () => {
      const owner = invoke('panel:create', { kind: 'chat', title: '重启发起人' });
      const panel = invoke('panel:create', { kind: 'chat', title: '主动停止队列' });
      const running = invoke('chat:send', panel.id, '/queue-test');
      const text = '主动停止后保留';
      const arm = async () => {
        assert.equal((await invoke('chat:send', owner.id, '/queue-restart')).ok, true);
        assert.equal(invoke('chat:askDefer', owner.id).ok, true);
      };
      try {
        assert.equal(invoke('chat:enqueue', panel.id, text).ok, true);
        if (armBeforeStop) await arm();
        assert.equal(invoke('chat:stop', panel.id), true);
        resolveCommand('迟到的命令完成');
        assert.equal((await running).ok, false);
        if (!armBeforeStop) await arm();
        assert.deepEqual(invoke('chat:outbox', panel.id).queue.map(item => item.text), [text]);

        assert.equal(await invoke('chat:askCancel', owner.id), true);
        await new Promise(setImmediate);
        assert.deepEqual(invoke('chat:outbox', panel.id).queue.map(item => item.text), [text]);
        assert.deepEqual(store.panel(panel.id).chat.filter(message => message.role === 'user').map(message => message.content),
          ['/queue-test']);
      } finally {
        resolveCommand?.('夹具清理');
        await running;
        await invoke('chat:askCancel', owner.id);
      }
    });
  }

  await t.test('重启请求挂起时暂停发送，取消后恢复手写待发与派单', async () => {
    const owner = invoke('panel:create', { kind: 'chat', title: '重启发起人' });
    const manual = invoke('panel:create', { kind: 'chat', title: '手写待发' });
    const worker = invoke('panel:create', { kind: 'chat', title: '派单承办' });
    assert.equal((await invoke('chat:send', owner.id, '/queue-restart')).ok, true);
    assert.equal(invoke('chat:askDefer', owner.id).ok, true);
    try {
      assert.equal(invoke('chat:enqueue', manual.id, '重启闸门放开后发送').ok, true);
      const task = tasks.submit({ panelId: worker.id, requestId: 'restart-queue-task', text: '重启闸门放开后派单' }, { panelId: owner.id }).task;
      await new Promise(setImmediate);
      assert.equal(invoke('chat:outbox', manual.id).queue.length, 1);
      assert.equal(invoke('chat:outbox', worker.id).queue.length, 1);
      assert.equal(invoke('tasks:get', task.id, owner.id).status, 'queued');

      const question = invoke('panel:create', { kind: 'chat', title: '其他提问' });
      assert.equal((await invoke('chat:send', question.id, '/queue-question')).ok, true);
      assert.equal(await invoke('chat:askCancel', question.id), true);
      await new Promise(setImmediate);
      assert.equal(invoke('chat:outbox', manual.id).queue.length, 1);
      assert.equal(invoke('tasks:get', task.id, owner.id).status, 'queued');

      assert.equal(await invoke('chat:askCancel', owner.id), true);
      await new Promise(setImmediate);
      assert.deepEqual(invoke('chat:outbox', manual.id).queue, []);
      assert.deepEqual(invoke('chat:outbox', worker.id).queue, []);
      assert.ok(invoke('tasks:get', task.id, owner.id).runId, '派单已被空闲面板领取');
      assert.ok(store.panel(manual.id).chat.some((message) => message.content === '重启闸门放开后发送'));
    } finally {
      await invoke('chat:askCancel', owner.id);
    }
  });
});
