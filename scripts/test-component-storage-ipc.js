'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-component-ipc-'));
const userData = path.join(box, 'userData');
const workspace = path.join(box, 'workspace');
const app = path.join(box, 'app');
for (const dir of [userData, workspace, app]) fs.mkdirSync(dir);
process.env.ENSOUL_SOURCE_ROOT = app;
process.env.ENSOUL_WORKSPACE = workspace;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getAppPath: () => app, getPath: () => userData },
} };
require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);

const { setWorkspaceRoot } = require('../src/main/fsapi.ts');
const { store } = require('../src/main/store.ts');
const { registerComponentIpc } = require('../src/main/component-ipc.ts');
const { craftFileOf } = require('../src/main/store-component-crafts.ts');

setWorkspaceRoot(workspace);
store.load();
const handlers = new Map();
let published;
registerComponentIpc({
  handle(channel, listener) { handlers.set(channel, listener); },
}, {
  store,
  host: {},
  refresh() {
    const ws = store.publicState();
    published = structuredClone({ panels: ws.panels, components: ws.componentRefs });
  },
});
const invoke = (name, ...args) => handlers.get('cmp:' + name)({}, ...args);
const ref = id => invoke('list').find(entry => entry.id === id);
const bodyFile = id => path.join(userData, 'components', id + '.json');
const read = target => JSON.parse(fs.readFileSync(target, 'utf8'));
const bytes = target => fs.readFileSync(target);

function createPanel() {
  return store.createPanel({
    kind: 'chat', title: '组件原标题', spec: { systemPrompt: '模板保留提示词', text: '局部正文' },
    chat: [{ id: 'message-a', role: 'user', content: '历史内容', createdAt: 1 }],
  });
}

function createDeclared() {
  const panel = createPanel();
  const { id } = panel;
  assert.equal(invoke('declare', id, '组件原声明').component, '组件原声明');
  const craft = craftFileOf(id);
  const recipe = read(craft);
  fs.writeFileSync(craft, JSON.stringify({ ...recipe, note: '人工备注', at: 123 }));
  return { panel, id, craft, body: bodyFile(id) };
}

function failRename(t, target) {
  const rename = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) throw Object.assign(new Error('fixture storage blocked'), { code: 'EIO' });
    return rename(from, to);
  });
}

function assertNoTemporaryFiles(target) {
  assert.ok(!fs.readdirSync(path.dirname(target)).some(name => name.startsWith(path.basename(target) + '.') && name.endsWith('.tmp')));
}

test.after(() => {
  store.flushNow();
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.match(path.basename(box), /^ensoul-component-ipc-/);
  fs.rmSync(box, { recursive: true, force: true });
});

for (const blocked of ['body', 'craft']) {
  test('活动组件改名被阻挡在 ' + blocked + ' 后，IPC 与磁盘仍保留旧状态', t => {
    const { panel, id, craft, body } = createDeclared();
    const previous = structuredClone(panel);
    const bodyBefore = bytes(body);
    const craftBefore = bytes(craft);
    const error = failRename(t, blocked === 'body' ? body : craft);

    assert.equal(invoke('rename', id, '后来改名'), false);
    assert.deepEqual(panel, previous);
    assert.equal(published.panels[id].title, previous.title);
    assert.equal(ref(id).component, previous.component);
    assert.deepEqual(bytes(body), bodyBefore);
    assert.deepEqual(bytes(craft), craftBefore);
    assertNoTemporaryFiles(body);
    assertNoTemporaryFiles(craft);
    error.mock.restore();

    assert.equal(invoke('rename', id, '后来改名'), true);
    assert.equal(store.panel(id), panel);
    assert.equal(panel.title, '后来改名');
    assert.equal(panel.component, '后来改名');
    assert.equal(ref(id).name, '后来改名');
    assert.equal(read(body).title, '后来改名');
    assert.deepEqual(read(body).chat, previous.chat);
    const updated = read(craft);
    assert.equal(updated.name, '后来改名');
    assert.equal(updated.title, '后来改名');
    assert.equal(updated.note, '人工备注');
    assert.equal(updated.at, 123);
    assert.equal(updated.spec.systemPrompt, '模板保留提示词');
  });

  test('首次声明被阻挡在 ' + blocked + ' 后，可重试且没有半成品', t => {
    const panel = createPanel();
    const { id } = panel;
    const body = bodyFile(id);
    const craft = craftFileOf(id);
    const previous = structuredClone(panel);
    const error = failRename(t, blocked === 'body' ? body : craft);
    assert.equal(invoke('declare', id, '第一次声明'), null);
    assert.deepEqual(panel, previous);
    assert.equal(published.panels[id].component, undefined);
    assert.equal(ref(id), undefined);
    assert.equal(fs.existsSync(body), false);
    assert.equal(fs.existsSync(craft), false);
    error.mock.restore();

    assert.equal(invoke('declare', id, '第一次声明').component, '第一次声明');
    assert.equal(panel.title, previous.title);
    assert.equal(read(body).component, '第一次声明');
    assert.equal(read(craft).name, '第一次声明');
  });
}

