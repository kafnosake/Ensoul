'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function compile(file, globals) {
  const filename = path.resolve(__dirname, '../src/renderer/panel/chat', file);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    fileName: filename,
  }).outputText;
  const exports = {};
  vm.runInNewContext(source, { exports, ...globals }, { filename });
  return exports;
}

const item = (key, title, opening, ord) => ({
  key, title, ord, to: Date.now(), msgs: [{ role: 'user', content: opening }, { role: 'assistant', content: '后续内容' }],
});
const history = [
  item('latest', '最近对话', '新计划', 10),
  item('title', 'Render Queue', '另一个项目', 9),
  item('opening', '纹理交付', '请检查 Render   Queue 的缩略图', 8),
  item('other', '材质研究', '工具整理', 7),
];

function walk(node, next) {
  if (Array.isArray(node)) { node.forEach(child => walk(child, next)); return; }
  if (!node?.props) return;
  next(node);
  walk(node.props.children, next);
}

function fixture({ send, scheds = [] } = {}) {
  const slots = [];
  const calls = [];
  const focused = [];
  const window = new EventTarget();
  let resize;
  let width = 1200;
  let cursor;
  let changed;
  let effects;
  let tree;
  let visible = true;
  const effect = (run, deps) => {
    const i = cursor++;
    const prev = slots[i];
    if (prev && deps && deps.length === prev.deps?.length && deps.every((d, j) => Object.is(d, prev.deps[j]))) return;
    effects.push(() => {
      prev?.cleanup?.();
      slots[i] = { deps, cleanup: run() };
    });
  };
  const react = {
    Fragment: Symbol('fragment'),
    createElement(type, props, ...children) { return { type, props: { ...props, children } }; },
    useId: () => 'filter-test',
    useRef: value => slots[cursor++] ??= { current: value },
    useMemo: fn => fn(),
    useState(initial) {
      const i = cursor++;
      slots[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, update => {
        const prev = slots[i].value;
        const next = typeof update === 'function' ? update(prev) : update;
        if (!Object.is(prev, next)) changed = true;
        slots[i].value = next;
      }];
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
  const panel = { id: 'chat-1', chatW: 660 };
  const modules = {
    react,
    './useHist': { useHist: () => history, sendHistCmd: async (pid, command) => {
      calls.push({ ...command, pid });
      return send?.(command);
    } },
    './constants': { SESSION_W: 660, SESSION_GUTTER: 16 },
    './imeKeys': compile('imeKeys.ts'),
    '../../ui/zoom-space': { zoomScale: () => 1 },
    '../../core/i18n': { t: text => text },
  };
  const { HistRail } = compile('HistRail.tsx', {
    window,
    document: {},
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} disconnect() {} },
    require: name => modules[name] ?? {},
  });
  function render() {
    let count = 0;
    do {
      assert.ok(count++ < 20, 'renderer settles');
      cursor = 0;
      changed = false;
      effects = [];
      tree = HistRail({ panel, showHist: visible, scheds });
      walk(tree, node => {
        if (!node.props.ref || typeof node.props.ref !== 'object') return;
        node.props.ref.current = {
          parentElement: { getBoundingClientRect: () => ({ width }) },
          scrollIntoView() {},
          focus(options) { focused.push([node.props['aria-label'], options?.preventScroll]); },
        };
      });
      for (const run of effects) run();
    } while (changed);
  }

  const findAll = predicate => {
    const out = [];
    walk(tree, node => { if (predicate(node)) out.push(node); });
    return out;
  };
  const toggle = () => findAll(node => node.type === 'button' && node.props['aria-label'] === '搜索历史会话')[0];
  const input = () => findAll(node => node.type === 'input' && node.props.role === 'combobox')[0];
  const rows = () => findAll(node => node.props.role === 'option');
  function open() {
    assert.equal(typeof toggle()?.props.onClick, 'function', 'visible native history filter button');
    toggle().props.onClick();
    render();
    assert.ok(input(), 'filter input opens');
  }
  function change(value) {
    const field = input();
    field.props.onChange({ currentTarget: { value }, target: { value } });
    render();
  }
  function key(value, options = {}) {
    const event = {
      key: value, nativeEvent: {},
      preventDefault() { this.prevented = true; },
      stopPropagation() {},
      ...options,
    };
    input().props.onKeyDown(event);
    render();
    return event;
  }
  render();
  return {
    render, calls, focused, toggle, input, rows, open, change, key,
    selected() { return rows().find(row => row.props['aria-selected']); },
    close() { key('Escape'); },
    resize(w) { width = w; resize(); render(); },
    hideHistory() { visible = false; render(); },
    findAll,
  };
}

