/**
 * route —— 归档会话的路由台。
 *
 * ── 它是干什么的 ──────────────────────────────────────────────
 *
 * 关掉的旧面板（`userData/closed/*.json`）和它们左边抽屉里的那几段历史
 * （`.ensoul/state/histconv/<面板 id>.json`）是一整柜**干过活的老账**。用户现在碰上一个
 * 老毛病（"某某插件又坏了"），往往记不清当年是谁修的 —— 这个插件把那柜账编成索引，
 * 拿一句话比对，告诉他"这活儿建议交回给谁"，**并且要他点头才真发**。
 *
 * 只有授权的归档接线员可以访问这个索引。
 *
 * 所以两道门齐下：
 *   1. `kits: ['route']` —— 这两个工具算进 dispatch 的 `route` 套件组，只有角色卡上
 *      勾了这一组的员工（归档接线员）的工具白名单里才有它们。
 *   2. 执行前看一眼 `ctx.panelId` 那块面板（`mayRoute`）—— 白名单里有 route_suggest
 *      的才算数。普通面板的 `tools` 根本不存在（核心只给员工发白名单），于是一律回
 *      "不归你用"，**档案一个字节都读不到**。
 *
 * 为什么第 2 道必须有：核心的 `toolsForPanel` 只给员工传白名单，普通面板一律发全量
 * 工具 —— 光靠 kits 挡不住"别的面板工具表里也有这两行"。可见性那半截核心没有口子
 * 可裁（要动 src/main），所以**执行这一半**由插件自己守死：能看见不等于能用。
 *
 * ── 索引的单位是"一次任务"，不是"一块面板"───────────────────────
 *
 * 归档按任务类型分组。每个面板可包含多段 histconv 会话，索引用
 * `面板 id + 段 key` 标识每个有用户消息的归档会话段。
 *
 * ── 三个阶段，钱花在最便宜的那一处 ────────────────────────────
 *
 *   1. 建索引   扫 closed/ 与 histconv/，抽标题、首末句、用过的工具、碰过的文件。
 *               全在本地算，**不问模型**（一次都不问）。
 *   2. 粗排     问题文本与索引做二元组重合 + 工具名/路径命中，本地打分取前 N 条。
 *   3. 精选     **只把这 N 条**（默认 18 条）交给参数里指定的那个**低价模型**，要它挑
 *               一条并给一句理由。一次调用，几分钱。
 *
 * 换句话说：贵的那个模型一次都不参与挑人，它只负责最后真的去干活。
 *
 * ── 档案一个字节不许动 ────────────────────────────────────────
 *
 * route_go 复制会话接续并保留原归档，以便继续使用归档索引。
 * 新面板仅带入最近若干条消息作为上下文，由 `carry` 控制，默认 8 条。
 *
 * ── 两条文件通道 ──────────────────────────────────────────────
 *
 *   状态  .ensoul/state/route/index.json   插件自己读的完整索引（可以很大）
 *         .ensoul/state/route/view.json    面板读的瘦身版（界面读文件有 300 KB 上限）
 *   命令  .ensoul/state/route.cmd.json     面板写、插件读（重建索引 / 忘掉一条）
 */

const fs = require('fs');
const path = require('path');

let el = null;
try {
  el = require('electron');
} catch (e) {
  el = null;
}

/** 索引放哪（工作区内，面板走 fs:read 读得到） */
const DIR = '.ensoul/state/route';
const INDEX_REL = `${DIR}/index.json`;
const VIEW_REL = `${DIR}/view.json`;
/** 界面的动作写这儿，这里取走就清空。
 *  每条命令都带 `panelId`（认是谁点的）和一个单调递增的 `seq`（重放不会执行第二遍）。 */
const CMD_FILE = '.ensoul/state/route.cmd.json';
const CMD_MS = 700;
/**
 * histconv 的命令文件 —— 「切到某一版」走这一条，跟界面左边抽屉点一行完全同一条路。
 * 为什么不自个儿 patchPanel 换 chat：抽屉那一栏的 activeKey、条目账、锚点全在
 * histconv 那边，绕过去它那边就再也认不出"这是当前那一段"。
 */
const CMD_FILE_HIST = '.ensoul/state/histconv.cmd.json';
/** 每个归档最多记多少段（histconv 那边一段一记） */
const SEG_MAX = 400;
/** 一段记多少字的首末句 */
const SNIP = 180;
/** 索引里一条记录最多列几个工具名 / 几条路径 */
const TOOLS_MAX = 10;
const PATHS_MAX = 6;

/** 挑人时默认送进模型的候选条数 */
const CAND_DEFAULT = 18;
/** 接续时默认带多少条旧正文 */
const CARRY_DEFAULT = 8;
/** 一段里至少几条"人话"才算一次真干过活 */
const MIN_HUMAN_DEFAULT = 3;

/** 挑人的低价模型输出要求 */
const PICK_SYS = [
  t('你在给一个老问题找人。下面是一批**已经归档的旧会话**（都真干过活），每条有标题、首句、末句、用过的工具、碰过的文件。'),
  t('读用户现在这句话，挑出**最可能是同一个活儿**的旧会话。'),
  t('只输出 JSON：{"ids":["<id 原样抄>"],"reason":"<一句话，30 字以内，说清凭什么是它>"}'),
  t('最多挑 2 条；一条都不像就输出 {"ids":[],"reason":"没有相关的旧会话"}。'),
  t('不要解释、不要思考过程、不要代码块标记。'),
].join('\n');

