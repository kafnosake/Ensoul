import type { PythonEnvironmentRef } from './types';

/**
 * 运行环境配置（`env-config.json`）的**定点合并**与**回执形状** —— 主进程和渲染层共用的那一份。
 *
 * ── 它修的是哪一件事 ────────────────────────────────────────────────
 *
 * 从前设置页的 `persistEnv` 是「先 get 整份 → 合一个字段 → 把整份旧快照 save 回去」：
 *
 *   ① 两处设置连着改（先换镜像、再切解释器）时，后一次保存带回去的是**读那份旧快照里
 *      的镜像**，于是先把前一次已经写盘的值改回去 —— 后写的盖前写的；
 *   ② 它压根不看保存回执：主进程写盘失败是**正常返回 `{ok:false,error}`**（不是 reject），
 *      前端 `try { await save } catch {}` 照样当成功，界面显示"已保存"而磁盘上没写进去。
 *
 * 所以这里只做两件事，都是纯函数（不碰磁盘、不引 electron，主进程与渲染层都能引）：
 *
 *   · `applyEnvPatch`：**只改 patch 里出现的键**，其余键取主进程**此刻**的真值。
 *     pythons 数组再细一层 —— `pythonUpsert` 增/改**一条**（按 id 或 path 命中就地改）、
 *     `pythonRemove` 删**一条**（按 id）；两项连改时各自只发自己那一条，不会互相整数组覆盖。
 *   · `envConfigView`：`env:get` 与保存回执共用的那五个字段（名字与默认值以 `env:get` 为准）。
 *
 * 回执形状一律是 `{ ok: true, config }` / `{ ok: false, code?, error? }` ——
 * 前端只认 `ok === true`，见 `src/renderer/shell/envPersist.ts` 的 `readEnvSaveReceipt`。
 */

/** `env:get` 的默认值（**改这里等于改 env:get 的契约**，别动） */
export const ENV_DEFAULT_MIRROR = 'tsinghua';
export const ENV_DEFAULT_PYTHON_ID = 'py-default';

/** 磁盘上那份配置（只有这几个键会被这一层碰；别的键原样留在文件里） */
export interface EnvRawConfig {
  mirror?: string;
  customPypi?: string;
  customNpm?: string;
  activePythonId?: string;
  pythons?: PythonEnvironmentRef[];
}

/** `env:get` 与保存回执里给界面看的**真值**（五个字段名一个都不能改） */
export interface EnvConfigView {
  mirror: string;
  customPypi: string;
  customNpm: string;
  activePythonId: string;
  pythons: PythonEnvironmentRef[];
}

/** 一次改动：**只有出现的键才会被写**，`undefined` 算"没提这一格" */
export interface EnvPatch {
  mirror?: string;
  customPypi?: string;
  customNpm?: string;
  activePythonId?: string;
  /** 整份列表 —— 只留给老调用方（`env:save` 那一路）；新前端一律用下面两条 */
  pythons?: PythonEnvironmentRef[];
  /** 增 / 改**一条**：按 id（其次 path）命中就就地改，没命中就追加 */
  pythonUpsert?: PythonEnvironmentRef;
  /** 删**一条**：按 id */
  pythonRemove?: string;
}

/** 保存回执。`ok:true` 一定带 `config`（写后真值，界面据此确认，不必再 GET 一次）。 */
export type EnvSaveCode =
  /** patch 形状不对（字段类型错 / 解释器记录不完整）—— 一笔都没写 */
  | 'invalid'
  /** 写盘失败（权限、磁盘满、rename 被顶回来…） */
  | 'write';

export interface EnvSaveReceipt {
  ok: boolean;
  /** 写后是否有变化；false 表示"本来就是这个值"，调用方不必当成失败 */
  changed?: boolean;
  /** ok 时：写后**真值** */
  config?: EnvConfigView;
  code?: EnvSaveCode;
  error?: string;
}

/** 磁盘配置 → 界面要的那五个字段（默认值与 `env:get` 逐字一致） */
export function envConfigView(raw: EnvRawConfig | null | undefined): EnvConfigView {
  const cfg = raw || {};
  return {
    mirror: cfg.mirror || ENV_DEFAULT_MIRROR,
    customPypi: cfg.customPypi || '',
    customNpm: cfg.customNpm || '',
    activePythonId: cfg.activePythonId || ENV_DEFAULT_PYTHON_ID,
    pythons: Array.isArray(cfg.pythons) ? cfg.pythons : [],
  };
}

