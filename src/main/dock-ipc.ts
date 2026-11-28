import type { BrowserWindow } from 'electron';
import { isBarHit, isDockHit, type CursorProbeResult, type DockDragSize, type DragAnchor, type DropHit, type DropResult } from '../shared/dock-protocol';
import type { DockTarget, FloatingWindow, PanelFloat } from '../shared/types';
import type { Host } from './host';
import type { RpcIpcMain } from './rpc';
import type { store as workspaceStore } from './store';
import type { windows as appWindows } from './windows';
import { findPanel, firstTabGroup, tabGroupsOf, tabOfPanel } from './workspace';

const STRIP_MID = 17;
const SHOW_TIMEOUT_MS = 1600;

interface DockIpcOptions {
  store: Pick<typeof workspaceStore,
    'state' | 'panel' | 'dock' | 'dockTab' | 'detachPanel' | 'detachTabGroup' | 'attachWindow' | 'setRatio'
    | 'stowPanels' | 'setWindowParent' | 'mergeWindowInto' | 'floatWindowInto' | 'dockWindowBeside'
    | 'dockWindowAtSide' | 'reapEmptyWindows' | 'sketchLayout' | 'applySketch' | 'closeTabGroup'
    | 'floatPanel' | 'dockFloatingPanel' | 'unfloatPanel' | 'moveFloat' | 'rollbackTear' | 'patchPanel'>;
  windows: Pick<typeof appWindows,
    'windowIdOf' | 'isMain' | 'cursorPoint' | 'windowAt' | 'cursorInside' | 'floatSize' | 'tearSize'
    | 'probeAt' | 'answerProbe' | 'beginGrab' | 'moveGrab' | 'endGrab' | 'markLive' | 'openFloating'
    | 'beginLive' | 'moveLive' | 'tickLive' | 'setAnchor' | 'endLive' | 'isLive' | 'isShown' | 'sendAll'
    | 'beginResize' | 'resizeMove' | 'endResize' | 'onLiveStale' | 'toggleMaximize'
    | 'abandonLive' | 'closeFloating' | 'revealFloating'>;
  host: Pick<Host, 'windowFromEvent' | 'broadcast'>;
  getZoom(): number;
  refresh(): void;
  ownsDraft?(id: string, event: unknown): boolean;
}

