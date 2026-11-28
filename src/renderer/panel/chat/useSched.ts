import { useEffect, useState } from 'react';
import { api } from '../../core/api';
import { t } from '../../core/i18n';

/**
 * 定时任务从哪儿来 —— 读白板插件写下的那份文件（`.ensoul/state/whiteboard.json`）。
 *
 * 白板上的一种块（hook）就是一条任务：什么时候动 + 动的时候做什么。
 * 每一块上记着它是**在哪块面板里被建出来的**（`panelId`，由 `whiteboard_node`
 * 工具在调用时自动带上 —— 用户让助手"每天 8 点跑个构建"，卡就挂在他说话的那块
 * 会话上）。所以这里按 panelId 过滤：只把**本面板自己的**任务捞出来。
 *
 * 跟 useHist / useNotes 一个路子：每 1.5 秒当一只笨眼睛读一次，内容没变就不 setState。
 * 插件没装、文件不在 → 空数组，一个字都不报错，那一栏只是不出现。
 */
const FILE = '.ensoul/state/whiteboard.json';
/**
 * 界面对白板的动作写这儿，插件每秒来取一次（见 plugins/schedule 的 drainCmds）。
 * **不能直接改上面那份 state** —— 白板那头每秒也在读-改-写它，两边同时写会互相盖掉；
 * 而且 seq 认领、级联销毁、重排下一跳这些判断都得由插件那份权威的账来做。
 */
const CMD = '.ensoul/state/whiteboard.cmd.json';
const TICK_MS = 1500;

export interface SchedHook {
  when: { type: string; every: number; at: string; days: number[]; idle: number };
  do: {
    type: string;
    cmds: string[];
    panelId: string;
    text: string;
    newKind: string;
    newTitle: string;
  };
  stop: string;
  times: number;
  after: number;
  dieAt: number;
  faded?: boolean;
  note?: string;
}

export interface SchedItem {
  id: string;
  /** 用户输入的任务描述。 */
  text: string;
  hook: SchedHook;
  /** 下一跳要在什么时候（毫秒时间戳；0 = 没有固定时刻，如手动 / 启动时） */
  armed: number;
  born: number;
  runs: number;
}

/** 从整份白板里挑出**属于这块面板**的、还活着的块 */
function pick(text: string, panelId: string): SchedItem[] {
  if (!text || !panelId) return [];
  let board: any = null;
  try {
    board = JSON.parse(text);
  } catch {
    return [];
  }
  const nodes = Array.isArray(board?.nodes) ? board.nodes : [];
  const out: SchedItem[] = [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    // 不是这块面板建的 → 不归它
    if (String(n.panelId || '') !== panelId) continue;
    // 没逻辑 / 逻辑是老的 / 被停用 → 不算定时任务
    if (!n.hook || n.hook.faded || n.enabled === false) continue;
    // 只认有「什么时候」的那种；没有 when 的块在白板里也跑不起来
    if (!n.hook.when || typeof n.hook.when !== 'object') continue;
    out.push({
      id: String(n.id || ''),
      text: String(n.text || ''),
      hook: n.hook as SchedHook,
      armed: Number(n.armed) || 0,
      born: Number(n.born) || 0,
      runs: Math.max(0, Math.floor(Number(n.runs) || 0)),
    });
  }
  return out.sort((a, b) => (a.armed || Infinity) - (b.armed || Infinity));
}

export function useSched(panelId: string): SchedItem[] {
  const [items, setItems] = useState<SchedItem[]>([]);

  useEffect(() => {
    let alive = true;
    let last = '';
    if (!panelId) {
      setItems([]);
      return;
    }
    const tick = async () => {
      const text = await api.fs.read(FILE).catch(() => '');
      if (!alive) return;
      if (text === last) return;
      last = text;
      setItems(pick(text, panelId));
    };
    void tick();
    const timer = setInterval(() => void tick(), TICK_MS);
    // 自己刚发过命令：别等下一拍（1.5 秒），立刻重读一次 —— 改完/删完当场见结果
    const mine = () => { last = ''; void tick(); };
    listeners.add(mine);
    return () => {
      alive = false;
      clearInterval(timer);
      listeners.delete(mine);
    };
  }, [panelId]);

  return items;
}

/** 正在看这块面板的那几份 useSched（发过命令后叫它们立刻重读） */
const listeners = new Set<() => void>();

/**
 * 现读一次白板上**这一条**的最新样子（卡片保存前对版本用）。
 *
 * 为什么要它：卡片编辑是三方合并（见 schedMerge.ts），合并的底是"开始编辑那一刻的版本"。
 * 保存前如果不现读一次、只信 props，那 props 最老能差 1.5 秒 —— 白板在这 1.5 秒里
 * 又改了一次，保存就会把中间那一版**静默盖掉**。所以判据必须是**此刻的同步真值**。
 *
 * 返回 `null` 表示**这一拍没读到**（文件读不出来 / 解析不了 / 这条已经不在白板上了）——
 * 调用方不许把 null 当成"没有更新"，要按"没读到"处理（退回上一版照样比一次、并说一句）。
 */
