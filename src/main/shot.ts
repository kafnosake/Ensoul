import { BrowserWindow, ipcMain, type IpcMainEvent } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomicSync } from './atomic-write';
import { store } from './store';
import { workspaceRoot } from './fsapi';
import { userDataPath } from './paths';
import { t } from '../shared/i18n';

/**
 * 把**任意一块面板**渲染成一张图 —— 不切标签、不动布局、也不打扰用户。
 *
 * ── 为什么必须住在核心里 ─────────────────────────────────────────────────
 *
 * 「把它画出来」这件事只有渲染层做得到，而渲染层里一块**不在前台**的面板根本不存在：
 * 停靠树只挂活动的那一块（DockTree 按 active.id 换 key）。所以"截一块后台面板"不能靠
 * 去屏幕上找它的像素（它压根没画），只能**另开一扇窗、把它单独渲染一遍**。
 *
 * 那扇窗是隐藏的（`show:false` + 屏幕外坐标）：实测隐藏 / 被完全遮住 / 最小化的窗口
 * `webContents.capturePage()` 照样拿到它自己的真实画面，所以这个做法既稳又不闪。
 *
 * ── 三件事别改成"更聪明"的样子 ──────────────────────────────────────────
 *
 *   1. **渲染完要等渲染层自己说"我画好了"**（`shot:ready`，见 renderer/shell/ShotShell.tsx）。
 *      自己数「等 N 毫秒大概够了」会两头不讨好：快了截到半块，慢了白等 —— 而且面板里有
 *      图片 / 字体 / 会话正文时，那个 N 没法猜。等不到（比如面板类型崩了）就超时报错。
 *   2. **窗口必须真的隐藏**，不许为了"渲染得准"去 show 一下：那会在用户屏幕上闪一块窗，
 *      而这套能力的卖点正是"不用切过去"。
 *   3. **截完立刻销毁**，释放离屏渲染的资源。
 */

const PRELOAD = path.join(__dirname, '..', 'preload', 'index.js');
const RENDERER = path.join(__dirname, '..', 'renderer', 'index.html');
const DEV_URL = process.env.ENSOUL_DEV_URL;

/** 等渲染层举手的最长时间 —— 一块长对话面板要补正文 + 载图，给足 */
const READY_TIMEOUT_MS = 12_000;
/** 说"我画好了"之后再让出这么多毫秒：给最后那一次排版 / 合成收尾 */
const SETTLE_MS = 160;

export interface PanelShotRequest {
  /** 哪一块面板 */
  panelId: string;
  /** 要不要把会话框一起截进去（false = 只要主体，桌面组件那种"干净的卡面"） */
  chat?: boolean;
  width?: number;
  height?: number;
  /** 截图内容的缩放比例，默认 100%。 */
  scale?: number;
  /** 文件名前缀，给人看的时候一眼认得出截的是谁 */
  label?: string;
}

export interface PanelShotResult {
  ok: boolean;
  /** 工作区相对路径（给模型读、给界面 <img> 用） */
  path?: string;
  /** 磁盘绝对路径 */
  abs?: string;
  width?: number;
  height?: number;
  title?: string;
  error?: string;
}

const clampInt = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(hi, Math.max(lo, n)));
};

