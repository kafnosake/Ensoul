const test = require('node:test');
const assert = require('node:assert/strict');

const refsLabel = '（本轮可用工具与技能清单）';
const ctxLabel = '（面板与插件上下文）';
const deltaLabel = '（面板与插件上下文 · 变更）';
const initial = '段一\n\n段二\n\n段三';
const updated = '段一\n\n改过的段二\n\n段三';
const msg = (id, content, extra = {}) => ({ id, role: 'user', content, createdAt: 1, ...extra });

function fixture() {
  const { TurnContext } = require('../dist/main/turn-context');
  let count = 0;
  let saves = 0;
  const context = new TurnContext({ newId: () => 'generated-' + ++count, save: () => saves++, now: () => 42 });
  return { context, saves: () => saves };
}

test('开场 refs 后 ctx 都插在同一个用户消息之前，模型历史正文保持原样', async () => {
  const { context, saves } = fixture();
  const previous = msg('previous', '字面原文\n\n第二行');
  const user = msg('current', '本轮用户');
  const panel = { chat: [previous, user] };
  assert.equal(context.sync(panel, user, 'refs', '清单字节\n\n保留空行', refsLabel), true);
  assert.equal(context.sync(panel, user, 'ctx', initial, ctxLabel), true);
  assert.deepEqual(panel.chat, [
    previous,
    { id: 'generated-1', role: 'user', content: refsLabel, sent: '清单字节\n\n保留空行', createdAt: 42, silent: true, refs: true },
    { id: 'generated-2', role: 'user', content: ctxLabel, sent: initial, createdAt: 42, silent: true, ctx: true },
    user,
  ]);
  assert.equal(panel.chat[0], previous);
  assert.equal(panel.chat[3], user);
  const { buildHistoryMessages } = require('../dist/main/turn-history');
  assert.deepEqual(await buildHistoryMessages(panel.chat, { from: 0, end: 3, watermark: 0 }, async () => null), [
    { role: 'user', content: previous.content },
    { role: 'user', content: '清单字节\n\n保留空行' },
    { role: 'user', content: initial },
  ]);
  assert.equal(saves(), 2);
});

test('重复引用不写，恢复到旧清单仍按最新一条去重', () => {
  const { context, saves } = fixture();
  const user = msg('current', '请求');
  const panel = { chat: [user] };
  assert.equal(context.sync(panel, user, 'refs', 'A', refsLabel), true);
  assert.equal(context.sync(panel, user, 'refs', 'A', refsLabel), false);
  assert.equal(context.sync(panel, user, 'refs', 'B', refsLabel, 'append'), true);
  assert.equal(context.sync(panel, user, 'refs', 'B', refsLabel, 'append'), false);
  assert.equal(context.sync(panel, user, 'refs', 'A', refsLabel, 'append'), true);
  assert.deepEqual(panel.chat.map((item) => item.sent), ['A', undefined, 'B', 'A']);
  assert.equal(saves(), 3);
});

test('旧会话最新全量可作重启基线，最新增量缺内存链时发全量', () => {
  const full = msg('older', ctxLabel, { ctx: true, silent: true, sent: initial });
  const user = msg('current', '请求');
  const panel = { chat: [full, user] };
  const { context } = fixture();
  assert.equal(context.sync(panel, user, 'ctx', updated, ctxLabel), true);
  const delta = panel.chat[1];
  assert.equal(delta.content, deltaLabel);
  assert.equal(delta.sent, deltaLabel + '\n【这些段落有更新，以这里为准】\n改过的段二\n【这些段落已经失效，别再用】\n段二');
  assert.equal(context.sync(panel, user, 'ctx', updated, ctxLabel), false);

  const next = msg('after-restart', '重启后下一轮');
  const restarted = { chat: [...panel.chat.map((item) => ({ ...item })), next] };
  assert.equal(fixture().context.sync(restarted, next, 'ctx', updated, ctxLabel), true);
  assert.equal(restarted.chat.at(-2).content, ctxLabel);
  assert.equal(restarted.chat.at(-2).sent, updated);
});

test('历史在旧基线后被截短或清空时，不误判新正文已经提交', () => {
  const { context } = fixture();
  const before = msg('before', ctxLabel, { ctx: true, sent: initial, silent: true });
  const user = msg('current', '请求');
  const panel = { chat: [before, user] };
  context.sync(panel, user, 'ctx', updated, ctxLabel);
  panel.chat.splice(1, 1); // 删除刚提交的增量，保留此前真实全量。
  assert.equal(context.sync(panel, user, 'ctx', updated, ctxLabel), true);
  assert.equal(panel.chat.at(-2).content, deltaLabel);
  panel.chat.length = 0;
  panel.chat.push(user);
  assert.equal(context.sync(panel, user, 'ctx', updated, ctxLabel), true);
  assert.equal(panel.chat.at(-2).sent, updated);
});

test('摘要隐藏增量的全量锚点后，重新发送全量与已被摘要吸收的引用', () => {
  const { context } = fixture();
  const user = msg('current', '请求');
  const panel = { chat: [user] };
  context.sync(panel, user, 'refs', '工具清单', refsLabel);
  context.sync(panel, user, 'ctx', initial, ctxLabel);
  context.sync(panel, user, 'ctx', updated, ctxLabel);
  panel.compact = { upTo: 2 };
  assert.equal(context.sync(panel, user, 'refs', '工具清单', refsLabel), true);
  assert.equal(context.sync(panel, user, 'ctx', updated, ctxLabel), true);
  assert.equal(panel.chat.at(-2).sent, updated);
  assert.equal(panel.chat.at(-2).content, ctxLabel);
});

test('轮内刷新从末尾追加，开场锚点不是末尾时也保留旧消息顺序', () => {
  const { context } = fixture();
  const user = msg('current', '请求');
  const panel = { chat: [user] };
  assert.equal(context.sync(panel, user, 'ctx', initial, ctxLabel, 'append'), true);
  assert.equal(panel.chat[0], user);
  const prior = [...panel.chat];
  assert.equal(context.sync(panel, user, 'refs', '清单', refsLabel), true);
  assert.deepEqual(panel.chat.slice(0, 2), prior);
  assert.equal(panel.chat.at(-1).sent, '清单');
});
