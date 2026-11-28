/**
 * gallery —— 把「模型曾经发给用户看的图」收成一堵墙。
 *
 * ── 它收的是什么 ────────────────────────────────────────────────
 *
 * **不是**磁盘上所有图，而是 `ChatMessage.images` 里那些 —— 也就是回答里
 * 真正呈现给用户看过的（send_image、ComfyUI 出图挂上对话、截屏发给他…）。
 * 用户在对话里滑过去了就找不回来的东西，这里替他留着。
 *
 * 为什么不扫 comfyui/out：
 *   · 那里面混着中间产物（抽帧 t0.10.jpg 那种）、没发出去的废稿；
 *   · 只展示对话中使用过的图片。
 *   要按目录翻的话，文件面板本来就能翻。
 *
 * ── 数据从哪来 ──────────────────────────────────────────────────
 *
 * `api.panels()` 拿到所有面板的完整对象（含 chat），逐条消息取 images。
 * 主进程每拍扫一遍是很贵的（17 块面板、上千万字符），所以：
 *   · 作品墙打开时，按会话和收藏的变化重算。无作品墙时只处理显式刷新及需撤出的旧记录；
 *   · 扫出来的结果落自己那份状态，界面读状态 —— 界面每 2 秒读一次文件很便宜。
 *
 * ── 面板隔离 ────────────────────────────────────────────────────
 *
 * 这是个**全局视图**（"我这几块面板一共出过哪些图"），不是某块面板的私产 ——
 * 所以状态里不按 panelId 分槽，每张图自己带着来自哪块面板（`panelId` / `panelTitle`），
 * 界面上标出来。这跟 todo 那种"每块面板各有各的清单"是两回事，别照抄那边的槽位写法。
 *
 * 不给模型加任何工具、不加任何提示片段：它纯粹是给人看的一堵墙，
 * 每轮往系统提示里塞一张图片清单纯属浪费缓存。
 */

const fs = require('fs');
const path = require('path');

/** 只在对话里真的显示得出来的才收（send_image 认的是同一组扩展名） */
const EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);

/** 一堵墙最多摆这么多张 —— 再多界面也滚不动，而且状态文件会撑起来 */
const MAX_ITEMS = 600;

const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', '.next']);

/**
 * 手动收藏清单（界面上的 ❤️）。
 *
 * 为什么单独一份而不是往 collect() 里塞：scan() 是靠「面板集合 + 消息条数」的
 * 签名判重的 —— 用户点个收藏并不会改任何面板的对话，签名不变它就不重扫。
 * 而且收藏是**用户的意图**，跟"这张图曾经出现在对话里"是两回事：
 * 前者不该被后者覆盖掉（对话被删了，收藏还该在）。
 *
 * 面板和插件共用应用数据路径。只有运行时清单确实不存在才读取旧工作区文件。
 */
const FAV_FILE = '.ensoul/state/gallery-favorites.json';

const EMPTY = [];
const fromConversation = (item) => Boolean(item?.panelId && (item.msgId || item.role || item.panelKind));
const absent = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

function listReader(file, field) {
  let stamp;
  let previous;
  return () => {
    if (!file) return { status: 'missing' };
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) return { status: 'error' };
      const version = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
      if (version === stamp) return previous;
      const raw = fs.readFileSync(file, 'utf8');
      let items;
      try { items = JSON.parse(raw)?.[field]; } catch { /* 正在写入或格式损坏 */ }
      stamp = version;
      previous = Array.isArray(items) ? { status: 'ready', items } : { status: 'error' };
      return previous;
    } catch (error) {
      if (absent(error)) {
        stamp = undefined;
        return { status: 'missing' };
      }
      return { status: 'error' };
    }
  };
}

function imageStat(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat : null;
  } catch (error) {
    return absent(error) ? null : undefined;
  }
}

/**
 * 两个定时器的句柄。
 *
 * 为什么摆在模块级而不是 setup 里：dispose 是 `module.exports.dispose`，
 * 它拿不到 setup 那个闭包 —— 句柄得分家。丢掉这个细节的后果不是报错，
 * 而是**每重载一次就多一个永远跑着的扫描器**（真踩过）。
 */
const handles = { timer: null, cmdTimer: null };

/** 取扩展名（小写）—— 跨面板比对应时只看它 */
function extOf(file) {
  return path.extname(String(file || '')).toLowerCase();
}

