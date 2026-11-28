'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
const entry = path.join(root, 'plugins/file-preview/index.js');
const requirePlugin = createRequire(entry);
const sharp = requirePlugin('sharp');

function temporary(t) {
  const parent = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'ensoul-preview-thumbnails-'));
  t.after(() => {
    assert.equal(path.dirname(dir), parent);
    assert.match(path.basename(dir), /^ensoul-preview-thumbnails-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function setup(t, { noSharp = false, sharpFails = false, convert, sandbox, workspacePath, userData, headless, noWorkspace, beforeDiskRead, beforeDiskWrite } = {}) {
  const dir = sandbox || temporary(t);
  const workspace = workspacePath || path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  let handler;
  let closed = false;
  const fakeServer = {
    on() {}, unref() {},
    address: () => ({ port: 12345 }),
    listen(port, host, ready) {
      assert.equal(host, '127.0.0.1');
      ready();
    },
    close() { closed = true; },
  };
  const fileSystem = {
    ...fs,
    createReadStream(source, options = {}) {
      return {
        on() {},
        pipe(res) {
          const raw = fs.readFileSync(source);
          res.end(raw.subarray(options.start ?? 0, options.end === undefined ? raw.length : options.end + 1));
        },
      };
    },
  };
  const metrics = { opens: 0, sharpLoads: 0 };
  const thumbModule = { exports: {} };
  const thumbnailSource = path.join(path.dirname(entry), 'thumbnails.cjs');
  vm.runInNewContext(fs.readFileSync(thumbnailSource, 'utf8'), {
    module: thumbModule, Buffer,
    require(name) {
      if (name === 'node:fs') {
        return { ...fs, promises: { ...fs.promises, open(file, flags) {
          metrics.opens++;
          return fs.promises.open(file, flags);
        } } };
      }
      if (name === 'sharp') {
        metrics.sharpLoads++;
        if (sharpFails) throw new Error('the JS package resolved, but its native module cannot load');
      }
      return requirePlugin(name);
    },
  }, { filename: thumbnailSource });
  const writes = [];
  const req = (name) => {
    if (name === 'electron') return { app: { getPath(key) {
      assert.equal(key, 'userData');
      return userData;
    } } };
    if (name === './thumbnail-cache.cjs') {
      const create = requirePlugin(name).createThumbnailCache;
      return { createThumbnailCache(location, profile) {
        const disk = create(location, profile);
        return disk && {
          async read(key) {
            await beforeDiskRead?.(key);
            return disk.read(key);
          },
          write(key, bytes) {
            const saved = beforeDiskWrite
              ? Promise.resolve().then(() => beforeDiskWrite(key, bytes)).then(() => disk.write(key, bytes))
              : disk.write(key, bytes);
            writes.push(saved);
            return saved;
          },
        };
      } };
    }
    if (name === './thumbnails.cjs') return {
      ...thumbModule.exports,
      createThumbnailReader: (render, unavailable, options) => thumbModule.exports.createThumbnailReader(render ?? convert, unavailable, options),
    };
    if (name === 'fs') return fileSystem;
    if (name === 'http') return { createServer(serve) { handler = serve; return fakeServer; } };
    return requirePlugin(name);
  };
  req.resolve = (name) => {
    if (noSharp && name === 'sharp') throw new Error('optional module missing');
    return requirePlugin.resolve(name);
  };
  const context = { module: { exports: {} }, require: req, URL, AbortController, Buffer, t: text => text, setInterval: () => ({}), clearInterval() {}, process: { cwd: () => workspace } };
  vm.runInNewContext(fs.readFileSync(entry, 'utf8'), context);
  const plugin = context.module.exports;
  plugin.setup({ workspace: noWorkspace ? '' : workspace, headless, dataPath: rel => path.join(dir, rel), panels: () => [], log() {}, addTool() {} });
  t.after(() => plugin.dispose());
  const readState = () => JSON.parse(fs.readFileSync(path.join(dir, '.ensoul/state/file-preview.json'), 'utf8'));
  const state = readState();
  function request(file, { query = '?thumb=1', method = 'GET', headers = {}, token = state.token } = {}) {
    const encoded = file.replaceAll('\\', '/').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    let response;
    const result = new Promise((resolve, reject) => {
      response = Object.assign(new EventEmitter(), {
        destroyed: false,
        writeHead(status, headers) { Object.assign(this, { status, headers }); },
        end(data) { resolve({ status: this.status, headers: this.headers, body: Buffer.from(data ?? '') }); },
        destroy(error) {
          this.destroyed = true;
          this.emit('close');
          if (error) reject(error); else resolve({ status: 0 });
        },
      });
      Promise.resolve(handler({ method, url: '/fs/' + token + '/' + encoded + query, headers }, response)).catch(reject);
    });
    result.disconnect = () => response.destroy();
    return result;
  }
  return { dir, workspace, state, readState, request, metrics, writes, dispose: () => { plugin.dispose(); assert.ok(closed); } };
}

async function png(file, width = 1000, height = 700) {
  const raw = Buffer.alloc(width * height * 4);
  for (let pixel = 0, byte = 0; byte < raw.length; pixel++, byte += 4) {
    raw[byte] = (pixel * 13) % 251;
    raw[byte + 1] = (pixel * 19 + Math.floor(pixel / width)) % 253;
    raw[byte + 2] = (pixel * 23) % 249;
    raw[byte + 3] = pixel % 256;
  }
  await sharp(raw, { raw: { width, height, channels: 4 } }).png().toFile(file);
  return raw;
}

test('the negotiated route resizes a workspace PNG and preserves source bytes for original Range and HEAD', async (t) => {
  const { workspace, state, request, metrics } = setup(t);
  const file = path.join(workspace, 'image #%.png');
  await png(file);
  const source = fs.readFileSync(file);
  assert.equal(state.thumbnail, true);
  assert.deepEqual(metrics, { opens: 0, sharpLoads: 0 });
  const { status, headers, body } = await request(file);
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'image/webp');
  assert.equal(headers['cache-control'], 'no-store');
  const info = await sharp(body).metadata();
  assert.deepEqual([info.width, info.height, info.hasAlpha], [640, 448, true]);
  assert.ok(body.length < source.length);
  const head = await request(file, { method: 'HEAD' });
  assert.equal(head.headers['content-length'], body.length);
  assert.equal(head.body.length, 0);
  const range = await request(file, { headers: { range: 'bytes=0-99999999' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers['content-length'], body.length);
  assert.deepEqual(range.body, body);
  const originalHead = await request(file, { method: 'HEAD', query: '' });
  assert.equal(originalHead.headers['content-length'], source.length);
  const originalRange = await request(file, { query: '', headers: { range: 'bytes=0-15' } });
  assert.deepEqual(originalRange.body, source.subarray(0, 16));
  assert.deepEqual(fs.readFileSync(file), source);
  assert.deepEqual(metrics, { opens: 1, sharpLoads: 1 }, 'HEAD and Range reused the first resize');
  const second = path.join(workspace, 'second.png');
  fs.copyFileSync(file, second);
  assert.equal((await request(second)).status, 200);
  assert.deepEqual(metrics, { opens: 2, sharpLoads: 1 }, 'a new image reuses Sharp initialization');
});

test('WebP keeps unscaled alpha values and orients the JPEG before sizing', async (t) => {
  const { workspace, request } = setup(t);
  const alphaFile = path.join(workspace, 'alpha.png');
  const alpha = await png(alphaFile, 63, 41);
  const result = await request(alphaFile);
  assert.equal(result.status, 200);
  const actual = await sharp(result.body).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([actual.info.width, actual.info.height], [63, 41]);
  for (let index = 3; index < alpha.length; index += 4) assert.equal(actual.data[index], alpha[index]);
  const orientedFile = path.join(workspace, 'orientation.jpg');
  await sharp({ create: { width: 900, height: 600, channels: 3, background: '#f08' } })
    .jpeg().withMetadata({ orientation: 6 }).toFile(orientedFile);
  const oriented = await request(orientedFile);
  const { width, height } = await sharp(oriented.body).metadata();
  assert.deepEqual([width, height], [427, 640]);
});

test('the ordinary token gate still applies and unavailable/unsupported thumbnails return a small fallback response', async (t) => {
  const { dir, workspace, request } = setup(t);
  const outside = path.join(dir, 'outside.png');
  const file = path.join(workspace, 'inside.png');
  await png(outside, 10, 10);
  fs.copyFileSync(outside, file);
  assert.equal((await request(file, { token: 'wrong' })).status, 403);
  assert.equal((await request(outside)).status, 403);
  const link = path.join(workspace, 'external-link');
  if (process.platform === 'win32') fs.symlinkSync(dir, link, 'junction');
  else fs.symlinkSync(dir, link, 'dir');
  assert.equal((await request(path.join(link, 'outside.png'))).status, 403);
  const fake = path.join(workspace, 'fake.png');
  fs.writeFileSync(fake, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const bad = await request(fake);
  assert.equal(bad.status, 404);
  assert.equal(bad.body.length, 0);
  const oversized = path.join(workspace, 'oversized.png');
  fs.copyFileSync(file, oversized);
  fs.truncateSync(oversized, 32 * 1024 * 1024 + 1);
  assert.equal((await request(oversized)).status, 404);
  const missing = setup(t, { noSharp: true });
  assert.equal(missing.state.thumbnail, false);
});

test('the cache coalesces duplicates and expires after byte replacement with the same size and mtime', async (t) => {
  const { createThumbnailReader } = requirePlugin('./thumbnails.cjs');
  const dir = temporary(t);
  const file = path.join(dir, 'same.png');
  await png(file, 65, 41);
  let calls = 0;
  const reader = createThumbnailReader(async () => Buffer.from(String(++calls)));
  t.after(() => reader.close());
  const stat = fs.statSync(file);
  const [cold, joined] = await Promise.all([reader.read(file, stat), reader.read(file, stat)]);
  assert.equal(cold.toString(), '1');
  assert.equal(cold, joined);
  assert.equal(await reader.read(file, stat), cold);
  const replacement = path.join(dir, 'replacement.png');
  const raw = fs.readFileSync(file);
  raw[raw.length - 1] ^= 1;
  fs.writeFileSync(replacement, raw);
  fs.utimesSync(replacement, stat.atime, stat.mtime);
  fs.renameSync(replacement, file);
  assert.equal((await reader.read(file, fs.statSync(file))).toString(), '2');
});

test('queued conversions are bounded and disposal releases waiters and prevents new work', { timeout: 3000 }, async (t) => {
  const { createThumbnailReader } = requirePlugin('./thumbnails.cjs');
  const dir = temporary(t);
  const source = path.join(dir, 'image.png');
  await png(source, 8, 8);
  let started = 0;
  const releases = [];
  let ready;
  const readyToCheck = new Promise(resolve => { ready = resolve; });
  const reader = createThumbnailReader(() => new Promise(resolve => {
    releases.push(resolve);
    if (++started === 2) ready();
  }));
  t.after(() => { reader.close(); for (const release of releases) release(null); });
  const jobs = Array.from({ length: 30 }, (_, n) => {
    const file = path.join(dir, `${n}.png`);
    fs.copyFileSync(source, file);
    return reader.read(file, fs.statSync(file));
  });
  await readyToCheck;
  assert.equal(started, 2);
  assert.equal(await jobs.at(-1), null);
  reader.close();
  assert.ok((await Promise.all(jobs)).every(job => job === null));
  for (const release of releases) release(Buffer.from('finished'));
  assert.equal(await reader.read(source, fs.statSync(source)), null);
  assert.equal(started, 2);
});

test('native Sharp failure is probed lazily once before any image is opened', async (t) => {
  const f = setup(t, { sharpFails: true });
  const files = [path.join(f.workspace, 'first.png'), path.join(f.workspace, 'second.png')];
  await Promise.all(files.map(file => png(file, 8, 8)));
  assert.equal(f.state.thumbnail, true, 'the JS package can resolve before native initialization');
  assert.deepEqual(f.metrics, { opens: 0, sharpLoads: 0 });

  const responses = await Promise.all(files.map(file => f.request(file)));
  assert.ok(responses.every(response => response.status === 404 && response.body.length === 0));
  assert.deepEqual(f.metrics, { opens: 0, sharpLoads: 1 });
  assert.equal(f.readState().thumbnail, false);
  assert.equal((await f.request(files[0])).status, 404);
  assert.deepEqual(f.metrics, { opens: 0, sharpLoads: 1 });
});

test('disconnect removes an abandoned queued file while a shared file still serves its remaining requester', { timeout: 3000 }, async (t) => {
  const started = [];
  const releases = new Map();
  let signalRunning;
  let signalNext;
  const running = new Promise(resolve => { signalRunning = resolve; });
  const next = new Promise(resolve => { signalNext = resolve; });
  const f = setup(t, { convert(bytes) {
    const image = bytes[8];
    started.push(image);
    if (started.length === 2) signalRunning();
    if (started.length === 3) signalNext(image);
    return new Promise(resolve => releases.set(image, resolve));
  } });
  t.after(() => { for (const release of releases.values()) release(null); });
  const file = id => path.join(f.workspace, id + '.png');
  for (const id of [1, 2, 3, 4]) fs.writeFileSync(file(id), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, id]));

  const first = f.request(file(1));
  const second = f.request(file(2));
  await running;
  const abandoned = f.request(file(3));
  const partial = f.request(file(4));
  const shared = f.request(file(4));
  abandoned.disconnect();
  partial.disconnect();
  releases.get(1)(Buffer.from('first'));
  assert.equal(await next, 4, 'the disconnected slot must never start');
  assert.equal(f.metrics.opens, 3);
  releases.get(2)(Buffer.from('second'));
  releases.get(4)(Buffer.from('shared'));
  assert.deepEqual((await Promise.all([first, second, shared])).map(response => response.status), [200, 200, 200]);
  assert.equal((await shared).body.toString(), 'shared');
});

test('a second preview instance hits the private cache without reading or decoding the original', async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  const cold = setup(t, { sandbox, userData });
  const file = path.join(cold.workspace, 'cached.png');
  await png(file, 50, 40);
  const first = await cold.request(file);
  assert.equal(first.status, 200);
  assert.equal(await cold.writes[0], true);
  cold.dispose();

  const warm = setup(t, { sandbox, userData, noSharp: true });
  const second = await warm.request(file);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(warm.metrics, { opens: 0, sharpLoads: 0 });
  assert.equal(warm.writes.length, 0);

  const before = fs.statSync(file);
  const changed = fs.readFileSync(file);
  changed[changed.length - 1] ^= 1;
  const replacement = file + '.new';
  fs.writeFileSync(replacement, changed);
  fs.utimesSync(replacement, before.atime, before.mtime);
  fs.renameSync(replacement, file);
  assert.equal((await warm.request(file)).status, 404);
  fs.unlinkSync(file);
  assert.equal((await warm.request(file)).status, 404);
});

test('a disk hit cannot return a source deleted while awaiting the cache', async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  const cold = setup(t, { sandbox, userData });
  const file = path.join(cold.workspace, 'disappears.png');
  await png(file, 22, 22);
  assert.equal((await cold.request(file)).status, 200);
  assert.equal(await cold.writes[0], true);
  cold.dispose();

  const warm = setup(t, { sandbox, userData, sharpFails: true, beforeDiskRead(key) {
    assert.equal(key.file, file);
    fs.unlinkSync(file);
  } });
  assert.equal((await warm.request(file)).status, 404);
  assert.deepEqual(warm.metrics, { opens: 0, sharpLoads: 0 });
});

test('the ordinary file route cannot read private cached data through inside, authorized or linked paths', async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  const cold = setup(t, { sandbox, workspacePath: sandbox, userData });
  const picture = path.join(sandbox, 'visible.png');
  await png(picture, 31, 25);
  assert.equal((await cold.request(picture)).status, 200);
  assert.equal(await cold.writes[0], true);
  const cache = path.join(userData, 'file-preview-thumbnail-cache');
  const entry = fs.readdirSync(cache).find(name => name.endsWith('.cache'));
  assert.ok(entry);

  const artifact = path.join(cache, entry);
  assert.equal((await cold.request(artifact, { query: '' })).status, 403);
  const alias = path.join(sandbox, 'cache-alias');
  fs.symlinkSync(cache, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await cold.request(path.join(alias, entry), { query: '' })).status, 403);
  const hard = path.join(sandbox, 'hardlink.bin');
  fs.linkSync(artifact, hard);
  assert.equal((await cold.request(hard, { query: '' })).status, 403);
  const ordinary = path.join(sandbox, 'ordinary.png');
  fs.linkSync(picture, ordinary);
  assert.equal((await cold.request(ordinary, { query: '' })).status, 200);
  cold.dispose();

  fs.writeFileSync(path.join(sandbox, '.ensoul/state/file-preview.json'), JSON.stringify({ allow: [artifact] }));
  const authorized = setup(t, { sandbox, userData });
  assert.equal((await authorized.request(artifact, { query: '' })).status, 403);
});

