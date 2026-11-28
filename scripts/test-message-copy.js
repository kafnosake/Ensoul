'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', 'src/renderer');
function compile(relative) {
  const filename = path.resolve(root, relative);
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    fileName: filename,
  }).outputText;
  return globals => {
    const exports = {};
    vm.runInNewContext(code, { ...globals, exports }, { filename });
    return exports;
  };
}
const clipboardModule = compile('ui/clipboard.ts');
const footerModule = compile('panel/chat/MessageFooter.tsx');
const messageModule = compile('panel/chat/Message.tsx');
const messageEditDraftsModule = compile('panel/chat/message-edit-drafts.ts');
const flush = () => new Promise(setImmediate);
const fence = String.fromCharCode(96).repeat(3);
const markdown = '# 原始标题\r\n\r\n列表  保留双空格\r\n' + fence + 'ts\r\n\tconst item = 1;  \r\n' + fence + '\r\n';
const stats = { files: [], ms: 999, at: 100, total: 25, tokensOut: 7 };

function fixture({ write, ...message } = {}) {
  const writes = [];
  const timers = new Map();
  const states = new Map();
  let timerId = 0;
  let slots;
  let slot;
  const react = {
    Fragment: Symbol(),
    memo: component => component,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useMemo: make => make(),
    useCallback: callback => callback,
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useRef: (current) => slots[slot++] ??= { current },
    useId: () => 'copy-fixture',
    useEffect: () => {},
    useState(initial) {
      const index = slot++;
      slots[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      const state = slots[index];
      return [state.value, next => { state.value = typeof next === 'function' ? next(state.value) : next; }];
    },
  };
  const navigator = write === null ? {} : { clipboard: { writeText(text) {
    writes.push(text);
    return write?.(text) ?? Promise.resolve();
  } } };
  const setTimeout = fn => { timers.set(++timerId, fn); return timerId; };
  const clearTimeout = id => { timers.delete(id); };
  const globals = { React: react, navigator, window: { setTimeout, clearTimeout }, setTimeout, clearTimeout };
  const t = text => text;
  const modules = {
    react,
    '../../core/i18n': { t, useLang: () => ({ t }) },
    '../../core/useWorkspace': { useWorkspace: () => null },
    '../../ui/clipboard': clipboardModule(globals),
    '../../ui/markdown': { renderMarkdown: () => '可见的非源文本' },
    '../../ui/file-open': {
      useWorkspaceRoot: () => '', findImagePathIn: () => null, looksLikeFile: () => false,
      isImagePath: () => false, isElidedPath: () => false,
    },
    '../../ui/theme': { getToolStepMode: () => 'standard' },
    './format': { fmtDur: () => '', fmtTime: () => '', fmtTokens: () => '' },
    './display-mentions': { stripDisplayedMentionTags: source => source },
    '../../ui/icons': Object.fromEntries(['IconCheck', 'IconCopy'].map(name => [name, name])),
  };
  const require = name => modules[name] ?? {};
  const footer = footerModule({ ...globals, require });
  modules['./MessageFooter'] = footer;
  modules['./message-edit-drafts'] = messageEditDraftsModule({ require });
  const { Message } = messageModule({ ...globals, require });
  const props = {
    role: 'assistant', panel: { id: 'reply-panel' }, id: 'message-1', at: 150, content: markdown,
    ...message,
  };
  const components = new Set([Message, ...Object.values(footer).filter(value => typeof value === 'function')]);
  function visit(node, found, key = '') {
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, found, key + '/' + index));
    } else if (node?.props) {
      if (components.has(node.type)) {
        const address = key + '/' + node.type.name;
        if (!states.has(address)) states.set(address, []);
        slots = states.get(address);
        slot = 0;
        visit(node.type(node.props), found, address);
      } else {
        found.push(node);
        visit(node.props.children, found, key + '/children');
      }
    }
  }
  const elements = () => {
    const found = [];
    visit(react.createElement(Message, props), found);
    return found;
  };
  const copyButton = () => elements().find(node => node.type === 'button' &&
    /^(复制回复|复制|已复制|复制失败，可重试)$/.test(node.props['aria-label'] ?? node.props.title));
  return {
    writes, copyButton, elements,
    copy() {
      const button = copyButton();
      assert.ok(button, 'reply has a native copy action');
      button.props.onClick();
    },
    feedback() {
      const button = copyButton();
      return button?.props['aria-label'] ?? button?.props.title;
    },
    expire() {
      for (const run of [...timers.values()]) run();
      timers.clear();
    },
  };
}

test('普通历史助手回复就地显示复制回复，完整复制 Markdown 字节', async () => {
  const f = fixture();
  const button = f.copyButton();
  assert.ok(button);
  assert.ok(button.props.children.some(child => child === '复制回复' || child?.props?.children.includes('复制回复')));
  f.copy();
  await flush();
  assert.equal(f.feedback(), '已复制');
  assert.deepEqual(f.writes, [markdown]);
  f.expire();
  assert.equal(f.feedback(), '复制回复');
});

test('统计脚注同样等待回执才显示成功，失败不改正文且可重试', async () => {
  const pending = [];
  const f = fixture({ stats, write: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  // First test a completed write, then reject the next attempt only after the new action is installed.
  f.copy();
  assert.equal(f.feedback(), '复制回复');
  pending[0].resolve();
  await flush();
  assert.equal(f.feedback(), '已复制');
  f.copy();
  pending[1].reject(new Error('clipboard denied fixture'));
  await flush();
  assert.equal(f.feedback(), '复制失败，可重试');
  assert.equal(f.copyButton().props.disabled, undefined);
  f.copy();
  pending[2].resolve();
  await flush();
  assert.equal(f.feedback(), '已复制');
  assert.deepEqual(f.writes, [markdown, markdown, markdown]);
});

test('连续点击时旧失败回执不会覆盖新成功', async () => {
  const pending = [];
  const f = fixture({ write: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  f.copy();
  f.copy();
  pending[1].resolve();
  await flush();
  pending[0].reject(new Error('old clipboard write'));
  await flush();
  assert.equal(f.feedback(), '已复制');
  assert.deepEqual(f.writes, [markdown, markdown]);
});

test('用户消息保留复制动作，没有剪贴板时显示可重试；工具和流式不加回复复制', async () => {
  const user = fixture({ role: 'user', write: null });
  assert.equal(user.feedback(), '复制');
  user.copy();
  await flush();
  assert.equal(user.feedback(), '复制失败，可重试');
  assert.deepEqual(user.writes, []);
  for (const fields of [{ role: 'tool', stats }, { streaming: true, stats }, { content: ' \r\n' }, { content: '', stats }]) {
    assert.equal(fixture(fields).copyButton(), undefined);
  }
});
