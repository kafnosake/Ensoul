import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '../core/i18n';
import { FileFindBar, type FileMatch } from '../ui/FileFindBar';
import { renderMarkdown } from '../ui/markdown';
import { indexMarkdownPreview } from '../ui/markdown-preview-text';
import { revealTextMatch } from '../ui/find-highlight';
import { zoomScale } from '../ui/zoom-space';

type PreviewIndex = ReturnType<typeof indexMarkdownPreview> & { initialOffset?: number };

export function MarkdownFilePreview({ text, finding, initialQuery, onClose }: {
  text: string;
  finding: boolean;
  initialQuery?: string;
  onClose(): void;
}) {
  const preview = useRef<HTMLDivElement>(null);
  const content = useMemo(() => renderMarkdown(text), [text]);
  const [index, setIndex] = useState<PreviewIndex | null>(null);
  const [hit, setHit] = useState<{ index: PreviewIndex; match: FileMatch } | null>(null);

  useLayoutEffect(() => {
    const host = preview.current;
    if (!finding || !text || !host) {
      setIndex(null);
      setHit(null);
      return;
    }
    const next = indexMarkdownPreview(host);
    const selection = host.ownerDocument.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const initialOffset = range ? next.offsetOf(range.startContainer, range.startOffset) : undefined;
    setIndex({ ...next, initialOffset });
  }, [text, finding]);

  useLayoutEffect(() => {
    const host = preview.current;
    if (!finding || !host || !hit || hit.index !== index) return;
    const range = hit.index.range(hit.match.start, hit.match.end);
    if (range) return revealTextMatch(host, range, zoomScale(host) || 1);
  }, [index, hit, finding]);

  return (
    <>
      {finding && (index || !text) && (
        <FileFindBar
          text={index?.text ?? ''}
          initialQuery={initialQuery}
          initialOffset={index?.initialOffset}
          documentVersion={index}
          onMatch={match => setHit(index && match ? { index, match } : null)}
          onClose={() => {
            onClose();
            preview.current?.focus({ preventScroll: true });
          }}
        />
      )}
      <div className="md-view" ref={preview} tabIndex={-1}>
        {text ? content : <span className="muted">{t('（空）')}</span>}
      </div>
    </>
  );
}
