const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const electron = require.resolve('electron');
const storeModule = require.resolve('../src/main/store.ts');
let root;
let store;

require.cache[electron] = {
  id: electron, filename: electron, loaded: true, exports: {
    app: { getPath: () => path.join(root, 'userData'), getAppPath: () => path.join(root, 'app') },
  },
};
require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);

const { readTextVersioned, setWorkspaceRoot } = require('../src/main/fsapi.ts');
const { findPanel, makeTabGroup } = require('../src/main/workspace.ts');
const originalWorkspace = process.env.ENSOUL_WORKSPACE;
const originalSourceRoot = process.env.ENSOUL_SOURCE_ROOT;

function data(...parts) {
  return path.join(root, 'userData', ...parts);
}

function json(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function message(content, extra = {}) {
  return { id: 'user-1', role: 'user', content, createdAt: 1, ...extra };
}

function snapshot(id, title, chat, extra = {}) {
  const panel = { id, title, kind: 'chat', origin: 'user', createdAt: 1, updatedAt: 2 };
  if (chat) panel.chat = chat;
  return { panels: { [id]: panel }, layout: makeTabGroup('tabs-saved', [id]), ...extra };
}

test.beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-store-'));
  process.env.ENSOUL_WORKSPACE = path.join(root, 'workspace');
  process.env.ENSOUL_SOURCE_ROOT = path.join(root, 'app');
  for (const dir of [process.env.ENSOUL_WORKSPACE, process.env.ENSOUL_SOURCE_ROOT, data()]) {
    fs.mkdirSync(dir);
  }
  setWorkspaceRoot(process.env.ENSOUL_WORKSPACE);
  delete require.cache[storeModule];
  store = require(storeModule).store;
});

test.afterEach(() => {
  store.flushNow();
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('ensoul-store-'));
  fs.rmSync(root, { recursive: true, force: true });
  if (originalWorkspace === undefined) delete process.env.ENSOUL_WORKSPACE;
  else process.env.ENSOUL_WORKSPACE = originalWorkspace;
  if (originalSourceRoot === undefined) delete process.env.ENSOUL_SOURCE_ROOT;
  else process.env.ENSOUL_SOURCE_ROOT = originalSourceRoot;
});

function openEditor(rel) {
  const read = readTextVersioned(rel);
  store.openFile(rel, read.text, read.version);
  return Object.values(store.state.panels).find((panel) => panel.file === rel);
}

test('恢复读取失败的文件只更新失败快照，并保留重新读到的预览类型', () => {
  const missing = openEditor('recovered.bin');
  const realPath = path.join(process.env.ENSOUL_WORKSPACE, 'example.txt');
  fs.writeFileSync(realPath, '读取失败：这是文档中真实的一句话');
  const real = openEditor('example.txt');
  fs.writeFileSync(realPath, '外部新版本');
  fs.writeFileSync(path.join(process.env.ENSOUL_WORKSPACE, 'recovered.bin'), Buffer.from([5, 0, 3]));
  const seen = [];
  assert.equal(store.refreshFailedFiles((rel) => {
    seen.push(rel);
    return readTextVersioned(rel);
  }), 1);
  assert.deepEqual(seen, ['recovered.bin']);
  assert.equal(store.state.panels[missing.id].fileVersion.preview, 'binary');
  assert.equal(store.state.panels[real.id].spec.text, '读取失败：这是文档中真实的一句话');
});

test('切换界面语言之后仍能恢复旧版本留下的读取错误', () => {
  const { getLang, setLangValue } = require('../src/shared/i18n.ts');
  const original = getLang();
  try {
    for (const [lang, text] of [['en', '读取失败：ENOENT'], ['zh', 'Read failed: ENOENT']]) {
      setLangValue(lang);
      const file = lang + '.txt';
      const panel = store.createPanel({ kind: 'editor', file, fileVersion: { hash: 'missing', size: 0, mtimeMs: 0 } });
      store.patchPanel(panel.id, { spec: { ...panel.spec, text } });
      fs.writeFileSync(path.join(process.env.ENSOUL_WORKSPACE, file), '恢复后的正文');
      assert.equal(store.refreshFailedFiles(readTextVersioned), 1);
      assert.equal(store.state.panels[panel.id].spec.text, '恢复后的正文');
    }
  } finally { setLangValue(original); }
});

