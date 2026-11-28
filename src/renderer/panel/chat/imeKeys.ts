/**
 * 组合输入（中文 / 日文等 IME 选词）期间的按键判据 —— 一处说清，两处只管调用。
 *
 * 谁在用：
 *   · `Composer.tsx` 的 onKeyDown —— 输入法正在选词时敲回车/空格，绝不触发发送或命令选中；
 *   · `HistRail.tsx` 的重命名输入框 —— 选词那一下的回车不许顺手提交半成品标题、退出编辑。
 *
 * ── 两条判据，缺一不可 ──────────────────────────────────────────────
 *   1. `nativeEvent.isComposing` —— 标准那一条；
 *   2. `keyCode === 229` —— 组合期间那条兼容键码。有些输入法在组合期间只给 229，
 *      `isComposing` 还是 false（Chromium 在 Windows 上就有这个老坑）。
 *
 * ── 第三件事：结束与那一下按键落在同一拍 ────────────────────────────
 * Chromium 在 Windows 上会把 `compositionend` 排到那次 keydown **之前** —— 于是
 * 「按 Enter 确认候选」到我们手里已经是 `isComposing === false` 的普通 Enter。
 * 光看事件标记会把它当成"用户要提交"。所以再记一个「组合刚结束」的时刻：
 * 紧跟其后 `IME_CONFIRM_GRACE_MS` 之内的 Enter / Escape 仍算输入法的。
 *
 * 这个窗口**只管这两个键**（打字、方向键不受影响）—— 免得把紧跟着敲的正常按键吞掉。
 * 纯函数：不碰 DOM、不读全局，node 里能直接单测（见 scripts/test-hist-rename-ime.js 的第一个子测试）。
 */

/** 「组合刚结束」的宽限窗口（毫秒）。同拍那一下通常 <5ms 就到，50 已经很宽松 */
export const IME_CONFIRM_GRACE_MS = 50;

/** 判据要看的那只键事件 —— React 的合成事件与原生事件都长得进去 */
export interface ImeKeyLike {
  key?: string;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean } | null;
}

/** 这一下按键是不是发生在输入法组合（选词）期间 */
export function isImeComposing(e: ImeKeyLike | null | undefined): boolean {
  if (!e) return false;
  return Boolean(e.nativeEvent && e.nativeEvent.isComposing) || e.keyCode === 229;
}

/** 组合是不是刚刚结束（`endedAt` = compositionend 那一刻；0 = 这一轮还没组合过） */
export function imeRecentlyEnded(
  endedAt: number,
  now: number = Date.now(),
  graceMs: number = IME_CONFIRM_GRACE_MS,
): boolean {
  if (!endedAt) return false;
  const gap = now - endedAt;
  return gap >= 0 && gap <= graceMs;
}

/**
 * 这一下按键该不该**整个留给输入法**（不提交、不关闭编辑框、不做任何结算）。
 *
 * 组合开着 → 是；组合刚在同一拍里结束、而这一下正是 Enter / Escape → 也是。
 */
export function imeOwnsKey(
  e: ImeKeyLike | null | undefined,
  endedAt: number,
  now: number = Date.now(),
  graceMs: number = IME_CONFIRM_GRACE_MS,
): boolean {
  if (isImeComposing(e)) return true;
  const key = e && e.key;
  if (key && key !== 'Enter' && key !== 'Escape') return false;
  return imeRecentlyEnded(endedAt, now, graceMs);
}
