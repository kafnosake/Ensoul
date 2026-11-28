import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { copyText } from './clipboard';
import { errorText, readFileTextPreview } from './file-text-preview';
import { isImagePath, isTextPreviewPath, nameOf, openInViewer, toAbs } from './file-open';
import { useContextMenuPosition } from './context-menu-position';
import { activePanelId, focusedPanelId } from './active-panel';

/** 每扇窗口共用一份文件菜单，portal 到 body 避免被面板边界裁切。 */
export interface ArtifactMenuItem {
  id: string;
  label: string;
  /** 右侧那行灰字（比如「默认看图程序」） */
  hint?: string;
  disabled?: boolean;
  /** 画一条分隔线在这儿之前 */
  sep?: boolean;
  run(): void | Promise<void>;
}

interface MenuState {
  x: number;
  y: number;
  /** 用户右键的那个路径（原样，可能是相对的） */
  path: string;
  /** 标题那一行：文件名 */
  title: string;
  items: ArtifactMenuItem[];
}

let current: MenuState | null = null;
const subs = new Set<(s: MenuState | null) => void>();

function emit(s: MenuState | null) {
  current = s;
  subs.forEach((f) => f(s));
}

/** 菜单关闭后，来源窗口仍能显示异步操作的结果。 */
interface ArtifactNote {
  kind: 'ok' | 'fail';
  /** 已经翻成人话的那一句 */
  text: string;
  /** ok 是拷过去的那一份（「在文件夹里显示」定位它）；fail 是源文件（重试要用） */
  path: string;
  /** 失败时重跑同一条动作（源文件不变，再挑一次落点） */
  retry?: () => void;
  /** 出发时的序号：迟到的旧回执不许改写新的那条 */
  seq: number;
}

let saveNote: ArtifactNote | null = null;
const noteSubs = new Set<(n: ArtifactNote | null) => void>();
/** 只显示最近一次操作的回执 */
let noteSeq = 0;
/** 成功那条自己收的定时器（失败那条不自动收，留着让人点「重试」） */
let noteTimer: ReturnType<typeof setTimeout> | null = null;

/** 成功回执留多久：够看见、够点「在文件夹里显示」，又不长期碍事 */
const NOTE_OK_MS = 6000;

function emitNote(n: ArtifactNote | null) {
  if (noteTimer) {
    clearTimeout(noteTimer);
    noteTimer = null;
  }
  saveNote = n;
  noteSubs.forEach((f) => f(n));
  if (n && n.kind === 'ok') {
    const seq = n.seq;
    noteTimer = setTimeout(() => {
      noteTimer = null;
      /* 这几秒里又来过一条（新一次另存为）就别撤它 */
      if (!saveNote || saveNote.seq !== seq) return;
      emitNote(null);
    }, NOTE_OK_MS);
  }
}

/** 手动关掉这条回执（✕ 那一下） */
export function closeSaveNote(): void {
  emitNote(null);
}

/** 保存成功可定位新文件，失败可重试，取消时收起提示。 */
async function runSaveAs(raw: string): Promise<void> {
  const seq = ++noteSeq;
  /* 出发就把上一条撤掉：按键那一下界面要立刻有反应，别拖着旧回执 */
  emitNote(null);
  let abs = '';
  try {
    abs = await absOf(raw);
  } catch {
    abs = '';
  }
  const landed = (n: Omit<ArtifactNote, 'seq'>) => {
    /* 迟到的回执：期间用户又触发了一次，这条已经不归它了 */
    if (noteSeq !== seq) return;
    emitNote({ ...n, seq });
  };
  const retry = () => void runSaveAs(raw);
  try {
    const r = await api.shell.saveCopy(abs);
    if (!r || typeof r !== 'object') {
      landed({ kind: 'fail', text: t('保存没成功（主进程没给原因）'), path: abs, retry });
      return;
    }
    if (r.ok && r.path) {
      landed({ kind: 'ok', text: t('已保存到 {p}', { p: r.path }), path: r.path });
      return;
    }
    /* 取消：什么都不弹。这一句 return 是本单的重点之一 */
    if (r.canceled) return;
    landed({
      kind: 'fail',
      text: t('另存失败：{why}', { why: r.error || t('（主进程没给原因）') }),
      path: abs,
      retry,
    });
  } catch (e: any) {
    landed({ kind: 'fail', text: t('另存失败：{why}', { why: String(e?.message ?? e) }), path: abs, retry });
  }
}

