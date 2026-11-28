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
  return globals => {
    const exports = {};
    vm.runInNewContext(outputText, { ...globals, exports }, { filename });
    return exports;
  };
}
const loadSideFile = compile('panel/SideFile.tsx');
const imeKeys = compile('panel/chat/imeKeys.ts')();
const flush = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
};
const textFile = text => ({ text, version: { hash: 'fixture', size: text.length, mtimeMs: 0 } });

function fixture({
  read = async () => textFile('头一行\r\n\r\n  report 😃 target\r\nlast'),
  resolve,
  oldBridge = false,
  legacyRead = async () => 'legacy fixture',
  observe = () => () => {},
} = {}) {
  let props = { file: 'readme.txt', panelId: 'from', onOpenPanel() {} };
  let workspace = { workspace: 'D:/fixture-a' };
  let index, changed, layout, effects, tree, nodes;
  const slots = [];
  const focused = [];
  const requests = [];
  let serviceEnabled;
  const legacyRequests = [];
  const highlights = new Map();
  const code = { children: [] };
  const viewport = {
    clientHeight: 120,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 10, bottom: 190, left: 0, right: 300 }),
    focus(options) { focused.push(['preview', options?.preventScroll]); },
  };
  const input = {
    focus(options) { focused.push(['find', options?.preventScroll]); },
    select() { focused.push(['select']); },
  };
  const root = { querySelector: selector => selector === '.file-find-bar input' ? input : null };
  let selection = null;
  const doc = {
    getSelection: () => selection,
    createRange() {
      return {
        setStart(node, start) { this.node = node; this.start = start; },
        setEnd(node, end) { assert.equal(node, this.node); this.end = end; },
        getClientRects() { return [this.node.rect]; },
      };
    },
  };
  code.ownerDocument = viewport.ownerDocument = doc;

  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  function effect(queue, run, deps) {
    const i = index++;
    const current = slots[i];
    if (!same(deps, current?.deps)) queue.push(() => {
      current?.cleanup?.();
      slots[i] = { deps, cleanup: run() };
    });
  }
  function memo(get, deps) {
    const i = index++;
    if (!same(deps, slots[i]?.deps)) slots[i] = { deps, value: get() };
    return slots[i].value;
  }

  const react = {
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
    useRef: current => slots[index++] ??= { current },
    useEffect: (run, deps) => effect(effects, run, deps),
    useLayoutEffect: (run, deps) => effect(layout, run, deps),
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
  };
  function FileFindBar() {}
  const bridge = {
    read(file, panel) {
      legacyRequests.push([file, panel, workspace.workspace]);
      return legacyRead(file, panel, workspace.workspace);
    },
  };
  if (!oldBridge) {
    bridge.resolve = (file, panel) => resolve?.(file, panel, workspace.workspace)
      ?? Promise.resolve({ path: workspace.workspace + '/' + file });
    bridge.readVersioned = (file, panel, options) => {
      requests.push([file, panel, options?.expectedWorkspace]);
      return read(file, workspace.workspace);
    };
  }
  const modules = {
    react,
    '../core/api': { api: { fs: bridge } },
    '../core/useWorkspace': { useWorkspace: () => workspace, workspaceNow: () => workspace },
    '../core/i18n': { t: message => message },
    '../ui/file-open': {
      fileUrl: file => file, mediaSrcOf: (_, file) => file, nameOf: file => file.split('/').at(-1),
      useServiceBase: (enabled = true) => { serviceEnabled = enabled; return ''; }, isImagePath: file => /\.png$/i.test(file), isVideoPath: () => false,
      isTextPreviewPath: file => /\.(md|txt)$/i.test(file),
      observeSideTextRead: observe,
    },
    '../ui/FileFindBar': { FileFindBar },
    '../ui/icons': { IconSearch: () => null },
    '../ui/zoom-space': { zoomScale: () => 1.5, toPanelUnits: (_, value) => value / 1.5 },
    './chat/imeKeys': imeKeys,
  };
  modules['../ui/file-text-preview'] = compile('ui/file-text-preview.ts')({ require: name => modules[name] });
  const { SideFile } = loadSideFile({ require: name => modules[name], document: doc, CSS: { highlights }, Highlight: class extends Set {} });
  const visit = (node, inspect) => {
    if (Array.isArray(node)) node.forEach(child => visit(child, inspect));
    else if (node && typeof node === 'object' && node.props) {
      inspect(node);
      visit(node.props.children, inspect);
    }
  };
  const byClass = name => nodes.find(node => node.props.className?.split(' ').includes(name));
  const byType = type => nodes.find(node => node.type === type);
  function render() {
    for (let count = 0; count < 20; count++) {
      index = 0; changed = false; effects = []; layout = [];
      tree = SideFile(props);
      nodes = [];
      visit(tree, node => nodes.push(node));
      for (const [name, value] of [['sf', root], ['sf-body', viewport], ['sf-code', code]]) {
        const ref = byClass(name)?.props.ref;
        if (ref) ref.current = value;
      }
      code.children = nodes.filter(node => node.props.className?.split(' ').includes('sf-line')).map((row, i) => {
        const top = 10 + i * 100 - viewport.scrollTop * 1.5;
        const host = { parentElement: code, getBoundingClientRect: () => ({ top, bottom: top + 90 }) };
        function spanOf(className, data) {
          const span = { parentElement: host, classList: { contains: candidate => candidate === className } };
          span.firstChild = {
            nodeType: 3, parentElement: span, data: String(data), length: String(data).length,
            rect: { top: top + 30, bottom: top + 45, left: 20, right: 100, width: 80, height: 15 },
          };
          return span;
        }
        host.firstElementChild = spanOf('sf-ln', i + 1);
        host.lastElementChild = spanOf('sf-lc', row.props.children[1].props.children[0]);
        host.querySelector = () => host.lastElementChild;
        return host;
      });
      layout.forEach(run => run());
      effects.forEach(run => run());
      if (!changed) return;
    }
    assert.fail('preview did not settle');
  }
  async function settle() {
    for (let n = 0; n < 3; n++) { render(); await flush(); }
    render();
  }
  function key(options = {}) {
    const event = {
      key: 'f', ctrlKey: true, defaultPrevented: false, stopped: false, target: viewport,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      ...options,
    };
    byClass('sf').props.onKeyDown?.(event);
    render();
    return event;
  }
  const bar = () => byType(FileFindBar)?.props;
  const findButton = () => nodes.find(node => node.type === 'button' && node.props['aria-expanded'] !== undefined);
  return {
    render, settle, key, bar, findButton, byClass, byType, code, viewport, highlights, focused, requests, legacyRequests,
    serviceEnabled: () => serviceEnabled,
    button: label => nodes.find(node => node.type === 'button' && visibleText(node) === label),
    selectText(line, start, end, { backward = false, number = false, endLine = line, offscreen = false } = {}) {
      const name = number ? 'firstElementChild' : 'lastElementChild';
      const startContainer = code.children[line][name].firstChild;
      const endContainer = code.children[endLine][name].firstChild;
      const range = {
        startContainer, endContainer, startOffset: start, endOffset: end,
        getClientRects: () => [offscreen ? { ...startContainer.rect, top: 500, bottom: 530 } : startContainer.rect],
      };
      selection = {
        rangeCount: 1, isCollapsed: startContainer === endContainer && start === end,
        anchorOffset: backward ? end : start, focusOffset: backward ? start : end,
        getRangeAt: () => range,
      };
    },
    change(file, root = workspace.workspace, panelId = props.panelId) {
      props = { ...props, file, panelId }; workspace = { workspace: root }; render();
    },
  };
}

