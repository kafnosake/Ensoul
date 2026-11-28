/**
 * desk-notify —— 干完活、而你没看着的时候，弹一条系统通知。
 *
 * ══ 它补的是哪个洞 ═══════════════════════════════════════════════════════
 *
 * 一轮对话可能跑十几分钟：读代码、改文件、跑构建。用户早切去做别的事了，
 * 它跑完时界面上那个点点变绿 —— 可没人在看。于是他隔半小时回来才发现「早好了」。
 *
 * 这里只干一件事：**一轮收尾时，如果这个软件不在前台，就弹一条系统通知。**
 *
 * ══ 凭什么知道「干完了」 ═════════════════════════════════════════════════
 *
 * 核心每一轮都往流水条（.ensoul/state/turn-journal.json）里写：开工一条 running，
 * 收尾把它改成 done / failed / stopped / crashed。那是唯一权威 —— 面板上的 status
 * 是给点点上色的，插件手上又没有「一轮结束」这种钩子。
 *
 * 所以跟 delivery-alert / turn-resume 同一个路子：**只读那张流水条，轮询它**。
 * 不往核心里加钩子，是因为这件事要的信息流水条里全写着 —— 为了少一次轮询去动主进程
 * 加一次重启，不划算。
 *
 * ══ 什么算「该叫」 ═══════════════════════════════════════════════════════
 *
 *   · done / failed  → 叫。失败更要叫（人不在，它自己断在半路没人知道）
 *   · stopped        → 不叫。那是用户自己按停的，他刚离开键盘，知道发生了什么
 *   · crashed        → 不叫。开机扫出来的旧账，不是「刚刚结束」
 *   · 装载之前就结束的轮次 → 不叫。上岗前的事不翻旧账
 *
 * 焦点判据只有一个：这个软件有没有任何一扇窗口在前台。挂件窗口也算（用户正盯着桌宠）。
 *
 * ══ 只读 ═════════════════════════════════════════════════════════════════
 *
 * 流水条归核心写。这个插件读它，然后只在自己内存里记「哪几条看过了」，一个字节都不往回写。
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');

/** 测试环境（纯 node）里没有 electron，拿不到就算了 —— 通知不是主流程的前提 */
let el = null;
try {
  el = require('electron');
} catch {
  el = null;
}

/** 核心落的流水条：只读 */
const JOURNAL = '.ensoul/state/turn-journal.json';

function journalFingerprint(stat) {
  const fields = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
  if (stat.ino === 0n || !fields.every(value => typeof value === 'bigint')) return null;
  if (typeof stat.birthtimeNs === 'bigint') fields.push(stat.birthtimeNs);
  return fields.join(':');
}
/** 多久看一眼。流水是同步落盘的小文件，1.5 秒足够跟上，也不值当更密 */
const TICK = 1500;
/** 「看过了」最多记多少条 —— 别让这个表跟着软件开多久一起长 */
const SEEN_MAX = 200;
/** 正文预览截多长 */
const BODY_MAX = 120;
/** 一次通知里最多列几块面板（再多就成了墙） */
const LIST_MAX = 3;

/* ── 三份"别人在跑"的账：只读，一个字节都不往回写 ─────────────────────────
 *
 * 「所有活都干完了」这句话不止管对话。长命令还在跑、分身还在翻文件、
 * 派出去的活还没交回来 —— 那些都是手上的活，那时候响一声"完事了"就是骗人。
 * 这三份文件分别归 jobs / subagent / dispatch 写，这里只读、只认状态字。
 */
const JOBS_FILE = '.ensoul/state/jobs.json';
const SUBAGENTS_FILE = '.ensoul/state/subagents.json';
const INBOX_FILE = '.ensoul/state/dispatch.inbox.json';
/** 分身"已经收工"的那几个状态（见 plugins/subagent 的 SETTLED，两份别走岔） */
const SETTLED_SUB = ['completed', 'failed', 'cancelled', 'interrupted'];

/**
 * 可调参数（设置面板里能改，见 plugins/plugin-kit）。
 * 只放「不同的人会设成不同值」的那几个 —— 改完核心会让插件重新 setup，值从下一跳起生效。
 */
