export interface ChatQuote {
  id: string;
  type: 'text' | 'image' | 'card';
  /** 选中的文本内容，或者图片在工作区的相对路径/绝对路径/URL */
  content: string;
  /** 来源角色或提示（可选） */
  source?: string;
  /**
   * 这一条引用里含**几个东西** —— 只有元素标记会填。
   *
   * 为什么需要它：标记的 `content` 是三大段带选择器的文本，塞进输入框上方那一排
   * 精贵的横条里根本没法看（一条就占满）。有 count 就只显示「标记了 3 个内容」
   * 这样一个小徽章，而 `content` 原样留着 —— 发送时照样展开成完整的引用块。
   */
  count?: number;
  /**
   * type === 'card' 时才有：拖进来的那张**风格卡片**的档案。
   *
   * 输入框用徽章和悬停预览展示卡片。content 保留 buildCardInstruction
   * 生成的完整指令，发送时直接使用。
   */
  card?: QuoteCard;
}

/** 被拖进对话的一张风格卡片的展示档案（只用于界面，发送不读它） */
export interface QuoteCard {
  /**
   * 这张卡是哪一类：风格卡片（画法）还是角色卡（是谁）。
   * 缺省当 `style` 处理 —— 老版本插件拖出来的档案里没有这个字段。
   */
  kind?: 'style' | 'character';
  /** 卡片标题 */
  title: string;
  /** 关联工作流名（角色卡里是它的常用工作流，可能为空） */
  workflow: string;
  /** 用户写的风格总结 = 复现时的还原目标（不是拿去提交的提示词） */
  stylePrompt?: string;
  /** 这张图当初真正用的提示词；角色卡里是 LoRA 作者给的基础提示词 */
  defaultPrompt?: string;
  negativePrompt?: string;
  /** 角色卡：主 LoRA 文件名（徽章和预览上要能一眼看出是谁的 LoRA） */
  lora?: string;
  /**
   * 角色卡：**这张卡上挂了哪些资料块**（kind + label）。
   *
   * 不再写 route / refImage / triggers 这些固定字段 ——
   * 角色卡是"一个名字挂一堆资料"，资料种类不写死（LoRA、三视图、设定、3D、声音……）。
   * 预览只要照实列出来，用户一眼看到"这次带上了什么"，而不是被塞进某几个格子里。
   */
  assets?: { kind: string; label: string }[];
  /** 角色卡：备注/设定摘要（预览里可选展示） */
  note?: string;
  /** 封面图 —— 已经是能直接给 <img src> 的地址（file:/// 绝对路径） */
  image?: string;
  params?: {
    size?: string;
    steps?: number;
    cfg?: number;
    model?: string;
    [k: string]: unknown;
  };
  /** 这份档案是从哪个插件面板拖过来的（留个出处，便于以后加别的来源） */
  from?: string;
}

/** 会话草稿里只在当前应用进程内传递的附件。 */
export interface DraftMediaFields {
  shots: string[];
  quotes: ChatQuote[];
}

/** 未发送的完整输入。接回时可合并到当前草稿，也可由用户丢弃。 */
export interface ChatDraftContent {
  draft: string;
  shots: string[];
  quoted: ChatQuote[];
}

export interface ChatSubmitDraft extends ChatDraftContent {
  id: string;
}

/** Identity of the active desktop panel requesting a text-only message. */
export interface ChatTextOnlyScope {
  workspace: string;
  createdAt: number;
}

export const DRAFT_READ_TIMEOUT_MS = 120_000;

export interface DraftReadResult {
  id: string;
  shots: string[];
  error: string;
}

export interface DraftReadState {
  pending: number;
  ready: DraftReadResult[];
}
