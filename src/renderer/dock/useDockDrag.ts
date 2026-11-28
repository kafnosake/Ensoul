import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { api } from '../core/api';
import { activateDockTab } from '../ui/active-panel';
import { scrollDraggedTab } from './tab-strip';
import { readClosingDraft } from '../panel/chat/drafts';
import {
  askForeignThrottled, barHitAt, groupBox, hitDock, isOutside, leftTabstrip, onlyTabs, placeDrag, readGroupDrafts, tabAnchor, willDetach,
  type DragSource, type DragState, type Host,
} from './drag';

export const DRAG_THRESHOLD = 6;
const MAIN_TEAR_PAD = 44;

interface Gesture {
  source: DragSource;
  pointerId: number;
  start: { x: number; y: number };
  x: number;
  y: number;
  moved: boolean;
  handedOff: boolean;
  frame: number;
  heartbeat: number;
  preview: DragState | null;
}

function hitAt(source: DragSource, from: Host, x: number, y: number): DragState {
  const outside = isOutside(x, y);
  const main = from.kind === 'main';
  const bar = main && !outside ? barHitAt(x, y, source.kind === 'component' ? source.componentId : undefined) : null;
  const raw = outside || bar ? null : hitDock(x, y);
  const tabId = source.kind === 'panel' || source.kind === 'tabs' ? source.tabId : undefined;
  const outOfBar = !outside && !bar && leftTabstrip(tabId, x, y, main ? MAIN_TEAR_PAD : undefined);
  return { source, from, x, y, hit: main ? raw : onlyTabs(raw), bar, outside, outOfBar };
}

function tear(source: DragSource) {
  if (source.kind !== 'panel' && source.kind !== 'tabs') return null;
  const box = { ...groupBox(source.tabId), ...tabAnchor(source.tabId, source.kind === 'panel' ? source.panelId : undefined) };
  if (source.kind === 'panel') {
    const draft = readClosingDraft(source.panelId);
    return draft === undefined ? api.panel.tear(source.panelId, box) : api.panel.tear(source.panelId, box, draft);
  }
  const drafts = readGroupDrafts(source.tabId);
  return drafts ? api.dock.tearTabs(source.tabId, box, drafts) : api.dock.tearTabs(source.tabId, box);
}

