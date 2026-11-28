import { createHash } from 'crypto';
import { estimateTextTokens } from './token-estimate';

/**
 * 命中率守卫 —— 每次发请求前给请求体拍一张"前缀指纹"，和上一次比，说清从哪里断的。
 *
 * ── 为什么需要这一层 ──────────────────────────────────────────────────
 *
 * 服务端按「最长公共 token 前缀」缓存，命中的部分只收 1/50 的钱。麻烦在于 OpenAI
 * 协议里 `tools` 排在所有 messages **之前**：工具声明、系统提示、历史中段里只要有
 * 一个字节变了，从那个字节往后的一切都要按全价重算。实测一个新会话跑四分钟，
 * 命中率只剩 36%~68% —— 掉的正是这些"悄悄变了"的字节。
 *
 * 但"变了"从来不是均匀的：**追加**一条消息是缓存友好的（前面整段仍然命中），
 * 而改系统提示等于把后面全部作废。这两件事在请求日志里长得一模一样（请求都变大了），
 * 光看总量分不出来，所以必须**分段定位**：system / tools / messages 各拍一份指纹，
 * 比出首个分叉在哪一段、分叉点之后还有多长。
 *
 * ── 这一层刻意不做的事 ────────────────────────────────────────────────
 *
 * ① 不修请求：不改顺序、不压缩历史、不重写提示。它只观察并报告，
 *    动手改是装配层的决定（谁改谁负责验证缓存是否真的回暖）。
 * ② 不碰副作用：不 import electron / fs / store / 网络，纯函数 + 纯数据。
 *    这样 `node --test` 能把源码转译后直接加载来测，不用起 Electron。
 * ③ 不做精确 tokenizer：守卫要回答的是"哪一段断了、断掉多长"，
 *    字符数配 1/3 密度就足够排序和报警；精确账由服务端返回的 usage 去对。
 */

/** 一次请求体拆成的三段 */
export interface PrefixSegments {
  /** 系统提示那段的规范化文本（OpenAI 协议里是 messages[0] 的 role=system；anthropic 是独立 system 字段） */
  system: string;
  /** tools 数组的规范化文本；没有工具就是空串 */
  tools: string;
  /** 每条消息一份规范化文本，顺序即发送顺序（不含 system 那条） */
  messages: string[];
}

export interface PrefixDiff {
  same: boolean;
  /** 第一个分叉出现在哪一段 */
  at: 'system' | 'tools' | 'messages';
  /** at==='messages' 时：前面有 commonMessages 条完全一样，分叉在第 commonMessages 条 */
  commonMessages: number;
  /** 分叉点之后（按本次请求算）还有多少字符 —— 白读量的字符口径 */
  tailChars: number;
  /** 给人看的一句话，写清"什么变了"（系统提示 / 工具表 / 第几条消息） */
  detail: string;
}

/** canonicalJson 里用来表达"这个位置什么都没有"的信物，和 null 分开 */
const MISSING: unique symbol = Symbol('missing');

/**
 * 稳定序列化：对象键排序、数组保持原顺序、不留 JSON 空白、undefined 视作不存在。
 *
 * **对象键为什么要排序**：{a,b} 和 {b,a} 发出去在 token 上确实不同，但我们的目的是
 * 判断"这次和上次是不是同一份东西"。同一个 JSON.stringify 出来的报文里键序是稳定的，
 * 可一旦某段代码用 `{ ...old, extra }` 重新拼了对象、或者从 store 里读回来再序列化，
 * 键序就可能变。键序一变指纹就变，守卫会喊"断了"，而服务端其实命中得好好的 ——
 * 假警报比不报还坏，所以对象键一律排序后再比。
 *
 * **数组为什么绝对不能排**：数组顺序就是发送顺序，token 序列跟着变，
 * 排一下等于把语义改了。排序键可以，排序数组不行 —— 这两件事看着对称，性质完全不同。
 *
 * **undefined 为什么要当不存在**：JSON.stringify 会把它在对象里丢掉、在数组里变成
 * null。既然真正发出去的报文里没有这个键，指纹里也不该凭空多出一个 null 位。
 * 同一个道理，函数和 symbol 也一并当不存在。
 */