function visibleText(node) {
  if (Array.isArray(node)) return node.map(visibleText).join('');
  if (node?.props) return visibleText(node.props.children);
  return typeof node === 'string' ? node : '';
}

test('preview opens scoped Ctrl/Cmd+F and highlights the same LF-rendered word without stealing search focus', async () => {
  const view = fixture();
  await view.settle();
  assert.equal(view.byClass('sf-body').props.tabIndex, 0);
  assert.equal(view.findButton()?.props['aria-expanded'], false);
  assert.equal(view.key({ keyCode: 229 }).stopped, false);
  const key = view.key({ ctrlKey: false, metaKey: true, key: 'F' });
  assert.equal(key.defaultPrevented, true);
  assert.equal(key.stopped, true);
  assert.equal(view.findButton()?.props['aria-expanded'], true);
  const preview = view.bar();
  assert.equal(preview.text, '头一行\n\n  report 😃 target\nlast');
  assert.equal(view.code.children.length, 4);
  assert.equal(view.code.children[1].querySelector().firstChild.data, ' ');
  const start = preview.text.indexOf('target');
  preview.onMatch({ start, end: start + 6 });
  view.render();
  const ranges = [...view.highlights.values()].flatMap(set => [...set]);
  assert.equal(ranges.length, 1);
  const range = ranges[0];
  assert.equal(range.node.data.slice(range.start, range.end), 'target');
  assert.equal(range.node.data, '  report 😃 target');
  assert.ok(view.viewport.scrollTop >= 110 && view.viewport.scrollTop <= 150, 'scrolls the wrapped word using preview zoom');
  assert.deepEqual(view.focused, []);

  view.key();
  assert.deepEqual(view.focused, [['find', true], ['select']]);
  const scroll = view.viewport.scrollTop;
  preview.onClose();
  view.render();
  assert.equal(view.bar(), undefined);
  assert.equal(view.highlights.size, 0);
  assert.equal(view.viewport.scrollTop, scroll);
  assert.deepEqual(view.focused.at(-1), ['preview', true]);

  view.findButton().props.onClick();
  view.render();
  assert.equal(view.bar().text, preview.text);
});

