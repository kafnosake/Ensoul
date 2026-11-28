/**
 * ui-probe —— 让模型**直接读到界面本身**，而不是等人给它截图。
 *
 * ── 它治的那件事（真踩过的） ──────────────────────────────────────────────
 *
 * 改界面的时候，模型手上只有两样东西：源码，和一张别人（或它自己）截的图。
 * 前者说"应该长什么样"，后者是"眼前这一帧"——中间那层**结构**没有：
 * 哪块面板在哪、多大、哪一行字被裁掉、哪个容器横向溢出了、选中的标签底下
 * 压着的是哪块东西、那个下拉框现在到底多宽。于是只能靠猜：
 * 改了 CSS 却看不出变化，被问"是不是改坏了"就只能承认"我没看到"。
 *
 * 截图那条路还特别脆：`computer_screenshot` 拍的是**整块桌面**，落点、
 * 分辨率、窗口是不是前台都不确定；读回来还得靠视觉猜（1.5 倍缩放之后，
 * 字和线条在缩略图上根本分不出来）。而且点不到标签 —— 屏幕点击走的是
 * 系统级注入，坐标要跟窗口位置、缩放倍率一叠加就偏。
 *
 * 这个插件走的是另一条路：**主进程直接向渲染进程要一份 DOM 现状**。
 * 不截图、不解码、不猜像素：每个元素的 rect 是现成的，文字是现成的，
 * 类名是现成的，`scrollWidth > clientWidth` 这种"装不下"的判据也是现成的。
 *
 * ── 它给模型的三只手 ─────────────────────────────────────────────────────
 *
 *   ui_snapshot  这块界面现在长什么样：窗口 / 标签组 / 每块面板的矩形、
 *                可见性、可滚区还剩多少、哪几处横向溢出、树形结构大纲、可见文字
 *   ui_inspect   某个元素到底吃到了哪条样式：矩形、计算样式、祖先链、命中的 CSS 规则
 *   ui_act       在**我们自己的界面里**点一下 / 填一下 / 滚一下（用完立刻回读现状）
 *   ui_eval      兜底：在渲染进程跑一段只读探针代码，拿回 JSON（比如量某个 SVG）
 *
 * ── 边界 ────────────────────────────────────────────────────────────────
 *
 * 只碰**自己的窗口**（`file:` 或本机 dev 地址），别的网页一律不认 —— 那些走
 * browser-control。快照默认只讲"用户此刻真看得到的那几块"（隐藏的标签组
 * 会标明 `visible:false`，而不是当成不存在）。
 *
 * 注入的那几段脚本是**函数源码本身**（`fn.toString()` 送过去），不是手拼的
 * 字符串：手拼模板串最容易在两处翻车 —— 正则里的反斜杠被多吃一层、
 * 模板里的 `${}` 被 Node 先算掉，而且错了不报，只表现为"探针默默返回空"。
 */

/**
 * 拿 electron。加载失败不是事故（裸 node 里本来就没有），只是"看不见界面"。
 * 每次都现取而不是模块顶层存一份 —— 插件会被重载，存下来的旧引用可能连着
 * 一个已经销毁的进程。
 */
function el() {
  try {
    return require('electron') || null;
  } catch (e) {
    return null;
  }
}

/** 把一段函数源码原样送到渲染进程去执行（不拼模板串，见文件头） */
const callSrc = (fn, opt) => '(' + fn.toString() + ')(' + JSON.stringify(opt || {}) + ')';

/** 一段脚本最多等多久 —— 渲染进程正在大重排时 executeJavaScript 会排队 */
const TIMEOUT_MS = 8000;

function withTimeout(p, ms) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('渲染进程 ' + ms + 'ms 没回话（它可能正忙着重排，或已经崩了）')), ms)),
  ]);
}

// ─────────────────────────────────────────────────────────────────────────────
// 渲染进程里跑的探针（函数体就是源码，别在里面引用外面的变量）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 全窗快照：标签组、面板矩形、溢出、结构大纲、可见文字。
 *
 * opt = { only?: 'panelId' | '', depth?: number, text?: boolean, textMax?: number }
 */
