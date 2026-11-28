const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-guarded-writes-'));
const appPath = path.join(box, 'app');
const appPlugins = ['file-backup', 'patch-guard', 'read-guard', 'tx-guard'];
for (const name of appPlugins) {
  const target = path.join(appPath, 'plugins', name);
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'plugins', name, 'index.js'), path.join(target, 'index.js'));
}

process.env.ENSOUL_WORKSPACE = box;
process.env.ENSOUL_SOURCE_ROOT = appPath;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getAppPath: () => appPath, getPath: () => path.join(box, 'userData'), getVersion: () => 'test' },
  ipcMain: { handle() {}, on() {} }, BrowserWindow: class {}, dialog: {}, shell: {},
} };
const { loadPlugins } = require('../dist/main/plugins');
const { migrateRuntimeData, runtimePath } = require('../dist/main/storage');
const { setWorkspaceRoot } = require('../dist/main/fsapi');
const { runTool, setExtensions } = require('../dist/main/agent');

let serial = 0;
async function fixture() {
  const root = path.join(box, String(++serial));
  fs.mkdirSync(root);
  setWorkspaceRoot(root);
  const extensions = loadPlugins();
  await migrateRuntimeData(root);
  setExtensions(extensions);
  const put = (file, text) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, 'utf8');
  };
  const current = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const call = (name, args, panelId = 'A') => runTool(name, args, { panelId, host: 'main', kind: 'chat', runId: panelId + '-run' });
  const read = (rel, by) => call('read_file', { path: rel }, by);
  const write = (rel, content, by) => call('write_file', { path: rel, content }, by);
  const apply = (patches) => call('patch_apply', { patches });
  const journal = runtimePath('.ensoul/backups/_journal.json', root);
  return { root, extensions, put, current, call, read, write, apply, journal };
}

const patch = (path, find, replace, expect) => ({ path, find, replace, expect });
test.after(() => {
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-guarded-writes-'));
  fs.rmSync(box, { recursive: true, force: true });
});

