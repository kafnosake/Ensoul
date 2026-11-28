'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const pluginPath = path.resolve(__dirname, '../plugins/comfyui/index.js');
const source = fs.readFileSync(pluginPath, 'utf8');
const first = 'image_00001_.png';
const second = 'image_00002_.png';
const snippet = '原来那份提示词';

function fixture(t) {
  const parent = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ensoul-comfy-lazy-archives-'));
  const workspace = path.join(root, 'project');
  const dataPath = rel => path.join(root, 'runtime', rel);
  const state = file => dataPath('.ensoul/state/' + file);
  const meta = state('comfyui-image-meta.json');
  const desc = state('comfyui-image-desc.json');
  const index = state('comfyui-image-index.json');
  const output = name => path.join(workspace, 'comfyui/out', name);
  const trace = [];
  const timers = new Map();
  const timeouts = [];
  const blockedReads = new Set();
  const blockedUnlinks = new Set();
  const nop = () => {};
  const module = { exports: {} };
  const fakeFs = { ...fs,
    readFileSync(file, ...args) {
      if (file === meta || file === desc) trace.push(['read', file]);
      if (blockedReads.has(file)) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
      return fs.readFileSync(file, ...args);
    },
    writeFileSync(file, ...args) {
      if (file === meta || file === desc || file === index) trace.push(['write', file]);
      return fs.writeFileSync(file, ...args);
    },
    unlinkSync(file) {
      if (path.dirname(file) === path.dirname(output(first))) trace.push(['unlink', path.basename(file)]);
      if (blockedUnlinks.has(file)) throw Object.assign(new Error('fixture file busy'), { code: 'EBUSY' });
      return fs.unlinkSync(file);
    },
  };
  const forbidden = () => assert.fail('fixture must not open a socket or launch a process');
  const modules = {
    fs: fakeFs,
    path,
    crypto: require('node:crypto'),
    net: { isIP: require('node:net').isIP, connect: forbidden },
    child_process: { spawn: forbidden, spawnSync: forbidden },
  };
  vm.runInNewContext(source, {
    module, exports: module.exports,
    require(name) { assert.ok(modules[name], 'unexpected module ' + name); return modules[name]; },
    Buffer, URL, AbortController, process: { platform: process.platform, env: {}, cwd: () => workspace },
    setInterval(fn, delay) { timers.set(delay, fn); return { unref: nop }; },
    setTimeout(fn, delay) { const timer = { fn, delay, unref: nop }; timeouts.push(timer); return timer; },
    clearInterval: nop, clearTimeout: nop,
    // Setup's model refresh sees a simulated offline ComfyUI.
    fetch: async () => ({ ok: false }),
    t: value => value,
  }, { filename: pluginPath });
  t.after(() => {
    module.exports.dispose();
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('ensoul-comfy-lazy-archives-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  const put = (file, value) => write(file, JSON.stringify(value));
  const get = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  let seq = 0;
  return {
    meta, desc, index, output, trace, write, put, get, blockedReads, blockedUnlinks,
    mount() {
      seq = 0;
      module.exports.setup({ workspace, dataPath, log: nop, param: () => undefined,
        addTool: nop, addSettingsSection: nop, addStatusItem: nop, addCommand: nop, addPrompt: nop,
      });
    },
    run(delay) {
      const at = timeouts.findIndex(timer => timer.delay === delay);
      assert.ok(at >= 0, `missing timer ${delay}`);
      timeouts.splice(at, 1)[0].fn();
    },
    command(action, args = {}) {
      put(state('comfyui.cmd.json'), { seq: ++seq, cmds: [{ action, jobId: 'fixture', ...args }] });
      timers.get(400)();
    },
  };
}
const promptPNG = text => {
  const payload = Buffer.from('prompt\0' + JSON.stringify({ '1': { class_type: 'CLIPTextEncode', inputs: { text } } }));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length);
  header.write('tEXt', 4);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), header, payload, Buffer.alloc(4)]);
};

test('setup leaves archives untouched and scanning reads only the metadata archive', t => {
  const f = fixture(t);
  const previous = { [first]: { workflow: 'legacy', prompt: snippet }, [second]: { workflow: 'legacy', prompt: '另一份提示词' } };
  f.put(f.meta, previous);
  f.put(f.desc, { [first]: '旧版描述' });
  f.write(f.output(first), 'synthetic');
  f.write(f.output(second), 'synthetic');
  f.mount();
  assert.deepEqual(f.trace, []);
  f.run(1500);
  assert.deepEqual(f.trace, [['read', f.meta]]);
  assert.deepEqual(f.get(f.meta), previous);
  assert.deepEqual(f.get(f.desc), { [first]: '旧版描述' });
});

test('scanning a historical PNG recovers its prompt in a missing metadata archive', t => {
  const f = fixture(t);
  f.write(f.output(first), promptPNG(snippet));
  f.mount();
  assert.deepEqual(f.trace, []);
  f.run(1500);
  assert.equal(f.get(f.meta)[first].prompt, snippet);
  assert.equal(fs.existsSync(f.desc), false);
});

test('delete changes nothing when unlink fails and preserves any temporarily unreadable archive', (t) => {
  const f = fixture(t);
  const previous = { [first]: { prompt: 'one' }, [second]: { prompt: 'two' } };
  f.put(f.meta, previous);
  f.put(f.desc, { [first]: 'one', [second]: 'two' });
  f.write(f.output(first), 'synthetic');
  f.write(f.output(second), 'synthetic');
  f.mount();
  f.blockedUnlinks.add(f.output(first));
  f.command('delete-image', { file: f.output(first) });
  assert.deepEqual(f.trace, [['unlink', first]]);
  f.blockedUnlinks.clear();
  f.blockedReads.add(f.meta);
  f.command('delete-image', { file: f.output(first) });
  assert.equal(fs.existsSync(f.output(first)), false);
  assert.deepEqual(f.get(f.meta), previous);
  assert.deepEqual(f.get(f.desc), { [second]: 'two' });
  f.blockedReads.clear();
  f.command('delete-image', { file: f.output(second) });
  assert.equal(fs.existsSync(f.output(second)), false);
  assert.deepEqual(f.get(f.meta), { [first]: previous[first] });
  assert.deepEqual(f.get(f.desc), {});
});

test('deleting a namesake in the current output leaves another recorded path and its label intact', t => {
  const f = fixture(t);
  const previous = { [first]: { file: 'renders/older/' + first, prompt: snippet } };
  f.put(f.meta, previous);
  f.put(f.desc, { [first]: '旧目录的标签' });
  f.write(f.output(first), '合成的同名作品');
  f.mount();
  f.command('delete-image', { file: f.output(first) });
  assert.equal(fs.existsSync(f.output(first)), false);
  assert.deepEqual(f.get(f.meta), previous);
  assert.deepEqual(f.get(f.desc), { [first]: '旧目录的标签' });
});
