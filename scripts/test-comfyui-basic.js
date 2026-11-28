'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { pluginApiStub } = require('./plugin-test-shim');

const pluginFile = path.resolve(__dirname, '../plugins/comfyui/index.js');
const source = fs.readFileSync(pluginFile, 'utf8');
const baseUrl = 'http://127.0.0.1:8188';
const workflowDirectory = '.ensoul/comfyui/workflows';
const snapshot = { filename: 'fixture.png', subfolder: 'fixture-output', type: 'output' };
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGwgAAAAASUVORK5CYII=', 'base64');
const model = 'fixture.safetensors';

const response = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  arrayBuffer: async () => Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload)),
});

function fixture(t, { configuredUrl, expectedOrigin = baseUrl } = {}) {
  const temp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'ensoul-comfy-basic-'));
  const workspace = path.join(root, 'project');
  const dataRoot = path.join(root, 'app-data', 'projects', 'fixture');
  fs.mkdirSync(workspace);
  const pluginModule = { exports: {} };
  const pendingTimers = new Set();
  const calls = [];
  const connections = [];
  const images = [];
  const live = new Set();
  const service = { rejectSubmit: false, redirectStats: false };

  const fetch = async (url, init) => {
    const request = new URL(url);
    assert.equal(request.origin, expectedOrigin);
    assert.equal(init.redirect, 'error', 'external HTTP redirects must not be followed');
    const call = { request, method: init?.method || 'GET', body: init?.body };
    calls.push(call);
    switch (request.pathname) {
      case '/system_stats':
        if (service.redirectStats) throw new TypeError('fetch failed: redirect');
        return response({ system: { comfyui_version: 'fixture-version' } });
      case '/queue': return response({ queue_running: [], queue_pending: [] });
      case '/object_info/CheckpointLoaderSimple':
        return response({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [[model]] } } } });
      case '/prompt':
        return service.rejectSubmit
          ? response({ error: 'fixture invalid graph' }, 422)
          : response({ prompt_id: 'fixture-job' });
      case '/history/fixture-job': return response({
        'fixture-job': { outputs: { 7: { images: [snapshot] } } },
      });
      case '/view': return response(image);
      default: assert.fail('unexpected synthetic request ' + request.pathname);
    }
  };
  const connect = (options, event) => {
    const expected = new URL(expectedOrigin);
    assert.equal(options.host, expected.hostname);
    assert.equal(options.port, Number(expected.port || (expected.protocol === 'https:' ? 443 : 80)));
    assert.equal(event, expected.protocol === 'https:' ? 'secureConnect' : 'connect');
    const socket = new EventEmitter();
    const connection = { handshake: '', closed: false, options: { ...options } };
    connections.push(connection);
    socket.setNoDelay = () => {};
    socket.write = text => { connection.handshake = String(text); };
    socket.destroy = () => { connection.closed = true; socket.emit('close'); };
    queueMicrotask(() => {
      socket.emit(event);
      socket.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    });
    return socket;
  };
  const timer = (callback, delay, recurring) => {
    const handle = { callback, delay, recurring, unref() {} };
    pendingTimers.add(handle);
    return handle;
  };
  const modules = {
    fs, path, crypto: require('node:crypto'),
    net: { connect: options => connect(options, 'connect'), isIP: require('node:net').isIP },
    tls: { connect: options => connect(options, 'secureConnect') },
  };
  vm.runInNewContext(source, {
    module: pluginModule,
    __dirname: path.dirname(pluginFile),
    require(name) {
      assert.ok(Object.hasOwn(modules, name), 'unexpected plugin dependency ' + name);
      return modules[name];
    },
    Buffer, URL, AbortController, TypeError, fetch,
    process: { platform: process.platform, env: {}, cwd: () => workspace },
    setInterval: (callback, delay) => timer(callback, delay, true),
    setTimeout: (callback, delay) => timer(callback, delay, false),
    clearInterval: handle => pendingTimers.delete(handle),
    clearTimeout: handle => pendingTimers.delete(handle),
    t: (message, vars = {}) => Object.entries(vars).reduce(
      (value, [key, replacement]) => value.replaceAll('{' + key + '}', replacement), message),
  }, { filename: pluginFile });

  const mount = () => {
    const api = pluginApiStub({
      workspace, dataRoot,
      param: key => ({ see: 0, url: configuredUrl })[key],
      live: {
        show(_id, row) { live.add(row.key); return true; },
        hide(_id, key) { live.delete(key); },
        image(id, file) { images.push({ id, file }); },
      },
    });
    pluginModule.exports.setup(api);
    return api;
  };
  const idleTick = () => {
    for (const handle of [...pendingTimers].sort((a, b) => a.delay - b.delay)) {
      if (!pendingTimers.has(handle)) continue;
      if (!handle.recurring) pendingTimers.delete(handle);
      handle.callback();
    }
  };
  t.after(() => {
    pluginModule.exports.dispose();
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved), fs.realpathSync(temp));
    assert.ok(path.basename(resolved).startsWith('ensoul-comfy-basic-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return { mount, idleTick, workspace, calls, connections, images, live, service };
}

test('public tools register and startup and idle timers make no requests', async t => {
  const f = fixture(t);
  const api = f.mount();
  assert.deepEqual(api.toolSpecs.map(spec => spec.name).sort(), [
    'comfyui_character_card', 'comfyui_models', 'comfyui_run', 'comfyui_status', 'comfyui_workflow',
  ]);
  assert.equal(f.calls.length, 0);
  f.idleTick();
  await Promise.resolve();
  f.idleTick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.connections.length, 0);

  assert.match(await api.tools.get('comfyui_status')({}), /fixture-version/);
  assert.match(await api.tools.get('comfyui_models')({}), /fixture\.safetensors/);
});

