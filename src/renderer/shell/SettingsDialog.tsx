import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type CatalogProvider, type CatalogModel, type ClosedRef, type ComponentRef, type ExtSnapshot, type ModelPick, type Panel, type ProviderDraft } from '../core/api';
import { IconClose, IconFolderOpen } from '../ui/icons';
import { panelType } from '../panel/registry';
import { useGlobalZoom } from '../ui/ZoomOverlay';
import { THEME_COLORS, FONTS_UI, FONTS_CODE, ZOOM_STEPS, getThemeMode, getThemeColor, setTheme, setThemeColor, getFontUi, setFontUi, getFontCode, setFontCode, getMotion, setMotion, getGlass, setGlass, getToolStepMode, setToolStepMode, getCodeWorkView, setCodeWorkView, onAppearance, type FxMode, type ToolStepMode } from '../ui/theme';
import { getSurfaceOpacity, setSurfaceOpacity } from '../ui/theme';
import type { PluginSettingsRef, PluginSettingsView } from '../../shared/types';
import { t, localeTag, LANGS, getLang, setLang, onLang } from '../core/i18n';
import { placeSettingsSections } from '../../shared/settings-navigation';
import { PluginRow, SkillRow } from './SettingsExtensionRows';
import { useOpenKeys } from './useOpenKeys';
import { ShortcutReference } from './ShortcutReference';

/*
 * 弹层栈 —— 只让「最上面那一层」响应 Escape 和 Tab。
 *
 * 从前是各自往 window 上挂一个 keydown、谁挂得早谁先响：设置里再开一层
 * （比如模型选单）的时候，一按 Esc 两层一起关。这里改成挂载时 push、卸载时 pop，
 * 按键那一下先比对自己是不是栈顶 —— 是才处理，不是就不吭声。
 */
const LAYERS: string[] = [];
let layerSeq = 0;
function pushLayer(): string {
  const id = `dlg-${++layerSeq}`;
  LAYERS.push(id);
  return id;
}
function dropLayer(id: string): void {
  const i = LAYERS.indexOf(id);
  if (i >= 0) LAYERS.splice(i, 1);
}
/** 这一层现在是不是栈顶（不是的话，按键不归它管） */
function isTopLayer(id: string): boolean {
  return LAYERS[LAYERS.length - 1] === id;
}

const TITLE_ID = 'settings-dialog-title';
const PANE_ID = 'settings-dialog-pane';
const COMPACT_VIEW = '(max-width: 700px), (max-height: 460px)';
const tabId = (page: string) => `settings-tab-${page}`;

/**
 * 「Tab 走得动」的那几样。口径照浏览器自己的 tab 序来：
 * 禁用的、`tabindex="-1"` 的、隐藏的都不算，所以首尾循环不会停在一个按不到的东西上。
 */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]',
].join(',');

/** 现在看得见、按得到的元素（`offsetParent === null` 的是 display:none 那一类） */
function focusablesIn(box: HTMLElement): HTMLElement[] {
  return Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.offsetParent !== null,
  );
}





/**
 * 设置：点齿轮弹出来的卡片。
 *
 * 模型这块照着 harness 那套来：**提供方列表 → 编辑（密钥 / 地址 / 模型目录）**，
 * 加上"添加提供方 / 添加自定义提供方"。配置存在自己的 providers.json 里（JSON，不是 yaml）。
 * 密钥只会往主进程里进，界面上永远显示"已配置"，读不回来。
 */
/**
 * 设置分页。项目一多，一长条滚到底是没法用的 —— 每类各占一页，左边是导航。
 *
 * 工作区和权限都不在这里：它们贴在别处更顺手 ——
 * 工作区在左上角选（它是"当前在哪个项目"，长期概念），
 * 权限在输入框那一排（它是"这一句发出去能碰什么"，发之前就该看见）。
 * 收纳区和历史放这儿：它们是回头翻的东西，不是每时每刻要盯的。
 */
/**
 * 内置那几页，**顺序就是导航上的顺序**。
 *
 * 「通用设置」（原「外观」）摆在最前面：主题、字号这些是进来第一眼就要调的东西。
 * 「插件」紧挨着「模型」—— 都是“给助手加能力”，一个加模型、一个加手脚；
 * 插件开的那些分区不在这张表里：它们统一排在最后、由一条分割线隔开（见 nav）。
 */
const PAGES = [
  { id: 'look', label: '通用设置', desc: '主题、配色、字体、尺寸与效果' },
  { id: 'model', label: '模型', desc: '各路提供方，以及它们的密钥与模型目录' },
  { id: 'plugins', label: '插件', desc: '给助手加工具，参数就地改' },
  { id: 'components', label: '组件', desc: '被声明过的面板都在这儿，关不关都在' },
  { id: 'closed', label: '历史会话', desc: '没被声明成组件的会话，关掉后落在这儿' },
  { id: 'skills', label: '技能', desc: '按需取用的说明，只带名字进提示' },
] as const;

type PageId = (typeof PAGES)[number]['id'];

/** 设置导航同时收录内置页和插件声明的分区。 */
type NavPage = {
  id: string;
  label: string;
  desc: string;
  plugin?: { plugin: string; section: string };
  /** 插件分区声明的锚点：想排在哪一页正下方（见 PluginSettingsRef.after） */
  after?: string;
};

const pluginPageId = (plugin: string, section: string) => `plugin:${plugin}:${section}`;

interface SettingsDialogProps {
  onClose(): void;
  /** 打开它的那颗按钮 —— 关掉之后焦点还给它（元素已经没了就静默作罢） */
  returnFocusTo?: React.RefObject<HTMLElement | null>;
}

export function SettingsDialog({ workspace, initialPage = 'look', ...dialog }: SettingsDialogProps & { workspace: string; initialPage?: PageId }) {
  const [builtinPage, setBuiltinPage] = useState<PageId>(initialPage);
  // 工作区改变就重新读取所有来源，旧区的快照和迟到回执都留在原实例。
  return <WorkspaceSettings
    key={workspace}
    {...dialog}
    initialPage={builtinPage}
    onPageChange={(id) => setBuiltinPage(PAGES.find((page) => page.id === id)?.id ?? 'look')}
  />;
}