const isRef = (v: unknown): v is PythonEnvironmentRef => {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && r.id.length > 0 && typeof r.path === 'string';
};

/**
 * 把调用方递来的东西收成一份合法 patch。
 *
 * 只认上面那七个键（多出来的键一律丢掉 —— 这一层不许顺手改 `migratedWorkspaces`
 * 这类跟自己无关的字段）；类型不对的格子也丢掉，而不是猜测性地转成字符串。
 * 一个有效键都没有 → null（调用方据此连 IPC 都不发）。
 */
export function normalizeEnvPatch(patch: unknown): EnvPatch | null {
  if (!patch || typeof patch !== 'object') return null;
  const src = patch as Record<string, unknown>;
  const out: EnvPatch = {};
  let touched = false;
  const str = (k: 'mirror' | 'customPypi' | 'customNpm') => {
    const v = src[k];
    if (typeof v !== 'string') return;
    out[k] = v;
    touched = true;
  };
  str('mirror');
  str('customPypi');
  str('customNpm');
  if (typeof src.activePythonId === 'string' && src.activePythonId.trim()) {
    out.activePythonId = src.activePythonId;
    touched = true;
  }
  if (Array.isArray(src.pythons)) {
    out.pythons = src.pythons.filter(isRef);
    touched = true;
  }
  if (isRef(src.pythonUpsert)) {
    out.pythonUpsert = src.pythonUpsert;
    touched = true;
  }
  if (typeof src.pythonRemove === 'string' && src.pythonRemove.trim()) {
    out.pythonRemove = src.pythonRemove;
    touched = true;
  }
  return touched ? out : null;
}

/** 合并的结果：`ok:false` = 这一笔没写（applied 一个字都不动） */
export type EnvPatchPlan =
  | { ok: true; next: EnvRawConfig; changed: boolean }
  | { ok: false; error: string };

/**
 * 在**主进程此刻那份**配置上只改 patch 点名的键。
 *
 * `changed: false` 用来省一次写盘：两次连点同一个值、或者轮询回写同样的值，都不该落盘
 * （落盘会让文件 mtime 跳、别的读者白惊一场）。
 */
export function applyEnvPatch(base: EnvRawConfig | null | undefined, patch: unknown): EnvPatchPlan {
  const current: EnvRawConfig = base || {};
  const send = normalizeEnvPatch(patch);
  if (!send) return { ok: true, next: current, changed: false };

  const next: EnvRawConfig = { ...current };
  let changed = false;
  const put = <K extends keyof EnvRawConfig>(key: K, value: EnvRawConfig[K]) => {
    if (next[key] === value) return;
    next[key] = value;
    changed = true;
  };

  if (send.mirror !== undefined) put('mirror', send.mirror);
  if (send.customPypi !== undefined) put('customPypi', send.customPypi);
  if (send.customNpm !== undefined) put('customNpm', send.customNpm);

  const listBefore: PythonEnvironmentRef[] = Array.isArray(current.pythons) ? current.pythons : [];
  let list: PythonEnvironmentRef[] = listBefore;
  let listTouched = false;
  if (send.pythons) {
    list = send.pythons.slice();
    listTouched = true;
  }
  if (send.pythonUpsert) {
    const rec = send.pythonUpsert;
    const at = list.findIndex((p) => p.id === rec.id || (p.path && rec.path && p.path === rec.path));
    list = list.slice();
    if (at >= 0) list[at] = { ...list[at], ...rec };
    else list.push(rec);
    listTouched = true;
  }
  if (send.pythonRemove) {
    const kept = list.filter((p) => p.id !== send.pythonRemove);
    if (kept.length !== list.length) {
      list = kept;
      listTouched = true;
    }
  }
  if (listTouched) {
    const before = JSON.stringify(listBefore);
    const after = JSON.stringify(list);
    if (before !== after) {
      next.pythons = list;
      changed = true;
    }
  }

  if (send.activePythonId !== undefined) {
    put('activePythonId', send.activePythonId);
  } else if (send.pythonRemove) {
    // 删掉的是当前激活那一项 → 落到剩下第一条（与 env:removePython 同一口径）
    const active = next.activePythonId || ENV_DEFAULT_PYTHON_ID;
    if (!list.some((p) => p.id === active)) put('activePythonId', list[0]?.id || ENV_DEFAULT_PYTHON_ID);
  }

  return { ok: true, next, changed };
}
