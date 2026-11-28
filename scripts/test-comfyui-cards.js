'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const test = require('node:test');
const vm = require('node:vm');

const pluginFile = path.resolve(__dirname, '../plugins/comfyui/index.js');
const fixtureGraph = {
  1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'fixture.safetensors' } },
  2: { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: '{{prompt}}' } },
  3: { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'workflow negative' } },
  4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512 } },
  5: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], steps: 20, cfg: 5, seed: '{{seed}}' } },
};
const modelA = { id: 'a', kind: 'lora', label: 'First', name: 'first.safetensors', strength: 0.75 };
const modelB = { id: 'b', kind: 'lora', label: 'Second', name: 'second.safetensors', strength: 0.9 };
const firstCard = { name: 'Fixture Character', aliases: ['Fixture Alias'], assets: [modelA, modelB, { kind: 'text', label: 'Notes', body: 'User-created notes' }] };

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const box = fs.mkdtempSync(path.join(temp, 'ensoul-comfy-cards-'));
  const workspace = path.join(box, 'workspace');
  const dataPath = rel => path.join(box, 'app-project', rel);
  const module = { exports: {} };
  const posted = [];
  const uploads = [];
  const tools = new Map();
  const timers = [];
  const json = payload => ({ ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) });
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const currentHash = file => fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'missing';
  const fsApi = {
    writeBatch(entries) {
      for (const { path: logical, text, expected } of entries) {
        const file = dataPath(logical);
        assert.equal(currentHash(file), expected);
        put(file, JSON.parse(text));
      }
    },
  };
  const socket = () => {
    const result = new EventEmitter();
    result.setNoDelay = () => {};
    result.write = () => {};
    result.destroy = () => result.emit('close');
    queueMicrotask(() => {
      result.emit('connect');
      result.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    });
    return result;
  };
  vm.runInNewContext(fs.readFileSync(pluginFile, 'utf8'), {
    module, __dirname: path.dirname(pluginFile), Buffer, URL, FormData, Blob, AbortController, TextDecoder,
    require(name) {
      if (name === 'net') return { connect: socket };
      assert.ok(['fs', 'path', 'crypto'].includes(name), 'unexpected plugin dependency ' + name);
      return require(name);
    },
    process: { platform: process.platform, env: {}, cwd: () => workspace },
    setInterval(fn, delay) { timers.push({ fn, delay }); return { unref() {} }; },
    setTimeout() { return { unref() {} }; }, clearInterval() {}, clearTimeout() {},
    t: (text, vars = {}) => Object.entries(vars).reduce((out, [key, value]) => out.replaceAll(`{${key}}`, value), text),
    fetch: async (url, options) => {
      const req = new URL(url);
      assert.equal(req.origin, 'http://127.0.0.1:8188');
      switch (req.pathname) {
        case '/upload/image':
          uploads.push(Buffer.from(await options.body.get('image').arrayBuffer()));
          return json({ name: 'fixture-reference.png' });
        case '/prompt':
          posted.push(JSON.parse(options.body).prompt);
          return json({ prompt_id: 'fixture' });
        case '/history/fixture': return json({ fixture: { outputs: { 9: { images: [{ filename: 'fixture.png' }] } } } });
        case '/view': return { ok: true, arrayBuffer: async () => Buffer.from('fixture image') };
        default: assert.fail('unexpected fixture request ' + req.pathname);
      }
    },
  }, { filename: pluginFile });
  t.after(() => {
    module.exports.dispose();
    const real = fs.realpathSync(box);
    assert.equal(path.dirname(real), temp);
    assert.match(path.basename(real), /^ensoul-comfy-cards-/);
    fs.rmSync(real, { recursive: true, force: true });
  });
  return {
    dataPath, workspace, put, posted, uploads,
    mount() {
      tools.clear();
      timers.length = 0;
      module.exports.setup({
        workspace, dataPath, files: fsApi, param: key => key === 'see' ? 0 : undefined,
        addTool: (spec, invoke) => tools.set(spec.name, invoke),
        addStatusItem() {}, addCommand() {}, addPrompt() {}, addSettingsSection() {}, log() {},
      });
    },
    cards(args) {
      assert.ok(tools.has('comfyui_character_card'), 'the character card tool must be registered');
      return tools.get('comfyui_character_card')(args);
    },
    run: args => tools.get('comfyui_run')(args),
    panelDraw(args, expectedWorkspace = workspace) {
      put(dataPath('.ensoul/state/comfyui.cmd.json'), { workspace: expectedWorkspace, seq: 1, cmds: [{ action: 'draw', ...args }] });
      timers.find(timer => timer.delay === 400).fn();
    },
  };
}

