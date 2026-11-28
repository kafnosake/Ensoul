import * as fs from 'fs';
import * as path from 'path';
import { userDataPath } from './paths';
import type { ChatCost, TokenPrice } from '../shared/types';
import { readTextFile } from './chat-core';
import { keyOf as credentialOf, mergeIn as mergeCredentialKeys, withKeyChanges } from './credentials';
import { writeFileAtomicSync, withFileLockSync } from './atomic-write';
import { t } from '../shared/i18n';

/**
 * 模型提供方配置 —— 学 harness 那套结构（提供方 → 密钥 / 地址 / 模型目录），
 * 但存在自己的 **JSON** 里（`%APPDATA%\ensoul\providers.json`），不碰 yaml，
 * 也不去读 harness 的配置。两边各配各的，互不干扰。
 *
 * 前台看到的永远是脱敏版本（只有 hasKey），密钥只在主进程里流转。
 */

export interface ProviderModel {
  id: string;
  name: string;
  /**
   * 这个模型能吃多少 token（上下文窗口）。
   *
   * 为什么必须逐条填：压缩阈值按它算，而各家窗口差着几十倍（32K ~ 1M）。
   * 分母写死一个数的话，小窗口的模型还没压就先撞上 API 的"超长"，
   * 大窗口的模型则永远摸不到门槛、徒手按全价重发。没填就当 DEFAULT_CONTEXT_WINDOW。
   */
  contextWindow?: number;
  /**
   * 单价：元 / 百万 token，三档分开（命中缓存的输入 / 未命中的输入 / 输出）。
   * **没填就是算不了钱** —— 界面上那笔账会显示"未定价"，而不是拿个假数字充数。
   * 想加就在 `providers.json` 的模型里补 `price`。
   *
   * 有峰谷价的再加一段 `tiers`，写清每段起止（本机时区，起含止不含）：
   *   { "hit": 0.2, "miss": 2, "out": 8,
   *     "tiers": [{ "from": "00:30", "to": "08:30", "hit": 0.1, "miss": 1, "out": 4 }] }
   * 命中哪段用哪段，一段没命中就落回外层那三个数。
   */
  price?: TokenPrice;
}

export interface Provider {
  /** 唯一标识 */
  key: string;
  /** 界面上的名字 */
  label: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  /** 内置的不能删 */
  builtin?: boolean;
  models: ProviderModel[];
}

const FILE = () => userDataPath('providers.json');
export const providersPath = () => FILE();

/**
 * 常见提供方的预设，供"添加提供方"用（密钥一律留空，等用户填）。
 *
 * 单价只给**有把握**的那几档填了；没有可靠标价的先留空，
 * 界面上会显示"未定价"，而不是编一个数出来当真。
 */
export const PRESETS: Omit<Provider, 'apiKey'>[] = [
  {
    key: 'deepseek',
    label: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    builtin: true,
    models: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', contextWindow: 128_000, price: { hit: 0.2, miss: 2, out: 8 } },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', contextWindow: 128_000, price: { hit: 0.5, miss: 4, out: 16 } },
      { id: 'deepseek-v4-flash-vision-exp', name: 'DeepSeek-V4-Flash-Vision', contextWindow: 128_000 },
    ],
  },
  {
    key: 'openai',
    label: 'OpenAI',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-5', name: 'GPT-5' },
      { id: 'gpt-5-mini', name: 'GPT-5 mini' },
    ],
  },
  {
    key: 'moonshot',
    label: 'Moonshot',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: [{ id: 'kimi-k2-0905-preview', name: 'Kimi K2', contextWindow: 256_000 }],
  },
  {
    key: 'zhipu',
    label: t('智谱'),
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [{ id: 'glm-4.6', name: 'GLM-4.6', contextWindow: 200_000 }],
  },
  {
    key: 'dashscope',
    label: t('通义千问'),
    api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [{ id: 'qwen3-max', name: 'Qwen3-Max', contextWindow: 262_144 }],
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    models: [
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', contextWindow: 200_000 },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextWindow: 200_000 },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200_000 },
    ],
  },
];

