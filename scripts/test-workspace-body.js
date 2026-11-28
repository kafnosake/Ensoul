const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const ts = require('typescript');

require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const message = id => ({ id, role: 'user', content: id });
const panel = (title, count) => ({ id: 'p', kind: 'chat', title, summary: { count } });
const snapshot = (workspace, p) => ({ workspace, panels: p ? { p } : {}, floating: [] });

function windowCache(t) {
  const initial = deferred();
  const requests = [];
  const edits = [];
  let push, append;
  const apiPath = require.resolve('../src/renderer/core/api.ts');
  const storePath = require.resolve('../src/renderer/core/useWorkspace.ts');
  global.window = { ensoul: {
    workspace: { get: () => initial.promise, onState: cb => { push = cb; } },
    panel: { body: () => { const next = deferred(); requests.push(next); return next.promise; } },
    chat: {
      edit() { const next = deferred(); edits.push(next); return next.promise; },
      onMessage: cb => { append = m => cb({ panelId: 'p', message: m }); },
    },
  } };
  t.after(() => { delete require.cache[apiPath]; delete require.cache[storePath]; delete global.window; });
  const store = require(storePath);
  store.workspaceNow();
  return { store, initial, requests, edits, push, append, current: () => store.workspaceNow()?.panels.p };
}

test('窗口收到新状态后，迟到的首屏快照不能把界面切回旧工作区', async t => {
  const w = windowCache(t);
  w.push(snapshot('B', panel('新标题', 0)));
  w.initial.resolve(snapshot('A', panel('旧标题', 0)));
  await w.initial.promise;
  assert.equal(w.store.workspaceNow().workspace, 'B');
});

test('等正文时改标题、又收到消息，回执只补正文并按消息 ID 去重', async t => {
  const w = windowCache(t);
  w.push(snapshot('A', panel('原名', 1)));
  const read = w.store.hydratePanel('p');
  w.append(message('m2'));
  w.append(message('m3'));
  w.push(snapshot('A', panel('刚刚改的标题', 3)));
  w.requests[0].resolve({ id: 'p', title: '原名', chat: [message('m1'), message('m2')] });
  await read;
  assert.equal(w.current().title, '刚刚改的标题');
  assert.deepEqual(w.current().chat.map(m => m.id), ['m1', 'm2', 'm3']);
  assert.equal(w.current().summary.count, 3);
});

test('历史消息改写后保留旧视口，按需重读正文，重复摘要不会重复读取', async t => {
  const w = windowCache(t);
  const current = version => ({ ...panel('历史', 2), createdAt: 10, chatEditRevision: version });
  w.push(snapshot('A', current(0)));
  const old = w.store.hydratePanel('p');
  w.requests[0].resolve({ id: 'p', chat: [message('一'), message('二')] });
  await old;
  const before = w.current().chat;
  w.push(snapshot('A', current(1)));
  assert.equal(w.current().chat, before, '正文在重读期间保持挂载');
  assert.equal(w.requests.length, 1, '摘要广播不会主动读取后台正文');
  const next = w.store.hydratePanel('p');
  assert.equal(w.requests.length, 2, '相同条数的已编辑历史也需要更新');
  w.push(snapshot('A', current(1)));
  const again = w.store.hydratePanel('p');
  assert.equal(w.requests.length, 2);
  const revised = { ...message('一'), content: '新的第一句' };
  w.requests[1].resolve({ id: 'p', chat: [revised, message('二')] });
  await Promise.all([next, again]);
  assert.equal(w.current().chat[0].content, '新的第一句');
  assert.equal(w.store.needsPanelBody(w.current()), false);
});

test('旧版本正文晚到不会盖掉新版本；再次编辑仍可重读，未打开的会话保持懒加载', async t => {
  const w = windowCache(t);
  const frame = revision => snapshot('A', { ...panel('等待正文', 1), chatEditRevision: revision });
  w.push(frame(0));
  w.push(frame(1));
  assert.equal(w.requests.length, 0);
  const old = w.store.hydratePanel('p');
  w.push(frame(2));
  const next = w.store.hydratePanel('p');
  assert.equal(w.requests.length, 2);
  w.requests[1].resolve({ id: 'p', chat: [message('新正文')] });
  await next;
  w.requests[0].resolve({ id: 'p', chat: [message('过时的正文')] });
  await old;
  assert.equal(w.current().chat[0].content, '新正文');
  w.push(frame(3));
  assert.equal(w.store.needsPanelBody(w.current()), true);
  assert.equal(w.requests.length, 2);
});

