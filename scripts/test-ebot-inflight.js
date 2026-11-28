'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

installPluginGlobals();
const verificationCommands = [];
const spawn = test.mock.method(require('node:child_process'), 'spawn', command => {
  verificationCommands.push(command);
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  process.nextTick(() => child.emit('close', 0));
  return child;
});
const plugin = require('../plugins/ebot/index.js');
spawn.mock.restore();
const START = Date.parse('2026-11-23T12:00:00Z');
const DUE = START - 60_000;
const dueJob = (fields = {}) => ({
  id: 'due', title: '到点的活', status: 'active', kind: 'run', prompt: '离线夹具',
  at: DUE, nextAt: DUE, runs: 0, ...fields,
});

function fixture(t, jobs = [dueJob()]) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ebot-inflight-'));
  t.after(() => {
    plugin.dispose();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setInterval'], now: START });
  const sends = [];
  let disk = { jobs };
  let writable = true;
  let beforeSend;
  const panels = [];
  function mount() {
    const api = pluginApiStub({
      workspace,
      panels: () => panels,
      createPanel(fields) {
        const panel = { id: `panel-${panels.length}`, ...fields };
        panels.push(panel);
        return panel;
      },
      isRunning: () => false,
      state: {
        load: () => structuredClone(disk),
        save(state) {
          if (!writable) return false;
          disk = structuredClone(state);
          return true;
        },
      },
      send(pid, text, _images, options) {
        beforeSend = structuredClone(disk);
        return new Promise(resolve => sends.push({ pid, text, options, resolve }));
      },
    });
    plugin.setup(api);
    const section = api.sections.find(section => section.id === 'controls');
    return { api, command: payload => section.onAction('command', JSON.stringify(payload)) };
  }
  return {
    mount, clock, sends, disk: () => disk, diskAtSend: () => beforeSend,
    useDisk: snapshot => { disk = snapshot; }, writable: value => { writable = value; },
  };
}

test('先持久化运行凭据，存不下来时暂缓派发', t => {
  const h = fixture(t);
  h.mount();
  h.writable(false);
  h.clock.tick(15_000);
  assert.equal(h.sends.length, 0);
  h.writable(true);
  h.clock.tick(15_000);
  assert.equal(h.sends.length, 1);
  const state = h.diskAtSend();
  assert.equal(state.jobs[0].runs, 1);
  assert.equal(state.claims[0].state, 'running');
  assert.equal(state.inFlight[0].runId, state.claims[0].runId);
  assert.equal(state.live.phase, 'run');
});

test('主动取消停止这一轮，迟到回音不会重记，仍可主动重跑', async t => {
  const h = fixture(t);
  const { command } = h.mount();
  h.clock.tick(15_000);
  const first = h.sends[0];
  command({ cmd: 'cancelRun', id: 'due' });
  assert.equal(first.options.signal.aborted, true);
  assert.equal(h.disk().live, null);
  assert.equal(h.disk().jobs[0].lastOk, false);
  assert.match(h.disk().jobs[0].lastResult, /取消/);
  assert.equal(h.disk().claims[0].state, 'cancelled');
  assert.equal(h.disk().jobs[0].logs.length, 1);
  first.resolve({ ok: true, content: '迟到正文' });
  await Promise.resolve();
  assert.equal(h.disk().jobs[0].logs.length, 1);
  assert.doesNotMatch(h.disk().jobs[0].lastResult, /迟到正文/);
  command({ cmd: 'runNow', id: 'due' });
  h.clock.tick(15_000);
  h.sends[1].resolve({ ok: true, content: '手动成功' });
  await Promise.resolve();
  assert.equal(h.disk().jobs[0].runs, 2);
  assert.equal(h.disk().jobs[0].lastResult, '手动成功');
});

test('热重载停止旧模型回合，旧回音不会覆盖新排班', async t => {
  const h = fixture(t);
  h.mount();
  h.clock.tick(15_000);
  const old = h.sends[0];
  plugin.dispose();
  assert.equal(old.options.signal.aborted, true);
  const { command } = h.mount();
  command({ cmd: 'add', kind: 'remind', title: '重载后', remind: '提醒' });
  old.resolve({ ok: true, content: '旧回音' });
  await Promise.resolve();
  assert.deepEqual(h.disk().jobs.map(job => job.title), ['到点的活', '重载后']);
  assert.equal(h.disk().jobs[0].lastOk, false);
  assert.equal(h.disk().claims[0].state, 'interrupted');
});

test('旧 ebot_cancel 工具也能停止正在运行的排班', t => {
  const h = fixture(t);
  const { api } = h.mount();
  h.clock.tick(15_000);
  const first = h.sends[0];
  const cancel = api.tools.get('ebot_cancel');
  assert.match(cancel({ id: 'due', action: 'remove' }), /撤掉/);
  assert.equal(first.options.signal.aborted, true);
  assert.deepEqual(h.disk().jobs, []);
  assert.equal(h.disk().live, null);
  assert.equal(h.disk().claims[0].state, 'cancelled');
});

test('异常重启结算已持久化的未知结果，不重放同一格', t => {
  const h = fixture(t, [dueJob({ every: 5 })]);
  h.mount();
  h.clock.tick(15_000);
  const snapshot = h.disk();
  plugin.dispose();
  h.useDisk(snapshot);
  h.mount();
  assert.equal(h.disk().claims[0].state, 'interrupted');
  assert.equal(h.disk().jobs[0].lastOk, false);
  assert.match(h.disk().jobs[0].lastResult, /中断/);
  assert.equal(h.disk().jobs[0].runs, 1);
  assert.ok(h.disk().jobs[0].nextAt > START + 30_000);
  h.clock.tick(15_000);
  assert.equal(h.sends.length, 1);
});

test('显式失败的模型回合保留失败结果，随后不执行自检', async t => {
  const h = fixture(t, [dueJob({ verify: 'fixture-never-run-verification' })]);
  h.mount();
  h.clock.tick(15_000);
  h.sends[0].resolve({ ok: false, error: '宿主未派发' });
  await Promise.resolve();
  assert.equal(h.disk().jobs[0].lastOk, false);
  assert.equal(h.disk().jobs[0].lastResult, '宿主未派发');
  assert.equal(h.disk().live, null);
  assert.deepEqual(verificationCommands, []);
});

test('修改中的旧轮次用其自检快照，完成后只归档到旧版', async t => {
  const h = fixture(t, [dueJob({ verify: 'old-verification', every: 5 })]);
  const { command } = h.mount();
  h.clock.tick(15_000);
  command({ cmd: 'patch', id: 'due', patch: { prompt: '新版定义', verify: 'new-verification', every: 10 } });
  const nextAt = h.disk().jobs[0].nextAt;
  h.sends[0].resolve({ ok: true, content: '旧版正文' });
  await Promise.resolve();
  assert.equal(h.disk().live.phase, 'verify');
  assert.equal(verificationCommands.at(-1), 'old-verification');
  await new Promise(resolve => setImmediate(resolve));
  const job = h.disk().jobs[0];
  assert.equal(job.ver, 2);
  assert.equal(job.nextAt, nextAt);
  assert.equal(job.lastOk, null);
  assert.equal(job.rounds[0].ver, 1);
  assert.match(job.rounds[0].text, /旧版正文/);
  assert.equal(h.disk().claims[0].state, 'archived');
});
