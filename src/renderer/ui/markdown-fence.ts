export interface MarkdownFence {
  delimiter: string;
  info: string;
}

// split('\n') leaves a carriage return on CRLF lines.
const fenceLine = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?$/;

export function readMarkdownFence(line: string): MarkdownFence | null {
  const match = fenceLine.exec(line);
  if (!match) return null;
  const [, delimiter, tail] = match;
  if (delimiter[0] === '`' && tail.includes('`')) return null;
  return { delimiter, info: tail.trim() };
}

export function closesMarkdownFence(line: string, open: MarkdownFence): boolean {
  const match = fenceLine.exec(line);
  return Boolean(match && match[1].startsWith(open.delimiter) && /^[ \t]*$/.test(match[2]));
}
