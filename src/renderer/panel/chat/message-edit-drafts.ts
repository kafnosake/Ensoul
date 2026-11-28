import { useCallback, useSyncExternalStore } from 'react';
import { needsPanelBody, subscribeWorkspace, workspaceNow, workspaceRootSnapshot } from '../../core/useWorkspace';

interface MessageEditDraft {
  token: symbol;
  original: string;
  text: string;
  error?: string;
  saving?: boolean;
}

// A renderer window owns these drafts, including edits in private conversations.
const drafts = new Map<string, MessageEditDraft>();
const listeners = new Map<string, Set<() => void>>();
let refreshMarker: HTMLElement | undefined;
let stopWatchingWorkspace: (() => void) | undefined;

function discardOrphanedDrafts() {
  const state = workspaceNow();
  if (!state?.panels) return;
  const root = workspaceRootSnapshot();
  for (const key of drafts.keys()) {
    const [workspace, panelId, createdAt, messageId] = JSON.parse(key) as [string, string, number | null, string];
    if (workspace !== root) continue;
    const panel = state.panels[panelId];
    if (!panel || (panel.createdAt ?? null) !== createdAt || panel.summary?.count === 0 ||
      (!needsPanelBody(panel) && !panel.chat.some(message => message.id === messageId))) {
      writeMessageEditDraft(key, undefined);
    }
  }
}

export function readMessageEditDraft(key: string): MessageEditDraft | undefined {
  return drafts.get(key);
}

export function writeMessageEditDraft(key: string, draft: MessageEditDraft | undefined): void {
  if (draft) {
    drafts.set(key, draft);
    stopWatchingWorkspace ??= subscribeWorkspace(discardOrphanedDrafts);
  } else {
    drafts.delete(key);
    if (drafts.size === 0) {
      stopWatchingWorkspace?.();
      stopWatchingWorkspace = undefined;
    }
  }

  // The message can leave the virtualized list without losing its refresh protection.
  const pending = Array.from(drafts.values()).some(edit => edit.saving || edit.text !== edit.original);
  if (pending && !refreshMarker && typeof document !== 'undefined' && document.body) {
    refreshMarker = document.createElement('span');
    refreshMarker.hidden = true;
    refreshMarker.setAttribute('data-ensoul-refresh-draft', 'true');
    document.body.append(refreshMarker);
  } else if (!pending) {
    refreshMarker?.remove();
    refreshMarker = undefined;
  }

  for (const notify of listeners.get(key) ?? []) notify();
}

export function useMessageEditDraft(key: string | null): MessageEditDraft | undefined {
  const subscribe = useCallback((notify: () => void) => {
    if (key === null) return () => {};
    let current = listeners.get(key);
    if (!current) listeners.set(key, current = new Set());
    current.add(notify);
    return () => {
      current.delete(notify);
      if (current.size === 0) listeners.delete(key);
    };
  }, [key]);
  const snapshot = () => key === null ? undefined : readMessageEditDraft(key);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
