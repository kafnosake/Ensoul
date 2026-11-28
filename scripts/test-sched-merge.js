#!/usr/bin/env node
/*
 * 会话卡（定时任务卡片）**编辑态**遇上白板外部更新：草稿不许被撞掉 —— 自检
 *
 *   node --test scripts/test-sched-merge.js
 *
 *   1. 从前 SchedCards 只要发现"这条变了"就 `setDraft(null)` —— 用户正在卡上改的那份
 *      草稿被**无声丢掉**，连一句「白板刚改过」都没有。现在改成三方合并；
 *   2. 开始编辑要记「原始版本」（base）+ 只认自己真改过的字段（不记整份草稿）；
 *   3. 白板改、自己没改 → 直接并进来，并在卡上标出「哪项已变」；
 *   4. 两边都改同一项、值还不一样 → **不自动覆盖**，进冲突等用户选「保留草稿 / 接受新版」；
 *   5. 保存前对一次版本：版本已前进就**先合并**，合并出冲突就**不发命令**；
 *   6. 不在编辑态时照样跟随外部更新（不许固定成旧值）。
 *
 * 判据都是纯函数（src/renderer/panel/chat/schedMerge.ts），这里既测它、也做几道静态
 * 护栏（防以后有人又把 `setDraft(null)` 写回那个 effect）。
 *
 * 退出码：全绿 0，有红 1。
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

/** 把一个 .ts 转成 CommonJS 再在沙箱里求值（同 test-submit-restore.js 的做法） */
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
  // schedMerge 只 import type（SchedHook），运行时不需要真模块；给一个空壳兜住 import
  vm.runInNewContext(out, { module, exports: module.exports, require: () => ({}) }, { filename: file });
  return module.exports;
}

const M = loadTs('src/renderer/panel/chat/schedMerge.ts');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/*
 * 跨 realm 的深比较：被测模块是在 vm 沙箱里求值的，它造的 Array 跟这边**不是同一份原型**
 * —— assert.deepStrictEqual 会因为"结构一样但不同引用"报红，而数据其实一模一样
 * （同 test-submit-restore.js / test-handoff-restore.js 的判据）。
 */
