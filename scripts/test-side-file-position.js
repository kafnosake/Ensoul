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
  return (imports, extra) => {
    const exports = {};
    vm.runInNewContext(outputText, { ...extra, exports, require: name => imports[name] }, { filename });
    return exports;
  };
}
const dock = compile('panel/SideDock.tsx');
const file = compile('panel/SideFile.tsx');
const tabs = compile('panel/side-tabs.ts');
const ime = compile('panel/chat/imeKeys.ts')({});
const flush = () => new Promise(setImmediate);

const files = ['docs/readme.txt', 'notes/readme.txt'];
const body = [...Array.from({ length: 8 }, (_, index) => 'line ' + index), 'target only on this line', 'last'].join('\n');

function fixture({ zoom = 1, wrappedLine = 0 } = {}) {
  let workspace = { workspace: 'D:/mock-a' };
  let panel = { id: 'panel', createdAt: 100 };
  const requests = [];
  let pause;
  let current, dirty, preview, tree;
  let dimensions = { height: 900, width: 600 };
  const focused = [];
  let activeRead;
  let onNextRead;
  const dockHooks = { slots: [] };
  function FileFindBar() {}

  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hook = () => current.slots[current.index++] ??= {};
  function effect(queue, run, deps) {
    const slot = hook();
    if (!same(slot.deps, deps)) queue.push(() => {
      slot.cleanup?.();
      Object.assign(slot, { deps, cleanup: run() });
    });
  }
  function memo(run, deps) {
    const slot = hook();
    if (!same(slot.deps, deps)) Object.assign(slot, { deps, value: run() });
    return slot.value;
  }
  const react = {
    Fragment: Symbol(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useRef(value) { return hook().ref ??= { current: value }; },
    useState(initial) {
      const slot = hook();
      if (!Object.hasOwn(slot, 'value')) slot.value = typeof initial === 'function' ? initial() : initial;
      return [slot.value, update => {
        const value = typeof update === 'function' ? update(slot.value) : update;
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
      }];
    },
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useLayoutEffect: (run, deps) => effect(current.layout, run, deps),
    useEffect: (run, deps) => effect(current.effects, run, deps),
  };
  const nameOf = path => path.split('/').at(-1);
  const fileOpen = {
    fileUrl: value => value, mediaSrcOf: (_, value) => value, nameOf, useServiceBase: () => null,
    isImagePath: () => false, isVideoPath: () => false, openInViewer() {},
    isTextPreviewPath: file => /\.(md|txt)$/i.test(file),
    observeSideTextRead(workspace, panelId, file, revealLine) {
      const read = { workspace, panelId, file, revealLine };
      activeRead = read;
      const afterRead = onNextRead;
      onNextRead = undefined;
      afterRead?.(revealLine);
      return () => { if (activeRead === read) activeRead = undefined; };
    },
  };
  const tabLogic = tabs({ '../ui/file-open': fileOpen });
  for (const rel of files) panel = { ...panel, ...tabLogic.withFileTab(panel, rel) };
  panel = { ...panel, ...tabLogic.withFileTab(panel, files[0]) };
  const modules = {
    react,
    '../core/api': { api: {
      panel: { patch(id, fields) { assert.equal(id, panel.id); panel = { ...panel, ...fields }; return Promise.resolve(panel); } },
      fs: {
        resolve: async file => ({ path: workspace.workspace + '/' + file }),
        readVersioned: async (file, from, options) => {
          requests.push({ file, from, root: options?.expectedWorkspace });
          if (pause) { const blocker = pause; pause = null; await blocker; }
          return { text: body, version: { hash: 'body', size: body.length, mtimeMs: 0 } };
        },
      },
    } },
    '../core/useWorkspace': { useWorkspace: () => workspace, workspaceNow: () => workspace },
    '../core/i18n': { t: value => value },
    '../ui/file-open': fileOpen,
    '../ui/zoom-space': { zoomScale: () => zoom },
    '../ui/FileFindBar': { FileFindBar },
    '../ui/icons': { IconSearch: () => null },
    './chat/imeKeys': ime,
  };
  let readingFindSeed = false;
  const doc = {
    getSelection() {
      assert.ok(readingFindSeed, 'only an explicit find may read the selection');
      return null;
    },
    createRange() {
      return {
        setStart(node) { this.node = node; },
        setEnd() {},
        getClientRects() { return [this.node.rect()]; },
      };
    },
  };
  modules['../ui/file-text-preview'] = compile('ui/file-text-preview.ts')(modules);
  const { SideFile } = file(modules, { document: doc, CSS: { highlights: new Map() }, Highlight: class extends Set {} });
  const { SideDock } = dock({
    ...modules, './SideFile': { SideFile }, './side-tabs': tabLogic,
    './FileTree': { FileTree() {} }, '../core/lazy-chunk': { lazyChunk: () => () => null },
    './chat/subagents': { isGenericName: () => false }, '../ui/col-pin': {}, '../../shared/web-probe': {},
  });

  function visit(node) {
    if (Array.isArray(node)) return node.flatMap(visit);
    if (!node?.props) return [];
    return [node, ...visit(node.children)];
  }
  const hasClass = (node, name) => node.props.className?.split(' ').includes(name);
  function draw(component, props, context) {
    current = context;
    Object.assign(context, { index: 0, layout: [], effects: [] });
    return visit(component(props));
  }
  function makeViewport() {
    return {
      clientHeight: 100, clientWidth: 180, scrollHeight: 100, scrollWidth: 180,
      scrollTop: 0, scrollLeft: 0,
      getBoundingClientRect: () => ({ top: 0, bottom: 100 * zoom }),
      focus() { focused.push('preview'); },
    };
  }
  function render() {
    for (let count = 0; count < 12; count++) {
      dirty = false;
      tree = draw(SideDock, { panel, hostKey: 'main' }, dockHooks);
      const next = tree.find(node => node.type === SideFile);
      const key = next?.props.key;
      if (preview && (!next || key !== preview.key)) {
        for (const hook of preview.slots) hook.cleanup?.();
        preview = null;
      }
      if (next) {
        preview ??= { key, slots: [], viewport: makeViewport() };
        const { viewport } = preview;
        preview.nodes = draw(SideFile, next.props, preview);
        const code = preview.nodes.find(node => hasClass(node, 'sf-code'));
        const rows = preview.nodes.filter(node => hasClass(node, 'sf-line'));
        preview.rows = rows.map((_, index) => {
          if (preview.rows?.[index]) return preview.rows[index];
          const rect = () => {
            const top = (75 * index - viewport.scrollTop) * zoom;
            const height = index + 1 === wrappedLine ? 70 : 15;
            return { top, bottom: top + height * zoom };
          };
          const classes = new Set();
          return {
            lastElementChild: { firstChild: { rect } }, getBoundingClientRect: rect,
            classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
          };
        });
        if (code?.props.ref) code.props.ref.current = { ownerDocument: doc, children: preview.rows };
        viewport.scrollHeight = code ? dimensions.height : viewport.clientHeight;
        viewport.scrollWidth = code ? dimensions.width : viewport.clientWidth;
        const body = preview.nodes.find(node => hasClass(node, 'sf-body'));
        if (body?.props.ref) body.props.ref.current = viewport;
        for (const run of preview.layout) run();
      }
      for (const run of dockHooks.layout) run();
      if (preview) for (const run of preview.effects) run();
      for (const run of dockHooks.effects) run();
      if (!dirty) return;
    }
    assert.fail('side dock render did not settle');
  }
  const tab = relative => tree.find(node => hasClass(node, 'pane-tab') && node.props.title.startsWith(relative + '\n'));
  async function settle() {
    for (let count = 0; count < 3; count++) { render(); await flush(); }
    render();
  }
  return {
    settle, render, requests, focused,
    get viewport() { return preview.viewport; },
    get activeRead() { return activeRead; },
    revealOnNextRead(line) { onNextRead = reveal => reveal?.(line); },
    markedLines() { return preview.rows.flatMap((row, i) => row.classList.contains('is-reference-line') ? [i + 1] : []); },
    position() { return [preview.viewport.scrollTop, preview.viewport.scrollLeft]; },
    select(relative) { tab(relative).props.onClick(); render(); },
    close(relative) {
      const button = visit(tab(relative).children).find(node => hasClass(node, 'pane-tab-x'));
      button.props.onClick({ stopPropagation() {} });
      render();
    },
    clear() { tree.find(node => hasClass(node, 'pane-tab-clear')).props.onClick(); render(); },
    get openFiles() { return tabLogic.sideTabsOf(panel).filter(tab => tab.kind === 'file').map(tab => tab.file); },
    reopen(relative) { panel = { ...panel, ...tabLogic.withFileTab(panel, relative) }; render(); },
    switchWorkspace(next) { workspace = { workspace: next }; render(); },
    switchPanel(next) { panel = { ...panel, id: next, createdAt: panel.createdAt + 1 }; render(); },
    limit(height, width) { dimensions = { height, width }; },
    blockRead() {
      let resume;
      pause = new Promise(resolve => { resume = resolve; });
      return resume;
    },
    findTarget() {
      readingFindSeed = true;
      try {
        preview.nodes.find(node => hasClass(node, 'sf')).props.onKeyDown({
          key: 'f', ctrlKey: true, preventDefault() {}, stopPropagation() {},
        });
      } finally {
        readingFindSeed = false;
      }
      render();
      const bar = preview.nodes.find(node => node.type === FileFindBar);
      const start = bar.props.text.indexOf('target');
      bar.props.onMatch({ start, end: start + 'target'.length });
      render();
    },
  };
}

test('the side dock restores each live tab layout after search, tab remount and delayed text', async () => {
  const view = fixture();
  await view.settle();
  assert.deepEqual(view.position(), [0, 0]);
  view.findTarget();
  assert.ok(view.viewport.scrollTop > 400);
  view.viewport.scrollLeft = 250;
  const first = view.position();
  view.select(files[1]);
  await view.settle();
  assert.deepEqual(view.position(), [0, 0]);
  view.viewport.scrollTop = 83;
  view.viewport.scrollLeft = 45;

  const resume = view.blockRead();
  view.select(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [0, 0], 'leave the loading viewport alone');
  resume();
  await view.settle();
  assert.deepEqual(view.position(), first, 'return to exactly where find left the preview');
  assert.equal(view.requests.length, 3, 'only the normal preview reads run');

  view.select(files[1]);
  await view.settle();
  assert.deepEqual(view.position(), [83, 45]);
  view.limit(140, 210);
  view.select(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [40, 30], 'restoration respects the current content dimensions');
  assert.deepEqual(view.focused, []);
});

test('closed tabs, clear, workspace changes and another panel do not inherit positions', async () => {
  const view = fixture();
  await view.settle();
  view.viewport.scrollTop = 105;
  view.viewport.scrollLeft = 28;
  view.close(files[0]);
  await view.settle();
  view.reopen(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [0, 0], 'reopening the same file tab id starts over');

  view.viewport.scrollTop = 180;
  view.select(files[1]);
  await view.settle();
  view.switchWorkspace('D:/mock-b');
  await view.settle();
  view.select(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [0, 0]);
  assert.equal(view.requests.at(-1).root, 'D:/mock-b');

  view.viewport.scrollTop = 180;
  view.select(files[1]);
  await view.settle();
  view.switchPanel('another-panel');
  await view.settle();
  view.select(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [0, 0]);
  assert.equal(view.requests.at(-1).from, 'another-panel');

  view.viewport.scrollTop = 90;
  view.clear();
  assert.equal(view.openFiles.length, 0);
  view.reopen(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [0, 0]);
});

test('a line link from a delayed read wins over the open tab scroll cache', async () => {
  const view = fixture();
  await view.settle();
  view.viewport.scrollTop = 100;
  view.viewport.scrollLeft = 45;
  view.select(files[1]);
  await view.settle();

  const resume = view.blockRead();
  view.revealOnNextRead(9);
  view.select(files[0]);
  await view.settle();
  assert.equal(view.activeRead, undefined, 'the loading viewport cannot consume the link');
  assert.deepEqual(view.position(), [0, 0]);
  resume();
  await view.settle();
  assert.equal(view.activeRead.file, 'D:/mock-a/' + files[0]);
  assert.deepEqual(view.position(), [600, 45]);
  assert.deepEqual(view.markedLines(), [9]);
  assert.deepEqual(view.focused, []);

  view.select(files[1]);
  await view.settle();
  view.select(files[0]);
  await view.settle();
  assert.deepEqual(view.position(), [600, 45], 'the confirmed jump becomes the last scroll position');
  assert.deepEqual(view.markedLines(), []);
});

test('a live line link reveals a wrapped row at panel zoom and a later link replaces its mark', async () => {
  const view = fixture({ zoom: 1.75, wrappedLine: 9 });
  await view.settle();
  const { revealLine } = view.activeRead;
  view.viewport.scrollTop = 551;
  view.viewport.scrollLeft = 12;
  revealLine?.(9);
  assert.deepEqual(view.position(), [600, 12]);
  assert.deepEqual(view.markedLines(), [9]);

  revealLine(-1);
  revealLine(1.5);
  assert.deepEqual(view.position(), [600, 12]);
  assert.deepEqual(view.markedLines(), [9]);

  revealLine(200);
  assert.deepEqual(view.position(), [600, 12], 'the last row is already fully visible');
  assert.deepEqual(view.markedLines(), [10]);
  revealLine(1);
  assert.deepEqual(view.position(), [0, 12]);
  assert.deepEqual(view.markedLines(), [1]);
  assert.deepEqual(view.focused, []);
});

test('a closed tab unregisters its line callback before the same path is reopened', async () => {
  const view = fixture();
  await view.settle();
  const { revealLine } = view.activeRead;
  revealLine?.(9);
  assert.deepEqual(view.markedLines(), [9]);
  view.close(files[0]);
  await view.settle();
  view.reopen(files[0]);
  await view.settle();

  revealLine(9);
  assert.deepEqual(view.position(), [0, 0]);
  assert.deepEqual(view.markedLines(), []);
  view.activeRead.revealLine(9);
  assert.deepEqual(view.position(), [600, 0]);
  assert.deepEqual(view.markedLines(), [9]);
});
