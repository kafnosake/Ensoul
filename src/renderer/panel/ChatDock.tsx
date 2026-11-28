import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatResponse, ChatVideo, LiveTask, Panel, PanelNote, TaskRecord } from '../../shared/types';
import { api } from '../core/api';
import type { AskView } from '../core/api';
import { IconArrowDown, IconChevron, IconIncognito, IconSearch } from '../ui/icons';
import { onAppearance, getToolStepMode } from '../ui/theme';
import { PanelZoomChip } from '../ui/ZoomOverlay';
import { Composer } from './chat/Composer';
import { PrivacyChip } from './chat/PrivacyChip';
import { Message } from './chat/Message';
import { ChatFind } from './chat/ChatFind';
import { ToolGroup } from './chat/toolgroup';
import { applyChatStreamEvent, buildChatTimeline, emptyChatStream, restoreChatStream } from './chat/timeline';
import type { ChatStreamEvent } from './chat/timeline';
import { renderMarkdown } from '../ui/markdown';
import { LiveCard } from './chat/LiveCard';
import { NoteGauge } from './chat/NoteGauge';
import type { NoteGaugeHandle } from './chat/NoteGauge';
import { imeOwnsKey } from './chat/imeKeys';
import { AskBar } from './chat/AskBar';
import type { AskAnswerDraft } from './chat/AskBar';
import { HeadStatusChip } from './chat/HeadStatus';
import { HistRail } from './chat/HistRail';
import { SideDockHead } from './SideDock';
import { withPanelTab } from './side-tabs';
import { AnchoredPopover } from '../ui/popover';
import { FOLLOW_SLACK, PAGE, PEEK_W } from './chat/constants';
import { readChatPosition, rememberChatPosition, type ChatReadingPosition } from './chat/read-position';
import type { ChatQuote } from './chat/types';
import type { ChatSubmitDraft } from '../../shared/chat-draft';
import type { ChatSubmitReceipt } from '../core/api';
import { composeMessage } from './chat/compose-message';
import { keptMentionOffset } from '../../shared/mention-offset';
import { takeQuotes } from './chat/transfer';
import { readDraftQuotes, writeDraftQuotes } from './chat/drafts';
import { useDraftMedia } from './chat/useDraftMedia';
import { ANNOT_GO, ANNOT_REQ, annotGen, annotOf, claimAnnot, doneAnnot, readyAnnot, type AnnotRequest } from './chat/annot-drop';
import { SelectionToolbar, SelectionPos } from './chat/SelectionToolbar';
import { copyText } from '../ui/clipboard';
import { fmtTime } from './chat/format';
import { agoOf, effectiveStatus, isBad, isLive, listSubRows, nameOfRow, rowPhrase, shortState, subRowsOf } from './chat/subagents';
import type { SubRow } from './chat/subagents';
import { useNotes } from './chat/useNotes';
import { useUserHighlights } from './chat/useUserHighlights';
import { absOffset, makeRange, paintHighlights, clearHighlights, revealFindResult } from './chat/highlight-dom';
import { useSessionWidth } from './chat/useSessionWidth';
import { useWorkspace, hydratePanel, needsPanelBody, editPanelMessage } from '../core/useWorkspace';
import { zoomScale } from '../ui/zoom-space';

/**
 * 消息列虚拟列表的三个常数（见下面「按消息 ID 锚定的可变高度虚拟列表」那一段）。
 *
 * 挂载条数 = 视口里那几条 + 上下各 OVERSCAN 条缓冲 —— **只跟视口高度有关**，
 * 不随展开的历史总量增长。这才是这次改造的目的：以前 DOM 条数 = 展开的页数 × PAGE。
 */
const OVERSCAN = 6;
/** 条目之间那道缝（.dock-log 的 flex gap）。算占位块高度时必须算进去，否则越滚越偏 */
const ITEM_GAP = 11;
/** 还没量过的条目先按这个高度占位（量过之后会被平铺高度顶替，并随即校正滚动位置） */
const ITEM_EST = 60;
const NO_LIVE_RESPONSES: ChatResponse[] = [];

/**
 * 对话面板（外壳）：头部 + 消息区 + 输入区 + 会话列那两条可拖的边。
 * 一块块分在 ./chat/ 下面 —— 这里只负责把它们摆在一起，
 * 以及管住"这一轮要发出去的东西"（草稿 / 待发的图 / 是否在跑 / 会话列的宽度）。
 *
 * 便签**不住在这里**：它是右边缘那条宽度 0 的刻度（NoteGauge），读的是插件写的
 * `.ensoul/state/notes.json`。会话列有多宽、便签有几条，是两件不相干的事。
 */
/**
 * 面板自己的对话框 —— 这个项目的对话框就是这里。
 *
 * 它是 composer 形态：输入框下面一条工具栏，
 *   · 左边「＋」引用工作区文件（插 `@路径`，发出去时带上文件内容）
 *   · 右边**模型选择**就贴在输入框上（这个窗口用哪个模型，一眼看到、随手能换）
 *   · 最右是发送/停止
 */
const StreamingMarkdown = React.memo(function StreamingMarkdown({ content }: { content: string }) {
  return <>{renderMarkdown(content, { copyCodeBlocks: true })}</>;
});

/**
 * 思维链只摆最后一段：要的是"它此刻在想什么"，不是把它的草稿摊满一屏。
 * 摊满一屏正是"莫名其妙一大堆文字"的来源之一。
 */
function tailOf(s: string, n = 220) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
}

/**
 * 「到点自动接受」还剩多少毫秒 —— 卡片上那一行倒计时就靠它。
 *
 * 为什么按**到期时刻**数、而不是从 autoAcceptMs 往下数：切标签、刷新窗口之后
 * 这个组件会整个重挂，从头数就会重新从 120 起跳，卡片上那个数跟真实剩下的时间对不上；
 * 到点真正动手的是主进程，界面早一跳晚一跳都不影响那一手。没有到期时刻（= 一直等人点）
 * 就返回 null，界面上一个字都不写 —— 老样子。
 */
