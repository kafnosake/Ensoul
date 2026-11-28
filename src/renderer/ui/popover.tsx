import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { imeOwnsKey } from '../panel/chat/imeKeys';

/**
 * 挂在锚点上的浮层，以及"鼠标一走就关"该不该真关的判据。
 *
 * 浮层通过 portal 避开祖先容器裁剪。
 *
 *   · 面板里几乎每一层都带 `overflow: hidden`（.dock-main / .panel-main / .fit-box），
 *     `.composer` 自己还带 `contain: layout`。就地 absolute 的浮层一旦高出去就被**裁掉**，
 *     而被裁掉的那一块**收不到指针事件**（不是"看不见但还能点"）—— 指针往上挪到那儿，
 *     浏览器判成"离开了浮层"，`mouseleave` 当场把它关掉。桌面组件卡那种几十像素高的小窗
 *     里更夸张：大半浮层都在框外，等于一碰就关，选都选不了。
 *   · 所以一律 portal 到 body：不受任何祖先裁剪，也不吃面板那层 CSS zoom ——
 *     坐标就是屏幕像素，跟 `.quote-card-peek` 那张预览卡同一套算法。
 *
 * ==为什么"离开就关"要带拖选保护==：
 *   用户拖选卡片里的文字，手一滑出卡片边界，`mouseleave` 就来了，卡片当场消失，
 *   连正要复制的选区一起没了。指针按着 / 还有没落定的选区，都不算"人走了"。
 */

/**
 * 现在有没有指针按着（拖选文本、拖拖拽拽都算）。
 *
 * 别做成计数器，也别只信 pointerup：按住不放的时候指针一旦滑出窗口，pointerup
 * 可能压根送不到我们这扇窗 —— 计数器就永远停在 1，所有"离开就关"从此都不关了。
 * 所以**任何一次"指针在动、但一个键都没按"的 move** 都是当场清账的铁证。
 */
let held = false;
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button === 0 || e.pointerType !== 'mouse') held = true;
    },
    true,
  );
  const release = () => {
    held = false;
  };
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', release, true);
  window.addEventListener('dragend', release, true);
  window.addEventListener('pointermove', (e) => {
    if (held && e.buttons === 0) held = false;
  }, true);
}

export function pointerHeld(): boolean {
  return held;
}

/** 现在是不是有一段没落定的文本选区（正拖着选、或者选完还没点别处） */
export function selectingText(): boolean {
  try {
    const sel = window.getSelection();
    return Boolean(sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.toString().trim());
  } catch {
    return false;
  }
}

