'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function load(file, modules, globals = {}) {
  const exports = {};
  const source = ts.transpileModule(read(file), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText;
  vm.runInNewContext(source, {
    exports, require(name) {
      assert.ok(Object.hasOwn(modules, name), name);
      return modules[name];
    },
    ...globals,
  }, { filename: file });
  return exports;
}

const markdownFence = load('src/renderer/ui/markdown-fence.ts', {});
const markdownList = load('src/renderer/ui/markdown-list.ts', {});

function fixture(write = () => Promise.resolve(), fileOpen = { looksLikeFile: () => false }) {
  const writes = [];
  let hooks;
  let index;
  const createElement = (type, props, ...children) => ({ type, props, children });
  const render = {
    createElement,
    Fragment: 'fragment',
    useState(initial) {
      const slot = index++;
      if (!(slot in hooks)) hooks[slot] = initial;
      return [hooks[slot], value => { hooks[slot] = value; }];
    },
    useRef(initial) { return hooks[index++] ??= { current: initial }; },
    useEffect() {},
    useSyncExternalStore: (_, get) => get(),
  };
  const clipboard = load('src/renderer/ui/clipboard.ts', {}, {
    navigator: { clipboard: { writeText(text) { writes.push(text); return write(text); } } },
  });
  const { renderMarkdown } = load('src/renderer/ui/markdown.tsx', {
    react: render,
    './file-open': fileOpen,
    './artifact-menu': {},
    './clipboard': clipboard,
    './markdown-fence': markdownFence,
    './markdown-list': markdownList,
    './markdown-inline': load('src/renderer/ui/markdown-inline.ts', {}),
    './icons': { IconCopy: 'copy-icon', IconCheck: 'check-icon' },
    '../../shared/i18n': { t: text => text, getLang: () => 'zh', onLang: () => () => {} },
  });
  const markdown = (source, copyCodeBlocks = true) => renderMarkdown(source, { copyCodeBlocks });
  function mount(block) {
    const slots = [];
    return (current = block) => {
      hooks = slots;
      index = 0;
      const element = typeof current.type === 'function' ? current.type(current.props) : current;
      return { element, button: find(element, node => node.type === 'button') };
    };
  }
  return { writes, markdown, mount, renderMarkdown };
}

function find(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(child, predicate);
      if (match) return match;
    }
    return undefined;
  }
  return node && typeof node === 'object' ? (predicate(node) ? node : find(node.children, predicate)) : undefined;
}

function textContent(node) {
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'string') return node;
  return node?.children ? textContent(node.children) : '';
}

const fence = String.fromCharCode(96).repeat(3);

test('只复制所选代码块，保留原始缩进、空行、行尾空格和换行', async () => {
  const f = fixture();
  const first = '\tlet x = 1;  \r\n\r\n  next()\r\n';
  const second = '  echo second \n';
  const source = fence + 'ts snippet\r\n' + first + fence + '\r\n\n' + fence + 'sh\n' + second + fence;
  const blocks = f.markdown(source).map(block => f.mount(block)());
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].button?.props.type, 'button');
  assert.equal(blocks[0].button.props['aria-label'], '复制代码');
  assert.ok(find(blocks[0].element, node => node.props?.['data-language'] === 'ts'));
  await blocks[1].button.props.onClick();
  await blocks[0].button.props.onClick();
  assert.deepEqual(f.writes, [second, first]);
});

test('复制控件不给消息添加文本节点，使用鼠标复制也维持现有选区', () => {
  const f = fixture();
  const source = '前文\n' + fence + 'js\n  const text = "abc";\n' + fence + '\n后文';
  const plain = f.markdown(source, false);
  const withCopy = f.markdown(source).map(block => f.mount(block)().element);
  assert.equal(textContent(withCopy), textContent(plain));
  assert.equal(find(plain, node => node.type === 'button'), undefined);
  const button = find(withCopy, node => node.type === 'button');
  assert.ok(button);
  const toolbar = find(withCopy, node => node.props?.className === 'md-code-tools');
  let preserved = false;
  toolbar.props.onMouseDown({ button: 0, preventDefault() { preserved = true; } });
  assert.equal(preserved, true);
});

test('剪贴板拒写时保留重试，成功后给真实反馈', async () => {
  let attempts = 0;
  const f = fixture(() => ++attempts === 1 ? Promise.reject(Error('clipboard denied')) : Promise.resolve());
  const live = fence + 'plain\n  still typing';
  const code = f.mount(f.markdown(live)[0]);
  let { button } = code();
  assert.ok(button);
  await button.props.onClick();
  ({ button } = code());
  assert.equal(button.props['aria-label'], '复制失败，可重试');
  assert.ok(!button.props.disabled);
  await button.props.onClick();
  ({ button } = code());
  assert.equal(button.props['aria-label'], '已复制');
  assert.deepEqual(f.writes, ['  still typing', '  still typing']);
});

