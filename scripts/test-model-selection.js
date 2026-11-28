const test = require('node:test');
const assert = require('node:assert/strict');
const { bootTestHost } = require('./headless-test-host.cjs');

for (const key of Object.keys(process.env)) if (key.startsWith('ENSOUL_KEY_')) delete process.env[key];

test('会话模型选择经过真实 IPC，与下一轮实际读取的配置一致', async (t) => {
  const { store, invoke } = await bootTestHost(t);
  const catalog = (...ids) => invoke('providers:save', {
    key: 'fixture', label: 'Fixture', api: 'openai-completions', baseUrl: 'https://fixture.invalid',
    models: ids.map(id => ({ id, name: id })),
  });
  const chat = () => invoke('panel:create', { kind: 'chat', title: '模型选择测试' }).id;
  const get = (id) => invoke('model:get', id);
  const set = (id, patch) => invoke('model:set', id, { ...patch, fromCatalog: true });
  const one = 'fixture::one', two = 'fixture::two', three = 'fixture::three';
  catalog('one', 'two', 'three');

  await t.test('主动跟随后跨广播和重新加载仍跟随，普通会话保持原模型', () => {
    invoke('model:set', 'main', { pick: one });
    const follower = chat(), ordinary = chat(), driver = chat();
    assert.equal(get(ordinary).pick, one);
    set(follower, { pick: two });
    set(driver, { pick: one });
    const receipt = set(follower, { pick: '' });
    assert.equal(receipt.pick, one);
    assert.equal(receipt.followsDefault, true);
    assert.equal(store.publicState().models[follower].model, 'one');
    set(driver, { pick: three });
    assert.equal(get(follower).pick, three);
    assert.equal(store.modelForPanel(follower).model, 'three');
    assert.equal(store.modelForPanel(ordinary).model, 'one');
    assert.equal(store.flushNow(), true);
    store.load();
    set(driver, { pick: two });
    assert.equal(get(follower).followsDefault, true);
    assert.equal(get(follower).pick, two);
    assert.equal(get(ordinary).pick, one);
    assert.equal(set(follower, { pick: three }).followsDefault, false);
    set(driver, { pick: one });
    assert.equal(get(follower).pick, three);
  });

  await t.test('目录更新、面板关闭或角色锁定时拒绝旧选择，保留会话和默认值', () => {
    const id = chat();
    set(id, { pick: one, think: 'low' });
    assert.ok(invoke('model:catalog').find(p => p.key === 'fixture').models.some(m => m.id === 'two'));
    catalog('one', 'three');
    assert.throws(() => set(id, { pick: two, think: 'high' }), /模型/);
    assert.equal(get(id).pick, one);
    assert.equal(get(id).think, 'low');
    invoke('panel:patch', id, { lockedModel: true });
    assert.throws(() => set(id, { pick: three }), /角色卡/);
    assert.throws(() => set(id, { think: 'high' }), /角色卡/);
    invoke('panel:close', id);
    assert.throws(() => set(id, { pick: three }), /面板/);
    assert.equal(get('main').pick, one);
    assert.equal(get(chat()).pick, one);
    // 编程接口支持提供方能识别、尚未列在目录里的自定义模型。
    const custom = chat();
    invoke('model:set', custom, { pick: 'fixture::dynamic' });
    assert.equal(store.modelForPanel(custom).model, 'dynamic');
  });

  await t.test('手动选择 auto 后，旧窗口的思考设置不再覆盖这次选择', () => {
    invoke('model:set', 'main', { think: 'high' });
    const id = chat(), inherited = chat();
    assert.equal(get(id).think, 'high');
    assert.equal(set(id, { think: '' }).think, '');
    invoke('model:set', 'main', { think: 'low' });
    assert.equal(store.modelForPanel(id).think, '');
    assert.equal(store.modelForPanel(inherited).think, 'low');
    assert.equal(store.flushNow(), true);
    store.load();
    assert.equal(get(id).think, '');
    assert.equal(get(inherited).think, 'low');
  });
});