test('文件树重开已有编辑器时保留未保存草稿及原始版本', () => {
  const file = path.join(process.env.ENSOUL_WORKSPACE, 'note.txt');
  fs.writeFileSync(file, '打开时的版本');
  const panel = openEditor('note.txt');
  const baseline = panel.fileVersion;
  store.patchPanel(panel.id, { spec: { ...panel.spec, text: '还未保存的草稿' } });
  fs.writeFileSync(file, '磁盘上的外部改动');

  const reopened = openEditor('note.txt');
  assert.equal(reopened.id, panel.id);
  assert.equal(reopened.spec.text, '还未保存的草稿');
  assert.deepEqual(reopened.fileVersion, baseline);
  assert.equal(store.publicState().panels[panel.id].fileDirty, true);
});

test('文件树重开干净的编辑器时刷新正文及版本', () => {
  const file = path.join(process.env.ENSOUL_WORKSPACE, 'note.txt');
  fs.writeFileSync(file, '打开时的版本');
  const panel = openEditor('note.txt');
  const baseline = panel.fileVersion;
  fs.writeFileSync(file, '磁盘已更新');

  const reopened = openEditor('note.txt');
  assert.equal(reopened.id, panel.id);
  assert.equal(reopened.spec.text, '磁盘已更新');
  assert.ok(baseline, '全新面板也要记录打开时的版本');
  assert.notEqual(reopened.fileVersion.hash, baseline.hash);
  assert.equal(store.publicState().panels[panel.id].fileDirty, false);
});

test('文件树重开没有版本的旧编辑器时保留无法确认来源的内容', () => {
  const file = path.join(process.env.ENSOUL_WORKSPACE, 'legacy.txt');
  fs.writeFileSync(file, '当前磁盘正文');
  const panel = store.createPanel({ kind: 'editor', file: 'legacy.txt' });
  store.patchPanel(panel.id, { spec: { ...panel.spec, text: '旧面板里的草稿' } });

  const reopened = openEditor('legacy.txt');
  assert.equal(reopened.id, panel.id);
  assert.equal(reopened.spec.text, '旧面板里的草稿');
});

test('文件树重开二进制占位面板时根据显示正文基线刷新', () => {
  const file = path.join(process.env.ENSOUL_WORKSPACE, 'binary.dat');
  fs.writeFileSync(file, Buffer.from([0, 1, 2]));
  const panel = openEditor('binary.dat');
  assert.equal(store.publicState().panels[panel.id].fileDirty, false);
  fs.writeFileSync(file, '这次是文本');
  const reopened = openEditor('binary.dat');
  assert.equal(reopened.id, panel.id);
  assert.equal(reopened.spec.text, '这次是文本');
  assert.equal(store.publicState().panels[panel.id].fileDirty, false);
});

test('文件树打开新文件时不覆盖未命名编辑器的内容', () => {
  const unsaved = store.createPanel({ kind: 'editor' });
  store.patchPanel(unsaved.id, { spec: { ...unsaved.spec, text: '未命名草稿' } });
  fs.writeFileSync(path.join(process.env.ENSOUL_WORKSPACE, 'note.txt'), '磁盘上的正文');

  const opened = openEditor('note.txt');
  assert.notEqual(opened.id, unsaved.id);
  assert.equal(unsaved.spec.text, '未命名草稿');
  assert.equal(unsaved.file, undefined);
});

test('普通面板归档失败时保留原位置、草稿及磁盘正文', () => {
  const panel = store.createPanel({ chat: [message('不要丢掉这句')] });
  store.patchPanel(panel.id, { draft: '留着这份草稿' });
  store.detachPanel(panel.id);
  store.flushNow();
  const before = structuredClone(store.state);
  const body = data('panels', panel.id + '.json');
  const text = fs.readFileSync(body, 'utf8');
  fs.writeFileSync(data('closed'), '模拟归档目录无法创建');

  assert.equal(store.closePanel(panel.id), false);
  assert.equal(store.panel(panel.id), panel);
  assert.deepEqual(store.state, before);
  assert.equal(fs.readFileSync(body, 'utf8'), text);

  fs.unlinkSync(data('closed'));
  assert.equal(store.closePanel(panel.id), true);
  assert.equal(store.panel(panel.id), undefined);
  assert.equal(store.reopenPanel(panel.id), true);
  assert.equal(store.panel(panel.id).draft, '留着这份草稿');
  assert.deepEqual(store.panel(panel.id).chat, panel.chat);
});

