'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const favoritesFile = '.ensoul/state/gallery-favorites.json';
const commandFile = '.ensoul/state/comfyui.cmd.json';
const drawFile = '.ensoul/state/comfyui-draw.json';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kFDsAAAAASUVORK5CYII=', 'base64');
const put = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
};
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function setup(root, workspace, dataPath) {
  const callbacks = new Map();
  const sections = new Map();
  let output = 'comfyui/out';
  const logs = [];
  const noop = () => {};
  const filename = path.join(__dirname, '../plugins/comfyui/index.js');
  const module = { exports: {} };
  const allowed = new Map([
    ['fs', fs], ['path', path], ['crypto', require('node:crypto')],
    ['net', { isIP: require('node:net').isIP }],
    ['child_process', { spawn() { throw new Error('fixture cannot launch a process'); },
      spawnSync() { throw new Error('fixture cannot launch a process'); } }],
  ]);
  const timer = { unref: noop };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    require(name) {
      assert.ok(allowed.has(name), 'unexpected plugin dependency: ' + name);
      return allowed.get(name);
    },
    Buffer, URL, AbortController,
    process: { platform: process.platform, env: { ...process.env }, cwd: () => root },
    setInterval(fn, ms) { callbacks.set(ms, fn); return timer; },
    setTimeout: () => timer,
    clearTimeout: noop,
    clearInterval: noop,
    fetch: async () => ({ ok: false }),
    t: text => text,
  }, { filename });
  module.exports.setup({
    workspace, dataPath,
    param: name => name === 'out' ? output : undefined,
    addTool: noop, addPrompt: noop, addStatusItem: noop, addSettingsSection: section => sections.set(section.id, section), addCommand: noop,
    log: message => logs.push(message),
  });
  assert.ok(callbacks.has(400), 'actual command poll registered');
  let seq = 0;
  return {
    logs,
    setOutput(value) { output = value; },
    outputDirectory() {
      const section = sections.get('works-directory');
      assert.equal(section.hidden, true);
      return JSON.parse(section.view().rows.find(row => row.id === 'json').value);
    },
    command(action, args) {
      const command = dataPath(commandFile);
      put(command, JSON.stringify({ seq: ++seq, cmds: [{ action, ...args }] }));
      callbacks.get(400)();
      assert.ok(!fs.existsSync(command), 'plugin consumed the actual on-disk command');
    },
  };
}

test('从真实 ComfyUI 删除命令清理精确作品路径与两个收藏清单', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-comfyui-delete-'));
  isolateTestProfile(root);
  const workspace = path.join(root, 'workspace');
  process.env.ENSOUL_WORKSPACE = workspace;
  const dataPath = rel => path.join(root, 'runtime', rel);
  const projectPath = rel => path.join(workspace, rel);
  const base = 'duplicate_00001_.png';
  const relative = 'comfyui/out/' + base;
  const target = projectPath(relative);
  const sameName = projectPath('comfyui/input/' + base);
  const otherProject = path.join(root, 'other/comfyui/out', base);
  for (const file of [target, sameName, otherProject]) put(file, png);

  const exact = [
    { path: relative, at: 1 },
    { path: target, at: 2 },
    { path: '"./' + relative.replace(/\//g, '\\') + '"', at: 3 },
  ];
  if (process.platform === 'win32') exact.push({ path: target.toUpperCase(), at: 4 });
  const preserved = [
    { path: 'comfyui/input/' + base, at: 5, note: '同名参考图' },
    { path: sameName, at: 6 },
    { path: otherProject, at: 7, note: '其他项目作品' },
    { path: base, at: 8, note: '未提供具体目录' },
    { path: '"' + relative, at: 9, note: '引号不完整' },
    { path: '', note: '用户元数据' },
    { note: '未知扩展记录' },
    null,
  ];
  const runtime = dataPath(favoritesFile);
  const legacy = projectPath(favoritesFile);
  const extra = { owner: 'runtime', extensionData: { keep: [1, 2] } };
  put(runtime, JSON.stringify({ ...extra, items: [...exact, ...preserved] }, null, 2).replace(/\n/g, '\r\n'));
  put(legacy, JSON.stringify({ owner: 'legacy', items: [exact[0], ...preserved] }));
  const otherDraw = { file: sameName, prompt: '同名参考' };
  put(dataPath(drawFile), JSON.stringify({ items: [{ file: relative }, otherDraw] }));
  const backend = setup(root, workspace, dataPath);
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  await t.test('实际目标删掉，同名图不动', () => {
    backend.command('delete-image', { file: relative });
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readFileSync(sameName), png);
    assert.deepEqual(fs.readFileSync(otherProject), png);
    assert.ok(backend.logs.some(line => line.includes('删除作品：' + relative)));
  });

  await t.test('收藏保留同名不同路径、歧义条目和文档附加字段', () => {
    assert.deepEqual(readJSON(runtime), { ...extra, items: preserved });
    assert.deepEqual(readJSON(legacy), { owner: 'legacy', items: preserved });
    assert.match(fs.readFileSync(runtime, 'utf8'), /\r\n/);
  });

  await t.test('最近出图记录也只移除精确路径', () => {
    assert.deepEqual(readJSON(dataPath(drawFile)).items, [otherDraw]);
  });

  await t.test('目录分区使用当前插件参数，配置切换后旧目录同名图片不能被删除', () => {
    backend.setOutput('renders/nested/../current');
    assert.deepEqual(backend.outputDirectory(), { workspace, directory: 'renders/current' });
    const custom = 'renders/current/' + base;
    put(projectPath(custom), png);
    put(target, png);
    backend.command('delete-image', { file: relative });
    assert.deepEqual(fs.readFileSync(target), png);
    backend.command('delete-image', { file: custom });
    assert.equal(fs.existsSync(projectPath(custom)), false);
    assert.deepEqual(fs.readFileSync(target), png);
    backend.setOutput('../outside');
    const rejected = backend.outputDirectory();
    assert.equal(rejected.workspace, workspace);
    assert.equal(rejected.directory, undefined);
    assert.match(rejected.error, /跑到工作区外面/);
    backend.setOutput('');
    assert.deepEqual(backend.outputDirectory(), { workspace, directory: 'comfyui/out' });
  });

  await t.test('拒绝删输出目录之外的图，保留损坏文件及完全无关的清单', () => {
    const damaged = '{ invalid favorites';
    const noMatch = '{"owner":"keep","items":[{"path":"elsewhere.png"}]}';
    put(runtime, damaged);
    put(legacy, noMatch);
    backend.command('delete-image', { file: sameName });
    assert.deepEqual(fs.readFileSync(sameName), png);
    assert.equal(fs.readFileSync(runtime, 'utf8'), damaged);
    assert.equal(fs.readFileSync(legacy, 'utf8'), noMatch);
    put(target, png);
    backend.command('delete-image', { file: target });
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(runtime, 'utf8'), damaged);
    assert.equal(fs.readFileSync(legacy, 'utf8'), noMatch);
  });
});
