'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function moduleSource(name) {
  const filename = path.resolve(__dirname, '../src/main', name);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  return (modules, env = {}) => {
    const exports = {};
    vm.runInNewContext(outputText, {
      exports, Buffer, process: { env, pid: process.pid, platform: process.platform },
      console: { error() {} },
      require(name) {
        assert.ok(Object.hasOwn(modules, name), 'unexpected dependency: ' + name);
        return modules[name];
      },
    }, { filename });
    return exports;
  };
}
const loadCredentials = moduleSource('credentials.ts');
const loadAtomic = moduleSource('atomic-write.ts');

function fixture(t) {
  const temp = path.resolve(os.tmpdir());
  const work = fs.mkdtempSync(path.join(temp, 'ensoul-credential-no-user-data-'));
  const folder = path.relative(temp, path.resolve(work));
  assert.match(folder, /^ensoul-credential-no-user-data-[A-Za-z0-9]+$/);
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const profile = path.join(work, 'profile', 'ensoul');
  const file = path.join(profile, 'credentials.json');
  const reads = [];
  const writes = [];
  const io = { denyRead: false, denyRename: 0, denyEveryRename: false };
  const env = {};
  const disk = {
    ...fs,
    readFileSync(fileName, ...args) {
      if (fileName === file) {
        reads.push(fs.existsSync(file + '.lock'));
        if (io.denyRead) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
      }
      return fs.readFileSync(fileName, ...args);
    },
    renameSync(source, target) {
      if (target === file) {
        writes.push(fs.existsSync(file + '.lock'));
        if (io.denyEveryRename || io.denyRename > 0) {
          io.denyRename--;
          throw Object.assign(new Error('rename failed'), { code: 'EIO' });
        }
      }
      return fs.renameSync(source, target);
    },
  };
  const atomic = loadAtomic({ fs: disk, path, crypto });
  const creds = loadCredentials({
    fs: disk, path,
    './paths': { userDataPath: name => path.join(profile, name) },
    './chat-core': { readTextFile: filename => disk.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '') },
    './atomic-write': {
      ...atomic,
      withFileLockSync: (filename, operation) => atomic.withFileLockSync(filename, operation, { waitMs: 0 }),
    },
  }, env);
  function seedText(contents) {
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(file, contents);
  }
  function seed(keys) {
    seedText(JSON.stringify({ version: 1, keys }));
  }
  return {
    creds, file, seed, seedText, io, env, reads, writes,
    contents: () => fs.readFileSync(file),
    keys: () => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).keys,
    locked: () => fs.existsSync(file + '.lock'),
  };
}

test('modifying one credential reads disk under the lock even with a warm reader cache', t => {
  const f = fixture(t);
  f.seed({ alpha: 'test-initial' });
  assert.equal(f.creds.keyOf('alpha'), 'test-initial');
  // Simulate another cooperating writer completing before this modification locks.
  f.seed({ alpha: 'test-other-writer', beta: 'test-concurrent' });
  f.creds.setKey('alpha', 'test-user-change');
  assert.deepEqual(f.keys(), { alpha: 'test-user-change', beta: 'test-concurrent' });
  assert.ok(f.reads.includes(true));
  assert.deepEqual(f.writes, [true]);
  assert.equal(f.creds.keyOf('beta'), 'test-concurrent');
});

test('lock contention reports failure and cannot publish an unlocked write', t => {
  const f = fixture(t);
  f.seed({ alpha: 'test-previous' });
  fs.writeFileSync(f.file + '.lock', 'separate writer');
  assert.throws(() => f.creds.writeAll({ alpha: 'test-must-not-write' }), /写锁超时/);
  assert.deepEqual(f.keys(), { alpha: 'test-previous' });
  assert.deepEqual(f.writes, []);
  assert.equal(fs.readFileSync(f.file + '.lock', 'utf8'), 'separate writer');
});

