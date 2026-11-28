import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DockNode, DockSplit, TabGroup, Workspace } from '../../shared/types';
import { isTabGroup } from '../../shared/types';
import { api } from '../core/api';
import { IconChat, IconClose, IconEmpty, IconPlus } from '../ui/icons';
import { statusClass, statusColor, statusLabel } from '../ui/status';
import { PanelSurface } from '../panel/PanelSurface';
import { FloatPanel } from '../panel/FloatPanel';
import type { DragState, Host } from './drag';
import { isNoop, sourcePanelId, willDetach } from './drag';
import { revealTab, scrollTabStrip } from './tab-strip';
import { useContextMenuPosition } from '../ui/context-menu-position';
import { createPortal } from 'react-dom';
import { t } from '../core/i18n';
import { closePanel, reopenRecentPanel, useCanReopenRecentPanel } from '../ui/panel-close-notice';
import { activateDockTab, markActivePanel } from '../ui/active-panel';
import { isFloatLocked, setFloatLocked } from '../panel/float-lock';

/**
 * 比例的两条硬边：8% / 92%。
 * **指针拖动与键盘步进共用这一套**（别再各写一份 0.08/0.92，改一处漏一处就分叉）。
 * 主进程 workspace.setRatio 里另有一份同样的钳制，那是最后一道；这里是界面侧那份。
 */
const MIN_RATIO = 0.08;
const MAX_RATIO = 0.92;
/** 键盘一次走多少：2 个百分点（指针是连续的，键盘只能一格一格） */
const STEP_RATIO = 0.02;
const clampRatio = (v: number) => Math.max(MIN_RATIO, Math.min(MAX_RATIO, v));

/**
 * 停靠树：主窗口和浮窗渲染的是同一个组件。
 *
 * 叶子是标签组（若干面板叠成标签），内部节点是切分（左右 / 上下）。
 * 分块怎么来的？不是点出来的，是拖出来的 —— 面板（或整个标签组）拖到另一块的边上松手，
 * 树里就多了个 split 节点。
 */
export interface DockProps {
  node: DockNode;
  ws: Workspace;
  host: Host;
  drag: DragState | null;
  onTabPointerDown: (panelId: string, tabId: string, e: React.PointerEvent) => void;
  /** 拖标签栏的空白处 = ？两种壳不一样，见 stripTitle */
  onStripPointerDown: (tabId: string, e: React.PointerEvent) => void;
  /** 双击标签栏空白处（如浮窗铺满全屏/还原） */
  onStripDoubleClick?: (tabId: string, e: React.MouseEvent) => void;
  /**
   * 标签栏空白处的拖动是干什么的 —— 两个壳不一样：
   *   主窗口：搬动整组标签（它上面还有一条真正的标题栏）
   *   浮窗：  移动这个窗口（浮窗没有标题栏，标签栏自己就是窗口的顶）
   */
  stripTitle?: string;
}

export function DockTree(props: DockProps) {
  return isTabGroup(props.node) ? (
    <TabsView {...props} node={props.node} />
  ) : (
    <SplitView {...props} node={props.node} />
  );
}

