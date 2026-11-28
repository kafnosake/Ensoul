import { BrowserWindow, Menu, app, dialog, ipcMain as rawIpcMain, shell } from 'electron';
import { wrapIpcMain } from './rpc';
import { host as HOST, setHost } from './host';
import { electronHost } from './host-electron';
import { keepShot, saveShot, shotPart } from './chat-attachments';
import { DraftMedia, registerDraftMediaIpc } from './draft-media';
import { appDir, appVersion, userDataPath } from './paths';
import { ensureToastIdentity } from './toast-identity';
import { registerEnvironmentIpc } from './environment-ipc';
import * as fs from 'fs';
import * as path from 'path';
import type { ChatMessage, ChatStats, ChatVideo, FloatingWindow, LiveTask, ModelConfig, ModelSelectionPatch, Panel, PanelMode, PanelRevision, RetryView, TaskApi, TaskRecord } from '../shared/types';
import { MAIN_HOST, MODE_NAME, MODE_TIER } from '../shared/types';
import { agentMentionTitles, describePlace, mentionStart, panelMentionBlock, resolveMentions, routeToAssignees } from './chat-mentions';
import { referencedFiles } from '../shared/chat-references';
import { keptMentionOffset } from '../shared/mention-offset';
import { ChatResponseBuffer } from '../shared/chat-responses';
import { isHumanMessage, isMachineLabel, normalizeAnswerText } from '../shared/chat-history';
import { buildApiMessage, buildHistoryMessages, projectHistory } from './turn-history';
import appIdentity from '../shared/app-identity.json';
import { planPluginPack } from '../shared/ensoulpack';
import { matchPanelAvatarFamily } from '../shared/panel-avatars';
import { executeRunCode, getRunCodeToolSpec, releaseAllRunCodeRuntimes, releaseRunCodeRuntime, renderToolFind, renderToolsSdk } from './ptc';
import { DISPATCH_TOOL, normalizeDispatchArgs, toolsDigest } from './tool-surface';
import { createToolLedger, type ToolLedger } from './tool-table';
import { TurnUsage, forgetTurnPrefix } from './turn-usage';
import { commitPromptBaseline, consumePromptDeltas } from './prompt-composer';
import { TurnContext } from './turn-context';
import { askView, PendingApprovals, type PendingAsk } from './pending-approvals';
import {
  capSummaryInput, compactLimits, compactModelOf, ContextBudget, contextTokensOfPanel, estimateTokens,
  estTextTokens, fixedContextTokens, fmtTok, isContextOverflow, ptcEnabled, retainContextTokens,
  STEP_COMPACT_MAX, wirePlanOf,
} from './context-budget';
import { askOnce, buildPanelSnapshot, buildSystemPrompt, buildTurnReferences, canonicalToolArgs, extractEditProposal, failLabel, modeSection, runAgent, shapeToolResult, splitPanelSnapshot, streamChat, summarizeSession, conversationForSummary } from './chat-core';
import { buildToolRouter } from './tool-router';
import { describeTool, panelToolCatalog, runTool, runToolConfirmed, setExtensions, toolsForPanel, type ToolSpec } from './agent';
import { readSkill, scanSkills, skillRoots, skillsDir } from './skills';
import { loadPlugins, registeredKitDefinitions, mountedSettingsSectionView, preparePluginStorage, pluginPanelList, pluginsDir, runSettingsAction, setAskHandler, setChatClearer, setChatCompressor, setChatSender, setChatSteerer, setLiveSink, setRunningProbe, setChatEnqueuer, setModelAsker, setModelStreamer, setModelCatalog, setPanelFocuser, setPluginParam, setProviderUpserter, setCredentialReader, setCredentialWriter, setRefresher, setToolLister, settingsSectionView, settingsSections, type AskSpec } from './plugins';
import type { PluginPrompt, ToolContext } from './plugins';
import { emitReasoning, setContextUsageSource } from './plugins';
import { describeLayout } from './layout-report';
import { store } from './store';
import { closeAllTerminals } from './terminal';
import { migrateUserData, migrateWorkspaceState } from './migrate';
import { panelSpaceDir, readTextVersioned, setCreativeSource, setSelfRootSource, setUnconfinedSource, setWorkspaceRoot as setFsRoot, workspaceRoot, writeBytes, writeText } from './fsapi';
import { PRESETS, catalog, costOf, describePick, listModels, load as loadProviders, priceOf, providersPath, remove as removeProvider, resolvePick, upsert } from './providers';
import { keyOf as credentialOf, setKey as setCredential } from './credentials';
import { windows } from './windows';
import { registerBrowserGuestIpc } from './browser-guest';
import { registerComponentIpc } from './component-ipc';
import { registerDockIpc } from './dock-ipc';
import { registerFileIpc } from './file-ipc';
import { registerPanelIpc } from './panel-ipc';
import { registerTerminalIpc } from './terminal-ipc';
import { registerWidgetIpc } from './widget-ipc';
import { getZoom, loadZoom, setZoom } from './zoom';
import { getLang, loadLang, setLang } from './lang';
import { installCrashGuard, setCrashReportsAllowed } from './crash';
import { daemonActive, destroyTray, markQuitting, onBeforeRelaunch, quitApp, setupTray, syncDockWithWidgets } from './daemon';
import * as W from './workspace';
import { t } from '../shared/i18n';
import { RunRegistry } from './run-registry';
import { setProjectBuilder, setTaskApi } from './plugins';
import { build as buildProject, buildRenderer, buildApp } from './project';
import { TaskService } from './task-service';
import { ChatOutbox } from './chat-outbox';
import { ChatSteering } from './chat-steering';
import { migrateRuntimeData } from './storage';
import { WorkspaceMigration } from './workspace-migration';
import { reconcileAllTurnTools, reconcileTurnTools, sweepJournal, turnEnd, turnStart, turnStep, turnToolAppend, finishTurnJournal, forgetPanelJournal } from './turn-journal';
import { installPluginFiles, pluginInstallDirectory } from './extension-storage';
import type { ExtensionInstallScope } from '../shared/storage';

// 同一个应用永远只留一个实例 —— 手跑一遍 启动.sh、npm run app、或者任何路径
// 拉起来的第二份，都在这里直接退出（exit 而不是 quit：quit 走关闭流程，窗口会闪一下），
// 并把已有那个窗口顶到最前面。没有这条锁，每多起一次就多叠一个窗口，
// 两份实例还要抢同一份 .ensoul/state 和 store。
app.setName('ensoul');
process.title = 'ensoul';

/**
 * 无头模式用于在无窗口的测试宿主中运行核心。
 *
 * 开关：`ENSOUL_HEADLESS=1`（或启动参数 `--headless`）。
 *
 * 无头模式下**刻意**不动这四样（少一样都会出错，不是少一样更省事）：
 *   · 不建主窗口；`refresh()` 里那句 `windows.sync()` 也跳过 ——
 *     没有屏还要去开浮窗/挂件，建一个抛一个；
 *   · 不建托盘（容器里没有系统栏，建不起来，还会把"关窗即退出"那条老路带上）；
 *   · **不装 electronHost** —— 宿主换回 host.ts 那份空实现：弹不出对话框时它
 *     老实返回"取消了"，而不是卡在那儿等一个永远不会出现的窗口；
 *   · `window-all-closed` 不许退出 —— 这里从头到尾一扇窗都没有。
 */
const HEADLESS =
  ['1', 'true', 'yes', 'on'].includes(String(process.env.ENSOUL_HEADLESS ?? '').trim().toLowerCase()) ||
  process.argv.includes('--headless');
const gotSingleLock = app.requestSingleInstanceLock({ headless: HEADLESS });
if (!gotSingleLock) {
  app.exit(0);
} else if (!HEADLESS && process.platform === 'win32') {
  app.setAppUserModelId(appIdentity.appId);
  /*
   * 只有 AUMID 还不够 —— 通知卡片头那行字和图标，Windows 是拿 AUMID 去
   * **登记表**里问的，问不到才去开始菜单里翻同 AUMID 的快捷方式。
   * 这份软件从来没登记过，翻到的又是 Electron 自己写的那条 `Electron.lnk`，
   * 于是卡片头写着 "Electron" + 蓝色原子（截图见 toast-identity.ts 文件头）。
   * 补登记 + 挪走那条影子 lnk，都在那一个函数里；失败只记日志，不挡启动。
   */
  ensureToastIdentity(appIdentity.appId);
}

// 越早装越好：晚一秒，就有一秒的死法是静默的
installCrashGuard();

/**
 * 把“此刻还有没有不留痕会话开着”同步给崩溃报告那边。
 *
 * 只要有一块开着就整个进程不写 crash/ —— 报告是**全局一份**的，它里面那 60 条
 * 渲染输出不按面板分家，不可能只“剔掉那一块”的几行（真跳得出来也不该赌）。
 * 宁可丢掉一份现场，也不能让不留痕在一次崩溃里静默泄露。
 *
 * 调用点：开关拨动时、面板关掉时、启动读盘之后各一次。
 */
function syncPrivacyGuard() {
  let any = false;
  for (const p of store.state.panels ? Object.values(store.state.panels) : []) {
    if (p && p.privacy === true) {
      any = true;
      break;
    }
  }
  setCrashReportsAllowed(!any);
}

/*
 * 装上**真正的宿主实现**（见 host.ts / host-electron.ts）。
 *
 * 这一行不能省：业务层现在只认 `HOST` 这个门面，而门面默认背后是那份
 * **空实现**（要窗口没有、要广播没人听）。不装的话，症状是"界面半死不活"——
 *   · `HOST.broadcast(...)` 全被丢掉 → 撕标签时那句 `win:liveReady` 发不出去，
 *     渲染层永远不知道跟随窗口起来了 → **标签拖不动**；
 *   · `HOST.windowFromEvent(e)` 永远 null → 窗口按钮点了没反应、
 *     `win:tearEnd` 直接 return（松手也算不出往哪儿落）。
 * 两件事都不报错，只是安静地不工作 —— 所以必须在这里显式装上。
 * **无头模式是例外**：那时装真宿主反而更糟 —— pickOpenFile 会去要一扇窗口
 * （哪怕是 showOpenDialog 也要个 parent），没有窗口时某些平台会直接卡住等。
 * 空实现在那种情况下回一句"取消了"，业务照旧往下走。
 */
if (!HEADLESS) setHost(electronHost);

if (process.platform === 'win32') {
  // 消除 Windows 无边框窗口遮挡探测带来的输入排队与光标/键盘迟滞
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,CalculateNativeWinOcclusionAfterInit');
}

app.on('second-instance', (_event, argv, _cwd, launch) => {
  // 常驻模式下主窗口可能**已经被关掉**（窗口连同渲染进程一起销毁、主进程还活着）。
  // 原来这里取 getAllWindows()[0]：那时要么一扇窗都没有（`if (!w) return;` 什么都不做），
  // 要么拿到的是挂件 / 浮窗 —— 于是界面再也打不开，只能整个退出重来。
  // 判据必须是 main 那一扇：没了就重建，还在就顶上来（见 windows.showMainWindow）。
  //
  // 还没 ready 时不动手：那时建窗口会直接抛（Electron 不许 ready 之前建窗），
  // 而第一份自己马上就把主窗口立起来了，起来之后它自然在。
  // 后台实例也可能遇到桌面实例持有的锁。只有再次打开桌面应用才需要唤起窗口。
  if (!app.isReady() || HEADLESS || argv?.includes('--headless')) return;
  if (launch && typeof launch === 'object' && 'headless' in launch && launch.headless === true) return;
  windows.showMainWindow();
  // showMainWindow 只管窗口；refresh 还要跟上 Dock / 广播那一套（幂等）
  refresh();
});

/**
 * 主进程入口：只做编排。
 *
 *   布局 —— 面板与停靠树（纯函数在 workspace.ts，真源在 store.ts）
 *   窗口 —— 浮窗就是另一棵停靠树（windows.ts）
 *   对话 —— 每个面板自己就是一个对话框，模型可以改写这个面板自己
 *
 * 一次动作的固定节奏：改 store → sync 窗口 → 广播。
 */

/**
 * macOS 上必须有一套应用菜单 —— 这不是"要不要给用户菜单栏"的选择题。
 *
 * mac 的快捷键由菜单栏绑定，跟 Windows 直接由控件处理不一样：没有 Edit 菜单里
 * 那几个标准角色（undo / cut / copy / paste / selectAll），输入框里的
 * Cmd+C / Cmd+V / Cmd+A 全是死键 —— 界面上看不出任何异常，用户只会觉得
 * "粘贴不进去"。同理没有 App 菜单就没有 Cmd+Q / Cmd+W，只能去 Dock 上强退。
 *
 * Windows 那条路一个字没动：这里直接 return，菜单栏照旧不存在（窗口自带标题栏，
 * 再挂一条菜单只是白占一行）。
 */
function installAppMenu() {
  if (process.platform !== 'darwin') return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' }, // 关于 / 隐藏 / 退出（Cmd+Q）
      { role: 'editMenu' }, // 撤销 / 剪切 / 复制 / 粘贴 / 全选
      { role: 'windowMenu' }, // 最小化 / 缩放 / Cmd+W
    ]),
  );
}

const draftMedia = new DraftMedia(() => store.state, (panelId) => {
  try {
    HOST.broadcast('chat:rejectedDraftsChanged', { panelId });
  } catch (error) {
    console.warn('[草稿恢复] 窗口通知失败', error);
  }
}, (panelId, createdAt) => {
  try {
    return store.hasDraftArchive(panelId, createdAt);
  } catch {
    // 归档暂时不可读时保留内存稿，下一次布局更新再检查。
    return true;
  }
}, (panelId) => {
  try {
    HOST.broadcast('chat:draftReadsChanged', { panelId });
  } catch (error) {
    console.warn('[附件读取] 窗口通知失败', error);
  }
  windows.closeFinishedDraftWindows();
});
windows.keepsDraftReads = (webContentsId) => draftMedia.readingFrom(webContentsId);

const publishWindowState = () => {
  /*
   * macOS：Dock 露不露脸。
   *
   * 判据是"除挂件之外还有没有正经窗口"—— 只有桌面小东西活着的时候，Dock 里
   * 不该再占一格（那时入口是菜单栏那个图标）；一旦有主界面或浮窗，就还回来。
   * 这里所有平台都调，Windows 上是空操作（见 daemon.ts）。
   *
   * 放在 refresh 里而不是某个"挂件开关"上：挂件的增减本来就都走这条路，
   * 挂在这里自然跟着每一次布局变化走，不用再散点去接。
   */
  syncDockWithWidgets(windows.frameWindowCount() === 0 && store.widgetList().length > 0);
  windows.broadcast();
};

const refresh = () => {
  draftMedia.reconcile();
  // 无头模式没有窗口可对齐：windows.sync() 会去开浮窗/挂件，没屏时一次一次抛
  if (!HEADLESS) windows.sync();
  publishWindowState();
};

/**
 * 待用户点头的请求。键是面板 id —— 请求是"这个会话提出来的"。
 *
 * 请求由**插件**提出（`api.ask`，见 plugins/restart-approval），核心只做两件事：
 * 把那条请求摆到界面上、用户点头之后替它跑一次工具调用。
 *
 * 为什么要人来点：这件事的一般形态是"那次调用会收掉这个进程本身"，而请求提出的那一刻
 * 这一轮还没跑完 —— 回复只在内存里、没进 store。自动执行等于把刚写的那段一起杀掉。
 * 用户不点，什么都不会发生。
 */
const pendingAsk = new PendingApprovals();

/**
 * 换档申请卡片的自动接受时限：**120 秒**。
 *
 * 为什么不是"到点自动拒"：模型正卡在那次 request_mode 上 —— 卡片一撤、回执一句"没变"，
 * 这一轮就白烧了，用户还得重发一遍刚才那句话。而换档只改一个内存里的档位数字，
 * 它不收进程、不碰没落盘的回复，最坏结果只是权限高了一格（下一次申请照旧摆卡片）。
 * 「沉默 = 接受」在这里是对的，在重启那种事上是灾难 —— 所以这个数只发给换档申请。
 */
const MODE_ASK_AUTO_MS = 120_000;

/**
 * 同一块面板、同一目标档被拒了几次（面板 id → 目标档 → 次数）。
 * 只活在内存里：进程重启就清零 —— 它管的是"这个会话里别拿打扰当策略"，不是一条持久权限记录。
 */
const modeDenials = new Map<string, Map<PanelMode, number>>();
const noteDenial = (pid: string, target: PanelMode) => {
  const m = modeDenials.get(pid) ?? new Map<PanelMode, number>();
  m.set(target, (m.get(target) ?? 0) + 1);
  modeDenials.set(pid, m);
};

/** 全局是否有已挂起（等全部会话结束）的重启任务 */
const isRestartArmed = () => pendingAsk.restartArmed();

/**
 * 开机接力：真重启会把旧进程整个收掉，等着接力那个 setTimeout 根本活不到那时候 ——
 * 所以由**新进程**开机时读纸条来发（见 registerIpc 里的 resumeOutbox / armResume）。
 */
let bootResumeOutbox: () => void = () => {};

/**
 * 这块面板自己派出去、**还没结算**的活有几件 —— 一次算全部面板，连名字一起给。
 *
 * 为什么这件事必须由核心来算，而不是让界面自己看 `api.tasks.list`：
 * 任务表是插件那本账，界面手里只有摘要（见 store.summarizedPanel），
 * 而"它到底做完没有"是**面板的状态**，得跟 status 一样随广播走 —— 否则
 * 侧栏、标签点点、会话框头部三处各读各的，口径必然不一致。
 *
 * 判据只有两条：`originPanelId` 是这块面板（它派出去的），`status` 还活着
 * （queued / running / cancelling）。**不数它自己承接的那条**：那件的
 * originPanelId 是派给它的人，属于"我要交付的"，归 deliver_result 那条线管。
 *
 * 只扫一页账（`list()` 已经按时间倒序截到 100 条）而不是按面板各查一遍：
 * 这个方法会在每次任务账变动时被叫一次，按面板循环等于同一份账数二十遍。
 */
const AWAITING_NAME_MAX = 4;
const AWAITING_LIVE = ['queued', 'running', 'cancelling'];
/**
 * 任务服务的句柄 —— 由 boot 那段 `setTaskApi(tasks)` 旁边一起挂上。
 *
 * 为什么不直接读 plugins.ts 里那份：那个 `taskApi` 是插件宿主的私货，
 * 没开出去读的口子。这里只要"能 list 一遍"这一件能力，自己攥一个句柄最省事，
 * 也不给插件那边多开一个导出的口子。
 */
let taskApiRef: TaskApi | null = null;
function awaitingMap(): Map<string, { count: number; names: string[] }> {
  const out = new Map<string, { count: number; names: string[] }>();
  if (!taskApiRef) return out;
  let list: TaskRecord[] = [];
  try {
    list = taskApiRef.list();
  } catch {
    // 还没选工作区 / tasks.json 坏了：这不是"没有在跑的活"，但也拿不出数来。
    // 给空表而不是抛 —— 状态算不出来不该把这一轮收尾搞崩。
    return out;
  }
  const byId = new Map<string, TaskRecord>();
  for (const task of list) byId.set(String(task.id), task);
  /**
   * 这件活**真正归谁**：往上追到最顶上那条还没跨出本面板的祖先。
   *
   * 为什么不能只认 `originPanelId`：一件活派下去之后还会再派（工位 → 分身），
   * 孙辈的 originPanelId 是工位面板，不是发起它的那块。只认直接发起的话，
   * 「工位那一轮收工了、它派出去的分身还在跑」这段空档就数不出来 ——
   * 界面于是说「交付完成」，而实际上还有人在干。
   *
   * 只认父子链上第一个存在的祖先（最多上溯 8 层，防坏账成环）。
   */
  const rootOwner = (task: TaskRecord): string => {
    let cur: TaskRecord | undefined = task;
    let owner = String(task.originPanelId || '');
    for (let depth = 0; depth < 8 && cur; depth += 1) {
      owner = String(cur.originPanelId || owner);
      const parentId: string = String(cur.parentTaskId || '');
      cur = parentId ? byId.get(parentId) : undefined;
    }
    return owner;
  };
  for (const task of list) {
    if (!task || !AWAITING_LIVE.includes(String(task.status))) continue;
    const owner = rootOwner(task);
    if (!owner) continue;
    const slot = out.get(owner) ?? { count: 0, names: [] };
    slot.count += 1;
    if (slot.names.length < AWAITING_NAME_MAX) {
      // 标题就是界面上那么叫它的（分身的名字 / 工位的「员工名 · 任务名」），
      // 取前一段当短名 —— 跟会话流里那一排小方块同一个口径（见 chat/subagents.ts）。
      const title = String(task.title || '').trim();
      const head = title.split(/\s*·\s*/)[0] || '';
      slot.names.push(head || title || t('一件派生任务'));
    }
    out.set(owner, slot);
  }
  return out;
}

/**
 * 「这一轮说完了」与「这件活做完了」是两件事，这条函数就是让两边都还看得见。
 *
 * `panel.status` **一个字不动** —— 它讲的是"这一轮怎么落的"，那是主进程在
 * 收尾那一刻写死的既成事实（done / confirm / error）。这里只把"还差几件"
 * 摆到面板上；"算不算交付"由读它的一方判（界面、侧栏、确认验收那道闸）。
 *
 * 判据因此只有一句：**awaitingTasks > 0 就不许说交付。**
 */
function recomputeAwaiting(): void {
  const live = awaitingMap();
  let dirty = false;
  for (const [id, panel] of Object.entries(store.state.panels) as [string, Panel][]) {
    const hit = live.get(id);
    const before = Number(panel.awaitingTasks) || 0;
    const after = hit ? hit.count : 0;
    if (after > 0) {
      if (before !== after || String(panel.awaitingNames || '') !== String(hit!.names)) dirty = true;
      panel.awaitingTasks = after;
      panel.awaitingNames = hit!.names;
    } else if (before > 0 || panel.awaitingTasks !== undefined) {
      delete panel.awaitingTasks;
      delete panel.awaitingNames;
      dirty = true;
    }
  }
  if (dirty) {
    store.save();
    refresh();
  }
}

/**
 * 任务账一变（派出去 / 结算 / 撤单）就重算一次 —— 但允许合并。
 *
 * 为什么合并：一次派单连着提交三件，每条都 commit 一次；一个面板收工同时结算
 * 父子两条也各 commit 一次。每次都全量重算 + 存盘 + 广播纯属白烧。
 * 60ms 的窗口足够把同一批动作并成一次，而人眼根本看不出这 60ms。
 */
let awaitingTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAwaiting(): void {
  if (awaitingTimer) return;
  awaitingTimer = setTimeout(() => {
    awaitingTimer = null;
    try {
      recomputeAwaiting();
    } catch (e: any) {
      console.error('[收尾] 重算派生任务账失败：', e?.message ?? e);
    }
  }, 60);
  awaitingTimer.unref?.();
}
/** 推给所有窗口：每个窗口里的对话区自己挑自己那条 */
function toAllWindows(channel: string, payload: any) {
  HOST.broadcast(channel, payload);
}

/**
 * 插件每轮交上来的补充说明（`api.addPrompt` 的产物）。
 *
 * 产物**不进本轮尾巴**，而是并进 `ctxBody` 走 `turnContext.sync`（见 doSend 里那段长注释）：
 * 它可能时而变（任务清单进度、git 状态），越容易变的东西越往后放；
 * 而"在历史里追加一条"比"每轮拼在尾巴上"便宜一个数量级 —— 稳定的轮次直接命中。
 * 只有"每轮必然不同"的才该去尾巴（现在只有时钟那一行）。
 * 一个插件出错不许影响别的插件，更不许影响这一轮对话。
 */
function pluginExtras(ctx: { panelId: string; host: string; kind: string }, fns: PluginPrompt[]): string {
  const parts: string[] = [];
  for (const p of fns) {
    // 声明了 scope 的片段只在自己那种面板上出声：别让 B 面板每轮读到 A 的活
    if (p.scope && p.scope.length && ctx.kind && !p.scope.includes(ctx.kind)) continue;
    const fn = p.fn;
    try {
      const text = fn(ctx);
      if (text && String(text).trim()) parts.push(String(text).trim());
    } catch (e: any) {
      console.error('[插件] addPrompt 出错：', e?.message ?? e);
    }
  }
  return parts.join('\n\n');
}

const contextBudget = new ContextBudget(store);

/**
 * 执行侧的**声明账本**，按面板 id 复用。
 *
 * 为什么按面板而不是按轮：修订号要能**跨轮连续**（模型上一轮取的表、这一轮又调
 * 同名工具时才判得出"你手上那份已经过期了"）。轮内新建一本，跨轮就永远是 fresh，
 * 等于这个账本不存在。面板关掉 / 会话从头开始时由 execLedgersForget 清掉。
 */
const execLedgers = new Map<string, ToolLedger>();

/** 面板没了就把它那本账一起丢掉（不清的话长跑下来这里会攒一堆死条目） */
const execLedgersForget = (panelId: string): void => {
  const hit = execLedgers.get(String(panelId || ''));
  if (!hit) return;
  hit.forget();
  execLedgers.delete(String(panelId || ''));
};

/*
 * 便签（`==…==` 圈出来的重点）**不住在核心里**。
 *
 * 它是"这一路定过哪些事"的记录，跟权限、停靠树、对话本身都无关 —— 是一件**功能**，
 * 所以住在 plugins/notes：插件扫对话、写 `.ensoul/state/notes.json`，
 * 对话面板右边那一条读同一个文件。核心不认识便签，也就没人能把它的概念再钉回来。
 *
 * 两件当年由核心代劳、搬走之后刻意不住了的：
 *   1. 助手回复里的 `==…==` 归插件自己扫（去重按文本，重复扫不会重复记）；
 *   2. 压缩历史时把便签快照锚进摘要 —— 那要求"读插件状态"，核心不该读。
 *   2. 压缩历史时把便签快照锚进摘要 —— 那要求"读插件状态"，核心读不到也不该读。
 *      后来按当初说好的那个口子回来了：核心在压缩那一刻调 `api.addSummaryNote`
 *      问一句"有什么不能丢的"，答话的是 notes 插件。
 *      核心仍然不认识便签，它只认识"有插件想在摘要里留一句话"。
 */

const workspaceMigration = new WorkspaceMigration({ migrateLegacy: migrateWorkspaceState, prepare: preparePluginStorage, migrate: migrateRuntimeData });

