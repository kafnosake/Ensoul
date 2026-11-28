#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applyEnvPatch, normalizeEnvPatch } = require('../dist/shared/env-config');
const { registerEnvironmentIpc } = require('../dist/main/environment-ipc');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function environmentIpc(t, initialConfig = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-env-persist-'));
  const file = path.join(root, 'env-config.json');
  if (Object.keys(initialConfig).length) fs.writeFileSync(file, JSON.stringify(initialConfig));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const handlers = new Map();
  const host = { pickOpenFile: async () => ({ canceled: false, filePaths: ['selected-python'] }) };
  registerEnvironmentIpc({ handle: (name, handler) => handlers.set(name, handler) }, {
    host, workspaceRoot: () => root, dataDirectory: () => root,
  });
  const invoke = (name, ...args) => {
    assert.ok(handlers.has(name), name + ' 未注册');
    return handlers.get(name)(null, ...args);
  };
  const fixture = { mode: 'ok', handlers, invoke, get: () => invoke('env:get') };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (fixture.mode === 'fail' && to === file) throw Error('磁盘满');
    return rename(from, to);
  });
  return fixture;
}

test('applyEnvPatch：只写点名的键，未提的字段取磁盘此刻的值', () => {
  const plan = applyEnvPatch({ mirror: 'tsinghua', customPypi: 'https://a', activePythonId: 'py-1' }, { mirror: 'aliyun' });
  assert.equal(plan.ok, true);
  assert.equal(plan.next.mirror, 'aliyun');
  assert.equal(plan.next.customPypi, 'https://a', '没提的字段必须原样留着');
  assert.equal(plan.next.activePythonId, 'py-1');
});

test('applyEnvPatch：值本来就一样 → changed:false（调用方不必写盘）', () => {
  const plan = applyEnvPatch({ mirror: 'aliyun' }, { mirror: 'aliyun' });
  assert.equal(plan.ok, true);
  assert.equal(plan.changed, false);
});

test('applyEnvPatch：pythons 只能按"一条"动 —— pythonUpsert 命中就改、没命中才追加', () => {
  const base = { pythons: [{ id: 'py-1', name: 'A', path: 'a' }] };
  const updated = applyEnvPatch(base, { pythonUpsert: { id: 'py-1', name: 'A2', path: 'a', available: true } });
  assert.ok(same(updated.next.pythons, [{ id: 'py-1', name: 'A2', path: 'a', available: true }]), '就地改，不许追加第二条');
  const added = applyEnvPatch(base, { pythonUpsert: { id: 'py-2', name: 'B', path: 'b' } });
  assert.ok(same(added.next.pythons.map((p) => p.id), ['py-1', 'py-2']));
});

test('applyEnvPatch：pythonRemove 删掉当前激活那一项 → 激活项落到剩下第一条（与 env:removePython 同口径）', () => {
  const plan = applyEnvPatch(
    { pythons: [{ id: 'py-1', name: 'A', path: 'a' }, { id: 'py-2', name: 'B', path: 'b' }], activePythonId: 'py-1' },
    { pythonRemove: 'py-1' },
  );
  assert.equal(plan.ok, true);
  assert.ok(same(plan.next.pythons.map((p) => p.id), ['py-2']));
  assert.equal(plan.next.activePythonId, 'py-2');
});

test('normalizeEnvPatch：多余键一律丢掉（不许顺手改 migratedWorkspaces 这类无关字段）', () => {
  const send = normalizeEnvPatch({ mirror: 'aliyun', migratedWorkspaces: ['x'], junk: 1 });
  assert.ok(same(send, { mirror: 'aliyun' }));
});

