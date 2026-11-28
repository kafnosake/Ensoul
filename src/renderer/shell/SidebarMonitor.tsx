import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isTabGroup, type DockTarget, type DockNode, type Workspace } from '../../shared/types';
import { NOTE_PREFIX, hasNotePrefix } from '../../shared/note-prefix';
import { snapshotFailed, validateSnapshot, type JsonSnapshot } from '../../shared/json-snapshot';
import { matchPanelAvatarFamily, panelAvatarFileName } from '../../shared/panel-avatars';
import { panelAvatarUrl } from '../panel/panelAvatarUrl';
import { api, type AskView } from '../core/api';
import { noteAction } from '../core/note-dispatch';
import { pollWhenVisible } from '../core/visible-poll';
import { subscribeRunningPanels } from '../core/running-panels';
import { closeAllowed, selectingIn } from '../ui/popover';
import { focusConversationPanel } from '../ui/panel-focus';
import './SidebarMonitor.css';
import { t } from '../core/i18n';

/** 夜班工单在侧栏那一行要带的原数据（每一张工单一条，不是一块面板） */
interface NightOrder {
  orderId: string;
  /** 这一单排在哪块面板的槽里 —— 命令按它递回插件（状态是按面板分槽的） */
  ownerPanelId: string;
  title: string;
  goal: string;
  status: 'queued' | 'running' | 'verifying';
  /** 这一单**自己**指定的模型（空串 = 没单独指定，走插件默认） */
  model: string;
  /** 插件设置里那个"夜班默认用哪个模型"（空串 = 跟随发起面板） */
  fallbackModel: string;
  preset: string;
  createdAt: number;
  timeoutMin: number;
}

interface MonitorUnit {
  id: string;
  name: string;
  dept?: string;
  role?: string;
  avatar?: string;
  accent?: string;
  model?: string;
  panelId?: string;
  /**
   * 底状态（不含未读）—— 真正画哪个点由 dotOf() 按优先级决定：
   *   working 正在输出 · confirm 等你回话 · error 上一轮失败 · deliverable 成果可交付 ·
   *   idle 空闲 · offline 未开班
   */
  status: 'working' | 'waiting' | 'deliverable' | 'idle' | 'offline' | 'confirm' | 'error';
  statusText: string;
  /** 核心挂着"等你点头"或"等待选择"的请求（见 plugins/restart-approval 与 plugins/ask-user） */
  ask?: boolean;
  /** 是否存在待回答的问题表单（来自 ask_user_question 等） */
  askQuestions?: boolean;
  /** 询问的标题或具体问题内容 */
  askText?: string;
  /**
   * 这一行的「等待」是**上一次确认到的**，这一拍没读到（askState 抛了）。
   *
   * 只是不把标记清掉、把人留住，**不等于**这是实时读数 —— 界面上必须标「暂未刷新」，
   * 而且侧栏这一行没有批准入口（批准走面板里的 AskBar，它自己查真值）。
   */
  askStale?: boolean;
  /** 还没看过的回信条数 —— 绿点 + 数字徽章就是它 */
  unread?: number;
  /** 最后一条助手回信的**消息 id** —— 已读水位锚在它上面（不用时间戳，理由见 SeenRec） */
  lastReplyId?: string;
  /** 它的时间，只在拿不到 id 时当兜底 */
  lastReplyAt?: number;
  taskSnippet?: string;
  at: number;
  lastMsg?: string;
  /** 最后一条**助手回信**的时间 —— 排序 1 级键 */
  replyAt?: number;
  /** 最后一条**用户提问 / 派单**的时间 —— 排序 3 级键 */
  askingAt?: number;
  /** 当前面板是否正处于主屏检阅中（在前台激活标签显示） */
  isActiveInView?: boolean;
  /** 是否已被⭐收藏常驻（关闭后仍留在列表中） */
  starred?: boolean;
  /** 最新一次对话中附带的图片（优先在浮窗中展示） */
  lastImage?: string;
  /** 浮窗中展示的详细文字内容（最多 400 字） */
  popoverText?: string;
  /**
   * 这一行是从哪儿来的。
   *   employee 编制员工 · panel 一块面板（含已关闭但收藏常驻的）。
   * 只用来分「最近会话 / 通讯录」两屏，不参与排序。
   */
  kind?: 'employee' | 'panel';
  /**
   * 员工此刻是不是有活着的面板（在岗 / 在后台）。
   * 最近会话里只留「有面板的」—— 员工关掉面板就跟别的面板一样从列表消失，
   * 通讯录里才给全部编制员工。
   */
  alive?: boolean;
  /**
   * 夜班工单那一行（`kind === 'night'`）：排完单**每张一条**摆进最近会话。
   *
   * 为什么单独带一份：那一行不是一块面板，它是一张还没开工的工单 ——
   * 还没开工就有两件事能改（换模型、撤单），而这两件事都得知道
   * 「这一单排在哪块面板的槽里」（命令要按那个 panelId 递回插件）。
   */
  night?: NightOrder;
  /**
   * 这一行是**Ebot**（助手那种面板）。
   *
   * 为什么要在结构上给它一格：它不是会话，是"替我干活的那个人"的入口 ——
   * 见 sortUnits 最上面那一级（永远压在最上头，连手动置顶都压不过它）。
   * 只用来排序，不影响它其余的行为（照样能置顶、收藏、关闭）。
   */
  ebot?: boolean;
}

const ESCHAT_FILE = '.ensoul/state/eschat.json';
const INBOX_FILE = '.ensoul/state/dispatch.inbox.json';
const TODO_FILE = '.ensoul/state/todo.json';
/** 白板（plugins/schedule 写的那份）：每块上带 panelId，谁建的归谁 */
const WHITEBOARD_FILE = '.ensoul/state/whiteboard.json';
/**
 * 夜班工单（plugins/night-shift 写的那份）：**每张工单一条**，排完就摆进最近会话。
 * 只在排队 / 在做的那些是可改的（换模型、撤单）—— 一开工，模型就已经落到那条
 * 隐藏会话上了，再改本子上的字只是自欺。
 */
const NIGHT_STATE_FILE = '.ensoul/state/night-shift.json';
const CMD_FILE = '.ensoul/state/dispatch.cmd.json';
const PINS_KEY = 'ensoul_sidebar_pins';
/** 左栏当前看哪一屏（最近会话 / 通讯录） */
const VIEW_KEY = 'ensoul_sidebar_view';
type MonitorView = 'recent' | 'book';
const STARRED_KEY = 'ensoul_sidebar_starred';
const STARRED_META_KEY = 'ensoul_sidebar_starred_meta';

interface StarredMeta {
  id: string;
  name: string;
  avatar?: string;
  accent?: string;
  at?: number;
  replyAt?: number;
  askingAt?: number;
  lastMsg?: string;
}