test('headless preview generates only its in-memory thumbnail even with a stub Electron userData path', async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  const f = setup(t, { sandbox, userData, headless: true });
  const file = path.join(f.workspace, 'cached.png');
  await png(file, 21, 21);
  assert.equal((await f.request(file)).status, 200);
  assert.equal(f.writes.length, 0);
  assert.equal(fs.existsSync(path.join(userData, 'file-preview-thumbnail-cache')), false);
});

test('a blocked or failed cache write does not delay or remove the generated response', { timeout: 3000 }, async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  let reportStarted;
  let failWrite;
  const started = new Promise(resolve => { reportStarted = resolve; });
  const f = setup(t, { sandbox, userData, beforeDiskWrite() {
    return new Promise((resolve, reject) => {
      failWrite = reject;
      reportStarted();
    });
  } });
  t.after(() => failWrite?.(new Error('test ended')));
  const file = path.join(f.workspace, 'write-fails.png');
  await png(file, 20, 20);
  const first = await f.request(file);
  await started;
  assert.equal(first.status, 200);
  failWrite(new Error('synthetic cache write failure'));
  await assert.rejects(f.writes[0], /synthetic cache write failure/);
  assert.deepEqual((await f.request(file)).body, first.body);
  assert.deepEqual(f.metrics, { opens: 1, sharpLoads: 1 });
});

