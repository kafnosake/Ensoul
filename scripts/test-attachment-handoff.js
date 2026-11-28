const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const { DraftMedia } = require('../dist/main/draft-media');
const { makeTabGroup } = require('../dist/main/workspace');

const gate = {};
const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/panel/chat/attach-gate.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
new Function('exports', outputText)(gate);

const warning = '无法确认交接';
const result = { shots: ['data:image/png;base64,AA=='], error: '同批另一张图未读出' };
function fixture(t) {
  const id = t.name;
  const owner = { hostKey: 'main', webContentsId: 17 };
  const state = { panels: { [id]: { id, createdAt: 1 } }, layout: makeTabGroup('area', [id]), floating: [] };
  const media = new DraftMedia(() => state);
  const read = 'batch-1';
  const finish = ({ shots, error }) => media.finishRead(id, read, shots, error, owner.webContentsId);
  const view = () => media.getReads(id, owner);
  const notices = [];
  const off = gate.watchReads(id, (_pending, ready) => notices.push(...ready));
  t.after(() => { off(); gate.dropReads(id); });
  const batch = gate.startReads(id, 1);
  assert.ok(media.startRead(id, read, 1, owner, () => () => {}));
  const move = () => {
    state.layout = makeTabGroup('main-area', []);
    state.floating = [{ id: 'second', root: makeTabGroup('moved-area', [id]) }];
    media.reconcile();
    return { hostKey: 'second', webContentsId: 18 };
  };
  return { id, read, media, owner, batch, notices, finish, view, move };
}

test('图片在交接前短暂断线，恢复后只进草稿一次并保留同批错误', async t => {
  const f = fixture(t);
  let calls = 0;
  await gate.handoffRead(f.batch, result, async value => {
    if (++calls === 1) throw new Error('断在写入前');
    return f.finish(value);
  }, warning);
  assert.deepEqual(f.view(), { pending: 0, ready: [{ id: f.read, ...result }] });
  assert.equal(calls, 2);
  assert.equal(gate.readsNow(f.id), 0);
  assert.deepEqual(f.notices, []);
});

test('图片已落入新窗口草稿但原窗未收到回执，补交不能重复或覆盖', async t => {
  const f = fixture(t);
  let calls = 0;
  const nextWindow = f.move();
  const token = f.media.claim(f.id, 'shots', nextWindow).token;
  await gate.handoffRead(f.batch, result, async value => {
    const accepted = f.finish(value);
    if (++calls === 1) {
      assert.ok(accepted);
      assert.ok(f.media.set(f.id, 'shots', token, value.shots, nextWindow, [f.read]));
      throw new Error('回执丢失');
    }
    return accepted;
  }, warning);
  assert.equal(calls, 2);
  assert.equal(f.view(), null);
  assert.deepEqual(f.media.getReads(f.id, nextWindow), { pending: 0, ready: [] });
  assert.deepEqual(f.media.claim(f.id, 'shots', nextWindow).value, result.shots);
  assert.deepEqual(f.notices, []);
});

test('图片数据持续传不过去，轻量错误回执立即释放主进程读取状态', async t => {
  const f = fixture(t);
  let attempts = 0;
  await gate.handoffRead(f.batch, result, async value => {
    attempts++;
    if (value.shots.length) throw new Error('图片数据无法传输');
    return f.finish(value);
  }, warning);
  assert.equal(attempts, 3);
  assert.deepEqual(f.view(), { pending: 0, ready: [{ id: f.read, shots: [], error: warning }] });
  assert.deepEqual(f.notices, []);
});

test('通道持续断开时释放本地计数并显示提示，不把未确认的图片再加一次', async t => {
  const f = fixture(t);
  let calls = 0;
  await gate.handoffRead(f.batch, result, async () => { calls++; throw new Error('断线'); }, warning);
  assert.equal(gate.readsNow(f.id), 0);
  assert.ok(calls > 1 && calls <= 3);
  assert.deepEqual(f.notices, [{ shots: [], error: warning }]);
  // 模拟主进程原有的超时收尾。
  f.finish({ shots: [], error: warning });
});

test('主进程明确拒绝的批次只提交一次', async t => {
  const f = fixture(t);
  let calls = 0;
  await gate.handoffRead(f.batch, result, async () => { calls++; return false; }, warning);
  assert.equal(calls, 1);
  assert.equal(gate.readsNow(f.id), 0);
  assert.deepEqual(f.notices, [{ shots: [], error: warning }]);
  f.finish({ shots: [], error: warning });
});

const draftHookPath = path.resolve(__dirname, '../src/renderer/panel/chat/useDraftMedia.ts');
const draftHookSource = ts.transpileModule(fs.readFileSync(draftHookPath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const nextTurn = () => new Promise(setImmediate);

function takeReadWithLostReply(f, acceptedFirst) {
  const exports = {};
  const attempts = [];
  let mount;
  const react = {
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useState: initial => [initial(), () => {}],
    useLayoutEffect: fn => { mount = fn; },
  };
  const api = { mode: 'main', chat: {
    claimDraftMedia: async (id, field) => f.media.claim(id, field, f.owner),
    setDraftMedia: async (id, field, token, value, reads) => {
      const first = attempts.length === 0;
      attempts.push({ value: [...value], reads: [...reads] });
      if (first && !acceptedFirst) throw new Error('请求未到达');
      const ok = f.media.set(id, field, token, value, f.owner, reads);
      if (first) throw new Error('回执丢失');
      return ok;
    },
  } };
  const modules = { react, '../../core/api': { api } };
  new Function('exports', 'require', draftHookSource)(exports, id => modules[id]);
  const hook = exports.useDraftMedia(f.id, 'shots', () => [], 'main');
  const unmount = mount();
  return { hook, attempts, unmount };
}

for (const acceptedFirst of [false, true]) {
  test('空结果附件批次' + (acceptedFirst ? '回执丢失' : '写入未到达') + '后，重试确认读取记录并保留原图片', async t => {
    const f = fixture(t);
    const original = result.shots;
    const token = f.media.claim(f.id, 'shots', f.owner).token;
    assert.equal(f.media.set(f.id, 'shots', token, original, f.owner), true);
    assert.equal(f.finish({ shots: [], error: '图片读取失败' }), true);

    const { hook, attempts, unmount } = takeReadWithLostReply(f, acceptedFirst);
    t.after(unmount);
    await nextTurn();
    assert.equal(hook.isReady(), true);
    assert.equal(hook.takeReads(f.view().ready).length, 1);
    await nextTurn();
    assert.equal(hook.isReady(), false);
    assert.equal(f.view().ready.length, acceptedFirst ? 0 : 1);

    hook.retry();
    await nextTurn();
    assert.equal(hook.isReady(), true);
    assert.deepEqual(f.view(), { pending: 0, ready: [] }, '图片内容相同不能代替确认读取批次');
    assert.deepEqual(attempts, [
      { value: original, reads: [f.read] },
      { value: original, reads: [f.read] },
    ]);
    assert.deepEqual(f.media.claim(f.id, 'shots', f.owner).value, original);
  });
}