/** 一批任务的"活儿名"标签：规则粗分用，不追求准，只求把候选池缩小 */
const GROUP_RULES = [
  { key: 'comfyui', test: /comfy|出图|生图|采样|噪|工作流|fl ux|sdxl|籽|seed/i },
  { key: 'plugin', test: /插件|plugin|index\.js|panel\.tsx/i },
  { key: 'panel', test: /面板|组件|停靠|布局|悬浮|挂件|抽屉/i },
  { key: 'model', test: /模型|provider|api|token|缓存|压缩|上下文/i },
  { key: 'image', test: /抠底|图片|资产|gallery|像素|立绘|头像/i },
  { key: 'git', test: /git|提交|仓库|开源|打包|发布/i },
  { key: 'dispatch', test: /派单|调度|员工|部门|编制|eschat|回执/i },
];

let api = null;
let cmdTimer = null;
let cmdSeq = 0;
/** 上一拍扫过的 closed 目录签名（数量 + mtime）—— 变了才重扫 */
let dirStamp = '';
/** 内存里那份索引（没变就不重读磁盘） */
let index = null;

/* ────────────────────────────── 工具函数 ────────────────────────────── */

function userData() {
  try {
    return el && el.app ? el.app.getPath('userData') : '';
  } catch (e) {
    return '';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

function flat(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

function cut(s, n) {
  const x = flat(s);
  return x.length > n ? `${x.slice(0, n)}…` : x;
}

function when(ms) {
  if (!ms) return t('时间不详');
  try {
    return new Date(ms).toLocaleDateString('zh-CN', { hour12: false });
  } catch (e) {
    return t('时间不详');
  }
}

/** 面板 id → 文件名（跟 histconv 那条规则必须一模一样，对不上就是读不到） */
function slotOf(pid) {
  return String(pid || '').replace(/[^\w.-]+/g, '_');
}

/** 等一会儿 —— 用来错开"jump 落账"和"填草稿"这两条独立写 */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 往 histconv 的命令文件递一条 `jump` —— 跟界面左边抽屉点一行走的是同一条通道。
 *
 * 为什么不直接 patchPanel 换 chat：抽屉那一栏的 activeKey、条目账、锚点全在 histconv
 * 那边，绕过去自己改 chat，抽屉里那一行就再也认不出"这是当前那一段"了。
 *
 * seq 只要**单调涨**就行（histconv 每 600ms 取一次、只认比上次大的）；插件这一头
 * 跟界面同时写也没关系 —— 两边都是"读全部、过滤出比上次大的、写回空"，谁也不吃谁的。
 */
function queueJump(pid, key) {
  const file = api.dataPath(CMD_FILE_HIST);
  let cmds = [];
  try {
    const j = readJson(file);
    if (j && Array.isArray(j.cmds)) cmds = j.cmds;
  } catch (e) {
    cmds = [];
  }
  cmds.push({ kind: 'jump', pid: String(pid), key: String(key), seq: Date.now() * 1000 + (++jumpSeq), at: Date.now() });
  try {
    fs.writeFileSync(file, JSON.stringify({ cmds: cmds.slice(-40) }), 'utf8');
  } catch (e) {
    api.log(`[route] 递 jump 没写进去：${(e && e.message) || e}`);
  }
}
/** 同一次 Date.now() 里连递两条时用它把 seq 错开 */
let jumpSeq = 0;

/**
 * **这块面板有没有资格用路由** —— 两道门里的第二道，也是唯一真正管用的那道。
 *
 * 判据就一条：它的工具白名单里有 `route_suggest`。核心只给**员工工作面**发白名单
 * （普通面板 `tools` 是空的，一律发全量工具，见 src/main/agent.ts 的 toolsForPanel），
 * 所以"白名单里有这一项"等于"这是那个勾了 route 套件组的接线员"。
 *
 * 为什么不判 kind / title / noWorkspacePrompt：那些都能被改名、被复制，而白名单
 * 是编制落在面板上的那一份，改它得走角色卡 —— 那才是一条有出处的线。
 */
function mayRoute(pid) {
  if (!pid) return false;
  const p = (api.panels() || []).find((x) => String(x.id) === String(pid));
  if (!p) return false;
  return Array.isArray(p.tools) && p.tools.includes('route_suggest');
}

/** 拦下来时给模型的那句话 —— 一个字都不透露归档里有什么 */
const NO_RIGHTS = t('这个工具不归这块面板用。归档会话只给「归档接线员」那一个人看 —— 你要是需要查旧账，把这件事派给他（dispatch），或者直接跟用户说。');

/* ────────────────────────────── 建索引 ────────────────────────────── */

/** 一条 chat 消息算不算"人说的话"（机器铺垫不算） */
function isHuman(m) {
  return !!m && m.role === 'user' && !m.silent && !m.refs && !m.ctx;
}

/** 从一段对话里抽：用过的工具名、碰过的文件路径 */
function probesOf(chat) {
  const tools = new Set();
  const paths = new Set();
  for (const m of chat) {
    if (!m) continue;
    if (Array.isArray(m.toolCalls)) {
      for (const c of m.toolCalls) {
        if (c && typeof c.name === 'string' && c.name) tools.add(c.name);
        const raw = typeof c?.args === 'string' ? c.args : '';
        for (const hit of raw.match(/(?:src|plugins|skills|work|docs|scripts)\/[\w./-]{2,60}/g) || []) paths.add(hit);
      }
    }
    if (typeof m.content === 'string' && m.content && paths.size < 40) {
      for (const hit of m.content.match(/(?:src|plugins|skills|scripts)\/[\w./-]{2,60}/g) || []) paths.add(hit);
    }
  }
  return { tools: Array.from(tools).slice(0, TOOLS_MAX), paths: Array.from(paths).slice(0, PATHS_MAX) };
}

/** 规则粗分：给一条记录贴一个"活儿名"，只为把候选池缩小 */
function groupOf(text) {
  for (const r of GROUP_RULES) if (r.test.test(text)) return r.key;
  return 'other';
}

/**
 * 扫一遍档案柜，编成本插件要的那份索引。
 *
 * 单位是 **histconv 的一段**（= 一次任务），不是整块面板。归档里有、histconv 里也有
 * 的那几段才算数 —— 拿不到段就退回"整份归档算一段"，标题用面板标题。
 */
function scan() {
  const base = userData();
  const out = { at: Date.now(), closed: 0, records: [], skipped: 0 };
  if (!base) return out;

  const closedDir = path.join(base, 'closed');
  let names = [];
  try {
    names = fs.readdirSync(closedDir).filter((n) => n.toLowerCase().endsWith('.json'));
  } catch (e) {
    return out;
  }
  out.closed = names.length;

  const minHuman = Number(api.param('minHuman', MIN_HUMAN_DEFAULT)) || MIN_HUMAN_DEFAULT;

  for (const n of names) {
    if (out.records.length >= SEG_MAX) break;
    const p = readJson(path.join(closedDir, n));
    if (!p || typeof p.id !== 'string' || !Array.isArray(p.chat)) continue;
    // 只有对话面板能"接着聊"；browser / editor 那种拿回来也发不进话
    if (String(p.kind || '') !== 'chat') {
      out.skipped++;
      continue;
    }
    const humans = p.chat.filter(isHuman).length;
    if (humans < 2) {
      out.skipped++;
      continue;
    }

    const pid = p.id;
    const panelTitle = flat(p.title) || t('（无标题）');
    const box = readJson(path.join(api.dataPath(DIR), '..', 'histconv', `${slotOf(pid)}.json`));
    const entries = box && Array.isArray(box.entries) ? box.entries.filter((e) => e && Array.isArray(e.msgs)) : [];

    /** 一条记录 = 一段任务 */
    const push = (seg, key, title, from, to) => {
      const msgs = seg.msgs || [];
      const chat = p.chat.filter((m) => {
        const at = Number(m && m.createdAt) || 0;
        if (!from && !to) return true;
        return at >= (from || 0) && at <= (to || 0x7fffffffffff);
      });
      const probe = probesOf(chat.length ? chat : p.chat);
      const firstU = msgs.find((m) => m.role === 'user') || msgs[0];
      let lastA = null;
      for (const m of msgs) if (m && m.role === 'assistant') lastA = m;
      const text = [title, panelTitle, flat(firstU && firstU.content), flat(lastA && lastA.content), probe.tools.join(' '), probe.paths.join(' ')].join(' ');
      out.records.push({
        id: `${pid}#${key}`,
        pid,
        key,
        panelTitle,
        title: title || '',
        from: Number(from) || 0,
        to: Number(to) || 0,
        human: msgs.filter(isHuman).length,
        msgs: msgs.length,
        head: cut(firstU && firstU.content, SNIP),
        tail: cut(lastA && lastA.content, SNIP),
        tools: probe.tools,
        paths: probe.paths,
        group: groupOf(text),
      });
    };

    const good = entries.filter((e) => (e.msgs || []).filter(isHuman).length >= minHuman);
    if (good.length) {
      for (const e of good.slice(-20)) {
        push(e, String(e.key || ''), flat(e.title), Number(e.from) || 0, Number(e.to) || 0);
      }
      continue;
    }
    // 归档里有、抽屉里没有（或段落太碎）：整份算一段，标题用面板标题
    const ts = p.chat.map((m) => Number(m && m.createdAt) || 0).filter((x) => x);
    push({ msgs: p.chat.filter((m) => isHuman(m) || m.role === 'assistant') }, 'whole', panelTitle,
      ts.length ? Math.min(...ts) : 0, ts.length ? Math.max(...ts) : 0);
  }

  out.records.sort((a, b) => (b.to || b.from) - (a.to || a.from));
  return out;
}

/** 索引瘦下来给面板看的那一份（界面读文件有 300 KB 上限） */
function viewOf(ix) {
  const groups = {};
  for (const r of ix.records) {
    const g = r.group || 'other';
    groups[g] = groups[g] || { key: g, count: 0 };
    groups[g].count++;
  }
  return {
    at: ix.at,
    closed: ix.closed,
    skipped: ix.skipped,
    total: ix.records.length,
    groups: Object.values(groups).sort((a, b) => b.count - a.count),
    items: ix.records.map((r) => ({
      id: r.id,
      title: r.title || r.panelTitle,
      panel: r.panelTitle,
      group: r.group,
      human: r.human,
      tools: r.tools,
      at: r.to || r.from,
    })),
  };
}

function saveIndex(ix) {
  try {
    fs.mkdirSync(api.dataPath(DIR), { recursive: true });
    fs.writeFileSync(api.dataPath(INDEX_REL), JSON.stringify(ix), 'utf8');
    fs.writeFileSync(api.dataPath(VIEW_REL), JSON.stringify(viewOf(ix)), 'utf8');
    index = ix;
    api.log(`[route] 索引重建：closed ${ix.closed} 份，可用 ${ix.records.length} 段，跳过 ${ix.skipped} 份`);
  } catch (e) {
    api.log(`[route] 索引写不进去：${(e && e.message) || e}`);
  }
}

/** 档案柜有没有变（关了新的 / 删了旧的）—— 只看目录，不读文件 */
function stampOf() {
  const base = userData();
  if (!base) return '';
  try {
    const st = fs.statSync(path.join(base, 'closed'));
    let n = 0;
    try {
      n = fs.readdirSync(path.join(base, 'closed')).length;
    } catch (e) {
      n = 0;
    }
    return `${n}:${st.mtimeMs}`;
  } catch (e) {
    return '';
  }
}

/** 要用的索引：内存有就用，没有才读盘；档案柜变了就重扫 */
function ensureIndex(force) {
  const stamp = stampOf();
  if (!force && index && stamp === dirStamp) return index;
  const disk = readJson(api.dataPath(INDEX_REL));
  if (!force && disk && Array.isArray(disk.records) && stamp === dirStamp) {
    index = disk;
    return index;
  }
  dirStamp = stamp;
  const fresh = scan();
  saveIndex(fresh);
  return fresh;
}

/* ────────────────────────────── 粗排与精选 ────────────────────────────── */

/** 中文二元组 —— 没有词典也能把"同一个活儿"蹭上分 */
function bigrams(s) {
  const out = new Set();
  const x = flat(s).toLowerCase();
  for (let i = 0; i < x.length - 1; i++) {
    const pair = x.slice(i, i + 2);
    if (/^[\s\p{P}]{2}$/u.test(pair)) continue;
    out.add(pair);
  }
  return out;
}

/**
 * 一条记录跟这句话有多像。给分的是**四样真东西**：标题重合、正文重合、
 * 工具命中、路径命中 —— 后两样最硬（"它真的调过 comfyui_run"比"标题里也有出图"可信）。
 */
function scoreOf(r, query, qGram) {
  let s = 0;
  const title = bigrams(`${r.title} ${r.panelTitle}`);
  const body = bigrams(`${r.head} ${r.tail}`);
  for (const g of qGram) {
    if (title.has(g)) s += 3;
    if (body.has(g)) s += 1;
  }
  const q = flat(query).toLowerCase();
  for (const tool of r.tools || []) if (q.includes(tool.toLowerCase())) s += 6;
  for (const p of r.paths || []) {
    const stem = p.split('/').pop() || '';
    if (stem && q.includes(stem.toLowerCase().replace(/\.[a-z]+$/, ''))) s += 8;
    else if (q.includes(p.toLowerCase())) s += 8;
  }
  return s;
}

/** 把一条记录压成一行给模型看（省 token，也省得它被大段正文带偏） */
function lineOf(r, i) {
  return [
    `${i + 1}. [${r.id}] 《${r.title || r.panelTitle}》`,
    `   ${when(r.to || r.from)} · ${r.human} 句人话`,
    r.tools && r.tools.length ? `   工具：${r.tools.join(' ')}` : '',
    r.paths && r.paths.length ? `   文件：${r.paths.join(' ')}` : '',
    r.head ? `   首：${cut(r.head, 60)}` : '',
    r.tail ? `   末：${cut(r.tail, 60)}` : '',
  ].filter(Boolean).join('\n');
}

/** 模型回的 JSON 收拾干净（它爱包代码块、爱说废话） */
function parsePick(raw, cands) {
  const text = String(raw || '');
  const m = /{[\s\S]*}/.exec(text);
  let j = null;
  try {
    j = JSON.parse(m ? m[0] : text);
  } catch (e) {
    j = null;
  }
  const ids = Array.isArray(j && j.ids) ? j.ids : [];
  const keep = [];
  for (const want of ids) {
    const hit = cands.find((c) => c.id === String(want));
    if (hit && !keep.includes(hit)) keep.push(hit);
    if (keep.length >= 2) break;
  }
  const reason = flat(j && j.reason).slice(0, 120);
  return { picks: keep, reason };
}

/* ────────────────────────────── 复制归档 ────────────────────────────── */

/**
 * 把一段归档接续出来 —— **档案原样不动**，只读。
 *
 * 造的是一块普通对话面板，不冒充员工（员工的 `noWorkspacePrompt` 会带来"闲置 30 分钟
 * 自动翻篇并清空"那条规矩，接续面板被那么清一次，用户刚发的话就没了）。
 */
function spawn(record, question) {
  const base = userData();
  if (!base) return null;
  const src = readJson(path.join(base, 'closed', `${slotOf(record.pid)}.json`));
  if (!src || !Array.isArray(src.chat)) return null;

  const carry = Math.max(0, Number(api.param('carry', CARRY_DEFAULT)) || 0);
  // 取**这一段**里最近的几条正文（不是整份归档的最后几条 —— 那可能是另一件事的收尾）
  const from = Number(record.from) || 0;
  const to = Number(record.to) || 0x7fffffffffff;
  const picked = (src.chat || []).filter((m) => {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return false;
    if (m.role === 'user' && !isHuman(m)) return false;
    if (typeof m.content !== 'string' || !m.content) return false;
    const at = Number(m.createdAt) || 0;
    return at >= from && at <= to;
  });
  const seed = carry ? picked.slice(-carry) : [];

  const panel = api.createPanel({
    title: `${cut(record.title || record.panelTitle, 16)} · ${t('接续')}`,
    kind: 'chat',
    chat: seed.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt })),
    look: { accent: '#5b8cff', density: 'normal', showChat: true },
    spec: { body: 'messages', actions: [], fields: [], text: '' },
  });
  if (!panel) return null;

  // 一句话把它接上：告诉它这段旧账是怎么来的、这次要办什么
  const brief = [
    t('（这条会话是从归档「{title}」接续出来的，当时这一段在办的是：{head}）')
      .replace('{title}', record.title || record.panelTitle)
      .replace('{head}', cut(record.head, 80)),
    '',
    flat(question),
  ].join('\n');
  try {
    api.enqueue(panel.id, brief);
  } catch (e) {
    api.log(`[route] 接续面板排不进去：${(e && e.message) || e}`);
    return { panel, queued: false };
  }
  return { panel, queued: true };
}