function loadStarred(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(STARRED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function saveStarred(starred: Set<string>): void {
  try {
    localStorage.setItem(STARRED_KEY, JSON.stringify([...starred]));
  } catch {}
}

function loadStarredMeta(): Record<string, StarredMeta> {
  try {
    const raw = JSON.parse(localStorage.getItem(STARRED_META_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function saveStarredMeta(meta: Record<string, StarredMeta>): void {
  try {
    localStorage.setItem(STARRED_META_KEY, JSON.stringify(meta));
  } catch {}
}

/**
 * 异常转换成可显示的改名失败信息。
 * `Error` / 字符串 / 别的对象都收得住，实在什么都没有就用兜底那句。
 */
function errLine(e: unknown): string {
  let why = '';
  if (e instanceof Error) why = e.message || e.name || '';
  else if (typeof e === 'string') why = e;
  else if (e && typeof e === 'object' && 'message' in e) why = String((e as { message?: unknown }).message ?? '');
  else if (e !== null && e !== undefined) why = String(e);
  why = why.trim();
  return why ? why : t('（主进程没给原因）');
}
/**
 * 递归遍历停靠树，找出当前在各窗口/各标签组里**正处于激活、摆在眼前展示**的面板 id。
 * 只要用户在实际面板里看着它，就算已读，监视台上的未读标记立刻消掉。
 */
function collectVisibleActivePanelIds(ws: Workspace | null): Set<string> {
  const activeIds = new Set<string>();
  if (!ws) return activeIds;

  function walk(node: DockNode | null | undefined) {
    if (!node) return;
    if (node.type === 'tabs') {
      if (node.active) activeIds.add(node.active);
    } else if (node.type === 'split') {
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    }
  }

  walk(ws.layout);
  if (Array.isArray(ws.floating)) {
    for (const f of ws.floating) {
      if (f && f.root) walk(f.root);
    }
  }

  return activeIds;
}

/**
 * 已读账本：<单位 id> → { 我读到哪条回信了, 什么时候 }。
 *
 * 水位**锚在最后一条回信的消息 id 上**，不是时间戳 —— 时间戳那套从写出来那天就是坏的：
 * 首屏水位是 0，等于"这个人历史上每一句回信我都没看过"，一个跑过上百轮的员工
 * 一上来就顶个 9+；而对话被裁进归档之后老时间戳再也对不上现存消息，数字就**永远清不掉**，
 * 只剩一个点不掉的徽章。
 *
 * 换成 id 之后规则是硬的，四条：
 *   1. 头一回见到这个单位 → **当场起底成已读**，绝不追讨历史；
 *   2. 记的是"我读到哪条回信了"，id 没变就是看过了；
 *   3. id 变了 = 有新回信，条数就是账本锚点之后那几条 —— 真实条数，不是 9+ 这种虚数；
 *   4. 锚点被裁进归档（找不到了）→ 起底到最新，同样不追讨。
 */
const SEEN_KEY = 'ensoul_sidebar_seen';

interface SeenRec {
  /** 最后一条已读回信的消息 id（空串 = 见过这个单位，但它还没有任何回信） */
  id: string;
  at: number;
}

/** 读账本。老版本存的是裸时间戳（没有 id）—— 一律丢弃，下次见到重新起底 */
function loadSeen(): Record<string, SeenRec> {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, SeenRec> = {};
    for (const [k, v] of Object.entries(raw as Record<string, any>)) {
      if (v && typeof v === 'object' && typeof (v as any).id === 'string') {
        out[k] = { id: String((v as any).id), at: Number((v as any).at) || 0 };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveSeen(ledger: Record<string, SeenRec>, saved: { current: string }): void {
  try {
    const next = JSON.stringify(ledger);
    if (next === saved.current) return;
    localStorage.setItem(SEEN_KEY, next);
    saved.current = next;
  } catch {
    /* 配额满了就算了，别让记账把界面拖死 */
  }
}

/**
 * 数未读，顺手把该起底的起底（这个函数会改账本，改没改看返回值之外由调用方落盘）。
 * `ids` 是这个单位的助手消息 id，按时间顺序；拿不到对话时给一条伪 id 也行。
 */
function unreadOf(ledger: Record<string, SeenRec>, key: string, ids: string[], lastAt: number): number {
  const lastId = ids[ids.length - 1] || '';
  if (!lastId) return 0; // 还没有任何回信
  const rec = ledger[key];
  if (!rec) {
    // 头一回见：起底到最新，不追讨历史
    ledger[key] = { id: lastId, at: lastAt || Date.now() };
    return 0;
  }
  if (rec.id === lastId) return 0; // 看过了
  if (!rec.id) return ids.length; // 以前一条回信都没有 —— 这一批全算新
  const idx = ids.lastIndexOf(rec.id);
  if (idx < 0) {
    // 锚点被裁进归档了：不追讨，重新起底
    ledger[key] = { id: lastId, at: lastAt || Date.now() };
    return 0;
  }
  return ids.length - idx - 1;
}

/** 消息时间：ChatMessage 用的是 createdAt，老数据里可能是 at */
function msgTime(m: any): number {
  return Number(m?.createdAt ?? m?.at ?? 0) || 0;
}

/** 从对话里倒着找最后一条某个角色的消息 */
function lastByRole(chat: any, role: string): any | null {
  if (!Array.isArray(chat)) return null;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (chat[i] && chat[i].role === role) return chat[i];
  }
  return null;
}

/**
 * 侧栏要的那几个数：**优先读主进程算好的摘要素描，读不到才退回真 chat**。
 *
 * 为什么要有这一层：广播出去的 panels 现在只带骨架 + `summary`（聊天正文十几 MB，
 * 全量进广播就是"点一下要等一秒"的根）。侧栏本来是把整份 chat 遍历一遍算
 * 未读 / 最后一句 / 最后一张图 —— 这些主进程在自己那边现算一次就行，
 * 界面上收现成的。形状**刻意和 ChatMessage 一致**（id / role / content / createdAt /
 * images），所以下面那些 lastByRole / msgTime 一行都不用改。
 *
 * 自己那块面板（或其浮窗）正开着时，cache 里那一份是真 body → 走不到这儿。
 * 所以这个兜底只在"面板在后台、广播那份是摘要"时生效 —— 正是要省的那条路。
 */
function panelFeed(p: any): any[] {
  if (!p) return [];
  if (Array.isArray(p.chat) && p.chat.length) return p.chat; // 真 body
  const s = p.summary;
  if (!s) return Array.isArray(p.chat) ? p.chat : [];
  const out: any[] = [];
  const t = Number(s.askingAt ?? 0) || Number(s.replyAt ?? 0) || 0;
  if (s.lastUserText) out.push({ id: 'sum:user', role: 'user', content: String(s.lastUserText), createdAt: t });
  if (s.lastText && s.lastText !== s.lastUserText) {
    out.push({ id: 'sum:last', role: 'assistant', content: String(s.lastText), createdAt: Number(s.replyAt ?? 0) || t, images: s.lastImage ? [String(s.lastImage)] : undefined });
  }
  return out;
}

/** 数未读要的那串"回信 id" —— 摘要里带了现成的（只留最近 100 条，够用） */
function replyIdsOf(p: any, feed: any[]): string[] {
  const sids = p?.summary?.assistantIds;
  if (Array.isArray(sids) && sids.length) return sids.map((x: any) => String(x || ''));
  return feed.filter((m) => m && m.role === 'assistant').map((m) => String(m.id || ''));
}

/**
 * 会话列表精准排序：
 *   0 级 置顶（手动钉住的永远在最前）
 *   1 级 正在运转的（status === 'working'，包括正在输出/执行任务）—— 排在普通会话最上方
 *   2 级 普通会话 —— 严格按照回信时间与送信时间（二者同级，取最新一条消息时间戳）倒序排列！
 * 铁律：绝不使用 updatedAt 修改时间，防止用户一打开/查看面板卡片就乱跳！
 */
/**
 * 纯粹事件序排序：
 *   0 级：置顶单位（pins）
 *   1 级：普通会话与运转中会话全员平等，==严格只锚定：送信时间 vs 最终回信时间（二者取大，倒序排列）==
 *
 * 铁律与设计原则：
 *   1. 绝不使用 updatedAt（防止查看面板时产生乱跳）；
 *   2. 绝不因为正在运转 (status === 'working') 单独提拔，也绝不在运转途中因为执行了一行工具或吐出部分字词而跳动；
 *   3. 会话在送信的瞬间顶到最新位置；在模型生成/跑工具的整个生命周期中，卡片位置保持静止；
 *   4. 只有当 LLM 这一轮彻底触发 EOS（或者网络中断、报错、手动停止）将 Assistant 最终消息落盘后，才结算最新的回信时间，平稳归位！
 */
/**
 * 两个 Set 内容是否一致（轮询里用来判断"要不要真的 setState"）。
 */
function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/**
 * 两份列表**内容**是否一模一样（逐字段比，不看引用）。
 *
 * 轮询那一拍每秒都在跑，可绝大多数时候什么都没变。数组每次都是新建的，
 * 引用必然不同 —— 只看引用就等于每秒都判"变了"，整条侧栏跟着白重渲染一遍：
 * 重渲染之后 React 会把新节点交给浏览器，浏览器就得重新算布局；
 * 紧接着 useLayoutEffect 又要逐行读 offsetTop、`void el.offsetHeight` 强制同步重排。
 * 布局是全文档共享的，右侧那块长对话、便签、画布全都被拖下水。
 *
 * 这就是"定时重绘范围太大"的真身：定时器本身很便宜，贵的是它**每秒都让整片界面重排一次**。
 * 所以这里老老实实比字段，一个都不变就让调用方整拍跳过。
 */
function sameUnits(a: MonitorUnit[], b: MonitorUnit[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.id !== y.id) return false;
    if ((x.kind || 'panel') !== (y.kind || 'panel')) return false;
    if (Boolean(x.alive) !== Boolean(y.alive)) return false;
    if (x.status !== y.status) return false;
    if (x.statusText !== y.statusText) return false;
    if (x.unread !== y.unread) return false;
    if (x.ask !== y.ask) return false;
    if (x.askQuestions !== y.askQuestions) return false;
    if (x.askText !== y.askText) return false;
    if (Boolean(x.askStale) !== Boolean(y.askStale)) return false;
    if (x.taskSnippet !== y.taskSnippet) return false;
    if (x.lastMsg !== y.lastMsg) return false;
    if (x.popoverText !== y.popoverText) return false;
    if (x.lastImage !== y.lastImage) return false;
    if (x.name !== y.name) return false;
    if (x.starred !== y.starred) return false;
    if (x.isActiveInView !== y.isActiveInView) return false;
    if (x.at !== y.at) return false;
    if (x.replyAt !== y.replyAt) return false;
    if (x.askingAt !== y.askingAt) return false;
    if (x.lastReplyId !== y.lastReplyId) return false;
    if (Boolean(x.ebot) !== Boolean(y.ebot)) return false;
  }
  return true;
}

/**
 * 「上一次**真正读到**的待确认请求」—— 按面板 id 存一份。
 *
 * 为什么要有它：侧栏每一拍都问主进程 `askState`。从前那句是
 * `.catch(() => null)`，于是**读失败**和**确实没有请求**落成同一个结果 ——
 * 仍在等人点头的面板会掉出置顶位、下一拍又跳回来，用户看到的是
 * "它是不是不用我管了"。而持续失败时，那个黄点就彻底没了。
 *
 * 所以这里只存**成功读到的那一份**：读失败时拿它兜住现场并标 stale，
 * 明确读到「无请求」或面板被移除时把它删掉 —— 只有这两条路能清除。
 */
interface AskSnapshot {
  /** 那次读到的是不是结构化问题表单（决定界面上画「!」还是「?」） */
  askQuestions: boolean;
  /** 那次读到的原话 */
  askText: string;
  /** 那次拼出来的列表摘要（保持跟实时那一份同一个写法） */
  taskSnippet: string;
  /** 那次真正读到的时刻（ms）—— 界面上说明"这是哪一拍的读数" */
  at: number;
}

/**
 * 把一份待确认请求贴到行上。`stale = true` 表示**这不是这一拍读到的**：
 * 标记照旧留着（置顶位、黄点都不动），但状态里写明「暂未刷新」。
 *
 * **绝不等于批准依据**：侧栏这一行没有批准入口，批准走面板里的 AskBar，
 * 那边自己查主进程真值 —— 所以缓存只用来"别把人丢掉"，不用来放行任何动作。
 */
function applyAsk(u: MonitorUnit, snap: AskSnapshot, stale: boolean): void {
  u.ask = true;
  u.askQuestions = snap.askQuestions;
  u.askText = snap.askText;
  u.taskSnippet = snap.taskSnippet;
  u.askStale = stale;
  const base = snap.askQuestions ? t('等待选择') : t('等你确认');
  u.statusText = stale ? `${base} · ${t('暂未刷新')}` : base;
}

export function sortUnits(list: MonitorUnit[], pins: Set<string>): MonitorUnit[] {
  const getLatestTime = (u: MonitorUnit): number => {
    // 回信、送信二者同级，取最新的一条已完成消息时间；若无对话，取创建登记时间 u.at
    return Math.max(u.replyAt || 0, u.askingAt || 0, u.at || 0);
  };

  return [...list].sort((a, b) => {
    /*
     * 最 0 级：**Ebot**（助手那种面板）永远排在最上面，连手动置顶都压不过它。
     *
     * 为什么它要独占这一级：它不是一个会话，是"替我干活的那个人"的入口 ——
     * 混在会话里按说话时间漂来漂去，用户就永远找不着它。手动置顶管的是
     * "我关心哪几个会话"，两者不是一件事。
     */
    const da = a.ebot ? 0 : 1;
    const db = b.ebot ? 0 : 1;
    if (da !== db) return da - db;

    // 0 级：置顶（pins 置顶）
    const pa = pins.has(a.id) ? 0 : 1;
    const pb = pins.has(b.id) ? 0 : 1;
    if (pa !== pb) return pa - pb;

    // 1 级：等待选择/等待点头（ask）拥有最高紧急度，自动浮在最上方，绝不沉底！
    const askA = a.ask ? 0 : 1;
    const askB = b.ask ? 0 : 1;
    if (askA !== askB) return askA - askB;

    // 所有会话严格按最新送信/回信时间倒序排列
    const ta = getLatestTime(a);
    const tb = getLatestTime(b);
    return tb - ta;
  });
}

/**
 * 一个单位只画一个点，按这个优先级取一个：
 *   等你选择/等你点头(ask) > 正在输出(working) > 等你回话(confirm) > 上一轮失败(error) > 有回信没看(unread) > 成果可交付(deliverable) > 空闲(idle) > 未开班(offline)
 * 
 * 阻断式等待用户确认或选择题具有第一优先级，必须亮黄灯提醒，避免用户误以为正在输出而无限期等待！
 */
function dotOf(u: MonitorUnit): string {
  if (u.ask) return 'ask';
  if (u.status === 'working') return 'working';
  if (u.status === 'confirm') return 'confirm';
  if (u.status === 'error') return 'error';
  if (u.unread && u.unread > 0) return 'unread';
  if (u.status === 'deliverable') return 'deliverable';
  if (u.status === 'waiting') return 'waiting';
  if (u.status === 'offline') return 'offline';
  return 'idle';
}

function dotColor(d: string): string {
  switch (d) {
    case 'ask':
    case 'confirm':
      return '#eab308'; // P1 & P3: 明黄色
    case 'working':
      return '#06b6d4'; // P2: 蓝绿色/青色 (Cyan)
    case 'error':
    case 'unread':
      return '#ef4444'; // P4: 红色
    case 'deliverable':
      return '#22c55e'; // P6: 荧光绿色
    case 'waiting':
      return '#38bdf8'; // 待处理工单（天蓝色）
    default:
      return 'var(--dim)';
  }
}

function safeParse<T>(raw: string, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 读取白板中已启用、未过期的定时任务，按其 panelId 找到创建任务的会话。
 */
function schedPanelSet(raw: string): Set<string> {
  const out = new Set<string>();
  const board = safeParse<any>(raw, null);
  const nodes = Array.isArray(board?.nodes) ? board.nodes : [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    if (!n.hook || n.hook.faded || n.enabled === false) continue;
    if (!n.hook.when || typeof n.hook.when !== 'object') continue;
    const pid = String(n.panelId || '');
    if (pid) out.add(pid);
  }
  return out;
}

/**
 * 夜班那份 state → 「还有哪些工单没结束，一张一行」。
 *
 * 最近会话只显示 queued、running 和 verifying 的工单。已结束的记录由夜班面板展示。
 *
 * 排序按排单时间正序：先排的先跑（插件那个执行器就是串行挑最早的），
 * 跟用户看到的一列的顺序一致，才不会有"列表里第二个在跑"这种怪事。
 */
function nightOrdersOf(raw: string, defaultModel: string): NightOrder[] {
  const out: NightOrder[] = [];
  const st = safeParse<any>(raw, null);
  // 默认模型：插件参数里那个「夜班默认用哪个模型」，插件每次落盘都会一并写进 state.model
  const fallbackModel = String(defaultModel || (st && st.model) || '');
  const panels = st && st.panels && typeof st.panels === 'object' ? st.panels : {};
  for (const [ownerPid, slot] of Object.entries<any>(panels)) {
    const orders = Array.isArray(slot && slot.orders) ? slot.orders : [];
    for (const o of orders) {
      if (!o || typeof o !== 'object' || !o.id) continue;
      if (o.status !== 'queued' && o.status !== 'running' && o.status !== 'verifying') continue;
      out.push({
        orderId: String(o.id),
        ownerPanelId: ownerPid,
        title: String(o.title || o.goal || '').slice(0, 120),
        goal: String(o.goal || '').slice(0, 400),
        status: o.status,
        // 工单上**自己**指定的那个（空 = 没指定，实际会走 fallbackModel）
        model: String(o.model || ''),
        // 没指定时实际会用哪个：插件参数里那个「夜班默认用哪个模型」
        fallbackModel,
        preset: String(o.preset || ''),
        createdAt: Number(o.createdAt) || 0,
        timeoutMin: Number(o.timeoutMin) || 0,
      });
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** 只有会话列表中实际显示的 Ebot 才读取这份摘要。 */
function ebotSnippetOf(raw: string, now: number): string {
  const st = safeParse<{ liveTitle?: string; unread?: number; paused?: boolean;
    next?: { title: string; at: number } | null; jobCount?: number } | null>(raw, null);
  if (!st) return '';
  if (st.liveTitle) return t('正在做「{t}」', { t: st.liveTitle.slice(0, 50) });
  if (st.unread) return t('有 {n} 条要跟你说', { n: st.unread });
  if (st.paused) return t('歇着');
  if (st.next) {
    const mins = Math.round((st.next.at - now) / 60000);
    const when = mins <= 0 ? t('该动了') : mins < 60 ? t('{n} 分钟后', { n: mins }) : t('{n} 小时后', { n: Math.round(mins / 60) });
    return t('{w}：{t}', { w: when, t: String(st.next.title || '').slice(0, 40) });
  }
  return st.jobCount ? t('排的班都停了') : t('还没排任何活');
}

/** 夜班工单的底状态字（跟 plugins/night-shift 的 STATUS_LABEL 对齐） */
const NIGHT_TEXT: Record<string, string> = {
  queued: t('排队等夜里开工'),
  running: t('夜班在做'),
  verifying: t('夜班自检中'),
};

/** 预设分身的中文名（跟 plugins/night-shift 的 PRESETS 对齐；认不出就原样显示） */
const PRESET_TEXT: Record<string, string> = {
  researcher: t('查资料'),
  coder: t('写代码'),
  reviewer: t('审查'),
};

/** `提供方::模型` → 好认的一行（模型名 · 提供方）；空串 = 没指定 */
function modelLabel(pick: string): string {
  if (!pick) return t('跟随默认');
  const i = pick.indexOf('::');
  if (i <= 0) return pick;
  return `${pick.slice(i + 2)} · ${pick.slice(0, i)}`;
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return t('未活跃');
  const diff = Date.now() - ts;
  if (diff < 60000) return t('刚刚');
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 工具名黑名单，避免工具调用占位符被当成意图展示 */
const TOOL_NAME_REGEX = /^\*{0,2}(run_code|read_file|write_file|edit|grep|glob|list_dir|search|dispatch|deliver_result|use_skill|job_\w+|git_\w+|comfyui_\w+|todo_\w+|template_\w+|subagent_\w+|component_\w+|build_project|start_project|stop_project|restart_project|project_status)\*{0,2}$/i;

/** 严苛清洗文本：丢弃终端日志、构建输出、纯工具名等杂音，剥除标记符，仅留干净人话第一行 */
function cleanText(raw?: string, maxLen = 42): string {
  if (!raw) return '';
  let s = String(raw).trim();
  // 剥除外层包裹的 == 高亮符号
  s = s.replace(/^==\s*/, '').replace(/\s*==$/, '');

  if (
    s.includes('npm run') ||
    s.includes('tsc -p') ||
    s.includes('vite build') ||
    s.includes('building for production') ||
    s.includes(t('确认重启')) ||
    s.includes('dist/renderer') ||
    s.includes('[36m') ||
    s.startsWith('$ ') ||
    s.startsWith('```')
  ) {
    return '';
  }

  const lines = s.split('\n').map((x) => x.trim()).filter(Boolean);
  for (const line of lines) {
    if (
      line.startsWith('【') ||
      line.startsWith('#') ||
      line.startsWith('```') ||
      line.startsWith('<<<') ||
      line.startsWith('>>>')
    ) {
      continue;
    }
    // 剥除行首多余 markdown 标记
    const cleanLine = line
      .replace(/^[*_~`#>\s-]+/, '')
      .replace(/[*_~`]+$/, '')
      .replace(/^==\s*/, '')
      .replace(/\s*==$/, '')
      .trim();
    if (!cleanLine) continue;
    // 过滤纯工具调用名，如 **run_code** / run_code
    if (TOOL_NAME_REGEX.test(cleanLine) || TOOL_NAME_REGEX.test(line)) {
      continue;
    }
    return cleanLine.length > maxLen ? cleanLine.slice(0, maxLen) + '…' : cleanLine;
  }
  return '';
}

/**
 * 精准提取会话当前的意图或待办进展：
 *   1. 优先提取当前正在推进的待办项（TodoList in_progress 项）
 *   2. 其次提取派单/流转中的具体任务描述（activeTicket.task）
 *   3. 会话正在运转工作时，优先呈现用户最新发出的需求/指令（即会话当下意图）
 *   4. 倒序提取助手最新说出的自然语言有效人话（排除纯工具名与系统日志）
 *   5. 再次看 TodoList 中下一条待办（pending 项）
 */
function extractIntentSnippet(args: {
  isWorking: boolean;
  todo?: any;
  activeTicket?: any;
  chat?: any[];
  fallbackMsg?: string;
}): string {
  const { isWorking, todo, activeTicket, chat = [], fallbackMsg } = args;

  // 1. 如果有活跃派单，展示派单任务内容
  if (activeTicket && activeTicket.task) {
    const t = cleanText(activeTicket.task, 45);
    if (t) return t;
  }

  // 2. 检查 Todo 清单：正在进行的待办 (in_progress) 权重最高！
  if (todo && Array.isArray(todo.items)) {
    const inProg = todo.items.find((i: any) => i && i.status === 'in_progress');
    if (inProg && inProg.content) {
      const t = cleanText(inProg.content, 45);
      if (t) return `⚡ ${t}`;
    }
  }

  // 3. 如果会话正在工作运转中 (isWorking)
  // 用户最新发给它的那句指令，恰好是当前正在执行的核心意图！
  if (isWorking && chat.length > 0) {
    const lastUserMsg = lastByRole(chat, 'user');
    if (lastUserMsg && lastUserMsg.content) {
      const uText = cleanText(lastUserMsg.content, 45);
      if (uText) return uText;
    }
  }

  // 4. 倒序寻找第一条真正对人类说的自然语言发言（排除纯工具名如 **run_code**）
  if (chat.length > 0) {
    for (let i = chat.length - 1; i >= 0; i--) {
      const item = chat[i];
      if (!item) continue;
      const text = cleanText(item.content, 45);
      if (text) return text;
    }
  }

  // 5. 检查 Todo 清单中首条排队待办 (pending)
  if (todo && Array.isArray(todo.items)) {
    const pending = todo.items.find((i: any) => i && i.status === 'pending');
    if (pending && pending.content) {
      const t = cleanText(pending.content, 45);
      if (t) return t;
    }
  }

  // 6. 兜底回落
  if (fallbackMsg) {
    const f = cleanText(fallbackMsg, 45);
    if (f) return f;
  }

  return t('暂无动态');
}

/** 规范化图片显示路径 */
function toShotUrl(p?: string): string {
  if (!p) return '';
  if (p.startsWith('data:') || p.startsWith('http://') || p.startsWith('https://') || p.startsWith('file://')) return p;
  return `file:///${String(p).replace(/\\/g, '/')}`;
}

/** 提取对话历史中最新出现的图片 */
function extractLastImage(chat?: any[]): string | undefined {
  if (!Array.isArray(chat) || chat.length === 0) return undefined;
  for (let i = chat.length - 1; i >= 0; i--) {
    const msg = chat[i];
    if (!msg) continue;
    // 1. msg.images 数组
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      const img = msg.images[msg.images.length - 1];
      if (img) return String(img);
    }
    // 2. markdown / html 图片
    const content = typeof msg.content === 'string' ? msg.content : '';
    const mdImgMatch = content.match(/!\[.*?\]\((.+?)\)/);
    if (mdImgMatch && mdImgMatch[1]) {
      return mdImgMatch[1].trim();
    }
    const htmlImgMatch = content.match(/<img [^>]*src=["']([^"']+)["']/i);
    if (htmlImgMatch && htmlImgMatch[1]) {
      return htmlImgMatch[1].trim();
    }
  }
  return undefined;
}

/** 详细文字清洗，支持段落，最多显示指定字数（默认 400 字） */
function cleanLongText(raw?: string, maxLen = 400): string {
  if (!raw) return '';
  let s = String(raw).trim();
  // 剥除 FLOAT_EDIT 提案块
  if (s.includes('FLOAT_EDIT')) {
    s = s.replace(/<<<FLOAT_EDIT>>>[\s\S]*?<<<END_FLOAT_EDIT>>>/g, '').trim();
  }
  // 过滤构建输出、大段命令日志
  if (
    s.includes('npm run') ||
    s.includes('tsc -p') ||
    s.includes('building for production') ||
    s.startsWith('```') ||
    s.startsWith('$ ')
  ) {
    return '';
  }
  const lines = s.split('\n').map((l) => l.trim()).filter((l) => {
    if (!l) return false;
    if (l.startsWith('<<<') || l.startsWith('>>>') || l.startsWith('```')) return false;
    if (TOOL_NAME_REGEX.test(l)) return false;
    return true;
  });
  const text = lines.join('\n').replace(/^[*_~`#>\s-]+/gm, '').trim();
  return text.length > maxLen ? text.slice(0, maxLen) + '…' : text;
}

/** 提取浮窗中展示的详细文字（最多 400 字） */
function extractDetailedText(chat: any[], snippet?: string, maxLen = 400): string {
  if (Array.isArray(chat) && chat.length > 0) {
    for (let i = chat.length - 1; i >= 0; i--) {
      const msg = chat[i];
      if (!msg) continue;
      const raw = typeof msg.content === 'string' ? msg.content : '';
      if (!raw.trim()) continue;
      const t = cleanLongText(raw, maxLen);
      if (t) return t;
    }
  }
  if (snippet) return cleanLongText(snippet, maxLen);
  return '';
}

/**
 * 打开或唤醒一个单位（双击/点击跳转/发指令都走这儿）：
 * 1. 若面板正在当前工作区（含后台 hidden）：显式跳转会带回所在窗口。
 * 2. 若面板不在眼前（被关闭收进 closed/ 目录）：
 *    a. 先试 api.panel.reopen(pId) —— 把它从 closed 捞回主工作区并激活；
 *    b. 若捞不回来（或角色卡未绑定面板）且是 AI 员工：
 *       用标准 dispatch 命令队列唤醒（dispatch 会把收纳区或睡着的历史对话自动接上）；
 */
async function openOrWakeUnit(unit: MonitorUnit, ws: Workspace | null, jump = false): Promise<boolean> {
  const pId = unit.panelId;
  const activate = (id: string) => jump ? focusConversationPanel(id) : api.panel.activate(id);
  if (pId && ws?.panels?.[pId]) return activate(pId);

  // 不在活动工作区：尝试从「最近关闭」中捞回
  if (pId) {
    try {
      if (await api.panel.reopen(pId)) return activate(pId);
    } catch {}
  }

  // 捞不回来，如果是编制内员工，通过 dispatch 插件的标准命令队列唤醒
  try {
    let cmds: any[] = [];
    try {
      const raw = await api.fs.read(CMD_FILE);
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.cmds)) cmds = parsed.cmds;
    } catch {
      cmds = [];
    }
    cmds.push({
      seq: Date.now() * 1000 + Math.floor(Math.random() * 1000),
      panelId: pId || '',
      cmd: 'openPanel',
      id: unit.id,
    });
    return (await api.fs.write(CMD_FILE, JSON.stringify({ cmds: cmds.slice(-20) }))).ok;
  } catch {
    return false;
  }
}

export function SidebarMonitor({
  ws,
  onHide,
  onGrab,
  draggingPanelId,
}: {
  ws: Workspace | null;
  onHide: () => void;
  /** 按住带面板的行开始拖 —— 接到主壳的统一拖拽管线（同收纳区入口那套）；look = 跟手影子要画的头像信息 */
  onGrab?: (
    panelId: string,
    name: string,
    state: 'visible' | 'hidden' | 'closed',
    e: React.PointerEvent,
    look?: { accent?: string; avatar?: string },
  ) => void;
  /** 正在被拖拽的面板 id（那一行画半透明跟手态） */
  draggingPanelId?: string | null;
}) {
  const [units, setUnits] = useState<MonitorUnit[]>([]);
  /**
   * 上一拍真正发出去的那份列表（用来判断"这一拍到底变没变"）。
   * 轮询每秒都跑，但绝大多数时候内容一模一样 —— 见 loadData 末尾那句注释。
   */
  const unitsRef = useRef<MonitorUnit[]>([]);
  /**
   * 哪几块面板自己挂着定时任务（白板 state 里按块的 panelId 归出来）。
   * 成员列表里这几行**整块打淡橘黄底** —— 一眼看出"这个会话有活在被自动干"。
   */
  const [schedPanels, setSchedPanels] = useState<Set<string>>(() => new Set());
  /** 上一拍真正发出去的那份「有定时任务」集合（内容一样就不 setState） */
  const schedRef = useRef<Set<string>>(new Set());
  /**
   * 夜班工单：**每张未结束的工单一条**（queued / running / verifying）。
   * 它们不进 units，是单独一列行 —— 一条工单不是一块面板，但它该像一块面板那样
   * 出现在最近会话里，并且能在开跑之前换模型 / 撤单。
   */
  const [nightOrders, setNightOrders] = useState<NightOrder[]>([]);
  /** 上一拍那份工单表（按 id+状态 拼串比对，内容一样就不 setState） */
  const nightRef = useRef<NightOrder[]>([]);
  /** 快照读坏时脑袋上那句提示（'' = 一切正常） */
  const [snapBad, setSnapBad] = useState('');
  /** 上一拍真正发出去的那句警告（内容一样就不 setState） */
  const snapBadRef = useRef('');
  /** 名册读坏时接着用这一份（上一次成功解析的 contacts）—— 绝不兜成空数组 */
  const lastContactsRef = useRef<any[]>([]);
  const lastContactsWorkspaceRef = useRef('');
  /**
   * 上一次**真正读到**的待确认请求（按面板 id）—— 只由 askState 的成功读数改写。
   * 读失败时拿它兜住侧栏那一行（标「暂未刷新」），绝不把仍在等你点头的面板悄悄清掉；
   * 明确读到「无请求」或面板被移除时才删。见 AskSnapshot 那段注释。
   */
  const lastAskRef = useRef<Record<string, AskSnapshot>>({});
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [isExpanded, setIsExpanded] = useState<boolean>(() => {
    return localStorage.getItem('ensoul_sidebar_expanded') === 'true';
  });
  const [hoveredUnit, setHoveredUnit] = useState<MonitorUnit | null>(null);
  const [activeUnit, setActiveUnit] = useState<MonitorUnit | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [quickInput, setQuickInput] = useState('');
  /**
   * 每个单位各自的输入草稿 —— 卡片是跟着光标走的，光标一移开卡片就换人，
   * 所以打的字必须按单位分槽存；否则在 A 那儿打一半、光标扫过 B，字就串到 B 名下了。
   */
  const draftsRef = useRef<Record<string, string>>({});
  /** 定时器里要用到"此刻是谁"，走 ref 拿最新值（闭包里的 state 是老的） */
  const activeUnitRef = useRef<MonitorUnit | null>(null);
  activeUnitRef.current = activeUnit;
  const quickInputRef = useRef('');
  quickInputRef.current = quickInput;
  const [sending, setSending] = useState(false);
  /** 拖拽便签悬停的目标单位 id */
  const [dragOverUnitId, setDragOverUnitId] = useState<string | null>(null);
  /** 置顶：钉住的单位永远浮在最上面，跨重启仍在 */
  const [pins, setPins] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(PINS_KEY) || '[]');
      return Array.isArray(raw) ? raw.map(String) : [];
    } catch {
      return [];
    }
  });
  const pinsRef = useRef<Set<string>>(new Set(pins));
  pinsRef.current = new Set(pins);

  /**
   * 左栏看哪一屏：
   *   recent 最近会话 —— 谁手上还有一块活着的面板就摆谁（员工、普通面板一视同仁，按最新说话排）；
   *   book   通讯录   —— 编制里的**全部**员工，按部门排，没有面板也在这儿，普通面板不进来。
   * 跟置顶、已读一样是"看的人自己"的选择，存 localStorage。
   */
  const [view, setView] = useState<MonitorView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'book' ? 'book' : 'recent';
    } catch {
      return 'recent';
    }
  });
  const switchView = (v: MonitorView) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {}
    // 两个屏摆的是不同的人，旧卡片上的字会张冠李戴
    closePopover();
  };

  /** ⭐ 收藏常驻：被收藏的面板在列表中永远保留，关闭后依然常驻 */
  const [starred, setStarred] = useState<Set<string>>(() => loadStarred());
  const starredRef = useRef<Set<string>>(starred);
  starredRef.current = starred;
  const starredMetaRef = useRef<Record<string, StarredMeta>>(loadStarredMeta());

  /** 浮窗内面板名称重命名行内编辑状态 */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  /**
   * 这次改名没成的原话（null = 没有失败）。**只挂在编辑框旁边**，不新造全局 toast：
   * 卡片里那一行就是用户此刻正看着的地方，提示贴在那儿才看得见。
   * 带上单位 id：草稿与编辑框都是**按单位**留着的，悬到别的行时这句提示不该跟着串过去。
   */
  const [renameError, setRenameError] = useState<{ id: string; why: string } | null>(null);
  /** 连续 Rename 的回执序号：回车 + 失焦会连着发两次，迟到的旧结局不许改写现场 */
  const renameSeqRef = useRef(0);
  const editNameInputRef = useRef<HTMLInputElement>(null);
  /** 已读账本（跟置顶一样，是"看的人自己"的状态） */
  const seenRef = useRef<Record<string, SeenRec>>({});
  const savedSeenRef = useRef('');
  const seenRefInited = useRef(false);
  if (!seenRefInited.current) {
    seenRefInited.current = true;
    seenRef.current = loadSeen();
    savedSeenRef.current = JSON.stringify(seenRef.current);
  }

  const hoverTimerRef = useRef<any>(null);
  const cardHoveredRef = useRef(false);
  /** 悬停卡"该收但被拖着/选着的挡住了"，抬手之后要补收一刀 */
  const owedRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 卡片和侧栏各自的 DOM —— 判断"点哪儿算是点了别处" */
  const popRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  /** ws 每次状态更新都是新对象；放进 ref，别让它把轮询定时器反复重置 */
  const wsRef = useRef(ws);
  wsRef.current = ws;

  /**
   * 信号驱动的实时检阅集合：
   * 只要工作区标签页一变，父级传下的 ws 立即变，React 当帧同步推导出激活的面板 id！
   * 彻底告别依靠 1000ms 定时器轮询导致的 UI 切换迟滞感！
   */
  const visibleActivePanels = useMemo(() => collectVisibleActivePanelIds(ws), [ws]);

  /** 乐观激活信号：双击或点击跳转瞬间立即点亮，0 毫秒响应 */
  const [optimisticActiveId, setOptimisticActiveId] = useState<string | null>(null);
  const [jumpFailed, setJumpFailed] = useState(false);
  const jumpRequest = useRef(0);

  useEffect(() => {
    if (optimisticActiveId) setOptimisticActiveId(null);
  }, [ws]);

  /** 列表项 DOM 引用与历史纵向位置缓存（用于 FLIP 平滑重排与挤占位动画） */
  const itemElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevTopsRef = useRef<Map<string, number>>(new Map());

  /** 主进程真实执行态追踪：内存级的 running 集合，绝不漏掉正在运行/请求中的会话 */
  const runningPanelsRef = useRef<Set<string>>(new Set());

  useEffect(() => subscribeRunningPanels(api.chat, runningPanelsRef.current, (running) => {
    runningPanelsRef.current = running;
  }), []);

  /**
   * 会话拖拽期间（自绘指针管线，不走 HTML5 拖放）：光标压到别的成员行上就把
   * **橙色虚线框**点亮 —— 和便签拖进来时同一个 `.is-drag-target`，两套拖法一个样。
   * 松手在行上 = 把拖着的那块并进那行面板所在的标签组（同浏览器把标签拖到标签上并组）。
   * 命中靠 elementFromPoint + closest：影子卡、提示条都是 pointer-events:none，不会挡判定。
   */
  useEffect(() => {
    if (!draggingPanelId) return;
    const rowAt = (x: number, y: number): HTMLDivElement | null => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      const row = el?.closest('.sbm-item') as HTMLDivElement | null;
      if (!row) return null;
      const pid = row.dataset.panelId;
      // 没面板的行（纯员工）或拖的就是它自己：不亮也不接
      if (!pid || pid === draggingPanelId) return null;
      return row;
    };
    const onMove = (e: PointerEvent) => {
      const id = rowAt(e.clientX, e.clientY)?.dataset.unitId || null;
      setDragOverUnitId((prev) => (prev === id ? prev : id));
    };
    const onUp = (e: PointerEvent) => {
      const row = rowAt(e.clientX, e.clientY);
      setDragOverUnitId(null);
      if (!row) return; // 松在别处：落点归 placeDrag 管，这里只管"落在行上"这一种
      const targetPid = row.dataset.panelId as string;
      const cur = wsRef.current;
      if (!cur) return;
      const findTab = (n: DockNode, pid: string): string | null =>
        isTabGroup(n) ? (n.panels.includes(pid) ? n.id : null) : findTab(n.children[0], pid) || findTab(n.children[1], pid);
      let target: DockTarget | null = null;
      const mainTab = findTab(cur.layout, targetPid);
      if (mainTab) target = { where: 'main', tabId: mainTab, mode: 'tabs' };
      else {
        for (const f of cur.floating) {
          const t = findTab(f.root, targetPid);
          if (t) {
            target = { where: 'floating', windowId: f.id, tabId: t, mode: 'tabs' };
            break;
          }
        }
      }
      if (target) void api.dock.drop(draggingPanelId, target);
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      setDragOverUnitId(null);
    };
  }, [draggingPanelId]);

  // 轮询态势与真实活跃时间（挂载或切换工作区时先读一份）。
  const sidebarWorkspace = ws?.workspace;
  useEffect(() => {
    lastAskRef.current = {};
    let askRevision = 0;
    const stale = (gen: AbortSignal) => gen.aborted || document.hidden || wsRef.current?.workspace !== sidebarWorkspace;

    async function loadOnce(gen: AbortSignal) {
      try {
        const readState = async (file: string, field: string, array: boolean) => validateSnapshot(
          await api.fs.readJson(file),
          (data) => {
            if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
            const value = (data as Record<string, unknown>)[field];
            return array ? Array.isArray(value) : !!value && typeof value === 'object' && !Array.isArray(value);
          },
          t('快照格式不正确：') + field,
        );
        // 一项失败时也等完其余请求，防止下一拍与未结束的本批读取重叠。
        const [eschatRead, inboxRead, todoRead] = await Promise.allSettled([
          readState(ESCHAT_FILE, 'contacts', true),
          readState(INBOX_FILE, 'entries', true),
          readState(TODO_FILE, 'panels', false),
        ]);
        if (stale(gen) || eschatRead.status !== 'fulfilled'
            || inboxRead.status !== 'fulfilled' || todoRead.status !== 'fulfilled') return;
        const eschatSnapshot = eschatRead.value;
        const inboxSnapshot = inboxRead.value;
        const todoSnapshot = todoRead.value;

        const eschatData = eschatSnapshot.status === 'ready' ? eschatSnapshot.data as { contacts?: unknown[] } : { contacts: [] };
        const inboxData = inboxSnapshot.status === 'ready' ? inboxSnapshot.data as { entries?: unknown[] } : { entries: [] };
        const todoData = todoSnapshot.status === 'ready' ? todoSnapshot.data as { panels?: Record<string, unknown> } : { panels: {} };
        // 白板上的定时任务：哪几块面板**自己**有活着的一条（按块的 panelId 归）。
        // 只给成员列表那一行打淡橘黄底用；读不到就当没有，一个字都不报错。
        const boardRaw = await api.fs.read(WHITEBOARD_FILE).catch(() => '');
        if (stale(gen)) return;
        /*
         * 同样先比再设：schedPanelSet 每次都造一个新 Set，内容通常一个不差。
         * 直接 set 就等于每秒让整条列表重渲染一遍（这一格是"有定时任务"的底色，
         * 一变 React 就要重排整行）。内容一样就一个字节都别动。
         */
        const nextSched = schedPanelSet(boardRaw);
        if (!sameSet(schedRef.current, nextSched)) {
          schedRef.current = nextSched;
          setSchedPanels(nextSched);
        }
        /*
         * 最近会话中的夜班工单每行一张，只显示未结束的工单。
         *
         * 读法与白板那条同路：读不到就当没有，一个字都不报错 —— 夜班插件没装、
         * 被停用、文件正写到一半，都不该让整条侧栏跟着抖。
         */
        const nightRaw = await api.fs.read(NIGHT_STATE_FILE).catch(() => '');
        if (stale(gen)) return;
        const nextOrders = nightOrdersOf(nightRaw, '');
        // 比对要带上"会画出来的那几个字段"：模型 / 预设改了，行里那个下拉和标签就得跟着变
        // （只比 id+状态的话，用户在侧栏换了模型，界面上那一条永远不会更新）
        const keyOf = (o: NightOrder) => [o.orderId, o.status, o.model, o.fallbackModel, o.preset, o.title, o.goal].join('|');
        if (nightRef.current.map(keyOf).join(',') !== nextOrders.map(keyOf).join(',')) {
          nightRef.current = nextOrders;
          setNightOrders(nextOrders);
        }
        const curWs = wsRef.current || (await api.workspace.get().catch(() => null));
        if (stale(gen)) return;
        if (lastContactsWorkspaceRef.current !== curWs?.workspace) {
          lastContactsWorkspaceRef.current = curWs?.workspace || '';
          lastContactsRef.current = [];
        }

        /**
         * 名册读不出来 → **留着上一次那份**。
         * 原来这里兜底成 `{ contacts: [] }`，于是侧栏变空、用户以为员工没了 ——
         * 明明只是文件大到读不回来（内容好好的，一个字节没丢）。
         */
        const eschatBroken = snapshotFailed(eschatSnapshot);
        const contacts: any[] = eschatBroken
          ? lastContactsRef.current
          : Array.isArray(eschatData?.contacts)
            ? eschatData.contacts
            : lastContactsRef.current;
        if (!eschatBroken) lastContactsRef.current = contacts;
        const failed: [string, JsonSnapshot][] = [[ESCHAT_FILE, eschatSnapshot], [INBOX_FILE, inboxSnapshot], [TODO_FILE, todoSnapshot]];
        const nextBad = failed.filter(([, snapshot]) => snapshotFailed(snapshot)).map(([file, snapshot]) =>
          snapshot.status === 'too_large' ? `${file}：${Math.round(snapshot.bytes / 1024)} KB`
            : snapshot.status === 'error' || snapshot.status === 'invalid' ? `${file}：${snapshot.error}` : '',
        ).join('\n');
        // 内容一样就不 setState：这一格是脑袋上那条警告，每秒重设等于每秒重排一次头部
        if (nextBad !== snapBadRef.current) {
          snapBadRef.current = nextBad;
          setSnapBad(nextBad);
        }
        const inboxEntries: any[] = Array.isArray(inboxData?.entries) ? inboxData.entries : [];
        const todoPanels: Record<string, any> = (todoData && todoData.panels) || {};
        const panels = curWs?.panels || {};
        // 用户眼皮底下正摆着看哪几块面板（主窗口各分屏激活的标签 + 各浮窗激活的标签）
        const visibleActivePanels = collectVisibleActivePanelIds(curWs);
        const list: MonitorUnit[] = [];
        const seenPanelIds = new Set<string>();
        let ebotSnippet: string | undefined;

        // 1. 编制员工
        for (const c of contacts) {
          const empId = String(c.id);
          const pId = c.panel ? String(c.panel) : undefined;
          if (pId) seenPanelIds.add(pId);

          const livePanel = pId ? panels[pId] : null;

          // 真实时间戳：严格只绑定回信与送信的真实消息时间，绝不使用 updatedAt（防止点开面板乱跳）
          let realAt = Number(c.at) || 0;
          let lastMsg = c.last ? String(c.last.text || '') : undefined;
          let replyAt = 0;
          let askingAt = 0;
          if (c.last && c.last.role === 'assistant') replyAt = Number(c.at) || 0;
          if (c.last && c.last.role === 'user') askingAt = Number(c.at) || 0;

          const chat: any[] = panelFeed(livePanel);
          if (livePanel) {
            const replyT = msgTime(lastByRole(chat, 'assistant'));
            const askT = msgTime(lastByRole(chat, 'user'));
            if (replyT > replyAt) replyAt = replyT;
            if (askT > askingAt) askingAt = askT;
            const newAt = Number((livePanel as any).newSessionAt) || 0;
            // 铁律：排序严格只锚定用户送信与助手最终回信！绝不使用中间 tool/delta 消息时间（防止跑一行跳一下）
            if (newAt > realAt) realAt = newAt;
            const lastItem = chat[chat.length - 1];
            if (lastItem && typeof lastItem.content === 'string') {
              lastMsg = lastItem.content;
            }
          }

          // 查工单（按时间从新到旧找最新一条）
          const activeTicket = [...inboxEntries].reverse().find(
            (e) => (e.holder === pId || e.holderName?.includes(c.name)) && e.status === 'pending'
          );
          const doneTicket = [...inboxEntries].reverse().find(
            (e) => (e.holder === pId || e.holderName?.includes(c.name)) && e.status === 'done'
          );

          /*
           * 「成果可交付」只认**刚刚到货**的那一件。
           *
           * 这条判据原来是"这个人在收件箱里有一条 done"—— 一旦交过一次，之后
           * 十天半月都顶着绿灯说"成果可交付"，哪怕那批文件早被用过、话题早换了。
           * 用户看到的就成了"我明明还在等，它跟我说交付了"。
           *
           * 现在改成：交付之后**没有任何别的事情发生**才算。面板再说一句话、
           * 用户再问一句，那个绿灯就退回去 —— 那才是它此刻真正的处境。
           */
          const chatReplyAt = replyAt;
          const chatAskAt = askingAt;

          if (activeTicket && activeTicket.at > askingAt) askingAt = activeTicket.at;
          if (doneTicket && doneTicket.doneAt > replyAt) replyAt = doneTicket.doneAt;

          /** 交付**之后**这块面板有没有再动过（说话了、被问了、来了新工单） */
          const doneIsFresh = Boolean(doneTicket)
            && Number(doneTicket!.doneAt || 0) > Math.max(chatReplyAt, chatAskAt, Number(c.at) || 0);

          /**
           * 它自己派出去、还没回来的活有几件。
           *
           * `status` 只代表最近一轮。该轮结束后，已派出的子任务可能仍在执行，
           * 因此需要另用 awaitingTasks 判断是否可以交付。
           */
          const awaitingN = Number(livePanel?.awaitingTasks) || 0;

          // 事件序模式：谁最新谁在先，取回信/送信/建卡初始时间最大值
          realAt = Math.max(replyAt, askingAt, Number(c.at) || 0);

          // 未读：面板开着就照对话里的回信 id 数，面板关着就只能拿联系人上那条兜底
          const replyIds = replyIdsOf(livePanel, chat);
          let unread = replyIds.length
            ? unreadOf(seenRef.current, empId, replyIds, msgTime(lastByRole(chat, 'assistant')))
            : unreadOf(seenRef.current, empId, [String(c.last?.id || `wx:${c.at || 0}`)], Number(c.at) || 0);

          // 用户眼皮底下正摆着这个面板看呢（在激活标签里）—— 当场抹平未读，记入账本
          if (pId && visibleActivePanels.has(pId)) {
            const lastRepId = replyIds.length ? replyIds[replyIds.length - 1] : (c.last?.id || `seen:${empId}`);
            seenRef.current[empId] = { id: String(lastRepId), at: replyAt || Number(c.at) || 0 };
            unread = 0;
          }

          // 计算底状态（点画什么由 dotOf 定，这里只定处境）
          const isActuallyRunning = Boolean((pId && runningPanelsRef.current.has(pId)) || runningPanelsRef.current.has(empId));
          /*
           * ==落盘那个 working 不许单独作数==。
           *
           * `panel.status='working'` 在启动时落盘，进程中断或提前返回时可能未清除。
           *
           * running 表才是"这一轮真在跑"的唯一真源（主进程 claim 在写 status 之前，
           * 所以它只会比 status 更早为真）。落盘写着 working、running 里却没有 → 不算在跑，
           * 退回"就绪空闲"，等主进程那边收尾/归一之后连落盘值也一起改掉。
           */
          const psRaw = livePanel ? String(livePanel.status || 'idle') : '';
          const ps = isActuallyRunning ? 'working' : (psRaw === 'working' ? 'idle' : psRaw);

          // 查待办：只有当面板自身仍在运行工作时，待办中的 in_progress 才作为辅助标记
          // 如果会话实际已经处于 idle，说明当前轮次已经结束（例如派单完成正等待交回），不应被遗留的 todo 假死锁住
          const myTodo = pId ? todoPanels[pId] : null;
          const inProgressTodo = (ps === 'working') && myTodo?.items?.find((i: any) => i.status === 'in_progress');
          let status: MonitorUnit['status'] = 'idle';
          let statusText = t('就绪空闲');

          // 铁律：只有模型物理上在跑（isActuallyRunning 或 ps === 'working'）才算 working！绝不允许空转光圈！
          if (isActuallyRunning || ps === 'working') {
            status = 'working';
            statusText = inProgressTodo ? t('正在推进待办') : (activeTicket ? t('正在执行工单') : t('正在工作'));
          } else if (ps === 'confirm') {
            status = 'confirm';
            statusText = t('等你回话');
          } else if (ps === 'error' || c.status === 'error') {
            status = 'error';
            statusText = t('上一轮已停止');
          } else if (activeTicket) {
            status = 'waiting';
            statusText = t('待处理工单');
          } else if (awaitingN > 0) {
            /*
             * **它自己派出去的活还没回来** —— 这一档排在"成果可交付"**前面**，
             * 因为那是本轮最重要的事实：整件事没做完，谈不上交付。
             * 分身的名字带上，用户一眼看得出在等谁。
             */
            status = 'waiting';
            const who = Array.isArray(livePanel?.awaitingNames) ? (livePanel!.awaitingNames as string[]) : [];
            statusText = who.length
              ? t('等 {who} 回来（还差 {n} 件）', { who: who.join('、'), n: awaitingN })
              : t('等 {n} 件派出去的活回来', { n: awaitingN });
          } else if (doneIsFresh) {
            status = 'deliverable';
            statusText = t('成果可交付');
          } else if (!livePanel && !c.open) {
            status = 'offline';
            statusText = t('未开班');
          }
          if (unread > 0 && (status === 'idle' || status === 'deliverable' || status === 'offline')) {
            statusText = t('有 {n} 条新回信', { n: unread });
          }

          const snippet = extractIntentSnippet({
            isWorking: status === 'working',
            todo: myTodo,
            activeTicket,
            chat,
            fallbackMsg: lastMsg,
          });

          const lastImage = extractLastImage(chat);
          const popoverText = extractDetailedText(chat, snippet, 400);

          list.push({
            id: empId,
            name: String(c.name || t('AI员工')),
            dept: c.dept,
            role: c.role,
            avatar: c.avatar,
            accent: c.accent || '#e0a35f',
            model: c.model,
            panelId: pId,
            status,
            statusText,
            taskSnippet: snippet,
            at: realAt,
            lastMsg: cleanText(lastMsg, 60),
            replyAt,
            askingAt,
            unread,
            lastReplyId: replyIds.length ? replyIds[replyIds.length - 1] : String(c.last?.id || `seen:${empId}`),
            lastReplyAt: msgTime(lastByRole(chat, 'assistant')) || Number(c.at) || 0,
            isActiveInView: !!(pId && visibleActivePanels.has(pId)),
            starred: starredRef.current.has(empId) || (pId ? starredRef.current.has(pId) : false),
            lastImage,
            popoverText,
            kind: 'employee',
            /**
             * 在岗 = 他的工作面板还活着（前台或收在后台都算）。
             * 最近会话只摆活着的人；面板一关，这一行就跟别的面板一样消失，
             * 想看这个人还在不在编制里就去通讯录 —— 那里始终是全员。
             */
            alive: !!livePanel,
          });
        }

        // 2. 所有新开面板（会话/工具/画布等全量纳入监控）
        for (const [id, p] of Object.entries(panels)) {
          // 铁律：子代理分身、瞬态沙盒、隐藏面板一律不进侧边栏
          if (seenPanelIds.has(id) || p.hidden || (p as any).isSubagent || p.title?.startsWith('⚡') || id.includes('subagent')) continue;
          seenPanelIds.add(id);

          // 用户明确关闭了会话副面板的组件（showChat === false），回归纯工具态，不在成员会话列表中展示
          if (p.look?.showChat === false) continue;

          let lastMsg = '';
          const chat = panelFeed(p);
          const replyAt = msgTime(lastByRole(chat, 'assistant'));
          const askingAt = msgTime(lastByRole(chat, 'user'));
          const newSessionAt = Number((p as any).newSessionAt) || 0;
          // 绝对不使用 p.updatedAt，也绝不使用中间 tool/delta 消息时间！事件序模式严格只认回信与送信；空会话优先取 /new 新会话时间或创建时间
          const realAt = Math.max(replyAt, askingAt, newSessionAt, Number(p.createdAt) || 0);
          if (chat.length > 0) {
            // 倒序找第一条像人话的消息（避开系统构建输出与空消息）
            for (let i = chat.length - 1; i >= 0; i--) {
              const item = chat[i];
              if (!item) continue;
              const text = cleanText(item.content, 40);
              if (text && !lastMsg) {
                lastMsg = text;
              }
            }
          }
          if (!lastMsg && (newSessionAt || chat.some((m: any) => m && m.role === 'tool' && String(m.content).includes('/new')))) {
            lastMsg = t('新会话已开启');
          }

          const asstIds = replyIdsOf(p, chat);
          let unread = unreadOf(seenRef.current, id, asstIds, msgTime(lastByRole(chat, 'assistant')));

          // 用户眼皮底下正摆着这个面板（激活标签）—— 当场抹平未读
          if (visibleActivePanels.has(id)) {
            const lastRepId = asstIds.length ? asstIds[asstIds.length - 1] : '';
            seenRef.current[id] = { id: lastRepId, at: replyAt || realAt || 0 };
            unread = 0;
          }
          const isActuallyRunning = runningPanelsRef.current.has(id);
          /*
           * 判据同上面对员工那一档：落盘的 working 只有 running 表也认的时候才算数。
           * 主进程 release 时会顺手把落盘值归一（见 index.ts 的 setRunning），
           * 这里只是同一帧里的兜底 —— 广播还没到，界面不该先亮一颗假的蓝点。
           */
          const psRaw = String(p.status || 'idle');
          const ps = isActuallyRunning ? 'working' : (psRaw === 'working' ? 'idle' : psRaw);
          let status: MonitorUnit['status'] = 'idle';
          let statusText = t('就绪');
          /*
           * 自己派出去的活还没回来（判据同上面员工那一档，见 Panel.awaitingTasks）。
           * 这一档照样排在 confirm / error 之后、"就绪"之前：这一轮已经落地了，
           * 但**整件活没有** —— 那就是它此刻真正的处境。
           */
          const awaitingN = Number(p.awaitingTasks) || 0;
          if (isActuallyRunning || ps === 'working') {
            status = 'working';
            statusText = t('正在输出');
          } else if (ps === 'confirm') {
            status = 'confirm';
            statusText = t('等你回话');
          } else if (ps === 'error') {
            status = 'error';
            statusText = t('上一轮失败');
          } else if (awaitingN > 0) {
            status = 'waiting';
            const who = Array.isArray(p.awaitingNames) ? p.awaitingNames : [];
            statusText = who.length
              ? t('等 {who} 回来（还差 {n} 件）', { who: who.join('、'), n: awaitingN })
              : t('等 {n} 件派出去的活回来', { n: awaitingN });
          }
          if (unread > 0 && status === 'idle') statusText = t('有 {n} 条新回信', { n: unread });

          const myTodo = todoPanels[id];
          const isEbot = p.kind === 'ebot';
          if (isEbot && ebotSnippet === undefined) {
            const view = await api.ext.mountedSection('ebot', 'controls', 'summary').catch(() => null);
            if (stale(gen)) return;
            ebotSnippet = ebotSnippetOf(view?.rows[0]?.value ?? '', Date.now());
          }
          const snippet = (isEbot && ebotSnippet) || extractIntentSnippet({
            isWorking: status === 'working',
            todo: myTodo,
            chat,
            fallbackMsg: p.title || t('工作面板'),
          });

          const isStarred = starredRef.current.has(id);
          /**
           * 面板头像：家族定下来就冻着（look.avatarKey，主进程在标题落地那轮写死），
           * 老面板没这个字段就**现算一次** —— 按 kind / 标题。第几张由面板 id 哈希挑，
           * 不落库；面板 id 一生不变，所以这张脸不会跳。
           */
          const panelAvatar = panelAvatarUrl(
            panelAvatarFileName(
              matchPanelAvatarFamily({
                avatarKey: p.look?.avatarKey,
                kind: p.kind,
                title: p.title,
              }),
              id,
            ),
          );
          const lastImage = extractLastImage(chat);
          const popoverText = extractDetailedText(chat, snippet, 400);

          if (isStarred) {
            starredMetaRef.current[id] = {
              id,
              name: p.title || t('新面板'),
              avatar: panelAvatar,
              accent: p.look?.accent || '#5b8cff',
              at: realAt,
              replyAt,
              askingAt,
              lastMsg: popoverText || lastMsg,
            };
            saveStarredMeta(starredMetaRef.current);
          }

          list.push({
            id,
            name: p.title || t('新面板'),
            avatar: panelAvatar,
            accent: p.look?.accent || '#5b8cff',
            panelId: id,
            status,
            statusText,
            taskSnippet: snippet,
            at: realAt,
            lastMsg,
            replyAt,
            askingAt,
            unread,
            lastReplyId: asstIds.length ? asstIds[asstIds.length - 1] : '',
            lastReplyAt: msgTime(lastByRole(chat, 'assistant')) || realAt,
            isActiveInView: visibleActivePanels.has(id),
            starred: isStarred,
            lastImage,
            popoverText,
            kind: 'panel',
            alive: true,
            ebot: p.kind === 'ebot',
          });
        }

        // 未出现的收藏仍照常显示。只有面板已不在工作区时才查它的归档标题。
        const unlistedStars = [...starredRef.current].filter((id) => !seenPanelIds.has(id));
        const closedList = unlistedStars.some((id) => !panels[id])
          ? await api.closed.list().catch(() => [])
          : [];
        if (stale(gen)) return;
        for (const sId of unlistedStars) {
          seenPanelIds.add(sId);
          const meta = starredMetaRef.current[sId] || { id: sId, name: t('已收藏面板') };
          const closedInfo = closedList.find((c) => c.id === sId);
          const name = closedInfo?.title || meta.name || t('已收藏面板');
          // 铁律：已关闭面板的排序时间绝不能用 closedAt（关闭时间戳是最新瞬间，会错误冲到列表最顶端）！
          // 必须严格继承其最后一次送信/回信的真实消息时间戳 meta.at
          const savedAt = Number(meta.at) || 0;
          const savedReplyAt = Number(meta.replyAt) || (savedAt ? savedAt : 0);
          const savedAskingAt = Number(meta.askingAt) || (savedAt ? savedAt : 0);
          list.push({
            id: sId,
            name,
            avatar: meta.avatar,
            accent: meta.accent || '#5b8cff',
            panelId: sId,
            status: 'offline',
            statusText: t('已关闭 · 收藏常驻'),
            taskSnippet: t('已关闭 · 点击唤醒'),
            popoverText: meta.lastMsg || t('面板当前处于已关闭状态，点击或双击可随时重新唤醒。'),
            at: savedAt,
            replyAt: savedReplyAt,
            askingAt: savedAskingAt,
            starred: true,
            kind: 'panel',
            alive: false,
            ebot: closedInfo?.kind === 'ebot',
          });
        }

        /*
         * 核心挂着"等你点头"或"等待选择"的请求 —— 只有主进程知道，每拍查一次。
         *
         * 这里必须把「读到了没有」分开。从前那句 `.catch(() => null)` 让**读失败**
         * 和**确实没有请求**落成同一个值，于是仍在等人点头的面板会掉出置顶位、
         * 下一拍又跳回来 —— 用户看到的是"它是不是不用我管了"；而持续失败时，
         * 那个黄点就彻底没了，人会以为自己不必操作。
         *
         * 现在三态分明：
         *   ① 读到、确实有请求 → 写进 lastAskRef 并贴到行上（实时读数）；
         *   ② 读到、确实无请求 → 从 lastAskRef 删掉，行上不留标记；
         *   ③ 这次没读到（抛了）→ 用 lastAskRef 兜住上一次那份，只标「暂未刷新」。
         * **只有 ② 和「面板已经不在列表里」这两条路能清掉标记**。
         *
         * 缓存只用来"别把人丢掉"，**不是批准依据**：侧栏这一行没有批准入口，
         * 真批准走面板里的 AskBar，那边自己查主进程真值。
         */
        const unitsByPanel = new Map<string, MonitorUnit>();
        for (const unit of list) {
          if (unit.panelId && !unitsByPanel.has(unit.panelId)) unitsByPanel.set(unit.panelId, unit);
        }
        const askIds = [...unitsByPanel.keys()];
        for (const id of Object.keys(lastAskRef.current)) {
          if (!unitsByPanel.has(id)) delete lastAskRef.current[id];
        }
        if (askIds.length) {
          const revision = askRevision;
          type AskRead = { ok: true; ask: AskView | null } | { ok: false };
          let asks: AskRead[];
          if (api.chat.asks) {
            try {
              const snapshot = await api.chat.asks(true);
              if (!Array.isArray(snapshot) || snapshot.some((entry) => !entry?.ask)) {
                throw new Error('待确认快照格式无效');
              }
              const pending = new Map(snapshot.map(({ panelId, ask }) => [panelId, ask]));
              asks = askIds.map((id) => ({ ok: true, ask: pending.get(id) ?? null }));
            } catch (err) {
              console.warn('[SidebarMonitor] 读待确认快照失败（本拍沿用上一次读数）:', err);
              asks = askIds.map(() => ({ ok: false }));
            }
          } else {
            // 老桥没有批量接口，仍保留每块面板独立的读取结果。
            asks = await Promise.all(
              askIds.map((id) =>
                api.chat.askState(id).then(
                  (r) => ({ ok: true as const, ask: r?.ask ?? null }),
                  (err: unknown) => {
                    console.warn('[SidebarMonitor] 读待确认状态失败（本拍沿用上一次读数）:', id, err);
                    return { ok: false as const };
                  },
                ),
              ),
            );
          }
          if (stale(gen) || revision !== askRevision) return;
          askIds.forEach((id, i) => {
            const u = unitsByPanel.get(id);
            const res = asks[i];
            if (res.ok) {
              if (!res.ask) {
                delete lastAskRef.current[id]; // 明确读到"无请求" —— 只有这条能清
                if (u) {
                  u.ask = false;
                  u.askQuestions = false;
                  u.askStale = false;
                }
                return;
              }
              const hasQ = Array.isArray(res.ask.questions) && res.ask.questions.length > 0;
              const firstQ = hasQ ? res.ask.questions![0] : undefined;
              const qText = hasQ
                ? (firstQ ? (firstQ.header ? `${firstQ.header}: ${firstQ.question}` : firstQ.question) : '')
                : (res.ask.text || '');
              const snap: AskSnapshot = {
                askQuestions: hasQ,
                askText: qText,
                taskSnippet: `${hasQ ? t('【等待选择】') : t('【待确认】')} ${cleanText(qText, 40)}`,
                at: Date.now(),
              };
              lastAskRef.current[id] = snap;
              if (u) applyAsk(u, snap, false);
              return;
            }
            // ③ 这一拍没读到：原本在等你点头的，沿用上一次那份读数（标 stale）
            const knownAsk = lastAskRef.current[id];
            if (u && knownAsk) applyAsk(u, knownAsk, true);
          });
        }

        // 这一轮已经被作废（卸载了 / 不是最新世代）→ 整批丢弃：旧轮结果不许盖新状态。
        // 放在落水位之前：这份数据本身不作数，它的水位也就不该写进磁盘。
        if (stale(gen)) return;

        // 置顶 > 等待选择/确认(ask) > 有回信(1) > 正在输出(2) > 只被提问(3)
        // 内容没变就整拍跳过：数组每次都是新引用，不先比字段的话 React 每秒白重渲染一遍，
        // 底下那个 useLayoutEffect 就会把每行 offsetTop 读一遍、再强制同步重排 —— 布局是全文档的，
        // 右侧长对话和别的面板全得跟着重排一遍。见 sameUnits 上的注释。
        saveSeen(seenRef.current, savedSeenRef); // 只在这拍真的推进水位时落盘
        const nextUnits = sortUnits(list, pinsRef.current);
        if (sameUnits(unitsRef.current, nextUnits)) return;
        unitsRef.current = nextUnits;
        setUnits(nextUnits);
      } catch {}
    }

    const poll = pollWhenVisible(loadOnce);
    const unbindAsk = api.chat?.onAsk?.(() => {
      askRevision++;
      poll.refresh();
    });
    return () => {
      poll.dispose();
      unbindAsk?.();
    };
  }, [sidebarWorkspace]);

  const toggleExpand = () => {
    setIsExpanded((prev) => {
      const next = !prev;
      localStorage.setItem('ensoul_sidebar_expanded', String(next));
      return next;
    });
  };

  /**
   * 光标进到某一行 → 就显示它。
   *
   * 原来这里有道 `if (activeUnit) return`：点开过一次之后，光标移到别的行不跟手了 ——
   * 卡片锁在旧那行上，只能靠再点一次换。现在光标到哪儿卡片跟到哪儿，
   * 「注意力在哪就显示谁」是这条侧栏唯一的交互原则。
   */
  const handleMouseEnter = (e: React.MouseEvent, unit: MonitorUnit) => {
    // 正拖着会话走：不弹卡片 —— 卡片会盖住底下的行，虚线框就点不亮了
    if (draggingPanelId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      setPopoverPos({ top: Math.min(Math.max(10, rect.top - 8), window.innerHeight - 440), left: rect.right + 10 });
      // 换人就把输入框换成他自己那份草稿 —— 卡片走哪儿，稿子跟哪儿
      setQuickInput(draftsRef.current[unit.id] || '');
      setHoveredUnit(unit);
      // 发送目标跟着可见的卡片走 —— 否则悬到 B 上、字却打给了 A
      setActiveUnit(unit);
    }, 120);
  };

  /**
   * 鼠标离开行（或卡片）→ 自己散掉。**没有例外**。
   *
   * 这是这条侧栏唯一的交互原则：注意力转移到哪儿，卡片就跟到哪儿；转移走了，它就没了。
   * 以前有两道闸把它钉死在屏幕上 —— 点开一次就 `!activeUnit` 不再关、焦点留在输入框里
   * 也不再关 —— 于是看着就是一个关不掉的框。
   * 打了一半的字不会丢：按单位分槽存在 draftsRef 里，下次悬回同一行还在。
   */
  const handleMouseLeave = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      if (cardHoveredRef.current) return;
      /**
       * **拖着 / 选着的时候不算人走了**（判据见 ui/popover.tsx 的 closeAllowed）。
       * 用户在卡片里拖选文字、手一滑出边界，`mouseleave` 就来了 —— 卡片当场消失，
       * 正要复制的选区跟着没了。指针还按着、或者这张卡片里还有没落定的选区，
       * 就欠着，等抬手之后再判一次。
       */
      if (!closeAllowed(popRef.current)) {
        owedRef.current = true;
        return;
      }
      dismissCard();
    }, 180);
  };

  /** 真收：走之前把没发出去的字存进这个单位自己的槽 */
  const dismissCard = () => {
    owedRef.current = false;
    const cur = activeUnitRef.current;
    if (cur) draftsRef.current[cur.id] = quickInputRef.current;
    setActiveUnit(null);
    setHoveredUnit(null);
    setPopoverPos(null);
  };

  /**
   * 欠着的那一次收：抬手之后再判。指针其实还在卡片上就作罢；
   * 卡片里选区还亮着（用户刚选完、还没来得及复制）也作罢，等他点别处。
   */
  useEffect(() => {
    const settle = () => {
      if (!owedRef.current) return;
      window.setTimeout(() => {
        if (!owedRef.current) return;
        if (cardHoveredRef.current || popRef.current?.matches(':hover')) {
          owedRef.current = false;
          return;
        }
        if (selectingIn(popRef.current)) return;
        if (!closeAllowed(popRef.current)) return;
        dismissCard();
      }, 0);
    };
    window.addEventListener('pointerup', settle, true);
    window.addEventListener('pointercancel', settle, true);
    return () => {
      window.removeEventListener('pointerup', settle, true);
      window.removeEventListener('pointercancel', settle, true);
    };
    // dismissCard 只读 ref 与 setState，不会过期
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 看过了：水位推到这条最新的回信上，绿点和数字徽章立刻落下去 */
  const markSeen = (unit: MonitorUnit) => {
    // 无论是普通回信还是没有 replyId 的任务提醒，均记录最新水位（切勿使用 Date.now()，否则会把查看时间误当成活跃时间导致乱跳排序）
    const fallbackId = unit.lastReplyId || `read:${unit.at || 0}`;
    seenRef.current[unit.id] = { id: fallbackId, at: unit.lastReplyAt || unit.replyAt || unit.at || 0 };
    saveSeen(seenRef.current, savedSeenRef);
    setUnits((us) => us.map((u) => (u.id === unit.id ? { ...u, unread: 0 } : u)));
  };

  /** 一键全清：所有单位的水位推到各自最新，消除孤立/已失效未读状态 */
  const markAllSeen = () => {
    for (const u of units) {
      if (!u.unread) continue;
      const fallbackId = u.lastReplyId || `read:${u.at || 0}`;
      seenRef.current[u.id] = { id: fallbackId, at: u.lastReplyAt || u.replyAt || u.at || 0 };
    }
    saveSeen(seenRef.current, savedSeenRef);
    setUnits((us) => us.map((u) => ({ ...u, unread: 0 })));
  };

  /**
   * 行上按下指针的位置 —— 拖过就不再是"点击"（判据同收纳区：位移超过 6px 即算拖）。
   * 不这样拦一下，松手补的那个 click 会把卡片弹开，拖一次像做了两件事。
   */
  const rowDownRef = useRef<{ x: number; y: number } | null>(null);
  const rowMoved = (e: { clientX: number; clientY: number }) => {
    const d = rowDownRef.current;
    return !!d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6;
  };

  const handleClick = (e: React.MouseEvent, unit: MonitorUnit) => {
    if (rowMoved(e)) return; // 刚才是按住拖着走的，不算点
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setPopoverPos({ top: Math.min(Math.max(10, rect.top - 8), window.innerHeight - 440), left: rect.right + 10 });
    setActiveUnit(unit);
    setHoveredUnit(unit);
    // 单击只打开卡片/快捷通道，不标记已读 —— 只有真正点进面板（双击或点「跳转 ↗」）或者面板激活才算已读
    // 不自动聚焦：焦点一旦落进输入框，鼠标移开也得给键盘让路，卡片就赖着不走了
  };

  const jumpTo = async (open: () => Promise<boolean>) => {
    const request = ++jumpRequest.current;
    setJumpFailed(false);
    const opened = await open();
    if (request !== jumpRequest.current) return false;
    setJumpFailed(!opened);
    if (!opened) setOptimisticActiveId(null);
    return opened;
  };

  const handleDoubleClick = async (unit: MonitorUnit, e?: React.MouseEvent) => {
    if (e && rowMoved(e)) return; // 拖拽收尾的补发事件，不算双击
    closePopover();
    setOptimisticActiveId(unit.panelId || unit.id);
    if (await jumpTo(() => openOrWakeUnit(unit, wsRef.current, true))) markSeen(unit);
  };

  const handleDropNote = async (target: MonitorUnit, rawData: string) => {
    let note: { boardId?: string; noteId?: string; id?: string; text?: string; rawText?: string; delayMin?: number };
    try {
      const parsed = JSON.parse(rawData);
      note = parsed && typeof parsed === 'object' ? parsed : { text: rawData };
    } catch {
      note = { text: rawData };
    }

    const text = String(note.text || note.rawText || '').trim();
    if (!text) return;
    try {
      let panelId = target.panelId;
      if (target.kind === 'employee' && (!panelId || !wsRef.current?.panels?.[panelId])) {
        const opened = await api.ext.sectionAction('dispatch', 'note-recipient', 'open', target.id);
        if (opened.ok && opened.reply) panelId = opened.reply;
        else if (!panelId) throw new Error(opened.error || t('便签承办人的工作面无法打开'));
      }
      if (!panelId) return;

      const noteId = note.noteId || note.id;
      if (!note.boardId || !noteId) {
        const queued = await api.chat.enqueue(panelId, hasNotePrefix(text) ? text : `${NOTE_PREFIX}\n${text}`);
        if (!queued.ok) throw new Error(queued.error || t('便签派单失败'));
        return;
      }

      await noteAction('assign', {
        boardId: note.boardId, noteId, text, delayMin: note.delayMin,
        requestId: crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        target: { id: target.id, name: target.name, avatar: target.avatar, accent: target.accent, panelId },
      });
    } catch (error) {
      console.warn('[SidebarMonitor] 拖拽便签派单失败:', error);
    }
  };
  const handleSend = async (target: MonitorUnit | null) => {
    if (!quickInput.trim() || !target) return;
    setSending(true);
    const text = quickInput.trim();
    setQuickInput('');
    const cur = target.id;
    if (draftsRef.current[cur]) delete draftsRef.current[cur];

    try {
      const pId = target.panelId;
      const inWs = pId && wsRef.current?.panels && wsRef.current.panels[pId];
      if (inWs) {
        await api.chat.send(pId, text);
      } else {
        await openOrWakeUnit(target, wsRef.current);
        if (pId) {
          try {
            await api.chat.send(pId, text);
          } catch {}
        }
      }
    } catch {} finally {
      setSending(false);
    }
  };

  const togglePin = (id: string) => {
    const cur = pinsRef.current;
    const next = cur.has(id) ? [...cur].filter((x) => x !== id) : [id, ...cur];
    pinsRef.current = new Set(next);
    setPins(next);
    localStorage.setItem(PINS_KEY, JSON.stringify(next));
    setUnits((us) => sortUnits(us, pinsRef.current));
  };

  /** ⭐ 收藏/取消收藏面板：收藏后面板在列表中常驻，关闭后不从列表消失 */
  const toggleStar = (unit: MonitorUnit) => {
    const targetId = unit.panelId || unit.id;
    const cur = starredRef.current;
    const next = new Set(cur);
    const nextMeta = { ...starredMetaRef.current };
    if (next.has(targetId)) {
      next.delete(targetId);
      delete nextMeta[targetId];
    } else {
      next.add(targetId);
      nextMeta[targetId] = {
        id: targetId,
        name: unit.name,
        avatar: unit.avatar,
        accent: unit.accent,
        at: unit.at,
        replyAt: unit.replyAt,
        askingAt: unit.askingAt,
        lastMsg: unit.popoverText || unit.lastMsg,
      };
    }
    starredRef.current = next;
    starredMetaRef.current = nextMeta;
    setStarred(next);
    saveStarred(next);
    saveStarredMeta(nextMeta);
    setUnits((us) =>
      us.map((u) => {
        const uid = u.panelId || u.id;
        return uid === targetId ? { ...u, starred: next.has(targetId) } : u;
      })
    );
    setHoveredUnit((prev) => (prev && (prev.panelId || prev.id) === targetId ? { ...prev, starred: next.has(targetId) } : prev));
    setActiveUnit((prev) => (prev && (prev.panelId || prev.id) === targetId ? { ...prev, starred: next.has(targetId) } : prev));
  };

  /**
   * 浮窗中为面板重命名并同步持久化。
   *
   * **只认主进程的回执**：有真实面板的那一行，`api.panel.patch` 拒绝 / 抛 / 回 null
   * 一律算没改成 —— 编辑框与草稿原样留着、已保存的名字（列表行、卡片、收藏缓存）
   * 一个都不动，旁边给一句就地可重试的提示。
   * 从前这里是 `.catch(() => {})` 吞掉拒绝、后面照样把三处名字全改掉：
   * 用户以为改成功了，重启后标题还是旧的，收藏名与面板真实标题从此对不上。
   *
   * 纯本地的那一路（`cur.panelId` 为空、只有收藏元数据）没有可回执的对象，
   * 照旧直接写本地，一个字没变。
   */
  const saveRename = async () => {
    const cur = hoveredUnit || activeUnit;
    if (!cur) return;
    const trimmed = editingName.trim();
    if (!trimmed || trimmed === cur.name) {
      setEditingId(null);
      setRenameError(null);
      return;
    }

    const pId = cur.panelId || cur.id;
    if (cur.panelId) {
      // 回车与失焦会连着来两次：只认最后那一次的回执，迟到的旧结局不许改写现场
      const seq = ++renameSeqRef.current;
      let failed = '';
      try {
        const saved = await api.panel.patch(cur.panelId, { title: trimmed });
        if (!saved) failed = t('主进程里没有这块面板');
        else if (typeof saved.title === 'string' && saved.title !== trimmed) failed = t('主进程存下来的标题和这次的不一样');
      } catch (err) {
        failed = errLine(err);
      }
      if (renameSeqRef.current !== seq) return;
      if (failed) {
        // 没改成：草稿与编辑框都留着（同一个 id 挂回去，输入框不收起），提示就地重试
        setEditingId(cur.id);
        setEditingName(trimmed);
        setRenameError({ id: cur.id, why: failed });
        return;
      }
    }
    setEditingId(null);
    setRenameError(null);
    if (starredMetaRef.current[pId]) {
      starredMetaRef.current[pId].name = trimmed;
      saveStarredMeta(starredMetaRef.current);
    }
    setHoveredUnit((prev) => (prev && (prev.panelId || prev.id) === pId ? { ...prev, name: trimmed } : prev));
    setActiveUnit((prev) => (prev && (prev.panelId || prev.id) === pId ? { ...prev, name: trimmed } : prev));
    setUnits((us) => us.map((u) => ((u.panelId || u.id) === pId ? { ...u, name: trimmed } : u)));
  };

  /** 收起卡片（Esc、点别处都走这儿）。草稿先存档，下次悬回同一行还在 */
  const closePopover = () => {
    const cur = activeUnitRef.current;
    if (cur) draftsRef.current[cur.id] = quickInputRef.current;
    setActiveUnit(null);
    setHoveredUnit(null);
    setPopoverPos(null);
    setQuickInput('');
  };

  /**
   * 除了"光标移开"，再多两条散的路径：Esc、以及点卡片和侧栏之外的任何地方。
   *
   * 光标移开是主路（注意力转移就该自己消失）；这两条是给键盘用户和
   * "鼠标停在别处顺手一点"补的，免得非得把光标挪回来才能让卡片走。
   */
  useEffect(() => {
    if (!popoverPos) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closePopover();
      }
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (popRef.current?.contains(t)) return;
      if (rootRef.current?.contains(t)) return;
      closePopover();
    };
    window.addEventListener('keydown', onKey, true);
    // 捕获阶段：别等别的处理器先把事件吃了
    document.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [popoverPos]);

  const currentDisplay = hoveredUnit || activeUnit;
  const workingCount = units.filter((u) => u.status === 'working').length;
  const unreadTotal = units.reduce((n, u) => n + (u.unread || 0), 0);
  const q = isExpanded ? query.trim().toLowerCase() : '';
  const match = (u: MonitorUnit) =>
    `${u.name} ${u.dept || ''} ${u.role || ''} ${u.taskSnippet || ''} ${u.lastMsg || ''}`.toLowerCase().includes(q);

  /**
   * 两屏的取法（跟 eschart 一个道理：同一份名册的两种问法）。
   *
   *   最近会话 —— 眼下还有一块活着的面板就摆谁。员工和普通面板**待遇完全一样**：
   *             一块面板关掉就从这儿消失（收藏过的除外，那是用户点的"别丢"）。
   *             顺序原封不动交给 sortUnits（置顶 > 待 confirm > 最新说话）。
   *   通讯录   —— 编制里的**全部**员工，一块面板都没有也在；普通面板不进来。
   *             按部门分块，块内也照 sortUnits 排，所以"谁在等你"永远浮在部门最上面。
   *
   * 搜索在两屏里都只管过滤，不改变分屏规则。
   */
  const recent = units.filter((u) => {
    if (!q || match(u)) {
      // 员工：面板关掉就不在这屏 —— 去通讯录找他（那儿始终是全员）
      if ((u.kind || 'panel') === 'employee') return Boolean(u.alive);
      // 普通面板：关掉也不再显示，除非用户点过"收藏常驻"
      return Boolean(u.alive) || Boolean(u.starred);
    }
    return false;
  });
  const people = units.filter((u) => (u.kind || 'panel') === 'employee' && (!q || match(u)));
  /**
   * 折叠成 48px 头像栏时**只走最近会话**：那一栏没有切换条、也放不下部门小标题，
   * 让人在那儿看见几个"没有面板的员工头像"只会更懵。
   */
  const inBook = isExpanded && view === 'book';
  const shown = inBook ? people : recent;

  const bookGroups = useMemo(() => {
    const out: { dept: string; items: MonitorUnit[] }[] = [];
    for (const u of people) {
      const dept = u.dept || t('未分配部门');
      const g = out.find((x) => x.dept === dept);
      if (g) g.items.push(u);
      else out.push({ dept, items: [u] });
    }
    return out;
  }, [people]);

  /**
   * 屏幕上真正要铺的那一列：最近会话是一串行，通讯录是「部门标题 + 该部门的人」。
   * 两种摊平成同一种结构，下面那套行渲染（含 FLIP 动画、拖动、悬停卡片）就只用写一遍。
   *
   * 夜班工单放在最近会话顶部，便于查看新排工单、修改模型或撤单。
   * 它们不参与 sortUnits：工单的先后由「谁先排的」定，跟会话的说话时间不是一回事。
   */
  const listRows = useMemo(() => {
    if (inBook) {
      return bookGroups.flatMap((g) => [
        { t: 'head' as const, k: `head:${g.dept}`, dept: g.dept, count: g.items.length },
        ...g.items.map((u) => ({ t: 'unit' as const, k: u.id, u })),
      ]);
    }
    const nightRows = isExpanded && !inBook
      ? nightOrders
        .filter((o) => !q || `${o.title} ${o.goal} ${o.model} ${o.preset}`.toLowerCase().includes(q))
        .map((o) => ({ t: 'night' as const, k: `night:${o.orderId}`, o }))
      : [];
    return [...nightRows, ...shown.map((u) => ({ t: 'unit' as const, k: u.id, u }))];
  }, [inBook, bookGroups, shown, nightOrders, q, isExpanded]);

  useLayoutEffect(() => {
    const prevTops = prevTopsRef.current;
    const currentEls = itemElsRef.current;
    const nextTops = new Map<string, number>();

    currentEls.forEach((el, id) => {
      const currentTop = el.offsetTop;
      nextTops.set(id, currentTop);

      const prevTop = prevTops.get(id);
      if (prevTop !== undefined) {
        const deltaY = prevTop - currentTop;
        if (Math.abs(deltaY) > 1) {
          // 1. Invert: 将卡片瞬间反转到重排前的物理位置
          el.style.transform = `translateY(${deltaY}px)`;
          el.style.transition = 'none';
          if (deltaY > 0) {
            // 向上跃升的卡片适度提升层级，避免被下移卡片遮盖
            el.style.zIndex = '3';
          }

          // 强制同步 Reflow 提交初始位置
          void el.offsetHeight;

          // 2. Play: 下一帧以阻尼贝塞尔曲线平滑滑动回目标新位置
          requestAnimationFrame(() => {
            el.style.transition = 'transform 0.36s cubic-bezier(0.16, 1, 0.3, 1)';
            el.style.transform = '';

            const onEnd = () => {
              el.style.transition = '';
              el.style.zIndex = '';
              el.removeEventListener('transitionend', onEnd);
            };
            el.addEventListener('transitionend', onEnd);
          });
        }
      }
    });

    prevTopsRef.current = nextTops;
  }, [listRows]);

  return (
    <aside ref={rootRef} className={`sidebar-monitor-root ${isExpanded ? 'is-expanded' : 'is-collapsed'}`}>
      <div className="sbm-head">
        <button className="sbm-toggle-btn" onClick={toggleExpand} title={isExpanded ? t('折叠为头像栏') : t('展开信息栏')}>
          {isExpanded ? '◀' : '▶'}
        </button>
        {isExpanded && (
          <>
            {searchOpen ? (
              <div className="sbm-head-search">
                <input
                  ref={searchInputRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('搜索成员 / 面板…')}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setQuery('');
                      setSearchOpen(false);
                    }
                  }}
                />
                {query && (
                  <button className="sbm-head-search-clear" onClick={() => setQuery('')} title={t('清空')}>
                    ✕
                  </button>
                )}
                <button
                  className="sbm-head-search-close"
                  onClick={() => {
                    setQuery('');
                    setSearchOpen(false);
                  }}
                  title={t('关闭搜索')}
                >
                  ✕
                </button>
              </div>
            ) : (
              <>
                <span className="sbm-head-title" title={snapBad || undefined}>
                  {snapBad ? t('成员列表 ⚠') : t('成员列表')}
                </span>
                <span style={{ flex: 1 }} />
                {snapBad ? <span className="sbm-warn" title={snapBad}>{t('快照异常')}</span> : null}
                {workingCount > 0 && <span className="sbm-busy-tag"><i />{workingCount}</span>}
                {unreadTotal > 0 && (
                  <button className="sbm-readall-btn" onClick={markAllSeen} title={t('全部标记为已读')}>
                    {t('全部已读')}
                  </button>
                )}
                <button
                  className={`sbm-toggle-btn ${query ? 'is-active' : ''}`}
                  onClick={() => {
                    setSearchOpen(true);
                    setTimeout(() => searchInputRef.current?.focus(), 50);
                  }}
                  title={t('搜索成员 / 面板')}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="6.5" cy="6.5" r="4.5" />
                    <line x1="10" y1="10" x2="14.5" y2="14.5" />
                  </svg>
                </button>
                <button className="sbm-toggle-btn sbm-hide-btn" onClick={onHide} title={t('彻底隐藏（Ctrl+B 可调出）')}>
                  ✕
                </button>
              </>
            )}
          </>
        )}
      </div>

      {/*
        两屏切换（跟着 eschat 的路子：同一个名册的两种问法）。
        不放顶栏里 —— 顶栏已经有 ◀ / 搜索 / 全部已读 / ✕ 四个按钮，
        236px 里再挤两个 tab 会全挤成小方块。单独一行，各占一半，点着不费劲。
        折叠成头像栏（48px）时整条不出现：那一栏只挂头像，没有"页"的概念。
      */}
      {isExpanded && (
        <div className="sbm-views">
          {([
            { key: 'recent' as const, label: t('最近会话'), n: recent.length + nightOrders.length, tip: t('手上有开着的面板的，按最新说话排；排着的夜班工单也在这一屏') },
            { key: 'book' as const, label: t('通讯录'), n: people.length, tip: t('编制里的全部员工，按部门排') },
          ]).map((tab) => {
            const on = view === tab.key;
            // 不在这屏、但那屏里有人在等你 —— 给个黄点，免得一屏看太平
            const otherPing = !on && (tab.key === 'book' ? people : recent).some((u) => u.ask);
            return (
              <button
                key={tab.key}
                className={`sbm-view ${on ? 'is-on' : ''}`}
                onClick={() => switchView(tab.key)}
                title={tab.tip}
              >
                {tab.label}
                <em className="sbm-view-n">{tab.n}</em>
                {otherPing && <i className="sbm-view-ping" />}
              </button>
            );
          })}
        </div>
      )}
      {jumpFailed && <span className="sbm-warn" role="status">{t('打不开')}</span>}
      <div className="sbm-list" onClick={() => activeUnit && closePopover()}>
        {listRows.map((row) => {
          /*
           * 夜班工单那一行：**淡绿底**，跟会话行同一个尺寸与排版。
           *
           * **这一行只是显示**：淡绿底 + 月亮头像 + 状态 / 分身 / 模型三个小标签。
           * 换模型、撤单这些都在夜班面板里做 —— 点这一行就跳过去（用户的话：
           * "用户点进去调不就行了"）。
           */
          if (row.t === 'night') {
            const o = row.o;
            const running = o.status === 'running' || o.status === 'verifying';
            const label = o.preset ? PRESET_TEXT[o.preset] || o.preset : '';
            return (
              <div
                key={row.k}
                ref={(el) => {
                  if (el) itemElsRef.current.set(row.k, el);
                  else itemElsRef.current.delete(row.k);
                }}
                data-unit-id={row.k}
                data-panel-id={o.ownerPanelId}
                className={`sbm-item is-night ${running ? 'is-working' : ''}`}
                title={t('夜班工单：{s}（点一下跳到排它的那块面板）', { s: NIGHT_TEXT[o.status] || o.status })}
                onClick={(e) => {
                  e.stopPropagation();
                  void jumpTo(() => focusConversationPanel(o.ownerPanelId));
                }}
              >
                <div className={`sbm-avatar-box ${running ? 'is-working' : ''}`}>
                  <div className="sbm-avatar-circle sbm-avatar-night">🌙</div>
                  <div className={`sbm-dot ${running ? 'working' : 'waiting'}`} />
                </div>
                <div className="sbm-expanded-info">
                  <div className="sbm-name-row">
                    <span className="sbm-name">{o.title}</span>
                    <span className="sbm-time">{formatRelativeTime(o.createdAt)}</span>
                  </div>
                  <div className="sbm-snippet">
                    <span className="sbm-night-tag">{NIGHT_TEXT[o.status] || o.status}</span>
                    {label && <span className="sbm-night-tag is-preset">{t('分身：{n}', { n: label })}</span>}
                    {o.fallbackModel || o.model ? (
                      <span className="sbm-night-model">{modelLabel(o.model || o.fallbackModel)}</span>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          }
          // 通讯录里的部门小标题（最近会话那一屏不插这种行）
          if (row.t === 'head') {
            return (
              <div key={row.k} className="sbm-dept">
                <span className="sbm-dept-name">{row.dept}</span>
                <span className="sbm-dept-count">{row.count}</span>
              </div>
            );
          }
          const unit = row.u;
          const dot = dotOf(unit);
          const isWorking = dot === 'working';
          const pinned = pins.includes(unit.id);
          const initial = unit.name ? unit.name.trim().charAt(0) : '?';
          /** 这块会话自己挂着定时任务 → 整行淡橘黄打底（没挂的行一个字都不变） */
          const hasSched = schedPanels.has(unit.panelId || unit.id);
          const isInReview =
            (optimisticActiveId ? (unit.panelId === optimisticActiveId || unit.id === optimisticActiveId) : false) ||
            (unit.panelId ? visibleActivePanels.has(unit.panelId) : false) ||
            visibleActivePanels.has(unit.id);

          return (
            <div
              key={unit.id}
              ref={(el) => {
                if (el) itemElsRef.current.set(unit.id, el);
                else itemElsRef.current.delete(unit.id);
              }}
              data-unit-id={unit.id}
              data-panel-id={unit.panelId || ''}
              title={unit.panelId ? t('{s}（按住可拖到布局里挪动 / 在落点打开）', { s: unit.statusText }) : unit.statusText}
              className={`sbm-item is-${dot} ${isWorking ? 'is-active' : ''} ${pinned ? 'is-pinned' : ''} ${isInReview ? 'is-in-review' : ''} ${hasSched ? 'is-sched' : ''} ${dragOverUnitId === unit.id ? 'is-drag-target' : ''}${unit.panelId && onGrab ? ' is-grabbable' : ''}${draggingPanelId && unit.panelId === draggingPanelId ? ' is-dragging' : ''}`}
              onPointerDown={(e) => {
                rowDownRef.current = { x: e.clientX, y: e.clientY };
                if (unit.panelId && e.button === 0 && onGrab) {
                  const p = ws?.panels?.[unit.panelId];
                  onGrab(unit.panelId, unit.name, p ? (p.hidden ? 'hidden' : 'visible') : 'closed', e, {
                    accent: unit.accent,
                    avatar: unit.avatar,
                  });
                }
              }}
              onMouseEnter={(e) => handleMouseEnter(e, unit)}
              onMouseLeave={handleMouseLeave}
              onClick={(e) => handleClick(e, unit)}
              onDoubleClick={(e) => handleDoubleClick(unit, e)}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
              }}
              onDragEnter={() => setDragOverUnitId(unit.id)}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                if (dragOverUnitId === unit.id) setDragOverUnitId(null);
              }}
              onDrop={async (e) => {
                e.preventDefault();
                setDragOverUnitId(null);
                const noteJson = e.dataTransfer.getData('application/x-ensoul-note');
                const text = noteJson || e.dataTransfer.getData('text/plain');
                if (text) {
                  await handleDropNote(unit, text);
                }
              }}
            >
              <div className={`sbm-avatar-box ${isWorking ? 'is-working' : ''}`}>
                <div className="sbm-avatar-circle" style={{ backgroundColor: unit.accent || '#475569' }}>
                  {unit.avatar ? <img src={unit.avatar} alt="" /> : initial}
                </div>
                {unit.starred && (
                  <div className="sbm-avatar-star" title={t('已收藏常驻')}>
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path
                        d="M 10.7 5.1 Q 12.0 3.0 13.3 5.1 L 14.2 6.4 Q 15.1 7.8 16.6 8.2 L 18.1 8.6 Q 20.6 9.2 19.0 11.1 L 18.0 12.4 Q 16.9 13.6 17.0 15.2 L 17.1 16.8 Q 17.3 19.3 15.0 18.4 L 13.5 17.8 Q 12.0 17.2 10.5 17.8 L 9.0 18.4 Q 6.7 19.3 6.9 16.8 L 7.0 15.2 Q 7.1 13.6 6.0 12.4 L 5.0 11.1 Q 3.4 9.2 5.9 8.6 L 7.4 8.2 Q 8.9 7.8 9.8 6.4 Z"
                        fill="currentColor"
                        stroke="#1e293b"
                        strokeWidth="1.6"
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    </svg>
                  </div>
                )}
                <div className={`sbm-dot ${dot}`} />
                {unit.unread && unit.unread > 0 ? (
                  <span className="sbm-badge">{unit.unread}</span>
                ) : unit.ask ? (
                  <span
                    className={`sbm-badge is-ask${unit.askStale ? ' is-stale' : ''}`}
                    /* 沿用上一次读数时，悬停文字里已经写着「暂未刷新」 */
                    title={unit.statusText}
                  >
                    {unit.askQuestions ? '?' : '!'}
                  </span>
                ) : null}
              </div>

              <div className="sbm-expanded-info">
                <div className="sbm-name-row">
                  <span className="sbm-name">{unit.name}</span>
                  <button
                    className={`sbm-pin-btn ${pinned ? 'is-on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePin(unit.id);
                    }}
                    title={pinned ? t('取消置顶') : t('置顶')}
                  >
                    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        d={pinned ? 'M4 1.5h8L10.6 6l1.9 2v1.4H3.5V8L5.4 6 4 1.5Z' : 'M4.7 1.5h6.6L10 6l1.8 1.9v1.3H4.2V7.9L6 6 4.7 1.5Z'}
                        fill={pinned ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinejoin="round"
                      />
                      <path d="M8 9v5.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                    </svg>
                  </button>
                  <span className="sbm-time">{formatRelativeTime(Math.max(unit.replyAt || 0, unit.askingAt || 0, unit.at || 0))}</span>
                </div>
                <div className={`sbm-snippet ${unit.ask ? 'is-ask-snippet' : ''}`}>
                  {unit.ask ? (
                    <>
                      <span className="sbm-ask-tag">{unit.askQuestions ? t('待选择') : t('待确认')}</span>
                      {unit.askStale && (
                        <span className="sbm-ask-stale" title={t('这一拍没读到主进程的待确认状态，显示的还是上一次那份')}>
                          {t('暂未刷新')}
                        </span>
                      )}
                      <span className="sbm-ask-text">{unit.askText || unit.taskSnippet}</span>
                    </>
                  ) : (
                    unit.taskSnippet || t('暂无动态')
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {listRows.length === 0 && isExpanded && (
          <div className="sbm-empty">
            {inBook
              ? (units.some((u) => (u.kind || 'panel') === 'employee') ? t('没有匹配的成员') : t('通讯录里还没有员工'))
              : (units.length === 0 ? t('夜班也没有排着的活') : q ? t('没有匹配的成员') : t('手上没有开着的面板'))}
          </div>
        )}
      </div>

      {currentDisplay &&
        popoverPos &&
        createPortal(
          <div
            ref={popRef}
            className="sbm-popover"
            style={{ top: `${popoverPos.top}px`, left: `${popoverPos.left}px` }}
            onMouseEnter={() => {
              cardHoveredRef.current = true;
              if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
            }}
            onMouseLeave={() => {
              cardHoveredRef.current = false;
              handleMouseLeave();
            }}
          >
            <div className="sbm-pop-head">
              <div className="sbm-pop-title">
                {editingId === currentDisplay.id ? (
                  <input
                    ref={editNameInputRef}
                    className="sbm-pop-name-input"
                    value={editingName}
                    onChange={(e) => setEditingName(e.target.value)}
                    onBlur={saveRename}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveRename();
                      if (e.key === 'Escape') {
                        setEditingId(null);
                        setRenameError(null);
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                    autoFocus
                  />
                ) : (
                  <div
                    className="sbm-pop-name-wrap"
                    onClick={() => {
                      setEditingName(currentDisplay.name);
                      setEditingId(currentDisplay.id);
                      setRenameError(null);
                      setTimeout(() => editNameInputRef.current?.select(), 50);
                    }}
                    title={t('点击修改名称')}
                  >
                    <span className="sbm-pop-name">{currentDisplay.name}</span>
                    <button
                      className="sbm-pop-edit-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingName(currentDisplay.name);
                        setEditingId(currentDisplay.id);
                        setRenameError(null);
                        setTimeout(() => editNameInputRef.current?.select(), 50);
                      }}
                      title={t('重命名')}
                    >
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M11.5 2.5a1.8 1.8 0 0 1 2.5 2.5L5 14l-4 1 1-4 9.5-9.5z" />
                      </svg>
                    </button>
                  </div>
                )}
                {currentDisplay.dept && <span className="sbm-pop-dept">{currentDisplay.dept}</span>}
                <button
                  className={`sbm-pop-star ${starred.has(currentDisplay.panelId || currentDisplay.id) ? 'is-on' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleStar(currentDisplay);
                  }}
                  title={starred.has(currentDisplay.panelId || currentDisplay.id) ? t('已收藏（关闭后在列表中常驻）') : t('收藏此面板（关闭后在列表中常驻）')}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill={starred.has(currentDisplay.panelId || currentDisplay.id) ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
                    <path d="M8 1.8l1.8 3.9 4.3.6-3.1 3 0.7 4.3L8 11.6l-3.7 2 0.7-4.3-3.1-3 4.3-.6L8 1.8z" />
                  </svg>
                </button>
              </div>
              <button className="sbm-pop-jump" onClick={() => handleDoubleClick(currentDisplay)}>
                {t('跳转')}
              </button>
            </div>

            {renameError && renameError.id === currentDisplay.id ? (
              <div className="sbm-pop-rename-err" role="alert">
                <span className="sbm-pop-rename-err-text">{t('改名没保存：{why}', { why: renameError.why })}</span>
                <button
                  className="sbm-pop-rename-retry"
                  /* 按下别把输入框的 onBlur 先触发一次 —— 一次点击只发一次回执 */
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { void saveRename(); }}
                >
                  {t('重试')}
                </button>
              </div>
            ) : null}

            <div className="sbm-pop-body">
              <div className="sbm-pop-status">
                <b style={{ color: dotColor(dotOf(currentDisplay)) }}>
                  ● {currentDisplay.statusText}
                </b>
                <span>{formatRelativeTime(Math.max(currentDisplay.replyAt || 0, currentDisplay.askingAt || 0, currentDisplay.at || 0))}</span>
              </div>

              {currentDisplay.lastImage && (
                <div className="sbm-pop-image-wrap">
                  <img
                    src={toShotUrl(currentDisplay.lastImage)}
                    alt=""
                    className="sbm-pop-image"
                    title={t('最新对话图片')}
                  />
                </div>
              )}

              {currentDisplay.ask ? (
                <div className="sbm-pop-block is-ask">
                  <div className="sbm-pop-block-label" style={{ color: '#eab308', fontWeight: 600 }}>
                    {currentDisplay.askQuestions ? t('【等待您的选择】') : t('【请您确认】')}
                  </div>
                  <div className="sbm-pop-block-text" style={{ fontWeight: 500 }}>
                    {currentDisplay.askText || currentDisplay.taskSnippet || t('有待处理的提问，请进入面板选择或确认')}
                  </div>
                  {currentDisplay.askStale && (
                    <div className="sbm-pop-ask-stale">
                      {t('暂未刷新：这一拍没读到主进程的待确认状态，上面是上一次读到的内容 —— 还是进面板看实时的那一份。')}
                    </div>
                  )}
                </div>
              ) : currentDisplay.popoverText ? (
                <div className={`sbm-pop-block ${currentDisplay.status === 'working' ? 'is-active' : ''}`}>
                  <div className="sbm-pop-block-label">{currentDisplay.status === 'working' ? t('正在推进') : t('最新内容')}</div>
                  <div className="sbm-pop-block-text">{currentDisplay.popoverText}</div>
                </div>
              ) : currentDisplay.taskSnippet ? (
                <div className="sbm-pop-block is-active">
                  <div className="sbm-pop-block-label">{t('正在推进')}</div>
                  <div className="sbm-pop-block-text">{currentDisplay.taskSnippet}</div>
                </div>
              ) : currentDisplay.lastMsg ? (
                <div className="sbm-pop-block">
                  <div className="sbm-pop-block-label">{t('最新发言')}</div>
                  <div className="sbm-pop-block-text">{currentDisplay.lastMsg}</div>
                </div>
              ) : (
                <div className="sbm-pop-empty">{t('暂无活跃任务')}</div>
              )}
            </div>

            <div className="sbm-pop-input">
              <input
                ref={inputRef}
                placeholder={t('发指令给 {name}…', { name: currentDisplay.name })}
                value={quickInput}
                onChange={(e) => setQuickInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSend(currentDisplay);
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    closePopover();
                  }
                }}
              />
              <button className="sbm-send-btn" onClick={() => handleSend(currentDisplay)} disabled={sending}>
                {t('发送')}
              </button>
            </div>
          </div>,
          document.body
        )}
    </aside>
  );
}
