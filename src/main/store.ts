import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { userDataPath } from './paths';
import {
  craftDir, craftFileOf, craftOf, craftOwner, craftRefs, craftRemoved, dropCraft, hasCraft,
  legacyCraftFile, personalCraftCount, putCraft, readCrafts, readLegacyCrafts,
} from './store-component-crafts';
import { dropPanelSpace, workspaceRoot } from './fsapi';
import { runtimePath } from './storage';
import type {
  ChatMessage,
  ChatStats,
  ClosedRef,
  ComponentRef,
  DockNode,
  DockTarget,
  FloatingWindow,
  HostKey,
  ModelConfig,
  ModelInfo,
  MentionTarget,
  Panel,
  SketchNode,
  SketchSlot,
  PanelComponent,
  PanelFloat,  PanelKind,
  PanelSpec,
  PluginStatusMenu,
  PanelMode,
  PurgeReport,
  Rect,
  Workspace,
  WorkspaceFull,
} from '../shared/types';
import { MAIN_HOST, DEFAULT_COMPONENT_BAR_MAX, defaultLook, defaultSpec, emptyRect, isComponentPanel, isDerivedPanel, isTabGroup } from '../shared/types';
import type { PanelWidget, RecentPanelClose } from '../shared/types';
import type { FileVersion, VersionedRead } from '../shared/file-version';
import { MISSING_HASH, sameVersion } from '../shared/file-version';
import { readTextFile } from './chat-core';
import { contextWindowOf, describePick, fallbackPick, resolvePick } from './providers';
import * as W from './workspace';
import { isHumanMessage, isMachineLabel } from '../shared/chat-history';
import { t } from '../shared/i18n';
import { mergeNoteText, mergeSpec, type NotePatchResult } from '../shared/desktop-note';
import { ClosedPanelArchive, closedDir, closedFile, panelArchiveSnapshot, writePanelArchiveFile } from './store-panel-archive';
import {
  privatePanelRecord, readWorkspaceSnapshot, redactWorkspaceHistory, restoreWorkspace, workspaceBackupFile, workspaceFile,
} from './store-workspace-file';
import { writeFileAtomic, writeFileAtomicSync } from './atomic-write';
import { clonePanelInstance } from './store-panel-clone';

/**
 * 工作区真源：面板表 + 主窗口停靠树 + 浮窗列表。
 *
 * 磁盘上只有这一份 workspace.json。面板的位置从来不存在面板自己身上，
 * 只存在于树里 —— 所以"拖出去 / 拖回来"改的是树，面板对象本身不动。
 */

/**
 * 把一块面板补全到**渲染层敢读**的程度。
 *
 * 为什么非要有它：渲染层读的是 `panel.spec.actions.length` / `panel.spec.fields.length`
 * （见 renderer/panel/PanelSurface.tsx、registry.tsx）—— 少一个键就是
 * `Cannot read properties of undefined (reading 'length')`，**整块面板当场裂开**。
 *
 * 而面板能从好几条路进来，每条都得补一次，漏一条就是一个必崩的入口：
 *   · 新建（调用方可能只给自己要的那两个字段，比如"开一块网页"只给 body + text）
 *   · 读正文文件（老存档、别的机器搬过来的）
 *   · 从「历史会话」重开（closed/ 里躺了几个月的那份）
 *
 * 以前只在"做法迁回本体"那条路上补过（withCraft），别的路全裸着 —— 这次一起补齐。
 * 补的是**空值**（defaultSpec 给的就是空串/空数组），不会盖掉面板自己有的东西。
 */
function completePanel(p: Panel): Panel {
  return {
    ...p,
    // 老面板上还存着 mode: 'guess' —— 那一格已改名为「创造」。同一个格子换了含义，
    // 读盘时统一归一成 create；不归一的话老面板会出现"四格都不亮"的空档
    // （WORK_MODES 里已经没有 guess 了，界面上找不着那一档）。
    ...((p as { mode?: string }).mode === 'guess' ? { mode: 'create' as PanelMode } : {}),
    look: { ...defaultLook(), ...((p.look || {}) as Panel['look']) },
    spec: { ...defaultSpec(p.kind || 'chat'), ...((p.spec || {}) as Panel['spec']) },
    /*
     * 面板名被起成一句**机器标签**（「工具与技能清单」「工具与插件上下文查看」这类）：
     * 那不是一个名字，是旧版自动起名把「本轮可用工具与技能清单」当成用户第一句话的产物
     * （判据已修，见 shared/chat-history 的 isHumanMessage）。
     * 读盘时当场退回默认的「新面板」—— 下一次用户开口，那条正常的起名路会重新起一个；
     * 不退的话，这块面板就永远顶着机器标签，用户看着永远不知道自己聊的是什么。
     */
    ...(typeof p.title === 'string' && isMachineLabel(p.title)
      // 头像也跟着作废：它是按那些机器关键词挑的（"清单"两个字挑出来的那族），
      // 留着的话重起名字也不会重算（只在"标题刚落地"那一瞬定一次，见 index.ts）
      ? { title: t('新面板'), look: { ...defaultLook(), ...((p.look || {}) as Panel['look']), avatarKey: undefined } }
      : {}),
    /*
     * `chat` 必须补 —— **漏了它就是一个必崩的入口**。
     *
     * 盘上真出现过一块 450 字节、根本没有 chat 键的面板文件（panel-mvwpdmwi-d9）。
     * 读回来之后 `panel.chat` 是 undefined，用户在那块面板里一说话，
     * doSend 的 `panel.chat.push(userMsg)` 当场抛
     * `Cannot read properties of undefined (reading 'push')`。
     *
     * 这个报错**长得还特别像没发出去**：doSend 的 catch 把它当成"这一轮失败"接住，
     * 返回 {ok:false,error}，字被还回输入框、底下挂一行红字 —— 看着像网络问题，
     * 其实是这块面板的存档缺了一格。补在入口这一处，所有读盘的路一起好。
     */
    chat: Array.isArray(p.chat) ? p.chat : [],
    revisions: Array.isArray(p.revisions) ? p.revisions : [],
  };
}
/**
 * **开着的**面板本体也放这儿：一个面板一个文件。
 *
 * 为什么连开着的也要分家：`workspace.json` 是**整份重写**的 —— 保存一次就把整个对象
 * 序列化一遍写下去。十几块面板、几千条对话，一份就是 15 MB；而草稿每 1.5 秒自动保存
 * 一次，等于**边打字边每 1.5 秒重写 15 MB**。拆开之后主文件只剩"谁、在哪、什么状态"
 * （几十 KB），打字只改动当前这一个面板文件 —— 画布那块 6 MB 一个字都不用碰。
 *
 * **内存里照旧是完整的**（`this.ws.panels` 一个字段都不少）：拆分只发生在落盘这一步，
 * 渲染层、插件、布局全都读到和以前一模一样的对象。正因为如此，那六十多处
 * 直接改面板的地方（`panel.chat.push(...)` 之类）一行都不用动 —— 少改一处就是少一处丢数据的风险。
 */
const bodyDir = () => userDataPath('panels');
const bodyFile = (id: string) => path.join(bodyDir(), `${id}.json`);

/**
 * 骨架里**不要**的字段：一块面板可能带着十几万字的对话和几 MB 的压缩存档，
 * 这些只该待在自己那个文件里。别的字段（标题、类型、外观、规格、状态、模型……）
 * 都留在骨架里 —— 它们是"这块面板是什么"，不是"它装了多少东西"。
 */
const BODY_KEYS = ['chat', 'compact', 'revisions', 'redoRevisions'] as const;

/**
 * 广播里每个面板最多带几条助手消息 id（数未读用）。
 *
 * 为什么不是"全带"：一块面板上千条对话，全带就是一串几千个 id，白白撑大广播。
 * 为什么不能太小：侧栏靠"上一次看到的那条 id"当锚点算未读，锚点一旦掉出这个窗口，
 * 未读就会归零（表现是"员工明明回了我、侧栏却没提示"）。500 条覆盖了绝大多数情形，
 * 代价只有几十 KB —— 相比正文那十几 MB，仍然可以忽略。
 */
const SUM_IDS_MAX = 500;

/** 标签、后台、窗内便签和桌面挂件各自独占面板的位置。 */
function withoutPlacement(panel: Panel): Panel {
  const { hidden: _hidden, float: _float, widget: _widget, ...rest } = panel;
  return rest;
}

const editorTextHashes = new WeakMap<Panel, { text: string; hash: string }>();

function editorTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 版本用于条件写入，显示摘要用于辨别编辑器里的正文有没有改过。 */
function editorFileVersion(text: string, version?: FileVersion): FileVersion {
  const hash = editorTextHash(text);
  if (version?.hash === hash || version?.displayHash === hash) return version;
  return { ...(version ?? { hash: MISSING_HASH, size: 0, mtimeMs: 0 }), displayHash: hash };
}

const LEGACY_READ_ERROR = /^(读取失败：|Read failed:)/;

function hasEditorDraft(panel: Panel): boolean {
  const text = panel.spec.text ?? '';
  const version = panel.fileVersion;
  const hash = version?.displayHash ?? version?.hash;
  // 旧档只在版本可以验证时判断为干净。无法确认来源的内容保留。
  if (!hash || hash === MISSING_HASH) return !LEGACY_READ_ERROR.test(text);
  if (!/^[a-f0-9]{64}$/.test(hash)) return true;
  let cached = editorTextHashes.get(panel);
  if (cached?.text !== text) {
    cached = { text, hash: editorTextHash(text) };
    editorTextHashes.set(panel, cached);
  }
  return cached.hash !== hash;
}

/** 把一块面板削成能进骨架的样子（原对象不动） */
function toSkeleton(p: Panel): Partial<Panel> {
  const out: Record<string, unknown> = { ...p };
  for (const k of BODY_KEYS) delete out[k];
  return out as Partial<Panel>;
}

/**
 * **真删一块面板时不清的目录**。
 *
 * 它们装的是"这个人 / 这个团队是谁"，不是某块面板的运行时足迹 —— 一个面板 id
 * 撞上员工 id 的概率极低，但真撞上一次就是把人删了，不能赌。
 */
const KEEP_STATE_DIRS = new Set(['agents', 'depts', 'companies', 'avatars', 'agents-md']);

/**
 * 一块面板要**真删干净**时该清的落点清单。
 *
 * ── 为什么要一张清单 ──────────────────────────────
 *
 * 一块面板活一辈子，会在至少六处留下名字：
 *   ① `userData/closed/<id>.json`     关掉时的归档      —— ClosedPanelArchive
 *   ② `userData/components/<id>.json` 声明成组件时的回存 —— **不清**（那是组件库的条目，
 *                                                          它的家就在那儿，删它等于删组件）
 *   ③ `.ensoul/panels/<id>/`          私有临时产物      —— dropPanelSpace
 *   ④ `.ensoul/state/<插件>/<id>.json` 插件按面板分槽    —— 本函数
 *   ⑤ `.ensoul/state/histconv/<id>.json` 左侧历史抽屉    —— 本函数（它就是一个插件槽）
 *   ⑥ 语义索引里的向量                 整份索引一起存     —— 描不了，只能提示重建
 *
 * 以前只清 ①③，于是用户点完「彻底删除」之后 `history_search` 照旧能把整段对话
 * 搜出来 —— 那不叫删。
 *
 * ── 为什么是扫目录而不是写死插件名 ──────────────────────
 *
 * ④⑤ 其实是同一套路径规则（见 plugins.ts 的 sessionStateFile）：
 * `.ensoul/state/<插件名>/<面板 id>.json`。扫目录意味着以后哪个插件开始按面板
 * 分槽存东西，不回来改一行也自动清得到 —— 写死名字就会静默漏掉新的。
 *
 * 删不掉的不抛：清理失败绝不能把"删面板"变成删不掉（跟 dropPanelSpace 同一条规矩）。
 */