let cache: Provider[] | null = null;
/** 这份缓存是照着**哪一份文件**算出来的（mtime+size）—— 文件动了就作废，见 load() */
let cacheStamp = '';

/**
 * 一个提供方的模型目录**必须永远是数组**。这条不变量有好几处默默依赖：
 * `catalog()` 把它原样发给前台、IPC 层 `p.models.map(...)` 再发一层、插件的
 * `api.models()` 照它画下拉。以前谁往中间塞一条 `models` 不是数组的
 * （手改文件、旧版本存的、别的插件直写 providers.json），`p.models.map` 就在
 * `setModelCatalog` 那个回调里**当场抛** —— 插件那边只看得见"模型清单是空的"，
 * 界面上只剩一个占位符（2026-09-30 这次就是这么坏的）。所以入口统一洗一遍，
 * 坏条目丢掉一颗不留。
 */
function normModels(raw: unknown): ProviderModel[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderModel[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const o = m as { id?: unknown; name?: unknown; price?: unknown; contextWindow?: unknown };
    const id = String(o.id ?? '').trim();
    if (!id) continue;
    const name = String(o.name ?? '').trim() || id;
    const ctx = Number(o.contextWindow);
    if (Number.isFinite(ctx) && ctx > 0) out.push({ id, name, contextWindow: Math.floor(ctx) });
    else out.push({ id, name });
    if (o.price && typeof o.price === 'object') out[out.length - 1].price = o.price as TokenPrice;
  }
  return out;
}

/** 一个提供方整条洗一遍：key 空的不认，models 一律是数组 */
function normProvider(raw: unknown): Provider | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const key = String(o.key ?? '').trim();
  if (!key) return null;
  return {
    key,
    label: String(o.label ?? '').trim() || key,
    api: String(o.api ?? '').trim() || 'openai-completions',
    baseUrl: String(o.baseUrl ?? '').trim(),
    apiKey: String(o.apiKey ?? ''),
    builtin: Boolean(o.builtin),
    models: normModels(o.models),
  };
}