/* ────────────────────────────── 面板的动作 ────────────────────────────── */

function runCmd(c) {
  if (!c) return;
  const kind = String(c.kind || '');
  if (kind === 'rescan') {
    dirStamp = '';
    ensureIndex(true);
    return;
  }
  if (kind === 'forget') {
    const id = String(c.id || '');
    if (!id) return;
    const ix = ensureIndex();
    ix.records = ix.records.filter((r) => r.id !== id);
    saveIndex(ix);
    return;
  }
  /**
   * 面板上那个「接着干」—— 跟工具 `route_go` 走同一条路（`spawn`），
   * 但**不多弹一张确认卡**：这个按钮本身就是人亲手点的，再问一次等于问两遍。
   */
  if (kind === 'go') {
    const id = String(c.id || '');
    const question = flat(c.question);
    if (!id || !question) return;
    const rec = ensureIndex().records.find((r) => r.id === id);
    if (!rec) {
      api.log(`[route] 面板要接着干 ${id}，但索引里已经没有这一段了`);
      return;
    }
    const out = spawn(rec, question);
    api.log(
      out && out.queued
        ? `[route] 从面板接续：${rec.title || rec.panelTitle} → ${out.panel.id}`
        : `[route] 从面板接续失败：档案读不出来或排不进队`,
    );
  }
}

