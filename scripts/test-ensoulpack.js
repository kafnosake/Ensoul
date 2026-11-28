#!/usr/bin/env node
/**
 * .ensoulpack 回归。验证容器、路径净化、安装计划与实际写入。
 *
 * 运行 `node scripts/test-ensoulpack.js`，测试文件写入系统临时目录。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-pack-test-'));
const WS = path.join(TMP, 'ws');

let fails = 0;
const ok = (cond, label) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + label);
  if (!cond) fails++;
};
const throws = (fn, label) => {
  try {
    fn();
    ok(false, label + '（本该拒绝，却通过了）');
  } catch (e) {
    ok(true, label + ' → ' + String(e.message).slice(0, 60));
  }
};

fs.mkdirSync(WS);
process.env.ENSOUL_WORKSPACE = WS;
delete process.env.ENSOUL_SOURCE_ROOT;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {} };

const pack = require(path.join(ROOT, 'src', 'shared', 'ensoulpack.js'));
const { createZip, parseZip, safePackId, safeEntryPath, planPluginPack } = pack;

function makePluginZip(id, entries, manifestExtra) {
  const files = entries.map((e) => ({ path: e.path, data: Buffer.from(e.body, 'utf8') }));
  const manifest = Object.assign(
    {
      spec: 1,
      type: 'plugin',
      id,
      name: id,
      version: '1.0.0',
      host: '>=0.1.0',
      files: files.map((f) => ({ path: f.path, sha256: crypto.createHash('sha256').update(f.data).digest('hex') })),
    },
    manifestExtra || {},
  );
  return createZip([{ path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }, ...files]);
}

function containerTests() {
  const bin = Buffer.alloc(20000);
  for (let i = 0; i < bin.length; i++) bin[i] = (i * 37) & 0xff;
  const files = [
    { path: 'manifest.json', data: Buffer.from('{"spec":1}', 'utf8') },
    { path: 'assets/图片.bin', data: bin },
    { path: 'index.js', data: Buffer.from('module.exports = { name: "x" };', 'utf8') },
  ];
  const back = parseZip(createZip(files));
  ok(back.size === 3, '容器往返：三个条目都回来了');
  ok(Buffer.compare(back.get('assets/图片.bin'), bin) === 0, '容器往返：20KB 二进制逐字节一致');
  ok(back.get('index.js').toString('utf8') === 'module.exports = { name: "x" };', '容器往返：文本一致');
  ok(back.has('assets/图片.bin'), '容器往返：中文名没被改');
}

function sanitizeTests() {
  ok(safePackId('notepad') === 'notepad', 'id：正常名字通过');
  ok(safePackId('my.plugin_2-x') === 'my.plugin_2-x', 'id：点 / 下划线 / 连字符都认');
  ok(safePackId('..') === '', 'id：.. 挡下');
  ok(safePackId('.') === '', 'id：. 挡下');
  ok(safePackId('../../src/main') === '', 'id：带斜杠挡下');
  ok(safePackId('a\\\\b') === '', 'id：反斜杠挡下');

  ok(safeEntryPath('lib/a.js') === 'lib/a.js', '条目：正常路径通过');
  ok(safeEntryPath('lib\\\\win\\\\a.js') === 'lib/win/a.js', '条目：反斜杠归一成正斜杠');
  ok(safeEntryPath('../../../src/main/index.ts') === null, '条目：../ 越界挡下');
  ok(safeEntryPath('/etc/passwd') === null, '条目：绝对路径挡下');
  ok(safeEntryPath('C:/windows/x') === null, '条目：盘符挡下');
  ok(safeEntryPath('a/../b') === null, '条目：中段 .. 挡下');
  ok(safeEntryPath('') === null, '条目：空名挡下');
  ok(safeEntryPath('./a.js') === 'a.js', '条目：前导 ./ 收掉');
}

function planTests() {
  const goodZip = makePluginZip('notepad', [
    { path: 'index.js', body: 'module.exports = { name: "notepad", setup() {} };' },
    { path: 'lib/util.js', body: 'module.exports = 1;' },
  ]);
  const plan = planPluginPack(goodZip, { curVersion: '0.1.0', installedPlugins: [] });
  ok(plan.id === 'notepad', '计划：id 认出来了');
  ok(plan.targetDir === '.ensoul/plugins/notepad', '计划：落点是 .ensoul/plugins/<id>');
  ok(plan.files.length === 2 && plan.files.every((f) => !f.rel.includes('..')), '计划：两个条目都是干净的相对路径');
  ok(!plan.files.some((f) => f.rel === 'manifest.json'), '计划：manifest 不落进插件目录');

  const opts = { curVersion: '0.1.0', installedPlugins: [] };
  // 这就是复验里那条能覆盖开源源码的包
  throws(() => planPluginPack(makePluginZip('evil', [{ path: '../../../src/main/index.ts', body: '// pwned' }]), opts), '坏包：条目 ../ 越界');
  throws(() => planPluginPack(makePluginZip('..', [{ path: 'index.js', body: 'x' }]), opts), '坏包：id = ..');
  throws(() => planPluginPack(makePluginZip('../../src', [{ path: 'index.js', body: 'x' }]), opts), '坏包：id = ../../src');
  throws(() => planPluginPack(Buffer.from('not a zip at all', 'utf8'), opts), '坏包：不是 zip');
  throws(() => planPluginPack(makePluginZip('comp', [{ path: 'x.json', body: '{}' }], { type: 'component' }), opts), '坏包：类型不对');
  throws(() => planPluginPack(makePluginZip('ver', [{ path: 'index.js', body: 'x' }], { spec: 99 }), opts), '坏包：规范版本不认识');
  throws(() => planPluginPack(makePluginZip('dep', [{ path: 'index.js', body: 'x' }], { requires: { plugins: ['nothing-here'] } }), opts), '坏包：缺依赖');
  throws(() => planPluginPack(makePluginZip('future', [{ path: 'index.js', body: 'x' }], { host: '>=9.0.0' }), opts), '坏包：宿主版本不够');
  {
    const zip = makePluginZip('sum', [{ path: 'index.js', body: 'module.exports = 1;' }]);
    const tampered = Buffer.from(zip);
    const at = tampered.indexOf(Buffer.from('module.exports = 1;', 'utf8'));
    tampered.write('module.exports = 2;', at, 'utf8');
    throws(() => planPluginPack(tampered, opts), '坏包：摘要对不上');
  }
}

function installTests() {
  const goodZip = makePluginZip('notepad', [
    { path: 'index.js', body: 'module.exports = { name: "notepad", setup() {} };' },
    { path: 'lib/util.js', body: 'module.exports = 1;' },
  ]);
  const plan = planPluginPack(goodZip, { curVersion: '0.1.0', installedPlugins: [] });
  // fsapi 是 TypeScript，跑的是构建产物（dist）—— 测试不另造一份实现的副本
  const { writeBytes } = require(path.join(ROOT, 'dist', 'main', 'fsapi.js'));
  for (const f of plan.files) writeBytes(plan.targetDir + '/' + f.rel, f.data);
  const installed = path.join(WS, '.ensoul', 'plugins', 'notepad');
  ok(fs.existsSync(path.join(installed, 'index.js')), '真装：index.js 落地了');
  ok(fs.existsSync(path.join(installed, 'lib', 'util.js')), '真装：子目录里的文件也落地了');
  ok(require(path.join(installed, 'index.js')).name === 'notepad', '真装：装完能 require 起来');
}

try {
  containerTests();
  sanitizeTests();
  planTests();
  installTests();
  console.log(fails ? `❌ ${fails} 条没过` : '✅ 全部通过');
  process.exitCode = fails ? 1 : 0;
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