function SplitView({ node, ...rest }: DockProps & { node: DockSplit }) {
  const box = useRef<HTMLDivElement>(null);

  /**
   * 这一次拖动会话的收尾把手 —— 组件卸载（切布局、面板换壳、浮窗关了）时叫一次。
   *
   * 光靠 pointerup 收不住：触屏被系统手势打断（pointercancel）、指针捕获丢失、
   * 拖到一半切走窗口（blur）、组件被卸载 —— 这四条路径上 pointerup 一次都不会来。
   * 少收一次，`--split` 就定在拖动中途那个比例上、body 上的 is-resizing 也不撤，
   * 之后布局还按拖动时的比例排版，鼠标也一直是拖动光标。
   */
  const resizeCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanup.current?.(), []);

  /**
   * 拖分割线改比例。
   *
   * **这条路上一个 setState 都不发**：比例直接写到容器的 CSS 变量 `--split` 上，
   * 两个 `.dock-cell` 的 flex-grow 读它（见 dock.css）。为什么值得绕开 React：
   *
   *   · 老写法每动一下就 `setLive()` —— 把 SplitView 整个重渲染一遍，而这棵子树里
   *     住着无限画布和一条几百条消息的对话（画布那张脸在渲染里还要读一次布局算小地图）。
   *   · 更要命的是老写法每次移动**先读 getBoundingClientRect()、紧接着改样式**：
   *     读布局 → 写样式 → 再读，浏览器只能每帧强制同步重排一次（layout thrashing）。
   *   拖着分割线"电脑特别卡"，主因就是这两条。
   *
   * 现在每次移动只做两件事：算一个数、写一个变量。盒子尺寸**只在按下时量一次**
   * （容器自己不会在拖动中改大小），同一帧里多余的移动用 rAF 合并掉。
   */
  /**
   * 键盘调比例（分割线 Tab 停住后按方向键）。
   *
   * **必须跟指针拖动同一套钳制（0.08–0.92）**：aria-valuemin/max 报的就是 8/92，
   * 键盘要是能调到 0 或 1，两个 cell 会各自塌成一个像素，和报给读屏器的数也对不上。
   *
   * nudgeRatio 只做"算"，nudge 负责"算 + 落一次盘"。落盘走的是和拖动收尾
   * 完全相同的那一句 api.dock.setRatio，所以键盘和鼠标改出来的结果在存档里是同一种。
   */
  const nudgeRatio = Math.max(0.08, Math.min(0.92, Number(node.ratio) || 0.5));

  const nudge = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    // 左右并排（row）时，线的左右方向对应的就是第一格变宽/变窄
    const growKey = node.direction === 'row' ? 'ArrowLeft' : 'ArrowUp';
    const shrinkKey = node.direction === 'row' ? 'ArrowRight' : 'ArrowDown';
    let next = nudgeRatio;
    if (e.key === growKey) next = nudgeRatio - step;
    else if (e.key === shrinkKey) next = nudgeRatio + step;
    else if (e.key === 'Home') next = 0.08;
    else if (e.key === 'End') next = 0.92;
    else return;
    e.preventDefault();
    e.stopPropagation();
    const clamped = Math.max(0.08, Math.min(0.92, next));
    if (box.current) box.current.style.setProperty('--split', String(clamped));
    void api.dock.setRatio(node.id, clamped, rest.host.kind === 'floating' ? rest.host.windowId : undefined);
  };

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const boxEl = box.current;
    if (!boxEl) return;
    // 上一笔还没收就再来一回（几乎只有连点两下把手）：先把上一笔彻底收了
    resizeCleanup.current?.();
    const pointerId = e.pointerId;
    const startRatio = node.ratio;
    let finished = false;
    document.body.classList.add('is-resizing');

    const r = boxEl.getBoundingClientRect(); // 只量这一次
    const horizontal = node.direction === 'row';
    const span = horizontal ? r.width : r.height;
    const from = horizontal ? r.left : r.top;
    /** 落点 → 比例（0.08–0.92），跟老写法同一套钳制 */
    const at = (ev: { clientX: number; clientY: number }) =>
      span > 0 ? Math.max(0.08, Math.min(0.92, ((horizontal ? ev.clientX : ev.clientY) - from) / span)) : node.ratio;

    let raf = 0;
    let latest = node.ratio;
    /**
     * 这一次手势的收尾。**所有退出路径都走它**，而且它自己幂等（进来先看 finished）。
     *
     * 传了 ev = 正常松手（定在最终比例 + 落一次盘）。
     * 不传 = 取消 / 被中断 / 卸载：退回**按下时那个比例**，一个字都不写盘。
     *
     * 为什么取消要退回 node.ratio 而不是把变量抹掉：抹掉会让 `--split` 暂时缺失，
     * 两个 cell 各退成 flex-grow:1 闪一下；写回同值则 React 之后写不写都对得上。
     */
    const end = (ev: PointerEvent | null) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('lostpointercapture', lost, true);
      window.removeEventListener('blur', blur);
      if (resizeCleanup.current === onUnmount) resizeCleanup.current = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      document.body.classList.remove('is-resizing');
      const ratio = ev ? at(ev) : startRatio;
      boxEl.style.setProperty('--split', String(ratio));
      if (ev) void api.dock.setRatio(node.id, ratio, rest.host.kind === 'floating' ? rest.host.windowId : undefined);
    };
    const move = (ev: PointerEvent) => {
      // 只认**按下那一根针**：别的窗口 / 别的触点正在拖，不归这一段管
      if (ev.pointerId !== pointerId) return;
      latest = at(ev);
      // pointermove 比帧密得多，不合并就是白算几十次
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0;
          boxEl.style.setProperty('--split', String(latest));
        });
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end(ev);
    };
    /** 触屏被系统手势打断 / 指针被抢走 —— pointerup 不会来了，按取消收 */
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end(null);
    };
    /** 指针捕获丢了（含 window 没了、DOM 重排把元素挪走）→ 也按取消收 */
    const lost = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end(null);
    };
    /** 拖到一半切走窗口 / 失焦：pointerup 收不到，按取消收 */
    const blur = () => end(null);
    /** 卸载时走的这一份：只收尾，不碰别的（幂等靠 finished） */
    const onUnmount = () => end(null);

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    // lostpointercapture 不冒泡 —— 只有挂在捕获阶段才收得到
    window.addEventListener('lostpointercapture', lost, true);
    window.addEventListener('blur', blur);
    resizeCleanup.current = onUnmount;
  };

  return (
    <div
      className={`dock-split dock-${node.direction}`}
      ref={box}
      /* 比例由 CSS 变量下发（拖动中由上面那段直接改它，不走 React） */
      style={{ ['--split' as any]: String(node.ratio) }}
    >
      <div className="dock-cell">
        <DockTree {...rest} node={node.children[0]} />
      </div>
      {/*
       * 分割线两头都能调：指针拖（上面那一段），或者键盘（Tab 停到这儿 + 方向键）。
       * 键盘口径按 resizable separator 的标准接线：aria-valuemin/max/now 报的是
       * 百分数，aria-orientation 说的是**这条线自己怎么摆**（左右并排 = 竖直的一条）。
       */}
      <div
        className={`dock-gutter gutter-${node.direction}`}
        onPointerDown={startResize}
        role="separator"
        /* 只在焦点停在这一条上时才认方向键（见 nudge），离开就还给原来的主人 */
        tabIndex={0}
        aria-orientation={node.direction === 'row' ? 'vertical' : 'horizontal'}
        aria-label={t('停靠分割线')}
        aria-valuemin={8}
        aria-valuemax={92}
        aria-valuenow={Math.round(nudgeRatio * 100)}
        title={t('拖动或用方向键调整比例')}
        onKeyDown={nudge}
      />
      <div className="dock-cell">
        <DockTree {...rest} node={node.children[1]} />
      </div>
    </div>
  );
}

