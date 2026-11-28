'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');
const { deflateSync } = require('node:zlib');

function compile(name) {
  const filename = path.resolve(__dirname, '../src/renderer/ui', name + '.ts');
  return ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

const open = {};
vm.runInNewContext(compile('file-open'), { exports: open, require: () => ({}) });
const source = compile('png-prompt');

function parser(fetch, allocations = []) {
  const exports = {};
  const trackBytes = new Proxy(Uint8Array, {
    construct(type, args) {
      const bytes = Reflect.construct(type, args);
      if (typeof args[0] === 'number') allocations.push(bytes.byteLength);
      return bytes;
    },
  });
  vm.runInNewContext(source, {
    exports, fetch, TextDecoder, ReadableStream, DecompressionStream, Uint8Array: trackBytes,
    require(name) { assert.equal(name, './file-open'); return open; },
  });
  return exports.pngPromptFromFile;
}

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const crc = Buffer.alloc(4);
const keyword = Buffer.from('prompt\0');
const header = (type, count) => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(count);
  bytes.write(type, 4, 'ascii');
  return bytes;
};
const chunk = (type, bytes = Buffer.alloc(0)) => Buffer.concat([header(type, bytes.length), bytes, crc]);
const end = chunk('IEND');
const payload = (positive = '双语 prompt') => JSON.stringify({
  '1': { inputs: { instruction: positive } },
  '2': { inputs: { text: 'negative' } },
  '3': { class_type: 'KSampler', inputs: { positive: ['1', 0], negative: ['2', 0], steps: 15, seed: 123 } },
  '4': { class_type: 'EmptyLatentImage', inputs: { width: 1280, height: 720 } },
});
const text = (value = payload(), encoding) => chunk('tEXt', Buffer.concat([keyword, Buffer.from(value, encoding)]));
const international = (compressed) => chunk('iTXt', Buffer.concat([
  keyword, Buffer.from([Number(compressed), 0]), Buffer.from('zh-CN\0生成提示词\0'),
  compressed ? deflateSync(payload()) : Buffer.from(payload()),
]));
const compressed = (value = payload()) => chunk('zTXt', Buffer.concat([keyword, Buffer.from([0]), deflateSync(value)]));
const json = value => JSON.parse(JSON.stringify(value));

function fixture(parts) {
  const iterator = parts[Symbol.iterator]();
  const metrics = { pulled: 0, cancelled: false, whole: false, urls: [] };
  const body = new ReadableStream({
    pull(controller) {
      const next = iterator.next();
      if (next.done) return controller.close();
      metrics.pulled += next.value.byteLength;
      controller.enqueue(next.value);
    },
    cancel() { metrics.cancelled = true; },
  }, { highWaterMark: 0 });
  const allocations = [];
  const run = parser(async url => {
    metrics.urls.push(url);
    return { ok: true, body, arrayBuffer() { metrics.whole = true; throw new Error('full-file read'); } };
  }, allocations);
  return { run, metrics, allocations };
}

test('stops a file URL stream at an early prompt without requesting any pixel chunks', async () => {
  const pngText = text();
  function* chunks() {
    yield signature;
    yield pngText;
    for (let i = 0; i < 32; i++) yield Buffer.alloc(1024 * 1024);
  }
  const { run, metrics } = fixture(chunks());
  assert.deepEqual(json(await run('D:\\fixture\\a #?.png')), {
    positive: '双语 prompt', negative: 'negative', params: { steps: 15, seed: 123, size: '1280x720' },
  });
  assert.deepEqual(metrics, {
    pulled: signature.length + pngText.length, cancelled: true, whole: false, urls: ['file:///D:/fixture/a%20%23%3F.png'],
  });
});

test('finds text after a large IDAT on the same stream and skips non-prompt text', async () => {
  const span = 20 * 1024 * 1024;
  const pixelBatch = Buffer.alloc(128 * 1024);
  const other = chunk('tEXt', Buffer.from('comment\0' + payload('not a prompt')));
  const pngText = text();
  function* chunks() {
    yield signature;
    yield header('IDAT', span);
    for (let i = 0; i < span / pixelBatch.length; i++) yield pixelBatch;
    yield crc;
    yield other;
    for (const value of pngText) yield Buffer.from([value]);
    yield end;
  }
  const { run, metrics, allocations } = fixture(chunks());
  const uri = 'file:///D:/fixture/existing%23.png';
  assert.equal((await run(uri))?.positive, '双语 prompt');
  assert.ok(Math.max(...allocations) < 1024, 'the parser allocates only metadata buffers for the 20 MiB stream');
  assert.deepEqual(metrics, {
    pulled: signature.length + 12 + span + other.length + pngText.length,
    cancelled: true, whole: false, urls: [uri],
  });
});