/** 相对 / 绝对都给回绝对路径（拿不到工作区根就按原样交出去） */
async function absOf(rel: string): Promise<string> {
  const raw = String(rel || '').trim();
  if (!raw) return '';
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('//')) return raw.replace(/\\/g, '/');
  let root = '';
  try {
    root = String((await api.fs.root()) || '');
  } catch {
    root = '';
  }
  return toAbs(raw, root) || raw;
}

async function copy(text: string): Promise<void> {
  if (!await copyText(text)) throw new Error(t('无法写入剪贴板'));
}

async function runPathAction(raw: string, action: (path: string) => Promise<string>) {
  const error = await action(await absOf(raw));
  if (error) throw new Error(error);
}

async function runMenuItem(item: ArtifactMenuItem, path: string) {
  const seq = ++noteSeq;
  emitNote(null);
  try {
    await item.run();
  } catch (error) {
    if (seq !== noteSeq) return;
    emitNote({ kind: 'fail', path, seq, text: t('{action}失败：{why}', { action: item.label, why: errorText(error) }) });
  }
}

/**
 * 只列出当前窗口能执行的文件操作。复制图片、复制文本按文件类型显示。
 */
function buildItems(rel: string, panelId: string): ArtifactMenuItem[] {
  const raw = String(rel || '').trim();
  const shell = api.shell;
  const items: ArtifactMenuItem[] = [{
    id: 'viewer',
    label: t('在内置查看器里打开'),
    hint: t('不离开窗口'),
    run: async () => {
      if (await openInViewer(raw, panelId) === false) throw new Error(t('无法打开文件：{path}', { path: raw }));
    },
  }];

  function addPathAction(id: string, label: string, action?: (path: string) => Promise<string>, hint?: string) {
    if (typeof action === 'function') items.push({ id, label, hint, run: () => runPathAction(raw, action) });
  }
  addPathAction('system', t('打开文件'), shell?.open, t('用系统默认程序'));
  addPathAction('openas', t('打开方式…'), shell?.openWith, t('挑一个程序'));

  if (typeof shell?.saveCopy === 'function') {
    items.push({ id: 'saveas', label: t('另存为…'), sep: true, run: () => runSaveAs(raw) });
  }
  items.push({
    id: 'copyPath', label: t('复制路径'),
    run: async () => copy(await absOf(raw)),
  });
  if (isImagePath(raw)) addPathAction('copyImage', t('复制图片'), shell?.copyImage);
  if (isTextPreviewPath(raw)) {
    items.push({
      id: 'copyBody', label: t('复制文件内容'),
      run: async () => {
        const workspace = await api.fs.root();
        const preview = await readFileTextPreview(raw, panelId, workspace);
        if (preview?.state === 'fail') throw new Error(preview.text);
        if (preview?.state !== 'ok') throw new Error(t('该文件无法复制为完整文本。'));
        await copy(preview.text);
      },
    });
  }
  addPathAction('reveal', t('在资源管理器中打开'), shell?.reveal);
  return items;
}

/**
 * 右键某个产物：出菜单。
 *
 * 参数就一个事件 + 路径 —— 多一类产物（比如以后的 .blend）只要接上这个调用，
 * 后缀下沉到 `buildItems` 里判，别在每个组件里再写一套 if。
 */
export function openArtifactMenu(e: React.MouseEvent, rel: string, extra?: ArtifactMenuItem[]): void {
  const raw = String(rel || '').trim();
  if (!raw) return;
  e.preventDefault();
  e.stopPropagation();
  const panelId = focusedPanelId(e.currentTarget) || activePanelId();
  const items = [...(extra || []), ...buildItems(raw, panelId)];
  emit({ x: e.clientX, y: e.clientY, path: raw, title: nameOf(raw), items });
}

