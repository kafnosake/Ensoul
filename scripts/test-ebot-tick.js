#!/usr/bin/env node
/*
 * 走真实 Ebot 的两条定时器，检查到点派单、命令退出后的结算和忙时顺延。
 * 用测试时钟推进 15 秒的调度节拍，watch 仍等待真实子进程退出并写回状态。
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { isolateTestProfile } = require('./isolated-test-profile.cjs');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

const TICK = 15_000;

test('空白工作区没有自动派发，只有收到排班请求才建立任务', t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ebot-empty-'));
  isolateTestProfile(workspace);
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  installPluginGlobals();
  const plugin = require('../plugins/ebot/index.js');
  t.after(() => plugin.dispose());
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-11-23T12:00:00Z') });
  const api = pluginApiStub({
    workspace,
    send() { assert.fail('空工作区不可自动派发'); },
  });
  plugin.setup(api);
  clock.tick(TICK * 6);
  assert.deepEqual(api.saved.at(-1).jobs, []);
  assert.deepEqual(api.created, []);
  const order = api.tools.get('ebot_order');
  assert.match(order({ title: '本地提醒', kind: 'remind', remind: '查看报告', every: 10 }, { panelId: 'owner' }), /排上了/);
  assert.equal(api.saved.at(-1).jobs[0].title, '本地提醒');
});

test('Ebot 到点排班', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ebot-tick-'));
  isolateTestProfile(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  installPluginGlobals();
  const plugin = require('../plugins/ebot/index.js');

  function mount(t, fields, { running = () => false, send = async () => ({ ok: true, content: '自检 OK，新代码在跑' }) } = {}) {
    const clock = t.mock.timers;
    clock.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-11-23T12:00:00Z') });
    const workspace = fs.mkdtempSync(path.join(root, 'workspace-'));
    process.env.ENSOUL_WORKSPACE = workspace;
    const due = Date.now() - 60_000;
    const sent = [];
    const panels = [{ id: 'panel-user-ebot', kind: 'ebot', title: 'Ebot' }];
    let last;
    let settle;
    const settled = new Promise(resolve => { settle = resolve; });
    const api = pluginApiStub({
      workspace,
      dataRoot: workspace,
      panels: () => panels.slice(),
      state: {
        load: () => ({
          jobs: [{ id: 'due-job', title: '到点的活', status: 'active', at: due, nextAt: due, runs: 0, every: 0, dailyAt: '', ...fields }],
          feed: [], chat: [], today: { date: '', n: 0 }, owner: '',
        }),
        save(state) {
          last = JSON.parse(JSON.stringify(state));
          const job = last.jobs[0];
          if (job.lastOk !== null) settle(job);
          return true;
        },
      },
      createPanel(partial) {
        const panel = { id: 'panel-backend', ...partial };
        panels.push(panel);
        return panel;
      },
      async send(pid, text) {
        sent.push({ pid, text });
        return send();
      },
      isRunning: running,
    });
    plugin.setup(api);
    t.after(() => plugin.dispose());
    return { api, clock, due, sent, settled, workspace, state: () => last };
  }

  await t.test('首次到点送入专用后台线，一次性任务只结算一轮', { timeout: 5_000 }, async t => {
    const h = mount(t, { kind: 'run', prompt: '只回一句话' });
    h.clock.tick(TICK - 1);
    assert.equal(h.sent.length, 0);
    assert.equal(h.state().jobs[0].runs, 0);
    h.clock.tick(1);

    const job = await h.settled;
    assert.deepEqual(h.sent.map(({ pid }) => pid), ['panel-backend']);
    assert.equal(job.runs, 1);
    assert.match(job.lastResult, /自检 OK/);
    assert.equal(job.nextAt, 0);
    h.clock.tick(TICK);
    assert.equal(h.sent.length, 1);
    assert.equal(h.state().jobs[0].runs, 1);
  });

  await t.test('watch 等真实子进程退出后记账，无需打开模型', { timeout: 5_000 }, async t => {
    const command = '"' + process.execPath + '" -e "require(\'node:fs\').writeFileSync(\'watch-probe.txt\', \'watch fixture\')"';
    const h = mount(t, { kind: 'watch', watch: command });
    h.clock.tick(TICK);
    const job = await h.settled;

    assert.equal(h.sent.length, 0);
    assert.equal(job.runs, 1);
    assert.equal(job.lastOk, true);
    assert.match(job.lastResult, /正常/);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'watch-probe.txt'), 'utf8'), 'watch fixture');
  });

  await t.test('后台忙时不发送或记账，恢复后原班次照跑', { timeout: 5_000 }, async t => {
    let running = true;
    const h = mount(t, { kind: 'run', prompt: '随便' }, { running: () => running });
    for (let i = 0; i < 8; ++i) h.clock.tick(TICK);
    assert.equal(h.sent.length, 0);
    assert.equal(h.state().jobs[0].runs, 0);
    assert.equal(h.state().jobs[0].nextAt, h.due);
    assert.equal(h.state().feed.filter(item => item.text.includes('后台线还在忙')).length, 1);

    running = false;
    h.clock.tick(TICK);
    const job = await h.settled;
    assert.equal(h.sent.length, 1);
    assert.equal(job.runs, 1);
  });

  await t.test('计划工作面只在无人值守的该轮拦截浏览器操作', { timeout: 5_000 }, async t => {
    let complete;
    const pending = new Promise(resolve => { complete = resolve; });
    const h = mount(t, { kind: 'run', prompt: '查看公开资料', runIn: 'own' }, { send: () => pending });
    const guard = (name, panelId) => h.api.beforeTool[0]({ name, ctx: { panelId } });
    h.clock.tick(TICK);
    const [{ pid }] = h.sent;
    assert.match(guard('browser_click', pid), /无人值守/);
    assert.match(guard('browser_type', pid), /无人值守/);
    assert.equal(guard('web_search', pid), undefined);
    assert.equal(guard('browser_click', 'unrelated'), undefined);
    complete({ ok: true, content: '已查到公开信息' });
    await h.settled;
    assert.equal(guard('browser_click', pid), undefined, '用户接手时保留普通会话工具');
  });
});