const deq = (a, b, msg) => assert.ok(same(a, b), msg || `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);

/** 一条任务的两个版本：只改想改的那几个字段，别的照抄（when / do 只叠指定的那几项，不整组替换） */
const HOOK = (over) => {
  const { when, do: dorun, ...rest } = over || {};
  return {
    when: { type: 'at', every: 3600, at: '08:00', days: [], idle: 10, ...(when || {}) },
    do: { type: 'cmd', cmds: ['npm run build'], panelId: 'p1', text: '', newKind: '', newTitle: '', ...(dorun || {}) },
    stop: 'never',
    times: 1,
    after: 3600,
    dieAt: 0,
    note: '每早八点构建',
    ...rest,
  };
};

const snap = (text, hook) => M.snapOf(text, hook);

/* ── 1. 拷贝 / 版本 ─────────────────────────────────────────────────── */
test('拷贝不共用引用，改草稿不会碰到白板那份', () => {
  const base = snap('构建', HOOK());
  const draft = base.hook && M.copyHook(base.hook);
  draft.do.cmds.push('npm test');
  draft.when.days.push(3);
  assert.equal(base.hook.do.cmds.length, 1, '白板那份被草稿的数组改动带坏了');
  assert.equal(base.hook.when.days.length, 0, '白板那份的 days 被带坏了');
});

test('版本指纹只认内容：同一份内容算同版，动一项就算新版', () => {
  const a = snap('构建', HOOK());
  const b = snap('构建', HOOK());
  assert.equal(M.schedVersion(a), M.schedVersion(b));
  const c = snap('构建', HOOK({ when: { at: '09:30' } }));
  assert.notEqual(M.schedVersion(a), M.schedVersion(c));
});

/* ── 2. 只认"自己改过的字段" ─────────────────────────────────────────── */
test('改过的字段只认真动过的那几个（不记整份草稿）', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm run build', 'npm test']; // 只改命令
  deq(M.schedChangedPaths(base, draft), ['do.cmds']);

  draft.text = '每早八点构建 + 测试';
  deq(M.schedChangedPaths(base, draft), ['text', 'do.cmds']);
});

/* ── 3. 白板改、自己没改 → 直接并进来（这条就是要救的那一半）─────────── */
test('编辑命令时白板改了执行时刻：草稿不消失，两个改动都在', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm run build', 'npm test']; // 用户在卡上改命令
  const live = snap('构建', HOOK({ when: { at: '09:30' } })); // 白板改了时刻

  const r = M.mergeSchedUpdate(base, draft, live);
  deq(r.draft.do.cmds, ['npm run build', 'npm test'], '草稿里的命令被撞掉了');
  assert.equal(r.draft.when.at, '09:30', '白板改的时刻没并进来');
  deq(r.conflicts, [], '不相干的字段不许报冲突');
  deq(r.followed, ['when.at'], '得说清是哪一项变了');
  assert.equal(r.text, '构建');
});

test('白板改了原话、自己改的是命令：两边各留一份', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm run lint'];
  const live = snap('早上八点构建前端', HOOK());

  const r = M.mergeSchedUpdate(base, draft, live);
  assert.equal(r.text, '早上八点构建前端');
  deq(r.draft.do.cmds, ['npm run lint']);
  assert.ok(r.followed.includes('text'));
  deq(r.conflicts, []);
});

test('合并后 base 推进到最新那一版：连来两次更新不会越合越乱', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm test'];

  const live1 = snap('构建', HOOK({ when: { at: '09:30' } }));
  const r1 = M.mergeSchedUpdate(base, draft, live1);
  const mid = { text: r1.text, hook: r1.draft };

  const live2 = snap('构建', HOOK({ when: { at: '10:00' } }));
  const r2 = M.mergeSchedUpdate(r1.base, mid, live2);
  assert.equal(r2.draft.when.at, '10:00');
  deq(r2.draft.do.cmds, ['npm test'], '第二次合并把草稿丢了');
  deq(r2.conflicts, [], '第二次合并凭空报冲突');
});

test('卡上不编辑的字段（panelId / stop / times / note）永远跟白板走', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm test'];
  // 白板把 panelId 挪到另一块面板、还把 note 改了
  const live = snap('构建', HOOK({ do: { panelId: 'p2' }, note: '改过的说明' }));

  const r = M.mergeSchedUpdate(base, draft, live);
  assert.equal(r.draft.do.panelId, 'p2', '合并把白板刚写的 panelId 顶回去了');
  assert.equal(r.draft.note, '改过的说明');
  deq(r.draft.do.cmds, ['npm test']);
});

/* ── 4. 两边改同一项 → 冲突，不自动覆盖 ─────────────────────────────── */
test('两处编辑同一字段：报冲突，草稿那份一个字都不许被换掉', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm run build:p'];
  const live = snap('构建', HOOK({ do: { cmds: ['npm run build:dev'] } }));

  const r = M.mergeSchedUpdate(base, draft, live);
  deq(r.conflicts, ['do.cmds']);
  deq(r.draft.do.cmds, ['npm run build:p'], '冲突时草稿被自动覆盖了');
  deq(r.followed, [], '撞车的字段不许同时算"已并进来"');
});

test('两边都改同一项、改成一模一样：不算冲突（没什么好选的）', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.when.at = '09:30';
  const live = snap('构建', HOOK({ when: { at: '09:30' } }));

  const r = M.mergeSchedUpdate(base, draft, live);
  deq(r.conflicts, []);
  deq(r.followed, []);
});

test('冲突里的两个选项：保留草稿 = 不动；接受新版 = 只改这一项', () => {
  const base = snap('构建', HOOK({ when: { at: '09:30' } })); // base 已经是白板最新那版
  const draft = snap('构建', HOOK({ when: { at: '08:00' } }));
  draft.hook.do.cmds = ['npm test'];

  const mine = M.resolveSchedConflict(draft.hook, draft.text, base, 'when.at', 'mine');
  assert.equal(mine.draft.when.at, '08:00', '「保留草稿」居然动了草稿');
  deq(mine.draft.do.cmds, ['npm test']);

  const theirs = M.resolveSchedConflict(draft.hook, draft.text, base, 'when.at', 'theirs');
  assert.equal(theirs.draft.when.at, '09:30', '「接受新版」没换成新版的值');
  deq(theirs.draft.do.cmds, ['npm test'], '「接受新版」把别的字段也动了');
});

test('原话也能进冲突，两种选法各归各位', () => {
  const base = snap('白板改的那句', HOOK());
  const draft = snap('我改的那句', HOOK());
  const r = M.mergeSchedUpdate(snap('原来的那句', HOOK()), draft, base);
  deq(r.conflicts, ['text']);
  assert.equal(r.text, '我改的那句', '冲突时草稿的原话被覆盖了');

  const theirs = M.resolveSchedConflict(r.draft, r.text, r.base, 'text', 'theirs');
  assert.equal(theirs.text, '白板改的那句');
});

test('冲突清单会累积、去重（先后两次外部更新撞在不同项上）', () => {
  const a = M.unionSchedPaths(['when.at'], ['do.cmds']);
  deq(a, ['when.at', 'do.cmds']);
  deq(M.unionSchedPaths(['when.at'], ['when.at']), ['when.at']);
});

/* ── 5/6. 静态护栏：源码里不许再出现"一更新就丢草稿"的写法 ───────────── */
const SRC_CARD = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'panel', 'chat', 'SchedCards.tsx'), 'utf8');
const SRC_USE = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'panel', 'chat', 'useSched.ts'), 'utf8');

/** 把那段「外部更新」的 effect 抠出来 */
function updateEffect(src) {
  const i = src.indexOf('useEffect(() => {\n    setCur');
  if (i < 0) return '';
  const j = src.indexOf('}, [it.id, it.text, JSON.stringify(it.hook)]);', i);
  return j < 0 ? '' : src.slice(i, j);
}

test('外部更新那个 effect 里不许再 setDraft(null) / 重置原话', () => {
  const eff = updateEffect(SRC_CARD);
  assert.ok(eff, '找不到那段「外部更新」的 effect —— 它被改名或删了？改名前先看这条护栏为什么在');
  assert.ok(!/setDraft\(null\)/.test(eff), '外部更新又把草稿丢了（setDraft(null) 回来了）');
  assert.ok(!/setText\(it\.text\)/.test(eff), '外部更新里的原话又被无条件重置了（那等于丢草稿）');
  assert.ok(/mergeSchedUpdate\(/.test(eff), '外部更新没走三方合并');
});

test('开始编辑要记原始版本，保存前要对版本', () => {
  assert.ok(/base: snapOf\(it\.text, it\.hook\)/.test(SRC_CARD), '编辑开始没记原始版本（三方合并就没底了）');
  assert.ok(/readSchedLive\(it\.id\)/.test(SRC_CARD), '保存前没现读一次白板（版本判据会落后 1.5 秒）');
  assert.ok(/planSchedSave\(/.test(SRC_CARD), '保存前没走 planSchedSave（版本已前进就会被静默覆盖）');
  const commitIdx = SRC_CARD.indexOf('const commit = async () => {');
  const nextIdx = SRC_CARD.indexOf('const remove = async () => {');
  const commit = SRC_CARD.slice(commitIdx, nextIdx);
  assert.ok(/if \(!plan\.send\)/.test(commit), '保存前没拦冲突（会静默覆盖白板更新的那一项）');
  const guard = commit.slice(commit.indexOf('if (!plan.send)'));
  assert.ok(/return;/.test(guard), '拦下冲突之后没 return，命令还是会发出去');
});

test('平常态不写 state：没有编辑时照样读 props 画（外部更新跟得上）', () => {
  const plain = SRC_CARD.slice(SRC_CARD.indexOf('// ── 平常态 ──'));
  assert.ok(plain.length > 0);
  assert.ok(/schedWhen\(it\.hook\)/.test(SRC_CARD), '平常态不再读 it.hook 了？那外部更新就固定成旧值了');
});

test('读白板这一拍失败要能分辨（不许把"没读到"当成"没有更新"）', () => {
  assert.ok(/export async function readSchedLive/.test(SRC_USE), 'useSched 没有 readSchedLive');
  const fn = SRC_USE.slice(SRC_USE.indexOf('export async function readSchedLive'), SRC_USE.indexOf('export async function sendSchedCmd'));
  assert.ok(/return null;/.test(fn), 'readSchedLive 读失败/解析失败没返回 null（三态就没法分开）');
  assert.ok(/readSchedLive\(it\.id\)\.catch\(\(\) => null\)/.test(SRC_CARD), '调用处没把 reject 兜成 null（异常会从 await 里抛出去）');
  assert.ok(/liveNow \? snapOf\(liveNow\.text, liveNow\.hook\) : null/.test(SRC_CARD), '调用处没把「没读到」显式传成 null（会混成「没更新」）');
});

/* ── 7. 保存那一刻的版本判定（planSchedSave）────────────────────────── */
const book = (base, draft, conflicts) => ({ base, text: draft.text, draft: draft.hook, conflicts: conflicts || [], followed: [] });

test('保存前白板又改过：先合并，两个改动都保住', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm test']; // 用户在卡上改命令
  const live = snap('构建', HOOK({ when: { at: '09:30' } })); // 保存前这一拍读到白板改了时刻

  const p = M.planSchedSave(book(base, draft), live, base);
  assert.equal(p.send, true, '不相干的两个改动不该拦保存');
  assert.deepEqual(p.draft.do.cmds, ['npm test'], '合并把草稿的命令丢了');
  assert.equal(p.draft.when.at, '09:30', '白板改的时刻没并进来（发出去就把白板那版盖住了）');
  assert.equal(p.blind, false);
});

test('保存前撞在同一项上：不发命令（不许合并后再覆盖更晚的更新）', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.when.at = '08:30';
  const live = snap('构建', HOOK({ when: { at: '09:30' } }));

  const p = M.planSchedSave(book(base, draft), live, base);
  assert.equal(p.send, false, '冲突没选掉就把命令发出去了');
  deq(p.book.conflicts, ['when.at']);
});

test('版本没前进：照草稿原样发出去（不多此一举重合并）', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm run lint'];
  const p = M.planSchedSave(book(base, draft), base, base);
  assert.equal(p.send, true);
  assert.deepEqual(p.draft.do.cmds, ['npm run lint']);
  deq(p.book.conflicts, []);
});

test('这一拍没读到白板：按 fallback 照样比一次，并标 blind', () => {
  const base = snap('构建', HOOK());
  const draft = snap('构建', HOOK());
  draft.hook.do.cmds = ['npm test'];
  // 没读到（live = null），fallback 是上次读到的那版 —— 跟 base 一样 → 不算版本前进
  const p = M.planSchedSave(book(base, draft), null, base);
  assert.equal(p.blind, true, '「没读到」被吞成了「没更新」');
  assert.equal(p.send, true);

  // fallback 已经变了（上次拍到白板改过）→ 照样合并，不许拿旧值发出去
  const p2 = M.planSchedSave(book(base, draft), null, snap('构建', HOOK({ when: { at: '09:30' } })));
  assert.equal(p2.blind, true);
  assert.equal(p2.draft.when.at, '09:30');
});
