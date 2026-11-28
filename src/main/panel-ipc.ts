import { t } from '../shared/i18n';
import { clampZoom, PANEL_ZOOM_BATCH_MAX, PANEL_ZOOM_STEP } from '../shared/panel-zoom';
import { isComponentPanel, type DockTarget, type Panel, type PanelCloseReason, type PanelCloseResult, type PanelRevision, type RecentPanelClose, type RecentPanelReopenResult } from '../shared/types';
import type { RpcIpcMain } from './rpc';
import type { store as workspaceStore } from './store';
import { closeTerminal } from './terminal';

interface PanelIpcOptions {
  store: Pick<typeof workspaceStore,
    'createPanel' | 'panel' | 'closePanel' | 'patchPanel' | 'patchDesktopNote' | 'activate' | 'panelFull'
    | 'save' | 'history' | 'restoreRevision' | 'closedPanels' | 'forgetClosed' | 'recentCloseStatus'>;
  refresh(): void;
  openWidgetEditor(id: string): void;
  forgetExecution(id: string): void;
  reopen(id: string): boolean;
  hasDraftMedia?(id: string): boolean;
  ownsDraft?(id: string, event: unknown): boolean;
}

function snapshot(panel: Panel, note: PanelRevision['note']): PanelRevision {
  return {
    at: Date.now(),
    kind: panel.kind,
    title: panel.title,
    look: JSON.parse(JSON.stringify(panel.look || {})),
    spec: JSON.parse(JSON.stringify(panel.spec || {})),
    note,
  };
}

function restore(panel: Panel, revision: PanelRevision): void {
  if (revision.kind) panel.kind = revision.kind;
  panel.title = revision.title;
  panel.look = revision.look;
  panel.spec = revision.spec;
  panel.updatedAt = Date.now();
}

