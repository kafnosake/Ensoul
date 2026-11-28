import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { isCreative, listDir, panelSpaceDir, readText, runAsPanel, safePath, selfRoot, workspaceRoot, writeText } from './fsapi';
import { randomUUID } from 'crypto';
import { fileWrites, FileConflict, type FileWriteHook } from './file-writes';
import { build, needsBuild, restart, start, status as projectStatus, stop, tail } from './project';
import { readSkill } from './skills';
import { cropImageForModel, imageSize } from './image-fit';
import type { AfterTool, BeforeTool, BeforeWrite, PluginTool, ToolContext } from './plugins';
import { t } from '../shared/i18n';
import { resolveKits, renderKitCatalog, type KitDefinition, type KitTool } from './tool-kits';
import { normalizeDispatchArgs } from './tool-surface';
import { argRefWarning, resolveArgRefs } from './args-ref';
import { killProcessTree } from './process-control';
import { clipOutput } from '../shared/tool-output';
import { MODE_NAME, MODE_TIER, type PanelMode } from '../shared/types';

/**
 * agent 能真正动手的地方 —— 工具。
 *
 * 只有三档权限，默认最保守：
 *   read   只能看（读文件、列目录、搜内容）
 *   write  还能改工作区里的文件
 *   full   还能跑命令（构建、测试、git……）
 *
 * 所有路径都被 fsapi 夹在工作区里；命令也在工作区目录下执行，带超时和输出上限。
 */

export type ToolLevel = 'read' | 'write' | 'full';

/** 靠工作区吃饭的工具：没有工作区就没有"这个项目"，调用时直接回一句人话 */
const PROJECT_TOOLS = new Set([
  'build_project',
  'start_project',
  'stop_project',
  'restart_project',
  'project_status',
]);

/**
 * 外部（插件、技能）在每一轮对话开始前注入进来的东西。
 *
 * 为什么走注入，而不是让 agent 自己去 import 插件加载器：加载要读盘、要 require、
 * 还要查 store 里的开关，那些都是 IPC 层的活。这边只接收结果，于是这个模块
 * 仍然可以单独看懂、单独改。
 */
let pluginTools: PluginTool[] = [];
let kitDefinitions: () => KitDefinition[] = () => [];
let beforeWrite: BeforeWrite[] = [];
let beforeTool: BeforeTool[] = [];
let afterTool: AfterTool[] = [];
let fileWrite: FileWriteHook[] = [];
let offSkills: string[] = [];
/** 读当前界面布局。由 IPC 层注入 —— 这里不 import store，本模块才能单独看懂 */
let layoutReport: () => string = () => t('（拿不到布局）');
/** 组件声明 / 撤销 —— 同样由 IPC 层注入（它才拿得到 store） */
let componentOps: ComponentOps | null = null;
/**
 * 这个会话此刻的工作模式 —— 由 IPC 层注入（真源在 store 的 Panel.mode）。
 * 拿不到时一律按「自主」，跟老面板的缺省一致。
 */
let modeOfSource: (panelId: string) => PanelMode = () => 'auto';
/** 换档申请（request_mode 的实现）—— 由 IPC 层注入，那边才够得着窗口和卡片 */
let requestModeFn: ((panelId: string, target: PanelMode, reason: string, cost: string, signal?: AbortSignal) => Promise<string>) | null = null;
/** 真正落档（set_panel_mode 的内部件）—— 由 IPC 层注入 */
let onSetPanelMode: ((panelId: string, target: PanelMode) => string) | null = null;
/**
 * 本轮内重算（refresh_turn）—— 由 IPC 层注入。
 *
 * 为什么必须住在那儿：要重算的东西全在它手上 —— 插件加载器、技能扫描、
 * 面板快照、本轮那个 msgs 数组和 syncContext。agent 这边只管把请求转给它。
 */
let refreshTurnFn: ((panelId: string) => string) | null = null;

/** 这个会话此刻是第几档 —— 门禁按它判 */
function modeOf(panelId?: string): PanelMode {
  const id = String(panelId || '');
  if (!id) return 'auto';
  try {
    return modeOfSource(id) || 'auto';
  } catch {
    return 'auto';
  }
}

/** 组件声明相关的两个动作 —— 接口摆在注入处，实现住 IPC 层 */
export interface ComponentOps {
  /** 给一块面板写下组件声明（panelId 给空串就是"当前这块"由调用方兜） */
  declare(panelId: string, name: string): string;
  /** 撤销一条组件（按名字或 id 找） */
  remove(key: string): string;
  /** 照一条组件克隆出一块新的（新 id、新对话线程），把新面板开在布局里 */
  clone(id: string): string;
}

/** 核心工具名。插件重名时以核心为准 —— 静默被插件顶掉会让两边都莫名其妙。 */
const CORE_TOOLS = new Set([
  'list_dir',
  'read_file',
  'write_file',
  'edit',
  'search',
  'grep',
  'glob',
  'read_image',
  'read_logs',
  'run_command',
  'build_project',
  'start_project',
  'stop_project',
  'restart_project',
  'project_status',
  'use_skill',
  'tool_find',
  'tool_catalog',
  'describe_layout',
  'component_declare',
  'component_remove',
  'component_clone',
  'request_mode',
  'refresh_turn',
  // 内部收尾件：只在「用户点了」那条路上跑（runToolConfirmed 跳门禁），模型层拿不到它
  'set_panel_mode',
]);

export function setExtensions(p: {
  tools?: PluginTool[];
  kitDefinitions?: () => KitDefinition[];
  beforeWrite?: BeforeWrite[];
  beforeTool?: BeforeTool[];
  afterTool?: AfterTool[];
  fileWrite?: FileWriteHook[];
  disabledSkills?: string[];
  /** 读当前界面布局 —— 由 IPC 层注入（那边才拿得到 store 和窗口） */
  layout?: () => string;
  /** 组件声明 / 撤销 —— 由 IPC 层注入（那边才拿得到 store） */
  components?: ComponentOps;
  /**
   * 这个会话此刻在第几档（真源是 Panel.mode，住在 store 里）。
   * 不注入 = 一律按「自主」（第 2 档）—— 老面板、非对话面板的行为一个字不变。
   */
  modeOf?: (panelId: string) => PanelMode;
  /**
   * 换档申请 —— 由 IPC 层实现（它才够得着窗口、卡片和 store）。
   * 返回那句话就是工具结果，交给模型自己读。
   */
  requestMode?: (panelId: string, target: PanelMode, reason: string, cost: string, signal?: AbortSignal) => Promise<string>;
  /** 真正落档 —— 由 IPC 层实现（只有「用户点了」那条路会走到它） */
  setPanelMode?: (panelId: string, target: PanelMode) => string;
  /** 本轮内重算（refresh_turn 的实现）：把变了的东西拉到现在 */
  refreshTurn?: (panelId: string) => string;
}) {
  if (p.tools) pluginTools = publicPluginTools(p.tools);
  if (p.kitDefinitions) kitDefinitions = p.kitDefinitions;
  if (p.beforeWrite) beforeWrite = p.beforeWrite;
  if (p.beforeTool) beforeTool = p.beforeTool;
  if (p.afterTool) afterTool = p.afterTool;
  if (p.fileWrite) fileWrite = p.fileWrite;
  if (p.disabledSkills) offSkills = p.disabledSkills;
  if (p.layout) layoutReport = p.layout;
  if (p.components) componentOps = p.components;
  if (p.modeOf) modeOfSource = p.modeOf;
  if (p.requestMode) requestModeFn = p.requestMode;
  if (p.setPanelMode) onSetPanelMode = p.setPanelMode;
  if (p.refreshTurn) refreshTurnFn = p.refreshTurn;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
  timeoutMs?: number;
  /**
   * 这个工具**只读、无副作用**，同一批里可以跟别的工具并发跑。
   *
   * 为什么必须显式标、而不是让核心去猜名字：猜错的代价是数据竞争 ——
   * `write_file` 之后再 `read_file` 必须读到新内容，两个并发就可能是旧内容。
   * 所以只有一眼能确认"只是看，不改任何东西"的核心工具才标 true；
   * 插件工具一律不标（插件能干什么核心不知道），写文件 / 执行命令 / 构建 /
   * 启动停止项目这些当然也不标。调度在 chat-core 的 runAgent 里。
   */
  parallelSafe?: boolean;
}

const spec = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  /** 数字 = 只给超时；对象 = 顺带声明别的（parallelSafe 见 ToolSpec） */
  opts?: number | { timeoutMs?: number; parallelSafe?: boolean },
): ToolSpec => {
  const o = typeof opts === 'number' ? { timeoutMs: opts } : opts ?? {};
  return {
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required } },
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    ...(o.parallelSafe ? { parallelSafe: true } : {}),
  };
};

/**
 * 这个工具该不该出现在 `kind` 这种面板上。
 *
 * 不声明 `scope` = 到处都给（老插件一个字不用改）；声明了 = 只给清单里那几种面板。
 *
 * 为什么这件事必须住在核心里：工具表是核心装配的，插件没有"把自己的工具从某块面板上
 * 摘掉"的口子（有的话就是又开一套权限体系）。所以"只在某种面板上有意义"这件事，
 * 只能由核心在装配时按声明裁。
 */
function inScope(spec: PluginTool['spec'], kind?: string): boolean {
  const scope = spec.scope;
  if (!Array.isArray(scope) || !scope.length) return true;
  // 说不出是哪块面板时不做裁剪：宁可多给一个工具，也不能让某块面板悄悄少一个
  if (!kind) return true;
  return scope.includes(kind);
}

/**
 * 常驻工具：完整参数表直接进系统提示。
 *
 * 其余工具在请求 tools 里不声明：系统提示里给一段「名字 + 参数名」的索引，
 * 完整定义由 tool_find 现取（见 ptc.ts），调用一律经 tool_call（见 tool-surface.ts）。
 * 挑的是**不知道下一步要干什么时也几乎一定会用到**的那几个：看文件、搜内容、跑命令、
 * 取技能，以及取工具定义本身。这一份是唯一真源，装配和 tool_find 都读它。
 */
const RESIDENT_TOOLS = new Set<string>([
  // 文件与检索
  'list_dir', 'read_file', 'write_file', 'edit', 'search', 'grep', 'glob',
  // 本轮内重算（工具表 / 技能 / 模式规矩）—— 不常驻的话它跟“不存在”差不多
  'refresh_turn',
  // 执行与看图
  'run_command', 'read_image', 'read_logs',
  // 干活时几乎每轮都要碰的
  'use_skill', 'todo_write', 'todo_read', 'ask_user_question', 'web_search', 'web_fetch',
  // 取定义本身
  'tool_find',
  /**
   * 通用调度（见 tool-surface.ts）：没直接声明在请求 tools 里的工具一律经它调用。
   * 它不是插件工具、由核心自己注入，永不出现在索引里 —— 记在这儿是为了让
   * `isResidentTool` 的口径统一（任何"核心自己发的工具"都算常驻）。
   */
  'tool_call',
  /**
   * 目录**必须常驻**，否则"先看目录再取表"这条路对新面板等于不存在：
   * 新面板一起手没取过任何参数表，tool_catalog 的 schema 不在 tools 里，
   * 模型调不动它，只能退回 `tool_find` 盲取关键词 —— 于是它一头撞进参数表，
   * 一次并行取六七张（每张两千多字，此后每轮重发）。
   * 这一张 schema 约两百字，换掉的是一轮往返 + 两千多字的盲取表。
   * 目录由运行时按当前面板权限生成。
   */
  'tool_catalog',
  // 换档申请：四档都得能伸手用它，所以常驻
  'request_mode',
]);

/** 这个工具的完整参数表要不要常驻在系统提示里 */
export function isResidentTool(name: string): boolean {
  return RESIDENT_TOOLS.has(name);
}

function publicPluginTools(tools: PluginTool[]): PluginTool[] {
  const used = new Set(CORE_TOOLS);
  return tools.filter(({ spec }) => {
    if (!spec?.name || used.has(spec.name)) return false;
    used.add(spec.name);
    return true;
  });
}

function kitsFor(specs: readonly { function: KitTool }[], tools = pluginTools, rules = kitDefinitions()): KitDefinition[] {
  const entries: KitTool[] = tools.map(({ spec, plugin, pluginLabel, defaultKit }) => ({ ...spec, plugin, pluginLabel, defaultKit }));
  const registered = new Set(entries.map(s => s.name));
  for (const { function: fn } of specs) if (!registered.has(fn.name)) entries.push(fn);
  return resolveKits(entries, rules);
}

/** Dispatch settings can query the mounted plugins even before a chat initializes its tool table. */
export function installedToolKits(tools: PluginTool[], rules: KitDefinition[]): KitDefinition[] {
  return kitsFor(toolsForAll('full', undefined, []), publicPluginTools(tools), rules);
}

