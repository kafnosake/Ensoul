'use strict';

const fs = require('node:fs');

const EDGE = 640;
const CONCURRENCY = 2;
const MAX_PENDING = 24;
const MAX_CACHED = 48;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function revision(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

async function matchesSource({ file, version }) {
  if (await fs.promises.realpath(file) !== file) return false;
  const stat = await fs.promises.lstat(file);
  return stat.isFile() && revision(stat) === version;
}

function supported(bytes) {
  return bytes.subarray(0, 8).equals(PNG_MAGIC)
    || (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    || (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
}

function resize(sharp, bytes) {
  return sharp(bytes, { limitInputPixels: 32 * 1024 * 1024 })
    .autoOrient()
    .resize(EDGE, EDGE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80, alphaQuality: 100, effort: 0 })
    .toBuffer();
}

async function readImage(file, expected, size) {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
  const handle = await fs.promises.open(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || revision(opened) !== expected || (await fs.promises.realpath(file)) !== file) return null;
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return supported(bytes) ? bytes : null;
  } finally {
    await handle.close();
  }
}

/** 工作区授权由文件服务负责。这里缓存有限数量的缩略图，文件改版即重新生成。 */
function createThumbnailReader(render, onUnavailable = () => {}, { disk, workspace, canDecode = true } = {}) {
  const cache = new Map();
  const pending = new Map();
  const queue = [];
  let running = 0;
  let closed = false;
  let unavailable = !canDecode;
  let decoder;

  function loadDecoder() {
    return decoder ??= Promise.resolve().then(() => {
      if (render) return render;
      try {
        const sharp = require('sharp');
        return bytes => resize(sharp, bytes);
      } catch {
        unavailable = true;
        onUnavailable();
        return null;
      }
    });
  }

  async function run(job) {
    const source = { workspace, file: job.file, version: job.version };
    let thumbnail = null;
    let generated = false;
    try {
      let stored;
      if (disk && job.waiters.size) {
        try { stored = await disk.read(source); } catch { /* 磁盘缓存不可用时照常生成。 */ }
      }
      if (stored) {
        if (!closed && job.waiters.size && await matchesSource(source)) thumbnail = stored;
      } else if (!unavailable && !closed && job.waiters.size) {
        const convert = await loadDecoder();
        const bytes = convert && !closed && job.waiters.size ? await readImage(job.file, job.version, job.size) : null;
        const output = bytes && !closed && job.waiters.size ? await convert(bytes) : null;
        if (!closed && output?.length > 0 && output.length <= MAX_OUTPUT_BYTES && await matchesSource(source)) {
          thumbnail = output;
          generated = true;
        }
      }
    } catch { /* 损坏、正在替换或暂时不可读的源图由前端回退。 */ }
    if (!closed && thumbnail) {
      cache.set(job.key, thumbnail);
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
    }
    pending.delete(job.key);
    for (const finish of job.waiters) finish(closed ? null : thumbnail);
    try {
      if (disk && generated && !closed) {
        // 先让等待者发送首张缩略图，落盘仍占同一队列槽，避免无界并发写。
        await Promise.resolve();
        if (!closed) await disk.write(source, thumbnail);
      }
    } catch { /* 写缓存失败不影响已生成的缩略图。 */ }
    finally {
      running--;
      pump();
    }
  }

  function pump() {
    while (!closed && running < CONCURRENCY && queue.length) {
      running++;
      void run(queue.shift());
    }
  }

  function subscribe(job, signal) {
    return new Promise(resolve => {
      function finish(result) {
        job.waiters.delete(finish);
        signal?.removeEventListener('abort', abort);
        resolve(result);
      }
      function abort() {
        finish(null);
        if (job.waiters.size) return;
        const slot = queue.indexOf(job);
        if (slot < 0) return; // 已经开始的任务由 run 收尾。
        queue.splice(slot, 1);
        pending.delete(job.key);
      }
      job.waiters.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  return {
    get closed() { return closed; },
    read(file, stat, signal) {
      if (closed || (!disk && unavailable) || signal?.aborted || !IMAGE_EXT.test(file)
          || !stat.isFile() || stat.size < 8 || stat.size > MAX_SOURCE_BYTES) return null;
      const version = revision(stat);
      const key = file + '\0' + version;
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }
      let job = pending.get(key);
      if (!job) {
        if (pending.size >= MAX_PENDING) return null;
        job = { key, file, version, size: stat.size, waiters: new Set() };
        pending.set(key, job);
        queue.push(job);
      }
      const result = subscribe(job, signal);
      pump();
      return result;
    },
    close() {
      closed = true;
      for (const job of pending.values()) {
        for (const finish of job.waiters) finish(null);
      }
      pending.clear();
      queue.length = 0;
      cache.clear();
    },
  };
}

module.exports = { createThumbnailReader, thumbnailVersion: revision };
