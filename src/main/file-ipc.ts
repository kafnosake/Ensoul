import * as path from 'path';
import { COLLECTION_MAX_BYTES, type FileReadOptions, type FileVersion, type FileWriteOptions, type FileWriteOutcome } from '../shared/file-version';
import {
  listDirAsync, readJsonSnapshot, readText, readTextVersioned, resolveOpenTarget,
  runAsPanel, saveCopyOf, workspaceRoot, writeReasonOf, writeTextIfUnchanged,
} from './fsapi';
import type { FileListOptions } from '../shared/types';
import type { RpcIpcMain } from './rpc';
import type { store as workspaceStore } from './store';

const COLLECTION_FILES = new Set([
  '.ensoul/state/gallery-favorites.json',
  '.ensoul/comfyui/cards/characters.json',
  '.ensoul/comfyui/cards/styles.json',
]);

interface FileIpcOptions {
  openFile: typeof workspaceStore.openFile;
  refresh(): void;
  copyCreated?(event: { root: string; dir: string }): void;
  recordEditorSave?: typeof workspaceStore.recordEditorSave;
}

export function registerFileIpc(
  ipcMain: Pick<RpcIpcMain, 'handle'>,
  { openFile, refresh, copyCreated, recordEditorSave }: FileIpcOptions,
): void {
  ipcMain.handle('fs:root', () => workspaceRoot());
  /*
   * 下面这几个文件口子都要认"这一手是在替哪块面板干活"。
   *
   * ==为什么界面必须报面板 id==：完全权限与创造模式都是**按会话**算的
   * （main/fsapi 的 isUnconfined / isCreative），而那个身份原先只由工具调用入口
   * `runAsPanel` 建立。界面自己发起的读写一路没有身份，于是主进程一律按
   * "夹在工作区里"处理 —— 这块面板明明开着完全权限，右栏点开工作区外的文件
   * （比如这份软件自己的源码 C:/Path/To/Ensoul/...）照样只得到一句"越出工作区"。
   *
   * 用 runAsPanel 而不是在这里自己判一遍：边界规则只该有一份，绕开它写第二份
   * 就是把"什么算越界"抄成两处，迟早对不上。面板 id 缺省（老调用、插件老写法）
   * 时 runAsPanel 不建立身份，行为与从前完全一致 —— 不会凭空放开谁。
   */
  /*
   * 这一手改成真异步：目录枚举走 fs.promises（listDirAsync），await 期间主进程能继续
   * 处理别的事件（以前 readdirSync + 逐文件 statSync 把整个主线程钉在磁盘上）。
   * runAsPanel 照样包在最外层 —— 它的 AsyncLocalStorage 上下文会跟着 async 回调里的
   * 每一次 await 传下去，所以 isUnconfined / isCreative / safePath 的边界判定仍在
   * 枚举之前、且是在这个面板的身份下跑的。同步版 listDir 原样留着给旧工具口子用。
   */
  ipcMain.handle('fs:list', async (_e, rel: string, panelId?: string, options?: FileListOptions) => {
    try {
      return await runAsPanel(String(panelId || ''), () => listDirAsync(rel || '.', options));
    } catch (e: any) {
      return [{ name: `打不开：${e?.message ?? e}`, dir: false, path: '', size: 0 }];
    }
  });
  ipcMain.handle('fs:read', (_e, rel: string, panelId?: string) => {
    try {
      return runAsPanel(String(panelId || ''), () => readText(rel));
    } catch (e: any) {
      return `读取失败：${e?.message ?? e}`;
    }
  });
  /**
   * 打开文件时**连版本一起给**。
   *
   * 编辑器的正文、版本和只读原因来自同一次读取。
   */
  ipcMain.handle('fs:readVersioned', (_e, rel: string, panelId?: string, options?: FileReadOptions) => {
    const limit = options?.purpose === 'collection' && COLLECTION_FILES.has(rel) ? COLLECTION_MAX_BYTES : undefined;
    return runAsPanel(String(panelId || ''), () => readTextVersioned(rel, limit, options?.expectedWorkspace));
  });
  ipcMain.handle('fs:readJson', (_e, rel: string, panelId?: string) =>
    runAsPanel(String(panelId || ''), () => readJsonSnapshot(rel)),
  );
  /**
   * 「界面点的这个文件到底在哪儿」—— **只回答位置，不读内容、不放行**。
   *
   * 界面上的路径有两种写法：绝对的（出图 / 截图落盘给的），相对的（模型在正文里
   * 写的 `scripts/x.js`）。相对的那种有时候指的是**这份软件自己**里的文件，
   * 而界面只能按工作区拼 —— 拼出来一条不存在的路，右栏就冻在"读取失败：ENOENT"。
   * 真正的落点判定（工作区里没有就试源码树）在主进程里，见 fsapi.resolveOpenTarget。
   */
  ipcMain.handle('fs:resolve', (_e, rel: string, panelId?: string, options?: { literal?: boolean }) => {
    try {
      return runAsPanel(String(panelId || ''), () => resolveOpenTarget(rel, options));
    } catch (e: any) {
      return { path: '', exists: false, error: String(e?.message ?? e) };
    }
  });
  /**
   * 编辑器保存：写回工作区里的文件。
   *
   * 第五个参数 `expectedVersion` **可选** —— 缺了就是老行为（无条件覆盖），
   * 位置在 panelId 之后，老调用（`fs:write(rel, text, panelId)`）一字不受影响。
   * 带了就做条件写入：磁盘还是那一版才写，不一致回 `conflict: true`，
   * 界面据此留草稿并给三条路（对比合并 / 另存副本 / 明确覆盖）。
   */
  ipcMain.handle(
    'fs:write',
    (_e, rel: string, text: string, panelId?: string, expectedVersion?: FileVersion | null, opts?: FileWriteOptions) => {
      let result: FileWriteOutcome;
      try {
        result = runAsPanel(String(panelId || ''), () => writeTextIfUnchanged(rel, text, expectedVersion, opts ?? {}));
      } catch (e: any) {
        return { ok: false, reason: writeReasonOf(e), error: String(e?.message ?? e) };
      }
      if (result.ok && result.version && panelId && expectedVersion && opts?.recordEditorBaseline) {
        try {
          if (recordEditorSave?.(panelId, rel, text, expectedVersion, result.version)) {
            result.editorBaselineRecorded = true;
            refresh();
          }
        } catch (error) {
          console.warn('[编辑器保存] 无法同步记录保存版本', error);
        }
      }
      return result;
    },
  );
  /**
   * 「另存副本」：把当前草稿写成同一个目录下的另一个文件。
   *
   * 走的是老的无条件写（副本本来就没有"打开时那一版"），但**绝不让它覆盖已有文件**：
   * 目标已存在就顺次试 ` （副本）`、` （副本2）`…，并用独占创建（wx）落盘 ——
   * 免得"另存"变成"把别的文件盖掉"。返回真写成的那个相对路径。
   */
  ipcMain.handle('fs:saveCopy', (_e, rel: string, text: string, panelId?: string) => {
    let result: ReturnType<typeof saveCopyOf>;
    try {
      result = runAsPanel(String(panelId || ''), () => saveCopyOf(rel, text));
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
    const root = workspaceRoot();
    if (root && result.ok && result.path && !path.isAbsolute(result.path)) {
      try {
        copyCreated?.({ root, dir: path.posix.dirname(result.path) });
      } catch (error) {
        console.warn('[另存副本] 无法通知文件树刷新', error);
      }
    }
    return result;
  });
  ipcMain.handle('panel:openFile', (_e, rel: string, panelId?: string) => {
    const file = runAsPanel(String(panelId || ''), () => readTextVersioned(rel));
    openFile(rel, file.text, file.version);
    refresh();
    return file.error === undefined;
  });
}
