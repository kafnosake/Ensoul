'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const red = Buffer.from('UklGRlwAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAAiIiIiABWUDggMAAAABACAJ0BKgIAAgABQCYloAJ0ugH4AfgAA8gA/vPfZ/7aGdUJf7cf/2VfCZH/skAAAA==', 'base64');
const blue = Buffer.from('UklGRlwAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAAd3d3dwBWUDggMAAAANABAJ0BKgIAAgABQCYloAJ0ugH4AAOwAP71J1/+9gvuM/3Gf/W7/8pV4LG5vgAAAA==', 'base64');
const profile = 'webp:640:q80:a100:e0:v1';

function fixture(t) {
  const parent = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ensoul-thumbnail-cache-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^ensoul-thumbnail-cache-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { createThumbnailCache } = require('../plugins/file-preview/thumbnail-cache.cjs');
  const directory = path.join(fs.realpathSync.native(root), 'cache');
  const workspace = path.join(root, 'work');
  const file = path.join(workspace, 'project', 'image.png');
  const source = { workspace, file, version: '30:90:1000:25:30' };
  return { root, directory, source, createThumbnailCache,
    cache: (settings, options) => createThumbnailCache(directory, settings ?? profile, options),
  };
}

test('a new cache instance hits only the same workspace, source revision and conversion profile', async (t) => {
  const { cache, directory, source } = fixture(t);
  assert.equal(await cache().read(source), null);
  assert.equal(fs.existsSync(directory), false, 'a read miss creates no cache directory');
  assert.equal(await cache().write(source, red), true);
  assert.deepEqual(await cache().read(source), red);
  assert.equal(await cache('webp:640:q80:a100:e0:v2').read(source), null);
  assert.equal(await cache().read({ ...source, version: 'same mtime and different ctime' }), null);
  assert.equal(await cache().read({ ...source, workspace: path.dirname(source.file) }), null);
  assert.equal(await cache().read({ ...source, file: path.join(source.workspace, 'other.png') }), null);
});

test('a replacement occupies one bounded slot without returning another file or an old version', async (t) => {
  const { cache, directory, source } = fixture(t);
  const disk = cache(undefined, { slots: 1 });
  const other = { ...source, file: path.join(source.workspace, 'other.png') };
  const replaced = { ...other, version: 'new revision' };
  assert.equal(await disk.write(source, red), true);
  assert.equal(await disk.write(other, blue), true);
  assert.equal(await disk.read(source), null);
  assert.deepEqual(await disk.read(other), blue);
  assert.equal(await disk.write(replaced, red), true);
  assert.equal(await disk.read(other), null);
  assert.deepEqual(await disk.read(replaced), red);
  assert.equal(fs.readdirSync(directory).length, 1);
});

test('invalid or oversized WebP writes leave a valid cached result and corrupt contents miss', async (t) => {
  const { cache, directory, source } = fixture(t);
  const disk = cache();
  assert.equal(await disk.write(source, red), true);
  assert.equal(await disk.write(source, Buffer.concat([blue, Buffer.alloc(1)])), false);
  assert.equal(await disk.write(source, Buffer.alloc(256 * 1024)), false);
  assert.deepEqual(await disk.read(source), red);
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const contents = fs.readFileSync(file);
  // Flip compressed payload data while leaving a well-formed RIFF container.
  contents[contents.length - 6] ^= 1;
  fs.writeFileSync(file, contents);
  assert.equal(await disk.read(source), null);
  assert.equal(await disk.write(source, blue), true);
  assert.deepEqual(await disk.read(source), blue);
});

test('competing cache instances publish a complete entry and leave a single ready slot', async (t) => {
  const { cache, directory, source } = fixture(t);
  const first = cache(undefined, { slots: 1 });
  const second = cache(undefined, { slots: 1 });
  const other = { ...source, version: 'different in-flight revision' };
  const written = await Promise.all([first.write(source, red), second.write(other, blue)]);
  assert.ok(written.some(Boolean));
  const candidates = [await first.read(source), await second.read(other)];
  assert.equal(candidates.filter(Boolean).length, 1);
  if (candidates[0]) assert.deepEqual(candidates[0], red);
  if (candidates[1]) assert.deepEqual(candidates[1], blue);
  assert.equal(fs.readdirSync(directory).length, 1);
});

test('external files and unsafe or unavailable cache directories degrade to a miss', async (t) => {
  const { cache, root, directory, source, createThumbnailCache } = fixture(t);
  const outside = { ...source, file: path.join(root, 'elsewhere.png') };
  assert.equal(await cache().write(outside, red), false);
  assert.equal(await cache().read(outside), null);
  assert.equal(fs.existsSync(directory), false);
  fs.writeFileSync(directory, 'cache directory path occupied');
  assert.equal(await cache().write(source, red), false);
  assert.equal(await cache().read(source), null);
  assert.equal(fs.readFileSync(directory, 'utf8'), 'cache directory path occupied');

  const actual = path.join(root, 'actual');
  const alias = path.join(root, 'aliased');
  fs.mkdirSync(actual);
  fs.symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasedCache = createThumbnailCache(path.join(alias, 'cache'), profile);
  assert.equal(await aliasedCache.write(source, red), false);
  assert.equal(await aliasedCache.read(source), null);
  assert.deepEqual(fs.readdirSync(actual), []);
});
