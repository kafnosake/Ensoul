'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const options = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.React,
  esModuleInterop: true,
};
function load(file, imports, globals, extras = '') {
  const code = ts.transpileModule(read(file) + '\n' + extras, { compilerOptions: options }).outputText;
  const exports = {};
  vm.runInNewContext(code, { ...globals, exports, require: id => imports[id] ?? {} }, { filename: file });
  return exports;
}

function functionAt(file, name, scope) {
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node) {
    return ts.isVariableDeclaration(node) && node.name.getText(ast) === name ? node.initializer : ts.forEachChild(node, visit);
  }
  const decl = visit(ast);
  assert.ok(decl, name);
  const code = ts.transpileModule('(' + decl.getText(ast) + ');', { compilerOptions: options }).outputText;
  return vm.runInNewContext(code, scope, { filename: file });
}

function fixture({ floating = false, split = true } = {}) {
  const createElement = (type, props, ...children) => ({ type, props: { ...props, children } });
  const uiReact = {
    createElement, Fragment: 'fragment',
    useEffect() {}, useLayoutEffect() {}, useRef: current => ({ current }), useState: value => [value, () => {}],
  };
  const panel = id => ({ id, kind: 'chat', title: id.toUpperCase(), look: {}, createdAt: 100 });
  const panels = Object.fromEntries(['a', 'b', 'c', 'nested', 'orb'].map(id => [id, panel(id)]));
  const group = (id, ids, active) => ({ type: 'tabs', id, panels: ids, active });
  const layout = split ? { type: 'split', children: [group('left', ['a', 'c'], 'a'), group('right', ['b'], 'b')] }
    : group('left', ['a', 'b', 'c'], 'a');
  const ws = {
    panels, workspace: 'D:/one',
    layout: floating ? group('main', [], '') : layout,
    floating: floating ? [{ id: 'float-a', root: layout }] : [],
  };
  panels.orb.float = { host: floating ? 'float-a' : 'main', anchor: 'left' };
  const hostKey = floating ? 'float-a' : 'main';
  let latest = ws;
  let closeShortcut;
  const closed = [];
  const activated = [];
  const dockGroups = [];
  const window = new EventTarget();
  window.getComputedStyle = element => ({ visibility: element.visibility ?? 'visible' });

  const document = {
    querySelectorAll: selector => body.descendants().filter(el => el.matches(selector)),
  };
  function element({ tag = 'div', className = '', dataset = {}, attributes = {}, parent = null } = {}) {
    const el = {
      tag, className, dataset, attributes, parentElement: parent, children: [], isConnected: true,
      matches(selector) {
        return selector.split(',').map(s => s.trim()).some(part => {
          const tagName = /^[a-z]+/.exec(part)?.[0];
          if (tagName && tagName !== this.tag) return false;
          for (const [, name] of part.matchAll(/\.([\w-]+)/g)) {
            if (!this.className.split(' ').includes(name)) return false;
          }
          for (const [, attr, value] of part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
            const key = attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            const present = attr.startsWith('data-') ? this.dataset[key] : this.attributes[attr];
            if (present === undefined || (value !== undefined && present !== value)) return false;
          }
          return true;
        });
      },
      closest(selector) {
        for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
        return null;
      },
      descendants() { return this.children.flatMap(node => [node, ...node.descendants()]); },
      getClientRects() { return this.isConnected ? [{}] : []; },
      querySelector(selector) { return this.descendants().find(el => el.matches(selector)) ?? null; },
      focus() { document.activeElement = this; },
    };
    parent?.children.push(el);
    return el;
  }
  const html = element({ tag: 'html' });
  const body = element({ tag: 'body', parent: html });
  document.body = body;
  document.documentElement = html;
  document.activeElement = body;

  const api = {
    mode: floating ? 'floating' : 'main',
    windowId: floating ? 'float-a' : undefined,
    workspace: { get() {}, onState() {} },
    chat: { onMessage() {} },
    ui: { onClosePanel(fn) { closeShortcut = fn; return () => { closeShortcut = undefined; }; } },
    panel: {
      activate(id) {
        activated.push(id);
        const target = dockGroups.find(item => item.tab.panels.includes(id));
        if (!target) return Promise.resolve(false);
        target.tab.active = id;
        for (const [pid, el] of target.tabs) el.className = pid === id ? 'tab is-on' : 'tab';
        return Promise.resolve(true);
      },
    },
  };
  window.document = document;
  const globals = { document, window };
  const active = load('src/renderer/ui/active-panel.ts', {
    react: { useRef: value => ({ current: value }), useEffect: fn => fn() },
    '../../shared/types': { isTabGroup: node => node.type === 'tabs' },
    '../core/api': { api },
    '../core/useWorkspace': { workspaceNow: () => latest },
    './panel-close-notice': { closePanel: async id => { closed.push(id); return { ok: true }; } },
    './shortcut-layers': load('src/renderer/ui/shortcut-layers.ts', {}, globals),
  }, globals);

  const { ZoomShell } = load('src/renderer/panel/PanelSurface.tsx', {
    react: uiReact,
    '../../shared/panel-zoom': { clampZoom: value => value },
    '../core/api': { api },
    './SideDock': { sideDockAllowed: () => false },
    '../ui/active-panel': active,
  }, globals, 'exports.ZoomShell = ZoomShell;');
  const { TabsView } = load('src/renderer/dock/DockTree.tsx', {
    react: uiReact,
    '../core/api': { api },
    '../core/i18n': { t: value => value },
    '../ui/status': { statusClass() {}, statusColor() {}, statusLabel() {} },
    '../ui/context-menu-position': { useContextMenuPosition() {} },
    '../ui/panel-close-notice': { useCanReopenRecentPanel: () => false },
    '../ui/active-panel': active,
  }, globals, 'exports.TabsView = TabsView;');
  function within(node, predicate) {
    if (Array.isArray(node)) return node.map(child => within(child, predicate)).find(Boolean);
    return node?.props ? (predicate(node) ? node : within(node.props.children, predicate)) : null;
  }
  const stripGestures = [];
  let header;
  const groups = split ? layout.children : [layout];
  for (const tab of groups) {
    const wrap = element({ className: 'tabs-group', dataset: { tabId: tab.id }, parent: body });
    const bar = element({ className: 'tabs', parent: wrap });
    const view = TabsView({ node: tab, ws, host: floating ? { kind: 'floating', windowId: hostKey } : { kind: 'main' }, drag: null,
      onStripPointerDown: () => stripGestures.push('down'), onStripDoubleClick: () => stripGestures.push('double'),
    });
    header = within(view, node => node.props.className === 'tabstrip').props;
    const tabs = new Map();
    const buttons = new Map();
    for (const id of tab.panels) {
      const vnode = within(view, n => n.props['data-panel-id'] === id);
      const el = element({ className: vnode.props.className, dataset: { panelId: id }, parent: bar });
      tabs.set(id, el);
      buttons.set(id, {
        node: element({ tag: 'button', className: 'tab-select', parent: el }),
        props: within(vnode, n => n.props.className === 'tab-select').props,
      });
    }
    dockGroups.push({ tab, wrap, tabs, buttons });
  }

  function surface(id, from = hostKey, parent = body) {
    const view = ZoomShell({ panel: panels[id], hostKey: from });
    const box = element({
      className: view.props.className, parent,
      dataset: { ...('data-panel-id' in view.props ? { panelId: view.props['data-panel-id'] } : {}),
        ...('data-panel-host' in view.props ? { panelHost: view.props['data-panel-host'] } : {}) },
    });
    const visible = element({ className: 'panel-surface', dataset: { panelId: id }, parent: box });
    const editor = element({ tag: 'textarea', parent: visible });
    return {
      editor, box,
      focus() { editor.focus(); view.props.onFocusCapture?.({ target: editor, currentTarget: box }); },
      hover() { view.props.onMouseEnter?.({ target: editor, currentTarget: box }); },
      point(target = visible) { view.props.onPointerDownCapture?.({ button: 0, target, currentTarget: box }); },
    };
  }

  function clickTab(id) {
    const gesture = { source: { kind: 'panel', panelId: id }, moved: false, pointerId: 1, start: { x: 0, y: 0 } };
    const up = functionAt('src/renderer/dock/useDockDrag.ts', 'onUp', {
      api, activateDockTab: active.activateDockTab, DRAG_THRESHOLD: 6,
      pending: { current: gesture }, clear() {},
    });
    up({ pointerId: 1, clientX: 0, clientY: 0 });
  }
  function tab(id) {
    return dockGroups.map(item => item.buttons.get(id)).find(Boolean);
  }

  active.useCloseActivePanel(ws);
  return {
    active, activated, closed, close: () => closeShortcut(), document, body, ws,
    surface, clickTab, tab, header, stripGestures,
    receive: next => { latest = next; },
    modal: () => element({ attributes: { role: 'dialog', 'aria-modal': 'true' }, parent: body }),
    menu: () => element({ className: 'art-menu', parent: body }),
    dispatch(type, target) {
      const event = new Event(type);
      Object.defineProperty(event, 'target', { value: target });
      window.dispatchEvent(event);
    },
  };
}

