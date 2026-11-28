import type { WidgetEditRequest } from '../../shared/widget-editor';
import type { CursorProbeResult, DockDragSize, DropProbe, ProbeHit } from '../../shared/dock-protocol';
import type { NotePatchResult } from '../../shared/desktop-note';
import type { PanelZoomAction } from '../../shared/panel-zoom';
import type { ChatDraftContent, ChatSubmitDraft, ChatTextOnlyScope, DraftMediaFields, DraftReadState } from '../../shared/chat-draft';
import type { EnvPatch, EnvSaveReceipt } from '../../shared/env-config';

import type {
  ChatMessage,
  ChatDeltaEvent,
  ChatProgressEvent,
  ChatRetractEvent,
  ChatRunningState,
  ClosedRef,
  ComponentRef,
  DockNode,
  DockTarget,
  DropMode,
  FileListOptions,
  FloatingWindow,
  Panel,
  PanelComponent,
  PanelCloseResult,
  PanelFloat,
  PanelMode,
  ModelSelectionPatch,
  PanelSpec,
  PanelWidget,
  PluginInfo,
  PluginPanelInfo,
  PluginSettingsRef,
  PurgeReport,
  PluginSettingsView,
  Rect,
  RecentPanelClose,
  RecentPanelReopenResult,
  LiveTask,
  ChatVideo,
  SkillInfo,
  OutboxItem,
  RetryView,
  TabGroup,
  LayoutPreset,
  SketchNode,
  SketchSlot,
  TokenPrice,
  Workspace,
  TaskRecord,
} from '../../shared/types';

/**
 * 起终端（或重开）回来的那一份：屏幕该怎么补、pty 是哪个壳、在哪个目录。
 * `text` 是**原始回放字节流**（含转义序列）—— xterm 直接 write 进去就复原屏幕。
 */
export interface TermStartView {
  ok: boolean;
  shell?: string;
  cwd?: string;
  text?: string;
  cols?: number;
  rows?: number;
  /**
   * 这一份会话的**实例号**（主进程给的）。重开 = 收掉再起一个、同一个面板 id，
   * 而旧进程的退出通知可能晚到 —— 界面靠这个号认出"这不是我现在这一份"。
   */
  instanceAt?: number;
  /**
   * **快照截止序号**。
   *
   * `text` 这一段快照覆盖到第几号输出。输出增量广播（`term.data`）里也带同一个 `seq` 系列，
   * 界面据此划线：`seq > seqAt` 的增量要补写，`<=` 的已经在这段快照里了。
   */
  seqAt?: number;
  /** 回执取样时这份会话是否仍在运行。 */
  alive?: boolean;
  exitCode?: number | null;
  error?: string;
}

/**
 * 渲染进程能看到的全部能力。
 * 主窗口与浮窗共用同一份 API —— 它们承载的都是停靠树。
 */
export interface EvolveApi {
  tasks: {
    list(panelId: string): Promise<TaskRecord[]>;
    get(id: string, panelId: string): Promise<TaskRecord | undefined>;
    cancel(id: string, panelId: string): Promise<{ ok: boolean; error?: string }>;
    accept(id: string, panelId: string): Promise<{ ok: boolean; error?: string }>;
    onChanged(cb: () => void): () => void;
  };
  mode: 'main' | 'floating' | 'widget' | 'shot';
  /** 挂件窗口：它是**哪一块面板**的那扇窗（见 Panel.widget） */
  widgetPanel?: string;
  /** 截图窗（mode=shot）：要渲染的是哪一块面板（见 main/shot.ts） */
  shotPanel?: string;
  /** 「我画好了 / 我画不出来」—— 只有截图窗用得上，主进程在等这一句 */
  shot?: {
    ready(): void;
    fail(why: string): void;
  };
  windowId?: string;
  /** 拖进来的文件 → 磁盘绝对路径（sandbox 下只有 preload 拿得到，见 preload/index.ts） */
  files?: {
    pathFor(file: File): string;
  };

  zoom?: {
    getFactor(): number;
    setFactor(factor: number): void;
  };

  browser: {
    /** 关联由当前窗口托管的网页和它所属的面板或侧栏页签。 */
    bindGuest(guestId: number, panelId: string, tabId?: string): Promise<boolean>;
  };

  workspace: {
    get(): Promise<Workspace>;
    onState(cb: (state: Workspace) => void): () => void;
    /** 弹系统目录选择器换一个工作区；取消返回 null */
    pick(): Promise<string | null>;
    /** 切回最近开过的某个工作区 */
    open(dir: string): Promise<string>;
    /**
     * **这份软件自己住在哪个目录**（不是一份 checkout 就是空串）+ 现在的工作区是哪条。
     * 两相一比就能说清"工作区是不是指着别处"—— 那是"组件页空着"最常见的原因。
     */
    self(): Promise<{ dir: string; workspace: string }>;
  };

  /**
   * 布局**骨架**：抓当前工作区的形状、照一份形状重排。
   *
   * 只提供这两个原语，**不认识"切片"这个概念** —— 存几份、叫什么名、放哪个文件，
   * 是界面（或插件）自己的事。骨架里只记 kind / look / spec 这些"样子"，
   * 于是任何插件新加的面板类型都自动被记得住、还原得回来。
   */
  layout: {
    sketch(): Promise<SketchNode>;
    apply(sketch: SketchNode, extra?: { floating?: FloatingWindow[]; widgets?: { panelId: string; box: PanelWidget }[] }): Promise<boolean>;
  };

