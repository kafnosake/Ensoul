const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-chat-attachments-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getPath: () => box },
} };
const { keepShot, saveShot, shotPart, seePart } = require('../dist/main/chat-attachments');
const fitting = require('../dist/main/image-fit');
const { buildApiMessage } = require('../dist/main/turn-history');

const png = (background) => sharp({ create: { width: 4, height: 4, channels: 3, background } }).png().toBuffer();
const pngUrl = (bytes) => 'data:image/png;base64,' + bytes.toString('base64');
test.after(() => {
  assert.equal(path.dirname(box), path.resolve(os.tmpdir()));
  fs.rmSync(box, { recursive: true, force: true });
});

test('同一时刻粘贴两张图各有独立文件，原始字节保留', async (t) => {
  const [red, blue] = await Promise.all([png('red'), png('blue')]);
  t.mock.method(Date, 'now', () => 1732470000);
  t.mock.method(Math, 'random', () => 0.5);
  const first = saveShot(pngUrl(red));
  const second = keepShot(pngUrl(blue));
  assert.ok(first && second);
  assert.equal(path.dirname(first), path.join(box, 'shots'));
  assert.notEqual(first, second);
  assert.deepEqual(await fs.promises.readFile(first), red);
  assert.deepEqual(await fs.promises.readFile(second), blue);
});

test('用户附件 data URL 直接送出，老路径原样保留，丢失附件返回空', async () => {
  const bytes = await png('green');
  const old = path.join(box, 'legacy panel image.png');
  await fs.promises.writeFile(old, bytes);
  const url = pngUrl(bytes);
  assert.deepEqual(await shotPart(url), { type: 'image_url', image_url: { url } });
  assert.equal(keepShot(old), old);
  assert.deepEqual(await shotPart(old), { type: 'image_url', image_url: { url } });
  assert.equal(saveShot('not-a-data-url'), '');
  const missing = path.join(box, 'gone.png');
  assert.equal(keepShot(missing), '');
  assert.equal(await shotPart(missing), null);
  assert.equal(await seePart(missing), null);
});

test('模型图片异步读盘，历史扩展名和文件内容不符时 MIME 跟随原始字节', async (t) => {
  const bytes = await png('#123456');
  const file = path.join(box, 'legacy-wrong-extension.jpg');
  await fs.promises.writeFile(file, bytes);
  const readSync = fs.readFileSync;
  let blockingReads = 0;
  t.mock.method(fs, 'readFileSync', (source, ...args) => {
    if (source === file) blockingReads++;
    return readSync(source, ...args);
  });
  const parts = await Promise.all([shotPart(file), seePart(file)]);
  assert.deepEqual(parts.map(p => p?.image_url.url), [pngUrl(bytes), pngUrl(bytes)]);
  assert.equal(blockingReads, 0);
});

test('用户附件和工具附图分别保留自己的大小限制与退级顺序', async (t) => {
  const bytes = await png('black');
  const file = path.join(box, 'limited.png');
  await fs.promises.writeFile(file, bytes);
  const seen = [];
  t.mock.method(fitting, 'fitImageForModel', async (name, options) => {
    assert.equal(name, file);
    seen.push(options);
    return { path: file, bytes: options.edge <= 900 ? bytes.length : 4 * 1024 * 1024 };
  });
  assert.ok(await shotPart(file));
  assert.ok(await seePart(file));
  assert.deepEqual(seen, [
    { edge: 1600, quality: 92, maxBytes: 2.5 * 1024 * 1024 },
    ...[1600, 1200, 900].map(edge => ({ edge, quality: 90, maxBytes: 1.5 * 1024 * 1024 })),
  ]);
});

test('历史丢图时保留源路径编号，剩余图片按原来的顺序传给模型', async () => {
  const bytes = await png('blue');
  const lost = path.join(box, 'missing.png');
  const real = path.join(box, 'real.png');
  await fs.promises.writeFile(real, bytes);
  const message = await buildApiMessage('user', '这两张作为参考。', [lost, real], shotPart);
  assert.equal(message.content.length, 2);
  assert.ok(message.content[0].text.includes('图1：' + lost));
  assert.ok(message.content[0].text.includes('图2：' + real));
  assert.deepEqual(message.content[1], { type: 'image_url', image_url: { url: pngUrl(bytes) } });
});
