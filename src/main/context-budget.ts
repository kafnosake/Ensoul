import type { ChatMessage, ModelConfig, Panel } from '../shared/types';
import { getLang } from '../shared/i18n';
import { isResidentTool, toolsForPanel, type ToolSpec } from './agent';
import { buildSystemPrompt } from './chat-core';
import type { ToolContext } from './plugins';
import { DEFAULT_CONTEXT_WINDOW, resolvePick } from './providers';
import { getRunCodeToolSpec } from './ptc';
import { estimateTextTokens } from './token-estimate';
import { planSurface, toolsDigest, type SurfacePlan } from './tool-surface';
import { imageDroppedMark, projectedToolResult } from './turn-history';

const HOT_COMPACT_RATIO = 0.8;
const COLD_COMPACT_RATIO = 0.25;
const RETAIN_RATIO = 0.16;
const COMPACT_HEADROOM_TOKENS = 65_536;
// 缓存 TTL 由服务商决定。仅在间隔明显较长时才按冷缓存提早压缩。
const CACHE_IDLE_MS = 2 * 24 * 60 * 60_000;
const SUMMARY_INPUT_MAX_CHARS = 300_000;
export const STEP_COMPACT_MAX = 4;

export function contextTokensOf(cfg: Pick<ModelConfig, 'contextWindow'>): number {
  const window = cfg.contextWindow;
  return typeof window === 'number' && Number.isFinite(window) && window > 0
    ? Math.floor(window)
    : DEFAULT_CONTEXT_WINDOW;
}

/** 轮首和轮中使用相同的阈值。小窗口最多保留半个窗口作为摘要与输出的余量。 */
export function compactLimits(
  cfg: Pick<ModelConfig, 'contextWindow'>, chat: readonly ChatMessage[], now = Date.now(),
): { windowTokens: number; compactAt: number } {
  const windowTokens = contextTokensOf(cfg);
  const headroom = Math.min(COMPACT_HEADROOM_TOKENS, Math.floor(windowTokens * 0.5));
  const lastAt = chat.slice(0, -1).reduce((latest, message) => Math.max(latest, message.createdAt || 0), 0);
  const ratio = now - (lastAt || now) > CACHE_IDLE_MS ? COLD_COMPACT_RATIO : HOT_COMPACT_RATIO;
  const compactAt = Math.max(1, Math.floor(Math.min(windowTokens * ratio, windowTokens - headroom)));
  return { windowTokens, compactAt };
}

export function retainContextTokens(windowTokens: number, force: boolean): number {
  return Math.floor(windowTokens * (force ? RETAIN_RATIO / 2 : RETAIN_RATIO));
}

export function capSummaryInput(text: string): string {
  if (text.length <= SUMMARY_INPUT_MAX_CHARS) return text;
  return `（更早的部分已在压缩前按 ${SUMMARY_INPUT_MAX_CHARS} 字符上限截断，先丢了最旧的信息）\n\n${text.slice(-SUMMARY_INPUT_MAX_CHARS)}`;
}

/** 鉴权和限流保留原错误。只有上下文或请求体超长才值得压缩重试。 */
export function isContextOverflow(err: any): boolean {
  const code = String(err?.code ?? err?.status ?? err?.statusCode ?? '').trim();
  const text = `${code} ${String(err?.message ?? err ?? '')}`.toLowerCase();
  if (!text.trim()) return false;
  if (/(^|\D)(401|403|429)(\D|$)|unauthori[sz]ed|forbidden|rate.?limit|too many requests|invalid api key|authentication/.test(text)) {
    return false;
  }
  return /context length|context_length_exceeded|maximum context|prompt is too long|too many tokens|input is too long|reduce the length|exceeds?.{0,64}(context|token)|token.{0,32}exceed|(^|\D)413(\D|$)|payload too large|request entity too large|body too large/.test(text);
}