test('migration merges only absent items against disk and leaves its reader cache unchanged on write failure', t => {
  const f = fixture(t);
  f.seed({ alpha: 'test-original' });
  assert.equal(f.creds.keyOf('alpha'), 'test-original');
  f.seed({ alpha: 'test-new-disk-value', beta: 'test-preexisting' });
  assert.equal(f.creds.mergeIn({ alpha: 'test-old-legacy', gamma: 'test-legacy' }), true);
  assert.deepEqual(f.keys(), { alpha: 'test-new-disk-value', beta: 'test-preexisting', gamma: 'test-legacy' });
  assert.equal(f.creds.mergeIn({ alpha: 'test-do-not-overwrite' }), false);
  f.io.denyEveryRename = true;
  assert.throws(() => f.creds.mergeIn({ delta: 'test-uncommitted' }), /rename failed/);
  assert.equal(f.creds.keyOf('delta'), '');
  assert.equal(Object.hasOwn(f.keys(), 'delta'), false);
  assert.equal(f.locked(), false);
});

test('an access failure does not replace the previous credentials with an empty source', t => {
  const f = fixture(t);
  f.seed({ alpha: 'test-keep' });
  f.io.denyRead = true;
  assert.throws(() => f.creds.setKey('beta', 'test-new'), /read denied/);
  assert.deepEqual(f.keys(), { alpha: 'test-keep' });
  assert.deepEqual(f.writes, []);
});

test('both changes and the synchronous configuration commit happen inside the same lock', t => {
  const f = fixture(t);
  const before = '\uFEFF{\r\n "version": 1,\r\n "keys": { "alpha": "test-previous", "beta": "test-keep" }\r\n}\r\n';
  f.seedText(before);
  f.env.ENSOUL_KEY_ALPHA = 'test-env-only';
  assert.equal(f.creds.keyOf('alpha'), 'test-env-only');
  const refusal = new Error('provider configuration failed');
  assert.throws(() => f.creds.withKeyChanges({ alpha: 'test-proposed', beta: '' }, () => {
    assert.equal(f.locked(), true);
    assert.deepEqual(f.keys(), { alpha: 'test-proposed' });
    assert.equal(f.creds.fileKeys().alpha, 'test-previous');
    throw refusal;
  }), error => error === refusal);
  assert.deepEqual(f.contents(), Buffer.from(before));
  assert.equal(f.locked(), false);
  assert.equal(f.creds.fileKeys().beta, 'test-keep');
  assert.deepEqual(f.writes, [true, true]);

  const receipt = f.creds.withKeyChanges({ alpha: 'test-accepted' }, () => 42);
  assert.equal(receipt, 42);
  assert.equal(f.creds.fileKeys().alpha, 'test-accepted');
  assert.equal(f.creds.keyOf('alpha'), 'test-env-only');
});

test('failed first creation rolls back to no file; no changes still commit without writing', t => {
  const f = fixture(t);
  assert.equal(f.creds.withKeyChanges({}, () => 'configuration only'), 'configuration only');
  assert.equal(fs.existsSync(f.file), false);
  assert.throws(() => f.creds.withKeyChanges({ alpha: 'test-draft' }, () => {
    assert.equal(f.locked(), true);
    assert.deepEqual(f.keys(), { alpha: 'test-draft' });
    throw new Error('configuration failed');
  }), /configuration failed/);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.creds.keyOf('alpha'), '');
  assert.equal(f.creds.withKeyChanges({ alpha: '' }, () => true), true);
  assert.equal(fs.existsSync(f.file), false);
  f.creds.setKey('alpha', 'test-first-success');
  assert.equal(f.creds.withKeyChanges({ alpha: 'test-first-success' }, () => true), true);
  assert.deepEqual(f.writes, [true, true]);
});

test('a rollback failure surfaces both errors and does not publish the failed edit to the cache', t => {
  const f = fixture(t);
  f.seed({ alpha: 'test-original' });
  assert.equal(f.creds.keyOf('alpha'), 'test-original');
  const refusal = new Error('config write failed');
  assert.throws(() => f.creds.withKeyChanges({ alpha: 'test-new' }, () => {
    f.io.denyRename = 1;
    throw refusal;
  }), error => error.name === 'AggregateError'
    && error.errors[0] === refusal && error.errors[1].message === 'rename failed');
  assert.equal(f.locked(), false);
  // Disk could not be rolled back. A subsequent read reports disk, never an optimistic cached edit.
  assert.equal(f.creds.keyOf('alpha'), 'test-new');
});