test('preview without an explicitly selected workspace never persists thumbnails of its cwd', async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  const f = setup(t, { sandbox, userData, noWorkspace: true });
  const file = path.join(f.workspace, 'cwd.png');
  await png(file, 21, 21);
  assert.equal((await f.request(file)).status, 200);
  assert.equal(f.writes.length, 0);
  assert.equal(fs.existsSync(path.join(userData, 'file-preview-thumbnail-cache')), false);
});

test('an authorized workspace alias reuses the canonical workspace cache key', async (t) => {
  const sandbox = temporary(t);
  const userData = path.join(sandbox, 'private');
  fs.mkdirSync(userData, { mode: 0o700 });
  const cold = setup(t, { sandbox, userData });
  const file = path.join(cold.workspace, 'canonical.png');
  await png(file, 21, 21);
  const first = await cold.request(file);
  assert.equal(first.status, 200);
  assert.equal(await cold.writes[0], true);
  cold.dispose();

  const alias = path.join(sandbox, 'workspace-alias');
  fs.symlinkSync(cold.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(sandbox, '.ensoul/state/file-preview.json'), JSON.stringify({ allow: [file] }));
  const warm = setup(t, { sandbox, workspacePath: alias, userData, noSharp: true });
  const response = await warm.request(path.join(alias, 'canonical.png'));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, first.body);
  assert.deepEqual(warm.metrics, { opens: 0, sharpLoads: 0 });
});
