const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

// All reads go to the temporary profile. Give this Node process only fixture credentials.
for (const key of Object.keys(process.env)) if (key.startsWith('ENSOUL_KEY_')) delete process.env[key];

test('设置只在提供方配置与明确填写的密钥都保存后确认', async t => {
  const { invoke, userData } = await bootTestHost(t);
  const atomic = require('../dist/main/atomic-write');
  const cred = require('../dist/main/credentials');
  const file = path.join(userData, 'providers.json');
  const originalWrite = atomic.writeFileAtomicSync;
  const provider = key => ({ key, label: key, api: 'openai-completions', baseUrl: 'https://fixture.invalid', models: [{ id: 'one', name: 'One' }] });
  const save = draft => invoke('providers:save', draft);
  const list = () => invoke('providers:catalog');
  const get = key => list().find(p => p.key === key);

  await t.test('首次打开未配置的工作台时，连续取模型复用已知空文件状态', child => {
    assert.equal(fs.existsSync(file), false);
    const readFileSync = fs.readFileSync;
    let reads = 0;
    child.mock.method(fs, 'readFileSync', (target, ...args) => {
      if (target === file || target === cred.credentialsPath()) reads++;
      return readFileSync(target, ...args);
    });
    for (let i = 0; i < 10; i++) list();
    assert.ok(reads <= 2, '短时间打开模型列表重复读文件 ' + reads + ' 次');
  });

  await t.test('只改名称不会把环境变量中的临时密钥复制到磁盘', () => {
    process.env.ENSOUL_KEY_FIXTURE_ENV = 'temporary-env-value';
    try {
      save(provider('fixture-env'));
      assert.equal(get('fixture-env').hasKey, true);
      save({ ...provider('fixture-env'), label: 'renamed', apiKey: '' });
      assert.equal(cred.fileKeys()['fixture-env'], undefined);
    } finally {
      delete process.env.ENSOUL_KEY_FIXTURE_ENV;
    }
  });

  await t.test('保存/删除失败保留原目录和密钥，重试可以提交', child => {
    save({ ...provider('fixture-write'), apiKey: 'first-fixture-key' });
    const before = fs.readFileSync(file, 'utf8');
    const fail = child.mock.method(atomic, 'writeFileAtomicSync', (target, ...args) => {
      if (target === file) throw new Error('simulated storage failure');
      return originalWrite(target, ...args);
    });
    assert.throws(() => save({ ...provider('fixture-write'), label: 'changed', apiKey: 'replacement-fixture-key' }), /simulated/);
    assert.equal(get('fixture-write').label, 'fixture-write');
    assert.equal(cred.keyOf('fixture-write'), 'first-fixture-key');
    assert.throws(() => invoke('providers:remove', 'fixture-write'), /simulated/);
    assert.equal(get('fixture-write').hasKey, true);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    fail.mock.restore();
    save({ ...provider('fixture-write'), label: 'changed', apiKey: 'replacement-fixture-key' });
    assert.equal(get('fixture-write').label, 'changed');
    assert.equal(cred.keyOf('fixture-write'), 'replacement-fixture-key');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('replacement-fixture-key'));
    invoke('providers:remove', 'fixture-write');
    assert.equal(cred.keyOf('fixture-write'), '');
    assert.equal(get('fixture-write'), undefined);
  });

  await t.test('外部写入的提供方与内置空目录在下次保存及重读时仍保留', () => {
    save(provider('fixture-baseline'));
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    snapshot.providers.push(provider('fixture-external'));
    fs.writeFileSync(file, JSON.stringify(snapshot));
    save(provider('fixture-next'));
    assert.ok(get('fixture-external'));
    const builtin = list().find(p => p.builtin);
    assert.ok(builtin);
    save({ ...builtin, models: [] });
    const outside = JSON.parse(fs.readFileSync(file, 'utf8'));
    outside.providers.push(provider('fixture-later'));
    fs.writeFileSync(file, JSON.stringify(outside));
    save(provider('fixture-final'));
    assert.deepEqual(get(builtin.key).models, []);
    assert.ok(get('fixture-later'));
  });

  await t.test('旧版预设可补上单价，新保存的未定价条目重读后仍未定价', () => {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const builtin = require('../dist/main/providers').PRESETS.find(p => p.builtin && p.models.some(m => m.price));
    const priced = builtin.models.find(m => m.price);
    const config = state.providers.find(p => p.key === builtin.key);
    config.models = [{ id: priced.id, name: priced.name }];
    state.version = 1;
    fs.writeFileSync(file, JSON.stringify(state));
    save(provider('fixture-refresh'));
    assert.deepEqual(get(builtin.key).models[0].price, priced.price);
    const result = save({ ...get(builtin.key), models: [{ id: priced.id, name: 'My model' }] });
    assert.equal(result.find(p => p.key === builtin.key).models[0].price, undefined);
    save(provider('fixture-refresh'));
    assert.equal(get(builtin.key).models[0].price, undefined);
  });

  await t.test('配置已损坏时编辑保留原文件，旧版密钥迁移失败时保留唯一副本', child => {
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{');
    try {
      assert.throws(() => save(provider('fixture-other')));
      assert.equal(fs.readFileSync(file, 'utf8'), '{');
    } finally { fs.writeFileSync(file, good); }

    const legacy = JSON.parse(good);
    legacy.providers.push({ ...provider('fixture-legacy'), apiKey: 'legacy-fixture-key' });
    const raw = JSON.stringify(legacy);
    fs.writeFileSync(file, raw);
    const fail = child.mock.method(atomic, 'writeFileAtomicSync', (target, ...args) => {
      if (target === cred.credentialsPath()) throw new Error('simulated credential failure');
      return originalWrite(target, ...args);
    });
    assert.throws(() => save(provider('fixture-other')), /simulated/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    fail.mock.restore();
    save(provider('fixture-other'));
    assert.equal(cred.fileKeys()['fixture-legacy'], 'legacy-fixture-key');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('legacy-fixture-key'));
  });
});
