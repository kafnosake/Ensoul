// 卡片的签名与结束行沿用 Message.tsx；划词引文行由 composeMessage 加上 >。
const CARD_HEADING = /^【(风格卡片|角色卡)｜.*?｜.*?】$/;

function structuredPrefixLength(text: string): number {
  // 保留换行宽度，输入框的 LF 与旧档的 CRLF 都按原串计偏移。
  const lines = text.split(/(?<=\n)/);
  let index = 0;
  let length = 0;
  while (index < lines.length) {
    const line = lines[index].trimEnd();
    const card = CARD_HEADING.exec(line);
    if (!card && !line.trimStart().startsWith('>')) break;

    let end = index + 1;
    if (card) {
      const closingLine = `【以上是${card[1]}】`;
      // 旧卡片可能没有结束行，显示层把下一张卡或文末当成边界。
      while (end < lines.length) {
        const candidate = lines[end].trimEnd();
        if (CARD_HEADING.test(candidate)) break;
        end++;
        if (candidate === closingLine) break;
      }
    }
    while (end < lines.length && !lines[end].trim()) end++;
    while (index < end) length += lines[index++].length;
  }
  return length;
}

export function keptMentionOffset(previous: string, next: string, offset?: number): number | undefined {
  if (!offset || !Number.isSafeInteger(offset) || offset < 0 || offset > previous.length) return undefined;
  if (next === previous) return offset;

  const originalBody = previous.slice(offset);
  if (originalBody && next.endsWith(originalBody)) {
    const boundary = next.length - originalBody.length;
    if (!boundary) return undefined;
    const prefix = next.slice(0, boundary);
    // 已知正文原样保留时，用结构和分隔行核对它的新位置，正文首行也可能是 >。
    if (/\r?\n[ \t]*\r?\n$/.test(prefix) && structuredPrefixLength(prefix) === boundary) return boundary;
  }

  const unchangedPrefix = next.startsWith(previous.slice(0, offset));
  if (unchangedPrefix && originalBody) return offset;
  return structuredPrefixLength(next) || (unchangedPrefix ? offset : undefined);
}
