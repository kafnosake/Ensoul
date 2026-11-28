const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-template-storage-'));
const app = path.join(box, 'app');
const userData = path.join(box, 'userData');
const a = path.join(box, 'a');
const b = path.join(box, 'b');
for (const dir of [app, userData, a, b]) fs.mkdirSync(dir, { recursive: true });
process.env.ENSOUL_WORKSPACE = a;
// 忽略启动器传入的源码根，确保运行时使用下面的隔离目录。
delete process.env.ENSOUL_SOURCE_ROOT;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getAppPath: () => app, getPath: () => userData, getVersion: () => 'test' },
} };
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);
const { setWorkspaceRoot } = require('../src/main/fsapi.ts');
const { store } = require('../src/main/store.ts');
const globalCraft = id => path.join(userData, '.ensoul/library/components', `${id}.json`);
function json(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body));
}
const craft = (id, name) => ({ id, panel: id, name, title: name, kind: 'chat', look: { accent: 'red' }, spec: { prompt: name } });
test.after(() => {
  store.flushNow();
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-template-storage-'));
  fs.rmSync(box, { recursive: true, force: true });
});

test('导入的个人组件做法写入全局，切换项目仍可读取', () => {
  setWorkspaceRoot(a, { trust: true });
  const imported = store.importComponent({ component: { name: 'Personal', kind: 'chat', look: { accent: 'red' }, spec: { prompt: 'Keep me' } } });
  assert.ok(imported);
  assert.ok(fs.existsSync(globalCraft(imported.id)), '个人组件模板应保存到固定应用数据根');
  assert.equal(fs.existsSync(path.join(a, '.ensoul/library/components', `${imported.id}.json`)), false);
  setWorkspaceRoot(b, { trust: true });
  assert.equal(store.componentCrafts().find(it => it.id === imported.id).spec.prompt, 'Keep me');
});

test('全局个人做法优先，项目专属和自带做法仍可读取', () => {
  json(globalCraft('priority'), craft('priority', 'Personal'));
  json(path.join(a, '.ensoul/library/components/priority.json'), craft('priority', 'Old workspace'));
  json(path.join(a, '.ensoul/library/components/project-only.json'), craft('project-only', 'Project'));
  json(path.join(app, '.ensoul/library/components/builtin.json'), craft('builtin', 'Builtin'));
  setWorkspaceRoot(a, { trust: true });
  assert.equal(store.componentCrafts().find(it => it.id === 'priority').name, 'Personal');
  assert.equal(store.componentCrafts().find(it => it.id === 'project-only').name, 'Project');
  /*
   * `source: 'app'`（自带做法）这条 —— 先把读不到这件事本身报明白，
   * 否则 "Cannot read properties of undefined (reading 'source')" 只会说
   * "find 返回了 undefined"，看不出到底是哪个 id 没被读到、还是字段改名了。
   */
  const builtin = store.componentCrafts().find(it => it.id === 'builtin');
  assert.ok(builtin, '自带做法 builtin 没被读到（appPath 那棵树没扫到？）');
  assert.equal(builtin.source, 'app');
  setWorkspaceRoot(b, { trust: true });
  assert.equal(store.componentCrafts().some(it => it.id === 'project-only'), false);
  assert.equal(store.componentCrafts().find(it => it.id === 'priority').name, 'Personal');
});

test('撤销个人组件后保留的旧项目副本不会重新出现', () => {
  setWorkspaceRoot(a, { trust: true });
  const imported = store.importComponent({ component: { name: 'Delete me', kind: 'chat', spec: { prompt: 'Old' } } });
  assert.ok(imported);
  json(path.join(a, '.ensoul/library/components', `${imported.id}.json`), craft(imported.id, 'Old copy'));
  store.removeComponent(imported.id);
  assert.equal(fs.existsSync(globalCraft(imported.id)), false);
  assert.ok(fs.existsSync(path.join(a, '.ensoul/library/components', `${imported.id}.json`)), '迁移后的工作区原件应保留');
  assert.equal(store.componentCrafts().some(it => it.id === imported.id), false);
  store.syncCraftFiles();
  assert.equal(store.componentCrafts().some(it => it.id === imported.id), false);
});


