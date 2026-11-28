const test = require('node:test');
const assert = require('node:assert/strict');
const { rpcCall, rpcPick, wrapIpcMain } = require('../dist/main/rpc');

function fixture() {
  const handles = new Map();
  const ipc = wrapIpcMain({
    handle(key, fn) {
      if (handles.has(key)) throw Error('duplicate handler');
      handles.set(key, fn);
    },
    handleOnce(key, fn) {
      this.handle(key, (...args) => {
        this.removeHandler(key);
        return fn(...args);
      });
    },
    removeHandler(key) { handles.delete(key); },
  });
  return { handles, ipc };
}

for (const first of ['electron', 'rpc']) {
  test('一次性通道从 ' + first + ' 调用后，两端同时撤下', async () => {
    const { handles, ipc } = fixture();
    const key = 'once-' + first;
    const calls = [];
    ipc.handleOnce(key, (event, n) => { calls.push(event); return n + 1; });
    const cached = rpcPick(key);
    const result = first === 'rpc' ? await rpcCall(key, [2]) : await handles.get(key)('window', 2);
    assert.equal(result, 3);
    assert.equal(handles.has(key), false);
    assert.equal(rpcPick(key), undefined);
    await assert.rejects(rpcCall(key, [2]));
    ipc.handle(key, () => 'replacement');
    assert.throws(() => cached(null, 2));
    assert.equal(await rpcCall(key, []), 'replacement');
    assert.deepEqual(calls, [first === 'rpc' ? null : 'window']);
    ipc.removeHandler(key);
  });
}

test('一次性调用尚在等待时，后到调用拿不到同一条通道', async () => {
  const { handles, ipc } = fixture();
  let finish;
  let calls = 0;
  const key = 'once-pending';
  ipc.handleOnce(key, () => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  });
  const result = rpcCall(key, []);
  assert.equal(handles.has(key), false);
  assert.equal(rpcPick(key), undefined);
  finish('done');
  assert.equal(await result, 'done');
  assert.equal(calls, 1);
});

test('Electron 拒绝重复登记时，RPC 仍使用原来的处理函数', async () => {
  const { handles, ipc } = fixture();
  const key = 'duplicate-handler';
  ipc.handle(key, () => 'original');
  for (const method of ['handle', 'handleOnce']) {
    assert.throws(() => ipc[method](key, () => 'replacement'), /duplicate/);
    assert.equal(await handles.get(key)(null), 'original');
    assert.equal(await rpcCall(key, []), 'original');
  }
  ipc.removeHandler(key);
});
