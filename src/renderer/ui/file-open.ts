import * as React from 'react';
import { api } from '../core/api';
import { defaultLook } from '../../shared/types';
import { readWorkspaceRoot, workspaceNow, workspaceRootSnapshot } from '../core/useWorkspace';
import { activePanelId } from './active-panel';
import { sideActiveTab, withFileTab } from '../panel/side-tabs';
import { recordRecentFile } from './recent-files';
import type { Panel } from '../../shared/types';

/**
 * 「打开一个文件」—— 对话里的文件路径、工具展开后那一行、文件树、回复底部的
 * 改动清单，全都走这儿。一件事只留一份实现。
 *
 * ── 打开位置 ─────────────────────────────────────────────────────────
 *
 *   · **对话面板里点** → 就地开在这块面板**右边那一栏**（SideDock 的 `file` 页）。
 *     会话区自己往左收，历史刻度放不下就自动让位（那套宽度规矩本来就在
 *     chat.css / HistRail 里，不用这儿管）。看完点 ✕ 收掉，面板回到原样。
 *   · **别的面板里点**（文件树面板、编辑器……）→ 还是老路子：媒体开查看器面板、
 *     文本开文本面板。那些面板自己就是"看这个文件"的地方，往它右边再开一栏是叠床架屋。
 *   · 右边那一栏里放不下的（视频 / 音频 / 3D 要 Range 分段读）→ 那一栏自己给一个
 *     「在查看器面板里打开」的出口，仍然走下面 openInViewer。
 *
 * ── 两个入口的分工 ────────────────────────────────────────────────────
 *
 *   openPath      用户点某个文件（能就地就就地）
 *   openInViewer  明确要一块**独立的查看器面板**（那一栏里的出口按钮用它）
 */

const VIEWER = 'file-preview';

export { useWorkspaceRoot } from '../core/useWorkspace';

/**
 * 相对路径 → 绝对路径。**保留绝对路径原样**：助手给的多半已经是绝对路径
 * （比如出图落盘那种），再往根上拼一次就成了 `C:/Path/To/Images/C:/Path/To/Images/a.png`，图转不出来还没提示。
 */
