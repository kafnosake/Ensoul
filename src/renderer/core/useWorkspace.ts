import React from 'react';
import type { ChatMessage, Panel, Workspace } from '../../shared/types';
import { api } from './api';

// 每个窗口共用一份 IPC 订阅和快照。切换标签时，新组件首帧直接读缓存。
let cache: Workspace | null = null;
let root = '';
let rootRead: Promise<void> | undefined;
let settleRootRead: (() => void) | undefined;
let wired = false;
const subs = new Set<() => void>();
// 已加载正文所对应的历史编辑版本。旧档和未编辑过的会话为 0。
const hydrated = new Map<string, number>();
interface BodyRequest {
  result: Promise<Workspace | null>;
  messages: Map<string, ChatMessage>;
}
const inflight = new Map<string, BodyRequest>();

function emit() {
  for (const cb of [...subs]) cb();
}

function hasBody(p: Panel | undefined): boolean {
  return !!p && Array.isArray(p.chat) && p.chat.length >= (p.summary?.count ?? 0);
}

export function needsPanelBody(panel: Panel): boolean {
  if (!hasBody(panel)) return true;
  const loaded = hydrated.get(panel.id);
  return loaded !== undefined && loaded !== (panel.chatEditRevision ?? 0);
}

// 标题、草稿、布局与摘要取最新广播值。正文、压缩记录、撤销与重做记录才归 panel:body。
function withBody(panel: Panel, full: Panel, chat = full.chat): Panel {
  return { ...panel, chat, compact: full.compact, revisions: full.revisions, redoRevisions: full.redoRevisions };
}

function normalizeRoot(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  const path = value.replace(/\\/g, '/');
  const bare = path.replace(/\/+$/, '');
  if (!bare) return '/';
  return /^[A-Za-z]:\/+$/.test(path) ? bare + '/' : bare;
}

function receive(next: Workspace) {
  const prev = cache;
  let panels = next.panels;
  if (!prev || prev.workspace !== next.workspace) {
    root = normalizeRoot(next.workspace);
    hydrated.clear();
    inflight.clear();
  } else if (prev) {
    for (const id of new Set([...hydrated.keys(), ...inflight.keys()])) {
      const older = prev.panels[id];
      const fresh = next.panels[id];
      if (!fresh || !older || fresh.createdAt !== older.createdAt || (fresh.summary && fresh.summary.count < (older.summary?.count ?? 0))) {
        // 归档或清空会话时，旧 IPC 回执也一起失效，包括已经切到后台的面板。
        hydrated.delete(id);
        inflight.delete(id);
        continue;
      }
      if ((older.chatEditRevision ?? 0) !== (fresh.chatEditRevision ?? 0)) inflight.delete(id);
      if (hasBody(fresh)) {
        // 快照已经附带完整正文时，不需要再等旧读取。
        hydrated.set(id, fresh.chatEditRevision ?? 0);
        inflight.delete(id);
      } else if (hydrated.has(id) && hasBody(older) && !Array.isArray(fresh.chat)) {
        if (panels === next.panels) panels = { ...panels };
        panels[id] = withBody(fresh, older);
      }
    }
  }
  cache = panels === next.panels ? next : { ...next, panels };
  finishRootRead();
  emit();
}

function finishRootRead() {
  settleRootRead?.();
  settleRootRead = undefined;
}

