'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(path.parse(__dirname).root, 'fixture-fs-list', 'workspace');
const data = path.resolve(root, '../data');
const outside = path.resolve(root, '../outside');
const out = 'comfyui/out';

function moduleSource(name) {
  const filename = path.resolve(__dirname, '../src/main', name);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  return modules => {
    const exports = {};
    vm.runInNewContext(outputText, {
      exports,
      process: { platform: process.platform, env: { ENSOUL_WORKSPACE: root }, argv: [] },
      URLSearchParams,
      location: { search: '' },
      require(name) {
        if (Object.hasOwn(modules, name)) return modules[name];
        if (['async_hooks', 'crypto', 'node:buffer', 'path'].includes(name)) return require(name);
        throw new Error('unexpected dependency ' + name);
      },
    }, { filename });
    return exports;
  };
}
const loadFsApi = moduleSource('fsapi.ts');
const loadStorage = moduleSource('storage.ts');
const loadFileIpc = moduleSource('file-ipc.ts');
const loadPreload = moduleSource('../preload/index.ts');
const dirent = (name, directory = false) => ({ name, isDirectory: () => directory });

function fixture(imageCount = 0, { legacyMain = false } = {}) {
  const images = Array.from({ length: imageCount }, (_, index) => dirent('draw_' + String(index).padStart(5, '0') + '_.png'));
  const listing = new Map([
    [path.resolve(root, out), [dirent('.git', true), ...images.reverse(), dirent('folder', true)]],
    [outside, [dirent('outside.png')]],
  ]);
  const readdirs = [];
  const stats = [];
  const virtualFs = {
    existsSync: file => path.basename(file) === 'workspace.json',
    promises: {
      async readdir(dir, opts) {
        assert.equal(opts.withFileTypes, true);
        readdirs.push(dir);
        assert.ok(listing.has(dir), 'virtual FS received unexpected directory ' + dir);
        return listing.get(dir);
      },
      async access(dir) {
        if (!listing.has(dir)) throw new Error('virtual directory does not exist');
      },
      async stat(file) {
        stats.push(file);
        return { size: 1024 + path.basename(file).length };
      },
    },
  };
  const storage = loadStorage({ fs: virtualFs, './paths': { userDataDir: () => data } });
  const fsapi = loadFsApi({
    fs: virtualFs,
    '../shared/i18n': { t: value => value },
    '../shared/file-version': {},
    './file-writes': {},
    './storage': storage,
  });
  fsapi.setUnconfinedSource(id => id === 'unrestricted');
  const { registerFileIpc } = loadFileIpc({ '../shared/file-version': {}, './fsapi': fsapi });
  const handle = new Map();
  registerFileIpc({ handle: handle.set.bind(handle) }, { openFile() {}, refresh() {} });
  let exposed;
  loadPreload({ electron: {
    contextBridge: { exposeInMainWorld(name, value) { if (name === 'ensoul') exposed = value; } },
    ipcRenderer: {
      invoke(channel, ...args) {
        return handle.get(channel)({}, ...(legacyMain ? args.slice(0, 2) : args));
      },
    },
  } });
  return { listing, readdirs, stats, storage, list: exposed.fs.list };
}

for (const imageCount of [500, 1000]) {
  test('listing ' + imageCount + ' images without sizes performs no stat calls', async () => {
    const { list, readdirs, stats } = fixture(imageCount);
    const rows = Array.from(await list(out, 'gallery', { includeSize: false }));
    assert.deepEqual(readdirs, [path.resolve(root, out)]);
    assert.equal(stats.length, 0);
    assert.equal(rows.length, imageCount + 1, 'the directory remains present and a skipped folder stays hidden');
    assert.equal(rows[0].name, 'folder');
    assert.equal(rows[1].path, 'comfyui/out/draw_00000_.png');
    assert.equal(rows.at(-1).name, 'draw_' + String(imageCount - 1).padStart(5, '0') + '_.png');
    assert.ok(rows.every(row => row.size === 0));
  });
}

test('default listing populates file sizes and keeps the existing panel permission check', async () => {
  const { list, stats } = fixture(2);
  const rows = Array.from(await list(out));
  const imageSize = 1024 + 'draw_00000_.png'.length;
  assert.deepEqual(rows.map(row => row.size), [0, imageSize, imageSize]);
  assert.equal(stats.length, 2);
  assert.match((await list(outside, 'gallery', { includeSize: false }))[0].name, /越出工作区/);
  assert.equal((await list(outside, 'unrestricted', { includeSize: false }))[0].name, 'outside.png');
  assert.equal(stats.length, 2);
});

test('an older preload or main process can ignore includeSize and still return a directory', async () => {
  const current = fixture(1);
  const oldPreloadList = (rel, panelId) => current.list(rel, panelId);
  const oldMain = fixture(1, { legacyMain: true });
  for (const list of [oldPreloadList, oldMain.list]) {
    const rows = Array.from(await list(out, 'gallery', { includeSize: false }));
    assert.deepEqual(rows.map(row => row.name), ['folder', 'draw_00000_.png']);
    assert.ok(rows[1].size > 0);
  }
  assert.equal(current.stats.length, 1);
  assert.equal(oldMain.stats.length, 1);
});

test('size-free listing keeps the logical merge of global, project and workspace directories', async () => {
  const { list, listing, stats, storage } = fixture();
  const rel = '.ensoul/state';
  storage.registerWorkspaceStorage('fixture', [rel + '/local.json'], root);
  storage.registerProjectStorage('fixture', [rel + '/project.json'], root);
  listing.set(path.resolve(data, rel), [dirent('global.json'), dirent('local.json')]);
  listing.set(storage.projectDataPath(rel, root), [dirent('project.json'), dirent('global.json')]);
  listing.set(path.resolve(root, rel), [dirent('local.json'), dirent('global.json')]);

  const namesOnly = Array.from(await list(rel, 'gallery', { includeSize: false }));
  assert.deepEqual(namesOnly.map(row => row.name), ['global.json', 'local.json', 'project.json']);
  assert.deepEqual(stats, []);
  assert.ok(namesOnly.every(row => row.path === rel + '/' + row.name && row.size === 0));
  const complete = Array.from(await list(rel));
  assert.deepEqual(complete.map(row => row.name), namesOnly.map(row => row.name));
  assert.ok(complete.every(row => row.size > 0));
  assert.equal(stats.length, 3, 'only the authoritative copy of each file is queried');
});