test('在 A 编辑时鼠标途经 B，关闭键仍归焦点 A', () => {
  const f = fixture();
  const a = f.surface('a');
  const b = f.surface('b');
  f.active.markActivePanel('a');
  a.focus();
  b.hover();
  assert.equal(f.active.activePanelId(), 'a');
  f.close();
  assert.deepEqual(f.closed, ['a']);
});

test('真实指针松手选 B，键盘激活 C；箭头只移焦时关闭当前已选标签', async () => {
  const f = fixture({ split: false });
  f.active.markActivePanel('a');
  f.surface('a').focus();
  f.clickTab('b');
  await Promise.resolve();
  assert.deepEqual(f.activated, ['b']);
  assert.ok(f.document.activeElement === f.tab('b').node, 'B 的标题按钮实际获得焦点');
  assert.equal(f.active.activePanelId(), 'b');

  f.tab('c').node.focus();
  f.close();
  assert.deepEqual(f.closed, ['b'], '不把仅移动到 C 的键盘焦点当成激活');
  f.tab('c').props.onClick({ detail: 0, currentTarget: f.tab('c').node });
  await Promise.resolve();
  assert.deepEqual(f.activated, ['b', 'c']);
  f.close();
  assert.deepEqual(f.closed, ['b', 'c']);
});

