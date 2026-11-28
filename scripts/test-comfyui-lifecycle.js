'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { bootTestHost } = require('./headless-test-host.cjs');

const source = path.resolve(__dirname, '../plugins/comfyui/index.js');
const monitorDelays = [400, 1_500, 4_000];
const jobImage = Buffer.from('synthetic result bytes');
const turn = () => new Promise(resolve => setImmediate(resolve));
const json = (payload, ok = true) => ({ ok, status: ok ? 200 : 503, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) });

async function until(label, condition) {
  for (let i = 0; i < 50; i++) {
    if (condition()) return;
    await turn();
  }
  assert.fail(label);
}

test('热重载收掉旧 ComfyUI 监控、保留已交付的出图', async t => {
  const timers = [];
  for (const kind of ['Timeout', 'Interval']) {
    const make = global['set' + kind];
    const clear = global['clear' + kind];
    t.mock.method(global, 'set' + kind, (callback, delay, ...args) => {
      if (!(new Error().stack || '').includes(path.join('comfyui', 'index.js'))) return make(callback, delay, ...args);
      const timer = { callback, delay, kind, active: true, unref() {} };
      timers.push(timer);
      return timer;
    });
    t.mock.method(global, 'clear' + kind, timer => {
      if (timers.includes(timer)) timer.active = false;
      else clear(timer);
    });
  }

  const sockets = [];
  let pauseHandshake = false;
  t.mock.method(require('node:net'), 'connect', options => {
    assert.equal(options.host, '127.0.0.1');
    assert.equal(options.port, 8188);
    const socket = new EventEmitter();
    socket.setNoDelay = () => {};
    socket.write = () => {};
    socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
    sockets.push(socket);
    if (!pauseHandshake) {
      queueMicrotask(() => {
        if (socket.destroyed) return;
        socket.emit('connect');
        socket.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
      });
    }
    return socket;
  });
  const forbidden = [];
  for (const key of ['spawn', 'spawnSync']) {
    t.mock.method(require('node:child_process'), key, (...args) => {
      forbidden.push(args[0]);
      throw new Error('fixture blocked an external process');
    });
  }

  let initial = true;
  let releaseHistory;
  let submitCount = 0;
  let viewCount = 0;
  const delayedChecks = [];
  const calls = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    const address = new URL(url);
    assert.equal(address.origin, 'http://127.0.0.1:8188', 'only synthetic ComfyUI responses may be used');
    calls.push(address.pathname);
    if (address.pathname === '/system_stats') {
      if (initial) return new Promise(resolve => delayedChecks.push(resolve));
      return json({}, false);
    }
    if (address.pathname === '/prompt') {
      assert.equal(init.method, 'POST');
      submitCount++;
      return json({ prompt_id: 'accepted-job' });
    }
    if (address.pathname === '/history/accepted-job') return new Promise(resolve => { releaseHistory = resolve; });
    if (address.pathname === '/view') {
      viewCount++;
      return { ok: true, arrayBuffer: async () => jobImage };
    }
    return json({});
  });

  let copy;
  const host = await bootTestHost(t, {
    prepare(root) {
      copy = path.join(root, 'workspace/.ensoul/plugins/comfyui/index.js');
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(source, copy);
    },
  });
  const { loadPlugins, setLiveSink, setPluginParam } = require('../dist/main/plugins');
  const { safePath } = require('../dist/main/fsapi');
  const panels = host.store.createPanel({ kind: 'chat' });
  const modelCache = safePath('.ensoul/state/comfyui-models.json');
  assert.ok(modelCache.startsWith(host.userData + path.sep));
  const infos = (loaded) => loaded.info.find(plugin => plugin.name === 'comfyui');
  const disabled = () => loadPlugins(['comfyui']);
  t.after(disabled);
  assert.deepEqual(calls, [], 'loading ComfyUI must not contact an endpoint');
  assert.equal(setPluginParam('comfyui', 'url', 'http://127.0.0.1:8188').ok, true);

  const live = new Set();
  const results = [];
  setLiveSink({
    show(_id, row) { live.add(row.key); return true; },
    hide(_id, key) { live.delete(key); },
    image(_id, file) { results.push(file); },
    video() {},
    list() { return [...live].map(key => ({ key })); },
  });

  const instance = loadPlugins([]);
  assert.equal(infos(instance)?.enabled, true, infos(instance)?.error);
  assert.deepEqual(calls, [], 'even a configured endpoint is checked only on demand');
  const monitors = timers.filter(timer => timer.active && monitorDelays.includes(timer.delay));
  assert.deepEqual(monitors.map(timer => timer.delay).sort((a, b) => a - b), monitorDelays);

  const refreshModels = () => {
    const command = safePath('.ensoul/state/comfyui.cmd.json');
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.writeFileSync(command, JSON.stringify({ cmds: [{ action: 'refresh_models' }] }));
    const commandTimer = timers.findLast(timer => timer.active && timer.delay === 400 && timer.kind === 'Interval');
    assert.ok(commandTimer, 'the command poller is active');
    commandTimer.callback();
  };
  refreshModels();
  assert.equal(delayedChecks.length, 1, 'only the explicit refresh reaches the fake service');
  const drawHandler = loaded => loaded.tools.find(tool => tool.spec.name === 'comfyui_run').handler;
  const runDraw = handler => Promise.resolve(handler({
    workflow: JSON.stringify({ 1: { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } } }),
    prompt: 'synthetic lighthouse',
  }, { panelId: panels.id, kind: 'chat', host: 'main' }));
  const finishDraw = filename => releaseHistory(json({
    'accepted-job': { outputs: { 1: { images: [{ filename, type: 'output' }] } } },
  }));
  const handler = drawHandler(instance);
  const draw = runDraw(handler);
  await until('the real draw handler did not begin polling an accepted job', () => releaseHistory);
  const beat = timers.find(timer => timer.delay === 2_000 && timer.kind === 'Interval');
  assert.ok(beat?.active && sockets.length === 1);
  assert.equal(live.size, 1);
  assert.equal(submitCount, 1);

  initial = false;
  fs.appendFileSync(copy, '\n// simulate a source save that advances the plugin stamp\n');
  const replacement = loadPlugins([]);
  assert.equal(infos(replacement)?.enabled, true, infos(replacement)?.error);
  assert.notEqual(drawHandler(replacement), handler);
  assert.deepEqual(replacement.tools.filter(tool => tool.plugin === 'comfyui').map(tool => tool.spec.name).sort(),
    ['comfyui_character_card', 'comfyui_models', 'comfyui_run', 'comfyui_status', 'comfyui_workflow']);
  refreshModels();
  await until('replacement model snapshot missing', () => fs.existsSync(modelCache));
  const fresh = fs.readFileSync(modelCache, 'utf8');
  assert.equal(JSON.parse(fresh).up, false);
  const resources = {
    activeOldTimers: monitors.filter(timer => timer.active).map(timer => timer.delay),
    activeOldBeat: beat.active,
    progressSocketDestroyed: Boolean(sockets[0].destroyed),
    remainingProgressRows: live.size,
  };
  const beforeOldReplies = calls.length;
  for (const release of delayedChecks) release(json({}));
  await turn();
  await turn();
  const oldProbes = calls.slice(beforeOldReplies);
  const afterLate = fs.readFileSync(modelCache, 'utf8');

  finishDraw('lighthouse_00001_.png');
  assert.match(await draw, /出图完成/);
  assert.equal(viewCount, 1);
  assert.equal(submitCount, 1, 'reload must not resubmit externally accepted work');
  assert.equal(results.length, 1);
  assert.ok(results[0].startsWith(host.workspace + path.sep));
  assert.deepEqual(fs.readFileSync(results[0]), jobImage);

  pauseHandshake = true;
  releaseHistory = null;
  const racing = runDraw(drawHandler(replacement));
  await until('a second local progress handshake must be pending', () => sockets.length === 2);
  assert.equal(infos(disabled())?.enabled, false);
  const pendingSocketClosed = Boolean(sockets[1].destroyed);
  const activeMonitorsAfterDisable = timers.filter(timer => monitorDelays.includes(timer.delay) && timer.active).map(timer => timer.delay);
  const report = { ...resources, oldProbes, activeMonitorsAfterDisable, overwrittenSnapshot: afterLate !== fresh, forbidden };
  assert.deepEqual(report, {
    activeOldTimers: [], activeOldBeat: false, progressSocketDestroyed: true, remainingProgressRows: 0,
    oldProbes: [], activeMonitorsAfterDisable: [], overwrittenSnapshot: false, forbidden: [],
  });
  assert.equal(pendingSocketClosed, true, 'disposal closes the local socket even before its handshake');
  await until('an interrupted progress handshake cannot block the requested draw', () => releaseHistory);
  finishDraw('lighthouse_00002_.png');
  assert.match(await racing, /出图完成/);
  assert.equal(submitCount, 2);
  assert.equal(viewCount, 2);
});