export function toAbs(rel: string, base = workspaceRootSnapshot()): string {
  const p = String(rel || '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!p) return '';
  if (/^[a-zA-Z]:\//.test(p) || p.startsWith('//')) return p;
  if (p.startsWith('/')) return p;
  const b = String(base || '').replace(/\\/g, '/');
  return b ? b.replace(/\/*$/, '/') + p.replace(/^\.\//, '') : '';
}

/** 磁盘路径 → `<img src>` 能用的地址。`#` 和 `?` 必须转义，否则路径从那儿就被截断 */
export function fileUrl(abs: string): string {
  const p = String(abs || '').replace(/\\/g, '/');
  if (!p) return '';
  const encoded = encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F');
  if (p.startsWith('//')) return `file:${encoded}`;
  return p.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

/** 路径最后那一段（`\` 和 `/` 都认） */
export function nameOf(p: string): string {
  const s = String(p || '').replace(/\\/g, '/');
  return s.slice(s.lastIndexOf('/') + 1) || s;
}

const IMAGE_EXT = /\.(png|jpe?g|jfif|gif|webp|avif|bmp|ico|svg|tiff?)$/i;
/** 浏览器 `<img>` 能直接显示的几种 —— 只有这几种才当缩略图画出来 */
export function isImagePath(p: string): boolean {
  return IMAGE_EXT.test(String(p || '').trim());
}

const VIDEO_EXT = /\.(mp4|m4v|webm|ogv|mov|mkv|avi)$/i;
/** 视频 —— 播它要分段读取，所以地址不能是 file://（见下面 mediaSrcOf） */
export function isVideoPath(p: string): boolean {
  return VIDEO_EXT.test(String(p || '').trim());
}

/**
 * 从一段工具输出里挑出**第一张像图的路径**（截图 / 插件返图 / read_image 回执都走这儿）。
 *
 * ⚠ 踩过的坑：这段正则以前内联在 Message.tsx 里，而且是宽松写法
 * `[^\s"'“”，。()（）：:]+?\.(?:png|…)` —— 字符类里**排掉了冒号**，
 * 于是 `C:/Path/To/Projects/…/a.png` 被啃成 `~/a.png`，拼出来是
 * `file:///~`（Windows 上根本没有这个路径）→ 对话区里就是一个裂图标
 * 加半截 alt 文字。**盘符必须整段保住**：先认带盘符的绝对路径，认不到才退回相对路径。
 */
const IMG_TAIL = '\\.(?:png|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?)';
/** 绝对路径里能当断点的字符 —— **不能排掉冒号**，盘符要靠它认 */
const ABS_STOP = '"\'\\s\\u3000,;|*<>';
const ABS_IMG_IN_TEXT = new RegExp('[A-Za-z]:[\\\\/][^' + ABS_STOP + ']+?' + IMG_TAIL, 'i');
/** 相对路径的断点更狠：冒号、中文标点都得断，不然 `出图：output/a.png` 会把前缀一起吞进来 */
const REL_STOP = '"\'\\s\\u3000,;|*<>:：，。、（），（）';
/** 前导分隔符里也得带上冒号/中文标点 —— `出图：output/a.png` 这种写法就靠它认开头 */
const REL_IMG_IN_TEXT = new RegExp('(?:^|[\\s"\'(（:：，、])' + '([^' + REL_STOP + ']+?' + IMG_TAIL + ')', 'i');
/** 上面两条的"从头再找一遍"版：第一段是缩写就接着看下一段，别一口咬定"没有图" */
const ABS_IMG_ALL = new RegExp(ABS_IMG_IN_TEXT.source, 'gi');
const REL_IMG_ALL = new RegExp(REL_IMG_IN_TEXT.source, 'gi');

/**
 * 这条路径是不是**被缩写过**的：`C:/Path/To/Images/...image.png`、`C:/Path/To/Images/…/b.png`。
 *
 * 模型可能在正文中省略路径中间的字符，但工具回执仍有完整路径。
 * 省略后的字符串可能通过常规路径检查，实际打开却无法找到文件。
 *
 * 判据只有两条，都几乎不会误伤真文件：
 *   · 含 `…`（U+2026）—— 正经文件名里不会出现这个字符
 *   · 连续三个及以上的点 —— `..` 是上级目录（合法），`...` 不是任何正经名字
 */
export function isElidedPath(p: string): boolean {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s) return false;
  if (/\u2026/.test(s)) return true;
  return /\.{3,}/.test(s);
}

/**
 * 工具输出/动作行里的图片路径。认不出来就是空串（调用方据此不渲染那一块）。
 *
 * 缩写的那些**跳过、接着往后找**：一段输出里常常前面是模型写的缩写、后面才是
 * 工具回执里的完整路径（`已读取图片：C:/Path/To/Projects/…/a.png`），不能因为第一段不合格就放弃。
 */
export function findImagePathIn(text: string): string {
  const s = String(text || '');
  ABS_IMG_ALL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ABS_IMG_ALL.exec(s))) {
    const p = m[0].replace(/\\/g, '/');
    if (!isElidedPath(p)) {
      ABS_IMG_ALL.lastIndex = 0;
      return p;
    }
    if (!m[0].length) ABS_IMG_ALL.lastIndex += 1; // 空匹配防死循环
  }
  REL_IMG_ALL.lastIndex = 0;
  while ((m = REL_IMG_ALL.exec(s))) {
    const p = (m[1] || '').replace(/\\/g, '/');
    if (p && !isElidedPath(p)) {
      REL_IMG_ALL.lastIndex = 0;
      return p;
    }
    if (!m[0].length) REL_IMG_ALL.lastIndex += 1;
  }
  return '';
}

/**
 * 媒体要从哪儿读 —— `<img>` 之外的都得走这一步。
 *
 * `<img>` 是唯一豁免 CORS 的一种，所以看图一直能用 `file:///…`。视频不行：
 * 拖进度条要 206 分段响应，裸 `file://` 在 Electron 的 file:// 页面里时灵时不灵。
 * 真正能给的读口子是 `plugins/file-preview` 起的那个**只读 + Range** 的本地服务。
 *
 * 服务地址在 `.ensoul/state/file-preview.json`（插件写、这里读）。**必须轮询**：
 * 插件一热重载就换端口、换令牌，手里那份立刻作废，而浏览器对死端口只报一句
 * `Failed to fetch`，什么都不说。
 *
 * 拿不到就退回 `file://` —— 能先播起来，别为了"服务没起来"让人什么都看不了。
 */
const SVC_FILE = '.ensoul/state/file-preview.json';

export async function readServiceBase(fs: { read(path: string): Promise<string> }, capability?: 'thumbnail'): Promise<string> {
  try {
    const info = JSON.parse(await fs.read(SVC_FILE));
    const port = Number(info?.port);
    if (!info?.ok || !Number.isInteger(port) || port < 1 || port > 65535 || !info.token) return '';
    if (capability && info[capability] !== true) return '';
    return 'http://127.0.0.1:' + port + '/fs/' + encodeURIComponent(info.token);
  } catch { return ''; }
}

const serviceListeners = new Set<() => void>();
let serviceBase = '';
let stopPolling: (() => void) | undefined;

function startServicePolling() {
  let active = true;
  let timer: ReturnType<typeof setTimeout>;
  async function tick() {
    const next = await readServiceBase(api.fs);
    if (!active) return;
    if (next !== serviceBase) {
      serviceBase = next;
      serviceListeners.forEach(notify => notify());
    }
    if (active) timer = setTimeout(tick, 1500);
  }
  void tick();
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

function subscribeService(notify: () => void) {
  serviceListeners.add(notify);
  stopPolling ??= startServicePolling();
  return () => {
    serviceListeners.delete(notify);
    if (serviceListeners.size) return;
    stopPolling?.();
    stopPolling = undefined;
    serviceBase = '';
  };
}

const noService = () => '';
const skipService = () => () => {};
const currentService = () => serviceBase;

export function useServiceBase(enabled = true): string {
  return React.useSyncExternalStore(enabled ? subscribeService : skipService, enabled ? currentService : noService, noService);
}

/** 绝对路径 → 只读服务地址。**按段编码**：gltf 里的相对贴图才找得回同一个目录 */
export function svcUrl(base: string, abs: string): string {
  const segs = String(abs || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return base + '/' + segs.map(encodeURIComponent).join('/');
}

/** 媒体地址：服务在就走服务，不在就退回 file:// */
export function mediaSrcOf(base: string, abs: string): string {
  return base ? svcUrl(base, abs) : fileUrl(abs);
}

/**
 * 哪些文本像是“一个真实存在的文件”，才给它挂上点击。
 *
 * 判据只看形状（没有空白 + 认得的后缀）：没法在这里 stat 一次，而为了一个
 * 可点不可点就每行都发一次 IPC 不值 —— 真点下去发现没了，那一栏自己会说“找不到”。
 * 反过来，`grep <pattern>`、`search <关键词>` 那些参数没有后缀、又常带空格，
 * 不该被当成路径（点了只会开一栏空白）。
 *
 * ==形状对了也不算数的：被缩写过的路径==（见 isElidedPath）。那是模型写给人看的一句话，
 * 磁盘上没有这个文件 —— 挂上点击只会点开一栏空白。这条判据必须在这儿，
 * 因为消息正文、行内代码、工具行、回复底部的文件改动全都以它为准。
 */
const FILE_EXT = /\.(png|jpe?g|jfif|gif|webp|avif|bmp|ico|svg|tiff?|psd|exr|hdr|mp4|m4v|webm|ogv|mov|mkv|avi|mp3|wav|wave|ogg|oga|opus|flac|m4a|aac|weba|glb|gltf|obj|stl|ply|fbx|blend|txt|md|markdown|json|jsonc|jsonl|csv|tsv|log|xml|html|htm|css|scss|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|lua|sh|bash|zsh|ps1|bat|cmd|yml|yaml|toml|ini|cfg|conf|env|sql|graphql|proto|glsl|frag|vert|mtl|srt|vtt)$/i;
export function looksLikeFile(p: string): boolean {
  const s = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!s || /\s/.test(s)) return false;
  if (isElidedPath(s)) return false;
  return FILE_EXT.test(s);
}

export interface ChatFileDestination {
  file: string;
  line?: number;
}

/** 显式 Markdown 链接用 URL 编码；反引号内保留文件名原文。 */
export function chatFileDestination(text: string, kind: 'link' | 'code' = 'link'): ChatFileDestination | undefined {
  let file = text.trim();
  const location = /(?:#L(\d+)(?:[-:]L?\d+)?|:(\d+)(?::\d+)?)$/i.exec(file);
  const line = location ? Number(location[1] ?? location[2]) : 0;
  if (location) file = file.slice(0, location.index);
  if (kind === 'link') {
    if (/[?#]/.test(file)) return;
    try { file = decodeURIComponent(file); } catch { /* 文件名可以含有单独的 %。 */ }
    if (/^[\\/]{2}/.test(file)) return;
  } else {
    const quoted = /^(["'])(.+)\1$/.exec(file);
    if (quoted) file = quoted[2];
    else if (/\s/.test(file) && !/^(?:[a-z]:[\\/]|\.{1,2}[\\/]|[\\/])/i.test(file)) return;
  }
  if (/[\u0000-\u001f]/.test(file) || isElidedPath(file) || !FILE_EXT.test(file)) return;
  if (/^[a-z][\w+.-]*:/i.test(file) && !/^[a-z]:[\\/]/i.test(file)) return;
  return { file: file.replace(/^\/([a-z]:[\\/])/i, '$1'), line: Number.isSafeInteger(line) && line > 0 ? line : undefined };
}

/** 这些后缀交给查看器（图 / 视频 / 音频 / 3D），文本类仍走文本面板 */
const MEDIA_EXT = /\.(png|jpe?g|jfif|gif|webp|avif|bmp|ico|svg|tiff?|mp4|m4v|webm|ogv|mov|mkv|avi|mp3|wav|wave|ogg|oga|opus|flac|m4a|aac|weba|glb|gltf|obj|stl|ply|fbx)$/i;
export function isMediaPath(p: string): boolean {
  return MEDIA_EXT.test(String(p || '').trim());
}

/**
 * 这块面板能不能"就地往右开一栏"。
 *
 * 只有**对话面板**算数：别种面板自己就是"看这个文件"的地方，
 * 再往它右边开一栏等于同一件事摆两遍。挂件（float / widget）也不行 ——
 * 它那块地方本来就小，右边那条竖轨都没有。
 */
function sideTargetOf(panelId: string): Panel | undefined {
  const panel = workspaceNow()?.panels[panelId];
  if (!panel || panel.widget || panel.float || panel.hidden) return;
  if (panel.kind === 'chat' || panel.look?.showChat) return panel;
}

const TEXT_PREVIEW_EXT =
  /\.(txt|md|markdown|json|jsonc|jsonl|csv|tsv|log|xml|html|htm|css|scss|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|lua|sh|bash|zsh|ps1|bat|cmd|yml|yaml|toml|ini|cfg|conf|env|sql|graphql|proto|glsl|frag|vert|mtl|srt|vtt)$/i;

export function isTextPreviewPath(path: string): boolean {
  return TEXT_PREVIEW_EXT.test(path);
}

function samePath(a: string | undefined, b: string): boolean {
  if (a === b) return true;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(b);
  return Boolean(windows && a && a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase());
}

interface SideRead {
  workspace: string;
  file: string;
}
interface SideOpen extends SideRead {
  accepted: boolean;
  current(): boolean;
  remember?: () => void;
  line?: number;
}

const visibleSideReads = new Map<string, SideRead & { revealLine?: (line: number) => void }>();
const pendingSideOpens = new Map<string, SideOpen>();

function finishSideOpen(panelId: string) {
  const read = visibleSideReads.get(panelId);
  const open = pendingSideOpens.get(panelId);
  if (!open?.accepted || read?.workspace !== open.workspace || !samePath(read.file, open.file)) return;
  pendingSideOpens.delete(panelId);
  if (!open.current()) return;
  open.remember?.();
  if (open.line !== undefined) read.revealLine?.(open.line);
}

/** Match an accepted open to the mounted preview, whichever finishes first. */
export function observeSideTextRead(workspace: string, panelId: string, file: string, revealLine?: (line: number) => void): () => void {
  const read = { workspace, file, revealLine };
  visibleSideReads.set(panelId, read);
  finishSideOpen(panelId);
  return () => {
    if (visibleSideReads.get(panelId) === read) visibleSideReads.delete(panelId);
  };
}

/** 就地开在这块面板右边那一栏；面板不合适就返回 false，让调用方走老路 */
async function openInSide(abs: string, panelId: string, isCurrent: () => boolean, request?: SideOpen): Promise<boolean> {
  const panel = sideTargetOf(panelId);
  if (!panel || !(isTextPreviewPath(abs) || isMediaPath(abs))) return false;
  /*
   * 一次写两个字段：`sideFile` 是"在看哪个"，`sideView = 'file'` 是"这一栏现在是文件页"。
   * 只写前者的话那一栏可能正停在浏览器页上，用户点了文件却什么都没变 ——
   * 而那正是"点了没反应"最容易出现的形态。
   */
  /*
   * 第一次拉开这一栏时给一个**宽一点**的初始宽（520）。
   *
   * 380 是浏览器那一页的默认宽，看图够、看代码太窄 —— 而这一栏现在接的是
   * “点开一个文件就地看一眼”，代码占大头。用户拖过就按他拖的那个数，不覆盖。
   */
  const wide = typeof panel.sideW === 'number' ? {} : { sideW: 520 };
  /*
   * ==页签账本走同一份==：先 withFileTab 算出“点开这一页之后的完整状态”，
   * 再一次 patch 写下去。
   *
   * 上一版这里只写了 sideFile / sideView 两个**老字段**，而侧栏读的是 sideTabs
   * （数组非空就直接返回它）—— 于是新点的文件被整个忽略，用户看到的就是
   * “点了没反应 / 文件打不开”。两个写入方共用一份账本，这类错位就不会再出现。
   */
  const payload = withFileTab(panel, abs);
  for (const [id, pending] of pendingSideOpens) {
    if (!pending.current()) pendingSideOpens.delete(id);
  }
  // The side view may render and finish reading before the patch reply arrives.
  pendingSideOpens.delete(panelId);
  if (request) pendingSideOpens.set(panelId, request);
  let accepted = false;
  try {
    const updated = await api.panel.patch(panelId, { ...payload, ...wide });
    const tab = updated && sideActiveTab(updated);
    accepted = isCurrent() && updated?.id === panelId && updated.sideView === 'file'
      && tab?.kind === 'file' && samePath(tab.file, abs);
    if (accepted && request) {
      request.accepted = true;
      if (pendingSideOpens.get(panelId) === request) finishSideOpen(panelId);
    }
    return accepted;
  } finally {
    if (!accepted && request && pendingSideOpens.get(panelId) === request) pendingSideOpens.delete(panelId);
  }
}

/**
 * 在内置查看器**面板**里打开一个文件（独立的一块面板）。
 *
 * 什么时候用它：用户明确要"单独打开"、或者右边那一栏放不下（视频 / 音频 / 3D）。
 * 已经开着一块就只换它的 `file` 再切过去 —— 连着点五个文件不该多五块面板。
 */
export async function openInViewer(rel: string, panelId = activePanelId()): Promise<boolean> {
  const raw = String(rel || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!raw) return false;
  // 缩写过的路径同上：开了也只是块空白面板
  if (isElidedPath(raw)) return false;
  return routeFilePath(raw, panelId, { viewer: true });
}

async function openResolvedViewer(abs: string, panelId: string, fallback: string, isCurrent = () => true): Promise<boolean> {
  // 插件在不在：不在就别拿一个没人认的 kind 去建面板（会得到一块永远空着的面板）
  let hasViewer = false;
  try {
    const { panelType } = await import('../panel/registry');
    hasViewer = !!panelType(VIEWER);
  } catch {
    hasViewer = false;
  }
  if (!isCurrent()) return false;
  if (!hasViewer) return (await api.panel.openFile(fallback, panelId)) === true && isCurrent();

  const open = Object.values(workspaceNow()?.panels ?? {}).find(p => p?.kind === VIEWER);
  if (open) {
    const updated = await api.panel.patch(open.id, { file: abs });
    if (updated?.id !== open.id || !samePath(updated.file, abs) || !isCurrent()) return false;
    return (await api.panel.activate(open.id)) === true && isCurrent();
  }
  const created = await api.panel.create({
    kind: VIEWER,
    title: nameOf(abs) || '文件预览',
    file: abs,
    look: { ...defaultLook(), showChat: false },
  });
  return Boolean(created?.id && created.kind === VIEWER && samePath(created.file, abs)) && isCurrent();
}

/**
 * 问主进程「这个路径真正的落点在哪」。
 *
 * ==为什么要经主进程==：相对样子写的路径（`scripts/x.js`、`src/main/index.ts`）
 * 按工作区拼出来常常是一条**不存在**的路 —— 而它指的往往是这份软件自己里面那个。
 * 落点判定要跟 agent 的 search/grep 用同一条规矩，那份规矩在 fsapi.resolveOpenTarget。
 *
 * **问不到就返回空串**（不是抛）：主进程那边还没重启、这个 IPC 还不存在的时候，
 * 界面照旧按老规矩拼 —— 宁可退到旧行为，也不能让右栏当场炸掉。
 */
async function resolveListedTarget(rel: string, panelId?: string, options?: { literal?: boolean }) {
  try {
    const fn = api.fs.resolve;
    return typeof fn === 'function' ? await fn(rel, panelId, options) : undefined;
  } catch (error) {
    const unavailable = "No handler registered for 'fs:resolve'";
    const message = error instanceof Error ? error.message : String(error);
    if (message === unavailable || message.endsWith(': ' + unavailable)) return undefined;
    throw error;
  }
}

export async function resolveRealPath(rel: string, panelId?: string, options?: { literal?: boolean }): Promise<string> {
  try {
    return String((await resolveListedTarget(rel, panelId, options))?.path || '');
  } catch {
    return '';
  }
}

/**
 * 点开一个文件。
 *
 * `from` 是**发起的那块面板 id**：对话面板里点，就开在这块面板右边那一栏；
 * 不传就按"当前正在用的那块"算（见 ui/active-panel）。
 */
export async function openPath(rel: string, from = '', line?: number): Promise<boolean> {
  const raw = String(rel || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!raw) return false;
  /*
   * 拒绝省略路径，避免打开无法加载的页签。
   * looksLikeFile 和 findImagePathIn 也用同一规则，避免呈现失效的入口。
   */
  if (isElidedPath(raw)) return false;
  return routeFilePath(raw, from, { line });
}

/** 文件树已经拿到实际名称，按字面打开并守住发起点击时的工作区。 */
export function openListedPath(rel: string, from = '', isCurrent = () => true, onUnavailable?: () => void): Promise<boolean> {
  return routeFilePath(rel, from, { literal: true, isCurrent, onUnavailable });
}

interface FileOpenOptions {
  line?: number;
  literal?: boolean;
  viewer?: boolean;
  isCurrent?: () => boolean;
  onUnavailable?: () => void;
}

const openingSideTabs = new Map<string, { superseded: boolean }>();

async function routeFilePath(raw: string, from: string, options: FileOpenOptions = {}): Promise<boolean> {
  const panelId = from || activePanelId();
  if (!raw || options.isCurrent?.() === false) return false;
  if (options.viewer || !sideTargetOf(panelId)) return openFileFromPanel(raw, panelId, options);
  const previous = openingSideTabs.get(panelId);
  if (previous) previous.superseded = true;
  const click = { superseded: false };
  openingSideTabs.set(panelId, click);
  pendingSideOpens.delete(panelId);
  try {
    return await openFileFromPanel(raw, panelId, {
      ...options, isCurrent: () => !click.superseded && options.isCurrent?.() !== false,
    });
  } finally {
    if (openingSideTabs.get(panelId) === click) openingSideTabs.delete(panelId);
  }
}

async function openFileFromPanel(raw: string, panelId: string, options: FileOpenOptions): Promise<boolean> {
  /*
   * ==先问主进程"这个文件到底在哪儿"，再开==。
   *
   * 为什么不在这儿自己拼：相对路径（`scripts/x.js`、`src/main/index.ts`）按工作区拼
   * 出来常常是一条**不存在的路** —— 而它指的其实是这份软件自己里面那个文件。
   * 落点判定要跟 agent 的搜索工具用同一条规矩，那份规矩在主进程里
   * （fsapi.resolveOpenTarget），界面这边只认它给的答案。
   * 这条一补，"文件打不开、右栏冻着 ENOENT"那一类就没了。
   */
  // 一次点击的路径解析、预览落点和权限都使用同一块来源面板。
  let start = workspaceNow();
  let startupRoot = '';
  if (!start && !options.literal && !toAbs(raw, '')) {
    // 首屏还没来时，相对路径等当前根确定；先捕捉来源面板，后续切换仍按同一个项目判废。
    startupRoot = await readWorkspaceRoot();
    start = workspaceNow();
  }
  const workspace = start?.workspace;
  const source = start?.panels[panelId];
  const publicAtStart = source && !source.privacy;
  const sameSource = () => {
    const now = workspaceNow();
    const panel = now?.panels[panelId];
    return now?.workspace === workspace && (!source || (panel?.id === panelId && panel.createdAt === source.createdAt));
  };
  const isCurrent = () => sameSource() && (options.isCurrent?.() ?? true);
  if (!isCurrent()) return false;

  const target = await resolveListedTarget(raw, panelId, options.literal ? { literal: true } : undefined);
  if (!isCurrent()) return false;
  if (target?.error || target?.exists === false) {
    options.onUnavailable?.();
    return false;
  }
  const resolved = target?.exists === true && Boolean(target.path);
  if (options.onUnavailable && !resolved) return false;
  const abs = target?.path || (options.literal ? raw : toAbs(raw, workspace ?? startupRoot) || raw);
  if (!isCurrent()) return false;

  const publicSource = () => sameSource() && workspaceNow()?.panels[panelId]?.privacy !== true;
  const remember = workspace && resolved && publicAtStart
    ? () => { if (publicSource()) recordRecentFile(workspace, abs); }
    : undefined;
  const sideText = isTextPreviewPath(abs);
  const sideOpen = sideText && workspace && (remember || options.line)
    ? { workspace, file: abs, current: sameSource, accepted: false, remember, line: options.line }
    : undefined;
  if (!options.viewer && await openInSide(abs, panelId, isCurrent, sideOpen)) {
    if (!sideText) remember?.();
    return true;
  }
  if (!isCurrent()) return false;

  const opened = options.viewer || isMediaPath(abs)
    ? await openResolvedViewer(abs, panelId, options.viewer && !resolved ? raw : abs, isCurrent)
    : (await api.panel.openFile(abs, panelId)) === true && isCurrent();
  if (opened) remember?.();
  return opened;
}
