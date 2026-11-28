/**
 * 界面元素拾取 —— 把"看到的这一块"翻译成"源码里的这一块"。
 *
 * 为什么不是截图 + 视觉定位：像素里只有形状，没有"这是哪个组件、类名叫什么、
 * 文案原文是什么"。模型拿到一张图只能猜。而 DOM 里这些全是现成的 —— 所以
 * **截图是佐料，DOM 才是主食**（详见 MarkerLayer 顶部）。
 *
 * ## 框选之后凭什么"自动打框"
 *
 * 不能把选框里每个元素都框一遍：一个卡片里有几十个 div / span，框上去就是一片网格，
 * 点哪儿都不对。真正的 UI 单元只有一个尺度 —— **作者亲手标过名字、或者它本身就是
 * 可交互控件**。于是候选只有两类：
 *
 *   · `button / a / input / select / textarea / [role] / [onclick] / [contenteditable]`
 *   · 带 `class` 或 `data-*` 的元素（作者给过名字 = 它是一个"东西"，不是布局填充）
 *
 * 两类交集里再取**最内层**：外层容器（面板、列表、滚动区）一律让位给里面那个
 * 真正的东西。点哪个框，指认的就是哪一块。
 *
 * ## 面积下限为什么按选框比例算
 *
 * 固定阈值在两种尺度的框选里必有一种是错的：框一块小按钮时 12px 就够，框整个面板时
 * 那个阈值会让两百个碎块一起亮起来。所以下限取"选框面积的 1.5%"——
 * 大框只留大件，小框连图标都能框到。
 */