test('有人聊过的后台派生面板归档失败可以重试，重开时进入布局', () => {
  const panel = store.createPanel({
    origin: 'panel-old-parent',
    hidden: true,
    chat: [message('', { images: ['fixture.png'] })],
  });
  store.flushNow();
  const body = data('panels', panel.id + '.json');
  fs.mkdirSync(data('closed', panel.id + '.json'), { recursive: true });

  assert.equal(store.closePanel(panel.id), false);
  assert.equal(store.panel(panel.id), panel);
  assert.equal(panel.derivedFrom, 'panel-old-parent');
  assert.equal(panel.hidden, true);
  assert.deepEqual(readJson(body).chat, panel.chat);

  fs.rmdirSync(data('closed', panel.id + '.json'));
  assert.equal(store.closePanel(panel.id), true);
  assert.deepEqual(store.closedPanels().map((ref) => ref.id), [panel.id]);
  assert.equal(store.reopenPanel(panel.id), true);
  const reopened = store.panel(panel.id);
  assert.notEqual(reopened, panel);
  assert.equal(reopened.derivedFrom, undefined);
  assert.equal(reopened.origin, 'ai');
  assert.equal(reopened.hidden, undefined);
  assert.ok(findPanel(store.state, panel.id));
  assert.deepEqual(reopened.chat, panel.chat);
});


function closedFixture() {
  const { runtimePath } = require('../src/main/storage.ts');
  const panel = store.createPanel({ chat: [message('可恢复的对话')] });
  const archive = data('closed', panel.id + '.json');
  const slot = runtimePath('.ensoul/state/histconv/' + panel.id + '.json', process.env.ENSOUL_WORKSPACE);
  const space = runtimePath('.ensoul/panels/' + panel.id, process.env.ENSOUL_WORKSPACE);
  const attachment = path.join(space, 'attachment.json');
  json(slot, { note: '对应会话' });
  json(attachment, { title: '附件' });
  assert.equal(store.closePanel(panel.id), true);
  return { id: panel.id, archive, slot, space, attachment };
}

test('另一窗口刚放回会话时，过期的历史删除按钮保留活动会话的数据', () => {
  const { id, slot, attachment } = closedFixture();
  assert.equal(store.reopenPanel(id), true);
  assert.deepEqual(store.forgetClosed(id), { removed: [], failed: [] });
  assert.deepEqual(readJson(slot), { note: '对应会话' });
  assert.deepEqual(readJson(attachment), { title: '附件' });
  assert.ok(store.panel(id));
});

test('归档文件被占用时如实报告，解除占用后能重试删除', (t) => {
  const { id, archive } = closedFixture();
  const unlink = fs.unlinkSync;
  const lock = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === archive) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    return unlink(file);
  });
  const report = store.forgetClosed(id);
  assert.deepEqual(report.failed, [archive]);
  assert.ok(!report.removed.includes(archive));
  assert.ok(store.closedPanels().some((entry) => entry.id === id));
  lock.mock.restore();
  assert.deepEqual(store.forgetClosed(id), { removed: [archive], failed: [] });
  assert.ok(!fs.existsSync(archive));
});

test('历史槽或私有附件未能清掉时保留历史入口供重试', (t) => {
  const { id, archive, slot, space, attachment } = closedFixture();
  const unlink = fs.unlinkSync;
  const rm = fs.rmSync;
  const slotLock = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === slot) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    return unlink(file);
  });
  const spaceLock = t.mock.method(fs, 'rmSync', (file, options) => {
    if (file === space) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    return rm(file, options);
  });
  const first = store.forgetClosed(id);
  assert.deepEqual(first.failed.sort(), [slot, space].sort());
  assert.ok(fs.existsSync(archive));
  assert.ok(fs.existsSync(attachment));
  assert.ok(store.closedPanels().some((entry) => entry.id === id));
  slotLock.mock.restore();
  spaceLock.mock.restore();
  const retry = store.forgetClosed(id);
  assert.deepEqual(retry.failed, []);
  assert.deepEqual(retry.removed.sort(), [archive, slot, space].sort());
  for (const file of [archive, slot, space]) assert.ok(!fs.existsSync(file));
});

