import * as fs from 'fs';
import type { AgentUsage } from './chat-core';
import { userDataPath } from './paths';
import { PrefixTracker, type PrefixSegments } from './prefix-guard';

type AuditBreak = { at: string; detail: string; tailTokens: number; seq: number };

const AUDIT_MIN_PROMPT = 2000;
const LAST_PREFIX_KEEP = 6;
const prefixes = new Map<string, PrefixSegments>();
let auditRounds = 0;

const pct4 = (n: number): number => Math.round(n * 10000) / 10000;

function appendAudit(line: Record<string, unknown>): void {
  try {
    fs.appendFileSync(userDataPath('cache-audit.jsonl'), JSON.stringify(line) + '\n');
  } catch {
    // 诊断文件不可写时，对话与内存账照常结算。
  }
}

export function forgetTurnPrefix(panelId: string): void {
  prefixes.delete(panelId);
}

function rememberPrefix(panelId: string, segments: PrefixSegments | null): void {
  if (!segments) return;
  prefixes.delete(panelId);
  prefixes.set(panelId, segments);
  if (prefixes.size > LAST_PREFIX_KEEP) {
    const oldest = prefixes.keys().next().value;
    if (oldest !== undefined) prefixes.delete(oldest);
  }
}

/** 每轮累计模型已报告的用量。审计的逐次行和轮末行共享同一个 2,000 输入 token 门槛。 */
export class TurnUsage {
  private readonly usage: AgentUsage = { prompt: 0, completion: 0, total: 0, cacheHit: 0 };
  private readonly audited = { requests: 0, prompt: 0, hit: 0, out: 0 };
  private readonly prefix: PrefixTracker;
  private readonly turn: string;
  private pendingBreak: AuditBreak | null = null;

  constructor(private readonly panelId: string, runId: string) {
    this.turn = panelId + '@' + runId;
    this.prefix = new PrefixTracker({
      baseline: prefixes.get(panelId),
      onBreak: ({ at, detail, tailTokens, seq }) => {
        this.pendingBreak ??= { at, detail, tailTokens: Math.round(tailTokens), seq };
      },
    });
  }

  get tokens(): Readonly<AgentUsage> { return this.usage; }
  get prefixBreaks(): number { return this.prefix.breaks; }
  get brokenTokens(): number { return this.prefix.brokenTokens; }

  observe(body: unknown): void {
    this.prefix.observe(body);
    rememberPrefix(this.panelId, this.prefix.snapshot());
  }

  /** 开始重跑时，保留既有用量和前缀基线，清掉失败请求未结算的断点。 */
  beginAttempt(): void {
    this.pendingBreak = null;
  }

  record(call: AgentUsage | null): void {
    const brk = this.pendingBreak;
    this.pendingBreak = null;
    if (!call) return;
    const { prompt, completion: out, total, cacheHit } = call;
    this.usage.prompt += prompt;
    this.usage.completion += out;
    this.usage.total += total;
    this.usage.cacheHit += cacheHit;

    if (prompt < AUDIT_MIN_PROMPT) return;
    const hit = Math.max(0, Math.min(prompt, cacheHit));
    const rate = hit / prompt;
    this.audited.requests += 1;
    this.audited.prompt += prompt;
    this.audited.hit += hit;
    this.audited.out += out;
    appendAudit({
      kind: 'round',
      at: Date.now(),
      n: ++auditRounds,
      panel: this.panelId,
      turn: this.turn,
      req: this.audited.requests,
      prompt,
      hit,
      miss: prompt - hit,
      out,
      hitRate: pct4(rate),
      turnHitRate: pct4(this.audited.hit / this.audited.prompt),
      ...(brk ? { break: brk } : {}),
      ...(prompt > 40_000 && rate < 0.9 ? { warn: 'prefix-break?' } : {}),
    });
  }

  finish(): void {
    const { requests, prompt, hit, out } = this.audited;
    if (!requests) return;
    appendAudit({
      kind: 'turn',
      at: Date.now(),
      panel: this.panelId,
      turn: this.turn,
      reqs: requests,
      prompt,
      hit,
      miss: prompt - hit,
      out,
      hitRate: pct4(hit / prompt),
      breaks: this.prefixBreaks,
      brokenTokens: this.brokenTokens,
    });
  }
}
