export const MAX_LIST_DEPTH = 24;

export function listIndent(line: string, column = 0): number {
  let end = column;
  for (const char of line) {
    if (char === ' ') end++;
    else if (char === '\t') end += 4 - end % 4;
    else break;
  }
  return end - column;
}

export function stripListIndent(line: string, columns: number): string {
  let char = 0;
  let column = 0;
  while (column < columns) {
    if (line[char] === ' ') column++;
    else if (line[char] === '\t') column += 4 - column % 4;
    else break;
    char++;
  }
  return ' '.repeat(Math.max(0, column - columns)) + line.slice(char);
}

export const thematicBreak = /^\s*([-*_])\1{2,}\s*$/;

export function listMarker(line: string) {
  const match = /^([ \t]*)([-+*]|\d{1,9}[.)])(?=$|[ \t\r])([ \t]*)([^\r\n]*)(\r?)$/.exec(line);
  if (!match || thematicBreak.test(line)) return;
  const [, leading, marker, spacing, body, eol] = match;
  const indent = listIndent(leading);
  const end = indent + marker.length;
  const padding = body ? listIndent(spacing, end) : 1;
  return {
    indent,
    contentIndent: end + padding,
    style: marker.at(-1),
    start: marker.length > 1 ? Number(marker.slice(0, -1)) : undefined,
    text: body + eol,
  };
}

/** Find and mention display use the same leading list markers as the block renderer. */
export function markdownListContent(line: string): string {
  for (let depth = 0; depth < MAX_LIST_DEPTH; depth++) {
    const marker = listMarker(line);
    if (!marker) break;
    line = marker.text;
  }
  return line;
}
