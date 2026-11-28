/**
 * 请求里 `tools` 那一段的**稳定版** —— 一轮之内一个字节都不许变。
 *
 * 为什么值得单独一个模块：服务端的缓存是**最长公共 token 前缀**，而 `tools`
 * 排在所有 messages 之前。增加或删除工具声明会使其后的缓存前缀失效。
 * 原先 tool_find 将查到的参数表追加到 activeTools，导致随后的请求重新处理历史。
 * 缓存协议及测量方法见 docs/cache-prefix-protocol.md。
 *
 * 所以这里的规矩只有两条：
 *   1. **声明面恒定**：真正随请求走的永远是"常驻那几个 + 一个通用 dispatcher"，
 *      与插件此刻装了几个、模型刚取过哪张表都无关；
 *   2. **其余工具走 dispatcher**：`tool_call({"name":…,"arguments":{…}})` 一条
 *      通用声明把任意被授权工具叫起来 —— 参数表只以**历史消息**的形式出现
 *      （tool_find 的回执），历史只追加、不改写，缓存因此一直有效。
 *
 * 另一个收益：这套声明对所有会话逐字节相同，所以**新开的会话**也能接到上一个
 * 会话留下的缓存，而不是从零开始付一遍工具表的钱。
 *
 * 工具很少的面板（≤ allMax，或者压根没有 tool_find）仍然整表全发：
 * 那时候"两段式"省下来的那点钱还不如多绕一步贵。
 */

import type { ToolSpec } from './chat-core';
import * as crypto from 'crypto';

/** 通用调度工具的名字 —— 别改成别的，提示词、路由表、审计日志都按它认 */
export const DISPATCH_TOOL = 'tool_call';

/** 超过这么多个工具才值得做两段式（和旧的 WIRE_ALL_MAX 同口径） */
export const SURFACE_ALL_MAX = 40;

/**
 * 索引里带参数名的上限（字符）。超了就退回"只给名字"——
 * 索引进的是系统提示，太长的话每轮都在白烧；参数名只是"少调一次 tool_find"，
 * 不是必须全有。
 */
const INDEX_WITH_PARAMS_MAX = 9000;

/** 一条工具声明里最多列几个参数名（太长的函数签名反而没人看） */
const INDEX_PARAM_CAP = 5;

export interface SurfaceInput {
  /** 这块面板被授权的全部工具（顺序无所谓，这里会按名字排序） */
  all: ToolSpec[];
  /** 常驻工具的判断（agent.ts 的 isResidentTool） */
  isResident: (name: string) => boolean;
  /** 只进指纹、不影响排序：面板种类 + 授权套件，变了就说明"这是另一张表" */
  scope?: string;
}

export interface SurfacePlan {
  /** 这张表的指纹（名字 + 说明长度 + 参数个数）。缓存与"该不该重算"都看它 */
  sig: string;
  /** 真正随请求发出的声明：排序固定 + 末尾按需追加 dispatcher */
  wire: ToolSpec[];
  /** 其余工具的一行索引（进系统提示）；空串 = 整表全发，没有索引 */
  index: string;
  /** 没直接声明的工具还能不能经 `tool_call` 调到 */
  viaDispatcher: boolean;
}

/**
 * `tool_call` 的声明。
 *
 * 参数只给到"名字 + 参数对象"这一层，不重复任何子工具的形状 —— 子工具的形状
 * 由 tool_find 的回执（历史消息）告诉模型，这也正是缓存友好的地方：
 * 声明面恒定，学习过程全在尾部。
 */
export function getDispatchToolSpec(): ToolSpec {
  return {
    type: 'function',
    function: {
      name: DISPATCH_TOOL,
      description:
        '调用一个没有直接声明在本次请求 tools 里的工具（其余工具一律经它调用）。'
        + 'name 填工具名，arguments 填它的参数对象（类型照 tool_find 取到的 schema，或索引里列出的参数名）。'
        + '**arguments 必须是对象，不要传 JSON 字符串。**'
        + '不知道叫什么就先 tool_find 给个关键词；参数不确定就先 tool_find 取完整参数表。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要调用的工具名，例如 comfyui_run' },
          arguments: {
            type: 'object',
            description: '该工具的参数对象，按它的 JSON Schema 填；没有参数就给 {}',
            additionalProperties: true,
          },
        },
        required: ['name'],
      },
    },
  };
}

/**
 * 按名字排 —— 插件加载顺序、文件系统顺序都可能变，声明面的字节不能跟着变。
 *
 * 名字撞车时（两个插件声明了同一个工具名）再按说明、参数 JSON 长度兜底：
 * `Array.prototype.sort` 是稳定的，不写兜底的话，同名那两条的相对顺序就取决于
 * 加载顺序，声明面字节跟着抖 —— 而跨插件重名是真实存在的（`plugins.ts` 的 addTool
 * 只在插件内部去重）。
 */
