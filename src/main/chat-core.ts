import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { ChatMessage, ModelConfig, Panel, PanelMode } from '../shared/types';
import { BUILTIN_KINDS, MODE_NAME, MODE_TIER } from '../shared/types';
import { skillDigest } from './skills';
import { getLang } from './lang';
import { host } from './host';
import { seePart } from './chat-attachments';
import { userDataDir } from './paths';
import { safePath } from './fsapi';
import { localeTag, t } from '../shared/i18n';
import { isHumanMessage, normalizeAnswerText } from '../shared/chat-history';
// 通用调度的名字与参数口径（实现在 tool-surface.ts，纯函数、不反向依赖本文件）
import { DISPATCH_TOOL, normalizeDispatchArgs } from './tool-surface';
import {
  isAnthropicApi,
  anthropicEndpoint,
  anthropicHeaders,
  toAnthropicMessages,
  toAnthropicBody,
  newAnthropicStream,
  feedAnthropicEvent,
  anthropicUsageOf,
  anthropicFinishReason,
  fromAnthropicMessage,
} from './anthropic';

/**
 * 对话内核 —— 每个浮窗的"大脑"。
 *
 * 浮窗要和用户聊两件事：
 *   1. 普通问答；
 *   2. "把这个浮窗改成……" —— 这时模型要输出一份编辑提案，
 *      提案被落写到存储，于是这个浮窗的外观与功能被真的改写并保存下来。
 *
 * 提案用带标记的 JSON 表达，比工具调用更宽容：任何兼容 OpenAI 协议的
 * 模型都能产出，不要求服务端支持 function calling。
 */

export const EDIT_OPEN = '<<<FLOAT_EDIT>>>';
export const EDIT_CLOSE = '<<<END_FLOAT_EDIT>>>';
/**
 * 「用哪种语言回答」—— 跟着界面语言走，不写死在提示里。
 *
 * 放**系统提示第一行**：它是每轮都发的硬指令，越靠前越不容易被后面的大段规矩淹掉。
 * 代价是切一次语言系统提示就变一个字、缓存前缀从这儿断开重算一遍 —— 切语言是极低频动作，可以接受。
 *
 * 英文下多说一句「下面的规矩是中文写的」：提示词目前仍是中文（正在翻），不点破的话，
 * 模型看到满屏中文、末尾又混着「说简体中文」这类残留，很容易跟着中文走。
 */
function langDirective(): string {
  if (getLang() !== 'en') return t('用简体中文回答（界面与助手同一语言）。代码、路径、工具名、字段名与命令输出保持原样，不要翻译用户内容。');
  return (
    'Reply in English. The panel UI is currently English and the user reads English. ' +
    'Write every user-visible sentence — answers, questions back to the user, progress notes, error explanations — in English, ' +
    'even though the instructions below are written in Chinese. ' +
    'Keep code, paths, tool names, JSON field names and command output exactly as they are. Do not translate content the user wrote.'
  );
}

/**
 * 四种工作模式各一段规矩 —— **切模式只增提示词，不动工具表**（模式之间工具目录保持一致）。
 *
 * 谁来拼：**doSend**（index.ts）把它拼在**本轮用户消息的头部**，跟【运行时快照】同一段。
 * 为什么不放系统提示里：它是会变的东西 —— 放在系统提示，每切一次模式，
 * 从那一句往后的**整段历史**都要重算（缓存按前缀命中，前缀一断后面全废）；
 * 拼在本轮尾部就只重算那一小段。
 * 工具表一个字不动：按模式增删工具会让前缀全废，也兑现不了「用户要求时可以查」这类承诺。
 *
 * auto（自主）原本一个字都不加（就是编辑器原本的行为）；这一版起它也带着自己那段边界 ——
 * 因为"自主"不等于"没边界"，它恰恰是三条红线最常被踩的那一档。整套仍然只拼在本轮尾部，
 * 切档、降档都只重算这一小段，不碰系统提示前缀。
 */
export function modeSection(mode?: PanelMode): string {
  const at = mode ?? 'auto';
  const tier = MODE_TIER[at] ?? 2;
  const name = MODE_NAME[at] ?? '自主';

  /**
   * 提权渠道：**四档共用同一段**。写在这里而不是每档各抄一遍 ——
   * 抄四份就会漂，而"怎么提权"是每一档都最需要知道的那一句。
   */
  const escalate = [
    t('【换档渠道：request_mode】'),
    t('· 这一档办不了眼前这件事时，**不要硬来、也别绕**：调 `request_mode({ mode })` 申请。'),
    t('· 只能**上一格**（问答 0 → 执行 1 → 自主 2 → 创造 3），不许跳级；往下降不用申请，自己降，正文里说一句。'),
    t('· 它会**卡着等你**：卡片摆到界面上，这一轮就停在这次调用里。用户点了当场生效、结果直接回到你手上，接着干。**卡片计时 120 秒**：没人点也算接受（省得你白等一整轮），所以别自己替用户猜"他肯定不同意"。真被拒了就按原档做到位，**同一件事最多申两次**。'),
    t('· 硬边界由代码拦：越档的调用当场失败，并告诉你该申哪一档。'),
  ].join('\n');

  const head = at === 'auto' ? [] : [t(`【工作模式：${name}（第 ${tier} 档）】`)];

  let rules: string[] = [];
  if (at === 'create')
    rules = [
      t('· **主战场是 ensoul 自己**：这份软件的源码树就是这一轮的工作面，不只是当前工作区。问"这功能该在哪改"时直接去源码树里找，别拿工作区当它的替身。'),
      t('· 动手顺序：想清楚改哪几处 → 读现状 → 改 → build_project → 该重启就 restart_project。如实报结果，没验证过的不许说"已经生效"。'),
      t('· 路径写法：源码树里的文件用**绝对路径**（创造模式下放行）；工作区里的项目文件照旧用相对路径。'),
      t('· 改之前先读：edit / write_file 之前一定先 read_file 看现状。这份仓库的行尾不统一，多行锚点对不上就先核行尾，别硬试。'),
      t('· 核心保持精简：插件能做的事放 plugins/，持久状态走 api.dataPath；往核心加东西之前先问一遍"插件真做不到吗"。'),
      t('· 一定要验证：改界面（src/renderer、src/shared、插件的 panel.tsx）→ 构建 + 刷新；改主进程（src/main、preload、shared）→ 必须重启才算生效，重启要用户点头。'),
      t('· 别谎报：构建没过就说没过、把错误原样贴出来；没跑通的不说"能用了"。'),
      t('· ==两条永久禁区，这一档也不破==：**凭据类文件永不自动改**（providers.json / credentials.json / 各类密钥与 token，含 mcp.json 里的凭据）—— 要动就先问；**破坏性 git**（push / reset --hard / force）只在用户明点时才做。'),
    ];
  else if (at === 'chat')
    rules = [
      t('· 只对话：**默认不读文件、不调工具**，凭已有知识和上下文回答。'),
        t('· ==这一档不能写、不能跑、不能构建、不能重启==；用户明确要求时可查看工作区文件或公开网页。'),
      t('· 查完照旧只是回答，不动手改任何东西 —— 也不生成编辑提案。'),
      t('· 不铺工程步骤、不提方案、不写代码 —— 用户要的是话，不是活。想动手就停手，申请升到「执行」。'),
    ];
  else if (at === 'exec')
    rules = [
      t('· 按给定要求照做，==不过多思考==、不铺背景、不提方案、不问要不要我做某事。'),
      t('· ==范围锁死==：只有用户这一句里点到的东西才算范围。不许"顺手"重构、不许自己扩 todo、不许开新战线。'),
      t('· 只报结果与卡点：做完给一句结论加上改了哪些文件；卡住了就说卡在哪，不要发散。'),
      t('· 要求含糊时挑最直接的那个理解做掉，不要展开成方案讨论。'),
      t('· ==这一档不做三件事==（要做就申请提权，别硬来）：碰工作区之外的路径、改 ensoul 自己的源码、启停进程。'),
      t('· 命令只跑与任务直接相关的，**不装新依赖**（装依赖 = 改环境，那是自主档的活）。'),
    ];
  else
    rules = [
      t('· ==工作面就在工作区里==：能规划、能并行、能装依赖、能 start_project / stop_project / build_project。'),
      t('· ==三条红线，越了会当场失败==：不许改 ensoul 自己的源码（看到问题只报告、不动手）；不许碰工作区之外的任何路径；不许自己重启进程。'),
      t('· 删除类操作（rm -rf、git reset --hard、git push --force、批量改写）只在用户明说过时才做 —— 别把"整理一下"当成授权。'),
      t('· 要上源码树、要重启、要越出工作区 → 申请 `request_mode`（创造档 / 或让用户自己开完全权限），别绕。'),
      t('· 收尾时如实说清：做了什么、动了哪些文件、验证到哪一步、还有什么没做。'),
    ];

  // 第几档 + 这一档叫什么，写进标题：模型每轮都看得见自己手上是哪种权限
  const title = head.length ? head : [t('【工作模式：自主（第 2 档）—— 默认档，下面这几条就是它的边界】')];
  return [...title, ...rules, '', escalate].join('\n');
}

/** 读文本并剥掉 BOM：记事本或 PowerShell 存过的 JSON 常带 BOM，直接解析会失败 */
export function readTextFile(file: string): string {
  const raw = fs.readFileSync(file);
  return raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3).toString('utf8') : raw.toString('utf8');
}

/** 把"这个面板是什么、现在在哪"完整交代给模型 */
/**
 * 插件自带面板的声明（`plugins/<名>/index.js` 的 `panel` 字段），核心只要这三样。
 * 不从 plugins.ts 引类型 —— 提示模块不该为了一个形状反向依赖插件系统。
 */
export interface PanelKindDecl {
  kind: string;
  label?: string;
  hint?: string;
}

/**
 * 把"这个面板是什么、现在在哪"完整交代给模型。
 *
 * 这里只留**指令**（六条规矩、体系、提案格式、技能目录）。关于面板的**事实**
 * （标题、种类、位置、外观、规格）全部搬去了 buildPanelSnapshot —— 上面那句
 * 「把这个面板是什么、现在在哪完整交代给模型」现在只对了一半，事实的那一半归快照。
 *
 * `pluginPanels` 由调用点现取（index.ts 的 doSend），面板类型清单**不在这儿手写**。
 * 手写过一次：插件新加的面板类型漏在外面，还不报错，模型为了知道有哪些面板
 * 只能去翻源码 —— 正好是这一版要消灭的成本。
 */
/**
 * **稳定头**的系统提示 —— 只有"这个面板是谁、怎么干活"这些不变的东西。
 *
 * 三条纪律（改动前先说清，不然很容易好心改坏）：
 *   1. 它位于整段请求的**第 0 个字节**，是 KV 缓存前缀的起点：它变一个字，从那儿往后的
 *      全部缓存当场作废。所以**任何会变的东西都不许进来**。
 *   2. 会变的三样——插件自带的面板类型清单、工具 SDK 声明、技能清单——全部搬去了
 *      `buildTurnReferences`，由调用点拼在**本轮消息尾部**：它们变只让这一小段重算。
 *      从前它们在这儿：用户让 ensoul 改一次自己的插件，下一回合整个前缀就全废了
 *      （实测：改插件的下一回合命中率 8.5%，改技能的下一回合 0%）。
 *   3. 语言指令仍放第一位（越靠前越不容易被后面的大段规矩淹掉）。
 */
export function buildSystemPrompt(panel: Panel, toolIndex = ''): string {
  // 员工工作面（dispatch 开的）走 agent 底座 —— 见下面的 buildAgentSystemPrompt。
  if (panel.noWorkspacePrompt) return buildAgentSystemPrompt(panel, toolIndex);
  const own = panel.spec.systemPrompt;
  const tools = t('直接声明的工具直接调；其余先按路由选工具，用 tool_find 查参数、tool_call({name,arguments}) 调用。PTC 按本轮 SDK 调用。技能按需用 use_skill。');
  if (panel.noDelegate && panel.derivedFrom) {
    return [langDirective(), t('你是接受单项委派的子代理。依据工具回执交付结果，缺少证据时说明。若指定单值或 JSON，工具返回后只回该值或 JSON，省略代码围栏和解释。遵守本轮工作区规则，改动后按范围验证。'),
      tools, toolIndex, own].filter(Boolean).join('\n\n');
  }
  return [
    langDirective(),
    t('你运行在 Ensoul 工作台，当前面板状态见运行时快照。提问直接回答，闲聊一两句。执行任务先遵循本轮路由表；未覆盖时查找专用工具。以实际回执为准。按用户指定格式交付。只要一个值时直接回原值，省略 Markdown 标记、代码围栏和解释。'),
    tools,
    t('优先局部修改和插件，持久状态用 api.dataPath。主进程、preload 或 shared 构建后申请重启；界面构建后刷新，插件后端下轮生效。改布局先 describe_layout。'),
    t('用户明确要求改面板时，末尾附下列标记包住的 JSON 提案。当前面板改名直接给含 title 的提案即可，无需查询布局、调用工具或提供面板 ID：'),
    EDIT_OPEN,
    t('{"kind":"可选：面板类型","title":"可选：新标题","keywords":["2到3个主题关键词"],"look":{"accent":"#5b8cff","density":"compact|normal|roomy","showChat":true},"spec":{"body":"messages|code|table|form|web","text":"内容","systemPrompt":"..."},"rationale":"改动理由"}'),
    EDIT_CLOSE,
    t('现有面板类型（内置）：') + BUILTIN_KINDS.join('、'),
    // 工具索引（只有「按需取表」模式才有内容）—— 跟系统提示一起做前缀，
    // 它只在插件增删/授权变化时才变，不会每轮抖
    ...(toolIndex ? ['', toolIndex] : []),
    ...(own ? ['', t('【本面板专属要求】'), own] : []),
  ].join('\n');
}

/**
 * **每轮现拼的参考件** —— 进本轮消息尾部，不进系统提示。
 *
 * 这里面三样都会变，而且全都由"用户自己的动作"触发：
 *   · 插件自带的面板类型清单 —— 装/停/改一个插件就变；
 *   · 工具 SDK 声明（PTC 模式下模型的全部工具签名）—— 插件的工具增删就变；
 *   · 技能清单 —— 新建/改一个技能就变。
 *
 * 它们待在请求最前面时，每变一次就把后面整段缓存（长任务里几十万字）打成全价；
 * 待在尾部时，只让这一小段重算。**内容一个字没少**，只是换了个位置。
 */