function TabsView({
  node,
  ws,
  host,
  drag,
  onTabPointerDown,
  onStripPointerDown,
  onStripDoubleClick,
  stripTitle,
}: DockProps & { node: TabGroup }) {
  const active = node.active ? ws.panels[node.active] : null;
  const canReopen = useCanReopenRecentPanel(ws.workspace);
  /**
   * 落到**自己这一块**上，而且这一落等于没落（见 isNoop）：不亮蓝边、也不画预览。
   * 会在自己那组里挪位置时亮一下边框，看着像"要并进哪儿"，可松手什么都不发生。
   */
  const hitTab = drag?.hit?.tabId ?? null;
  const noop = Boolean(drag && hitTab === node.id && isNoop(drag));
  const isTarget = Boolean(drag && !drag.outside && hitTab === node.id && !noop);
  /**
   * 落点就在**这一条标签栏**上 → 插到第几个位置（拖动中实时跟着左右走）。
   * 这一处不画框：要表示的是"插进它们中间"，所以由下面那个空位把标签挤开。
   */
  const isSourceGroup = Boolean(drag && drag.source.kind === 'tabs' && drag.source.tabId === node.id);
  const draggingPanelId = drag ? (sourcePanelId(drag.source) ?? null) : null;

  /**
   * 插槽位置：`index` 就是**面板数组下标**（drag.ts 量的是每个标签身上带的
   * `data-panel-idx`），和下面 map 出来的 i 是同一套坐标 —— 直接"插在第 i 格之前"。
   *
   * 以前这里差一层：drag.ts 数的是**看得见的标签**（候选坐标），这里画的却是数组下标。
   * 两组数只在"数组里每一格都真有一块面板"时才相等；一旦面板表里少了一格
   * （例如不留痕会话按规矩被丢弃、树里还留着它的 id），渲染会跳过那一格，
   * 后面每一格都往前挤 —— 于是插入线整段偏左、正好落在空格子上时干脆不画。
   * 用户看到的就是"前几个能用、中间没反应、越往后偏得越多"。
   *
   * 反过来，这里**不再把"落回原位"压成不画**：光标压在被拖那块标签的左右半边时
   * 照样有下标（就是它自己 / 紧邻的下一块），插入线画在它边上，等于"就停这儿"。
   * 以前压掉这两格的结果是一小片死区 —— 拖中间那几个标签时，它两侧怎么都不亮。
   */
  const insertAt = (() => {
    if (!drag || drag.outside || drag.source.kind === 'tabs' || !drag.hit || drag.hit.tabId !== node.id || drag.hit.mode !== 'tabs') {
      return null;
    }
    return drag.hit.index ?? node.panels.length;
  })();
  const lifting = Boolean(drag && isSourceGroup && willDetach(drag));
  /** 标签上右键出来的小菜单 —— 面板自己的操作就该在面板上，不该逼人去设置里找 */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const root = useRef<HTMLElement | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const selectedIndex = active ? node.panels.indexOf(active.id) : -1;
  useLayoutEffect(() => {
    const rail = strip.current;
    if (rail) revealTab(rail, rail.querySelector('.tab.is-on'));
  }, [active?.id, selectedIndex]);

  useEffect(() => {
    const rail = strip.current;
    if (!rail) return;
    const wheel = (event: WheelEvent) => scrollTabStrip(rail, event);
    const resize = new ResizeObserver(() => {
      const focused = rail.contains(document.activeElement) ? document.activeElement?.closest<HTMLElement>('.tab') : null;
      revealTab(rail, focused ?? rail.querySelector('.tab.is-on'));
    });
    resize.observe(rail);
    rail.addEventListener('wheel', wheel, { passive: false });
    return () => {
      resize.disconnect();
      rail.removeEventListener('wheel', wheel);
    };
  }, []);

  /**
   * 菜单里那条「解锁 / 锁定悬浮面板」的回执。
   *
   * 失败**不关菜单**：就地摆一行原因 + 「重试」，锁的显示态一个字不动
   * （那本来就是 store 里的 `float.locked`，这里绝不乐观改它 —— 见 panel/float-lock.ts）。
   * 关掉菜单就等于把"没解锁成功"瞒过去，用户会以为面板已经能拖了。
   */
  const [lockBusy, setLockBusy] = useState(false);
  const [lockFail, setLockFail] = useState<{ id: string; why: string } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useContextMenuPosition(menuRef, menu);
  /** 菜单是"从哪儿开出来的" —— 关掉时把焦点还回去，键盘用户不会掉到别处 */
  const menuReturn = useRef<HTMLElement | null>(null);

  /**
   * 开菜单 —— **三个入口共用这一个**：标签右键、锁着的便签上长按（触屏）、
   * 便签上 Shift+F10 / 菜单键 / Enter（键盘）。菜单只有一份，不许各开一套。
   *
   * 菜单挂在窗口 body 上，可以直接使用指针的视口坐标。
   */
  const openMenu = (id: string, clientX: number, clientY: number) => {
    menuReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setLockFail(null);
    setMenu({ id, x: clientX, y: clientY });
  };

  /** 关菜单：焦点能回去就还回去（原来那颗元素还在的话） */
  const closeMenu = () => {
    setMenu(null);
    setLockFail(null);
    setLockBusy(false);
    const back = menuReturn.current;
    menuReturn.current = null;
    if (back && document.contains(back)) back.focus({ preventScroll: true });
  };

  /** 打开之后焦点落进第一项：右键 / 长按 / 键盘三条入口进来的都一样，一格都不多走 */
  useEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const first = el?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    first?.focus({ preventScroll: true });
  }, [menu]);

  /** 菜单里那条改锁定的动作：**只认回执 + 回读真值**，成了才收菜单 */
  const applyLock = async (next: boolean) => {
    if (!menu || lockBusy) return;
    const id = menu.id;
    setLockBusy(true);
    setLockFail(null);
    const r = await setFloatLocked(id, next);
    setLockBusy(false);
    if (r.ok) closeMenu();
    else setLockFail({ id, why: r.why });
  };

  const hostKey = host.kind === 'main' ? 'main' : host.windowId;
  /** 挂在这一组区域上的挂件（把一块浮窗拖到面板正中就是它）：切标签、挪区域它都在 */
  const widgets = Object.values(ws.panels).filter((p) => p.float && p.float.host === hostKey && p.float.anchor === node.id);
  const newHere = () =>
    void api.panel.create(
      { kind: 'chat' },
      host.kind === 'main'
        ? { where: 'main', tabId: node.id, mode: 'center' }
        : { where: 'floating', windowId: host.windowId, tabId: node.id, mode: 'center' },
    );

  /**
   * 菜单所属的那块面板**是不是本组里的悬浮面板** —— 决定「解锁悬浮面板」这一项出不出现。
   *
   * 判据要两条都成立：它真有 `float`，而且它锚在**这一组**上。只有一条的话，
   * 从标签右键开菜单时会对着某个普通面板去改锁 —— 那是没有意义的一下。
   */
  const menuFloat = menu ? widgets.find((p) => p.id === menu.id) : undefined;

  /**
   * 左右方向键在同组标签之间挪**焦点**（把标签栏当一组 radio 用）。
   *
   * 只挪焦点、不激活：切换只认 Enter / 空格 / 单击。顺手把当前面板卸掉，
   * 带着草稿的那一块就没了 —— 那正是"仅移焦不卸载"这条要求的来由。
   *
   * **只在标题按钮自己的 onKeyDown 里调**。挂到 header / body / document 上，
   * 编辑器里的方向键就会被这里截走（那边拿它移光标）。
   */
  const focusSibling = (from: string, dir: 1 | -1) => {
    // 面板表里没有的 id 不参与（空格子不该抢焦点，见上面 insertAt 那段）
    const ids = node.panels.filter((pid) => ws.panels[pid]);
    if (ids.length < 2) return;
    const i = ids.indexOf(from);
    if (i < 0) return;
    const next = ids[(i + dir + ids.length) % ids.length];
    root.current?.querySelector<HTMLButtonElement>(`.tab[data-panel-id="${next}"] .tab-select`)?.focus({ preventScroll: true });
  };

  /** 等标签真正移除后接回原来的键盘焦点。等待期间若用户已转向别处，交回主动权。 */
  const closeAndFocus = async (id: string, title: string, button: HTMLButtonElement) => {
    const groupEl = root.current;
    const closingTab = button.closest('.tab');
    const hadFocus = closingTab?.contains(document.activeElement);
    const result = await closePanel(id, title);
    if (!result.ok || !hadFocus) return;

    const pick = (): HTMLElement | null => {
      if (!groupEl || !document.contains(groupEl)) {
        return document.querySelector<HTMLElement>('.tab.is-on .tab-select') ?? document.querySelector<HTMLElement>('.tab-add');
      }
      return groupEl.querySelector<HTMLElement>('.tab.is-on .tab-select') ?? groupEl.querySelector<HTMLElement>('.tab-add');
    };
    // 最多等 12 帧（约 0.2s）：够一次状态回传 + 重排，等不到就不强求
    const settle = (n: number) => {
      const active = document.activeElement;
      if (active !== document.body && active !== document.documentElement && !closingTab?.contains(active)) return;
      const el = closingTab?.isConnected ? null : pick();
      if (el) {
        el.focus({ preventScroll: true });
        return;
      }
      if (n <= 0) return;
      requestAnimationFrame(() => settle(n - 1));
    };
    settle(12);
  };

  return (
    <section
      className={`tabs-group${isTarget ? ' is-drop-target' : ''}${isSourceGroup ? ' is-dragging' : ''}${lifting ? ' is-lifting' : ''}`}
      data-tab-id={node.id}
      ref={root}
    >
      <header
        className="tabstrip"
        onPointerDown={(e) => {
          const t = e.target as HTMLElement;
          if (t.closest('.tabs, button')) return;
          onStripPointerDown(node.id, e);
        }}
        onDoubleClick={(e) => {
          const t = e.target as HTMLElement;
          if (t.closest('.tabs, button')) return;
          onStripDoubleClick?.(node.id, e);
        }}
        title={stripTitle ?? t('拖动空白处 = 搬动整组')}
      >
        {/*
         * `data-panel-count` / 每个标签上的 `data-panel-idx` 是给 drag.ts 量插入位置用的：
         * 它要的是**面板数组下标**，不是"第几个看得见的标签"。这两个数只在每一格都真
         * 有一块面板时才相等 —— 空格子（面板表里没有的 id）必须能被数出来，见 insertIndexAt。
         */}
        <div
          className="tabs"
          ref={strip}
          data-panel-count={node.panels.length}
          onFocusCapture={(event) => revealTab(event.currentTarget, (event.target as HTMLElement).closest('.tab'))}
        >
          {node.panels.map((id, i) => {
            const p = ws.panels[id];
            if (!p) return null;
            return (
              <React.Fragment key={id}>
                {insertAt === i && <span className="tab-slot" />}
              <div
                key={id}
                data-panel-id={id}
                data-panel-idx={i}
                className={`tab${node.active === id ? ' is-on' : ''}${draggingPanelId === id ? ' is-dragging' : ''}`}
                onPointerDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    void closePanel(id, p.title);
                    return;
                  }
                  onTabPointerDown(id, node.id, e);
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(id, e.clientX, e.clientY);
                }}
                title={t('拖动：换位置 / 出窗口变浮窗；中键关闭；右键更多')}
              >
                <button
                  type="button"
                  className="tab-select"
                  title={p.title}
                  /*
                   * 轮询式 tabindex：Tab 先落**当前**这一枚，同组其余标签靠左右方向键走过去
                   * —— 不是 Tab 一颗一颗把这个标签栏走一遍。读屏侧靠 aria-pressed 报选中。
                   */
                  tabIndex={node.active === id ? 0 : -1}
                  aria-pressed={node.active === id}
                  onClick={(e) => {
                    // 指针单击由拖动手势结束时处理。原生键盘和辅助技术点击直接切换。
                    if (e.detail !== 0) return;
                    if (node.active === id) markActivePanel(id, hostKey);
                    else void activateDockTab(id);
                  }}
                  onKeyDown={(e) => {
                    /*
                     * **只认落在标题按钮自己身上的键**（挂到 header / document 上会把编辑器
                     * 的方向键截走）。方向键与 Enter/空格一律 stopPropagation 出去。
                     */
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                      e.preventDefault();
                      e.stopPropagation();
                      focusSibling(id, e.key === 'ArrowLeft' ? -1 : 1);
                      return;
                    }
                    // Enter / 空格走原生按钮激活（即上面 onClick 的 detail===0 那一支）：
                    // 这里**不** preventDefault，否则原生激活也被一起掐掉；只拦冒泡。
                    if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
                  }}
                  onKeyUp={(e) => {
                    // 空格是在 keyup 上激活的，最后这一下也别让全局快捷键看见
                    if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
                  }}
                >
                  <span
                    className={`tab-dot ${statusClass(p)}`}
                    style={{ background: statusColor(p), color: statusColor(p) }}
                    title={statusLabel(p)}
                  />
                  <span className="tab-title">{p.title}</span>
                </button>
                {p.kind !== 'chat' && (
                  <button
                    tabIndex={node.active === id ? 0 : -1}
                    className={`tab-chat${p.look.showChat ? ' is-on' : ''}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() =>
                      void api.panel.patch(id, { look: { ...p.look, showChat: !p.look.showChat } })
                    }
                    title={p.look.showChat ? t('关掉对话') : t('和它对话')}
                  >
                    <IconChat />
                  </button>
                )}
                <button
                  className="tab-x"
                  tabIndex={node.active === id ? 0 : -1}
                  /*
                   * 读屏要能读出"关的是哪一块" —— 一组里 N 个「关闭面板」按钮，
                   * 光这个名字分不出目标。格式固定为「关闭面板：<面板名>」。
                   */
                  aria-label={`${t('关闭面板')}: ${p.title}`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    if (e.button === 0 && node.active !== id) e.preventDefault();
                  }}
                  onClick={(e) => void closeAndFocus(id, p.title, e.currentTarget)}
                  title={t('关闭面板')}
                >
                  <IconClose />
                </button>
              </div>
              </React.Fragment>
            );
          })}
          {insertAt != null && insertAt >= node.panels.length && <span className="tab-slot" />}
        </div>
        <button className="tab-add" onPointerDown={(e) => e.stopPropagation()} onClick={newHere} title={t('在这一组里新建面板')}>
          <IconPlus />
        </button>
      </header>

      <div className="tabs-body">
        {active ? (
          <PanelSurface key={active.id} panel={active} hostKey={host.kind === 'main' ? 'main' : host.windowId} />
        ) : (
          <div className="group-empty">
            <span className="empty-icon">
              <IconEmpty />
            </span>
            <div className="empty-title">{t('这里是空的')}</div>
            <div className="empty-note">{t('新建一个面板，或者把别处的标签拖过来')}</div>
            <button className="primary" onClick={newHere}>
              {t('新建面板')}
            </button>
            {canReopen && (
              <button
                type="button"
                onClick={() => void reopenRecentPanel()}
                style={{ maxWidth: '100%', whiteSpace: 'normal' }}
                title={t('重新打开最近关闭的面板（Ctrl/⌘+Shift+T）')}
                aria-keyshortcuts="Control+Shift+T Meta+Shift+T"
              >
                {t('重新打开最近关闭的面板')}
              </button>
            )}
          </div>
        )}
      </div>

      {/*
       * 挂件画在这一组里面。默认锁着（见 FloatPanel）—— 摆好之后它就只是一块内容，
       * 鼠标贴上去才露出一个小锁；解开才能拖、改大小、解除。
       *
       * `onOpenMenu` 给的是**同一个面板管理菜单**（下面那一个）：锁着的便签上没有任何
       * 控件，键盘（Shift+F10 / Enter）与触屏（长按）全靠它进这个菜单。
       */}
      {widgets.map((p) => (
        <FloatPanel key={p.id} panel={p} hostKey={hostKey} onOpenMenu={openMenu} />
      ))}

      {menu && createPortal(
        <>
          <div
            className="ctx-mask"
            onClick={closeMenu}
            onContextMenu={(e) => {
              e.preventDefault();
              closeMenu();
            }}
          />
          <div
            className="ctx-menu"
            ref={menuRef}
            role="menu"
            aria-label={t('面板管理')}
            onKeyDown={(e) => {
              // Esc 收菜单（焦点回到开菜单那一处，见 closeMenu）
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeMenu();
                return;
              }
              // 上下方向键在菜单项之间走 —— 键盘用户不必知道要按多少次 Tab
              const el = menuRef.current;
              if (!el || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
              const items = Array.from(el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
              if (!items.length) return;
              const i = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = e.key === 'ArrowDown' ? (i + 1 + items.length) % items.length : (i - 1 + items.length) % items.length;
              e.preventDefault();
              e.stopPropagation();
              items[i < 0 && e.key === 'ArrowUp' ? items.length - 1 : next].focus();
            }}
          >
            {/*
             * 「解锁 / 锁定悬浮面板」—— **只对悬浮面板出现**（菜单所属的那块 id 必须真有 float，
             * 而且锚在这一组里）。按 id 定位，一次只动这一块：相邻面板的锁一个字不碰。
             *
             * 动作是异步的，所以只认回执 + 回读真值（见 panel/float-lock.ts）：
             * 没成就把原因摆在这一格里，菜单不收、锁的显示态不动。
             */}
            {menuFloat && (
              <button
                className={lockFail && lockFail.id === menu.id ? 'is-danger' : undefined}
                disabled={lockBusy || !menuFloat}
                /* 按下去的是**目标态**：锁着 → 解开（false）；解开着 → 锁上（true） */
                onClick={() => void applyLock(!isFloatLocked(menuFloat))}
                title={t('只改这一块面板的锁；相邻面板不受影响')}
              >
                {lockBusy
                  ? t('正在写入…')
                  : isFloatLocked(menuFloat)
                    ? t('解锁悬浮面板')
                    : t('锁定悬浮面板')}
              </button>
            )}
            {lockFail && lockFail.id === menu.id && menuFloat && (
              <div className="ctx-menu-err" role="alert">
                {/* 就地报原因，不另开浮层：菜单一点就关，弹层里的字没人看得到 */}
                <span className="ctx-menu-err-text">{t('没有改动：{why}', { why: lockFail.why })}</span>
                <button className="ctx-menu-retry" onClick={() => void applyLock(!isFloatLocked(menuFloat))}>
                  {t('重试')}
                </button>
              </div>
            )}
            <button
              disabled={ws.panels[menu.id]?.privacy === true}
              onClick={() => {
                void api.components.declare(menu.id, '');
                closeMenu();
              }}
              title={t('永久保存这块面板')}
            >
              {t('存成组件')}
            </button>
            <button
              onClick={() => {
                /*
                 * 「关闭其他」**必须分类型**：不留痕会话在 store.closePanel 里那条
                 * `p.privacy` 分支是**全函数最前面的一道门** —— 当场 delete + purgePanelData，
                 * 不进 closed/ 归档、不进历史，关了就一点都找不回来（和"关普通面板"不是一个后果）。
                 * 所以这里先分区，默认把不留痕的留下来。
                 *
                 * 判据只认主进程真值 `Panel.privacy`：骨架（store 的 toSkeleton，只削
                 * chat/compact/revisions/redoRevisions 这几个正文字段）会把它带到渲染层。
                 * **不许**改读标签样式 / 标题 / 别的推断 —— 那些都不是主进程真正要走哪条分支。
                 */
                // 面板表里没有的 id（空格子）不参与：关它什么都不发生，只白弹一次框
                const targets = node.panels.filter((pid) => pid !== menu.id && ws.panels[pid]);
                const privacy = targets.filter((pid) => ws.panels[pid]?.privacy === true);
                const normal = targets.filter((pid) => ws.panels[pid]?.privacy !== true);
                closeMenu();
                /*
                 * 没有不留痕会话 → **保持原样**：并发逐项关闭，不弹任何框
                 * （只有普通面板时别多一道常态确认，那是纯损耗）。
                 */
                if (!privacy.length) {
                  for (const pid of normal) void closePanel(pid, ws.panels[pid]?.title);
                  return;
                }
                // 不留痕会话的标题和内容都不进入确认框。
                const go = window.confirm(
                  t('将关闭 {n} 块面板，其中 {k} 块是不留痕会话。', { n: targets.length, k: privacy.length }) +
                    '\n\n' +
                    t('不留痕会话关掉就当场销毁：不进历史、不进归档，找不回来。') +
                    '\n\n' +
                    t('确认 → 全部关闭（普通 {n} 块 + 不留痕 {k} 块）；取消 → 一块都不关。', {
                      n: normal.length,
                      k: privacy.length,
                    }),
                );
                if (!go) return;
                void (async () => {
                  /*
                   * 先普通、后不留痕：中途卡住时，还可能活着的正是那几块「关掉就没」的。
                   * 回执不吞：closePanel 自己会把失败原因摆到界面上，这里只负责**一次失败就停手**
                   * —— 半失败状态下别继续往不可恢复的那一头推。
                   *
                   * 串行 await（不是并发 Promise.all）：一次改一次状态，后面的回执照前面的结果走。
                   */
                  for (const pid of [...normal, ...privacy]) {
                    const r = await closePanel(pid, ws.panels[pid]?.title);
                    if (r && r.ok === false) break;
                  }
                })();
              }}
              title={t('关掉本组其它标签；不留痕会话默认保留，除非你确认销毁')}
            >
              {t('关闭其他')}
            </button>
            {!menuFloat && (
              <button
                type="button"
                disabled={!canReopen}
                onClick={() => {
                  closeMenu();
                  void reopenRecentPanel();
                }}
                title={t('重新打开最近关闭的面板（Ctrl/⌘+Shift+T）')}
                aria-keyshortcuts="Control+Shift+T Meta+Shift+T"
              >
                {t('重新打开最近关闭的面板')}
              </button>
            )}
            <button
              onClick={() => {
                void closePanel(menu.id, ws.panels[menu.id]?.title);
                closeMenu();
              }}
              title={t('关闭')}
            >
              {t('关闭')}
            </button>
          </div>
        </>,
        document.body,
      )}
    </section>
  );
}