export function canonicalJson(value: unknown): string {
  const text = write(value, []);
  return text === MISSING ? '' : text;
}

/**
 * 递归写入器。undefined / 函数 / symbol 返回 MISSING，由上层决定"跳过这一格"，
 * 而不是塞一个占位串 —— 占位串会把两个不同的值压成同一个指纹。
 */
function write(value: unknown, stack: unknown[]): string | typeof MISSING {
  if (value === null) return 'null';
  const kind = typeof value;

  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    const n = value as number;
    // 非有限数在 JSON 里没有表示，JSON.stringify 会落成 null，这里提前对齐。
    return Number.isFinite(n) ? JSON.stringify(n) : 'null';
  }
  if (kind === 'bigint') return JSON.stringify(String(value));
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return MISSING;

  if (kind !== 'object') return 'null';

  // 环引用：报文是从 JSON.parse 来的，理论上不会有环；但守卫挂在发请求的必经之路上，
  // 宁可留一句人话也不能在这里抛异常把整条请求带下去。
  if (stack.indexOf(value) >= 0) return JSON.stringify('[循环引用]');

  stack.push(value);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const item = write(value[i], stack);
        if (item !== MISSING) parts.push(item);
      }
      return '[' + parts.join(',') + ']';
    }
    if (value instanceof Date) return JSON.stringify(value.toISOString());
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i += 1) {
      const item = write(obj[keys[i]], stack);
      if (item !== MISSING) parts.push(JSON.stringify(keys[i]) + ':' + item);
    }
    return '{' + parts.join(',') + '}';
  } finally {
    stack.pop();
  }
}

/** role 是 system/developer 的消息算系统段（有些供应商把系统提示拆成多条第 developer） */
function isSystemish(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const role = (value as { role?: unknown }).role;
  return role === 'system' || role === 'developer';
}

/**
 * 把各种"请求体"统一成对象：字符串按 JSON 解析，对象原样返回，其余一律 null。
 *
 * 为什么要容错而不是抛：守卫是被业务代码顺手调用的，`observe(body)` 里那个 body
 * 可能来自 JSON.stringify、也可能是拼了一半的字符串。它挂了不能把用户的对话打挂，
 * 所以解析不出来就当作"这次没看见"，由调用方决定怎么处理。
 */
