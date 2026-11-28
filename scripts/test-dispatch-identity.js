const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

installPluginGlobals();
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-dispatch-identity-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getAppPath: () => path.resolve(__dirname, '..'), getPath: () => path.join(box, 'userData'), getVersion: () => 'test' },
} };
const { TaskService } = require('../dist/main/task-service');
const dispatch = require('../plugins/dispatch');
const notes = require('../plugins/notes');

let serial = 0;
function fixture(panels, extra = {}) {
  const workspace = path.join(box, String(++serial));
  fs.mkdirSync(workspace, { recursive: true });
  const queued = new Map();
  const tasks = new TaskService(() => workspace, {
    enqueue(task) { queued.set(task.id, task); },
    remove(ids) { for (const id of ids) queued.delete(id); },
    changed() {},
  });
  const api = pluginApiStub({ workspace, panels: () => panels, tasks, ...extra });
  const put = (name, value) => {
    const file = api.dataPath(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  };
  const get = (name) => JSON.parse(fs.readFileSync(api.dataPath(name), 'utf8'));
  const start = (id, runId) => assert.equal(tasks.begin(id, runId, new AbortController()), true);
  return { api, tasks, queued, put, get, start };
}
test.after(() => fs.rmSync(box, { recursive: true, force: true }));

test('运行中的派单重试沿用原工位，原工位可以提交交付', async () => {
  const env = fixture([{ id: 'owner', title: '发起人' }, { id: 'emp', title: '开发员' }], { models: () => [] });
  const { api, tasks, put, get, start } = env;
  put('.ensoul/state/dispatch.json', { companies: [{ id: 'co', name: '公司' }], depts: [{ name: '开发', company: 'co', members: ['emp'] }] });
  put('.ensoul/state/agents/emp.json', { id: 'emp', name: '开发员', role: 'member', dept: '开发', panel: 'emp', model: 'p::m', kits: ['dev'] });
  dispatch.setup(api);
  try {
    const submit = api.tools.get('dispatch');
    const args = { emp: '开发员', task: '制作文件', requestId: 'stable' };
    const first = JSON.parse(await submit(args, { panelId: 'owner', runId: 'owner-run' }));
    assert.equal(first.ok, true);
    const worker = tasks.get(first.taskId).panelId;
    start(first.taskId, 'worker-run');
    const retry = JSON.parse(await submit(args, { panelId: 'owner', runId: 'resend' }));
    assert.equal(retry.taskId, first.taskId);
    assert.equal(tasks.get(first.taskId).panelId, worker);
    assert.equal(api.created.length, 1);
    assert.equal(get('.ensoul/state/dispatch.inbox.json').entries[0].holder, worker);
    fs.writeFileSync(path.join(api.workspace, 'result.txt'), '交付');
    await api.tools.get('deliver_result')({ token: first.token, files: ['result.txt'] }, {
      panelId: worker, taskId: first.taskId, runId: 'worker-run',
    });
    assert.deepEqual(tasks.get(first.taskId).delivery.files, ['result.txt']);
  } finally { dispatch.dispose(); }
});

const memo = '.ensoul/state/memo/board.json';
const timers = '.ensoul/state/notes.timers.json';
const panels = [{ id: 'board', kind: 'notes' }, { id: 'worker', title: '开发员' }];
const worker = { id: 'emp', panelId: 'worker', name: '开发员' };
function noteTimers(api) {
  const original = global.setInterval;
  const ticks = [];
  global.setInterval = (fn, ms) => {
    if (ms === 2000) ticks.push(fn);
    return { unref() {} };
  };
  try { notes.setup(api); } finally { global.setInterval = original; }
  return () => { for (const tick of ticks) tick(); };
}

test('同一员工连续两张便签各自排队，正在运行的任务只给自己的原卡盖章', async () => {
  const { api, put, get, tasks, start, queued } = fixture(panels);
  put(memo, [{ id: 'a', text: '禁用重复发送' }, { id: 'b', text: '清掉旧日志' }]);
  noteTimers(api);
  try {
    const section = api.sections.find((item) => item.id === 'note-dispatch');
    assert.ok(section, '便签插件应注册白板派单入口');
    const send = (noteId, text) => JSON.parse(section.onAction('assign', JSON.stringify({
      boardId: 'board', noteId, text, target: worker, requestId: noteId + '-request',
    })));
    const first = send('a', '禁用重复发送');
    start(first.taskId, 'run-a');
    const second = send('b', '清掉旧日志');
    assert.equal(tasks.get(second.taskId).status, 'queued');
    assert.deepEqual([...queued.keys()], [second.taskId]);
    const receipt = api.tools.get('sticker_post');
    receipt({ text: '禁用重复发送', receipt: true }, { panelId: 'worker', taskId: first.taskId, runId: 'run-a' });
    const [one, two] = get(memo);
    assert.equal(one.targetTaskId, first.taskId);
    assert.ok(one.done);
    assert.equal(two.targetTaskId, second.taskId);
    assert.equal(two.done, undefined);
    tasks.finish(first.taskId, 'run-a', { ok: true });
    start(second.taskId, 'run-b');
    receipt({ text: '清掉旧日志', receipt: true }, { panelId: 'worker', taskId: second.taskId, runId: 'run-b' });
    assert.ok(get(memo)[1].done);
  } finally { notes.dispose(); }
});

test('旧定时便签发送挂起时，一笔新定时便签不会被旧快照抹掉', async () => {
  let finish;
  let sends = 0;
  const { api, put, get } = fixture(panels, {
    send: () => { sends++; return new Promise((resolve) => { finish = resolve; }); },
  });
  const old = { id: 't1', panelId: 'worker', sendText: '老便签', due: Date.now() - 20 };
  const other = { id: 't2', panelId: 'worker', sendText: '新便签', due: Date.now() + 50000 };
  put(timers, { seq: 1, tasks: [old] });
  const tick = noteTimers(api);
  try {
    tick();
    assert.equal(sends, 1);
    put(timers, { seq: 2, tasks: [old, other] });
    finish({ ok: true });
    await new Promise(setImmediate);
    const current = get(timers);
    assert.equal(current.seq, 2);
    assert.equal(current.tasks[0].sent, true);
    assert.deepEqual(current.tasks[1], other);
  } finally { notes.dispose(); }
});


test('同一便签请求重试复用编号，变更正文必须使用新编号', () => {
  const { api, put, tasks, queued } = fixture(panels);
  put(memo, [{ id: 'a', text: '处理日志' }]);
  noteTimers(api);
  try {
    const section = api.sections.find((item) => item.id === 'note-dispatch');
    const assign = (text) => JSON.parse(section.onAction('assign', JSON.stringify({
      boardId: 'board', noteId: 'a', text, target: worker, requestId: 'stable',
    })));
    const first = assign('处理日志');
    assert.equal(assign('处理日志').taskId, first.taskId);
    assert.throws(() => assign('不同的工作'), /另一份任务/);
    assert.equal(tasks.get(first.taskId).text, '【来自便利贴】\n处理日志');
    assert.equal(queued.size, 1);
  } finally { notes.dispose(); }
});

test('旧定时便签仍在原板时进入持久队列，回执用新任务编号定位原卡', () => {
  const { api, put, get, tasks, start } = fixture(panels, {
    send: () => { throw new Error('旧定时便签进入了直接聊天发送'); },
  });
  const due = Date.now() - 50;
  put(memo, [{ id: 'a', text: '清理旧记录', targetDue: due, targetEmp: worker }]);
  put(timers, { seq: 1, tasks: [{
    id: 't1', panelId: 'worker', noteId: 'a', memoFile: memo, sendText: '【来自便利贴】\n清理旧记录', due,
  }] });
  const tick = noteTimers(api);
  try {
    tick();
    const [entry] = get(timers).tasks;
    assert.equal(entry.ok, true);
    assert.equal(tasks.get(entry.taskId).status, 'queued');
    start(entry.taskId, 'legacy-run');
    api.tools.get('sticker_post')({ text: '清理旧记录', receipt: true }, {
      panelId: 'worker', taskId: entry.taskId, runId: 'legacy-run',
    });
    const [pin] = get(memo);
    assert.equal(pin.targetTaskId, entry.taskId);
    assert.ok(pin.done);
  } finally { notes.dispose(); }
});

test('文件交付沿当前任务父链回传，同令牌的另一轮保持独立', () => {
  const { api, tasks, start } = fixture([]);
  const packet = (panelId, requestId) => ({ panelId, text: '工作', title: '工作', requestId, correlationId: 'tk-test' });
  const first = tasks.submit(packet('mgr', 'first'), { panelId: 'owner' }).task;
  start(first.id, 'manager-run');
  const worker = tasks.submit(packet('worker', 'child'), { panelId: 'mgr', taskId: first.id, runId: 'manager-run' }).task;
  const later = tasks.submit(packet('worker', 'later'), { panelId: 'owner' }).task;
  start(worker.id, 'worker-run');
  fs.writeFileSync(path.join(api.workspace, 'result.txt'), '交付');
  tasks.delivered(worker.id, 'worker', ['result.txt']);
  assert.deepEqual(tasks.get(worker.id).delivery.files, ['result.txt']);
  assert.deepEqual(tasks.get(first.id).delivery.files, ['result.txt']);
  assert.equal(tasks.get(later.id).delivery, undefined);
});
