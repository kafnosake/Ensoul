import { t } from '../../../shared/i18n';
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { OutboxItem, Panel, PanelMode } from '../../../shared/types';
import { WORK_MODES } from '../../../shared/types';
import { formatFileReference } from '../../../shared/chat-references';
import { api, type ChatSubmitReceipt } from '../../core/api';
import { DRAFT_READ_TIMEOUT_MS, type ChatDraftContent, type ChatSubmitDraft } from '../../../shared/chat-draft';
import { useWorkspace } from '../../core/useWorkspace';
import { IconDatabase, IconClock, IconQuote, IconSend, IconStop } from '../../ui/icons';
import { FileRefPicker } from '../FileRefPicker';
import { MentionPicker } from '../MentionPicker';
import { panelCandidates, agentCandidates } from '../mention-filter';
import { caretRef, mentionPickerAction } from './mention-trigger';
import { ModelList } from '../ModelList';
import { Outbox } from './Outbox';
import { DraftImageStrip } from './DraftImageStrip';
import { readDraft, readFailedSubmit, watchFailedSubmits, watchClosingDraft, writeDraft, writeFailedSubmit } from './drafts';
import { beginDraftWrite, draftTextareaValue, mapDraftSelection, observeDraftText, settleDraftWrite, type DraftCheckpoint, type DraftSelection } from './draftSync';
import { putDraft, putQuotes, takeDraft, titleFor, targetBeside } from './transfer';
import { isMissingDraftHandler, useDraftMedia } from './useDraftMedia';
import { useComposerModel } from './useComposerModel';
import { ComposerModelSettings } from './ComposerModelSettings';
import { planHandoffBack, mergeHandoffBack } from './handoffRestore';
import { planSubmitFail, type SubmitTicket } from './submitRestore';
import { shotUrl, fmtTokens } from './format';
import { errText } from './outboxEdit';
import { startReads, settleReads, handoffRead, readsNow, watchReads } from './attach-gate';
import {
  ANNOT_GO,
  ANNOT_REQ,
  annotGen,
  annotOf,
  claimAnnot,
  doneAnnot,
  enterAnnotDraft,
  leaveAnnotDraft,
  readyAnnot,
  type AnnotRequest,
} from './annot-drop';
import { imeOwnsKey, isImeComposing } from './imeKeys';
import type { ChatQuote } from './types';

function mergeRejectedDraft(current: ChatDraftContent, rejected: ChatDraftContent): ChatDraftContent {
  const draft = current.draft && rejected.draft && current.draft !== rejected.draft
    ? current.draft + '\n\n' + rejected.draft
    : current.draft || rejected.draft;
  return {
    draft,
    shots: [...new Set([...current.shots, ...rejected.shots])],
    quoted: [...current.quoted, ...rejected.quoted.filter(quote => !current.quoted.some(item => item.id === quote.id))],
  };
}

/**
 * 一份本地 / 剪贴板文件读成 data URL。读不动给空串 —— 一张图读失败不许把整批拖死
 * （调用方把空串当成"读不出来"，照样给用户一句提示，不静默丢）。
 *
 * 为什么放在文件级而不是组件里：它不碰任何状态，粘贴与拖入两边共用同一个实现。
 */
function readAsDataUrl(f: File): Promise<string> {
  return new Promise((res) => {
    const r = new FileReader();
    const done = (value: string) => {
      clearTimeout(timer);
      res(value);
    };
    const timer = setTimeout(() => {
      r.abort();
      done('');
    }, DRAFT_READ_TIMEOUT_MS);
    r.onload = () => done(String(r.result || ''));
    r.onerror = r.onabort = () => done('');
    try {
      r.readAsDataURL(f);
    } catch {
      done('');
    }
  });
}

/**
 * 附件的大小门槛 —— **粘贴和拖入共用这一条**，也只有这一条。
 *
 * 单张 20 MB：data URL 大约是原文件的 1.33 倍，而它整段躺在 React state 里
 * （见 drafts.ts 那句"图只留内存"），再大就是拿内存换用户的一次手滑。
 *
 * **不设张数上限**：仓库里原先就没有这一条（粘贴一直是来几张收几张），
 * 这里凭空加一个数就等于改了粘贴的老行为（要求写的是"行为保持不变"）。
 * 要防的是"一张 200MB 的图悄悄躺在输入框里没人知道"，那由字节门槛拦。
 */
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;

/** 盾牌 —— 权限那一格用。icons.tsx 里没有，就地画一个，免得为它动公共图标表 */
const IconShield = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3z" />
  </svg>
);

/** 排队 —— icons.tsx 里没有，就地画一个，免得为它动公共图标表 */
const IconQueue = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M4 7h11M4 12h11M4 17h7" />
    <path d="M18 13v6M15 16h6" />
  </svg>
);

/**
 * 搬运 —— 一枚带加号的气泡：把这框里**还没发出去**的东西整份递到一块新面板。
 *
 * 画成气泡是故意的：它表达的是"这段话要挪个地方接着写"，不是"再复制一份"，
 * 也不是"发出去"。加号在气泡里 = 落到一个新会话。
 */
const IconHandoff = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4h-.5A1.5 1.5 0 0 1 4 13.5z" />
    <path d="M12 7.5v5M9.5 10h5" />
  </svg>
);

/**
 * 输入区：文本框 + 一条工具栏。
 *   · 敲 `#` 列出**此刻开着**的面板，挑一块插成 `#面板:「标题」`（让模型知道你指的是哪块）
 *   · 敲 `@` 列出**编制里的部门 + 分身预设**，挑一个插成 `@部门:「名字」`（这活交给谁干）
 *   · 左边「＋」引用工作区文件（插 `@路径`，发出去时带上文件内容）
 *   · 中间是**权限**：这一步会不会越出工作区，发出去之前就看得见
 *   · 右边**模型选择**就贴在输入框上（这个窗口用哪个模型，一眼看到、随手能换）
 *   · 最右是发送/停止
 *
 * 草稿、待发的图、是否在跑属于"这一轮要发出去的东西"，由 ChatDock 拿着
 * （发完要清空、要滚到最新一条，都在那边）；模型选择、权限菜单、文件选择器
 * 只是这个输入区自己的开合，就留在这里。
 */
