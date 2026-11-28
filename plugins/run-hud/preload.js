/**
 * run-hud 的预加载脚本 —— 页面与主进程之间那根线。
 *
 * 为什么非要一个单独的文件：HUD 那扇窗是 `contextIsolation: true` +
 * `nodeIntegration: false`（安全默认值，不该为一个小浮窗破例），
 * 页面里拿不到 ipcRenderer。要让它能喊"我点了第 2 行"，只能走 contextBridge。
 *
 * 只提供浮窗所需的操作：
 *   jump(panelId) 单向通知 —— 把那个会话摆到眼前，并把 Ensoul 带回前台
 *   asks()        读：此刻哪些面板在等用户点头（核心现成的 chat:asks）
 *   action(name)  展开、收起、打开主窗口、打开菜单
 *   ready()       探针：页面起来了没有
 *
 * 不给它任何读文件 / 执行 / 改窗口的能力：这扇窗只负责画一条状态条。
 */
const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('chat:running', () => ipcRenderer.send('run-hud:activity'));

contextBridge.exposeInMainWorld('hudBridge', {
  jump: (panelId) => {
    const id = String(panelId || '');
    // 空 id 不发 —— 发了主进程那边也只是丢弃，白跑一趟
    if (!id) return;
    ipcRenderer.send('run-hud:jump', id);
  },
  /**
   * 此刻有哪些面板**在等用户点头**。
   *
   * 走核心的 `chat:asks`。浮窗自己就是渲染进程，直接 invoke 就行 ——
   * 不必绕经插件主进程：那条路上读不到 pendingAsk（那是 index.ts 的局部表）。
   */
  asks: () => ipcRenderer.invoke('chat:asks'),
  /** 关闭浮窗并关闭其设置。 */
  close: () => ipcRenderer.send('run-hud:close', 1),
  action: (action) => {
    if (action === 'expand' || action === 'collapse' || action === 'open-main' || action === 'menu') {
      ipcRenderer.send('run-hud:action', action);
    }
  },
  /** 上报行数和卡片的自然高度，供主进程更新窗口边界。 */
  layout: (info) => ipcRenderer.send('run-hud:layout', info || {}),
  /** 探针：页面加载好没有。出问题时能一眼看出断在哪一环 */
  ready: () => ipcRenderer.send('run-hud:ready', { activityWake: true }),
  whenShown: (callback) => {
    ipcRenderer.once('run-hud:shown', () => callback());
  },
});