const PARAMS = {
  enabled: { label: t('干完活弹系统通知'), type: 'bool', default: true, hint: t('一轮跑完（成功或失败）时提醒你') },
  idleOnly: { label: t('只在你没看着的时候弹'), type: 'bool', default: true, hint: t('这个软件在前台时不打扰你；关掉就每一轮都提醒') },
  sound: {
    label: t('通知卡片自己再响一声'),
    type: 'bool',
    default: false,
    hint: t('默认关：下面的「所有活都干完时响一声」已经把声音管了，两个都开会叠成两声'),
  },
  /**
   * 「所有活都干完，响一声」—— 跟上面那几条**不是一回事**。
   *
   * 上面那几条回答的是"要不要弹通知"；这一条回答的是"跑完了给我个声音"。
   * 判据也不一样：通知按**一轮**算（谁收工就报谁），这一声按**一批**算 ——
   * 同时几块面板在跑，只在最后一块收工、而且没有下一轮排着的时候响一次。
   * 这就是 codex 那种"忙完了叮一下"。
   */
  soundAllDone: {
    label: t('所有活都干完时响一声'),
    type: 'bool',
    default: true,
    hint: t('一批活全部跑完（含之后排队的那些）时响一次，跟 codex 一样'),
  },
  /**
   * 响哪一种。
   *
   * 这里**不用** Windows 自带的那几个 wav（notify.wav / ding.wav 之类）：
   * 它们是"通知音"——带房间混响、尾巴拖到一秒半、而且跟系统里随手一个弹窗同声。
   * 当"活干完了"听就是吵且糊。这几个是插件自己合成的：纯正弦叠泛音 + 指数衰减，
   * 短、干净、无混响，峰值压在 -16dB 左右（生成脚本见 assets/make-sounds.js）。
   */
  soundFile: {
    label: t('响哪一种'),
    type: 'select',
    default: 'soft',
    options: [
      { value: 'soft', label: t('双音上行（推荐，0.6 秒）') },
      { value: 'pop', label: t('极短一声（0.2 秒，最不吵）') },
      { value: 'chime', label: t('三音琶音（0.9 秒）') },
      { value: 'bell', label: t('单个钟音（1.3 秒）') },
      { value: 'custom', label: t('用我自己的 wav（填下面的路径）') },
      { value: 'system', label: t('沿用 Windows 通知音（原来那个，偏吵）') },
    ],
    hint: t('都是插件自带的小 wav，不依赖系统声音；改完敲 /ring 立刻试听'),
  },
  /**
   * 自定义 WAV 的相对路径按工作区解析。文件不存在时使用 soft，
   * 并通过 /ring 报告文件未找到。
   */
  soundCustomPath: {
    label: t('自己的提示音文件（.wav）'),
    type: 'text',
    default: '',
    hint: t('当上面选了「用我自己的 wav」时用它；相对路径按工作区算，留空则用推荐音'),
  },
  soundOnlyWhenAway: {
    label: t('这一声只在你没看着时响'),
    type: 'bool',
    default: false,
    hint: t('关着 = 你在看着也响（codex 就是这样）；开着 = 你正盯着它就别再吵你'),
  },
  minSeconds: {
    label: t('跑多久才算一件活（秒）'),
    type: 'number',
    default: 0,
    min: 0,
    max: 3600,
    hint: t('跑得比这短的轮次不提醒，0 = 不设门槛'),
  },
};

const NOTIFY_COMMAND = { id: 'notify', label: t('测一条桌面通知'), hint: t('立刻弹一条测试通知，并报出当前开关') };
const RING_COMMAND = { id: 'ring', label: t('试听完成提示音'), hint: t('立刻响一声；敲 /ring pop 之类可以逐个试听挑音色') };