export function findPanelKit(specs: ToolSpec[], query: string): string | undefined {
  const key = query.trim().toLowerCase();
  const visible = new Set(specs.map(s => s.function.name));
  const kit = kitsFor(specs).find(k => (k.key.toLowerCase() === key || k.label.toLowerCase() === key)
    && k.tools.some(n => visible.has(n)));
  if (kit) return renderKitCatalog([kit], specs.map(s => s.function), { kit: kit.key });
}

export function panelToolCatalog(specs: readonly { function: KitTool }[], args: Parameters<typeof renderKitCatalog>[2]): string {
  return renderKitCatalog(kitsFor(specs), specs.map(s => s.function), args);
}

/**
 * 「派活」那一类工具 —— 装上它们，这块面板就**能再叫人**。
 *
 * 用处只有一个：给分身剪掉它们（`Panel.noDelegate`）。深度锁在 1 层，
 * 不靠提示词里叮嘱"别派"，而是**工具表里就没有** —— 模型连想都不会想到。
 *
 * 为什么不干脆按名字前缀一刀切（`subagent_*`）：这三个是三条**不同的**通路
 * （分身子代理 / 部门派单 / 本机 CLI），剪的时候要一起剪，漏一个就等于没剪。
 */
export const NO_DELEGATE_TOOLS = ['subagent_run', 'dispatch', 'delegate_agent'];

