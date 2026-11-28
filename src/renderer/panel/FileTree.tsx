import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../core/api';
import { fileListError, type FileListEntry as Entry } from '../core/fs-list';
import { openListedPath } from '../ui/file-open';
import { forgetRecentFile, recentFiles } from '../ui/recent-files';
import { IconRestart } from '../ui/icons';
import { openArtifactMenu } from '../ui/artifact-menu';
import { useWorkspace, workspaceNow } from '../core/useWorkspace';
import { t } from '../core/i18n';
import { imeOwnsKey, isImeComposing } from './chat/imeKeys';

/**
 * 工作区文件树。
 *
 * 这是一个普通面板 —— 和别的面板一样能拖、能停靠、能分离成浮窗。
 * 点文件按类型分流（见 ui/file-open 的 openPath）：图 / 视频 / 音频 / 3D 进内置查看器，
 * 代码与文本进可编辑的文本面板（已经开着的就切过去，没开就新开一个标签）。
 *
 * 显示逻辑照主流编辑器来，不自己发明一套：
 *   1. 层级靠「一个固定的缩进步进」（15px/层），不画竖线、不上颜色
 *   2. 行首一枚单色描边图标（文件夹 / 文件），字色只用明暗两档
 *   3. 选中的是整行铺一层浅底，不额外加侧边条、不加粗
 *   4. 顶上有个过滤框，打字就把整棵树翻成一张扁平结果表（带上级路径）
 * 想往这儿加新花样之前，先问一句：主流编辑器会不会这么干。
 */

/**
 * 过滤扫描的三道闸 —— **首轮就是这三个数**（8 / 160 / 400），换个关键词不会变松。
 * 只有用户自己点「在选定目录继续搜」才按轮次翻倍：花钱扩大范围这件事得是他按的。
 */
const SCAN_DEPTH = 8;
const SCAN_DIRS = 160;
const SCAN_HITS = 400;
const ROW_NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

type DirectoryListing =
  | { status: 'ready'; entries: Entry[] }
  | { status: 'error'; message: string; retrying?: boolean };

interface DirectoryRequest {
  result: Promise<DirectoryListing | null>;
  next?: DirectoryRequest;
  replaceWith(next: DirectoryRequest): void;
}

interface BrowseSnapshot {
  open: Record<string, boolean>;
  selected: string | null;
  top: number;
}

const browseHistory = new Map<string, BrowseSnapshot>();

function claimBrowseView(key: string): BrowseSnapshot {
  const saved = browseHistory.get(key);
  // A previous mount can finish cleaning up without changing this visit's state.
  const visit = saved ? { ...saved } : { open: { '.': true }, selected: null, top: 0 };
  browseHistory.delete(key);
  browseHistory.set(key, visit);
  if (browseHistory.size > 48) {
    const oldest = browseHistory.keys().next().value;
    if (oldest !== undefined) browseHistory.delete(oldest);
  }
  return visit;
}

export async function readExpandedDirectories(
  dir: string,
  isExpanded: (path: string) => boolean,
  load: (path: string) => Promise<Entry[] | null>,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent() || !isExpanded(dir)) return;
  const entries = await load(dir);
  for (const entry of entries ?? []) {
    if (!isCurrent() || !isExpanded(dir)) return;
    if (entry.dir && isExpanded(entry.path)) await readExpandedDirectories(entry.path, isExpanded, load, isCurrent);
  }
}

/**
 * 一轮扫描的结局。**为什么要单独一份**：零结果有两种完全不同的意思 ——
 * 「确实没有」和「只翻了其中一部分」，以前合成一句「没有匹配的文件」，
 * 用户就以为那个文件不存在了。所以「扫完没有 / 为什么没扫完 / 几个目录读不出来」
 * 必须跟着 hits 一起回到界面上，而且**不能塞进 hits 数组里**（那是文件列表）。
 */
interface ScanMeta {
  /** 这一轮是哪个关键词扫出来的（防旧查询的结果盖上新查询） */
  q: string;
  /** 从哪个目录起扫（'.' = 工作区根） */
  from: string;
  /** 第几轮：1 = 首次；用户点一次「继续搜」记 +1 */
  round: number;
  /** 这一轮真的扫完了 —— 没被上限截断、也没遇到读不出来的目录 */
  complete: boolean;
  /** 被哪道闸截断的；null = 没截断 */
  cut: 'depth' | 'dirs' | 'hits' | null;
  /** 这一轮读不出来的目录数。不为 0 就**不许**说「没有匹配」 */
  unreadable: number;
  /** 这一轮真的列出来的目录数 */
  covered: number;
  /** 这一轮用的三个上限（翻倍之后的值 —— 旁注要照着实数说话） */
  budgets: { depth: number; dirs: number; hits: number };
}

/** 停下时还排在队上的一个目录（「继续搜」就从这里接） */
interface ScanFrontier {
  dir: string;
  depth: number;
  /**
   * 从这个目录列表的第几项接着看（0 / 省略 = 从头）。
   * 命中数在**一个目录看到一半**时到上限，靠它把后半截接回来 ——
   * 只记目录不再记位置的话，下一轮会因为"这个目录翻过了"直接跳过，后半截永远找不到。
   */
  skip?: number;
}

/** 一轮扫描攒下来的东西（跨轮的账住在 carry 里，见下面的 ScanCtx） */
interface ScanAcc {
  hits: Entry[];
  /** 这一轮新添的命中数（条数上限按它算，别按并进已有结果之后的总数算） */
  added: number;
  /** 这一轮被哪道闸挡住；null = 没挡住 */
  cut: ScanMeta['cut'];
  /** 停下时还排在队上的目录 —— 「继续搜」就从这里接 */
  more: ScanFrontier[];
}

interface ScanCtx {
  terms: string[];
  includeDirectories: boolean;
  budgets: ScanMeta['budgets'];
  /** 列目录：成功给列表，读不出来给 null（**null 不是空列表**，这两件事不能混） */
  listOf: (dir: string) => Promise<Entry[] | null>;
  /**
   * 同一个关键词跨轮的账：翻过哪些目录、有哪些读不出来（带着深度，好重试）。
   * 换关键词时整份换新 —— 旧查询的账一分都不许流进新查询。
   */
  carry: { visited: Set<string>; badDirs: Map<string, number> };
  /** 这一轮试过几个目录（成功的算、读不出来的也算 —— 跟原来那个 `dirs += 1` 同一个口子） */
  tried: { n: number };
  dead: () => boolean;
}

/** 一个关键词从第一次击键起，到用户不再「继续搜」为止攒下来的东西 */
interface Run {
  q: string;
  /** 1 = 首次；用户每点一次「继续搜」+1 */
  round: number;
  /** 已经上屏过的那批命中（继续搜只是接在后面，不重来一遍） */
  hits: Entry[];
  /** 上面那批命中的路径（并新命中时按它去重，别让继续搜把同一条塞两遍） */
  seen: Set<string>;
  /** 下一轮从哪儿接：首次是根，之后是被挡下的那些目录 */
  next: ScanFrontier[];
  /** 一轮轮攒下来的账（翻过哪些目录、哪些暂时读不出来） */
  carry: { visited: Set<string>; badDirs: Map<string, number> };
}

