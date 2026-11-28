/**
 * 「应用到对话」的**一次原子提交** —— 图与说明要么一起进草稿，要么一起不进。
 *
 * ── 它修的是哪一件事 ────────────────────────────────────────────────
 *
 * 从前看图器等合成完，连派两条 window 事件（`ensoul:composer-shot` /
 * `ensoul:composer-quote`），两条都**没有回执**：谁收下了、收没收下，都没人回答。
 * 于是「已合成一张带批注的图，填进输入框等你确认」这句提示是**许愿**而不是事实 ——
 * 只进了图、只进了字、两样都落进早已换掉的草稿，用户看到的提示一模一样。
 *
 * ── 为什么要一张登记表，而不是各写各的 ──────────────────────────────
 *
 * 两样东西住在**两个组件**里（图在 Composer 的 `shots`，说明在 ChatDock 的 `quotes`，
 * 为什么拆两个匣子见那两处的注释），所以"一起追加"不可能由任何单方完成。
 * 这里就是那次提交的会合点：发起方拿一枚 opId 来认领；两侧各自报到（我这边能不能写）；
 * 两侧都就位才放行一次「落笔」信号；两侧落完笔再回一枚 ack 给发起方。
 *
 * ── 三道判据（缺一条就会重新长出原缺陷）──────────────────────────────
 *
 *   · **世代号**：每挂载 / 卸载一次 +1（关面板、切标签、拖成浮窗都是卸载重挂）。
 *     落笔前对号，对不上就不写 —— 合成的这几百毫秒里草稿换了，绝不写进新的那一份。
 *   · **拒收要说话**：那一侧这一刻写不进去（例如还在读刚拖进来的图），必须当场报到，
 *     不许默默吞掉 —— 吞掉就是"提示成功、实际只进了一半"。
 *   · **opId 幂等**：同一枚 opId 报第二次一律丢弃。连点两下、事件重放，都不会加两遍。
 *
 * 会话层没有**同步可读**的标识（历史会话的当前段存在插件写的那份文件里，界面 1.5 秒
 * 轮询一次 —— 拿它当落笔判据，等于用一个滞后的值去赌原子性）。所以这里只认
 * 面板 id + 草稿世代，不伪造一层会话 id，也不假装核对过会话。
 */

/** 这一次要进草稿的哪几样 */
export type AnnotPart = 'image' | 'quote';

/** 发起方领到的那一份请求 —— 原样跟着两条事件走，两侧都按它认领 */
export interface AnnotRequest {
  panelId: string;
  /** 这一次提交的号：两侧幂等、发起方认自己的回执，都靠它 */
  opId: string;
  /** 发起那一刻这份草稿的世代号（见文件头「三道判据」第一条） */
  gen: number;
  expected: AnnotPart[];
  url?: string;
  text?: string;
  count?: number;
}

/** 发起方 → 两侧：这次要往草稿里放什么 */
export const ANNOT_REQ = 'ensoul:composer-annotate';
/** 登记表 → 两侧：都就位了，现在落笔（两侧各写自己那一半） */
export const ANNOT_GO = 'ensoul:composer-annotate-go';
/** 登记表 → 发起方：这一趟的结局（唯一算数的成功信号） */
export const ANNOT_ACK = 'ensoul:composer-annotate-ack';

interface Slot {
  req: AnnotRequest;
  ready: Set<AnnotPart>;
  done: Set<AnnotPart>;
  /** 已经领到落笔权的那几样（每样只发一次，重复收到不会写第二遍） */
  claimed: Set<AnnotPart>;
  /** 放行信号只派一次 */
  goSent: boolean;
  settled: boolean;
}

/** 每块面板的草稿世代（真值，同步可读） */
const gens = new Map<string, number>();
let nextGeneration = 0;
/** 还没结算的那几条，按 opId 索引 */
const slots = new Map<string, Slot>();
/** 每块面板上**还没结算**的那一条 —— 连点就挡在这里，不许同一份批注提交两次 */
const openByPanel = new Map<string, string>();
/** 已经结算掉的那些（opId → 为什么结算）—— 只用来回答"重复报到"，不是账本 */
const settledOps = new Map<string, string>();
/** 上面那张表的容量上限：留最近这么多条就够分辨"重放 / 世代对不上" */
const SETTLED_KEEP = 200;
let opSeq = 0;

