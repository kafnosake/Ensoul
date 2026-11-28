#!/usr/bin/env node
/*
 * 「发不出去 / 排不上队 / 插不进去」失败之后怎么处置框里那份草稿 —— 自检
 *
 *   node --test scripts/test-submit-restore.js
 *
 * 回归场景
 *   1. 三条提交路径（发送 / 排队 / 插话）提交时都记下**凭据**（要发的那份 + 清空后的样子 + 序号）；
 *   2. 失败还原前先比框里**此刻**是不是该次提交刚清空的那一版 —— 是才整份还原；
 *   3. 框里已有新字 / 新图 → **新输入一个字不动**，没发出去的那份停成可恢复项；
 *   4. 回执乱序（更晚的一趟还在等）→ 这一趟不碰框（不许互相盖）；
 *   5. Promise reject 与 `{ok:false}` 走**同一条**恢复分支；成功路径不产生可恢复项。
 *
 * 判据是纯函数（src/renderer/panel/chat/submitRestore.ts），这里既测它、也做几道静态护栏
 * （防以后有人又把"无条件 setDraft(text)"写回去）。
 *
 * 退出码：全绿 0，有红 1。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

/** 把一个 .ts 转成 CommonJS 再在沙箱里求值（同 test-handoff-restore.js 的做法） */
function loadTs(relative) {
  const file = path.join(ROOT, relative);
  const source = fs.readFileSync(file, 'utf8');
  const out = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(out, { module, exports: module.exports, require: () => ({}) }, { filename: file });
  return module.exports;
}

const { planSubmitFail } = loadTs('src/renderer/panel/chat/submitRestore.ts');

function chatDockSubmission({ quotes = [], status = 'ready', origin = {
  id: 'old', content: '> before\n\nold', mentionOffset: 10, images: ['past-image'],
} } = {}) {
  const file = path.join(ROOT, 'src/renderer/panel/ChatDock.tsx');
  const ast = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const dock = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ChatDock');
  function declaration(name) {
    const matches = [];
    function visit(node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) matches.push(node);
      ts.forEachChild(node, visit);
    }
    visit(dock);
    assert.equal(matches.length, 1, name);
    return matches[0];
  }
  const state = { busy: false, quotes, cleared: 0, note: '', calls: [] };
  const request = {};
  const composeMessage = loadTs('src/renderer/panel/chat/compose-message.ts').composeMessage;
  const keptMentionOffset = loadTs('src/shared/mention-offset.ts').keptMentionOffset;
  const source = [
    'let runningNotice = 0;',
    'const alive = true;',
    ...['send', 'sendFromHistory', 'messageActions'].map(name => 'const ' + declaration(name).getText(ast) + ';'),
    'const onRunning = ' + declaration('offRunning').initializer.arguments[0].getText(ast) + ';',
    '({ send, onRunning, resend: messageActions.onResendUserMsg });',
  ].join('\n');
  const hooks = vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    api: { chat: { send: (...args) => {
      state.calls.push(args);
      return new Promise((resolve, reject) => Object.assign(request, { resolve, reject }));
    } } },
    workspace: '/test/workspace',
    hostKey: 'main',
    panel: { id: 'chat', createdAt: 1, chat: [origin] },
    quoteMedia: { getValue: () => state.quotes, status },
    composeMessage,
    keptMentionOffset,
    addQuote: () => {},
    clearQuotes: () => { state.cleared += 1; state.quotes = []; },
    setBusy: value => { state.busy = value; },
    setResendError: value => { state.resendError = value; },
    say: value => { state.note = value; },
    setOpen: () => {},
    pinBottom: () => {},
    resetLive: () => {},
    runningRun: { current: '' },
    sendVersion: { current: 0 },
    resendVersion: { current: 0 },
    useRef: value => ({ current: value }),
    React: { useMemo: fn => fn() },
    busy: false,
    t: value => value,
  });
  return { ...hooks, state, request };
}

test('ChatDock：纯文本或图片发送的传输拒绝释放忙状态，用户可以再试', async () => {
  for (const shots of [[], ['pending-image']]) {
    const { send, state, request } = chatDockSubmission();
    const transportFailure = Error('bridge offline');
    const submitted = send('draft', shots);
    assert.equal(state.busy, true);
    request.reject(transportFailure);
    await assert.rejects(submitted, transportFailure);
    assert.equal(state.busy, false);
    assert.equal(state.note, '失败');
    const retried = send('draft', shots);
    request.resolve({ ok: true, accepted: true });
    assert.equal((await retried).ok, true);
    assert.ok(same(state.calls.map(call => call.slice(1, 3)), [['draft', shots], ['draft', shots]]));
  }
});

