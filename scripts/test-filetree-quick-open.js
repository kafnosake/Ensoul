'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function compile(file) {
  const filename = path.resolve(__dirname, '../src/renderer', file);
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    fileName: filename,
  }).outputText;
  return globals => {
    const exports = {};
    vm.runInNewContext(code, { exports, ...globals }, { filename });
    return exports;
  };
}
const loadTree = compile('panel/FileTree.tsx');
const fsList = compile('core/fs-list.ts')();
const compileRecentFiles = compile('ui/recent-files.ts');
const loadRecentFiles = () => compileRecentFiles({ require: name => {
  assert.equal(name, '../core/fs-list');
  return fsList;
} });
const imeKeys = compile('panel/chat/imeKeys.ts')();
const flush = () => new Promise(setImmediate);

const entry = (path, dir = false) => ({ path, name: path.split('/').at(-1), dir, size: dir ? 0 : 24 });
const workspaces = {
  A: { '.': [entry('docs', true), entry('config', true), entry('examples', true), entry('other.md')],
    docs: [entry('docs/readme.md'), entry('docs/Ｒｅｎｄｅｒ.md')], examples: [entry('examples/readme.md')], config: [] },
  B: { '.': [entry('readme.md')] },
};

function fixture({ quickOpen = true, open = async () => true, list, recent = {} } = {}) {
  const slots = [];
  let index;
  let changed;
  let effects;
  let tree;
  let activeWorkspace = 'A';
  const roots = { A: 'D:/项目', B: 'D:/另一个项目' };
  const source = { id: 'chat-id', privacy: false };
  const workspaceState = () => ({ workspace: roots[activeWorkspace], panels: { [source.id]: { ...source } } });
  let workspace = workspaceState();
  const recentFiles = loadRecentFiles();
  for (const [key, paths] of Object.entries(recent)) {
    for (const path of paths) recentFiles.recordRecentFile(roots[key], roots[key] + '/' + path);
  }
  const timers = new Map();
  let timerId = 0;
  const opens = [];
  const listings = [];
  const focused = [];
  let completed = 0;
  const effect = (run, deps) => {
    const i = index++;
    const prev = slots[i];
    if (prev && deps && deps.length === prev.deps?.length && deps.every((d, j) => Object.is(d, prev.deps[j]))) return;
    effects.push(() => {
      prev?.cleanup?.();
      slots[i] = { deps, cleanup: run() };
    });
  };
  const react = {
    Fragment: Symbol(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const i = index++;
      slots[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, update => {
        const prior = slots[i].value;
        const value = typeof update === 'function' ? update(prior) : update;
        if (!Object.is(prior, value)) changed = true;
        slots[i].value = value;
      }];
    },
    useEffect: effect, useLayoutEffect: effect,
    useRef: current => slots[index++] ??= { current },
    useId: () => 'quick-files',
    useMemo: fn => fn(),
  };
  const t = (message, values = {}) => message.replace(/\{(\w+)\}/g, (full, key) => values[key] ?? full);
  const modules = {
    react,
    '../core/api': { api: { fs: {
      root: async () => workspace.workspace,
      list: async (directory, from) => {
        listings.push([activeWorkspace, directory, from]);
        return list ? list(directory, activeWorkspace) : workspaces[activeWorkspace][directory] ?? [];
      },
    } } },
    '../core/fs-list': fsList,
    '../ui/recent-files': recentFiles,
    '../core/useWorkspace': { useWorkspace: () => workspace, workspaceNow: () => workspace },
    '../core/i18n': { t },
    '../ui/file-open': { openListedPath(path, from, isCurrent, onUnavailable) {
      opens.push({ path, from, isCurrent });
      return open(path, isCurrent, onUnavailable);
    } },
    './chat/imeKeys': imeKeys,
  };
  const { FileTree } = loadTree({
    Error,
    require: name => modules[name] ?? {},
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  });
  const collect = (node, out) => {
    if (Array.isArray(node)) node.forEach(child => collect(child, out));
    else if (node?.props) {
      if (typeof node.type === 'function') {
        collect(node.type(node.props), out);
        return;
      }
      if (node.props.ref && typeof node.props.ref === 'object') {
        node.props.ref.current = {
          focus(options) { focused.push([node.type, options?.preventScroll]); },
          scrollIntoView() {},
        };
      }
      out.push(node);
      collect(node.props.children, out);
    }
  };
  function render() {
    let iterations = 0;
    do {
      assert.ok(iterations++ < 20, 'fixture settles');
      index = 0;
      changed = false;
      effects = [];
      tree = [];
      collect(FileTree({ quickOpen, from: 'chat-id', onOpened: () => { completed++; } }), tree);
      for (const run of effects) run();
    } while (changed);
  }
  const input = () => tree.find(node => node.type === 'input');
  const key = (name, overrides = {}) => {
    const event = { key: name, nativeEvent: {},
      preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...overrides };
    input().props.onKeyDown(event);
    render();
    return event;
  };
  const change = (value, commit = true) => {
    const target = { value };
    input().props.onChange({ target, currentTarget: target });
    if (commit) render();
  };
  async function settle() { await flush(); render(); }
  async function search(text) {
    change(text);
    for (const timer of [...timers.values()]) timer();
    timers.clear();
    await settle();
  }
  render();
  return {
    input, key, change, search, settle, opens, listings, focused,
    refreshButton: () => tree.find(node => node.props.className === 'ft-refresh'),
    openCount: () => completed,
    rows: () => tree.filter(node => node.props.role === 'option'),
    ordinaryRows: () => tree.filter(node => node.props.className?.split(' ').includes('ft-row')),
    feedback: () => tree.find(node => node.props.role === 'alert')?.props.children.join(' '),
    switchWorkspace(key, commit = true) {
      activeWorkspace = key;
      workspace = workspaceState();
      if (commit) render();
    },
    privacy(enabled, commit = true) {
      source.privacy = enabled;
      workspace = workspaceState();
      if (commit) render();
    },
    dispose() {
      for (const slot of slots) slot?.cleanup?.();
    },
  };
}

