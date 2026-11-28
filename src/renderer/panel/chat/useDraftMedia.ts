import { useCallback, useLayoutEffect, useMemo, useState, type SetStateAction } from 'react';
import type { DraftMediaFields, DraftReadResult } from '../../../shared/chat-draft';
import { api } from '../../core/api';

type Status = 'loading' | 'ready' | 'unavailable';
type Edit<Value> = { seq: number; apply(value: Value): Value };
type Write<Value> = { seq: number; value: Value; readIds: string[] };
type DraftScope = { workspace: string | undefined; createdAt: number };

interface Session<Value> {
  active: boolean;
  backend: 'detecting' | 'shared' | 'local';
  initial: Value;
  value: Value;
  status: Status;
  token: number | null;
  claim: number;
  edit: number;
  pending: Edit<Value>[];
  writes: Write<Value>[];
  appliedReads: Set<string>;
  pendingReads: Set<string>;
  reclaimedReadEdit?: number;
}

interface ScopedSession<Value> {
  workspace: string;
  panelId: string;
  createdAt: number;
  session: Session<Value>;
}

const sharedSessions: { [Field in keyof DraftMediaFields]: Map<string, ScopedSession<DraftMediaFields[Field]>> } = {
  shots: new Map(),
  quotes: new Map(),
};
let watchingSharedSessions = false;

function watchSharedSessions(): void {
  if (watchingSharedSessions || !api.workspace?.onState) return;
  watchingSharedSessions = true;
  api.workspace.onState((state) => {
    if (!state?.panels) return;
    for (const sessions of Object.values(sharedSessions)) {
      for (const [key, entry] of sessions) {
        if (entry.workspace === state.workspace && state.panels[entry.panelId]?.createdAt !== entry.createdAt) {
          sessions.delete(key);
        }
      }
    }
  });
}

function hasPending<Value>(session: Session<Value>): boolean {
  return Boolean(session.pending.length || session.pendingReads.size);
}

