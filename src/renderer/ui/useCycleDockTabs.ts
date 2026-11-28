import { useEffect, useRef, type RefObject } from 'react';
import type { DockNode, TabGroup, Workspace } from '../../shared/types';
import { workspaceNow } from '../core/useWorkspace';
import { isImeComposing } from '../panel/chat/imeKeys';
import { activateDockTab, activePanelId } from './active-panel';
import { hasOpenShortcutLayer } from './shortcut-layers';

function firstGroup(node: DockNode, accept: (group: TabGroup) => boolean): TabGroup | undefined {
  if (node.type === 'tabs') return accept(node) ? node : undefined;
  return firstGroup(node.children[0], accept) ?? firstGroup(node.children[1], accept);
}

function canCyclePanel({ panels }: Workspace, id: string) {
  const panel = panels[id];
  return panel && !panel.hidden && !panel.widget && !panel.float;
}

/** Use the selected group in this window only. Ctrl+Shift+Tab goes in the other direction. */
export function useCycleDockTabs(
  shell: RefObject<HTMLElement | null>,
  scope: { windowId?: string; blocked?: boolean },
) {
  const current = useRef(scope);
  current.current = scope;
  useEffect(() => {
    let composing: EventTarget | null = null;
    let issued: { group: string; panel: string } | null = null;
    const start = (event: CompositionEvent) => { composing = event.target; };
    const end = () => { composing = null; };
    const focusOut = (event: FocusEvent) => { if (composing === event.target) end(); };

    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Tab' || !event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (isImeComposing({ keyCode: event.keyCode, nativeEvent: event }) || (composing && event.target === composing)) return;
      const { windowId, blocked } = current.current;
      if (blocked || !shell.current || hasOpenShortcutLayer(window)) return;
      const ws = workspaceNow();
      if (!ws) return;
      const layout = windowId === undefined ? ws.layout : ws.floating.find(win => win.id === windowId)?.root;
      if (!layout) return;

      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (target && target !== document.body && !shell.current.contains(target)) return;
      const focusedGroup = target?.closest<HTMLElement>('.tabs-group[data-tab-id]');
      if (focusedGroup && !shell.current.contains(focusedGroup)) return;
      const recent = activePanelId();
      const group = focusedGroup
        ? firstGroup(layout, group => group.id === focusedGroup.dataset.tabId)
        : firstGroup(layout, group => group.panels.includes(recent)) ?? firstGroup(layout, () => true);
      if (!group) return;

      const tabs = group.panels.filter(id => canCyclePanel(ws, id));
      // The newly focused title can already be used for the next key before ws:state arrives.
      const focusedTab = target?.closest<HTMLElement>('.tab[data-panel-id]')?.dataset.panelId;
      const selected = issued && issued.group === group.id && issued.panel === focusedTab ? issued.panel : group.active;
      const index = selected ? tabs.indexOf(selected) : -1;
      if (index < 0 || tabs.length < 2) return;
      const direction = event.shiftKey ? -1 : 1;
      const panel = tabs[(index + direction + tabs.length) % tabs.length];
      event.preventDefault();
      event.stopPropagation();
      const request = { group: group.id, panel };
      issued = request;
      const finish = () => { if (issued === request) issued = null; };
      void activateDockTab(panel).then(finish, finish);
    }

    // Run after the focused panel or plugin has had the chance to handle the key itself.
    window.addEventListener('keydown', onKey);
    window.addEventListener('compositionstart', start, true);
    window.addEventListener('compositionend', end, true);
    window.addEventListener('focusout', focusOut, true);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('compositionstart', start, true);
      window.removeEventListener('compositionend', end, true);
      window.removeEventListener('focusout', focusOut, true);
      window.removeEventListener('blur', end);
    };
  }, [shell]);
}