export function useDockDrag(shell: RefObject<HTMLDivElement>, floatingId?: string) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const pending = useRef<Gesture | null>(null);

  useEffect(() => {
    const host: Host = floatingId === undefined ? { kind: 'main' } : { kind: 'floating', windowId: floatingId };

    const clear = (g: Gesture, paint = true) => {
      pending.current = null;
      if (g.frame) cancelAnimationFrame(g.frame);
      if (g.heartbeat) clearInterval(g.heartbeat);
      const el = shell.current;
      if (el?.hasPointerCapture(g.pointerId)) el.releasePointerCapture(g.pointerId);
      if (paint) setDrag(null);
    };

    const publish = (g: Gesture, next: DragState) => {
      g.preview = next;
      setDrag(next);
    };

    let previousFrame = 0;
    const flush = (g: Gesture, time: number) => {
      const elapsed = previousFrame ? time - previousFrame : 16;
      previousFrame = time;
      g.frame = 0;
      if (g.handedOff) {
        api.window.tearMove();
        api.window.tearTick();
        if (host.kind === 'main' && g.preview) {
          const { x, y } = g;
          publish(g, { ...g.preview, x, y, bar: isOutside(x, y) ? null : barHitAt(x, y) });
        }
        return;
      }
      const next = hitAt(g.source, host, g.x, g.y);
      publish(g, next);
      if (willDetach(next)) {
        const handoff = tear(g.source);
        if (!handoff) return;
        g.handedOff = true;
        g.heartbeat = window.setInterval(() => api.window.tearTick(), 150);
        api.window.tearTick();
        const undo = (ok: boolean) => {
          if (!ok && pending.current === g) clear(g);
        };
        void handoff.then(undo, () => undo(false));
      } else if (next.hit?.mode === 'tabs' && g.source.kind === 'panel') {
        const rail = document.elementFromPoint(g.x, g.y)?.closest<HTMLElement>('.tabs');
        if (rail && scrollDraggedTab(rail, g.x, elapsed)) {
          g.frame = requestAnimationFrame(time => flush(g, time));
        }
      } else if (next.outside) {
        void askForeignThrottled()?.then(foreign => {
          if (pending.current !== g || !g.preview?.outside) return;
          publish(g, { ...g.preview, foreign });
        });
      }
    };

    const onMove = (e: PointerEvent) => {
      const g = pending.current;
      if (!g || e.pointerId !== g.pointerId) return;
      g.x = e.clientX;
      g.y = e.clientY;
      if (!g.moved) {
        if (Math.hypot(g.x - g.start.x, g.y - g.start.y) < DRAG_THRESHOLD) return;
        g.moved = true;
        // 保持原生点击，并在标签离开布局以后继续捕获同一个指针。
        try { shell.current?.setPointerCapture(g.pointerId); } catch { /* 合成事件没有系统捕获 */ }
      }
      if (!g.frame) g.frame = requestAnimationFrame(time => flush(g, time));
    };

    const onUp = (e: PointerEvent) => {
      const g = pending.current;
      if (!g || e.pointerId !== g.pointerId) return;
      clear(g);
      if (g.handedOff) {
        api.window.tearEnd();
        return;
      }
      if (!g.moved && Math.hypot(e.clientX - g.start.x, e.clientY - g.start.y) < DRAG_THRESHOLD) {
        if (g.source.kind === 'panel') void activateDockTab(g.source.panelId);
        return;
      }
      // 松手坐标比上一帧的提示更新。重新命中，避免快速移动时落到上一组。
      const final = hitAt(g.source, host, e.clientX, e.clientY);
      if (willDetach(final)) {
        // 松手赶在首帧时也走主进程的跨窗探测，和拖动中已撕出的窗口共用落地规则。
        void tear(g.source)?.then(ok => { if (ok) api.window.tearEnd(); }, () => {});
      } else if (final.outside) {
        void api.window.probeCursor().then(result => {
          if (result?.target) placeDrag({ ...final, foreign: { ...result, target: result.target } });
        }, () => {});
      } else {
        placeDrag(final);
      }
    };

    const onCancel = (e: PointerEvent) => {
      const g = pending.current;
      if (!g || e.pointerId !== g.pointerId) return;
      clear(g);
      if (g.handedOff) api.window.tearEnd(true);
    };
    const onBlur = () => {
      const g = pending.current;
      // 撕出真窗口时源窗会失焦，主进程仍需要等待松手。
      if (g && !g.handedOff) clear(g);
    };
    const onLostCapture = (e: PointerEvent) => {
      const g = pending.current;
      if (g && !g.handedOff && e.pointerId === g.pointerId) clear(g);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('lostpointercapture', onLostCapture, true);
    window.addEventListener('blur', onBlur);
    const offReady = api.window.onLiveReady(() => {
      const g = pending.current;
      if (g?.handedOff) {
        g.preview = null;
        setDrag(null);
      }
    });
    const offEnd = api.window.onDragEnd(() => {
      const g = pending.current;
      if (g?.handedOff) clear(g);
    });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('lostpointercapture', onLostCapture, true);
      window.removeEventListener('blur', onBlur);
      offReady();
      offEnd();
      const g = pending.current;
      if (g) {
        clear(g, false);
        if (g.handedOff) api.window.tearEnd(true);
      }
    };
  }, [floatingId, shell]);

  const grab = (source: DragSource, e: ReactPointerEvent) => {
    if (e.button !== 0 || pending.current) return;
    if (source.kind !== 'component' && source.kind !== 'monitor') e.preventDefault();
    const x = e.clientX;
    const y = e.clientY;
    pending.current = {
      source, pointerId: e.pointerId, start: { x, y }, x, y, moved: false, handedOff: false, frame: 0, heartbeat: 0, preview: null,
    };
  };

  return { drag, grab, isTracking: () => pending.current !== null };
}