test('历史筛选命中原始标题和首条用户消息，按键进入选中的历史', async () => {
  const f = fixture();
  assert.equal(f.toggle()?.props['aria-expanded'], false);
  f.open();
  f.change('rEnDeR queue');
  assert.equal(f.rows().length, 2, 'match title or opening, ignoring case and spacing');
  assert.ok(f.selected());
  const first = f.selected().props.id;
  assert.equal(f.key('ArrowDown').prevented, true);
  assert.notEqual(f.selected().props.id, first);
  assert.equal(f.key('ArrowUp').prevented, true);
  assert.equal(f.selected().props.id, first);
  f.key('ArrowDown');
  assert.equal(f.key('Enter').prevented, true);
  await new Promise(setImmediate);
  f.render();
  assert.deepEqual(f.calls, [{ kind: 'jump', key: 'opening', pid: 'chat-1' }]);
  assert.equal(f.input(), undefined);
});

test('输入法确认仍归输入法，Esc 退出并把焦点送回放大镜', () => {
  const f = fixture();
  f.open();
  f.input().props.onCompositionStart();
  f.change('r');
  f.key('Enter');
  assert.deepEqual(f.calls, []);
  const event = { currentTarget: { value: '纹理' }, target: { value: '纹理' } };
  f.input().props.onCompositionEnd(event);
  f.render();
  assert.equal(f.rows().length, 1);
  assert.equal(f.key('Escape').prevented, undefined);
  assert.ok(f.input());
  assert.equal(f.key('Escape').prevented, true);
  assert.equal(f.input(), undefined);
  assert.deepEqual(f.focused.at(-1), ['搜索历史会话', true]);
});

test('筛选不提供拖动、改名或多选操作，退出后原来的行操作还在', () => {
  const f = fixture();
  const normalRows = () => f.findAll(node => node.props.className?.split(' ').includes('hist-row'));
  assert.ok(normalRows().some(row => row.props.draggable));
  f.open();
  f.change('queue');
  assert.ok(f.rows().every(row => !row.props.draggable && !row.props.onContextMenu));
  assert.equal(f.findAll(node => node.props.title === '更多' || node.props.title === '全选').length, 0);
  f.close();
  assert.equal(normalRows().length, history.length);
  assert.ok(normalRows().every(row => row.props.draggable && row.props.onContextMenu));
});

test('无匹配不会跳转，窄栏和只展示任务时保持原有的退让', () => {
  const f = fixture();
  f.open();
  f.change('没有这种历史');
  assert.equal(f.rows().length, 0);
  f.key('Enter');
  assert.deepEqual(f.calls, []);
  assert.ok(f.findAll(node => node.props.role === 'status').length > 0);
  f.resize(850);
  assert.equal(f.input(), undefined);
  assert.ok(f.findAll(node => node.props.className?.startsWith('hist-rail is-hidden')).length);
  f.resize(1200);
  assert.equal(f.toggle()?.props['aria-expanded'], false);
  f.hideHistory();
  assert.equal(f.toggle(), undefined);
});

test('窄栏只为定时任务保留空间，隐藏历史筛选入口', () => {
  const f = fixture({ scheds: [{ id: 'scheduled' }] });
  f.open();
  f.resize(850);
  assert.equal(f.input(), undefined);
  assert.equal(f.toggle(), undefined);
  assert.equal(f.findAll(node => node.props.className?.startsWith('hist-rail is-hidden')).length, 0);
});

test('已进入多选时，筛选入口不会把选中项藏起来', () => {
  const f = fixture();
  const row = f.findAll(node => node.props.className?.split(' ').includes('hist-row'))[0];
  row.props.onContextMenu({ preventDefault() {}, currentTarget: {}, clientX: 20, clientY: 20 });
  f.render();
  const multi = f.findAll(node => node.type === 'button' && node.props.children.includes('多选'))[0];
  multi.props.onClick();
  f.render();
  assert.equal(f.toggle()?.props.disabled, true);
  assert.ok(f.findAll(node => node.props.title === '全选').length);
  assert.equal(f.input(), undefined);
});

test('跳转未能发布时保留搜索词，同时给出失败原因', async () => {
  const f = fixture({ send: () => { throw new Error('readonly fixture'); } });
  f.open();
  f.change('texture impossible');
  assert.equal(f.rows().length, 0);
  f.change('材质');
  f.key('Enter');
  await new Promise(setImmediate);
  f.render();

  assert.equal(f.input().props.value, '材质');
  assert.equal(f.rows().length, 1);
  const alert = f.findAll(node => node.props.role === 'alert')[0];
  assert.match(alert.props.children.join(' '), /readonly fixture/);
});
