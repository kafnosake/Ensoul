import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { OutboxItem } from '../../../shared/types';
import { api } from '../../core/api';
import { useWorkspace, workspaceNow } from '../../core/useWorkspace';
import { fmtTime } from './format';
import { t } from '../../core/i18n';
import { copyText } from '../../ui/clipboard';
import { errText, submitQueueEdit } from './outboxEdit';
import { imeOwnsKey, isImeComposing } from './imeKeys';

interface QueueDraft {
  original: string;
  text: string;
  phase: 'editing' | 'saving' | 'orphan';
  reason?: string;
  copyState?: 'done' | 'failed';
}

interface DraftScope {
  key: string;
  workspace: string;
  panelId: string;
  createdAt: number | undefined;
}

type QueueDrafts = ReadonlyMap<string, QueueDraft>;
const EMPTY_DRAFTS: QueueDrafts = new Map();
const draftCache = new Map<string, { scope: DraftScope; items: QueueDrafts }>();
const draftListeners = new Map<string, Set<() => void>>();
let stopWatching: (() => void) | undefined;
let refreshMarker: HTMLElement | null = null;

const readDrafts = (key: string): QueueDrafts => draftCache.get(key)?.items ?? EMPTY_DRAFTS;

function notifyDrafts(key: string) {
  for (const listener of draftListeners.get(key) ?? []) listener();
}

function subscribeDrafts(key: string, listener: () => void) {
  let listeners = draftListeners.get(key);
  if (!listeners) draftListeners.set(key, listeners = new Set());
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) draftListeners.delete(key);
  };
}

function updateRefreshMarker(workspace: string) {
  // Tab switches and question cards can unmount Outbox while the edits are still in memory.
  const pending = [...draftCache.values()].some(({ scope, items }) => scope.workspace === workspace &&
    [...items.values()].some(edit => edit.phase !== 'editing' || edit.text !== edit.original));
  if (pending && !refreshMarker && typeof document !== 'undefined' && document.body) {
    refreshMarker = document.createElement('span');
    refreshMarker.hidden = true;
    refreshMarker.setAttribute('data-ensoul-refresh-draft', 'true');
    document.body.append(refreshMarker);
  } else if (!pending) {
    refreshMarker?.remove();
    refreshMarker = null;
  }
}

function releaseWorkspaceListener() {
  if (draftCache.size) return;
  stopWatching?.();
  stopWatching = undefined;
}

function writeDrafts(scope: DraftScope, drafts: QueueDrafts) {
  if (drafts.size) {
    draftCache.set(scope.key, { scope, items: drafts });
    stopWatching ??= api.workspace.onState(ws => {
      if (!ws?.panels) return;
      // Changing the workspace's file root keeps the panel table. An absent/replaced panel
      // is closed even if its cached edits were entered under an earlier root.
      for (const [key, { scope: saved }] of draftCache) {
        const live = ws.panels[saved.panelId];
        if (live && live.createdAt === saved.createdAt) continue;
        draftCache.delete(key);
        notifyDrafts(key);
      }
      releaseWorkspaceListener();
      updateRefreshMarker(ws.workspace ?? '');
    });
  } else {
    draftCache.delete(scope.key);
    releaseWorkspaceListener();
  }
  updateRefreshMarker(workspaceNow()?.workspace ?? scope.workspace);
  notifyDrafts(scope.key);
}

function writeDraft(scope: DraftScope, id: string, draft: QueueDraft | null) {
  const next = new Map(readDrafts(scope.key));
  if (draft) next.set(id, draft);
  else next.delete(id);
  writeDrafts(scope, next);
}

/**
 * 排队条：还没发出去的那些话，摆在输入框**上面**。
 *
 * 两段，语义完全不同：
 *   · **排队的**：等这一整轮跑完，队首那条自动发出去，成为新的一轮。
 *     用户可以把接下来几件事一次都摆上，不用盯着它什么时候停；
 *   · **插进去的**：已经送进此刻正在跑的那一轮了，模型做完手头这一步就会读到。
 *     它不排队 —— 这一轮还没结束它就已经生效了。
 *
 * 「插队」按钮就是把上面那段的某一条**提到**下面那段：这是两条边界之间唯一的门。
 *
 * 数据两头都从主进程拿（`chat:outbox` 问一次 + `chat:steer` 听广播），
 * 队列那一段其实也躺在面板上（panel.outbox），跟着工作区快照一起回来 ——
 * 但**不要**只信快照：插话盒子不在快照里（它只在主进程内存里）。
 */