export function registerPanelIpc(
  ipcMain: Pick<RpcIpcMain, 'handle'>,
  { store, refresh, openWidgetEditor, forgetExecution, reopen, hasDraftMedia, ownsDraft }: PanelIpcOptions,
): void {
  ipcMain.handle('panel:create', (_e, partial: Partial<Panel>, target?: DockTarget) => {
    const panel = store.createPanel(partial ?? {}, target);
    refresh();
    return panel;
  });

  ipcMain.handle('panel:close', (event, id: string, draft?: unknown): PanelCloseResult => {
    const pid = String(id || '');
    const before = store.panel(pid);
    const ownedHere = !!before && ownsDraft?.(pid, event);
    if (before && !before.privacy && typeof draft === 'string' && draft !== (before.draft ?? '') && ownedHere) {
      store.patchPanel(pid, { draft });
    }
    const senderId = event?.sender?.id;
    let recentArchive: RecentPanelClose | undefined;
    const ok = store.closePanel(pid, hasDraftMedia?.(pid), ownedHere && Number.isSafeInteger(senderId)
      ? { senderId, report: receipt => { recentArchive = receipt; } }
      : undefined);
    const kept = !!store.panel(pid);
    if (ok) {
      // 退后台的会话仍在面板表里，终端与执行账本继续随它保留。
      if (!kept) {
        closeTerminal(pid);
        forgetExecution(pid);
      }
      refresh();
      return { ok: true, closed: !kept, ...(recentArchive ? { recentArchive } : {}) };
    }
    const reason: PanelCloseReason = !before
      ? 'panel-not-found'
      : isComponentPanel(before)
        ? 'component-write-failed'
        : 'archive-write-failed';
    console.warn(`[关闭] 面板 ${pid} 没关掉（${reason}，面板${kept ? '仍在原位' : '已摘掉'}）—— 右栏的终端保留`);
    refresh();
    return { ok: false, closed: false, kept, reason };
  });

  ipcMain.handle('panel:patch', (_e, id: string, patch: Partial<Panel>) => {
    const next = store.patchPanel(id, patch);
    const keys = patch ? Object.keys(patch) : [];
    // 草稿持久化无需向所有窗口广播。
    if (!(keys.length === 1 && keys[0] === 'draft')) refresh();
    return next;
  });

  ipcMain.handle('panel:zoom', (event, id: string, action: unknown, parentId?: string) => {
    if (typeof id !== 'string' || (parentId !== undefined && typeof parentId !== 'string')) return false;
    const panel = store.panel(id);
    if (panel?.id !== id) return false;
    if (ownsDraft) {
      if (!ownsDraft(parentId ?? id, event)) return false;
      // 嵌入视图只能在所属面板仍展示这一页时调节目标。
      if (parentId !== undefined) {
        const parent = store.panel(parentId);
        const tabs = Array.isArray(parent?.sideTabs) ? parent.sideTabs.filter((tab) => typeof tab?.id === 'string') : [];
        const active = tabs.find((tab) => tab?.id === parent?.sideActive) ?? tabs.at(-1);
        if (parent?.sideView !== 'panel' || active?.kind !== 'panel' || active.panel !== id) return false;
      }
    }

    const current = clampZoom(panel.uiZoom ?? 1);
    let next = current;
    if (action === 'reset') {
      next = 1;
    } else {
      if (!Array.isArray(action) || !action.length || action.length > PANEL_ZOOM_BATCH_MAX) return false;
      for (const step of action) {
        if (step !== -1 && step !== 1) return false;
        next = clampZoom(next + step * PANEL_ZOOM_STEP);
      }
    }
    if (next === current) return true;
    if (!store.patchPanel(id, { uiZoom: next })) return false;
    refresh();
    return true;
  });

  // 便签文本由 store 定点合并，其他节点保留当前内容。
  ipcMain.handle('panel:patchNote', (_e, id: string, path: number[], value: string, baseline?: string | null) => {
    const result = store.patchDesktopNote(String(id || ''), Array.isArray(path) ? path.map(Number) : [], String(value ?? ''), baseline ?? null);
    if (result.ok && result.changed) refresh();
    return result;
  });

  ipcMain.handle('panel:activate', (_e, id: string) => {
    const panel = store.panel(id);
    if (!panel) return false;
    if (panel.widget) {
      openWidgetEditor(id);
      refresh();
    } else if (store.activate(id)) refresh();
    return true;
  });

  ipcMain.handle('panel:body', (_e, id: string) => store.panelFull(String(id || '')));

  ipcMain.handle('panel:rollback', (_e, id: string) => {
    const panel = store.panel(id);
    const last = panel?.revisions?.pop();
    if (!panel || !last) return false;
    (panel.redoRevisions ??= []).push(snapshot(panel, last.note ? `改动前：${last.note}` : t('回退前的状态')));
    restore(panel, last);
    store.save();
    refresh();
    return true;
  });

  ipcMain.handle('panel:redo', (_e, id: string) => {
    const panel = store.panel(id);
    const next = panel?.redoRevisions?.pop();
    if (!panel || !next) return false;
    (panel.revisions ??= []).push(snapshot(panel, next.note));
    restore(panel, next);
    store.save();
    refresh();
    return true;
  });

  ipcMain.handle('panel:history', (_e, panelId: string) => store.history(panelId));
  ipcMain.handle('panel:restore', (_e, panelId: string, index: number) => {
    const ok = store.restoreRevision(panelId, index);
    refresh();
    return ok;
  });

  ipcMain.handle('closed:list', () => store.closedPanels());
  ipcMain.handle('closed:reopen', (event, id: string, expected?: RecentPanelClose): boolean | RecentPanelReopenResult => {
    if (expected !== undefined) {
      const status = store.recentCloseStatus(id, expected, event?.sender?.id);
      if (status !== 'ready') return status;
    }
    const ok = reopen(id);
    refresh();
    return expected === undefined ? ok : ok ? 'restored' : 'failed';
  });
  ipcMain.handle('closed:forget', (_e, id: string) => {
    const report = store.forgetClosed(id);
    refresh();
    return { list: store.closedPanels(), report };
  });
}