module.exports = {
  params: PARAMS,
  name: 'desk-notify',
  description: t('桌面通知：干完活、而这个软件不在前台的时候才弹一条，一秒都不打扰正在看的人'),

  setup(api) {
    const headless = typeof api.headless === 'boolean' ? api.headless
      : ['1', 'true', 'yes', 'on'].includes(String(process.env.ENSOUL_HEADLESS ?? '').trim().toLowerCase())
        || process.argv.includes('--headless');
    if (headless) {
      activeBring = null;
      api.addCommand(NOTIFY_COMMAND, () => t('无头模式下无法发送桌面通知。'));
      api.addCommand(RING_COMMAND, () => t('无头模式下无法播放完成提示音。'));
      return;
    }

    /** 参数 setup 时读一次就够 —— 改了参数核心会让插件重新 setup */
    const conf = {
      enabled: api.param('enabled') !== false,
      idleOnly: api.param('idleOnly') !== false,
      sound: api.param('sound') !== false,
      soundAllDone: api.param('soundAllDone') !== false,
      soundFile: normalizeSoundKey(api.param('soundFile')),
      soundCustomPath: String(api.param('soundCustomPath') || ''),
      soundOnlyWhenAway: api.param('soundOnlyWhenAway') === true,
      minSeconds: Math.max(0, Number(api.param('minSeconds')) || 0),
    };

    /**
     * 上岗那一刻：比它更早**收工**的轮次都是「我还没来」的事，一声不吭。
     * 门槛卡在收工时刻、不卡开工时刻 —— 上岗时还在跑的那些，收工那一跳照样叫，
     * 否则改一次参数（插件会重新 setup）就把正在跑的那一轮通知吞掉了。
     */
    const startedAt = Date.now();
    /** 处理过的轮次：panelId:at -> 记下的时刻 */
    const seen = new Map();
    let turnSnapshot = null;
    let primed = false;
    let busy = false;

    const keyOf = (row) => String(row.panelId) + ':' + String(row.at);

    function readTurns() {
      let best = null;
      for (const p of candidates(JOURNAL)) {
        try {
          const stat = fs.statSync(p, { bigint: true });
          const modified = stat.mtimeNs ?? Number(stat.mtimeMs) * 1e6;
          if (!best || modified > best.modified) best = { p, stat, modified };
        } catch {
          /* 这一份没有：看下一份 */
        }
      }

      const fingerprint = best && journalFingerprint(best.stat);
      if (fingerprint && turnSnapshot?.path === best.p && turnSnapshot.fingerprint === fingerprint) {
        return turnSnapshot.rows;
      }
      turnSnapshot = null;
      if (!best) return [];

      try {
        const content = fs.readFileSync(best.p, 'utf8');
        // 原子替换可能发生在 stat 和 read 之间，等下一拍读一份完整的快照。
        if (fingerprint && journalFingerprint(fs.statSync(best.p, { bigint: true })) !== fingerprint) return [];
        const j = JSON.parse(content);
        if (!Array.isArray(j?.turns)) return [];
        const rows = j.turns.filter(r => r && r.panelId && r.at);
        if (fingerprint) turnSnapshot = { path: best.p, fingerprint, rows };
        return rows;
      } catch {
        return []; // 读到一半或暂时失败，下次重试。
      }
    }

    function mark(key) {
      seen.set(key, Date.now());
      if (seen.size <= SEEN_MAX) return;
      let oldestKey = '';
      let oldest = Infinity;
      for (const [k, v] of seen) {
        if (v < oldest) {
          oldest = v;
          oldestKey = k;
        }
      }
      if (oldestKey) seen.delete(oldestKey);
    }

    function appFocused() {
      try {
        return el.BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused());
      } catch {
        return false;
      }
    }

    /** 只有用户点通知时才调用导航。 */
    activeBring = (panelId) => {
      try {
        if (panelId) {
          if (typeof api.focusPanel === 'function') return api.focusPanel(panelId);
          if (api.activatePanel(panelId) === false) return false;
        }
        return Boolean(el.app?.emit('activate'));
      } catch {
        return false;
      }
    };

    /** 这块面板最后一句说了什么 —— 通知里那一行预览取它 */
    function previewOf(panel) {
      const chat = Array.isArray(panel && panel.chat) ? panel.chat : [];
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const m = chat[i];
        // silent 的是机器触发的那几句（派单叫醒之类），不是它干出来的东西
        if (!m || m.role !== 'assistant' || m.silent) continue;
        const text = String(m.content || '').replace(/\s+/g, ' ').trim();
        if (text) return text.slice(0, BODY_MAX);
      }
      return '';
    }

    /** 弹一条系统通知。合并多条完成消息时，点击回到列表第一块面板。 */
    function push(title, body, items) {
      if (!el || typeof el.Notification !== 'function') {
        api.log(t('这个环境没有系统通知能力，跳过'));
        return false;
      }
      try {
        if (typeof el.Notification.isSupported === 'function' && !el.Notification.isSupported()) return false;
      } catch {
        return false;
      }
      const panelId = (items[0] && items[0].panel && items[0].panel.id) || '';
      try {
        armActivation();
        const id = activationArmed ? randomUUID() : '';
        const options = {
          title: String(title || '').slice(0, 120),
          body: String(body || '').slice(0, 400),
          silent: !conf.sound,
        };
        if (id) {
          options.id = id;
          options.toastXml = windowsToastXml(options, panelId);
        }
        const n = new el.Notification(options);
        n.on('click', () => activateNotification(panelId, id));
        keepNotification(n);
        n.show();
        return true;
      } catch (e) {
        // 没权限、系统不给弹 —— 提醒不是主流程，一行日志就够
        api.log(t('通知发不出去：{err}', { err: String((e && e.message) || e) }));
        return false;
      }
    }

    /** 一条通知说清「谁干完了、干成了什么」；同一跳里好几块一起收工就合成一条 */
    function announce(items) {
      if (conf.idleOnly && appFocused()) return;

      const list = items.slice(0, LIST_MAX);
      const one = list.length === 1;
      const first = list[0];
      const nameOf = (x) => String((x.panel && x.panel.title) || t('一块面板'));
      const failed = (x) => x.row.status === 'failed';

      const title = one
        ? nameOf(first) + ' · ' + (failed(first) ? t('出错了') : t('干完了'))
        : t('{n} 块面板干完了', { n: items.length });

      const body = list
        .map((x) => {
          const line = previewOf(x.panel) || String(x.row.text || '').trim() || (failed(x) ? t('这一轮没跑完') : t('已经完成'));
          return one ? line : nameOf(x) + '：' + line;
        })
        .join('\n');

      push(title, body, items);
    }

    /* ══ 「所有活都干完了」—— 一整批，不是一块面板 ═══════════════════════════
     *
     * 所有对话面板和后台任务都空闲后，为整批工作播放一次完成音。
     *
     * 三处都要看，少一处就漏：
     *   · api.isRunning(id)  面板正在跑（内存态运行表，比落盘的 status 可信）
     *   · panel.outbox       跑了但后面还排着话 —— 马上就又忙起来，此刻不是"完"
     *   · 流水条里的 running  上一跳刚开工、运行表还没更新上的那一瞬间
     *
     * 「忙 → 闲」这个**边沿**才响。所以先见到过一次忙，才有资格响 —— 开机时本
     * 来就闲着，那样响一声纯属惊吓。
     *
     * 再加一道 SETTLE：闲要**连续**闲够这么久才算真完。原因是队首那条从"上一轮
     * 收尾"到"新的一轮开工"之间有一段空档，一见到空档就响，会在连环派活时
     * 中间插好几声。
     */
    const SETTLE = 1500;
    /** 见过忙没有 —— 只有它翻过面，"完"这个字才有意义 */
    let sawWork = false;
    /** 从什么时候起一直是闲的（0 = 此刻忙着） */
    let idleSince = 0;
    /** 上一次响的时刻 —— 兜底冷却，防止状态抖动把铃声打成机关枪 */
    const RING_COOLDOWN = 5000;
    let rangAt = 0;

    function busyNow(rows, panels) {
      for (const p of panels) {
        if (!p || !p.id) continue;
        if (api.isRunning && api.isRunning(String(p.id))) return true;
        if (Array.isArray(p.outbox) && p.outbox.length) return true;
      }
      if (rows.some((r) => r && r.status === 'running')) return true;
      // 后台还有活（长命令、分身、派出去没交回来的单）—— 那也不算"全都干完了"
      return backgroundBusy();
    }

    /**
     * 插件自己的活：后台任务、分身、派出去还没交付的单。
     *
     * 对话结束后，后台任务、分身和派单可能还未完成。
     *
     * 只读，不回写：这三份文件分别归 jobs / subagent / dispatch 写（跟本插件
     * 读流水条同一个路子）。读不到就当没活 —— 宁可少响，不可误报。
     */
    function backgroundBusy() {
      // jobs：child 还在 → running（见 plugins/jobs 的 statusOf）。
      // 常驻服务会持续处于 running，排除它们才能在有限任务完成后发出提示音。
      for (const j of readJson(JOBS_FILE, (j) => (j && Array.isArray(j.jobs) ? j.jobs : []))) {
        if (!j || String(j.status) !== 'running') continue;
        if (isServerJob(j)) continue;
        return true;
      }
      // 分身：只要还有没 settled 的
      for (const s of readJson(SUBAGENTS_FILE, (j) => j && Array.isArray(j.list) ? j.list : [])) {
        if (s && !SETTLED_SUB.includes(String(s.status))) return true;
      }
      // 派出去的单：pending = 对方还在办
      for (const tk of readJson(INBOX_FILE, (j) => (Array.isArray(j) ? j : j && Array.isArray(j.entries) ? j.entries : []))) {
        if (tk && String(tk.status) === 'pending') return true;
      }
      return false;
    }

    /**
     * 这条后台任务是**长驻服务**，不是一件会干完的活。
     *
     * 判据用"起来多久"而不是命令里有没有 `server` 字样 —— 后者太脆（换个写法就漏），
     * 而长驻服务有一个硬特征：它**一直不结束**。一条活干了半小时以上还没完，
     * 就不该被算成"手上还有活等着响铃"。
     *
     * 阈值取 30 分钟：正常一轮对话很少跑这么久；真跑那么久的构建/测试，
     * 少响一声也只是少一声，比永远不响好。
     */
    const SERVER_AGE = 30 * 60 * 1000;
    function isServerJob(job) {
      const at = Number(job && (job.startedAt || job.at)) || 0;
      if (!at) return false;
      return Date.now() - at > SERVER_AGE;
    }

    /**
     * 读一份别人的状态文件 —— 形状不对就当没数据，绝不让别人的脏数据带崩这里。
     *
     * **两份都读**：这几份文件是"项目作用域"的，`api.dataPath()` 通常已经指到
     * `projects/<hash>/.ensoul/state/` 那一份；但插件装的位置、核心的工作区判定
     * 一变，就可能指到应用数据根下那份**早就不动的旧账**（run-hud 踩过一次：
     * 屏幕上整排"刚开跑"，而会话其实跑了好几分钟）。
     *
     * 所以这里不去猜哪份是真的：两侧都读、合并起来看。读不到就当没活 ——
     * 宁可少响一声，不可在还有活的时候骗人说干完了。
     */
    function readJson(rel, pick) {
      const out = [];
      const seen = new Set();
      for (const p of candidates(rel)) {
        try {
          const rows = pick(JSON.parse(fs.readFileSync(p, 'utf8'))) || [];
          for (const r of rows) {
            const k = JSON.stringify(r && (r.id || r.token) ? (r.id || r.token) + ':' + String(r.status) : r);
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(r);
          }
        } catch {
          /* 这一份没有 / 读了一半：换下一份 */
        }
      }
      return out;
    }

    /** 同一个逻辑路径可能的两个落点：项目作用域那份 + 应用数据根那份 */
    function candidates(rel) {
      const list = [];
      try {
        list.push(api.dataPath(rel));
      } catch {
        /* 没有 dataPath 就算了 */
      }
      try {
        const root = api.dataPath('.');
        const base = rel.replace(/^\.ensoul[\\/]/, '');
        list.push(path.join(root, '.ensoul', base));
      } catch {
        /* 同上 */
      }
      return [...new Set(list.filter(Boolean))];
    }

    /**
     * 响一声。
     *
     * 音源是插件自带的四个合成音（assets/done-*.wav），不走 `Notification` 的 sound：
     * 那个音绑在**卡片**上，一响就意味着又弹了一条通知，而这里要的是"活干完了"
     * 这一声，跟弹不弹通知无关（通知默认还只在你没看着的时候弹）。
     * 用户填了自定义 wav 就放他的；一个都找不到才退回蜂鸣，绝不放系统通知音。
     */
    function ring() {
      const now = Date.now();
      if (now - rangAt < RING_COOLDOWN) return;
      rangAt = now;
      if (conf.soundOnlyWhenAway && appFocused()) return;

      const file = soundPath(conf.soundFile, conf.soundCustomPath, api.workspace);
      if (file && playSound(file)) {
        api.log(t('活都干完了，响了一声') + '：' + file);
        return;
      }
      try {
        if (el && el.shell && typeof el.shell.beep === 'function') el.shell.beep();
      } catch {
        /* 连蜂鸣都没有：这一声就算了，不是主流程 */
      }
    }

    /** 一拍里要做的第二件事：判断这一批是不是刚干完 */
    function checkAllDone(rows, panels) {
      if (busyNow(rows, panels)) {
        sawWork = true;
        idleSince = 0;
        return;
      }
      if (!sawWork) return; // 从来没见过忙 —— 开机就闲着，不该响
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince < SETTLE) return;
      // 响过就把"见过忙"翻回来：同一批活只响一次，下一次开工重新记
      sawWork = false;
      idleSince = 0;
      ring();
    }

    function tick() {
      if (busy) return;
      busy = true;
      try {
        const rows = readTurns();
        const panels = api.panels() || [];

        // 第一跳只认底：已经在台上的轮次全记成「看过了」，不补发历史通知。
        // running 的那些**不记** —— 它们还没收工，收工那一跳正是要通知的。
        if (!primed) {
          if (conf.enabled) {
            for (const r of rows) if (r.status !== 'running') mark(keyOf(r));
          }
          primed = true;
          // 认底这一跳不判"干完了"：那一批是插件上岗前的旧账，响了反而是假的
          sawWork = conf.soundAllDone && busyNow(rows, panels);
          return;
        }

        if (conf.enabled) {
          const panelById = new Map(panels.map((p) => [String(p.id), p]));
          const fresh = [];
          for (const r of rows) {
            if (r.status === 'running') continue; // 还在跑：留到收尾那一跳再说
            const key = keyOf(r);
            if (seen.has(key)) continue;
            mark(key);
            const endedAt = Number(r.endedAt) || 0;
            if (endedAt < startedAt) continue; // 上岗之前就收工了
            if (r.status !== 'done' && r.status !== 'failed') continue; // 人按停的 / 开机扫出来的旧账，不吵
            const spent = endedAt - (Number(r.at) || 0);
            if (spent < conf.minSeconds * 1000) continue;
            const panel = panelById.get(String(r.panelId)) || null;
            if (!panel) continue; // 面板已经关了 —— 点了通知也没地方落
            fresh.push({ row: r, panel });
          }
          if (fresh.length) announce(fresh);
        }

        // 第二件事：这一批是不是**全干完了**（跟上面"谁收工了"是两笔不同的账）
        if (conf.soundAllDone) checkAllDone(rows, panels);
      } catch (e) {
        api.log('[desk-notify] ' + String((e && e.message) || e));
      } finally {
        busy = false;
      }
    }

    if (conf.enabled || conf.soundAllDone) {
      pendingTimer = setInterval(tick, TICK);
      pendingTimer?.unref?.();
      // 新的设置装载后立即认底，免得把停用期间完成的任务当成新任务。
      tick();
    }

    /**
     * /notify —— 自检：当场弹一条，顺便把当前开关说清楚。
     *
     * 通知这种东西失败了是**看不见**的（系统没给权限、被专注助手挡了、Windows 通知关了），
     * 用户只会觉得"这功能是不是没做"。所以给一条能立刻验证的路，比解释十句强。
     */
    api.addCommand(
      NOTIFY_COMMAND,
      () => {
        const stateText =
          t('· 弹通知：{v}', { v: conf.enabled ? t('已开启') : t('已关闭') }) +
          '\n' +
          t('· 只在你没看着时弹：{v}', { v: conf.idleOnly ? t('通知已开启') : t('通知已关闭（每轮都提醒）') }) +
          '\n' +
          t('· 全部干完响一声：{v}', { v: conf.soundAllDone ? t('已开启') : t('已关闭') }) +
          '\n' +
          t('· 响哪一种：{v}', { v: conf.soundFile }) +
          '\n' +
          t('· 这一刻这个软件在前台：{v}', { v: appFocused() ? t('在前台') : t('在后台') });
        const ok = push(t('桌面通知自检'), t('看到这一条就说明系统那侧是通的。'), []);
        return (
          stateText +
          '\n' +
          (ok ? t('（已请求系统显示测试通知。看到后点击可回到主窗口。）') : t('（这条没能弹出去：系统那侧被挡住了）'))
        );
      },
    );

    /**
     * /ring —— 试听完成音。
     *
     * 为什么单独一条：提示音和通知是两件事，测试也要能分开测。用户在**开着** ensoul
     * 的情况下想验"全干完会不会响"，等一批活跑完太麻烦 —— 直接敲这个。
     * 带个档位名（/ring pop）就只试那一个，方便挑音色；不带就顺着播四个让人挑。
     */
    api.addCommand(
      RING_COMMAND,
      (arg) => {
        const want = String(arg || '').trim().toLowerCase();
        // `system` / `custom` 也允许单独试听 —— 前者是对照，后者是验"我填的路径对不对"
        const allowed = [...Object.keys(OWN_SOUNDS), 'system', 'custom'];
        const keys = want ? (allowed.includes(want) ? [want] : []) : ['soft', 'pop', 'chime', 'bell'];

        if (!keys.length) {
          return t('没有「{v}」这个音色。可选：{list}（再加 system = 系统通知音、custom = 你填的那个文件）', {
            v: want,
            list: Object.keys(OWN_SOUNDS).join(' / '),
          });
        }
        // 选了 custom 但文件不在：别装作放了，明确告诉他路径没找到 —— 静默退回等于骗人
        if (want === 'custom' && !customSoundPath(conf.soundCustomPath, api.workspace)) {
          return t('「用我自己的 wav」那一档填的路径找不到：{p}\n现在是退回推荐音在响。请填一个 .wav 的完整路径（相对路径按工作区算）。', {
            p: conf.soundCustomPath || t('（还没填）'),
          });
        }
        if (!conf.soundAllDone && !want) {
          return t('「所有活都干完时响一声」现在是关着的（设置里能开）。');
        }

        // 逐个试听时错开一点：叠在一起就听不出是哪个了
        const played = [];
        keys.forEach((k, i) => {
          const file = soundPath(k, conf.soundCustomPath, api.workspace);
          if (!file) return;
          const at = i * 900;
          if (at === 0) {
            if (playSound(file)) played.push(k);
          } else {
            const h = setTimeout(() => playSound(file), at);
            if (h && typeof h.unref === 'function') h.unref();
            played.push(k);
          }
        });

        if (played.length) {
          return t('正在播：{list}', {
            list: played.join(' → '),
          }) + (want ? '（' + soundPath(want, conf.soundCustomPath, api.workspace) + '）' : '');
        }
        try {
          if (el && el.shell && typeof el.shell.beep === 'function') {
            el.shell.beep();
            return t('系统里没有那个 wav，已经退回蜂鸣。');
          }
        } catch {
          /* 连蜂鸣都没有 */
        }
        return t('这个环境放不出声音（非 Windows，或者 wav 不见了）。');
      },
    );

    api.log(
      t('就绪：干完活时如果你没在看着，会弹一条系统通知（盯 {file}）', { file: JOURNAL }) +
        (conf.idleOnly ? '' : t('；已设成每一轮都提醒')),
    );

    /*
     * 把静态激活回调**现在就挂上**，不等第一次弹通知。
     *
     * 理由：用户可能先关掉通知、只用那个声音，然后在系统里回头点了一条旧 toast ——
     * 那时候 push() 从没跑过，回调没挂上，点了就是没反应。挂在这里成本为零。
     */
    armActivation();
  },

  dispose() {
    if (pendingTimer) clearInterval(pendingTimer);
    pendingTimer = null;
    // 已显示的通知可能仍发回事件。停用后停止导航。
    activeBring = null;
  },
};

