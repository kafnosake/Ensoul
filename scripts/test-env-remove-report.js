#!/usr/bin/env node
'use strict';

// Exercise local Python registration and cleanup in a temporary environment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ENV_DEFAULT_PYTHON_ID } = require('../dist/shared/env-config');
const { planPythonUnregister } = require('../dist/shared/env-remove');
const { registerEnvironmentIpc } = require('../dist/main/environment-ipc');

function environmentIpc(t, activePythonId = 'py-1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-env-remove-'));
  const file = path.join(dir, 'env-config.json');
  const managed = path.join(dir, 'env', 'py310', 'Scripts');
  const outside = path.join(dir, 'external');
  const held = path.join(managed, 'held.pyd');
  const pythons = [
    { ...PY1, path: path.join(managed, 'python.exe') },
    { ...PY2, path: path.join(outside, 'python.exe') },
  ];
  for (const python of pythons) {
    fs.mkdirSync(path.dirname(python.path), { recursive: true });
    fs.writeFileSync(python.path, python.id);
  }
  fs.writeFileSync(held, 'held');
  fs.writeFileSync(file, JSON.stringify({ pythons, activePythonId }));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const handlers = new Map();
  registerEnvironmentIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    host: { pickOpenFile: async () => ({ canceled: true, filePaths: [] }) },
    workspaceRoot: () => dir, dataDirectory: () => dir,
  });
  const host = {
    pythons, managed, held, failWrite: false, refusePurge: false, purgeCalls: 0, processCalls: 0,
    get: () => handlers.get('env:get')(null),
    remove: (id) => handlers.get('env:removePython')(null, { id }),
    unregister: (id) => handlers.get('env:unregisterPython')(null, { id }),
  };
  t.mock.method(require('node:child_process'), 'exec', (_command, _options, cb) => {
    host.processCalls += 1;
    cb(null, '[]', '');
  });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (host.failWrite && to === file) throw Error('模拟 env-config.json 写入失败');
    return rename(from, to);
  });
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === managed) {
      host.purgeCalls += 1;
      if (host.refusePurge) throw Error('目录暂时被占用');
    }
    return remove(target, options);
  });
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (target) => {
    if (host.refusePurge && target === held) throw Error('文件暂时被占用');
    return unlink(target);
  });
  return host;
}

const PY1 = { id: 'py-1', name: '便携 3.10', path: 'C:/env/py310/python.exe' };
const PY2 = { id: 'py-2', name: '系统 Python', path: 'C:/Python311/python.exe' };

test('清盘成功、写配置失败时保留登记状态，重试注销只写名单', async (t) => {
  const host = environmentIpc(t);
  host.failWrite = true;
  const res = await host.remove('py-1');
  assert.equal(res.ok, true);
  assert.equal(res.disk.mode, 'deleted');
  assert.equal(fs.existsSync(host.managed), false);
  assert.equal(res.wrote, false);
  assert.match(res.writeError, /写入失败/);
  assert.equal(res.remaining, 2);
  assert.equal(res.activePythonId, 'py-1');
  assert.equal(host.get().pythons.length, 2);
  assert.equal(host.get().activePythonId, 'py-1');

  fs.mkdirSync(host.managed, { recursive: true });
  fs.writeFileSync(host.pythons[0].path, '刚重装的解释器');
  host.failWrite = false;
  const purgeCalls = host.purgeCalls;
  const processCalls = host.processCalls;
  const retry = host.unregister('py-1');
  assert.equal(retry.ok, true);
  assert.equal(retry.config.activePythonId, 'py-2');
  assert.equal(retry.config.pythons.length, 1);
  assert.equal(host.purgeCalls, purgeCalls);
  assert.equal(host.processCalls, processCalls);
  assert.equal(fs.readFileSync(host.pythons[0].path, 'utf8'), '刚重装的解释器');
  assert.deepEqual(host.get().pythons.map((python) => python.id), ['py-2']);
});

test('外部解释器不清盘，配置写入失败如实保留名单', async (t) => {
  const host = environmentIpc(t, 'py-2');
  host.failWrite = true;
  const verdict = await host.remove('py-2');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.wrote, false);
  assert.equal(verdict.disk.mode, 'external');
  assert.equal(verdict.remaining, 2);
  assert.equal(verdict.activePythonId, 'py-2');
  assert.equal(host.purgeCalls, 0);
  assert.equal(fs.readFileSync(host.pythons[1].path, 'utf8'), 'py-2');

  host.failWrite = false;
  assert.equal(host.unregister('py-2').ok, true);
  assert.deepEqual(host.get().pythons.map((python) => python.id), ['py-1']);
  assert.equal(host.get().activePythonId, 'py-1');
});

test('清盘有残留时回执列出未移除项，登记可成功注销', async (t) => {
  const host = environmentIpc(t);
  host.refusePurge = true;
  const res = await host.remove('py-1');
  assert.equal(res.wrote, true);
  assert.equal(res.disk.mode, 'refused');
  assert.ok(res.disk.leftovers.includes(host.held));
  assert.equal(fs.readFileSync(host.held, 'utf8'), 'held');
  assert.deepEqual(host.get().pythons.map((python) => python.id), ['py-2']);
  assert.equal(host.get().activePythonId, 'py-2');
});

test('清盘与注销成功后重试是空操作，再写失败保留真实名单', async (t) => {
  const host = environmentIpc(t);
  const verdict = await host.remove('py-1');
  assert.equal(verdict.disk.mode, 'deleted');
  assert.equal(verdict.wrote, true);
  assert.equal(host.get().pythons.length, 1);
  host.failWrite = true;
  const again = host.unregister('py-1');
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);

  const failed = host.unregister('py-2');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /写入失败/);
  assert.equal(host.get().activePythonId, 'py-2');
});

test('planPythonUnregister：摘激活项 → 落到剩下第一条；摘别的 → 激活项一个字节不动', () => {
  const base = { pythons: [PY1, PY2], activePythonId: 'py-1' };
  const dropped = planPythonUnregister(base, 'py-1');
  assert.equal(dropped.ok, true);
  assert.deepEqual(dropped.next.pythons.map((p) => p.id), ['py-2']);
  assert.equal(dropped.next.activePythonId, 'py-2');

  const keptActive = planPythonUnregister(base, 'py-2');
  assert.equal(keptActive.ok, true);
  assert.equal(keptActive.next.activePythonId, 'py-1');

  const missing = planPythonUnregister(base, 'py-9');
  assert.equal(missing.ok, true);
  assert.equal(missing.changed, false);
  assert.deepEqual(missing.next, base, '名单里没有这一条 → 一个字都不改');

  const empty = planPythonUnregister({ pythons: [PY1], activePythonId: 'py-1' }, 'py-1');
  assert.equal(empty.ok, true);
  assert.equal(empty.next.activePythonId, ENV_DEFAULT_PYTHON_ID, '删空了回 py-default');
});
