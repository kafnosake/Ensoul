const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function sourceLoader(overrides = {}) {
  const loaded = new Map();
  return function load(file) {
    if (loaded.has(file)) return loaded.get(file);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: file,
    });
    const module = { exports: {} };
    new Function('module', 'exports', 'require', outputText)(module, module.exports, name => {
      if (Object.hasOwn(overrides, name)) return overrides[name];
      assert.ok(name.startsWith('.'), `unexpected dependency ${name}`);
      return load(path.resolve(path.dirname(file), name + '.ts'));
    });
    loaded.set(file, module.exports);
    return module.exports;
  };
}

const root = path.resolve(__dirname, '..');
const { DraftMedia } = sourceLoader()(path.join(root, 'src/main/draft-media.ts'));
const nextTurn = () => new Promise(setImmediate);
const panelId = 'draft-panel';
const owner = { hostKey: 'main', webContentsId: 1 };
const oldShot = 'data:image/png;base64,b2xk';
const newShot = 'data:image/png;base64,bmV3';
const remoteShot = 'data:image/png;base64,cmVtb3Rl';

function fixture() {
  let workspace;
  let mountEffect;
  let failNext;
  let holdNext;
  let holdWrite;
  const listeners = new Set();
  const writes = [];
  const media = new DraftMedia(() => workspace);
  const api = {
    mode: 'main',
    workspace: { onState: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } },
    chat: {
      claimDraftMedia: async (id, field) => {
        const reply = media.claim(id, field, owner);
        if (holdNext) {
          const release = holdNext;
          holdNext = undefined;
          await release;
        }
        return structuredClone(reply);
      },
      setDraftMedia: async (id, field, token, value, reads) => {
        writes.push(structuredClone(value));
        const failure = failNext;
        failNext = undefined;
        if (failure === 'before') throw new Error('request did not arrive');
        const accepted = media.set(id, field, token, structuredClone(value), owner, reads);
        if (failure === 'after') throw new Error('reply did not arrive');
        if (holdWrite) {
          const release = holdWrite;
          holdWrite = undefined;
          await release;
        }
        return accepted;
      },
    },
  };
  const react = {
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useState: initialize => [initialize(), () => {}],
    useLayoutEffect: fn => { mountEffect = fn; },
  };
  const load = sourceLoader({ react, '../../core/api': { api } });
  const { useDraftMedia } = load(path.join(root, 'src/renderer/panel/chat/useDraftMedia.ts'));
  const changeWorkspace = (name = 'workspace-a', createdAt = 1) => {
    workspace = {
      workspace: name,
      panels: createdAt === null ? {} : { [panelId]: { id: panelId, createdAt } },
      layout: { type: 'tabs', id: 'tab', panels: [panelId], active: panelId },
      floating: [],
    };
    media.reconcile();
    for (const listener of listeners) listener(workspace);
  };
  changeWorkspace();
  return {
    writes,
    changeWorkspace,
    failNext: when => { failNext = when; },
    holdNextClaim: () => {
      let release;
      holdNext = new Promise(resolve => { release = resolve; });
      return release;
    },
    holdNextWriteReceipt: () => {
      let release;
      holdWrite = new Promise(resolve => { release = resolve; });
      return release;
    },
    store(value, field = 'shots') {
      const { token } = media.claim(panelId, field, owner);
      assert.equal(media.set(panelId, field, token, value, owner), true);
    },
    mount(field = 'shots', local = []) {
      const hook = useDraftMedia(panelId, field, () => local, owner.hostKey, {
        workspace: workspace.workspace, createdAt: workspace.panels[panelId].createdAt,
      });
      return { hook, unmount: mountEffect() };
    },
  };
}

test('回切标签在最新共享草稿上重放未确认的新图', async () => {
  const f = fixture();
  f.store([oldShot]);
  const before = f.mount();
  await nextTurn();
  f.failNext('before');
  before.hook.setValue(shots => [...shots, newShot]);
  await nextTurn();
  assert.equal(before.hook.isReady(), false);
  before.unmount();

  f.store([oldShot, remoteShot]);
  const after = f.mount();
  await nextTurn();
  assert.equal(after.hook.isReady(), true);
  assert.deepEqual(after.hook.getValue(), [oldShot, remoteShot, newShot]);
  assert.deepEqual(f.writes, [[oldShot, newShot], [oldShot, remoteShot, newShot]]);
  after.unmount();

  f.store([remoteShot]);
  const newest = f.mount();
  await nextTurn();
  assert.deepEqual(newest.hook.getValue(), [remoteShot]);
  newest.unmount();
});

