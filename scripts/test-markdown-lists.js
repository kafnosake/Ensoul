'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const renderer = path.resolve(__dirname, '../src/renderer');
function load(file, dependencies = {}, extra = '') {
  const filename = path.join(renderer, file);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React, esModuleInterop: true,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText + '\n' + extra, {
    exports, require(name) {
      assert.ok(Object.hasOwn(dependencies, name), 'fixture resolves only declared dependencies: ' + name);
      return dependencies[name];
    },
  }, { filename });
  return exports;
}

const fence = String.fromCharCode(96).repeat(3);
const markdownFence = load('ui/markdown-fence.ts');
const markdownList = load('ui/markdown-list.ts');
const markdownInline = load('ui/markdown-inline.ts');

function fixture() {
  const writes = [];
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore() {},
    useState: initial => [initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect() {},
  };
  const { renderMarkdown } = load('ui/markdown.tsx', {
    react,
    './file-open': { looksLikeFile: () => false },
    './artifact-menu': {},
    './clipboard': { copyText: async text => { writes.push(text); return true; } },
    './icons': {},
    '../../shared/i18n': { t: text => text, onLang() {}, getLang() {} },
    './markdown-fence': markdownFence,
    './markdown-inline': markdownInline,
    './markdown-list': markdownList,
  });
  return { renderMarkdown, writes };
}

const nodes = value => Array.isArray(value)
  ? Array.from(value.flat()).filter(node => node?.type)
  : nodes(value?.children);
const tags = value => nodes(value).map(node => node.type);
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (typeof node === 'string') return node;
  return node?.type === 'br' ? '\n' : text(node?.children ?? []);
}

test('ordered and unordered children keep their real levels and original start numbers', () => {
  const { renderMarkdown } = fixture();
  const tree = renderMarkdown([
    '开头正文', '', '3. 第一项', '   - 条件一', '     7) 深层步骤', '   - 条件二',
    '4. 第二项', '', '结尾正文',
  ].join('\n'));
  assert.deepEqual(tags(tree), ['p', 'ol', 'p']);
  const [, ordered, after] = tree;
  assert.equal(ordered.props.start, 3);
  const [first, second] = nodes(ordered);
  assert.deepEqual(tags(first), ['p', 'ul']);
  assert.equal(text(second), '第二项');
  const [child, sibling] = nodes(nodes(first)[1]);
  assert.deepEqual(tags(child), ['p', 'ol']);
  assert.equal(nodes(child)[1].props.start, 7);
  assert.equal(text(sibling), '条件二');
  assert.equal(text(after), '结尾正文');
});

test('continuations stay in their numbered item; plus bullets and dedented prose begin their own blocks', () => {
  const { renderMarkdown } = fixture();
  const tree = renderMarkdown([
    '10. 第一个动作', '    同一段后续', '', '    另起一段说明', '11. 下一项',
    '相邻但未缩进的正文', '+ 可见项目', '+ 另一个项目', '', '列表结束',
  ].join('\n'));
  assert.deepEqual(tags(tree), ['ol', 'p', 'ul', 'p']);
  const [ordered, adjacent, bullets] = tree;
  const [first, second] = nodes(ordered);
  assert.deepEqual(nodes(first).map(text), ['第一个动作\n同一段后续', '另起一段说明']);
  assert.equal(text(second), '下一项');
  assert.equal(text(adjacent), '相邻但未缩进的正文');
  assert.deepEqual(nodes(bullets).map(text), ['可见项目', '另一个项目']);
});

test('indented fenced code remains in its nested item and copies exact code after list indentation', async () => {
  const { renderMarkdown, writes } = fixture();
  const tree = renderMarkdown([
    '- 操作', '  - 运行', '    ' + fence + 'ts', '        const x = 1;  ',
    '    ', '    \tnext(x)', '    ' + fence, '    执行后检查',
    '- 下一步',
  ].join('\r\n'), { copyCodeBlocks: true });
  assert.deepEqual(tags(tree), ['ul']);
  const first = nodes(tree[0])[0];
  const nested = nodes(first)[1];
  const leaf = nodes(nested)[0];
  const block = nodes(leaf).find(node => typeof node.type === 'function');
  assert.ok(block);
  assert.equal(block.props.language, 'ts');
  assert.equal(block.props.source, '    const x = 1;  \r\n\r\n\tnext(x)\r\n');
  const rendered = block.type(block.props);
  const copyButton = nodes(nodes(rendered)[0]).find(node => node.type === 'button');
  await copyButton.props.onClick();
  assert.deepEqual(writes, [block.props.source]);
  assert.equal(text(nodes(leaf).at(-1)), '执行后检查\r');
});

