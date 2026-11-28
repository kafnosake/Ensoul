import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../../shared/i18n';
import { isImeComposing } from './imeKeys';

interface Preview {
  shots: readonly string[];
  index: number;
  opener: HTMLButtonElement;
  surface: HTMLElement;
}

export function DraftImageStrip({ shots, onRemove }: { shots: readonly string[]; onRemove: (index: number) => void }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const opener = preview?.opener;
  useLayoutEffect(() => {
    if (opener) closeButton.current?.focus({ preventScroll: true });
  }, [opener]);

  function open(index: number, button: HTMLButtonElement) {
    // 同一会话也可能嵌在侧栏。以这个缩略图所在的面板为准。
    const surface = button.closest<HTMLElement>('.panel-surface') ?? button.closest<HTMLElement>('.chatdock');
    if (surface) setPreview({ shots, index, opener: button, surface });
  }

  function dismiss(restoreFocus: boolean) {
    setPreview(null);
    if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
  }

  function turn(step: number) {
    setPreview(current => current && {
      ...current,
      index: (current.index + step + current.shots.length) % current.shots.length,
    });
  }

  function onPreviewKey(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isImeComposing(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Tab') {
      const buttons = event.currentTarget.querySelectorAll('button');
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
      return;
    }
    if (event.shiftKey || !preview || preview.shots.length < 2 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    turn(event.key === 'ArrowLeft' ? -1 : 1);
  }

  return (
    <>
      {shots.map((shot, index) => {
        const viewLabel = t('预览第 {n} 张图片', { n: index + 1 });
        const removeLabel = t('移除第 {n} 张图片', { n: index + 1 });
        return (
          <div className="shot" key={index}>
            <button type="button" className="shot-preview-trigger" aria-label={viewLabel} aria-haspopup="dialog"
              title={viewLabel} onClick={event => open(index, event.currentTarget)}>
              <img src={shot} alt="" draggable={false} />
            </button>
            <button type="button" className="shot-remove" aria-label={removeLabel}
              title={removeLabel} onClick={() => onRemove(index)}>×</button>
          </div>
        );
      })}
      {preview && createPortal(
        <div className="imgview draft-image-preview" role="dialog" aria-modal="true"
          aria-label={t('待发图片预览')} onKeyDown={onPreviewKey}
          onBlur={event => {
            if (event.relatedTarget !== opener && !event.currentTarget.contains(event.relatedTarget)) dismiss(false);
          }}>
          <div className="draft-image-preview-bar">
            {preview.shots.length > 1 && (
              <button type="button" aria-label={t('上一张图片')} title={t('上一张图片')} onClick={() => turn(-1)}>‹</button>
            )}
            <span className="draft-image-preview-position" aria-live="polite">
              {t('第 {n} 张，共 {total} 张', { n: preview.index + 1, total: preview.shots.length })}
            </span>
            {preview.shots.length > 1 && (
              <button type="button" aria-label={t('下一张图片')} title={t('下一张图片')} onClick={() => turn(1)}>›</button>
            )}
            <button type="button" ref={closeButton} aria-label={t('关闭预览')} title={t('关闭预览')} onClick={() => dismiss(true)}>×</button>
          </div>
          <div className="draft-image-preview-stage" onMouseDown={event => {
            if (event.button === 0) event.preventDefault();
          }} onClick={event => {
            if (event.target === event.currentTarget) dismiss(true);
          }}>
            <img src={preview.shots[preview.index]} alt={t('待发图片第 {n} 张', { n: preview.index + 1 })} draggable={false} />
          </div>
        </div>,
        preview.surface,
      )}
    </>
  );
}