export function toolsForPanel(panel?: {
  kind: string;
  tools?: string[];
  noWorkspacePrompt?: boolean;
  noDelegate?: boolean;
}): ToolSpec[] {
  if (!panel) return [];
  const employee = !!panel.noWorkspacePrompt;
  const specs = toolsFor(employee && panel.kind !== 'chat' ? 'write' : 'full', panel.kind, employee ? panel.tools : undefined);
  if (panel.noDelegate !== true) return specs;
  /*
   * `noDelegate` 是**独立于白名单**的一层减法，压在最外面 ——
   * 所以哪怕调用方给了一张含 `subagent_run` 的 tools 清单，这里也照样把它摘掉。
   * 两个都开的时候语义是「这张表里允许的，且不许叫人」。
   */
  const drop = new Set(NO_DELEGATE_TOOLS);
  return specs.filter((t) => !drop.has(t.function.name));
}
export function toolsFor(level: ToolLevel, kind?: string, allow?: string[]): ToolSpec[] {
  const all = toolsForAll(level, kind);
  if (!allow || !allow.length) return all;
  const keep = new Set(allow);
  // '*' = 一个都不裁（全量）
  if (keep.has('*')) return all;
  // 支持精准匹配、通配符模式匹配（如 comfyui_* / git_*）、以及插件工具自己声明所属的 kits
  const wildcards = allow.filter((a) => a.includes('*')).map((w) => new RegExp('^' + w.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'));
  const kitMembers = new Set(kitsFor(all).filter(k => keep.has(k.key)).flatMap(k => k.tools));
  const picked = all.filter((t) => {
    if (keep.has(t.function.name)) return true;
    if (wildcards.some((re) => re.test(t.function.name))) return true;
    return kitMembers.has(t.function.name);
  });
  return picked;
}

/**
 * 这块面板能看到哪些工具。
 *
 * 两层收窄，顺序不能反：
 *   · `level` = **权限上限**（read 只能看 / write 能改文件 / full 能跑命令）
 *   · `allow` = **白名单**，写在面板上（`Panel.tools`）—— 给员工配的那一套工具
 *
 * 白名单只在权限上限之内再收窄，越不过它：给只读面板配 `run_command` 也拿不到。
 *
 * 为什么白名单住在核心：工具表是核心装配的，插件没有"把自己的工具从某块面板上摘掉"
 * 的口子（有的话就是又开一套权限体系）。所以"这块面板只给这几个"只能由核心在装配时裁。
 */
function toolsForAll(level: ToolLevel, kind?: string, plugins = pluginTools): ToolSpec[] {
  /** 插件工具默认按「最高权限」算；自己声明了 level 就按声明来 */
  const rank: Record<ToolLevel, number> = { read: 0, write: 1, full: 2 };
  const pluginSpecs = plugins
    // 内部件不发给模型：它只在 runToolConfirmed 那条路上被跑到（见 PluginToolSpec.hidden）
    .filter((t) => !t.spec.hidden)
    .filter((t) => rank[(t.spec.level ?? 'full') as ToolLevel] <= rank[level])
    .filter((t) => inScope(t.spec, kind))
    .map((t) => ({
      type: 'function' as const,
      function: {
        name: t.spec.name,
        description: t.spec.description,
        parameters: t.spec.parameters,
      },
    }));

  // 只读的那一批带 `{ parallelSafe: true }`：runAgent 会把同一批里的它们并发跑。
  // 写文件 / 执行命令 / 构建 / 启停项目、以及全部插件工具都不带 —— 它们之间可能有真实依赖。
  const base = [
    spec('list_dir', t('列出工作区里某个目录的内容。path 用相对工作区的路径，根目录写 "."'), { path: { type: 'string' } }, ['path'], { parallelSafe: true }),
    spec(
      'read_file',
      t('读工作区里的文本文件，返回带行号的内容（一次最多 2000 行）。结果末尾会写明文件总行数和下一段的起点 —— 没读完就接着带 offset 读。'),
      {
        path: { type: 'string' },
        offset: { type: 'number', description: t('从第几行开始读（1 开始）。默认 1') },
        limit: { type: 'number', description: t('读多少行。默认 2000，最多 2000') },
      },
      ['path'],
      { parallelSafe: true },
    ),
    spec(
      'search',
      t('在工作区里按关键词搜文件名和文件内容。**尽量带 path 限定到一个子目录** —— 在工作区根上搜会把这个盘上的所有项目都翻一遍，')
        + t('又慢又会搜到一堆无关项目。返回的第一行会说明这次看了多少文件；如果被预算截断，会明确写出来。'),
      {
        keyword: { type: 'string' },
        path: { type: 'string', description: t('只在这个目录里搜（相对工作区）。不传就是整个工作区') },
      },
      ['keyword'],
      { parallelSafe: true },
    ),
    spec(
      'grep',
      t('按正则表达式或文本精准搜索工作区文件内容。支持文件包含过滤（如 include: "*.ts,*.tsx"）和子目录限制，')
        + t('返回文件名、行号与匹配行。比 search 更快更准，适合精确定位函数、类型、变量或报错。'),
      {
        pattern: { type: 'string', description: t('正则表达式或搜索文本') },
        path: { type: 'string', description: t('只在这个目录里搜（相对工作区）。默认整个工作区') },
        include: { type: 'string', description: t('文件名通配过滤，多个用逗号隔开，例如 "*.ts,*.tsx" 或 "*.json"') },
        caseSensitive: { type: 'boolean', description: t('是否大小写敏感。默认 false') },
        limit: { type: 'number', description: t('最多返回多少条匹配行。默认 100，上限 300') },
      },
      ['pattern'],
      { parallelSafe: true },
    ),
    spec(
      'glob',
      t('按 glob 通配符模式快速匹配工作区文件路径（例如 "plugins/*/index.js"、"src/**/*.ts"、"*.json"）。')
        + t('返回匹配到的相对文件路径列表，适合一次性定位某种模式的文件。'),
      {
        pattern: { type: 'string', description: t('glob 匹配模式，如 "**/*.ts" 或 "plugins/*/*.json"') },
        path: { type: 'string', description: t('搜索起点子目录（相对工作区）。默认工作区根目录') },
        limit: { type: 'number', description: t('最多返回多少个文件路径。默认 150，上限 500') },
      },
      ['pattern'],
      { parallelSafe: true },
    ),
    spec(
      'read_image',
      t('读取工作区里或本机绝对路径的图片文件（PNG / JPEG / WebP / GIF / BMP / AVIF），返回图片基本信息（格式、文件大小、画布像素尺寸），')
        + t('并让大模型直接用视觉感知查看该图片，用于美术生图质检、前端 UI 视觉校验或确认参考图。')
        + t('要看细节（量比例、核对小部件、读小字）就带裁剪参数：x/y 是裁剪框左上角，w/h 是宽高，都是像素；')
        + t('裁出来的那一块按原生像素送进视觉通道，比整图缩放清楚得多。')
        + t('一次只能裁一块，想比对多个部位就分几次调用。'),
      {
        path: { type: 'string', description: t('图片路径（工作区相对路径或本机绝对路径）') },
        x: { type: 'number', description: t('可选：裁剪框左上角 x（像素）。与 y/w/h 一起给才生效') },
        y: { type: 'number', description: t('可选：裁剪框左上角 y（像素）') },
        w: { type: 'number', description: t('可选：裁剪框宽度（像素）') },
        h: { type: 'number', description: t('可选：裁剪框高度（像素）') },
      },
      ['path'],
      { parallelSafe: true },
    ),
    spec('read_logs', t('读这个项目最近的运行输出（启动、构建、报错都在里面）'), { lines: { type: 'number' } }, [], { parallelSafe: true }),
    spec(
      'describe_layout',
      t('看用户此刻的界面长什么样：有哪些窗口、面板怎么摆的、谁跟谁并排、哪个正显示着、')
        + t('哪些浮着、哪些挂在别的窗口上。不用截图，直接给结构。')
        + t('改界面前先看一眼 —— 只看代码永远猜不到用户屏幕上到底是什么状态。'),
      {},
      [],
      { parallelSafe: true },
    ),
    // 技能正文按需取 —— 参考件里只有名字和一句话说明
    spec(
      'use_skill',
      t('按技能名称取正文，或填用途关键词（如“印前打样”）。唯一匹配直接返回正文，多项匹配返回候选。'),
      { name: { type: 'string' } },
      ['name'],
      { parallelSafe: true },
    ),
    spec(
      'tool_catalog', t('按用途找本面板的工具。空参返回按类型排列的套件组，kit 返回组内工具与参数名。'),
      { kit: { type: 'string', description: t('套件标识或名称') }, type: { type: 'string', description: t('只看这个类型的套件') },
        offset: { type: 'integer', minimum: 0, description: t('续读位置') },
        keyword: { type: 'string', description: t('按关键词查工具') }, group: { type: 'string', description: t('兼容旧目录的套件名称') } },
      [], { parallelSafe: true },
    ),
    // 工具完整参数表按需取 —— 提示里只有名字和一行说明，省下的就是每轮都付的那笔
    spec(
      'tool_find',
      t('取一个工具的完整参数表。提示里只列了名字的工具，用这个拿它的参数定义 —— 拿到之后那个工具就能直接调了（原生 tool call 调它本身；PTC 模式下用 await tools.<名字>）。不知道工具叫什么就往 name 里给个关键词（比如"出图""截图"），它会列出相近的工具和一句话说明。'),
      { name: { type: 'string' } },
      ['name'],
      { parallelSafe: true },
    ),
    /**
     * 换档申请 —— **四档共用**，所以放在 base 里（问答档也得能申请）。
     *
     * 为什么它必须是个工具、而不是提示词里一句"你可以申请"：申请要落到界面上、
     * 等用户点头，这中间需要一张卡片和一次回执。只有工具能拿到那条往返。
     * 参数只有一个：去哪一档 —— 卡片上只摆一颗按钮，理由和代价只进动作记录。
     */
    spec(
      'request_mode',
      t('向用户申请换一个工作模式。办不了眼前这件事时用它 —— 别硬来、也别自己编理由绕过硬边界，绕不过去。')
        + t('只能往上走一格（问答 0 → 执行 1 → 自主 2 → 创造 3），不许跳级；往下降了不用申请，自己降。')
        + t('它会卡着等你：卡片摆到界面上，这一轮停在这次调用里；用户点了档位当场生效、结果直接回到你手上。卡片计时 120 秒 —— 没人点也算接受，所以不用等、也不用替用户猜。'),
      {
        mode: { type: 'string', enum: ['auto', 'create', 'chat', 'exec'], description: t('目标档：create=创造（改 ensoul 自己）、auto=自主（工作区满权）、exec=执行（只做点名的事）、chat=问答（只出话）') },
        reason: { type: 'string', description: t('可选：一句话为什么（只进动作记录，不上卡片）') },
        cost: { type: 'string', description: t('可选：一句话代价（只进动作记录，不上卡片）') },
      },
      ['mode'],
    ),
    /**
     * 下一轮闸：把“要等下一轮才生效”的东西现在重算一遍。
     *
     * 什么在等：工具表（插件刚装的 / 刚授权的）、技能清单、工作模式规矩、面板上下文。
     * 它们本来都是 `doSend` 开头算一次就定死，靠用户再发一句才刷新 —— 而 `runAgent`
     * 每一步都是一次新请求，本来就能带上新东西，卡住的只是那几个闭包。
     *
     * 所以这不是“重开一轮”，是**让本轮的下一次请求看见新现状**：调它 → 重算 →
     * 差异写进历史 → 下一步请求自然带上。没变化时它会如实说“没变化”，不要反复调。
     */
    spec(
      'refresh_turn',
      t('把“本来要等下一轮才生效”的东西现在重算一遍：工具表（刚装的插件 / 刚授权的）、技能清单、工作模式规矩、面板上下文。')
        + t('只在**真变了**的时候用 —— 同一轮攒过好几次也不会有新东西，它会告诉你“没变化”。')
        + t('典型场景：刚写完一个插件 / 改完一条提示词 / 刚提权成功，接下来就要用到它。'),
      {},
      [],
    ),
  ];
  if (level === 'read') return [...base, ...pluginSpecs];

  const write = [
    ...base,
    ...pluginSpecs,
    spec(
      'write_file',
      t('把内容写入工作区里的文件（整份覆盖）。新建文件也用这个，缺的父目录会自动建出来。已有文件先 read_file；遇到 FILE_CONFLICT 时重读当前版本，不重复旧覆盖。')
        + t('只改几行别用它 —— 整份重写又贵又容易把别处改坏，那种情况用 edit。'),
      { path: { type: 'string' }, content: { type: 'string' } },
      ['path', 'content'],
    ),
    spec(
      'edit',
      t('把文件里的一段原文换成新的一段 —— 改代码默认就该用它。')
        + t('old_string 必须是文件里**原样**存在的一段（含缩进），大文件里最好带上前后几行，保证它只出现一次。')
        + t('出现多次时会拒绝执行，那时要么把 old_string 写得更长更唯一，要么明确加 replace_all。'),
      {
        path: { type: 'string' },
        old_string: { type: 'string', description: t('要被替换掉的原文，必须与文件里一模一样') },
        new_string: { type: 'string', description: t('换成什么。传空串就是删掉这一段') },
        replace_all: { type: 'boolean', description: t('原文出现多次时是否全部替换。默认 false') },
      },
      ['path', 'old_string', 'new_string'],
    ),
    spec(
      'component_declare',
      t('用户明确要将面板保存为可复用组件时调用。组件永久保存在组件区及设置中。省略 panelId 表示当前面板；仅改标题走面板改写提案。'),
      {
        name: { type: 'string', description: t('声明名 —— 这个组件就叫这个名字（例：godot）') },
        panelId: { type: 'string', description: t('给哪块面板声明；不写就是当前这块') },
      },
      ['name'],
    ),
    spec(
      'component_clone',
      t('照一条组件**克隆出一块新的** —— 同一个案例的另一个实例：新面板、新对话线程，已经开在布局里，')
        + t('两份从此各聊各的。用它来"实例化很多个"（比如同一套做法的第二个、第三个）。')
        + t('原件一个字节不动。id 给面板 id（拿不准就先看 设置 → 组件 里那一列）。'),
      { id: { type: 'string', description: t('要克隆哪一条组件：面板 id') } },
      ['id'],
    ),
    spec(
      'component_remove',
      t('撤销一条组件声明（连它那份本体记录一起删，撤了之后这块面板就只是普通面板了）。key 给声明名或面板 id。'),
      { key: { type: 'string', description: t('声明名或面板 id') } },
      ['key'],
    ),
  ];
  if (level === 'write') return write;

  return [
    ...write,
    spec(
      'run_command',
      t('在工作区目录下执行一条命令（测试、git、跑脚本等），返回输出。不要跑交互式命令。')
        + t('注意：构建用 build_project、重启用 restart_project、读文件用 read_file —— 这三件事不要拿它代替。'),
      {
        command: { type: 'string' },
        workdir: { type: 'string', description: t('执行命令的子目录（相对工作区路径）。不传默认在工作区根目录') },
      },
      ['command'],
    ),
    spec(
      'build_project',
      t('只构建，不碰进程：编译源码、产出可运行的东西，返回完整构建输出。改完代码先用它确认能编译过。'),
      {},
      [],
    ),
    spec(
      'start_project',
      t('启动这个项目；如果源码比产物新，会先自动构建。已经在跑就不重复启动。可选传 command 覆盖启动命令。'),
      { command: { type: 'string' } },
      [],
    ),
    spec('stop_project', t('停掉这个项目正在跑的实例。'), {}, []),
    spec(
      'project_status',
      t('看项目现在的状态：跑没跑、用的哪条启动命令、什么时候起的、产物要不要重建、最近输出。'),
      {},
      [],
      { parallelSafe: true },
    ),
    spec(
      'restart_project',
      t('重启这个项目：先重新构建，构建通过再停掉旧实例、拉起新的（改完代码用它让改动生效）。构建失败会把输出原样给你，项目不会重启。可选传 command 覆盖启动命令。'),
      { command: { type: 'string' } },
      [],
    ),
  ];
}

/**
 * 这次调用里"要交给 shell 跑的那条命令"是哪个参数 —— 没有就返回空串。
 *
 * 为什么单独抽一个函数：**同一个坑不止一条路**。`run_command` 的 `command` 与
 * 插件的 `job_start`（plugins/jobs/index.js:159）`command` 都是
 * `spawn(x, { shell: true })`；将来再有插件加"跑个命令"的工具，只要把名字加进来
 * 就能共用同一道闸，而不是各自再抄一遍判断。
 */
function shellCommandOf(name: string, args: any): string {
  if (name === 'run_command' || name === 'job_start') return String(args?.command ?? '');
  return '';
}

/**
 * cmd.exe 会将双引号外的 `>` 解释为输出重定向，可能把 JavaScript
 * 箭头表达式的后半截当成输出文件名。单引号在 cmd.exe 中不保护重定向符。
 * 例如，`node -e console.log([1].map(v=>v))` 需要用双引号包裹代码。
 *
 * ── 判据 ────────────────────────────────────────────────────────────
 *
 * 两个形态，判据都只认**引号外**的 `>`（`bare` 是脱掉双引号内容之后的命令）：
 *
 *   一、`=>` 且 `>` 在引号外 —— 箭头里的 `>` 被当成重定向。
 *       **故意不拦所有 `>`**：`ls > out.txt`、`npm run build > build.log 2>&1`
 *       是正当重定向，拦了就是误伤。
 *
 *   二、`> $名` 那一族 —— PowerShell 写法误用在 cmd 里（`$null` / `$env:X`）。
 *       cmd.exe 会将 `2>$null` 解释为写入名为 `$null` 的文件，退出码仍可能是 0。
 *       判据是「`>` 后面紧跟 `$名字`」，所以 `>nul`、`2>nul`、`>nul 2>&1`、
 *       `> out.txt`（`$` 不出现在 `>` 后面）一律放行；`powershell -Command "… 2>$null"`
 *       因为 `$null` 落在双引号里，也被 `bare` 脱掉 → 放行。不误伤才是能拦住的前提。
 */
function windowsShellTrap(command: string): string | null {
  if (process.platform !== 'win32') return null;
  const cmd = String(command || '');
  /*
   * 只脱**双引号**里的内容 —— cmd.exe 只认双引号。
   * 单引号在 cmd 里是普通字符，`'…=>…>'` 里的 `>` 照样会被吃掉（实测留下 `1))'`）。
   *
   * 两个形态共用这一份 `bare`：形态一看 `>` 在不在引号外，形态二看 `>` 后面跟的是不是 `$`。
   */
  const bare = cmd.replace(/"[^"]*"/g, '""');

  // ── 形态一：`=>` 里那个 `>` 被当成重定向 ─────────────────────────────
  if (cmd.includes('=>') && bare.indexOf('>') >= 0) {
    const line = cmd.split(/\r?\n/).find((l) => l.includes('=>')) || cmd;
    return [
      t('**命令未执行**。该写法会生成非预期文件。'),
      '',
      t('Windows 上命令是交给 cmd.exe 跑的，而 `=>` 里的那个 `>` 会被当成**输出重定向**：'),
      '```',
      line.length > 160 ? `${line.slice(0, 160)}…` : line,
      '```',
      t('cmd 会将 `>` 解释为重定向，并用后续内容作为输出文件名。'),
      '',
      t('改法（任选一种）：'),
      t('1. 把整段代码用**双引号**包起来 —— **只有双引号管用**，单引号在 cmd 里不算引号：`node -e "…=>…"`；'),
      t('2. 把代码先落进一个临时脚本再跑（`.ensoul/tmp/` 下），`node .ensoul/tmp/x.js`；'),
      t('3. 就别跑命令了：要看/改文件直接用 read_file / grep / edit。'),
    ].join('\n');
  }

  // ── 形态二：PowerShell 的 `$null` / `$env:X` 被当成「丢弃输出」写进 cmd ──
  if (/>\s*\$[A-Za-z_]/i.test(bare)) {
    const line = cmd.split(/\r?\n/).find((l) => />\s*\$[A-Za-z_]/i.test(l)) || cmd;
    return [
      t('**这一手没有执行** —— cmd.exe 里没有 `$null` 这东西，它只会变成一个文件。'),
      '',
      t('命令是交给 cmd.exe 跑的：`$` 不是变量前缀，`>` 后面那串只会被当成**输出文件名**：'),
      '```',
      line.length > 160 ? `${line.slice(0, 160)}…` : line,
      '```',
      t('该命令会创建名为 `$null` 的文件，遇到这种重定向时退出码仍可能是 0。'),
      '',
      t('改法（任选一种）：'),
      t('1. 真要丢弃输出用 `nul` 不是 `$null`：`>nul`（丢 stdout）、`2>nul`（丢 stderr）、`>nul 2>&1`（两个都丢）；'),
      t('2. 要用 PowerShell 的 `$null` 就整段交给它：`powershell -Command "… 2>$null"`（`2>$null` 必须落在双引号里）；'),
      t('3. 只是想看退出码 / 压输出，用 `if errorlevel 1` 或命令自己的参数（`--quiet`、`-s`），别绕重定向。'),
    ].join('\n');
  }

  return null;
}

/**
 * 命令跑挂了之后，把 cmd.exe 那几句"看不懂外人"的报错翻成**下一步该干什么**。
 *
 * 只在错误串确实命中时追加，不改原样报错（原样报错是取证材料，不许洗掉）。
 * 覆盖的是 runtime 现场里最常见的三条：Unix-only 命令、`ls`/`cat`、`findstr` 参数。
 */
function withShellHint(command: string, message: string): string {
  const msg = String(message || '');
  const cmd = String(command || '');
  if (process.platform !== 'win32') return msg;

  // 1. 'head' is not recognized … / 'ls' is not recognized …
  const notFound = /'([^']+)' is not recognized as an internal or external command/i.exec(msg);
  if (notFound) {
    const name = notFound[1].toLowerCase();
    /** Unix 命令 → Windows 等价物。只列现场真的踩过的，别堆一本手册 */
    const MAP: Record<string, string> = {
      head: '没有 head。要么用 `node -e "…"` 只取前 N 行，要么用 PowerShell：`powershell -Command "Get-Content x | Select-Object -First 20"`。只读文件的话 read_file 直接带 limit 更省事。',
      tail: '没有 tail。读日志用 read_logs（它就是干这个的）；要读文件尾部就 read_file 带 offset。',
      ls: '没有 ls。用 `dir`（Windows 原生）；列目录更推荐 list_dir / glob 这两个工具。',
      cat: '没有 cat。读文件用 read_file，别拼命令。',
      grep: '没有 grep。用 findstr（参数写法和 grep 不同）或者直接用 grep 工具 —— 后者支持正则、带上下文，比拼命令稳。',
      sed: '没有 sed。这类原地改文本请用 edit 工具（有留底、有校验），别用 sed 管道。',
      awk: '没有 awk。要处理文本就用 node -e 或 python，别在 cmd 里拼。',
      which: '没有 which。用 `where <名>`；或者干脆别查 —— 工具跑一次就知道在不在。',
      rm: '没有 rm。Windows 是 `del` / `rmdir /s /q`；但删东西请先确认这是用户明说过的。',
      cp: '没有 cp。Windows 是 `copy` / `xcopy`。',
      mv: '没有 mv。Windows 是 `move`。',
      touch: '没有 touch。要建空文件用 write_file。',
      pwd: '没有 pwd。用 `cd`（不带参数会打印当前目录）。',
      find: '没有 find（那是 Unix 的）。用 `where` 或 `dir /s /b 名字`；找文件更推荐 glob 工具。',
    };
    const hint = MAP[name];
    if (hint) {
      return [
        msg,
        '',
        t('（这台机器是 Windows，命令走 cmd.exe —— 没有 `{c}`。）', { c: name }),
        hint,
      ].join('\n');
    }
    return [
      msg,
      '',
      t('（这台机器是 Windows，命令走 cmd.exe。`{c}` 不在 PATH 上：要么没装，要么它在 WSL / Git Bash 里。别原地重试同一个命令名。）', { c: name }),
    ].join('\n');
  }

  // 2. FINDSTR: Cannot open xxx —— 多半是把 grep 的 -r / -n 之类参数照搬过来了
  if (/FINDSTR: Cannot open/i.test(msg)) {
    return [
      msg,
      '',
      t('（`findstr` 的参数写法和 grep **不一样**：它没有 `-r`，正则要用 `/R`。'
        + '这种活直接用 grep 工具更省事 —— 支持正则、带文件名过滤、还不会把参数当成文件。）'),
    ].join('\n');
  }

  // 3. 别的 Unix 语法残留（&& 链里混着 Unix 重定向之类）——只提一句，不改判断
  const UNIX_REDIRECT = new RegExp('(^|\\s)(/dev/null|/dev/stdout|2>&1)(\\s|$)');
  if (/The system cannot find the path specified/i.test(msg) && UNIX_REDIRECT.test(cmd)) {
    return [
      msg,
      '',
      t('（命令里有 Unix 的 `/dev/null` 之类路径。Windows 上丢弃输出用 `> nul`；'
        + '不过多数情况下你真正想要的是不要跑这条命令，而是换一个工具。）'),
    ].join('\n');
  }
  return msg;
}

