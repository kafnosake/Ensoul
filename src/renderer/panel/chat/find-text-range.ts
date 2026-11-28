export const normalizeFindText = (text: string) => text.replace(/\s+/gu, ' ').trim();

export function findPattern(query: string): RegExp | null {
  const text = normalizeFindText(query);
  // A literal Unicode match preserves source offsets even when lowercasing changes length.
  return text ? new RegExp(text.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'), 'iu') : null;
}

const CONTROL_TAGS = new Set([
  'AUDIO', 'BUTTON', 'CANVAS', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY',
  'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'VIDEO',
]);
const CONTROL_ROLES = new Set(['button', 'checkbox', 'menuitem', 'radio', 'switch', 'tab']);
const BLOCK_DISPLAY = /^(?:block|flow-root|flex|grid|list-item|table(?:-.+)?)$/;

function excludesSubtree(element: Element, style: CSSStyleDeclaration | undefined) {
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true'
    || style?.display === 'none' || style?.contentVisibility === 'hidden' || style?.opacity === '0') return true;
  const tag = element.tagName.toUpperCase();
  if (tag === 'DETAILS' && !element.hasAttribute('open')) return true;
  // Markdown renders a path as a button so it can open the file, but the path is still body text.
  if (tag === 'BUTTON' && element.classList.contains('md-file')) return false;
  return CONTROL_TAGS.has(tag) || CONTROL_ROLES.has(element.getAttribute('role') ?? '');
}

interface TextSpan {
  node: Text;
  offset: number;
  start: number;
  end: number;
}

/** Map the first visible match to its actual text nodes without changing the live selection. */
export function findTextRange(body: HTMLElement, query: string): Range | null {
  const literal = findPattern(query);
  if (!literal || !body.isConnected) return null;
  const document = body.ownerDocument;
  const styleOf = (element: Element) => document.defaultView?.getComputedStyle(element);
  for (let parent = body.parentElement; parent; parent = parent.parentElement) {
    if (excludesSubtree(parent, styleOf(parent))) return null;
  }

  let chunks: string[] = [];
  let spans: TextSpan[] = [];
  let length = 0;
  let space = false;
  let found: Range | null = null;

  function append(node: Text) {
    for (const token of node.data.matchAll(/(\S+)|\s+/gu)) {
      if (!token[1]) {
        space = true;
        continue;
      }
      if (space && length) {
        chunks.push(' ');
        length++;
      }
      const word = token[1];
      const end = length + word.length;
      spans.push({ node, offset: token.index, start: length, end });
      chunks.push(word);
      length = end;
      space = false;
    }
  }

  function finishSegment() {
    if (found || !length) return;
    const match = literal?.exec(chunks.join(''));
    if (match) {
      const endAt = match.index + match[0].length;
      // The normalized query has no leading or trailing whitespace. Both endpoints land in text.
      const start = spans.find(span => span.start <= match.index && match.index < span.end);
      const end = spans.find(span => span.start < endAt && endAt <= span.end);
      if (start && end) {
        found = document.createRange();
        found.setStart(start.node, start.offset + match.index - start.start);
        found.setEnd(end.node, end.offset + endAt - end.start);
      }
    }
    chunks = [];
    spans = [];
    length = 0;
    space = false;
  }

  function walk(element: Element) {
    const style = styleOf(element);
    if (excludesSubtree(element, style)) {
      // Keep matches on either side, without inventing a phrase across a skipped control.
      finishSegment();
      return;
    }
    if (element.tagName === 'BR') {
      space = true;
      return;
    }
    const block = BLOCK_DISPLAY.test(style?.display ?? '');
    const invisibleText = style?.visibility === 'hidden' || style?.visibility === 'collapse';
    if (block) space = true;
    if (invisibleText) finishSegment();
    for (const node of element.childNodes) {
      if (found) break;
      if (node.nodeType === 1) walk(node as Element);
      else if (node.nodeType === 3 && !invisibleText) append(node as Text);
    }
    if (invisibleText) finishSegment();
    if (block) space = true;
  }

  walk(body);
  finishSegment();
  return found;
}
