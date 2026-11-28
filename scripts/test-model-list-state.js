'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../src/renderer/panel/ModelList.tsx');
const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  fileName: filename,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React, esModuleInterop: true,
  },
});

const imePath = path.join(path.dirname(filename), 'chat/imeKeys.ts');
const imeKeys = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(imePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: imeKeys }, { filename: imePath });

const live = (overrides = {}) => ({
  pick: 'p::one', provider: 'Provider', name: 'One', hasKey: true, think: 'off', ...overrides,
});
const groups = [{
  key: 'p', label: 'Provider', hasKey: true, api: 'chat', baseUrl: '', builtin: false,
  models: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
}];

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture({ get = () => live(), catalog = () => groups, set = () => live(), onOpenSettings } = {}) {
  const slots = [];
  const checked = [];
  const written = [];
  const closed = [];
  const reported = [];
  const focused = [];
  const id = 'model-picker';
  let panelId = 'A';
  let tree, slot, changed, layout, passive;
  const runEffect = (queue, run, deps) => {
    const address = slot++;
    const previous = slots[address];
    if (deps && previous?.deps && deps.length === previous.deps.length
      && deps.every((dep, offset) => Object.is(dep, previous.deps[offset]))) return;
    queue.push(() => {
      previous?.cleanup?.();
      slots[address] = { deps, cleanup: run() };
    });
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const address = slot++;
      slots[address] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[address].value, update => {
        const previous = slots[address].value;
        const value = typeof update === 'function' ? update(previous) : update;
        changed ||= !Object.is(value, previous);
        slots[address].value = value;
      }];
    },
    useRef: current => slots[slot++] ??= { current },
    useLayoutEffect: (run, deps) => runEffect(layout, run, deps),
    useEffect: (run, deps) => runEffect(passive, run, deps),
    useMemo: run => run(),
    useId: () => id,
    useCallback: run => run,
  };
  const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (whole, key) => values[key] ?? whole);
  const anchor = { ownerDocument: {}, focus: options => focused.push(options?.preventScroll) };
  const model = {
    get(key) { checked.push(key); return Promise.resolve(get(key)); },
    catalog() { return Promise.resolve(catalog()); },
    set(key, patch) { written.push({ key, patch }); return Promise.resolve(set(key, patch)); },
  };
  const modules = {
    react, '../ui/popover': { AnchoredPopover: 'popover' },
    '../core/api': { api: { model } }, '../core/i18n': { t }, './chat/imeKeys': imeKeys,
  };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, Error, require(name) {
      assert.ok(Object.hasOwn(modules, name), 'Node fixture has no external bridge for ' + name);
      return modules[name];
    },
  }, { filename });
  const { ModelList } = exports;

  function commit() {
    let renders = 0;
    do {
      assert.ok(renders++ < 18, 'ModelList renders settle');
      slot = 0;
      changed = false;
      layout = [];
      passive = [];
      const owner = panelId;
      tree = ModelList({
        panelId, anchor, id, onClose: () => closed.push(owner),
        onModelChanged: value => reported.push([owner, value.pick, value.think]),
        onOpenSettings,
      });
      for (const run of layout) run();
      for (const run of passive) run();
    } while (changed);
    return tree;
  }

  const find = (node, match) => {
    if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean);
    if (!node?.props) return;
    return match(node) ? node : find(node.props.children, match);
  };
  const text = node => Array.isArray(node) ? node.map(text).join('')
    : typeof node === 'string' ? node : node?.props ? text(node.props.children) : '';
  const button = label => find(commit(), node => node.type === 'button'
    && (text(node) === label || node.props['aria-label'] === label))?.props;
  const notice = () => text(find(commit(), node => node.props.role === 'alert'));
  const focus = (owner = id) => {
    anchor.ownerDocument.activeElement = { closest: () => owner ? { id: owner } : null };
  };
  async function settle() {
    await new Promise(setImmediate);
    commit();
  }
  commit();
  return {
    button, notice, settle, checked, written, closed, reported, focused, focus,
    select(next) { panelId = next; commit(); },
    dismiss() { commit().props.onClose(); },
    unmount() { for (const entry of slots) entry.cleanup?.(); },
  };
}

test('model mismatch retains selection, shows a retry, and closes only after confirmation', async () => {
  let saves = 0;
  const f = fixture({ set: () => ++saves === 1 ? live()
    : live({ pick: 'p::two', name: 'Two', followsDefault: false }) });
  await f.settle();
  f.focus();
  f.button('Two').onClick();
  await f.settle();
  assert.deepEqual(f.closed, []);
  assert.match(f.button('One').className, /is-on/);
  assert.match(f.notice(), /保存失败/);
  f.button('重试保存').onClick();
  await f.settle();
  assert.deepEqual(f.closed, ['A']);
  assert.deepEqual(f.focused, [true]);
  assert.deepEqual(f.reported.at(-1), ['A', 'p::two', 'off']);
  assert.equal(f.written.length, 2);
  assert.equal(f.written[0].patch.fromCatalog, true);
  assert.equal(f.written[1].patch.pick, 'p::two');
});

