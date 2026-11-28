import type { RecentPanelClose, RecentPanelReopenResult } from '../../shared/types';
import { hasOpenShortcutLayer } from './shortcut-layers';

interface Entry {
  id: string;
  title: string;
  archive: RecentPanelClose;
}

interface RecentScope {
  workspace: string;
  entries: Entry[];
  busy: boolean;
}

let scope: RecentScope = { workspace: '', entries: [], busy: false };
const listeners = new Set<() => void>();

function notify() {
  for (const listen of listeners) listen();
}

export function subscribeRecentPanels(listen: () => void) {
  listeners.add(listen);
  return () => { listeners.delete(listen); };
}

export function recentWorkspace(workspace = '') {
  if (scope.workspace !== workspace) {
    scope = { workspace, entries: [], busy: false };
    notify();
  }
  return scope;
}

export function hasRecentPanel(workspace?: string) {
  return !!workspace && scope.workspace === workspace && !scope.busy && scope.entries.length > 0;
}

export function rememberRecentPanel(owner: RecentScope, id: string, title: string, archive: RecentPanelClose) {
  if (owner !== scope || archive.workspace !== scope.workspace || !Number.isSafeInteger(archive.ticket)) return;
  const previous = scope.entries.find(entry => entry.id === id);
  if (previous && previous.archive.ticket >= archive.ticket) return;
  scope.entries = [{ id, title, archive }, ...scope.entries.filter(entry => entry.id !== id)]
    .sort((left, right) => right.archive.ticket - left.archive.ticket).slice(0, 40);
  notify();
}

export async function restoreRecentPanel(
  getWorkspace: () => string | undefined,
  reopen: (id: string, archive: RecentPanelClose) => Promise<RecentPanelReopenResult>,
) {
  const current = recentWorkspace(getWorkspace());
  if (!hasRecentPanel(current.workspace)) return null;
  current.busy = true;
  notify();
  try {
    for (let entry = current.entries[0]; entry && current === recentWorkspace(getWorkspace()); entry = current.entries[0]) {
      let result: RecentPanelReopenResult = 'failed';
      try { result = await reopen(entry.id, entry.archive); } catch { /* Allow retry. */ }
      if (current !== recentWorkspace(getWorkspace())) return null;
      if (result !== 'stale' && result !== 'restored') return { failed: entry };
      current.entries = current.entries.filter(candidate => candidate !== entry);
      if (result === 'restored') return { failed: null };
    }
  } finally {
    current.busy = false;
    if (current === scope) notify();
  }
  return null;
}

export function listenForRecentPanelShortcut(win: Window, available: () => boolean, reopen: () => void) {
  let composing: EventTarget | null = null;
  const start = (event: CompositionEvent) => { composing = event.target; };
  const end = (event: Event) => { if (composing === event.target) composing = null; };
  const blur = () => { composing = null; };
  const key = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing
        || !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 't'
        || !available() || hasOpenShortcutLayer(win)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) reopen();
  };
  win.addEventListener('compositionstart', start, true);
  win.addEventListener('compositionend', end, true);
  win.addEventListener('focusout', end, true);
  win.addEventListener('blur', blur);
  win.addEventListener('keydown', key);
  return () => {
    win.removeEventListener('compositionstart', start, true);
    win.removeEventListener('compositionend', end, true);
    win.removeEventListener('focusout', end, true);
    win.removeEventListener('blur', blur);
    win.removeEventListener('keydown', key);
  };
}
