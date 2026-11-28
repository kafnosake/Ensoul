import * as fs from 'fs';
import { t } from '../shared/i18n';
import type { DockTarget } from '../shared/types';
import type { Host } from './host';
import type { RpcIpcMain } from './rpc';
import type { store as workspaceStore } from './store';
import { writeFileAtomicSync } from './atomic-write';

interface ComponentIpcOptions {
  store: Pick<typeof workspaceStore,
    'componentRefs' | 'componentDirs' | 'stowPanel' | 'stowTabGroup' | 'reorderComponents' | 'declareComponent'
    | 'renameComponent' | 'removeComponent' | 'pinComponent' | 'unpinComponent' | 'cloneComponent' | 'openComponent'
    | 'setComponentBarMax' | 'componentBarMax' | 'exportComponent' | 'importComponent'>;
  host: Pick<Host, 'pickOpenFile' | 'pickSaveFile'>;
  refresh(): void;
  ownsDraft?(id: string, event: unknown): boolean;
}

/**
 * 导出件在**改名提交之前**的复核 —— 三道，全做在同目录临时文件上；坏了大不了丢掉它。
 *
 *   1. 盘上的字节数跟要写的一致：磁盘满、写到一半掉电都会卡在这条；
 *   2. 按 utf8 读回来跟原文一字不差：编码出错、被截断都会卡在这条；
 *   3. `JSON.parse` 能过 —— 导入侧（`cmp:import`）就是 `JSON.parse` 读的，
 *      所以导出产物必须**始终**是一份完整可解析的 JSON，不然导回去也是白搭。
 *
 * 这里只读临时文件、不碰目标路径：抛出即"这次导出作废"，旧文件由 rename 的原子性保着。
 */
function checkExportedPack(temp: string, expected: string, bytes: number): void {
  if (fs.statSync(temp).size !== bytes) throw new Error(t('写出去的长度跟内容对不上（磁盘满了？）'));
  const onDisk = fs.readFileSync(temp, 'utf8');
  if (onDisk !== expected) throw new Error(t('写出去的内容跟要导出的不一致（写到一半断了？）'));
  try {
    JSON.parse(onDisk);
  } catch {
    throw new Error(t('写出来的不是一份能读的 JSON'));
  }
}