test('组件本体被占用时保留声明、钉住状态和模板，解锁后能重试', (t) => {
  setWorkspaceRoot(a, { trust: true });
  const panel = store.createPanel({ title: '锁住的会话' });
  store.declareComponent(panel.id, '锁住的组件');
  store.pinComponent(panel.id);
  const body = path.join(userData, 'components', panel.id + '.json');
  const before = fs.readFileSync(body);
  const unlink = fs.unlinkSync;
  const lock = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === body) throw Object.assign(new Error('组件正在使用'), { code: 'EBUSY' });
    return unlink(file);
  });
  assert.throws(() => store.removeComponent(panel.id), /正在使用/);
  assert.equal(panel.component, '锁住的组件');
  assert.equal(panel.pinned, true);
  assert.deepEqual(fs.readFileSync(body), before);
  assert.ok(fs.existsSync(globalCraft(panel.id)));
  lock.mock.restore();
  store.removeComponent(panel.id);
  assert.ok(!fs.existsSync(body));
  assert.equal(panel.component, undefined);
  assert.equal(store.panel(panel.id), panel);
});

test('删除模板写盘失败时仍能完整打开已收起的会话并重试', (t) => {
  const panel = store.createPanel({ title: '能重试的模板' });
  store.declareComponent(panel.id, '能重试的模板');
  store.patchPanel(panel.id, { draft: '保留这段草稿' });
  assert.equal(store.closePanel(panel.id), true);
  const body = path.join(userData, 'components', panel.id + '.json');
  const before = fs.readFileSync(body);
  const recipe = globalCraft(panel.id);
  const unlink = fs.unlinkSync;
  const lock = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === recipe) throw Object.assign(new Error('模板正在使用'), { code: 'EBUSY' });
    return unlink(file);
  });
  assert.throws(() => store.removeComponent(panel.id), /正在使用/);
  assert.deepEqual(fs.readFileSync(body), before);
  assert.ok(store.componentCrafts().some((item) => item.id === panel.id));
  assert.equal(store.openComponent(panel.id).draft, '保留这段草稿');
  lock.mock.restore();
  store.removeComponent(panel.id);
  assert.ok(!store.componentRefs().some((item) => item.id === panel.id));
});


test('同名的已声明组件和独立模板可分别选择和撤销', () => {
  setWorkspaceRoot(a, { trust: true });
  const panel = store.createPanel({ title: '早班记录' });
  store.declareComponent(panel.id, '同名记录');
  const other = 'same-name-separate-recipe';
  json(globalCraft(other), craft(other, '同名记录'));
  const listed = store.componentRefs().map((item) => item.id);
  assert.ok(listed.includes(panel.id));
  assert.ok(listed.includes(other));
  store.removeComponent(other);
  assert.equal(store.componentRefs().some((item) => item.id === other), false);
  assert.equal(fs.existsSync(globalCraft(other)), false);
  assert.equal(store.panel(panel.id).component, '同名记录');
});

test('旧单文件拆分不覆盖已有全局模板，也不复活已撤销模板', () => {
  setWorkspaceRoot(a, { trust: true });
  json(globalCraft('legacy-existing'), craft('legacy-existing', 'Current'));
  json(path.join(userData, '.ensoul/library/presets.json'), { items: [craft('legacy-existing', 'Old'), craft('legacy-new', 'New')] });
  store.syncCraftFiles();
  assert.equal(store.componentCrafts().find(it => it.id === 'legacy-existing').name, 'Current');
  assert.equal(store.componentCrafts().find(it => it.id === 'legacy-new').name, 'New');
  assert.ok(fs.existsSync(globalCraft('legacy-new')));
});

test('旧个人模板复制后切换仍可用，撤销后重复迁移不会复活', () => {
  const root = path.join(box, 'migration');
  const original = path.join(root, '.ensoul/library/components/migrated-personal.json');
  json(original, craft('migrated-personal', 'Migrated'));
  const oldText = fs.readFileSync(original, 'utf8');
  const { migrateRuntimeData } = require('../src/main/storage.ts');
  migrateRuntimeData(root);
  assert.ok(fs.existsSync(globalCraft('migrated-personal')));
  assert.equal(fs.readFileSync(original, 'utf8'), oldText);
  setWorkspaceRoot(b, { trust: true });
  assert.equal(store.componentCrafts().find(it => it.id === 'migrated-personal').name, 'Migrated');
  store.removeComponent('migrated-personal');
  migrateRuntimeData(root);
  setWorkspaceRoot(root, { trust: true });
  assert.equal(store.componentCrafts().some(it => it.id === 'migrated-personal'), false);
  assert.equal(fs.existsSync(globalCraft('migrated-personal')), false);
});