test('preview quick find uses the selected occurrence and its normalized offset, even for a backward selection', async () => {
  const view = fixture({ read: async () => textFile('target first\r\n\r\n  😃 target second\r\nlast target') });
  await view.settle();
  view.viewport.scrollTop = 80;
  view.render();
  view.selectText(2, 5, 11, { backward: true });
  assert.equal(view.key().defaultPrevented, true);
  const bar = view.bar();
  assert.equal(bar.initialQuery, 'target');
  assert.equal(bar.initialOffset, bar.text.indexOf('target second'));
  bar.onMatch({ start: bar.initialOffset, end: bar.initialOffset + 6 });
  view.render();
  assert.equal(view.bar().initialOffset, bar.initialOffset);
});

test('preview quick find ignores line numbers, whitespace placeholders and cross-line or hidden selections', async () => {
  const view = fixture();
  await view.settle();
  view.viewport.scrollTop = 40;
  view.render();
  for (const selection of [
    [1, 0, 1],
    [2, 0, 1, { number: true }],
    [2, 2, 3, { endLine: 3 }],
    [2, 2, 8, { offscreen: true }],
    [2, 2, 2],
  ]) {
    view.selectText(...selection);
    view.key();
    assert.equal(view.bar().initialQuery ?? '', '');
    assert.equal(view.bar().initialOffset, undefined);
    view.bar().onClose();
    view.render();
  }
});

test('same path in a different workspace and a later file do not admit stale previews or matches', async () => {
  const pending = deferred();
  const view = fixture({ read: file => file.includes('slow') ? pending.promise : Promise.resolve(textFile(file)) });
  await view.settle();
  view.key();
  const oldFind = view.bar();
  assert.equal(oldFind?.text, 'D:/fixture-a/readme.txt');
  view.change('readme.txt', 'D:/fixture-b');
  assert.equal(view.bar(), undefined);
  assert.equal(view.byClass('sf-code'), undefined);
  await view.settle();
  view.key();
  assert.equal(view.bar().text, 'D:/fixture-b/readme.txt');
  oldFind.onMatch({ start: 3, end: 9 });
  view.render();
  assert.equal(view.highlights.size, 0);

  view.change('slow.txt');
  await view.settle();
  view.change('other.txt');
  await view.settle();
  pending.resolve(textFile('stale slow preview'));
  await flush();
  view.key();
  assert.equal(view.bar().text, 'D:/fixture-b/other.txt');
  assert.deepEqual(view.requests.at(-1), ['D:/fixture-b/other.txt', 'from', 'D:/fixture-b']);
});

