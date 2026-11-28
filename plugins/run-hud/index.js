/** 屏幕角落的运行浮窗。系统窗口管理与渲染页通过窄 IPC 交换状态。 */
const path = require('path');
const { HudSurface, fitBounds } = require('./window-surface');

/** 测试环境（纯 node）里没有 electron，拿不到就什么都不做 */
let el = null;
try {
  el = require('electron');
} catch {
  el = null;
}

/** 每秒检查窗口几何和活动进度，完全空闲时降低面板扫描频率。 */
const TICK = 1000;
const IDLE_SCAN_MS = 10_000;
/** 最多列几条 —— 再多就成了墙，HUD 是瞥一眼不是清单 */
const ROWS_MAX = 3;
const ROW_H = 26;
const HUD_W = 260;
const DOT_W = 32;
const DOT_H = 32;
const JUMP_CHANNEL = 'run-hud:jump';
const CLOSE_CHANNEL = 'run-hud:close';
const LAYOUT_CHANNEL = 'run-hud:layout';
const ACTION_CHANNEL = 'run-hud:action';
const ACTIVITY_CHANNEL = 'run-hud:activity';
let disposeCurrent = null;

const PARAMS = {
  /**
   * 开关：关 = 浮窗彻底不出现（永久，重启也在）。开 = 一直显示，没任务时收起成点。
   *
   * 设置面板和浮窗关闭按钮共用此设置。
   */
  enabled: { label: t('启用运行浮窗'), type: 'bool', default: false, hint: t('关掉后彻底不出现；开着则常驻，没任务时收起成一个小圆点') },
  onTop: { label: t('常驻置顶'), type: 'bool', default: true, hint: t('压在所有程序上面') },
  corner: {
    label: t('停在哪个角'),
    type: 'select',
    default: 'br',
    options: [
      { value: 'br', label: t('右下') },
      { value: 'bl', label: t('左下') },
      { value: 'tr', label: t('右上') },
      { value: 'tl', label: t('左上') },
    ],
  },
};

