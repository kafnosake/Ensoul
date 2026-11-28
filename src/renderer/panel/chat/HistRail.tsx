import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Panel } from '../../../shared/types';
import { SESSION_GUTTER, SESSION_W } from './constants';
import { sendHistCmd, useHist, type HistEntry } from './useHist';
import { zoomScale } from '../../ui/zoom-space';
import { IconClose, IconSearch } from '../../ui/icons';
import { t } from '../../core/i18n';
import type { SchedItem } from './useSched';
import { SchedCards } from './SchedCards';
import { imeOwnsKey, isImeComposing } from './imeKeys';

/**
 * 历史会话 —— 挂在**会话区左边界**上的一道原生小栏，跟右边缘那条便签刻度同一族。
 *
 * ── 它挂在哪 ──────────────────────────────────────────────────────────
 * 消息列是**居中**的（--col-w），所以列左边缘外侧有一整片留白。它就住在那片留白里，
 * **紧贴列左边缘**（左边距 = 列左缘 - 它自己 - 一道缝），垂直居中排列。
 * 不是面板最左边（面板宽 2145、列 760 的时候两者差着几百像素，看着像贴在屏幕上），
 * 也不是浮窗 —— 所以**没有边框、没有圆角、没有投影**，就是一列裸文字。
 *
 * ── 一版一行，点一下跳过去 ────────────────────────────────────────────
 * 按时间分组（今天 / 昨天 / 7 天内 / 更早），行上写标题（模型起的；没起就退回
 * 显示开头那句）。==点一行 = 中间的会话跳过去==：插件把面板的 chat 换成那一段。
 * 这才是"回档"，跟"就地展开只读一份"是两回事。
 *
 * 行内只显示标题，使文字靠近消息列。插件继续保留来源，用于去重。
 *
 * 几个动作都在「⋯」里（右键一行也出同一个菜单），走命令文件递回插件：
 * 重命名（就地输入）· 多选 · 删除。**排序不用菜单** —— 直接把那一行拖走就是了。
 *
 * ── 字挨着列 ──────────────────────────────────────────────────────────
 * 这一栏挂在列的**左**边，所以"贴着列缘"= **右对齐**：标题的字右端落在
 * 离列缘一道缝的地方，多长多短都一样。左对齐时字头永远在栏的最左边，
 * 那才是"离得远"。
 *
 * ── 栏宽计算 ─────────────────────────────────────────────────────────
 *   列左边的留白 ≥ 188px  → 一栏 176px
 *   留白在 120~188 之间   → ==先把字挤窄==（跟着缩到刚好塞得下）
 *   留白 < 120px          → ==整栏让位、直接隐藏==（会话列铺开优先）
 * 量的是列左边那片留白的实际宽度 = (容器宽 - 列宽) / 2，ResizeObserver 跟着 ——
 * 拖列宽、拉窗口、切面板都跟手。
 */

/** 一栏默认多宽 */
const RAIL_W = 176;
/** 再窄就不成句了 —— 到这儿就让位，直接隐藏 */
const RAIL_MIN = 120;
/** 跟消息列之间至少留这么一道缝 */
const GAP = 12;

/** 分组：今天 / 昨天 / 7 天内 / 更早 —— 跟 deepseek 那个侧栏一个分法 */
function groupOf(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = d.getTime();
  if (day >= day0) return t('今天');
  if (day >= day0 - 86400000) return t('昨天');
  if (day >= day0 - 7 * 86400000) return t('7 天内');
  return t('更早');
}

function openingText(e: HistEntry): string {
  const head = e.msgs.find(m => m.role === 'user') ?? e.msgs[0];
  return (head?.content ?? '').replace(/\s+/g, ' ');
}

/** 行上写什么：模型起的标题；还没起就退回挑第一次开口那句 */
function label(e: HistEntry): string {
  return e.title || openingText(e).slice(0, 60) || t('（没有正文）');
}

