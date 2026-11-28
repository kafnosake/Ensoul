import type { Panel, SideTab } from '../../shared/types';
import { nameOf } from '../ui/file-open';

/**
 * 右侧那一栏的**页签账本** —— 纯函数，一行 React 都没有。
 *
 * ── 为什么单独立一个文件 ────────────────────────────────────────────────
 *
 * 这套账现在有两个写入方：
 *   · `SideDock.tsx`（用户点头栏上的 +、关页、切页）
 *   · `ui/file-open.ts`（对话里点文件，就地往这一栏塞一页）
 *
 * 一开始账写在 SideDock 里，file-open 够不着，于是它只写了 `sideFile` 老字段 ——
 * 而这里读出旧数组就返回，**新点的文件被整个忽略**，用户看到的就是"点了没反应、
 * 文件打不开"。账本抽成纯函数，两个写入方共用同一份规则，那类错位就不会再出现。
 *
 * 也刻意不 import SideDock：那边 import 了本文件，反向引会绕成圈。
 */

/** 一页的稳定 id：同一种东西永远同一个 id，于是"再点一次"就是切过去而不是加一页 */
export function tabIdOf(tab: { kind: SideTab['kind']; file?: string; panel?: string }): string {
  if (tab.kind === 'file') return `file:${String(tab.file || '').replace(/\\/g, '/').toLowerCase()}`;
  if (tab.kind === 'panel') return `panel:${String(tab.panel || '')}`;
  if (tab.kind === 'browser') return 'browser';
  if (tab.kind === 'terminal') return 'terminal';
  return 'files';
}

/**
 * 这一栏此刻有哪几页。
 *
 * **只读原始字段，一个别的函数都不往外调** —— 这一条是血债：上一版这里调了
 * `paneViewOf`，而 paneViewOf 又调 `sideActiveTab`、后者再调回这里，三个函数
 * 头咬尾绕成圈，所有对话面板一渲染就 `Maximum call stack size exceeded`，
 * 整个窗口的会话全部白成一片。
 */
export function sideTabsOf(panel: Panel): SideTab[] {
  const raw = Array.isArray(panel.sideTabs) ? panel.sideTabs : [];
  const clean = raw.filter((x): x is SideTab => !!x && typeof x.id === 'string' && isSideTabKind(x.kind));
  // 旧布局可能只把活动浏览器的地址写在 sideUrl。
  if (panel.sideView === 'browser' && !clean.some(tab => tab.kind === 'browser')) {
    return [...clean, { id: 't-browser', kind: 'browser', url: String(panel.sideUrl || '') }];
  }
  if (clean.length) return clean;
  // 老存档 / 老写入方只留了 sideView + sideFile 这一个投影：还原成一页
  const v = panel.sideView as string | undefined;
  if (!isSideTabKind(v)) return [];
  const only: SideTab = { id: `t-${v}`, kind: v };
  if (v === 'file') only.file = String(panel.sideFile || '');
  return [only];
}

function isSideTabKind(value: unknown): value is SideTab['kind'] {
  return value === 'file' || value === 'files' || value === 'browser' || value === 'terminal' || value === 'panel';
}

/** 当前那一页；指向的页已经关了、或者压根没记，就取最后一页 */
export function sideActiveTab(panel: Panel): SideTab | null {
  const tabs = sideTabsOf(panel);
  if (!tabs.length) return null;
  return tabs.find((x) => x.id === panel.sideActive) ?? tabs.find((x) => x.kind === panel.sideView) ?? tabs[tabs.length - 1];
}

/**
 * 这一栏开着没有（收起 = null）。
 *
 * ==只认 `sideView`，不再拿"有没有页"反推==：那是"点了收起也不收、重启之后自己又
 * 弹开"的病根 —— 收起写的是 `sideView: undefined`（落盘时这个键直接消失），
 * 而下面那行 `?? sideActiveTab` 的兜底会再从 tabs 里推出一个 kind 来，
 * 于是收起等于没做，用户看到的就是"我没点它，它自己就开着"。
 *
 * 老存档照样认：那时候只存了 sideView + sideFile，没有 tabs 数组，走的正是这一条。
 */
export function paneViewOf(panel: Panel): SideTab['kind'] | null {
  if (isSideTabKind(panel.sideView)) return panel.sideView;
  // 旧布局的活动页可能已经移除，保留同栏其余页签的打开状态。
  return panel.sideView ? sideActiveTab(panel)?.kind ?? null : null;
}

