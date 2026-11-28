/**
 * 排队条「改这句」的**提交判定** —— 从 Outbox.tsx 抽出来的一份纯逻辑：不碰界面、不引 i18n，
 * 所以能被 node 直接单测（见 scripts/test-outbox-edit.js）。
 *
 * ── 它修的是哪一种丢字 ───────────────────────────────────────────────
 *
 * 从前 Outbox 里回车与「存」两处都是：发一发 `queueEdit`，**紧接着** `setEditing(null)`。
 * 那等于把"发出去了"当成"存好了"。两种真事都会让刚改写的字掉地上：
 *   · 队首恰好开始发送，这一条已被移出队列 —— 主进程回「这条已经开始发送了」；
 *   · 保存请求本身失败 / IPC 拒绝 —— Promise 直接 rejected。
 * 而界面那时编辑框早已收起，看着像"已保存"。
 *
 * 现在**收不收编辑框只由这里的结论决定**（`saved` 才收）。判据只有一条：
 * 回执回来那一刻，原条目还在不在队里 —— 由调用方按主进程的最新排队答
 * （`stillQueued`）。所以不需要新的 IPC 通道，也不需要给回执加字段。
 *
 * ── 两种失败必须分开 ─────────────────────────────────────────────────
 *
 *   · 还在队里 → 这一条仍可改：文本与身份都留着，就地显示原因，再按一次「存」即可重试；
 *   · 已经不在了 → 编辑失去落点（编辑框会随条目一起消失）：把文本交还调用方保管
 *     （复制 / 放回输入框），**不自动重发、不自动新增任务**。
 */

/** 主进程 `chat:queueEdit` 的回执（沿用现有结构，不自造协议） */
export interface QueueEditReply {
  ok: boolean;
  error?: string;
}

export type EditSubmitOutcome =
  | { kind: 'saved' }
  | {
      kind: 'failed';
      /** 给用户看的原因（回执里的 error 原文，或异常原文） */
      reason: string;
      /** 原条目是否已离开队列 —— 决定"留着重试"还是"把字兜给用户" */
      detached: boolean;
    };

export interface EditSubmitCtx {
  /** 真正发出去的那一次调用（Outbox 里传 `() => api.chat.queueEdit(...)`） */
  save: () => Promise<QueueEditReply | null | undefined>;
  /**
   * 此刻原条目还在不在队里。**问主进程**，不是提交那一刻的快照：
   * 队首开始发送会把它移走，只看本地那份旧 render 是看不出来的。
   */
  stillQueued: () => boolean | Promise<boolean>;
  /** 异常整成一句话（Outbox 传 errText；单测里传自己的） */
  describeError: (e: unknown) => string;
  /** 两句话术由调用方给 —— 这份文件不引 i18n，才能被 node 直接跑 */
  texts: {
    /** Promise 被拒绝时的前缀 */
    rejected: string;
    /** 回执是 ok=false 又没带 error 时的兜底 */
    notOk: string;
  };
}

/** 异常 → 一句能读的话。`Error` / 字符串 / 别的东西都收得住。 */
export function errText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name || String(e);
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message?: unknown }).message);
  return String(e ?? '');
}

/**
 * 提交一条改写，返回结论。**从不抛异常**：拒绝与"返回了但 ok=false"都归成 failed，
 * 调用方只看结论 —— 于是不存在"catch 了却照样当成成功"的那条缝。
 */
export async function submitQueueEdit(ctx: EditSubmitCtx): Promise<EditSubmitOutcome> {
  const still = async (): Promise<boolean> => {
    try {
      return Boolean(await ctx.stillQueued());
    } catch {
      // 问不到队列（主进程没接住）就按"还在"处理：宁可让它留着能重试，也不急着把字甩给兜底
      return true;
    }
  };

  let reply: QueueEditReply | null | undefined;
  try {
    reply = await ctx.save();
  } catch (e) {
    // IPC 拒绝 / 通道异常：一样算失败，一个字节都不许丢
    return {
      kind: 'failed',
      reason: ctx.texts.rejected + ctx.describeError(e),
      detached: !(await still()),
    };
  }
  if (!reply?.ok) {
    /*
     * `ok=false` 有两来路：带 error（「这条已经开始发送了」）与不带（异常态）。
     * 两种都得当成失败 —— 只认"带 error 的那一种"就会把另一种读成"存好了"。
     */
    return {
      kind: 'failed',
      reason: reply?.error || ctx.texts.notOk,
      detached: !(await still()),
    };
  }
  return { kind: 'saved' };
}
