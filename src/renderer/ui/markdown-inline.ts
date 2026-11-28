type InlinePart = string
  | { kind: 'code'; text: string }
  | { kind: 'strong' | 'mark'; children: InlinePart[] }
  | { kind: 'link'; children: InlinePart[]; href: string; title?: string };

/** Bare link destinations may contain balanced parentheses, but no whitespace. */
function matchingParens(line: string) {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (const match of line.matchAll(/\\[()\\]|[()]|\s+/g)) {
    const char = match[0];
    if (char === '(') stack.push(match.index);
    else if (char === ')') {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, match.index);
    } else if (char[0] !== '\\') stack.length = 0;
  }
  return pairs;
}

function readDestination(line: string, at: number, parens: () => Map<number, number>) {
  while (line[at] === ' ' || line[at] === '\t') at++;
  const angle = line[at] === '<';
  if (angle) at++;
  const start = at;
  while (at < line.length) {
    const char = line[at];
    if (char === '\\' && /[()<>\\]/.test(line[at + 1] || '')) {
      at += 2;
      continue;
    }
    if (angle ? char === '>' : char === ')' || /\s/.test(char)) break;
    if (char === '<' || char === '\r' || char === '\n') return;
    if (!angle && char === '(') {
      const close = parens().get(at);
      if (close === undefined) return;
      at = close;
    }
    at++;
  }
  const href = line.slice(start, at).replace(/\\([()<>\\])/g, '$1');
  if (angle) {
    if (line[at] !== '>') return;
    at++;
  }
  const tail = /(?:[ \t]+(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'))?[ \t]*\)/y;
  tail.lastIndex = at;
  const match = tail.exec(line);
  if (!match) return;
  const title = (match[1] ?? match[2])?.replace(/\\(["'\\])/g, '$1');
  return { href, title, end: tail.lastIndex };
}

/** One interpretation of inline markup for rendered messages and their find results. */
export function markdownInline(line: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const tokens = /(?<!`)(?<ticks>`+)(?!`)(?<code>[^\r\n]*?)(?<!`)\k<ticks>(?!`)|\*\*(?<strong>[^*\r\n]+)\*\*|==(?<mark>[^\r\n]+?)==|\[(?<label>[^\[\]\r\n]*)\]\(/g;
  let pairs: Map<number, number> | undefined;
  let cursor = 0;
  let match;
  while ((match = tokens.exec(line))) {
    let part: InlinePart;
    const { code, strong, mark, label } = match.groups!;
    if (code !== undefined) {
      const padded = code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code);
      part = { kind: 'code', text: padded ? code.slice(1, -1) : code };
    } else if (strong !== undefined) part = { kind: 'strong', children: markdownInline(strong) };
    else if (mark !== undefined) part = { kind: 'mark', children: markdownInline(mark) };
    else {
      const dest = readDestination(line, tokens.lastIndex, () => pairs ??= matchingParens(line));
      if (!dest) continue;
      part = { kind: 'link', children: markdownInline(label), href: dest.href, title: dest.title };
      tokens.lastIndex = dest.end;
    }
    if (cursor < match.index) parts.push(line.slice(cursor, match.index));
    parts.push(part);
    cursor = tokens.lastIndex;
  }
  if (cursor < line.length) parts.push(line.slice(cursor));
  return parts;
}

function visiblePart(part: InlinePart): string {
  if (typeof part === 'string') return part;
  if (part.kind === 'code') return part.text;
  return part.children.map(visiblePart).join('');
}

export function markdownInlineText(line: string): string {
  return markdownInline(line).map(visiblePart).join('');
}