const bus = (): (Window & typeof globalThis) | null =>
  typeof window !== 'undefined' ? (window as Window & typeof globalThis) : null;

function emit(name: string, detail: unknown): void {
  const w = bus();
  if (!w) return;
  w.dispatchEvent(new CustomEvent(name, { detail }));
}

/** 这一块面板的草稿此刻是第几代（同步真值） */
export function annotGen(panelId: string): number {
  return gens.get(panelId) ?? 0;
}

function cancelPending(panelId: string): void {
  // 上一代还没结算的那一条：世代一变就当场回 nack，别让发起方干等到超时
  const openId = openByPanel.get(panelId);
  if (openId) settle(openId, false, 'stale');
}

/** 一份**新的**草稿身份（Composer 挂载时调用） */
export function enterAnnotDraft(panelId: string): number {
  const generation = ++nextGeneration;
  gens.set(panelId, generation);
  cancelPending(panelId);
  return generation;
}

/** 清理自己挂载的草稿。相同面板已经重挂时，旧输入框的卸载不能撤销新请求。 */
export function leaveAnnotDraft(panelId: string, generation = annotGen(panelId)): void {
  if (gens.get(panelId) !== generation) return;
  gens.delete(panelId);
  cancelPending(panelId);
}

/**
 * 领一份提交（发起方调）。返回 null = 这一次**没领到**：
 *   · 这块面板上还有一条没结算（连点两下的第二下）；
 *   · 两样都没给（没有什么可写的）。
 *
 * `gen` 由发起方在**合成之前**取好再传进来：合成要几百毫秒，那之间草稿完全可能
 * 换掉 —— 拿合成之后的世代号当判据，等于把「切了会话」整个漏掉。
 */
export function openAnnot(
  panelId: string,
  payload: { url?: string; text?: string; count?: number },
  gen?: number,
): AnnotRequest | null {
  if (openByPanel.get(panelId)) return null;
  const expected: AnnotPart[] = [];
  if (payload.url) expected.push('image');
  if (payload.text) expected.push('quote');
  if (!expected.length) return null;
  opSeq += 1;
  const req: AnnotRequest = {
    panelId,
    opId: `a-${Date.now()}-${opSeq}`,
    gen: typeof gen === 'number' ? gen : annotGen(panelId),
    expected,
    url: payload.url,
    text: payload.text,
    count: payload.count,
  };
  slots.set(req.opId, { req, ready: new Set(), done: new Set(), claimed: new Set(), goSent: false, settled: false });
  openByPanel.set(panelId, req.opId);
  return req;
}

/** 落笔时按 opId 取回那份请求（两侧的 go 处理要用） */
export function annotOf(opId: string | undefined | null): AnnotRequest | null {
  if (!opId) return null;
  return slots.get(opId)?.req ?? null;
}

/**
 * 一侧报到：**我这一半能不能写**。
 *
 * 返回 `'ready'` 表示记下了（两侧齐备时这里会派放行信号）；`'skip'` 表示这一次不含它那半；
 * `'dup'` 重复报到；`'stale'` 世代对不上（整条当场作废）；`'refused'` 那一侧给了拒收理由。
 */
export function readyAnnot(
  req: AnnotRequest,
  part: AnnotPart,
  refusal?: string,
): 'ready' | 'skip' | 'dup' | 'stale' | 'refused' | 'unknown' {
  const slot = req ? slots.get(req.opId) : undefined;
  if (!slot) {
    /**
     * 已经结算掉了：这时候还要**分得清**是"重复"还是"作废" ——
     * 两侧都可能迟到报到（重放、换代），一律回 unknown 就等于既不写也不说为什么。
     */
    const past = req ? settledOps.get(req.opId) : undefined;
    if (!past) return 'unknown';
    return past === 'stale' ? 'stale' : 'dup';
  }
  if (slot.settled) return 'dup';
  if (!slot.req.expected.includes(part)) return 'skip';
  if (annotGen(slot.req.panelId) !== slot.req.gen) {
    settle(slot.req.opId, false, 'stale');
    return 'stale';
  }
  if (refusal) {
    settle(slot.req.opId, false, refusal);
    return 'refused';
  }
  slot.ready.add(part);
  if (!slot.goSent && slot.req.expected.every((p) => slot.ready.has(p))) {
    slot.goSent = true;
    emit(ANNOT_GO, { opId: slot.req.opId, panelId: slot.req.panelId });
  }
  return 'ready';
}

