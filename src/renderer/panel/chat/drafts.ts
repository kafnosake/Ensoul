/**
 * 每个面板**没发出去**的草稿（文字 + 粘好的图）—— 切标签、拖成浮窗、
 * 换窗口回来都还在。
 *
 * ── 为什么要单独有这么一份 ──────────────────────────────────────────
 *
 * 标签组里切面板时，PanelSurface 是 `key={active.id}`（见 DockTree.tsx）：
 * 换一个标签 = 旧组件卸载、新组件挂载。草稿原本躺在 ChatDock 的 useState 里，
 * 一卸载就归零 —— 打了一半的字、粘好的几张图，切过去看一眼回来就没了。
 *
 *   · 本窗内存（本文件）：给重挂的输入框提供同步的首次草稿，也兼容旧 preload。
 *   · 主进程内存（useDraftMedia）：接管图片和引用，支持同一个面板跨窗口移动。
 *   · 工作区（panel.draft）：定时同步文字，重启之后也还在。
 *
 * 待发图片和引用随当前应用进程保留。全量状态和 workspace.json 只保存文字草稿。
 *
 * ── 但「只留内存」不等于「永远留着」 ────────────────────────────────
 *
 * 面板**永久关闭**之后就再也没人读它那份了：图是 data URL，一张几百 KB，
 * 长时间开着软件 + 反复贴图不发送 + 反复开关会话，这些死掉的条目会一直挂在
 * 这个 Map 里，谁也回收不了（下面这个模块级 Map 活得比组件长得多）。
 *
 * 所以这里自己盯梢（见 watch）：某块面板**曾经活着、之后从 ws.panels 里没了**
 * = 真的关闭了（主进程 closePanel 的 delete 路径），把它那一整条删掉。
 *
 * 判据必须是「先见过它活着」：hidePanel（longFlow / 隐藏到后台）走的是另一条路，
 * 面板仍在 ws.panels 里（只是 hidden:true），所以不会被当成关闭；
 * 而首帧 cache 还是 null 的那一瞬，也不会把刚挂载面板的草稿误删。
 *
 * **不许改成「跟着 React 卸载就删」**：切标签、拖成浮窗、浮窗拖回，组件全是卸载重挂的，
 * 那样等于把这份文件存在的理由一笔勾销。
 */

import { api } from '../../core/api';
import { workspaceNow } from '../../core/useWorkspace';
import type { ChatQuote } from './types';
import { dropReads } from './attach-gate';

interface DraftValue {
  draft: string;
  shots: string[];
}

export interface DraftSync {
  observed: string;
  saved: string;
  updatedAt?: number;
}

const mem = new Map<string, DraftValue & { sync?: DraftSync }>();
const closingDrafts = new Map<string, () => string>();

export function watchClosingDraft(panelId: string, read: () => string): () => void {
  closingDrafts.set(panelId, read);
  return () => {
    if (closingDrafts.get(panelId) === read) closingDrafts.delete(panelId);
  };
}

export function readClosingDraft(panelId: string): string | undefined {
  return closingDrafts.get(panelId)?.();
}

interface FailedSubmit {
  draft: string;
  shots: string[];
  quoted: ChatQuote[];
}

// 失败回执可能在切走标签后到达，恢复项跟普通草稿一样归会话持有。
const quoteDrafts = new Map<string, ChatQuote[]>();
const failedSubmits = new Map<string, FailedSubmit>();
const failedSubmitListeners = new Set<() => void>();

export function readFailedSubmit(panelId: string): FailedSubmit | null {
  return failedSubmits.get(panelId) ?? null;
}

export function watchFailedSubmits(listener: () => void): () => void {
  failedSubmitListeners.add(listener);
  return () => { failedSubmitListeners.delete(listener); };
}

export function writeFailedSubmit(panelId: string, draft: FailedSubmit | null): void {
  if (draft) {
    if (!mem.has(panelId)) return; // 已永久关闭的会话不再接收迟到的失败稿
    failedSubmits.set(panelId, draft);
  } else if (!failedSubmits.delete(panelId)) {
    return;
  }
  for (const listener of failedSubmitListeners) listener();
}