  /**
   * 右栏终端使用 node-pty，在 Windows 上由 ConPTY 提供伪终端。
   * 有真 tty、真尺寸、真回显，所以 `vim` / `top` / 彩色编译输出都正常。
   *
   * 进程住在主进程、按**面板 id** 记账 —— 切走再切回来还是同一个 shell；
   * 输出增量走广播 `term:data`（原始字节流，含转义序列，由 xterm 负责画）。
   */
  term: {
    start(panelId: string, cwd?: string, cols?: number, rows?: number): Promise<TermStartView>;
    /** 原样写（xterm 的 Enter 已经是 \r，这里不补回车） */
    write(panelId: string, data: string): Promise<{ ok: boolean; error?: string }>;
    /** 量出几列几行告诉 pty —— 全屏程序靠它排版 */
    resize(panelId: string, cols: number, rows: number): Promise<boolean>;
    read(panelId: string): Promise<{ ok: boolean; text: string; shell?: string; cwd?: string; alive?: boolean }>;
    restart(panelId: string, cwd?: string, cols?: number, rows?: number): Promise<TermStartView>;
    /** 收掉这一页的 pty（页签关掉时调；切页签不调 —— 那只是"不看它了"） */
    close(panelId: string): Promise<boolean>;
    /** 输出增量（原始字节流；xterm 那边 terminal.write 进去就行） */
    onData(cb: (p: { panelId: string; data: string; seq?: number; instanceAt?: number }) => void): () => void;
    /**
     * **进程退出了**（结构化事件）。
     *
     * 跟 `onData` 那条分开发的：滚屏里那行「[进程已结束 · 退出码 N]」滚上去就看不见了，
     * 顶栏也还是原 shell 和路径、输入照旧往主进程发（被静默拒掉）—— 用户看着就是卡住。
     * 这条给界面一个明确信号：关输入、顶栏写「已结束 · 退出码 N」，滚屏照旧能翻。
     * `instanceAt` 对不上 = 重开之前那份旧进程迟到的话，丢掉。
     */
    onExit(cb: (p: { panelId: string; exitCode: number; instanceAt?: number }) => void): () => void;
  };

  panel: {
    create(partial: Partial<Panel> & { kind?: Panel['kind'] }, target?: DockTarget): Promise<Panel>;
    /**
     * 关一块面板（收进"最近关闭"，不是真删）。
     *
     * 回的是**三态回执**（见 shared/types 的 PanelCloseResult）：`closed` 为 true
     * 才代表面板真的没了；`ok:false` 时带 `reason`，说清是哪一种失败 ——
     * 界面别把它吞掉，走 `ui/panel-close-notice.tsx` 的 `closePanelWithNotice`。
     */
    close(id: string, draft?: string): Promise<PanelCloseResult>;
    patch(id: string, patch: Partial<Panel>): Promise<Panel | null>;
    zoom(id: string, action: PanelZoomAction, parentId?: string): Promise<boolean>;
    /**
     * **定点**改一张便签的文本（桌面组件失焦保存）。
     *
     * 只报「哪块面板、哪个节点、什么文本、开始编辑时读到的是什么」，主进程拿**此刻**
     * 的配置现合并 —— 渲染层手里那份是上一次广播的快照，不能拿它整份回写。
     * 回 `NotePatchResult`：`ok:false` 时一个字都没写（草稿自己留着），
     * `ok:true` + `changed:false` = 内容没变、连盘都没碰。
     */
    patchNote(id: string, path: number[], value: string, baseline?: string | null): Promise<NotePatchResult>;

    /**
     * 一块面板的**完整正文**（对话 / 压缩存档 / 修订）。
     *
     * 广播里只有骨架 + 摘要（正文十几 MB，每广播一次就拖一遍 —— 那正是卡顿的根），
     * 所以真正要画对话的那块（ChatDock）挂载时调这一条补上。
     */
    body(id: string): Promise<Panel | null>;
    activate(id: string): Promise<boolean>;
    focus?(id: string): Promise<boolean>;
    rollback(id: string): Promise<boolean>;
    redo(id: string): Promise<boolean>;
    /** 改过哪些版本（新的在前），每条带原始下标 */
    history(id: string): Promise<{ index: number; at: number; title: string; note: string }[]>;
    /** 恢复到指定那一版 —— 不用一版一版往回退 */
    restore(id: string, index: number): Promise<boolean>;
    /** 分离：交给一个新的浮窗 */
    /**
     * 分离：交给一个新的浮窗。fromWindowId = 它原来待的那个窗口 ——
     * 主进程靠它认出"光标底下还是自己家"，那种情况该立户，不是被并回去；
     * size = 它原来占的那块区域，新窗口照它开，一出来就跟原来一样大。
     */
    detach(id: string, fromWindowId?: string, size?: DockDragSize): Promise<boolean>;
    /** 确定性开辟为独立悬浮窗（不受鼠标光标位置与拖拽判定影响） */
    openFloat(id: string, size?: { width: number; height: number }): Promise<boolean>;
    /** 拖动途中就把它撕下来：当场立一块浮窗挂在光标下跟着走 */
    tear(id: string, size?: DockDragSize, draft?: string): Promise<boolean>;
    /** 把工作区里的文件打开到文本面板（panelId = 从哪块面板点的，决定能不能越界） */
    openFile(rel: string, panelId?: string): Promise<boolean>;
    /** 脱离布局，浮成一张便签（anchor = 它落进去的那块区域；位置给**比例** {@link floatRatio}） */
    float(
      panelId: string,
      host: string,
      anchor: string,
      box: { rx: number; ry: number; width: number; height: number },
    ): Promise<boolean>;
    /** 便签归位：给了目标就并到那儿，给 null 就放回主窗口 */
    dockFloat(panelId: string, target: DockTarget | null, index?: number): Promise<boolean>;
    /** 挪动/改大小；拖动过程在本地走，松手才调这里 */
    moveFloat(panelId: string, patch: Partial<PanelFloat>): Promise<boolean>;
    /** 把收进"最近关闭"的面板放回来 */
    reopen(id: string): Promise<boolean>;
    reopen(id: string, expected: RecentPanelClose): Promise<RecentPanelReopenResult>;
    /**
     * 从"最近关闭"里彻底忘掉一条 —— **归档 + 它散在别处的全部配套数据**
     * （历史抽屉、便签、插件分槽、面板私有产物）。
     *
     * 返回剩余清单 + 这一回真正清掉了哪几份（report 给界面报实话用）。
     */
    forget(id: string): Promise<{ list: ClosedRef[]; report: PurgeReport }>;
  };