/** 选框（视口坐标，跟 getBoundingClientRect 同一个坐标系） */
export interface BandRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 一个候选：值得被指认的 UI 单元，以及它此刻的位置 */
export interface Candidate {
  el: Element;
  rect: Box;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** 比这还小的一律当装饰（分隔线、占位点） */
const MIN_PX = 10;
/** 选框里每个单元至少占这么大比例 —— 见文件头 */
const MIN_AREA_RATIO = 0.015;
/** 一屏框出四十个已经是"我没框准"，再多就不是选择而是在看热闹 */
const MAX_CANDIDATES = 40;
/** 往上找交互父元素最多爬几层 */
const ASCEND_MAX = 3;

const INTERACTIVE_TAGS = new Set([
  'BUTTON',
  'A',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'LABEL',
  'SUMMARY',
  'IMG',
  'VIDEO',
  'CANVAS',
]);

/** 这是不是一个可交互控件（标签名或 ARIA 都算） */
function interactive(el: Element): boolean {
  if (INTERACTIVE_TAGS.has(el.tagName.toUpperCase())) return true;
  return (
    el.hasAttribute('role') ||
    el.hasAttribute('onclick') ||
    el.hasAttribute('contenteditable') ||
    el.hasAttribute('data-panel-id')
  );
}

/**
 * 作者给它起过名字吗。
 *
 * 判据就是 class / data-*：这个软件里每一块有意义的东西都有类名，纯布局的
 * 中间层 div 通常一个都没有。用"有没有名字"当"是不是一个东西"的替身，
 * 比维护一份标签白名单稳 —— 新加的面板不用来改这里。
 */
function meaningful(el: Element): boolean {
  if (interactive(el)) return true;
  if (el.hasAttribute('data-msg-id')) return true;
  if (el instanceof HTMLElement && el.dataset && Object.keys(el.dataset).length > 0) return true;
  return (el.getAttribute('class') || '').trim().length > 0;
}

function boxOf(r: DOMRect): Box {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

/** 看不见的东西不该出现在候选里（隐藏标签页、折叠区里的内容全是 0×0） */
function rendered(el: Element): boolean {
  const st = getComputedStyle(el);
  if (st.visibility === 'hidden' || st.display === 'none') return false;
  if (st.visibility === 'collapse') return false;
  return true;
}

/**
 * 往上找真正的"那块控件"。
 *
 * 点按钮时落点是按钮里的 span（图标、文字的容器）。框在 span 上也能用，但描述出来
 * 是 `<span.icon>` —— 模型还得自己往上猜一层。所以只要父元素也是交互控件、并且
 * 大到够算一个单元，就换成父元素。**不越过 data-panel-id** —— 面板永远是边界。
 */
function ascend(el: Element, minArea: number): Element {
  let cur = el;
  for (let i = 0; i < ASCEND_MAX; i++) {
    const p = cur.parentElement;
    if (!p || p === document.body || p === document.documentElement) break;
    if (p.hasAttribute('data-panel-id')) break;
    if (!interactive(p)) break;
    const r = p.getBoundingClientRect();
    if (r.width * r.height < minArea) break;
    cur = p;
  }
  return cur;
}

/**
 * 框选范围内的候选单元。
 *
 * 一次性 `getBoundingClientRect` + 一次 `getComputedStyle`（只在面积过关的元素上），
 * 整个过程没有写操作 —— 所以只会触发一次重排，松手那一帧跑得动。
 */
export function collect(sel: BandRect): Candidate[] {
  if (typeof document === 'undefined' || !document.body) return [];
  const bandArea = Math.max(1, (sel.right - sel.left) * (sel.bottom - sel.top));
  const minArea = bandArea * MIN_AREA_RATIO;

  const raw: { el: Element; box: Box; area: number }[] = [];

  for (const el of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
    // 拾取层自己的 DOM 不算候选，否则框会框住框
    if (el.closest('.ensoul-mark-root')) continue;
    if (!meaningful(el)) continue;

    const r = el.getBoundingClientRect();
    const area = r.width * r.height;
    if (r.width < MIN_PX || r.height < MIN_PX) continue;
    if (area < minArea) continue;

    // 半个以上身子落在选框里才算 —— 框住卡片一角时不该把整张卡片框上
    const ox = Math.max(0, Math.min(r.right, sel.right) - Math.max(r.left, sel.left));
    const oy = Math.max(0, Math.min(r.bottom, sel.bottom) - Math.max(r.top, sel.top));
    if (ox * oy <= 0 || (ox * oy) / area < 0.5) continue;

    if (!rendered(el)) continue;
    raw.push({ el, box: boxOf(r), area });
  }

  // 换成"真正的控件"再去重：同一个控件里的图标和文字只该出一个框
  const seen = new Set<Element>();
  const up: { el: Element; area: number }[] = [];
  for (const it of raw) {
    const target = ascend(it.el, minArea);
    if (seen.has(target)) continue;
    seen.add(target);
    const r = target.getBoundingClientRect();
    up.push({ el: target, area: r.width * r.height });
  }

  // 只留最内层：外层容器让位给里面那些真正的东西
  const picked = up.filter((a) => !up.some((b) => b !== a && a.el.contains(b.el)));

  // 文档序 = 大致视觉序（从上到下、从左到右），编号跟着读起来才顺
  picked.sort((a, b) => {
    const p = a.el.compareDocumentPosition(b.el);
    if (p & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (p & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  const out: Candidate[] = [];
  for (const it of picked.slice(0, MAX_CANDIDATES)) {
    out.push({ el: it.el, rect: boxOf(it.el.getBoundingClientRect()) });
  }
  return out;
}

/** 元素现在在哪儿（滚动、窗口缩放之后要重算） */
export function remeasure(el: Element): Box {
  return boxOf(el.getBoundingClientRect());
}

/**
 * React 组件名 —— 从 DOM 反查回去。
 *
 * fiber 就挂在元素自己的一个 `__reactFiber$xxx` 属性上（React 19 的键名带随机后缀，
 * 所以只能按前缀找）。往上爬几层拿第一个大写的名字：那通常就是"画了这个东西的组件"。
 *
 * 拿不到是常态（生产包会丢掉 displayName、有些节点是纯 DOM），返回空串 ——
 * 这东西只用来给模型多一条线索，缺了照样能定位。
 */
export function reactName(el: Element): string {
  try {
    const node = el as unknown as Record<string, unknown>;
    let fiber: any = null;
    for (const k of Object.keys(node)) {
      if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
        fiber = node[k];
        break;
      }
    }
    let hops = 0;
    while (fiber && hops < 16) {
      const type = fiber.type;
      const name =
        typeof type === 'function'
          ? (type as { displayName?: string; name?: string }).displayName || (type as { name?: string }).name || ''
          : typeof type === 'object' && type
            ? String(type.displayName || '')
            : '';
      if (name && /^[A-Z]/.test(name)) return name;
      fiber = fiber.return;
      hops += 1;
    }
  } catch {
    /* 反查失败不影响指认 —— 只是少一条线索 */
  }
  return '';
}

/** 一个元素的一句话描述（给模型看的那种） */
export interface Described {
  tag: string;
  cls: string;
  text: string;
  component: string;
  panelId: string;
  role: string;
  /** 完整可执行的选择器（每层都用 nth-of-type 限定到唯一）—— 能直接 querySelector 核对 */
  sel: string;
  /**
   * 源码位置 `文件:行号` —— 从构建时注入的 `data-src` 读（见 vite-plugin-jsx-source.ts）。
   *
   * 这才是标记真正要回答的东西：不是「这是哪个元素」，而是「该改哪一行」。
   * 空串 = 那个元素没有注入（比如组件库内部的、或是纯三方的）—— 退回选择器 + 类名。
   */
  src: string;
}

const TEXT_MAX = 60;

/** 元素当前显示的文字。输入框读 value / placeholder —— 它们的文案不在 innerText 上 */
function shownText(el: Element): string {
  const h = el as HTMLElement;
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    const v = (h as HTMLInputElement).value || '';
    const ph = (h as HTMLInputElement).placeholder || '';
    return (v || ph).replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);
  }
  const own = (h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim();
  return own.slice(0, TEXT_MAX);
}

export function describe(el: Element): Described {
  const cls = (el.getAttribute('class') || '')
    .split(/\s+/)
    .filter(Boolean)
    // 状态类（is-on / has-pane）换个状态就变，写进引用里会误导后来的人
    .filter((c) => !/^(is-|has-)/.test(c))
    .slice(0, 4)
    .join('.');
  const host = el.closest('[data-panel-id]');
  return {
    tag: el.tagName.toLowerCase(),
    cls,
    text: shownText(el),
    component: reactName(el),
    panelId: host ? host.getAttribute('data-panel-id') || '' : '',
    role: el.getAttribute('role') || '',
    sel: fullSelector(el),
    src: srcOf(el),
  };
}

/**
 * 源码位置 —— 从构建时注入的 `data-src` 上读（结构定义见 vite-plugin-jsx-source.ts）。
 *
 * 自己没注入（包在一层无类名的 div 里、或者那层是组件库内部）时向上找最近一个有的：
 * 宁可给一个稍微外一圈的位置，也不要空着 —— “大概就在这个文件这一带”也比“不知道”强。
 */
function srcOf(el: Element): string {
  const own = el.getAttribute('data-src');
  if (own) return own;
  const near = el.closest('[data-src]');
  return near ? near.getAttribute('data-src') || '' : '';
}

/**
 * 一条**能直接 querySelector 的**完整选择器。
 *
 * 每一层都带 `:nth-of-type(n)`，所以它指向的永远是**唯一一个**元素 ——
 * 拿它去 `document.querySelector(sel) === el` 是成立的，这就是"核对"的意思。
 *
 * 为什么不用类名链就好（像 DOM 路径那样）：中间那几层没类名的会被跳过，
 * 链就断了，`querySelector` 根本跑不通。那种"看起来像路径"的东西比没有更糟 ——
 * 模型会拿它去试，试不通再自己猜。
 *
 * 类名可能带 `.` `/` 之类（CSS Modules 那些），一律走 CSS.escape。
 *
 * 顺序：**先看 data-src，有就直接用它** —— 构建时注入的源码位置比选择器有用得多
 * （选择器只能在运行时核对，data-src 能直接打开文件那一行）。选择器退化成兵底。
 */
function fullSelector(el: Element): string {
  const parts: string[] = [];
  for (let n: Element | null = el; n && n !== document.documentElement; n = n.parentElement) {
    if (n.hasAttribute('data-panel-id')) {
      // 面板根：用它自己的 id 收尾，别把整棵树都写上去
      const id = n.getAttribute('data-panel-id') || '';
      parts.unshift(`[data-panel-id="${id}"]`);
      break;
    }
    const tag = n.tagName.toLowerCase();
    if (n === document.body) {
      parts.unshift('body');
      break;
    }
    const own = (n.getAttribute('class') || '')
      .split(/\s+/)
      .filter(Boolean)
      .filter((c) => !/^(is-|has-)/.test(c))[0];
    // 同一父级下第几个同标签 —— 唯一性的来源
    let idx = 1;
    for (let p = n.previousElementSibling; p; p = p.previousElementSibling) {
      if (p.tagName === n.tagName) idx += 1;
    }
    parts.unshift((own ? `${tag}.${CSS.escape(own)}` : tag) + `:nth-of-type(${idx})`);
    // 五层够认出"哪一个"了，再往上只是把整棵树抄一遍
    if (parts.length >= 5) break;
  }
  return parts.join(' > ');
}

/**
 * 把一组标记编成一段话，插进对话。

 * 每一条**只有三行** —— 冗杂的信息模型读不完，也读不进去。
 *
 *   1. `1. div.hist-scroll`        人一眼认出是哪块东西
 *   2. `面板 · 「文案」`           它在哪、写着什么
 *   3. `选择器`                    能直接 querySelector 核对是不是它
 *
 * 为什么只有这些：一条标记真正要回答的只有两个问题 —— **"你说的是哪个"**、
 * **"我该去哪儿改"**。文案 + 面板回答第一个，选择器 + 类名回答第二个
 * （类名能在源码里 grep 到，选择器能在运行时核对）。
 *
 * 刻意不写的：
 *   · 组件名 —— 生产包里是 `<RC>` 这种压缩名，写进来只会误导
 *   · 尺寸 / 颜色 —— 改布局时才用得上，平时纯噪音
 *   · DOM 路径 —— 和选择器重复，但那个不能执行
 *   · 坐标 —— 缩放一变就失效
 */
/**
 * 把 `data-src` 里那条相对路径补成**绝对落点**。
 *
 * 为什么非补不可：`data-src` 是构建期按 vite 的 root 拼出来的（见
 * vite-plugin-jsx-source.ts 的 `path.relative(root, id)`），所以它只会写
 * `src/renderer/ui/marker.ts:295` —— 一句话，**没说这是哪一份 checkout**。
 * 而助手此刻站的地方是工作区（`C:/Path/To/Workspace`），源码树往往是另一条路
 * （`C:/Path/To/Ensoul`）。少了这截前缀，它就会去工作区里找 `src/renderer/...`：
 * 实测得到的是 `ENOENT: ... 'C:\Path\To\Workspace\src\renderer\panel\PanelSurface.tsx'`，
 * 而 grep 那条更直接 —— `越出工作区：C:/Path/To/Ensoul/src/renderer`。
 *
 * repo 为空串（打包版、或者界面不知道自己从哪儿跑的）= 原样返回相对路径：
 * 标记照样能用，只是那截前缀省了，看的人得自己判断是哪棵树。
 */
function absoluteSrc(repo: string, src: string): string {
  if (!repo || !src) return src;
  // 已经是绝对路径（别的地方注入过、或者手写死的）就别再拼一层
  const file = src.replace(/:\d+(?::\d+)?$/, '');
  if (/^[A-Za-z]:[\\/]/.test(file) || file.startsWith('/')) return src;
  return `${repo.replace(/[\\/]+$/, '').replace(/\\/g, '/')}/${src.replace(/\\/g, '/')}`;
}

/**
 * 样式该去哪儿找。
 *
 * 标记第二行那个选择器是**运行时**的东西（nth-of-type，只能在 DOM 里核对），
 * 改外观要用的是**类名** —— 而类名到文件这一步，标记以前一个字都不说，
 * 于是拿标记的人还得再 grep 一遍。这里按 `data-src` 落点把范围收敛成两个候选：
 * 插件的面板在自己那个目录（`plugins/<名>/panel.css`），其余的都在核心样式目录。
 */
function styleHint(src: string, cls: string): string {
  const first = cls.split('.')[0];
  if (!first) return '';
  const m = src.match(/^plugins\/([^/]+)\//);
  const where = m
    ? `plugins/${m[1]}/panel.css`
    : // 没有 src 就没法从落点判它属于核心还是某个插件 —— 两个候选都摆出来，
      // 猜一个错的比给两个更费时间（会去翻根本不存在的那个文件）
      src
      ? 'src/renderer/ui/styles/*.css'
      : 'src/renderer/ui/styles/*.css 或 plugins/<名>/panel.css';
  return '样式 `.' + first + '`（' + where + '）';
}

/**
 * 把一组标记编成一段话，插进对话。

 * 每一条**只有四行**（有类名时）—— 冗杂的信息模型读不完，也读不进去。
 *
 *   1. `1. C:/Path/To/Ensoul/src/renderer/ui/marker.ts:295`   ← 直接能打开的那一行
 *   2. `面板 · 「文案」`           它在哪、写着什么
 *   3. `选择器`                    能直接 querySelector 核对是不是它
 *   4. `样式 .marker-x（…）`       改外观要去哪个 css
 *
 * 为什么第一行必须是**绝对落点**（第三个参数 repo 就是为此存在的）：
 * 一条标记真正要回答的只有两个问题 —— **"你说的是哪个"**、**"我该去哪儿改"**。
 * 文案 + 面板回答第一个；第二行那个选择器只能在运行时核对（改不了代码），
 * 而 `文件:行` 能直接打开 —— 但它得**不带歧义**，所以要有仓库根。
 *
 * 刻意不写的：
 *   · 组件名 —— 生产包里是 `<RC>` 这种压缩名，写进来只会误导
 *   · 尺寸 / 颜色 —— 改布局时才用得上，平时纯噪音
 *   · DOM 路径 —— 和选择器重复，但那个不能执行
 *   · 坐标 —— 缩放一变就失效
 */
export function composeMarks(
  marks: { el: Element; index: number }[],
  panelTitle: (id: string) => string,
  repo = '',
): string {
  if (!marks.length) return '';
  const blocks: string[] = [];
  for (const m of marks) {
    const d = describe(m.el);
    const sel = d.cls ? `${d.tag}.${d.cls}` : d.tag;

    /*
     * 第一行就是**源码位置** —— 这一条标记的全部价值都在这里。
     * 没有它就只剩一个选择器，模型还得自己 grep。（见 vite-plugin-jsx-source.ts）
     */
    const lines: string[] = [
      d.src ? `**${m.index}. ${absoluteSrc(repo, d.src)}**` : `**${m.index}. ${sel}**`,
    ];

    const meta: string[] = [];
    if (d.panelId) meta.push(panelTitle(d.panelId) || d.panelId);
    if (d.text) meta.push(`「${d.text}」`);
    if (meta.length) lines.push(meta.join(' · '));

    // 有源码位置时，选择器降为第二行（用来核对“运行时确实是它”）
    if (d.src && d.sel) lines.push('`' + d.sel + '`');
    else if (d.sel && !d.src) lines.push('`' + d.sel + '`');

    const style = styleHint(d.src, d.cls);
    if (style) lines.push(style);

    blocks.push(lines.join('\n'));
  }
  /*
   * 行号是**构建期快照**：`data-src` 在打包那一刻就定住了，源码在构建之后又被改过，
   * 行号就会偏。这一句只说一次（每条都带上是纯噪音），但它必须说 ——
   * 不说的话，拿到一个偏移的行号去 `code_slice` 会读到隔壁那段代码，
   * 而且不会报错，改下去就是改在错的地方上。
   */
  const hint = repo
    ? `（行号来自最近一次界面构建：构建之后源码再被改过，行号会偏几行 —— 先在那个文件里确认再动。）`
    : '';
  return blocks.join('\n\n') + (hint ? '\n\n' + hint : '');
}