test('one write at a time and a delayed load cannot roll back the confirmed thinking level', async () => {
  const read = deferred();
  const saving = deferred();
  const f = fixture({ get: () => read.promise, set: () => saving.promise });
  const low = f.button('low');
  const high = f.button('high');
  low.onClick();
  high.onClick();
  assert.equal(f.written.length, 1);
  assert.equal(f.button('high').disabled, true);
  saving.resolve(live({ think: 'low' }));
  await f.settle();
  read.resolve(live({ think: 'off' }));
  await f.settle();
  assert.match(f.button('low').className, /is-on/);
  assert.ok(f.button('Two'));
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.reported, [['A', 'p::one', 'low']]);
});

test('previous-panel reads and writes cannot mark or close the current model list', async () => {
  const oldRead = deferred();
  const oldWrite = deferred();
  const f = fixture({
    get: owner => owner === 'A' ? oldRead.promise : live({ pick: 'p::two', name: 'Two', think: 'high' }),
    set: () => oldWrite.promise,
  });
  f.button('跟默认').onClick();
  assert.equal(f.written.length, 1);
  f.select('B');
  await f.settle();
  oldRead.resolve(live({ think: 'low' }));
  oldWrite.resolve(live({ pick: 'p::two', name: 'Two', followsDefault: true, think: 'low' }));
  await f.settle();
  assert.deepEqual(f.closed, []);
  assert.match(f.button('high').className, /is-on/);
  assert.deepEqual(f.reported.at(-1), ['B', 'p::two', 'high']);
});

test('closing during a write invalidates its late acknowledgement and does not take outside focus', async () => {
  const saving = deferred();
  const f = fixture({ set: () => saving.promise });
  await f.settle();
  f.button('Two').onClick();
  f.focus('different-popup');
  f.dismiss();
  f.unmount();
  saving.resolve(live({ pick: 'p::two', name: 'Two' }));
  await f.settle();
  assert.deepEqual(f.closed, ['A']);
  assert.deepEqual(f.focused, []);
  assert.deepEqual(f.reported, [['A', 'p::one', 'off']]);
});


test('a synchronous refresh failure keeps the previous data and permits a fresh load', async () => {
  let failed = false;
  const f = fixture({
    get() { if (failed) throw new Error('get unavailable'); return live(); },
    catalog() { return failed ? null : groups; },
  });
  await f.settle();
  failed = true;
  f.button('刷新').onClick();
  await f.settle();
  assert.match(f.button('One').className, /is-on/);
  assert.match(f.notice(), /get unavailable.*未收到有效的模型目录/);
  failed = false;
  f.button('重试').onClick();
  await f.settle();
  assert.equal(f.notice(), '');
  assert.deepEqual(f.checked, ['A', 'A', 'A']);
});

test('an explicit follow-default flag controls the selection and must be confirmed by a new host', async () => {
  let next = live({ followsDefault: false });
  const f = fixture({ get: () => live({ followsDefault: true }), set: () => next });
  await f.settle();
  assert.equal(f.button('跟默认')['aria-pressed'], true);
  f.button('跟默认').onClick();
  await f.settle();
  assert.match(f.notice(), /模型设置未生效/);
  assert.deepEqual(f.closed, []);
  next = live({ followsDefault: true });
  f.button('重试保存').onClick();
  await f.settle();
  assert.deepEqual(f.closed, ['A']);
});

test('old hosts can reply with an inherited thinking level, while new hosts confirm explicit auto', async () => {
  for (const modern of [false, true]) {
    let next = live(modern ? { think: 'high', followsDefault: false } : { think: 'high' });
    const f = fixture({ set: () => next });
    await f.settle();
    assert.equal(f.button('跟默认')['aria-pressed'], false);
    f.button('auto').onClick();
    await f.settle();
    if (modern) {
      assert.equal(f.button('off')['aria-pressed'], true);
      assert.match(f.notice(), /模型设置未生效/);
      next = live({ think: '', followsDefault: false });
      f.button('重试保存').onClick();
      await f.settle();
      assert.equal(f.button('auto')['aria-pressed'], true);
    } else {
      assert.equal(f.button('high')['aria-pressed'], true);
      assert.equal(f.notice(), '');
    }
    assert.deepEqual(f.closed, []);
    assert.equal(f.written[0].patch.think, '');
    assert.equal(f.written[0].patch.fromCatalog, true);
  }
});


test('provider settings opens only through a supplied action and while no write is pending', async () => {
  const label = '在设置里加提供方';
  assert.equal(fixture().button(label), undefined);
  const write = deferred();
  let settingsOpened = 0;
  const f = fixture({ set: () => write.promise, onOpenSettings: () => { settingsOpened++; } });
  await f.settle();
  assert.equal(f.button(label)?.type, 'button');
  f.button('low').onClick();
  assert.equal(f.button(label).disabled, true);
  f.button(label).onClick();
  assert.equal(settingsOpened, 0);
  write.resolve(live({ think: 'low' }));
  await f.settle();
  f.button(label).onClick();
  assert.equal(settingsOpened, 1);
  assert.deepEqual(f.closed, []);
});
