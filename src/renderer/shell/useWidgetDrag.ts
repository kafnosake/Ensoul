import React from 'react';
import type { Panel } from '../../shared/types';
import { api } from '../core/api';

export function useWidgetDrag(panel: Panel | undefined) {
  const pointer = React.useRef<{ id: number; target: HTMLDivElement } | null>(null);
  const frame = React.useRef(0);
  const panelId = panel?.id;
  const end = () => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const capture = pointer.current;
    pointer.current = null;
    if (!capture) return;
    if (capture.target.hasPointerCapture(capture.id)) capture.target.releasePointerCapture(capture.id);
    api.window.endDrag();
  };
  React.useEffect(() => {
    const cancel = () => end();
    window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('blur', cancel); end(); };
  }, [panelId]);
  const finish = (event: React.PointerEvent<HTMLDivElement>) => {
    if (pointer.current?.id === event.pointerId) end();
  };
  return {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!panel?.widget?.card || event.button !== 0 || pointer.current !== null) return;
      /**
       * **只认这张卡片自己那块 DOM 上的按下**。
       *
       * 挂件里也有 portal 到 body 的浮层（模型菜单、引用选择器那类，见 ui/popover.tsx）：
       * React 的事件会顺着组件树冒到这儿，可它们的 DOM 根本不在卡片里 ——
       * 在浮层空白处按一下，整张卡片就被当成"要拖动"，窗口跟着跑。
       * 卡片真身包不住的东西，一律不是"按在卡片上"。
       */
      if (!event.currentTarget.contains(event.target as Node)) return;
      if ((event.target as Element).closest('button, input, textarea, select, a, [role="button"], [contenteditable="true"], [data-desktop-interactive], .widget-tools')) return;
      /**
       * 这一处**明确允许选文字**（`user-select: text`）就别把窗口拖起来。
       * 否则在卡片里按下、往斜里一拖，本意是选中一句话，结果整张卡片跟着指针走，
       * 手一松还停在别处 —— 看着就是"我想复制，卡片却自己跑了"。
       * 卡面根上那句 `user-select: none` 是默认（拖动才是主操作），只有真允许选的地方才放开。
       */
      try {
        const sel = getComputedStyle(event.target as Element).userSelect;
        if (sel === 'text' || sel === 'all') return;
      } catch {
        /* 取不到计算样式就照旧 */
      }
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      pointer.current = { id: event.pointerId, target: event.currentTarget };
      api.window.beginDrag();
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      if (pointer.current?.id !== event.pointerId || frame.current) return;
      frame.current = requestAnimationFrame(() => { frame.current = 0; api.window.moveDrag(); });
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
  };
}
