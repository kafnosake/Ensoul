'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const appRoot = path.dirname(__dirname);
const fixtureRoot = path.join(path.parse(appRoot).root, 'fixture-runtime-migration');
const current = path.join(fixtureRoot, 'current');
const recent = path.join(fixtureRoot, 'recent');

function compile(filename, source = fs.readFileSync(filename, 'utf8')) {
  const { outputText } = ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  return globals => {
    const exports = {};
    vm.runInNewContext(outputText, { exports, ...globals }, { filename });
    return exports;
  };
}

const storageFile = path.join(appRoot, 'src/main/storage.ts');
const migrationFile = path.join(appRoot, 'src/main/workspace-migration.ts');
const pluginsFile = path.join(appRoot, 'src/main/plugins.ts');
const pluginsSource = fs.readFileSync(pluginsFile, 'utf8');
const entry = pluginsSource.indexOf('export function loadPlugins(');
const end = pluginsSource.indexOf('  if (nextWorkspace !== workspaceStamp)', entry);
assert.ok(entry >= 0 && end > entry, 'extract the plugin entry through its migration fallback');
const loadStorage = compile(storageFile);
const loadMigration = compile(migrationFile);
const loadPluginEntry = compile(pluginsFile, pluginsSource.slice(entry, end) + '}');

function fixture() {
  const scanRoots = [];
  const trace = [];
  const failures = new Map();
  const fs = {
    existsSync: file => ['.ensoul', 'broken-link'].includes(path.basename(file)),
    readdirSync(dir) {
      const root = path.dirname(dir);
      scanRoots.push(root);
      trace.push(['scan', root]);
      const failure = failures.get(root);
      failures.delete(root);
      if (failure === 'exception') throw new Error('filesystem unavailable');
      return failure === 'report' ? [{ name: 'broken-link', isSymbolicLink: () => true }] : [];
    },
    mkdirSync() {},
    writeFileSync() {},
    renameSync() {},
  };
  const storage = loadStorage({
    require(name) {
      if (name === 'fs') return fs;
      if (name === './paths') return { userDataDir: () => path.join(fixtureRoot, 'app-data') };
      if (name === 'path' || name === 'crypto') return require(name);
      throw new Error('unexpected storage dependency ' + name);
    },
    process: { platform: process.platform },
    setImmediate,
  });
  const log = { log() {}, warn() {}, error() {} };
  const { WorkspaceMigration } = loadMigration({
    require(name) {
      if (name === 'path') return path;
      if (name === './fsapi') return { requireWorkspaceDirectory: dir => path.resolve(dir) };
      throw new Error('unexpected migration dependency ' + name);
    },
    console: log,
  });
  const service = new WorkspaceMigration({
    migrateLegacy: root => trace.push(['legacy', root]),
    prepare: root => trace.push(['prepare', root]),
    migrate: storage.migrateRuntimeData,
  });
  let activeRoot = current;
  const pending = [];
  const { loadPlugins } = loadPluginEntry({
    workspaceRoot: () => activeRoot,
    discoverPlugins: () => [],
    pluginRoots: () => [],
    preparePluginStorage() {},
    hasMigratedRuntimeData: storage.hasMigratedRuntimeData,
    migrateRuntimeData(root) {
      const migration = storage.migrateRuntimeData(root);
      pending.push(migration);
      return migration;
    },
    console: log,
  });
  return {
    scanRoots, trace, service, failures,
    migrateRuntimeData: storage.migrateRuntimeData,
    async reloadPlugins(root) {
      activeRoot = root;
      loadPlugins();
      await Promise.allSettled(pending.splice(0));
    },
  };
}

test('startup and workspace changes migrate before plugin loading without a second scan', async () => {
  const { service, trace, scanRoots, reloadPlugins } = fixture();
  await service.start(current, [recent, current], () => true);
  await reloadPlugins(current + path.sep + '.');
  await reloadPlugins(current);
  assert.deepEqual(trace, [
    ['legacy', current], ['prepare', current], ['scan', current],
    ['legacy', recent], ['prepare', recent], ['scan', recent],
    ['prepare', current],
  ]);

  await service.open(recent, current, () => 0, root => {
    trace.push(['activate', root]);
    return root;
  });
  await reloadPlugins(recent);
  assert.deepEqual(scanRoots, [current, recent, recent], 'an explicit switch still migrates once before activating');
  assert.deepEqual(trace.slice(-4), [
    ['legacy', recent], ['prepare', recent], ['scan', recent], ['activate', recent],
  ]);
});

for (const failure of ['report', 'exception']) {
  test('plugin fallback retries a failed ' + failure + ' once and skips successful reloads', async () => {
    const { migrateRuntimeData, failures, scanRoots, reloadPlugins } = fixture();
    await migrateRuntimeData(current);
    failures.set(current, failure);
    if (failure === 'report') {
      assert.equal((await migrateRuntimeData(current)).errors.length, 1);
    } else {
      await assert.rejects(migrateRuntimeData(current), /filesystem unavailable/);
    }
    await reloadPlugins(current);
    await reloadPlugins(current);
    assert.deepEqual(scanRoots, [current, current, current]);
  });
}

test('fallback joins an active migration of the same root and handles a different root independently', async () => {
  const { migrateRuntimeData, scanRoots, reloadPlugins } = fixture();
  const first = migrateRuntimeData(current);
  assert.equal(migrateRuntimeData(current + path.sep + '.'), first);
  await Promise.all([first, reloadPlugins(current), reloadPlugins(recent)]);
  await reloadPlugins(current);
  await reloadPlugins(recent);
  assert.deepEqual(scanRoots, [current, recent]);
});
