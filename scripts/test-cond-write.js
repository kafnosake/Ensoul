/*
 * 编辑器条件写入的回归测试。
 *
 *   npm run build:main && node --test scripts/test-cond-write.js
 *
 * 守的是什么：保存一度是"全量覆盖"，于是 A 还开着草稿、B 从外面改了同一个文件时，
 * A 一保存就把 B 的改动整段盖掉，而且一点提示都没有。现在改成
 * 「打开时版本 + 条件写入」，这里逐条钉住它的六个行为：
 *
 *   ① 打开返回内容与版本（同源）；
 *   ② 磁盘没变 → 一键写成，不冲突；
 *   ③ 外部改过 → 判冲突、**一个字都不写**、回带磁盘当前版本；
 *   ④ 只有明确覆盖（不带版本）才写；
 *   ⑤ 老调用（writeText / 不带版本）行为与从前一致；
 *   ⑥ 文件被删 → 冲突，不把旧稿静默写回；权限不足 → 给原因，不谎报成功。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** fsapi 在 import 时读 ENSOUL_WORKSPACE，所以必须先摆好工作区再 require */
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-cond-'));
process.env.ENSOUL_WORKSPACE = box;
globalThis.t = (text) => text;

const { readTextVersioned, writeTextIfUnchanged, writeText, versionOfRel, saveCopyOf } = require('../dist/main/fsapi');