function registerIpc() {
  // 注册 Electron 的通道，同时保留进程内的通道表供无窗口验证使用。
  const ipcMain = wrapIpcMain(rawIpcMain);
  registerBrowserGuestIpc(rawIpcMain, {
    workspace: workspaceRoot,
    panel: (id) => store.panel(id),
    patch: (id, patch) => {
      if (store.patchPanel(id, patch)) refresh();
    },
  });
  const draftOwnerFromEvent = (event: unknown) => {
    const win = HOST.windowFromEvent(event);
    if (!win || win.isDestroyed()) return null;
    const webContentsId = win.webContentsId;
    const hostKey = windows.isMain(webContentsId) ? MAIN_HOST : windows.windowIdOf(webContentsId);
    return hostKey ? { webContentsId, hostKey } : null;
  };
  registerDraftMediaIpc(rawIpcMain, draftMedia, draftOwnerFromEvent, (panelId, draft) =>
    Boolean(store.patchPanel(panelId, { draft })));

  const nativeDraftSubmission = (panelId: string, draft: unknown, event: unknown) => {
    let retain = draftMedia.captureRejection(panelId, draft, draftOwnerFromEvent(event));
    let accepted = false;
    return {
      onAccepted: () => {
        accepted = true;
        retain = undefined;
      },
      finish: <T extends { ok: boolean }>(result: T) => {
        const retainedDraftId = !accepted && !result.ok ? retain?.() : undefined;
        return { ...result, accepted, ...(retainedDraftId ? { retainedDraftId } : {}) };
      },
    };
  };
  const submissionFailure = (error: unknown) => ({
    ok: false, error: error instanceof Error ? error.message : String(error),
  });
  const pendingReadFailure = () => ({ ok: false as const, error: t('还有图片在读取中，请稍后再发送。') });

  // ------------------------------------------------------------ 工作区
  ipcMain.handle('ws:state', () => store.publicState());

  registerPanelIpc(ipcMain, {
    store,
    refresh,
    openWidgetEditor: (id) => windows.openWidgetEditor(id),
    forgetExecution: execLedgersForget,
    reopen: (id) => outbox.reopen(id, workspaceRoot()),
    hasDraftMedia: (id) => draftMedia.hasContent(id),
    ownsDraft: (id, event) => draftMedia.isOwnedBy(id, draftOwnerFromEvent(event)),
  });
  registerTerminalIpc(ipcMain);

  const ownsDraft = (id: string, event: unknown) => draftMedia.isOwnedBy(id, draftOwnerFromEvent(event));
  registerComponentIpc(ipcMain, { store, host: HOST, refresh, ownsDraft });
  registerDockIpc(ipcMain, { store, windows, host: HOST, getZoom, refresh, ownsDraft });

  // ------------------------------------------------------------ 界面缩放
  /*
   * 全局乘区只有一个真源（主进程，见 zoom.ts），界面上的滑块/快捷键都只是**提议**：
   * 真正落下去的倍数由这里钳过再发回来，免得两边各算一套、越算越不一样。
   */
  ipcMain.handle('ui:zoom:get', () => getZoom());

  /*
   * 截一块屏幕交给界面 —— 元素标记要能带上一张图（Snipaste 那种体验）。
   *
   * `rect` 是窗口内的 CSS 像素（就是 getBoundingClientRect 那套），主进程负责
   * 乘上窗口自己的 zoomFactor 再截 —— 两边单位不对齐就截偏。
   * 不发 base64 给界面：界面拿到 data URL 只能往 draft 里塞（而 draft 存在
   * workspace.json，几 MB 的串会把每 1.5 秒一次的全量广播撑爆）；落盘给路径，
   * 跟贴图走同一条路。
   */
  ipcMain.handle('ui:captureRect', async (e, rect: { x: number; y: number; width: number; height: number }) => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      if (!win || win.isDestroyed()) return { ok: false, error: 'no-window' };
      const f = win.webContents.getZoomFactor() || 1;
      const r = {
        x: Math.round(Math.max(0, rect.x) * f),
        y: Math.round(Math.max(0, rect.y) * f),
        width: Math.max(1, Math.round(rect.width * f)),
        height: Math.max(1, Math.round(rect.height * f)),
      };
      const img = await win.webContents.capturePage(r);
      const file = saveShot('data:image/png;base64,' + img.toPNG().toString('base64'));
      return file ? { ok: true, file } : { ok: false, error: 'save-failed' };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // ------------------------------------------------------------ 语言
  /*
   * 语言的权威在主进程（见 lang.ts）：它同时决定界面文案、助手回话的语言、
   * 以及插件声明里的 label。渲染层自己也存一份（第一帧要用），改的时候两边一起动。
   */
  ipcMain.handle('ui:lang:get', () => getLang());

  ipcMain.handle('ui:lang:set', (_e, lang: string) => {
    const next = setLang(lang);
    /*
     * 插件声明里的 label / 描述是 require 那一刻算死的 —— 光把语言值换掉，
     * 设置里那些插件名和描述还停在旧语言上（用户看到的就是「中文界面配英文描述」）。
     * loadPlugins 里本来有「语言变了就重挂」的闸，但那要等下一次调用；人正盯着设置页，
     * 不能让他等下一轮对话。这里当场推一次。
     */
    loadPlugins(store.disabledPlugins());
    toAllWindows('ui:lang', next);
    return next;
  });

  ipcMain.handle('ui:zoom:set', (_e, factor: number) => {
    const next = setZoom(Number(factor));
    toAllWindows('ui:zoom', next);
    return next;
  });

  registerWidgetIpc(ipcMain, { store, windows, refresh });
  registerFileIpc(ipcMain, {
    openFile: store.openFile.bind(store),
    refresh,
    copyCreated: event => HOST.broadcast('fs:copyCreated', event),
    recordEditorSave: store.recordEditorSave.bind(store),
  });

  // ------------------------------------------------------------ 模型
  // 提供方配置存在自己的 providers.json 里（学 harness 的结构：提供方 → 密钥 / 地址 / 模型目录）。
  // 前台只负责"选哪个模型"；密钥只往主进程里进，不往下发。
  // 选择是**按会话**存的：钥匙给面板 id 就只改这个会话；给宿主 key
  // （'main' / 浮窗 id）就改那个窗口的兜底 —— 窗口里没单独选过的会话跟着它走。
  const info = (key: string) => {
    const k = key || MAIN_HOST;
    return { ...describePick(store.pickOf(k)), think: store.thinkFor(k), followsDefault: store.followsDefault(k) };
  };
  ipcMain.handle('model:get', (_e, key: string = MAIN_HOST) => info(key || MAIN_HOST));
  ipcMain.handle('model:catalog', () => catalog());
  ipcMain.handle('model:set', (_e, key: string, patch: ModelSelectionPatch) => {
    const k = key || MAIN_HOST;
    if (patch?.fromCatalog === true) {
      const panel = store.panel(k);
      if (!panel) throw new Error(t('面板不存在'));
      if (panel.lockedModel) throw new Error(t('由角色卡指定'));
      const pick = patch.pick;
      if (pick && !catalog().some(p => p.models.some(m => `${p.key}::${m.id}` === pick))) {
        throw new Error(t('模型列表已更新，请刷新后重新选择。'));
      }
    }
    // 两件事分开给：只改思考水平时**不能**把已经选好的模型清掉，反过来也一样
    if (typeof patch?.pick === 'string') store.setModelFor(k, patch.pick);
    if (typeof patch?.think === 'string') store.setThinkFor(k, patch.think, patch.fromCatalog === true);
    refresh();
    return info(k);
  });

  /** 提供方的增删改：密钥在这里进，永远不会被读回去 */
  ipcMain.handle('providers:catalog', () => catalog());
  ipcMain.handle('providers:presets', () => PRESETS);
  ipcMain.handle('providers:save', (_e, provider: any) => {
    upsert(provider);
    refresh();
    return catalog();
  });
  ipcMain.handle('providers:remove', (_e, key: string) => {
    removeProvider(key);
    refresh();
    return catalog();
  });
  /** 让服务端自己报有哪些模型（省得手抄 id）—— 密钥只在这一趟里用，不落任何地方 */
  ipcMain.handle('providers:models', (_e, draft: any) => listModels(draft ?? {}));

  // ------------------------------------------------------------ 设置
  ipcMain.handle('settings:get', () => ({
    workspace: workspaceRoot(),
    dataPath: userDataPath(''),
    configPath: providersPath(),
    model: describePick(store.pickFor(MAIN_HOST)),
    /** 宿主版本 —— 装扩展包时拿它比 manifest 里声明的 host（见 docs/plugin-spec.md §5） */
    version: appVersion(),
    providers: catalog(),
    /** 新会话的默认权限（设置 → 通用设置 → 默认权限）—— 只影响之后新建的面板 */
    defaultFullAccess: store.defaultFullAccess(),
  }));

  /**
   * 完全权限：允许读写工作区之外的路径。**按会话算** —— 改的是哪一块面板的权限，
   * 只有它自己立刻生效，别的会话照旧夹在工作区里。
   */
  ipcMain.handle('settings:setFullAccess', (_e, panelId: string, on: boolean) => {
    store.setPanelFullAccess(String(panelId || ''), Boolean(on));
    refresh(); // 输入框上那枚盾牌要跟着换显示
    return store.panelFullAccess(String(panelId || ''));
  });
  /**
   * **新会话的默认权限**：设置 → 通用设置 → 默认权限 里那两档。
   * 只写一个工作区级的默认值，管的是以后新建面板的起点（见 store.createPanel）——
   * 已经开着的那批会话一个都不动，改单个会话仍然走输入框上那枚盾牌。
   */
  ipcMain.handle('settings:setDefaultFullAccess', (_e, on: boolean) => {
    store.setDefaultFullAccess(Boolean(on));
    return store.defaultFullAccess();
  });
  /**
   * 不留痕：**按会话**算，跟完全权限同一个道理。
   *
   * 顺手拨一下崩溃报告那个开关：只要此刻**还有任何一块**不留痕会话开着，
   * 整个进程都不写 crash/。宁可丢掉一份报告，也不能让“不留痕”在一次崩溃里
   * 静默泄露（理由见 crash.ts 的 allowReports）。
   */
  ipcMain.handle('settings:setPrivacy', (_e, panelId: string, on: boolean) => {
    const id = String(panelId || '');
    store.setPanelPrivacy(id, Boolean(on));
    try {
      if (store.panelPrivacy(id)) forgetPanelJournal(id);
    } finally {
      syncPrivacyGuard();
      refresh();
    }
    return store.panelPrivacy(id);
  });
  /**
   * 工作模式：**按会话**算 —— 改的是哪一块面板的模式，只有它自己立刻生效。
   * 四种模式共用同一张工具表，这里只落一个字段，提示词那段由 chat-core 现拼。
   * （`create` 那一档还多一件事：fsapi 按它把边界放开到源码树，见 setCreativeSource。）
   */
  ipcMain.handle('settings:setPanelMode', (_e, panelId: string, mode: PanelMode) => {
    store.setPanelMode(String(panelId || ''), mode);
    refresh(); // 会话框上方那四格要跟着换高亮
    return store.panelMode(String(panelId || ''));
  });
  /**
   * "还有会话在跑吗" —— **只数那些会挡住动作的**。
   *
   * 只计算会阻挡工作区切换或等待重启的会话，允许 Ebot 等后台任务继续独立运行。
   *
   * 判据在面板上（`Panel.noBlock`），不在这里写死 kind：哪个面板算"不挡事"是那块面板
   * 自己的属性，核心不该替它记一份名单。
   */
  const busyCount = () => {
    let n = 0;
    for (const panelId of running.keys()) {
      if (store.panel(panelId)?.noBlock) continue;
      n += 1;
    }
    return n;
  };

  /** 换工作区：写进 store、换 fsapi 的根、把新状态推给所有窗口 */
  const openWorkspace = (dir: string) => workspaceMigration.open(
    dir, workspaceRoot(), busyCount,
    selected => setFsRoot(selected, { requireDirectory: true }),
    root => {
      store.setWorkspaceRoot(root);
      // 文件根换好后，再同步做法和预览，所有项目路径都按新根解析。
      store.syncCraftFiles();
      store.refreshFailedFiles(readTextVersioned);
      tasks.recover();
      loadPlugins(store.disabledPlugins());
      refresh();
    },
  );

  ipcMain.handle('settings:setWorkspace', async (_e, dir: string) => openWorkspace(dir));

  /** 弹系统目录选择器挑一个工作区 */
  ipcMain.handle('ws:pick', async (event) => {
    const opts = { properties: ['openDirectory' as const], defaultPath: workspaceRoot() || undefined };
    const r = await HOST.pickOpenFile(opts, event);
    if (r.canceled || !r.filePaths.length) return null;
    return openWorkspace(r.filePaths[0]);
  });

  /** 切回最近开过的某个工作区 */
  ipcMain.handle('ws:open', async (_e, dir: string) => openWorkspace(dir));
  /**
   * **这份软件自己住在哪个目录** + 现在的工作区是哪条 —— 界面拿它两相一比，
   * 就能说清"为什么这一页是空的"（多半是工作区指着别处）。
   */
  ipcMain.handle('ws:self', () => ({ dir: selfCheckoutDir(), workspace: workspaceRoot() }));
  ipcMain.handle('settings:revealConfig', async () => {
    HOST.revealInFolder(providersPath());
    return true;
  });

  // ------------------------------------------------------------ 对话
  const running = new RunRegistry<{ runId: string; ctrl: AbortController; msg: ChatMessage }>();
  const restartBlockedOutboxes = new Set<string>();
  const tasks = new TaskService(workspaceRoot, {
    enqueue: (task) => {
      outbox.addTask(task);
      queueMicrotask(() => pumpOutbox(task.panelId));
    },
    remove: (ids) => outbox.removeTasks(ids),
    changed: () => {
      /*
       * 任务账一变，发起人手上"还差几件"就变了 —— 派出去、跑完、失败、撤单
       * 全走这一条。重算放在这儿而不是各自的调用点：那是**一处**，
       * 而调用点是六七处（submit / finish / cancelTree / delivered / recover …）。
       *
       * 合并调度（scheduleAwaiting）是有意的：一次派三件会 commit 三次，
       * 一个面板收工也会连着记父子两条，每次都存盘 + 广播纯属白烧。
       */
      scheduleAwaiting();
      HOST.broadcast('tasks:changed');
    },
  });
  const outbox = new ChatOutbox(store, tasks, refresh);

  function focusLivePanel(id: string): boolean {
    if (!Object.hasOwn(store.state.panels, id)) return false;
    try {
      return windows.focusPanel(id);
    } catch (error) {
      console.warn('[面板] 打开目标窗口失败', error);
      return false;
    } finally {
      // 归档或后台面板可能已经恢复。只发布这次的状态，不重新拉起所有窗口。
      draftMedia.reconcile();
      publishWindowState();
    }
  }

  // 在浏览器工作台点击引用时由该客户端导航，这个通道仅供原生渲染窗口调用。
  rawIpcMain.handle('panel:focus', (event, id: unknown) => {
    const source = HOST.windowFromEvent(event);
    if (!source || source.isDestroyed() || typeof id !== 'string' || !id) return false;
    if (!Object.hasOwn(store.state.panels, id)) {
      if (!store.closedPanels().some(panel => panel.id === id) || !outbox.reopen(id, workspaceRoot())) return false;
    }
    return focusLivePanel(id);
  });

  const steering = new ChatSteering(running, (panelId, items) => toAllWindows('chat:steer', { panelId, items }));
  setProjectBuilder((target, scope) => scope === 'app' ? buildApp(target) : target === 'renderer' ? buildRenderer() : buildProject());

  /**
   * 工具跑动中挂在对话里的东西（生图、下载这类慢活）—— 两件事共用一个快照：
   *   · tasks  —— 进行中的容器：在干什么、跑到哪一步、过程预览图
   *   · images —— 这一轮**还没结束**时先摆出来的图（这一轮结束就转正成消息上的图）
   *
   * **只活在内存里**：这一轮一结束它们就没意义了 —— 图已经落在那条助手消息的
   * images 上、随消息存进 store。落盘的话，下次开软件会看到一个永远转下去的"生成中"。
   *
   * 反过来说：**闲着的时候（没有正在跑的一轮）到货的图不该进这里** —— 见 flushIdleShots。
   */
  const liveTasks = new Map<string, Map<string, LiveTask>>();
  const liveImages = new Map<string, string[]>();
  /**
   * 这一轮已经送进对话的视频 —— 跟 liveImages 同一套理由（只活在内存、跑完就清），
   * 只是图是 `<img>` 直接画的，视频还要一张首帧封面；混在 images 里会出一排裂框。
   */
  const liveVideos = new Map<string, ChatVideo[]>();
  /**
   * 这一轮此刻在不在重连（断了、正在退避等待下一次）。
   *
   * 为什么搭 live 这趟车而不是新开一条通道：它是**同一件事的两面** ——
   * 上面那些容器说的是"它在干活"，这一条说的是"它卡了一下、正在自己接回来"，
   * 摆在同一块里，切标签回来才能一起恢复（挂载时那个 liveState 一次就都拿到了）。
   * 同样只活在内存里：重连是一次性的现场，落盘只会留下一个永远转不完的"正在重连"。
   */
  const liveRetry = new Map<string, RetryView>();
  /**
   * 此刻**允许写 live** 的那一轮（panelId → 认的 runId）。
   *
   * 三种取值，语义必须分清楚，否则"从没认过主"和"已经作废"会被混成一个：
   *   · **没有这个键** —— 这块面板还没开过带工具的一轮。老插件、面板自带的写法照旧放行；
   *   · **null** —— 已经作废（liveClear 跑过，那一轮收场了）。带 runId 的写入一律拒；
   *   · **字符串** —— 这一轮（assistantId）还活着，只认它。
   *
   * 为什么非要有这一条：写进度行的是插件自己的定时器（模块级、每 2 秒一次），清的是核心的
   * liveClear —— 从前两边谁也不认谁，清完两秒又贴回来，秒数照它自己的起点涨到上千，
   * 看着就是个死进程赖在那儿。认主之后，插件那一口迟到的写会被拒，泵收到 false 自己收线。
   */
  const liveOwner = new Map<string, string | null>();
  const turnContext = new TurnContext({ newId: () => W.newId('m'), save: () => store.save() });
  /**
   * 闲着的时候到货的图（派单交付这类）—— 攒在同一批里，微任务里合成一条消息。
   * 一个交付动作里的多张图是**连着同一个 tick** 调进来的（见 dispatch 的 deliver_result），
   * 不攒的话一次交付会变成好几条各带一张图的消息。
   */
  const idleShots = new Map<string, string[]>();
  const liveView = (panelId: string) => ({
    panelId,
    tasks: [...(liveTasks.get(panelId)?.values() ?? [])],
    images: liveImages.get(panelId) ?? [],
    videos: liveVideos.get(panelId) ?? [],
    retry: liveRetry.get(panelId) ?? null,
  });
  /**
   * 斜杠命令要的两件"只有核心做得到"的事，跟 setChatSender 一个路子：本事在这儿，插件只管喊。
   *   clearChat 清会话 —— 消息和**前情摘要一起清**：只清消息留下摘要，下一轮那句"前情"
   *             还会把清掉的上下文原样带回来，等于没清。
   *   tools     这一刻能用的工具 —— 档位和真发出去的那份是同一个判断（chat 是全权，别的只给写）。
   */
  setChatClearer((panelId) => {
    const p = store.panel(panelId);
    if (!p) return false;
    p.chat = [];
    p.compact = undefined;
    // 前缀基线同理：/clear 之后那份请求已经不存在了，留着只会让下一轮报"消息变少了"
    forgetTurnPrefix(panelId);
    // /clear 是「从真正的空白开始」—— 常驻的 PTC 环境也得跟着清，
    // 否则上一路建好的变量还活着，等于清了个寂寞。
    releaseRunCodeRuntime(panelId);
    // 对话清空 = 模型手上什么表都没有了；旧的"给出去过第几版"留着只会误判失配
    const ledgerHit = execLedgers.get(panelId);
    if (ledgerHit) ledgerHit.forget();
    commitPromptBaseline(p);
    store.save();
    refresh();
    return true;
  });
  /**
   * 手动压一次上下文（`/compress`）—— 把这一路压成一份摘要，然后把原文从对话区挪走。
   *
   * 手动与自动压缩共用 summarizeSession。自动压缩按上下文占用触发并保留界面原文，
   * 手动压缩立即执行并将该段原文移出当前对话区。
   *
   * 和 /clear 的分水岭正在这里：
   *   · /clear    摘要和原文**一起清**，下一轮从真正的空白开始，前面的事一句不剩。
   *   · /compress 留下摘要、留下隐性存档（`compact.archive`），清掉的只是界面上那一段。
   * 存档只落盘、不进请求、不在对话区显示 —— 想看就翻 store，别再送一份给模型。
   */
  setChatCompressor(async (panelId) => {
    const p = store.panel(panelId);
    if (!p) return t('命令没有执行：找不到面板。');
    const older = p.chat.filter((m) => m.role !== 'tool');
    if (!older.length) return t('这块面板还没有可压缩的对话。');
    const cfg = store.modelForPanel(panelId);
    // 压缩时问一遍插件（便签要点走这个进来）—— 和自动压缩那一刻同一份做法
    const ex = loadPlugins(store.disabledPlugins());
    const noteCtx = { panelId, host: store.hostKeyOf(panelId), kind: p.kind };
    const notes = ex.summaryNotes
      .map((fn) => {
        try {
          return String(fn(noteCtx) ?? '').trim();
        } catch {
          return '';
        }
      })
      .filter(Boolean)
      .join('\n\n');
    // 用哪个模型写纪要：问一遍插件（没人答就用面板自己那个）
    const compactCfg = compactModelOf(ex.compactPicks, noteCtx, cfg);
    if (!compactCfg.apiKey) return t('这块面板还没选模型（点对话框右下角那个模型 chip 选一个），压不了。');
    /* 跟自动压缩共用同一把在途锁：上一次没收尾就不要开第二把（见 types.ts 的 compact.pending） */
    if (p.compact?.pending) {
      return t('上一次压缩还没收尾（{t} 开始），这次没有执行。等它跑完，或者重开一个会话。', {
        t: new Date(p.compact.pending.at).toLocaleString(),
      });
    }
    p.compact = { ...(p.compact || { summary: '', upTo: 0, at: 0 }), pending: { at: Date.now(), source: 'manual' } };
    store.save();
    try {
      const summary = await summarizeSession(
        conversationForSummary(older),
        p.compact?.summary ?? '',
        compactCfg,
        undefined,
        notes,
      );
      // 原文整段挪进隐性存档，对话区清零 —— 下一轮只有摘要 + 新说的话，分支就是从这儿起的
      const at = Date.now();
      commitPromptBaseline(p);
      const wiped = p.chat.length;
      p.compact = {
        summary,
        upTo: 0,
        at,
        // 这一份是谁写的：出问题时得查得出「是谁压坏的」，也是「重放一次」需要的凭据
        by: { provider: compactCfg.provider, model: compactCfg.model },
        pending: undefined,
        // 对话区清空了、upTo 归零，修剪水位也得跟着归零 ——
        // 否则新会话的第 0..N 条都会被判成"水位之前"，新图/新结果一进来就被投影掉。
        prunedUpTo: 0,
        archive: [...(p.compact?.archive ?? []), ...p.chat],
        // 这一压把对话区整个清空，没有"压缩点前面那条消息"可锚 —— 标记落在对话区最上面。
        marks: [...(p.compact?.marks ?? []), { id: W.newId('cm'), at, count: wiped }].slice(-20),
      };
      /**
       * 时间戳一起挪到**压缩这一刻** —— 这一压等于这条路到这儿翻了篇、另起一条分支，
       * 面板上"最近一次说话"就该是压缩的时间点。
       *
       * 不挪的话时间会停在压缩前：侧栏那一行只认"送信 / 回信"两条**真实消息**
       * （见 SidebarMonitor 的 realAt，tool 记录不算数），而压缩之后对话区恰好
       * 一条都不剩 —— replyAt / askingAt / newSessionAt 全是 0，只好回落到
       * createdAt（面板创建那会儿），卡片看着就像"刚压缩完、时间却没动"。
       * compact.at 记着压缩时刻也没用：面板递到界面上时它属于被削掉的正文。
       *
       * 这一组字段跟 histconv 的 /new、dispatch 与 eschat 的过期清空**完全同一个**，
       * 别再各写各的。
       */
      p.createdAt = at;
      (p as any).updatedAt = at;
      (p as any).newSessionAt = at;
      p.chat = [];
      store.save();
      refresh();
      return [
        `已压缩 ${older.length} 条对话，摘要留在前情里，原文已从会话区收起（后台隐性保存着，翻得回来）。`,
        '',
        `—— 从现在起这是一个新分支。想彻底重来用 /clear（那个连摘要和存档一起清）。`,
        '',
        t('【这次留下的摘要】'),
        summary,
      ].join('\n');
    } catch (e: any) {
      /* 失败也要放锁，否则这块面板以后再也压不动了 */
      if (p.compact) {
        p.compact = { ...p.compact, pending: undefined };
        store.save();
      }
      return `命令没有执行：摘要请求失败 —— ${e?.message ?? e}`;
    }
  });
  setToolLister((panelId) => {
    const p = store.panel(panelId);
    return toolsForPanel(p).map((t) => ({
      name: t.function.name,
      description: t.function.description,
    }));
  });

  const livePush = (panelId: string) => toAllWindows('chat:live', liveView(panelId));
  /**
   * 核心**自己**往「进行中」容器里放一行 —— 目前只有压缩用（「正在优化上下文…」）。
   *
   * 为什么不走 setLiveSink 的那套 show：那一头是**给插件**用的，带认主（runId 对不上就拒写）。
   * 这行是核心自己产生的、起始结束都在同一段代码里，认主反而多一层会出错的条件。
   * 但**清**还是走 liveClear（一轮收场整个撤掉），所以这里只是同一张表上的增删。
   */
  const CTX_LIVE_KEY = 'core:context';
  const liveCtxTask = (panelId: string, task: { label: string; note?: string; percent?: number } | null) => {
    const m = liveTasks.get(panelId) ?? new Map<string, LiveTask>();
    if (task) m.set(CTX_LIVE_KEY, { key: CTX_LIVE_KEY, ...task });
    else m.delete(CTX_LIVE_KEY);
    if (m.size) liveTasks.set(panelId, m);
    else liveTasks.delete(panelId);
    livePush(panelId);
  };
  /**
   * 把这一块面板的"进行中现场"整个撤掉（一轮开始 / 结束 / 出错都走它）。
   *
   * 清的是核心这边的表，但**写它的另有其人**：插件自己的定时器（见 plugins/comfyui 的
   * liveBeats —— 模块级、每 2 秒一次，专为"排队等 GPU 那几分钟不冻住秒数"而存在）。
   * 两边互不知道对方，于是从前的问题：这里清完两秒，那条行又被贴回来，秒数照它自己的
   * 起点一路涨 —— 界面上就是个死进程赖着不走，其实那一轮早收场了。
   *
   * 现在靠 show 那一头**认主**（见下面 setLiveSink 的 show：runId 对不上就拒写），
   * 清这一下只负责把现场撤掉，晚了的那口写入由 core 直接挡回去。
   */
  const liveClear = (panelId: string) => {
    liveTasks.delete(panelId);
    liveImages.delete(panelId);
    liveVideos.delete(panelId);
    liveRetry.delete(panelId);
    // 记成"已作废"而不是删键：删键等于"这块面板还没认过主"，上一轮那条迟到的心跳会被
    // 当成"老插件"放行回来 —— 那正是死行赖着不走的路径。null 才分得清这两种情形。
    liveOwner.set(panelId, null);
    livePush(panelId); // 空快照 = 界面把容器撤掉
  };

  /**
   * 没有正在跑的一轮 → 到货的图**直接成为一条消息**，不进 live 容器。
   *
   * 为什么非得分开：live 容器是"这一轮跑到哪了"的临时现场（只活在内存里、下一轮开头就被清，
   * 见 liveClear 的调用点）。发起人的那一轮早就跑完了 —— 图到的时候往里塞一份，
   * 只会在对话下面多挂一张缩略图：同一张图既当缩略图又当消息显示两遍，
   * 而且用户下一句话一说，缩略图那份就凭空消失（这一条看着像"图丢了"，最唬人）。
   */
  const flushIdleShots = (panelId: string, files: string[]) => {
    const p = store.panel(panelId);
    const unique = [...new Set(files)];
    if (!p || !unique.length) return;
    const note: ChatMessage = {
      id: W.newId('m'),
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      images: unique,
    };
    p.chat.push(note);
    store.save();
    toAllWindows('chat:message', { panelId, message: note });
  };

  setLiveSink({
    /**
     * 摆出 / 更新一个容器。**返回 false = 这一行已经作废**，调用方别再写、把泵停掉。
     *
     * 认主规则（这就是"死进程为什么会被卡进来"的正解）：
     *   · 老插件不带 runId → 照旧放行（不能因为加一道认主就把它们的进度块憋死）；
     *   · 带 runId、且这块面板此刻认的就是它 → 放行；
     *   · 带 runId、但这块面板已经收场（liveClear 把认主记录删了）→ **拒写**。
     *     插件每 2 秒的那一口心跳收到 false 就会自己 close()，那条"秒数一路涨到上千"的行
     *     从此不会再冒出来。
     */
    show(panelId, task) {
      if (!panelId || !task?.key) return false;
      // 认主：只有"这一轮还活着"才准写。三种情形要分清 —— 见 liveOwner 的注释。
      // 老插件不带 runId：直接放行（不能因为加了认主就把它们的进度块憋死）。
      if (task.runId && liveOwner.has(panelId) && liveOwner.get(panelId) !== task.runId) return false;
      const m = liveTasks.get(panelId) ?? new Map<string, LiveTask>();
      // 合并而不是整份替换：进度是**一次报一点**的（这回带 7/28，下回带预览图），
      // 后面的更新不该把 label 抹掉
      m.set(task.key, { ...(m.get(task.key) ?? {}), ...task, key: task.key } as LiveTask);
      liveTasks.set(panelId, m);
      livePush(panelId);
      return true;
    },
    /** 读：这一块面板眼下所有进行中的容器（插件侧靠它拿真实进度） */
    list(panelId) {
      return [...(liveTasks.get(panelId)?.values() ?? [])];
    },
    hide(panelId, key) {
      const m = liveTasks.get(panelId);
      if (!m) return;
      if (key) m.delete(key);
      else m.clear();
      livePush(panelId);
    },
    /**
     * 把一段视频挂进这一轮的回答里。
     *
     * 跟 image 同一个分流：有正在跑的一轮就挂到**那条助手消息**上（这一轮结束落盘，
     * 视频就留在对话里）；没有就现造一条消息 —— 派单交付送到一个已经跑完的面板，
     * 走的正是这一条。
     *
     * poster 是首帧封面的磁盘路径，供 VideoCard 在开始播放前显示。
     */
    video(panelId, file, poster) {
      const wsRoot = workspaceRoot() ?? process.cwd();
      const abs = path.isAbsolute(file) ? file : path.join(wsRoot, file);
      // 文件不在就当没这回事 —— 发一段播不了的视频比不发更糟
      if (!fs.existsSync(abs)) return;
      const cover = poster ? (path.isAbsolute(poster) ? poster : path.join(wsRoot, poster)) : '';
      const item: ChatVideo = { path: abs, ...(cover && fs.existsSync(cover) ? { poster: cover } : null) };

      const msg = running.get(panelId)?.msg;
      if (msg) {
        if (msg.videos?.some((v) => v.path === abs)) return;
        msg.videos = [...(msg.videos ?? []), item];
        // 同时在 live 容器里摆一份：这一轮还没定型，用户得先看得见（同 image）
        const shown = liveVideos.get(panelId) ?? [];
        if (!shown.some((v: ChatVideo) => v.path === abs)) {
          shown.push(item);
          liveVideos.set(panelId, shown);
        }
        livePush(panelId);
        return;
      }

      const p = store.panel(panelId);
      if (!p) return;
      const note: ChatMessage = {
        id: W.newId('m'),
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
        videos: [item],
      };
      p.chat.push(note);
      store.save();
      toAllWindows('chat:message', { panelId, message: note });
    },
    image(panelId, file) {
      const abs = path.isAbsolute(file) ? file : path.join(workspaceRoot() ?? process.cwd(), file);
      // 文件不在就当没这回事 —— 画一个必然是裂的图框比不画更糟
      if (!fs.existsSync(abs)) return;

      // ① 有正在跑的一轮：挂到**那条助手消息**上（这一轮结束它落盘，图就留在对话里了），
      //    同时在 live 容器里摆一份 —— 这一轮还没结束，消息还没定型，用户得先看得见。
      const msg = running.get(panelId)?.msg;
      if (msg) {
        if (msg.images?.includes(abs)) return;
        msg.images = [...(msg.images ?? []), abs];
        const shown = liveImages.get(panelId) ?? [];
        if (!shown.includes(abs)) {
          shown.push(abs);
          liveImages.set(panelId, shown);
        }
        livePush(panelId);
        return;
      }

      // ② 没有正在跑的一轮（交付送到一个已经跑完的面板）：只造消息，不碰 live 容器。
      //    同一批交付里的多张图攒到一起，合成一条消息。
      const pending = idleShots.get(panelId) ?? [];
      pending.push(abs);
      if (idleShots.has(panelId)) return;
      idleShots.set(panelId, pending);
      queueMicrotask(() => {
        idleShots.delete(panelId);
        flushIdleShots(panelId, pending);
      });
    },
  });

  /**
   * 谁在跑 —— 界面上那个「停止 / 发送」按钮的真源。
   *
   * 切标签时对话面板整个卸载重挂，"是否在跑"若只活在组件的 useState 里，
   * 换回来就变回"能发送"，其实这一轮还在主进程里跑着。状态记在这儿，一变就广播。
   */
  const setRunning = (panelId: string, ctrl: AbortController | null, msg?: ChatMessage, runId?: string) => {
    const changed = ctrl ? running.claim(panelId, { ctrl, msg: msg!, runId: msg!.id })
      : running.release(panelId, runId || '');
    if (!changed) return false;
    if (ctrl) restartBlockedOutboxes.delete(panelId);
    /*
     * ==落盘的 working 必须跟着这次 release 一起落地==。
     *
     * `panel.status = 'working'` 是开跑那一刻写下的，正常路径由收尾那句改成
     * done / confirm / error。可 doSend 里有几条**提前 return** 的路（比如「找不到
     * 那条消息」「面板已关闭」）不走那句，于是 status 会永久停在 working ——
     * 而侧栏拿它当"它还在跑"的依据，那颗蓝点就一直呼吸，其实早就没人干活了。
     *
     * 判据放在这里而不是逐条去补 status：running 表是"这一轮真在跑"的唯一真源
     * （见 7182 那一句），release 成功 = 这一轮确实结束了；这一刻还写着 working
     * 就说明没人给它收过尾，那就是"上一轮没走完" —— 跟开机读盘归一成同一个值。
     */
    if (!ctrl) {
      const panel = store.panel(panelId);
      if (panel && panel.status === 'working') {
        panel.status = 'error';
        store.save();
        refresh();
      }
    }
    /*
     * 广播里带上**这一轮的 runId**（就是助手那条消息的 id）。
     *
     * 为什么非带不可：界面要能说清「我点插话的时候，等的是哪一轮」。只报"在跑"
     * 的话，一会话换轮（A 结束、B 起来）它分不出来 —— 那正是插话串到 B 里去的缝。
     * 收尾时不带（就是空串），界面据此把"我知道的那一轮"清掉。
     */
    HOST.broadcast('chat:running', { panelId, running: Boolean(ctrl), runId: ctrl ? msg?.id ?? '' : '' });
    // 有请求在等"所有会话都结束"：这一下可能就是最后一条会话收工，去看一眼
    if (!ctrl) watchDefer();
    return true;
  };

  /**
   * 「等所有会话结束」这个选项的守候。
   *
   * 为什么不能就在 setRunning 里当场判一眼：一轮跑完的收尾里还排着"接力"——
   * 待发队列里下一条会紧接着开跑（见下面 doSend 结尾）。当场判的话，那一轮还没
   * 登记进 running，会被误判成"全都结束了"，重启正好把刚要开跑的那一轮掐掉。
   * 所以改成守着看一眼：**连着两次**看见没人跑才动手，中间只要有一轮起来就重新数。
   */
  let deferTimer: NodeJS.Timeout | null = null;
  let idleTicks = 0;

  /**
   * 重启之后那句等了很久的话，**交给重启后的新进程去发**。
   *
   * 为什么不能在原地 setTimeout 等：真重启会把旧进程整个收掉（Windows 上 taskkill /F），
   * 挂在旧进程里的定时器根本活不到那时候。所以这里只落一张纸条，
   * 新进程开机读到它、等界面接上再发（接线见下面的 bootResumeOutbox）。
   */
  const resumeFile = () => userDataPath('pending-resume.json');

  /** 动真格重启之前落一张纸条：告诉下一个进程"还有话没发出去" */
  const armResumeOutbox = () => {
    try {
      fs.writeFileSync(resumeFile(), JSON.stringify({ at: Date.now() }), 'utf8');
    } catch (e: any) {
      console.error('[重启接力] 纸条没写下：', e?.message ?? e);
    }
  };

  /**
   * 新进程开机时走一次：上次重启前是不是还压着话没说 —— 是就替它发出去。
   *
   * 两条约束：
   *   · 纸条**读了就删**：只认最近这一次重启，不能开一次软件就重放一遍旧队列。
   *   · 只认十分钟以内的纸条：隔夜、隔了好几轮再开机，那句话早就不合时宜了。
   */
  const resumeOutbox = () => {
    let armed = 0;
    try {
      if (!fs.existsSync(resumeFile())) return;
      const raw = JSON.parse(fs.readFileSync(resumeFile(), 'utf8')) as { at?: number };
      armed = Number(raw?.at) || 0;
      fs.unlinkSync(resumeFile());
    } catch {
      return;
    }
    if (!armed || Date.now() - armed > 10 * 60_000) return;
    // 等一拍再发：界面刚挂上，广播还没走完，这时候发出去那条才接得上
    setTimeout(() => {
      for (const p of Object.values(store.state.panels)) {
        if (!p || running.has(p.id)) continue;
        // 重启后的人工待发消息只接力给仍在布局中的面板。
        if (W.findPanel(store.state, p.id)) pumpOutbox(p.id);
      }
    }, 1200);
  };

  bootResumeOutbox = () => { tasks.recover(); resumeOutbox(); };

  const watchDefer = () => {
    if (deferTimer) return;
    idleTicks = 0;
    deferTimer = setInterval(() => {
      const armedEntries = [...pendingAsk.entries()].filter(([, ask]) => ask.armed);
      if (!armedEntries.length) {
        clearInterval(deferTimer!);
        deferTimer = null;
        return;
      }
      if (busyCount()) {
        idleTicks = 0;
        return;
      }
      idleTicks += 1;
      if (idleTicks < 2) return;
      clearInterval(deferTimer!);
      deferTimer = null;

      for (const [pid, ask] of armedEntries) {
        if (ask.then.tool !== 'restart_project') void runPending(pid, ask);
      }

      // 只合并仍有效的重启请求。排队期间被取消或替换的条目不能触发重启。
      const restartEntries = armedEntries.filter(([pid, ask]) =>
        ask.then.tool === 'restart_project' && pendingAsk.take(pid, ask));
      if (restartEntries.length > 0) {
        for (const [pid] of restartEntries) {
          toAllWindows('chat:ask', { panelId: pid, ask: null, restartArmed: false });
        }
        const [primaryPid, primaryAsk] = restartEntries[0];
        // 动真格之前先落纸条：新进程开机靠它把压着的话发出去（旧进程等不到那一刻）
        armResumeOutbox();
        void (async () => {
          // 用户选的是「等全部会话结束」—— 意图同样是真重启，同样带 force，
          // 不能到点了只刷个窗口（理由见 runPending 里那段说明）。
          const out = await runToolConfirmed(primaryAsk.then.tool, { ...(primaryAsk.then.args || {}), force: true }, {
            panelId: primaryPid,
            host: primaryAsk.host,
            kind: primaryAsk.kind,
          });
          for (const [pid, ask] of restartEntries) {
            const note: ChatMessage = {
              id: W.newId('m'),
              role: 'tool',
              content: `**${ask.confirm}**\n\n${out}`,
              createdAt: Date.now(),
            };
            store.panel(pid)?.chat.push(note);
          }
          store.flushNow();
          refresh();
          for (const [pid] of restartEntries) {
            const lastNote = store.panel(pid)?.chat.slice(-1)[0];
            if (lastNote) toAllWindows('chat:message', { panelId: pid, message: lastNote });
          }
        })();
      }
    }, 1000);
  };

  /**
   * 真的做那件事 —— 用户当场点头做，和"等所有会话结束"到点了做，走的是同一条。
   */
  const runPending = async (panelId: string, ask: PendingAsk) => {
    if (!pendingAsk.take(panelId, ask)) return;
    toAllWindows('chat:ask', { panelId, ask: null, restartArmed: isRestartArmed() });

    /*
     * 用户在界面确认后，restart_project 跳过仅重载窗口的优化。
     * 进程重启能清除原窗口重载无法触及的旧插件实例、定时器和模块缓存。
     * 只有 restart_project 接收这个参数。
     */
    const thenArgs =
      ask.then.tool === 'restart_project'
        ? { ...(ask.then.args || {}), force: true }
        : ask.then.args;
    const out = await runToolConfirmed(ask.then.tool, thenArgs, { panelId, host: ask.host, kind: ask.kind }).catch(error => {
      ask.finishMode?.(t('操作未完成。'));
      throw error;
    });
    ask.finishMode?.(out);
    /*
     * 换档不往对话里再塞一条：它是**这一轮中间**发生的事，结果已经作为工具回执
     * 交给模型了。再 push 一条 tool 消息会插在正流式输出的那条助手消息后面，
     * 历史顺序就乱了（对话里也会多出一条“提权到创造”的噪声）。
     * 重启、插件审批那些仍然要落一条 —— 它们发生在这一轮之后，用户得看得到。
     */
    if (ask.then.tool === 'set_panel_mode') {
      refresh();
      return;
    }
    // 结果先写进对话、**立刻落盘**：那个工具真要收掉这个进程的话，下一秒就没了
    const note: ChatMessage = {
      id: W.newId('m'),
      role: 'tool',
      content: `**${ask.confirm}**\n\n${out}`,
      createdAt: Date.now(),
    };
    store.panel(panelId)?.chat.push(note);
    store.flushNow();
    refresh();
    toAllWindows('chat:message', { panelId, message: note });
    // 用户当场点头那种重启：也一样要落纸条 —— 重启后新进程才接得上队列里那句话，
    // 只不过它马上就动手了，纸条是给它自己（下一份自己）留的。
    if (ask.then.tool === 'restart_project') armResumeOutbox();
  };

  const pumpOutbox = (panelId: string) => {
    if (running.has(panelId)) return;
    if (isRestartArmed()) {
      if (store.panel(panelId)?.outbox?.length) restartBlockedOutboxes.add(panelId);
      return;
    }
    restartBlockedOutboxes.delete(panelId);
    const item = outbox.next(panelId, workspaceRoot());
    if (!item) return;
    void doSend(panelId, item.text, item.images, { taskId: item.taskId, mentionOffset: item.mentionOffset }, outbox.isUserEntry(item))
      .catch((error: any) => console.error('[待发队列]', error?.message || error));
  };

  // 撤销重启只接续被重启闸门挡住的发送。正在执行的面板由本轮收尾接力。
  const resumeQueues = () => {
    if (isRestartArmed()) return;
    const blocked = [...restartBlockedOutboxes];
    restartBlockedOutboxes.clear();
    for (const panelId of blocked) pumpOutbox(panelId);
  };

  const persistQueueImages = (images?: string[]) =>
    (Array.isArray(images) ? images : []).map(keepShot).filter(Boolean);

  const enqueue = (panelId: string, text: string, images?: string[], opts?: { noKick?: boolean; userInitiated?: boolean; mentionOffset?: number; onAccepted?: () => void }) => {
    const panel = store.panel(panelId);
    if (!panel) return { ok: false, error: t('面板不存在') };
    const item = outbox.append(panel, text, persistQueueImages(images), {
      userInitiated: opts?.userInitiated,
      mentionOffset: mentionStart(String(text ?? ''), opts?.mentionOffset),
      onAccepted: opts?.onAccepted,
    });
    if (!opts?.noKick) pumpOutbox(panelId);
    return { ok: true, item };
  };

  const queueNote = (panelId: string, content: string) => {
    const note: ChatMessage = { id: W.newId('m'), role: 'tool', content, createdAt: Date.now() };
    store.panel(panelId)?.chat.push(note);
    store.save();
    refresh();
    toAllWindows('chat:message', { panelId, message: note });
  };

  const steerIn = (
    panelId: string, text: string, images?: string[], want?: string, clientId?: string,
    userInitiated = false, offset?: number, onAccepted?: () => void,
  ) => {
    if (steering.hasSeen(panelId, clientId)) {
      onAccepted?.();
      return { ok: true, duplicate: true };
    }
    const mentionOffset = mentionStart(String(text ?? ''), offset);
    const assigned = agentMentionTitles(text, mentionOffset);
    const hasAssignee = assigned.depts.length > 0 || assigned.presets.length > 0;
    // 原生插话只在选定轮次有效；远程点名请求保留直接入队的入口。
    if (userInitiated || !hasAssignee) {
      const target = steering.target(panelId, want);
      if (!target.ok) return target;
    }
    if (hasAssignee) {
      const queued = enqueue(panelId, text, images, {
        noKick: true, userInitiated, mentionOffset,
        onAccepted: () => {
          steering.remember(panelId, clientId);
          onAccepted?.();
        },
      });
      if (!queued.ok) return queued;
      queueNote(panelId, t('**这句话点了名，所以没有插进这一轮**：它已经排进待发队列，这一轮跑完就交给 @ 到的那一路（替当前会话办那件事是没有意义的）。'));
      return { ok: true, queued: true };
    }
    return steering.push(panelId, text, persistQueueImages(images), { want, clientId, mentionOffset, onAccepted });
  };

  const settleSteering = (panelId: string) => {
    const items = steering.take(panelId);
    for (const item of items) {
      enqueue(panelId, item.text, item.images, {
        noKick: true, userInitiated: steering.isUserEntry(item), mentionOffset: item.mentionOffset,
      });
    }
    return items;
  };

  const finishTurnTail = (panelId: string, opts?: { failed?: boolean }) => {
    const remaining = settleSteering(panelId).filter((item) => !item.system);
    if (remaining.length) {
      queueNote(panelId, `**你插的话已经接回队列了**（那一轮没来得及读它）：${remaining.map((item) => `「${item.text.slice(0, 80)}」`).join('、')}`
        + '\n\n它现在是「待发」那一条 —— 正常收场的话紧接着就发出去；要是这一轮是被按停或出错收的，就排在那儿等下一轮，不用重新打。');
    }
    // 正常结算的接力在本轮释放执行权之后读取队首。
    if (!opts?.failed) queueMicrotask(() => pumpOutbox(panelId));
  };

  const promoteQueue = (panelId: string, id: string, want?: string, native = false) => {
    const run = running.get(panelId);
    const promoted = outbox.takeForPromotion(panelId, id, run?.runId, want);
    if (!promoted.ok) return promoted;
    const { item, index } = promoted;
    const userInitiated = native && outbox.isUserEntry(item);
    if (run) {
      const result = steering.push(panelId, item.text, item.images, { want, userInitiated, mentionOffset: item.mentionOffset });
      if (!result.ok) outbox.restore(panelId, item, index);
      return result;
    }
    void doSend(panelId, item.text, item.images, { mentionOffset: item.mentionOffset }, userInitiated).catch((error: any) => {
      console.error('[插队] 立刻发送失败：', error?.message ?? error);
      outbox.restore(panelId, item, index);
    });
    return { ok: true };
  };

  // ---------------------------------------------------------- 技能与插件

  ipcMain.handle('ext:panels', (_e, force?: boolean) => pluginPanelList(force === true));
  ipcMain.handle('ext:list', () => {
    return {
      skills: scanSkills(store.disabledSkills()),
      plugins: loadPlugins(store.disabledPlugins()).info,
      skillsDir: skillsDir(),
      /** 一共扫了哪几个技能根（设置面板要显示这个 —— 技能不再只来自软件目录） */
      skillsDirs: skillRoots().map((r) => ({ path: r.path, source: r.source, exists: fs.existsSync(r.path) })),
      pluginsDir: pluginsDir(),
      workspacePluginsDir: workspaceRoot() ? path.join(workspaceRoot(), '.ensoul', 'plugins') : '',
      userPluginsDir: userDataPath('.ensoul', 'plugins'),
    };
  });

  ipcMain.handle('ext:toggle', (_e, kind: 'skill' | 'plugin', name: string, on: boolean) => {
    store.setDisabled(kind, name, on);
    return { skills: scanSkills(store.disabledSkills()), plugins: loadPlugins(store.disabledPlugins()).info };
  });

  /**
   * 改一个插件参数 —— 设置面板里那些控件走这儿（助手走 plugin_params 工具，
   * 最后也落到同一个 setPluginParam）。value 传 null = 恢复默认。
   *
   * 改完把整份插件清单回过去：界面上要立刻显示新值，也得看看有没有插件因此出错。
   */
  ipcMain.handle('ext:setParam', (_e, plugin: string, key: string, value: unknown) => {
    const r = setPluginParam(String(plugin || ''), String(key || ''), value ?? null);
    return { plugins: loadPlugins(store.disabledPlugins()).info, error: r.ok ? undefined : r.error };
  });

  /**
   * 装 .ensoulpack 第一趟：**只看不写** —— 把要落哪些文件算出来给用户过目。
   *
   * 为什么要有这一趟：规范 §6 要求先弹清单再落盘（说清这个包会写哪些文件），
   * 而清单只有懂包格式的那一侧算得出来 —— 渲染层现在不碰 zip 了。
   * 两趟走同一个 planPluginPack：看的和写的必然是同一批文件，不会各说各的。
   */
  ipcMain.handle('ext:inspectPack', (_e, bytes: ArrayBuffer, scope: ExtensionInstallScope = 'user') => {
    try {
      const plan = planPluginPack(Buffer.from(bytes), {
        curVersion: appVersion(),
        installedPlugins: loadPlugins(store.disabledPlugins()).info.map((p) => p.name),
      });
      return { ok: true, id: plan.id, name: plan.name, version: plan.version, dir: pluginInstallDirectory(plan, workspaceRoot(), scope), files: plan.files.map((f) => f.rel) };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  });

  /**
   * 装 .ensoulpack 第二趟：**这一条才写盘**。
   *
   * 从前这条链整个跑在渲染层：那里没有 require / zlib（窗口是 sandbox +
   * contextIsolation，vite 又把 require 原样搬进产物），于是"设置 → 安装扩展包"
   * 一点就报 require is not defined —— ==导出的包装不回来==。
   * 现在解析在主进程，渲染层只把选到的字节递上来。
   *
   * 先算计划再落盘，顺序不能反：计划那一步把 id 与**每一个条目名**都夹住了
   * （不许 ..、不许绝对路径、不许盘符），任何一条不过就整包拒绝，一个字节都不落地。
   * 从前这两样都原样拼进路径，实测 ../../../src/main/index.ts 能覆盖到开源源码。
   */
  ipcMain.handle('ext:installPack', (_e, bytes: ArrayBuffer, scope: ExtensionInstallScope = 'user') => {
    let plan;
    try {
      plan = planPluginPack(Buffer.from(bytes), {
        curVersion: appVersion(),
        installedPlugins: loadPlugins(store.disabledPlugins()).info.map((p) => p.name),
      });
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
    let directory: string;
    try {
      directory = installPluginFiles(plan, workspaceRoot(), scope);
    } catch (e: any) {
      return { ok: false, error: t('写文件失败：') + String(e?.message ?? e) };
    }
    refresh();
    return { ok: true, id: plan.id, name: plan.name, dir: directory };
  });

  /**
   * 设置里的**插件分区**：导航（有哪些页）+ 内容（某一页此刻长什么样）+ 动作。
   *
   * 为什么要这一组：有些东西既不是面板也不是工具，而是**一份要在设置里看得见的名单**
   * （AI 员工的编制就是）。插件跑在主进程、画不了界面，所以照 status 那一套来：
   * 插件交一行行数据（含每行的按钮），核心画；用户点按钮时核心把动作递回插件。
   * 函数不过 IPC —— 界面拿到的是当下一刻那份数据，不拿着插件的取数函数到处跑。
   */
  ipcMain.handle('ext:sections', () => settingsSections());
  // 获取系统物理与虚拟音频输入设备（麦克风）
  ipcMain.handle('system:audio-inputs', async () => {
    try {
      if (process.platform === 'win32') {
        const { exec } = await import('child_process');
        return await new Promise((resolve) => {
          const psCmd = 'powershell -NoProfile -Command "Get-CimInstance Win32_SoundDevice | Select-Object Name, Status, DeviceID | ConvertTo-Json"';
          exec(psCmd, { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
            if (err || !stdout) return resolve([]);
            try {
              let parsed = JSON.parse(stdout);
              if (!Array.isArray(parsed)) parsed = [parsed];
              const list = parsed
                .filter((d: any) => d && d.Name && d.Status === 'OK')
                .map((d: any) => ({
                  value: d.Name,
                  label: d.Name
                }));
              resolve(list);
            } catch {
              resolve([]);
            }
          });
        });
      }
      return [];
    } catch {
      return [];
    }
  });


  registerEnvironmentIpc(ipcMain, {
    host: HOST,
    workspaceRoot,
    dataDirectory: () => userDataPath(''),
  });

  ipcMain.handle('ext:section', (_e, plugin: string, id: string) => settingsSectionView(plugin, id));
  ipcMain.handle('ext:mountedSection', (_e, plugin: string, id: string, query?: string) => mountedSettingsSectionView(plugin, id, query));

  /** 分区里点了个按钮：插件干活，回来的是新内容 + 一句回执（一起给，省一趟） */
  ipcMain.handle('ext:sectionAction', async (_e, plugin: string, id: string, actionId: string, rowId: string) => {
    const r = await runSettingsAction(plugin, id, actionId, rowId);
    // 动作多半改了面板/布局（叫到岗、摆到布局就是），顺手把工作区广播一遍
    refresh();
    const view = await settingsSectionView(plugin, id);
    return { ...r, view };
  });

  /** 看一眼技能正文（设置面板里点开就能读，不用去文件夹里找） */
  // Settings can preview a disabled skill before enabling it. Agent lookup uses the panel's enabled list.
  ipcMain.handle('ext:readSkill', (_e, name: string) => readSkill(name));

  /**
   * 看图的两个动作：**交给系统**去开。
   *
   * 为什么要住在核心里、而且是主进程：渲染进程没有 Node 能力，
   * `shell.openPath` / `showItemInFolder` 只有主进程有。
   * 界面那边只报"用户点了哪张图、点了哪个动作"，路径原样带过来 ——
   * 能不能开是系统的事，不在这里猜（开不了它会回一段错误文本）。
   */
  /*
   * 产物右键菜单通过宿主调用系统打开方式、剪贴板和另存为对话框。
   * 真正动手的都在宿主层（见 host.ts / host-electron.ts），这里只是转发。
   *
   * 全部返回**错误说明**（空串 = 成功），跟 HOST.openPath 一个口径 ——
   * 界面那边照原样把非空的那句话显示/复制出来，不在这里翻译成人话。
   */
  ipcMain.handle('shell:openWith', (_e, p: string) => HOST.openWith(String(p || '')));
  ipcMain.handle('shell:copyImage', (_e, p: string) => HOST.copyImageToClipboard(String(p || '')));
  /** 另存为：让用户挑个落点，把这份产物**拷**一份过去（原文件一个字不动） */
  ipcMain.handle('shell:saveCopy', async (_e, p: string) => {
    const abs = String(p || '');
    if (!abs) return { ok: false, error: t('没有给文件路径') };
    if (!fs.existsSync(abs)) return { ok: false, error: t('这个文件已经不在了：{p}', { p: abs }) };
    const ext = (abs.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    const r = await HOST.pickSaveFile({
      title: t('把这份产物另存为'),
      defaultPath: path.basename(abs),
      ...(ext ? { filters: [{ name: `${ext.toUpperCase()} 文件`, extensions: [ext] }] } : {}),
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.copyFileSync(abs, r.filePath);
      return { ok: true, path: r.filePath };
    } catch (e: any) {
      return { ok: false, error: t('写不进去：{e}', { e: e?.message ?? String(e) }) };
    }
  });
  ipcMain.handle('shell:openFile', (_e, p: string) => HOST.openPath(String(p || '')));
  ipcMain.handle('shell:revealFile', (_e, p: string) => {
    HOST.revealInFolder(String(p || ''));
    return '';
  });

  ipcMain.handle('ext:reveal', async (_e, which: 'skills' | 'plugins' | 'workspace-skills' | 'workspace-plugins') => {
    const dir =
      which === 'skills'
        ? skillsDir()
        : which === 'plugins'
          ? pluginsDir()
          : path.join(workspaceRoot(), '.ensoul', which === 'workspace-skills' ? 'skills' : 'plugins');
    // 目录还不存在时先建出来：空目录也能打开，比"打不开"好解释
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 建不出来就直接打开父目录，openPath 会给出错误 */
    }
    return HOST.openPath(dir);
  });

  /**
   * 插件请用户点头时走这儿：**不执行**，只把请求摆到界面上等用户按。
   *
   * 插件不用认识界面，核心也不用认识插件 —— 中间只有这一份 AskSpec（见 plugins.ts）。
   */
  const raiseAsk = (spec: AskSpec, finishMode?: (out: string) => void) => {
    const panel = store.panel(spec.panelId);
    if (!panel) return;
    const isRestart = spec.then?.tool === 'restart_project';
    // 若当前已处于全局挂起重启中，后续重启请求直接同步为 armed，避免多面板或多轮重复弹出待确认框
    const alreadyRestartArmed = isRestart && isRestartArmed();
    const autoMs = Number(spec.autoAcceptMs) > 0 ? Number(spec.autoAcceptMs) : 0;
    const autoDeadline = autoMs ? Date.now() + autoMs : undefined;
    const ask: PendingAsk = {
      host: store.hostKeyOf(spec.panelId),
      kind: panel.kind,
      text: spec.text,
      confirm: spec.confirm || t('确认'),
      cancel: spec.cancel || t('先不'),
      defer: spec.defer ? String(spec.defer.label || t('等所有会话结束')) : undefined,
      questions: Array.isArray(spec.questions) && spec.questions.length ? spec.questions : undefined,
      live: Boolean(spec.live),
      ...(autoDeadline ? { autoAcceptMs: autoMs, autoDeadline } : {}),
      then: { tool: spec.then.tool, args: spec.then.args },
      armed: alreadyRestartArmed ? true : undefined,
      finishMode,
    };
    const previous = pendingAsk.put(spec.panelId, ask, () => {
      void runPending(spec.panelId, ask).catch((e: any) => {
        console.error('[换档自动接受] 没落成：', e?.message ?? e);
      });
    });
    previous?.finishMode?.(t('换档申请已作废。'));
    toAllWindows('chat:ask', {
      panelId: spec.panelId,
      ask: askView(ask),
      restartArmed: isRestartArmed(),
    });
    refresh();
    return ask;
  };
  setAskHandler(raiseAsk);

  /**
   * 换档申请（`request_mode` 的实现）—— 模型想上一步时走这里。
   *
   * 规则只在这一处：
   *   · 一次只能上**一格**（问答 0 → 执行 1 → 自主 2 → 创造 3）；跳级一律拒，
   *     并列清楚“先到哪一档”——否则模型会习惯性直接要创造，用户就失去了分段的判断点；
   *   · 已经是那一档、或者是往下走（降权）—— 都不用申请，直接告诉它自己改就行；
   *   · 真正落档只能由**用户点**：这里只摆一张卡片，模型原地等。
   *
   * 为什么不开第三个按钮（“等所有会话结束”）：换档没有“未来某个时机”这回事 ——
   * 它要么现在生效、要么不生效。多一个按钮只会让人多猜一次。
   */
  const requestMode = (panelId: string, target: PanelMode, reason: string, cost: string, signal?: AbortSignal): Promise<string> => {
    const panel = store.panel(panelId);
    if (!panel) return Promise.resolve(t('找不到那块面板（它是关掉的？）。'));
    const cur = store.panelMode(panelId);
    const curTier = MODE_TIER[cur] ?? 2;
    const wantTier = MODE_TIER[target];
    if (wantTier === undefined)
      return Promise.resolve(t('没有这一档：{m}。可选的是 chat（问答）/ exec（执行）/ auto（自主）/ create（创造）。', { m: target || '（空）' }));
    if (target === cur) return Promise.resolve(t('已经就在「{m}」这一档了，不用申请。', { m: MODE_NAME[cur] }));
    if (wantTier < curTier) {
      /*
       * 权限降低直接生效，避免中断当前任务。通过回复向用户告知变更。
       */
      store.setPanelMode(panelId, target);
      refresh();
      return Promise.resolve(t('不用申请，已经降到「{m}」（第 {tier} 档）—— 接下来按这一档的边界干，并在正文里说一句“已降回”。', {
        m: MODE_NAME[target], tier: String(wantTier),
      }));
    }
    if (wantTier !== curTier + 1) {
      const step = (Object.keys(MODE_TIER) as PanelMode[]).find((m) => MODE_TIER[m] === curTier + 1) ?? 'auto';
      return Promise.resolve(t('**不能跳级**：现在是「{now}」（第 {tier} 档），一次只能上到「{step}」（第 {next} 档）。先申请它，办完了再往上申下一格。', {
        now: MODE_NAME[cur], tier: String(curTier), step: MODE_NAME[step], next: String(curTier + 1),
      }));
    }
    // reason / cost 不再强制、也不上卡片：它们只进动作记录（回看历史时知道当时为何申的）。
    /*
     * 同一件事被拒两次就别再问了。
     *
     * 为什么要计数：模型撞到硬边界后最常见的反应是“再申请一次试试”，
     * 而同一个目标被拒两回基本就是用户已经表明了态度 —— 第三次还摆卡片，
     * 那是拿打扰当策略。计数只活在内存里（进程重启就清零），不影响权限本身。
     */
    const denied = modeDenials.get(panelId)?.get(target) ?? 0;
    if (denied >= 2)
      return Promise.resolve(t('「{m}」已经被拒过两次了 —— 这轮别再申请。按现在这一档把能做的做到位，或者停下来把卡点告诉用户。', { m: MODE_NAME[target] }));

    return new Promise<string>((settle) => {
      let ask: PendingAsk | undefined;
      let settled = false;
      const done = (out: string) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        settle(out);
      };
      const aborted = () => done(t('这一轮停了 —— 换档申请已作废。'));
      const onAbort = () => {
        if (ask && pendingAsk.take(panelId, ask)) {
          toAllWindows('chat:ask', { panelId, ask: null, restartArmed: isRestartArmed() });
          refresh();
        }
        aborted();
      };
      if (signal?.aborted) return aborted();
      signal?.addEventListener('abort', onAbort, { once: true });
      ask = raiseAsk({
        panelId,
        // 卡片一句话、两个按钮：谁想干什么 + 接受/拒绝。
        // 卡片显示目标权限的名称，省略内部等级编号。
        // reason / cost 仍然只进动作记录，不上卡片。
        text: t('它想将权限调整到「{m}」以继续后续的工作。', { m: MODE_NAME[target] }),
        confirm: t('接受'),
        cancel: t('拒绝'),
        live: true,
        // 权限申请卡片在 120 秒后自动接受。
        // 上面那段 MODE_ASK_AUTO_MS 的注释写了为什么只有它敢这么办。
        autoAcceptMs: MODE_ASK_AUTO_MS,
        then: { tool: 'set_panel_mode', args: { panelId, mode: target } },
      }, done);
      if (!ask) done(t('找不到那块面板（它是关掉的？）。'));
    });
  };

  // 模型那次调用被按停时，也得把挂着的那次申请解开 —— requestMode 自己的 onAbort 负责那一条，
  // 这里不再重复装 setAskHandler（上面已经装过一次）。

  /**
   * 界面输入与插件发送共用对话流程、权限和历史压缩。
   */
  const doSend = async (
    panelId: string,
    text: string,
    images?: string[],
    opts?: {
      silent?: boolean;
      signal?: AbortSignal;
      taskId?: string;
      mentionOffset?: number;
      onAccepted?: () => void;
      /**
       * 这是「从这个消息处重跑」：先把历史截到**这一条之前**，再照常发。
       *
       * 为什么不做成「先截好、再调一个普通 send」：那样「能不能发」和「截历史」
       * 就分在两处了 —— 前者在主进程里判（还在跑、面板没了都发不出去），
       * 而截断是一旦做了就磨不掉的。放在同一条路上，顺序就是天然的：
       * 守卫先过（发不出去就根本没截），过了才截。
       */
      editOf?: { msgId: string };
    },
    userInitiated = false,
  ) => {
    if (opts?.signal?.aborted) return { ok: false, error: t('这一轮已停止') };
    if (running.has(panelId)) return { ok: false, error: t('面板仍在执行或收尾，请使用排队或插话') };
    let panel = store.panel(panelId);
    if (!panel) {
      if (outbox.reopen(panelId, workspaceRoot())) {
        refresh();
        panel = store.panel(panelId);
      }
    }
    if (!panel) return { ok: false, error: t('面板不存在') };
    /*
     * 保底：对话必须是数组。
     *
     * 缺了这一格，下面 `panel.chat.push(userMsg)` 会抛
     * `Cannot read properties of undefined (reading 'push')`，而它被外层 catch 接住、
     * 当成一句 {ok:false,error} 还给界面 —— 用户看到的是“发不出去 + 一行红字”，
     * 完全看不出是存档缺了一格（真发生过，见 store.ts 的 completePanel）。
     */
    if (!Array.isArray(panel.chat)) panel.chat = [];
    // 上一轮要是在半路被进程收掉，先把它的步级流水折回来再开新的一轮
    if (reconcileTurnTools(panelId)) refresh();

    const assistantId = W.newId('m');
    const assistant: ChatMessage = { id: assistantId, role: 'assistant', content: '', createdAt: Date.now(), streaming: true };
    const ctrl = new AbortController();
    const abortFromParent = () => ctrl.abort(opts?.signal?.reason);
    opts?.signal?.addEventListener('abort', abortFromParent, { once: true });
    if (!setRunning(panelId, ctrl, assistant)) return { ok: false, error: t('面板正在执行') };
    let taskOutcome: { ok: boolean; content?: string; error?: string } | undefined;
    const outcome = <T extends { ok: boolean; content?: string; error?: string }>(result: T): T => { taskOutcome = result; return result; };
    try {
    if (opts?.taskId && !tasks.begin(opts.taskId, assistantId, ctrl)) return outcome({ ok: false, error: '任务已经结束或不可执行' });

    // 每条消息开始前重新扫技能、重新加载插件：上一条消息里刚写好的技能或插件，
    // 下一条消息立刻可用。不这么做，"自我进化"就得重启一次才算数。
    // （插件实例是留住的，这里只做一次 stat —— 改过的才重装，没改的接着用。）
    const disabledSkills = store.disabledSkills();
    const extensions = loadPlugins(store.disabledPlugins());
    const host = store.hostKeyOf(panelId);
    const ctx: ToolContext = { panelId, host, kind: panel.kind, runId: assistantId, taskId: opts?.taskId, signal: ctrl.signal };
    setExtensions({
      tools: extensions.tools,
      kitDefinitions: registeredKitDefinitions,
      beforeWrite: extensions.beforeWrite,
      beforeTool: extensions.beforeTool,
      afterTool: extensions.afterTool,
      fileWrite: extensions.fileWrite,
      disabledSkills,
      layout: () => describeLayout(store.state),
      // 组件声明 / 撤销 / 克隆 —— 由模型用 component_declare / component_remove / component_clone 调
      components: {
        declare: (panelId, name) => {
          const id = String(panelId || '');
          const p = store.panel(id);
          if (!p) {
            const all = Object.values(store.state.panels);
            return `找不到那块面板${id ? `（${id}）` : ''} —— 现在开着的有：`
              + (all.length ? all.map((x) => `${x.title}（${x.kind} · ${x.id}）`).join('、') : t('（一块也没有）'));
          }
          const c = store.declareComponent(id, name);
          if (!c) return t('声明没写下来（存档失败），面板原样没动。');
          refresh();
          return `已把「${p.title}」声明为组件「${c.component}」 —— 从现在起它被永久保存：`
            + `关不关都在 设置 → 组件 里，只有在那儿点删除才会没。`
            + `顶上那条收纳区**没有**多出东西（声明 ≠ 钉住）：想挂上去就把面板拖进那一段，`
            + `或者跟用户说一句"收进收纳区"。`
            + `要撤回声明：component_remove({"key":"${c.component}"})。`;
        },
        clone: (id) => {
          const src = store.componentRefs().find((c) => c.id === String(id || ''));
          const p = store.cloneComponent(String(id || ''));
          if (!p) return `克隆不了${id ? `（${id}）` : ''}：找不到这条组件的本体。`;
          refresh();
          return `已照「${src?.component || src?.name || p.title}」克隆出一块新的（${p.title} · ${p.id}），`
            + `已经开在布局里了 —— 两份从此各聊各的，改一边不动另一边。`;
        },
        remove: (key) => {
          const list = store.componentRefs();
          const k = String(key || '').trim();
          const low = k.toLowerCase();
          const hit =
            list.find((c) => c.id === k) ||
            list.find((c) => (c.component || '') === k) ||
            list.find((c) => c.name === k) ||
            (k ? list.find((c) => (c.component || '').toLowerCase().includes(low)) : undefined);
          if (!hit) {
            return `没有这个组件${k ? `（${k}）` : ''}。现在有的是：`
              + (list.length ? list.map((c) => `${c.component || c.name}（${c.kind}）`).join('、') : t('（一个也没有）'));
          }
          const stillOpen = !!store.panel(hit.id);
          store.removeComponent(hit.id);
          refresh();
          return `已撤销组件「${hit.component || hit.name}」`
            + (stillOpen ? t('（面板还开着，只是不再是组件了）') : t('（那份记录一起删了）'));
        },
      },
      // 档位：真源始终是 store 的 Panel.mode，agent 只是问一句
      // **按传进来的那块面板查** —— 不能捕获本轮的 panelId：setExtensions 是全局的，
      // 两块面板同时跑时会被后一轮覆盖，张冠李戴的后果是权限串味。
      modeOf: (id: string) => store.panelMode(String(id || panelId)),
      // 提权申请：摆一张卡片、等用户点，拿到结果才把话交回给正卡着的模型
      requestMode: (pid, target, reason, cost, signal) => requestMode(pid, target, reason, cost, signal),
      // 本轮参考件在下方组装后，才接好重算入口。
      refreshTurn: (pid) => refreshTurnNow(pid),
      // 内部收尾件：只有“用户点了”那条路会走到它（agent 的门禁会把模型直接调它挡回去）
      setPanelMode: (pid, target) => {
        store.setPanelMode(pid, target);
        refresh();
        return t('已换到「{m}」（第 {tier} 档）。这一轮按新档位接着干。', {
          m: MODE_NAME[target] ?? target,
          tier: String(MODE_TIER[target] ?? ''),
        });
      },
    });

    const emit = (channel: string, payload: any) => HOST.broadcast(channel, payload);

    // 记录用户本轮发话瞬间的面板状态快照（回退时精确恢复到用户输入会话时的状态）
    const turnSnapshot: PanelRevision = {
      at: Date.now(),
      kind: panel.kind,
      title: panel.title,
      look: JSON.parse(JSON.stringify(panel.look || {})),
      spec: JSON.parse(JSON.stringify(panel.spec || {})),
      note: (text || '').trim().slice(0, 30) || t('用户发话'),
    };

    // 图先落盘，消息里只留路径。
    // **两种都能收**：界面粘进来的图是 data URL；从待发队列接力过来的那条，
    // 图在排队那一刻就已经落过盘了，给的是路径（再当 data URL 存一遍会全丢）。
    const shots = (Array.isArray(images) ? images : []).map(keepShot).filter(Boolean);
    const userMsg: ChatMessage = {
      id: W.newId('m'),
      role: 'user',
      content: text,
      createdAt: Date.now(),
      images: shots.length ? shots : undefined,
      // 插件注入的机器触发语：**照进历史、不上屏**（见 ChatMessage.silent）。
      // 不 push 进 chat 是不行的 —— 模型下一轮回头就看不明白自己刚才为什么动起来。
      silent: opts && opts.silent ? true : undefined,
    };
    const mentions = resolveMentions(text, opts?.mentionOffset);
    if (mentions.start) userMsg.mentionOffset = mentions.start;
    if (mentions.panelIds.length) userMsg.mentions = mentions.panelIds;
    if (mentions.assignees.length) userMsg.assignees = mentions.assignees;

    // 点点转蓝：这一轮开始了。必须在这里就广播 —— 等跑完再改，
    // 用户盯着的那个点整轮都是灰的，等于没做。
    panel.status = 'working';
    // 上一轮要是留下个没收拾干净的容器，新的一轮从干净的开始
    liveClear(panelId);
    /*
     * 认主：这一轮（assistantId）从现在起**独占**这块面板的 live 通道。
     *
     * 必须写在 liveClear **之后** —— 那一句会把上一轮的认主记成"已作废"（null）。
     * 从这一刻起，插件那条每 2 秒的心跳只要带的不是这个 id（上一轮遗留的泵），
     * 核心一律拒写，它收到 false 自己收线。少这一句，那个死泵就能一直往界面上贴。
     *
     * 老插件不写 runId（task 上没有这个字段）：show 里 `task.runId &&` 那个条件会把它们
     * 直接放行，进度块照旧能用。
     */
    liveOwner.set(panelId, assistantId);
    /**
     * 上一轮要是还有没领走的插话，到这儿**收进队列**，而不是抹掉。
     *
     * 以前这里是 delete —— 中止之后再发一句新话，那句插话就被无声吃掉，
     * 连「没能送进去」的回执都没有。现在走收摊那条统一的路：重投、不催。
     *
     * 为什么不直接塞进这一轮的上下文：它针对的是上一轮那一次跑动，糊到这一轮
     * 脸上就是答非所问。当一句新的请求排在队里，语义才是对的。
     */
    settleSteering(panelId);
    /**
     * **从某一句重跑**：先把历史截到被改的那一条**之前**。
     *
     * 不截这一步，所谓「编辑」就只是往对话末尾又追加了一条 —— 旧问题配着旧答案
     * 都还在上下文里，模型自然接着旧答案走。那就是重发，不是编辑。
     *
     * 截断点之前一个字不动（包括那些 silent 的上下文注入）；截掉的那整段真的
     * 不存在了 —— 包括那条用户消息本身（新的一句马上就在这个位置接上），
     * 以及它之后所有助手回答与工具记录。
     *
     * 截在 push 之前是有讲究的：截完如果这一轮开不了（模型没配、斜杠命令报错），
     * 用户会看到对话少了一截却没得到新回答 —— 比旧行为「什么都没变」更让人摸不着头脑。
     * 所以截完立刻落盘、立刻广播 chat:reset，界面在下一帧就看到真实状态。
     */
    if (opts?.editOf) {
      const cut = panel.chat.findIndex((m) => m.id === opts.editOf!.msgId);
      if (cut < 0) {
        // 这条也要收尾：上面 settleSteering 已经把盒子里的话重投进队列了，
        // 这里直接 return 的话它们会一直躺在队列里等下一轮（用户按过一次就没回音了）。
        finishTurnTail(panelId, { failed: true });
        return outcome({ ok: false, error: t('找不到那条消息（它可能已经被清掉了）') });
      }
      panel.chat.splice(cut);
      /*
       * 压缩水位跟着回退 —— 否则它们指向已经不存在的位置：
       *   · upTo 比截断点靠后 → 新历史会从中间开始被当成「已经压过」，模型凭空少一截；
       *   · prunedUpTo 同理，会让新消息一进来就被投影掉。
       */
      if (panel.compact) {
        if (panel.compact.upTo > cut) panel.compact.upTo = cut;
        if ((panel.compact.prunedUpTo ?? 0) > cut) panel.compact.prunedUpTo = cut;
      }
      /*
       * 告诉界面：正文整个换了。
       *
       * 不广播这一下，渲染层手上那份 hydrate 过的正文（useWorkspace 把 chat 保在
       * cache 里，广播回来时用旧的盖回去）会百无一失地盖掉这次截断 ——
       * 用户看到的还是旧的一整段，以为「改了也没用」。
       */
      emit('chat:reset', { panelId });
    }
    panel.chat.push(userMsg);
    opts?.onAccepted?.();
    store.save();
    emit('chat:message', { panelId, message: userMsg });
    // 截过就必须让界面丢掉本地那份正文重拉 —— 广播里的摘要版盖不掉已经补好的正文
    if (opts?.editOf) emit('chat:reset', { panelId });
    refresh();

    /**
     * 出错的标记（和 Message.tsx 里"默认摊开"的那几条同源）：失败的步骤要让人一眼看见。
     * 命令和工具共用同一套判据。
     */
    const BAD_STEP =
      /工具执行失败|没有这个工具|没能启动|没停下来|构建没过|构建起不来|没有执行|（退出码 [1-9]|not recognized|No such file/;

    /**
     * 斜杠命令（/xxx）：**主进程直接执行，命中就到此为止 —— 模型一个字都不说**。
     *
     * 为什么不让模型插一脚：结果本来就是硬查出来的，再交给模型复述一遍，等于给一个
     * 确定性的结果加一层会出错的转述，还照样按整段上下文烧钱（这块面板已经 89 条对话）。
     * 命中 /xxx 就该跟敲一下本地指令是一回事。认不出的 /xxx 不拦，照常当普通消息发。
     */
    const slashHit = /^\/([\w\u4e00-\u9fa5-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const slashCmd = slashHit ? extensions.commands.find((c) => c.id === slashHit[1]) : undefined;
    if (slashHit && slashCmd) {
      const argStr = (slashHit[2] || '').trim();
      let out: string;
      try {
        out = String((await slashCmd.handler(argStr, ctx)) ?? '');
        ctrl.signal.throwIfAborted();
      } catch (e: any) {
        out = `命令没有执行：${e?.message ?? e}`;
      }
      const firstLine = (out.split('\n').find((l) => l.trim()) ?? '').trim();
      const now = Date.now();
      const note: ChatMessage = {
        id: W.newId('m'),
        role: 'tool',
        content: `**/${slashCmd.id}${argStr ? ` ${argStr}` : ''}**\n\n\`\`\`\n${out.slice(0, 3000)}\n\`\`\``,
        createdAt: now,
      };
      if (slashCmd.id === 'new') {
        panel.createdAt = now;
        panel.updatedAt = now;
        (panel as any).newSessionAt = now;
      }
      panel.chat.push(note);
      // 点点要落地：命令报错了标红，正常跑完标绿
      const failed = ctrl.signal.aborted || BAD_STEP.test(firstLine);
      panel.status = failed ? 'error' : 'done';
      store.save();
      emit('chat:message', { panelId, message: note });
      refresh();
      /*
       * 命令这条出口也要收尾 —— 这里以前直接 return，把收摊 + 接力整段绕过去了。
       *
       * 后果是用户最容易碰上的那一个：/compress 要跑几秒到几十秒，面板一直占着
       * running，用户在这期间插的话（Ctrl+回车）顺利进了 steerBox、界面也挂着
       * 「插话中」，可压缩一结束这条路径就 return 了 —— 盒子里那句没人领、也不重投，
       * 队列里排着的下一条也不接力。表现就是「/compress 期间插的话，压缩结束后不会被发送」。
       * 走 finishTurnTail：和「整轮跑完」同一个收尾，插话重投、正常收场就接力。
       * 命令被按停（ctrl.signal.aborted）算失败：重投但不接力，用户按的停止得算数。
       */
      finishTurnTail(panelId, { failed });
      return outcome({ ok: !failed, content: out, error: ctrl.signal.aborted ? t('这一轮已停止') : undefined });
    }

    /*
     * `@` 点到了人 —— **这句话由那一头接，这块面板不再跑一轮**。
     *
     * 判据放在这里（push 完用户消息、模型还没开始跑）而不是"给当前模型加一段指令"：
     * 用户点明了收件人，"要不要派、派给谁"根本没有判断可做，让当前模型再答一遍
     * 只会出现"嘴上答应、单没派出"，还白花一整轮上下文。真正的动作在这里直接做。
     *
     * 放在斜杠命令之后：`/xxx` 是本地指令，两边同时出现时以命令为准。
     */
    if (mentions.recipients.length) {
      const receipt = await routeToAssignees(text, mentions, panelId, ctx, userInitiated && !opts?.taskId && !opts?.silent);
      const stopped = ctrl.signal.aborted;
      const stopMessage = stopped ? t('这一轮已停止') : '';
      const content = stopped ? `${stopMessage}\n\n${receipt.content}` : receipt.content;
      const failed = stopped || !receipt.ok;
      const note: ChatMessage = {
        id: W.newId('m'),
        role: 'tool',
        content: `**${t('按你 @ 的那一路转交')}**\n\n${content}`,
        createdAt: Date.now(),
      };
      panel.chat.push(note);
      panel.status = failed ? 'error' : 'done';
      /* 这一轮没有走模型那条路：认主得当场作废，不然插件那条心跳会一直当成"还在跑" */
      liveClear(panelId);
      store.save();
      emit('chat:message', { panelId, message: note });
      refresh();
      finishTurnTail(panelId, { failed });
      if (stopped) return outcome({ ok: false, content, error: stopMessage, endReason: 'stopped' as const });
      return outcome(receipt.ok ? receipt : { ...receipt, error: receipt.content });
    }

    /**
     * 这一轮的"壳"先立起来：图要挂在**这条**回复上（say.image 找的是 running 里那条消息），
     * 停止键也要立刻可用 —— 两件事都等 runAgent 之后就来不及了。
     */
    turnStart(panelId, Date.now(), text, assistantId);
    // 从这一刻起这一轮的正文就"看得见"了（给插件看的快照会带上它）——
    // 插件要的流式就是这一条：有多少转多少，不是整轮跑完才吐。
    store.setLiveTurn(panelId, assistant);

    const refs = referencedFiles(text);
    const attached: string[] = [];
    for (const rel of refs) {
      const file = readTextVersioned(rel);
      if (file.error || file.version.preview === 'directory') continue;
      attached.push(`【工作区文件 ${rel}】\n\`\`\`\n${file.text.slice(0, 20000)}\n\`\`\``);
    }
    /*
     * 顺序：先"你点名的是谁"（面板事实），再"这活归谁干"（派活指令），再文件内容，
     * 最后才是原话 —— 模型先认出对象和分工，才看得懂下面在说什么。
     */
    const mentionBlock = panelMentionBlock(mentions.titles, panelId);
    const blocks = [
      mentionBlock,
      attached.length ? attached.join('\n\n') : '',
    ].filter(Boolean);
    const forModel = blocks.length ? `${blocks.join('\n\n')}\n\n${text}` : text;

    /**
     * 上下文前缀与环境注入：
     * 面板此刻的实时事实（标题/种类/规格/外观）与插件每轮动态（如 todo 清单、git 状态、定时提醒等）
     * 由 turnContext.sync 追加进历史（只在内容变了的时候发一条）；**时钟那一行留在本轮消息里** ——
     * 它是唯一真的每轮都变的东西，40 来个字，认了。
     * 工作模式（【工作模式：xx】）也留在本轮：切模式只重算这一小段。
     */
    const promptDeltaNotice = consumePromptDeltas(panel);
    const extras = pluginExtras(ctx, extensions.prompts);
    const facts = buildPanelSnapshot(panel, describePlace(panelId));
    // 快照分三段走：**系统时间**（每轮都变）和**会话编号 ID**（每个新会话都变）留本轮消息里，
    // 其余（标题/种类/位置/外观/规格 + 插件动态）是跨会话共享的，走 turnContext.sync 追加进历史。
    // 将会话 ID 放进共享段会截断跨会话的缓存前缀。
    const nl = facts.indexOf('\n');
    const timeLine = nl >= 0 ? facts.slice(0, nl) : facts;
    const { shared: factBody, unique: idLine } = splitPanelSnapshot(nl >= 0 ? facts.slice(nl + 1) : '');
    /**
     * 插件动态（便签、界面自动刷新、目标目录这类）**跟面板事实一起走 turnContext.sync**。
     *
     * 为什么不放本轮尾巴：尾巴是"每轮都必然未命中"的位置，放那儿就是**每轮**替它付一次全价
     * （这个工作区实测 2,600 字）。放 ctx 只在**它变的时候**付一次 —— 实测它大约隔一两轮才变，
     * 稳的那几轮直接命中。两条路的代价：尾巴 = 每轮 2,600 字未命中；ctx = 每次变化 2,600 字未命中。
     * 所以只有"每轮都在变"时才该放尾巴，而这几位是"时而变"。
     */
    const ctxBody = [factBody, extras].filter(Boolean).join('\n\n');
    // 工作模式接在**本轮消息尾部**，不进系统提示 —— 它是会变的东西：
    // 进了系统提示，每切一次模式就要把整段历史重算一遍；拼在尾部就只重算这一小段。
    const modeSec = modeSection(panel.mode);
    let userTurn = [modeSec, timeLine, idLine, forModel].filter(Boolean).join('\n\n');
    if (promptDeltaNotice) {
      userTurn = `${promptDeltaNotice}\n\n${userTurn}`;
    }

    // 这个面板用的模型：会话自己选的优先，没选过退到它所在窗口
    const cfg = store.modelForPanel(panelId);
    // 这一轮是哪个模型（`provider::model`）—— 连同单价快照一起写进这条账。
    // 记它是给"按模型算钱"用的（见 plugins/billing）：光有三个 token 数分不出
    // 这一笔是哪一个定价档或未定价模型。
    const pick = store.pickForPanel(panelId);
    // 这一轮用的单价快照 —— 之后换模型，旧账不该跟着变
    const price = priceOf(pick);
    if (!cfg.apiKey) {
      assistant.streaming = false;
      assistant.content = t('这个提供方还没配密钥。点右上角齿轮 → 模型 → 填进去就行。');
      panel.status = 'error'; // 没跑起来也算这一轮失败了，点点标红
      panel.chat.push(assistant);
      store.save();
      emit('chat:message', { panelId, message: assistant });
      liveClear(panelId); // 容器收工：图已经在消息上了，转的那个圈该停了
      refresh();
      turnEnd(panelId, 'failed', assistantId);
      // 这一轮没跑起来也是"收场"：期间插的话同样要重投，不能留成界面上的悬案
      finishTurnTail(panelId, { failed: true });
      return outcome({ ok: false, content: assistant.content, error: assistant.content });
    }

    /**
     * 本轮用户消息在 `panel.chat` 里的下标 —— 历史到它为止（不含）。
     *
     * 不能用 `slice(..., -1)` 那套"最后一条就是本轮消息"的假设：一轮跑动中工具记录、
     * 插话、超长提示都会追加在它后面；超长重试重建请求时用 `-1` 会把本轮用户消息
     * 也当成历史再发一遍。这里按**消息本身**定位，跑动中怎么追加都不会错位。
     */
    const historyEnd = (): number => {
      const at = panel.chat.indexOf(userMsg);
      return at >= 0 ? at : Math.max(0, panel.chat.length - 1);
    };

    // ── 上下文管理：**只压不裁** ──
    const compactLimitsForTurn = () => compactLimits(cfg, panel.chat);
    /**
     * **压一次历史：先无模型投影修剪，再决定要不要写摘要。**
     *
     * 自动路径（force=false）：到阈值才动；修剪够用就只推进水位，不够才花一次摘要调用。
     * 强制路径（force=true）：**接口已经报超长了**，阈值不再有意义 —— 跳过判定、
     * 保留比例减半（窗口的 8%），先投影修剪再写摘要。
     *
     * 返回「真的压了没有」（推进了 `upTo` 或 `prunedUpTo`）。超长重试靠它决定要不要重发；
     * 自动路径不看返回值。**失败不抛**：自动压缩失败不许挡住对话；强制压缩失败也只会
     * 退回原来那条错误，由收尾逻辑照旧标红。
     *
     * 原文一条都不删 —— 它还躺在 `panel.chat` 里，界面上照样能翻，只是不再原样送出去。
     *
     * TODO: 将摘要请求追加在现有历史之后，复用共享的缓存前缀。
     */
    const compactHistory = async (force: boolean, measured?: number): Promise<boolean> => {
      // **门槛按这一轮模型自己的窗口算**：32K 的模型几个来回就该压了，1M 的长会话模型等到 80% 也还早。
      // 从前这里共用一个写死的 128K 分母 —— 小窗口的模型还没压就先撞上 API 的"超长"，
      // 大窗口的则永远摸不到门槛，白按全价重发。现在换个模型门槛就跟着换。
      // （轮首判定与轮内复判共用 compactLimits。）
      const { windowTokens, compactAt } = compactLimitsForTurn();
      const upTo = panel.compact?.upTo ?? 0;
      const restAll = panel.chat.slice(upTo, historyEnd());
      // force：保留比例减半 —— 这一趟是最后一搏，留得越少，重试越可能塞得下。
      const retainTokens = retainContextTokens(windowTokens, force);
      /**
       * 判的是**真发出去的那一份**：已经按水位修剪过的旧工具结果、已经摘掉的旧图都不算。
       * 用未投影的估算去判，会出「其实已经修到阈值以下、下一轮又判超了、再往下修一遍」——
       * 水位会一路吃进保留尾部，越修越短；而该花的摘要反而永远等不到。
       */
      const prunedUpTo = panel.compact?.prunedUpTo ?? 0;
      // 自动路径先看阈值；force 不看 —— 已经顶爆了，超没超都得压。
      /*
       * **这里量的是「下一次请求会塞多少」，不是「历史有多长」** —— 所以走
       * contextBudget.usedOf：系统提示 + 工具表 + 摘要 + 历史，和界面上那个百分比同一个数。
       * 从前这里只量历史那一段（还没算工具表两万多 token），于是阈值按比例缩水：
       * 界面显示 80% 时，真实请求其实早就超过窗口了，压缩永远晚一步 ——
       * 实际取消超长靠的是接口报错之后那条 force 重试。
       */
      if (!force && (measured ?? contextBudget.usedOf(panelId, historyEnd())) <= compactAt) return false;
      /*
       * **压完也回不到阈值以下 → 自动压缩没有意义，别白花一次摘要调用。**
       *
       * 判据是「固定开销 + 保留尾部」：这两块压不掉（工具表是每轮必发的），它们本身
       * 就顶到阈值以上的时候，压一次下一轮还是"超"，于是变成**每轮一次摘要调用**——
       * 65K 这种小窗口配上 135 个工具（工具表约 3 万 token）正好是这个局面。
       * 那种窗口真顶爆了有另一条路：接口报超长 → force 压缩重试（见超长重试那段）。
       * 大窗口不会走到这儿（固定开销 + 16% 保留远小于阈值）。
       */
      if (!force && fixedContextTokens(panel) + retainTokens >= compactAt) return false;
      let keepFrom = restAll.length;
      let kept = 0;
      while (keepFrom > 0 && kept < retainTokens) {
        keepFrom -= 1;
        if (restAll[keepFrom].role !== 'tool') kept += estimateTokens([restAll[keepFrom]]);
      }
      const olderAll = restAll.slice(0, keepFrom);
      const older = olderAll.filter((m) => m.role !== 'tool');
      if (!older.length) {
        // 没有可压的旧段落：要么历史还没涨起来，要么全在保留尾部里。
        // force 到这一步说明顶爆的不是"旧历史"（是本轮输入/图/工具结果），压历史救不了 —— 交回调用方。
        return false;
      }
      /*
       * **在途锁**：上一次压缩还没收尾就不再开第二把。
       *
       * 为什么需要：压缩要等模型写完摘要，那段空窗里 panel.compact 还是旧的 ——
       * 万一进程崩在中间，下次启动看不出「压到一半」，会拿同一段再压一遍。
       * 标记一起落盘，收尾时清掉；留着没清就是「上次没收尾」这个可检测的事实。
       *
       * force 例外：接口已经报超长，这一轮不压就废了 —— 锁没收尾也照样往前走，
       * 顶多是一次重复摘要（钱已经花出去了，比整轮失败便宜）。
       */
      const stuck = panel.compact && panel.compact.pending;
      if (!force && stuck) {
        console.error('[压缩] 上一次压缩没有收尾（' + new Date(stuck.at).toLocaleString() + ' 开始），这一轮跳过');
        return false;
      }
      if (force && stuck) {
        console.error('[压缩] 强制压缩时上一次压缩还没收尾（' + new Date(stuck.at).toLocaleString() + ' 开始），照样往前压');
      }
      /*
       * **先做无模型修剪（pruner-first），再决定要不要花一次模型调用。**
       *
       * 投影只改「发给模型的那一份」，`panel.chat` 原文一个字不动（界面、/compress 的隐性存档照旧）：
       *   · 水位之前的工具结果：超过 8,192 字符 → 头 4,096 + 标记 + 尾 1,024；
       *   · 水位之前的图片：从请求里摘掉，换一行占位（界面照旧看得见图）。
       *
       * 水位 == 这次保留尾部的起点（upTo + keepFrom）。为什么等水位、而不是每次请求都摘图：
       * 摘图同样会改掉前缀字节，每轮都按"最新"摘一次，服务商的 KV 缓存就永远命中不了。
       * 水位只在压缩判定这一刻往前挪，而且**只进不退**（上次走得比这次远就保持原样）。
       */
      const watermark = Math.max(prunedUpTo, upTo + keepFrom);
      if (watermark > prunedUpTo) {
        // 先落盘：万一下面摘要失败 / 进程崩了，这一趟确定性修剪不算白做
        panel.compact = { ...(panel.compact || { summary: '', upTo: 0, at: 0 }), prunedUpTo: watermark };
        store.save();
      }
      // 修剪之后按**新水位**再量一次（还是同一套口径：固定那半 + 投影后的历史）
      const afterPrune = contextTokensOfPanel(panel, historyEnd(), watermark);
      if (!force && afterPrune <= compactAt) {
        /*
         * 修剪就够：**只推进水位，不调摘要模型，不推进 upTo**。
         *
         * 为什么 upTo 必须原地不动：它代表"摘要覆盖到哪"，而这一趟没写新摘要。
         * 把它往前推就等于悄悄丢掉一段没进摘要的原文（模型再也没见过它）。
         */
        console.log(`[压缩] 无模型修剪后已回到阈值内（${afterPrune} ≤ ${compactAt} tokens），跳过摘要`);
        return true;
      }
      /*
       * force 时即使修剪已经够也**继续写摘要**：接口报的超长可能是"这一份历史 + 本轮输入"
       * 整包超了，只靠投影省下来的那点不够稳；摘要会把 upTo 往前推，下一份请求才是真的小。
       */
      /*
       * **真要去写摘要之前，先在界面上摆一句。**
       *
       * 这一步要等模型写完纪要（几秒到几十秒），那期间接口一个字都不会来 ——
       * 不摆的话，用户看到的就是"它突然卡住不动了"，跟死进程长得一模一样。
       * 摘要完成后显示节省的上下文体积。
       */
      const beforeTokens = Math.round(measured ?? contextBudget.usedOf(panelId, historyEnd()));
      liveCtxTask(panelId, {
        label: t('正在优化上下文…'),
        note: t('已用 {a}：把较早的对话收成摘要，然后接着干', { a: fmtTok(beforeTokens) }),
      });
      panel.compact = { ...(panel.compact || { summary: '', upTo: 0, at: 0 }), pending: { at: Date.now(), source: 'auto' } };
      store.save();
      // 压缩时问一遍插件：有没有哪句话是"进了摘要才不丢"的（便签要点走这个进来）。
      // 只在真压缩这一刻调，所以它现算不花钱，也动不了缓存前缀。
      const summaryNotes = extensions.summaryNotes
        .map((fn) => {
          try {
            return String(fn(ctx) ?? '').trim();
          } catch (e: any) {
            // 一个插件出错只丢它自己那一句，压缩照常
            console.error('[插件] addSummaryNote 出错：', e?.message ?? e);
            return '';
          }
        })
        .filter(Boolean)
        .join('\n\n');
      // 同理问一遍插件：这次用哪个模型写纪要（没人答就用面板自己那个）
      const compactCfg = compactModelOf(extensions.compactPicks, ctx, cfg);
      try {
        /*
         * **摘要输入先瘦身**：同一套投影先跑一遍（旧工具结果截短、旧图不进摘要文本），
         * 再按字符上限截尾（capSummaryInput，丢的是最旧的那一段）。
         * 不瘦的话，这一次压缩就要把几百 K 的旧历史按全价发一遍 —— 那正是要省的钱。
         */
        const summaryOlder = projectHistory(olderAll, upTo, watermark).filter((m) => m.role !== 'tool');
        const summary = await summarizeSession(
          capSummaryInput(conversationForSummary(summaryOlder)),
          panel.compact?.summary ?? '',
          compactCfg,
          ctrl.signal,
          summaryNotes,
        );

        // 便签不在这里锚了 —— 它已经搬去 plugins/notes，核心读不到插件状态（见文件头那段）。
        commitPromptBaseline(panel);
        panel.compact = {
          summary,
          upTo: upTo + keepFrom,
          at: Date.now(),
          // 这一份是谁写的：出问题时得查得出「是谁压坏的」
          by: { provider: compactCfg.provider, model: compactCfg.model },
          // 手动压缩留下的隐性存档不许被自动压缩顺手抹掉 —— 那个字段不参与这里的计算，
          // 但它属于"面板的历史"，重建这个对象时得原样带上。
          archive: panel.compact?.archive,
          // 压缩点留一枚标记：往前那一段已经被摘要顶替了，界面上得有个交代（见 Panel.compact.marks）。
          // 锚在**最后一条被压掉的消息**后面 —— 那条一定还在 chat 里（原文一条没删）。
          marks: [
            ...(panel.compact?.marks ?? []),
            { id: W.newId('cm'), afterId: summaryOlder[summaryOlder.length - 1]?.id, at: Date.now(), count: summaryOlder.length },
          ].slice(-20),
          // 这一趟收了尾：锁跟着清。它上面那个 pending 是「有没有没收尾的」的证据。
          pending: undefined,
          // 修剪水位带着走（单调）：下一份请求照它投影。它比新 upTo 还大也没关系 —
          // 水位之前那几条已经不再进请求了，留着这个数字只是别让它倒退。
          prunedUpTo: watermark,
        };
        store.save();
        /*
         * 压完那一行换成**结果**：省了多少，用户当场就有个数。
         * 不立刻收掉这一行 —— 它是「刚才那次停顿干了什么」的交代，留到这一轮收场
         * 由 liveClear 一起撤（下一轮的请求本来就会把容器清干净）。
         */
        const afterTokens = Math.round(contextBudget.usedOf(panelId, historyEnd()));
        liveCtxTask(panelId, {
          label: t('上下文已优化'),
          note: t('{a} → {b}，接着往下跑', { a: fmtTok(beforeTokens), b: fmtTok(afterTokens) }),
          percent: 100,
        });
        return true;
      } catch (e: any) {
        // 压缩失败不许挡住对话：原文都还在，这一轮就多带一点，下次再说
        console.error('[压缩] 摘要失败：', e?.message ?? e);
        // 那一行也得撤 —— 留着就是一句"正在优化"永远转下去
        liveCtxTask(panelId, null);
        /* 失败也要放锁 —— 不放的话这一块面板以后再也压不动了（每次都撞见「上次没收尾」） */
        if (panel.compact) {
          panel.compact = { ...panel.compact, pending: undefined };
          store.save();
        }
        // 强制压缩失败后，调用方会重新抛出原来的上下文超长错误。
        return false;
      }
    };
    // 自动路径：到阈值才压，压不动也无所谓（这一轮多带一点就是了）
    await compactHistory(false);

    // 送给模型的这一份。**顺序是按缓存排的，不是按好看排的**：
    // 缓存按前缀命中，所以越容易变的东西越要往后放 —— 它一变，
    // 从它开始的整段都作废，放在前面等于每轮都在烧全价。
    // 动作骨架由消息自己存着的 actions 现拼 —— 谁的就是谁的，拼出来一辈子不变。
    // 以前是挑"最后一条带动作的 assistant"来贴：下一轮 lastActMsg 换了人，
    // 上一条上的标注就没了，等于每开一轮都改写一条历史消息，前缀从那句起全废。
    // 默认使用原生工具调用，仅在显式开启时启用 PTC。
    //
    // PTC 每一步都需要模型生成调用代码。原生工具调用直接使用结构化输出，
    // 可以减少输出和历史体积。
    //
    // 怎么开回去（两个都是显式动作，没有"默认开"这一档）：
    //   · 面板 spec.ptcMode = true
    //   · 或启动前设环境变量 ENSOUL_PTC=1
    const isPtc = ptcEnabled(panel);
    // 执行侧的工具表（会不会执行、能不能调）：每步现取，插件刚装/刚授权立刻可见。
    // **声明面**不在这里 —— 它在下面定一次，整轮冻结（见 toolsNow 那段注释）。
    const baseTools: ToolSpec[] = toolsForPanel(panel);
    /**
     * 超长重试的安全判据：这一轮有没有跑过**会留下副作用**的工具。
     *
     * 重试是"从头重建请求重发"，它不会回放已经跑过的工具，只会把它们再跑一遍。
     * 只读工具重跑没有后果；写文件/跑命令/插件工具重跑就是重复副作用。所以从
     * `parallelSafe` 反推一份只读名单 —— 名单里的跑过可以重试，名单外的跑过绝不重试。
     *
     * 从前这里一律要求"一次工具都没跑过"（toolRuns === 0），长活第一步读过文件之后
     * 就永久失去重试资格：413 一撞整轮报废，几十步白干。只读的放开，写死的仍然锁死。
     */
    const readOnlyToolNames = new Set(
      baseTools.filter((tool) => tool.parallelSafe).map((tool) => tool.function.name),
    );
    let wroteSomething = false;
    const ptcSdkDoc = isPtc ? renderToolsSdk(baseTools) : undefined;
    /**
     * 原生模式的「按需取表」（两段式，见 wirePlanOf）：
     *   · `resident` 这十来个常驻工具的参数表随请求走，随时可调；
     *   · 其余一百多个只在系统提示的索引里留一行，模型要用的那一步先 tool_find 取参数表。
     *
     * PTC 模式不用这一层：它本来就只发 run_code 一个工具，参数表在 SDK 声明里。
     */
    const wire = isPtc ? null : wirePlanOf(panel, baseTools);

    /**
     * 本轮内重算的落点（refresh_turn 的实现）。
     *
     * 为什么是“先声明后赋值”：setExtensions 在上面就要用到它，而它里面要用的
     * turnContext.sync / ctxBody / turnRefs 都在下面才算得出来。
     */
    let refreshTurnNow: (pid: string) => string = () => t('（重算这条路没完全接上）');

    /**
     * 会变的东西**进历史、按需追加**（工具/技能清单、面板与插件上下文）。
     *
     * 三条路都试过，只有这条对：
     *   · 放系统提示里 → 一变就把后面整段历史缓存打光（改一次插件，下一回合命中率 8.5%）；
     *   · 每轮拼在本轮消息尾部 → 尾部永远是"新内容"，等于每轮全价重发：参考件两万多字
     *     曾把命中率从 95%+ 打到 53~79%，面板事实+插件动态那八百多字也在每轮白漏；
     *   · 追加：内容变了才往后追一条（进历史、不上屏），前面整段照旧命中，不变一个字不发。
     */
    const turnRefs = buildTurnReferences(
      panel,
      disabledSkills,
      // 插件自带的面板类型清单现取。停用的不算 —— 它的面板这会儿也真的不在。
      extensions.info
        .filter((p) => p.enabled && p.panel)
        .map((p) => p.panel as { kind: string; label?: string; hint?: string }),
      ptcSdkDoc,
      buildToolRouter(baseTools, { dispatcher: wire?.viaDispatcher === true }),
      baseTools.some(tool => tool.function.name === 'use_skill'),
    );
    const refsLabel = t('（本轮可用工具与技能清单）');
    const contextLabel = t('（面板与插件上下文）');
    turnContext.sync(panel, userMsg, 'refs', turnRefs, refsLabel);
    turnContext.sync(panel, userMsg, 'ctx', ctxBody, contextLabel);

    /**
     * 本轮内重算：把“本来要等下一轮才生效”的东西拉到**现在**。
     *
     * 三个来源，每个都现取、每一项都只写“真变了的”：
     *   · 插件 —— 重扫一次（刚写好的插件文件，下一条消息就能用）；
     *   · 技能清单 —— 同上；
     *   · 模式规矩 —— 档位刚变过的话，旧那一段还在本轮开头呢。
     *
     * 工具表不在这里动：**声明面**本轮冻结（缓存纪律，见 toolsNow 那段），
     * 执行侧（放行名单）由 toolsNow 每步现取。所以这里返回的那句话只管"参考件变了没变"。
     */
    refreshTurnNow = (pid: string): string => {
      if (pid !== panelId) return t('只能重算自己这轮。');
      const changed: string[] = [];
      try {
        const ext2 = loadPlugins(store.disabledPlugins());
        const toolCount = ext2.tools.length;
        const freshTools = toolsForPanel(panel);
        const nextRefs = buildTurnReferences(
          panel,
          store.disabledSkills(),
          ext2.info.filter((p) => p.enabled && p.panel).map((p) => p.panel as { kind: string; label?: string; hint?: string }),
          isPtc ? renderToolsSdk(freshTools) : undefined,
          buildToolRouter(freshTools, { dispatcher: wirePlanOf(panel, freshTools).viaDispatcher }),
          freshTools.some(tool => tool.function.name === 'use_skill'),
        );
        if (turnContext.sync(panel, userMsg, 'refs', nextRefs, refsLabel, 'append')) {
          changed.push(t('工具与技能清单（插件 {n} 个工具）', { n: toolCount }));
        }
      } catch (e: any) {
        changed.push(t('插件重扫出错：{e}', { e: String(e?.message ?? e) }));
      }
      // 档位：真变了才把新规矩追一条（旧那段还在本轮开头，让它自己覆盖）
      const modeNow = store.panelMode(panelId);
      if (modeNow !== panel.mode) {
        panel.mode = modeNow;
        turnContext.sync(panel, userMsg, 'ctx', [ctxBody, modeSection(modeNow)].filter(Boolean).join('\n\n'), contextLabel, 'append');
        changed.push(t('工作模式→{m}', { m: MODE_NAME[modeNow] }));
      }
      if (!changed.length) return t('没有变化 —— 工具表、技能、模式都还是最新那份，别反复调它。');
      /*
       * 「新工具怎么调」按**通道**说，别一律说 tool_call：
       *   · PTC 面板只有 run_code，调用方式是 `await tools.x(…)`；
       *   · 工具少的面板（viaDispatcher=false）整表全发，没有 tool_call 这个声明；
       *   · 只有两段式的面板才有 tool_call。
       * 说错通道的代价是模型拿一个它没有的工具名去试，白掉一步。
       */
      const how = isPtc
        ? t('在 run_code 里用 `await tools.<工具名>({…})` 调')
        : wire && wire.viaDispatcher
          ? t('用 `tool_call({"name":"<工具名>","arguments":{…}})` 调')
          : t('它会在**下一轮**请求的 tools 声明里出现（本轮声明面已冻结，这一轮调不到它）');
      return [
        t('已重算本轮参考件：{list}。', { list: changed.join('、') }),
        /*
         * 以前这里写"你下一次请求就看得到" —— 不成立：runAgent 那一份消息是**开跑时的拷贝**，
         * 轮中追加进 panel.chat 的参考件到不了当前这一轮。说实话比给一句让人误判的承诺强。
         */
        t('这些内容已经追进历史，**下一轮**请求才带得上（本轮已经发出去的那份改不了）。'),
        t('工具（执行侧）也按最新那份重算过了：新出现的工具{how}；声明面本轮冻结（改动它会让整段历史重算），下一轮才是新的声明面。', { how }),
      ].join('\n');
    };
    // `sent` 记录本轮实际发送的开场正文，包括模式、系统时间和用户输入，
    // 参考件与面板上下文不在这里 —— 它们在上面那两条历史消息里。
    userMsg.sent = userTurn;
    store.save();

    /**
     * 这一轮实发的消息列表：系统提示 + 前情摘要 + 投影后的历史 + 本轮开场。
     *
     * 为什么是函数而不是常量：超长重试前会**强制压一次历史**，压完必须按新状态重建
     * （摘要、`upTo`、`prunedUpTo` 全变了）；而且这两个水位本来就可能在这一轮里被自动压缩推进过。
     */
    const buildApiMessages = async () => [
      { role: 'system', content: buildSystemPrompt(panel, wire?.index ?? '') },
      ...(panel.compact?.summary ? [{ role: 'system', content: `【前情摘要】\n${panel.compact.summary}` }] : []),
      ...await buildHistoryMessages(panel.chat, {
        from: panel.compact?.upTo ?? 0,
        end: historyEnd(),
        watermark: panel.compact?.prunedUpTo ?? 0,
      }, shotPart),
      await buildApiMessage('user', userTurn, userMsg.images, shotPart),
    ];
    let apiMessages = await buildApiMessages();

    /**
     * 这一轮的动作记录，一行一条：做了什么事（出错的再带上结果的第一句）。
     *
     * 去处只有一个：下一轮重新发给模型（免得它失忆）。给人看的是另一条路 ——
     * 每次工具调用另存一条 role:'tool' 的消息，那才是对话里看得见的动作行。
     */
    const actions: string[] = [];

    /**
     * 平行的另一本账：同一批工具调用的**结构化**存档，回合末挂在 assistant 上（见下）。
     * actions 是给人看的文字行、也给结构化之前的旧消息兜底；这本账走真 tool_calls 格式
     * 回放 —— 摆真结构模型才会接着走工具通道，摆文字骨架它会照着画一个假的。
     */
    const toolCalls: { id: string; name: string; args: string; result: string }[] = [];

    /**
     * 存档里 args / result 的封顶 —— 这一对**每一轮都会随历史重发**，所以要一起管住。
     *
     * 从前只截了 result，args 是全量存的，而 args 里最大的是 write_file 的 content：
     * 模型写一个两万字的文件，那一轮的 tool_calls.arguments 就是两万字，此后**每一轮**
     * 都跟着重发一遍；一轮里写五个文件就是十万字/轮的固定开销，而且界面看不出来 ——
     * 动作记录显示的是"写入了哪个文件"，不显示参数。
     *
     * **口径只有一个**（见 chat-core 的 canonicalToolArgs / shapeToolResult）：
     * 现在这里不再自己截，抄的是实发出去的那一份 —— 从前实发一套、存档另一套，
     * 两边差着字节，下一回合回放时前缀就从那里断开、整段全价重算。
     */
    const clipArgs = (a: unknown) => canonicalToolArgs(a, panelSpaceDir(panelId));

    /**
     * result 同理：**存的就是实发出去的那一份**。
     *
     * 从前这里走 archiveToolResult（头 800 + 尾 400 + 落盘说明），而实发走的是
     * pruneToolText（头 4096 + 尾 1024）—— 同一份结果在两处被截成不同的字，
     * 每个回合都要替上一回合的全部工具输出再付一次全价。现在两边同一份。
     */
    const clipResult = (name: string, raw: string) => shapeToolResult(name, raw);

    const responseBuffer = new ChatResponseBuffer(assistant);

    /**
     * agent 干活时，每调一次工具就在对话里留一条记录。
     *
     * `sent` 是**实发出去的那一份**（工具结果的规范化文本、参数的规范化串、模型给的
     * tool_call_id）：结构化存档照它写，下一回合才回放得出一模一样的前缀。
     *
     * `structured: false` 给的是 **run_code 里的子调用**（`await tools.x()`）：
     * 它们是"一次调用里的动作"，只在界面上露一行，**不进结构化存档** ——
     * 记进去就成了"模型当时调了 4 个工具"的假历史：回放出来的消息条数、工具名、
     * id 全都不是模型见过的样子，缓存和语义一起坏（一次 run_code 曾被回放成 4 条调用）。
     */
    const noteTool = (
      name: string,
      args: any,
      result: string,
      sent?: { id?: string; args?: string; text?: string; structured?: boolean },
    ) => {
      // 有副作用的工具一旦跑过，这一轮就不能再"从头重发"（见 readOnlyToolNames 那段）。
      // dispatcher 例外：它只是外层壳，内层的只读/副作用已经在 runOne 里按真名字判过了 ——
      // 这里一刀切会让"只经 dispatcher 读过文件"的一轮白白失去超长重试资格。
      if (name !== DISPATCH_TOOL && !readOnlyToolNames.has(name)) wroteSomething = true;
      const head = describeTool(name, args);
      // 崩了之后接手的人要知道「上一步在干什么」
      lastStep = head;
      turnStep(panelId, head, String(result).slice(0, 120), assistantId);
      const first = String(result).split('\n').find((l) => l.trim()) ?? '';
      // 成功的步骤只留"做了什么"，出错的才带上结果的第一句 —— 这份记录每轮都要重发一遍
      actions.push(BAD_STEP.test(first.trim()) ? `${head} ⚠ ${first.trim().slice(0, 100)}` : head);
      if (sent?.structured !== false) {
        const call = {
          id: sent?.id || W.newId('c'),
          name,
          args: sent?.args ?? clipArgs(args),
          result: sent?.text ?? clipResult(name, String(result)),
        };
        toolCalls.push(call);
        // 崩溃时唯一还认得出"这一轮干过什么"的凭据：每步追加一行（正常收尾后删）
        turnToolAppend(panelId, assistantId, call);
        if (responseBuffer.current) (responseBuffer.current.toolCalls ??= []).push(call);
      }
      const note: ChatMessage = {
        id: W.newId('m'),
        role: 'tool',
        content: `**${head}**\n\n\`\`\`\n${String(result).slice(0, 3000)}\n\`\`\``,
        createdAt: Date.now(),
      };
      store.panel(panelId)?.chat.push(note);
      store.save();
      emit('chat:message', { panelId, message: note });
      // 轮中复判用：这一步的 tool_calls 参数 + 回执已经进了**实发请求**（见 stepPending）
      stepPending += estTextTokens(sent?.args ?? '') + estTextTokens(sent?.text ?? String(result)) + 12;
    };

    let full = '';

    /**
     * 这一轮有没有往界面上吐过**正文**（onText 触发过没有）。
     *
     * 它是「超长后压缩重试」唯一的安全前提：正文一旦流出去就收不回来，
     * 重跑只会让用户看见两段半截的回复。一个字没发出去，重试对用户是透明的。
     */
    let gotText = false;
    /**
     * 这一轮**轮中复判**已经真压了几次（上限见 STEP_COMPACT_MAX）。
     *
     * 为什么要封顶：一段自己就顶到阈值以上的历史（超长单条工具结果那种），压它一遍
     * 下一发还是超 —— 不封顶就变成每步一次摘要调用。封顶之后那两个兜底还在：
     * compactHistory 里「固定开销 + 保留尾部 >= 阈值就放弃」，以及接口报超长之后的
     * force 重试（见超长重试那段）。
     */
    let guardCompacts = 0;
    /**
     * 这一轮**自上一次真实请求以来**多出来的量（模型刚吐的 tool_calls 参数 + 工具回执 + 插话）。
     *
     * 为什么要单独累这一笔：轮中增长的大头**不在 panel.chat 里** —— 工具回执进的是
     * runAgent 手里那份 msgs（`toolCalls[].result`），panel.chat 里只落了给人看的那条
     * `role:'tool'`（它不进请求、按 0 算）。光看 panel.chat 会得出"一步都没涨"。
     *
     * 每次真实请求回来（onUsage 拿到 prompt_tokens）就清零：那以后基础量换成了实测值，
     * 继续累着会算两遍。
     */
    let stepPending = 0;
    /**
     * 这一轮 onSteering 落过的插话（用户真实说过的话，已经进 panel.chat）。
     * 超长重试会把这一轮的请求从头重建 —— 插话不在历史切片里（它排在 userMsg 之后），
     * 所以重建时要手动补回请求，不能让用户的话被丢一次。
     */
    const failedSteering: ChatMessage[] = [];
    const turnUsage = new TurnUsage(panelId, assistantId);
    let files: string[] = [];
    const started = Date.now();

    /**
     * 把"到目前为止的累计用量"翻成界面上的账。两处共用：
     *   · 跑动中的实时账（onUsage 里推给状态条）
     *   · 结束时写进这条消息的正式账
     * 钱按三档分开记：命中输入、未命中输入、输出各算各的，加起来才是实价。
     */
    const accountOf = (ms: number, changed: string[], at: number): ChatStats => {
      const usage = turnUsage.tokens;
      const hit = Math.max(0, Math.min(usage.cacheHit, usage.prompt));
      return {
        tokensIn: usage.prompt,
        tokensOut: usage.completion,
        total: usage.total,
        cacheHit: hit,
        cacheMiss: Math.max(0, usage.prompt - hit),
        pick,
        price: price ?? null,
        cost: price ? costOf(price, usage.prompt, hit, usage.completion) : undefined,
        ms,
        at,
        files: changed,
        rating: null,
        prefixBreaks: turnUsage.prefixBreaks,
        brokenTokens: turnUsage.brokenTokens,
      };
    };

    /**
     * 把实时账推给界面，最快 1.5 秒一次。
     *
     * 为什么要节流：每推一次就要广播整个工作区快照（含这局对话的全部历史），
     * 而一轮里可能来回调十几次模型 —— 每来一次都广播，长对话下就是纯浪费。
     * 数值落后一两秒没人看得出来，账也不会因此少记（正式那条用的是同一个累计量）。
     */
    let liveAt = 0;
    const pushLive = () => {
      const now = Date.now();
      if (now - liveAt < 1500) return;
      liveAt = now;
      store.setLiveStats(panelId, accountOf(now - started, [], 0));
      refresh();
    };
    /** 这一轮出事了没有（含用户按停止）—— 决定点点标红还是标绿 */
    let failed = false;
    /** 这一轮到底是怎么收场的 —— 插件靠它区分「事故」和「人按的」 */
    let endReason: 'done' | 'stopped' | 'failed' = 'done';
    /** 上游断掉时是哪一类（FailCode），认不出来就是空串 */
    let failCode = '';
    /** 最近一步走到哪儿了 —— 崩了之后接手的人要知道「上一步在干什么」 */
    let lastStep = '';

    // 流式输出按 50ms 合并一次再推给界面。
    // 以前每来一个 token 就发一条 IPC、界面就整段重渲染一次，长回答能把主线程压死。
    let pending = '';
    let flushTimer: NodeJS.Timeout | null = null;
    const flushDelta = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pending) return;
      const d = pending;
      pending = '';
      emit('chat:delta', {
        panelId, id: assistantId, delta: d, sequence: responseBuffer.nextSequence(),
        responseId: responseBuffer.current?.id,
        offset: responseBuffer.current ? responseBuffer.current.content.length - d.length : undefined,
      });
    };
    const pushProgress = () => emit('chat:progress', {
      panelId, id: assistantId, reset: true, sequence: responseBuffer.nextSequence(),
      responseId: responseBuffer.current?.id,
      responses: responseBuffer.responses.filter((response) => response.phase === 'progress')
        .map(({ toolCalls: _calls, ...response }) => response),
    });
    const startResponse = () => {
      flushDelta();
      const chat = store.panel(panelId)?.chat ?? [];
      let anchor = '';
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (chat[i].role !== 'system' && !chat[i].silent) { anchor = chat[i].id; break; }
      }
      responseBuffer.start(W.newId('r'), anchor, Date.now());
      pushProgress();
    };
    try {
      ctrl.signal.throwIfAborted();
      /*
       * 工具通道：**声明面一轮之内冻结**。
       *
       * 为什么冻结：服务端缓存是"最长公共 token 前缀"，而 tools 排在所有消息之前。
       * 从前模型每 tool_find 一张参数表，核心就往 activeTools 里补一张 —— 下一次请求
       * 的声明面就变了，从 tools 那里往后的整段历史全部按全价重算。实测一个 4 分钟的
       * 新会话取了 7 张表 = 6 次全量重读，白读 7.9 万 token（未命中的 68%）。
       *
       * 现在：声明面 = 常驻工具 + 一个 tool_call 通用调度（见 tool-surface.ts）。
       * 其余工具一律经 tool_call 调，参数表只作为 tool_find 的**历史回执**出现 ——
       * 历史只追加不改写，缓存一直有效。声明面对所有会话逐字节相同，新会话也能接到
       * 上一个会话留下的缓存。
       *
       * 执行侧（allowedTools / baseTools）仍然每步现取：插件刚装、刚授权、刚改声明的
       * 工具，经 tool_call 立刻就能调，**不用等下一轮**；它不再影响声明面，所以不会
       * 有缓存代价。
       */
      let activeSig = '';
      /**
       * 执行侧的**声明账本**（修订号 + 「哪一版交给过模型」）。
       *
       * 注册表按面板复用：同一块面板下一轮接着用（修订号连续），关掉/新会话时清掉。
       */
      const ledger = execLedgers.get(panelId)
        ?? (() => {
          const fresh = createToolLedger();
          execLedgers.set(panelId, fresh);
          return fresh;
        })();      /** 放行名单：每步现取 —— 只影响"能不能执行"，不影响"发出去什么" */
      const allowedTools = new Set<string>();
      /** 执行侧工具表：每步现取；tool_find 从这里取参数表 */
      const reassemble = (force = false): boolean => {
        const fresh = toolsForPanel(panel);
        /*
         * 变更判定**按内容**（规范化后的完整声明取 sha256），不是说明长度 / 属性个数。
         *
         * 旧指纹撞上的全是等长改写：属性改名、required 增删、类型变化、等长描述修改 ——
         * 全都被判成"没变"，于是跳过刷新，tool_find 继续回旧参数表，模型照着旧形状填，
         * 参数被悄悄按另一套语义执行。见 tool-surface.ts 的 toolsDigest。
         */
        const sig = toolsDigest(fresh, `exec\u0001${panel.kind ?? ''}\u0001${panel.mode ?? ''}`);
        if (!force && sig === activeSig && baseTools.length) return false;
        const changed = sig !== activeSig;
        activeSig = sig;
        if (changed) ledger.bump();
        baseTools.length = 0;
        baseTools.push(...fresh);
        allowedTools.clear();
        for (const tool of fresh) allowedTools.add(tool.function.name);
        return changed;
      };
      reassemble(true);
      /**
       * 声明面：**在这里定一次，整轮不再动**。
       *
       * PTC 模式只有 run_code 一个（本来就没有扩容这回事）；原生模式就是
       * wire.wire（常驻 + tool_call，或者工具很少时的整表）。
       */
      const surfaceTools: ToolSpec[] = isPtc ? [getRunCodeToolSpec()] : [...(wire ? wire.wire : baseTools)];
      const toolsNow = () => {
        // 只刷新执行侧（插件新装的工具经 tool_call 能立刻调），**不碰声明面**
        reassemble();
        return surfaceTools;
      };
      // tool_find 由这里直接接住，不走 agent 的那张单例表 ——
      // 它只读本轮的 baseTools，而 PTC 子调用和原生直连**两条路都汇到这儿**，
      // 于是取回来的参数表天然是这块面板这一轮的，不会串到别处。
      // 原生模式下 agent 不做第二遍处理：它只按名字调 effectiveRunner，抓到 tool_find 的只有这一处。
      const runOne = async (name: string, args: any, subCtx: ToolContext) => {
        /*
         * 执行侧**每次都按当前登记表现取**（本条的纠偏点之一）。
         *
         * 从前只在"每一轮请求之前"刷一次（toolsNow），轮中插件热改了声明也照旧跑整轮；
         * 加上变更判据本身是弱指纹，出了"参数表改了却一直用旧的"这种静默故障。
         * toolsForPanel 是一串 filter/map，一次几百微秒；工具调用一次也就几十次，
         * 换来的是"动手那一刻的表一定是最新那份"。
         */
        reassemble();
        /*
         * 通用调度：`tool_call({name, arguments})`。
         *
         * 递归回 runOne，所以授权、tool_find、PTC 子调用全都走同一套判断 ——
         * dispatcher 只是"换了个名字进门"，不是第二条执行通道。
         */
        if (name === DISPATCH_TOOL) {
          const norm = normalizeDispatchArgs(args);
          if (norm.error) return norm.error;
          if (norm.name === DISPATCH_TOOL) return t('tool_call 不能再套 tool_call：直接写要调的那个工具名。');
          if (!allowedTools.has(norm.name)) {
            return t('工具 {n} 不在当前面板/员工授权的工具套件中。可用的有：{list}', {
              n: norm.name,
              list: [...allowedTools].slice(0, 40).join('、'),
            });
          }
          // 内层工具的副作用要记在外层账上：外层 onTool 只看到 tool_call 一个名字，
          // 漏了这一步，超长重试会把"已经写过的文件"当成没写过再跑一遍。
          if (!readOnlyToolNames.has(norm.name)) wroteSomething = true;
          return runOne(norm.name, norm.args, subCtx);
        }
        if (!allowedTools.has(name)) return `工具 ${name} 不在当前面板/员工授权的工具套件中`;
        if (name === 'tool_catalog') return panelToolCatalog(baseTools, args);
        if (name === 'tool_find') {
          /*
           * 只回参数表，**不再把它补进声明面**（那是旧的两段式扩容，正是缓存断点）。
           * 模型拿到表之后经 tool_call 调 —— 见 tool-surface.ts 的注释。
           * 调用方式按通道说：PTC 是 `await tools.x(…)`，原生是 `tool_call(…)`。
           *
           * 回执带**修订号**，并把这枚工具的当前声明记进账本：模型之后拿旧形状来调时，
           * 执行侧才判得出"它手上那份过期了"。
           */
          const asked = String(args?.name ?? '').trim();
          ledger.markServed(baseTools, asked);
          return renderToolFind(baseTools, asked, isPtc ? 'ptc' : 'native', ledger.rev());
        }
        /*
         * 执行前的**形状核对**（见 tool-table.ts）。
         *
         * 只在"这枚工具的表被给出去过、而声明在那之后换过"时才可能不 fresh ——
         * 那种时候两种结局只许二选一：参数仍满足当前声明就照旧执行（记一笔兼容），
         * 对不上就**明确报失配、让模型重新取表**。绝不猜着补参数把不相等的语义跑掉。
         * 权限不在这道判里：下面 runTool 仍然按当前档位/授权现场检查。
         */
        const decl = ledger.check(baseTools, name, args);
        if (decl.status === 'mismatch') {
          return t('**这次没有执行**：工具 {n} 的参数定义在修订 {a} 之后变过（现在是 {b}），'
            + '你手上的形状对不上（{why}）。请先 tool_find({name:"{n}"}) 取当前参数表，'
            + '再按它重填一次 —— 我不会拿旧形状猜着执行。', {
            n: name, a: decl.fromRev, b: decl.toRev, why: decl.reason,
          });
        }
        if (decl.status === 'compat') {
          console.warn(`[工具表] ${name} 的参数形状是修订 ${decl.fromRev} 的，当前 ${decl.toRev} —— 参数仍满足当前声明，按现表执行`);
        }
        return runTool(name, args, subCtx);
      };
      /**
       * 超长重试的"有没有副作用"判断不在这里数次数，而是由 `noteTool` 按工具名
       * 记一个 `wroteSomething`（见上面 readOnlyToolNames 那段）—— 只读工具跑过可以
       * 重试，有副作用的跑过一次就绝不重发。
       */
      const effectiveRunner = async (name: string, args: any) => {
        if (name === 'run_code' && isPtc) {
          const runRes = await executeRunCode(
            args?.code || '',
            (subName, subArgs, signal) => runOne(subName, subArgs, { ...ctx, signal }),
            (subName, subArgs, subOut) => noteTool(subName, subArgs, subOut, { structured: false }),
            50,
            allowedTools,
            ctrl.signal,
            undefined,
            // 常驻环境的持有者就是这块面板：同一块面板下一轮还看得见上一轮建的东西，
            // 别的面板拿不到（串味的那种事不该发生在变量上）。
            panelId,
          );
          for (const f of runRes.filesWritten) files.push(f);
          return runRes.output;
        }
        return runOne(name, args, ctx);
      };

      /**
       * 发出这一轮（可以被重发）：闭包里读的是**最新**的 `apiMessages` —— 超长重试前会重建它。
       */
      const runAgentOnce = () => runAgent(
        apiMessages,
        cfg,
        // 每轮现取：模型这一轮 tool_find 取过的工具，下一轮请求就要带上（见 runOne）
        toolsNow,
        effectiveRunner,
        {
          onResponseStart: startResponse,
          /**
           * 每次发出模型请求前重新检查上下文占用。
           *
           * 轮首那一次（下面 compactHistory 的调用）只判"开讲那一刻"有多大。可一个几百步的
           * 长活自己就把上下文涨起来了：实测这块面板一轮之内真实 prompt 从 742K 爬到 928K、
           * 越过门槛 160 多次请求，而轮首判的时候还在门槛之下 —— 结果整轮一次都没压，
           * 界面上那个 89% 就成了摆设。
           *
           * 这里量的是「这一步真要发出去的那一份」= 界面同一套口径的 contextBudget.usedOf（实测优先）
           * 加上本轮自己跑出来的那截（工具回执、插话 —— 它们已经进了 panel.chat）。
           * 判定门槛走 compactLimitsForTurn，和轮首那一次使用同一个计算。
           *
           * 压完**重建整份请求前缀**交回去：upTo / prunedUpTo / 摘要都变了，拿旧的继续发
           * 等于没压。本轮自己那截由 runAgent 原样接在新前缀后面（那是模型的工作记忆）。
           */
          onStepGuard: async ({ round }) => {
            // 首轮不判：开跑之前的自动压缩刚刚判过同一个数
            if (round === 0 || guardCompacts >= STEP_COMPACT_MAX) return null;
            const base = Math.round(contextBudget.usedOf(panelId, historyEnd()));
            const used = base + Math.round(stepPending);
            if (used <= compactLimitsForTurn().compactAt) return null;
            console.log(`[压缩] 轮中复判：这一步要发约 ${used} tokens（其中本轮新增 ${Math.round(stepPending)}），越过门槛 —— 先压一道（第 ${guardCompacts + 1} 次）`);
            const done = await compactHistory(false, used);
            if (!done) return null;
            guardCompacts += 1;
            apiMessages = await buildApiMessages();
            return apiMessages;
          },
          onResponseEnd: ({ content, hasTools }) => {
            flushDelta();
            // 存档存的和实发的是**同一份**（normalizeAnswerText：runAgent 那边 push 进
            // msgs 的也是它），否则回放出来的前缀从这条起对不上
            responseBuffer.seal(normalizeAnswerText(content), hasTools);
            if (hasTools) pushProgress();
          },
          onText: (d) => {
            let delta = d;
            if (!responseBuffer.current || responseBuffer.current.phase === 'progress') {
              startResponse();
              delta = delta.replace(/^\n\n/, '');
            }
            // 字又来了 = 重连接上了，那条「重连 3/5」立刻撤掉 ——
            // 留着它就成了"明明在正常输出，下面还挂着正在重连"，自相矛盾。
            if (liveRetry.delete(panelId)) livePush(panelId);
            responseBuffer.append(delta);
            pending += delta;
            if (!flushTimer) flushTimer = setTimeout(flushDelta, 50);
            // 正文出来了 —— 这一轮以后不管出什么事都**不许**再压缩重试（收不回来）
            gotText = true;
          },
          // 思维链单独走一条通道：它不进正文，也不进历史 —— 它只是"过程"，
          // 让用户看得见它正在想什么。合并的活交给渲染层按帧做。
          onReasoning: (d) => {
            // 同上：思维链一到就说明重连已经接上了
            if (liveRetry.delete(panelId)) livePush(panelId);
            // 界面拿它显示（合并的活交给渲染层按帧做）；插件拿它做别的 ——
            // 核心自己不留思考，想留住它的是插件的事（如 thinking-log 原样落盘）。
            emit('chat:reasoning', { panelId, id: assistantId, delta: d });
            emitReasoning(panelId, d);
          },
          /**
           * 断了、正在自己接回来。
           *
           * 两件事一起做，缺一样都还是坏的：
           *   · **把上一次的草稿撤掉**。那次尝试吐了一半就断了，重连拿到的是一份全新的
           *     回答，接着写就成了半句话 + 半句话。这里按**字数**撤：连界面上的那份
           *     一起撤（失败分片绝不进入派生消息）。
           *   · **摆出「重连 3/5」**。退避那几秒里接口一个字都不会来，不摆的话用户
           *     只看见它卡住了，会去按停止 —— 那反而把事情弄坏了。
           */
          onRetry: (info) => {
            if (info.discardText || info.discardThink) {
              // 先把攒着还没推的那点推出去。撤回是**按字数**撤的，少推一段就会撤多。
              if (flushTimer) {
                clearTimeout(flushTimer);
                flushTimer = null;
              }
              if (pending) {
                flushDelta();
              }
              responseBuffer.retract(info.discardText);
              emit('chat:retract', { panelId, id: assistantId, text: info.discardText, think: info.discardThink, sequence: responseBuffer.nextSequence() });
            }
            liveRetry.set(panelId, {
              attempt: info.attempt,
              max: info.max,
              label: failLabel(info.code),
              delayMs: info.delayMs,
            });
            livePush(panelId);
          },
          onTool: noteTool,
          /**
           * 步骤边界到了就问一句：用户插话了吗。
           *
           * 插话**不当作新的一轮**：它就落进这一轮的回复里，模型下一步就读到。
           * 而那一步做完（模型不再要工具）时它还会被再问一次（chat-core 里的边界二号）——
           * 那就是"结束单次任务、还没结束会话"那个缝。
           */
          takeSteering: () => steering.take(panelId, assistantId),
          /**
           * 一条插话真被领走了：落进对话，让用户看见它被接住了。
           *
           * 为什么非得落一条：不落的话，用户插的那句话在界面上就消失了 ——
           * 他只会看到模型回了一句莫名其妙调整过的答复，不知道自己的话生效了没有。
           */
          onSteering: (it, body) => {
            const note: ChatMessage = {
              id: W.newId('m'),
              role: 'user',
              content: it.text,
              createdAt: Date.now(),
              images: it.images,
              steer: true,
              // 实发的那段带一句"这是你干活中途插进来的话"的提示语 —— 回放要照它，
              // 不然前缀从那一条起对不上（见 types.ts 的 sent）
              sent: body,
            };
            store.panel(panelId)?.chat.push(note);
            store.save();
            emit('chat:message', { panelId, message: note });
            // 插话进了这一轮的历史，回复骨架里也得记一笔 —— 下一轮模型才知道
            // 中间被插过一句（这句话本身在历史里，骨架只留一行摘要）
            actions.push(`用户在跑动中插话：「${it.text.slice(0, 60)}」`);
            // 超长重试重建请求时要把它们补回去（见 failedSteering 的注释）
            failedSteering.push(note);
            // 它占的是实发请求里的位置（内容按 sent 那份算）—— 轮中复判要算进这一笔
            stepPending += estTextTokens(body);
          },
          onRequest: (body) => turnUsage.observe(body),
          onUsage: (_attempt, call) => {
            turnUsage.record(call);
            if (call && call.prompt > 0) {
              contextBudget.record(panelId, call.prompt, pick);
              stepPending = 0;
            }
            pushLive();
          },
        },
        ctrl.signal,
        // 长参数原文落进面板私有空间（read_file 取得到），回灌的是 ⟦ref:…⟧ 字符串标记
        panelSpaceDir(panelId),
      );
      /*
       * **超长重试**：接口报「上下文/请求体超长」时，先最大化压一次历史、再重发这一轮（一次）。
       *
       * 只在**一个字都没吐**（gotText=false）时才敢：正文流出去就收不回来，重跑会让用户
       * 看见两段半截的回复。其它错误、压缩失败、重试后仍失败，都**原样抛给外层**收尾 ——
       * 失败时的行为跟没有这段完全一样，不会吞掉错误原因。
       *
       * 已知取舍（写进报告）：这次重试是"从头重建请求"，这一轮已经跑过的工具调用不会回放；
       * 如果超长发生在工具执行之后，重试可能把工具重跑一遍。第一版先按 Lead 给的方案做。
       */
      let overflowRetried = false;
      let res: Awaited<ReturnType<typeof runAgent>>;
      for (;;) {
        try {
          turnUsage.beginAttempt();
          res = await runAgentOnce();
          break;
        } catch (err: any) {
          // 跑过**有副作用的**工具就绝不重试 —— 重发会把写文件/跑命令再来一遍。
          // 只读工具跑过可以重试：重跑一遍读没有后果，总比整轮报废强（见 readOnlyToolNames）。
          const retryable = !overflowRetried && !gotText && !wroteSomething && !ctrl.signal.aborted && isContextOverflow(err);
          if (!retryable) throw err;
          overflowRetried = true;
          console.error('[压缩] 接口报上下文超长，压一次再重试这一轮：', err?.message ?? err);
          /*
           * 把失败那一次的**结构化半成品**清掉：请求根本没发成，模型没看见过它们，
           * 留着会让"存档"和"模型实际见过的历史"错位（下一轮回放前缀从那儿断开）。
           * 界面上的工具记录/插话**保留** —— 那是真实发生过的事，只是不进回放。
           */
          actions.length = 0;
          toolCalls.length = 0;
          responseBuffer.responses.length = 0;
          // 失败那次一个字都没流出去（gotText=false），把可能残留的半截草稿也清掉
          assistant.content = '';
          /*
           * 用户可见的交代。用 role:'tool' 的记录（界面上看得见、但不进请求/历史）——
           * 不新增协议，也不污染 assistant 的正文（那会被下一轮回放成模型说过的话）。
           */
          const notice: ChatMessage = {
            id: W.newId('m'),
            role: 'tool',
            content: '**上下文超长** — 这一轮把模型窗口顶爆了（接口报超长）。先把历史压一道，再重试这一次。',
            createdAt: Date.now(),
          };
          panel.chat.push(notice);
          store.save();
          emit('chat:message', { panelId, message: notice });
          refresh();
          const ok = await compactHistory(true);
          if (!ok) throw err;
          // 压完必须按**新状态**重建请求（摘要 / upTo / prunedUpTo 都变了）
          apiMessages = await buildApiMessages();
          /*
           * 失败那次已经领走的插话不能丢：那是用户真的说过的话（界面也显示过）。
           * 它们排在 userMsg 之后、不在历史切片里 —— 重建时按「跑动中插话」的位置
           * 补在本轮开场之后，模型才会回应它们。图片照旧先压再发。
           */
          for (const it of failedSteering) {
            apiMessages.push(await buildApiMessage('user', it.sent ?? it.content, it.images, shotPart));
          }
          failedSteering.length = 0;
        }
      }
      full = res.text;
      files = [...new Set([...files, ...res.files])];
    } catch (err: any) {
      failed = true;
      /**
       * 失败和「用户按了停止」在这儿分手 —— 两边都标红，但**事后必须分得开**：
       *   · 用户按停 = 意图。插件、自动恢复、任何东西都不许把它重新叫起来。
       *   · 上游断掉 = 事故。这才是「该有人管」的那一类。
       *
       * 判据是现成的：用户那条路一定先 abort 了 ctrl，上游断掉时 signal 干净。
       */
      endReason = ctrl.signal.aborted ? 'stopped' : 'failed';
      failCode = String(err?.code || '').trim();
      flushDelta();
      const freshResponse = !responseBuffer.current || responseBuffer.current.phase === 'progress';
      if (freshResponse) startResponse();
      const note = `${freshResponse ? '' : '\n\n'}⚠ ${err?.message ?? err}`;
      const offset = responseBuffer.current?.content.length ?? 0;
      responseBuffer.append(note);
      emit('chat:delta', { panelId, id: assistantId, delta: note, responseId: responseBuffer.current?.id, offset, sequence: responseBuffer.nextSequence() });
    }
    flushDelta();
    const endedAt = Date.now();

    // 收尾：这一轮怎么落的，记清楚再散场（crashed 那条走不到这儿，留给开机扫）
    turnEnd(panelId, endReason, assistantId);
    turnUsage.finish();
    // 这一轮结束了（跑完，或者被中断）：实时账让位给正式那条 stats，
    // 两个都留着会把同一笔账算两遍。
    store.setLiveStats(panelId, null);
    // 正文马上要进 chat 了，实时那一份让位 —— 两边都留着会让插件把同一句话说两遍
    store.setLiveTurn(panelId, null);
    assistant.streaming = false;
    delete assistant.streamSequence;
    assistant.content = full || assistant.content;
    // 正式账包含所有尝试中模型已经报告的用量。
    assistant.stats = accountOf(endedAt - started, files, endedAt);
    // 这一轮怎么收场的：插件按它决定要不要出手（stopped 一律不许自动恢复）
    assistant.endReason = endReason;
    if (failCode) assistant.failCode = failCode;

    const { clean, proposal } = extractEditProposal(assistant.content);
    if (proposal?.spec) {
      delete proposal.spec.actions;
    }
    assistant.content = clean || assistant.content;
    for (const response of responseBuffer.responses) {
      const parsed = extractEditProposal(response.content);
      response.content = parsed.clean;
    }
    if (responseBuffer.current) {
      assistant.displayContent = responseBuffer.current.phase === 'progress' ? '' : responseBuffer.current.content;
    }
    assistant.edited = Boolean(proposal) && !failed;
    // 正文里的标记已经剥掉了，这里留一份**账**：渲染层靠它画出"改了什么、为什么"。
    // 不留的话用户只看见面板自己变了 —— 原因一个字都看不到。
    if (proposal && !failed) {
      assistant.panelEdit = {
        title: typeof proposal.title === 'string' ? proposal.title : undefined,
        kind: typeof proposal.kind === 'string' ? proposal.kind : undefined,
        look: proposal.look,
        spec: proposal.spec,
        rationale: typeof proposal.rationale === 'string' ? proposal.rationale : undefined,
      };
    }
    assistant.actions = actions.length ? actions : undefined;
    assistant.toolCalls = toolCalls.length ? toolCalls : undefined;

    const live = store.panel(panelId);
    if (!live) {
      // 面板没了也得把盒子腾干净（重投会失败、接力不会发生，但至少不留悬案）
      finishTurnTail(panelId, { failed: true });
      return outcome({ ok: false, content: assistant.content, edited: false, error: t('面板已关闭') });
    }

    live.chat.push(assistant);

    /*
     * 实测锚点补上**最后这一段回复**：上面那次 onUsage 触发在"模型刚返回"的一刻，
     * 那一次请求不可能包含它自己正在生成的这一句；而下一轮请求会包含。
     * 只补最后一段 —— 更早的那几段在跑动中是逐次实发过的，锚点里已经有了。
     *
     * 不补的后果是界面上的占用**少算最后一段**（长回答能差一两千 token），
     * 补整条 assistant.content 则会**多算**前面几段：两边都不对，所以只补 current。
     */
    contextBudget.finishResponse(live, pick, responseBuffer.current?.content ?? '');

    /**
     * 点点落地：失败/中断 → 红；跑完了但回复最后是个问句 → 黄（它在等你回话）；
     * 其余 → 绿。问句这个判据是刻意挑的最便宜的一种：不值当为它再问一遍模型。
     */
    live.status = failed ? 'error' : /\s*[？?]["'）)】\]]?\s*$/.test(assistant.content.trim()) ? 'confirm' : 'done';

    if (proposal && !failed) {
      live.revisions.push({
        at: turnSnapshot.at,
        kind: turnSnapshot.kind,
        title: turnSnapshot.title,
        look: turnSnapshot.look,
        spec: turnSnapshot.spec,
        note: proposal.rationale ? `${turnSnapshot.note} · ${proposal.rationale}` : turnSnapshot.note,
      });
      // 开启新的调整分支，清空重做栈
      live.redoRevisions = [];
      // 换类型。这一条以前缺席 —— 提案里没有 kind、应用时也不认 kind，
      // 于是"把这个面板改写成番茄钟"这类要求永远落不了地：类型原地不动，
      // 界面上什么都不会变，而模型会以为自己改好了。
      if (typeof proposal.kind === 'string' && proposal.kind) live.kind = proposal.kind;
      if (typeof proposal.title === 'string' && proposal.title) live.title = proposal.title;
      if (proposal.look) live.look = { ...live.look, ...proposal.look };
      if (proposal.spec) {
        const { actions: _discarded, ...cleanSpec } = proposal.spec;
        live.spec = { ...cleanSpec, actions: [] };
      }
      if (live.kind === 'chat' && live.spec?.actions?.length) {
        live.spec.actions = [];
      }
      if (proposal.chatSide === 'left' || proposal.chatSide === 'right' || proposal.chatSide === null) {
        if (proposal.chatSide === null) delete live.chatSide;
        else live.chatSide = proposal.chatSide;
      }
      if (typeof proposal.chatWSide === 'number') live.chatWSide = proposal.chatWSide;
      /**
       * 面板定型这一瞬，顺手把**头像家族**定下来，冻进 look.avatarKey。
       *
       * 时机只有一次：标题刚落地（新面板 → 有了名字）。此后无论改标题还是
       * 再给关键词都不重算 —— 列表里的脸跳一下，用户会以为认错了面板。
       *
       * 模型只给 2~3 个中文短词（keywords），**永远看不见那 84 个文件名**：
       * 词认不出来就当没给，退回 kind / 标题，再不济 misc。任何一步都不阻塞。
       */
      if (live.title !== t('新面板') && !live.look?.avatarKey) {
        const fam = matchPanelAvatarFamily({
          keywords: proposal.keywords,
          kind: live.kind,
          title: live.title,
        });
        live.look = { ...live.look, avatarKey: fam };
      }
    }
    store.save();
    refresh();
    emit('chat:message', { panelId, message: assistant });
    // 容器收工 —— 顺序是刻意的：等这条带图的回复先落进对话，再撤掉临时那个圈。
    // 反过来的话，图会在界面上闪一下不见、又随消息冒出来。
    liveClear(panelId);

    // 面板命名兜底：若标题仍为默认的「新面板」且未在提案中改名，后台静默自动总结标题
    if (!failed && live.title === t('新面板') && !proposal?.title) {
      /*
       * **只认人说的话**（isHumanMessage）：chat 里 role:'user' 的不止是用户 ——
       * 每轮开头先塞进去的 refs（本轮可用工具与技能清单）和 ctx（面板与插件上下文）
       * 也挂在这个角色上。从前这里只判 role，于是「用户开口的第一句」永远是
       * 「（本轮可用工具与技能清单）」：标题被起成「工具与技能清单」、
       * 头像按关键词挑成不相干的那一族，全是从这一行开始的。
       * 一条人话都没有（纯机器触发的那一轮）就不起名 —— 硬起只会起出一个空标签。
       */
      const firstUserMsg = live.chat.find((m) => isHumanMessage(m))?.content?.slice(0, 300) || '';
      const assistantSnippet = assistant.content.slice(0, 300);
      if (firstUserMsg) {
        (async () => {
          try {
            const modelCfg = store.modelForPanel(panelId);
            if (!modelCfg.apiKey || !modelCfg.baseUrl) return;
            /*
             * 标题是**用户看得见**的那一行，所以它跟着界面语言走 —— 英文界面下再生成一个
             * 中文标题，用户列表里就是一排中文字（这条自动起名的路以前就是这么漏的）。
             * 关键词反过来：它只喂给 matchPanelAvatarFamily 的**中文词典**挑头像，用户永远
             * 看不见，所以两种语言下都照样要中文主题词。
             */
            const zh = getLang() !== 'en';
            const titleSys = zh
              ? '你是一个极简总结助手。请根据对话的第一轮内容，生成一个4到10个字的简短面板标题。直接输出标题文字，禁止带引号、书名号、标点符号或任何解释。\n'
                + '只输出一行，格式：标题｜关键词1,关键词2\n'
                + t('关键词是 2~3 个中文主题词（每个 2~4 字，说清这块面板在干什么），用于挑选面板图标；想不到就只输出标题、不写竖线。')
              : 'You are a minimal summarizer. From the first exchange of the conversation, produce a short panel title of 2 to 6 English words, in English. Output the title text only — no quotes, no punctuation, no explanation.\n'
                + 'Output a single line, format: Title|keyword1,keyword2\n'
                + 'The keywords must be 2~3 Chinese topic words (2~4 characters each, saying what this panel does) — they pick the panel icon and are never shown to the user. If you cannot think of any, output only the title and no separator.';
            const userPrompt = zh ? `用户：${firstUserMsg}\n助手：${assistantSnippet}` : `User: ${firstUserMsg}\nAssistant: ${assistantSnippet}`;
            /*
             * 预算是 32 会**起不出名字** —— 这条不是猜的，是实测：
             * 现在这批模型（DeepSeek V4.1 / GLM-5.x 这类带思考的）会把 token 先花在
             * reasoning 上，32 个刚好烧完，`content` 回来是空串、finish_reason=length，
             * askOnce 于是抛「模型没回内容」，被下面那个 catch 静默吞掉，标题就一直
             * 停在「新面板」。实测同一条请求：max_tokens=32 → content=""；
             * max_tokens=200 → 正常出「面板会话命名局限」。
             * 200 是"够它想完再说一句"的下限，不是拍脑袋 —— 一句话标题要不了多少。
             */
            let generated = '';
            try {
              generated = await askOnce(modelCfg, titleSys, userPrompt, { maxTokens: 200 });
            } catch (e: any) {
              /*
               * 不许再静默。这条路以前整条断掉，盘上一点痕迹都不留：面板一片「新面板」、
               * 日志里一个字都没有，只能靠人肉眼发现标题没变。现在至少留一行。
               * 起不出名字就把默认标题留着 —— 这不算错误，主流程照旧往下走。
               */
              console.warn('[面板命名] 起名请求失败，标题保持默认：', e?.message ?? e);
              return;
            }
            // 一行两段：`标题｜关键词1,关键词2`。关键词是**可选**的 —— 它没给就整块退到 kind/标题，
            // 所以绝不能因为解析不出来就丢掉标题（标题才是这一段真正要办的事）。
            const [rawTitle, rawKw] = String(generated || '').split(/[｜|]/);
            const cleanTitle = String(rawTitle || '').replace(/["'《》【】\n\r]/g, '').trim().slice(0, 20);
            const keywords = String(rawKw || '')
              .split(/[,，、\s]+/)
              .map((s) => s.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').trim())
              .filter((s) => s.length >= 2)
              .slice(0, 3);
            /*
             * 最后一道门：**机器标签不许成为面板名**。
             *
             * 输入已经只取人话了（见 isHumanMessage），但模型仍然可能照着历史里
             * 那些 refs / ctx 消息起一个「工具与技能清单」—— 那是它读到的第一段，
             * 字数又正好符合那个 4~10 字的约定。这种标题落盘之后会一直挂着，
             * 比"新面板"糟得多（用户看着它永远不知道自己在聊什么）。
             * 命中就不改名，标题留在「新面板」，用户下一次开口会再起一次。
             */
            if (cleanTitle && !isMachineLabel(cleanTitle)) {
              const current = store.panel(panelId);
              if (current && current.title === t('新面板')) {
                current.title = cleanTitle;
                // 兜底起标题这条路上顺手把头像也定了 —— 白捡一次判断，不多花一次调用
                if (!current.look?.avatarKey) {
                  current.look = {
                    ...current.look,
                    avatarKey: matchPanelAvatarFamily({
                      keywords,
                      kind: current.kind,
                      title: cleanTitle,
                    }),
                  };
                }
                current.updatedAt = Date.now();
                store.save();
                refresh();
              }
            }
          } catch (e: any) {
            /*
             * 不许再静默。这个 catch 以前是个空壳，结果"起名这条路整条断掉"
             * 在盘上一点痕迹都不留 —— 面板一片「新面板」，日志里一个字都没有，
             * 只能靠人肉眼发现标题没变。现在至少留一行，能顺着它查到原因。
             * 主流程照旧不受影响：起不出名字就把默认标题留着，这不算错误。
             */
            console.warn('[面板命名] 自动起名没成功，标题保持默认：', e?.message ?? e);
          }
        })();
      }
    }

    /**
     * 这一轮还有没领走的插话吗 —— 有就说明它是**被中断**收场的（正常路径上
     * 边界二号已经把插话都领走了）。收摊 + 接力都交给 finishTurnTail，
     * 理由见它上面那段 —— 几条提前返回的路也得走同一份。
     */
    finishTurnTail(panelId, { failed });

    return outcome({ ok: !failed, content: assistant.content, edited: Boolean(proposal) && !failed,
      ...(failed ? { error: assistant.content, endReason } : {}) });
    } catch (error: any) {
      // 兜底：**非正常路径也别丢话**。走到这儿说明不是"跑完/被中止"那种收场，
      // 那两处各自都会收摊；这里是意外抛错 —— 盒子里的插话同样得重投回队列。
      settleSteering(panelId);
      turnEnd(panelId, ctrl.signal.aborted ? 'stopped' : 'failed', assistantId);
      store.setLiveStats(panelId, null);
      store.setLiveTurn(panelId, null);
      liveClear(panelId);
      const current = store.panel(panelId);
      if (current) current.status = 'error';
      store.save();
      refresh();
      return outcome({ ok: false, error: String(error?.message || error), endReason: ctrl.signal.aborted ? 'stopped' : 'failed' });
    } finally {
      opts?.signal?.removeEventListener('abort', abortFromParent);
      try {
        try { if (ctrl.signal.aborted) tasks.cancelRun(assistantId); }
        finally { if (opts?.taskId) tasks.finish(opts.taskId, assistantId, { ...(taskOutcome || { ok: false, error: '执行未正常结算' }), tokens: assistant.stats?.total }); }
      } finally {
        try { finishTurnJournal(panelId, assistantId); }
        finally { setRunning(panelId, null, undefined, assistantId); }
      }
    }
  };

  // A distinct native channel keeps older hosts from treating a text-only request as a normal send.
  rawIpcMain.handle('chat:sendTextOnly', (event, panelId: unknown, text: unknown, identity: unknown) => {
    const fail = (error: string) => ({ ok: false, accepted: false, error });
    if (typeof text !== 'string' || !text.trim()) return fail(t('没内容可发'));
    const scope = identity as { workspace?: unknown; createdAt?: unknown } | null;
    if (typeof panelId !== 'string' || !panelId || typeof scope?.workspace !== 'string'
      || typeof scope.createdAt !== 'number' || !Number.isFinite(scope.createdAt)
      || scope.workspace !== store.state.workspace || store.panel(panelId)?.createdAt !== scope.createdAt
      || !draftMedia.isOwnedBy(panelId, draftOwnerFromEvent(event))) {
      return fail(t('当前窗口无法发送这段文字，请切回原会话重试。'));
    }
    if (draftMedia.hasDraftReads(panelId)) return { ...pendingReadFailure(), accepted: false };
    // doSend reaches onAccepted synchronously after appending the user's message, before it awaits a reply.
    return new Promise<{ ok: boolean; accepted: boolean; error?: string }>(finish => {
      void doSend(panelId, text.trim(), undefined, {
        onAccepted: () => finish({ ok: true, accepted: true }),
      }, true).then(
        result => finish(fail(('error' in result && result.error) || t('未能确认文字已发送，请核对对话后重试。'))),
        error => finish(fail(submissionFailure(error).error)),
      );
    });
  });

  ipcMain.handleWithSource('chat:send', async (source, event, panelId: string, text: string, images?: string[], mentionOffset?: number, draft?: unknown) => {
    if (source === 'rpc') return doSend(panelId, text, images, { mentionOffset });
    const submission = nativeDraftSubmission(panelId, draft, event);
    if (draft && draftMedia.hasDraftReads(panelId)) return submission.finish(pendingReadFailure());
    try {
      const result = await doSend(panelId, text, images, { mentionOffset, onAccepted: submission.onAccepted }, true);
      return submission.finish(result);
    } catch (error) {
      return submission.finish(submissionFailure(error));
    }
  });
  /**
   * 改一句说过的话 —— **只改文字**，不动它后面的对话。
   *
   * 两件事必须一起做，少一件就等于没改：
   *   · `content` 是界面上和存档里的那句；
   *   · `sent` 是**当时真正发给模型的那一份**（含运行时快照前缀），回放历史用它。
   * 以前只改了 content，于是界面看着改了、模型那边读到的还是旧话。
   *
   * sent 不清掉而是**重算不了**（快照里有秒级时间、当轮的工具与技能清单），
   * 所以直接删字段，让回放退回 content —— 历史那一份就当它是句普通旧话。
   */
  ipcMain.handle('chat:edit', (_e, panelId: string, msgId: string, text: string) => {
    const p = store.panel(panelId);
    if (!p) return { ok: false, error: t('面板不存在') };
    const msg = p.chat.find((m) => m.id === msgId);
    if (!msg) return { ok: false, error: t('找不到那条消息（它可能已经被清掉了）') };
    if (msg.role !== 'user') return { ok: false, error: t('只有自己说的话能改') };
    const next = String(text ?? '').trim();
    if (!next) return { ok: false, error: t('改完是空的，没保存') };
    if (next === msg.content) return { ok: true };
    const mentionOffset = keptMentionOffset(msg.content, next, msg.mentionOffset);
    msg.content = next;
    if (mentionOffset) msg.mentionOffset = mentionOffset;
    else delete msg.mentionOffset;
    // 删掉旧的「实发正文」：它带着那一刻的时间与本轮清单，重算不了，留着就是旧话
    delete msg.sent;
    p.chatEditRevision = (p.chatEditRevision ?? 0) + 1;
    store.save();
    refresh();
    return { ok: true };
  });
  /**
   * 从某一句重跑：历史截到它之前，再用这条（可带新文字）跑一轮。
   *
   * 旧的那条**不留下** —— 它已经被截掉了，新的一句会占回同一个位置（时间戳重新算）。
   * 图片跟着带过去：改的通常是文字，图还是原来那几张。
   */
  ipcMain.handleWithSource('chat:resend', async (source, _e, panelId: string, msgId: string, text?: string, offset?: number) => {
    const p = store.panel(panelId);
    if (!p) return { ok: false, error: t('面板不存在') };
    const msg = p.chat.find((m) => m.id === msgId);
    if (!msg) return { ok: false, error: t('找不到那条消息（它可能已经被清掉了）') };
    if (msg.role !== 'user') return { ok: false, error: t('只有自己说的话能重跑') };
    const body = typeof text === 'string' ? text.trim() : msg.content;
    if (!body) return { ok: false, error: t('改完是空的，没发出去') };
    const mentionOffset = Math.max(mentionStart(body, offset), keptMentionOffset(msg.content, body, msg.mentionOffset) ?? 0);
    return doSend(panelId, body, msg.images, { editOf: { msgId }, mentionOffset }, source === 'native');
  });
  // 插件用同一条对话流程向面板发消息。
  setChatSender((panelId, text, images, opts) => doSend(panelId, text, images, opts));
  // 插件要"排一句队"走这条（跟聊天区那个待发队列同一份账、同一处接力）
  setChatEnqueuer((panelId, text, images) => enqueue(panelId, text, images));
  setTaskApi(tasks);
  // 面板状态里那个「还差几件派出去的活」也要读这本账（见 awaitingMap）
  taskApiRef = tasks;
  // 开机先把账算一遍：上次进程要是在半路没了，留下的未结算任务不该被当成"已交付"
  scheduleAwaiting();
  ipcMain.handle('tasks:list', (_e, panelId: string) => tasks.list(panelId));
  ipcMain.handle('tasks:get', (_e, id: string, panelId: string) => tasks.get(id, panelId));
  ipcMain.handle('tasks:cancel', (_e, id: string, panelId: string) => tasks.cancel(id, panelId));
  ipcMain.handle('tasks:accept', (_e, id: string, panelId: string, note?: string) => tasks.accept(id, panelId, note));
  /**
   * 插件往面板里送**状态变更**的那条路（api.send 带 steer）。
   *
   * 分流只有两句，但这两句以前散在每个插件作者手里：
   *   · 面板正跑着 → 进插话盒子，模型走到下一个边界就读到。
   *     **不能再起一轮** —— 两轮同时写一块面板，谁的结果都不可信（delivery-alert
   *     原来就是靠手写一句 status 判断绕开的，绕不好就撞上这事）。
   *   · 面板闲着 → 起一轮，就是普通 send。
   *
   * steer 那条一律 silent：状态变更是**系统报的**，不是用户说的话。
   */
  setChatSteerer((panelId, text) => {
    if (running.has(panelId)) {
      const r = steering.push(panelId, text, undefined, { system: true });
      return Promise.resolve(r.ok ? { ok: true } : { ok: false, error: r.error });
    }
    return doSend(panelId, text, undefined, { silent: true });
  });
  /**
   * 插件问"这一块真在跑吗" —— 答案就是这张内存表（见 store 里那段：落盘的
   * status 会在进程被杀时永久停在 working，拿它当守卫会把用户的话静默吞掉）。
   */
  setRunningProbe((panelId) => running.has(panelId));
  /**
   * 插件问模型一句话：**用这个面板自己选中的模型**（跟会话区同一个 pick、同一份密钥）。
   * 走的是核心那条现成的模型通道，不是插件自己连接口 —— 密钥不出主进程。
   */
  setModelAsker(async (panelId, spec) => {
    /**
     * 用哪个模型：**调用方指定了 pick 就用它**（软件里已配的任意一个），没指定就跟着
     * 这块面板选的走。指定那个认不出来（提供方被删、模型被去掉）时退回面板自己那个 ——
     * 别让"挑了个已经没了的模型"变成出图失败。
     * 密钥在这一层解出来，插件那侧永远只有 pick 这个字符串。
     */
    const mine = store.modelForPanel(panelId);
    const want = spec.pick ? resolvePick(spec.pick) : null;
    const baseCfg = want ? { ...want } : mine;
    const cfg = { ...baseCfg, think: spec.think !== undefined && spec.think !== '' ? spec.think : store.thinkFor(panelId) };
    return askOnce(cfg, spec.system || '', spec.user, { maxTokens: spec.maxTokens, signal: spec.signal });
  });
  setModelStreamer(async (panelId, spec) => {
    const mine = store.modelForPanel(panelId);
    const want = spec.pick ? resolvePick(spec.pick) : null;
    const baseCfg = want ? { ...want } : mine;
    const cfg = { ...baseCfg, think: spec.think !== undefined && spec.think !== '' ? spec.think : store.thinkFor(panelId) };
    const now = Date.now();
    const msgs: ChatMessage[] = [];
    if (spec.system) msgs.push({ id: 'vn-sys', role: 'system', content: spec.system, createdAt: now });
    for (let i = 0; i < (spec.messages || []).length; i++) {
      const m = spec.messages[i];
      if (!m || !m.content) continue;
      msgs.push({
        id: `vn-m-${i}`,
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content),
        createdAt: now + i + 1,
      });
    }
    let errText = '';
    const out = await streamChat(
      msgs,
      {
        onDelta: (d) => spec.onDelta?.(d),
        onReasoning: (r) => spec.onReasoning?.(r),
        onDone: () => {},
        onError: (e) => { errText = e; },
      },
      spec.signal,
      cfg,
    );
    if (errText && !out) throw new Error(errText);
    return out;
  });
  const contextUsageOf = (panelId: string) => contextBudget.usageOf(panelId);
  // 两条出口：广播（界面自己画那一行）与插件 API（用量类插件也看得到）
  store.setContextSource(contextUsageOf);
  setContextUsageSource(contextUsageOf);


  // 给插件看的模型清单（脱敏）—— 画布那些"过 LLM 用哪个模型"的选择器照它画
  setModelCatalog(() => {
    /**
     * 发出去之前再挡一道：`p.models` 不是数组就当作空目录，**绝不让一个坏条目
     * 把整份清单连根带走**。以前这里是 `p.models.map(...)` —— 只要有一个提供方的
     * models 不是数组（旧配置、手改文件、插件直写），这里当场抛，插件那侧只看得见
     * "模型清单是空的"（调度中心的模型下拉只剩一个占位符就是这么来的）。
     */
    try {
      return catalog().map((p) => ({
        key: p.key,
        label: p.label,
        hasKey: p.hasKey,
        models: (Array.isArray(p.models) ? p.models : []).map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow })),
      }));
    } catch (e) {
      console.error('[提供方] 清单发不出去：', e);
      return [];
    }
  });
  // 插件替远程新建/打开面板之后也得让界面跟上 —— 和上面同一批"塞进来"的做法
  /**
   * 插件登记提供方走这里 —— 核心分流：配置进 providers.json，密钥进 credentials.json。
   * 插件不再自己写配置文件，于是"密钥明文躺在 providers.json 里"这条旁路就没有了。
   */
  setProviderUpserter((p) => {
    if (!p?.key || !p.baseUrl) return false;
    try {
      const existing = loadProviders().find((x) => x.key === String(p.key));
      const incoming = Array.isArray(p.models) ? p.models : [];
      /** 用户在设置里动过这份目录（加过自己的模型）—— 那份就算用户的，插件不许整份盖掉 */
      /* 判据是"这个提供方已存在"，不是"它的目录非空" —— 空目录是用户的明确意思（这些不要），
         跟"从没配过"不是一回事。以前用 length>0，于是删空之后走 :incoming 分支，
         插件那份全量清单把删掉的模型又全塞回来（"删了又全回来"就是这么来的）。
         插件明确说"照我这份来"（replaceModels）时也走 incoming —— 那正是用户在面板上
         亲手勾的那份，哪怕它是空的。 */
      const hasCustomModels = !p.replaceModels && !!existing && Array.isArray(existing.models);
      /**
       * 用户那份照旧一个字不动（不增、不删、不覆盖它自己的字段），只把同一 id 的
       * contextWindow 同步进来 —— 那是插件才知道的客观值，而压缩阈值正拿它当分母。
       * 整份盖掉会把用户手加的模型和改过的单价一起冲走，所以这里只补这一个字段。
       */
      const models = hasCustomModels
        ? existing!.models.map((m) => {
            const n = incoming.find((x) => x.id === m.id);
            const ctx = Number(n?.contextWindow);
            return Number.isFinite(ctx) && ctx > 0 && m.contextWindow !== Math.floor(ctx)
              ? { ...m, contextWindow: Math.floor(ctx) }
              : m;
          })
        : incoming;
      upsert({
        key: String(p.key),
        label: String(p.label || p.key),
        api: String(p.api || 'openai-completions'),
        baseUrl: String(p.baseUrl),
        apiKey: String(p.apiKey || ''),
        models,
      });
      refresh();
      return true;
    } catch (e) {
      console.error('[提供方] 插件登记失败：', e);
      return false;
    }
  });
  /** 插件取一个已配提供方的密钥（只在主进程用） */
  setCredentialReader((k) => credentialOf(k));
  /** 插件把自己那把钥匙存进凭据库 —— 别落在明文的插件参数里 */
  setCredentialWriter((slot, value) => setCredential(slot, value));
  setRefresher(refresh);
  setPanelFocuser(id => !HEADLESS && focusLivePanel(id));

  // ———————————————————— 排队与插话（两条语义不同的边界）
  /** 排队：先摆着，这一整轮跑完自动接着发 */
  ipcMain.handleWithSource('chat:enqueue', (source, event, panelId: string, text: string, images?: string[], mentionOffset?: number, draft?: unknown) => {
    if (source === 'rpc') return enqueue(panelId, text, images, { mentionOffset });
    const submission = nativeDraftSubmission(panelId, draft, event);
    if (draft && draftMedia.hasDraftReads(panelId)) return submission.finish(pendingReadFailure());
    try {
      return submission.finish(enqueue(panelId, text, images, { userInitiated: true, mentionOffset, onAccepted: submission.onAccepted }));
    } catch (error) {
      return submission.finish(submissionFailure(error));
    }
  });
  /** 插话：直接送进**此刻正在跑**的那一轮，等它手头这一步做完就读到 */
  ipcMain.handleWithSource('chat:steer', (
    source, event, panelId: string, text: string, images?: string[], want?: string, clientId?: string, mentionOffset?: number, draft?: unknown,
  ) => {
    if (source === 'rpc') return steerIn(panelId, text, images, want, clientId, false, mentionOffset);
    const submission = nativeDraftSubmission(panelId, draft, event);
    if (draft && !steering.hasSeen(panelId, clientId) && draftMedia.hasDraftReads(panelId)) {
      return submission.finish(pendingReadFailure());
    }
    try {
      return submission.finish(steerIn(panelId, text, images, want, clientId, true, mentionOffset, submission.onAccepted));
    } catch (error) {
      return submission.finish(submissionFailure(error));
    }
  });
  /** 插队：把排队里某一条提到插话盒子里 —— 队还是要排，但这条先插进去 */
  ipcMain.handleWithSource('chat:queueSteer', (source, _e, panelId: string, id: string, want?: string) =>
    promoteQueue(panelId, id, want, source === 'native'));
  /** 从队列里删掉一条（还没发出去的才删得掉） */
  ipcMain.handle('chat:queueRemove', (_e, panelId: string, id: string) => outbox.remove(panelId, id));
  ipcMain.handleWithSource('chat:queueEdit', (source, _e, panelId: string, id: string, text: string) =>
    outbox.edit(panelId, id, text, source === 'native'));
  /** 界面挂载时问一次：这个面板现在还排着什么、插着什么 */
  ipcMain.handle('chat:outbox', (_e, panelId: string) => ({
    queue: outbox.view(panelId),
    steer: steering.view(panelId),
    /**
     * 此刻在跑的那一轮（空串 = 没在跑）。
     *
     * 界面挂载后**必须**拿到它才能约束插话 —— 不然"我点的时候等的是哪一轮"
     * 就没得比：切标签回来重挂的那一下（组件整个重建）如果不知道 runId，
     * 之后每一次插话都会退化成"随便哪一轮"。running 表是真源，这里顺手带一份。
     */
    runId: running.get(panelId)?.runId ?? '',
  }));

  /**
   * 界面挂载时问一句：现在哪些面板还在跑、跑到哪儿了。
   * 切标签会把面板组件卸载重挂，光知道"在跑"不够 —— 已经吐出来的正文也要接上，
   * 不然它回来之后从半截开始往下写。
   */
  /**
   * 界面切标签回来（组件卸载重挂）时问一句：那些进行中的容器还在不在。
   * 光靠广播的话，切走再切回来这段进度就全丢了 —— 重挂之后什么都不显示。
   */
  ipcMain.handle('chat:liveState', (_e, panelId: string) => liveView(panelId));

  ipcMain.handle('chat:running', () =>
    [...running.entries()].map(([panelId, r]) => {
      const response = r.msg.responses?.[r.msg.responses.length - 1];
      return {
        panelId, id: r.msg.id, text: r.msg.content, sequence: r.msg.streamSequence ?? 0,
        streamText: response ? (response.phase === 'progress' ? '' : response.content) : r.msg.content,
        responseId: response?.id,
        responses: r.msg.responses?.filter((item) => item.phase === 'progress')
          .map(({ toolCalls: _calls, ...item }) => item),
      };
    }),
  );

  ipcMain.handle('chat:stop', (_e, panelId: string) => {
    const entry = running.get(panelId);
    try { if (entry) tasks.cancelRun(entry.runId); }
    finally { running.cancel(panelId); }
    // 中断也要立刻标红 —— abort 抛进 catch 还要等它把当前那口吐完
    const p = store.panel(panelId);
    if (p) {
      p.status = 'error';
      store.save();
      refresh();
    }
    return true;
  });

  /** 给回复点赞/点踩（同一个再点一次就取消） */
  ipcMain.handle('chat:rate', (_e, panelId: string, messageId: string, rating: 'up' | 'down') => {
    const panel = store.panel(panelId);
    const msg = panel?.chat.find((m) => m.id === messageId);
    if (!msg) return false;
    const cur = msg.stats?.rating ?? null;
    msg.stats = { ...(msg.stats ?? {}), rating: cur === rating ? null : rating };
    store.save();
    refresh();
    return true;
  });

  /** 界面挂载时问一句：这个面板有没有待用户点头的请求（换窗口、刷新之后也找得回来） */
  ipcMain.handle('chat:asks', (_e, includeDetails?: boolean) =>
    [...pendingAsk.entries()]
      .map(([panelId, a]) => {
        const v = askView(a);
        if (!v) return null;
        const p = store.panel(panelId);
        return { panelId, title: p?.title || panelId, text: v.text, confirm: v.confirm, ...(includeDetails === true ? { ask: v } : {}) };
      })
      .filter(Boolean),
  );

  /** 界面挂载时问一句：这个面板有没有待用户点头的请求（换窗口、刷新之后也找得回来） */
  ipcMain.handle('chat:askState', (_e, panelId: string) => ({
    ask: askView(pendingAsk.get(panelId)),
    restartArmed: isRestartArmed(),
  }));

  /**
   * 用户按下「确认」—— 插件那个 `then` 只有这一条发起路径。
   *
   * 跑的是 runToolConfirmed（**不过插件钩子**）：请求本来就是钩子提的，
   * 回头再问一遍就是个死循环。
   */
  ipcMain.handle('chat:askConfirm', async (_e, panelId: string, answer?: any) => {
    const ask = pendingAsk.get(panelId);
    if (!ask) return { ok: false, error: t('没有待确认的请求。') };
    /*
     * 三件事同时成立时**不能**拦：
     *   · 这是一条结构化问答（ask.questions）；
     *   · 模型正卡在一次工具调用上等人回答 —— 这一轮本来就是 running 的；
     *   · 用户答的正是那道题。
     * 那种情况下 running.has() 拦的是'别人的一轮'才该拦。
     * 老路（请用户点头、点头之后跑一次工具）仍然照拦：那一次调用真可能把进程收掉。
     */
    const blocked = running.has(panelId) && !ask.live && !(ask.questions && ask.questions.length);
    if (blocked) {
      return { ok: false, error: t('这一轮还没写完 —— 等它停下再点，否则这段回复会跟着进程一起没。') };
    }
    // 用户提交的答案原样并进 then.args：插件那个 then.tool 就是来收这一份的
    if (answer !== undefined) {
      ask.then.args = { ...(ask.then.args || {}), ...((answer && typeof answer === 'object') ? answer : { answer }) };
    }
    /*
     * 同一件事（重启）别处也躺着一条时：**把别处那几条清掉，这一条照常执行**。
     *
     * 从前这里是「删掉自己这条、return ok」—— 用户点了「确认重启」，界面上那条
     * 请求消失了、重启却没发生，看着就是「点了没用」。
     * 用户按下这个键的意思只有一个：现在重启。所以既清掉重复的，也必须真的重启一次。
     */
    /*
     * 孪生去重只对"同一件事"（重启）成立。结构化问答是按面板各问各的 ——
     * 两块面板同时等人回答时，同一把 then.tool 会互相认成孪生而把对方清掉，
     * 那正是"A 的活被 B 接走"的串味来路，所以问答一律不参与去重。
     */
    const twin = (ask.questions && ask.questions.length) || ask.then.tool === 'set_panel_mode'
      ? undefined
      : [...pendingAsk.entries()].find(
          ([pid, a2]) => pid !== panelId && a2.then.tool === ask.then.tool,
        );
    if (twin) {
      for (const [pid, other] of [...pendingAsk.entries()]) {
        if (pid === panelId || other.then.tool !== ask.then.tool) continue;
        if (pendingAsk.take(pid, other)) {
          toAllWindows('chat:ask', { panelId: pid, ask: null, restartArmed: isRestartArmed() });
        }
      }
    }
    await runPending(panelId, ask);
    return { ok: true };
  });

  /**
   * 用户选了「等所有会话结束」：不立刻做，把它就地挂起来，核心替它盯着时机。
   *
   * 为什么这件事留在核心：判"整个软件还有没有会话在跑"要那份内存里的 running 表，
   * 插件没有钩子看得到（见 plugins.ts 的 AskSpec.defer）。插件只管说"多这个按钮、
   * 按钮上写什么"，什么时候动手是核心的事。
   */
  ipcMain.handle('chat:askDefer', (_e, panelId: string) => {
    const ask = pendingAsk.get(panelId);
    if (!ask) return { ok: false, error: t('没有待确认的请求。') };
    // 结构化问答天生要当场答（模型正卡着等）—— '等全部会话结束'对它没有意义
    if (ask.questions && ask.questions.length) return { ok: false, error: t('这个问题要现在回答。') };
    ask.armed = true;
    // 同一件事（重启）只该挂一次：别的面板上要是也躺着一条没点的重启请求，
    // 就跟着一起挂起来 —— 否则它们会一直摆在那儿等用户逐个点，越堆越多。
    const sameKind = ask.then.tool === 'restart_project';
    if (sameKind) {
      for (const [pid, other] of pendingAsk.entries()) {
        if (pid !== panelId && other.then.tool === 'restart_project') other.armed = true;
      }
    }
    for (const [pid, other] of pendingAsk.entries()) {
      if (sameKind && other.then.tool !== 'restart_project') continue;
      toAllWindows('chat:ask', { panelId: pid, ask: askView(other), restartArmed: isRestartArmed() });
    }
    watchDefer();
    return { ok: true };
  });

  /** 用户按下「先不」—— 请求作废，并且留下一条记录 */
  ipcMain.handle('chat:askCancel', async (_e, panelId: string) => {
    const ask = pendingAsk.take(panelId);
    if (!ask) return false;
    toAllWindows('chat:ask', { panelId, ask: null, restartArmed: isRestartArmed() });
    /*
     * 换档被拒：只把正卡着的那次 request_mode 解开，**不往对话里塞纸条** ——
     * 它是这一轮中间发生的事，回执已经交给模型了；再 push 一条会插在流式输出中间，
     * 把历史顺序搅乱（对话里也会多出一条“拒绝”的噪声）。
     */
    if (ask.then.tool === 'set_panel_mode') {
      const target = String(ask.then.args?.mode ?? '') as PanelMode;
      if (MODE_TIER[target] !== undefined) noteDenial(panelId, target);
      ask.finishMode?.(t('用户选了「拒绝」 —— 档位没变。按现在这一档把能做的做到位，别反复申请。'));
      refresh();
      return true;
    }
    /*
     * 撤掉的是**重启请求**：那一闸放开了，被它挡住的队列必须现在回头推一遍。
     * 不推的话那些任务永远停在 queued（不报错、不超时、不通知）—— 用户看到的就是
     * "派单发出去了，员工一个字都不动"。理由详见 resumeQueues 那一段注释。
     */
    if (ask.armed && ask.then.tool === 'restart_project') resumeQueues();
    /*
     * 结构化问答：用户点「不回答，跳过」时**必须把挂着的那次调用解开** ——
     * 模型正卡在 ask_user_question 上等它。不解开的话这次调用会一直挂到
     * timeoutMs 超时，界面上看着就是「点了跳过，模型还在那儿发呆」。
     * 老路（请用户点头）没有等待者，照旧只落一张纸条。
     */
    if (ask.questions && ask.questions.length) {
      const out = await runToolConfirmed(
        ask.then.tool,
        { ...(ask.then.args || {}), cancelled: true },
        { panelId, host: ask.host, kind: ask.kind },
      );
      const skipped: ChatMessage = {
        id: W.newId('m'),
        role: 'tool',
        content: `**${ask.cancel}** —— ${out}`,
        createdAt: Date.now(),
      };
      store.panel(panelId)?.chat.push(skipped);
      store.save();
      refresh();
      toAllWindows('chat:message', { panelId, message: skipped });
      return true;
    }
    // 换档（set_panel_mode）已在上面提前 return 处理掉了，走到这里的都是“真的事”
    const note: ChatMessage = {
      id: W.newId('m'),
      role: 'tool',
      content: `**${ask.cancel}**：${ask.then.tool} 没有执行。`,
      createdAt: Date.now(),
    };
    store.panel(panelId)?.chat.push(note);
    store.save();
    refresh();
    toAllWindows('chat:message', { panelId, message: note });
    return true;
  });
}

/**
 * **这份软件自己所在的目录** —— 当前跑的这份代码的仓库根（`app.getAppPath()`）。
 *
 * 为什么要它：工作区记在 userData 的 workspace.json 里，而那个目录在仓库**外面** ——
 * 重装、重建、重新 clone 一份都不动它。于是"新建一份仓库、把软件整个重建一遍"，
 * 起来还是指着原来那条路（那个目录也许早没了、也许根本是别的项目），
 * 界面上的表现就是工作区不对、里面什么都扫不到。
 *
 * 只有这个目录确实是 ensoul 的一份 checkout 时才认它 —— 打包成安装包之后
 * getAppPath() 指的地方不会是仓库，那时返回空串，界面也就不提这回事。
 */
function selfCheckoutDir(): string {
  let dir = '';
  try {
    dir = appDir();
  } catch {
    return '';
  }
  if (!dir) return '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string };
    if (pkg?.name !== 'ensoul') return '';
    if (!fs.existsSync(path.join(dir, 'plugins'))) return '';
    return dir;
  } catch {
    return '';
  }
}

/** 那条记录的路径现在还是个目录吗 */
function dirAlive(dir: string): boolean {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') app.dock?.setIcon(path.join(appDir(), 'assets', 'icon.png'));
  // 只在 mac 上装菜单：win 上是空操作，开机这一下完全没影响
  installAppMenu();
  // 改名字（anycode → Ensoul）留下的旧数据先搬过来 —— **必须在 store.load() 之前**，
  // 它要读的 workspace.json / providers.json 现在住在旧目录里
  migrateUserData();
  store.load();
  // 界面的缩放乘区：窗口还没建就得读回来，否则第一帧会先按 100% 画一遍再跳
  loadZoom();
  // 语言：同样要在窗口建起来之前定下来 —— 原生菜单、插件 label 第一眼就要是对的
  loadLang();
  // 记着的那条工作区还在不在？**不在了就别硬认** —— 认下来只会在界面上造出一个
  // "什么都是空的"的假象（路径拼得出、文件一个也读不到，还不报错）。
  // 这时候退回"这份软件自己所在的目录"——重建出来的这份代码显然就是要在它自己身上干活。
  if (!dirAlive(store.state.workspace)) {
    const self = selfCheckoutDir();
    if (self) {
      console.log(
        `[工作区] 记着的那条路（${store.state.workspace || '空'}）现在不是个目录，换成这份软件自己所在的目录：${self}`,
      );
      store.setWorkspaceRoot(self);
    }
  }
  setFsRoot(store.state.workspace, { trust: true });
  // 工作区里的旧状态目录（.anycode → .ensoul）也顺手搬正
  migrateWorkspaceState(store.state.workspace);
  /*
   * ── 先把窗口立起来，再干那些重活 ─────────────────────────────────────
   *
   * 为什么顺序变成了这样（真踩出来的）：下面那段数据迁移要按文件比对工作区
   * `.ensoul` —— 这个工作区是 4.7 万个文件、3.5 GB（语义搜索那套 Python 环境
   * 加模型就占 3.1 GB）。它原来是**同步**跑在窗口之前，把主进程唯一的这条
   * 事件循环钉死几十秒；渲染层在这期间拿不到任何 IPC，Chromium 又会把那次
   * 还没提交的首帧导航掐掉 —— 界面上就是一块黑屏，而且掐掉之后没人重试，
   * 手动 Ctrl+R 才活。Electron 33 年代这个卡顿还扛得住，44（Chromium 152）
   * 就扛不住了，于是"升个内核就黑屏"。
   *
   * 渲染入口是**同步 root.render()**、不等状态（见 renderer/main.tsx），
   * 所以窗口一立起来就有壳：面板稍后随状态到齐再长出来，比"什么都没有"强得多。
   *
   * 迁移照旧排在插件之前 —— 插件要读的就是迁移刚落下的那份状态，这个先后不能反。
   */
  setUnconfinedSource((panelId) => store.panelFullAccess(panelId));
  // 创造模式的第二落点：这份软件自己的源码树（打包版是空串 = 没有可改的源码树）。
  // 判据与「工作区是不是指着别处」共用同一个函数，两处口径不会漂开。
  setSelfRootSource(() => selfCheckoutDir());
  // 创造模式的第二落点：边界按**档位表**判（第 3 档才放源码树），不要在这里再写一个"=== create"的口径 ——
  // 档位以后若再多一格，这里就不需要跟着改。
  setCreativeSource((panelId) => (MODE_TIER[store.panelMode(panelId)] ?? 2) >= 3);
  registerIpc();
  windows.onCloseRequest = (windowId) => {
    // 关掉浮窗 = 它里面的面板归一化回主窗口，不是删除
    store.attachWindow(windowId);
    refresh();
  };
  // 关掉挂件窗口 = 取消挂件状态、面板摆回停靠树（面板本身不该因为关窗而消失）
  windows.onWidgetClose = (panelId) => {
    store.unwidget(panelId);
    refresh();
  };
  if (!HEADLESS) windows.createMainWindow();
  refresh();

  await workspaceMigration.start(store.state.workspace, store.state.recentWorkspaces ?? [], dirAlive);
  // 根就位之后：把老的单文件拆开、还留在组件本体里的做法搬进工作区的做法文件。
  // 这件事以前挂在「换工作区」那条路上，而启动根本没人走那条路 ——
  // 于是插件和核心都改好了，工作区里却一直是空的。
  store.syncCraftFiles();
  // 上次没选工作区时开过的文件，面板里冻着一句"读取失败" —— 根回来了就重读。
  // 少了这一步，重启之后看到的还是一句早就过期的错，正是"我明明选了工作区"
  store.refreshFailedFiles(readTextVersioned);
  // 上面两步可能刚改过状态，窗口已经开着，得让界面看见（广播幂等）
  refresh();
  loadPlugins(store.disabledPlugins());

  // 常驻 + 托盘。**必须放在主窗口建好之后** —— 托盘的「打开」要有个能叫回来的窗口，
  // 而且托盘菜单是这一层唯一的新入口，建不起来就整个退回老行为（见 daemonActive）。
  // 无头模式跳过：容器里没有系统栏，托盘建不起来；而且它本来就不该被"窗口"叫回来。
  if (!HEADLESS) {
    setupTray({
      // 「打开」= 把主界面叫回来：主窗口还在就顶上来，被关掉了就重建一扇。
      // 与 second-instance / mac 的 activate 共用同一份实现 —— 判据是 main，不是"随便一扇窗"。
      show: () => {
        windows.showMainWindow();
        refresh();
      },
      quit: () => quitApp(),
    });
  }
  // 软重启（app.relaunch + app.exit）**不触发** will-quit（实测只有 quit 事件），
  // 所以那条路上「退出前落盘」得靠这个钩子 —— 不注册的话，最后一次改动会跟着旧进程
  // 一起消失（store 的保存是 250ms 防抖，那一下正落在这个窗口里）。
  onBeforeRelaunch(() => store.flushNow());
  // 界面上那个滑块得知道现在是几倍（乘区由窗口层自己带上，这里只是报个数）
  toAllWindows('ui:zoom', getZoom());
  setTimeout(() => windows.broadcast(), 800);
  // 上一次重启前压着没发出去的那句话：新进程接上界面之后替它发（见 armResumeOutbox）
  bootResumeOutbox();
  // 上一个进程要是在半路上被收掉，收尾那段一次都没跑过 —— 流水条是唯一的凭据
  {
    const crashed = sweepJournal();
    if (crashed) console.warn(`[流水] 上次有 ${crashed} 轮没走完就断了，已记成 crashed`);
  }
  // 轮中被杀的那几步：把步级流水折回 chat，恢复后模型才看得见"干到哪儿了"
  {
    const recovered = reconcileAllTurnTools();
    if (recovered) {
      console.warn(`[步级流水] 收回 ${recovered} 轮中断前的工具记录`);
      refresh();
    }
  }

  app.on('activate', () => {
    if (HEADLESS) return;
    windows.showMainWindow();
    refresh();
  });
});

