const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const ts = require('typescript');

require.extensions['.ts'] = require.extensions['.tsx'] = (mod, file) => mod._compile(
  ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText,
  file,
);

const snapshot = {
  workspace: 'D:/test',
  panels: {
    first: { id: 'first', kind: 'chat' },
    second: { id: 'second', kind: 'chat' },
    files: { id: 'files', kind: 'files' },
  },
};
global.document = { documentElement: { dataset: {} } };
global.window = { ensoul: {
  workspace: { get: async () => snapshot, onState: () => {} },
  chat: { onMessage: () => {} },
  fs: { resolve() {}, list() {} },
  panel: { patch() {}, openFile() {}, create() {}, activate() {}, focus() {} },
} };

const { api } = require('../src/renderer/core/api.ts');
const { workspaceNow } = require('../src/renderer/core/useWorkspace.ts');
const { markActivePanel } = require('../src/renderer/ui/active-panel.ts');
const { fileUrl, openInViewer, openListedPath, openPath } = require('../src/renderer/ui/file-open.ts');
const { panelType, registerPanelType, unregisterPanelType } = require('../src/renderer/panel/registry.tsx');

test('图片文件地址保留 Windows 网络共享、盘符和 POSIX 根目录', () => {
  const { fileURLToPath } = require('node:url');
  for (const [windows, file] of [
    [true, String.raw`\\nas\资料\图 #20%.png`],
    [true, String.raw`C:\素材\图 #20%.png`],
    [false, '/tmp/图 #20%?.png'],
  ]) {
    const url = fileUrl(file);
    assert.equal(fileURLToPath(url, { windows }), file);
  }
});

function pauseFirstResolve(t) {
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  const patches = [];
  const opened = [];
  const resolved = [];
  t.mock.method(api.fs, 'resolve', (rel, panelId) => {
    resolved.push([rel, panelId]);
    if (resolved.length === 1) return pending;
    return Promise.resolve({ path: rel, exists: true });
  });
  t.mock.method(api.panel, 'patch', async (id, patch) => {
    patches.push([id, patch.sideFile]);
    return { ...snapshot.panels[id], ...patch };
  });
  t.mock.method(api.panel, 'openFile', async (rel, panelId) => { opened.push([rel, panelId]); return true; });
  return {
    patches, opened, resolved,
    complete: path => resume({ path, exists: true }),
  };
}

async function loadWorkspace() {
  workspaceNow();
  await api.workspace.get();
  assert.equal(workspaceNow(), snapshot);
}

test('路径解析期间移到另一块会话，预览仍在点击时的会话打开', async t => {
  await loadWorkspace();
  const flow = pauseFirstResolve(t);
  markActivePanel('first');
  const open = openPath('note.md');
  assert.deepEqual(flow.resolved, [['note.md', 'first']]);
  markActivePanel('second');
  flow.complete('D:/test/note.md');
  assert.equal(await open, true);
  assert.deepEqual(flow.patches, [['first', 'D:/test/note.md']]);
});

test('显式来源是文件面板时，媒体回退仍使用该面板的权限', async t => {
  await loadWorkspace();
  assert.equal(panelType('file-preview'), undefined);
  const flow = pauseFirstResolve(t);
  markActivePanel('first');
  const open = openPath('clip.mp4', 'files');
  markActivePanel('second');
  flow.complete('D:/test/clip.mp4');
  assert.equal(await open, true);
  assert.deepEqual(flow.opened, [['D:/test/clip.mp4', 'files']]);
  assert.deepEqual(flow.resolved, [['clip.mp4', 'files']]);
  assert.deepEqual(flow.patches, []);
});

test('直接在查看器打开时也捕获最初的来源面板', async t => {
  await loadWorkspace();
  const flow = pauseFirstResolve(t);
  markActivePanel('first');
  const open = openInViewer('note.md');
  markActivePanel('second');
  flow.complete('D:/test/note.md');
  assert.equal(await open, true);
  assert.deepEqual(flow.opened, [['D:/test/note.md', 'first']]);
  assert.deepEqual(flow.resolved, [['note.md', 'first']]);
});

function viewerFixture(t, existing = false) {
  registerPanelType({ kind: 'file-preview', label: 'Viewer fixture', create: () => ({ kind: 'file-preview' }), body: () => null });
  if (existing) snapshot.panels.viewer = { id: 'viewer', kind: 'file-preview' };
  t.after(() => {
    delete snapshot.panels.viewer;
    unregisterPanelType('file-preview');
  });
  t.mock.method(api.fs, 'resolve', async () => ({ path: 'D:/test/clip.mp4', exists: true }));
}

