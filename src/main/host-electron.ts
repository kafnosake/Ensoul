import { BrowserWindow, ClipboardItem, app, clipboard, dialog, nativeImage, shell, type WebContents } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import type { Host, HostWindow, OpenOptions, OpenResult, SaveOptions, SaveResult } from './host';
import { shrinkWithSharp } from './host';
import { t } from '../shared/i18n';

/**
 * 宿主能力层的 **Electron 实现** —— 整个后端里，碰窗口与系统对话框的代码只住这一处。
 *
 * 为什么值得单独一个文件：`host.ts` 那层接口是给"没有窗口的进程"留的门，
 * 而这个文件是"门后面那台真机器"。分开之后能一眼看出**到底哪些能力需要宿主**：
 * 就是这里这 9 个方法，不多不少。
 *
 * 反过来也成立：这个文件里没出现的，就是业务不需要 Electron 的地方 —— 那才是大头。
 */

/**
 * 把 BrowserWindow 包成 HostWindow。
 *
 * 为什么包一层而不是直接把 BrowserWindow 交出去：接口一旦漏出原生对象，
 * 业务代码就会开始顺手点它身上那些没被审查过的方法（`win.on(...)`、
 * `win.setBounds(...)`），过几个月又长成一片碰不得的东西。
 * 这里只放业务真用得上的那几个动作。
 */
function wrap(win: BrowserWindow): HostWindow {
  return {
    webContentsId: win.webContents.id,
    raw: win,
    isDestroyed: () => win.isDestroyed(),
    isMaximized: () => win.isMaximized(),
    isResizable: () => win.isResizable(),
    minimize: () => win.minimize(),
    maximize: () => win.maximize(),
    unmaximize: () => win.unmaximize(),
    close: () => win.close(),
  };
}

/** 从事件里那扇窗反查 BrowserWindow —— 拿不到就当没有（远程调用本来就没有） */
function rawFromEvent(event: unknown): BrowserWindow | null {
  const wc = (event as { sender?: unknown } | undefined)?.sender as
    | { id?: number; isDestroyed?(): boolean }
    | undefined;
  if (!wc || wc.isDestroyed?.() || typeof wc.id !== 'number') return null;
  return BrowserWindow.fromWebContents(wc as never) ?? null;
}

export function sendToAllWindows(channel: string, ...args: unknown[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    let contents: WebContents | undefined;
    try {
      contents = win.webContents;
      if (contents && !contents.isDestroyed()) contents.send(channel, ...args);
    } catch (error) {
      // 销毁 WebContents 和销毁窗口并非同一时刻。跳过这一个目标，继续推送。
      const destroyedDuringSend = error instanceof Error && error.message === 'Object has been destroyed';
      if (!destroyedDuringSend && !win.isDestroyed() && !contents?.isDestroyed()) throw error;
    }
  }
}