function asBodyObject(body: unknown): Record<string, unknown> | null {
  if (typeof body === 'string') {
    try {
      const parsed: unknown = JSON.parse(body.replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return null;
}

/**
 * 系统段：anthropic 是独立的 `system` 字段（字符串或 parts 数组），OpenAI 是
 * messages 开头那条 role=system。两种都认，顺带认开头的 developer 条。
 *
 * 返回 skip 是为了让调用方从 messages 里剔掉这几条 —— 否则同一条系统提示会同时
 * 算进 system 段和 messages 段，改一次就报两次断，计数直接翻倍。
 */
function splitSystem(root: Record<string, unknown>): { system: string; skip: number } {
  const heads: unknown[] = [];
  if (root.system !== undefined && root.system !== null) heads.push(root.system);
  const list = Array.isArray(root.messages) ? root.messages : [];
  let skip = 0;
  while (skip < list.length && isSystemish(list[skip])) {
    heads.push(list[skip]);
    skip += 1;
  }
  if (heads.length === 0) return { system: '', skip };
  // 单条时用那条自己的规范化文本，多条时整体规范化：都是"这一段的原文"。
  // 不把几段的 JSON 直接字符串拼接 —— 拼接会造出中间并不存在的字符，
  // 指纹就会依赖拼接方式本身，以后想换拼接符还得让历史指纹全部失效。
  // 先抹掉 cache_control / 压平纯文本片段：这两样在服务端不产生 token 差异（见上面）。
  const norm = heads.map((h) => collapseTextParts(stripCacheMarkers(h)));
  return { system: canonicalJson(norm.length === 1 ? norm[0] : norm), skip };
}

/**
 * 去掉"只影响服务端缓存标记、不进 token 流"的字段。
 *
 * 目前只有 `cache_control`：anthropic 协议拿它圈"缓存到这儿为止"，而 anthropic.ts
 * 是把它打在**本次请求最后一条消息**上的（见那个文件）。这条消息在下一发里不再是
 * 最后一条、标记就没了 —— 如果守卫把标记算进指纹，**每一发都会报一次断点**，
 * 而服务端其实命中得好好的。假警报比不报还坏（prefix-guard 开头那段就是讲这个），
 * 所以比较之前先把它抹掉。
 *
 * 顺带把"函数 / symbol / undefined"当不存在处理：它们本来也进不了报文。
 */
function stripCacheMarkers(v: unknown, depth = 0): unknown {
  if (depth > 16) return '[过深]';
  if (Array.isArray(v)) return v.map((x) => stripCacheMarkers(x, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'cache_control') continue;
      out[k] = stripCacheMarkers(val, depth + 1);
    }
    return out;
  }
  return v;
}

/**
 * 把"只由文本片段组成的 content 数组"压成字符串。
 *
 * 同一个句子，发出去可能是 `"text"`，也可能是 `[{type:'text', text:'…'}]`
 * （anthropic 那条打 cache_control 的消息就是后者，下一发又变回前者）。
 * 两者在服务端 tokenize 出来是同一串 token，缓存能命中；守卫必须跟着认这一点，
 * 否则又会退化成"每发都报一次断"。
 *
 * **只压纯文本数组**：带图（image_url / image / 其它 type）的保持原样 —— 那些的
 * 结构差异是真的会影响 token。
 */
function collapseTextParts(v: unknown): unknown {
  // 裸的 parts 数组（anthropic 的 system 字段允许这么写）
  if (Array.isArray(v)) {
    if (v.length === 0) return v;
    const allText = v.every((p) => p && typeof p === 'object' && (p as Record<string, unknown>).type === 'text');
    return allText ? v.map((p) => String((p as Record<string, unknown>).text ?? '')).join('') : v;
  }
  if (!v || typeof v !== 'object') return v;
  const m = v as Record<string, unknown>;
  const parts = m.content;
  if (!Array.isArray(parts) || parts.length === 0) return v;
  const allText = parts.every((p) => p && typeof p === 'object' && (p as Record<string, unknown>).type === 'text');
  if (!allText) return v;
  return { ...m, content: parts.map((p) => String((p as Record<string, unknown>).text ?? '')).join('') };
}

/** 把一次请求体（OpenAI 或 anthropic 两种形状都认）拆成三段并规范化 */
export function segmentsOf(body: unknown): PrefixSegments {
  const root = asBodyObject(body);
  if (!root) return { system: '', tools: '', messages: [] };

  const { system, skip } = splitSystem(root);
  const list = Array.isArray(root.messages) ? root.messages : [];
  const messages: string[] = [];
  for (let i = skip; i < list.length; i += 1) {
    messages.push(canonicalJson(collapseTextParts(stripCacheMarkers(list[i]))));
  }

  // 没声明工具（undefined/null）和声明了空数组，在报文里是同一件事：没有工具。
  // 都归成空串，免得"某处从 undefined 换成 []"这种等价改写被当成断点报警。
  const rawTools = root.tools;
  const tools =
    Array.isArray(rawTools) && rawTools.length === 0
      ? ''
      : rawTools === undefined || rawTools === null
        ? ''
        : canonicalJson(stripCacheMarkers(rawTools));

  return { system, tools, messages };
}

/**
 * 16 位十六进制指纹（sha256 前 16 位）。
 *
 * 只取前 64 bit：这是给人看、进日志、挂断点归因的标签，不是防碰撞的校验和。
 * 完整 64 位会让日志里它占掉半屏，反而看不见"什么变了"那句话。
 */
export function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * 估算字符→token。
 *
 * 与面板上下文共享宽字符估算：宽字符一字一 token，其余三字符一 token。
 *
 * **只给字符数时（本接口的必填参数）分不清宽窄**，只能按 3 字符 1 token 估，
 * 那是个偏低的下界；调用方手里有原文时把原文作为第二个参数传进来，
 * 就会按宽字符精确算。守卫内部（PrefixTracker）总是传原文的，
 * 只有外部想拿一个裸字符数粗估时才走下界。
 */
export function estimateTokens(chars: number, text?: string): number {
  return estimateTextTokens(chars, text);
}

/** 分叉点之后、本次请求里"白读"的那部分原文（token 估算要用它分辨宽窄） */
function tailTextOf(next: PrefixSegments, at: PrefixDiff['at'], commonMessages: number): string {
  const rest = next.messages.join('');
  if (at === 'system') return next.system + next.tools + rest;
  if (at === 'tools') return next.tools + rest;
  return next.messages.slice(commonMessages).join('');
}

/**
 * 比较上一次和这一次的分段，定位首分叉。
 *
 * 按 system、tools、messages 的请求顺序定位首个不同的分段，即需要重算的起点。
 *
 * **尾长的口径**：一律按**本次请求**算。上一轮的字符数是已经花掉的，救不回来；
 * 本次的尾长才是"这一趟要按全价买多少"，也是下一轮还能不能补回来的上限。
 */
export function diffPrefix(prev: PrefixSegments, next: PrefixSegments): PrefixDiff {
  const prevSystem = prev?.system ?? '';
  const prevTools = prev?.tools ?? '';
  const prevMessages = Array.isArray(prev?.messages) ? prev.messages : [];
  const nextSystem = next?.system ?? '';
  const nextTools = next?.tools ?? '';
  const nextMessages = Array.isArray(next?.messages) ? next.messages : [];

  if (prevSystem !== nextSystem) {
    const tail = tailTextOf(next, 'system', 0);
    /*
     * 细分三种情况：系统段**追加**（压缩把前情摘要插进来、插件注入一段）和
     * **变短**（摘要被重写）跟"有人往系统提示里塞了时间戳"是两回事 ——
     * 前者是设计内的，后者是 bug。归因这句话要能把人引到正确的排查方向上去。
     */
    const detail = nextSystem.startsWith(prevSystem)
      ? `系统段尾部追加了内容（${prevSystem.length}→${nextSystem.length} 字符，多半是压缩插入前情摘要或插件注入）`
      : prevSystem.startsWith(nextSystem)
        ? `系统段变短（${prevSystem.length}→${nextSystem.length} 字符，多半是压缩改写了摘要）`
        : `系统提示变了（${prevSystem.length}→${nextSystem.length} 字符）`;
    return {
      same: false,
      at: 'system',
      commonMessages: 0,
      tailChars: tail.length,
      detail: `${detail}，后面 ${tail.length} 字符要按全价重算`,
    };
  }

  if (prevTools !== nextTools) {
    const tail = tailTextOf(next, 'tools', 0);
    return {
      same: false,
      at: 'tools',
      commonMessages: 0,
      tailChars: tail.length,
      detail:
        `工具表变了（${prevTools.length}→${nextTools.length} 字符），` +
        `后面 ${tail.length} 字符要按全价重算`,
    };
  }

  // 逐条比：消息是只追加的，所以公共前缀一断，后面就全不一样了，没有"再对齐"的可能。
  const shared = Math.min(prevMessages.length, nextMessages.length);
  let common = 0;
  while (common < shared && prevMessages[common] === nextMessages[common]) common += 1;

  // 纯追加（含完全一样）：公共前缀正好吃掉了上一次的全部消息，新消息只是接在后面。
  // 这是缓存友好的形状 —— 服务端能命中的前缀一点没变，所以**不算断点**。
  // 这一条是整层的关键语义：如果把追加也报成断点，正常对话每一轮都会报警，
  // 告警一旦成为常态，真正的断开就没人看了。
  if (common === prevMessages.length && nextMessages.length >= prevMessages.length) {
    const added = nextMessages.length - prevMessages.length;
    return {
      same: true,
      at: 'messages',
      commonMessages: prevMessages.length,
      tailChars: 0,
      detail:
        added === 0
          ? `和上次完全一致（${nextMessages.length} 条消息全在缓存里）`
          : `纯追加 ${added} 条消息（前 ${prevMessages.length} 条没动），缓存友好`,
    };
  }

  const tail = tailTextOf(next, 'messages', common);
  // 消息变少（回退 / 重发 / 截断）：本次没有更多字符要花钱，但基线确实动了，
  // 不能报 same —— 下一次再追加时会从更短的位置重来，得让装配层知道基线短了。
  if (common >= nextMessages.length) {
    return {
      same: false,
      at: 'messages',
      commonMessages: common,
      tailChars: 0,
      detail:
        `消息比上次少了 ${prevMessages.length - nextMessages.length} 条` +
        `（第 ${common + 1} 条起不见了），本次没有更多字符要重算`,
    };
  }

  return {
    same: false,
    at: 'messages',
    commonMessages: common,
    tailChars: tail.length,
    detail:
      `第 ${common + 1} 条消息变了（前 ${common} 条仍可命中），` +
      `后面 ${tail.length} 字符要按全价重算`,
  };
}

/**
 * 一轮对话里的观察者：第一次 observe 只记基线，之后每发一次请求比一次。
 *
 * 为什么做成有状态的小类而不是一个函数：基线必须留着，且**跨轮也要接得上** ——
 * 服务端的缓存不认"轮"这个概念，上一轮最后一次请求的前缀就是这一轮第一次请求
 * 能命中的上限。轮首那一次往往是"纯追加"（新用户消息），正常情况不报断点；
 * 但如果压缩、装插件、重启之类在轮首改了前缀，不接基线就看不见它。
 * 所以构造时可以给一份 `baseline`（装配层按面板存着上一轮的最后一帧）。
 *
 * 计数口径仍是"本轮"：`reset()` 把计数和基线一起清掉，由调用方决定什么时候用。
 */
export class PrefixTracker {
  private prev: PrefixSegments | null = null;
  private breakCount = 0;
  private whiteChars = 0;
  private whiteTokens = 0;
  private seq = 0;
  private readonly onBreak?: (info: PrefixDiff & { tailTokens: number; seq: number }) => void;

  constructor(opts?: {
    onBreak?: (info: PrefixDiff & { tailTokens: number; seq: number }) => void;
    /** 上一轮最后一帧（跨轮接续用；没有就本轮第一次请求只记基线） */
    baseline?: PrefixSegments | null;
  }) {
    this.onBreak = opts?.onBreak;
    this.prev = opts?.baseline ?? null;
  }

  /**
   * 传进来的就是**实际要 POST 的 JSON 字符串**（或者已解析对象）。
   * 首次返回 null 表示"只记了基线、没得比"；之后返回本次与上次的差异。
   */
  observe(body: string | unknown): PrefixDiff | null {
    const root = asBodyObject(body);
    // 解析不出来就当这次没看见：宁可漏一次观测，也不能拿空分段去覆盖基线，
    // 否则下一次正常的请求会被报成"整段重建"，把真账搅浑。
    if (!root) return null;

    const next = segmentsOf(root);
    const prev = this.prev;
    this.prev = next;
    if (!prev) return null;

    const diff = diffPrefix(prev, next);
    if (diff.same) return diff;

    this.breakCount += 1;
    this.seq += 1;
    this.whiteChars += diff.tailChars;
    const tailTokens = estimateTokens(diff.tailChars, tailTextOf(next, diff.at, diff.commonMessages));
    this.whiteTokens += tailTokens;

    // 回调是给别人记日志/报警用的。它自己抛异常不能连累真正的请求 ——
    // 守卫是旁路，旁路坏了最多没记录，没道理让用户发不出消息。
    try {
      this.onBreak?.({ ...diff, tailTokens, seq: this.seq });
    } catch {
      /* 忽略：观察者的错不是请求的错 */
    }
    return diff;
  }

  /** 本轮断了几次 */
  get breaks(): number {
    return this.breakCount;
  }

  /** 本轮白读的字符数 */
  get brokenChars(): number {
    return this.whiteChars;
  }

  /** 本轮白读的估算 token（取整：显示用，别给人看 12.333） */
  get brokenTokens(): number {
    return Math.round(this.whiteTokens);
  }

  /**
   * 最后一帧的分段 —— 装配层把它按面板存下来，下一轮构造时当 baseline 传回来。
   * 没有观测过就是 null（这时不要覆盖调用方手里的旧基线）。
   */
  snapshot(): PrefixSegments | null {
    return this.prev;
  }

  /** 换了新的一轮（新用户消息）时清基线 —— 计数也归零，因为记账的口径是"本轮" */
  reset(): void {
    this.prev = null;
    this.breakCount = 0;
    this.whiteChars = 0;
    this.whiteTokens = 0;
    this.seq = 0;
  }
}