function purgePanelData(panelId: string, report: PurgeReport = { removed: [], failed: [] }): PurgeReport {
  const id = String(panelId || '').trim();
  if (!id) return report;
  // 跟 plugins.ts 那把尺子必须一致（它写的时候就是这么换的），对不上就找不到文件
  const slot = id.replace(/[^\w.-]+/g, '_');
  if (!slot || slot === '.' || slot === '..') return report;

  let stateRoot = '';
  try {
    stateRoot = runtimePath('.ensoul/state', workspaceRoot());
  } catch {
    return report;
  }

  const kill = (file: string) => {
    try {
      fs.unlinkSync(file);
      report.removed.push(file);
    } catch (e: any) {
      if (e?.code === 'ENOENT') return;
      report.failed.push(file);
      console.error('[面板] 配套数据删不掉：', file, e?.message ?? e);
    }
  };

  // 一级：`.ensoul/state/<id>.json`（少数插件直接摆在这一层）
  kill(path.join(stateRoot, `${slot}.json`));

  // 二级：`.ensoul/state/<插件名>/<id>.json`
  let dirs: string[] = [];
  try {
    dirs = fs
      .readdirSync(stateRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !KEEP_STATE_DIRS.has(d.name))
      .map((d) => d.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report.failed.push(stateRoot);
    return report;
  }
  for (const d of dirs) kill(path.join(stateRoot, d, `${slot}.json`));
  return report;
}

/**
 * 收纳区（顶上那条）收着的面板本体放这儿：也是一个面板一个文件。
 * 存的是**整个面板**（对话、草稿、修订、状态），不是模板 —— 跟 closed 同一个套路：
 * 十几万字的对话混进 workspace.json，会让每次启动的全量读和每次保存的全量写变成灾难。
 */
const stowDir = () => userDataPath('components');
const stowFile = (id: string) => path.join(stowDir(), `${id}.json`);

function readStowedPanel(id: string, retryReadFailure = false): StoredPanelArchive | null {
  try {
    const panel = JSON.parse(readTextFile(stowFile(id))) as StoredPanelArchive | null;
    return panel && Array.isArray(panel.chat) ? panel : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (retryReadFailure && code && code !== 'ENOENT') throw error;
    return null;
  }
}

/**
 * 把一份本体写回 `components/<id>.json` —— 收纳、声明、关闭回存、钉住/释放都走这儿。
 *
 * **`component`、`noWorkspacePrompt` 和 `pinned` 一定写在最前面**：列条目只读文件头 4KB，
 * 而面板可能带着十几万字的对话 —— 这几个字段要是落在文件尾巴上，就等于不存在
 * （条目会当它没声明；而 `noWorkspacePrompt` 是"这是员工工作面、别当组件"的标记，
 * 读不到它，那个人就会被列进 设置 → 组件）。
 * 浮窗位置（float）顺手摘掉：那块区域早没了，留着只会指向一个不存在的地方。
 */
type StoredPanelArchive = Panel & { replacedInlineHash?: string };

function writeStow(
  id: string,
  panel: StoredPanelArchive,
  pinned: boolean,
  { requireCraft = false }: { requireCraft?: boolean } = {},
) {
  const rest: Panel = { ...panel };
  delete rest.component;
  delete rest.pinned;
  delete rest.noWorkspacePrompt;
  delete rest.float;
  const head: Partial<Panel> = {
    ...(panel.component ? { component: panel.component } : {}),
    ...(panel.noWorkspacePrompt ? { noWorkspacePrompt: true } : {}),
    pinned,
  };
  const body: Record<string, unknown> = { ...head, ...rest };

  // **注册为组件的面板，做法不进本体**（写不成就不摘 —— 两头都没有是最坏的结果）：
  // 做法落进全局资料库，本体只留对话和正文。
  // 顺序不能反：先把做法落到新家，再从本体里摘掉。
  const file = stowFile(id);
  if (isComponentPanel(panel)) {
    const condensed: Record<string, unknown> = { ...body };
    delete condensed.look;
    const text = (body.spec as Record<string, unknown> | undefined)?.text;
    condensed.spec = text === undefined ? {} : { text };
    if (requireCraft) {
      if (!putCraft(panel, () => writePanelArchiveFile(file, condensed))) {
        throw new Error('组件做法或本体未能提交');
      }
      return;
    }
    if (putCraft(panel)) {
      writePanelArchiveFile(file, condensed);
      return;
    }
    console.error('[做法] 这份没落下来，本体里的先留着：', panel.id);
  }

  writePanelArchiveFile(file, body);
}

/**
 * 文件头里那句"这是员工工作面" —— 读得到就说明它不该待在 `components/` 里。
 *
 * 为什么要看 `"noWorkspacePrompt"` 这个**没转义的**名字：里面可能是十几万字对话，
 * 为了一个布尔值把整份对话读成对象图不划算。而对话正文里的同名文字在 JSON 里
 * 一定是 `\"noWorkspacePrompt\"`（前面带反斜杠），这个反向断言正好把它排除掉。
 */
const isAgentHead = (head: string) => /(^|[^\\])"noWorkspacePrompt"\s*:\s*true/.test(head);

/**
 * 只读文件头 4KB —— 列一条只要 id / title / kind，它们在 JSON 最前面几个字段里，
 * 不为了一张表把整段对话读进来。
 */
function readHead(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const COMPONENT_HEAD_RE = /"component"\s*:\s*"[^"]*"/;

class Store {
  private ws: WorkspaceFull = {
    panels: {},
    layout: W.makeTabGroup(),
    floating: [],
    windowModels: {},
    panelModels: {},
    thinks: {},
    workspace: process.env.ENSOUL_WORKSPACE || '',
  };
  private timer: NodeJS.Timeout | null = null;
  /**
   * 收纳区索引（内存里的缓存）。
   *
   * 每次刷新都要带它（publicState 里），所以不能每次扫盘 ——
   * 只在启动、收纳、关闭回存、删除之后由 `rebuildStows()` 重建（打开不删文件，不用重建）。
   * 它**不落盘**，所以不存在"索引在、文件不在"那种不同步。
   */
  private stows: ComponentRef[] = [];
  private readonly draftArchives = new Map<string, { stamp: string; createdAt: number | null }>();

  /**
   * 上一次写出去的**面板本体**（id → 那份 JSON 文本）。
   *
   * 落盘时拿它比一比：**内容没变的面板一个字节都不重写**。这是拆分能真正省下 IO 的关键 ——
   * 光把文件分开、每次还是全写一遍，磁盘开销跟原来一模一样。
   *
   * 为什么用"文本比对"而不是在调用点打脏标记：面板对象有六十多处被人**直接改**
   * （`panel.chat.push(...)` 那种，见 main/index.ts），漏掉一处的代价是静默丢数据。
   * 比对慢一点（跟原先"整个 stringify"一个量级），但它不会漏。
   */
  private bodyCache = new Map<string, string>();

  private closedArchive = new ClosedPanelArchive();
  private recentCloses = new Map<string, RecentPanelClose & { senderId: number }>();
  private nextCloseTicket = 0;
  private recoveredWorkspace = false;
  private persistedPanels: Record<string, Partial<Panel>> = {};
  private persistedInlineHashes = new Map<string, string>();
  private persistListeners = new Set<() => void>();

  /**
   * 落盘序号：**只有开始得最晚的那一次**才允许把临时文件改成正式文件。
   *
   * 为什么必须有：防抖那条路是**异步**的（见 flushAsync），而退出 / 重启前那条是
   * 同步的（flushSync）。异步那次写完加上改名要几十毫秒，期间同步那次可能已经先落地 ——
   * 不设这道闸，异步手里那份**更旧**的数据反而最后改名，把新的盖回去。
   * 序号大的 = 开始得晚 = 数据更新；它赢了，前面那些就不再改名。
   */
  private writeToken = 0;

  load() {
    this.recentCloses.clear();
    const snapshot = readWorkspaceSnapshot();
    this.recoveredWorkspace = snapshot?.recovered ?? false;
    this.rememberPersistedPanels(snapshot?.data.panels ?? {});
    if (snapshot) {
      this.ws = restoreWorkspace(snapshot.data, (id, skeleton) => {
        if (skeleton.privacy === true) {
          // 强杀或崩溃不会跑关闭清理，启动时也要丢弃不留痕会话。
          try { fs.unlinkSync(bodyFile(id)); } catch { /* 正文可能已不存在 */ }
          return null;
        }
        // 内联正文是已提交的版本，只有明确取代了这份记录的归档才优先。
        if (Array.isArray(skeleton.chat)) {
          return this.wasArchived(id, skeleton) ? null : completePanel(skeleton);
        }
        const body = this.loadBody(id);
        if (body) return body;
        // 归档已写好、活动正文已移除时，防抖前的旧骨架不能把该归档挡住。
        if (this.wasArchived(id, skeleton)) return null;
        return completePanel(skeleton);
      });
    } else {
      this.ws = {
        panels: {},
        layout: W.makeTabGroup(),
        floating: [],
        windowModels: {},
        panelModels: {},
        thinks: {},
        workspace: process.env.ENSOUL_WORKSPACE || '',
      };
      this.seed();
    }
    /*
     * 面板表里没有的 id 必须**同时**从停靠树里摘掉。
     *
     * 上面「不留痕会话一律丢弃」那条是故意的（面板对象不进来），可树是原样读回来的，
     * 里面还留着它的格子。渲染层照着数组下标画标签，没对象的格子会被跳过 ——
     * 于是"数组第几格"和"第几个看得见的标签"差出一整段：拖标签排序时插入线整段偏左、
     * 落在空格子上时干脆不画（"拖到这儿没反应"）、松手的落点也偏。读盘时清干净，
     * 两边重新一一对应。
     */
    const alive = new Set(Object.keys(this.ws.panels ?? {}));
    // 与 findPanel 一致，主窗优先，其次按独立窗顺序认领标签。
    const seen = new Set<string>();
    this.ws.layout = W.pruneEmptyTabs(W.pruneMissingPanels(this.ws.layout, alive, seen));
    this.ws.floating = (this.ws.floating ?? [])
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(W.pruneMissingPanels(w.root, alive, seen)) }))
      .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));

    // 上次退出时还在"工作中"的面板：进程都没了，那一轮就是被中断的 ——
    // 留着 working 会让点点永远蓝着呼吸，其实早就没人干活了。
    for (const p of Object.values(this.ws.panels)) {
      if (p.status === 'working') p.status = 'error';
    }
    this.cleanup();
    // 员工工作面曾经被当成组件（eschat 开面板时盖的声明）：先把它从"组件"里摘出来，
    // 再扫目录 —— 不摘的话，库和顶栏上会一直挂着几个"其实是人"的条目。
    this.detachAgentPanels();
    // 老的"模板组件"先摊成收纳区里的面板，再扫目录建索引 —— 收纳条上的内容以磁盘为准
    this.migrateLegacyComponents();
    // 早先关掉、落进历史会话的非对话面板搬回组件区（它们按类型本来就是组件）
    const componentHeads = this.pruneUnclaimedStows();
    // 历史会话里攒下的空面板（建出来一个字没动就关掉的）一并清掉
    this.pruneBlankClosed();
    this.rebuildStows(componentHeads);
    this.save();
  }

  /**
   * 第一次打开：直接就是一个像样的工作区 ——
   * 左边文件树，右上正在编辑的文本，右下和面板对话。
   * 三块都是停靠树里的普通节点，随手就能拖开、拖走、拖成浮窗。
   */
  private seed() {
    const files = this.createPanel({ title: t('文件'), kind: 'files', look: { ...defaultLook(), showChat: false } });
    const text = this.createPanel({
      title: t('还没有打开文件'),
      kind: 'editor',
      look: { ...defaultLook(), showChat: false },
      spec: defaultSpec('editor'),
    });
    const chat = this.createPanel({
      title: t('工作区'),
      kind: 'chat',
      spec: {
        ...defaultSpec('chat'),
        text: '',
      },
    });

    const left = W.makeTabGroup(W.newId('tabs'), [files.id]);
    const topRight = W.makeTabGroup(W.newId('tabs'), [text.id]);
    const bottomRight = W.makeTabGroup(W.newId('tabs'), [chat.id]);

    this.ws = {
      panels: this.ws.panels,
      layout: {
        type: 'split',
        id: W.newId('split'),
        direction: 'row',
        ratio: 0.24,
        children: [
          left,
          {
            type: 'split',
            id: W.newId('split'),
            direction: 'column',
            ratio: 0.62,
            children: [topRight, bottomRight],
          },
        ],
      },
      floating: [],
      windowModels: this.ws.windowModels,
      workspace: this.ws.workspace,
    };
  }

  /**
   * 宿主没了（被归一化收回、或者被清空），挂在它下面的浮窗改挂到主窗口上。
   * 不修就会留下指向"已经不存在的窗口"的 parent —— 下次宿主挪动时谁也带不动它，
   * 那个窗口就成了没人管的孤儿。
   */
  private rehomeOrphans() {
    const ids = new Set(this.ws.floating.map((w) => w.id));
    let changed = false;
    const floating = this.ws.floating.map((w) => {
      if (w.parent && w.parent !== 'main' && !ids.has(w.parent)) {
        changed = true;
        return { ...w, parent: 'main' };
      }
      return w;
    });
    if (changed) this.ws = { ...this.ws, floating };
  }

  /**
   * 拖动途中撕下来的那一拖，源窗口即使暂时空了也得留着 —— 它是拿着这一拖的那扇窗。
   * 松手之后由 reapEmptyWindows 把这个记号清掉。
   *
   * 但这个记号**必须自己有寿命**：那一拖要是没收尾（信号丢了），记号就永远指着那块
   * 已经空了的源窗口，它于是永远不被回收 —— 屏幕上留着一块空窗口，白白的、盖着别的
   * 东西、也点不动。所以到点无条件清掉并回收一次，不管有没有人来收尾。
   */
  private keepEmpty: string | null = null;
  private keepTimer: ReturnType<typeof setTimeout> | null = null;

  /** 自我修复：孤儿面板收回主窗口，空标签组收掉，空浮窗关掉，附属重新找家 */
  private cleanup() {
    for (const id of W.orphanPanelIds(this.ws)) {
      // 悬浮面板、后台面板、挂件窗口本来就不在树里 —— 它们不是孤儿，别收回去
      if (this.ws.panels[id]?.float || this.ws.panels[id]?.hidden || this.ws.panels[id]?.widget) continue;
      this.ws.layout = W.insertPanel(this.ws.layout, W.firstTabGroup(this.ws.layout).id, id);
    }
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = this.ws.floating
      // 浮窗里只保留一层标签：任何切成两栏的树在这里被拍平（见 flattenTabs）
      .map((w) => ({ ...w, root: W.flattenTabs(W.pruneEmptyTabs(w.root)) }))
      .filter(
        (w) => w.id === this.keepEmpty || W.tabGroupsOf(w.root).some((t) => t.panels.length > 0),
      );
    /*
     * 那扇临时窗口没了，`liftedFromHidden` 里指向它的账也一起作废 ——
     * 否则面板 id 会一直挂着一条"该回后台"的旧账，下次再被开出来时按它判就判错
     * （比如它已经落回布局了，却因为这笔旧账又被塞回后台）。
     */
    const aliveWindows = new Set(this.ws.floating.map((w) => w.id));
    for (const [id, winId] of [...this.liftedFromHidden]) {
      if (!aliveWindows.has(winId)) this.liftedFromHidden.delete(id);
    }
    this.rehomeOrphans();
    this.reconcileFloatingPlacements();
  }

  /** 这个窗口在树里还有面板吗（空窗口 = 一块白板，留着只会盖住别人） */
  private itHasPanels(windowId: string): boolean {
    const w = this.ws.floating.find((x) => x.id === windowId);
    return Boolean(w && W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
  }

  /** 便签的窗口跟随实际依附的区域。区域消失时，便签回主窗。 */
  private reconcileFloatingPlacements() {
    const hostsByAnchor = new Map<string, string>();
    const docked = new Set<string>();
    const collect = (root: DockNode, host: string) => {
      for (const tab of W.tabGroupsOf(root)) {
        hostsByAnchor.set(tab.id, host);
        for (const id of tab.panels) docked.add(id);
      }
    };
    collect(this.ws.layout, MAIN_HOST);
    for (const win of this.ws.floating) collect(win.root, win.id);

    let changed = false;
    for (const p of Object.values(this.ws.panels)) {
      if (docked.has(p.id)) {
        if (p.hidden || p.float || p.widget) {
          this.ws.panels[p.id] = withoutPlacement(p);
          changed = true;
        }
        continue;
      }
      if (!p.float) continue;
      const actualHost = p.widget ? undefined : hostsByAnchor.get(p.float.anchor);
      if (actualHost !== undefined) {
        if (p.float.host !== actualHost) {
          this.ws.panels[p.id] = { ...p, float: { ...p.float, host: actualHost } };
          changed = true;
        }
        continue;
      }
      const { float: _gone, ...rest } = p;
      this.ws.panels[p.id] = rest;
      if (!p.widget) this.ws.layout = W.insertPanel(this.ws.layout, W.firstTabGroup(this.ws.layout).id, p.id);
      changed = true;
    }
    if (changed) this.save();
  }

  get state(): WorkspaceFull {
    return this.ws;
  }

  /**
   * 下发给窗口的状态：只带"这个会话用哪个模型"，**密钥一个字都不出去**。
   *
   * ── 为什么 panels 给的是**骨架**（不含 chat / compact / revisions）──────────
   *
   * 这份状态是**广播**出去的：只要有一处改动（点一下布局、切一个标签、跑一步工具），
   * 就发给每一个窗口。而面板正文（对话 + 压缩存档）十几 MB —— 实测 13 块面板
   * 合计 14.47 MB（最大一块 4.76 MB）。每广播一次就 stringify + 跨进程传这一整坨，
   * 渲染进程再反序列化一遍：单程 ≈ 50 ms，叠上写盘就是"点个设置要等一秒"。
   *
   * 而这些正文渲染层几乎不看：12 块面板的 chat 一个字都没人读，只有**当前显示的那块**
   * 由 ChatDock 读、以及侧栏数未读要一个摘要。所以广播只发骨架，
   * 正文按需补：
   *   · 当前打开的那块 ← `panel:body`（ChatDock 挂载时拉一次）
   *   · 增量消息        ← `chat:message`（本来就有，一条一条并进 cache）
   *   · 侧栏未读/排序    ← `panel.summary`（见 summarizedPanel）
   * 插件拿到的是**主进程内存里那个完整对象**（见 plugins.ts 的 api.panels），
   * 所以插件读 `p.chat` 走的是真源，不受这里影响。
   */
  publicState(): Workspace {
    const models: Record<HostKey, ModelInfo> = {};
    // 会话级：**每块面板各带一条**（没自己选过模型的，pickForPanel 会照此刻默认给它钉一条）。
    // 少一条，前台那行就退回宿主的值显示，跟这一轮实际在跑的模型对不上。
    for (const id of Object.keys(this.ws.panels)) {
      const d = describePick(this.pickForPanel(id));
      models[id] = { model: d.name || t('没配模型'), pick: d.pick, hasKey: d.hasKey };
    }
    // 宿主级：'main' 和每个浮窗 —— 窗口里**没单独选过**的面板看这个
    const keys = new Set<HostKey>([MAIN_HOST, ...this.ws.floating.map((w) => w.id), ...Object.keys(this.ws.windowModels)]);
    for (const key of keys) {
      const d = describePick(this.pickFor(key));
      models[key] = { model: d.name || t('没配模型'), pick: d.pick, hasKey: d.hasKey };
    }
    // 面板：骨架 + 未读摘要（正文一个字节都不进广播）
    const panels: Record<string, Panel> = {};
    for (const [id, p] of Object.entries(this.ws.panels) as [string, Panel][]) {
      const s = this.summarizedPanel(p);
      /*
       * 兜底自查：摘要里**绝不能**混进正文。
       *
       * 这几个键一旦漏进去，广播就又开始搬十几 MB，而症状是"界面慢慢变卡" ——
       * 没人会当场发现是哪一行漏的（当初写下这套拆分，就是因为这样吃过亏）。
       * 后台的 AI 员工面板最容易踩：它照样在跑、在涨消息，而没人在看它的对话。
       * 真出现了就当场把那几个键削掉，并在控制台点名 —— 宁可摆手上一刀，不留性能地雷。
       */
      for (const k of BODY_KEYS) {
        if ((s as Record<string, unknown>)[k] === undefined) continue;
        delete (s as Record<string, unknown>)[k];
        console.error(`[状态] 面板 ${id} 的「${k}」漏进了广播 —— 已就地削掉，请查上面的调用点`);
      }
      panels[id] = s as unknown as Panel;
    }
    return {
      panels,
      layout: this.ws.layout,
      floating: this.ws.floating,
      widgets: this.widgetList(),
      models,
      workspace: this.ws.workspace,
      recentWorkspaces: this.ws.recentWorkspaces ?? [],
      status: Object.fromEntries(Object.keys(this.ws.panels).map((id) => [id, this.statusOf(id)])),
      // 上下文占用跟着广播走：每块面板两个数（几十字节），渲染层拿来画输入框下面那一行。
      // 后台面板也算 —— 它跑着的时候一样在烧上下文，后台那条状态条不该是瞎的。
      context: (() => {
        const out: Record<string, { used: number; window: number }> = {};
        for (const id of Object.keys(this.ws.panels)) {
          // null = 这块面板还没选模型 / 已经没了 —— 不放进去，界面就不画那一条
          const cu = this.contextOf(id);
          if (cu) out[id] = cu;
        }
        return out;
      })(),
      commands: this.commandsOf(),
      mentionables: this.mentionTargets(),
      componentRefs: this.componentRefs(),
      componentBarMax: this.componentBarMax(),
      pace: (() => {
        const out: Record<string, { turns: number; steps: number; tps: number }> = {};
        for (const [id, p] of Object.entries(this.ws.panels) as [string, Panel][]) {
          const pc = this.paceOf(id, p);
          if (pc) out[id] = pc;
        }
        return out;
      })(),
    };
  }

  /** 挂件窗口清单：给窗口层开窗用（面板 id + 那扇窗的位置大小） */
  widgetList(): { panelId: string; box: PanelWidget }[] {
    return Object.values(this.ws.panels)
      .filter((p) => p.widget)
      .map((p) => ({ panelId: p.id, box: p.widget as PanelWidget }));
  }

  /**
   * 面板摘要：骨架 + 够画一条侧栏 / 数未读的那几个字段，**不带 chat 正文**。
   *
   * 侧栏本来要读整份 chat 才算得出：最后一条助手消息的 id / 时间、未读数、最后说了什么。
   * 这些由主进程现算（它手上就是完整对象），渲染层照单收即可 ——
   * 一次广播从 14 MB 掉到几十 KB，侧栏的行为一个字都不变。
   *
   * `panel.summary` 这个字段名是刻意留的：渲染层靠"它有没有"判断这份面板是不是摘要版，
   * 是摘要版才去补 `panel:body`。主进程和渲染层对同一个判据，不会各说各话。
   */
  private summarizedPanel(p: Panel): Record<string, unknown> {
    const chat = Array.isArray(p.chat) ? p.chat : [];
    let lastAssistant: ChatMessage | null = null;
    let lastUser: ChatMessage | null = null;
    let lastText = '';
    let lastImage = '';
    const assistantIds: string[] = [];
    for (let i = chat.length - 1; i >= 0; i--) {
      const m = chat[i];
      if (!m) continue;
      if (m.role === 'assistant') {
        lastAssistant ??= m;
        if (assistantIds.length < SUM_IDS_MAX) assistantIds.push(String(m.id || ''));
      }
      // 只认**人说的话**：refs / ctx / silent 也挂在 role:'user' 上，它们是每轮注入的
      // 机器铺垫，不是用户在开口。拿它们当"最后一句"，侧栏预览里就是一行
      // 「（面板与插件上下文）」—— 用户看不到自己刚才到底说了什么。
      if (!lastUser && isHumanMessage(m)) lastUser = m;
      // 同上：机器铺垫（refs / ctx / silent）不是"最后说了什么"，侧栏预览和
      // 未读计数要的是人看得见的那一句。
      if (!lastText && typeof m.content === 'string' && m.content.trim()
        && m.role !== 'system' && !m.silent && !m.refs && !m.ctx) {
        lastText = m.content;
      }
      // 最新一张图（侧栏那一栏缩略图用）—— 只看最近 20 条，找不到就算了
      if (!lastImage && chat.length - i <= 20) {
        if (Array.isArray((m as any).images) && (m as any).images.length) {
          lastImage = String((m as any).images[(m as any).images.length - 1] || '');
        } else {
          const c = typeof m.content === 'string' ? m.content : '';
          const md = c.match(/!\[.*?\]\((.+?)\)/);
          const ht = md ? null : c.match(/<img [^>]*src=["']([^"']+)["']/i);
          if (md && md[1]) lastImage = md[1].trim();
          else if (ht && ht[1]) lastImage = ht[1].trim();
        }
      }
      if (lastUser && lastText && assistantIds.length === SUM_IDS_MAX && (lastImage || chat.length - i >= 20)) break;
    }
    assistantIds.reverse(); // 侧栏按时间正序从上次已读的 ID 继续数。
    const skeleton = toSkeleton(p);
    return {
      ...skeleton,
      ...(p.kind === 'editor' && p.file ? { fileDirty: hasEditorDraft(p) } : {}),
      /** 摘要标记 —— 渲染层据此判断"正文得自己去拉" */
      summary: {
        count: chat.length,
        lastText: lastText.slice(0, 400),
        lastUserText: String(lastUser?.content ?? '').slice(0, 400),
        lastImage,
        assistantIds,
        replyAt: Number(lastAssistant?.createdAt ?? 0) || 0,
        askingAt: Number(lastUser?.createdAt ?? 0) || 0,
      },
    };
  }

  /** 一块面板的**完整正文**（对话 / 压缩存档 / 修订）—— ChatDock 要画对话时按需拉一次 */
  panelFull(id: string): Panel | null {
    return this.ws.panels[id] ?? null;
  }

  /**
   * 这个窗口用哪个模型（`provider::model`）。
   *
   * 顺序：**上一次手动选过的** → 窗口级记录 → 内置默认。
   *
   * "上一次手动选过的"必须排在窗口级前面：现在选模型只落在**会话**上，
   * 窗口级那层已经没有入口了，里面躺着的是很早以前写进去的一个值
   * （往往是内置默认那个）—— 让它挡在前面，新窗口就会每次都变回第一个。
   */
  pickFor(hostKey: HostKey): string {
    return this.lastPickAlive() || this.alive(this.ws.windowModels[hostKey]) || fallbackPick() || '';
  }

  /** 落点还在不在 —— 提供方被删、模型被去掉之后，旧记录就不该再算数 */
  private alive(pick: string | undefined): string {
    return pick && resolvePick(pick) ? pick : '';
  }

  /** 上一次手动选过的那个模型（落点已经没了就当没选过） */
  private lastPickAlive(): string {
    return this.alive(this.ws.lastPick);
  }

  /**
   * 这个**会话**（面板）选的模型。
   *
   * 自己没有记录（新建的、从历史恢复的、记录因提供方被删而失效的）就照**此刻**的
   * 默认值给它钉一条下来。不钉的话这块面板每轮都实时去读全局的 lastPick ——
   * 别的地方一选模型它就跟着换，表现就是"切走再回来，模型被换掉了"。
   */
  pickForPanel(panelId: string): string {
    const mine = this.ws.panelModels?.[panelId];
    if (mine === '') return this.pickFor(this.hostKeyOf(panelId));
    if (mine && resolvePick(mine)) return mine;
    const born = this.pickFor(this.hostKeyOf(panelId));
    if (born) this.setPanelModel(panelId, born);
    return born;
  }

  followsDefault(panelId: string): boolean {
    return this.ws.panelModels?.[panelId] === '';
  }

  /** 前台给的钥匙：是面板 id 就用会话级，是宿主 key 就用窗口级 */
  pickOf(key: string): string {
    return this.panel(key) ? this.pickForPanel(key) : this.pickFor(key);
  }

  /**
   * 这个会话的思考水平：面板自己设过就用它的，否则跟所在窗口走，都没有就是空串 ——
   * 空串在 chat-core 里等于"一个思考参数都不发"，所以没设过 = 跟从前完全一样。
   */
  thinkFor(key: string): string {
    const mine = this.ws.thinks?.[key];
    if (mine !== undefined) return mine;
    if (this.panel(key)) return this.ws.thinks?.[this.hostKeyOf(key)] ?? '';
    return '';
  }

  /** 会话菜单的 auto 明确不发思考参数，插件清空设置则恢复继承。 */
  setThinkFor(key: string, level: string, explicitAuto = false) {
    const lv = level === 'off' || level === 'low' || level === 'medium' || level === 'high' ? level : '';
    const next = { ...(this.ws.thinks ?? {}) };
    if (lv || (explicitAuto && level === '')) next[key] = lv;
    else delete next[key];
    this.ws = { ...this.ws, thinks: next };
    this.save();
  }

  /**
   * 调用要用的东西：提供方、地址、密钥、模型名。
   * 配置全部来自 harness（settings.yaml + .credentials.yaml），这里只做解析。
   */
  modelFor(hostKey: HostKey): ModelConfig {
    const pick = this.pickFor(hostKey);
    const r = resolvePick(pick);
    return r
      ? { baseUrl: r.baseUrl, apiKey: r.apiKey, model: r.model, provider: r.provider, api: r.api, think: this.thinkFor(hostKey), contextWindow: contextWindowOf(pick) }
      : { baseUrl: '', apiKey: '', model: '' };
  }

  /** 这一轮要用的东西：按**会话**取，面板自己选的优先 */
  modelForPanel(panelId: string): ModelConfig {
    const pick = this.pickForPanel(panelId);
    const r = resolvePick(pick);
    return r
      ? { baseUrl: r.baseUrl, apiKey: r.apiKey, model: r.model, provider: r.provider, api: r.api, think: this.thinkFor(panelId), contextWindow: contextWindowOf(pick) }
      : { baseUrl: '', apiKey: '', model: '' };
  }

  /** 改模型：传面板 id 就是只改这个会话，传宿主 key 就是改那个窗口的兜底 */
  setModelFor(key: string, pick: string) {
    if (this.panel(key)) this.setPanelModel(key, pick, pick === '');
    else this.setWindowModel(key, pick);
    // 手动选中的这个记成"上一次选过的" —— 新窗口 / 新面板没自己选过时照它落点，
    // 不用每次都掉回预设默认。传空串（跟默认）不算选择，不动它。
    if (pick) this.ws = { ...this.ws, lastPick: pick };
    this.save();
  }

  /** 用户选「跟默认」保留空值。插件撤销指定时删键，供下次读取用当时的默认初始化。 */
  setPanelModel(panelId: string, pick: string, followDefault = false) {
    const next = { ...(this.ws.panelModels ?? {}) };
    if (pick || followDefault) next[panelId] = pick;
    else delete next[panelId];
    this.ws = { ...this.ws, panelModels: next };
    this.save();
  }

  /** 前台唯一能改的东西：这个窗口用哪个模型（窗口里没单独选过的会话用它） */
  setWindowModel(hostKey: HostKey, pick: string) {
    const next = { ...this.ws.windowModels };
    if (pick) next[hostKey] = pick;
    else delete next[hostKey];
    this.ws = { ...this.ws, windowModels: next };
    this.save();
  }

  /**
   * 打开文件：已经开着就切过去；没开就**新开一个文本面板**（不覆盖手上这个）。
   * 新面板放进"已经有文本面板的那一组"，别跑到文件树那一栏里去。
   */
  openFile(rel: string, text: string, version?: FileVersion) {
    const existing = Object.values(this.ws.panels).find((p) => p.kind === 'editor' && p.file === rel);
    if (existing) {
      if (existing.spec.text === text || !hasEditorDraft(existing)) {
        existing.spec = { ...existing.spec, text };
        existing.fileVersion = editorFileVersion(text, version);
        existing.updatedAt = Date.now();
        this.save();
      }
      this.activate(existing.id);
      return;
    }

    // 优先复用那个还没打开任何文件的空文本面板，别在标签栏里堆一个空壳
    // **只认真的空壳**：面板换了用途（读文件）时，对话区、草稿、列宽都会跟着过来 ——
    // 于是"读文件"的面板里躺着上一个会话的对话，打开会话区就看见了别人的工作。
    const blank = Object.values(this.ws.panels).find(
      (p) => p.kind === 'editor' && !p.file && !p.spec.text && !p.chat?.length && !p.draft,
    );
    if (blank) {
      blank.title = rel.split('/').pop() ?? rel;
      blank.file = rel;
      blank.spec = { ...blank.spec, text };
      blank.fileVersion = editorFileVersion(text, version);
      blank.updatedAt = Date.now();
      this.save();
      this.activate(blank.id);
      return;
    }

    const editorTab = W.tabGroupsOf(this.ws.layout).find((t) =>
      t.panels.some((id) => this.ws.panels[id]?.kind === 'editor'),
    );
    this.createPanel(
      {
        title: rel.split('/').pop() ?? rel,
        kind: 'editor',
        file: rel,
        fileVersion: editorFileVersion(text, version),
        look: { ...defaultLook(), showChat: false },
        spec: { ...defaultSpec('editor'), text },
      },
      editorTab ? { where: 'main', tabId: editorTab.id, mode: 'center' } : undefined,
    );
  }

  /** 普通保存已写盘，同步记下匹配的基线，关闭面板时草稿和版本一起归档。 */
  recordEditorSave(id: string, file: string, text: string, expected: FileVersion, version: FileVersion): boolean {
    const panel = this.ws.panels[id];
    if (panel?.kind !== 'editor' || panel.file !== file || panel.spec.text !== text
      || !sameVersion(panel.fileVersion, expected)) return false;
    this.patchPanel(id, { fileVersion: version });
    return true;
  }

  /** 重新检查读取失败的快照，用同一次读取的正文及版本一起恢复面板。 */
  refreshFailedFiles(read: (rel: string) => VersionedRead): number {
    let n = 0;
    for (const p of Object.values(this.ws.panels)) {
      if (p.kind !== 'editor' || !p.file) continue;
      const version = p.fileVersion;
      const oldError = (!version || version.hash === MISSING_HASH) && LEGACY_READ_ERROR.test(p.spec.text ?? '');
      if ((!oldError && version?.preview !== 'unreadable') || hasEditorDraft(p)) continue;
      const fresh = read(p.file);
      if (fresh.text === p.spec.text && fresh.version.preview === version?.preview && sameVersion(fresh.version, version)) continue;
      p.spec = { ...p.spec, text: fresh.text };
      p.fileVersion = editorFileVersion(fresh.text, fresh.version);
      p.updatedAt = Date.now();
      n++;
    }
    if (n) this.save();
    return n;
  }

  // ------------------------------------------------------------ 技能与插件

  disabledSkills(): string[] {
    return this.ws.disabledSkills ?? [];
  }

  disabledPlugins(): string[] {
    return this.ws.disabledPlugins ?? [];
  }

  /**
   * 完全权限：**按会话**算 —— 问的是这一块面板自己开没开。
   *
   * 以前这是整个工作区一个开关（`ws.fullAccess`），在任何一块面板的输入框上点一下，
   * 所有会话一起变成完全权限。现在权限跟着会话走：一个面板开着，别的照样夹在工作区里。
   */
  panelFullAccess(panelId: string): boolean {
    return Boolean(this.ws.panels[panelId]?.fullAccess);
  }

  /**
   * 插件提供的状态部件。广播时按面板算好，渲染层拿到的是纯文本 ——
   * 插件跑在主进程、画不了界面，所以它只说"该显示什么"，画由核心来。
   */
  private statusOf: (panelId: string) => { id: string; slot: 'composer' | 'head'; text: string; title?: string; menu?: PluginStatusMenu }[] = () => [];

  setStatusSource(fn: (panelId: string) => { id: string; slot: 'composer' | 'head'; text: string; title?: string; menu?: PluginStatusMenu }[]) {
    this.statusOf = fn;
  }

  /**
   * **上下文占用**（已用 / 窗口）—— 和状态部件同一个路子：核心算好，这里只负责发出去。
   *
   * 为什么不让界面自己算：窗口是逐条模型的事，已用走的是压缩判定那份估算，
   * 两边都住在主进程。界面凭手上的对话再估一遍，只会和「什么时候真压缩」这条线漂开。
   */
  private contextOf: (panelId: string) => { used: number; window: number } | null = () => null;

  setContextSource(fn: (panelId: string) => { used: number; window: number } | null) {
    this.contextOf = fn;
  }

  /**
   * **跑动节奏**：这个会话到目前走了几轮、一共几步、此刻多快（tok/s）。
   *
   * 为什么要核心算，而不是界面自己数：
   *   · 广播里的面板是**摘要版**（正文不进广播，见 summarizedPanel），界面手上没有完整对话；
   *   · 跑着的那一刻，速度只能从内存里那份实时账读（见 setLiveStats，它不落盘）。
   * 界面自己再数一遍必然是另一个数 —— 那样这个指示器就成了装饰。
   *
   * 指标定义如下。
   *   · 轮 = 用户开的轮次（插话不算新的一轮，它是塞进正在跑的那一轮里的）
   *   · 步 = 工具回执条数（每调一次工具就留一条 role:'tool'，见 index.ts 的 noteTool）
   *   · tok/s = 输出 token / 这一轮已用时间，和消息底下那条用量行同一个算法
   *
   * 三个都是 0（空白面板、刚建出来的）就不下发，界面按"没有就不画"处理。
   */
  paceOf(panelId: string, p: Panel): { turns: number; steps: number; tps: number } | null {
    const chat = Array.isArray(p.chat) ? p.chat : [];
    let turns = 0;
    let steps = 0;
    const live = this.live.get(panelId);
    let tps = live?.ms && live.tokensOut ? live.tokensOut / (live.ms / 1000) : 0;
    // 统计整份会话时一起找最近一次完成的速度。运行中优先显示实时速度。
    for (let i = chat.length - 1; i >= 0; i--) {
      const m = chat[i];
      if (!m) continue;
      if (m.role === 'tool') steps++;
      else if (isHumanMessage(m) && !m.steer) turns++;
      else if (!tps && m.role === 'assistant' && m.stats?.ms && m.stats.tokensOut) {
        tps = m.stats.tokensOut / (m.stats.ms / 1000);
      }
    }
    if (!turns && !steps && !tps) return null;
    return { turns, steps, tps };
  }

  /**
   * 插件注册的斜杠命令（输入框敲 / 时的候选）。广播里只有画弹层要用的字段 ——
   * 执行函数过不了 IPC，也轮不到界面：跑这件事的是主进程的 doSend。
   */
  private commandsOf: () => { id: string; label?: string; hint?: string }[] = () => [];

  setCommandSource(fn: () => { id: string; label?: string; hint?: string }[]) {
    this.commandsOf = fn;
  }

  /**
   * 输入框里敲 `@` 能点名的那几样 —— **部门与分身预设**，由插件登记（`api.addMentions`）。
   *
   * 为什么走这个口子而不是让核心自己去读名册：谁知道"现在编制里有哪几个部门"只有 dispatch
   * （它读名册 `.ensoul/state/dispatch.json` 与部门文件），谁知道"有哪几套预设"只有 subagent
   * （PRESETS 就在它自己那份代码里）。核心再抄一份，就必然和真源漂开。
   *
   * 摘要是**现算**的（广播时调一次），所以加部门、删部门、改名字当场就生效，不用重启。
   */
  private mentionablesOf: () => MentionTarget[] = () => [];

  mentionTargets(): MentionTarget[] {
    return this.mentionablesOf();
  }

  setMentionSource(fn: () => MentionTarget[]) {
    this.mentionablesOf = fn;
  }

  /**
   * 跑着的那一轮的**实时账**（进行中的累计用量）。
   *
   * 为什么不能等结束再算：那一轮的助手消息要到整轮跑完才进 panel.chat ——
   * 中途面板上一个字都不多，用量也一样。账要是只写在"结束时"那一步，
   * 用户按停时前面已经花掉的 token 就一起归零了。
   *
   * 为什么只活在内存里：一是它随时在变，写盘没意义；二是这个进程重启自己是
   * 强杀，落过盘的"进行中"会永远挂在那儿，看着像还在跑。
   */
  private live = new Map<string, ChatStats>();

  setLiveStats(panelId: string, stats: ChatStats | null) {
    if (stats) this.live.set(panelId, stats);
    else this.live.delete(panelId);
  }

  liveStats(panelId: string): ChatStats | null {
    return this.live.get(panelId) ?? null;
  }

  /**
   * 跑着的那一轮的**正文** —— 就是那条还没进 `chat` 的助手消息本身（存引用，内容一直在变）。
   *
   * 跟实时账同一个理由：助手那条要到整轮跑完才进 `panel.chat`，插件光看 chat 就永远
   * 只能"跑完了才拿到全文"。插件要做流式（eschat 的员工对话"有多少转多少"）就得看得见它。
   * 同样只在内存里：随时在变，落盘没意义，而且重启是强杀，落过的"进行中"会永远挂着。
   */
  private liveTurns = new Map<string, ChatMessage>();

  setLiveTurn(panelId: string, msg: ChatMessage | null) {
    if (msg) this.liveTurns.set(panelId, msg);
    else this.liveTurns.delete(panelId);
  }

  liveTurn(panelId: string): ChatMessage | null {
    return this.liveTurns.get(panelId) ?? null;
  }

  /** 工作模式：**按会话**算 —— 不写 = auto（自主），跟完全权限同一个道理 */
  panelMode(panelId: string): PanelMode {
    return this.ws.panels[panelId]?.mode ?? 'auto';
  }

  /** 改**某一个会话**的工作模式 —— 落在面板上、跟着面板走，别的会话照旧 */
  setPanelMode(panelId: string, mode: PanelMode) {
    const p = this.ws.panels[panelId];
    if (!p) return;
    p.mode = mode;
    p.updatedAt = Date.now();
    this.save();
  }

  /**
   * **新会话的默认权限**（设置 → 通用设置 → 默认权限）。true = 新面板一落地就是完全权限。
   * 只影响**以后新建**的面板 —— 已经开着的一个都不动，它们各自存着自己那份
   * （见 panelFullAccess）。在这儿统一回写等于把用户一个个做过的决定抹平。
   */
  defaultFullAccess(): boolean {
    return this.ws.defaultFullAccess === true;
  }

  setDefaultFullAccess(on: boolean) {
    this.ws = { ...this.ws, defaultFullAccess: Boolean(on) };
    this.save();
  }

  /**
   * 这块面板是不是**不留痕**。
   *
   * 每一个写盘点都要问它一句 —— 清单在 shared/types.ts 的 `Panel.privacy` 上。
   * 存在的意义是“问的地方只有这一个”：以后再加写盘点，调它就行，别自己判断字段。
   */
  panelPrivacy(panelId: string): boolean {
    return this.ws.panels[panelId]?.privacy === true;
  }

  /**
   * 开关某个会话的不留痕。
   *
   * 打开的那一瞬间就把已经落盘的东西清掉 —— 用户在心里是“从现在起不留”，
   * 不是“从现在起不写、之前写的继续留着”。不过那一下有个例外：**正文清不掉**
   * （它就是此刻屏幕上这段对话，抹了就当场白屏），只能保证下次落盘不再写它。
   */
  setPanelPrivacy(panelId: string, on: boolean) {
    const p = this.ws.panels[panelId];
    if (!p) return;
    // 不留痕与永久收藏互斥。先撤掉现有本体，失败时仍显示原有隐私状态。
    if (on && (p.component || this.stows.some((ref) => ref.id === panelId))) this.removeComponent(panelId);
    p.privacy = Boolean(on);
    // 主进程下一趟异步保存使用新标记，已准备的旧快照无法再提交。
    this.save();
    if (on) {
      this.removeBody(panelId);
      redactWorkspaceHistory(panelId);
      if (Object.hasOwn(this.persistedPanels, panelId)) {
        this.persistedPanels[panelId] = privatePanelRecord(panelId);
      }
      // 声明过组件的不留痕会话是个矛盾体：组件 = 永久保存。开不留痕就把声明摘掉，
      // 而不是弹一个窗叫人去设置里手删 —— 那一步用户想不到。
      if (p.component) {
        delete p.component;
        delete p.pinned;
      }
      // 它在别处留下的那些（历史抽屉 / 便签 / 插件分槽 / 私有产物）现在就清，
      // 不然“开了不留痕”之后那些东西还和以前一样掍得到。
      purgePanelData(panelId);
    }
    p.updatedAt = Date.now();
  }

  /** 改**某一个会话**的完全权限 —— 落在这个面板上，不动别的会话 */
  setPanelFullAccess(panelId: string, on: boolean) {
    const p = this.ws.panels[panelId];
    if (!p) return;
    p.fullAccess = Boolean(on);
    p.updatedAt = Date.now();
    this.save();
  }

  /** 开/关一个技能或插件。「开」就是把名字从禁用名单里拿掉。 */
  setDisabled(kind: 'skill' | 'plugin', name: string, on: boolean) {
    const cur = kind === 'skill' ? this.ws.disabledSkills ?? [] : this.ws.disabledPlugins ?? [];
    const next = new Set(cur);
    if (on) next.delete(name);
    else next.add(name);
    const list = [...next];
    this.ws =
      kind === 'skill' ? { ...this.ws, disabledSkills: list } : { ...this.ws, disabledPlugins: list };
    this.save();
  }

  /**
   * 换工作区根目录。顺带记进"最近开过" —— 一个工作区就是一个长期目录，
   * 下次还得能一键切回来，不能只记得最后一个。
   */
  setWorkspaceRoot(dir: string) {
    if (!dir) return;
    const recent = [dir, ...(this.ws.recentWorkspaces ?? []).filter((d) => d !== dir)].slice(0, 8);
    this.ws = { ...this.ws, workspace: dir, recentWorkspaces: recent };
    // 人当场下的一个决定，立刻落盘：save() 排的是 250ms 防抖，而"刚换完就重启"
    // （重启自己那条路是 taskkill /F）正好能落在这个窗口里 —— 改动随进程一起静默
    // 消失，下次打开还是旧目录，表现就是"我明明换了，怎么改都改不过去"。
    // 下面那句 save() 留着无害：250ms 后写的是同一份状态。
    this.flushNow();
    this.save();
  }

  /**
   * 工作区根**真正换好之后**该做的事（fsapi 那个根是外面设的，这儿只是被通知一声）：
   * 老的单文件拆成一件一件、还留在本体里的做法搬出来、开着的组件同步一遍。
   *
   * 为什么不挂在 setWorkspaceRoot 里顺手做：那会儿 fsapi 的根还是**上一个**工作区，
   * 照 workspaceRoot() 拼出来的路径会写进别人家去。启动那条路更干脆 ——
   * store.load() 之后没有任何人调 setWorkspaceRoot，挂在它上面等于这件事永不发生。
   */
  syncCraftFiles() {
    this.migrateLegacyCrafts();
    this.migrateStowCrafts();
    this.syncCrafts();
  }

  /** 面板此刻住在哪个窗口里 —— 决定了它的对话用哪套 api */
  hostKeyOf(panelId: string): HostKey {
    const at = W.findPanel(this.ws, panelId);
    if (!at) return MAIN_HOST;
    return at.where === 'main' ? MAIN_HOST : at.windowId;
  }

  set(next: WorkspaceFull) {
    this.ws = next;
    this.save();
  }

  // ---------------------------------------------------------------- 面板

  // ---------------------------------------------------------------- 收纳区与历史

  /**
   * **组件库全表** —— 索引，启动和每次收纳/关闭回存/删除之后由目录重建（打开不动条目）。
   *
   * **开着的组件也在册**：有声明的那块面板（`Panel.component`）按定义就住在组件区，它这一刻还没关过、
   * 没有本体文件，就按内存里那份生成一条（file 空着，界面认得出这是"开着"）。
   * "组件关不关都在库里"说的就是这件事。
   *
   * 每条带 `pinned`：**顶上那条收纳区只画 `pinned` 的** ——
   * 声明 = 进库、被永久保存；钉住 = 同时占顶上一格。两件事，互不代替。
   */
  /**
   * 设置 → 组件 这一页的**两处来源**：各在哪个目录、各查到几条。
   *
   * 为什么要这个：这一页空着的时候，光说"还没有组件"等于什么都没说 ——
   * 分不清是"本机一份本体都没有"（换台机器刚 clone 下来就是这样），
   * 还是"工作区里那几份做法也没读到"（多半是工作区指错了地方）。
   * 把路径和条数摊在界面上，一眼就看得出来。
   */
  componentDirs(): { bodyDir: string; bodyCount: number; craftDir: string; craftCount: number } {
    let bodyCount = 0;
    try {
      bodyCount = fs.readdirSync(stowDir()).filter((f) => f.endsWith('.json')).length;
    } catch {
      /* 目录还没生出来（一个组件都没声明过）—— 那就是 0 条 */
    }
    return {
      bodyDir: stowDir(),
      bodyCount,
      craftDir: craftDir(),
      craftCount: personalCraftCount(),
    };
  }

  componentRefs(): ComponentRef[] {
    const live: ComponentRef[] = Object.values(this.ws.panels)
      .filter((p) => isComponentPanel(p) && !fs.existsSync(stowFile(p.id)))
      .map((p) => ({ id: p.id, name: p.title, kind: p.kind, component: p.component, pinned: !!p.pinned, savedAt: p.updatedAt ?? 0, bytes: 0, file: '' }));
    const base = this.sortRefsByOrder(live.length ? [...this.stows, ...live] : this.stows);

    // 这台机器上没有本体、但工作区里有那份做法的，**也照着列出来** —— 这一页是一张全表，
    // 不该因为"本体只在这台机器上"就在别的机器上显示成空的。做法跟着仓库走，
    // 所以换台机器 clone 下来，这一页照样列着那几套（条目标 `craftOnly`，界面照它换按钮）。
    const recipes = new Map(craftRefs().map((ref) => [ref.id, ref]));
    const stored = base.map((ref) => {
      const recipe = recipes.get(ref.id);
      if (!recipe) return ref;
      recipes.delete(ref.id);
      const { craftSource, craftVersion, craftNote } = recipe;
      return { ...ref, craftSource, craftVersion, craftNote };
    });
    return [...stored, ...recipes.values()];
  }

  componentCrafts(id?: string): unknown[] {
    return readCrafts(id).map((it) => {
      const { craftPath, ...craft } = it;
      return { ...craft, id: craftOwner(it) };
    });
  }

  /**
   * 扫一遍 `components/` 目录，重建收纳区索引。
   *
   * 目录本身就是真相 —— 和「最近关闭」同一套理由：索引要是写进 workspace.json，
   * 从备份恢复主文件时就会和文件对不上（这事真撞过一次）。
   *
   * 列条目只需要名字、类型和大小，它们在 JSON 最前面几个字段里（文件最顶上就是 id、title、kind），
   * 所以只读文件头 4KB 去抠 —— 不为一条列表把整段对话读进来。
   */
  private rebuildStows(heads?: ReadonlyMap<string, string>) {
    let files: string[] = [];
    try {
      files = heads ? [...heads.keys()] : fs.readdirSync(stowDir()).filter((f) => f.endsWith('.json'));
    } catch {
      this.stows = [];
      return;
    }

    const out: ComponentRef[] = [];
    for (const f of files) {
      const full = path.join(stowDir(), f);
      const head = heads?.get(f) ?? readHead(full);
      // 只收有声明的真正组件；员工工作面由员工设置管理。
      if (head === undefined || !COMPONENT_HEAD_RE.test(head) || isAgentHead(head)) continue;

      const id = f.replace(/\.json$/, '');
      let name = id;
      let kind = 'chat';
      const tm = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
      if (tm) {
        try {
          name = JSON.parse(`"${tm[1]}"`);
        } catch {
          name = tm[1];
        }
      }
      const km = /"kind"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
      if (km) kind = km[1];

      let savedAt = 0;
      let bytes = 0;
      try {
        const st = fs.statSync(full);
        savedAt = st.mtimeMs;
        bytes = st.size;
      } catch {
        /* 读不到就排最后 */
      }

      const cm = /"component"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
      let component = '';
      if (cm) {
        try {
          component = JSON.parse(`"${cm[1]}"`);
        } catch {
          component = cm[1];
        }
      }

      // 钉在顶上那条没有 —— 写在声明后面几个字段里，同样看文件头就认得出来
      const pinned = /"pinned"\s*:\s*true/.test(head);

      out.push({ id, name, kind: kind as PanelKind, component, pinned, savedAt, bytes, file: f });
    }

    // 依 componentOrder 排序：保持用户手动排序，并且在使用（打开/关闭/聊天）和释放后不会自动乱跳
    this.stows = this.sortRefsByOrder(out);
    this.syncComponentOrderWithStows();
  }

  /**
   * 按 componentOrder 名列位置：名单里有的照名单站队，**没见过的一律排到队尾**。
   *
   * 关键就在"排到队尾"这半句。磁盘条目的 savedAt 取自文件 mtime ——
   * 若让两个没进名单的新条目拿 mtime 互相比大小，新收进来的那个就会**插进**老条目中间：
   * 用户明明没动过顺序，看着却像收纳区自己乱了阵。名单里已经定下的位置一个都不许动。
   */
  private sortRefsByOrder(list: ComponentRef[]): ComponentRef[] {
    const order = this.ws.componentOrder;
    if (!order || !order.length) {
      return [...list].sort((a, b) => a.savedAt - b.savedAt);
    }
    const map = new Map<string, number>();
    order.forEach((id, idx) => map.set(id, idx));
    return [...list].sort((a, b) => {
      const ia = map.has(a.id) ? map.get(a.id)! : Number.MAX_SAFE_INTEGER;
      const ib = map.has(b.id) ? map.get(b.id)! : Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      // 两条都没进名单（都是新收进来的）：并肩排在队尾，谁也不许拿 mtime 往前插
      if (ia === Number.MAX_SAFE_INTEGER) return 0;
      return a.savedAt - b.savedAt;
    });
  }

  /** 确保 componentOrder 包含当前所有组件，且不留死 id */
  private syncComponentOrderWithStows() {
    const current = this.ws.componentOrder ?? [];
    const validIds = new Set(this.stows.map((s) => s.id));
    for (const p of Object.values(this.ws.panels)) {
      if (isComponentPanel(p)) validIds.add(p.id);
    }
    const next: string[] = [];
    for (const id of current) {
      if (validIds.has(id) && !next.includes(id)) {
        next.push(id);
      }
    }
    for (const s of this.stows) {
      if (!next.includes(s.id)) {
        next.push(s.id);
      }
    }
    this.ws = { ...this.ws, componentOrder: next };
  }

  /**
   * 手动对收纳区组件重新排序（支持拖拽排序）
   * @param orderIds 排序后的 id 列表（可以是顶栏 pinned 的列表，也可以是全量列表）
   */
  reorderComponents(orderIds: string[]): boolean {
    if (!Array.isArray(orderIds) || !orderIds.length) return false;
    const current = this.ws.componentOrder ?? this.stows.map((s) => s.id);
    const orderSet = new Set(orderIds);
    let orderIdx = 0;
    const next: string[] = [];
    for (const id of current) {
      if (orderSet.has(id)) {
        if (orderIdx < orderIds.length) {
          next.push(orderIds[orderIdx++]);
        }
      } else {
        next.push(id);
      }
    }
    for (; orderIdx < orderIds.length; orderIdx++) {
      if (!next.includes(orderIds[orderIdx])) {
        next.push(orderIds[orderIdx]);
      }
    }
    this.ws = { ...this.ws, componentOrder: next };
    this.stows = this.sortRefsByOrder(this.stows);
    this.save();
    return true;
  }

  /**
   * 把一个面板**收进**收纳区（顶上那条）。
   *
   * 收的不是"这种做法"，而是**这个面板本身**：对话、草稿、修订、状态整块搬进
   * `components/<id>.json`，布局里把它摘掉。所以之后从收纳区拖出来不是复制一个，
   * 是把同一个面板放回去 —— 那段对话接着往下走（面板 id 也一直没变）。
   *
   * 条目是**持久入口**：打开它不会把条目吃掉（文件一直留着），面板开着时入口点亮，
   * 关闭时状态回存回这份文件 —— 少一条只可能是用户在设置里手动删的。
   *
   * 文件**先写、写成了才动布局**：存档失败就原地不动，宁可收不进去也不能把面板弄丢。
   *
   * 一次收**一批**（见 stowPanels）：一个面板也是"一批里的一件"，
   * 两处的存档与撤出必须走同一段代码 —— 各写一份，早晚会有一边漏掉 prune 或 rebind。
   */
  stowPanels(
    panelIds: string[],
    targetIndex?: number,
    /** 面板 → 它在收纳区里叫什么。不给就用它自己的声明名 / 标题 */
    nameFor?: (p: Panel) => string,
    draftFor?: (id: string) => string | undefined,
  ): ComponentRef[] {
    const picked: Panel[] = [];
    for (const id of panelIds) {
      const p = this.ws.panels[id];
      if (!p) continue;
      /*
       * 这一轮还在跑的面板**留在布局里**，整批就这么收 —— 半批收走更糟：
       * doSend 手里抓的是这些面板对象，跑完那条消息要写回它，收走了那一轮就丢了。
       * 留下的那些还在原来的窗口里，用户看得见，跑完再拖一次就行。
       */
      if (p.privacy || p.status === 'working') continue;
      picked.push(p);
    }
    if (!picked.length) return [];

    /*
     * 先全部落盘，写成一件算一件。
     *
     * 写道具**只写文件、不动布局**（见 writeStow）—— 这是"存档失败就原地不动"那条规矩的
     * 落点：中途失败时，已经写进组件目录的那几件是**好事**（它们在设置 → 组件里多一条
     * 入口，内容一字没丢），真正不能出的是"文件没写成、布局里却把它摘走了"。
     */
    const saved: Panel[] = [];
    for (const p of picked) {
      // 拖到收纳区 = **声明 + 钉住**（还没声明的按这次给的名字声明）——
      // 声明写在最前面，列条目只读文件头就认得出来。已经有名字的不改名。
      const given = (nameFor?.(p) ?? '').trim();
      const name = given || p.component || p.title;
      const draft = draftFor?.(p.id);
      const body: Panel = { ...p, title: name, component: p.component || name, ...(draft === undefined ? {} : { draft }) };
      try {
        writeStow(p.id, { ...body, ...this.archiveMetadata(p.id) }, true);
        this.retireArchivedBody(p.id);
        saved.push(p);
      } catch (e) {
        console.error('[收纳] 存档失败，这一件留在布局里：', p.id, e);
      }
    }
    if (!saved.length) return [];

    // 存档全成了，才一次性把它们从各处摘掉 —— 跟单个收一样，先删面板再摘布局
    let next = this.ws;
    for (const p of saved) {
      delete next.panels[p.id];
      next = W.removeEverywhere(next, p.id);
    }
    next.layout = W.pruneEmptyTabs(next.layout);
    next.floating = next.floating
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
      /*
       * 空浮窗当回收，规则和 cleanup 那条一模一样 —— 但**正在拿着这一拖的那扇源窗口除外**：
       * 面板被拖到收纳区上时，源窗口这会儿正好是空的，把它从状态里抹掉，主进程那边
       * 会顺手把真窗口也销毁，而那条链路上可能还按着指针（见 keepEmpty 那段说明）。
       * 松手之后由 reapEmptyWindows 统一清记号、统一回收。
       */
      .filter((w) => w.id === this.keepEmpty || W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    this.ws = next;
    this.rehomeOrphans();
    this.reconcileFloatingPlacements();
    // panelModels 故意留着：面板 id 没变，它自己选的模型等它回来还跟着它。
    // publicState 只给"在布局里"的面板发模型，所以不会漏出死键。
    this.rebuildStows();
    if (typeof targetIndex === 'number' && Number.isFinite(targetIndex)) {
      const ids = saved.map((p) => p.id);
      const pinned = this.stows.filter((s) => s.pinned).map((s) => s.id).filter((id) => !ids.includes(id));
      const at = Math.max(0, Math.min(targetIndex, pinned.length));
      pinned.splice(at, 0, ...ids);
      this.reorderComponents(pinned);
    }
    this.save();
    const keep = new Set(saved.map((p) => p.id));
    return this.stows.filter((s) => keep.has(s.id));
  }

  /**
   * 把**整个标签组**收进收纳区：组里每个面板各收一件（见 stowPanels）。
   *
   * 一组标签没有"本体"，但那一组里的每个面板都有 —— 逐个收进去就是"整组一起收起来"。
   * 返回真的收了几件（0 = 一件都没收成，界面上别装作收成功了）。
   */
  stowTabGroup(tabId: string, windowId?: string, targetIndex?: number, draftFor?: (id: string) => string | undefined): number {
    const root = windowId
      ? (this.ws.floating.find((w) => w.id === windowId)?.root ?? null)
      : this.ws.layout;
    const tab = root ? W.tabById(root, tabId) : null;
    if (!tab || !tab.panels.length) return 0;
    return this.stowPanels([...tab.panels], targetIndex, undefined, draftFor).length;
  }

  /**
   * 把一个面板收进收纳区 —— 就是"一批"的那一件（见 stowPanels）。
   * 名字和插位都跟着走，返回这一条（收不进去时 null）。
   */
  stowPanel(panelId: string, name?: string, targetIndex?: number, draft?: string): ComponentRef | null {
    const given = (name ?? '').trim();
    const [ref] = this.stowPanels([panelId], targetIndex, () => given, () => draft);
    return ref ?? null;
  }

  /**
   * 从组件库里删掉一条 —— 这是**真删**：连它那份对话记录一起没，
   * 跟「最近关闭」的"彻底删除"一个性质，所以入口处必须先确认。
   *
   * 这是条目唯一的减少途径，而且只从**设置 → 收纳区**进来（条上不放删除键）——
   * 软件自己永远不会替用户清掉一条入口或一段记录。
   *
   * 删的是**这一条**（它自己的本体，外加面板上那行声明）；克隆出来的别的实例各是各的文件，
   * 不受影响 —— 只想从顶栏把那一条撤下来、不删内容的话，用 `unpinComponent`。
   */
  removeComponent(id: string) {
    if (!this.componentRefs().some((item) => item.id === id)) return;
    const live = this.ws.panels[id];
    const file = stowFile(id);
    let body: Buffer | undefined;
    try {
      body = fs.readFileSync(file);
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      if (!live && !this.closedArchive.has(id)) {
        const report = purgePanelData(id);
        dropPanelSpace(id, report);
        if (report.failed.length) throw new Error('未能清理组件文件：' + report.failed.join('、'));
      }
      dropCraft(id);
    } catch (error) {
      // 本体含对话与草稿。其它文件尚未清理完时，把可重试的原记录放回库里。
      if (body) writeFileAtomicSync(file, body);
      throw error;
    }
    if (live) {
      delete live.component;
      delete live.pinned;
      live.updatedAt = Date.now();
    }
    if (this.ws.componentOrder) this.ws.componentOrder = this.ws.componentOrder.filter((key) => key !== id);
    this.rebuildStows();
    this.save();
  }

  /**
   * 把一条组件**打成一个文件** —— 带走的是**这块面板的做法**（类型、外观、提示词、按钮）。
   *
   * 对话属于本机工作记录，组件导出只包含可复用的面板配置。
   * chat / revisions 留在字段里但一律是空的 —— 老版本的导出文件也长这样，
   * 导进去那边照样能读（读到的就是"只有做法"的一版）。
   */
  exportComponent(id: string): { name: string; json: string } | null {
    const body = this.panelBody(id);
    if (!body) return null;
    const full = this.withCraft(body); // 做法合回来（本体里可能只留了 text）
    const name = String(full.component || full.title || '').trim() || t('未命名组件');
    const pack = {
      ensoul: 1,
      kind: 'component',
      exportedAt: Date.now(),
      component: {
        name,
        title: full.title || name,
        panelKind: full.kind,
        look: full.look ?? {},
        spec: full.spec ?? {},
        chat: [],
        revisions: [],
      },
    };
    return { name, json: JSON.stringify(pack, null, 2) + '\n' };
  }

  /**
   * 导入一个组件文件 —— 变成 设置 → 组件 里的一条。
   *
   * 为什么给**新面板 id**、不沿用文件里那个：id 是"这台机器上哪一块面板"的身份证，
   * 同一个文件导两次、沿用原 id，就会两个本体抢一个身份。名字照原样留着 —— 那才是给人认的。
   */
  importComponent(raw: any): ComponentRef | null {
    const c = raw && typeof raw === 'object' ? (raw as { component?: any }).component : null;
    if (!c || typeof c !== 'object') return null;
    const name = String(c.name || c.title || '').trim().slice(0, 60);
    if (!name) return null;
    const kind = String(c.panelKind || c.kind || 'chat') as PanelKind;
    const id = W.newId('panel');
    const now = Date.now();
    const panel = {
      id,
      title: String(c.title || name).slice(0, 80) || name,
      kind,
      look: { ...defaultLook(), ...(c.look && typeof c.look === 'object' ? c.look : {}) },
      spec: { ...defaultSpec(kind), ...(c.spec && typeof c.spec === 'object' ? c.spec : {}) },
      component: name,
      chat: Array.isArray(c.chat) ? c.chat : [],
      revisions: [],
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    } as unknown as Panel;
    try {
      writeStow(id, panel, false); // 顺手把做法写进工作区那份（writeStow 里做的事）
    } catch (e) {
      console.error('[组件] 导入写本体失败：', e);
      return null;
    }
    this.rebuildStows();
    this.save();
    return this.stows.find((s) => s.id === id) ?? null;
  }

  /**
   * 把"这一刻开着的组件"的做法同步进那份可分发文件。
   *
   * 落在 flush 上：做法是面板自己的字段（改提示词、加按钮、换配色都改它），
   * 而每次改动都会排一次保存 —— 同步挂在同一个落盘点，就不用到处埋调用点，
   * 也不会出现"哪儿漏了一处、做法悄悄停在旧版本"。做法没变时它不写盘（putCraft 里判了）。
   */
  private syncCrafts() {
    try {
      for (const p of Object.values(this.ws.panels)) {
        if (isComponentPanel(p)) putCraft(p);
      }
    } catch (e) {
      console.error('[做法] 同步失败：', e);
    }
  }

  /**
   * 老版本把**所有**做法挤在一份 `.ensoul/library/presets.json` 里 —— 那份文件必须拆开，
   * 不拆的话"两个人各发布一个组件"照样会撞在同一份文件上（这正是要改掉的东西）。
   *
   * 拆的顺序：一件一件写进 `components/`，**全都落下来了才**把老文件改名收起来。
   * 有一件没落地就先别动老文件，下次启动接着拆 —— 老文件只是改名，后悔药留着。
   */
  private migrateLegacyCrafts() {
    const legacy = legacyCraftFile();
    if (!fs.existsSync(legacy)) return;
    const items = readLegacyCrafts();
    for (const it of items) {
      const owner = craftOwner(it);
      if (!owner || !it.name || (!it.look && !it.spec) || craftRemoved(owner)) continue;
      if (fs.existsSync(craftFileOf(owner))) continue;
      putCraft({
        id: owner,
        component: it.name,
        kind: it.kind,
        title: it.title,
        look: it.look,
        spec: it.spec,
      } as Panel);
      if (!fs.existsSync(craftFileOf(owner))) return; // 没落下来：先别动老文件
    }
    try {
      fs.renameSync(legacy, `${legacy}.migrated`);
      console.log(`[做法] 老的单文件已拆成一件一件（${items.length} 件），原文件改名成 presets.json.migrated 留着`);
    } catch (e) {
      console.error('[做法] 老文件收不走（内容已经拆好了）：', e);
    }
  }

  /**
   * 把还留在老的组件本体里的做法搬出来（早期版本做法和对话是装在一个文件里的）。
   *
   * 搬的顺序：先写进它自己那件文件，**确认真落好了才**重写本体把做法摘掉 ——
   * 摘早了、没写成功，那份做法就两头都没有了。
   * putCraft 返回"磁盘上现在是对的"，所以"本来就一样、没重写"也算落好了。
   * 只搬**还带做法**的本体（没有就说明搬过了）：所以这件事一台机器上每个组件只做一次。
   */
  private migrateStowCrafts() {
    let files: string[] = [];
    try {
      files = fs.readdirSync(stowDir()).filter((f) => f.endsWith('.json'));
    } catch {
      return; // 一个组件都没有：没什么可搬的
    }
    for (const f of files) {
      const full = path.join(stowDir(), f);
      try {
        // 先看文件头：不是组件（普通面板、员工工作面）就别读了 —— 里面可能是十几万字
        if (!COMPONENT_HEAD_RE.test(readHead(full) ?? '')) continue;
        const raw = JSON.parse(readTextFile(full)) as Panel;
        if (!raw || !hasCraft(raw)) continue; // 搬过了（本体里只剩 text）
        if (!isComponentPanel(raw)) continue;
        const id = String(raw.id || f.replace(/\.json$/, ''));
        if (craftRemoved(id) || fs.existsSync(craftFileOf(id))) continue;
        // 正开着的先跳过：存档里的做法可能比面板上这份旧，别拿旧的把它盖回去
        if (this.ws.panels[id]) continue;
        if (!putCraft({ ...raw, id })) continue; // 没写成，本体原样留着，下次启动接着搬
        writeStow(id, { ...raw, id }, !!raw.pinned); // 这次写进去时做法会被摘掉
        console.log(`[做法] 把「${raw.component}」的做法从本体搬进了可分发文件（本体只剩对话）`);
      } catch (e) {
        console.error('[做法] 搬家失败（本体没动）：', f, e);
      }
    }
  }

  /**
   * 给一块面板写下**组件声明** —— 面板算不算组件，只看有没有这一下（`isComponentPanel`）。
   *
   * 声明时顺手把本体写一份进 `components/<id>.json`：声明就是这个意思 ——
   * 从这一刻起它**被永久保存**，关不关都在架子上，本体一直在，只有用户在设置里点删除才会没。
   * **面板不从这里消失**（它多半正开着）：声明只是给它安了个家，接着用、接着关都不影响。
   * **也不进顶上那条收纳区** —— 那是 `pinned` 的事，得用户自己拖上去（或点「收进收纳区」）。
   */
  declareComponent(panelId: string, name?: string): ComponentRef | null {
    const live = this.ws.panels[panelId];
    const p = live;
    if (!p) return null;
    // 员工工作面不算组件（他是个人，不是可复用的做法）—— 不给它写声明，
    // 落点也就不在 设置 → 组件 那张架子上。他的名册由 dispatch 在 设置 → 员工 里管。
    if (p.privacy || p.noWorkspacePrompt) return null;

    const id = String(panelId || p.id);
    const declared = (name ?? '').trim().slice(0, 60) || p.component?.trim() || p.title?.trim();
    if (!declared) return null;
    const update = { component: declared, updatedAt: Date.now() };
    try {
      writeStow(id, { ...p, id, ...update }, !!p.pinned, { requireCraft: true });
    } catch (e) {
      console.error('[组件] 声明提交失败：', e);
      return null;
    }

    Object.assign(p, update);
    this.rebuildStows();
    this.save();
    return this.stows.find((s) => s.id === id) ?? null;
  }

  /**
   * **给一条组件改名** —— 声明名和面板标题**一起**改。
   *
   * 两处都得落：声明名写在文件头（列条目靠它认"这条是不是组件"），
   * 而设置里那一行显示的是**标题**（`componentRefs` 读的就是它）——
   * 只改一处就成了"清单上是新名字、打开还是旧名字"。
   * 做法文件那半跟着改（writeStow 顺手做）：换台机器 clone 下来看到的就是新名字。
   *
   * 这台机器上没有本体、只有工作区那份做法的（`craftOnly` 那几条），改的就是那一份。
   */
  renameComponent(id: string, name: string): boolean {
    const panelId = String(id || '');
    const next = String(name || '').trim().slice(0, 60);
    if (!panelId || !next) return false;

    const live = this.ws.panels[panelId];
    let body: Panel | undefined = live;
    if (!body) {
      try {
        const record = JSON.parse(readTextFile(stowFile(panelId))) as StoredPanelArchive;
        if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
        body = this.withCraft({ ...record, id: panelId });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }

    if (body) {
      const update = { component: next, title: next, updatedAt: Date.now() };
      try {
        writeStow(panelId, { ...body, ...update }, !!body.pinned, { requireCraft: true });
      } catch (e) {
        console.error('[组件] 改名提交失败：', e);
        return false;
      }
      if (live) Object.assign(live, update);
    } else {
      const cf = craftFileOf(panelId);
      try {
        const [found] = readCrafts(panelId);
        if (!found) return false;
        const { source, craftPath, ...cur } = found;
        writeFileAtomicSync(cf, JSON.stringify({ ...cur, name: next, title: next }, null, 2) + '\n');
      } catch (e) {
        console.error('[组件] 改名写做法失败：', e);
        return false;
      }
    }

    this.rebuildStows();
    this.save();
    return true;
  }

  /**
   * **释放**一条：把它从顶上那条收纳区**撤下来**，别的什么都不动。
   *
   * 跟"删除"是两回事：本体（对话、草稿、状态）一个字不丢，组件库里那一条照旧在、
   * 照样能打开 —— 只是不再占顶上一格。
   * 这就是"收纳区的条目放不掉、只能把组件整个删掉"那个缺口的补法。
   */
  unpinComponent(id: string): boolean {
    return this.setComponentPinned(id, false);
  }

  /**
   * **收进收纳区**：把库里的一条钉到顶上那条，条上就有它的入口。
   *
   * 跟"打开"不一样：面板开不开都行 —— 关着的就把本体文件里的标记写上，
   * 开着的连内存那份一起标。本体内容一个字不动。
   */
  pinComponent(id: string): boolean {
    return this.setComponentPinned(id, true);
  }

  private setComponentPinned(id: string, pinned: boolean): boolean {
    const live = this.ws.panels[id];
    const file = stowFile(id);
    let body: StoredPanelArchive | undefined;
    try {
      body = JSON.parse(readTextFile(file)) as StoredPanelArchive;
      if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !live) return false;
    }
    if (body && Boolean(body.pinned) !== pinned) {
      const { pinned: _previous, ...record } = body;
      try {
        // 保留旧档的内嵌做法和正文，只改列表在文件头读取的钉住标记。
        writePanelArchiveFile(file, { pinned, ...record });
      } catch (error) {
        console.error('[组件] 钉住状态保存失败：', error);
        return false;
      }
    }
    if (live) {
      if (pinned) live.pinned = true;
      else delete live.pinned;
      live.updatedAt = Date.now();
    }
    this.rebuildStows();
    this.save();
    return true;
  }

  /**
   * **克隆**一条组件：照它这一刻的样子**再开一块新的**（新 id、新的对话线程），
   * 原件一个字节不动。
   *
   * "组件可以实例化很多个新的出来"说的就是这一步：克隆出来的是同一个案例的**另一个实例**，
   * 带着声明（所以它也在组件库里、也被永久保存），但**不跟着钉住** ——
   * 想让它也挂在顶栏，自己拖上去。两份从此各聊各的。
   */
  cloneComponent(id: string, target?: DockTarget, index?: number): Panel | null {
    const src = this.panelBody(id);
    if (!src) return null;
    const copy = clonePanelInstance(src, W.newId('panel'));
    this.ws.panels[copy.id] = copy;
    this.ws = W.placeNewPanel(this.ws, copy.id, target, index);
    this.save();
    return copy;
  }

  /** 取一条组件的本体：开着就用内存里那份，没开就读它的存档（克隆要用） */
  private panelBody(id: string): Panel | null {
    const live = this.ws.panels[id];
    if (live) return live;
    try {
      const raw = JSON.parse(readTextFile(stowFile(id))) as StoredPanelArchive;
      if (raw && Array.isArray(raw.chat)) {
        const { replacedInlineHash: _archiveOnly, ...panel } = raw;
        return this.withCraft({ ...panel, id });
      }
    } catch {
      /* 读不到就当没有 */
    }
    return null;
  }

  /**
   * 把做法合回一份从存档读出来的本体。
   *
   * 做法住在那份可分发文件里（本体只留对话），所以还原时必须合一下 ——
   * 少了这一步，从架子打开一个组件就是一块没有提示词、配色也回默认的空面板，
   * 而且**不报任何错**。两份都缺时退回该类型的默认做法（面板起码能用）。
   */
  private withCraft(raw: Panel): Panel {
    const craft = craftOf(raw.id);
    // 本体里只留了 text（做法搬走时摘掉的），合回来时单独补上
    const kept = ((raw.spec || {}) as unknown as Record<string, unknown>).text;
    const spec: Record<string, unknown> = {
      ...((defaultSpec(raw.kind) || {}) as unknown as Record<string, unknown>),
      ...(((craft?.spec || raw.spec || {}) as unknown) as Record<string, unknown>),
    };
    if (kept !== undefined) spec.text = kept;
    return {
      ...raw,
      look: { ...defaultLook(), ...((craft?.look || raw.look || {}) as Panel['look']) },
      spec: spec as unknown as Panel['spec'],
      ...(craft?.chatSide ? { chatSide: craft.chatSide } : {}),
      ...(craft?.chatWSide ? { chatWSide: craft.chatWSide } : {}),
    };
  }

  /** 收纳区上最多摆几个（超出的收进「»」下拉）。别让人填出 0，最少留 1 个 */
  componentBarMax(): number {
    const n = this.ws.componentBarMax;
    return typeof n === 'number' && Number.isFinite(n) && n >= 1
      ? Math.min(60, Math.round(n))
      : DEFAULT_COMPONENT_BAR_MAX;
  }

  setComponentBarMax(n: number) {
    this.ws = { ...this.ws, componentBarMax: Math.max(1, Math.min(60, Math.round(Number(n) || DEFAULT_COMPONENT_BAR_MAX))) };
    this.save();
  }

  /**
   * 从收纳区**打开**一个面板 —— 入口是**持久的**，打开不消费条目。
   *
   *   · 面板已经开着 → 没给 target 就切到它（activate），给了 target 就把**同一个面板**
   *     挪到那儿。绝不再读一份存档盖上去 —— 那会把正在聊的对话换成旧快照。
   *   · 没开着 → 读 `components/<id>.json` 放回布局。**文件留着**：条目还在，
   *     关闭时（closePanel）状态会回存回这份文件，记录不因"打开过"少一个字。
   *
   * 不是"照它造一个"：id、对话、草稿、修订、模型选择都是原来那份。
   * 给了 target 就放在那儿（条目拖到布局里松手用的就是它）；
   * 没给就还是老路：放进主窗口第一组标签。
   */
  openComponent(id: string, target?: DockTarget, index?: number): Panel | null {
    const live = this.ws.panels[id];
    if (live) {
      if (target) this.dock(id, target, index); // dock 自己会 save
      this.activate(id);
      return this.ws.panels[id];
    }

    const raw = readStowedPanel(id);
    // 这台机器上没有它的本体（本体只在这台机器上，做法才跟着仓库走）：
    // 只要工作区里有那份做法，就照它**站起来一块** —— 换台机器点「打开」走的就是这条。
    if (!raw) return this.openCraftAsPanel(id, target, index);

    // 做法不在本体里（本体只留对话），从那份可分发文件取回来合上
    const { replacedInlineHash: _archiveOnly, ...panel } = raw;
    const back: Panel = { ...withoutPlacement(this.withCraft({ ...panel, id })), id, updatedAt: Date.now() };
    if (back.status === 'working') back.status = 'error'; // 收着的时候进程早没了，那一轮不可能还在跑

    this.ws.panels[id] = back;
    this.ws = W.placeNewPanel(this.ws, id, target, index);
    // **不删文件**：components/<id>.json 就是这个入口的本体，条目要一直留着
    this.save();
    return back;
  }

  /**
   * **这台机器上没有本体，只有工作区里那份做法** —— 照做法站起来一块。
   *
   * 换台机器 clone 下来点「打开」走的就是这条：做法跟着仓库走，所以那台机器上
   * 这块面板能照原样起来（提示词、按钮、配色都在），**对话从零开始** ——
   * 对话留在原来那台机器上，本来就不跟着走。
   *
   * id **就用做法里那个**（不是新造一个）：做法和面板本来就是同一条组件的两半，
   * 认同一个 id 才不会一开就多写一份重复的做法文件出来。
   */
  private openCraftAsPanel(id: string, target?: DockTarget, index?: number): Panel | null {
    const [craft] = readCrafts(id);
    if (!craft) return null;
    const kind = (craft.kind || 'chat') as PanelKind;
    const name = String(craft.name || craft.title || id).trim();
    if (!name) return null;
    const now = Date.now();
    const back: Panel = {
      id,
      title: String(craft.title || name).slice(0, 80) || name,
      kind,
      look: { ...defaultLook(), ...((craft.look || {}) as Panel['look']) },
      spec: {
        ...(defaultSpec(kind) as unknown as Record<string, unknown>),
        ...((craft.spec || {}) as Record<string, unknown>),
      } as unknown as Panel['spec'],
      ...(craft.chatSide ? { chatSide: craft.chatSide } : {}),
      ...(craft.chatWSide ? { chatWSide: craft.chatWSide } : {}),
      component: name,
      chat: [],
      revisions: [],
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    } as unknown as Panel;
    this.ws.panels[id] = back;
    this.ws = W.placeNewPanel(this.ws, id, target, index);
    this.save();
    return back;
  }

  /**
   * 老版本存的"组件"是**模板**（只有 kind + look + spec，没有对话），住在 workspace.components 里。
   * 收纳区改成按运行时收纳之后，模板没有对应的实例 —— 给它造一个**还没聊过的面板**存进去：
   * 打开它就得到那种类型的一个干净面板，老收藏一条都不丢，代码里也从此只剩一条路。
   *
   * 写失败的条目**留在原处**，下次启动接着迁（已经落地的按文件存在与否跳过）。
   */
  private migrateLegacyComponents() {
    const list = this.ws.components;
    if (!Array.isArray(list) || list.length === 0) return;

    const failed: PanelComponent[] = [];
    for (const c of list) {
      if (fs.existsSync(stowFile(c.id))) continue; // 上次已经迁过去了
      const now = c.createdAt || Date.now();
      const panel = completePanel({
        id: c.id,
        title: c.name,
        component: c.name,
        kind: c.kind,
        look: c.look,
        spec: c.spec,
        chat: [],
        revisions: [],
        origin: 'user',
        createdAt: now,
        updatedAt: now,
      });
      try {
        writeStow(c.id, panel, false);
      } catch (e) {
        console.error('[收纳] 老组件迁移失败，留到下次再迁：', c.id, e);
        failed.push(c);
      }
    }

    this.ws = { ...this.ws, components: failed.length ? failed : undefined };
    this.save();
  }

  /**
   * 把**员工工作面**从"组件"里摘出来（一次性归位，之后就再也不会进去）。
   *
   * 来由：eschat开一块后台工作面时顺手盖过一个组件声明，图的是"万一被关掉，
   * 回的是收纳区、还打得开"。代价是员工跑进了 设置 → 组件 那张架子 ——
   * 而**员工是一个人，不是一份可复用的做法**：他的身份在角色卡里，克隆、钉顶栏、
   * "声明为组件"这些动作对他一件都不成立。现在组件由 `isComponentPanel` 定，
   * 它把员工工作面排除在外（判据就是 `noWorkspacePrompt`，本来就是"我是员工面板"的意思）。
   *
   * 两件事一起做：
   *   · 开着的员工面板：把 `component` / `pinned` 摘掉 —— 此后它关闭时回「历史会话」，
   *     跟其它没声明的面板一个去处（名册里那个人照旧在，他的工作面随时叫得回来）。
   *   · 躺在 `components/` 里的员工本体（早先关掉时回存进去的）：搬去 `closed/`。
   *     本体一个字节不动，只是换了目录 —— 认它的是文件里那个字段，不是文件名。
   *
   * 判据取 `"noWorkspacePrompt": true` 这个**没转义的**字段。为什么不是 JSON.parse：
   * 这几份文件可能带着几十万字对话，为了一个布尔值把整份对话读成一个对象图不划算。
   * 而字符串值里的同名文字在 JSON 里一定是 `\"noWorkspacePrompt\"`（前面带反斜杠），
   * 那个反向断言正好把"对话里恰好聊到这个字段名"排除掉。
   */
  private detachAgentPanels() {
    for (const p of Object.values(this.ws.panels)) {
      if (!p || !p.noWorkspacePrompt) continue;
      if (!p.component && !p.pinned) continue;
      delete p.component;
      delete p.pinned;
      p.updatedAt = Date.now();
    }

    let files: string[] = [];
    try {
      files = fs.readdirSync(stowDir()).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    let moved = 0;
    for (const f of files) {
      const from = path.join(stowDir(), f);
      // 只认文件头（4KB 里就有那个字段）—— 不为搬个家把整段对话读进来
      if (!isAgentHead(readHead(from) ?? '')) continue;
      const to = path.join(closedDir(), f);
      try {
        fs.mkdirSync(closedDir(), { recursive: true });
        // 历史会话里已经有一条同 id 的（那份更新）：这一份就成了空壳
        if (fs.existsSync(to)) fs.unlinkSync(from);
        else fs.renameSync(from, to);
        moved++;
      } catch (e) {
        console.error('[组件] 员工工作面归位失败，先留在原处：', f, e);
      }
    }
    if (moved) console.log('[组件]', moved, t('份员工工作面搬回历史会话'));
  }

  /**
   * `components/` 里**没有组件声明**的文件搬回「历史会话」。
   *
   * 组件由**声明**定：面板上有 `component`才算数。目录里那些
   * 没声明的，是早先版本按"类型不是对话"自动收进来的（那时还没有声明这回事）——
   * 在这儿归位，历史会话里用户能看见、能处置，不用替谁删。
   * 两边存的是同一种东西（整个面板），所以搬就是改名，内容一个字节不动。
   *
   * 只读文件头认声明。把迁移后的组件头交给索引重建，启动时少扫一次目录。
   */
  private pruneUnclaimedStows(): Map<string, string> | undefined {
    let files: string[] = [];
    try {
      files = fs.readdirSync(stowDir()).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }

    const componentHeads = new Map<string, string>();
    let moved = 0;
    for (const f of files) {
      const from = path.join(stowDir(), f);
      const head = readHead(from);
      if (head === undefined) continue; // 暂时读不到，不能判断为无声明。
      if (COMPONENT_HEAD_RE.test(head)) {
        componentHeads.set(f, head);
        continue;
      }
      const to = path.join(closedDir(), f);
      try {
        fs.mkdirSync(closedDir(), { recursive: true });
        // 历史会话里已经有一条同 id 的（那份更新）：这一份就成了空壳
        if (fs.existsSync(to)) fs.unlinkSync(from);
        else fs.renameSync(from, to);
        moved++;
      } catch (e) {
        console.error('[组件] 没声明的条目归位失败，先留在原处：', f, e);
      }
    }
    if (moved) console.log('[组件]', moved, t('份没有声明的面板搬回历史会话'));
    return componentHeads;
  }

  private pruneBlankClosed() {
    const gone = this.closedArchive.pruneBlank();
    if (gone) console.log('[历史会话]', gone, t('个空面板已清理'));
  }

  /** 某个面板的修订历史，新的在前（每条带原始下标，恢复时要用） */
  history(panelId: string) {
    const p = this.ws.panels[panelId];
    if (!p) return [];
    return p.revisions.map((r, index) => ({ index, at: r.at, title: r.title, note: r.note })).reverse();
  }

  /**
   * 恢复到指定的那一版。
   *
   * 恢复之前先把**当前状态**也存成一版 —— 恢复本身也是一次改动，
   * 不留档的话"恢复错了"就没有第二次机会了。
   */
  restoreRevision(panelId: string, index: number): boolean {
    const p = this.ws.panels[panelId];
    const r = p?.revisions[index];
    if (!p || !r) return false;
    p.revisions.push({ at: Date.now(), kind: p.kind, title: p.title, look: p.look, spec: p.spec, note: t('恢复前自动留档') });
    p.redoRevisions = [];
    if (r.kind && r.kind !== p.kind) {
      p.kind = r.kind;
    }
    p.title = r.title;
    p.look = r.look;
    p.spec = r.spec;
    p.updatedAt = Date.now();
    this.save();
    return true;
  }

  // ---------------------------------------------------------------- 悬浮面板

  /**
   * 让面板脱离停靠树，浮在宿主窗口上。
   * 从这一刻起它不占布局 —— 旁边的面板会因为它走了而重新分配空间，
   * 这正是"便签"和"停靠面板"的区别。
   *
   * box 里的位置是**比例**（见 PanelFloat）：主进程只管存，
   * 换算成像素是渲染层的事（只有它知道那块区域此刻多大）。
   */
  floatPanel(
    panelId: string,
    host: string,
    anchor: string,
    box: { rx: number; ry: number; width: number; height: number },
  ) {
    const p = this.ws.panels[panelId];
    if (!p) return;
    this.ws = W.removeEverywhere(this.ws, panelId);
    this.ws.panels[panelId] = { ...withoutPlacement(p), float: { host, anchor, ...box }, updatedAt: Date.now() };
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = this.ws.floating
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
      .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    this.rehomeOrphans();
    // 这里也必须做一次：如果它落进去的那块区域正好是个空组（或者因为它的离开而空了），
    // 上面的 pruneEmptyTabs 已经把那块区域剪掉了，它的归属就悬空了 ——
    // 渲染层找不到区域就不会画它，表现就是"面板凭空消失"。
    this.reconcileFloatingPlacements();
    this.save();
  }

  /** 归位：从悬浮状态回到停靠树里 */
  dockFloatingPanel(panelId: string, target: DockTarget, index?: number) {
    const p = this.ws.panels[panelId];
    return !!p?.float && this.dock(panelId, target, index);
  }

  /** 挪动或改大小一个悬浮面板 */
  moveFloat(panelId: string, patch: Partial<PanelFloat>) {
    const p = this.ws.panels[panelId];
    if (!p?.float) return;
    this.ws.panels[panelId] = { ...p, float: { ...p.float, ...patch } };
    this.save();
  }

  /**
   * 取消悬浮。归宿按这个顺序找：
   *   1. 它依附的那块区域还在 → 就回那儿（它本来就是那块的附属）
   *   2. 那块区域没了 → 回**它所属的那个窗口**的第一组标签（不是主窗口！
   *      从浮窗里拖出来的便签，归位该回那个浮窗）
   *   3. 那个窗口也没了 → 才退回主窗口
   */
  unfloatPanel(panelId: string) {
    const p = this.ws.panels[panelId];
    if (!p?.float) return;
    const { host, anchor } = p.float;

    const win = host === 'main' ? null : this.ws.floating.find((w) => w.id === host);
    const root = host === 'main' ? this.ws.layout : win?.root;
    const toMain = (): DockTarget => ({
      where: 'main',
      tabId: W.firstTabGroup(this.ws.layout).id,
      mode: 'center',
    });

    if (root) {
      const back = (tabId: string): DockTarget =>
        host === 'main'
          ? { where: 'main', tabId, mode: 'center' }
          : { where: 'floating', windowId: host, tabId, mode: 'center' };

      if (W.tabById(root, anchor)) return this.dockFloatingPanel(panelId, back(anchor));
      return this.dockFloatingPanel(panelId, back(W.firstTabGroup(root).id));
    }

    this.dockFloatingPanel(panelId, toMain());
  }

  /**
   * 把一块面板变成**挂件窗口**（见 Panel.widget）：脱离停靠树，自己是一扇独立窗口。
   *
   * 和 floatPanel 的分水岭：那个浮在宿主窗口里，这个自己就是窗口 ——
   * 所以它也要从所有树里摘干净，否则会同时出现在树里和窗口上（两份，各改各的）。
   */
  floatWidget(panelId: string, box: Partial<PanelWidget> & { width?: number; height?: number }) {
    const p = this.ws.panels[panelId];
    if (!p) return;
    this.ws = W.removeEverywhere(this.ws, panelId);
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    const { widgetReturn: _previousWidget, float: _float, ...rest } = p;
    this.ws.panels[panelId] = {
      ...rest,
      hidden: false,
      widget: {
        x: Math.round(Number(box.x) || 0),
        y: Math.round(Number(box.y) || 0),
        width: Math.max(80, Math.round(Number(box.width) || 280)),
        height: Math.max(60, Math.round(Number(box.height) || 200)),
        transparent: box.transparent === true,
        // 卡面：窗口透明 + 页面里自己画那张卡（见 PanelWidget.card）
        card: box.card === true,
        onTop: box.onTop !== false,
        skipTaskbar: box.skipTaskbar !== false,
      },
      updatedAt: Date.now(),
    };
    this.cleanup();
    this.save();
  }

  /** 挪动/改大小一扇挂件窗口 */
  moveWidget(panelId: string, patch: Partial<PanelWidget>) {
    const p = this.ws.panels[panelId];
    if (!p?.widget) return;
    this.ws.panels[panelId] = { ...p, widget: { ...p.widget, ...patch } };
    this.save();
  }

  /** 取消挂件状态，把它摆回主窗口的停靠树里 */
  unwidget(panelId: string) {
    const p = this.ws.panels[panelId];
    if (!p?.widget) return;
    const { widget: previousWidget, ...rest } = p;
    this.ws.panels[panelId] = { ...rest, widgetReturn: { ...previousWidget, returnedAt: Date.now() } };
    this.dock(panelId, { where: 'main', tabId: W.firstTabGroup(this.ws.layout).id, mode: 'center' });
  }

  panel(id: string): Panel | undefined {
    return this.ws.panels[id];
  }

  createPanel(partial: Partial<Panel> & { kind?: PanelKind }, target?: DockTarget, index?: number): Panel {
    const id = W.newId('panel');
    const kind = partial.kind ?? 'chat';
    const now = Date.now();
    const panel: Panel = {
      id,
      title: partial.title ?? t('新面板'),
      kind,
      file: partial.file,
      ...(partial.fileVersion ? { fileVersion: partial.fileVersion } : {}),
      // **默认打底、调用方的盖上去** —— 不能写成 `partial.spec ?? defaultSpec(kind)`：
      // 调用方给了一个"只有 body+text"的 spec 时，?? 认定它有值、默认一个都不补，
      // 于是缺 actions/fields 的残件直接落到渲染层，一读 .length 就炸（踩过）。
      look: { ...defaultLook(), ...(partial.look ?? {}) },
      spec: { ...defaultSpec(kind), ...(partial.spec ?? {}) },
      chat: partial.chat ?? [],
      // 权限：调用方显式给了就听它，否则照设置里那个「默认权限」——
      // 这就是"新会话一落地是哪一档"的唯一落点（见 settings:setDefaultFullAccess）
      ...(typeof partial.fullAccess === 'boolean'
        ? { fullAccess: partial.fullAccess }
        : this.ws.defaultFullAccess === true
          ? { fullAccess: true }
          : {}),
      /*
       * 不留痕：只认“调用方明写"true”—— 没有一个“默认不留痕”的设置项，
       * 也不该有：不小心把整台机器设成不留痕，就是用户回头翻不到自己的历史。
       * 唯一的入口是组件库里那条模板（见 plugins/library/presets.json）。
       */
      ...(partial.privacy === true ? { privacy: true } : {}),
      revisions: [],
      origin: partial.origin ?? 'user',
      /*
       * **派生会话的记号**：调用方给了 `derivedFrom`，或者老写法只给了 `origin: '<面板 id>'`，
       * 这一格就补上。它决定"关掉时进不进历史会话"（见 closePanel）。
       *
       * 为什么在**建面板**这一处补，而不是留给插件各自记得写：插件的写法已经不一致了
       * （subagent 和 night-shift 都把父面板 id 塞进 origin，那是 origin 字段的本意之外的用法）。
       * 在入口把两种写法归一，新增的派生来源不用再教一遍。
       */
      ...(typeof partial.derivedFrom === 'string' && partial.derivedFrom.trim()
        ? { derivedFrom: partial.derivedFrom }
        : typeof partial.origin === 'string' && partial.origin.startsWith('panel-')
          ? { derivedFrom: partial.origin }
          : {}),
      createdAt: now,
      updatedAt: now,
      ...(partial.hidden ? { hidden: true } : {}),
      /*
       * **长流**（Ebot 这种无限长对话）：调用方明写才认，跟 `privacy` 同一把尺子。
       * 它决定三件事：histconv 不收它（见 plugins/histconv）、界面不摆历史抽屉
       * （见 ChatDock 的 minimal）、关掉它等于退后台而不是归档（见 closePanel）。
       */
      ...(partial.longFlow === true ? { longFlow: true } : {}),
      /*
       * **不挡事**（统筹打杂的助手）：明写才认。见 index.ts 那两处 busyCount() 守卫 ——
       * 它手里的一轮不拦住"换工作区 / 等全部结束再重启"。
       */
      ...(partial.noBlock === true ? { noBlock: true } : {}),
      /*
       * **工具白名单**（`Panel.tools`）与"员工工作面"标记（`noWorkspacePrompt`）。
       *
       * 插件可为新面板指定较窄的工具集，避免 Ebot 等面板装配完整工具表。
       *
       * 两个都只认调用方明写的值，不猜、不继承：
       *   · `tools` 是白名单（核心在装配时按它裁，见 agent.ts 的 toolsFor）
       *   · `noWorkspacePrompt` 是"员工工作面"标（换用 agent 底座提示）
       */
      ...(Array.isArray(partial.tools) && partial.tools.length
        ? { tools: partial.tools.map((x) => String(x)).filter(Boolean) }
        : {}),
      ...(partial.noWorkspacePrompt === true ? { noWorkspacePrompt: true } : {}),
      /*
       * **不许再叫人**（见 shared/types 的 `Panel.noDelegate`）：明写才认。
       *
       * 跟上面两个字段不同，它**不是**白名单、也不换系统提示 —— 它只是在装配工具表时
       * 再减一层（剔掉 subagent_run / dispatch / delegate_agent，见 agent.ts）。
       * 分身建出来必须带上它，否则分身还能派分身，深度没有上限。
       */
      ...(partial.noDelegate === true ? { noDelegate: true } : {}),
    };
    this.ws.panels[id] = panel;
    // 后台面板（hidden）：活在面板表里就够了，**不放进任何树** —— 界面上一个字都不显示，
    // 但它照样收得到消息、跑得完这一轮（见 Panel.hidden）。
    if (panel.hidden) {
      this.save();
      return panel;
    }
    this.ws = W.placeNewPanel(this.ws, id, target, index);
    this.save();
    return panel;
  }

  /**
   * 把当前的停靠树**拍成一份骨架**：只留形状、类型、规格，
   * 一个 panelId、一句对话都不带。
   *
   * 为什么必须有它：停靠树住在主进程，插件和界面都够不到 —— 而"记住一套布局"
   * 首先要能把它读出来。核心只提供这一个原语，其余（切片叫什么、存几份、
   * 放哪儿）全是用它的人的事。
   */
  sketchLayout(): SketchNode {
    const slotOf = (id: string): SketchSlot => {
      const p = this.ws.panels[id];
      const kind = (p?.kind ?? 'chat') as PanelKind;
      return {
        /** 记下**是哪一块** —— 切回来时要靠它找回原主，不靠类型猜 */
        id,
        kind,
        title: p?.title ?? t('新面板'),
        look: p?.look ?? defaultLook(),
        spec: p?.spec ?? defaultSpec(kind),
        ...(p?.file ? { file: p.file } : {}),
      };
    };
    const walk = (n: DockNode): SketchNode => {
      if (isTabGroup(n)) {
        const ids = n.panels.filter((id) => this.ws.panels[id]);
        const slots = ids.map(slotOf);
        const at = n.active ? ids.indexOf(n.active) : -1;
        return { type: 'tabs', slots, active: at < 0 ? Math.max(0, slots.length - 1) : at };
      }
      return {
        type: 'split',
        direction: n.direction,
        ratio: n.ratio,
        children: [walk(n.children[0]), walk(n.children[1])],
      };
    };
    return walk(this.ws.layout);
  }

  /**
   * 照一份骨架**重排工作区**（sketchLayout 的反操作）。
   *
   * 两条铁律，都是踩过坑写下来的：
   *
   *   1. **按 id 认人，绝不按类型猜。** 槽位记着那一块面板的 id，找回的就是它本人 ——
   *      对话、草稿、插件状态一并跟着走。id 不在了（用户真把它删了）这一格就**空着**：
   *      空着只是少一块，猜错是把别人的东西挪到自己位置上，性质和代价都不一样。
   *   2. **绝不新造面板。** 早先这里会照类型补一块新的出来，看着就像"现有的面板被克隆了"
   *      一份 —— 而真正的元凶不是补位，是下面那条：它把没进骨架的面板 `closePanel` 掉了，
   *      那些面板于是从面板表里消失，下次切回来槽位找不到主，只好再造一个。
   *      现在不进这一格的只**退到后台**（`hidden`），面板、对话、状态一个字都不丢，
   *      换回原来那一格原样回来。
   *
   * 为什么"退到后台"用 hidden 而不是关掉：关掉会写 closed/<id>.json 并把面板从面板表里
   * 摘出去（见 closePanel 的注释），台账一散，"切回去"就再也拼不回来了。hidden 是**在场**
   * 的另一种形态：收得到消息、跑得完这一轮，只是不占屏幕。
   *
   * 浮窗里的面板**不归切片管**（骨架记的是主窗口的摆法）：说到的才搬回主窗口，
   * 没说到的一个都不动 —— 早先那版把浮窗顺手掏空，窗口于是自己关了又开。
   */
  applySketch(
    sketch: SketchNode,
    extra?: { floating?: FloatingWindow[]; widgets?: { panelId: string; box: PanelWidget }[] }
  ): boolean {
    if (!sketch || (sketch.type !== 'tabs' && sketch.type !== 'split')) return false;

    // 动笔之前先把"谁在哪"一次性算清，别边改边看 —— 改到一半再问就是错的
    const inMain = new Set<string>();
    for (const t of W.tabGroupsOf(this.ws.layout)) t.panels.forEach((p) => inMain.add(p));
    const inFloat = new Set<string>();
    for (const w of this.ws.floating) for (const t of W.tabGroupsOf(w.root)) t.panels.forEach((p) => inFloat.add(p));

    // 老骨架（记 id 之前的版本）没有 id，按类型**在现有面板里**借一块顶上；借不到就空着。
    // 只借不造 —— 借来的那块仍然只有一个，不会凭空多出一份。
    const spare = new Map<string, string[]>();
    for (const id of inMain) {
      const p = this.ws.panels[id];
      const q = spare.get(p?.kind ?? '') ?? [];
      q.push(id);
      spare.set(p?.kind ?? '', q);
    }

    const used = new Set<string>();
    const build = (n: SketchNode): DockNode => {
      if (n.type === 'tabs') {
        const slots = (Array.isArray(n.slots) ? n.slots : []).slice(0, 48);
        const panels: string[] = [];
        for (const s of slots) {
          let id = s && typeof s.id === 'string' ? s.id : '';
          // 1. 如果在当前工作区活跃表中，且未被本次占用，直接认领
          if (id && this.ws.panels[id] && !used.has(id)) {
            // ok
          } else if (id && !this.ws.panels[id] && !used.has(id)) {
            // 2. 外部插件或先前被暂时关闭的面板：尝试从 closed/ 中无缝捞回复活，保留全部历史和状态
            if (this.reopenPanel(id, false)) {
              // 成功捞回
            } else {
              id = '';
            }
          } else {
            id = '';
          }
          // 3. 兜底容错（旧版本无 id 骨架）：同 kind 面板借用，绝不写死名字或硬编码类型
          if (!id && !(s && s.id)) {
            const q = spare.get(String((s && s.kind) || 'chat'));
            if (q && q.length) id = q.shift()!;
          }
          if (!id) continue; // 仍然无法恢复的槽位宁缺毋滥，保持空置，避免克隆捣乱
          used.add(id);
          panels.push(id);
        }
        const at = Math.max(0, Math.min(Math.round(Number(n.active) || 0), slots.length - 1));
        const pick = slots[at] && typeof slots[at].id === 'string' ? slots[at].id : '';
        const active = panels.includes(pick) ? pick : (panels[panels.length - 1] ?? null);
        return { type: 'tabs', id: W.newId('tabs'), panels, active };
      }
      const kids = Array.isArray(n.children) ? n.children : [];
      if (kids.length < 2 || !kids[0] || !kids[1]) {
        return { type: 'tabs', id: W.newId('tabs'), panels: [], active: null };
      }
      const ratio = Number(n.ratio);
      return {
        type: 'split',
        id: W.newId('split'),
        direction: n.direction === 'column' ? 'column' : 'row',
        ratio: Math.max(0.08, Math.min(0.92, Number.isFinite(ratio) ? ratio : 0.5)),
        children: [build(kids[0]), build(kids[1])],
      };
    };

    let next = W.pruneEmptyTabs(build(sketch));

    // 新版切片还指定浮窗与挂件。三种落点共用 used，先认领再收起其余面板。
    const floating = Array.isArray(extra?.floating) ? extra.floating : undefined;
    const restoredFloating: FloatingWindow[] | undefined = floating && [];
    if (floating && restoredFloating) {
      for (const win of floating) {
        if (!win?.root) continue;
        const alive = new Set<string>();
        for (const { panels } of W.tabGroupsOf(win.root)) {
          for (const id of panels) {
            if (used.has(id) || (!this.ws.panels[id] && !this.reopenPanel(id, false))) continue;
            used.add(id);
            alive.add(id);
          }
        }
        if (!alive.size) continue;
        const root = W.pruneEmptyTabs(W.pruneMissingPanels(win.root, alive));
        restoredFloating.push({ ...win, root });
      }
    }

    const widgets = Array.isArray(extra?.widgets) ? extra.widgets : undefined;
    const restoredWidgets = widgets && new Map<string, PanelWidget>();
    if (widgets && restoredWidgets) {
      for (const item of widgets) {
        if (!item?.panelId || !item.box) continue;
        const { panelId, box } = item;
        if (used.has(panelId) || (!this.ws.panels[panelId] && !this.reopenPanel(panelId, false))) continue;
        used.add(panelId);
        restoredWidgets.set(panelId, box);
      }
      for (const panel of Object.values(this.ws.panels)) delete panel.widget;
    }

    // 这一格摆法里没有的面板：退到后台（不销毁）。正在跑活的那几块例外 —— 并进第一组留着，
    // 别把跑到一半的一轮掐断。
    const keep: string[] = [];
    const away: string[] = [];
    for (const id of Object.keys(this.ws.panels)) {
      if (used.has(id)) continue;
      const p = this.ws.panels[id];
      if (!p || p.hidden || p.float) continue;
      if (p.widget && !restoredWidgets) continue; // 旧预设没有记录挂件，照旧留在桌面。
      if (!inMain.has(id) && !inFloat.has(id)) {
        away.push(id); // 哪棵树里都没有的漏网面板，一并收后台，别让它被 cleanup 又塞回布局
        continue;
      }
      if (inFloat.has(id) && !restoredFloating) continue; // 旧版骨架未指定浮窗时留在原位
      if (p.status === 'working') {
        keep.push(id);
        used.add(id);
        continue;
      }
      away.push(id);
    }
    for (const id of keep) {
      // insertPanel 是纯函数：返回值必须接住，丢了就等于没插
      next = W.insertPanel(next, W.firstTabGroup(next).id, id);
    }

    // 认领的面板从旧树摘干净，恢复到预设指定的单一位置。
    for (const id of used) {
      const p = this.ws.panels[id];
      if (!p) continue;
      const widget = restoredWidgets?.get(id);
      if (p.hidden || p.float || p.widget || widget) {
        const rest = withoutPlacement(p);
        this.ws.panels[id] = widget ? { ...rest, widget: { ...widget } } : rest;
      }
      this.ws = W.removeEverywhere(this.ws, id);
    }

    // 退场的：从树里摘掉、标成后台。**不写 closed、不离表** —— 切回去还认得出它们
    for (const id of away) {
      const p = this.ws.panels[id];
      if (!p) continue;
      this.ws = W.removeEverywhere(this.ws, id);
      const { float: _f, ...rest } = p;
      this.ws.panels[id] = { ...rest, hidden: true, updatedAt: Date.now() };
    }

    this.ws.layout = W.pruneEmptyTabs(next);

    if (restoredFloating) this.ws.floating = restoredFloating;

    this.cleanup();
    this.save();
    return true;
  }

  /**
   * 收进后台：脱离停靠树，但**留在面板表里** —— 不占布局、界面上不显示，
   * 却还活着（收得到消息、跑得完这一轮，对话照旧落在自己的 chat 里）。
   *
   * 跟 closePanel 的分水岭：那个是"放回家"（写文件、从面板表里摘掉），
   * 摘掉之后就收不到消息了 —— 那是结束。这里只是让它从界面上退场。
   */
  hidePanel(id: string): boolean {
    const p = this.ws.panels[id];
    if (!p) return false;
    this.ws = W.removeEverywhere(this.ws, id);
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = this.ws.floating
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
      .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    this.ws.panels[id] = { ...withoutPlacement(p), hidden: true, updatedAt: Date.now() };
    this.reconcileFloatingPlacements();
    this.save();
    return true;
  }

  /** 把后台的面板摆回布局（默认落在主窗口第一组；给了 target 就落在那儿） */
  showPanel(id: string, target?: DockTarget): boolean {
    const p = this.ws.panels[id];
    if (!p) return false;
    if (W.findPanel(this.ws, id)) {
      if (target) return this.dock(id, target);
      const repair = Boolean(p.hidden || p.float || p.widget);
      if (repair) this.ws.panels[id] = { ...withoutPlacement(p), updatedAt: Date.now() };
      if (!this.activate(id) && repair) this.save();
      return true;
    }
    this.ws.panels[id] = { ...withoutPlacement(p), updatedAt: Date.now() };
    this.ws = W.placeNewPanel(this.ws, id, target);
    this.save();
    return true;
  }

  patchPanel(id: string, patch: Partial<Panel>) {
    const p = this.ws.panels[id];
    if (!p) return null;
    /*
     * `chat` 只许是数组 —— 传 undefined / null 一律当作“没改这一格”。
     *
     * 为什么这句非加不可：Object.assign 把 chat 写成 undefined 之后，JSON.stringify
     * 会把整格**默默去掉**（undefined 不是合法 JSON），盘上就留下一块没有 chat 的面板文件。
     * 下次读盘那个字段就是 undefined，用户在这块面板说下一句话时
     * `panel.chat.push` 才炸 —— 而它长得像“发不出去”，一路查不到根上（真踩过）。
     * 写空会话请显式传 []；“别动这一格”就别把 chat 放进来。
     */
    const next: Partial<Panel> = { ...patch };
    if ('chat' in next && !Array.isArray(next.chat)) delete next.chat;
    /*
     * `spec` **只改点名的字段**，没点名的取当前真源（见 shared/desktop-note 的 mergeSpec）。
     *
     * 为什么：调用方手里的 spec 往往是**上一次广播**给它的快照
     * （`{ ...panel.spec, text }` 这种拼法到处都是）。整份盖上去时，这中间别人改过的
     * 另一个字段（systemPrompt、actions、桌面组件的 text）就被旧值静默抹掉了。
     * 合并之后语义对所有老调用方不变 —— 它们都把整份 spec 摊开传过来，合并结果与盖上去逐字相同。
     */
    if (next.spec && p.spec) {
      const merged = mergeSpec(p.spec, next.spec);
      if (merged) next.spec = merged;
      else delete next.spec;
    }
    Object.assign(p, next, { updatedAt: Date.now() });
    this.save();
    return p;
  }

  /**
   * **定点**改一份桌面组件配置里某一张便签的文本（见 shared/desktop-note 的 mergeNoteText）。
   *
   * 跟 patchPanel 的分水岭：只碰 `spec.text` 里 path 指向的那一个节点，别的节点、
   * 别的配置字段一个字不动；而且判据全在主进程这一侧 —— 拿的是**此刻**的配置，
   * 不是调用方渲染时那份快照。所以别处的改动不会被旧快照回退。
   *
   * 返回 ok:false 时**一个字节都没写**（caller 要把本地草稿留着）：
   *   invalid / missing / kind-changed / conflict 四类原因见 NotePatchReason。
   * 返回 ok:true + changed:false = 便签本来就是这个内容，连盘都不用碰。
   */
  patchDesktopNote(id: string, path: readonly number[], value: string, baseline?: string | null): NotePatchResult {
    const p = this.ws.panels[id];
    if (!p) return { ok: false, reason: 'missing' };
    if (p.kind !== 'desktop-ui') return { ok: false, reason: 'invalid' };
    const outcome = mergeNoteText(p.spec?.text ?? '', path, String(value ?? ''), baseline);
    if (outcome.ok && outcome.changed) {
      p.spec = { ...p.spec, text: outcome.text ?? p.spec.text };
      p.updatedAt = Date.now();
      this.save();
    }
    return outcome;
  }

  /**
   * **只改点名的那几格**替换一份桌面组件配置（desktop_ui 工具 / 生成流程走这条路）。
   *
   * 为什么要它：那些调用方拼的是 `{ ...panel.spec, text, actions: [], fields: [] }`。
   * 面板对象是主进程里那个**活的**对象，所以 `...panel.spec` 此刻确实是真源 ——
   * 但这仍然是一种"整份盖上去"的写法，靠的是"拼那份 spec 的时候没人插进来"。
   * 改成在主进程里现取现合并，这类隐式前提就不需要了（见 shared/desktop-note 的 mergeSpec）。
   */
  replaceDesktopSpec(id: string, partial: Partial<PanelSpec>, kind: PanelKind = 'desktop-ui') {
    const p = this.ws.panels[id];
    if (!p) return null;
    const spec = mergeSpec(p.spec, partial) ?? p.spec;
    Object.assign(p, { kind, spec, updatedAt: Date.now() });
    this.save();
    return p;
  }

  /** 真删除：面板连同它在树里的位置一起消失 */
  deletePanel(id: string) {
    delete this.ws.panels[id];
    // 面板真没了，它那份正文文件也收掉；缓存一起清，免得将来复用同一个 id 时读到旧内容
    this.bodyCache.delete(id);
    try {
      fs.unlinkSync(bodyFile(id));
    } catch {
      /* 文件本来就不在就算了 */
    }
    // 面板真删了，它选的模型也一起忘掉 —— 否则 workspace.json 里会攒一堆死键
    if (this.ws.panelModels?.[id] !== undefined) {
      const next = { ...this.ws.panelModels };
      delete next[id];
      this.ws = { ...this.ws, panelModels: next };
    }
    // 思考水平同理：面板真没了，它那一档也一起忘掉，别在 workspace.json 里攒死键
    if (this.ws.thinks?.[id] !== undefined) {
      const next = { ...this.ws.thinks };
      delete next[id];
      this.ws = { ...this.ws, thinks: next };
    }
    this.ws = W.removeEverywhere(this.ws, id);
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = this.ws.floating
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
      .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    // 真删了：它在面板之外留下的那几份也一起收（清单见 purgePanelData）
    purgePanelData(id);
    this.save();
  }

  // ---------------------------------------------------------------- 关掉的面板

  /** 需要保留的本体写成归档后，才从面板表和停靠树摘掉。 */
  closePanel(id: string, hasDraftMedia = false, recent?: { senderId: number; report(archive: RecentPanelClose): void }): boolean {
    const panel = this.ws.panels[id];
    if (!panel) return false;
    if (panel.longFlow) return this.hidePanel(id);

    const stowed = !panel.privacy && isComponentPanel(panel);
    let archived = stowed;
    let recentArchive = false;
    try {
      if (stowed) {
        writeStow(id, { ...panel, ...this.archiveMetadata(id) }, !!panel.pinned);
      } else if (!panel.privacy) {
        const archive = panelArchiveSnapshot(panel, hasDraftMedia);
        if (archive) {
          const placement = W.closedTabPlacement(this.ws, id);
          const record = { ...archive, closedPlacement: placement, ...this.archiveMetadata(id) };
          this.closedArchive.write(id, record);
          archived = true;
          recentArchive = !!placement && !panel.hidden && !panel.float && !panel.widget && !isDerivedPanel(panel);
        }
      }
      if (archived) this.retireArchivedBody(id);
    } catch (error) {
      console.error(stowed ? '[关闭] 回存条目失败，取消关闭：' : '[关闭] 存档失败，取消关闭：', error);
      return false;
    }

    delete this.ws.panels[id];
    if (!archived) this.removeBody(id);

    this.ws = W.removeEverywhere(this.ws, id);
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = this.ws.floating
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
      .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    this.reconcileFloatingPlacements();
    if (panel.privacy) purgePanelData(id);
    if (stowed) this.rebuildStows();
    this.save();
    this.recentCloses.delete(id);
    if (recent && recentArchive && this.ws.workspace) {
      const receipt = { ticket: ++this.nextCloseTicket, workspace: this.ws.workspace };
      this.recentCloses.set(id, { ...receipt, senderId: recent.senderId });
      if (this.recentCloses.size > 256) {
        const oldest = this.recentCloses.keys().next().value;
        if (oldest !== undefined) this.recentCloses.delete(oldest);
      }
      recent.report(receipt);
    }
    return true;
  }

  /** 档案回执属于发起关闭的窗口，也只对应同一次关闭。 */
  recentCloseStatus(id: string, expected: RecentPanelClose, senderId: number | undefined): 'ready' | 'stale' | 'failed' {
    const close = this.recentCloses.get(id);
    if (!close || close.senderId !== senderId || close.workspace !== this.ws.workspace
        || close.workspace !== expected?.workspace || close.ticket !== expected?.ticket || this.ws.panels[id]) return 'stale';
    try {
      return this.closedArchive.has(id) ? 'ready' : 'stale';
    } catch {
      return 'failed';
    }
  }

  /** 暂存媒体只在仍可打开同一实例的本体存在时留在内存。 */
  hasDraftArchive(id: string, createdAt: number): boolean {
    const matches = (file: string, read: () => Panel | null) => {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        this.draftArchives.delete(file);
        return false;
      }
      // 恢复入口可能保留很长的对话。同一份归档只解码一次。
      const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
      const cached = this.draftArchives.get(file);
      if (cached?.stamp === stamp) return cached.createdAt === createdAt;
      const panel = read();
      const archivedAt = panel?.id === id && !panel.privacy && Number.isFinite(panel.createdAt) ? panel.createdAt : null;
      this.draftArchives.set(file, { stamp, createdAt: archivedAt });
      return archivedAt === createdAt;
    };
    return matches(closedFile(id), () => this.closedArchive.read(id)) || matches(stowFile(id), () => {
      const panel = readStowedPanel(id, true);
      return panel && isComponentPanel(panel) ? panel : null;
    });
  }

  closedPanels(): ClosedRef[] {
    return this.closedArchive.list().filter((entry) => !Object.hasOwn(this.ws.panels, entry.id));
  }

  /** 把收起来的面板放回来 —— 对话记录一并回来 */
  reopenPanel(id: string, placeInLayout = true): boolean {
    if (Object.hasOwn(this.ws.panels, id)) return false;
    const record = this.closedArchive.read(id);
    if (!record) return false;

    const { closedPlacement, replacedInlineHash: _archiveOnly, keptForDraftMedia: _draftOnly, ...panel } = record;
    const back: Panel = { ...completePanel(panel), id, updatedAt: Date.now() };
    delete back.closedAt;
    delete back.float;
    delete back.hidden;
    // 旧记录里可能还残留桌面坐标，实际关闭的标签回到原来的组。
    if (typeof closedPlacement?.tabId === 'string' && closedPlacement.tabId) delete back.widget;
    /*
     * 它睡着的这段时间进程早没了，那一轮不可能还在跑 —— 跟开机（load 里那句）、
     * 从收纳区开回来（openStowed）用的是同一条判据。
     *
     * **少这一句就出事故**：一块被杀在半路的面板，收尾那段一次都没跑过，status
     * 永久停在 working；从历史会话唤醒它，它就**带着 working 复活**。而谁拿 working
     * 当"他正在跑"的守卫，谁就被它永久卡死 —— eschat 给员工发消息正是这么被吞掉的
     * （用户按了发送，界面上什么都不发生，右侧连自己发的那句都看不见）。
     */
    if (back.status === 'working') back.status = 'error';

    this.recentCloses.delete(id);
    this.ws.panels[id] = back;
    if (placeInLayout && !back.widget) this.ws = W.placeClosedPanel(this.ws, id, closedPlacement);
    // 先提交活面板和位置。防抖保存完成前，关闭记录仍是重启时的恢复来源。
    const unsubscribe = this.onDidPersist(() => {
      unsubscribe();
      if (Object.hasOwn(this.persistedPanels, id) && Object.hasOwn(this.ws.panels, id)) this.closedArchive.remove(id);
    });
    this.save();
    return true;
  }

  /**
   * 彻底忘掉一条 —— 归档 + 它散在外面的全部配套数据。
   *
   * 返回清掉了什么，给界面报一句实话（“删了 3 份”比“已删除”有用）。
   */
  forgetClosed(id: string): PurgeReport {
    const report: PurgeReport = { removed: [], failed: [] };
    // 设置窗口可能拿着过期的历史列表。已经放回来的面板仍在使用它的附件和插件状态。
    if (this.ws.panels[id]) return report;
    try {
      if (!this.closedArchive.has(id)) return report;
    } catch {
      report.failed.push(closedFile(id));
      return report;
    }

    // 归档是界面里的重试入口。等其余文件都已清理，才移除最后这个入口。
    dropPanelSpace(id, report);
    purgePanelData(id, report);
    if (!report.failed.length) {
      this.closedArchive.remove(id, report);
      if (!report.failed.length) this.recentCloses.delete(id);
    }
    return report;
  }

  /** 激活某个标签组里的面板 */
  activate(panelId: string): boolean {
    if (this.ws.panels[panelId]?.hidden) return this.showPanel(panelId);
    const next = W.activatePanel(this.ws, panelId);
    if (next === this.ws) return false;
    this.set(next);
    return true;
  }

  // ---------------------------------------------------------------- 停靠

  /** 拖放的落点：中央并入标签组，四边自然分出新的停靠区 */
  dock(panelId: string, target: DockTarget, index?: number) {
    const panel = this.ws.panels[panelId];
    if (!panel) return false;
    const without = W.removeEverywhere(this.ws, panelId);
    const next = W.dockPanel(without, panelId, target, index);
    if (next === without) return false;
    this.ws = next;
    if (panel.float || panel.hidden || panel.widget) {
      this.ws.panels[panelId] = { ...withoutPlacement(panel), updatedAt: Date.now() };
    }
    this.cleanup();
    this.save();
    return true;
  }

  /**
   * 拖动**整个标签组**。
   *   中央 = 把它的面板并进目标组，源组消失
   *   四边 = 整组作为一块挪到目标旁边
   * 跨宿主时四边落点降级为"并入标签"（不做跨树搬整块），行为可预期。
   */
  dockTab(tabId: string, target: DockTarget, fromWindowId?: string) {
    const toWindowId = target.where === 'floating' ? target.windowId : undefined;
    const rootOf = (winId?: string) => winId === undefined ? this.ws.layout : this.ws.floating.find((w) => w.id === winId)?.root;
    const fromRoot = rootOf(fromWindowId);
    const toRoot = rootOf(toWindowId);
    const moving = fromRoot && W.tabById(fromRoot, tabId);
    if (!fromRoot || !toRoot || !moving) return false;

    const sameHost = fromWindowId === toWindowId;
    if (sameHost && tabId === target.tabId) return true;
    const mode = sameHost ? target.mode : 'center';
    const merge = mode === 'center' || mode === 'tabs';
    if ((merge || !target.root) && !W.tabById(toRoot, target.tabId)) return false;

    const source = W.closeTabGroup(fromRoot, tabId);
    const base = sameHost ? source : toRoot;
    let destination: DockNode;
    if (merge) destination = W.mergeTabGroup(base, target.tabId, moving);
    else if (target.root) destination = W.insertRootBeside(base, mode, moving);
    else destination = W.insertNodeBeside(base, target.tabId, mode, moving);

    const updated = (root: DockNode, winId?: string) => {
      if (winId === toWindowId) return destination;
      if (winId === fromWindowId) return source;
      return root;
    };
    this.ws = {
      ...this.ws,
      layout: updated(this.ws.layout),
      floating: this.ws.floating.map((win) => ({ ...win, root: updated(win.root, win.id) })),
    };
    this.cleanup();
    this.save();
    return true;
  }

  /** 把整个标签组分离成一个新浮窗（组里的面板一起走） */
  detachTabGroup(
    tabId: string,
    at?: { x: number; y: number },
    fromWindowId?: string,
    size?: { width: number; height: number },
    /** 拖动途中撕下来时为 true：源窗口先留着，松手之后再收（和 detachPanel 同一个道理） */
    keepSource = false,
    open?: (window: FloatingWindow) => boolean,
  ): FloatingWindow | null {
    const fromRoot = fromWindowId
      ? (this.ws.floating.find((w) => w.id === fromWindowId)?.root ?? null)
      : this.ws.layout;
    const tab = fromRoot ? W.tabById(fromRoot, tabId) : null;
    if (!fromRoot || !tab || tab.panels.length === 0) return null;
    const without = W.removeNode(fromRoot, tabId);
    if (!without) return null; // 只剩这一组时没有别的落脚点，不动

    const win: FloatingWindow = {
      id: W.newId('win'),
      // 尺寸照传进来的来（主进程已经换算成方形，见 windows.floatSize）——
      // 忽略了它就退回 emptyRect 那块宽扁的默认板子
      rect: {
        ...emptyRect(),
        x: at?.x ?? 280,
        y: at?.y ?? 200,
        ...(size
          ? { width: Math.max(360, Math.round(size.width)), height: Math.max(360, Math.round(size.height)) }
          : {}),
      },
      root: tab,
    };
    if (open && !open(win)) return null;

    if (!fromWindowId) this.ws = { ...this.ws, layout: W.pruneEmptyTabs(without) };
    else
      this.ws = {
        ...this.ws,
        floating: this.ws.floating.map((w) => (w.id === fromWindowId ? { ...w, root: without } : w)),
      };
    // 拖动途中撕下来：源窗口这一会儿就算空了也不能收 —— 它正是拿着这一拖的那扇窗，
    // 把它收掉，指针捕获和松手信号就一起没了，撕出来那块会永远挂在光标下（还是一块白板）。
    if (keepSource && fromWindowId) {
      this.keepEmpty = fromWindowId;
      // 记号自带寿命：到点自己失效并回收，绝不依赖"有人来收尾"
      if (this.keepTimer) clearTimeout(this.keepTimer);
      this.keepTimer = setTimeout(() => {
        this.keepTimer = null;
        this.keepEmpty = null;
        this.reapEmptyWindows();
      }, 4000);
    }
    this.ws = { ...this.ws, floating: [...this.ws.floating, win] };
    this.cleanup();
    this.save();
    return win;
  }

  setRatio(splitId: string, ratio: number, windowId?: string) {
    if (!windowId) this.set({ ...this.ws, layout: W.setRatio(this.ws.layout, splitId, ratio) });
    else this.set({ ...this.ws, floating: this.ws.floating.map((w) => (w.id === windowId ? { ...w, root: W.setRatio(w.root, splitId, ratio) } : w)) });
  }

  closeTabGroup(tabId: string, windowId?: string) {
    if (!windowId) {
      const layout = W.pruneEmptyTabs(W.closeTabGroup(this.ws.layout, tabId));
      this.set({ ...this.ws, layout });
    } else {
      const floating = this.ws.floating
        .map((w) => (w.id === windowId ? { ...w, root: W.pruneEmptyTabs(W.closeTabGroup(w.root, tabId)) } : w))
        .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
      this.set({ ...this.ws, floating });
    }
  }

  // ---------------------------------------------------------------- 浮窗

  /**
   * **这一次被开到台面上的后台面板**（`hidden` 的那些）→ 记它被开进了哪一扇浮窗。
   *
   * 为什么要记一笔：后台面板本来不属于任何树（见 `hidePanel`），把它塞进浮窗就得当场
   * 摘掉 `hidden`，否则 `cleanup` 那一支会照样把它当"不归布局管"跳过 —— 界面上就是一块
   * 开出来了、里面什么都没有的白窗（「点了任务行 → 打开是空白」的真身）。
   *
   * 值存**窗口 id**，不是简单的"记过名"：这一笔只对那扇临时窗口有效。
   * 用户要是把这块从浮窗里拖回布局 / 拖进别的窗口，那笔账自然落空（那扇窗 eventually 被
   * reapEmptyWindows 收掉时这一格一起清），它就按普通面板过活，不会哪天又被莫名塞回后台。
   */
  private liftedFromHidden = new Map<string, string>();

  /** 把面板分出去：它自己成一棵新树（浮窗），所以往后还能往里放别的面板 */
  detachPanel(
    panelId: string,
    at?: { x: number; y: number },
    size?: { width: number; height: number },
    /** 拖动途中撕下来时为 true：源窗口先留着，松手之后再收（见下面的 filter） */
    keepSource = false,
    open?: (window: FloatingWindow) => boolean,
  ): FloatingWindow | null {
    const panel = this.ws.panels[panelId];
    if (!panel) return null;
    const rect: Rect = {
      ...emptyRect(),
      x: at?.x ?? 280,
      y: at?.y ?? 200,
      // 拖出来的那块照着它在布局里原来占的地方开 —— 一出来就跟原来一样大，不用再拉一次
      ...(size ? { width: Math.max(320, Math.round(size.width)), height: Math.max(220, Math.round(size.height)) } : {}),
    };
    const win: FloatingWindow = { id: W.newId('win'), rect, root: W.makeTabGroup(W.newId('tabs'), [panelId]) };
    // 原生窗口的构造失败时不摘标签，也不触发工作区保存。
    if (open && !open(win)) return null;

    // 新窗口接管后，面板只保留新树的位置。临时从后台打开的面板在关窗时归还后台。
    if (panel.hidden || panel.float || panel.widget) {
      this.ws.panels[panelId] = { ...withoutPlacement(panel), updatedAt: Date.now() };
      if (panel.hidden) this.liftedFromHidden.set(panelId, win.id);
    }

    this.ws = W.removeEverywhere(this.ws, panelId);
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = [
      ...this.ws.floating
        .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
        // keepSource：拖动途中撕下来时源窗口**先留着** —— 它是拿着这一拖的那个窗口，
        // 在松手之前把它关掉，指针捕获和收尾信号就一起没了，那一块会永远挂在光标下。
        // 松手之后由 reapEmptyWindows 收掉。
        .filter((w) => keepSource || W.tabGroupsOf(w.root).some((t) => t.panels.length > 0)),
      win,
    ];
    this.save();
    return win;
  }

  /** 只有撕出的窗口和源宿主都没发生后续布局操作时，才能恢复原来的停靠树。 */
  rollbackTear(
    windowId: string, detached: DockNode, sourceWindowId: string | undefined, before: DockNode, after: DockNode,
    carriedNotes: ReadonlyMap<string, PanelFloat>,
  ): boolean {
    const provisional = this.ws.floating.find(window => window.id === windowId);
    const source = sourceWindowId ? this.ws.floating.find(window => window.id === sourceWindowId)?.root : this.ws.layout;
    if (!provisional || provisional.root !== detached || source !== after || provisional.parent) return false;
    // 临时窗只带着本次搬来的原便签时才能撤回。其后增添、挪动或缩放的便签留在临时窗。
    if (this.ws.floating.some(window => window.parent === windowId)
      || Object.values(this.ws.panels).some(({ id, float }) => float?.host === windowId && carriedNotes.get(id) !== float)) return false;
    this.ws = {
      ...this.ws,
      layout: sourceWindowId ? this.ws.layout : before,
      floating: this.ws.floating.filter(window => window.id !== windowId)
        .map(window => window.id === sourceWindowId ? { ...window, root: before } : window),
    };
    this.reconcileFloatingPlacements();
    this.save();
    return true;
  }

  /** 归一化：浮窗整棵树并回主窗口（并成标签，不再凭空分出新的区） */
  attachWindow(windowId: string, targetTabId?: string, index?: number) {
    const win = this.ws.floating.find((w) => w.id === windowId);
    if (!win) return;
    const ids = W.tabGroupsOf(win.root).flatMap((t) => t.panels);
    let layout = this.ws.layout;
    const tabId = (targetTabId && W.tabById(layout, targetTabId)) ? targetTabId : W.firstTabGroup(layout).id;
    let insertIdx = index;
    /*
     * ==临时提到台面的后台面板，到这扇窗关掉时回后台==。
     *
     * 它们本来的身份是"在面板表里、不在任何树里"（见 hidePanel）。那一扇浮窗只是
     * 借给用户看一眼，窗口一收就该还回原样 —— 否则点一次任务行，那块员工工位
     * 就永久落进了主布局，每点一次多一格（见 liftedFromHidden）。
     *
     * 认的是**窗口 id**：这块面板要是早被拖回布局 / 拖进别的窗了，这一笔已经不作数，
     * 它按普通面板过活（下面顺手把那笔清掉）。
     */
    for (const id of ids) {
      if (this.liftedFromHidden.get(id) === windowId) {
        this.liftedFromHidden.delete(id);
        this.ws = W.removeEverywhere(this.ws, id);
        const p = this.ws.panels[id];
        if (p) {
          const { float: _f, ...rest } = p;
          this.ws.panels[id] = { ...rest, hidden: true, updatedAt: Date.now() };
        }
        continue;
      }
      layout = W.insertPanel(layout, tabId, id, insertIdx);
      if (insertIdx !== undefined) insertIdx++;
    }
    this.set({
      ...this.ws,
      layout: W.pruneEmptyTabs(layout),
      floating: this.ws.floating.filter((w) => w.id !== windowId),
    });
    // 这个窗口没了，挂在它下面的得重新找家
    this.cleanup();
    this.save();
  }

  /**
   * 把一个浮窗挂到另一个窗口上（`'main'` 或另一个浮窗的 id）；不传就是解除。
   *
   * 这里必须防环：A 挂到 B 上、B 又挂到 A 上，之后"宿主动我就动"会来回传，
   * 两个窗口一起飞出去。所以挂之前沿 parent 链往上走一遍，撞见自己就拒绝。
   */
  setWindowParent(windowId: string, parent?: string) {
    if (!windowId || windowId === parent) return;
    const next = this.ws.floating.map((w) => (w.id === windowId ? { ...w, parent } : w));
    if (parent) {
      let cur: string | undefined = parent;
      const seen = new Set<string>();
      while (cur && cur !== 'main' && !seen.has(cur)) {
        if (cur === windowId) return; // 会绕成一圈，不挂
        seen.add(cur);
        cur = next.find((w) => w.id === cur)?.parent;
      }
    }
    this.ws = { ...this.ws, floating: next };
    this.save();
  }

  /** 挂在某个窗口下面的浮窗 */
  childrenOf(windowId: string): FloatingWindow[] {
    return this.ws.floating.filter((w) => w.parent === windowId);
  }

  /**
   * 把一个浮窗并进另一个宿主：目标是主窗口就是"收回"，目标是另一个浮窗就是并进它那一组标签。
   * 拖到目标窗口的**标签栏**上松手走这条。
   */
  mergeWindowInto(windowId: string, targetId: string, targetTabId?: string, index?: number) {
    if (!windowId || windowId === targetId) return;
    if (targetId === 'main') {
      this.attachWindow(windowId, targetTabId, index);
      return;
    }
    const src = this.ws.floating.find((w) => w.id === windowId);
    const dst = this.ws.floating.find((w) => w.id === targetId);
    if (!src || !dst) return;

    const ids = W.tabGroupsOf(src.root).flatMap((t) => t.panels);
    let root = dst.root;
    const tabId = (targetTabId && W.tabById(root, targetTabId)) ? targetTabId : W.firstTabGroup(root).id;
    let insertIdx = index;
    for (const id of ids) {
      root = W.insertPanel(root, tabId, id, insertIdx);
      if (insertIdx !== undefined) insertIdx++;
    }

    this.ws = {
      ...this.ws,
      floating: this.ws.floating.map((w) => (w.id === targetId ? { ...w, root } : w)).filter((w) => w.id !== windowId),
    };
    this.cleanup();
    this.save();
  }

  /**
   * 把一个浮窗的面板做成**挂件**（落在某块区域的**正中**）：不算停靠，
   * 是"贴在那块区域上的便签" —— 一个面板一块，浮窗本身随之消失。
   *
   * 便签的 box 是**比例**（rx/ry 是左上角占那块区域的比例，width/height 是它占的比例），
   * 像素换算在渲染层做。这里给的是一块居中偏小的卡片，用户随手一拖就能挪。
   */
  floatWindowInto(
    windowId: string,
    where: { where: 'main' } | { where: 'floating'; windowId: string },
    anchor: string,
  ) {
    const win = this.ws.floating.find((w) => w.id === windowId);
    if (!win) return;
    if (where.where === 'floating' && where.windowId === windowId) return;
    /*
     * 只认**单面板**的浮窗。
     *
     * 多面板的浮窗在这里会被拆成一堆挂件**叠在同一块区域上** —— 那不是"嵌进去"，
     * 是把它打散。想嵌多面板，先在浮窗里把它并成一个标签组再说。
     */
    const moving = W.tabGroupsOf(win.root).flatMap((t) => t.panels);
    if (moving.length !== 1) return;
    const host = where.where === 'main' ? 'main' : where.windowId;
    const hostRoot =
      where.where === 'main' ? this.ws.layout : (this.ws.floating.find((w) => w.id === where.windowId)?.root ?? null);
    // 那块区域得还在：挂件是"依附在某一块区域上"的，没有依附对象就说不清它贴哪儿
    if (!hostRoot || !W.tabById(hostRoot, anchor)) return;

    for (const id of moving) {
      const p = this.ws.panels[id];
      if (!p) continue;
      this.ws = W.removeEverywhere(this.ws, id);
      this.ws.panels[id] = {
        ...p,
        // 不锁：刚嵌进来的挂件是**接着要摆**的东西，锁上等于当场把它钉死，
        // 还得先找锁才能挪。锁是给"摆好了、别误碰"准备的，不是入场状态。
        float: { host, anchor, rx: 0.16, ry: 0.16, width: 420, height: 300, locked: false },
        updatedAt: Date.now(),
      };
    }
    this.ws.layout = W.pruneEmptyTabs(this.ws.layout);
    this.ws.floating = this.ws.floating
      .map((w) => ({ ...w, root: W.pruneEmptyTabs(w.root) }))
      .filter((w) => W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    // 面板都改成了便签，依附的区域可能因为它们的离开而被剪掉 —— 得重新认一次家
    this.rehomeOrphans();
    this.reconcileFloatingPlacements();
    this.save();
  }

  /**
   * 整个浮窗挪到**另一块区域旁边**（落在四边）：那块地方一分为二，浮窗整棵树搬过去。
   * 和 mergeWindowInto 的区别是并成**分栏**而不是并成标签。
   */
  dockWindowBeside(
    windowId: string,
    where: { where: 'main' } | { where: 'floating'; windowId: string },
    anchor: string,
    mode: 'left' | 'right' | 'top' | 'bottom',
  ) {
    this.dockWindowWhole(windowId, where, anchor, mode, false);
  }

  /**
   * 整个浮窗贴到**宿主的最外沿**（窗口边上、或两块面板之间那道缝）：
   * 不看树里已经分了几块，直接在根上均等一分为二 —— 这就是"侧窗"。
   */
  dockWindowAtSide(
    windowId: string,
    where: { where: 'main' } | { where: 'floating'; windowId: string },
    side: 'left' | 'right' | 'top' | 'bottom',
  ) {
    this.dockWindowWhole(windowId, where, '', side, true);
  }

  /**
   * 上面两条共用的搬运：把一整个浮窗的树搬到目标宿主的某处。
   *   root = false → 贴在那块区域旁边（树里已经分了几块就在那块上再切一刀）
   *   root = true  → 贴在整棵树的最外沿（均等分，和窗口里原有的面板平起平坐）
   * 搬完源浮窗就没了（整棵树都走了），所以顺手清一次空窗。
   */
  private dockWindowWhole(
    windowId: string,
    where: { where: 'main' } | { where: 'floating'; windowId: string },
    anchor: string,
    side: 'left' | 'right' | 'top' | 'bottom',
    atRoot: boolean,
  ) {
    const win = this.ws.floating.find((w) => w.id === windowId);
    if (!win) return;
    // 目标是它自己：整块搬到自己的某一边，等于把树搅乱，不做
    if (where.where === 'floating' && where.windowId === windowId) return;
    const hostRoot =
      where.where === 'main' ? this.ws.layout : (this.ws.floating.find((w) => w.id === where.windowId)?.root ?? null);
    if (!hostRoot) return;
    if (!atRoot && !W.tabById(hostRoot, anchor)) return;

    const moving = W.pruneEmptyTabs(win.root);
    if (!W.tabGroupsOf(moving).some((t) => t.panels.length > 0)) {
      this.reapEmptyWindows();
      return;
    }

    const next = atRoot ? W.insertRootBeside(hostRoot, side, moving) : W.insertNodeBeside(hostRoot, anchor, side, moving);
    const rest = this.ws.floating.filter((w) => w.id !== windowId);
    if (where.where === 'main') this.ws = { ...this.ws, layout: next, floating: rest };
    else
      this.ws = {
        ...this.ws,
        floating: rest.map((w) => (w.id === where.windowId ? { ...w, root: next } : w)),
      };

    this.cleanup();
    this.save();
  }

  /**
   * 收掉已经空了的浮窗：面板都被搬走之后，那块窗口不该继续留在屏幕上占地方。
   *
   * 判据只看**树里还有没有面板**，不看窗口对象在不在 —— 真窗口的创建/销毁
   * 由 windows.ts 对着这份状态做增删，这里只管状态别留下空壳。
   */
  reapEmptyWindows(windowId?: string) {
    // 这一拖已经落地了：拖动期间的"先别收"记号到此为止
    if (!windowId || windowId === this.keepEmpty) {
      this.keepEmpty = null;
      if (this.keepTimer) {
        clearTimeout(this.keepTimer);
        this.keepTimer = null;
      }
    }
    const rest = this.ws.floating.filter((w) => (windowId && w.id !== windowId)
      || W.tabGroupsOf(w.root).some((t) => t.panels.length > 0));
    if (rest.length === this.ws.floating.length) return;
    for (const w of this.ws.floating) {
      if (!rest.includes(w)) this.onReap?.(w.id);
    }
    this.ws = { ...this.ws, floating: rest };
    this.reconcileFloatingPlacements();
    this.save();
  }

  /** 收掉了一块空窗口 —— 上层拿它记一行日志（白板窗口就是"卡死盖屏"的真身） */
  onReap: ((windowId: string) => void) | null = null;

  setWindowRect(windowId: string, rect: Rect) {
    this.ws = { ...this.ws, floating: this.ws.floating.map((w) => (w.id === windowId ? { ...w, rect } : w)) };
    this.save();
  }

  save() {
    this.writeToken++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scheduleFlush();
    }, 250);
  }

  /** 退出或重启前立即提交当前快照，正文降级到内联也算提交。 */
  flushNow(): boolean {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.flushAgain = false;
    return this.flushSync();
  }

  onDidPersist(listener: () => void): () => void {
    this.persistListeners.add(listener);
    return () => { this.persistListeners.delete(listener); };
  }

  /** 按已提交的快照核对消息，拆分时只读取这个面板的正文。 */
  hasPersistedMessage(panelId: string, turnId: string): boolean {
    const snapshot = this.persistedPanels[panelId];
    if (!snapshot || snapshot.privacy || this.panelPrivacy(panelId)) return false;
    const chat = Array.isArray(snapshot.chat) ? snapshot.chat : this.loadBody(panelId)?.chat;
    return chat?.some((message) => message?.id === turnId) ?? false;
  }

  private loadBody(id: string): Panel | null {
    try {
      if (!fs.existsSync(bodyFile(id))) return null;
      return completePanel(JSON.parse(readTextFile(bodyFile(id))) as Panel);
    } catch (error) {
      console.error('[面板] 正文读取失败，先用骨架里那份：', id, error);
      return null;
    }
  }

  private rememberPersistedPanels(panels: Record<string, Partial<Panel>>): void {
    this.persistedPanels = panels;
    const hashes = new Map<string, string>();
    for (const [id, panel] of Object.entries(panels)) {
      // 旧档的 chat 数组可能与活动面板共享引用，在它被追加之前记录提交摘要。
      if (Array.isArray(panel?.chat)) hashes.set(id, createHash('sha256').update(JSON.stringify(panel)).digest('hex'));
    }
    this.persistedInlineHashes = hashes;
  }

  private archiveMetadata(id: string): Pick<StoredPanelArchive, 'replacedInlineHash'> {
    const hash = this.persistedInlineHashes.get(id);
    return hash ? { replacedInlineHash: hash } : {};
  }

  private wasArchived(id: string, skeleton: Panel): boolean {
    const inlineHash = this.persistedInlineHashes.get(id);
    const samePanel = (record: StoredPanelArchive | null) => record?.id === id && !record.privacy
      && Number.isFinite(skeleton.createdAt) && record.createdAt === skeleton.createdAt
      && (!inlineHash || record.replacedInlineHash === inlineHash);
    try {
      if (fs.lstatSync(bodyFile(id), { throwIfNoEntry: false })) return false;
      if (samePanel(this.closedArchive.read(id))) return true;
      const stowed = readStowedPanel(id);
      return !!stowed && samePanel(stowed) && isComponentPanel(stowed);
    } catch {
      return false;
    }
  }

  private retireArchivedBody(id: string): void {
    try {
      fs.unlinkSync(bodyFile(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.bodyCache.delete(id);
  }

  private removeBody(id: string): void {
    this.bodyCache.delete(id);
    try { fs.unlinkSync(bodyFile(id)); } catch { /* 正文可能已不存在 */ }
  }

  private unchangedBody(id: string, text: string): boolean {
    return this.bodyCache.get(id) === text && fs.existsSync(bodyFile(id));
  }

  private finishFlush(panels: Record<string, Partial<Panel>>): void {
    this.recoveredWorkspace = false;
    this.rememberPersistedPanels(panels);
    for (const id of this.bodyCache.keys()) {
      if (!panels[id]) this.removeBody(id);
    }
    this.syncCrafts();
    for (const listener of this.persistListeners) {
      try { listener(); } catch (error) { console.error('[工作区] 保存通知失败：', error); }
    }
  }

  private flushing = false;
  private flushAgain = false;

  /** 同时只跑一趟异步保存，变更积到下一趟。 */
  private scheduleFlush(): void {
    if (this.flushing) {
      this.flushAgain = true;
      return;
    }
    this.flushing = true;
    void this.flushAsync().finally(() => {
      this.flushing = false;
      if (!this.flushAgain) return;
      this.flushAgain = false;
      this.scheduleFlush();
    });
  }

  private async flushAsync(): Promise<void> {
    const token = ++this.writeToken;
    const canCommit = () => token === this.writeToken;
    const panels: Record<string, Partial<Panel>> = {};
    try {
      for (const [id, panel] of Object.entries(this.ws.panels)) {
        if (!canCommit()) return;
        if (panel.privacy) {
          this.removeBody(id);
          panels[id] = privatePanelRecord(id);
          continue;
        }
        panels[id] = toSkeleton(panel);
        const text = JSON.stringify(panel, null, 2);
        // 每块序列化之间让出事件循环，文件内容也在后台写进临时文件。
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (!canCommit()) return;
        if (this.unchangedBody(id, text)) continue;
        try {
          const saved = await writeFileAtomic(bodyFile(id), text, { canCommit });
          if (!saved || !canCommit()) return;
          this.bodyCache.set(id, text);
        } catch (error) {
          if (!canCommit()) return;
          console.error('[面板] 正文写入失败，本次内联保存：', id, error);
          panels[id] = JSON.parse(text) as Panel;
        }
      }

      if (!canCommit()) return;
      const saved = await writeFileAtomic(workspaceFile(), JSON.stringify({ ...this.ws, panels }, null, 2), {
        backup: this.recoveredWorkspace ? undefined : workspaceBackupFile(),
        canCommit,
      });
      if (saved && canCommit()) this.finishFlush(panels);
    } catch (error) {
      console.error('[工作区] 保存失败：', error);
    }
  }

  private flushSync(): boolean {
    this.writeToken++;
    const panels: Record<string, Partial<Panel>> = {};
    try {
      for (const [id, panel] of Object.entries(this.ws.panels)) {
        if (panel.privacy) {
          this.removeBody(id);
          panels[id] = privatePanelRecord(id);
          continue;
        }
        panels[id] = toSkeleton(panel);
        const text = JSON.stringify(panel, null, 2);
        if (this.unchangedBody(id, text)) continue;
        try {
          writeFileAtomicSync(bodyFile(id), text);
          this.bodyCache.set(id, text);
        } catch (error) {
          console.error('[面板] 正文写入失败，本次内联保存：', id, error);
          panels[id] = JSON.parse(text) as Panel;
        }
      }

      writeFileAtomicSync(workspaceFile(), JSON.stringify({ ...this.ws, panels }, null, 2), {
        backup: this.recoveredWorkspace ? undefined : workspaceBackupFile(),
        flush: true,
      });
    } catch (error) {
      console.error('[工作区] 保存失败：', error);
      return false;
    }
    this.finishFlush(panels);
    return true;
  }
}

export const store = new Store();