  /** 最近关闭的面板（关掉 ≠ 删掉；本体在 closed/<id>.json 里） */
  closed: {
    list(): Promise<ClosedRef[]>;
  };

  /**
   * 组件库（`components/<id>.json`，广播里只有索引）。
   *
   * 两层：**声明**（`component`）= 进库、被永久保存，关不关都在；
   * **钉住**（`pinned`）= 同时挂在顶上那条收纳区。存为组件不等于收进收纳区。
   * 条目是**持久入口**：打开不消费它，删除只从 设置 → 组件 手动来。
   * 克隆 = 照它再开一块新的（同一个案例的另一个实例），原件不动。
   */
  components: {
    /** 此刻的入口列表（索引，够画入口） */
    list(): Promise<ComponentRef[]>;
    /** 两处来源的目录与条数（空着时用它在界面上说清"为什么空"） */
    where(): Promise<{ bodyDir: string; bodyCount: number; craftDir: string; craftCount: number }>;
    /** 把面板**收进去**：它从布局里消失，对话、草稿、状态一起存走 */
    save(panelId: string, name: string, targetIndex?: number, draft?: string): Promise<ComponentRef | null>;
    /**
     * 把**整个标签组**收进收纳区：组里每个面板各收一件。
     *
     * 一组标签没有"本体"（收进去的是一件件具体的东西），所以是按面板逐个收，
     * 返回真收成了几件 —— 0 就是一件都没收成（比如那些面板这一轮还在跑）。
     */
    saveGroup(tabId: string, windowId?: string, targetIndex?: number, drafts?: Record<string, string>): Promise<number>;
    /** 手动对收纳区组件重新排序：支持拖拽排序并持久化 */
    reorder(order: string[]): Promise<boolean>;
    /** 写下**组件声明**：面板不消失，从这一刻起它被永久保存，条目常驻组件区 */
    declare(panelId: string, name: string): Promise<ComponentRef | null>;
    /** 给一条组件**改名**：声明名和面板标题一起改（做法文件跟着走） */
    rename(id: string, name: string): Promise<boolean>;
    /** 从组件库里删掉一条 —— 真删，连它那份对话记录一起没（只该由设置页调用） */
    remove(id: string): Promise<ComponentRef[]>;
    /** 收进顶上那条收纳区（钉住）：内容不动，条上多一格 */
    pin(id: string): Promise<boolean>;
    /** 从顶栏**释放**：撤下来而已 —— 本体和库里那一条都留着 */
    unpin(id: string): Promise<boolean>;
    /** 克隆一块新的（新 id、新对话线程），返回值是新面板的 id */
    clone(id: string, target?: DockTarget, index?: number): Promise<string | null>;
    /** 打开那个面板（同一个面板，不是复制）；条目不消费，已经开着就切过去/挪到落点 */
    create(id: string, target?: DockTarget, index?: number): Promise<string | null>;
    /** 收纳区上最多摆几个（纯显示偏好，存进工作区，重启还在） */
    setBarMax(n: number): Promise<number>;
    /**
     * 导出成**一个文件** —— 装的是**做法**（类型、外观、提示词、按钮），**对话不带**。
     * 文件选择器由主进程弹；用户取消就是 canceled: true。
     */
    exportPack(id: string): Promise<{ ok: boolean; path?: string; bytes?: number; canceled?: boolean; error?: string }>;
    /** 导入一个组件文件 —— 变成这一页里的一条（新面板 id，跟原件各是各的） */
    importPack(): Promise<{ ok: boolean; name?: string; id?: string; canceled?: boolean; error?: string }>;
  };

