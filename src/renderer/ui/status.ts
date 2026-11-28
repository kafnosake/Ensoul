import type { Panel, PanelStatus } from '../../shared/types';
import { t } from '../core/i18n';

/**
 * 名字边上那颗点点：把面板的**工作情况**画成颜色。
 *
 *   没工作过的 → 灰      正在跑这一轮 → 蓝（固定状态色 --busy，会呼吸）
 *   干完了     → 绿      失败 / 被停止 → 红      干完了但在等回话 → 黄
 *   说完了、可自己派出去的活还没回来 → 黄，并写着「等 N 件回来」
 *
 * 状态本身是主进程在对话的几个节点上写进 `panel.status` 的（见 shared/types.ts
 * 里那段注释）—— 渲染层只负责照着画，不自己推断"它跑没跑完"。
 *
 * ══ 为什么要多一层 awaiting ═════════════════════════════════════════════
 *
 * `panel.status` 讲的是**这一轮怎么落的**，不是**这件活做完没有**。
 * 模型把一半活派给分身之后，这一轮照样会正常结束（endReason=done），
 * 于是点点转绿、侧栏说"完成" —— 可它派出去的那半还在跑，整件事一个字都没落地。
 * 用户看到的就是「我明明还没交齐，它跟我报交付了」。
 *
 * 所以这两件事分开摆：status 只定底色，`awaitingTasks`（主进程随任务账变动现算、
 * 随广播走）一旦 >0，**done 就不算数**。结算推回来、数字归零，自然回到绿。
 *
 * 三个读状态的地方（DockTree 的标签点点、FloatPanel、侧栏）全都走这几个函数，
 * 所以这一条合成只在这里做一次 —— 别在调用点各写一遍 `if (awaiting > 0)`：
 * 那种写法一定会漂，其中一处忘了就变成"这里说没做完、那里说完成"。
 */
const COLORS: Record<PanelStatus, string> = {
  idle: 'var(--faint)',
  working: 'var(--busy)', // 进行中 —— 固定状态色，不跟用户选的强调色走
  done: 'var(--ok)',
  error: 'var(--danger)',
  confirm: 'var(--warn)',
};

const LABELS: Record<PanelStatus, string> = {
  idle: t('没有工作'),
  working: t('正在工作'),
  done: t('完成'),
  error: t('失败 / 已中断'),
  confirm: t('等你确认'),
};

/** 还挂着没结算的派生任务有几件（0 = 全齐了） */
export function awaitingCount(panel: Panel): number {
  return Math.max(0, Number(panel.awaitingTasks) || 0);
}

/** 那几件分别是谁在干（短名；主进程已经截到 4 个） */
export function awaitingNames(panel: Panel): string[] {
  const raw = panel.awaitingNames;
  return Array.isArray(raw) ? raw.map((x) => String(x || '')).filter(Boolean) : [];
}

/** **这一轮说完了，但活还没交齐** —— 点点、标签、侧栏统一用这一句判 */
export function statusPending(panel: Panel): boolean {
  return (panel.status ?? 'idle') === 'done' && awaitingCount(panel) > 0;
}

export function statusOf(panel: Panel): PanelStatus {
  return panel.status ?? 'idle';
}

export function statusColor(panel: Panel): string {
  // 绿是"交付了"的颜色。活还没回来就不是绿 —— 借"还差一步"那个黄。
  if (statusPending(panel)) return 'var(--warn)';
  return COLORS[statusOf(panel)];
}

export function statusLabel(panel: Panel): string {
  if (statusPending(panel)) {
    const n = awaitingCount(panel);
    const who = awaitingNames(panel);
    const tail = who.length ? `（${who.join('、')}${n > who.length ? ' 等' : ''}）` : '';
    return t('这一轮说完了，还差 {n} 件派出去的活没回来{tail}；齐了才算交付', { n, tail });
  }
  return LABELS[statusOf(panel)];
}

/**
 * 点点上挂的类名 —— "正在工作"要呼吸，其余静止。
 * 等活那一档叫 `st-awaiting`（**不呼吸**：它不是"在动"，是"停在这儿等"）。
 */
export function statusClass(panel: Panel): string {
  if (statusPending(panel)) return 'st-awaiting';
  return `st-${statusOf(panel)}`;
}
