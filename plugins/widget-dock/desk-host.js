'use strict';

/**
 * 桌面宿主 —— 把挂件窗口真正**沉进系统桌面那一层**，并接住桌面上的手势。
 *
 * ── 它跟"置顶浮窗"差在哪 ──────────────────────────────────────────
 *
 * 置顶浮窗是「压在所有程序上面」：抬眼就在，但切去浏览器、看文档，它照样
 * 杵在眼前挡着。桌面宿主走的是另一条 —— 成为**桌面窗口的子窗口**（SetParent）：
 *
 *   · 排在壁纸与图标之上，桌面上看得见，普通应用仍能盖住它
 *   · 切换任何程序都不挡事，因为 z 序上它比一切普通窗口都低
 *   · 按 Win+D / 最小化全部，它跟着桌面一起露出来（它本来就是桌面的一部分）
 *
 * ── 那条踩出来的硬规矩 ────────────────────────────────────────────
 *
 * **SetParent 之前必须先把窗口样式加上 WS_CHILD。**
 * 不加也能挂上，但 Chromium 的窗口层会在 100ms 内把父级重置回 0。实测：
 * 只 SetParent 的窗口，100ms / 500ms / 1s / 2s 四次读父窗口全是 0；先改样式
 * 再 SetParent 的同款窗口，75 秒 24 次自检父窗口一次没掉过。原因是 Windows
 * 只认带 WS_CHILD 的窗口为真子窗口，否则 SetParent 只设了 owner，Chromium
 * 一有机会就把它清掉。
 *
 * ── 不碰系统桌面 ──────────────────────────────────────────────────
 *
 * 只往**我们自己的窗口**上动手（SetParent 第一个参数永远是我们自己的 HWND），
 * 对 Progman / WorkerW / 图标层只读不写 —— 不铺窗口、不盖鼠标、不改桌面策略。
 * 桌面的双击、右键、拖拽走的还是 Explorer 自己那一套。
 *
 * ── 手势为什么是钩子 ──────────────────────────────────────────────
 *
 * 上一版铺了一层透明膜盖住整个桌面来收手势。那层膜是**我们的窗口**，落在它
 * 上面的鼠标事件 Explorer 再也收不到 —— 图标双击、右键菜单、拖拽全瘫，而
 * 唯一能关它的开关在这个软件里面，用户等于被锁死。
 *
 * WH_MOUSE_LL 是**监听**不是拦截：只在事件流上旁听，回调里从不返回 1，事件
 * 原样继续往下走。桌面该怎么用还怎么用。
 */

/** 桌面层窗口的类名 —— 点在这些上面就等于点在桌面上 */
const DESK_CLASSES = ['Progman', 'WorkerW', 'SHELLDLL_DefView', 'SysListView32'];

const GWL_STYLE = -16;
const WS_CHILD = 0x40000000;
const WS_POPUP = 0x80000000;
const WS_WINDOW_FRAME = 0x00c40000;
const SWP_NOZORDER = 0x0004;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;

const SWP_NOACTIVATE = 0x0010;
const SWP_FRAMECHANGED = 0x0020;
const HWND_TOP = 0;

const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_MOUSEMOVE = 0x0200;

const WH_MOUSE_LL = 14;

/** 双击判定：两次按下之间不超过这么久、且位置没挪开 */
const DBL_MS = 420;
const DBL_PX = 8;
/** 比这还小的框不当框 —— 手抖点不出 120px 的方块 */
const MIN_SIDE = 110;

let _u = null;
/** 上次加载失败的原因（诊断用 —— 没有它就只能猜） */
let _why = '';
/** panelId -> 挂之前的窗口样式（摘回来时要一字不差地还原） */
const _mounted = new Map();
let _watcher = null;

/**
 * 加载 user32 并缓存。
 *
 * 声明一次就够 —— 每次调用都重新 koffi.load 会白白多出一堆绑定，而且
 * koffi.func 拿到的函数对象要留着引用，不然钩子回调会被 GC 掉（见 watch）。
 */
