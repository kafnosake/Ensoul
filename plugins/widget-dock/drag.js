'use strict';

// 沿用本地窗口硬件事件；拖动途中不触发工作区同步或状态广播。
module.exports = function installDrag(api) {
  const { BrowserWindow, ipcMain, screen } = require('electron');
  const sessions = new Map();
  function begin(event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    const query = new URL(win.webContents.getURL()).searchParams;
    if (query.get('mode') !== 'widget' || query.get('edit') === '1') return;
    const panelId = query.get('panel');
    if (!(api.widgetPanels() || []).some(w => w.panelId === panelId && w.box.card)) return;
    const bounds = win.getBounds();
    const point = screen.getCursorScreenPoint();
    sessions.set(event.sender.id, { win, panelId, dx: point.x - bounds.x, dy: point.y - bounds.y, x: bounds.x, y: bounds.y, moved: false });
  }
  function move(event) {
    const session = sessions.get(event.sender.id);
    if (!session) return;
    if (session.win.isDestroyed()) { sessions.delete(event.sender.id); return; }
    const point = screen.getCursorScreenPoint();
    const x = Math.round(point.x - session.dx), y = Math.round(point.y - session.dy);
    if (x === session.x && y === session.y) return;
    try {
      session.win.setBounds({ x, y });
      session.x = x; session.y = y; session.moved = true;
    } catch (error) {
      sessions.delete(event.sender.id);
      api.log(t('桌面拖动失败：') + String(error));
    }
  }
  function finish(event) {
    move(event);
    const session = sessions.get(event.sender.id);
    sessions.delete(event.sender.id);
    if (session?.moved && !session.win.isDestroyed()) api.moveWidgetPanel(session.panelId, session.win.getBounds());
  }
  ipcMain.on('float:dragBegin', begin);
  ipcMain.on('float:dragMove', move);
  ipcMain.on('float:dragEnd', finish);
  return () => {
    ipcMain.removeListener('float:dragBegin', begin);
    ipcMain.removeListener('float:dragMove', move);
    ipcMain.removeListener('float:dragEnd', finish);
    for (const session of sessions.values()) {
      if (session.moved && !session.win.isDestroyed()) api.moveWidgetPanel(session.panelId, session.win.getBounds());
    }
    sessions.clear();
  };
};
