/**
 * 「发不出去 / 排不上队 / 插不进去」之后**怎么处置框里那份草稿** —— 从 Composer.tsx
 * 收出来的纯判定：不碰界面、不引 i18n，能被 node 直接单测（见 `scripts/test-submit-restore.js`）。
 *
 * ── 它修的是哪一件事 ────────────────────────────────────────────────
 *
 * 发送 / 排队 / 插话三条路都是「先把框清空、再去等主进程回执」：清空是乐观操作
 * （提交中不该让字还占着框），所以还原的责任就落在这条失败的路上。
 * 而这条路上最难的一处是：**回执可能挂几秒，这期间用户完全可能已经打了新字、拖了新图**。
 * 从前 Composer 里的 `restoreDraft` 是无条件 `setDraft(text)` + `setShots(pics)` ——
 * 那一刻就把新输入整份盖掉了（他刚写的那句没了、新拖的图也没了，一句提示都没有）。
 *
 * 所以这里判两件事：
 *   1. **框里此刻还是不是该次提交刚清空的那一版**（跟"清空快照"逐字、逐图比）；
 *   2. **这次提交是不是已经被更晚的一次提交取代**（回执乱序：先发的那条后回来）。
 *
 * 出两种结局：
 *   · `restore` —— 框里没人动过（或只剩空白）：旧内容**原样放回框**；
 *   · `park`    —— 框里已经有用户的新东西：**一个字都不往框里盖**，那份没发出去的
 *                 内容完整停到"可恢复项"里，等用户自己接回来（接的时候接在后面，
 *                 两份都在，见 `handoffRestore.ts` 的 `mergeHandoffBack`）。
 *
 * **绝不自动重发**：park 之后没有第二次提交 —— 发不发由人决定（他要发的那份可能已经改了）。
 * 成功路径根本走不到这里（调用方只在 `ok === false` / Promise reject 时调它），
 * 所以成功那一趟既不会产生可恢复项，也不会多一句提示。
 */

/** 一份输入框里的东西：文字 + 待发的图（跟 drafts.ts 那份形状一致） */
export interface BoxSnap {
  draft: string;
  shots: string[];
}

/**
 * 一次提交的**凭据**（提交那一刻记下，回执回来时拿它比对）。
 *
 * 为什么要 `seq`：回执可能乱序（先发的那条可以后回来）。判"这次失败能不能碰框"之前，
 * 先看手上还有没有**更新的一趟**在等 —— 有的话框此刻归它，这一次一律不碰。
 * 为什么还要 `cleared`：比"框此刻空了没有"更硬 —— 逐字逐图比，才敢说"这就是那次
 * 提交刚清空的样子"。
 */
export interface SubmitTicket {
  /** 这一趟的序号（单调递增，由调用方给出） */
  seq: number;
  /** 提交时要发出去的那一份（文字 + 图）；失败时就是要还回去 / 存起来的那份 */
  sent: BoxSnap;
  /** 提交后立刻把框设成的样子（通常就是空） */
  cleared: BoxSnap;
}

/**
 * 失败之后怎么办。
 *
 * restore 有三个 `why`，都表示"框里没有需要保护的输入"：
 *   · `untouched` 框里就是这次提交刚清空的那一版（逐字逐图一致）；
 *   · `preclear`  框里的值还停在清空之前（回执比那一次 layout 换账还快）——
 *                 那正是这份草稿本身，放回去等于没动过；
 *   · `blank`     动过了，但只剩空白（打了又删 / 多了几个空格），还原盖不掉任何东西。
 *
 * park 有两个 `why`：
 *   · `edited`     框里有他正在写的新东西 —— 新输入优先；
 *   · `superseded` 更晚的一次提交已经在等回执，框此刻归它（乱序回执不许互相盖）。
 */
export type SubmitFail =
  | { mode: 'restore'; draft: string; shots: string[]; why: 'untouched' | 'preclear' | 'blank' }
  | { mode: 'park'; lost: BoxSnap; why: 'edited' | 'superseded' };

/** 两份框内快照是不是同一份（文字逐字、图逐张、顺序也一致） */
function sameBox(a: BoxSnap, b: BoxSnap): boolean {
  if (a.draft !== b.draft) return false;
  if (a.shots.length !== b.shots.length) return false;
  return a.shots.every((p, i) => p === b.shots[i]);
}

/**
 * 框里有没有**用户自己的新东西**。
 *
 * 只看空白文字不算（跟 handoffRestore 同一个判据）：框里只剩空格 / 换行，按
 * "他没动手"更顺手 —— 把字放回去，比让他去按一个按钮省事，而且**不会覆盖任何内容**。
 * 图只要有一张就算有：拖图进来是很明确的一下动作。
 */
function hasUserInput(live: BoxSnap): boolean {
  return Boolean(live.draft.trim()) || live.shots.length > 0;
}

/**
 * 失败之后怎么办。
 *
 * `live` 必须是**同步真值**（框里此刻的字和图，即 Composer 的 `liveBox.current`），
 * 不能是 `await` 之后拿到的闭包快照 —— 闭包停在发起那一刻，永远还是提交前那份，
 * 那样第一条判定会看错、后面几条永远不会走到，新输入就会被整份盖掉。
 * 这也是这个函数要单独存在的原因：判定与"拿哪一份快照"两件事都很容易写错，能单测就别靠肉眼。
 */
export function planSubmitFail(args: {
  ticket: SubmitTicket;
  /** 此刻框里的同步真值 */
  live: BoxSnap;
  /** 此刻手上最新的一次提交序号（没有就是 0） */
  latestSeq: number;
}): SubmitFail {
  const { ticket, live, latestSeq } = args;
  const sent = () => ({ draft: ticket.sent.draft, shots: [...ticket.sent.shots] });

  // 更晚的一次提交已经在等回执：框此刻归它，这一次的失败**不碰框**（乱序回执不许互相盖）
  if (latestSeq > ticket.seq) return { mode: 'park', lost: sent(), why: 'superseded' };

  // 框里还是这次提交刚清空的那一版 → 原样还原（最确定的那一档）
  if (sameBox(live, ticket.cleared)) return { mode: 'restore', ...sent(), why: 'untouched' };

  // 回执比 layout 换账还快，框里仍是清空之前那份 → 那正是这份草稿，放回去等于没动过
  if (sameBox(live, ticket.sent)) return { mode: 'restore', ...sent(), why: 'preclear' };

  // 动过，但没留下任何实质内容（打了又删 / 只多了几个空格）→ 还原不会盖掉任何东西
  if (!hasUserInput(live)) return { mode: 'restore', ...sent(), why: 'blank' };

  // 框里有他正在写的新东西 → 新输入优先，旧内容整份存进可恢复项
  return { mode: 'park', lost: sent(), why: 'edited' };
}