test('空关键词优先选最近成功打开的文件，直接 Enter，无需扫描项目', async () => {
  const f = fixture({ recent: { A: ['docs/readme.md', 'other.md', 'docs/readme.md'], B: ['readme.md'] } });
  assert.deepEqual(f.listings, []);
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/readme.md', 'other.md']);
  assert.equal(f.rows()[0].props['aria-selected'], true);
  f.key('Enter');
  await f.settle();
  assert.deepEqual(f.opens.map(x => x.path), ['docs/readme.md']);
  assert.equal(f.openCount(), 1);
  assert.deepEqual(f.listings, []);

  await f.search('render');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/Ｒｅｎｄｅｒ.md']);
  f.change('');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/readme.md', 'other.md']);
  f.switchWorkspace('B');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['readme.md']);
  f.switchWorkspace('A');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/readme.md', 'other.md']);
});

test('已删近期项在确定无法解析时移除，普通的打开失败仍可重试', async () => {
  let retry = true;
  const f = fixture({
    recent: { A: ['docs/readme.md', 'deleted.md'] },
    open: async (path, isCurrent, onUnavailable) => {
      if (path === 'deleted.md') {
        assert.equal(isCurrent(), true);
        onUnavailable();
        return false;
      }
      if (retry) { retry = false; return false; }
      return true;
    },
  });
  f.key('Enter');
  await f.settle();
  assert.match(f.feedback(), /deleted\.md/);
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/readme.md']);
  assert.equal(f.rows()[0].props['aria-selected'], true);
  f.key('Enter');
  await f.settle();
  assert.match(f.feedback(), /docs\/readme\.md/);
  assert.equal(f.rows().length, 1);
  f.key('Enter');
  await f.settle();
  assert.equal(f.openCount(), 1);
});

test('来源切到不留痕或工作区换掉，当拍旧近期行已经不能点', async () => {
  const f = fixture({ recent: { A: ['docs/readme.md'], B: ['readme.md'] } });
  const oldPick = f.rows()[0].props.onClick;
  f.privacy(true, false);
  oldPick();
  f.key('Enter');
  assert.equal(f.opens.length, 0);
  assert.equal(f.rows().length, 0);
  await f.search('render');
  assert.equal(f.rows().length, 1, 'private panels can still search entirely within the workspace');
  f.change('');
  f.privacy(false);
  const oldWorkspacePick = f.rows()[0].props.onClick;
  f.switchWorkspace('B', false);
  oldWorkspacePick();
  f.key('Enter');
  assert.equal(f.opens.length, 0);
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['readme.md']);
});

test('近期打开等待期间转入不留痕，晚回执不会关闭面板或阻住下一次选择', async () => {
  let release;
  const f = fixture({
    recent: { A: ['other.md'] },
    open: () => new Promise(resolve => { release = resolve; }),
  });
  f.key('Enter');
  assert.equal(f.opens.length, 1);
  f.privacy(true);
  assert.equal(f.opens[0].isCurrent(), false);
  release(true);
  await f.settle();
  assert.equal(f.openCount(), 0);
  assert.equal(f.rows().length, 0);
  f.privacy(false);
  f.key('Enter');
  assert.equal(f.opens.length, 2);
  release(true);
  await f.settle();
  assert.equal(f.openCount(), 1);
});