test('character library starts without reading or creating old development card files', t => {
  const f = fixture(t);
  const formerFile = '.ensoul/comfyui/character-cards.json';
  for (const outdated of [f.dataPath(formerFile), path.join(f.workspace, formerFile)]) f.put(outdated, { cards: [firstCard] });
  f.mount();
  assert.match(f.cards({ action: 'list' }), /还没有角色卡/);
  assert.equal(fs.existsSync(f.dataPath('.ensoul/comfyui/cards/characters.json')), false);
});

test('user-created characters can be saved, edited, reloaded and deleted', t => {
  const f = fixture(t);
  f.mount();
  assert.match(f.cards({ action: 'save', card: firstCard }), /已保存/);
  f.mount();
  assert.match(f.cards({ action: 'get', name: 'fixture alias' }), /User-created notes/);
  assert.match(f.cards({ action: 'save', name: firstCard.name, card: { ...firstCard, name: 'Renamed Fixture' } }), /已保存/);
  f.mount();
  assert.match(f.cards({ action: 'list' }), /Renamed Fixture/);
  assert.doesNotMatch(f.cards({ action: 'list' }), /Fixture Character/);
  assert.match(f.cards({ action: 'delete', name: 'Renamed Fixture' }), /已删除/);
  assert.match(f.cards({ action: 'list' }), /还没有角色卡/);
});

test('named style and character cards affect a submission without editing the stored workflow', async t => {
  const f = fixture(t);
  const workflowFile = f.dataPath('.ensoul/comfyui/workflows/fixture.json');
  f.put(workflowFile, fixtureGraph);
  const before = fs.readFileSync(workflowFile, 'utf8');
  f.put(f.dataPath('.ensoul/comfyui/cards/styles.json'), { cards: [
    { id: 'style', title: 'Fixture Style', workflow: 'fixture', stylePrompt: 'Framing notes', defaultPrompt: 'fixture default',
      negativePrompt: 'fixture negative', params: { size: '640×480', steps: 28, cfg: 7 } },
  ] });
  f.mount();
  assert.match(f.cards({ action: 'save', card: firstCard }), /已保存/);
  const result = await f.run({ style: 'Fixture Style', characters: ['Fixture Alias'], seed: 45, set: { '5.inputs.steps': 24 } });
  assert.match(result, /出图完成/);
  const graph = f.posted[0];
  assert.equal(graph[2].inputs.text, 'fixture default');
  assert.equal(graph[3].inputs.text, 'fixture negative');
  assert.equal(graph[5].inputs.steps, 24);
  assert.equal(graph[5].inputs.cfg, 7);
  assert.deepEqual(graph[4].inputs, { width: 640, height: 480 });
  assert.deepEqual(graph[2].inputs.clip, ['1', 1]);
  const tail = graph[graph[5].inputs.model[0]];
  assert.equal(tail.inputs.lora_name, modelB.name);
  const first = graph[tail.inputs.model[0]];
  assert.equal(first.inputs.lora_name, modelA.name);
  assert.deepEqual(first.inputs.model, ['1', 0]);
  assert.equal(fs.readFileSync(workflowFile, 'utf8'), before);
});

