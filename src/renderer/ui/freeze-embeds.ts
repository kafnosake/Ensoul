/**
 * 拖动中把内嵌网页（webview / iframe）的**尺寸变化频率**压下来，松手交还给 CSS。
 *
 * 为什么必须压：这两种元素背后是**另一个渲染进程**。父文档每改一次它们的宽高，
 * Chromium 就要走一趟「通知那个进程按新尺寸重排重绘 + 重新分配合成图层」。网页面板
 * 里跑的如果是一个自己在逐帧画 720p 画布的应用（导演台就是这样，实测主线程 59%），
 * 每帧再叠一趟 resize，主进程、GPU 进程、guest 一起被拖住 —— 用户看到的就是
 * 「拖一下分割线，整台电脑卡几十秒」。高刷屏上 pointermove 每帧来一发，那就是
 * 每秒一百多次跨进程重排。
 *
 * ## 为什么不是"钉死在按下那一刻"
 *
 * 第一版就是这么写的，结果换来一个新 bug：**只要有一次没解开，网页就永久停在旧宽度**。
 * 容器后来变窄了，多出来的那一截被祖先的 overflow:hidden 裁掉 —— guest 自己还以为
 * 有那么宽（innerWidth 就是元素宽度，它按旧宽度排版，内容一个不少），用户看到的却是
 * 右边一整条被切。而"没解开"太容易发生：解冻只挂在 pointerup 上，鼠标滑出窗口、
 * 被系统抢走焦点、pointercancel、拖动中切走标签，任何一条都会让它永不触发。
 * 更阴的是：钉住之后元素尺寸不再随容器变，挂在它身上的 ResizeObserver 根本不会触发，
 * 连"想补一次"的机会都没有。
 *
 * ## 现在这么做：钉住，但以固定频率跟着容器走
 *
 *   · 按下：把内联尺寸写成当前像素值（important，压过 CSS 的 100%）
 *   · 拖动中：看门狗每 WATCH_MS 一次，只在**指针还在动**时把尺寸改成父级当前尺寸
 *     —— 于是 resize 从"每帧一次"降到"每秒最多 4 次"，量级差三十几倍，而画面始终
 *     贴着容器，不可能裁掉一截
 *   · 松手 / 指针停住超过 MOVE_IDLE_MS / 窗口失焦 / 页面隐藏 / 超过 MAX_PIN_MS：
 *     解掉内联样式，交还 CSS 的 100%
 *
 * 也就是说：**再也不会出现"显示不全"**，最坏情况只是拖动中每秒多四次重排；
 * 而"事件丢了"不再有任何后果，因为看门狗自己就会收尾。
 *
 * 只认 webview / iframe：普通 DOM 再怎么变都只是本进程里的一次布局，不值得也不该拦。
 */

/** 跟随频率：250ms 一次，肉眼看不出来，而每帧一次会被放大成几十倍开销 */
const WATCH_MS = 250;
/** 指针静默这么久就认为这次拖动已经结束（顺带兜住丢失的 pointerup） */
const MOVE_IDLE_MS = 700;
/** 兜底：再怎么拖也不会超过这个时长（按住不动不算拖） */
const MAX_PIN_MS = 30_000;
/** 差出这么多 px 才改一次：亚像素抖动不值得惊动 guest */
const EPS = 1.5;

/** 全局唯一的"最后一次指针移动"时钟（只在有东西钉着的时候才挂监听） */
let lastMoveAt = 0;
let moveWatchers = 0;
const onTouchMove = () => {
  lastMoveAt = Date.now();
};
function armMoveClock() {
  if (moveWatchers++ === 0) {
    lastMoveAt = Date.now();
    window.addEventListener('pointermove', onTouchMove, { capture: true, passive: true });
  }
}
function unarmMoveClock() {
  if (--moveWatchers <= 0) {
    moveWatchers = 0;
    window.removeEventListener('pointermove', onTouchMove, true);
  }
}

/**
 * 上一次钉歪了没解开时，内联里留的就是「1234px」这种裸像素值 —— 那**不是原值**，
 * 是上一轮没擦干净的钉子。照原样存下来会在解冻时又钉回去，于是永远显示不全。
 * 认它出来，解冻时直接抹掉，交还给 CSS 的 100%。
 */
const PIN_MARK = 'ensoulPinned';

/** 没标记、但内联写着裸像素尺寸，而且和父级对不上 —— 老包留下的钉子（宽高两轴都查） */
function stalePin(el: HTMLElement): boolean {
  if (!/^\d+(\.\d+)?px$/.test(el.style.width.trim()) && !/^\d+(\.\d+)?px$/.test(el.style.height.trim())) return false;
  const p = el.parentElement;
  if (!p) return false;
  const a = el.getBoundingClientRect();
  const b = p.getBoundingClientRect();
  return a.width > b.width + EPS || a.height > b.height + EPS;
}

function realInline(el: HTMLElement, v: string): string {
  if (el.dataset[PIN_MARK] || stalePin(el)) return '';
  return v; // 没被我们钉过 = 这就是脸自己写的原值，照原样还回去
}


