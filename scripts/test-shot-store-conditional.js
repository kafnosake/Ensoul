'use strict';

// Exercise the renderer actions against the real file IPC with an isolated runtime directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { bootTestHost } = require('./headless-test-host.cjs');

function compile(relative) {
  const file = path.resolve(__dirname, relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  });
  return (stubs) => {
    const module = { exports: {} };
    vm.runInNewContext(outputText, {
      module, exports: module.exports, require: (name) => stubs[name], crypto, TextEncoder,
    }, { filename: file });
    return module.exports;
  };
}
const loadShotStore = compile('../src/renderer/panel/chat/shot-store.ts');
const loadVersionedJson = compile('../src/renderer/core/versioned-json.ts');
const FAV = '.ensoul/state/gallery-favorites.json';
const CAP = 4 * 1024 * 1024;

test('图片收藏的条件写入', async (t) => {
  const host = await bootTestHost(t);
  const { safePath, setWorkspaceRoot } = require('../dist/main/fsapi');
  const onDisk = (rel) => {
    const target = safePath(rel);
    assert.ok(target.startsWith(host.userData + path.sep), 'only the temporary runtime may be written');
    return target;
  };
  const put = (rel, text) => {
    const target = onDisk(rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const raw = (rel) => fs.readFileSync(onDisk(rel), 'utf8');
  const get = (rel) => JSON.parse(raw(rel));

  function actions(overrides = {}) {
    const calls = { reads: [], writes: [] };
    const api = {
      fs: {
        root: async () => host.invoke('fs:root'),
        read: async (...args) => {
          calls.reads.push(args);
          return overrides.read ? overrides.read(...args) : host.invoke('fs:read', ...args);
        },
        readVersioned: async (...args) => {
          calls.reads.push(args);
          return overrides.readVersioned ? overrides.readVersioned(...args) : host.invoke('fs:readVersioned', ...args);
        },
        write: async (...args) => {
          calls.writes.push(args);
          return overrides.write ? overrides.write(...args) : host.invoke('fs:write', ...args);
        },
      },
    };
    const versionedJson = loadVersionedJson({
      './api': { api },
      '../../shared/file-version': require('../dist/shared/file-version'),
    });
    const mod = loadShotStore({
      '../../core/api': { api },
      '../../core/versioned-json': versionedJson,
      './outboxEdit': { errText: (error) => error?.message || String(error) },
    });
    return { ...mod, calls };
  }

  await t.test('大于编辑器读限额的清单仍能查收藏和追加', async () => {
    const extension = 'x'.repeat(330_000);
    const favorite = { path: 'old.png', at: 12 };
    put(FAV, JSON.stringify({ items: [favorite], extension }));
    assert.equal(host.invoke('fs:readVersioned', FAV).version.preview, 'large');
    const a = actions();
    assert.equal(await a.isFavorite('old.png'), true);
    const toggled = await a.toggleFavorite('new.png');
    assert.equal(toggled.ok, true, toggled.error);
    assert.equal(await a.isFavorite('new.png'), true);
    assert.deepEqual(get(FAV).items[1], favorite);
    assert.equal(get(FAV).extension.length, extension.length);

  });

  await t.test('超出专用读取限额时保留原字节', async () => {
    const old = JSON.stringify({ items: [{ path: 'old.png' }], extension: 'x'.repeat(CAP) });
    put(FAV, old);
    const a = actions();
    const result = await a.toggleFavorite('new.png');
    assert.ok(raw(FAV) === old, 'existing collection was overwritten');
    assert.equal(result.ok, false);
    assert.match(result.error, /大小|KB|太大|超出/);
    assert.equal(a.calls.writes.length, 0);
  });

  await t.test('新增记录会超过专用上限时按 UTF-8 字节计算，保持清单可读', async () => {
    const old = JSON.stringify({ items: [{ path: 'old.png' }], extension: '旧'.repeat(Math.floor((CAP - 90) / 3)) });
    assert.ok(Buffer.byteLength(old) < CAP);
    put(FAV, old);
    const a = actions();
    const result = await a.toggleFavorite('long-'.repeat(30) + '.png');
    assert.equal(result.ok, false);
    assert.match(result.error, /超出.*上限/);
    assert.ok(raw(FAV) === old);
    assert.equal(a.calls.writes.length, 0);
  });

  await t.test('文件非缺失时，解析失败、未知结构和权限错误都保留原字节', async () => {
    for (const broken of ['{"items": [', '{"theme":"legacy"}']) {
      put(FAV, broken);
      const a = actions();
      const result = await a.toggleFavorite('new.png');
      assert.equal(raw(FAV), broken, 'unrecognized data was overwritten');
      assert.equal(result.ok, false);
      assert.ok(result.error);
      assert.equal(a.calls.writes.length, 0);
    }
    const old = '{"items":[{"path":"old.png"}]}';
    put(FAV, old);
    const a = actions({
      read() { throw new Error('EACCES: synthetic read denied'); },
      readVersioned() {
        return { text: '', error: 'EACCES: synthetic read denied',
          version: { hash: 'unreadable', size: 0, mtimeMs: 0, preview: 'unreadable' } };
      },
    });
    const result = await a.toggleFavorite('new.png');
    assert.equal(raw(FAV), old, 'unreadable data was overwritten');
    assert.equal(result.ok, false);
    assert.match(result.error, /EACCES/);
    assert.equal(a.calls.writes.length, 0);
  });

  await t.test('两扇窗口并发收藏合并列表，保留旧记录及文件额外字段', async () => {
    const prior = { path: 'old.png', at: 12, imported: { project: 'old' } };
    const extension = { version: 5, migrated: true };
    put(FAV, JSON.stringify({ items: [prior], extension }, null, 2).replace(/\n/g, '\r\n'));
    const a = actions();
    const b = actions();
    const results = await Promise.all([a.toggleFavorite('first.png'), b.toggleFavorite('second.png')]);
    const doc = get(FAV);
    assert.deepEqual(doc.extension, extension);
    assert.deepEqual(doc.items.find((item) => item.path === prior.path), prior);
    assert.equal(doc.items.length, 3);
    assert.ok(doc.items.some((item) => item.path.endsWith('\\first.png')));
    assert.ok(doc.items.some((item) => item.path.endsWith('\\second.png')));
    assert.doesNotMatch(raw(FAV), /(?<!\r)\n/);
    assert.ok(results.every((r) => r.ok && r.fav));
    assert.equal(a.calls.writes.length + b.calls.writes.length, 3, 'one real CAS conflict was retried');
  });

  await t.test('两扇窗口并发首建收藏使用同一个缺失基线', async () => {
    fs.rmSync(onDisk(FAV), { force: true });
    const a = actions();
    const b = actions();
    const results = await Promise.all([a.toggleFavorite('first.png'), b.toggleFavorite('second.png')]);
    assert.ok(results.every(result => result.ok && result.fav));
    assert.equal(get(FAV).items.length, 2);
    assert.equal(a.calls.writes[0][3]?.hash, 'missing');
    assert.equal(b.calls.writes[0][3]?.hash, 'missing');
  });

  await t.test('并发处理同一张图不会把第一次的结果反过来', async () => {
    put(FAV, '{"items":[]}');
    const a = actions();
    const b = actions();
    const results = await Promise.all([a.toggleFavorite('same.png'), b.toggleFavorite('same.png')]);
    assert.ok(results.every((r) => r.ok && r.fav));
    assert.equal(get(FAV).items.length, 1);
    const unstarred = await Promise.all([a.toggleFavorite('same.png'), b.toggleFavorite('same.png')]);
    assert.ok(unstarred.every((r) => r.ok && !r.fav));
    assert.equal(get(FAV).items.length, 0);
  });

  await t.test('读取后移走清单，保存动作不重建已删除的数据', async () => {
    put(FAV, '{"items":[{"path":"old.png"}]}');
    const a = actions({
      write(...args) {
        if (fs.existsSync(onDisk(FAV))) fs.unlinkSync(onDisk(FAV));
        return host.invoke('fs:write', ...args);
      },
    });
    const result = await a.toggleFavorite('new.png');
    assert.equal(result.ok, false);
    assert.match(result.error, /删除/);
    assert.equal(fs.existsSync(onDisk(FAV)), false);
  });

  await t.test('写入前切换项目，动作不会在新项目执行', async () => {
    const other = path.join(host.root, 'second-workspace');
    fs.mkdirSync(other);
    const prior = '{"items":[{"path":"old.png"}]}';
    put(FAV, prior);
    const a = actions({
      write(...args) {
        setWorkspaceRoot(other);
        return host.invoke('fs:write', ...args);
      },
    });
    let result;
    try {
      result = await a.toggleFavorite('new.png');
    } finally {
      setWorkspaceRoot(host.workspace);
    }
    assert.equal(result.ok, false);
    assert.match(result.error, /工作区|项目/);
    assert.equal(raw(FAV), prior);
  });

  await t.test('持续冲突或没有写入回执时报告失败', async () => {
    const prior = { items: [{ path: 'old.png', imported: true }] };
    put(FAV, JSON.stringify(prior));
    const a = actions({ write: () => ({ ok: false, conflict: true, reason: 'conflict' }) });
    const conflict = await a.toggleFavorite('new.png');
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /同时|修改|冲突|重试/);
    assert.ok(a.calls.writes.length > 1 && a.calls.writes.length <= 4);
    assert.deepEqual(get(FAV), prior);
    for (const receipt of [undefined, {}, { ok: false, error: '磁盘满了' }]) {
      const missing = actions({ write: () => receipt });
      assert.equal((await missing.toggleFavorite('new.png')).ok, false);
      assert.equal(missing.calls.writes.length, 1);
    }
  });
});