test('search covers genuine text resembling an error, while read statuses and media stay outside search', async () => {
  const files = {
    'large.txt': { ...textFile('（这个文件有 401 KB，先不整个读进来）'), version: { ...textFile('').version, preview: 'large' } },
    'binary.txt': { ...textFile('（二进制文件，10 KB）'), version: { ...textFile('').version, preview: 'binary' } },
    'failed.txt': { ...textFile('读取失败：没有权限'), error: '没有权限' },
  };
  const view = fixture({ read: async file => files[file.split('/').at(-1)] ?? textFile('读取失败：字面示例，超过只是文字') });
  await view.settle();
  view.key();
  assert.equal(view.bar()?.text, '读取失败：字面示例，超过只是文字');
  for (const file of ['large.txt', 'binary.txt', 'failed.txt', 'plain.png']) {
    view.change(file);
    await view.settle();
    assert.equal(view.findButton(), undefined);
    assert.equal(view.key().defaultPrevented, false);
    assert.equal(view.bar(), undefined);
  }
  assert.equal(view.byType('img')?.props.src, 'D:/fixture-a/plain.png');
});

const missingHandler = channel => new Error("Error invoking remote method '" + channel + "': Error: No handler registered for '" + channel + "'");

test('旧 preload 只有 fs.read 时用原路径预览、查找，媒体打开仍使用原路径', async () => {
  const view = fixture({ oldBridge: true, legacyRead: async () => '首行\r\n目标\r末尾' });
  await view.settle();
  view.key();
  assert.equal(view.bar().text, '首行\n目标\n末尾');
  assert.deepEqual(view.legacyRequests, [['readme.txt', 'from', 'D:/fixture-a']]);
  assert.deepEqual(view.requests, []);
  view.change('image.png');
  await view.settle();
  assert.equal(view.byType('img')?.props.src, 'image.png');
  assert.equal(view.legacyRequests.length, 1);
});

test('新 preload 连旧主进程时，只对确实未注册的通道降级', async () => {
  const view = fixture({
    resolve: () => Promise.reject(missingHandler('fs:resolve')),
    read: () => { throw missingHandler('fs:readVersioned'); },
    legacyRead: async () => 'legacy text',
  });
  await view.settle();
  view.key();
  assert.equal(view.bar()?.text, 'legacy text');
  assert.deepEqual(view.requests, [['readme.txt', 'from', 'D:/fixture-a']]);
  assert.deepEqual(view.legacyRequests, [['readme.txt', 'from', 'D:/fixture-a']]);

  const permission = fixture({
    read: () => Promise.reject(new Error("EACCES: unrelated note No handler registered for 'fs:readVersioned'")),
    legacyRead: async () => 'must not be read',
  });
  await permission.settle();
  assert.deepEqual(permission.legacyRequests, []);
  assert.match(visibleText(permission.byClass('sf-note')), /EACCES/);
  assert.equal(permission.findButton(), undefined);
});

test('新桥接解析失败或返回拒绝详情时，直接展示原因且不读别的目标', async () => {
  for (const resolve of [
    () => { throw new Error('EACCES: resolve refused'); },
    () => Promise.resolve({ path: '', exists: false, error: 'EACCES: resolve refused' }),
  ]) {
    const view = fixture({ resolve });
    await view.settle();
    assert.deepEqual(view.requests, []);
    assert.deepEqual(view.legacyRequests, []);
    assert.match(visibleText(view.byClass('sf-note')), /EACCES: resolve refused/);
    assert.equal(view.findButton(), undefined);
  }
});

test('旧桥接保持旧读错误与大小提示，不把状态文字变成查找内容', async () => {
  const view = fixture({
    oldBridge: true,
    legacyRead: async file => file === 'large.txt'
      ? '（这个文件有 401 KB，先不整个读进来）'
      : '读取失败：EACCES: permission denied',
  });
  await view.settle();
  assert.match(visibleText(view.byClass('sf-note')), /EACCES: permission denied/);
  assert.equal(view.findButton(), undefined);
  view.change('large.txt');
  await view.settle();
  assert.match(visibleText(view.byClass('sf-note')), /401 KB/);
  assert.equal(view.findButton(), undefined);
});