export function buildTurnReferences(
  panel: Panel,
  disabledSkills: string[] = [],
  pluginPanels: PanelKindDecl[] = [],
  extraSection?: string,
  /**
   * 「什么活该动谁」那张路由表（见 tool-router.ts）。
   *
   * 它由**这块面板此刻的工具表**现生成，所以只能待在这一段里 —— 进系统提示的话，
   * 每装一个插件就把整段缓存前缀作废一次。放在技能清单**前面**：先认清这是哪一类活，
   * 再决定要不要取技能正文。
   */
  routeTable?: string,
  canUseSkills = true,
): string {
  const dig = canUseSkills ? skillDigest(disabledSkills, true) : '';
  const parts: string[] = [];
  if (panel.noWorkspacePrompt || (panel.noDelegate && panel.derivedFrom)) {
    if (extraSection) parts.push(extraSection);
    if (routeTable) parts.push('', routeTable);
    if (dig) {
      parts.push(t('【技能】'), dig);
    }
    return parts.join('\n');
  }
  if (pluginPanels.length) {
    parts.push(
      t('现有面板类型（插件自带）：') + `${pluginPanels
        .map((p) => (p.label && p.label !== p.kind ? `${p.kind}（${p.label}）` : p.kind))
        .join('、')}`,
    );
  }
  if (routeTable) parts.push('', routeTable);
  if (dig) {
    parts.push('', t('【技能清单】（按需使用 use_skill 拉取正文）：'), dig);
  }
  if (extraSection) parts.push('', extraSection);
  return parts.join('\n');
}

/** 同工具配置的岗位共享前缀，员工自己的规则放在工具索引之后。 */
function buildAgentSystemPrompt(panel: Panel, toolIndex = ''): string {
  const own = String(panel.spec.systemPrompt || '').trim();
  return [langDirective(), toolIndex, own || t('你是当前岗位的员工，按委派完成任务并交付结果。')].filter(Boolean).join('\n\n');
}

/**
 * 把面板事实拆成"**跨会话共享的那部分**"和"**只有这个会话独有**的那一行"。
 *
 * 为什么要拆：这份事实会被 syncContext 追加进历史，位置在**用户消息之前**。
 * 而 `ID: panel-xxxx` 每开一个新会话都不一样 —— 它一变，从它往后的全部内容
 * （面板标题/规格、插件动态、以及本轮用户消息）在服务商那边全都算未命中。
 * 将标识符留在本轮消息中可避免新会话在这里提前打断共享前缀。
 *
 * 所以 ID 拆出去拼在**本轮消息**里（那里本来就有每轮都会变的时间），
 * 共享的那段就能被上一次会话的缓存接住。
 */
export function splitPanelSnapshot(facts: string): { shared: string; unique: string } {
  const lines = String(facts ?? '').split('\n');
  const unique = lines.filter((l) => l.startsWith('ID: '));
  const shared = lines.filter((l) => !l.startsWith('ID: ')).join('\n');
  return { shared, unique: unique.join('\n') };
}

/**
 * 面板此刻的样子 —— **运行时事实，不是提示词**。
 *
 * 为什么不跟 buildSystemPrompt 放一起：那份是系统提示，位于整段请求的最前面，
 * 是缓存前缀的起点；它变一个字，从那儿往后的全部缓存当场作废。而这个函数的
 * 产物每轮都可能变（换个标题、拖一下位置、改一次规格），所以它只能待在消息的
 * 末尾 —— 由调用点拼在本轮用户消息前面（index.ts 的 doSend）。
 *
 * 快照只报事实，不讲规矩；规矩留在系统提示里。两处混着放，改一头忘一头。
 */
/**
 * 快照里正文（spec.text）的上限。
 *
 * `spec.text` 是面板的**正文内容** —— editor 面板里就是整个文件。而这份快照
 * **每一轮都拼在本轮用户消息前面**发出去，所以一个开着两万字文档的面板，
 * 就等于每轮两万字固定开销（真量过：20K 的 text 让快照从 146 字涨到 20121 字）。
 * 超过这个数就只印开头一段，并写清楚怎么读全。
 */
const SNAPSHOT_TEXT_MAX = 1200;

/**
 * 空值不进快照：空字符串 / 空数组 / 空对象都占着整整一行，却什么也没说。
 *
 * 这份快照**每一轮都发**，而它待在消息末尾、不碰缓存前缀 —— 所以把它缩短
 * 是净赚（没有"改了缓存前缀导致全额重算"的代价）。20K 的 text 那种要砍，
 * 这几个恒为零的字段同样该砍：不是怕爆，是白烧。
 */
function isEmptySpecValue(v: any): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

export function buildPanelSnapshot(panel: Panel, place: string): string {
  const raw: any = (panel as any).spec ?? {};
  const text = String(raw.text ?? '');
  const cut = text.length > SNAPSHOT_TEXT_MAX;
  const spec: any = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isEmptySpecValue(v)) spec[k] = v;
  }
  if (cut) {
    const tail = panel.file
      ? ' ' + t('要看全用 read_file 读') + ' ' + panel.file + t('（面板里没保存的改动不在文件里）')
      : ' ' + t('要看全得让用户贴出来，或打开对应文件');
    spec.text = text.slice(0, SNAPSHOT_TEXT_MAX) + '…' + t('（只印了开头，全文共 {n} 字。）', { n: text.length }) + tail;
  }
  // systemPrompt 已经单独抄在系统提示的【本面板的额外要求】里，这儿再发一遍纯属重复。
  if (raw.systemPrompt) spec.systemPrompt = t('（{n} 字，已列在系统提示里，不在这儿重复）', { n: String(raw.systemPrompt).length });

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  /*
   * 星期几交给 Intl，不手工拼「星期 + 日名」—— 英文下会拼出「星期Tue」这种东西。
   * 中文下它照样给「星期二」，跟从前一字不差；英文下给 Tuesday。
   */
  const dd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const timeStr = `${dd} ${now.toLocaleDateString(localeTag(), { weekday: 'long' })}`;

  return [
    t('【运行时环境】系统时间：') + timeStr,
    t('【当前面板】此刻的真实状态（每轮重新生成）'),
    `ID: ${panel.id}`,
    t('标题：') + panel.title,
    t('种类：') + panel.kind,
    ...(panel.component ? [t('组件：') + panel.component] : []),
    ...(panel.file ? [t('绑定文件：') + panel.file] : []),
    t('位置：') + place + t('（由停靠树决定）'),
    /**
     * 外观里 `avatarKey` **不给模型看**：它跟"配色、密度"不是一类东西 ——
     * 那是留给用户改的（甚至干脆是插件自报的），模型看见了只会学着往
     * 提案的 look 里塞一个，把一个本该稳定的字段搞成每轮都可能变的。
     */
    ...(() => {
      if (!panel.look) return [];
      const { avatarKey: _hidden, ...visible } = panel.look as unknown as Record<string, unknown>;
      return Object.keys(visible).length ? [t('外观：') + JSON.stringify(visible)] : [];
    })(),
    t('规格：'),
    '```json',
    JSON.stringify(spec, null, 2),
    '```',
  ].join('\n');
}

/**
 * 从模型回复里剥离编辑提案。
 *
 * 标记按"两个以上的 < / >"来认，不搞逐字符精确匹配 —— 真出过事：模型把结束标记
 * 少打了一个 `>`，`indexOf(EDIT_CLOSE)` 找不到，于是整份提案作废、面板根本没被改，
 * 标记原文还原样挂在消息里给用户看。一个字符不该决定整份提案的生死。
 */
const OPEN_RE = /<{2,}\s*FLOAT_EDIT\s*>{2,}/;
const CLOSE_RE = /<{2,}\s*END_FLOAT_EDIT\s*>{2,}/;

export function extractEditProposal(text: string): { clean: string; proposal: any | null } {
  const mo = OPEN_RE.exec(text);
  if (!mo) return { clean: text, proposal: null };

  const rest = text.slice(mo.index + mo[0].length);
  const mc = CLOSE_RE.exec(rest);
  // 没找到结束标记 = 回复大概率被截断在提案中间，那截 JSON 反正解析不出来，
  // 一样剥掉 —— 不能让半截标记继续挂在消息里。
  const raw = (mc ? rest.slice(0, mc.index) : rest).trim();
  const tail = mc ? rest.slice(mc.index + mc[0].length) : '';
  const clean = (text.slice(0, mo.index) + tail).trim();
  const jsonText = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return { clean, proposal: JSON.parse(jsonText) };
  } catch {
    return { clean, proposal: null };
  }
}

export interface StreamHandlers {
  onDelta(text: string): void;
  onReasoning?(delta: string): void;
  onDone(full: string): void;
  onError(err: string): void;
}

// ---------------------------------------------------------------- agent 循环

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
  /**
   * 这个工具只读、无副作用，同一批里可以并发跑。
   *
   * 标不标由装配工具表的那一侧（agent.ts）决定，这里只是执行侧认它 ——
   * 没标的一律串行，插件工具也一律没标。见 runAgent 的工具执行段。
   */
  parallelSafe?: boolean;
}

export interface ApiMessage {
  role: string;
  /**
   * 字符串是常态。**带图的那条是 content parts 数组**（文本 + image_url），
   * 只有"看一眼工具刚出的图"那一条会这样 —— 见 takeSeePaths 那段注释。
   */
  content?: string | null | any[];
  tool_calls?: any[];
  tool_call_id?: string;
}

/**
 * 用户半路插进来的一句话。
 *
 * 它和「排队」是两条不同的边界，**别混成一条**：
 *   · 排队（next-turn）：等这一整轮跑完，再当成新的一轮发出去；
 *   · 插话（next-step）：在**步骤边界**领走，直接喂进正在跑的这一轮 ——
 *     模型在下一步处理消息，无需等待整轮结束。
 */
export interface SteerItem {
  id: string;
  text: string;
  /** 已经落过盘的图（磁盘路径）—— 用户的截图跟着插话一起进去 */
  images?: string[];
  /**
   * 插件注入的**状态变更**，不是用户说的话。
   *
   * 跟用户插话的区别只有一个，但很要紧：用户那句话**丢了是事故**（他明明说了），
   * 系统状态变更**丢了也是事故、重投反而无害** —— 两边的幂等方向是反的。
   * 所以收尾那句「没送进去就作废」对它不成立（见 index.ts 收尾那处）。
   */
  system?: boolean;
  /**
   * 这一条是给**哪一轮**的（runId = 那一轮的助手消息 id）。
   *
   * 为什么非要记：插话只带面板 id 的话，主进程只能答"这块面板有没有任务在跑"。
   * 用户点下去的那一刻是 A 在跑，等请求处理到时同一块面板可能已经换成 B 了 ——
   * 那句"有在跑"照样成立，于是这句话被塞进 B。带上目标轮次，主进程才能答
   * "**你在等的那一轮**还在不在"。
   */
  run?: string;
}

/**
 * 一次工具调用里"**实发的那一份**" —— 存档照着它写，回放就照它拼。
 * 三个字段都是原样发出去的东西，一个字节都不许再加工。
 */
export interface SentToolCall {
  /** 模型给的 tool_call_id（回放时 assistant 和 tool 两条要对得上） */
  id: string;
  /** 实发出去的参数串（见 canonicalToolArgs） */
  args: string;
  /** 实发出去的结果串（见 shapeToolResult） */
  text: string;
}

export interface AgentEvents {
  onText(delta: string): void;
  /** 一次模型回复开始；内部重试仍属于同一条回复。 */
  onResponseStart?(): void;
  /** 这次模型回复完成；没有工具不代表整轮结束，用户插话还可能继续。 */
  onResponseEnd?(info: { content: string; hasTools: boolean }): void;
  /**
   * 到了步骤边界，把用户插进来的话取走。两个领取点，缺一不可：
   *   1. 每一轮模型调用**之前**；
   *   2. 模型响应完成且没有请求工具时，在结束整轮之前。
   */
  takeSteering?(): SteerItem[];
  /** 一条插话已经喂进这一轮了：落进对话，让用户看见它真被接住了。`body` 是**实发的那段**（含提示语），历史要按它回放 */
  onSteering?(item: SteerItem, body: string): void;
  /**
   * 思维链。DeepSeek 这类模型在吐正文之前会先吐 `reasoning_content`。
   *
   * 不接的话，它思考的那十几秒里界面上一片空白，然后正文哗一下全出来 ——
   * 用户完全不知道它在干什么，只觉得"卡住了、不说话"。这就是接它的全部理由。
   */
  onReasoning?(delta: string): void;
  /**
   * 断了，正在重连。
   *
   * 重连退避最长等待 10 秒。向界面报告重试状态，解释这段时间没有流式增量。
   * 同时它**作废掉上一次的草稿**（失败分片绝不进入派生消息），
   * 所以上层要按 discardText / discardThink 把已经显示的那段撤回去。
   */
  onRetry?(info: RetryInfo): void;
  /**
   * 一次工具调用收工了。
   *
   * `result` 是给界面看的那份（可能更长，比如附带说明）；`sent` 是**真正发给模型
   * 的那一份**，存档必须用它 —— 见下面 shapeToolResult / canonicalToolArgs 的理由。
   */
  onTool(name: string, args: any, result: string, sent?: SentToolCall): void;
  /** 每次调用完成后交出当前 runAgent 累计值，以及本次调用单独报告的用量。 */
  onUsage?(usage: AgentUsage, call: AgentUsage | null): void;
  /**
   * **马上就要 POST 的那份请求体**（已解析成对象）。
   *
   * 给前缀守卫用（见 src/main/prefix-guard.ts）：它把 system / tools / messages
   * 三段各拍一份指纹，和上一次请求比，说清"从哪一段断的、断点之后有多长"。
   * 位置选在这里而不是装配层：从装配完到真正发出去之间还有几道闸（投影、摘图、
   * tool 配对修复），只有这里量到的才是**最终那份字节**。
   *
   * 约定：只在 `tools` / `messages` / `system` 上读，不许修改这个对象。
   */
  onRequest?(body: any): void;
  /**
   * **每一步发请求之前**再问一次：这份上下文还塞不塞得下，要不要先压一道。
   *
   * 为什么非得有它：轮首（index.ts 的 compactHistory）只判**开讲那一刻**有多大。
   * 一个几百步的长活（读几十个文件、跑一堆命令）在轮内自己就涨起来了 —— 实测见过
   * 一次请求从 742K 爬到 928K、越过门槛 160 多次，而轮首那一次判的时候还在门槛之下，
   * 于是整轮一次都没压。只在轮首判，等于"起步时宽裕就永远不管了"。
   *
   * 返回值：**新的历史前缀**（这一轮开跑之前那一截），本轮自己已经跑出来的消息
   * （工具往返、插话、tool_calls）由 runAgent 原样接在后面 —— 那是模型这一步的工作记忆，
   * 压掉它这一轮就断片了。返回空/undefined = 不用换。
   *
   * 传进来的 `prefixLen` 是**当前**前缀有多长（首轮 = 开跑时那份历史去掉最后一条本轮用户消息）。
   */
  onStepGuard?(ctx: { round: number; prefixLen: number }): Promise<ApiMessage[] | null | void> | ApiMessage[] | null | void;
}