function runCommand(command: string, workdir?: string, signal?: AbortSignal): Promise<string> {
  const root = workspaceRoot();
  let cwd: string | undefined = root || undefined;
  if (workdir) {
    cwd = root ? path.resolve(root, workdir) : path.resolve(workdir);
  }
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32' });
    let output = '';
    let failure: Error | undefined;
    const append = (chunk: Buffer) => {
      if (failure) return;
      output += String(chunk);
      if (output.length > 4 * 1024 * 1024) {
        // 从前这里只留开头 20000 字 —— 而报错、调用栈、退出码都在**末尾**。
        // 现在统一走 clipOutput：头尾都留，中间那句说明省了多少。
        failure = new Error('命令输出超过 4MB，已停止');
        output = clipOutput(output, 20_000);
        killProcessTree(child);
      }
    };
    const abort = () => killProcessTree(child);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { failure = new Error('命令执行超时'); abort(); }, 120_000);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error) => { cleanup(); reject(error); });
    child.on('close', (code) => {
      cleanup();
      if (signal?.aborted) { reject(signal.reason); return; }
      if (failure) { reject(failure); return; }
      const result = `${output.trim()}${code ? `\n（退出码 ${code}）` : ''}` || t('（没有输出）');
      if (code) reject(new Error(withShellHint(command, result)));
      else resolve(result);
    });
  });
}

/**
 * 搜索的硬预算。
 *
 * 为什么必须有：工作区根上挂着几十个项目（实测一个 20 万文件的目录），
 * 而以前这里是**同步**遍历 —— 一次根目录搜索会把 Electron 主进程按住几十秒
 * 到几分钟：界面不动、点停止也没反应、正在跑的接口调用被拖死。
 * 现在三个上限一起管（文件数 / 字节数 / 时间），到点就收手，
 * 并且**明确告诉调用方结果被截断了**，不能悄悄返回一句"没找到"。
 */
const SEARCH_FILES = 4000;
const SEARCH_BYTES = 24 * 1024 * 1024;
const SEARCH_MS = 6000;
const SEARCH_HITS = 60;

/**
 * 搜索类工具（search / grep / glob）的**起点与边界**。
 *
 * 抽出来的原因：这三个函数原来各自写着同一句 `root = workspaceRoot(); base = path.resolve(...)`
 * 加一句越界判断，三份拷贝。而创造模式要把边界从"工作区"扩到"工作区 + 这份软件自己的源码树"
 * —— 改三处、漏一处，症状是"某个搜索工具忽然不认源码树"，很难联想到这里。
 *
 * 返回字符串 = 直接当结果交回去（越界或没有根）；返回对象 = 照它走。
 * `root` 是**匹配到的那个根**，里面所有相对路径都按它换算，报给模型的路径才对得上。
 */
function resolveScope(scope = '.'): { base: string; root: string } | string {
  const ws = workspaceRoot();
  const raw = String(scope || '.').trim() || '.';
  const creative = isCreative();
  const self = creative ? selfRoot() : '';

  // 绝对路径：只有创造模式下才可能落在源码树里（工作区内也照旧可用）
  const asAbs = path.isAbsolute(raw) ? path.resolve(raw) : '';
  if (asAbs) {
    const pick = [ws, self].find((dir) => {
      if (!dir) return false;
      const a = process.platform === 'win32' ? asAbs.toLowerCase() : asAbs;
      const b = process.platform === 'win32' ? dir.toLowerCase() : dir;
      return a === b || a.startsWith(b + path.sep);
    });
    if (pick) return { base: asAbs, root: pick };
    return creative && self
      ? `越出创造模式的边界：${raw}（能搜的是工作区，以及这份软件自己的源码树 ${self}）`
      : `越出工作区：${raw}`;
  }

  // 相对路径：先按工作区；工作区里没有这一条而源码树里有，就落到源码树 ——
  // 创造模式下模型常说"src/main/agent.ts"，那个路径只存在于源码树里。
  if (!ws && !self) return t('还没选工作区：点左上角「选工作区」挑一个目录');
  const inWs = ws ? path.resolve(ws, raw) : '';
  if (inWs && (inWs === ws || inWs.startsWith(ws + path.sep))) {
    // 工作区的边界内：如果这一条实际不存在、而源码树里正好有同名的一条，走源码树
    if (self && inWs !== ws && !fs.existsSync(inWs)) {
      const inSelf = path.resolve(self, raw);
      if ((inSelf === self || inSelf.startsWith(self + path.sep)) && fs.existsSync(inSelf)) {
        return { base: inSelf, root: self };
      }
    }
    return { base: inWs, root: ws };
  }
  if (self) {
    const inSelf = path.resolve(self, raw);
    if (inSelf === self || inSelf.startsWith(self + path.sep)) return { base: inSelf, root: self };
  }
  return `越出工作区：${raw}`;
}

/**
 * "遍历工作区"类工具（search / grep / glob）的**并发闸**：同时最多 2 个在跑。
 *
 * 为什么不是能跑多少跑多少：多个会话同时开工时（实测一次 6 个），每个 search/grep/glob
 * 都可能把 24MB 的读取上限吃满 —— 峰值就是几十 MB/s 的随机读。单看某一个不算慢，可这台
 * 机器上还有一堆同步读写（插件状态存盘、面板广播、护栏快照）排在同一个盘后面，于是界面
 * 就"隔一会儿卡一下"。排队把峰值 IO 压下去，每个工具只是晚一点返回，总吞吐反而更稳。
 */
const WALK_LIMIT = 2;
let walkActive = 0;
const walkWaiters: Array<() => void> = [];

async function withWalkSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (walkActive >= WALK_LIMIT) {
    await new Promise<void>((resolve) => walkWaiters.push(resolve));
  } else {
    walkActive += 1;
  }
  try {
    return await fn();
  } finally {
    const next = walkWaiters.shift();
    if (next) next(); // 名额直接交给下一个等着的，不空转
    else walkActive -= 1;
  }
}

/** 简单搜索：先按文件名，再按内容。范围由调用方给（不给就是工作区根） */
async function searchWorkspace(keyword: string, scope = '.'): Promise<string> {
  const scopeAt = resolveScope(scope);
  if (typeof scopeAt === 'string') return scopeAt;
  const { base, root } = scopeAt;
  if (!keyword) return t('（没给关键词）');

  const skip = new Set([
    'node_modules', '.git', '__pycache__', 'dist', '.venv', 'venv', '.next',
    // 备份 / 缓存 / 构建产物 / 编辑器目录：文件多、内容重复，搜出来全是噪音
    '.ensoul', '.cache', '.idea', '.vscode', 'build', 'out', 'target',
    'vendor', 'coverage', 'tmp', 'temp', 'logs', '__snapshots__',
  ]);
  const hits: string[] = [];
  const t0 = Date.now();
  const lower = keyword.toLowerCase();
  let files = 0;
  let bytes = 0;
  let big = 0;
  let cut = '';

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (cut || depth > 6 || hits.length >= SEARCH_HITS) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return; // 读不了的目录就跳过
    }
    for (const e of entries) {
      if (cut) return;
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (e.name.toLowerCase().includes(lower)) {
        hits.push(`文件名命中：${rel}`);
        if (hits.length >= SEARCH_HITS) cut = `命中已经够 ${SEARCH_HITS} 条了`;
        continue;
      }
      if (files >= SEARCH_FILES) { cut = `已经看了 ${SEARCH_FILES} 个文件`; return; }
      if (bytes >= SEARCH_BYTES) { cut = `已经读满 ${Math.round(SEARCH_BYTES / 1024 / 1024)} MB`; return; }
      if (Date.now() - t0 > SEARCH_MS) { cut = `已经跑了 ${Math.round(SEARCH_MS / 1000)} 秒`; return; }
      try {
        const st = await fs.promises.stat(full);
        if (st.size > 400_000) {
          big += 1;
          continue;
        }
        files += 1;
        bytes += st.size;
        // 每读一批就让出主线程一次 —— 这是"界面不卡"的关键。
        // 全是同步 IO 的话，主进程会一直憋在这一次搜索里，窗口整个冻住。
        if (files % 32 === 0) await new Promise((r) => setImmediate(r));
        const text = await fs.promises.readFile(full, 'utf8');
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < SEARCH_HITS; i += 1) {
          if (lines[i].toLowerCase().includes(lower)) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
        }
      } catch {
        /* 二进制或读不了就跳过 */
      }
    }
  };

  await walk(base, 0);

  const head =
    `（在 ${scope || '.'} 里搜「${keyword}」：看了 ${files} 个文件 / ${Math.round(bytes / 1024)} KB` +
    `${big ? `，跳过 ${big} 个大文件` : ''}）`;
  const body = hits.length ? hits.join('\n') : '没找到';
  const tail = cut ? `\n…${cut}就收手了，**结果不完整**。把 path 缩小到一个子目录再搜一次。` : '';
  return `${head}\n${body}${tail}`;
}

// 将简单 glob 模式转换为正则表达式
function globToRegex(glob: string): RegExp {
  const g = glob.trim().replace(/\\/g, '/');
  let regStr = '^';
  let i = 0;
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          regStr += '(?:.+/)?';
          i += 3;
          continue;
        } else {
          regStr += '.*';
          i += 2;
          continue;
        }
      } else {
        regStr += '[^/]*';
        i += 1;
        continue;
      }
    } else if (c === '?') {
      regStr += '[^/]';
      i += 1;
      continue;
    } else if (['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'].includes(c)) {
      regStr += '\\' + c;
      i += 1;
    } else {
      regStr += c;
      i += 1;
    }
  }
  regStr += '$';
  return new RegExp(regStr, 'i');
}

/**
 * grep: 正则或文本搜索，支持文件 include 过滤（如 *.ts,*.js）和子目录范围
 */
async function grepWorkspace(
  pattern: string,
  scope = '.',
  include?: string,
  caseSensitive = false,
  maxHits = 100,
): Promise<string> {
  const scopeAt = resolveScope(scope);
  if (typeof scopeAt === 'string') return scopeAt;
  const { base, root } = scopeAt;
  if (!pattern) return '（没给搜索表达式）';

  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
  } catch (e: any) {
    return `正则表达式不合法：${e?.message ?? e}`;
  }

  const includeFilters = include
    ? include
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(globToRegex)
    : null;

  const skip = new Set([
    'node_modules', '.git', '__pycache__', 'dist', '.venv', 'venv', '.next',
    '.ensoul', '.cache', '.idea', '.vscode', 'build', 'out', 'target',
    'vendor', 'coverage', 'tmp', 'temp', 'logs', '__snapshots__',
  ]);

  const hits: string[] = [];
  const limit = Math.max(1, Math.min(Number(maxHits) || 100, 300));
  const t0 = Date.now();
  let files = 0;
  let bytes = 0;
  let cut = '';

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (cut || depth > 8 || hits.length >= limit) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (cut) return;
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (includeFilters && !includeFilters.some((re) => re.test(e.name) || re.test(rel))) {
        continue;
      }
      files += 1;
      if (files >= 6000) { cut = '已检查达到 6000 个文件上限'; return; }
      if (Date.now() - t0 > 8000) { cut = '运行已达到 8 秒超时'; return; }
      try {
        const st = await fs.promises.stat(full);
        if (st.size > 500_000) continue;
        bytes += st.size;
        if (files % 32 === 0) await new Promise((r) => setImmediate(r));
        const text = await fs.promises.readFile(full, 'utf8');
        // 二进制忽略
        if (text.slice(0, 1000).includes('\0')) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < limit; i += 1) {
          regex.lastIndex = 0;
          if (regex.test(lines[i])) {
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        }
      } catch {
        /* 读取失败跳过 */
      }
    }
  };

  await walk(base, 0);

  const head = `（在 ${scope || '.'} 里匹配「${pattern}」${include ? `，限定 ${include}` : ''}：扫描了 ${files} 个文件 / ${Math.round(bytes / 1024)} KB）`;
  const body = hits.length ? hits.join('\r\n') : '没找到匹配内容';
  const tail = cut ? `\r\n…${cut}就收手了，结果不完整。请缩小 path 范围或使用 include 过滤文件。` : '';
  return `${head}\r\n${body}${tail}`;
}