const read = (rel) => {
  const abs = path.isAbsolute(rel) ? rel : path.join(box, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
};
const absOf = (rel) => (path.isAbsolute(rel) ? rel : path.join(box, rel));

test('打开时把内容与版本一起给，两者同源', () => {
  fs.writeFileSync(absOf('a.txt'), 'A\n');
  const r = readTextVersioned('a.txt');
  assert.equal(r.text, 'A\n');
  assert.equal(r.version.hash, versionOfRel('a.txt').hash);
  assert.equal(fs.readFileSync(absOf('a.txt'), 'utf8'), 'A\n', '读不该改文件');
});

test('磁盘没变时一键保存成功，且回给新版本（无冲突、无提示）', () => {
  fs.writeFileSync(absOf('b.txt'), 'one\n');
  const opened = readTextVersioned('b.txt');
  const r = writeTextIfUnchanged('b.txt', 'one\ntwo\n', opened.version);
  assert.equal(r.ok, true);
  assert.equal(r.conflict, undefined);
  assert.equal(read('b.txt'), 'one\ntwo\n');
  assert.equal(r.version.hash, versionOfRel('b.txt').hash, '基线要跟着换，否则下一次保存会误判冲突');
});

test('外部改过之后保存判冲突：磁盘保持外部版本，草稿一个字节都没写进去', () => {
  fs.writeFileSync(absOf('c.txt'), 'v1\n');
  const opened = readTextVersioned('c.txt');
  fs.writeFileSync(absOf('c.txt'), 'B 的改动\n');   // 另一个编辑器 / 另一块面板从外面保存
  const r = writeTextIfUnchanged('c.txt', 'v1\n我的草稿\n', opened.version);
  assert.equal(r.ok, false);
  assert.equal(r.conflict, true, '冲突必须是独立状态，不能混成普通写入错误');
  assert.equal(read('c.txt'), 'B 的改动\n', '普通保存绝不许盖掉外部那一版');
  assert.equal(r.current.hash, versionOfRel('c.txt').hash, '冲突要回带磁盘当前版本，界面拿它做对比');
});

test('只有明确确认覆盖才写（不带版本 = 无条件写）', () => {
  fs.writeFileSync(absOf('d.txt'), 'theirs\n');
  const r = writeTextIfUnchanged('d.txt', 'mine\n', null);
  assert.equal(r.ok, true);
  assert.equal(read('d.txt'), 'mine\n');
});

test('老调用（writeText / 缺版本）行为与从前一字不差', () => {
  writeText('e.txt', 'old\n');
  assert.equal(read('e.txt'), 'old\n');
  const r = writeTextIfUnchanged('f.txt', 'x\n', undefined);
  assert.equal(r.ok, true);
  assert.equal(read('f.txt'), 'x\n');
});

test('文件已删：判冲突，不把旧稿静默写回', () => {
  fs.writeFileSync(absOf('g.txt'), 'g\n');
  const opened = readTextVersioned('g.txt');
  fs.unlinkSync(absOf('g.txt'));
  const r = writeTextIfUnchanged('g.txt', 'draft\n', opened.version);
  assert.equal(r.ok, false);
  assert.equal(r.conflict, true);
  assert.equal(r.current.hash, 'missing', '「被删了」必须能和「空文件」分开表达');
  assert.equal(read('g.txt'), null, '磁盘上不该冒出这份旧稿');
});

test('打开时就不存在的草稿，首次保存照样能写成（allowMissing）', () => {
  const missing = { hash: 'missing', size: 0, mtimeMs: 0 };
  const r = writeTextIfUnchanged('h.txt', 'new draft\n', missing, { allowMissing: true });
  assert.equal(r.ok, true);
  assert.equal(read('h.txt'), 'new draft\n');
});

test('权限不足：给原因（permission），不谎报成功', () => {
  fs.writeFileSync(absOf('i.txt'), 'ro\n');
  fs.chmodSync(absOf('i.txt'), 0o444);
  try {
    const v = readTextVersioned('i.txt').version;
    const r = writeTextIfUnchanged('i.txt', 'ro2\n', v);
    assert.equal(r.ok, false);
    assert.ok(r.reason === 'permission' || r.reason === 'error', '要按档说话：' + r.reason);
    assert.equal(fs.readFileSync(absOf('i.txt'), 'utf8'), 'ro\n');
  } finally {
    fs.chmodSync(absOf('i.txt'), 0o666);
  }
});

test('另存副本：出于同目录、绝不覆盖已有文件', () => {
  fs.writeFileSync(absOf('note.md'), 'origin\n');
  const c1 = saveCopyOf('note.md', 'copy1\n');
  assert.equal(c1.ok, true);
  assert.notEqual(c1.path, 'note.md');
  assert.equal(read('note.md'), 'origin\n', '原文件不许被动');
  const c2 = saveCopyOf('note.md', 'copy2\n');
  assert.notEqual(c2.path, c1.path);
  assert.equal(read(c1.path), 'copy1\n', '第二份不许顶掉第一份');
});


test('另存空间耗尽后清掉本次残片，重试仍使用首个空闲副本名', (ctx) => {
  const dir = absOf('copies');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'draft.md'), '原稿');
  fs.writeFileSync(path.join(dir, 'draft （副本）.md'), '早先的副本');
  const original = fs.writeFileSync;
  let visibleDuringWrite;
  const fault = ctx.mock.method(fs, 'writeFileSync', function (file, _data, options) {
    original.call(this, file, '半个', options);
    visibleDuringWrite = fs.existsSync(path.join(dir, 'draft （副本2）.md'));
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  const failed = saveCopyOf('copies/draft.md', '完整草稿');
  fault.mock.restore();
  assert.equal(failed.ok, false);
  assert.equal(visibleDuringWrite, false, '正文未写完时最终副本名不能存在');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['draft （副本）.md', 'draft.md'].sort());
  const saved = saveCopyOf('copies/draft.md', '完整草稿');
  assert.equal(saved.path, 'copies/draft （副本2）.md');
  assert.equal(read(saved.path), '完整草稿');
  assert.equal(read('copies/draft （副本）.md'), '早先的副本');
});