for (const open of [true, false]) {
  test((open ? '活动' : '收纳') + '组件钉住与释放都等本体写成再发布', t => {
    const { panel, id, craft, body } = createDeclared();
    if (!open) assert.equal(store.closePanel(id), true);
    // 老组件的本体可能仍内嵌做法。钉住和释放只改 pinned，不迁移这份旧数据。
    const legacy = { ...read(body), legacyFlag: '保留', look: { accent: '#876543' },
      spec: { text: '旧正文', systemPrompt: '旧内嵌提示词' } };
    fs.writeFileSync(body, JSON.stringify(legacy));
    const recipeBefore = bytes(craft);

    for (const desired of [true, false]) {
      const action = desired ? 'pin' : 'unpin';
      const bodyBefore = bytes(body);
      const previous = store.panel(id) && structuredClone(store.panel(id));
      const error = failRename(t, body);
      assert.equal(invoke(action, id), false);
      assert.deepEqual(store.panel(id), previous);
      assert.equal(ref(id).pinned, !desired);
      assert.deepEqual(bytes(body), bodyBefore);
      assert.deepEqual(bytes(craft), recipeBefore);
      error.mock.restore();

      assert.equal(invoke(action, id), true);
      if (open) assert.equal(Boolean(panel.pinned), desired);
      assert.equal(ref(id).pinned, desired);
      assert.deepEqual(read(body), { ...legacy, pinned: desired });
      assert.deepEqual(bytes(craft), recipeBefore);
    }
  });
}

test('收纳本体暂时无法读取时，不降级成仅有模板的改名', t => {
  const { id, body, craft } = createDeclared();
  assert.equal(store.closePanel(id), true);
  const bodyBefore = bytes(body);
  const craftBefore = bytes(craft);
  const exists = fs.existsSync;
  const readFile = fs.readFileSync;
  const hide = t.mock.method(fs, 'existsSync', target => target === body ? false : exists(target));
  const blocked = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === body) throw Object.assign(new Error('fixture no access'), { code: 'EACCES' });
    return readFile(target, ...args);
  });
  assert.equal(invoke('rename', id, '不该提交的名称'), false);
  blocked.mock.restore();
  hide.mock.restore();
  assert.deepEqual(bytes(body), bodyBefore);
  assert.deepEqual(bytes(craft), craftBefore);
  assert.equal(ref(id).component, '组件原声明');

  assert.equal(invoke('rename', id, '重试时改名'), true);
  assert.equal(ref(id).component, '重试时改名');
});

test('没有组件名或面板标题时，不产生无效归档', () => {
  const panel = store.createPanel({ title: '' });
  const previous = structuredClone(panel);
  assert.equal(invoke('declare', panel.id, ''), null);
  assert.deepEqual(panel, previous);
  assert.equal(fs.existsSync(bodyFile(panel.id)), false);
  assert.equal(ref(panel.id), undefined);
});

test('重新声明失败时还原原来的模板撤销标记，解锁后能重新声明', t => {
  const { panel, id, craft, body } = createDeclared();
  invoke('remove', id);
  const marker = path.join(path.dirname(craft), '.removed', path.basename(craft));
  const tombstone = bytes(marker);
  const previous = structuredClone(panel);
  const blocked = failRename(t, body);
  assert.equal(invoke('declare', id, '尝试重新声明'), null);
  assert.deepEqual(panel, previous);
  assert.deepEqual(bytes(marker), tombstone);
  assert.equal(ref(id), undefined);
  assert.equal(fs.existsSync(craft), false);
  assertNoTemporaryFiles(marker);
  blocked.mock.restore();

  assert.equal(invoke('declare', id, '新的声明').component, '新的声明');
  assert.equal(read(craft).name, '新的声明');
  assert.equal(fs.existsSync(marker), false);
  assertNoTemporaryFiles(marker);
});

test('仅有模板的改名遇到部分写入时，原模板仍完整并可重试', t => {
  const id = 'catalog-template-only';
  const file = craftFileOf(id);
  const recipe = { id, panel: id, title: '原有模板', name: '原有模板', kind: 'chat',
    spec: { systemPrompt: '旧提示词' }, note: '旧备注', at: 11 };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(recipe));
  const before = bytes(file);
  assert.equal(ref(id).craftOnly, true);
  const write = fs.writeFileSync;
  const failure = t.mock.method(fs, 'writeFileSync', (target, content, ...args) => {
    if (typeof target === 'string' && path.dirname(target) === path.dirname(file)) {
      write(target, String(content).slice(0, 9), ...args);
      throw Object.assign(new Error('fixture short write'), { code: 'ENOSPC' });
    }
    return write(target, content, ...args);
  });
  assert.equal(invoke('rename', id, '改名后的模板'), false);
  assert.deepEqual(bytes(file), before);
  assert.equal(ref(id).name, '原有模板');
  assertNoTemporaryFiles(file);
  failure.mock.restore();

  assert.equal(invoke('rename', id, '改名后的模板'), true);
  assert.deepEqual(read(file), { ...recipe, title: '改名后的模板', name: '改名后的模板' });
  assert.equal(ref(id).name, '改名后的模板');
});