const PROBE = async (opt) => {
  const o = opt || {};
  const depth = Math.max(0, Math.min(Number(o.depth) || 3, 8));
  const textMax = Math.max(80, Math.min(Number(o.textMax) || 2400, 6000));
  const only = String(o.only || '');

  const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 240);

  const rectOf = (node) => {
    try {
      const r = node.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    } catch (e) {
      return null;
    }
  };

  const classesOf = (node) => {
    try {
      const raw = node.getAttribute ? node.getAttribute('class') || '' : '';
      return String(raw).split(/\s+/).filter(Boolean).slice(0, 4).join('.');
    } catch (e) {
      return '';
    }
  };

  /** 可见判据：有面积 + 没被 display/visibility 藏起来（opacity 0 也算看不见） */
  const visible = (node) => {
    try {
      const r = node.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const st = getComputedStyle(node);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      return true;
    } catch (e) {
      return false;
    }
  };

  /**
   * 结构大纲：类名 + 文字。深度有限、行数有限 —— 目的是让对面知道
   * "这块面板由哪几层组成"，不是把整个 DOM 抄回去。
   */
  const outline = (root, maxLines) => {
    const lines = [];
    const walk = (node, d) => {
      if (lines.length >= maxLines) return;
      if (!node || node.nodeType !== 1) return;
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'path') return;
      const cls = classesOf(node);
      let text = '';
      try {
        const st = getComputedStyle(node);
        if (st.display === 'none' || st.visibility === 'hidden') return;
      } catch (e) { /* 无样式表也能画 */ }
      // 只在"没有元素子节点"的叶子上取文字，否则会重复（父节点已经包含子节点文字）
      if (!node.children || node.children.length === 0) text = clean(node.innerText || node.textContent, 70);
      const r = rectOf(node);
      const on = node.getAttribute && node.getAttribute('data-panel-id') ? ' [面板 ' + node.getAttribute('data-panel-id') + ']' : '';
      const line = '  '.repeat(d) + tag + (cls ? '.' + cls : '') + on
        + (r ? ' ' + r.w + '×' + r.h : '')
        + (text ? ' "' + text + '"' : '');
      lines.push(line);
      if (d >= depth || !node.children) return;
      for (let i = 0; i < node.children.length; i++) walk(node.children[i], d + 1);
    };
    for (let i = 0; i < root.children.length; i++) walk(root.children[i], 0);
    return lines;
  };

  /**
   * 溢出体检：这块面板里有没有"装不下"的地方。
   *
   * 判据是真的会出问题的两条：
   *   · 横向溢出（`scrollWidth > clientWidth` 且 `overflow-x` 不是 auto/scroll）
   *     —— 内容被裁掉，或者把整块面板顶宽了。这是最常见的"变烂了"。
   *   · 越界（元素右/下边缘跑出面板矩形 2px 以上）—— 按钮贴到框外、字被切掉半个。
   *
   * **但"越界"必须先排除"它本来就住在一个滚动容器里"**：工作流列表滚到底时
   * 最后几行确实在面板矩形下方 —— 那是滚动区该有的样子，报成问题就是纯噪声。
   * 实测第一版就踩了：一块正常的面板报出六条"越界…下 33/99/124"，全在滚动里。
   * 噪声比漏报坏得多 —— 满屏假警报会让模型不敢信任何一条。
   */
  const scrolledAncestor = (node, axis) => {
    let p = node.parentElement;
    let steps = 0;
    while (p && steps < 12) {
      if (p === panel) return null;
      let st = null;
      try { st = getComputedStyle(p); } catch (e) { return null; }
      const ov = axis === 'x' ? st.overflowX : st.overflowY;
      if (ov === 'auto' || ov === 'scroll' || ov === 'hidden') return p;
      p = p.parentElement;
      steps += 1;
    }
    return null;
  };

  const overflowCheck = (panel, bound) => {
    const bad = [];
    const scrollers = [];
    let clippedY = 0;
    try {
      const all = panel.querySelectorAll('*');
      for (let i = 0; i < all.length && i < 900; i++) {
        const n = all[i];
        if (!visible(n)) continue;
        const st = getComputedStyle(n);
        const ox = st.overflowX;
        const oy = st.overflowY;
        const dx = n.scrollWidth - n.clientWidth;
        const dy = n.scrollHeight - n.clientHeight;
        // 会滚的容器：记下来（"这里能滚、还剩多少"本身就是结论）
        if ((ox === 'auto' || ox === 'scroll' || oy === 'auto' || oy === 'scroll') && (dx > 2 || dy > 2)) {
          if (scrollers.length < 6) {
            scrollers.push({
              node: String(n.tagName || '').toLowerCase() + '.' + classesOf(n),
              x: dx > 2 ? dx : 0,
              y: dy > 2 ? dy : 0,
            });
          }
        } else if (dx > 2 && ox !== 'auto' && ox !== 'scroll') {
          bad.push({
            kind: '横向溢出',
            node: String(n.tagName || '').toLowerCase() + '.' + classesOf(n),
            over: dx,
            text: clean(n.innerText, 60),
          });
          if (bad.length >= 6) break;
        }
      }
      if (all.length <= 900) {
        const sy = panel.scrollHeight - panel.clientHeight;
        if (sy > 2) clippedY = sy;
      }
    } catch (e) { /* 量不出来就当没问题 */ }
    // 越界：只看带定位/固定尺寸的那几类（div/button/input/span.svg）
    try {
      const kids = panel.querySelectorAll('button,input,select,textarea,span,svg,a');
      for (let i = 0; i < kids.length && bad.length < 8; i++) {
        const n = kids[i];
        if (!visible(n)) continue;
        const r = n.getBoundingClientRect();
        if (!r.width) continue;
        const overRight = Math.round(r.right - (bound.x + bound.w));
        const overBottom = Math.round(r.bottom - (bound.y + bound.h));
        if (overRight > 2 || overBottom > 2) {
          /*
           * 落在滚动容器里的那一边不算：滚出来看不见是滚动区的常态。
           * 两条轴各自判 —— 横向在滚动容器里、纵向越界的那种（真贴到框外）仍要报。
           */
          const inScrollX = overRight > 2 ? scrolledAncestor(n, 'x') : null;
          const inScrollY = overBottom > 2 ? scrolledAncestor(n, 'y') : null;
          const stillBad = (overRight > 2 && !inScrollX) || (overBottom > 2 && !inScrollY);
          if (!stillBad) continue;
          bad.push({
            kind: '越界',
            node: String(n.tagName || '').toLowerCase() + '.' + classesOf(n),
            over: '右 ' + overRight + ' / 下 ' + overBottom,
            text: clean(n.innerText || n.value || n.getAttribute('title') || '', 50),
          });
        }
      }
    } catch (e) { /* 同上 */ }
    return { bad, clippedY, scrollers };
  };

  const out = {
    vw: 0, vh: 0, dpr: 1, scrollY: 0,
    strips: [], panels: [], overlays: [], issues: [],
  };
  try {
    out.vw = document.documentElement.clientWidth;
    out.vh = document.documentElement.clientHeight;
    out.dpr = window.devicePixelRatio || 1;
    out.scrollY = Math.round(window.scrollY || 0);
  } catch (e) { /* 空文档 */ }

  // ── 标签组：谁和谁叠在一起，现在显示的是哪一块 ──
  try {
    const strips = document.querySelectorAll('[data-tab-id]');
    for (let i = 0; i < strips.length; i++) {
      const strip = strips[i];
      const holder = strip.querySelector('.tabs');
      if (!holder) continue; // 右栏 / 别的带 data-tab-id 的容器不算停靠组
      const tabs = [];
      const tabEls = holder.querySelectorAll('[data-panel-id]');
      for (let k = 0; k < tabEls.length; k++) {
        const tb = tabEls[k];
        if (tb.getAttribute('data-panel-idx') == null) continue;
        tabs.push({
          id: String(tb.getAttribute('data-panel-id') || ''),
          idx: Number(tb.getAttribute('data-panel-idx')),
          on: /is-on/.test(String(tb.getAttribute('class') || '')),
          title: clean(tb.querySelector('.tab-title') ? tb.querySelector('.tab-title').textContent : tb.innerText, 40),
          rect: rectOf(tb),
        });
      }
      out.strips.push({ id: String(strip.getAttribute('data-tab-id') || ''), rect: rectOf(strip), tabs });
    }
  } catch (e) { out.issues.push('标签组读不出：' + e.message); }

  // ── 面板本体：矩形、是否真的在画、内容装不装得下 ──
  try {
    const surfaces = document.querySelectorAll('.panel-surface[data-panel-id]');
    for (let i = 0; i < surfaces.length; i++) {
      const s = surfaces[i];
      const id = String(s.getAttribute('data-panel-id') || '');
      if (only && id !== only) continue;
      const r = rectOf(s);
      const vis = visible(s);
      const item = { id, rect: r, visible: vis, scrollY: 0, scrollH: 0, clientH: 0, bad: [], outline: [], text: '' };
      let sc = null;
      try { sc = s.querySelector('.panel-scroll') || null; } catch (e) { sc = null; }
      if (sc) {
        item.scrollY = Math.round(sc.scrollTop || 0);
        item.scrollH = Math.round(sc.scrollHeight || 0);
        item.clientH = Math.round(sc.clientHeight || 0);
      }
      if (vis && r) {
        const chk = overflowCheck(s, r);
        item.bad = chk.bad;
        item.scrollers = chk.scrollers || [];
        item.outline = outline(s, 260);
        if (o.text !== false) {
          const holder = sc || s;
          item.text = clean(holder ? holder.innerText : '', textMax);
        }
      }
      out.panels.push(item);
    }
  } catch (e) { out.issues.push('面板读不出：' + e.message); }

  // ── 现在压在最上面的那几层（弹窗、菜单、遮罩）—— 它们会让"点了没反应" ──
  try {
    const fixed = document.querySelectorAll('body > *');
    for (let i = 0; i < fixed.length; i++) {
      const n = fixed[i];
      const st = getComputedStyle(n);
      if (st.position !== 'fixed' && st.position !== 'absolute') continue;
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const z = Number(st.zIndex);
      if (!(z > 100)) continue;
      out.overlays.push({
        node: String(n.tagName || '').toLowerCase() + '.' + classesOf(n),
        z: st.zIndex, rect: rectOf(n), text: clean(n.innerText, 80),
      });
    }
  } catch (e) { /* 没有就算了 */ }

  return out;
};