/**
 * 从 `dir` 往下扫。三道闸与原来一字不差（8 / 160 / 400，都是"超过才停"，
 * 也就是说这几个数一个没动），加进去的只是**被挡住时记一笔**：
 * 记下是哪个闸（depth / dirs / hits）、被挡的是哪个目录（进 more）。
 *
 * 用手写递归而不是队列：顺序与原来一致（深度优先、同一个目录里按列表顺序），
 * 结果集跟改之前对得上，只是多了元信息。
 */
async function scanTree(dir: string, depth: number, ctx: ScanCtx, acc: ScanAcc, skip = 0): Promise<void> {
  if (ctx.dead()) return;
  /* 翻过的目录直接跳过 —— 但**要接着半个列表看**时（skip>0）不能跳，那条路见下面 */
  if (!skip && ctx.carry.visited.has(dir)) return;
  /*
   * 三道闸。原来这三句是 `return` —— 也就是"这一支不看了，别人也不许知道"。
   * 现在照样只挡这一支（父层继续走兄弟，免得丢掉本可以找到的命中），代价是
   * `cut` 一旦置上就表示"这一轮不完整"，不表示"到此为止"。
   *
   * 顺序也照原来：深度 → 目录数 → 列目录 → 命中数。
   */
  if (depth > ctx.budgets.depth) {
    acc.cut = acc.cut ?? 'depth';
    acc.more.push({ dir, depth, skip: skip || undefined });
    return;
  }
  if (ctx.tried.n > ctx.budgets.dirs) {
    acc.cut = acc.cut ?? 'dirs';
    acc.more.push({ dir, depth, skip: skip || undefined });
    return;
  }
  if (acc.added > ctx.budgets.hits) {
    acc.cut = acc.cut ?? 'hits';
    acc.more.push({ dir, depth, skip: skip || undefined });
    return;
  }
  ctx.tried.n += 1; // 跟原来那句 `dirs += 1` 同一个位置：**试过的目录**都算，读不出来的也算
  const list = await ctx.listOf(dir);
  if (ctx.dead()) return;
  if (!list) {
    /* 读不出来：**不算翻过**，也不装成"这里面没有" —— 只记一笔账，等下轮再试 */
    if (!ctx.carry.badDirs.has(dir)) ctx.carry.badDirs.set(dir, depth);
    return;
  }
  ctx.carry.badDirs.delete(dir);
  ctx.carry.visited.add(dir);
  for (let i = skip; i < list.length; i++) {
    const e = list[i];
    if (ctx.dead()) return;
    /*
     * 这一条自己先过闸（原来那句 `if (dead || out.length > 400) return` 就卡在这里）：
     * 命中数到上限时停在这里，把**当前位置**记进 more ——
     * 继续搜从第 i 条接着看，后半截列表（含里面的子目录）一条都不会漏。
     */
    if (acc.added > ctx.budgets.hits) {
      acc.cut = acc.cut ?? 'hits';
      if (!acc.more.some((f) => f.dir === dir && f.skip === i)) acc.more.push({ dir, depth, skip: i });
      return;
    }
    if (!e.dir || ctx.includeDirectories) {
      const path = normalizeMatch(e.path);
      const name = normalizeMatch(e.name);
      if (ctx.terms.every(term => path.includes(term) || name.includes(term))) {
        acc.hits.push(e);
        acc.added += 1;
      }
    }
    // 关键修复（沿用）：只要是目录，必须继续向下递归扫描子项，绝不能截断丢弃内部文件
    if (e.dir) await scanTree(e.path, depth + 1, ctx, acc);
  }
}

/**
 * 屏上这一批结果 —— **关键词和命中是绑死的一对**。
 *
 * 只存一份 `hits` 时，"这批是哪个词扫出来的"只活在扫它的那个闭包里，界面读不到；
 * 用户改完词、新一轮结果还没回来就按回车或点上一行，读到的仍是上一批 —— 打开的就是上个词的首项。
 * 所以「结果」这个整体就叫 `{ q, hits }`，判"能不能点"时拿 `q` 与当前输入框比。
 */
interface ResultPair {
  /** 这批命中属于**规范化之后**的哪个关键词（见 normQuery） */
  q: string;
  hits: Entry[];
}

/**
 * 关键词的规范化形式：trim + 全半角归一（NFKC）+ 小写。
 *
 * 用途只有一个 —— 判断"屏上这批结果是不是当前输入框这个词的"。
 * 用户把「Ab」改成「ａＢ 」这种只差形状和空白的改法不该被当成换词：那会让结果白清一次。
 */
function normalizeMatch(raw: string): string {
  let text = raw;
  try {
    text = text.normalize('NFKC');
  } catch {
    /* 老运行时没有 normalize：退化成原样比较 */
  }
  return text.replace(/\\/g, '/').toLowerCase();
}

function normQuery(raw: string, quickRoot?: string): string {
  let text = raw.trim();
  if (quickRoot !== undefined) {
    if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
    if (quickRoot) {
      const pasted = text.replace(/\\/g, '/');
      const prefix = quickRoot.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
      // 仅在 Windows 路径上忽略大小写。根目录的身份不做 NFKC，以免认错同名外部目录。
      const windowsPath = /^[A-Za-z]:\/|^\/\//.test(prefix);
      if (windowsPath ? pasted.toLowerCase().startsWith(prefix.toLowerCase()) : pasted.startsWith(prefix)) {
        text = pasted.slice(prefix.length);
      }
    }
  }
  return normalizeMatch(text).trim();
}

