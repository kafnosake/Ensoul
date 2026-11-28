/**
 * 白板 —— 只有一种块，块之间无限接线，白板只负责传导。
 *
 * ── 一种块 ────────────────────────────────────────────────────────
 * 块上只有两样是用户写的：一句大白话（text）+ 一段编译出来的逻辑（hook）。
 * hook 是「让 AI 写逻辑」按出来的结果。白板不认识"定时任务"这个词 ——
 * 它只认 hook 里两件事：什么时候动（on/every/at/days/idle/startup）、
 * 动的时候做什么（do），以及做完把结果顺着 out 往下传。
 * 一个块能接无限个下游；同一个块也能被无限个上游指着。
 *
 * ── 销毁（这一版的重点）──────────────────────────────────────────
 * 六种销毁，每一种都留墓碑（白板上看得见"什么时候没的、为什么"）：
 *   1 once   跑完这一次就自己销毁
 *   2 count  用满 N 次销毁
 *   3 after  活了 N 秒销毁
 *   4 at     到了某个时刻销毁
 *   5 级联   一个块没了，只靠它活着的下游跟着没；还有别人指着它就留着
 *   6 清空   整块白板推平（一条条进墓碑，不是无声抹掉）
 * 另外每跳都做：指向已消失的块的线剪掉（悬空边）；本来就没有输入的块只标
 * "没输入"，绝不自动销毁 —— 避免未连线的新节点在编辑过程中被误清理。
 *
 * 系统通知一个都不发（不弹窗、不响铃）：要提醒就记在白板上、摆进提示里。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
let el = null;
try { el = require('electron'); } catch { el = null; }
/** 秒表（插件被停用/重载时 dispose 要收掉它） */
let timer = null;

const TICK = 1000;
const MAX_NODES = 300;
const MAX_TEXT = 400;
const MAX_FIRES = 120;
const MAX_TOMBS = 60;
const MAX_CMDS = 20;
const MAX_CMD_LEN = 2000;
const MAX_WAIT_MS = 10 * 60 * 1000;
const OUT_KEEP = 1200;
const MAX_DEPTH = 32;
const DEBOUNCE = 1200;

/** 'HH:MM' -> 那之后最近的一次（今天过了就明天） */
function nextAt(hhmm, from) {
  const m = /^([0-9]{1,2}):([0-9]{2})$/.exec(String(hhmm || '').trim());
  if (!m) return 0;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return 0;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setHours(h, mi, 0, 0);
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** 每周某几天 + 某时刻 -> 下一次 */
function nextDays(days, hhmm, from) {
  const list = (Array.isArray(days) ? days : []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  if (!list.length) return 0;
  const m = /^([0-9]{1,2}):([0-9]{2})$/.exec(String(hhmm || '').trim());
  const h = m ? Number(m[1]) : 9;
  const mi = m ? Number(m[2]) : 0;
  for (let i = 0; i < 8; i += 1) {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    d.setHours(h, mi, 0, 0);
    if (d.getTime() > from && list.includes(d.getDay())) return d.getTime();
  }
  return 0;
}

function parseAt(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^[0-9]{1,2}:[0-9]{2}$/.test(s)) return nextAt(s, Date.now());
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

const stamp = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false });

/** stop=at 的「到点」：写 HH:MM 取最近那一次，写完整时间就照它 */
function normDieAt(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^[0-9]{1,2}:[0-9]{2}$/.test(s)) return nextAt(s, Date.now());
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/** 秒数说成人话 */
function human(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  if (n > 0 && n % 86400 === 0) return (n / 86400) + ' 天';
  if (n > 0 && n % 3600 === 0) return (n / 3600) + ' 小时';
  if (n > 0 && n % 60 === 0) return (n / 60) + ' 分钟';
  return n + t(' 秒');
}

const WHEN_KINDS = ['once', 'every', 'at', 'days', 'idle', 'startup', 'manual'];
const DO_KINDS = ['cmd', 'panel', 'new', 'note', 'signal'];
const STOP_KINDS = ['never', 'once', 'count', 'after', 'at'];

/** 卡片上能画出来的控件种类 —— AI 在 ui 里点名，前端照着画，两边不认业务 */
const UI_TYPES = ['number', 'time', 'days', 'select', 'text', 'lines', 'toggle', 'button'];
/** ui 里能指的路径：只许落在 hook 自己的地盘上 */
const UI_PATH = /^(when\.(type|every|at|days|idle)|do\.(type|cmds|panelId|text|newKind|newTitle|silent)|stop|times|after|dieAt|note)$/;

/**
 * 卡片上要露出哪些可调参数 —— 这是块的「接口」那一半。
 * hook 决定块怎么跑，ui 决定人能在卡片上改哪几样；两份都由 AI 一次编译给出来。
 * 形状可能很怪（模型写的），所以只放行认识的类型和路径。
 */
function normUi(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const f of raw.slice(0, 24)) {
    if (!f || typeof f !== 'object') continue;
    const type = UI_TYPES.includes(f.type) ? f.type : '';
    if (!type) continue;
    const p = String(f.path == null ? '' : f.path).trim();
    if (type !== 'button' && !UI_PATH.test(p)) continue;
    const item = { type, path: p, label: String(f.label || '').trim().slice(0, 20) };
    if (f.placeholder != null) item.placeholder = String(f.placeholder).slice(0, 60);
    if (f.min != null && Number.isFinite(Number(f.min))) item.min = Number(f.min);
    if (f.max != null && Number.isFinite(Number(f.max))) item.max = Number(f.max);
    if (f.step != null && Number.isFinite(Number(f.step))) item.step = Number(f.step);
    if (Array.isArray(f.units)) {
      item.units = f.units.slice(0, 6)
        .map((u) => ({
          v: String((u && u.v) || '').slice(0, 6),
          label: String((u && u.label) || (u && u.v) || '').slice(0, 6),
          f: Math.max(1, Number((u && u.f) || 1)),
        }))
        .filter((u) => u.v);
    }
    if (Array.isArray(f.options)) {
      item.options = f.options.slice(0, 30)
        .map((o) => (o && typeof o === 'object'
          ? { v: String(o.v == null ? '' : o.v).slice(0, 40), label: String(o.label == null ? o.v : o.label).slice(0, 24) }
          : { v: String(o).slice(0, 40), label: String(o).slice(0, 24) }))
        .filter((o) => o.v !== '');
    }
    if (f.run) item.run = String(f.run).slice(0, 20);
    out.push(item);
  }
  return out;
}