/**
 * 开机自扫：把上一版代码留下的、擦不掉的钉子抹掉。
 *
 * 为什么需要它：旧版只把解冻挂在 pointerup 上，事件一丢就永久钉死；而旧版**没有**
 * 认旧钉子的能力，所以光升级代码不够 —— 用户得再拖一次分割线才会被顺带擦掉。
 * 更糟的是那一版把 height 也钉了：容器变高之后网页被压成一条（实测 guest 视口
 * 804×385，而容器有 900 高），表现就是「无法全屏」—— 全屏请求其实发了，
 * 只是被钉住的尺寸把它吃掉了。
 *
 * 时机：webview 是面板挂载之后才长出来的，所以先扫一次、再盯着 DOM 出现的那一刻
 * 补扫（扫到就收工）。之后不再扫 —— 新代码自己有看门狗，不会再留下裸像素钉子。
 */
export function sweepStalePins(): void {
  sweepNow();
  // 面板是挂载之后才长出 webview 的，所以盯着它出现的那一刻再扫一次（扫到就收工）
  const mo = new MutationObserver(() => {
    if (sweepNow()) mo.disconnect();
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => mo.disconnect(), 60_000); // 一小时内没长出来就不必再盯
}

/** 扫一遍，返回这次有没有擦掉东西 */
function sweepNow(): boolean {
  let hit = false;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('webview, iframe'))) {
    if (!stalePin(el)) continue;
    el.style.removeProperty('width');
    el.style.removeProperty('height');
    delete el.dataset[PIN_MARK];
    hit = true;
  }
  return hit;
}

export function freezeEmbeds(root: HTMLElement): () => void {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('webview, iframe'));
  if (!nodes.length) return () => {};

  /** 每一块：还原用的原值 + 上一次写给它的尺寸（用来判断值有没有真变） */
  const items: { el: HTMLElement; w0: string; h0: string; prio: string; w: number; h: number }[] = [];
  for (const el of nodes) {
    // 带标记 = 上一轮的钉子还没擦掉，此刻量到的是**钉歪的尺寸**。
    // 先把它抹了再量，才能拿到容器真正给的那份；否则这次按下就站在错的宽度上。
    if (el.dataset[PIN_MARK] || stalePin(el)) {
      el.style.removeProperty('width');
      el.style.removeProperty('height');
    }
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    items.push({
      el,
      w0: realInline(el, el.style.width),
      h0: realInline(el, el.style.height),
      prio: el.style.getPropertyPriority('width'),
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
  }
  if (!items.length) return () => {};

  const write = (it: (typeof items)[number], w: number, h: number) => {
    it.el.dataset[PIN_MARK] = '1';
    it.el.style.setProperty('width', `${w}px`, 'important');
    it.el.style.setProperty('height', `${h}px`, 'important');
    it.w = w;
    it.h = h;
  };
  for (const it of items) write(it, it.w, it.h); // 先钉在按下那一刻

  let done = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const started = Date.now();

  const unfreeze = () => {
    if (done) return;
    done = true;
    if (timer) clearInterval(timer);
    for (const it of items) {
      delete it.el.dataset[PIN_MARK];
      if (it.w0) it.el.style.setProperty('width', it.w0, it.prio);
      else it.el.style.removeProperty('width');
      if (it.h0) it.el.style.setProperty('height', it.h0, it.prio);
      else it.el.style.removeProperty('height');
    }
    cleanup();
    unarmMoveClock();
  };

  const check = () => {
    if (done) return;
    const now = Date.now();
    // 指针静默 / 拖太久：这次拖动算结束了，交还给 CSS
    // pointerup 会丢，所以不单独信它；只看指针静默又会误伤「按住不动想一会儿」。
    // 两条与起来才准：类撤了 = 拖动入口自认结束，那时静默才是真结束。
    const idleOut = now - lastMoveAt > MOVE_IDLE_MS && !document.body.classList.contains('is-resizing');
    if (idleOut || now - started > MAX_PIN_MS) return unfreeze();
    for (const it of items) {
      const p = it.el.parentElement;
      if (!p) continue;
      const b = p.getBoundingClientRect();
      const w = Math.round(b.width);
      const h = Math.round(b.height);
      if (!w || !h) continue;
      if (Math.abs(w - it.w) > EPS || Math.abs(h - it.h) > EPS) write(it, w, h);
    }
  };

  timer = setInterval(check, WATCH_MS);
  armMoveClock();

  const stopEvents = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
  for (const ev of stopEvents) window.addEventListener(ev, unfreeze, true);
  window.addEventListener('blur', unfreeze);
  document.addEventListener('visibilitychange', unfreeze);
  function cleanup() {
    for (const ev of stopEvents) window.removeEventListener(ev, unfreeze, true);
    window.removeEventListener('blur', unfreeze);
    document.removeEventListener('visibilitychange', unfreeze);
  }

  return unfreeze;
}