test('环境 IPC：先换镜像、再切解释器 —— 后一次不许把前一次写盘的值改回去', (t) => {
  const ipc = environmentIpc(t, { mirror: 'tsinghua', pythons: [{ id: 'py-1', name: 'A', path: 'a' }, { id: 'py-2', name: 'B', path: 'b' }], activePythonId: 'py-1' });
  const a = ipc.invoke('env:patch', { mirror: 'aliyun' });
  assert.equal(a.ok, true, '换镜像要成功');
  const b = ipc.invoke('env:patch', { pythonUpsert: { id: 'py-2', name: 'B', path: 'b', available: true }, activePythonId: 'py-2' });
  assert.equal(b.ok, true, '切解释器要成功');
  // 重新读取磁盘上的配置。
  const reopened = ipc.get();
  assert.equal(reopened.mirror, 'aliyun', '切解释器不许把镜像改回 tsinghua');
  assert.equal(reopened.activePythonId, 'py-2');
  assert.equal(reopened.pythons.find((p) => p.id === 'py-2').available, true);
});

test('环境 IPC：连续改两项解释器 —— 先前成功那一项不许被静默还原', (t) => {
  const ipc = environmentIpc(t, { mirror: 'tsinghua', pythons: [{ id: 'py-1', name: 'A', path: 'a' }], activePythonId: 'py-1' });
  const r1 = ipc.invoke('env:patch', { pythonUpsert: { id: 'py-1', name: 'A', path: 'a', available: true } });
  assert.equal(r1.ok, true);
  const r2 = ipc.invoke('env:patch', { pythonUpsert: { id: 'py-2', name: 'B', path: 'b' } });
  assert.equal(r2.ok, true);
  const reopened = ipc.get();
  assert.ok(same(reopened.pythons.map((p) => [p.id, p.available]), [['py-1', true], ['py-2', undefined]]), '前一项的 available 不许被第二笔抹掉：' + JSON.stringify(reopened.pythons));
});

test('环境 IPC：写入失败会返回原因，同一份 patch 可以重试', (t) => {
  const ipc = environmentIpc(t, { mirror: 'tsinghua' });
  ipc.mode = 'fail';
  const bad = ipc.invoke('env:patch', { mirror: 'aliyun' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, '磁盘满', '回执应提供底层写入错误');
  assert.equal(ipc.get().mirror, 'tsinghua', '失败时磁盘上什么都没写');
  ipc.mode = 'ok';
  const retry = ipc.invoke('env:patch', { mirror: 'aliyun' });
  assert.equal(retry.ok, true, '重试同一份 patch 要能成功');
  assert.equal(ipc.get().mirror, 'aliyun');
});

test('兼容 save 与 patch 使用同一合并语义，初始默认值和写入回执保持一致', (t) => {
  const ipc = environmentIpc(t);
  assert.deepEqual(ipc.get(), {
    mirror: 'tsinghua', customPypi: '', customNpm: '', activePythonId: 'py-default', pythons: [],
  });
  assert.deepEqual(ipc.invoke('env:save', { mirror: 'aliyun' }), {
    ok: true, changed: true, config: { ...ipc.get(), mirror: 'aliyun' },
  });
  assert.equal(ipc.invoke('env:patch', { mirror: 'aliyun' }).changed, false);
  const merged = ipc.invoke('env:patch', { customPypi: 'https://example.test/simple' });
  assert.equal(merged.config.mirror, 'aliyun');
  assert.equal(merged.config.customPypi, 'https://example.test/simple');
  assert.deepEqual(ipc.invoke('env:save', { customNpm: 1 }), { ok: true, changed: false, config: merged.config });
});

test('环境 IPC 注册本地解释器通道，文件选择交给宿主', async (t) => {
  const ipc = environmentIpc(t);
  assert.deepEqual([...ipc.handlers.keys()].sort(), [
    'env:detect', 'env:get', 'env:inspectPython', 'env:listOrphans', 'env:patch', 'env:pickFile',
    'env:removeOrphan', 'env:removePython', 'env:save', 'env:testPython', 'env:unregisterPython',
  ]);
  assert.equal(await ipc.invoke('env:pickFile'), 'selected-python');
});