test('a character reference goes to the image slot and an incompatible graph reports it before submission', async t => {
  const f = fixture(t);
  const ref = 'reference.png';
  f.put(path.join(f.workspace, ref), 'fixture reference');
  f.mount();
  assert.match(f.cards({ action: 'save', card: { name: 'Reference Character', assets: [{ kind: 'ref', path: ref }] } }), /已保存/);
  const args = { workflow: JSON.stringify(fixtureGraph), prompt: 'fixture', characters: ['Reference Character'] };
  assert.match(await f.run(args), /没有.*\{\{image\}\}/);
  assert.equal(f.posted.length, 0);
  const editGraph = { ...fixtureGraph, 6: { class_type: 'LoadImage', inputs: { image: '{{image}}' } } };
  assert.match(await f.run({ ...args, workflow: JSON.stringify(editGraph) }), /出图完成/);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.posted[0][6].inputs.image, 'fixture-reference.png');
});

test('the gallery draw command applies both card types and records the actual submission parameters', async t => {
  const f = fixture(t);
  const workflowFile = f.dataPath('.ensoul/comfyui/workflows/fixture.json');
  f.put(workflowFile, fixtureGraph);
  f.put(f.dataPath('.ensoul/comfyui/cards/styles.json'), { cards: [
    { id: 'style', title: 'Fixture Style', workflow: 'fixture', negativePrompt: 'fixture negative', params: { steps: 19 } },
  ] });
  f.mount();
  assert.match(f.cards({ action: 'save', card: firstCard }), /已保存/);
  f.panelDraw({ name: 'fixture', style: 'style', characters: ['Fixture Character'], prompt: 'panel override', negative: '' });
  for (let i = 0; i < 20; i++) {
    const state = f.dataPath('.ensoul/state/comfyui-draw.json');
    if (fs.existsSync(state) && /fixture\.png|"error":\s*".+"/.test(fs.readFileSync(state, 'utf8'))) break;
    await new Promise(setImmediate);
  }
  const state = JSON.parse(fs.readFileSync(f.dataPath('.ensoul/state/comfyui-draw.json'), 'utf8'));
  assert.equal(state.error, '');
  assert.equal(state.items[0].params.steps, 19);
  assert.equal(f.posted[0][2].inputs.text, 'panel override');
  assert.equal(f.posted[0][3].inputs.text, 'workflow negative');
  assert.equal(f.posted[0][f.posted[0][5].inputs.model[0]].inputs.lora_name, modelB.name);
  assert.deepEqual(JSON.parse(fs.readFileSync(workflowFile, 'utf8')), fixtureGraph);
});

test('a card reference linked outside the workspace is rejected without uploading it', async t => {
  const f = fixture(t);
  const outside = path.join(path.dirname(f.workspace), 'outside');
  f.put(path.join(outside, 'reference.png'), 'outside fixture');
  fs.mkdirSync(f.workspace);
  fs.symlinkSync(outside, path.join(f.workspace, 'linked'), 'junction');
  f.mount();
  assert.match(f.cards({ action: 'save', card: { name: 'Reference Character', assets: [{ kind: 'ref', path: 'linked/reference.png' }] } }), /已保存/);
  const graph = { ...fixtureGraph, 6: { class_type: 'LoadImage', inputs: { image: '{{image}}' } } };
  assert.match(await f.run({ workflow: JSON.stringify(graph), prompt: 'fixture', characters: ['Reference Character'] }), /工作区外/);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.posted.length, 0);
});

test('a pending gallery draw from another workspace is ignored', async t => {
  const f = fixture(t);
  f.put(f.dataPath('.ensoul/comfyui/workflows/fixture.json'), fixtureGraph);
  f.mount();
  f.panelDraw({ name: 'fixture', prompt: 'another workspace' }, path.join(f.workspace, 'other'));
  await new Promise(setImmediate);
  assert.equal(f.posted.length, 0);
  assert.equal(fs.existsSync(f.dataPath('.ensoul/state/comfyui-draw.json')), false);
});