test('近期历史只存当前工作区的已解析文件路径，单窗内去重且读取不写盘', () => {
  const recent = loadRecentFiles();
  const workspace = 'C:\\Projects\\Alpha';
  recent.recordRecentFile(workspace, 'c:/Projects/Alpha/readme.md');
  recent.recordRecentFile(workspace, 'C:\\Projects\\Alpha\\src\\index.ts');
  recent.recordRecentFile(workspace, 'c:/Projects/Alpha/README.md');
  recent.recordRecentFile(workspace, 'c:/Projects/Alphabeta/outside.md');
  recent.recordRecentFile(workspace, 'c:/Projects/Alpha/../../private.md');
  recent.recordRecentFile(workspace, 'relative.md');
  assert.deepEqual(Array.from(recent.recentFiles(workspace), entry => entry.path), ['README.md', 'src/index.ts']);
  assert.equal(recent.recentFiles('C:\\Projects\\Beta').length, 0);
  assert.equal(loadRecentFiles().recentFiles(workspace).length, 0);
  const old = recent.recentFiles(workspace)[0];
  recent.recordRecentFile(workspace, 'c:/Projects/Alpha/README.md');
  recent.forgetRecentFile(workspace, old);
  assert.equal(recent.recentFiles(workspace).length, 2);
  for (let i = 0; i < 30; i++) recent.recordRecentFile(workspace, 'c:/Projects/Alpha/readme-' + i + '.md');
  assert.ok(recent.recentFiles(workspace).length < 30);
  assert.equal(recent.recentFiles(workspace)[0].path, 'readme-29.md');
});

test('Web 近期只用已有项目列表核验目标的父目录，不读取正文或借用面板权限', async () => {
  const recent = loadRecentFiles();
  const listingCalls = [];
  const resolve = (value, result) => recent.resolveWebRecentFile('D:\\project', value, async (...args) => {
    listingCalls.push(args);
    if (result instanceof Error) throw result;
    return result;
  });
  let answer = await resolve('notes\\README.md', [entry('notes/readme.md')]);
  assert.equal(answer.path, 'D:/project/notes/readme.md');
  assert.equal(answer.exists, true);
  assert.deepEqual(listingCalls, [['D:/project/notes']]);

  answer = await resolve('D:/project/notes/deleted.md', []);
  assert.equal(answer.exists, false);
  answer = await resolve('missing/deleted.md', [{ name: '打不开：ENOENT: no such file or directory', path: '', dir: false }]);
  assert.equal(answer.exists, false);
  answer = await resolve('offline/file.md', new Error('timed out'));
  assert.equal(answer, undefined);
  answer = await resolve('notes/file.md', [{ name: '打不开：暂时没有访问权限', path: '', dir: false }]);
  assert.equal(answer, undefined);

  for (const path of ['D:/project-private/a.md', '../secret.md', '.ensoul/state/internal.json', '//host/another/a.md']) {
    assert.equal(await resolve(path, [entry(path)]), undefined);
  }
  assert.equal(listingCalls.length, 5);
});

test('快速打开立即聚焦，搜索中保留同名文件路径并用键盘打开当前选择', async () => {
  const f = fixture();
  assert.deepEqual(f.focused, [['input', true]]);
  assert.equal(f.input().props.role, 'combobox');
  assert.deepEqual(f.listings, [], 'empty quick picker does not browse directories');
  await f.search('readme');
  const rows = f.rows();
  assert.deepEqual(rows.map(row => row.props['data-path']), ['docs/readme.md', 'examples/readme.md']);
  assert.deepEqual(rows.map(row => row.props['aria-label']), ['docs/readme.md', 'examples/readme.md']);
  const active = () => f.rows().find(row => row.props['aria-selected'])?.props['data-path'];
  assert.equal(active(), 'docs/readme.md');
  assert.equal(f.key('ArrowDown').prevented, true);
  assert.equal(active(), 'examples/readme.md');
  f.key('ArrowUp');
  assert.equal(active(), 'docs/readme.md');
  f.key('ArrowDown');
  f.key('Enter');
  await f.settle();
  assert.deepEqual(f.opens.map(({ path, from }) => [path, from]), [['examples/readme.md', 'chat-id']]);
  assert.equal(f.openCount(), 1);
});