function WorkspaceSettings({
  onClose,
  returnFocusTo,
  initialPage,
  onPageChange,
}: SettingsDialogProps & { initialPage: PageId; onPageChange(id: string): void }) {
  /** 弹层本体（焦点锁和「第一个可聚焦元素」都从这儿找） */
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<string>(initialPage);
  const visit = useRef(0);
  const [compact, setCompact] = useState(() => matchMedia(COMPACT_VIEW).matches);
  useEffect(() => {
    const media = matchMedia(COMPACT_VIEW);
    const syncLayout = () => setCompact(media.matches);
    media.addEventListener('change', syncLayout);
    syncLayout();
    return () => media.removeEventListener('change', syncLayout);
  }, []);
  // 界面缩放：改一下就地落盘、所有窗口一起跟上（真值由主进程钳过再回来）
  const zoom = useGlobalZoom();
  /** 外观一改（本窗口、别的窗口、系统）就重渲染一次 —— 下面几样都从真源现读 */
  const [, bumpLook] = useState(0);
  useEffect(() => onAppearance(() => bumpLook((n) => n + 1)), []);
  const themeMode = getThemeMode();
  const themeColor = getThemeColor();
  const surfaceOpacity = getSurfaceOpacity();
  const fontUi = getFontUi();
  const fontCode = getFontCode();
  const motion = getMotion();
  const glass = getGlass();
  const toolStepMode = getToolStepMode();
  const codeWorkView = getCodeWorkView();
  const [info, setInfo] = useState<{
    workspace: string;
    configPath: string;
    model: ModelPick;
    providers: CatalogProvider[];
    /** 新会话的默认权限（设置 → 通用设置 → 默认权限） */
    defaultFullAccess?: boolean;
  } | null>(null);
  /** 展开着的提供方表单：点谁就落在谁自己那一行下面，想同时编辑几个都行 */
  const [editing, setEditing] = useState<ProviderDraft[]>([]);
  const removeProviderRequest = useRef(false);
  const [providerRemoval, setProviderRemoval] = useState<{ key: string; error: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [presets, setPresets] = useState<ProviderDraft[]>([]);
  const [ext, setExt] = useState<ExtSnapshot | null>(null);
  /** 技能页里展开着的那几条 —— 详情（说明全文 + 正文）就地落在各自下面，开几条显示几条 */
  const openSkill = useOpenKeys();
  const [cmps, setCmps] = useState<ComponentRef[]>([]);
  const [closed, setClosed] = useState<ClosedRef[]>([]);
  const [panels, setPanels] = useState<Panel[]>([]);
  const [saveFrom, setSaveFrom] = useState('');
  const [saveName, setSaveName] = useState('');
  /** 导出 / 导入那两下刚才的结果（成功、失败、取消），就地显示在组件页顶上 */
  const [packMsg, setPackMsg] = useState('');

  /** 正在改名的那一条（点名字进去，回车/失焦落定，Esc 撤） */
  const [renaming, setRenaming] = useState('');
  const [renameText, setRenameText] = useState('');
  /** Esc 那一刻置上：让紧跟着的 blur 别把它当成「改完了」提交 */
  const cancelRename = useRef(false);
  /**
   * 组件页的两处来源：本机面板本体目录、工作区做法目录，各几条。
   *
   * 这一页空着的时候必须能回答"**为什么空**" —— 是这台机器上本来就没有那些本体
   * （换台机器刚 clone 下来就是这样），还是工作区里那几份做法也没读到（多半工作区指错了）。
   * 把路径和条数摊在界面上，就不用谁去猜。
   */
  const [cmpWhere, setCmpWhere] = useState<{
    bodyDir: string;
    bodyCount: number;
    craftDir: string;
    craftCount: number;
  } | null>(null);
  /**
   * 「这份软件自己住在哪个目录」+ 现在的工作区是哪条。
   *
   * 工作区存在 userData 里、在仓库外面 —— 重建软件不会动它，于是"新建一份仓库、
   * 整个重来一遍"起来的还是原来那条路。两个路径一对不上，组件页空着就说得通了，
   * 也就地点一下换过来，不用谁去翻文件。
   */
  const [selfWs, setSelfWs] = useState<{ dir: string; workspace: string } | null>(null);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [workspaceSwitchError, setWorkspaceSwitchError] = useState('');


  /** 插件页里展开着的插件 —— 参数一摆开挺长，但开几个显示几个，互不顶掉 */
  const openPlugin = useOpenKeys();
  /** 插件在设置里开的那些分区（导航用）：插件刚装上/刚改完都要能看见，所以进这张卡时拉一次 */
  const [sections, setSections] = useState<PluginSettingsRef[]>([]);
  /** 当前这个插件分区的内容 + 上一次点按钮的回执（切页时清掉回执，别让它赖在别的页上） */
  const [sectionView, setSectionView] = useState<PluginSettingsView | null>(null);
  const [sectionBusy, setSectionBusy] = useState('');
  /**
   * 行内文本框里**用户正打着**的字，按行 id 存。
   *
   * 为什么非得存一份（踩过）：输入框以前是 defaultValue（不受控），值只在 DOM 里；
   * 而那一行的「安装」按钮走的是另一条路（只递动作 id，拿不到 DOM 里的字）——
   * 于是**点按钮完全没反应**，只有回车能装。存成受控的，两边才拿得到同一个值。
   */
  const [inlineText, setInlineText] = useState<Record<string, string>>({});
  const [sectionError, setSectionError] = useState('');
  /** 进这张卡要的那批数据拉齐了没有（齐了才显示完整导航） */
  const [booted, setBooted] = useState(false);
  const [unread, setUnread] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const loadRevision = useRef(0);
  const [packLoading, setPackLoading] = useState(false);
  const [packFeedback, setPackFeedback] = useState('');
  const packInput = useRef<HTMLInputElement>(null);

  const sectionPages = [...sections]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((section) => ({
      id: pluginPageId(section.plugin, section.id),
      label: section.label,
      desc: section.hint || '',
      plugin: { plugin: section.plugin, section: section.id },
      after: section.after,
    }));
  const nav = placeSettingsSections<NavPage>(PAGES, sectionPages);
  const here = nav.find((p) => p.id === page) ?? nav[0];
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [here.id]);
  useLayoutEffect(() => {
    navRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [here.id, compact, booted]);
  const pageCounts: Record<string, number | undefined> = {
    components: cmps.length, closed: closed.length, skills: ext?.skills.length, plugins: ext?.plugins.length,
  };
  /**
   * 插件分两拨摆：**声明了参数的一拨、没声明的另一拨**。
   *
   * 为什么分：一屏四十来个插件平铺，"哪些是能调的"全靠一个个点开看。
   * 分完在最上面就一眼看得见 —— 有参数的那组才是要进来动手的地方，
   * 其余的是纯后台插件，装在那儿不用管。
   */
  const allPlugins = ext?.plugins ?? [];
  const tunable = allPlugins.filter((p) => p.params.length > 0);
  const fixed = allPlugins.filter((p) => p.params.length === 0);
  const [packScope, setPackScope] = useState<import('../../shared/storage').ExtensionInstallScope>('user');

  /** 当前这一页的开头那两行：分区名 + 一句话说明 */
  const pageHead = (
    <header className="set-head">
      <h2 className="set-head-title">{t(here.label)}</h2>
      {here.desc && <div className="set-head-desc">{t(here.desc)}</div>}
    </header>
  );

  /**
   * 装一个 .ensoulpack 扩展包。
   *
   * **解析、校验、落盘全在主进程**：渲染层没有 require / zlib（窗口是 sandbox +
   * contextIsolation，而 vite 只处理 import、把 require 原样搬进产物）——
   * 从前这里 await import 一份共享 CJS，一点就 "require is not defined"，
   * 导出的包装不回来。这里只剩三件事：选文件、把字节递上去、把回执念出来。
   *
   * 两趟 IPC：inspect 先算清单给用户过目（规范 §6：先弹清单再落盘），install 才写。
   * 同一份字节走同一个计划函数，看到的和写下去的必然是同一批文件。
   */
  const handleInstallEnsoulPack = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // 同一个文件连选两次也得能再触发一次
    if (!file) return;
    const scope = packScope;
    try {
      setPackLoading(true);
      setPackFeedback(t("正在解析扩展包..."));
      const bytes = await file.arrayBuffer();
      const look = await api.ext.inspectPack(bytes, scope);
      if (!look.ok) {
        setPackFeedback(t("安装失败：") + (look.error || ""));
        return;
      }
      const files = (look.files || []).map((f) => "  • " + f).join("\n");
      const yes = window.confirm(
        t("安装插件「{name}」({id} v{ver})\n\n即将写入文件：\n{files}\n\n安装位置：{dir}\n\n是否确认安装？", {
          name: String(look.name || look.id || ''),
          id: String(look.id || ''),
          ver: look.version || "1.0.0",
          files,
          dir: look.dir || '',
        }),
      );
      if (!yes) {
        setPackFeedback(t("已取消安装"));
        return;
      }
      const r = await api.ext.installPack(bytes, scope);
      if (!r.ok) {
        setPackFeedback(t("安装失败：") + (r.error || ""));
        return;
      }
      await load();
      setPackFeedback(t("插件「{name}」安装成功！", { name: r.name || r.id || "" }));
    } catch (err: any) {
      setPackFeedback(t("读取包失败：") + (err?.message || err));
    } finally {
      setPackLoading(false);
    }
  };
  // 各来源并发读取。同一工作区重读时保留成功的结果，只接收最近一次读取。
  const load = async () => {
    const revision = ++loadRevision.current;
    setReading(true);
    const read = async <T,>(label: string, get: () => Promise<T>, apply: (value: T) => void) => {
      try {
        const value = await get();
        if (revision === loadRevision.current) apply(value);
        return '';
      } catch {
        return label;
      }
    };
    const failures = await Promise.all([
      read(t('设置'), () => api.settings.get(), setInfo),
      read(t('插件和技能'), () => api.ext.list(), setExt),
      read(t('组件库'), () => api.components.list(), setCmps),
      read(t('组件目录'), () => api.components.where(), setCmpWhere),
      read(t('工作区'), () => api.workspace.self(), setSelfWs),
      read(t('历史会话'), () => api.closed.list(), setClosed),
      read(t('面板'), () => api.workspace.get(), ws => setPanels(Object.values(ws.panels))),
      read(t('插件设置'), () => api.ext.sections(), setSections),
    ]);
    if (revision !== loadRevision.current) return;
    setUnread(failures.filter(Boolean));
    setReading(false);
    setBooted(true);
  };

  const gotoPage = async (id: string) => {
    if (id === here.id) return;
    const currentVisit = ++visit.current;
    setPage(id);
    onPageChange(id);
    setSectionView(null);
    setSectionBusy('');
    setInlineText({});
    setSectionError('');
    const plugin = nav.find((p) => p.id === id)?.plugin;
    if (!plugin) return;
    try {
      const view = await api.ext.section(plugin.plugin, plugin.section);
      if (currentVisit === visit.current) setSectionView(view);
    } catch (error) {
      if (currentVisit === visit.current) setSectionError(error instanceof Error ? error.message : String(error));
    }
  };

  function moveTabFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLButtonElement) || event.target.getAttribute('role') !== 'tab') return;
    if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const destination = event.shiftKey ? boxRef.current?.querySelector<HTMLButtonElement>('.modal-x') : bodyRef.current;
      if (destination) {
        event.preventDefault();
        event.stopPropagation();
        destination.focus();
      }
      return;
    }
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = tabs.indexOf(event.target);
    const forward = compact ? 'ArrowRight' : 'ArrowDown';
    const backward = compact ? 'ArrowLeft' : 'ArrowUp';
    let next: HTMLButtonElement | undefined;
    if (event.key === 'Home') next = tabs[0];
    if (event.key === 'End') next = tabs[tabs.length - 1];
    if (event.key === forward) next = tabs[(index + 1) % tabs.length];
    if (event.key === backward) next = tabs[(index - 1 + tabs.length) % tabs.length];
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  /** 导航上那个数字：分区有多少条（插件在 ext:sections 里顺手算好的） */
  const sectionCount = (plugin: string, section: string) =>
    sections.find((s) => s.plugin === plugin && s.id === section)?.count ?? 0;

  /**
   * 行内“挑模型”那个下拉的可选项 —— 真源是软件里配好的模型清单。
   *
   * 界面自己算一遍、不向插件要：插件交上来的只是“这个人此刻用的是哪个”，
   * “有哪些可挑”是软件级的事实，两边各管一半，谁也不必去读对方的账。
   */
  const modelChoices = (info?.providers ?? []).flatMap((p) =>
    (p.models ?? []).map((m) => ({ value: `${p.key}::${m.id}`, label: `${p.label} / ${m.name}` })),
  );

  const runSectionAction = async (actionId: string, rowId: string) => {
    if (!here.plugin) return;
    const currentVisit = visit.current;
    setSectionError('');
    setSectionBusy(`${actionId}:${rowId}`);
    try {
      const r = await api.ext.sectionAction(here.plugin.plugin, here.plugin.section, actionId, rowId);
      if (currentVisit === visit.current) {
        if (r.view) setSectionView(r.view);
        if (!r.ok) { setSectionError(r.error || r.reply || t('操作未完成。')); return; }
        if (here.plugin.plugin === 'dispatch' && here.plugin.section === 'employees' &&
            ['newEmployee', 'inspect'].includes(actionId)) {
          onClose();
          return;
        }
        setInlineText(current => { const next = { ...current }; delete next[rowId]; return next; });
      }
      if (!r.ok) return;
    } catch (error) {
      if (currentVisit === visit.current) setSectionError(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      if (currentVisit === visit.current) setSectionBusy('');
    }
    // 这些动作多半动了面板（叫到岗、摆到布局）—— 顺手把下面几个下拉要的清单刷一遍
    setPanels(Object.values((await api.workspace.get()).panels));
    setCmps(await api.components.list());
  };

  /**
   * 把行内那一格里的字交出去 —— **回车和「安装」按钮共用这一条路**。
   *
   * 以前只有回车通得了：按钮只递一个光秃秃的动作 id，插件那边只认 `动作:值`，
   * 于是点「安装」什么都不发生（既不报错、也不装）。用户看见的就是一个死按钮。
   */
  const submitInlineText = (row: PluginSettingsView['rows'][number]) => {
    const raw = String(inlineText[row.id] ?? row.value ?? '').trim();
    const a = (row.actions ?? [])[0];
    if (!a) return;
    void runSectionAction(`${a.id}:${raw}`, row.id);
  };

  const libraryAction = async (action: (current: () => boolean) => Promise<string | void>) => {
    const currentVisit = visit.current;
    const revision = loadRevision.current;
    const current = () => currentVisit === visit.current && revision === loadRevision.current;
    setSectionError('');
    try {
      const message = await action(current);
      if (current() && message) setSectionError(message);
      return current() && !message;
    } catch (error) {
      if (current()) setSectionError(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const componentAction = (change: () => Promise<unknown>, failure: string) => libraryAction(async (current) => {
    const result = await change();
    if (!result) return failure;
    if (!current()) return;
    const workspace = await api.workspace.get();
    const list = workspace.componentRefs ?? (Array.isArray(result) ? result : await api.components.list());
    if (current()) {
      setCmps(list);
      setPanels(Object.values(workspace.panels));
    }
  });

  const reopen = (id: string) => libraryAction(async (current) => {
    const restored = await api.panel.reopen(id);
    const [list, workspace] = await Promise.all([api.closed.list(), api.workspace.get()]);
    if (!current()) return;
    setClosed(list);
    setPanels(Object.values(workspace.panels));
    if (!restored && !workspace.panels[id]) return t('未能恢复这份会话。请刷新历史列表后重试。');
  });

  /**
   * 彻底删除：归档 + 它散在外面的全部配套数据（历史抽屉 / 便签 / 插件分槽）。
   *
   * 干完之后把清单报出来 —— 用户点一下只看到“已删除”是没法验收的，
   * 到底清了几份、有没有没清掉的，得摆在眼前。
   */
  const forget = async (id: string) => {
    const c = closed.find((x) => x.id === id);
    const name = c?.title || id;
    if (!window.confirm(`彻底删除「${name}」？\n\n会一并清掉：\n· 归档本体（closed/${id}.json）\n· 左侧历史抽屉里的会话\n· 它的便签、白板\n· 各插件为它存的分槽状态\n· 它自己跑出来的临时产物\n\n**不会**碰 ComfyUI 出的图、截图这些资产（它们在工作区里，不归面板管）。\n\n删了就找不回来。`)) return;
    await libraryAction(async (current) => {
      const { list, report } = await api.panel.forget(id);
      if (!current()) return;
      setClosed(list);
      if (report.failed.length) {
        return t('已清掉 {removed} 份，仍有 {failed} 份未能删除。解除占用或检查权限后可重试。', {
          removed: report.removed.length, failed: report.failed.length,
        });
      }
    });
  };

  const saveCmp = async () => {
    if (!saveFrom) return;
    if (await componentAction(() => api.components.declare(saveFrom, saveName), t('未能保存组件。'))) {
      setSaveName('');
      setSaveFrom('');
    }
  };

  const newFromCmp = (id: string) => componentAction(() => api.components.create(id), t('未能打开组件。'));

  /** 唯一的删除入口：真删（连对话记录一起），必须用户在这一页点头 */
  const delCmp = async (id: string) => {
    const c = cmps.find((x) => x.id === id);
    if (!window.confirm(`彻底删除组件「${c?.component || c?.name || id}」？\n这是真删 —— 它那份对话记录一起没了，放不回来。\n（只想让它从顶上那条收纳区撤下来、内容留着，用「从顶栏释放」；\n克隆出来的别的实例各是各的，不受影响。）`)) return;
    await componentAction(() => api.components.remove(id), t('未能删除组件。'));
  };

  /** 点名字进改名 */
  const startRename = (c: ComponentRef) => {
    setRenaming(c.id);
    setRenameText(c.component || c.name);
    cancelRename.current = false;
  };

  /** 改名：声明名和面板标题一起改（做法文件跟着走），空名或没变就当没发生 */
  const commitRename = async (id: string) => {
    const c = cmps.find((x) => x.id === id);
    const next = renameText.trim();
    setRenaming('');
    if (!c || !next || next === (c.component || c.name)) return;
    await componentAction(() => api.components.rename(id, next), t('未能保存新名称。'));
  };

  const pinCmp = (id: string) => componentAction(() => api.components.pin(id), t('未能将组件加进收纳区。'));
  const unpinCmp = (id: string) => componentAction(() => api.components.unpin(id), t('未能从收纳区释放组件。'));
  const cloneCmp = (id: string) => componentAction(() => api.components.clone(id), t('未能克隆组件。'));

  /**
   * 把这一条**导出一个文件** —— 导的是做法，**对话不带**（那是这台机器上的工作记录）。
   * 文件选择器由主进程弹（渲染进程碰不到系统对话框），所以这一步只是等一个结果。
   */
  const exportCmp = async (id: string) => {
    const r = await api.components.exportPack(id);
    if (r.canceled) return;
    if (!r.ok) {
      setPackMsg(`导出失败：${r.error || '不知道什么原因'}`);
      return;
    }
    setPackMsg(`已导出到 ${r.path}（${Math.max(1, Math.round((r.bytes ?? 0) / 1024))} KB）—— 只有做法、不带对话；换台机器在「设置 → 组件」里点「导入组件」就能用它。`);
  };

  /** 导入一个组件文件 —— 变成这一页里的新一条（新面板 id，跟原件各是各的） */
  const importCmp = async () => {
    const r = await api.components.importPack();
    if (r.canceled) return;
    if (!r.ok) {
      setPackMsg(`导入失败：${r.error || '不知道什么原因'}`);
      return;
    }
    setPackMsg(`已导入组件「${r.name}」—— 就在下面这份清单里。`);
    setCmps(await api.components.list());
    setPanels(Object.values((await api.workspace.get()).panels));
  };

  /** 工作区指的不是这份代码所在的目录：一把换过来（换完做法、插件、技能都跟着这个根走） */
  const useSelfWs = async () => {
    const d = selfWs?.dir;
    if (!d || switchingWorkspace) return;
    setSwitchingWorkspace(true);
    setWorkspaceSwitchError('');
    try {
      await api.workspace.open(d);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWorkspaceSwitchError(message.replace(/^Error invoking remote method 'ws:open': (?:Error: )?/, ''));
    } finally {
      setSwitchingWorkspace(false);
    }
  };





  /**
   * 改一个插件参数。改完不用重启：下一次 loadPlugins 会让那个插件重新 setup 读到新值，
   * 所以这儿只把新清单收下来 —— 界面立刻显示新值，也顺便看得见有没有插件因此报错。
   * 值和"用户点着改"走的是同一份校验（见主进程 setPluginParam）。
   */
  const saveParam = async (plugin: string, key: string, value: string | number | boolean | null) => {
    const r = await api.ext.setParam(plugin, key, value);
    setExt((v) => (v ? { ...v, plugins: r.plugins } : v));
    if (r.error) window.alert(r.error);
  };

  const toggleExt = async (kind: 'skill' | 'plugin', name: string, on: boolean) => {
    const next = await api.ext.toggle(kind, name, on);
    setExt((v) => (v ? { ...v, ...next } : v));
  };

  useEffect(() => {
    void load();
    return () => { loadRevision.current++; };
  }, []);

  /*
   * 这一层的身份、按键归属与焦点：
   *
   * - 挂载时进弹层栈、卸载时出栈 —— Escape 那一下先比对自己是不是栈顶，不是就不吭声，
   *   所以设置里再开一层（模型选单那类）时，Esc 只关最上面那一层。
   * - Tab / Shift+Tab 在弹层里首尾循环：走到第一格的上一格 = 最后一格，反之亦然，
   *   焦点永远出不去（不靠 `role="dialog"` 这种"说了算"的语义，浏览器不会替你圈）。
   * - 卸载时把焦点还给打开它的那颗按钮；那颗按钮已经不在了（比如窗口刚被切走）就静默作罢。
   *
   * 监听挂在 **window 的冒泡段**（不是捕获段）：这样里面更内层的东西（改名输入框、
   * 模型选单）先处理自己的 Esc，处理过就 `preventDefault()`，这里看见 `defaultPrevented`
   * 便不再当成"关设置"。剩下真正没人管的 Esc 才落到这一层，并且仍按栈判断该不该关。
   */
  useEffect(() => {
    const id = pushLayer();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 内层（改名输入框这类）已经处理过这一下 —— 别当成"关设置"
        if (e.defaultPrevented) return;
        if (!isTopLayer(id)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      /*
       * Tab 这一支**不看栈**：只要设置弹层开着，焦点就得留在里面 ——
       * 甚至内层（模型选单）开着的时候也一样，因为那层本来就在这个弹层里。
       * 栈只管 Escape（"关谁"），不管焦点能去哪。
       */
      const box = boxRef.current;
      if (!box) return;
      const items = focusablesIn(box);
      if (items.length === 0) {
        // 壳里还没有能聚焦的东西（慢加载那一壳）：焦点留在弹层上，别掉到下面去
        e.preventDefault();
        box.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const cur = document.activeElement as HTMLElement | null;
      if (!cur || !box.contains(cur)) {
        // 焦点在弹层外（刚打开、或点过遮罩）：先把它抓回来，再照 shift 的方向挑一头
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && (cur === first || cur === box)) {
        e.preventDefault();
        last.focus();
        return;
      }
      if (!e.shiftKey && cur === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      dropLayer(id);
      // 出栈之后再还焦点：这一层已经不在栈上了，还回去的那颗按钮才是"当前"的落点
      const back = returnFocusTo?.current;
      if (back && back.isConnected) back.focus();
    };
  }, []);

  /*
   * 打开就把焦点搬进弹层，落在**弹层本身**（`tabIndex={-1}` 那一格）。
   *
   * 为什么不落到"第一个可聚焦元素"：这一层里按文档序第一个可聚焦的是右上角那颗关闭按钮
   * （`modal-head` 在导航之前），落到它身上读屏器念的是「关闭，按钮」；
   * 落在 `role="dialog"` 上念的才是「设置，对话框」—— 验收要的就是这一句。
   * 焦点已经在里面，Tab 从这里走出去就是关闭按钮 → 导航第一项，顺序照旧。
   *
   * `booted` 一变（壳换成正文）再补一次：慢加载那一壳里没有正文可聚焦，
   * 焦点别留在地上那层工作区。
   */
  useEffect(() => {
    boxRef.current?.focus();
  }, [booted]);

  /*
   * 语言一变就把清单重新拉一遍。
   *
   * 插件名、面板类型名、参数说明都是主进程按当时的语言算好送过来的 —— 主进程那边
   * 重挂完插件，这边不重拉就还是旧语言那批字（页面上看着像「切了没生效」）。
   */
  useEffect(() => onLang(() => void load()), []);

  const startAdd = async () => {
    setPresets(await api.providers.presets());
    setAdding(true);
  };

  const startCustom = () => {
    setEditing((es) => [
      ...es,
      {
        key: `p-${Date.now().toString(36)}`,
        label: '自定义',
        api: 'openai-completions',
        baseUrl: '',
        models: [],
      },
    ]);
    setAdding(false);
  };

  /** 列表里那一行 → 一份可编辑的草稿（点它才展开，收起时草稿一并丢掉） */
  const draftFor = (p: CatalogProvider): ProviderDraft => ({
    key: p.key,
    label: p.label,
    api: p.api,
    baseUrl: p.baseUrl,
    models: p.models,
  });

  const toggleEdit = (d: ProviderDraft) =>
    setEditing((es) => (es.some((e) => e.key === d.key) ? es.filter((e) => e.key !== d.key) : [...es, d]));

  const closeEdit = (key: string) => setEditing((es) => es.filter((e) => e.key !== key));

  const removeProvider = async (key: string) => {
    if (removeProviderRequest.current) return;
    removeProviderRequest.current = true;
    setProviderRemoval({ key, error: '' });
    try {
      const list = await api.providers.remove(key);
      if (!Array.isArray(list) || list.some(provider => !provider || typeof provider.key !== 'string' || provider.key === key)) {
        throw new Error(t('未收到有效的提供方删除回执。'));
      }
      setInfo((v) => (v ? { ...v, providers: list } : v));
      closeEdit(key);
      setProviderRemoval(null);
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      setProviderRemoval({ key, error: detail ? `${t('删除失败')} · ${detail}` : t('删除失败') });
    } finally {
      removeProviderRequest.current = false;
    }
  };

  const savedProvider = async (list: CatalogProvider[], key: string) => {
    setInfo((v) => (v ? { ...v, providers: list } : v));
    closeEdit(key);
    setAdding(false);
  };

  /*
   * 弹层的外壳：标题、对话框语义、关闭按钮。
   *
   * `role="dialog"` + `aria-modal="true"` + `aria-labelledby` 指到标题那个 id ——
   * 打开时读屏器念的第一句就是「设置」；`tabIndex={-1}` 是为了里面还没有能聚焦的东西时
   * （慢加载那一壳）焦点有个落点，否则焦点会留在下面的工作区上。
   */
  const shell = (body: React.ReactNode) => (
    <div className="modal-mask settings-mask" onClick={onClose}>
      <div
        className={`modal settings-dialog${compact ? ' is-compact' : ''}`}
        ref={boxRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <span className="modal-title" id={TITLE_ID}>{t('设置')}</span>
          <button className="modal-x" onClick={onClose} aria-label={t('关闭')} title={t('关闭')}>
            <IconClose />
          </button>
        </div>
        {body}
      </div>
    </div>
  );

  // 数据没拉齐：先出一层有名有姓的壳（标题「设置」+ 一句加载状态），别让点开就是空的。
  // 从前这里是 `return null` —— 慢的时候那 140ms 动画跑完了界面还是什么都没有。
  if (!booted) {
    return shell(
      <div className="set-loading" role="status">
        {t('读取中…')}
      </div>,
    );
  }

  return shell(
    <>
        <div className="settings">
          <div className="set-nav" ref={navRef} role="tablist" aria-label={t('设置')}
            aria-orientation={compact ? 'horizontal' : 'vertical'} onKeyDown={moveTabFocus}>
            {nav.map((p) => {
              const selected = here.id === p.id;
              const count = p.plugin ? sectionCount(p.plugin.plugin, p.plugin.section) : pageCounts[p.id];
              return (
                <button key={p.id} id={tabId(p.id)} className="set-nav-item" type="button"
                  role="tab" aria-controls={PANE_ID} aria-selected={selected} tabIndex={selected ? 0 : -1}
                  title={t(p.label)} onClick={() => void gotoPage(p.id)}>
                  <span className="set-nav-label">{t(p.label)}</span>
                  {count ? <span className="set-nav-count" aria-hidden="true">{count}</span> : null}
                </button>
              );
            })}
          </div>

          <div className="set-main">
            {pageHead}
            <div className="set-body" ref={bodyRef} id={PANE_ID} data-page={page}
              role="tabpanel" aria-labelledby={tabId(here.id)} tabIndex={0}>
            {unread.length > 0 && (
              <div className="set-read-error">
                <span role="alert">{t('部分设置未能读取：{items}', { items: unread.join(' / ') })}</span>
                <button type="button" className="more-action-btn" disabled={reading} onClick={() => void load()}>
                  {t('重试')}
                </button>
              </div>
            )}
            {sectionError && <div className="set-note" role="alert" style={{ color: 'var(--danger)' }}>{sectionError}</div>}
            {here.plugin && (
              <section className="set-section" aria-busy={!sectionView && !sectionError}>
                {sectionView?.note && <div className="set-note">{sectionView.note}</div>}
                {sectionView?.reply && <div className="set-note set-note-hi">{sectionView.reply}</div>}
                <div className="ext-list">
                  {(sectionView?.rows ?? []).map((r) => (
                    <div key={r.id} className={r.role === 'control' ? 'ext-row is-control' : 'ext-row'}>
                      <div className="set-section-row-main">
                        <span className="ext-name">{r.title}</span>
                        {r.desc && <span className="ext-desc">{r.desc}</span>}
                      </div>
                      {r.meta && <span className="ext-size">{r.meta}</span>}
                      {/*
                        行内那一格：有些值只在“这一行”上有意义（员工用哪个模型）——
                        真源在别处，可要改它的手就在这儿，不必为改一个下拉跑一趟。
                        新值编进动作 id 交回插件：界面不认识“模型”是什么，只管把这一格的新值递回去。
                      */}
                      {r.inline === 'models' && (
                        <select
                          className="ext-inline"
                          value={r.value || ''}
                          disabled={Boolean(sectionBusy)}
                          aria-label={r.title}
                          title={t('他干活用哪个模型')}
                          onChange={(e) => void runSectionAction(`setModel:${e.target.value}`, r.id)}
                        >
                          <option value="">{r.placeholder || t('未指定（开不了工）')}</option>
                          {modelChoices.map((m) => (
                            <option key={m.value} value={m.value}>
                              {m.label}
                            </option>
                          ))}
                          {/* 提供方被删掉之后，行上那个旧值也得看得见 —— 否则下拉会静悄悄地跳回第一项 */}
                          {r.value && !modelChoices.some((m) => m.value === r.value) && (
                            <option value={r.value}>{`${r.value}（清单里已经没有这一项）`}</option>
                          )}
                        </select>
                      )}
                      {/*
                        行内文本格：安装扩展插件这种操作，输入值无法做成固定选项 ——
                        包名 / GitHub 地址 / 本地路径，用户得自己打字。
                        敲回车就把这一格的内容编进动作 id 交回插件（`<动作>:<内容>`），
                        跟下拉同一套路：界面不认识"包名"是什么，它只负责把字递出去。
                      */}
                      {r.inline === 'select' && (
                        <select
                          className="ext-inline"
                          aria-label={r.title}
                          value={r.value || ''}
                          disabled={Boolean(sectionBusy)}
                          onChange={(e) => void runSectionAction(`${r.actions?.[0]?.id || 'configure'}:${e.target.value}`, r.id)}
                        >
                          {(r.options ?? []).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      )}
                      {r.inline === 'text' && (
                        <input
                          className="ext-inline ext-inline-text"
                          type="text"
                          aria-label={r.title}
                          value={inlineText[r.id] ?? r.value ?? ''}
                          placeholder={r.placeholder || ''}
                          disabled={Boolean(sectionBusy)}
                          onChange={(e) => setInlineText((m) => ({ ...m, [r.id]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return;
                            // 回车跟右边那颗按钮走同一条路，免得两边行为不一样
                            submitInlineText(r);
                          }}
                        />
                      )}
                      {/*
                        行内开关：有些东西不是一个"值"，是一个**状态** —— 开着就一直在。
                        按钮表达不了它（按一下只是"做一次"），所以给它一颗真正的扣子。
                        on/off 编进动作 id 递回插件，跟下拉、文本框同一套路。
                      */}
                      {r.inline === 'switch' && (
                        <button
                          className={'fx-switch' + (r.value === 'on' ? ' is-on' : '')}
                          disabled={Boolean(sectionBusy)}
                          role="switch" aria-label={r.title} aria-checked={r.value === 'on'}
                          onClick={() => void runSectionAction(`set:${r.value === 'on' ? 'off' : 'on'}`, r.id)}
                        >
                          <i />
                        </button>
                      )}
                      {(r.inline === 'select' ? [] : r.actions ?? []).map((a) => (
                        <button
                          key={a.id}
                          title={a.hint || ''}
                          disabled={Boolean(sectionBusy)}
                          onClick={() => {
                            // 这一行带文本框（装插件那种）：「安装」得把框里的字一起递出去。
                            // 只递动作 id 的话，插件收到一个光秃秃的 install，什么都不发生。
                            if (r.inline === 'text') submitInlineText(r);
                            else void runSectionAction(a.id, r.id);
                          }}
                        >
                          {sectionBusy.startsWith(`${a.id}:`) ? '…' : a.label}
                        </button>
                      ))}
                    </div>
                  ))}
                  {sectionView && sectionView.rows.length === 0 && (
                    <div className="ext-blank">{sectionView.empty || '这一页现在是空的。'}</div>
                  )}
                  {!sectionView && !sectionError && <div className="ext-blank" role="status">{t('正在读…')}</div>}
                </div>
              </section>
            )}
            {page === 'components' && (
              <section className="set-block">
                <div className="set-title">{t('组件')}</div>
                <div className="set-note">
                  {t('被声明过的面板都在这儿，关不关都在。')}<strong>{t('点名字那一格就能改名')}</strong>{t('（顶栏、标题一起跟着变）。「收进收纳区」只是让它在顶栏占一格，跟声明不是一回事；「克隆一个」是照它再开一块新的。')}
                  <strong>{t('只有这一页的「删除」是真删')}</strong>{t('，连那份对话记录一起没。')}
                </div>
                {cmpWhere && (
                  <div className="set-note">
                    {t('本机存着 {n} 份组件、工作区里还有 {m} 份做法', { n: cmpWhere.bodyCount, m: cmpWhere.craftCount })}
                    （<code>{cmpWhere.bodyDir}</code> / <code>{cmpWhere.craftDir}</code>）。
                    {cmpWhere.bodyCount === 0 && cmpWhere.craftCount === 0 && t('两处都是空的 —— 多半是工作区指错了。')}
                  </div>
                )}

                <div className="cmp-bar">
                  <select value={saveFrom} onChange={(e) => setSaveFrom(e.target.value)}>
                    <option value="">{t('选一个面板…')}</option>
                    {panels.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title}（{p.kind}）
                      </option>
                    ))}
                  </select>
                  <input
                    value={saveName}
                    onChange={(e) => setSaveName(e.target.value)}
                    placeholder={t('声明名（组件就叫这个；留空用面板标题）')}
                    spellCheck={false}
                  />
                  <button className="primary" disabled={!saveFrom} onClick={() => void saveCmp()}>
                    声明为组件
                  </button>
                  <button
                    onClick={() => void importCmp()}
                    title={t('挑一个导出过的组件文件（.ensoul.json）导进来 —— 它变成下面清单里的一条，跟原件各是各的')}
                  >
                    导入组件
                  </button>
                </div>

                {selfWs?.dir && selfWs.dir !== selfWs.workspace && (
                  <div className="set-note set-note-hi">
                    这份软件自己住在 <code>{selfWs.dir}</code>，工作区现在却指着{' '}
                    <code>{selfWs.workspace || '（还没选）'}</code>。个人组件与做法现在跨工作区保存；项目专属技能仍按工作区查找 ——
                    指着别处，这一页就是空的。
                    <button type="button" onClick={() => void useSelfWs()} disabled={switchingWorkspace} title={t('把这个目录设成工作区 —— 换完立刻重扫一遍')}>
                      {t('把工作区换成这份软件所在的目录')}
                    </button>
                  </div>
                )}

                {workspaceSwitchError && (
                  <div className="set-read-error" role="alert">{t('无法切换工作区：{why}', { why: workspaceSwitchError })}</div>
                )}
                {packMsg && <div className="set-note set-note-hi">{packMsg}</div>}

                <div className="ext-list">
                  {cmps.map((c) => (
                    <div className="ext-row cmp-row" key={c.id}>
                      <span className="ext-name">
                        {renaming === c.id ? (
                          <input
                            className="cmp-rename"
                            value={renameText}
                            autoFocus
                            spellCheck={false}
                            onChange={(e) => setRenameText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') e.currentTarget.blur();
                              else if (e.key === 'Escape') {
                                // 这一下是"取消改名"，不该顺带把整个设置关掉
                                e.preventDefault();
                                cancelRename.current = true;
                                e.currentTarget.blur();
                              }
                            }}
                            onBlur={() => {
                              if (cancelRename.current) {
                                cancelRename.current = false;
                                setRenaming('');
                                return;
                              }
                              void commitRename(c.id);
                            }}
                          />
                        ) : (
                          <button className="cmp-name" title={t('点一下改名（顶栏和标题一起改）')} onClick={() => startRename(c)}>
                            {c.name}
                          </button>
                        )}
                      </span>
                      <span className="ext-desc">
                        {panelType(c.kind)?.label || c.kind}
                        {c.craftOnly ? t(' · 跟着仓库来的') : c.pinned ? t(' · 挂在顶上收纳区') : t(' · 只在库里')}
                        {' · '}
                        {c.craftOnly || c.file ? `${Math.max(1, Math.round(c.bytes / 1024))} KB` : t('开着')}
                      </span>
                      <span className="ext-size">
                        {c.savedAt
                          ? new Date(c.savedAt).toLocaleDateString(localeTag(),  { month: '2-digit', day: '2-digit' })
                          : '—'}
                      </span>
                      <button
                        onClick={() => void newFromCmp(c.id)}
                        title={c.craftOnly ? t('照这份做法开一块 —— 提示词、按钮、配色都带过来，对话从零开始') : undefined}
                      >
                        {c.craftOnly ? t('照它开一块') : c.file ? t('打开') : t('切过去')}
                      </button>
                      {c.craftOnly ? null : (
                        <>
                          {c.pinned ? (
                            <button onClick={() => void unpinCmp(c.id)} title={t('从顶上那条收纳区撤下来 —— 内容一个字符不丢，这一页照旧列着')}>
                              从顶栏释放
                            </button>
                          ) : (
                            <button onClick={() => void pinCmp(c.id)} title={t('挂到顶上那条收纳区，条上占一格')}>
                              收进收纳区
                            </button>
                          )}
                          <button onClick={() => void cloneCmp(c.id)} title={t('照它这一刻的样子再开一块新的（新对话线程，两份互不影响）')}>
                            克隆一个
                          </button>
                          <button
                            onClick={() => void exportCmp(c.id)}
                            title={t('把这一条的做法（类型、外观、提示词、按钮）打成一个文件 —— 换台机器导进去就是同款一块面板；对话记录不跟着走')}
                          >
                            导出
                          </button>
                          <button onClick={() => void delCmp(c.id)}>{t('删除')}</button>
                        </>
                      )}
                    </div>
                  ))}
                  {cmps.length === 0 && (
                    <div className="ext-blank">
                      {t('这儿还一条都没有 —— 从上面挑一块面板、点「声明为组件」就进来了。')}
                    </div>
                  )}
                </div>
              </section>
            )}


            {page === 'closed' && (
              <section className="set-block">
                <div className="set-title">{t('历史会话')}</div>
                <div className="set-note">
                  <strong>{t('没被声明成组件的面板')}</strong>{t('关掉就落在这儿 —— 不管它是对话、表格还是番茄钟。')}
                  {t('关掉不是删掉：连同它那整段对话记录一起留着，本体在')} <code>closed/&lt;id&gt;.json</code>{t('，重启也还在。')}
                  <strong>{t('不设条数上限、不会自动清理')}</strong>{t(' —— 想瘦身只能在这一页手动删除。')}
                  {t('（声明过的那些关闭时回组件库、不进这儿 —— 哪怕它没挂到顶栏。）')}
                  <strong>{t('分身/夜班这类派生会话不在这儿')}</strong>
                  {t(' —— 它们是别的面板派出去干活的隐藏会话，关掉不留档，也不列进这张表。')}
                  <br />
                  <strong>{t('「彻底删除」删的是整套：')}</strong>
                  {t('归档本体、左侧历史抽屉、它的便签与白板、各插件为它存的分槽状态、它自己跑出来的临时产物 —— 一并清掉。')}
                  <strong>{t('ComfyUI 出的图和截图不会动')}</strong>{t('（那是资产，落在工作区里，不归面板管）。')}
                </div>

                <div className="ext-list">
                  {closed.map((p) => (
                    <div className="ext-row" key={p.id}>
                      <span className="ext-name">{p.title}</span>
                      <span className="ext-desc">
                        {p.kind} · {Math.round(p.bytes / 1024)} KB · closed/{p.file}
                      </span>
                      <span className="ext-size">
                        {p.closedAt
                          ? new Date(p.closedAt).toLocaleString('zh-CN', {
                              month: '2-digit',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : '—'}
                      </span>
                      <button onClick={() => void reopen(p.id)}>{t('放回来')}</button>
                      <button onClick={() => void forget(p.id)}>{t('彻底删除')}</button>
                    </div>
                  ))}
                  {closed.length === 0 && <div className="ext-blank">{t('没有关掉的面板。')}</div>}
                </div>
              </section>
            )}

            {page === 'model' && (
              <section className="set-block">
                <div className="set-title">{t('对话与推理')}</div>
            <div className="set-note">{t('填入各提供方的 API 密钥即可使用其模型。前台只负责在对话框上选。')}</div>

            <div className="pv-list">
              {(info?.providers ?? []).map((p) => {
                const open = editing.some((d) => d.key === p.key);
                return (
                  <div className={`pv-item${open ? ' is-open' : ''}`} key={p.key}>
                    <div className="pv-row" onClick={() => toggleEdit(draftFor(p))}>
                      <span className="pv-caret">▸</span>
                      <span className="pv-name">{p.label}</span>
                      {!p.builtin && <span className="pv-tag">{t('自定义')}</span>}
                      <span className={`pv-dot${p.hasKey ? '' : ' is-off'}`} title={p.hasKey ? '已配置密钥' : '还没配密钥'} />
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleEdit(draftFor(p));
                        }}
                      >
                        {open ? '收起' : '编辑'}
                      </button>
                      <button
                        className="pv-del"
                        disabled={providerRemoval !== null && !providerRemoval.error}
                        title={p.builtin ? '删掉这个内置提供方（想要再加回来，用下面的「添加提供方」）' : '删掉这个提供方'}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (p.builtin && !window.confirm(`删掉「${p.label}」？想要再加回来，用下面的「添加提供方」。`)) return;
                          void removeProvider(p.key);
                        }}
                      >
                        {t('删除')}
                      </button>
                    </div>
                    {providerRemoval?.key === p.key && providerRemoval.error && (
                      <div className="set-read-error" role="alert">{providerRemoval.error}</div>
                    )}
                    {open && (
                      <ProviderForm
                        draft={editing.find((d) => d.key === p.key) as ProviderDraft}
                        key={p.key}
                        isNew={false}
                        onSaved={(list) => savedProvider(list, p.key)}
                        onCancel={() => closeEdit(p.key)}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            {/* 还没进列表的新提供方：它们没有"自己那一行"可挂，只能在列表下面单起一块 */}
            {editing
              .filter((d) => !(info?.providers ?? []).some((p) => p.key === d.key))
              .map((d) => (
                <ProviderForm
                  key={d.key}
                  draft={d}
                  isNew
                  onSaved={(list) => savedProvider(list, d.key)}
                  onCancel={() => closeEdit(d.key)}
                />
              ))}

            {editing.length === 0 && (
              <div className="pv-add">
                <button onClick={() => void startAdd()}>{t('＋ 添加提供方')}</button>
                <button onClick={startCustom}>{t('＋ 添加自定义提供方')}</button>
              </div>
            )}

            {adding && (
              <div className="pv-presets">
                {presets
                  .filter((p) => !info?.providers.some((x) => x.key === p.key))
                  .map((p) => (
                    <button
                      key={p.key}
                      onClick={() => {
                        setEditing((es) => [...es, p]);
                        setAdding(false);
                      }}
                    >
                      {p.label}
                    </button>
                  ))}
                <button onClick={() => setAdding(false)}>{t('取消')}</button>
              </div>
            )}

            <div className="set-line">
              <span className="set-k">{t('配置文件')}</span>
              <span className="set-v mono">{info?.configPath ?? '—'}</span>
              <button onClick={() => void api.settings.revealConfig()} title={t('在资源管理器里打开')}>
                <IconFolderOpen />
                <span>{t('打开')}</span>
              </button>
            </div>
              </section>
            )}

            {page === 'skills' && (
              <section className="set-block">
                <div className="set-title">{t('技能')}</div>
            <div className="set-note">
              {t('按需取用的说明。系统提示里只带名字和一句话，助手觉得对得上才用')} <code>use_skill</code> 取正文
              —— 所以技能写多长都不占日常开销。
            </div>
            <div className="ext-list">
              {(ext?.skills ?? []).map((s) => (
                <SkillRow
                  key={`${s.source}/${s.name}`}
                  skill={s}
                  open={openSkill.has(`${s.source}/${s.name}`)}
                  onOpen={() => openSkill.toggle(`${s.source}/${s.name}`)}
                  onEnable={(on) => void toggleExt('skill', s.name, on)}
                />
              ))}
              {(ext?.skills.length ?? 0) === 0 && (
                <div className="ext-blank">{t('还没有技能。放一个 skills/<名字>/SKILL.md 就有了。')}</div>
              )}
            </div>
            <div className="set-note">
              技能来自这几个地方（越靠前越优先，重名时前面的赢）——
              项目自己的技能放进工作区，换项目就跟着换；软件自带的那份一直兜底。
            </div>
            <div className="ext-roots">
              {(ext?.skillsDirs ?? []).map((r) => (
                <div className="ext-root" key={r.path}>
                  <span className={`ext-root-dot${r.exists ? ' is-on' : ''}`} />
                  <span className="ext-root-src">{r.source}</span>
                  <span className="set-v mono">{r.path}</span>
                </div>
              ))}
            </div>
            <div className="set-line">
              <span className="set-k">{t('软件自带')}</span>
              <span className="set-v mono">{ext?.skillsDir ?? '—'}</span>
              <button onClick={() => void api.ext.reveal('skills')} title={t('在资源管理器里打开')}>
                <IconFolderOpen />
                <span>{t('打开')}</span>
              </button>
            </div>
            <div className="set-line">
              <span className="set-k">{t('这个工作区')}</span>
              <span className="set-v mono">{ext?.skillsDirs?.[0]?.path ?? '—'}</span>
              <button onClick={() => void api.ext.reveal('workspace-skills')} title={t('在资源管理器里打开')}>
                <IconFolderOpen />
                <span>{t('打开')}</span>
              </button>
            </div>
              </section>
            )}

            {page === 'look' && (
          <div className="set-pane">
            {/* 语言 —— 界面与助手一起切（真源在主进程，见 main/lang.ts） */}
            <section className="set-block">
              <div className="set-title">{t('语言')}</div>
              <div className="set-frow">
                <div className="set-fk">
                  {t('界面语言')}
                  <div className="set-row-desc">{t('界面与助手的语言')}</div>
                </div>
                <div className="fx-seg">
                  {LANGS.map((l) => (
                    <button
                      key={l.key}
                      aria-pressed={getLang() === l.key}
                      className={getLang() === l.key ? 'is-on' : ''}
                      onClick={() => void setLang(l.key)}
                    >
                      {l.label}
                    </button>
                  ))}
                </div>
              </div>
            </section>
            <section className="set-block">
              <div className="set-title">{t('主题')}</div>
              <div className="set-frow set-row-wrap">
                <div className="set-fk">{t('模式')}</div>
                <div className="fx-modes">
                  {([
                    { key: 'light', name: '浅色', art: 'fx-art-light' },
                    { key: 'dark', name: '深色', art: 'fx-art-dark' },
                  ] as const).map((m) => (
                    <button
                      key={m.key}
                      className={'fx-mode' + (themeMode === m.key ? ' is-on' : '')}
                      aria-pressed={themeMode === m.key}
                      onClick={() => setTheme(m.key)}
                    >
                      <span className={'fx-art ' + m.art} />
                      <span>{t(m.name)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="set-frow set-row-wrap">
                <div className="set-fk">{t('主题色')}</div>
                <div className="fx-swabs">
                  {THEME_COLORS.map((a) => (
                    <button
                      type="button"
                      key={a.key}
                      className={'fx-swab' + (themeColor === a.key ? ' is-on' : '')}
                      style={{ '--swab': a.hex || undefined } as React.CSSProperties}
                      title={t(a.name)}
                      aria-label={t(a.name)}
                      aria-pressed={themeColor === a.key}
                      onClick={() => setThemeColor(a.key)}
                    >
                      {a.hex ? '' : t('默认')}
                    </button>
                  ))}
                </div>
              </div>
              <div className="set-frow set-row-wrap">
                <div className="set-fk">
                  {t('窗口不透明度')}
                  <div className="set-row-desc">{t('调整背景层次，文字保持清晰；当前不会透出桌面。')}</div>
                </div>
                <div className="set-alpha">
                  <input type="range" aria-label={t('窗口不透明度')} min={60} max={100} step={5}
                    value={Math.round(surfaceOpacity * 100)}
                    onChange={(e) => setSurfaceOpacity(Number(e.target.value) / 100)} />
                  <span className="set-alpha-val">{Math.round(surfaceOpacity * 100)}%</span>
                </div>
              </div>
            </section>

            {/* 尺寸 —— 两个乘区：全局缩放（主进程）与面板缩放（Ctrl 滚轮，跟着每块面板走） */}
            <section className="set-block">
              <div className="set-title">{t('尺寸')}</div>
              <div className="set-frow set-row-wrap">
                <div className="set-fk">
                  {t('界面缩放')}
                  <div className="set-row-desc">
                    {t('整个界面一起放大：文字、图标、间距都是重排出来的，不是把画面拉大 —— 和系统缩放一个道理。')}
                  </div>
                </div>
                <div className="set-zoom-ticks">
                  {ZOOM_STEPS.map((p) => (
                    <button
                      key={p}
                      aria-pressed={Math.round(zoom.factor * 100) === p}
                      className={Math.round(zoom.factor * 100) === p ? 'is-on' : ''}
                      onClick={() => zoom.apply(p / 100)}
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              </div>
              {zoom.error && <div className="set-read-error" role="alert">{zoom.error}</div>}
              <div className="set-row-desc set-zoom-note">
                {t('想只放大某一块面板？鼠标指着那块面板，按 Ctrl 滚轮 —— 那是这块面板自己的缩放，各块互不影响，也不会挤动旁边的布局。')}
              </div>
            </section>

            {/* 排版 —— 字体选的是"栈"，系统里没装就自动落到下一档 */}
            <section className="set-block">
              <div className="set-title">{t('排版')}</div>
              <div className="set-frow">
                <div className="set-fk">{t('界面字体')}</div>
                <select aria-label={t('界面字体')} value={fontUi} onChange={(e) => setFontUi(e.target.value)}>
                  {FONTS_UI.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="set-frow">
                <div className="set-fk">{t('代码字体')}</div>
                <select aria-label={t('代码字体')} value={fontCode} onChange={(e) => setFontCode(e.target.value)}>
                  {FONTS_CODE.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
            </section>

            {/* 效果 —— 两个开关，落点是 html 上那两个 data 属性 */}
            <section className="set-block">
              <div className="set-title">{t('效果')}</div>
              <div className="set-frow">
                <div className="set-fk">
                  {t('动态效果')}
                  <div className="set-row-desc">{t('关掉它，过渡与动画都不做，切换就是到位即完成。')}</div>
                </div>
                <div className="fx-seg">
                  {(['system', 'on', 'off'] as FxMode[]).map((v) => (
                    <button
                      key={v}
                      aria-pressed={motion === v}
                      className={motion === v ? 'is-on' : ''}
                      onClick={() => setMotion(v)}
                    >
                      {v === 'system' ? t('跟随系统') : v === 'on' ? t('开启') : t('关闭')}
                    </button>
                  ))}
                </div>
              </div>
              <div className="set-frow">
                <div className="set-fk">
                  {t('界面内毛玻璃')}
                  <div className="set-row-desc">{t('关掉就撤掉毛玻璃，背后不透出一片花。')}</div>
                </div>
                <button
                  className={'fx-switch' + (glass ? ' is-on' : '')}
                  onClick={() => setGlass(!glass)}
                  role="switch" aria-label={t('界面内毛玻璃')} aria-checked={glass}
                >
                  <i />
                </button>
              </div>
            </section>

            {/* 权限 —— 只决定**新建会话**的起点。已经开着的面板各有各的那一份，
                改它们仍然走输入框上那枚盾牌（见 Composer 的 perm-chip） */}
            <section className="set-block">
              <div className="set-title">{t('权限')}</div>
              <div className="set-frow">
                <div className="set-fk">
                  {t('默认权限')}
                  <div className="set-row-desc">
                    {t('以后新建的会话用哪一档。已经开着的会话不受影响 —— 它们各自记着自己那一份，在输入框左侧那枚盾牌上改。')}
                  </div>
                </div>
                <div className="fx-seg">
                  {([
                    { on: false, name: t('工作区内'), desc: t('只能读写工作区目录里的文件') },
                    { on: true, name: t('完全权限'), desc: t('任意路径 —— 够得到 ensoul 自己') },
                  ]).map((o) => (
                    <button
                      key={o.name}
                      title={o.desc}
                      aria-pressed={Boolean(info?.defaultFullAccess) === o.on}
                      className={Boolean(info?.defaultFullAccess) === o.on ? 'is-on' : ''}
                      onClick={() => {
                        void api.settings.setDefaultFullAccess(o.on).then((v) => {
                          setInfo((cur) => (cur ? { ...cur, defaultFullAccess: v } : cur));
                        });
                      }}
                    >
                      {o.name}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* 对话交互与工作视图 */}
            <section className="set-block">
              <div className="set-title">{t('交互与工作视图')}</div>
              <div className="set-frow">
                <div className="set-fk">
                  {t('工作步骤展示')}
                  <div className="set-row-desc">{t('选择希望看到多少工具调用细节')}</div>
                </div>
                <select
                  value={toolStepMode}
                  aria-label={t('工作步骤展示')}
                  onChange={(e) => setToolStepMode(e.target.value as ToolStepMode)}
                >
                  <option value="compact">{t('简洁')}</option>
                  <option value="standard">{t('标准')}</option>
                  <option value="detailed">{t('详细')}</option>
                  <option value="expanded">{t('完全展开')}</option>
                </select>
              </div>

              <div className="set-frow">
                <div className="set-fk">
                  {t('显示代码工作视图')}
                  <div className="set-row-desc">{t('开启后，显示轨迹、本轮代码差异，可选择完整的 Agent 预设切换')}</div>
                </div>
                <button
                  className={'fx-switch' + (codeWorkView ? ' is-on' : '')}
                  onClick={() => setCodeWorkView(!codeWorkView)}
                  role="switch" aria-label={t('显示代码工作视图')} aria-checked={codeWorkView}
                >
                  <i />
                </button>
              </div>

              <ShortcutReference />
            </section>
          </div>

        )}
        {page === 'plugins' && (
              <section className="set-block">
                <div className="set-title">{t('插件')}</div>
            <div className="set-note">
              {t('给助手加工具的扩展：')}<code>plugins/&lt;{t('名字')}&gt;/index.js</code>
              {t('，CommonJS。能注册新工具（todo / jobs 就是插件），也能挂在写文件之前 —— 内置的 file-backup 靠这一手，每次改写前自动留底。插件改完不用重启：下一次对话就会用新代码。')}
            </div>
            <div className="plg-list">
              {tunable.length > 0 && (
                <div className="plg-group">{t('有参数可调 ·')} {tunable.length}</div>
              )}
              {tunable.map((p) => (
                <PluginRow
                  key={`${p.source}/${p.name}`}
                  p={p}
                  open={openPlugin.has(`${p.source}/${p.name}`)}
                  onOpen={() => openPlugin.toggle(`${p.source}/${p.name}`)}
                  onEnable={(on) => void toggleExt('plugin', p.name, on)}
                  onParam={(plugin, key, value) => void saveParam(plugin, key, value)}
                />
              ))}
              {fixed.length > 0 && (
                <div className="plg-group">没参数可调 · {fixed.length}</div>
              )}
              {fixed.map((p) => (
                <PluginRow
                  key={`${p.source}/${p.name}`}
                  p={p}
                  open={openPlugin.has(`${p.source}/${p.name}`)}
                  onOpen={() => openPlugin.toggle(`${p.source}/${p.name}`)}
                  onEnable={(on) => void toggleExt('plugin', p.name, on)}
                  onParam={(plugin, key, value) => void saveParam(plugin, key, value)}
                />
              ))}
              {(ext?.plugins.length ?? 0) === 0 && (
                <div className="ext-blank">{t('还没有插件。放一个 plugins/<名字>/index.js 就有了。')}</div>
              )}
            </div>
            <div className="set-line">
              <span className="set-k">{t('软件自带')}</span>
              <span className="set-v mono">{ext?.pluginsDir ?? '—'}</span>
              <button onClick={() => void api.ext.reveal('plugins')} title={t('在资源管理器里打开')}>
                <IconFolderOpen />
                <span>{t('打开')}</span>
              </button>
            </div>
            <div className="set-line">
              <span className="set-k">{t('这个工作区')}</span>
              <span className="set-v mono">{ext?.workspacePluginsDir ?? '—'}</span>
              <button onClick={() => void api.ext.reveal('workspace-plugins')} title={t('在资源管理器里打开')}>
                <IconFolderOpen />
                <span>{t('打开')}</span>
              </button>
            </div>
            <div className="set-line">
              <label htmlFor="plugin-pack-scope" className="set-k">{t('安装位置')}</label>
              <select id="plugin-pack-scope" className="set-v" value={packScope} disabled={packLoading}
                onChange={(e) => setPackScope(e.target.value as import('../../shared/storage').ExtensionInstallScope)}>
                <option value="user">{t('全局，所有工作区可用')}</option>
                <option value="workspace" disabled={!info?.workspace}>{t('仅当前工作区')}</option>
              </select>
              <button type="button" disabled={packLoading} onClick={() => packInput.current?.click()}>
                {t('📦 选择并安装 .ensoulpack 扩展包')}
              </button>
              <input ref={packInput} type="file" hidden accept=".ensoulpack,.zip" onChange={handleInstallEnsoulPack} />
            </div>
            {packFeedback && <div className="set-note mono" role="status">{packFeedback}</div>}
              </section>
            )}
            </div>
          </div>
        </div>
    </>,
  );
}

/**
 * 一个模型的单价：三档基础价 + 可选的分时段（峰谷）价。
 *
 * 草稿（下面这个 PriceDraft）归**父级**管，编辑框只负责画和改，自己不留副本 ——
 * 原先它自己 useState 存一份，删掉一个模型、索引往前挪，框里还捧着上一个模型的价，
 * 于是"填进去的峰谷段落到别的模型身上"，看着就是填了没保存。
 *
 * 敲字过程中留住原文（"0." 这种半截数字不能当场被吃成 0），落成配置由 priceOfDraft 负责。
 * 峰谷段写本机时间、起点含终点不含，跨零点把终点写得比起点小（22:00 → 02:00）。
 */
type PriceDraft = {
  hit: string;
  miss: string;
  out: string;
  tiers: { from: string; to: string; hit: string; miss: string; out: string }[];
};

type Price = NonNullable<CatalogModel['price']>;
type Tier = NonNullable<Price['tiers']>[number];

const numText = (n?: number) => (typeof n === 'number' && Number.isFinite(n) ? String(n) : '');
const numOf = (s: string): number | null => {
  const t = s.trim();
  return t && Number.isFinite(Number(t)) ? Number(t) : null;
};
/**
 * 时间写得宽松也认：`8` / `8:30` / `8：30` / `8点30` / `0830` / `830` 都收，一律落成 `HH:MM`。
 * 以前只认写全的 `08:00`，敲个 8、18 就被静默丢掉 —— 看着就是"填了峰谷却没保存"。
 */
const normTime = (s: string): string | null => {
  const t = s
    .trim()
    .replace(/[：.．。]/g, ':')
    .replace(/[点时]/g, ':')
    .replace(/^:+|:+$/g, '');
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(t) ?? /^(\d{2})(\d{2})$/.exec(t) ?? /^(\d)(\d{2})$/.exec(t) ?? /^(\d{1,2})$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = m[2] === undefined ? 0 : Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
};

const timeOk = (s: string) => normTime(s) !== null;

/** 一段峰谷算不算数：起止都写得出来，且不是零长度的段（from === to 主进程会跳过） */
const tierOk = (t: { from: string; to: string }) => {
  const a = normTime(t.from);
  const b = normTime(t.to);
  return a !== null && b !== null && a !== b;
};

const draftOfPrice = (p?: Price): PriceDraft => ({
  hit: numText(p?.hit),
  miss: numText(p?.miss),
  out: numText(p?.out),
  tiers: (p?.tiers ?? []).map((t) => ({
    from: t.from,
    to: t.to,
    hit: numText(t.hit),
    miss: numText(t.miss),
    out: numText(t.out),
  })),
});

/**
 * 草稿落成配置。
 *
 * 基础三档缺一档 → 这个模型算没定价（宁可显示"未定价"，也不按 0 算出一笔假账）。
 * 峰谷段：**时间写全了就收**，段里空着的档沿用外层的基础价 —— 只改某一段的某一档、
 * 或只想换个时段价，不必把三档重抄一遍；也免得"漏填一个格子"把整段无声吞掉
 * （那正是"填了峰谷却没保存"的另一半由来）。时间没写全的段还是半截，不收进配置。
 */
const priceOfDraft = (d: PriceDraft): Price | undefined => {
  const h = numOf(d.hit);
  const m = numOf(d.miss);
  const o = numOf(d.out);
  if (h === null || m === null || o === null) return undefined;
  const tiers: Tier[] = [];
  for (const t of d.tiers) {
    if (!tierOk(t)) continue;
    tiers.push({
      from: normTime(t.from)!,
      to: normTime(t.to)!,
      hit: numOf(t.hit) ?? h,
      miss: numOf(t.miss) ?? m,
      out: numOf(t.out) ?? o,
    });
  }
  return tiers.length ? { hit: h, miss: m, out: o, tiers } : { hit: h, miss: m, out: o };
};

/** 收起时那一行显示什么：三档 + 有几段峰谷；三档没填齐就是"未定价" */
const priceSummary = (d: PriceDraft): string => {
  const h = numOf(d.hit);
  const m = numOf(d.miss);
  const o = numOf(d.out);
  if (h === null || m === null || o === null) return '未定价';
  const n = d.tiers.filter(tierOk).length;
  return `${h} / ${m} / ${o} 元` + (n ? ` · ${n} 段峰谷` : '');
};

const timeBad = (s: string) => Boolean(s.trim()) && !timeOk(s);

/** 窗口框收 "32K" / "1M" / "128000"；认不出来就返回 null，那一下按键不算数 */
const parseCtx = (text: string): string | null => {
  const s = text.trim().replace(/[\s,，_]/g, '');
  if (!s) return '';
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(s);
  if (!m) return null;
  const unit = m[2].toLowerCase();
  const v = Math.floor(Number(m[1]) * (unit === 'm' ? 1048576 : unit === 'k' ? 1024 : 1));
  return v > 0 ? String(v) : null;
};

/** 平时写紧凑点（32768 → 32K，1048576 → 1M）；除不尽的照原样，不硬凑 */
const formatCtx = (raw: string): string => {
  const n = Number(raw);
  if (!raw.trim() || !Number.isFinite(n) || n <= 0) return '';
  if (n % 1048576 === 0) return `${n / 1048576}M`;
  if (n % 1024 === 0) return `${n / 1024}K`;
  return raw;
};

/** 编辑表单里一个模型的草稿：id / 显示名 / 上下文窗口 / 价格草稿（价格草稿由 PriceEditor 就地改） */
type ModelDraft = { id: string; name: string; ctx: string; price: PriceDraft };

const modelDraftOf = (m?: CatalogModel): ModelDraft => ({
  id: m?.id ?? '',
  name: m?.name ?? '',
  ctx: typeof m?.contextWindow === 'number' && m.contextWindow > 0 ? String(m.contextWindow) : '',
  price: draftOfPrice(m?.price),
});

function PriceEditor({ draft, onChange }: { draft: PriceDraft; onChange(d: PriceDraft): void }) {
  const setTier = (i: number, patch: Partial<PriceDraft['tiers'][number]>) =>
    onChange({ ...draft, tiers: draft.tiers.map((t, j) => (j === i ? { ...t, ...patch } : t)) });

  // 说清"现在这堆东西保存下去会变成什么" —— 缺档会被判未定价、时间没写全的段会被丢掉，
  // 以前这些都是无声发生的，看起来就像填了没保存。
  const total = draft.tiers.length;
  const kept = draft.tiers.filter(tierOk).length;
  const warn = !priceOfDraft(draft) || (total > 0 && kept < total);
  const state = !priceOfDraft(draft)
    ? '三档没填齐 —— 这个模型存下去是"未定价"'
    : total === 0
      ? '存下去按这三档算'
      : kept === 0
        ? '峰谷段时间没写全，不会保存'
        : `存下去 ${kept} 段峰谷价${total > kept ? `，另有 ${total - kept} 段没写全、不保存` : ''}`;

  return (
    <>
      <div className="pv-price">
        <span className="pv-price-tag" title={t('按元 / 百万 token 算，三档都填了才生效')}>
          单价
        </span>
        <input className="pv-num" value={draft.hit} placeholder={t('命中')} onChange={(e) => onChange({ ...draft, hit: e.target.value })} spellCheck={false} />
        <input className="pv-num" value={draft.miss} placeholder={t('未命中')} onChange={(e) => onChange({ ...draft, miss: e.target.value })} spellCheck={false} />
        <input className="pv-num" value={draft.out} placeholder={t('输出')} onChange={(e) => onChange({ ...draft, out: e.target.value })} spellCheck={false} />
        <span className="pv-price-unit">{t('元/百万')}</span>
        <button
          className="pv-tier-add"
          title={t('加一段峰谷时段（本机时间，起点含、终点不含；跨零点写 22:00 → 02:00）。段里留空的档按上面三档算')}
          onClick={() => onChange({ ...draft, tiers: [...draft.tiers, { from: '', to: '', hit: '', miss: '', out: '' }] })}
        >
          ＋ 峰谷段
        </button>
      </div>
      {draft.tiers.map((tier, j) => (
        <div className="pv-tier" key={j}>
          <input
            className={`pv-time${timeBad(tier.from) ? ' is-bad' : ''}`}
            value={tier.from}
            placeholder="00:30"
            onChange={(e) => setTier(j, { from: e.target.value })}
            onBlur={(e) => setTier(j, { from: normTime(e.target.value) ?? e.target.value })}
            spellCheck={false}
          />
          <span className="pv-arrow">→</span>
          <input
            className={`pv-time${timeBad(tier.to) ? ' is-bad' : ''}`}
            value={tier.to}
            placeholder="08:30"
            onChange={(e) => setTier(j, { to: e.target.value })}
            onBlur={(e) => setTier(j, { to: normTime(e.target.value) ?? e.target.value })}
            spellCheck={false}
          />
          <input className="pv-num" value={tier.hit} placeholder={t('同上')} onChange={(e) => setTier(j, { hit: e.target.value })} spellCheck={false} />
          <input className="pv-num" value={tier.miss} placeholder={t('同上')} onChange={(e) => setTier(j, { miss: e.target.value })} spellCheck={false} />
          <input className="pv-num" value={tier.out} placeholder={t('同上')} onChange={(e) => setTier(j, { out: e.target.value })} spellCheck={false} />
          <button
            className="pv-model-del"
            title={t('删掉这一段')}
            onClick={() => onChange({ ...draft, tiers: draft.tiers.filter((_, k) => k !== j) })}
          >
            ×
          </button>
        </div>
      ))}
      <div className={`pv-price-state${warn ? ' is-warn' : ''}`}>{state}</div>
    </>
  );
}

/** 一个提供方的编辑表单：密钥 / 地址 / 模型目录 */
function ProviderForm({
  draft,
  isNew,
  onSaved,
  onCancel,
}: {
  draft: ProviderDraft;
  isNew: boolean;
  onSaved(list: CatalogProvider[]): void;
  onCancel(): void;
}) {
  const [label, setLabel] = useState(draft.label);
  /** 走哪套协议：openai-completions / anthropic-messages（见 src/main/anthropic.ts） */
  const [apiProto, setApiProto] = useState(draft.api || 'openai-completions');
  const [baseUrl, setBaseUrl] = useState(draft.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<ModelDraft[]>(() => (draft.models.length ? draft.models.map(modelDraftOf) : [modelDraftOf()]));
  /** 展开着的价目们 —— 想同时看/改几个模型的价都行，开几个显示几个 */
  const openModels = useOpenKeys();
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [hasKey, setHasKey] = useState(false);
  const saveRequest = useRef<symbol | null>(null);
  const lookupRequest = useRef<symbol | null>(null);
  /** 正在问服务端要模型清单；fetched 是问完那句话（有几个，或哪儿不对） */
  const [fetching, setFetching] = useState(false);
  const [fetched, setFetched] = useState('');
  /** 拉回来的可选模型 = 选单的内容；null 就是没拉过 / 收起来了 */
  const [pickable, setPickable] = useState<CatalogModel[] | null>(null);
  /** 选单和那排按钮一起看：点到这外面就收起来 */
  const pickerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => () => {
    saveRequest.current = null;
    lookupRequest.current = null;
  }, [draft.key]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await api.providers.catalog();
        if (!cancelled && Array.isArray(list)) setHasKey(Boolean(list.find(p => p?.key === draft.key)?.hasKey));
      } catch {
        // 密钥状态只用于占位提示，加载失败也可以继续编辑。
      }
    })();
    return () => { cancelled = true; };
  }, [draft.key]);

  const resetLookup = () => {
    lookupRequest.current = null;
    setFetching(false);
    setPickable(null);
    setFetched('');
  };

  const setModel = (i: number, patch: Partial<ModelDraft>) =>
    setModels((ms) => ms.map((m, j) => (j === i ? { ...m, ...patch } : m)));

  // 选单开着的时候：点别处或按 Esc 就收起来（按钮自己那一段不算"别处"）
  useEffect(() => {
    if (!pickable) return;
    /*
     * 选单也是一层：进栈，于是设置那一层的 Esc / Tab 判断会让位给它 ——
     * 不然按一下 Esc 连同整个设置一起关掉，人只是想收起这张选单。
     */
    const lid = pushLayer();
    const onDown = (e: MouseEvent) => {
      if (!pickerRef.current?.contains(e.target as Node)) setPickable(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickable(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      dropLayer(lid);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pickable]);

  /**
   * 问服务端要一份模型清单，**展成一张选单**（不自动往目录里塞）。
   * 挑哪个加哪个 —— 一次拉回几十个模型全落进目录，那是给人添乱。
   */
  const fetchModels = async () => {
    if (lookupRequest.current || saveRequest.current) return;
    if (pickable) {
      setPickable(null);
      return;
    }
    const request = Symbol();
    lookupRequest.current = request;
    setFetching(true);
    setFetched('');
    try {
      const result = await api.providers.models({ key: draft.key, baseUrl: baseUrl.trim(), apiKey });
      if (lookupRequest.current !== request) return;
      if (result?.error) throw new Error(result.error);
      if (!Array.isArray(result?.models) || result.models.some(model => !model || typeof model.id !== 'string' || typeof model.name !== 'string')) {
        throw new Error(t('这个地址没给出模型列表'));
      }
      setPickable(result.models);
      setFetched(t('服务端有 {count} 个', { count: result.models.length }));
    } catch (error) {
      if (lookupRequest.current !== request) return;
      const detail = error instanceof Error ? error.message : '';
      setFetched(detail ? `${t('拉取失败')} · ${detail}` : t('拉取失败'));
    } finally {
      if (lookupRequest.current === request) {
        lookupRequest.current = null;
        setFetching(false);
      }
    }
  };

  /** 从选单里挑一个：只把这一条加进目录（价格照旧留空，点那一行再填） */
  const addFromPicker = (m: CatalogModel) => {
    if (saveRequest.current) return;
    const id = m.id.trim();
    if (!id) return;
    setModels(ms => ms.some(model => model.id.trim() === id) ? ms : [...ms, modelDraftOf({ id, name: m.name || id })]);
  };

  const save = async () => {
    if (saveRequest.current) return;
    const request = Symbol();
    saveRequest.current = request;
    setBusy(true);
    setSaveError('');
    const submitted: ProviderDraft = {
      key: draft.key,
      label: label.trim() || draft.key,
      api: apiProto || 'openai-completions',
      baseUrl: baseUrl.trim(),
      apiKey,
      models: models
        .filter((m) => m.id.trim())
        .map((m) => {
          const price = priceOfDraft(m.price);
          const ctx = Number(m.ctx.trim());
          return {
            id: m.id.trim(),
            name: m.name.trim() || m.id.trim(),
            // 窗口填了才带上：留空就是「没填」，主进程那边按 128K 兜底，而不是存一个 0 进去
            ...(m.ctx.trim() && Number.isFinite(ctx) && ctx > 0 ? { contextWindow: Math.floor(ctx) } : {}),
            ...(price ? { price } : {}),
          };
        }),
    };
    try {
      const list = await api.providers.save(submitted);
      if (saveRequest.current !== request) return;
      const saved = Array.isArray(list) ? list.find(provider => provider?.key === submitted.key) : undefined;
      if (!saved || saved.label !== submitted.label || saved.api !== submitted.api || saved.baseUrl !== submitted.baseUrl
        || (submitted.apiKey && saved.hasKey !== true) || !Array.isArray(saved.models) || saved.models.length !== submitted.models.length
        || !submitted.models.every((model, index) => {
          const returned = saved.models[index];
          return returned?.id === model.id && returned.name === model.name && returned.contextWindow === model.contextWindow
            && JSON.stringify(returned.price) === JSON.stringify(model.price);
        })) {
        throw new Error(t('未收到有效的提供方保存回执。'));
      }
      onSaved(list);
    } catch (error) {
      if (saveRequest.current !== request) return;
      const why = error instanceof Error && error.message ? error.message : t('未收到有效的提供方保存回执。');
      setSaveError(t('保存失败：{why}', { why }));
    } finally {
      if (saveRequest.current === request) {
        saveRequest.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <fieldset className="pv-form" disabled={busy} style={{ marginInline: 0, minInlineSize: 0 }} data-ensoul-refresh-draft="true">
      <div className="pv-form-head">{isNew ? '添加提供方' : `编辑 ${draft.label}`}</div>

      <label className="pv-field">
        <span>{t('名称')}</span>
        <input value={label} onChange={(e) => setLabel(e.target.value)} spellCheck={false} />
      </label>

      <label className="pv-field">
        <span>{t('API 密钥')}</span>
        <input
          value={apiKey}
          type="password"
          onChange={(e) => { setApiKey(e.target.value); resetLookup(); }}
          placeholder={hasKey ? '已配置 —— 输入新值可替换' : 'sk-...'}
        />
      </label>

      <div className="pv-sub">{t('自定义设置')}</div>

      <label className="pv-field">
        <span>{t('协议')}</span>
        <select value={apiProto} onChange={(e) => setApiProto(e.target.value)}>
          <option value="openai-completions">OpenAI 兼容（/chat/completions）</option>
          <option value="anthropic-messages">Anthropic（/v1/messages）</option>
        </select>
      </label>

      <label className="pv-field">
        <span>{t('API 地址')}</span>
        <input
          value={baseUrl}
          onChange={(e) => { setBaseUrl(e.target.value); resetLookup(); }}
          placeholder="https://api.deepseek.com"
          spellCheck={false}
        />
      </label>

      <div className="pv-sub">{t('模型目录')}</div>
      <div className="pv-note">
        {t('单价按元 / 百万 token。')}<strong>{t('模型一行一条，点那一行就展开它自己的价目')}</strong>（峰谷段也在里头加，想开几条开几条）；
        三档都填了才算数，缺一档显示"未定价"。
        <br />
        <strong>{t('「窗口」填这个模型的上下文窗口（token）')}</strong>{t('：压缩阈值按它算，各填各的 —— 留空按 128K 兜底。')}
        <br />
        <strong>{t('懒得手抄 id 就点「列出可用模型」')}</strong>{t('：拿填好的地址和密钥问服务端要一份清单，')}
        <strong>{t('点哪个加哪个')}</strong>{t('，一次只进一条。')}
      </div>
      <div className="pv-models">
        {models.map((m, i) => (
          <div className={`pv-model-box${openModels.has(String(i)) ? ' is-open' : ''}`} key={i}>
            <div
              className="pv-model"
              title={openModels.has(String(i)) ? '收起这个模型的单价' : '改这个模型的单价'}
              onClick={(e) => {
                // 行里的输入框、删除按钮自己管自己，别顺手把这一行也展开了
                if ((e.target as HTMLElement).closest('input, .pv-model-del')) return;
                openModels.toggle(String(i));
              }}
            >
              <span className="pv-caret">▸</span>
              <input value={m.id} placeholder={t('模型 id')} onChange={(e) => setModel(i, { id: e.target.value })} spellCheck={false} />
              <input value={m.name} placeholder={t('显示名')} onChange={(e) => setModel(i, { name: e.target.value })} spellCheck={false} />
              {/* 折叠行上只摆一个紧凑值，改的地方在展开区 —— 三个输入框并排会把这一行挤成表单 */}
              {formatCtx(m.ctx) ? (
                <span className="pv-ctx-sum" title={t('上下文窗口（token）—— 压缩阈值按它算，点这一行展开可改')}>
                  {formatCtx(m.ctx)}
                </span>
              ) : null}
              <span className="pv-price-sum">{priceSummary(m.price)}</span>
              <button className="pv-model-del" onClick={() => { setModels((ms) => ms.filter((_, j) => j !== i)); openModels.shiftAfterDrop(i); }} title={t('删掉这个模型')}>
                ×
              </button>
            </div>
            {openModels.has(String(i)) && (
              <div className="pv-model-body">
                <label className="pv-ctx-field">
                  <span>{t('窗口')}</span>
                  <input
                    className="pv-ctx"
                    value={formatCtx(m.ctx)}
                    placeholder="128000"
                    title={t('上下文窗口（token）—— 压缩阈值按它算，留空按 128K 兜底')}
                    onChange={(e) => {
                      const next = parseCtx(e.target.value);
                      // 认不出来（打了一半、混了别的字符）就先不动，别中途改成半截数
                      if (next !== null) setModel(i, { ctx: next });
                    }}
                    spellCheck={false}
                  />
                  <em>{t('留空按 128K 兜底；压缩阈值 = 窗口 × 80%')}</em>
                </label>
                <PriceEditor draft={m.price} onChange={(p) => setModel(i, { price: p })} />
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="pv-model-actions" ref={pickerRef}>
        <button className="pv-add-model" onClick={() => { setModels((ms) => [...ms, modelDraftOf()]); openModels.toggle(String(models.length)); }}>
          ＋ 添加模型
        </button>
        <button
          className="pv-add-model"
          disabled={fetching}
          onClick={() => void fetchModels()}
          title={t('用上面的地址和密钥问服务端有哪些模型')}
        >
          {fetching ? t('正在拉取…') : pickable ? t('▾ 收起清单') : t('▾ 列出可用模型')}
        </button>
        {fetched && <span className="pv-fetch-state" role="status">{fetched}</span>}
        {pickable && (
          <div className="pv-picker">
            {pickable.length === 0 && <div className="pv-picker-note">{t('这个地址没给出模型列表')}</div>}
            {pickable.map((m) => {
              const added = models.some(x => x.id.trim() === m.id.trim());
              return (
                <button
                  key={m.id}
                  className={`pv-picker-row${added ? ' is-added' : ''}`}
                  disabled={added}
                  title={added ? '已经在目录里了' : '加进模型目录'}
                  onClick={() => addFromPicker(m)}
                >
                  <span className="pv-picker-id">{m.id}</span>
                  <span className="pv-picker-flag">{added ? '已加入' : '＋'}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {saveError && <div className="set-read-error" role="alert">{saveError}</div>}
      <div className="pv-form-actions">
        <button type="button" onClick={onCancel}>{t('取消')}</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
          {busy ? t('正在保存…') : t('保存')}
        </button>
      </div>
    </fieldset>
  );
}