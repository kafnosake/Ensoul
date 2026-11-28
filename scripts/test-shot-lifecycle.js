const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = require.resolve('../src/main/shot.ts');
const { outputText } = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function shotHost(load, { state = { root: '', panel: { kind: 'chat', title: '测试', createdAt: 10 } }, capture } = {}) {
  const ipcMain = new EventEmitter();
  const timers = new Map();
  let destroyed = false;
  class BrowserWindow {
    webContents = { id: 1, capturePage: capture };
    setContentSize() {}
    isDestroyed() { return destroyed; }
    destroy() { destroyed = true; }
    loadFile() { return load(ipcMain, this.webContents); }
  }
  const fakes = {
    electron: { BrowserWindow, ipcMain },
    './store': { store: { panel: () => state.panel } },
    './atomic-write': require('../dist/main/atomic-write'),
    './fsapi': { workspaceRoot: () => state.root }, './paths': {}, '../shared/i18n': { t: text => text },
  };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: id => fakes[id] ?? require(id), __dirname, URLSearchParams, process: { env: {} },
    Date: class extends Date { constructor() { super('2026-01-02T03:04:05.123Z'); } },
    setTimeout: (cb, ms) => {
      if (ms === 160) queueMicrotask(cb);
      else timers.set(cb, ms);
      return cb;
    },
    clearTimeout: cb => timers.delete(cb),
  }, { filename: source });
  return { run: () => exports.shootPanel({ panelId: 'p' }), timers, ipcMain, destroyed: () => destroyed };
}

test('截图页无法打开时销毁窗口、注销监听并清掉超时', async () => {
  const host = shotHost(async () => { throw new Error('无法打开截图页'); });
  const result = await host.run();
  assert.equal(result.error, '无法打开截图页');
  assert.equal(host.destroyed(), true);
  assert.equal(host.ipcMain.listenerCount('shot:ready') + host.ipcMain.listenerCount('shot:fail'), 0);
  assert.equal(host.timers.size, 0);
});

test('页面导航仍在等时，面板自己的报错也能立即结束截图', async () => {
  const host = shotHost((ipc, sender) => {
    queueMicrotask(() => ipc.emit('shot:fail', { sender }, '面板绘制失败'));
    return new Promise(() => {});
  });
  const result = await Promise.race([host.run(), new Promise(resolve => setImmediate(() => resolve({})))]);
  assert.equal(result.error, '面板绘制失败');
  assert.equal(host.destroyed(), true);
  assert.equal(host.timers.size, 0);
});

test('截图等待像素时换项目或重建同名面板，旧请求不能在磁盘留下图', async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-shot-scope-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const first = path.join(parent, 'a'), second = path.join(parent, 'b');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const panel = { id: 'p', kind: 'chat', title: '旧会话', createdAt: 10 };
  for (const switchTo of ['workspace', 'instance', 'privacy']) {
    const state = { root: first, panel: { ...panel } };
    const capture = () => {
      if (switchTo === 'workspace') state.root = second;
      if (switchTo === 'instance') state.panel = { ...panel, createdAt: 11 };
      if (switchTo === 'privacy') state.panel.privacy = true;
      return { isEmpty: () => false, toPNG: () => Buffer.alloc(2048, 1), getSize: () => ({ width: 32, height: 32 }) };
    };
    const host = shotHost((ipc, sender) => ipc.emit('shot:ready', { sender }), { state, capture });
    const result = await host.run();
    assert.equal(result.ok, false, switchTo);
    assert.deepEqual(fs.readdirSync(first), [], switchTo);
    assert.deepEqual(fs.readdirSync(second), [], switchTo);
    assert.equal(host.destroyed(), true);
  }
});

test('同名面板在同一毫秒截图也各自保留完整结果', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-shot-two-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { root, panel: { id: 'p', kind: 'chat', title: '同时截图', createdAt: 10 } };
  function shoot(value) {
    const capture = () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(2048, value), getSize: () => ({ width: 32, height: 32 }) });
    return shotHost((ipc, sender) => ipc.emit('shot:ready', { sender }), { state, capture }).run();
  }
  const [first, second] = await Promise.all([shoot(7), shoot(8)]);
  assert.ok(first.ok && second.ok);
  assert.notEqual(first.abs, second.abs);
  assert.ok(fs.readFileSync(first.abs).equals(Buffer.alloc(2048, 7)));
  assert.ok(fs.readFileSync(second.abs).equals(Buffer.alloc(2048, 8)));
});
