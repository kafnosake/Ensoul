const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

const folder = path.resolve(__dirname, '../src/renderer/panel/chat');
const options = {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.React, esModuleInterop: true,
};

function load(file, imports, globals) {
  const filename = path.join(folder, file);
  assert.ok(fs.existsSync(filename), file + ' must implement the find interface');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: options, fileName: filename });
  const exports = {};
  vm.runInNewContext(outputText, {
    ...globals, exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected import ' + name);
      return imports[name];
    },
  }, { filename });
  return exports;
}

function all(node) {
  if (Array.isArray(node)) return node.flatMap(all);
  return node?.props ? [node, ...all(node.children)] : [];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (node?.props) return text(node.children);
  return typeof node === 'string' ? node : '';
}
function translate(key, values = {}) {
  return key.replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
}
const message = (id, role, content, fields) => ({ id, role, content, createdAt: 1, ...fields });

function fixture(initialMessages, initialQuery = '') {
  let messages = initialMessages;
  let root;
  let cursor;
  let effects;
  let now = 1000;
  let closes = 0;
  const slots = [];
  const picks = [];
  const focus = [];
  const changes = [];
  let selects = 0;
  const inputElement = {
    focus: options => focus.push(options?.preventScroll === true),
    select: () => selects++,
  };
  const listElement = { scrollTop: 0, clientHeight: 500, querySelector: () => null };
  const react = {
    createElement(type, props, ...children) {
      props ??= {};
      if (props.ref && type === 'input') props.ref.current = inputElement;
      if (props.ref && props.role === 'listbox') props.ref.current = listElement;
      return { type, props, children };
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: initial };
      return [slot.value, value => { slot.value = typeof value === 'function' ? value(slot.value) : value; }];
    },
    useId() { return slots[cursor++] ??= 'find-test'; },
    useMemo(fn, deps) {
      const slot = slots[cursor++] ??= {};
      if (!slot.deps || !deps.every((dep, i) => Object.is(dep, slot.deps[i]))) Object.assign(slot, { deps, value: fn() });
      return slot.value;
    },
    useEffect(effect, deps) {
      const slot = slots[cursor++] ??= {};
      if (!slot.deps || !deps.every((dep, i) => Object.is(dep, slot.deps[i]))) {
        slot.deps = deps;
        effects.push(effect);
      }
    },
  };
  const globals = { Date: { now: () => now } };
  const markdownFence = load('../../ui/markdown-fence.ts', {});
  const markdownSyntax = { '../../ui/markdown-fence': markdownFence, '../../ui/markdown-list': load('../../ui/markdown-list.ts', {}) };
  const { ChatFind } = load('ChatFind.tsx', {
    react,
    './imeKeys': load('imeKeys.ts', {}, globals),
    './find-text-range': load('find-text-range.ts', {}),
    './display-mentions': load('display-mentions.ts', markdownSyntax),
    ...markdownSyntax,
    '../../ui/markdown-inline': load('../../ui/markdown-inline.ts', {}),
    '../../core/i18n': { useLang: () => ({ t: translate }) },
    '../../ui/icons': { IconClose() {}, IconChevron() {} },
    '../../ui/styles/chat-find.css': {},
  }, globals);
  const render = () => {
    cursor = 0;
    effects = [];
    root = ChatFind({ messages, onPick: id => picks.push(id), onClose: () => closes++, initialQuery, onQueryChange: value => changes.push(value) });
    for (const effect of effects) effect();
  };
  const input = () => all(root).find(node => node.type === 'input');
  const options = () => all(root).filter(node => node.props.role === 'option');
  const button = label => all(root).find(node => node.type === 'button' && node.props['aria-label'] === label);
  render();
  return {
    root: () => root, input, options, button, focus, picks,
    closes: () => closes,
    selects: () => selects,
    changes,
    selected: () => options().find(row => row.props['aria-selected'] === true),
    status: () => text(all(root).find(node => node.props.role === 'status')),
    change(value) {
      const target = { value };
      input().props.onChange({ currentTarget: target, target });
      render();
    },
    key(key, extras = {}) {
      const event = {
        key, target: inputElement, nativeEvent: {},
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        ...extras,
      };
      const keydown = input().props.onKeyDown ?? root.props.onKeyDown;
      keydown(event);
      render();
      return event;
    },
    compose(type, value) {
      input().props['onComposition' + type]({ currentTarget: { value } });
      render();
    },
    click(node) { node.props.onClick(); render(); },
    update(next) { messages = next; render(); },
    advance(ms) { now += ms; },
  };
}

