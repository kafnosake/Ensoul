/**
 * 「搬到新面板」失败之后**怎么把旧稿交回用户** —— 从 Composer.tsx 里收出来的纯判定：
 * 不碰界面、不引 i18n，能被 node 直接单测（见 `scripts/test-handoff-restore.js`）。
 *
 * ── 它修的是哪一件事 ────────────────────────────────────────────────
 *
 * 搬运是「先清空源这边、再去建面板」（顺序不能反，见 Composer 里那段注释）。
 * 既然清空在 await 之前，回头把稿子还给用户的责任就落在这条失败的路上 ——
 * 而这条路上最难的一处是：**请求期间用户可能已经在框里打了新字、拖了新图**。
 *
 * 那一刻按「新输入优先」处理：
 *   · 框里还是空的（他没动手）→ 旧稿**整份放回框**，跟发送失败那条回路同一个规矩；
 *   · 框里已经有新东西      → **一个字都不往框里盖**（盖了就是把他刚写的那句吞掉），
 *     旧稿停到旁边，等他自己按「接到框里」；
 *   · 接过来了 → **接在后面，不覆盖**，两份都完整，顺序由他挪。
 *
 * 判据必须由调用方给**同步真值**（框里此刻的字和图），不能给发起那一刻的闭包快照 ——
 * 闭包里永远是空的，那样第二条分支永远不会走到，新输入就会被整份盖掉。
 * 这也是这个函数要单独存在的原因：判定与「拿哪一份快照」两件事都很容易写错，
 * 能单测就别靠肉眼。
 */

/** 一份输入框里的东西：文字 + 待发的图（跟 drafts.ts 那份形状一致） */
export interface BoxSnap {
  draft: string;
  shots: string[];
}

/** 失败之后怎么办 */
export type HandoffBack =
  /** 框里还是空的：旧稿整份放回框（调用方负责 setDraft/setShots + 提示） */
  | { mode: 'restore'; draft: string; shots: string[] }
  /** 框里已有新输入：旧稿停到旁边等用户来取，框里那份一个字都不动 */
  | { mode: 'park'; lost: BoxSnap };

/**
 * 框里此刻有没有**用户自己的新东西**。
 *
 * 只看空白文字不算（原来那份已经整份搬走了，框里只剩一个空格 / 一个换行，
 * 那种情况按"他没动手"更顺手：把字放回去，比让他去按一个按钮省事）。
 * 图只要有一张就算有 —— 拖图进来是很明确的一下动作。
 */
function hasUserInput(live: BoxSnap): boolean {
  return Boolean(live.draft.trim()) || live.shots.length > 0;
}

export function planHandoffBack(live: BoxSnap, text: string, pics: string[]): HandoffBack {
  if (hasUserInput(live)) return { mode: 'park', lost: { draft: text, shots: pics } };
  return { mode: 'restore', draft: text, shots: pics };
}

/**
 * 把停在旁边的那份旧稿**接回**框里。
 *
 * 接在后面而不是整份替换：框里那份是新写的东西，谁先谁后只有用户知道；
 * 接在后面至少两份都在，顺序他自己挪，怎么接都不会丢。
 *
 * 图按 data URL 去重（同一张图既新拖又旧稿里有，接回来只留一份）。
 */
export function mergeHandoffBack(cur: BoxSnap, lost: BoxSnap): BoxSnap {
  const draft = lost.draft
    ? cur.draft.trim()
      ? `${cur.draft.replace(/\s+$/, '')}\n\n${lost.draft}`
      : lost.draft
    : cur.draft;
  const shots = lost.shots.length ? [...cur.shots, ...lost.shots.filter((p) => !cur.shots.includes(p))] : cur.shots;
  return { draft, shots };
}