test('保存较早消息后，尚未收到新版摘要的窗口也会显示真正保存的正文', async t => {
  const w = windowCache(t);
  w.push(snapshot('A', panel('老会话', 2)));
  const first = w.store.hydratePanel('p');
  const original = [message('一'), message('二')];
  w.requests[0].resolve({ id: 'p', chat: original });
  await first;
  const save = w.store.editPanelMessage('p', '一', '修改');
  w.edits[0].resolve({ ok: true });
  await w.edits[0].promise;
  assert.equal(w.requests.length, 2);
  w.requests[1].resolve({ id: 'p', chat: [{ ...original[0], content: '修改' }, original[1]] });
  assert.equal((await save).ok, true);
  assert.equal(w.current().chat[0].content, '修改');

  const same = w.store.editPanelMessage('p', '一', ' 修改 ');
  w.edits[1].resolve({ ok: true });
  await same;
  const failed = w.store.editPanelMessage('p', '一', '失败');
  w.edits[2].resolve({ ok: false, error: '保存失败' });
  assert.equal((await failed).error, '保存失败');
  assert.equal(w.requests.length, 2);
});

test('保存回执复用正在更新的正文，切换工作区后不读取同名面板', async t => {
  const w = windowCache(t);
  const frame = version => snapshot('A', { ...panel('历史', 1), chatEditRevision: version });
  w.push(frame(0));
  const initial = w.store.hydratePanel('p');
  w.requests[0].resolve({ id: 'p', chat: [message('一')] });
  await initial;
  const save = w.store.editPanelMessage('p', '一', '改字');
  w.push(frame(1));
  const read = w.store.hydratePanel('p');
  w.edits[0].resolve({ ok: true });
  await w.edits[0].promise;
  assert.equal(w.requests.length, 2, '新版回执和摘要共用一次读取');
  w.requests[1].resolve({ id: 'p', chat: [{ ...message('一'), content: '改字' }] });
  await Promise.all([save, read]);
  const late = w.store.editPanelMessage('p', '一', '属于项目 A');
  w.push(snapshot('B', { ...panel('其他会话', 1), chat: [message('一')] }));
  w.edits[1].resolve({ ok: true });
  await late;
  assert.equal(w.requests.length, 2);
  assert.equal(w.current().chat[0].content, '一');
});

test('归档时仍在途的正文不能把面板重新加回窗口', async t => {
  const w = windowCache(t);
  w.push(snapshot('A', panel('待归档', 1)));
  const read = w.store.hydratePanel('p');
  w.push(snapshot('A'));
  w.requests[0].resolve({ id: 'p', chat: [message('旧内容')] });
  await read;
  assert.equal(w.current(), undefined);
});

test('切换项目后即便面板 ID 相同也分别读正文，旧回执不能改新项目', async t => {
  const w = windowCache(t);
  w.push(snapshot('A', panel('项目 A', 1)));
  const a = w.store.hydratePanel('p');
  w.push(snapshot('B', panel('项目 B', 1)));
  const b = w.store.hydratePanel('p');
  assert.equal(w.requests.length, 2);
  w.requests[0].resolve({ id: 'p', chat: [message('A')] });
  await a;
  const same = w.store.hydratePanel('p');
  assert.equal(w.requests.length, 2);
  w.requests[1].resolve({ id: 'p', chat: [message('B')] });
  await Promise.all([b, same]);
  assert.deepEqual(w.current().chat.map(m => m.id), ['B']);
  w.push(snapshot('C', panel('项目 C', 1)));
  assert.equal(w.current().chat, undefined);
});

test('后台清空会话时马上丢弃旧正文，下次打开只看到新记录', async t => {
  const w = windowCache(t);
  w.push(snapshot('A', panel('后台', 2)));
  const read = w.store.hydratePanel('p');
  w.requests[0].resolve({ id: 'p', chat: [message('one'), message('two')] });
  await read;
  w.push(snapshot('A', panel('后台', 0)));
  assert.equal(w.current().chat?.length ?? 0, 0);
  w.push(snapshot('A', panel('后台', 1)));
  const next = w.store.hydratePanel('p');
  assert.equal(w.requests.length, 2);
  w.requests[1].resolve({ id: 'p', chat: [message('three')] });
  await next;
  assert.equal(w.current().chat[0].id, 'three');
});
