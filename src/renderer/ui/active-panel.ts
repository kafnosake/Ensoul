import { useEffect, useRef } from 'react';
import { isTabGroup, type DockNode, type TabGroup, type Workspace } from '../../shared/types';
import { api } from '../core/api';
import { workspaceNow } from '../core/useWorkspace';
import { closePanel } from './panel-close-notice';
import { hasOpenShortcutLayer } from './shortcut-layers';

interface PanelContext {
  id: string;
  host?: string;
}

interface PanelSelection extends PanelContext {
  workspace?: string;
  createdAt?: number;
}

const TAB = '.tab[data-panel-id]';
const SURFACE = '.panel-zoom-box[data-panel-id]';
const BODY = '.panel-surface[data-panel-id]';
let lastSelection: PanelSelection | null = null;
let pendingTab: PanelSelection | null = null;

function currentWorkspace(): Workspace | null {
  if (!api.workspace?.get || !api.workspace?.onState || !api.chat?.onMessage) return null;
  return workspaceNow();
}

function selectionOf(id: string, host?: string): PanelSelection {
  const workspace = currentWorkspace();
  return { id, host, workspace: workspace?.workspace, createdAt: workspace?.panels[id]?.createdAt };
}

/** 只接受真实焦点和明确的点击或键盘选择。 */
export function markActivePanel(id: string, host?: string): void {
  if (id) lastSelection = selectionOf(id, host);
}

function activeElement(): Element | null {
  if (typeof document === 'undefined') return null;
  const target = document.activeElement;
  return target && target !== document.body && target !== document.documentElement ? target : null;
}

function contextOf(element: Element | null, ws: Workspace | null): PanelContext | null {
  if (!element?.isConnected || element.closest('[inert], [hidden]')) return null;
  const scope = element.closest<HTMLElement>(SURFACE + ', ' + BODY + ', ' + TAB);
  if (!scope) return null;
  const id = scope.dataset.panelId;
  if (!id) return null;
  if (scope.matches(TAB) && !scope.matches('.is-on')
    && !(pendingTab?.id === id && pendingTab.workspace === ws?.workspace)) {
    // 方向键可先把焦点移到未选标签，只有激活才改变当前面板。
    const selected = scope.parentElement?.querySelector<HTMLElement>('.tab.is-on[data-panel-id]')?.dataset.panelId;
    return selected ? { id: selected } : null;
  }
  return { id, host: scope.closest<HTMLElement>(SURFACE)?.dataset.panelHost };
}

function remembered(ws: Workspace | null): PanelSelection | null {
  if (!lastSelection || lastSelection.workspace !== ws?.workspace) return null;
  if (lastSelection.createdAt !== undefined && lastSelection.createdAt !== ws?.panels[lastSelection.id]?.createdAt) return null;
  return lastSelection;
}

/** 查询指定元素的面板归属。省略元素时只看当前窗口的实际焦点。 */
export function focusedPanelId(element: Element | null = activeElement()): string {
  return contextOf(element, currentWorkspace())?.id ?? '';
}

/** 文件等局部动作优先使用真实焦点，包括嵌入面板。 */
export function activePanelId(): string {
  const ws = currentWorkspace();
  return (contextOf(activeElement(), ws) ?? remembered(ws))?.id ?? '';
}

/** 提交实际的用户标签选择。焦点在这一拍送达，迟到回执只收记账。 */
export async function activateDockTab(id: string, focus = true): Promise<boolean> {
  if (!id) return false;
  const previous = lastSelection;
  const selection = selectionOf(id);
  lastSelection = pendingTab = selection;
  if (focus && typeof document !== 'undefined') {
    const title = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab-select'))
      .find(button => button.closest<HTMLElement>(TAB)?.dataset.panelId === id);
    title?.focus({ preventScroll: true });
  }
  try {
    if (await api.panel.activate(id)) return true;
  } catch {
    // 主进程没有接受该次切换。
  } finally {
    if (pendingTab === selection) pendingTab = null;
  }
  if (lastSelection === selection) lastSelection = previous;
  return false;
}

function someTab(node: DockNode, test: (tab: TabGroup) => boolean): boolean {
  return isTabGroup(node) ? test(node) : node.children.some(child => someTab(child, test));
}

function belongsToWindow(ws: Workspace, context: PanelContext): boolean {
  const host = api.mode === 'floating' ? api.windowId : api.mode === 'main' ? 'main' : undefined;
  if (!host || (context.host && context.host !== host)) return false;
  const panel = ws.panels[context.id];
  const tree = host === 'main' ? ws.layout : ws.floating.find(window => window.id === host)?.root;
  if (!tree || !panel || panel.hidden) return false;
  if (panel.float) {
    return panel.float.host === host && someTab(tree, tab => tab.id === panel.float?.anchor);
  }
  return someTab(tree, tab => tab.active === panel.id && tab.panels.includes(panel.id));
}

/** 关闭快捷键只处理本窗口当前显示的面板。 */
export function useCloseActivePanel(ws: Workspace | null) {
  const shown = useRef(ws);
  shown.current = ws;
  useEffect(() => {
    let composing: EventTarget | null = null;
    const start = (event: CompositionEvent) => { composing = event.target; };
    const end = () => { composing = null; };
    const focusOut = (event: FocusEvent) => { if (event.target === composing) end(); };
    window.addEventListener('compositionstart', start, true);
    window.addEventListener('compositionend', end, true);
    window.addEventListener('focusout', focusOut, true);
    window.addEventListener('blur', end);

    const off = api.ui.onClosePanel(() => {
      const rendered = shown.current;
      const latest = currentWorkspace() ?? rendered;
      if (!rendered || !latest || rendered.workspace !== latest.workspace) return;
      const focus = activeElement();
      if ((composing && focus === composing) || focus?.closest('[inert], [hidden]') || hasOpenShortcutLayer(window)) return;
      const context = contextOf(focus, latest) ?? remembered(latest);
      if (!context || !belongsToWindow(latest, context)) return;
      const panel = latest.panels[context.id];
      if (panel.createdAt !== rendered.panels[panel.id]?.createdAt) return;
      void closePanel(panel.id, panel.title);
    });
    return () => {
      off();
      window.removeEventListener('compositionstart', start, true);
      window.removeEventListener('compositionend', end, true);
      window.removeEventListener('focusout', focusOut, true);
      window.removeEventListener('blur', end);
    };
  }, []);
}
