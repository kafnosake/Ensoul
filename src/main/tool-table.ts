/**
 * 执行侧的**工具登记表** —— 回答两个问题：这块面板的执行表换到第几版了、模型手上
 * 那份形状还是不是当前这一版。
 *
 * 为什么单开一份（而不是散在 index.ts 的闭包里）：它是**有状态的判定**（修订号、
 * 给出去过哪一版），关在闭包里就只能靠读源码相信它对，没法单测；而"参数改名了却
 * 照旧参数执行"这种事，恰恰是读源码读不出来的。
 *
 * 边界：声明面（真正发给模型的 tools）**一个字都不归它管** —— 那份仍然定一次、
 * 整轮冻结（见 tool-surface.ts 抬头）。这里只管"执行时按当前登记表现取，并且在
 * 动手之前核对模型手上的形状过没过期"。
 *
 * 一句话的规矩：**表每步现取，摘要按内容算，给出去哪一版记着，调用前先核对。**
 */

import type { ToolSpec } from './chat-core';
import { argsMismatch, toolDeclDigest } from './tool-surface';

/** 一次调用前的核对结论 */
export type DeclCheck =
  /** 手上那份就是当前这一版（或者压根没给它发过这张表 / 那张表已经不在表里了 —— 不判） */
  | { status: 'fresh' }
  /** 换过版，但这次参数**仍然满足**当前声明 → 照旧执行，只是记一笔 */
  | { status: 'compat'; fromRev: number; toRev: number }
  /** 换过版且参数对不上当前声明 → **不许执行**，让模型重新取表 */
  | { status: 'mismatch'; fromRev: number; toRev: number; reason: string };

export interface ToolLedger {
  /** 当前修订号：内容不变就永远是同一个号，内容一变就 +1（面板跨轮接着用） */
  rev(): number;
  /** 内容真变了：修订号 +1，返回新号 */
  bump(): number;
  /** 记下"交给模型的是这一版"（tool_find 给出回执时调） */
  markServed(tools: ToolSpec[], name: string): void;
  /** 执行前核对：模型手上的形状过期了没有 */
  check(tools: ToolSpec[], name: string, args: any): DeclCheck;
  /** 清掉"发出去过哪一版"的记录（面板重开 / /new 这类"从头开始"的场合） */
  forget(): void;
}

/**
 * 建一本账。`rev` 可以给初值（面板跨轮复用时把上一次的号接上）。
 *
 * 记的是**每张表最后一次交给模型时的声明摘要**，不是所有历史版本：执行只要知道
 * "它手上那份和现在这份是不是同一份"，多存没意义。
 */
export function createToolLedger(rev = 0): ToolLedger {
  let revision = Math.max(0, Math.floor(Number(rev) || 0));
  const served = new Map<string, { digest: string; rev: number }>();
  return {
    rev: () => revision,
    bump() {
      revision += 1;
      return revision;
    },
    markServed(tools, name) {
      const key = String(name ?? '').trim();
      if (!key) return;
      const hit = (tools ?? []).find((tool) => tool.function.name === key);
      if (!hit) return;
      served.set(key, { digest: toolDeclDigest(hit), rev: revision });
    },
    check(tools, name, args) {
      const key = String(name ?? '').trim();
      const gave = served.get(key);
      // 没给过表 = 模型是照声明面或索引里的参数名直接调的，不存在"旧形状"这回事
      if (!gave) return { status: 'fresh' };
      const now = (tools ?? []).find((tool) => tool.function.name === key);
      // 表里已经没有它了：交给下层那条"不在授权里"的正规报错，别在这儿抢着说话
      if (!now) return { status: 'fresh' };
      if (toolDeclDigest(now) === gave.digest) return { status: 'fresh' };
      const bad = argsMismatch(now, args);
      if (!bad) return { status: 'compat', fromRev: gave.rev, toRev: revision };
      return { status: 'mismatch', fromRev: gave.rev, toRev: revision, reason: bad };
    },
    forget() {
      served.clear();
    },
  };
}