  fs: {
    root(): Promise<string>;
    /**
     * 文件读写。`panelId` 是**此刻在替哪块面板干活** —— 主进程的完全权限 /
     * 创造模式边界按会话算，不带它不仅越界的文件读不了，连"这块面板开着完全权限"
     * 这条事实也传不过去。不传 = 老行为（夹在工作区里）。
     */
    list(rel: string, panelId?: string, options?: FileListOptions): Promise<{ name: string; dir: boolean; path: string; size: number }[]>;
    /** 这个文件真实在哪儿（相对路径在工作区里找不到时会去源码树找）。只回答位置，不读内容 */
    resolve(rel: string, panelId?: string, options?: { literal?: boolean }): Promise<{ path: string; exists: boolean; error?: string }>;
    read(rel: string, panelId?: string): Promise<string>;
    /** 打开文件时**内容与版本一起给** —— 编辑器拿它当条件写入的基线 */
    readVersioned(rel: string, panelId?: string, options?: import('../../shared/file-version').FileReadOptions): Promise<import('../../shared/file-version').VersionedRead>;
    readJson(rel: string, panelId?: string): Promise<import('../../shared/json-snapshot').JsonSnapshot>;
    /**
     * 保存。第四个参数 `expectedVersion` 是**打开时那一版**：
     * 带了就条件写入（磁盘变了就回 `conflict: true`，一个字都不写）；不带就是老行为。
     * 第五个 `opts.allowMissing` 给"打开时文件就不存在"的草稿用（首次保存照样能写）。
     */
    write(
      rel: string,
      text: string,
      panelId?: string,
      expectedVersion?: import('../../shared/file-version').FileVersion | null,
      opts?: import('../../shared/file-version').FileWriteOptions,
    ): Promise<import('../../shared/file-version').FileWriteOutcome>;
    /** 另存副本：写成同目录下另一个不存在的新文件，返回它的相对路径 */
    saveCopy(rel: string, text: string, panelId?: string): Promise<{ ok: boolean; path?: string; error?: string }>;
    onCopyCreated?(cb: (event: { root: string; dir: string }) => void): () => void;
  };

  /** 设置：提供方（模型配置）+ 工作区 */
  settings: {
    get(): Promise<{
      workspace: string;
      configPath: string;
      model: ModelPick;
      /** 宿主版本（装包时校验 manifest.host 用） */
      version: string;
      providers: CatalogProvider[];
      /** 新会话的默认权限：true = 之后新建的面板一落地就是完全权限 */
      defaultFullAccess: boolean;
    }>;
    setWorkspace(dir: string): Promise<string>;
    /** 完全权限：**按会话** —— 给面板 id 就只改那一个会话能不能读写工作区之外的路径 */
    setFullAccess(panelId: string, on: boolean): Promise<boolean>;
    /** 工作模式：**按会话** —— 给面板 id 就只改那一个会话的模式（auto | create | chat | exec） */
    setPanelMode(panelId: string, mode: PanelMode): Promise<PanelMode>;
    /** 新会话的默认权限：只影响之后新建的面板，已经开着的一个都不动 */
    setDefaultFullAccess(on: boolean): Promise<boolean>;
    /**
     * 不留痕：**按会话** —— 给面板 id 就只改那一个会话写不写盘。
     *
     * 开着的时候：正文不进 panels/、关掉不进 closed/、不进历史抽屉与便签、
     * 语义索引也扫不到；强杀/断电下次开机也会丢弃。
     * **不是“不联网”** —— 请求照旧发给 provider。
     */
    setPrivacy(panelId: string, on: boolean): Promise<boolean>;
    revealConfig(): Promise<boolean>;
  };

  dock: {
    drop(panelId: string, target: DockTarget, index?: number): Promise<boolean>;
    /** 拖动整个标签组 */
    dropTab(tabId: string, target: DockTarget, fromWindowId?: string): Promise<boolean>;
    detachTabs(tabId: string, fromWindowId?: string, size?: DockDragSize): Promise<boolean>;
    /** 拖动途中把整组标签撕下来 */
    tearTabs(tabId: string, size?: DockDragSize, drafts?: Record<string, string>): Promise<boolean>;
    setRatio(splitId: string, ratio: number, windowId?: string): Promise<boolean>;
    closeTabs(tabId: string, windowId?: string): Promise<boolean>;
  };

  window: {
    attach(windowId: string): Promise<boolean>;
    control(action: 'minimize' | 'maximize' | 'close'): Promise<boolean>;
    /** 挂件窗口：面板没了就把这扇窗收掉（不然屏幕上留个看不见的透明方块） */
    closeWidget(panelId: string): Promise<boolean>;
    restoreWidget(panelId: string): Promise<boolean>;
    widgetMenu(panelId: string): Promise<boolean>;
    editWidget(panelId: string): Promise<boolean>;
    /** 挂件窗口：挪整扇窗（面板里的按钮用它安排位置） */
    moveWidget(panelId: string, patch: { x?: number; y?: number; width?: number; height?: number }): Promise<boolean>;
    beginDrag(): void;
    moveDrag(): void;
    endDrag(cancelled?: boolean, drafts?: Record<string, string>): void;
    beginResize(): void;
    resizeMove(): void;
    /** 松手：销毁主进程里的缩放会话，残留锚点会让窗口按旧锚点暴涨 */
    resizeEnd(): void;
    /** 拖动浮窗时的落点提示：target 是"落到哪个窗口"，zone 是那个窗口里的哪一区 */
    /**
     * 主进程来问「这个点下面是哪一块」—— 由本窗口用 DOM 回答（见 dock/drag.ts 的 probeAt）。
     * 答案就是「松手会落到哪」，所以提示框和落地动作必然是同一个判定。
     * `draw: false` 是松手那一刻问的：只要答案，不用再画框。
     */
    onProbe(cb: (q: DropProbe) => void): () => void;
    /** 把答案回给主进程 */
    probeReply(id: number, hit: ProbeHit | null): void;
    /** 提示收掉：这一拖结束了 */
    onProbeEnd(cb: () => void): () => void;
    /**
     * 「光标底下是谁、它说落在哪」—— 拖到**别的窗口**上时靠它。
     * `own` 说明光标还在我自己窗口里，那就走窗口内那一套。
     */
    probeCursor(draw?: boolean): Promise<CursorProbeResult>;
    /**
     * 我刚被撕下来、正挂在光标下？是的话这块窗口负责回报"拖到哪了 / 松手了" ——
     * 源窗口那边的鼠标捕获在面板离开布局时可能就断了，接力棒得有人接。
     */
    isLive(): Promise<boolean>;
    tearMove(): void;
    /** 拖动中的心跳（手停住不动也照发）—— 主进程靠它区分"还按着"和"松手信号丢了" */
    tearTick(): void;
    tearEnd(cancelled?: boolean): void;
    /** 主进程宣布"这一拖结束了" */
    onDragEnd(cb: () => void): () => void;
    /** 撕下来那块窗口已经上屏 —— 源窗口这时才把跟手的吊牌收掉（补掉交接的空档） */
    liveReady(): void;
    onLiveReady(cb: () => void): () => void;
    /**
     * 撕下来的这块窗口**自己**量出"我那个标签的中心在窗口里哪儿"，回给主进程当跟手锚点。
     *
     * 为什么必须由它自己量：源窗口只知道**自己**那条标签栏的几何（左内边距、把手宽度、
     * 标签排在第几个）。拿那套去摆新窗口，指针就落在别处 —— 而且每块面板偏得都不一样。
     * 新窗口量自己才是唯一准的，而且**要在上屏之前报**，否则第一帧就偏了。
     */
    readyAnchor(dx: number, dy: number): void;
  };