export function Outbox({
  panelId,
  queue,
  busy,
  restartArmed,
}: {
  panelId: string;
  /** 排队的话（面板上的 outbox，跟着工作区快照回来） */
  queue: OutboxItem[];
  /** 它此刻在不在跑 —— 不在跑就插不了队（挂着重启时是例外，见下） */
  busy: boolean;
  /** 挂着"等全部会话结束就重启"：这时候"插队"= 不等重启、现在就发 */
  restartArmed?: boolean;
}) {
  /** 插话盒子的镜像（主进程内存里那份，靠广播同步） */
  const [steer, setSteer] = useState<OutboxItem[]>([]);
  /**
   * 此刻在跑的那一轮（空串 = 没在跑）。
   *
   * 「插队」要带上它：用户点这一下的时候，他等着的是**这一轮**。
   * 不传的话主进程只能答"这块面板有没有在跑"，A 刚结束、B 刚起来时那句话就进了 B。
   * 两条来源，都是主进程：挂载时问一次（chat:outbox）+ 之后听广播（chat:running）。
   */
  const [runId, setRunId] = useState('');
  // The same renderer can remount this panel when a tab or a question card takes its place.
  const ws = useWorkspace();
  const workspace = ws?.workspace ?? '';
  const createdAt = ws?.panels[panelId]?.createdAt;
  const scope: DraftScope = { key: JSON.stringify([workspace, panelId, createdAt]), workspace, panelId, createdAt };
  const subscribe = useCallback((listener: () => void) => subscribeDrafts(scope.key, listener), [scope.key]);
  const snapshot = useCallback(() => readDrafts(scope.key), [scope.key]);
  const drafts = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [focusEditId, setFocusEditId] = useState('');
  const ime = useRef({ key: '', composing: false, endedAt: 0 });
  /** 插不进去时的说法（"它没在跑"这类）—— 摆在条上，别用弹窗 */
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    void api.chat.outbox(panelId).then((r) => {
      if (!alive) return;
      if (Array.isArray(r?.steer)) setSteer(r.steer);
      if (typeof r?.runId === 'string') setRunId(r.runId);
    });
    const off = api.chat.onSteer((p) => {
      if (p.panelId === panelId) setSteer(Array.isArray(p.items) ? p.items : []);
    });
    const offRunning = api.chat.onRunning((p) => {
      if (p.panelId === panelId) setRunId(p.running ? String(p.runId ?? '') : '');
    });
    return () => {
      alive = false;
      off();
      offRunning();
    };
  }, [panelId]);

  useEffect(() => {
    // If the original has left the queue, retain the change as a copyable recovery card.
    // A save in flight stays bound to its receipt, which may still confirm success.
    const latest = readDrafts(scope.key);
    if (latest.size === 0) return;
    const live = new Set(queue.map(item => item.id));
    let next: Map<string, QueueDraft> | undefined;
    for (const [id, edit] of latest) {
      if (edit.phase !== 'editing' || live.has(id)) continue;
      next ??= new Map(latest);
      if (edit.text === edit.original) next.delete(id);
      else next.set(id, { ...edit, phase: 'orphan', reason: edit.reason || t('这条在改的时候已经离队（队首开始发送了）') });
    }
    if (next) writeDrafts(scope, next);
  }, [queue, drafts, scope.key]);

  /**
   * 通用操作的回执处理（插队、移出队列这些）。
   *
   * 两种失败形态都要接住：**返回了但 ok=false**（带不带 error 都算失败）、
   * 以及 **Promise 被拒绝 / IPC 异常**。从前只认"带 error 那一种"，
   * 于是 `ok=false` 不带原因和 rejection 都变成静默的"点了没反应"。
   */
  const act = (p: Promise<{ ok: boolean; error?: string }>) => {
    setErr('');
    void p.then(
      (r) => {
        if (!r?.ok) setErr(r?.error || t('操作没成功（主进程没给原因）'));
      },
      (e) => setErr(t('操作没成功：') + errText(e)),
    );
  };

  const editText = (id: string, text: string) => {
    const edit = readDrafts(scope.key).get(id);
    if (edit?.phase === 'editing' && edit.text !== text) writeDraft(scope, id, { ...edit, text });
  };

  const cancelEdit = (id: string) => {
    if (readDrafts(scope.key).get(id)?.phase === 'editing') writeDraft(scope, id, null);
  };

  const submitEdit = (id: string, input?: string) => {
    const edit = readDrafts(scope.key).get(id);
    if (edit?.phase !== 'editing') return;
    const text = input ?? edit.text;
    setErr('');
    const saving: QueueDraft = { ...edit, text, phase: 'saving', reason: undefined };
    writeDraft(scope, id, saving);
    void submitQueueEdit({
      save: () => api.chat.queueEdit(panelId, id, text),
      stillQueued: async () => {
        // The renderer can lag the main process when the queue starts its next turn.
        const r = await api.chat.outbox(panelId);
        return (Array.isArray(r?.queue) ? r.queue : []).some(x => x.id === id);
      },
      describeError: errText,
      texts: { rejected: t('保存没成功：'), notOk: t('保存没成功（主进程没给原因）') },
    }).then(out => {
      // Only this attempt may close or recover its own row, even after unmounting.
      if (readDrafts(scope.key).get(id) !== saving) return;
      writeDraft(scope, id, out.kind === 'saved' ? null : {
        ...saving, phase: out.detached ? 'orphan' : 'editing', reason: out.reason,
      });
    });
  };

  const copyOrphan = async (id: string, edit: QueueDraft) => {
    if (readDrafts(scope.key).get(id) !== edit) return;
    const attempt: QueueDraft = { ...edit, copyState: undefined };
    writeDraft(scope, id, attempt);
    const ok = await copyText(edit.text);
    if (readDrafts(scope.key).get(id) !== attempt) return;
    writeDraft(scope, id, { ...attempt, copyState: ok ? 'done' : 'failed' });
  };

  const orphans = [...drafts].filter(([, edit]) => edit.phase === 'orphan');
  if (!queue.length && !steer.length && !err && !orphans.length) return null;

  return (
    <div className="outbox">
      {err && <div className="outbox-err">{err}</div>}

      {orphans.map(([id, edit]) => (
        <div className="outbox-orphan" key={id}>
          <div className="outbox-orphan-head">
            <span className="outbox-orphan-tag">{t('这条已离队')}</span>
            <span className="outbox-orphan-why">{edit.reason}</span>
          </div>
          <div className="outbox-orphan-text" title={edit.text}>
            {edit.text}
          </div>
          <div className="outbox-orphan-acts">
            <button type="button" className="outbox-btn" aria-live="polite" onClick={() => void copyOrphan(id, edit)}>
              {edit.copyState === 'done' ? t('已复制') : edit.copyState === 'failed' ? t('复制失败，可重试') : t('复制改写文本')}
            </button>
            <button className="outbox-btn" onClick={() => writeDraft(scope, id, null)}>
              {t('知道了')}
            </button>
          </div>
        </div>
      ))}

      {/* 插进去的那些：已经在往正在跑的那一轮里送了，标一句"等它这一步做完就进" */}
      {steer.length > 0 && (
        <div className="outbox-sec">
          <span className="outbox-tag is-steer">{t('插话中')}</span>
          {steer.map((it) => {
            /*
             * 这一条是不是奔着**已经结束**的那一轮去的。
             *
             * 主进程收尾时会把没领走的插话重投进队列（一句话都不丢），所以正常情况下
             * 它自己会消失。但那一小段窗口里条目还挂在"插话中"下面 —— 标一句真话，
             * 比让它看起来还在生效要诚实。**只是标注**，不弹确认、不拦任何操作。
             */
            const stale = Boolean(it.run && runId && it.run !== runId);
            return (
              <div className="outbox-row is-steer" key={it.id}>
                <span className="outbox-text">{it.text}</span>
                {it.images?.length ? <span className="outbox-pic">{it.images.length} 图</span> : null}
                {stale ? <span className="outbox-time">{t('那轮已结束，收尾时自动进队列')}</span> : null}
              </div>
            );
          })}
        </div>
      )}

      {/* 排队的那些：这一轮跑完自动接上，从队首开始 */}
      {queue.length > 0 && (
        <div className="outbox-sec">
          <span className="outbox-tag">{t('排队')}{queue.length}</span>
          {queue.map((it, i) => {
            const draft = drafts.get(it.id);
            const editing = draft?.phase === 'orphan' ? undefined : draft;
            const saving = editing?.phase === 'saving';
            const fieldKey = scope.key + it.id;
            return (
              <div className={editing ? 'outbox-row is-editing' : 'outbox-row'} key={it.id}>
                {editing ? (
                  <>
                    <input
                      key={fieldKey}
                      className="outbox-edit"
                      value={editing.text}
                      autoFocus={focusEditId === fieldKey}
                      readOnly={saving}
                      onChange={(e) => editText(it.id, e.target.value)}
                      onCompositionStart={() => {
                        ime.current = { key: fieldKey, composing: true, endedAt: 0 };
                      }}
                      onCompositionEnd={(e) => {
                        if (ime.current.key === fieldKey || !ime.current.composing) {
                          ime.current = { key: fieldKey, composing: false, endedAt: Date.now() };
                        }
                        editText(it.id, e.currentTarget.value);
                      }}
                      onKeyDown={(e) => {
                        const ownsField = ime.current.key === fieldKey;
                        const composing = ownsField && ime.current.composing;
                        if (composing || imeOwnsKey(e, ownsField ? ime.current.endedAt : 0)) {
                          if (ownsField && !composing && !isImeComposing(e)) ime.current.endedAt = 0;
                          return;
                        }
                        if (e.key === 'Enter') submitEdit(it.id, e.currentTarget.value);
                        if (e.key === 'Escape') cancelEdit(it.id);
                      }}
                    />
                    <button
                      className="outbox-btn"
                      title={t('保存（回车）')}
                      disabled={saving}
                      onClick={() => submitEdit(it.id)}
                    >
                      {saving ? t('存…') : t('存')}
                    </button>
                    <button
                      className="outbox-btn"
                      title={t('取消（Esc）')}
                      disabled={saving}
                      onClick={() => cancelEdit(it.id)}
                    >
                      {t('取消')}
                    </button>
                    {editing.reason ? <span className="outbox-edit-err">{editing.reason}</span> : null}
                  </>
                ) : (
                  <>
                    {/* 序号只对"排在谁前面"有意义 —— 第一条就是这一轮跑完要发的 */}
                    <span className="outbox-idx">{i + 1}</span>
                    <span className="outbox-text" title={it.text}>
                      {it.text}
                    </span>
                    {it.images?.length ? <span className="outbox-pic">{it.images.length} 图</span> : null}
                    <span className="outbox-time">{fmtTime(it.at)}</span>
                    <button
                      className="outbox-btn is-steer"
                      /* 这颗按钮**始终按得动** —— 它只表达一件事"这条我不等了"，
                         至于"优先到哪去"由主进程按此刻状态定：
                           在跑 → 送进正在跑的那一轮（下一步就读到）；
                           停了 → 抢在队里其他人前面立刻发。
                         原来写的是 disabled={!busy}，那等于**恰恰在最该用它的两个场合**
                         （挂着等重启、上一轮出错）按钮是死的。 */
                      title={
                        busy
                          ? t('插队：送进正在跑的那一轮')
                          : restartArmed
                            ? t('不等重启，现在就发这条')
                            : t('立刻发这条（不等队列）')
                      }
                      onClick={() => {
                        /*
                         * 带上 runId：告诉主进程"我要插的是**这一轮**"。
                         *
                         * busy 为假时传空 —— 那表示"我知道它没在跑，就是要现在发"，
                         * 主进程会照原样立刻发（这条路没变）。只有"我点的时候有一轮、
                         * 但我等的那轮已经没了"才会被拦住，并把这条留在原位。
                         */
                        /*
                         * 在跑、可还认不出是哪一轮（挂载时 chat:outbox 还没回来、广播也还没到）
                         * 就先不发：发出去等于 want 为空，主进程按老规矩「插给此刻在跑的随便
                         * 哪一轮」，这条可能落进不是用户瞄的那一轮。等一拍再点，条目仍在队里。
                         */
                        if (busy && !runId) {
                          setErr(t('还没认出这是哪一轮 —— 稍等一拍再点「插队」，这条还在队列里'));
                          return;
                        }
                        act(api.chat.queueSteer(panelId, it.id, busy ? runId : undefined));
                      }}
                    >
                      {t('插队')}
                    </button>
                    <button
                      className="outbox-btn"
                      title={t('改这句')}
                      onClick={() => {
                        if (readDrafts(scope.key).has(it.id)) return;
                        if (ime.current.key === fieldKey) ime.current = { key: '', composing: false, endedAt: 0 };
                        setFocusEditId(fieldKey);
                        writeDraft(scope, it.id, { original: it.text, text: it.text, phase: 'editing' });
                      }}
                    >
                      {t('改')}
                    </button>
                    <button
                      className="outbox-btn"
                      title={t('移出队列')}
                      onClick={() => act(api.chat.queueRemove(panelId, it.id))}
                    >
                      ×
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