test('流式块内容变动时复制最新正文，旧回执不盖掉新结果', async () => {
  const pending = [];
  const f = fixture(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  const source = fence + 'js\n  one';
  const start = f.markdown(source)[0];
  const next = f.markdown(source + '\n\ttwo')[0];
  assert.equal(start.key ?? start.props.key, next.key ?? next.props.key);
  const code = f.mount(start);
  assert.ok(code().button);
  const old = code().button.props.onClick();
  const newer = code(next).button.props.onClick();
  pending[1].resolve();
  await newer;
  pending[0].reject(Error('old reply'));
  await old;
  assert.equal(code(next).button.props['aria-label'], '已复制');
  assert.deepEqual(f.writes, ['  one', '  one\n\ttwo']);
});

function shownMessageBody(source, mentionIds, assigneeList) {
  const file = 'src/renderer/panel/chat/Message.tsx';
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findBody(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'shownBody') return node.initializer;
    return ts.forEachChild(node, findBody);
  }
  const helper = 'src/renderer/panel/chat/display-mentions.ts';
  const helpers = load(helper, { '../../ui/markdown-fence': markdownFence, '../../ui/markdown-list': markdownList });
  const expression = findBody(ast).getText(ast);
  return vm.runInNewContext(expression, { shownBodyRaw: source, mentionIds, assigneeList, ...helpers });
}

test('含提及的聊天正文保留围栏、缩进、空行和形似提及的内联代码，代码按原文复制', async () => {
  const f = fixture();
  const tick = fence[0];
  const intro = '帮我看  这里\r\n\r\n';
  const inline = '内联 ' + tick + '@部门:「字面」' + tick
    + ' 和 ' + tick.repeat(2) + '示例 ' + tick + '#面板:「字面」' + tick.repeat(2);
  const code = '\tconst prompt = "@预设:「字面」";  \r\n\r\n  #面板:「字面」\r\n';
  const tail = '\r\n\r\n尾行  保留';
  const expected = intro + inline + '\r\n' + fence + 'ts\r\n' + code + fence + tail;
  const sanitized = shownMessageBody('#面板:「当前」 @预设:「助手」 ' + expected, ['panel'], ['preset:helper']);
  assert.equal(sanitized, expected);
  const blocks = f.markdown(sanitized).map(block => f.mount(block)());
  const codeBlock = blocks.find(block => block.button);
  assert.ok(codeBlock);
  await codeBlock.button.props.onClick();
  assert.deepEqual(f.writes, [code]);
});

test('只去掉已显示徽章的提及类别，保留临近有意空白和引号文件名', () => {
  const file = '@"folder/#面板:「文件名」 @预设:「字面」.txt"';
  const before = '甲  #面板:「已有」  乙\n' + file + '\n@部门:「仍是原文」';
  const after = '甲   乙\n' + file + '\n@部门:「仍是原文」';
  assert.equal(shownMessageBody(before, ['panel'], []), after);
  assert.equal(shownMessageBody(before, [], []), before);
});

test('四反引号围栏把内嵌围栏与形似结束的行都作为原代码复制', async () => {
  const f = fixture();
  const outer = fence + fence[0];
  const code = [
    fence + 'ts',
    '  const ref = "#面板:「这是示例」";  ',
    fence,
    outer + ' still in the example',
    '  example continues',
    '',
  ].join('\r\n');
  const source = '前文\r\n' + outer + 'markdown\r\n' + code + outer + '   \r\n后文';
  const shown = shownMessageBody('#面板:「真的路由」 ' + source, ['panel'], []);
  const blocks = f.markdown(shown).map(block => f.mount(block)());
  assert.equal(blocks.length, 3, '前文、一个完整围栏、后文');
  const body = blocks.filter(block => block.button);
  assert.equal(body.length, 1);
  assert.ok(find(body[0].element, node => node.props?.['data-language'] === 'markdown'));
  await body[0].button.props.onClick();
  assert.deepEqual(f.writes, [code]);
  assert.equal(textContent(blocks[2].element), '后文');
});

test('波浪围栏在普通段落后渲染，未闭合时复制实际收到的内容', async () => {
  const f = fixture();
  const open = '~~~~shell';
  const code = '  first  \n~~~\n' + fence + '\n\t@预设:「字面」  ';
  const source = '前文\n' + open + '\n' + code;
  const shown = shownMessageBody('@预设:「真的路由」 ' + source, [], ['preset:target']);
  const blocks = f.markdown(shown).map(block => f.mount(block)());
  assert.equal(blocks.length, 2);
  const body = blocks[1];
  assert.ok(body.button);
  assert.ok(find(body.element, node => node.props?.['data-language'] === 'shell'));
  await body.button.props.onClick();
  assert.deepEqual(f.writes, [code]);
});