/**
 * 「见过它活着」的记账，**按工作区分**：工作区路径 → 那块面板 id 的集合。
 *
 * 为什么要分工作区：广播里换工作区的那一发是把**整张面板表**换掉，
 * 上一个工作区的每一块都会"消失" —— 它们不是被关了，是这会儿不在。
 * 不分账的话，切过去再切回来，那批草稿就全被当成"关闭"清掉了。
 *
 * 写入草稿的那一刻就是最硬的证据：只有真的有草稿的面板才进这个集合，
 * 所以它是"待释放候选"名单，而不是"所有开过的面板"名单（后者本身就是另一种占内存）。
 */
const seenByWs = new Map<string, Set<string>>();
/** 此刻登记的属于哪个工作区（null = 还没收到过任何状态） */
let curWs: string | null = null;
/** 盯梢只接一次（渲染进程常驻，不拆） */
let watching = false;

/**
 * 盯住 ws.panels：**本工作区**里见过、现在没了 → 这块面板真被关掉了，释放它那份草稿。
 *
 * 判据必须是「先见过它活着」：hidePanel（longFlow / 隐藏到后台）走的是另一条路，
 * 面板仍在 ws.panels 里（只是 hidden:true），所以不会被当成关闭；
 * 首帧 cache 还是 null 的那一瞬也不会误删刚挂载面板的草稿。
 *
 * 为什么挂在模块级而不是某个组件里：关闭面板的那一发广播到来时，
 * 那一块的 Composer 已经在同一轮渲染里被摘掉了 —— 组件里的 effect 收不到这一次。
 */
function watch() {
  if (watching) return;
  watching = true;
  api.workspace.onState((s) => {
    // 没有面板表 = 这份状态不完整（不该发生，但漏一次就是"全被当成关闭"），一律不动账
    if (!s || !s.panels) return;
    const key = s.workspace ?? '';
    if (curWs === null) {
      curWs = key;
      // 第一发广播之前写的草稿不知道自己属于哪个工作区 —— 那会儿这台渲染进程只在跑这一个
      const orphans = seenByWs.get('');
      if (orphans) {
        seenByWs.delete('');
        const dest = seenByWs.get(key) ?? new Set<string>();
        for (const id of orphans) dest.add(id);
        seenByWs.set(key, dest);
      }
    }
    const live = new Set(Object.keys(s.panels));
    const seen = seenByWs.get(key) ?? new Set<string>();
    for (const id of [...seen]) {
      if (live.has(id)) continue;
      seen.delete(id);
      mem.delete(id);
      quoteDrafts.delete(id);
      dropReads(id);
      writeFailedSubmit(id, null);
    }
    curWs = key;
  });
}

/** 这个面板存着的草稿；没打过字就是 undefined */
export function readDraft(panelId: string) {
  return mem.get(panelId);
}

function trackDraft(panelId: string) {
  watch();
  if (curWs === null) curWs = workspaceNow()?.workspace ?? null;
  const key = curWs ?? '';
  const seen = seenByWs.get(key) ?? new Set<string>();
  seen.add(panelId);
  seenByWs.set(key, seen);
}

export function readDraftQuotes(panelId: string): ChatQuote[] {
  return quoteDrafts.get(panelId) ?? [];
}

export function writeDraftQuotes(panelId: string, quotes: ChatQuote[]): void {
  if (quotes.length) {
    trackDraft(panelId);
    quoteDrafts.set(panelId, quotes);
  } else {
    quoteDrafts.delete(panelId);
  }
}

/** 每次改动都写一次（内存，同步，不落盘） */
export function writeDraft(panelId: string, v: DraftValue, sync = mem.get(panelId)?.sync) {
  trackDraft(panelId);
  mem.set(panelId, { ...v, sync });
}

/**
 * 这块面板**真的没了** —— 把它那一整条（文字 + 图 data URL）从内存里删掉。
 * 只针对一块面板；没有、已经删过都是无事发生（幂等）。
 */
export function dropDraft(panelId: string) {
  for (const seen of seenByWs.values()) seen.delete(panelId);
  mem.delete(panelId);
  quoteDrafts.delete(panelId);
  dropReads(panelId);
  writeFailedSubmit(panelId, null);
}