/** 真的是现在这一刻的文件指纹 */
function fileStampNow(): string {
  try {
    const s = fs.statSync(FILE());
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

/**
 * 文件指纹（**1 秒 TTL**）：这个函数在 resolvePick/load 的热路径上，界面每次刷新模型名
 * 都要走一遍。以前每次都查 realpath 一样去 statSync —— 2026-11-07 的 IO 探针里，
 * 凭据那边同一套写法实测到 400 次/秒。外部改动晚 1 秒认出来没有代价。
 */
let stampCache = { at: 0, value: '' };

function fileStamp(): string {
  const now = Date.now();
  if (now - stampCache.at < 1000) return stampCache.value;
  stampCache = { at: now, value: fileStampNow() };
  return stampCache.value;
}

interface ProviderState {
  list: Provider[];
  removed: string[];
  legacy: Record<string, string>;
}

function defaults(): Provider[] {
  return PRESETS.filter(p => p.builtin).map(p => ({ ...p, apiKey: '' }));
}

function readProviderFile(): ProviderState {
  let raw: { version?: number; providers?: unknown; removed?: unknown } = { providers: [] };
  try {
    raw = JSON.parse(readTextFile(FILE()));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(t('提供方配置格式无效。'));
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!Array.isArray(raw?.providers)) throw new Error(t('提供方配置格式无效。'));
  const removed = Array.isArray(raw.removed) ? raw.removed.filter((k): k is string => typeof k === 'string') : [];
  const builtins = defaults().filter(p => !removed.includes(p.key));
  const list: Provider[] = [];
  const legacy: Record<string, string> = Object.create(null);
  for (const entry of raw.providers) {
    const p = normProvider(entry);
    if (!p) continue;
    if (p.apiKey) legacy[p.key] = p.apiKey;
    p.apiKey = '';
    const preset = builtins.find(b => b.key === p.key);
    if (preset) {
      p.builtin = true;
      if ((raw.version ?? 1) < 2) p.baseUrl ||= preset.baseUrl;
      // 旧配置未存目录才补预设。用户保存的空目录跨重启仍然是空的。
      if (!Array.isArray(entry.models)) p.models = preset.models;
      // v1 没有区分「缺旧版本预设单价」与「用户清空」。首次写 v2 后保留明确设置。
      if ((raw.version ?? 1) < 2) p.models = p.models.map(model => {
        const price = !model.price && preset.models.find(m => m.id === model.id)?.price;
        return price ? { ...model, price } : model;
      });
    }
    list.push(p);
  }
  list.push(...builtins.filter(p => !list.some(existing => existing.key === p.key)));
  return { list, removed, legacy };
}

function writeProviderFile({ list, removed }: ProviderState) {
  const providers = list.map(p => ({ ...p, apiKey: undefined }));
  writeFileAtomicSync(FILE(), JSON.stringify({ version: 2, providers, removed }, null, 2), { mode: 0o600 });
}

/** 热路径按指纹缓存目录。环境变量不在指纹里，每次取用时解析有效密钥。 */
export function load(): Provider[] {
  const stamp = fileStamp();
  if (cache && stamp === cacheStamp) {
    for (const p of cache) p.apiKey = credentialOf(p.key);
    return cache;
  }
  let state: ProviderState;
  try {
    state = readProviderFile();
  } catch (error) {
    console.error('[提供方] 读取失败，用默认：', error);
    return defaults();
  }
  let migrated = false;
  if (Object.keys(state.legacy).length) {
    try {
      // 等锁期间别的写者可能已更新目录。只迁移锁内重读的快照。
      withFileLockSync(FILE(), () => {
        state = readProviderFile();
        if (Object.keys(state.legacy).length) {
          mergeCredentialKeys(state.legacy);
          writeProviderFile(state);
        }
      });
      migrated = true;
    } catch (error) {
      console.error('[提供方] 洗掉明文密钥没成功，下次启动再试：', error);
      for (const p of state.list) p.apiKey = credentialOf(p.key) || state.legacy[p.key] || '';
      return state.list;
    }
  }
  for (const p of state.list) p.apiKey = credentialOf(p.key);
  cache = state.list;
  cacheStamp = migrated ? fileStampNow() : stamp;
  if (migrated) stampCache = { at: Date.now(), value: cacheStamp };
  return cache;
}

/** 在同一把写锁里重读和提交，显式输入的密钥与这次目录改动一起结算。 */
function editProviders(edit: (state: ProviderState) => Record<string, string>): Provider[] {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  withFileLockSync(FILE(), () => {
    const state = readProviderFile();
    if (Object.keys(state.legacy).length) mergeCredentialKeys(state.legacy);
    const keys = edit(state);
    withKeyChanges(keys, () => writeProviderFile(state));
    cache = null;
    stampCache = { at: 0, value: '' };
  });
  return load();
}

/** 替换整份目录。调用方从 load() 带回来的有效密钥可能仅来自环境变量。 */
export function save(list: Provider[]) {
  editProviders(state => {
    state.list = list.map(normProvider).filter((p): p is Provider => !!p);
    return Object.fromEntries(state.list.filter(p => p.apiKey && p.apiKey !== credentialOf(p.key)).map(p => [p.key, p.apiKey]));
  });
}

/** 单项保存只修改本次表单填写的密钥，空串保留现有凭据。 */
export function upsert(next: Provider) {
  const key = next.key?.trim() || `p-${Date.now().toString(36)}`;
  return editProviders(state => {
    const index = state.list.findIndex(p => p.key === key);
    const current = state.list[index];
    const wasRemoved = state.removed.includes(key);
    const p = normProvider({ ...current, ...next, key, builtin: current?.builtin ?? next.builtin })!;
    if (wasRemoved) {
      state.removed = state.removed.filter(k => k !== key);
      if (PRESETS.some(preset => preset.key === key)) p.builtin = true;
    }
    if (index < 0) state.list.push(p);
    else state.list[index] = p;
    return p.apiKey ? { [key]: p.apiKey } : {};
  });
}

export function remove(key: string) {
  return editProviders(state => {
    state.list = state.list.filter(p => p.key !== key);
    if (PRESETS.some(p => p.key === key && p.builtin) && !state.removed.includes(key)) state.removed.push(key);
    return { [key]: '' };
  });
}

/**
 * 问服务端自己有哪些模型（OpenAI 兼容的 GET /models），省得手抄模型 id。
 *
 * 密钥：表单里刚敲的优先，没敲就用已存的 —— 所以"只填密钥、还没保存"也能拉。
 * 地址：先按填的原样试 `/models`，不通用再补一层 `/v1`（有的只认带版本的那条）。
 */
export async function listModels(draft: { key: string; baseUrl?: string; apiKey?: string }): Promise<{
  models: ProviderModel[];
  error?: string;
}> {
  const saved = load().find((p) => p.key === draft?.key);
  const apiKey = (draft?.apiKey ?? '').trim() || saved?.apiKey || '';
  const raw = (draft?.baseUrl ?? '').trim() || saved?.baseUrl || '';
  const base = raw.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!base) return { models: [], error: t('先填 API 地址') };
  if (!apiKey) return { models: [], error: t('先填 API 密钥') };

  const roots = [base];
  if (!/\/v\d+$/.test(base)) roots.push(`${base}/v1`);

  let last = '';
  for (const root of roots) {
    try {
      const res = await fetch(`${root}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        last = `返回 ${res.status}`;
        continue;
      }
      const json: any = await res.json();
      const rows: any[] = Array.isArray(json)
        ? json
        : Array.isArray(json?.data)
          ? json.data
          : Array.isArray(json?.models)
            ? json.models
            : [];
      const models = rows
        .map((m) => (typeof m === 'string' ? { id: m, name: m } : { id: String(m?.id ?? ''), name: String(m?.name ?? m?.id ?? '') }))
        .filter((m) => m.id);
      if (!models.length) {
        last = t('这个地址没给出模型列表');
        continue;
      }
      return { models };
    } catch (e: any) {
      last = String(e?.message ?? e);
    }
  }
  return { models: [], error: last || t('拉取失败') };
}

export interface CatalogProvider {
  key: string;
  label: string;
  api: string;
  baseUrl: string;
  hasKey: boolean;
  builtin: boolean;
  models: ProviderModel[];
}

/** 给前台看的：没有密钥，只有"配没配"（单价是公开信息，照发） */
export function catalog(): CatalogProvider[] {
  return load().map((p) => ({
    key: p.key,
    label: p.label,
    api: p.api,
    baseUrl: p.baseUrl,
    hasKey: Boolean(p.apiKey),
    builtin: Boolean(p.builtin),
    models: p.models,
  }));
}

export function resolvePick(pick: string): { baseUrl: string; apiKey: string; model: string; provider: string; api: string } | null {
  const i = pick.indexOf('::');
  if (i < 0) return null;
  const key = pick.slice(0, i);
  const model = pick.slice(i + 2);
  const p = load().find((x) => x.key === key);
  if (!p || !model) return null;
  return { baseUrl: p.baseUrl, apiKey: p.apiKey, model, provider: p.key, api: p.api };
}

/** 模型条目没填 contextWindow 时的兜底窗口 —— 压缩阈值那个分母的最后一道保险 */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * 这个 pick 的上下文窗口（token）。条目没填就落回 DEFAULT_CONTEXT_WINDOW。
 *
 * 压缩阈值拿它当分母，**逐条模型生效**：同一台机器上换个模型，门槛就跟着换，
 * 不再是一个数管到底（32K 的短窗口模型和 1M 的长窗口模型共用一个分母，两边都是错的）。
 */
export function contextWindowOf(pick: string): number {
  const i = pick.indexOf('::');
  if (i < 0) return DEFAULT_CONTEXT_WINDOW;
  const p = load().find((x) => x.key === pick.slice(0, i));
  const n = p?.models.find((m) => m.id === pick.slice(i + 2))?.contextWindow;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CONTEXT_WINDOW;
}

/**
 * 按三档单价算这一轮实际花了多少。单价是"元 / 百万 token"，所以都要除以一百万。
 * 命中数偶尔会比输入总数还大（接口这么报过），先夹住，别算出负的未命中。
 */
export function costOf(price: TokenPrice, tokensIn: number, cacheHit: number, tokensOut: number): ChatCost {
  const hit = Math.max(0, Math.min(cacheHit, tokensIn));
  const miss = Math.max(0, tokensIn - hit);
  const per = 1_000_000;
  const c = {
    hit: (hit / per) * price.hit,
    miss: (miss / per) * price.miss,
    out: (Math.max(0, tokensOut) / per) * price.out,
  };
  return { ...c, total: c.hit + c.miss + c.out };
}

/** `HH:MM`（也认 `8`、`8:30`、`8：30`）→ 当天的第几分钟；写得不像时间就返回 null（这一段直接跳过） */
function minuteOf(s: string): number | null {
  const t = String(s ?? '')
    .trim()
    .replace(/[：.．。]/g, ':')
    .replace(/[点时]/g, ':')
    .replace(/^:+|:+$/g, '');
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(t) ?? /^(\d{2})(\d{2})$/.exec(t) ?? /^(\d)(\d{2})$/.exec(t) ?? /^(\d{1,2})$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = m[2] === undefined ? 0 : Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/**
 * 把"可能带分时段（峰谷）的单价"落成**一条实在的单价** —— 挑价就发生在这一步。
 *
 * 时间按**本机时区**算，起点含、终点不含；终点比起点小表示跨零点（22:00 → 02:00）。
 * 按数组顺序取**第一条**命中的段；没命中、没配 tiers、时间写得不成样子，
 * 一律落回外层那三个数。
 *
 * 返回的对象一定不带 tiers —— 它要原样写进消息快照，得是"这轮究竟按什么价算的"，
 * 不能让下游拿着价格表再自己解释一遍。
 */
export function resolvePrice(price: TokenPrice | null | undefined, at: number): TokenPrice | null {
  if (!price) return null;
  const base: TokenPrice = { hit: price.hit, miss: price.miss, out: price.out };
  if (!Array.isArray(price.tiers) || !price.tiers.length) return base;
  const d = new Date(at);
  const now = d.getHours() * 60 + d.getMinutes();
  for (const t of price.tiers) {
    const a = minuteOf(t.from);
    const b = minuteOf(t.to);
    if (a === null || b === null || a === b) continue;
    const inside = a < b ? now >= a && now < b : now >= a || now < b;
    if (inside) return { hit: t.hit, miss: t.miss, out: t.out };
  }
  return base;
}

/**
 * 选中项此刻的单价（已经按峰谷挑过段）。找不到（模型没配 price）就返回 null ——
 * 上层据此显示"未定价"，而不是按 0 元算出一个看着很美的假总价。
 *
 * 一轮只在开工时问一次：这一轮从头到尾都按开工那一刻的价算 ——
 * 跨了段的轮次按开工时刻归属，不会同一轮里前后半截两个价。
 */
export function priceOf(pick: string, at: number = Date.now()): TokenPrice | null {
  const i = pick.indexOf('::');
  if (i < 0) return null;
  const p = load().find((x) => x.key === pick.slice(0, i));
  return resolvePrice(p?.models.find((m) => m.id === pick.slice(i + 2))?.price, at);
}

export function describePick(pick: string) {
  const i = pick.indexOf('::');
  const key = i >= 0 ? pick.slice(0, i) : '';
  const mid = i >= 0 ? pick.slice(i + 2) : '';
  const p = load().find((x) => x.key === key);
  const m = p?.models.find((x) => x.id === mid);
  return { pick, provider: p?.label ?? '', name: m?.name ?? mid ?? '', hasKey: Boolean(p?.apiKey), price: m?.price ?? null };
}

/** 默认落点：第一个配了密钥的提供方的第一个模型，否则第一个提供方的第一个模型 */
export function fallbackPick(): string | null {
  const list = load();
  const withKey = list.find((p) => p.apiKey && p.models[0]);
  const p = withKey ?? list.find((x) => x.models[0]);
  return p?.models[0] ? `${p.key}::${p.models[0].id}` : null;
}
