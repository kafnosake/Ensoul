import type { ChatMessage, Panel } from '../shared/types';
import { t } from '../shared/i18n';

/** 把一段文本按「空行分段」拆开（ctx 快照本来就是这么拼的：面板事实 + 插件动态各占一段） */
const ctxParagraphs = (text: string): string[] =>
  String(text ?? '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

/**
 * 算「面板与插件上下文」这一次该发什么 —— **纯函数**（无时间戳、无随机数，确定性）。
 *
 * 返回：
 *   · `null` → 发全量（没有基线 / 变化超过 2/3 / 只有顺序变了 —— 不如整份重发）
 *   · `''`   → 一个字都不用发（段落集合完全一样）
 *   · 字符串 → 只发这一段：变更标题 + 新增/变化的段落 + 失效的段落
 *
 * 为什么要单独写"这些段落已经失效"：模型是从后往前读的，它会把旧快照里的段落当成事实。
 * 一段内容被改掉，在纯文本比较里就是"旧的没了、新的来了"两件事 —— 只发新的、不告诉它
 * 旧的作废，它会同时相信两个版本的 git status。所以增量的最小完备表达是：
 * 「新的以这里为准」+「这些别再用」。（真正删掉一段也一样走这里，不用退回全量。）
 */
const ctxDeltaText = (oldText: string | null, newText: string, deltaLabel: string): string | null => {
  const next = ctxParagraphs(newText);
  if (!next.length) return null;
  if (oldText === null) return null;
  const prev = ctxParagraphs(oldText);
  if (prev.join('\n\n') === next.join('\n\n')) return '';
  const changed = next.filter((p) => !prev.includes(p));
  const removed = prev.filter((p) => !next.includes(p));
  // 只有顺序变了（集合相同）→ 全量；变化超过 2/3 → 全量（不如直接发一份完整的）
  if (!changed.length && !removed.length) return null;
  if (changed.length * 3 > next.length * 2) return null;
  const lines = [deltaLabel];
  if (changed.length) lines.push('【这些段落有更新，以这里为准】', changed.join('\n\n'));
  if (removed.length) lines.push('【这些段落已经失效，别再用】', removed.join('\n\n'));
  return lines.join('\n');
};

type ContextFlag = 'refs' | 'ctx';
type ContextPanel = Pick<Panel, 'chat' | 'compact'>;

interface ContextLink {
  message: ChatMessage;
  label: string;
  body?: string;
  previous?: ContextLink;
}

interface Snapshot {
  text: string;
  chain: ContextLink;
}

function link(message: ChatMessage, previous?: ContextLink): ContextLink {
  return { message, label: message.content, body: message.sent, previous };
}

/** 增量只有在全量锚点和中间各条仍在本次请求的历史窗口内时才成立。 */
function hasContextChain(chat: ChatMessage[], from: number, end: number, anchor: ContextLink): boolean {
  let current: ContextLink | undefined = anchor;
  for (let i = end; current && i >= from; i--) {
    const message = chat[i];
    if (!message.ctx) continue;
    if (message !== current.message || message.content !== current.label || message.sent !== current.body) return false;
    current = current.previous;
  }
  return current === undefined;
}

interface TurnContextOptions {
  newId(): string;
  save(): void;
  now?(): number;
}

export class TurnContext {
  // 每块面板只留上一份全文，并按已提交的消息核对来源。清空、裁剪或替换历史后重新建立基线。
  private snapshots = new WeakMap<ContextPanel, Snapshot>();
  constructor(private readonly options: TurnContextOptions) {}

  sync(
    panel: ContextPanel,
    user: ChatMessage,
    flag: ContextFlag,
    text: string,
    label: string,
    placement: 'opening' | 'append' = 'opening',
  ): boolean {
    if (!text) return false;
    const chat = panel.chat;
    const from = Math.max(0, panel.compact?.upTo ?? 0);
    let at = chat.length - 1;
    while (at >= from && !chat[at][flag]) at--;
    const last = at >= from ? chat[at] : undefined;

    // 相同正文不追加。旧会话的全量标签可能用了另一种语言，正文完全一致仍可作基线。
    if (last?.sent === text) {
      if (flag === 'ctx') this.snapshots.set(panel, { text, chain: link(last) });
      return false;
    }

    let body = text;
    let content = label;
    let previous: ContextLink | undefined;
    if (flag === 'ctx' && last) {
      const cached = this.snapshots.get(panel);
      const baseline = cached && hasContextChain(chat, from, at, cached.chain)
        ? cached
        : last.content === label && typeof last.sent === 'string'
          ? { text: last.sent, chain: link(last) }
          : undefined;
      const deltaLabel = t('（面板与插件上下文 · 变更）');
      const delta = ctxDeltaText(baseline?.text ?? null, text, deltaLabel);
      if (delta === '' && baseline) {
        this.snapshots.set(panel, { text, chain: baseline.chain });
        return false;
      }
      if (delta !== null) {
        body = delta;
        content = deltaLabel;
        previous = baseline?.chain;
      }
    }

    const message: ChatMessage = {
      id: this.options.newId(),
      role: 'user',
      content,
      sent: body,
      createdAt: (this.options.now ?? Date.now)(),
      silent: true,
      [flag]: true,
    };
    // 连续插入 refs 和 ctx 时，用户仍在末尾，第二条自然跟在第一条后面。
    if (placement === 'opening' && chat.at(-1) === user) chat.splice(chat.length - 1, 0, message);
    else chat.push(message);
    if (flag === 'ctx') this.snapshots.set(panel, { text, chain: link(message, previous) });
    this.options.save();
    return true;
  }
}