test('工作区或面板切换后，迟到的旧读取结果和迟到的降级请求都被丢弃', async () => {
  const pending = deferred();
  const old = fixture({ oldBridge: true, legacyRead: (file, panel, root) =>
    root === 'D:/fixture-a' || panel === 'other' ? pending.promise : Promise.resolve('new result') });
  await old.settle();
  old.change('readme.txt', 'D:/fixture-b', 'other');
  await old.settle();
  old.change('readme.txt', 'D:/fixture-b', 'latest');
  await old.settle();
  pending.resolve('too late');
  await flush();
  old.key();
  assert.equal(old.bar().text, 'new result');
  assert.deepEqual(old.legacyRequests.at(-1), ['readme.txt', 'latest', 'D:/fixture-b']);

  let rejectOld;
  const delayed = fixture({
    read: (file, workspace) => workspace === 'D:/fixture-a'
      ? new Promise((_, reject) => { rejectOld = reject; })
      : Promise.resolve(textFile('modern result')),
  });
  await delayed.settle();
  delayed.change('readme.txt', 'D:/fixture-b', 'other');
  await delayed.settle();
  rejectOld(missingHandler('fs:readVersioned'));
  await flush();
  delayed.key();
  assert.equal(delayed.bar().text, 'modern result');
  assert.deepEqual(delayed.legacyRequests, []);
});

test('侧栏读取失败原处重试，只有成功读到正文才确认该路径', async () => {
  let attempts = 0;
  const observed = [];
  const view = fixture({
    read: async () => ++attempts === 1
      ? { ...textFile('读取失败：访问被拒绝'), error: '访问被拒绝' }
      : textFile('可以读取'),
    observe: (...args) => { observed.push(args); return () => {}; },
  });
  await view.settle();
  assert.match(visibleText(view.byClass('sf-body')), /访问被拒绝/);
  assert.deepEqual(observed, []);
  view.button('重试').props.onClick();
  view.render();
  await view.settle();
  assert.match(visibleText(view.byClass('sf-body')), /可以读取/);
  assert.equal(view.button('重试'), undefined);
  assert.equal(attempts, 2);
  assert.equal(observed.length, 1);
  const [workspace, panelId, file, revealLine] = observed[0];
  assert.deepEqual([workspace, panelId, file], ['D:/fixture-a', 'from', 'D:/fixture-a/readme.txt']);
  assert.equal(typeof revealLine, 'function');
});


test('侧栏阅读正文和平铺图片无需查询播放服务，切换全景时才启用', async () => {
  const view = fixture();
  await view.settle();
  assert.equal(view.serviceEnabled(), false);
  view.change('image.png');
  await view.settle();
  assert.equal(view.serviceEnabled(), false);
  view.button('全景').props.onClick();
  view.render();
  assert.equal(view.serviceEnabled(), true);
});

test('同窗多个媒体预览共用一次状态读取，关闭后释放轮询并忽略迟到结果', async () => {
  const reads = [], timers = new Map();
  let id = 0, scope;
  const schedule = fn => { timers.set(++id, fn); return id; };
  const react = {
    useState: initial => [initial, () => {}],
    useEffect: mount => { scope.cleanup = mount(); },
    useSyncExternalStore(subscribe, get) {
      scope.get = get;
      scope.cleanup = subscribe(() => {});
      return get();
    },
  };
  const { useServiceBase } = compile('ui/file-open.ts')({
    require: key => key === 'react' ? react : key === '../core/api' ? { api: {
      fs: { read() { const wait = deferred(); reads.push(wait); return wait.promise; } },
    } } : {},
    setInterval: schedule, clearInterval: key => timers.delete(key),
    setTimeout: schedule, clearTimeout: key => timers.delete(key),
  });
  const mount = enabled => { scope = {}; useServiceBase(enabled); return scope; };
  const a = mount(true), b = mount(true);
  assert.equal(reads.length, 1);
  const text = mount(false);
  assert.equal(reads.length, 1);
  reads[0].resolve('{"ok":true,"port":1234,"token":"fixture"}');
  await flush();
  assert.equal(a.get(), 'http://127.0.0.1:1234/fs/fixture');
  assert.equal(text.get(), '');
  assert.equal(timers.size, 1);
  const tick = timers.values().next().value;
  timers.clear();
  tick();
  a.cleanup();
  b.cleanup();
  const c = mount(true);
  reads[1].resolve('{"ok":true,"port":4321,"token":"old"}');
  await flush();
  assert.equal(c.get(), '');
  reads[2].resolve('{}');
  await flush();
  c.cleanup();
  text.cleanup();
  assert.equal(timers.size, 0);
});