function wire() {
  if (wired) return;
  wired = true;
  const workspace = api?.workspace;
  const canGetWorkspace = typeof workspace?.get === 'function';
  const canWatchWorkspace = typeof workspace?.onState === 'function';
  if (canGetWorkspace) rootRead = new Promise(resolve => { settleRootRead = resolve; });
  if (canWatchWorkspace) workspace.onState(receive);
  if (canGetWorkspace) {
    void workspace.get().then(first => {
      if (!cache) receive(first);
    }).catch(error => console.warn('工作区首屏读取失败', error)).finally(finishRootRead);
  } else if (!canWatchWorkspace && typeof api?.fs?.root === 'function') {
    // 旧宿主只有文件桥时才退回 fs:root。正常窗口等工作区快照，空根也以快照为准。
    rootRead = (async () => {
      try {
        const value = await api.fs.root();
        if (cache) return;
        const next = normalizeRoot(value);
        if (next !== root) {
          root = next;
          emit();
        }
      } catch { /* 旧宿主可能未提供根目录。 */ }
    })();
  }

  api?.chat?.onMessage?.(({ panelId, message }) => {
    const panel = cache?.panels[panelId];
    if (!cache || !panel) return;
    inflight.get(panelId)?.messages.set(message.id, message);
    if (!hasBody(panel) || panel.chat.some(m => m.id === message.id)) return;
    cache = { ...cache, panels: { ...cache.panels, [panelId]: { ...panel, chat: [...panel.chat, message] } } };
    emit();
  });
}

function subscribe(cb: () => void) {
  wire();
  subs.add(cb);
  return () => { subs.delete(cb); };
}
export { subscribe as subscribeWorkspace };

const snapshot = () => cache;
const disabledSnapshot = () => null;
const disabledSubscribe = () => () => {};
export const workspaceRootSnapshot = () => root;

export function useWorkspace(enabled = true): Workspace | null {
  return React.useSyncExternalStore(
    enabled ? subscribe : disabledSubscribe,
    enabled ? snapshot : disabledSnapshot,
    enabled ? snapshot : disabledSnapshot,
  );
}

/** 根值是字符串，标题、草稿和正文广播不触发只关心路径的订阅者重渲染。 */
export function useWorkspaceRoot(): string {
  return React.useSyncExternalStore(subscribe, workspaceRootSnapshot, workspaceRootSnapshot);
}

export async function readWorkspaceRoot(): Promise<string> {
  wire();
  if (!cache && rootRead) await rootRead;
  return workspaceRootSnapshot();
}

export function workspaceNow(): Workspace | null {
  wire();
  return cache;
}

/** 保存旧消息后以主进程正文为准，兼容只发条数、没有历史编辑版本的宿主。 */
export async function editPanelMessage(panelId: string, msgId: string, text: string) {
  const workspace = cache?.workspace;
  const before = cache?.panels[panelId];
  const result = await api.chat.edit(panelId, msgId, text);
  const current = cache?.panels[panelId];
  if (!result?.ok || !before || !current || cache?.workspace !== workspace || current.createdAt !== before.createdAt) return result;
  const row = current.chat?.find(m => m.id === msgId);
  if (row && row.content !== text.trim()) {
    const sameRevision = (before.chatEditRevision ?? 0) === (current.chatEditRevision ?? 0);
    await hydratePanel(panelId, sameRevision);
  }
  return result;
}

/** 同版本正文共享读取。等待期间新增的消息按 ID 合并，归档或切换项目后丢弃旧回执。 */
export function hydratePanel(panelId: string, reload = false): Promise<Workspace | null> {
  const panel = cache?.panels[panelId];
  if (!panel || (!reload && hydrated.has(panelId) && !needsPanelBody(panel))) return Promise.resolve(cache);
  const busy = inflight.get(panelId);
  if (busy && !reload) return busy.result;

  const messages = new Map<string, ChatMessage>();
  const result = api.panel.body(panelId).then(full => {
    const base = cache;
    const current = base?.panels[panelId];
    if (!full || !base || !current || inflight.get(panelId)?.result !== result) return cache;
    let chat = full.chat;
    if (messages.size) {
      for (const m of chat) messages.delete(m.id);
      if (messages.size) chat = [...chat, ...messages.values()];
    }
    cache = { ...base, panels: { ...base.panels, [panelId]: withBody(current, full, chat) } };
    hydrated.set(panelId, current.chatEditRevision ?? 0);
    emit();
    return cache;
  }).catch(() => cache).finally(() => {
    if (inflight.get(panelId)?.result === result) inflight.delete(panelId);
  });
  inflight.set(panelId, { result, messages });
  return result;
}
