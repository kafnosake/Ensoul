import { ENV_DEFAULT_PYTHON_ID, type EnvRawConfig } from './env-config';

/**
 * 「只摘一条解释器登记」的**纯合并**（不碰磁盘、不引 electron）—— 主进程用这一份。
 *
 * ── 它是为哪一件事写的 ────────────────────────────────────────────────
 *
 * `env:removePython` 一次干两件事：清盘、摘登记（写 env-config.json）。两件事会各自成功、
 * 各自失败 —— 从前它只回一个 `wrote:false`，界面只看 ok 与 disk，于是「目录清了、名单没摘」
 * 被当成全成功报了出去：用户重开设置发现解释器还在名单里、甚至还是当前激活项。
 *
 * 修这件事要单独一条「只写名单」的通道（`env:unregisterPython`），给用户只重试后一半。
 * 它的合并规则放在这里，是因为它必须与 `env:removePython` **逐字同一口径**：激活项回落
 * 只有一处真源，两条通道各写一份就是给以后埋一个"同一次删除、两种激活项"。
 *
 * 硬边界（写在函数说明里，因为它决定这个函数该怎么被用）：它只认那份配置对象，
 * **不认路径、不认目录** —— 「只摘登记」那条路径不许有任何机会碰到盘。
 */

/** 只摘登记的结果。`ok:false` = 这一笔没写成（配置一个字都不动）。 */
export type PythonUnregisterPlan =
  | { ok: true; next: EnvRawConfig; changed: boolean }
  | { ok: false; error: string };

/**
 * 在**主进程此刻那份**配置上只摘掉 `id` 这一条。
 *
 * 激活项回落口径与 `env:removePython` 一致：
 *   · 摘掉的正是激活项 → 落到剩下的第一条（没有剩下的就回 py-default）；
 *   · 激活项本来指向一条不存在的记录 → 也落到剩下的第一条。
 *
 * 名单里本来就没有这一条 → `changed:false`，**连激活项都不顺手动一下**
 * （一次没生效的重试不该悄悄改掉用户的选值）。
 */
export function planPythonUnregister(base: EnvRawConfig | null | undefined, id: string): PythonUnregisterPlan {
  const current: EnvRawConfig = base || {};
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: '这一条没有 id，没法只摘名单' };
  const list = Array.isArray(current.pythons) ? current.pythons : [];
  const kept = list.filter((p) => p.id !== key);
  if (kept.length === list.length) return { ok: true, next: current, changed: false };

  const active = current.activePythonId || ENV_DEFAULT_PYTHON_ID;
  const nextActive =
    active === key || !kept.some((p) => p.id === active) ? kept[0]?.id || ENV_DEFAULT_PYTHON_ID : active;
  return { ok: true, next: { ...current, pythons: kept, activePythonId: nextActive }, changed: true };
}