test('ChatDock：上一轮失败回执仍返回接收状态，不能关闭已经开始的下一轮', async () => {
  const { send, state, request, onRunning } = chatDockSubmission();
  const submitted = send('draft', []);
  onRunning({ panelId: 'chat', running: true, runId: 'first' });
  onRunning({ panelId: 'chat', running: false });
  onRunning({ panelId: 'chat', running: true, runId: 'next' });
  request.resolve({ ok: false, accepted: true, error: 'model error', endReason: 'failed' });
  const receipt = await submitted;
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.error, 'model error');
  assert.equal(state.busy, true);
  assert.equal(state.note, '已开始');
});

test('ChatDock：历史重发只发送该消息的附件和点名范围，失败时当前输入引用原样保留', async () => {
  const quotes = [
    { id: 'current-text', type: 'text', content: 'new unsent excerpt' },
    { id: 'current-image', type: 'image', content: 'new unsent image' },
  ];
  const { resend, state, request } = chatDockSubmission({ quotes });
  const resent = resend('old', '> before\n\nedited');
  assert.ok(same(state.calls[0].slice(1, 4), ['> before\n\nedited', ['past-image'], 10]));
  assert.equal(state.cleared, 0);
  request.resolve({ ok: false, error: 'try again' });
  await resent;
  assert.ok(same(state.quotes, quotes));
  assert.equal(state.resendError, 'try again');
});

test('ChatDock：重发时改动过的引文不派单，正文仍能指定收件人', async () => {
  const { composeMessage } = loadTs('src/renderer/panel/chat/compose-message.ts');
  const { mentionedNames } = loadTs('src/shared/chat-references.ts');
  const original = composeMessage('请核对这段引用', [], [{ type: 'text', content: '旧例 @预设:「引用人」' }]);
  const origin = { id: 'old', content: original.combinedText, mentionOffset: original.mentionOffset };
  const { resend, state, request } = chatDockSubmission({ origin });
  const edited = '> 新例 @预设:「引用人」\n\n请 @部门:「正文收件人」 核对';
  const pending = resend('old', edited);
  request.resolve({ ok: true, accepted: true });
  await pending;
  const [, text, , offset] = state.calls[0];
  const recipients = mentionedNames(text, offset);
  assert.ok(same(recipients.presets, []));
  assert.ok(same(recipients.depts, ['正文收件人']));
});

/**
 * 跨 realm 的深比较：只看结构文本，不看原型。
 *
 * 为什么不用 assert.deepStrictEqual：被测模块是在 vm 沙箱里求值的，
 * 它造的 Array/Object 跟这边**不是同一份原型** —— deepStrictEqual 会以
 * "same structure but not reference-equal" 报红，而实际数据一模一样。
 */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const SENT = { draft: '没发出去的那一句', shots: ['data:image/png;base64,AAA'] };
const EMPTY = { draft: '', shots: [] };

/** 造一份 ticket：seq 默认 1，提交时发 SENT、清成空框 */
const ticketOf = (seq = 1, sent = SENT, cleared = EMPTY) => ({ seq, sent, cleared });

/* ── 1. 框里还是刚清空那一版（他没动手）→ 整份还原 ──────────────────── */
test('框里空着（就是他刚清空的样子）→ restore：文字与图原样放回', () => {
  const out = planSubmitFail({ ticket: ticketOf(), live: EMPTY, latestSeq: 1 });
  assert.equal(out.mode, 'restore');
  assert.equal(out.why, 'untouched');
  assert.equal(out.draft, SENT.draft);
  assert.ok(same(out.shots, SENT.shots), '图要原样放回：' + JSON.stringify(out.shots));
});

/* ── 2. 打了字又全删掉 → 仍然还原，别为这点残渣让用户去按按钮 ────────── */
test('框里只剩空白字符 → 仍走 restore（不覆盖任何内容）', () => {
  for (const blank of [' ', '\n', '   \n\t ']) {
    const out = planSubmitFail({ ticket: ticketOf(), live: { draft: blank, shots: [] }, latestSeq: 1 });
    assert.equal(out.mode, 'restore', `只有空白（${JSON.stringify(blank)}）不该当新输入`);
    assert.equal(out.why, 'blank');
  }
});

/* ── 3. 回执比 layout 换账还快：框里仍是清空之前那份 → 还原（等于没动过） ── */
test('框里还是提交前那份（回执早于换账）→ restore/preclear', () => {
  const out = planSubmitFail({ ticket: ticketOf(), live: SENT, latestSeq: 1 });
  assert.equal(out.mode, 'restore');
  assert.equal(out.why, 'preclear');
});

