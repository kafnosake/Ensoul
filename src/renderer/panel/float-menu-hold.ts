import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { FLOAT_INTERACTIVE } from './useFloatUnlock';

/**
 * 触屏 / 触控笔的「长按 = 右键」—— **只负责把菜单叫出来**，菜单本身不在这儿。
 *
 * 锁定的悬浮面板上没有任何控件（桌面歌词那条规矩：它只是一块内容，误碰不动它），
 * 所以触屏用户既没有键盘、也没有右键，panel 管理菜单根本没有入口。
 * 手机上「右键」的等价物就是长按，于是在这块面板自己身上补一条：
 * 按住 ~600ms 不动 → 走和标签右键**同一个**菜单（`DockTree` 的 ctx-menu）。
 *
 * ══ 三条分寸（都和"别跟内容抢"有关）═════════════════════════════════════
 *
 *   1. **只认非鼠标指针**。鼠标的右键那条路是长按手势（`useFloatUnlock`），一个字不动。
 *   2. **不 preventDefault**：面板正文要能滚、能点、能选字。这里只是"在旁边看着"，
 *      长按成了才在**捕获阶段**把紧随其后的那一次 click 吞掉 —— 否则等于
 *      「开了菜单，同时又把下面那一格点了一下」。
 *   3. **点在内容自己的控件上就让路**（按钮 / 输入框 / 可编辑区，见 FLOAT_INTERACTIVE）：
 *      那是它的点击，不是"面板空白处的长按"。
 */
const TOUCH_HOLD_MS = 620;
const MOVE_TOLERANCE = 8;
/** 长按成了之后，多久之内的那一次 click 算"这次长按的尾巴" */
const SWALLOW_MS = 700;

interface Hold {
  pointerId: number;
  x: number;
  y: number;
  timer: number;
}

export function useFloatMenuHold(
  target: RefObject<HTMLElement | null>,
  enabled: boolean,
  onOpen: (clientX: number, clientY: number) => void,
) {
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const hold = useRef<Hold | null>(null);
  const swallowUntil = useRef(0);

  useEffect(() => {
    const el = target.current;
    if (!el || !enabled) return;

    const clear = () => {
      const h = hold.current;
      hold.current = null;
      if (h) window.clearTimeout(h.timer);
    };

    const down = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') return;
      const hit = event.target as Element | null;
      if (hit?.closest?.(FLOAT_INTERACTIVE)) return;
      clear();
      const x = event.clientX;
      const y = event.clientY;
      const timer = window.setTimeout(() => {
        hold.current = null;
        // 这一下长按就是"右键"：紧跟的 click 不许再落到内容上
        swallowUntil.current = performance.now() + SWALLOW_MS;
        openRef.current(x, y);
      }, TOUCH_HOLD_MS);
      hold.current = { pointerId: event.pointerId, x, y, timer };
    };

    const move = (event: PointerEvent) => {
      const h = hold.current;
      if (!h || event.pointerId !== h.pointerId) return;
      if (Math.hypot(event.clientX - h.x, event.clientY - h.y) > MOVE_TOLERANCE) clear();
    };

    const stop = (event: PointerEvent) => {
      const h = hold.current;
      if (!h || event.pointerId !== h.pointerId) return;
      clear();
    };

    const swallowClick = (event: Event) => {
      if (performance.now() > swallowUntil.current) return;
      swallowUntil.current = 0;
      event.stopPropagation();
      event.preventDefault();
    };

    // 只在这块面板自己身上挂 pointerdown（别的面板、别的窗口一概不碰）
    el.addEventListener('pointerdown', down, true);
    el.addEventListener('click', swallowClick, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    return () => {
      el.removeEventListener('pointerdown', down, true);
      el.removeEventListener('click', swallowClick, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      clear();
    };
  }, [target, enabled]);
}