/** 一屏之内的 HTML。整页就这点东西：窗口自己画，不依赖任何面板/停靠树 */
function pageHtml() {
  return `<!doctype html>
<html lang="zh-CN" class="awaiting-show">
<head>
  <meta charset="utf-8">
  <title>Ensoul 浮窗</title>
  <style>
    *{box-sizing:border-box}
    [hidden]{display:none!important}
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;
      font:12px/1.4 system-ui,"Microsoft YaHei",sans-serif;color:#edf3ff;user-select:none}
    button{font:inherit;color:inherit;cursor:pointer;-webkit-app-region:no-drag}
    button:focus-visible{outline:1px solid #a9d1ff;outline-offset:-2px}
    .dot{display:grid;place-items:center;width:${DOT_W}px;height:${DOT_H}px;padding:0;
      border:1px solid #829abe8a;border-radius:50%;background:#171f2eea;transform-origin:center}
    .dot:hover,.dot:focus-visible{background:#293a54;border-color:#acc8ed}
    .dot-core{width:10px;height:10px;border-radius:50%;background:#8dbffd;
      box-shadow:0 0 0 4px #8dbffd26}
    .dot[data-state="running"] .dot-core{background:#98e2b9;box-shadow:0 0 0 4px #98e2b92e}
    .dot[data-state="approval"] .dot-core{background:#ffc481;box-shadow:0 0 0 4px #ffc48130}
    /* 主进程最多分配 360 DIP；卡片超出时只滚动列表。 */
    .card{position:relative;display:flex;flex-direction:column;width:${HUD_W}px;max-width:100%;max-height:360px;padding:7px 9px 9px;
      border:1px solid #8ea9d34f;border-radius:15px;background:#171f2ef5;
      --origin-x:${DOT_W / 2}px;--origin-y:${DOT_H / 2}px;
      transform-origin:var(--origin-x) var(--origin-y)}
    .card[data-origin$="r"]{--origin-x:calc(100% - ${DOT_W / 2}px)}
    .card[data-origin^="b"]{--origin-y:calc(100% - ${DOT_H / 2}px)}
    .card.urgent{border-color:#a47c576e}
    /* 原生点击轮廓从首帧起就是整张卡，边缘和按钮在入场时保持原位。 */
    .card.animate{animation:expand 160ms cubic-bezier(.2,.65,.25,1)}
    .card.animate::before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;opacity:0;
      background:radial-gradient(ellipse at var(--origin-x) var(--origin-y),#8dbffd38,transparent 70%);
      animation:origin-glow 160ms ease-out}
    .dot.animate{animation:collapse 150ms cubic-bezier(.2,.65,.25,1)}
    .dot.animate .dot-core{animation:dot-pulse 150ms cubic-bezier(.2,.65,.25,1)}
    .awaiting-show .animate,.awaiting-show .card.animate::before,.awaiting-show .dot.animate .dot-core{animation-play-state:paused}
    @keyframes expand{from{opacity:.80}to{opacity:1}}
    @keyframes origin-glow{from{opacity:1}to{opacity:0}}
    @keyframes collapse{
      from{opacity:.82}
      to{opacity:1}
    }
    @keyframes dot-pulse{
      from{transform:scale(.81)}
      to{transform:none}
    }
    .top{display:flex;flex:none;align-items:center;gap:3px;height:28px;margin-bottom:6px}
    .content{min-height:0;overflow-y:auto;overscroll-behavior-y:contain;scrollbar-width:thin;
      scrollbar-color:#526784 transparent;-webkit-app-region:no-drag}
    .drag{display:flex;flex:1;align-items:center;min-width:0;height:100%;gap:7px;
      padding-left:4px;overflow:hidden;white-space:nowrap;-webkit-app-region:drag}
    .grip{flex:none;width:8px;height:12px;background:radial-gradient(circle,#889bb6 1px,transparent 1.2px) 0 0/4px 4px}
    .label{overflow:hidden;text-overflow:ellipsis;font-size:11px;font-weight:650;letter-spacing:.02em}
    .control{display:grid;place-items:center;width:26px;height:26px;flex:none;padding:0;
      border:1px solid transparent;border-radius:6px;background:transparent;color:#b8c7df;font-size:16px}
    .control:hover,.control:focus-visible{color:#f1f6ff;background:#344660;border-color:#57708d}
    .control.close:hover,.control.close:focus-visible{color:#ffe3df;background:#653c46;border-color:#9c515b}
    .list:empty{display:none}
    .list:not(:empty) + .list:not(:empty){margin-top:4px;padding-top:4px;border-top:1px solid #829abe33}
    .row{display:flex;align-items:center;gap:7px;width:100%;height:${ROW_H}px;
      padding:0 5px;border:0;border-radius:4px;background:transparent;text-align:left}
    .row:hover,.row:focus-visible{background:#ffffff16}
    .name,.step{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .name{flex:1;font-size:11px}
    .step{max-width:35%;font-size:10px;color:#aabbd5}
    .time{flex:none;color:#aabbd5;font-size:10px;font-variant-numeric:tabular-nums}
    .ask{color:#ffcf99}
    .ask::before{content:"";width:6px;height:6px;flex:none;border-radius:50%;background:#ffc481}
    .more,.empty{color:#aabbd5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .more{padding:2px 5px 0;font-size:10px}
    .empty{padding:6px 5px 8px;border-top:1px solid #829abe33;font-size:11px}
    @media(prefers-reduced-motion:reduce){.card.animate,.card.animate::before,.dot.animate,.dot.animate .dot-core{animation:none}}
  </style>
</head>
<body>
  <button class="dot animate" id="hud-dot" type="button" aria-expanded="false" aria-controls="hud-card"
    title="展开 Ensoul 浮窗" aria-label="展开 Ensoul 浮窗"><span class="dot-core"></span></button>
  <section class="card" id="hud-card" aria-label="Ensoul 浮窗" data-origin="br" hidden>
    <div class="top">
      <div class="drag" id="hud-drag" title="拖动浮窗"><span class="grip" aria-hidden="true"></span><span class="label" id="hud-label">Ensoul</span></div>
      <button class="control" id="hud-open" type="button" title="打开 Ensoul" aria-label="打开 Ensoul">↗</button>
      <button class="control" id="hud-collapse" type="button" title="收起浮窗（Esc）" aria-label="收起浮窗">−</button>
      <button class="control close" id="hud-close" type="button" title="关闭浮窗" aria-label="关闭浮窗">×</button>
    </div>
    <div class="content" id="hud-content">
      <div class="list" id="hud-asks"></div>
      <div class="list" id="hud-rows"></div>
      <div class="more" id="hud-more" hidden></div>
      <div class="empty" id="hud-empty">暂无运行中的会话</div>
    </div>
  </section>
  <script>
    (() => {
      const bridge = window.hudBridge || {};
      const byId = (id) => document.getElementById(id);
      const dot = byId('hud-dot');
      const card = byId('hud-card');
      const open = byId('hud-open');
      const askList = byId('hud-asks');
      const runList = byId('hud-rows');
      const label = byId('hud-label');
      const remaining = byId('hud-more');
      const empty = byId('hud-empty');
      const state = { dot: true, rows: [], asks: [], more: 0, total: 0 };
      let layoutKey = '';
      let renderedAsks;

      function setText(element, value) {
        if (element.textContent !== value) element.textContent = value;
      }

      function updateRows(list, rows, isAsk) {
        const nodes = new Map(Array.from(list.children, (button) => [button.dataset.pid, button]));
        let next = list.firstElementChild;
        for (const row of rows) {
          const id = String(row.panelId || '');
          if (!id) continue;
          let button = nodes.get(id);
          if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            button.className = isAsk ? 'row ask' : 'row';
            button.dataset.pid = id;
            for (const className of isAsk ? ['name'] : ['name', 'step', 'time']) {
              const span = document.createElement('span');
              span.className = className;
              button.append(span);
            }
          }
          const title = String(row.title || id);
          button.title = isAsk ? '处理审批 · ' + title : '跳到会话 · ' + title;
          setText(button.firstElementChild, isAsk ? title + ' 等你确认' : title);
          if (!isAsk) {
            setText(button.children[1], String(row.step || '刚开跑'));
            setText(button.children[2], String(row.elapsed || ''));
          }
          if (button !== next) list.insertBefore(button, next);
          next = button.nextElementSibling;
          nodes.delete(id);
        }
        for (const button of nodes.values()) button.remove();
      }

      function render() {
        const { rows, asks, more, total } = state;
        const collapsed = state.dot;
        if (dot.hidden === collapsed) {
          const previous = collapsed ? card : dot;
          const current = collapsed ? dot : card;
          const restoreFocus = previous.contains(document.activeElement);
          previous.hidden = true;
          previous.classList.remove('animate');
          current.classList.add('animate');
          current.hidden = false;
          dot.setAttribute('aria-expanded', String(!collapsed));
          if (restoreFocus) (collapsed ? dot : open).focus();
        }
        dot.dataset.state = asks.length ? 'approval' : total ? 'running' : 'idle';
        const summary = [
          total ? total + ' 个会话在跑' : '',
          asks.length ? asks.length + ' 待确认' : '',
        ].filter(Boolean).join(' · ');
        const dotLabel = summary ? '展开 Ensoul 浮窗 · ' + summary : '展开 Ensoul 浮窗';
        dot.title = dotLabel;
        dot.setAttribute('aria-label', dotLabel);

        if (!collapsed) {
          card.classList.toggle('urgent', Boolean(asks.length));
          setText(label, summary || 'Ensoul');
          if (renderedAsks !== asks) {
            updateRows(askList, asks, true);
            renderedAsks = asks;
          }
          updateRows(runList, rows, false);
          empty.hidden = Boolean(asks.length || total);
          remaining.hidden = !more;
          if (more) setText(remaining, '另有 ' + more + ' 个未列出');
        }

        const key = [collapsed, asks.length, rows.length, Boolean(more)].join(':');
        if (key !== layoutKey) {
          layoutKey = key;
          // offsetHeight reports the natural card size and ignores the entrance transform.
          bridge.layout?.({ asks: asks.length, rows: rows.length, more: Number(Boolean(more)),
            dot: collapsed, cardH: collapsed ? 0 : card.offsetHeight });
        }
      }

      window.__hud = (update = {}) => {
        if (Array.isArray(update.rows)) {
          state.rows = update.rows.slice(0, ${ROWS_MAX});
          state.more = Math.max(0, Number(update.more) || 0);
          state.total = Math.max(state.rows.length + state.more, Number(update.total) || 0);
        }
        if (Array.isArray(update.asks)) state.asks = update.asks;
        if (typeof update.dot === 'boolean') state.dot = update.dot;
        if (['tl', 'tr', 'bl', 'br'].includes(update.origin)) {
          card.dataset.origin = update.origin;
          card.style.setProperty('--origin-x', Number.isFinite(update.originX) ? update.originX + 'px' : '');
          card.style.setProperty('--origin-y', Number.isFinite(update.originY) ? update.originY + 'px' : '');
        }
        render();
      };

      let press = null;
      document.addEventListener('pointerdown', (event) => {
        const button = event.target.closest('button');
        if (event.button === 0 && event.isPrimary && button) {
          press = { button, id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
        }
      });
      document.addEventListener('pointermove', (event) => {
        if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) {
          press.moved = true;
        }
      });
      document.addEventListener('pointercancel', () => { press = null; });
      document.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        const moved = event.detail > 0 && press?.button === button && press.moved;
        press = null;
        if (!button || moved) return;
        if (button === dot) bridge.action?.('expand');
        else if (button === open) bridge.action?.('open-main');
        else if (button.id === 'hud-collapse') bridge.action?.('collapse');
        else if (button.id === 'hud-close') bridge.close?.();
        else if (button.dataset.pid) bridge.jump?.(button.dataset.pid);
      });
      document.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        bridge.action?.('menu');
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !card.hidden) {
          event.preventDefault();
          bridge.action?.('collapse');
        } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          bridge.action?.('menu');
        }
      });

      async function pollAsks() {
        if (!bridge.asks) return;
        try {
          const list = await bridge.asks();
          if (Array.isArray(list) && JSON.stringify(list) !== JSON.stringify(state.asks)) {
            window.__hud({ asks: list });
          }
        } catch {
          // The workspace may be switching. The next poll can recover.
        }
        setTimeout(pollAsks, 2000);
      }
      bridge.whenShown?.(() => document.documentElement.classList.remove('awaiting-show'));
      render();
      bridge.ready?.();
      pollAsks();
    })();
  </script>
</body>
</html>`;
}