/* ── 4. 等待期间打了新字 → 新输入优先：那一个字都不往框里盖 ───────────── */
test('期间打了新字 → park：旧内容整份存起来，框里那份不动', () => {
  const out = planSubmitFail({ ticket: ticketOf(), live: { draft: '我刚写的新一句', shots: [] }, latestSeq: 1 });
  assert.equal(out.mode, 'park');
  assert.equal(out.why, 'edited');
  assert.ok(same(out.lost, SENT), '没发出去那份要完整留着（文字 + 图都在）：' + JSON.stringify(out.lost));
});

/* ── 5. 只拖了图、一个字没打 → 同样算新输入 ───────────────────────────── */
test('期间拖进了新图（没打字）→ 也是 park', () => {
  const out = planSubmitFail({
    ticket: ticketOf(),
    live: { draft: '', shots: ['data:image/png;base64,BBB'] },
    latestSeq: 1,
  });
  assert.equal(out.mode, 'park');
});

/* ── 6. 图少了一张也算动过：逐张比，不是只看"有没有图" ────────────────── */
test('框里的图比清空那一版多/少 → 判为动过（逐张比）', () => {
  const cleared = { draft: '', shots: ['data:image/png;base64,CCC'] };
  const out = planSubmitFail({ ticket: ticketOf(1, SENT, cleared), live: EMPTY, latestSeq: 1 });
  assert.equal(out.mode, 'restore', '框里空了、清空那版有图 —— 不一致也不代表有用户输入，按空框还原');
  assert.equal(out.why, 'blank');
});

/* ── 7. 回执乱序：更晚的一趟还在等 → 这一趟不碰框 ─────────────────────── */
test('更晚的一次提交在等回执 → park/superseded（一个字节都不碰框）', () => {
  // 先发的那一趟（seq=1）后回来，此刻手上最新的是 seq=2
  const out = planSubmitFail({ ticket: ticketOf(1), live: EMPTY, latestSeq: 2 });
  assert.equal(out.mode, 'park');
  assert.equal(out.why, 'superseded');
  assert.ok(same(out.lost, SENT), '先发那趟的内容同样一个字不丢（存进可恢复项）');
});

/* ── 8. 乱序两趟串起来：晚的那趟正常还原，早的那趟只停不进框 ──────────── */
test('两趟乱序：seq2 先回（框空→还原），seq1 后回（只停，不盖掉 seq2 还原出来的字）', () => {
  const a = planSubmitFail({ ticket: ticketOf(2, { draft: '第二句', shots: [] }), live: EMPTY, latestSeq: 2 });
  assert.equal(a.mode, 'restore');
  assert.equal(a.draft, '第二句');

  // seq1 的回执这时才回来：框里是 seq2 还原出来的"第二句"，框此刻已经归它
  const b = planSubmitFail({
    ticket: ticketOf(1),
    live: { draft: '第二句', shots: [] },
    latestSeq: 2,
  });
  assert.equal(b.mode, 'park');
  assert.equal(b.why, 'superseded');
  assert.equal(b.lost.draft, SENT.draft);
});

/* ── 9. 纯函数不返回可变引用：调用方改 lost 不会改到 ticket ────────────── */
test('lost 里的图是拷贝，改它不影响 ticket.sent', () => {
  const sent = { draft: 'x', shots: ['a'] };
  const out = planSubmitFail({ ticket: ticketOf(1, sent), live: { draft: 'y', shots: [] }, latestSeq: 1 });
  assert.equal(out.mode, 'park');
  out.lost.shots.push('b');
  assert.ok(same(sent.shots, ['a']), 'ticket.sent 一个字节都不许被改：' + JSON.stringify(sent.shots));
});

/* ── 静态护栏：Composer.tsx 的接线不许被改回去 ────────────────────────── */
const composer = () =>
  fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Composer.tsx'), 'utf8').replace(/\r\n/g, '\n');

test('Composer.tsx：三条提交路径都记凭据（递增序号 + 提交的那份 + 清空后的样子）', () => {
  const flat = composer();
  const tickets = (flat.match(/seq: \(submitSeq\.current \+= 1\)/g) || []).length;
  assert.equal(tickets, 3, '发送 / 排队 / 插话三条路都要记凭据，现在 ' + tickets + ' 处');
  assert.match(flat, /const submitSeq = useRef\(0\);/, '要有单调递增的提交序号账');
});

test('Composer.tsx：三条路径不再无条件把旧值写回框', () => {
  const flat = composer();
  // 旧写法：`restoreDraft(text, pics, r && r.error)` —— 一盖就把新输入吞了
  assert.doesNotMatch(flat, /restoreDraft\(text, pics, r && r\.error\)/, '发送 / 排队不许再无条件还原');
  // 插话那条的 `setDraft(text); setShots(pics);` 排在失败分支后面 —— 同样不许留
  assert.doesNotMatch(
    flat,
    /if \(r\.ok\) return;[\s\S]{0,400}?setDraft\(text\);\s*\n\s*setShots\(pics\);/,
    '插话失败不许再直接写回旧值',
  );
});

