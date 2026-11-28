import type { BrowserWindow } from 'electron';
import { userDataPath } from './paths';
import * as fs from 'fs';

/**
 * 界面缩放 —— **一个乘区，主进程说了算**。
 *
 * 用 Electron 原生的 setZoomFactor，而不是在渲染层改 CSS：乘区记在 webContents
 * 自己身上，主进程随手读得到（getZoomFactor），跨窗口拖拽那些"屏幕坐标 ↔ 页面坐标"
 * 的换算才有唯一真源可依。CSS 那一套主进程看不见，一遇到落点判定就会两边分家。
 *
 * 每个窗口一份，所以新建窗口必须自己带上（见 windows.ts 的 load 之后）。
 */

const MIN = 0.75;
const MAX = 2;
const FILE = () => userDataPath('zoom.json');

let factor = 1;

function clamp(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.min(MAX, Math.max(MIN, n)) * 100) / 100;
}

/** 开机读一次；文件不在（头一回）就当 100% */
export function loadZoom(): number {
  try {
    factor = clamp(Number(JSON.parse(fs.readFileSync(FILE(), 'utf8'))?.factor ?? 1));
  } catch {
    factor = 1;
  }
  return factor;
}

export function getZoom(): number {
  return factor;
}

/** 只登记工作台创建的窗口。原生工具和插件窗口各自管理内容的缩放。 */
const workbenchWindows = new Map<BrowserWindow, boolean>();

function applyWindowZoom(win: BrowserWindow, fixed: boolean): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.setZoomFactor(fixed ? 1 : factor);
}

export function registerWindowZoom(win: BrowserWindow, fixed: boolean): void {
  if (workbenchWindows.has(win)) return;
  workbenchWindows.set(win, fixed);
  win.webContents.on('did-finish-load', () => applyWindowZoom(win, fixed));
  win.once('closed', () => workbenchWindows.delete(win));
}

export function setZoom(next: number): number {
  factor = clamp(next);
  for (const [win, fixed] of workbenchWindows) applyWindowZoom(win, fixed);
  try {
    fs.writeFileSync(FILE(), JSON.stringify({ factor }));
  } catch {
    /* 写不下去就只活这一次运行，不影响界面 */
  }
  return factor;
}

export { MIN as ZOOM_MIN, MAX as ZOOM_MAX };
