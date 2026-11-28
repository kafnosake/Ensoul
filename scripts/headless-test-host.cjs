const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

// 在独立的 Node 测试进程中启动一次产品主进程，用隔离目录承接读写。
async function bootTestHost(t, { prepare } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-headless-test-'));
  const userData = path.join(root, 'userData');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(userData);
  fs.mkdirSync(workspace);
  const testHome = isolateTestProfile(root);
  process.env.ENSOUL_HEADLESS = '1';
  process.env.ENSOUL_SOURCE_ROOT = root;
  process.env.ENSOUL_WORKSPACE = workspace;

  // 运行真的主进程、IPC 和归档，将 Electron 宿主和系统副作用留在测试夹具。
  let store;
  t.after(() => {
    try { store?.flushNow(); }
    finally {
      assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  let boot;
  const handlers = new Map();
  const electron = require.resolve('electron');
  require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
    app: {
      setName() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true,
      getPath: (name) => {
        if (name === 'userData') return userData;
        if (name === 'home') return testHome;
        return root;
      },
      getAppPath: () => root, getVersion: () => 'test',
      on() {}, commandLine: { appendSwitch() {} }, whenReady: () => ({ then(fn) { boot = fn; } }),
    },
    ipcMain: {
      handle(channel, handler) {
        assert.ok(!handlers.has(channel), channel + ' should only be registered once');
        handlers.set(channel, handler);
      },
      on() {},
    },
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
    Menu: { buildFromTemplate() {}, setApplicationMenu() {} }, dialog: {}, shell: {},
  } };
  // 路径模块会缓存 Electron 的 app。如果它被提前载入，禁止启动或迁移。
  const paths = require('../dist/main/paths');
  assert.equal(path.resolve(paths.userDataDir()), path.resolve(userData), '测试宿主的数据目录未隔离');
  if (prepare) await prepare(root);

  require('../dist/main/toast-identity').ensureToastIdentity = () => {};
  require('../dist/main/crash').installCrashGuard = () => {};
  const plugins = require('../dist/main/plugins');
  const setTaskApi = plugins.setTaskApi;
  let tasks;
  plugins.setTaskApi = (api) => { tasks = api; setTaskApi(api); };
  const { rpcPick } = require('../dist/main/rpc');
  store = require('../dist/main/store').store;
  require('../dist/main/index');
  await boot();
  const invoke = (channel, ...args) => rpcPick(channel)(null, ...args);
  return { root, workspace, userData, store, tasks, handlers, invoke };
}

module.exports = { bootTestHost };