export function registerDockIpc(
  ipcMain: Pick<RpcIpcMain, 'handle' | 'on'>,
  { store, windows, host, getZoom, refresh, ownsDraft }: DockIpcOptions,
): void {
  const ownedDraft = (event: unknown, id: string, draft: unknown) =>
    typeof draft === 'string' && !store.panel(id)?.privacy && ownsDraft?.(id, event) ? draft : undefined;
  const preserveDraft = (event: unknown, id: string, value: unknown) => {
    const draft = ownedDraft(event, id, value);
    if (draft !== undefined && draft !== (store.panel(id)?.draft ?? '')) store.patchPanel(id, { draft });
  };
  type DraftFor = (id: string) => string | undefined;
  // 源窗口键到撕出来的浮窗，供丢失鼠标捕获时的松手信号兜底。
  const tears = new Map<string, string>();
  const tearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingLandings = new Map<string, symbol>();

  const windowIdOfSender = (event: unknown) => {
    const win = host.windowFromEvent(event);
    return win ? windows.windowIdOf(win.webContentsId) : null;
  };
  const sourceKeyOf = (event: unknown) => {
    const win = host.windowFromEvent(event);
    if (!win || win.isDestroyed()) return null;
    return windows.isMain(win.webContentsId) ? 'main' : windows.windowIdOf(win.webContentsId);
  };

  // 初始锚点由源标签栏量得。新窗口就绪后会用自己的实测锚点纠正。
  const anchoredAt = (size: { width: number; height: number }, raw?: DragAnchor) => {
    const { x, y } = windows.cursorPoint();
    const zoom = getZoom();
    const dx = (raw?.dx ?? size.width / 2 / zoom) * zoom;
    const dy = (raw?.dy ?? STRIP_MID) * zoom;
    return { x: Math.round(x - dx), y: Math.round(y - dy) };
  };

  function landWindow(windowId: string, result: DropResult | null, draftFor?: DraftFor): void {
    const source = store.state.floating.find((win) => win.id === windowId);
    const hit = result?.hit;
    if (isBarHit(hit)) {
      const panels = source ? tabGroupsOf(source.root).flatMap((group) => group.panels) : [];
      if (draftFor) store.stowPanels(panels, hit.barIndex, undefined, draftFor);
      else store.stowPanels(panels, hit.barIndex);
      return;
    }
    if (!result || !hit) {
      if (source?.parent && !windows.cursorInside(source.parent)) store.setWindowParent(windowId, undefined);
      return;
    }

    const { target } = result;
    const dock = isDockHit(hit) ? hit : null;
    if (target !== 'main') {
      // 浮窗内仅有标签栏落点。保留旧回答回落到该窗默认组的行为。
      store.mergeWindowInto(windowId, target, dock?.tabId, dock?.index);
      return;
    }
    const where = { where: 'main' as const };
    if (dock?.tabId && dock.mode) {
      if (dock.mode === 'tabs') store.mergeWindowInto(windowId, target, dock.tabId, dock.index);
      else if (dock.mode === 'center') store.floatWindowInto(windowId, where, dock.tabId);
      else store.dockWindowBeside(windowId, where, dock.tabId, dock.mode);
    } else if (typeof hit === 'object' && 'side' in hit && hit.side) {
      store.dockWindowAtSide(windowId, where, hit.side);
    }
  }

  function settleWindow(windowId: string, result: DropResult | null, draftFor?: DraftFor): void {
    landWindow(windowId, result, draftFor);
    store.reapEmptyWindows();
    refresh();
  }

  async function settleWindowAfterProbe(windowId: string, releaseGrab = false, draftFor?: DraftFor): Promise<void> {
    const request = Symbol();
    pendingLandings.set(windowId, request);
    try {
      const probe = windows.probeAt(windows.cursorPoint(), windowId, false, true);
      if (releaseGrab) windows.endGrab(windowId);
      const result = await probe;
      if (pendingLandings.get(windowId) === request) settleWindow(windowId, result, draftFor);
    } finally {
      if (pendingLandings.get(windowId) === request) pendingLandings.delete(windowId);
    }
  }

  const openDetached = (window: FloatingWindow, live = false): boolean => {
    if (live) windows.markLive(window.id);
    try {
      if (windows.openFloating(window.id, window)) return true;
    } catch (error) {
      console.warn('[窗口] 创建浮窗失败', error);
    }
    if (live) windows.abandonLive(window.id, false);
    windows.closeFloating(window.id);
    return false;
  };

  function tearOff(
    source: string | null,
    make: (open: (window: FloatingWindow) => boolean) => FloatingWindow | null,
    anchor: DragAnchor,
  ): boolean {
    if (!source) return false;
    const sourceWindowId = source === 'main' ? undefined : source;
    const sourceTree = () => sourceWindowId
      ? store.state.floating.find(window => window.id === sourceWindowId)?.root
      : store.state.layout;
    const before = sourceTree();
    const sourceNotes = new Map<string, string>();
    for (const { id, float } of Object.values(store.state.panels)) {
      if (float?.host === source) sourceNotes.set(id, float.anchor);
    }
    const win = make(window => openDetached(window, true));
    if (!win) return false;
    const after = sourceTree();
    const detached = store.state.floating.find(window => window.id === win.id)?.root;
    const carriedNotes = new Map<string, PanelFloat>();
    for (const [id, anchor] of sourceNotes) {
      const placement = store.panel(id)?.float;
      if (placement?.host === win.id && placement.anchor === anchor) carriedNotes.set(id, placement);
    }
    tears.set(source, win.id);
    refresh();
    windows.beginLive(source, win.id, anchor);
    tearTimers.set(win.id, setTimeout(() => {
      tearTimers.delete(win.id);
      if (windows.isShown(win.id)) return;

      const ownsTear = tears.get(source) === win.id;
      if (ownsTear) tears.delete(source);
      const restored = ownsTear && before && after && detached
        && store.rollbackTear(win.id, detached, sourceWindowId, before, after, carriedNotes);
      windows.abandonLive(win.id, ownsTear);
      if (restored) windows.closeFloating(win.id);
      else if (store.state.floating.some(window => window.id === win.id)) windows.revealFloating(win.id);
      if (ownsTear && sourceWindowId) store.reapEmptyWindows(sourceWindowId);
      refresh();
    }, SHOW_TIMEOUT_MS));
    return true;
  }

  async function finishTear(windowId: string, cancelled = false): Promise<void> {
    for (const [source, id] of tears) {
      if (id === windowId) tears.delete(source);
    }
    const pending = tearTimers.get(windowId);
    if (pending) {
      clearTimeout(pending);
      tearTimers.delete(windowId);
    }
    if (cancelled) settleWindow(windowId, null);
    else await settleWindowAfterProbe(windowId);
  }
  windows.onLiveStale = (windowId) => { void finishTear(windowId); };

  // 布局骨架：抓当前工作区的形状 / 照一份形状重排。
  // 核心只知道"形状"，不知道"切片"这回事 —— 存在哪、叫什么名，全是用它的人的事。
  ipcMain.handle('layout:sketch', () => store.sketchLayout());
  ipcMain.handle('layout:apply', (_e, sketch: Parameters<DockIpcOptions['store']['applySketch']>[0], extra?: Parameters<DockIpcOptions['store']['applySketch']>[1]) => {
    const ok = store.applySketch(sketch, extra);
    refresh();
    return ok;
  });

  ipcMain.handle('tabs:close', (_e, tabId: string, windowId?: string) => {
    store.closeTabGroup(tabId, windowId);
    refresh();
    return true;
  });

  // ------------------------------------------------------------ 窗口
  ipcMain.handle('win:control', (e, action: 'minimize' | 'maximize' | 'close') => {
    const win = host.windowFromEvent(e);
    if (!win || win.isDestroyed()) return false;
    if (action === 'minimize') win.minimize();
    // 主窗口走系统最大化；浮窗是 resizable: false（为了关掉系统缩放边框），
    // 系统最大化在那种窗口上会被忽略 —— 由我们自己改 bounds
    else if (action === 'maximize') {
      if (win.isResizable()) {
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
      } else {
        windows.toggleMaximize(win.raw as BrowserWindow);
      }
    } else win.close();
    return true;
  });

  /** 脱离布局，浮成一张便签（anchor = 它落进去的那块区域） */
  ipcMain.handle('panel:float', (_e, panelId: string, host: string, anchor: string, rect: Parameters<DockIpcOptions['store']['floatPanel']>[3]) => {
    store.floatPanel(panelId, host, anchor, rect);
    refresh();
    return true;
  });

  /** 便签归位：给了目标就并到那儿，没给就放回主窗口 */
  ipcMain.handle('panel:dockFloat', (_e, panelId: string, target: DockTarget | null, index?: number) => {
    if (target) {
      if (!store.dockFloatingPanel(panelId, target, index)) return false;
    } else store.unfloatPanel(panelId);
    refresh();
    return true;
  });

  /** 挪动/改大小。拖动过程在渲染层本地走，只有松手才调这里一次 */
  ipcMain.handle('panel:moveFloat', (_e, panelId: string, patch: Parameters<DockIpcOptions['store']['moveFloat']>[1]) => {
    store.moveFloat(panelId, patch);
    refresh();
    return true;
  });

  ipcMain.handle('dock:drop', (_event, panelId: string, target: DockTarget, index?: number) => {
    if (!store.dock(panelId, target, index)) return false;
    refresh();
    return true;
  });

  ipcMain.handle('dock:dropTab', (_event, tabId: string, target: DockTarget, fromWindowId?: string) => {
    if (!store.dockTab(tabId, target, fromWindowId)) return false;
    refresh();
    return true;
  });

  ipcMain.handle('split:ratio', (_event, splitId: string, ratio: number, windowId?: string) => {
    store.setRatio(splitId, ratio, windowId);
    refresh();
    return true;
  });

  ipcMain.handle('tabs:detach', (_event, tabId: string, fromWindowId?: string, rawSize?: DockDragSize) => {
    const size = windows.floatSize(rawSize);
    const win = store.detachTabGroup(tabId, anchoredAt(size, rawSize), fromWindowId, size);
    refresh();
    return Boolean(win);
  });

  ipcMain.handle('panel:openFloat', (_event, panelId: string, size?: { width: number; height: number }) => {
    // 界面给的是 CSS 像素，开窗使用屏幕 DIP。
    const zoom = getZoom();
    const bounds = size
      ? { width: Math.max(360, Math.round(size.width * zoom)), height: Math.max(360, Math.round(size.height * zoom)) }
      : { width: 540, height: 620 };
    const win = store.detachPanel(panelId, undefined, bounds, false, openDetached);
    if (!win) return false;
    refresh();
    return true;
  });

  ipcMain.handle('panel:detach', (_event, panelId: string, fromWindowId?: string, rawSize?: DockDragSize) => {
    const cursor = windows.cursorPoint();
    const size = windows.tearSize(rawSize);
    const at = anchoredAt(size, rawSize);
    const under = windows.windowAt(cursor);
    const sameHost = under?.kind === 'main' ? !fromWindowId : under?.kind === 'floating' && under.windowId === fromWindowId;
    if (sameHost || !under) {
      store.detachPanel(panelId, at, size);
    } else if (under.kind === 'main') {
      store.dock(panelId, { where: 'main', tabId: firstTabGroup(store.state.layout).id, mode: 'center' });
    } else {
      const win = store.state.floating.find((item) => item.id === under.windowId);
      if (win && !tabOfPanel(win.root, panelId)) {
        store.dock(panelId, { where: 'floating', windowId: win.id, tabId: firstTabGroup(win.root).id, mode: 'center' });
      } else {
        store.detachPanel(panelId, at, size);
      }
    }
    refresh();
    return true;
  });

  ipcMain.handle('window:attach', (_event, windowId: string) => {
    store.attachWindow(windowId);
    refresh();
    return true;
  });

  ipcMain.on('drop:probe:reply', (_event, id: number, hit: DropHit | null) => windows.answerProbe(id, hit));

  ipcMain.handle('win:probeCursor', async (event, draw = false): Promise<CursorProbeResult> => {
    const source = sourceKeyOf(event);
    const result = await windows.probeAt(windows.cursorPoint(), undefined, Boolean(draw));
    return result ? { ...result, own: result.target === source } : { target: null, hit: null, own: false };
  });

  ipcMain.on('float:dragBegin', (event) => {
    const id = windowIdOfSender(event);
    if (!id) return;
    pendingLandings.delete(id);
    windows.beginGrab(id);
  });
  ipcMain.on('float:dragMove', (event) => {
    const id = windowIdOfSender(event);
    if (id) windows.moveGrab(id);
  });
  ipcMain.on('float:dragEnd', async (event, cancelled = false, drafts?: Record<string, unknown>) => {
    const id = windowIdOfSender(event);
    if (!id) return;
    if (cancelled) {
      pendingLandings.delete(id);
      windows.endGrab(id);
      return;
    }
    const draftFor: DraftFor | undefined = drafts && ((panelId) =>
      Object.hasOwn(drafts, panelId) ? ownedDraft(event, panelId, drafts[panelId]) : undefined);
    await settleWindowAfterProbe(id, true, draftFor);
  });

  ipcMain.handle('panel:tear', (event, panelId: string, rawSize?: DockDragSize, draft?: unknown) => {
    const source = sourceKeyOf(event);
    const placement = findPanel(store.state, panelId);
    if (!placement || source !== (placement.where === 'main' ? 'main' : placement.windowId)) return false;
    preserveDraft(event, panelId, draft);
    const size = windows.tearSize(rawSize);
    const at = anchoredAt(size, rawSize);
    return tearOff(source, open => store.detachPanel(panelId, at, size, true, open), { dx: rawSize?.dx, dy: rawSize?.dy });
  });

  ipcMain.handle('tabs:tear', (event, tabId: string, rawSize?: DockDragSize, drafts?: Record<string, unknown>) => {
    const source = sourceKeyOf(event);
    if (source && drafts) {
      const root = source === 'main' ? store.state.layout : store.state.floating.find((win) => win.id === source)?.root;
      const tab = root && tabGroupsOf(root).find((group) => group.id === tabId);
      for (const id of tab?.panels ?? []) if (Object.hasOwn(drafts, id)) preserveDraft(event, id, drafts[id]);
    }
    const size = windows.tearSize(rawSize);
    const at = anchoredAt(size, rawSize);
    return tearOff(
      source,
      open => store.detachTabGroup(tabId, at, source === 'main' ? undefined : source ?? undefined, size, true, open),
      { dx: rawSize?.dx, dy: rawSize?.dy },
    );
  });

  ipcMain.on('win:tearMove', (event) => {
    const source = sourceKeyOf(event);
    if (source) windows.moveLive(source);
  });
  ipcMain.on('win:tearTick', (event) => {
    const source = sourceKeyOf(event);
    if (source) windows.tickLive(source);
  });
  ipcMain.on('win:liveReady', () => host.broadcast('win:liveReady'));

  ipcMain.on('win:anchor', (event, dx: number, dy: number) => {
    const id = windowIdOfSender(event);
    const zoom = getZoom();
    if (id) windows.setAnchor(id, dx * zoom, dy * zoom);
  });

  ipcMain.handle('win:isLive', (event) => {
    const win = host.windowFromEvent(event);
    if (!win || win.isDestroyed()) return false;
    const id = windows.windowIdOf(win.webContentsId);
    return Boolean(id && windows.isLive(id));
  });

  ipcMain.on('win:tearEnd', async (event, cancelled = false) => {
    const source = sourceKeyOf(event);
    if (!source) return;
    const windowId = windows.endLive(source)?.windowId ?? tears.get(source);
    tears.delete(source);
    if (windowId) await finishTear(windowId, Boolean(cancelled));
    else windows.sendAll('drag:end');
  });

  ipcMain.on('float:resizeBegin', (event) => {
    const id = windowIdOfSender(event);
    if (id) windows.beginResize(id);
  });
  ipcMain.on('float:resizeMove', (event) => {
    const id = windowIdOfSender(event);
    if (id) windows.resizeMove(id);
  });
  ipcMain.on('float:resizeEnd', (event) => {
    const id = windowIdOfSender(event);
    if (id) windows.endResize(id);
  });
}
