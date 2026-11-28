'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mode = process.argv[2];
const fixtureRoot = process.env.ENSOUL_CLOSE_CRASH_FIXTURE;
const data = (...parts) => path.join(fixtureRoot, 'userData', ...parts);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const content = '长正文，跨越归档索引所读的片段。'.repeat(12_000);
const final = '防抖提交前收到的末条消息和草稿';
const message = (id, text) => ({ id, role: 'user', content: text, createdAt: 1 });

function fixtureStore() {
  const ts = require('typescript');
  const electron = require.resolve('electron');
  require.cache[electron] = {
    id: electron, filename: electron, loaded: true,
    exports: { app: { getPath: () => data(), getAppPath: () => path.join(fixtureRoot, 'checkout') } },
  };
  require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, file);
  require('../src/main/fsapi.ts').setWorkspaceRoot(process.env.ENSOUL_WORKSPACE);
  const { store } = require('../src/main/store.ts');
  const { findPanel } = require('../src/main/workspace.ts');
  store.load();
  return { store, findPanel };
}

function runChild() {
  const { store, findPanel } = fixtureStore();
  const workspace = data('workspace.json');
  const spec = read(data('fixture-mode.json'));
  const history = spec.endsWith('history');
  const inline = spec.startsWith('inline-');
  const locked = spec.startsWith('locked-');
  const archived = history ? 'closed' : 'components';

  if (mode === 'setup-inline' || mode === 'close') {
    const count = spec === 'batch' ? 3 : 1;
    const panels = inline && mode === 'close'
      ? read(data('fixture-ids.json')).map(id => store.panel(id))
      : Array.from({ length: count }, (_, index) => {
        const panel = store.createPanel({
          kind: 'chat', title: '崩溃回归 ' + index,
          chat: [message('long-' + index, content)],
        });
        if (spec.endsWith('component')) assert.ok(store.declareComponent(panel.id, '回存的组件'));
        return panel;
      });
    const ids = panels.map(panel => panel.id);
    if (!inline || mode === 'setup-inline') assert.equal(store.flushNow(), true);
    if (mode === 'setup-inline') {
      const oldWorkspace = read(workspace);
      for (const id of ids) {
        const body = data('panels', id + '.json');
        oldWorkspace.panels[id] = read(body);
        fs.unlinkSync(body);
      }
      fs.writeFileSync(workspace, JSON.stringify(oldWorkspace));
      fs.writeFileSync(data('fixture-ids.json'), JSON.stringify(ids));
      return;
    }
    const before = fs.readFileSync(workspace);
    assert.equal(Array.isArray(read(workspace).panels[ids[0]].chat), inline);
    for (const id of ids) {
      const savedPanel = inline ? read(workspace).panels[id] : read(data('panels', id + '.json'));
      assert.equal(savedPanel.chat[0].content.length, content.length);
    }
    for (const panel of panels) {
      panel.chat.push(message('last', final));
      store.patchPanel(panel.id, { draft: final });
    }
    if (locked) {
      const held = data('panels', ids[0] + '.json');
      const beforeBody = fs.readFileSync(held);
      const unlink = fs.unlinkSync;
      fs.unlinkSync = file => {
        if (file === held) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
        return unlink(file);
      };
      try { assert.equal(store.closePanel(ids[0]), false); }
      finally { fs.unlinkSync = unlink; }
      assert.ok(fs.readFileSync(held).equals(beforeBody));
      assert.ok(findPanel(store.state, ids[0]));
      assert.equal(store.panel(ids[0]).chat.at(-1).content, final);
      assert.equal(store.closedPanels().length, 0);
      fs.writeFileSync(data('fixture-ids.json'), JSON.stringify(ids));
      return;
    }
    if (spec === 'batch') assert.equal(store.stowPanels(ids).length, ids.length);
    else assert.equal(store.closePanel(ids[0]), true);
    assert.ok(fs.readFileSync(workspace).equals(before), '关闭和批量收纳应继续合并布局写入');
    for (const id of ids) {
      assert.equal(store.panel(id), undefined);
      assert.equal(read(data(archived, id + '.json')).chat.at(-1).content, final);
    }
    fs.writeFileSync(data('fixture-ids.json'), JSON.stringify(ids));
    return;
  }

  const ids = read(data('fixture-ids.json'));
  const reopen = id => history ? store.reopenPanel(id) : Boolean(store.openComponent(id));
  if (mode === 'locked-live') {
    const id = ids[0];
    assert.ok(findPanel(store.state, id));
    assert.equal(store.panel(id).chat.length, 1);
    assert.equal(store.panel(id).chat[0].content.length, content.length);
    assert.ok(!store.closedPanels().some(entry => entry.id === id));
    assert.equal(store.reopenPanel(id), false);
    return;
  }
  if (mode === 'closed' || mode === 'restore-aborted') {
    for (const id of ids) {
      assert.equal(Boolean(store.panel(id)), false, '旧工作区的骨架不能变成空面板');
      assert.equal(findPanel(store.state, id), null);
      const list = history ? store.closedPanels() : store.componentRefs();
      assert.ok(list.some(entry => entry.id === id), '归档应留有可见的恢复入口');
    }
    if (mode === 'closed') {
      assert.equal(store.flushNow(), true);
      for (const id of ids) assert.equal(read(workspace).panels[id], undefined);
      return;
    }
  }
  if (mode === 'restore-aborted' || mode === 'restore' || mode === 'restore-inline') {
    for (const id of ids) {
      assert.equal(reopen(id), true);
      assert.equal(store.panel(id).chat[0].content.length, content.length);
      assert.equal(store.panel(id).chat.at(-1).content, final);
      assert.equal(store.panel(id).draft, final);
      assert.ok(findPanel(store.state, id));
    }
    if (mode === 'restore-inline') {
      const directory = data('panels');
      const write = fs.writeFileSync;
      fs.writeFileSync = (file, ...args) => {
        if (typeof file === 'string' && path.dirname(file) === directory) {
          throw Object.assign(new Error('force a real inline commit'), { code: 'EIO' });
        }
        return write(file, ...args);
      };
      try { assert.equal(store.flushNow(), true); }
      finally { fs.writeFileSync = write; }
      for (const id of ids) assert.ok(Array.isArray(read(workspace).panels[id].chat));
    } else if (mode === 'restore') {
      assert.equal(store.flushNow(), true);
    } else for (const id of ids) assert.ok(fs.existsSync(data(archived, id + '.json')));
    return;
  }

  assert.equal(mode, 'reloaded');
  for (const id of ids) {
    assert.equal(store.panel(id).chat[0].content.length, content.length);
    assert.equal(store.panel(id).chat.at(-1).content, final);
    assert.equal(store.panel(id).draft, final);
    assert.ok(findPanel(store.state, id));
    assert.equal(fs.existsSync(data(archived, id + '.json')), !history);
  }
}

