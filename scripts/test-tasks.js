const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
globalThis.t = (text) => text;
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-tasks-'));
const userData = path.join(box, 'userData');
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getAppPath: () => path.resolve(__dirname, '..'), getPath: () => userData, getVersion: () => 'test' },
} };
const { TaskService } = require('../dist/main/task-service');
const { projectDataPath, registerProjectStorage, runtimePath } = require('../dist/main/storage');
const journalFile = root => projectDataPath('.ensoul/state/tasks.json', root);
let serial = 0;
const request = (patch = {}) => ({ panelId: 'worker', text: '实际任务', title: '任务', requestId: 'r1', ...patch });
const context = (patch = {}) => ({ panelId: 'owner', runId: 'owner-run', ...patch });
function fixture() {
  const root = path.join(box, String(++serial));
  fs.mkdirSync(root, { recursive: true });
  const queue = new Map();
  const adapter = {
    enqueue(task) { queue.set(task.id, task); },
    remove(ids) { for (const id of ids) queue.delete(id); }, changed() {},
  };
  return { root, queue, adapter, service: new TaskService(() => root, adapter) };
}
function start(service, task, runId = 'worker-run') {
  const ctrl = new AbortController();
  assert.equal(service.begin(task.id, runId, ctrl), true);
  return ctrl;
}
test.after(() => {
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-tasks-'));
  fs.rmSync(box, { recursive: true, force: true });
});

test('重复提交复用编号和队列，冲突正文拒绝，独立请求保留', () => {
  const { service, queue } = fixture();
  const first = service.submit(request(), context());
  assert.equal(first.ok, true);
  const again = service.submit(request(), context({ runId: 'later' }));
  assert.equal(again.task.id, first.task.id);
  assert.equal(again.reused, true);
  assert.equal(queue.size, 1);
  assert.equal(service.submit(request({ text: '另一任务' }), context()).ok, false);
  assert.equal(service.submit(request({ requestId: 'r2' }), context()).ok, true);
  assert.equal(queue.size, 2);
});

test('任务先落盘，重启修复缺失 outbox；同任务只领取一次', () => {
  const { root, adapter, queue, service } = fixture();
  adapter.enqueue = (task) => {
    assert.equal(JSON.parse(fs.readFileSync(journalFile(root))).tasks[0].id, task.id);
    queue.set(task.id, task);
  };
  const task = service.submit(request(), context()).task;
  queue.clear();
  const recovered = new TaskService(() => root, adapter);
  recovered.recover(); recovered.recover();
  assert.equal(queue.size, 1);
  start(recovered, task);
  assert.equal(queue.size, 0);
  assert.equal(recovered.begin(task.id, 'duplicate', new AbortController()), false);
});

test('重启将正在执行标为中断，并取消尚未开始的后代', () => {
  const { root, adapter, queue, service } = fixture();
  const parent = service.submit(request(), context()).task;
  start(service, parent);
  const child = service.submit(request({ panelId: 'child', requestId: 'child' }), context({ panelId: 'worker', taskId: parent.id, runId: 'worker-run' })).task;
  const recovered = new TaskService(() => root, adapter);
  recovered.recover();
  assert.equal(recovered.get(parent.id).status, 'interrupted');
  assert.equal(recovered.get(child.id).status, 'cancelled');
  assert.equal(queue.size, 0);
  assert.equal(recovered.begin(parent.id, 'retry', new AbortController()), false);
});

test('排队取消后重启不重放；迟到成功不能覆盖取消或错误 runId', () => {
  const { root, adapter, queue, service } = fixture();
  const first = service.submit(request(), context()).task;
  service.cancel(first.id, 'owner');
  new TaskService(() => root, adapter).recover();
  assert.equal(queue.size, 0);
  const second = service.submit(request({ requestId: 'r2' }), context()).task;
  const ctrl = start(service, second);
  service.finish(second.id, 'wrong-run', { ok: true });
  assert.equal(service.get(second.id).status, 'running');
  service.cancel(second.id, 'owner');
  assert.equal(ctrl.signal.aborted, true);
  assert.equal(service.get(second.id).status, 'cancelling');
  service.finish(second.id, 'worker-run', { ok: true, content: '迟到结论' });
  assert.equal(service.get(second.id).status, 'cancelled');
});