/** 用于界面显示，不参与预算判定。 */
export const fmtTok = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1000)}K` : String(Math.round(n));

export const estTextTokens = (text: string | null | undefined): number =>
  estimateTextTokens(text?.length ?? 0, text ?? undefined);

interface MessageEstimate {
  body: string;
  imageMark: string;
  images: number;
  pruned: boolean;
  calls: { args: string; result: string }[];
  tokens: number;
}

// 消息和调用的对象可能原地修改。保存参与估算的字符串，不用长度或可变对象当身份。
const messageCache = new WeakMap<ChatMessage, MessageEstimate>();

function messageTokens(m: ChatMessage, pruned: boolean): number {
  if (!m || m.role === 'tool') return 0;
  const images = pruned || m.role !== 'user' ? 0 : (m.images?.length ?? 0);
  const body = m.sent ?? m.content ?? '';
  const imageMark = pruned && m.role === 'user' && m.images?.length ? imageDroppedMark(m.images) : '';
  const calls = m.toolCalls ?? [];
  const hit = messageCache.get(m);
  if (hit && hit.pruned === pruned && hit.images === images && hit.body === body && hit.imageMark === imageMark
    && hit.calls.length === calls.length
    && calls.every((call, i) => call.args === hit.calls[i].args && call.result === hit.calls[i].result)) {
    return hit.tokens;
  }
  let tokens = estTextTokens(imageMark ? body + imageMark : body) + images * 800;
  for (const call of calls) {
    tokens += estTextTokens(call.args) + estTextTokens(pruned ? projectedToolResult(call.result) : call.result) + 12;
  }
  tokens = Math.round(tokens);
  messageCache.set(m, { body, imageMark, images, pruned, calls: calls.map(({ args, result }) => ({ args, result })), tokens });
  return tokens;
}

/** 按实际发送的水位估算。图片占位与工具结果修剪沿用请求装配使用的投影。 */
export function estimateTokens(msgs: readonly ChatMessage[], from = 0, watermark = 0): number {
  return Math.round(msgs.reduce((sum, msg, i) => sum + messageTokens(msg, from + i < watermark), 0));
}

const wireCache = new WeakMap<Panel, SurfacePlan>();

/** 按面板复用请求声明面。同一轮在调用方保存计划，声明变更只影响之后生成的计划。 */
export function wirePlanOf(panel: Panel, all: ToolSpec[]): SurfacePlan {
  const scope = `${panel.kind}\u0001${(panel.tools ?? []).join(',')}`;
  const sig = `${getLang()}\u0001${scope}\u0001${toolsDigest(all, scope)}`;
  const cached = wireCache.get(panel);
  if (cached?.sig === sig) return cached;
  const plan = { ...planSurface({ all, isResident: isResidentTool, scope }), sig };
  wireCache.set(panel, plan);
  return plan;
}

export const ptcEnabled = (panel: Panel): boolean =>
  panel.spec?.ptcMode === true || process.env.ENSOUL_PTC === '1';

interface FixedEstimate {
  plan: SurfacePlan;
  own: string;
  summary: string;
  profile: string;
  toolTokens: number;
  tokens: number;
}

const fixedTokenCache = new WeakMap<Panel, FixedEstimate>();

/** 固定开销由系统提示、实际声明面和前情摘要构成。日期与工作区事实由消息历史计量。 */
export function fixedContextTokens(panel: Panel): number {
  try {
    const own = String(panel.spec?.systemPrompt ?? '');
    const summary = String(panel.compact?.summary ?? '');
    const profile = panel.noWorkspacePrompt ? 'employee' : panel.noDelegate && panel.derivedFrom ? 'delegated' : 'editor';
    // PTC 只有 run_code。走相同的声明计划缓存，语言和参数改动与原生工具一样处理。
    const plan = wirePlanOf(panel, ptcEnabled(panel) ? [getRunCodeToolSpec()] : toolsForPanel(panel));
    const hit = fixedTokenCache.get(panel);
    const samePlan = hit?.plan === plan;
    if (samePlan && hit.own === own && hit.summary === summary && hit.profile === profile) return hit.tokens;
    const toolTokens = samePlan ? hit.toolTokens : estTextTokens(JSON.stringify(plan.wire));
    const tokens = Math.round(
      estTextTokens(buildSystemPrompt(panel, plan.index))
      + toolTokens
      + estTextTokens(summary)
      + 16,
    );
    fixedTokenCache.set(panel, { plan, own, summary, profile, toolTokens, tokens });
    return tokens;
  } catch (error) {
    // 上下文数字掉一项也不能阻断工作区广播。
    console.error('[上下文] 固定开销估算失败（先按 0 算）：', error);
    return 0;
  }
}

function historyEnd(chat: readonly ChatMessage[], upTo: number, end?: number): number {
  return Math.max(upTo, Math.min(end ?? chat.length, chat.length));
}

/** end 为排他的历史下标。watermark 可预估尚未提交的修剪水位。 */
export function contextTokensOfPanel(panel: Panel, end?: number, watermark?: number): number {
  const chat = panel.chat ?? [];
  const upTo = panel.compact?.upTo ?? 0;
  const stop = historyEnd(chat, upTo, end);
  const wm = Math.max(upTo, watermark ?? (panel.compact?.prunedUpTo ?? 0));
  return fixedContextTokens(panel) + estimateTokens(chat.slice(upTo, stop), upTo, wm);
}

interface MeasuredContext {
  prompt: number;
  chatLen: number;
  upTo: number;
  prunedUpTo: number;
  pick: string;
}

interface ContextBudgetSource {
  panel(id: string): Panel | undefined;
  pickForPanel(id: string): string;
  modelForPanel(id: string): Pick<ModelConfig, 'contextWindow'>;
}

/** 记录供应商实测值，给界面和压缩决定使用同一个占用值。 */
export class ContextBudget {
  private readonly measured = new Map<string, MeasuredContext>();

  constructor(private readonly source: ContextBudgetSource) {}

  private setMeasurement(id: string, panel: Panel | undefined, prompt: number, pick: string): void {
    this.measured.set(id, {
      prompt, pick,
      chatLen: panel?.chat?.length ?? 0,
      upTo: panel?.compact?.upTo ?? 0,
      prunedUpTo: panel?.compact?.prunedUpTo ?? 0,
    });
  }

  record(id: string, prompt: number, pick: string): void {
    this.setMeasurement(id, this.source.panel(id), prompt, pick);
  }

  /** 供应商最后一次输入已经包含较早的响应，只补尚未发过的最后一段。 */
  finishResponse(panel: Panel, pick: string, content: string): void {
    const anchor = this.measured.get(panel.id);
    if (anchor) this.setMeasurement(panel.id, panel, anchor.prompt + Math.round(estTextTokens(content)), pick);
  }

  usedOf(id: string, end?: number): number {
    const panel = this.source.panel(id);
    if (panel) return this.usedByPanel(id, panel, end);
    this.measured.delete(id);
    return 0;
  }

  usageOf(id: string): { used: number; window: number } | null {
    const panel = this.source.panel(id);
    if (!panel) return null;
    const window = contextTokensOf(this.source.modelForPanel(id));
    return { used: this.usedByPanel(id, panel), window };
  }

  private usedByPanel(id: string, panel: Panel, end?: number): number {
    const guess = contextTokensOfPanel(panel, end);
    const measure = this.measured.get(id);
    if (!measure) return guess;
    const chat = panel.chat ?? [];
    const upTo = panel.compact?.upTo ?? 0;
    const prunedUpTo = panel.compact?.prunedUpTo ?? 0;
    // 模型或压缩水位变了，或对话被裁短时，上一次实测已不是同一份输入。
    if (measure.pick !== this.source.pickForPanel(id) || measure.upTo !== upTo || measure.prunedUpTo !== prunedUpTo) return guess;
    if (measure.chatLen > chat.length) return guess;
    const stop = historyEnd(chat, upTo, end);
    if (measure.chatLen >= stop) return Math.round(measure.prompt);
    return Math.round(measure.prompt + estimateTokens(chat.slice(measure.chatLen, stop), measure.chatLen, prunedUpTo));
  }
}

/** 插件可以推荐摘要模型。已删除或未配置密钥的推荐不覆盖原模型。 */
export function compactModelOf(
  picks: ((ctx: ToolContext | null) => string)[], ctx: ToolContext, fallback: ModelConfig,
): ModelConfig {
  for (const fn of picks) {
    let pick = '';
    try {
      pick = String(fn(ctx) ?? '').trim();
    } catch (error: any) {
      console.error('[插件] addCompactPick 出错：', error?.message ?? error);
      continue;
    }
    const config = pick ? resolvePick(pick) : null;
    if (config?.apiKey) return { ...config, think: fallback.think };
  }
  return fallback;
}
