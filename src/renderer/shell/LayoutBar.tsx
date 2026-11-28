import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { readVersionedJson } from '../core/versioned-json';
import { MISSING_HASH, type FileVersion } from '../../shared/file-version';
import type { DockNode, LayoutPreset, SketchNode, Workspace } from '../../shared/types';
import { IconLayout, IconPlus } from '../ui/icons';
import { t } from '../core/i18n';

/**
 * 顶栏上的**布局切片**控件。
 *
 * 只有两件事，刻意不做第三件：
 *   1. **回到某个布局** —— 点那一格就切过去；
 *   2. **新增一个布局** —— 照**此刻屏幕上的样子**复制一份出来，然后在这一份上改。
 *
 * 于是"切片"就跟虚拟桌面一样好理解：新建 = 拷贝当前，改完自动存回当前那一格，
 * 点别格 = 回去。没有编辑器、没有树形面板、没有命名弹窗。
 *
 * 存哪儿：`.ensoul/state/layout-presets.json`（由宿主解析到固定应用数据目录）。
 * 为什么不让核心管：切片叫什么、存几份、放哪个文件，都是**用它的人**的事。
 * 核心只提供两个原语（api.layout.sketch / apply），它压根不知道有"切片"这回事。
 *
 * 为什么新插件不用改一行就能被记住：骨架里只有 kind / look / spec 这些"样子"，
 * 没有面板名单。插件甲声明了 kind=xxx，它的面板就自动能被存进切片、还原回来。
 */
type WriteResult = { ok: true } | { ok: false; stale?: boolean; conflict?: boolean };
type LayoutNote = 'read-failed' | 'conflict' | 'capture-failed' | 'edit-failed' | 'apply-failed' | 'unsaved' | 'save-failed';

