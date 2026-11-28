import type { FileMatch } from './FileFindBar';

const textStyles = [
  'font-family', 'font-size', 'font-style', 'font-weight', 'font-stretch', 'font-variant',
  'font-kerning', 'font-feature-settings', 'font-variation-settings', 'line-height',
  'letter-spacing', 'word-spacing', 'text-indent', 'text-transform', 'text-align',
  'direction', 'tab-size', 'word-break', 'overflow-wrap',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
];

function textareaMatchRects(input: HTMLTextAreaElement, match: FileMatch) {
  if (!input.clientWidth || match.start < 0 || match.end > input.value.length || match.start >= match.end) return [];
  const doc = input.ownerDocument;
  const computed = doc.defaultView?.getComputedStyle(input);
  if (!computed) return [];

  // textarea 的文本不能通过 DOM Range 测量，镜像只复用排版和去掉滚动条后的宽度。
  const mirror = doc.createElement('div');
  Object.assign(mirror.style, {
    position: 'fixed', left: '0', top: '0', visibility: 'hidden', pointerEvents: 'none',
    boxSizing: 'border-box', width: input.clientWidth + 'px',
    whiteSpace: input.wrap === 'off' ? 'pre' : 'pre-wrap',
  });
  for (const key of textStyles) mirror.style.setProperty(key, computed.getPropertyValue(key));
  const text = doc.createTextNode(input.value);
  mirror.append(text);
  doc.body.append(mirror);

  try {
    const range = doc.createRange();
    range.setStart(text, match.start);
    range.setEnd(text, match.end);
    const origin = mirror.getBoundingClientRect();
    return Array.from(range.getClientRects())
      .filter(rect => rect.width > 0 && rect.height > 0)
      .map(rect => ({ left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height }));
  } finally {
    mirror.remove();
  }
}

export function syncTextareaMatchLayer(input: HTMLTextAreaElement, layer: HTMLDivElement): void {
  const marks = layer.firstElementChild as HTMLElement | null;
  if (!marks) return;
  Object.assign(layer.style, {
    left: input.offsetLeft + input.clientLeft + 'px', top: input.offsetTop + input.clientTop + 'px',
    width: input.clientWidth + 'px', height: input.clientHeight + 'px',
  });
  marks.style.transform = 'translate(' + -input.scrollLeft + 'px, ' + -input.scrollTop + 'px)';
}

/** Scroll and draw an inactive selection without changing document focus. */
export function showTextareaMatch(input: HTMLTextAreaElement, layer: HTMLDivElement, match: FileMatch, reveal = true): void {
  const rects = textareaMatchRects(input, match);
  const first = rects[0];
  if (!first) {
    layer.replaceChildren();
    return;
  }
  if (reveal) {
    if (first.top < input.scrollTop || first.top + Math.min(first.height, input.clientHeight) > input.scrollTop + input.clientHeight) {
      input.scrollTop = Math.max(0, first.top - input.clientHeight / 3);
    }
    if (first.left < input.scrollLeft || first.left + Math.min(first.width, input.clientWidth) > input.scrollLeft + input.clientWidth) {
      input.scrollLeft = Math.max(0, first.left - 12);
    }
  }

  const group = input.ownerDocument.createElement('div');
  for (const rect of rects) {
    const mark = input.ownerDocument.createElement('div');
    Object.assign(mark.style, {
      position: 'absolute', borderRadius: '2px', background: 'rgba(var(--accent-rgb), 0.26)',
      left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px',
    });
    group.append(mark);
  }
  layer.replaceChildren(group);
  syncTextareaMatchLayer(input, layer);
}