export function HistRail({ panel, showHist = true, scheds = [] }: { panel: Panel; showHist?: boolean; scheds?: SchedItem[] }) {
  const entries = useHist(panel.id);
  /** 这一栏能给多宽（量出来的），null = 还没量到 */
  const [room, setRoom] = useState<number | null>(null);
  /** 正在就地改名的那一行 */
  const [editing, setEditing] = useState('');
  const [draft, setDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [commandError, setCommandError] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [filterQuery, setFilterQuery] = useState('');
  const [filterKey, setFilterKey] = useState('');
  const filterListId = useId();
  const filterButton = useRef<HTMLButtonElement>(null);
  const filterActive = useRef<HTMLButtonElement>(null);
  const filterComposing = useRef(false);
  const filterImeEnded = useRef(0);
  const filterRequest = useRef<symbol | null>(null);
  /** 多选：挑中的 key */
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [multi, setMulti] = useState(false);
  /** 行上的小菜单（重命名 / 多选 / 删除）—— 悬停那颗「⋯」或右键一行 */
  const [menu, setMenu] = useState<{ e: HistEntry; x: number; y: number } | null>(null);
  /** 拖拽排序：正被拖的那一行 */
  const [drag, setDrag] = useState('');
  /** 这一栏的根节点 —— 量宽度看的是它的父节点（.dock-body） */
  const box = useRef<HTMLDivElement | null>(null);
  /** 本栏根节点 —— 量缩放倍率要从这里上溯（见 ui/zoom-space.ts） */
  const root = useRef<HTMLDivElement | null>(null);

  /**
   * 重命名那只编辑框的四只开关（判据正文见 imeKeys.ts）：
   *   · `composingRef` —— 正在输入法组合（敲拼音、挑候选字）；
   *   · `imeEndedRef` —— 组合刚结束的时刻。Chromium 在 Windows 上会把 compositionend
   *     排在「确认候选」那次 keydown **之前**，只看 isComposing 会把确认当成提交；
   *   · `settledRef` —— 这一轮编辑已经结算过（提交 / 取消）。一次回车之后紧跟的失焦
   *     不许再提交第二遍；
   *   · `pendingBlurRef` —— 组合期间就失焦的那一次：先不结算，等 compositionend
   *     拿到完整标题再走正常提交。半个词、半句拼音一个字都不落盘。
   */
  const composingRef = useRef(false);
  const imeEndedRef = useRef(0);
  const settledRef = useRef(false);
  const pendingBlurRef = useRef<string | null>(null);
  const renameAttempt = useRef(0);

  useEffect(() => {
    renameAttempt.current += 1;
    setEditing('');
    setSavingTitle(false);
    setCommandError('');
    closeFilter(false);
    setPicked(new Set());
    setMulti(false);
    setMenu(null);
  }, [panel.id]);

  /**
   * 量自己挂的那个容器（.dock-body）：它是**容器本身**的宽度，跟这一栏开不开、
   * 列拖多宽都无关（这一栏是绝对定位，不吃它的地方）。列宽 = min(拖出来的宽度,
   * 容器宽 - 两边留白)（跟 chat.css 里的 --col-w 同一条式子），
   * 留白 = (容器宽 - 列宽) / 2 —— 那就是列左边空出来的那一半，这一栏就住这里。
   */
  useLayoutEffect(() => {
    const el = box.current?.parentElement ?? null;
    if (!el) return;
    const measure = () => {
      // rect 是屏幕单位，而下面要跟 chatW / SESSION_W / GUTTER 这些内部 px 比大小 —— 先换算
      const w = el.getBoundingClientRect().width / zoomScale(el);
      if (!w) return;
      // 停靠侧面时消息列铺满整栏，「列左边那条缝」没有了 —— room 会算成负数、
      // 整栏被 is-hidden 藏掉。这一栏于是改成盖在消息上的浮层（见 histconv.css），
      // 宽度按它自己来，不必再从留白里量。
      // 停靠侧面：这一栏**自己占一栏**（不再浮在消息上，见 histconv.css 侧栏那段），
      // 宽度不能按"留白"算 —— 那是给贴底部那种居中列准备的。侧面取栏宽的一半，
      // 上限仍是 176：栏被拖窄时它跟着让，别把消息区挤没。
      if (panel.chatSide) return setRoom(Math.max(RAIL_MIN, Math.min(RAIL_W, w * 0.5)));
      const col = Math.min(panel.chatW ?? SESSION_W, w - SESSION_GUTTER * 2);
      setRoom((w - col) / 2 - GAP);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [panel.chatW, panel.chatSide, panel.id]);

  // 关掉小菜单：点别处、按 Esc 都收
  useEffect(() => {
    if (!menu) return;
    const away = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null);
    window.addEventListener('pointerdown', away);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', away);
      window.removeEventListener('keydown', key);
    };
  }, [menu]);

  /** 新的在最上面（跟读文章一个方向：越往下越旧）；手动拖过之后以 ord 为准 */
  const list = [...entries].sort((a, b) => b.ord - a.ord || b.to - a.to);

  /**
   * 宽度：留白够就 176，挤得动就跟着缩（量不到时先按 176 画）。
   * 不设下限 —— 这一栏是绝对定位在留白里的，宽度超过留白就会盖住消息列，
   * 那比"窄"糟糕得多。窄就窄着画：卡片自己换行，字还是看得见的。
   */
  const width = room == null ? RAIL_W : Math.min(RAIL_W, room);
  /**
   * 留白不够就**让位**（会话列铺开优先）。但元素本身还得在 —— 它是量宽度的
   * 那只耳朵：真把它从树上摘掉，ResizeObserver 就断了，窗口再拉大也回不来。
   * 所以是 display:none，不是不渲染。
   *
   * **例外：这条会话挂着定时任务时不让位。** 让位的意思是"会话列优先"，可那几张
   * 任务卡一旦被藏起来，用户就再也看不到"这个会话有活儿在自动跑"—— 那是他自己的
   * 东西，不该因为面板窄了两个像素就消失。窄就窄着画（卡片跟着栏宽缩）。
   */
  const hidden = room != null && room < RAIL_MIN && !scheds.length;

  const sendCommand = async (cmd: Parameters<typeof sendHistCmd>[1]) => {
    setCommandError('');
    try {
      await sendHistCmd(panel.id, cmd);
      return true;
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const canFilter = showHist && (room == null || room >= RAIL_MIN);
  const filtering = canFilter && filterOpen;
  const terms = filtering && filterQuery.trim() ? filterQuery.trim().toLocaleLowerCase().split(/\s+/) : [];
  const matches = terms.length ? list.filter(entry => {
    const text = (entry.title + ' ' + openingText(entry).slice(0, 160)).toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }) : list;
  const filterIndex = filtering ? Math.max(0, matches.findIndex(entry => entry.key === filterKey)) : 0;
  const activeMatch = filtering ? matches[filterIndex] : undefined;
  const matchId = (index: number) => filterListId + '-' + index;

  useEffect(() => {
    if (filterOpen && !filtering) closeFilter(false);
  }, [filterOpen, filtering]);

  useLayoutEffect(() => {
    if (filtering) filterActive.current?.scrollIntoView({ block: 'nearest' });
  }, [filtering, activeMatch?.key]);

  function closeFilter(restoreFocus = true) {
    setFilterOpen(false);
    setFilterText('');
    setFilterQuery('');
    setFilterKey('');
    filterComposing.current = false;
    filterImeEnded.current = 0;
    filterRequest.current = null;
    if (restoreFocus) filterButton.current?.focus({ preventScroll: true });
  }

  function updateFilter(value: string) {
    setFilterQuery(value);
    setFilterKey('');
  }

  function pickFiltered(entry: HistEntry) {
    if (filterComposing.current || filterRequest.current) return;
    if (entry.isCurrent) {
      closeFilter();
      return;
    }
    const request = Symbol();
    filterRequest.current = request;
    void sendCommand({ kind: 'jump', key: entry.key }).then(ok => {
      if (filterRequest.current !== request) return;
      filterRequest.current = null;
      if (ok) closeFilter();
    });
  }

  function onFilterKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    const { key } = event;
    if (filterComposing.current || imeOwnsKey(event, filterImeEnded.current)) {
      if (!filterComposing.current && !isImeComposing(event)) filterImeEnded.current = 0;
      if (key === 'Enter' || key === 'Escape') event.stopPropagation();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (key === 'Escape') closeFilter();
    else if (key === 'Enter' && activeMatch) pickFiltered(activeMatch);
    else if ((key === 'ArrowUp' || key === 'ArrowDown') && activeMatch) {
      const next = Math.max(0, Math.min(matches.length - 1, filterIndex + (key === 'ArrowUp' ? -1 : 1)));
      setFilterKey(matches[next].key);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  /** 拖完把新次序递回去 —— 从**上到下**给 key，插件那边按它定名次 */
  const drop = (targetKey: string) => {
    if (!drag || drag === targetKey) return setDrag('');
    const keys = list.map((x) => x.key);
    const from = keys.indexOf(drag);
    const to = keys.indexOf(targetKey);
    if (from < 0 || to < 0) return setDrag('');
    keys.splice(to, 0, ...keys.splice(from, 1));
    setDrag('');
    void sendCommand({ kind: 'reorder', keys });
  };

  /** 开一轮编辑：四只开关复位（上次那次编辑的结算痕迹不许漏到这一次） */
  const beginRename = (e: HistEntry) => {
    renameAttempt.current += 1;
    setSavingTitle(false);
    setCommandError('');
    settledRef.current = false;
    pendingBlurRef.current = null;
    composingRef.current = false;
    imeEndedRef.current = 0;
    setDraft(e.title || label(e));
    setEditing(e.key);
  };

  /**
   * 重命名结算 —— **只认这一轮的第一下**（提交 或 取消）。
   *
   * 为什么要有这道门：回车提交会 setEditing('') 把编辑框摘掉，摘掉那一下浏览器还会
   * 派一次 blur；没有门的话同一次编辑被结算两遍。取消同理 —— 从前 Escape 只关框，
   * 紧接着的 blur 又把草稿提交了，"按 Esc 取消"其实根本没取消。
   *
   * `title` 只在一种地方给：组合期间就失焦的那次，等 compositionend 拿输入框的**真值**
   * （那时 draft 状态可能还差最后一拍）。
   */
  const finishRename = (e: HistEntry, how: 'commit' | 'cancel', title?: string) => {
    if (settledRef.current) return;
    settledRef.current = true;
    pendingBlurRef.current = null;
    const next = (title ?? draft).trim();
    if (how === 'cancel' || !next || next === e.title) {
      setEditing('');
      return;
    }
    const attempt = ++renameAttempt.current;
    setSavingTitle(true);
    void sendCommand({ kind: 'rename', key: e.key, title: next }).then(ok => {
      if (renameAttempt.current !== attempt) return;
      setSavingTitle(false);
      if (ok) setEditing('');
      else settledRef.current = false;
    });
  };

  const doRemove = (keys: string[]) => {
    if (!keys.length) return;
    void sendCommand({ kind: 'remove', keys }).then(ok => {
      if (!ok) return;
      setMulti(false);
      setPicked(new Set());
    });
  };

  let lastGroup = '';

  return (
    <div className={`hist-rail${hidden ? ' is-hidden' : ''}`} ref={box} style={{ width }}>
      {commandError && <div role="alert" style={{ color: 'var(--warn)' }}>{t('操作失败:')} {commandError}</div>}
      {!filtering && multi && (
        <div className="hist-multi">
          <span className="hist-multi-n">{t('已选')}{picked.size}</span>
          <button className="hist-multi-btn" title={t('全选')} onClick={() => setPicked(new Set(list.map((x) => x.key)))}>
            {t('全选')}
          </button>
          <button className="hist-multi-btn" title={t('取消')} onClick={() => { setMulti(false); setPicked(new Set()); }}>
            {t('取消')}
          </button>
          <button
            className="hist-multi-del"
            disabled={!picked.size}
            title={t('删除')}
            onClick={() => doRemove([...picked])}
          >
            {t('删除')}
          </button>
        </div>
      )}

      <div className="hist-scroll">
        {canFilter && (list.length > 1 || filtering) && (
          <div className={`hist-find${filtering ? ' is-open' : ''}`}>
            {filtering && (
              <input
                className="hist-find-input"
                type="search"
                role="combobox"
                aria-label={t('搜索历史会话')}
                aria-autocomplete="list"
                aria-expanded
                aria-controls={filterListId}
                aria-activedescendant={activeMatch ? matchId(filterIndex) : undefined}
                placeholder={t('标题或开头')}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                value={filterText}
                onChange={event => {
                  const value = event.currentTarget.value;
                  setFilterText(value);
                  if (!filterComposing.current) updateFilter(value);
                }}
                onCompositionStart={() => {
                  filterComposing.current = true;
                  filterImeEnded.current = 0;
                }}
                onCompositionEnd={event => {
                  const value = event.currentTarget.value;
                  filterComposing.current = false;
                  filterImeEnded.current = Date.now();
                  setFilterText(value);
                  updateFilter(value);
                }}
                onKeyDown={onFilterKeyDown}
              />
            )}
            <button
              className="hist-find-toggle"
              type="button"
              ref={filterButton}
              aria-label={t('搜索历史会话')}
              title={filtering ? t('关闭') : t('搜索历史会话')}
              aria-expanded={filtering}
              aria-controls={filtering ? filterListId : undefined}
              disabled={multi || Boolean(editing)}
              onClick={() => {
                if (filtering) closeFilter();
                else {
                  setMenu(null);
                  setDrag('');
                  setFilterOpen(true);
                }
              }}
            >
              {filtering ? <IconClose /> : <IconSearch />}
            </button>
          </div>
        )}
        {filtering && (
          <>
            <div id={filterListId} role="listbox" aria-label={t('搜索历史会话')}>
              {matches.map((entry, index) => (
                <button
                  key={entry.key}
                  id={matchId(index)}
                  ref={index === filterIndex ? filterActive : undefined}
                  className={`hist-row hist-result${entry.isCurrent ? ' is-current' : ''}`}
                  type="button"
                  role="option"
                  aria-selected={index === filterIndex}
                  tabIndex={-1}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => pickFiltered(entry)}
                >
                  <span className="hist-name" title={label(entry)}>{label(entry)}</span>
                </button>
              ))}
            </div>
            {!matches.length && <div className="hist-none" role="status">{t('没有匹配的历史会话')}</div>}
          </>
        )}
        {!filtering && showHist && list.length === 0 && (
          <div className="hist-none">{t('还没有历史。')}</div>
        )}
        {!filtering && showHist && list.map((e) => {
          const g = groupOf(e.to || e.from);
          const head = g !== lastGroup;
          lastGroup = g;
          const on = picked.has(e.key);
          return (
            <React.Fragment key={e.key}>
              {head && <div className="hist-group">{g}</div>}
              <div
                className={`hist-row${on ? ' is-picked' : ''}${e.isCurrent ? ' is-current' : ''}${drag === e.key ? ' is-drag' : ''}`}
                draggable={!multi}
                onDragStart={() => setDrag(e.key)}
                onDragEnd={() => setDrag('')}
                onDragOver={(ev) => ev.preventDefault()}
                onDrop={() => drop(e.key)}
                onClick={() => {
                  if (multi) {
                    setPicked((s) => {
                      const next = new Set(s);
                      if (next.has(e.key)) next.delete(e.key);
                      else next.add(e.key);
                      return next;
                    });
                    return;
                  }
                  if (editing === e.key) return;
                  if (e.isCurrent) return;
                  // 就是这一下：中间的会话跳过去（跳走之前插件会把当前这段收进历史）
                  void sendCommand({ kind: 'jump', key: e.key });
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  // 菜单是 fixed：面板缩放过之后 left/top 会被再乘一次倍率（实测），
                  // 先换回面板内部单位，指针和菜单才对得上
                  const k = zoomScale(ev.currentTarget as HTMLElement);
                  setMenu({ e, x: ev.clientX / k, y: ev.clientY / k });
                }}
                title={e.title ? `${e.title}\n（点一下跳过去 · 拖走改次序 · 右键更多）` : t('点一下跳过去')}
              >
                {editing === e.key ? (
                  <input
                    className="hist-rename"
                    autoFocus
                    value={draft}
                    readOnly={savingTitle}
                    onChange={(ev) => setDraft(ev.target.value)}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={(ev) => {
                      /*
                       * 组合结束：先把这一刻记下来（同拍那次 Enter/Escape 还要靠它认），
                       * 再拿输入框的真值补一次 draft —— 最后一拍可能还没跑到 onChange。
                       * 组合期间失焦的那次，等的是这里：只有到这会儿才有**完整**的标题，
                       * 半个词、半句拼音都不许落盘。
                       */
                      composingRef.current = false;
                      imeEndedRef.current = Date.now();
                      setDraft(ev.currentTarget.value);
                      if (pendingBlurRef.current === e.key) {
                        finishRename(e, 'commit', ev.currentTarget.value);
                      }
                    }}
                    onBlur={(ev) => {
                      // 组合中失焦：先挂着，等 compositionend 拿完整标题再提交（半成品不落盘）
                      if (composingRef.current) {
                        pendingBlurRef.current = e.key;
                        return;
                      }
                      finishRename(e, 'commit', ev.currentTarget.value);
                    }}
                    onClick={(ev) => ev.stopPropagation()}
                    onKeyDown={(ev) => {
                      /*
                       * 输入法还占着这一下（正在选词，或者候选刚在同一拍里确认完）→
                       * 整个让给 IME：不提交、不关框，也不吃掉按键。判据在 imeKeys.ts；
                       * `composingRef` 是第三路保险：某些输入法组合期发的 keydown 既不带
                       * isComposing 也不带 229，只靠事件标记会漏。
                       */
                      if (composingRef.current || imeOwnsKey(ev, imeEndedRef.current)) {
                        // "同拍那一只"只吃一次：紧接着的第二下 Enter 就是用户真的要提交了
                        if (!composingRef.current && !isImeComposing(ev)) imeEndedRef.current = 0;
                        return;
                      }
                      if (ev.key === 'Enter') {
                        ev.preventDefault();
                        finishRename(e, 'commit', ev.currentTarget.value);
                        return;
                      }
                      if (ev.key === 'Escape') {
                        ev.preventDefault();
                        finishRename(e, 'cancel');
                      }
                    }}
                  />
                ) : (
                  <span className="hist-name">{label(e)}</span>
                )}
                {!multi && (
                  <button
                    className="hist-more"
                    title={t('更多')}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                      const k = zoomScale(ev.currentTarget as HTMLElement);
                      setMenu({ e, x: Math.min(r.left / k - 90, window.innerWidth / k - 150), y: r.bottom / k + 2 });
                    }}
                  >
                    ⋯
                  </button>
                )}
              </div>
            </React.Fragment>
          );
        })}
      </div>

      {/* 只把当前面板的定时任务放在会话历史下方，空列表不渲染。 */}
      <SchedCards items={scheds} width={width} />

      {!filtering && menu && (
        <div
          className="hist-menu"
          ref={root}
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(ev) => ev.stopPropagation()}
        >
          <button
            onClick={() => {
              beginRename(menu.e);
              setMenu(null);
            }}
          >
            {t('重命名')}
          </button>
          <button
            onClick={() => {
              setMulti(true);
              setPicked(new Set([menu.e.key]));
              setMenu(null);
            }}
          >
            {t('多选')}
          </button>
          <button
            className="is-danger"
            onClick={() => {
              doRemove([menu.e.key]);
              setMenu(null);
            }}
          >
            {t('删除')}
          </button>
        </div>
      )}
    </div>
  );
}
