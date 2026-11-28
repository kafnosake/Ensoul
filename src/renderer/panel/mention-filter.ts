import type { DockNode, MentionTarget, Workspace } from '../../shared/types';
import { isTabGroup } from '../../shared/types';
import { matchScore, sortByScore } from '../ui/pinyin';

/**
 * `#` / `@` 两个触发键之后**筛谁、怎么排** —— 纯数据，不碰 React，单测直接啃它。
 *
 * ── 判据只有一条：按**人怎么念这个名字**找 ────────────────────────────────
 * 面板名、部门名、预设名都是人能叫出口的东西，所以三条路都要通：
 *   明文（标题/名字里那几个字）、全拼（`zujian`）、首字母（`zj`）。
 * 具体的打分见 `ui/pinyin.ts` 的 `matchScore`。
 *
 * ── 一条踩过的坑：**不许拿 id 去匹配** ──────────────────────────────
 * 面板的 id 是 `panel-mws4lvd1-1ec` 这种机器串，里面全是数字和连字符。
 * 从前它也算一路命中 —— 于是屏幕上敲 `1`、敲 `-`、敲 `@` 都能"筛"出一堆面板，
 * 而标题里根本没有那些字符。用户看到的是「`@` 打错一个字名单就关了，`#` 却怎么打都还在」。
 * 那不是功能，是 id 在替用户回答一个他没问过的问题。id 只用于**认人**（点中之后回传），
 * 不用于**筛人**。
 *
 * 反过来，筛选时**零命中就是零命中**（不拿"空名单"糊弄）：名单该关就关，
 * 空名单浮在输入框上只会挡视线（Composer 的 refOpen 就是照这个判的）。
 */

export interface PanelCandidate {
  id: string;
  title: string;
  kind: string;
  /** 就是用户此刻待着的这一块 */
  self: boolean;
  /** 它是不是这个标签组里当前露脸的那一页 */
  active: boolean;
}

/** 停靠树里所有面板（先序：跟标签栏上看到的顺序一致） */
function collect(node: DockNode | null | undefined, out: { id: string; active: boolean }[]): void {
  if (!node) return;
  if (isTabGroup(node)) {
    for (const id of node.panels) out.push({ id, active: node.active === id });
    return;
  }
  collect(node.children[0], out);
  collect(node.children[1], out);
}

/** 此刻真开着的那几块：主窗口的树 → 各个浮窗 → 挂件窗口 */
export function openPanels(ws: Workspace | null | undefined): { id: string; active: boolean }[] {
  if (!ws) return [];
  const out: { id: string; active: boolean }[] = [];
  collect(ws.layout, out);
  for (const f of ws.floating ?? []) collect(f.root, out);
  const seen = new Set(out.map((o) => o.id));
  const forEachWidget = (w: { panelId?: string } | undefined) => {
    if (!w?.panelId || seen.has(w.panelId)) return;
    seen.add(w.panelId);
    out.push({ id: w.panelId, active: false });
  };
  for (const w of ws.widgets ?? []) forEachWidget(w);
  return out;
}

/** 一条候选的分数：标题（和它的拼音）优先，种类次之 */
function panelScore(c: PanelCandidate, q: string): number {
  const byTitle = matchScore(c.title, q);
  if (byTitle) return byTitle * 4;
  return matchScore(c.kind, q);
}

/**
 * 敲完 `#` 之后那串字要筛出哪几块。
 *
 * 空查询就是全部 —— 刚敲下 # 那一刻，人要看的是"开了哪些"；
 * 有查询就按分数排，越像越靠前（同一个分数保持原有的"先开的在前"顺序）。
 */
export function panelCandidates(
  ws: Workspace | null | undefined,
  query: string,
  selfId: string,
): PanelCandidate[] {
  const list: PanelCandidate[] = openPanels(ws).map(({ id, active }) => {
    const p = ws?.panels?.[id];
    return {
      id,
      title: String(p?.title ?? '').trim(),
      kind: String(p?.kind ?? ''),
      self: id === selfId,
      active,
    };
  });
  const q = String(query ?? '').trim();
  if (!q) return list;
  const hit = list.filter((c) => panelScore(c, q) > 0);
  return sortByScore(hit, (c) => panelScore(c, q));
}

/**
 * `@` 那一路的一条候选分数：**名字**优先（这是人喊的那句话），说明与归属次之。
 *
 * 名字给足权重：`researcher` 打 `resc` 要稳稳排在一个说明里恰好含这串字母的部门前面。
 */
function agentScore(m: MentionTarget, q: string): number {
  const byName = matchScore(m.name, q);
  if (byName) return byName * 4;
  const byHint = matchScore(m.hint ?? '', q);
  const byGroup = matchScore(m.group ?? '', q);
  return Math.max(byHint, byGroup) * 2;
}

/**
 * 敲完 `@` 之后要筛出哪几个人。
 *
 * **空查询给全部** —— 人常常先敲 @ 再想"我叫谁"，得让他看见名单才知道有哪些。
 * 同样不拿 id 筛：预设的 id 虽然就是 `researcher` 这种名字，部门的 id 是中文部门名，
 * 但它们对"用户刚刚打的那串字"没有任何解释力，一致起来才不会两个键两套手感。
 */
export function agentCandidates(ws: Workspace | null | undefined, query: string): MentionTarget[] {
  const all = ws?.mentionables ?? [];
  const q = String(query ?? '').trim();
  if (!q) return all;
  const hit = all.filter((m) => agentScore(m, q) > 0);
  return sortByScore(hit, (m) => agentScore(m, q));
}