/**
 * glob: 快速匹配文件路径列表（支持 ** / * 通配符）
 */
async function globWorkspace(pattern: string, scope = '.', maxHits = 150): Promise<string> {
  const scopeAt = resolveScope(scope);
  if (typeof scopeAt === 'string') return scopeAt;
  const { base, root } = scopeAt;
  if (!pattern) return '（没给匹配模式）';

  const reg = globToRegex(pattern);
  const skip = new Set([
    'node_modules', '.git', '__pycache__', 'dist', '.venv', 'venv', '.next',
    '.ensoul', '.cache', '.idea', '.vscode', 'build', 'out', 'target',
  ]);
  const matched: string[] = [];
  const limit = Math.max(1, Math.min(Number(maxHits) || 150, 500));
  const t0 = Date.now();
  let count = 0;
  let cut = '';

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (cut || depth > 8 || matched.length >= limit) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (cut) return;
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const relFromScope = path.relative(base, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      count += 1;
      if (count >= 10000) { cut = '已遍历 10000 个文件上限'; return; }
      if (Date.now() - t0 > 6000) { cut = '遍历达到 6 秒超时'; return; }
      if (reg.test(e.name) || reg.test(rel) || reg.test(relFromScope)) {
        matched.push(rel);
      }
    }
  };

  await walk(base, 0);

  const head = `（匹配模式「${pattern}」，起点「${scope || '.'}」：遍历了 ${count} 个文件，命中 ${matched.length} 条）`;
  const body = matched.length ? matched.join('\r\n') : '（未匹配到符合条件的文件）';
  const tail = cut ? `\r\n…${cut}，结果可能不完整。` : '';
  return `${head}\r\n${body}${tail}`;
}

/**
 * read_image: 读取图片并输出信息，同时注入 [[see: 路径]] 让模型视觉通道感知
 *
 * 提供像素矩形时只将裁剪区域交给视觉通道，避免整图缩放丢失局部细节。
 */
