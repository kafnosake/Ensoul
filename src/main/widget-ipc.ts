import { BrowserWindow, Menu } from 'electron';
import { t } from '../shared/i18n';
import type { RpcIpcMain } from './rpc';
import type { store as workspaceStore } from './store';
import type { windows as appWindows } from './windows';

interface WidgetIpcOptions {
  store: Pick<typeof workspaceStore, 'panel' | 'floatWidget' | 'moveWidget' | 'unwidget' | 'declareComponent' | 'closePanel'>;
  windows: Pick<typeof appWindows, 'openWidgetEditor' | 'moveWidget'>;
  refresh(): void;
}

export function registerWidgetIpc(
  ipcMain: Pick<RpcIpcMain, 'handle'>,
  { store, windows, refresh }: WidgetIpcOptions,
): void {
  /**
   * 挂件窗口：面板变成一扇独立小窗（见 Panel.widget）。
   *
   * 这一跳只是「登记 + 刷新」：开窗由 windows.sync() 按 store 对齐着来 ——
   * 渲染层和插件都不该直接碰窗口，不然 store 和屏幕上的窗口迟早各说各话。
   */
  ipcMain.handle('panel:widget', (_e, panelId: string, box: Parameters<WidgetIpcOptions['store']['floatWidget']>[1]) => {
    const p = store.panel(String(panelId || ''));
    if (!p) return false;
    store.floatWidget(String(panelId), box ?? {});
    refresh();
    return true;
  });

  ipcMain.handle('widget:edit', (e, panelId: string) => {
    const id = String(panelId || '');
    const query = new URL(e.sender.getURL()).searchParams;
    if (!store.panel(id)?.widget || query.get('panel') !== id || query.get('mode') !== 'widget') return false;
    windows.openWidgetEditor(id);
    return true;
  });

  ipcMain.handle('widget:menu', (e, panelId: string) => {
    const id = String(panelId || '');
    const p = store.panel(id);
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!p?.widget || !win) return false;
    const query = new URL(e.sender.getURL()).searchParams;
    if (query.get('panel') !== id || query.get('mode') !== 'widget') return false;
    Menu.buildFromTemplate([
      { label: t('编辑组件'), click: () => windows.openWidgetEditor(id) },
      { label: p.component ? t('更新收藏') : t('收藏组件'), enabled: !p.privacy,
        click: () => { store.declareComponent(id, p.title); refresh(); } },
      { type: 'separator' },
      { label: t('删除桌面组件'), click: () => { store.closePanel(id); refresh(); } },
    ]).popup({ window: win });
    return true;
  });

  ipcMain.handle('widget:move', (_e, panelId: string, patch: Parameters<WidgetIpcOptions['store']['moveWidget']>[1]) => {
    windows.moveWidget(String(panelId || ''), patch ?? {});
    store.moveWidget(String(panelId || ''), patch ?? {});
    refresh();
    return true;
  });

  /** 挂件归位：取消 widget 状态，摆回主窗口的停靠树 */
  ipcMain.handle('widget:restore', (_e, panelId: string) => {
    const id = String(panelId || '');
    const panel = store.panel(id);
    if (!panel?.widgetReturn || panel.widget) return false;
    store.floatWidget(id, panel.widgetReturn);
    refresh();
    return true;
  });

  ipcMain.handle('widget:close', (_e, panelId: string) => {
    store.unwidget(String(panelId || ''));
    refresh();
    return true;
  });
}
