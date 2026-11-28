'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const pluginPath = path.resolve(__dirname, '../plugins/comfyui/index.js');
const files = {
  descriptions: '.ensoul/state/comfyui-image-desc.json',
  index: '.ensoul/state/comfyui-image-index.json',
  archive: '.ensoul/state/comfyui-image-meta.json',
};

function fixture(t) {
  const parent = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ensoul-work-labels-'));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('ensoul-work-labels-'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const dataPath = rel => path.join(root, 'runtime', rel);
  const reads = [];
  const syncReads = [];
  const sections = new Map();
  const noop = () => {};
  let beforeOpen;
  const disk = {
    ...fs,
    readFileSync(file, ...args) { syncReads.push(file); return fs.readFileSync(file, ...args); },
    promises: {
      ...fs.promises,
      async open(file, ...args) {
        reads.push(file);
        await beforeOpen?.();
        return fs.promises.open(file, ...args);
      },
    },
  };
  const forbidden = () => assert.fail('the fixture must not contact a service or launch an app');
  const modules = {
    fs: disk, path, crypto: require('node:crypto'),
    net: { isIP: require('node:net').isIP, connect: forbidden },
    child_process: { spawn: forbidden, spawnSync: forbidden },
  };
  const module = { exports: {} };
  const timer = { unref: noop };
  vm.runInNewContext(fs.readFileSync(pluginPath, 'utf8'), {
    module, exports: module.exports,
    require(id) { assert.ok(modules[id], 'unexpected plugin dependency: ' + id); return modules[id]; },
    Buffer, URL, AbortController,
    process: { platform: process.platform, env: {}, cwd: () => workspace },
    setInterval: () => timer, setTimeout: () => timer, clearInterval: noop, clearTimeout: noop,
    fetch: async () => ({ ok: false }),
    t: text => text,
  }, { filename: pluginPath });

  function mount(activeWorkspace = workspace) {
    module.exports.setup({
      workspace: activeWorkspace, dataPath, param: () => undefined, log: noop, addTool: noop,
      addCommand: noop, addPrompt: noop, addStatusItem: noop,
      addSettingsSection: spec => sections.set(spec.id, spec),
    });
  }
  async function imageMeta(query) {
    const spec = sections.get('works-image-meta');
    assert.ok(spec?.hidden, 'the image metadata endpoint is hidden');
    assert.equal(spec.onAction, undefined);
    return JSON.parse((await spec.view(query)).rows.find(row => row.id === 'json').value);
  }
  async function section(id) {
    const spec = sections.get('works-label-' + id);
    assert.ok(spec?.hidden, 'the plugin must register a hidden works label section for ' + id);
    assert.equal(spec.onAction, undefined, 'the section is read-only');
    return JSON.parse((await spec.view()).rows.find(row => row.id === 'json').value);
  }
  function file(name) { return dataPath(files[name]); }
  function write(name, content) {
    const target = file(name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const put = (name, value) => write(name, JSON.stringify(value));
  mount();
  t.after(() => module.exports.dispose());
  return { root, workspace, reads, syncReads, file, write, put, mount, section, imageMeta,
    holdOpen(fn) { beforeOpen = fn; } };
}

test('loading ComfyUI leaves the existing gallery index on disk until a panel needs it', async t => {
  const f = fixture(t);
  f.put('index', { 'test.png': { sourceImage: 'ref.png' } });
  f.mount();
  assert.equal(f.syncReads.includes(f.file('index')), false);
  assert.deepEqual((await f.section('sources')).labels, { 'test.png': 'ref.png' });
});

test('large work descriptions are searchable without reading the file on each version probe', async t => {
  const f = fixture(t);
  const labels = Object.fromEntries(Array.from({ length: 1500 }, (_, i) =>
    ['frame' + i + '.png', '描述'.repeat(60) + ' target ' + i]));
  f.put('descriptions', labels);
  assert.ok(fs.statSync(f.file('descriptions')).size > 300_000);

  const first = await f.section('revision');
  assert.equal(first.workspace, f.workspace);
  assert.deepEqual(f.reads, []);
  const [left, right] = await Promise.all([f.section('descriptions'), f.section('descriptions')]);
  assert.deepEqual(left, right);
  assert.deepEqual(left, { workspace: f.workspace, version: first.descriptions, status: 'ready', labels });
  assert.deepEqual(f.reads, [f.file('descriptions')], 'two panels share one read');
  assert.deepEqual(await f.section('revision'), first);
  assert.deepEqual(await f.section('descriptions'), left);
  assert.deepEqual(f.reads, [f.file('descriptions')], 'same version uses the cached projection');

  f.put('descriptions', { 'frame0.png': 'different' });
  const next = await f.section('revision');
  assert.notEqual(next.descriptions, first.descriptions);
  assert.equal(next.sources, first.sources);
  assert.equal((await f.section('descriptions')).labels['frame0.png'], 'different');
});

test('source projection preserves legacy fallback and explicit no-source without exporting parameters', async t => {
  const f = fixture(t);
  f.put('index', {
    empty: { sourceImage: '', prompt: 'hidden' },
    current: { sourceImage: ' current.png ', params: { hidden: true } },
    legacy: { workflow: 'hidden' },
  });
  f.put('archive', {
    empty: { sourceImage: 'removed.png' },
    legacy: { sourceImage: 'old.png', prompt: 'hidden' },
    archiveOnly: { sourceImage: 'archive.png' },
    noSource: { prompt: 'hidden' },
  });
  const revision = await f.section('revision');
  assert.deepEqual(await f.section('sources'), {
    workspace: f.workspace, version: revision.sources, status: 'ready',
    labels: { empty: '', current: 'current.png', legacy: 'old.png', archiveOnly: 'archive.png' },
  });
  assert.deepEqual(f.reads, [f.file('index'), f.file('archive')]);
  f.put('index', { current: { sourceImage: 'new.png' } });
  assert.deepEqual((await f.section('sources')).labels, { current: 'new.png' });
  assert.equal(f.reads.filter(file => file === f.file('archive')).length, 1);
});

test('a work label read identifies corrupt, missing, oversized and remounted data', async t => {
  const f = fixture(t);
  f.write('descriptions', '{broken');
  const broken = await f.section('revision');
  assert.deepEqual(await f.section('descriptions'), { workspace: f.workspace, version: broken.descriptions, status: 'invalid' });
  assert.equal(f.reads.length, 1);
  await f.section('descriptions');
  assert.equal(f.reads.length, 1, 'does not repeatedly parse the same corrupt file');

  fs.unlinkSync(f.file('descriptions'));
  const missing = await f.section('revision');
  assert.notEqual(missing.descriptions, broken.descriptions);
  assert.deepEqual(await f.section('descriptions'), { workspace: f.workspace, version: missing.descriptions, status: 'missing' });

  f.write('descriptions', '');
  fs.truncateSync(f.file('descriptions'), 40 * 1024 * 1024);
  assert.equal((await f.section('descriptions')).status, 'invalid');
  assert.equal(f.reads.length, 1, 'does not open over-limit input');

  f.put('descriptions', { 'a.png': 'hello' });
  const ready = await f.section('descriptions');
  f.mount(path.join(f.root, 'new-workspace'));
  const remounted = await f.section('descriptions');
  assert.equal(remounted.workspace, path.join(f.root, 'new-workspace'));
  assert.notEqual(remounted.version, ready.version);
  assert.deepEqual(remounted.labels, ready.labels);
});

test('a replacement between probe and open cannot be published under the old version', async t => {
  const f = fixture(t);
  f.put('descriptions', { 'a.png': 'before' });
  const revision = await f.section('revision');
  f.holdOpen(() => {
    f.holdOpen(null);
    const staged = f.file('descriptions') + '.new';
    fs.writeFileSync(staged, JSON.stringify({ 'a.png': 'after' }));
    fs.renameSync(staged, f.file('descriptions'));
  });
  const offered = await f.section('descriptions');
  assert.notEqual(offered.version, revision.descriptions);
  if (offered.status === 'ready') assert.deepEqual(offered.labels, { 'a.png': 'after' });
  else assert.equal(offered.status, 'invalid');
  const actual = await f.section('descriptions');
  assert.equal(actual.version, (await f.section('revision')).descriptions);
  assert.deepEqual(actual.labels, { 'a.png': 'after' });
});

test('work label data applies an independent limit to projected replies', async t => {
  const f = fixture(t);
  const labels = Object.fromEntries(Array.from({ length: 2400 }, (_, i) =>
    ['frame' + i + '.png', 'a'.repeat(2000)]));
  f.put('descriptions', labels);
  const { descriptions } = await f.section('revision');
  const expected = { workspace: f.workspace, version: descriptions, status: 'invalid' };
  assert.deepEqual(await f.section('descriptions'), expected);
  assert.deepEqual(await f.section('descriptions'), expected);
  assert.deepEqual(f.reads, [f.file('descriptions')]);
});

test('remounting the plugin invalidates an in-flight projection from the old workspace', async t => {
  const f = fixture(t);
  f.put('descriptions', { 'a.png': 'before remount' });
  const { descriptions } = await f.section('revision');
  let release;
  const started = new Promise(resolve => {
    f.holdOpen(() => new Promise(continueOpen => {
      release = continueOpen;
      resolve();
    }));
  });
  const old = f.section('descriptions');
  await started;
  f.holdOpen(null);
  const workspace = path.join(f.root, 'second');
  f.mount(workspace);
  release();
  assert.deepEqual(await old, { workspace: f.workspace, version: descriptions, status: 'invalid' });
  const fresh = await f.section('descriptions');
  assert.equal(fresh.workspace, workspace);
  assert.notEqual(fresh.version, descriptions);
  assert.deepEqual(fresh.labels, { 'a.png': 'before remount' });
});

test('an invalid legacy archive still returns source labels explicitly confirmed by its index', async t => {
  const f = fixture(t);
  f.put('index', {
    confirmed: { sourceImage: 'new.png' },
    cleared: { sourceImage: '' },
    legacy: { workflow: 'still looking up a source' },
  });
  f.write('archive', '{broken');
  const { sources } = await f.section('revision');
  f.holdOpen(() => {
    f.holdOpen(null);
    throw new Error('transient index open error');
  });
  assert.deepEqual(await f.section('sources'), { workspace: f.workspace, version: sources, status: 'invalid' });
  assert.deepEqual(await f.section('sources'), {
    workspace: f.workspace, version: sources, status: 'invalid',
    labels: { confirmed: 'new.png', cleared: '' },
  });
  f.put('archive', { legacy: { sourceImage: 'found.png' } });
  const recovered = await f.section('sources');
  assert.equal(recovered.status, 'ready');
  assert.notEqual(recovered.version, sources);
  assert.deepEqual(recovered.labels, { confirmed: 'new.png', cleared: '', legacy: 'found.png' });

  f.write('index', '{broken');
  const invalid = await f.section('sources');
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.labels, undefined);
});

test('single-image metadata returns only the requested row from a large lazy archive', async t => {
  const f = fixture(t);
  const wanted = 'renders/target_00002_.png';
  const target = { workflow: 'exact', prompt: 'keep prompt', seed: 0 };
  const archive = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => ['other' + i + '.png', { prompt: '远处'.repeat(40) }]));
  archive['target_00002_.png'] = { ...target, file: wanted, unused: 'omit unused' };
  f.put('archive', archive);
  assert.ok(fs.statSync(f.file('archive')).size > 300000);
  assert.equal((await f.imageMeta()).status, 'query-required');
  assert.equal((await f.imageMeta('../outside.png')).status, 'missing');
  assert.equal(f.syncReads.includes(f.file('archive')), false);
  assert.deepEqual(await f.imageMeta(wanted), { workspace: f.workspace, query: wanted, status: 'ready', meta: target });
  assert.equal((await f.imageMeta('elsewhere/target_00002_.png')).status, 'missing');
  assert.equal((await f.imageMeta('renders/missing.png')).status, 'missing');
  assert.equal((await f.imageMeta('renders/another-missing.png')).status, 'missing');
  assert.equal(f.syncReads.filter(file => file === f.file('archive')).length, 1);
});
