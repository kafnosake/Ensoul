import React from 'react';
import type { PanelFaceProps } from '../../src/shared/types';
import type { NotePatchReason } from '../../src/shared/desktop-note';
import { parse, type Node, type Document } from '../../src/shared/desktop-ui';
import { backToThisMonth, calendarDays, createCalendarState, keyOf, sameMonth, selectDate, shiftMonth, todayKey, visibleMonth } from './calendar';

function useNow(interval = 1000) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), interval); return () => clearInterval(timer); }, [interval]);
  return new Date(now);
}
/**
 * 同 useNow，但**窗口重新可见 / 重新获得焦点**时立刻读一次真时间。
 *
 * 桌面组件跨午夜被别的程序盖住、或者机器休眠一段，定时器会被节流甚至停住，
 * 回来时读到的还是旧时间 —— 月视图和「今天」都会停在昨天。visibilitychange
 * 与 focus 正好是「我刚回来」的那一刻，在这儿补一拍就对了。
 * 只有日历用它：时钟那一份保持原样，不掺这一脚。
 */
function useWakingNow(interval = 1000) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, interval);
    const onVisible = () => { if (document.visibilityState !== 'hidden') tick(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', tick); };
  }, [interval]);
  return new Date(now);
}
function weekOf(date: Date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  return Math.ceil((((+d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1) / 7);
}
function Calendar({ node }: { node: Node }) {
  const now = useWakingNow(60000);
  const [state, setState] = React.useState(() => createCalendarState(now));
  const weekStart = node.props.weekStartsOn ?? 1;
  const month = visibleMonth(state, now);
  const days = calendarDays(month, weekStart);
  const today = todayKey(now);
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
  const numbered = node.props.showWeekNumbers === true;
  return <section className="dui-calendar" style={{ '--dui-columns': numbered ? 8 : 7 } as React.CSSProperties}>
    <header><button onClick={() => setState(current => shiftMonth(current, -1, now))} aria-label="上个月">‹</button><button className="dui-month" title="回到本月" onClick={() => setState(current => backToThisMonth(current, now))}>{node.props.title || `${month.getFullYear()}年${month.getMonth() + 1}月`}</button><button onClick={() => setState(current => shiftMonth(current, 1, now))} aria-label="下个月">›</button></header>
    <div className="dui-weekdays">{numbered && <span>周</span>}{Array.from({ length: 7 }, (_, i) => <span key={i}>{weekdays[(i + weekStart) % 7]}</span>)}</div>
    <div className="dui-days">{days.map((date, i) => <React.Fragment key={keyOf(date)}>
      {numbered && i % 7 === 0 && <span className="dui-week">{weekOf(weekStart === 0 ? new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1) : date)}</span>}
      <button className={`${sameMonth(date, month) ? '' : 'is-other '}${keyOf(date) === today ? 'is-today' : ''}`} aria-label={date.toLocaleDateString()} aria-pressed={keyOf(date) === state.selected} onClick={() => setState(current => selectDate(current, date))}>{date.getDate()}</button>
    </React.Fragment>)}</div>
  </section>;
}
function Clock({ node }: { node: Node }) {
  const now = useNow();
  return <section className="dui-clock">{node.props.title && <span className="dui-label">{node.props.title}</span>}<time>{now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', ...(node.props.seconds ? { second: '2-digit' } : {}), hour12: node.props.hour12 ?? false })}</time><span className="dui-label">{now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })}</span></section>;
}
/** 一次没写成的便签草稿：节点路径 + 要写的文本 + 为什么没写成（+ 那一格此刻的真值） */
interface NoteDraft { path: number[]; text: string; reason: NotePatchReason; current?: string }
const pathKey = (path: readonly number[]) => path.join('/');

/**
 * 桌面这一层给便签用的东西。
 *
 * `submit` 是**唯一**的写入出口：它把「哪个节点、什么文本、开始编辑时读到的是什么」
 * 送去主进程，由主进程拿此刻的配置现合并（见 shared/desktop-note）——
 * 这一层手里那份 document 只是上一次广播的快照，拿它整份回写正是本缺陷。
 */
interface Desk {
  drafts: Record<string, NoteDraft>;
  submit(path: number[], value: string, baseline: string | null): void;
  /** 冲突草稿在本地继续改（**不**再往主进程提交，除非用户按「用我的」） */
  editDraft(path: readonly number[], text: string): void;
  dropDraft(path: readonly number[]): void;
}

/**
 * 一张便签。
 *
 * 三条规矩（建议 20261126-0141 的验收就是照这三条写的）：
 *   ① **没改字就不提交**：失焦时与开始编辑那一刻一样，一个字节都不发；
 *   ② **提交只针对这一段**：走 patchNote，主进程只改 path 指向的那个节点；
 *   ③ 失败（被别处先改 / 已移除 / 类型变了）时**草稿留在本地**、界面说清楚，
 *      绝不拿这份旧快照把整个面板回退回去。
 */
function Note({ node, path, desk }: { node: Node; path: number[]; desk: Desk }) {
  const key = pathKey(path);
  const saved = node.props.text || '';
  const draft = desk.drafts[key];
  const [text, setText] = React.useState(draft ? draft.text : saved);
  /** 正在打字 —— 这期间外面广播来的新配置不许盖掉手上这份 */
  const focused = React.useRef(false);
  /**
   * 开始编辑那一刻界面上那一格是什么（冲突判据的基线）。
   *
   * 送的是**这一格**的原文，不是整份配置 —— 于是主进程只需比这一处，
   * 别处的改动（时钟标题、新加的节点）天然不参与判断。
   */
  const baseline = React.useRef<string | null>(saved);
  React.useEffect(() => {
    if (!focused.current) setText(draft ? draft.text : saved);
  }, [saved, draft]);
  const conflict = draft?.reason === 'conflict';
  return <section className="dui-note">
    {node.props.title && <span className="dui-label">{node.props.title}</span>}
    <textarea
      value={text}
      aria-label="便签"
      maxLength={2000}
      onFocus={() => { focused.current = true; baseline.current = draft ? null : text; }}
      onChange={event => {
        const value = event.target.value;
        setText(value);
        // 冲突中的草稿在本地接着改：只在本地更新，不偷偷往主进程撞第二次
        if (draft && draft.reason === 'conflict') desk.editDraft(path, value);
      }}
      onBlur={event => {
        const value = event.target.value;
        focused.current = false;
        // ① 没改字：连一次写入都不发（从前这一下也会整份回写一遍）
        if (draft ? value === draft.text : value === saved) return;
        // 冲突草稿：失焦不自动重投 —— 要不要覆盖别处那一版，由用户按「用我的」决定
        if (draft?.reason === 'conflict') return;
        desk.submit(path, value, baseline.current);
      }}
    />
    {conflict && <div className="dui-note-issue" role="status">
      <span className="dui-label">{draft.current ? `这张便签在别处已被改成「${draft.current.slice(0, 40)}」，你的草稿还留着` : '这张便签在别处已被改过，你的草稿还留着'}</span>
      <button onClick={() => desk.submit(path, draft.text, null)}>用我的</button>
      <button onClick={() => desk.dropDraft(path)}>用别处的</button>
    </div>}
  </section>;
}

/**
 * 草稿的原格已经不在了（被移除 / 换成了别的组件）—— 只把它摆在面板底部，
 * **不复活那个节点**，也不替用户往任何地方写。可以复制走，也可以丢掉。
 */
function OrphanDraft({ draft, onDrop }: { draft: NoteDraft; onDrop(): void }) {
  const [copied, setCopied] = React.useState(false);
  const reason = draft.reason === 'missing' ? '原来的便签已经不在了' : '那一格已经换成了别的组件';
  return <section className="dui-drafts" role="status">
    <div className="dui-label">有一段便签草稿没写进去 —— {reason}（不会自动复活它）</div>
    <textarea value={draft.text} readOnly aria-label="未提交的便签草稿" maxLength={2000} />
    <div className="dui-drafts-actions">
      {/* 复制只认系统回执：await 成功才敢说"已复制" */}
      <button onClick={() => { void navigator.clipboard?.writeText(draft.text).then(() => setCopied(true), () => setCopied(false)); }}>{copied ? '已复制' : '复制草稿'}</button>
      <button onClick={onDrop}>丢弃草稿</button>
    </div>
  </section>;
}

function Face({ node, desk, path = [] }: { node: Node; desk: Desk; path?: number[] }) {
  if (node.component === 'calendar') return <Calendar node={node} />;
  if (node.component === 'clock') return <Clock node={node} />;
  if (node.component === 'column') return <div className="dui-column">{node.children?.map((child, i) => <Face key={i} node={child} desk={desk} path={[...path, i]} />)}</div>;
  if (node.component === 'text') return <div className="dui-text">{node.props.text}</div>;
  return <Note node={node} path={path} desk={desk} />;
}
export default function DesktopUI({ panel, setText, patchNote }: PanelFaceProps) {
  let document: Document;
  try { document = parse(panel.spec.text); } catch { return <div className="dui-text">组件配置有误，请点击编辑修改。</div>; }
  /**
   * 没提交成的便签草稿按**节点路径**记（不是按面板记别的什么状态）：
   * 同一张便签的下一份草稿会顶掉上一份，这里只留"还没落地的那一张"。
   */
  const [drafts, setDrafts] = React.useState<Record<string, NoteDraft>>({});
  const desk: Desk = {
    drafts,
    editDraft(path, text) {
      const key = pathKey(path);
      setDrafts(prev => (Object.hasOwn(prev, key) ? { ...prev, [key]: { ...prev[key], text } } : prev));
    },
    dropDraft(path) {
      const key = pathKey(path);
      setDrafts(prev => {
        if (!Object.hasOwn(prev, key)) return prev;
        const { [key]: _gone, ...rest } = prev;
        return rest;
      });
    },
    submit(path, value, baseline) {
      const key = pathKey(path);
      /*
       * **可选接口**：老一点的面板宿主没给 patchNote（比如脱离本体单独渲染的那条路）。
       * 那种时候退回 setText(整份串)，但**只在这条回退路上**，且明知会整份写 ——
       * 真正要修的就是主进程显式支持下这东西（见 shared/desktop-note）。
       */
      if (!patchNote) {
        const copy: Document = JSON.parse(JSON.stringify(document));
        let target: Node = copy.root;
        for (const i of path) target = target.children![i];
        target.props.text = value;
        setText(JSON.stringify(copy));
        return;
      }
      void patchNote(path, value, baseline).then(result => {
        if (result.ok) {
          /*
           * 写成了 / 本来就是这个内容：这条草稿就地清掉，界面回到主进程给的那一份。
           * 主进程只在**真的改了字**时才 broadcast，`changed:false` 时 `panel.spec.text`
           * 还是旧值 —— 内容一样，所以直接以"已落地"的身份把草稿摘掉就行。
           */
          setDrafts(prev => {
            if (!Object.hasOwn(prev, key)) return prev;
            const { [key]: _done, ...rest } = prev;
            return rest;
          });
          return;
        }
        setDrafts(prev => ({ ...prev, [key]: { path, text: value, reason: result.reason ?? 'conflict', current: result.current } }));
      }, error => {
        setDrafts(prev => ({ ...prev, [key]: { path, text: value, reason: 'conflict', current: String(error?.message || error) } }));
      });
    },
  };
  const orphans = Object.values(drafts).filter(draft => draft.reason === 'missing' || draft.reason === 'kind-changed');
  return <div className="dui" data-fit="off">
    <Face node={document.root} desk={desk} />
    {orphans.map(draft => <OrphanDraft key={pathKey(draft.path)} draft={draft} onDrop={() => desk.dropDraft(draft.path)} />)}
  </div>;
}