test('修改只有项目副本的模板生成全局个人版本，保留项目源文件', () => {
  const original = path.join(a, '.ensoul/library/components/rename-project.json');
  json(original, craft('rename-project', 'Project name'));
  const oldText = fs.readFileSync(original, 'utf8');
  setWorkspaceRoot(a, { trust: true });
  assert.equal(store.renameComponent('rename-project', 'Personal name'), true);
  assert.equal(fs.readFileSync(original, 'utf8'), oldText);
  assert.equal(JSON.parse(fs.readFileSync(globalCraft('rename-project'))).name, 'Personal name');
  setWorkspaceRoot(b, { trust: true });
  assert.equal(store.componentCrafts().find(it => it.id === 'rename-project').name, 'Personal name');
});

test('旧组件本体的内嵌做法不覆盖已有全局模板', () => {
  json(globalCraft('stow-conflict'), craft('stow-conflict', 'Current'));
  const oldBody = path.join(userData, 'components/stow-conflict.json');
  json(oldBody, { id: 'stow-conflict', component: 'Old body', kind: 'chat', title: 'Old body', look: { accent: 'blue' }, spec: { prompt: 'Old body' }, chat: [] });
  const oldText = fs.readFileSync(oldBody, 'utf8');
  store.syncCraftFiles();
  assert.equal(JSON.parse(fs.readFileSync(globalCraft('stow-conflict'))).name, 'Current');
  assert.equal(fs.readFileSync(oldBody, 'utf8'), oldText);
});

test('已存个人组件改名同步全局做法，继续保留原提示词', () => {
  setWorkspaceRoot(a, { trust: true });
  const imported = store.importComponent({ component: { name: 'Before rename', kind: 'chat', spec: { prompt: 'Same prompt' } } });
  assert.ok(imported);
  assert.equal(store.renameComponent(imported.id, 'After rename'), true);
  const saved = JSON.parse(fs.readFileSync(globalCraft(imported.id), 'utf8'));
  assert.equal(saved.name, 'After rename');
  assert.equal(saved.spec.prompt, 'Same prompt');
});

test('连续工作区广播复用模板摘要，外部改动在下一次广播可见', (t) => {
  setWorkspaceRoot(b, { trust: true });
  const entries = new Set();
  const dir = path.join(b, '.ensoul', 'library', 'components');
  for (let i = 0; i < 40; i++) {
    const id = 'broadcast-' + i;
    const file = path.join(dir, id + '.json');
    const value = craft(id, '广播模板 ' + i);
    value.spec.prompt = '示例'.repeat(16000);
    json(file, value);
    entries.add(file);
  }
  const file = path.join(dir, 'broadcast-0.json');
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (current, ...args) => {
    if (entries.has(current)) reads++;
    return read(current, ...args);
  });
  const refs = () => store.publicState().componentRefs.filter((ref) => ref.id.startsWith('broadcast-'));
  assert.equal(refs().length, 40);
  reads = 0;
  for (let frame = 0; frame < 6; frame++) assert.equal(refs().length, 40);
  assert.equal(reads, 0, '模板没有变化的广播不重新读取模板正文');
  assert.ok(Number.isInteger(store.componentDirs().craftCount));
  assert.equal(reads, 0, '设置中的模板数同样可以从摘要得出');
  const before = refs().find((item) => item.id === 'broadcast-0');
  assert.equal(before.craftSource, 'ws');
  assert.ok(before.craftVersion);
  const one = store.componentCrafts('broadcast-1');
  assert.equal(one.length, 1);
  assert.equal(one[0].id, 'broadcast-1');
  assert.equal(reads, 1, '打开一件只读该件正文');
  reads = 0;
  json(file, craft('broadcast-0', '外部改名'));
  const edited = refs().find((item) => item.id === 'broadcast-0');
  assert.equal(edited.name, '外部改名');
  assert.notEqual(edited.craftVersion, before.craftVersion);
  assert.equal(edited.bytes, fs.statSync(file).size);
  assert.equal(reads, 1);
  fs.unlinkSync(file);
  assert.equal(refs().length, 39);
  setWorkspaceRoot(a, { trust: true });
});

test('损坏的模板只尝试读取一次，文件修好后自动恢复', (t) => {
  setWorkspaceRoot(a, { trust: true });
  const id = 'temporarily-invalid-recipe';
  const file = globalCraft(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"name":');
  let reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (current, ...args) => {
    if (current === file) reads++;
    return read(current, ...args);
  });
  for (let frame = 0; frame < 4; frame++) {
    assert.equal(store.componentRefs().some((item) => item.id === id), false);
  }
  assert.equal(reads, 1);
  json(file, craft(id, '模板已修好'));
  assert.equal(store.componentRefs().find((item) => item.id === id).name, '模板已修好');
  assert.equal(reads, 2);
});