/** 热更新时新 preload 可能连着仍在运行的旧主进程。只有通道确实不存在时才能使用本窗草稿。 */
export function isMissingDraftHandler(error: unknown, channel: 'chat:claimDraftMedia' | 'chat:getDraftReads' | 'chat:startDraftRead'): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.endsWith(`No handler registered for '${channel}'`);
}

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function matchesWrite(field: keyof DraftMediaFields, a: readonly unknown[], b: readonly unknown[]): boolean {
  if (sameItems(a, b)) return true;
  if (field === 'shots' || a.length !== b.length) return false;
  // IPC 会克隆引用和风格卡，不能按对象地址判断。只在重试核对时比较完整内容。
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** 接管之前只显示本次新增内容，接管之后在主进程的快照上重放这段时间的修改。 */
export function useDraftMedia<Field extends keyof DraftMediaFields>(
  panelId: string,
  field: Field,
  readLocal: () => DraftMediaFields[Field],
  hostKey?: string,
  scope?: DraftScope,
) {
  type Value = DraftMediaFields[Field];

  const claimDraft = api.chat.claimDraftMedia;
  const saveDraft = api.chat.setDraftMedia;
  const shared = Boolean(claimDraft && saveDraft)
    && (api.mode === 'main' || api.mode === 'floating')
    && !hostKey?.startsWith('embedded:') && !hostKey?.startsWith('widget:');
  const workspace = scope?.workspace;
  const createdAt = scope?.createdAt;
  const scopeKey = shared && workspace !== undefined && createdAt !== undefined
    ? JSON.stringify([workspace, panelId, createdAt, hostKey]) : null;
  const sessions: Map<string, ScopedSession<Value>> = sharedSessions[field];
  const session = useMemo<Session<Value>>(() => {
    const initial = readLocal();
    return {
      active: false,
      backend: shared ? 'detecting' : 'local',
      initial,
      value: shared ? [] as Value : initial,
      status: shared ? 'loading' : 'ready',
      token: null,
      claim: 0,
      edit: 0,
      pending: [],
      writes: [],
      appliedReads: new Set(),
      pendingReads: new Set(),
    };
  }, [panelId, field, hostKey, shared, scopeKey]);

  const readView = () => ({ session, value: session.value, status: session.status, backend: session.backend });
  const [view, setView] = useState(readView);
  const publish = () => setView(readView());
  const current = view.session === session ? view : session;
  const ownsScope = () => scopeKey === null || sessions.get(scopeKey)?.session === session;
  const releaseScope = () => {
    if (scopeKey !== null && ownsScope() && !session.active && !hasPending(session)) sessions.delete(scopeKey);
  };

  const unavailable = () => {
    session.token = null;
    session.status = 'unavailable';
    publish();
  };

  const acknowledgeEdits = (write: Write<Value>) => {
    session.pending = session.pending.filter(edit => edit.seq > write.seq);
    session.writes = session.writes.filter(entry => entry.seq > write.seq);
  };

  const persist = () => {
    const token = session.token;
    if (token === null || !saveDraft) return;
    const write = { seq: session.edit, value: session.value, readIds: [...session.pendingReads] };
    session.writes.push(write);
    // 按本窗操作顺序发出。主进程同步验 token，已离开的窗口无法覆盖后来接管的窗口。
    void saveDraft(panelId, field, token, write.value, write.readIds).then(
      (accepted) => {
        if (!ownsScope() || session.token !== token) return;
        if (accepted) {
          acknowledgeEdits(write);
          for (const id of write.readIds) session.pendingReads.delete(id);
          releaseScope();
          return;
        }
        session.writes = session.writes.filter(entry => entry !== write);
        if (!session.active || write.seq !== session.edit) return;
        // 归档和立刻重开可能合并为同一帧。组件仍在，但先前的凭据已撤销。
        if (write.readIds.length && session.reclaimedReadEdit !== write.seq) {
          session.reclaimedReadEdit = write.seq;
          claim();
        } else {
          unavailable();
        }
      },
      () => {
        if (session.active && ownsScope() && session.token === token && write.seq === session.edit) unavailable();
      },
    );
  };

  const claim = () => {
    if (!claimDraft) return;
    session.status = 'loading';
    const request = ++session.claim;
    publish();
    const isCurrent = () => session.active && ownsScope() && session.claim === request;
    void claimDraft(panelId, field).then(
      (reply) => {
        if (!isCurrent()) return;
        if (!reply) {
          unavailable();
          return;
        }
        session.backend = 'shared';
        const base = reply.value ?? session.initial;
        if (reply.value !== null) {
          // 可能写入成功而回执丢失。从最新到最早找已应用的快照，只重放之后的编辑。
          for (let i = session.writes.length - 1; i >= 0; i--) {
            const write = session.writes[i];
            if (!matchesWrite(field, reply.value, write.value)) continue;
            // 只凭快照能核对媒体。读取批次仍随新凭据重送，等明确回执再清。
            acknowledgeEdits(write);
            break;
          }
        }
        session.writes = [];
        session.value = session.pending.reduce((value, edit) => edit.apply(value), base);
        session.token = reply.token;
        session.status = 'ready';
        publish();
        const changed = reply.value === null ? session.value.length > 0 : !sameItems(session.value, reply.value);
        if (changed || session.pendingReads.size) persist();
        else session.pending = [];
      },
      (error: unknown) => {
        if (!isCurrent()) return;
        if (session.backend !== 'detecting' || !isMissingDraftHandler(error, 'chat:claimDraftMedia')) {
          unavailable();
          return;
        }
        session.backend = 'local';
        session.value = session.pending.reduce((value, edit) => edit.apply(value), session.initial);
        session.pending = [];
        session.status = 'ready';
        publish();
      },
    );
  };

  useLayoutEffect(() => {
    if (scopeKey !== null && workspace !== undefined && createdAt !== undefined) {
      watchSharedSessions();
      const previous = sessions.get(scopeKey)?.session;
      if (previous && previous !== session && hasPending(previous)) {
        // 跨挂载交接未确认的编辑和写入凭据快照，新的接管回执负责核对后重放。
        session.backend = previous.backend;
        session.initial = previous.initial;
        session.value = previous.value;
        session.edit = previous.edit;
        session.pending = previous.pending;
        session.writes = previous.writes;
        session.pendingReads = previous.pendingReads;
        session.appliedReads = new Set(previous.pendingReads);
      }
      sessions.set(scopeKey, { workspace, panelId, createdAt, session });
    }
    session.active = true;
    session.token = null;
    if (session.backend !== 'local') claim();
    return () => {
      session.active = false;
      session.claim += 1;
      // 保留仍在途的写入回执。同一作用域被新挂载接手后，旧回执已无权改这份账。
      if (scopeKey === null) session.token = null;
      releaseScope();
    };
  }, [session]);

  const setValue = useCallback((action: SetStateAction<Value>) => {
    if (!session.active || !ownsScope()) return;
    const apply = typeof action === 'function' ? action : () => action;
    const next = apply(session.value);
    if (sameItems(session.value, next)) return;
    session.value = next;
    if (session.backend !== 'local') session.pending.push({ seq: ++session.edit, apply });
    publish();
    persist();
  }, [session]);

  const takeReads = useCallback((completed: DraftReadResult[]) => {
    if (!session.active || !ownsScope() || field !== 'shots') return [];
    const fresh = completed.filter(read => !session.appliedReads.has(read.id));
    if (!fresh.length) return [];
    for (const read of fresh) {
      session.appliedReads.add(read.id);
      session.pendingReads.add(read.id);
    }
    const additions = fresh.flatMap(read => read.shots);
    if (additions.length) setValue(previous => [...previous, ...additions] as Value);
    else persist();
    return fresh;
  }, [session, field, setValue]);

  return {
    value: current.value,
    status: current.status,
    localOnly: current.backend === 'local',
    setValue,
    takeReads,
    getValue: () => session.value,
    isReady: () => session.active && ownsScope() && session.status === 'ready',
    retry: () => { if (session.active && ownsScope() && session.status === 'unavailable') claim(); },
  };
}
