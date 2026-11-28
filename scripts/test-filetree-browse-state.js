'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function compile(file, imports = {}, globals = {}) {
  const filename = path.resolve(__dirname, '../src/renderer', file);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    fileName: filename,
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, ...globals, require: name => imports[name] }, { filename });
  return exports;
}
const fsList = compile('core/fs-list.ts');
const ime = compile('panel/chat/imeKeys.ts');
const ready = () => new Promise(setImmediate);
const file = (path, dir = false) => ({ path, dir, name: path.split('/').at(-1), size: dir ? 0 : 15 });
const error = [{ path: '', dir: false, name: '打不开：EACCES' }];
const browseKey = JSON.stringify(['main', 'panel-a', 101, 'drawer', 'files']);

function fixture() {
  const requests = [];
  const opens = [];
  const focus = [];
  let props, state, index, dirty, effects, layouts, viewport, elements, gate, copyListener;
  let project = { workspace: 'D:/fixture-a' };
  const rootRows = [file('docs', true), file('untouched', true), ...Array.from({ length: 5 }, (_, i) => file(i + '.txt'))];
  const data = {
    '.': rootRows,
    docs: [file('docs/deep', true), file('docs/old.txt'), file('docs/hidden', true)],
    'docs/deep': [file('docs/deep/current.txt')],
  };

  const dependenciesMatch = (a, b) => a && b && a.length === b.length && a.every((value, pos) => Object.is(value, b[pos]));
  const hook = () => state[index++] ??= {};
  function effect(queue, run, dependencies) {
    const slot = hook();
    if (!dependenciesMatch(slot.dependencies, dependencies)) queue.push(() => {
      slot.cleanup?.();
      Object.assign(slot, { dependencies, cleanup: run() });
    });
  }
  function memo(run, dependencies) {
    const slot = hook();
    if (!dependenciesMatch(slot.dependencies, dependencies)) Object.assign(slot, { dependencies, value: run() });
    return slot.value;
  }
  const react = {
    Fragment: Symbol(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const slot = hook();
      if (!Object.hasOwn(slot, 'value')) slot.value = typeof initial === 'function' ? initial() : initial;
      return [slot.value, update => {
        const value = typeof update === 'function' ? update(slot.value) : update;
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
      }];
    },
    useRef(value) { return hook().ref ??= { current: value }; },
    useMemo: memo, useCallback: (fn, dependencies) => memo(() => fn, dependencies),
    useLayoutEffect: (run, deps) => effect(layouts, run, deps),
    useEffect: (run, deps) => effect(effects, run, deps),
    useId: () => 'test-tree',
  };
  const { FileTree } = compile('panel/FileTree.tsx', {
    react,
    '../core/api': { api: { fs: {
      root: async () => project.workspace,
      onCopyCreated(callback) {
        copyListener = callback;
        return () => { if (copyListener === callback) copyListener = undefined; };
      },
      async list(dir, from) {
        requests.push([project.workspace, dir, from]);
        const entries = Object.hasOwn(data, dir) ? data[dir] : [];
        if (gate?.dir === dir) {
          const waiting = gate;
          gate = null;
          await waiting.promise;
        }
        return entries;
      },
    } } },
    '../core/fs-list': fsList,
    '../core/i18n': { t: value => value },
    '../core/useWorkspace': { useWorkspace: () => project, workspaceNow: () => project },
    '../ui/file-open': { openListedPath: async path => { opens.push(path); return true; } },
    '../ui/artifact-menu': {},
    '../ui/icons': { IconRestart: () => null },
    './chat/imeKeys': ime,
  }, { Error, setTimeout, clearTimeout });
  const hasClass = (node, name) => node.props.className?.split(' ').includes(name);
  const find = selector => elements.find(node => hasClass(node, selector));
  const row = path => elements.find(node => node.props['data-path'] === path);
  function collect(node) {
    if (Array.isArray(node)) node.forEach(collect);
    else if (node?.props) {
      if (typeof node.type === 'function') return collect(node.type({ ...node.props, children: node.children }));
      if (node.props.ref) node.props.ref.current = hasClass(node, 'ft-list') ? viewport
        : { focus() { focus.push(node.type); }, scrollIntoView() {} };
      elements.push(node);
      collect(node.children);
    }
  }
  function render() {
    assert.ok(state);
    for (let cycle = 0; cycle < 20; cycle++) {
      index = 0; dirty = false; layouts = []; effects = []; elements = [];
      collect(FileTree(props));
      viewport.scrollHeight = 30 * elements.filter(node => hasClass(node, 'ft-row')).length;
      for (const run of layouts) run();
      for (const run of effects) run();
      if (!dirty) return;
    }
    assert.fail('tree failed to settle');
  }
  function unmount() {
    for (const slot of state ?? []) slot?.cleanup?.();
    state = null;
  }
  async function settle() { await ready(); render(); }
  const view = {
    requests, opens, focus, row, settle, data, unmount,
    get top() { return viewport.scrollTop; },
    async mount(key = browseKey, workspace = 'D:/fixture-a', quickOpen = false) {
      unmount();
      project = { workspace };
      props = { from: 'panel-a', browseKey: key, quickOpen };
      state = [];
      viewport = { scrollTop: 0, clientHeight: 100, scrollHeight: 0 };
      render();
      await settle();
    },
    click(path) {
      assert.ok(row(path), 'expected row ' + path);
      row(path).props.onClick();
      render();
    },
    scroll(top) {
      viewport.scrollTop = top;
      find('ft-list').props.onScroll?.({ currentTarget: viewport });
    },
    retry() {
      assert.ok(find('ft-dir-error'));
      find('ft-chip').props.onClick();
      render();
    },
    pause(dir) {
      let release;
      gate = { dir, promise: new Promise(done => { release = done; }) };
      return release;
    },
    settingsPortal() { return find('ft-filter'); },
    emptyStates() {
      return elements.filter(node => hasClass(node, 'ft-empty'))
        .map(node => [node.children.join(''), node.props.role]);
    },
    refresh() {
      find('ft-refresh').props.onClick();
      render();
    },
    isRefreshing() { return find('ft-refresh').props['aria-busy']; },
    copyCreated(dir) {
      assert.ok(copyListener);
      copyListener({ root: project.workspace, dir });
      render();
    },
    wheel() { find('ft-list').props.onWheel?.({}); },
    filter(value) {
      find('ft-filter').props.onChange({ target: { value } });
      render();
    },
    clearFilter() {
      find('ft-filter').props.onKeyDown({ key: 'Escape', nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
      render();
    },
  };
  return view;
}

async function expand(view) {
  view.click('docs');
  await view.settle();
  view.click('docs/deep');
  await view.settle();
  view.click('docs/deep/current.txt');
  await view.settle();
}

test('ordinary tree remount re-lists only surviving expanded branches and keeps selection and scroll', async () => {
  const view = fixture();
  await view.mount();
  await expand(view);
  assert.equal(view.opens.length, 1);
  view.scroll(137);
  view.data.docs = [file('docs/deep', true), file('docs/new.txt'), file('docs/hidden', true)];
  view.requests.length = 0;

  await view.mount();
  assert.deepEqual(view.requests.map(request => request[1]), ['.', 'docs', 'docs/deep']);
  assert.match(view.row('docs/deep/current.txt').props.className, /is-on/);
  assert.ok(view.row('docs/new.txt'));
  assert.equal(view.row('docs/old.txt'), undefined);
  assert.equal(view.top, 137);
  assert.deepEqual(view.focus, []);
  assert.deepEqual(view.opens, ['docs/deep/current.txt']);
});

test('permission read errors are retryable, but a deleted directory is discarded after verification', async () => {
  const view = fixture();
  await view.mount();
  await expand(view);
  view.data.docs = error;
  view.requests.length = 0;
  await view.mount();
  assert.deepEqual(view.requests.map(request => request[1]), ['.', 'docs']);
  assert.equal(view.row('docs/deep/current.txt'), undefined);

  view.data.docs = [file('docs/deep', true)];
  view.retry();
  await view.settle();
  assert.match(view.row('docs/deep/current.txt').props.className, /is-on/);
  assert.equal(view.requests.at(-1)[1], 'docs/deep');

  const initial = view.data['.'];
  view.data['.'] = initial.filter(entry => entry.path !== 'docs');
  view.requests.length = 0;
  await view.mount();
  assert.deepEqual(view.requests.map(request => request[1]), ['.']);
  view.data['.'] = initial;
  await view.mount();
  assert.equal(view.row('docs').props['aria-expanded'], false);
  view.click('docs');
  await view.settle();
  assert.equal(view.row('docs/deep').props['aria-expanded'], false);
  view.click('docs/deep');
  await view.settle();
  assert.doesNotMatch(view.row('docs/deep/current.txt').props.className, /is-on/);
});

test('workspace, panel/host and quick picker lifetimes are distinct; abandoned restoration stops reading', async () => {
  const view = fixture();
  await view.mount();
  await expand(view);
  view.scroll(80);

  const release = view.pause('docs');
  view.requests.length = 0;
  await view.mount();
  assert.deepEqual(view.requests.map(request => request[1]), ['.', 'docs']);
  await view.mount(browseKey, 'D:/fixture-b');
  release();
  await view.settle();
  assert.deepEqual(view.requests.map(request => request.slice(0, 2)), [
    ['D:/fixture-a', '.'], ['D:/fixture-a', 'docs'], ['D:/fixture-b', '.'],
  ]);
  assert.equal(view.row('docs').props['aria-expanded'], false);
  assert.equal(view.top, 0);

  const other = JSON.stringify(['floating', 'panel-a', 101, 'drawer', 'files']);
  await view.mount(other);
  assert.equal(view.row('docs').props['aria-expanded'], false);
  await view.mount(browseKey, 'D:/fixture-a', true);
  assert.equal(view.row('docs'), undefined);
  assert.equal(view.settingsPortal().props.value, '');
  await view.mount();
  assert.match(view.row('docs/deep/current.txt').props.className, /is-on/);
  assert.equal(view.top, 80);
});

test('collapsing an ancestor stops in-flight restoration from entering newly hidden descendants', async () => {
  const view = fixture();
  view.data['docs/deep'].push(file('docs/deep/leaf', true));
  await view.mount();
  await expand(view);
  view.click('docs/deep/leaf');
  await view.settle();

  const release = view.pause('docs/deep');
  view.requests.length = 0;
  await view.mount();
  assert.deepEqual(view.requests.map(request => request[1]), ['.', 'docs', 'docs/deep']);
  view.click('docs');
  release();
  await view.settle();
  assert.deepEqual(view.requests.map(request => request[1]), ['.', 'docs', 'docs/deep']);
  view.click('docs');
  await view.settle();
  assert.equal(view.requests.at(-1)[1], 'docs/deep/leaf');
});

test('leaving the ordinary filter brings back browsing scroll, without reading unopened path names', async () => {
  const view = fixture();
  view.data['.'].push(file('constructor', true), file('__proto__', true));
  await view.mount();
  assert.deepEqual(view.requests.map(request => request[1]), ['.']);
  view.click('__proto__');
  await view.settle();
  assert.equal(view.row('__proto__').props['aria-expanded'], true);
  assert.equal(view.requests.at(-1)[1], '__proto__');

  await expand(view);
  view.wheel();
  view.scroll(137);
  view.filter('match');
  view.scroll(0);
  view.clearFilter();
  assert.equal(view.top, 137);
});

test('root loading and an empty workspace are distinct, while refresh retains old rows', async () => {
  const view = fixture();
  const entries = view.data['.'];
  view.data['.'] = [];
  const first = view.pause('.');
  await view.mount();
  assert.deepEqual(view.emptyStates(), [['读取中…', 'status']]);
  first();
  await view.settle();
  assert.deepEqual(view.emptyStates(), [['工作区暂无可显示的文件', 'status']]);

  view.data['.'] = entries;
  await view.mount();
  assert.ok(view.row('docs'));
  const duringRefresh = view.pause('.');
  view.data['.'] = [];
  view.refresh();
  await view.settle();
  assert.ok(view.row('docs'));
  assert.deepEqual(view.emptyStates(), []);
  duringRefresh();
  await view.settle();
  assert.deepEqual(view.emptyStates(), [['工作区暂无可显示的文件', 'status']]);

  await view.mount(browseKey, 'D:/fixture-a', true);
  assert.deepEqual(view.emptyStates(), []);
});

test('an expanded directory shows a quiet empty note only after its list arrives', async () => {
  const view = fixture();
  view.data.docs = [];
  await view.mount();
  const release = view.pause('docs');
  view.click('docs');
  await view.settle();
  assert.deepEqual(view.emptyStates(), []);
  release();
  await view.settle();
  assert.deepEqual(view.emptyStates(), [['文件夹为空', undefined]]);
  view.click('docs');
  assert.deepEqual(view.emptyStates(), []);
});

for (const dir of ['.', 'docs']) {
  test('copy during refresh uses the newest ' + dir + ' listing without hiding expanded rows', async () => {
    const view = fixture();
    await view.mount();
    await expand(view);
    view.requests.length = 0;
    const child = dir === '.' ? 'docs' : 'docs/deep';
    const copiedFile = dir === '.' ? 'copy.txt' : 'docs/copy.txt';
    const before = view.data[dir];
    view.data[dir] = before.filter(entry => entry.path !== child);
    const stale = view.pause(dir);
    view.refresh();
    await view.settle();
    assert.ok(view.isRefreshing());

    view.data[dir] = [...before, file(copiedFile)];
    view.data['docs/deep'] = [file('docs/deep/current.txt'), file('docs/deep/fresh.txt')];
    const latest = view.pause(dir);
    view.copyCreated(dir);
    await view.settle();
    assert.ok(view.row('docs/deep/current.txt'), 'still shows the previous tree while both requests are pending');
    assert.equal(view.row(copiedFile), undefined);

    latest();
    await view.settle();
    assert.equal(view.isRefreshing(), false, 'refresh finishes without waiting for the obsolete response');
    assert.ok(view.row(copiedFile));
    assert.ok(view.row('docs/deep/fresh.txt'));
    assert.deepEqual(view.requests.map(([, dir]) => dir),
      dir === '.' ? ['.', '.', 'docs', 'docs/deep'] : ['.', 'docs', 'docs', 'docs/deep']);

    stale();
    await view.settle();
    assert.ok(view.row(copiedFile));
    assert.ok(view.row('docs/deep/fresh.txt'));
  });
}
