'use strict';
// 窗口事件驱动挂载；不扫描轮询，不将编辑窗口挂入桌面。
module.exports = function install(api, isDesk) {
  const { app, BrowserWindow } = require('electron');
  const host = require('./desk-host');
  const bindings = new Map();
  function bind(win) {
    if (bindings.has(win) || win.isDestroyed()) return;
    let restoreFlags = null;
    const sync = () => {
      if (!win.isVisible() || win.webContents.isLoadingMainFrame()) return;
      const query = new URL(win.webContents.getURL()).searchParams;
      if (query.get('mode') !== 'widget' || query.get('edit') === '1') return;
      const item = api.widgetPanels().find(w => w.panelId === query.get('panel'));
      // 沉没沉进桌面层是**插件自己**的账（核心不认识这个字段）
      if (!item || typeof isDesk !== 'function' || !isDesk(item.panelId)) return;
      if (!host.stillMounted(win)) {
        const result = host.mount(win);
        if (!result.ok && !result.already) { api.log(t('桌面挂载失败：') + result.error); return; }
      }
      if (!restoreFlags) restoreFlags = cacheNativeFlags(win, host);
    };
    const safeSync = () => { try { sync(); } catch (e) { api.log(t('桌面挂载失败：') + String(e)); } };
    const releaseFlags = () => { if (restoreFlags) { restoreFlags(); restoreFlags = null; } };
    const close = () => { releaseFlags(); host.unmount(win); };
    const closed = () => { releaseFlags(); host.forget(win); bindings.delete(win); };
    win.webContents.on('did-finish-load', safeSync);
    win.on('show', safeSync);
    win.on('close', close);
    win.on('closed', closed);
    bindings.set(win, { safeSync, close, closed, releaseFlags });
    if (win.webContents.getURL()) safeSync();
  }
  const created = (_event, win) => bind(win);
  app.on('browser-window-created', created);
  BrowserWindow.getAllWindows().forEach(bind);
  return () => {
    app.removeListener('browser-window-created', created);
    for (const [win, handlers] of bindings) {
      handlers.releaseFlags();
      if (!win.isDestroyed()) {
        win.webContents.removeListener('did-finish-load', handlers.safeSync);
        win.removeListener('show', handlers.safeSync);
        win.removeListener('close', handlers.close);
        win.removeListener('closed', handlers.closed);
      }
    }
    bindings.clear();
    host.releaseAll();
  };
};

// 核心 refresh 会反复同步同一组标记；只省略已挂载组件上的重复原生调用。
function cacheNativeFlags(win, host) {
  const restores = [];
  const wrap = (name, signature, initial) => {
    const original = win[name];
    let last = initial, result;
    const adapter = function (...args) {
      if (!host.isMounted(win)) {
        last = null;
        return original.apply(this, args);
      }
      const next = signature(args);
      if (last && next.length === last.length && next.every((value, i) => value === last[i])) return result;
      result = original.apply(this, args);
      last = next;
      return result;
    };
    win[name] = adapter;
    restores.push(() => { if (win[name] === adapter) win[name] = original; });
  };
  // mount 已调用 setAlwaysOnTop(false)，关闭置顶时 level/relativeLevel 不生效。
  wrap('setAlwaysOnTop', args => args[0] ? [true, args[1] ?? 'floating', args[2] ?? 0] : [false], [false]);
  wrap('setSkipTaskbar', args => [args[0]], null);
  return () => restores.forEach(restore => restore());
}