test('仅含附件草稿的面板在重新启动后还能从历史打开', () => {
  store.load();
  const panel = store.createPanel({ title: '只有附件的草稿', kind: 'chat', hidden: true });
  assert.equal(store.closePanel(panel.id, true), true);
  assert.equal(store.flushNow(), true);
  delete require.cache[storeModule];
  store = require(storeModule).store;
  store.load();
  assert.equal(store.reopenPanel(panel.id), true);
  assert.equal(Object.hasOwn(store.panel(panel.id), 'keptForDraftMedia'), false);
});

test('空白会话、隐私会话和只有机器消息的派生会话无需归档', () => {
  const panels = [
    store.createPanel({}),
    store.createPanel({ privacy: true, chat: [message('隐私消息')] }),
    store.createPanel({ derivedFrom: 'panel-parent', chat: [
      message('【派单令牌 1】'),
      message('（本轮可用工具与技能清单）', { id: 'refs', refs: true }),
      message('机器补充', { id: 'ctx', ctx: true }),
      message('旧版铺垫', { id: 'silent', silent: true }),
    ] }),
  ];
  for (const panel of panels) {
    assert.equal(store.closePanel(panel.id), true);
    assert.equal(store.panel(panel.id), undefined);
  }
  assert.deepEqual(store.closedPanels(), []);
});

test('长流退出布局后继续保留同一份会话', () => {
  const panel = store.createPanel({ longFlow: true, chat: [message('一段长流')] });
  assert.equal(store.closePanel(panel.id), true);
  assert.equal(store.panel(panel.id).hidden, true);
  assert.equal(findPanel(store.state, panel.id), null);
  assert.deepEqual(store.panel(panel.id).chat, panel.chat);
  assert.deepEqual(store.closedPanels(), []);
});

test('主文件缺失时从备份恢复内联和拆分正文以及旧组件', () => {
  const raw = snapshot('panel-inline', '旧面板', [message('存在主文件里的正文')], {
    disabledPlugins: ['disabled-fixture'],
    disabledSkills: ['disabled-skill'],
    components: [{
      id: 'legacy-component', name: '旧组件', kind: 'chat', look: { accent: '#123456' },
      spec: { systemPrompt: '旧提示词', text: '旧组件正文' }, createdAt: 1,
    }],
    workspace: path.join(root, 'workspace'),
    recentWorkspaces: [path.join(root, 'workspace')],
  });
  const split = snapshot('panel-split', '拆分面板');
  const missingBody = snapshot('panel-skeleton', '仅剩骨架');
  Object.assign(raw.panels, split.panels, missingBody.panels);
  raw.layout = makeTabGroup('tabs-saved', Object.keys(raw.panels));
  json(data('panels', 'panel-split.json'), {
    ...split.panels['panel-split'], status: 'working', chat: [message('分开存的正文')],
  });
  json(data('workspace.json.bak'), raw);

  store.load();
  assert.deepEqual(store.panel('panel-inline').chat, raw.panels['panel-inline'].chat);
  assert.equal(store.panel('panel-split').chat[0].content, '分开存的正文');
  assert.equal(store.panel('panel-split').status, 'error');
  assert.deepEqual(store.state.layout.panels, Object.keys(raw.panels));
  assert.deepEqual(store.history('panel-skeleton'), []);
  assert.deepEqual(store.state.recentWorkspaces, raw.recentWorkspaces);
  assert.deepEqual(store.disabledPlugins(), raw.disabledPlugins);
  assert.deepEqual(store.disabledSkills(), raw.disabledSkills);
  assert.ok(store.componentRefs().some((ref) => ref.id === 'legacy-component'));
  const legacy = store.openComponent('legacy-component');
  assert.equal(legacy.spec.systemPrompt, '旧提示词');
  assert.equal(legacy.spec.text, '旧组件正文');
  store.flushNow();
  assert.deepEqual(readJson(data('workspace.json.bak')), raw);
  assert.ok(readJson(data('workspace.json')).panels['panel-inline']);
});

