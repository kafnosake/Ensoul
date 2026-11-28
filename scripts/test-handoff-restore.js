#!/usr/bin/env node
/*
 * 「搬到新面板」失败之后旧稿怎么交回用户 —— 自检
 *
 *   node scripts/test-handoff-restore.js
 *
 * 回归场景
 *   1. `panel.create` 的 Promise **reject** 与「回执没有 id」走**同一条**还原路
 *      （从前只兜后一种，reject 会从 await 里抛出去、函数中断、字没了也没提示）；
 *   2. 还原前要看框里**此刻**是什么：没开始新输入 → 旧稿整份放回；
 *   3. 请求期间已打了新字 / 拖了新图 → 新输入优先，旧稿**一个字都不往框里盖**，
 *      停在旁边等用户自己接（接的时候是**接在后面**，两份都在）；
 *   4. 空白文字不算"新输入"（框里只剩空格 / 换行时直接放回去更省事）。
 *
 * 另外几道静态护栏（防以后有人又改回老写法）：
 *   · `api.panel.create` 必须被 try 包住，且 catch 走同一条还原路径；
 *   · 搬运有进行中状态（handingOff），失败成功都在 finally 里清；
 *   · 判据必须是同步真值（liveBox），不许拿 await 之后的闭包 draft/shots 判。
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

/** 把一个 .ts 转成 CommonJS 再在沙箱里求值（同 test-outbox-edit.js 的做法） */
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

const { planHandoffBack, mergeHandoffBack } = loadTs('src/renderer/panel/chat/handoffRestore.ts');

const OLD = { draft: '搬走的那一整段', shots: ['data:image/png;base64,AAA'] };

/**
 * 跨 realm 的深比较：只看结构文本，不看原型。
 *
 * 为什么不用 assert.deepStrictEqual：handoffRestore 是在 vm 沙箱里求值的，
 * 它造的 Array/Object 跟这边**不是同一份原型** —— deepStrictEqual 会以
 * "same structure but not reference-equal" 报红，而实际数据一模一样。
 */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ── 1. 框里还是空的（他在这期间没动手）→ 整份放回框 ────────────────── */
test('框里空着 → restore：文字与图原样放回', () => {
  const out = planHandoffBack({ draft: '', shots: [] }, OLD.draft, OLD.shots);
  assert.equal(out.mode, 'restore');
  assert.equal(out.draft, OLD.draft);
  assert.ok(same(out.shots, OLD.shots), '图要原样放回：' + JSON.stringify(out.shots));
});

/* ── 2. 框里只剩空白 → 仍算"没动手"，别为这点空白让用户去按按钮 ──────── */
test('框里只剩空白字符 → 仍走 restore', () => {
  for (const blank of [' ', '\n', '   \n\t ']) {
    const out = planHandoffBack({ draft: blank, shots: [] }, OLD.draft, OLD.shots);
    assert.equal(out.mode, 'restore', `只有空白（${JSON.stringify(blank)}）不该当新输入`);
  }
});

/* ── 3. 请求期间打了新字 → 新输入优先：旧稿停旁边，框里那份不动 ──────── */
test('期间打了新字 → park：旧稿一个字不往框里盖', () => {
  const out = planHandoffBack({ draft: '我刚写的新一句', shots: [] }, OLD.draft, OLD.shots);
  assert.equal(out.mode, 'park');
  assert.ok(same(out.lost, OLD), '旧稿要完整停在旁边（文字 + 图都在）：' + JSON.stringify(out.lost));
});

/* ── 4. 请求期间只拖了图、一个字没打 → 同样算新输入 ─────────────────── */
test('期间拖进了新图（没打字）→ 也是 park', () => {
  const out = planHandoffBack({ draft: '', shots: ['data:image/png;base64,BBB'] }, OLD.draft, OLD.shots);
  assert.equal(out.mode, 'park');
});

/* ── 5. 接回：接在后面，不覆盖框里那份新写的 ────────────────────────── */
test('接回旧稿 → 接在后面，新写的与旧稿两份都在', () => {
  const out = mergeHandoffBack(
    { draft: '新写的一句', shots: [] },
    { draft: '旧稿那一段', shots: ['data:image/png;base64,AAA'] },
  );
  assert.equal(out.draft, '新写的一句\n\n旧稿那一段');
  assert.ok(same(out.shots, ['data:image/png;base64,AAA']), '旧稿里的图要一起接回来：' + JSON.stringify(out.shots));
});

/* ── 6. 接回时框里是空的 → 就是旧稿本身（不多出空行） ────────────────── */
test('框里是空的 → 接回等于原样放回，不多出空行', () => {
  const out = mergeHandoffBack({ draft: '', shots: [] }, OLD);
  assert.equal(out.draft, OLD.draft);
  assert.ok(same(out.shots, OLD.shots));
});