test('supports legacy UTF-8 text, Latin-1 text, both standard iTXt modes and zTXt', async () => {
  for (const [piece, expected] of [
    [text(), '双语 prompt'],
    [text(payload('Grüße'), 'latin1'), 'Grüße'],
    [chunk('iTXt', Buffer.concat([keyword, Buffer.from(payload())])), '双语 prompt'],
    [international(false), '双语 prompt'],
    [international(true), '双语 prompt'],
    [compressed(), '双语 prompt'],
  ]) {
    const contents = Buffer.concat([signature, piece, end]);
    const { run, metrics } = fixture(Array.from(contents, byte => Buffer.from([byte])));
    assert.equal((await run('/some/image.png'))?.positive, expected);
    assert.equal(metrics.whole, false);
    assert.equal(metrics.cancelled, true);
  }
});

test('stops at IEND and rejects truncated text or an invalid PNG signature', async () => {
  for (const [parts, expectedBytes] of [
    [[signature, end, text()], signature.length + end.length],
    [[Buffer.from('not a PNG'), text()], 9],
    [[signature, text().subarray(0, -3)], null],
  ]) {
    const { run, metrics } = fixture(parts);
    assert.equal(await run('/some/image.png'), null);
    assert.equal(metrics.whole, false);
    if (expectedBytes !== null) {
      assert.equal(metrics.pulled, expectedBytes);
      assert.equal(metrics.cancelled, true);
    }
  }
});

test('rejects an oversized prompt payload or a prompt that exceeds the decompression limit', async () => {
  const maxText = 16 * 1024 * 1024;
  const { run, metrics } = fixture([signature, header('tEXt', maxText + 1), keyword]);
  assert.equal(await run('/some/image.png'), null);
  assert.equal(metrics.cancelled, true);
  assert.equal(metrics.pulled, signature.length + 8 + keyword.length);

  const bomb = fixture([signature, compressed(payload('a'.repeat(maxText))), end]);
  assert.equal(await bomb.run('/some/image.png'), null);
  assert.equal(bomb.metrics.whole, false);
});

test('uses the legacy whole-body fallback only with a bounded Content-Length', async () => {
  const bytes = Buffer.concat([signature, text(), end]);
  let copies = 0;
  const run = length => parser(async () => ({
    ok: true, body: null, headers: new Headers(length == null ? {} : { 'content-length': String(length) }),
    async arrayBuffer() { copies++; return Uint8Array.from(bytes).buffer; },
  }))('file:///D:/temporary/example.png');
  assert.equal((await run(bytes.length))?.positive, '双语 prompt');
  assert.equal(await run(null), null);
  assert.equal(await run(40 * 1024 * 1024), null);
  assert.equal(copies, 1);
});

test('propagates cancellation to the file fetch and ends a pending stream read', async () => {
  const abort = new AbortController();
  let seenSignal;
  let notifyStarted;
  let copies = 0;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const read = parser(async (_url, options) => ({
    ok: true,
    body: new ReadableStream({
      start(controller) {
        seenSignal = options?.signal;
        // The mock transport errors the response body on fetch cancellation, as Fetch does.
        (seenSignal ?? abort.signal).addEventListener('abort', () => controller.error(abort.signal.reason), { once: true });
        controller.enqueue(signature);
      },
      pull() { notifyStarted(); },
    }, { highWaterMark: 0 }),
    async arrayBuffer() { copies++; return new Uint8Array().buffer; },
  }));
  const result = read('/some/file.png', abort.signal);
  await started;
  abort.abort();
  assert.equal(await result, null);
  assert.equal(seenSignal, abort.signal);
  assert.equal(copies, 0);

  let requested = 0;
  const rejectedBeforeFetch = parser(() => { requested++; });
  assert.equal(await rejectedBeforeFetch('/some/file.png', abort.signal), null);
  assert.equal(requested, 0);
});