test('主文件结构失效时恢复备份，保存时保留完好的备份', () => {
  const raw = snapshot('panel-kept', '正确备份', [message('仍能恢复')]);
  json(data('workspace.json.bak'), raw);
  json(data('workspace.json'), { panels: [], layout: {} });

  store.load();
  assert.equal(store.panel('panel-kept').chat[0].content, '仍能恢复');
  store.flushNow();
  assert.deepEqual(readJson(data('workspace.json.bak')), raw);
  assert.ok(readJson(data('workspace.json')).panels['panel-kept']);
});

test('有效主文件优先于备份', () => {
  json(data('workspace.json'), snapshot('panel-new', '最新主文件', [message('最新消息')]));
  json(data('workspace.json.bak'), snapshot('panel-old', '旧备份', [message('旧消息')]));

  store.load();
  assert.equal(store.panel('panel-new').chat[0].content, '最新消息');
  assert.equal(store.panel('panel-old'), undefined);
});

test('克隆活动组件只带历史与配置，队列、工作状态及可变数据独立', () => {
  const source = store.createPanel({
    title: '活动组件',
    chat: [message('历史消息', { images: ['old.png'] })],
  });
  const revision = { at: 1, title: '旧标题', look: source.look, spec: source.spec, note: '旧版本' };
  store.patchPanel(source.id, {
    component: '可复用组件',
    pinned: true,
    outbox: [{ id: 'queued', taskId: 'source-task', text: '只发给原面板', at: 1 }],
    status: 'working',
    awaitingTasks: 2,
    awaitingNames: ['原工位'],
    live: { input: 10 },
    liveTurn: message('正在运行', { role: 'assistant' }),
    revisions: [revision],
    redoRevisions: [revision],
    compact: {
      summary: '已完成摘要', upTo: 0, at: 1, pending: { at: 2, source: 'manual' },
      marks: [{ id: 'mark', at: 1 }],
    },
    spec: { actions: [{ id: 'action', label: '原动作', prompt: '原提示' }] },
  });

  const clone = store.cloneComponent(source.id);
  assert.notEqual(clone.id, source.id);
  assert.equal(clone.status, 'idle');
  assert.equal(clone.component, source.component);
  for (const key of ['outbox', 'awaitingTasks', 'awaitingNames', 'live', 'liveTurn', 'redoRevisions', 'pinned']) {
    assert.equal(clone[key], undefined, key);
  }
  assert.deepEqual(clone.revisions, []);
  assert.equal(clone.compact.pending, undefined);
  assert.equal(clone.compact.summary, '已完成摘要');
  assert.deepEqual(clone.chat, source.chat);
  clone.chat[0].images.push('new.png');
  clone.spec.actions[0].label = '克隆动作';
  clone.compact.marks[0].at = 6;
  assert.deepEqual(source.chat[0].images, ['old.png']);
  assert.equal(source.spec.actions[0].label, '原动作');
  assert.equal(source.compact.marks[0].at, 1);
  assert.equal(source.compact.pending.at, 2);
  assert.equal(source.outbox[0].taskId, 'source-task');
  assert.equal(source.status, 'working');
});

function bodyOf(file, id) {
  return path.dirname(String(file)) === data('panels')
    && path.basename(String(file)).startsWith(id + '.json');
}