  /**
   * 界面缩放：全局一个乘区。范围与钳制在主进程（0.75 ~ 1.6），
   * 这里回来的永远是钳过的真值 —— 界面按它显示就好。
   */
  ui: {
    /**
     * 界面与助手的语言。真源在主进程（见 main/lang.ts）—— 它同时决定界面文案、
     * 助手回话的语言、以及插件声明里的显示名，那三处分别在渲染层、主进程和插件里，
     * 得有一个地方同时够得到。
     */
    getLang(): Promise<string>;
    setLang(lang: string): Promise<string>;
    /** 别的窗口改了 —— 跟上 */
    onLang(cb: (lang: string) => void): () => void;
    getZoom(): Promise<number>;
    setZoom(factor: number): Promise<number>;
    onZoom(cb: (factor: number) => void): () => void;
    /** 把窗口里的一块矩形截成图，返回磁盘路径（rect 用窗口内 CSS 像素） */
    captureRect(rect: { x: number; y: number; width: number; height: number }): Promise<{
      ok: boolean;
      file?: string;
      error?: string;
    }>;
    /** 主进程拦下 Ctrl/⌘+W → 界面关掉当前面板（见 ui/active-panel.ts） */
    onClosePanel(cb: () => void): () => void;
    /**
     * 外链交给系统浏览器失败（没默认浏览器 / 关联程序失效）→ 界面给一条可操作提示。
     * url 由主进程带下来；**复制链接由用户点了才写剪贴板**，主进程不碰剪贴板。
     */
    onExternalFailed(cb: (p: { url: string }) => void): () => void;
    onEditWidget(cb: (request: WidgetEditRequest) => void): () => void;
  };

  model: {
    /**
     * 模型来自本应用自己的提供方配置；这里只能看和选。
     * `key` 给**面板 id** 就是这个会话自己的模型；给 'main' / 浮窗 id
     * 就是那个窗口的兜底 —— 窗口里没单独选过的会话跟着它走。
     */
    get(key: string): Promise<ModelPick>;
    catalog(): Promise<CatalogProvider[]>;
    set(key: string, patch: ModelSelectionPatch): Promise<ModelPick>;
  };

  /** 提供方的增删改：密钥从这儿进，永远读不回来 */
  providers: {
    catalog(): Promise<CatalogProvider[]>;
    presets(): Promise<ProviderDraft[]>;
    save(provider: ProviderDraft): Promise<CatalogProvider[]>;
    remove(key: string): Promise<CatalogProvider[]>;
    /** 去服务端拉一份模型清单（OpenAI 兼容的 /models）—— 拉不到就回一句话 */
    models(draft: { key: string; baseUrl?: string; apiKey?: string }): Promise<{ models: CatalogModel[]; error?: string }>;
  };

  /** 技能与插件：技能来自多个根，插件来自两个根 */
  ext: {
    list(): Promise<ExtSnapshot>;
    /** 新窗口只读取插件面板声明。显式重载可要求重新发现。 */
    panels?(force?: boolean): Promise<PluginPanelInfo[]>;
    toggle(kind: 'skill' | 'plugin', name: string, on: boolean): Promise<{ skills: SkillInfo[]; plugins: PluginInfo[] }>;
    readSkill(name: string): Promise<string>;

    /**
     * 装 .ensoulpack 包的两趟。字节递上去，解析与落盘都在主进程 ——
     * 渲染层没有 require / zlib，从前那条 await import 一跑就 require is not defined。
     * inspect 只算清单（先给用户过目），install 才写盘。
     */
    inspectPack(bytes: ArrayBuffer, scope?: import('../../shared/storage').ExtensionInstallScope): Promise<PackInspectResult>;
    installPack(bytes: ArrayBuffer, scope?: import('../../shared/storage').ExtensionInstallScope): Promise<PackInstallResult>;
    /** 改一个插件的可调参数（null = 恢复默认）—— 回来的是新的插件清单 */
    setParam(
      plugin: string,
      key: string,
      value: string | number | boolean | null,
    ): Promise<{ plugins: PluginInfo[]; error?: string }>;
    /**
     * 设置里的**插件分区** —— 有些东西（AI 员工的编制）既不是面板也不是工具，
     * 而是**一份要在设置里看得见的名单**。三件事：有哪些页、某一页此刻的内容、
     * 点一下某个动作（回来的是新内容 + 一句回执，一趟给全）。
     */
    sections(): Promise<PluginSettingsRef[]>;
    section(plugin: string, id: string): Promise<PluginSettingsView | null>;
    /** 供轮询，只读当前工作区已生效的插件分区。 */
    mountedSection(plugin: string, id: string, query?: string): Promise<PluginSettingsView | null>;
    sectionAction(
      plugin: string,
      id: string,
      actionId: string,
      rowId: string,
    ): Promise<{ ok: boolean; reply?: string; error?: string; view: PluginSettingsView | null }>;
    reveal(which: 'skills' | 'plugins' | 'workspace-skills' | 'workspace-plugins'): Promise<string>;
  };

