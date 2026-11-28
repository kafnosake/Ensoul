import type { SchedHook } from './useSched';

/**
 * 会话卡（SchedCards）**编辑态**与白板外部更新之间的三方合并 —— 从 SchedCards.tsx 收出来的纯逻辑：
 * 不碰 React、不碰界面、不引 i18n，能被 node 直接单测（见 `scripts/test-sched-merge.js`）。
 *
 * ── 它修的是哪一件事 ─────────────────────────────────────────────────
 *
 * 白板是全局一份，会话卡每 1.5 秒读一次（见 useSched）。从前只要读到这条任务变了，
 * 卡片就地 `setDraft(null)` —— 用户正在卡上改的那份草稿被**无声丢掉**，连一句
 * "白板刚改过"都没有；而且他以为还在改，接着打字打在了空处。
 *
 * ── 这一版怎么判 ──────────────────────────────────────────────────────
 *
 * 编辑开始时记一份**原始版本**（base）。之后每次外部更新都做三方合并：
 *
 *   底（base）   白板（live）   自己（draft）
 *
 *   · 白板改、自己没改 → 直接跟进来（followed，并在卡上标出"哪项已变"）；
 *   · 自己改、白板没改 → 保住自己的（这就是要救的那份草稿）；
 *   · 两边都改了同一个字段、而且值还不一样 → **不自动覆盖**，进 conflicts，
 *     等用户选「保留草稿 / 接受新版」；值一样就不算冲突（没什么好选的）。
 *
 * 合完之后 base 推进到最新那一版 —— 下一个外部更新仍拿它三方比，不会越合越乱。
 * 保存那一刻还要再比一次（见 SchedCards 的 commit）：版本已前进就先合并、合并出
 * 冲突就不发命令，所以"合并之后又把更晚的更新盖回去"这条路走不到。
 *
 * ── 为什么只认这几个字段 ──────────────────────────────────────────────
 *
 * 卡上能改的只有「原话 / 什么时候 / 几点 / 每周几天 / 每隔 / 空闲 / 做什么 / 命令」。
 * 只有这几个字段有"两边各改一份"的可能；**其余字段（panelId、stop、times、
 * dieAt、note…）卡上根本不编辑，所以永远跟随白板那份** —— 合并时整份 live 打底，
 * 只把自己改过的那几个字段盖上去，这一条就自动成立（不需要另记一份"改过哪些"，
 * 直接拿 base 和 draft 现比，比记账更准）。
 */

/** 一张卡上真正可编辑的那几个字段（路径一律 `组.字段`，`text` 单独一条） */
export const SCHED_PATHS = [
  'text',
  'when.type',
  'when.every',
  'when.at',
  'when.days',
  'when.idle',
  'do.type',
  'do.cmds',
] as const;

export type SchedPath = (typeof SCHED_PATHS)[number];

/** 卡片的任务正文和触发配置。 */
export interface SchedSnap {
  text: string;
  hook: SchedHook;
}

/** hook 拷一份能改的（days / cmds 两处数组也拷，别跟白板那份共用引用） */
export function copyHook(h: SchedHook): SchedHook {
  const raw = (h && typeof h === 'object' ? h : {}) as any;
  const w = raw.when && typeof raw.when === 'object' ? raw.when : {};
  const d = raw.do && typeof raw.do === 'object' ? raw.do : {};
  return {
    ...raw,
    when: { ...w, days: Array.isArray(w.days) ? [...w.days] : [] },
    do: { ...d, cmds: Array.isArray(d.cmds) ? [...d.cmds] : [] },
  } as SchedHook;
}

/** 造一份快照（深拷一份，之后随便改都不碰传进来的那一个） */
export function snapOf(text: string, hook: SchedHook): SchedSnap {
  return { text: String(text == null ? '' : text), hook: copyHook(hook) };
}

/** 读某个字段的当前值 */
export function getSchedField(s: SchedSnap, path: SchedPath): any {
  if (path === 'text') return s.text;
  const dot = path.indexOf('.');
  const group = path.slice(0, dot);
  const key = path.slice(dot + 1);
  const g = (s.hook as any)?.[group];
  return g && typeof g === 'object' ? g[key] : undefined;
}

/** 往某个字段写一个值（就地改传进来的那一份） */
export function setSchedField(s: SchedSnap, path: SchedPath, v: any): void {
  if (path === 'text') {
    s.text = String(v == null ? '' : v);
    return;
  }
  const dot = path.indexOf('.');
  const group = path.slice(0, dot);
  const key = path.slice(dot + 1);
  const raw = s.hook as any;
  if (!raw[group] || typeof raw[group] !== 'object') raw[group] = {};
  raw[group][key] = v;
}

/** 两个值算不算同一个（数组逐项比、对象按结构比） */
function sameValue(a: any, b: any): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

/** 自己改过的那几个字段（base → draft 有差别的路径） */
export function schedChangedPaths(base: SchedSnap, draft: SchedSnap): SchedPath[] {
  return SCHED_PATHS.filter((p) => !sameValue(getSchedField(base, p), getSchedField(draft, p)));
}

/**
 * 这一版的**指纹**。只用来判"还是不是同一版"，不参与合并 ——
 * 两边重排过的字段顺序也算变化（那确实是一次新的写入）。
 */
export function schedVersion(s: SchedSnap): string {
  return JSON.stringify([s.text, s.hook]);
}

