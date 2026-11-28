import type { DockNode, DockSplit, DockTarget, TabGroup, WorkspaceFull } from '../shared/types';
import { isSplit, isTabGroup } from '../shared/types';

/**
 * 停靠树的纯函数层。
 *
 * 所有操作都返回新树（结构共享），不碰窗口、不碰磁盘。
 * "拖到某处"在数据上只有两种结果：
 *   · mode = center        → 面板加进那个标签组
 *   · mode = 四边之一      → 在那个标签组旁边切出一个新的标签组，面板放进去
 */

let seq = 0;
export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export const makeTabGroup = (id = newId('tabs'), panels: string[] = []): TabGroup => ({
  type: 'tabs',
  id,
  panels,
  active: panels[panels.length - 1] ?? null,
});

/** 按先序取出所有标签组 */
export function tabGroupsOf(node: DockNode): TabGroup[] {
  if (isTabGroup(node)) return [node];
  return [...tabGroupsOf(node.children[0]), ...tabGroupsOf(node.children[1])];
}

function findTab(node: DockNode, matches: (tab: TabGroup) => boolean): TabGroup | null {
  if (isTabGroup(node)) return matches(node) ? node : null;
  return findTab(node.children[0], matches) ?? findTab(node.children[1], matches);
}

export function tabById(node: DockNode, tabId: string): TabGroup | null {
  return findTab(node, tab => tab.id === tabId);
}

export function firstTabGroup(node: DockNode): TabGroup {
  return isTabGroup(node) ? node : firstTabGroup(node.children[0]);
}

/** 面板落在哪个标签组里 */
export function tabOfPanel(node: DockNode, panelId: string): TabGroup | null {
  return findTab(node, tab => tab.panels.includes(panelId));
}

function mapTabs(node: DockNode, fn: (t: TabGroup) => TabGroup): DockNode {
  if (isTabGroup(node)) return fn(node);
  const [left, right] = node.children;
  const a = mapTabs(left, fn);
  const b = mapTabs(right, fn);
  return a === left && b === right ? node : { ...node, children: [a, b] };
}

/** 组的 active 要跟着面板的来去走 */
function withActive(t: TabGroup, panels: string[], prefer?: string): TabGroup {
  const active =
    prefer && panels.includes(prefer)
      ? prefer
      : t.active && panels.includes(t.active)
        ? t.active
        : (panels[panels.length - 1] ?? null);
  return { ...t, panels, active };
}

export function insertPanel(node: DockNode, tabId: string, panelId: string, index?: number): DockNode {
  return mapTabs(node, (t) => {
    if (t.id !== tabId) return t;
    const panels = t.panels.filter((p) => p !== panelId);
    const at = index === undefined ? panels.length : Math.max(0, Math.min(index, panels.length));
    panels.splice(at, 0, panelId);
    return withActive(t, panels, panelId);
  });
}

/** 整组合并时，当前标签和面板次序随源组一起移动。 */
export function mergeTabGroup(root: DockNode, tabId: string, moving: TabGroup): DockNode {
  const moved = new Set(moving.panels);
  return mapTabs(root, (tab) => tab.id === tabId
    ? withActive(tab, [...tab.panels.filter((id) => !moved.has(id)), ...moving.panels], moving.active ?? undefined)
    : tab);
}

export function removePanel(node: DockNode, panelId: string): DockNode {
  return mapTabs(node, (tab) => {
    const index = tab.panels.indexOf(panelId);
    if (index < 0) return tab;
    const panels = tab.panels.filter((id) => id !== panelId);
    const neighbor = tab.active === panelId ? panels[Math.min(index, panels.length - 1)] : undefined;
    return withActive(tab, panels, neighbor);
  });
}

/** 同组内往后挪时，索引要补掉自己占的那一格 */
export function movePanel(node: DockNode, panelId: string, tabId: string, index?: number): DockNode {
  let at = index;
  if (at !== undefined) {
    const from = tabOfPanel(node, panelId);
    const self = from?.panels.indexOf(panelId) ?? -1;
    if (from?.id === tabId && self >= 0 && self < at) at -= 1;
  }
  return insertPanel(removePanel(node, panelId), tabId, panelId, at);
}