/**
 * 领落笔权：`true` 才许写。**每一样每一条只发一次** —— go 事件重放、两侧各自
 * 重复收到同一条，都不会把同一张图 / 同一段说明加第二遍。
 */
export function claimAnnot(opId: string, part: AnnotPart): boolean {
  const slot = slots.get(opId);
  if (!slot || slot.settled) return false;
  if (!slot.req.expected.includes(part) || slot.claimed.has(part)) return false;
  slot.claimed.add(part);
  return true;
}

/** 一侧落完笔（写完那一半之后立刻调）。两侧都落了 → 回成功 ack */
export function doneAnnot(opId: string, part: AnnotPart, failure?: string): void {
  const slot = slots.get(opId);
  if (!slot || slot.settled) return;
  if (failure) {
    settle(opId, false, failure);
    return;
  }
  slot.done.add(part);
  if (slot.req.expected.every((p) => slot.done.has(p))) settle(opId, true, '');
}

/** 主动放弃（超时兜底用）：结算成失败并回 nack，免得这一块面板从此卡在"有一条没结算" */
export function abandonAnnot(opId: string, reason: string): void {
  settle(opId, false, reason || 'abandoned');
}

function settle(opId: string, ok: boolean, reason: string): void {
  const slot = slots.get(opId);
  if (!slot || slot.settled) return;
  slot.settled = true;
  slots.delete(opId);
  if (openByPanel.get(slot.req.panelId) === opId) openByPanel.delete(slot.req.panelId);
  /**
   * 结算之后**留一条结局**：迟到的报到（另一侧、重放的事件、换代的旧请求）靠它
   * 分得清"重复"和"世代对不上"，而不是一律回"不知道"—— 回不知道就等于既不写、
   * 也不说为什么，发起方只能等到超时。
   */
  settledOps.set(opId, reason || 'done');
  if (settledOps.size > SETTLED_KEEP) {
    const first = settledOps.keys().next();
    if (!first.done) settledOps.delete(first.value);
  }
  emit(ANNOT_ACK, { panelId: slot.req.panelId, opId, ok, reason });
}

/**
 * 等这一趟的结局（发起方调）。**先挂监听、再派请求** —— 两侧是同步处理的，
 * 反过来写就会在监听还没挂上时就已经回执完，然后一直等到超时。
 *
 * 超时**也算失败**（不许把"没回执"当成"大概成了"）：顺手把这一条结算掉，
 * 否则这块面板从此卡在"有一条没结算"，再也提交不了 —— 那比原缺陷更糟。
 */
export function waitAnnot(req: AnnotRequest, ms: number): Promise<{ ok: boolean; reason: string }> {
  return new Promise((resolve) => {
    const w = bus();
    let finished = false;
    let timer = 0;
    const finish = (r: { ok: boolean; reason: string }) => {
      if (finished) return;
      finished = true;
      if (w) w.removeEventListener(ANNOT_ACK, on);
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    const on = (ev: Event) => {
      const d = (ev as CustomEvent<{ opId?: string; ok?: boolean; reason?: string }>).detail;
      if (!d || d.opId !== req.opId) return;
      finish({ ok: Boolean(d.ok), reason: String(d.reason || '') });
    };
    if (!w) {
      abandonAnnot(req.opId, 'no-window');
      finish({ ok: false, reason: 'no-window' });
      return;
    }
    w.addEventListener(ANNOT_ACK, on);
    if (ms > 0) {
      timer = window.setTimeout(() => {
        abandonAnnot(req.opId, 'timeout');
        finish({ ok: false, reason: 'timeout' });
      }, ms);
    }
    // 监听已经挂好，现在派出去（两侧同步处理，回执直接打在 on 上）
    emit(ANNOT_REQ, req);
  });
}
