'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../src/renderer/shell/SettingsDialog.tsx');
const source = fs.readFileSync(filename, 'utf8');
const start = source.indexOf('type PriceDraft =');
assert.ok(start >= 0);
const { outputText } = ts.transpileModule(source.slice(start), {
  fileName: filename,
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});

const draft = { key: 'fixture', label: 'Initial', api: 'openai-completions', baseUrl: 'https://one.invalid', models: [] };
const receipt = patch => [{ key: patch.key, label: patch.label, api: patch.api, baseUrl: patch.baseUrl, models: patch.models, hasKey: !!patch.apiKey, builtin: false }];
const defer = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
};

function fixture({ save = async patch => receipt(patch), list = async () => ({ models: [] }), isNew = false } = {}) {
  const state = [];
  const saved = [];
  const writes = [];
  const lookups = [];
  let tree, cursor, effects, dirty;
  const next = () => state[cursor++] ??= {};
  function effect(run, deps) {
    const item = next();
    if (item.deps?.length === deps.length && deps.every((value, i) => Object.is(value, item.deps[i]))) return;
    effects.push(() => {
      item.cleanup?.();
      item.deps = deps;
      item.cleanup = run();
    });
  }
  const ProviderForm = vm.runInNewContext(outputText + '\nProviderForm;', {
    Error,
    React: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    },
    useState(initial) {
      const item = next();
      if (!Object.hasOwn(item, 'value')) item.value = typeof initial === 'function' ? initial() : initial;
      return [item.value, update => {
        const value = typeof update === 'function' ? update(item.value) : update;
        if (!Object.is(item.value, value)) { item.value = value; dirty = true; }
      }];
    },
    useEffect: effect,
    useLayoutEffect: effect,
    useRef: initial => next().ref ??= { current: initial },
    useOpenKeys: () => ({ has: () => false, toggle() {}, shiftAfterDrop() {} }),
    t: (text, args = {}) => text.replace(/\{(\w+)\}/g, (_, name) => args[name] ?? name),
    pushLayer: () => 'layer',
    dropLayer() {},
    document: { addEventListener() {}, removeEventListener() {} },
    api: { providers: {
      catalog: async () => receipt(draft),
      save(patch) { writes.push(patch); return save(patch, writes.length); },
      models(query) { lookups.push(query); return list(query, lookups.length); },
    } },
  }, { filename });
  function render() {
    for (let attempt = 0; attempt < 15; attempt++) {
      cursor = 0; effects = []; dirty = false;
      tree = ProviderForm({ draft, isNew, onSaved: list => saved.push(list), onCancel() {} });
      effects.forEach(run => run());
      if (!dirty) return;
    }
    assert.fail('provider form did not settle');
  }
  function nodes(node = tree, disabled = false) {
    if (Array.isArray(node)) return node.flatMap(item => nodes(item, disabled));
    if (!node?.props) return [];
    const blocked = disabled || (node.type === 'fieldset' && node.props.disabled);
    return [{ ...node, disabled: blocked || !!node.props.disabled }, ...nodes(node.children, blocked)];
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join('');
    return node?.props ? text(node.children) : typeof node === 'string' ? node : '';
  }
  const button = name => {
    const match = nodes().find(node => node.type === 'button' && text(node).includes(name));
    assert.ok(match, 'missing button ' + name);
    return match;
  };
  const input = name => {
    const label = nodes().find(node => node.type === 'label' && text(node).includes(name));
    assert.ok(label, 'missing field ' + name);
    return nodes(label, label.disabled).find(node => node.type === 'input');
  };
  render();
  return {
    writes, saved, lookups, button, input,
    click(name, rerender = true) {
      const control = button(name);
      assert.equal(control.disabled, false, name);
      control.props.onClick();
      if (rerender) render();
    },
    change(name, value) {
      const control = input(name);
      if (control.disabled) return;
      control.props.onChange({ target: { value }, currentTarget: { value } });
      render();
    },
    getText: () => text(tree),
    fields: placeholder => nodes().filter(node => node.type === 'input' && node.props.placeholder === placeholder),
    async flush() { await new Promise(setImmediate); render(); },
  };
}

test('one save is in flight, and its submitted draft cannot be edited before the receipt', async () => {
  const save = defer();
  const view = fixture({ save: () => save.promise });
  view.change('名称', 'Ready');
  view.click('保存', false);
  view.click('保存', false);
  assert.equal(view.writes.length, 1);
  await view.flush();
  assert.equal(view.input('名称').disabled, true);
  view.change('名称', 'Would be lost');
  assert.equal(view.input('名称').props.value, 'Ready');
  save.resolve(receipt(view.writes[0]));
  await view.flush();
  assert.equal(view.saved.length, 1);
});