test('快速打开可组合目录和文件名关键词，顺序不限，完整文件名排在前面', async () => {
  const entries = {
    '.': [entry('文档', true), entry('预算 文档.md'), entry('预算.md')],
    文档: [entry('文档/预算.md'), entry('文档/摘要.md')],
  };
  const f = fixture({ list: dir => entries[dir] ?? [] });
  await f.search('文档　预算');
  assert.deepEqual(f.rows().map(row => row.props['data-path']).sort(), ['文档/预算.md', '预算 文档.md'].sort());
  await f.search('预算 文档');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['预算 文档.md', '文档/预算.md']);
  f.key('Enter');
  await f.settle();
  assert.deepEqual(f.opens.map(item => item.path), ['预算 文档.md']);
  const ordinary = fixture({ quickOpen: false, list: dir => entries[dir] ?? [] });
  await ordinary.search('文档 预算');
  assert.equal(ordinary.ordinaryRows().length, 0);
});

test('含空格的目录路径仍按整段查找', async () => {
  const entries = {
    '.': [entry('my notes', true), entry('my archive notes', true)],
    'my notes': [entry('my notes/file.md')],
    'my archive notes': [entry('my archive notes/file.md')],
  };
  const f = fixture({ list: dir => entries[dir] ?? [] });
  await f.search('"D:/项目/my notes/file.md"');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['my notes/file.md']);
});

test('完整文件名优先于短路径的备份文件，回车打开准确结果', async () => {
  const exact = 'src/renderer/chat/Composer.tsx';
  const catalog = {
    '.': [entry('composer.tsx.bak'), entry('xcomposer.tsx'), entry('src', true)],
    src: [entry('src/renderer', true)],
    'src/renderer': [entry('src/renderer/chat', true)],
    'src/renderer/chat': [entry(exact)],
  };
  const f = fixture({ list: async dir => catalog[dir] ?? [] });
  await f.search('composer.tsx');
  const before = f.rows();
  f.key('Enter');
  await f.settle();
  assert.deepEqual(f.opens.map(opened => opened.path), [exact]);
  assert.equal(f.openCount(), 1);
  assert.deepEqual(before.map(row => row.props['data-path']), [exact, 'composer.tsx.bak', 'xcomposer.tsx']);
  assert.equal(before[0].props['aria-selected'], true);
});

test('快速搜索目录只拿它导航扫描，Enter 不会把目录打开', async () => {
  const f = fixture();
  await f.search('config');
  assert.equal(f.rows().length, 0);
  assert.ok(f.listings.some(([, directory]) => directory === 'config'));
  f.key('Enter');
  assert.deepEqual(f.opens, []);
  assert.equal(f.openCount(), 0);
});

test('失败反馈保留选择器；重试必须收到成功才关闭', async () => {
  let writes = 0;
  const f = fixture({ open: async () => {
    if (++writes === 1) return false;
    if (writes === 2) throw new Error('read-only fixture');
    return true;
  } });
  await f.search('readme');
  f.key('Enter');
  await f.settle();
  assert.match(f.feedback(), /docs\/readme\.md/);
  assert.equal(f.openCount(), 0);
  f.key('Enter');
  await f.settle();
  assert.match(f.feedback(), /read-only fixture/);
  assert.equal(f.openCount(), 0);
  f.key('Enter');
  await f.settle();
  assert.equal(f.openCount(), 1);
});

test('同拍新关键词和旧工作区拦住旧行，迟到的打开回执不会关闭选择器', async () => {
  let release;
  const f = fixture({ open: () => new Promise(resolve => { release = resolve; }) });
  await f.search('readme');
  f.change('other', false);
  f.key('Enter');
  assert.equal(f.opens.length, 0);
  await f.search('readme');
  f.key('Enter');
  assert.equal(f.opens.length, 1);
  f.switchWorkspace('B', false);
  assert.equal(f.opens[0].isCurrent(), false);
  release(true);
  await f.settle();
  assert.equal(f.openCount(), 0);
  assert.equal(f.rows().length, 0);
  assert.equal(f.input().props.value, '');
});

test('中文候选确认先归输入法，普通 Escape 可交还外层关闭', async () => {
  const f = fixture();
  await f.search('readme');
  f.input().props.onCompositionStart();
  assert.equal(f.key('Enter').stopped, true);
  assert.equal(f.opens.length, 0);
  f.input().props.onCompositionEnd({ currentTarget: { value: 'readme' } });
  assert.equal(f.key('Enter').stopped, true);
  assert.equal(f.opens.length, 0);
  const esc = f.key('Escape');
  assert.equal(esc.prevented, undefined);
  assert.equal(esc.stopped, undefined);
  assert.equal(f.input().props.value, 'readme');
});

