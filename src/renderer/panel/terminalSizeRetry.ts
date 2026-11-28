/**
 * 终端「尺寸改失败之后还能不能再用同一个尺寸重试」的判定 —— **纯逻辑**，
 * 不碰 React / xterm / IPC（自检脚本能直接跑，跟 `terminalReplay.ts` 一个路子）。
 *
 * ── 它解决什么（缺陷修复，建议 tk-aysff2q4）─────────────────────────────
 *
 * 从前 `SideTerminal.syncSize` 只有一句：
 *
 *     void api.term.resize(panelId, term.cols, term.rows).catch(() => {});
 *
 * 成功与失败一视同仁 —— 主进程那边（旧写法）已经先把"实际尺寸"写成了新值，
 * 于是**下一次同尺寸请求被去重掉**，底层 PTY 再也没被调过：界面按新宽度渲染、
 * shell 仍按旧行列数换行。现在主进程改成"调成功才认账"，界面这边也要记清
 * **"我想要的是哪一对"** —— 失败就挂个欠账，等下一次观察事件用同一对再试一次。
 *
 * ── 两笔账，别混在一起 ─────────────────────────────────────────────────
 *
 *   · `pending`：**希望主进程采用的尺寸**。失败时留着，成功后清掉。
 *   · `inflight`：已经发出去、还没回执的那一次（连**实例号**一起记）。
 *     同一对尺寸不叠加第二次请求（回执回来再决定）；但实例号变了（终端重开过）
 *     就不算"同一次"—— 旧实例飞行中的请求不许把新终端的重试挡住，
 *     旧实例迟到的回执也不许动新终端的账。
 *
 * 三条硬规矩：
 *   1. 界面上量出的尺寸变了 → 旧欠账作废（用户已经不想要那一对了）；
 *   2. 尺寸与 `pending` 相同 → 照发，**不许因为"上次没成功"而跳过**；
 *   3. 清账要同时满足"回执 ok + 还是同一份实例 + 账上还是这一对"。
 */

/** 一对（列/行）—— 界面希望主进程采用的那个尺寸 */
export interface SizePair {
  cols: number;
  rows: number;
}

/** 已经发出去、还没回执的那一次请求（带发起时的实例号） */
export interface SizeInflight extends SizePair {
  /** 发起这次请求时界面盯的会话实例号（见 SideTerminal 的 instRef） */
  inst: number;
}

export interface SizeLedger {
  pending: SizePair | null;
  inflight: SizeInflight | null;
}

/** 一笔新账：什么都没有 */
export const emptySizeLedger = (): SizeLedger => ({ pending: null, inflight: null });

/**
 * 要不要发这一次请求（以及账怎么记）。
 *
 * 返回 `send: false` 只有一个理由：**同一份实例、同一对尺寸的那次还在飞**。
 */
export function planResizeAttempt(input: {
  cols: number;
  rows: number;
  inst: number;
  ledger: SizeLedger;
}): { ledger: SizeLedger; send: boolean } {
  const { cols, rows, inst } = input;
  const prev = input.ledger.pending;
  /* ① 界面上那一对变了 → 欠账换新；没变就原样留着（失败过的欠账不许被忘掉） */
  const pending: SizePair = prev && prev.cols === cols && prev.rows === rows ? prev : { cols, rows };
  const flying = input.ledger.inflight;
  /* ② 同一份实例、同一对尺寸还在飞 → 这一次不发（等它的回执） */
  if (flying && flying.inst === inst && flying.cols === cols && flying.rows === rows) {
    return { ledger: { pending, inflight: flying }, send: false };
  }
  /* ③ 别的尺寸 / 别的实例在飞：照发（旧的那次回执会被 settle 按实例号丢掉） */
  return { ledger: { pending, inflight: { cols, rows, inst } }, send: true };
}

/**
 * 回执到了，账怎么结。
 *
 * `ok === false`（主进程说这次没调成）与 Promise 被拒（`ok === undefined`）走
 * **同一条**分支：欠账留着 —— 下一次观察事件会用同一对再试一次。
 */
export function settleResizeReceipt(input: {
  ok: boolean | undefined;
  cols: number;
  rows: number;
  inst: number;
  /** 此刻界面盯的是哪一份实例（重开之后就不是发起时那个了） */
  currentInst: number;
  ledger: SizeLedger;
}): SizeLedger {
  const { ok, cols, rows, inst, currentInst } = input;
  const flying = input.ledger.inflight;
  /* 先摘掉"这一次"：只认发起时那一份、那一对，别的（更新的请求）不许被它清掉 */
  const inflight =
    flying && flying.inst === inst && flying.cols === cols && flying.rows === rows ? null : flying;
  if (!ok) return { pending: input.ledger.pending, inflight };
  /* 成功但终端已经换了一份 → 这是旧实例的回执，不许清新终端的欠账 */
  if (currentInst !== inst) return { pending: input.ledger.pending, inflight };
  const p = input.ledger.pending;
  if (!p || p.cols !== cols || p.rows !== rows) return { pending: p, inflight };
  return { pending: null, inflight };
}

/**
 * 终端换了一份（重开 / 新会话）—— 账整笔作废。
 *
 * 旧实例的欠账与飞行都跟着旧终端走；新终端从"没有欠账"开始，
 * 免得旧实例没落地的尺寸覆盖到新会话上（任务书第 4 条）。
 */
export const resetSizeLedger = (): SizeLedger => emptySizeLedger();