/**
 * 单元素体检：矩形、计算样式、祖先链、命中的 CSS 规则。
 *
 * 最后一件事最值钱 —— 改 CSS 改了没反应，八成是因为"真正生效的是另一条规则"
 * （插件皮的顺序、核心样式、`@media` 里的那条、或者 `!important`）。
 * 光看源码看不出这件事，把命中的规则摊出来就一眼明白。
 */
const INSPECT = async (opt) => {
  const o = opt || {};
  const sel = String(o.selector || '');
  const props = Array.isArray(o.props) && o.props.length
    ? o.props.map(String).slice(0, 24)
    : ['display', 'position', 'width', 'height', 'margin', 'padding', 'font-size', 'font-weight',
      'color', 'background-color', 'border', 'border-radius', 'gap', 'overflow', 'overflow-x',
      'flex', 'align-items', 'justify-content', 'z-index', 'opacity', 'transform', 'box-sizing'];

  const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 240);
  const classesOf = (node) => {
    const raw = node.getAttribute ? node.getAttribute('class') || '' : '';
    return String(raw).split(/\s+/).filter(Boolean).slice(0, 5).join('.');
  };

  const scope = (() => {
    const pid = String(o.panelId || '');
    if (!pid) return document;
    const host = document.querySelector('.panel-surface[data-panel-id="' + pid.replace(/"/g, '') + '"]');
    return host || document;
  })();

  let nodes = [];
  try { nodes = Array.from(scope.querySelectorAll(sel)); } catch (e) {
    return { ok: false, error: '选择器不合法：' + sel + '（' + e.message + '）' };
  }

  const rules = [];
  try {
    const walkRules = (list, depth) => {
      for (let i = 0; i < list.length && rules.length < 40; i++) {
        const rule = list[i];
        if (rule.selectorText) {
          let hit = false;
          try { hit = nodes.some((n) => n.matches(rule.selectorText)); } catch (e) { hit = false; }
          if (hit) {
            rules.push({
              selector: clean(rule.selectorText, 120),
              body: clean(rule.style && rule.style.cssText, 260),
              important: /!important/i.test(rule.cssText || ''),
            });
          }
        }
        if (rule.cssRules && depth < 3) walkRules(rule.cssRules, depth + 1);
      }
    };
    for (let i = 0; i < document.styleSheets.length; i++) {
      try { walkRules(document.styleSheets[i].cssRules, 0); } catch (e) { /* 跨域表读不了 */ }
    }
  } catch (e) { /* 拿不到规则不影响体检 */ }

  const first = nodes[0] || null;
  if (!first) {
    return { ok: false, count: 0, error: '这块范围里没有匹配「' + sel + '」的元素。', rules };
  }

  const st = getComputedStyle(first);
  const style = {};
  for (let i = 0; i < props.length; i++) style[props[i]] = clean(st.getPropertyValue(props[i]), 90);

  const chain = [];
  let n = first;
  while (n && n.nodeType === 1 && chain.length < 8) {
    const r = (() => { try { const b = n.getBoundingClientRect(); return Math.round(b.width) + '×' + Math.round(b.height); } catch (e) { return ''; } })();
    chain.push(String(n.tagName || '').toLowerCase() + (classesOf(n) ? '.' + classesOf(n) : '') + (r ? ' ' + r : ''));
    n = n.parentElement;
  }

  const box = (() => {
    try {
      const b = first.getBoundingClientRect();
      return {
        x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height),
        scrollW: first.scrollWidth, clientW: first.clientWidth,
        scrollH: first.scrollHeight, clientH: first.clientHeight,
      };
    } catch (e) { return null; }
  })();

  return {
    ok: true,
    count: nodes.length,
    tag: String(first.tagName || '').toLowerCase(),
    cls: classesOf(first),
    text: clean(first.innerText || first.value || first.getAttribute('title') || '', 160),
    box,
    style,
    chain,
    rules,
  };
};