/** 手动关（菜单自己点完一项也会关） */
export function closeArtifactMenu(): void {
  emit(null);
}

/**
 * 真正画菜单的那一层。**每个窗口壳里挂一个**（主窗 / 浮窗 / 挂件窗）——
 * 菜单只属于自己那扇窗，跨窗口既没有意义也做不到。
 */
export function ArtifactMenuHost() {
  const [state, setState] = useState<MenuState | null>(current);
  const boxRef = useRef<HTMLDivElement | null>(null);
  useContextMenuPosition(boxRef, state);
  /** 「另存为」那条回执 —— 跟菜单同一个宿主、但**各自独立**：菜单关了它还在 */
  const [note, setNote] = useState<ArtifactNote | null>(saveNote);

  useEffect(() => {
    const f = (s: MenuState | null) => {
      setState(s);
    };
    subs.add(f);
    return () => {
      subs.delete(f);
    };
  }, []);

  useEffect(() => {
    noteSubs.add(setNote);
    /* 挂载前就落下的那条（热更新、窗口壳晚一帧挂上）也要补画出来 */
    setNote(saveNote);
    return () => {
      noteSubs.delete(setNote);
    };
  }, []);

  useEffect(() => {
    if (!state) return;
    const away = (e: PointerEvent) => {
      if (boxRef.current?.contains(e.target as Node)) return;
      closeArtifactMenu();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeArtifactMenu();
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', esc, true);
    window.addEventListener('blur', closeArtifactMenu);
    window.addEventListener('resize', closeArtifactMenu);
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || !boxRef.current?.contains(e.target)) closeArtifactMenu();
    };
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', esc, true);
      window.removeEventListener('blur', closeArtifactMenu);
      window.removeEventListener('resize', closeArtifactMenu);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [state]);

  // 点击操作后菜单立即关闭，结果提示独立显示。
  const menu = state
    ? createPortal(
        <div
          ref={boxRef}
          className="art-menu"
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="art-menu-title" title={state.path}>
            {state.title}
          </div>
          {state.items.map((it) => (
            <React.Fragment key={it.id}>
              {it.sep && <div className="art-menu-sep" />}
              <button
                type="button"
                className="art-menu-item"
                disabled={it.disabled}
                onClick={() => {
                  closeArtifactMenu();
                  void runMenuItem(it, state.path);
                }}
              >
                <span className="art-menu-label">{it.label}</span>
                {it.hint && <span className="art-menu-hint">{it.hint}</span>}
              </button>
            </React.Fragment>
          ))}
        </div>,
        document.body,
      )
    : null;

  const noteBox = note
    ? createPortal(
        <div
          className={'art-note art-note-' + note.kind}
          role="status"
          aria-live="polite"
          /* 右键菜单在回执上面时不要互相打架 */
          onContextMenu={(e) => e.preventDefault()}
        >
          <span className="art-note-text" title={note.path}>
            {note.text}
          </span>
          {note.kind === 'ok' && (
            <button
              type="button"
              className="art-note-btn"
              onClick={() => {
                const p = note.path;
                emitNote(null);
                void api.shell.reveal(p);
              }}
            >
              {t('在文件夹里显示')}
            </button>
          )}
          {note.kind === 'fail' && note.retry && (
            <button
              type="button"
              className="art-note-btn art-note-retry"
              onClick={() => {
                const f = note.retry;
                /* 先收掉这条：重试期间界面不该挂着一条旧失败 */
                emitNote(null);
                void f?.();
              }}
            >
              {t('重试')}
            </button>
          )}
          <button type="button" className="art-note-x" title={t('关闭')} onClick={() => emitNote(null)}>
            ✕
          </button>
        </div>,
        document.body,
      )
    : null;

  if (!menu && !noteBox) return null;

  return (
    <>
      {menu}
      {noteBox}
    </>
  );
}