/** 这块卡片里有没有正在选的文字（别处的选区不该把这张悬停卡一直钉在屏幕上） */
export function selectingIn(scope: Element | null | undefined): boolean {
  if (!scope) return selectingText();
  try {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !sel.toString().trim()) return false;
    for (let i = 0; i < sel.rangeCount; i += 1) {
      const range = sel.getRangeAt(i);
      if (
        scope.contains(range.commonAncestorContainer) ||
        scope.contains(range.startContainer) ||
        scope.contains(range.endContainer)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * "鼠标一走就关"该不该真的关：指针按着、或者选区还没落定，就不该关。
 * 给了 scope 就只认这块卡片里的选区（悬停卡用这一条，输入框里的选区不该影响它）。
 */
export function closeAllowed(scope?: Element | null): boolean {
  return !pointerHeld() && !selectingIn(scope ?? null);
}

/**
 * "点别处就收"的通用判据 —— **别把拖选文本的收尾当成点了别处**。
 *
 * 用户从卡片里拖选文字，手滑到卡片外再松开：浏览器随后在卡片外那个元素上补一个
 * `click`。只听 `click` 的卡片（便签的圆环、右键菜单之类）当场就关了 —— 卡在用户
 * 眼前消失，刚选好的那段也没了。<br>
 * 判据不是"现在有没有选区"（那时选区常常刚好被清掉），而是**这一下是从哪开始的**：
 * 按下的那一下落在卡片里，这一整串事件就都属于卡片内的操作，不算"点别处"。
 *
 * 只在 `click` 阶段判，`pointerdown` 阶段的"点别处"（真正的另起一手）不受影响。
 */
let downTarget: Node | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    (e) => {
      downTarget = e.target as Node | null;
    },
    true,
  );
}

/**
 * 给"点别处就收"接上这条判据。`scopes` 每次调用时才取（卡片可能是后来才挂上的）。
 * 返回解绑函数。
 */
export function outsideClickClose(scopes: () => (Element | null | undefined)[], close: () => void): () => void {
  const on = (e: MouseEvent) => {
    const t = e.target as Node | null;
    if (!t) return;
    const els = scopes();
    if (els.some((el) => el && el.contains(t))) return;
    // 这一串是从卡片里按下去的（拖选 / 拖动）→ 不算点了别处
    if (downTarget && els.some((el) => el && el.contains(downTarget!))) return;
    close();
  };
  window.addEventListener('click', on, true);
  return () => window.removeEventListener('click', on, true);
}

/**
 * 浮层里**真能接收焦点**的那些东西。
 *
 * 只认真占着位置的：`display: none` 的、还没量出矩形的一律跳过 —— `focus()` 打上去
 * 是不生效的（Chrome 里它就静静失败，`activeElement` 原地不动），于是"焦点送进浮层"
 * 看起来做了其实没做。键盘导航和"送进第一个条目"都要按同一份清单走。
 */
function focusablesIn(host: HTMLElement | null | undefined): HTMLElement[] {
  if (!host) return [];
  const list = Array.from(
    host.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
  return list.filter((c) => c.getClientRects().length > 0);
}

/**
 * 锚点浮层。
 *
 * 位置：贴在锚点上方（放不下就翻到下面），左右按 `align` 对齐再夹进视口。
 * 尺寸自己量（内容异步长出来时要重量一次），所以外面那几个浮层**不用**再写
 * `position: absolute; bottom: calc(100% - 4px)` 那一套。
 *
 * ==焦点这块是 opt-in 的（默认一个都不碰，老调用方行为不变）==：
 *   · `focusOnOpen` —— 打开时把焦点送进浮层里第一个真实条目（键盘按开的那些调用方传它）；
 *   · `returnFocus` —— **按 Esc 收起时**把焦点还给锚点。焦点若早已在别处（用户点走了），
 *     就不抢回来；锚点已经没了（触发键被整个摘掉）才走 `onReturnFocusLost`，绝不许掉到 body。
 */
export function AnchoredPopover({
  anchor,
  className,
  width = 272,
  gap = 6,
  align = 'left',
  zIndex = 420,
  onClose,
  children,
  id,
  role,
  ariaLabel,
  onKeyDown,
  focusOnOpen = false,
  returnFocus = false,
  onReturnFocusLost,
}: {
  anchor: HTMLElement | null | React.RefObject<HTMLElement | null>;
  className: string;
  width?: number;
  gap?: number;
  align?: 'left' | 'right';
  zIndex?: number;
  onClose(): void;
  children: React.ReactNode;
  /** 宿主这个容器的 id —— 触发键的 `aria-controls` 要指它（两处不在同一棵 DOM 里，只能靠 id 关联） */
  id?: string;
  role?: string;
  ariaLabel?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  /**
   * 打开时把焦点送进浮层里第一个条目。
   *
   * **只给"键盘按开的"那种调用方传 true**：浮层 portal 在 body 上，跟触发键不是同一段
   * DOM —— 焦点不跟进来，键盘用户的下一个 Tab 会先穿过整片工作区。鼠标点开的那种
   * 焦点本来就在触发键上，硬拽进来反而把"再点一下收起"的手感弄坏。
   */
  focusOnOpen?: boolean;
  /**
   * 焦点本来在浮层里、浮层却被关掉时，把它还给锚点。
   * 锚点已经没了（比如触发键被整个摘掉）就走 `onReturnFocusLost` —— **绝不许掉到 body**。
   */
  returnFocus?: boolean;
  /** 锚点已经不在了，焦点没处可还 —— 调用方自己找个还看得见的地方落下去 */
  onReturnFocusLost?(): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; width: number } | null>(null);
  const el =
    anchor && 'current' in (anchor as any)
      ? (anchor as React.RefObject<HTMLElement | null>).current
      : (anchor as HTMLElement | null);
  /** 首帧就把焦点送进去：等量完位置再送，键盘用户会先看见焦点在背景里闪一下 */
  const focusOnce = useRef(focusOnOpen);

  useLayoutEffect(() => {
    const host = box.current;
    if (!host || !el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      const w = Math.max(160, Math.min(width, window.innerWidth - 16));
      const h = Math.min(host.offsetHeight || 0, window.innerHeight - 16);
      let left = align === 'right' ? r.right - w : r.left;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      const above = r.top - gap - h;
      const top = above >= 8 ? above : Math.max(8, Math.min(r.bottom + gap, window.innerHeight - h - 8));
      setAt((prev) =>
        prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 && prev.width === w
          ? prev
          : { left, top, width: w },
      );
    };
    place();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    ro?.observe(host);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [el, width, gap, align]);

  /**
   * 点别处 / Esc 收起。锚点自己那一块不算"别处" —— 那颗按钮本来就是开合开关，
   * 两边都关的话，点一下会变成"关掉又被它自己弹开"，看起来像点不动。
   */
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  /** 这两个也走 ref —— 依赖数组只挂 `el`，值变了不用重绑整套监听 */
  const returnRef = useRef(returnFocus);
  returnRef.current = returnFocus;
  const lostRef = useRef(onReturnFocusLost);
  lostRef.current = onReturnFocusLost;
  useEffect(() => {
    const inside = (target: EventTarget | null): target is Node =>
      target instanceof Node && Boolean(box.current?.contains(target) || el?.contains(target));
    let ended: { target: Node; at: number } | null = null;
    const compositionEnd = (e: CompositionEvent) => {
      if (inside(e.target)) ended = { target: e.target, at: Date.now() };
    };
    const away = (e: PointerEvent) => {
      if (e.target instanceof Node && !inside(e.target)) closeRef.current();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const endedAt = ended && ended.target === e.target ? ended.at : 0;
      if (imeOwnsKey({ key: e.key, keyCode: e.keyCode, nativeEvent: e }, endedAt)) return;
      /*
       * Esc 收起之后焦点得有个着落：只在**焦点本来就在这次开合的这一对里**（浮层里，
       * 或还在触发键上）才还回锚点。用户已经点/按到别处去了就不抢他的光标。
       * 锚点已经没了（触发键被整个摘掉）就把话交给调用方，**绝不许掉到 body**。
       * 判据必须在 `close()` **之前**取 —— 收起来之后浮层里的那颗按钮已经不在树上了。
       */
      const focused = document.activeElement as HTMLElement | null;
      const ownedFocus = inside(focused);
      closeRef.current();
      if (!returnRef.current || !ownedFocus) return;
      const anchor = el ?? null;
      if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
      else lostRef.current?.();
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('compositionend', compositionEnd, true);
    window.addEventListener('keydown', esc, true);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('compositionend', compositionEnd, true);
      window.removeEventListener('keydown', esc, true);
    };
  }, [el]);

  /** 打开时把焦点送进浮层第一个条目 —— 等位置量好（`at` 有值 = 不再 hidden）再送 */
  useEffect(() => {
    if (!focusOnce.current || !at) return;
    focusOnce.current = false;
    const first = focusablesIn(box.current)[0];
    first?.focus({ preventScroll: true });
  }, [at]);

  return createPortal(
    <div
      ref={box}
      id={id}
      role={role}
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={`${className} is-floating`}
      style={{
        position: 'fixed',
        left: at?.left ?? 0,
        top: at?.top ?? 0,
        width: at?.width ?? Math.max(160, Math.min(width, window.innerWidth - 16)),
        maxHeight: window.innerHeight - 16,
        zIndex,
        // 量到位置之前先别露脸：否则会从左上角"跳"一下再走到锚点旁边
        visibility: at ? 'visible' : 'hidden',
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}