test('patch_dry_run 和 patch_apply 对同一真实文件按顺序计算，只写一次并保留 CRLF', async () => {
  const f = await fixture();
  const name = 'real/a.txt';
  f.put(name, 'start\r\nleft\r\ntail\r\n');
  fs.symlinkSync(path.join(f.root, 'real'), path.join(f.root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const patches = [patch(name, 'start', 'middle'), patch('alias/a.txt', 'middle\nleft', 'end\nright'), patch('real/./a.txt', 'tail', 'done')];
  assert.match(await f.call('patch_dry_run', { patches }), /将有 1 个文件/);
  assert.equal(f.current(name), 'start\r\nleft\r\ntail\r\n');
  await f.read(name);
  const events = [];
  f.extensions.fileWrite.push((event) => events.push(event));
  setExtensions(f.extensions);
  assert.match(await f.apply(patches), /已改 1 个文件/);
  assert.equal(f.current(name), 'end\r\nright\r\ndone\r\n');
  assert.deepEqual(events.map((event) => event.before), ['start\r\nleft\r\ntail\r\n']);
});

test('补丁链重发能辨认被后一步消耗的中间态和无剩余锚点的删除', async () => {
  const f = await fixture();
  const name = 'chain.txt';
  f.put(name, 'start\nremove-me\ntail\n');
  await f.read(name);
  const patches = [patch(name, 'start', 'middle'), patch(name, 'middle', 'end'), patch(name, 'remove-me\n', '')];
  assert.match(await f.apply(patches), /已改 1 个文件/);
  assert.match(await f.apply(patches), /已经应用过/);
  assert.equal(f.current(name), 'end\ntail\n');

  f.put(name, 'end\ntail\nstart\n外部新增\n');
  await f.read(name);
  assert.match(await f.apply(patches), /没有执行/);
  assert.equal(f.current(name), 'end\ntail\nstart\n外部新增\n');
});

test('已应用补丁在文件其余内容更新后仍能安全跳过', async () => {
  const f = await fixture();
  const name = 'untouched.txt';
  f.put(name, 'first\nlast\n');
  await f.read(name);
  const patches = [patch(name, 'first', 'start'), patch(name, 'last', 'end')];
  assert.match(await f.apply(patches), /已改 1 个文件/);
  f.put(name, 'start\nend\n独立编辑\n');
  await f.read(name);
  assert.match(await f.apply(patches), /已经应用过/);
  assert.equal(f.current(name), 'start\nend\n独立编辑\n');
});

test('已经匹配 replace 的补丁仍检查 expect 并拒绝模糊的结果', async () => {
  const f = await fixture();
  const name = 'expect.txt';
  f.put(name, 'new\nnew\n');
  await f.read(name);
  assert.match(await f.apply([patch(name, 'old', 'new')]), /没有执行/);
  f.put(name, 'new\n');
  await f.read(name);
  assert.match(await f.apply([patch(name, 'old', 'new', 'required')]), /expect/);
  assert.equal(f.current(name), 'new\n');
});

test('批量补丁先校验全部文件的租约与读取版本，遇到冲突一处不写', async () => {
  const f = await fixture();
  f.put('a.txt', 'one\n');
  f.put('b.txt', 'two\n');
  await f.read('a.txt'); await f.read('b.txt'); await f.read('b.txt', 'B');
  assert.match(await f.write('b.txt', 'two\n面板 B\n', 'B'), /已写入/);
  const result = await f.apply([patch('a.txt', 'one', 'ONE'), patch('b.txt', 'two', 'TWO')]);
  assert.match(result, /FILE_CONFLICT/);
  assert.doesNotMatch(result, /已改 1 个文件/);
  assert.equal(f.current('a.txt'), 'one\n');
  assert.equal(f.current('b.txt'), 'two\n面板 B\n');
});

test('提交阶段文件变化时撤回本批已写项，保留外部版本', async () => {
  const f = await fixture();
  f.put('a.txt', 'one');
  f.put('b.txt', 'two');
  await f.read('a.txt'); await f.read('b.txt');
  f.extensions.fileWrite.push((event) => {
    if (event.toolName === 'patch_apply' && event.path === path.join(f.root, 'b.txt')) f.put('b.txt', '外部版本');
  });
  setExtensions(f.extensions);
  const result = await f.apply([patch('a.txt', 'one', 'ONE'), patch('b.txt', 'two', 'TWO')]);
  assert.match(result, /FILE_CONFLICT/);
  assert.equal(f.current('a.txt'), 'one');
  assert.equal(f.current('b.txt'), '外部版本');
});

test('批量补丁语法验收失败时全部撤回', async () => {
  const f = await fixture();
  f.put('a.txt', 'one');
  f.put('b.json', '{}');
  await f.read('a.txt'); await f.read('b.json');
  const result = await f.apply([patch('a.txt', 'one', 'ONE'), patch('b.json', '{}', '{broken')]);
  assert.match(result, /WRITE_REJECTED/);
  assert.equal(f.current('a.txt'), 'one');
  assert.equal(f.current('b.json'), '{}');
});

test('无效 JSON 的单文件写入不会阻断对此前有效写入的撤销', async () => {
  const f = await fixture();
  const name = 'journal.json';
  f.put(name, '{"revision":0}');
  await f.read(name);
  assert.match(await f.write(name, '{"revision":1}'), /已写入/);

  const result = await f.write(name, '{malformed');
  assert.match(result, /WRITE_REJECTED/);
  assert.equal(f.current(name), '{"revision":1}');
  assert.equal(JSON.parse(fs.readFileSync(f.journal, 'utf8')).length, 1);
  assert.match(await f.call('rollback_recent', {}), /已恢复 1 项，未恢复 0 项/);
  assert.equal(f.current(name), '{"revision":0}');
});

test('协调器写入保存旧版，显式恢复还为恢复前的版本留底', async () => {
  const f = await fixture();
  const name = 'folder/a.txt';
  f.put(name, 'old');
  await f.read(name);
  assert.match(await f.apply([patch(name, 'old', 'new')]), /已改 1 个文件/);
  const listed = await f.call('list_backups', { path: name });
  const [{ bak }] = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
  assert.ok(listed.includes(bak), listed);
  assert.match(await f.call('restore_backup', { path: name, backup: bak }), /回滚到/);
  assert.equal(f.current(name), 'old');
  assert.equal((await f.call('list_backups', { path: name })).match(/\.bak/g).length, 2);
  assert.equal(JSON.parse(fs.readFileSync(f.journal, 'utf8')).length, 1);
});

test('即使重读或内容碰巧相同，rollback_recent 也保留别板后续修改', async () => {
  const f = await fixture();
  const name = 'guarded.txt';
  f.put(name, 'zero');
  await f.read(name);
  await f.write(name, 'one');
  await f.read(name, 'B'); await f.write(name, 'two', 'B');
  await f.read(name);
  assert.match(await f.call('rollback_recent', {}), /未恢复 1 项/);
  assert.equal(f.current(name), 'two');
  await f.write(name, 'one', 'B');
  await f.read(name);
  assert.match(await f.call('rollback_recent', {}), /未恢复 1 项/);
  assert.equal(f.current(name), 'one');
  assert.equal(JSON.parse(fs.readFileSync(f.journal, 'utf8')).length, 3);
});

test('旧流水仍可显式选备份恢复，缺少版本凭据时自动撤回保留文件', async () => {
  const f = await fixture();
  const name = 'legacy.txt';
  f.put(name, 'edited');
  const bak = '2026-01-01T00-00-00-000Z.bak';
  const location = path.join(path.dirname(f.journal), name);
  fs.mkdirSync(location, { recursive: true });
  fs.writeFileSync(path.join(location, bak), 'original');
  fs.writeFileSync(f.journal, JSON.stringify([{ rel: name, bak, panelId: 'A', time: 1 }]));
  await f.read(name);
  assert.match(await f.call('rollback_recent', {}), /未恢复 1 项/);
  assert.equal(f.current(name), 'edited');
  assert.match(await f.call('restore_backup', { path: name, backup: bak }), /回滚到/);
  assert.equal(f.current(name), 'original');
});

test('rollback_recent 可以按顺序撤回本面板对同一文件的连续修改', async () => {
  const f = await fixture();
  const name = 'sequence.txt';
  f.put(name, 'zero');
  await f.read(name);
  await f.write(name, 'one'); await f.write(name, 'two');
  assert.match(await f.call('rollback_recent', { steps: 2 }), /已恢复 2 项，未恢复 0 项/);
  assert.equal(f.current(name), 'zero');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.journal, 'utf8')), []);
});
