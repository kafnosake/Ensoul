import type { ChatMessage } from '../shared/types';
import { expandChatResponses, normalizeAnswerText } from '../shared/chat-history';
import type { ApiMessage } from './chat-core';

/* ───────────────────── 压缩的「无模型预修剪」投影 ───────────────────── */

/**
 * 旧工具结果的修剪口径 —— **与 chat-core 的 PRUNE_AT / PRUNE_HEAD / PRUNE_TAIL 对齐**（8,192 / 4,096 / 1,024）。
 *
 * 为什么不 import 那几个常量：它们是 chat-core 的私有实现，而且两处修剪的**时机**不同 ——
 * 那边管「一次工具结果实发时」的封顶，这边管「历史已经旧了、压缩要来了」的投影。
 * 数字必须一样：同一段文本在两处被截成两种长度，等于给同一份历史准备两个字节版本。
 *
 * 为什么不复用 pruneToolText()：它留的标记写的是「工具结果的中间部分已修剪」。
 * 这里是另一件事（整段旧历史按水位投影），标记得说清是哪一种，不然模型会以为工具当时就返回了半截。
 */
const PRUNE_AT = 8_192;
const PRUNE_HEAD = 4_096;
const PRUNE_TAIL = 1_024;
const PRUNE_MARK = '\n\n[... 较早的工具结果已按上下文压缩投影修剪 ...]\n\n';

/**
 * 旧图从请求里摘掉之后留在正文里的一行占位。
 * **确定性、不带时间戳** —— 同一个水位下投影出来必须逐字节一致（缓存纪律，见 projectOldMessage）。
 */
const IMAGE_DROPPED_MARK = '\n\n[较早消息里的图片已从上下文卸载]';

/**
 * 旧图卸载后的占位，**带原图路径** —— 卸掉像素，但路径必须留着。
 *
 * 为什么要带路径：模型靠它 read_image 再看一眼，或者拿去做图生图。
 * 只写“图片已卸载”等于把线索也一起抹了。
 *
 * **确定性**：同样的图出来同样的字节（不带时间戳、不掺会话 id），
 * 否则水位前面的前缀每轮都不一样，缓存从那里往后全价重算。
 */
export const imageDroppedMark = (files?: string[]): string => {
  const list = (files ?? []).map((f) => String(f || '').trim()).filter(Boolean);
  if (!list.length) return IMAGE_DROPPED_MARK;
  return '\n\n[较早消息里的图片像素已从上下文卸载，原图还在原处 —— 要看就自己 read_image]\n'
    + list.map((f, i) => (list.length > 1 ? `图${i + 1}：${f}` : `图：${f}`)).join('\n');
};

/** 一个工具结果投影之后还剩多少字符（估算与真投影必须同一口径，否则"修完还超"会判错） */
export const projectedResultLength = (result: string): number => {
  const s = String(result ?? '');
  return s.length <= PRUNE_AT ? s.length : PRUNE_HEAD + PRUNE_MARK.length + PRUNE_TAIL;
};

/** 真投影：超过 8192 字符就留头 4096 + 标记 + 尾 1024（尾里是结论和报错，只砍中间） */
export const projectedToolResult = (result: string): string => {
  const s = String(result ?? '');
  if (s.length <= PRUNE_AT) return s;
  return s.slice(0, PRUNE_HEAD) + PRUNE_MARK + s.slice(-PRUNE_TAIL);
};

/** 这组调用里有没有真需要修剪的结果（都没有就别克隆，省一次分配） */
const toolCallsNeedPrune = (calls: ChatMessage['toolCalls']): boolean =>
  !!calls?.length && calls.some((c) => String(c.result ?? '').length > PRUNE_AT);

/**
 * **无模型投影修剪**：把「已经走过水位」的那些消息里又大又旧的东西换掉 ——
 *   · `toolCalls[].result` 超过 8192 字符 → 头 4096 + 标记 + 尾 1024；
 *   · 用户消息的图从请求里摘掉（换成一行占位）。
 *
 * **只返回副本，`panel.chat` 一个字不改**：界面、摘要存档、/compress 的隐性存档看的都是原文。
 *
 * 为什么只在「水位之前」动：投影会改掉发给模型的字节，而缓存按前缀命中 ——
 * 每轮都按最新状态投影等于每轮重写前缀，命中率归零。水位只在**压缩判定那一刻**往前挪一次，
 * 挪完之前输入不变、函数是纯的、占位里没有时间戳，投影结果就**逐字节稳定**。
 */