test('侧栏拒绝写入时重新走文本打开，只有回退真实成功才报告打开', async t => {
  await loadWorkspace();
  const opened = [];
  t.mock.method(api.fs, 'resolve', async () => ({ path: 'D:/test/note.md', exists: true }));
  t.mock.method(api.panel, 'patch', async () => null);
  t.mock.method(api.panel, 'openFile', async (file, from) => {
    opened.push([file, from]);
    return opened.length === 2;
  });
  assert.equal(await openListedPath('note.md', 'first'), false);
  assert.equal(await openListedPath('note.md', 'first'), true);
  assert.deepEqual(opened, [['D:/test/note.md', 'first'], ['D:/test/note.md', 'first']]);
});

test('已从文件列表消失的文件不会制造空的预览页', async t => {
  await loadWorkspace();
  const resolved = [];
  t.mock.method(api.fs, 'resolve', async (file, from, options) => {
    resolved.push([file, from, options]);
    return { path: 'D:/test/gone.png', exists: false };
  });
  t.mock.method(api.panel, 'patch', async () => ({ id: 'first' }));
  t.mock.method(api.panel, 'openFile', async () => true);
  assert.equal(await openListedPath('gone.png', 'first'), false);
  assert.deepEqual(resolved, [['gone.png', 'first', { literal: true }]]);
  assert.equal(api.panel.patch.mock.calls.length, 0);
  assert.equal(api.panel.openFile.mock.calls.length, 0);
});

test('查看器已存在时必须更新成功且激活成功，失败不冒充打开', async t => {
  await loadWorkspace();
  viewerFixture(t, true);
  let updated = false;
  let activated = false;
  t.mock.method(api.panel, 'patch', async (id, change) => updated ? { id, ...change } : null);
  t.mock.method(api.panel, 'activate', async () => activated);
  assert.equal(await openListedPath('clip.mp4', 'files'), false);
  assert.equal(api.panel.activate.mock.calls.length, 0);
  updated = true;
  assert.equal(await openListedPath('clip.mp4', 'files'), false);
  activated = true;
  assert.equal(await openListedPath('clip.mp4', 'files'), true);
  assert.equal(api.panel.activate.mock.calls.length, 2);
});

test('等查看器回执时切换工作区，旧请求不会激活查看器', async t => {
  await loadWorkspace();
  viewerFixture(t, true);
  let release;
  let active = true;
  t.mock.method(api.panel, 'patch', () => new Promise(resolve => { release = resolve; }));
  t.mock.method(api.panel, 'activate', async () => true);
  const opening = openListedPath('clip.mp4', 'files', () => active);
  await new Promise(setImmediate);
  assert.equal(typeof release, 'function');
  active = false;
  release({ id: 'viewer', file: 'D:/test/clip.mp4' });
  assert.equal(await opening, false);
  assert.equal(api.panel.activate.mock.calls.length, 0);
});

test('新查看器必须收到实际面板，旧接口无结果时不会报告成功', async t => {
  await loadWorkspace();
  viewerFixture(t);
  let create = false;
  t.mock.method(api.panel, 'create', async partial => create ? { ...partial, id: 'new-viewer' } : null);
  assert.equal(await openListedPath('clip.mp4', 'files'), false);
  create = true;
  assert.equal(await openListedPath('clip.mp4', 'files'), true);
});

test('明确拒绝或缺失不打开文件，近期项只移除有权威失败且仍有效的条目', async t => {
  await loadWorkspace();
  let state = { path: 'D:/test/no.md', exists: false, error: '越出工作区' };
  let removed = 0;
  t.mock.method(api.fs, 'resolve', async () => {
    if (state instanceof Error) throw state;
    return state;
  });
  t.mock.method(api.panel, 'patch', async (id, patch) => ({ id, ...patch }));
  t.mock.method(api.panel, 'openFile', async () => true);

  assert.equal(await openPath('no.md', 'first'), false);
  assert.equal(await openListedPath('no.md', 'first', () => false, () => removed++), false);
  assert.equal(removed, 0);
  assert.equal(await openListedPath('no.md', 'first', () => true, () => removed++), false);
  assert.equal(removed, 1);
  state = new Error("No handler registered for 'fs:resolve'");
  assert.equal(await openListedPath('no.md', 'first', () => true, () => removed++), false);
  assert.equal(removed, 1);
  assert.equal(api.panel.patch.mock.calls.length, 0);
  assert.equal(api.panel.openFile.mock.calls.length, 0);
});