function runScenario(spec, steps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-close-crash-'));
  const userData = path.join(root, 'userData');
  const env = { ...process.env, ENSOUL_CLOSE_CRASH_FIXTURE: root };
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'ENSOUL_WORKSPACE', 'ENSOUL_SOURCE_ROOT']) {
    env[key] = path.join(root, key.toLowerCase());
    fs.mkdirSync(env[key]);
  }
  fs.mkdirSync(userData);
  fs.writeFileSync(path.join(userData, 'fixture-mode.json'), JSON.stringify(spec));
  try {
    for (const step of steps) {
      const child = spawnSync(process.execPath, [__filename, step], {
        cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 12000,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, step + '\n' + child.stdout + child.stderr);
    }
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^ensoul-close-crash-/);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (fixtureRoot) {
  try {
    runChild();
    // 模拟突然退出，有意跳过 250ms 的防抖保存与正常退出时的 flushNow。
    process.exit(0);
  } catch (error) {
    console.error(error.stack);
    process.exit(1);
  }
} else {
  test('普通对话关页后立即退出，重启时仍能从最近关闭打开最后一条消息', () => {
    runScenario('history', ['close', 'closed', 'restore-aborted', 'restore', 'reloaded']);
  });
  test('组件回存成功后立即退出，重启时收纳入口打开完整组件', () => {
    runScenario('component', ['close', 'closed', 'restore', 'reloaded']);
  });
  test('批量收纳成功后立即退出，同一批的每个归档都可恢复', () => {
    runScenario('batch', ['close', 'closed', 'restore', 'reloaded']);
  });
  test('旧内联长对话关页后立即退出，重开仍有归档和最新内容', () => {
    runScenario('inline-history', ['setup-inline', 'close', 'closed', 'restore', 'reloaded']);
  });
  test('旧内联组件回存后能打开，打开后新内联真源优先于保留的组件归档', () => {
    runScenario('inline-component', ['setup-inline', 'close', 'closed', 'restore-inline', 'reloaded']);
  });
  test('活动正文被占用时取消关闭，残留归档不会覆盖可用的活正文', () => {
    runScenario('locked-history', ['close', 'locked-live']);
  });
}