  /** 本机 Python 环境。 */
  env: {
    get(): Promise<{
      mirror?: string;
      customPypi?: string;
      customNpm?: string;
      activePythonId?: string;
      pythons?: Array<{ id: string; name: string; path: string; version?: string; available?: boolean }>;
    }>;
    save(config: {
      mirror?: string;
      customPypi?: string;
      customNpm?: string;
      activePythonId?: string;
      pythons?: Array<{ id: string; name: string; path: string; version?: string; available?: boolean }>;
    }): Promise<EnvSaveReceipt>;
    /**
     * 显式**部分更新**：只递真正改动的那几个键（主进程一次读—改—写合并）。
     * pythons 那一列再细一层 —— `pythonUpsert` 增/改一条、`pythonRemove` 删一条。
     */
    patch(patch: EnvPatch): Promise<EnvSaveReceipt>;
    detect(): Promise<{
      nodeVersion: string;
      mirror: string;
      customPypi: string;
      customNpm: string;
      activePythonId: string;
      activePythonPath: string;
      activePythonVersion: string;
      pythons: Array<{ id: string; name: string; path: string; version?: string; available?: boolean }>;
      systemCandidates: string[];
      python: {
        configured: string;
        activePath: string;
        version: string;
        available: boolean;
      };
    }>;
    testPython(path: string): Promise<{ ok: boolean; version?: string; error?: string }>;
    pickFile(): Promise<string | null>;
    /** 删之前先勘察：多大、几个文件、能不能真删、谁正抱着它。只读，不动任何东西。 */
    inspectPython(record: { id?: string; path?: string; name?: string }): Promise<{
      ok: boolean;
      error?: string;
      id: string;
      name: string;
      path: string;
      dir: string;
      dirExists: boolean;
      fileCount: number;
      bytes: number;
      partial: boolean;
      /** true = 落在我管的 .ensoul/env 里，删会连盘一起清；false = 只摘名单 */
      canDelete: boolean;
      inUse: Array<{ pid: number; path: string; memMB: number }>;
      references: string[];
    }>;
    /** 真删：先收掉抱着它的进程，再递归清目录，最后摘登记 —— **盘和名单是两个独立结果** */
    removePython(record: { id?: string; path?: string }): Promise<{
      ok: boolean;
      error?: string;
      killed: number[];
      disk: { mode: 'deleted' | 'refused' | 'external' | 'missing'; bytes: number; files: number; leftovers?: string[] };
      /** 名单那一半：false = 配置没写进去（解释器仍登记，重开设置还在） */
      wrote: boolean;
      /** wrote:false 时的**独立原因**（写盘失败的原话），wrote:true 时为空串 */
      writeError?: string;
      remaining: number;
      activePythonId: string;
    }>;
    /**
     * **只摘登记**：只改名单，激活项自行回落。
     *
     * 绝不碰磁盘文件、绝不杀进程、绝不 purgeDir —— 是 removePython 部分成功（wrote:false）时
     * 「只重试注销」那个入口用的通道。回执形状与 env.patch 相同（成功必带 config 真值）。
     */
    unregisterPython(record: { id?: string }): Promise<EnvSaveReceipt>;
    /** 盘上躺着、名单里已经没有的解释器目录（只列不删） */
    listOrphans(): Promise<Array<{ name: string; dir: string; bytes: number; files: number }>>;
    removeOrphan(dir: string): Promise<{ ok: boolean; error?: string; bytes: number; files: number; leftovers: string[]; killed?: number[] }>;
  };

  /** 看图：把一张图交给系统（打开不了时回一段错误文本） */
  shell: {
    open(path: string): Promise<string>;
    reveal(path: string): Promise<string>;
    /** 系统「打开方式」对话框（挑一个程序）—— 回的是错误说明，空串 = 成了 */
    openWith(path: string): Promise<string>;
    /** 把一张图写进系统剪贴板 —— 回的是错误说明，空串 = 成了 */
    copyImage(path: string): Promise<string>;
    /** 另存为：弹系统保存框，拷一份过去（原文件不动） */
    saveCopy(path: string): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
  };

