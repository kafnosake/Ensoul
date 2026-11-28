import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type ComponentRef } from '../../shared/types';
import { api, type Workspace } from '../core/api';
import { panelType } from '../panel/registry';
import { IconMoreH } from '../ui/icons';
import { AnchoredPopover } from '../ui/popover';
import { t } from '../core/i18n';
import { closePanel } from '../ui/panel-close-notice';

/** 组件挂在哪种面板上 —— 显示注册过的类型名（内置和插件都算），认不出来才退回 kind */
const kindName = (kind: string) => panelType(kind)?.label || kind;

/**
 * 把一块「本来不可聚焦」的容器临时送进焦点 —— 用完立刻摘掉 tabindex。
 *
 * 为什么要绕这一手：焦点**绝不许落到 body**，可「组件栏本身」「刚开出来的面板」这两处
 * 都不是天然可聚焦的元素，直接 `focus()` 等于什么都没做（元素拿不到焦点，
 * `activeElement` 退成 body）。所以借 `tabIndex=-1` 走一次，失焦就还回去，
 * 免得它从此在 Tab 顺序里白占一格。
 */
const focusTransient = (el: HTMLElement | null | undefined): boolean => {
  if (!el || !el.isConnected) return false;
  const added = !el.hasAttribute('tabindex');
  if (added) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
  if (added) {
    const undo = () => el.removeAttribute('tabindex');
    el.addEventListener('blur', undo, { once: true });
  }
  return document.activeElement === el;
};

/**
 * 面板切成功之后把焦点送过去。
 *
 * 先找它在停靠标签栏上的那一格（真按钮：天然可聚焦、也不抢面板里的输入焦点）；
 * 那格不在本窗（面板开在浮窗/别的窗口）时才退到面板本体上。
 */
const focusPanelView = (panelId: string | null | undefined): boolean => {
  if (!panelId) return false;
  const sel = CSS.escape(panelId);
  const tab = document.querySelector<HTMLElement>(`.tab[data-panel-id="${sel}"] .tab-select`);
  if (tab && tab.getClientRects().length > 0) {
    tab.focus({ preventScroll: true });
    return true;
  }
  return focusTransient(document.querySelector<HTMLElement>(`.panel-surface[data-panel-id="${sel}"]`));
};

/** 「»」溢出菜单宿主的固定 id —— 触发键的 aria-controls 指它（菜单 portal 到 body，两处只能靠 id 关联） */
const MORE_MENU_ID = 'cmpfav-more-menu';

/** 等一拍再找 —— 面板是主进程广播之后才挂进布局的，紧接着 focus() 会扑空 */
const nextTick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * 组件区 —— 就长在主窗口菜单栏里（顶栏中间那一段），不另起一行。
 *
 * 条目是**持久入口**（快捷方式），只列**收进收纳区的**（`pinned`）——
 * 存为组件（声明）只让它在 设置 → 组件 里落户，**不占条上这一格**；
 * 收的是**面板本身**，不是"这种做法"：
 *   · 把面板拖到这一段上松手 → 整个面板（对话、草稿、状态）收进 `components/<id>.json`，
 *     布局里它就消失了（判定在 MainShell 里，这里只负责接住）
 *   · 点一下名字 → **打开那个面板**（同一个 id、同一段对话，不是复制一个）；
 *     已经开着就只是切过去，条目**不会**因此消失
 *   · **中键点一下名字 → 把那个面板收回去**（跟标签页中键关闭同一条路：面板从布局里收起、回组件库或历史会话），
 *     收的是面板本身，**这一格入口照旧留在条上**（`pinned` 不动），再左键点一下就又展开
 *   · 按住名字往外拖 → 拖到哪块区域的中间/边上松手，就在那儿打开（开着就是挪过去）
 *   · 面板开着时这个名字点亮 —— 跟任务栏一个道理，点它 = 切过去
 *   · 随顶栏宽度自适应容纳，放不下的自动收进右边的「»」下拉
 *
 * 条上**没有删除键**，也没有"释放"键：删除和释放都只在 设置 → 组件 里手动做
 * （释放 = 从条上撤下来，本体一个字符不丢），软件不会自己清掉任何一条入口。
 * 条上只画名字：本体可能带着十几万字的对话，不进广播 ——
 * 打开时主进程按 id 去 `components/<id>.json` 取，跟"历史会话"一个套路。
 */