test('已结束的经理仍保留父子取消关系，覆盖运行中与排队的孙任务', () => {
  const { service, queue } = fixture();
  const manager = service.submit(request(), context()).task;
  start(service, manager);
  const child = service.submit(request({ panelId: 'child', requestId: 'child' }), context({ panelId: 'worker', taskId: manager.id, runId: 'worker-run' })).task;
  const childCtrl = start(service, child, 'child-run');
  const grandchild = service.submit(request({ panelId: 'grandchild', requestId: 'grandchild' }), context({ panelId: 'child', taskId: child.id, runId: 'child-run' })).task;
  service.finish(manager.id, 'worker-run', { ok: true });
  service.cancelRun('owner-run');
  assert.equal(service.get(manager.id).status, 'completed');
  assert.equal(childCtrl.signal.aborted, true);
  assert.equal(service.get(grandchild.id).status, 'cancelled');
  assert.equal(queue.size, 0);
});

test('父任务失败时立即取消运行中及待发的后代', () => {
  const { root, service, queue } = fixture();
  const parent = service.submit(request(), context()).task;
  start(service, parent);
  const child = service.submit(request({ panelId: 'child', requestId: 'child' }),
    context({ panelId: 'worker', taskId: parent.id, runId: 'worker-run' })).task;
  const childCtrl = start(service, child, 'child-run');
  const grandchild = service.submit(request({ panelId: 'grandchild', requestId: 'grandchild' }),
    context({ panelId: 'child', taskId: child.id, runId: 'child-run' })).task;
  const unrelated = service.submit(request({ requestId: 'independent' }), context()).task;

  service.finish(parent.id, 'worker-run', { ok: false, error: '模型请求失败' });

  const readStatuses = () => new Map(JSON.parse(fs.readFileSync(journalFile(root), 'utf8')).tasks
    .map((task) => [task.id, task.status]));
  const statuses = readStatuses();
  assert.equal(statuses.get(parent.id), 'failed');
  assert.equal(statuses.get(child.id), 'cancelling');
  assert.equal(statuses.get(grandchild.id), 'cancelled');
  assert.equal(childCtrl.signal.aborted, true);
  assert.deepEqual([...queue.keys()], [unrelated.id]);

  service.finish(child.id, 'child-run', { ok: true, content: '迟到的成功' });
  assert.equal(readStatuses().get(child.id), 'cancelled');
});

test('父任务结束或冒用父 runId 时拒绝新增子任务', () => {
  const { service } = fixture();
  const parent = service.submit(request(), context()).task;
  start(service, parent);
  const childRequest = request({ panelId: 'child', requestId: 'child' });
  assert.equal(service.submit(childRequest, context({ panelId: 'worker', taskId: parent.id, runId: 'wrong' })).ok, false);
  service.finish(parent.id, 'worker-run', { ok: true });
  assert.equal(service.submit(childRequest, context({ panelId: 'worker', taskId: parent.id, runId: 'worker-run' })).ok, false);
});

test('目标失效记为失败；任务日志写失败不会派出任务', () => {
  const { service, adapter, queue } = fixture();
  adapter.enqueue = () => { throw Error('目标面板关闭'); };
  const result = service.submit(request(), context());
  assert.equal(result.ok, false);
  assert.equal(result.task.status, 'failed');
  assert.match(result.error, /关闭/);
  assert.equal(queue.size, 0);
  const broken = fixture();
  const blocked = path.dirname(journalFile(broken.root));
  fs.mkdirSync(path.dirname(blocked), { recursive: true });
  fs.writeFileSync(blocked, '阻止创建日志目录');
  assert.throws(() => broken.service.submit(request(), context()));
  assert.equal(broken.queue.size, 0);
});

