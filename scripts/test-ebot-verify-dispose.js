'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

test('Ebot 停用清理全部自检与超时，迟到进程事件不会改写状态', t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-ebot-verify-'));
  isolateTestProfile(workspace);
  process.env.ENSOUL_WORKSPACE = workspace;
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  installPluginGlobals();

  const children = [];
  const killed = [];
  t.mock.method(require('node:child_process'), 'spawn', (command, args) => {
    if (command === 'taskkill') {
      assert.deepEqual([args[0], ...args.slice(2)], ['/pid', '/T', '/F']);
      killed.push(Number(args[1]));
      return new EventEmitter();
    }
    assert.match(command, /^synthetic-check-[a-z]+$/);
    assert.equal(args.cwd, workspace);
    assert.equal(args.shell, true);
    const child = new EventEmitter();
    child.pid = 10 + children.length;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { killed.push(child.pid); return true; };
    children.push(child);
    return child;
  });

  const plugin = require('../plugins/ebot/index.js');
  t.after(() => plugin.dispose());
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: new Date('2026-11-23T12:00:00Z') });

  function mount(ids) {
    const saved = [];
    const due = Date.now() - 60_000;
    plugin.setup(pluginApiStub({
      workspace,
      dataRoot: workspace,
      state: {
        load: () => ({ jobs: ids.map(id => ({
          id, title: id, kind: 'watch', watch: 'synthetic-check-' + id, status: 'active', at: due, nextAt: due, runs: 0,
        })) }),
        save(state) { saved.push(JSON.parse(JSON.stringify(state))); return true; },
      },
    }));
    return saved;
  }

  const old = mount(['first', 'second']);
  clock.tick(15_000);
  clock.tick(15_000);
  assert.equal(children.length, 2, 'the actual scheduler has two active verifications');
  assert.ok(old.at(-1).jobs.every(job => job.lastOk === null));

  plugin.dispose();
  assert.deepEqual(killed, children.map(child => child.pid), 'disable must terminate each outstanding verification');
  assert.ok(old.at(-1).jobs.every(job => job.lastOk === false && job.lastResult.includes('取消')));
  const afterDispose = old.length;
  for (const child of children) child.emit('close', 0);
  clock.tick(5 * 60_000);
  assert.equal(old.length, afterDispose, 'no old callback may write after disposal');
  assert.equal(killed.length, 2, 'dispose also clears each pending timeout');

  const current = mount(['watchdog']);
  clock.tick(15_000);
  assert.equal(children.length, 3);
  clock.tick(5 * 60_000 - 1);
  assert.equal(current.at(-1).jobs[0].lastOk, null);
  clock.tick(1);
  assert.equal(killed.at(-1), children[2].pid);
  assert.equal(current.at(-1).jobs[0].lastOk, false);
  assert.match(current.at(-1).jobs[0].lastResult, /自检超时/);
  const afterTimeout = current.length;
  children[2].emit('close', 0);
  plugin.dispose();
  assert.equal(current.length, afterTimeout);
  assert.equal(killed.length, 3, 'timeout and dispose must not kill or settle a completed attempt twice');
});
