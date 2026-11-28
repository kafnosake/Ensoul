'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-workspace-open-'));
const originalCwd = process.cwd();
isolateTestProfile(box);
process.chdir(box);
test.after(() => {
  process.chdir(originalCwd);
  fs.rmSync(box, { recursive: true, force: true });
});
const data = path.join(box, 'data');
const current = path.join(box, 'current');
fs.mkdirSync(data);
fs.mkdirSync(current);
process.env.ENSOUL_WORKSPACE = current;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getPath: () => data, getAppPath: () => path.resolve(__dirname, '..'), getVersion: () => 'test' },
} };
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);
const { WorkspaceMigration } = require('../src/main/workspace-migration.ts');
const { migrateRuntimeData } = require('../src/main/storage.ts');
const { migrateWorkspaceState } = require('../src/main/migrate.ts');
const { requireWorkspaceDirectory, setWorkspaceRoot, workspaceRoot, readTextVersioned } = require('../src/main/fsapi.ts');
const { t } = require('../src/shared/i18n.ts');

const source = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8');
const begin = source.indexOf('  const openWorkspace = ');
const end = source.indexOf("  ipcMain.handle('ws:open'", begin);
assert.ok(begin >= 0 && end > begin, 'load the native workspace selection handlers');
const snippet = source.slice(begin, source.indexOf('\n', end));
const { outputText } = ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
const install = new Function('workspaceMigration', 'setFsRoot', 'workspaceRoot', 'busyCount', 'store',
  'readTextVersioned', 'tasks', 'loadPlugins', 'refresh', 'ipcMain', 'HOST', 't', 'path', outputText);

function fixture({ migrate = migrateRuntimeData, pick = async () => ({ canceled: true }) } = {}) {
  setWorkspaceRoot(current);
  const trace = [];
  const reports = [];
  const handlers = new Map();
  let stored = current;
  const workspaceMigration = new WorkspaceMigration({
    migrateLegacy(dir) { trace.push(['legacy', dir]); migrateWorkspaceState(dir); },
    prepare(dir) { trace.push(['prepare', dir]); },
    async migrate(dir) {
      trace.push(['migrate', dir]);
      const report = await migrate(dir);
      reports.push(report.reportFile);
      return report;
    },
  });
  const store = {
    setWorkspaceRoot(root) { stored = root; trace.push(['activate', root]); },
    syncCraftFiles() { trace.push(['syncCrafts']); },
    refreshFailedFiles() { trace.push(['refreshFiles']); },
    disabledPlugins: () => [],
  };
  install(workspaceMigration, setWorkspaceRoot, workspaceRoot, () => 0, store,
    readTextVersioned, { recover() { trace.push(['recover']); } }, () => trace.push(['plugins']),
    () => trace.push(['refresh']), { handle: (name, fn) => handlers.set(name, fn) }, { pickOpenFile: pick }, t, path);
  return {
    trace, reports, active: () => [workspaceRoot(), stored],
    invoke: (name, ...args) => handlers.get(name)({ mockWindow: 1 }, ...args),
  };
}

const missing = path.join(box, 'mistyped-recents', 'not-there');
const file = path.join(box, 'not-a-directory.txt');
fs.writeFileSync(file, 'fixture');

for (const [testName, channel, requested, message] of [
  ['nonexistent recent entry', 'ws:open', missing, /找不到工作区目录.*not-there|workspace.*not-there/i],
  ['regular file from settings', 'settings:setWorkspace', file, /不是目录.*not-a-directory|not a directory.*not-a-directory/i],
  ['empty path', 'ws:open', '', /请输入工作区目录|enter a workspace/i],
  ['whitespace-only path', 'settings:setWorkspace', '  \t', /请输入工作区目录|enter a workspace/i],
]) {
  test(testName + ' leaves the workspace and migration untouched', async () => {
    const view = fixture();
    let failure;
    try { await view.invoke(channel, requested); } catch (error) { failure = error; }
    assert.equal(view.trace.length, 0, 'no plugin preparation, migration or root change: ' + JSON.stringify(view.trace));
    assert.ok(failure, 'the caller receives a readable error');
    assert.match(failure.message, message);
    assert.deepEqual(view.active(), [current, current]);
    assert.deepEqual(view.reports, []);
    assert.equal(fs.existsSync(missing), false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'fixture');
  });
}

test('relative valid paths migrate exactly once and a normalized spelling of the active directory is a no-op', async () => {
  const project = path.join(box, 'valid project');
  fs.mkdirSync(project);
  const view = fixture();
  const relative = path.relative(process.cwd(), project);
  assert.equal(path.isAbsolute(relative), false);
  assert.equal(await view.invoke('ws:open', relative), project);
  assert.deepEqual(view.active(), [project, project]);
  assert.deepEqual(view.trace.slice(0, 4), [['legacy', project], ['prepare', project], ['migrate', project], ['activate', project]]);
  assert.equal(view.reports.length, 1);
  assert.equal(fs.existsSync(view.reports[0]), true);
  const before = view.trace.slice();
  assert.equal(await view.invoke('settings:setWorkspace', project + path.sep + '.'), project);
  assert.deepEqual(view.trace, before);
});

test('a directory removed during migration is rejected before committing or reloading plugins', async () => {
  const disappearing = path.join(box, 'disappearing');
  fs.mkdirSync(disappearing);
  const view = fixture({ migrate: async dir => {
    const report = await migrateRuntimeData(dir);
    fs.rmdirSync(dir);
    return report;
  } });
  await assert.rejects(view.invoke('ws:open', disappearing), /找不到工作区目录|workspace/i);
  assert.deepEqual(view.active(), [current, current]);
  assert.deepEqual(view.trace, [['legacy', disappearing], ['prepare', disappearing], ['migrate', disappearing], ['prepare', current]]);
});

test('the native picker keeps cancellation separate and rechecks the selected folder', async () => {
  const cancelled = fixture();
  assert.equal(await cancelled.invoke('ws:pick'), null);
  assert.deepEqual(cancelled.trace, []);

  const vanished = path.join(box, 'vanished-after-dialog');
  const gone = fixture({ pick: async () => ({ canceled: false, filePaths: [vanished] }) });
  await assert.rejects(gone.invoke('ws:pick'), /找不到工作区目录|workspace/i);
  assert.deepEqual(gone.trace, []);
  assert.deepEqual(gone.active(), [current, current]);

  const selected = path.join(box, 'native-picked');
  fs.mkdirSync(selected);
  const found = fixture({ pick: async () => ({ canceled: false, filePaths: [selected] }) });
  assert.equal(await found.invoke('ws:pick'), selected);
  assert.deepEqual(found.active(), [selected, selected]);
});

test('Windows UNC paths keep their server and share during validation', { skip: process.platform !== 'win32' }, () => {
  const raw = '\\\\fixture-host\\fixture-share\\folder\\..\\project';
  const expected = '\\\\fixture-host\\fixture-share\\project';
  const stat = fs.statSync;
  const checked = [];
  fs.statSync = requested => {
    checked.push(requested);
    return { isDirectory: () => true };
  };
  try {
    assert.equal(requireWorkspaceDirectory(raw), expected);
    assert.deepEqual(checked, [expected]);
  } finally {
    fs.statSync = stat;
  }
});