test('正文中的括号链接保持完整地址与显示名，未写完时先显示原文', () => {
  const f = fixture();
  const source = '[说明](https://example.test/Guide_(v2_(beta)))，继续看下一条。';
  const row = f.markdown(source)[0];
  assert.equal(find(row, node => node.type === 'a')?.props.href, 'https://example.test/Guide_(v2_(beta))');
  assert.equal(textContent(row), '说明，继续看下一条。');
  const pending = '[说明](https://example.test/Guide_(v2)';
  assert.equal(find(f.markdown(pending), node => node.type === 'a'), undefined);
  assert.equal(textContent(f.markdown(pending)), pending);
  const titled = f.markdown('[正文](<https://example.test/release (2)> "更新说明")');
  const link = find(titled, node => node.type === 'a');
  assert.equal(link?.props.href, 'https://example.test/release (2)');
  assert.equal(link?.props.title, '更新说明');
});


test('聊天里的工作区文件链接在原会话打开，保留含空格和括号的路径及显示文字', () => {
  const fileOpen = load('src/renderer/ui/file-open.ts', {
    react: {}, '../core/api': {}, '../../shared/types': {}, '../core/useWorkspace': {},
    './active-panel': {}, '../panel/side-tabs': {}, './recent-files': {},
  });
  const calls = [];
  const f = fixture(undefined, { ...fileOpen, openPath: (...args) => calls.push(args) });
  for (const [url, target, line] of [
    ['<资料/周五 会议(2).md>', '资料/周五 会议(2).md'],
    ['src/My%20File.ts#L22-L27', 'src/My File.ts', 22],
    ['/D:/fixture/notes.md:17:4', 'D:/fixture/notes.md', 17],
    ['assets/%23cover.png', 'assets/#cover.png'],
  ]) {
    const row = f.renderMarkdown('[查看 **这一份**](' + url + ')', { filePanelId: 'chat-a' });
    const control = find(row, node => node.props?.className === 'md-file');
    assert.ok(control, url);
    assert.equal(textContent(control), '查看 这一份');
    control.props.onClick();
    assert.deepEqual(calls.at(-1).slice(0, 2), [target, 'chat-a']);
    assert.equal(calls.at(-1)[2], line);
  }
  for (const url of ['https://example.test/note.md', '//other.example/note.md', 'https%3A%2F%2Fexample.test/note.md', '#part', 'page.md?view=1']) {
    const row = f.renderMarkdown('[查看](' + url + ')', { filePanelId: 'chat-a' });
    assert.equal(find(row, node => node.type === 'a')?.props.href, url);
  }
  for (const [label, target, line] of [
    ['src/App.ts:42', 'src/App.ts', 42],
    ['D:/Project Files/周报 (2).md', 'D:/Project Files/周报 (2).md'],
    ['"资料/周报 (2).md"', '资料/周报 (2).md'],
    ['assets/100%20.png', 'assets/100%20.png'],
  ]) {
    const control = find(f.renderMarkdown('\x60' + label + '\x60', { filePanelId: 'chat-a' }), node => node.type === 'button');
    assert.ok(control, label);
    assert.equal(textContent(control), label);
    control.props.onClick();
    assert.deepEqual(calls.at(-1).slice(0, 2), [target, 'chat-a']);
    assert.equal(calls.at(-1)[2], line);
  }
  for (const code of ['node src/App.ts', 'https://example.test/file.md', 'logs/.../test.md']) {
    assert.equal(find(f.renderMarkdown('\x60' + code + '\x60', { filePanelId: 'chat-a' }), node => node.type === 'button'), undefined, code);
  }
  const source = '[查看](src/note.md)';
  assert.equal(find(f.renderMarkdown(source), node => node.type === 'a')?.props.href, 'src/note.md');
  assert.equal(find(f.renderMarkdown(source, { filePanelId: 'chat-a', links: false }), node => node.type === 'button'), undefined);
});

test('多个反引号可以包住行内反引号示例，示例里的链接只是代码', () => {
  const f = fixture();
  const content = '请看 `` `a` 和 [b](url) ``。';
  const row = f.markdown(content)[0];
  assert.equal(textContent(find(row, node => node.type === 'code')), '`a` 和 [b](url)');
  assert.equal(find(row, node => node.type === 'a'), undefined);
  assert.equal(textContent(row), '请看 `a` 和 [b](url)。');
});

test('加粗文字和链接名里的行内代码只显示内容，链接里没有第二个点击目标', () => {
  const f = fixture();
  const row = f.markdown('**运行 `run.ts`**，然后[打开 `file.md`](https://example.test/file)。')[0];
  const strong = find(row, node => node.type === 'strong');
  const anchor = find(row, node => node.type === 'a');
  assert.equal(textContent(strong), '运行 run.ts');
  assert.equal(textContent(find(strong, node => node.type === 'code')), 'run.ts');
  assert.equal(textContent(anchor), '打开 file.md');
  assert.equal(textContent(find(anchor, node => node.type === 'code')), 'file.md');
  assert.equal(find(anchor, node => node.type === 'button'), undefined);
});
