import type { ChatMessage } from './types';

export type ChatHistoryMessage = ChatMessage & { responseOf?: string };

/**
 * 这条是**人说的话**吗 —— 全仓唯一判据。
 *
 * `role:'user'` 里混着两种东西：人说的话，和机器塞进来的铺垫 ——
 *   · `refs`  本轮可用工具与技能清单
 *   · `ctx`   面板与插件上下文（面板事实 + 插件每轮动态）
 *   · `silent` 插件报的状态变更（交付到位了叫发起人接着办）
 * 后三种进历史是为了模型能回放（见 types.ts 那三处注释），但**它们不是用户说的**：
 * 界面上不显示，也不该被当成"用户开口的第一句"。
 *
 * 从前各处自己判，而多数地方只判 `role === 'user'` —— 于是
 * 「（本轮可用工具与技能清单）」被当成用户说的第一句话：
 *   · 自动起名把面板标题起成「工具与技能清单」（这条最刺眼）；
 *   · 历史抽屉把机器标签收成一段会话的开头，标题跟着歪；
 *   · 便签记下一句"（面板与插件上下文）"，用户回头查全是空标签；
 *   · 轮数统计把每条注入都数成一整轮（实测一块只有十几轮的会话显示 267 轮）。
 * 判据只留这一处，别处一律调它。
 */
export function isHumanMessage(m?: ChatMessage | null): boolean {
  // 最后一道按**正文**认：极老的存档里那两条可能连 refs / ctx 标记都没写，
  // 只留下「（本轮可用工具与技能清单）」这几个字 —— 只按标记判它们会漏过去。
  if (!m || m.role !== 'user' || m.silent || m.refs || m.ctx) return false;
  return !isMachineLabel(m.content);
}

/**
 * 机器铺垫那几个**写死的标签**（见 index.ts 的 syncContext 调用点）。
 *
 * 除了 isHumanMessage 那个标记判据，还得按正文认一次 —— 旧存档里那两条
 * 没有 refs / ctx 标记可回查，而面板标题也可能就是照它们起的。
 */
const MACHINE_LABELS = [
  '本轮可用工具与技能清单',
  '可用工具与技能清单',
  '工具与技能清单',
  '工具技能清单',
  '面板与插件上下文',
  '面板与插件上下文变更',
  '面板与插件上下文查看',
  '面板与插件上下文说明',
  '面板与插件上下文介绍',
  '工具与插件上下文',
  '工具与插件上下文查看',
];

/**
 * 这句话/这个标题是不是**照着机器铺垫起的**。
 *
 * 去标点空格后**整串比对**，不做子串猜：猜宽了会误伤正常标题
 * （"模型清单实时同步问题""搜索技能市场中的ComfyUI技能"都是人话起的）。
 */
export function isMachineLabel(text: string): boolean {
  const s = String(text ?? '').replace(/[\s"'《》「」【】（）()·,，、。.:：;；!！?？]/g, '');
  return !!s && MACHINE_LABELS.includes(s);
}

/**
 * 助手一段回复的**规范正文** —— 实发和回放必须用同一份。
 *
 * 刮掉两样东西：模型手写的 `[那一轮的动作]`（留着就是给它继续模仿的样板），
 * 以及行尾多余的空行。
 *
 * 为什么它必须同时出现在"发请求"和"回放历史"两条路上：回放的那条消息和当时
 * 实发的那条差一个字节，服务商的前缀缓存就从那里断开，之后整段全价重算。
 * 从前只有回放这条路做刮除，实发用的是模型原样吐出来的字 —— 两边永远不一样。
 */
export function normalizeAnswerText(text: string): string {
  return String(text ?? '')
    .replace(/\n*\[那一轮的动作\][^\n]*(?:\n[-•][^\n]*)*/g, '')
    .replace(/\n+$/, '');
}

/** 按原消息锚点还原每次模型回复，供界面和模型历史共用。 */
export function expandChatResponses(messages: ChatMessage[]): ChatHistoryMessage[] {
  const anchors = new Set(messages.map((message) => message.id));
  const after = new Map<string, ChatHistoryMessage[]>();
  const fallback = new Map<ChatMessage, ChatHistoryMessage[]>();

  for (const message of messages) {
    if (message.role !== 'assistant' || !message.responses?.length) continue;
    for (const response of message.responses) {
      if (!response.content && !response.toolCalls?.length) continue;
      const expanded: ChatHistoryMessage = {
        id: response.id,
        responseOf: message.id,
        role: 'assistant',
        content: response.content,
        createdAt: response.createdAt ?? message.createdAt,
        toolCalls: response.toolCalls,
      };
      if (anchors.has(response.afterMessageId)) {
        const pending = after.get(response.afterMessageId) ?? [];
        pending.push(expanded);
        after.set(response.afterMessageId, pending);
      } else {
        const pending = fallback.get(message) ?? [];
        pending.push(expanded);
        fallback.set(message, pending);
      }
    }
  }

  const expanded: ChatHistoryMessage[] = [];
  for (const message of messages) {
    expanded.push(...(fallback.get(message) ?? []));
    if (message.role !== 'assistant' || !message.responses?.length) expanded.push(message);
    expanded.push(...(after.get(message.id) ?? []));
  }
  return expanded;
}