test('取消时即使队列存盘失败，也中止当前执行；结果不会伪装为成功', () => {
  const { service, adapter } = fixture();
  const task = service.submit(request(), context()).task;
  const ctrl = start(service, task);
  adapter.remove = () => { throw Error('队列写失败'); };
  assert.throws(() => service.cancel(task.id), /队列写失败/);
  assert.equal(ctrl.signal.aborted, true);
  service.finish(task.id, 'worker-run', { ok: true });
  assert.equal(service.get(task.id).status, 'cancelled');
});

test('损坏日志明确报错并保留文件；工作区请求编号互相隔离', () => {
  const bad = fixture();
  const file = journalFile(bad.root);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{broken');
  assert.throws(() => bad.service.recover());
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  const a = fixture(), b = fixture();
  let currentRoot = a.root;
  const service = new TaskService(() => currentRoot, a.adapter);
  const first = service.submit(request(), context()).task;
  currentRoot = b.root;
  assert.equal(service.get(first.id), undefined);
  assert.equal(service.begin(first.id, 'wrong-workspace', new AbortController()), false);
  const second = service.submit(request(), context()).task;
  assert.notEqual(first.id, second.id);
});

test('会话成功与文件交付、用户验收分别记录；缺失文件拒绝部分交付', () => {
  const { service, root } = fixture();
  const task = service.submit(request({ correlationId: 'ticket' }), context()).task;
  start(service, task);
  fs.writeFileSync(path.join(root, 'a.txt'), '结果');
  assert.throws(() => service.delivered('ticket', 'worker', ['a.txt', 'missing.txt']), /不完整/);
  assert.equal(service.get(task.id).delivery, undefined);
  assert.equal(service.accept(task.id, 'owner').ok, false);
  service.finish(task.id, 'worker-run', { ok: true, content: '结论', tokens: 123 });
  assert.equal(service.accept(task.id, 'owner').ok, false);
  service.delivered('ticket', 'worker', ['a.txt']);
  assert.equal(service.get(task.id).acceptance, undefined);
  assert.equal(service.accept(task.id, 'worker').ok, false);
  assert.equal(service.accept(task.id, 'owner', '检查通过').ok, true);
  assert.equal(service.get(task.id).tokens, 123);
  assert.equal(service.get(task.id).acceptance.note, '检查通过');
});

test('未结束的后代阻止根任务验收；无关面板不可查看或取消', () => {
  const { service } = fixture();
  const parent = service.submit(request(), context()).task;
  start(service, parent);
  const child = service.submit(request({ panelId: 'child', requestId: 'child' }), context({ panelId: 'worker', taskId: parent.id, runId: 'worker-run' })).task;
  service.finish(parent.id, 'worker-run', { ok: true });
  assert.equal(service.accept(parent.id, 'owner').ok, false);
  assert.equal(service.get(child.id, 'stranger'), undefined);
  assert.equal(service.cancel(child.id, 'stranger').ok, false);
  start(service, child, 'child-run'); service.finish(child.id, 'child-run', { ok: true });
  assert.equal(service.accept(parent.id, 'owner').ok, true);
});

test('分身立即入队并继承模型与工具，跨轮重试不新建面板', async () => {
  const { root, service, queue } = fixture();
  let handler, created = 0;
  /*
   * 假宿主走**同一套兜底**（见 scripts/plugin-test-shim.js 的空实现思路）：
   * 这里原来是一个裸对象，只写了当年需要的那几个口子。插件后来陆续用上了
   * `api.addPrompt` 之类（subagent 的 setup 里就会挂一段提示），于是这个用例
   * 红在 `api.addPrompt is not a function` —— **红的是假宿主没跟上**，不是插件坏了。
   * 有真行为的仍显式给出，不会被兜底盖掉。
   */
  const host = {
    workspace: root, tasks: service, addTool: (_spec, fn) => { handler = fn; },
    createPanel: (partial) => { created++; return { ...partial, id: 'child' }; },
    // 分身建出来后要挂到发起面板右侧那一栏（sideTabs）—— 宿主会给这两个口子
    panels: () => [{ id: 'owner', title: '发起人' }],
    log() {},
    tools: () => [{ name: 'read_file' }, { name: 'subagent_run' }, { name: 'dispatch' }, { name: 'task_status' }],
    patchPanel: (_id, patch) => { if (patch.tools) assert.deepEqual(patch.tools, ['read_file', 'task_status']); },
    modelPick: () => 'provider::model', setModel: (_id, pick) => assert.equal(pick, 'provider::model'),
    closePanel() { throw Error('不应关闭已登记面板'); },
  };
  const hostProxy = new Proxy(host, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== 'string') return undefined;
      if (prop === 'codeRoot') return '';
      /*
       * `state` / `sessionState` 是**对象**，不是函数 —— 兜底返回 `() => {}` 会让
       * `api.state.load()` 变成 "api.state.load is not a function"。
       * 这两个必须显式给形状：load 给空、save 假装成功。
       */
      if (prop === 'state' || prop === 'sessionState') {
        return { load: () => null, save: () => true };
      }
      if (prop === 'workspace') return root;
      return () => {};
    },
  });
  require('../plugins/subagent').setup(hostProxy);
  const args = { title: '分身', task: '具体任务', requestId: 'stable' };
  // `spawn` 是 async（plugins/subagent/index.js:316），所以 handler 返回 Promise —— 必须 await
  const result = JSON.parse(await handler(args, context()));
  assert.equal(result.status, 'queued'); assert.equal(created, 1); assert.equal(queue.size, 1);
  queue.clear();
  const again = JSON.parse(await handler(args, context({ runId: 'new-run' })));
  assert.equal(again.taskId, result.taskId); assert.equal(created, 1); assert.equal(queue.size, 1);
  assert.equal(JSON.parse(await handler({ ...args, task: '其他任务' }, context())).ok, false);
});