test('另存写入失败时只清临时文件，保留其他程序取得的最终名', (ctx) => {
  const dir = absOf('publish-failure');
  fs.mkdirSync(dir);
  const target = path.join(dir, 'draft （副本）.txt');
  const write = fs.writeFileSync;
  const unlink = fs.unlinkSync;
  ctx.mock.method(fs, 'writeFileSync', function (file, _text, options) {
    write.call(this, file, '一半正文', options);
    if (!fs.existsSync(target)) write.call(this, target, '其他程序留下的文件');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  ctx.mock.method(fs, 'unlinkSync', function (file) {
    // 旧实现如果清理最终名，竞争者正好在最后检查后的删除入口替换它。
    if (file === target) {
      fs.renameSync(target, path.join(dir, 'moved-partial.txt'));
      write.call(this, target, '其他程序留下的文件');
    }
    return unlink.call(this, file);
  });

  assert.equal(saveCopyOf('publish-failure/draft.txt', '完整草稿').ok, false);
  assert.equal(read(target), '其他程序留下的文件');
  assert.deepEqual(fs.readdirSync(dir), ['draft （副本）.txt']);
});

test('已写完的副本在独占发布时遇到同名文件会续号', (ctx) => {
  const dir = absOf('publish-race');
  fs.mkdirSync(dir);
  const first = path.join(dir, 'draft （副本）.txt');
  const link = fs.linkSync;
  ctx.mock.method(fs, 'linkSync', function (temp, target) {
    assert.equal(path.dirname(temp), dir);
    assert.equal(read(temp), '完整草稿');
    if (target === first) fs.writeFileSync(first, '抢先落盘的文件', { flag: 'wx' });
    return link.call(this, temp, target);
  });

  const saved = saveCopyOf('publish-race/draft.txt', '完整草稿');
  assert.equal(saved.ok, true);
  assert.equal(saved.path, 'publish-race/draft （副本2）.txt');
  assert.equal(read(first), '抢先落盘的文件');
  assert.equal(read(saved.path), '完整草稿');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['draft （副本）.txt', 'draft （副本2）.txt'].sort());
});

test('文件系统不支持硬链接时用独占复制，遇到抢占的文件或目录继续编号', (ctx) => {
  const dir = absOf('publish-fallback');
  fs.mkdirSync(dir);
  const first = path.join(dir, 'draft （副本）.txt');
  const second = path.join(dir, 'draft （副本2）.txt');
  const calls = [];
  // Windows exFAT 的 ERROR_INVALID_FUNCTION 在 libuv 中翻译为 EISDIR。
  const unsupported = process.platform === 'win32' ? 'EISDIR' : 'ENOTSUP';
  ctx.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('hard links unavailable'), { code: unsupported });
  });
  const copy = fs.copyFileSync;
  ctx.mock.method(fs, 'copyFileSync', function (temp, target, flags) {
    calls.push(target);
    assert.equal(flags, fs.constants.COPYFILE_EXCL);
    assert.equal(read(temp), '完整草稿');
    if (target === first) fs.writeFileSync(first, '抢先落盘的文件', { flag: 'wx' });
    if (target === second) fs.mkdirSync(second);
    return copy.call(this, temp, target, flags);
  });

  const saved = saveCopyOf('publish-fallback/draft.txt', '完整草稿');
  assert.equal(saved.ok, true);
  assert.equal(saved.path, 'publish-fallback/draft （副本3）.txt');
  assert.deepEqual(calls, [first, second, absOf(saved.path)]);
  assert.equal(read(first), '抢先落盘的文件');
  assert.equal(fs.statSync(second).isDirectory(), true);
  assert.equal(read(saved.path), '完整草稿');
  assert.deepEqual(fs.readdirSync(dir).sort(), [first, second, absOf(saved.path)].map((file) => path.basename(file)).sort());
});

test('应用数据目录的副本可用回传路径重新打开', (ctx) => {
  const fakeData = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-copy-profile-'));
  ctx.after(() => fs.rmSync(fakeData, { recursive: true, force: true }));
  ctx.mock.method(require('../dist/main/paths'), 'userDataDir', () => fakeData);
  const file = '.ensoul/notes/draft.txt';
  const saved = saveCopyOf(file, '应用内草稿');
  assert.equal(saved.ok, true);
  assert.equal(saved.path, '.ensoul/notes/draft （副本）.txt');
  assert.equal(readTextVersioned(saved.path).text, '应用内草稿');
});

