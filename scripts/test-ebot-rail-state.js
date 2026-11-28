const assert = require('node:assert/strict');
const test = require('node:test');
const { createRailState } = require('../plugins/ebot/rail-state');

test('loading Ebot in plain Node does not request the desktop runtime', t => {
  const Module = require('node:module');
  require('./plugin-test-shim').installPluginGlobals();
  const load = Module._load;
  let requested = false;
  t.mock.method(Module, '_load', function (name, ...args) {
    if (name === 'electron') {
      requested = true;
      return {};
    }
    return load.call(this, name, ...args);
  });
  const entry = require.resolve('../plugins/ebot');
  delete require.cache[entry];
  require(entry);
  assert.equal(requested, false);
});

test('a long conversation remains visible and unchanged polls omit its payload', () => {
  const chat = Array.from({ length: 120 }, (_, i) => ({ id: String(i), text: '字'.repeat(1200) }));
  const state = { jobs: [{ id: 'j', title: 'Check', rounds: [{ text: 'archive' }] }], chat, feed: [] };
  const rail = createRailState(state);
  assert.ok(Buffer.byteLength(JSON.stringify(state)) > 300_000);
  const first = rail.view('rail:');
  const visible = JSON.parse(first.rows[0].value);
  assert.deepEqual(visible.chat, chat);
  assert.equal(visible.jobs[0].title, 'Check');
  assert.equal(visible.jobs[0].rounds, undefined);
  assert.deepEqual(rail.view('rail:' + first.note).rows, []);
  state.jobs[0].title = 'Updated';
  rail.changed();
  const second = rail.view('rail:' + first.note);
  assert.notEqual(second.note, first.note);
  assert.equal(JSON.parse(second.rows[0].value).jobs[0].title, 'Updated');
  assert.notEqual(createRailState(state).view('rail:').note, second.note);
  assert.deepEqual(rail.view().rows, []);
});

test('the session list gets the next due job and unread count without transferring conversations', () => {
  const state = {
    paused: true, live: { jobId: 'current', title: 'Finishing' },
    chat: [{ text: 'chat body' }], feed: [{ text: 'receipt body', seen: false }, { seen: true }],
    jobs: [
      { status: 'paused', nextAt: 1, title: 'Paused' },
      { status: 'active', nextAt: 50, title: 'Later' },
      { status: 'active', nextAt: 90, runNowAt: 5, title: 'Requested' },
    ],
  };
  const view = createRailState(state).view('summary');
  const summary = JSON.parse(view.rows[0].value);
  assert.deepEqual(summary, { paused: true, liveTitle: 'Finishing', unread: 1,
    jobCount: 3, next: { title: 'Requested', at: 5 } });
});

test('the mounted plugin publishes a new snapshot only after a successful command', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');
  installPluginGlobals();
  const plugin = require('../plugins/ebot');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ebot-rail-'));
  t.after(() => {
    plugin.dispose();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const chat = Array.from({ length: 100 }, (_, i) => ({ id: 'm' + i, role: 'user', text: '字'.repeat(1200) }));
  let writable = true;
  const api = pluginApiStub({ workspace, state: { load: () => ({ chat }), save: () => writable } });
  plugin.setup(api);
  const controls = api.sections.find(item => item.id === 'controls');
  const first = controls.view('rail:');
  assert.equal(JSON.parse(first.rows[0].value).chat.length, 100);

  const add = () => controls.onAction('command', JSON.stringify({
    cmd: 'add', kind: 'remind', title: 'Review', remind: 'Read the report', expectedWorkspace: workspace,
  }));
  writable = false;
  assert.throws(add);
  const unchanged = controls.view('rail:' + first.note);
  assert.equal(unchanged.note, first.note);
  assert.deepEqual(unchanged.rows, []);
  writable = true;
  add();
  const second = controls.view('rail:' + first.note);
  assert.notEqual(second.note, first.note);
  assert.deepEqual(JSON.parse(second.rows[0].value).jobs.map(job => job.title), ['Review']);
});