test('离开当前宿主或切换工作区时旧焦点与旧选择均不能发出关闭请求', () => {
  const f = fixture();
  const a = f.surface('a');
  f.active.markActivePanel('a');
  a.focus();
  const left = { type: 'tabs', id: 'left', active: 'c', panels: ['c'] };
  const out = { type: 'tabs', id: 'out', active: 'a', panels: ['a'] };
  f.receive({ ...f.ws, layout: left, floating: [{ id: 'other-window', root: out }] });
  f.close();
  f.receive({ ...f.ws, workspace: 'D:/other' });
  f.close();
  f.document.activeElement = f.body;
  assert.equal(f.active.activePanelId(), '');
  f.close();
  assert.deepEqual(f.closed, []);
});

test('嵌入输入仍是文件操作来源，关闭键只对本窗可关闭面板生效', () => {
  const f = fixture({ floating: true });
  const a = f.surface('a', 'float-a');
  const embedded = f.surface('nested', 'embedded:nested', a.box);
  embedded.focus();
  a.point(embedded.editor);
  assert.equal(f.active.activePanelId(), 'nested');
  f.close();
  assert.deepEqual(f.closed, []);
  const orb = f.surface('orb', 'float-a');
  orb.focus();
  f.close();
  assert.deepEqual(f.closed, ['orb']);
  f.modal().focus();
  f.close();
  assert.deepEqual(f.closed, ['orb']);
});

test('关闭快捷键在可见设置、QuickOpen 或右键菜单后面不关面板，输入法结束后恢复', () => {
  const f = fixture();
  const a = f.surface('a');
  a.focus();
  const settings = f.modal();
  const quick = f.modal();
  const menu = f.menu();
  for (const layer of [settings, quick, menu]) layer.visibility = 'hidden';

  for (const layer of [settings, quick, menu]) {
    layer.visibility = 'visible';
    f.close(); // 该浮层打开时焦点仍可能留在正文。
    assert.deepEqual(f.closed, []);
    layer.visibility = 'hidden';
  }

  f.dispatch('compositionstart', a.editor);
  f.close();
  assert.deepEqual(f.closed, []);
  f.dispatch('compositionend', a.editor);
  f.close();
  assert.deepEqual(f.closed, ['a']);

  f.dispatch('compositionstart', a.editor);
  f.dispatch('focusout', a.editor);
  f.surface('b').focus();
  f.close();
  assert.deepEqual(f.closed, ['a', 'b']);
});