/** dispose 要能收掉它 —— 插件文件改了会重装，旧那份的 interval 留在外面就永远跑着 */
let pendingTimer = null;

/**
 * 弹出的通知对象要**自己留着引用**。
 *
 * 这是 Windows 上"点通知没反应"最经典的一个死因：`new Notification(...)` 只用
 * 一个局部 const 接住，show() 之后函数就返回了 —— 对象被 GC 掉，而 toast 还挂在
 * 系统通知中心里。用户过一会儿去点它，那一下的 click 事件发给了**一个已经被回收的
 * 事件发射器**，于是什么都没发生，日志里也没有任何痕迹。
 *
 * 留多久：同一时刻最多留最近 50 条，够用户回头看几条了。
 */
const aliveNotifications = [];
const ALIVE_MAX = 50;

function keepNotification(n) {
  aliveNotifications.push(n);
  while (aliveNotifications.length > ALIVE_MAX) aliveNotifications.shift();
}

/** Windows 静态回调覆盖应用内所有通知。只认本插件显式写入的跳转。 */
const ACTIVATION_SOURCE = 'ensoul-desk-notify';
let activeBring = null;
let activationArmed = false;
const recentClicks = new Map();

const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
function escapeXml(value) {
  return value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
    .replace(/[&<>"']/g, (ch) => XML_ENTITIES[ch]);
}

function windowsToastXml({ id, title, body, silent }, panelId) {
  const launch = new URLSearchParams({ type: 'click', tag: id, source: ACTIVATION_SOURCE, panel: panelId });
  const audio = silent ? '<audio silent="true"/>' : '';
  // 标题栏的应用名和图标仍由应用的 AUMID 提供。
  return '<toast launch="' + escapeXml(launch.toString()) + '"><visual><binding template="ToastGeneric">' +
    '<text>' + escapeXml(title) + '</text><text>' + escapeXml(body) + '</text></binding></visual>' + audio + '</toast>';
}

function activateNotification(panelId, id) {
  if (!activeBring) return;
  if (id) {
    // Windows 可以把同一次点击同时派给静态和实例监听器。
    const now = Date.now();
    if (now - (recentClicks.get(id) ?? -Infinity) < 1000) return;
    recentClicks.delete(id);
    recentClicks.set(id, now);
    if (recentClicks.size > ALIVE_MAX) recentClicks.delete(recentClicks.keys().next().value);
  }
  activeBring(panelId);
}

function armActivation() {
  if (process.platform !== 'win32' || activationArmed) return;
  const N = el && el.Notification;
  if (!N || typeof N.handleActivation !== 'function') return;
  try {
    N.handleActivation((details) => {
      if (details?.type !== 'click' || typeof details.arguments !== 'string') return;
      const args = new URLSearchParams(details.arguments);
      const id = args.get('tag');
      if (args.get('source') !== ACTIVATION_SOURCE || !args.has('panel')
          || !id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return;
      activateNotification(args.get('panel'), id);
    });
    activationArmed = true;
  } catch {
    // 静态通道不可用时，由实例点击处理。
  }
}

/* ══ 提示音 ═══════════════════════════════════════════════════════════════
 *
 * 走 winmm 的 PlaySoundW，而不是 `new Notification({sound})` 或者 Electron 的
 * `shell.beep()`：
 *   · Notification 自带那个音绑在**卡片**上 —— 一响就意味着又弹了一条通知；
 *     而"活干完了"这一声跟弹不弹卡片是两件事（通知默认还只在你没看着时弹）。
 *   · shell.beep() 在 Windows 上就是一声很薄的 system beep，不像"完成"。
 *
 * 音源是**插件自己合成的**（assets/done-*.wav，生成脚本 assets/make-sounds.js）：
 * 自带提示音采用无混响的短音色，与 Windows 通知音区分。
 * `system` 和 `custom` 分别表示显式选择系统音和自定义 WAV。
 * 旧的 notify/ding 配置按 normalizeSoundKey 迁移至默认完成音。
 */
const ASSET_DIR = path.join(__dirname, 'assets');
/** 插件自带的四个完成音 */
const OWN_SOUNDS = {
  soft: 'done-soft.wav',
  bell: 'done-bell.wav',
  chime: 'done-chime.wav',
  pop: 'done-pop.wav',
};
/** 兜底的老路：Windows 自带通知音（只在用户显式选 system 时用） */
const MEDIA_DIR = 'C:\\Windows\\Media';
const SYSTEM_SOUNDS = {
  notify: 'notify.wav',
  ding: 'ding.wav',
  chimes: 'chimes.wav',
  tada: 'tada.wav',
};

/**
 * 把配置里的值归一成**现在**合法的档位。
 *
 * 老配置里存着 notify / ding / chimes / tada —— 那是上一版只有系统音的年代。
 * 现在这几个档位已经没了，留着会让设置面板显示一个空选项，用户不知道发生了什么。
 * 统一折到 `soft`（推荐音），并且不偷偷换成 system：他嫌难听的正是那个。
 */
function normalizeSoundKey(v) {
  const k = String(v || '').trim();
  if (k === 'system' || k === 'custom') return k;
  if (OWN_SOUNDS[k]) return k;
  return 'soft';
}

/**
 * 「用我自己的 wav」那一档：把用户填的路径解析成真实文件。
 *
 * 相对路径按**工作区**算（用户填 `assets/ding.wav` 是最自然的写法）。
 * 找不到就返回空串，让调用方退回 soft —— **不许退回 system**：
 * 他填自定义正是因为不想听系统那一声，静默换成系统音等于偷偷反悔。
 */
function customSoundPath(raw, workspaceRoot) {
  const p = String(raw || '').trim().replace(/^"(.*)"$/, '$1');
  if (!p) return '';
  try {
    const abs = path.isAbsolute(p) ? p : path.join(workspaceRoot || process.cwd(), p);
    if (!/\.wav$/i.test(abs)) return ''; // PlaySoundW 只吃 wav
    return fs.existsSync(abs) ? abs : '';
  } catch {
    return '';
  }
}

/**
 * 解析成最终要播的 wav 路径（'' = 一个都找不到，调用方退回蜂鸣）。
 *
 * @param key      soundFile 那一档
 * @param custom   用户填的自定义路径（仅 custom 档用）
 * @param root     工作区根，解析相对路径用
 */
function soundPath(key, custom, root) {
  const k = normalizeSoundKey(key);
  if (k === 'system') return systemSoundPath('notify');
  if (k === 'custom') {
    const mine = customSoundPath(custom, root);
    // 填了但文件不在（或不是 wav）：退回推荐音，**不退回系统通知音**
    if (mine) return mine;
  } else {
    const own = OWN_SOUNDS[k];
    if (own) {
      const file = path.join(ASSET_DIR, own);
      try {
        if (fs.existsSync(file)) return file;
      } catch {
        /* 落下去走推荐音兜底 */
      }
    }
  }
  // 插件自带的 wav 被人删了：退回系统音，至少还有一声
  const fallback = path.join(ASSET_DIR, OWN_SOUNDS.soft);
  try {
    if (fs.existsSync(fallback)) return fallback;
  } catch {
    /* 下面系统音兜底 */
  }
  return systemSoundPath('notify');
}

function systemSoundPath(key) {
  const name = SYSTEM_SOUNDS[String(key || 'notify')] || SYSTEM_SOUNDS.notify;
  const file = path.join(MEDIA_DIR, name);
  try {
    return fs.existsSync(file) ? file : '';
  } catch {
    return '';
  }
}

let _winmm = null;
let _winmmBound = false;

/**
 * 响一声（异步，不阻塞主进程）。
 *
 * 标志位拆开说：
 *   SND_FILENAME 0x00020000  给它一条文件路径，而不是内存里的波形
 *   SND_ASYNC    0x00000001  交给系统自己放完，我们不等。同步放会卡住主进程
 *                            1~2 秒 —— 那正好是界面该更新的时候
 *   SND_NODEFAULT 0x00000002 WAV 无法读取时禁止系统播放默认提示音。
 */
const SND_FILENAME = 0x00020000;
const SND_ASYNC = 0x00000001;
const SND_NODEFAULT = 0x00000002;

function playSound(file) {
  if (process.platform !== 'win32') return false;
  if (!file) return false;
  if (!_winmmBound) {
    _winmmBound = true;
    try {
      _winmm = require('koffi').load('winmm.dll').func('bool __stdcall PlaySoundW(str16 pszSound, void *hmod, uint32 fdwSound)');
    } catch {
      _winmm = null;
    }
  }
  if (!_winmm) return false;
  try {
    return Boolean(_winmm(file, null, SND_FILENAME | SND_ASYNC | SND_NODEFAULT));
  } catch {
    return false;
  }
}