/** 在某个标签组旁边切出一块新区域（新区域的标签组 id 由调用方给，便于随后放入面板） */
export function splitTabGroup(
  node: DockNode,
  tabId: string,
  side: Exclude<DockTarget['mode'], 'center' | 'tabs'>,
  newTabId = newId('tabs'),
): DockNode {
  const direction: DockSplit['direction'] = side === 'left' || side === 'right' ? 'row' : 'column';
  const before = side === 'left' || side === 'top';
  const walk = (n: DockNode): DockNode => {
    if (isTabGroup(n)) {
      if (n.id !== tabId) return n;
      const fresh = makeTabGroup(newTabId);
      return {
        type: 'split',
        id: newId('split'),
        direction,
        ratio: 0.5,
        children: before ? [fresh, n] : [n, fresh],
      };
    }
    return { ...n, children: [walk(n.children[0]), walk(n.children[1])] };
  };
  return walk(node);
}

/**
 * 在**整棵树的最外层**并一块 —— 这就是「侧窗」。
 *
 * 和 insertNodeBeside 的区别：那个是「在某一块旁边」，树里已经分了几块
 * 就在那一块上再切一刀；这个不管里面长什么样，直接在根上把整扇窗口一分为二。
 * ratio 0.5 = 和窗口里原有的面板**均等**分隔 —— 这正是侧窗要的形状。
 */
export function insertRootBeside(
  node: DockNode,
  side: Exclude<DockTarget['mode'], 'center' | 'tabs'>,
  moving: DockNode,
): DockNode {
  const direction: DockSplit['direction'] = side === 'left' || side === 'right' ? 'row' : 'column';
  const before = side === 'left' || side === 'top';
  return {
    type: 'split',
    id: newId('split'),
    direction,
    ratio: 0.5,
    children: before ? [moving, node] : [node, moving],
  };
}

export function setRatio(node: DockNode, splitId: string, ratio: number): DockNode {
  if (isTabGroup(node)) return node;
  if (node.id === splitId) return { ...node, ratio: Math.max(0.08, Math.min(0.92, ratio)) };
  return { ...node, children: [setRatio(node.children[0], splitId, ratio), setRatio(node.children[1], splitId, ratio)] };
}

/** 关掉一个标签组：父切分折叠成兄弟。根组不消失，只清空 */
export function closeTabGroup(node: DockNode, tabId: string): DockNode {
  if (isTabGroup(node)) return node.id === tabId ? makeTabGroup(node.id) : node;
  const [a, b] = node.children;
  if (isTabGroup(a) && a.id === tabId) return b;
  if (isTabGroup(b) && b.id === tabId) return a;
  return { ...node, children: [closeTabGroup(a, tabId), closeTabGroup(b, tabId)] };
}

/**
 * 收掉空标签组：面板被移走 / 关掉之后，空壳不该留在屏幕上占地方。
 * 整棵树都空时保留一个空组，主窗口才不至于没有落脚点。
 */
export function pruneEmptyTabs(node: DockNode): DockNode {
  const walk = (n: DockNode): { node: DockNode; empty: boolean } => {
    if (isTabGroup(n)) return { node: n, empty: n.panels.length === 0 };
    const a = walk(n.children[0]);
    const b = walk(n.children[1]);
    if (a.empty && b.empty) return { node: a.node, empty: true };
    if (a.empty) return { node: b.node, empty: false };
    if (b.empty) return { node: a.node, empty: false };
    return { node: { ...n, children: [a.node, b.node] }, empty: false };
  };
  return walk(node).node;
}

/**
 * 把**面板表里已经没有的 id**从树上摘掉（读盘后必须跑一次）。
 * 按遍历顺序只保留同一 id 的第一个标签。主窗和浮窗读盘时共用 seen，把去重范围扩到所有窗口。
 *
 * 哪种情况会留下这种 id：不留痕会话在 load 里按规矩被丢弃（面板对象不进来），
 * 但停靠树是原样读回来的，里面还留着它的格子；插件 / 旧版本留下的死引用同理。
 *
 * 为什么非清不可：渲染层是照着 `panels` 数组下标画标签的，没有面板对象的那几格会被跳过。
 * 于是"数组第几格"和"第几个看得见的标签"从此差出一段 —— 拖标签排序时插入线整段偏左、
 * 正好落在空格子上时什么都不画（看着就是"拖到这儿没反应"），松手的落点也跟着错。
 */
