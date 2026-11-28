'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

installPluginGlobals();
const plugin = require('../plugins/ebot/index.js');

function mount(t, initial = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ebot-controls-'));
  t.after(() => {
    plugin.dispose();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-11-23T12:00:00Z') });
  let saved;
  let writable = true;
  const api = pluginApiStub({
    workspace,
    state: {
      load: () => initial,
      save(state) {
        if (!writable) return false;
        saved = structuredClone(state);
        return true;
      },
    },
    send() { assert.fail('提醒任务不应开模型回合'); },
  });
  plugin.setup(api);
  const controls = api.sections.find(section => section.id === 'controls');
  const command = payload => controls?.onAction('command', JSON.stringify(payload));
  return { api, clock, command, controls, state: () => saved, writable: value => { writable = value; } };
}

test('Ebot 操作入口逐条落盘，两处同时新增互不覆盖', async t => {
  const h = mount(t);
  assert.equal(h.controls?.hidden, true);
  await Promise.all([
    Promise.resolve().then(() => h.command({ cmd: 'add', kind: 'remind', title: '甲', remind: '看报告' })),
    Promise.resolve().then(() => h.command({ cmd: 'add', kind: 'remind', title: '乙', remind: '看日志' })),
  ]);
  assert.deepEqual(h.state().jobs.map(job => job.title), ['甲', '乙']);
  assert.notEqual(h.state().jobs[0].id, h.state().jobs[1].id);
  assert.throws(() => h.command({ cmd: 'patch', id: 'missing', patch: { title: '丙' } }), /任务|这一件/);
  assert.throws(() => h.controls.onAction('command', '{坏'), /命令/);
});

test('Ebot 状态写入失败时，入口报错且下一次健康写入不会提交失败命令', t => {
  const h = mount(t);
  h.writable(false);
  assert.throws(() => h.command({ cmd: 'add', kind: 'remind', title: '失败的写入', remind: '读报告' }), /保存|写入/);
  h.writable(true);
  h.command({ cmd: 'add', kind: 'remind', title: '成功的写入', remind: '读日志' });
  assert.deepEqual(h.state().jobs.map(job => job.title), ['成功的写入']);
});

test('工作区切换后拒绝旧窗口的命令', t => {
  const h = mount(t);
  const payload = { cmd: 'add', kind: 'remind', title: '工作区提醒', remind: '读取报告' };
  assert.throws(() => h.command({ ...payload, expectedWorkspace: path.join(h.api.workspace, 'former') }), /工作区/);
  assert.deepEqual(h.state().jobs, []);
  h.command({ ...payload, expectedWorkspace: h.api.workspace });
  assert.equal(h.state().jobs.length, 1);
});

test('旧命令文件的立即运行也能重跑已结算的一次性任务', t => {
  const h = mount(t, {
    jobs: [{ id: 'once', title: '一次提醒', kind: 'remind', remind: '读报告', status: 'active', at: 1, runs: 1 }],
  });
  const cmdPath = h.api.dataPath('.ensoul/state/ebot.cmd.json');
  fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
  fs.writeFileSync(cmdPath, JSON.stringify({ cmds: [{ seq: 1, cmd: 'runNow', id: 'once' }] }));
  h.clock.tick(300);
  assert.ok(h.state().jobs[0].runNowAt > 0);
  h.clock.tick(14_700);
  assert.equal(h.state().jobs[0].runs, 2);
  assert.equal(h.state().jobs[0].runNowAt, 0);
  assert.equal(h.state().jobs[0].nextAt, 0);
  h.clock.tick(15_000);
  assert.equal(h.state().jobs[0].runs, 2);
});

test('陈旧的 nextAt 到期后仍受结束时间和最大轮次约束', t => {
  const due = new Date('2026-11-23T11:59:00Z').getTime();
  const past = { kind: 'remind', status: 'active', nextAt: due, every: 5 };
  const h = mount(t, {
    jobs: [
      { ...past, id: 'expired', title: '已过期', until: due + 500, runs: 0 },
      { ...past, id: 'capped', title: '已到上限', maxRuns: 1, runs: 1 },
      { ...past, id: 'valid', title: '到点', runs: 0 },
    ],
  });
  h.clock.tick(45_000);
  assert.deepEqual(h.state().jobs.map(job => job.runs), [0, 1, 1]);
  assert.deepEqual(h.state().jobs.slice(0, 2).map(job => job.nextAt), [0, 0]);
});