test('回执丢失但已经共享的引用回切时只保留一份', async () => {
  const f = fixture();
  const quote = { id: 'quote-1', type: 'text', content: '引用' };
  const before = f.mount('quotes');
  await nextTurn();
  f.failNext('after');
  before.hook.setValue(quotes => [...quotes, quote]);
  await nextTurn();
  assert.equal(before.hook.isReady(), false);
  before.unmount();

  const after = f.mount('quotes', [quote]);
  await nextTurn();
  assert.equal(after.hook.isReady(), true);
  assert.deepEqual(after.hook.getValue(), [quote]);
  assert.deepEqual(f.writes, [[quote]]);
  after.unmount();
});

test('切走后收到成功回执便放下旧编辑，回切使用更新的远端值', async () => {
  const f = fixture();
  const before = f.mount();
  await nextTurn();
  const release = f.holdNextWriteReceipt();
  before.hook.setValue(shots => [...shots, newShot]);
  before.unmount();
  release();
  await nextTurn();

  f.store([remoteShot]);
  const after = f.mount();
  await nextTurn();
  assert.deepEqual(after.hook.getValue(), [remoteShot]);
  assert.deepEqual(f.writes, [[newShot]]);
  after.unmount();
});

test('留在当前输入框可直接重试未确认的新图', async () => {
  const f = fixture();
  const { hook, unmount } = f.mount();
  await nextTurn();
  f.failNext('before');
  hook.setValue(shots => [...shots, newShot]);
  await nextTurn();
  assert.equal(hook.isReady(), false);
  hook.retry();
  await nextTurn();
  assert.equal(hook.isReady(), true);
  assert.deepEqual(hook.getValue(), [newShot]);
  assert.deepEqual(f.writes, [[newShot], [newShot]]);
  unmount();
});

test('接管回执还在路上时切走，回切只补写一次新图', async () => {
  const f = fixture();
  f.store([oldShot]);
  const release = f.holdNextClaim();
  const before = f.mount();
  before.hook.setValue(shots => [...shots, newShot]);
  before.unmount();

  const after = f.mount('shots', [newShot]);
  await nextTurn();
  release();
  await nextTurn();
  assert.deepEqual(after.hook.getValue(), [oldShot, newShot]);
  assert.deepEqual(f.writes, [[oldShot, newShot]]);
  after.unmount();
});

test('多个挂载竞争时只有最新挂载重放同一份未确认编辑', async () => {
  const f = fixture();
  f.store([oldShot]);
  const first = f.mount();
  await nextTurn();
  f.failNext('before');
  first.hook.setValue(shots => [...shots, newShot]);
  await nextTurn();
  first.unmount();

  const release = f.holdNextClaim();
  const older = f.mount();
  const newest = f.mount();
  await nextTurn();
  release();
  await nextTurn();
  assert.equal(newest.hook.isReady(), true);
  assert.deepEqual(newest.hook.getValue(), [oldShot, newShot]);
  assert.deepEqual(f.writes, [[oldShot, newShot], [oldShot, newShot]]);
  older.unmount();
  newest.unmount();
});

test('其他工作区的同一个面板 ID 不会接到未确认的图片', async () => {
  const f = fixture();
  const before = f.mount();
  await nextTurn();
  f.failNext('before');
  before.hook.setValue(shots => [...shots, newShot]);
  await nextTurn();
  before.unmount();
  f.changeWorkspace('workspace-b');
  f.store([remoteShot]);
  const after = f.mount();
  await nextTurn();
  assert.deepEqual(after.hook.getValue(), [remoteShot]);
  after.unmount();
});

test('原面板关闭后同 ID 的新实例不会接到未确认的图片', async () => {
  const f = fixture();
  const before = f.mount();
  await nextTurn();
  f.failNext('before');
  before.hook.setValue(shots => [...shots, newShot]);
  await nextTurn();
  before.unmount();
  f.changeWorkspace('workspace-a', null);
  f.changeWorkspace('workspace-a', 2);
  const after = f.mount();
  await nextTurn();
  assert.deepEqual(after.hook.getValue(), []);
  after.unmount();
});