function pollCmd() {
  if (!api) return;
  const j = readJson(api.dataPath(CMD_FILE));
  const cmds = Array.isArray(j && j.cmds) ? j.cmds : [];
  let got = false;
  for (const c of cmds) {
    const seq = Number(c && c.seq) || 0;
    if (seq <= cmdSeq) continue;
    cmdSeq = seq;
    got = true;
    try {
      runCmd(c);
    } catch (e) {
      api.log(`[route] 命令执行失败：${(e && e.message) || e}`);
    }
  }
  if (got || cmds.length) {
    try {
      fs.writeFileSync(api.dataPath(CMD_FILE), JSON.stringify({ cmds: [] }), 'utf8');
    } catch (e) {
      /* 写不进去下一拍再取，不致命 */
    }
  }
}

/* ────────────────────────────── 插件本体 ────────────────────────────── */

module.exports = {
  name: 'route',
  description: t('归档会话路由台：从关掉的旧面板里找出"当年这活儿是谁干的"，建议交回给谁（要人点头才发）'),

  /**
   * 面板声明（纯数据，必须写在 module.exports 里 —— 放外面整个插件加载不了）。
   *
   * 这块脸只是**看板**：把归档按活儿分了几堆摆出来，点一条就复制一份接续。
   * 真正的入口不在这儿 —— 用户是去找「归档接线员**员工**」说话的（见文件头），
   * 对话区在下面那条 chat dock 里照样能用。
   */
  panel: {
    kind: 'route',
    label: t('归档路由台'),
    hint: t('看已归档的旧会话按活儿分了几堆（真正的入口是「归档接线员」那个员工）'),
    title: t('归档路由台'),
    body: 'messages',
    look: { accent: '#7cc6f0', showChat: true },
  },

  params: {
    pickModel: {
      label: t('挑人用的模型'),
      type: 'select',
      default: '',
      optionsFrom: 'models',
      hint: t('只用来"从候选里挑一条 + 说一句理由"，越便宜越好。留空 = 用接线员自己那个模型'),
    },
    cand: {
      label: t('送进模型的候选条数'),
      type: 'number',
      default: CAND_DEFAULT,
      min: 3,
      max: 60,
      hint: t('本地粗排取前 N 条交给模型。给多了更准也更贵，几十条其实都在几分钱以内'),
    },
    carry: {
      label: t('接续时带多少条旧正文'),
      type: 'number',
      default: CARRY_DEFAULT,
      min: 0,
      max: 40,
      hint: t('带 0 条 = 只给一句"当年干的是什么"就开跑，最省；带太多第一轮就把上下文打满'),
    },
    minHuman: {
      label: t('一段至少几句人话才算数'),
      type: 'number',
      default: MIN_HUMAN_DEFAULT,
      min: 1,
      max: 20,
      hint: t('低于这个数的段落不进索引（防止问候、空跑那些凑数）'),
    },
  },

  setup(a) {
    api = a;

    // 装好了先编一遍 —— 用户点面板那一下不该等扫描
    try {
      dirStamp = stampOf();
      ensureIndex(true);
    } catch (e) {
      api.log(`[route] 首次建索引失败：${(e && e.message) || e}`);
    }

    /** 面板的动作（重建 / 忘掉一条）—— 跟 whale-pet 那个遥控器同一个路子 */
    cmdTimer = setInterval(pollCmd, CMD_MS);
    pollCmd();

    /**
     * 找一个能"接着聊"的旧会话。
     *
     * 三步：本地粗排 → 低价模型精选 → 返回候选与理由。**不发送任何东西**
     * （发是 `route_go` 的事，那一步必须人点头）。
     */
    api.addTool(
      {
        name: 'route_suggest',
        /**
         * 算进 dispatch 的 `route` 套件组 —— 只有角色卡勾了这一组的**员工**，
         * 工具白名单里才有它（见文件头"门只开给接线员员工"）。
         *
         * 声明 kits 的同时还要守 `mayRoute` 那一关：kits 只决定"谁的白名单里有"，
         * 而普通面板本来就不发白名单（一律全量工具），所以 kits 管不住它们。
         */
        kits: ['route'],
        level: 'read',
        description:
          t('在**已归档的旧会话**里找"当年这件事是谁干的"。传 task 就是用户那句话原话。')
          + t('回候选（面板、时间段、用过的工具、碰过的文件、凭什么算相关）+ 一句理由。')
          + t('**它不会真的发出去** —— 真要接着干，用 route_go，那一步要用户点头。'),
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: t('用户那句话（原话抄过来，别改写）') },
            top: { type: 'number', description: t('回几条候选，默认 3') },
          },
          required: ['task'],
        },
      },
      async (args, ctx) => {
        // 门：这一关过了才允许碰档案柜（这一关也不过的话，下面每一句都在泄密）
        if (!mayRoute(ctx && ctx.panelId ? String(ctx.panelId) : '')) return NO_RIGHTS;
        const query = flat(args && args.task);
        if (!query) return t('要给 task —— 用户那句话原话。');
        const top = Math.min(6, Math.max(1, Number(args && args.top) || 3));
        const ix = ensureIndex();
        if (!ix.records.length) {
          return t('档案柜还是空的（closed 里没有能接着聊的旧会话）。等有面板被关掉之后再来。');
        }

        const qGram = bigrams(query);
        const ranked = ix.records
          .map((r) => ({ r, s: scoreOf(r, query, qGram) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        const cands = ranked.slice(0, Math.max(top, Number(api.param('cand', CAND_DEFAULT)) || CAND_DEFAULT)).map((x) => x.r);
        if (!cands.length) {
          return t('索引里有 {n} 段旧会话，但没有一段跟这句话沾边（标题、工具、文件都没命中）。')
            .replace('{n}', String(ix.records.length))
            + '\n' + t('换个说法把活儿本身说清楚（比如点名那个插件 / 那个工具 / 那个文件），再试一次。');
        }

        // 只把这 N 条交给低价模型 —— 这一步是整条链上唯一花钱的地方
        const pickModel = String(api.param('pickModel', '') || '');
        let pick = { picks: [], reason: '' };
        let byModel = false;
        if (cands.length > 1) {
          try {
            const raw = await api.askModel(ctx && ctx.panelId ? ctx.panelId : '', {
              system: PICK_SYS,
              user: `${t('现在这件事：')}${query}\n\n${t('候选：')}\n${cands.map(lineOf).join('\n')}`,
              maxTokens: 200,
              pick: pickModel || undefined,
            });
            pick = parsePick(raw, cands);
            byModel = true;
          } catch (e) {
            api.log(`[route] 挑人那个模型没答上来（${(e && e.message) || e}），退回本地粗排`);
          }
        }
        // 模型没挑出来（没配、超时、回了空）：用粗排第一条兜底 —— 宁可给个候选也别回"不知道"
        if (!pick.picks.length) pick.picks = cands.slice(0, 1);

        const chosen = pick.picks;
        const rest = cands.filter((c) => !chosen.includes(c)).slice(0, Math.max(0, top - chosen.length));
        const rows = [];
        for (const r of [...chosen, ...rest]) {
          rows.push(
            [
              `- [${r.id}] 《${r.title || r.panelTitle}》 ${t('（原面板：')}${r.panelTitle}${t('）')}`,
              `  ${when(r.to || r.from)} · ${r.human} ${t('句人话')}`,
              r.tools && r.tools.length ? `  ${t('工具：')}${r.tools.join(' ')}` : '',
              r.paths && r.paths.length ? `  ${t('文件：')}${r.paths.join(' ')}` : '',
              r.tail ? `  ${t('它最后说：')}${cut(r.tail, 120)}` : '',
            ].filter(Boolean).join('\n'),
          );
        }
        const head = [
          byModel
            ? t('（由 {m} 从 {n} 条候选里挑的）').replace('{m}', pickModel || t('面板自己的模型')).replace('{n}', String(cands.length))
            : t('（本地粗排，模型没参与）'),
          pick.reason ? t('理由：') + pick.reason : '',
        ].filter(Boolean).join('｜');
        const tail = [
          '',
          t('要接着用某一条，调 route_go（id 原样抄，question 就是用户那句话）—— 那一步会先问用户点不点头。'),
        ].join('\n');
        return `${head}\n${rows.join('\n')}${tail}`;
      },
    );

    /**
     * 真的发出去 —— **必须用户点头**。
     *
     * 为什么这里不直接干：老路（`api.ask` 两个按钮 + `then`）在"这一轮还在跑"时是
     * 会被核心拦下的（`chat:askConfirm` 里那条 `running.has()`），而工具调用本来就发生在
     * 一轮里 —— 于是弹出去也没法点。所以走 ask-user 那一套：**结构化提问 + 挂着等答案**，
     * 核心对 `questions` 那一条不拦（见 index.ts 那段注释）。
     */
    api.addTool(
      {
        name: 'route_go',
        kits: ['route'],
        level: 'write',
        timeoutMs: 0, // 等人的思考时间不该被毫秒数掐断
        description:
          t('把这件事发回给某一段**已归档的旧会话**（复制一份接续，原档案不动）。')
          + t('它会先弹一张确认卡要用户点头，点了才真发；不点就什么都不发生。'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: t('route_suggest 回给你的那个 id（原样抄）') },
            question: { type: 'string', description: t('要发过去的那句话（用户原话）') },
          },
          required: ['id', 'question'],
        },
      },
      async (args, ctx) => {
        const pid = ctx && ctx.panelId ? String(ctx.panelId) : '';
        if (!mayRoute(pid)) return NO_RIGHTS;
        const id = String((args && args.id) || '');
        const question = flat(args && args.question);
        if (!id || !question) return t('要给 id 和 question。');
        const ix = ensureIndex();
        const rec = ix.records.find((r) => r.id === id);
        if (!rec) return t('索引里没有 {id} 这一段（也许档案被删了）。先 route_suggest 看一眼现在有哪些。').replace('{id}', id);

        const wait = awaitAll(pid, id, question, rec);
        return wait;
      },
    );

    /**
     * 答案的落点（内部件，模型看不见）：用户点了「发给它」之后核心把答案并进 args 再跑
     * 这一个，它只做一件事 —— 结束正挂着的那次等待。做法跟 plugins/ask-user 一模一样。
     */
    const waiting = new Map();
    api.addTool(
      {
        name: 'route_answer',
        hidden: true,
        level: 'read',
        description: t('（内部收尾用，模型不用调）把用户在路由确认卡上的选择交给正在等的那次调用。'),
        parameters: {
          type: 'object',
          properties: {
            panelId: { type: 'string', description: t('哪块面板在等') },
            answers: { type: 'array', items: { type: 'object' }, description: t('用户选了哪一项（核心并进来的）') },
            cancelled: { type: 'boolean', description: t('用户按了作废/跳过（核心并进来的）') },
          },
        },
      },
      (args) => {
        const pid = String((args && args.panelId) || '');
        const w = waiting.get(pid);
        if (!w) return t('没有人等这个答案。');
        waiting.delete(pid);
        const cancelled = !!(args && args.cancelled);
        /*
         * 核心并进来的是 `answers`（复数、数组），元素形状 { id, selected, custom? }
         * （见 src/main/index.ts:6106-6109 与 ChatDock.tsx:47 的 `{ answers }`）。
         * 从前这里读 `answer`（单数）—— 于是 picked 恒为 {}、sel 恒为 []，
         * 用户点「发」也永远落到「不发」那条，路由一次都发不出去。
         * `answer` 保留成兜底：别的老调用方还按单数喂一个对象。
         */
        const list = Array.isArray(args && args.answers) ? args.answers : [];
        const one = list.find((a) => a && a.id === 'go');
        const picked = one && typeof one === 'object'
          ? one
          : (args && args.answer && typeof args.answer === 'object' ? args.answer : {});
        const sel = Array.isArray(picked.selected) ? picked.selected : [];
        // 「发」是「不发」的前缀 —— 正向判据必须排掉「不发」，否则它会被认成「发」
        const wants = sel.some((x) => String(x).indexOf('发') === 0 && String(x).indexOf('不发') !== 0);
        if (cancelled || !sel.length || !wants || String(sel[0]).indexOf('不发') === 0) {
          w.resolve(t('用户选了「不发」—— 这件事没有发出去，档案一个字节没动。'));
          return t('已回话：不发。');
        }
        const out = spawn(w.rec, w.question);
        w.resolve(
          out && out.queued
            ? t('已把它接续出来并开始干活：新面板「{title}」[id {id}]。')
                .replace('{title}', String(out.panel.title || ''))
                .replace('{id}', String(out.panel.id || ''))
              + '\n' + t('原档案「{title}」原样留在归档里，下次同类问题还找得到它。').replace('{title}', w.rec.title || w.rec.panelTitle)
            : t('接续失败 —— 归档读不出来，或者新面板排不进队（看主进程日志）。档案没动。'),
        );
        return t('已按用户的选择处理（见那条结果）。');
      },
    );

    /** 弹出确认卡并挂着等 —— 不点头就什么都不发生 */
    function awaitAll(pid, id, question, rec) {
      return new Promise((resolve) => {
        if (!pid) return resolve(t('不知道是哪块面板在问 —— 这个工具得在面板里用。'));
        const carry = Math.max(0, Number(api.param('carry', CARRY_DEFAULT)) || 0);
        const title = `${cut(rec.title || rec.panelTitle, 20)}`;
        const cost = rec.msgs ? t('（这段旧会话有 {n} 条消息，这次会带 {c} 条进它的上下文）')
          .replace('{n}', String(rec.msgs)).replace('{c}', String(carry)) : '';

        waiting.set(pid, { resolve, rec, question });
        api.ask({
          panelId: pid,
          text: t('这件事要发回给旧会话《{title}》吗？{cost}').replace('{title}', title).replace('{cost}', cost),
          confirm: t('发'),
          cancel: t('不发'),
          questions: [
            {
              id: 'go',
              header: t('路由'),
              question: t('发给《{title}》（{when} · {human} 句人话）？')
                .replace('{title}', title)
                .replace('{when}', when(rec.to || rec.from))
                .replace('{human}', String(rec.human)),
              detail: rec.tail ? t('它当年最后说的是：') + cut(rec.tail, 120) : '',
              options: [
                { label: t('发'), description: t('复制一份接续面板接着干；原档案原样不动') },
                { label: t('不发'), description: t('什么都不发生') },
              ],
              multiSelect: false,
            },
          ],
          then: { tool: 'route_answer', args: { panelId: pid } },
        });
      });
    }

    /**
     * 把这件事**接着办在原处**：打开当年那块面板本身、切到那一段、把新问题填进输入框。
     *
     * `route_go` 在新面板接续会话，`route_handoff` 恢复原面板并打开所选会话段。
     *
     * 三个动作、三条既有通道，这里不新造任何一样：
     *   1. `api.openClosedPanel`（插件 API，走 store.reopenPanel）—— 归档里放回来；
     *   2. `.ensoul/state/histconv.cmd.json` 递一条 `jump` —— 切到那一段（跟左边抽屉点一下同一条路）；
     *   3. `api.patchPanel({ draft })` —— **只填草稿，绝不发**。
     *
     * 上下文长度沿用主进程的 compactHistory 策略。
     */
    api.addTool(
      {
        name: 'route_handoff',
        kits: ['route'],
        level: 'write',
        description:
          t('把用户的新问题**接着办在当年那块面板里**：从归档（closed/）放回原面板、切到那一段、把问题填进输入框。')
          + t('它**只填草稿、不发消息** —— 用户自己按发送。档案文件一个字节不动。')
          + t('要先 route_suggest 拿到 id，并让用户点头认下是哪一段。'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: t('route_suggest 回给你的 id（原样抄，形如 <面板id>#<段key>）') },
            question: { type: 'string', description: t('要填进输入框的那句话（用户原话，一字不改）') },
          },
          required: ['id', 'question'],
        },
      },
      async (args, ctx) => {
        const pid = ctx && ctx.panelId ? String(ctx.panelId) : '';
        if (!mayRoute(pid)) return NO_RIGHTS;
        const id = String((args && args.id) || '');
        const question = String((args && args.question) || '').trim();
        if (!id || !question) return t('要给 id 和 question（question 是用户的原话）。');
        const rec = ensureIndex().records.find((r) => r.id === id);
        if (!rec) return t('索引里没有 {id} 这一段（也许档案被删了）。先 route_suggest 看一眼现在有哪些。').replace('{id}', id);

        if (typeof api.openClosedPanel !== 'function') {
          return t('这个核心还没有 openClosedPanel 口子（需要更新软件）—— 先用 route_go 复制一份接续，或者自己从「最近关闭」里打开。');
        }
        const wasOpen = !!api.panels().find((x) => String(x.id) === String(rec.pid));
        const panel = api.openClosedPanel(String(rec.pid));
        if (!panel) {
          return t('归档里那份读不出来了（或者它不是能接着聊的对话面板），面板没打开、档案一个字节没动。')
            + '\n' + t('可以先 route_go 复制一份接续顶上。');
        }

        // 切到那一段 —— 跟左边抽屉点一行是同一条路，界面那边照旧由 histconv 落账
        if (rec.key && rec.key !== 'whole') queueJump(String(rec.pid), String(rec.key));

        /**
         * 填草稿要**等 jump 落完**：jump 会把整份 chat 换成那一段，紧接着 patch draft
         * 是两条独立的写，谁先到都行；但界面那边 Composer 对 panel.draft 有"别覆盖
         * 正在打的字"的守卫，jump 换了 chat 之后紧跟一次 draft 才不会被当成回声吞掉。
         * 600ms 是 histconv 的一跳（CMD_MS），留一点余量。
         */
        await sleep(700);
        api.patchPanel(String(rec.pid), { draft: question });

        const head = wasOpen
          ? t('那块面板本来就开着，已经切到「{title}」那一段。').replace('{title}', cut(rec.title || rec.panelTitle, 24))
          : t('已从归档里放回「{title}」，并切到当年那一段。').replace('{title}', cut(rec.title || rec.panelTitle, 24));
        return [
          head,
          t('新问题已填进输入框（**没有发出去**），你看一眼觉得对就按发送。'),
          t('上下文长度交给核心的压缩口径（闲置够久就按冷档压），这里没做任何截断或改写。'),
          t('原归档文件在打开时就交还给面板了，跟你在「最近关闭」里点开是同一条路。'),
        ].join('\n');
      },
    );

    /**
     * 斜杠命令：懒得走模型时，直接看档案柜分了哪些堆。
     *
     * 跟两个工具走**同一道门**（`mayRoute`）：命令列表会出现在所有面板的输入框里，
     * 但只有接线员那块面板敲得动。别的面板敲它，回一句"不归你用"，一个标题都不吐。
     */
    api.addCommand(
      {
        id: 'route',
        label: t('/route 看档案柜'),
        hint: t('列出归档会话按活儿分了几堆（只有「归档接线员」能用，不问模型、不花钱）'),
      },
      (args, ctx) => {
        if (!mayRoute(ctx && ctx.panelId ? String(ctx.panelId) : '')) return NO_RIGHTS;
        const q = flat(args);
        const ix = ensureIndex(!!q);
        if (!ix.records.length) return t('档案柜还是空的（closed 里没有能接着聊的旧会话）。');
        if (q) {
          const qGram = bigrams(q);
          const rows = ix.records
            .map((r) => ({ r, s: scoreOf(r, q, qGram) }))
            .filter((x) => x.s > 0)
            .sort((a, b) => b.s - a.s)
            .slice(0, 10);
          if (!rows.length) return t('没有跟「{q}」沾边的旧会话。').replace('{q}', q);
          return rows.map((x, i) => `${i + 1}. [${x.r.id}] 《${x.r.title || x.r.panelTitle}》 ${when(x.r.to || x.r.from)} · ${x.r.human} ${t('句人话')} · ${x.s} 分`).join('\n');
        }
        const g = {};
        for (const r of ix.records) {
          g[r.group] = g[r.group] || [];
          g[r.group].push(r);
        }
        const rows = Object.entries(g).sort((a, b) => b[1].length - a[1].length)
          .map(([k, list]) => `**${k}** ${list.length} 段\n` + list.slice(0, 5).map((r) => `  · ${cut(r.title || r.panelTitle, 30)} ${when(r.to || r.from)}`).join('\n'));
        return `${t('归档 {n} 份，可用 {m} 段（跳过了 {k} 份空壳 / 非对话面板）').replace('{n}', String(ix.closed)).replace('{m}', String(ix.records.length)).replace('{k}', String(ix.skipped))}\n\n${rows.join('\n\n')}`;
      },
    );

    api.log(`[route] 路由台就绪：${index ? index.records.length : 0} 段旧会话可路由（工具只在 route 这类面板上出现）`);
  },

  dispose() {
    if (cmdTimer) clearInterval(cmdTimer);
    cmdTimer = null;
    api = null;
    index = null;
  },
};