function human(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + (s % 60 ? ' ' + (s % 60) + 's' : '');
  return Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
}

module.exports = {
  params: PARAMS,
  name: 'run-hud',
  description: t('查看运行中的会话和待确认事项，点击小圆点展开。'),

  setup(api) {
    globalThis.__runHudTeardown?.();
    let win = null;
    let surface = null;
    let timer = null;
    let disposed = false;
    let muted = api.param('enabled') !== true;
    let readyAt = 0;
    let activityWake = false;
    let lastIdleScan = null;
    let pendingPaint = null;
    let painted = '';
    let contentH = 100;
    let askCount = 0;
    let manualMode = null;
    let dragging = false;
    let displayPoint = null;
    let lastJump = null;
    const onTop = api.param('onTop') !== false;
    const corner = String(api.param('corner') || 'br');
    const headless = typeof api.headless === 'boolean' ? api.headless
      : ['1', 'true', 'yes', 'on'].includes(String(process.env.ENSOUL_HEADLESS ?? '').trim().toLowerCase())
        || process.argv.includes('--headless');
    const canShow = Boolean(el?.BrowserWindow) && !headless;
    const unavailable = () => JSON.stringify({
      ok: false, headless: true, visible: false, watching: false, message: t('无头模式下无法使用运行浮窗。'),
    });
    let saved;

    function savedPosition() {
      if (!saved) {
        const s = api.state.load({}) || {};
        const has = typeof s.x === 'number' && typeof s.y === 'number';
        saved = { x: has ? s.x : null, y: has ? s.y : null, dragged: Boolean(s.dragged) };
      }
      return saved;
    }

    // 进度取自会话自己的 LiveTask，面板上的 live 字段保存上下文用量。
    function liveOf(panelId) {
      try {
        const list = api.live?.list?.(panelId);
        return Array.isArray(list) ? list.find(item => item && (item.label || item.note)) || null : null;
      } catch {
        return null;
      }
    }

    // 开场或收尾可能暂时没有 liveTurn。保留这一轮首次看到的时间，停跑后立即清掉。
    const seenStarts = new Map();

    function runningPanels() {
      const now = Date.now();
      const active = new Set();
      const running = [];
      for (const panel of api.panels() || []) {
        if (!panel || !api.isRunning(panel.id)) continue;
        active.add(panel.id);
        // liveTurn 是这一轮助手消息本身，createdAt 来自主进程的开工时间。
        const createdAt = panel.liveTurn?.createdAt;
        const at = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : seenStarts.get(panel.id) ?? now;
        seenStarts.set(panel.id, at);
        running.push({ panel, at });
      }
      for (const id of seenStarts.keys()) {
        if (!active.has(id)) seenStarts.delete(id);
      }

      return running;
    }

    function snapshot(running = runningPanels()) {
      const now = Date.now();
      // 最新开工优先，只为显示的行读取模型主动上报的进度。
      running.sort((a, b) => b.at - a.at);
      const rows = running.slice(0, ROWS_MAX).map(({ panel, at }) => {
        const progress = liveOf(panel.id);
        const live = progress ? String(progress.label || '') + (progress.note ? ' · ' + String(progress.note) : '') : '';
        const pct = progress && typeof progress.percent === 'number' ? Math.max(0, Math.min(100, progress.percent)) : -1;
        return {
          panelId: panel.id,
          title: String(panel.title || panel.id).slice(0, 12),
          step: String(live || t('干活中')).slice(0, 40),
          at,
          elapsed: human(now - at),
          pct,
        };
      });
      const total = running.length;
      const more = total - rows.length;
      return { rows, more, total };
    }

    function boundsFor(width, height) {
      let anchor = null;
      if (saved.dragged && Number.isFinite(saved.x) && Number.isFinite(saved.y)) anchor = { x: saved.x, y: saved.y };
      displayPoint ??= el.screen.getCursorScreenPoint();
      return fitBounds(el.screen, anchor, width, height, corner, displayPoint);
    }

    function invalidatePaint() {
      pendingPaint = null;
      painted = '';
    }

    function ensureWindow() {
      if (win && !win.isDestroyed()) return win;
      if (!canShow || muted || disposed) return null;
      savedPosition();
      const w = new el.BrowserWindow({
        ...boundsFor(DOT_W, DOT_H), useContentSize: true, thickFrame: false,
        show: false, frame: false, transparent: true, hasShadow: false, resizable: false,
        movable: true, focusable: true, minimizable: false, maximizable: false, fullscreenable: false,
        skipTaskbar: true, alwaysOnTop: onTop, title: 'run-hud',
        type: process.platform === 'win32' ? undefined : 'panel',
        webPreferences: { nodeIntegration: false, contextIsolation: true, zoomFactor: 1,
          preload: path.join(__dirname, 'preload.js') },
      });
      win = w;
      surface = new HudSurface(w);
      readyAt = 0;
      invalidatePaint();
      w.setAlwaysOnTop(onTop, 'floating');
      w.on('will-move', () => { dragging = true; });
      w.on('moved', () => {
        if (w !== win || !dragging) return;
        dragging = false;
        const [x, y] = w.getPosition();
        Object.assign(saved, { x, y, dragged: true });
        api.state.save({ ...api.state.load({}), ...saved });
        tick();
      });
      const unload = () => {
        if (win !== w) return;
        readyAt = 0;
        invalidatePaint();
        surface.hide();
      };
      w.webContents.on('did-start-loading', unload);
      w.webContents.on('render-process-gone', unload);
      w.on('closed', () => {
        if (win !== w) return;
        win = surface = null;
        closeHud();
      });
      w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(pageHtml())).catch(unload);
      return w;
    }

    function tick() {
      if (muted || disposed) return;
      const target = ensureWindow();
      if (!target || !readyAt || dragging) return;
      let running = [];
      const now = Date.now();
      const idleFor = lastIdleScan === null ? Infinity : now - lastIdleScan;
      if (!activityWake || askCount || idleFor < 0 || idleFor >= IDLE_SCAN_MS) {
        running = runningPanels();
        lastIdleScan = running.length || askCount ? null : now;
      }
      const active = running.length > 0 || askCount > 0;
      if (manualMode) {
        // 新指令由首次处理它的 tick 认领，之后活动状态再变时恢复自动模式。
        if (manualMode.active === undefined) manualMode.active = active;
        else if (manualMode.active !== active) manualMode = null;
      }
      const dot = manualMode ? manualMode.mode === 'collapsed' : !active;
      if (pendingPaint) {
        pendingPaint.nextDot = dot;
        return;
      }
      const bounds = boundsFor(dot ? DOT_W : HUD_W, dot ? DOT_H : contentH);
      const scale = el.screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y }).scaleFactor;
      if (target.webContents.getZoomFactor() !== 1) target.webContents.setZoomFactor(1);
      if (!surface.prepare(bounds, dot, scale)) { invalidatePaint(); return; }

      // 拖到边缘后卡片会向内让位，圆心可能落在卡片中间。
      const dotBounds = saved.dragged && !dot ? boundsFor(DOT_W, DOT_H) : null;
      // 审批由页面通过 chat:asks 订阅。主进程只发运行数据，避免覆盖它。
      const snap = dot ? { rows: [], more: 0, total: running.length } : snapshot(running);
      const data = JSON.stringify({
        ...snap, dot, origin: saved.dragged ? 'tl' : corner,
        ...(dotBounds && {
          originX: dotBounds.x + DOT_W / 2 - bounds.x,
          originY: dotBounds.y + DOT_H / 2 - bounds.y,
        }),
      });
      if (painted === data) { surface.reveal(); return; }
      // 同一页面一次只绘一帧。渲染缓慢时合并其间的计时更新，保留最后的交互意图。
      const frame = { nextDot: undefined };
      pendingPaint = frame;
      target.webContents.executeJavaScript(`typeof window.__hud === 'function' && (window.__hud(${data}), document.getElementById('hud-card')?.offsetHeight || true)`)
        .then(ok => {
          if (pendingPaint !== frame || target !== win) return;
          if (!ok) { invalidatePaint(); surface.hide(); return; }
          painted = data;
          if (!dot && typeof ok === 'number') {
            const natural = Math.max(44, Math.min(360, Math.ceil(ok)));
            if (natural !== contentH) {
              contentH = natural;
              pendingPaint = null;
              tick();
              return;
            }
          }
          if (frame.nextDot === undefined || frame.nextDot === dot) surface.reveal();
          pendingPaint = null;
          if (frame.nextDot !== undefined) tick();
        }).catch(() => {
          if (pendingPaint !== frame || target !== win) return;
          invalidatePaint();
          surface.hide();
        });
    }

    function startHud() {
      if (!canShow || disposed || muted) return;
      if (!timer) {
        for (const [channel, fn] of listeners) el.ipcMain?.on(channel, fn);
        timer = setInterval(tick, TICK);
        timer.unref?.();
      }
      tick();
    }

    function stopHud() {
      if (timer) {
        clearInterval(timer);
        for (const [channel, fn] of listeners) el.ipcMain?.removeListener(channel, fn);
        timer = null;
      }
      invalidatePaint();
      const old = win;
      win = surface = null;
      readyAt = 0;
      activityWake = false;
      lastIdleScan = null;
      dragging = false;
      askCount = 0;
      contentH = 100;
      manualMode = null;
      if (old && !old.isDestroyed()) old.destroy();
    }

    function closeHud() {
      muted = true;
      stopHud();
      api.setParam('enabled', false);
    }

    api.addTool({
      name: 'run_hud',
      level: 'read',
      description: t('「运行浮窗」：屏幕角落一条常驻的小浮窗，显示哪些会话在跑、跑到哪一步、跑了多久。没任务时收起成一个小圆点。open=打开（永久），close=永久关闭，status=看现在什么状态。'),
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['open', 'close', 'status'], default: 'status' } },
      },
    }, (args) => {
      if (headless) return unavailable();
      const action = String(args?.action || 'status');
      if (action === 'close') {
        closeHud();
        return JSON.stringify({ ok: true, message: t('运行浮窗已永久关闭（设置里可以重新打开）。') });
      }
      if (action === 'open') {
        api.setParam('enabled', true);
        muted = false;
        startHud();
        return JSON.stringify({ ok: true, visible: Boolean(win?.isVisible()) });
      }
      if (action === 'status') {
        const snap = snapshot();
        const { dragged } = savedPosition();
        return JSON.stringify({
          ok: true,
          ver: 'interactive-hud',
          muted: muted,
          watching: Boolean(timer),
          visible: Boolean(win && !win.isDestroyed() && win.isVisible()),
          box: (() => {
            try {
              return win && !win.isDestroyed() ? win.getBounds() : null;
            } catch {
              return null;
            }
          })(),
          screen: (() => {
            try {
              const wa = el.screen.getPrimaryDisplay().workArea;
              return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
            } catch {
              return null;
            }
          })(),
          dragged,
          /** 这扇窗的 zoomFactor：必须是 1，被主界面缩放带跑就会出现"字被切半行" */
          zoom: (() => {
            try { return win && !win.isDestroyed() ? win.webContents.getZoomFactor() : null; } catch { return null; }
          })(),
          readyAt: readyAt,
          drag: { moved: dragged },
          winState: (() => {
            try {
              if (!win || win.isDestroyed()) return null;
              return {
                focusable: win.isFocusable(),
                visible: win.isVisible(),
                enabled: win.isEnabled ? win.isEnabled() : null,
                focused: win.isFocused(),
                alwaysOnTop: win.isAlwaysOnTop(),
              };
            } catch {
              return null;
            }
          })(),
          wins: (() => {
            try {
              return el.BrowserWindow.getAllWindows().map((w) => {
                let b = null;
                try { b = w.getBounds(); } catch { /* 已销毁 */ }
                return {
                  id: w.id,
                  title: (() => { try { return w.getTitle(); } catch { return ''; } })(),
                  visible: (() => { try { return w.isVisible(); } catch { return false; } })(),
                  onTop: (() => { try { return w.isAlwaysOnTop(); } catch { return false; } })(),
                  minimized: (() => { try { return w.isMinimized(); } catch { return false; } })(),
                  self: w === win,
                  box: b,
                };
              });
            } catch {
              return [];
            }
          })(),
          running: snap.total,
          rows: snap.rows.map((r) => ({ title: r.title, step: r.step, elapsed: r.elapsed })),
          message: snap.total
            ? t('正在监视：{n} 个会话在跑，浮窗停在屏幕{corner}。', { n: snap.total, corner: corner })
            : muted ? t('运行浮窗已关闭') : t('暂无运行中的会话'),
        });
      }
      return JSON.stringify({ ok: false, error: 'Unknown HUD action' });
    });

    // 旧版使用面板承载浮窗，通过面板 API 收起遗留实例。
    function dropLegacyPanel() {
      for (const p of api.panels() || []) {
        if (!p || p.kind !== 'run-hud') continue;
        try {
          if (p.widget) api.unwidgetPanel(p.id);
          api.closePanel(p.id);
        } catch {
          /* 关不掉就留着，下次装上再试 */
        }
      }
    }

    function bringToFront(panelId) {
      if (panelId && typeof api.focusPanel === 'function') return api.focusPanel(panelId);
      // 主窗入口也兼容插件热更新时仍在运行的旧宿主。
      if (panelId && api.activatePanel(panelId) === false) return false;
      el.app?.emit('activate');
      return true;
    }

    const isHud = (e) => Boolean(win && !win.isDestroyed() && e?.sender === win.webContents);
    const onJump = (e, panelId) => {
      if (!isHud(e) || typeof panelId !== 'string' || !panelId) return;
      try {
        if (bringToFront(panelId)) lastJump = { at: Date.now(), panelId };
      } catch (error) {
        api.log(t('[run-hud] 跳转失败：{e}', { e: String(error) }));
      }
    };
    const onReady = (e, capabilities) => {
      if (!isHud(e) || muted || readyAt) return;
      activityWake = capabilities?.activityWake === true;
      lastIdleScan = null;
      readyAt = Date.now();
      tick();
    };
    const onActivity = (e) => {
      if (!isHud(e) || !readyAt) return;
      lastIdleScan = null;
      tick();
    };
    const onClose = (e) => { if (isHud(e)) closeHud(); };
    const onLayout = (e, info) => {
      if (!isHud(e) || !readyAt || !info) return;
      const asks = Number.isInteger(info.asks) ? Math.max(0, info.asks) : askCount;
      const measured = Number(info.cardH);
      const height = !info.dot && measured > 0 && Number.isFinite(measured)
        ? Math.min(360, Math.max(44, Math.ceil(measured))) : contentH;
      if (height === contentH && asks === askCount) return;
      contentH = height;
      askCount = asks;
      tick();
    };
    const setMode = (mode) => {
      manualMode = { mode };
      lastIdleScan = null;
      tick();
    };
    const resetPosition = () => {
      displayPoint = el.screen.getCursorScreenPoint();
      Object.assign(saved, { x: null, y: null, dragged: false });
      api.state.save({ ...api.state.load({}), ...saved });
      tick();
    };
    const onAction = (e, action) => {
      if (!isHud(e) || muted || !readyAt) return;
      if (action === 'expand') setMode('expanded');
      else if (action === 'collapse') setMode('collapsed');
      else if (action === 'open-main') bringToFront();
      else if (action === 'menu' && el.Menu) {
        const entries = [
          { label: t('打开主窗口'), click: () => bringToFront() },
          { label: t('展开'), click: () => setMode('expanded') },
          { label: t('收起'), click: () => setMode('collapsed') },
          { label: t('移回默认位置'), click: resetPosition },
          { type: 'separator' },
          { label: t('关闭浮窗'), click: closeHud },
        ];
        el.Menu.buildFromTemplate(entries).popup({ window: win });
      }
    };
    const listeners = [
      ['run-hud:ready', onReady], [ACTION_CHANNEL, onAction], [CLOSE_CHANNEL, onClose], [LAYOUT_CHANNEL, onLayout],
      [JUMP_CHANNEL, onJump], [ACTIVITY_CHANNEL, onActivity],
    ];
    // 默认只读取行的位置和命中结果。实际跳转只在调用方显式请求时触发。
    api.addTool({
      name: 'run_hud_probe',
      level: 'read',
      description: t('检查运行浮窗的任务行是否可点击。只有在需要实际切换窗口时才使用 click。'),
      parameters: {
        type: 'object',
        properties: {
          row: { type: 'number', description: t('第几行，从 0 开始，默认 0') },
          click: { type: 'boolean', default: false, description: t('实际点击该行并切换到任务窗口') },
        },
      },
    }, async (args) => {
      if (headless) return unavailable();
      try {
        const target = win;
        if (!target || target.isDestroyed()) return JSON.stringify({ ok: false, message: t('浮窗没开着。') });
        const idx = Math.max(0, Math.round(Number(args?.row) || 0));
        // 让页面自己说：第 idx 行那个 DOM 在窗口内的坐标是多少
        const pos = await target.webContents.executeJavaScript(
          `(function(){
             var rows = document.querySelectorAll('#hud-card:not([hidden]) .row');
             var el = rows[${idx}];
             if (!el) return { ok:false, count: rows.length };
             // 用 getBoundingClientRect 而不是 offsetTop：这里要的是「在窗口里的点」
             var r = el.getBoundingClientRect();
             var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
             return {
               ok: true, x, y, hit: document.elementFromPoint(x, y)?.closest('.row') === el,
               pid: el.dataset ? el.dataset.pid : '',
               text: (el.textContent || '').slice(0, 40),
             };
           })()`,
        );
        if (!pos || !pos.ok) {
          return JSON.stringify({
            ok: false,
            message: t('第 {n} 行不存在（页面上只有 {c} 行）', { n: idx, c: (pos && pos.count) || 0 }),
          });
        }
        const row = { x: pos.x, y: pos.y, pid: pos.pid, text: pos.text };
        const hit = pos.hit && target === win && !target.isDestroyed() && target.isVisible() && !surface.blocked;
        if (args?.click !== true || !hit) return JSON.stringify({ ok: Boolean(hit), mode: 'inspect', row });
        const before = lastJump;
        const b = target.getBounds();
        target.webContents.sendInputEvent({ type: 'mouseMove', x: pos.x, y: pos.y });
        target.webContents.sendInputEvent({ type: 'mouseDown', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
        setTimeout(() => {
          try {
            target.webContents.sendInputEvent({ type: 'mouseUp', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          } catch { /* 窗口刚没 */ }
        }, 80);
        // 等一小会儿让 IPC 走完，再对比 lastJump
        await new Promise((r) => setTimeout(r, 600));
        const jumped = lastJump !== before && lastJump?.panelId === pos.pid;
        return JSON.stringify({
          ok: jumped, mode: 'click', clicked: row, winBox: b,
          dragHits: { moved: saved.dragged }, before, after: lastJump,
          verdict: jumped ? t('已观察到目标会话的跳转。') : t('未观察到目标会话的跳转。'),
        });
      } catch (err) {
        return JSON.stringify({ ok: false, message: String(err && err.message ? err.message : err) });
      }
    });
    function teardown() {
      if (disposed) return;
      disposed = true;
      stopHud();
      if (globalThis.__runHudTeardown === teardown) delete globalThis.__runHudTeardown;
    }
    disposeCurrent = teardown;
    globalThis.__runHudTeardown = teardown;
    if (headless) return;
    dropLegacyPanel();
    startHud();
  },

  dispose() {
    disposeCurrent?.();
    disposeCurrent = null;
  },
};