const byName = (a: ToolSpec, b: ToolSpec): number => {
  const x = String(a?.function?.name ?? '');
  const y = String(b?.function?.name ?? '');
  if (x !== y) return x < y ? -1 : 1;
  const dx = String(a?.function?.description ?? '');
  const dy = String(b?.function?.description ?? '');
  if (dx !== dy) return dx < dy ? -1 : 1;
  const px = JSON.stringify(a?.function?.parameters ?? {}) ?? '';
  const py = JSON.stringify(b?.function?.parameters ?? {}) ?? '';
  return px.length - py.length;
};

/* ══════════════════════════════════════════════════════════════════════════
 * 工具声明的**内容指纹** —— 变更判定不许再用"说明长度 / 属性个数"这种弱指纹。
 *
 * 长度或属性计数可能忽略等长的变更，包括参数改名、值类型变化、必填列表或说明改动。
 * 误判为未变更时，reassemble 不会刷新，tool_find 仍会返回旧参数结构。
 *
 * 使用 SHA-256 对规范化后的工具名、说明和参数 JSON 生成完整指纹。
 * JSON 键和 required 列表先排序，空结构使用统一表示。
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 规范化一个声明树：键排序、undefined 丢弃、数值归一。环形/畸形结构有深度上限。
 *
 * 排序是**必须**的：插件是自由拼 JSON schema 的，`properties` 的键顺序未必稳定，
 * 不排序的话同一份声明每次都算出不同指纹，等于每步都在"变"。
 */
