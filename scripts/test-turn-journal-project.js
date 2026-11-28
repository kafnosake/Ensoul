'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { bootTestHost } = require('./headless-test-host.cjs');

const latch = () => {
  let resolve;
  const promise = new Promise(run => { resolve = run; });
  return { promise, resolve };
};

test('真实轮次的恢复流水随最初项目，并按会话清理', async (t) => {
  const { root, store, invoke, workspace: origin } = await bootTestHost(t);
  const next = path.join(root, 'other-project');
  fs.mkdirSync(next);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('fixture blocks network'); });
  const { projectDataPath } = require('../dist/main/storage');
  const chatCore = require('../dist/main/chat-core');
  const progressAt = project => projectDataPath('.ensoul/state/turn-journal.json', project);
  const toolsAt = (project, id) => projectDataPath('.ensoul/state/turn-tools/' + id + '.jsonl', project);
  const rows = project => fs.existsSync(progressAt(project))
    ? JSON.parse(fs.readFileSync(progressAt(project), 'utf8')).turns : [];
  const tools = (project, id) => fs.existsSync(toolsAt(project, id))
    ? fs.readFileSync(toolsAt(project, id), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const status = (project, id, text) => rows(project).find(item => item.panelId === id && item.text === text)?.status;
  const makePanel = (title, noBlock = true) => {
    const panel = invoke('panel:create', { kind: 'chat', title });
    invoke('panel:patch', panel.id, { noBlock });
    return panel.id;
  };

  const plans = [];
  t.mock.method(store, 'modelForPanel', () => ({
    provider: 'integration-fixture', model: 'synthetic', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture',
  }));
  t.mock.method(chatCore, 'runAgent', async (_messages, _cfg, _tools, _run, hooks, signal) => {
    const plan = plans.shift();
    assert.ok(plan);
    const step = (ordinal) => hooks.onTool('read_file', { path: 'fixture.txt' }, plan.text + ordinal,
      { id: plan.text + ordinal, args: '{}', text: plan.text + ordinal });
    step(1);
    plan.first.resolve();
    await plan.resume.promise;
    signal.throwIfAborted();
    step(2);
    plan.second.resolve();
    await plan.complete.promise;
    return { text: 'local model result', files: [] };
  });

  const turn = (id, text) => {
    const plan = { text, first: latch(), second: latch(), resume: latch(), complete: latch() };
    plans.push(plan);
    const finished = invoke('chat:send', id, text);
    const arrived = (l) => Promise.race([l.promise, finished.then(result => assert.fail(JSON.stringify(result)))]);
    return {
      first: () => arrived(plan.first),
      second: () => { plan.resume.resolve(); return arrived(plan.second); },
      finish: async () => {
        plan.resume.resolve();
        plan.complete.resolve();
        return finished;
      },
    };
  };

  const a = makePanel('Fixed title A');
  const b = makePanel('Fixed title B');

  await t.test('后台轮次允许切换，原轮与新项目同时执行仍各自落原项目', async () => {
    const first = turn(a, 'original-run');
    let other;
    try {
      await first.first();
      assert.equal(await invoke('ws:open', next), next);
      other = turn(b, 'new-project-run');
      await other.first();
      await first.second();
      assert.deepEqual(tools(origin, a).map(item => item.id), ['original-run1', 'original-run2']);
      assert.deepEqual(tools(next, a), []);
      assert.deepEqual(tools(next, b).map(item => item.id), ['new-project-run1']);
      await other.second();
    } finally {
      await first.finish();
      if (other) await other.finish();
    }
    assert.equal(status(origin, a, 'original-run'), 'done');
    assert.equal(status(next, b, 'new-project-run'), 'done');
    assert.equal(status(next, a, 'original-run'), undefined);
    assert.equal(store.flushNow(), true);
    assert.deepEqual(tools(origin, a), []);
    assert.deepEqual(tools(next, b), []);
  });

  await t.test('前台会话执行期间仍拒绝切换项目', async () => {
    const foreground = makePanel('Foreground guard', false);
    const flow = turn(foreground, 'foreground-run');
    try {
      await flow.first();
      await assert.rejects(invoke('ws:open', origin), /当前任务/);
      assert.equal(store.state.workspace, next);
    } finally {
      await flow.finish();
    }
    assert.equal(status(next, foreground, 'foreground-run'), 'done');
  });

  await t.test('下一轮采用当前项目，开启无痕撤掉本会话各已知项目的记录', async () => {
    const flow = turn(a, 'prompt-to-forget');
    try {
      await flow.first();
      assert.equal(status(next, a, 'prompt-to-forget'), 'running');
      assert.equal(await invoke('ws:open', origin), origin);
      assert.equal(invoke('settings:setPrivacy', a, true), true);
      assert.ok(rows(origin).every(item => item.panelId !== a));
      assert.ok(rows(next).every(item => item.panelId !== a));
      assert.equal(status(next, b, 'new-project-run'), 'done', '只撤掉这条会话自己的记录');
      assert.deepEqual(tools(next, a), []);
      await flow.second();
    } finally {
      await flow.finish();
    }
    assert.deepEqual(tools(origin, a), []);
    assert.deepEqual(tools(next, a), []);
  });

  await t.test('从无痕面板启动的真实会话不写提示或步骤流水', async () => {
    const { id } = invoke('panel:create', { kind: 'chat', title: 'Private from start', privacy: true });
    const flow = turn(id, 'private-first-run');
    try {
      await flow.first();
      await flow.second();
    } finally {
      assert.equal((await flow.finish()).ok, true);
    }
    assert.ok(rows(origin).every(item => item.panelId !== id));
    assert.ok(rows(next).every(item => item.panelId !== id));
    assert.deepEqual(tools(origin, id), []);
    assert.deepEqual(tools(next, id), []);
  });

  await t.test('跨项目按停止仍在原项目完成结算，已持久化步骤随后回收', async () => {
    const id = makePanel('Stopping after switch');
    const flow = turn(id, 'interrupted-run');
    try {
      await flow.first();
      assert.equal(await invoke('ws:open', next), next);
      assert.equal(invoke('chat:stop', id), true);
    } finally {
      const result = await flow.finish();
      assert.equal(result.endReason, 'stopped');
    }
    assert.equal(status(origin, id, 'interrupted-run'), 'stopped');
    assert.equal(status(next, id, 'interrupted-run'), undefined);
    assert.equal(store.flushNow(), true);
    assert.deepEqual(tools(origin, id), []);
    assert.deepEqual(tools(next, id), []);
  });

  await t.test('本进程已知旧项目的中断记录可恢复一次，持久化后再回收', async () => {
    const journal = require('../dist/main/turn-journal');
    const id = makePanel('Recover unfinished turn');
    const runId = 'fixture-lost-assistant';
    await invoke('ws:open', origin);
    journal.turnStart(id, Date.now(), 'recover-original', runId);
    journal.turnToolAppend(id, runId, { id: 'tool-one', name: 'read_file', args: '{}', result: 'checkpoint' });
    await invoke('ws:open', next);
    assert.equal(journal.reconcileTurnTools(id), true);
    assert.equal(journal.reconcileTurnTools(id), false);
    const recovered = store.panel(id).chat.filter(message => message.id === runId);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].toolCalls[0].result, 'checkpoint');
    assert.ok(fs.existsSync(toolsAt(origin, id)), '提交前仍保留原 checkpoint');
    assert.equal(store.flushNow(), true);
    assert.ok(!fs.existsSync(toolsAt(origin, id)), '提交后才回收');
    journal.finishTurnJournal(id, runId);
  });
});