export function pruneMissingPanels(node: DockNode, alive: Set<string>, seen = new Set<string>()): DockNode {
  const walk = (n: DockNode): DockNode => {
    if (isTabGroup(n)) {
      const panels = n.panels.filter((id) => {
        if (!alive.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      return panels.length === n.panels.length ? n : withActive(n, panels);
    }
    return { ...n, children: [walk(n.children[0]), walk(n.children[1])] };
  };
  return walk(node);
}

// ---------------------------------------------------------------- 跨宿主（主窗口 ↔ 浮窗）

export function findPanel(
  ws: Pick<WorkspaceFull, 'layout' | 'floating'>,
  panelId: string,
): { where: 'main'; tab: TabGroup } | { where: 'floating'; windowId: string; tab: TabGroup } | null {
  const inMain = tabOfPanel(ws.layout, panelId);
  if (inMain) return { where: 'main', tab: inMain };
  for (const win of ws.floating) {
    const tab = tabOfPanel(win.root, panelId);
    if (tab) return { where: 'floating', windowId: win.id, tab };
  }
  return null;
}

/** 只改包含目标标签的分支。重复选中不算布局变更。 */
export function activatePanel(ws: WorkspaceFull, id: string): WorkspaceFull {
  const at = findPanel(ws, id);
  if (!at || at.tab.active === id) return ws;
  const select = (tab: TabGroup) => tab === at.tab ? { ...tab, active: id } : tab;
  if (at.where === 'main') return { ...ws, layout: mapTabs(ws.layout, select) };
  return { ...ws, floating: ws.floating.map(win =>
    win.id === at.windowId ? { ...win, root: mapTabs(win.root, select) } : win) };
}

export interface ClosedTabPlacement {
  tabId: string;
  windowId?: string;
  index: number;
  previous?: string;
  next?: string;
}

export function closedTabPlacement(ws: WorkspaceFull, panelId: string): ClosedTabPlacement | undefined {
  const at = findPanel(ws, panelId);
  if (!at) return;
  const index = at.tab.panels.indexOf(panelId);
  return {
    tabId: at.tab.id,
    windowId: at.where === 'floating' ? at.windowId : undefined,
    index,
    previous: at.tab.panels[index - 1],
    next: at.tab.panels[index + 1],
  };
}

/** 原标签组可以随拖放换窗；组已消失时才退回源窗口或主窗口。 */
export function placeClosedPanel(ws: WorkspaceFull, panelId: string, placement?: ClosedTabPlacement): WorkspaceFull {
  const originalWindow = ws.floating.find((win) => win.id === placement?.windowId);
  const originalRoot = originalWindow?.root ?? ws.layout;
  let window = originalWindow;
  let tab = placement ? tabById(originalRoot, placement.tabId) : null;
  if (placement && !tab) {
    const movedToMain = tabById(ws.layout, placement.tabId);
    const movedToWindow = movedToMain ? undefined : ws.floating.find((win) => tabById(win.root, placement.tabId));
    if (movedToMain || movedToWindow) {
      window = movedToWindow;
      tab = movedToMain ?? tabById(movedToWindow!.root, placement.tabId);
    }
  }

  const tabId = tab?.id ?? firstTabGroup(originalRoot).id;
  const target: DockTarget = window
    ? { where: 'floating', windowId: window.id, tabId, mode: 'center' }
    : { where: 'main', tabId, mode: 'center' };
  let index: number | undefined;
  if (tab && placement) {
    const beforeNext = placement.next === undefined ? -1 : tab.panels.indexOf(placement.next);
    const afterPrevious = placement.previous === undefined ? -1 : tab.panels.indexOf(placement.previous);
    if (beforeNext >= 0) index = beforeNext;
    else if (afterPrevious >= 0) index = afterPrevious + 1;
    else if (Number.isSafeInteger(placement.index)) index = placement.index;
  }
  return dockPanel(ws, panelId, target, index);
}

/** 把一个面板摘出它所在的树 */
export function removeEverywhere(ws: WorkspaceFull, panelId: string): WorkspaceFull {
  return {
    ...ws,
    layout: removePanel(ws.layout, panelId),
    floating: ws.floating.map((w) => ({ ...w, root: removePanel(w.root, panelId) })),
  };
}

/** 就地把面板放进某个宿主的某个标签组（tabs/center 都是并入，四边是切分） */
export function dockPanel(ws: WorkspaceFull, panelId: string, target: DockTarget, index?: number): WorkspaceFull {
  const root = target.where === 'main' ? ws.layout : (ws.floating.find((w) => w.id === target.windowId)?.root ?? null);
  if (!root) return ws;
  const { mode } = target;
  const merge = mode === 'center' || mode === 'tabs';
  if ((merge || !target.root) && !tabById(root, target.tabId)) return ws;

  let next: DockNode;
  if (merge) {
    next = insertPanel(root, target.tabId, panelId, index);
  } else if (target.root) {
    // 根上的侧窗：不看树里已经分了几块，直接在最外层一分为二
    const freshId = newId('tabs');
    next = insertPanel(insertRootBeside(root, mode, makeTabGroup(freshId)), freshId, panelId);
  } else {
    const freshId = newId('tabs');
    const split = splitTabGroup(root, target.tabId, mode, freshId);
    next = insertPanel(split, freshId, panelId);
  }

  if (target.where === 'main') return { ...ws, layout: next };
  return { ...ws, floating: ws.floating.map((w) => (w.id === target.windowId ? { ...w, root: next } : w)) };
}

/** 创建面板时，原落点过期就选该窗口的第一组；窗口已关闭则放到主窗。 */
export function placeNewPanel(ws: WorkspaceFull, id: string, target?: DockTarget, index?: number): WorkspaceFull {
  if (target) {
    const placed = dockPanel(ws, id, target, index);
    if (placed !== ws) return placed;
    if (target.where === 'floating') {
      const win = ws.floating.find((item) => item.id === target.windowId);
      if (win) return dockPanel(ws, id, { ...target, tabId: firstTabGroup(win.root).id, mode: 'center' });
    }
  }
  return { ...ws, layout: insertPanel(ws.layout, firstTabGroup(ws.layout).id, id, target ? undefined : index) };
}

/** 面板表里所有面板的去处，用于找出孤儿（不在任何树里） */
export function placedPanelIds(ws: WorkspaceFull): Set<string> {
  const ids = new Set<string>();
  const collect = (n: DockNode) => {
    tabGroupsOf(n).forEach((t) => t.panels.forEach((p) => ids.add(p)));
  };
  collect(ws.layout);
  ws.floating.forEach((w) => collect(w.root));
  return ids;
}

/** 清掉孤儿面板引用（面板表里有、但没有任何树引用它） */
export function orphanPanelIds(ws: WorkspaceFull): string[] {
  const placed = placedPanelIds(ws);
  return Object.keys(ws.panels).filter((id) => !placed.has(id));
}

/**
 * 把一个整节点拍平成**一个标签组**：里面所有面板按先序排成一组标签。
 *
 * 浮窗用它：浮窗是"临时拎出来看的一块"，里面再切成左右两栏就成了主窗口的缩小版，
 * 又挤又没意义。所以浮窗里只有一层标签 —— 想并进来的都并成标签。
 */
export function flattenTabs(node: DockNode): DockNode {
  if (isTabGroup(node)) return node;
  const groups = tabGroupsOf(node);
  const panels = groups.flatMap((t) => t.panels);
  const first = groups[0];
  return withActive(first, panels, first.active ?? undefined);
}

/** 把一个整节点从树里摘掉，返回剩下的树（摘空了返回 null） */export function removeNode(node: DockNode, nodeId: string): DockNode | null {
  if (isTabGroup(node)) return node.id === nodeId ? null : node;
  if (node.id === nodeId) return null;
  const a = removeNode(node.children[0], nodeId);
  const b = removeNode(node.children[1], nodeId);
  if (!a && !b) return null;
  if (!a) return b as DockNode;
  if (!b) return a as DockNode;
  return { ...node, children: [a, b] };
}

/** 把一个整节点放到某个标签组旁边（四边落点）—— 拖动整个标签组就是靠它 */
export function insertNodeBeside(
  node: DockNode,
  tabId: string,
  side: Exclude<DockTarget['mode'], 'center' | 'tabs'>,
  moving: DockNode,
): DockNode {
  const direction: DockSplit['direction'] = side === 'left' || side === 'right' ? 'row' : 'column';
  const before = side === 'left' || side === 'top';
  const walk = (n: DockNode): DockNode => {
    if (isTabGroup(n)) {
      if (n.id !== tabId) return n;
      return {
        type: 'split',
        id: newId('split'),
        direction,
        ratio: 0.5,
        children: before ? [moving, n] : [n, moving],
      };
    }
    return { ...n, children: [walk(n.children[0]), walk(n.children[1])] };
  };
  return walk(node);
}