app.on('window-all-closed', () => {
  if (HEADLESS) return;
  // 常驻模式：窗口全没了也**不退出**。
  //
  // 这一步就是「只在调出界面的时候才是 Electron」的全部实现 —— 窗口连同它的
  // 渲染进程一起销毁（那几百兆当场还回去），主进程留着继续跑：面板状态、插件、
  // 正在跑的会话，一样都不丢。托盘是把它叫回来的入口（见 daemon.ts）。
  //
  // 托盘没建起来时 daemonActive() 是 false，这里退回老行为 —— 没有入口的常驻
  // 会让窗口关掉之后再也打不开，那比直接退出糟得多。
  if (daemonActive()) {
    console.log('[常驻] 窗口已全部关闭 —— 留在后台继续跑，点托盘可以重新打开');
    return;
  }
  if (process.platform !== 'darwin') app.quit();
});

// 正常退出（关窗、Cmd+Q、app.quit）前把工作区落盘。
// store 的保存是 250ms 防抖，退出时那个 timer 很可能还挂着 —— 不兜这一下，
// 最后一次改动就留在内存里没了。强杀的路径（重启自己）在 project.ts 里单独兜。
app.on('before-quit', () => { windows.keepsDraftReads = () => false; });
app.on('will-quit', () => {
  // 走到这儿就是真要走了：先把托盘收掉，别在系统栏里留个点了没反应的僵尸图标
  markQuitting();
  destroyTray();
  // 右栏那些 shell 一起收：这是最后一次能收的机会，走了就没人管它们了
  closeAllTerminals();
  store.flushNow();
});
