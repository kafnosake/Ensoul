const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * 图片适配层的**能力下限**守卫。
 *
 * 这一层出过的事故是"悄悄降能力"：参数被人从 1600/质量 90 改回 1024/jpg78，
 * 测试全绿、界面没报错，只有模型开始"看图编" —— 因为图里的细节已经没了。
 * 所以这里断言的是**默认参数的行为**，不是某个调用点传了什么：
 *
 *   1. 够小的图一个字节都不改（不重编码）；
 *   2. 超大图默认压到长边 1600（不是 1024），且第二次调用拿到的是同一份字节；
 *   3. 裁剪按像素生效，不缩放（裁出来是原生像素 —— 这才是"放大镜"）；
 *   4. 读不到的路径返回 null，不抛。
 *
 * 跑：node --test scripts/test-image-fit.js
 * 需要先 npm run build:main（和别的测试一样认 dist）。
 */

const { fitImageForModel, cropImageForModel, imageSize } = require('../dist/main/image-fit');

let sharp = null;
try {
  sharp = require('sharp');
} catch {
  sharp = null;
}

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-imgfit-test-'));

test.after(() => {
  assert.ok(path.basename(box).startsWith('ensoul-imgfit-test-'));
  fs.rmSync(box, { recursive: true, force: true });
});

/** 生成一张带细纹的测试图（细纹是为了让 jpg 质量真的有区别） */
async function makeImage(name, width, height) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const stripe = ((x % 7) === 0 || (y % 11) === 0) ? 40 : 0;
      raw[i] = 160 + stripe;
      raw[i + 1] = 120 + stripe;
      raw[i + 2] = 80 + stripe;
    }
  }
  const p = path.join(box, name);
  await sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 3 }).toFile(p);
  return p;
}

test('小图原样发：不重编码、字节不变', { skip: !sharp }, async () => {
  const p = await makeImage('small.png', 620, 858);
  const before = fs.readFileSync(p);
  const r = await fitImageForModel(p);
  assert.ok(r, '应当能读出这张图');
  assert.equal(r.path, p, '没超长边、没超字节，就应该返回原文件');
  assert.equal(r.fitted, false);
  assert.equal(r.bytes, before.length);
  assert.equal(before.length, fs.readFileSync(r.path).length, '原文件不能被改写');
});

test('大图默认长边 1600，且同一个输入两轮字节一致', { skip: !sharp }, async () => {
  const p = await makeImage('big.png', 2400, 1200);
  const r1 = await fitImageForModel(p);
  assert.ok(r1);
  assert.equal(r1.fitted, true);
  assert.equal(Math.max(r1.width, r1.height), 1600, '默认长边应是 1600（不是 1024）');
  assert.notEqual(r1.path, p, '超长边的图要落到缓存文件上，不能改原图');
  const b1 = fs.readFileSync(r1.path);

  const r2 = await fitImageForModel(p);
  assert.equal(r2.path, r1.path, '同一输入必须命中同一个缓存文件');
  const b2 = fs.readFileSync(r2.path);
  assert.equal(Buffer.compare(b1, b2), 0, '字节必须完全一致 —— 否则历史前缀每轮都在重算');
});

test('渲染图这种"尺寸不大、文件不小"的 PNG 原样发（不压成 1024）', { skip: !sharp }, async () => {
  // 760×1150 的 PNG 跟真实渲染一个量级：长边 1600 以内、字节 1.5MB 以内
  const p = await makeImage('render.png', 760, 1150);
  const before = fs.statSync(p);
  const r = await fitImageForModel(p);
  assert.ok(r);
  assert.equal(r.fitted, false, '不该重编码');
  assert.equal(r.path, p);
  assert.equal(r.width, 760);
  assert.equal(r.height, 1150);
  assert.equal(r.bytes, before.size);
});

test('裁剪按像素生效且不缩放', { skip: !sharp }, async () => {
  const p = await makeImage('crop.png', 1834, 858);
  const size = await imageSize(p);
  assert.deepEqual(size, { width: 1834, height: 858 });
  const r = await cropImageForModel(p, { x: 100, y: 120, w: 420, h: 300 });
  assert.ok(r);
  assert.equal(r.width, 420);
  assert.equal(r.height, 300);
  assert.equal(r.cropped, true);
});

test('读不到的图返回 null，不抛', async () => {
  const r = await fitImageForModel(path.join(box, 'nope.png'));
  assert.equal(r, null);
  const r2 = await cropImageForModel(path.join(box, 'nope.png'), { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(r2, null);
});
