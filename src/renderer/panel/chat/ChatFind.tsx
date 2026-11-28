import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../../../shared/types';
import { useLang } from '../../core/i18n';
import { IconChevron, IconClose } from '../../ui/icons';
import { imeOwnsKey, isImeComposing } from './imeKeys';
import { findPattern, normalizeFindText } from './find-text-range';
import { stripDisplayedMentionTags } from './display-mentions';
import { markdownInlineText } from '../../ui/markdown-inline';
import { closesMarkdownFence, readMarkdownFence, type MarkdownFence } from '../../ui/markdown-fence';
import { markdownListContent } from '../../ui/markdown-list';
import '../../ui/styles/chat-find.css';

const PAGE_SIZE = 20;
const PROPOSAL = /<{2,}\s*FLOAT_EDIT\s*>{2,}[\s\S]*?(?:<{2,}\s*END_FLOAT_EDIT\s*>{2,}|$)/g;
interface SearchableMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

interface FindHit extends SearchableMessage {
  start: number;
  end: number;
}

function readableText(message: ChatMessage): string {
  let text = message.displayContent ?? message.content;
  if (text.includes('FLOAT_EDIT')) text = text.replace(PROPOSAL, ' ');
  if (message.role === 'user' && (message.mentions?.length || message.assignees?.length)) {
    text = stripDisplayedMentionTags(text, {
      panels: Boolean(message.mentions?.length), assignees: Boolean(message.assignees?.length),
    });
  }
  let openFence: MarkdownFence | null = null;
  const lines = text.split(/\r?\n/).map(line => {
    if (openFence) {
      if (!closesMarkdownFence(line, openFence)) return line;
      openFence = null;
      return '';
    }
    const content = markdownListContent(line);
    openFence = readMarkdownFence(content);
    if (openFence) return '';
    const body = content.replace(/^[ \t]*(?:#{1,6}|>+)[ \t]+/, '');
    return markdownInlineText(body);
  });
  return normalizeFindText(lines.join(' '));
}

function searchIndex(messages: readonly ChatMessage[]): SearchableMessage[] {
  const index: SearchableMessage[] = [];
  // ChatDock already orders the timeline. Walk it from the latest entry back.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.silent || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const text = readableText(message);
    if (text) index.push({ id: message.id, role: message.role, text });
  }
  return index;
}

function findHits(index: readonly SearchableMessage[], query: string): FindHit[] {
  const literal = findPattern(query);
  if (!literal) return [];
  const hits: FindHit[] = [];
  for (const message of index) {
    const match = literal.exec(message.text);
    if (match) hits.push({ ...message, start: match.index, end: match.index + match[0].length });
  }
  return hits;
}

function alignSlice(text: string, offset: number) {
  const code = text.charCodeAt(offset);
  return code >= 0xdc00 && code <= 0xdfff ? offset + 1 : offset;
}

function snippet({ text, start, end }: FindHit) {
  const from = alignSlice(text, Math.max(0, start - 20));
  const to = alignSlice(text, Math.min(text.length, end + 68));
  return {
    before: (from > 0 ? '…' : '') + text.slice(from, start),
    match: text.slice(start, end),
    after: text.slice(end, to) + (to < text.length ? '…' : ''),
  };
}

export function ChatFind({ messages, onPick, onClose, initialQuery = '', onQueryChange }: {
  messages: readonly ChatMessage[];
  onPick: (id: string) => void;
  onClose: () => void;
  initialQuery?: string;
  onQueryChange?: (value: string) => void;
}) {
  const { t } = useLang();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const composing = useRef(false);
  const compositionEnded = useRef(0);
  const [value, setValue] = useState(initialQuery);
  const [query, setQuery] = useState(normalizeFindText(initialQuery));
  const [selectedId, setSelectedId] = useState('');

  const hasQuery = query.length > 0;
  const index = useMemo(() => hasQuery ? searchIndex(messages) : [], [messages, hasQuery]);
  const hits = useMemo(() => findHits(index, query), [index, query]);
  const activeIndex = Math.max(0, hits.findIndex(hit => hit.id === selectedId));
  const active = hits[activeIndex];
  const page = Math.floor(activeIndex / PAGE_SIZE);
  const first = page * PAGE_SIZE;
  const pageCount = Math.ceil(hits.length / PAGE_SIZE);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);

  useEffect(() => {
    const scroller = list.current;
    const row = scroller?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!scroller || !row) return;
    // Keep the keyboard-selected row in view without scrolling the conversation itself.
    if (row.offsetTop < scroller.scrollTop) scroller.scrollTop = row.offsetTop;
    const bottom = row.offsetTop + row.offsetHeight - scroller.clientHeight;
    if (bottom > scroller.scrollTop) scroller.scrollTop = bottom;
  }, [active?.id, activeIndex, query]);

  function updateQuery(text: string) {
    onQueryChange?.(text);
    const next = normalizeFindText(text);
    if (next === query) return;
    setQuery(next);
    setSelectedId('');
  }

  function select(index: number) {
    const hit = hits[Math.max(0, Math.min(index, hits.length - 1))];
    if (hit) setSelectedId(hit.id);
  }

  function movePage(delta: number) {
    select((page + delta) * PAGE_SIZE);
    input.current?.focus({ preventScroll: true });
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    const { key } = event;
    if (composing.current || imeOwnsKey(event, compositionEnded.current)) {
      if (!composing.current && !isImeComposing(event)) compositionEnded.current = 0;
      if (key === 'Enter' || key === 'Escape') event.stopPropagation();
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.target !== input.current || event.altKey || event.ctrlKey || event.metaKey || !active) return;
    switch (key) {
      case 'Enter':
        onPick(active.id);
        break;
      case 'ArrowDown':
        select(activeIndex + 1);
        break;
      case 'ArrowUp':
        select(activeIndex - 1);
        break;
      case 'PageDown':
        select(activeIndex + PAGE_SIZE);
        break;
      case 'PageUp':
        select(activeIndex - PAGE_SIZE);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <section className="chat-find" aria-label={t('查找当前对话')} onKeyDown={onKeyDown}>
      <div className="chat-find__bar">
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label={t('查找当前对话')}
          aria-autocomplete="list"
          aria-expanded={Boolean(active)}
          aria-controls={active ? listId : undefined}
          aria-activedescendant={active ? listId + '-match-' + activeIndex : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={t('查找当前对话')}
          value={value}
          onChange={event => {
            const text = event.currentTarget.value;
            setValue(text);
            if (!composing.current) updateQuery(text);
          }}
          onCompositionStart={() => {
            composing.current = true;
            compositionEnded.current = 0;
          }}
          onCompositionEnd={event => {
            const text = event.currentTarget.value;
            composing.current = false;
            compositionEnded.current = Date.now();
            setValue(text);
            updateQuery(text);
          }}
        />
        <button className="chat-find__control" type="button" aria-label={t('关闭查找')} title={t('关闭查找')} onClick={onClose}>
          <IconClose />
        </button>
      </div>
      <div className="chat-find__status" role="status">
        {hasQuery ? hits.length ? t('找到 {n} 条消息', { n: hits.length }) : t('没有匹配的消息') : ''}
      </div>
      {active && (
        <div className="chat-find__list" ref={list} role="listbox" id={listId} aria-label={t('查找当前对话')}>
          {hits.slice(first, first + PAGE_SIZE).map((hit, offset) => {
            const position = first + offset;
            const { before, match, after } = snippet(hit);
            return (
              <button
                className="chat-find__result"
                type="button"
                key={hit.id}
                id={listId + '-match-' + position}
                role="option"
                aria-selected={position === activeIndex}
                aria-posinset={position + 1}
                aria-setsize={hits.length}
                tabIndex={-1}
                onMouseDown={event => event.preventDefault()}
                onClick={() => {
                  if (composing.current) return;
                  setSelectedId(hit.id);
                  onPick(hit.id);
                }}
              >
                <span className="chat-find__speaker">{hit.role === 'user' ? t('你') : t('助手')}</span>
                <span className="chat-find__excerpt">{before}<mark>{match}</mark>{after}</span>
              </button>
            );
          })}
        </div>
      )}
      {pageCount > 1 && (
        <div className="chat-find__pages">
          <button className="chat-find__control" type="button" aria-label={t('上一页')} title={t('上一页')} disabled={page === 0} onClick={() => movePage(-1)}>
            <IconChevron open />
          </button>
          <span>{t('第 {page} / {total} 页', { page: page + 1, total: pageCount })}</span>
          <button className="chat-find__control" type="button" aria-label={t('下一页')} title={t('下一页')} disabled={page + 1 === pageCount} onClick={() => movePage(1)}>
            <IconChevron open={false} />
          </button>
        </div>
      )}
    </section>
  );
}
