import { t } from '../../../shared/i18n';
import type { DockNode, DockTarget, Workspace } from '../../../shared/types';
import { isTabGroup } from '../../../shared/types';
import type { ChatQuote } from './types';

/**
 * 输入框的**搬运**：把还没发出去的一整份内容（草稿 + 图 + 引用）交到另一块**新面板**，
 * 源会话一个字节都不动。
 *
 * ── 为什么需要这样一个"中转匣子" ──────────────────────────────────────
 *
 * 新面板的 id 是**主进程**生成的（见 store.createPanel），界面上拿不到它，
 * 所以"先写草稿、再建面板"这条路走不通。而建完之后那条广播是**异步**的：
 * 它可能比 create 的回执先到，那时候新面板已经挂载完、初值早就读过了 ——
 * 只靠"挂载时读一次"会漏；只靠"事后派个事件"也会漏（面板还没挂载时没人听）。
 *
 * 所以两头都铺：
 *   · 建完先往匣子里放（`putHandoff`）—— 面板晚挂载时，挂载那一下自己去取；
 *   · 再派一个 `ensoul:composer-handoff` 事件 —— 面板已经挂载时，当场就取。
 *
 * 取件是**取走即删**（`takeHandoff`），两条路谁先跑到都只有一份，不会挂上两遍。
 *
 * 两份匣子分开存（草稿归 Composer、引用归 ChatDock）：它们本来就是两个组件
 * 各拿各的，合成一份的话先取的那一方会把另一方那份一起吞掉。
 */

/** 草稿那半份：文字 + 待发的图（跟 drafts.ts 里那份形状一致） */
export interface HandoffDraft {
  draft: string;
  shots: string[];
}

const draftBox = new Map<string, HandoffDraft>();
const quoteBox = new Map<string, ChatQuote[]>();

/** 投递：把草稿记到**目标面板**名下 */
export function putDraft(panelId: string, v: HandoffDraft) {
  draftBox.set(panelId, v);
}

/** 投递：把这几条引用记到**目标面板**名下（id 在这里重铸，免得跟源会话撞号） */
export function putQuotes(panelId: string, quotes: ChatQuote[]) {
  if (!quotes.length) return;
  quoteBox.set(
    panelId,
    quotes.map((q) => ({ ...q, id: 'q-' + Math.random().toString(36).slice(2, 9) })),
  );
}

/** 取件：草稿（谁先取谁得，取过就没了） */
export function takeDraft(panelId: string): HandoffDraft | null {
  const got = draftBox.get(panelId);
  if (!got) return null;
  draftBox.delete(panelId);
  return got;
}

/** 取件：引用（同上） */
export function takeQuotes(panelId: string): ChatQuote[] {
  const got = quoteBox.get(panelId);
  if (!got) return [];
  quoteBox.delete(panelId);
  return got;
}

/**
 * 这两份匣子里还有没有这个面板的东西 —— 派事件那一方靠它避免白发。
 *
 * 都空了就说明挂载那一刻已经取走了（面板挂得比回执早），不用再喊。
 */
export function hasPending(panelId: string): boolean {
  return draftBox.has(panelId) || quoteBox.has(panelId);
}

/**
 * 面板在**哪一组标签**里 —— 新面板就并进它这一组，而不是甩到第一组去。
 *
 * 主窗口与浮窗都要找：一块面板可能正被拎成浮窗在跑（那正是"会话很多轮了、
 * 不想动它"的典型场景），那时候它的归处是那扇浮窗里的那一组。
 * 找不到（面板不在任何树上，比如后台面板）就返回 undefined，让调用方落回缺省。
 */
export function targetBeside(ws: Workspace | null | undefined, panelId: string): DockTarget | undefined {
  if (!ws) return undefined;
  const findIn = (root: DockNode): string | null =>
    walkTabs(root).find((g) => g.panels.includes(panelId))?.id ?? null;
  const inMain = findIn(ws.layout);
  if (inMain) return { where: 'main', tabId: inMain, mode: 'center' };
  for (const w of ws.floating ?? []) {
    const hit = findIn(w.root);
    if (hit) return { where: 'floating', windowId: w.id, tabId: hit, mode: 'center' };
  }
  return undefined;
}

/**
 * 新面板叫什么 —— 从草稿身上取一句，取不到就给个中性的名字。
 *
 * 为什么不叫「新面板」：搬过来的这一块马上要在标签栏上跟源会话并排站着，
 * 两个都叫"新面板"就分不清哪个是搬出来的那份草稿。
 */
export function titleFor(draft: string): string {
  const first = draft.trim().split('\n').find((l) => l.trim());
  if (!first) return t('搬运过来的输入');
  const s = first.trim();
  return s.length > 18 ? `${s.slice(0, 18)}…` : s;
}

function walkTabs(node: DockNode): { id: string; panels: string[] }[] {
  if (isTabGroup(node)) return [node];
  return [...walkTabs(node.children[0]), ...walkTabs(node.children[1])];
}