test('不能只根据同一面板 ID 判定侧栏文件页已打开', async t => {
  await loadWorkspace();
  t.mock.method(api.fs, 'resolve', async () => ({ path: 'D:/test/wrong-tab.md', exists: true }));
  t.mock.method(api.panel, 'patch', async id => ({ id, sideView: 'terminal' }));
  t.mock.method(api.panel, 'openFile', async () => false);
  assert.equal(await openListedPath('wrong-tab.md', 'first'), false);
  assert.equal(api.panel.openFile.mock.calls.length, 1);
});

test('文本打开失败或私密会话不进近期，成功使用解析出的工作区内规范文件', async t => {
  await loadWorkspace();
  const { recentFiles } = require('../src/renderer/ui/recent-files.ts');
  let path = 'D:/test/history-failed.md';
  let readable = false;
  t.mock.method(api.fs, 'resolve', async () => ({ path, exists: true }));
  t.mock.method(api.panel, 'openFile', async () => readable);
  assert.equal(await openListedPath('alias.md', 'files'), false);
  assert.ok(!recentFiles(snapshot.workspace).some(file => file.path === 'history-failed.md'));

  readable = true;
  path = 'D:/test/history-public.md';
  assert.equal(await openListedPath('alias.md', 'files'), true);
  assert.equal(recentFiles(snapshot.workspace)[0]?.path, 'history-public.md');
  path = 'D:/test/history-private.md';
  snapshot.panels.files.privacy = true;
  t.after(() => { delete snapshot.panels.files.privacy; });
  assert.equal(await openListedPath('alias.md', 'files'), true);
  assert.ok(!recentFiles(snapshot.workspace).some(file => file.path === 'history-private.md'));
});

test('引用行号等打开回执和正文都到齐，私密会话也定位，一次点击只定位一次', async t => {
  await loadWorkspace();
  const { observeSideTextRead } = require('../src/renderer/ui/file-open.ts');
  const { recentFiles } = require('../src/renderer/ui/recent-files.ts');
  const abs = 'D:/test/private-lines.ts';
  const lines = [];
  snapshot.panels.first.privacy = true;
  t.after(() => { delete snapshot.panels.first.privacy; });
  t.mock.method(api.fs, 'resolve', async () => ({ path: abs, exists: true }));
  let finishPatch;
  t.mock.method(api.panel, 'patch', (id, patch) => new Promise(resolve => { finishPatch = () => resolve({ id, ...patch }); }));
  const first = openPath('private-lines.ts', 'first', 42);
  await new Promise(setImmediate);
  const stop = observeSideTextRead(snapshot.workspace, 'first', abs, line => lines.push(line));
  assert.deepEqual(lines, []);
  finishPatch();
  assert.equal(await first, true);
  assert.deepEqual(lines, [42]);
  stop();
  const second = openPath('private-lines.ts', 'first', 8);
  await new Promise(setImmediate);
  finishPatch();
  assert.equal(await second, true);
  const wrong = observeSideTextRead(snapshot.workspace, 'first', 'D:/test/other.ts', line => lines.push(line));
  wrong();
  const ready = observeSideTextRead(snapshot.workspace, 'first', abs, line => lines.push(line));
  ready();
  const remount = observeSideTextRead(snapshot.workspace, 'first', abs, line => lines.push(line));
  remount();
  assert.deepEqual(lines, [42, 8]);
  assert.ok(!recentFiles(snapshot.workspace).some(file => file.path === 'private-lines.ts'));
});

test('同一文件连点两处时，只应用最新行号，旧回执不会重新滚动或另开文件', async t => {
  await loadWorkspace();
  const { observeSideTextRead } = require('../src/renderer/ui/file-open.ts');
  const abs = 'D:/test/visible.ts';
  const lines = [], replies = [], editors = [];
  t.mock.method(api.fs, 'resolve', async () => ({ path: abs, exists: true }));
  t.mock.method(api.panel, 'openFile', async (...args) => { editors.push(args); return true; });
  t.mock.method(api.panel, 'patch', (id, patch) => new Promise(done => { replies.push(() => done({ id, ...patch })); }));
  const stop = observeSideTextRead(snapshot.workspace, 'first', abs, line => lines.push(line));
  t.after(stop);
  const older = openPath('visible.ts', 'first', 3);
  await new Promise(setImmediate);
  const newer = openPath('visible.ts', 'first', 90);
  await new Promise(setImmediate);
  assert.equal(replies.length, 2);
  replies[1]();
  assert.equal(await newer, true);
  replies[0]();
  assert.equal(await older, false);
  assert.deepEqual(lines, [90]);
  assert.deepEqual(editors, []);
});

