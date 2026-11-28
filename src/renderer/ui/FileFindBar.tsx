import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '../core/i18n';
import { imeOwnsKey, isImeComposing } from '../panel/chat/imeKeys';
import { IconChevron, IconClose } from './icons';

export interface FileMatch {
  start: number;
  end: number;
}

/** Offsets are in the unmodified string, with the same UTF-16 units as DOM text and selection APIs. */
export function findFileMatches(text: string, query: string): FileMatch[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'), 'giu');
  const matches: FileMatch[] = [];
  for (const match of text.matchAll(pattern)) {
    matches.push({ start: match.index, end: match.index + match[0].length });
  }
  return matches;
}

/** Keep an unchanged occurrence in the prefix or suffix of a refreshed file. */
function movedStart(before: string, after: string, match: FileMatch) {
  const searchEnd = Math.min(match.end, before.length, after.length);
  let prefix = 0;
  while (prefix < searchEnd && before[prefix] === after[prefix]) prefix++;
  if (prefix === match.end) return match.start;

  let oldSuffix = before.length;
  let newSuffix = after.length;
  while (oldSuffix > prefix && newSuffix > prefix && before[oldSuffix - 1] === after[newSuffix - 1]) {
    oldSuffix--;
    newSuffix--;
  }
  return match.start >= oldSuffix ? newSuffix + (match.start - oldSuffix) : match.start;
}

function nearestMatch(matches: readonly FileMatch[], start: number) {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matches[mid].start < start) lo = mid + 1;
    else hi = mid;
  }
  const previous = matches[lo - 1];
  const next = matches[lo];
  if (!previous) return 0;
  if (!next || start - previous.start < next.start - start) return lo - 1;
  return lo;
}

function initialMatchIndex(matches: readonly FileMatch[], offset: number | undefined) {
  return offset !== undefined && Number.isFinite(offset) ? nearestMatch(matches, offset) : 0;
}

interface SearchCursor {
  text: string;
  query: string;
  index: number;
  match: FileMatch | null;
  pendingSeed: boolean;
}

export function FileFindBar({ text, initialQuery = '', initialOffset, documentVersion, onMatch, onClose }: {
  text: string;
  initialQuery?: string;
  initialOffset?: number;
  /** 重新排版的预览有了新的文字节点，即使命中偏移未变也需重新定位。 */
  documentVersion?: object | null;
  onMatch: (match: FileMatch | null) => void;
  onClose: () => void;
}) {
  const { t } = useLang();
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const compositionEnded = useRef(0);
  const [value, setValue] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery);
  const matches = useMemo(() => findFileMatches(text, query), [text, query]);
  const [cursor, setCursor] = useState<SearchCursor>(() => {
    const index = initialMatchIndex(matches, initialOffset);
    return { text, query, index, match: matches[index] ?? null, pendingSeed: Boolean(query) && !matches.length };
  });
  let index = cursor.index;
  if (cursor.text !== text || cursor.query !== query) {
    const sameQuery = cursor.query === query;
    // Wait for an async preview to have real matches, unless the user has changed the query.
    const pendingSeed = sameQuery && cursor.pendingSeed;
    index = 0;
    if (pendingSeed) index = initialMatchIndex(matches, initialOffset);
    else if (sameQuery && cursor.match) index = nearestMatch(matches, movedStart(cursor.text, text, cursor.match));
    // Resolve the refreshed selection before committing so the host never scrolls to an old offset.
    setCursor({ text, query, index, match: matches[index] ?? null, pendingSeed: pendingSeed && !matches.length });
  }
  const active = matches[index] ?? null;

  function focusInput() {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }

  useLayoutEffect(focusInput, []);

  const notifyMatch = useRef(onMatch);
  notifyMatch.current = onMatch;
  const lastMatch = useRef({ active: null as FileMatch | null, documentVersion });
  useLayoutEffect(() => {
    const previous = lastMatch.current;
    if (previous.documentVersion === documentVersion && previous.active?.start === active?.start && previous.active?.end === active?.end) return;
    lastMatch.current = { active, documentVersion };
    notifyMatch.current(active);
  }, [active, documentVersion]);

  function step(direction: number) {
    if (matches.length < 2) return;
    setCursor(previous => {
      const next = (previous.index + direction + matches.length) % matches.length;
      return { ...previous, index: next, match: matches[next] };
    });
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    const { key } = event;
    if (composing.current || imeOwnsKey(event, compositionEnded.current)) {
      if (!composing.current && !isImeComposing(event)) compositionEnded.current = 0;
      if (key === 'Enter' || key === 'Escape') event.stopPropagation();
      return;
    }
    if (key === 'Escape') onClose();
    else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key.toLowerCase() === 'f') {
      focusInput();
    } else if (key === 'Enter' && event.target === input.current && !event.altKey && !event.ctrlKey && !event.metaKey) {
      step(event.shiftKey ? -1 : 1);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  const navigationDisabled = matches.length < 2;
  return (
    <div className="file-find-bar" role="search" aria-label={t('在文件内查找')} onKeyDown={onKeyDown}>
      <input
        ref={input}
        type="search"
        className="file-find-input"
        aria-label={t('在文件内查找')}
        placeholder={t('在文件内查找')}
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={event => {
          const next = event.currentTarget.value;
          setValue(next);
          if (!composing.current) setQuery(next);
        }}
        onCompositionStart={() => {
          composing.current = true;
          compositionEnded.current = 0;
        }}
        onCompositionEnd={event => {
          composing.current = false;
          compositionEnded.current = Date.now();
          const next = event.currentTarget.value;
          setValue(next);
          setQuery(next);
        }}
      />
      <span className="file-find-count" role="status">
        {query ? active ? (index + 1) + ' / ' + matches.length : t('没有匹配的内容') : ''}
      </span>
      <button type="button" title={t('上一个匹配项')} aria-label={t('上一个匹配项')} disabled={navigationDisabled} onClick={() => step(-1)}>
        <IconChevron open />
      </button>
      <button type="button" title={t('下一个匹配项')} aria-label={t('下一个匹配项')} disabled={navigationDisabled} onClick={() => step(1)}>
        <IconChevron open={false} />
      </button>
      <button type="button" title={t('关闭查找')} aria-label={t('关闭查找')} onClick={onClose}>
        <IconClose />
      </button>
    </div>
  );
}