test('find uses the readable message, preserves source casing in context and skips hidden turns', () => {
  const rows = [
    message('old-user', 'user', 'Earlier **C++ [v2]** still applies'),
    message('tool', 'tool', 'C++ [v2] appeared in a tool'),
    message('system', 'system', 'C++ [v2] appeared in an instruction'),
    message('silent', 'user', 'C++ [v2] injected by a plugin', { silent: true }),
    message('raw-only', 'assistant', 'C++ [v2] is not shown', { displayContent: '' }),
    message('latest', 'assistant', 'older hidden text', {
      displayContent: '🚀'.repeat(100) + ' found c++ [V2] with the next steps ' + 'later '.repeat(100),
    }),
  ];
  const view = fixture(rows);
  assert.equal(view.root().props.className, 'chat-find');
  assert.deepEqual(view.focus, [true]);
  view.change('  C++ [v2]  ');
  assert.equal(view.status(), '找到 2 条消息');
  assert.deepEqual(view.options().map(row => all(row).find(node => node.type === 'mark').children[0]), ['c++ [V2]', 'C++ [v2]']);
  assert.match(text(view.options()[0]), /助手.*….*found c\+\+ \[V2\] with the next steps.*…/);
  assert.match(text(view.options()[1]), /你.*Earlier C\+\+ \[v2\] still applies/);
  view.click(view.options()[0]);
  view.click(view.options()[1]);
  assert.deepEqual(view.picks, ['latest', 'old-user']);
  assert.deepEqual(view.focus, [true]);
  view.change('does not exist');
  assert.equal(view.status(), '没有匹配的消息');
  view.key('Enter');
  assert.deepEqual(view.picks, ['latest', 'old-user']);
});

test('find searches literal references in visible code while ignoring the message routing labels', () => {
  const body = [
    '请看 #面板:「真实路由」 @预设:「派活」',
    '',
    '```ts',
    "  const panel = '#面板:「代码字面」';",
    "  const preset = '@预设:「代码标记」';",
    '```',
  ].join('\n');
  const view = fixture([message('code-with-route', 'user', body, { mentions: ['panel-1'], assignees: ['preset:one'] })]);
  view.change('真实路由');
  assert.equal(view.status(), '没有匹配的消息');
  view.change('派活');
  assert.equal(view.status(), '没有匹配的消息');
  view.change('#面板:「代码字面」');
  assert.equal(view.status(), '找到 1 条消息');
  assert.match(text(view.selected()), /const panel = '#面板:「代码字面」';/);
  view.change('@预设:「代码标记」');
  assert.equal(view.status(), '找到 1 条消息');
  assert.match(text(view.selected()), /const preset = '@预设:「代码标记」';/);
});

test('find keeps only one page of matches mounted and keyboard selection crosses pages', () => {
  const rows = Array.from({ length: 27 }, (_, index) => message('row-' + index, 'user', 'shared keyword ' + index));
  const view = fixture(rows);
  view.change('keyword');
  assert.equal(view.status(), '找到 27 条消息');
  assert.equal(view.options().length, 20);
  assert.equal(view.selected().props.id, view.input().props['aria-activedescendant']);
  assert.match(text(view.selected()), /keyword 26/);
  for (let index = 0; index < 20; index++) view.key('ArrowDown');
  assert.equal(view.options().length, 7);
  assert.match(text(view.selected()), /keyword 6/);
  assert.equal(view.button('下一页').props.disabled, true);
  view.key('Enter');
  assert.deepEqual(view.picks, ['row-6']);
  view.update([...rows, message('new', 'assistant', 'keyword new')]);
  assert.match(text(view.selected()), /keyword 6/);
  view.click(view.button('上一页'));
  assert.equal(view.options().length, 20);
  assert.match(text(view.selected()), /keyword new/);
  view.key('PageDown');
  assert.match(text(view.selected()), /keyword 7/);
  view.change('keyword 20');
  assert.match(text(view.selected()), /keyword 20/);
});