export async function readSchedLive(id: string): Promise<{ text: string; hook: SchedHook } | null> {
  let text = '';
  try {
    text = await api.fs.read(FILE);
  } catch {
    return null;
  }
  let board: any = null;
  try {
    board = JSON.parse(text || '');
  } catch {
    return null;
  }
  const nodes = Array.isArray(board?.nodes) ? board.nodes : [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object' || String(n.id || '') !== id) continue;
    if (!n.hook || typeof n.hook !== 'object') return null;
    return { text: String(n.text || ''), hook: n.hook as SchedHook };
  }
  return null;
}

let seq = 0;

/**
 * 让插件改一块 / 删一块 —— 跟白板界面走的是**同一条命令队列**。
 *
 * 为什么不直接改 state 文件：插件每秒也在读-改-写它，两边同时写会互相盖掉；
 * 而且"什么时候动了就重排下一跳""级联销毁下游""留墓碑"这些都得由插件那份
 * 权威的账来做。界面只管说，插件照它的规矩办。
 */
export async function sendSchedCmd(
  cmd: 'save' | 'delete',
  id: string,
  patch?: { text?: string; hook?: SchedHook },
): Promise<void> {
  let cur: any = {};
  try {
    cur = JSON.parse((await api.fs.read(CMD)) || '{}');
  } catch {
    cur = {};
  }
  const cmds = Array.isArray(cur?.cmds) ? cur.cmds : [];
  seq = Math.max(seq, Number(cur?.seq) || 0) + 1;
  cmds.push(Object.assign({ seq, at: Date.now(), cmd, id }, patch ? { patch } : {}));
  await api.fs.write(CMD, JSON.stringify({ seq, cmds: cmds.slice(-40) }));
  // 给插件一拍的时间取走，再叫自己这边重读（取不到也没关系，1.5 秒后的常规轮询会补上）
  setTimeout(() => listeners.forEach((f) => f()), 260);
}

// ── 说人话 ──────────────────────────────────────────────────────────────
//
// 卡片只有 176px 宽，所以这两句尽量短：一句说「什么时候」，一句说「干什么」。

const WEEK = () => [t('日'), t('一'), t('二'), t('三'), t('四'), t('五'), t('六')];

/** 秒 → 短说：3 天 / 2 时 / 15 分 / 30 秒 */
function short(sec: number): string {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  if (n >= 86400 && n % 86400 === 0) return `${n / 86400} ${t('天')}`;
  if (n >= 3600 && n % 3600 === 0) return `${n / 3600} ${t('时')}`;
  if (n >= 60 && n % 60 === 0) return `${n / 60} ${t('分')}`;
  return `${n} ${t('秒')}`;
}

/** 什么时候动 */
export function schedWhen(h: SchedHook): string {
  const w = h.when;
  if (w.type === 'every') return `${t('每')} ${short(w.every)}`;
  if (w.type === 'at') return `${t('每天')} ${w.at || '09:00'}`;
  if (w.type === 'days') {
    const d = (Array.isArray(w.days) ? w.days : []).map((i) => WEEK()[i] || '').join('');
    return `${t('每周')}${d || '？'} ${w.at || '09:00'}`;
  }
  if (w.type === 'idle') return `${t('静下来')} ${w.idle} ${t('分钟后')}`;
  if (w.type === 'startup') return t('软件启动时');
  if (w.type === 'manual') return t('等信号 / 手动');
  return t('某个时刻');
}

/** 干什么 */
export function schedWhat(h: SchedHook): string {
  const d = h.do;
  if (d.type === 'cmd') {
    const c = Array.isArray(d.cmds) ? d.cmds : [];
    return c.length ? `${t('跑')} ${c[0]}` : t('跑命令（还没写）');
  }
  if (d.type === 'panel') return t('把话交给另一块面板');
  if (d.type === 'new') return t('开一块新面板');
  if (d.type === 'signal') return t('发出触发信号');
  return t('记一笔到对话里');
}

/** 还剩多久（毫秒 → 一句话）。已经过点、或者本来没有固定时刻，给空串 */
export function schedCountdown(it: SchedItem, now: number): string {
  if (!it.armed) return '';
  const ms = it.armed - now;
  if (ms <= 0) return t('即将触发');
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} ${t('秒后')}`;
  if (s < 3600) return `${Math.floor(s / 60)} ${t('分钟后')}`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m ? `${h} ${t('时')} ${m} ${t('分后')}` : `${h} ${t('时后')}`;
  }
  return `${Math.floor(s / 86400)} ${t('天后')}`;
}
