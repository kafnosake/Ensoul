import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron';
import type { ChatDeltaEvent, ChatProgressEvent, ChatRetractEvent, DockTarget, FileListOptions, ModelSelectionPatch, PanelCloseResult, RecentPanelClose } from '../shared/types';
import type { CursorProbeResult, DockDragSize, DropProbe, ProbeHit } from '../shared/dock-protocol';
import type { NotePatchResult } from '../shared/desktop-note';
import type { PanelZoomAction } from '../shared/panel-zoom';
import type { ChatDraftContent, ChatSubmitDraft, ChatTextOnlyScope, DraftMediaFields, DraftReadState } from '../shared/chat-draft';
import type { WidgetEditRequest } from '../shared/widget-editor';
const WIDGET_EDIT_CHANNEL: typeof import('../shared/widget-editor').WIDGET_EDIT_REQUEST = 'ui:editWidget';

/**
 * 预加载：只暴露一组明确的、被审查过的通道，渲染进程拿不到 Node 能力。
 * 主窗口和浮窗用的是同一份 API —— 它们承载的都是停靠树，本来就是同一套东西。
 */

const queryOf = (key: string): string | undefined => {
  const fromSearch = new URLSearchParams(location.search).get(key);
  if (fromSearch) return fromSearch;
  const hit = process.argv.find((a) => a.includes(`${key}=`));
  if (!hit) return undefined;
  const m = hit.match(new RegExp(`${key}=([^&]+)`));
  return m ? decodeURIComponent(m[1]) : undefined;
};