module.exports = {
  name: 'gallery',
  description:
    '作品墙：把模型在各块面板里呈现给用户看过的图收成一堵墙（按时间倒序），点开看大图。只收录进过对话的图，不扫磁盘目录。',
  panel: {
    kind: 'gallery',
    label: '作品墙',
    hint: '模型发给用户看过的图，按时间倒序排成一堵墙',
    title: '作品墙',
    body: 'messages',
  },

  setup(api) {
    const root = api.workspace;
    const canonical = api.dataPath(FAV_FILE);
    const legacy = root && path.resolve(root, FAV_FILE);
    const readCurrentFavorites = listReader(canonical, 'items');
    const readLegacyFavorites = listReader(legacy && path.resolve(canonical) !== legacy ? legacy : '', 'items');
    let favorites = EMPTY;
    let lastFavorites = EMPTY;
    let lastSig;
    let cache = { at: 0, items: [], total: 0 };
    let chatSources = new Set();

    const remember = (next) => {
      cache = next;
      chatSources = new Set(next.items.filter(fromConversation).map((item) => item.panelId));
    };
    const resolveFavorites = () => {
      const primary = readCurrentFavorites();
      const result = primary.status === 'missing' ? readLegacyFavorites() : primary;
      if (result.status === 'ready') favorites = result.items;
      if (result.status === 'missing') favorites = EMPTY;
    };

    /**
     * 把一条消息上的图规整成墙上的一个格子。
     *
     * 路径存的是**绝对路径**（见 shared/types.ts 的 ChatMessage.images）—— 但老数据里
     * 可能是相对路径、也可能带引号。存进来时统一成绝对路径，界面那边才不用猜。
     */
    const toItem = (raw, msg, panel, previous) => {
      const text = String(raw || '').trim().replace(/^["']|["']$/g, '');
      if (!text) return null;
      const ext = extOf(text);
      if (!EXTS.has(ext)) return null;
      const abs = path.isAbsolute(text) ? path.normalize(text) : path.resolve(root, text);

      const stat = imageStat(abs);
      const remembered = previous.get(abs);
      if (stat === null || (!stat && !remembered)) return null;

      return {
        /** 绝对路径就是它的身份证 —— 同一张图在多轮里被发两次，墙上只留一条 */
        path: abs,
        name: path.basename(abs),
        ext,
        bytes: stat?.size ?? remembered.bytes,
        at: Number(msg.createdAt) || 0,
        missing: false,
        panelId: String(panel.id || ''),
        panelTitle: String(panel.title || ''),
        panelKind: String(panel.kind || ''),
        msgId: String(msg.id || ''),
        /** 这张图是哪句话带出来的 —— 墙上鼠标停一下能看见 */
        said: String(msg.content || '').replace(/\s+/g, ' ').slice(0, 160),
        role: String(msg.role || ''),
      };
    };

    /** 扫一遍所有面板的对话，把 images 抽出来 */
    const collect = (panels) => {
      const previous = new Map(cache.items.filter(Boolean).map((item) => [item.path, item]));
      const seen = new Map(); // path -> item（后来者覆盖前者：保留最新那次的时间）

      for (const p of panels) {
        if (!p || !p.id) continue;
        const chat = Array.isArray(p.chat) ? p.chat : [];
        for (const msg of chat) {
          const list = Array.isArray(msg && msg.images) ? msg.images : [];
          if (!list.length) continue;
          for (const raw of list) {
            const it = toItem(raw, msg, p, previous);
            if (!it) continue;
            const prev = seen.get(it.path);
            // 同一张图出现多次：留时间更近的那次的归属（它就是"最后一次被呈现"）
            if (!prev || it.at >= prev.at) seen.set(it.path, it);
          }
        }
      }

      const chatItems = [...seen.values()].sort((a, b) => b.at - a.at);

      // 手动收藏的图：即使对话里没有（或对话被删了），也该留在墙上。
      // 用路径去重 —— 同一张图既在对话里又被收藏时，只留一条，但打上 fav 标记。
      /** 收藏的路径统一成绝对路径 —— 跟 chatItems 的 it.path 同一个口径，去重才比得上 */
      const favAbs = (f) => {
        const raw = String((f && f.path) || '').trim();
        if (!raw) return '';
        return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw);
      };
      const favSet = new Set(favorites.map(favAbs).filter(Boolean));
      const merged = new Map();
      for (const it of chatItems) {
        merged.set(it.path, favSet.has(it.path) ? { ...it, fav: true } : it);
      }
      for (const f of favorites) {
        const abs = favAbs(f);
        if (!abs || merged.has(abs)) continue;
        const stat = imageStat(abs);
        const remembered = previous.get(abs);
        if (stat === null || (!stat && !remembered)) continue;
        merged.set(abs, {
          path: abs,
          name: path.basename(abs),
          ext: extOf(abs),
          bytes: stat?.size ?? remembered.bytes,
          at: Number(f?.at) || stat?.mtimeMs || remembered?.at || 0,
          missing: false,
          panelId: String((f && f.panelId) || ''),
          panelTitle: String((f && f.panelTitle) || ''),
          panelKind: '',
          msgId: '',
          said: String((f && f.said) || ''),
          role: '',
          fav: true,
        });
      }

      const items = [...merged.values()].sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS);
      const total = items.length;
      const present = items.filter((x) => !x.missing).length;
      return { items, total, present, missing: total - present };
    };

    const save = (data) => {
      const next = { ...data, workspace: root, at: Math.max(Date.now(), cache.at + 1) };
      if (api.state.save(next) === false) return false;
      remember(next);
      return true;
    };

    /**
     * 把「文件已经不在盘上」的条目从墙上摘掉。
     *
     * 为什么不能只靠签名：签名只认「面板集合 + 消息条数 + 收藏清单」——
     * 删除本地图片不会改变签名，因此还需要检查文件是否存在，及时刷新画廊。
     *
     * 每拍只对**已经有条目**做一次 stat，几百张也不过微秒级；
     * 比每拍 re-collect 全部面板对话便宜几个数量级。
     */
    const pruneMissing = () => {
      const list = Array.isArray(cache.items) ? cache.items : [];
      if (!list.length) return false;
      let changed = false;
      const kept = [];
      for (const it of list) {
        if (it?.path && imageStat(it.path) !== null) kept.push(it); else changed = true;
      }
      if (!changed) return false;
      return save({ items: kept, total: kept.length, present: kept.length, missing: 0 });
    };

    const scan = (force = false) => {
      const panels = api.panels() || [];
      const publicPanels = panels.filter((panel) => panel?.id && !panel.privacy);
      const publicIds = new Set(publicPanels.map((panel) => panel.id));
      const removedSource = [...chatSources].some((id) => !publicIds.has(id));
      if (!force && !removedSource && !panels.some((panel) => panel?.kind === 'gallery' && !panel.hidden)) {
        lastSig = undefined;
        return;
      }
      resolveFavorites();
      const sig = JSON.stringify(publicPanels.map((panel) => {
        const chat = Array.isArray(panel.chat) ? panel.chat : EMPTY;
        const last = chat.at(-1);
        return [panel.id, panel.title, chat.length, last?.id, last?.createdAt];
      }));
      if (!force && !removedSource && sig === lastSig && favorites === lastFavorites) {
        pruneMissing();
        return;
      }
      if (save(collect(publicPanels))) {
        lastSig = sig;
        lastFavorites = favorites;
      }
    };

    // 头一回：先把状态里那份读进来（界面在插件重载的间隙也还有东西看）
    try {
      const raw = api.state.load(null);
      if (Array.isArray(raw?.items) && (!raw.workspace || raw.workspace === root)) {
        remember({ at: Number(raw.at) || 0, items: raw.items, total: raw.items.length });
        favorites = raw.items.filter((item) => item?.fav)
          .map((item) => fromConversation(item) ? { path: item.path } : item);
      }
    } catch {
      /* 状态是旧的/坏了就当空的，下一拍会重算 */
    }
    scan();

    /**
     * 轮询间隔。
     *
     * 不比 histconv 更勤：出图是低频事件，而 api.panels() 是**全量**对象
     * （17 块面板、上千万字符）。但也不能太懒 —— 用户出完图切到墙上要立刻看见。
     * 3 秒是这两条之间的折中，而且签名没变时它只做一次字符串比较，几乎不花钱。
     */
    const timer = setInterval(scan, 3000);

    /**
     * 命令通道：界面上的动作（刷新 / 定位）写进 .cmd.json，这里认。
     *
     * 动作很少，但都得有 —— 尤其是 "refresh"：文件被删了或者新出了一张图，
     * 用户不会想等下一个 3 秒。
     */
    const CMD_FILE = '.ensoul/state/gallery.cmd.json';
    let lastSeq = 0;
    let lastCommands;
    const readCommands = listReader(api.dataPath(CMD_FILE), 'cmds');

    const handleCmds = () => {
      const result = readCommands();
      if (result.status !== 'ready' || result.items === lastCommands) return;
      lastCommands = result.items;
      const cmds = result.items.filter((item) => Number(item?.seq) > lastSeq);
      if (!cmds.length) return;
      lastSeq = Math.max(...cmds.map((c) => Number(c.seq) || 0));
      let refresh = false;
      for (const c of cmds) {
        if (c.kind === 'refresh') refresh = true;
        if (c.kind === 'forget') {
          // 从墙上摘掉某一张（只摘记录，**不删文件** —— 删文件走文件面板/资源管理器，
          // 这里要是能顺手删盘上的东西，误点一下就没了原图）
          const p = String(c.path || '');
          if (p) {
            const items = cache.items.filter((item) => item.path !== p);
            if (items.length !== cache.items.length) save({ items, total: items.length, present: items.length, missing: 0 });
          }
        }
      }
      if (refresh) scan(true);
    };

    const cmdTimer = setInterval(handleCmds, 700);

    /**
     * 清理：插件重载（改了文件）或停用时，两个定时器都得收掉。
     * 忘了这个就会多一个永远跑着的扫描器 —— 每重载一次多一个。
     *
     * 挂在 setup 的 locals 上由下面的 dispose 取回：老加载器只认 module.exports.dispose，
     * 写在 this 上对它不可见（以前 todo / pomodoro 都在这上面绕过）—— 所以两边都得有。
     */
    handles.timer = timer;
    handles.cmdTimer = cmdTimer;
  },

  dispose() {
    if (handles.timer) clearInterval(handles.timer);
    if (handles.cmdTimer) clearInterval(handles.cmdTimer);
    handles.timer = null;
    handles.cmdTimer = null;
  },
};