function canonValue(v: any, depth = 0): string {
  if (depth > 16) return '"[deep]"';
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => canonValue(x, depth + 1)).join(',')}]`;
  const src = v as Record<string, unknown>;
  const keys = Object.keys(src).filter((k) => src[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonValue(src[k], depth + 1)}`).join(',')}}`;
}

/**
 * 规范化一份参数声明（JSON Schema）。
 *
 * 三处"同一个意思、两种写法"必须归一，否则指纹会因为无关写法抖动：
 *   · `required` 排序；空数组等于没写 → 摘掉；
 *   · `properties` 为空对象等于没写 → 摘掉；
 *   · 其余键由 canonValue 统一排序。
 */
export function canonicalParams(parameters: unknown): string {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return canonValue(parameters);
  const copy: any = { ...(parameters as any) };
  if (Array.isArray(copy.required)) {
    const req = copy.required.map(String).sort();
    if (req.length) copy.required = req;
    else delete copy.required;
  }
  if (copy.properties && typeof copy.properties === 'object' && !Array.isArray(copy.properties)
    && !Object.keys(copy.properties).length) delete copy.properties;
  return canonValue(copy);
}

/** 一枚工具的**声明指纹**：名字 + 说明原文 + 规范化后的完整参数声明 */
export function toolDeclDigest(tool: ToolSpec | undefined): string {
  const fn = (tool?.function ?? {}) as { name?: unknown; description?: unknown; parameters?: unknown };
  const body = [String(fn.name ?? ''), String(fn.description ?? ''), canonicalParams(fn.parameters)].join('\u0001');
  return crypto.createHash('sha256').update(body).digest('hex');
}

/**
 * 整张工具表的摘要（`scope` 一起算进去：换了档、换了授权范围就是另一张表）。
 *
 * **按名字排序再算**：插件加载顺序变了不该算"内容变了"，否则每步都要刷新一次。
 */
export function toolsDigest(tools: ToolSpec[], scope = ''): string {
  const parts = (tools ?? []).slice().sort(byName).map(toolDeclDigest);
  return crypto.createHash('sha256').update(`${scope}\u0001${parts.join('\u0002')}`).digest('hex').slice(0, 32);
}

/**
 * 这份参数**还满足不满足**当前声明 —— 只回答"能不能照它执行"，不做校验器。
 *
 * 只在**一个场合**用：某个工具的参数声明在本轮中途换过（见 index.ts 的 reassemble /
 * runOne）。那种时候"旧参数表 + 新声明"混在一起，必须先判一句：
 *   · 通过 → 兼容执行（改名成另一个字段这类变化，旧形状通常就过不了）；
 *   · 不通过 → 明确报"定义已更新，请重新取参数"，**绝不猜着补参数执行**。
 *
 * 判据只有三条硬性的（宁可漏报不许误报）：
 *   1. 必填项缺了；
 *   2. 给了声明里根本没有的参数名（且声明没开 additionalProperties）；
 *   3. 基本类型对不上（string / number|integer / boolean / array / object）。
 * 数值-字符串之类的宽松转换算通过：那不是"语义不同"，是同一件事的两种写法。
 */
export function argsMismatch(tool: ToolSpec | undefined, args: any): string | null {
  const params = (tool?.function?.parameters ?? {}) as any;
  if (!params || typeof params !== 'object') return null;
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return '参数不是一个对象（{…}）';
  const props = params.properties && typeof params.properties === 'object' && !Array.isArray(params.properties)
    ? params.properties as Record<string, any>
    : {};
  const req: string[] = Array.isArray(params.required) ? (params.required as any[]).map((k) => String(k)) : [];
  /*
   * 声明里**一个参数名都没写**：它不是"不许带参数"，而是这份 schema 压根没描述参数
   * （很多插件工具的 parameters 就是 `{}`）。这种情况下不判 —— 误报会把好调用挡死。
   */
  if (!Object.keys(props).length) return null;
  const missing = req
    // `required` 里点名了却没在 `properties` 里声明的，是坏声明，不算"必填缺了"：宁可漏报
    .filter((k) => k in props)
    .filter((k) => (args as any)[k] === undefined || (args as any)[k] === null);
  if (missing.length) return `缺了必填参数：${missing.join('、')}`;
  const extra = Object.keys(args).filter((k) => (args as any)[k] !== undefined && !(k in props));
  if (extra.length && params.additionalProperties !== true) return `参数名不在声明里：${extra.join('、')}`;
  for (const k of Object.keys(args)) {
    const want = props[k]?.type;
    if (typeof want !== 'string') continue;
    const v = (args as any)[k];
    if (v === undefined) continue;
    const got = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    const ok = want === 'integer'
      ? got === 'number' || got === 'string'
      : want === 'number'
        ? got === 'number' || got === 'string'
        : want === 'string'
          ? got === 'string' || got === 'number' || got === 'boolean'
          : got === want;
    if (!ok) return `参数 ${k} 要 ${want}，给的是 ${got}`;
  }
  return null;
}

/**
 * 这张表的指纹 —— 对**内容**算摘要。
 *
 * 从前这里是"说明长度 + 属性个数"，正是本次要修的那个弱指纹：改名、required 增删、
 * 类型变化、等长描述修改它都察觉不到。
 *
 * 只算 `all` 一份（不再单算 `wire`）：wire 是 all 的子集、且由 all 纯函数决定，
 * all 的摘要变了就一定会重算 plan；plan 重算一次是纯函数、几百微秒，而且算出来的
 * `wire` 逐字节相同 —— 缓存不吃亏，反倒省掉一半摘要开销。
 */
const sigOf = (all: ToolSpec[], scope: string, wire: ToolSpec[]): string =>
  `${scope}\u0001${all.length}\u0001${toolsDigest(all, 'all')}`;

/** 一个参数名列表：必填不带问号，可选带，超过上限就省略 */
export function parameterHint(parameters: ToolSpec['function']['parameters'] | undefined, mode: 'index' | 'catalog'): string {
  const params = parameters ?? {};
  const props = params?.properties && typeof params.properties === 'object' ? Object.keys(params.properties) : [];
  if (!props.length) return '';
  const req = new Set<string>(Array.isArray(params?.required) ? params.required : []);
  /*
   * 参数名要**排序**再列：插件是自由构造 JSON schema 的，properties 的键顺序
   * 未必稳定（有的插件用运行时对象拼）。这里跟着抖一下，系统提示就变一次，
   * 那一轮的第一个请求就要按全价重算 —— 排序是零成本的保险。
   */
  const ordered = props.slice().sort();
  const keys = mode === 'index' ? ordered.slice(0, INDEX_PARAM_CAP) : ordered;
  const fields = params.properties as Record<string, { enum?: unknown[] } | undefined>;
  const shown = keys.map(key => {
    const name = req.has(key) ? key : `${key}?`;
    const choices = fields[key]?.enum;
    if (mode === 'catalog' && Array.isArray(choices) && choices.length > 0 && choices.length <= 4
      && choices.every(v => (typeof v === 'string' && v.length <= 16) || typeof v === 'boolean' || typeof v === 'number')) {
      return name + ':' + choices.map(v => JSON.stringify(v)).join('|');
    }
    return name;
  });
  if (keys.length < ordered.length) shown.push('…');
  return `(${shown.join(', ')})`;
}

/**
 * 一行索引：**名字 + 参数名**。
 *
 * 只给参数名、不给说明，是算过账的：144 条说明约 5.6k token，而参数名只要
 * 它的三分之一 —— 换来的是"大部分工具看一眼索引就能直接调 tool_call"，
 * 少掉一次次 tool_find 往返（每次往返不仅多一轮延迟，还会把两千字参数表
 * 永久写进历史、此后每轮重发）。
 *
 * 分组照旧按名字第一个下划线前缀：`image_crop image_resize …` 排一行，
 * 一眼看到族。
 */
export function renderSurfaceIndex(all: ToolSpec[], resident: (name: string) => boolean): string {
  const onDemand = all
    .filter((tool) => tool.function.name !== DISPATCH_TOOL && tool.function.name !== 'run_code' && !resident(tool.function.name))
    .slice()
    .sort(byName);
  if (!onDemand.length) return '';

  if (onDemand.length >= 64 && all.some(tool => tool.function.name === 'tool_catalog' && resident('tool_catalog'))) {
    return 'tool_catalog({}) 按用途列出套件，tool_catalog({kit}) 看组内工具与参数名，tool_find 查完整参数，tool_call({name,arguments}) 执行。';
  }

  const withParams = onDemand.map((tool) => `${tool.function.name}${parameterHint(tool.function.parameters, 'index')}`).join(' ');
  const withParamText = withParams.length <= INDEX_WITH_PARAMS_MAX;

  const families = new Map<string, string[]>();
  for (const tool of onDemand) {
    const name = tool.function.name;
    const cut = name.indexOf('_');
    const family = cut > 0 ? name.slice(0, cut) : '其他';
    const list = families.get(family) ?? [];
    list.push(withParamText ? `${name}${parameterHint(tool.function.parameters, 'index')}` : name);
    families.set(family, list);
  }
  // 同一族里按名字排；族的顺序也按族名排 —— 都是为了让这段字节稳定
  const lines = [...families.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([family, items]) => `${family}：${items.join(' ')}`);

  return [
    withParamText
      ? '【其余工具 · 参数名给了，完整参数表在需要时取】'
      : '【其余工具 · 只给了名字】',
    `要用这些工具一律经 ${DISPATCH_TOOL}({"name":"工具名","arguments":{…}}) 调用 —— 参数按上面列的名字填。`
      + '参数名不够用（要类型 / 取值范围 / 枚举）就先 `tool_find({"name":"…"})` 取完整参数表，再经它调。',
    '**别凭名字猜用途**：哪一个对应哪一类活，看本轮【工具用途】 —— 它按这块面板实际拿得到的工具逐条写了触发条件。',
    ...lines,
  ].join('\n');
}

/** 这张表这一轮怎么发 —— 纯函数，同样的输入永远同一个输出 */
export function planSurface(input: SurfaceInput): SurfacePlan {
  const all = (input.all ?? []).slice().sort(byName);
  const scope = String(input.scope ?? '');
  const resident = all.filter((tool) => input.isResident(tool.function.name));
  const hasFind = all.some((tool) => tool.function.name === 'tool_find');
  const canDefer = all.length > SURFACE_ALL_MAX && hasFind;

  if (!canDefer) {
    // 工具本来就少：整表全发。不绕 tool_find、不绕 dispatcher ——
    // 十来把工具时那两步的代价比多出的几百 token 贵。
    return { sig: sigOf(all, scope, all), wire: all, index: '', viaDispatcher: false };
  }

  const dispatch = getDispatchToolSpec();
  const wire = [...resident, dispatch];
  return {
    sig: sigOf(all, scope, [...wire.slice(0, -1)]),
    wire,
    index: renderSurfaceIndex(all, input.isResident),
    viaDispatcher: true,
  };
}

/**
 * dispatcher 的参数归一化。
 *
 * 模型给的 `arguments` 偶尔是**字符串**（把它当成了 JSON 文本），也偶尔把参数
 * 平铺在外层。这里只做"能救就救"，救不回来把原因说明白 —— 报错也要能教会它
 * 下一次怎么填，而不是一句 invalid。
 */
export function normalizeDispatchArgs(args: any): { name: string; args: any; error?: string } {
  const name = String(args?.name ?? args?.tool ?? args?.toolName ?? '').trim();
  if (!name) return { name: '', args: {}, error: 'tool_call 少了 name：要调哪一个工具？' };
  let inner: any = args?.arguments ?? args?.args ?? args?.params ?? args?.parameters;
  if (inner === undefined) {
    // 平铺写法：{name:"x", workflow:"y", prompt:"z"}
    const { name: _n, tool: _t, toolName: _tn, arguments: _a, args: _b, params: _p, parameters: _pa, ...rest } = args ?? {};
    inner = Object.keys(rest).length ? rest : {};
  }
  if (typeof inner === 'string') {
    try {
      inner = JSON.parse(inner);
    } catch {
      return { name, args: {}, error: `arguments 要是对象，不能是这段字符串（JSON 解析失败）：${String(inner).slice(0, 160)}` };
    }
  }
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) {
    return { name, args: {}, error: 'arguments 要是一个对象（{...}），不是数组或空值。' };
  }
  return { name, args: inner };
}