function pauseFileIO(t, operations) {
  let observed;
  let resume;
  let blocked = false;
  const started = new Promise((resolve) => { observed = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  for (const [method, matches] of operations) {
    const original = fs.promises[method];
    t.mock.method(fs.promises, method, async (...args) => {
      if (!blocked && matches(...args)) {
        blocked = true;
        observed();
        await gate;
      }
      return original(...args);
    });
  }
  return { started, resume };
}

test('旧异步正文写入恢复后不能覆盖 flushNow 落下的新正文', { timeout: 3000 }, async (t) => {
  const panel = store.createPanel({ chat: [message('异步开始时的内容')] });
  const gate = pauseFileIO(t, [['writeFile', (file) => bodyOf(file, panel.id)]]);
  const oldFlush = store.flushAsync();
  try {
    await gate.started;
    store.patchPanel(panel.id, { chat: [message('同步保存的新内容')] });
    store.flushNow();
  } finally {
    gate.resume();
    await oldFlush;
  }

  assert.equal(readJson(data('panels', panel.id + '.json')).chat[0].content, '同步保存的新内容');
});

test('旧异步备份准备结束后不能覆盖较新的主文件和备份', { timeout: 3000 }, async (t) => {
  const primary = data('workspace.json');
  const backup = data('workspace.json.bak');
  store.setDefaultFullAccess(false);
  store.flushNow();
  store.setDefaultFullAccess(true);
  const isBackup = (from, to) => String(from) === primary && String(to).startsWith(backup);
  const gate = pauseFileIO(t, [['rename', isBackup], ['copyFile', isBackup]]);
  const oldFlush = store.flushAsync();
  try {
    await gate.started;
    store.setDefaultFullAccess(false);
    store.flushNow();
  } finally {
    gate.resume();
    await oldFlush;
  }

  assert.equal(readJson(primary).defaultFullAccess, false);
  assert.equal(readJson(backup).defaultFullAccess, false);
});

test('旧异步正文不能在打开隐私后重新生成正式文件', { timeout: 3000 }, async (t) => {
  const panel = store.createPanel({ chat: [message('开启隐私前的内容')] });
  const gate = pauseFileIO(t, [['writeFile', (file) => bodyOf(file, panel.id)]]);
  const oldFlush = store.flushAsync();
  try {
    await gate.started;
    store.setPanelPrivacy(panel.id, true);
    store.patchPanel(panel.id, { chat: [message('开启隐私后的内容')] });
    store.flushNow();
  } finally {
    gate.resume();
    await oldFlush;
  }

  assert.equal(fs.existsSync(data('panels', panel.id + '.json')), false);
  assert.deepEqual(readJson(data('workspace.json')).panels[panel.id], { id: panel.id, privacy: true });
});

test('同步正文失败仍能从旧式内联恢复，私密字段不进入主文件', (t) => {
  const ordinary = store.createPanel({ chat: [message('上一版正文')] });
  store.flushNow();
  store.patchPanel(ordinary.id, { chat: [message('磁盘正文保存失败时的新内容')] });
  const privatePanel = store.createPanel({
    privacy: true,
    title: '私密标题',
    chat: [message('私密消息')],
  });
  store.patchPanel(privatePanel.id, {
    draft: '私密草稿',
    outbox: [{ id: 'private', text: '私密待发队列', at: 1 }],
    spec: { text: '私密规格' },
  });
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args) => {
    if (bodyOf(args[0], ordinary.id)) throw new Error('模拟同步正文写入失败');
    return write(...args);
  });

  store.flushNow();
  const disk = data('workspace.json');
  assert.equal(readJson(disk).panels[ordinary.id].chat[0].content, '磁盘正文保存失败时的新内容');
  assert.equal(readJson(data('panels', ordinary.id + '.json')).chat[0].content, '上一版正文');
  assert.doesNotMatch(fs.readFileSync(disk, 'utf8'), /私密/);
  assert.equal(fs.existsSync(data('panels', privatePanel.id + '.json')), false);

  const restarted = new store.constructor();
  try {
    restarted.load();
    assert.equal(restarted.panel(ordinary.id).chat[0].content, '磁盘正文保存失败时的新内容');
    assert.equal(restarted.panel(privatePanel.id), undefined);
  } finally {
    restarted.flushNow();
  }
});

test('异步正文失败时主文件提交最新内联正文', async (t) => {
  const panel = store.createPanel({ chat: [message('已有正文')] });
  store.flushNow();
  store.patchPanel(panel.id, { chat: [message('应落进内联的新正文')] });
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    if (bodyOf(args[0], panel.id)) throw new Error('模拟异步正文写入失败');
    return write(...args);
  });

  await store.flushAsync();
  assert.equal(readJson(data('workspace.json')).panels[panel.id].chat[0].content, '应落进内联的新正文');
  assert.equal(readJson(data('panels', panel.id + '.json')).chat[0].content, '已有正文');
});