test('bundled workflow appears in redirected storage and user edits survive reload', t => {
  const f = fixture(t);
  const api = f.mount();
  const workflow = api.tools.get('comfyui_workflow');
  const sample = api.dataPath(workflowDirectory + '/t2i-default.json');
  assert.match(workflow({ action: 'list' }), /t2i-default/);
  assert.match(workflow({ action: 'get', name: 't2i-default' }), /YOUR_CHECKPOINT\.safetensors/);
  const doc = JSON.parse(fs.readFileSync(sample, 'utf8'));
  assert.ok(!fs.existsSync(path.join(f.workspace, workflowDirectory)));
  doc[1].inputs.ckpt_name = model;
  assert.match(workflow({ action: 'save', name: 't2i-default', json: JSON.stringify(doc) }), /已覆盖/);
  const reloaded = f.mount().tools.get('comfyui_workflow');
  assert.match(reloaded({ action: 'get', name: 't2i-default' }), /fixture\.safetensors/);
  assert.match(reloaded({ action: 'delete', name: 't2i-default' }), /删掉了/);
  assert.doesNotMatch(f.mount().tools.get('comfyui_workflow')({ action: 'list' }), /t2i-default/);
  assert.equal(f.calls.length, 0);
});

test('starter explains its checkpoint placeholder before connecting', async t => {
  const f = fixture(t);
  const run = f.mount().tools.get('comfyui_run');
  assert.match(await run({ workflow: 't2i-default', prompt: 'fixture prompt' }, { panelId: 'fixture-panel' }),
    /YOUR_CHECKPOINT\.safetensors[\s\S]+comfyui_models/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.connections.length, 0);
});

test('run substitutes arguments, retrieves the image and reports submission errors', async t => {
  const f = fixture(t);
  const api = f.mount();
  const run = api.tools.get('comfyui_run');
  const ctx = { panelId: 'fixture-panel' };
  const args = {
    workflow: 't2i-default',
    prompt: 'fixture lighthouse',
    seed: 42,
    set: { '1.inputs.ckpt_name': model },
  };
  assert.match(await run(args, ctx), /出图完成[\s\S]+fixture-job/);
  assert.deepEqual(f.calls.map(({ request, method }) => [method, request.pathname]), [
    ['POST', '/prompt'], ['GET', '/history/fixture-job'], ['GET', '/view'],
  ]);
  const posted = JSON.parse(f.calls[0].body);
  assert.equal(posted.prompt[1].inputs.ckpt_name, model);
  assert.equal(posted.prompt[2].inputs.text, args.prompt);
  assert.equal(posted.prompt[5].inputs.seed, args.seed);
  assert.match(f.connections[0].handshake, new RegExp('clientId=' + posted.client_id));
  assert.equal(f.connections[0].closed, true);
  assert.deepEqual(Object.fromEntries(f.calls[2].request.searchParams), snapshot);
  assert.equal(f.images.length, 1);
  assert.equal(f.images[0].id, ctx.panelId);
  assert.equal(path.dirname(f.images[0].file), path.join(f.workspace, 'comfyui/out'));
  assert.deepEqual(fs.readFileSync(f.images[0].file), image);
  assert.equal(f.live.size, 0);

  f.service.rejectSubmit = true;
  assert.match(await run(args, ctx), /没成[\s\S]+422[\s\S]+fixture invalid graph/);
  assert.equal(f.calls.filter(call => call.request.pathname === '/view').length, 1);
  assert.equal(f.images.length, 1);
  assert.equal(f.connections[1].closed, true);
  assert.equal(f.live.size, 0);
});

test('network tools use the configured HTTP service even when old calls include url', async t => {
  const f = fixture(t, { configuredUrl: '127.0.0.1:8188/' });
  const api = f.mount();
  const unselected = { url: 'http://unselected.invalid:9999' };
  assert.match(await api.tools.get('comfyui_status')(unselected), /fixture-version/);
  assert.match(await api.tools.get('comfyui_models')(unselected), /fixture\.safetensors/);
  assert.match(await api.tools.get('comfyui_run')({
    ...unselected,
    workflow: 't2i-default',
    prompt: 'fixture prompt',
    set: { '1.inputs.ckpt_name': model },
  }), /出图完成/);
  assert.ok(api.toolSpecs.every(({ spec }) => !Object.hasOwn(spec.parameters.properties, 'url')));
});

test('invalid service settings fail before any HTTP or websocket work', async t => {
  const f = fixture(t, { configuredUrl: 'ftp://example.invalid' });
  const api = f.mount();
  for (const name of ['comfyui_status', 'comfyui_models', 'comfyui_run']) {
    assert.match(await api.tools.get(name)({}), /地址无效[\s\S]+HTTP/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.connections.length, 0);
});

test('refuses HTTP redirects and uses TLS for the configured HTTPS progress socket', async t => {
  const expectedOrigin = 'https://configured.invalid';
  const f = fixture(t, { configuredUrl: expectedOrigin, expectedOrigin });
  const api = f.mount();
  f.service.redirectStats = true;
  assert.match(await api.tools.get('comfyui_status')({}), /连不上 https:\/\/configured\.invalid/);
  assert.ok(f.calls.every(call => call.request.origin === expectedOrigin));
  assert.match(await api.tools.get('comfyui_run')({
    workflow: 't2i-default',
    prompt: 'fixture prompt',
    set: { '1.inputs.ckpt_name': model },
  }), /出图完成/);
  assert.deepEqual(f.connections[0].options, { host: 'configured.invalid', port: 443, servername: 'configured.invalid' });
});