/** hook 是 AI 写出来的，字段可能缺、可能是怪类型 —— 只信认识的那部分 */
function normHook(raw) {
  const h = raw && typeof raw === 'object' ? raw : {};
  const w = h.when && typeof h.when === 'object' ? h.when : {};
  const a = h.do && typeof h.do === 'object' ? h.do : {};
  const cmds = [];
  if (Array.isArray(a.cmds)) {
    for (const c of a.cmds.slice(0, MAX_CMDS)) {
      const s = String(c == null ? '' : c).trim().slice(0, MAX_CMD_LEN);
      if (s) cmds.push(s);
    }
  }
  return {
    when: {
      type: WHEN_KINDS.includes(w.type) ? w.type : 'every',
      every: Math.max(1, Math.floor(Number(w.every) || 3600)),
      at: String(w.at || '').trim().slice(0, 20),
      days: Array.isArray(w.days) ? [...new Set(w.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [],
      idle: Math.max(1, Math.floor(Number(w.idle) || 10)),
    },
    do: {
      type: DO_KINDS.includes(a.type) ? a.type : 'note',
      cmds,
      panelId: String(a.panelId || ''),
      text: String(a.text || '').trim().slice(0, 800),
      newKind: String(a.newKind || '').trim().slice(0, 40),
      newTitle: String(a.newTitle || '').trim().slice(0, 40),
      silent: a.silent !== false,
    },
    stop: STOP_KINDS.includes(h.stop) ? h.stop : 'never',
    times: Math.max(1, Math.floor(Number(h.times) || 1)),
    after: Math.max(1, Math.floor(Number(h.after) || 3600)),
    dieAt: normDieAt(h.dieAt),
    faded: h.faded === true,
    note: String(h.note || '').trim().slice(0, 160),
    ui: normUi(h.ui),
  };
}

/** 白板状态：只有 nodes / fires / tombs / seq / at 五样 */
function normalize(raw) {
  const out = { at: 0, seq: 0, nodes: [], fires: [], tombs: [], inbox: [] };
  if (!raw || typeof raw !== 'object') return out;
  out.at = Number(raw.at) || 0;
  out.seq = Math.max(0, Math.floor(Number(raw.seq) || 0));

  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  for (const n of nodes.slice(0, MAX_NODES)) {
    if (!n || typeof n !== 'object') continue;
    const id = String(n.id || '').trim().slice(0, 20);
    if (!id) continue;
    const out2 = [];
    if (Array.isArray(n.out)) {
      for (const o of n.out.slice(0, 60)) {
        const s = String(o || '').trim().slice(0, 20);
        if (s && s !== id && !out2.includes(s)) out2.push(s);
      }
    }
    out.nodes.push({
      id,
      text: String(n.text || '').slice(0, MAX_TEXT),
      hook: n.hook ? normHook(n.hook) : null,
      out: out2,
      bx: Math.max(0, Math.round(Number(n.bx) || 0)),
      by: Math.max(0, Math.round(Number(n.by) || 0)),
      born: Number(n.born) || Date.now(),
      armed: Number(n.armed) || 0,
      lastRun: Number(n.lastRun) || 0,
      runs: Math.max(0, Math.floor(Number(n.runs) || 0)),
      enabled: n.enabled !== false,
      faded: n.faded === true,
      panelId: String(n.panelId || ''),
    });
  }

  const fires = Array.isArray(raw.fires) ? raw.fires : [];
  for (const f of fires.slice(0, MAX_FIRES)) {
    if (!f || typeof f !== 'object') continue;
    out.fires.push({
      at: Number(f.at) || 0,
      id: String(f.id || ''),
      title: String(f.title || '').slice(0, MAX_TEXT),
      ok: Boolean(f.ok),
      note: String(f.note || '').slice(0, 200),
    });
  }

  const tombs = Array.isArray(raw.tombs) ? raw.tombs : [];
  for (const t of tombs.slice(0, MAX_TOMBS)) {
    if (!t || typeof t !== 'object') continue;
    out.tombs.push({
      at: Number(t.at) || 0,
      id: String(t.id || ''),
      title: String(t.title || '').slice(0, MAX_TEXT),
      why: String(t.why || '').slice(0, 160),
    });
  }

  // 块说给助手的话：等哪一轮来领（领过就标 delivered，不重复念叨）
  const inbox = Array.isArray(raw.inbox) ? raw.inbox : [];
  for (const m of inbox.slice(0, 60)) {
    if (!m || typeof m !== 'object') continue;
    const text = String(m.text || '').trim().slice(0, 600);
    if (!text) continue;
    out.inbox.push({
      at: Number(m.at) || Date.now(),
      id: String(m.id || ''),
      title: String(m.title || '').slice(0, MAX_TEXT),
      text,
      panelId: String(m.panelId || ''),
      delivered: Number(m.delivered) || 0,
    });
  }

  return out;
}

module.exports = {
  name: 'schedule',
  description: t('白板：一种块、随便接线，块里的逻辑由 AI 写出来，白板只负责传导'),

  panel: {
    kind: 'schedule',
    label: t('白板'),
    hint: t('双击空白建块，块里写一句人话，按「让 AI 写逻辑」把它变成能跑的块'),
    title: t('白板'),
    body: 'messages',
    look: { showChat: true },
  },

  setup(api) {
    /** 跑命令的 cwd、也是白板块说的「在这个工作区里干活」那个目录 */
    const root = () => api.workspace || '.';
    /**
     * 白板那三份**运行时状态**存哪儿 —— 统一走 `api.dataPath`，**不要**自己拼
     * `path.resolve(root(), '.ensoul/state/...')`。
     *
     * 渲染端的 `fsapi.safePath` 同样将这些路径解析为应用数据。
     * 工作区中可能有独立的旧状态文件，由用户确认需要迁移的版本。
     */
    const stateFile = () => api.dataPath('.ensoul/state/whiteboard.json');

    const load = () => {
      try { return normalize(JSON.parse(fs.readFileSync(stateFile(), 'utf8'))); } catch { return normalize(null); }
    };
    const save = (s) => {
      s.at = Date.now();
      try {
        fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
        fs.writeFileSync(stateFile(), JSON.stringify(s), 'utf8');
      } catch (e) {
        api.log(t('[schedule] 白板存盘失败：'), (e && e.message) || e);
      }
    };

    /** 模块级定时器（dispose 要收掉；插件改文件会重装，旧的那份靠这个收摊） */
    let lastSeq = 0;
    const pending = new Set();
    let lastBusyAt = Date.now();

    const byId = (s, id) => s.nodes.find((x) => x.id === id) || null;
    const inputsOf = (s, id) => s.nodes.filter((n) => n.id !== id && n.out.includes(id));
    const outsOf = (s, id) => {
      const n = byId(s, id);
      return n ? n.out.map((t) => byId(s, t)).filter(Boolean) : [];
    };

    /** faded = 逻辑没了（老形状），不再算触发器：只能等上游把数据送进来 */
    const isTrigger = (n) => Boolean(n.hook) && !n.hook.faded;

    function tomb(s, n, why) {
      s.tombs.unshift({ at: Date.now(), id: n.id, title: n.text, why });
      if (s.tombs.length > MAX_TOMBS) s.tombs.length = MAX_TOMBS;
    }

    /** 指向已经不存在的块的线：剪掉 */
    function pruneEdges(s) {
      let cut = 0;
      for (const n of s.nodes) {
        const keep = n.out.filter((t) => byId(s, t));
        if (keep.length !== n.out.length) {
          cut += n.out.length - keep.length;
          n.out = keep;
        }
      }
      return cut;
    }

    /**
     * 销毁一个块。cascade=true 时，下游里「只靠它活着」的跟着没。
     * 还有别人指着的下游留着 —— 这是级联销毁唯一的一条分寸。
     */
    function drop(s, node, why, cascade) {
      const hit = byId(s, node.id);
      if (!hit) return [];
      const heirs = cascade ? hit.out.map((t) => byId(s, t)).filter(Boolean) : [];
      s.nodes = s.nodes.filter((x) => x.id !== hit.id);
      tomb(s, hit, why);
      const gone = [hit.id];
      for (const h of heirs) {
        if (!byId(s, h.id)) continue;
        if (inputsOf(s, h.id).length) continue;   // 还有别人指着它，它留着
        gone.push(...drop(s, h, t('上游没了，它没人指'), true));
      }
      return gone;
    }

    /** 从这几个块出发走得到谁（传给子块用的） */
    function reachable(s, from) {
      const seen = new Set();
      const stack = [...from];
      while (stack.length && seen.size < MAX_NODES * 4) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        const n = byId(s, id);
        if (!n) continue;
        for (const t of n.out) stack.push(t);
      }
      return seen;
    }

    /** 谁都没有输入的触发器 —— 白白养着，但它会自己动，不算孤儿 */
    function isOrphan(s, n) {
      if (isTrigger(n)) return false;
      return inputsOf(s, n.id).length === 0;
    }

    // ── 编译器：一句话 -> 一块能跑的块 ─────────────────────────────
    //
    // 白板自己不认识业务。用户写「每天 6 点跑构建」，由本面板选中的那个模型把
    // 它翻译成 hook（什么时候动 / 动的时候做什么 / 什么时候销毁）。密钥不出主进程。

    const SYSTEM = [
      t('你是白板块的逻辑编译器：把人写的一句话翻成一块「能自己跑、还能在卡片上直接调参」的块定义。只回 JSON，严禁解释、严禁 Markdown 围栏。'),
      '',
      t('JSON 形状（五段）：'),
      '{',
      t('  "when": {"type":"every|at|days|idle|startup|manual", "every":秒, "at":"HH:MM", "days":[0-6], "idle":分钟},'),
      t('  "do":   {"type":"signal|cmd|panel|new|note", "cmds":["命令"], "panelId":"面板ID", "text":"…", "newKind":"面板种类", "newTitle":"标题"},'),
      t('  "stop": "never|once|count|after|at", "times":次数, "after":秒, "dieAt":"HH:MM",'),
      t('  "note": "一句人话摘要（前端拿它当卡片标题）",'),
      t('  "ui":   [ …这块卡片上要露出的可调参数… ]'),
      '}',
      '',
      t('【when 什么时候动】'),
      t(' - every=每隔 N 秒：出现“每*分钟/秒/小时/周期/间隔”就用它，按单位精确换算（1分=60、5分=300、10分=600、1时=3600）；模糊的“每几分钟”取 300 秒，绝不许写 3600。'),
      t(' - at=每天几点（"HH:MM"）；days=每周哪几天（days=[0-6]）再配 at；idle=空闲多少分钟；startup=软件启动时。'),
      t(' - manual=不自动动：只等上游把信号送过来，或者用户在卡片上按按钮。凡是不按时间来的块（手动触发、被别的块唤醒）一律用 manual。'),
      '',
      t('【do 动的时候做什么】'),
      t(' - signal=纯信号：只把 text 顺着连线递给下游，自己什么都不记（作为链路源头、或者只负责唤醒下游时用它）。'),
      t(' - cmd=跑命令（cmds 每行一条）；panel=把 text 交给 panelId 那块面板；new=开一块新面板；note=记一笔进对话。'),
      '',
      t('【stop 动完之后这块自身怎么处置】（说的是这一块自己，跟链路多长无关）'),
      t(' - never=一直留着，可以反复触发；once=跑完一次、把信号传到链路末尾之后就销毁自己；'),
      t(' - count=用满 times 次销毁；after=活 after 秒销毁；at=到 dieAt 那个时刻销毁。用户没提就 never。'),
      '',
      t('【ui 卡片上露出哪些可调参数 —— 这一段最重要】'),
      t(' 是一个数组，一项一个控件；卡片照它画，用户改哪个控件就改 hook 里对应的那个字段：'),
      t(' {"path":"字段路径","label":"二到六个字的短标签","type":"number|time|days|select|text|lines|toggle"}'),
      t('  - path 只能取：when.type、when.every、when.at、when.days、when.idle、do.type、do.cmds、do.panelId、do.text、do.newKind、do.newTitle、stop、times、after、dieAt'),
      t('  - type=number 可带 min/max/step，还能带 "units":[{"v":"m","label":"分","f":60}]（f=乘到存储单位上的倍数；when.every 存的是秒），这样一个数字框能切秒/分/时'),
      t('  - type=select 配 "options":[{"v":"值","label":"显示文字"}]；type=days 是星期几的七个开关；type=lines 是每行一条的多行框（给 cmds 用）；type=text 是单行字，可配 placeholder'),
      t('  - 还能加一个 {"type":"button","label":"▶ 立即触发","run":"run"} 按钮（button 不需要 path）'),
      t(' 一次列 2~5 项，顺序是：触发参数在前 → 动作参数在中间 → 生命周期（stop/times/after/dieAt）在最后。'),
      t(' 用户那句话里出现的量（几点、多久、几次、命令原文、目标面板）尽量都做成 ui 让人能直接改；没提到的别自己发明控件。'),
      '',
      t('【note】一句简练的人话，比如“每 5 分钟发一次信号”、“每天 09:00 跑构建”。'),
    ].join('\n');

    async function compile(panelId, text, nodes) {
      const others = (nodes || [])
        .filter((n) => n.text)
        .slice(0, 12)
        .map((n) => '- ' + n.id + '：' + n.text.slice(0, 60))
        .join('\n');
      const user = t('这句话是：“') + String(text || '').slice(0, MAX_TEXT) + '”\n\n' +
        '白板上已有的块（要「交给某块面板」时可以对上它们，对不上就别填）：\n' + (others || t('（还没有别的块）'));
      const raw = await api.askModel(panelId, { system: SYSTEM, user, maxTokens: 1100 });
      return pickJson(raw);
    }

    /** 模型爱在前后加解释、加 ``` 围栏 —— 只把最外面那段花括号捞出来 */
    function pickJson(raw) {
      const s = String(raw == null ? '' : raw);
      const a = s.indexOf('{');
      const b = s.lastIndexOf('}');
      if (a < 0 || b <= a) return null;
      try {
        const o = JSON.parse(s.slice(a, b + 1));
        return o && typeof o === 'object' ? o : null;
      } catch {
        return null;
      }
    }

    function tail(s) {
      const str = String(s || '');
      return str.length > OUT_KEEP ? '…' + str.slice(-OUT_KEEP) : str;
    }

    /** 跑一条系统命令（等它结束，最多十分钟） */
    function runOne(line) {
      return new Promise((resolve) => {
        let child = null;
        try {
          child = spawn(String(line), { cwd: root(), shell: true, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' } });
        } catch (e) {
          resolve({ ok: false, text: t('起不来：') + ((e && e.message) || e) });
          return;
        }
        let out = '';
        let settled = false;
        const done = (ok, text) => { if (settled) return; settled = true; resolve({ ok, text }); };
        const killer = setTimeout(() => {
          try { child.kill(); } catch { /* 已经没了 */ }
          done(false, '超时拿去杀了\n' + tail(out));
        }, MAX_WAIT_MS);
        if (child.stdout) child.stdout.on('data', (b) => { out += b; });
        if (child.stderr) child.stderr.on('data', (b) => { out += b; });
        child.on('error', (err) => { clearTimeout(killer); done(false, (err && err.message) || t('起不来')); });
        child.on('exit', (code) => { clearTimeout(killer); done(code === 0, t('退出码 ') + (code == null ? '?' : code) + (out.trim() ? '\n' + tail(out) : '')); });
      });
    }

    async function runCmds(cmds) {
      if (!cmds || !cmds.length) return { ok: false, note: t('没写要跑的命令') };
      const outs = [];
      for (const line of cmds) {
        const r = await runOne(line);
        outs.push('$ ' + line + '\n' + r.text);
        if (!r.ok) return { ok: false, note: outs.join('\n\n') };
      }
      return { ok: true, note: outs.join('\n\n') };
    }

    /** 把一句话交给某块面板，让它真跑一轮（这条要花钱） */
    async function sendTo(panelId, text) {
      if (!panelId) return { ok: false, note: t('没选面板') };
      const alive = (api.panels() || []).some((p) => p.id === panelId);
      if (!alive) return { ok: false, note: t('那块面板已经不在了') };
      try {
        const r = await api.send(panelId, text, undefined, { silent: true });
        if (r && r.ok === false) return { ok: false, note: r.error || t('发送失败') };
        return { ok: true, note: t('已交给那块面板') };
      } catch (e) {
        return { ok: false, note: (e && e.message) || t('发送失败') };
      }
    }

    // ── 动一块（连同它下游）────────────────────────────────────────
    //
    // 每一处改状态都是「load → 改 → save」一小步、中间不放 await —— 白板每秒
    // 都在跳，跨 await 攥着旧 state 去写，就会把别人刚写的抹掉。

    /** 记一笔执行（谁、成了没、说了什么），给白板上的执行记录用 */
    function noteFire(id, title, ok, note) {
      const s = load();
      s.fires.unshift({ at: Date.now(), id: String(id || ''), title: String(title || '').slice(0, MAX_TEXT), ok: Boolean(ok), note: String(note || '').slice(0, 200) });
      if (s.fires.length > MAX_FIRES) s.fires.length = MAX_FIRES;
      save(s);
    }

    /** 动完这一块之后：次数用满 / 只做一次 —— 当场销毁，留墓碑 */
    function afterRun(id, manual) {
      if (manual) return;   // 试跑是彩排，不消耗次数、不销毁
      const s = load();
      const n = byId(s, id);
      if (!n || !n.hook) return;
      const h = n.hook;
      let why = '';
      if (h.stop === 'once') why = t('只做一次，做完了');
      else if (h.stop === 'count' && n.runs >= h.times) why = '用满 ' + h.times + ' 次';
      if (!why) return;
      drop(s, n, why, true);
      pruneEdges(s);
      save(s);
      api.log(t('[whiteboard] 销毁 ') + id + '：' + why);
    }

    /**
     * 动一块：做 hook 里那件事，然后把结果顺着 out 交给下游。
     * 传下去的是这一块自己的话（命令输出 / 发给面板的那句），下游拿到就知道来龙去脉。
     */
    async function runNode(id, payload, chain, manual) {
      const s0 = load();
      const n0 = byId(s0, id);
      if (!n0 || !n0.hook || n0.hook.faded) return;
      if (chain.includes(id) || chain.length >= MAX_DEPTH) return;
      const h = n0.hook;
      const d = h.do;
      let ok = true;
      let note = '';
      let out = payload || (h.when.type === 'startup' ? t('开工') : '');

      try {
        if (d.type === 'cmd') {
          const r = await runCmds(d.cmds);
          ok = r.ok;
          note = r.note;
          out = r.note.split('\n').filter(Boolean).slice(-3).join('\n') || out;
        } else if (d.type === 'panel') {
          const r = await sendTo(d.panelId, d.text);
          ok = r.ok;
          note = r.note;
          out = r.ok ? (d.text || out) : '';
        } else if (d.type === 'new') {
          let made = null;
          try {
            made = api.createPanel({ kind: d.newKind || 'chat', title: d.newTitle || n0.text.slice(0, 20) || t('白板开的') });
          } catch (e) {
            ok = false;
            note = t('建面板失败：') + ((e && e.message) || e);
          }
          const pid = made && made.id;
          if (pid) {
            note = note || t('开了一块新面板');
            if (d.text) {
              const r = await sendTo(pid, d.text);
              ok = r.ok;
              note = r.ok ? t('开了一块新面板并交给它一句话') : r.note;
            }
            out = d.text || out;
          } else if (!note) {
            ok = false;
            note = t('建面板失败');
          }
        } else if (d.type === 'signal') {
          // 纯信号：自己什么都不记，只把话顺着线递下去（下游有谁要干活由下游干）
          note = t('发出触发信号') + (d.text ? '：' + d.text.slice(0, 80) : '');
          out = payload || d.text || n0.text;
        } else {
          note = t('记了一笔：') + (d.text || n0.text).slice(0, 80);
          out = d.text || n0.text;
          // 「只记一笔」的块：把这句话送进对话，等哪一轮来领（不弹窗、不响铃）
          const st = load();
          st.inbox.push({ at: Date.now(), id, title: n0.text, text: out.slice(0, 600), panelId: n0.panelId || '', delivered: 0 });
          if (st.inbox.length > 60) st.inbox.splice(0, st.inbox.length - 60);
          save(st);
        }
      } catch (e) {
        ok = false;
        note = (e && e.message) || t('动手的时候炸了');
      }

      noteFire(id, n0.text, ok, note);

      // 顺着线交给下游 —— 一个块能接无限个下游，它们拿到的是这一块的结果
      const kids = (n0.out || []).slice();
      for (const kid of kids) {
        await runNode(kid, out, chain.concat([id]), false);
      }

      afterRun(id, manual);
    }

    /** 下一跳该在什么时候（startup / idle 没有固定时刻，返回 0） */
    function dueOf(h, now, prev) {
      const w = h.when;
      if (w.type === 'every') {
        const step = Math.max(1, w.every) * 1000;
        if (prev && prev > 0) {
          let t = prev;
          do { t += step; } while (t <= now);   // 软件关了几天也不连响一串
          return t;
        }
        return now + step;
      }
      if (w.type === 'at') return nextAt(w.at || '09:00', now);
      if (w.type === 'days') return nextDays(w.days, w.at || '09:00', now);
      return 0;
    }

    // ── 秒表：每秒看一眼整块白板 ────────────────────────────────────
    //
    // 这里只看两件事：①有块该销毁了没有 ②有块到点了没有。别的一律不动 ——
    // 每秒都写一遍状态，等于每秒把文件换一次，面板那头就没法安静。

    timer = setInterval(run, TICK);
    if (timer && typeof timer.unref === 'function') timer.unref();

    function run() {
      const now = Date.now();

      try {
        drainCmds();
      } catch (e) {
        api.log(t('[whiteboard] 处理面板的指令出错：'), (e && e.message) || e);
      }

      try {
        if ((api.panels() || []).some((p) => p.live || p.liveTurn)) lastBusyAt = now;
      } catch { /* 拿不到面板表就不动 */ }
      const idleMs = now - lastBusyAt;

      // ── 先挑人 + 落排期，再动手 ──────────────────────────────────
      //
      // 这里只写「下次什么时候动、跑过几次」，写完立刻落盘；真正的动手放到后面，
      // 由每一个小函数各写各的盘。为什么非要分开：动手会产生执行记录、收件箱、
      // 墓碑 —— 那些是**另一份**状态。要是攥着这一份快照从头用到尾、末尾统一 save，
      // 末尾这一写就把刚写的整份盖掉：块像没动过、记录一条不剩。踩过一次了。
      const s = load();
      const fire = [];
      const die = [];
      let rearmed = false;

      for (const n of [...s.nodes]) {
        if (!n.enabled) continue;
        const live = n.hook && !n.hook.faded;

        // ① 寿命到头就销毁（活的块才谈得上寿命）
        if (live && n.hook.stop === 'after' && now - n.born >= n.hook.after * 1000) {
          die.push({ id: n.id, why: t('活够了 ') + human(n.hook.after) + t('（它自己要求的）') });
          continue;
        }
        if (live && n.hook.stop === 'at' && n.hook.dieAt && now >= n.hook.dieAt) {
          die.push({ id: n.id, why: t('到了自己说的那个时刻') });
          continue;
        }

        // 还没写逻辑 / 逻辑是老的：不动它（尤其不能当触发器）
        if (!live) continue;

        const w = n.hook.when;

        // ② 到点了没有
        if (w.type === 'startup') {
          if (n.armed > 0 && now >= n.armed) { n.armed = 0; rearmed = true; fire.push({ id: n.id, payload: t('开工') }); }
          continue;
        }
        if (w.type === 'idle') {
          const gate = Math.max(1, w.idle) * 60000;
          if (idleMs >= gate && now - (n.lastRun || 0) >= gate) {
            n.lastRun = now;
            n.runs += 1;
            rearmed = true;
            fire.push({ id: n.id, payload: t('会话都静下来了') });
          }
          continue;
        }
        if (!n.armed) { n.armed = dueOf(n.hook, now, 0); if (n.armed) rearmed = true; continue; }
        if (n.armed > now) continue;
        n.armed = dueOf(n.hook, now, n.armed);
        n.lastRun = now;
        n.runs += 1;
        rearmed = true;
        fire.push({ id: n.id, payload: '' });
      }

      if (rearmed) save(s);   // 排期先落盘，再去动手

      // ③ 该销毁的：一块一块来，各写各的盘
      for (const d of die) {
        const st = load();
        const hit = byId(st, d.id);
        if (hit) { drop(st, hit, d.why, true); save(st); }
      }

      // ④ 到点的：交给它们各自动手（记执行、传下游、级联销毁都在里面）
      for (const f of fire) {
        void runNode(f.id, f.payload, [], false).catch((e) => api.log(t('[whiteboard] 那一块出错：'), (e && e.message) || e));
      }

      // ⑤ 指向已消失块的线：剪掉
      const st2 = load();
      if (pruneEdges(st2)) save(st2);
    }

    // ── 白板那头的命令队列（面板写、这里读）────────────────────────
    //
    // seq 是认领凭据：面板写这个文件是「读-改-写」，两次落在同一秒会被后一次盖掉；
    // 而这一头每秒都在看它，不认 seq 就会把上一条再执行一遍 —— 重放比漏一条坏得多
    // （会重复建块、重复跑命令）。所以只认比 lastSeq 新的那条。
    function cmdFile() { return api.dataPath('.ensoul/state/whiteboard.cmd.json'); }
    function tplFile() { return api.dataPath('.ensoul/state/whiteboard.tpl.json'); }

    function drainCmds() {
      const file = cmdFile();
      if (!fs.existsSync(file)) return;
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
      const peak = Number(raw && raw.seq) || 0;
      const all = Array.isArray(raw && raw.cmds) ? raw.cmds : [];
      const fresh = all.filter((c) => Number(c && c.seq) > lastSeq);
      if (!fresh.length) { if (peak > lastSeq) lastSeq = peak; return; }
      if (peak > lastSeq) lastSeq = peak;

      for (const c of fresh.slice(0, 30)) {
        const op = String((c && c.cmd) || '');
        const id = String((c && c.id) || '');
        try {
          if (op === 'add') doAdd(c);
          else if (op === 'clear') doClear();
          else if (op === 'link') doLink(String((c && c.from) || ''), String((c && c.to) || ''));
          else if (op === 'unlink') doUnlink(String((c && c.from) || ''), String((c && c.to) || ''));
          else if (op === 'delete') doDrop(id, t('用户把它销毁了'));
          // 面板是把字段平铺在指令上的（{cmd:'save', id, text, out...}），
          // 助手/别的调用方习惯包一层 patch —— 两种都收，别让一边静默失效。
          else if (op === 'save') doSave(id, (c && c.patch) || c);
          else if (op === 'compile') doCompile(id, String((c && c.panelId) || ''));
          else if (op === 'run') doRun(id);
          else if (op === 'tpl') doTpl(c);
          else if (op === 'tplDel') doTplDel(String((c && c.name) || ''));
        } catch (e) {
          // 临时：把出错的那一支连同异常写进白板状态，好让人（和助手）直接看见，
          // 而不是只留一句谁也读不到的 log。
          api.log(t('[whiteboard] 处理 ') + op + t(' 出错：'), (e && e.message) || e);
          try {
            const s2 = load();
            s2.fires.unshift({ at: Date.now(), id: op, title: t('出错:') + op, ok: false, note: ((e && e.message) || String(e)).slice(0, 200) });
            save(s2);
          } catch { /* 连记都记不下就算了 */ }
        }
      }
    }

    /** 新块：id 由这里发（面板那边只报坐标和内容，不用猜 id） */
    function doAdd(c) {
      const s = load();
      if (s.nodes.length >= MAX_NODES) { noteFire('', t('白板满了'), false, t('最多 ') + MAX_NODES + t(' 块')); return; }
      s.seq += 1;
      const id = (c && c.id) ? String(c.id) : ('n' + s.seq);
      // hook 过一遍规范化（顺手深拷一份）：直接塞原对象会跟发指令那边的列表共用同一个
      // 引用，而且 armed 会固化成「已触发」，那块就再也不会动了。
      const hook = c && c.hook ? normHook(c.hook) : null;
      s.nodes.push({
        id,
        text: String((c && c.text) || '').slice(0, MAX_TEXT),
        hook,
        out: [],
        bx: c && c.bx != null ? Math.round(Number(c.bx) || 0) : -1,
        by: c && c.by != null ? Math.round(Number(c.by) || 0) : -1,
        bw: c && c.bw != null ? Math.max(120, Math.round(Number(c.bw) || 0)) : 0,
        bh: c && c.bh != null ? Math.max(60, Math.round(Number(c.bh) || 0)) : 0,
        born: Date.now(),
        armed: 0,
        lastRun: 0,
        runs: 0,
        enabled: true,
        faded: false,
        panelId: String((c && c.panelId) || ''),
      });
      const made = s.nodes[s.nodes.length - 1];
      if (made.hook) {
        made.armed = made.hook.when.type === 'startup' ? Date.now() + 3000 : dueOf(made.hook, Date.now(), 0);
      }
      save(s);
    }

    /** 清空：不是无声抹掉，一块块进墓碑 */
    function doClear() {
      const s = load();
      for (const n of [...s.nodes]) tomb(s, n, t('白板被清空'));
      s.nodes = [];
      s.fires = [];
      save(s);
      api.log(t('[whiteboard] 白板已清空（墓碑留着）'));
    }

    function doLink(from, to) {
      if (!from || !to || from === to) return;
      const s = load();
      const a = byId(s, from);
      const b = byId(s, to);
      if (!a || !b) return;
      if (!a.out.includes(to)) { a.out.push(to); save(s); }
    }

    function doUnlink(from, to) {
      const s = load();
      const a = byId(s, from);
      if (!a) return;
      const keep = a.out.filter((x) => x !== to);
      if (keep.length !== a.out.length) { a.out = keep; save(s); }
    }

    function doDrop(id, why) {
      const s = load();
      const n = byId(s, id);
      if (!n) return;
      drop(s, n, why || t('被销毁了'), true);
      pruneEdges(s);
      save(s);
    }

    /** 面板改一块：文字、位置、开关、接线、逻辑 —— 一处一处叠 */
    function doSave(id, patch) {
      if (!patch || typeof patch !== 'object') return;
      const s = load();
      const n = byId(s, id);
      if (!n) return;
      let rearm = false;

      if (patch.text != null) n.text = String(patch.text).slice(0, MAX_TEXT);
      if (patch.bx != null) n.bx = Math.max(0, Math.round(Number(patch.bx) || 0));
      if (patch.by != null) n.by = Math.max(0, Math.round(Number(patch.by) || 0));
      if (patch.bw != null) n.bw = Math.max(120, Math.round(Number(patch.bw) || 0));
      if (patch.bh != null) n.bh = Math.max(60, Math.round(Number(patch.bh) || 0));
      if (Array.isArray(patch.out)) n.out = [...new Set(patch.out.map(String).filter((x) => x && x !== id))];
      if (patch.enabled != null) {
        n.enabled = patch.enabled !== false;
        n.armed = 0;
      }
      if (patch.hook) {
        const before = n.hook;
        const next = normHook(patch.hook);
        // 只有「什么时候动」真变了才重排下一跳：改个命令、换个销毁方式就把倒计时
        // 清零、跑过几次抹掉，那是调一次参受一次罚
        const whenChanged = !before || JSON.stringify(before.when) !== JSON.stringify(next.when);
        n.hook = next;
        n.faded = false;
        if (whenChanged) {
          n.armed = 0;
          rearm = true;
        }
      }
      if (patch.faded != null) n.faded = patch.faded === true;
      if (patch.runs != null) n.runs = Math.max(0, Math.floor(Number(patch.runs) || 0));

      // 改了逻辑就重排下一跳；单纯拖位置不碰计时（拖一下就把倒计时清零太气人）
      if (rearm && n.hook && !n.hook.faded) {
        if (n.hook.when.type === 'startup') n.armed = 0;
        else n.armed = dueOf(n.hook, Date.now(), 0);
      }
      save(s);
    }

    /**
     * 让 AI 给这块写逻辑。这是白板唯一的「聪明」之处 ——
     * 写完之后白板照样只认 hook 里那几个字段，别的一概不管。
     */
    async function doCompile(id, panelId) {
      const s0 = load();
      const n0 = byId(s0, id);
      if (!n0) return;
      const text = String(n0.text || '').trim();
      if (!text) {
        noteFire(id, n0.text, false, t('块里还没写话 —— 先写一句人话，再来按这个按钮'));
        return;
      }

      let hook = null;
      try {
        hook = await compile(panelId, text, s0.nodes);
      } catch (e) {
        noteFire(id, text, false, t('AI 没答上来：') + ((e && e.message) || e));
        return;
      }
      if (!hook) {
        noteFire(id, text, false, t('AI 的回复里没有能用的 JSON，再按一次试试'));
        return;
      }

      const s = load();
      const n = byId(s, id);
      if (!n) return;
      n.hook = normHook(hook);
      n.faded = false;
      n.runs = 0;
      n.armed = n.hook.when.type === 'startup' ? 0 : dueOf(n.hook, Date.now(), 0);
      if (n.hook.when.type === 'startup') n.armed = Date.now() + 3000;
      save(s);
      noteFire(id, n.text, true, t('逻辑写好了 —— ') + describeHook(n.hook));
      api.log('[whiteboard] ' + id + t(' 编好了：') + JSON.stringify(n.hook));
    }

    /** 试跑：当场走一遍（全程 manual，不消耗次数、不销毁、不自动弹提醒） */
    function doRun(id) {
      const s = load();
      if (!byId(s, id)) return;
      void runNode(id, t('（手动试跑）'), [], true).then(() => {
        api.log('[whiteboard] ' + id + t(' 试跑完毕'));
      });
    }

    function readTpl() {
      try {
        const o = JSON.parse(fs.readFileSync(tplFile(), 'utf8'));
        return Array.isArray(o && o.items) ? o : { items: [] };
      } catch {
        return { items: [] };
      }
    }

    /** 把一块存成模板：只存「说话的内容 + 编好的逻辑」，不存位置和接线 */
    function doTpl(c) {
      const op = String((c && c.op) || 'save');
      const name = String((c && c.name) || '').trim().slice(0, 40);
      const file = readTpl();
      if (op === 'del') {
        const keep = file.items.filter((x) => x.name !== name);
        if (keep.length !== file.items.length) fs.writeFileSync(tplFile(), JSON.stringify({ items: keep }, null, 2), 'utf8');
        return;
      }
      if (!name || !c || !c.node) return;
      const item = {
        name,
        text: String(c.node.text || '').slice(0, MAX_TEXT),
        hook: c.node.hook ? normHook(c.node.hook) : null,
        at: Date.now(),
      };
      const i = file.items.findIndex((x) => x.name === name);
      if (i >= 0) file.items[i] = item;
      else file.items.unshift(item);
      if (file.items.length > 60) file.items.length = 60;
      fs.writeFileSync(tplFile(), JSON.stringify({ items: file.items }, null, 2), 'utf8');
      api.log(t('[whiteboard] 存了模板「') + name + '」');
    }

    function doTplDel(name) {
      if (!name) return;
      const file = readTpl();
      const keep = file.items.filter((x) => x.name !== name);
      if (keep.length !== file.items.length) fs.writeFileSync(tplFile(), JSON.stringify({ items: keep }, null, 2), 'utf8');
    }

    // ── 说人话：工具的返回和面板上的小字共用 ────────────────────────
    function describeHook(h) {
      if (!h || h.faded) return t('还没有逻辑');
      const w = h.when;
      const when = w.type === 'every' ? t('每 ') + human(w.every)
        : w.type === 'at' ? t('每天 ') + (w.at || '09:00')
        : w.type === 'days' ? t('每周') + (w.days.map((d) => t('日一二三四五六')[d]).join('、') || '？') + ' ' + (w.at || '09:00')
        : w.type === 'idle' ? t('静下来 ') + w.idle + t(' 分钟后')
        : w.type === 'manual' ? t('不自己动（等上游信号 / 卡片上的按钮）')
        : t('软件启动时');
      const d = h.do;
      const what = d.type === 'cmd' ? (d.cmds.length ? t('跑命令 ') + d.cmds[0].slice(0, 30) : t('跑命令（还没写）'))
        : d.type === 'panel' ? t('把话交给另一块面板')
        : d.type === 'new' ? t('开一块新面板')
        : d.type === 'signal' ? t('发出触发信号')
        : t('记一笔到对话里');
      const stop = h.stop === 'once' ? t(' · 做完就销毁')
        : h.stop === 'count' ? t(' · 用满 ') + h.times + t(' 次销毁')
        : h.stop === 'after' ? t(' · 活 ') + human(h.after) + t(' 就销毁')
        : h.stop === 'at' && h.dieAt ? t(' · 到 ') + stamp(h.dieAt) + t(' 销毁')
        : '';
      return when + ' → ' + what + stop;
    }

    function lineOf(s, n) {
      const from = inputsOf(s, n.id).map((x) => x.id);
      const to = n.out.length ? '  → ' + n.out.join(',') : '';
      const flag = (n.enabled ? '' : t('［停用］'))
        + (n.hook ? '' : t('［还没逻辑］'))
        + (n.hook && n.hook.faded ? t('［逻辑老了］') : '');
      const runs = n.runs ? t('  跑过 ') + n.runs + t(' 次') : '';
      const next = n.armed && n.hook && !n.hook.faded ? t('  下次 ') + stamp(n.armed) : '';
      const who = from.length ? '  ← ' + from.join(',')
        : (n.hook && !n.hook.faded && n.hook.when.type === 'manual' ? t('  ← 手动 / 等信号（没人接它也行）')
          : (isTrigger(n) ? t('  ← 自己会动') : t('  ← 没人接它，它永远不动')));
      return n.id + '  ' + (n.text || t('（空的）')) + flag + to + who + runs + next + '\n'
        + '      ' + describeHook(n.hook);
    }

    function renderNodes(s) {
      if (!s.nodes.length) return t('（白板上还没有块）');
      return s.nodes.map((n) => lineOf(s, n)).join('\n');
    }

    // ── 工具：助手在这块白板上也能动手 ──────────────────────────────
    api.addTool(
      {
        name: 'whiteboard_list',
        kits: ['planner'],
        description: t('看这块白板上有什么：每一块、它的逻辑（什么时候动 / 做什么 / 什么时候销毁）、谁接到谁、最近几条执行记录。'),
        parameters: { type: 'object', properties: {} },
        level: 'read',
      },
      () => {
        const s = load();
        const rec = s.fires.length
          ? s.fires.slice(0, 6).map((f) => (f.ok ? '✓ ' : '✗ ') + stamp(f.at) + '  ' + f.title + '：' + String(f.note || '').split('\n')[0].slice(0, 50)).join('\n')
          : t('（还没有执行记录）');
        const tomb = s.tombs.length
          ? s.tombs.slice(0, 6).map((tk) => stamp(tk.at) + '  ' + tk.title + '：' + tk.why).join('\n')
          : t('（还没有块被销毁过）');
        return '【白板上的块】\n' + renderNodes(s) + '\n\n【最近执行】\n' + rec + '\n\n【最近销毁】\n' + tomb;
      },
    );

    api.addTool(
      {
        name: 'whiteboard_node',
        kits: ['planner'],
        description:
          t('在白板上放一块。text 是这块要干什么（一句人话，写给用户看的）；') +
          t('hook 是它真正跑起来的逻辑（不填就是一个空块，等用户按 ✨ 让 AI 编译）。') +
          t('hook 形状：{when:{type:every|at|days|idle|startup|manual, every:秒, at:"HH:MM", days:[0-6], idle:分钟},') +
          'do:{type:signal|cmd|panel|new|note, cmds:[...], text, panelId, newKind, newTitle},' +
          t('stop:"never|once|count|after|at", times, after, dieAt, note:"人话摘要",') +
          'ui:[{path,type,label,...}]}。' +
          t('manual=不自动动，只等上游信号或卡片上的按钮；signal=只把 text 递给下游、自己什么都不记；') +
          t('stop 说的是这一块跑完之后自身留不留：never=一直留着重复用，once=跑完一次、信号传到链路末尾就销毁。') +
          t('ui 是这张卡片上要露出的可调参数（type: number|time|days|select|text|lines|toggle|button，path 指向 hook 里的字段），') +
          t('例：每天 6 点跑构建 → text=每天 6 点跑构建, hook={when:{type:"at",at:"06:00"},do:{type:"cmd",cmds:["npm run build"]},') +
          t('ui:[{path:"when.at",type:"time",label:"时刻"},{path:"do.cmds",type:"lines",label:"命令"}]}。'),
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: t('这块是干什么的（一句人话）') },
            hook: { type: 'object', description: t('逻辑，见描述；不填就是空块') },
            bx: { type: 'number', description: t('摆在哪（可不填）') },
            by: { type: 'number', description: t('摆在哪（可不填）') },
          },
          required: ['text'],
        },
        level: 'write',
      },
      (args, ctx) => {
        const text = String((args && args.text) || '').trim().slice(0, MAX_TEXT);
        if (!text) return t('没写 text（这块是干什么的）。');
        const hook = args && args.hook ? normHook(args.hook) : null;
        doAdd({ text, hook, bx: args && args.bx, by: args && args.by, panelId: (ctx && ctx.panelId) || '' });
        const s = load();
        const made = s.nodes[s.nodes.length - 1];
        if (!made) return t('没放上（白板可能满了）。');
        return t('放上了一块 ') + made.id + '：' + text + '\n' + describeHook(hook) +
          '\n（要接线就在白板上拖，从这块拽到下一块；要改文案直接点它。）';
      },
    );

    api.addTool(
      {
        name: 'whiteboard_clear',
        kits: ['planner'],
        description: t('把白板推平（所有块都没了）。每一块会留一条销毁记录，不是无声抹掉。'),
        parameters: { type: 'object', properties: {} },
        level: 'write',
      },
      () => {
        const s = load();
        const n = s.nodes.length;
        doClear();
        return t('白板清空了（') + n + t(' 块，都在「最近销毁」里留了记录）。');
      },
    );

    // ── 每一轮把「块要说的话」摆回它面前 ────────────────────────────
    //
    // 只摆这一块面板自己白板上的话：不然 A 面板排的事会摆到 B 面前，
    // B 就放下手里的活去办 A 的事了（跟任务清单是同一个坑）。
    api.addPrompt((ctx) => {
      const mine = (ctx && ctx.panelId) || '';
      const s = load();
      const fresh = s.inbox.filter((m) => !m.delivered && (!m.panelId || m.panelId === mine));
      if (!fresh.length) return '';
      for (const m of fresh) m.delivered = Date.now();
      save(s);
      const lines = fresh.map((m, i) => (i + 1) + '. ' + (m.title ? '「' + m.title + t('」说：') : '') + m.text);
      return '【白板上有块在找你】\n' + lines.join('\n') +
        '\n（这是白板上的块到点时说的话。该办就去办，办完不用回报 —— 白板自己记着。）';
    });

    // ── 每次启动：把「软件启动时」那些块排上 ────────────────────────
    //
    // armed 就是「这次启动该在什么时候动」。每次启动都重排一遍 —— 所以「启动时」
    // 这条天然就是「每次开机跑一次」。留三秒是等界面、插件就位。
    try {
      const s = load();
      let touched = false;
      for (const n of s.nodes) {
        if (n.hook && !n.hook.faded && n.hook.when.type === 'startup') {
          n.armed = Date.now() + 3000;
          touched = true;
        }
      }
      if (touched) save(s);
    } catch (e) {
      api.log(t('[whiteboard] 排「启动时」失败：'), (e && e.message) || e);
    }

    api.log(t('白板就绪（状态 .ensoul/state/whiteboard.json，指令 .ensoul/state/whiteboard.cmd.json，模板 .ensoul/state/whiteboard.tpl.json，每秒看一次）'));
  },

  /** 插件被停用 / 重载：把自己的秒表收掉（不然旧的那份会一直跳） */
  dispose() {
    if (timer) clearInterval(timer);
    timer = null;
  },
};
