const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

async function prepare(root) {
  const plugin = path.join(root, 'plugins', 'test-people');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'index.js'), `module.exports = {
    name: 'test-people',
    setup(api) {
      api.addStatusItem({ id: 'test-status', text: () => '已加载' });
      api.addCommand({ id: 'test-people' }, () => 'ok');
      api.addMentions(() => [
        { kind: 'dept', name: '设计部', id: 'design' },
        { kind: 'dept', name: '设计工程', id: 'engineering' },
        { kind: 'dept', name: 'Docs', id: 'docs' },
        null, { name: 5, kind: 'dept', id: 'bad' },
      ]);
      api.onBeforeTool(call => call.name === 'dispatch' && call.args.task.includes('禁止') ? '权限规则拒绝转交' : undefined);
      const waitForStop = signal => new Promise(resolve => {
        signal.addEventListener('abort', () => resolve('已停止'), { once: true });
      });
      api.addCommand({ id: 'test-hold-worker' }, (_args, ctx) => waitForStop(ctx.signal));
      api.addTool({ name: 'dispatch', description: 'test', parameters: {} }, (args, ctx) => {
        if (args.task === '停止派单测试') {
          const fixture = globalThis[Symbol.for('ensoul.test.mentionStop')];
          if (args.dept === '设计部') {
            const { task, ok } = api.tasks.submit({
              panelId: fixture.workerId, text: '等待领取的任务', requestId: 'stop-mention',
            }, ctx);
            return JSON.stringify({ ok, taskId: task?.id });
          }
          fixture.secondStarted();
          return waitForStop(ctx.signal);
        }
        if (args.task.includes('异常回执')) return '已交给不是成功回执';
        if (args.task.includes('失败')) return JSON.stringify({ ok: false, error: '隔离测试拒绝' });
        return JSON.stringify({ ok: true, taskId: 'fixture-id' });
      });
    },
  };`);
}

test('收件人列表、实际转交与面板状态一致', async t => {
  const { store, invoke } = await bootTestHost(t, { prepare });
  const panel = invoke('panel:create', { kind: 'chat', title: '收件测试' });
  const send = content => invoke('chat:send', panel.id, content);
  assert.equal(invoke('ws:state').mentionables.some(m => m.id === 'design'), true);

  await t.test('从名单点到的同一部门有真实回执并记住 ID', async () => {
    const receipt = await send('@部门:「设计部」 请核对样式');
    assert.match(receipt.content ?? '', /fixture-id/);
    assert.equal(receipt.ok, true);
    assert.deepEqual(store.panel(panel.id).chat.find(m => m.role === 'user').assignees, ['dept:design']);
    assert.equal(store.panel(panel.id).status, 'done');
  });

  await t.test('全部失败时按失败结算，回执仍对用户可见', async () => {
    const receipt = await send('@部门:「设计部」 模拟失败');
    assert.equal(receipt.ok, false);
    assert.match(receipt.error, /隔离测试拒绝/);
    assert.equal(store.panel(panel.id).status, 'error');
    assert.match(store.panel(panel.id).chat.at(-1).content, /隔离测试拒绝/);
  });

  await t.test('拼错名字时不会误报已经交付', async () => {
    const receipt = await send('@部门:「未登记」 核对样式');
    assert.equal(receipt.ok, false);
    assert.equal(store.panel(panel.id).status, 'error');
  });
  await t.test('模糊匹配到多个部门时提示指定收件人', async () => {
    const receipt = await send('@部门:「设计」 请核对样式');
    assert.equal(receipt.ok, false);
    assert.match(receipt.error, /多个/);
    assert.doesNotMatch(receipt.content, /fixture-id/);
  });

  await t.test('同一收件人的名称与 ID 同时出现只发一次', async () => {
    const receipt = await send('@部门:「设计部」 @部门:「design」 请核对样式');
    assert.equal(receipt.ok, true);
    assert.equal(receipt.content.split('fixture-id').length - 1, 1);
  });

  await t.test('工具拦截或非结构化回执不能靠文案伪装成功', async () => {
    for (const [input, note] of [['禁止转交', /权限规则拒绝转交/], ['异常回执', /已交给不是成功回执/]]) {
      const receipt = await send('@部门:「Docs」 ' + input);
      assert.equal(receipt.ok, false);
      assert.match(receipt.content, note);
      assert.equal(store.panel(panel.id).status, 'error');
    }
  });

  await t.test('英文界面及部分收件人失败都保留真实结果', async () => {
    const { setLangValue } = require('../dist/shared/i18n');
    setLangValue('en');
    try {
      const receipt = await send('@部门:「Docs」 @部门:「不存在」 review');
      assert.equal(receipt.ok, true);
      assert.match(receipt.content, /fixture-id/);
      assert.match(receipt.content, /不存在/);
      assert.equal(store.panel(panel.id).status, 'done');
    } finally {
      setLangValue('zh');
    }
  });

  await t.test('停止多收件人派单后保留已有回执和待发消息', async () => {
    const owner = invoke('panel:create', { kind: 'chat', title: '停止派单' });
    const worker = invoke('panel:create', { kind: 'chat', title: '暂停领取' });
    const key = Symbol.for('ensoul.test.mentionStop');
    let secondStarted;
    const secondRecipient = new Promise(resolve => { secondStarted = resolve; });
    globalThis[key] = { workerId: worker.id, secondStarted };

    const workerRun = invoke('chat:send', worker.id, '/test-hold-worker');
    const sending = invoke('chat:send', owner.id, '@部门:「设计部」 @部门:「Docs」 停止派单测试');
    try {
      assert.equal(await Promise.race([secondRecipient.then(() => true), sending.then(() => false)]), true);
      const [task] = invoke('tasks:list', owner.id);
      assert.equal(task.status, 'queued');
      assert.equal(invoke('chat:enqueue', owner.id, '停止后留在待发队列').ok, true);
      assert.equal(invoke('chat:stop', owner.id), true);

      const receipt = await sending;
      await new Promise(setImmediate);
      assert.equal(invoke('tasks:get', task.id, owner.id).status, 'cancelled');
      assert.equal(receipt.ok, false);
      assert.equal(receipt.endReason, 'stopped');
      assert.equal(store.panel(owner.id).status, 'error');
      const note = store.panel(owner.id).chat.at(-1);
      assert.equal(note.role, 'tool');
      assert.ok(note.content.includes(task.id), '已登记的任务编号在回执中保留');
      assert.match(note.content, /这一轮已停止/);
      assert.deepEqual(invoke('chat:outbox', owner.id).queue.map(item => item.text), ['停止后留在待发队列']);
      assert.equal(store.panel(owner.id).chat.filter(message => message.role === 'user').length, 1);
    } finally {
      if (invoke('chat:outbox', owner.id).runId) invoke('chat:stop', owner.id);
      invoke('chat:stop', worker.id);
      await Promise.allSettled([sending, workerRun]);
      delete globalThis[key];
    }
  });

  await t.test('从设置停用、重启用插件后，同一次状态读取即反映三种菜单变更', () => {
    const check = expected => {
      const snapshot = invoke('ws:state');
      assert.equal(snapshot.mentionables.some(m => m.id === 'design'), expected, '点名候选');
      assert.equal(snapshot.commands.some(c => c.id === 'test-people'), expected, '斜杠命令');
      assert.equal(snapshot.status[panel.id].some(s => s.id === 'test-status'), expected, '状态栏');
    };
    check(true);
    invoke('ext:toggle', 'plugin', 'test-people', false);
    check(false);
    invoke('ext:toggle', 'plugin', 'test-people', true);
    check(true);
  });

});
