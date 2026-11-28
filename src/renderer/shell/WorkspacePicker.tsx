import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { useLang } from '../core/i18n';
import { imeOwnsKey } from '../panel/chat/imeKeys';
import { IconChevron, IconFolderOpen } from '../ui/icons';

function directoryKey(path: string) {
  const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/[^/]+\/[^/]+)/i.test(path);
  const key = windows ? path.replace(/\\/g, '/').toLowerCase() : path;
  if (/^[a-z]:\/+$/.test(key)) return key.slice(0, 3);
  return key.replace(/\/+$/, '') || '/';
}

function submittedPath(value: string) {
  const path = value.trim();
  return path.length > 1 && path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

function directoryName(path: string) {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

interface WorkspacePickerProps {
  workspace?: string;
  recent?: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function WorkspacePicker({ workspace, recent = [], open, onOpenChange }: WorkspacePickerProps) {
  const { t } = useLang();
  const dialogId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const session = useRef<object | null>(null);
  const pending = useRef(false);
  const composing = useRef(false);
  const compositionEnded = useRef(0);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ reason?: string } | null>(null);
  const current = workspace ? directoryKey(workspace) : '';
  const directories = new Map<string, string>();
  for (const path of [workspace, ...recent]) {
    if (path && !directories.has(directoryKey(path))) directories.set(directoryKey(path), path);
  }

  useLayoutEffect(() => {
    if (open) field.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => () => { session.current = null; }, []);

  function close(restoreFocus: boolean) {
    if (!session.current) return;
    session.current = null;
    if (restoreFocus && root.current?.contains(document.activeElement)) {
      trigger.current?.focus({ preventScroll: true });
    }
    onOpenChange(false);
  }

  function toggle() {
    if (session.current) {
      close(true);
      return;
    }
    session.current = {};
    composing.current = false;
    compositionEnded.current = 0;
    setFeedback(null);
    onOpenChange(true);
  }

  // An absent path opens the host's directory chooser.
  async function switchWorkspace(path?: string) {
    const attempt = session.current;
    if (!attempt || pending.current || path === '') return;
    if (path && directoryKey(path) === current) {
      close(true);
      return;
    }
    pending.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await (path === undefined ? api.workspace.pick() : api.workspace.open(path));
      if (session.current !== attempt) return;
      const resolvedRoot = typeof result === 'string' && result ? directoryKey(result) : '';
      if (resolvedRoot && (path === undefined || resolvedRoot !== current)) {
        if (resolvedRoot !== current) setDraft('');
        close(true);
      } else if (path !== undefined || result !== null) {
        setFeedback({});
      }
    } catch (error) {
      if (session.current === attempt) {
        const reason = error && typeof error === 'object' && 'message' in error ? error.message : error;
        const message = String(reason ?? '').replace(/^Error invoking remote method 'ws:(?:open|pick)': (?:Error: )?/, '');
        setFeedback({ reason: message });
      }
    } finally {
      pending.current = false;
      if (root.current) setBusy(false);
    }
  }

  function imeKey(event: React.KeyboardEvent) {
    return composing.current || imeOwnsKey(event, compositionEnded.current);
  }

  const name = workspace ? directoryName(workspace) : t('选工作区');
  return (
    <div
      className="ws-pick"
      ref={root}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape' || event.defaultPrevented) return;
        event.stopPropagation();
        if (imeKey(event)) return;
        event.preventDefault();
        close(true);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="ws-pick-btn"
        onClick={toggle}
        title={workspace}
        aria-label={workspace ? t('切换工作区（当前：{name}）', { name }) : name}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? dialogId : undefined}
      >
        <IconFolderOpen />
        <span className="ws-pick-name">{name}</span>
        <IconChevron open={open} />
      </button>

      {open && (
        <>
          <div className="ws-pick-mask" aria-hidden="true" onClick={() => close(false)} />
          <div className="ws-pick-menu" id={dialogId} role="dialog" aria-labelledby={dialogId + '-name'} aria-busy={busy}>
            <div className="ws-pick-head" id={dialogId + '-name'}>{t('工作区')}</div>
            {Array.from(directories, ([key, path]) => (
              <button
                key={key}
                type="button"
                className={key === current ? 'ws-pick-item is-on' : 'ws-pick-item'}
                aria-current={key === current ? 'true' : undefined}
                aria-disabled={busy}
                onClick={() => void switchWorkspace(path)}
              >
                <span className="ws-pick-item-name">{directoryName(path)}</span>
                <span className="ws-pick-item-path">{path}</span>
              </button>
            ))}
            <div className="ws-pick-manual">
              <input
                ref={field}
                value={draft}
                readOnly={busy}
                aria-label={t('工作区路径')}
                placeholder={t('或粘一个路径，回车切换')}
                spellCheck={false}
                onChange={(event) => { setDraft(event.target.value); setFeedback(null); }}
                onCompositionStart={() => { composing.current = true; compositionEnded.current = 0; }}
                onCompositionEnd={() => { composing.current = false; compositionEnded.current = Date.now(); }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.defaultPrevented) return;
                  event.stopPropagation();
                  if (imeKey(event)) return;
                  event.preventDefault();
                  if (event.repeat) return;
                  void switchWorkspace(submittedPath(event.currentTarget.value));
                }}
              />
              <button
                type="button"
                disabled={!submittedPath(draft)}
                aria-disabled={busy || !submittedPath(draft)}
                onClick={() => void switchWorkspace(submittedPath(draft))}
              >
                {t('切换')}
              </button>
            </div>
            <button
              type="button"
              className="ws-pick-item ws-pick-add"
              aria-disabled={busy}
              onClick={() => void switchWorkspace()}
            >
              <IconFolderOpen />
              <span>{t('打开文件夹…')}</span>
            </button>
            {feedback && (
              <div className="ws-pick-feedback" role="status">
                {feedback.reason ? t('无法切换工作区：{why}', { why: feedback.reason }) : t('工作区未切换，仍在当前目录。')}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