async function readImageFile(filePath: string, crop?: { x: number; y: number; w: number; h: number }): Promise<string> {
  if (!filePath) return '请提供图片文件路径。';
  let abs = '';
  try {
    abs = path.isAbsolute(filePath) ? filePath : safePath(filePath);
  } catch (e: any) {
    return `路径无效或越界：${e?.message ?? e}`;
  }

  if (!fs.existsSync(abs)) {
    return `图片文件不存在：${filePath}`;
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch (e: any) {
    return `无法读取文件信息：${e?.message ?? e}`;
  }
  if (st.isDirectory()) {
    return `该路径是一个目录，不是图片文件：${filePath}`;
  }

  const ext = path.extname(abs).slice(1).toLowerCase();
  const validExts = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']);
  if (!validExts.has(ext)) {
    return `文件后缀 .${ext} 不是受支持的常见图片格式（支持 png, jpg, jpeg, webp, gif, bmp, avif）。`;
  }

  const sizeKb = Math.round(st.size / 1024);
  const rel = workspaceRoot() ? path.relative(workspaceRoot(), abs).split(path.sep).join('/') : filePath;

  // 原始尺寸：模型要量比例就得知道画布多大，不能只给个文件大小
  const dim = await imageSize(abs);
  const dimText = dim && dim.width ? `${dim.width}×${dim.height}px` : '尺寸未知';

  let sendPath = abs;
  let cropText = '';
  if (crop && Number(crop.w) > 0 && Number(crop.h) > 0) {
    const cropped = await cropImageForModel(abs, crop);
    if (cropped) {
      sendPath = cropped.path;
      cropText = `，裁剪区 x=${crop.x} y=${crop.y} w=${crop.w} h=${crop.h} → ${cropped.width}×${cropped.height}px`;
    } else {
      cropText = '（裁剪失败，改发整图）';
    }
  }

  // 通过 [[see: 路径]] 标记让宿主 chat-core 将图片打包成 Base64 视觉块送入大模型，同时给出文字摘要
  return [
    `已读取图片：${rel}（格式：${ext.toUpperCase()}，大小：${sizeKb} KB，画布 ${dimText}${cropText}）`,
    '图片已成功载入视觉通道，你可以直接查看并评估其视觉内容。',
    `[[see: ${sendPath}]]`,
  ].join('\r\n');
}

/** 构建/命令的输出可能很长，只留尾巴 —— 报错都在末尾 */
function tailOut(s: string, n = 4000): string {
  const t = (s || '').trim();
  if (!t) return '（没有输出）';
  return t.length > n ? `…（前面省略 ${t.length - n} 字）\n${t.slice(-n)}` : t;
}

/**
 * 工具结果的**落地**：太大的输出正文不再整段塞回上下文，而是写进工作区一个文件，
 * 只把开头、结尾和文件位置交给模型。
 *
 * 为什么：一次构建 / 一次全库搜索的输出动辄几万字，整段带回去就是几万 token，
 * 而真正要看的通常是**结尾那几行报错**和开头那句命令。落地之后模型需要哪一段就
 * read_file 带 offset/limit 去取 —— 花的是它真要看的那点钱。
 */
const SPILL_AT = 8_000;
const SPILL_HEAD = 3_000;
const SPILL_TAIL = 2_000;
/** 这几种同理：它们既不落地也不修剪，正文整份给（见下面 NO_SPILL 与 chat-core 的 KEEP_WHOLE） */
/**
 * 阈值必须**小于** pruneToolText 的 PRUNE_AT(8192)：这样"会被修剪"的那一档全部先被落地
 * 接走，落地后 head+tail+提示不到 5.2k 字，修剪就再也够不着它。
 *
 * 为什么从前会丢东西：两个阈值中间曾有 8192~20000 这么一段空白 —— 不长到触发落地，
 * 又长到会触发修剪，于是中间那一大段被悄悄掐掉，而 read_file 的 footer 还在说
 * "End of file"。现在落地是**唯一**那道闸，且落地的提示里带着可取回的文件路径。
 *
 * 这几种的输出是"就是要整份看"的：技能正文是**指令**（掐中间等于给半套流程），
 * 另外两个是结构化清单。它们既不落地也不修剪 —— 名字与 chat-core 的 KEEP_WHOLE 对齐，
 * 改一份记得改另一份。
 *
 * read_file **不在**这里了：它一屏最多 50KB（约一万七千字），从前既不落地、又被修剪，
 * 模型拿着头 4096 字、看着"读完了"的 footer，就把半份文件当全份用 —— 这是错的，不只是贵。
 */
const NO_SPILL = new Set(['use_skill', 'list_dir', 'describe_layout', 'tool_find']);

/**
 * read_file 的窗口参数（READ_LIMIT / READ_MAX_LINE_LENGTH / READ_MAX_BYTES）。
 * 这里是同步读整份再开窗，10MB 封顶。
 */
const READ_LIMIT = 2_000;
const READ_MAX_LINE = 2_000;
const READ_MAX_BYTES = 50 * 1024;
const READ_MAX_FILE = 10 * 1024 * 1024;

function spill(name: string, text: string, ctx: ToolContext | null, threshold = SPILL_AT, headLength = SPILL_HEAD, tailLength = SPILL_TAIL): string {
  const s = String(text ?? '');
  if (s.length <= threshold || NO_SPILL.has(name)) return s;
  // 落进**这个面板自己的目录**：里面装的是它跑过的命令的原始输出，
  // 混在一个平铺目录里，别的面板 list_dir 一下就能读到。
  const mine = panelSpaceDir(ctx?.panelId || '') || path.join('.ensoul', 'spill');
  const rel = path.join(mine, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}-${randomUUID()}.txt`);
  const head = s.slice(0, headLength);
  const tailPart = s.slice(-tailLength);
  const note =
    `\n\n…（中间 ${s.length - headLength - tailLength} 字没显示。完整输出 ${s.length} 字已存到 ` +
    `${rel.split(path.sep).join('/')}；要中间那一段就用 read_file 带 offset/limit 去读，别整份读）\n\n`;
  try {
    const abs = safePath(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, s, 'utf8');
  } catch (e: any) {
    // 落不下来也绝不能把"成功"变成"失败"：原样给开头和结尾，说明中间没了
    return `输出落盘失败：${e?.message ?? e}；中间内容未保存。\n\n${head}\n\n${tailPart}`;
  }
  return `${note.trim()}\n\n${head}\n\n${tailPart}`;
}

export function archiveToolResult(name: string, text: string, ctx: ToolContext | null): string {
  return spill(name, text, ctx, 1_200, 800, 400);
}

/**
 * ── 档位门禁 ────────────────────────────────────────────────────────────
 *
 * 四种工作模式**不只是提示词**：这里是硬的那一半 —— 越档的调用在执行入口当场失败。
 *
 * 为什么必须有它：提示词只能"劝"。模型想抄近路（在问答档里 write_file、在执行档里
 * restart_project）时，劝不劝得住全看运气；而权限这件事不该靠运气。
 * 所以档位表（shared/types 的 MODE_TIER）在这里被当成真正的开关用：
 * 每一档该拿到的能力，由 `requiredTierFor` 说清，比不上就拒。
 *
 * **拒的方式很重要**：不是冷冰冰一句"没权限"，而是告诉它**该申请哪一档**、
 * 用哪个工具申请 —— 否则模型只会换个工具再试一次，白烧一轮。
 */
const T0_TOOLS = new Set([
  // 只出话那一档唯一允许的：看、搜、查资料、问用户、申请换档、看布局
  'read_file', 'list_dir', 'search', 'grep', 'glob', 'read_image', 'read_logs',
  'use_skill', 'tool_find', 'tool_catalog', 'describe_layout', 'ask_user_question', 'todo_read', 'todo_write',
  'request_mode',
  // 重算本轮参考件：它不改任何东西，只把“已经变了的事实”拉到眼前 —— 哪一档都该能调
  'refresh_turn',
]);
const T1_TOOLS = new Set(['write_file', 'edit', 'build_project', 'run_command']);
const T2_TOOLS = new Set(['start_project', 'stop_project', 'restart_project']);
/**
 * 第 1 档（执行）里 `run_command` 允许跑，但**不许改环境**：装依赖、动包管理器、
 * 启停服务、破坏性 git 都算"这一档管不着的事"。判据只有这一处，改它就改这一处。
 */
const ENV_CHANGING_CMD = /\b(npm\s+(i|install|add)|pnpm\s+(i|install|add)|yarn\s+(add|install)|pnpm\s+add|pip\s+install|pip3\s+install|poetry\s+(add|install)|uv\s+(add|pip)|cargo\s+(add|install)|go\s+get|conda\s+(install|create)|winget\s+install|choco\s+install|scoop\s+install|apt(-get)?\s+install|brew\s+install)\b/i;

/** 这个工具**最少要第几档**才放行。 */
function requiredTierFor(name: string): number {
  if (T0_TOOLS.has(name)) return 0;
  if (T1_TOOLS.has(name)) return 1;
  if (T2_TOOLS.has(name)) return 2;
  /*
   * 插件工具：**按它自己声明的 level 折算**，不一律当自主档。
   *
   * 从前这里写死 return 2，后果是“问答档只能说话”这句话在插件工具上直接破了 ——
   * kb_read / history_search 这些 level: 'read' 的工具，在问答档里
   * 一调就撞门禁，模型只能绕回去说“我不能查”。而 level 本来就是插件自己声明的
   * 权限上限（toolsForAll 也靠它裁），门禁按同一个口径折算才不会自相矛盾。
   * 认不出来的（没注册、名字写错）仍然按自主档 —— 保守那一侧不能倒过来。
   */
  const pt = pluginTools.find((t) => t.spec?.name === name);
  const lv = pt?.spec?.level;
  if (lv === 'read') return 0;
  if (lv === 'write') return 1;
  return 2;
}

/**
 * 越档就返回一句话（它会成为工具结果），没越档返回 null。
 *
 * 两个例外要说清：
 *   · 用户**已经点过头**的那次调用（confirmed）不再过这道门 —— 门禁管的是模型自己伸手，
 *     用户亲手放行的那一手不在它的职责里；
 *   · **创造档也不放行的两件**（同档内的禁区）：凭据类文件、破坏性 git。它们不是"档位不够"，
 *     是"这一档也不许自己动手"，所以另有一道更细的判断（见 CREATES_FORBIDDEN）。
 */
function workModeGate(name: string, args: any, panelId?: string): string | null {
  const mode = modeOf(panelId);
  const tier = MODE_TIER[mode] ?? 2;
  const need = requiredTierFor(name);

  /** 这一档不许自己动的两件事：换档（只有用户能点）、以及档内的两条永久禁区 */
  const deny = (why: string, target: PanelMode) =>
    [
      t('**这一手没有执行**：{why}', { why }),
      t('要办这件事就申请：`request_mode({"mode":"{m}","reason":"为什么非得这一档","cost":"改哪几处、要不要重启、大概几步"})`，'
        + '用户点了才生效，这一轮原地等结果。', { m: target }),
      t('不申请也行 —— 那就按现在这一档把能做的做到位，别换个工具再试一次（换哪个都会撞在同一道墙上）。'),
    ].join('\n');

  /*
   * 自提档一律拦死（只能由用户在界面上点 / 或走 request_mode 等用户点）；
   * **自己降权放行** —— “往下降了不用申请”是这一套的规矩，如果不给降的通道，
   * 那句话就是空的（模型只能靠用户手动点回去）。
   */
  if (name === 'set_panel_mode') {
    const want = String(args?.mode ?? '').trim() as PanelMode;
    const wantTier = MODE_TIER[want];
    if (wantTier === undefined)
      return t('没有这一档：{m}。可选的是 chat（问答 0）/ exec（执行 1）/ auto（自主 2）/ create（创造 3）。', { m: want || '（空）' });
    if (wantTier >= tier)
      return t('**换档只能由用户点**：`set_panel_mode` 是内部收尾件，模型不许用它往上升。要提权就用 request_mode 申请。');
    // 降权：直接放行（不必也去比 requiredTierFor —— 那一格比的是"这个工具要多高才配调"，
    // 而这里比的是"这个动作的方向"，两件事。）
    return null;
  }

  // 执行档（第 1 档）：命令能跑，但改环境的那些不行
  if (mode === 'exec' && name === 'run_command' && ENV_CHANGING_CMD.test(String(args?.command ?? '')))
    return deny(t('「执行」档能跑与任务直接相关的命令，但**不许改环境**（装依赖、动包管理器都在这一档之外）。'), 'auto');

  if (need <= tier) {
    // 档内两条永久禁区（**每一档都算**，不只是创造档）：不问就改凭据 / 不问就推仓库。
    // 凭据这条 write_file 和 edit 都要查 —— 只看 write_file 等于给 edit 留个后门，
    // 而“改一行 key”恰恰是最常用、最无声的那种改法。
    if ((name === 'write_file' || name === 'edit') && looksLikeSecret(String(args?.path ?? '')))
      return t('凭据类文件不许自动改（哪一档都一样）：{p}。要动它，先把改法说清、等用户亲手点头。', { p: String(args?.path ?? '') });
    if (name === 'run_command' && isDestructiveGit(String(args?.command ?? '')))
      return t('破坏性 git 不自动跑（{c}）：push / reset --hard / push --force 只在你明点过的时候做。', { c: String(args?.command ?? '') });
    return null;
  }

  const higher = (Object.keys(MODE_TIER) as PanelMode[]).find((m) => MODE_TIER[m] === need) ?? 'auto';
  return [
    t('**越档了，这一手没有执行**：现在是「{now}」（第 {tier} 档），`{tool}` 至少要「{want}」（第 {need} 档）。', {
      now: MODE_NAME[mode] ?? '自主', tier, tool: name, want: MODE_NAME[higher] ?? '自主', need,
    }),
    t('要办这件事就申请：`request_mode({"mode":"{m}","reason":"为什么非得这一档","cost":"改哪几处、要不要重启、大概几步"})`，'
      + '用户点了才生效，这一轮原地等结果。', { m: higher }),
    t('不申请也行 —— 那就按现在这一档把能做的做到位，别换个工具再试一次（换哪个都会撞在同一道墙上）。'),
  ].join('\n');
}

/**
 * 凭据类文件：这一档也不许不问就改。
 *
 * **按路径整串匹配是不对的**：`plugins/secret-guard/index.js` 这种插件源码、
 * 文档里写着 secret 的 .md，都会被当成凭据文件，于是拦住了"修这个护栏自己"
 * 这类正常改动 —— 踩过一次：想改 secret-guard 的打码逻辑，被它自己的护栏挡在门外。
 *
 * 所以分两步：源码类文件先摘出来（只有本身就是凭据容器的 *.json 才算凭据），
 * 剩下的才按关键词认。
 */
function looksLikeSecret(p: string): boolean {
  const s = p.toLowerCase().replace(/\\/g, '/');
  // 源码 / 文档 / 样式：里面出现 secret、token 这些词是**写代码**，不是存钥匙
  if (/\.(ts|tsx|js|jsx|mjs|cjs|md|css|scss|less|html|vue|svelte)$/.test(s)) {
    // 例外：这些 json 名字本身就是凭据容器，哪怕带 .json 后缀也照拦
    return false;
  }
  if (/\.json$/.test(s)) return /(^|\/)(keys?|mcp|credentials?|secrets?|providers?)\.json$/.test(s);
  return /credential|provider|secret|\btoken|apikey|api_key|\.env\b|mcp\.json|keys?\.json|\.pem$|\.key$|id_rsa|id_ed25519/.test(s);
}

/** 破坏性 git —— 只在用户明点过的时候跑 */
function isDestructiveGit(cmd: string): boolean {
  const s = cmd.toLowerCase();
  if (!/\bgit\b/.test(s)) return false;
  return /\bpush\b|\breset\s+--hard\b|\bclean\s+-[a-z]*f|\bbranch\s+-D\b/.test(s);
}


/**
 * 工具的唯一入口。
 *
 * 三层：真正干活（出错往外抛）→ 统一收场（错误也变成一句能读懂的话交给模型）
 * → 插件加工（`onAfterTool`，能改写结果）→ 落地（太大的输出写文件，只把头尾和位置交回去）。
 *
 * 在这之前先过一次插件钩子（`onBeforeTool`）：它能把这次调用拦下来，
 * 换一句话当结果交给模型。重启用的是这条路 —— 见 plugins/restart-approval。
 * 一个插件钩子出错不许拦住工具本身：它的活是"多一道意见"，不是"卡住别人"。
 */
export async function runTool(name: string, args: any, ctx: ToolContext | null = null): Promise<string> {
  return (await invokeTool(name, args, ctx, 'model')).output;
}

export type MentionToolResult =
  | { kind: 'blocked'; output: string }
  | { kind: 'executed' | 'failed'; output: string; receipt: string };

type ToolInvocation = 'model' | 'confirmed' | 'user-mention';

export function runMentionTool(
  name: 'dispatch' | 'subagent_run', args: unknown, ctx: ToolContext, userInitiated: boolean,
): Promise<MentionToolResult> {
  return invokeTool(name, args, ctx, userInitiated ? 'user-mention' : 'model');
}

/**
 * 「同一个调用连错两次就停」闸。
 *
 * 同一工具以相同参数失败两次后，拦截第三次调用。插件内部错误
 * 往往与参数无关，继续重试会阻塞当前任务。
 */
const FAILURE_PREFIX = /^(没成：|工具执行失败：|越出工作区|越档了|工具 .* 没有执行|别硬来)/;
const repeatCalls = new Map<string, { key: string; fails: number }>();

function repeatKey(name: string, args: any): string {
  let body = '';
  try {
    body = JSON.stringify(args ?? {});
  } catch {
    body = '';
  }
  // 全串过一遍 FNV：参数只差后面几个字也算"不同调用"，不能只看前几百字
  let h = 2166136261;
  for (let i = 0; i < body.length; i += 1) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${name}|${body.length}|${(h >>> 0).toString(16)}`;
}

function repeatBlocked(panelId: string, name: string, args: any): string | null {
  const st = repeatCalls.get(panelId);
  if (!st || st.key !== repeatKey(name, args) || st.fails < 2) return null;
  return t(
    '⛔ 这次调用和前面已经失败两次的那次**一模一样**，不再执行：同参数重试不会改变结果。'
    + '先换做法（换工具 / 换参数 / 查根因）或者停下来把阻塞点告诉用户。',
  );
}

function noteRepeatResult(panelId: string, name: string, args: any, ok: boolean) {
  if (ok) {
    repeatCalls.delete(panelId);
    return;
  }
  const key = repeatKey(name, args);
  const st = repeatCalls.get(panelId);
  if (st && st.key === key) st.fails += 1;
  else repeatCalls.set(panelId, { key, fails: 1 });
}

async function invokeTool(name: string, args: any, ctx: ToolContext | null, source: ToolInvocation): Promise<MentionToolResult> {
  const confirmed = source === 'confirmed';
  // 显式点名仅放行本次转交的档位检查，仍由常规插件钩子约束。
  const userMention = source === 'user-mention' && (name === 'dispatch' || name === 'subagent_run');
  const toolCallId = 'tool-' + randomUUID();
  const callCtx = ctx ? { ...ctx, toolCallId } : null;
  const beforeHooks = [...beforeTool], afterHooks = [...afterTool];
  const call = { id: toolCallId, name, panelId: ctx?.panelId || '', hooks: [...fileWrite] };
  // 整个这一趟（含 before / after 钩子、真正干活、落盘）都贴着这个会话跑 ——
  // fsapi 靠它知道"这一手读写是在替谁做"，完全权限才按会话算得准（见 fsapi 的 isUnconfined）。
  return fileWrites.withCall(call, () => runAsPanel(ctx?.panelId ?? '', async () => {
    /**
     * **参数里的存档标记先还原成原文**（见 args-ref.ts）。
     *
     * 必须放在 runAsPanel 里面：还原要读磁盘，而 safePath 的边界判定靠这里建立的
     * 会话身份（isUnconfined / isCreative）。放在外面时身份还没建立，完全权限也按
     * 最严的算 —— 绝对路径的原文会被判越界、被 catch 吞掉，于是"还原失败"。
     */
    const refx = resolveArgRefs(args, { panelId: ctx?.panelId ?? '' });
    const a = refx.value;
    const refNote = argRefWarning(refx.report);
    try {
      ctx?.signal?.throwIfAborted();
      if (!confirmed && !userMention) {
        const denied = workModeGate(name, a, ctx?.panelId);
        if (denied) return { kind: 'blocked', output: denied };
      }
      if (['write_file', 'edit', 'restore_backup'].includes(name) && typeof a?.path === 'string' && a.path) fileWrites.acquire(safePath(a.path));
      for (const hook of confirmed ? [] : beforeHooks) {
        try {
          const blocked = await hook({ name, args: a, ctx: callCtx, toolCallId });
          if (typeof blocked === 'string') return { kind: 'blocked', output: blocked };
        } catch (e: any) {
          console.error('[插件钩子 onBeforeTool] 出错：', e?.message ?? e);
        }
      }
      ctx?.signal?.throwIfAborted();
      /*
       * cmd.exe 陷阱：**凡是要交给 shell 跑的命令，都在这一道闸上过一遍**。
       *
       * 放在这里而不是 run_command 的分支里，是因为同一个坑不止一条路：
       * `run_command` 和插件的 `job_start`（plugins/jobs/index.js:159）都是
       * `spawn(command, { shell: true })` —— 只在前者设卡，后者照样能在工作区里
       * 造出 `$null` 这种文件。判据本身见 windowsShellTrap 的注释；
       * 这里只负责"哪些参数是命令"这一件事。
       */
      const shellCmd = shellCommandOf(name, a);
      if (shellCmd) {
        const trap = windowsShellTrap(shellCmd);
        if (trap) return { kind: 'blocked', output: trap };
      }
      // 同参数同失败已经两次 → 第三次不执行，直接把"换做法"交回模型
      const blockedAgain = repeatBlocked(ctx?.panelId ?? '', name, a);
      if (blockedAgain) return { kind: 'blocked', output: blockedAgain };
      const result = await execTool(name, a, callCtx, toolCallId, afterHooks);
      return refNote ? { ...result, output: result.output + refNote } : result;
    } catch (error) {
      if (error instanceof FileConflict) return { kind: 'blocked', output: error.result() };
      throw error;
    } finally { fileWrites.release(toolCallId); }
  }, ctx?.signal));
}

/**
 * 用户点过头之后跑的那一次 —— **不再过插件钩子**。
 * 请求本身就是插件提的，回头再问一遍就成了死循环（见 plugins.ts 的 AskSpec）。
 */
export async function runToolConfirmed(name: string, args: any, ctx: ToolContext | null = null): Promise<string> {
  return (await invokeTool(name, args, ctx, 'confirmed')).output;
}

async function execTool(name: string, args: any, ctx: ToolContext | null, toolCallId: string, afterHooks: AfterTool[]): Promise<MentionToolResult> {
  ctx?.signal?.throwIfAborted();
  const ctrl = new AbortController();
  const abort = () => ctrl.abort(ctx?.signal?.reason);
  ctx?.signal?.addEventListener('abort', abort, { once: true });
  const callCtx = ctx ? { ...ctx, signal: ctrl.signal } : null;
  let out = '';
  let status: 'ok' | 'error' = 'ok';
  const startedAt = Date.now();
  const pluginMatch = pluginTools.find((p) => p.spec?.name === name);
  /**
   * 声明里**显式写 0** = 这个工具不设外层超时。
   *
   * 为什么要留这个口子：有些工具天生该一直等着 —— 最典型的是模型停下来问用户
   * （plugins/ask-user）。给它一个「够长」的数字只是把刀往后挪：人真去泡杯茶，照样被掐，
   * 而且被掐的那一刻用户什么都没察觉（界面上那张问题卡片还在，答案却无处可送）。
   * 这类调用的收束只该由两件事决定：用户按停（AbortSignal），或者工具自己收工。
   *
   * 不写（undefined）仍然落回下面的默认分量 —— 老插件一个字不用改。
   */
  const declaredTimeout = pluginMatch?.spec?.timeoutMs;
  /**
   * 换档申请（request_mode）**一并不设外层超时**：它天生是一条「等用户点」的调用，
   * 而卡片自己到了 120 秒才算接受（见 index.ts 的 MODE_ASK_AUTO_MS）。
   * 若按默认那 60 秒掐掉，人还没点、卡片还在，模型那边先收到一条 TOOL_TIMEOUT ——
   * 于是"自动接受 120 秒"这条规矩永远轮不到执行。收束只由用户按停或卡片结算决定。
   */
  const noTimeout = declaredTimeout === 0 || name === 'request_mode';
  let timeoutMs = declaredTimeout;
  if (!noTimeout && (!timeoutMs || timeoutMs <= 0)) {
    if (name.startsWith('comfyui_')) timeoutMs = 300_000;
    else if (name === 'run_command' || name.startsWith('web_')) timeoutMs = 120_000;
    else timeoutMs = 60_000;
  }

  let timer: NodeJS.Timeout | undefined;
  let rejectAbort: () => void = () => {};
  const abortedPromise = new Promise<string>((_, reject) => {
    rejectAbort = () => reject(ctrl.signal.reason || new Error('这一轮已停止'));
    ctrl.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  /** 不设超时就是一个永不落地的 Promise —— 那条竞速只剩「跑完」和「用户按停」两个出口 */
  const timeoutPromise = noTimeout
    ? new Promise<string>(() => {})
    : new Promise<string>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`[TOOL_TIMEOUT] 工具 ${name} 执行超时（超过 ${Math.round(timeoutMs! / 1000)} 秒无响应）`);
          ctrl.abort(error);
          reject(error);
        }, timeoutMs);
      });

  try {
    out = await Promise.race([
      runAsPanel(ctx?.panelId ?? '', () => runToolRaw(name, args, callCtx), ctrl.signal),
      timeoutPromise,
      abortedPromise,
    ]);
  } catch (e: any) {
    status = 'error';
    if (e instanceof FileConflict) {
      out = e.result();
    } else if (e instanceof ReferenceError || /is not defined|is not a function/.test(String(e?.message || ''))) {
      // 明确区分插件内部异常和参数错误，避免模型重复同一调用。
      out = `工具执行失败：插件内部错误（${e?.message ?? e}）—— 这是代码缺陷，不是参数写错，重试同一调用不会变好。换做法，或把这条报给用户。`;
    } else {
      out = `工具执行失败：${e?.message ?? e}`;
    }
  } finally {
    if (timer) clearTimeout(timer);
    ctrl.signal.removeEventListener('abort', rejectAbort);
    ctx?.signal?.removeEventListener('abort', abort);
  }
  const receipt = out;
  // 结果交给模型之前，再过一次插件的"后"钩子：它能看，也能换掉这段结果。
  // 刻意放在落盘（spill）之前 —— 插件看到的是**完整**的原始结果，落盘仍是最后一道兜底。
  // 钩子出错只记一笔就放行：它的活是"多一道加工"，不是"把结果变成报错"。
  for (const hook of afterHooks) {
    try {
      const replaced = await hook({ name, args, ctx: callCtx, toolCallId, result: out, status, durationMs: Date.now() - startedAt });
      if (typeof replaced === 'string') out = replaced;
    } catch (e: any) {
      console.error('[插件钩子 onAfterTool] 出错：', e?.message ?? e);
    }
  }
  ctx?.signal?.throwIfAborted();
  // 记下这次是成功还是失败：失败的同参数第三次会被 repeatBlocked 拦下
  noteRepeatResult(ctx?.panelId ?? '', name, args, status === 'ok' && !FAILURE_PREFIX.test(String(out || '').trim()));
  return { kind: status === 'ok' ? 'executed' : 'failed', output: spill(name, out, ctx), receipt };
}