export function LayoutBar({ ws }: { ws: Workspace | null }) {
  const [open, setOpen] = useState(false);
  const [slices, setSlices] = useState<LayoutPreset[]>([]);
  const [current, setCurrent] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [note, setNote] = useState<LayoutNote | null>(null);

  const curRef = useRef('');
  const slicesRef = useRef<LayoutPreset[]>([]);
  const workspaceRef = useRef(ws);
  workspaceRef.current = ws;
  const disk = useRef<{ version: FileVersion; data: Record<string, unknown> } | null>(null);
  const readGen = useRef(0);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFp = useRef('');
  /** 最近保存或由 apply 摆成的布局。null 表示等待 apply 的布局广播。 */
  const holdFp = useRef<string | null>(null);
  const fingerprintReady = useRef(false);
  const genRef = useRef(0);
  const actionRef = useRef(false);
  const writeChain = useRef<Promise<unknown>>(Promise.resolve());

  const select = useCallback((id: string) => {
    curRef.current = id;
    setCurrent(id);
  }, []);
  const showSlices = useCallback((list: LayoutPreset[]) => {
    slicesRef.current = list;
    setSlices(list);
  }, []);

  const load = useCallback(async (restoreSelection: boolean) => {
    const gen = ++readGen.current;
    disk.current = null;
    setReady(false);
    setNote(null);
    try {
      const { data, version } = await readVersionedJson(FILE, t('布局切片'));
      const doc = data === undefined ? { slices: [], current: '' } : readLayoutDoc(data);
      if (gen !== readGen.current) return;
      disk.current = { version, data: doc };
      showSlices(doc.slices);
      // 主窗口还呈现当前摆法。重读外部清单后，由用户重新选切片。
      const id = restoreSelection && doc.slices.some((slice) => slice.id === doc.current) ? doc.current : '';
      select(typeof id === 'string' ? id : '');
      pendingFp.current = '';
      fingerprintReady.current = false;
      setReady(true);
    } catch {
      if (gen === readGen.current) setNote('read-failed');
    }
  }, [select, showSlices]);

  /** 序列化当前实例的写入。磁盘已更新时保留对方的版本，由用户决定是否重读。 */
  const enqueueWrite = useCallback((next: LayoutPreset[], id: string, gen: number): Promise<WriteResult> => {
    const run = async (): Promise<WriteResult> => {
      if (gen !== genRef.current) return { ok: false, stale: true };
      const base = disk.current;
      if (!base) return { ok: false, stale: true };
      const data = { ...base.data, at: Date.now(), current: id, slices: next };
      try {
        const text = JSON.stringify(data, null, 2).replace(/\n/g, base.version.eol ?? '\n');
        const r = await api.fs.write(FILE, text, undefined, base.version, { allowMissing: base.version.hash === MISSING_HASH });
        if (r?.conflict || r?.reason === 'conflict') {
          disk.current = null;
          setReady(false);
          setNote('conflict');
          return { ok: false, conflict: true };
        }
        if (r?.ok !== true || !r.version?.hash) return { ok: false };
        disk.current = { version: r.version, data };
        return { ok: true };
      } catch {
        return { ok: false };
      }
    };
    const write = writeChain.current.then(run, run);
    writeChain.current = write;
    return write;
  }, []);

  const persist = async (next: LayoutPreset[], id: string) => {
    const result = await enqueueWrite(next, id, genRef.current);
    if (result.ok) {
      showSlices(next);
      select(id);
      setNote(null);
      return true;
    }
    if (!result.conflict && !result.stale) setNote('edit-failed');
    return false;
  };

  const captureLayout = useCallback(async () => {
    const state = workspaceRef.current;
    const [sketch, zoom] = await Promise.all([
      api.layout.sketch(),
      api.ui.getZoom().catch(() => 1),
    ]);
    if (!isSketch(sketch)) throw new Error(t('获取当前布局失败'));
    return {
      sketch, zoom, at: Date.now(),
      sidebar: localStorage.getItem('ensoul_show_monitor') !== 'false',
      floating: state?.floating,
      widgets: state?.widgets,
    };
  }, []);

  const updateSlice = useCallback((id: string, view: Awaited<ReturnType<typeof captureLayout>>) => {
    const next = slicesRef.current.map((item) => item.id === id ? { ...item, ...view } : item);
    showSlices(next);
    return next;
  }, [showSlices]);

  const saveCurrent = useCallback(async () => {
    const id = curRef.current;
    const pending = pendingFp.current;
    if (!id || !pending || actionRef.current || !disk.current) return;
    const gen = genRef.current;
    const isCurrent = () => gen === genRef.current && id === curRef.current && !actionRef.current && pending === pendingFp.current;
    let view: Awaited<ReturnType<typeof captureLayout>>;
    try {
      view = await captureLayout();
    } catch {
      if (isCurrent()) setNote('save-failed');
      return;
    }
    if (!isCurrent()) return;
    const next = updateSlice(id, view);
    const result = await enqueueWrite(next, id, gen);
    if (gen !== genRef.current) return;
    if (result.ok) {
      if (pending === pendingFp.current) {
        pendingFp.current = '';
        holdFp.current = pending;
      }
      setNote((previous) => previous === 'save-failed' ? null : previous);
    } else if (!result.conflict && !result.stale) {
      setNote('save-failed');
    }
  }, [captureLayout, enqueueWrite, updateSlice]);

  const clearTimer = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
  }, []);
  const queueSave = useCallback(() => {
    if (actionRef.current || !disk.current) return;
    clearTimer();
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void saveCurrent();
    }, 700);
  }, [clearTimer, saveCurrent]);

  useEffect(() => {
    void load(true);
    return () => {
      readGen.current++;
      genRef.current++;
      clearTimer();
    };
  }, [clearTimer, load]);

  // 相同摆法的广播无需重置防抖，包括聊天流继续更新时。
  useEffect(() => {
    if (!ws || !ready) return;
    const fp = fingerprint(ws.layout, ws.floating);
    if (!fingerprintReady.current || holdFp.current === null) {
      fingerprintReady.current = true;
      holdFp.current = fp;
      return;
    }
    if (actionRef.current || fp === pendingFp.current || !curRef.current) return;
    if (fp === holdFp.current && !pendingFp.current) return;
    pendingFp.current = fp;
    queueSave();
  }, [ws, ready, queueSave]);

  const runAction = async (action: (gen: number) => Promise<void>) => {
    if (actionRef.current || !disk.current) return;
    actionRef.current = true;
    const gen = ++genRef.current;
    clearTimer();
    setBusy(true);
    try {
      await action(gen);
    } catch {
      setNote('edit-failed');
    } finally {
      actionRef.current = false;
      setBusy(false);
      if (pendingFp.current) queueSave();
    }
  };

  const go = (slice: LayoutPreset) => runAction(async (gen) => {
    if (slice.id === curRef.current) return;
    const from = curRef.current;
    const pending = pendingFp.current;
    const prevHold = holdFp.current;
    // 先保存改过的旧摆法。apply 之后若再遇到写入冲突，旧摆法仍可找回。
    if (from && pending) {
      try {
        const next = updateSlice(from, await captureLayout());
        const result = await enqueueWrite(next, from, gen);
        if (!result.ok) {
          if (!result.conflict && !result.stale) setNote('save-failed');
          return;
        }
      } catch {
        setNote('capture-failed');
        return;
      }
    }

    holdFp.current = null;
    try {
      if (await api.layout.apply(slice.sketch, { floating: slice.floating, widgets: slice.widgets }) !== true) {
        throw new Error(t('切换失败，仍是原来的布局'));
      }
    } catch {
      holdFp.current = prevHold;
      setNote('apply-failed');
      return;
    }
    pendingFp.current = '';
    select(slice.id);
    setNote(null);
    const zoom = slice.zoom;
    if (typeof zoom === 'number' && Number.isFinite(zoom)) {
      void Promise.resolve().then(() => api.ui.setZoom(zoom)).catch(() => {});
    }
    if (typeof slice.sidebar === 'boolean') {
      window.dispatchEvent(new CustomEvent('ensoul:monitor-set', { detail: slice.sidebar }));
    }
    const result = await enqueueWrite(slicesRef.current, slice.id, gen);
    if (!result.ok && !result.conflict && !result.stale) setNote('unsaved');
  });

  const add = () => runAction(async () => {
    let view: Awaited<ReturnType<typeof captureLayout>>;
    try {
      view = await captureLayout();
    } catch {
      setNote('capture-failed');
      return;
    }
    const used = new Set(slicesRef.current.map((slice) => slice.name));
    let n = slicesRef.current.length + 1;
    while (used.has(t('布局 {n}', { n }))) n++;
    const slice: LayoutPreset = { id: 'slice-' + crypto.randomUUID(), name: t('布局 {n}', { n }), ...view };
    const from = curRef.current;
    const next = pendingFp.current && from
      ? slicesRef.current.map((item) => item.id === from ? { ...item, ...view } : item)
      : slicesRef.current;
    const saved = await persist([...next, slice], slice.id);
    if (saved) {
      pendingFp.current = '';
      holdFp.current = fingerprint(workspaceRef.current?.layout, workspaceRef.current?.floating);
    }
  });

  const commitRename = (id: string, newName: string) => runAction(async () => {
    const name = newName.trim();
    setEditingId(null);
    if (!name || !slicesRef.current.some((item) => item.id === id && item.name !== name)) return;
    const next = slicesRef.current.map((item) => item.id === id ? { ...item, name } : item);
    await persist(next, curRef.current);
  });

  const drop = (id: string, event: React.MouseEvent) => {
    event.stopPropagation();
    return runAction(async () => {
      const next = slicesRef.current.filter((slice) => slice.id !== id);
      const droppingCurrent = curRef.current === id;
      const saved = await persist(next, droppingCurrent ? '' : curRef.current);
      if (saved && droppingCurrent) pendingFp.current = '';
    });
  };

  const retrySave = async () => {
    if (note === 'read-failed' || note === 'conflict') {
      await load(false);
    } else if (note === 'save-failed' && pendingFp.current) {
      clearTimer();
      await saveCurrent();
    } else {
      await runAction(async (gen) => {
        const result = await enqueueWrite(slicesRef.current, curRef.current, gen);
        if (result.ok) setNote(null);
      });
    }
  };

  return (
    <div className="lb">
      <button
        className={`lb-btn${open ? ' is-on' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={t('布局切片：切到另一套摆法，或照现在这套复制一格出来改')}
      >
        <IconLayout />
      </button>

      {open && (
        <>
          <div className="lb-mask" onClick={() => setOpen(false)} />
          <div className="lb-pop">
            <div className="lb-head">{t('布局切片')}</div>

            {slices.map((s) => {
              const on = s.id === current;
              return (
                <button
                  key={s.id}
                  className={`lb-item${on ? ' is-on' : ''}`}
                  disabled={busy || !ready}
                  onClick={() => void go(s)}
                  title={on ? `${s.name}（当前）` : `切到 ${s.name}`}
                >
                  <span className="lb-pv">
                    <Preview node={s.sketch} />
                  </span>
                  {editingId === s.id ? (
                    <input
                      className="lb-name-input"
                      value={editingName}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setEditingName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRename(s.id, editingName);
                        if (e.key === 'Escape') setEditingId(null);
                      }}
                      onBlur={() => void commitRename(s.id, editingName)}
                    />
                  ) : (
                    <span
                      className="lb-name"
                      title={t('双击改名')}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setEditingId(s.id);
                        setEditingName(s.name);
                      }}
                    >
                      {s.name}
                    </span>
                  )}

                  {on && <span className="lb-badge">{t('当前')}</span>}
                  {slices.length > 1 && (
                    <span className="lb-x" title={t('删掉这一格（布局本身不动）')} onClick={(e) => void drop(s.id, e)}>
                      ✕
                    </span>
                  )}
                </button>
              );
            })}

            {note && (
              <div
                className={`lb-note${note === 'apply-failed' || note === 'capture-failed' ? ' is-fail' : ' is-warn'}`}
                role="status"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '2px 8px 8px',
                  fontSize: 11.5,
                  lineHeight: 1.5,
                  color: note === 'apply-failed' ? 'var(--danger)' : 'var(--warn)',
                }}
              >
                <span>
                  {t(NOTES[note])}
                </span>
                {(note === 'read-failed' || note === 'conflict' || note === 'save-failed' || note === 'unsaved') && (
                  <button
                    className="lb-note-retry"
                    disabled={busy}
                    onClick={() => void retrySave()}
                    style={{
                      flex: 'none',
                      padding: '1px 6px',
                      fontSize: 11,
                      lineHeight: 1.5,
                      color: 'var(--text)',
                      background: 'var(--card)',
                      border: '1px solid var(--line)',
                      borderRadius: 5,
                      cursor: 'pointer',
                    }}
                  >
                    {note === 'read-failed' || note === 'conflict' ? t('重新读取') : t('重试保存')}
                  </button>
                )}
              </div>
            )}

            {ready && !slices.length && <div className="lb-empty">{t('还没有切片，先照现在的样子存一格')}</div>}

            <button className="lb-add" disabled={busy || !ready} onClick={() => void add()} title={t('照现在的样子复制一格出来，然后在这一格上改')}>
              <IconPlus />
              <span>{t('照现在的布局新增一格')}</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}


/**
 * 算出一份摆法的**指纹**：形状、槽位包含哪些面板、各组当前切到第几个。
 * 只要指纹变了，就说明屏幕上的布局真被拖动或切标签了；
 * 对话流式输出、标题更新、模型状态变化等不会改变这个串，因此不会重置 700ms 计时器。
 */
function fingerprint(node: DockNode | null | undefined, floating?: Array<{ root: DockNode }>): string {
  if (!node) return '';
  const walk = (n: DockNode): string => {
    if (n.type === 'tabs') {
      return 'T[' + n.active + ':' + (n.panels || []).join(',') + ']';
    }
    if (n.type === 'split') {
      const kids = n.children || [];
      const r = Math.round((Number(n.ratio) || 0.5) * 100);
      return 'S(' + n.direction + ':' + r + '<' + (kids[0] ? walk(kids[0]) : '') + '|' + (kids[1] ? walk(kids[1]) : '') + '>)';
    }
    return '';
  };
  const mainFp = walk(node);
  const floatFp = (floating || []).map((w) => walk(w.root)).join(';');
  return mainFp + (floatFp ? '//' + floatFp : '');
}

const FILE = '.ensoul/state/layout-presets.json';

const NOTES: Record<LayoutNote, string> = {
  'read-failed': '布局切片无法读取，请检查文件后重试',
  conflict: '布局切片文件已变更，请重新读取',
  'capture-failed': '获取当前布局失败',
  'edit-failed': '布局切片未保存，请重试操作',
  'apply-failed': '切换失败，仍是原来的布局',
  unsaved: '已切换，未保存',
  'save-failed': '布局改动没存下来',
};

function isSketch(value: unknown): value is SketchNode {
  if (!value || typeof value !== 'object') return false;
  const node = value as SketchNode;
  if (node.type === 'tabs') {
    return Array.isArray(node.slots) && node.slots.every((slot) => slot && typeof slot.kind === 'string');
  }
  return node.type === 'split' && Array.isArray(node.children) && node.children.length === 2 && node.children.every(isSketch);
}

function readLayoutDoc(data: unknown): Record<string, unknown> & { slices: LayoutPreset[]; current?: string } {
  const doc = data as { slices?: unknown; current?: unknown } | null;
  const ids = new Set<string>();
  if (!doc || !Array.isArray(doc.slices) || (doc.current !== undefined && typeof doc.current !== 'string')) {
    throw new Error(t('布局切片文件格式无效'));
  }
  for (const slice of doc.slices) {
    if (typeof slice?.id !== 'string' || !slice.id || ids.has(slice.id)
      || typeof slice.name !== 'string' || !isSketch(slice.sketch)
      || (slice.floating !== undefined && !Array.isArray(slice.floating))
      || (slice.widgets !== undefined && !Array.isArray(slice.widgets))) {
      throw new Error(t('布局切片文件格式无效'));
    }
    ids.add(slice.id);
  }
  return doc as Record<string, unknown> & { slices: LayoutPreset[]; current?: string };
}

/**
 * 一格切片的**缩略示意图** —— 直接用骨架画，不截图。
 * 所以拉一格大一点小一点、换台机器，图都跟着准，也不用存任何图片。
 */
function Preview({ node }: { node: SketchNode }) {
  if (!node || (node.type !== 'tabs' && node.type !== 'split')) return <span className="lb-pv-blank" />;
  if (node.type === 'tabs') {
    const n = Math.max(1, Math.min(node.slots?.length ?? 0, 4));
    return (
      <span className={`lb-pv-tabs n${n}`}>
        {Array.from({ length: n }, (_, i) => (
          <i key={i} />
        ))}
      </span>
    );
  }
  const kids = node.children ?? [];
  if (kids.length < 2) return <span className="lb-pv-blank" />;
  const r = Math.max(0.08, Math.min(0.92, Number(node.ratio) || 0.5));
  return (
    <span className={`lb-pv-split ${node.direction === 'column' ? 'col' : 'row'}`}>
      <span style={{ flex: r }}>
        <Preview node={kids[0]} />
      </span>
      <span style={{ flex: 1 - r }}>
        <Preview node={kids[1]} />
      </span>
    </span>
  );
}