function useAutoAcceptLeft(ask: AskView | null): number | null {
  const deadline = Number(ask?.autoDeadline) || 0;
  const [left, setLeft] = useState(() => (deadline ? Math.max(0, deadline - Date.now()) : 0));
  useEffect(() => {
    if (!deadline) {
      setLeft(0);
      return;
    }
    const tick = () => setLeft(Math.max(0, deadline - Date.now()));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [deadline]);
  return deadline ? left : null;
}

/**
 * 历史会话小栏开着没有 —— **按面板记**。跟便签不一样：便签是数据，这是
 * 这个人的习惯（他习惯左边摆着还是收着），所以放 localStorage 而不是面板上。
 *
 * key 里带 `rail`：这跟早期那两版（零宽刻度带、抽屉）**不是同一个东西**，
 * 那时候收起来的记忆不该继承下来 —— 换了形态就该从头来。
 * 默认**开着**：历史就该待在会话区左边；只有明明白白收起过（'0'）才收起来。
 */
const HIST_LS = 'histconv.rail.';
const readHistOpen = (id: string): boolean => {
  try {
    return localStorage.getItem(HIST_LS + id) !== '0';
  } catch {
    return true;
  }
};
const writeHistOpen = (id: string, on: boolean) => {
  try {
    localStorage.setItem(HIST_LS + id, on ? '1' : '0');
  } catch {
    /* 存不上就只管这一回 */
  }
};

export function ChatDock({ panel, hostKey = 'main', full = false }: { panel: Panel; hostKey?: string; full?: boolean }) {
  /**
   * Ebot 使用独立的简洁会话，只保留消息、输入框和必要的操作按钮。
   */
  const ws = useWorkspace();
  const workspace = ws?.workspace;
  const minimal = panel.kind === 'ebot';
  const [, setAppearanceTick] = useState(0);
  useEffect(() => onAppearance(() => setAppearanceTick(t => t + 1)), []);
  const stepMode = getToolStepMode();
  const [stream, setStream] = useState('');
  const [liveResponses, setLiveResponses] = useState(NO_LIVE_RESPONSES);
  /** 这一轮模型想的过程（思维链）：不进正文、不进历史，只给用户看它没在发呆 */
  const [think, setThink] = useState('');
  /** 它此刻是不是**还在**想 —— 只有这时候才把思维链摆出来，正文一出来就撤 */
  const [thinking, setThinking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resendError, setResendError] = useState('');
  const sendVersion = useRef(0);
  const resendVersion = useRef(0);
  useLayoutEffect(() => {
    setResendError('');
    return () => {
      sendVersion.current += 1;
      resendVersion.current += 1;
    };
  }, [panel.id, panel.createdAt, hostKey]);
  /**
   * **此刻在跑的那一轮**（助手消息 id，空串 = 没在跑）。
   *
   * 为什么单独留一份、不留"busy 就够了"：插话要插的是**具体的某一轮**，不是
   * "这块面板里正在跑的那个随便什么轮"。用户点下去的那一刻是 A，等主进程处理到时
   * 可能已经是 B 了（A 收尾、队列接力开跑 B）—— 只拿 busy 判，那句"有在跑"照样为真，
   * 话就落进 B 了。这份 ref 是"我点的时候等的是谁"，请求带着它一起走。
   *
   * 用 ref 不用 state：send 那些回调是闭包里读它的，绝不能读到一帧之前的值。
   */
  const runningRun = useRef<string>('');
  /**
   * 待用户点头的请求（null = 没有）—— 插件提的，界面只负责摆出来。
   * 为什么非要人来点：请求的一般形态是"那次调用会收掉这个进程"，而它提出请求的那一刻
   * 这一轮还没跑完，回复只在内存里 —— 自动执行等于把刚写的那段一起杀掉。
   */
  const [ask, setAsk] = useState<AskView | null>(null);
  /**
   * 工具跑动中那一块（进行中的容器 + 已经送进对话的图）。
   * **主进程是真源**：切标签时这个组件会卸载重挂，只活在 useState 里的话，
   * 换回来那段进度就全丢了 —— 所以挂载时要问一次，之后听广播。
   */
  const [live, setLive] = useState<{ tasks: LiveTask[]; images: string[]; videos: ChatVideo[] }>({ tasks: [], images: [], videos: [] });
  const [askErr, setAskErr] = useState('');
  /**
   * 读屏播报区里那一句（下面渲染树里那个 `role="status"` 的 .chat-live）。
   *
   * **只跟四种状态跃迁走**：开始 / 完成 / 失败 / 取消。流式正文、思维链、工具进度
   * 一个字都不许进这里 —— 它们每几十毫秒变一次，进去等于让读屏一路被打断。
   *
   * 同一个字符串重复设置不产生新状态（React 对比一下就跳过，不重渲染也就不播报），
   * 所以「主进程广播」和「发送回执」两处都报同一个结局，也不会响两遍。
   */
  const [liveNote, setLiveNote] = useState('');
  const say = React.useCallback((next: string) => {
    setLiveNote((prev) => (prev === next ? prev : next));
  }, []);

  /** 有一批题要答时：问题卡片接管输入框那一格，Composer 让位 */
  const hasQuestions = Boolean(ask && ask.questions && ask.questions.length > 0);
  /**
   * 「到点自动接受」还剩几秒（null = 这条请求没有时限，一直等人点）。
   * 换档申请卡片是唯一会走这里的 —— 120 秒不点就算接受（见主进程 MODE_ASK_AUTO_MS）。
   */
  const autoLeft = useAutoAcceptLeft(ask);
  /**
   * 全局挂着"等全部会话结束就重启" —— 这件事不在本面板上判（它盯的是整个软件），
   * 主进程说了算。它一旦为真，这个输入框整个换一套手势（见 Composer）。
   */
  const [restartArmed, setRestartArmed] = useState(false);
  /**
   * 贴底部时历史会话开着没有 —— **按面板记**（localStorage），重启不丢。默认开着：
   * 贴底部那会儿消息列居中、左右各一大片留白，它住在留白里，一点代价都没有。
   */
  const [hist, setHist] = useState(() => readHistOpen(panel.id));
  useEffect(() => setHist(readHistOpen(panel.id)), [panel.id]);
  /**
   * 停到侧面时的历史会话 —— **默认收起，不常驻**。
   *
   * 侧面是把一条窄栏（默认 360）一切两半：历史栏一展开，正文就只剩一半 ——
   * 贴底部那套「默认开着」的理由在这儿不成立。所以这个停法下一律从收起开始，
   * 要看得自己点头栏那颗 ☰。这个开合**只活在当前停法里**，不动上面那份按面板
   * 记着的偏好：换回底部，该怎么显示还怎么显示。
   */
  const [histSide, setHistSide] = useState(false);
  /** 换面板、换停法 —— 侧栏里一律回到「收起」 */
  useEffect(() => { setHistSide(false); }, [panel.id, panel.chatSide]);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [foundId, setFoundId] = useState('');
  const pendingFind = useRef('');
  const findQuery = useRef('');
  const releaseFindMark = useRef<(() => void) | undefined>(undefined);
  const findOrigin = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    pendingFind.current = '';
    findQuery.current = '';
    findOrigin.current = null;
    setFindOpen(false);
    setFoundId('');
    return () => {
      releaseFindMark.current?.();
      releaseFindMark.current = undefined;
    };
  }, [workspace, panel.id, panel.createdAt, hostKey]);
  /** 会话区那一块 —— 会话列的上下限按它的实际宽度算 */
  const body = useRef<HTMLDivElement>(null);
  // silent 的那些是插件注入的机器触发语：进历史（模型读得到），但**不画出来** ——
  // 用户没说过那句话，不能在他的对话里冒充「我」（见 ChatMessage.silent）
  const messages = React.useMemo(
    () => buildChatTimeline(Array.isArray(panel.chat) ? panel.chat : [], liveResponses)
      .filter((m) => m.role !== 'system' && !m.silent),
    [panel.chat, liveResponses],
  );

  // 工作区首帧可能只有摘要，已有对话时先展开，正文到达后填入。
  const [openState, setOpen] = useState(messages.length > 0 || (panel.summary?.count ?? 0) > 0);
  const open = full || openState;

  /**
   * 这一块的正文**该不该去补**。
   *
   * 两种情况都要补：
   *   · 广播回来的是摘要版（这里根本没有 chat）
   *   · 有 chat，但**比主进程那边的条数少** —— 说明中间有消息没同步上
   *     （比如广播先到、增量在后，或者反向），得整份重拉一次对齐
   */
  const needBody = needsPanelBody(panel);
  /**
   * 只在**这一块真的在屏幕上**时才补正文。
   *
   * 不加这道门的话：AI 员工那一堆是后台面板，每回一条消息摘要就变一次，
   * 后台上跑一轮就往主进程要一次几 MB 的正文，白白抢 IPC —— 刚省下来的又还回去了。
   * 看不见的面板不需要正文；被切到前台那一刻由下面那个 observer 补，一样来得及。
   */
  useEffect(() => {
    if (!needBody) return;
    // 「在不在屏幕上」要认**常驻**的 .dock-body，不能认会话列（log）。
    // 会话区没展开时 log 根本不在文档里 —— 刷新渲染层之后恰好就是这个状态：
    // 这道门一挡，panel:body 就没人去要，对话一直空着回不来。
    const el = body.current;
    // offsetParent 是 null = 祖先里有 display:none（后台标签组就是这么藏的）
    if (!el || el.offsetParent === null) return;
    void hydratePanel(panel.id);
  }, [panel.id, needBody, panel.summary?.count, panel.chatEditRevision]);
  /**
   * 对话**被整体换掉**（/clear 清空、/compress 压缩）时重新拉一次。
   *
   * 判据是摘要条数**变小 / 归零**：那种情况下主进程那边的 chat 已经换了一批内容，
   * 本地补好的那份是旧的，必须丢掉重拉。往上长（正常对话）不管 —— 那条路由
   * chat:message 增量接就行，不必每次都要一遍全文。
   */
  const lastCount = useRef(panel.summary?.count ?? panel.chat?.length ?? 0);
  useEffect(() => {
    const now = panel.summary?.count ?? panel.chat?.length ?? 0;
    if (now < lastCount.current) {
      void hydratePanel(panel.id);
    }
    lastCount.current = now;
  }, [panel.id, panel.summary?.count, panel.chat?.length]);
  /** 被切到前台的那一刻补正文 —— 兜住上面「当时还看不见」那种情况。 */
  useEffect(() => {
    if (!needBody) return;
    const el = body.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void hydratePanel(panel.id);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [panel.id, needBody, panel.chatEditRevision]);
  // 每批任务变化只读一次清单，会话流和头栏用同一份任务状态。
  const [taskSnapshot, setTaskSnapshot] = useState<{ panelId: string; workspace?: string; records: TaskRecord[] }>();
  const taskRecords = taskSnapshot?.panelId === panel.id && taskSnapshot.workspace === workspace
    ? taskSnapshot.records
    : undefined;
  useEffect(() => {
    if (!api.tasks) return;
    let latest = 0;
    const load = async () => {
      const request = ++latest;
      try {
        const records = await api.tasks.list(panel.id);
        if (request === latest) setTaskSnapshot({ panelId: panel.id, workspace, records });
      } catch { /* 读取失败时继续显示同面板上一次成功读取的任务 */ }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = api.tasks.onChanged(() => {
      clearTimeout(timer);
      timer = setTimeout(load, 100);
    });
    void load();
    return () => {
      latest += 1;
      clearTimeout(timer);
      off();
    };
  }, [panel.id, workspace]);

  const subRows = React.useMemo(() => subRowsOf(taskRecords ?? [], panel.id), [taskRecords, panel.id]);

  /** 一轮一轮对上的那份：键是那一轮的助手消息 id（= parentRunId） */
  const subsByRun = React.useMemo(() => {
    const out = new Map<string, SubRow[]>();
    for (const r of subRows) {
      if (!r.run) continue;
      const bucket = out.get(r.run) ?? [];
      bucket.push(r);
      out.set(r.run, bucket);
    }
    return out;
  }, [subRows]);

  /**
   * **此刻还没回来的那几件**（已经派出去、还在别人的面板里跑）。
   *
   * 为什么它得单独算一遍、而不是读 `panel.awaitingTasks`：那个数说的是**所有**
   * 派生任务（含 @ 转交出去给员工的那些），而这里要的是"播报这一句话时"的处境；
   * 两者数据同源（都是 api.tasks.list），但这边多一个"已经死掉的不算"的过滤 ——
   * 失败 / 撤单的活当然不会再回来，把它算进"还差几件"里，那句播报就会永远挂着。
   *
   * 用 `isLive`（queued / running / cancelling）当判据，跟会话流里那排小方块的
   * 状态词同一个口径（见 chat/subagents.ts）。
   */
  const pendingSubs = React.useMemo(
    () => subRows.filter((r) => isLive(r.status)),
    [subRows],
  );
  /**
   * 播报那一句要用的数 —— **放 ref**，因为它在 `chat:message` 的回调里读。
   * 那个 effect 的依赖里不能带 subRows（每次任务账变动都会把监听拆了重建），
   * 所以回调只能从一个稳定的容器里取最新的值。
   */
  const pendingRef = React.useRef(0);
  pendingRef.current = pendingSubs.length;
  /** 上一次的件数 —— 用来认"从有变成没有"那一瞬（补一句"都齐了"） */
  const prevPendingRef = React.useRef(0);
  /**
   * 子任务状态显示在所属轮次下方。旧记录缺少 `parentRunId` 或所属轮次已压缩时，
   * 仍可在头栏的任务菜单中查看。
   */
  type TimelineItem =
    | { type: 'msg'; msg: (typeof messages)[number] }
    | { type: 'tool-group'; id: string; tools: typeof messages }
    | { type: 'subagents'; id: string; rows: SubRow[] }
    | { type: 'compact'; id: string; at: number; count?: number };

  /**
   * 压缩留下的**分界标记**（见 Panel.compact.marks）。
   *
   * 它长在对话流里，不在别处：这一段往上已经被摘要顶替了，往后翻的人
   * 得看见一条像样的分界，而不是莫名其妙地少了一截历史。
   * afterId 指向"压缩点前面那一条消息"，所以它插在那条**之后**；
   * 手动 /compress 会把对话区清空，那种标记没有 afterId，落在最上面。
   */
  const marks = React.useMemo(() => panel.compact?.marks ?? [], [panel.compact]);
  const timeline = React.useMemo(() => {
    const after = new Map<string, { id: string; at: number; count?: number }[]>();
    const head: { id: string; at: number; count?: number }[] = [];
    for (const mk of marks) {
      if (mk.afterId) {
        const arr = after.get(mk.afterId) ?? [];
        arr.push(mk);
        after.set(mk.afterId, arr);
      } else head.push(mk);
    }
    const res: TimelineItem[] = [];
    for (const mk of head) res.push({ type: 'compact', id: mk.id, at: mk.at, count: mk.count });
    /**
     * 把"这一轮派出去的子代理"挂回它被派出的那一轮下面。
     *
     * 任务记录的 `parentRunId` 就是发起它那一轮的助手消息 id —— 那一轮里模型调了
     * dispatch / subagent_run，右下角就该出现"已向 X 发送消息"。以前这一组固定在
     * 会话末尾，翻回去看当时那一轮是看不见自己派了谁的。
     */
    const pushSubs = (msgId: string) => {
      const rows = subsByRun.get(msgId);
      if (rows && rows.length) res.push({ type: 'subagents', id: 'sub-' + msgId, rows });
    };
    if (stepMode !== 'compact') {
      for (const m of messages) {
        res.push({ type: 'msg', msg: m });
        pushSubs(m.id);
        for (const mk of after.get(m.id) ?? []) res.push({ type: 'compact', id: mk.id, at: mk.at, count: mk.count });
      }
      return res;
    }
    let curTools: typeof messages = [];
    for (const m of messages) {
      if (m.role === 'tool') {
        curTools.push(m);
      } else {
        if (curTools.length > 0) {
          res.push({ type: 'tool-group', id: 'tg-' + curTools[0].id, tools: curTools });
          curTools = [];
        }
        res.push({ type: 'msg', msg: m });
        pushSubs(m.id);
        for (const mk of after.get(m.id) ?? []) res.push({ type: 'compact', id: mk.id, at: mk.at, count: mk.count });
      }
    }
    if (curTools.length > 0) {
      res.push({ type: 'tool-group', id: 'tg-' + curTools[0].id, tools: curTools });
    }
    return res;
  }, [messages, stepMode, marks, subsByRun]);

  /**
   * 按消息 ID 锚定的可变高度虚拟列表 —— 这一列只挂视口里那几条。
   *
   * 老做法（`timeline.slice(start)`）只限制"从第几条开始"，往后一路挂到末尾：往上翻过
   * 一次历史就多留一段，流式又在末尾往下长 —— 挂载条数只增不减，长会话里 DOM 能到好几百条，
   * 改一次宽度就得把它们全部重排一遍（拖起来一帧一卡）。它只压住了"起点"，没压住"总量"。
   *
   * 现在每个条目有一把稳定的钥匙（消息就是 `m:<消息 id>`，其余是 `i:<条目 id>`），量过的
   * 高度记在 hCache，没量过的先按 ITEM_EST 占位；视口上方 / 下方没挂载的那两截用占位块
   * （`.dock-spacer`）顶出**同样的高度**。所以滚动条长度仍等于整段对话、滚到哪儿都能看见
   * 那一段，而 DOM 里永远只有视口 ± OVERSCAN 条 —— 条数只跟视口高度有关，不跟历史总量有关。
   *
   * 三套保位逻辑的分工（改造后仍然都在，谁也别抢谁的活）：
   *   · follow  —— 贴底时窗口靠底（从末尾往前数），每次滚到底；用户回到接近底部才恢复
   *   · keepAt  —— 「显示更早」用**离底距离**表达"往上挪一屏"：上面高度怎么变都不跳
   *   · anchor  —— 读历史时钉住视口顶部那一条（+ 它离视口顶的偏移）；上方条目从估算变实测
   *                之后按它校正 scrollTop，视口不动
   *
   * 数据一条没少：全量仍在 timeline / panel.chat 里，这里只决定"谁进文档"。
   */
  /** 每个条目的稳定钥匙 —— 消息用消息 ID，便于换页以后找回它。 */
  const keyOf = (item: TimelineItem) => (item.type === 'msg' ? 'm:' + item.msg.id : 'i:' + item.id);
  /** 钥匙 → 下标（按锚点找回来、按消息 id 定位都用它） */
  const keyIdx = React.useMemo(() => {
    const m = new Map<string, number>();
    timeline.forEach((it, i) => m.set(keyOf(it), i));
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline]);

  const readingScope = workspace ? JSON.stringify([workspace, panel.id, panel.createdAt, hostKey]) : '';
  const [initialReading] = useState(() => panel.privacy ? null : readChatPosition(readingScope));
  const pendingReading = useRef<{ scope: string; position: ChatReadingPosition; sameDock?: true } | null>(
    initialReading ? { scope: readingScope, position: initialReading } : null,
  );
  const savedReading = pendingReading.current?.scope === readingScope
    && (!panel.privacy || pendingReading.current.sameDock)
    ? pendingReading.current.position
    : null;
  const savedIndex = savedReading ? keyIdx.get(savedReading.key) : undefined;
  const [from, setFrom] = useState<number | null>(() => initialReading?.from ?? null);
  const tail = Math.max(0, timeline.length - PAGE);
  const start = Math.min(from ?? tail, tail, savedIndex ?? tail);
  const readingPanel = useRef(panel.id);

  /** 量过的真实高度（rect.height / zoom = 布局单位，与 scrollTop / scrollHeight 同一套） */
  const hCache = useRef(new Map<string, number>());
  /** 高度缓存改过的次数 —— 只有真变了才重排，不然每次量完又触发一次量 */
  const [hVer, setHVer] = useState(0);
  /** 视口多高 —— 只这个走 state（面板拉高拉矮要重算挂载范围） */
  const [viewH, setViewH] = useState(0);
  /**
   * 滚动位置走 **ref**，不走 state。
   *
   * 这一条是"上滑滑不动"的病根：以前每次 scroll 都 setState，于是
   * 滚动 → 重渲染 → layout effect 校正 scrollTop → 又派发 scroll → 再 setState……
   * 用户的手和校正互相抢，滚一格被弹回去，急了就一直转；转久了 React 报
   * "Maximum update depth exceeded"（面板直接崩）。
   * 现在 onScroll 只写 ref + 用 rAF 打一个 tick，重渲染一帧一次，位置以用户为准。
   */
  const scrollRef = useRef(0);
  /** 窗口重算的节流戳（rAF 合并：一帧最多重算一次） */
  const [, setTick] = useState(0);
  const tickRef = useRef(0);
  /**
   * 这一次渲染是**用户滚动**引起的（不是新内容 / 不是量高度）。
   *
   * 有了它，layout effect 才知道"别去动 scrollTop"：贴底视图下每帧都重钉一次底，
   * 用户往上滚一小格就被拽回底部 —— 触控板那种一次十几像素的滚动几乎永远滚不上去，
   * 看上去就是"滑不动"。内容真长高了要钉（那是 stick 的事），用户在滚就别插手。
   */
  const scrollDriven = useRef(false);

  /**
   * 阅读锚点：读历史时钉住"视口顶部那一条 + 它在视口里的偏移"。
   *
   * 记的是 **key 与偏移，不是下标** —— 新消息从末尾进来、上方条目从估算变实测，
   * 下标都会变，但那条消息本身没动；按 key 找回来，位置一分不差。
   * 这就是"按消息 ID 锚定"的用处：锚不是一个数字，是那一条。
   *
   * geo 是"高度表动过没有"的戳：没动过就不去校正 scrollTop，
   * 否则每一帧滚动都要跟用户的滚动抢一次。
   */
  const anchor = useRef<{ key: string; delta: number; geo: number } | null>(null);
  const geo = useRef(0);
  /** 「往上放一段」时记一下"视口离底部多远"，补回去就看不见跳动 */
  const keepAt = useRef(0);
  /** 换一块面板 = 换一段对话：高度缓存、锚点、保位一起清，别把上一段的高度套到这一段 */
  useLayoutEffect(() => {
    if (readingPanel.current === panel.id) return;
    readingPanel.current = panel.id;
    pendingReading.current = null;
    follow.current = true;
    setAway(false);
    setFrom(null);
    hCache.current = new Map();
    anchor.current = null;
    keepAt.current = 0;
    geo.current = 0;
    setHVer(0);
    setViewH(0);
    scrollRef.current = 0;
  }, [panel.id]);

  /** 高度表：量过的用实测，没量过的先给 ITEM_EST 占位 */
  const heights = React.useMemo(() => {
    return timeline.map((it) => hCache.current.get(keyOf(it)) ?? ITEM_EST);
    // keyOf 是纯函数；hVer 是高度缓存的版本戳，它变了就得重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline, hVer]);
  /** absOffsets[i] = 第 i 条在**整段对话**里的顶端（含它前面那些条的缝） */
  const absOffsets = React.useMemo(() => {
    const out: number[] = new Array(timeline.length + 1);
    let acc = 0;
    for (let i = 0; i < heights.length; i++) {
      out[i] = acc;
      acc += heights[i] + ITEM_GAP;
    }
    out[timeline.length] = acc;
    return out;
  }, [heights, timeline.length]);
  /**
   * 滚动区的坐标原点 = **已加载范围的起点**（start）。
   *
   * 窗口范围（谁可见）与占位块（上下两截多高）必须用**同一套口径**算。一边按全量、
   * 一边按已加载算，两次渲染之间 scrollHeight 会跳、滚动位置被夹回来又触发重算 ——
   * React 直接报 "Maximum update depth exceeded"（这个坑踩过一次）。
   */
  const offsets = React.useMemo(
    () => absOffsets.map((v) => v - absOffsets[start]),
    [absOffsets, start],
  );
  /** 已加载这一段的估算总高（占位块 + 挂载条目 + 缝，加起来必须等于它） */
  const loadedHeight = offsets[timeline.length] ?? 0;

  const n = timeline.length;
  /**
   * 第一帧还没量出视口高度（viewH = 0）—— 先照老规矩给最近一页，
   * 挂上之后 layout effect 立刻站到底、把真实的视口量出来。不这么做第一帧会闪一下对话开头。
   */
  const bootstrap = viewH === 0;
  /** 第一个底端还在视口里的条目（二分：offsets 单调递增，上千条也就十几次比较） */
  const firstVisible = ((): number => {
    if (n === 0) return 0;
    let lo = 0;
    let hi = n - 1;
    let hit = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] + heights[mid] > scrollRef.current) {
        hit = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return hit;
  })();
  /** 最后一个顶端还在视口里的条目 */
  const lastVisible = ((): number => {
    if (n === 0) return 0;
    const bottom = scrollRef.current + Math.max(viewH, 1);
    let lo = 0;
    let hi = n - 1;
    let hit = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] < bottom) {
        hit = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return hit;
  })();

  /**
   * 临时保留项：正在划选的那几条、以及拿着焦点的那一条。
   *
   * 虚拟列表把看过的项卸下来 —— 但它不能卸掉用户**此刻正在动**的东西：
   * 划到一半的选区会断，Tab 焦点会掉。这里只多留这几条（一两条的量），
   * 不改变"挂载条数只跟视口有关"这个结论。
   * 范围上限 MAX_KEEP：真碰上跨了几十条的大选区，也不许把窗口撑成一大片。
   */
  const MAX_KEEP = 40;
  const keepIndices = ((): number[] => {
    const el = log.current;
    if (!el) return [];
    const out: number[] = [];
    const add = (el2: Element | null) => {
      const id = el2?.closest?.('[data-msg-id]')?.getAttribute('data-msg-id');
      if (id) {
        const i = keyIdx.get('m:' + id);
        if (i != null && i >= start && !out.includes(i)) out.push(i);
      }
    };
    const act = document.activeElement as Element | null;
    if (act && el.contains(act)) add(act);
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const r = sel.getRangeAt(0);
      if (el.contains(r.commonAncestorContainer)) {
        add(r.startContainer.nodeType === Node.TEXT_NODE ? (r.startContainer.parentElement as Element) : (r.startContainer as Element));
        add(r.endContainer.nodeType === Node.TEXT_NODE ? (r.endContainer.parentElement as Element) : (r.endContainer as Element));
      }
    }
    return out;
  })();

  const winStart0 = savedIndex != null ? Math.max(start, savedIndex - OVERSCAN)
    : bootstrap ? Math.max(start, n - PAGE) : Math.max(start, firstVisible - OVERSCAN);
  const winEnd0 = savedIndex != null ? Math.min(n - 1, savedIndex + OVERSCAN)
    : bootstrap ? Math.max(start, n - 1) : Math.min(n - 1, lastVisible + OVERSCAN);
  /** 保留项只在"离窗口不远"时才把窗口往那边拉 —— 一条真正的远距离保留项（跨几十条的选区）按不做数 */
  const keepNear = keepIndices.filter((i) => i >= winStart0 - MAX_KEEP && i <= winEnd0 + MAX_KEEP);
  const winStart = keepNear.length ? Math.min(winStart0, ...keepNear) : winStart0;
  const winEnd = keepNear.length ? Math.max(winEnd0, ...keepNear) : winEnd0;
  const visibleTimeline = n === 0 || winEnd < winStart ? [] : timeline.slice(winStart, winEnd + 1);
  /**
   * 上下两截没挂载的高度用**占位块**顶住 —— 滚动条长度仍等于"已加载的这一段"，
   * 滚到哪儿都看得见那一页，而 DOM 里只有视口 ± OVERSCAN 条。
   * 减掉的那个 ITEM_GAP 是占位块与相邻条目之间那道缝（.dock-log 的 flex gap 会自己加回来）。
   */
  const padTop = winStart > start ? Math.max(0, offsets[winStart] - ITEM_GAP) : 0;
  const padBottom = winEnd < n - 1 ? Math.max(0, loadedHeight - offsets[winEnd + 1] - ITEM_GAP) : 0;
  /** 这一帧挂了哪些条目 —— 量高度、按锚点找回来都靠它（和 DOM 子节点一一对应） */
  const winRef = useRef<{ items: TimelineItem[] }>({ items: [] });
  winRef.current = { items: visibleTimeline as TimelineItem[] };

  /** 滚动区里**挂载着的那几条**（跳过占位块 / 按钮 / 空白提示 / 正在发生的那一块） */
  const mountedItems = () => {
    const el = log.current;
    if (!el) return [] as HTMLElement[];
    return Array.from(el.children).filter((c) => {
      const cls = (c as HTMLElement).className || '';
      return !(cls === 'dock-spacer' || cls === 'dock-more' || cls === 'dock-blank' || cls === 'run-block');
    }) as HTMLElement[];
  };
  /** 记视口顶部的条目及其偏移，rect 要换算到 scrollTop 使用的布局单位。 */
  const captureAnchor = () => {
    const el = log.current;
    if (!el || follow.current) return;
    const k = zoomScale(el) || 1;
    const kids = mountedItems();
    const items = winRef.current.items;
    const viewportTop = el.getBoundingClientRect().top;
    for (let i = 0; i < kids.length; i++) {
      const it = items[i];
      if (!it) continue;
      const rect = kids[i].getBoundingClientRect();
      const delta = (rect.top - viewportTop) / k;
      if (delta + Math.round(rect.height / k) > 1) {
        anchor.current = { key: keyOf(it), delta, geo: geo.current };
        return;
      }
    }
    anchor.current = null;
  };

  /**
   * 每次挂载完做三件事：把挂上的条目**量一遍**（喂回高度缓存）、按 follow / keepAt / 锚点
   * 校正一次 scrollTop、把视口状态同步给下一次渲染。
   *
   * 校正这一步是可变高度虚拟列表的命门：估算在量到真值之前是错的，上面错多少、视口就漂多少。
   * 钉住"顶部那条 + 偏移"，上面的误差被吸收掉，用户正在读的那一行一动不动。
   */
  useLayoutEffect(() => {
    const el = log.current;
    if (!el) return;
    const k = zoomScale(el) || 1;
    const kids = mountedItems();
    const items = winRef.current.items;
    let changed = false;
    for (let i = 0; i < kids.length; i++) {
      const it = items[i];
      if (!it) continue;
      const h = Math.round(kids[i].getBoundingClientRect().height / k);
      if (!h) continue;
      if (hCache.current.get(keyOf(it)) !== h) {
        hCache.current.set(keyOf(it), h);
        changed = true;
      }
    }
    if (changed) geo.current += 1;
    /**
     * 这次的渲染是**用户自己滚**引起的吗（onScroll 打的那个 tick）。
     *
     * 用户滚动触发的帧不写 scrollTop，避免与滚动输入竞争并导致更新循环。
     * 内容增长时保持贴底由下方的 stick 判定负责。
     */
    const userScroll = scrollDriven.current;
    scrollDriven.current = false;
    const targetId = pendingFind.current;
    if (savedReading && !targetId) {
      const item = savedIndex == null ? undefined : kids[savedIndex - winStart];
      if (item) {
        const delta = (item.getBoundingClientRect().top - el.getBoundingClientRect().top) / k;
        el.scrollTop += delta - savedReading.delta;
        lastTop.current = el.scrollTop;
        anchor.current = { key: savedReading.key, delta: savedReading.delta, geo: geo.current };
        pendingReading.current = null;
        if (savedIndex != null && from != null && savedIndex < from) setFrom(start);
      } else if (!needBody) {
        // 历史已经清空或被裁掉，旧条目不再可恢复。
        pinBottom();
      }
    } else if (targetId) {
      const idx = keyIdx.get('m:' + targetId);
      const node = kids.find(kid => kid.dataset.msgId === targetId);
      if (node) {
        releaseFindMark.current?.();
        releaseFindMark.current = revealFindResult(el, node, findQuery.current, k);
        const delta = (node.getBoundingClientRect().top - el.getBoundingClientRect().top) / k;
        anchor.current = { key: 'm:' + targetId, delta, geo: geo.current };
        node.focus({ preventScroll: true });
        pendingFind.current = '';
        lastTop.current = el.scrollTop;
        const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
        follow.current = atBottom;
        setAway(!atBottom);
        if (atBottom) clearNewBelow();
      } else if (idx != null) {
        el.scrollTop = Math.max(0, offsets[idx] - 12);
      } else {
        pendingFind.current = '';
      }
    } else if (!userScroll) {
      if (follow.current) {
        // 贴底视图：新内容、迟到的图、展开的工具组都在下面长高 —— 一路跟着走
        stick();
      } else if (keepAt.current) {
        // 「往上放一段」：按**离底距离**补回去（上面长高多少都不跳）
        el.scrollTop = el.scrollHeight - keepAt.current;
        lastTop.current = el.scrollTop;
        keepAt.current = 0;
        captureAnchor();
      } else if (anchor.current && anchor.current.geo !== geo.current) {
        /**
         * 读历史时的锚点校正。只在**高度表真的变过**之后校正一次（geo 是它的戳）：
         * 不变的话每一帧滚动都要抢用户的 scrollTop。
         * 锚的那条要是已经滚出挂载窗口（idx 落在窗口外），就按**估算位置**落到它跟前 ——
         * 这就是"先挂载目标再定位"：下一帧它进了窗口，再由它自己的实测高度收敛回来。
         */
        const a = anchor.current;
        const idx = keyIdx.get(a.key);
        if (idx != null && idx >= winStart && idx <= winEnd) {
          const kid = kids[idx - winStart];
          if (kid) {
            const delta = (kid.getBoundingClientRect().top - el.getBoundingClientRect().top) / k;
            el.scrollTop += delta - a.delta;
            lastTop.current = el.scrollTop;
            a.geo = geo.current;
          }
        } else if (idx != null) {
          el.scrollTop = offsets[idx] - a.delta;
          lastTop.current = el.scrollTop;
          a.geo = geo.current;
        }
      }
    }
    const top = el.scrollTop;
    const height = el.clientHeight;
    /**
     * 校正之后把位置回写给 ref —— **并且不 setState 位置**。
     *
     * 这里以前 setPort({top, height})，而 setPort 会触发重渲染、重渲染又跑一次
     * 这个 layout effect：滚动位置一变就自激，用户往上滑被一格一格弹回去，
     * 弹急了就是 "Maximum update depth exceeded"（面板崩）。
     * 位置不需要进 React 状态：下一次渲染读 scrollRef.current 就够；
     * 只有**视口高度**变了才需要重算挂载范围（那才是真状态）。
     */
    scrollRef.current = top;
    if (height && height !== viewH) setViewH(height);
    if (changed) setHVer((v) => v + 1);

    /**
     * 挂上的条目**自己长高**也得认 —— 图片按实际尺寸落地（迟到的那张）、
     * 代码块排版、工具组展开，都是"这一刻才变高"。
     * 只盯已挂载的这几个孩子（几十个），回调里跟缓存比一比：真变了才重排，
     * 没变就一声不响 —— 否则每次量完又触发一次量，自己把自己转晕。
     */
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        let diff = false;
        const kids2 = mountedItems();
        const items2 = winRef.current.items;
        for (let i = 0; i < kids2.length; i++) {
          const it = items2[i];
          if (!it) continue;
          const h = Math.round(kids2[i].getBoundingClientRect().height / (zoomScale(el) || 1));
          if (h && hCache.current.get(keyOf(it)) !== h) {
            diff = true;
            break;
          }
        }
        if (diff) setHVer((v) => v + 1);
      });
      for (const kid of kids) ro.observe(kid);
      return () => ro.disconnect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, timeline, winStart, winEnd, hVer, viewH, foundId, findOpen, needBody]);

  /** 视口尺寸变了（面板/窗口/缩放、会话区开合）—— 只量高度，不重排内容 */
  useEffect(() => {
    const el = log.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const height = el.clientHeight;
      if (height && height !== viewH) setViewH(height);
    });
    ro.observe(el);
    return () => ro.disconnect();
    // 只认高度；位置走 scrollRef，不进 state（否则滚动会跟它自激）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, viewH]);

  /**
   * 没钉住的时候，已加载范围是"末尾往前数 PAGE 条"—— 来一条新消息，整段就往后滑一格，
   * 最上面那一条被挤出已加载范围。用户刚好在往回读，就会看见自己读的那行突然没了。
   * 所以：**用户不在底部**（follow 是假的）而来了新消息，就把已加载范围钉在当前位置。
   *
   * startRef 存的是**上一次渲染**的起点 —— 钉住要钉在那个旧值上，
   * 用新值等于什么都没钉（新的起点已经把最上面那条挤掉了）。
   */
  const startRef = useRef(start);
  const prevLen = useRef(timeline.length);
  useLayoutEffect(() => {
    if (!readingScope) return;
    if (panel.privacy) {
      rememberChatPosition(readingScope, null);
      return;
    }
    return () => {
      const position = anchor.current;
      if (follow.current || (!position && !pendingReading.current)) {
        rememberChatPosition(readingScope, null);
      } else if (position) {
        rememberChatPosition(readingScope, { key: position.key, delta: position.delta, from: startRef.current });
      }
    };
  }, [readingScope, panel.privacy]);
  useEffect(() => {
    if (timeline.length > prevLen.current && !follow.current) {
      const previousStart = startRef.current;
      setFrom(current => current ?? previousStart);
    }
    prevLen.current = timeline.length;
    startRef.current = start;
  }, [timeline.length, start]);
  /**
   * 「显示更早」= 把已加载范围往前扩一页。
   * 视口要留在原地：记下**离底距离**（keepAt），主 layout effect 会按它补回去 ——
   * 上面长出来多少条、每条的实测高度是多少，都不影响"我正在看的那一行不动"。
   */
  const showMore = () => {
    const el = log.current;
    keepAt.current = el ? el.scrollHeight - el.scrollTop : 0;
    follow.current = false; // 人家是在往回读，放完别又把他拽到底
    anchor.current = null;
    setFrom(Math.max(0, start - PAGE));
  };
  function openFind() {
    const field = sess.root.current?.querySelector<HTMLInputElement>('.chat-find input');
    if (field) {
      field.focus({ preventScroll: true });
      field.select();
      return;
    }
    findOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const editor = input.current;
    const selection = window.getSelection();
    let selected = '';
    if (editor && document.activeElement === editor) {
      selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    } else if (selection?.rangeCount && log.current?.contains(selection.getRangeAt(0).commonAncestorContainer)) {
      selected = selection.toString();
    }
    selected = selected.trim();
    if (selected && selected.length <= 256 && !selected.includes('\n')) findQuery.current = selected;
    setSelectionPos(null);
    setOpen(true);
    setFindOpen(true);
  }
  function closeFind() {
    setFindOpen(false);
    if (findOrigin.current?.isConnected) findOrigin.current.focus({ preventScroll: true });
    findOrigin.current = null;
  }
  function pickFindResult(id: string) {
    const idx = keyIdx.get('m:' + id);
    if (idx == null) return;
    // 把目标附近那一屏带进虚拟窗口，再按真实消息高度对齐原文。
    const nextStart = Math.min(start, Math.max(0, idx - OVERSCAN));
    follow.current = false;
    scrollDriven.current = false;
    keepAt.current = 0;
    anchor.current = null;
    pendingFind.current = id;
    pendingReading.current = null;
    scrollRef.current = Math.max(0, absOffsets[idx] - absOffsets[nextStart] - 12);
    setFrom(nextStart);
    setFoundId(id);
    setFindOpen(false);
    findOrigin.current = null;
  }
  /**
   * 这一轮**已经在跑、但一个字还没吐出来** —— 就是开头那几秒。
   *
   * 它决定那块"正在发生的事"要不要**提前摆出来**：以前它要等第一个 token 才出现，
   * 于是块的高度是在滚动完之后才长出来的，新内容停在视野下面，用户得自己往下拉。
   * 现在开跑就摆（摆个转着的小点 + "正在想"），高度先占住，内容一来就在眼前。
   */
  const idle = !stream && !think && live.tasks.length === 0 && live.images.length === 0;
  /** 便签：读插件写下的那份文件（.ensoul/state/notes/<面板 id>.json）—— 核心已经不认识了 */
  const notes = useNotes(!minimal && open ? panel.id : '');
  /**
   * 会话列的宽度 —— 左右各一条几乎看不见的边，拖它就是改列宽、双击复位。
   * **跟便签没有关系**：那是这一列的事，存 panel.chatW（见 useSessionWidth）。
   */
  const sess = useSessionWidth(panel);
  /** 会话区停哪一边 —— 没这个字段（老面板）就是一直的样子：贴底部 */
  const side = full ? null : panel.chatSide ?? null;
  /**
   * 历史栏此刻该不该露出来，以及头栏那颗 ☰ 管的是哪个开关：
   * 贴底部用按面板记住的那份（默认开），停侧面用 histSide（默认关）。
   */
  const histOn = side ? histSide : hist;
  const persistHist = (on: boolean) => {
    if (side) return setHistSide(on);
    setHist(on);
    writeHistOpen(panel.id, on);
  };
  /** 轮转：底部 → 右侧 → 左侧 → 底部 */
  const cycleSide = () => {
    const next = side === null ? 'right' : side === 'right' ? 'left' : undefined;
    void api.panel.patch(panel.id, next ? { chatSide: next } : { chatSide: undefined });
  };
  /** 鼠标停在哪一格刻度上 —— 那一条的内容要浮出来 */
  const [peek, setPeek] = useState<{ note: PanelNote; top: number; left: number } | null>(null);
  /**
   * 点住的那一格：鼠标移开也不消失，可以慢慢看、滚、选中文字。
   *
   * `fromKeyboard` = 这一张是键盘按 Enter 打开的 —— 那就要把焦点接进来（见下面的
   * useEffect）。鼠标点的那一下照旧不动焦点。
   */
  const [pinned, setPinned] = useState<
    { note: PanelNote; top: number; left: number; fromKeyboard?: boolean } | null
  >(null);
  /** 钉住的那张卡本体 —— 键盘打开时把焦点送进去，卡片自己按 Escape 从这里回来 */
  const pinCard = useRef<HTMLDivElement | null>(null);
  /** 刻度轨道本体 —— 卡片收起时把焦点送回原来的刻度位置 */
  const gaugeRef = useRef<NoteGaugeHandle | null>(null);

  /**
   * 逐字到达的增量先攒起来，按帧合并成一次 setState（一个 token 一次 setState 会把
   * 主线程压死）。缓冲和 rAF 句柄住在 ref 里，因为这一轮结束时得把它们**一起掐掉** ——
   * 见下面的 resetLive。
   */
  const liveBuf = useRef({ text: '', raf: 0, timer: null as ReturnType<typeof setTimeout> | null, tbuf: '', traf: 0 });
  const activeAssistant = useRef<string | null>(null);
  const completedAssistant = useRef<string | null>(null);
  const streamView = useRef(emptyChatStream());

  /**
   * 还跟不跟着底部走。用户自己往上翻了就是在读旧内容 —— 那时候再自动滚到底，
   * 等于把他正在看的东西抽走。所以他离底部远了就停下，回到（接近）底部再自动跟。
   */
  const follow = useRef(!initialReading);
  /** 上一次的 scrollTop —— 用它认出"用户往上滚了"（见下面 onScroll）。 */
  const lastTop = useRef(0);
  /** 离开尾部才显示回到底部的按钮。 */
  const [away, setAway] = useState(Boolean(initialReading));
  const [newBelow, setNewBelow] = useState(false);
  const newBelowRef = useRef(false);
  const markNewBelow = React.useCallback(() => {
    if (follow.current || newBelowRef.current) return;
    newBelowRef.current = true;
    setNewBelow(true);
  }, []);
  const clearNewBelow = React.useCallback(() => {
    if (!newBelowRef.current) return;
    newBelowRef.current = false;
    setNewBelow(false);
  }, []);
  useLayoutEffect(clearNewBelow, [panel.id, clearNewBelow]);
  const stick = React.useCallback(() => {
    const el = log.current;
    if (!el || !follow.current) return;
    const bottom = el.scrollHeight - el.clientHeight;
    if (bottom - el.scrollTop < 1) return;
    el.scrollTop = bottom;
    // 浏览器可能合并程序滚动和紧随的上滑，比较基准应是这次真正钉住的位置。
    lastTop.current = el.scrollTop;
  }, []);
  const pinBottom = React.useCallback(() => {
    pendingReading.current = null;
    follow.current = true;
    setAway(false);
    clearNewBelow();
    setFrom(null);
    stick();
    // 新消息挂载和排版还可能让底部延后移动，每次补滚前都要重新查看跟随状态。
    requestAnimationFrame(() => {
      stick();
      requestAnimationFrame(stick);
    });
  }, [stick, clearNewBelow]);
  const jumpToLatest = (event: React.MouseEvent<HTMLButtonElement>) => {
    pinBottom();
    if (event.detail === 0) log.current?.focus({ preventScroll: true });
  };

  /**
   * 新消息落定（自己那句、助手那条）也跟着回到底部 —— 前提是用户没在往回读。
   *
   * 发送那一刻已经 pinBottom 过一次，这里是第二道：从「按下发送」到「这条真进列表」
   * 隔着主进程一个来回，这期间用户完全可能又滚上去了；而 follow 记的是他一整路的意图
   * —— 他要是正在读旧内容，这里就不动他（那正是 follow 的用处）。
   */
  const lastLen = useRef(messages.length);
  useEffect(() => {
    if (messages.length > lastLen.current && follow.current) pinBottom();
    lastLen.current = messages.length;
  }, [messages.length, pinBottom]);

  /**
   * 这一轮结束：先把还在帧里排队的增量丢掉，再清屏。**顺序不能反**。
   *
   * 如果先清屏，等待下一帧的增量可能重新上屏，形成不属于任何回复的残留文字。
   */
  const resetDraft = React.useCallback(() => {
    const s = liveBuf.current;
    if (s.raf) cancelAnimationFrame(s.raf);
    if (s.timer) clearTimeout(s.timer);
    if (s.traf) cancelAnimationFrame(s.traf);
    s.raf = 0;
    s.timer = null;
    s.traf = 0;
    s.text = '';
    s.tbuf = '';
    setStream('');
    setThink('');
    setThinking(false);
  }, []);
  const resetLive = React.useCallback(() => {
    resetDraft();
    setLiveResponses(NO_LIVE_RESPONSES);
    activeAssistant.current = null;
    streamView.current = emptyChatStream();
  }, [resetDraft]);

  useEffect(() => {
    resetLive();
    completedAssistant.current = null;
  }, [panel.id, resetLive]);

  useEffect(() => {
    const s = liveBuf.current;
    let alive = true;
    let restoring = true;
    let runningNotice = 0;
    const panelRun = (list: Awaited<ReturnType<typeof api.chat.running>>) =>
      Array.isArray(list) ? list.find(run => run.panelId === panel.id) : undefined;
    const pendingEvents: ChatStreamEvent[] = [];
    const accepts = (id: string) => {
      if (!activeAssistant.current && completedAssistant.current !== id) activeAssistant.current = id;
      return activeAssistant.current === id;
    };
    const cancelWrite = () => {
      if (s.raf) cancelAnimationFrame(s.raf);
      if (s.timer) clearTimeout(s.timer);
      s.raf = 0;
      s.timer = null;
    };
    const trimThinking = (amount: number) => {
      if (s.traf) cancelAnimationFrame(s.traf);
      s.traf = 0;
      const reasoning = s.tbuf;
      s.tbuf = '';
      setThink((v) => (v + reasoning).slice(0, Math.max(0, v.length + reasoning.length - amount)));
      setThinking(false);
    };
    const flush = () => {
      s.raf = 0;
      setStream(s.text);
      setOpen(true);
    };
    const applyEvent = (event: ChatStreamEvent) => {
      const previous = streamView.current;
      const next = applyChatStreamEvent(previous, event, completedAssistant.current);
      if (previous === next) return;
      streamView.current = next;
      activeAssistant.current = next.id;
      if (event.kind === 'progress') {
        if (event.value.reset || previous.id !== next.id) resetDraft();
        s.text = next.text;
        setStream(next.text);
        setLiveResponses(next.responses.length ? next.responses : NO_LIVE_RESPONSES);
        setOpen(true);
      } else if (event.kind === 'retract') {
        cancelWrite();
        s.text = next.text;
        setStream(next.text);
        trimThinking(event.value.think);
      } else {
        s.text = next.text;
        if (!follow.current && !newBelowRef.current && next.text.slice(previous.text.length).trim()) {
          markNewBelow();
        }
        setThinking(false);
        if (!s.raf && !s.timer) {
          s.timer = setTimeout(() => {
            s.timer = null;
            s.raf = requestAnimationFrame(flush);
          }, 80);
        }
      }
    };
    const receive = (event: ChatStreamEvent) => {
      if (event.value.panelId !== panel.id) return;
      if (event.value.id === completedAssistant.current) return;
      if (restoring) {
        if (event.kind === 'progress') activeAssistant.current = event.value.id;
        pendingEvents.push(event);
        if (event.kind === 'retract' && accepts(event.value.id)) trimThinking(event.value.think);
      } else applyEvent(event);
    };
    const off = api.chat.onDelta((p) => receive({ kind: 'delta', value: p }));
    const offP = api.chat.onProgress((p) => receive({ kind: 'progress', value: p }));
    const offR = api.chat.onRetract((p) => receive({ kind: 'retract', value: p }));
    const flushThink = () => {
      s.traf = 0;
      if (!s.tbuf) return;
      const d = s.tbuf;
      s.tbuf = '';
      setThink((v) => v + d);
      setOpen(true);
    };
    const offT = api.chat.onReasoning((p) => {
      if (p.panelId !== panel.id || !accepts(p.id)) return;
      setThinking(true);
      s.tbuf += p.delta;
      if (!s.traf) s.traf = requestAnimationFrame(flushThink);
    });
    const offRunning = api.chat.onRunning((p) => {
      if (p.panelId !== panel.id) return;
      const notice = ++runningNotice;
      sendVersion.current += 1;
      runningRun.current = p.running ? String(p.runId ?? '') : '';
      setBusy(p.running);
      /*
       * 开跑就说一句「已开始」。**收工那句不在这儿报** —— 这个广播不带 endReason，
       * 在这儿猜不出是完成、失败还是用户按停；结局统一由落定消息带回来（见下面 onMessage）。
       */
      if (!p.running) return;
      say(t('已开始'));
      if (runningRun.current) return;
      // 旧主进程的开始广播没有 runId，运行快照仍带助手消息的 id。
      void api.chat.running().then(list => {
        if (!alive || notice !== runningNotice) return;
        const id = panelRun(list)?.id;
        if (id && id !== completedAssistant.current) runningRun.current = id;
      }, () => {});
    });
    const restore = (snapshot?: Awaited<ReturnType<typeof api.chat.running>>[number]) => {
      const next = restoreChatStream(snapshot, pendingEvents, completedAssistant.current);
      pendingEvents.length = 0;
      restoring = false;
      streamView.current = next;
      activeAssistant.current = next.id;
      cancelWrite();
      s.text = next.text;
      setStream(next.text);
      setLiveResponses(next.responses.length ? next.responses : NO_LIVE_RESPONSES);
      if (next.text) setThinking(false);
      if (next.id) setOpen(true);
    };
    const sendVersionAtRestore = sendVersion.current;
    void api.chat.running().then((list) => {
      if (!alive) return;
      const me = panelRun(list);
      // 挂载时接回当前轮次。随后收到的开始或结束广播优先于挂载时的快照。
      if (runningNotice === 0 && sendVersion.current === sendVersionAtRestore) {
        const on = Boolean(me && me.id !== completedAssistant.current);
        runningRun.current = on && me ? me.id : '';
        setBusy(on);
        // 快照只把播报区摆成**此刻的真实状态**：在跑就说一句开始，没在跑就留空 ——
        // 不重放历史结局，已读过的那些不会被重新念一遍。
        say(on ? t('已开始') : '');
      }
      restore(me);
    }, () => {
      if (alive) restore();
    });

    return () => {
      alive = false;
      cancelWrite();
      if (s.traf) cancelAnimationFrame(s.traf);
      s.traf = 0;
      s.text = '';
      s.tbuf = '';
      off();
      offT();
      offP();
      offR();
      offRunning();
    };
  }, [panel.id, resetDraft, markNewBelow]);

  /** 跑动中那一块：挂载时问一次（切标签回来接得上），之后听广播 */
  useEffect(() => {
    let alive = true;
    const apply = (v: { tasks?: LiveTask[]; images?: string[]; videos?: ChatVideo[] } | null) => {
      if (!v) return;
      setLive({ tasks: v.tasks ?? [], images: v.images ?? [], videos: v.videos ?? [] });
      if ((v.tasks?.length ?? 0) > 0 || (v.images?.length ?? 0) > 0 || (v.videos?.length ?? 0) > 0) setOpen(true);
    };
    const off = api.chat.onLive((p) => {
      if (p.panelId === panel.id) apply(p);
    });
    void api.chat.liveState(panel.id).then((v) => {
      if (alive) apply(v);
    });
    return () => {
      alive = false;
      off();
    };
  }, [panel.id]);

  /**
   * 落定的回复一到，临时那一块立刻撤 —— 撤的时机以**主进程的广播**为准，
   * 不赌"发出去那个 promise 谁先回来"：这一轮真正结束的标志是那条消息进了对话，
   * 不是 send() 的返回。两处都清一次是刻意的，谁先到都不留残影。
   */
  useEffect(() => {
    const off = api.chat.onMessage((p) => {
      if (p.panelId !== panel.id) return;
      if (p.message.role !== 'assistant') return;
      const message = p.message;
      if (!message.silent && !message.streaming
        && ((message.displayContent ?? message.content).trim() || message.images?.length || message.videos?.length)) {
        markNewBelow();
      }
      if (activeAssistant.current && activeAssistant.current !== p.message.id) return;
      completedAssistant.current = p.message.id;
      /*
       * 播报这一轮的**结局**。判据只用主进程给的那份 endReason（见 types.ts）：
       *   done → 已完成；stopped（用户主动按停）→ 已取消；failed（上游断了）→ 失败。
       * 取消**绝不能**报成完成 —— 他是主动叫停的。
       *
       * ==但 endReason=done 只说明"这一轮把话说完了"，不等于"这件活做完了"==。
       * 它要是这一轮里派了分身出去，那半还在别人的面板里跑着 —— 这时候报"已完成"，
       * 用户听到的就是"我明明没交齐，它跟我报交付了"。所以先看还有几件在外面：
       * 有就如实说"还差 N 件"，等齐了再报一句"都齐了"（见下面那个 effect）。
       *
       * **这里刻意现查一次任务表**，不用 `pendingRef.current`：那个 ref 跟着
       * `subRows` 走，而 subRows 是任务账广播之后 100ms 才刷的 —— 这一句播报很可能
       * 赶在它前面跑，读到的是"还没派出去时的 0"。为了省一次 list 就说错话，不值。
       *
       * 没带 endReason 的少数路径（开跑即毙，例如还没配密钥）认「它就是我在跑的那一轮」
       * （消息 id === runningRun）→ 算失败。其它没前因的助手消息（摘要、提示这类）
       * 落下来时一个字都不吭，别平白念一句"完成"。
       */
      const reason = p.message.endReason;
      if (reason === 'stopped') say(t('已取消'));
      else if (reason === 'failed') say(t('失败'));
      else if (reason === 'done') {
        const fallback = pendingRef.current;
        say(fallback > 0
          ? t('这一轮说完了，还差 {n} 件派出去的活没回来', { n: fallback })
          : t('已完成'));
        // 现查一次纠正它：挂着的分身还在跑就改口，别让读屏念一句假的"已完成"
        void listSubRows(panel.id)
          .then((rows) => {
            const n = rows.filter((r) => isLive(r.status)).length;
            if (n > 0) say(t('这一轮说完了，还差 {n} 件派出去的活没回来', { n }));
            else if (fallback > 0) say(t('已完成'));
          })
          .catch(() => { /* 查不到就按刚才那句，不折腾 */ });
      } else if (runningRun.current && runningRun.current === p.message.id) say(t('失败'));
      resetLive();
    });
    return off;
  }, [panel.id, resetLive, say, markNewBelow]);

  /**
   * 派出去的活**回来了** —— 这时候才轮到说"齐了"。
   *
   * 为什么要有这一步：上面那条播报故意把 done 说成"还差 N 件"，那就得有人
   * 在 N 归零的一刻把话补完，否则读屏用户听到的是个永远悬着的半句。
   * 只在真是从"有"变成"没有"那一瞬说 —— 挂载时、本来就是 0 的时候一个字都不吭。
   */
  useEffect(() => {
    const before = prevPendingRef.current;
    prevPendingRef.current = pendingSubs.length;
    if (before > 0 && pendingSubs.length === 0 && !busy) {
      say(t('派出去的活都回来了 — 这一件可以交了'));
    }
  }, [pendingSubs.length, busy, say]);

  /** 待确认的请求：挂载时问一次（换窗口、刷新之后也找得回来），之后听广播 */
  useEffect(() => {
    let alive = true;
    void api.chat.askState(panel.id).then((r) => {
      if (alive) {
        setAsk(r?.ask ?? null);
        setRestartArmed(Boolean(r?.restartArmed));
      }
    });
    const off = api.chat.onAsk((p) => {
      // 挂起是**全局**的一件事（整个软件都闲下来才动手），所以哪怕这条请求不是本面板的，
      // 那个标记也得跟着更新 —— 否则别的面板上输入框还是"直接发送"的手势。
      if (typeof p.restartArmed === 'boolean') setRestartArmed(p.restartArmed);
      if (p.panelId !== panel.id) return;
      setAsk(p.ask);
      setAskErr('');
    });
    return () => {
      alive = false;
      off();
    };
  }, [panel.id]);

  // 流式尾块和迟到的预览会独立变高，合并到下一帧校正跟随位置。
  useEffect(() => {
    const el = log.current;
    if (!el) return;

    let raf = 0;
    const kick = () => {
      if (raf || !follow.current) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        stick();
      });
    };
    const ro = new ResizeObserver(kick);
    let tail: Element | null = null;
    const watch = () => {
      const next = el.lastElementChild;
      if (next === tail) return;
      if (tail) ro.unobserve(tail);
      tail = next;
      if (tail) ro.observe(tail);
    };
    const mo = new MutationObserver(() => {
      watch();
      kick();
    });
    watch();
    mo.observe(el, { childList: true });
    if (follow.current) pinBottom();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
    };
  }, [open, stick, pinBottom]);

  /** 钉住的卡片：点别的地方就收起来（点卡片自己、点刻度不算） */
  useEffect(() => {
    if (!pinned) return;
    const away = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.closest('.note-pop') || t.closest('.note-gauge'))) return;
      setPinned(null);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [pinned]);

  // 叠加引用列表与划词小浮窗
  const quoteMedia = useDraftMedia(panel.id, 'quotes', () => readDraftQuotes(panel.id), hostKey, {
    workspace, createdAt: panel.createdAt,
  });
  const { value: quotes, setValue: setQuotes } = quoteMedia;
  useLayoutEffect(() => {
    if (quoteMedia.status === 'ready') writeDraftQuotes(panel.id, quotes);
  }, [panel.id, quotes, quoteMedia.status]);
  const [selectionPos, setSelectionPos] = useState<SelectionPos | null>(null);
  const selectionTimer = useRef<number | undefined>(undefined);
  const cancelSelectionRead = () => {
    if (selectionTimer.current !== undefined) window.clearTimeout(selectionTimer.current);
    selectionTimer.current = undefined;
  };
  useLayoutEffect(() => {
    setSelectionPos(null);
    return cancelSelectionRead;
  }, [workspace, panel.id, panel.createdAt, hostKey]);

  useEffect(() => {
    const range = selectionPos?.range;
    if (!range) return;
    const selectionChanged = () => {
      const selection = window.getSelection();
      const current = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
      if (current?.startContainer === range.startContainer && current.startOffset === range.startOffset
        && current.endContainer === range.endContainer && current.endOffset === range.endOffset) return;
      const focus = document.activeElement;
      // Tab 到工具条后浏览器可能折叠选区。按钮仍可使用离开前记录的这一段。
      if (!current && focus?.closest('.selection-toolbar') && sess.root.current?.contains(focus)) return;
      setSelectionPos(previous => previous === selectionPos ? null : previous);
    };
    document.addEventListener('selectionchange', selectionChanged);
    return () => document.removeEventListener('selectionchange', selectionChanged);
  }, [selectionPos]);

  const addQuote = React.useCallback((quote: Omit<ChatQuote, 'id'>, focusInput = true) => {
    const item = { ...quote, id: 'q-' + Math.random().toString(36).slice(2, 9) };
    setQuotes((prev) => [...prev, item]);
    if (focusInput) input.current?.focus();
  }, [setQuotes]);

  const removeQuote = (id: string) => {
    setQuotes((prev) => prev.filter((q) => q.id !== id));
  };

  const clearQuotes = () => {
    setQuotes([]);
  };
  const putBackQuotes = (lost: ChatQuote[]) => {
    if (!lost.length) return;
    setQuotes(prev => [...prev, ...lost.filter(quote => !prev.some(current => current.id === quote.id))]);
  };

  /**
   * 元素标记的引用 —— 从 MarkerLayer 派过来（见 ensoul:composer-quote）。
   * 只接属于**自己这块面板**的那一条：标记层在壳里只挂了一份，
   * 而所有面板的输入框都在收同一个事件，不加这个判断就每块都会收到一份。
   */
  useEffect(() => {
    const onQuote = (ev: Event) => {
      const d = (ev as CustomEvent<{ panelId: string; text: string; count?: number; source?: string }>).detail;
      if (!d || d.panelId !== panel.id || !d.text) return;
      addQuote({ type: 'text', content: d.text, count: d.count, source: d.source });
    };
    window.addEventListener('ensoul:composer-quote', onQuote);
    return () => window.removeEventListener('ensoul:composer-quote', onQuote);
  }, [panel.id, addQuote]);

  /**
   * 「应用到对话」那次**原子提交**里，说明这一半归这里（图那一半在 Composer 的 `shots`）。
   *
   * 两样东西住在两个 useState 里（为什么拆两个匣子见下面那段），所以"一起追加"只能
   * 靠一次会合：先报到 → 两侧都就位才落笔 → 落完回 ack 给看图器。登记表在 annot-drop.ts。
   * 这一处**不再**是"派了就当成功"的第三条线：写不进去就当场报到，静默丢等于原缺陷。
   */
  useEffect(() => {
    const onReq = (ev: Event) => {
      const req = (ev as CustomEvent<AnnotRequest>).detail;
      if (!req || req.panelId !== panel.id) return;
      // 这一半没有"正在读"的前置条件：引用直接进列表，写不进去只会是世代对不上
      readyAnnot(req, 'quote');
    };
    const onGo = (ev: Event) => {
      const d = (ev as CustomEvent<{ opId: string; panelId: string }>).detail;
      const req = annotOf(d?.opId);
      if (!req || req.panelId !== panel.id || !req.text) return;
      if (annotGen(panel.id) !== req.gen) {
        doneAnnot(req.opId, 'quote', 'stale');
        return;
      }
      // 领不到落笔权 = 已经写过一次（go 重放）→ 安静丢掉，不算失败
      if (!claimAnnot(req.opId, 'quote')) return;
      const text = req.text;
      const count = req.count ?? 0;
      // 截图可能等了一会儿才回来。引用仍归提交时的草稿，键盘留在正在编辑的地方。
      const active = input.current?.ownerDocument.activeElement;
      const editingElsewhere = active && active !== input.current &&
        (active.matches('input, textarea, select, iframe, webview') || (active as HTMLElement).isContentEditable);
      addQuote({ type: 'text', content: text, count }, !editingElsewhere);
      doneAnnot(req.opId, 'quote');
    };
    window.addEventListener(ANNOT_REQ, onReq);
    window.addEventListener(ANNOT_GO, onGo);
    return () => {
      window.removeEventListener(ANNOT_REQ, onReq);
      window.removeEventListener(ANNOT_GO, onGo);
    };
  }, [panel.id, addQuote]);

  /**
   * 接件：别的会话把输入整份**搬**过来时，引用这一份从这边接（草稿归 Composer）。
   *
   * 为什么拆两个匣子、两个组件各接各的：引用住在这里的 useState，草稿住在
   * Composer 里 —— 合成一份的话先跑到的那个会把另一份一起吞掉（见 transfer.ts）。
   *
   * 同样铺两条路（挂载时自己取一次 + 听事件），只认写着自己 id 的那一条。
   */
  useEffect(() => {
    const take = () => {
      const got = takeQuotes(panel.id);
      if (got.length) setQuotes((prev) => [...prev, ...got]);
    };
    take();
    const onHandoff = (ev: Event) => {
      const d = (ev as CustomEvent<{ panelId: string }>).detail;
      if (!d || d.panelId !== panel.id) return;
      take();
    };
    window.addEventListener('ensoul:composer-handoff', onHandoff);
    return () => window.removeEventListener('ensoul:composer-handoff', onHandoff);
  }, [panel.id, setQuotes]);

    /** 纯客户端视觉层划词荧光笔：像笔记软件一样标黄，完全不污染消息内容与 LLM 上下文，截图即用 */
        // —— 用户划词高亮：纯前端个人笔记（localStorage 持久化，刷新不丢；会话 JSON 零改动）——
  const { highlights, addHighlight, removeHighlight, migrateHighlights } = useUserHighlights(panel.id);

  // 消息区每次重绘后把记录重新画上：CSS Custom Highlight 只在文字底下上色，
  // 零 DOM 改动 → 零宽度变化、零断行；一整段划词就是一条连续 Range → 点击绝不拆块。
  useLayoutEffect(() => {
    if (stream) return;
    const mig = paintHighlights(panel.id, log.current, highlights);
    // 旧格式记录 / 消息被改写后重新定位到真实位置 → 回填，一次收敛
    if (mig.length) migrateHighlights(mig);
    return () => clearHighlights(panel.id);
  }, [highlights, visibleTimeline.length, !stream]);

  /** 单击已标记的文字 → 把这一整段（哪怕跨节点、跨格式）完整选中并弹浮窗 */
  const clickSelectMark = (clientX: number, clientY: number): boolean => {
    const doc = document as any;
    if (typeof doc.caretRangeFromPoint !== 'function') return false;
    const caret: Range | null = doc.caretRangeFromPoint(clientX, clientY);
    if (!caret || !log.current) return false;
    const node = caret.startContainer;
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
    const msgEl = el?.closest?.('[data-msg-id]');
    if (!msgEl) return false;
    const body = (msgEl.querySelector('.msg-body') as HTMLElement) || (msgEl as HTMLElement);
    const abs = absOffset(body, node, caret.startOffset);
    if (abs < 0) return false;
    const msgId = msgEl.getAttribute('data-msg-id') || '';
    const hit = highlights.find((h) => h.msgId === msgId && abs >= h.start && abs < h.start + h.len);
    if (!hit) return false;
    const r = makeRange(body, hit.start, hit.len);
    const sel = window.getSelection();
    if (!r || !sel) return false;
    sel.removeAllRanges();
    sel.addRange(r);
    const rect = r.getBoundingClientRect();
    setSelectionPos({
      x: rect.right + 2,
      y: rect.bottom + 4,
      selectedText: hit.text,
      range: r.cloneRange(),
      msgId,
      start: hit.start,
      len: hit.len,
      isMarked: true,
      hlIds: [hit.id],
    });
    return true;
  };

  /** 浮窗「标记 / 取消标记」：只增删本地记录，绝不碰消息 DOM，更不碰会话 JSON */
  const handleHighlight = (pos: SelectionPos) => {
    try {
      if (pos.isMarked) {
        for (const id of pos.hlIds || []) removeHighlight(id);
      } else if (pos.msgId && pos.start != null && pos.len != null && pos.len > 0) {
        const escaped = pos.msgId.replace(/["\\]/g, '\\$&');
        const msgEl = log.current?.querySelector(`[data-msg-id="${escaped}"]`);
        const body = (msgEl?.querySelector('.msg-body') as HTMLElement) || null;
        const text = (body?.textContent || '').slice(pos.start, pos.start + pos.len);
        if (text.trim()) addHighlight(pos.msgId, pos.start, pos.len, text);
      }
    } finally {
      window.getSelection()?.removeAllRanges();
      setSelectionPos(null);
    }
  };

  /** 发送回执交给发起方，由发起方恢复自己的内容。 */
  const send = async (
    text: string,
    pics: string[],
    options: { checkpoint?: ChatSubmitDraft; history?: { mentionOffset?: number }; textOnly?: true } = {},
  ): Promise<ChatSubmitReceipt> => {
    const { checkpoint, history, textOnly } = options;
    const sendTextOnly = api.chat.sendTextOnly;
    const scope = workspace === undefined ? null : { workspace, createdAt: panel.createdAt };
    if (textOnly && (!sendTextOnly || !scope)) return { ok: false, error: t('当前桌面版本不支持仅发送文字。') };
    const { combinedText, combinedPics, mentionOffset } = composeMessage(
      text, textOnly ? [] : pics, history || textOnly ? [] : quoteMedia.getValue(),
    );
    if (!combinedText && !combinedPics.length) return { ok: false, error: t('没内容可发') };
    if (busy) return { ok: false, error: t('它还在跑 —— 用排队或插话') };
    if (!history) {
      if (!textOnly) clearQuotes();
      resendVersion.current += 1;
      setResendError('');
    }
    // 运行广播接管这次乐观状态。回执来得晚时，可能已经开始下一轮。
    const version = ++sendVersion.current;
    const rejectSend = (stopped = false) => {
      if (version !== sendVersion.current) return;
      setBusy(false);
      say(stopped ? t('已取消') : t('失败'));
    };
    pinBottom();
    resetLive();
    setBusy(true);
    say(t('已开始'));
    setOpen(true);
    try {
      const r: Awaited<ReturnType<typeof api.chat.send>> = textOnly && sendTextOnly && scope
        ? await sendTextOnly(panel.id, combinedText, scope)
        : await api.chat.send(panel.id, combinedText, combinedPics, mentionOffset + (history?.mentionOffset ?? 0), checkpoint);
      if (!r || r.ok === false) {
        rejectSend(r?.endReason === 'stopped');
        // 用户按停时，原话已经进了历史。
        if (r?.endReason === 'stopped') return { ok: true, accepted: r.accepted };
        return { ...r, ok: false, error: r?.error || t('没发出去（主进程没接）') };
      }
      return r;
    } catch (error) {
      rejectSend();
      throw error;
    }
  };

  // 历史行在流式更新时复用渲染，点击重发仍要读最新运行状态。
  const sendFromHistory = useRef<{ panelId: string; createdAt: number; hostKey: string; send: typeof send } | null>({
    panelId: panel.id, createdAt: panel.createdAt, hostKey, send,
  });
  useLayoutEffect(() => {
    sendFromHistory.current = { panelId: panel.id, createdAt: panel.createdAt, hostKey, send };
    return () => { sendFromHistory.current = null; };
  }, [panel.id, panel.createdAt, hostKey, send]);
  const messageActions = React.useMemo(() => ({
    onQuoteImage: (img: string) => addQuote({ type: 'image', content: img }),
    onEditUserMsg: (msgId: string, text: string) => editPanelMessage(panel.id, msgId, text),
    onResendUserMsg: (msgId: string, newText: string): false | Promise<void> => {
      const current = sendFromHistory.current;
      if (current?.panelId !== panel.id || current.createdAt !== panel.createdAt || current.hostKey !== hostKey) return false;
      const origin = (panel.chat ?? []).find((m) => m.id === msgId);
      if (!origin) return false;
      const version = ++resendVersion.current;
      setResendError('');
      const fail = (error: string) => {
        if (version === resendVersion.current) setResendError(error);
      };
      const mentionOffset = keptMentionOffset(origin.content, newText, origin.mentionOffset);
      return current.send(newText, origin.images ?? [], { history: { mentionOffset } }).then(result => {
        if (!result.ok && !result.accepted) fail(result.error || t('没发出去'));
      }, error => {
        fail(t('没发出去（{why}）', { why: error instanceof Error ? error.message : String(error) }));
      });
    },
  }), [addQuote, panel.id, panel.createdAt, panel.chat, hostKey]);

  /**
   * 排队：把草稿挂到面板的待发队列上，**不打断**这一轮。
   */
  const queueUp = async (text: string, pics: string[], checkpoint?: ChatSubmitDraft): Promise<ChatSubmitReceipt> => {
    const { combinedText, combinedPics, mentionOffset } = composeMessage(text, pics, quoteMedia.getValue());
    if (!combinedText && !combinedPics.length) return { ok: false, error: t('没内容可发') };
    clearQuotes();
    setOpen(true);
    const r = await api.chat.enqueue(panel.id, combinedText, combinedPics, mentionOffset, checkpoint);
    // 同 send：排队没挂上也得说一声，否则这一句一样是没影了
    if (!r || r.ok === false) return { ...r, ok: false, error: r?.error || t('没排上队') };
    return { ok: true };
  };

  /**
   * 插话：送进**此刻正在跑**的那一轮。
   *
   * 回执要往上传完整的（不只是 ok/false）：`stale` 说的是"你等的那一轮已经不在了"，
   * 那和"没插上"不是一回事 —— 前者要把话原样还回输入框（连图带引用），
   * 而且**不能**替用户按发送：他可能只是想给上一轮补一句，那一轮完了就是完了。
   *
   * `want` 取的是**此刻**界面认的那一轮（runningRun）。一行都别省 ——
   * 它就是"我点的时候等的是谁"的那份凭据，主进程拿它对不上就拒。
   */
  const steerNow = async (text: string, pics: string[], checkpoint?: ChatSubmitDraft): Promise<ChatSubmitReceipt & { stale?: boolean }> => {
    const { combinedText, combinedPics, mentionOffset } = composeMessage(text, pics, quoteMedia.getValue());
    if (!combinedText && !combinedPics.length) return { ok: false, error: t('没内容可发') };
    if (!busy) return { ok: false, error: t('它现在没在跑 —— 直接发送就行') };
    const want = runningRun.current;
    /*
     * 在跑、可还没认出「是哪一轮」（切标签重挂、广播还没到的那几毫秒）：**不插**。
     *
     * 这时候送上去只有一条结局 —— `want` 为空，主进程按老规矩「插给此刻在跑的随便哪一轮」，
     * 于是这句话可能落进一轮不是用户瞄的回复里。宁可让他再点一次（草稿一个字都没动）。
     */
    if (!want) return { ok: false, error: t('还没认出这是哪一轮 —— 等这一下再插，插的就是同一轮') };
    clearQuotes();
    pinBottom(); // 插话是自己说的，也跟着到底部（哪怕刚才翻在上面）
    // IPC 异常时用同一个提交号和草稿重试一次。主进程用这个号识别已接收的插话。
    const clientId = checkpoint?.id ?? `c${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const submit = () => api.chat.steer(panel.id, combinedText, combinedPics, want, clientId, mentionOffset, checkpoint).catch(() => null);
    return await submit() ?? await submit() ?? { ok: false };
  };

  /**
   * 卡片摆在刻度左边、别出屏（下沿留点余量，免得贴到窗口底）。
   *
   * 量到的是**屏幕坐标**，而这张卡是面板里的 fixed 元素 —— 面板缩放过之后，
   * 它的 left/top 会被再乘一次倍率（实测），所以先换回面板内部单位再摆。
   * 不换的话，面板一放大卡片就整个飘到刻度外面去。
   */
  const placeFor = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const k = zoomScale(el);
    const px = (v: number) => Math.round(v / k);
    return {
      left: Math.max(8, px(r.left) - PEEK_W - 10),
      top: Math.max(8, Math.min(px(r.top), window.innerHeight - 140)),
    };
  };

  /**
   * 指到一条便签：把内容摆到它**左边**（刻度在最右边，往右展开会出屏）。
   * 已经点住某一条的时候不再跟着鼠标飘 —— 那时候用户是在读，不是在找。
   */
  const hoverNote = (note: PanelNote | null, el?: HTMLElement | null) => {
    if (!note || !el || pinned) return setPeek(null);
    setPeek({ note, ...placeFor(el) });
  };

  /**
   * 点/选一格刻度：钉住（再点同一格、点别处、或按关闭都取消）。
   *
   * `fromKeyboard` 那张卡要**接走焦点**（见下面的 useEffect）：键盘用户按了 Enter，
   * 眼睛和读屏都得跟着进卡片，否则焦点还留在轨道上、卡片内容读不到；
   * 鼠标点的那一下照旧不动焦点 —— 原来的手感一点不改。
   */
  const pickNote = (note: PanelNote, el: HTMLElement, fromKeyboard = false) => {
    setPeek(null);
    setPinned((p) =>
      p && p.note === note
        ? null
        : { note, ...placeFor(el), fromKeyboard },
    );
  };

  /** 键盘打开的那张卡：挂上之后把焦点送进去（一张能滚、能选字的卡本来就是个可聚焦的东西） */
  useEffect(() => {
    if (pinned && pinned.fromKeyboard) pinCard.current?.focus();
  }, [pinned]);

  /** 卡片收起来：焦点**送回刻度**（用户按 Escape 是从轨道出来的，就该回到轨道上） */
  const closeCard = (back: boolean) => {
    setPinned(null);
    if (back) gaugeRef.current?.focusBack();
  };

  return (
    <div
      className={`chatdock${full ? ' is-full' : ''}${side ? ` is-side-${side}` : ''}${restartArmed ? ' is-restart-armed' : ''}${minimal ? ' is-minimal' : ''}`}
      ref={sess.root}
      onKeyDown={(e) => {
        if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f' || e.defaultPrevented || imeOwnsKey(e, 0)) return;
        e.preventDefault();
        e.stopPropagation();
        openFind();
      }}
      /* 会话列的有效宽度由它算（CSS 里的 --col-w / --col-in，见 chat.css）。
         拖动中这个变量由 useSessionWidth 直接写，不走 React —— 见那边的说明。 */
      style={
        {
          '--chat-w': `${sess.width}px`,
          // 只有**用户拖出来过**才写死这个值；没拖过就走 CSS 里那个 25%。
          // 一律写死像素值等于把「按面板比例」废掉 —— 面板缩放了它不跟，越看越别扭。
          ...(panel.chatWSide ? { '--chat-w-side': `${panel.chatWSide}px` } : {}),
        } as React.CSSProperties
      }
    >
      {/* 读屏播报区 —— **常驻**，不进任何「忙时才渲染」的分支：
          这个组件整个挂载期它都在，只有 liveNote 那句话变的时候才响一次。
          流式正文 / 思维链 / 工具进度**一个字节都不往这里放**，否则读屏会被逐字打断。
          视觉隐藏只靠 .chat-live 那个类（position:absolute + 1px + clip），
          **不用 display:none / visibility:hidden** —— 那会让读屏彻底收不到。 */}
      <div
        className="chat-live"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {liveNote}
      </div>
      {!minimal && (
      <div className="dock-head" onClick={() => {
        if (full) return;
        if (open && !follow.current && pendingReading.current?.scope !== readingScope) {
          captureAnchor();
          const reading = anchor.current;
          if (reading) {
            // 展开会重建消息区。暂存当下的可见位置，无痕会话也只在这次挂载内使用。
            pendingReading.current = {
              scope: readingScope,
              position: { key: reading.key, delta: reading.delta, from: start },
              sameDock: true,
            };
            keepAt.current = 0;
          }
        }
        setOpen((v) => !v);
      }}>
        <span className={`dock-caret${open ? ' is-open' : ''}`}>
          <IconChevron open={open} />
        </span>
        <span className="dock-title">{t('对话')}</span>
        {/* 无痕开关放在会话头栏，因为它控制整个会话的记录范围。 */}
        <PrivacyChip panel={panel} />
        {/* 历史会话抽屉的开合 —— 就摆在头栏这里（deepseek 那颗也在左上角）。
            收起之后**左边什么都不留**：不看历史的人一点代价都没有。 */}
        <button
          className={`dock-hist${histOn ? ' on' : ''}`}
          title={t(histOn ? '收起历史' : '展开历史')}
          onClick={(e) => {
            e.stopPropagation();
            // 拨的是**此刻露着的那个**开关（histOn）：侧栏里 hist 还是贴底部那份记忆，
            // 拿它取反会让 ☰ 点了没反应。
            persistHist(!histOn);
          }}
        >
          ☰
        </button>
        <button
          type="button"
          className="dock-find-button"
          title={t('查找当前对话') + ' (Ctrl+F)'}
          aria-label={t('查找当前对话')}
          aria-keyshortcuts="Control+f Meta+f"
          aria-expanded={open && findOpen}
          onClick={(e) => {
            e.stopPropagation();
            if (open && findOpen) closeFind();
            else openFind();
          }}
        ><IconSearch /></button>
        {!full && (
          <button
            className={`dock-side${side ? ' on' : ''}`}
            title={t(
              side === 'left'
                ? '会话区在左侧，点一下放回底部'
                : side === 'right'
                  ? '会话区在右侧，点一下挪到左侧'
                  : '会话区在底部，点一下停到右侧',
            )}
            onClick={(e) => {
              e.stopPropagation();
              cycleSide();
            }}
          >
            {side === 'left' ? '◧' : side === 'right' ? '◨' : '▭'}
          </button>
        )}
        <span className="dock-note">{messages.length > 0 ? t('{n} 条', { n: messages.length }) : ''}</span>
        <SubAgentHeader panelId={panel.id} records={taskRecords} />

        <span className="dock-right">
          {/* 文件树与本地终端。 */}
          <SideDockHead panel={panel} hostKey={hostKey} />
          {/* 插件挂的顶上状态（git 分支这类）：插件跑在主进程、画不了界面，
              所以它只说「显示什么」，画由这里来 —— 关掉那个插件，这块干净消失。 */}
          {(ws?.status?.[panel.id] ?? [])
            .filter((s) => s.slot === 'head' && Boolean(s.text?.trim()))
            // 能点开的排前面（那是入口），只读的往后靠（那是读数）—— 于是目标项目那颗
            // 就落在这一排最左边、git 分支那几块的前面，手往左上角一伸就够着。
            .sort((a, b) => Number(Boolean(b.menu)) - Number(Boolean(a.menu)))
            .map((s) => <HeadStatusChip key={s.id} s={s} />)}
          {/* 无痕开关 —— 原来挂在这（「对话」头栏最右侧）。==现在挪到左边「对话」标题与 ☰ 中间了==：
              它管的是「这个**会话**留不留痕」，属于整个会话，跟标题是同一族，
              摆在标题边上比甩到整行最右更容易够到（组件见 chat/PrivacyChip.tsx）。 */}
          {
            /* 这块面板的比例显示 —— 挂在状态块这一族的右手边（见 ui/ZoomOverlay）。
               头部那一行本来就是「这块面板现在什么处境」，比例跟它是同类。 */
          }
          <PanelZoomChip panelId={panel.id} uiZoom={panel.uiZoom} />
          {panel.revisions && panel.revisions.length > 0 && (
            <button
              className="dock-revert"
              onClick={(e) => {
                e.stopPropagation();
                void api.panel.rollback(panel.id);
              }}
              title={
                panel.revisions[panel.revisions.length - 1]?.note
                  ? t('回退到上次输入前状态：{note}', { note: panel.revisions[panel.revisions.length - 1].note })
                  : t('回退到上次输入前的面板状态')
              }
            >
              回退上一版
            </button>
          )}
          {panel.redoRevisions && panel.redoRevisions.length > 0 && (
            <button
              className="dock-revert dock-redo"
              onClick={(e) => {
                e.stopPropagation();
                void api.panel.redo(panel.id);
              }}
              title={
                panel.redoRevisions[panel.redoRevisions.length - 1]?.note
                  ? t('恢复下一版：{note}', { note: panel.redoRevisions[panel.redoRevisions.length - 1].note })
                  : t('恢复被回退的面板改动')
              }
            >
              恢复下一版
            </button>
          )}
        </span>
      </div>
      )}

      {/* 会话区本体 + 贴在它右边缘的便签刻度 + 贴在它左边缘的历史会话。
          两条都是**会话区自己的东西**：便签是右边缘一条零宽刻度，历史是左边缘
          一列小字 —— 都住在列外面的留白里，谁也不推挤会话列。 */}
      <div className="dock-body" ref={body}>

      {/* 历史会话：**会话区左边界**上的一栏（跟右边缘那条便签同一族）。
          一版会话一行（今天 / 昨天 / 7 天内 / 更早 分组），点一行中间的会话
          就跳过去；行上还能改名、让模型重起标题、拖拽排序、多选删除。
          数据是插件写的 .ensoul/state/histconv/<面板 id>.json，
          动作逐条发布到 .ensoul/state/histconv-inbox（见 useHist）。
          开合由头栏那颗 ☰ 管（histOpen）；它自己量位置，挤不下就让位。 */}
      {/* 侧栏里它**默认不摆**（见 histSide）：窄栏经不起一半给历史，要看再点 ☰。 */}
      {/* Ebot 使用连续对话流，无历史抽屉。histconv 插件也按面板类型跳过它。 */}
      {!minimal && open && histOn && <HistRail panel={panel} />}

      {/* 消息列这一块（列 + 那两条可拖的边 + 便签刻度）。
          **单独包一层**：历史那一栏是它的兄弟、绝对定位在它左边，两者谁也不覆盖谁。 */}
      <div className="dock-main">
      {open && findOpen && (
        <ChatFind
          messages={messages}
          initialQuery={findQuery.current}
          onQueryChange={value => { findQuery.current = value; }}
          onPick={pickFindResult}
          onClose={closeFind}
        />
      )}

      {open && (
        <div
          className="dock-log"
          tabIndex={-1}
          data-step-mode={stepMode}
          ref={log}
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            cancelSelectionRead();
            setSelectionPos(null);
          }}
          onMouseUp={(event) => {
            if (event.button !== 0) return;
            const { clientX, clientY } = event;
            cancelSelectionRead();
            const timer = window.setTimeout(() => {
              if (selectionTimer.current !== timer) return;
              selectionTimer.current = undefined;
              const sel = window.getSelection();
              if (!sel) {
                setSelectionPos(null);
                return;
              }

              // ① 单击（无拖动选区）：点在已标记文字上 → 自动整段选中
              if (sel.isCollapsed) {
                if (clickSelectMark(clientX, clientY)) return;
                setSelectionPos(null);
                return;
              }

              // ② 拖动划词：量出选区在本条消息文本里的绝对位置
              if (!sel.rangeCount) return;
              const range = sel.getRangeAt(0);
              if (!log.current || !log.current.contains(range.commonAncestorContainer)) {
                setSelectionPos(null);
                return;
              }
              let sNode: Node = range.startContainer;
              if (sNode.nodeType === Node.TEXT_NODE) sNode = sNode.parentElement!;
              let msgEl = (sNode as HTMLElement | null)?.closest?.('[data-msg-id]') || null;
              if (!msgEl) {
                let eNode: Node = range.endContainer;
                if (eNode.nodeType === Node.TEXT_NODE) eNode = eNode.parentElement!;
                msgEl = (eNode as HTMLElement | null)?.closest?.('[data-msg-id]') || null;
              }
              if (!msgEl) {
                setSelectionPos(null);
                return;
              }
              const msgId = msgEl.getAttribute('data-msg-id') || undefined;
              const body = (msgEl.querySelector('.msg-body') as HTMLElement) || (msgEl as HTMLElement);
              const absStart = absOffset(body, range.startContainer, range.startOffset);
              const absEnd = absOffset(body, range.endContainer, range.endOffset);
              if (absStart < 0 || absEnd <= absStart) {
                setSelectionPos(null);
                return;
              }
              // 与已有高亮相交 → 浮窗按钮显示「取消标记」
              const hlIds = highlights
                .filter((h) => h.msgId === msgId && absStart < h.start + h.len && absEnd > h.start)
                .map((h) => h.id);

              const rects = range.getClientRects();
              const lastRect = rects[rects.length - 1] || range.getBoundingClientRect();
              setSelectionPos({
                x: lastRect.right + 2,
                y: lastRect.bottom + 4,
                selectedText: sel.toString() || (body.textContent || '').slice(absStart, absEnd),
                range: range.cloneRange(),
                msgId,
                start: absStart,
                len: absEnd - absStart,
                isMarked: hlIds.length > 0,
                hlIds,
              });
            }, 20);
            selectionTimer.current = timer;
          }}
          /* 用户自己往上翻过 = 他在读旧内容，别再把他拽回底下（见上面 stick）。
             回到接近底部 = 又在跟新内容了，窗口跟着放开，重新只渲染最近那段。 */
          onScroll={(e) => {
            const el = e.currentTarget;
            const top = el.scrollTop;
            const bottom = el.scrollHeight - el.clientHeight;
            // 收起历史或流式内容撤回时，浏览器会先把旧位置夹到新的底部。
            const prev = Math.min(lastTop.current, bottom);
            lastTop.current = top;
            const near = bottom - top < FOLLOW_SLACK;
            // 近底部时也优先承认上滑，触控板的小步移动才不会被下一帧拽回。
            if (top < prev - 2) {
              pendingReading.current = null;
              follow.current = false;
              setAway(true); // 他是在读旧内容：别拽他，但要在角落告诉他"新内容在下面"
              captureAnchor(); // 钉住视口顶部那一条 —— 挂载窗口换了一批，位置也不能跳
            } else if (near && (follow.current || top > prev)) {
              pendingReading.current = null;
              follow.current = true;
              anchor.current = null; // 回到贴底就不用锚了，跟着尾巴走
              setAway(false);
              clearNewBelow();
              setFrom(null); // 值没变时 React 直接跳过，不会多渲染
            } else if (!follow.current) {
              captureAnchor(); // 往下滚也是在读历史：锚点跟着换到新的顶部那条
            }
            /**
             * 把挂载范围更新合并到下一帧，避免滚动回调同步触发校正 scrollTop 的布局
             * effect，否则会反复触发滚动并可能抛出 Maximum update depth exceeded。
             */
            scrollRef.current = top;
            if (!tickRef.current) {
              tickRef.current = requestAnimationFrame(() => {
                tickRef.current = 0;
                scrollDriven.current = true; // 这一帧是用户在滚：别动他的 scrollTop
                setTick((v) => v + 1);
              });
            }
          }}
        >
          {messages.length === 0 && !stream && !thinking && (
            <div className="dock-blank">{t('对话以注入灵魂。')}</div>
          )}
          {/* 更早的那些不在已加载范围里 —— 点一下往前扩一页。
              它只管"数据放到哪儿"，跟挂载多少条没有关系：挂载量永远只跟视口有关（见上面虚拟列表那段）。 */}
          {start > 0 && (
            <button className="dock-more" onClick={showMore}>
              {t('显示更早的 {n} 条', { n: Math.min(start, PAGE) })}<span className="dock-more-rest">{t('（还有 {n} 条）', { n: start })}</span>
            </button>
          )}
          {/* 视口上方没挂载的那一截：一个纯高度的占位块。它让滚动条长度和"第几条在多高"
              这两件事仍然是真的 —— 没有它，局部挂载会把整段对话压缩成十几条那么长。 */}
          {padTop > 0 && <div className="dock-spacer" style={{ height: `${padTop}px` }} aria-hidden />}
          {visibleTimeline.map((item) =>
            item.type === 'compact' ? (
              /* 压缩分界：一条安静的横线 + 一句交代。不做成卡片 —— 它不是一条消息，
                 只是告诉"这上面那一段已经被前情摘要顶替了"。 */
              <div className="dock-compact" key={item.id}>
                <span className="dock-compact-line" />
                <span className="dock-compact-label" title={t('这一段原文已被压成前情摘要，模型不再逐字读到')}>
                  {t('以上 {n} 条已压缩为前情摘要', { n: item.count ?? 0 })}
                </span>
                <span className="dock-compact-line" />
              </div>
            ) : item.type === 'tool-group' ? (
              <ToolGroup
                key={item.id}
                tools={item.tools}
                panel={panel}
                stepMode={stepMode}
                {...messageActions}
              />
            ) : item.type === 'subagents' ? (
              <SubAgentStrip key={item.id} panel={panel} rows={item.rows} />
            ) : (
              <Message
                key={item.msg.id}
                panel={panel}
                id={item.msg.id}
                findResult={item.msg.id === foundId}
                role={item.msg.role}
                content={item.msg.displayContent ?? item.msg.content}
                edited={item.msg.edited}
                at={item.msg.createdAt}
                stepMode={stepMode}
                stats={item.msg.stats}
                images={item.msg.images}
                videos={item.msg.videos}
                steer={item.msg.steer}
                mentions={item.msg.mentions}
                assignees={item.msg.assignees}
                {...messageActions}
              />
            )
          )}
          {/* 视口下方没挂载的那一截（同上，纯高度占位）。贴底跟着时它是 0。 */}
          {padBottom > 0 && <div className="dock-spacer" style={{ height: `${padBottom}px` }} aria-hidden />}
          {/* 未匹配到轮次的旧任务仅在头栏的任务菜单显示。 */}
          {/* 这一轮**正在发生的事**：已经吐出来的正文 / 此刻在干什么 / 慢活跑到哪了。
              合成**一块**（.run-block），顺序就是这个时间线 —— 上面的都已经发生过了，
              最下面那条说的是"现在"。以前是三个兄弟节点各飘一处、顺序还是反的
              （图在最上、思考夹在中间、正文沉在最下），读起来像三段互不相干的东西。 */}
          {(stream || (thinking && think) || live.tasks.length > 0 || live.images.length > 0 || (busy && idle)) && (
            <div className="run-block">
              {/* 已经吐出来的正文：**不冒充一条落定的回复** —— 没有"助手"、没有假的时间戳，
                  顶上挂一个"正在写"的记号。但排版和宽度跟真消息完全一样：
                  它落定、换成正式那条的那一刻，不该有东西跳。 */}
              {stream && (
                <div className="live-write">
                  <span className="live-write-tag">{t('正在写')}</span>
                  <div className="msg-body live-write-body">
                    <StreamingMarkdown content={stream} />
                    <span className="live-caret" />
                  </div>
                </div>
              )}

              {/* 思维链：摆**内容**，而不是干一句"正在想"；位置压在正文下面，因为它说的是"此刻"。
                  以前它在正文上面，可一轮里模型要想好几回（正文写了一段又开始想下一轮），
                  于是屏幕上就成了"正在想"压着一大段已经写出来的输出，读起来自相矛盾。 */}
              {((thinking && think) || (busy && idle)) && (
                <div className="live-think">
                  <span className="think-dot" />
                  <span className="live-think-label">{t(stream ? '还在想' : '正在想')}</span>
                  {/* 还没有内容的那几秒只摆小点和这句标签 —— 它先把高度占住 */}
                  {think && <span className="live-think-text">{tailOf(think)}</span>}
                </div>
              )}

              {/* 进行中的容器压在最下面：它讲的是"这条回复底下正在跑什么"。
                  图最后也是落在正文后面的（见 Message 里 shotsEl 的摆法）——
                  两处位置对上，跑完就不该有东西跳来跳去。 */}
              <LiveCard tasks={live.tasks} images={live.images} videos={live.videos} panel={panel.id} />
            </div>
          )}
        </div>
      )}

      {open && away && (
        <button type="button" className={newBelow ? 'dock-jump has-new' : 'dock-jump'} onClick={jumpToLatest}>
          <IconArrowDown />
          <span>{newBelow ? t('有新内容 · 回到最新') : t('回到最新')}</span>
        </button>
      )}

      {/* 会话列的那两条边：**中轴对称**、几乎看不见，拖它就是改会话区的宽度（双击复位）。
          它们只属于消息列 —— 便签那条刻度是另一件东西，落在列的留白里，谁也不挡谁。 */}
      {open && side && (
        <div
          className="dock-gutter"
          onPointerDown={(e) => sess.startSide(e, body.current)}
          onDoubleClick={sess.resetSide}
          title={t('拖动改宽度，双击回到默认')}
        />
      )}

      {open && !side && (
        <>
          <div
            className="dock-edge dock-edge-l"
            onPointerDown={(e) => sess.start(e, body.current)}
            onDoubleClick={sess.reset}
            title={t('拖动改宽度')}
          />
          <div
            className="dock-edge dock-edge-r"
            onPointerDown={(e) => sess.start(e, body.current)}
            onDoubleClick={sess.reset}
            title={t('拖动改宽度')}
          />
        </>
      )}

      {/* 便签刻度：贴在消息列右边缘那串刻痕，**宽度 0**，鼠标指上去浮出那一条，点一下钉住。
          **一条便签都没有的时候也摆着**（空着）：文件面板里会话区的右边缘总得有点东西，
          不然"这里有没有控制"全靠运气 —— 有刻痕才说明这儿是刻度带。 */}
      {/* 素版（Ebot）不摆刻度，也不摆打包台 —— 那两样都是装饰性的入口。 */}
      {!minimal && open && (
        <NoteGauge ref={gaugeRef} notes={notes} onHover={hoverNote} onPick={pickNote} />
      )}

      </div>
      </div>

      {/*
       * 模型卡在一次工具调用上等人回答 —— 问题表单。
       *
       * 跟下面那条「请用户点头」的老横条是两种东西：那个是审批（一句话 + 按钮，
       * 点了核心替插件跑一次工具）；这个是**问答**（一批题、翻页、单选选中即前进、
       * 能多选、能填自定义、能跳过），提交之后结构化答案顺 then 那条路回到提问方。
       * 所以先判 questions：有题目就走表单，没有才落到老横条。
       */}
      {ask && ask.questions && ask.questions.length > 0 && (
        <AskBar
          ask={{ text: ask.text, confirm: ask.confirm, cancel: ask.cancel, questions: ask.questions }}
          err={askErr}
          onSubmit={(answers: AskAnswerDraft[]) => {
            setAskErr('');
            void api.chat.askConfirm(panel.id, { answers }).then((r) => {
              if (!r?.ok && r?.error) setAskErr(r.error);
            });
          }}
          onCancel={() => {
            setAskErr('');
            // 右上角 ✕ —— 整张问卷作废（askCancel）。题内「跳过」不走这里
            void api.chat.askCancel(panel.id);
          }}
        />
      )}

      {/* 插件挂的请求：它自己按不下去这个按钮 —— 按下去等于把这一轮还没落盘的回复一起收掉 */}
      {ask && !(ask.questions && ask.questions.length > 0) && (
        <div className={`ask-bar${ask.text || askErr ? '' : ' is-bare'}`}>
          {/* 正文可能整个是空的（换档申请就是这样：只有按钮，不解释）—— 那种时候不要撑一块空行距 */}
          {(ask.text || askErr || autoLeft !== null) && (
            <div className="ask-bar-text">
              <span className="ask-bar-msg">{ask.text}</span>
              {/*
               * 到点自动接受的那一行：它只在**有时间限**的请求上出现（现在就是换档申请）。
               * 数字跟着主进程的到期时刻走，界面这一跳早一点晚一点都不影响真正动手的那一手。
               */}
              {autoLeft !== null && (
                <span className="ask-bar-auto">
                  {autoLeft > 0
                    ? t('{n} 秒后自动接受（不点也算答应）', { n: Math.max(1, Math.ceil(autoLeft / 1000)) })
                    : t('已到点，正在自动接受…')}
                </span>
              )}
              {askErr && <div className="ask-bar-err">{askErr}</div>}
            </div>
          )}
          <div className="ask-bar-btns">
            {/*
             * **不给它 disabled**：重启这个请求天生就是「面板正跑着的时候提出来的」，
             * 从前这里写 disabled={busy} —— 于是按钮永远是灰的，用户看到的就是「点不了」。
             * 真按下去了，主进程那一侧还有一道守卫会拦住并给出人话（见 chat:askConfirm），
             * 界面这层不该替他做这个判断。
             */}
            <button
              className="ask-bar-ok"
              onClick={() => {
                setAskErr('');
                void api.chat.askConfirm(panel.id).then((r) => {
                  if (!r?.ok && r?.error) setAskErr(r.error);
                });
              }}
            >
              {ask.confirm}
            </button>
            {/* 第三条路：现在正忙（别的会话还在跑），等整个软件都闲下来再自己动手。
                点了不是立刻做，是把它挂起来 —— 时机由主进程盯着。 */}
            {ask.defer && (
              <button
                className={`ask-bar-defer${ask.armed ? ' is-armed' : ''}`}
                disabled={Boolean(ask.armed)}
                title={t(ask.armed ? '已挂起' : '跑完自动重启')}
                onClick={() => {
                  setAskErr('');
                  void api.chat.askDefer(panel.id).then((r) => {
                    if (!r?.ok && r?.error) setAskErr(r.error);
                  });
                }}
              >
                {ask.armed ? t('已挂起，等全部会话结束') : ask.defer}
              </button>
            )}
            <button
              className="ask-bar-no"
              onClick={() => {
                setAskErr('');
                void api.chat.askCancel(panel.id);
              }}
            >
              {ask.cancel}
            </button>
          </div>
        </div>
      )}

      {resendError && <div className="composer-send-err" role="alert">{resendError}</div>}

      {/* 有问题卡片时它**占掉输入框这一格** —— 附着式卡片接管编辑器位置 */}
      {!hasQuestions && (
      <Composer
        panel={panel}
        hostKey={hostKey}
        busy={busy}
        send={(text, pics, checkpoint) => send(text, pics, { checkpoint })}
        sendTextOnly={typeof api.chat.sendTextOnly === 'function' && workspace !== undefined
          && (api.mode === 'main' || api.mode === 'floating')
          && !hostKey.startsWith('embedded:') && !hostKey.startsWith('widget:')
          ? text => send(text, [], { textOnly: true }) : undefined}
        queueUp={queueUp}
        steerNow={steerNow}
        queue={panel.outbox ?? []}
        restartArmed={restartArmed}
        inputRef={input}
        quotes={quotes}
        getQuotesNow={quoteMedia.getValue}
        quotesReady={quoteMedia.status === 'ready'}
        quotesReadyNow={quoteMedia.isReady}
        quotesUnavailable={quoteMedia.status === 'unavailable'}
        retryQuotes={quoteMedia.retry}
        onRemoveQuote={removeQuote}
        onClearQuotes={clearQuotes}
        onPutQuotes={putBackQuotes}
      />
      )}

      {/* 划词小浮窗：引用、复制、标记（高亮） */}
      {selectionPos && (
        <SelectionToolbar
          pos={selectionPos}
          onQuote={(txt) => {
            // 先清消息选区，焦点回到输入框后再清会重置文本光标。
            window.getSelection()?.removeAllRanges();
            addQuote({ type: 'text', content: txt });
            setSelectionPos(null);
          }}
          onCopy={(txt) => copyText(txt)}
          onHighlight={handleHighlight}
          onClose={() => setSelectionPos(current => current === selectionPos ? null : current)}
        />
      )}

      {/* 便签摊开的那张卡：挂在最外层（fixed），才不会被消息区的滚动裁掉。
          指一下浮出来的那种只读、不挡点击；**点住的**那张可以滚动、能选中文字 —— 内容长的时候要能看全。 */}
      {peek && !pinned && (
        <div className="note-pop" style={{ top: peek.top, left: peek.left }}>
          <NotePeek note={peek.note} />
        </div>
      )}
      {pinned && (
        <div
          ref={pinCard}
          className="note-pop is-pinned"
          style={{ top: pinned.top, left: pinned.left }}
          /* 键盘打开的那张卡要能接焦点：它是"读一条便签"的落点，内容长时还能滚。
             鼠标点开时不抢焦点（原来的手感不动），所以 tabIndex 只在键盘那一路上给。 */
          tabIndex={pinned.fromKeyboard ? -1 : undefined}
          role={pinned.fromKeyboard ? 'dialog' : undefined}
          aria-label={pinned.fromKeyboard ? t('便签：{s}', { s: pinned.note.text.replace(/\s+/g, ' ').slice(0, 60) }) : undefined}
          onKeyDown={
            pinned.fromKeyboard
              ? (e) => {
                  /* Escape 把这张卡收起来、焦点**回到刻度上** —— 用户是从轨道进来的。
                     这里没有输入框，不吃输入法；判据仍走 imeKeys，万一以后卡里长出编辑框也不至于漏。 */
                  if (imeOwnsKey(e, 0)) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeCard(true);
                  }
                }
              : undefined
          }
        >
          <button
            className="note-pop-close"
            onClick={() => closeCard(pinned.fromKeyboard === true)}
            title={t('收起')}
          >
            ×
          </button>
          <NotePeek note={pinned.note} />
        </div>
      )}
    </div>
  );
}

/** 一张便签的样子：我说的话，下面挂着它这一轮标出来的那几条 */
function NotePeek({ note }: { note: PanelNote }) {
  return (
    <>
      <div className="note-pop-meta">{t('你说的')} · {fmtTime(note.at)}</div>
      <div className="note-pop-text">{note.text}</div>
      {note.marks.length > 0 ? (
        <ul className="note-pop-marks">
          {note.marks.map((mk, i) => (
            <li key={i}>{mk}</li>
          ))}
        </ul>
      ) : (
        <div className="note-pop-none">{t('这一轮它还没标出什么')}</div>
      )}
    </>
  );
}

// ── 子智能体挂件 ──
interface SubAgentRecord {
  id: string;
  panelId?: string;
  title: string;
  status: 'running' | 'completed';
  startTime?: number;
  tokens?: string;
  duration?: string;
  summary?: string;
}

// ── 子智能体顶栏挂件 ──
interface SubRecord {
  id: string;
  panelId?: string;
  title: string;
  status: string;
  tokens?: string;
  duration?: string;
  summary?: string;
  targetPanelId?: string | null;
  taskId?: string;
  accepted?: boolean;
  canAccept?: boolean;
  /** 建单时刻 —— 列表里"新的在上"靠它，同一组内按它倒序 */
  at: number;
}

/**
 * 会话流中的子代理状态行提供进入隐藏工位的入口，可查看它们进行中的步骤。
 *
 * 取数与说法都在 `chat/subagents.ts` 那一份里（头栏那颗下拉也读同一份，
 * 两边口径必须一样，不然会出现"会话里说已完成、头栏里还挂着进行中"）。
 * 这个组件只负责画，行是外面传进来的。
 *
 * 点一行：先摆到**右侧栏**那一页（跟子代理插件同一个位置），挂不上才开浮窗。
 */
function SubAgentStrip({ panel, rows }: { panel: Panel; rows: SubRow[] }) {
  /**
   * 点过、确认那枚工位已经被回收的 target。
   *
   * 会话流里这一行是一颗按钮，没有地方挂 toast；点了打不开又什么都不变，
   * 用户看到的就是"点了没反应"。所以点失败就地把它标灰 + 换一句说明，
   * 至少让人知道**为什么**打不开，而不是以为界面卡了。
   */
  const [dead, setDead] = useState<string[]>([]);
  if (rows.length === 0) return null;

  const openIt = async (target: string, row?: SubRow) => {
    /*
     * `api.panel.patch` 返回 Promise，**同步 try/catch 接不住它的拒绝**
     * —— 那只会变成一条没人管的 unhandledRejection，界面上的样子就是"点了没反应"。
     *
     * 跟头栏那一路同一个判据：先看那枚工位还在不在。派单收工后工位会被 closePanel 掉，
     * 对着一个已经不在的面板加页签，patch 照样成功、界面照样多一页，点进去是空的。
     * withPanelTab 自己是幂等的（已挂着就只切过去），所以存在性判定放它前面。
     */
    const alive = await api.panel.body(target).catch(() => null);
    if (!alive) {
      /*
       * 会话流里这一行没有可挂提示的地方，所以不静默返回 ——
       * 用 alert 太粗暴，改成把这一行的状态就地标出来（见下面 used 标记）。
       */
      setDead((s) => (s.includes(target) ? s : [...s, target]));
      return;
    }
    let opened = false;
    try {
      opened = Boolean(await api.panel.patch(panel.id, withPanelTab(panel, target, row?.title)));
    } catch {
      opened = false;
    }
    if (!opened) {
      try {
        await api.panel.openFloat(target, { width: 560, height: 640 });
      } catch { /* 开不出来就算了：主进程那边已经没了这块面板 */ }
    }
  };

  return (
    <div className="subagent-strip">
      {rows.map((r) => {
        const gone = dead.includes(r.target);
        return (
          <button
            key={r.id}
            className={`subagent-chip${gone ? ' is-gone' : ''}`}
            onClick={() => openIt(r.target, r)}
            /*
             * 悬停时通过 rowPhrase 展示完整状态，列表本身仅显示简短状态词。
             */
            title={gone ? t('这枚工位的会话已经收工回收了') : `${rowPhrase(r)} · ${r.title} · ${agoOf(r.at)}`}
            aria-label={gone ? t('这枚工位的会话已经收工回收了') : rowPhrase(r)}
          >
            <span className="subagent-chip-head">
              <span className={`subagent-dot${gone ? '' : isBad(r.status) ? ' is-bad' : r.status === 'completed' ? ' is-done' : isLive(r.status) ? ' is-live' : ''}`} />
              <span className="subagent-chip-name">{r.name}</span>
              <span className="subagent-chip-state">{shortState(r.status, gone)}</span>
              <span className="subagent-chip-time">{agoOf(r.at)}</span>
            </span>
            {/*
              任务名称可区分使用同一预设的子代理。与代理名称相同时省略第二行。
            */}
            {r.task && r.task !== r.name && <span className="subagent-chip-task">{r.task}</span>}
          </button>
        );
      })}
    </div>
  );
}

function SubAgentHeader({ panelId, records }: { panelId: string; records?: readonly TaskRecord[] }) {
  const [legacy, setLegacy] = useState<{ panelId: string; workspace?: string; items: SubRecord[] } | null>(null);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const popRef = useRef<HTMLDivElement>(null);
  /** 弹层现在 portal 到 body 了：定位锚点是那颗按钮本体，不再是外层这圈 div */
  const btnRef = useRef<HTMLButtonElement>(null);
  /** 头栏只拿得到 panelId，但 withPanelTab 要那块面板本体（它读 sideTabs 现有几页） */
  const ws = useWorkspace();
  const workspace = ws?.workspace;
  const self = ws?.panels?.[panelId];

  // 新任务写入任务服务。这个文件只留存旧记录，进面板或切工作区时读取。
  useEffect(() => {
    if (!api.tasks) return;
    let alive = true;
    const load = async () => {
      let items: SubRecord[] = [];
      try {
        const text = await api.fs.read('.ensoul/state/subagents.json');
        items = text ? (JSON.parse(text).list || []).filter((x: SubRecord) => x.panelId === panelId) : [];
      } catch { /* 旧记录可能不存在 */ }
      if (alive) setLegacy(items.length > 0 ? { panelId, workspace, items } : null);
    };
    void load();
    return () => { alive = false; };
  }, [panelId, workspace]);

  const items = React.useMemo(() => {
    const oldItems = legacy?.panelId === panelId && legacy.workspace === workspace ? legacy.items : [];
    if (!records) return oldItems.slice(0, 100);
    const list: SubRecord[] = records.map((task) => {
      // 父任务的会话已结束、子任务还在跑时，列表和验收按钮都按进行中处理。
      const status = effectiveStatus(records, task);
      return {
        id: task.id, taskId: task.id,
        title: nameOfRow(task.title, task.text),
        status,
        targetPanelId: task.panelId, accepted: Boolean(task.acceptance),
        canAccept: task.originPanelId === panelId && status === 'completed' && !task.acceptance,
        tokens: task.tokens === undefined ? '' : `${task.tokens} tok`,
        duration: task.startedAt && task.endedAt ? `${((task.endedAt - task.startedAt) / 1000).toFixed(1)}秒` : '',
        summary: (task.error || task.result || '').slice(0, 500),
        at: Number(task.createdAt) || 0,
      };
    });
    return [...list, ...oldItems].slice(0, 100);
  }, [legacy, panelId, records, workspace]);

  /*
   * 外部点击由 AnchoredPopover 处理。弹层通过 portal 挂在 body 上，本地的
   * mousedown 监听若只检查 popRef，会将弹层内部误判为外部，并在 click
   * 派发前卸载弹层，导致菜单操作无法触发。
   */

  if (items.length === 0) return null;

  /*
   * 将已开启和已完成的任务分组，便于找到仍在运行的任务。
   *
   * 分组只依赖已有的 status 字段，不新造状态、不改任务数据结构。
   * 组内按建单时刻倒序（新的在上）—— at 缺省时排在后面，不抢先。
   */
  const live = items.filter((x) => x.status === 'queued' || x.status === 'running' || x.status === 'cancelling');
  const done = items.filter((x) => !live.includes(x));
  const byNewest = (a: SubRecord, b: SubRecord) => (b.at || 0) - (a.at || 0);
  live.sort(byNewest);
  done.sort(byNewest);

  /**
   * 一组：标题 + 它下面的行。组里一条都没有就整组不画。
   *
   * 分组要按组各画一遍 renderRow，所以得先有 renderRow 才能调 —— 这里用函数声明
   * 而不是箭头常量，就是为了不受定义顺序影响（两种写法在 TS 里都能过，但函数声明
   * 读起来更清楚"它俩是一对"）。
   */
  function section(label: string, rows: SubRecord[]) {
    if (rows.length === 0) return null;
    return (
      <>
        <div
          style={{
            padding: '6px 10px 2px',
            fontSize: '11px',
            color: 'var(--faint)',
            letterSpacing: '0.02em',
          }}
        >
          {t('{name} · {n}', { name: label, n: rows.length })}
        </div>
        {rows.map(renderRow)}
      </>
    );
  }

  /**
   * 一条任务记录画成一行。
   *
   */
  const renderRow = (sub: SubRecord) => (
    <div
      key={sub.id}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '8px 10px',
        borderRadius: '6px',
        cursor: 'pointer',
        transition: 'background 0.12s',
      }}
      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--tint-b)')}
      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
      onClick={async () => {
        /*
         * ==先别关弹层==。
         *
         * 原来是进来第一句就 `setOpen(false)`，而"打不开"的提示 `setNotice(...)`
         * 是画在弹层里面的 —— 弹层已经关了，那句提示一帧都显示不出来。
         * 用户看到的因此永远是"点了没有任何反应"，连为什么都不知道。
         *
         * 现在只有**真打开了**才关；打不开就留着，并把原因写在那一行下面。
         * 下面每个失败分支都要自己决定关不关。
         */
        /*
         * ==点一行先把它摆到旁边那一栏==，摆不上才开浮窗。
         *
         * 以前的顺序正好倒过来：直接 openFloat 开一扇独立窗口。用户看到的是
         * 「点一下，屏幕边上多出一块浮窗」，而他真正要的是"就在这块面板旁边，
         * 我看得见它做到哪一步"。侧栏才是那件事的原生位置（子代理插件本来
         * 就把它挂在那儿），所以先走侧栏。
         *
         * openFloat 退回第二选择：侧栏挂不上（patch 抛了、面板表里找不到自己）
         * 时才开窗 —— 至少还能看见，不至于点了没反应。
         *
         * ==这里的 catch 必须是 await 的那种==：`api.panel.patch` 返回的是 Promise，
         * 同步 try/catch 根本接不住它的拒绝（那只会变成一条没人管的 unhandledRejection）
         * —— 表现出来正是"点了任务行什么都不发生"。
         */
        if (sub.targetPanelId) {
          const target = String(sub.targetPanelId);
          /*
           * ==先确认那枚工位还在不在==。
           *
           * 派单插件收工之后会把一次性工位 `closePanel` 掉（见 dispatch 的 reapStations：
           * 任务结算后过了保留期就收），所以**旧任务的那块面板早就不在面板表里了**。
           *
           * 以前这里不查，直接调 patch 把侧栏加一页指向它 —— patch 本身是成功的
           * （它改的是本面板的 sideTabs，跟目标活没活着无关），于是 returned true、
           * 界面上多出一个页签、点进去是空的。用户看到的就是"能看，但打不开"。
           */
          const alive = await api.panel.body(target).catch(() => null);
          if (!alive) {
            // 弹层**留着**：这个原因得让人看见，不然就是"点了没反应"
            setNotice(t('这枚工位的会话已经收工回收了（任务结束后会清掉，不留档）'));
            return;
          }
          let opened = false;
          try {
            if (!self) throw new Error('no panel');
            opened = Boolean(await api.panel.patch(panelId, withPanelTab(self, target, sub.title)));
          } catch {
            opened = false;
          }
          if (!opened) {
            try {
              opened = await api.panel.openFloat(target, { width: 560, height: 640 });
            } catch {
              opened = false;
            }
          }
          if (opened) {
            setOpen(false);
            setNotice('');
          } else {
            setNotice(`${t('这块面板已经不在了')} · ${t('打不开')}`);
          }
          return;
        }
      }}
    >
      <div style={{ flex: 1, minWidth: 0, marginRight: '8px' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '3px',
          }}
        >
          <span
            style={{
              fontSize: '12px',
              fontWeight: 500,
              color: 'var(--text)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {sub.title}
          </span>
          <span style={{ fontSize: '11px', color: 'var(--faint)' }}>
            {sub.targetPanelId ? sub.tokens || t('用量未记录') : t('旧记录未验证')}
          </span>
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '11px',
            color: 'var(--dim)',
          }}
        >
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: '180px',
            }}
          >
            {!sub.targetPanelId ? t('无执行会话') : sub.accepted ? t('验收通过') : ({ queued: t('已入队'), running: t('执行中'), cancelling: t('正在停止'), cancelled: t('已取消'), stopped: t('已停止'), completed: t('会话结束 · 待验收'), failed: t('失败'), interrupted: t('执行中断') } as Record<string, string>)[sub.status] || sub.status}
            {sub.summary ? ` · ${sub.summary}` : ''}
          </span>
          <span style={{ color: 'var(--faint)' }} title={sub.duration || undefined}>{agoOf(sub.at) || sub.duration}</span>
        </div>
        {sub.taskId && <div style={{ marginTop: 4, display: 'flex', gap: 6 }} onClick={(event) => event.stopPropagation()}>
          {['queued', 'running'].includes(sub.status) && <button onClick={async () => {
            try {
              const result = await api.tasks.cancel(sub.taskId!, panelId);
              setNotice(result.ok ? '' : result.error || t('取消失败'));
            } catch (error) { setNotice(String(error)); }
          }}>{t('取消任务')}</button>}
          {sub.canAccept && <button onClick={async () => {
            try {
              const result = await api.tasks.accept(sub.taskId!, panelId);
              setNotice(result.ok ? '' : result.error || t('验收未确认'));
            } catch (error) { setNotice(String(error)); }
          }}>{t('确认验收')}</button>}
        </div>}
      </div>
      <span style={{ color: 'var(--faint)', fontSize: '13px' }}>›</span>
    </div>
  );

  return (
    <div
      ref={popRef}
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        marginLeft: '12px',
        zIndex: 50,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        ref={btnRef}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '5px',
          background: open ? 'var(--tint-b)' : 'var(--tint-a)',
          border: '1px solid var(--line-soft)',
          color: open ? 'var(--text)' : 'var(--dim)',
          fontSize: '12px',
          padding: '2px 8px',
          borderRadius: '5px',
          cursor: 'pointer',
          outline: 'none',
          transition: 'all 0.15s',
        }}
        onClick={() => setOpen((v) => !v)}
        title={t('查看任务状态与会话')}
      >
        <span>{t('{n} 个任务', { n: items.length })}</span>
        <span
          style={{
            fontSize: '9px',
            transform: open ? 'rotate(180deg)' : 'none',
            transition: 'transform 0.15s',
          }}
        >
          ▾
        </span>
      </button>

      {open && (
        /*
         * ==弹层必须 portal 到 body，不能就地 absolute==。
         *
         * `.dock-head` 自带 `overflow: hidden`（那一条
         * 是有意留的：头栏是一行、排不下就裁尾，不许把字竖过来或把整行撑高）。
         * 就地 absolute 的浮层高出去多少就被裁掉多少，于是屏幕上只剩顶端
         * 七八像素的一条缝，看着跟"点了没反应"一模一样。
         *
         * AnchoredPopover 就是仓库里为这件事写好的那个：portal 到 body，
         * 不受任何祖先裁剪、也不吃面板那层 zoom，自带跟随与点外关闭。
         */
        <AnchoredPopover
          anchor={btnRef}
          className="task-pop"
          width={320}
          onClose={() => setOpen(false)}
        >
          {section(t('已开启'), live)}
          {section(t('已完成'), done)}
          {notice && <div style={{ padding: 8, color: 'var(--dim)', fontSize: 12 }}>{notice}</div>}
        </AnchoredPopover>
      )}
    </div>
  );
}
