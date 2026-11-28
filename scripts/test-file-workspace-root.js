'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function load(relative, modules) {
  const filename = path.resolve(__dirname, '../src/renderer', relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, require: name => modules[name] ?? {}, window: {}, console }, { filename });
  return exports;
}
const turn = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function snapshot(workspace, title = 'Conversation') {
  return { workspace, panels: { p: { id: 'p', title, chat: [] } } };
}

function fixture(mode = 'desktop') {
  const first = deferred();
  const legacy = deferred();
  let publish, append, rootRequests = 0, getRequests = 0, stateSubscriptions = 0;
  let active;
  const opened = [];
  const openedFiles = [];
  const api = {
    panel: { async openFile(path, from) { openedFiles.push([path, from]); return true; } },
    fs: {
      root() { rootRequests++; return legacy.promise; },
    },
    ...(mode === 'weak' ? {} : {
      workspace: {
        get() { getRequests++; return first.promise; },
        onState(callback) { stateSubscriptions++; publish = callback; },
      },
      chat: { onMessage(callback) { append = callback; } },
    }),
  };
  function slot() { return active.slots[active.index++] ??= {}; }
  const react = {
    Fragment: Symbol(),
    memo: value => value,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useMemo: make => make(),
    useCallback: callback => callback,
    useRef(value) { return slot().ref ??= { current: value }; },
    useState(initial) {
      const state = slot(), owner = active;
      if (!Object.hasOwn(state, 'value')) state.value = typeof initial === 'function' ? initial() : initial;
      return [state.value, change => {
        const next = typeof change === 'function' ? change(state.value) : change;
        if (!Object.is(next, state.value)) owner.updates++;
        state.value = next;
      }];
    },
    useEffect(run) {
      const state = slot();
      if (state.effect) return;
      state.effect = true;
      active.effects.push(run);
    },
    useSyncExternalStore(subscribe, read) {
      const state = slot(), owner = active;
      const current = read();
      if (state.subscribe !== subscribe) {
        state.subscribe = subscribe;
        active.effects.push(() => {
          state.cleanup?.();
          let previous = current;
          state.cleanup = subscribe(() => {
            const next = read();
            if (!Object.is(next, previous)) owner.updates++;
            previous = next;
          });
        });
      }
      return current;
    },
  };
  const store = load('core/useWorkspace.ts', { './api': { api }, react });
  const files = load('ui/file-open.ts', { '../core/api': { api }, '../core/useWorkspace': store, react });
  const t = value => value;
  const { Message } = load('panel/chat/Message.tsx', {
    react,
    '../../ui/file-open': files,
    '../../core/useWorkspace': store,
    './format': { shotUrl: files.fileUrl },
    './ShotActions': { ShotActions: 'fixture-image-actions' },
    './display-mentions': { stripDisplayedMentionTags: text => text },
    './message-edit-drafts': load('panel/chat/message-edit-drafts.ts', { react }),
    '../../ui/theme': { getToolStepMode: () => 'expanded' },
    '../../ui/image-open': { imageTriggerProps: path => ({ onClick: () => opened.push(path) }) },
    '../../ui/markdown': { renderMarkdown: text => text },
    '../../core/i18n': { useLang: () => ({ t }), t },
  });

  function mount(draw) {
    const instance = { slots: [], updates: 0 };
    const render = () => {
      active = instance;
      instance.index = 0;
      instance.effects = [];
      const tree = draw();
      for (const effect of instance.effects) effect();
      return tree;
    };
    render();
    return { render, updates: () => instance.updates };
  }
  function elementIn(node, type) {
    if (Array.isArray(node)) return node.map(child => elementIn(child, type)).find(Boolean);
    if (node?.type === type) return node;
    return node?.props ? elementIn(node.props.children, type) : undefined;
  }
  function toolImage(relative) {
    const tool = mount(() => Message({ role: 'tool', id: 'm', panel: { id: 'p' },
      at: 0, content: 'view ' + relative + '\nDone' }));
    return { image: () => elementIn(tool.render(), 'img'), updates: tool.updates };
  }
  if (mode !== 'weak') store.workspaceNow();

  return {
    files, first, legacy, opened, openedFiles,
    rootReads: () => rootRequests,
    subscriptions: () => [getRequests, stateSubscriptions],
    publish: state => publish(state),
    append: message => append({ panelId: 'p', message }),
    ordinaryReply: () => mount(() => Message({
      role: 'assistant', id: 'reply', panel: { id: 'p' }, at: 0, content: 'Ordinary reply',
    })),
    toolImage,
    attachedImage() {
      const message = mount(() => Message({
        role: 'assistant', id: 'reply', panel: { id: 'p' }, at: 0, content: '作品', images: ['renders/photo.png'],
      }));
      return () => elementIn(message.render(), 'fixture-image-actions').props;
    },
    useRoot: () => mount(() => files.useWorkspaceRoot()),
  };
}

