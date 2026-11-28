import { api } from '../core/api';
import { t } from '../core/i18n';
import type { Panel } from '../../shared/types';

/**
 * 悬浮面板（便签）的锁定状态 —— **一处真源、两条入口共用**。
 *
 * 锁定判据与写入口原本只有一个地方有：`FloatPanel.tsx` 里那一句
 * `const locked = f.locked !== false` 和 `setLocked()`。只有鼠标手势能碰到它，
 * 键盘 / 触屏用户没有任何入口。要在面板管理菜单里补一条「解锁悬浮面板」，
 * 就不能把这份逻辑抄第二遍 —— 抄一遍之后两边对"什么算锁着"、"失败怎么算"的判断
 * 迟早分叉，于是都收拢到这里。
 *
 * ══ 只认回执，不认"点了" ═══════════════════════════════════════════════
 *
 * `panel:moveFloat` 在主进程那侧对"没有悬浮字段的面板"是**静默 return**，
 * 而且 IPC 的返回值写死是 `true`。所以 `await api.panel.moveFloat(...)` 拿到了 true
 * 也不代表锁真的变了。这里做完之后**再回读一次工作区**，用 `float.locked` 的真值
 * 判定成没成 —— 和「env 配置保存 / 切换工作区」那几条是同一个口径：
 * 回执 + 同步真值才算数，失败一律带回原因，交给界面说人话。
 *
 * 失败**不改本地任何状态**：锁的显示态本来就来自 store（`f.locked !== false`），
 * 不许在这里乐观改它，否则"失败也弹回已解锁"就是最坏的那种假成功。
 */

/** 这块面板此刻是不是锁着（缺省 = 锁着：旧数据没有字段就是锁住） */
export function isFloatLocked(panel?: Panel | null): boolean {
  if (!panel?.float) return false;
  return panel.float.locked !== false;
}

/** 报错 → 人话。主进程 / IPC 抛出来的东西形状不定，别把 `[object Object]` 摆给用户 */
function whyOf(e: unknown): string {
  if (e instanceof Error) return (e.message || e.name || '').trim() || t('（主进程没给原因）');
  if (typeof e === 'string') return e.trim() || t('（主进程没给原因）');
  if (e && typeof e === 'object' && 'message' in e) {
    const m = String((e as { message?: unknown }).message ?? '').trim();
    if (m) return m;
  }
  return t('（主进程没给原因）');
}

export type FloatLockResult = { ok: true } | { ok: false; why: string };

/**
 * 把某一块悬浮面板的锁状态写下去，**回读核对过了才算成**。
 *
 * @param panelId 目标面板 id —— 只按它定位，绝不碰别块面板的锁（这里没有全局开关）。
 * @param locked  true = 锁上，false = 解开。
 */
export async function setFloatLocked(panelId: string, locked: boolean): Promise<FloatLockResult> {
  const id = String(panelId || '');
  if (!id) return { ok: false, why: t('没说是哪一块面板') };

  try {
    const sent = await api.panel.moveFloat(id, { locked });
    // 主进程回 false = 这一下落空了（面板不在了 / 通道没过），一样不许当成功
    if (sent === false) return { ok: false, why: t('主进程没有受理这次改动') };

    // 回读真值：界面上的锁到底变成什么样，以主进程存着的为准
    const ws = await api.workspace.get();
    const float = ws?.panels?.[id]?.float;
    if (!float) return { ok: false, why: t('这块面板已经不是悬浮面板了') };
    if ((float.locked !== false) !== locked) {
      return { ok: false, why: t('主进程存下来的还是原来的锁定状态') };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, why: whyOf(e) };
  }
}