export function ComponentBar({
  ws,
  barRef,
  onBar,
  active,
  barIndex,
  draggingComponentId,
  onGrab,
}: {
  ws: Workspace | null;
  /** 拖动时要拿这个矩形判"松手是不是落在收纳区上"，所以得挂到主窗口那层 */
  barRef: React.RefObject<HTMLDivElement>;
  /** 这一拖正落在这条上 —— 松手就收起来 */
  onBar: boolean;
  /** 正在拖东西：条要显形，不然看不出这儿是个落点 */
  active: boolean;
  /** 落点插在第几个组件 */
  barIndex?: number;
  /** 正在拖拽的收纳区组件 id */
  draggingComponentId?: string | null;
  /** 按住名字往外拖 —— 交给主窗口那套落点判定，松手时就把那个面板放回那儿 */
  onGrab: (componentId: string, name: string, e: React.PointerEvent) => void;
}) {
  const [open, setOpen] = useState(false);
  /**
   * 这次展开是不是键盘按开的 —— 只有那种才把焦点送进菜单。
   *
   * 鼠标点开时焦点本来就在触发键上，硬拽进菜单会把"再点一下就收起"的手感弄坏；
   * 键盘按开时浮层 portal 在 body 上、跟顶栏不在一段 DOM，焦点不跟进去，
   * 下一个 Tab 会先穿过整片工作区。
   */
  const [kbOpen, setKbOpen] = useState(false);
  /** 焦点此刻是不是在「触发键 / 溢出菜单」这一对里 —— 触发键被整个摘掉时靠它决定要不要接住焦点 */
  const barFocusRef = useRef(false);
  /** 条上只画**钉住的** —— 声明过但没收进收纳区的，只在 设置 → 组件 里躺着 */
  const items: ComponentRef[] = (ws?.componentRefs ?? []).filter((c) => c.pinned);
  /**
   * 条目的**内容指纹** —— 只有这几个字段变了，才该重测宽度、重做位移动画。
   *
   * 主进程广播很勤（面板被更新、状态部件每 1~2 秒刷一次），但那些都**不改收纳区条目**。
   * 若直接拿 items（每轮渲染都是新数组引用）当依赖，每次广播都会重跑一遍测量与 FLIP，
   * 顶栏宽度一旦卡在临界值上，条目就会在「平铺」与「»」下拉之间来回横跳 —— 这就是"老是跳"的来源。
   */
  const itemsKey = items.map((c) => `${c.id}:${c.name}:${c.pinned ? 1 : 0}`).join('|');
  const itemsRef = useRef(items);
  itemsRef.current = items;
  /** 这些入口里哪些面板此刻开着 —— 开着的名字要点亮（跟任务栏一个道理） */
  const live = new Set(Object.keys(ws?.panels ?? {}));

  const slotRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  /** 「»」那颗按钮 —— 下拉菜单要贴着它定位（菜单挂到 body 上，见下面的注释） */
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const [maxFit, setMaxFit] = useState<number>(items.length);

  /** 动态测量顶栏剩余宽度，计算最多能平铺摆几个，放不下的进下拉 */
  const updateFit = useCallback(() => {
    const list = itemsRef.current;
    const slot = slotRef.current;
    const measure = measureRef.current;
    if (!slot || !measure || list.length === 0) {
      setMaxFit(list.length);
      return;
    }

    // 可用宽度：slot 宽度减去 .cmpfav 自身左右 padding（6px * 2 = 12px）
    const availWidth = slot.clientWidth - 12;
    if (availWidth <= 0) return;

    const children = Array.from(measure.children) as HTMLElement[];
    const itemEls = children.slice(0, list.length);
    const moreEl = children[list.length];
    const moreWidth = (moreEl?.offsetWidth || 24) + 4; // 更多按钮宽度 + gap

    const gap = 4;
    let totalAllWidth = 0;
    const itemWidths: number[] = [];

    for (let i = 0; i < itemEls.length; i++) {
      const w = itemEls[i].offsetWidth;
      itemWidths.push(w);
      totalAllWidth += w + (i > 0 ? gap : 0);
    }

    // 全量能放下，不需要「»」更多按钮
    if (totalAllWidth <= availWidth) {
      setMaxFit(list.length);
      return;
    }

    // 放不下，给「»」更多按钮预留宽度后计算能放几个
    const targetWidth = availWidth - moreWidth;
    let currentWidth = 0;
    let count = 0;

    for (let i = 0; i < itemWidths.length; i++) {
      const next = currentWidth + (count > 0 ? gap : 0) + itemWidths[i];
      if (next <= targetWidth) {
        currentWidth = next;
        count++;
      } else {
        break;
      }
    }

    /*
     * 迟滞（上下沿分开）：减少一格是"确实放不下"，照做；
     * 但要**增**一格时必须有 8px 余量才肯动 —— 顶栏右侧的状态部件是活的（每 1~2 秒刷新），
     * slot 宽度会在零点几像素上抖，没有余量就会一直横跳。
     */
    setMaxFit((prev) => {
      if (count === prev) return prev;
      if (count > prev && currentWidth + 8 > targetWidth) return prev;
      return count;
    });
  }, [itemsKey]);

  useLayoutEffect(() => {
    updateFit();
  }, [updateFit]);

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const ro = new ResizeObserver(() => {
      updateFit();
    });
    ro.observe(slot);
    return () => ro.disconnect();
  }, [updateFit]);

  const shown = items.slice(0, maxFit);
  const hidden = items.slice(maxFit);

  // FLIP 丝滑过渡动画：当收纳区组件顺序改变被挤过去时，平滑位移过渡
  const prevCmpRects = useRef<Map<string, DOMRect>>(new Map());
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const itemEls = Array.from(bar.querySelectorAll<HTMLElement>('.cmpfav-item[data-cmp-id]'));
    const prev = prevCmpRects.current;

    itemEls.forEach((el) => {
      const id = el.getAttribute('data-cmp-id');
      if (!id) return;
      const newRect = el.getBoundingClientRect();
      const oldRect = prev.get(id);
      if (oldRect) {
        const dx = oldRect.left - newRect.left;
        if (Math.abs(dx) > 1 && !el.classList.contains('is-dragging')) {
          el.style.transform = `translateX(${dx}px)`;
          el.style.transition = 'none';
          requestAnimationFrame(() => {
            el.style.transition = 'transform 200ms cubic-bezier(0.2, 0, 0, 1)';
            el.style.transform = '';
          });
        }
      }
    });

    const nextMap = new Map<string, DOMRect>();
    itemEls.forEach((el) => {
      const id = el.getAttribute('data-cmp-id');
      if (id) nextMap.set(id, el.getBoundingClientRect());
    });
    prevCmpRects.current = nextMap;
    // 依赖条目指纹而不是 items：广播更新面板内容时不该重做位移动画
  }, [itemsKey]);

  const selfShownIndex = draggingComponentId ? shown.findIndex((c) => c.id === draggingComponentId) : -1;
  const isSameBarDrag = selfShownIndex >= 0;
  const insertAt = (() => {
    if (!onBar || typeof barIndex !== 'number') return null;
    if (isSameBarDrag) {
      if (barIndex === selfShownIndex) return null;
      return barIndex < selfShownIndex ? barIndex : barIndex + 1;
    }
    return barIndex;
  })();

  // 下拉收着的时候条目被删到不溢出了，菜单不该留在那儿
  /**
   * 焦点此刻在不在「触发键 / 溢出菜单」这一对里 —— 盯真实的 `focusin`，不猜。
   * 触发键被整个摘掉时（见下一条 effect），靠它判断这次失焦是不是我们弄丢的。
   */
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      const menu = document.getElementById(MORE_MENU_ID);
      barFocusRef.current = !!(moreBtnRef.current?.contains(t) || (menu && menu.contains(t)));
    };
    window.addEventListener('focusin', onFocusIn, true);
    return () => window.removeEventListener('focusin', onFocusIn, true);
  }, []);

  /**
   * 溢出项被删光、或窗口突然变宽到「»」这一枚都不用挂 → 触发键连同菜单一起从 DOM 里走掉。
   *
   * 元素一被摘掉，`activeElement` 当场退成 body，键盘用户就这么"掉到背景里"了。
   * 所以在 layout 阶段补一手：送给一颗**还看得见**的组件项；一个都没剩才落到组件栏本体上。
   * 判据用 `barFocusRef`（真实 focusin 记下来的），而不是"我以为焦点在哪儿"。
   */
  useLayoutEffect(() => {
    if (hidden.length > 0) return;
    const lost = document.activeElement === document.body || document.activeElement === null;
    const wasInPair = barFocusRef.current;
    setOpen(false);
    setKbOpen(false);
    if (!wasInPair || !lost) return;
    barFocusRef.current = false;
    const item = barRef.current?.querySelector<HTMLElement>('.cmpfav-item .cmpfav-name');
    if (item && item.getClientRects().length > 0) item.focus({ preventScroll: true });
    else focusTransient(barRef.current);
  }, [hidden.length]);

  /** 打开那个面板（开着就切过去）—— 入口不消费，这条还在 */
  const openItem = async (id: string, moveFocus = false) => {
    /*
     * `moveFocus` 只给**菜单项**那条路径用（键盘用户选中一条之后焦点得跟着面板走）。
     *
     * 顺序有讲究：先等回执、再落焦点、**最后才收菜单**。原来是一进来就 `setOpen(false)`：
     * 那一收把菜单连同正在聚焦的那颗条目一起从 DOM 里摘掉，`activeElement` 当场退成 body —
     * 开失败时人就这么"掉到背景里"了。回执失败 → 菜单原样留着、焦点不动；
     * 回执成功 → 先把焦点送到那块面板，再收菜单，中间不经过 body。
     */
    if (!moveFocus) {
      // 条上那颗按钮（鼠标点的）：跟原来一样，先收菜单再开，不等回执
      setOpen(false);
      void api.components.create(id);
      return null;
    }
    const opened = await api.components.create(id);
    if (!opened) return null;
    // 面板是主进程广播之后才挂进布局的，等一拍再找
    await nextTick();
    if (!focusPanelView(opened)) {
      // 那块面板开在别的窗口（本窗没有它的标签）时走到这里 —— 交给触发键，别掉到 body
      const btn = moreBtnRef.current;
      if (btn && btn.getClientRects().length > 0) btn.focus({ preventScroll: true });
      else focusTransient(barRef.current);
    }
    setOpen(false);
    setKbOpen(false);
    return opened;
  };

  /**
   * 中键 = 把那个面板**收回去**（关掉它，跟标签页上那个「×」/中键同一条路）。
   *
   * 收的是面板本身，不是这一格入口：条目照样留在条上、`pinned` 不动，
   * 再左键点一下就又展开（同一段对话接着往下走）。
   * 关掉不是删 —— 声明过的面板回组件库，没声明的进历史会话，都捞得回来。
   */
  const closeItem = (id: string) => {
    setOpen(false);
    void closePanel(id);
  };

  /**
   * 按住 = 拖出去，点一下 = 在这儿开一个。
   * 拖动松手后浏览器还会补一个 click，那一下不能算"点" ——
   * 否则拖一次会开两个面板（一个在原处、一个在落点）。
   * 判据就是指针位移：离按下时差得远，就说明刚才是拖着走的。
   */
  const down = useRef<{ x: number; y: number } | null>(null);
  const grabItem = (c: ComponentRef) => (e: React.PointerEvent) => {
    // 中键 = 收回那个面板，不当拖拽起点（拖拽只认左键）
    if (e.button === 1) {
      e.preventDefault();
      e.stopPropagation();
      closeItem(c.id);
      return;
    }
    if (e.button !== 0) return;
    down.current = { x: e.clientX, y: e.clientY };
    onGrab(c.id, c.name, e);
  };
  const clickItem = (c: ComponentRef) => (e: React.MouseEvent) => {
    const d = down.current;
    down.current = null;
    if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) return;
    void openItem(c.id);
  };
  /**
   * 菜单项的选择路径 —— 跟 clickItem 同一套位移判据（拖出去的那一下不算点），
   * 差别只在成功之后**把焦点送到那块面板**（键盘用户选中一条后不能掉在原地）。
   */
  const clickMenuItem = (c: ComponentRef) => (e: React.MouseEvent) => {
    const d = down.current;
    down.current = null;
    if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) return;
    void openItem(c.id, true);
  };

  /**
   * 从下拉里把面板往外拖：真动起来了才收菜单。
   *
   * 按下就收是不行的 —— 那一收把这颗按钮从 DOM 里摘掉，松手时浏览器派出的 `click`
   * 落到一棵已经没有它的树上，于是"点一下打开"彻底失效（用户看到的就是点了没反应）。
   * 这里只在**位移过 6px**（= 确实在拖，不是点）时收起菜单，让出屏幕去放落点预览。
   */
  const watchDragClose = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const onMove = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) <= 6) return;
      stop();
      setOpen(false);
    };
    const stop = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
  };

  /**
   * 开合「»」下拉。
   *
   * `byKeyboard` 只决定**焦点要不要跟进菜单**：键盘按开（Enter / Space，原生 click 的
   * `detail === 0`）必须跟进 —— 菜单 portal 在 body 上，不跟进的话下一个 Tab 会先穿过
   * 整片工作区；鼠标点开时焦点本来就在触发键上，跟进去反而把"再点一下收起"的手感弄坏。
   */
  const toggleMore = (byKeyboard: boolean) => {
    const next = !open;
    setKbOpen(next && byKeyboard);
    setOpen(next);
  };

  /** 菜单里那一列**真占着位置**的条目（键盘导航的落点就从这份清单里取） */
  const menuItemsIn = (menu: HTMLElement | null): HTMLElement[] =>
    Array.from(menu?.querySelectorAll<HTMLElement>('.cmpfav-menu-item') ?? []).filter(
      (el) => el.getClientRects().length > 0,
    );

  /**
   * 菜单里的键盘：上下箭头 / Home / End 在条目之间走，Tab 从两端走出去时**先回应用里**。
   *
   * **不锁全页 Tab** —— 这是非模态浮层，Tab 照旧是 Tab；但这一列挂在 body 末尾，
   * 从最后一项再按 Tab 浏览器很可能把焦点甩到文档末尾（等于掉到背景里），
   * 所以在两端各接一手：关掉菜单、把焦点交回触发键 / 一颗还看得见的组件项。
   * Enter / Space 不用管：条目是原生 button，浏览器自己就派 click。
   * Escape 由 AnchoredPopover 那一层的 window 监听统一收（并负责把焦点还给触发键）。
   */
  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      const list = menuItemsIn(e.currentTarget);
      const at = list.indexOf(document.activeElement as HTMLElement);
      const last = list.length - 1;
      if (at < 0) return;
      if ((e.shiftKey && at === 0) || (!e.shiftKey && at === last)) {
        e.preventDefault();
        setOpen(false);
        setKbOpen(false);
        const btn = moreBtnRef.current;
        if (btn && btn.getClientRects().length > 0) btn.focus({ preventScroll: true });
        else {
          const item = barRef.current?.querySelector<HTMLElement>('.cmpfav-item .cmpfav-name');
          if (item && item.getClientRects().length > 0) item.focus({ preventScroll: true });
          else focusTransient(barRef.current);
        }
      }
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const list = menuItemsIn(e.currentTarget);
    if (!list.length) return;
    e.preventDefault();
    const at = list.indexOf(document.activeElement as HTMLElement);
    let i = at < 0 ? 0 : at;
    if (e.key === 'ArrowDown') i = (i + 1) % list.length;
    else if (e.key === 'ArrowUp') i = (i - 1 + list.length) % list.length;
    else if (e.key === 'End') i = list.length - 1;
    else i = 0;
    list[i].focus({ preventScroll: true });
  };

  return (
    <div ref={slotRef} className="cmpfav-slot">
      <div
        ref={barRef}
        className={`cmpfav${onBar ? ' is-drop' : ''}${active ? ' is-active' : ''}`}
        title={t('收纳区：收进来的面板都挂在这儿 —— 关不关都在；点名字打开那个面板（开着就切过去）。把面板拖到这一段上就是把它收进来。释放/删除在 设置 → 组件')}
      >
        {items.length === 0 && (
          <span className="cmpfav-empty">
            {onBar ? t('松开 → 收进收纳区') : active ? t('拖到这儿 → 收进收纳区') : t('收进来的面板都在这儿；把面板拖进来就行了')}
          </span>
        )}

        {shown.map((c, i) => (
          <React.Fragment key={c.id}>
            {insertAt === i && <span className="cmpfav-drop-slot" />}
            <div
              className={`cmpfav-item${draggingComponentId === c.id ? ' is-dragging' : ''}`}
              data-cmp-id={c.id}
              onAuxClick={(e) => {
                // 中键（按下已经在按钮上处理了）：掐掉浏览器的默认中键动作
                if (e.button === 1) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
            >
              <button
                className={`cmpfav-name${live.has(c.id) ? ' is-on' : ''}`}
                onPointerDown={grabItem(c)}
                onClick={clickItem(c)}
                onContextMenu={(e) => e.preventDefault()}
                title={`${kindName(c.kind)} · ${Math.round(c.bytes / 1024)} KB · ${
                  live.has(c.id)
                    ? t('这个面板开着 —— 点一下切过去，中键把它收回去（条目留着）；按住拖到布局里就是把它挪过去')
                    : t('点一下打开这个面板（同一段对话接着往下走）；按住拖到布局里，松在哪儿就开在哪儿')
                }`}
              >
                {t(c.name)}
              </button>
            </div>
          </React.Fragment>
        ))}
        {insertAt != null && insertAt >= shown.length && <span className="cmpfav-drop-slot" />}

        {hidden.length > 0 && (
          <div className="cmpfav-more">
            <button
              ref={moreBtnRef}
              className={`cmpfav-more-btn${open ? ' is-on' : ''}`}
              /*
               * 键盘按开的 Enter/Space 走的是"click 但 detail 为 0"这条原生路径（button 自带），
               * 所以只在这里分岔，不另写 keydown —— 两处都写会重复开合一次。
               */
              onClick={(e) => toggleMore(e.detail === 0)}
              /*
               * 读屏要能报出"展开没展开"：aria-expanded 跟着 open；
               * aria-controls 只能给 id —— 菜单 portal 到 body，两棵 DOM 之间没有别的关联手段；
               * aria-haspopup 按实际语义：里面是一列可选的条目，走的就是键盘菜单那一套（见 onMenuKeyDown）。
               * 名字沿用已经翻好的那句 title，不再新造词典条目。
               */
              aria-haspopup="menu"
              aria-expanded={open}
              aria-controls={MORE_MENU_ID}
              aria-label={t('还有 {n} 个收着的面板', { n: hidden.length })}
              title={t('还有 {n} 个收着的面板', { n: hidden.length })}
            >
              <IconMoreH />
            </button>
            {/*
             * 菜单**必须挂到 body**，不能就地 absolute：
             * 这一条自己带 `overflow: hidden`（放不下的名字要收起来），而菜单落点在
             * 30px 高的顶栏底边之外 —— 就地渲染会被裁得只剩零点几像素，点上去看着就是"没反应"。
             * 也让遮罩不再被同一条裁掉（旧的就地遮罩其实只盖住了 30px 那一条）。
             */}
            {open && (
              <AnchoredPopover
                anchor={moreBtnRef}
                className="cmpfav-menu"
                width={220}
                align="right"
                gap={4}
                zIndex={430}
                id={MORE_MENU_ID}
                role="menu"
                ariaLabel={t('还有 {n} 个收着的面板', { n: hidden.length })}
                onKeyDown={onMenuKeyDown}
                /* 键盘按开的才把焦点拽进来；Esc 收起之后还给触发键，触发键没了就交给下面的兜底 */
                focusOnOpen={kbOpen}
                returnFocus
                onReturnFocusLost={() => {
                  setOpen(false);
                  const item = barRef.current?.querySelector<HTMLElement>('.cmpfav-item .cmpfav-name');
                  if (item && item.getClientRects().length > 0) item.focus({ preventScroll: true });
                  else focusTransient(barRef.current);
                }}
                onClose={() => {
                  setOpen(false);
                  setKbOpen(false);
                }}
              >
                {hidden.map((c) => (
                  <button
                    key={c.id}
                    role="menuitem"
                    className={`cmpfav-menu-item${live.has(c.id) ? ' is-on' : ''}`}
                    onPointerDown={(e) => {
                      /*
                       * 按下时**不收菜单**。一收，这颗按钮当场从 DOM 里走掉，
                       * 而"点一下"的那个 click 是松手才派的 —— 派到一棵已经没有它的树上，
                       * 于是点击永远开不出面板（看起来跟"点了没反应"一模一样）。
                       * 真拖出去了才收：位移超过 6px，说明这是在把面板拖回布局，见 watchDragClose。
                       */
                      grabItem(c)(e);
                      watchDragClose(e);
                    }}
                    onClick={clickMenuItem(c)}
                  >
                    <span className="cmpfav-menu-name">{t(c.name)}</span>
                    {/* 右边那行是「它挂在哪种面板上」。名字跟类型名一模一样时
                        （"调度中心 · 调度中心"）留着只是白念一遍 —— 只画不同的那种 */}
                    {kindName(c.kind) !== t(c.name) && <span className="cmpfav-menu-kind">{kindName(c.kind)}</span>}
                  </button>
                ))}
              </AnchoredPopover>
            )}
          </div>
        )}
      </div>

      {/* 离屏测量容器：与真实渲染类名一致，用于精确探测每个 item 的实际宽度 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        style={{
          position: 'absolute',
          visibility: 'hidden',
          pointerEvents: 'none',
          top: -9999,
          left: -9999,
          display: 'flex',
          gap: 4,
          height: 0,
          overflow: 'hidden',
        }}
      >
        {items.map((c) => (
          <div className="cmpfav-item" key={c.id}>
            <button className="cmpfav-name" tabIndex={-1} type="button">
              {c.name}
            </button>
          </div>
        ))}
        <div className="cmpfav-more">
          <button className="cmpfav-more-btn" tabIndex={-1} type="button">
            <IconMoreH />
          </button>
        </div>
      </div>
    </div>
  );
}