test('最终改名失败时仍可读取上一份主文件', (t) => {
  const primary = data('workspace.json');
  store.setDefaultFullAccess(false);
  store.flushNow();
  const saved = fs.readFileSync(primary, 'utf8');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === primary) throw Object.assign(new Error('模拟主文件提交失败'), { code: 'EIO' });
    return rename(from, to);
  });

  let notifications = 0;
  const unsubscribe = store.onDidPersist(() => { notifications++; });
  store.setDefaultFullAccess(true);
  assert.equal(store.flushNow(), false);
  assert.equal(notifications, 0);
  assert.equal(fs.readFileSync(primary, 'utf8'), saved);
  unsubscribe();
});

test('开启隐私立即清理既有正文和两份快照，并撤回旧的持久化确认', (t) => {
  const panel = store.createPanel({ chat: [message('公开阶段的正文')] });
  assert.equal(store.flushNow(), true);
  store.patchPanel(panel.id, {
    draft: '开启隐私前的草稿',
    chat: [message('曾内联保存的正文', { id: 'inline-turn' })],
  });
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args) => {
    if (bodyOf(args[0], panel.id)) throw new Error('模拟同步正文写入失败');
    return write(...args);
  });
  assert.equal(store.flushNow(), true);
  assert.equal(store.flushNow(), true);
  assert.equal(store.hasPersistedMessage(panel.id, 'inline-turn'), true);
  const primary = data('workspace.json');
  const backup = data('workspace.json.bak');
  for (const file of [primary, backup]) {
    assert.match(fs.readFileSync(file, 'utf8'), /曾内联保存的正文/);
  }

  store.setPanelPrivacy(panel.id, true);
  assert.equal(fs.existsSync(data('panels', panel.id + '.json')), false);
  for (const file of [primary, backup]) {
    assert.deepEqual(readJson(file).panels[panel.id], { id: panel.id, privacy: true });
  }

  store.setPanelPrivacy(panel.id, false);
  assert.equal(store.hasPersistedMessage(panel.id, 'inline-turn'), false);
});

test('成功提交之后才通知持久化监听者，注销后不再收到通知', async () => {
  const panel = store.createPanel({ chat: [message('同步快照')] });
  const observed = [];
  const unsubscribe = store.onDidPersist(() => {
    observed.push([
      store.hasPersistedMessage(panel.id, 'user-1'),
      store.hasPersistedMessage(panel.id, 'user-2'),
    ]);
  });

  assert.equal(store.hasPersistedMessage(panel.id, 'user-1'), false);
  assert.equal(store.flushNow(), true);
  assert.deepEqual(observed, [[true, false]]);
  store.patchPanel(panel.id, { chat: [...panel.chat, message('异步快照', { id: 'user-2' })] });
  await store.flushAsync();
  assert.deepEqual(observed, [[true, false], [true, true]]);

  unsubscribe();
  assert.equal(store.flushNow(), true);
  assert.deepEqual(observed, [[true, false], [true, true]]);
});

test('广播长会话只遍历一次全文，再读取未读摘要需要的最近记录', t => {
  const history = Array.from({ length: 8000 }, (_, i) => message('记录 ' + i, {
    id: 'm' + i, createdAt: i, role: i % 2 ? 'assistant' : 'user',
  }));
  history[1].stats = { tokensOut: 60, ms: 2000 };
  history[3].stats = { tokensOut: 48, ms: 2000 };
  history[7994].images = ['最新缩略图'];
  history[7997].role = 'tool';
  history[7998].silent = true;
  const p = store.createPanel({});
  let reads = 0;
  p.chat = new Proxy(history, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const ws = store.publicState();
  const summary = ws.panels[p.id].summary;
  assert.equal(summary.count, 8000);
  assert.equal(summary.lastUserText, '记录 7996');
  assert.equal(summary.replyAt, 7999);
  assert.equal(summary.lastImage, '最新缩略图');
  assert.deepEqual(summary.assistantIds, history.filter(m => m.role === 'assistant').slice(-500).map(m => m.id));
  assert.deepEqual(ws.pace[p.id], { turns: 3999, steps: 1, tps: 24 });
  t.diagnostic('8,000 条对话生成一次工作区状态，访问了 ' + reads + ' 条记录');
  assert.ok(reads <= 9100);
});
