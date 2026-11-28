import { closesMarkdownFence, readMarkdownFence, type MarkdownFence } from '../../ui/markdown-fence';
import { markdownListContent } from '../../ui/markdown-list';

interface DisplayedMentionKinds {
  panels: boolean;
  assignees: boolean;
}

// Inline code and quoted file paths take precedence over mention-looking text.
const tokens = /(?<!`)(`+)(?!`)[^\r\n]*?(?<!`)\1(?!`)|@"(?:\\[^\r\n]|[^"\\\r\n])*"|(?<panel>#面板:「[^」\r\n]*」)|(?<assignee>@(?:部门|预设):「[^」\r\n]*」)/g;

function stripLine(line: string, { panels, assignees }: DisplayedMentionKinds): string {
  let result = '';
  let cursor = 0;
  for (const match of line.matchAll(tokens)) {
    if (!(panels && match.groups?.panel) && !(assignees && match.groups?.assignee)) continue;
    result += line.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const left = result.at(-1);
    const right = line[cursor];
    // 去掉插入徽章时附带的一个普通空格，保留其他缩进、对齐和换行。
    if (right === ' ' && (!left || left === ' ' || left === '\t')) cursor += 1;
    else if (left === ' ' && right === undefined) result = result.slice(0, -1);
  }
  return result + line.slice(cursor);
}

/** 只隐藏会由徽章呈现的正文标记，不改变可见代码或消息的换行。 */
export function stripDisplayedMentionTags(text: string, kinds: DisplayedMentionKinds): string {
  if (!kinds.panels && !kinds.assignees) return text;
  const lines = text.split(/(\r?\n)/);
  let openFence: MarkdownFence | null = null;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (openFence) {
      if (closesMarkdownFence(line, openFence)) openFence = null;
      continue;
    }
    openFence = readMarkdownFence(markdownListContent(line));
    if (!openFence) lines[i] = stripLine(line, kinds);
  }
  return lines.join('');
}