const projectOldMessage = (m: ChatMessage): ChatMessage => {
  const callsPrune = toolCallsNeedPrune(m.toolCalls);
  // 新版历史把调用挂在 responses 上（expandChatResponses 回放的是那一份），两处都要投影
  const responsesPrune = !!m.responses?.some((r) => toolCallsNeedPrune(r.toolCalls));
  // 只有用户消息的图会进请求（见 apiMessages 装配），别的角色身上摘图没有意义
  const hasImages = m.role === 'user' && (m.images?.length ?? 0) > 0;
  if (!callsPrune && !responsesPrune && !hasImages) return m;
  const out: ChatMessage = { ...m };
  if (callsPrune) out.toolCalls = m.toolCalls!.map((c) => ({ ...c, result: projectedToolResult(c.result) }));
  if (responsesPrune) {
    out.responses = m.responses!.map((r) =>
      toolCallsNeedPrune(r.toolCalls)
        ? { ...r, toolCalls: r.toolCalls!.map((c) => ({ ...c, result: projectedToolResult(c.result) })) }
        : r,
    );
  }
  if (hasImages) {
    delete out.images;
    // 模型看到的是用户那条的 `sent`（原话 + 运行时快照），占位拼在它后面
    out.sent = `${typeof m.sent === 'string' ? m.sent : m.content}${imageDroppedMark(m.images)}`;
  }
  return out;
};

/**
 * 按水位把一段历史投影成「发给模型的那一份」。
 * `from` = 这段在 `panel.chat` 里的**绝对**起点（水位存的是绝对下标）。
 */
export const projectHistory = (msgs: ChatMessage[], from: number, watermark: number): ChatMessage[] =>
  watermark <= from ? msgs : msgs.map((m, i) => (from + i < watermark ? projectOldMessage(m) : m));

/**
 * 附图的**源文件路径** —— 跟像素一起交给模型的一条正文尾巴。
 *
 * 为什么必须给：模型从图像块里看得见画面，却**不知道它是磁盘上的哪个文件**。
 * 不给路径，它想放大细节、想裁一块、想拿去做图生图，就只能去 shots 目录里
 * 按 mtime 猜哪张是刚才那张（像素画布就是这么写的：扫目录 + sort by mtime）。
 * 而 shots 是带随机后缀的名字，猜中才怪 —— 这就是“贴了张图，模型找源文件
 * 找半天”的全部原因。
 *
 * 三条纪律：
 *   · **确定性**：同样的图出来同样的字（不带时间戳、不掺会话 id）—— 它进的是
 *     请求前缀，一变就从那里往后全价重算。
 *   · **只给路径，不给尺寸**：尺寸要解图（异步），而这条尾巴在投影里也会被用到，
 *     那里必须是纯的；真要量比例，让模型自己 read_image。
 *   · data URL 不给（没落盘，给了也没用）。
 */
function imagePathNote(files: string[]): string {
  const list = (files ?? []).map((f) => String(f || '').trim()).filter((f) => f && !/^data:/i.test(f));
  if (!list.length) return '';
  return [
    '',
    '',
    '【附图的源文件】上面像素已经给你了；要放大细节、裁一块、拿去图生图或做贴图，',
    '直接用下面的路径调 read_image / image_crop / comfyui_run 的 image —— 不要去扫目录猜“最新一张”：',
    ...list.map((f, i) => (list.length > 1 ? `图${i + 1}：${f}` : `图：${f}`)),
  ].join('\n');
}

type LoadImagePart = (file: string) => Promise<{ type: 'image_url'; image_url: { url: string } } | null>;

/** 只在请求体里装图片，源文件路径仍留在对应的正文里。 */
export async function buildApiMessage(
  role: string, body: string, pics: string[] | undefined, loadImagePart: LoadImagePart,
): Promise<ApiMessage> {
  const list = (pics ?? []).map((file) => String(file || '')).filter(Boolean);
  if (!list.length) return { role, content: body };

  const parts = (await Promise.all(list.map(loadImagePart))).filter((part) => part !== null);
  const text = body + imagePathNote(list);
  if (!parts.length) return { role, content: text };
  return { role, content: [...(body ? [{ type: 'text', text }] : []), ...parts] };
}

interface HistoryWindow {
  from: number;
  end: number;
  watermark: number;
}

/** 回放按历史顺序生成平坦的接口消息，界面专用的工具记录只用于定位回复锚点。 */
export async function buildHistoryMessages(
  chat: ChatMessage[], { from, end, watermark }: HistoryWindow, loadImagePart: LoadImagePart,
): Promise<ApiMessage[]> {
  const history = expandChatResponses(projectHistory(chat.slice(from, end), from, watermark));
  const groups = await Promise.all(history.filter((message) => message.role !== 'tool').map(async (message): Promise<ApiMessage[]> => {
    const text = normalizeAnswerText(message.content ?? '');
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return [
        {
          role: 'assistant',
          content: message.responseOf ? (text || null) : null,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id, type: 'function', function: { name: call.name, arguments: call.args },
          })),
        },
        ...message.toolCalls.map((call) => ({ role: 'tool', tool_call_id: call.id, content: call.result })),
        ...(!message.responseOf && text ? [{ role: 'assistant', content: text }] : []),
      ];
    }

    let body = text;
    if (message.role === 'user' && typeof message.sent === 'string') {
      body = message.sent;
    } else if (message.role === 'assistant' && message.actions?.length) {
      const actions = message.actions.slice(-6)
        .map((action) => (action.trim().length > 60 ? '- ' + action.trim().slice(0, 60) : '- ' + action));
      body = text + '\n\n[那一轮的动作] ' + actions.join('\n');
    }
    return [await buildApiMessage(message.role, body, message.role === 'user' ? message.images : undefined, loadImagePart)];
  }));
  return groups.flat();
}