test('an open streamed fence and its list item keep their keys while later text arrives', () => {
  const { renderMarkdown } = fixture();
  const partial = '1. 执行\n   ~~~sh\n   echo 1';
  const before = renderMarkdown(partial, { copyCodeBlocks: true });
  const after = renderMarkdown(partial + '\n   echo 2\n   ~~~\n2. 完成', { copyCodeBlocks: true });
  assert.deepEqual(tags(before), ['ol']);
  assert.deepEqual(tags(after), ['ol']);
  const beforeItem = nodes(before[0])[0];
  const [afterItem, done] = nodes(after[0]);
  assert.equal(before[0].props.key, after[0].props.key);
  assert.equal(beforeItem.props.key, afterItem.props.key);
  const source = item => nodes(item).find(node => typeof node.type === 'function').props.source;
  assert.equal(source(beforeItem), 'echo 1');
  assert.equal(source(afterItem), 'echo 1\necho 2\n');
  assert.equal(text(done), '完成');
});

test('deep indentation has bounded rendering depth and preserves the remaining content', () => {
  const { renderMarkdown } = fixture();
  const input = Array.from({ length: 400 }, (_, index) => '  '.repeat(index) + '- 项目' + index).join('\n');
  const tree = renderMarkdown(input);
  let depth = 0;
  let list = tree[0];
  while (list?.type === 'ul') {
    depth++;
    list = nodes(nodes(list)[0]).find(node => node.type === 'ul');
  }
  assert.ok(depth >= 3 && depth <= 32);
  assert.match(text(tree), /项目399/);
});

test('chat find indexes ordered-item continuations, nested plus bullets, and code text in reading order', () => {
  const finder = load('panel/chat/ChatFind.tsx', {
    react: {}, '../../core/i18n': {}, '../../ui/icons': {}, './imeKeys': {},
    './find-text-range': load('panel/chat/find-text-range.ts'),
    './display-mentions': {}, '../../ui/markdown-inline': markdownInline,
    '../../ui/markdown-fence': markdownFence, '../../ui/markdown-list': markdownList, '../../ui/styles/chat-find.css': {},
  }, 'exports.searchIndex = searchIndex; exports.findHits = findHits;');
  const content = [
    '1. 使用说明', '   接着输入', '   + **嵌套步骤**',
    '     ' + fence + 'text', '     字面 **代码标记**', '     ' + fence,
  ].join('\n');
  const index = finder.searchIndex([{ id: 'm1', role: 'assistant', content }]);
  assert.equal(index[0].text, '使用说明 接着输入 嵌套步骤 字面 **代码标记**');
  assert.equal(finder.findHits(index, '嵌套步骤 字面 **代码标记**')[0]?.id, 'm1');
});

test('a fence opening on the list marker preserves code literals in rendering and chat find', () => {
  const mentioned = load('panel/chat/display-mentions.ts', {
    '../../ui/markdown-fence': markdownFence, '../../ui/markdown-list': markdownList,
  });
  const finder = load('panel/chat/ChatFind.tsx', {
    react: {}, '../../core/i18n': {}, '../../ui/icons': {}, './imeKeys': {},
    './find-text-range': load('panel/chat/find-text-range.ts'), './display-mentions': mentioned,
    '../../ui/markdown-inline': markdownInline, '../../ui/markdown-fence': markdownFence,
    '../../ui/markdown-list': markdownList, '../../ui/styles/chat-find.css': {},
  }, 'exports.searchIndex = searchIndex; exports.findHits = findHits;');
  const literal = '#面板:「留在代码中」  **原样**  @"docs/a b.md"';
  const content = [
    '正文 #面板:「真徽章」', '', '- ' + fence + 'text', '  ' + literal,
    '  ' + fence, '', '后续 #面板:「另一个徽章」',
  ].join('\n');
  const shown = mentioned.stripDisplayedMentionTags(content, { panels: true, assignees: false });
  assert.ok(shown.includes(literal));
  assert.ok(!shown.includes('真徽章') && !shown.includes('另一个徽章'));

  const { renderMarkdown } = fixture();
  const [, list] = renderMarkdown(shown, { copyCodeBlocks: true });
  const block = nodes(nodes(list)[0])[0];
  assert.equal(block.props.source, literal + '\n');
  const index = finder.searchIndex([{ id: 'm2', role: 'user', mentions: ['real'], content }]);
  assert.equal(finder.findHits(index, literal)[0]?.id, 'm2');
  assert.ok(!index[0].text.includes(fence));
});
