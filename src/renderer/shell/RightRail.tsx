import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { pollWhenVisible } from '../core/visible-poll';
import { panelAvatarUrl } from '../panel/panelAvatarUrl';
import { renderMarkdown } from '../ui/markdown';
import './RightRail.css';

/**
 * 右侧边栏显示 Ebot 的单条对话流，样式由独立的 `ebchat-*` 类管理。
 *
 * 消息写入 `state.chat`，由插件在后台面板执行，回复再写回同一条对话流。
 * 用户消息右对齐，Ebot 回复左对齐，排班结算和提醒居中。
 * 对话流显示回复正文，工具调用和思考过程保留在执行面板。
 */

interface Job {
  id: string;
  title: string;
  kind: 'run' | 'watch' | 'remind';
  every: number;
  dailyAt: string;
  status: 'active' | 'paused';
  nextAt: number;
  runNowAt: number;
  lastAt: number;
  runs: number;
  lastOk: boolean | null;
  /** 本轮任务目标，对应任务编辑卡中的正文输入框。 */
  prompt: string;
  /** 交什么（一句话） */
  resultHint: string;
  /** 自检命令（退出码 0 才算过） */
  verify: string;
  /** remind 那一类到点要说的话 */
  remind: string;
  /** watch 那一类要盯的目标 */
  watch: string;
  /** 这一件用哪个模型（`提供方::模型`；空 = 跟 Ebot 的参数走） */
  model: string;
  /** 跑在哪：own 复用同一块 / new 每轮新开 / ebot 后台线 */
  runIn: string;
  /** 跑多少次就停（0 = 一直跑） */
  maxRuns: number;
  /**
   * **上次检查 / 上次交付是两个时刻**。
   *
   * `lastAt` 一直只有一个含义：这一轮什么时候**开跑**的。可界面写「最近一次」，
   * 用户读成"最近一次干完是什么时候"。巡检跑了一圈没发现东西、交付失败要重试、
   * 到点被推迟没开跑 —— 三种情况下那句时间都不是他想的那件事。
   * 老账里没有这两格，`pick` 里一律回落到 `lastAt`。
   */
  lastCheckAt: number;
  lastDeliverAt: number;
  /** 跑到什么时候为止（毫秒时间戳；0 = 不设限） */
  until?: number;
  /**
   * 任务所在的会话面板，由 `plugins/ebot` 的 `ensureJobPanel` 关联。
   * 侧栏只为各任务显示一条记录。打开对应面板可查看详细回执。
   */
  panelId: string;
}

interface Feed {
  id: string;
  at: number;
  kind: 'done' | 'fail' | 'remind' | 'news';
  text: string;
  /** 这条结算属于哪件排班 —— 「近期活动」靠它把同一件的重复播报并成一条 */
  jobId: string;
  seen: boolean;
  /**
   * **回执里抄的那一份任务快照**（见 plugins/ebot 的 say）。
   *
   * 排班被删掉之后 `jobs` 里就没有它了，但这一行还得点得开、点开还得看得到
   * 「这一轮要它做成什么」—— 那张卡的内容就靠这一份还原。
   */
  job?: {
    title: string;
    prompt: string;
    kind: 'run' | 'watch' | 'remind';
    every: number;
    dailyAt: string;
    verify: string;
    resultHint: string;
    /** remind 那一类到点要说的话（跟 prompt 分开存，别指望它总在 prompt 里） */
    remind?: string;
    /** watch 那一类要盯的目标 */
    watch?: string;
    /** 这一件用哪个模型（空 = 跟 Ebot 参数走） */
    model?: string;
    /** 跑在哪（own / new / ebot） */
    runIn?: string;
    /** 跑多少次就停（0 = 一直跑） */
    maxRuns?: number;
    /** 跑到什么时候为止（毫秒时间戳；0 = 不设限） */
    until?: number;
  };
}

interface Line {
  id: string;
  at: number;
  role: 'user' | 'bot';
  text: string;
  /** 1 = 这一条在显示上被藏起来了（**只在显示上**，它的记忆照旧） */
  hidden: number;
  /**
   * 1 表示任务进行中的临时回复。临时回复和最终回复共用消息流，
   * 通过不同的样式标明任务尚未结束。
   */
  interim?: number;
  /** 这一条带的图（磁盘绝对路径）—— 聊天软件里"发了一张图"那种 */
  images?: string[];
  /** 这一条带的文件（相对工作区）—— 只显示名字，点开是另一回事 */
  files?: string[];
}

interface Snap {
  paused: boolean;
  jobs: Job[];
  feed: Feed[];
  chat: Line[];
  inFlight: RunningJob[];
}

interface RunningJob {
  title: string;
  jobId: string;
  phase: string;
}

/** 一栏多宽（竖屏聊天那股窄法；跟左边那条等高，但**不是**照它做样式） */
export const RAIL_W = 260;

/**
 * 定时任务的间隔选项，最小值与插件的 `MIN_EVERY_MIN` 保持一致。
 */
const EVERY_OPTIONS: { value: string; label: string }[] = [
  { value: '5', label: '5 分钟' },
  { value: '10', label: '10 分钟' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '半小时' },
  { value: '60', label: '1 小时' },
  { value: '120', label: '2 小时' },
  { value: '180', label: '3 小时' },
  { value: '360', label: '6 小时' },
  { value: '720', label: '12 小时' },
  { value: '1440', label: '1 天' },
];

/** 「每天几点」那一档：按整点排，够用且不用手打（00:00–23:00） */
const DAILY_OPTIONS: { value: string; label: string }[] = Array.from({ length: 24 }, (_, h) => ({
  value: `${String(h).padStart(2, '0')}:00`,
  label: `${String(h).padStart(2, '0')}:00`,
}));

/** 截止时间使用工作台本地时区。 */
const untilText = (ms: number): string => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const parseUntil = (text: string): number => {
  const s = String(text || '').trim();
  if (!s) return 0;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const year = Number(m[1]), month = Number(m[2]) - 1, day = Number(m[3]);
    const hour = Number(m[4] ?? 23), minute = Number(m[5] ?? 59), second = Number(m[6] ?? 0);
    const d = new Date(year, month, day, hour, minute, second);
    if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day ||
        d.getHours() !== hour || d.getMinutes() !== minute || d.getSeconds() !== second) return 0;
    return d.getTime();
  }
  // 18:00 → 今天 18:00（已经过了就顺到明天）
  const time = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (time) {
    const hour = Number(time[1]), minute = Number(time[2]);
    if (hour > 23 || minute > 59) return 0;
    const d = new Date();
    d.setHours(hour, minute, 0, 0);
    if (d.getTime() < Date.now()) d.setDate(d.getDate() + 1);
    return d.getHours() === hour && d.getMinutes() === minute ? d.getTime() : 0;
  }
  return 0;
};

const blank = (): Snap => ({ paused: false, jobs: [], feed: [], chat: [], inFlight: [] });

/** 归并后的一条结算（同一件排班的多条播报并成一条，`n` = 并了几条） */
interface Merged extends Feed {
  n: number;
}

/**
 * 自定义下拉菜单通过 `.ebsel-*` 使用面板的主题变量。
 * Tab 聚焦，回车或空格开合，上下键选择，Esc 关闭。
 */