test('普通文件树仍显示目录且不会主动抢输入焦点', async () => {
  const f = fixture({ quickOpen: false });
  await f.settle();
  assert.deepEqual(f.focused, []);
  assert.ok(f.ordinaryRows().some(row => row.props['data-path'] === 'docs'));
  await f.search('docs');
  assert.ok(f.ordinaryRows().some(row => row.props['data-path'] === 'docs'));
});

test('Windows 相对路径和 NFKC 参与匹配，打开仍传原始路径', async () => {
  const f = fixture();
  await f.search('docs\\README');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/readme.md']);
  await f.search('docs\\RENDER');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/Ｒｅｎｄｅｒ.md']);
  f.key('Enter');
  await f.settle();
  assert.equal(f.opens[0].path, 'docs/Ｒｅｎｄｅｒ.md');
  assert.equal(f.openCount(), 1);
});

test('资源管理器复制的带引号路径只剥当前工作区的完整前缀', async () => {
  const f = fixture();
  await f.search('"D:\\项目\\docs\\readme.md"');
  assert.deepEqual(f.rows().map(row => row.props['data-path']), ['docs/readme.md']);
  await f.search('"D:\\项目-副本\\docs\\readme.md"');
  assert.equal(f.rows().length, 0);
  await f.search('"D:\\另外一个项目\\docs\\readme.md"');
  assert.equal(f.rows().length, 0);
  f.key('Enter');
  assert.deepEqual(f.opens, []);
});

test('关闭选择器后即使旧打开回执到达，也不会重新通知成功', async () => {
  let release;
  const f = fixture({ open: () => new Promise(resolve => { release = resolve; }) });
  await f.search('readme');
  f.key('Enter');
  assert.equal(f.opens[0].isCurrent(), true);
  f.dispose();
  assert.equal(f.opens[0].isCurrent(), false);
  release(true);
  await flush();
  assert.equal(f.openCount(), 0);
});

test('普通文件树刷新可见目录但保留原列表到新回执，重复点击只读一次', async () => {
  let catalog = { '.': [entry('docs', true), entry('hidden', true)], docs: [entry('docs/old.md')] };
  let release;
  let hold = false;
  const f = fixture({ quickOpen: false, list: async dir => {
    if (dir === '.' && hold) await new Promise(resolve => { release = resolve; });
    return catalog[dir] ?? [];
  } });
  await f.settle();
  const paths = () => f.ordinaryRows().map(row => row.props['data-path']);
  f.ordinaryRows().find(row => row.props['data-path'] === 'docs').props.onClick();
  await f.settle();
  assert.deepEqual(paths(), ['docs', 'docs/old.md', 'hidden']);
  catalog = { '.': [entry('docs', true), entry('new.md')], docs: [entry('docs/new.md')] };
  hold = true;
  const button = f.refreshButton();
  assert.ok(button, '普通文件树提供刷新入口');
  button.props.onClick();
  button.props.onClick();
  await f.settle();
  assert.deepEqual(paths(), ['docs', 'docs/old.md', 'hidden']);
  hold = false;
  release();
  await f.settle();
  assert.deepEqual(paths(), ['docs', 'docs/new.md', 'new.md']);
  assert.deepEqual(f.listings.map(item => item[1]), ['.', 'docs', '.', 'docs']);
});

test('普通文件过滤框的 Enter/Escape 留给中文选词，同拍确认不会误打开文件', async () => {
  const f = fixture({ quickOpen: false });
  await f.settle();
  await f.search('readme');
  f.key('Enter', { nativeEvent: { isComposing: true } });
  assert.equal(f.opens.length, 0);
  f.key('Escape', { keyCode: 229 });
  assert.equal(f.input().props.value, 'readme');
  f.input().props.onCompositionStart();
  f.input().props.onCompositionEnd({ currentTarget: { value: 'readme' } });
  f.key('Enter');
  assert.equal(f.opens.length, 0);
  f.key('Enter');
  assert.equal(f.opens.length, 1);
});

test('普通文件树提示打不开，并可点击同一文件重试', async () => {
  let success = false;
  const f = fixture({ quickOpen: false, open: async () => success });
  await f.settle();
  const pick = () => f.ordinaryRows().find(row => row.props['data-path'] === 'other.md').props.onClick();
  pick();
  await f.settle();
  assert.match(f.feedback() ?? '', /无法打开文件：other\.md/);
  success = true;
  pick();
  await f.settle();
  assert.equal(f.feedback(), undefined);
  assert.equal(f.opens.length, 2);
});