function shotDir(root: string): string {
  const dir = root ? path.join(root, '.ensoul', 'captures') : userDataPath('captures');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function stampOf(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/** 文件名里那些会打乱路径的字符换成下划线 */
const safeName = (s: string): string => String(s || '').replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 40) || 'panel';

/**
 * 截一块面板。返回工作区相对路径（出错就返回错误文本，**绝不 throw** ——
 * 调用方多半是插件工具，throw 会把整轮对话打断）。
 */
export async function shootPanel(req: PanelShotRequest): Promise<PanelShotResult> {
  const panelId = String(req?.panelId || '').trim();
  if (!panelId) return { ok: false, error: t('得给一块面板（panelId）') };
  const panel = store.panel(panelId);
  if (!panel) return { ok: false, error: t('没有这块面板：{id}（id 给错了，或者它已经关掉了）', { id: panelId }) };

  const root = workspaceRoot();
  const createdAt = panel.createdAt;
  const wasPrivate = !!panel.privacy;
  const checkSource = () => {
    if (workspaceRoot() !== root) throw new Error(t('工作区已切换，请在原工作区重试。'));
    const current = store.panel(panelId);
    if (!current || current.createdAt !== createdAt || (!wasPrivate && current.privacy)) {
      throw new Error(t('面板已关闭或状态已改变，请重新截图。'));
    }
  };

  const isChat = panel.kind === 'chat' || panel.kind === 'ebot';
  const box = panel.widget;
  const width = clampInt(req?.width, 200, 4096, box?.width ? Math.round(box.width) : isChat ? 1100 : 1200);
  const height = clampInt(req?.height, 160, 4096, box?.height ? Math.round(box.height) : isChat ? 760 : 800);
  const scale = Number.isFinite(Number(req?.scale)) ? Math.min(3, Math.max(0.5, Number(req.scale))) : 0;

  let win: BrowserWindow | null = null;
  /** 收尾时把两个 ipcMain 监听摘掉 —— 每截一次挂两条，不摘就一路攒下去 */
  let offReady = () => {};
  let offFail = () => {};
  let deadline: ReturnType<typeof setTimeout> | undefined;

  try {
    win = new BrowserWindow({
      width,
      height,
      useContentSize: true,
      show: false,
      frame: false,
      skipTaskbar: true,
      // 屏幕外 + 不抢焦点：这扇窗的存在用户永远不该感知到
      x: -24000,
      y: -24000,
      focusable: false,
      hasShadow: false,
      backgroundColor: '#0e1014',
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 藏在屏幕外 / 不可见时渲染层默认会被降频，那样 capturePage 会拿到没画完的一帧
        backgroundThrottling: false,
        // 截图按调用方的画布比例渲染，默认一个 CSS 像素对应一个逻辑像素。
        zoomMode: 'isolated',
        zoomFactor: scale > 0 ? scale : 1,
      },
    });
    try {
      win.setContentSize(width, height);
    } catch {
      /* 尺寸已经在构造里给过了 */
    }

    const wc = win.webContents;
    const drawn = new Promise<void>((resolve, reject) => {
      const mine = (e: IpcMainEvent) => wc.id === e.sender.id;
      const onReady = (e: IpcMainEvent) => {
        if (mine(e)) resolve();
      };
      const onFail = (e: IpcMainEvent, why: string) => {
        if (mine(e)) reject(new Error(String(why || t('这块面板没画出来'))));
      };
      offReady = () => ipcMain.removeListener('shot:ready', onReady);
      offFail = () => ipcMain.removeListener('shot:fail', onFail);
      ipcMain.on('shot:ready', onReady);
      ipcMain.on('shot:fail', onFail);
      deadline = setTimeout(
        () => reject(new Error(t('等这块面板画出来超时了（{ms} 毫秒）', { ms: READY_TIMEOUT_MS }))),
        READY_TIMEOUT_MS,
      );
    });

    const query = { mode: 'shot', shotPanel: panelId, shotChat: req?.chat === false ? '0' : '1' };
    const loading = DEV_URL
      ? win.loadURL(`${DEV_URL}?${new URLSearchParams(query)}`)
      : win.loadFile(RENDERER, { query });
    await Promise.all([loading, drawn]);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    if (win.isDestroyed()) throw new Error(t('截图窗口已经没了'));

    checkSource();
    const img = await wc.capturePage();
    checkSource();
    if (!img || img.isEmpty()) throw new Error(t('截出来是一块空的（这块面板这一帧没有内容）'));

    const png = img.toPNG();
    if (!png || png.length < 1024) throw new Error(t('截出来的图太小了（多半没画完）'));

    const dir = shotDir(root);
    const name = `${safeName(req?.label || panel.title || panel.kind)}-${stampOf()}-${randomUUID()}.png`;
    const abs = path.join(dir, name);
    writeFileAtomicSync(abs, png);

    const rel = root ? path.relative(root, abs).replace(/\\/g, '/') : abs;
    const size = img.getSize();
    return {
      ok: true,
      path: rel,
      abs,
      width: size.width,
      height: size.height,
      title: panel.title,
    };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err), title: panel.title };
  } finally {
    clearTimeout(deadline);
    offReady();
    offFail();
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {
      /* 已经在销毁 */
    }
  }
}