test('精确登记到项目存储的文件，其副本只存在于该项目中的同一实际目录', (ctx) => {
  const { safePath, setWorkspaceRoot } = require('../dist/main/fsapi');
  const { clearStorageRegistrations, registerProjectStorage } = require('../dist/main/storage');
  const profile = absOf('copy-exact-profile');
  const workspaceA = absOf('copy-exact-a');
  const workspaceB = absOf('copy-exact-b');
  for (const dir of [profile, workspaceA, workspaceB]) fs.mkdirSync(dir);
  ctx.mock.method(require('../dist/main/paths'), 'userDataDir', () => profile);
  const owner = 'copy-exact-scope';
  const file = '.ensoul/state/tasks.json';
  for (const workspace of [workspaceA, workspaceB]) registerProjectStorage(owner, [file], workspace);
  ctx.after(() => {
    clearStorageRegistrations(owner, workspaceA);
    clearStorageRegistrations(owner, workspaceB);
    setWorkspaceRoot(box, { trust: true });
  });

  setWorkspaceRoot(workspaceA, { trust: true });
  const original = safePath(file);
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, '项目 A 的原稿');
  const saved = saveCopyOf(file, '项目 A 的副本');
  const name = 'tasks （副本）.json';
  assert.equal(saved.ok, true);
  assert.equal(read(path.join(path.dirname(original), name)), '项目 A 的副本');
  assert.equal(fs.existsSync(path.join(profile, '.ensoul', 'state', name)), false, '副本不进入全局存储');
  assert.equal(read(original), '项目 A 的原稿');

  setWorkspaceRoot(workspaceB, { trust: true });
  assert.ok(readTextVersioned(saved.path).error, '项目 B 不能通过返回的路径取到项目 A 的副本');
});

test('精确登记到工作区的文件仍可按副本实际路径重开', (ctx) => {
  const { safePath } = require('../dist/main/fsapi');
  const { clearStorageRegistrations, registerWorkspaceStorage } = require('../dist/main/storage');
  const profile = absOf('copy-workspace-profile');
  fs.mkdirSync(profile);
  ctx.mock.method(require('../dist/main/paths'), 'userDataDir', () => profile);
  const owner = 'copy-workspace-file';
  const file = '.ensoul/plugin-overrides.json';
  registerWorkspaceStorage(owner, [file], box);
  ctx.after(() => clearStorageRegistrations(owner, box));
  const source = safePath(file);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, '工作区原稿');

  const saved = saveCopyOf(file, '工作区副本');
  assert.equal(saved.ok, true);
  assert.equal(saved.path, path.join(path.dirname(source), 'plugin-overrides （副本）.json'));
  assert.equal(readTextVersioned(saved.path).text, '工作区副本');
});

test('同一项目目录范围下的副本仍能通过返回的逻辑路径重开', (ctx) => {
  const { safePath } = require('../dist/main/fsapi');
  const { clearStorageRegistrations, registerProjectStorage } = require('../dist/main/storage');
  const profile = absOf('copy-directory-profile');
  fs.mkdirSync(profile);
  ctx.mock.method(require('../dist/main/paths'), 'userDataDir', () => profile);
  const owner = 'copy-directory-scope';
  const dir = '.ensoul/copy-directory';
  registerProjectStorage(owner, [dir], box);
  ctx.after(() => clearStorageRegistrations(owner, box));
  const file = dir + '/draft.txt';
  const saved = saveCopyOf(file, '目录范围副本');
  assert.equal(saved.ok, true);
  assert.equal(saved.path, dir + '/draft （副本）.txt');
  assert.equal(path.dirname(safePath(saved.path)), path.dirname(safePath(file)));
  assert.equal(readTextVersioned(saved.path).text, '目录范围副本');
});

