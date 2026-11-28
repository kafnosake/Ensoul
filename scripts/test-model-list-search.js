'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function compile(relative) {
  const filename = path.resolve(__dirname, '../src/renderer', relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  return (imports, globals = {}) => {
    const exports = {};
    vm.runInNewContext(outputText, { ...globals, exports, require: name => imports[name] ?? {} }, { filename });
    return exports;
  };
}
const component = compile('panel/ModelList.tsx');
const ime = compile('panel/chat/imeKeys.ts');
const flush = () => new Promise(setImmediate);
const chosen = { provider: 'bright', pick: 'bright::chat-123', name: 'Nova', hasKey: true, think: '' };
const groups = [
  { key: 'bright', label: 'Bright Cloud', hasKey: true, models: [
    { id: 'chat-123', name: 'Nova' }, { id: 'code-v4', name: 'Editor' },
  ] },
  { key: 'factory', label: '模型工厂', hasKey: false, models: [
    { id: 'nova-latest', name: 'Nova' }, { id: 'qian-2026', name: '千问' },
  ] },
  { key: 'large', label: 'Long Catalog', hasKey: true, models: Array.from({ length: 110 }, (_, i) => ({ id: 'model-' + i, name: 'Version ' + i })) },
];

function fixture({ catalog = groups, translate = message => message, onOpenSettings } = {}) {
  const slots = [];
  const writes = [];
  const focused = [];
  let tree, cursor, pending, dirty, closed = 0, time = 1000;
  function AnchoredPopover() {}
  const equal = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const slot = () => slots[cursor++] ??= {};
  const effect = (run, deps) => {
    const value = slot();
    if (!equal(value.deps, deps)) pending.push(() => {
      value.cleanup?.();
      Object.assign(value, { deps, cleanup: run() });
    });
  };
  const react = {
    Fragment: Symbol(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useId: () => 'fixture-models',
    useState(initial) {
      const value = slot();
      if (!Object.hasOwn(value, 'state')) value.state = typeof initial === 'function' ? initial() : initial;
      return [value.state, update => {
        const next = typeof update === 'function' ? update(value.state) : update;
        if (!Object.is(value.state, next)) { value.state = next; dirty = true; }
      }];
    },
    useRef(value) { return slot().ref ??= { current: value }; },
    useEffect: effect,
    useLayoutEffect: effect,
    useMemo: make => make(),
    useCallback: action => action,
  };
  const globals = { Date: { now: () => time } };
  const { ModelList } = component({
    react,
    '../ui/popover': { AnchoredPopover },
    '../core/i18n': { t: translate },
    './chat/imeKeys': ime({}, globals),
    '../core/api': { api: { model: {
      get: async () => chosen,
      catalog: async () => catalog,
      async set(panelId, update) {
        writes.push([panelId, update]);
        if (!update.pick) return { ...chosen, ...update };
        const [provider, id] = update.pick.split('::');
        const model = groups.find(group => group.key === provider)?.models.find(model => model.id === id);
        return { ...chosen, pick: update.pick, provider, name: model?.name ?? id };
      },
    } } },
  }, globals);

  function rows(node = tree) {
    if (Array.isArray(node)) return node.flatMap(rows);
    return node?.props ? [node, ...rows(node.children)] : [];
  }
  const find = predicate => rows().find(predicate);
  const input = () => find(node => node.type === 'input');
  const option = title => find(node => node.props.role === 'option' && node.props.title === title);
  function render() {
    for (let attempts = 0; attempts < 15; attempts++) {
      dirty = false; cursor = 0; pending = [];
      tree = ModelList({ panelId: 'panel-a', anchor: {}, id: 'popup-models', onOpenSettings, onClose: () => closed++ });
      for (const node of rows()) {
        if (!node.props.ref) continue;
        node.props.ref.current = {
          focus(options) { focused.push(options?.preventScroll === true); },
          scrollIntoView() {},
          getBoundingClientRect: () => ({ top: 40, bottom: 70 }),
          scrollTop: 0, clientHeight: 100,
        };
      }
      for (const run of pending) run();
      if (!dirty) return;
    }
    assert.fail('picker failed to settle');
  }
  function type(value, commit = true) {
    const target = { value };
    input().props.onChange({ target, currentTarget: target });
    if (commit) render();
  }
  function key(name, commit = true, extra = {}) {
    const event = {
      key: name, nativeEvent: {},
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      ...extra,
    };
    input().props.onKeyDown(event);
    if (commit) render();
    return event;
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join('');
    return node?.props ? text(node.children) : typeof node === 'string' ? node : '';
  }
  render();
  return {
    writes, focused, input, option, type, key,
    list: () => rows().filter(node => node.props.role === 'option').map(node => node.props.title),
    groupNames: () => rows().filter(node => node.props.className === 'ml-group-name').map(text),
    popup: () => tree.props,
    firstControl: () => find(node => node.type === 'input' || node.type === 'button').type,
    allText: () => text(tree),
    button: name => find(node => node.type === 'button' && text(node) === name),
    clear() { find(node => node.type === 'button' && text(node) === '清空').props.onClick(); render(); },
    closeCount: () => closed,
    compose(type, value) { input().props['onComposition' + type]({ currentTarget: { value } }); render(); },
    advance(ms) { time += ms; },
    async settle() { await flush(); render(); },
  };
}

test('search is the first control and filters whole and large catalogues without losing provider or current model', async () => {
  const view = fixture();
  assert.ok(view.input());
  assert.equal(view.popup().focusOnOpen, true);
  assert.equal(view.popup().id, 'popup-models');
  assert.equal(view.firstControl(), 'input');
  await view.settle();
  assert.equal(view.list().length, 114);
  assert.match(view.option('chat-123').props.className, /is-on/);

  view.type('bright ＣＬＯＵＤ');
  assert.deepEqual(view.groupNames(), ['Bright Cloud']);
  assert.deepEqual(view.list(), ['chat-123', 'code-v4']);
  assert.match(view.option('chat-123').props.className, /is-on/);
  view.type('ＮＯＶＡ');
  assert.deepEqual(view.groupNames(), ['Bright Cloud', '模型工厂']);
  assert.deepEqual(view.list(), ['chat-123', 'nova-latest']);
  view.type('model-109');
  assert.deepEqual(view.list(), ['model-109']);
  view.type('absent');
  assert.match(view.allText(), /没有匹配的内容/);
  assert.equal(view.input().props['aria-activedescendant'], undefined);
  view.clear();
  assert.equal(view.input().props.value, '');
  assert.equal(view.list().length, 114);
  assert.deepEqual(view.focused, [true]);
});

test('keys and clicks choose only the visible row under the current query, even before the next render', async () => {
  const view = fixture();
  await view.settle();
  view.type('bright');
  const oldRow = view.option('chat-123');
  view.type('千问', false);
  oldRow.props.onClick();
  view.key('Enter', false);
  assert.deepEqual(view.writes, []);
  await view.settle();
  assert.deepEqual(view.list(), ['qian-2026']);
  view.type('bright');
  view.key('ArrowDown');
  assert.equal(view.input().props['aria-activedescendant'], view.option('code-v4').props.id);
  view.key('ArrowUp');
  assert.equal(view.input().props['aria-activedescendant'], view.option('chat-123').props.id);
  view.key('ArrowDown');
  view.type('bright cloud');
  assert.equal(view.input().props['aria-activedescendant'], view.option('chat-123').props.id);
  view.key('ArrowDown', false);
  view.key('Enter', false);
  assert.deepEqual(view.writes.map(([panel, update]) => [panel, update.pick]), [['panel-a', 'bright::code-v4']]);
  await view.settle();
  assert.equal(view.closeCount(), 1);

  const mouse = fixture();
  await mouse.settle();
  mouse.type('nova-latest');
  mouse.option('nova-latest').props.onClick();
  await mouse.settle();
  assert.deepEqual(mouse.writes.map(([panel, update]) => [panel, update.pick]), [['panel-a', 'factory::nova-latest']]);
});

test('IME composition and same-turn Enter do not choose a model', async () => {
  const view = fixture();
  await view.settle();
  view.compose('Start');
  view.type('qianwen');
  assert.equal(view.list().length, 114);
  const composing = view.key('Enter');
  assert.equal(composing.defaultPrevented, undefined);
  assert.equal(composing.stopped, true);
  view.compose('End', '千问');
  assert.deepEqual(view.list(), ['qian-2026']);
  view.key('Enter');
  assert.deepEqual(view.writes, []);
  view.advance(60);
  assert.equal(view.key('Enter', true, { keyCode: 229 }).defaultPrevented, undefined);
  assert.deepEqual(view.writes, []);
  view.key('Enter');
  assert.deepEqual(view.writes.map(([, update]) => update.pick), ['factory::qian-2026']);
});

test('provider groups with no models show an empty catalog and can open provider settings', async () => {
  let opens = 0;
  const view = fixture({ catalog: groups.map(group => ({ ...group, models: [] })), onOpenSettings: () => opens++ });
  await view.settle();
  assert.match(view.allText(), /提供方还没有配置模型/);
  assert.doesNotMatch(view.allText(), /还没有可用的提供方/);
  view.type('nova');
  assert.match(view.allText(), /提供方还没有配置模型/);
  assert.doesNotMatch(view.allText(), /没有匹配的内容/);
  view.button('在设置里加提供方').props.onClick();
  assert.equal(opens, 1);
});

test('thinking tooltips follow the language of the current render', async () => {
  let language = 'zh';
  const view = fixture({ translate: text => language + ' · ' + text });
  await view.settle();
  assert.match(view.button('auto').props.title, /^zh · /);
  language = 'en';
  await view.settle();
  assert.match(view.button('auto').props.title, /^en · /);
});