  chat: {
    /** 当前面板的暂存媒体；value 为 null 时该字段还没有快照。 */
    claimDraftMedia?<Field extends keyof DraftMediaFields>(panelId: string, field: Field):
      Promise<{ token: number; value: DraftMediaFields[Field] | null } | null>;
    setDraftMedia?<Field extends keyof DraftMediaFields>(
      panelId: string, field: Field, token: number, value: DraftMediaFields[Field], readIds?: string[],
    ): Promise<boolean>;
    startDraftRead?(panelId: string, id: string, count: number): Promise<boolean>;
    finishDraftRead?(panelId: string, id: string, shots: string[], error: string): Promise<boolean>;
    getDraftReads?(panelId: string): Promise<DraftReadState | null>;
    onDraftReadsChanged?(callback: (event: { panelId: string }) => void): () => void;
    getRejectedDrafts?(panelId: string): Promise<ChatSubmitDraft[]>;
    resolveRejectedDrafts?(panelId: string, ids: string[], merged: ChatDraftContent | null): Promise<boolean>;
    onRejectedDraftsChanged?(callback: (event: { panelId: string }) => void): () => void;
    sendTextOnly?(panelId: string, text: string, scope: ChatTextOnlyScope): Promise<ChatSubmitReceipt>;
    send(
      panelId: string,
      text: string,
      /** 剪贴板粘进来的图，data URL */
      images?: string[],
      mentionOffset?: number,
      checkpoint?: ChatSubmitDraft,
    ): Promise<ChatSubmitReceipt & { content?: string; edited?: boolean; endReason?: 'done' | 'stopped' | 'failed' }>;

    /**
     * 改一句说过的话 —— **只改文字**，它后面的对话原样留着。
     *
     * 不能只改界面上那一行：发给模型的那一份（sent）也得让位，否则下一轮回放
     * 历史时它读到的还是旧话 —— 这个坑以前就在。
     */
    edit(panelId: string, msgId: string, text: string): Promise<{ ok: boolean; error?: string }>;
    /**
     * 从某一句重跑：历史截到它之前，再用这条（可带新文字）跑一轮。
     *
     * 跟 send 的分水岭是那个「截」：不截就是追加，旧问题配旧答案 —— 那是重发。
     */
    resend(
      panelId: string,
      msgId: string,
      text?: string,
    ): Promise<{ ok: boolean; content?: string; error?: string; endReason?: 'done' | 'stopped' | 'failed' }>;
    /** 对话被整体换掉（从某一句重跑）—— 丢掉本地那份正文重拉 */
    onReset(cb: (p: { panelId: string }) => void): () => void;
    stop(panelId: string): Promise<boolean>;
    /**
     * 排队：先摆着，这一整轮跑完自动接着发出去。
     * 和 `steer` 是两条不同的路 —— 这条等整轮结束，那条插进正在跑的这一轮。
     */
    enqueue(panelId: string, text: string, images?: string[], mentionOffset?: number, checkpoint?: ChatSubmitDraft): Promise<ChatSubmitReceipt>;
    /** 插话：送进**此刻正在跑**的那一轮，它手头这一步做完就读到 */
    steer(
      panelId: string,
      text: string,
      images?: string[],
      want?: string,
      clientId?: string,
      mentionOffset?: number,
      checkpoint?: ChatSubmitDraft,
    ): Promise<ChatSubmitReceipt & { stale?: boolean; duplicate?: boolean }>;
    /** 插队：把排队里某一条提到插话盒子里（`want` = 点击那一刻的那一轮） */
    queueSteer(panelId: string, id: string, want?: string): Promise<{ ok: boolean; error?: string; stale?: boolean }>;
    queueRemove(panelId: string, id: string): Promise<{ ok: boolean; error?: string }>;
    queueEdit(panelId: string, id: string, text: string): Promise<{ ok: boolean; error?: string }>;
    /** 这个面板还排着什么、插着什么（切标签回来靠它接上） */
    outbox(
      panelId: string,
    ): Promise<{
      queue: OutboxItem[];
      steer: OutboxItem[];
      /** 此刻在跑的那一轮（空串 = 没在跑）。界面靠它约束"插给哪一轮" */
      runId?: string;
    }>;
    /** 插话盒子变了（排队那条要跟着变） */
    onSteer(cb: (p: { panelId: string; items: OutboxItem[] }) => void): () => void;
    /** 哪些面板此刻还在跑（主进程是真源）—— 面板组件卸载重挂后靠它恢复"停止"按钮和已吐出的正文 */
    running(): Promise<ChatRunningState[]>;
    /** 某个面板开跑 / 跑完（`runId` = 这一轮的身份，收尾时是空串） */
    onRunning(cb: (p: { panelId: string; running: boolean; runId?: string }) => void): () => void;
    rate(panelId: string, messageId: string, rating: 'up' | 'down'): Promise<boolean>;
    /** 插件提出的"请用户点头"的请求（重启用的是这条路，见 plugins/restart-approval） */
    askState(panelId: string): Promise<{ ask: AskView | null; restartArmed?: boolean }>;
    asks?(includeDetails: true): Promise<{ panelId: string; ask: AskView }[]>;
    /** 提交答案：结构化问答把 answers 一并带过去；老路（请用户点头）不传 */
    askConfirm(panelId: string, answer?: unknown): Promise<{ ok: boolean; error?: string }>;
    /** 选了「等所有会话结束」：挂起来，整个软件都闲下来再自动做 */
    askDefer(panelId: string): Promise<{ ok: boolean; error?: string }>;
    askCancel(panelId: string): Promise<boolean>;
    onAsk(cb: (p: { panelId: string; ask: AskView | null; restartArmed?: boolean }) => void): () => void;
    /** 进行中的容器（生图这类慢活的进度）+ 这一轮已经送进对话的图 + 此刻在不在重连 */
    liveState(panelId: string): Promise<{ tasks: LiveTask[]; images: string[]; videos?: ChatVideo[]; retry?: RetryView | null }>;
    /** 进行中那一块变了 —— 推过来的是一份整快照 */
    onLive(cb: (p: { panelId: string; tasks: LiveTask[]; images: string[]; retry?: RetryView | null }) => void): () => void;
    /**
     * 断了重连时，把上一次那半截草稿作废。
     *
     * 给的是**字数**不是新内容：界面自己把尾巴切掉。为什么不发一份全文过来 ——
     * 重连可能连着来五次，每次都重传一遍整段正文（长回答能到几十 KB），纯浪费。
     */
    onRetract(cb: (p: ChatRetractEvent) => void): () => void;
    onMessage(cb: (p: { panelId: string; message: ChatMessage }) => void): () => void;
    onDelta(cb: (p: ChatDeltaEvent) => void): () => void;
    onProgress(cb: (p: ChatProgressEvent) => void): () => void;
    /** 思维链：模型吐正文之前先吐的那一段 */
    onReasoning(cb: (p: { panelId: string; id: string; delta: string }) => void): () => void;
  };
}