/** 快速打开默认选第一项，完整匹配和文件名前缀优先。同级仍按原来的路径长度排序。 */
function sortHits(q: string, hits: Entry[], quickOpen: boolean): void {
  const priority = (entry: Entry) => {
    const name = normalizeMatch(entry.name);
    if (!quickOpen) return name.includes(q) ? 2 : 3;
    const path = normalizeMatch(entry.path);
    if (name === q || path === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    return path.includes(q) ? 3 : 4;
  };
  const ranks = new Map(hits.map(entry => [entry, priority(entry)] as const));
  hits.sort((a, b) => ranks.get(a)! - ranks.get(b)!
    || Number(a.dir) - Number(b.dir)
    || a.path.length - b.path.length);
}

/** 行首图标：单色描边，颜色跟着字色走，和编辑器里那套一致 */
const Caret = ({ open }: { open: boolean }) => (
  <svg className={`ft-caret${open ? ' is-open' : ''}`} viewBox="0 0 12 12" aria-hidden="true">
    <path
      d="M4.2 2.4 8 6l-3.8 3.6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const FolderIcon = () => (
  <svg className="ft-ic" viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M2 4.2c0-.6.5-1.1 1.1-1.1h2.5c.3 0 .6.15.8.4l.7.9h5.8c.6 0 1.1.5 1.1 1.1v6.3c0 .6-.5 1.1-1.1 1.1H3.1c-.6 0-1.1-.5-1.1-1.1V4.2z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinejoin="round"
    />
  </svg>
);

const FileIcon = () => (
  <svg className="ft-ic" viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M3.6 3.1c0-.6.5-1.1 1.1-1.1h4.1L12.4 5.5v7.4c0 .6-.5 1.1-1.1 1.1H4.7c-.6 0-1.1-.5-1.1-1.1V3.1z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinejoin="round"
    />
    <path d="M8.7 2v3.5h3.7" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
  </svg>
);

const parentOf = (p: string) => {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
};

/** 根目录路径太长就只留最后两段 —— 面板窄，尾巴比开头有用 */
const shortRoot = (p: string) => {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? p : `…/${parts.slice(-2).join('/')}`;
};

/**
 * `from` = 这棵树住在哪块面板里（抽屉里传面板 id）。
 *
 * 它只用于一件事：点文件时告诉 openPath “就从这块面板往右开一栏”。
 * 不传（独立的「文件」面板）就返回新开面板那条老路 —— 那里面板自己就是树，
 * 没有“会话区右边”可开。
 */
export function FileTree({ from, browseKey, quickOpen = false, onOpened }: {
  from?: string;
  /** 面板 / 宿主 / 主体或抽屉，同一视图返回时沿用同一个 key。 */
  browseKey?: string;
  quickOpen?: boolean;
  onOpened?: () => void;
} = {}) {
  const ws = useWorkspace();
  const viewIdentity = JSON.stringify([ws?.workspace, browseKey, from, quickOpen]);
  const renderedView = useRef(viewIdentity);
  renderedView.current = viewIdentity;
  const browseScope = !quickOpen && browseKey && ws?.workspace ? viewIdentity : '';
  const browserView = useRef<BrowseSnapshot | null>(null);
  const browseViewport = useRef<HTMLDivElement>(null);
  const [browseReady, setBrowseReady] = useState<BrowseSnapshot | null>(null);
  const scrollTouched = useRef(false);
  const [root, setRoot] = useState('');
  const [listings, setListings] = useState(() => new Map<string, DirectoryListing>());
  const [open, setOpen] = useState<Record<string, boolean>>({ '.': true });
  const openRef = useRef(open);
  const [current, setCurrent] = useState<string | null>(null);

  const applyOpen = (next: Record<string, boolean>) => {
    openRef.current = next;
    if (browserView.current) browserView.current.open = next;
    setOpen(next);
  };

  const selectPath = (path: string | null) => {
    if (browserView.current) browserView.current.selected = path;
    setCurrent(path);
  };
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const refreshToken = useRef<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => () => { refreshToken.current = null; }, []);
  const [searchRevision, setSearchRevision] = useState(0);
  const [quickError, setQuickError] = useState('');
  const quickInput = useRef<HTMLInputElement>(null);
  const quickOption = useRef<HTMLButtonElement>(null);
  const quickSelection = useRef<string | null>(null);
  const quickRequest = useRef<symbol | null>(null);
  const treeOpenRequest = useRef<symbol | null>(null);
  const quickComposing = useRef(false);
  const quickImeEnded = useRef(0);
  const quickListId = useId();

  useLayoutEffect(() => {
    if (!quickOpen) return;
    quickInput.current?.focus({ preventScroll: true });
    return () => {
      quickRequest.current = null;
      treeOpenRequest.current = null;
    };
  }, [quickOpen]);
  /**
   * 屏上这批结果 —— **查询与命中成对存**（`{ q, hits }`），hits 不许单独在外面漂。
   *
   * 为什么要成对：只存一份 hits 时，"这一批是哪一轮关键词扫出来的"只活在调用方的闭包里。
   * 用户改完词、新结果还没回来就按回车或点旧行，读到的是上一轮那份 —— 打开的就是上一轮的首项。
   */
  const [result, setResult] = useState<ResultPair | null>(null);
  const [meta, setMeta] = useState<ScanMeta | null>(null);
  const [scanning, setScanning] = useState(false);
  /**
   * 输入框里**此刻真的写着**哪个词（原样，未规范化）。
   *
   * 为什么不能读 `query`：同一个 tick 里"改关键词 + 按回车/点旧行"，state 还停在上一次渲染的值，
   * 而用户手上已经敲了新词 —— 交互门若拿 state 去比，正好认购上一轮那批命中。
   * 所以每次 onChange **先写它再 setQuery**，门的判据永远是这一份同步真值。
   */
  const queryRef = useRef('');

  /**
   * 屏上这批结果的同步真值（`result` 的 ref 镜面）。
   *
   * 点击门 / 回车门读它，不读 React state：同一 tick 里"改成 B + 按回车"时 state 还是 A 那一版，
   * 门若照着 state 判，正好把 A 的首项放过去。
   */
  const resultRef = useRef<ResultPair | null>(null);
  /** 改这批结果只走这里：ref 与 state 一起换，绝不许只有一边变 */
  const applyResult = (r: ResultPair | null) => {
    resultRef.current = r;
    setResult(r);
  };

  /** 清空过滤（Escape / 点结果里的目录）：同步真值先清，屏上那批结果当场作废，不留一帧"能点"的空隙 */
  const clearQuery = () => {
    queryRef.current = '';
    applyResult(null);
    setQuery('');
  };
  const listingsRef = useRef(listings);
  const requestsRef = useRef(new Map<string, DirectoryRequest>());
  /**
   * 查询世代号。改了关键词、或者用户点了「继续搜」，都 +1 ——
   * 老那一轮回来发现自己不是当前世代，结果**一个都不许上屏**：
   * 快速改关键词时最讨厌的就是旧查询的结果一闪而过，或者旧状态把新一轮的旁注改成「翻完了」。
   */
  const genRef = useRef(0);
  /** 当前这个关键词攒到哪儿了（换关键词就整份换新，见下面的 effect） */
  const runRef = useRef<Run | null>(null);
  /**
   * 工作区代际号。换工作区（挂载那一次也算）+1 —— 目录请求与根目录请求都在发起时记下这一代，
   * 回来对不上就整份丢弃：旧工作区的目录名不许塞进新工作区的树里（同名相对路径最容易误点）。
   *
   * 跟上面那枚 `genRef` 是两件事：那一枚管"同一次搜索的先后轮"，这一枚管"这棵树属于哪个工作区"。
   * 目录和展开状态都认工作区代际；搜索还要认当轮查询。
   */
  const wsGenRef = useRef(0);
  /** 上一枚的渲染快照：点击闭包靠它认出"我这一行是上一代画出来的" */
  const [wsGen, setWsGen] = useState(0);
  /**
   * 这棵树**此刻绑在哪一个工作区**（上面 effect 跑过之后才更新）。
   *
   * 点击门要靠它：工作区广播到达与"这个 effect 跑起来"之间有一个真实窗口 ——
   * React 还没重渲染，旧工作区的行还挂在屏上，而 `wsGenRef` 也还没挪。
   * 那时唯一的同步真源是 `workspaceNow()`（模块级 cache，广播一到就换），
   * 与这里存的那一版对不上，就说明"这一行是上一棵树的残影"。
   */
  const wsKeyRef = useRef('');
  const queryOf = (text: string) => normQuery(text, quickOpen ? wsKeyRef.current : undefined);

  const workspaceIsCurrent = (gen: number) =>
    wsGenRef.current === gen && renderedView.current === viewIdentity
    && (workspaceNow()?.workspace ?? '') === wsKeyRef.current;

  const cacheListing = (dir: string, listing: DirectoryListing) => {
    if (listingsRef.current.get(dir) === listing) return;
    const next = new Map(listingsRef.current).set(dir, listing);
    listingsRef.current = next;
    setListings(refreshToken.current === null ? next : previous => new Map(previous).set(dir, listing));
  };

  function directoryRequest(dir: string): DirectoryRequest {
    const requests = requestsRef.current;
    const pending = requests.get(dir);
    if (pending) return pending;

    let interrupt!: () => void;
    const replaced = new Promise<null>(resolve => { interrupt = () => resolve(null); });
    const listing = (async (): Promise<DirectoryListing> => {
      try {
        const entries = await api.fs.list(dir, from);
        const message = fileListError(entries);
        return message ? { status: 'error', message } : { status: 'ready', entries };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error ?? '');
        return { status: 'error', message: t('读取失败：') + detail };
      }
    })();
    const request: DirectoryRequest = {
      result: Promise.race([listing, replaced]).finally(() => {
        if (requests.get(dir) === request) requests.delete(dir);
      }),
      replaceWith(next) {
        request.next = next;
        interrupt();
      },
    };
    requests.set(dir, request);
    return request;
  }

  /** 普通浏览和搜索共用目录请求；各自检查代次后再提交回执。 */
  const load = async (dir: string, isCurrent = () => true): Promise<Entry[] | null> => {
    const gen = wsGenRef.current;
    if (!workspaceIsCurrent(gen) || !isCurrent()) return null;
    let request = directoryRequest(dir);
    for (;;) {
      const listing = await request.result;
      if (!workspaceIsCurrent(gen) || !isCurrent()) return null;
      // 副本通知把原有等待者接到同一条新请求，不等旧回执也不重复读。
      if (request.next) {
        request = request.next;
        continue;
      }
      if (!listing) return null;
      cacheListing(dir, listing);
      return listing.status === 'ready' ? listing.entries : null;
    }
  };

  /** Only a successful parent listing can prove a previously visible path has gone away. */
  function finishBrowseRestore(gen: number, complete = true) {
    if (!workspaceIsCurrent(gen)) return;
    const view = browserView.current;
    if (!view) return;

    function isMissing(path: string, directory: boolean) {
      for (let child = path; child && child !== '.'; directory = true) {
        const parent = parentOf(child);
        const listing = listingsRef.current.get(parent || '.');
        if (listing?.status === 'ready'
            && !listing.entries.some(entry => entry.path === child && (!directory || entry.dir))) return true;
        child = parent;
      }
      return false;
    }

    const removed = Object.keys(openRef.current).filter(path => isMissing(path, true));
    if (removed.length) {
      const next = { ...openRef.current };
      for (const path of removed) delete next[path];
      applyOpen(next);
    }
    if (view.selected && isMissing(view.selected, false)) selectPath(null);
    if (complete && listingsRef.current.get('.')?.status === 'ready') setBrowseReady(view);
  }

  function isOpenInTree(path: string) {
    for (let directory = path; directory; directory = parentOf(directory)) {
      if (openRef.current[directory] !== true) return false;
    }
    return true;
  }

  async function readBrowseBranch(dir: string, gen: number) {
    const alive = () => workspaceIsCurrent(gen);
    await readExpandedDirectories(
      dir, isOpenInTree,
      path => {
        const listing = listingsRef.current.get(path);
        return listing?.status === 'ready' ? Promise.resolve(listing.entries) : load(path, alive);
      },
      alive,
    );
    finishBrowseRestore(gen, dir === '.');
  }

  async function refreshTree() {
    if (quickOpen || refreshToken.current || !workspaceIsCurrent(wsGen)) return;
    const gen = ++wsGenRef.current;
    refreshToken.current = gen;
    setRefreshing(true);
    setWsGen(gen);
    ++genRef.current;
    runRef.current = null;
    requestsRef.current = new Map();
    listingsRef.current = new Map();
    if (queryOf(queryRef.current)) {
      applyResult(null);
      setMeta(null);
      setSearchRevision(revision => revision + 1);
    }

    const alive = () => refreshToken.current === gen && workspaceIsCurrent(gen);
    try {
      await readExpandedDirectories('.', isOpenInTree, dir => load(dir, alive), alive);
    } finally {
      if (alive()) {
        // 各层重新列完才移除余下的旧快照，已展开的目录在等待时保留行高。
        setListings(listingsRef.current);
        refreshToken.current = null;
        setRefreshing(false);
        finishBrowseRestore(gen);
      }
    }
  }

  const retryDirectory = (dir: string, rowGen: number) => {
    if (!workspaceIsCurrent(rowGen)) return;
    const listing = listingsRef.current.get(dir);
    if (listing?.status !== 'error' || listing.retrying) return;
    cacheListing(dir, { ...listing, retrying: true });
    void readBrowseBranch(dir, rowGen);
  };

  // 工作区根目录换了就整个重来
  useEffect(() => {
    /*
     * 换工作区 = 代际 +1，让**在途的一切**当场失效：
     *   · `wsGenRef`：旧工作区的目录请求 / 根目录请求回来时对不上号，一个条目不写（见 load / openAncestors）；
     *   · `genRef`：旧工作区的过滤扫描及其目录缓存回执一并作废。
     * 以前这里只清状态、不让回执失效，A→B 时 A 的文件名就落到 B 的树里；A→B→A 时第一轮 A 的老请求
     * 还会盖掉最后一轮的数据。
     */
    const gen = wsGenRef.current + 1;
    wsGenRef.current = gen;
    setWsGen(gen);
    wsKeyRef.current = ws?.workspace ?? '';
    refreshToken.current = null;
    setRefreshing(false);
    genRef.current += 1;
    runRef.current = null;
    const empty = new Map<string, DirectoryListing>();
    listingsRef.current = empty;
    setListings(empty);
    requestsRef.current = new Map();
    const visit = browseScope ? claimBrowseView(browseScope) : null;
    browserView.current = visit;
    scrollTouched.current = false;
    setBrowseReady(null);
    applyOpen(visit?.open ?? { '.': true });
    selectPath(visit?.selected ?? null);
    setFocusedPath(null);
    quickRequest.current = null;
    quickSelection.current = null;
    quickComposing.current = false;
    quickImeEnded.current = 0;
    setQuickError('');
    if (quickOpen) setRoot('');
    setQuery('');
    queryRef.current = ''; // 同步真值跟着清：点名那一下读的是它
    /* 旧工作区那一批命中与旁注也不许留在屏上（清空查询之后更不该还能看见 A 的东西） */
    applyResult(null);
    setMeta(null);
    setScanning(false);
    /* 根目录名同样认代际：晚到的 A 根目录不许写进 B 的抬头 */
    void api.fs.root().then((r) => {
      if (workspaceIsCurrent(gen)) setRoot(r);
    });
    if (!quickOpen) void readBrowseBranch('.', gen);
    return () => {
      wsGenRef.current += 1;
      genRef.current += 1;
    };
  }, [viewIdentity]);

  useEffect(() => api.fs.onCopyCreated?.(({ root, dir }) => {
    if (root !== wsKeyRef.current || !workspaceIsCurrent(wsGenRef.current)) return;
    const pending = requestsRef.current.get(dir);
    if (!pending && !listingsRef.current.has(dir)) return;
    if (pending) requestsRef.current.delete(dir);
    const next = new Map(listingsRef.current);
    next.delete(dir);
    listingsRef.current = next;
    // 刷新只作废请求，老列表继续占位，等新结果正常合并。
    if (refreshToken.current === null) setListings(next);
    if (pending) pending.replaceWith(directoryRequest(dir));
    void load(dir);
    if (queryOf(queryRef.current)) {
      genRef.current += 1;
      setSearchRevision(revision => revision + 1);
    }
  }), [viewIdentity]);

  /**
   * 跑一轮扫描：从 `run.next` 那些目录接着翻，把新命中并进 `run.hits`。
   *
   * `gen` 是这一轮的世代号。回来时世代对不上（用户已经改了关键词/又点了一次继续搜），
   * 结果与状态**一个都不许上屏** —— 这是"快速改关键词不得混入旧结果"那条的落点。
   */
  const step = async (gen: number, run: Run) => {
    const wsGenAtStart = wsGenRef.current;
    const alive = () => genRef.current === gen && workspaceIsCurrent(wsGenAtStart);
    if (!alive()) return;
    // 同步取走本轮起点，扫描结束前的重复点击不能再次消费同一批目录。
    const queue = run.next;
    run.next = [];
    setScanning(true);
    const budgets = {
      depth: SCAN_DEPTH * run.round,
      dirs: SCAN_DIRS * run.round,
      hits: SCAN_HITS * run.round,
    };
    const ctx: ScanCtx = {
      // 输入目录和文件名的片段可用空格分隔。带斜杠的路径（包括有空格的目录）作为整体匹配。
      terms: quickOpen && !run.q.includes('/') ? run.q.split(/\s+/) : [run.q],
      includeDirectories: !quickOpen,
      budgets,
      carry: run.carry,
      /* 每一轮的"试过几个目录"从头算：上限本身已经按轮次放大了 */
      tried: { n: 0 },
      dead: () => !alive(),
      listOf: (dir) => {
        const cached = listingsRef.current.get(dir);
        return cached?.status === 'ready' ? Promise.resolve(cached.entries) : load(dir, alive);
      },
    };
    const acc: ScanAcc = { hits: [], added: 0, cut: null, more: [] };
    for (const f of queue) {
      if (!alive()) return;
      if (acc.added > budgets.hits) {
        /* 命中已经够这一轮的上限了：剩下的位置原样记下来，等用户按继续搜 */
        acc.cut = acc.cut ?? 'hits';
        acc.more.push(f);
        continue;
      }
      await scanTree(f.dir, f.depth, ctx, acc, f.skip ?? 0);
    }
    if (!alive()) return;

    /* 并进已上屏的那批：按路径去重（继续搜会把之前翻过的边界再碰一次） */
    for (const e of acc.hits) {
      if (run.seen.has(e.path)) continue;
      run.seen.add(e.path);
      run.hits.push(e);
    }
    sortHits(run.q, run.hits, quickOpen);

    /* 下一轮的起点：这一轮被闸挡下的位置 + 这一轮读不出来的目录（重试它们也靠继续搜） */
    const bad: ScanFrontier[] = [...run.carry.badDirs.entries()].map(([dir, depth]) => ({ dir, depth }));
    /* 去重按「目录 + 从第几条接」：同一个目录的"从第 i 条起"和"整个没进去"是两件事 */
    const seenFront = new Set<string>();
    run.next = [...acc.more, ...bad].filter((f) => {
      const key = `${f.dir}#${f.skip ?? 0}`;
      if (seenFront.has(key)) return false;
      seenFront.add(key);
      return true;
    });

    /* 这一批命中与它所属的词一起上屏（`{q, hits}` 成对）—— 界面靠 q 判"能不能点" */
    applyResult({ q: run.q, hits: run.hits.slice() });
    setMeta({
      q: run.q,
      from: '.',
      round: run.round,
      /* 完整 = 这一轮没被上限截住，而且一个目录都没读不出来 */
      complete: acc.cut === null && run.carry.badDirs.size === 0,
      cut: acc.cut,
      unreadable: run.carry.badDirs.size,
      covered: run.carry.visited.size,
      budgets,
    });
    setScanning(false);
  };

  /** 「在选定目录继续搜」：同一个关键词再跑一轮，上限按轮次翻倍（**只有用户按了才扩大到这儿**） */
  const continueSearch = () => {
    const run = runRef.current;
    if (!run || !run.next.length) return;
    run.round += 1;
    genRef.current += 1;
    const gen = genRef.current;
    void step(gen, run);
  };

  /** 过滤：不在这棵树上打转，直接把已展开之外的目录也扫出来（有深度和条数上限） */
  useEffect(() => {
    const q = queryOf(query);
    genRef.current += 1; // 在途的那一轮就此作废（结果与状态都不许再上屏）
    if (!q) {
      runRef.current = null;
      applyResult(null);
      setMeta(null);
      setScanning(false);
      return;
    }
    /* 新关键词 = 新账本：翻过哪些目录、读不出来哪些、上一轮到什么进度，一分都不许带过来。
       上一轮的旁注当场清掉。**上一轮的命中留在屏上防闪烁，但整批停用** ——
       它的 `result.q` 还是上一轮那个词，与输入框现在写的对不上；界面据此给每行挂上
       is-stale（不可点、不可聚焦、回车不认），等这一轮扫完再换成新的一对。 */
    setMeta(null);
    setScanning(true); // 从这一击起就是"在翻" —— 120ms 的空档里不许显示"没有匹配"
    const run: Run = {
      q,
      round: 1,
      hits: [],
      seen: new Set<string>(),
      next: [{ dir: '.', depth: 0 }],
      carry: { visited: new Set<string>(), badDirs: new Map<string, number>() },
    };
    runRef.current = run;
    const gen = genRef.current;
    /* 打字不停的时候别每一击都开一轮（原来那 120ms 的窗口照旧） */
    const timer = setTimeout(() => void step(gen, run), 120);
    return () => clearTimeout(timer);
  }, [query, searchRevision, quickOpen]);

  const toggle = (path: string) => {
    if (openRef.current[path] === true) {
      const next = { ...openRef.current };
      delete next[path];
      applyOpen(next);
      return;
    }
    applyOpen({ ...openRef.current, [path]: true });
    void readBrowseBranch(path, wsGenRef.current);
  };

  /**
   * 展开一个路径的所有祖先目录；若 openSelf 为 true，则将该路径本身也设为展开。
   *
   * 工作区切换后，已有的列目录请求作废，也停止读取剩余层级。
   */
  const openAncestors = async (targetPath: string, openSelf = false) => {
    const gen = wsGenRef.current;
    const norm = targetPath.replace(/\\/g, '/');
    const parts = norm.split('/').filter(Boolean);
    const toOpen: Record<string, boolean> = { '.': true };
    let cur = '';
    const len = openSelf ? parts.length : parts.length - 1;
    for (let i = 0; i < len; i++) {
      if (!workspaceIsCurrent(gen)) return;
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      toOpen[cur] = true;
      if (listingsRef.current.get(cur)?.status !== 'ready') await load(cur);
    }
    if (!workspaceIsCurrent(gen)) return;
    applyOpen({ ...openRef.current, ...toOpen });
  };

  /**
   * 点击前的一票否决：这一行还属于「此刻」这棵树吗。
   *
   * 判据用缓存里的**同步真值**（listingsRef + 它所属的父目录），不读 React state ——
   * 切工作区那一下 state 还没刷新，而退回的旧条目正等着被点中。
   */
  const belongsToTree = (e: Entry): boolean => {
    const parent = parentOf(e.path);
    const listing = listingsRef.current.get(parent || '.');
    return listing?.status === 'ready' && listing.entries.some((x) => x.path === e.path && x.dir === e.dir);
  };

  /**
   * **交互门**：屏上这批命中，是不是当前输入框这个词扫出来的。
   *
   * 判据全用同步真值（`queryRef` + `resultRef`），不读 state —— 同一 tick 里
   * "改成 B + 按回车"那一下，state 还停在 A，门要是看 state 正好把 A 的首项放出去。
   * 规范化之后比（trim + 全半角 + 大小写）：只差形状和空白不算换词，那批结果继续认。
   */
  const resultIsCurrent = (): boolean => {
    const r = resultRef.current;
    if (!r) return false;
    return r.q === queryOf(queryRef.current);
  };

  /**
   * `rowGen` = 画这一行时的工作区代际。行还挂在屏上、树已经换过工作区的那一下，
   * 这一行就是上一代的残影 —— 复制、打开、展开，一个动作都不许做。
   *
   * 两道判据缺一不可：
   *   · 代际（`rowGen !== wsGenRef.current`）挡"新树已经装上、旧行还没撤"；
   *   · 工作区身份（`workspaceNow()?.workspace !== wsKeyRef.current`）挡最窄的那个窗口 ——
   *     广播已经到了、effect 还没跑，此刻代际没挪、屏上还是旧行。
   *
   * `fromHit` = 这一行/这一下是**过滤结果**里来的：那样还得再过一道查询配对门，
   * 上一轮关键词留下的命中（哪怕还画在屏上防闪烁）一律点不动、回车也不认。
   */
  const quickFailure = (path: string) => t('无法打开文件：{path}', { path });
  const canUseRecent = () => {
    const snapshot = workspaceNow();
    if (!quickOpen || !snapshot?.workspace || snapshot.workspace !== wsKeyRef.current || queryOf(queryRef.current)) return false;
    if (!from) return true;
    const source = snapshot.panels?.[from];
    return Boolean(source && !source.privacy);
  };

  async function openQuickFile(e: Entry, rowGen: number, recent = false) {
    if (e.dir || quickRequest.current || quickComposing.current) return;
    const request = Symbol();
    quickRequest.current = request;
    quickSelection.current = e.path;
    setFocusedPath(e.path);
    setQuickError('');
    const isCurrent = () => quickRequest.current === request && workspaceIsCurrent(rowGen) && (!recent || canUseRecent());
    let opened = false;
    let unavailable = false;
    let detail = '';
    try {
      opened = await openListedPath(e.path, from, isCurrent, recent ? () => { unavailable = true; } : undefined);
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error ?? '');
    }
    const active = isCurrent();
    if (quickRequest.current === request) quickRequest.current = null;
    if (!active) return;
    if (unavailable) {
      forgetRecentFile(wsKeyRef.current, e);
      quickSelection.current = null;
      setFocusedPath(null);
    }
    if (opened === true) onOpened?.();
    else setQuickError(quickFailure(e.path) + (detail ? ' · ' + detail : ''));
  }

  function pickRecent(e: Entry, rowGen: number) {
    if (!workspaceIsCurrent(rowGen) || !canUseRecent() || !recentFiles(wsKeyRef.current).includes(e)) return;
    void openQuickFile(e, rowGen, true);
  }

  const pick = (e: Entry, rowGen: number, fromHit = false) => {
    if (!workspaceIsCurrent(rowGen)) return;
    if (fromHit && !resultIsCurrent()) return;
    if (!belongsToTree(e)) {
      /* 缓存里已经没有它（多半是旧工作区迟到条目被丢掉之后的残留）：
         只撤掉选中，绝不去打开一个不属于当前根目录的路径 */
      selectPath(null);
      if (quickOpen && !e.dir) setQuickError(quickFailure(e.path));
      return;
    }
    if (quickOpen) {
      void openQuickFile(e, rowGen);
      return;
    }
    if (e.dir) {
      if (fromHit) {
        // 过滤模式（这一行来自结果表）点击文件夹：展开该文件夹并清空过滤，在树中无缝定位展开
        selectPath(e.path);
        void openAncestors(e.path, true);
        clearQuery();
      } else {
        void toggle(e.path);
      }
    } else {
      selectPath(e.path);
      // 传自己所在的 panel：抽屉里点文件 → 就在同一块面板右边那一栏里换，
      // 不新开面板；而“文件”面板自己点（from 是 files 面板）不是对话面板，
      // 会自然退回“新开一块”那条老路。
      const request = Symbol();
      treeOpenRequest.current = request;
      setQuickError('');
      const current = () => workspaceIsCurrent(rowGen);
      const showFailure = (detail = '') => {
        if (treeOpenRequest.current === request && current()) {
          setQuickError(quickFailure(e.path) + (detail ? ' · ' + detail : ''));
        }
      };
      void openListedPath(e.path, from, current).then(opened => {
        if (!opened) showFailure();
      }, error => showFailure(error instanceof Error ? error.message : String(error ?? '')));
      void openAncestors(e.path, false);
    }
  };

  // 过滤时只显示搜索结果，目录回执无需重建隐藏的树。
  const currentQ = queryOf(query);
  const showTree = currentQ === '';
  const stale = currentQ !== '' && (!result || result.q !== currentQ);
  const recent = showTree && canUseRecent() ? recentFiles(wsKeyRef.current) : [];
  const ranked = showTree ? recent : !stale ? result?.hits ?? [] : [];
  const quickIndex = quickOpen ? Math.max(0, ranked.findIndex(e => e.path === focusedPath)) : -1;
  const quickPath = ranked[quickIndex]?.path;
  const optionId = (index: number) => quickListId + '-' + index;

  useLayoutEffect(() => {
    if (quickOpen) quickOption.current?.scrollIntoView({ block: 'nearest' });
  }, [quickOpen, quickPath]);

  useLayoutEffect(() => {
    const viewport = browseViewport.current;
    if (!browseScope || !showTree || !viewport || !browseReady || browseReady !== browserView.current) return;
    if (!scrollTouched.current) {
      viewport.scrollTop = Math.max(0, Math.min(browseReady.top, viewport.scrollHeight - viewport.clientHeight));
    }
    scrollTouched.current = false;
    return () => {
      if (!queryOf(queryRef.current)) browseReady.top = viewport.scrollTop;
    };
  }, [browseScope, showTree, browseReady]);

  function touchScrollRestore() {
    if (browserView.current && browseReady !== browserView.current) scrollTouched.current = true;
  }

  const rememberScroll = () => {
    if (!showTree) return;
    const view = browserView.current;
    const viewport = browseViewport.current;
    if (view && viewport && view === browseReady && !queryOf(queryRef.current)) view.top = viewport.scrollTop;
  };

  function changeFilter(value: string) {
    if (queryOf(value)) rememberScroll();
    if (quickOpen && queryOf(value) !== queryOf(queryRef.current)) {
      quickSelection.current = null;
      quickRequest.current = null;
      setFocusedPath(null);
      setQuickError('');
    }
    // 同一 tick 紧跟输入的回车和点击也必须认当前关键词。
    queryRef.current = value;
    setQuery(value);
  }

  const filterKeys = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const { key } = event;
    if (quickComposing.current || imeOwnsKey(event, quickImeEnded.current)) {
      if (!quickComposing.current && !isImeComposing(event)) quickImeEnded.current = 0;
      if (key === 'Enter' || key === 'Escape') event.stopPropagation();
      return;
    }
    if (!quickOpen) {
      if (event.key === 'Escape') clearQuery();
      else if (event.key === 'Enter' && resultIsCurrent()) {
        const first = resultRef.current?.hits[0];
        if (first) pick(first, wsGen, true);
      }
      return;
    }

    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!workspaceIsCurrent(wsGen)) return;
    const isRecent = !queryOf(queryRef.current);
    const hits = isRecent
      ? (canUseRecent() ? recent : [])
      : (resultIsCurrent() ? resultRef.current?.hits : []);
    if (!hits?.length) return;
    const index = Math.max(0, hits.findIndex(e => e.path === quickSelection.current));
    if (key === 'Enter') {
      if (isRecent) pickRecent(hits[index], wsGen);
      else pick(hits[index], wsGen, true);
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      const next = Math.max(0, Math.min(hits.length - 1, index + (key === 'ArrowDown' ? 1 : -1)));
      const path = hits[next].path;
      quickSelection.current = path;
      setFocusedPath(path);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  // 每批可见文件行只占一个 Tab 停靠点，方向键在行内移动。
  const navigateRows = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!ROW_NAV_KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!workspaceIsCurrent(wsGen) || (!showTree && !resultIsCurrent())) return;
    const button = event.target;
    if (!(button instanceof HTMLButtonElement) || !button.classList.contains('ft-row')) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.ft-row:not(:disabled)'));
    const index = rows.indexOf(button);
    if (index < 0) return;
    if (showTree) touchScrollRestore();
    const file = button.dataset.path ?? '';
    let next: HTMLButtonElement | undefined;

    switch (event.key) {
      case 'ArrowUp': next = rows[index - 1]; break;
      case 'ArrowDown': next = rows[index + 1]; break;
      case 'Home': next = rows[0]; break;
      case 'End': next = rows.at(-1); break;
      case 'ArrowRight':
        if (!showTree) return;
        if (button.getAttribute('aria-expanded') === 'false') button.click();
        else if (parentOf(rows[index + 1]?.dataset.path ?? '') === file) next = rows[index + 1];
        break;
      case 'ArrowLeft':
        if (!showTree) return;
        if (button.getAttribute('aria-expanded') === 'true') button.click();
        else next = rows.find((row) => row.dataset.path === parentOf(file));
        break;
      default: return;
    }
    event.preventDefault();
    next?.focus();
  };

  const rows = useMemo(() => {
    if (quickOpen || !showTree) return [];
    const isVisible = (file: string) => {
      let parent = parentOf(file);
      const parentListing = listings.get(parent || '.');
      if (parentListing?.status !== 'ready' || !parentListing.entries.some((row) => row.path === file)) return false;
      while (parent) {
        if (open[parent] !== true) return false;
        parent = parentOf(parent);
      }
      return true;
    };
    const rootListing = listings.get('.');
    if (!rootListing || (rootListing.status === 'ready' && !rootListing.entries.length)) {
      return [
        <div key="root-state" className="ft-empty" role="status">
          {rootListing ? t('工作区暂无可显示的文件') : t('读取中…')}
        </div>,
      ];
    }
    const tabPath = focusedPath && isVisible(focusedPath) ? focusedPath
      : current && isVisible(current) ? current
      : rootListing?.status === 'ready' ? rootListing.entries[0]?.path : undefined;
    const out: React.ReactNode[] = [];
    const walk = (dir: string, depth: number) => {
      const listing = listings.get(dir);
      if (!listing) return;
      if (listing.status === 'error') {
        out.push(
          <div key={`directory-error:${dir}`} className="ft-note ft-dir-error" style={{ paddingLeft: 6 + depth * 15 }}>
            <span className="ft-note-main" title={listing.message} role="status">{listing.message}</span>
            <button
              type="button"
              className="ft-chip"
              disabled={listing.retrying}
              onClick={() => retryDirectory(dir, wsGen)}
            >
              {listing.retrying ? t('读取中…') : t('重试')}
            </button>
          </div>,
        );
        return;
      }
      if (!listing.entries.length) {
        out.push(
          <div key={`directory-empty:${dir}`} className="ft-empty" style={{ paddingInlineStart: 6 + depth * 15 }}>
            {t('文件夹为空')}
          </div>,
        );
        return;
      }
      for (const e of listing.entries) {
        out.push(
          <Row
            key={`entry:${e.path}`}
            e={e}
            depth={depth}
            open={open[e.path] === true}
            on={current === e.path}
            tabStop={tabPath === e.path}
            onFocus={() => setFocusedPath(e.path)}
            onPick={() => pick(e, wsGen)}
          />,
        );
        if (e.dir && open[e.path] === true) walk(e.path, depth + 1);
      }
    };
    walk('.', 0);
    return out;
  }, [quickOpen, showTree, listings, open, current, focusedPath, wsGen]);
  /**
   * 屏上那批命中是不是**过期了**（属于上一个词、或者根本还没有一批）。
   *
   * 它只决定「怎么画」：过期的行照旧留在屏上防闪烁，但整批挂 is-stale ——
   * 灰下去、不可点、不可聚焦。拦不拦得住不靠它，靠 pick / 回车那两处的同步真值门。
   */
  const resultTabPath = !showTree && !stale
    ? result?.hits.find((entry) => entry.path === focusedPath)?.path ?? result?.hits[0]?.path
    : undefined;

  /**
   * 结果的旁注：**扫全了没有**。
   *
   * 只有 complete 才允许界面上出现「没有匹配的文件」；不完整就写清"为什么没扫完"，
   * 并把「在选定目录继续搜」交给用户按 —— 扩大范围这件事不能自己悄悄做。
   */
  const note = meta && !meta.complete ? (
    <div className="ft-note">
      <span className="ft-note-main">
        {[
          t('结果不完整'),
          meta.cut === 'depth'
            ? t('只翻到第 {n} 层，更深的目录没进去', { n: meta.budgets.depth })
            : meta.cut === 'dirs'
              ? t('这一轮只翻到 {n} 个目录', { n: meta.covered })
              : meta.cut === 'hits'
                ? t('结果到这一轮上限 {n} 条就停了', { n: meta.budgets.hits })
                : '',
          meta.unreadable > 0 ? t('另有 {k} 个目录没读出来', { k: meta.unreadable }) : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      {scanning || runRef.current?.next.length ? (
        <button type="button" className="ft-chip" onClick={continueSearch} disabled={scanning}>
          {t('在选定目录继续搜')}
        </button>
      ) : null}
    </div>
  ) : null;

  const renderHits = (hits: readonly Entry[], disabled = false, fromRecent = false) => {
    const matches = hits.map((e, index) => {
      const selected = !disabled && (quickOpen ? index === quickIndex : current === e.path);
      return (
        <Row
          key={e.path}
          e={e}
          depth={0}
          open={false}
          on={selected}
          flat
          disabled={disabled}
          tabStop={!quickOpen && resultTabPath === e.path}
          onFocus={quickOpen || disabled ? undefined : () => setFocusedPath(e.path)}
          onPick={() => fromRecent ? pickRecent(e, wsGen) : pick(e, wsGen, true)}
          option={quickOpen ? { id: optionId(index), ref: selected ? quickOption : undefined } : undefined}
        />
      );
    });
    return quickOpen
      ? <div role="listbox" id={quickListId} aria-label={t('快速打开文件')}>{matches}</div>
      : matches;
  };

  return (
    <div className={quickOpen ? 'file-tree is-quick' : 'file-tree'}>
      <div className="ft-head">
        <div className="ft-rootline">
          <span className="ft-roottag">{t('工作区')}</span>
          <span className="ft-root" title={root}>
            {root ? shortRoot(root) : '…'}
          </span>
          {!quickOpen && (
            <button
              type="button"
              className="ft-refresh"
              title={t('刷新文件列表')}
              aria-label={t('刷新文件列表')}
              aria-busy={refreshing}
              disabled={refreshing}
              onClick={() => void refreshTree()}
            >
              <IconRestart />
            </button>
          )}
        </div>
        <input
          type="search"
          className="ft-filter"
          ref={quickOpen ? quickInput : undefined}
          role={quickOpen ? 'combobox' : undefined}
          aria-label={quickOpen ? t('快速打开文件') : undefined}
          aria-autocomplete={quickOpen ? 'list' : undefined}
          aria-expanded={quickOpen ? ranked.length > 0 : undefined}
          aria-controls={quickOpen && ranked.length ? quickListId : undefined}
          aria-activedescendant={quickPath ? optionId(quickIndex) : undefined}
          value={query}
          spellCheck={false}
          placeholder={quickOpen ? t('输入文件名、路径或多个关键词…') : t('过滤文件…')}
          onChange={ev => changeFilter(ev.target.value)}
          onCompositionStart={() => {
            quickComposing.current = true;
            quickImeEnded.current = 0;
          }}
          onCompositionEnd={ev => {
            quickComposing.current = false;
            quickImeEnded.current = Date.now();
            changeFilter(ev.currentTarget.value);
          }}
          onKeyDown={filterKeys}
        />
        {quickError && <div className="ft-quick-error" role="alert">{quickError}</div>}
      </div>

      <div
        className="ft-list"
        ref={browseScope ? browseViewport : undefined}
        onScroll={browseScope ? rememberScroll : undefined}
        onWheel={browseScope && showTree ? touchScrollRestore : undefined}
        onPointerDown={browseScope && showTree ? touchScrollRestore : undefined}
        onKeyDown={quickOpen ? undefined : navigateRows}
      >
        {showTree ? (
          quickOpen ? (recent.length > 0 && (
            <>
              <div className="ft-note">{t('最近打开的文件')}</div>
              {renderHits(recent, false, true)}
            </>
          )) : rows
        ) : !result || stale ? (
          /* 查询失配（新词还没扫出来，或旧一轮被丢弃）：旧行仍画在屏上防闪烁，但整批停用 ——
             不可点、不可聚焦、回车也不认。这一条同时挡住了"等 B 回来再自动打开 A 留下的首项"。 */
          <>
            <div className="ft-note">
              <span className="ft-note-main">{t('正在搜索…')}</span>
            </div>
            {renderHits(result?.hits ?? [], true)}
          </>
        ) : result.hits.length === 0 ? (
          /* 零结果分两种：真扫完了（才敢说没有）/ 没扫完（说了就是骗人） */
          note ? (
            <>
              {note}
              {!scanning && <div className="ft-empty">{t('还没翻完 —— 还不能确认没有这个文件')}</div>}
            </>
          ) : (
            <div className="ft-empty">{scanning ? t('翻目录…') : t('没有匹配的文件')}</div>
          )
        ) : (
          <>
            {note}
            {renderHits(result.hits)}
          </>
        )}
      </div>
    </div>
  );
}

function Row(props: {
  e: Entry;
  depth: number;
  open: boolean;
  on: boolean;
  flat?: boolean;
  /** 停用（查询失配时那一批旧行）：不可点、不可聚焦、右键也不出菜单 */
  disabled?: boolean;
  tabStop?: boolean;
  option?: { id: string; ref?: React.Ref<HTMLButtonElement> };
  onFocus?(): void;
  onPick(): void;
}) {
  const { e, depth, open, on, flat, disabled, tabStop, option, onFocus, onPick } = props;
  const parent = flat ? parentOf(e.path) : '';

  return (
    <button type="button"
      className={`ft-row${on ? ' is-on' : ''}${e.dir ? ' is-dir' : ''}${disabled ? ' is-stale' : ''}`}
      style={{ paddingLeft: 6 + (flat ? 0 : depth) * 15 }}
      data-path={e.path}
      id={option?.id}
      ref={option?.ref}
      role={option ? 'option' : undefined}
      aria-label={option ? e.path : undefined}
      aria-selected={option ? on : undefined}
      aria-expanded={e.dir && !flat ? open : undefined}
      onFocus={onFocus}
      onMouseDown={option ? ev => ev.preventDefault() : undefined}
      onClick={disabled ? undefined : onPick}
      title={
        disabled
          ? t('这一行是上一个关键词的结果，已停用')
          : option ? e.path
          : e.dir
            ? (flat ? `${e.path} · 点击在目录树中展开` : e.path)
            : `${e.path} · ${sizeText(e.size)} · 右键更多`
      }
      tabIndex={!disabled && tabStop ? 0 : -1}
      disabled={disabled}
      aria-disabled={disabled || undefined}
      /* 右键提供另存为、资源管理器和复制路径等文件操作。 */
      onContextMenu={disabled || e.dir || option ? undefined : (ev) => openArtifactMenu(ev, e.path)}
    >
      {option ? (
        <>
          <FileIcon />
          <span className="ft-quick-label">
            <span className="ft-name">{e.name}</span>
            <span className="ft-up">{parent || '.'}</span>
          </span>
        </>
      ) : (
        <>
          {flat && <span className="ft-up">{parent || '.'}</span>}
          {e.dir ? <Caret open={open} /> : <span className="ft-spacer" />}
          {e.dir ? <FolderIcon /> : <FileIcon />}
          <span className="ft-name">{e.name}</span>
        </>
      )}
    </button>
  );
}

const sizeText = (n: number) =>
  n > 1024 * 1024 ? `${Math.round(n / 1024 / 1024)}M` : n > 1024 ? `${Math.round(n / 1024)}K` : `${n}`;