export const electronHost: Host = {
  focusedWindow() {
    const w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    return w ? wrap(w) : null;
  },

  windowFromEvent(event) {
    const w = rawFromEvent(event);
    return w ? wrap(w) : null;
  },

  allWindows() {
    return BrowserWindow.getAllWindows().map(wrap);
  },

  broadcast(channel, payload) {
    sendToAllWindows(channel, payload);
  },

  async pickSaveFile(opts: SaveOptions): Promise<SaveResult> {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const r = win
      ? await dialog.showSaveDialog(win, opts as never)
      : await dialog.showSaveDialog(opts as never);
    return { canceled: r.canceled, filePath: r.filePath };
  },

  async pickOpenFile(opts: OpenOptions, event?: unknown): Promise<OpenResult> {
    const native = !!(event as { sender?: unknown } | null)?.sender;
    const win = native ? rawFromEvent(event) : BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if ((native && !win) || win?.isDestroyed()) return { canceled: true, filePaths: [] };
    const r = win
      ? await dialog.showOpenDialog(win, opts as never)
      : await dialog.showOpenDialog(opts as never);
    if (native && win?.isDestroyed()) return { canceled: true, filePaths: [] };
    return { canceled: r.canceled, filePaths: r.filePaths };
  },

  openPath(p) {
    return shell.openPath(p);
  },

  revealInFolder(p) {
    shell.showItemInFolder(p);
  },

  /**
   * 「打开方式」—— Windows 上是 `rundll32 shell32.dll,OpenAs_RunDLL <文件>`。
   * 不 await 子进程退出（那个对话框是独立的一扇窗，等它等于把调用方挂住），
   * 只等"起没起来"。
   */
  async openWith(p) {
    if (process.platform !== 'win32') return t('这个系统没有「打开方式」对话框');
    const file = String(p || '');
    if (!file) return t('没有给文件路径');
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', file], {
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('spawn', () => {
          child.unref();
          resolve();
        });
      });
      return '';
    } catch (e) {
      return t('起不来「打开方式」：{e}', { e: e instanceof Error ? e.message : String(e) });
    }
  },

  /**
   * 把一张图塞进系统剪贴板。
   *
   * 只能主进程干：渲染层用 fetch 拿不到本地文件字节（file:// 在 img 之外处处是禁区），
   * 而这里 nativeImage 一行就读进来了。读不出来的格式（webp 有时候）老实回一句。
   *
   * ⚠ 不写 `clipboard.writeImage`：Electron 44 的 Clipboard 接口只认
   * `write(ClipboardItem[])`，`writeImage / readImage` 那套已经不在类型里了
   * （写上去 tsc 当场报 TS2339，实测过）。所以统一走 ClipboardItem + PNG blob ——
   * 反正 nativeImage 能把认得的格式都解出来再吐 PNG，一条路够用。
   */
  async copyImageToClipboard(p) {
    const file = String(p || '');
    if (!file) return t('没有给文件路径');
    try {
      const img = nativeImage.createFromPath(file);
      if (img.isEmpty()) return t('这张图读不出来（格式不认？）');
      const png = img.toPNG();
      /* Buffer → 自己的 Uint8Array：Blob 只认 ArrayBuffer 兜底的那一种视图（Buffer 的底层是 ArrayBufferLike） */
      const bytes = new Uint8Array(png.length);
      bytes.set(png);
      await clipboard.write([
        new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) }),
      ]);
      return '';
    } catch (e) {
      return t('写不进剪贴板：{e}', { e: e instanceof Error ? e.message : String(e) });
    }
  },

  /**
   * 压图：Electron 自带的 nativeImage 先上，它拿不动（格式不认、超大图解码失败）
   * 再退回 sharp。两条都失败就返回 null —— 调用方按"这张图别发了"处理。
   *
   * 为什么长边只给 width：nativeImage.resize 会按比例算另一边，而视频图表
   * 横竖都可能，写死宽高比会同比例拉伸。jpg 质量 78 是实测的甜点：
   * 一张 1104x926 的图表从 2.1MB 压到 130KB 上下，时间码仍然读得出。
   */
  async shrinkImage(file, edge) {
    const long = Math.max(320, Math.round(Number(edge) || 1024));
    try {
      const img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) {
        const size = img.getSize();
        const span = Math.max(size.width || 0, size.height || 0);
        if (span > 0) {
          const small = span > long
            ? img.resize({
              width: size.width >= size.height ? long : Math.round((size.width * long) / span),
              height: size.height > size.width ? long : Math.round((size.height * long) / span),
              quality: 'good',
            })
            : img;
          const buf = small.toJPEG(78);
          if (buf && buf.length) {
            const out = String(file).replace(/\.[a-z0-9]+$/i, '') + '-see.jpg';
            fs.writeFileSync(out, buf);
            return out;
          }
        }
      }
    } catch {
      /* 落到下面那条路 */
    }
    return shrinkWithSharp(file, long);
  },
};

/** 顺便说明一下：这个文件被 import 的那一刻，就等于"这跑在 Electron 里" */
export function isElectron(): boolean {
  return Boolean(app);
}