test('在 B 右键文件时捕获 B 的权限，等待期间 A 或其他分栏获焦不改变来源', async () => {
  const f = fixture();
  const a = f.surface('a');
  const b = f.surface('b');
  const viewed = [];
  const copied = [];
  const calls = [];
  let releaseRoot;
  const pending = new Promise(resolve => { releaseRoot = resolve; });
  const bridge = { api: { fs: {
    root: () => pending,
    read: async (file, panelId) => { calls.push([file, panelId]); return 'file content'; },
  } } };
  const { openArtifactMenu, currentMenu } = load('src/renderer/ui/artifact-menu.tsx', {
    '../core/api': bridge,
    './file-text-preview': load('src/renderer/ui/file-text-preview.ts', { '../core/api': bridge }, {}),
    '../core/i18n': { t: value => value },
    './active-panel': f.active,
    './clipboard': { copyText: async text => { copied.push(text); return true; } },
    './file-open': {
      isImagePath: () => false, isTextPreviewPath: () => true, nameOf: value => value,
      toAbs: (file, root) => root + '/' + file,
      openInViewer: (file, panelId = f.active.activePanelId()) => { viewed.push([file, panelId]); },
    },
  }, { navigator: { clipboard: { writeText: async text => { copied.push(text); } } } }, 'exports.currentMenu = () => current;');
  a.focus();
  openArtifactMenu({ currentTarget: b.editor, preventDefault() {}, stopPropagation() {} }, 'note.txt');
  assert.equal(f.active.activePanelId(), 'a', '右键预览不切走实际编辑焦点');
  const item = id => currentMenu().items.find(it => it.id === id);
  await item('viewer').run();
  assert.deepEqual(viewed, [['note.txt', 'b']]);

  const run = item('copyBody').run();
  f.surface('c').focus();
  releaseRoot('D:/one');
  await run;
  assert.deepEqual(calls, [['note.txt', 'b']]);
  assert.deepEqual(copied, ['file content']);
});

test('仅有编辑能力的嵌入桥仍可记录和读取显式来源', () => {
  const active = load('src/renderer/ui/active-panel.ts', {
    '../core/api': { api: { fs: {}, ui: {} } },
    '../core/useWorkspace': { workspaceNow() { assert.fail('the editor-only bridge cannot subscribe to workspace'); } },
  }, { document: { activeElement: null } });
  active.markActivePanel('editor');
  assert.equal(active.activePanelId(), 'editor');
});

test('按住 Ctrl+W 或输入法组词只拦住窗口关闭，不会连续发送关面板请求', () => {
  const { guardKeys } = load('src/main/windows.ts', { path },
    { __dirname: root, process: { env: {} } }, 'export { guardKeys };');
  const handlers = [];
  const messages = [];
  const win = { webContents: {
    on: (_, handler) => handlers.push(handler),
    send: message => messages.push(message),
  } };
  guardKeys(win);
  guardKeys(win);
  assert.equal(handlers.length, 1);
  const press = options => {
    let intercepted = false;
    handlers[0]({ preventDefault() { intercepted = true; } }, {
      type: 'keyDown', control: true, key: 'w', ...options,
    });
    return intercepted;
  };
  assert.equal(press({}), true);
  assert.equal(press({ isAutoRepeat: true }), true);
  assert.equal(press({ isComposing: true }), true);
  assert.equal(press({ shift: true }), false);
  assert.equal(press({ control: false, meta: true }), true);
  assert.deepEqual(messages, ['ui:closePanel', 'ui:closePanel']);
});

test('系统打开对话框属于发起它的窗口，来源已关闭时就退出', async () => {
  const calls = [];
  let ownerClosed = false;
  const origin = { id: 'source', isDestroyed: () => ownerClosed };
  const focused = { id: 'other', isDestroyed: () => false };
  const contents = { id: 12, isDestroyed: () => false };
  const electron = {
    BrowserWindow: {
      getFocusedWindow: () => focused,
      fromWebContents: sender => sender === contents ? origin : null,
    },
    dialog: {
      showOpenDialog: async (parent, options) => {
        calls.push([parent, options]);
        return { canceled: false, filePaths: ['fixture'] };
      },
    },
  };
  const { electronHost } = load('src/main/host-electron.ts', { electron }, {});
  const options = { properties: ['openDirectory'] };
  await electronHost.pickOpenFile(options, { sender: contents });
  assert.deepEqual(calls, [[origin, options]]);
  const gone = await electronHost.pickOpenFile(options, { sender: { id: 8, isDestroyed: () => true } });
  assert.equal(gone.canceled, true);
  assert.equal(calls.length, 1);
  await electronHost.pickOpenFile(options);
  assert.deepEqual(calls[1], [focused, options]);
  const pending = electronHost.pickOpenFile(options, { sender: contents });
  ownerClosed = true;
  assert.equal((await pending).canceled, true);
});