test('a rejected save unlocks the form and keeps the inputs available for retry', async () => {
  const view = fixture({ isNew: true, save: (patch, attempt) => attempt === 1 ? Promise.reject(new Error('bridge unavailable')) : Promise.resolve(receipt(patch)) });
  view.change('名称', 'Edited');
  view.change('API 密钥', 'fixture-credential');
  view.click('保存');
  await view.flush();
  assert.match(view.getText(), /保存失败/);
  assert.equal(view.input('名称').props.value, 'Edited');
  assert.equal(view.input('API 密钥').props.value, 'fixture-credential');
  assert.equal(view.saved.length, 0);
  view.click('保存');
  await view.flush();
  assert.equal(view.saved.length, 1);
  assert.equal(view.writes[1].label, 'Edited');
});

test('a catalog without the submitted provider and a stale catalog both leave the form open', async () => {
  const view = fixture({ save: async (patch, attempt) => attempt === 1 ? [] : attempt === 2 ? receipt(draft) : receipt(patch) });
  view.change('名称', 'Updated provider');
  for (let attempt = 0; attempt < 2; attempt++) {
    view.click('保存');
    await view.flush();
    assert.equal(view.saved.length, 0);
    assert.equal(view.input('名称').props.value, 'Updated provider');
    assert.match(view.getText(), /保存失败/);
  }
  view.click('保存');
  await view.flush();
  assert.equal(view.saved.length, 1);
});

test('a rejected discovery unlocks the retry button and repeated add clicks include each model once', async () => {
  const view = fixture({ list: async (_query, attempt) => {
    if (attempt === 1) throw new Error('bridge unavailable');
    return { models: [{ id: 'new-model', name: 'New model' }] };
  } });
  view.click('列出可用模型');
  await view.flush();
  assert.match(view.getText(), /拉取失败/);
  view.click('列出可用模型', false);
  view.click('列出可用模型', false);
  assert.equal(view.lookups.length, 2);
  await view.flush();
  view.click('new-model', false);
  view.click('new-model', false);
  await view.flush();
  assert.equal(view.fields('模型 id').filter(node => node.props.value === 'new-model').length, 1);
  assert.equal(view.button('new-model').disabled, true);
});

test('changing service details allows a fresh lookup and discards the older provider list', async () => {
  const first = defer();
  const view = fixture({ list: (_query, attempt) => attempt === 1 ? first.promise : Promise.resolve({ models: [{ id: 'latest', name: 'Latest' }] }) });
  view.click('列出可用模型');
  await view.flush();
  view.change('API 地址', 'https://two.invalid');
  view.click('列出可用模型');
  await view.flush();
  assert.equal(view.lookups[1].baseUrl, 'https://two.invalid');
  assert.match(view.getText(), /latest/);
  first.resolve({ models: [{ id: 'outdated', name: 'Outdated' }] });
  await view.flush();
  assert.match(view.getText(), /latest/);
  assert.doesNotMatch(view.getText(), /outdated/);
});

test('a provider removal failure stays by the existing row and allows a confirmed retry', async () => {
  const start = source.indexOf('  const removeProvider = async (');
  const end = source.indexOf('  const savedProvider =', start);
  assert.ok(start >= 0 && end > start);
  const code = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let info = { providers: receipt(draft) };
  let removal;
  const closed = [];
  const calls = [];
  const removeProvider = vm.runInNewContext(code + '\nremoveProvider;', {
    Error,
    t: text => text,
    removeProviderRequest: { current: null },
    setProviderRemoval: value => { removal = value; },
    setInfo: update => { info = update(info); },
    closeEdit: key => closed.push(key),
    api: { providers: { async remove(key) {
      calls.push(key);
      if (calls.length === 1) throw new Error('write denied');
      if (calls.length === 2) return receipt(draft);
      return [];
    } } },
  }, { filename });

  await Promise.all([removeProvider(draft.key), removeProvider(draft.key)]);
  assert.deepEqual(calls, [draft.key]);
  assert.equal(info.providers.length, 1);
  assert.equal(removal.key, draft.key);
  assert.match(removal.error, /write denied/);
  assert.deepEqual(closed, []);

  await removeProvider(draft.key);
  assert.equal(info.providers.length, 1);
  assert.deepEqual(closed, []);

  await removeProvider(draft.key);
  assert.equal(info.providers.length, 0);
  assert.equal(removal, null);
  assert.deepEqual(closed, [draft.key]);
});