test('Windows chat image actions use the same workspace identity as the metadata provider', () => {
  const window = fixture();
  const current = window.attachedImage();
  for (const workspace of ['D:\\Art\\First', 'D:\\Art\\Second']) {
    window.publish(snapshot(workspace));
    assert.equal(current().workspace, workspace);
    assert.equal(current().path, 'renders/photo.png');
    assert.equal(window.files.toAbs('renders/photo.png'), workspace.replaceAll('\\', '/') + '/renders/photo.png');
  }
  assert.equal(window.rootReads(), 0);
});

test('the same tool screenshot follows current workspace, with no update on unrelated broadcasts', async () => {
  const window = fixture();
  const shot = window.toolImage('shots/capture.png');
  const reply = window.ordinaryReply();
  window.first.resolve(snapshot('C:\\Projects\\A'));
  window.legacy.resolve('C:\\Projects\\A');
  await turn();
  assert.equal(shot.image().props.src, 'file:///C:/Projects/A/shots/capture.png');
  const count = shot.updates();
  const replyCount = reply.updates();
  window.publish(snapshot('C:\\Projects\\A', 'New title unrelated to this screenshot'));
  window.append({ id: 'new', role: 'user' });
  assert.equal(shot.updates(), count);
  assert.equal(reply.updates(), replyCount);

  window.publish(snapshot('C:\\Projects\\B'));
  assert.equal(shot.image().props.src, 'file:///C:/Projects/B/shots/capture.png');
  shot.image().props.onClick();
  assert.deepEqual(window.opened, ['C:/Projects/B/shots/capture.png']);
  window.publish(snapshot(''));
  assert.equal(shot.image(), undefined);
  assert.deepEqual(window.subscriptions(), [1, 1]);
});

test('startup does not display unresolved relative images or accept older root replies after a broadcast', async () => {
  const window = fixture();
  const shot = window.toolImage('capture.png');
  assert.equal(shot.image(), undefined);
  window.publish(snapshot('/new'));
  assert.equal(shot.image().props.src, 'file:///new/capture.png');
  window.first.resolve(snapshot('/old'));
  window.legacy.resolve('/old');
  await turn();
  assert.equal(shot.image().props.src, 'file:///new/capture.png');
  assert.equal(window.rootReads(), 0);
});

test('an fs-only bridge shares one pending fallback read, and absolute images need no workspace', async () => {
  const window = fixture('weak');
  const first = window.useRoot(), second = window.useRoot();
  const relative = window.toolImage('capture.png');
  const absolute = window.toolImage('/other/capture.png');
  assert.equal(relative.image(), undefined);
  assert.equal(absolute.image().props.src, 'file:///other/capture.png');
  window.legacy.resolve('D:\\');
  await turn();
  assert.equal(first.render(), 'D:/');
  assert.equal(second.render(), 'D:/');
  assert.equal(relative.image().props.src, 'file:///D:/capture.png');
  assert.equal(window.rootReads(), 1);
});

test('an early relative file click waits for the first workspace root and keeps its source', async () => {
  for (const delivery of ['initial', 'broadcast']) {
    const window = fixture();
    const opening = window.files.openPath('docs/readme.md', 'p');
    await turn();
    assert.deepEqual(window.openedFiles, []);
    if (delivery === 'initial') window.first.resolve(snapshot('/actual'));
    else window.publish(snapshot('/actual'));
    await turn();
    assert.deepEqual(window.openedFiles, [['/actual/docs/readme.md', 'p']]);
    assert.equal(await opening, true);
    assert.equal(window.rootReads(), 0);
    if (delivery === 'broadcast') window.first.resolve(snapshot('/stale'));
  }
});

test('relative joins preserve POSIX and drive roots, UNC paths, and explicit empty bases', () => {
  const { toAbs } = fixture('weak').files;
  assert.equal(toAbs('./shot.png', '/'), '/shot.png');
  assert.equal(toAbs('./shot.png', 'D:\\'), 'D:/shot.png');
  assert.equal(toAbs('shot.png', '\\\\nas\\share\\'), '//nas/share/shot.png');
  assert.equal(toAbs('/tmp/shot.png', ''), '/tmp/shot.png');
  assert.equal(toAbs('shot.png', ''), '');
  assert.equal(toAbs('', '/tmp'), '');
});
