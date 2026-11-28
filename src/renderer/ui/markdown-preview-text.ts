interface Span {
  node: Text;
  offset: number;
  start: number;
  end: number;
}

const blocks = new Set(['P', 'PRE', 'BR', 'LI', 'TR', 'TH', 'TD', 'BLOCKQUOTE', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

/** 为 renderMarkdown 的可见文字建索引。行内格式可横跨，段落、表格单元及代码行各自保留。 */
export function indexMarkdownPreview(root: HTMLElement) {
  const parts: string[] = [];
  const spans: Span[] = [];
  let length = 0;
  let newBlock = false;
  let space: { node: Text; offset: number } | undefined;

  function add(node: Text, offset: number, value: string) {
    spans.push({ node, offset, start: length, end: length + value.length });
    parts.push(value);
    length += value.length;
  }

  function append(node: Text, offset: number, value: string) {
    if (length && newBlock) {
      parts.push('\n');
      length++;
    } else if (space && length) {
      add(space.node, space.offset, ' ');
    }
    newBlock = false;
    space = undefined;
    add(node, offset, value);
  }

  function boundary() {
    newBlock = true;
    space = undefined;
  }

  function walk(element: Element, verbatim: boolean) {
    const block = blocks.has(element.tagName);
    const pre = verbatim || element.tagName === 'PRE';
    if (block) boundary();
    for (const child of element.childNodes) {
      if (child.nodeType === 1) {
        walk(child as Element, pre);
      } else if (child.nodeType === 3) {
        const node = child as Text;
        if (pre) {
          if (node.data) append(node, 0, node.data);
        } else {
          for (const run of node.data.matchAll(/([ \t\r\n\f]+)|[^ \t\r\n\f]+/g)) {
            if (run[1]) space ??= { node, offset: run.index };
            else append(node, run.index, run[0]);
          }
        }
      }
    }
    if (block) boundary();
  }

  walk(root, false);

  function spanAt(offset: number) {
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid].end <= offset) lo = mid + 1;
      else hi = mid;
    }
    const span = spans[lo];
    return span && span.start <= offset ? span : undefined;
  }

  return {
    text: parts.join(''),
    offsetOf(node: Node, offset: number): number | undefined {
      if (node.nodeType === 1) {
        // 全选行内标签时起点也可能落在元素的孩子之间。
        for (const child of Array.from(node.childNodes).slice(offset)) {
          const first = spans.find(span => child === span.node || child.contains(span.node));
          if (first) return first.start;
        }
        return;
      }
      let end: number | undefined;
      for (const span of spans) {
        if (span.node !== node) continue;
        if (offset < span.offset) return span.start;
        const position = span.start + offset - span.offset;
        if (position < span.end) return position;
        end = span.end;
      }
      return end;
    },
    range(start: number, end: number): Range | null {
      if (end <= start) return null;
      const first = spanAt(start), last = spanAt(end - 1);
      if (!first || !last) return null;
      const range = root.ownerDocument.createRange();
      range.setStart(first.node, first.offset + start - first.start);
      range.setEnd(last.node, last.offset + end - last.start);
      return range;
    },
  };
}