export function registerComponentIpc(
  ipcMain: Pick<RpcIpcMain, 'handle'>,
  { store, host, refresh, ownsDraft }: ComponentIpcOptions,
): void {
  const ownedDraft = (event: unknown, id: string, draft: unknown) =>
    typeof draft === 'string' && ownsDraft?.(id, event) ? draft : undefined;

  ipcMain.handle('cmp:list', () => store.componentRefs());

  /** 这一页的两处来源各在哪、各几条 —— 空着的时候用它说清"为什么空" */
  ipcMain.handle('cmp:where', () => store.componentDirs());

  /** 把面板收进收纳区：整个面板（对话、草稿、状态）搬走，布局里把它摘掉 —— 顺手声明 + 钉住 */
  ipcMain.handle('cmp:save', (event, panelId: string, name: string, targetIndex?: number, draft?: unknown) => {
    const c = store.stowPanel(panelId, name, targetIndex, ownedDraft(event, panelId, draft));
    refresh();
    return c;
  });

  /**
   * 把**整个标签组**收进收纳区：组里每个面板各收一件。
   *
   * 一组标签没有"本体"（收进去的是一个个面板），所以走的是同一段批量收纳，
   * 只是名单换成这一组里的全部。返回真收成的件数 —— 界面上要凭它说话。
   */
  ipcMain.handle('cmp:saveGroup', (event, tabId: string, windowId?: string, targetIndex?: number, drafts?: Record<string, unknown>) => {
    const n = store.stowTabGroup(tabId, windowId, targetIndex, (id) =>
      drafts && Object.hasOwn(drafts, id) ? ownedDraft(event, id, drafts[id]) : undefined);
    refresh();
    return n;
  });

  /** 收纳区组件手动排序：拖拽重排后持久化保存 */
  ipcMain.handle('cmp:reorder', (_e, order: string[]) => {
    const ok = store.reorderComponents(order);
    refresh();
    return ok;
  });

  /**
   * 给一块面板写下**组件声明** —— 组件由这条进来才算数（类型不算数）。
   * 面板继续开着：声明只是把它永久保存下来，立刻出现在 设置 → 组件。
   * **不往顶上那条收纳区加东西** —— 那是 `cmp:pin` 的事，声明 ≠ 钉住。
   */
  ipcMain.handle('cmp:declare', (_e, panelId: string, name: string) => {
    const c = store.declareComponent(panelId, name);
    refresh();
    return c;
  });

  /** 给一条组件**改名**：声明名和面板标题一起改，做法文件跟着走 */
  ipcMain.handle('cmp:rename', (_e, id: string, name: string) => {
    const ok = store.renameComponent(id, name);
    refresh();
    return ok;
  });

  ipcMain.handle('cmp:remove', (_e, id: string) => {
    store.removeComponent(id);
    refresh();
    return store.componentRefs();
  });

  /** 收进顶上那条收纳区（钉住）—— 内容不动，只是条上多一格 */
  ipcMain.handle('cmp:pin', (_e, id: string) => {
    const ok = store.pinComponent(id);
    refresh();
    return ok;
  });

  /**
   * **释放**：从顶上那条撤下来。跟删除是两回事 —— 本体一个字符不丢，
   * 组件库里那一条照旧在、照样能打开。
   */
  ipcMain.handle('cmp:unpin', (_e, id: string) => {
    const ok = store.unpinComponent(id);
    refresh();
    return ok;
  });

  /** 克隆一条组件：照它这一刻的样子**再开一块新的**（新 id、新对话线程），原件不动 */
  ipcMain.handle('cmp:clone', (_e, id: string, target?: DockTarget, index?: number) => {
    const p = store.cloneComponent(id, target, index);
    refresh();
    return p?.id ?? null;
  });

  // 从收纳区打开面板：带了 target 就是"拖到哪儿就开在哪儿"。
  // 打开的是**同一个面板**（id 和对话都接着原来那份），不是照它复制一个；
  // 条目不消费 —— 已经开着就切过去/挪到落点，不开第二份，文件也一个字不动。
  ipcMain.handle('cmp:create', (_e, id: string, target?: DockTarget, index?: number) => {
    const p = store.openComponent(id, target, index);
    refresh();
    return p?.id ?? null;
  });

  /** 收纳区上最多摆几个 —— 纯显示偏好，但存进工作区，重启和换窗口都还在 */
  ipcMain.handle('cmp:setBarMax', (_e, n: number) => {
    store.setComponentBarMax(Number(n));
    refresh();
    return store.componentBarMax();
  });

  /**
   * 把一条组件**导出成一个文件** —— 导的是**做法**（类型、外观、提示词、按钮），
   * **对话不带**：那是这台机器上的工作记录，送组件不送聊天。
   */
  ipcMain.handle('cmp:export', async (_e, id: string) => {
    const pack = store.exportComponent(String(id || ''));
    if (!pack) return { ok: false, error: t('找不到这条组件的本体。') };
    // 文件名里不能出现 \ / : * ? " < > |，有些系统直接拒绝
    const safe = pack.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'component';
    const opts = {
      title: t('把这条组件导出成一个文件'),
      defaultPath: `${safe}.ensoul.json`,
      filters: [{ name: t('EnSoul 组件'), extensions: ['json'] }],
    };
    const r = await host.pickSaveFile(opts);
    // 取消就是取消：一个字节都不写，连临时文件都不建
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    /**
     * **先写同目录临时文件、复核、再 rename 顶上去**，绝不直接往目标路径写。
     *
     * 直接 `writeFileSync(目标)` 的毛病：写到一半失败（磁盘满 / 进程被杀 / 目标被别的程序锁住），
     * 同名那份**本来能导入**的 `.ensoul.json` 会先被截成 0 字节或留下半截 JSON ——
     * 而导入侧是拿 `JSON.parse` 读的，从那以后这个文件再也导不进来，旧组件等于被毁了。
     *
     * 换成临时文件 + rename 之后：读的人要么看到旧的那份完整的、要么看到新的那份完整的。
     * 临时文件跟目标**同目录同卷**（跨卷 rename 不是原子操作），名字唯一（随机后缀 + wx 独占创建），
     * 谁都别想撞上。
     *
     * 失败路径**不删旧文件、不重试**：直接把这次临时文件清掉、返回 ok:false 让用户重来一次 ——
     * 先删旧的再重试，正好制造出这单要修的那种"旧组件没了、新的也没写成"。
     */
    const bytes = Buffer.byteLength(pack.json, 'utf8');
    try {
      writeFileAtomicSync(r.filePath, pack.json, {
        flush: true, // 刷盘之后再 rename：掉电时不会留下"名称已提交、内容还没落盘"的空壳
        check: (temp) => checkExportedPack(temp, pack.json, bytes),
      });
    } catch (e) {
      return { ok: false, error: t('写不进去：{e}', { e: e instanceof Error ? e.message : String(e) }) };
    }
    return { ok: true, path: r.filePath, bytes };
  });

  /** 导入一个组件文件 —— 落到 设置 → 组件 里（新面板 id，跟原件各是各的） */
  ipcMain.handle('cmp:import', async (event) => {
    const opts = {
      title: t('挑一个组件文件导进来'),
      properties: ['openFile' as const],
      filters: [{ name: t('EnSoul 组件'), extensions: ['json'] }],
    };
    const r = await host.pickOpenFile(opts, event);
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    try {
      const raw = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
      const ref = store.importComponent(raw);
      if (!ref) return { ok: false, error: t('这个文件不像导出的组件（缺 component 那一段）。') };
      refresh();
      return { ok: true, name: ref.component || ref.name, id: ref.id };
    } catch (e) {
      return { ok: false, error: `读不了这个文件：${e instanceof Error ? e.message : String(e)}` };
    }
  });
}