test('Composer.tsx：判"框里还是不是我刚清空那版"用同步真值 liveBox', () => {
  const flat = composer();
  assert.match(
    flat,
    /planSubmitFail\(\{ ticket, live: liveBox\.current, latestSeq: submitSeq\.current \}\)/,
    '判定必须传 liveBox.current（同步真值），不许传闭包里的 draft/shots',
  );
});

test('Composer.tsx：reject 与 {ok:false} 走同一条恢复分支', () => {
  const flat = composer();
  // 主进程已接收或保留草稿时交给共享状态，其余失败仍走本地恢复。
  assert.match(
    flat,
    /void run\.then\(\s*\n\s*\(r\) => \{\s*\n\s*if \(r\?\.accepted \|\| r\?\.retainedDraftId\) return;\s*\n\s*if \(!r \|\| r\.ok === false\) fail\(/,
    '没有主进程接收或保留凭据的失败回执要走本地恢复',
  );
  assert.match(flat, /\(e\) => fail\(t\('没发出去（\{why\}）'/, 'Promise reject 必须也走还原，不许静默');
  // 插话那条：await 被 try 包住，catch 折成 {ok:false}
  assert.match(flat, /try \{\s*\n\s*r = await steerNow\(text, pics, checkpoint\(snapshot\)\);\s*\n\s*\} catch \(e\) \{/, 'steerNow 的 reject 也要兜住');
});

test('Composer.tsx：成功路径不产生可恢复项、不多一句提示', () => {
  const flat = composer();
  // 只有「没回执 / ok=false」才进 fail；成功直接跳过
  assert.match(flat, /if \(!r \|\| r\.ok === false\) fail\(/);
  // 插话那条：r.ok 为真就 return，不再往下走还原
  assert.match(flat, /if \(r\.ok\) return;/);
  // 可恢复项只在 applySubmitFail 的 park 分支里设一份；另外两处是清：接回后清、按 × 丢弃时清
  const sets = (flat.match(/writeFailedSubmit\(/g) || []).length;
  assert.equal(
    sets,
    3,
    '恢复项有三个写入入口（失败记录、接回后清除、主动丢弃），现在 ' + sets + ' 处',
  );
  // 它绝不出现三条提交路径的正向分支里（那里只有成败判定，没有"未发出去"这一档）
  assert.doesNotMatch(flat, /submitOnce\([\s\S]{0,80}?writeFailedSubmit\(/);
});

test('Composer.tsx：stale 插话那两句文案与「不自动替用户发到下一轮」都还在', () => {
  const flat = composer();
  assert.match(
    flat,
    /你要插的那一轮在你按下之后就结束了 —— 这句话没插进去，已还原到输入框。接着做就按发送（或排队）。/,
    'stale 的原文案必须保留（那是告诉用户"别指望它，自己按一下"）',
  );
  assert.doesNotMatch(flat, /applySubmitFail[\s\S]{0,200}?void send\(/, 'park 之后不许自动重发');
});

test('Composer.tsx：可恢复项与「搬运旧稿」分开存（两份可以同时在）', () => {
  const flat = composer();
  assert.match(flat, /const failedSubmitSnapshot = \(\) => readFailedSubmit\(panel\.id\)/, '恢复项按会话读取');
  assert.match(flat, /const submitLost = React\.useSyncExternalStore\(watchFailedSubmits,/, '订阅独立的恢复项');
  assert.match(flat, /const \[handoffLost, setHandoffLost\] = useState/, '搬运那份仍在');
});

test('Composer.tsx 的恢复逻辑使用一致的源码行尾', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Composer.tsx'), 'utf8').split('\n');
  const idx = (needle) => lines.findIndex((l) => l.includes(needle));
  const ranges = [
    [idx('const submitSeq = useRef(0);'), idx('const blockedByReads = (')],
    [idx('const doSend = () => {'), idx('搬运**进行中**')],
    [idx('{submitLost && ('), idx('className="composer-foot"')],
  ];
  const checkedLines = [];
  for (const [from, to] of ranges) {
    assert.ok(from > 0 && to > from, '找不到要查的段落（Composer.tsx 结构变了，这段护栏要跟着挪）');
    checkedLines.push(...lines.slice(from, to));
  }
  assertUniformLineEndings(checkedLines.join('\n') + '\n', 'Composer.tsx 的恢复逻辑');
});