/** 合并结果 */
export interface MergeResult {
  /** 合并后的**新版底**（= 这次收到的白板那一版）；下一次外部更新拿它当 base */
  base: SchedSnap;
  /** 合并后的草稿（卡上接着显示给用户的那份） */
  draft: SchedHook;
  /** 合并后的原话 */
  text: string;
  /** 两边都改过、值不一样的字段：等用户选「保留草稿 / 接受新版」 */
  conflicts: SchedPath[];
  /** 白板改过、已经自动跟进来的字段（卡上标一句"哪项已变"） */
  followed: SchedPath[];
}

/**
 * 收到白板那一版之后：把草稿跟它合起来（**不丢、不静默覆盖**）。
 *
 * 打底用 live 整份，再把自己改过的字段盖上去 —— 所以卡上不编辑的那些字段
 * （panelId / stop / times / dieAt / note）永远跟着白板走，不会因为保存一次
 * 就把白板刚写进去的值又顶回去。
 */
export function mergeSchedUpdate(base: SchedSnap, draft: SchedSnap, live: SchedSnap): MergeResult {
  const local = schedChangedPaths(base, draft);
  const ext = schedChangedPaths(base, live);

  const next: SchedSnap = { text: live.text, hook: copyHook(live.hook) };
  for (const p of local) setSchedField(next, p, getSchedField(draft, p));

  // 冲突判据是"**改出来的值不一样**"：两边都改、但改成一模一样，没什么好选的
  const conflicts = ext.filter((p) => local.includes(p) && !sameValue(getSchedField(draft, p), getSchedField(live, p)));
  const followed = ext.filter((p) => !local.includes(p));

  return {
    base: snapOf(live.text, live.hook),
    draft: next.hook,
    text: next.text,
    conflicts,
    followed,
  };
}

/** 把两批冲突并成一批（去重、保持先来后到） */
export function unionSchedPaths(a: SchedPath[], b: SchedPath[]): SchedPath[] {
  const out: SchedPath[] = [];
  for (const p of [...a, ...b]) if (!out.includes(p)) out.push(p);
  return out;
}

/**
 * 编辑态那本账 —— **字段名必须跟 SchedCards 的 EditState 一模一样**（那边直接把 cur
 * 传进来当 book）。两处都要改的时候一起改，别只改一边。
 */
export interface EditBook {
  base: SchedSnap;
  text: string;
  /** 草稿 hook（那边叫 draft，一路跟着它） */
  draft: SchedHook;
  conflicts: SchedPath[];
  followed: SchedPath[];
}

/** 一次保存该怎么走 */
export interface SavePlan {
  /** 发不发命令 —— 撞车还没选掉就不发（否则就是把白板那一版静默盖掉） */
  send: boolean;
  /** 发出去的那一份（版本前进过就已经合并进去） */
  text: string;
  draft: SchedHook;
  /** 下一步的账（被拦下 / 接着编辑都拿它） */
  book: EditBook;
  /** 这一拍没读到白板最新那版（是按 fallback 比的）—— 调用方得说出来，不许当没事 */
  blind: boolean;
}

/**
 * 保存那一刻的判定：**这份草稿是基于哪一版合出来的**，白板是不是又往前走了。
 *
 * 为什么不能只靠 props：props 最老能差 1.5 秒（useSched 的轮询周期）。这 1.5 秒里
 * 白板又被改了一次，直接拿整份 hook 去写 = 把中间那一版静默盖掉 —— 那正是这条缺陷的
 * 另一半（"合并之后又覆盖更晚的更新"）。
 *
 * `live` 是现读到的白板那一版；**`null` 表示这一拍没读到**（三态，不许当成"没更新"）：
 * 那时退回 `fallback`（= 上一次读到的 props 那版）照样比一次，但 `blind: true`，
 * 调用方要把这件事说出来。
 */
export function planSchedSave(book: EditBook, live: SchedSnap | null, fallback: SchedSnap): SavePlan {
  const base = live || fallback;
  const blind = live == null;
  let next: EditBook = book;
  if (schedVersion(base) !== schedVersion(book.base)) {
    const r = mergeSchedUpdate(book.base, { text: book.text, hook: book.draft }, base);
    next = {
      base: r.base,
      text: r.text,
      draft: r.draft,
      conflicts: unionSchedPaths(book.conflicts, r.conflicts),
      followed: unionSchedPaths(book.followed, r.followed),
    };
  }
  return {
    send: next.conflicts.length === 0,
    text: next.text,
    draft: next.draft,
    book: next,
    blind,
  };
}

/**
 * 冲突里点一下：
 *   · `mine`   保留草稿 —— 草稿一个字不动（base 已经是新版，所以这一项会被保存出去）；
 *   · `theirs` 接受新版 —— 把这一项改成 base（= 白板那一版）的值。
 * 两种都只动这一个字段，别的字段原样。
 */
export function resolveSchedConflict(
  draft: SchedHook,
  text: string,
  base: SchedSnap,
  path: SchedPath,
  choice: 'mine' | 'theirs',
): { draft: SchedHook; text: string } {
  if (choice === 'mine') return { draft, text };
  const snap: SchedSnap = { text, hook: copyHook(draft) };
  setSchedField(snap, path, getSchedField(base, path));
  return { draft: snap.hook, text: snap.text };
}
