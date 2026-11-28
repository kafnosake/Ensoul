'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const repo = path.resolve(__dirname, '..');
const moduleFile = path.join(repo, 'plugins/comfyui/cards.ts');

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const box = fs.mkdtempSync(path.join(temp, 'ensoul-comfy-card-storage-'));
  const reads = [];
  const writes = [];
  const files = [];
  let activeWorkspace = 'project-a';
  const file = (name, workspace = activeWorkspace) => path.join(box, workspace, name);
  const put = (name, value, workspace) => {
    const target = file(name, workspace);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const version = text => ({
    hash: text === undefined ? 'missing' : crypto.createHash('sha256').update(text).digest('hex'),
    eol: text?.match(/\r\n|\n/)?.[0], size: text?.length || 0, mtimeMs: 0,
  });
  const get = target => fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : undefined;
  const api = { fs: {
    async readVersioned(name, panelId, { expectedWorkspace }) {
      reads.push({ name, panelId, expectedWorkspace });
      if (expectedWorkspace !== activeWorkspace) return { error: 'workspace changed' };
      const text = get(file(name));
      return { text, version: version(text) };
    },
    async write(name, text, panelId, baseline, { expectedWorkspace, allowMissing }) {
      if (expectedWorkspace !== activeWorkspace) return { ok: false, error: 'workspace changed' };
      const before = version(get(file(name)));
      const conflict = before.hash !== baseline.hash || (before.hash === 'missing' && !allowMissing);
      writes.push({ name, panelId, expectedWorkspace, conflict });
      if (conflict) return { ok: false, conflict };
      put(name, text);
      return { ok: true };
    },
  } };
  const evaluate = filename => {
    if (files.includes(filename)) assert.fail('unexpected circular dependency');
    files.push(filename);
    const source = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : '';
    assert.ok(source, 'the cards module must exist');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
    const module = { exports: {} };
    vm.runInNewContext(outputText, {
      module, exports: module.exports, TextEncoder, crypto: crypto.webcrypto,
      require(name) {
        if (name === './api') return { api };
        assert.match(name, /^\./);
        return evaluate(path.resolve(path.dirname(filename), name + '.ts'));
      },
    }, { filename });
    files.pop();
    return module.exports;
  };
  t.after(() => {
    const real = fs.realpathSync(box);
    assert.equal(path.dirname(real), temp);
    assert.match(path.basename(real), /^ensoul-comfy-card-storage-/);
    fs.rmSync(real, { recursive: true, force: true });
  });
  return { evaluate: () => evaluate(moduleFile), reads, writes, put, value: (name, workspace) => get(file(name, workspace)), switchTo: workspace => { activeWorkspace = workspace; } };
}

const chars = '.ensoul/comfyui/cards/characters.json';
const styles = '.ensoul/comfyui/cards/styles.json';
const workspace = 'project-a';
const panel = 'fixture-panel';

test('both renderer card libraries open empty without writing or loading old development data', async t => {
  const f = fixture(t);
  f.put('.ensoul/comfyui/style-cards.json', { cards: [{ id: 'old', title: 'former style' }] });
  f.put('.ensoul/comfyui/character-cards.json', { cards: [{ id: 'old', name: 'former character' }] });
  const store = f.evaluate();
  assert.equal((await store.readCards('style', panel, workspace)).length, 0);
  assert.equal((await store.readCards('character', panel, workspace)).length, 0);
  assert.deepEqual(f.reads.map(row => row.name), [styles, chars]);
  assert.deepEqual(f.writes, []);
});

for (const [kind, nameField, dataPath] of [['character', 'name', chars], ['style', 'title', styles]]) {
  test(`renderer ${kind} card creation, edit, reload and deletion preserve other fields`, async t => {
    const f = fixture(t);
    f.put(dataPath, '{\r\n  "cards": [],\r\n  "userSetting": true\r\n}');
    const store = f.evaluate();
    const card = { ...store.newCard(kind), [nameField]: ' fixture card ', workflow: 'saved-workflow' };
    const [saved] = await store.saveCard(kind, panel, workspace, card);
    assert.equal(saved[nameField], 'fixture card');
    const [loaded] = await f.evaluate().readCards(kind, panel, workspace);
    assert.equal(loaded.id, saved.id);
    await store.saveCard(kind, panel, workspace, { ...loaded, [nameField]: 'edited' }, loaded);
    const [updated] = await store.readCards(kind, panel, workspace);
    assert.equal(updated[nameField], 'edited');
    await store.deleteCard(kind, panel, workspace, updated);
    assert.equal((await store.readCards(kind, panel, workspace)).length, 0);
    assert.match(f.value(dataPath), /\r\n/);
    assert.deepEqual(JSON.parse(f.value(dataPath)), { cards: [], userSetting: true });
  });
}

test('concurrent creation merges different cards while stale edits and cross-workspace writes are refused', async t => {
  const f = fixture(t);
  const store = f.evaluate();
  const alpha = { ...store.newCard('style'), title: 'alpha', workflow: 'fixture' };
  const beta = { ...store.newCard('style'), title: 'beta', workflow: 'fixture' };
  await Promise.all([store.saveCard('style', panel, workspace, alpha), store.saveCard('style', 'other', workspace, beta)]);
  assert.ok(f.writes.some(write => write.conflict));
  const rows = await store.readCards('style', panel, workspace);
  assert.equal(rows.length, 2);
  const original = rows.find(row => row.id === alpha.id);
  await store.saveCard('style', panel, workspace, { ...original, title: 'updated' }, original);
  await assert.rejects(store.deleteCard('style', 'other', workspace, original), /重新加载/);
  f.switchTo('project-b');
  await assert.rejects(store.saveCard('style', panel, workspace, beta), /workspace changed/);
  assert.equal(f.value(styles, 'project-b'), undefined);
});

test('malformed renderer card libraries remain untouched', async t => {
  const f = fixture(t);
  const store = f.evaluate();
  f.put(styles, '{ broken');
  const card = { ...store.newCard('style'), title: 'fixture', workflow: 'fixture' };
  await assert.rejects(store.saveCard('style', panel, workspace, card), /无法解析/);
  assert.equal(f.value(styles), '{ broken');
});
