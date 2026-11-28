import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { workspaceNow } from '../core/useWorkspace';
import { hasRecentPanel, listenForRecentPanelShortcut, recentWorkspace, rememberRecentPanel, restoreRecentPanel, subscribeRecentPanels } from './recent-panels';
import { readClosingDraft } from '../panel/chat/drafts';
import type { PanelCloseReason, PanelCloseResult } from '../../shared/types';

/** 关闭与恢复归档的失败由发起请求的窗口显示。面板关闭前，主进程先写入必要的归档。 */

/** 一条待显示的失败：面板标题 + 原因 + 面板此刻还在不在（回执里那格 kept） */
export interface PanelCloseFailure {
  panelId: string;
  title: string;
  reason: PanelCloseReason | 'reopen-failed';
  kept: boolean;
}

type Listener = (f: PanelCloseFailure | null) => void;
const listeners = new Set<Listener>();

function emit(f: PanelCloseFailure | null) {
  for (const fn of listeners) {
    try {
      fn(f);
    } catch {
      /* 一个订阅者出错不影响其它窗口 */
    }
  }
}

/**
 * 关一块面板，**失败就把它摆到界面上**。
 *
 * 返回主进程那份三态回执，调用方还想自己判断时照用（例如「关闭其他」要连着关几块，
 * 想知道中途有没有卡住的）。
 */
export async function closePanel(id: string, title?: string): Promise<PanelCloseResult> {
  const pid = String(id || '');
  const opening = recentWorkspace(workspaceNow()?.workspace);
  let r: PanelCloseResult;
  try {
    r = await api.panel.close(pid, readClosingDraft(pid));
  } catch (e) {
    // 通道本身都报错了（主进程正在退出这类）：一样不能说"关掉了"
    r = { ok: false, closed: false, kept: false, reason: 'archive-write-failed' };
    console.warn('[关闭] panel:close 调用失败', e);
  }
  if (r?.ok === true && r.closed && r.recentArchive && opening === recentWorkspace(workspaceNow()?.workspace)) {
    rememberRecentPanel(opening, pid, String(title || ''), r.recentArchive);
  }
  if (!r || r.ok === false) {
    emit({
      panelId: pid,
      title: String(title || ''),
      reason: (r && r.reason) || 'archive-write-failed',
      kept: !!(r && r.kept),
    });
  }
  return r || { ok: false, closed: false, kept: false, reason: 'archive-write-failed' };
}

export function useCanReopenRecentPanel(workspace?: string) {
  return useSyncExternalStore(subscribeRecentPanels, () => hasRecentPanel(workspace));
}

export async function reopenRecentPanel() {
  const result = await restoreRecentPanel(() => workspaceNow()?.workspace, (id, archive) => api.panel.reopen(id, archive));
  if (!result) return;
  if (!result.failed) {
    emit(null);
    return;
  }
  emit({ panelId: result.failed.id, title: result.failed.title, reason: 'reopen-failed', kept: false });
}

/** 原因 → 人话。新增原因就在这里加一行，别在组件里散着写 if */
function reasonText(f: PanelCloseFailure): string {
  if (f.reason === 'reopen-failed') return t('恢复最近关闭的面板失败，请重试。');
  if (f.reason === 'panel-not-found') return t('这块面板已经不在了');
  if (f.reason === 'component-write-failed') return t('回存组件库失败，面板和右栏的命令都留在原位');
  return f.kept
    ? t('存归档失败 —— 面板还在原位，右栏的命令没有中断')
    : t('存归档失败 —— 这块面板没能留下，右栏的命令没有中断');
}

export function PanelCloseNotice() {
  const [fail, setFail] = useState<PanelCloseFailure | null>(null);

  useEffect(() => {
    const fn: Listener = (f) => setFail(current => f ?? (current?.reason === 'reopen-failed' ? null : current));
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);

  useEffect(() => {
    if (api.mode !== 'main' && api.mode !== 'floating') return;
    let workspace = workspaceNow()?.workspace;
    recentWorkspace(workspace);
    const stopWorkspace = api.workspace.onState(ws => {
      if (ws.workspace === workspace) return;
      workspace = ws.workspace;
      recentWorkspace(workspace);
      setFail(current => current?.reason === 'reopen-failed' ? null : current);
    });
    const stopKeys = listenForRecentPanelShortcut(window, () => hasRecentPanel(workspaceNow()?.workspace), () => { void reopenRecentPanel(); });
    return () => {
      stopWorkspace();
      stopKeys();
    };
  }, []);

  if (!fail) return null;

  return (
    <div className="panel-close-notice" role="alert">
      <span className="pcn-text">
        {reasonText(fail)}
        {fail.title && <span className="pcn-title">{fail.title}</span>}
      </span>
      <button type="button" aria-label={t('关闭提示')} onClick={() => setFail(null)}>
        ✕
      </button>
    </div>
  );
}
