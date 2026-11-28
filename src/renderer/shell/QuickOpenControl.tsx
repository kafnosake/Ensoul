import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLang } from '../core/i18n';
import { workspaceNow } from '../core/useWorkspace';
import { FileTree } from '../panel/FileTree';
import { imeOwnsKey, isImeComposing } from '../panel/chat/imeKeys';
import { activePanelId } from '../ui/active-panel';
import { hasOpenShortcutLayer } from '../ui/shortcut-layers';
import { IconClose, IconSearch } from '../ui/icons';
import '../ui/styles/quick-open.css';

interface FileOpenSession {
  workspace: string;
  origin: string;
  returnTo: HTMLElement | null;
}

function focusedElement() {
  const element = document.activeElement;
  return element instanceof HTMLElement && element !== document.body ? element : null;
}

function originOf(element: HTMLElement | null) {
  return element?.closest<HTMLElement>('.panel-surface[data-panel-id], .tab.is-on[data-panel-id]')?.dataset.panelId ?? '';
}

function keepTabInDialog(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;
  const dialog = event.currentTarget;
  const stops = Array.from(dialog.querySelectorAll<HTMLElement>('button, input, a[href], select, textarea, [tabindex]'))
    .filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0);
  const first = stops[0];
  const last = stops.at(-1);
  const current = document.activeElement;
  if (!first || !dialog.contains(current) || current === dialog || current === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last ?? dialog : first ?? dialog).focus({ preventScroll: true });
  }
}

export function QuickOpenControl({ workspace, blocked }: { workspace?: string; blocked: boolean }) {
  const { t } = useLang();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const pointerOrigin = useRef('');
  const context = useRef({ workspace, blocked });
  context.current = { workspace, blocked };
  const sessionRef = useRef<FileOpenSession | null>(null);
  const [session, setSession] = useState<FileOpenSession | null>(null);
  const shown = !blocked && session?.workspace === workspace ? session : null;

  function finish(current: FileOpenSession, restoreFocus: boolean) {
    if (sessionRef.current !== current) return;
    sessionRef.current = null;
    setSession(null);
    if (!restoreFocus || current.workspace !== workspaceNow()?.workspace) return;
    // A successful file open owns the destination. Focus goes back only on dismissal.
    const target = current.returnTo?.isConnected ? current.returnTo : button.current;
    target?.focus({ preventScroll: true });
  }

  function canUse() {
    const state = context.current;
    return Boolean(state.workspace && state.workspace === workspaceNow()?.workspace
      && !state.blocked && !hasOpenShortcutLayer(window, dialog.current));
  }

  function open(returnTo: HTMLElement | null, preferredOrigin = '') {
    const root = context.current.workspace;
    if (!root || sessionRef.current || !canUse()) return false;
    const next = { workspace: root, origin: preferredOrigin || originOf(returnTo) || activePanelId(), returnTo };
    sessionRef.current = next;
    setSession(next);
    return true;
  }

  useEffect(() => {
    const current = sessionRef.current;
    if (current && (current.workspace !== workspace || blocked)) finish(current, false);
  }, [workspace, blocked]);

  useEffect(() => {
    let composing: EventTarget | null = null;
    let ended: { target: EventTarget | null; at: number } | null = null;
    const start = (event: CompositionEvent) => {
      composing = event.target;
      ended = null;
    };
    const end = (event: CompositionEvent) => {
      composing = null;
      ended = { target: event.target, at: Date.now() };
    };
    const blur = (event: FocusEvent) => {
      if (composing === event.target) composing = null;
      if (ended?.target === event.target) ended = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const current = sessionRef.current;
      const shortcut = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'p';
      if (!shortcut && !(current && event.key === 'Escape')) return;
      const imeKey = { key: event.key, keyCode: event.keyCode, nativeEvent: event };
      // FileTree handles its own first Escape after compositionend and stops its propagation.
      const treeOwnsGrace = current && event.target instanceof HTMLElement
        && dialog.current?.contains(event.target) && event.target.matches('.ft-filter');
      const endedAt = !treeOwnsGrace && ended?.target === event.target ? ended?.at ?? 0 : 0;
      if ((composing && composing === event.target) || imeOwnsKey(imeKey, endedAt)) {
        if (!composing && !isImeComposing(imeKey)) ended = null;
        return;
      }
      if (!canUse()) return;
      if (!event.repeat) {
        if (current) finish(current, true);
        else if (!open(focusedElement())) return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('compositionstart', start, true);
    window.addEventListener('compositionend', end, true);
    window.addEventListener('focusout', blur, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('compositionstart', start, true);
      window.removeEventListener('compositionend', end, true);
      window.removeEventListener('focusout', blur, true);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={t('快速打开文件')}
        title={t('快速打开文件（Ctrl/⌘+P）')}
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+P Meta+P"
        aria-expanded={Boolean(shown)}
        aria-controls={shown ? id : undefined}
        disabled={!workspace || blocked}
        onPointerDown={() => { pointerOrigin.current = originOf(focusedElement()); }}
        onClick={event => open(event.currentTarget, event.detail > 0 ? pointerOrigin.current : '')}
      >
        <IconSearch />
      </button>
      {shown && createPortal(
        <div className="quick-open-mask" onClick={event => {
          if (event.target === event.currentTarget) finish(shown, true);
        }}>
          <section
            ref={dialog}
            id={id}
            className="quick-open-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('快速打开文件')}
            tabIndex={-1}
            onKeyDown={keepTabInDialog}
          >
            <header className="quick-open-heading">
              <span>{t('快速打开文件')}</span>
              <button className="modal-x" type="button" aria-label={t('关闭')} title={t('关闭')} onClick={() => finish(shown, true)}>
                <IconClose />
              </button>
            </header>
            <FileTree from={shown.origin} quickOpen onOpened={() => finish(shown, false)} />
          </section>
        </div>,
        document.body,
      )}
    </>
  );
}
