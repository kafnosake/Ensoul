export const PANEL_ZOOM_STEP = 0.05;
export const PANEL_ZOOM_BATCH_MAX = 64;

export type PanelZoomStep = -1 | 1;
export type PanelZoomAction = 'reset' | readonly PanelZoomStep[];

export function clampZoom(value: number): number {
  const zoom = Number.isFinite(value) ? value : 1;
  return Math.round(Math.min(2, Math.max(0.75, zoom)) * 100) / 100;
}