test('可编辑文本的版本带上实际换行符，写回后使用新正文的格式', () => {
  const samples = [['win', '一\r\n二\n三', '\r\n'], ['unix', '一\n二\r\n三', '\n'], ['classic', '一\r二', '\r'], ['single', '单行', undefined]];
  for (const [file, text, eol] of samples) {
    fs.writeFileSync(absOf(file), text);
    const opened = readTextVersioned(file);
    assert.equal(opened.version.eol, eol);
    assert.equal(opened.text, text);
    const saved = writeTextIfUnchanged(file, '新\r\n正文', opened.version);
    assert.equal(saved.version.eol, '\r\n');
    assert.equal(saved.version.hash, versionOfRel(file).hash);
  }
  fs.writeFileSync(absOf('eol.bin'), Buffer.from([0, 10]));
  assert.equal(readTextVersioned('eol.bin').version.eol, undefined);
});

test('开始读取后文件突然增大时限制分配，保留文件并可重新打开', (ctx) => {
  const file = 'growing.log', target = absOf(file);
  fs.writeFileSync(target, 'old');
  const open = fs.openSync, readSync = fs.readSync;
  let grown = false, bytesRequested = 0;
  ctx.mock.method(fs, 'openSync', function (source, flags, ...rest) {
    if (source === target && flags === 'r' && !grown) {
      grown = true;
      fs.truncateSync(target, 9 * 1024 * 1024);
    }
    return open.call(this, source, flags, ...rest);
  });
  ctx.mock.method(fs, 'readSync', function (fd, buffer, offset, length, pos) {
    bytesRequested += length;
    return readSync.call(this, fd, buffer, offset, length, pos);
  });
  const during = readTextVersioned(file);
  assert.equal(grown, true);
  assert.equal(during.version.preview, 'unreadable');
  assert.ok(bytesRequested <= 3);
  assert.equal(writeTextIfUnchanged(file, 'draft', during.version).ok, false);
  assert.equal(readTextVersioned(file).version.preview, 'large');
});

test('超出预览上限时直接返回文件信息，不打开内容', (ctx) => {
  const target = absOf('movie.dat');
  fs.closeSync(fs.openSync(target, 'w'));
  fs.truncateSync(target, 9 * 1024 * 1024);
  const original = fs.openSync;
  let opened = 0;
  ctx.mock.method(fs, 'openSync', function (file, ...args) {
    if (file === target) opened++;
    return original.call(this, file, ...args);
  });
  const result = readTextVersioned('movie.dat');
  assert.equal(opened, 0);
  assert.equal(result.version.preview, 'large');
  assert.equal(result.version.size, 9 * 1024 * 1024);
  assert.equal(writeTextIfUnchanged('movie.dat', 'draft', result.version).ok, false);
  assert.equal(opened, 0);
  assert.equal(fs.statSync(target).size, 9 * 1024 * 1024);
});

test('预览的版本禁止写回，普通文本即使和提示相同也能编辑', () => {
  const binary = Buffer.alloc(8200, 65);
  binary[binary.length - 1] = 0;
  for (const [name, raw, kind] of [
    ['binary.dat', binary, 'binary'],
    ['other-encoding.txt', Buffer.from([0xc3, 0x28]), 'encoding'],
    ['oversize.txt', Buffer.from('text'), 'large'],
  ]) {
    fs.writeFileSync(absOf(name), raw);
    const snapshot = readTextVersioned(name, kind === 'large' ? 1 : undefined);
    assert.equal(snapshot.version.preview, kind);
    assert.equal(writeTextIfUnchanged(name, 'replacement', snapshot.version).ok, false);
    assert.deepEqual(fs.readFileSync(absOf(name)), raw);
  }
  fs.mkdirSync(absOf('folder'));
  assert.equal(readTextVersioned('folder').version.preview, 'directory');
  const label = readTextVersioned('binary.dat').text;
  fs.writeFileSync(absOf('label.txt'), label);
  const realText = readTextVersioned('label.txt');
  assert.equal(realText.version.preview, undefined);
  assert.equal(writeTextIfUnchanged('label.txt', '真实文本', realText.version).ok, true);
});