test('连点源文件引用时，迟到的路径解析不能抢回右栏和行号', async t => {
  await loadWorkspace();
  const { observeSideTextRead } = require('../src/renderer/ui/file-open.ts');
  let release;
  const patched = [], lines = [];
  t.mock.method(api.fs, 'resolve', file => file === 'old.ts'
    ? new Promise(resolve => { release = () => resolve({ path: 'D:/test/old.ts', exists: true }); })
    : Promise.resolve({ path: 'D:/test/new.ts', exists: true }));
  t.mock.method(api.panel, 'patch', async (id, patch) => { patched.push(patch.sideFile); return { id, ...patch }; });
  const first = openPath('old.ts', 'first', 20);
  assert.equal(await openPath('new.ts', 'first', 7), true);
  release();
  assert.equal(await first, false);
  assert.deepEqual(patched, ['D:/test/new.ts']);
  const stop = observeSideTextRead(snapshot.workspace, 'first', 'D:/test/new.ts', line => lines.push(line));
  stop();
  assert.deepEqual(lines, [7]);
});

test('侧栏打开页签不用等文本读取，读失败不记近期，成功重试才记', async t => {
  await loadWorkspace();
  const { recentFiles } = require('../src/renderer/ui/recent-files.ts');
  const { observeSideTextRead } = require('../src/renderer/ui/file-open.ts');
  const abs = 'D:/test/history-side.md';
  let overlayOpen = true;
  t.mock.method(api.fs, 'resolve', async () => ({ path: abs, exists: true }));
  t.mock.method(api.panel, 'patch', async (id, patch) => ({ id, ...patch }));

  assert.equal(await openListedPath('history-side.md', 'first', () => overlayOpen), true);
  overlayOpen = false;
  assert.ok(!recentFiles(snapshot.workspace).some(file => file.path === 'history-side.md'));
  const stop = observeSideTextRead(snapshot.workspace, 'first', abs);
  assert.equal(recentFiles(snapshot.workspace)[0]?.path, 'history-side.md');
  stop();
});

test('主进程文本页保留错误展示，但权限和读取失败回执为 false', () => {
  const vm = require('node:vm');
  const path = require('node:path');
  const filename = path.resolve(__dirname, '../src/main/file-ipc.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  let document;
  const opened = [];
  const readers = {
    readTextVersioned: () => document,
    runAsPanel: (_source, read) => read(),
  };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: name => name === './fsapi' ? readers : name === '../shared/file-version' ? {} : require(name),
  }, { filename });
  const handlers = new Map();
  let refreshed = 0;
  exports.registerFileIpc({ handle: (channel, handle) => handlers.set(channel, handle) }, {
    openFile: (...args) => opened.push(args),
    refresh: () => { refreshed++; },
  });
  const open = handlers.get('panel:openFile');
  for (const error of ['EACCES', 'ENOENT', undefined]) {
    document = { text: error ?? '正文', version: { hash: error ? '' : 'saved' }, error };
    assert.equal(open(null, 'README.md', 'files'), error === undefined);
    assert.deepEqual(opened.at(-1), ['README.md', document.text, document.version]);
  }
  assert.equal(refreshed, 3);
});


test('侧栏读取完成早于打开回执时仍记录，转私密的悬挂请求不记录', async t => {
  await loadWorkspace();
  const { recentFiles } = require('../src/renderer/ui/recent-files.ts');
  const { observeSideTextRead } = require('../src/renderer/ui/file-open.ts');
  let path = 'D:/test/early-read.md';
  let finish;
  t.mock.method(api.fs, 'resolve', async () => ({ path, exists: true }));
  t.mock.method(api.panel, 'patch', (id, patch) => new Promise(resolve => {
    finish = () => resolve({ id, ...patch });
  }));

  const opening = openListedPath('early-read.md', 'first');
  await new Promise(setImmediate);
  const stop = observeSideTextRead(snapshot.workspace, 'first', path);
  assert.ok(!recentFiles(snapshot.workspace).some(file => file.path === 'early-read.md'));
  finish();
  assert.equal(await opening, true);
  assert.equal(recentFiles(snapshot.workspace)[0]?.path, 'early-read.md');
  stop();

  path = 'D:/test/late-private.md';
  const privateOpening = openListedPath('late-private.md', 'first');
  await new Promise(setImmediate);
  finish();
  assert.equal(await privateOpening, true);
  snapshot.panels.first.privacy = true;
  const stopPrivate = observeSideTextRead(snapshot.workspace, 'first', path);
  stopPrivate();
  delete snapshot.panels.first.privacy;
  assert.ok(!recentFiles(snapshot.workspace).some(file => file.path === 'late-private.md'));
});