export function Composer({
  panel,
  hostKey,
  busy,
  send,
  sendTextOnly,
  queueUp,
  steerNow,
  queue,
  restartArmed,
  inputRef,
  quotes,
  getQuotesNow,
  quotesReady = true,
  quotesReadyNow,
  quotesUnavailable = false,
  retryQuotes,
  onRemoveQuote,
  onClearQuotes,
  onPutQuotes,
}: {
  panel: Panel;
  hostKey: string;
  busy: boolean;
  /** 发送。**回执要看**：没发出去时把字还给输入框（见 doSend） */
  send(text: string, pics: string[], checkpoint?: ChatSubmitDraft): Promise<ChatSubmitReceipt>;
  sendTextOnly?(text: string): Promise<ChatSubmitReceipt>;
  /** 排队：不打断这一轮，跑完自动接着发 */
  queueUp(text: string, pics: string[], checkpoint?: ChatSubmitDraft): Promise<ChatSubmitReceipt>;
  /** 插话：送进此刻正在跑的那一轮。`stale` = 你要插的那一轮在你按下之后已经结束了 */
  steerNow(text: string, pics: string[], checkpoint?: ChatSubmitDraft): Promise<ChatSubmitReceipt & { stale?: boolean }>;
  /** 面板上那些还没发出去的话（队列条要画它） */
  queue: OutboxItem[];
  /** 全局挂着"等全部会话结束就重启"：回车一律转成排队，想现在发就得插队 */
  restartArmed?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement>;
  quotes?: ChatQuote[];
  getQuotesNow?(): ChatQuote[];
  quotesReady?: boolean;
  quotesReadyNow?(): boolean;
  quotesUnavailable?: boolean;
  retryQuotes?(): void;
  onRemoveQuote?: (id: string) => void;
  onClearQuotes?: () => void;
  /**
   * 把**没发出去的那一份里的引用**摆回框上（失败还原用）。
   *
   * 为什么要有：引用列表住在 ChatDock（提交那一刻就被清掉了），这一层只有显示权 ——
   * 失败时要把"这一份完整的输入"还回去，引用必须一起还，否则用户看到的是
   * "字回来了、引用没了"。判定（列表空着才摆）收在 ChatDock 那一侧，跟插话失败
   * 还原引用是同一个规矩。
   */
  onPutQuotes?: (lost: ChatQuote[]) => void;
}) {
  const ws = useWorkspace();
  const localRef = useRef<HTMLTextAreaElement>(null);
  const actualRef = inputRef ?? localRef;
  const inputWasFocused = useRef(false);
  const isComposingRef = useRef(false);
  const imeEndedRef = useRef(0);
  const [draft, setDraftValue] = useState(() => readDraft(panel.id)?.draft ?? panel.draft ?? '');
  const draftRevision = useRef(0);
  const setDraft = React.useCallback((text: string) => {
    draftRevision.current++;
    setDraftValue(text);
  }, []);
  // 浏览器管理正在组词的文字，只把已经确认的内容记入草稿。
  const [compositionBase, setCompositionBase] = useState<string | null>(null);
  const committedDraft = compositionBase ?? draft;
  const refreshHasDraft = committedDraft !== (panel.draft ?? '') &&
    draftTextareaValue(committedDraft) !== draftTextareaValue(panel.draft ?? '');
  // 保存回执和工作区广播独立到达，切标签后仍要保留同步进度。
  const draftSync = useRef<DraftCheckpoint>(readDraft(panel.id)?.sync ?? {
    observed: panel.draft ?? '',
    saved: panel.draft ?? '',
  }).current;
  useLayoutEffect(() => {
    const input = actualRef.current;
    const saved = draftSync.selection;
    inputWasFocused.current = input !== null && input.ownerDocument.activeElement === input;
    // 切标签会重建输入框。只把选区还给对应的正文，焦点留在选中的标签。
    if (input && saved && saved.value === input.value) {
      const { start, end, direction } = saved.range;
      input.setSelectionRange(start, end, direction);
      inputWasFocused.current = true;
    }
  }, [panel.id, actualRef, draftSync]);
  /** 上一次发送为什么没成功（成功就清掉）—— 不说话就等于又把用户的字吞了 */
  const [sendErr, setSendErr] = useState('');
  /**
   * 上一个**没加进来的附件**为什么被拒（粘进来的、拖进来的都走这一条）。
   *
   * 为什么必须有：拖进来一张 pdf / 一张 30MB 的图，从前是"什么都不发生"——
   * 光标明明显示成可接收，落下却没有反应，用户只能猜"是不是不支持拖"。
   * 提示通道跟"没发出去"共用输入框底下那一条（本仓既有的写法，没有 toast 体系），
   * 颜色也一样：这两件事同属"你刚做的那一下没成功"。
   */
  const [attachErr, setAttachErr] = useState('');
  /**
   * 还有几张贴图**正在读**（0 = 没有）。
   *
   * 这是 attach-gate 那份真值的**镜像**，只用于显示和按钮禁用态 ——
   * 提交前的判据一律走 `readsNow(panel.id)`（同步读真值）：React 的 state 这一帧
   * 可能还没刷新，拿它当判据正好会漏掉「刚拖进来、立刻按回车」那一下，也就是本单要修的那件事。
   */
  const [localReading, setLocalReading] = useState(0);
  const [sharedReading, setSharedReading] = useState<number | 'loading' | 'unavailable'>('loading');
  const [readAttempt, setReadAttempt] = useState(0);
  const sharedReadCount = useRef<number | null>(null);
  const reading = Math.max(localReading, typeof sharedReading === 'number' ? sharedReading : 0);
  /**
   * "刚才那一下被读取闸挡下了"的那一句。
   *
   * 为什么不并进 sendErr：sendErr 是"没发出去"的说法（发送失败那条回路会还原草稿）。
   * 这里是"还没发出去"—— 图读完它就该自己消失，不该像一个错误那样一直挂着等人点掉。
   */
  const [readHint, setReadHint] = useState('');
  /** 读完了就把那句话撤掉 —— 它说的是"还没发出去"，不是"出错了" */
  useEffect(() => {
    if (reading <= 0) setReadHint('');
  }, [reading]);
  useEffect(() => {
    const generation = enterAnnotDraft(panel.id);
    return () => leaveAnnotDraft(panel.id, generation);
  }, [panel.id]);

  const deferredDraft = useRef<string | null>(null);
  const [pendingIncoming, setPendingIncoming] = useState<string | null>(null);
  const incomingSelection = useRef<{ input: HTMLTextAreaElement; draft: string; value: string; range: DraftSelection } | null>(null);
  const lastDraft = useRef(committedDraft);
  useLayoutEffect(() => { lastDraft.current = committedDraft; }, [committedDraft]);

  const applyIncomingDraft = (incoming: string) => {
    const input = actualRef.current;
    const local = input?.value ?? draftTextareaValue(draft);
    const value = draftTextareaValue(incoming);
    if (value !== local && (local !== draftTextareaValue(draftSync.saved) || draftSync.latestWrite)) return;
    draftSync.saved = incoming;
    lastDraft.current = incoming;
    if (value === local) return;
    if (input && inputWasFocused.current) {
      const range = mapDraftSelection(local, value, {
        start: input.selectionStart,
        end: input.selectionEnd,
        direction: input.selectionDirection,
      });
      incomingSelection.current = { input, draft: incoming, value, range };
    }
    setDraft(incoming);
  };

  useEffect(() => {
    const incoming = panel.draft ?? '';
    const updatedAt = draftSync.updatedAt;
    if (updatedAt !== undefined && panel.updatedAt < updatedAt) return;

    const receive = () => {
      if (Number.isFinite(panel.updatedAt)) draftSync.updatedAt = panel.updatedAt;
      if (!observeDraftText(draftSync, incoming)) return;
      // 选词时记下已经通过版本检查的新稿，等最终文字到手再判断本地有没有改动。
      if (isComposingRef.current) {
        deferredDraft.current = incoming;
        return;
      }
      deferredDraft.current = null;
      setPendingIncoming(incoming);
    };
    // 同一毫秒内的写入没有先后标记。只有正文冲突时才读一次当前快照。
    if (updatedAt !== undefined && panel.updatedAt === updatedAt && incoming !== draftSync.observed) {
      let active = true;
      void api.workspace.get().then(ws => {
        const current = ws?.panels[panel.id];
        if (active && draftSync.updatedAt === updatedAt && current && (current.draft ?? '') === incoming) receive();
      }, () => {});
      return () => { active = false; };
    }
    receive();
  }, [panel.id, panel.draft, panel.updatedAt, draftSync]);

  useEffect(() => {
    if (compositionBase !== null || isComposingRef.current) return;
    const incoming = deferredDraft.current;
    deferredDraft.current = null;
    if (incoming !== null && incoming === draftSync.observed) setPendingIncoming(incoming);
  }, [compositionBase, draftSync]);

  useLayoutEffect(() => {
    if (pendingIncoming === null) return;
    setPendingIncoming(null);
    if (pendingIncoming !== draftSync.observed) return;
    if (isComposingRef.current) {
      deferredDraft.current = pendingIncoming;
      return;
    }
    // 核验和 React 提交之间仍可能移动光标或开始组词。在真正换值前才读取选区，
    // layout 内的状态更新会在下一次绘制前提交。
    applyIncomingDraft(pendingIncoming);
  }, [pendingIncoming, draftSync, actualRef]);

  const shotMedia = useDraftMedia(panel.id, 'shots', () => readDraft(panel.id)?.shots ?? [], hostKey, {
    workspace: ws?.workspace, createdAt: panel.createdAt,
  });
  const { value: shots, setValue: setShots, takeReads } = shotMedia;
  const [readBridgeMissing, setReadBridgeMissing] = useState(false);
  const sharedReads = !shotMedia.localOnly && !readBridgeMissing
    && Boolean(api.chat.startDraftRead && api.chat.finishDraftRead && api.chat.getDraftReads && api.chat.onDraftReadsChanged);
  useLayoutEffect(() => watchReads(panel.id, (count, ready) => {
    const added = ready.flatMap(read => read.shots);
    if (added.length) setShots(previous => [...previous, ...added]);
    if (ready.length) setAttachErr(ready.map(read => read.error).filter(Boolean).join(' '));
    setLocalReading(count);
  }), [panel.id, setShots]);
  useLayoutEffect(() => {
    sharedReadCount.current = null;
    setSharedReading('loading');
    if (!sharedReads || shotMedia.status !== 'ready') return;
    let request = 0;
    const unavailable = () => {
      sharedReadCount.current = null;
      setSharedReading('unavailable');
    };
    const load = () => {
      const next = ++request;
      void api.chat.getDraftReads!(panel.id).then((state) => {
        if (next !== request) return;
        if (!state) {
          unavailable();
          return;
        }
        const count = state.pending + state.ready.reduce((n, read) => n + Math.max(1, read.shots.length), 0);
        sharedReadCount.current = count;
        setSharedReading(count);
        const added = takeReads(state.ready);
        if (added.length) setAttachErr(added.map(read => read.error).filter(Boolean).join(' '));
      }, (error: unknown) => {
        if (next !== request) return;
        if (isMissingDraftHandler(error, 'chat:getDraftReads')) setReadBridgeMissing(true);
        else unavailable();
      });
    };
    const off = api.chat.onDraftReadsChanged!(({ panelId }) => { if (panelId === panel.id) load(); });
    load();
    return () => { request += 1; off(); };
  }, [panel.id, hostKey, sharedReads, shotMedia.status, takeReads, readAttempt]);
  const mediaReady = shotMedia.status === 'ready' && quotesReady && (!sharedReads || typeof sharedReading === 'number');
  const mediaUnavailable = shotMedia.status === 'unavailable' || quotesUnavailable || (sharedReads && sharedReading === 'unavailable');
  const retryMedia = () => {
    shotMedia.retry();
    retryQuotes?.();
    if (sharedReads && sharedReading === 'unavailable') setReadAttempt(attempt => attempt + 1);
  };
  const textOnlySession = React.useMemo(() => ({ active: false, pending: false }),
    [panel.id, panel.createdAt, hostKey, ws?.workspace]);
  const [textOnlySending, setTextOnlySending] = useState(false);
  useLayoutEffect(() => {
    textOnlySession.active = true;
    setTextOnlySending(false);
    return () => { textOnlySession.active = false; };
  }, [textOnlySession]);

  const removeShot = (index: number) => {
    const image = shots[index];
    // 接管可能在本次新增图片前面补上旧照片，删除按图片和从末尾数的次数重放。
    const occurrence = shots.slice(index + 1).filter(item => item === image).length;
    setShots((all) => {
      let remaining = occurrence;
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i] === image && remaining-- === 0) return all.filter((_, at) => at !== i);
      }
      return all;
    });
  };

  /**
   * 粘贴、拖入和文件选择共用格式和大小校验。读图前先登记批次，切换面板也能交接结果。
   */
  const addImageFiles = async (files: ArrayLike<File>, rejectionLabel: string): Promise<void> => {
    const list = Array.from(files);
    if (!list.length) return;
    /** 被拒的每一句都记下来，最后拼成一条（一次拖十张时不刷十行） */
    const rejects: string[] = [];
    const picked: File[] = [];
    for (const f of list) {
      const name = f.name || t('未命名文件');
      if (!f.type || !f.type.startsWith('image/')) {
        rejects.push(t('“{name}”不是图片 —— 只接 PNG / JPG / WebP 这类图。', { name }));
        continue;
      }
      if (f.size > MAX_ATTACH_BYTES) {
        rejects.push(
          t('“{name}”太大了（{mb} MB），单张最多 {max} MB。', {
            name,
            mb: (f.size / 1024 / 1024).toFixed(1),
            max: MAX_ATTACH_BYTES / 1024 / 1024,
          }),
        );
        continue;
      }
      picked.push(f);
    }

    /*
     * 登记在**发起读取之前**：从这里到下面的 await 结束之间，输入框一直是
     * "在读"状态 —— 这段时间里按回车 / 点排队 / 点插话，都会被闸挡下来。
     * 验过格式的那几张才算（被拒的那些根本不会被读，不该占用额度）。
     */
    const batch = startReads(panel.id, picked.length);
    const id = batch && sharedReads ? crypto.randomUUID() : null;
    const registered = id ? api.chat.startDraftRead!(panel.id, id, picked.length).catch((error: unknown) => {
      // 登记可能已经成功，稍后用同一批次交接，让主进程确认。
      if (!isMissingDraftHandler(error, 'chat:startDraftRead')) return 'unconfirmed' as const;
      setReadBridgeMissing(true);
      return 'local' as const;
    }) : 'local';
    const shots = (await Promise.all(picked.map(readAsDataUrl))).filter(Boolean);
    const failed = picked.length - shots.length;
    if (failed) rejects.push(t('有 {n} 张图读不出来（格式不认？），没加进来。', { n: failed }));
    const error = rejects.length
      ? rejectionLabel + rejects.join(' ')
      : '';
    if (!batch) {
      setAttachErr(error);
      return;
    }
    const registration = await registered;
    if (!id || registration === 'local') {
      settleReads(batch, { shots, error });
      return;
    }
    if (!registration) {
      settleReads(batch, { shots: [], error: t('图片读取已中断，请重新添加。') });
      return;
    }
    await handoffRead(batch, { shots, error },
      result => api.chat.finishDraftRead!(panel.id, id, result.shots, result.error),
      t('未能确认图片已加入草稿。请检查附件后再发送。'));
  };

  /**
   * 别处往这个输入框里塞图（元素标记的截图、看图层合成的标注图都走这条路）。
   *
   * 为什么不从外面直接 setShots：它在组件内部，外面没有那个 setter。
   * 而 shots 只活在这一层，所以只能让它自己来接 —— 自定义事件是这里最轻的一根线
   * （不新增 IPC、不改 props 链、也不把 Composer 变成受控组件）。
   *
   * 一条就够：看图层住在**发起它的那块面板**里，它看得见时这块 Composer 必然挂载着。
   */
  useEffect(() => {
    const onPut = (ev: Event) => {
      const d = (ev as CustomEvent<{ panelId: string; url: string }>).detail;
      if (!d || d.panelId !== panel.id || !d.url) return;
      setShots((all) => [...all, d.url]);
    };
    window.addEventListener('ensoul:composer-shot', onPut);
    return () => window.removeEventListener('ensoul:composer-shot', onPut);
  }, [panel.id, setShots]);

  /**
   * 「应用到对话」那次**原子提交**里，图这一半归这里（说明那一半在 ChatDock）。
   *
   * 从前这里是又一条独立的 fire-and-forget 线：谁都没回答"收下了没有"，于是
   * 看图器那句「已合成一张带批注的图，填进输入框等你确认」可以是空话 ——
   * 只进了字、或两样都落进早就换掉的那份草稿，提示一模一样。
   *
   * 现在的三步：先报到（我这一半**能不能**写）→ 两侧都就位才放行落笔 → 落完回 ack。
   * 判据与登记表都在 annot-drop.ts。这里只负责讲实话：写不进去就当场说，不静默丢。
   */
  useEffect(() => {
    const onReq = (ev: Event) => {
      const req = (ev as CustomEvent<AnnotRequest>).detail;
      if (!req || req.panelId !== panel.id) return;
      /**
       * 还在读刚拖进来的图就不收：那批读取一结算就会 setShots，两条各写一次会互相盖掉
       * （attach-gate 那一份就是为这个存在的）。拒收必须当场报到，静默丢就是原缺陷的样子。
       */
      const refusal = readsNow(panel.id) > 0 ? t('输入框还在读刚要加进来的图，这一份先没接') : '';
      readyAnnot(req, 'image', refusal);
    };
    const onGo = (ev: Event) => {
      const d = (ev as CustomEvent<{ opId: string; panelId: string }>).detail;
      const req = annotOf(d?.opId);
      if (!req || req.panelId !== panel.id || !req.url) return;
      // 落笔前再对一次号：合成的这几百毫秒里草稿换了就是换了，不许写进新的那份
      if (annotGen(panel.id) !== req.gen) {
        doneAnnot(req.opId, 'image', 'stale');
        return;
      }
      // 领不到落笔权 = 这一半已经写过一次（go 重放）→ 安静丢掉，不算失败
      if (!claimAnnot(req.opId, 'image')) return;
      setShots((all) => [...all, req.url!]);
      doneAnnot(req.opId, 'image');
    };
    window.addEventListener(ANNOT_REQ, onReq);
    window.addEventListener(ANNOT_GO, onGo);
    return () => {
      window.removeEventListener(ANNOT_REQ, onReq);
      window.removeEventListener(ANNOT_GO, onGo);
    };
  }, [panel.id, setShots]);

  /**
   * 接件：别的会话把一整份输入**搬**到这一块来（见 Composer 的 doHandoff）。
   *
   * 两条路都要铺，因为新面板挂得比回执快也慢：
   *   · 挂载时先自己去匣子里取一次（面板挂得早，事件还没派过来）；
   *   · 再听 `ensoul:composer-handoff`（面板挂得晚，事件已经派过了）。
   * 取件是取走即删，谁先跑到都只有一份，不会挂上两遍。
   *
   * 只认写着自己 id 的那一条：所有输入框都在收同一个窗口事件，
   * 不加这个判断就每块面板都会抢着收一份。
   */
  useEffect(() => {
    const take = () => {
      const got = takeDraft(panel.id);
      if (!got) return;
      setDraft(got.draft);
      setShots(got.shots);
      // 光标落到末尾：接着就能往下写
      setTimeout(() => {
        const ta = actualRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(got.draft.length, got.draft.length);
      }, 0);
    };
    take();
    const onHandoff = (ev: Event) => {
      const d = (ev as CustomEvent<{ panelId: string }>).detail;
      if (!d || d.panelId !== panel.id) return;
      take();
    };
    window.addEventListener('ensoul:composer-handoff', onHandoff);
    return () => window.removeEventListener('ensoul:composer-handoff', onHandoff);
    // actualRef / setDraft 都是这一层自己的东西，不随 props 变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.id, setShots]);

  const replaceDraftRange = (input: HTMLTextAreaElement, start: number, end: number, text: string) => {
    const before = input.value;
    input.focus({ preventScroll: true });
    input.setSelectionRange(start, end);
    // Chromium 的编辑命令会记入原生撤销栈。其他宿主可直接替换选区。
    const doc = input.ownerDocument;
    const inserted = doc.activeElement === input && doc.execCommand?.('insertText', false, text);
    if (!inserted && input.value === before) input.setRangeText(text, start, end, 'end');
    setDraft(input.value);
  };

  const insertionPoint = (input: HTMLTextAreaElement) => {
    if (!inputWasFocused.current) return input.value.length;
    return input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd;
  };

  const acceptsDrop = (e: React.DragEvent) => {
    const target = e.target;
    if (!(target instanceof Element) || !e.currentTarget.contains(target)) return false;
    if (target !== actualRef.current && target.closest('textarea, input, [contenteditable]:not([contenteditable="false"])')) return false;
    const { types } = e.dataTransfer;
    // 文字落在正文上时由浏览器按鼠标落点编辑，保留拖动选区和撤销的原生行为。
    return types.includes('Files')
      || (target !== actualRef.current && types.includes('text/plain'));
  };

  const onComposerDrop = (e: React.DragEvent) => {
    if (!acceptsDrop(e)) return;
    e.preventDefault();
    const data = e.dataTransfer;
    if (data.files.length) {
      void addImageFiles(data.files, t('拖进来的文件没加进附件：'));
    } else {
      const input = actualRef.current;
      const text = data.getData('text/plain');
      if (input && text) {
        const pos = insertionPoint(input);
        replaceDraftRange(input, pos, pos, text);
      }
    }
  };

  const hasContent = Boolean(draft.trim() || shots.length || (quotes && quotes.length));

  useLayoutEffect(() => {
    if (panel.privacy || (api.mode !== 'main' && api.mode !== 'floating')
      || hostKey.startsWith('embedded:') || hostKey.startsWith('widget:')) return;
    return watchClosingDraft(panel.id, () => {
      const text = (isComposingRef.current ? undefined : actualRef.current?.value) ?? lastDraft.current;
      lastDraft.current = text;
      return text;
    });
  }, [panel.id, panel.privacy, hostKey]);
  /**
   * 框里**此刻**的字和图（同步真值）。
   *
   * 为什么要多这一份：搬运那条路 `await` 之后拿到的 draft/shots 是**发起那一刻**
   * 的闭包快照 —— 请求挂了几秒、用户在这期间打了新字，闭包里还是空的，
   * 拿它判断"要不要把旧稿盖回去"必然判错，一盖就把新输入吞了。
   *
   * 用 **layout** effect 换账（跟渲染同一次提交落地）：普通 passive effect 是
   * 排在绘制之后跑的，而 IPC 回执是宏任务 —— 两者抢起来就可能出现"用户刚敲的字
   * 还没记进 liveBox、失败回执已经到了"，那一刻判定就会看成空框。
   */
  const liveBox = useRef({ draft, shots });
  useLayoutEffect(() => {
    liveBox.current = { draft, shots };
  }, [draft, shots]);
  const saveDraft = (text: string) => {
    const write = beginDraftWrite(draftSync, text);
    if (!write) return;
    void Promise.resolve(api.panel.patch(panel.id, { draft: text })).then((saved) => {
      const current = readDraft(panel.id);
      settleDraftWrite(draftSync, write, current?.sync === draftSync ? saved : null);
    }, () => settleDraftWrite(draftSync, write));
  };
  useEffect(() => {
    const cachedShots = shotMedia.status === 'ready' ? shots : readDraft(panel.id)?.shots ?? [];
    writeDraft(panel.id, { draft: committedDraft, shots: cachedShots }, draftSync);
    const timer = setTimeout(() => saveDraft(committedDraft), 1500);
    return () => clearTimeout(timer);
  }, [panel.id, committedDraft, shots, shotMedia.status]);

  useEffect(() => () => saveDraft(lastDraft.current), [panel.id]);

  const insertRef = (path: string) => {
    const input = actualRef.current;
    if (!input) return;
    const pos = insertionPoint(input);
    const leftSpace = pos > 0 && !/\s/.test(input.value[pos - 1]) ? ' ' : '';
    const end = input.value[pos] === ' ' ? pos + 1 : pos;
    replaceDraftRange(input, pos, end, leftSpace + formatFileReference(path) + ' ');
  };

  /**
   * 发不出去时**把字还回来** —— 这一条是这个输入框的底线。
   *
   * 从前这里是「先清空、再 void send(...)」：主进程那边一句 {ok:false} 回来，
   * 界面完全不知道，用户看到的就是「回车按下去，字没了，也没发出去」。
   * 清空是乐观操作（发送中不该让字还占着框），所以还原的责任就在这同一处。
   */
  const restoreDraft = (text: string, pics: string[], error?: string) => {
    setDraft(text);
    setShots(pics);
    setSendErr(error || t('没发出去'));
  };

  /**
   * 一次提交的**序号账**（提交时 +1）。回执回来时拿它判"这趟还算不算数"：
   * 更晚的一次提交已经在等回执（`submitSeq.current > ticket.seq`）→ 框此刻归那一趟，
   * 这一次失败一律不碰框（判据与结局收在 submitRestore.ts，能被 node 直接单测）。
   */
  const submitSeq = useRef(0);
  /**
   * **没发出去的那一份**（文字 + 图）停在旁边，等用户自己接回来。
   *
   * 为什么不直接盖回框里：那一刻框里是他**正在写的新东西**（回执挂了 2 秒，他早开始敲了），
   * 整份覆盖就是把他刚写的那句吞掉 —— 这里的优先级是「新输入绝不丢」。
   * 旧内容一个字都没少，只是停在旁边，按「接到框里」接到当前这句后面
   * （判定与合并复用 handoffRestore.ts：同一个规矩，不另造一套）。
   *
   * 跟 `handoffLost` **分开存**：两份可以同时在（搬运走一路、发送走另一路），
   * 合成一格的话后到的会把先到的挤掉 —— 那就成了一次新的丢稿。
   */
  const failedSubmitSnapshot = () => readFailedSubmit(panel.id);
  const submitLost = React.useSyncExternalStore(watchFailedSubmits, failedSubmitSnapshot, failedSubmitSnapshot);
  const activeSubmitPanel = useRef<string>();
  const [rejectedDrafts, setRejectedDrafts] = useState<ChatSubmitDraft[]>([]);
  const resolvingRejected = useRef(false);
  const sharedRejected = (api.mode === 'main' || api.mode === 'floating')
    && !hostKey.startsWith('embedded:') && !hostKey.startsWith('widget:')
    && Boolean(api.chat.getRejectedDrafts && api.chat.resolveRejectedDrafts && api.chat.onRejectedDraftsChanged);
  useEffect(() => {
    if (!sharedRejected) return;
    let currentRequest = 0;
    const load = () => {
      const request = ++currentRequest;
      void api.chat.getRejectedDrafts!(panel.id).then(
        rows => { if (request === currentRequest) setRejectedDrafts(rows); },
        () => {},
      );
    };
    const off = api.chat.onRejectedDraftsChanged!(({ panelId }) => { if (panelId === panel.id) load(); });
    load();
    return () => { currentRequest += 1; off(); };
  }, [panel.id, hostKey, sharedRejected]);

  const readSubmitDraft = (): ChatDraftContent => ({
    draft: actualRef.current?.value ?? liveBox.current.draft,
    shots: shotMedia.getValue(),
    quoted: getQuotesNow?.() ?? quotes ?? [],
  });
  const checkpoint = (snapshot: ChatDraftContent): ChatSubmitDraft | undefined =>
    sharedRejected ? { id: crypto.randomUUID(), ...snapshot } : undefined;
  useLayoutEffect(() => {
    activeSubmitPanel.current = panel.id;
    return () => { activeSubmitPanel.current = undefined; };
  }, [panel.id]);

  /**
   * 失败之后**怎么处置框里那份草稿** —— 发送 / 排队 / 插话三条路共用这一处。
   *
   * 判据必须是 `liveBox.current`（同步真值），不是闭包里的 draft/shots：后者停在
   * 发起那一刻，永远还是提交前那份 —— 拿它比必然判错，一判错就把新输入盖了。
   *
   * `quoted` 是**提交时框上那排引用**（它们住在 ChatDock，提交那一刻就被清掉了）：
   * 失败要还的是"这一份完整的输入"，所以引用跟着一起还 —— 少了它就是"字回来了、引用没了"。
   */
  const applySubmitFail = (
    ticket: SubmitTicket,
    texts: { restore: string; park: string },
    quoted: ChatQuote[] = [],
  ) => {
    const plan = activeSubmitPanel.current === panel.id
      ? planSubmitFail({ ticket, live: liveBox.current, latestSeq: submitSeq.current })
      : null;
    if (plan?.mode === 'restore') {
      restoreDraft(plan.draft, plan.shots, texts.restore);
      if (quoted.length) onPutQuotes?.(quoted);
      return;
    }
    /*
     * 框里那份新输入**一个字都不碰**：只把没发出去的那一份停到可恢复项里。
     * 顺手按此刻的真值再补一次账 —— 卸载时那条 `patch(draft: lastDraft.current)` 用的就是它，
     * 用户刚敲的字可能还没跑到同步 effect，不能让它被"提交时清空归的零"顶掉。
     *
     * 引用**不进框**（框里那排属于他正在写的新句子），跟正文图一起存进可恢复项，
     * 等他按「接到框里」时再一起摆回去。
     */
    if (plan) {
      lastDraft.current = liveBox.current.draft;
      writeDraft(panel.id, { draft: liveBox.current.draft, shots: liveBox.current.shots });
    }
    /*
     * 已经有别的一份停着 → **并进去**，不覆盖：两次失败（比如先发送失败、接着排队也失败）
     * 各自都是一份真东西，后到的把先到的挤掉就等于又丢了一次稿。
     * 并法与「接到框里」同一个（mergeHandoffBack），引用按 id 去重。
     */
    const lost = plan?.lost ?? ticket.sent;
    const prev = readFailedSubmit(panel.id);
    writeFailedSubmit(
      panel.id,
      prev
        ? {
            ...mergeHandoffBack(prev, lost),
            quoted: [...prev.quoted, ...quoted.filter((q) => !prev.quoted.some((p) => p.id === q.id))],
          }
        : { ...lost, quoted },
    );
    // 被更晚的一次提交取代时不出声：那一趟自己的回执会说明结果，这条旧话只会误导
    if (plan?.why === 'edited') setSendErr(texts.park);
  };

  /**
   * 提交一次，把**三种结局**收成一路：成功什么都不做；`{ok:false}` 与 Promise reject
   * 都走同一条恢复分支（从前 reject 会把整个 `.then` 跳过 —— 字没了，一句话都没有）。
   */
  const submitOnce = (
    run: Promise<ChatSubmitReceipt>,
    ticket: SubmitTicket,
    notOk: string,
    quoted: ChatQuote[] = [],
  ) => {
    const fail = (why: string) =>
      applySubmitFail(
        ticket,
        {
          restore: why,
          park: t('{r} —— 框里已经是你刚写的新内容，没发出去的那份留着，按下面那行接回来。', { r: why }),
        },
        quoted,
      );
    void run.then(
      (r) => {
        if (r?.accepted || r?.retainedDraftId) return;
        if (!r || r.ok === false) fail((r && r.error) || notOk);
      },
      (e) => fail(t('没发出去（{why}）', { why: errText(e) })),
    );
  };

  /**
   * 三条提交路径共用的**读取闸**。成立 = 现在这一下被挡下了（调用方直接 return）。
   *
   * 判据取同步真值 `readsNow()`（不是上面那个 state 镜像）：用户"拖进来 → 立刻按回车"
   * 中间只隔一两个 tick，state 可能还没重画，拿它判就会正好放过去 —— 那正是本单的缺陷。
   *
   * 挡下时**必须说话**：静默 return 等于"按了没反应"，用户会以为输入框坏了。
   * 所以除了禁用按钮 + title，入口这里还给一句 input 下面的提示（两条都留着，
   * 键盘 Enter 那条路不看按钮，只能靠这一句）。
   */
  const blockedByReads = (): boolean => {
    if (textOnlySession.pending || !mediaReady || !shotMedia.isReady() || quotesReadyNow?.() === false) return true;
    const n = Math.max(readsNow(panel.id), sharedReadCount.current ?? 0);
    if (n <= 0) return sharedReads && sharedReadCount.current === null;
    setReadHint(t('还有 {n} 张图正在读 —— 读完再发，不然这一条里会没有图。', { n }));
    return true;
  };

  const doSendTextOnly = async () => {
    if (!sendTextOnly || !mediaUnavailable || busy || !textOnlySession.active
      || textOnlySession.pending || isComposingRef.current
      || readsNow(panel.id) > 0 || (sharedReadCount.current ?? 0) > 0) return;
    const input = actualRef.current;
    if (!input || !input.value.trim()) return;
    const raw = input.value;
    const revision = draftRevision.current;
    textOnlySession.pending = true;
    setTextOnlySending(true);
    setSendErr('');
    try {
      const receipt = await sendTextOnly(raw.trim());
      if (!textOnlySession.active) return;
      if (receipt?.accepted !== true) {
        setSendErr(receipt?.error || t('未能确认文字已发送，请核对对话后重试。'));
        return;
      }
      if (draftRevision.current !== revision || actualRef.current !== input
        || isComposingRef.current || input.value !== raw) return;
      // Keep the text cache and unmount save in step with the accepted message.
      const cached = readDraft(panel.id);
      if (cached?.sync === draftSync) writeDraft(panel.id, { draft: '', shots: cached.shots }, draftSync);
      lastDraft.current = '';
      liveBox.current = { ...liveBox.current, draft: '' };
      setDraft('');
    } catch (error) {
      if (!textOnlySession.active) return;
      setSendErr(String(error).endsWith("No handler registered for 'chat:sendTextOnly'")
        ? t('当前桌面版本不支持仅发送文字。')
        : t('未能确认文字已发送，请核对对话后重试。'));
    } finally {
      textOnlySession.pending = false;
      if (textOnlySession.active) setTextOnlySending(false);
    }
  };

  const doSend = () => {
    if (blockedByReads()) return;
    const snapshot = readSubmitDraft();
    const { shots: pics, quoted } = snapshot;
    const text = snapshot.draft.trim();
    if (busy || !(text || pics.length || quoted.length)) return;
    /*
     * 引用也属于"这一份要发出去的输入"：它们提交那一刻就被 ChatDock 清掉了，
     * 失败还原必须能原样摆回去 —— 所以先**抄一份**（先抄再调，别在清空之后才读）。
     */
    setSendErr('');
    /*
     * 清空之前先**记下这一趟的凭据**（要发的那一份 + 清空后的样子 + 序号）：
     * 回执回来时靠它判"框里还是不是我刚清空的那一版"，是才敢把字放回去。
     */
    const ticket: SubmitTicket = {
      seq: (submitSeq.current += 1),
      sent: { draft: snapshot.draft, shots: pics },
      cleared: { draft: '', shots: [] },
    };
    setDraft('');
    setShots([]);
    submitOnce(send(text, pics, checkpoint(snapshot)), ticket, t('没发出去'), quoted);
  };

  const doQueueUp = () => {
    if (blockedByReads()) return;
    const snapshot = readSubmitDraft();
    const { shots: pics, quoted } = snapshot;
    const text = snapshot.draft.trim();
    if (!(text || pics.length || quoted.length)) return;
    setSendErr('');
    // 跟发送同一份凭据：排没排上都得认得"这一趟清空的那一版"
    const ticket: SubmitTicket = {
      seq: (submitSeq.current += 1),
      sent: { draft: snapshot.draft, shots: pics },
      cleared: { draft: '', shots: [] },
    };
    setDraft('');
    setShots([]);
    submitOnce(queueUp(text, pics, checkpoint(snapshot)), ticket, t('没排上队'), quoted);
  };

  const doSteerNow = async () => {
    if (blockedByReads()) return;
    const snapshot = readSubmitDraft();
    const { shots: pics, quoted } = snapshot;
    const text = snapshot.draft.trim();
    if (!busy || !(text || pics.length || quoted.length)) return;
    setSendErr('');
    const ticket: SubmitTicket = {
      seq: (submitSeq.current += 1),
      sent: { draft: snapshot.draft, shots: pics },
      cleared: { draft: '', shots: [] },
    };
    setDraft('');
    setShots([]);
    let r: ChatSubmitReceipt & { stale?: boolean };
    try {
      r = await steerNow(text, pics, checkpoint(snapshot));
    } catch (e) {
      // 通道抛异常跟 {ok:false} 走同一条恢复分支（从前这里会把整趟掀出去，字也没了）
      r = { ok: false, error: t('没插进去（{why}）', { why: errText(e) }) };
    }
    if (r.ok) return;
    if (r.accepted) return;
    if (r.retainedDraftId) {
      if (r.stale && activeSubmitPanel.current === panel.id && submitSeq.current === ticket.seq) {
        setSendErr(t('你要插的那一轮在你按下之后就结束了，按下面那行接回没插进去的草稿。'));
      }
      return;
    }
    /*
     * 没插上：**把原话和附件还回来**。
     *
     * `stale` 那一种要单独说：它意味着"你按下的时候那一轮还在，等送到时已经结束了"。
     * 这时候绝不替用户按发送 —— 那句本来是插给上一轮的，硬发给下一轮就是答非所问；
     * 他想接着做，自己按一下发送或排队就行（这两条路一直都在，不用回来问什么）。
     *
     * 还的方式跟发送/排队**同一个判据**：框里还是刚清空那一版才整份还原，
     * 否则新输入一个字不动、这一句停到可恢复项里（见 applySubmitFail）。
     */
    if (r.stale) {
      applySubmitFail(ticket, {
        restore: t('你要插的那一轮在你按下之后就结束了 —— 这句话没插进去，已还原到输入框。接着做就按发送（或排队）。'),
        park: t('你要插的那一轮在你按下之后就结束了 —— 这句话没插进去，框里已经是你刚写的新内容，没插进去的那份留着，按下面那行接回来。'),
      }, quoted);
      return;
    }
    applySubmitFail(ticket, {
      restore: r.error || t('没插进去 —— 它可能刚好跑完了，直接发送试试'),
      park: t('{r} —— 框里已经是你刚写的新内容，没插进去的那份留着，按下面那行接回来。', {
        r: r.error || t('没插进去 —— 它可能刚好跑完了'),
      }),
    }, quoted);
  };

  /**
   * 搬运**进行中**。连点两下会建出两块面板，第二块拿到的还是已经被清空的那份草稿 ——
   * 所以进行中一律不再受理（按钮也一起禁掉，键盘 / 连点两条路都堵住）。
   * 成功失败都在 finally 里放行，不然这块面板从此搬不了任何东西。
   */
  const [handingOff, setHandingOff] = useState(false);
  /**
   * 同一件事的**同步锁**。
   *
   * state 要等下一次渲染才变：连点两下的第二下拿到的还是上一次渲染的闭包，
   * `handingOff` 在它眼里仍是 false —— 挡不住。所以真拦住的是这个 ref，
   * state 只负责把按钮禁掉（让用户看得见"正在办"）。
   */
  const handoffLock = useRef(false);
  /**
   * 失败那一刻**框里已经有用户新输入**的话，旧稿放这儿等他自己接回去。
   *
   * 为什么不直接塞回输入框：那一刻框里的字是他**正在写的新东西**，
   * 整份覆盖等于把他刚写的那句吞掉 —— 这里的优先级是「新输入绝不丢」。
   * 旧稿一个字都没少，只是停在旁边，按下面「接到框里」接到当前这句后面
   * （判定与合并都收在 handoffRestore.ts）。
   */
  const [handoffLost, setHandoffLost] = useState<{ draft: string; shots: string[] } | null>(null);

  /**
   * 搬运：把这框里**还没发出去**的一整份内容（草稿 + 图 + 引用）交到一块**新面板**，
   * 自己这边随即清空 —— 所以是"搬"，不是"复制"。
   *
   * 三条底线：
   *   · **不碰这一段对话**：历史、消息、上下文一个字节都不动，只清自己的草稿；
   *   · **新面板不发送**：东西摆进它的输入框就停住，按不按由人决定；
   *   · 交接走 transfer.ts 那两份匣子（取走即删），既不新增 IPC，也不改面板模型。
   *
   * 为什么这里要**同步**把源那边的草稿抹掉（writeDraft + lastDraft.current + patch）：
   * 建一块面板会让它变成当前标签，源面板当场卸载 —— 卸载时那条
   * `patch(draft: lastDraft.current)` 会把**搬运之前**的原话又写回主进程，
   * 于是用户切回来看到内容还在，搬运就成了复制。三处一起抹，才没有回魂的缝。
   */
  const doHandoff = async () => {
    if (blockedByReads()) return;
    // 进行中就别再来一次：连点两下会建出两块面板，第二块拿到的还是被清空后的草稿
    const text = draft;
    const pics = shotMedia.getValue();
    if (handoffLock.current || !(text.trim() || pics.length || quotes?.length)) return;
    const quoted = quotes ?? [];
    handoffLock.current = true;
    setHandingOff(true);
    /*
     * 上一次那条「没搬出去」不许挡着这一次的结果；`handoffLost` 里那份旧稿**不动** ——
     * 那是用户的字，不是一次性的状态，接不接回他自己按。
     */
    setSendErr('');

    /*
     * 先把源这边的草稿账抹掉，**再**去建面板 —— 顺序反了会漏一条缝：
     *
     * 建面板会让新面板变成当前标签，同一组里源面板当场卸载；卸载那一段会
     * `patch(draft: lastDraft.current)` 把**搬运之前**的原话又写回主进程。
     * 它跟我们的 `patch('')` 谁后到是不确定的（广播与回执的赛跑），
     * 输了的那次就是"搬走了、切回来内容还在"。
     *
     * 所以在 await 之前就把 lastDraft.current 归零：此后无论卸载发生在
     * 回执前还是回执后，它写回去的都是空。建面板失败才把字还进框里。
     */
    lastDraft.current = '';
    writeDraft(panel.id, { draft: '', shots: [] });
    setDraft('');
    setShots([]);

    /**
     * 失败：字和图**还回框里**（跟发送失败那条回路同一个规矩）。
     *
     * 「还」要看框里这会儿是什么 —— 请求可能挂几百毫秒到几秒，那期间用户完全
     * 可能已经打了新字、拖了新图。判据取 `liveBox.current`（同步真值），
     * 不能取这个闭包里的 draft/shots：它们停在发起那一刻，永远是空的。
     *
     * 那一刻**新输入优先**：旧稿一个字都不丢，但不往框里盖（盖了就是把他
     * 刚写的那句吞掉），改停到 `handoffLost` 里，提示 + 「接回旧稿」由他自己按。
     * 框里还是空的（他没动手）→ 老规矩，原样整份还原。
     */
    const backOut = (reason: string) => {
      // 判定收在 handoffRestore.ts 里（能被 node 单测）：新输入优先、旧稿一个字不丢
      const plan = planHandoffBack(liveBox.current, text, pics);
      if (plan.mode === 'park') {
        /*
         * 卸载时那条 `patch(draft: lastDraft.current)` 用的就是它：框里那份新输入
         * 不能被"搬运清空时归的零"顶掉。用户刚敲的字可能还没跑到同步 effect，
         * 所以这里按此刻的真值再补一次账。
         */
        lastDraft.current = liveBox.current.draft;
        setHandoffLost(plan.lost);
        setSendErr(
          t('{r} —— 框里已经是你刚写的新内容，旧稿没往这儿盖，按下面那行接回来。', { r: reason }),
        );
        return;
      }
      lastDraft.current = plan.draft;
      writeDraft(panel.id, { draft: plan.draft, shots: plan.shots });
      restoreDraft(plan.draft, plan.shots, t('{r}，东西还在框里。', { r: reason }));
    };

    /*
     * 两种失败走**同一条**还原路：「回执没有 id」与 `create` 的 Promise reject
     * （IPC 断了、主进程抛错）。从前只兜了前一种 —— reject 会直接从 await 里
     * 抛出去、函数当场中断，字没了、面板也没建、一句提示都没有。
     */
    try {
      const created = await api.panel.create({ kind: 'chat', title: titleFor(text) }, targetBeside(ws, panel.id));
      if (!created?.id) {
        backOut(t('没搬出去 —— 新面板没建起来'));
        return;
      }
      putDraft(created.id, { draft: text, shots: pics });
      putQuotes(created.id, quoted);
      // 广播可能比回执快：新面板那时已经挂载好了，得当场递给它；
      // 还没挂载的靠它自己挂载那一下去匣子里取（见上面那个接件 effect）
      window.dispatchEvent(new CustomEvent('ensoul:composer-handoff', { detail: { panelId: created.id } }));
      /*
       * 再补一发（50ms 后）。为什么不能只靠上面那一下：
       * 新块的 passive effect（装监听的那一段）不一定和挂载在同一个 tick 跑完，
       * 事件发得比监听早一步就没人接。取件是**取走即删**，补这一发最坏情况是空跑。
       */
      window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent('ensoul:composer-handoff', { detail: { panelId: created.id } }));
      }, 50);
      // 新面板跟它不在同一组时（比如源在浮窗里）源不会卸载，引用得手动清
      onClearQuotes?.();
      void api.panel.patch(panel.id, { draft: '' });
    } catch (e) {
      backOut(t('没搬出去 —— 新面板没建起来（{why}）', { why: errText(e) }));
    } finally {
      // 成功失败都得放行，不然这块面板从此搬不了任何东西
      handoffLock.current = false;
      setHandingOff(false);
    }
  };

  /**
   * 把「没搬出去」的那份旧稿接回框里。
   *
   * **接到后面，不覆盖**：框里可能正写着新的东西，谁先谁后只有用户知道；
   * 接在后面至少两份都在，顺序他自己挪（判定见 handoffRestore.mergeHandoffBack）。
   */
  const takeBackHandoff = () => {
    const lost = handoffLost;
    if (!lost || blockedByReads()) return;
    const next = mergeHandoffBack({ draft, shots: shotMedia.getValue() }, lost);
    lastDraft.current = next.draft;
    writeDraft(panel.id, { draft: next.draft, shots: next.shots });
    setDraft(next.draft);
    setShots(next.shots);
    setHandoffLost(null);
    setSendErr('');
    // 光标落到末尾：接着就能往下写
    setTimeout(() => {
      const ta = actualRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(next.draft.length, next.draft.length);
    }, 0);
  };

  /**
   * 把「没发出去」的那一份接回框里。
   *
   * 跟搬运那条**同一个规矩**：接到后面、不覆盖 —— 框里那份是新写的东西，谁先谁后
   * 只有用户知道；两份各自完整地摆着，他怎么接都不会丢（合并复用 mergeHandoffBack）。
   * 引用跟着一起摆回去（它在提交时被 ChatDock 清掉了，失败那一刻抄了一份在这儿）。
   */
  const takeBackSubmit = () => {
    const lost = readFailedSubmit(panel.id);
    if (!lost || blockedByReads()) return;
    const next = mergeHandoffBack({ draft, shots: shotMedia.getValue() }, { draft: lost.draft, shots: lost.shots });
    lastDraft.current = next.draft;
    writeDraft(panel.id, { draft: next.draft, shots: next.shots });
    setDraft(next.draft);
    setShots(next.shots);
    if (lost.quoted.length) onPutQuotes?.(lost.quoted);
    writeFailedSubmit(panel.id, null);
    setSendErr('');
    setTimeout(() => {
      const ta = actualRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(next.draft.length, next.draft.length);
    }, 0);
  };

  const resolveRejected = async (lost: ChatSubmitDraft, take: boolean) => {
    const resolve = api.chat.resolveRejectedDrafts;
    if (!resolve || resolvingRejected.current || (take && blockedByReads())) return;
    resolvingRejected.current = true;
    const merged = take ? mergeRejectedDraft(readSubmitDraft(), lost) : null;
    try {
      if (!await resolve(panel.id, [lost.id], merged) || activeSubmitPanel.current !== panel.id) return;
      setRejectedDrafts(rows => rows.filter(row => row.id !== lost.id));
      if (!merged) return;
      // 主进程已存好接回那一刻的草稿。期间继续输入时，旧稿追加到最新内容后面。
      const latest = readSubmitDraft();
      const next = mergeRejectedDraft(latest, lost);
      if (latest.draft === merged.draft) next.draft = latest.draft;
      lastDraft.current = next.draft;
      writeDraft(panel.id, { draft: next.draft, shots: next.shots }, draftSync);
      setDraft(next.draft);
      setShots(next.shots);
      onPutQuotes?.(lost.quoted);
      if (next.draft !== merged.draft) saveDraft(next.draft);
      else draftSync.saved = next.draft;
      setSendErr('');
    } catch {
      // 主进程还留着这份恢复项，用户可以再试一次。
    } finally {
      resolvingRejected.current = false;
    }
  };

  const { scope: modelScope, info, status: modelStatus, applyModel } = useComposerModel(ws, panel, hostKey);
  const [models, setModels] = useState<
    { scope: object; kind: 'picker'; keyboard: boolean } | { scope: object; kind: 'settings' } | null
  >(null);
  const modelListId = useId();
  const modelLayer = !panel.lockedModel && models?.scope === modelScope ? models : null;
  const modelOpen = modelLayer?.kind === 'picker';
  const toggleModels = (event: React.MouseEvent<HTMLButtonElement>) => {
    const keyboard = event.detail === 0;
    setModels(current => current?.scope === modelScope ? null : { scope: modelScope, kind: 'picker', keyboard });
  };
  const closeModelLayer = () => setModels(current => current === models ? null : current);
  const openModelSettings = () => setModels(current =>
    current === models && current?.kind === 'picker' ? { scope: modelScope, kind: 'settings' } : current);
  const modelLabel = info ? (info.model || info.pick || t('没配模型'))
    : modelStatus === 'loading' ? t('正在读取模型…') : t('无法读取模型');
  const modelHint = [
    modelLabel,
    panel.lockedModel ? t('由面板指定') : t('换模型'),
    info?.pick && !info.hasKey ? t('当前这个提供方还没配密钥，发不出去。') : '',
  ].filter(Boolean).join(' · ');
  const [refs, setRefs] = useState<'keyboard' | 'pointer' | null>(null);
  const refsListId = useId();
  /**
   * 两个浮层的**锚点**（就是那颗按钮本身）。
   *
   * 浮层 portal 到 body、按锚点算位置（见 ui/popover.tsx）—— 就地 absolute 会被
   * 面板里那些 overflow:hidden 和 .composer 的 contain:layout 裁掉，被裁的部分
   * 收不到指针事件，导致浮层在指针实际进入时误判为离开。
   */
  const refsBtn = useRef<HTMLButtonElement>(null);
  const modelBtn = useRef<HTMLButtonElement>(null);
  const [perm, setPerm] = useState(false);
  const [modePick, setModePick] = useState(false);
  // 不写 = auto（自主）：老面板一个字不用改，露出来的就是缺省那一格
  const mode = panel.mode ?? 'auto';
  const rawModeName = WORK_MODES.find((m) => m.id === mode)?.name ?? '自主';
  const modeName = t(rawModeName);
  // 档位序号只在 title 里出现（见下面 mode-menu）：工具栏上不再排数字，那地方本来就挤。

  // 斜杠命令弹层：只在草稿还是"/词"（整段就一个词、以 / 开头）时露脸 ——
  // 敲了空格就是在写参数了，选命令的阶段已经过去，回车该老老实实发送。
  const cmds = ws?.commands ?? [];
  const [caret, setCaret] = useState<number | null>(null);
  const atCaret = (input: HTMLTextAreaElement | null) => input !== null && input.value === draft
    && input.selectionStart === caret && input.selectionEnd === caret;
  const typingCmd = caret === draft.length && /^\/[^\s]*$/.test(draft);
  const hits = typingCmd ? cmds.filter((c) => c.id.startsWith(draft.slice(1))) : [];
  const [cmdSel, setCmdSel] = useState(0);
  const [cmdOff, setCmdOff] = useState(false);
  const showCmd = typingCmd && hits.length > 0 && !cmdOff;
  const sel = showCmd ? Math.min(cmdSel, hits.length - 1) : 0;
  /** 补全成 `/id `（带尾空格，接着写参数）—— 弹层随即自己收掉（草稿不再是单个词） */
  const pickCmd = (id: string) => {
    const input = actualRef.current;
    if (!input || !atCaret(input)) return;
    replaceDraftRange(input, 0, input.value.length, `/${id} `);
    setCmdOff(false);
    setCmdSel(0);
  };

  /**
   * 输入框里那两个触发键 —— `#` 挑面板，`@` 挑人（分工见 caretRef 上面那段）。
   *
   * `#` 为什么要有：用户看着别的面板（那块画布、那台计费、那份派单）说"改那个""照那个来"
   * 时，模型手上只有**自己这一块**的快照 —— 它分不清"那个"是哪一块，于是照着自己那块
   * 的规格瞎改。挑一下之后输入框里多出一个 `#面板:「标题」`，主进程把那一块的真实状态
   * （种类 / 位置 / 规格 / 最近几句）一并附上（见 index.ts 的 panelMentionBlock）。
   *
   * `@` 为什么要有：@ 说的是"交给谁干"。名单里有编制里的**部门**（不是具体某个人 ——
   * 挑人是部门经理的职责）和分身预设（researcher / coder / reviewer）—— 挑一个，
   * 核心就把这活翻成一句明确的派活指令，模型照着调 dispatch / subagent_run
   * （见 index.ts 的 agentMentionBlock）。
   */
  const ref = caret !== null && caret <= draft.length ? caretRef(draft, caret) : null;
  /** 键盘选到第几行 —— ↑↓ 走，跟斜杠命令那一套手感一致 */
  const [refSel, setRefSel] = useState(0);
  const rememberSelection = (input: HTMLTextAreaElement) => {
    if (isComposingRef.current) return;
    draftSync.selection = {
      value: input.value,
      range: { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection },
    };
  };
  const readCaret = (input: HTMLTextAreaElement) => {
    if (isComposingRef.current) return;
    rememberSelection(input);
    setCaret(input.selectionStart === input.selectionEnd ? input.selectionStart : null);
    setRefSel(0);
  };
  useLayoutEffect(() => {
    const saved = incomingSelection.current;
    incomingSelection.current = null;
    if (!saved || draft !== saved.draft || actualRef.current !== saved.input) return;
    const { input, value, range } = saved;
    if (input.value !== value) return;
    // 设置选区不会聚焦。暂时去工具栏时也能保留位置，只给当前输入框更新补全名单。
    input.setSelectionRange(range.start, range.end, range.direction);
    if (input.ownerDocument.activeElement === input) readCaret(input);
    else rememberSelection(input);
  }, [draft, actualRef]);
  const panelItems = ref && ref.key === '#' ? panelCandidates(ws, ref.query, panel.id) : [];
  const agentItems = ref && ref.key === '@' ? agentCandidates(ws, ref.query) : [];
  const refCount = ref?.key === '#' ? panelItems.length : agentItems.length;
  const refHit = ref ? Math.min(refSel, Math.max(0, refCount - 1)) : 0;
  /**
   * 名单**什么时候露脸**。空查询（刚敲下那个键）当然要露 —— 用户就是想知道有哪些；
   * 而打了一串字、又一个都对不上时**收起**，两个键**同一个判据**：
   *
   * 从前 `#` 是例外 —— 它的筛选把面板 id（`panel-mws4lvd1-1ec` 那种机器串）也算一路命中，
   * 于是敲 `1`、敲 `-`、敲 `@` 都能"筛出"一堆标题里根本没这些字符的面板，
   * 名单永远不空、永远不收起。用户看到的就是「`@` 打错一个字就关，`#` 却只是筛」——
   * 那不是设计，是 id 在替人回答一个他没问过的问题。现在 id 不参与筛选（只用于认人），
   * 两个键手感一致。
   *
   * 而"打得出来"这件事由拼音兜住：打全拼（`xinmian`）、打首字母（`xmb`）都能命中，
   * 所以不会出现「记得有这块面板、却一个字都敲不对」的窘境。
   */
  const refOpen = Boolean(ref && (!ref.query || refCount));

  /** 挑中之后把触发键那一段**替换成标记**，光标落到标记后面 */
  const insertMark = (label: string) => {
    const input = actualRef.current;
    if (!ref || !input || !atCaret(input)) return;
    replaceDraftRange(input, ref.start, ref.end, label + ' ');
    setCaret(null);
    setRefSel(0);
  };

  /**
   * 名字进标记前先洗一遍：换行、反引号、「」一律换成空格。
   * 那几个字符在标记里是**定界符**（主进程按 `#面板:「…」` / `@部门:「…」` 认），
   * 名字里带一个就把识别切断在半截上，那一下等于没点名。
   */
  const cleanName = (s: string) => String(s || '').replace(/[\s`「」]+/g, ' ').trim();

  const pickPanelRef = (item: { id: string; title: string }) => {
    insertMark(`#面板:「${cleanName(item.title || item.id)}」`);
  };
  const pickAgentRef = (item: { kind: 'dept' | 'preset'; id: string; name: string }) => {
    insertMark(`${item.kind === 'dept' ? '@部门' : '@预设'}:「${cleanName(item.name || item.id)}」`);
  };

  /** 会话框下方状态与计费：不占用输入框内部空间，居中贴在输入框下方 */
  const bottomStatuses = (ws?.status?.[panel.id] ?? []).filter((s) => s.slot !== 'head' && Boolean(s.text?.trim()));
  /**
   * 上下文占用：核心算好下发的（见 Workspace.context）—— 口径和自动压缩那条线同源。
   * 界面不自己估：自己估必然和真实触发点漂开，那个百分比就成了摆设。
   * 夹到 100：估算会略微超过窗口（尤其刚压完还没重发时），别画出超过满格的条。
   */
  const ctx = ws?.context?.[panel.id];
  const ctxPct = ctx && ctx.window > 0 ? Math.min(100, Math.round((ctx.used / ctx.window) * 100)) : null;
  /** 跑动节奏（几轮 / 几步 / tok/s）—— 核心数好下发的，见 store.paceOf */
  const pace = ws?.pace?.[panel.id];

  return (
    <>
      <div
        className={`composer${restartArmed ? ' is-queued' : ''}`}
        data-ensoul-refresh-draft={refreshHasDraft ? 'true' : undefined}
        onDragOver={(e) => {
          if (!acceptsDrop(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={onComposerDrop}
      >
        {/* 排队条：还没发出去的话就摆在输入框**上面** —— 跟输入框的距离最近，
            而且它属于"要发出去的东西"，不该混进上面的对话里。 */}
        <Outbox panelId={panel.id} queue={queue} busy={busy} restartArmed={restartArmed} />

        {/* 叠加引用栏：文字与图片引用条目，支持叠加与单项移除 */}
        {quotes && quotes.length > 0 && (
          <div className="composer-quotes">
            <div className="quotes-list">
              {quotes.map((q) => (
                <div
                  key={q.id}
                  className={q.type === 'image' ? 'quote-badge is-image' : 'quote-badge is-text'}
                >
                  {q.type !== 'image' ? (
                    <>
                      <span className="quote-badge-icon">
                        <IconQuote />
                      </span>
                      <span className="quote-badge-text" title={q.content}>
                        {/* 带 count 的是元素标记：只显示「标记了 N 个内容」（全文在 title 里，发送时照样展开） */}
                        {q.source || (q.count ? t('标记了 {n} 个内容', { n: q.count }) : q.content.length > 42 ? q.content.slice(0, 42) + '…' : q.content)}
                      </span>
                    </>
                  ) : (
                    <>
                      <img className="quote-badge-thumb" src={shotUrl(q.content)} alt="" />
                      <span className="quote-badge-text">{t('图片引用')}</span>
                    </>
                  )}
                  <button
                    className="quote-badge-close"
                    onClick={() => onRemoveQuote?.(q.id)}
                    title={t('移除此项引用')}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            {quotes.length > 0 && (
              <div className="quotes-acts">
                <button
                  className="handoff"
                  disabled={handingOff || !mediaReady}
                  onClick={() => void doHandoff()}
                  title={handingOff ? t('正在搬 —— 等这一下落地') : t('搬到新面板（不发送）')}
                >
                  <IconHandoff />
                </button>
                {quotes.length > 1 && (
                  <button className="quotes-clear-all" onClick={onClearQuotes} title={t('清空全部引用')}>
                    清空
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/*
          图：一排缩略图。**没有引用时**，右上角那枚气泡就摆在这一排的右端 ——
          引用条不存在，这里就是输入框上方最靠上的一行，也就是"右上角"。
          （有引用时它挂在引用条右端，见上面那个 quotes-acts；不会出现两枚。）

          「正在读取 N 张」也占这一排：图还没到手时它是**唯一**的可见证据 ——
          没有它，用户看到的就是"拖进来了但什么都没发生"，而发送按钮正好是灰的。
        */}
        {(shots.length > 0 || reading > 0) && (
          <div className="shots-row">
            <div className="shots">
              <DraftImageStrip key={JSON.stringify([ws?.workspace, panel.id, panel.createdAt, hostKey])}
                shots={shots} onRemove={removeShot} />
              {reading > 0 && (
                <div className="shot is-reading" title={t('读完才能发 —— 现在按发送会漏图')}>
                  <span>{t('正在读取 {n} 张…', { n: reading })}</span>
                </div>
              )}
            </div>
            {shots.length > 0 && !(quotes && quotes.length > 0) && (
              <button
                className="handoff"
                disabled={handingOff || !mediaReady}
                onClick={() => void doHandoff()}
                title={handingOff ? t('正在搬 —— 等这一下落地') : t('搬到新面板（不发送）')}
              >
                <IconHandoff />
              </button>
            )}
          </div>
        )}


        <textarea
          ref={actualRef}
          value={draft}
          rows={2}
          placeholder={t('说点什么（# 指哪块面板 · @ 这活交给谁办 · ＋ 引用文件）')}
          onFocus={() => { inputWasFocused.current = true; }}
          onBlur={e => rememberSelection(e.currentTarget)}
          onSelect={e => readCaret(e.currentTarget)}
          onCompositionStart={e => {
            rememberSelection(e.currentTarget);
            isComposingRef.current = true;
            setCompositionBase(e.currentTarget.value);
            setCaret(null);
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            setCompositionBase(null);
            imeEndedRef.current = Date.now();
            setDraft(e.currentTarget.value);
            readCaret(e.currentTarget);
            setCmdSel(0);
            setCmdOff(false);
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            // 光标前面那一段还是不是 # / @ 查询 —— 是就摆出对应名单（# 面板 / @ 人），不是就收起
            readCaret(e.currentTarget);
            // 中文/输入法合成过程中不触发斜杠命令模糊匹配与筛选，降低微任务抢占
            if (!isComposingRef.current) {
              setCmdSel(0);
              setCmdOff(false);
            }
          }}
          onPaste={(e) => {
            const clipboard = e.clipboardData;
            if (!clipboard) return;
            // files 和 items 可能是同一批图片的两种表示，只取其中一份。
            const files = Array.from(clipboard.files).filter(file => file.type.startsWith('image/'));
            if (!files.length) {
              for (const item of clipboard.items) {
                if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
                const file = item.getAsFile();
                if (file) files.push(file);
              }
            }
            if (!files.length) return;

            // 文字交给输入框原生粘贴，保留选区、输入法与撤销；图片单独走附件入口。
            if (!clipboard.types.includes('text/plain') && !clipboard.types.includes('text/html')) e.preventDefault();
            void addImageFiles(files, t('粘贴的图没加进附件：'));
          }}
          onKeyDown={(e) => {
            // 合成结束可能早于确认回车；这一下仍归输入法。
            if (isComposingRef.current || imeOwnsKey(e, imeEndedRef.current)) {
              if (!isComposingRef.current && !isImeComposing(e)) imeEndedRef.current = 0;
              return;
            }
            // 确认补全或候选词后，松手再按才算一次发送。
            if (e.key === 'Enter' && e.repeat && !e.shiftKey) {
              e.preventDefault();
              return;
            }
            // 名单开着时：↑↓ 选、回车/Tab 插入、Esc 收起 —— 这时候回车还轮不到"发送"
            const plainKey = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
            if (plainKey && refOpen && ref && atCaret(e.currentTarget)) {
              const action = mentionPickerAction(e.key, refCount);
              if (action) {
                e.preventDefault();
                if (action === 'previous' || action === 'next') {
                  const step = action === 'previous' ? -1 : 1;
                  setRefSel((s) => (s + step + refCount) % refCount);
                } else if (action === 'close') setCaret(null);
                else if (ref.key === '#') pickPanelRef(panelItems[refHit]);
                else pickAgentRef(agentItems[refHit]);
                return;
              }
            }
            if (plainKey && showCmd && atCaret(e.currentTarget)) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCmdSel((s) => (s + 1) % hits.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCmdSel((s) => (s - 1 + hits.length) % hits.length);
                return;
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                pickCmd(hits[sel].id);
                return;
              }
              if (e.key === 'Tab') {
                e.preventDefault();
                pickCmd(hits[sel].id);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setCmdOff(true);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              /**
               * 它在跑的时候，回车**不是发送**（也不该打断它）：
               *   · 回车        → 排队：跑完自动接着发（安全的那条，所以是默认手势）
               *   · Ctrl/⌘+回车 → 插话：直接送进正在跑的这一轮（要打断它的节奏，所以费点劲）
               * 它没在跑就照旧是发送。
               */
              if (busy) {
                if (e.ctrlKey || e.metaKey) void doSteerNow();
                else void doQueueUp();
                return;
              }
              /**
               * 挂着"等全部会话结束就重启"的时候，回车也**不是发送**：
               *   · 回车        → 排队：等重启完新进程替它发出去
               *   · Ctrl/⌘+回车 → 插队：不用等重启，现在就发
               * 和"它正在跑"是同一套手势 —— 不让用户记两套。
               */
              if (restartArmed) {
                if (e.ctrlKey || e.metaKey) void doSend();
                else void doQueueUp();
                return;
              }
              void doSend();
            }
          }}
        />

        {/* 斜杠命令候选：贴在输入框上方，↑↓ 选、回车补全、点一下也行 */}
        {showCmd && (
          <div className="slash-pop">
            <div className="sp-head">{t('斜杠命令 — 回车补全，补全后再回车发送')}</div>
            {hits.map((c, i) => (
              <button
                key={c.id}
                className={`sp-item${i === sel ? ' is-sel' : ''}`}
                onMouseDown={e => { if (e.button === 0) e.preventDefault(); }}
                onClick={() => pickCmd(c.id)}
              >
                <span className="sp-id">/{c.id}</span>
                <span className="sp-hint">{c.hint || c.label || ''}</span>
              </button>
            ))}
          </div>
        )}

        <div className="composer-bar">
          <button
            type="button" ref={refsBtn} className={`cbtn${refs ? ' is-on' : ''}`}
            title={t('添加图片或引用文件')} aria-label={t('添加图片或引用文件')}
            aria-haspopup="dialog" aria-controls={refs ? refsListId : undefined} aria-expanded={!!refs}
            onClick={event => {
              const input = event.detail === 0 ? 'keyboard' : 'pointer';
              setRefs(current => current ? null : input);
            }}
          >
            ＋
          </button>

          {/* 权限贴在输入框上：这一步会不会越出工作区，发出去之前就看得见。
              **它只属于这一个会话** —— 面板上存着自己那一份（panel.fullAccess）。 */}
          <div className="perm">
            <button
              className={`perm-chip${panel.fullAccess ? ' is-on' : ''}`}
              onClick={() => setPerm((v) => !v)}
              title={t('文件权限')}
            >
              <IconShield />
              {/* 全称和短版都在 DOM 里，哪一份露脸由 CSS 按这条工具栏的宽度定
                  （见 composer.css 末尾那些 @container）—— 窄了就把字让掉，
                  光靠盾牌的颜色 + 悬停也能看出走的是哪一条 */}
              <span className="p-full">{panel.fullAccess ? t('完全权限') : t('工作区内')}</span>
              <span className="chip-caret">▾</span>
            </button>

            {perm && (
              <>
                <div className="perm-mask" onClick={() => setPerm(false)} />
                <div className="perm-menu">
                  {[
                    { on: false, name: t('工作区内'), desc: t('只能读写工作区目录里的文件') },
                    { on: true, name: t('完全权限'), desc: t('任意路径 —— 够得到 ensoul 自己') },
                  ].map((o) => (
                    <button
                      key={o.name}
                      className={`perm-item${Boolean(panel.fullAccess) === o.on ? ' is-on' : ''}`}
                      onClick={() => {
                        setPerm(false);
                        void api.settings.setFullAccess(panel.id, o.on);
                      }}
                    >
                      <span className="perm-item-name">{o.name}</span>
                      <span className="perm-item-desc">{o.desc}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* 无痕开关已搬到头栏右侧（见 ChatDock 的 .dock-right）——它管的是「这个会话留不留痕」，
              跟输入框这排「这一句怎么发」不是同类，摆在会话标题那头更顺手。 */}

          {/* 工作模式 —— 贴在**权限右边**，同样是一枚可点开的 chip：
              四种模式共用同一张工具表，点一下只换框里那几行规矩（见 chat-core 的 modeSection）。 */}
          <div className="mode">
            <button
              className={`mode-chip${mode !== 'auto' ? ' is-on' : ''}`}
              onClick={() => setModePick((v) => !v)}
              title={t('工作模式')}
            >
              <span className="m-name">{modeName}</span>
              <span className="chip-caret">▾</span>
            </button>

            {modePick && (
              <>
                <div className="perm-mask" onClick={() => setModePick(false)} />
                <div className="mode-menu">
                  {WORK_MODES.map((m) => (
                    <button
                      key={m.id}
                      // 四格只排名字 —— 数字塞进去先得排一排、读一眼才看得懂，
                      // 工具条本来就挤。层级放 title 里（悬停看得到），真源是 MODE_TIER。
                      className={`mode-item${mode === m.id ? ' is-on' : ''}`}
                      title={`${m.desc}（第 ${m.tier} 档）`}
                      onClick={() => {
                        setModePick(false);
                        void api.settings.setPanelMode(panel.id, m.id as PanelMode);
                      }}
                    >
                      {m.name}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="composer-right">
            {/* 面板配置指定了模型时，只显示当前模型。
                一个岗位用什么模型是这个岗位的属性，不是每次对话随手挑的东西。 */}
            <button
              ref={modelBtn}
              type="button"
              aria-haspopup={panel.lockedModel ? undefined : 'dialog'}
              aria-expanded={panel.lockedModel ? undefined : modelOpen}
              aria-controls={modelOpen ? modelListId : undefined}
              aria-busy={modelStatus === 'loading' || undefined}
              className={`model-chip${info && !info.hasKey ? ' is-bare' : ''}${panel.lockedModel ? ' is-locked' : ''}`}
              disabled={!!panel.lockedModel}
              onClick={toggleModels}
              title={modelHint}
              aria-label={modelHint}
            >
              <span className={info ? 'chip-dot' : 'chip-dot is-unknown'} aria-hidden="true" />
              <span className="chip-name">{modelLabel}</span>
              <span className="chip-caret" aria-hidden="true">▾</span>
            </button>

            {busy || restartArmed ? (
              <>
                {/* 它跑着的时候，两颗按钮是两条**不同**的路，别合成一颗：
                    排队 = 等整轮跑完再发；插话 = 现在这一步做完就送进去。
                    哪颗是主按钮看情况 —— 手上有草稿时，两边都得能一眼看到。 */}
                <button
                  className="send is-queue"
                  disabled={!hasContent || reading > 0 || !mediaReady || textOnlySending}
                  onClick={() => void doQueueUp()}
                  title={
                    reading > 0
                      ? t('正在读取 {n} 张图 —— 读完才能排队', { n: reading })
                      : restartArmed
                        ? '排队，重启之后自动发（回车）'
                        : '排队（回车）'
                  }
                >
                  <IconQueue />
                </button>
                <button
                  className="send is-steer"
                  disabled={!hasContent || reading > 0 || !mediaReady || textOnlySending}
                  onClick={() => (busy ? void doSteerNow() : void doSend())}
                  title={
                    reading > 0
                      ? t('正在读取 {n} 张图 —— 读完才能插话', { n: reading })
                      : restartArmed
                        ? '不等重启，现在就发（Ctrl/⌘+回车）'
                        : '插话（Ctrl/⌘+回车）'
                  }
                >
                  <IconSend />
                </button>
                {busy && (
                  <button className="send" onClick={() => void api.chat.stop(panel.id)} title={t('停止')}>
                    <IconStop />
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  className="send primary"
                  disabled={!hasContent || reading > 0 || !mediaReady || textOnlySending}
                  onClick={() => void doSend()}
                  title={reading > 0 ? t('正在读取 {n} 张图 —— 读完才能发送', { n: reading }) : t('发送（回车）')}
                >
                  <IconSend />
                </button>
              </>
            )}
          </div>
        </div>

        {refs && (
          <FileRefPicker
            id={refsListId} anchor={refsBtn.current} focusOnOpen={refs === 'keyboard'} onPick={insertRef}
            onAddImages={files => {
              void addImageFiles(files, t('所选图片没加进附件：'));
              actualRef.current?.focus({ preventScroll: true });
            }}
            onClose={() => setRefs(null)}
          />
        )}
        {refOpen && ref && (
          <MentionPicker
            mode={ref.key === '#' ? 'panel' : 'agent'}
            anchor={actualRef}
            panels={panelItems}
            agents={agentItems}
            sel={refHit}
            onPickPanel={pickPanelRef}
            onPickAgent={pickAgentRef}
            onClose={() => setCaret(null)}
          />
        )}
        {modelLayer?.kind === 'picker' && (
          <ModelList
            id={modelListId}
            focusOnOpen={modelLayer.keyboard}
            panelId={panel.id}
            anchor={modelBtn.current}
            onModelChanged={applyModel}
            onOpenSettings={openModelSettings}
            onClose={closeModelLayer}
          />
        )}
        {modelLayer?.kind === 'settings' && (
          <ComposerModelSettings workspace={ws?.workspace ?? ''} anchor={modelBtn.current} onClose={closeModelLayer} />
        )}
      </div>

      {/*
        这一行**一直占位**（不再是有内容才出现）。
        以前是插件报什么才画什么：一条状态都没有时整行不存在，输入框贴到底；
        等第一条用量回来，整条突然长出来把输入框往上顶一格 —— 发一句就跳一下。
        现在容器常驻、高度恒定，里面几块来去都不动输入框的位置。
      */}
      {/* 上一次没发出去的原因 —— 就摆在输入框底下：字还回框里了，这里说明为什么 */}
      {sendErr && <div className="composer-send-err">{sendErr}</div>}
      {/* 上一次拖进来 / 粘进来的附件为什么没进来 —— 同一个位置、同一套样式（都是"你刚做的那下没成"） */}
      {attachErr && (
        <div className="composer-send-err is-attach" onClick={() => setAttachErr('')}>
          {attachErr}
        </div>
      )}
      {/* 被读取闸挡下的那一下 —— 键盘 Enter 那条路不看按钮的禁用态，只能靠这一句说清 */}
      {readHint && <div className="composer-send-err is-read">{readHint}</div>}
      {!mediaReady && (
        <div className="composer-send-err is-read" role="status">
          {t(mediaUnavailable ? '未能同步待发附件。' : '正在同步待发附件…')}
          {mediaUnavailable && (
            <button onClick={retryMedia}>{t('重试')}</button>
          )}
          {mediaUnavailable && sendTextOnly && !busy && draft.trim() && (
            <button
              type="button"
              disabled={textOnlySending || reading > 0}
              aria-busy={textOnlySending}
              title={t('保留待发图片和引用')}
              onClick={() => void doSendTextOnly()}
            >
              {t('仅发送文字')}
            </button>
          )}
        </div>
      )}
      {/*
        搬运失败但框里已经有新输入：旧稿停在这儿（一个字没丢），接不接回来由人按。
        为什么不做成"自动合并"：那一刻框里的字是用户正在写的新东西，替他合并等于
        替他决定句子顺序；两份东西各自完整地摆着，他怎么接都不会丢。
      */}
      {handoffLost && (
        <div className="composer-send-err is-handoff-lost">
          <span>
            {t('没搬出去的旧稿还留着：{n} 字、{m} 张图。', {
              n: handoffLost.draft.length,
              m: handoffLost.shots.length,
            })}
          </span>
          <button className="handoff-lost-take" disabled={!mediaReady} onClick={takeBackHandoff}>
            {t('接到框里')}
          </button>
          <button className="handoff-lost-drop" onClick={() => setHandoffLost(null)} title={t('不要了')}>
            ×
          </button>
        </div>
      )}
      {/*
        发不出去 / 排不上队 / 插不进去，而框里**已经是他后来写的新内容**：
        那一份停在这儿（一个字没丢），接不接回来由人按。跟上面搬运那一条同一个规矩 ——
        替他合并等于替他决定句子顺序，两份各自完整地摆着，他怎么接都不会丢。
        引用也在那一份里（提交时被清掉了，失败那一刻抄了一份），接回来时一起摆回框上。
      */}
      {rejectedDrafts.map(lost => (
        <div className="composer-send-err is-submit-lost" key={lost.id}>
          <span>
            {t('没发出去的那份还留着：{n} 字、{m} 张图。', { n: lost.draft.length, m: lost.shots.length })}
          </span>
          <button className="handoff-lost-take" disabled={!mediaReady} onClick={() => void resolveRejected(lost, true)}>
            {t('接到框里')}
          </button>
          <button className="handoff-lost-drop" onClick={() => void resolveRejected(lost, false)} title={t('不要了')}>
            ×
          </button>
        </div>
      ))}
      {submitLost && (
        <div className="composer-send-err is-submit-lost">
          <span>
            {t('没发出去的那份还留着：{n} 字、{m} 张图。', {
              n: submitLost.draft.length,
              m: submitLost.shots.length,
            })}
          </span>
          <button className="handoff-lost-take" disabled={!mediaReady} onClick={takeBackSubmit}>
            {t('接到框里')}
          </button>
          <button className="handoff-lost-drop" onClick={() => writeFailedSubmit(panel.id, null)} title={t('不要了')}>
            ×
          </button>
        </div>
      )}

      <div className="composer-foot">
        {pace && (
          <span
            className={`composer-foot-item pace-meter${busy ? ' is-live' : ''}`}
            title={t('这个会话 {a} 轮 / {b} 步 · 本轮输出 {c} tok/s', {
              a: pace.turns,
              b: pace.steps,
              c: pace.tps > 0 ? pace.tps.toFixed(1) : '—',
            })}
          >
            <IconClock />
            <span>{t('{a} 轮', { a: pace.turns })}</span>
            <span>{t('{b} 步', { b: pace.steps })}</span>
            {pace.tps > 0 && (
              <>
                <span className="pace-dot">·</span>
                <span>{pace.tps.toFixed(0)} tok/s</span>
              </>
            )}
          </span>
        )}
        {/* 已用上下文：核心下发的（口径和压缩判定同源），不归插件管 */}
        {ctxPct != null && (
          <span
            className={`composer-foot-item ctx-meter${ctxPct >= 80 ? ' is-hot' : ''}`}
            title={t('上下文已用 {a} / {b} token（约 {p}%）—— 涨到 80% 左右会自动压缩', {
              a: fmtTokens(ctx!.used),
              b: fmtTokens(ctx!.window),
              p: ctxPct,
            })}
          >
            <span className="ctx-bar" aria-hidden="true">
              <span className="ctx-bar-fill" style={{ width: `${ctxPct}%` }} />
            </span>
            <span>{t('上下文 {p}%', { p: ctxPct })}</span>
          </span>
        )}
        {bottomStatuses.map((s) => (
            <span className="composer-foot-item" key={s.id} title={s.title}>
              {s.id === 'usage' && <IconDatabase />}
              <span>{s.text}</span>
            </span>
        ))}
      </div>

    </>
  );
}
