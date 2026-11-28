import type { DropMode, Rect } from './types';

export type WindowDockSide = Exclude<DropMode, 'tabs' | 'center'>;

export interface DockHit {
  tabId: string;
  mode: DropMode;
  index?: number;
  /** 目标标签组的视口矩形，供预览框使用。 */
  rect: Rect;
}

export interface BarHit {
  bar: true;
  barIndex?: number;
  rect: Rect;
}

/** 本窗口根据 DOM 回答的落点。 */
export type ProbeHit = DockHit | BarHit;

/** 旧版窗口边缘回答仍可用于整窗停靠。 */
export type DropHit = ProbeHit | { side: WindowDockSide };

export const isBarHit = (hit: DropHit | null | undefined): hit is BarHit =>
  Boolean(hit && typeof hit === 'object' && 'bar' in hit && hit.bar);

export const isDockHit = (hit: DropHit | null | undefined): hit is DockHit =>
  Boolean(hit && typeof hit === 'object' && 'tabId' in hit);

export interface DropProbe {
  id: number;
  /** 目标窗口里的 CSS 像素。 */
  x: number;
  y: number;
  draw?: boolean;
  /** 只有整扇窗才允许落在中央挂件区。 */
  whole?: boolean;
}

export interface DropResult {
  target: string;
  hit: DropHit | null;
}

export type CursorProbeResult = (DropResult & { own: boolean }) | { target: null; hit: null; own: false };

export interface DragAnchor {
  /** 源窗口标签中心，单位为 CSS 像素。 */
  dx?: number;
  dy?: number;
}

export interface DockDragSize extends DragAnchor {
  width?: number;
  height?: number;
}