test('opening with remembered text searches immediately, selects it and only reports confirmed input', () => {
  const view = fixture([message('target', 'assistant', '测试与记忆 matched')], 'matched');
  assert.deepEqual(view.focus, [true]);
  assert.equal(view.selects(), 1);
  assert.equal(view.input().props.value, 'matched');
  assert.equal(view.status(), '找到 1 条消息');
  assert.deepEqual(view.changes, []);
  view.compose('Start');
  view.change('jiyi');
  assert.deepEqual(view.changes, []);
  view.compose('End', '记忆');
  assert.deepEqual(view.changes, ['记忆']);
  assert.match(text(view.selected()), /记忆/);
  view.change('');
  assert.deepEqual(view.changes, ['记忆', '']);
  assert.equal(view.status(), '');
});

test('composition confirmation never navigates or closes and ordinary Escape closes', () => {
  const view = fixture([message('target', 'assistant', '这里是测试结果')]);
  view.compose('Start');
  view.change('ceshi');
  assert.equal(view.input().props.value, 'ceshi');
  assert.equal(view.status(), '');
  assert.equal(view.key('Enter', { keyCode: 229 }).prevented, undefined);
  assert.equal(view.key('Escape').prevented, undefined);
  assert.equal(view.closes(), 0);
  assert.deepEqual(view.picks, []);
  view.compose('End', '测试');
  assert.equal(view.status(), '找到 1 条消息');
  assert.equal(view.key('Enter').prevented, undefined, 'candidate confirmation follows compositionend');
  assert.deepEqual(view.picks, []);
  assert.equal(view.key('Enter').prevented, true);
  assert.deepEqual(view.picks, ['target']);
  view.compose('Start');
  view.compose('End', '测试');
  view.key('Escape');
  assert.equal(view.closes(), 0);
  view.advance(75);
  assert.equal(view.key('Escape').prevented, true);
  assert.equal(view.closes(), 1);
  view.click(view.button('关闭查找'));
  assert.equal(view.closes(), 2);
});

test('find keeps nested delimiters literal and skips real backtick and tilde delimiters', () => {
  const tick = String.fromCharCode(96);
  const narrow = tick.repeat(3);
  const outer = tick.repeat(4);
  const body = [
    '#面板:「真正的标记」',
    outer + 'example-language',
    narrow + 'js',
    '## literal heading',
    narrow,
    outer + ' not a closing line',
    '**literal tokens**',
    outer + ' ',
    '~~~~shell-language',
    '### another heading',
    '~~~',
    '**literal tilde tokens**',
    '~~~~~',
    '**normal Markdown after fences**',
  ].join('\n');
  const view = fixture([message('code', 'user', body, { mentions: ['target'] })]);
  for (const term of [narrow + 'js', '## literal heading', '**literal tokens**', '### another heading', '**literal tilde tokens**']) {
    view.change(term);
    assert.equal(view.options().length, 1, term);
  }
  for (const term of ['example-language', 'shell-language', '真正的标记', '**normal Markdown after fences**']) {
    view.change(term);
    assert.equal(view.options().length, 0, term);
  }
  view.change('normal Markdown after fences');
  assert.equal(view.options().length, 1);
});

test('查找与正文使用相同的链接标题及行内代码文字', () => {
  const view = fixture([message('reply', 'assistant',
    '请看[文档](https://example.test/topic_(v2))尾部，示例是 `` `a` 和 [b](url) ``。')]);
  for (const term of ['文档尾部', '`a` 和 [b](url)']) {
    view.change(term);
    assert.equal(view.status(), '找到 1 条消息');
  }
  view.change('topic_');
  assert.equal(view.status(), '没有匹配的消息');
});

test('查找可横跨加粗与行内代码，以及链接名中的格式', () => {
  const view = fixture([message('reply', 'assistant',
    '**运行 `run.ts`**，然后[打开 `file.md`](https://example.test/file)。')]);
  view.change('运行 run.ts，然后打开 file.md');
  assert.equal(view.status(), '找到 1 条消息');
});