/* ── 7. 同一张图两边都有 → 只留一份（别接出重复缩略图） ──────────────── */
test('图按 data URL 去重', () => {
  const dup = 'data:image/png;base64,AAA';
  const out = mergeHandoffBack({ draft: 'x', shots: [dup] }, { draft: 'y', shots: [dup] });
  assert.equal(out.shots.length, 1, '同一张图不该接出两份');
  assert.equal(out.draft, 'x\n\ny');
});

/* ── 8. 旧稿只有图没有文字 → 接回时别在框里加空行 ────────────────────── */
test('旧稿只有图（文字为空）→ 接回不动文字', () => {
  const out = mergeHandoffBack({ draft: '新写的', shots: [] }, { draft: '', shots: ['data:image/png;base64,CCC'] });
  assert.equal(out.draft, '新写的');
  assert.equal(out.shots.length, 1, '旧稿那张图要接回来');
});

/* ── 静态护栏：Composer.tsx 的接线不许被改回去 ───────────────────────── */
test('Composer.tsx：create 被 try 包住，catch 与空 id 走同一条还原路', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Composer.tsx'), 'utf8');
  const flat = src.replace(/\r\n/g, '\n');

  // create 必须在 try 里（先有 try，紧跟着才是 create）
  assert.match(
    flat,
    /try \{\s*\n\s*const created = await api\.panel\.create\(/,
    'api.panel.create 必须被 try 包住 —— 否则 reject 会从 await 里抛出去，草稿不还原',
  );
  // 空 id 与 catch 都调同一个 backOut（同一条还原路）
  const restoreCalls = (flat.match(/backOut\(t\(/g) || []).length;
  assert.equal(restoreCalls, 2, '「回执没有 id」与 Promise reject 该调同一个 backOut，现在 ' + restoreCalls + ' 处');
  assert.match(flat, /catch \(e\) \{\s*\n\s*backOut\(t\(/, 'catch 里必须走那条还原路，不许静默');
});

test('Composer.tsx：进行中状态在 finally 里清，入口按它挡重复触发', () => {
  const flat = fs
    .readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Composer.tsx'), 'utf8')
    .replace(/\r\n/g, '\n');
  /*
   * 挡重复触发靠的是**同步锁 ref**，不是 state：连点两下的第二下拿到的还是
   * 上一次渲染的闭包，state 在它眼里仍是 false —— 用 state 当判据挡不住。
   * state 只负责把按钮禁掉（让用户看得见"正在办"）。
   */
  assert.match(flat, /if \((?:handoffLock\.current \|\| [^\n;]+|[^\n;]+ \|\| handoffLock\.current)\) return;/, '进行中必须挡住第二次搬运（判据用同步锁）');
  assert.match(flat, /handoffLock\.current = true;/, '起手要上锁');
  assert.match(
    flat,
    /finally \{\s*\n[\s\S]{0,160}?handoffLock\.current = false;\s*\n\s*setHandingOff\(false\);/,
    'finally 里必须把锁和状态一起放行，否则这块面板从此搬不了',
  );
  // 两枚搬运气泡都带禁用态
  const disabledBtn = (flat.match(/disabled=\{handingOff(?: \|\| !mediaReady)?\}/g) || []).length;
  assert.equal(disabledBtn, 2, '两处 handoff 按钮在搬运进行中都应禁用，现在 ' + disabledBtn + ' 处');
});

test('Composer.tsx：判"框里有没有新输入"用的是同步真值 liveBox', () => {
  const flat = fs
    .readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Composer.tsx'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.match(flat, /const liveBox = useRef\(\{ draft, shots \}\);/, '要有 liveBox 这个同步真值');
  assert.match(flat, /useLayoutEffect\(\(\) => \{\s*\n\s*liveBox\.current/, 'liveBox 得在 layout effect 里换账（passive 会晚于 IPC 回执）');
  assert.match(flat, /planHandoffBack\(liveBox\.current, text, pics\)/, '判定必须传 liveBox.current，不许传闭包里的 draft');
});

test('Composer.tsx 的恢复逻辑使用一致的源码行尾', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Composer.tsx'), 'utf8');
  const lines = src.split('\n');
  const idx = (needle) => lines.findIndex((l) => l.includes(needle));
  const ranges = [
    [idx('const liveBox = useRef('), idx('const insertRef = (')],
    [idx('搬运**进行中**'), idx('const [models, setModels]')],
    [idx('className="composer-send-err is-handoff-lost"'), idx('className="composer-foot"')],
  ];
  const checkedLines = [];
  for (const [from, to] of ranges) {
    assert.ok(from > 0 && to > from, '找不到要查的段落（Composer.tsx 结构变了，这段护栏要跟着挪）');
    checkedLines.push(...lines.slice(from, to));
  }
  assertUniformLineEndings(checkedLines.join('\n') + '\n', 'Composer.tsx 的恢复逻辑');
});
