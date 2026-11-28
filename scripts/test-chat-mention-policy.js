const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

test('显式点名只授予本次用户转交，回执区分拦截和经手工具', async (t) => {
  const calls = [];
  let releaseHold;
  const fixture = Symbol.for('ensoul.test.mentionPolicy');
  globalThis[fixture] = {
    calls, hold: () => new Promise((resolve) => { releaseHold = resolve; }),
  };
  t.after(() => { delete globalThis[fixture]; });
  const { tasks, handlers, invoke, store } = await bootTestHost(t, { prepare(root) {
    const folder = path.join(root, 'plugins', 'mention-policy-fixture');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.js'), `module.exports = {
      name: 'mention-policy-fixture',
      setup(api) {
        const fixture = globalThis[Symbol.for('ensoul.test.mentionPolicy')];
        api.addMentions(() => [{ kind:'dept', name:'Dept', id:'dept' }, { kind:'preset', name:'Preset', id:'preset' }]);
        api.addCommand({ id:'mention-hold' }, () => fixture.hold());
        api.addCommand({ id:'plugin-send-mention' }, async id => {
          const result = await api.send(id, '@预设:「Preset」 synthetic', undefined, { userInitiated: true });
          fixture.synthetic = result;
          return '已测试';
        });
        api.onBeforeTool(call => call.name === 'dispatch' && call.args.task === 'hook-veto'
          ? JSON.stringify({ ok:true, taskId:'hook-fake' })
          : undefined);
        api.onAfterTool(call => call.name === 'dispatch' && call.args.task === 'rewritten-error'
          ? JSON.stringify({ ok:true, taskId:'after-fake' })
          : undefined);
        api.addTool({ name:'dispatch', level:'write', description:'fixture', parameters:{} }, args => {
          fixture.calls.push(['dispatch', args.task]);
          if (args.task === 'legacy') return JSON.stringify({ taskId:'legacy-id' });
          if (args.task === 'rewritten-error') return JSON.stringify({ ok:false, error:'原工具拒绝' });
          return JSON.stringify({ ok:true, taskId:'dept-id' });
        });
        api.addTool({ name:'subagent_run', description:'fixture', parameters:{} }, args => {
          fixture.calls.push(['subagent_run', args.task]);
          return args.task === 'legacy' ? 'started subagent old-id' : JSON.stringify({ ok:true, taskId:'preset-id' });
        });
      }
    };`);
  } });
  const { rpcCall } = require('../dist/main/rpc');
  const native = (channel, ...args) => handlers.get(channel)({ sender: { id: 5 } }, ...args);
  const create = (mode) => {
    const panel = invoke('panel:create', { kind: 'chat', title: '点名权限测试' });
    store.setPanelMode(panel.id, mode);
    return panel.id;
  };
  const dept = (text) => '@部门:「Dept」 ' + text;
  const preset = (text) => '@预设:「Preset」 ' + text;

  await t.test('原生发送和编辑重发都能在问答、执行档点名两类收件人', async () => {
    for (const mode of ['chat', 'exec']) {
      const panel = create(mode);
      assert.equal((await native('chat:send', panel, dept('直接发送'))).ok, true);
      const original = store.panel(panel).chat.find((message) => message.role === 'user');
      assert.equal((await native('chat:resend', panel, original.id, preset('编辑重发'))).ok, true);
      assert.equal(store.panelMode(panel), mode);
    }
  });

  await t.test('进程内桥、插件选项、任务投递都维持正常档位', async () => {
    const panel = create('chat');
    const count = calls.length;
    const forged = await rpcCall('chat:send', [panel, dept('程序请求')], { sender: { id: 5 } });
    assert.equal(forged.ok, false);
    assert.match(forged.content, /越档/);
    const owner = create('auto');
    await native('chat:send', owner, '/plugin-send-mention ' + panel);
    assert.equal(globalThis[fixture].synthetic.ok, false);
    const task = tasks.submit({
      panelId: panel, requestId: 'background-mention', title: '后台点名', text: preset('后台任务'),
    }, { panelId: owner }).task;
    await new Promise(setImmediate);
    assert.equal(tasks.get(task.id, owner).status, 'failed');
    assert.equal(calls.length, count);
  });

  await t.test('能解析的 hook veto 也不执行，真实失败不被事后文本改写成成功', async () => {
    const panel = create('auto');
    const count = calls.length;
    const refused = await native('chat:send', panel, dept('hook-veto'));
    assert.equal(refused.ok, false);
    assert.equal(store.panel(panel).status, 'error');
    assert.equal(calls.length, count);
    const original = await native('chat:send', panel, dept('rewritten-error'));
    assert.equal(original.ok, false);
    assert.match(original.content, /原工具拒绝/);
  });

  await t.test('执行后识别旧任务号和已知分身回执，普通消息仍走模型入口', async () => {
    const panel = create('auto');
    for (const [body, id] of [[dept('legacy'), 'legacy-id'], [preset('legacy'), 'old-id']]) {
      const result = await native('chat:send', panel, body);
      assert.equal(result.ok, true);
      assert.match(result.content, new RegExp(id));
    }
    const count = calls.length;
    const normal = await native('chat:send', panel, '普通对话');
    assert.match(normal.content || normal.error, /密钥/);
    assert.equal(calls.length, count);
  });

  await t.test('当前进程手动排队、编辑和转交插话接力，程序编辑撤销原授权', async () => {
    const panel = create('chat');
    const running = native('chat:send', panel, '/mention-hold');
    const active = invoke('chat:outbox', panel).runId;
    native('chat:enqueue', panel, dept('手动排队'));
    const edited = invoke('chat:enqueue', panel, '原条目').item;
    assert.equal(native('chat:queueEdit', panel, edited.id, dept('手动编辑')).ok, true);
    assert.equal(native('chat:steer', panel, preset('手动插话'), undefined, active).queued, true);
    const revoked = native('chat:enqueue', panel, dept('原人工内容')).item;
    assert.equal(invoke('chat:queueEdit', panel, revoked.id, dept('程序替换')).ok, true);
    const count = calls.length;
    releaseHold('已完成');
    assert.equal((await running).ok, true);
    await new Promise(setImmediate);
    assert.deepEqual(calls.slice(count), [
      ['dispatch', '手动排队'], ['dispatch', '手动编辑'], ['subagent_run', '手动插话'],
    ]);
    assert.equal(store.panel(panel).status, 'error');
  });

  await t.test('恢复的队列内容及字段不能授予人工转交权限', async () => {
    const panel = create('chat');
    store.panel(panel).outbox = [{
      id: 'restored', text: preset('存档内容'), at: 1, userInitiated: true, fromUser: true,
    }];
    const count = calls.length;
    assert.equal(native('chat:queueSteer', panel, 'restored').ok, true);
    await new Promise(setImmediate);
    assert.equal(calls.length, count);
    assert.equal(store.panel(panel).status, 'error');
  });

  await t.test('引文中的点名只保留正文，输入的点名才转交', async () => {
    const panel = create('chat');
    const prefix = '> 示例🎨 @预设:「Preset」\n> 示例 @部门:「Dept」\n\n';
    const authored = '只想讨论上述内容';
    const count = calls.length;
    const plain = await native('chat:send', panel, prefix + authored, undefined, prefix.length);
    assert.match(plain.content || plain.error, /密钥/);
    assert.equal(calls.length, count);
    const saved = store.panel(panel).chat.findLast((message) => message.role === 'user');
    assert.equal(saved.content, prefix + authored);
    const resent = await native('chat:resend', panel, saved.id);
    assert.match(resent.content || resent.error, /密钥/);
    assert.equal(calls.length, count);

    const send = await native('chat:send', panel, prefix + dept('提供一个方案'), undefined, prefix.length);
    assert.equal(send.ok, true);
    assert.deepEqual(calls.slice(count), [['dispatch', prefix + '提供一个方案']]);
  });

  await t.test('待发和未领走的插话接力保留正文边界，编辑后重新解析当前文本', async () => {
    const prefix = '> 示例 @预设:「Preset」\n\n';
    const panel = create('chat');
    const firstRun = native('chat:send', panel, '/mention-hold');
    const active = invoke('chat:outbox', panel).runId;
    const count = calls.length;
    native('chat:enqueue', panel, prefix + dept('先发去部门'), undefined, prefix.length);
    const edited = native('chat:enqueue', panel, prefix + '编辑前', undefined, prefix.length).item;
    assert.equal(native('chat:queueEdit', panel, edited.id, dept('编辑后发出')).ok, true);
    const steered = native('chat:steer', panel, prefix + '同轮讨论', undefined, active, 'quoted-steering', prefix.length);
    assert.equal(steered.ok, true);
    assert.equal(steered.queued, undefined, '引文内的 @ 只进当前轮普通插话');
    releaseHold('已完成');
    await firstRun;
    await new Promise(setImmediate);
    assert.deepEqual(calls.slice(count), [
      ['dispatch', prefix + '先发去部门'], ['dispatch', '编辑后发出'],
    ]);
    assert.equal(store.panel(panel).chat.findLast((message) => message.role === 'user').content, prefix + '同轮讨论');
  });
});