test('真实派单插件：忙时入队、令牌去重、交付不串单、撤单取消执行', async () => {
  const { root, service, queue } = fixture();
  const plugin = require('../plugins/dispatch');
  registerProjectStorage('dispatch', plugin.storage?.project || []);
  const dataPath = rel => runtimePath(rel, root);
  const put = (rel, data) => { const file = dataPath(rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
  put('.ensoul/state/dispatch.json', { companies: [{ id: 'co', name: '公司' }], depts: [{ name: '开发', company: 'co', manager: 'mgr', members: ['emp'] }] });
  for (const [id, name, role] of [['mgr', '经理', 'manager'], ['emp', '开发员', 'member']]) put('.ensoul/state/agents/' + id + '.json', { id, name, role, dept: '开发', panel: id, model: 'p::m', kits: role === 'manager' ? ['router'] : ['dev'] });
  const panels = [{ id: 'owner', title: '发起人' }, { id: 'mgr', title: '经理' }, { id: 'emp', title: '开发员' }];
  const handlers = new Map(), prompts = [];
  let images = 0;
  /*
   * 公共桩 + 本测试特有的覆盖（2026-11-20）。
   *
   * `check-plugin-api-contract.js` 逐条点名这里缺 `setModel` / `activatePanel` /
   * `showPanel` / `send` —— dispatch 全都用到了（派单要建面板、要换模型、要发话）。
   * 原来手搓的对象只是**当时恰好跑通**，插件后来加了口子它就跟不上；
   * 而跟不上时表现是 `api.xxx is not a function`，看不出是测试的锅。
   *
   * 用公共工厂之后，PluginHost 里有的它都有（按真源给全），本测试要断言的部分
   * （handlers / prompts / panels / service）仍显式覆盖。
   */
  const { pluginApiStub } = require('./plugin-test-shim');
  const stub = pluginApiStub({ workspace: root, dataPath, tasks: service, panels: () => panels });
  const api = {
    ...stub,
    allPluginTools: () => [
      { name: 'dispatch', kits: ['router'] },
      { name: 'task_status', kits: ['router'] },
      { name: 'subagent_run', kits: ['router'] },
      { name: 'read_file', kits: ['dev', 'router'] },
      { name: 'write_file', kits: ['dev'] },
    ],
    // 这几项要**被本测试观察**，所以钉成自己的实现（不能用公共桩那份只记不用的）
    addTool: (spec, fn) => { handlers.set(spec.name, fn); stub.tools.set(spec.name, fn); },
    addPrompt: (fn) => prompts.push(fn),
    /*
     * `patchPanel` 要**容得下"不认识的 id"**（2026-11-22 修）。
     *
     * 派单改成一枚一次性地下工位之后（见 plugins/dispatch 的 spawnStation），
     * 工位 id 是 `api.createPanel` 现给的（`stub-panel-1`），不在本文那三块 fixture 面板里。
     * 原来这里写的是 `Object.assign(panels.find(...), patch)` —— find 落空就
     * `Object.assign(undefined, …)` 抛 TypeError，而 spawnStation 把异常包成
     * 「「开发员」的工位开不出来」，测试就红在一句与真因无关的话上。
     * 打补丁打到不存在的面板本来就该是**无害的空操作**（真宿主也是这么做的）。
     */
    patchPanel: (id, patch) => {
      const hit = panels.find((p) => p.id === id);
      if (hit) Object.assign(hit, patch);
      return hit || null;
    },
    models: () => [],
    live: { image() { images++; } },
  };
  let commandSeq = Date.now() * 1000;
  const command = async (cmd, token, done) => {
    put('.ensoul/state/dispatch.cmd.json', { cmds: [{ cmd, token, panelId: 'owner', seq: ++commandSeq }] });
    for (let i = 0; i < 50 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(done(), true, cmd + ' 没有更新真实任务');
  };
  try {
    plugin.setup(api);
    assert.ok(panels.find((p) => p.id === 'mgr').tools.includes('task_status'));
    const dispatch = handlers.get('dispatch');
    const first = JSON.parse(await dispatch({ emp: '开发员', task: '制作文件', requestId: 'stable' }, context()));
    const inboxFile = dataPath('.ensoul/state/dispatch.inbox.json');
    const readInbox = () => JSON.parse(fs.readFileSync(inboxFile)).entries;
    /*
     * 承办人现在是一枚**一次性的地下工位**（plugins/dispatch 的 spawnStation，2026-11-21 重构），
     * 不再是那块常驻工作面 `emp`。所以 holder 断言改成"落到了某个真面板上"，
     * 并把工位 id 取出来给后面的上下文用 —— 断言的是同一件事（令牌记在承办人名下），
     * 只是承办人的 id 现在由 createPanel 现给。
     */
    const station = readInbox()[0].holder;
    assert.ok(station && station !== 'owner', `令牌该记在承办人工位名下，实际是 ${JSON.stringify(station)}`);
    const gap = readInbox(); gap[0].holder = ''; gap[0].taskId = '';
    put('.ensoul/state/dispatch.inbox.json', { entries: gap });
    plugin.dispose(); plugin.setup(api);
    assert.equal(readInbox()[0].holder, station); assert.equal(readInbox()[0].taskId, first.taskId);
    const again = JSON.parse(await dispatch({ emp: '开发员', task: '制作文件', requestId: 'stable' }, context({ runId: 'another' })));
    assert.equal(first.status, 'queued'); assert.equal(first.taskId, again.taskId); assert.equal(queue.size, 1);
    await assert.rejects(dispatch({ emp: '经理', task: '变更任务', requestId: 'stable' }, context()), /另一份派单/);
    const second = JSON.parse(await dispatch({ emp: '开发员', task: '另一任务', requestId: 'other' }, context()));
    /*
     * 承办面板按**任务账上记着的**那块取：一人一枚一次性工位之后，同一件活重试会换工位，
     * 任务的 panelId 也跟着转挂（见 task-service 的 submit）。写死 'emp' 会跟任务对不上。
     */
    const workerPanel = service.get(first.taskId).panelId;
    const workerContext = context({ panelId: workerPanel, taskId: first.taskId, runId: 'work' });
    const ctrl = start(service, { id: first.taskId }, 'work');
    const prompt = prompts.map((fn) => fn(workerContext)).join('\n');
    assert.ok(prompt.includes(first.token)); assert.ok(!prompt.includes(second.token));
    fs.writeFileSync(path.join(root, 'result.png'), 'fixture');
    const deliver = handlers.get('deliver_result');
    const wrong = await deliver({ token: second.token, files: ['result.png'] }, workerContext);
    assert.match(wrong, /不匹配/);
    const partial = await deliver({ files: ['result.png', 'missing'] }, workerContext);
    assert.match(partial, /不完整/); assert.equal(images, 0);
    assert.equal(service.get(first.taskId).delivery, undefined);
    await deliver({ files: ['result.png'] }, workerContext);
    await deliver({ token: first.token, files: ['result.png'] }, workerContext);
    assert.equal(images, 1); assert.equal(service.get(first.taskId).acceptance, undefined);
    service.finish(first.taskId, 'work', { ok: true });
    assert.equal(ctrl.signal.aborted, false);
    await command('acceptTicket', first.token, () => Boolean(service.get(first.taskId).acceptance));
    assert.equal(readInbox().find((ticket) => ticket.token === first.token).status, 'accepted');
    await command('rejectTicket', first.token, () => readInbox().find((ticket) => ticket.token === first.token).taskId !== first.taskId);
    const rework = readInbox().find((ticket) => ticket.token === first.token).taskId;
    assert.equal(service.get(rework).status, 'queued');
    assert.equal(service.get(rework).acceptance, undefined);
    await command('cancelTicket', first.token, () => service.get(rework).status === 'cancelled');
    await command('restoreTicket', first.token, () => JSON.parse(fs.readFileSync(dataPath('.ensoul/state/dispatch.cmd.json'))).cmds.length === 0);
    assert.equal(service.get(rework).status, 'cancelled');
    const secondCtrl = start(service, { id: second.taskId }, 'second-work');
    await handlers.get('dispatch_cancel')({ token: second.token }, context());
    assert.equal(secondCtrl.signal.aborted, true);
    service.finish(second.taskId, 'second-work', { ok: true });
    assert.equal(service.get(second.taskId).status, 'cancelled');
    const manager1 = JSON.parse(await dispatch({ emp: '经理', task: '第一件经理任务', requestId: 'mgr1' }, context()));
    const manager2 = JSON.parse(await dispatch({ emp: '经理', task: '第二件经理任务', requestId: 'mgr2' }, context()));
    start(service, { id: manager1.taskId }, 'manager-run');
    /*
     * 经理的上下文也要用**他这单真正落在的那块面板**（service 账上的 panelId）。
     * 一人一枚一次性工位之后，派给"经理"开的是经理自己的工位，不是那块叫 mgr 的常驻面板 ——
     * 写死 'mgr' 会让他手上那条令牌认不出来（issueToken 按 fromPanel + taskId 找 carry），
     * 结果转发时另起一条新令牌，跟"同一令牌交下去"的规矩对不上。
     */
    const managerPanel = service.get(manager1.taskId).panelId;
    const managerContext = context({ panelId: managerPanel, taskId: manager1.taskId, runId: 'manager-run' });
    const forwarded = JSON.parse(await dispatch({ emp: '开发员', task: '第一件员工任务' }, managerContext));
    assert.equal(forwarded.token, manager1.token); assert.notEqual(forwarded.token, manager2.token);
    assert.equal(service.get(forwarded.taskId).parentTaskId, manager1.taskId);
    const retried = JSON.parse(await dispatch({ emp: '开发员', task: '第一件员工任务' }, managerContext));
    assert.equal(retried.taskId, forwarded.taskId);
    service.finish(manager1.taskId, 'manager-run', { ok: true });
    service.cancel(manager1.taskId, 'owner');
    assert.equal(service.get(forwarded.taskId).status, 'cancelled');
  } finally { plugin.dispose(); }
});
