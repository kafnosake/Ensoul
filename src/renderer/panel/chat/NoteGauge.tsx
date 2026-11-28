import React, { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import type { PanelNote } from '../../../shared/types';
import { t } from '../../core/i18n';
import { imeOwnsKey } from './imeKeys';

/**
 * 便签刻度 —— 贴在**消息列右边缘**外侧那道留白里的一条细刻痕，
 * 不占宽度、不挡视线。
 *
 * 一条便签一个刻度，越新的越靠下。鼠标指到**这一带**（不用正好指到那一格），
 * 最近的那一格就吸过来亮起来，那一条的内容在左边摊开；点一下可以把卡片钉住。
 *
 * 刻度**不表示进度** —— 它就是个把手。挂着自己那句话的回答标记时亮一点，
 * 一眼能看出哪几条有内容（这一轮还没答完的那几条是暗的）。
 *
 * ── 为什么只摆最近的 ──────────────────────────────────────────────────
 *
 * 摆满几十格的时候，整条带子既长又密，每一格细得像头发丝 —— 点不中，
 * 也认不出。而且条数每多一条，整串的排法就跟着变一次。所以这里只摆最近
 * VISIBLE 条（带子居中摆，格子照旧旧在上、新在下），更早的收起来，顶上留一格
 * 极小的提示说明"还有几条"。
 *
 * 为什么不是"右边一栏"：一栏要吃掉一两百像素，为了几条便签把对话挤窄，本末倒置 ——
 * 这条东西**占据的宽度是 0**：它盖在会话区右边缘上，会话区该多宽还是多宽。
 *
 * **一条便签都没有的时候也照样摆出来**（只是空着）：文件面板里会话区的右边缘
 * 本来什么都没有，用户会以为"这一块根本没有控制"。空着的那条轨道 + 那两条拖边
 * 一起，才说明得清"这里能拖"。有便签时才有刻痕 —— 那是数据的事，不是控制的事。
 */

/** 一次最多摆几格 —— 便签是"最近定过什么事"的记录，不是全史 */
const VISIBLE = 30;
/** 吸附半径：鼠标离最近那一格中心超过这么多像素，就当没指着它 */
const SNAP = 72;

/** 对外只给一件事：把焦点**送回**当初打开的那一格（卡片按 Escape 时用） */
export type NoteGaugeHandle = { focusBack(): void };

/**
 * 一条便签的**稳定身份**。
 *
 * 便签没有 id（数据形状见 shared/types 的 PanelNote：只有 at / text / marks），
 * 而 `at` 是插件落笔那一刻的时间戳，天然就是"这一条"的凭据，比数组下标可靠得多 ——
 * 下标会随着"新的一条挤进来、最旧的一条被收起来"整体平移，拿下标记位置，
 * 用户按 Enter 就会打开另一条的东西。
 */
export function noteKey(n: PanelNote): string {
  return `${Number(n.at) || 0}\u0000${n.text}`;
}

/** 读屏念的那一句得能一口气听完 —— 太长的便签只念开头 */
function brief(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 40 ? `${one.slice(0, 40)}…` : one;
}

/**
 * 原来那一格被挤掉了，落哪一条：**按时间最近**，同时距取下标最近的。
 *
 * 为什么不直接用"第几条"：那正是这条轨道（按最近 VISIBLE 条裁剪）最容易出错的地方 ——
 * 新便签一进来，整串下标统统 +1，用下标记位置就会平移到隔壁那条。
 */
function nearestIndex(list: PanelNote[], at: number, idx: number): number {
  let best = -1;
  let bestGap = Infinity;
  let bestStep = Infinity;
  for (let i = 0; i < list.length; i += 1) {
    const gap = Math.abs((Number(list[i].at) || 0) - at);
    const step = Math.abs(i - idx);
    if (gap < bestGap || (gap === bestGap && step < bestStep)) {
      best = i;
      bestGap = gap;
      bestStep = step;
    }
  }
  return best;
}

export const NoteGauge = forwardRef<NoteGaugeHandle, {
  notes: PanelNote[];
  onHover(note: PanelNote | null, el?: HTMLElement | null): void;
  /** fromKeyboard = 这一下是键盘按 Enter 打开的（要把焦点送进卡片，鼠标点的不抢焦点） */
  onPick(note: PanelNote, el: HTMLElement, fromKeyboard?: boolean): void;
}>(function NoteGauge({ notes, onHover, onPick }, ref) {
  const ticks = useRef<(HTMLElement | null)[]>([]);
  const box = useRef<HTMLDivElement | null>(null);
  /** 给刻度用的 id 前缀 —— activedescendant 与读屏要用，同一块面板里只能有一份 */
  const idBase = `note-gauge-${React.useId().replace(/[^A-Za-z0-9_-]+/g, '')}`;
  const hotRef = useRef(-1);
  const [hot, setHot] = useState(-1);
  /**
   * 键盘那一路选的是哪一条 —— **存稳定身份，不存下标**。
   *
   * 这条轨道每 1.5 秒重读一次便签文件（见 useNotes），新的一条进来、最旧的一条被
   * 收起来时，整串下标统统平移。用下标记位置的话，用户按 Enter 打开的就是隔壁那条。
   */
  const [curKey, setCurKey] = useState<string | null>(null);
  /** 上一次定位的坐标（时间戳 + 当时的序号）—— 万一那条真被挤掉了，靠它落到最近的 */
  const curSpot = useRef({ at: 0, idx: -1 });
  /**
   * 「这次聚焦是从卡片退回来的」—— 那时候**不要再把内容摊开一遍**。
   *
   * 用户按 Escape 是冲着"把这张卡收起来"去的；焦点回到刻度上又会触发一次
   * hover 摊开，画面上看起来就跟没关上一样。
   */
  const quietFocus = useRef(false);

  const empty = notes.length === 0;
  const shown = notes.length > VISIBLE ? notes.slice(-VISIBLE) : notes;
  const more = notes.length - shown.length;
  ticks.current.length = shown.length;

  /** 当前项的下标：先按稳定身份找；找不到（那条被挤掉了）就落到时间最近的那一条 */
  const curIdx = (() => {
    if (curKey === null || shown.length === 0) return -1;
    const exact = shown.findIndex((n) => noteKey(n) === curKey);
    if (exact >= 0) return exact;
    return nearestIndex(shown, curSpot.current.at, curSpot.current.idx);
  })();

  useImperativeHandle(ref, () => ({
    focusBack() {
      /* 从卡片退回来：焦点落回轨道，但**别再摊开一次**（那看起来就跟没关上一样） */
      quietFocus.current = true;
      box.current?.focus();
    },
  }), []);

  /** 选一条（键盘那一路的入口）：记身份 + 记坐标 + 把内容像鼠标指上去那样摊开 */
  const pick = (i: number) => {
    if (i < 0 || i >= shown.length) return;
    curSpot.current = { at: Number(shown[i].at) || 0, idx: i };
    setCurKey(noteKey(shown[i]));
    onHover(shown[i], ticks.current[i] ?? null);
  };
  /**
   * 键盘那一路：进入 / 上下 / 打开 / 退出。
   *
   * 这里**不给每个刻度加 tabIndex** —— 三十格就是三十个 Tab 停靠点，
   * 光从这条轨道旁边过一遍要按三十次；而刻度本来也不是控件，是"把手"。
   * 整条轨道只算**一个**停靠点，进到里面之后方向键才逐条走。
   */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    /* 输入法占着这一下（组合中 / 候选刚在同一拍里确认完）→ 整个让给 IME。
       Enter 与 Escape 都在 imeKeys 的管辖范围内，别的键它不管、照常往下走。 */
    if (imeOwnsKey(e, 0)) return;
    const n = shown.length;
    if (n === 0) {
      /* 一条都没有的时候，这条轨道只是个"这里没有内容"的标记，什么键都不用管 */
      return;
    }
    // 默认落在最新那一条（新的一条在最下面，用户要看的通常就是它）
    const from = curIdx >= 0 ? curIdx : n - 1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const to = Math.max(0, Math.min(n - 1, from + (e.key === 'ArrowDown' ? 1 : -1)));
      pick(to);
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      pick(e.key === 'Home' ? 0 : n - 1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const i = curIdx >= 0 ? curIdx : n - 1;
      const el = ticks.current[i] ?? null;
      /* 一是**从键盘**打开的：卡片要接走焦点，用户才能立刻读到内容并按时 Shift+Tab 回来 */
      if (el) onPick(shown[i], el, true);
      return;
    }
    if (e.key === 'Escape') {
      /* 本来就在轨道上 —— 这里只负责把摊开的卡片收回去（焦点不动） */
      e.preventDefault();
      onHover(null, null);
      return;
    }
    /* Tab 不拦：用户只是路过这一带，不该被扣在这儿 */
  };

  /** 焦点进来：把当前项亮起来（还没选过就落在最新一条上） */
  const onFocus = () => {
    if (empty) return;
    if (quietFocus.current) {
      /* 从卡片退回来的那一趟：只把当前项继续亮着，不再摊开 */
      quietFocus.current = false;
      if (curIdx < 0) pick(shown.length - 1);
      return;
    }
    pick(curIdx >= 0 ? curIdx : shown.length - 1);
  };

  /** 键盘焦点离开轨道：把摊开的那张收回去（鼠标那一路由 onMouseLeave 管） */
  const onBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    /* 焦点挪进卡片（Enter 打开）那一下不算离开 —— 否则卡片刚开就被收掉 */
    const next = e.relatedTarget as HTMLElement | null;
    if (next && next.closest && next.closest('.note-pop')) return;
    mark(-1);
  };

  const curNote = curIdx >= 0 ? shown[curIdx] : null;

  /**
   * 鼠标在这一带的哪个高度 → 指着哪一格。
   * **按最近的算**，不是"进了那一格才算"：刻度只有几个像素高，
   * 要求用户把鼠标停在它上面，等于要求他做一次瞄准。
   */
  const aim = (clientY: number) => {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < shown.length; i++) {
      const el = ticks.current[i];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const d = Math.abs(clientY - (r.top + r.height / 2));
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return bestD <= SNAP ? best : -1;
  };

  /** 换一格才通知外面 —— 同一格上晃来晃去不该反复重渲染 */
  const mark = (i: number) => {
    if (i === hotRef.current) return;
    hotRef.current = i;
    setHot(i);
    onHover(i >= 0 ? shown[i] : null, i >= 0 ? ticks.current[i] : null);
  };

  return (
    <div
      ref={box}
      className={`note-gauge${empty ? ' is-empty' : ''}`}
      title={empty ? t('拖这条边改列宽') : `便签 ${notes.length} 条`}
      /* 空轨道**不进 Tab 序列** —— 它这时候只是个"这里没有内容"的标记，
         让它抢一次 Tab 停靠点，用户按过去什么也做不了。 */
      tabIndex={empty ? undefined : 0}
      role={empty ? undefined : 'listbox'}
      aria-label={
        empty
          ? undefined
          : curNote
            ? t('便签刻度，共 {n} 条，第 {i} 条：{s}', { n: notes.length, i: curIdx + 1, s: brief(curNote.text) })
            : t('便签刻度，共 {n} 条', { n: notes.length })
      }
      /* 当前项用 activedescendant 报出去：焦点始终留在这条轨道上（一格都不加 tabIndex），
         读屏却知道用户现在指着第几条。 */
      aria-activedescendant={!empty && curIdx >= 0 ? `${idBase}-${curIdx}` : undefined}
      aria-describedby={empty ? undefined : `${idBase}-help`}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
      onMouseMove={empty ? undefined : (e) => mark(aim(e.clientY))}
      onMouseLeave={empty ? undefined : () => mark(-1)}
      onClick={
        empty
          ? undefined
          : (e) => {
              const i = aim(e.clientY);
              const el = ticks.current[i];
              /* 鼠标点击照旧**不抢焦点**（原手感），所以第三个参数不给 */
              if (i >= 0 && el) onPick(shown[i], el);
            }
      }
    >
      {!empty && (
        <span id={`${idBase}-help`} className="note-gauge-help">
          {t('方向键逐条浏览，回车打开，Esc 收起')}
        </span>
      )}
      {more > 0 && <span className="note-tick is-more" title={t('还有 {n} 条更早的', { n: more })} />}
      {shown.map((n, i) => (
        <span
          key={noteKey(n)}
          id={`${idBase}-${i}`}
          role={empty ? undefined : 'option'}
          aria-selected={i === curIdx ? true : undefined}
          ref={(el) => {
            ticks.current[i] = el;
          }}
          className={`note-tick${n.marks.length ? ' has-marks' : ''}${i === hot ? ' is-hot' : ''}${i === curIdx ? ' is-current' : ''}`}
        />
      ))}
    </div>
  );
});