/** 页签上写什么字：文件写文件名，其余是固定名；嵌入的面板用它自己带下来的名字 */
export function sideTabLabel(tab: SideTab): string {
  if (tab.kind === 'files') return '文件';
  if (tab.kind === 'browser') return '浏览器';
  /*
   * 嵌入的那块面板 = 一枚分身 / 工位。==页签上必须写它自己的名字==：
   * 它的标题不在广播里（hidden 面板不进 publicState），所以名字在建页签那一刻写进
   * `tab.label`。老页签没有这个字段 —— 那种走 SideDock 的补名（问一次 panel:body）。
   * 实在拿不到才退回「分身」，但那时它是**唯一**一个，不会再出现一排同名页签。
   */
  if (tab.kind === 'panel') return String(tab.label || '').trim() || '分身';
  if (tab.kind === 'terminal') return '终端';
  return nameOf(String(tab.file || '')) || '文件';
}

/**
 * 把一串页落成一次 patch 的载荷，**顺手让老字段跟着走**。
 *
 * 老字段不能丢：`file-preview` 插件是拿 `panel.sideFile` 决定工作区外的文件
 * 放不放行的。只写 sideTabs 不写它，那一栏能看，但区外文件会一直 403。
 */
export function sidePatch(
  panel: Panel,
  next: SideTab[],
  activeId?: string,
): Partial<Panel> {
  const act = next.find((x) => x.id === (activeId || panel.sideActive)) ?? next[next.length - 1] ?? null;
  return {
    sideTabs: next,
    sideActive: act?.id,
    sideView: act ? act.kind : undefined,
    // 换页时老字段跟着换；**不指向任何一页时保留原值**（清空只在关最后一页时做）
    ...(act?.kind === 'file' ? { sideFile: act.file } : null),
    ...(act?.kind === 'browser' ? { sideUrl: act.url } : null),
  } as Partial<Panel>;
}

export function withBrowserTab(panel: Panel): Partial<Panel> {
  const tabs = sideTabsOf(panel);
  const active = sideActiveTab(panel);
  const existing = active?.kind === 'browser' ? active : tabs.find(tab => tab.kind === 'browser');
  if (existing) return sidePatch(panel, tabs, existing.id);
  const tab: SideTab = { id: tabIdOf({ kind: 'browser' }), kind: 'browser' };
  return sidePatch(panel, [...tabs, tab], tab.id);
}

/**
 * 把一块面板**挂到右侧那一栏**：已经挂着就切过去，否则加一页。
 *
 * 子代理走这条 —— 它不该新开一块面板顶掉布局，要的是"挂在旁边、点一下就能看"。
 *
 * `label` 是页签上那个名字。调用方手上多半正好有（任务记录的 title = 分身名字），
 * 顺手传进来最省事：嵌入的面板是 hidden 的，标题不进广播，不给就只能写死「分身」。
 */
export function withPanelTab(panel: Panel, targetPanelId: string, label?: string): Partial<Panel> {
  const tabs = sideTabsOf(panel);
  const id = tabIdOf({ kind: 'panel', panel: targetPanelId });
  const name = String(label || '').trim();
  const hit = tabs.find((x) => x.id === id);
  if (hit) {
    // 名字后补也认：老页签当初没带 label，这回拿得到就补上
    if (name && hit.label !== name) {
      return sidePatch(panel, tabs.map((x) => (x.id === id ? { ...x, label: name } : x)), id);
    }
    return sidePatch(panel, tabs, id);
  }
  const next: SideTab[] = [...tabs, { id, kind: 'panel', panel: targetPanelId, ...(name ? { label: name } : null) }];
  return sidePatch(panel, next, id);
}

/**
 * 就地看一个文件：已经开着同一页就切过去，否则**加一页**并切过去。
 * 返回下一次 patch 的载荷 —— 调用方自己 `api.panel.patch`。
 *
 * 达到 `FILE_TABS_MAX` 时关闭最早打开的文件页，避免页签栏过长。
 * 这只移除预览入口，文件仍可从原位置重新打开。
 * 文件树、终端和分身页不参与淘汰。
 */
const FILE_TABS_MAX = 6;

export function withFileTab(panel: Panel, abs: string): Partial<Panel> {
  const tabs = sideTabsOf(panel);
  const id = tabIdOf({ kind: 'file', file: abs });
  const hit = tabs.find((x) => x.id === id);
  if (hit) return sidePatch(panel, tabs, id);
  /* 新页加在最前：刚点的那个文件就是眼下要看的，摆最前面一眼找得到 */
  const next: SideTab[] = [{ id, kind: 'file', file: abs }, ...tabs];
  let over = next.filter((x) => x.kind === 'file').length - FILE_TABS_MAX;
  if (over > 0) {
    // 从末尾往前扔最老的那几页文件页（其它的页一页不许动）
    for (let i = next.length - 1; i >= 0 && over > 0; i -= 1) {
      if (next[i].kind !== 'file') continue;
      next.splice(i, 1);
      over -= 1;
    }
  }
  return sidePatch(panel, next, id);
}