test('读取权限失败和文件被删除有独立状态', (ctx) => {
  const target = absOf('denied.txt');
  fs.writeFileSync(target, 'content');
  const original = fs.statSync;
  ctx.mock.method(fs, 'statSync', function (file, ...args) {
    if (file === target) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original.call(this, file, ...args);
  });
  assert.equal(readTextVersioned('denied.txt').version.preview, 'unreadable');
  assert.equal(readTextVersioned('missing.txt').version.hash, 'missing');
});

test('条件检查到提交之间的外部保存也必须保留', (ctx) => {
  const { fileWrites } = require('../dist/main/file-writes');
  const target = absOf('racing.txt');
  fs.writeFileSync(target, 'base');
  const before = readTextVersioned('racing.txt').version;
  const original = fileWrites.write;
  ctx.mock.method(fileWrites, 'write', function (...args) {
    fs.writeFileSync(target, 'external');
    return original.apply(this, args);
  });
  const result = writeTextIfUnchanged('racing.txt', 'draft', before);
  assert.equal(result.conflict, true);
  assert.equal(read('racing.txt'), 'external');
});

test('大草稿保存后返回所写正文的摘要，可再次保存', () => {
  const draft = 'x'.repeat(8 * 1024 * 1024 + 1);
  const saved = writeTextIfUnchanged('large-draft.txt', draft);
  assert.equal(saved.ok, true);
  assert.equal(saved.version.displayHash, require('node:crypto').createHash('sha256').update(draft).digest('hex'));
  assert.equal(writeTextIfUnchanged('large-draft.txt', 'short', saved.version).ok, true);
});

test('旧大文件基线没有内容摘要时拒绝覆盖，即使大小与修改时间相同', () => {
  const file = 'legacy-large.txt';
  const target = absOf(file);
  const length = 8 * 1024 * 1024 + 1;
  const stamp = new Date('2025-01-02T12:00:00.000Z');
  fs.writeFileSync(target, Buffer.alloc(length, 'a'));
  fs.utimesSync(target, stamp, stamp);
  const { displayHash: _displayHash, ...legacy } = versionOfRel(file);
  assert.match(legacy.hash, /^big:/);
  const external = Buffer.alloc(length, 'b');
  fs.writeFileSync(target, external);
  fs.utimesSync(target, stamp, stamp);
  assert.equal(versionOfRel(file).hash, legacy.hash, '模拟相同大小及修改时间的外部替换');

  const saved = writeTextIfUnchanged(file, '过期草稿', legacy);
  assert.equal(saved.conflict, true);
  assert.ok(fs.readFileSync(target).equals(external), '外部正文保持完整');
});

test('已提交的保存遇到文件随后被删除时仍返回所写基线', (ctx) => {
  const { fileWrites } = require('../dist/main/file-writes');
  const file = 'removed-after-save.txt';
  const target = absOf(file);
  const draft = '刚刚已成功写入';
  fs.writeFileSync(target, '旧稿');
  const opened = readTextVersioned(file).version;
  const write = fileWrites.write;
  const raced = ctx.mock.method(fileWrites, 'write', function (...args) {
    const hash = write.apply(this, args);
    assert.equal(read(file), draft);
    fs.unlinkSync(target);
    return hash;
  });

  const receipt = writeTextIfUnchanged(file, draft, opened);
  raced.mock.restore();
  assert.equal(receipt.ok, true, '独立于后续删除，写入确实成功提交过');
  assert.equal(receipt.version.hash, fileWrites.hash(Buffer.from(draft, 'utf8')));
  assert.equal(read(file), null);
  assert.equal(writeTextIfUnchanged(file, '再保存', receipt.version).conflict, true);
  assert.equal(read(file), null, '旧回执不能复活后来被删的文件');
});