/**
 * 在我们自己的界面里做一下：点、双击、悬停、填、滚。
 *
 * 为什么不用系统级鼠标注入：坐标要跨"窗口位置 + 缩放倍率 + 面板自身 transform"
 * 三道换算，偏一格就点到别处（上一轮真点错过标签）。这里直接在元素上发原生事件，
 * React 的合成事件照样认（它挂在根节点上靠冒泡）。
 *
 * 填值必须走**原生 setter**：React 把 input 的 value 用 defineProperty 盖过，
 * 直接 `el.value = x` 之后框架那边认为"没变过"，onChange 不触发 —— 看着填上了，
 * 实际状态还是空的。
 */
const ACT = async (opt) => {
  const o = opt || {};
  const sel = String(o.selector || '');
  const want = String(o.text || '');
  const pid = String(o.panelId || '');

  const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 200);
  const classesOf = (node) => {
    const raw = node.getAttribute ? node.getAttribute('class') || '' : '';
    return String(raw).split(/\s+/).filter(Boolean).slice(0, 4).join('.');
  };

  const scope = (() => {
    if (!pid) return document;
    const host = document.querySelector('.panel-surface[data-panel-id="' + pid.replace(/"/g, '') + '"]');
    return host || document;
  })();

  let target = null;
  try {
    if (sel) target = scope.querySelector(sel);
  } catch (e) {
    return { ok: false, error: '选择器不合法：' + sel + '（' + e.message + '）' };
  }
  if (!target && want) {
    const W = want.toLowerCase();
    const pool = Array.from(scope.querySelectorAll('button,a,input,select,textarea,[role="button"],.tab,[data-panel-id]'));
    target = pool.find((x) => {
      const lab = (x.innerText || x.value || x.getAttribute('aria-label') || x.getAttribute('title') || x.getAttribute('placeholder') || '');
      return String(lab).toLowerCase().includes(W);
    }) || null;
  }
  if (!target) {
    return { ok: false, error: '没找到目标（选择器「' + sel + '」文字「' + want + '」）。先用 ui_snapshot 看这块面板的结构，再拿选择器。' };
  }

  const act = String(o.action || 'click');
  const r = (() => { try { const b = target.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), w: Math.round(b.width), h: Math.round(b.height) }; } catch (e) { return null; } })();
  const who = String(target.tagName || '').toLowerCase() + (classesOf(target) ? '.' + classesOf(target) : '');

  const fire = (node, type, Ctor, extra) => {
    const ev = new Ctor(type, Object.assign({ bubbles: true, cancelable: true, composed: true }, extra || {}));
    node.dispatchEvent(ev);
    return ev;
  };

  try {
    if (act === 'click' || act === 'dblclick') {
      try { target.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { /* 滚不动就算了 */ }
      fire(target, 'pointerdown', PointerEvent, { pointerId: 1, isPrimary: true, button: 0 });
      fire(target, 'mousedown', MouseEvent, { button: 0 });
      fire(target, 'pointerup', PointerEvent, { pointerId: 1, isPrimary: true, button: 0 });
      fire(target, 'mouseup', MouseEvent, { button: 0 });
      fire(target, 'click', MouseEvent, { button: 0, detail: 1 });
      if (act === 'dblclick') fire(target, 'dblclick', MouseEvent, { button: 0, detail: 2 });
      // 兜底：上面那串没接住（比如绑在 click 的某个恶习上）就让浏览器自己来一次
      if (act === 'click' && typeof target.click === 'function' && !/input|select|textarea/.test(who)) target.click();
      return { ok: true, action: act, who, text: clean(target.innerText || target.value || '', 90), rect: r };
    }

    if (act === 'hover') {
      fire(target, 'pointerover', PointerEvent, { pointerId: 1 });
      fire(target, 'mouseover', MouseEvent, {});
      fire(target, 'mousemove', MouseEvent, {});
      return { ok: true, action: act, who, rect: r };
    }

    if (act === 'focus') {
      try { target.focus(); } catch (e) { /* 不可聚焦 */ }
      return { ok: true, action: act, who, active: document.activeElement === target, rect: r };
    }

    if (act === 'type' || act === 'set') {
      const v = String(o.value == null ? '' : o.value);
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      try {
        const setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(target, v);
        else target.value = v;
      } catch (e) { target.value = v; }
      fire(target, 'input', InputEvent, { data: v, inputType: 'insertText' });
      fire(target, 'change', Event, {});
      const pressEnter = Boolean(o.enter);
      if (pressEnter) {
        ['keydown', 'keypress', 'keyup'].forEach((tn) => fire(target, tn, KeyboardEvent, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
      }
      return { ok: true, action: act, who, value: String(target.value || '').slice(0, 80), enter: pressEnter, rect: r };
    }

    if (act === 'scroll') {
      const dy = Number(o.amount) || 240;
      const host = target;
      try {
        host.scrollBy ? host.scrollBy({ top: dy, behavior: 'instantly' }) : (host.scrollTop = (host.scrollTop || 0) + dy);
      } catch (e) { host.scrollTop = (host.scrollTop || 0) + dy; }
      return { ok: true, action: act, who, scrollTop: Math.round(host.scrollTop || 0), rect: r };
    }

    return { ok: false, error: '未知动作「' + act + '」，认得的：click / dblclick / hover / focus / type / set / scroll' };
  } catch (e) {
    return { ok: false, error: '动手时出错：' + e.message, who };
  }
};

/**
 * 兜底探针（旧版）—— **留着是为了记下那条坑，别再照着它写**。
 *
 * 它用 `new Function` 在页面里动态求值，而这套界面的 CSP 里没有 `unsafe-eval`
 * （只有 `'unsafe-inline'` 与 `'wasm-unsafe-eval'`），所以页面内任何动态求值都被拒 ——
 * 实测报的就是 "Evaluating a string as JavaScript violates ... script-src"。
 * 已经改成直接注入（见下面工具 4 的实现）：`webContents.executeJavaScript` 不受 CSP 管，
 * 第二参数给 true 还会等它返回的 Promise。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 主进程这边：找窗口 → 注入 → 排版成模型读得懂的文本
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 我们自己那几扇窗 —— 认据是"地址是**工作台自己的壳**"，不是"地址像本机"。
 *
 * 为什么不能只看 `file:` / localhost：这块软件里还有**别的本地网页**在同一进程里开窗
 * （网页面板撕成浮窗、插件自己开的预览窗）。它们的地址也可能是本地文件，
 * 它们也可能带 `mode` 参数，选错窗口会得到没有面板的快照。
 *
 * 于是判据收紧成两条之一：地址里带 `renderer/index.html`（打包后的壳），
 * 或者等于开发期的 vite 地址（ENSOUL_DEV_URL）。
 */
function ownWindows() {
  const E = el();
  if (!E || !E.BrowserWindow) return [];
  const dev = String(process.env.ENSOUL_DEV_URL || '').trim();
  const isShell = (url) => {
    if (!url) return false;
    if (/renderer\/index\.html/i.test(url)) return true;
    return Boolean(dev) && url.split('?')[0].startsWith(dev.split('?')[0]);
  };
  const out = [];
  const list = E.BrowserWindow.getAllWindows();
  for (const win of list) {
    if (win.isDestroyed()) continue;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed()) continue;
    let url = '';
    try { url = String(wc.getURL() || ''); } catch (e) { continue; }
    if (!isShell(url)) continue;
    let mode = 'main';
    let panelId = '';
    try {
      const u = new URL(url);
      mode = u.searchParams.get('mode') || 'main';
      panelId = u.searchParams.get('panel') || '';
    } catch (e) { /* 地址不像 URL 时按主窗口算 */ }
    let bounds = null;
    try { bounds = win.getContentBounds(); } catch (e) { bounds = null; }
    let zoom = 1;
    try { zoom = Number(wc.getZoomFactor()) || 1; } catch (e) { zoom = 1; }
    out.push({ win, wc, mode, panelId, url, bounds, zoom });
  }
  return out;
}

/** 被筛掉的那些窗是些什么 —— 挑不到窗口时原样告诉对面，别让它猜"是不是崩了" */
function skippedWindows() {
  const E = el();
  if (!E || !E.BrowserWindow) return [];
  const out = [];
  for (const win of E.BrowserWindow.getAllWindows()) {
    try {
      if (win.isDestroyed()) continue;
      const wc = win.webContents;
      if (!wc || wc.isDestroyed()) continue;
      const url = String(wc.getURL() || '');
      let title = '';
      try { title = String(wc.getTitle() || ''); } catch (e) { title = ''; }
      out.push({ title, url: url.slice(0, 100) });
    } catch (e) { /* 读不到就跳过 */ }
  }
  return out;
}

/** 挑一扇：给了 `window` 就按 mode 匹配，否则主窗口优先 */
function pickWindow(which) {
  const all = ownWindows();
  if (!all.length) return null;
  const want = String(which || '').trim();
  if (want) {
    const hit = all.find((w) => w.mode === want) || all.find((w) => w.panelId === want);
    if (hit) return hit;
  }
  return all.find((w) => w.mode === 'main') || all[0];
}

async function run(w, fn, opt) {
  const src = callSrc(fn, opt);
  const p = w.wc.executeJavaScript(src, true);
  return await withTimeout(p, TIMEOUT_MS);
}

const pad = (n, w) => String(n).padStart(w, ' ');

/** 矩形写成一句人话：在哪、多大、右/下边缘到哪 */
const rectLine = (r) => (r ? `${r.w}×${r.h} @(${r.x},${r.y}) 右${r.x + r.w} 下${r.y + r.h}` : '（还没画出来）');

/**
 * 把快照排版成文本。
 *
 * 排版原则：先给"回答常见问题必须有的那几个数"（谁在最前、多大、滚到哪了），
 * 再给结构，最后才给正文。模型读文本是从上往下读的 —— 把正文放前面，
 * 它就会只读正文、跳过结构，然后接着猜。
 */
function renderSnapshot(snap, w, meta, opt) {
  const lines = [];
  const head = [];
  if (w.bounds) {
    head.push(`内容区 ${w.bounds.width}×${w.bounds.height}，屏幕左上 (${w.bounds.x}, ${w.bounds.y})`);
    head.push(`缩放 ${w.zoom}× —— 屏幕坐标 = 左上 + CSS坐标×${w.zoom}`);
  } else {
    head.push('内容区量不到');
  }
  lines.push(`【窗口 ${w.mode}】${head.join('；')}`);
  lines.push(`视口 ${snap.vw}×${snap.vh} CSS px（dpr ${snap.dpr}，页面滚动 ${snap.scrollY}）`);
  lines.push('');

  // ── 标签组：谁和谁叠在一起、现在显示谁 ──
  if (snap.strips.length) {
    lines.push(`【标签组】${snap.strips.length} 组`);
    for (const s of snap.strips) {
      const onTab = s.tabs.find((tb) => tb.on);
      const label = onTab ? `显示「${onTab.title || onTab.id}」` : '（没有选中的标签）';
      lines.push(`- ${rectLine(s.rect)}  ${s.tabs.length} 个标签，${label}`);
      for (const tb of s.tabs) {
        const m = meta(tb.id);
        const bits = [`${tb.on ? '▸' : ' '} ${tb.title || '(空标题)'}`, `[${m.kind || '?'}]`, `${tb.id}`];
        if (m.float) bits.push('（悬浮）');
        lines.push(`    ${bits.join('  ')}`);
      }
    }
    lines.push('');
  }

  // ── 面板本体 ──
  lines.push(`【面板】${snap.panels.length} 块画出来的面板`);
  for (const p of snap.panels) {
    const m = meta(p.id);
    const title = m.title || p.id;
    if (!p.visible) {
      lines.push(`- ${title} [${m.kind || '?'}]（这一标签此刻没显示：要么在背景组里，要么被收起了）`);
      continue;
    }
    let line = `- ${title} [${m.kind || '?'}] ${rectLine(p.rect)}`;
    if (p.clientH) {
      const rest = p.scrollH - p.clientH - p.scrollY;
      line += `｜滚动区 ${p.clientH}px 高，内容 ${p.scrollH}px，已滚 ${p.scrollY}，下面还剩 ${rest > 0 ? rest : 0}px`;
    }
    lines.push(line);
    if (p.bad.length) {
      for (const b of p.bad.slice(0, 6)) {
        lines.push(`    ⚠ ${b.kind} ${b.node}（${b.over}）${b.text ? ' "' + b.text + '"' : ''}`);
      }
    }
    if (p.scrollers && p.scrollers.length) {
      // 会滚的地方单独列：有时候"看着像坏了"只是这块没滚到位
      lines.push('    可滚区：' + p.scrollers.map((s) => `${s.node}${s.x ? ' 横+1' + s.x : ''}${s.y ? ' 纵+1' + s.y : ''}`).join('；'));
    }
    if (p.outline.length) {
      lines.push('    结构：');
      for (const l of p.outline) lines.push('      ' + l);
    }
    if (p.text) {
      lines.push('    可见文字：');
      for (const l of p.text.split(/\r?\n/).filter((x) => x.trim()).slice(0, 60)) lines.push('      ' + l);
    }
  }
  if (!snap.panels.length) lines.push('- （一块都没画出来；这块窗口可能还没加载完）');

  if (snap.overlays.length) {
    lines.push('');
    lines.push(`【压在上面的浮层】${snap.overlays.length} 层（它们会让"点了没反应"）`);
    for (const o of snap.overlays) lines.push(`- ${o.node} z=${o.z} ${rectLine(o.rect)} ${o.text ? '"' + o.text + '"' : ''}`);
  }
  if (snap.issues && snap.issues.length) {
    lines.push('');
    lines.push('【探针自述的问题】');
    for (const s of snap.issues) lines.push(`- ${s}`);
  }
  if (opt && opt.only) lines.push('', `（只看了面板 ${opt.only}）`);
  return lines.join('\n');
}

/** inspect 的排版 */
function renderInspect(res) {
  if (!res.ok && !res.count) return res.error + (res.rules && res.rules.length ? '\n\n命中的规则：\n' + renderRules(res.rules) : '');
  const lines = [];
  lines.push(`命中 ${res.count} 个元素；第一个是 ${res.tag}${res.cls ? '.' + res.cls : ''}${res.text ? ' 「' + res.text + '」' : ''}`);
  if (res.box) {
    lines.push(`矩形 ${res.box.w}×${res.box.h} @(${res.box.x},${res.box.y})；内容 ${res.box.scrollW}×${res.box.scrollH}，可视 ${res.box.clientW}×${res.box.clientH}`
      + (res.box.scrollW > res.box.clientW + 2 ? `（横向多出 ${res.box.scrollW - res.box.clientW}px）` : ''));
  }
  lines.push('');
  lines.push('计算样式：');
  for (const k of Object.keys(res.style)) {
    const v = res.style[k];
    if (v) lines.push(`  ${k}: ${v}`);
  }
  lines.push('');
  lines.push('祖先链：' + res.chain.join(' ← '));
  if (res.rules && res.rules.length) {
    lines.push('');
    lines.push(`命中的 CSS 规则（${res.rules.length} 条，按样式表顺序；最后一条通常赢）：`);
    lines.push(renderRules(res.rules));
  }
  return lines.join('\n');
}

function renderRules(rules) {
  return rules.map((r) => '  ' + r.selector + ' { ' + r.body + ' }' + (r.important ? '  ← 带 !important' : '')).join('\n');
}

/** 概览一行：点完之后界面变了什么 */
function renderAfter(snap, meta) {
  const out = [];
  for (const s of snap.strips) {
    const on = s.tabs.find((tb) => tb.on);
    if (on) out.push(`标签组现在显示「${(meta(on.id).title) || on.title || on.id}」`);
  }
  const vis = snap.panels.filter((p) => p.visible);
  if (vis.length) {
    out.push('画出来的面板：' + vis.slice(0, 8).map((p) => `${(meta(p.id).title) || p.id}[${meta(p.id).kind || '?'}] ${p.rect ? p.rect.w + '×' + p.rect.h : ''}`).join('；'));
  }
  return out.join('\n');
}

module.exports = {
  name: 'ui-probe',
  description: t('界面探针：让模型直接读到界面原生结构（矩形、可见文字、类名、溢出、命中的 CSS 规则），不必靠截图'),

  protocol: {
    summary: '把"眼前这块界面现在长什么样"变成结构化文本给模型读；顺手能在自家界面里点/填/滚，并把每次动完之后的现状回读一遍。不截图。',
    state: '（无持久状态）',
    cmd: '（无命令文件）',
    commands: {
      ui_snapshot: { window: 'string(主窗口 main / 浮窗 floating / 挂件 widget)', only: 'string(只看某块面板)', depth: 'number(结构树深度 0-8)', text: 'boolean(要不要可见文字)', textMax: 'number(每块面板文字上限)' },
      ui_inspect: { selector: 'string(CSS 选择器，必填)', panelId: 'string(限定在某块面板里找)', props: 'string[](要哪几个计算样式属性)' },
      ui_act: { action: 'click|dblclick|hover|focus|type|set|scroll', selector: 'string', text: 'string(按可见文字找)', panelId: 'string', value: 'string(type/set 用的值)', enter: 'boolean(填完按回车)', amount: 'number(scroll 的像素)' },
      ui_eval: { code: 'string(在渲染进程里跑的只读代码，最后一句是返回值)', window: 'string' },
    },
    fields: ['（无）'],
    notes: [
      '只认自己的窗口（file: / 本机地址），别人的网页走 browser-control。',
      'ui_eval 只在自家渲染进程里跑，没有 Node 权限（preload 已经收好了）。',
      '这是"看结构"的路；要真的看颜色和像素才用 computer_screenshot。',
    ],
  },

  setup(api) {
    /** 面板元数据（kind / title / 是否悬浮）—— 快照里的 id 要靠它才读得懂 */
    const metaOf = () => {
      const map = new Map();
      try {
        for (const p of api.panels() || []) {
          if (!p || !p.id) continue;
          map.set(p.id, { kind: p.kind || '', title: p.title || '', float: Boolean(p.float) });
        }
      } catch (e) { /* 拿不到就当没有 */ }
      return map;
    };

    // ── 工具 1：界面现状 ──
    api.addTool({
      name: 'ui_snapshot',
      level: 'read',
      kits: ['dev', 'design'],
      description: t('读当前界面（这块软件自己的窗口）的原生结构：每块面板的矩形、此刻是否真在显示、滚动区还剩多少、哪几处横向溢出/越界、标签组谁显示着、以及每块面板的可见文字与类名结构树。')
        + t('**改界面前先看它** —— 比截图准：不靠像素猜，`scrollWidth>clientWidth`、元素跑到框外两像素这种事它会直接报出来。')
        + t('参数：only（只看某块面板的 id）、window（main/floating/widget，默认主窗口）、depth（结构树深度，默认 3）、text（要不要可见文字，默认要）。'),
      parameters: {
        type: 'object',
        properties: {
          only: { type: 'string', description: t('只看这一块面板（面板 id；不传就看全部）') },
          window: { type: 'string', description: t('哪扇窗：main（主窗口，默认）/ floating / widget / 或者面板 id') },
          depth: { type: 'number', description: t('结构树深度，默认 3，最多 8 —— 调大看得更细但更长') },
          text: { type: 'boolean', description: t('要不要把可见文字带回来，默认 true') },
          textMax: { type: 'number', description: t('每块面板最多带多少字，默认 2400') },
        },
      },
    }, async (args, ctx) => {
      const w = pickWindow(args && args.window);
      if (!w) {
        // 挑不到窗口时把"看见的窗都是什么"交出去 —— 空着一句"还没有窗口"最费钱
        const seen = skippedWindows();
        return t('现在没有可读的工作台窗口。这一刻进程里开着 {n} 扇窗：', { n: seen.length })
          + (seen.length ? '\n' + seen.map((s) => `- 「${s.title || '(无标题)'}」 ${s.url}`).join('\n') : '')
          + t('\n它们都不是工作台自己的壳（要地址里带 `renderer/index.html`，或开发期的 vite 地址）。'
            + '如果主窗口明明开着，说明它还在加载 —— 等一秒再试。');
      }
      /*
       * 默认**看整扇窗**，不是只看发起调用的那面板。
       * 这一条是被真实需求改过来的：改一个插件面板的样式时，助手要找的正是
       * "别的面板现在长什么样" —— 默认收窄到自己那块，快照就只剩个对话区，
       * 于是"看不到工作流页"这种事故会原样重演一遍。
       */
      const only = String((args && args.only) || '').trim() || undefined;
      const opt = {
        only,
        depth: args && args.depth != null ? Number(args.depth) : 3,
        text: args && args.text !== undefined ? Boolean(args.text) : true,
        textMax: args && args.textMax != null ? Number(args.textMax) : 2400,
      };
      let snap;
      try {
        snap = await run(w, PROBE, opt);
      } catch (e) {
        return t('读不出来：') + (e && e.message ? e.message : String(e));
      }
      const meta = metaOf();
      return renderSnapshot(snap, w, (id) => meta.get(id) || {}, opt);
    });

    // ── 工具 2：某个元素到底吃到了哪条样式 ──
    api.addTool({
      name: 'ui_inspect',
      level: 'read',
      kits: ['dev', 'design'],
      description: t('体检界面上某个元素：矩形、内容/可视尺寸差、计算样式、祖先链，以及**所有命中它的 CSS 规则**（按样式表顺序，最后一条通常赢；带 !important 会标出来）。')
        + t('"改了 CSS 却没反应"就查它 —— 真正生效的往往不是你以为的那条。'),
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: t('CSS 选择器，如 .cm-tabs 或 .cm-wf-sel') },
          panelId: { type: 'string', description: t('只在这块面板里找（不传就在整个窗口里找）') },
          props: { type: 'array', items: { type: 'string' }, description: t('要哪几个计算样式属性（默认给一整套常用的）') },
          window: { type: 'string', description: t('哪扇窗，默认主窗口') },
        },
        required: ['selector'],
      },
    }, async (args) => {
      const sel = String((args && args.selector) || '').trim();
      if (!sel) return t('要给一个 selector。');
      const w = pickWindow(args && args.window);
      if (!w) return t('现在没有可读的窗口。');
      let res;
      try {
        res = await run(w, INSPECT, { selector: sel, panelId: String((args && args.panelId) || ''), props: args && args.props });
      } catch (e) {
        return t('读不出来：') + (e && e.message ? e.message : String(e));
      }
      return renderInspect(res);
    });

    // ── 工具 3：在自家界面里动一下（动完立刻回读）──
    api.addTool({
      name: 'ui_act',
      level: 'full',
      kits: ['dev', 'design'],
      description: t('在这块软件自己的界面里点一下 / 双击 / 悬停 / 聚焦 / 填值 / 滚动，然后**立刻回读一次现状**告诉你界面变了什么。')
        + t('按 selector 或 visible 文字（text）找目标；填值走原生 setter，React 的 onChange 会正常触发。')
        + t('比系统级鼠标注入准：不用把窗口位置和缩放倍率折进坐标，也不会点到旁的窗口。'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['click', 'dblclick', 'hover', 'focus', 'type', 'set', 'scroll'], description: t('动作，默认 click') },
          selector: { type: 'string', description: t('目标元素的选择器（优先用它）') },
          text: { type: 'string', description: t('退一步：按可见文字找（按钮标题、标签名）') },
          panelId: { type: 'string', description: t('只在这块面板里找（默认就是发起这次调用的那块）') },
          value: { type: 'string', description: t('type / set 要填的值') },
          enter: { type: 'boolean', description: t('填完补一次回车') },
          amount: { type: 'number', description: t('scroll 滚多少像素，默认 240') },
          window: { type: 'string', description: t('哪扇窗，默认主窗口') },
        },
      },
    }, async (args, ctx) => {
      const w = pickWindow(args && args.window);
      if (!w) return t('现在没有可操作的窗口。');
      const panelId = String((args && args.panelId) || (ctx && ctx.panelId) || '');
      let res;
      try {
        res = await run(w, ACT, {
          action: String((args && args.action) || 'click'),
          selector: String((args && args.selector) || ''),
          text: String((args && args.text) || ''),
          panelId,
          value: args && args.value != null ? String(args.value) : '',
          enter: Boolean(args && args.enter),
          amount: args && args.amount != null ? Number(args.amount) : 240,
        });
      } catch (e) {
        return t('动不了：') + (e && e.message ? e.message : String(e));
      }
      if (!res.ok) return t('没成：') + (res.error || '未知原因');
      // 动完之后回读一次：点标签、开菜单这类事的结果全在"现在显示谁"上
      let after = '';
      try {
        // 留一帧给 React 提交（它每次 setState 都在微任务后批量提交）
        await new Promise((r) => setTimeout(r, 120));
        const snap = await run(w, PROBE, { depth: 0, text: false });
        after = renderAfter(snap, (id) => (metaOf().get(id) || {}));
      } catch (e) {
        after = t('（回读失败：') + (e && e.message ? e.message : String(e)) + '）';
      }
      const head = `${t('已')}${res.action} ${res.who}`
        + (res.text ? ` "${res.text}"` : '')
        + (res.rect ? ` @(${res.rect.x},${res.rect.y}) ${res.rect.w}×${res.rect.h}` : '')
        + (res.value !== undefined ? ` → 值现在「${res.value}」` : '')
        + (res.scrollTop !== undefined ? ` → 滚到 ${res.scrollTop}px` : '');
      return head + (after ? '\n\n' + after : '');
    });

    // ── 工具 4：兜底探针（拿具体数值）──
    api.addTool({
      name: 'ui_eval',
      level: 'full',
      kits: ['dev', 'design'],
      description: t('在这块软件自己的界面（渲染进程）里跑一段只读代码，拿回它的返回值（JSON）。')
        + t('用来量截图看不出来的东西：某个 SVG 的实际描边色、一张图的自然尺寸、某个容器里第几行被 overflow:hidden 裁了。')
        + t('拿不到 Node、拿不到 fs —— preload 已经把这些关掉了。写改动请走源码和构建，不要用它改界面。'),
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: t('要跑的代码；最后一句就是返回值（可以是 await 的表达式）') },
          window: { type: 'string', description: t('哪扇窗，默认主窗口') },
        },
        required: ['code'],
      },
    }, async (args) => {
      const code = String((args && args.code) || '').trim();
      if (!code) return t('要给一段 code。');
      const w = pickWindow(args && args.window);
      if (!w) return t('现在没有可跑的窗口。');
      /*
       * 直接把它当**注入源码**执行，而不是传进一个探针函数里用 `new Function` 求值 ——
       * 这块界面的 CSP 没有 `unsafe-eval`，页面内动态求值一律被拒
       * （实测报 "Evaluating a string as JavaScript violates ... script-src"）。
       * `executeJavaScript` 自己不受 CSP 管，给 true 还会等返回的 Promise。
       */
      let raw;
      try {
        raw = await withTimeout(w.wc.executeJavaScript('(async () => {\n' + code + '\n})()', true), TIMEOUT_MS);
      } catch (e) {
        return t('跑不动：') + (e && e.message ? e.message : String(e));
      }
      let json = null;
      try {
        json = JSON.parse(JSON.stringify(raw === undefined ? null : raw));
      } catch (e) {
        json = String(raw).slice(0, 2000);
      }
      return '```json\n' + JSON.stringify(json, null, 2) + '\n```';
    });

    const wins = ownWindows().length;
    api.log(t('界面探针就绪：能读 ') + wins + t(' 扇窗口的原生结构（不截图）。'));
  },

  dispose() {
    // 没有定时器、没有外部进程：探针每次都是"注入一次、拿回一次",不需要收拾
  },
};