const on = (channel: string, cb: (...args: any[]) => void) => {
  const fn = (_e: unknown, ...args: any[]) => cb(...args);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

/** 一条还没发出去的话：排队项和插话项形状一样，界面上就一套画法 */
interface SteerItemView {
  id: string;
  text: string;
  images?: string[];
  at?: number;
  /** 插话条目：奔着哪一轮去的（界面上标"等这一轮读"、换轮后认过期） */
  run?: string;
}


/**
 * 过 IPC 的那一份待答请求。字段与 src/renderer/core/api.ts 的 AskView 对齐 ——
 * 两边都从主进程的 askView() 收；各写各的只为不互相引包。
 */
interface AskWireView {
  text: string;
  confirm: string;
  cancel: string;
  defer?: string;
  armed?: boolean;
  /** 结构化问答的题目；没有它就是那条老路：两个按钮 */
  questions?: {
    id: string;
    question: string;
    detail?: string;
    header?: string;
    options?: { label: string; description?: string }[];
    multiSelect?: boolean;
  }[];
}

const api = {
  browser: {
    bindGuest: (webContentsId: number, panelId: string, tabId?: string): Promise<boolean> =>
      ipcRenderer.invoke('browser:bindGuest', webContentsId, panelId, tabId),
  },
  mode: (queryOf('mode') as 'main' | 'floating' | 'widget' | 'shot') ?? 'main',
  windowId: queryOf('window'),
  /** 挂件窗口：它是哪一块面板的那扇窗（见 Panel.widget） */
  widgetPanel: queryOf('panel'),
  /** 截图窗（mode=shot）：它要渲染的是哪一块面板（见 main/shot.ts） */
  shotPanel: queryOf('shotPanel'),
  /**
   * 「我画好了 / 我画不出来」—— 只有截图窗用得上（见 renderer/shell/ShotShell.tsx）。
   *
   * 为什么非要有这一句：截一块**后台面板**只能现开一扇窗把它单独渲染一遍，
   * 而"渲染完了"这件事只有渲染层自己知道。主进程数秒数会两头不讨好 ——
   * 快了截到半块、慢了纯白等，面板里有图 / 长对话时那个秒数根本猜不准。
   */
  shot: {
    ready: () => ipcRenderer.send('shot:ready'),
    fail: (why: string) => ipcRenderer.send('shot:fail', String(why || '')),
  },

  /**
   * 拖进来的文件 → 它在磁盘上的**绝对路径**。
   *
   * 为什么只能在这儿转一手：Electron 32 起拿掉了 `File.path`，官方的替代是
   * `webUtils.getPathForFile`，而这个函数**只在 preload 里够得着** —— 渲染层
   * （含插件面板的脸）拿不到。拿不到路径就回空串，调用方自己退回"临时看一眼"。
   */
  files: {
    pathFor: (file: File): string => {
      try {
        return webUtils.getPathForFile(file) || '';
      } catch {
        return '';
      }
    },
  },
  tasks: {
    list: (panelId: string) => ipcRenderer.invoke('tasks:list', panelId),
    get: (id: string, panelId: string) => ipcRenderer.invoke('tasks:get', id, panelId),
    cancel: (id: string, panelId: string) => ipcRenderer.invoke('tasks:cancel', id, panelId),
    accept: (id: string, panelId: string) => ipcRenderer.invoke('tasks:accept', id, panelId),
    onChanged: (cb: () => void) => on('tasks:changed', cb),
  },

  workspace: {
    get: () => ipcRenderer.invoke('ws:state'),
    onState: (cb: (state: any) => void) => on('ws:state', cb),
    /** 弹系统目录选择器换一个工作区；取消返回 null */
    pick: () => ipcRenderer.invoke('ws:pick'),
    /** 切回最近开过的某个工作区 */
    open: (dir: string) => ipcRenderer.invoke('ws:open', dir),
    /** 这份软件自己所在的目录（不是 checkout 就是空串）+ 现在的工作区 */
    self: () => ipcRenderer.invoke('ws:self'),
  },

  /** 布局骨架：抓当前工作区的形状 / 照一份形状重排 */
  layout: {
    sketch: () => ipcRenderer.invoke('layout:sketch'),
    apply: (sketch: any, extra?: any) => ipcRenderer.invoke('layout:apply', sketch, extra),
  },

  /**
   * 右栏终端使用 node-pty 在主进程中管理终端，Windows 上使用 ConPTY。
   *
   * 五条一组：起、写、改尺寸、读回放、重开/收尾。进程住在主进程
   * （见 main/terminal.ts），按**面板 id** 记账 —— 切走再切回来还是同一个 shell，
   * `cd` 过的目录、跑着的 REPL 都还在。
   * 输出增量走广播 `term:data`（**原始字节流，含转义序列**，由 xterm 负责画）。
   */
  term: {
    start: (panelId: string, cwd?: string, cols?: number, rows?: number) =>
      ipcRenderer.invoke('term:start', panelId, cwd, cols, rows),
    /** 原样写（xterm 的 Enter 已经是 \r，这里不补回车） */
    write: (panelId: string, data: string) => ipcRenderer.invoke('term:write', panelId, data),
    /** 量出几列几行告诉 pty —— 全屏程序靠它排版 */
    resize: (panelId: string, cols: number, rows: number) => ipcRenderer.invoke('term:resize', panelId, cols, rows),
    read: (panelId: string) => ipcRenderer.invoke('term:read', panelId),
    restart: (panelId: string, cwd?: string, cols?: number, rows?: number) =>
      ipcRenderer.invoke('term:restart', panelId, cwd, cols, rows),
    /** 收掉这一页的 pty（页签关掉时调；切页签不调 —— 那只是"不看它了"） */
    close: (panelId: string) => ipcRenderer.invoke('term:close', panelId),
    /**
     * 输出增量（原始字节流；xterm 那边 write 进去就行）。
     *
     * `seq` 与 `instanceAt` 是**新增字段**：
     * 前者是这一段是这份会话的第几号输出，后者是它属于哪一份会话。
     * 界面拿 `seq` 跟启动回执里的 `seqAt`（快照截止序号）比，只补写比它大的那几段 ——
     * 于是重开一个正在输出的终端既不丢最后一行、也不把快照结尾重写一遍。
     */
    onData: (cb: (p: { panelId: string; data: string; seq?: number; instanceAt?: number }) => void) => on('term:data', cb),
    onExit: (cb: (p: { panelId: string; exitCode: number; instanceAt?: number }) => void) => on('term:exit', cb),
  },

  panel: {
    create: (partial: any, target?: any) => ipcRenderer.invoke('panel:create', partial, target),
    /** 关面板（收进"最近关闭"，不是真删）。回三态回执，见 shared/types 的 PanelCloseResult */
    close: (id: string, draft?: string) => ipcRenderer.invoke('panel:close', id, draft) as Promise<PanelCloseResult>,
    patch: (id: string, patch: any) => ipcRenderer.invoke('panel:patch', id, patch),
    zoom: (id: string, action: PanelZoomAction, parentId?: string) => ipcRenderer.invoke('panel:zoom', id, action, parentId),
    /**
     * **定点**改一张便签的文本（桌面组件失焦保存）。
     *
     * 只报"哪块面板 / 哪个节点 / 什么文本 / 开始编辑时读到的是什么"，主进程拿
     * **此刻**的配置现合并 —— 不看渲染层手里那份可能过期的快照。
     * 回 NotePatchResult：ok:false 时一个字都没写（草稿由界面留着），
     * ok:true + changed:false = 内容没变、连盘都没碰。
     */
    patchNote: (id: string, path: number[], value: string, baseline?: string | null) =>
      ipcRenderer.invoke('panel:patchNote', id, path, value, baseline) as Promise<NotePatchResult>,

    /**
     * 一块面板的**完整正文**（对话 / 压缩存档 / 修订）。
     *
     * 广播（ws:state）里只有骨架 + 摘要 —— 正文十几 MB，每广播一次就拖着它走，
     * 那正是"点一下要等一秒"的根。ChatDock 挂载时按需拉这一条补上。
     */
    body: (id: string) => ipcRenderer.invoke('panel:body', id),
    activate: (id: string) => ipcRenderer.invoke('panel:activate', id),
    focus: (id: string) => ipcRenderer.invoke('panel:focus', id) as Promise<boolean>,
    rollback: (id: string) => ipcRenderer.invoke('panel:rollback', id),
    redo: (id: string) => ipcRenderer.invoke('panel:redo', id),
    /** 改过哪些版本（新的在前），每条带原始下标 */
    history: (id: string) => ipcRenderer.invoke('panel:history', id),
    /** 恢复到指定那一版 */
    restore: (id: string, index: number) => ipcRenderer.invoke('panel:restore', id, index),
    detach: (id: string, fromWindowId?: string, size?: DockDragSize) => ipcRenderer.invoke('panel:detach', id, fromWindowId, size),
    /**
     * **确定性**开辟为独立浮窗：不判光标底下是谁、不判这一拖是不是"拿出来"，说开就开。
     * 跟 detach 的分水岭：那条路是为"拖出来"服务的，落点归光标；这条是给"点一下就想看"的
     * 入口用的（头栏「N 个任务 ▾」里点任务行 → 打开它的执行会话）。
     */
    openFloat: (id: string, size?: { width: number; height: number }) =>
      ipcRenderer.invoke('panel:openFloat', id, size),
    /** 拖动途中就把它撕下来：当场立一块浮窗挂在光标下（浏览器那套） */
    tear: (id: string, size?: DockDragSize, draft?: string) =>
      ipcRenderer.invoke('panel:tear', id, size, ...(draft === undefined ? [] : [draft])),
    /** 把工作区里的文件打开到文本面板（panelId = 从哪块面板点的，决定能不能越界） */
    openFile: (rel: string, panelId?: string) => ipcRenderer.invoke('panel:openFile', rel, panelId),
    /** 脱离布局，浮成一张便签（anchor = 它落进去的那块区域） */
    float: (panelId: string, host: string, anchor: string, rect: any) =>
      ipcRenderer.invoke('panel:float', panelId, host, anchor, rect),
    /** 便签归位，回到停靠树里 */
    dockFloat: (panelId: string, target: any, index?: number) =>
      ipcRenderer.invoke('panel:dockFloat', panelId, target, index),
    /** 挪动/改大小；拖动过程在本地走，松手才调这里 */
    moveFloat: (panelId: string, patch: any) => ipcRenderer.invoke('panel:moveFloat', panelId, patch),
    /** 把收进"最近关闭"的面板放回来 */
    reopen: (id: string, expected?: RecentPanelClose) =>
      expected ? ipcRenderer.invoke('closed:reopen', id, expected) : ipcRenderer.invoke('closed:reopen', id),
    /** 从"最近关闭"里彻底忘掉一条（归档 + 全部配套数据） */
    forget: (id: string) => ipcRenderer.invoke('closed:forget', id),
  },

  /** 最近关闭的面板（关掉 ≠ 删掉） */
  closed: {
    list: () => ipcRenderer.invoke('closed:list'),
  },

  /**
   * 收纳区（顶上那条）：存的是**面板本身**（对话、草稿、状态一起），本体在 components/<id>.json。
   * save = 收起来（从布局里摘掉），create = 打开那个面板（条目一直留着；开着就切过去，不开第二份）。
   * remove = 真删，只有 设置 → 组件 会调它；pin / unpin = 收进 / 撤出顶上那条收纳区，内容都不动。
   */
  components: {
    list: () => ipcRenderer.invoke('cmp:list'),
    /** 这一页的两处来源：本机面板本体目录、工作区做法目录，各查到几条 */
    where: () => ipcRenderer.invoke('cmp:where'),
    save: (panelId: string, name: string, targetIndex?: number, draft?: string) =>
      ipcRenderer.invoke('cmp:save', panelId, name, targetIndex, ...(draft === undefined ? [] : [draft])),
    /** 把**整个标签组**收进收纳区：组里每个面板各收一件，返回收成的件数 */
    saveGroup: (tabId: string, windowId?: string, targetIndex?: number, drafts?: Record<string, string>) =>
      ipcRenderer.invoke('cmp:saveGroup', tabId, windowId, targetIndex, ...(drafts ? [drafts] : [])),
    /** 收纳区组件重新排序：支持拖拽排序 */
    reorder: (order: string[]) => ipcRenderer.invoke('cmp:reorder', order),
    /** 写下组件声明（面板不消失，只是从此被永久保存） */
    declare: (panelId: string, name: string) => ipcRenderer.invoke('cmp:declare', panelId, name),
    /** 给一条组件**改名**：声明名和面板标题一起改，做法文件跟着走 */
    rename: (id: string, name: string) => ipcRenderer.invoke('cmp:rename', id, name),
    remove: (id: string) => ipcRenderer.invoke('cmp:remove', id),
    /** 收进顶上那条收纳区（钉住）—— 内容一个字不动 */
    pin: (id: string) => ipcRenderer.invoke('cmp:pin', id),
    /** 从顶上那条**释放**：撤下来而已，本体与库里那一条都留着 */
    unpin: (id: string) => ipcRenderer.invoke('cmp:unpin', id),
    /** 克隆一块新的（新 id、新对话线程），原件不动 */
    clone: (id: string, target?: any, index?: number) => ipcRenderer.invoke('cmp:clone', id, target, index),
    create: (id: string, target?: any, index?: number) => ipcRenderer.invoke('cmp:create', id, target, index),
    /** 收纳区上最多摆几个（超出的收进「»」下拉） */
    setBarMax: (n: number) => ipcRenderer.invoke('cmp:setBarMax', n),
    /** 导出成**一个文件**（只有做法，不带对话）—— 换台机器导进去就是同款一块面板 */
    exportPack: (id: string) => ipcRenderer.invoke('cmp:export', id),
    /** 导入一个组件文件（变成 设置 → 组件 里的一条，新面板 id） */
    importPack: () => ipcRenderer.invoke('cmp:import'),
  },

  /**
   * 文件读写。
   *
   * ==`panelId` 不是在传"哪个文件"，是在传"此刻在替哪块面板干活"== ——
   * 主进程的完全权限 / 创造模式边界都是**按会话**算的（main/fsapi 的 isUnconfined /
   * isCreative），而那个身份原先只由工具调用入口 `runAsPanel` 建立。
   * 界面自己发起的读写（右栏看文件、文本面板存盘、文件树列目录）一路都没有身份，
   * 于是主进程一律当成"夹在工作区里"—— 哪怕这块面板明明开着完全权限，
   * 右栏点开 `C:/Path/To/Ensoul/...` 照样只得到一句"越出工作区"。
   * 所以界面这一层必须把面板 id 带过来；老调用不传就还是老行为（工作区边界）。
   */
  fs: {
    root: () => ipcRenderer.invoke('fs:root'),
    list: (rel: string, panelId?: string, options?: FileListOptions) =>
      options ? ipcRenderer.invoke('fs:list', rel, panelId, options) : ipcRenderer.invoke('fs:list', rel, panelId),
    resolve: (rel: string, panelId?: string, options?: { literal?: boolean }) =>
      ipcRenderer.invoke('fs:resolve', rel, panelId, options),
    read: (rel: string, panelId?: string) => ipcRenderer.invoke('fs:read', rel, panelId),
    /** 打开文件时连**版本**一起给（编辑器条件写入的基线） */
    readVersioned: (rel: string, panelId?: string, options?: import('../shared/file-version').FileReadOptions) =>
      options ? ipcRenderer.invoke('fs:readVersioned', rel, panelId, options) : ipcRenderer.invoke('fs:readVersioned', rel, panelId),
    readJson: (rel: string, panelId?: string): Promise<import('../shared/json-snapshot').JsonSnapshot> =>
      ipcRenderer.invoke('fs:readJson', rel, panelId),
    write: (rel: string, text: string, panelId?: string, expectedVersion?: import('../shared/file-version').FileVersion | null, opts?: import('../shared/file-version').FileWriteOptions) =>
      ipcRenderer.invoke('fs:write', rel, text, panelId, expectedVersion ?? null, opts),
    /** 另存副本：写成同目录下另一个**不存在**的文件，返回它的相对路径 */
    saveCopy: (rel: string, text: string, panelId?: string) => ipcRenderer.invoke('fs:saveCopy', rel, text, panelId),
    onCopyCreated: (cb: (event: { root: string; dir: string }) => void) => on('fs:copyCreated', cb),
  },

  /** 设置：只显示与工作区切换；模型 api 在后台配置文件里改，前台没有入口 */
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    setWorkspace: (dir: string) => ipcRenderer.invoke('settings:setWorkspace', dir),
    /** 完全权限：**按会话** —— 给面板 id 就只改那一个会话能读写工作区之外的路径 */
    setFullAccess: (panelId: string, on: boolean) => ipcRenderer.invoke('settings:setFullAccess', panelId, on),
    /** 不留痕：这个会话不写盘（正文 / 归档 / 历史抽屉 / 便签 / 语义索引） */
    setPrivacy: (panelId: string, on: boolean) => ipcRenderer.invoke('settings:setPrivacy', panelId, on),
    /** 工作模式：**按会话** —— 给面板 id 就只改那一个会话的模式 */
    setPanelMode: (panelId: string, mode: string) => ipcRenderer.invoke('settings:setPanelMode', panelId, mode),
    /** 新会话的默认权限：true = 以后新建的面板一落地就是完全权限（已开着的不动） */
    setDefaultFullAccess: (on: boolean) => ipcRenderer.invoke('settings:setDefaultFullAccess', on),
    revealConfig: () => ipcRenderer.invoke('settings:revealConfig'),
  },

  dock: {
    /** 拖放的唯一入口：中央并入标签组，四边在那旁边自然分出新的停靠区 */
    drop: (panelId: string, target: DockTarget, index?: number) => ipcRenderer.invoke('dock:drop', panelId, target, index),
    /** 拖动整个标签组 */
    dropTab: (tabId: string, target: DockTarget, fromWindowId?: string) =>
      ipcRenderer.invoke('dock:dropTab', tabId, target, fromWindowId),
    /** 整个标签组拖出去，变成一个浮窗 */
    detachTabs: (tabId: string, fromWindowId?: string, size?: DockDragSize) =>
      ipcRenderer.invoke('tabs:detach', tabId, fromWindowId, size),
    /** 拖动途中把整组标签撕下来 */
    tearTabs: (tabId: string, size?: DockDragSize, drafts?: Record<string, string>) =>
      ipcRenderer.invoke('tabs:tear', tabId, size, ...(drafts ? [drafts] : [])),
    setRatio: (splitId: string, ratio: number, windowId?: string) =>
      ipcRenderer.invoke('split:ratio', splitId, ratio, windowId),
    closeTabs: (tabId: string, windowId?: string) => ipcRenderer.invoke('tabs:close', tabId, windowId),
  },

  window: {
    /** 归一化：浮窗整棵树并回主窗口 */
    attach: (windowId: string) => ipcRenderer.invoke('window:attach', windowId),
    control: (action: 'minimize' | 'maximize' | 'close') => ipcRenderer.invoke('win:control', action),
    closeWidget: (panelId: string) => ipcRenderer.invoke('widget:close', panelId),
    restoreWidget: (panelId: string) => ipcRenderer.invoke('widget:restore', panelId),
    widgetMenu: (panelId: string) => ipcRenderer.invoke('widget:menu', panelId),
    editWidget: (panelId: string) => ipcRenderer.invoke('widget:edit', panelId),
    moveWidget: (panelId: string, patch: any) => ipcRenderer.invoke('widget:move', panelId, patch),
    // 界面只报手势信号，指针坐标由主进程自己取（screenX 的单位并不可靠）
    beginDrag: () => ipcRenderer.send('float:dragBegin'),
    moveDrag: () => ipcRenderer.send('float:dragMove'),
    endDrag: (cancelled = false, drafts?: Record<string, string>) =>
      ipcRenderer.send('float:dragEnd', cancelled, ...(drafts ? [drafts] : [])),
    beginResize: () => ipcRenderer.send('float:resizeBegin'),
    resizeMove: () => ipcRenderer.send('float:resizeMove'),
    resizeEnd: () => ipcRenderer.send('float:resizeEnd'),
    /** 主进程来问「这个点下面是哪一块」—— 由本窗口用 DOM 回答（见 dock/drag.ts 的 probeAt） */
    onProbe: (cb: (q: DropProbe) => void) => on('drop:probe', cb),
    /** 把算出来的落点回给主进程 */
    probeReply: (id: number, hit: ProbeHit | null) => ipcRenderer.send('drop:probe:reply', id, hit),
    /** 提示收掉：这一拖结束了 */
    onProbeEnd: (cb: () => void) => on('drop:probe:end', cb),
    /** 光标底下那扇窗说「落在哪」—— 拖到别的窗口上时靠它 */
    probeCursor: (draw = false) => ipcRenderer.invoke('win:probeCursor', draw) as Promise<CursorProbeResult>,
    /** 我刚被撕下来、正挂在光标下？是的话这块窗口负责回报"拖到哪了 / 松手了" */
    isLive: () => ipcRenderer.invoke('win:isLive'),
    tearMove: () => ipcRenderer.send('win:tearMove'),
    /** 拖动中的心跳：手停住不动也照发，主进程靠它区分"还按着"和"松手信号丢了" */
    tearTick: () => ipcRenderer.send('win:tearTick'),
    tearEnd: (cancelled = false) => ipcRenderer.send('win:tearEnd', cancelled),    /** 主进程宣布"这一拖结束了" —— 每个窗口据此把自己那份状态清干净 */
    onDragEnd: (cb: () => void) => on('drag:end', cb),
    /** 撕下来那块窗口上屏了 */
    liveReady: () => ipcRenderer.send('win:liveReady'),
    /** 撕下来那块自己量出标签中心，回给主进程当跟手锚点 */
    readyAnchor: (dx: number, dy: number) => ipcRenderer.send('win:anchor', dx, dy),
    /** 收到「上屏了」—— 源窗口据此把跟手的吊牌收掉 */
    onLiveReady: (cb: () => void) => on('win:liveReady', cb),
  },

  /**
   * 界面缩放 —— **一个乘区**，主进程说了算。
   *
   * 渲染层只管说"要几倍"，真正落下去的是 Electron 原生缩放（webContents.setZoomFactor）：
   * 文字重排、布局重算，跟系统缩放一个道理，新装的面板/插件一张都不用适配。
   * 不用 CSS 乘区：主进程看不见它，跨窗口拖拽的坐标换算会当场分家。
   */
  ui: {
    /**
     * 界面与助手的语言。真源在主进程（见 main/lang.ts）—— 它同时决定界面文案、
     * 助手回话的语言、以及插件声明里的显示名，那三处分别在渲染层、主进程和插件里，
     * 得有一个地方同时够得到。
     */
    getLang: () => ipcRenderer.invoke('ui:lang:get'),
    setLang: (lang: string) => ipcRenderer.invoke('ui:lang:set', lang),
    /** 别的窗口改了 —— 跟上 */
    onLang: (cb: (lang: string) => void) => on('ui:lang', cb),
    /** 全局：所有窗口一起变，落盘，下次开机还是它 */
    getZoom: () => ipcRenderer.invoke('ui:zoom:get'),
    setZoom: (factor: number) => ipcRenderer.invoke('ui:zoom:set', factor),
    /** 别的窗口改了（或主进程钳过范围）—— 跟上，别自己再算一遍 */
    onZoom: (cb: (factor: number) => void) => on('ui:zoom', cb),
    /**
     * 主进程按住了 Ctrl/⌘+W（那个键 Chromium 自己要拿去关窗口，渲染层根本收不到），
     * 通知界面：关掉**当前这块面板**，别关窗口。
     */
    onClosePanel: (cb: () => void) => on('ui:closePanel', cb),
    /**
     * 主进程把外链交给系统浏览器、**交不出去**时（没默认浏览器 / 关联程序失效）。
     *
     * 只发给触发那次点击的那扇窗 —— 主进程那边判过 isDestroyed() 才发，
     * 所以这里收到就一定是"我还活着、而且是我点的"。别拿去广播给别的面板。
     */
    onExternalFailed: (cb: (p: { url: string }) => void) => on('ui:externalFailed', cb),
    /**
     * 把窗口里的一块矩形截成图，返回磁盘路径（不是 base64）。
     * rect 用窗口内的 CSS 像素（就是 getBoundingClientRect 那套）。
     */
    captureRect: (rect: { x: number; y: number; width: number; height: number }) =>
      ipcRenderer.invoke('ui:captureRect', rect) as Promise<{ ok: boolean; file?: string; error?: string }>,
    onEditWidget: (cb: (request: WidgetEditRequest) => void) => on(WIDGET_EDIT_CHANNEL, cb),
  },

  model: {
    /** 模型来自本应用自己的提供方配置；这里只能看和选 */
    get: (hostKey: string) => ipcRenderer.invoke('model:get', hostKey),
    catalog: () => ipcRenderer.invoke('model:catalog'),
    set: (hostKey: string, patch: ModelSelectionPatch) => ipcRenderer.invoke('model:set', hostKey, patch),
  },

  /** 提供方的增删改（密钥从这儿进，不会被读回来） */
  providers: {
    catalog: () => ipcRenderer.invoke('providers:catalog'),
    presets: () => ipcRenderer.invoke('providers:presets'),
    save: (provider: any) => ipcRenderer.invoke('providers:save', provider),
    remove: (key: string) => ipcRenderer.invoke('providers:remove', key),
    /** 问服务端有哪些模型（用表单里现填的地址和密钥，密钥没填就用已存的） */
    models: (draft: { key: string; baseUrl?: string; apiKey?: string }) => ipcRenderer.invoke('providers:models', draft),
  },

  /** 技能与插件：跟软件走，不跟工作区走 —— 换工作区不该把能力弄丢 */
  ext: {
    list: () => ipcRenderer.invoke('ext:list'),
    panels: (force?: boolean) => ipcRenderer.invoke('ext:panels', force),
    toggle: (kind: 'skill' | 'plugin', name: string, on: boolean) =>
      ipcRenderer.invoke('ext:toggle', kind, name, on),
    readSkill: (name: string) => ipcRenderer.invoke('ext:readSkill', name),
    setParam: (plugin: string, key: string, value: unknown) =>
      ipcRenderer.invoke('ext:setParam', plugin, key, value),
    /**
     * 装一个 .ensoulpack 扩展包。
     *
     * 只递字节，不许在这里解析：渲染层没有 require / zlib（窗口是 sandbox +
     * contextIsolation），zip 那条链整个住在主进程。
     * 两趟 —— inspect 先算清单（要念给用户听），install 才落盘。
     */
    inspectPack: (bytes: ArrayBuffer, scope?: import('../shared/storage').ExtensionInstallScope) => ipcRenderer.invoke('ext:inspectPack', bytes, scope),
    installPack: (bytes: ArrayBuffer, scope?: import('../shared/storage').ExtensionInstallScope) => ipcRenderer.invoke('ext:installPack', bytes, scope),
    /** 设置里的插件分区：有哪些页 / 某一页的内容 / 点一个动作 */
    sections: () => ipcRenderer.invoke('ext:sections'),
    section: (plugin: string, id: string) => ipcRenderer.invoke('ext:section', plugin, id),
    mountedSection: (plugin: string, id: string, query?: string) => ipcRenderer.invoke('ext:mountedSection', plugin, id, query),
    sectionAction: (plugin: string, id: string, actionId: string, rowId: string) =>
      ipcRenderer.invoke('ext:sectionAction', plugin, id, actionId, rowId),
    reveal: (which: 'skills' | 'plugins') => ipcRenderer.invoke('ext:reveal', which),
  },

  /** 本地运行环境 */
  env: {
    get: () => ipcRenderer.invoke('env:get'),
    save: (cfg: any) => ipcRenderer.invoke('env:save', cfg),
    /**
     * 显式**部分更新**：只递真正改动的那几个键（主进程一次读—改—写合并）。
     * 跟 save 同一个合并逻辑；多留这一条是为了让调用方一眼看出递的是 patch。
     */
    patch: (patch: any) => ipcRenderer.invoke('env:patch', patch),
    detect: () => ipcRenderer.invoke('env:detect'),
    testPython: (pyPath: string) => ipcRenderer.invoke('env:testPython', pyPath),
    pickFile: () => ipcRenderer.invoke('env:pickFile'),
    inspectPython: (record: { id?: string; path?: string; name?: string }) => ipcRenderer.invoke('env:inspectPython', record),
    removePython: (record: { id?: string; path?: string }) => ipcRenderer.invoke('env:removePython', record),
    /**
     * **只摘登记**：把一条解释器从名单里拿掉（激活项自行回落）。
     *
     * 跟 removePython 的分界就写在这条注释里：**不碰磁盘、不杀进程、不 purgeDir**。
     * 它是「清盘成功但配置没写成」时的重试入口 —— 让 removePython 再跑一遍会再删一次盘。
     */
    unregisterPython: (record: { id?: string }) => ipcRenderer.invoke('env:unregisterPython', record),
    listOrphans: () => ipcRenderer.invoke('env:listOrphans'),
    removeOrphan: (dir: string) => ipcRenderer.invoke('env:removeOrphan', dir),
  },

  /** 看图：把一张图交给系统（用默认程序打开 / 在文件夹里显示） */
  shell: {
    open: (p: string) => ipcRenderer.invoke('shell:openFile', p),
    reveal: (p: string) => ipcRenderer.invoke('shell:revealFile', p),
    /**
     * 产物右键菜单那几条。**全部回"错误说明"**（空串 = 成了），
     * 界面照原样显示/复制，不在这里编人话 —— 跟 shell.open 一个口径。
     */
    openWith: (p: string) => ipcRenderer.invoke('shell:openWith', p),
    copyImage: (p: string) => ipcRenderer.invoke('shell:copyImage', p),
    /** 另存为：弹系统保存框，拷一份过去 */
    saveCopy: (p: string) => ipcRenderer.invoke('shell:saveCopy', p),
  },

  zoom: {
    getFactor: () => webFrame.getZoomFactor(),
    setFactor: (f: number) => webFrame.setZoomFactor(f),
  },

  chat: {
    claimDraftMedia: <Field extends keyof DraftMediaFields>(panelId: string, field: Field):
      Promise<{ token: number; value: DraftMediaFields[Field] | null } | null> =>
      ipcRenderer.invoke('chat:claimDraftMedia', panelId, field),
    setDraftMedia: <Field extends keyof DraftMediaFields>(
      panelId: string, field: Field, token: number, value: DraftMediaFields[Field], readIds?: string[],
    ): Promise<boolean> => ipcRenderer.invoke('chat:setDraftMedia', panelId, field, token, value, readIds),
    startDraftRead: (panelId: string, id: string, count: number): Promise<boolean> =>
      ipcRenderer.invoke('chat:startDraftRead', panelId, id, count),
    finishDraftRead: (panelId: string, id: string, shots: string[], error: string): Promise<boolean> =>
      ipcRenderer.invoke('chat:finishDraftRead', panelId, id, shots, error),
    getDraftReads: (panelId: string): Promise<DraftReadState | null> => ipcRenderer.invoke('chat:getDraftReads', panelId),
    onDraftReadsChanged: (callback: (event: { panelId: string }) => void) => on('chat:draftReadsChanged', callback),
    getRejectedDrafts: (panelId: string): Promise<ChatSubmitDraft[]> =>
      ipcRenderer.invoke('chat:getRejectedDrafts', panelId),
    resolveRejectedDrafts: (panelId: string, ids: string[], merged: ChatDraftContent | null): Promise<boolean> =>
      ipcRenderer.invoke('chat:resolveRejectedDrafts', panelId, ids, merged),
    onRejectedDraftsChanged: (callback: (event: { panelId: string }) => void) => on('chat:rejectedDraftsChanged', callback),
    // Desktop only. The normal send channel cannot substitute for this one.
    sendTextOnly(panelId: string, text: string, scope: ChatTextOnlyScope) {
      return ipcRenderer.invoke('chat:sendTextOnly', panelId, text, scope);
    },
    send: (panelId: string, text: string, images?: string[], mentionOffset?: number, checkpoint?: ChatSubmitDraft) =>
      ipcRenderer.invoke('chat:send', panelId, text, images, mentionOffset, checkpoint),
    /**
     * 改一句说过的话 —— **只改文字**，它后面的对话原样留着。
     *
     * 关键在于改的是**主进程那份原文**（content 与 sent），不是界面上的副本：
     * 只改副本的话，下一轮回放历史时模型读到的还是旧话，界面上改了等于白改。
     */
    edit: (panelId: string, msgId: string, text: string) =>
      ipcRenderer.invoke('chat:edit', panelId, msgId, text),
    /**
     * 从某一句重跑：历史**截到它之前**，再用这条（可带新文字）跑一轮。
     *
     * 跟 send 的分水岭就是那个「截」。不截的话新话只是又追加一条，
     * 旧问题配着旧答案还在上下文里 —— 那是重发，不是编辑。
     */
    resend: (panelId: string, msgId: string, text?: string) =>
      ipcRenderer.invoke('chat:resend', panelId, msgId, text),
    /**
     * 对话被**整体换掉**了（从某一句重跑会把后面的全截掉）。
     *
     * 为什么要单独一条：渲染层手上那份是 hydrate 过的完整正文，而主进程跟着发的
     * 广播只有摘要 —— mergeIncoming 会拿旧的盖回去，截断在界面上就看不见了。
     */
    onReset: (cb: (p: { panelId: string }) => void) => on('chat:reset', cb),
    /** 排队：先摆着，这一整轮跑完自动接着发 */
    enqueue: (panelId: string, text: string, images?: string[], mentionOffset?: number, checkpoint?: ChatSubmitDraft) =>
      ipcRenderer.invoke('chat:enqueue', panelId, text, images, mentionOffset, checkpoint),
    /**
     * 插话：送进此刻正在跑的那一轮，它手头这一步做完就读到。
     *
     * `want` = 界面**点下去那一刻**正在给哪一轮插话（runId），`clientId` = 这一次提交的号。
     * 两个都别省：前者防"换轮串话"（A 刚结束、B 刚起来），后者防同一句话进两遍。
     */
    steer: (panelId: string, text: string, images?: string[], want?: string, clientId?: string, mentionOffset?: number, checkpoint?: ChatSubmitDraft) =>
      ipcRenderer.invoke('chat:steer', panelId, text, images, want, clientId, mentionOffset, checkpoint),
    /** 插队：把排队里某一条提到插话盒子里（`want` 同上，是点击那一刻的那一轮） */
    queueSteer: (panelId: string, id: string, want?: string) =>
      ipcRenderer.invoke('chat:queueSteer', panelId, id, want),
    queueRemove: (panelId: string, id: string) => ipcRenderer.invoke('chat:queueRemove', panelId, id),
    queueEdit: (panelId: string, id: string, text: string) =>
      ipcRenderer.invoke('chat:queueEdit', panelId, id, text),
    /** 这个面板还排着什么、插着什么（切标签回来靠它接上） */
    outbox: (panelId: string) => ipcRenderer.invoke('chat:outbox', panelId),
    /** 插话盒子变了（排队那条要跟着变） */
    onSteer: (cb: (p: { panelId: string; items: SteerItemView[] }) => void) => on('chat:steer', cb),
    stop: (panelId: string) => ipcRenderer.invoke('chat:stop', panelId),
    /** 现在有哪些面板还在跑 —— 切标签会把面板组件卸载重挂，状态得从这儿接回来 */
    running: () => ipcRenderer.invoke('chat:running'),
    /** 某个面板开跑 / 跑完 —— 一变就广播（带 runId，界面据此对齐"等的是哪一轮"） */
    onRunning: (cb: (p: { panelId: string; running: boolean; runId?: string }) => void) => on('chat:running', cb),
    rate: (panelId: string, messageId: string, rating: 'up' | 'down') =>
      ipcRenderer.invoke('chat:rate', panelId, messageId, rating),
    /** 一次读取侧栏需要的全部待确认请求，含结构化问题。 */
    asks: (includeDetails: true) =>
      ipcRenderer.invoke('chat:asks', includeDetails) as Promise<{ panelId: string; ask: AskWireView }[]>,
    /** 这个面板有没有待用户点头的请求（换窗口、刷新之后界面靠它找回来） */
    askState: (panelId: string) =>
      ipcRenderer.invoke('chat:askState', panelId) as Promise<{
        ask: AskWireView | null;
        restartArmed?: boolean;
      }>,
    /**
     * 用户按下「确认」/ 提交答案 —— 插件请求的那次工具调用只能从这儿发起。
     * 结构化问答把答案一并带过去；老路（请用户点头）不传。
     */
    askConfirm: (panelId: string, answer?: unknown) =>
      ipcRenderer.invoke('chat:askConfirm', panelId, answer),
    /** 用户选了「等所有会话结束」：挂起来，等整个软件都闲下来再自动做 */
    askDefer: (panelId: string) => ipcRenderer.invoke('chat:askDefer', panelId),
    askCancel: (panelId: string) => ipcRenderer.invoke('chat:askCancel', panelId),
    /** 请求出现/消失 —— 界面据此弹那条待确认的提示 */
    onAsk: (
      cb: (p: {
        panelId: string;
        ask: AskWireView | null;
        /** 全局是不是有"等全部会话结束才重启"挂着 —— 挂上了，输入框要换手势 */
        restartArmed?: boolean;
      }) => void,
    ) => on('chat:ask', cb),
    /** 进行中的容器（生图这类慢活的进度）+ 这一轮已经送进对话的图；切标签回来靠它接上 */
    liveState: (panelId: string) => ipcRenderer.invoke('chat:liveState', panelId),
    /** 进行中那一块变了就推一份整快照过来（不是增量 —— 就这么点数据） */
    onLive: (cb: (p: { panelId: string; tasks: any[]; images: string[]; retry?: any }) => void) => on('chat:live', cb),
    /** 重连把上一次那半截草稿作废：给的是字数，界面自己把尾巴切掉 */
    onRetract: (cb: (p: ChatRetractEvent) => void) => on('chat:retract', cb),
    onMessage: (cb: (p: { panelId: string; message: any }) => void) => on('chat:message', cb),
    onDelta: (cb: (p: ChatDeltaEvent) => void) => on('chat:delta', cb),
    onProgress: (cb: (p: ChatProgressEvent) => void) => on('chat:progress', cb),
    /** 思维链：模型吐正文之前先吐的那一段 */
    onReasoning: (cb: (p: { panelId: string; id: string; delta: string }) => void) => on('chat:reasoning', cb),
  },
};

contextBridge.exposeInMainWorld('ensoul', api);