/**
 * 一条待用户点头的请求：插件提的，核心画的。
 * 界面上只知道这几句话 —— 是谁提的、点了之后跑什么，它不用认识。
 */
/** 一道题的可选项 */
export interface AskViewOption {
  label: string;
  description?: string;
}

/** 一道题 —— 跟主进程下发的 AskQuestionItem 同形 */
export interface AskViewQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: AskViewOption[];
  multiSelect?: boolean;
}

export interface AskView {
  text: string;
  confirm: string;
  cancel: string;
  /** 第三个按钮：「等所有会话结束再做」。空串 = 没这个选项 */
  defer?: string;
  /**
   * 结构化的问题清单 —— 有它，界面上画的是问题表单（翻页 / 单选多选 /
   * 自定义答案 / 跳过），提交之后问答一并回到提问方。
   * 没有它就是那条老路：一句话 + 两个按钮。
   */
  questions?: AskViewQuestion[];
  /** 已经选了"等所有会话结束"，正等时机 */
  armed?: boolean;
  /**
   * 到点**自动接受**：总时长（毫秒）与到期时刻。
   *
   * 两个都给、界面自己减：`autoDeadline - Date.now()` 才是"还剩几秒"，
   * 拿 autoAcceptMs 从头数会在重挂（切标签、刷新窗口）之后重新从 120 数起 ——
   * 卡片上写着一个不对的数，用户就会按它去等。
   */
  autoAcceptMs?: number;
  autoDeadline?: number;
}

export interface CatalogModel {
  /** 单价（元 / 百万 token）：公开信息，照发给前台 —— 设置面板要靠它来编辑 */
  price?: TokenPrice;
  /**
   * 这个模型的上下文窗口（token），设置面板里可编辑。
   * 压缩阈值拿它当分母，**逐条模型生效** —— 留空按 128K 兜底。
   */
  contextWindow?: number;
  id: string;
  name: string;
}

/** 装包第一趟的回执：**只看不写**，把要落哪些文件算出来给用户过目 */
export interface PackInspectResult {
  ok: boolean;
  error?: string;
  id?: string;
  name?: string;
  /** 包里声明的版本 —— 只为在确认框里念一句，不参与任何判断 */
  version?: string;
  dir?: string;
  /** 相对安装目录的路径清单 */
  files?: string[];
}

/** 装包第二趟的回执：这一趟真写盘了 */
export interface PackInstallResult {
  ok: boolean;
  error?: string;
  id?: string;
  name?: string;
  dir?: string;
}

/** 设置面板里那一屏：技能清单、插件清单、以及两边各自的目录 */
export interface ExtSnapshot {
  skills: SkillInfo[];
  plugins: PluginInfo[];
  /** 软件自带的技能目录 */
  skillsDir: string;
  /** 一共扫了哪几个技能根（工作区的几个约定目录、插件自带的、用户级、软件自带） */
  skillsDirs: { path: string; source: string; exists: boolean }[];
  pluginsDir: string;
  /** 这个工作区自己的插件目录：`.ensoul/plugins` */
  workspacePluginsDir: string;
  userPluginsDir: string;
}

/** 一个提供方（下发给前台的脱敏版本：只有"配没配密钥"） */
export interface CatalogProvider {
  key: string;
  label: string;
  api: string;
  baseUrl: string;
  hasKey: boolean;
  builtin: boolean;
  models: CatalogModel[];
}

/** 保存提供方时提交的东西（apiKey 留空表示不改） */
export interface ProviderDraft {
  key: string;
  label: string;
  api: string;
  baseUrl: string;
  apiKey?: string;
  models: CatalogModel[];
}

/** 某一刻选中的模型 */
export interface ModelPick {
  pick: string;
  followsDefault?: boolean;
  provider: string;
  name: string;
  hasKey: boolean;
  /** 思考水平：空串 = 不发参数；off / low / medium / high */
  think?: string;
}

declare global {
  interface Window {
    ensoul: EvolveApi;
  }
}

export interface ChatSubmitReceipt {
  ok: boolean;
  error?: string;
  accepted?: boolean;
  retainedDraftId?: string;
}

export const api = window.ensoul;

export type { ChatMessage, ClosedRef, ComponentRef, DockNode, DockTarget, DropMode, LayoutPreset, Panel, PanelComponent, PanelSpec, PurgeReport, Rect, SketchNode, SketchSlot, TabGroup, Workspace };
