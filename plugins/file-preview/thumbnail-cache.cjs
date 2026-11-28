'use strict';

const { constants, promises: fs } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');

const CACHE_FORMAT = 1;
const MAX_SLOTS = 256;
const MAX_ENTRY_BYTES = 256 * 1024;
const DIGEST_BYTES = 32;
const HEADER_BYTES = DIGEST_BYTES * 2;
const UID = process.getuid?.();
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const digest = value => createHash('sha256').update(value).digest();
const canonicalCase = value => process.platform === 'win32' ? value.toLowerCase() : value;
const isPrivate = stat => UID === undefined || (stat.uid === UID && (stat.mode & 0o077) === 0);
const isCacheFile = stat => stat.isFile() && stat.nlink === 1 && isPrivate(stat);

function isWebP(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20 || bytes.length > MAX_ENTRY_BYTES - HEADER_BYTES
      || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8
      || bytes.toString('ascii', 8, 12) !== 'WEBP') return false;
  let hasImage = false;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false;
    const type = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size & 1);
    if (offset > bytes.length) return false;
    if (size && (type === 'VP8 ' || type === 'VP8L')) hasImage = true;
  }
  return hasImage;
}

/** 只有源文件授权且版本已知时才查缓存。调用方继续负责核对源文件和授权。 */
function createThumbnailCache(directory, profile, { slots = MAX_SLOTS } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || typeof profile !== 'string' || !profile
      || !Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) return null;
  const root = path.resolve(directory);

  function entryOf(source) {
    const { workspace, file, version } = source ?? {};
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || typeof file !== 'string' || !path.isAbsolute(file)
        || typeof version !== 'string' || !version) return null;
    const relative = path.relative(workspace, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const identity = [canonicalCase(path.resolve(workspace)), canonicalCase(path.resolve(file))];
    const slot = digest(JSON.stringify(identity)).readUInt16BE(0) % slots;
    const key = digest(JSON.stringify([CACHE_FORMAT, ...identity, profile, version]));
    return { file: path.join(root, `${slot}.cache`), key };
  }

  async function sameRealPath(candidate) {
    return canonicalCase(await fs.realpath(candidate)) === canonicalCase(candidate);
  }

  async function privateDirectory(create) {
    try {
      const stat = await fs.lstat(root);
      return stat.isDirectory() && isPrivate(stat) && await sameRealPath(root);
    } catch (error) {
      if (!create || error?.code !== 'ENOENT' || !await sameRealPath(path.dirname(root))) return false;
      try { await fs.mkdir(root, { mode: 0o700 }); }
      catch (mkdirError) { if (mkdirError?.code !== 'EEXIST') return false; }
      return privateDirectory(false);
    }
  }

  async function read(source) {
    const entry = entryOf(source);
    if (!entry) return null;
    let handle;
    try {
      if (!await privateDirectory(false)) return null;
      const before = await fs.lstat(entry.file);
      if (!isCacheFile(before) || before.size <= HEADER_BYTES || before.size > MAX_ENTRY_BYTES) return null;
      handle = await fs.open(entry.file, READ_FLAGS);
      const opened = await handle.stat();
      if (!isCacheFile(opened) || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) return null;
      const data = Buffer.allocUnsafe(opened.size);
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      const bytes = data.subarray(HEADER_BYTES);
      return data.subarray(0, DIGEST_BYTES).equals(entry.key) && isWebP(bytes)
        && data.subarray(DIGEST_BYTES, HEADER_BYTES).equals(digest(bytes)) ? bytes : null;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function write(source, bytes) {
    const entry = entryOf(source);
    if (!entry || !isWebP(bytes)) return false;
    const moved = Buffer.concat([entry.key, digest(bytes), bytes]);
    // 每槽最多一份提交结果和一份临时文件。中断留下的临时文件不供读取，竞争时直接放弃落盘。
    const temporary = entry.file + '.pending';
    let handle;
    let ownsTemporary = false;
    try {
      if (!await privateDirectory(true)) return false;
      try { if (!isCacheFile(await fs.lstat(entry.file))) return false; }
      catch (error) { if (error?.code !== 'ENOENT') return false; }
      handle = await fs.open(temporary, 'wx', 0o600);
      ownsTemporary = true;
      await handle.writeFile(moved);
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, entry.file);
      ownsTemporary = false;
      return true;
    } catch {
      return false;
    } finally {
      await handle?.close().catch(() => {});
      if (ownsTemporary) await fs.unlink(temporary).catch(() => {});
    }
  }

  return { read, write };
}

module.exports = { createThumbnailCache };