test('收藏与两种 ComfyUI 卡库可带版本读取大于 300 KB 的正文，其他文件保留预览边界', ctx => {
  const { registerFileIpc } = require('../dist/main/file-ipc');
  const { safePath } = require('../dist/main/fsapi');
  ctx.mock.method(require('../dist/main/paths'), 'userDataDir', () => path.join(box, 'collection-profile'));
  const handlers = new Map();
  registerFileIpc({ handle: (name, fn) => handlers.set(name, fn) }, { openFile: () => {}, refresh: () => {} });
  const load = (rel, options) => handlers.get('fs:readVersioned')({}, rel, undefined, options);
  const body = JSON.stringify({ description: '图'.repeat(120_000) });
  const files = [
    '.ensoul/state/gallery-favorites.json',
    '.ensoul/comfyui/cards/characters.json',
    '.ensoul/comfyui/cards/styles.json',
  ];
  const purpose = { purpose: 'collection' };
  for (const file of [...files, '.ensoul/comfyui/cards/other.json', 'ordinary.json']) {
    const abs = safePath(file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    assert.equal(load(file).version.preview, 'large');
    const result = load(file, purpose);
    if (!files.includes(file)) {
      assert.equal(result.version.preview, 'large');
      continue;
    }
    assert.equal(result.version.preview, undefined, file);
    assert.ok(result.text === body);
    assert.equal(result.version.hash, require('node:crypto').createHash('sha256').update(body).digest('hex'));
    fs.truncateSync(abs, 4 * 1024 * 1024 + 1);
    assert.equal(load(file, purpose).version.preview, 'large');
  }
});


test('旧工作区排队的读取、提交和首次创建都不能落到当前工作区', ctx => {
  const { registerFileIpc } = require('../dist/main/file-ipc');
  const { setWorkspaceRoot } = require('../dist/main/fsapi');
  const first = path.join(box, 'first-event'), second = path.join(box, 'second-event');
  for (const dir of [first, second]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'same.json'), '{"items":[]}');
  }
  ctx.after(() => setWorkspaceRoot(box));
  const handlers = new Map();
  registerFileIpc({ handle: (name, fn) => handlers.set(name, fn) }, { openFile: () => {}, refresh: () => {} });
  setWorkspaceRoot(first);
  for (const file of ['same.json', 'new.json']) {
    setWorkspaceRoot(first);
    const opts = { expectedWorkspace: first };
    const opened = handlers.get('fs:readVersioned')({}, file, undefined, opts);
    setWorkspaceRoot(second);
    const late = handlers.get('fs:readVersioned')({}, file, undefined, opts);
    assert.equal(late.version.preview, 'unreadable');
    const result = handlers.get('fs:write')({}, file, 'stale', undefined, opened.version, opts);
    assert.equal(result.ok, false);
    assert.match(result.error, /工作区/);
    assert.notEqual(result.reason, 'conflict');
  }
  assert.equal(fs.readFileSync(path.join(second, 'same.json'), 'utf8'), '{"items":[]}');
  assert.equal(fs.existsSync(path.join(second, 'new.json')), false);
});


test('尚未选择工作区时仍可写全局收藏，随后选了工作区就拒绝旧请求', () => {
  const { spawnSync } = require('node:child_process');
  const { testProfileEnv } = require('./isolated-test-profile.cjs');
  const script = [
    "const assert = require('node:assert/strict');",
    "const api = require('./dist/main/fsapi');",
    "const file = '.ensoul/state/gallery-favorites.json';",
    "const version = api.readTextVersioned(file, 300000, '').version;",
    "assert.equal(version.hash, 'missing');",
    "const saved = api.writeTextIfUnchanged(file, '{}', version, { expectedWorkspace: '' });",
    "assert.equal(saved.ok, true, saved.error);",
    "api.setWorkspaceRoot(process.argv[1]);",
    "assert.equal(api.writeTextIfUnchanged(file, 'stale', saved.version, { expectedWorkspace: '' }).ok, false);",
  ].join('\n');
  const profile = testProfileEnv(path.join(box, 'no-workspace-profile'));
  const result = spawnSync(process.execPath, ['-e', script, box], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, ...profile, ENSOUL_WORKSPACE: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});

test.after(() => fs.rmSync(box, { recursive: true, force: true }));
