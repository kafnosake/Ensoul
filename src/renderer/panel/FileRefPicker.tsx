import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { fileListError, type FileListEntry } from '../core/fs-list';
import { t } from '../core/i18n';
import { useWorkspace, workspaceNow } from '../core/useWorkspace';
import { AnchoredPopover } from '../ui/popover';

const BATCH_SIZE = 200;

interface FileRefPickerProps {
  anchor: HTMLElement | null;
  id?: string;
  focusOnOpen?: boolean;
  onAddImages?(files: File[]): void;
  onPick(path: string): void;
  onClose(): void;
}

type Listing =
  | { dir: string; status: 'ready'; entries: FileListEntry[] }
  | { dir: string; status: 'error'; message: string };

/** 浏览工作区并把选中的相对路径交给输入框。 */
export function FileRefPicker(props: FileRefPickerProps) {
  const workspace = useWorkspace()?.workspace;
  return <WorkspaceFileRefPicker key={workspace} {...props} workspace={workspace} />;
}

function WorkspaceFileRefPicker({
  anchor,
  id,
  focusOnOpen,
  onAddImages,
  onPick,
  onClose,
  workspace,
}: FileRefPickerProps & { workspace: string | undefined }) {
  const [dir, setDir] = useState('.');
  const [listing, setListing] = useState<Listing | null>(null);
  const [limit, setLimit] = useState(BATCH_SIZE);
  const [query, setQuery] = useState('');
  const gen = useRef(0);
  const imageInput = useRef<HTMLInputElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const revealFrom = useRef<{ index: number; focus: boolean } | null>(null);

  const load = useCallback((target: string) => {
    const currentWorkspace = () => workspaceNow()?.workspace === workspace;
    if (!currentWorkspace()) return;
    const mine = ++gen.current;
    const isCurrent = () => gen.current === mine && currentWorkspace();
    setListing(null);

    void api.fs.list(target).then(
      (entries) => {
        if (!isCurrent()) return;
        const message = fileListError(entries);
        setListing(message
          ? { dir: target, status: 'error', message }
          : { dir: target, status: 'ready', entries });
      },
      (err: unknown) => {
        if (!isCurrent()) return;
        const detail = err instanceof Error ? err.message : String(err ?? '');
        setListing({ dir: target, status: 'error', message: t('读取失败：') + detail });
      },
    );
  }, [workspace]);

  useEffect(() => {
    if (workspace === undefined) return;
    load(dir);
    return () => { gen.current += 1; };
  }, [dir, load, workspace]);

  const keepFocusWhileLoading = () => {
    const head = headRef.current;
    if (head?.parentElement?.contains(document.activeElement)) {
      head.focus({ preventScroll: true });
      restoreFocus.current = true;
    }
  };

  const resetFilter = (value: string) => {
    revealFrom.current = null;
    if (listRef.current) listRef.current.scrollTop = 0;
    setQuery(value);
    setLimit(BATCH_SIZE);
  };

  const navigate = (target: string) => {
    keepFocusWhileLoading();
    gen.current += 1;
    setDir(target);
    resetFilter('');
  };

  const current = listing?.dir === dir ? listing : null;
  const entries = current?.status === 'ready' ? current.entries : [];
  /*
   * 过滤**先对整份目录结果做、再对结果子集分批**（反过来就永远取不到第 201 项以后的东西）。
   * 计数、过滤框、「显示更多」三样只在大目录（> BATCH_SIZE）出现 —— 三个文件的小目录
   * 不该为此多出一排控件。
   */
  const needle = query.trim().toLowerCase();
  const rows = needle ? entries.filter((e) => e.name.toLowerCase().includes(needle)) : entries;
  const truncated = entries.length > BATCH_SIZE;
  const shown = Math.min(limit, rows.length);
  const hasMore = rows.length > limit;

  useLayoutEffect(() => {
    if (!current || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement !== headRef.current) return;
    const target = retryRef.current ?? filterRef.current ?? listRef.current?.querySelector<HTMLButtonElement>('.rp-row');
    target?.focus({ preventScroll: true });
  }, [current]);

  useLayoutEffect(() => {
    const reveal = revealFrom.current;
    revealFrom.current = null;
    const list = listRef.current;
    if (!reveal || !list) return;
    const row = list.querySelectorAll<HTMLButtonElement>('.rp-row')[reveal.index];
    if (!row) return;
    // 只挪列表自己的滚动位置（scrollIntoView 会连带把外面那层浮层也挪走）
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 4;
    if (reveal.focus) row.focus({ preventScroll: true });
  }, [limit]);

  return (
    <AnchoredPopover
      id={id} anchor={anchor} className="ref-picker" onClose={onClose} role="dialog"
      ariaLabel={onAddImages ? t('添加图片或引用文件') : t('引用文件')} focusOnOpen={focusOnOpen} returnFocus
    >
      {onAddImages && (
        <>
          <button type="button" className="rp-add-images" onClick={() => imageInput.current?.click()}>
            {t('从电脑添加图片…')}
          </button>
          <input
            ref={imageInput} type="file" accept="image/*" multiple hidden
            onChange={event => {
              const input = event.currentTarget;
              const files = Array.from(input.files ?? []);
              input.value = '';
              if (!files.length || workspaceNow()?.workspace !== workspace) return;
              onAddImages(files);
              onClose();
            }}
          />
        </>
      )}
      <div className="rp-head" ref={headRef} tabIndex={-1}>
        {dir === '.' ? (
          <span>{t('工作区')}</span>
        ) : (
          <button type="button" onClick={() => navigate(dir.split('/').slice(0, -1).join('/') || '.')}>
            {t('↑ 上一层')}
          </button>
        )}
        <span className="rp-dir">{dir === '.' ? '' : dir}</span>
      </div>
      {truncated && (
        <div className="rp-tools">
          <input
            ref={filterRef}
            type="search"
            className="rp-filter"
            value={query}
            spellCheck={false}
            placeholder={t('过滤文件名…')}
            aria-label={t('过滤文件名…')}
            onChange={event => resetFilter(event.target.value)}
          />
          {query !== '' && (
            <button
              type="button"
              className="rp-clear"
              aria-label={t('清除过滤')}
              onClick={() => {
                resetFilter('');
                filterRef.current?.focus({ preventScroll: true });
              }}
            >
              ✕
            </button>
          )}
        </div>
      )}
      <div className="rp-list" ref={listRef}>
        {!current && <div className="rp-note">{t('读取中…')}</div>}
        {current?.status === 'error' && (
          <div className="rp-note is-error">
            <span>{current.message}</span>
            <button ref={retryRef} type="button" onClick={() => {
              keepFocusWhileLoading();
              load(dir);
            }}>{t('重试')}</button>
          </div>
        )}
        {/* 两种「没有东西可点」不能混成一句：真没有文件，和「有文件但被过滤词筛没了」，
            人要做的下一步完全不一样。 */}
        {current?.status === 'ready' && !entries.length && <div className="rp-note">{t('（空目录）')}</div>}
        {current?.status === 'ready' && entries.length > 0 && !rows.length && (
          <div className="rp-note">{t('没有匹配的文件')}</div>
        )}
        {rows.slice(0, limit).map((e) => (
          <button
            key={e.path}
            type="button"
            className="rp-row"
            onClick={() => {
              // 广播可能先于 React 提交；点击时以工作区快照为准。
              if (workspaceNow()?.workspace !== workspace) return;
              if (e.dir) navigate(e.path);
              else {
                onPick(e.path);
                onClose();
              }
            }}
          >
            <span className="rp-icon">{e.dir ? '▸' : '·'}</span>
            <span className="rp-name">{e.name}</span>
          </button>
        ))}
      </div>
      {/* 截断必须自己说出来：以前第 201 项以后静默消失，人会以为文件没生成。
          计数与「显示更多」摆**列表外面**，滚到列表底也不用回头找。 */}
      {current?.status === 'ready' && truncated && rows.length > 0 && (
        <div className="rp-foot">
          <span className="rp-count">
            {needle
              ? t('匹配 {n} 条，已显示 {m}', { n: rows.length, m: shown })
              : t('已显示 {n} / {m}', { n: shown, m: entries.length })}
          </span>
          {hasMore && (
            <button
              type="button"
              className="rp-more"
              onClick={event => {
                const next = limit + BATCH_SIZE;
                revealFrom.current = { index: shown, focus: next >= rows.length && document.activeElement === event.currentTarget };
                setLimit(next);
              }}
            >
              {t('显示更多')}
            </button>
          )}
        </div>
      )}
    </AnchoredPopover>
  );
}