function lib() {
  if (process.platform !== 'win32') return null;
  if (_u) return _u;
  try {
    const koffi = require('koffi');
    const u32 = koffi.load('user32.dll');
    // 内核库只借一个 GetModuleHandleW —— 它在 kernel32 里，不在 user32
    const k32 = koffi.load('kernel32.dll');

    // 类型名是**全局注册**的，同名再来一次会直接抛 Duplicate type name —— 而插件
    // 会被反复装载（改一行源码就重新 require 一次）。所以定义都走这个壳：
    // 撞上重复就当"已经有了"，跳过并继续用那个名字（后续签名照样认得它）。
    const def = (name, make) => {
      try {
        return make();
      } catch (e) {
        if (/duplicate/i.test(String((e && e.message) || ''))) return name;
        throw e;
      }
    };

    const POINT = def('POINT', () => koffi.struct('POINT', { x: 'long', y: 'long' }));
    const RECT = def('RECT', () => koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' }));
    def('MSLLHOOKSTRUCT', () => koffi.struct('MSLLHOOKSTRUCT', {
      pt: 'POINT',
      mouseData: 'uint32',
      flags: 'uint32',
      time: 'uint32',
      dwExtraInfo: 'uintptr_t',
    }));

    _u = {
      koffi,
      FindWindowA: u32.func('uintptr_t FindWindowA(const char *c, const char *w)'),
      FindWindowExA: u32.func('uintptr_t FindWindowExA(uintptr_t p, uintptr_t a, const char *c, const char *w)'),
      GetClassNameA: u32.func('int GetClassNameA(uintptr_t h, _Out_ char *b, int n)'),
      IsWindow: u32.func('bool IsWindow(uintptr_t h)'),
      IsWindowVisible: u32.func('bool IsWindowVisible(uintptr_t h)'),
      GetParent: u32.func('uintptr_t GetParent(uintptr_t h)'),
      GetAncestor: u32.func('uintptr_t GetAncestor(uintptr_t h, uint32_t flags)'),
      GetForegroundWindow: u32.func('uintptr_t GetForegroundWindow()'),
      SetForegroundWindow: u32.func('bool SetForegroundWindow(uintptr_t h)'),
      GetWindowThreadProcessId: u32.func('uint32_t GetWindowThreadProcessId(uintptr_t h, void *pid)'),
      GetCurrentThreadId: k32.func('uint32_t GetCurrentThreadId()'),
      AttachThreadInput: u32.func('bool AttachThreadInput(uint32_t from, uint32_t to, bool attach)'),
      SetFocus: u32.func('uintptr_t SetFocus(uintptr_t h)'),
      GetFocus: u32.func('uintptr_t GetFocus()'),
      SetParent: u32.func('uintptr_t SetParent(uintptr_t c, uintptr_t p)'),
      GetWindowLongPtrW: u32.func('intptr_t GetWindowLongPtrW(uintptr_t h, int idx)'),
      SetWindowLongPtrW: u32.func('intptr_t SetWindowLongPtrW(uintptr_t h, int idx, intptr_t v)'),
      SetWindowPos: u32.func('bool SetWindowPos(uintptr_t h, uintptr_t after, int x, int y, int cx, int cy, uint32_t f)'),
      GetWindowRect: u32.func('bool GetWindowRect(uintptr_t h, _Out_ RECT *r)'),
      ScreenToClient: u32.func('bool ScreenToClient(uintptr_t h, _Inout_ POINT *p)'),
      WindowFromPoint: u32.func('uintptr_t WindowFromPoint(POINT p)'),
      SetWindowsHookExW: u32.func('uintptr_t SetWindowsHookExW(int id, void *proc, uintptr_t mod, uint32_t tid)'),
      UnhookWindowsHookEx: u32.func('bool UnhookWindowsHookEx(uintptr_t h)'),
      CallNextHookEx: u32.func('intptr_t CallNextHookEx(uintptr_t h, int code, uintptr_t wp, intptr_t lp)'),
      GetModuleHandleW: k32.func('uintptr_t GetModuleHandleW(const char16_t *n)'),
      RECT,
      POINT,
    };
  } catch (e) {
    // koffi 没装好、或这台机器不是 Windows —— 当作"这个能力不存在"，
    // 调用方据此保持原有的置顶浮窗行为，不报错、不半吊子。
    // 但**原因要留住**：不然出问题只能靠猜（这个字段就是为这个留的）。
    _why = String((e && e.message) || e);
    _u = null;
  }
  return _u;
}

/** 这个平台能不能做桌面层挂载 */
function available() {
  return Boolean(lib());
}

function className(u, h) {
  if (!h) return '';
  const b = Buffer.alloc(256);
  u.GetClassNameA(h, b, 256);
  return b.toString('latin1').split(String.fromCharCode(0))[0];
}

/** BrowserWindow 的 HWND（取不到就给 0） */
function hwndOf(win) {
  try {
    const buf = win.getNativeWindowHandle();
    return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  } catch {
    return 0;
  }
}

/**
 * 找到桌面的挂载点。
 *
 * 结构随 Windows 版本变，所以按"谁身上带着图标层"来认，而不是记死某个类名：
 * 图标层 SHELLDLL_DefView 在谁里面，那个就是桌面本体，挂它准没错。
 * 拿不到图标层时退回 Progman —— 至少不会挂到别的东西上。
 */
function findDesktop(u) {
  const progman = Number(u.FindWindowA('Progman', null));
  if (!progman) return null;

  let host = progman;
  let defview = Number(u.FindWindowExA(progman, 0, 'SHELLDLL_DefView', null));
  if (!defview) {
    // 有些系统上图标层被挪进了某个 WorkerW：挨个孩子的找
    let kid = 0;
    for (let i = 0; i < 64; i++) {
      kid = Number(u.FindWindowExA(progman, kid, null, null));
      if (!kid) break;
      const dv = Number(u.FindWindowExA(kid, 0, 'SHELLDLL_DefView', null));
      if (dv) {
        host = kid;
        defview = dv;
        break;
      }
    }
  }
  return { host, defview, progman };
}

/**
 * 把一扇窗口挂进桌面层。
 *
 * 两步都不能省：先补 WS_CHILD，再 SetParent —— 顺序反了就白挂（见文件头）。
 * 挂完将卡片放在桌面子窗口顶层，保证按钮能收到点击。
 */
function mount(win) {
  const u = lib();
  if (!u) return { ok: false, error: t('这个平台（或这台机器）做不了桌面层挂载') };

  const hwnd = hwndOf(win);
  if (!hwnd) return { ok: false, error: t('拿不到窗口句柄') };
  if (_mounted.has(hwnd) && stillMounted(win)) return { ok: true, already: true };
  restoreBoundsAdapter(_mounted.get(hwnd));
  _mounted.delete(hwnd);

  const desk = findDesktop(u);
  if (!desk) return { ok: false, error: t('找不到桌面窗口（Progman）') };

  const rc = {};
  if (!u.GetWindowRect(hwnd, rc)) return { ok: false, error: t('读取组件窗口位置失败') };
  const before = Number(u.GetWindowLongPtrW(hwnd, GWL_STYLE));
  // 去 WS_POPUP、补 WS_CHILD：这两下是"成为真子窗口"的全部手续
  const want = ((before | WS_CHILD) & ~WS_POPUP & ~WS_WINDOW_FRAME) >>> 0;
  let styleNow = before;
  try {
    u.SetWindowLongPtrW(hwnd, GWL_STYLE, want);
    styleNow = Number(u.GetWindowLongPtrW(hwnd, GWL_STYLE));
  } catch (e) {
    return { ok: false, error: t('改窗口样式没成：') + String((e && e.message) || e) };
  }

  try {
    u.SetParent(hwnd, desk.host);
  } catch (e) {
    // 没挂上就把样式还回去，别留一个半拉子的窗口
    try {
      u.SetWindowLongPtrW(hwnd, GWL_STYLE, before);
    } catch {
      /* 还不了也没别的办法 */
    }
    return { ok: false, error: t('SetParent 没成：') + String((e && e.message) || e) };
  }

  const parent = Number(u.GetParent(hwnd));
  if (parent !== desk.host) {
    try {
      u.SetWindowLongPtrW(hwnd, GWL_STYLE, before);
    } catch {
      /* 同上 */
    }
    return { ok: false, error: t('挂上又被系统弹回来了（父窗口=') + parent + '）' };
  }

  /*
   * 摆位。两个坑：
   *
   * ① 成了子窗口之后，SetWindowPos 的坐标是**相对父窗口**的，而 GetWindowRect
   *    给的是屏幕坐标 —— 父窗口在屏幕原点时两者恰好相等，多显示器或任务栏在
   *    左边时就会偏。保留挂载前的屏幕位置，再用 ScreenToClient 换到父窗口坐标。
   *
   * ② z 序放在桌面子窗口的最上层，不能误用 HWND_BOTTOM。
   *    为什么不插在图标之下：挂件是「桌面上摆着给你点的小东西」——要能点，
   *    才有就地删除。压在图标层下面的话，鼠标事件会被图标层吃掉，组件看得见
   *    摸不着。图标是少数几个、组件是随手加的，让组件压在上面更合用。
   */
  const w = Math.max(40, rc.right - rc.left);
  const h = Math.max(30, rc.bottom - rc.top);
  const origin = { x: rc.left, y: rc.top };
  if (!u.ScreenToClient(desk.host, origin)) {
    u.SetParent(hwnd, 0);
    u.SetWindowLongPtrW(hwnd, GWL_STYLE, before);
    return { ok: false, error: t('转换桌面坐标失败') };
  }

  // 先撤掉顶层窗口属性，再设置子窗口层级，避免 Electron 随后改写 z 序。
  win.setAlwaysOnTop(false);
  try {
    if (!u.SetWindowPos(hwnd, HWND_TOP, origin.x, origin.y, w, h, SWP_NOACTIVATE | SWP_FRAMECHANGED)) {
      throw new Error(t('设置桌面组件位置失败'));
    }
  } catch (e) {
    u.SetParent(hwnd, 0);
    u.SetWindowLongPtrW(hwnd, GWL_STYLE, before);
    u.SetWindowPos(hwnd, HWND_TOP, rc.left, rc.top, w, h, SWP_NOACTIVATE | SWP_FRAMECHANGED);
    return { ok: false, error: String(e.message || e) };
  }

  const record = { style: before, host: desk.host, win };
  _mounted.set(hwnd, record);
  installBoundsAdapter(record);
  return { ok: true, host: desk.host, defview: desk.defview };
}

// Electron 的 setBounds 对原生子窗口使用父级坐标；宿主契约仍保持屏幕 DIP。
function installBoundsAdapter(record) {
  const { win } = record;
  record.originalSetBounds = win.setBounds;
  record.boundsAdapter = function (bounds, animate) {
    if (!stillMounted(win)) return record.originalSetBounds.call(win, bounds, animate);
    const u = lib();
    const hwnd = hwndOf(win);
    const rc = {};
    if (!u.GetWindowRect(hwnd, rc)) throw new Error(t('读取组件位置失败'));
    const current = win.getBounds();
    const { screen } = require('electron');
    const dip = { x: bounds.x ?? current.x, y: bounds.y ?? current.y };
    const point = screen.dipToScreenPoint(dip);
    const currentPoint = screen.dipToScreenPoint({ x: current.x, y: current.y });
    point.x += rc.left - currentPoint.x;
    point.y += rc.top - currentPoint.y;
    if (!u.ScreenToClient(record.host, point)) throw new Error(t('转换组件位置失败'));
    const scale = screen.getDisplayNearestPoint(dip).scaleFactor;
    const width = bounds.width !== undefined && bounds.width !== current.width ? Math.round(bounds.width * scale) : rc.right - rc.left;
    const height = bounds.height !== undefined && bounds.height !== current.height ? Math.round(bounds.height * scale) : rc.bottom - rc.top;
    let flags = SWP_NOACTIVATE | SWP_NOZORDER;
    if ((bounds.width === undefined || bounds.width === current.width) && (bounds.height === undefined || bounds.height === current.height)) flags |= SWP_NOSIZE;
    if (bounds.x === undefined && bounds.y === undefined) flags |= SWP_NOMOVE;
    if (!u.SetWindowPos(hwnd, 0, point.x, point.y, width, height, flags)) {
      throw new Error(t('移动桌面组件失败'));
    }
  };
  win.setBounds = record.boundsAdapter;
}

function restoreBoundsAdapter(record) {
  if (record && record.win.setBounds === record.boundsAdapter) record.win.setBounds = record.originalSetBounds;
}

function focusInput(win) {
  const u = lib();
  if (!u || !stillMounted(win)) return { ok: false, error: t('桌面组件未挂载') };
  const hwnd = hwndOf(win);
  const root = Number(u.GetAncestor(hwnd, 2));
  if (Number(u.GetForegroundWindow()) !== root) u.SetForegroundWindow(root);
  const current = u.GetCurrentThreadId();
  const desktop = u.GetWindowThreadProcessId(root, null);
  const attached = current !== desktop && u.AttachThreadInput(current, desktop, true);
  try {
    u.SetFocus(hwnd);
    win.webContents.focus();
    return Number(u.GetFocus()) ? { ok: true } : { ok: false, error: t('无法取得键盘焦点') };
  } finally {
    if (attached) u.AttachThreadInput(current, desktop, false);
  }
}

function unmount(win) {
  const u = lib();
  if (!u) return { ok: false, error: t('这个平台做不了') };
  const hwnd = hwndOf(win);
  if (!hwnd) return { ok: false, error: t('拿不到窗口句柄') };
  const rec = _mounted.get(hwnd);
  if (!rec) return { ok: false, error: t('这扇窗本来就没挂在桌面层') };

  const rc = {};
  u.GetWindowRect(hwnd, rc);
  try {
    u.SetParent(hwnd, 0);
    u.SetWindowLongPtrW(hwnd, GWL_STYLE, rec.style);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  try {
    u.SetWindowPos(hwnd, 0, rc.left, rc.top, Math.max(40, rc.right - rc.left), Math.max(30, rc.bottom - rc.top), SWP_NOACTIVATE);
  } catch {
    /* 摆不回原位也不影响"已经摘下来"这件事 */
  }
  restoreBoundsAdapter(rec);
  _mounted.delete(hwnd);
  return { ok: true, style: rec.style };
}

function isMounted(win) {
  const hwnd = hwndOf(win);
  return hwnd ? _mounted.has(hwnd) : false;
}

function forget(win) {
  for (const [hwnd, record] of _mounted) {
    if (record.win === win) { restoreBoundsAdapter(record); _mounted.delete(hwnd); }
  }
}

/** 窗口还在不在桌面层上（外部原因掉了也要如实报） */
function stillMounted(win) {
  const u = lib();
  if (!u) return false;
  const hwnd = hwndOf(win);
  if (!hwnd || !_mounted.has(hwnd)) return false;
  const rec = _mounted.get(hwnd);
  return Number(u.GetParent(hwnd)) === rec.host;
}

/** 某个屏幕点在不在桌面上（够不着桌面时一律当"不在"，免得误触发） */
function onDesktop(x, y) {
  const u = lib();
  if (!u) return false;
  const h = Number(u.WindowFromPoint({ x: Math.round(x), y: Math.round(y) }));
  if (!h) return false;
  const cls = className(u, h);
  return DESK_CLASSES.indexOf(cls) >= 0;
}

/** 桌面结构快照 —— 诊断用，不改任何东西 */
function probe() {
  const u = lib();
  if (!u) return { available: false, why: _why || t('koffi 没装上') };
  const desk = findDesktop(u);
  if (!desk) return { available: true, desktop: null };
  return {
    available: true,
    desktop: {
      host: desk.host,
      hostClass: className(u, desk.host),
      defview: desk.defview,
      defviewClass: className(u, desk.defview),
      mounted: _mounted.size,
    },
  };
}

/**
 * 接住桌面上的手势。
 *
 * 回调里**只做判定、不做实质动作**：定了坐标就丢给上层（setTimeout 0 送回
 * 事件循环），免得在自己的界面里开窗、写文件这些慢活拖住钩子 —— 低级鼠标钩子
 * 是全局的，回调卡住，整个系统的鼠标都会顿。
 *
 * 另外它**从不拦截**：所有分支都走 CallNextHookEx，事件原样传给桌面。
 */
/** 钩子回调的原型（同名重复就当已经有了 —— 跟结构体一个道理） */
function procProto(u) {
  try {
    return u.koffi.proto('intptr_t LowLevelMouseProc(int code, uintptr_t wp, intptr_t lp)');
  } catch (e) {
    if (/duplicate/i.test(String((e && e.message) || ''))) return 'LowLevelMouseProc';
    throw e;
  }
}

function watch(handlers) {
  const u = lib();
  if (!u) return { ok: false, error: t('这个平台收不了桌面手势') };
  if (_watcher) return { ok: true, already: true };

  const onDouble = typeof handlers.onDoubleClick === 'function' ? handlers.onDoubleClick : null;
  const onSelect = typeof handlers.onSelect === 'function' ? handlers.onSelect : null;

  let downAt = 0;
  let downX = 0;
  let downY = 0;
  let lastClick = 0;
  let lastX = 0;
  let lastY = 0;
  let dragging = false;
  const owner = Symbol('desktop-gesture');
  const defer = (action) => setTimeout(() => {
    if (_watcher?.owner === owner) action();
  }, 0);

  const proc = u.koffi.register((code, wp, lp) => {
    if (code !== 0 || _watcher?.owner !== owner) return u.CallNextHookEx(0, code, wp, lp);
    try {
      const msg = Number(wp);
      // 空闲移动与其他鼠标事件只透传，避免全局钩子为每个像素读取坐标。
      if (msg !== WM_LBUTTONDOWN && !(dragging && (msg === WM_MOUSEMOVE || msg === WM_LBUTTONUP))) {
        return u.CallNextHookEx(0, code, wp, lp);
      }
      const info = u.koffi.decode(lp, 'MSLLHOOKSTRUCT');
      const x = info.pt.x;
      const y = info.pt.y;

      if (msg === WM_LBUTTONDOWN) {
        if (onDesktop(x, y)) {
          const now = Date.now();
          downAt = now;
          downX = x;
          downY = y;
          dragging = true;
          // 上一次点击离得够近、够快 → 这是一次双击
          if (onDouble && now - lastClick < DBL_MS && Math.abs(x - lastX) <= DBL_PX && Math.abs(y - lastY) <= DBL_PX) {
            lastClick = 0;
            dragging = false;
            const px = x;
            const py = y;
            defer(() => onDouble(px, py));
          } else {
            lastClick = now;
            lastX = x;
            lastY = y;
          }
        } else {
          dragging = false;
        }
      } else if (msg === WM_MOUSEMOVE && dragging) {
        if (Math.abs(x - downX) > 4 || Math.abs(y - downY) > 4) lastClick = 0;
      } else if (msg === WM_LBUTTONUP && dragging) {
        dragging = false;
        // 框选：在桌面上拖出一个够大的框（够大才算，免得把单击当框）
        if (onSelect) {
          const w = Math.abs(x - downX);
          const h = Math.abs(y - downY);
          if (w >= MIN_SIDE && h >= MIN_SIDE) {
            lastClick = 0;
            const box = {
              x: Math.min(downX, x),
              y: Math.min(downY, y),
              width: w,
              height: h,
            };
            defer(() => onSelect(box));
          }
        }
      }
    } catch {
      /* 判不出来就当没看见 —— 绝不能因为一次异常把钩子拖死 */
    }
    return u.CallNextHookEx(0, code, wp, lp);
  }, u.koffi.pointer(procProto(u)));

  let h = 0;
  try {
    h = Number(u.SetWindowsHookExW(WH_MOUSE_LL, proc, Number(u.GetModuleHandleW(null)), 0));
  } catch (e) {
    u.koffi.unregister(proc);
    return { ok: false, error: t('钩子没装上：') + String((e && e.message) || e) };
  }
  if (!h) {
    u.koffi.unregister(proc);
    return { ok: false, error: t('钩子没装上（系统没给句柄）') };
  }

  _watcher = { h, proc, owner };
  return { ok: true };
}

function unwatch() {
  const u = lib();
  if (!u || !_watcher) return { ok: false, error: t('本来就没在收手势') };
  try {
    u.UnhookWindowsHookEx(_watcher.h);
  } catch {
    /* 已经没了 */
  }
  try {
    u.koffi.unregister(_watcher.proc);
  } catch {
    /* 同上 */
  }
  _watcher = null;
  return { ok: true };
}

function watching() {
  return Boolean(_watcher);
}

/** 插件被卸载 / 进程要退时，把挂上去的都摘回来 */
function releaseAll() {
  const u = lib();
  if (u) {
    for (const [hwnd, record] of [..._mounted]) {
      try {
        if (!record.win.isDestroyed() && u.IsWindow(hwnd)) unmount(record.win);
      } catch {
        /* 窗口可能已经没了 */
      }
    }
  }
  _mounted.clear();
  if (_watcher) unwatch();
}

module.exports = {
  available,
  mount,
  focusInput,
  unmount,
  isMounted,
  forget,
  stillMounted,
  onDesktop,
  probe,
  watch,
  unwatch,
  watching,
  releaseAll,
};