export interface AgentUsage {
  prompt: number;
  completion: number;
  total: number;
  /** 输入里命中上下文缓存的那部分 —— 计费按命中价算，所以要单独收着 */
  cacheHit: number;
}

export interface AgentResult {
  text: string;
  usage: AgentUsage;
  /** 这一轮里 agent 写过的文件 */
  files: string[];
  /** 为什么收工：done = 模型自己说完了；limit = 撞到动作上限 */
  ended: 'done' | 'limit';
}

/**
 * 一轮对话里最多让模型动手这么多次。**0 = 不设上限（默认）。**
 *
 * 设置较低的上限会中断正常的长任务。默认值 0 由模型的工具调用情况或
 * AbortSignal 决定何时结束。调试循环时可以临时使用正数上限，达到后会明确报告。
 */
const MAX_ROUNDS = 0;

/**
 * 每次 runAgent 的步数预算。限制反复读取或来回修改导致的循环，
 * 同时为正常的长任务保留足够的执行空间。
 *
 * ENSOUL_TURN_STEPS 可以覆盖默认值，设为 0 时禁用此预算。
 * Token 统计仅用于汇报，因为工具回执和历史长度随任务而变化。
 */
const envBudget = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw == null || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const TURN_STEP_BUDGET = envBudget('ENSOUL_TURN_STEPS', 400);
/**
 * 步数用到这个比例就先提醒模型收尾。
 *
 * 为什么不是撞到 100% 才说：到 100% 只能硬停，模型手上那一步会停在半截；
 * 留 20% 的余量，它能把已经做的事收成一个能交付的答复，而不是留下一堆残活。
 */
const TURN_WARN_AT = 0.8;