/** 真正干活的那一层 */
async function runToolRaw(name: string, args: any, ctx: ToolContext | null): Promise<string> {
  // 项目类工具操作的"这个项目"就是当前工作区。一个工作区都没选的时候，
  // 它们没有对象可谈 —— 早点说清楚，别掉到下面拿空路径去拼 shell 命令。
  if (PROJECT_TOOLS.has(name) && !workspaceRoot()) {
    return '还没选工作区：先点左上角「选工作区」挑一个目录 —— 项目工具操作的"这个项目"就是当前工作区。';
  }
  switch (name) {
    case 'refresh_turn': {
      const pid = String(ctx?.panelId || '');
      if (!pid) return t('不知道要重算哪块面板的东西。');
      if (!refreshTurnFn) return t('（重算这条路没接上）');
      return refreshTurnFn(pid);
    }
    case 'request_mode': {
      const want = String(args?.mode ?? '').trim() as PanelMode;
      const reason = String(args?.reason ?? '').trim();
      const cost = String(args?.cost ?? '').trim();
      if (!requestModeFn) return t('（换档申请这条路没接上）');
      return requestModeFn(String(ctx?.panelId || ''), want, reason, cost, ctx?.signal);
    }
    case 'set_panel_mode': {
      // 内部收尾件：**只有用户点过「提权」之后**才走得到这儿（runToolConfirmed 跳过门禁）。
      // 模型直接调它会在门禁那里被挡回去（见 workModeGate）。
      const want = String(args?.mode ?? '').trim() as PanelMode;
      if (MODE_TIER[want] === undefined) return t('没有这一档：{m}', { m: want || '（空）' });
      const pid = String(args?.panelId || ctx?.panelId || '');
      if (!pid) return t('不知道要换哪块面板的档。');
      if (!onSetPanelMode) return t('（换档这条路没接上）');
      return onSetPanelMode(pid, want);
    }
    case 'component_declare':
      return componentOps
        ? componentOps.declare(String(args?.panelId || ctx?.panelId || ''), String(args?.name ?? ''))
        : '（拿不到面板清单）';
    case 'component_remove':
      return componentOps ? componentOps.remove(String(args?.key ?? '')) : '（拿不到面板清单）';
    case 'component_clone':
      return componentOps ? componentOps.clone(String(args?.id ?? ctx?.panelId ?? '')) : '（拿不到面板清单）';
    case 'list_dir':
      return listDir(args?.path || '.')
        .slice(0, 200)
        .map((e) => `${e.dir ? t('[目录] ') : '       '}${e.path}${e.dir ? '' : `  (${e.size} 字节)`}`)
        .join('\n') || '（空目录）';
    case 'read_file': {
      const rel = String(args?.path ?? '');
      const text = readText(rel, READ_MAX_FILE, true);
      // 超大/二进制的特殊回执不套行号外壳（和 applyEdit 认的是同两句话）
      if (text.startsWith('（这个文件有 ') || text.startsWith('（二进制文件')) return text;
      const rawLines = text.split('\n');
      if (rawLines[rawLines.length - 1] === '') rawLines.pop(); // 末尾换行不算一行
      const total = rawLines.length;

      const offset = Math.floor(Number(args?.offset) || 1);
      if (offset < 1) return 'offset 从 1 开始。';
      if (offset > total && !(total === 0 && offset === 1)) return `offset ${offset} 越界：${rel} 一共只有 ${total} 行。`;
      const limit = Math.floor(Number(args?.limit) || READ_LIMIT);
      if (limit < 1) return 'limit 至少 1 行。';
      if (limit > READ_LIMIT) return `limit 最多 ${READ_LIMIT} 行 —— 要接着读，等这次结果末尾告诉你从哪行继续。`;

      // 开窗：三条硬上限 —— 行数、单行字数、总共字节数
      const out: string[] = [];
      let bytes = 0;
      let capped = false;
      let endLine = offset - 1;
      for (const raw of rawLines.slice(offset - 1, offset - 1 + limit)) {
        const line = raw.length > READ_MAX_LINE
          ? `${raw.slice(0, READ_MAX_LINE)}... (line truncated to ${READ_MAX_LINE} chars)`
          : raw;
        const cost = Buffer.byteLength(line, 'utf8') + (out.length ? 1 : 0);
        if (bytes + cost > READ_MAX_BYTES) { capped = true; break; }
        bytes += cost;
        out.push(line);
        endLine += 1;
      }

      // footer 永远在：文件多长、下次从哪读，模型不用猜也不用试探
      const footer = capped
        ? `(Output capped. Showing lines ${offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
        : endLine < total
          ? `(Showing lines ${offset}-${endLine} of ${total}. Use offset=${endLine + 1} to continue.)`
          : `(End of file - total ${total} lines)`;
      const body = out.length
        ? `${out.map((l, i) => `${offset + i}: ${l}`).join('\n')}\n\n${footer}`
        : footer;
      return `<path>${rel}</path>\n<type>file</type>\n<content>\n${body}\n</content>`;
    }
    case 'write_file': {
      const rel = String(args?.path ?? '');
      const text = String(args?.content ?? '');
      // 插件挂在"写之前"的钩子（内置的 file-backup 就在这里留底）。
      // 钩子出错不许挡住写入本身 —— 它是附加能力，不是必经关卡。
      for (const fn of beforeWrite) {
        try {
          fn(rel, text);
        } catch (e: any) {
          console.error('[插件] 写前钩子出错：', e?.message ?? e);
        }
      }
      writeText(rel, text);
      /**
       * `.ensoul/*` 是**运行时路径**：写下去实际落在用户数据目录，不是工作区里。
       * 重定向路径的回执同时返回实际落点，方便调用方用 shell 找到文件。
       */
      let where = '';
      if (/^\.?[\\/]?\.ensoul[\\/]/.test(rel) || rel.startsWith('.ensoul')) {
        try {
          where = `（实际落点 ${safePath(rel)}）`;
        } catch {
          where = '';
        }
      }
      return `已写入 ${rel}（${text.length} 字符）${where}`;
    }
    case 'edit':
      return applyEdit(String(args?.path ?? ''), args ?? {});
    case 'use_skill':
      return readSkill(String(args?.name ?? ''), offSkills);
    case 'search':
      return await withWalkSlot(() => searchWorkspace(String(args?.keyword ?? ''), String(args?.path ?? '.')));
    case 'grep':
      return await withWalkSlot(() => grepWorkspace(
        String(args?.pattern ?? ''),
        String(args?.path ?? '.'),
        args?.include ? String(args.include) : undefined,
        Boolean(args?.caseSensitive),
        Number(args?.limit) || 100,
      ));
    case 'glob':
      return await withWalkSlot(() => globWorkspace(String(args?.pattern ?? ''), String(args?.path ?? '.'), Number(args?.limit) || 150));
    case 'read_image': {
      // 可选裁剪：四个都给才算（x/y 是左上角，w/h 是宽高，像素坐标）
      const crop = [args?.x, args?.y, args?.w, args?.h].every((v) => v != null)
        ? {
          x: Math.max(0, Math.round(Number(args?.x) || 0)),
          y: Math.max(0, Math.round(Number(args?.y) || 0)),
          w: Math.round(Number(args?.w) || 0),
          h: Math.round(Number(args?.h) || 0),
        }
        : undefined;
      return await readImageFile(String(args?.path ?? ''), crop);
    }
    case 'run_command': {
      /*
       * cmd.exe 的 `=>` 陷阱已在上游统一拦过（invokeTool 里的 shellCommandOf），
       * 这里不再重复设卡 —— 两处都写会变成"改了一处、另一处还在按老规矩拦"。
       */
      return await runCommand(String(args?.command ?? ''), args?.workdir ? String(args.workdir) : undefined, ctx?.signal);
    }
    case 'read_logs':
      return tail(Number(args?.lines) || 80);
    case 'describe_layout':
      return layoutReport();
    case 'build_project': {
      const r = await build();
      return [
        r.ok ? t('构建通过。') : t('构建没过 —— 先把下面这些错修掉。'),
        '',
        t('构建输出（末尾）：'),
        '```',
        tailOut(r.out),
        '```',
      ].join('\n');
    }
    case 'start_project': {
      const s = await start(args?.command ? String(args.command) : undefined);
      if (s.running) return `已启动：${s.command}\n\n最近输出：\n${tail(30)}`;
      return `没能启动（命令：${s.command || '还没有可用的启动命令'}）\n\n最近输出：\n${tail(30)}`;
    }
    case 'stop_project': {
      const s = stop();
      return s.running ? `没停下来，还在跑：${s.command}` : t('已停止。');
    }
    case 'project_status': {
      const s = projectStatus();
      return [
        `运行中：${s.running ? '是' : '否'}`,
        `启动命令：${s.command || '（还没定）'}`,
        s.running ? `启动于：${new Date(s.startedAt).toLocaleString('zh-CN')}` : '',
        `工作区：${s.workspace}`,
        `产物要不要重建：${needsBuild() ? '要' : '不要'}`,
        '',
        t('最近输出：'),
        tail(40),
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'restart_project': {
      // force 只从「用户亲手点头确认」那条路上来（见 index.ts 的 runPending）：
      // 用户确认重启时跳过仅重载窗口的优化，执行进程重启。
      const r = await restart(args?.command ? String(args.command) : undefined, {
        force: Boolean(args?.force),
      });
      if (!r.built) {
        return [
          t('构建没过，没有重启 —— 先把下面这些错修掉。'),
          '',
          t('构建输出（末尾）：'),
          '```',
          tailOut(r.out),
          '```',
        ].join('\n');
      }
      const head = r.reloaded
        ? t('只改了界面代码：已重建界面并刷新窗口，应用没有重启（窗口、布局、对话都还在）。')
        : r.selfRestart
          ? t('构建通过。约半秒后旧进程退出、新产物拉起新实例；窗口会消失一下，对话存在 store 里，回来还在。')
          : `构建通过，已重启：${r.status.command}`;
      return `${head}\n\n最近输出：\n${tail(30)}`;
    }
    default: {
      // 插件注册的工具走这里。核心工具在上面的 case 里已经短路掉了。
      const hit = pluginTools.find((t) => t.spec.name === name);
      if (hit) {
        const out = await hit.handler(args ?? {}, ctx);
        return String(out ?? '');
      }
      return `没有这个工具：${name}`;
    }
  }
}

/** 文件用的哪种行尾 —— 看第一个换行就够了（真有混排的，以第一个为准） */
function detectEol(text: string): string {
  const i = text.indexOf('\n');
  return i > 0 && text[i - 1] === '\r' ? '\r\n' : '\n';
}

/** 把行尾全压成 `\n` —— 比较的时候两边都走这一遭，行尾就不参与匹配了 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** 把新文本里的 `\n` 换成文件自己的行尾 —— 不让一次编辑在 CRLF 文件里留下 LF 行 */
function adaptEol(text: string, eol: string): string {
  return eol === '\r\n' ? normalizeEol(text).replace(/\n/g, '\r\n') : normalizeEol(text);
}

/**
 * 归一化文本里的下标 → 原文里的下标。
 *
 * 归一化只是把 `\r\n` 缩短成 `\n`，所以每跨过一个换行，原文那边就多一个 `\r`。
 * 先算出从文件头到**这一行开头**的偏移差，再加上行内偏移就够了。
 */
function realIndexOf(text: string, normIdx: number): number {
  if (normIdx <= 0) return 0;
  const norm = normalizeEol(text);
  if (norm === text) return normIdx;
  const line = norm.slice(0, normIdx).split('\n').length - 1;
  const lastNl = norm.lastIndexOf('\n', normIdx - 1);
  const inLine = normIdx - lastNl - 1;
  // 原文里第 line 个换行之后的位置
  let at = 0;
  for (let k = 0; k < line; k++) {
    at = text.indexOf('\n', at) + 1;
    if (at <= 0) return normIdx;
  }
  return at + inLine;
}

/** replace_all：逐处换算位置、从后往前替，免得前面的替换把后面下标挤歪 */
function replaceAllReal(text: string, normOld: string, eol: string, normNew: string): string {
  const norm = normalizeEol(text);
  const spans: number[] = [];
  let at = norm.indexOf(normOld);
  while (at >= 0) {
    spans.push(at);
    at = norm.indexOf(normOld, at + normOld.length);
  }
  /*
   * 下标一律在**原始 text** 上换算（不是已经改过的 out）—— 从后往前替，
   * 前面的位置就不会被挤歪。拿 out 回算的话，每替一处后面全歪。
   */
  let out = text;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = realIndexOf(text, spans[i]);
    const e = realIndexOf(text, spans[i] + normOld.length);
    out = out.slice(0, s) + normNew + out.slice(e);
  }
  return out;
}

/** 出现几次。用 indexOf 数，不做正则 —— old_string 里什么字符都可能有 */
function countOf(text: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let at = text.indexOf(needle);
  while (at >= 0) {
    n += 1;
    at = text.indexOf(needle, at + needle.length);
  }
  return n;
}

/**
 * 改文件里的某一段 —— 「改代码默认用它」的那个工具。
 *
 * 为什么必须有：整份 write_file 改一行，等于把整个文件重发一遍（贵），
 * 而且模型复述原文时抄错一个字就静默改坏了别处。edit 只认"原文确实在这儿"，
 * 找不到就报错、出现多次就拒绝 —— 于是改错的路基本被堵死。
 */
function applyEdit(rel: string, args: any): string {
  const oldText = String(args?.old_string ?? '');
  const newText = String(args?.new_string ?? '');
  const all = Boolean(args?.replace_all);
  if (!rel) return t('edit 需要 path。');
  if (!oldText) return t('edit 需要 old_string（要替换掉的那段原文）；想在文件末尾追加就用 write_file。');

  let text = '';
  try {
    text = readText(rel, READ_MAX_FILE);
  } catch (e: any) {
    return `读不到 ${rel}：${e?.message ?? e}（新文件用 write_file）`;
  }
  if (text.startsWith(t('（这个文件有 ')) || text.startsWith(t('（二进制文件'))) return `${rel}：${text}`;

  /*
   * ── 行尾归一化 ──────────────────────────────────────────────────────
   *
   * **这个仓库的文件是 CRLF**（index.ts / plugins.ts / store.ts / agent.ts…），
   * 而锚点几乎总是按 `\n` 写出来的 —— 于是多行锚点永远 `indexOf` 不到，
   * 报「没找到这段原文」，而那段原文其实好端端在那儿。这不是"记错了位置"，
   * 是**行尾格式在打架**，换多少次写法都一样。
   *
   * 所以匹配这一步**不看行尾**：两边都把 `\r\n` 压成 `\n` 再比。
   * 命中之后靠 `realIndexOf` 回算出在**原始文本**里的起止位置 —— 替换只动那一段，
   * 文件别处的 CRLF 一个字节都不碰（这是必须的：混排会让 diff 失控）。
   *
   * 新文本里的换行要不要跟着文件走：`\n` 统一换成文件自己的行尾（见 `adaptEol`）。
   * 否则一次 CRLF 文件编辑会在里面留下一堆 LF 行 —— 就是"混排"的来源。
   */
  const fileEol = detectEol(text);
  const normText = normalizeEol(text);
  const normOld = normalizeEol(oldText);
  const normNew = adaptEol(newText, fileEol);

  const n = countOf(normText, normOld);
  if (n === 0) {
    return (
      `在 ${rel} 里没找到这段原文，一个字符都没改。\n`
      + t('多半是缩进/空行/引号和文件里不一致 —— 用 read_file 把要改的那几行连上下文一起读出来，')
      + t('照着原文（含缩进）重新给 old_string。')
      + (fileEol === '\r\n' ? `\n${t('（这个文件是 CRLF 行尾；锚点里的换行已经按 \\n 归一化比对过了，行尾不一致不影响匹配。）')}` : '')
    );
  }
  if (n > 1 && !all) {
    return (
      `这段原文在 ${rel} 里出现了 ${n} 次，没有动手 —— 只改一处会改错地方。\n`
      + t('把 old_string 前后各多带几行、补到它在文件里唯一，或者确认是要全改时加 replace_all: true。')
    );
  }

  /*
   * 定位在**归一化文本**上做（行尾不参与比较），替换落在**原文**上，
   * 所以文件别处的 CRLF 一个字节都不动 —— 混排会把 diff 搅乱。
   *
   * ── 下面两道断言是"最后一道闸"，别删 ─────────────────────────────────
   *
   * 查找失败时 indexOf 返回 -1，不能将其映射为文件开头。
   * 未定位到原文或回查不一致时立即返回，确保失败时保持原文件。
   */
  const normAt = normText.indexOf(normOld);
  if (normAt < 0) {
    return `在 ${rel} 里没找到这段原文，一个字符都没改。${t('（定位失败：请用 read_file 现读现抄 old_string。）')}`;
  }
  const at = realIndexOf(text, normAt);
  const atEnd = realIndexOf(text, normAt + normOld.length);
  // 回算出来的区间必须**正好**是那段原文。不是的话说明下标换算有偏差，
  // 这时候写下去就是删错一截 —— 宁可报错也不动手。
  if (normalizeEol(text.slice(at, atEnd)) !== normOld) {
    return `在 ${rel} 里定位到了这段原文，但换算到原文位置时对不上（可能是行尾混排或锚点边界），一个字符都没改。`;
  }
  const lineAt = text.slice(0, at).split(String.fromCharCode(10)).length;
  const next = all ? replaceAllReal(text, normOld, fileEol, normNew) : text.slice(0, at) + normNew + text.slice(atEnd);
  if (next === text) return `${rel} 没变化（新内容和原文一样）。`;

  for (const fn of beforeWrite) {
    try {
      fn(rel, next);
    } catch (e: any) {
      console.error('[插件] 写前钩子出错：', e?.message ?? e);
    }
  }
  writeText(rel, next);

  const added = next.split('\n').length - text.split('\n').length;
  const delta = added === 0 ? t('行数不变') : added > 0 ? `多了 ${added} 行` : `少了 ${-added} 行`;
  return `已改 ${rel} 第 ${lineAt} 行${all ? `起（共 ${n} 处）` : ''}：${delta}，现在 ${next.length} 字符。`;
}

/** 给对话里显示的一句话说明 */
export function describeTool(name: string, args: any): string {
  /*
   * 通用调度（tool-surface.ts 的 tool_call）：动作记录/崩溃恢复里要显示**内层**工具，
   * 否则满屏都是 "tool_call {name:…}"，用户看不出它到底干了什么。
   * 参数用执行侧同一个归一化函数解 —— 两处口径分开的话，模型用了平铺写法时
   * 执行是对的、显示却是空参数，回看历史时根本认不出那一步干了什么。
   */
  if (name === 'tool_call') {
    const norm = normalizeDispatchArgs(args);
    if (!norm.name) return 'tool_call（缺工具名）';
    if (norm.error) return `tool_call → ${norm.name}（参数有问题：${norm.error}）`;
    return describeTool(norm.name, norm.args);
  }
  switch (name) {
    case 'read_file':
      return `read ${args?.path ?? ''}`.trim();
    case 'write_file':
      return `write ${args?.path ?? ''}`.trim();
    case 'edit':
      return `edit ${args?.path ?? ''}`.trim();
    case 'list_dir':
      return `list ${args?.path ?? '.'}`.trim();
    case 'search':
      return `search ${args?.keyword ?? ''}${args?.path && args.path !== '.' ? ` in ${args.path}` : ''}`.trim();
    case 'grep':
      return `grep ${args?.pattern ?? ''}${args?.include ? ` (${args.include})` : ''}${args?.path && args.path !== '.' ? ` in ${args.path}` : ''}`.trim();
    case 'glob':
      return `glob ${args?.pattern ?? ''}${args?.path && args.path !== '.' ? ` in ${args.path}` : ''}`.trim();
    case 'read_image':
      // 带裁剪的那次在动作记录里把矩形也写出来 —— 回看历史时才知道它看的是哪一块
      return ([args?.x, args?.y, args?.w, args?.h].every((v) => v != null)
        ? `view ${args?.path ?? ''} [crop ${args?.x},${args?.y} ${args?.w}×${args?.h}]`
        : `view ${args?.path ?? ''}`).trim();
    case 'run_command':
      return `run ${args?.command ?? ''}${args?.workdir ? ` @ ${args.workdir}` : ''}`.trim();
    case 'read_logs':
      return 'logs';
    case 'build_project':
      return 'build';
    case 'start_project':
      return 'start';
    case 'stop_project':
      return 'stop';
    case 'restart_project':
      return 'restart';
    case 'project_status':
      return 'status';
      case 'web_search':
        return `web search ${args?.query ?? ''}`.trim();
      case 'web_fetch':
        return `fetch ${args?.url ?? ''}`.trim();
    case 'dispatch':
      return `dispatch ${args?.emp || args?.dept || ''}`.trim();
    case 'use_skill':
      return `skill ${args?.name ?? ''}`.trim();
    case 'request_mode':
      return `mode → ${args?.mode ?? ''}`.trim();
    case 'git_status':
      return 'git status';
    case 'git_ignore':
      return 'git ignore';
    default:
      return name;
  }
}