test('拖动或双击标签栏滚动条不会移动整组，栏外留白仍可操作', () => {
  const { header, stripGestures } = fixture();
  const rail = { closest: selector => selector.split(',').some(part => part.trim() === '.tabs') ? rail : null };
  const blank = { closest: () => null };
  header.onPointerDown({ target: rail });
  header.onDoubleClick({ target: rail });
  assert.deepEqual(stripGestures, []);
  header.onPointerDown({ target: blank });
  header.onDoubleClick({ target: blank });
  assert.deepEqual(stripGestures, ['down', 'double']);
});

function menuActions({ fs: fileApi = {}, shell = {}, failCopy = false } = {}) {
  const writes = [];
  const navigator = { clipboard: { async writeText(value) {
    if (failCopy) throw Error('denied');
    writes.push(value);
  } } };
  const bridge = { api: { fs: { root: async () => 'D:/one', ...fileApi }, shell } };
  const menu = load('src/renderer/ui/artifact-menu.tsx', {
    '../core/api': bridge,
    './file-text-preview': load('src/renderer/ui/file-text-preview.ts', { '../core/api': bridge }, {}),
    '../core/i18n': { t: (key, args) => key.replace(/\{(\w+)\}/g, (_, k) => args[k]) },
    './clipboard': load('src/renderer/ui/clipboard.ts', {}, { navigator }),
    './file-open': { isImagePath: value => value.endsWith('.png'), isTextPreviewPath: value => value.endsWith('.txt'), toAbs: (file, root) => root + '/' + file },
  }, { navigator }, [
    'exports.items = buildItems;',
    'exports.note = () => saveNote;',
    'exports.invoke = runMenuItem;',
  ].join('\n'));
  return { writes, note: menu.note, ids: file => Array.from(menu.items(file, 'source'), it => it.id), run(id, file = 'notes.txt') {
    const item = menu.items(file, 'source').find(it => it.id === id);
    assert.ok(item, id);
    return menu.invoke(item, file);
  } };
}

test('文件菜单显示外部程序的错误并保留剪贴板，后来一次操作优先', async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const h = menuActions({ shell: { open: () => slow, openWith: async () => '未选择可用程序', reveal: async () => '' } });
  const pending = h.run('system');
  await h.run('openas');
  assert.deepEqual(h.writes, []);
  assert.match(h.note().text, /打开方式.*失败.*未选择可用程序/);
  await h.run('reveal');
  release('早先的错误');
  await pending;
  assert.equal(h.note(), null);
  assert.deepEqual(h.writes, []);
});

test('复制文件内容只写入完整正文，读失败及只读预览都保留剪贴板', async () => {
  let response;
  const h = menuActions({ fs: { readVersioned: async () => response } });
  for (const text of ['读取失败：这是文稿正文', '']) {
    response = { text, version: { hash: 'real' } };
    await h.run('copyBody');
    assert.equal(h.writes.at(-1), text);
  }
  response = { text: '读取失败：拒绝访问', error: '拒绝访问', version: { preview: 'unreadable' } };
  await h.run('copyBody');
  assert.match(h.note().text, /拒绝访问/);
  response = { text: '（二进制文件，3 KB）', version: { preview: 'binary' } };
  await h.run('copyBody');
  assert.match(h.note().text, /完整文本/);
  assert.deepEqual(h.writes, ['读取失败：这是文稿正文', '']);
});

test('旧接口的读取提示和系统拒绝复制都可见，剪贴板保留原样', async () => {
  for (const response of ['读取失败：拒绝访问', '（这个文件有 301 KB，先不整个读进来）']) {
    const h = menuActions({ fs: { read: async () => response } });
    await h.run('copyBody');
    assert.equal(h.note()?.kind, 'fail');
    assert.deepEqual(h.writes, []);
  }
  const h = menuActions({ failCopy: true, shell: { copyImage: async () => '图片不可读' } });
  await h.run('copyPath');
  assert.match(h.note().text, /剪贴板/);
  await h.run('copyImage', 'photo.png');
  assert.match(h.note().text, /图片不可读/);
});

test('文件菜单沿用原始打开路径和面板权限，只列出当前窗口可用的操作', async () => {
  const reads = [];
  const h = menuActions({ fs: { readVersioned: async (file, from, options) => {
    reads.push([file, from, options.expectedWorkspace]);
    return { text: 'ok', version: { hash: 'real' } };
  } }, shell: { open: async () => '', reveal: async () => '' } });
  const literal = 'D:/one/.ensoul/sample.txt';
  await h.run('copyBody', literal);
  assert.deepEqual(reads, [[literal, 'source', 'D:/one']]);
  assert.deepEqual(h.ids('photo.png'), ['viewer', 'system', 'copyPath', 'reveal']);
});