function Select({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const selected = Math.max(0, options.findIndex((o) => o.value === value));
  const cur = options[selected];
  const activeId = `${menuId}-${active}`;

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', away, true);
    return () => window.removeEventListener('pointerdown', away, true);
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [open, activeId]);

  function choose(index: number) {
    setOpen(false);
    const option = options[index];
    if (option) onChange(option.value);
  }

  return (
    <div className={`ebsel ${className || ''}`} ref={box} data-open={open ? 'true' : undefined}>
      <button
        type="button"
        className="ebsel-btn"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-activedescendant={open ? activeId : undefined}
        disabled={disabled}
        onClick={() => {
          setActive(selected);
          setOpen(!open);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          const { key } = e;
          if (key === 'ArrowUp' || key === 'ArrowDown') {
            e.preventDefault();
            if (open) setActive(Math.max(0, Math.min(options.length - 1, active + (key === 'ArrowUp' ? -1 : 1))));
            else {
              setActive(selected);
              setOpen(true);
            }
          } else if (open && (key === 'Home' || key === 'End')) {
            e.preventDefault();
            setActive(key === 'Home' ? 0 : options.length - 1);
          } else if (open && (key === 'Enter' || key === ' ')) {
            e.preventDefault();
            choose(active);
          } else if (open && key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
        title={cur ? cur.label : ''}
      >
        <span className="ebsel-cur">{cur ? cur.label : t('选一个')}</span>
        <span className="ebsel-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <div className="ebsel-menu" id={menuId} role="listbox" aria-label={label}>
          {options.map((o, index) => (
            <button
              type="button"
              key={o.value}
              id={`${menuId}-${index}`}
              className="ebsel-item"
              role="option"
              aria-selected={o.value === value}
              tabIndex={-1}
              data-on={o.value === value ? 'true' : undefined}
              data-active={index === active ? 'true' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(index)}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

async function sendCommand(workspace: string, payload: Record<string, unknown>): Promise<void> {
  const result = await api.ext.sectionAction('ebot', 'controls', 'command', JSON.stringify({ ...payload, expectedWorkspace: workspace }));
  if (!result.ok) throw new Error(result.error || result.reply || t('Ebot 操作失败'));
}

function pick(text: string): Snap {
  const s = blank();
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return s;
  }
  if (!raw || typeof raw !== 'object') return s;
  s.paused = !!raw.paused;
  s.jobs = (Array.isArray(raw.jobs) ? raw.jobs : [])
    .filter((j: any) => j && typeof j === 'object' && j.title)
    .map((j: any) => ({
      id: String(j.id || ''),
      title: String(j.title).slice(0, 90),
      kind: (['run', 'watch', 'remind'].includes(j.kind) ? j.kind : 'run') as Job['kind'],
      every: Number(j.every) || 0,
      dailyAt: String(j.dailyAt || ''),
      status: j.status === 'paused' ? 'paused' : 'active',
      nextAt: Number(j.nextAt) || 0,
      runNowAt: Number(j.runNowAt) || 0,
      lastAt: Number(j.lastAt) || 0,
      runs: Number(j.runs) || 0,
      lastOk: j.lastOk === true ? true : j.lastOk === false ? false : null,
      /** 这一轮要它做成什么（「编辑任务」那张卡的大文本框） */
      prompt: String(j.prompt || ''),
      resultHint: String(j.resultHint || ''),
      verify: String(j.verify || ''),
      /** remind 那一类到点要说的话 —— 卡里那个文本框对提醒显示的就是它 */
      remind: String(j.remind || ''),
      /** watch 那一类要盯的目标（文件或命令） */
      watch: String(j.watch || ''),
      maxRuns: Number(j.maxRuns) || 0,
      until: Number(j.until) || 0,
      /** 这一件用哪个模型（空 = 跟 Ebot 参数走） */
      model: String(j.model || ''),
      /** 跑在哪（own / new / ebot） */
      runIn: ['own', 'new', 'ebot'].includes(j.runIn) ? j.runIn : 'own',
      /** 这件活派去了哪块面板（点这一行就跳过去看它干了什么） */
      panelId: String(j.panelId || ''),
      /*
       * 两个时刻分开读（见 Job 那两格的注释）。
       * 老账（这两格还不存在时写下的）**一律回落到 lastAt** —— 那正是它当时唯一的
       * 那个"最近一次"，不回落等于让老排班的时间全变成 1970 年。
       */
      lastCheckAt: Number(j.lastCheckAt ?? j.lastAt) || 0,
      lastDeliverAt: Number(j.lastDeliverAt) || 0,
    }));
  s.feed = (Array.isArray(raw.feed) ? raw.feed : [])
    .filter((f: any) => f && typeof f === 'object' && f.text)
    .map((f: any) => ({
      id: String(f.id || ''),
      at: Number(f.at) || 0,
      kind: (['done', 'fail', 'remind', 'news'].includes(f.kind) ? f.kind : 'done') as Feed['kind'],
      text: String(f.text).slice(0, 600),
      jobId: String(f.jobId || ''),
      seen: !!f.seen,
      /* 回执里抄的任务快照 —— 排班删了之后，那一行点开还填得满 */
      job:
        f.job && typeof f.job === 'object'
          ? {
              title: String(f.job.title || ''),
              prompt: String(f.job.prompt || ''),
              kind: (['run', 'watch', 'remind'].includes(f.job.kind) ? f.job.kind : 'run') as Job['kind'],
              every: Number(f.job.every) || 0,
              dailyAt: String(f.job.dailyAt || ''),
              verify: String(f.job.verify || ''),
              resultHint: String(f.job.resultHint || ''),
              remind: String(f.job.remind || ''),
              watch: String(f.job.watch || ''),
              model: String(f.job.model || ''),
              runIn: ['own', 'new', 'ebot'].includes(f.job.runIn) ? f.job.runIn : 'own',
              maxRuns: Number(f.job.maxRuns) || 0,
              until: Number(f.job.until) || 0,
            }
          : undefined,
    }));
  s.chat = (Array.isArray(raw.chat) ? raw.chat : [])
    .filter((c: any) => c && typeof c === 'object' && (c.text || c.images || c.files))
    .map((c: any) => ({
      id: String(c.id || ''),
      at: Number(c.at) || 0,
      role: c.role === 'user' ? 'user' : 'bot',
      text: String(c.text || '').slice(0, 4000),
      hidden: Number(c.hidden) > 0 ? 1 : 0,
      interim: Number(c.interim) > 0 ? 1 : undefined,
      images: Array.isArray(c.images) ? c.images.map((x: any) => String(x)).filter(Boolean) : undefined,
      files: Array.isArray(c.files) ? c.files.map((x: any) => String(x)).filter(Boolean) : undefined,
    }));
  const running = Array.isArray(raw.inFlight) ? raw.inFlight : [raw.live];
  s.inFlight = running
    .filter((run: any) => run && typeof run === 'object' && run.title)
    .map((run: any) => ({ title: String(run.title), jobId: String(run.jobId || ''), phase: String(run.phase || '') }));
  return s;
}

/* ------------------------------------------------------------------ 人话 */

/**
 * 气泡正文的 markdown 渲染 —— **按文本缓存**。
 *
 * 为什么非要缓存：聊天流盘上留着 400 条（MAX_CHAT），而界面 1.5 秒读一次状态文件；
 * `pick()` 每次都造一份新对象，`shown` 也就每次都重算 → 400 条一起重渲染。
 * 每条都重新解析一遍 markdown 是白烧 CPU（那一步是正则 + 建一棵 React 树）。
 * 文本没变就复用上一次那棵树 —— key 是按 `out.length` 排的，同一个文本永远是同一串 key。
 *
 * 上限一把清空（不是 LRU）：这里的东西便宜，重算一次也就几十毫秒，
 * 不做精细淘汰反而更省心，也不会留下无界的内存。
 *
 * 窄栏保留 Markdown 格式。禁用 `linkFiles` 和 `links`，以免带点的标识符
 * 被误渲染成文件按钮，网址链接则只显示标签文字。
 */
const mdCache = new Map<string, React.ReactNode[]>();
function mdOf(text: string): React.ReactNode[] {
  const src = String(text || '');
  const hit = mdCache.get(src);
  if (hit) return hit;
  const node = renderMarkdown(src, { linkFiles: false, links: false });
  if (mdCache.size >= 400) mdCache.clear();
  mdCache.set(src, node);
  return node;
}

/**
 * 图在对话里的路径 → 能直接 `img src` 的 URL。
 *
 * 两边都可能：插件记下来的是**磁盘绝对路径**（`C:\Path\To\Images\a.png`），
 * 而拖进来的文件可能是相对工作区的。所以统一：绝对路径前面补 `file:///`，
 * 相对的原样交给浏览器（它自己会按当前页面解析）—— 不做别的猜测。
 */
const toUrl = (p: string): string => {
  const s = String(p || '');
  if (!s) return '';
  if (/^(file|http|https|data):/i.test(s)) return s;
  const norm = s.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(norm)) return `file:///${norm}`;
  if (norm.startsWith('/')) return `file://${norm}`;
  return norm;
};

const clock = (ms: number) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** 「11/23 04:33」—— 详情卡里要看得出是哪一天，不只一个钟点 */
const dayStamp = (ms: number) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${clock(ms)}`;
};

const when = (ms: number, now: number) => {
  if (!ms) return t('不再跑');
  const d = ms - now;
  if (d <= 0) return t('等待调度');
  const m = Math.ceil(d / 60000);
  if (m < 60) return t('{n} 分钟后', { n: m });
  const h = Math.round(m / 60);
  if (h < 24) return t('{n} 小时后', { n: h });
  return t('{n} 天后', { n: Math.round(h / 24) });
};

/** 排班的节奏写成一行：每小时 / 每 30 分钟 / 每天 09:00 / 只跑一次 */
const cadence = (j: Job) => {
  if (j.dailyAt) return t('每天 {t}', { t: j.dailyAt });
  if (j.every) {
    if (j.every % 60 === 0) return t('每 {n} 小时', { n: j.every / 60 });
    return t('每 {n} 分钟', { n: j.every });
  }
  return t('只跑一次');
};

function limitReached(j: Job, now: number) {
  return (j.maxRuns > 0 && j.runs >= j.maxRuns) || Boolean(j.until && j.until <= now);
}

function stateOf(j: Job, running: RunningJob | undefined, paused: boolean, now: number) {
  if (running) {
    if (running.phase === 'verify') return t('正在校验');
    if (running.phase === 'watch') return t('正在检查');
    return t('正在跑');
  }
  const pause = j.status === 'paused' ? t('已暂停') : paused ? t('调度已暂停') : '';
  if (j.runNowAt) return pause ? `${t('已排队')} · ${pause}` : t('已排队');
  if (j.nextAt && !limitReached(j, now)) return pause || when(j.nextAt, now);
  if (j.lastOk === false) return t('执行失败');
  if (limitReached(j, now)) return t('已达结束条件');
  return j.runs ? t('已经跑完') : pause || t('没排上');
}

/**
 * 按 `jobId` 归并任务回执，保留最近一条并用 `n` 记录次数。
 * 缺少 `jobId` 的旧记录各算一条。
 */
function mergeFeed(feed: Feed[]): Merged[] {
  const byJob = new Map<string, Merged>();
  const out: Merged[] = [];
  for (const f of feed) {
    if (!f.jobId) {
      out.push({ ...f, n: 1 });
      continue;
    }
    const had = byJob.get(f.jobId);
    if (had) {
      had.n += 1;
      if (f.at >= had.at) {
        had.at = f.at;
        had.text = f.text;
        had.kind = f.kind;
        had.seen = f.seen;
      }
    } else {
      const one: Merged = { ...f, n: 1 };
      byJob.set(f.jobId, one);
      out.push(one);
    }
  }
  /* 合并后**按时间重排**：一件排在早先位置的活，`at` 已经更新成最近那次，
     位置却还停在原处 —— 不重排，那几条就会乱序（"最新的"跑到列表中间）。 */
  return out.sort((a, b) => a.at - b.at);
}

/* ------------------------------------------------------------------ 组件 */

export function RightRail({ ws, onHide }: { ws?: { workspace?: string } | null; onHide: () => void }) {
  const workspace = ws?.workspace ?? '';
  return <EbotRail key={workspace} workspace={workspace} onHide={onHide} />;
}

function EbotRail({ workspace, onHide }: { workspace: string; onHide: () => void }) {
  const [snap, setSnap] = useState<Snap>(blank);
  const [available, setAvailable] = useState<boolean | null>(null);
  const refresh = useRef<(() => void) | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [draft, setDraft] = useState('');
  /**
   * 记录尚未收到回复的消息数。插件的 `chatQueue` 允许等待回复时继续发送，
   * 每次发送将计数加一，每条回复将计数减一。
   */
  const [pending, setPending] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const busy = snap.inFlight.length > 0;
  /**
   * 消息的右键菜单提供「删除」操作。菜单位置约束在窗口内，
   * 点击菜单外部或按 Esc 关闭。
   */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; flip: boolean } | null>(null);

  /**
   * 任务编辑卡包含任务正文、重复和结束条件、运行设置及暂停与保存操作。
   * 通过 portal 居中显示，避免 260px 侧栏限制表单宽度。
   */
  const [editId, setEditId] = useState('');
  /**
   * 这张卡是不是**只读**（从回执快照打开的：那件活已经被删了，改也没处改）。
   * 只读时：文本框 readonly、不给「保存」，只留「关闭」。
   */
  const [readOnly, setReadOnly] = useState(false);
  /**
   * 新建与编辑共用表单。新建发出 `add` 命令，编辑发出 `patch`。
   */
  const [newJob, setNewJob] = useState(false);
  const taskDialogOpen = Boolean(editId || newJob);
  const taskDialog = useRef<HTMLDialogElement | null>(null);
  const taskDialogTitle = useId();
  const [archiveIds, setArchiveIds] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /**
   * 已删除或已完成的一次性任务仍可打开只读详情，查看完整回执。
   */
  const [detail, setDetail] = useState<{
    id: string;
    ids: string[];
    label: string;
    text: string;
    at: number;
    kind: Feed['kind'];
    n: number;
  } | null>(null);
  const detailOpen = detail !== null;
  useLayoutEffect(() => {
    const dialog = taskDialog.current;
    if (!dialog) return;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [taskDialogOpen, detailOpen]);
  /** 编辑中的草稿；点「保存」才真发出去（保持"改了才有影响"这个手感） */
  const [edit, setEdit] = useState<{
    title: string;
    prompt: string;
    kind: Job['kind'];
    every: string;
    dailyAt: string;
    verify: string;
    /** 本任务使用的模型。空值沿用 Ebot 的配置。 */
    model: string;
    /** 跑在哪（own 复用 / new 每轮新开 / ebot 后台线） */
    runIn: string;
    /** 跑多少次就停（'0' = 一直跑；对应 job.maxRuns） */
    maxRuns: string;
    /** 跑到什么时候为止（'YYYY-MM-DD HH:MM'，留空 = 一直跑；对应 job.until） */
    until: string;
    originalUntil: number;
    /**
     * **结束条件的规则**（'never' / 'runs' / 'until'）。
     *
     * 为什么它要单独记：`maxRuns` 与 `until` 都在，得知道**当前选的是哪一条**，
     * 否则"选跑多少次、但 until 还留着"就会两条闸同时生效，说不清停在哪。
     * 换规则时把另一边的值清掉（见下面 onChange）。
     */
    endMode: 'never' | 'runs' | 'until';
  } | null>(null);
  /**
   * **模型清单**：从核心的提供方目录里现取（跟会话区那个选择器同一份数据）。
   *
   * 为什么不存在插件里：模型清单是运行时的（用户随时加提供方、删模型），
   * 而排班是插件的事 —— 界面这边每开一次卡取一次就够了，值用 `提供方::模型`。
   */
  const [modelOptions, setModelOptions] = useState<{ value: string; label: string }[]>([
    { value: '', label: t('跟随 Ebot 的参数') },
  ]);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState('');
  const savingRef = useRef(false);
  const [chatErr, setChatErr] = useState('');
  useEffect(() => {
    if (!taskDialogOpen) return;
    let alive = true;
    void api.providers
      .catalog()
      .then((list) => {
        if (!alive) return;
        const out: { value: string; label: string }[] = [{ value: '', label: t('跟随 Ebot 的参数') }];
        for (const p of list) {
          for (const m of p.models || []) {
            out.push({ value: `${p.key}::${m.id}`, label: `${p.label} · ${m.id}` });
          }
        }
        setModelOptions(out);
      })
      .catch(() => {
        /* 取不到就只留"跟随 Ebot"那一项 —— 这一格不该因为读目录失败就卡住 */
      });
    return () => {
      alive = false;
    };
  }, [taskDialogOpen]);

  const deleteLine = async (id: string) => {
    setMenu(null);
    setChatErr('');
    try {
      await sendCommand(workspace, { cmd: 'hide', id, hide: true });
      refresh.current?.();
    } catch (err) {
      setChatErr(t('删除失败：{e}', { e: String(err instanceof Error ? err.message : err) }));
    }
  };

  // 点别处 / 按 Esc 就关菜单（跟系统右键菜单一个手感）
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  /**
   * 将已有任务复制到编辑草稿，保存时才发出 `patch` 命令。
   */
  const openEdit = (j: Job) => {
    setEditId(j.id);
    setReadOnly(false);
    /*
     * 编辑卡和新建卡共用状态。打开已有任务时要清除 `newJob`，
     * 以免保存时误发 `add` 命令并创建重复任务。
     */
    setNewJob(false);
    setEdit({
      title: j.title,
      /*
       * 各任务类型的正文来自不同字段。提醒取 `remind`，巡检取 `watch`，
       * 执行任务取 `prompt`。
       */
      prompt: j.kind === 'remind' ? j.remind || '' : j.kind === 'watch' ? j.watch || '' : j.prompt || '',
      kind: j.kind,
      every: j.every ? String(j.every) : '',
      dailyAt: j.dailyAt || '',
      verify: j.verify || '',
      model: j.model || '',
      runIn: j.runIn || 'own',
      maxRuns: String(j.maxRuns || 0),
      until: untilText(j.until || 0),
      originalUntil: j.until || 0,
      /* 结束条件的规则：哪条有值就认哪条，都没值 = 一直跑 */
      endMode: j.maxRuns ? 'runs' : j.until ? 'until' : 'never',
    });
  };
  /**
   * **从回执里那条快照开卡** —— 排班早就删掉了，可那一轮的原文还在回执里（见 ebot 的 say）。
   *
   * 保留任务名称、原正文和当时的排班参数。
   */
  const openArchive = (f: { id: string; ids: string[]; jobId: string; job?: Feed['job'] }) => {
    if (!f.job) return;
    setEditId(f.jobId || f.id);
    setArchiveIds(f.ids);
    setReadOnly(true);
    /* 从回执快照开的是**看**，不是新建 —— 同一条规矩（见 openEdit 那段注释） */
    setNewJob(false);
    setEdit({
      title: f.job.title || f.id,
      /* 正文按种类给（跟 openEdit 同一条规矩：提醒读它那句话，别让文本框空着） */
      prompt: f.job.kind === 'remind' ? f.job.remind || '' : f.job.kind === 'watch' ? f.job.watch || '' : f.job.prompt,
      kind: f.job.kind,
      every: f.job.every ? String(f.job.every) : '',
      dailyAt: f.job.dailyAt || '',
      verify: f.job.verify || '',
      model: f.job.model || '',
      runIn: f.job.runIn || 'own',
      maxRuns: String(f.job.maxRuns || 0),
      until: untilText(f.job.until || 0),
      originalUntil: f.job.until || 0,
      endMode: f.job.maxRuns ? 'runs' : f.job.until ? 'until' : 'never',
    });
  };
  const closeEdit = () => {
    if (savingRef.current) return;
    setEditId('');
    setEdit(null);
    setReadOnly(false);
    setNewJob(false);
    setArchiveIds([]);
    setConfirmDelete(false);
    /* 关掉卡就清掉上一次的报错 —— 下次开卡不该带着上一轮的失败提示 */
    setSaveErr('');
  };
  const closeDetail = () => {
    if (savingRef.current) return;
    setDetail(null);
    setConfirmDelete(false);
    setSaveErr('');
  };
  const submitTaskCommand = async (payload: Record<string, unknown>, onSuccess?: () => void) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveErr('');
    try {
      await sendCommand(workspace, payload);
    } catch (err) {
      setSaveErr(t('操作失败：{e}', { e: String(err instanceof Error ? err.message : err) }));
      return;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    refresh.current?.();
    onSuccess?.();
  };

  const saveEdit = () => {
    if (!edit || readOnly || savingRef.current || !available) return;
    const body = edit.prompt;
    if (!body.trim()) {
      setSaveErr(t('请填写任务内容'));
      return;
    }
    const maxRuns = Number(edit.maxRuns);
    if (edit.endMode === 'runs' && (!Number.isSafeInteger(maxRuns) || maxRuns < 1)) {
      setSaveErr(t('请输入大于 0 的整数次数'));
      return;
    }
    const until = edit.until === untilText(edit.originalUntil) ? edit.originalUntil : parseUntil(edit.until);
    if (edit.endMode === 'until' && until <= 0) {
      setSaveErr(t('请输入有效的结束时间'));
      return;
    }
    const every = edit.every.trim() ? Math.max(5, Number(edit.every) || 0) : 0;
    const bodyPatch =
      edit.kind === 'remind' ? { remind: body } : edit.kind === 'watch' ? { watch: body } : { prompt: body };
    const patch = {
      title: edit.title.trim() || body.trim().slice(0, 30),
      ...bodyPatch,
      kind: edit.kind,
      every,
      dailyAt: edit.dailyAt,
      verify: edit.verify,
      model: edit.model,
      runIn: edit.runIn,
      maxRuns,
      until,
    };
    void submitTaskCommand(newJob ? { cmd: 'add', ...patch } : { cmd: 'patch', id: editId, patch }, closeEdit);
  };
  /** 暂停或恢复当前编辑的任务。 */
  const togglePause = () => {
    const j = snap.jobs.find((x) => x.id === editId);
    if (!j || readOnly || newJob) return;
    void submitTaskCommand({
      cmd: 'patch',
      id: editId,
      patch: { status: j.status === 'paused' ? 'active' : 'paused' },
    });
  };

  /** 头像：程序自带的那批（misc 家族，不落库、换不了） */
  const faceUrl = useMemo(() => panelAvatarUrl('misc-3.webp'), []);

  useEffect(() => {
    let revision = '';
    const poll = pollWhenVisible(async (signal) => {
      const view = await api.ext.mountedSection('ebot', 'controls', `rail:${revision}`);
      if (signal.aborted) return;
      if (!view) {
        if (revision) setSnap(blank());
        revision = '';
        setAvailable(false);
        return;
      }
      if (!view.note || !view.rows[0]?.value) return;
      revision = view.note;
      setNow(Date.now());
      setSnap(pick(view.rows[0].value));
      setAvailable(true);
    }, 1500);
    refresh.current = poll.refresh;
    return () => {
      refresh.current = null;
      poll.dispose();
    };
  }, []);

  const ticking = !snap.paused && snap.jobs.some((j) => j.status === 'active' && j.nextAt > now);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  // 有新消息就贴到底（手机聊天那种"永远看最新的"）
  const tail = snap.chat.at(-1)?.id;
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [tail, pending]);

  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const say = async () => {
    const text = draft.trim();
    if (!text || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setChatErr('');
    try {
      await sendCommand(workspace, { cmd: 'chat', text });
      setDraft((current) => current === draft ? '' : current);
      setPending((n) => n + 1);
      refresh.current?.();
    } catch (err) {
      setChatErr(t('发送失败：{e}', { e: String(err instanceof Error ? err.message : err) }));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const shown = useMemo(() => snap.chat.filter((c) => !c.hidden), [snap.chat]);

  // 历史记录会截断，按回话 ID 确认新增的最终回复。
  const botSeen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!available) {
      botSeen.current = null;
      setPending(0);
      return;
    }
    const finalIds = snap.chat.filter((line) => line.role === 'bot' && !line.interim).map((line) => line.id);
    const seen = botSeen.current;
    botSeen.current = new Set(finalIds);
    if (!seen) return;
    const replies = finalIds.filter((id) => !seen.has(id)).length;
    if (replies) setPending((n) => Math.max(0, n - replies));
  }, [available, snap.chat]);
  useEffect(() => {
    if (!pending) return;
    /*
     * 兜底超时与插件的 `MAX_RUN_MIN` 对齐。任务可能持续数分钟，
     * 这只在未收到回复的情况下清除挂起状态。
     */
    const timer = setTimeout(() => setPending(0), 30 * 60_000);
    return () => clearTimeout(timer);
  }, [pending]);
  /**
   * 侧栏顶部显示定时任务和近期活动，每项占一行。
   * 执行中和手动触发的任务优先，其余定时任务按下次运行时间排序。
   */
  const runningJobs = useMemo(() => new Map(snap.inFlight.map((run) => [run.jobId, run])), [snap.inFlight]);
  const docketJobs = useMemo(() => {
    const rank = (job: Job) => runningJobs.has(job.id) ? 0 : job.runNowAt ? 1
      : job.status === 'active' && job.nextAt ? 2 : job.status === 'paused' ? 3 : 4;
    return snap.jobs.slice().sort((a, b) => rank(a) - rank(b) || (a.runNowAt || a.nextAt) - (b.runNowAt || b.nextAt));
  }, [snap.jobs, runningJobs]);
  /**
   * 近期活动最多显示六项。按任务名称归并回执，因为重建同名任务会生成新 `jobId`。
   * 名称取自排班或回执，无对应排班的旧记录可以回退到回执正文。
   * 行中保留任务面板和排班快照，供点击时查看详情。
   * 提醒只进入下方消息流，以免重复展示。
   */
  const acts = useMemo(() => {
    type Row = {
      id: string;
      ids: string[];
      at: number;
      kind: Feed['kind'];
      text: string;
      n: number;
      label: string;
      runs: number;
      jobId: string;
      panelId: string;
      /** 那一轮的任务快照（见 ebot 的 say）—— 排班删了之后，点开还靠它填满那张卡 */
      job?: Feed['job'];
    };
    const groups = new Map<string, Row>();
    for (const f of snap.feed) {
      if (f.kind === 'remind') continue;
      /* 回执正文长这样：「任务名」做完了：…／「任务名」这一轮没成：… —— 名字就在里面 */
      const named = /「([^」]+)」/.exec(f.text);
      const name = named ? named[1] : '';
      const job = f.jobId ? snap.jobs.find((j) => j.id === f.jobId) : null;
      const key = name || (f.jobId ? `job:${f.jobId}` : `id:${f.id}`);
      const had = groups.get(key);
      if (had) {
        had.n += 1;
        had.ids.push(f.id);
        if (f.at >= had.at) {
          had.at = f.at;
          had.text = f.text;
          had.kind = f.kind;
          had.id = f.id;
          /* 快照跟着最新的那一份走（删掉排班之后它就是唯一的信息源） */
          if (f.job) had.job = f.job;
        }
        if (job) {
          had.runs = job.runs;
          had.jobId = job.id;
          had.panelId = job.panelId;
          had.label = job.title;
        }
      } else {
        groups.set(key, {
          id: f.id,
          ids: [f.id],
          at: f.at,
          kind: f.kind,
          text: f.text,
          n: 1,
          label: job ? job.title : name || f.text.slice(0, 80),
          runs: job ? job.runs : 0,
          jobId: job ? job.id : '',
          panelId: job ? job.panelId : '',
          ...(f.job ? { job: f.job } : {}),
        });
      }
    }
    /*
     * **已经在上面「定时任务」里露过面的，这里一个都不重复** —— 那段已经把每件排班
     * 列成了一行（名字 + 节奏 + 次数），同一件事露两处就成了"每个活动显示两次"。
     */
    return Array.from(groups.values())
      .filter((r) => !snap.jobs.some((j) => j.title === r.label))
      .sort((a, b) => a.at - b.at)
      .slice(-6)
      .reverse();
  }, [snap.feed, snap.jobs]);

  /**
   * 对话流里只留**提醒**（那是它真要说给你听的话）。
   * 结算（done / fail）已经挪到上面的「近期活动」，再在正文里铺一遍就是两处同一份信息。
   */
  const notes = useMemo(
    () => mergeFeed(snap.feed.filter((f) => f.kind === 'remind')).slice(-3),
    [snap.feed],
  );

  const editingJob = readOnly || newJob ? undefined : snap.jobs.find((job) => job.id === editId);
  const editingRun = editingJob ? runningJobs.get(editingJob.id) : undefined;
  const confirmRemoval = (payload: Record<string, unknown>, close: () => void) => confirmDelete && (
    <div className="ebtask-confirm" role="group" aria-label={t('确认删除')}>
      <button type="button" className="ebtask-btn is-ghost" disabled={saving} onClick={() => setConfirmDelete(false)}>
        {t('取消删除')}
      </button>
      <button type="button" className="ebtask-btn is-danger" disabled={saving} onClick={() => void submitTaskCommand(payload, close)}>
        {t('确认删除')}
      </button>
    </div>
  );

  return (
    <aside className="ebchat" style={{ width: RAIL_W }}>
      <div className="ebchat-head">
        <div className="ebchat-face" aria-hidden>
          {faceUrl ? <img src={faceUrl} alt="" draggable={false} /> : <span>{t('E')}</span>}
          <i className="ebchat-face-dot" data-busy={busy} />
        </div>
        <div className="ebchat-id">
          <div className="ebchat-title">{t('Ebot')}</div>
          <div className="ebchat-sub" data-busy={busy} data-off={snap.paused}>
            {available === null ? t('正在加载…') : !available ? t('Ebot 未启用')
              : busy ? t('在干活') : snap.paused ? t('调度已暂停') : t('在')}
            {pending > 0 ? t(' · 还有 {n} 句没回', { n: pending }) : ''}
            {shown.length ? t(' · {n} 条', { n: shown.length }) : ''}
          </div>
        </div>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="ebchat-add"
          disabled={!available || !workspace}
          onClick={() => {
            /*
             * 新建按钮打开空白编辑卡，保存时发出 `add` 命令。
             */
            setEditId('');
            setReadOnly(false);
            setEdit({
              title: '',
              prompt: '',
              kind: 'run',
              every: '60',
              dailyAt: '',
              verify: '',
              model: '',
              runIn: 'own',
              maxRuns: '0',
              until: '',
              originalUntil: 0,
              endMode: 'never',
            });
            setNewJob(true);
          }}
          title={t('新建一件定时任务')}
        >
          ＋ {t('新建')}
        </button>
        <button type="button" className="ebchat-x" onClick={onHide} title={t('收起右边栏（Ctrl+Shift+B 再叫回来）')}>
          ✕
        </button>
      </div>

      {/*
       * 顶部只渲染非空列表。任务行可打开对应任务或回执详情。
       */}
      {(docketJobs.length > 0 || acts.length > 0) && (
        <div className="ebchat-dot">
          {docketJobs.length > 0 && (
            <div className="ebdot-sec">
              <div className="ebdot-h">
                {t('定时任务')}
                <span className="ebdot-n">{docketJobs.length}</span>
              </div>
              <div className="ebdot-list">
                {docketJobs.map((j) => {
                  const running = runningJobs.get(j.id);
                  const status = stateOf(j, running, snap.paused, now);
                  return <button
                    type="button"
                    className="ebdot-row"
                    key={j.id}
                    data-paused={j.status === 'paused'}
                    data-live={Boolean(running)}
                    data-link="true"
                    title={`${j.title}\n${cadence(j)} · ${status}${
                      j.runs ? `\n${t('已经跑过 {n} 轮', { n: j.runs })}` : ''
                    }`}
                    onClick={() => openEdit(j)}
                  >
                    <span className="ebdot-ico" aria-hidden>
                      {running ? '◉' : j.status === 'paused' ? '❚❚' : '◷'}
                    </span>
                    <span className="ebdot-main">
                      <span className="ebdot-title">{j.title}</span>
                      <span className="ebdot-meta">
                        {cadence(j)}
                        {' · '}
                        {status}
                      </span>
                    </span>
                  </button>;
                })}
              </div>
            </div>
          )}

          {acts.length > 0 && (
            <div className="ebdot-sec">
              <div className="ebdot-h">
                {t('近期活动')}
                <span className="ebdot-n">{acts.length}</span>
              </div>
              <div className="ebdot-list">
                {acts.map((f) => (
                  <button
                    type="button"
                    className="ebdot-row"
                    key={f.id}
                    data-kind={f.kind}
                    data-link="true"
                    /* 悬停给全文：那一行是**活的标题**，回执全文点开卡片看 */
                    title={`${f.label}${f.runs ? `\n${t('已经跑过 {n} 轮', { n: f.runs })}` : ''}\n${clock(f.at)}`}
                    onClick={() => {
                      /*
                       * 有排班时打开编辑卡；有快照时打开只读卡；
                       * 旧记录没有快照时显示完整回执。
                       */
                      const job = f.jobId ? snap.jobs.find((j) => j.id === f.jobId) : null;
                      if (job) openEdit(job);
                      else if (f.job) openArchive(f);
                      else setDetail(f);
                    }}
                  >
                    <span className="ebdot-ico" aria-hidden>
                      {f.kind === 'fail' ? '✕' : f.kind === 'remind' ? '!' : '✓'}
                    </span>
                    <span className="ebdot-main">
                      <span className="ebdot-title">{f.label}</span>
                      <span className="ebdot-meta">
                        {f.kind === 'fail'
                          ? t('没成')
                          : f.kind === 'remind'
                            ? t('提醒')
                            : f.kind === 'news'
                              ? /* news 有两类：排队等空档（那条正文里写着"排队等着"）、
                                   以及一天上限打满这类"给你一句实话"。标签跟着正文走，
                                   不然打满那条也会写成"排队"，读起来驴唇不对马嘴。 */
                                /排队/.test(f.text)
                                ? t('排队')
                                : t('提示')
                              : t('完成')}
                        {' · '}
                        {clock(f.at)}
                        {f.n > 1 ? ` · ×${f.n}` : ''}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="ebchat-body" ref={listRef}>
        {notes.map((f) => (
          <div className="ebchat-sys" key={f.id} title={f.text}>
            {t('提醒')}
            {' · '}
            {f.text.length > 120 ? `${f.text.slice(0, 120)}…` : f.text}
            {f.n > 1 ? ` ×${f.n}` : ''}
          </div>
        ))}

        {shown.map((c, i) => {
          /*
           * 相邻消息间隔较长时插入居中的时间标记，避免逐条时间压缩气泡。
           */
          const prev = i > 0 ? shown[i - 1] : null;
          const needTime = !prev || c.at - prev.at > 5 * 60_000;
          return (
            <React.Fragment key={c.id}>
              {needTime && <div className="ebchat-stamp">{clock(c.at)}</div>}
              <div className="ebchat-row" data-role={c.role} data-interim={c.interim ? 'true' : undefined}>
                <div
                  className="ebchat-bubble"
                  data-interim={c.interim ? 'true' : undefined}
                  title={c.text}
                  onContextMenu={(e) => {
                    /*
                     * 右键 = 出**菜单**（不是直接删）。
                     *
                     * 菜单贴着消息下沿，避免覆盖该条消息。
                     */
                    e.preventDefault();
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    /*
                     * 菜单**贴着这条气泡**，对齐方式跟着气泡走：
                     *   · 它说的话（靠左）→ 菜单左边缘对齐气泡左边缘
                     *   · 你说的话（靠右）→ 菜单右边缘对齐气泡右边缘
                     * 这样菜单永远长在"刚点的那个东西"旁边，不会飘到栏中间去。
                     * 竖直方向：默认在气泡下方 6px；下面装不下就翻到上方。
                     */
                    const MW = 132;
                    const MH = 34;
                    const gap = 6;
                    const isUser = c.role === 'user';
                    const left = isUser ? r.right - MW : r.left;
                    const fitsBelow = window.innerHeight - (r.bottom + gap) >= MH + 8;
                    setMenu({
                      id: c.id,
                      x: Math.max(8, Math.min(Math.round(left), window.innerWidth - MW - 8)),
                      y: fitsBelow ? Math.round(r.bottom + gap) : Math.round(r.top - gap - MH),
                      flip: !fitsBelow,
                    });
                  }}
                >
                  {c.images && c.images.length > 0 && (
                    <div className="ebchat-shots">
                      {c.images.map((p) => (
                        <img
                          key={p}
                          className="ebchat-shot"
                          src={toUrl(p)}
                          alt=""
                          draggable={false}
                          loading="lazy"
                        />
                      ))}
                    </div>
                  )}
                  {/*
                   * 正文按 markdown 渲染。
                   *
                   * 以前这里是 `{c.text}` —— 它写的 `**加粗**`、`# 标题`、表格、
                   * `==重点==` 全被当成字面字符摆在气泡里。现在走会话区同一套
                   * `renderMarkdown`（src/renderer/ui/markdown.tsx）：
                   *   同一个渲染器，别处看到的样式这里也一样，不必再维护第二份解析。
                   *
                   * `white-space: pre-wrap` 还留在 CSS 里：单换行（空行以外）照旧算换行 ——
                   * 它常常一句一行地写，markdown 规范会把那并成一段，那正不是这里想要的手感。
                   */}
                  {/* div 而不是 span：下面那一棵里有 <p> / <ul> / <table>，
                      span 包块级元素虽然 React 不报错，DOM 上是不合规的嵌套 */}
                  <div className="ebchat-md">{mdOf(c.text)}</div>
                  {c.files && c.files.length > 0 && (
                    <div className="ebchat-files">
                      {c.files.map((f) => (
                        <span className="ebchat-file" key={f} title={f}>
                          {'📄 ' + f.split(/[\\/]/).pop()}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </React.Fragment>
          );
        })}

        {pending > 0 && (
          <div className="ebchat-row" data-role="bot">
            <div className="ebchat-bubble is-typing" aria-label={t('正在回')}>
              <span /><span /><span />
            </div>
          </div>
        )}

        {available && !shown.length && !notes.length && !pending && !busy && (
          <div className="ebchat-empty">
            {t('直接说一句就行 —— 它会自己安排、自己盯、办完回来告诉你。')}
          </div>
        )}
      </div>

      {chatErr && <div className="ebchat-error" role="alert">{chatErr}</div>}
      <div className="ebchat-foot">
        <textarea
          className="ebchat-input"
          rows={1}
          value={draft}
          placeholder={t('说点什么…')}
          aria-label={t('说点什么…')}
          disabled={!available || !workspace}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void say();
            }
          }}
        />
        {/* 发送键只认"这句话是空的" —— **不认它在不在回**
            （旧代码 `|| pending` 就是"它转圈的时候你发不出去"的元凶） */}
        <button type="button" className="ebchat-send" onClick={() => void say()} disabled={!available || !workspace || sending || !draft.trim()} title={t('发送（回车）')}>
          {t('发送')}
        </button>
      </div>

      {/*
       * 右键菜单：就一项「删除」。
       *
       * 位置由气泡那一段算好（见 onContextMenu 里的 MW / MH / gap），这里只负责画：
       *   · 贴着气泡（左气泡对左、右气泡对右），不飘到栏中间；
       *   · 竖直方向已经算好放上面还是下面，不再靠 CSS 的 transform 二次修正；
       *   · 宽度固定 132 —— 算位置时用的就是它，写死了才对得上。
       */}
      {menu && (
        <div
          className="ebchat-menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button type="button" className="ebchat-menu-item" onClick={() => void deleteLine(menu.id)}>
            <span className="ebchat-menu-ico" aria-hidden>×</span>
            {t('删除这条')}
          </button>
        </div>
      )}
      {/*
       * 任务编辑卡通过 portal 居中显示，给表单保留足够宽度。
       * 保存时用 `patch` 命令按任务 ID 更新对应排班字段。
       */}
      {taskDialogOpen && edit && createPortal(
        <dialog
          className="ebtask-mask"
          ref={taskDialog}
          aria-labelledby={taskDialogTitle}
          onCancel={(e) => {
            e.preventDefault();
            if (savingRef.current) return;
            if (confirmDelete) setConfirmDelete(false);
            else closeEdit();
          }}
        >
          <div className="ebtask-card" data-readonly={readOnly ? 'true' : undefined} aria-busy={saving}>
            <div className="ebtask-head">
              {/*
                * 新建与编辑共用表单，通过标题区分两种操作。
                */}
              <span id={taskDialogTitle} className="ebtask-h1">
                {readOnly ? edit.title || t('这条活的样子') : newJob ? t('新建一件定时任务') : t('编辑任务')}
              </span>
              <button type="button" className="ebtask-x" onClick={closeEdit} disabled={saving} aria-label={t('关闭')}>
                ✕
              </button>
            </div>
            {readOnly && (
              <div className="ebtask-meta">
                {t('这件活已经从排班里撤掉了，下面是它当时的样子（只读）')}
              </div>
            )}

            <textarea
              className="ebtask-prompt"
              rows={9}
              value={edit.prompt}
              readOnly={readOnly || saving}
              autoFocus={!readOnly}
              aria-label={t('任务内容')}
              placeholder={
                edit.kind === 'remind'
                  ? t('要提醒什么')
                  : edit.kind === 'watch'
                    ? t('要盯什么')
                    : t('要它做什么')
              }
              onChange={(e) => setEdit({ ...edit, prompt: e.target.value })}
            />

            <div className="ebtask-group">
              <div className="ebtask-row">
                <span className="ebtask-k">{t('名称')}</span>
                <input
                  className="ebtask-v"
                  value={edit.title}
                  readOnly={readOnly || saving}
                  aria-label={t('名称')}
                  onChange={(e) => setEdit({ ...edit, title: e.target.value })}
                />
              </div>
              {editingJob && <div className="ebtask-row">
                <span className="ebtask-k">{t('自动执行')}</span>
                <button
                  type="button"
                  className="ebtask-sw"
                  role="switch"
                  aria-label={t('自动执行')}
                  aria-checked={editingJob.status !== 'paused'}
                  data-on={editingJob.status !== 'paused'}
                  onClick={togglePause}
                  disabled={saving}
                  title={t('打开：到点自动执行。关闭：暂停，记录保留。')}
                >
                  <span />
                </button>
              </div>}
              {/*
                重复规则及结束条件各占一行，左侧选规则，右侧输入对应的值。
              */}
              <div className="ebtask-row">
                <span className="ebtask-k">{t('重复规则')}</span>
                <Select
                  label={t('重复规则')}
                  className="ebtask-v ebtask-rule"
                  value={edit.every ? 'every' : edit.dailyAt ? 'daily' : 'once'}
                  disabled={readOnly || saving}
                  onChange={(v) => {
                    if (v === 'once') setEdit({ ...edit, every: '', dailyAt: '' });
                    else if (v === 'daily') setEdit({ ...edit, every: '', dailyAt: edit.dailyAt || '09:00' });
                    else setEdit({ ...edit, dailyAt: '', every: edit.every || '60' });
                  }}
                  options={[
                    { value: 'every', label: t('按间隔') },
                    { value: 'daily', label: t('每天固定时间') },
                    { value: 'once', label: t('不重复') },
                  ]}
                />
                {edit.dailyAt ? (
                  <Select
                    label={t('每天几点')}
                    className="ebtask-v ebtask-val"
                    value={edit.dailyAt}
                    disabled={readOnly || saving}
                    onChange={(v) => setEdit({ ...edit, dailyAt: v })}
                    options={DAILY_OPTIONS.some(({ value }) => value === edit.dailyAt)
                      ? DAILY_OPTIONS : [{ value: edit.dailyAt, label: edit.dailyAt }, ...DAILY_OPTIONS]}
                  />
                ) : edit.every ? (
                  <Select
                    label={t('间隔')}
                    className="ebtask-v ebtask-val"
                    value={edit.every}
                    disabled={readOnly || saving}
                    onChange={(v) => setEdit({ ...edit, every: v })}
                    options={EVERY_OPTIONS.some(({ value }) => value === edit.every)
                      ? EVERY_OPTIONS : [{ value: edit.every, label: t('{n} 分钟', { n: edit.every }) }, ...EVERY_OPTIONS]}
                  />
                ) : (
                  <span className="ebtask-ro ebtask-val">{t('只跑一次')}</span>
                )}
              </div>
              <div className="ebtask-row">
                <span className="ebtask-k">{t('结束条件')}</span>
                <Select
                  label={t('结束条件')}
                  className="ebtask-v ebtask-rule"
                  value={edit.endMode}
                  disabled={readOnly || saving}
                  onChange={(v) => {
                    /* 换规则就把另一边的值清掉，免得两条闸同时生效、说不清停在哪 */
                    if (v === 'runs') setEdit({ ...edit, endMode: 'runs', until: '' });
                    else if (v === 'until') setEdit({ ...edit, endMode: 'until', maxRuns: '0' });
                    else setEdit({ ...edit, endMode: 'never', until: '', maxRuns: '0' });
                  }}
                  options={[
                    { value: 'never', label: t('一直跑') },
                    { value: 'runs', label: t('跑多少次') },
                    { value: 'until', label: t('跑到什么时候') },
                  ]}
                />
                {edit.endMode === 'runs' ? (
                  <input
                    className="ebtask-v ebtask-val"
                    value={edit.maxRuns === '0' ? '' : edit.maxRuns}
                    readOnly={readOnly || saving}
                    inputMode="numeric"
                    aria-label={t('次数')}
                    placeholder={t('次数')}
                    onChange={(e) => setEdit({ ...edit, maxRuns: e.target.value })}
                  />
                ) : edit.endMode === 'until' ? (
                  <input
                    className="ebtask-v ebtask-val"
                    value={edit.until}
                    readOnly={readOnly || saving}
                    aria-label={t('结束时间')}
                    placeholder="YYYY-MM-DD HH:mm"
                    onChange={(e) => setEdit({ ...edit, until: e.target.value })}
                  />
                ) : (
                  <span className="ebtask-ro ebtask-val">{t('不停')}</span>
                )}
              </div>
            </div>

            <div className="ebtask-adv">{t('更多设置')}</div>

            <div className="ebtask-group">
              <div className="ebtask-row">
                <span className="ebtask-k">{t('每次跑在哪')}</span>
                <Select
                  label={t('每次跑在哪')}
                  className="ebtask-v"
                  value={edit.runIn}
                  disabled={readOnly || saving}
                  onChange={(v) => setEdit({ ...edit, runIn: v })}
                  options={[
                    { value: 'own', label: t('一直在同一个会话里') },
                    { value: 'new', label: t('每次都开新会话') },
                    { value: 'ebot', label: t('在 Ebot 的后台跑，不新开') },
                  ]}
                />
              </div>
              <div className="ebtask-row">
                <span className="ebtask-k">{t('模型')}</span>
                <Select
                  label={t('模型')}
                  className="ebtask-v"
                  value={edit.model}
                  disabled={readOnly || saving}
                  onChange={(v) => setEdit({ ...edit, model: v })}
                  options={modelOptions.some(({ value }) => value === edit.model)
                    ? modelOptions : [...modelOptions, { value: edit.model, label: edit.model }]}
                />
              </div>
            </div>

            {/*
              运行次数与上次运行时间属于只读状态，显示在表单底部。
            */}
            {editingJob && <div className="ebtask-state">
              <div>{stateOf(editingJob, editingRun, snap.paused, now)}</div>
              {(() => {
                const j = editingJob;
                if (!j.runs) return t('还没执行过');
                /*
                 * **分别显示上次检查与上次交付时间**。
                 *
                 * 原来只有一句「已执行 N 次 · 最近一次 <时间>」，而那个时间是**开跑时刻**。
                 * 巡检跑了一圈什么也没发现、交付失败要重试 —— 这两种情况用户看那一行
                 * 会以为"它最近一次已经交了东西"，实际没有。
                 *
                 * 现在：检查时间照旧每轮推进；交付时间**只有真交了才动**。
                 * 没交过就明说"还没交付过"，不拿检查时间顶替它。
                 */
                const check = j.lastCheckAt ? dayStamp(j.lastCheckAt) : '';
                const deliver = j.lastDeliverAt ? dayStamp(j.lastDeliverAt) : '';
                return (
                  <>
                    <div>
                      {t('已执行 {n} 次', { n: j.runs })}
                      {check ? ` · ${t('上次检查 {t}', { t: check })}` : ''}
                    </div>
                    <div>{deliver ? t('上次交付 {t}', { t: deliver }) : t('还没交付过（跑过 {n} 轮，都没有交出东西）', { n: j.runs })}</div>
                    {j.nextAt > 0 && j.lastOk === false && <div>{t('上次执行失败')}</div>}
                  </>
                );
              })()}
            </div>}

            {editingJob && (
              <div className="ebtask-actions">
                <button
                  type="button"
                  className="ebtask-btn"
                  disabled={saving || (!editingRun && !editingJob.runNowAt &&
                    (snap.paused || editingJob.status === 'paused' || limitReached(editingJob, now)))}
                  onClick={() => void submitTaskCommand({
                    cmd: editingRun || editingJob.runNowAt ? 'cancelRun' : 'runNow', id: editingJob.id,
                  })}
                >
                  {editingRun ? t('停止本轮') : editingJob.runNowAt ? t('取消排队') : t('立即运行')}
                </button>
                {editingJob.panelId && (
                  <button type="button" className="ebtask-btn" disabled={saving}
                    onClick={() => void submitTaskCommand({ cmd: 'open', id: editingJob.id }, closeEdit)}>
                    {t('打开任务会话')}
                  </button>
                )}
              </div>
            )}

            {saveErr && <div className="ebtask-err" role="alert">{saveErr}</div>}

            <div className="ebtask-foot">
              {readOnly ? (
                <>
                  <button
                    type="button"
                    className="ebtask-btn is-danger"
                    disabled={saving}
                    onClick={() => setConfirmDelete(true)}
                  >
                    {t('删掉这条')}
                  </button>
                  <span style={{ flex: 1 }} />
                  <button type="button" className="ebtask-btn is-ghost" onClick={closeEdit} disabled={saving}>
                    {t('关闭')}
                  </button>
                </>
              ) : (
                <>
                  {editingJob && (
                    <>
                      <button type="button" className="ebtask-btn" onClick={togglePause} disabled={saving}>
                        {editingJob.status === 'paused' ? t('继续') : t('暂停')}
                      </button>
                      <button
                        type="button"
                        className="ebtask-btn is-danger"
                        disabled={saving}
                        onClick={() => setConfirmDelete(true)}
                      >
                        {t('删掉这件')}
                      </button>
                    </>
                  )}
                  <span style={{ flex: 1 }} />
                  <button type="button" className="ebtask-btn is-ghost" onClick={closeEdit} disabled={saving}>
                    {t('取消')}
                  </button>
                  <button type="button" className="ebtask-btn is-primary" onClick={saveEdit} disabled={saving || (!newJob && !editingJob)}>
                    {saving ? t('正在保存…') : t('保存')}
                  </button>
                </>
              )}
            </div>
            {readOnly
              ? confirmRemoval({ cmd: 'feedRemove', ids: archiveIds }, closeEdit)
              : editingJob && confirmRemoval({ cmd: 'remove', id: editingJob.id }, closeEdit)}
          </div>
        </dialog>,
        document.body,
      )}

      {detail && createPortal(
        <dialog
          className="ebtask-mask"
          ref={taskDialog}
          aria-labelledby={taskDialogTitle}
          onCancel={(e) => {
            e.preventDefault();
            if (savingRef.current) return;
            if (confirmDelete) setConfirmDelete(false);
            else closeDetail();
          }}
        >
          <div className="ebtask-card" aria-busy={saving}>
            <div className="ebtask-head">
              <span id={taskDialogTitle} className="ebtask-h1">{detail.label}</span>
              <button type="button" className="ebtask-x" onClick={closeDetail} disabled={saving} aria-label={t('关闭')}>
                ✕
              </button>
            </div>
            <div className="ebtask-meta">
              {detail.kind === 'fail' ? t('没成') : detail.kind === 'news' ? t('提示') : t('完成')}
              {' · '}
              {dayStamp(detail.at)}
              {detail.n > 1 ? ` · ×${detail.n}` : ''}
            </div>
            <textarea className="ebtask-prompt" aria-label={t('活动内容')} readOnly value={detail.text} rows={10} />
            {saveErr && <div className="ebtask-err" role="alert">{saveErr}</div>}
            <div className="ebtask-foot">
              <button
                type="button"
                className="ebtask-btn is-danger"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                {t('删掉这条')}
              </button>
              <span style={{ flex: 1 }} />
              <button type="button" className="ebtask-btn is-ghost" onClick={closeDetail} disabled={saving}>
                {t('关闭')}
              </button>
            </div>
            {confirmRemoval({ cmd: 'feedRemove', ids: detail.ids }, closeDetail)}
          </div>
        </dialog>,
        document.body,
      )}

    </aside>
  );
}