/** 把 token 数说成人一眼能看懂的量级（**只用于汇报，不参与任何拦截**） */
const fmtTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}K`);

/**
 * 同一批只读工具最多同时跑几个。
 *
 * 文件读取与搜索共享磁盘，提高并发上限会增加磁盘争用。
 */
const PARALLEL_CALLS = 8;

/**
 * 从接口回的 usage 里抠出用量。
 *
 * 缓存命中数各家写法不一样：OpenAI 协议放在 `prompt_tokens_details.cached_tokens`，
 * DeepSeek 另外给了 `prompt_cache_hit_tokens`（还配一个 `prompt_cache_miss_tokens`）。
 * 两个都认，认不到就当 0（也就是全价），不猜。
 */
function readUsage(u: any): AgentUsage {
  const prompt = u.prompt_tokens ?? 0;
  const cached =
    u.prompt_tokens_details?.cached_tokens ??
    u.prompt_cache_hit_tokens ??
    (u.prompt_cache_miss_tokens != null ? Math.max(0, prompt - u.prompt_cache_miss_tokens) : 0) ??
    0;
  return {
    prompt,
    completion: u.completion_tokens ?? 0,
    total: u.total_tokens ?? 0,
    cacheHit: Math.max(0, Math.min(cached, prompt)),
  };
}

/**
 * 工具结果的**中间修剪** —— 默认值：
 * 超过 8192 字符就换成「前 4096 + 标记 + 后 1024」。
 *
 * 为什么头和尾都留：报错、结论、最终输出几乎都在尾部，只砍尾巴最亏；
 * 开头则带着命令本身和上下文。中间那一大坨对下一步通常没用。
 *
 * 纯语法、确定性、**不花一分钱** —— 所以它永远排在摘要前面：
 * 能不花钱解决的事，不要花钱。
 */
const PRUNE_AT = 8_192;
const PRUNE_HEAD = 4_096;
const PRUNE_TAIL = 1_024;
const PRUNE_MARK = '\n\n[... 工具结果的中间部分已修剪 ...]\n\n';

/**
 * 这几种工具的输出"整份给"：技能正文是**指令**（掐中间等于给半套流程），
 * 目录和布局是结构化清单。它们和 agent.ts 的 NO_SPILL 是同一份清单的两处落点 ——
 * 那边管落地，这边管修剪，改一个记得改另一个。
 *
 * 代价说清楚：一份 14KB 的技能取进上下文就是每轮约 5k token，砍掉一半当然更省，
 * 但那是**把说明弄坏换来的省** —— 模型照着半套流程做事，返工比省下的贵。
 */
const KEEP_WHOLE = new Set(['use_skill', 'list_dir', 'describe_layout']);

export function pruneToolText(text: string): string {
  const s = String(text ?? '');
  if (s.length <= PRUNE_AT) return s;
  return s.slice(0, PRUNE_HEAD) + PRUNE_MARK + s.slice(-PRUNE_TAIL);
}

/**
 * 工具结果交给模型的那一份 —— **实发与存档共用同一份**。
 *
 * 为什么必须共用：这条 tool 消息下一回合会被原样回放，它和当时实发的差一个字节，
 * 服务商的前缀缓存就从这里断开，之后整段按全价重算。从前实发过 pruneToolText
 * （8192 口径），存档走 agent.ts 的 archiveToolResult（1200 口径）—— 同一份结果
 * 在两处被截成不同的字，于是**每个回合都要替上一回合的全部工具输出再付一次全价**。
 *
 * 现在只有一个口径：这一份既进当前请求，也进历史。KEEP_WHOLE 那几种（技能正文、
 * 目录、布局）整份给，理由见上面。
 */
export function shapeToolResult(name: string, text: string): string {
  return KEEP_WHOLE.has(name) ? String(text ?? '') : pruneToolText(text);
}

/**
 * 参数里的长字符串**不再压成对象指针**，而是压成一段一眼能认、也仍然能被还原的
 * 字符串标记：`⟦ref:<路径>:<字数>⟧`。
 *
 * 模型可能直接复制历史中的引用。旧的对象形式进入字符串参数会变成
 * `[object Object]`。字符串标记能由 args-ref.ts 识别并还原，失败时仍为可读文本。
 *
 * 阈值也放宽了：整个参数 8,000 字、单个字段 4,000 字以内原样保留。普通出图调用
 * （一千多字的提示词 + 两百字负向词）根本不该进这条分支，指针只留给真正的大块正文。
 */
const ARGS_MAX = 8_000;
/** 单段字符串超过这个长度才压缩；低于它的原样进历史 */
const ARG_TEXT_MAX = 4_000;
/** 参数原文的落脚目录（相对面板私有空间；read_file 能直接读到） */
const ARG_REF_DIR = 'arg-refs';

/**
 * 把一段放不进历史的参数原文写进面板私有空间，返回**相对工作区**的路径。
 *
 * 用内容哈希做文件名：同一份正文写十次只有一个文件，且回灌的字节永远一样。
 * 任何一步失败（没工作区、没权限、盘满了）都返回空串，调用方回落到旧文案 ——
 * 落地失败绝不能把一次工具调用变成错误。
 */
function stashArgText(text: string, refDir: string): string {
  if (!refDir) return '';
  try {
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const rel = path.join(refDir, ARG_REF_DIR, `${hash}.txt`);
    const abs = safePath(rel);
    if (!fs.existsSync(abs)) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, 'utf8');
    }
    return rel.split(path.sep).join('/');
  } catch {
    return '';
  }
}

export function canonicalToolArgs(raw: unknown, refDir = ''): string {
  const s = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
  if (s.length <= ARGS_MAX) return s;
  let obj: any = null;
  try {
    obj = JSON.parse(s);
  } catch {
    obj = null;
  }
  if (obj && typeof obj === 'object') {
    /** 长字符串 → 指向原文的标记；落不下来才退回旧文案 */
    const pointerOf = (v: string): string => {
      const ref = stashArgText(v, refDir);
      if (!ref) return t('…（原 {n} 字，太长没回灌；要原文自己 read_file 看磁盘上的那份）', { n: v.length });
      return `⟦ref:${ref}:${v.length}⟧`;
    };
    const trim = (o: any): void => {
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (typeof v === 'string') {
          if (v.length > ARG_TEXT_MAX) o[k] = pointerOf(v);
        } else if (v && typeof v === 'object') {
          trim(v);
        }
      }
    };
    trim(obj);
    const out = JSON.stringify(obj);
    if (out.length < s.length) return out;
  }
  return JSON.stringify({ __note: t('原始参数 {n} 字，太长没回灌（不是合法 JSON，原样留着没有用）', { n: s.length }) });
}

/**
 * 「看一眼这张图」的通道 —— 工具结果里单独一行写 `[[see: <文件路径>]]`。
 *
 * 为什么要有它：工具结果本来就只是**一个字符串**，插件没别的地方能把像素交给模型；
 * 而助手消息上挂的图是"给用户看的"、**故意不回灌**（见 index.ts 里那段注释，理由是不该
 * 每轮重发一张几十万字符的 base64）。可"出图"这件事偏偏需要模型真的看到成品，
 * 否则它只能对着一句"出图完成"自说自话。
 *
 * 划清界限的三条：
 *   · **只在当轮**：附上去的那条消息拼进的是这一轮正在跑的 msgs，从不落进 panel.chat，
 *     所以下一轮请求里它一个字都不占 —— 代价只有那一轮的几百 token。
 *   · **只动该动的**：交给 image-fit 决定"要不要压、压到多大"（够用就原样发，
 *     需要时才缩到 1600/质量 90）。从前这里一刀切 jpg78 + 长边 1024，
 *     把参考图的细纹和边角全磨平了 —— 模型没看见就会编，编出来的东西还得返工。
 *   · 标记行从正文里摘掉 —— 它对读的人（和之后的轮次）都没意义。
 */
const SEE_RE = /^[ \t]*\[\[see:[ \t]*([^\]]+?)[ \t]*\]\][ \t]*$/gm;
/** 一次最多附几张（真出图一次就一张，留点余量而已） */
const SEE_MAX = 4;

/** 配对修复的记账 —— 出一次记一条，方便回头查"这轮为什么 400 过" */
function notePairingRepair(n: number): void {
  try {
    const dir = userDataDir();
    if (!dir) return;
    fs.appendFileSync(
      path.join(dir, 'cache-audit.jsonl'),
      JSON.stringify({ kind: 'tool-pair-repair', fixed: n, at: Date.now() }) + '\n',
    );
  } catch {
    /* 记不上不影响请求 */
  }
}

/** 从工具结果里把 `[[see: 路径]]` 摘出来。摘不掉的（文件不在、太大）留一句话说明，别让模型猜 */
export function takeSeePaths(text: string): { text: string; files: string[]; missing: string[] } {
  const files: string[] = [];
  const missing: string[] = [];
  const body = String(text ?? '').replace(SEE_RE, (_whole, raw) => {
    const f = String(raw).trim().replace(/^["']|["']$/g, '');
    if (!f) return '';
    if (files.length >= SEE_MAX) {
      missing.push(f);
      return '';
    }
    if (!fs.existsSync(f)) {
      missing.push(f);
      return '';
    }
    files.push(f);
    return '';
  });
  return { text: body.replace(/\n{3,}/g, '\n\n').trim(), files, missing };
}

/**
 * 把一段旧对话压成摘要 —— 压力真的到了才做，
 * 一次额外的模型请求，只保留它返回的摘要文本。
 *
 * 提示词里特意写死"丢掉的就是真的丢了"，是因为压缩之后那些原文确实不再送来 ——
 * 这一段摘要就是它们留下的全部痕迹，写漏了就没了。
 */
export function conversationForSummary(messages: readonly ChatMessage[]): string {
  /*
   * 机器铺垫（refs 工具与技能清单 / ctx 面板与插件上下文 / silent 状态变更）不进来。
   * 它们的 content 就是一句「（本轮可用工具与技能清单）」，role 又是 user ——
   * 揉进摘要就是让摘要里凭空多出一堆“用户：……”的话，而那些话用户从来没说过。
   * 压缩后原文不再送来，这些噪声就永久留在摘要里了。
   */
  return messages
    .filter((message) => message.role !== 'tool' && !(message.role === 'user' && !isHumanMessage(message)))
    .map((message) => {
      const evidence = (message.toolCalls || []).map((call) =>
        `工具 ${call.name}\n参数：${call.args}\n结果：${call.result}`,
      ).join('\n\n');
      const role = message.role === 'user' ? '用户' : message.role === 'system' ? '系统' : '助手';
      return [evidence, `${role}：${message.content}`].filter(Boolean).join('\n\n');
    })
    .join('\n\n');
}

export async function summarizeSession(
  older: string,
  previous: string,
  cfg: ModelConfig,
  signal?: AbortSignal,
  /**
   * 插件交上来的快照（便签要点这类）。它们是"用户定过的事"，不是待压缩的对话本身，
   * 所以在提示里单独标成"必须原样保留"，不许被揉进概括里。
   */
  notes?: string,
): Promise<string> {
  const sys = [
    t('把下面这段编码对话压缩成一份摘要，供之后的轮次继续使用。'),
    t('压缩之后，原始对话不会再送来了，所以**你丢掉的就是真的丢了**。必须留住：'),
    t('· 用户明确要求过什么、否决过什么'),
    t('· 做过的决定，以及为什么这么做'),
    t('· 现在进行到哪一步、还剩什么没做完'),
    t('· 踩过的坑和结论'),
    t('不要复述代码，不要客套，不要"好的""总结如下"这类废话。摘要必须用**界面当前的语言**写，不要用别的语言。'),
  ].join('\n');

  const body = [
    previous ? `${t('【已有的摘要，接着往下写、不要重复】')}\n${previous}\n` : '',
    notes ? `${t('【必须原样保留的事实 —— 一条都不许丢、不许改写】')}\n${notes}\n` : '',
    t('【需要压缩的对话】'),
    older,
  ]
    .filter(Boolean)
    .join('\n');

  const ant = isAnthropicApi(cfg.api);
  const res = ant
    ? await fetch(anthropicEndpoint(cfg.baseUrl), {
        method: 'POST',
        headers: anthropicHeaders({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl }),
        body: JSON.stringify(toAnthropicBody({
          model: cfg.model,
          system: sys,
          messages: [{ role: 'user', content: [{ type: 'text', text: body }] }],
          tools: [],
          stream: false,
        })),
        signal,
      })
    : await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          stream: false,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: body },
          ],
        }),
        signal,
      });
  if (!res.ok) throw new Error(`摘要请求返回 ${res.status}`);
  const j: any = await res.json();
  if (ant) return String(fromAnthropicMessage(j).content ?? '').trim();
  return String(j.choices?.[0]?.message?.content ?? '').trim();
}

/**
 * 用某一个模型配置问一次话：一问一答、不带工具、不进对话历史。
 *
 * 给**插件**用的（见 PluginHost.askModel）：插件想让模型看一眼、出个结果就走这里。
 * 用的是调用方指定的那份 cfg —— 也就是**某个面板自己选中的那个模型**，
 * 跟会话区是同一个选择器、同一份密钥。密钥只在主进程里流转，插件永远拿不到。
 */
export async function askOnce(
  cfg: ModelConfig,
  system: string,
  user: string,
  opts?: { maxTokens?: number; signal?: AbortSignal },
  /** 内部：这一发是不是"预算不够之后的重试"（只许重来一回，防死循环） */
  retried = false,
): Promise<string> {
  if (!cfg.apiKey || !cfg.baseUrl) throw new Error(t('这个面板还没选模型（点对话框右下角那个模型 chip 选一个）'));
  const ant = isAnthropicApi(cfg.api);
  const signal = opts?.signal ?? AbortSignal.timeout(120_000);
  const res = ant
    ? await fetch(anthropicEndpoint(cfg.baseUrl), {
        method: 'POST',
        headers: anthropicHeaders({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl }),
        body: JSON.stringify(toAnthropicBody({
          model: cfg.model,
          system,
          messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
          tools: [],
          maxTokens: opts?.maxTokens,
          stream: false,
        })),
        signal,
      })
    : await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          stream: false,
          ...(cfg.think === 'off' ? thinkVariants(cfg.provider, cfg.baseUrl, 'off')[0] : {}),
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: user },
          ],
          ...(opts?.maxTokens ? { max_tokens: opts.maxTokens } : {}),
        }),
        signal,
      });
  if (!res.ok) throw new Error(`模型接口返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 200)}`);
  const j: any = await res.json();
  const out = ant ? fromAnthropicMessage(j).content : j?.choices?.[0]?.message?.content;
  /**
   * 思考内容也当“回了东西”（非流式这条路）。
   *
   * 本地带思考的模型（Qwen / DeepSeek 蒸馏那些）会先吐 reasoning_content，
   * 某些情况下正文最终为空 —— 那不是一个字的“失败”，它确实干活了，只是没结论。
   * 以前只认 content，只想了的就抛“模型没回内容”，调用方看到的就是一次莫名其妙的中断。
   */
  const thinkText = ant
    ? ''
    : String(
        j?.choices?.[0]?.message?.reasoning_content
          ?? j?.choices?.[0]?.message?.reasoning
          ?? j?.choices?.[0]?.message?.thinking
          ?? '',
      );
  const finish = ant ? j?.stop_reason : j?.choices?.[0]?.finish_reason;
  /*
   * 空回复**不一定**是"模型不肯说"。带思考的模型（DeepSeek V4.x、GLM-5.x 这类）会把
   * 预算先花在 reasoning 上：max_tokens 给小了，token 烧完时正文一个字都还没开始写，
   * 回来就是 content="" + finish_reason="length"。这时候当成失败没道理，它只是被掐断了。
   * 预算翻倍重来一次，还是不行才算真的没回。
   *
   * 只重试一回（retried）：这条路上限是"多花一次调用"，不是无底洞。
   * 判据只认 length —— 拒答、内容过滤那些重发一百次也是同一个结果，只会把等待和账单一起拉长。
   */
  if ((typeof out !== 'string' || !out.trim()) && !retried && finish === 'length') {
    const bigger = Math.max(200, (opts?.maxTokens ?? 0) * 8);
    return askOnce(cfg, system, user, { ...opts, maxTokens: bigger }, true);
  }
  /*
   * 只有正文和思考都空，才算真的没回。
   *
   * 只想了、没下结论的，把思考的最后一段当成结果交上去 —— 调用方拿到的是
   * “它想到了什么”，而不是一句“模型没回内容”把这一轮打断。
   */
  if (typeof out !== 'string' || !out.trim()) {
    const tail = thinkText.trim();
    if (!tail) throw new Error(t('模型没回内容'));
    return tail;
  }
  return out.trim();
}

/** 多久没吐一个字就认定它卡住了。接口挂在那儿不动时，不能让整轮对话跟着一起挂 */
const IDLE_MS = 180_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * ── 断了就自己重连 ────────────────────────────────────────────────────────
 *
 * 断了就自己重连的那一套，三条规矩：
 *
 *   1. **先分类，再决定接不接**。可重连的只有五类 —— 限流、服务端错、超时、
 *      传输中断、空回复。认证错、配额、请求本身不合法**一次都不重试**：
 *      重发一万次还是同一个结果，只会把等待和账单一起拉长。
 *   2. **有上限的退避**。最多 5 次，500ms 起翻倍到 10 秒封顶，带 10% 抖动
 *      （抖动是必要的：不然一堆会话会在同一毫秒一起回头打接口）。
 *   3. **重连要把上一次的草稿作废**。一次尝试吐了一半断掉，那段字必须撤掉重来 ——
 *      不撤的话，重连后的内容会接在半句话后面，用户看到的是一段谁也读不通的东西。
 *      这是「失败分片绝不进入派生消息」在这里的落法。
 */
export type FailCode =
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'TIMEOUT'
  | 'TRANSPORT'
  | 'EMPTY_RESPONSE'
  /** 认证错（401/403）—— 密钥不对，重连没有意义 */
  | 'AUTH'
  /** 请求本身不合法（其它 4xx）—— 换个时间发还是同一句话 */
  | 'REQUEST'
  /** 认不出的一类，不重连 */
  | 'OTHER';

/** 可重连的那几类 —— 只有这些值得再试一次 */
const RETRY_CODES = new Set<FailCode>(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE']);
const RETRY_MAX = 5;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 10_000;
const RETRY_JITTER = 0.1;

/** 第 n 次重连之前等多久（n 从 1 起）—— 指数退避 + 抖动，10 秒封顶 */
function backoffMs(n: number): number {
  const exp = Math.min(RETRY_BASE_MS * 2 ** (n - 1), RETRY_MAX_MS);
  const jitter = 1 - RETRY_JITTER + 2 * RETRY_JITTER * Math.random();
  return Math.min(Math.round(exp * jitter), RETRY_MAX_MS);
}

/** 服务端说「让等多久」（Retry-After：秒数或日期两种写法都认）—— 有就听它的 */
function retryAfterMs(res: Response): number | null {
  const h = res.headers.get('retry-after');
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs) && secs > 0) return Math.round(secs * 1000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function classifyStatus(status: number): FailCode {
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  if (status === 401 || status === 403) return 'AUTH';
  if (status >= 400) return 'REQUEST';
  return 'OTHER';
}

/** 一次带分类的失败：上层靠 code 决定接不接，靠 retryAfterMs 决定等多久 */
class Fail extends Error {
  code: FailCode;
  retryAfterMs: number | null;
  constructor(code: FailCode, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** 失败分类翻成人话 —— 界面那条「重连 3/5」得说清是为什么断的 */
export function failLabel(code: FailCode): string {
  switch (code) {
    case 'RATE_LIMIT': return t('接口在限流');
    case 'SERVER': return t('接口那边出错了');
    case 'TIMEOUT': return t('接口一直没有响应');
    case 'TRANSPORT': return t('连接断了');
    case 'EMPTY_RESPONSE': return t('接口没回内容');
    case 'AUTH': return t('密钥不对');
    case 'REQUEST': return t('请求被接口拒绝');
    default: return t('接口不通');
  }
}

/** 正在重连：交给界面，让它把「第几次 / 为什么 / 还有多少字要作废」摆出来 */
export interface RetryInfo {
  /** 这是第几次重连（从 1 起） */
  attempt: number;
  /** 最多几次 */
  max: number;
  /** 哪一类失败 */
  code: FailCode;
  /** 这一次要等多久（毫秒） */
  delayMs: number;
  /**
   * 上一次尝试已经吐出来的**正文**长度 —— 这段草稿作废，上层要照它把界面上的内容撤回去。
   * 为什么不接着往下写：接口普遍不支持 assistant 前缀续写，接上去就是半句话 + 半句话。
   */
  discardText: number;
  /** 同上，思维链那一份（它也是"过程"，作废时一起撤，不然两段接不上） */
  discardThink: number;
}

export interface CallResult {
  content: string;
  toolCalls: any[];
  usage: AgentUsage | null;
  /** 服务端给的收尾原因：stop / tool_calls / length / … */
  finishReason: string;
  /**
   * 这一次为了避开 413，把图摘掉发的。上层要据此告诉模型"那几张图你没看到"——
   * 不说的话它会对着回执里的时间码假装自己看过画面，然后开始编。
   */
  droppedImages?: boolean;
}

/**
 * 思考水平 → 请求体里要带的那一段字段。**各家字段名不一样**，这里按提供方归类：
 *   · 通义 dashscope：`enable_thinking` + `thinking_budget`（单位是 token）
 *   · anthropic 系（baseUrl 里带 anthropic / claude）：`thinking.budget_tokens`
 *   · 其余（openai、deepseek、以及各种 openai 兼容中转）：`reasoning_effort`
 *
 * 返回的是一个**候选串**，按"最可能被认的"排前面：接口回 400 说这个字段不认，
 * 就拿下一个再发一次；一串都试完就干脆一个参数都不发（让接口自己决定）——
 * 少思考一轮没关系，为一个旋钮把整轮对话打死才是事故。
 *
 * 空数组 = 不限制（一个字节都不多发）。这也是默认档：
 * **"不设"和"关掉"是两件事**，前者随接口自身的默认行为，后者是明确要求它别想。
 */
function thinkVariants(provider: string | undefined, baseUrl: string | undefined, level?: string): Record<string, unknown>[] {
  if (!level) return [];
  const where = `${provider ?? ''} ${baseUrl ?? ''}`.toLowerCase();
  const isAnthropic = where.includes('anthropic') || where.includes('claude');
  const isDash = where.includes('dashscope') || where.includes('qwen') || where.includes('tongyi');
  const budget = level === 'low' ? 2048 : level === 'high' ? 16384 : 8192;

  if (level === 'off') {
    // anthropic 不发 thinking 就是"关"，硬发 {type:'disabled'} 反而 400
    if (isAnthropic) return [];
    // 关闭思考没有统一字段，按最可能认的顺序排队试。
    // `reasoning_effort: 'none'` 是新版 openai 那套；`enable_thinking` 是通义那套，
    // 很多中转也照抄；`chat_template_kwargs` 是 vLLM / llama.cpp / LM Studio 派认的写法。
    const isLoopback = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(baseUrl ?? '');
    const out: Record<string, unknown>[] = [];
    const add = (c: Record<string, unknown>) => {
      if (!out.some((x) => JSON.stringify(x) === JSON.stringify(c))) out.push(c);
    };
    /**
     * **第一发把所有"关"字段合并着发。**
     *
     * 为什么不再一个一个试：一些兼容端点会对不认识的字段
     * **返回 200 而不是 400** —— 字段被静默忽略，思考照旧发生。而下面那个兼容循环
     * 只在 400 时才换下一个候选，于是永远停在第一个（`reasoning_effort:'none'`）上，
     * 用户设了"关思考"却看到两万字思考内容。
     *
     * 合并着发是安全的：认哪一个就用哪一个，都不认的提供商顶多 400，
     * 那时兼容循环会退回下面这些单字段候选，行为和以前完全一样。
     */
    const merged: Record<string, unknown> = {
      reasoning_effort: 'none',
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false },
    };
    // `thinking` 这一支只有 anthropic 系认，混进来会把某些严格网关顶成 400，
    // 但它的排位在合并发之后：先试最稳的三件套。
    add(merged);
    if (isLoopback) {
      add({ enable_thinking: false, chat_template_kwargs: { enable_thinking: false } });
    }
    if (isDash) add({ enable_thinking: false });
    add({ reasoning_effort: 'none' });
    add({ reasoning_effort: 'off' });
    add({ enable_thinking: false });
    add({ chat_template_kwargs: { enable_thinking: false } });
    // 实在都认不了，至少退到"最轻"那一档 —— 它还是思考，但比放开好
    add({ reasoning_effort: 'minimal' });
    return out;
  }

  // 开了思考的那几档：主字段 + 一个换家认的备选
  const effort = level === 'high' ? 'high' : level === 'low' ? 'low' : 'medium';
  if (isAnthropic) return [{ thinking: { type: 'enabled', budget_tokens: Math.max(1024, budget) } }, { reasoning_effort: effort }];
  if (isDash) return [{ enable_thinking: true, thinking_budget: budget }, { reasoning_effort: effort }];
  return [{ reasoning_effort: effort }, { enable_thinking: true, thinking_budget: budget }];
}

/**
 * anthropic 那一路的思考候选：只有 `thinking.budget_tokens` 这一种写法。
 * 不设档和「关掉」一样，都返回空 —— anthropic 不发 thinking 就是关，
 * 硬发 `{type:'disabled'}` 反而 400。
 */
function anthropicThinkVariants(level?: string): Record<string, unknown>[] {
  if (!level || level === 'off') return [];
  const budget = level === 'low' ? 2048 : level === 'high' ? 16384 : 8192;
  return [{ thinking: { type: 'enabled', budget_tokens: budget } }];
}

/** 退避等待：等的时候用户按了停就立刻收场，不让他白等这几秒 */
function waitRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * **重连是对整次尝试的包裹，不散在里面。**
 *
 * 为什么非得包在外面：一次尝试的边界是「发请求 → 读完整条流」。失败可能发生在
 * 任何一处（连接建不起来、HTTP 头是 429、流读到一半断掉、吐了几个字就没动静了），
 * 而处理它们的规矩**是同一套**：分类 → 合格就退避重发 → 上限到了才认输并说清。
 * 把这几步散进请求函数里，就成了每一处各写各的，次数和提示必然对不上。
 *
 * 它唯一要向上说的额外一件事：**这次尝试吐出来的草稿得作废多少**（见 RetryInfo）。
 * 归它是刻意的 —— 只有它知道"这是一次作废的尝试"，内层只管老实往外吐字。
 */
async function callModel(
  msgs: ApiMessage[],
  cfg: ModelConfig,
  tools: ToolSpec[],
  signal: AbortSignal | undefined,
  onText: (d: string) => void,
  onReasoning?: (d: string) => void,
  onRetry?: (info: RetryInfo) => void,
  /**
   * 这一发**把思考压到最低**。只由 runAgent 的"空回合兜底重发"置 true：
   * 那一发的唯一目的就是让模型把话吐出来，思考再抢一次额度就白花了。
   */
  thinkOff = false,
  /** 每一次真正发出的请求体（前缀守卫用；见 AgentEvents.onRequest） */
  onRequest?: (body: any) => void,
): Promise<CallResult> {
  for (let attempt = 1; ; attempt += 1) {
    // 这一次尝试吐了多少 —— 重连时上层要照它把草稿撤回去，不能接着往下写
    let text = 0;
    let think = 0;
    try {
      return await callModelOnce(
        msgs,
        cfg,
        tools,
        signal,
        (d) => { text += d.length; onText(d); },
        onReasoning ? (d) => { think += d.length; onReasoning(d); } : undefined,
        thinkOff,
        onRequest,
      );
    } catch (e: any) {
      // 用户按停 / 窗口关了：**一次都不接**。他按的那个停止必须立刻算数，
      // 不然界面上就成了"我明明停了它还在自己重连"。
      if (signal?.aborted) throw e;
      const fail = e instanceof Fail ? e : new Fail('TRANSPORT', String(e?.message ?? e));
      // 不在合格集合里（认证错、配额、请求本身不合法）—— 重发还是同一句话
      if (!RETRY_CODES.has(fail.code)) throw e;
      // 上限到了：**认输，但把话说清**（重连过几次、为什么断），别装成没发生过
      if (attempt > RETRY_MAX) {
        // 空回复是个例外：它本来就不该把整轮打死（以前是交给上层去说"没带工具名"），
        // 所以重连都失败时照旧把这份空的还回去，不升级成异常。
        if (fail.code === 'EMPTY_RESPONSE') return { content: '', toolCalls: [], usage: null, finishReason: '' };
        throw new Error(`${fail.message}（已自动重连 ${RETRY_MAX} 次仍不通）`);
      }
      // 服务端说了让等多久就听它的；但它要等得比我们的上限还久，normal mode 就放弃
      // （这条指令不该把一个本来能很快跑完的轮次拖成一小时）
      let delay: number | null = null;
      if (fail.retryAfterMs !== null && Number.isFinite(fail.retryAfterMs) && fail.retryAfterMs > 0) {
        delay = fail.retryAfterMs > RETRY_MAX_MS ? null : fail.retryAfterMs;
      } else {
        delay = backoffMs(attempt);
      }
      if (delay === null) throw e;
      onRetry?.({ attempt, max: RETRY_MAX, code: fail.code, delayMs: delay, discardText: text, discardThink: think });
      await waitRetry(delay, signal);
      if (signal?.aborted) throw e;
    }
  }
}

/**
 * **一次**尝试：发一次请求，流式收文本，把 tool_calls 的分片拼起来。
 *
 * 它自己不重连（重连由上面的 callModel 统一管），只管把这一趟跑完、
 * 在失败时**说清是哪一类失败**（Fail.code）—— 接不接、等多久，那是上面的判断。
 *
 * 里面另有一道独立的闸：**闲时断开**。接口长时间一个字都不吐（网络僵在那里、
 * 服务端卡住），以前就无限期挂着 —— 界面上就是"跑到一半不动了，永远不结束"。
 * 它断掉之后归到 TIMEOUT 一类，照样会被重连接住。
 * （只看"还在不在吐字"，不设总时长上限 —— 只要还在输出，长任务跑多久都不杀。）
 *
 * 还有一道是兼容闸：**不认 stream_options / 思考字段的接口**。用量那点诉求和
 * 一个旋钮不该把整轮对话打死，报错里点到它就去掉它再来一次。
 */
async function callModelOnce(
  msgs: ApiMessage[],
  cfg: ModelConfig,
  tools: ToolSpec[],
  signal: AbortSignal | undefined,
  onText: (d: string) => void,
  onReasoning?: (d: string) => void,
  /** 把思考压到最低（空回合兜底重发那一发用；语义见 callModel 的同名参数） */
  thinkOff = false,
  /** 每一次真正发出的请求体（前缀守卫用；见 AgentEvents.onRequest） */
  onRequest?: (body: any) => void,
): Promise<CallResult> {
  const ant = isAnthropicApi(cfg.api);
  const url = ant ? anthropicEndpoint(cfg.baseUrl) : `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`;

  // 外部信号（用户点停止 / 窗口关了）和下面这道闲时超时并到同一个控制器上，
  // 这样无论谁先动手，都在同一条路上收场，错误信息也说得清是谁干的。
  const ctrl = new AbortController();
  const stop = (why: string) => {
    if (!ctrl.signal.aborted) ctrl.abort(new Error(why));
  };
  const onOuter = () => stop(t('已经停止这一轮（用户点了停止，或者窗口关了）'));
  if (signal) {
    if (signal.aborted) onOuter();
    else signal.addEventListener('abort', onOuter, { once: true });
  }
  const why = () => String((ctrl.signal.reason as any)?.message ?? t('这一轮被中断了'));
  const dead = () => ctrl.signal.aborted;

  let idle: NodeJS.Timeout | null = null;
  const poke = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => stop(`接口 ${Math.round(IDLE_MS / 1000)} 秒没有吐任何数据，先断开`), IDLE_MS);
  };

  // 思考水平：候选串按"最可能被认的"排队。没设档时这里是空的 —— 一个字节都不多发。
  //
  // thinkOff 那一发走的是**「关掉思考」的候选表**（跟面板上把档位拨到 off 完全同一套字段）：
  // 那一发就是为了把正文挤出来，让思考再抢一次额度等于白花。
  const variants = thinkOff
    ? (ant ? anthropicThinkVariants('off') : thinkVariants(cfg.provider, cfg.baseUrl, 'off'))
    : (ant ? anthropicThinkVariants(cfg.think) : thinkVariants(cfg.provider, cfg.baseUrl, cfg.think));
  /** 现在发第几个候选；越界 = 一个思考字段都不发了 */
  let vi = 0;
  const curThink = (): Record<string, unknown> | null => variants[vi] ?? null;
  /** 用量那一档：接口不认 stream_options 就关掉，之后不再发 */
  let usageOn = true;

  /**
   * 发不发图。撞过 413 之后置 false：那一刻的请求体已经超了网关的上限，
   * 再把图带上就是同样的死法。**摘掉图重发一次**比整轮对话炸掉强得多 ——
   * 模型少看一张图，回执里的文字它照样读得到。
   */
  let withImages = true;
  /** 这次是不是因为 413 把图摘掉了 —— 只用于回话给上层，让它别假装看过 */
  let noteNoImages = false;
  /** 这次发出去的请求里到底带了几张图 —— 没图就没得可摘，别白试 */
  const countImages = (list: ApiMessage[]) => list.reduce((n, m) => n + (Array.isArray(m.content)
    ? (m.content as any[]).filter((p) => p && p.type === 'image_url').length : 0), 0);
  /** 把带图的那几条 content 数组压回纯文本 —— 文本一个字不动，图摘干净 */
  const stripImages = (list: ApiMessage[]): ApiMessage[] => list.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const text = (m.content as any[]).filter((p) => p && p.type === 'text').map((p) => p.text).join('\n\n');
    // 空消息两家接口都不认（anthropic 会 400）：留一句占位，说明图是被摘掉的
    return { ...m, content: text || t('（这条原本带图，因请求体过大没能发出去）') };
  });

  /**
   * **工具消息配对修复**（发请求前的最后一道闸）。
   *
   * 接口的硬规矩：一条带 `tool_calls` 的 assistant 消息，后面必须跟着**每个
   * tool_call_id 各一条** tool 消息。少一条就整轮 400，回包原话是
   *   An assistant message with 'tool_calls' must be followed by tool messages
   *   responding to each 'tool_call_id'. (insufficient tool messages …)
   *
   * 我们这边有几条路会破坏这个配对，而且都在**事后**才看得出来：
   *   · 工具结果超长 → 落地成文件（spill），有的路径只留了摘要没留消息；
   *   · 一轮中途失败/被中断，assistant 的 tool_calls 已经进了历史、结果没回来；
   *   · 旧历史投影（修剪/压缩）把中间的 tool 消息截掉，留下孤零零的 tool_calls。
   * 这些情况一旦碰上，整轮白扔一次（实测这一轮就撞了 3 次），代价远大于
   * "给缺失的结果补一条占位"这种小谎。
   *
   * 做法是重建而不是打补丁：先把所有 tool 消息按 id 收进表，再按顺序重走一遍 ——
   * 遇到带 tool_calls 的 assistant，就把它要的每个 id 依次吐出来（表里有就吐真的，
   * 没有就吐占位）；不在任何 tool_calls 里的孤立 tool 消息直接丢掉。
   * 幂等：修过的列表再修一次不会有变化。
   */
  const repairToolPairing = (list: ApiMessage[]): { messages: ApiMessage[]; fixed: number } => {
    const pool = new Map<string, ApiMessage>();
    for (const m of list) {
      if (m.role !== 'tool') continue;
      const id = String((m as any).tool_call_id ?? '');
      if (id && !pool.has(id)) pool.set(id, m);
    }
    const out: ApiMessage[] = [];
    let fixed = 0;
    for (const m of list) {
      if (m.role === 'tool') continue; // 统一在 tool_calls 后面回填
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        out.push(m);
        for (const c of m.tool_calls) {
          const id = String((c as any)?.id ?? '');
          const hit = id ? pool.get(id) : undefined;
          if (hit) {
            pool.delete(id);
            out.push(hit);
          } else {
            fixed += 1;
            out.push({
              role: 'tool',
              tool_call_id: id,
              content: t('（这条工具结果没保存下来：上一轮中断或超长落地时丢了。需要的话重新调用一次。）'),
            });
          }
        }
        continue;
      }
      out.push(m);
    }
    return { messages: out, fixed };
  };

  /**
   * 请求体**对象**（还没序列化）。
   *
   * 从前这里直接返回 JSON 字符串，前缀守卫就只能拿到字符串再 parse 一遍 ——
   * 现在先出对象：`post` 拿它序列化一次，守卫拿同一份对象看最后的字节形状。
   * 两边必须是同一个对象，不然守卫量到的就不是发出去的那份。
   */
  const body = (withUsage: boolean, think: Record<string, unknown> | null) => {
    const paired = repairToolPairing(withImages ? msgs : stripImages(msgs));
    if (paired.fixed > 0) notePairingRepair(paired.fixed);
    const sending = paired.messages;
    if (ant) {
      // 系统提示、工具结果的位置、max_tokens 全是另一套，交给 anthropic.ts 抹平
      const a = toAnthropicMessages(sending);
      return toAnthropicBody({
        model: cfg.model,
        system: a.system,
        messages: a.messages,
        tools,
        think,
        stream: true,
      });
    }
    return {
      model: cfg.model,
      stream: true,
      // 让接口在最后一块把用量报给我们（用量监控就靠它）
      ...(withUsage ? { stream_options: { include_usage: true } } : {}),
      ...(think ?? {}),
      messages: sending,
      ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
    };
  };

  /**
   * 只发一次，**自己不重试** —— 连不上、被拒绝这类归到 Fail 往上抛，
   * 由 callModel 按统一策略重连（以前这里自带一次 1.2 秒的重试，和上面那层
   * 凑起来次数对不上，界面上就说不清"到底重连了几次"）。
   */
  const post = async (withUsage: boolean = usageOn, think: Record<string, unknown> | null = curThink()): Promise<Response> => {
    try {
      const payload = body(withUsage, think);
      /*
       * 前缀守卫：和下面这行序列化的是**同一个对象**，量到的就是真发出去的那份。
       * 守卫是旁路 —— 它自己出错（比如报文里有环引用）不许把请求带挂。
       */
      try {
        onRequest?.(payload);
      } catch {
        /* 守卫只观察，不阻断 */
      }
      return await fetch(url, {
        method: 'POST',
        headers: ant
          ? anthropicHeaders({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl })
          : { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } catch (e: any) {
      if (dead()) throw new Error(why());
      throw new Fail('TRANSPORT', `连不上模型接口（${cfg.baseUrl}）：${e?.message ?? e}`);
    }
  };

  try {
    poke();
    /**
     * 这一发是不是**用户明确要求关思考**。
     * 用来判断"发了关闭字段、流里却还在思考"那种静默失效，见下面 thinkSilentFail。
     */
    const wantThinkOff = !ant && String(thinkOff ? 'off' : cfg.think) === 'off';
    let thinkSilentFail = false;
    let res = await post(true);
    // 429 / 5xx 只在这里判一次，**不再自己等 1.5 秒重发** ——
    // 退避和次数都交给上面那层，这样"第几次"才是同一个数。
    //
    // 400 不在这里抛：它多半是"这家不认某个字段"，得先让下面那个兼容循环
    // 把它摘掉重发一次（那是这一层自己的事，跟重连不是一回事）。
    if (!res.ok) {
      const code = classifyStatus(res.status);
      if (code === 'RATE_LIMIT' || code === 'SERVER') {
        throw new Fail(code, `模型接口返回 ${res.status}`, retryAfterMs(res));
      }
      // 认证错跟字段无关，摘什么都没用：按原话抛出去（密钥没配好这一类）
      if (code === 'AUTH') {
        throw new Fail(code, `模型接口返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 400)}`);
      }
    }
    /**
     * **413 = 请求体太大**，几乎总是图片撑出来的（一张图转 base64 就等于它的 1.33 倍）。
     * 这一档从前是直接抛 Fail、整轮对话当场死掉 —— 用户看到的是"模型说到一半没了"，
     * 而模型其实连一句都还没说。现在的处理就一句话：**把图摘掉重发一次**。
     * 模型少看一张图它照样能读回执里的文字（时间码、变化百分比都在那儿），
     * 比让整轮任务崩掉强得多。只摘一次：摘完还 413 就说明不是图的问题，老实报出去。
     */
    if (res.status === 413 && withImages) {
      if (countImages(msgs) > 0) {
        withImages = false;
        noteNoImages = true;
        // 把这条 413 的正文读掉再重发：不读掉的话这条连接没法复用，
        // 而且它的内容对判断没帮助（无非是 payload too large 那一句）
        await res.text().catch(() => '');
        res = await post();
      }
    }
    // 400 可能连着来几个（这家不认第一个候选字段，也不认第二个……），
    // 每摘掉一个再试一次。guard 兜住次数，不会在这里转不完。
    for (let guard = variants.length + 2; res.status === 400 && guard > 0; guard -= 1) {
      const t = await res.text().catch(() => '');
      if (usageOn && /stream_options|include_usage/i.test(t)) {
        // 这家不认用量字段 —— 摘掉它再发一次
        usageOn = false;
        res = await post(false);
      } else if (curThink() && !/stream_options|include_usage/i.test(t)) {
        // 这家不认这个思考字段 —— 换下一个候选。一条串都试完（curThink() 变成 null）
        // 就一个思考参数都不发，让接口自己决定。少思考一轮没关系，
        // 为一个旋钮把整轮对话打死才是事故。
        //
        // **不要求报错里点名字段**：不少接口只说"invalid request"，
        // 按名字筛就永远试不到下一个候选，档位看起来"没被应用"。
        // 真出错也不会被吃掉：候选试完后最后一次是不带思考参数发的，
        // 那次还 400 才会抛出来，报错信息反而更干净。
        vi += 1;
        res = await post();
      } else {
        // 400 摘完了还是不认：这是请求本身的问题，不重连，原样报给用户
        throw new Fail('REQUEST', `模型接口返回 400：${t.slice(0, 400)}`);
      }
    }
    if (!res.ok || !res.body) {
      /**
       * 413 单独说一句人话。走到这儿说明**摘掉图之后还是 413** ——
       * 那就不是这几张图的事，是请求体整体太大（历史太长、工具结果太重）。
       * 原样报 `413：<html>` 只会让人去猜，不如把该做什么直接写出来。
       */
      if (res.status === 413) {
        throw new Fail(
          'REQUEST',
          t('模型接口返回 413：请求体太大，连摘掉图片之后都还是超了。')
            + t('多半是上下文太长或者某次工具结果太重 —— 新开一个面板接着聊，或者让它先把大段结果落地成文件。')
            + ' ' + (await res.text().catch(() => '')).slice(0, 200),
        );
      }
      throw new Fail(classifyStatus(res.status), `模型接口返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 400)}`);
    }

    let reader = res.body.getReader();
    let decoder = new TextDecoder();
    let buf = '';
    let content = '';
    /**
     * 思考流攒了多少个字。
     * 为什么要单独记：带思考的模型（DeepSeek / GLM / 本地 Qwen 那些）会先吐
     * `reasoning_content` 再吐正文。有些情况下正文最终是空的、只吐了思考 ——
     * 那**不是**接口没回，是它这一轮只想没说。以前这里只认 `content`，
     * 于是把「只想了」判成空回复，白白重连一次还把上一段草稿撤掉。
     */
    // 「关思考被静默忽略」最多重开一次，杜绝死循环
    let silentRetryLeft = wantThinkOff ? 1 : 0;
    // 这些计数器要跨「重开一次流」存活，所以在重试循环外面声明
    let thinkChars = 0;
    let usage: AgentUsage | null = null;
    let finishReason = '';
    const calls: any[] = [];
    const antSt = newAnthropicStream();
    for (;;) {
    // 每一发重开时清零（上一发被作废了，不能把它的思考算进这一发）
    thinkChars = 0;
    usage = null;
    finishReason = '';
    calls.length = 0;
    let silentRetry = false;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      poke();
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (data === '[DONE]') continue;
        let j: any;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (ant) {
          const fed = feedAnthropicEvent(antSt, j, onText, onReasoning);
          // 同一支判官：anthropic 系的错误事件也可能是上游断流（overloaded / interrupted），
          // 那一类归 TRANSPORT（可重连、也能被 turn-resume 接住），不是永久性的 REQUEST。
          if (fed.error) {
            const transient = /interrupt|retry|again|overload|timeout|timed out|temporar|unavailable|econn|socket|upstream|rate.?limit|busy|502|503|504/i.test(fed.error);
            throw new Fail(transient ? 'TRANSPORT' : 'REQUEST', fed.error);
          }
          continue;
        }
        /**
         * **流里塞回来的错误帧。** LM Studio 就是这么报错的一种：
         *
         *   event: error
         *   data: {"error":{"message":"... exceeds the available context size (8192) ..."}}
         *
         * 它前面已经回了 HTTP 200（头发出去了），错误只能从流里回来。以前这里
         * 只认 `choices`，这种帧被 `if (!choice) continue` 静默跳过 —— 于是输出为空、
         * finish_reason 也没有，最后落进"模型把话全说在思考里了"那句提示。
         * 用户照着那句话去换模型、拨思考档，可真正的原因是**模型的上下文开小了**
         * （实测：系统提示 1.5 万 token，而 LM Studio 按 8192 载入 → 400）。
         * 认出来、把原文报出去，比猜一句"这多半是它的默认行为"有用得多。
         */
        if (j.error) {
          const errObj = j.error;
          const msg = String((errObj && (errObj.message || errObj.error?.message)) || JSON.stringify(errObj)).slice(0, 600);
          /**
           * **别把所有流内错误都当成"请求本身不合法"。**
           *
           * 从前这里写死 `Fail('REQUEST', …)`，而 REQUEST 不在 RETRY_CODES 里 ——
           * 于是网关一句 `upstream_stream_interrupted / please retry` 就把整轮判死：
           * 核心不重连、消息上落 `endReason=failed + failCode=REQUEST`、
           * turn-resume 的 RECOVERABLE 名单里也没有 REQUEST —— **三层全都不管**。
           * 用户看到的就是"它直接停住，不会自己接上"。
           *
           * 这明显不对：那句话是**上游断流**，是事故（TRANSPORT/SERVER 一类），
           * 重发一次多半就好了。真正的 REQUEST（参数错、字段不认）才该当场报死。
           * 判据只认错误码/正文里的瞬时特征词，认不出来才退回 REQUEST。
           */
          const raw = `${String(errObj?.code ?? errObj?.type ?? '')} ${msg}`;
          const transient = /interrupt|retry|again|overload|timeout|timed out|temporar|unavailable|econn|socket|upstream|rate.?limit|busy|502|503|504/i.test(raw);
          throw new Fail(transient ? 'TRANSPORT' : 'REQUEST', `模型接口在流里报错：${msg}`);
        }
        if (j.usage) usage = readUsage(j.usage);
        const choice = j.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice.delta;
        if (!delta) continue;
        // 思维链先到、正文后到，两个都要接。各家字段名不一样，能认的都认一下。
        const think = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
        if (typeof think === 'string' && think) {
          /**
           * **"我要关思考"而它还在思考 = 这个字段被静默忽略了。**
           *
           * 不少中转对不认识的字段回 200（而不是 400），字段就这么被吃掉。
           * 只靠 400 驱动的兼容循环永远发现不了，用户设了关却收到整屏思考内容。
           *
           * 处理：**这一发整份作废**，把候选往后推一格重发（最终会推到
           * "一个思考字段都不发"），而不是把思考接下去。
           * 最多只换一次 —— 换过还思考就说明这家根本不听，那就认了，
           * 继续往下走（总比死循环重发强）。
           */
          if (wantThinkOff && silentRetryLeft > 0 && !content && calls.filter(Boolean).length === 0) {
            silentRetryLeft -= 1;
            silentRetry = true;
            try { reader.cancel(); } catch {}
            break;
          }
          thinkChars += think.length;
          onReasoning?.(think);
        }
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onText(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0;
          calls[i] = calls[i] ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].function.name = tc.function.name;
          if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
        }
      }
    }

    /**
     * 上面那一发"说好了关思考却在思考" —— 这一发整份作废，换成
     * **一个思考字段都不发** 重开一次。不发字段就让接口用默认行为，
     * 而对这类中转来说默认通常就是不思考。
     */
    if (silentRetry) {
      const res2 = await post(usageOn, null);
      if (res2.ok && res2.body) {
        res = res2;
        reader = res2.body.getReader();
        decoder = new TextDecoder();
        buf = '';
        continue;
      }
      // 重开失败就按原样子往下走（不再纠结思考）
    }
    // 不发重试就收工 —— 这个 for(;;) 没有条件，少了这句会无限重发
    break;
  }

    /**
     * **流读完了，但它是不是真说完了？** 这一判不能省。
     *
     * OpenAI 兼容的流**末尾必有一块 finish_reason**（stop / tool_calls / length …）。
     * 连接被拦腰截断时，reader.read() 给的是 done —— 长得跟正常收尾一模一样，
     * 不判就成了一次静默的截断：用户拿到半句话，界面上没有任何异常。
     * （这正是以前那一档事故：断了不报、字也只剩半截。）
     *
     * 分两种：吐了字的当传输中断，交给重连接住；一个字都没吐的就是空回复，
     * 也是可重连的那一类。
     */
    if (ant) {
      content = antSt.content;
      usage = anthropicUsageOf(antSt);
      finishReason = anthropicFinishReason(antSt.stopReason);
    }

    if (!finishReason && !dead()) {
      /**
       * 收尾标记没来，但**东西已经到手了** —— 不算断流。
       *
       * 不少本地推理服务（llama.cpp / vLLM / LM Studio 的某些版本）最后一块只发
       * `delta` 不发 `finish_reason`，甚至一路不发就关连接。以前这里只认
       * `finishReason`，于是把一次完整回复判成“流被拦腰断了”，白白重连、还把
       * 已经到手的正文当草稿撤销——用户看到的就是“莫名其妙的中断”。
       * 真正的断流得看“有没有拿到东西”：正文、思考、工具调用，三者有一样就不算。
       */
      const gotSomething = !!content || thinkChars > 0 || calls.filter(Boolean).length > 0;
      if (!gotSomething) {
        throw new Fail('EMPTY_RESPONSE', t('模型接口没有回任何内容（流开到一半就断了）'));
      }
    }

    return {
      content,
      toolCalls: ant ? antSt.calls.filter(Boolean) : calls.filter(Boolean),
      usage,
      finishReason,
      ...(noteNoImages ? { droppedImages: true } : {}),
    };
  } catch (e: any) {
    // 被我们自己断开时，fetch 抛的是没有信息量的 "This operation was aborted"。
    // 换成"是谁、为什么断的"：闲时超时归 TIMEOUT（能被重连接住），
    // 用户按停那条异常则原样往上走（上面按 signal.aborted 认它，一次都不重连）。
    if (dead()) {
      const msg = why();
      if (/秒没有吐任何数据/.test(msg)) throw new Fail('TIMEOUT', msg);
      throw new Error(msg);
    }
    throw e instanceof Fail ? e : new Fail('TRANSPORT', String(e?.message ?? e));
  } finally {
    if (idle) clearTimeout(idle);
    signal?.removeEventListener('abort', onOuter);
  }
}

/**
 * agent 主循环：模型想调工具就执行，把结果喂回去，直到它不再要工具。
 * 「能干活」就是靠这里 —— 一轮 = 一次思考 + 一组动作。
 * 顺便把各轮的用量加起来，界面上那条统计就是它。
 */
export async function runAgent(
  history: ApiMessage[],
  cfg: ModelConfig,
  tools: ToolSpec[] | (() => ToolSpec[]),
  run: (name: string, args: any) => Promise<string>,
  events: AgentEvents,
  signal?: AbortSignal,
  /** 长参数原文的落脚目录（面板私有空间，相对工作区）；空 = 沿用旧文案 */
  argRefDir = '',
): Promise<AgentResult> {
  const msgs = [...history];
  /**
   * 本轮**自己的消息**从第几条开始 —— 也就是"开跑之前那份历史"（系统提示 + 摘要 +
   * 历史 + 本轮开场）有多长。
   *
   * `onStepGuard` 把前缀换掉时靠它把本轮自己跑出来的那截（工具往返、插话、tool_calls）
   * 原样接在新前缀后面：那几段是模型这一步的工作记忆，压掉它这一轮就断片了。
   * 首轮 = 整份 history，之后随替换更新。
   */
  let prefixLen = msgs.length;
  let text = '';
  const usage: AgentUsage = { prompt: 0, completion: 0, total: 0, cacheHit: 0 };
  const files = new Set<string>();
  let ended: 'done' | 'limit' = 'done';

  /**
   * 工具表**每轮现取**。
   *
   * 为什么不能像从前那样一次定死：原生模式的「按需取表」要在**轮中扩容** ——
   * 模型这一步调了 `tool_find`，下一步的请求就必须带上那张参数表，否则它调不动
   * （原生 tool call 不许调没声明过的工具）。传数组的老调用点一个字不用改。
   */
  const toolsNow = typeof tools === 'function' ? tools : () => tools;

  /**
   * 发给模型的工具表：`parallelSafe` 是本地调度的标记，不属于接口协议。
   * 有些网关对多出来的字段比 OpenAI 还严（多一个就整个请求 400），所以摘掉再发。
   */
  const wireOf = (roundTools: ToolSpec[]): ToolSpec[] => roundTools.map((t) => {
    if (!t.parallelSafe) return t;
    const { parallelSafe: _localOnly, ...wire } = t;
    return wire;
  });

  /**
   * 预算结算用的账：这一轮走到第几步、是不是撞步数预算收的工、80% 那条提醒发过没有。
   *
   * 和 MAX_ROUNDS 那条老安全绳**分开记**：两条绳"为什么停"不一样，收尾那句
   * 得说清是哪条撞的 —— 否则用户会以为是模型自己干完了。
   *
   * **没有 token 那一项**：单轮 token 闸 2026-11-01 拆掉了（见上面 TURN_STEP_BUDGET
   * 那段注释），别再把它接回这里的账上。
   */
  let steps = 0;
  /**
   * 「这一回合模型一个字都没吐」时的兜底重发 —— 每轮最多一次。
   *
   * 为什么要它：带思考的模型会把输出额度先花在 reasoning 上，正文挤不出来，
   * 接口却是 `finish_reason=stop` 正常收尾。核心从前只在回复末尾追一句
   * 「可能的原因不止一种」就收工 —— 用户看到的是"它直接停住，不会自己接上"。
   * 这一档现在自己救一次：**关掉思考**重发同一份请求（前缀没变，缓存还在，
   * 比让用户手打「继续」便宜得多），只试一次，还空才把那段提示摆出来。
   */
  let emptyRetried = false;
  /** 下一发把思考压到最低（空回合兜底那一发用） */
  let thinkOffNext = false;
  /**
   * 模型这一轮真正吐出来的正文字数（**不含核心自己追的那些旁注**）。
   *
   * 收尾那句「正文一个字都没给」必须按它判，不能按 `text`：`text` 里还掺着
   * 「图太大摘掉了」「关思考重发一次」这类旁注，用 `text` 判就永远不为空 ——
   * 于是真正空的回合反而一个字都不提示（那正是以前的误报来源之一）。
   */
  let modelChars = 0;
  let budgetStop = false;
  let budgetWhy = '';
  let budgetWarned = false;

  /** 一句话直接写进回复里，用户和模型都看得见 */
  const say = (note: string) => {
    text += note;
    events.onText(note);
  };

  /**
   * 到边界了：把用户插进来的话领走，拼进**正在跑的这份 msgs** 里。
   *
   * 领走的是消息本身（回调返回即清空），所以同一句话不会被喂两遍。
   * 位置有讲究：排在已有的 assistant / tool 之后、下一次请求之前 ——
   * 这是 OpenAI 协议下唯一合法的落点（夹在 assistant(tool_calls) 和它的 tool 回执
   * 中间会被接口 400）。
   *
   * 返回领到了几条。领到就说一句"用户在你干活的时候插了话"—— 不点明的话，
   * 模型会把这条突然出现的用户消息当成新一轮的开场白，从头问一遍"你想让我做什么"。
   */
  const takeSteering = async (): Promise<number> => {
    const items = events.takeSteering?.() ?? [];
    if (!items.length) return 0;
    for (const it of items) {
      // 图要先压（seePart 是异步的）：用户插话带的截图同样会顶爆请求体
      const shots = (await Promise.all((it.images ?? []).map(seePart))).filter(Boolean) as any[];
      const hint = t('（上面那条是用户在你干活的中途插进来的话 —— 先把眼前这一步收住，然后照他说的调整。')
        + t('不要说"收到""好的"，直接接着做。）');
      const body = [it.text, hint].filter(Boolean).join('\n\n');
      msgs.push(
        shots.length
          ? { role: 'user', content: [{ type: 'text', text: body }, ...shots] }
          : { role: 'user', content: body },
      );
      events.onSteering?.(it, body);
    }
    return items.length;
  };

  // MAX_ROUNDS 为 0 就是"一直做，直到模型自己不再要工具，或者用户按停"
  for (let round = 0; MAX_ROUNDS <= 0 || round < MAX_ROUNDS; round += 1) {
    signal?.throwIfAborted();
    /*
     * 每一步都按**此刻**的工具表装配请求（见 toolsNow 的注释）：
     * 「按需取表」会在上一步把 tool_find 取到的参数表塞进来，这一步就得带上它。
     * 并发白名单也跟着重算 —— 新加入的工具自己标的 parallelSafe 才算数。
     */
    const roundTools = toolsNow();
    const wireTools = wireOf(roundTools);
    const parallelSafe = new Set(roundTools.filter((t) => t.parallelSafe).map((t) => t.function.name));
    // 边界一号：每一步开跑之前。上一轮的工具刚回执完、下一轮还没发出去 ——
    // 这时候插进来的话会跟着这一步一起进请求。
    await takeSteering();
    /*
     * 边界一号另外半边：**这一步要发的上下文还塞不塞得下**。
     *
     * 顺序刻意排在 takeSteering 之后 —— 压完前缀再让插话接上来，插话不会跟着
     * 被压掉。换回来的那份只替掉"开跑之前那一截"，本轮自己跑出来的原样留着。
     */
    if (events.onStepGuard) {
      const swapped = await events.onStepGuard({ round, prefixLen });
      if (swapped && swapped.length) {
        msgs.splice(0, prefixLen, ...swapped);
        prefixLen = swapped.length;
      }
    }
    events.onResponseStart?.();
    const r = await callModel(msgs, cfg, wireTools, signal, events.onText, events.onReasoning, events.onRetry, thinkOffNext, events.onRequest);
    // 这一发只许压一次思考：救不回来就照原样走，别把"省思考"变成"整轮都别想"
    thinkOffNext = false;
    signal?.throwIfAborted();
    // 每一轮之间空一行。以前是直接首尾相接，模型十几轮的旁白糊成一整段
    // （"我先看看……现在确认……再确认一下……"），读的人分不出哪句是结论。
    if (r.content) {
      text += (text ? '\n\n' : '') + r.content;
      modelChars += r.content.trim().length;
    }
    if (r.usage) {
      usage.prompt += r.usage.prompt;
      usage.completion += r.usage.completion;
      usage.total += r.usage.total;
      usage.cacheHit += r.usage.cacheHit;
    }
    // 立刻报一次：**这一轮的账从这里开始就看得见了**。放心的位置是在"这一轮已经
    // 拿到 usage"之后 —— 接口只在流的最后一块报用量，所以中途按停时拿不到正在飞的
    // 那一次，但前面每一次都已经记上了。
    events.onUsage?.({ ...usage }, r.usage);
    // 这一次为了避开 413 把图摘掉了：**说一声**。
    // 不说的两种坏处都很实在：用户不知道模型为什么突然不提画面了；模型在后面的
    // 轮次里读到这句才知道自己其实没看到图，不会对着回执里的时间码开始编。
    if (r.droppedImages) {
      say(t('\n\n（这一轮的图太大，接口回 413 拒收了，我把图摘掉重发了一次 —— 这一轮只看文字回执。）'));
    }
    // 先验一遍这批调用的身：有些接口/模型会先发"占位分片"（只有 index、没有
    // function.name），名字没发全就收尾，会留下空壳调用。空壳一旦 push 进 msgs，
    // 同一次运行的下一次请求就是 400（tool_calls[n] is missing a function name），
    // 整轮任务当场死掉。没名字的丢掉；没 id 的现在补上（下面 tool 回执按它配对）。
    const valid: any[] = [];
    /** tool_call_id → 实发出去的参数串。存档照抄它，回放才和实发逐字节一致 */
    const sentArgs = new Map<string, string>();
    let dropped = 0;
    let seq = 0;
    for (const tc of r.toolCalls) {
      if (!String(tc?.function?.name ?? '').trim()) { dropped += 1; continue; }
      seq += 1;
      if (!tc.id) tc.id = `call_${round}_${seq}`;
      sentArgs.set(tc.id, canonicalToolArgs(String(tc?.function?.arguments ?? ''), argRefDir));
      valid.push(tc);
    }
    events.onResponseEnd?.({ content: r.content, hasTools: valid.length > 0 });
    if (!valid.length) {
      /**
       * 响应结束而任务尚未收尾时的插话领取点。
       *
       * 到这儿模型已经把手头这一步做完了（没再要工具），本来该收工。但如果用户
       * 正是在这几秒里插了话，就不能收：把插话喂进去，让这一轮**继续**跑下去。
       * 少了这个领取点，插话只能干等到整轮结束 —— 那它和"排队"就没有区别了。
       *
       * 领取是**一次性**的：喂进去之后再判一次，没有新的插话才真的收工，
       * 所以不存在"插话把这一轮拖成死循环"。
       */
      if ((await takeSteering()) > 0) continue;
      /**
       * **只想了、没说** —— 而且**自己救一次**。
       *
       * 这一档从前只是往回复末尾追一句「可能的原因不止一种」就收工。那句话有两个毛病：
       *
       *   1. **判据不对**：以前判 `!text.trim()`，而 `text` 里掺着核心自己的旁注
       *      （「图太大摘掉了」「关思考重发一次」这类）。整轮只有一个空回合、却因为这些旁注，
       *      判成"有正文" —— 于是真正的空回合一个字都不提示。现在按 `modelChars`
       *      （模型真吐出来的正文字数）判。
       *   2. **只提示不动作**：用户看到的是"它直接停住，不会自己接上"（实测过好几轮）。
       *      带思考的模型把额度全花在 reasoning 上，正文就是挤不出来 —— 那不是模型坏，
       *      是这一发的参数不合适。**关掉思考重发同一份请求**多半就出来了：
       *      前缀一个字节没变，缓存照旧命中，比让用户手打一句「继续」再跑一整轮便宜得多。
       *
       * 这一判必须排在 length 那一条**之前**：撞上输出上限、正文又是空的，是同一个病
       * （思考把额度吃光），解法也是同一个 —— 关思考再来一次，而不是让用户自己打「继续」。
       *
       * 只救一次（emptyRetried）：救完还空，说明不是思考抢额度的事，那才把提示摆出来。
       */
      if (modelChars === 0 && !dropped && !emptyRetried) {
        emptyRetried = true;
        thinkOffNext = true;
        say(t('\n\n（这一回合模型一个字都没吐 —— 我把思考压到最低再试一次。）'));
        continue;
      }
      // 输出被长度上限截断：这时回复是**半句话**，不说清楚的话用户会以为模型就这水平
      if (r.finishReason === 'length') say('\n\n⚠ 这次回复被输出长度上限截断了，还没说完。说「继续」我把剩下的补完。');
      else if (dropped && !r.content) say('\n\n⚠ 接口发来的工具调用没带工具名，没法执行，这一步空了。说「重试」再来一次。');
      else if (modelChars === 0) {
        /*
         * 救过还是空。真实原因不止一种，**别一口咬定是 ctx 小**。
         *
         * 以前这段写死了“最常见的原因是上下文开得比系统提示还小”，实测被它误导过：
         * 上下文完全够（262K 载入、提示才几十 K），真正的原因是模型把输出全花在思考上，
         * 或者本地服务压根没把它载对。把“ctx 太小”当唯一解释，只会让人白折腾一大圈。
         *
         * 所以这里只说事实，再把几个平行可能列清楚，不替用户下结论。
         */
        say(
          '\n\n⚠ 模型这次正文一个字都没给（已经把思考压到最低、又重发了一次，接口仍是正常收尾）。可能的原因不止一种：'
            + '① 这个中转把输出上限压得很小，思考先把它烧完了；② 上下文真的不够用；'
            + '③ 本地服务没把它载对。'
            + '先把这块面板的思考档拨到「关」，再看「本地大模型」面板里它是否已载入、ctx 是多少；'
            + '不够就按更大的 ctx 重新载，或者换一个模型对照一下。',
        );
      }
      break;
    }

    /**
     * assistant 那条：**参数用实发的那一份**（sentArgs），正文过 normalizeAnswerText。
     *
     * 为什么这里要另造一份 tool_calls 而不是就地改 `valid`：`valid` 还要拿去**执行**
     * （下面按 tc.function.arguments 解析参数），规范化后的参数是被省略过的，
     * 拿它去执行就等于少跑了内容。所以执行用原文、发出去和存档用规范化那份。
     */
    msgs.push({
      role: 'assistant',
      content: normalizeAnswerText(r.content) || null,
      tool_calls: valid.map((tc) => ({
        ...tc,
        function: { ...tc.function, arguments: sentArgs.get(tc.id) ?? String(tc.function?.arguments ?? '') },
      })),
    });
    /**
     * 工具执行：**标了只读的并发跑，其余串行**。
     *
     * 模型可能一次请求多个只读工具。独立的读取任务并发执行可以减少 I/O 等待。
     * 为什么只并发 parallelSafe：`read_file` 和 `write_file` 之间有真实的依赖（写完必须
     * 读得到新内容），`run_command` 更不用说。所以不带的工具就是一道**栅栏**：
     * 前面那批读全部落地才轮到它，它跑完后面那批才开始。插件工具一律不带这个标。
     *
     * 分工是两遍：
     *   1. 这一遍只**执行**，结果或异常先存在那条调用自己身上；
     *   2. 全部落地之后，再按**原顺序**回填 msgs、触发 onTool、处理 [[see:]] 图片。
     * 顺序不能乱的地方全被第二遍守住：assistant(tool_calls) 和 tool 回执的配对顺序
     * （乱了接口直接 400），以及用户看到的工具记录 / 图片消息的先后。
     */
    type PendingCall = {
      callId: string;
      name: string;
      /**
       * 通用调度（`tool_call`）里**真正要干活的工具名** —— 别的调用是空串。
       *
       * 为什么在装配阶段就解出来：并发判定、工具结果的整形策略（KEEP_WHOLE）、
       * 以及"改了哪些文件"的账，都要按**内层**名字判 —— 外层永远叫 tool_call，
       * 拿它去查只会得到"不认识这个工具"。执行仍然由 run() 按外层名交给 dispatcher，
       * 两条路各有各的用途，别合并。
       */
      innerName: string;
      /** 内层参数（已按 dispatcher 的容错口径归一化）；非 dispatcher 调用为空对象 */
      innerArgs: any;
      /** 实发出去的参数串（存档照抄它，见 canonicalToolArgs） */
      sentArgsStr: string;
      args: any;
      /** 参数不是合法 JSON 的原因；有值就不执行（和串行时代一致） */
      bad: string;
      out?: string;
      /** run() 抛出来的东西 —— 先接着，按原顺序再抛（见第二遍） */
      err?: unknown;
    };
    const pending: PendingCall[] = [];
    let n = 0;
    for (const tc of valid) {
      n += 1;
      // 有些兼容接口不发 id / 发空 id。少了它，下一轮的 tool 消息就是非法的，
      // 接口会直接 400 —— 整个任务在第二步就死掉，而且报错很难看懂。
      const callId = tc.id || `call_${round}_${n}`;
      const name = String(tc.function?.name ?? '');
      const sentArgsStr = sentArgs.get(callId) ?? canonicalToolArgs(String(tc.function?.arguments ?? ''), argRefDir);
      let args: any = {};
      let bad = '';
      try {
        args = JSON.parse(tc.function?.arguments || '{}');
      } catch (e: any) {
        bad = String(e?.message ?? e);
      }
      /*
       * dispatcher 的内层名字/参数在这儿解一次，后面三处共用（并发判定、结果整形、
       * 文件记账）。用 index.ts 执行侧同一个归一化函数，避免"执行认一种写法、
       * 记账认另一种"的口径分裂。
       */
      const disp = name === DISPATCH_TOOL ? normalizeDispatchArgs(args) : null;
      pending.push({
        callId,
        name,
        innerName: disp && !disp.error ? disp.name : '',
        innerArgs: disp && !disp.error ? disp.args : {},
        sentArgsStr,
        args,
        bad,
      });
    }

    /**
     * 执行一条：**不在这里抛**。
     *
     * 并发批次里一条抛出去，同批其他几条就成了没人收的 promise；而模型那边的回执
     * 顺序必须和第二遍的原顺序一致。所以先记在 `err` 上，等这一批全部落地，
     * 第二遍在它自己的位置上抛 —— 和串行时"第一个挂掉的工具把这一轮打断"一致。
     * 代价是：挂掉那条之后的只读工具也已经跑完了；它们没有副作用，无关紧要。
     */
    const runOne = async (p: PendingCall): Promise<void> => {
      try {
        signal?.throwIfAborted();
        p.out = await run(p.name, p.args);
      } catch (e) {
        p.err = e;
      }
    };
    /**
     * 一段只读并发：按 PARALLEL_CALLS 切块，块与块之间等齐 —— 并发数天然有上限，
     * 也不会因为某一条特别慢就把后面的全排到它后面（块内完成即释放）。
     */
    const runSafe = async (batch: PendingCall[]): Promise<void> => {
      for (let i = 0; i < batch.length; i += PARALLEL_CALLS) {
        await Promise.all(batch.slice(i, i + PARALLEL_CALLS).map(runOne));
      }
    };
    let safeBatch: PendingCall[] = [];
    /** 把攒着的那批读跑完；返回里面有没有挂的（有就说明该打断这一轮了，见下面） */
    const flushSafe = async (): Promise<boolean> => {
      if (!safeBatch.length) return false;
      const batch = safeBatch;
      safeBatch = [];
      await runSafe(batch);
      return batch.some((p) => p.err != null);
    };
    for (const p of pending) {
      signal?.throwIfAborted();
      // 参数就没解析出来的那条压根不执行（第二遍只补一条回执），不用替它排队
      if (p.bad) continue;
      /*
       * 并发白名单要**按真名字**判：经 dispatcher 调的只读工具（kb_read、mcp_*、
       * comfyui_status 这些）以前一律被当成"未知工具 = 有副作用"，于是全部串行、
       * 还顺带把夹在中间的常驻只读调用拖成栅栏。内层名字是只读的，就照样并发。
       */
      const safeName = p.innerName || p.name;
      if (parallelSafe.has(safeName)) {
        safeBatch.push(p);
        continue;
      }
      // 不安全的工具是栅栏：前面那批读先收齐，再串行跑它
      if (await flushSafe()) break;
      await runOne(p);
      // 栅栏自己挂了：后面的工具一律不再发起 —— 串行时代就是"第一个失败立刻打断这一轮"，
      // 不能因为改了并发就让后面的写操作接着落地
      if (p.err) break;
    }
    await flushSafe();

    // 第二遍：按原顺序回填。msgs 的顺序、onTool 的顺序、图片消息的位置都在这儿定
    for (const p of pending) {
      signal?.throwIfAborted();
      const { callId, name, sentArgsStr } = p;
      // 并发里挂掉的那条，在它自己的位置上抛出 —— 前面已经成功的回执照旧落地
      if (p.err) throw p.err;
      if (p.bad) {
        // 以前这里静默当成 {}，于是 write_file 拿着空路径去写、报一句莫名其妙的错，
        // 模型对着"工具执行失败"发呆。现在把真正的原因告诉它。
        const why = r.finishReason === 'length'
          ? t('这次回复是被输出长度上限截断的，参数 JSON 只写了一半')
          : t('参数不是合法 JSON');
        const msg = `工具 ${name} 没有执行：${why}（${p.bad}）。把要写的内容拆小一点、分几次发，或者换一个更小的改动再来一次。`;
        events.onTool(name, {}, msg, { id: callId, args: sentArgsStr, text: msg });
        msgs.push({ role: 'tool', tool_call_id: callId, content: msg });
        continue;
      }
      /*
       * 结果整形与文件记账都按**真名字**：`shapeToolResult` 的 KEEP_WHOLE
       * （use_skill / list_dir / describe_layout 不许掐中间）和"改了哪些文件"
       * 都是按工具名查表的 —— 拿外层 tool_call 去查永远查不到。
       */
      const effName = p.innerName || p.name;
      const effArgs = p.innerName ? p.innerArgs : p.args;
      if (effName === 'write_file' && effArgs?.path) files.add(String(effArgs.path));
      const out = p.out ?? '';
      // 工具结果里可能夹着一行 `[[see: 路径]]`（出图那类工具用它把成品递给模型看一眼）：
      // 先摘出来 —— 给人看的那条记录和交给模型的正文里都不该留那行标记。
      const seen = takeSeePaths(String(out));
      // 交给模型的那一份**只算一次**：同一份既进当前请求，也交给存档（见 shapeToolResult）。
      const modelText = shapeToolResult(effName, seen.text);
      events.onTool(
        name,
        p.args,
        seen.missing.length ? `${seen.text}\n（附带的图没能附上：${seen.missing.join('、')}）` : seen.text,
        { id: callId, args: sentArgsStr, text: modelText },
      );
      msgs.push({ role: 'tool', tool_call_id: callId, content: modelText });
      // 附给模型的图**单独走一条 user 消息**，不塞进 tool 那条的 content 数组：tool 消息
      // 带图片块不是每个兼容接口都认，而"user 消息带图"这条路是现成的（用户自己贴的截图
      // 就是这么发出去的）。它只活在当前这一轮的 msgs 里 —— 下一轮不会重发。
      /** 压完已经超上限、没能附上的那几张 —— 和"路径不存在"一样，都得明说 */
      const tooBig: string[] = [];
      if (seen.files.length) {
        const parts = await Promise.all(seen.files.map(seePart));
        const shots = parts.filter(Boolean);
        seen.files.forEach((f, i) => { if (!parts[i]) tooBig.push(f); });
        if (shots.length) {
          msgs.push({
            role: 'user',
            content: [
              {
                type: 'text',
                text: t('（上面那一步的图在这儿，长边已经压过。看一眼再说话：')
                  + t('明显崩坏／糊／空白／不是要的东西，就改提示词或换 seed 重画；没问题就别折腾。）'),
              },
              ...shots,
            ],
          });
        }
      }
      if (seen.files.length && !tooBig.length && !seen.missing.length) {
        continue;
      }
      if (tooBig.length || seen.missing.length) {
        // 图太大了、压完仍超上限：**明说一句**，别让模型以为画面对过眼
        msgs.push({
          role: 'user',
          content: t('（这一步的图太大，超过接口能收的大小，没能附给你看。')
            + t('就当没看过它 —— 要有画面结论就自己 read_image，或者把图先调小一点。）'),
        });
      }
    }
    if (dropped) {
      // 模型以为自己那条也执行了 —— 不说一声，它下一轮会对着"少了一步"发呆。
      // 位置有讲究：必须排在全部 tool 回执**之后**（夹在 assistant(tool_calls) 和
      // tool 消息中间会被接口 400），所以放在 for 循环收尾这里。
      msgs.push({ role: 'user', content: `（刚才有 ${dropped} 条工具调用没带工具名，接口不认、没有执行；要干这件事就重新调一次。）` });
    }

    /**
     * 预算结算 —— 位置就在全部 tool 回执的最后。
     *
     * 提醒是一条 user 消息，夹在 assistant(tool_calls) 和 tool 回执中间会被接口 400
     * （和上面 dropped 那条同一个道理），所以必须等这一步的工具全部落地再追加。
     *
     * 两档：
     *   · 80%：只说一句，让模型**自己收尾**（别再开新工作，把结果交付）；
     *   · 100%：这一轮就收在这里，返回 ended='limit'，底下再跟用户说明白。
     * 一条提醒 + 一次收工 —— 这就是"为什么提醒两次"：提前一档给模型留出体面收工
     * 的余地，真撞线那一档只负责把话说清楚，而不是每步都念一遍（每步都念只会
     * 把上下文灌成复读机，模型反而更容易乱）。
     */
    steps = round + 1;
    // 只管步数。token 不再参与拦截（2026-11-01 拆了那道 12M 闸），usage 只用来汇报。
    if (TURN_STEP_BUDGET > 0 && steps >= TURN_STEP_BUDGET) {
      budgetStop = true;
      budgetWhy = `单轮步数预算 ${TURN_STEP_BUDGET} 步`;
      ended = 'limit';
      break;
    }
    const nearSteps = TURN_STEP_BUDGET > 0 && steps >= TURN_STEP_BUDGET * TURN_WARN_AT;
    if (!budgetWarned && nearSteps) {
      budgetWarned = true;
      msgs.push({
        role: 'user',
        content: t('（单轮步数快用完了：已经走了 ')
          + `${steps} 步。`
          + t('从现在起开始收尾：**不要再开新工作、不要再读新文件**，把手上已经拿到的结果整理成答复交付；')
          + t('确实没干完的写清楚还差什么，不要假装做完了。）'),
      });
    }
    // 最后一步刚做完、结果还没给模型看过 —— 那就是老安全绳（MAX_ROUNDS）撞线了，得说明白
    if (MAX_ROUNDS > 0 && round === MAX_ROUNDS - 1) ended = 'limit';
  }

  if (ended === 'limit') {
    if (budgetStop) {
      say(`\n\n⚠ 这一轮先到这儿：走了 ${steps} 步，撞上了${budgetWhy}。`
        + '上面还有活没干完（最后那几步的结果我自己也还没看过）—— 说「继续」我就接着做，不用你重新交代。');
    } else {
      say(`\n\n⚠ 这一轮做到第 ${MAX_ROUNDS} 步就停了，上面还有活没干完（刚才那几步的结果我自己也还没看过）。说「继续」我就接着做，不用你重新交代。`);
    }
  }

  return { text, usage, files: [...files], ended };
}

/** 流式调用（OpenAI 兼容 / Anthropic 两套协议），逐字回调。cfg 由调用方按"这个窗口用哪个模型"给 */
export async function streamChat(
  messages: ChatMessage[],
  handlers: StreamHandlers,
  signal: AbortSignal | undefined,
  cfg: ModelConfig,
): Promise<string> {
  if (!cfg.apiKey) {
    handlers.onError(t('这个窗口还没有配置模型密钥。在它自己的标题栏「模型」里填一个。'));
    return '';
  }

  let full = '';
  const ant = isAnthropicApi(cfg.api);
  try {
    const asOpenAi = messages.map((m) => ({
      role: m.role === 'tool' ? 'user' : m.role,
      content: m.content,
    }));
    const a = ant ? toAnthropicMessages(messages as any[]) : null;
    const thinkList = cfg.think
      ? (ant ? anthropicThinkVariants(cfg.think) : thinkVariants(cfg.provider, cfg.baseUrl, cfg.think))
      : [];
    const streamThinkPatch = thinkList[0];
    const reqBody = (useThink: boolean) => JSON.stringify(ant
      ? toAnthropicBody({ model: cfg.model, system: a!.system, messages: a!.messages, tools: [], ...(useThink && thinkList[0] ? { think: thinkList[0] } : {}), stream: true })
      : { model: cfg.model, stream: true, ...(useThink && streamThinkPatch ? streamThinkPatch : {}), messages: asOpenAi });
    const endpoint = ant ? anthropicEndpoint(cfg.baseUrl) : `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const hdrs = ant
      ? anthropicHeaders({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl })
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
    let res = await fetch(endpoint, { method: 'POST', headers: hdrs, body: reqBody(true), signal });
    if (!res.ok && res.status === 400 && thinkList[0]) {
      res = await fetch(endpoint, { method: 'POST', headers: hdrs, body: reqBody(false), signal });
    }

    if (!res.ok || !res.body) {
      handlers.onError(`模型接口返回 ${res.status}：${await res.text().catch(() => '')}`);
      return '';
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let antSt: ReturnType<typeof newAnthropicStream> | null = ant ? newAnthropicStream() : null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const j: any = JSON.parse(data);
          if (antSt) {
            const fed = feedAnthropicEvent(antSt, j, undefined, handlers.onReasoning);
            if (fed.error) {
              handlers.onError(fed.error);
              return full;
            }
            const grew = antSt.content.slice(full.length);
            if (grew) {
              full = antSt.content;
              handlers.onDelta(grew);
            }
            continue;
          }
          const think: string = j.choices?.[0]?.delta?.reasoning_content ?? j.choices?.[0]?.delta?.reasoning ?? j.choices?.[0]?.delta?.thinking ?? '';
          if (think) handlers.onReasoning?.(think);
          const delta: string = j.choices?.[0]?.delta?.content ?? '';
          if (delta) {
            full += delta;
            handlers.onDelta(delta);
          }
        } catch {}
      }
    }
    handlers.onDone(full);
    return full;
  } catch (e: any) {
    handlers.onError(String(e?.message ?? e));
    return full;
  }
}
