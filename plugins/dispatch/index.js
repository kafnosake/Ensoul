/**
 * dispatch —— 派单器 + 员工编制管理。
 *
 * ══ 数据怎么摆（这一版最要紧的改动）═══════════════════════════════════════
 *
 * **一个员工一个 JSON**：`.ensoul/state/agents/<id>.json` —— 这就是他的角色卡。
 *   { id, name, dept, role, avatar, intro, skills[], strength, model, prompt, panel, history[] }
 * 卡里放的是这个人**自己**的东西：简介、能力范围、特长、**固定模型**、专属提示词。
 * 改他不用碰任何别人 —— 这就是"用 web 逻辑管理员工"。
 *
 * **名册只记结构**：`.ensoul/state/dispatch.json` —— 哪些部门、每部门谁是经理、还有谁。
 *   { depts: [ { name, manager: "<agentId>", members: ["<agentId>", …] } ] }
 * 名册里**不抄**姓名特长提示词 —— 抄一份就是两份真源，迟早分叉。
 *
 * 所以：要一个人 → 从名册拿到 id → 读他那张卡。姓名是卡上的字段，改名字不用改名册。
 *
 * ══ 提示词怎么叠（要求 2）════════════════════════════════════════════════
 * 员工面板的 spec.systemPrompt 只放**他自己的专属提示词**。核心那套 agent 通用提示词
 * 由 chat-core 每轮自动拼在最前面（那是所有面板都有的底座），所以是「通用 + 专属」；
 * 而组件库里那份模板的通用长文案**不抄进来** —— 员工是一个人，不是一份模板的副本。
 *
 * ══ 经理能看到什么（要求 4）══════════════════════════════════════════════
 * 每轮给**经理面板**注入一段本部门花名册：每个人的简介、能力范围、特长、模型，
 * 外加**完成的工作**（确认有效的成功案例：做了什么 + 实现路径，存他自己的工作区）。
 * 经理据此挑人 —— 不用去挨个翻别人的面板。
 *
 * 两条文件通道（跟 library / pomodoro 同一个路子）：
 *   状态  .ensoul/state/dispatch.board.json   插件写、面板读
 *   命令  .ensoul/state/dispatch.cmd.json     面板写、插件读（每条带 panelId，队列认 seq）
 * 面板上每一下点击的回执写在看板的 feed 里，**绝不 api.send 进对话** ——
 * 那种回执是当"用户消息"投进去的，等于每点一下按钮就唤醒模型跑一整轮。
 */

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const REG = '.ensoul/state/dispatch.json';
const AGENTS = '.ensoul/state/agents';
/** 头像文件的落点 —— 卡上只存**这个目录下的相对路径**，base64 一个字节都不许内联 */
const AVATARS = '.ensoul/state/avatars';
const BOARD_FILE = '.ensoul/state/dispatch.board.json';
const CMD_FILE = '.ensoul/state/dispatch.cmd.json';
/** 派单令牌 / 收件箱：既是"谁欠谁一件活"的账，也是交付物送达的地址簿 */
const INBOX_FILE = '.ensoul/state/dispatch.inbox.json';

/** 一次派单里最多改派几跳（防 A→B→A 转圈） */
const MAX_HOP = 3;
/** 回执带回调用者面前时截断，别把对方的整篇输出灌进这边上下文 */
const RECEIPT = 1800;
/** 命令多久看一次；看板多久重算一次（脸 1.5 秒轮询一次，比它密一档就够） */
const TICK = 300;
const BOARD_TICK = 1200;
/**
 * 头像**不许内联在卡里**（这一版改的就是这里）。
 *
 * 卡是唯一真源，而它会**被整份抄进快照**（dispatch.board.json / eschat.json）：
 * 一张 512×512 赛璐璐 PNG 的 data URL 就是 56–287KB，三四张就把两份快照顶过
 * fs:read 的 300KB 上限 → 面板读到的是**一句占位文字**、JSON.parse 炸 → 看板 null
 * → 组织树和侧栏同时变空（看着像"员工全没了"，其实一张卡都没丢）。
 * 现在落点 `.ensoul/state/avatars/<id>.<ext>`，卡上只留**应用资料相对路径**。
 *
 * AVATAR_MAX 留着，但防的东西变了：它现在防"有人往命令里塞巨大 base64"，
 * 写完立刻落盘、卡上不留 —— 不是"卡要被撑爆"。
 */
const AVATAR_MAX = 400 * 1024;
/** 扩展名对齐：jpeg → jpg，其余原样（认不出来的当 png） */
const AV_EXT = { png: 'png', jpeg: 'jpg', jpg: 'jpg', webp: 'webp', gif: 'gif' };
/** 履历最多记几条（够看出"最近在干什么"就行） */
const HIST_MAX = 12;
/** 学会的工作流最多存几条 —— 跑通一条记一条，够看出"他会什么"就行 */
const LEARN_MAX = 20;
/** 一件派出去的活最多挂多久没人交付（过了就当废了，不再认这个令牌） */
const WAIT_TTL = 24 * 3600 * 1000;
/** 送出前就断了、留在收件箱里没人认的令牌，超过这么久就由巡检收掉 */
const ORPHAN_GRACE = 90 * 1000;
/** 收件箱最多留几条记录 */
const INBOX_MAX = 60;
/**
 * 一个员工的私人经验本最多存几条。
 *
 * 为什么封顶：经验是**给经理挑人用的索引**，不是档案室。一个人攒到四十条时，
 * 他自己早就不会一条条看了，检索出来的也全是"最近做过的那些"。旧的自然淘汰。
 */
const EXP_MAX = 40;

let cmdTimer = null;
let boardTimer = null;
/** 上一次收拾地下工位的时刻（见 reapSpawns；五分钟一次就够，别每跳都扫） */
let lastReap = 0;

// ─────────────────────────────────────────────────── 员工卡（一人一个文件）

const agentsDir = (api) => api.dataPath(AGENTS);
const agentFile = (api, id) => path.join(agentsDir(api), `${id}.json`);
const avatarsDir = (api) => api.dataPath(AVATARS);

/**
 * base64 的 data URL → 磁盘上的一个文件，返回**工作区相对路径**（正斜杠）；失败返回 ''。
 *
 * 同一个人的旧文件顺手删掉（换过头像格式时目录里会留下一张谁都不认的图）。写盘失败
 * 不抛：那不是"这个人废了"，调用方把字段清成空串就行。
 */
function landAvatar(api, id, dataUrl) {
  const empId = String(id || '').trim();
  if (!empId) return '';
  const m = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(dataUrl || ''));
  if (!m) return '';
  const ext = AV_EXT[m[1].toLowerCase()] || 'png';
  let buf;
  try {
    buf = Buffer.from(m[2], 'base64');
  } catch {
    return '';
  }
  if (!buf.length) return '';
  const dir = avatarsDir(api);
  const file = `${empId}.${ext}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 同名不同扩展的残留 —— 换过格式的话它会一直躺在那儿
    for (const n of fs.readdirSync(dir)) {
      if (n !== file && n.startsWith(`${empId}.`) && !n.endsWith('.json')) {
        try {
          fs.unlinkSync(path.join(dir, n));
        } catch {
          /* 删不掉不阻塞写入 */
        }
      }
    }
    fs.writeFileSync(path.join(dir, file), buf);
  } catch (e) {
    api.log(`[dispatch] 头像落盘失败（${empId}）：${String((e && e.message) || e)}`);
    return '';
  }
  return `${AVATARS}/${file}`;
}

/** 这个人名下的头像文件全收掉（人被移出编制时用；删不掉不抛） */
function dropAvatars(api, id) {
  const empId = String(id || '').trim();
  if (!empId) return;
  const dir = avatarsDir(api);
  try {
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith(`${empId}.`) && !n.endsWith('.json')) {
        try {
          fs.unlinkSync(path.join(dir, n));
        } catch {
          /* 留着也不影响谁 */
        }
      }
    }
  } catch {
    /* 目录还没建过 —— 正常 */
  }
}

/**
 * 卡上的头像字段 → 界面能直接喂 `<img src>` 的地址。
 *
 * 快照只保存可供界面直接加载的地址，避免将 base64 图像写入 dispatch.board.json
 * 或 eschat.json。本地头像沿用对话图片使用的 file:// 地址。
 */
function avaUrl(api, v) {
  const s = String(v || '').trim();
  if (!s) return '';
  // 过渡期兜底：老卡（还没迁移的 data URL）、已经算好的 file://、外链 —— 原样给
  if (s.startsWith('data:') || s.startsWith('file://') || /^(https?|blob):/i.test(s)) return s;
  const abs = path.isAbsolute(s) ? s : s.replace(/\\/g, '/').startsWith('.ensoul/') ? api.dataPath(s) : path.resolve(api.workspace || '.', s);
  return `file:///${abs.replace(/\\/g, '/')}`;
}

/*
 * file:///D:/... → 工作区相对路径（认不出就原样返回）。
 *
 * 卡上的头像**只存相对路径**：绝对地址换台机器、换盘符、换工作区目录就废。
 * 而面板保存角色卡时回传的是**看板里的那个值**，看板给的又是 avaUrl 算好的
 * file:// 绝对地址 —— 于是"点一下保存"就能把绝对地址写回卡里。
 * 收口放在 readCard / writeCard 这一进一出两处，跟"base64 一律落盘"是同一道闸。
 */
function relAvatar(api, v) {
  const s = String(v || '').trim();
  if (!/^file:/i.test(s)) return s;
  const ws = path.dirname(api.dataPath('.ensoul')).split(path.sep).join('/');
  let p = s.slice('file:'.length).split('/').filter(Boolean).join('/');
  try {
    p = decodeURIComponent(p);
  } catch {
    /* 编码坏了就用原样比 */
  }
  p = p.split(String.fromCharCode(92)).join("/");
  return p.startsWith(ws + '/') ? p.slice(ws.length + 1) : s;
}

function newId() {
  return `emp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 卡片的形状在这里定死一遍：外部读进来的一律过这一道，缺字段补默认 */
/**
 * 工具套件组 —— 一个岗位一整套工具。
 *
 * 为什么要有它：49 个工具的表**每轮都要发一遍**（约 3.3 万字符）。全体员工都拿全量是浪费 ——
 * 经理只需要"挑人 + 转发"，给他 49 个工具，既费 token 又让他更容易选错。
 *
 * 名字必须跟真工具一字不差（写错的会被核心滤掉）。改这里只动数据，不用动代码。
 * 卡上写了 `kit` 就用卡上的；没写按岗位推一个（见 defaultKit）。
 */
const KITS = {
  /**
   * 基本功能：每个员工都有的底子 —— 派单、读工作区、重启请求、查技能。
   * 不给 deliver_result（交付归专业组，经理更不该去交）、
   * 不给写码 / 构建那一串 —— 要动手就叠自己的专业组。
   */
  base: ['dispatch', 'read_file', 'list_dir', 'read_logs', 'restart_project', 'use_skill', 'learn'],
  /** 美术出图：写提示词 + 调 ComfyUI + 发图 / 交付 */
  art: ['comfyui_status', 'comfyui_models', 'comfyui_workflow', 'comfyui_character_card', 'comfyui_run', 'send_image', 'video_probe', 'video_frame', 'video_frames',
    'read_file', 'write_file', 'use_skill', 'learn', 'deliver_result'],
  /** 文案：读写稿子 + 查资料（网页、历史做法与会话） */
  copy: ['read_file', 'write_file', 'edit', 'search', 'web_search', 'web_fetch', 'recipe_search', 'history_search', 'history_read',
    'use_skill', 'learn', 'deliver_result'],
  /** 核心写码：改代码 + 跑构建 + git 状态 —— 长任务与发布另有 ops / release */
  dev: ['read_file', 'write_file', 'edit', 'search', 'list_dir', 'read_logs',
    'run_command', 'build_project', 'start_project', 'stop_project', 'project_status', 'restart_project',
    'git_status', 'git_ignore', 'use_skill', 'learn', 'deliver_result'],
  /** 运维 / 长任务：后台任务 + 备份回滚 + 看日志 */
  ops: ['job_start', 'job_list', 'job_output', 'job_kill', 'read_logs', 'run_command',
    'list_backups', 'restore_backup', 'use_skill', 'learn', 'deliver_result'],
  /** 待办 / 调度：任务清单与定时提醒 */
  planner: ['todo_write', 'todo_read', 'whiteboard_list', 'whiteboard_node', 'use_skill', 'learn', 'deliver_result'],
  /** 界面 / 模板：看布局、改组件、存开模板、调插件参数 */
  ui: ['describe_layout', 'component_declare', 'component_clone', 'component_remove',
    'template_save', 'template_open', 'template_list', 'browser_open', 'plugin_params',
    'read_file', 'edit', 'use_skill', 'learn', 'deliver_result'],
  /** 执行：轻量动手 + 判断该不该转派 */
  exec: ['read_file', 'write_file', 'edit', 'search', 'list_dir', 'run_command', 'dispatch',
    'todo_write', 'todo_read', 'use_skill', 'learn', 'deliver_result'],
  /** 发布门：能读 diff、能跑 git，但**不给写码那一串** —— 它是审查，不是开发 */
  release: ['git_status', 'git_ignore', 'read_file', 'list_dir', 'search', 'edit', 'run_command',
    'history_search', 'dispatch', 'use_skill', 'learn', 'deliver_result'],
  /**
   * 全量：一个都不裁。'*' 是给核心看的通配 —— 见到它就原样放行，
   * 免得把几十个工具名抄一份在这儿、还得跟着核心一起漂移。
   * 「天生全能型」的人勾这个；也可以跟别的组一起勾（重复的会自动去掉）。
   */
  all: ['*'],
};

/**
 * 套件组的人话名字与适用场景 —— 只给面板画勾选用（KITS 是给机器的，这里是给人的）。
 *
 * 这两个常量只是**内置种子**：真正生效的套件组表在 .ensoul/state/dispatch.kits.json。
 * 头一次用就把种子写出去，之后以那个文件为准 —— 加一组不用改代码，改完下一轮就生效。
 * 文件没了 / 写坏了就退回种子：一个配置文件不该让整个编制开不了工。
 */
const KIT_INFO = {
  base: { label: t('基本功能'), when: t('全员底子：派单、读工作区、重启请求、查技能（经理的默认）') },
  art: { label: t('美术出图'), when: t('写提示词、调 ComfyUI、把图交回去') },
  copy: { label: t('文案写作'), when: t('读写稿子、查资料（网页 + 历史会话）') },
  dev: { label: t('核心写码'), when: t('改代码、跑构建、看 git 状态') },
  ops: { label: t('运维 / 长任务'), when: t('开后台任务、读日志、备份回滚') },
  planner: { label: t('待办 / 调度'), when: t('任务清单与定时提醒') },
  ui: { label: t('界面 / 模板'), when: t('看布局、改组件、存开模板、调插件参数') },
  exec: { label: t('执行 / 轻量动手'), when: t('跑命令、改文件，顺带判断该不该转派') },
  release: { label: t('发布 / 开源'), when: t('审 diff、跑 git —— 看得见工作区，但不写码') },
  all: { label: t('全量（一个都不裁）'), when: t('天生全能型 —— 什么都能干，只是习惯把活发包给别人') },
};

/** 套件组表落在哪 —— 这是编制的一部分，跟 board / cmd 同族 */
const KITS_FILE = '.ensoul/state/dispatch.kits.json';

/** 内置种子 —— 文件还没建出来（或被写坏）时用它 */
function seedKits() {
  const out = {};
  for (const key of Object.keys(KITS)) {
    const info = KIT_INFO[key] || {};
    out[key] = { key, label: info.label || key, when: info.when || '', tools: KITS[key].slice() };
  }
  return out;
}

function loadKits(api) {
  const rules = loadKitRules(api);
  const map = Object.create(null);
  for (const row of Object.values(rules)) map[row.key] = { ...row, tools: row.tools.slice() };
  const resolved = api.resolveToolKits?.(Object.values(rules));
  if (Array.isArray(resolved)) {
    for (const row of Object.values(map)) {
      if (row.key !== 'all') row.tools = [];
    }
    for (const row of resolved) map[row.key] = row;
  } else {
    // Already running hosts acquire the new registry API on their next restart.
    for (const spec of api.allPluginTools?.() || []) {
      if (spec.hidden) continue;
      for (const key of spec.kits || []) {
        const row = map[key] ||= { key, label: key, tools: [] };
        if (!row.tools.includes(spec.name)) row.tools.push(spec.name);
      }
    }
  }
  return map;
}

/**
 * 读套件组表。**按文件的 mtime + size 缓存** —— 每轮、每块面板都要问一次，
 * 不缓存就是每轮几十次 stat。
 *
 * 三种情形都不许把编制搞瘫：
 *   文件不在 → 写一份种子出去（让人看得见、改得动），本次用种子；
 *   文件坏了 / 空的 / 一条都不合法 → 用种子，**但不覆盖用户那份**（他可能正在改）；
 *   一切正常 → 以文件为准。
 */
let kitsCache = { path: null, sig: null, map: null };
function loadKitRules(api) {
  const p = api.dataPath(KITS_FILE);
  let sig = 'none';
  try {
    const st = fs.statSync(p);
    sig = st.mtimeMs + ':' + st.size;
  } catch {
    sig = 'none';
  }
  if (kitsCache.path === p && kitsCache.sig === sig && kitsCache.map) return kitsCache.map;

  let map = seedKits();
  if (sig === 'none') {
    // 头一次：把种子写出去，让人看得见、改得动
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(
        p,
        JSON.stringify(
          {
            _readme:
              t('工具套件组表。每组 tools 里写**工具的真名字**；写 "*" 表示一个都不裁（全量）。') +
              t('加一组就往 kits 里追加一项，下一轮就出现在角色卡上，不必重启。'),
            kits: Object.values(seedKits()),
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      /* 写不出去就只用种子，不影响开工 */
    }
  } else {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const list = Array.isArray(j && j.kits) ? j.kits : [];
      const built = Object.create(null);
      for (const k of list) {
        const key = String((k && k.key) || '').trim();
        if (!key || !Array.isArray(k && k.tools)) continue;
        built[key] = {
          key,
          label: String((k && k.label) || key),
          when: String((k && k.when) || ''),
          type: String(k.type || '').trim() || undefined,
          tools: k.tools.map((t) => String(t).trim()).filter(Boolean),
        };
      }
      if (Object.keys(built).length) map = built;
    } catch {
      /* 坏了就用种子 —— 一个配置文件不该让整个编制开不了工 */
    }
  }
  kitsCache = { path: p, sig, map };
  return map;
}


/**
 * 卡上没写 kit 时，按岗位推一个。
 *
 * **顺序即规则，别调**：
 *   1. 识别为开源岗位时使用 release 套件，包括经理。
 *   2. 其他经理使用 base 套件处理指派、转发和回执。
 *   3. 其余员工按部门与岗位职责推断套件。
 */
function defaultKit(card) {
  const dept = String((card && card.dept) || '');
  const isMgr = String((card && card.role) || '') === 'manager';
  if (dept.includes(t('开源'))) return 'release';
  if (isMgr) return 'base';
  if (dept.includes(t('像素'))) return 'art';
  if (dept.includes(t('美术'))) return 'art';
  if (dept.includes(t('运维'))) return 'ops';
  // 同时识别「策划」和「规划」这两个常见岗位名称。
  if (dept.includes(t('规划')) || dept.includes(t('策划'))) return 'planner';
  if (dept.includes(t('文案'))) return 'copy';
  if (dept.includes(t('开发'))) return 'dev';
  if (/^通用(?: \d+)?$/.test(dept)) {
    const duty = String(card.intro || card.name || '');
    if (/缩略图|生图|出图|图像处理|修图|生成图片|生成插画|美术设计|图片编辑/i.test(duty)) return 'art';
    if (/校对|撰稿|文案|摘要|翻译/.test(duty)) return 'copy';
  }
  return 'exec';
}

/**
 * 这张卡**生效**的套件组，可能不止一个：
 *   卡上勾了 → 就按勾的来（勾几个算几个，重叠的合并）；
 *   一个都没勾 → 按岗位推一个。
 * 自动推的那份也一并返回 —— 于是面板上「勾着的」永远等于「正在生效的」，不会两套说法。
 */
function kitList(card) {
  const own = Array.isArray(card && card.kits)
    ? card.kits.map((k) => String(k).trim()).filter(Boolean)
    : [];
  // 没勾的人：base 是底子，再叠一个岗位组 —— 基本功能本就该人人有。
  const byPost = defaultKit(card);
  return own.length ? own : (byPost === 'base' ? ['base'] : ['base', byPost]);
}

/** 这张卡对应的工具清单 —— 写进他那块面板的 tools 字段 */
/**
 * 这张卡对应的工具清单 —— 写进他那块面板的 tools 字段。
 *
 * **顺序只由套件组表的定义顺序决定，跟勾选先后无关** —— 否则同样的两组，
 * 换个勾的顺序就得到另一份清单，白废一次前缀缓存。
 * 重叠的工具去重：多选本来就会重叠，这是设计，不是意外。
 *
 * 套件 key 也写入清单；组被删掉或工具改名时，核心按剩余匹配发放，不扩大授权。
 */
function toolsOf(api, card, defs = loadKits(api)) {
  const picked = kitList(card);
  if (picked.includes('all')) return ['*'];
  const out = [...new Set([...picked.flatMap(key => defs[key]?.tools || []), ...picked])];
  if (out.includes('dispatch') || out.includes('subagent_run')) {
    for (const name of ['task_status', 'task_cancel']) if (!out.includes(name)) out.push(name);
  }
  if ((out.includes('dispatch') || out.includes('deliver_result')) && !out.includes('dispatch_inbox')) {
    out.push('dispatch_inbox');
  }
  /**
   * 每个员工**必备**的两样东西 —— 由这里兜住，不靠套件组表配得对不对：
   *
   *   · `remember` / `recall`：每个员工都需要读写自己的经验记录，
   *     因此两个工具始终可用，不依赖可编辑的调度套件配置。
   *   · `subagent_run`：员工的主战场已转移到子代理 —— 他得能把自己手上的一件活
   *     拆成几件并发做（**经理不给**，他的活是挑人 + 转发，给了只会让他自己埋头干）。
   */
  for (const name of ['remember', 'recall']) if (!out.includes(name)) out.push(name);
  if (String(card && card.role) !== 'manager' && !out.includes('subagent_run')) out.push('subagent_run');
  if (out.length > 40) {
    for (const name of ['tool_catalog', 'tool_find']) if (!out.includes(name)) out.push(name);
  }
  return out;
}

function normCard(raw, fallbackId) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    id: String(c.id || fallbackId || '').trim(),
    name: String(c.name || '').trim(),
    dept: String(c.dept || '').trim(),
    role: c.role === 'manager' ? 'manager' : 'member',
    avatar: typeof c.avatar === 'string' ? c.avatar : '',
    intro: String(c.intro || ''),
    skills: Array.isArray(c.skills) ? c.skills.map((s) => String(s).trim()).filter(Boolean) : [],
    strength: String(c.strength || ''),
    /** 固定模型：`provider::model`。空 = 还没指定，这个人开不了工 */
    model: String(c.model || '').trim(),
    /**
     * 工具套件组（见 dispatch.kits.json 那张表）。**可以勾多个，一个不勾 = 按岗位推一个**。
     * 老的单值 kit 就地升成数组，老卡不用手改；存的时候去重。
     * 认不出来的 key **留着不删**（也许那张表只是暂时被改坏了），算清单时自然忽略它。
     */
    kits: (Array.isArray(c.kits) ? c.kits : c.kit ? [c.kit] : [])
      .map((k) => String(k).trim())
      .filter((k, i, a) => k && a.indexOf(k) === i)
      .slice(0, 16),
    /**
     * 员工自己**申请**、还没生效的工具组。空 = 没有待生效的。
     *
     * 为什么不申请当场生效（这是整套设计的要害）：面板的工具表一变，请求前缀缓存
     * **全废**，那一轮按全价重算整个前缀 —— 省下的字节还不够赔。所以申请只登记在这儿，
     * 等"缓存本来就要重建"的那一刻才并进 kits 生效，见 applyPending。
     */
    pendingKits: (Array.isArray(c.pendingKits) ? c.pendingKits : [])
      .map((k) => String(k).trim())
      .filter((k, i, a) => k && a.indexOf(k) === i)
      .slice(0, 16),
    /** 专属提示词（核心的通用提示词由 chat-core 另外叠在最前面） */
    prompt: String(c.prompt || ''),
    /** 他那块面板的 id —— 名字改了也不影响认人 */
    panel: String(c.panel || '').trim(),
    history: Array.isArray(c.history)
      ? c.history.slice(-HIST_MAX).map((h) => ({
          at: Number((h && h.at) || 0),
          task: String((h && h.task) || ''),
          note: String((h && h.note) || ''),
        }))
      : [],
    /**
     * 学会的工作流 —— **跑通一条存一条**：能力是学出来的，不是天生的。
     * learned 是经历（带日期）；同时把名字补进 skills，派单和经理挑人就直接命中。
     * 专属：存进他那张卡，别人没有；给别人用走 copySkill（调度中心的「复制给…」）。
     */
    learned: Array.isArray(c.learned)
      ? c.learned
          .slice(-LEARN_MAX)
          .map((l) => ({
            name: String((l && l.name) || '').trim().slice(0, 80),
            how: String((l && l.how) || ''),
            at: Number((l && l.at) || 0),
          }))
          .filter((l) => l.name)
      : [],
  };
}

/**
 * 技能根（工作区）—— 核心 skills.ts 扫的第一个根。
 * 写进这里当轮就能 use_skill 取到，换面板、换会话也还在。
 */
const SKILLS = '.ensoul/skills';
const skillsDir = (api) => api.dataPath(SKILLS);

/** 目录名：只挡路径非法字符，中文原样留着（NTFS/APFS 都好好的，人看着也好找） */
function slugOf(name) {
  return String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, 60);
}

/** 读一份 SKILL.md 的 name（只认 frontmatter 里那一行；读不到就返回空串） */
function skillNameOf(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!m) return '';
    for (const line of m[1].split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0 && line.slice(0, i).trim() === 'name') {
        return line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      }
    }
  } catch {
    /* 读不出来就当没这个名字 */
  }
  return '';
}

/**
 * 把一条工作流写成**真技能**：<工作区>/.ensoul/skills/<目录>/SKILL.md
 *
 * 为什么要落成 SKILL.md、而不是只在角色卡里记一行：
 *   卡里的 learned 只保存名字和一段 how。技能清单和 use_skill 读取技能根目录下的
 *   SKILL.md，落盘后其他面板和会话才能使用该技能。
 *
 * 同名覆盖：认 frontmatter 的 name，不认目录名 —— 目录可能是 -2、-3，
 * 技能还是那一个。
 */
function writeSkill(api, want) {
  const name = String((want && want.name) || '').trim().slice(0, 80);
  if (!name) return null;
  const how = String((want && want.how) || '').trim();
  const when = String((want && want.when) || '').trim();
  const firstLine = (String(how).split(/\r?\n/).find((l) => l.trim()) || '').trim();
  const desc = String((want && want.description) || '').trim() || firstLine || name;
  const root = skillsDir(api);

  // 同名先找（认 frontmatter）
  let dir = '';
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const file = path.join(root, e.name, 'SKILL.md');
      if (skillNameOf(file) === name) { dir = path.join(root, e.name); break; }
    }
  } catch {
    /* 目录还不存在：下面会建 */
  }
  if (!dir) {
    const slug = slugOf(name) || `skill-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
    const base = path.join(root, slug);
    dir = base;
    let n = 2;
    while (fs.existsSync(path.join(dir, 'SKILL.md'))) { dir = `${base}-${n}`; n += 1; }
  }

  // 一起带上的脚本：拷进 scripts/，技能里只写相对路径 —— 技能目录要能整个搬走
  const copied = [];
  const missing = [];
  const files = Array.isArray(want && want.files) ? want.files.map(String).filter(Boolean) : [];
  if (files.length) {
    const scriptsDir = path.join(dir, 'scripts');
    for (const raw of files) {
      const abs = path.isAbsolute(raw) ? raw : path.join(api.workspace || '.', raw);
      try {
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { missing.push(raw); continue; }
        fs.mkdirSync(scriptsDir, { recursive: true });
        const base = path.basename(abs);
        fs.copyFileSync(abs, path.join(scriptsDir, base));
        if (!copied.includes(base)) copied.push(base);
      } catch {
        missing.push(raw);
      }
    }
  }

  const lines = [
    '---',
    `name: ${name}`,
    `description: ${desc.slice(0, 300).replace(/\r?\n/g, ' ')}`,
    ...(when ? [`whenToUse: ${when.slice(0, 200).replace(/\r?\n/g, ' ')}`] : []),
    '---',
    '',
    how || '（步骤还没写 —— 下次跑通之后补上）',
  ];
  if (copied.length) {
    lines.push('', '## 一起带上的脚本', ...copied.map((c) => `- scripts/${c}`));
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n') + '\n', 'utf8');
  return { name, dir, file: path.join(dir, 'SKILL.md'), copied, missing };
}

/**
 * 技能库的根 —— 核心扫的就是这根（见 src/main/skills.ts 的 skillRoots，rank 10）。
 *
 * 为什么写到这里而不是卡里：**卡里的 learned 不是技能**。核心的技能清单只认
 * `<根>/<名>/SKILL.md`（或根上的 `<名>.md`），它一个字节都不读角色卡 ——
 * 所以从前“存成技能”实际只存了一条流水账：use_skill 取不到、清单里不出现、
 * 换块面板就看不见。写到这根下面，下一轮它就在清单里了（scanSkills 每次现扫盘）。
 */
const SKILLS_REL = '.ensoul/skills';

/** 工作流名 → 目录名。只留安全字符，不空、不撞号（同一个名覆盖同一份，幂等） */
function skillSlug(name) {
  const raw = String(name || '').trim();
  const ascii = raw
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii || `skill-${Date.now().toString(36)}`;
}

/** frontmatter 里的值不能带换行（一行一个键），折成一行 */
const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * 把一份工作流写成技能：`.ensoul/skills/<slug>/SKILL.md`。
 *
 * 写成`目录 + SKILL.md`而不是根上的扁平 `.md`：这样能把脚本、示例一起摆进同一个
 * 目录（`scripts/`），而“这个技能带着能直接跑的东西”正是复用的关键 ——
 * 只写一段文字说明的话，下一个人还是得从头再写一遍。
 *
 * 返回 { file, dir }；写不进去就该报错给模型（它得知道没写上），不静默。
 */
function writeSkillFile(api, name, how, files) {
  const root = path.join(api.workspace || '.', SKILLS_REL);
  const slug = skillSlug(name);
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  // 带上的脚本 / 示例：拷进 scripts/，正文里给出相对路径与跑法
  const copied = [];
  for (const f of (Array.isArray(files) ? files : []).slice(0, 8)) {
    const rel = String(f || '').trim();
    if (!rel) continue;
    const abs = path.isAbsolute(rel) ? rel : path.join(api.workspace || '.', rel);
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const to = path.join(dir, 'scripts', path.basename(abs));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(abs, to);
      copied.push({ from: rel, at: `scripts/${path.basename(abs)}` });
    } catch {
      /* 拷不动就跳过 —— 技能本体还是要写 */
    }
  }
  const body = String(how || '').trim();
  const when = oneLine(body.split(/\r?\n/)[0], 120) || '需要复用这条工作流时';
  const desc = oneLine(body, 240) || String(name || '').trim();
  const lines = [
    '---',
    `name: ${slug}`,
    `description: ${desc}`,
    `whenToUse: ${when}`,
    '---',
    '',
    `# ${String(name || slug).trim()}`,
    '',
    body || '（没写步骤要点 —— 下次重新跑一遍并把它补全）',
  ];
  if (copied.length) {
    lines.push('', '## 随带脚本', '', '下面这些已经拷进本技能目录，直接用就行，不要重新写一份：');
    for (const c of copied) lines.push(`- \`${c.at}\` ← 原 \`${c.from}\``);
  }
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return { file, dir, copied };
}

function readCard(api, id) {
  try {
    const c = normCard(JSON.parse(fs.readFileSync(agentFile(api, id), 'utf8')), id);
    // 绝对地址一律收成相对路径（老卡、面板回传的 file:// 都在这道被收干净）
    return { ...c, avatar: relAvatar(api, c.avatar) };
  } catch {
    return null;
  }
}

function writeCard(api, card) {
  const c = normCard(card, card && card.id);
  // 面板回传的 avatar 是**看板里的值**（avaUrl 算好的 file://）—— 落盘前收成相对路径
  c.avatar = relAvatar(api, c.avatar);
  /**
   * **兜底那一道**：谁把 data URL 塞进来（面板点头像换图、老卡、别的插件），
   * 都在写盘前当场落成文件、字段换成路径。这样"卡里内联着头像"从此不可能发生，
   * 也就不会再顺着快照把面板撑空。
   */
  if (c.avatar && c.avatar.startsWith('data:')) {
    if (c.avatar.length > AVATAR_MAX) {
      api.log(`[dispatch] ${c.name || c.id} 的头像 ${Math.round(c.avatar.length / 1024)}KB 超过上限，丢弃`);
      c.avatar = '';
    } else {
      const rel = landAvatar(api, c.id, c.avatar);
      if (!rel) api.log(`[dispatch] ${c.name || c.id} 的头像落盘失败，字段清空`);
      c.avatar = rel;
    }
  } else if (c.avatar && c.avatar.length > AVATAR_MAX) {
    // 路径不该有这么长 —— 真这么长说明这个字段被塞了别的东西
    c.avatar = '';
  }
  fs.mkdirSync(agentsDir(api), { recursive: true });
  fs.writeFileSync(agentFile(api, c.id), JSON.stringify(c, null, 2), 'utf8');
  return c;
}

function dropCard(api, id) {
  try {
    fs.unlinkSync(agentFile(api, id));
  } catch {
    /* 本来就不在就算了 */
  }
  // 人走了，他的头像文件也跟着走 —— 留着只会在 avatars/ 里攒无名文件
  dropAvatars(api, id);
}

// ─────────────────────────────── 员工"地下开工"登记表（谁开的那一块是谁在干）
//
// 派单改成"一次一开"之后，一个员工同时可以有好几枚在跑，而每一枚都是一块**隐藏的
// 派生面板**（derivedFrom = 派单它的那块面板，关掉不留档）。这些面板的标题是"人名 · 任务名"，
// 靠标题认人一旦同时开两枚就认岔 —— 所以**另立一张登记表**：panelId → 是谁。
//
// 它也是 remember / recall 认人的第二条路：子代理那块面板上 ctx.panelId 是**它自己**，
// 卡上的 panel 字段（常驻工作面的 id）跟它毫无关系。不查这张表，员工在自己分身的
// 面板上连"我是谁"都答不上来（经验会记到一个没有名字的人头上）。
// 同样的道理适用于 harvestSettled：认承办人时先查这张表，再退回令牌 / 标题。

const SPAWNS_FILE = '.ensoul/state/dispatch.spawns.json';
const SPAWN_MAX = 800;

/**
 * 开工登记表的读缓存。
 *
 * 为什么要有：`whoOfPanel` 每轮每块面板都会被问好几次（认经理、认令牌持有人、收工记账），
 * 每次都 JSON.parse 一遍就是白花 —— 这张表只在"又开出一枚工位"时才变，
 * 而它一变 mtime/size 必然变。所以按 (mtime,size) 缓存，跟 kitsCache 同一把尺子。
 */
let spawnsCache = { sig: '', map: null };

function readSpawns(api) {
  const file = api.dataPath(SPAWNS_FILE);
  let sig = 'none';
  try {
    const st = fs.statSync(file);
    sig = `${st.mtimeMs}:${st.size}`;
  } catch {
    return {};
  }
  if (spawnsCache.sig === sig && spawnsCache.map) return spawnsCache.map;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const map = j && typeof j === 'object' && j.panels && typeof j.panels === 'object' ? j.panels : {};
    spawnsCache = { sig, map };
    return map;
  } catch {
    return {};
  }
}

function writeSpawns(api, panels) {
  const keys = Object.keys(panels);
  const keep = {};
  for (const k of keys.slice(-SPAWN_MAX)) keep[k] = panels[k];
  try {
    const file = api.dataPath(SPAWNS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ panels: keep }, null, 2), 'utf8');
    // 缓存这次写之后必然对不上 —— 直接作废，下一读现读盘
    spawnsCache = { sig: '', map: null };
  } catch (e) {
    api.log(`[dispatch] 开工登记表写不进去：${String((e && e.message) || e)}`);
  }
}

function noteSpawn(api, panelId, card, taskId) {
  const pid = String(panelId || '');
  if (!pid || !card) return;
  // 复用手里的那份：**别在这种每轮都会调的地方重读一遍盘**
  const all = readSpawns(api);
  const prev = all[pid] || {};
  all[pid] = { ...prev, empId: card.id, name: card.name, taskId: String(taskId || prev.taskId || ''), at: Date.now() };
  writeSpawns(api, all);
}

/**
 * 收拾用完的地下工位。
 *
 * 派单改成一枚一次之后，每件活都会留下一块隐藏面板（`open` 在表里、不进布局）。
 * 不收拾的话，一个人干十件活就在 workspace.json 里攒十块 —— 一两百轮之后
 * 那个文件会大得拖慢每次启动的全量读写。
 *
 * 规矩：**只收已经收工且放了够久的**（SETTLE_KEEP 之内留着，用户想看还能从
 * 任务列表里点开）；还在跑的一律不碰 —— 关掉一块正在跑的面板就是把活掐了。
 * 派生面板关掉**不留档**（shared/types 的 isDerivedPanel），所以这一步不会产生归档垃圾。
 */
const SETTLE_KEEP = 30 * 60 * 1000;

/** 临时子代理的清理由显式生命周期事件负责。 */
const REAP_SPAWNS = false;

function reapSpawns(api, tasks) {
  if (!REAP_SPAWNS) return;
  const spawns = readSpawns(api);
  const inbox = readInbox(api);
  const now = Date.now();
  const keep = {};
  let closed = 0;
  for (const [pid, rec] of Object.entries(spawns)) {
    const live = (api.panels() || []).some((p) => String(p.id) === pid);
    if (!live) continue; // 已经被用户关掉了：登记表里那条留着，只是不再收它
    const task = rec && rec.taskId ? tasks.find((x) => x.id === rec.taskId) : null;
    const settled = task && ['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status);
    const ended = Number((task && (task.endedAt || task.updatedAt)) || 0);
    if (!settled || !ended || now - ended < SETTLE_KEEP) { keep[pid] = rec; continue; }
    /**
     * **手上还压着没交的令牌就别收**。
     *
     * 令牌交付、打回重做都按 holder 面板认人（deliver_result / rejectTicket 都提交到那一块）；
     * 把一块"活干完了但东西还没交回来"的面板收掉，那条令牌就成了没人认的孤儿 ——
     * 而且不会报错，只会静悄悄地卡在那儿。所以收之前先看收件箱里这个持有人在不在。
     */
    const holding = inbox.some((tk) => String(tk.holder) === pid && tk.status === 'pending');
    if (holding) { keep[pid] = rec; continue; }
    try {
      api.closePanel(pid);
      closed += 1;
    } catch {
      keep[pid] = rec;
    }
  }
  if (closed) {
    writeSpawns(api, keep);
    api.log(`[dispatch] 收掉 ${closed} 枚用完的地下工位`);
  }
}

/** 任务落定之后把 taskId 补回登记表 —— 收拾工位、认「这块面板在干哪件活」都靠它 */
function attachTask(api, panelId, taskId) {
  const pid = String(panelId || '');
  const tid = String(taskId || '');
  if (!pid || !tid) return;
  const all = readSpawns(api);
  if (!all[pid]) return;
  all[pid] = { ...all[pid], taskId: tid };
  writeSpawns(api, all);
}

/**
 * 这块面板是谁在干 —— **两张表都查**，缺一张就会认错人：
 *   ① 地下开工登记表（派单开出来的派生面板、员工自己派的分身）；
 *   ② 常驻工作面（用户偶尔单独叫他跑一遍流程时开的那块，卡上记着 id、标题是他的名字）。
 * 查不到就是没人（普通对话面板）。
 *
 * `cards` 可以传进来复用：收工记账要一口气认几十个任务，每个都重读一遍员工目录
 * 就是几十次 readdir + JSON.parse（每次跳表都做一遍，白花）。
 */
function whoOfPanel(api, panelId, cards) {
  const pid = String(panelId || '');
  if (!pid) return null;
  const list = cards || allCards(api);
  const spawn = readSpawns(api)[pid];
  if (spawn && spawn.name) {
    const byId = spawn.empId ? list.find((c) => c.id === spawn.empId) : null;
    if (byId) return byId;
    const byName = list.find((c) => c.name === spawn.name);
    if (byName) return byName;
  }
  return list.find((c) => String(c.panel || '') === pid) || null;
}

/**
 * 这张卡名下的**全部能干活的工位** —— 常驻工作面 + 派单开出来的一次性地下工位。
 *
 * 从前只有 `panelOf`（挑一块），因为一个员工只有一块面板。派单改成一枚一次之后，
 * 同一个人可以同时有好几块：套件组申请生效、工具清单对齐都必须**逐块**写，
 * 只写一块，其余几块照旧拿着旧工具表（员工会以为自己申请到了、其实那几块没有）。
 */
function panelsOf(api, card) {
  const all = api.panels() || [];
  const spawns = readSpawns(api);
  const byName = String((card && card.name) || '');
  const cardPanel = String((card && card.panel) || '');
  return all.filter((p) => {
    if (String(p.id) === cardPanel) return true;
    if (byName && String(p.title || '') === byName) return true;
    const reg = spawns[String(p.id)];
    return !!reg && (reg.empId === (card && card.id) || (byName && reg.name === byName));
  });
}

/** 全部员工卡：读目录就是真相（名册那条索引只记结构，谁真存在看这儿） */
function allCards(api) {
  let files = [];
  try {
    files = fs.readdirSync(agentsDir(api)).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const c = readCard(api, f.replace(/\.json$/, ''));
    if (c && c.id && c.name) out.push(c);
  }
  return out;
}

// ──────────────────────────────────── 总提示词：分段存、调度中心合成
//
// 一个员工最终收到的提示词 = 公司基础提示词 + 公司简介 + 部门简介 + 部门提示词
//                            + 本人简介 + 职位提示词。
// 六段**分开存、只在这儿合成**，员工面板里永远只有合成结果（spec.systemPrompt）。
//   公司简介/基础提示词  每公司一份  .ensoul/state/companies/<公司id>.json
//   部门简介/提示词      每部门一份  .ensoul/state/depts/<公司id>__<部门名>.json
//   简介/职位提示词      每人一份    .ensoul/state/agents/<id>.json（角色卡上本来就有的字段）
// 名册（dispatch.json）仍然只是花名册：公司和部门的**名字与结构**在里面，一个提示词都不进。
// 部门文件名包含公司 ID，允许不同公司使用相同部门名。

const BASE_FILE = '.ensoul/state/dispatch.base.json'; // 旧的全局基础提示词：只作新公司的出厂默认值
const DEPTS_DIR = '.ensoul/state/depts';
const COS_DIR = '.ensoul/state/companies';

const coFile = (api, id) => api.dataPath(path.join(COS_DIR, `${String(id || '').trim()}.json`));

/** 公司的文字内容（简介 + 基础提示词）。文件不在就现出厂的：接旧全局那份，没有就 DEFAULT_BASE */
function readCoFile(api, id) {
  try {
    const j = JSON.parse(fs.readFileSync(coFile(api, id), 'utf8'));
    return { intro: String((j && j.intro) || ''), base: String((j && j.base) || '') };
  } catch {
    return { intro: '', base: '' };
  }
}

function ensureCoFile(api, id) {
  if (fs.existsSync(coFile(api, id))) return;
  fs.mkdirSync(path.dirname(coFile(api, id)), { recursive: true });
  fs.writeFileSync(coFile(api, id), JSON.stringify({ intro: '', base: readBase(api) }), 'utf8');
}

/** 名册里的一条公司（结构）+ 文件里的内容 → 面板/合成要用的完整一份 */
function coText(api, co) {
  const f = readCoFile(api, co.id);
  const base = String(f.base || '').trim() ? f.base : readBase(api);
  return { id: co.id, name: co.name, intro: f.intro, base };
}

/** 基础提示词的出厂值 —— 只留干活必需的，没有一句"怎么改面板 / 怎么改这个软件" */
const DEFAULT_BASE = [
  t('按岗位职责完成任务。提问直接回答；需要执行时使用本轮授权的工具，以成功回执或实际产物为准。'),
  t('优先满足用户指定的输出格式，只要求一个值时直接交付该值。其余任务先给结果，按需补充依据或具体缺口。'),
].join('\n');

function readBase(api) {
  try {
    const j = JSON.parse(fs.readFileSync(api.dataPath(BASE_FILE), 'utf8'));
    const t = String((j && j.base) || '');
    return t.trim() ? t : DEFAULT_BASE;
  } catch {
    return DEFAULT_BASE;
  }
}

function writeBase(api, text) {
  const t = String(text || '').trim();
  fs.writeFileSync(api.dataPath(BASE_FILE), JSON.stringify({ base: t || DEFAULT_BASE }), 'utf8');
}

/** 部门档案使用公司 ID 和部门名组成文件名。 */
function deptFile(api, coId, name) {
  return api.dataPath(path.join(DEPTS_DIR, `${String(coId || '')}__${String(name || '').trim()}.json`));
}

function readDept(api, coId, name) {
  const legacy = api.dataPath(path.join(DEPTS_DIR, `${String(name || '').trim()}.json`));
  const file = fs.existsSync(deptFile(api, coId, name)) ? deptFile(api, coId, name) : legacy;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { intro: String((j && j.intro) || ''), prompt: String((j && j.prompt) || '') };
  } catch {
    return { intro: '', prompt: '' };
  }
}

function writeDept(api, coId, name, data) {
  const file = deptFile(api, coId, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ name: String(name || '').trim(), intro: String((data && data.intro) || ''), prompt: String((data && data.prompt) || '') }), 'utf8');
}

/** 按主部门继承公司和部门规则。经理只继承公司规则，兼职不改变原岗位。 */
function composePrompt(api, card) {
  const reg = readRegSafe(api);
  const primary = reg.depts.find(d => d.name === card.dept);
  const company = primary && reg.companies.find(c => c.id === primary.company);
  const co = company && coText(api, company);
  const dept = readDept(api, primary?.company || '', card.dept);
  const hasRoleRules = (card.role !== 'manager' && !!dept.prompt.trim()) || !!card.prompt?.trim();
  const parts = [
    hasRoleRules ? t('【执行规则】先看公司层，未规定的细节查部门层，仍未规定才查员工层。每项取第一条明确规定它的规则。按最终格式直接交付，只要求一个值就只输出该值。') : '',
    '【公司规则】' + (co ? co.base : readBase(api)).trim(),
  ];
  if (card.role !== 'manager' && dept.prompt.trim()) parts.push('【部门规则】' + dept.prompt.trim());
  if (card.prompt?.trim()) parts.push('【员工规则】' + card.prompt.trim());

  parts.push('【姓名】' + card.name);
  if (card.role === 'manager' && !card.prompt?.trim()) parts.push(t('按职责派给部门成员，检查回执后交付。'));
  const intro = [card.intro?.trim()];
  if (card.skills.length) intro.push('擅长：' + card.skills.join('、'));
  const learned = (card.learned || []).map(l => l.name).filter(Boolean);
  if (learned.length) intro.push('已学会：' + learned.join('、'));
  if (intro.some(Boolean)) parts.push('【简介】' + intro.filter(Boolean).join('\n'));
  if (co?.name) parts.push('【隶属公司】' + co.name + (co.intro.trim() ? '\n' + co.intro.trim() : ''));
  parts.push('【主部门】' + card.dept + (dept.intro.trim() ? '\n' + dept.intro.trim() : ''));
  return parts.filter(Boolean).join('\n\n');
}

/**
 * 合成结果落到这个人自己的面板上（改哪一段都调它，改完全组一起同步）
 * 缓存纪律保护：
 *   - 会话未开始（无 chat 记录）：直接写入 systemPrompt；
 *   - 热会话活跃中：systemPrompt 纹丝不动，将改动记为 promptState.pendingDeltas，
 *     在下一轮单次增量通知给模型，并在下一次压缩（热压/冷压/手动压）时收敛固化进基底。
 */
function syncPrompt(api, card) {
  if (!card || typeof api.patchPanel !== 'function') return;
  const panels = panelsOf(api, card).filter(p => p.id === card.panel || (p.lockedModel && p.noWorkspacePrompt));
  if (!panels.length) return;
  const composed = composePrompt(api, card);
  for (const p of panels) {
    const base = p.promptState?.activeBase ?? p.spec?.systemPrompt ?? '';
    const effective = p.promptState?.pendingDeltas?.at(-1)?.text ?? base;
    if (composed === effective) continue;
    const warm = base && p.chat?.some(m => m && m.role !== 'tool' && !machineOf(m));
    if (!warm) {
      api.patchPanel(p.id, {
        spec: { systemPrompt: composed },
        promptState: { activeBase: composed, pendingDeltas: [] },
      });
      continue;
    }
    const pendingDeltas = composed === base ? [] : [{
      id: newId(), title: card.name + t(' 规则更新'), text: composed,
      createdAt: Date.now(), appliedOnce: false,
    }];
    api.patchPanel(p.id, { promptState: { activeBase: base, pendingDeltas } });
  }
}

function syncDept(api, deptName) {
  const d = readRegSafe(api).depts.find((x) => x.name === deptName);
  if (!d) return;
  for (const id of [d.manager, ...d.members].filter(Boolean)) syncPrompt(api, cardById(api, id));
}

/** 整家公司重算（改公司名/简介/基础提示词之后） */
function syncCompany(api, coId) {
  const reg = readRegSafe(api);
  for (const d of reg.depts.filter((x) => x.company === coId)) {
    for (const id of [d.manager, ...d.members].filter(Boolean)) syncPrompt(api, cardById(api, id));
  }
}

// ────────────────────────────────────────────────────── 名册（只记结构）

function regPath(api) {
  return api.dataPath(REG);
}

/**
 * 名册 = 公司（id+名）→ 部门（名 + 挂在哪家公司 + 经理/成员 id）。
 * **只记结构**：公司的简介与基础提示词在 companies/ 下的文件里，一个提示词都不在这儿。
 * **旧格式要能读**：以前这里是 `{depts:[...]}`（没有公司层）或更早的 `{title, skills}`
 * 对象数组 —— 前者由 migrate 补出一家公司，后者会当场升成员工卡，所以读到旧形状不能报错。
 */
function readReg(api) {
  let depts = [];
  let companies = [];
  try {
    const d = JSON.parse(fs.readFileSync(regPath(api), 'utf8'));
    depts = Array.isArray(d && d.depts) ? d.depts : [];
    companies = Array.isArray(d && d.companies) ? d.companies : [];
  } catch {
    return { companies: [], depts: [] };
  }
  return {
    companies: companies
      .map((c, i) => ({ id: String((c && c.id) || '').trim() || `co-${i + 1}`, name: String((c && c.name) || '').trim() || t('公司') }))
      .filter((c) => c.id),
    depts: depts
    .map((x) => {
      const old = x && x.manager && typeof x.manager === 'object' && !Array.isArray(x.manager) ? x.manager : null;
      return {
        name: String((x && x.name) || '').trim(),
        /** 经理：新格式是 id 字符串；旧的 `{title}` 先原样留着，交给 migrate 处理 */
        manager: typeof (x && x.manager) === 'string' ? x.manager : '',
        managerTitle: old ? String(old.title || '') : '',
        members: Array.isArray(x && x.members)
          ? x.members.map((m) => (typeof m === 'string' ? m : String((m && m.title) || ''))).filter(Boolean)
          : [],
        /** 旧的成员是对象 —— 带着 title/skills，migrate 要照它建卡 */
        oldMembers: Array.isArray(x && x.members) ? x.members.filter((m) => m && typeof m === 'object') : [],
        /** 挂在哪家公司；旧名册没有这一层，migrate 补 */
        company: String((x && x.company) || '').trim(),
      };
    })
    .filter((d) => d.name),
  };
}

/** 写名册：**只覆盖 depts**，公司层原样留着 —— 各处只改部门时不用带着公司一起传 */
function saveReg(api, depts) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(regPath(api), 'utf8')) || {};
  } catch {
    raw = {};
  }
  const body = {
    ...raw,
    at: Date.now(),
    depts: depts.map((d) => ({
      name: d.name,
      company: d.company || '',
      manager: d.manager || '',
      members: d.members || [],
    })),
  };
  fs.mkdirSync(path.dirname(regPath(api)), { recursive: true });
  fs.writeFileSync(regPath(api), JSON.stringify(body, null, 2), 'utf8');
}

/** 写公司层：同理，只覆盖 companies，部门原样留着 */
function saveCos(api, companies) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(regPath(api), 'utf8')) || {};
  } catch {
    raw = {};
  }
  const body = {
    ...raw,
    at: Date.now(),
    companies: companies.map((c) => ({ id: c.id, name: c.name })),
  };
  fs.mkdirSync(path.dirname(regPath(api)), { recursive: true });
  fs.writeFileSync(regPath(api), JSON.stringify(body, null, 2), 'utf8');
}

function readRegSafe(api) {
  try {
    return readReg(api);
  } catch {
    return { companies: [], depts: [] };
  }
}

/**
 * 旧名册 → 员工卡。读到旧形状（`{title, skills}`）就就地升一次：
 * 一个人一张卡，技能搬进卡里，名册换成 id。
 * 只在真读到旧形状时才动，升级完写回 —— 幂等，跑一百遍结果一样。
 */
function migrate(api) {
  const reg = readRegSafe(api);
  const depts = reg.depts;
  let companies = reg.companies;
  let touched = false;

  // 公司层：旧名册没有 companies → 建一家「公司」，把现有部门全挂上去
  if (!companies.length) {
    const id = `co-${Date.now().toString(36)}`;
    companies = [{ id, name: t('公司') }];
    for (const d of depts) d.company = id;
    saveCos(api, companies);
    if (depts.length) saveReg(api, depts);
  }
  for (const c of companies) ensureCoFile(api, c.id);
  for (const d of depts) {
    if (!d.company || !companies.some((c) => c.id === d.company)) {
      d.company = companies[0].id;
      touched = true;
    }
  }

  for (const d of depts) {
    // 旧经理：`{title}` → 一张 manager 卡
    if (!d.manager && d.managerTitle) {
      const card = writeCard(api, {
        id: newId(),
        name: d.managerTitle,
        dept: d.name,
        role: 'manager',
        intro: `${d.name}的部门经理`,
        prompt: '',
      });
      d.manager = card.id;
      touched = true;
    } else if (d.manager && !readCard(api, d.manager)) {
      d.manager = '';
      touched = true;
    }

    // 旧成员：对象 → 各自的卡
    if (d.oldMembers && d.oldMembers.length) {
      for (const m of d.oldMembers) {
        const title = String((m && m.title) || '').trim();
        if (!title) continue;
        const card = writeCard(api, {
          id: newId(),
          name: title,
          dept: d.name,
          role: 'member',
          skills: Array.isArray(m && m.skills) ? m.skills : [],
        });
        d.members.push(card.id);
        touched = true;
      }
    }

    // 名册里的 id 必须真有一张卡，不然就是死键
    const alive = d.members.filter((id) => !!readCard(api, id));
    if (alive.length !== d.members.length) {
      d.members = alive;
      touched = true;
    }
  }

  /**
   * 内联头像一次性搬到磁盘（幂等，跑一百遍结果一样）：
   * data URL → `.ensoul/state/avatars/<id>.<ext>`，卡上换成相对路径、内联数据不留。
   * 放在迁移里而不是每次读卡时判 —— 这是**一次性的历史包袱**，不该每轮都付一遍判断钱。
   */
  for (const c of allCards(api)) {
    if (!String(c.avatar || '').startsWith('data:')) continue;
    const rel = landAvatar(api, c.id, c.avatar);
    writeCard(api, { ...c, avatar: rel || '' });
    api.log(`[dispatch] ${c.name} 的内联头像已落盘：${rel || '（写不出去，字段清空）'}`);
    touched = true;
  }

  if (touched) saveReg(api, depts);
  return readRegSafe(api);
}

/** 部门 → 它挂在哪家公司（名册里按部门名找，认不到就返回第一家公司兜底） */
function coOfDept(reg, deptName) {
  const d = reg.depts.find((x) => x.name === deptName);
  if (d) return reg.companies.find((c) => c.id === d.company) || reg.companies[0] || null;
  return reg.companies[0] || null;
}

// ────────────────────────────────────────────────────────── 认人 / 找面板

/**
 * 认"他的工作面是哪一块" —— **和 plugins/eschat 的 homesOf 是同一条规矩**（改一处就得改两处）。
 *
 * 一个人的面板常常不止一块：派单开过一块、eschat 开过一块、手上还留着更早的几块。
 * 原来这里只认"卡上记的 id"，那个 id 一过时就按标题抓**第一块**同名面板 —— 于是
 * 派出去的活落在 A 块、用户在 eschat 里看的是 B 块（我们被坑过一次：卡上指着 9/25 那块，
 * 9/26 开的那块才真在干活；还有一次抓到了同名但早就不用的空块）。
 *
 * 所以按面板自己的"热度"挑：① 真是员工工作面 ② 最近说过话 ③ 说得多
 * ④ 都没说过话时，才回到卡上记的 id，再不行看谁最后动过。
 */
/** 机器铺垫（refs 工具与技能清单 / ctx 面板上下文 / silent 状态变更）—— 不是人说的话 */
function machineOf(m) {
  return !!m && (m.silent || m.refs || m.ctx);
}

function heatOf(chat) {
  let last = 0;
  let n = 0;
  for (const m of Array.isArray(chat) ? chat : []) {
    // 机器铺垫不算"说过话"：每轮都给每块面板塞两条，谁都有 ——
    // 算进去等于给所有面板加同一个底数，而"最近说过话"比的就是差值。
    if (!m || m.role === 'tool' || machineOf(m)) continue;
    if (!(typeof m.content === 'string' && m.content.trim())) continue;
    n++;
    const t = Number((m.createdAt || m.at) || 0);
    if (t > last) last = t;
  }
  return [last, n];
}

function panelOf(api, card) {
  const all = api.panels() || [];
  const want = String((card && card.name) || '');
  const cardId = String((card && card.panel) || '');
  const mine = all.filter((p) => String(p.title || '') === want || String(p.id) === cardId);
  if (!mine.length) return null;
  const key = (p) => [
    p.lockedModel === true && p.noWorkspacePrompt === true ? 1 : 0,
    ...heatOf(p.chat),
    String(p.id) === cardId ? 1 : 0,
    Number(p.updatedAt || 0),
  ];
  return mine.reduce((best, p) => {
    const a = key(p);
    const b = key(best);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? p : best;
    }
    return best;
  });
}

/** 把一份对话抄下来 —— 灌进新面板时不能共用同一个数组（改一处两边都变） */
function chatCopy(chat) {
  try {
    return JSON.parse(JSON.stringify(Array.isArray(chat) ? chat : []));
  } catch (e) {
    return [];
  }
}

/**

 * 一份**睡太久**的对话被开回来 → 把工作面清空。
 *
 * 恢复面板时会带回原对话。清空过期的上下文，让后续派单从新会话开始。
 * 只动这一组字段（与 histconv 的 `/new` 完全同一组），**不碰 histconv 的账**：
 * 那几段一条不少地留在左边抽屉里，员工这一轮该有的【接续锚点】照旧由那边给。
 */
function clearStaleWork(api, p, name) {
  if (!p || typeof api.patchPanel !== 'function') return false;
  const now = Date.now();
  try {
    api.patchPanel(String(p.id), {
      chat: [],
      compact: undefined,
      createdAt: now,
      updatedAt: now,
      newSessionAt: now,
    });
    api.log(`「${name}」的工作面睡太久了，按过期处理：工作面清空（旧的在左边抽屉里）`);
    return true;
  } catch (e) {
    api.log(`清空过期工作面失败：${(e && e.message) || e}`);
    return false;
  }
}

/**
 *
 * 这份对话是不是**已经过期**了 —— 最后一次有人说话到现在，超过了 histconv 的会话边界。
 *
 * 为什么要判它：员工睡着（收进收纳区 / 历史会话）时，他的工作面在 histconv 眼里早就
 * 是"到点该翻篇"的状态；可那个 2 秒的扫描只看**活着**的面板，关着的那份它根本看不见。
 * 因此在打开归档面板或复制对话时需要再次检查上下文是否过期。
 * 过期的对话就不接了：那一份仍然在左边抽屉里（inheritHistconv 已经把账继承过来）。
 */
function staleChat(api, chat) {
  try {
    const rows = Array.isArray(chat) ? chat : [];
    let at = 0;
    for (const m of rows) {
      // 机器铺垫不算"有人说过话"：它们每轮自动进来，永远是最新的 ——
      // 把它当"最后有人说话的时间"，一份几天前的死对话会被判成"刚聊过"而复活。
      if (!m || m.role === 'tool' || machineOf(m)) continue;
      const t = Number(m.createdAt) || 0;
      if (t > at) at = t;
    }
    return !!at && Date.now() - at > gapMsOf(api);
  } catch (e) {
    return false; // 判不出来就不拦：宁可接回来，也不能把活卡在这儿
  }
}

/** 会话边界（毫秒）—— 值只声明在 plugins/histconv，这边读同一个键，不另立一份 */
function gapMsOf(api) {
  let min = 0;
  try {
    const all = api.allParams && api.allParams();
    const p = Array.isArray(all) ? all.find((x) => String((x && x.name) || '') === 'histconv') : null;
    min = p && p.values ? Number(p.values.gapMin) || 0 : 0;
  } catch (e) {
    /* 读不到就用兜底 */
  }
  return (min > 0 ? min : 30) * 60000;
}

/**
 * 他名下**睡着的**那份面板（收纳区 / 历史会话）—— 和 plugins/eschat 的 asleep 同一条规矩。
 *
 * 始终先查找该员工的归档面板。能恢复时复用原面板，否则将对话复制到新面板。
 */
function sleepingOf(api, card) {
  try {
    const el = require('electron');
    const base = el && el.app ? el.app.getPath('userData') : '';
    if (!base) return null;
    const name = String((card && card.name) || '');
    const cardId = String((card && card.panel) || '');
    const out = [];
    for (const [where, dir] of [['stow', 'components'], ['closed', 'closed']]) {
      let names = [];
      try {
        names = fs.readdirSync(path.join(base, dir));
      } catch (e) {
        continue; // 目录还没建过 —— 正常
      }
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        let p = null;
        try {
          p = JSON.parse(fs.readFileSync(path.join(base, dir, n), 'utf8'));
        } catch (e) {
          continue;
        }
        const id = String((p && p.id) || n.slice(0, -'.json'.length));
        if (String((p && p.title) || '') !== name && id !== cardId) continue;
        out.push({ id, where, chat: (p && p.chat) || [], key: [
          p && p.lockedModel === true && p.noWorkspacePrompt === true ? 1 : 0,
          ...heatOf(p && p.chat),
          id === cardId ? 1 : 0,
        ] });
      }
    }
    if (!out.length) return null;
    return out.reduce((best, x) => {
      for (let i = 0; i < x.key.length; i++) {
        if (x.key[i] !== best.key[i]) return x.key[i] > best.key[i] ? x : best;
      }
      return best;
    });
  } catch (e) {
    return null;
  }
}

/**
 * 开一块**他的工作面** —— 员工面板的唯一出处：派单要用的、面板上「叫到岗」要用的，都走这里。
 *
 * hidden = 后台工作面（收得到消息、干得了活，但不占用户布局）；seedChat = 从历史会话接回来时
 * 把那份对话原样抄进新面板（旧文件一个字节不动）。
 *
 * 这段原来住在 setup() 里，却被模块级的 wakeOrOpen 调用 —— 函数声明只在 setup 的作用域里可见，
 * 于是"他的面板没了 → 新开一块"那条路一走到就 ReferenceError，被 place() 兜成一句「开工作面时出错」。
 * 提到模块级就是为了这条路真能走通。
 */
function inheritHistconv(api, oldId, newId) {
  try {
    if (!oldId || !newId || oldId === newId) return;
    const histDir = api.dataPath('.ensoul/state/histconv');
    const oldFile = path.join(histDir, `${String(oldId).replace(/[^\w.-]+/g, '_')}.json`);
    const newFile = path.join(histDir, `${String(newId).replace(/[^\w.-]+/g, '_')}.json`);
    if (!fs.existsSync(oldFile)) return;
    const oldData = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
    let newData = { at: Date.now(), arch: 0, entries: [] };
    if (fs.existsSync(newFile)) {
      try { newData = JSON.parse(fs.readFileSync(newFile, 'utf8')); } catch {}
    }
    const map = new Map();
    for (const e of (oldData.entries || [])) if (e && e.key) map.set(e.key, e);
    for (const e of (newData.entries || [])) if (e && e.key) map.set(e.key, e);
    newData.entries = Array.from(map.values()).sort((a, b) => (a.from || 0) - (b.from || 0));
    if (oldData.anchor && !newData.anchor) newData.anchor = oldData.anchor;
    fs.mkdirSync(histDir, { recursive: true });
    fs.writeFileSync(newFile, JSON.stringify(newData, null, 2), 'utf8');
    api.log(`[dispatch] 历史会话继承成功：${oldId} -> ${newId}（共 ${newData.entries.length} 条）`);
  } catch (e) {
    api.log(`[dispatch] 历史会话继承失败：${(e && e.message) || e}`);
  }
}

function openWorkPanel(api, card, hidden, seedChat) {
  const p = api.createPanel({
    title: card.name,
    kind: 'chat',
    // hidden = 后台工作面：收得到消息、干得了活，但不占用户的布局（见 Panel.hidden）。
    // 派单时自动开的就是这种 —— 员工该不该显形是用户的事，跟接不接活无关。
    hidden: !!hidden,
    // seedChat：从历史会话接回来时，把那份对话原样抄进新面板（旧文件一个字节不动）
    chat: chatCopy(seedChat),
    look: { accent: card.role === 'manager' ? '#e0a35f' : '#5b8cff', density: 'normal', showChat: true },
    spec: { body: 'messages', systemPrompt: composePrompt(api, card), actions: [], fields: [], text: '' },
  });
  if (card.model && typeof api.setModel === 'function') api.setModel(p.id, card.model);
  // 经理**不开思考**：派单、转述、回话都是看一眼就该决定的活，让它想只是白等。
  if (String(card.role) === 'manager' && typeof api.setThink === 'function') api.setThink(p.id, 'off');
  // lockedModel：会话区不给换模型；noWorkspacePrompt：他只叠通用提示词 + 专属那份，不收全局说明
  // **不写 component**：员工是个人，不是一份组件（见 shared/types 的 isComponentPanel）——
  // 他该在 设置 → agent 里按名册管，不该跑进 设置 → 组件 那张"可复用的做法"架子。
  if (typeof api.patchPanel === 'function') api.patchPanel(p.id, { lockedModel: true, noWorkspacePrompt: true, tools: toolsOf(api, card) });
  const oldPid = String(card.panel || '');
  if (oldPid && oldPid !== p.id) {
    inheritHistconv(api, oldPid, p.id);
  }
  const next = writeCard(api, { ...card, panel: p.id });
  return { panel: p, card: next };
}

/**
 * 把**调度中心那块面板**摆到眼前：已经有了就切过去，没有就现开一块。
 *
 * 编制的编辑台只有一块 —— 设置里点「在调度中心中查看」走的就是它：
 * 设置那一页只管看一眼、点两下，真要改组织还是回那边去改。
 */
function openBoardPanel(api) {
  const live = (api.panels() || []).find((p) => String(p.kind) === PANEL_DECL.kind);
  if (live) {
    if (typeof api.activatePanel === 'function') api.activatePanel(String(live.id));
    else api.showPanel(String(live.id));
    return { panel: live, how: 'live' };
  }
  const p = api.createPanel({
    kind: PANEL_DECL.kind,
    title: PANEL_DECL.title || PANEL_DECL.label,
    look: { ...(PANEL_DECL.look || {}) },
    spec: { body: PANEL_DECL.body || 'messages', systemPrompt: '', actions: [], fields: [], text: '' },
  });
  if (typeof api.activatePanel === 'function') api.activatePanel(String(p.id));
  return { panel: p, how: 'new' };
}
/**
 * 要一块能干活的他的面板 —— **先唤醒睡着的，实在没有才新开**。
 * 派单和「开工作面」都走这一条：两条路各写一份，迟早又分叉成两种行为。
 */
function wakeOrOpen(api, card, hidden) {
  const live = panelOf(api, card);
  if (live) {
    if (String(card.panel || '') !== String(live.id)) {
      inheritHistconv(api, card.panel, live.id);
      writeCard(api, { ...card, panel: String(live.id) });
    }
    return { panel: live, card, how: 'live' };
  }

  const sleep = sleepingOf(api, card);
  if (sleep && sleep.where === 'stow' && typeof api.openComponent === 'function') {
    try {
      const p = api.openComponent(sleep.id);
      if (p) {
        if (hidden && typeof api.hidePanel === 'function') api.hidePanel(String(p.id));
        if (staleChat(api, p.chat)) clearStaleWork(api, p, card.name);
        api.log(`[dispatch] 把「${card.name}」从收纳区叫回工作面 ${p.id}`);
        return { panel: p, card: writeCard(api, { ...card, panel: String(p.id) }), how: 'stow' };
      }
    } catch (e) {
      api.log(t('从收纳区叫回失败：') + ((e && e.message) || e));
    }
  }

  if (sleep && sleep.chat && sleep.chat.length && !staleChat(api, sleep.chat)) {
    api.log(`[dispatch] 把「${card.name}」睡着的对话接进新工作面（${sleep.chat.length} 条）`);
    return { ...openWorkPanel(api, card, hidden, sleep.chat), how: 'seed' };
  }

  return { ...openWorkPanel(api, card, hidden), how: 'new' };
}

function cardById(api, id) {
  return id ? readCard(api, id) : null;
}

/** 按名字（或 id）找一张卡：先精确、再"名字里含" */
function findCard(api, word) {
  const w = String(word || '').trim();
  if (!w) return null;
  const cards = allCards(api);
  return cards.find((c) => c.id === w) || cards.find((c) => c.name === w) || cards.find((c) => c.name.includes(w)) || null;
}

function pickDept(depts, word) {
  const w = String(word || '').trim();
  if (!w) return null;
  return depts.find((d) => d.name === w) || depts.find((d) => d.name.includes(w) || w.includes(d.name)) || null;
}

/**
 * 这块面板是哪个部门的经理？不是经理就 null。
 *
 * **认人走 whoOfPanel**（开工登记表 + 常驻工作面两张表）：派单改成一枚一次之后，
 * 经理本人就是在**一次性工位**里干活的那位 —— 还按"他常驻面板的 id"去认，
 * 会出现"经理在自己那块面板上却看不见本部门花名册"（挑人那一步直接失效）。
 */
function deptOfManager(api, depts, panelId) {
  if (!panelId) return null;
  const card = whoOfPanel(api, panelId);
  if (!card || card.role !== 'manager') return null;
  return depts.find((d) => String(d.manager || '') === String(card.id)) || null;
}

/**
 * 这块面板是不是某个部门的经理？
 * 要它是因为**交付话术得看人**：经理只挑人转发，不该有"提交令牌"这个动作。
 * 原来两种人看到的是同一句"干完到插件提交令牌"，于是经理转派完也照着交了一遍 ——
 * 一个令牌交两次，图还被它自己搬进了自己那块对话。
 */
function isManagerPanel(api, pid) {
  try {
    return !!deptOfManager(api, readReg(api).depts, pid);
  } catch {
    return false;
  }
}

/**
 * 部门简介，压成**一行**带出来；没写就返回空串。两个地方要它：
 * 每轮的【组织（实时）】注入、以及 orgLine（无参派单 / 报错时那句「当前组织架构」）。
 * 折一行是因为这段每轮都发、按行计价（prompt-protocol §5）。
 * 两个入口共用简介，让其他部门也能依据职责判断任务归属。
 */
function introOf(api, coId, deptName) {
  const intro = String(readDept(api, coId, deptName).intro || '').trim().replace(/\s+/g, ' ');
  return intro ? ` —— ${intro}` : '';
}

function orgLine(api, depts) {
  return depts
    .map((d) => {
      const mgr = cardById(api, d.manager);
      const ms = d.members.map((id) => (cardById(api, id) || {}).name || '?').join('、') || t('暂无');
      return `${d.name}${introOf(api, d.company, d.name)}（经理：${(mgr && mgr.name) || '未设'}；员工：${ms}）`;
    })
    .join('\n');
}

/** 从一句回话里认"不归我 → 转xx组" */
function rerouteTo(text) {
  const m = String(text || '').match(/不归我[^\n]{0,80}?转\s*(?:给)?\s*([^\s，,。.;；、：:）)】\]]+)/);
  return m ? m[1].trim() : '';
}

/** 实际派单交给子代理执行，员工面板保留状态入口。 */
function spawnStation(api, card, originId, taskTitle) {
  const from = String(originId || '').trim();
  const p = api.createPanel({
    title: `${card.name} · ${oneLine(taskTitle, 40) || t('接活')}`,
    kind: 'chat',
    hidden: true,
    // origin 的口径是 'user' | 'ai'（谁开的这块面板）；"它是谁派出来的"那件事由
    // derivedFrom 记 —— 关掉不留档、不进历史会话，判据就在那一格（shared/types 的 isDerivedPanel）。
    origin: 'ai',
    ...(from ? { derivedFrom: from } : {}),
    look: { accent: card.role === 'manager' ? '#e0a35f' : '#5b8cff', density: 'normal', showChat: true },
    spec: { body: 'messages', systemPrompt: composePrompt(api, card), actions: [], fields: [], text: '' },
  });
  // 先登记：下面任何一步都可能抛，登记晚一步就是"这块面板认不出是谁"
  noteSpawn(api, p.id, card);
  if (card.model && typeof api.setModel === 'function') api.setModel(p.id, card.model);
  // 经理不开思考：派单、转述、回话都是看一眼就该决定的活，让它想只是白等
  if (card.role === 'manager' && typeof api.setThink === 'function') api.setThink(p.id, 'off');
  if (typeof api.patchPanel === 'function') {
    api.patchPanel(p.id, { lockedModel: true, noWorkspacePrompt: true, tools: toolsOf(api, card) });
  }
  /*
   * ==把这枚工位挂进发起面板的右侧栏== —— 不然用户根本看不见它在干什么。
   *
   * 工位是 `hidden: true`：不占布局、不进停靠树，这是对的（一人一活、互不干扰）。
   * 但"不占布局"不等于"看不见"：子代理插件一直就是建完面板顺手挂到发起面板右栏，
   * 用户点页签就能看那个分身写到哪一步。派单这边以前**整整漏了这一段**，
   * 于是员工被派了活之后，界面上没有任何入口 —— 只有在头栏那个「N 个任务」弹层里
   * 点一下（而那条路当时也是坏的），等于彻底隐藏。
   *
   * 写法跟 subagent 插件里那一段完全一致：同一个字段（sideTabs）、同一条 id 规则、
   * 同一套 sideActive/sideView —— 两处必须是同一套，不然页签会出现两份同样的活。
   *
   * 整段包 try：挂不上绝不能连累派单本身（令牌已经发了，活已经在跑了）。
   */
  try {
    const from = String(originId || '').trim();
    const parent = from && typeof api.panels === 'function' ? api.panels().find((x) => x.id === from) : null;
    if (parent && typeof api.patchPanel === 'function') {
      const tabs = Array.isArray(parent.sideTabs) ? [...parent.sideTabs] : [];
      const tabId = 'panel:' + p.id;
      // 幂等：同一枚工位重复挂只切过去，不叠第二页
      /*
       * 页签上写**这枚工位自己的名字**：`员工名 · 任务短名`。
       * 任务那半截单独截到 14 字 —— 面板标题里留得住 40 字，而页签只有 190px，
       * 整串上去会被挤成"…"，一眼认不出这是哪件活。名字的完整版在 tooltip 里（页签 title）。
       */
      const tabLabel = `${card.name} · ${oneLine(taskTitle, 14) || t('接活')}`;
      const next = tabs.some((x) => x && x.id === tabId)
        ? tabs.map((x) => (x.id === tabId ? { ...x, label: tabLabel } : x))
        : [...tabs, { id: tabId, kind: 'panel', panel: p.id, label: tabLabel }];
      api.patchPanel(parent.id, { sideTabs: next, sideActive: tabId, sideView: 'panel' });
    }
  } catch (e) {
    api.log(`[dispatch] 工位挂右侧失败：${String((e && e.message) || e)}`);
  }
  return p;
}

/** 先确认承办人身份，等请求确认是新任务再开工位。 */
function resolveTarget(api, depts, deptWord, empWord) {
  if (empWord) {
    const card = findCard(api, empWord);
    if (!card) return { error: `名册里没有叫「${empWord}」的员工。当前组织架构：\n${orgLine(api, depts)}` };
    return { card, label: `${card.name}（${card.dept}）` };
  }
  const dept = pickDept(depts, deptWord);
  if (!dept) return { error: `没有叫「${deptWord}」的部门。当前组织架构：\n${orgLine(api, depts)}` };
  const card = cardById(api, dept.manager);
  if (!card) return { error: `「${dept.name}」还没设经理。去调度中心给它指定一个（要有模型才能干活）。` };
  return { card, label: t('{m}（{d}经理）', { m: card.name, d: dept.name }) };
}

function placeTarget(api, card, originId, taskTitle) {
  if (!card.model) {
    const live = panelOf(api, card);
    return live ? { panel: live } : { error: `「${card.name}」卡上还没指定模型，去调度中心给他挑一个模型再派。` };
  }
  try {
    const panel = spawnStation(api, card, originId, taskTitle);
    api.log(`[dispatch] 开出一枚地下工位：${card.name} → ${panel.id}`);
    return { panel };
  } catch (error) {
    return { error: `「${card.name}」开工位时出错：${error?.message || error}` };
  }
}

function deliveryFiles(root, raw, dataPath) {
  const files = (Array.isArray(raw) ? raw : [raw]).map(f => String(f || '').trim()).filter(Boolean);
  if (!files.length) throw Error(t('请填写要交回的文件路径。'));
  const sent = [], missing = [];
  for (const file of files) {
    const logical = file.replaceAll('\\','/');
    const runtime = dataPath && logical.startsWith('.ensoul/') ? dataPath(logical) : undefined;
    const abs = runtime && fs.statSync(runtime,{throwIfNoEntry:false})?.isFile()
      ? path.resolve(runtime) : path.resolve(root,file);
    if (fs.statSync(abs, {throwIfNoEntry:false})?.isFile()) sent.push(path.relative(root, abs) || abs);
    else missing.push(file);
  }
  if (missing.length) throw Error('没有提交交付，文件不完整：' + missing.join('、'));
  return [...new Set(sent)];
}

/** 持久入队，立即返回任务编号。目标忙时由核心队列接力。 */
function deliver(api, origin, pick, task, ticket, context) {
  const { card, label } = pick;
  const requestId = ticket.token + ':' + card.id;
  const existing = api.tasks.request(requestId, origin.id);
  const parent = context.taskId && api.tasks.get(context.taskId, origin.id);
  if (parent?.correlationId === ticket.token && ticket.holder && ticket.holder !== origin.id && !existing) {
    return JSON.stringify({ ok: false, taskId: ticket.taskId, error: '该令牌已经流转给另一执行人，请查询原任务，不能另开一条执行分支' });
  }
  const packet = ticketBanner(ticket) + '任务内容：' + stripPacketHead(task);
  const title = (String(task).split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('【')) || '')
    .replace(/^任务内容：\s*/, '')
    .slice(0, 60) || label;
  const target = existing ? { panel: { id: existing.panelId } } : placeTarget(api, card, origin.id, title);
  if (target.error) return JSON.stringify({ ok: false, error: target.error });

  // 已关闭的工位可能对应已结束任务。读原记录仍可返回编号，排队的任务才需要补投。
  if (existing && (existing.text !== packet || existing.correlationId !== ticket.token)) {
    return JSON.stringify({ ok: false, taskId: existing.id, error: 'requestId 已用于另一份任务，请查询原任务' });
  }
  const result = existing && existing.status !== 'queued'
    ? { ok: existing.status !== 'failed', task: existing, reused: true, error: existing.error }
    : api.tasks.submit({ panelId: target.panel.id, text: packet, title, requestId, correlationId: ticket.token }, context);
  if (!result.ok) return JSON.stringify(result);

  const assigned = result.task;
  // 旧任务重试可以补回漏写的 holder，但必须保留后续转派和返工的交接。
  if (!result.reused || (!ticket.holder && ticket.status === 'pending')) {
    try { moveHolder(api, ticket.token, assigned.panelId, label, assigned.id); }
    catch (error) {
      if (!result.reused) api.tasks.cancel(assigned.id, origin.id);
      return JSON.stringify({ ok: false, taskId: assigned.id, error: String(error?.message || error) });
    }
  }
  if (!result.reused) attachTask(api, assigned.panelId, assigned.id);
  api.log('[dispatch] ' + origin.name + ' → ' + label + ' · ' + assigned.id);
  return JSON.stringify({ ok: true, taskId: assigned.id, token: ticket.token,
    status: assigned.status, reused: result.reused,
    message: '任务已登记；这不代表完成或验收通过。通过 task_status 查询结果，不要重复派单或循环轮询。' });
}

// ──────────────────────────────────────────────────── 完成的工作（成功案例）
//
// ⚠ 这一本（cases/）是**验收结案**时写的「被承认的成果」；员工的**私人经验本**
// （experience/，见下面那一节）是"他自己干过的活"。**两本各管一件事**：
// 前者只在验收通过时记（老板点头了才算数），后者收工就记（失败也记）。
// 面板上分开显示，经理挑人看的是经验本（做过什么），验收记录看的是这一本。

/**
 * 完成的工作 = **活确认有效之后**才记的一条成功案例：只存「做了什么 + 实现路径」，
 * 不存对话、不存回执原文 —— 上下文过两天就没用了，路径才是能复用的。
 * 存应用资料目录：.ensoul/state/cases/<员工名>/成功案例.json（姓名全局唯一；改名时 saveCard 把文件夹一起搬）。
 */
const CASES_DIR = '.ensoul/state/cases';
const CASE_MAX = 30;

function casesFile(api, name) {
  const employee = String(name || '').trim();
  const destination = api.dataPath(path.join(CASES_DIR, employee, '成功案例.json'));
  migrateCaseFile(api, employee, destination);
  return destination;
}

function migrateCaseFile(api, employee, destination) {
  const source = path.join(api.workspace || '.', 'work', employee, '成功案例.json');
  if (!fs.existsSync(source)) return;
  const crypto = require('crypto');
  const project = crypto.createHash('sha256').update(path.resolve(api.workspace || '.')).digest('hex').slice(0, 16);
  const reportFile = api.dataPath(`.ensoul/migrations/dispatch-cases/${project}.json`);
  let report = { workspace: api.workspace, records: {} };
  try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch {}
  const fingerprint = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  if (report.records?.[source]?.fingerprint === fingerprint) return;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  let status = 'copied';
  if (!fs.existsSync(destination)) fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  else if (fs.readFileSync(source).equals(fs.readFileSync(destination))) status = 'same';
  else {
    status = 'conflict';
    api.log(`[dispatch] 员工案例冲突，保留原件：${source}；现有资料：${destination}`);
  }
  report.records = report.records || {};
  report.records[source] = { source, destination, fingerprint, status, at: Date.now() };
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
}

function readCases(api, name) {
  try {
    const j = JSON.parse(fs.readFileSync(casesFile(api, name), 'utf8'));
    const list = Array.isArray(j) ? j : Array.isArray(j && j.cases) ? j.cases : [];
    return list
      .map((c) => ({
        at: Number((c && c.at) || 0),
        work: String((c && c.work) || ''),
        how: String((c && c.how) || ''),
      }))
      .filter((c) => c.work || c.how);
  } catch {
    return [];
  }
}

function writeCases(api, name, list) {
  const f = casesFile(api, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(list.slice(-CASE_MAX), null, 2), 'utf8');
}

// ──────────────────────────────────────────────── 私人经验本（员工自己的账）
//
// 员工经验独立存于 `.ensoul/state/experience/<姓名>.json`，与共享技能库分开。
//
// 一条经验 = 「做过什么（title）+ 怎么做的（how）+ 产物路径（files）+ 词（tags）」。
// 不存对话、不存整段回执：过两天上下文就没用了，能复用的只有做法与路径。
//
// 谁写它（三路，一条也不许漏）：
//   · 派单子代理完成时，将可复用的做法记入对应员工的经验本。
//   · 员工自己想手动补一条 → remember 工具（**只在用户开口要记时才用**，
//     它写的是个人经验本；要进全公司技能库仍走 learn）；
//   · 派单验收结案 → 给对应那一条补评价（星标 / 分数），条目正文不重写。
//
// 自己用 recall 查做法，部门经理用同一工具查摘要来挑人。

const EXP_DIR = '.ensoul/state/experience';
/** 收工自动记账的去重表（只记 taskId，防同一件活每条 tick 都记一遍） */
const HARVEST_FILE = '.ensoul/state/dispatch.harvest.json';
const HARVEST_MAX = 600;

const expFile = (api, who) => api.dataPath(path.join(EXP_DIR, `${slugOf(who) || 'unknown'}.json`));

/** 一条经验的形状在这里定死一遍：手改过的、别处写进来的，一律过这道 */
function normExp(raw) {
  const e = raw && typeof raw === 'object' ? raw : {};
  return {
    at: Number(e.at || 0),
    title: String(e.title || '').trim().slice(0, 200),
    how: String(e.how || '').trim().slice(0, 2000),
    files: Array.isArray(e.files) ? e.files.map((f) => String(f)).filter(Boolean).slice(0, 20) : [],
    tags: Array.isArray(e.tags) ? e.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12) : [],
    /** 从哪儿来的：dispatch（派单子代理收工）/ self（他调 subagent_run 派出去的分身）/ manual */
    from: ['dispatch', 'self', 'manual'].includes(e.from) ? e.from : 'manual',
    taskId: String(e.taskId || ''),
    ok: e.ok !== false,
    /** 验收给的那一笔（没有就是还没人看过） */
    score: String(e.score || ''),
    starred: e.starred === true,
  };
}

function readExp(api, who) {
  const name = String(who || '').trim();
  if (!name) return [];
  let list = [];
  try {
    const j = JSON.parse(fs.readFileSync(expFile(api, name), 'utf8'));
    list = Array.isArray(j) ? j : Array.isArray(j && j.list) ? j.list : [];
  } catch {
    return [];
  }
  return list.map(normExp).filter((e) => e.title || e.how);
}

function writeExp(api, who, list) {
  const name = String(who || '').trim();
  if (!name) return [];
  const keep = list.map(normExp).filter((e) => e.title || e.how).slice(-EXP_MAX);
  const file = expFile(api, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(keep, null, 2), 'utf8');
  return keep;
}

/**
 * 记一条经验。**同一条活不重复记**：同一个 taskId 已经在账上就直接返回，
 * 免得"收工记一次、验收再记一次、重启后又补一次"变成三条一样的。
 */
function addExp(api, who, entry) {
  const name = String(who || '').trim();
  if (!name) return null;
  const e = normExp(entry);
  if (!e.title && !e.how) return null;
  let list = readExp(api, name);
  const dup = e.taskId ? list.find((x) => x.taskId === e.taskId) : null;
  if (dup) return dup;
  list.push(e);
  list = writeExp(api, name, list);
  return e;
}

/** 查询词切词：只留长度 ≥2 的字/词，空格与标点都算分隔 */
function expTerms(query) {
  const raw = String(query || '').slice(0, 300).normalize('NFKC').toLowerCase();
  const parts = raw.match(/[a-z0-9_][a-z0-9_.-]{1,}|\p{Script=Han}+/gu) || [];
  const out = new Set();
  for (const p of parts) {
    if (p.length >= 2) out.add(p);
    if (/^\p{Script=Han}{3,}$/u.test(p)) {
      const chars = [...p];
      for (let i = 1; i < chars.length; i++) out.add(chars[i - 1] + chars[i]);
    }
  }
  return [...out].slice(0, 48);
}

/**
 * 关键词检索（**不做向量、不调模型**）：标题命中 3 分、词命中 2 分、正文 1 分。
 * 空查询 = 最近几条。这正合用户的用法：经理挑人是"按关键词找相关经历，看标题"。
 */
function searchExp(entries, query, limit) {
  const n = Math.max(1, Math.min(20, Number(limit) || 5));
  const list = entries.slice().reverse();
  const terms = expTerms(query);
  if (!terms.length) return list.slice(0, n).map((e) => ({ ...e, scoreHit: 0 }));
  const hits = [];
  for (const e of list) {
    const title = e.title.normalize('NFKC').toLowerCase();
    const tags = e.tags.join(' ').normalize('NFKC').toLowerCase();
    const how = e.how.normalize('NFKC').toLowerCase();
    let s = 0;
    for (const term of terms) {
      if (title.includes(term)) s += 3;
      if (tags.includes(term)) s += 2;
      if (how.includes(term)) s += 1;
    }
    if (s > 0) hits.push({ ...e, scoreHit: s });
  }
  return hits.sort((a, b) => b.scoreHit - a.scoreHit || b.at - a.at).slice(0, n);
}

function readHarvest(api) {
  try {
    const j = JSON.parse(fs.readFileSync(api.dataPath(HARVEST_FILE), 'utf8'));
    return j && typeof j === 'object' && j.done && typeof j.done === 'object' ? j.done : {};
  } catch {
    return {};
  }
}

function writeHarvest(api, done) {
  const keys = Object.keys(done);
  const keep = {};
  for (const k of keys.slice(-HARVEST_MAX)) keep[k] = done[k];
  try {
    const file = api.dataPath(HARVEST_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ done: keep }, null, 2), 'utf8');
  } catch (e) {
    api.log(`[dispatch] 记账去重表写不进去：${String((e && e.message) || e)}`);
  }
}

let harvestStamp = '';

/**
 * **收工自动记账** —— 用户那句"作为子代理期间进行的工作，员工本身要记得"的落地处。
 *
 * 为什么要扫 tasks.json 而不是在派单返回处记：子代理是**后台**跑的，派单那一刻它
 * 一个字都还没干。真正收工的信号只有任务账上那一条 `completed/failed`。
 *
 * 认人分两路（缺一路就会漏记）：
 *   ① 派单那条：任务挂着 correlationId = 令牌 → 收件箱里令牌的 holderName 就是承办人；
 *   ② 员工自己派的分身：任务的 originPanelId 就是**他那块工作面** → 按面板找他。
 *
 * 只记真收工的活；失败也记（写清失败原因）—— "这条路走不通"同样是经验。
 */
function harvestSettled(api) {
  const journal = api.dataPath('.ensoul/state/tasks.json');
  const stat = fs.existsSync(journal) ? fs.statSync(journal) : null;
  const stamp = stat ? `${stat.mtimeMs}:${stat.size}` : '';
  if (!stamp || stamp === harvestStamp) return 0;
  harvestStamp = stamp;

  let tasks = [];
  try {
    tasks = JSON.parse(fs.readFileSync(journal, 'utf8')).tasks || [];
  } catch {
    return 0;
  }
  const settled = tasks.filter((task) => ['completed', 'failed', 'interrupted', 'cancelled'].includes(task.status));
  if (!settled.length) return 0;

  const done = readHarvest(api);
  const cards = allCards(api);
  const inbox = readInbox(api);
  let n = 0;

  for (const task of settled) {
    if (done[task.id]) continue;
    // 认承办人：**先认面板、再认人名**（缺这一步会写到另一个人的账上）
    //   ① 令牌那一跳的 holder 面板 → 它属于谁（开工登记表 / 常驻工作面）
    //   ② 任务落在的那块面板（员工被派单时开的就是它）
    //   ③ 员工自己派的分身：originPanelId 是他那块工作面
    // 令牌上的 holderName 是带部门后缀的显示名，
    // 拿它当文件名会写出另一本账（这个人此后永远查不到自己干过的活）。
    let who = '';
    let from = 'dispatch';
    let card = null;
    if (task.correlationId) {
      const ticket = inbox.find((it) => it.token === task.correlationId);
      if (ticket) card = whoOfPanel(api, ticket.holder, cards);
    }
    if (!card) card = whoOfPanel(api, task.panelId, cards);
    if (!card) {
      card = whoOfPanel(api, task.originPanelId, cards);
      if (card) from = 'self';
    }
    if (!card) {
      // 最后兜底：按令牌显示名硬认一次（老记录可能没进登记表）
      if (task.correlationId) {
        const ticket = inbox.find((it) => it.token === task.correlationId);
        const name = String((ticket && ticket.holderName) || '').split('（')[0].trim();
        card = name ? cards.find((c) => c.name === name) || null : null;
      }
    }
    if (!card) continue;
    who = card.name;

    const ok = task.status === 'completed';
    const body = String(ok ? task.result || '' : task.error || task.result || '').trim();
    const head = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l) || '';
    const title = String(task.title || '').trim() || (task.text || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l) || t('一次派单');
    addExp(api, who, {
      at: Number(task.endedAt || task.updatedAt || Date.now()),
      title,
      how: body.slice(0, 1500) || (ok ? head : t('没留下正文')),
      files: Array.isArray(task.delivery && task.delivery.files) ? task.delivery.files : [],
      tags: [ok ? 'done' : task.status],
      from,
      taskId: task.id,
      ok,
    });
    done[task.id] = Date.now();
    n += 1;
  }
  if (n) {
    writeHarvest(api, done);
    api.log(`[dispatch] 收工记账：${n} 条活记进各自员工的私人经验本`);
  }
  return n;
}

/** 一条经验的"标题那种"摘要 —— 经理/他自己看的就是这一行 */
function expLine(e) {
  const flag = e.starred ? '⭐' : e.ok ? '' : '✗';
  const at = e.at ? new Date(e.at).toLocaleDateString('zh-CN') : '';
  return `- ${flag}${e.title}${at ? `（${at}）` : ''}${e.how ? `：${e.how.replace(/\s+/g, ' ').slice(0, 60)}` : ''}`;
}

function expDetails(e) {
  const head = expLine({ ...e, how: '' });
  const files = e.files.length ? t('产物') + ' ' + e.files.join('、') : '';
  return [head, e.how, files].filter(Boolean).join('\n');
}

// ──────────────────────────────────────────────────────── 派单令牌 / 收件箱
//
// 同步嵌套派单的文字回执逐层返回，交付文件通过令牌直接送回发起面板。
//
// 转派沿用同一个令牌并更新 holder。当前承办方调用 deliver_result 提交文件，
// 系统按令牌上的 from 字段找到发起面板。
//
// **同一个令牌一路走到底**是这套东西的关键：中间任何一跳都用不着抄令牌，只要它
// 还是 holder，addPrompt 每轮就把它手上的令牌摆在眼前（见 waitLines），
// 所以经理哪怕用自己的话转述一遍，链路也不会断 —— 而断了是不会报错的，
// 只会静悄悄地没人交回来，那是最难查的一类失败。
//
// 令牌**不是面板**：它是收件箱里的一条记录。面板要拖要关，拿来当令牌用会断；
// 而"用户手一滑关掉一块面板就把一条流程弄丢"是这个软件里最不该发生的事。

const inboxFile = (api) => api.dataPath(INBOX_FILE);

/** 收件箱里的一条，形状在这儿定死一遍：外部（含人手改过的）读进来一律过这道 */
function normTicket(raw) {
  const t = raw && typeof raw === 'object' ? raw : {};
  return {
    token: String(t.token || '').trim(),
    requestId: String(t.requestId || ''),
    requestDigest: String(t.requestDigest || ''),
    taskId: String(t.taskId || ''),
    at: Number(t.at || 0),
    /** 谁发起的：交付时文件就挂到这块面板上 */
    fromPanel: String(t.fromPanel || ''),
    fromName: String(t.fromName || '上游'),
    /** 发起时要求的是什么 —— 到货提醒要把这句原话还给他 */
    task: String(t.task || ''),
    /** 现在这个令牌在谁手上（交付时按它认人；不认识人只认号） */
    holder: String(t.holder || ''),
    holderName: String(t.holderName || ''),
    /** 转了几手，只作痕迹 */
    hops: Array.isArray(t.hops) ? t.hops.map((h) => String(h).slice(0, 80)).slice(-8) : [],
    status: ['done', 'cancelled', 'accepted', 'spare'].includes(t.status) ? t.status : 'pending',
    acceptedAt: Number(t.acceptedAt || 0),
    score: String(t.score || ''),
    starred: t.starred === true,
    workSummary: String(t.workSummary || ''),
    howSummary: String(t.howSummary || ''),
    rejectCount: Number(t.rejectCount || 0),
    lastRejectReason: String(t.lastRejectReason || ''),
    /** 谁交的 */
    by: String(t.by || ''),
    note: String(t.note || ''),
    files: Array.isArray(t.files) ? t.files.map((f) => String(f)).filter(Boolean).slice(-20) : [],
    doneAt: Number(t.doneAt || 0),
    /**
     * 被**手动撤单**的时刻（0 = 没撤过）。
     *
     * 撤单只改账，不改已经在跑的那一轮：撤销一个令牌之后，它不再算"欠着"、
     * 不再摆到持股人的眼前，之后就算交上来也不再收 —— 但那边该跑完的这一轮照跑。
     * 真去打断一轮要花一次模型调用，那是另一件事，不混在这里。
     */
    cancelledAt: Number(t.cancelledAt || 0),
    /**
     * 交付的**那一刻**发起人正好在等 dispatch（同步链路），路径已经写进他的回执了。
     * 有这个标记就不必再叫他一趟 —— 同一件事说两遍是纯噪音。
     * 只有"派单早返回了、东西后来才到"的活才需要叫醒。
     */
    receiptAt: Number(t.receiptAt || 0),
    /**
     * 发起人派这一单时声明的**交付之后还要接着办什么**（照抄他的原话）。
     *
     * 空 = 交了就完：图挂进他的对话、到此为止，一个字都不说（"画张亚丝娜"就是这种）。
     * 有 = 交付到位时把他叫起来，把这句话原样摆在他面前，他接着往下干。
     *
     * **判据在发起人手里**（他自己当场说"完"还是"接着办"），不在交付人手里，
     * 也不按任务类型去猜 —— 同一张图，今天只是想看看、明天是要接到画面上，类型没变。
     */
    follow: String(t.follow || ''),
  };
}

function readInbox(api) {
  try {
    const j = JSON.parse(fs.readFileSync(inboxFile(api), 'utf8'));
    const list = Array.isArray(j) ? j : Array.isArray(j && j.entries) ? j.entries : [];
    return list.map(normTicket).filter((t) => t.token);
  } catch {
    return [];
  }
}

function writeInbox(api, list) {
  const f = inboxFile(api);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ at: Date.now(), entries: list.slice(-INBOX_MAX) }, null, 2), 'utf8');
}

function newToken() {
  return `tk-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
}

function ago(ms) {
  const d = Date.now() - Number(ms || 0);
  if (!Number.isFinite(d) || d < 60000) return '刚刚';
  if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`;
  if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`;
  return `${Math.floor(d / 86400000)} 天前`;
}

/**
 * 这块面板手上正拿着哪个令牌（派给它的活还没交付）。
 * 按 holder 现读文件认，**不在内存里记** —— 插件文件一改就重载，内存表会没，
 * 而令牌一丢就是"没人交回来还不报错"。
 */
function heldTicket(api, panelId, taskId) {
  if (!panelId) return null;
  if (taskId) {
    const task = api.tasks.get(taskId, panelId);
    if (task?.correlationId) return readInbox(api).find((ticket) => ticket.token === task.correlationId && ticket.holder === panelId && ticket.status === 'pending') || null;
  }
  const now = Date.now();
  const mine = readInbox(api).filter((t) => t.holder === panelId && t.status === 'pending' && now - t.at < WAIT_TTL);
  return mine.length ? mine[mine.length - 1] : null;
}

/**
 * 发一个令牌：他自己接的是新活就新建一个；他本来就是**替别人转派**
 * （手上有令牌）就把同一个令牌交下去 —— 一路走到底，交付时直接落回最初那个人。
 * **这里不写 holder** —— 等真送出去了再写（moveHolder），
 * 否则"没送成"的派单也会把令牌挂在对方名下，以后按 holder 认人就认错。
 */
function issueToken(api, fromPanel, fromName, task, follow, requestId, requestDigest, taskId) {
  const list = readInbox(api);
  const current = taskId && api.tasks.get(taskId, fromPanel);
  const carry = current
    ? list.find((ticket) => ticket.token === current.correlationId)
    : heldTicket(api, fromPanel);
  if (carry) {
    const i = list.findIndex((t) => t.token === carry.token);
    if (i >= 0) return list[i];
  }
  const previous = list.find((ticket) => ticket.fromPanel === fromPanel && ticket.requestId === requestId);
  if (previous) {
    if (previous.requestDigest && previous.requestDigest !== requestDigest) throw new Error('requestId 已用于另一份派单，请查询原任务或使用新编号');
    return previous;
  }
  const t = normTicket({
    token: newToken(),
    at: Date.now(),
    fromPanel,
    fromName,
    requestId,
    requestDigest,
    task: String(task || ''),
    follow: String(follow || ''),
    status: 'pending',
  });
  writeInbox(api, [...list, t]);
  return t;
}

/** 令牌换手：谁接了这单活，谁就是当前的 holder */
function moveHolder(api, token, panelId, label, taskId) {
  if (!token || !panelId) return;
  const list = readInbox(api);
  const i = list.findIndex((t) => t.token === token);
  if (i < 0) return;
  const hop = `→ ${label}`;
  const hops = list[i].hops.includes(hop) ? list[i].hops : [...list[i].hops, hop];
  list[i] = { ...list[i], taskId: list[i].taskId || taskId, holder: panelId, holderName: label, hops };
  writeInbox(api, list);
}

/**
 * 撤销单个令牌：
 * 只有 pending 状态的令牌才能撤；撤完更新状态为 cancelled，打上时间戳并记录日志。
 */
function cancelSingleTicket(api, token, reason) {
  const inbox = readInbox(api);
  const i = inbox.findIndex((x) => x.token === token);
  if (i < 0) return { ok: false, msg: '收件箱里没有令牌 ' + token };
  const it = inbox[i];
  if (it.status === 'done' || it.status === 'accepted') {
    return { ok: false, msg: '令牌 ' + token + ' 已经交付/结案，无法撤单。' };
  }
  if (it.status === 'cancelled') {
    if (api.tasks) api.tasks.cancelCorrelation(token, it.fromPanel);
    return { ok: true, msg: '令牌 ' + token + ' 此前已被撤单。' };
  }
  if (api.tasks) api.tasks.cancelCorrelation(token, it.fromPanel);
  inbox[i] = {
    ...it,
    status: 'cancelled',
    cancelledAt: Date.now(),
    cancelReason: reason || '主动撤销',
  };
  writeInbox(api, inbox);
  api.log('[dispatch] 令牌 ' + token + ' 已撤单（原因：' + (reason || '无') + '）');
  return { ok: true, msg: '已撤回令牌 ' + token + '（任务「' + (it.task || '').slice(0, 32) + '」）。' };
}

/**
 * 巡检：把"没有承办人"的孤儿令牌收掉。
 *
 * issueToken 是**先落盘**再送任务的，而"送出去"这一步有两处断在 moveHolder 之前
 * （不能自派 / 目标正忙）—— 那两处一断，令牌就留在收件箱里、holder 为空：谁也不认它，
 * 如果 delivery-alert 报警先于回收，发起方重派时可能再次失败并积累未交付的令牌。
 *
 * 送失败当场回收是主路（见 deliver 收尾那一段）；这里是兜底 —— 进程死在半路时
 * 当场那一段根本没跑到，残留只能靠下一次开机或下一跳收干净。
 * 判据两条，缺一不可：没有 holder（真没人接）+ 过了 ORPHAN_GRACE（还在送路上的别抢着撤）。
 */
let taskJournalStamp = '';
let taskTicketIndex = new Map();
function sweepOrphans(api) {
  const now = Date.now();
  const inbox = readInbox(api);
  const journal = api.dataPath('.ensoul/state/tasks.json');
  const stat = fs.existsSync(journal) ? fs.statSync(journal) : null;
  const stamp = stat ? `${journal}:${stat.mtimeMs}:${stat.size}` : '';
  if (stamp !== taskJournalStamp) {
    const tasks = stat ? JSON.parse(fs.readFileSync(journal, 'utf8')).tasks || [] : [];
    const index = new Map();
    for (const task of tasks) {
      if (!task.correlationId) continue;
      const list = index.get(task.correlationId) || [];
      list.push(task); index.set(task.correlationId, list);
    }
    taskTicketIndex = index; taskJournalStamp = stamp;
  }
  let n = 0;
  for (const it of inbox) {
    if (!it || it.status !== 'pending') continue;
    const linked = taskTicketIndex.get(it.token) || [];
    const stopped = linked.find((task) => ['cancelled', 'cancelling', 'interrupted', 'failed'].includes(task.status));
    if (stopped) {
      it.status = 'cancelled'; it.cancelledAt = now;
      it.cancelReason = stopped.error || '关联任务已停止，请查询 taskId'; n++;
      continue;
    }
    if (linked.length && !it.holder) {
      const target = linked[linked.length - 1];
      it.holder = target.panelId; it.holderName = target.title;
      it.taskId = linked.find((task) => task.originPanelId === it.fromPanel)?.id || target.id;
      n++;
    }
    if (it.holder) continue;
    if (now - Number(it.at || 0) < ORPHAN_GRACE) continue;
    it.status = 'cancelled';
    it.cancelledAt = now;
    it.cancelReason = '没有承办人（送出前就断了），已自动回收';
    n += 1;
  }
  if (!n) return 0;
  writeInbox(api, inbox);
  api.log(`[dispatch] 已同步 ${n} 张令牌的执行状态`);
  return n;
}

/**
 * 挂在任务开头的那一段：**只报令牌号**。
 *
 * 交付该怎么走不在这儿讲 —— 那是每轮都在的通用上下文（waitLines 的【派单令牌】那段）
 * 和 deliver_result 的工具说明在管。这一段会跟着任务永久留在对方的对话历史里，每轮重发一遍，
 * 写长了就是每轮都为同一句话付钱；更要紧的是**别写「来自 X」** —— 对方会以为东西要交回给 X，
 * 而交付落点只认令牌，不认正文里出现的名字。
 */
function ticketBanner(ticket) {
  return ticket ? `【派单令牌 ${ticket.token}】` : '';
}

/**
 * 拼包之前，剥掉**上一跳已经拼在开头**的票头。
 *
 * 为什么会有：经理那一跳是「把收到的原话原样转发」，而原话就是上一跳拼出来的整包
 * （开头带着【派单令牌 …】任务内容：）。不剥就再拼一层，送过去是叠两个头。
 * 只动开头：正文中间出现同样的字样，那是他自己在说事，一个字不碰。
 */
function stripPacketHead(text) {
  let s = String(text == null ? '' : text);
  for (let i = 0; i < 4; i++) {
    const t = s.replace(/^\s*【派单令牌[^】]*】\s*(?:任务内容：\s*)?/, '');
    if (t === s) break;
    s = t;
  }
  return s;
}

/**
 * 每轮摆在眼前的一段：借的人和被借的人都得看见。
 *   手上拿着令牌的人 —— 告诉他交付走哪个号；
 *   派出去还没回的人 —— 告诉他别去催、文件自己会来。
 */
function waitLines(api, pid, taskId) {
  if (!pid) return '';
  const now = Date.now();
  const list = readInbox(api).filter((t) => now - t.at < WAIT_TTL);
  const out = [];
  const isMgr = isManagerPanel(api, pid);
  const current = taskId && api.tasks.get(taskId, pid);
  const briefTask = (tk) => {
    const raw = String(tk.task || '').trim();
    const flat = oneLine(raw, 160);
    return raw.length <= 160 ? flat : `${oneLine(raw, 60)}…（共 ${raw.length} 字，完整要求见 dispatch_inbox({"token":"${tk.token}"})）`;
  };
  for (const tk of list.filter((x) => x.holder === pid && x.status === 'pending' && (!current?.correlationId || x.token === current.correlationId)).slice(-2)) {
    out.push(
      isMgr
        ? `【派单令牌 ${tk.token}】「${tk.fromName}」派来的活（要求：${briefTask(tk)}）归你**挑人转发** ——`
          + t('转给本组员工时把令牌带上就行；**你自己不提交令牌、不搬文件**，交付是执行人的活。')
          + `\n这是**还没转出去**的单：转发成功后这一段下一轮就消失 —— 下一轮还看见它，就是没发出去，先补派。`
        : `【派单令牌 ${tk.token}】「${tk.fromName}」派来的活（要求：${briefTask(tk)}）在你手上 ——`
          + `干完用 **deliver_result({token:"${tk.token}", files:[…]})** 提交：东西由插件直接送到派单人那块对话，`
          + t('你不用管他是谁，也别往别处搬。')
    );
  }
  // 【已结的单】撤单和交付只在 /inbox 里看得见 —— 执行人新会话看不到，他清单里
  // 那条"欠一次交付"就成了坏账，只能翻工作区考古（真发生过：对着已交付的单找了十几轮令牌）。
  const settled = list.filter((x) => x.holder === pid && (x.status === 'cancelled' || x.status === 'done'));
  if (settled.length) {
    const last = settled[settled.length - 1];
    const verb = last.status === 'cancelled' ? '已撤单，不用交了' : '你已交付，别重复交';
    out.push(
      `【已结的单】${last.token} ${verb}${settled.length > 1 ? `（另有 ${settled.length - 1} 单已结，敲 /inbox 可查）` : ''}`
      + t(' —— 派单状态为准；你清单里若还挂着这单的条目，把它删掉或标完成。'),
    );
  }
  const mine = list.filter((x) => x.fromPanel === pid && x.status === 'pending' && x.holder !== pid);
  if (mine.length) {
    out.push(
      t('【派出去的单】还没交付的 {n} 件：', { n: mine.length })
      + `${mine.slice(-3).map((tk) => `${tk.token}→${tk.holderName || t('在办')}`).join('、')}。`
      + t('对方一提交令牌，插件就会来告诉你「哪个令牌完成了」—— 交付的文件按那个令牌查（敲 /inbox）。')
    );
  }
  /**
   * 【到货】—— 给"派单早结束了、东西后来才到"的活补一句话。
   *
   * 经理那一跳改成转发即结束之后，发起人那条回执是**抢在交付之前**的，所以路径得在这儿
   * 补回来（图会自己挂进对话，可路径说不出口，他后面还要拿它去做别的事）。
   * 说过一次就盖上 receiptAt —— 同一件事每轮重讲一遍是纯噪音，而且每轮都付钱。
   */
  const arrived = list.filter((x) => x.fromPanel === pid && x.status === 'done' && x.files.length && !x.receiptAt);
  if (arrived.length) {
    out.push(
      t('【到货】你派出去的单已经交回来了：\n')
      + arrived
        .map((t) => {
          const noteStr = !t.note ? '' : t.note.length <= 160 ? `（${t.note}）` : `（附言共 ${t.note.length} 字，用 dispatch_inbox({"token":"${t.token}"}) 看全文）`;
          return `· ${t.token} ← ${t.by || t.holderName || '对方'}：${t.files.join('、')}${noteStr}`;
        })
        .join('\n')
    );
    const all = readInbox(api);
    for (const t of arrived) {
      const i = all.findIndex((x) => x.token === t.token);
      if (i >= 0) all[i] = { ...all[i], receiptAt: Date.now() };
    }
    writeInbox(api, all);
  }
  return out.join('\n');
}

/**
 * 这次派单期间对方已经交东西回来了没有 —— 同步链路里发起人就是靠这一行知道文件路径的
 * （图会自己挂进对话，但**路径**得说出来，他后面还得拿它去做别的事）。
 */
function deliveredNote(api, token) {
  const list = readInbox(api);
  const i = list.findIndex((x) => x.token === token);
  if (i < 0) return '';
  const t = list[i];
  if (t.status === 'done' && t.files.length) {
    // 送到这儿就算"已经通知过了"：文件挂进他对话、路径写在回执里，两头都到位
    if (!t.receiptAt) {
      list[i] = { ...t, receiptAt: Date.now() };
      writeInbox(api, list);
    }
    return `\n\n【✅ 契约已闭环】交付物已成功送达（${t.by || t.holderName || '对方'}）：\n${t.files.map((f) => `· ${f}`).join('\n')}`;
  }
  if (t.status === 'pending') {
    return `\n\n【⚠️ 契约未闭环】执行人「${t.holderName || '对方'}」尚未调用 deliver_result 提交交付物，令牌「${t.token}」当前仍处于挂起状态。若对方已输出文件，请督促其执行 deliver_result 提交以完成闭环。`;
  }
  return '';
}

// ──────────────────────────────────────────── 每轮给经理注入部门花名册

/** 一张卡的"简历"两行字 —— 经理挑人看的就是这几样 */
function resumeOf(api, card, withWork) {
  const bits = [];
  if (card.intro) bits.push(card.intro);
  if (card.skills.length) bits.push(`能力：${card.skills.join('、')}`);
  if (card.strength) bits.push(`特长：${card.strength}`);
  const learned = (card.learned || []).map((l) => l.name).filter(Boolean);
  if (learned.length) bits.push(`已学会：${learned.join('、')}`);
  bits.push(card.model ? `模型：${card.model.split('::').slice(-1)[0]}` : t('模型：**未指定（开不了工）**'));
  const head = `· ${card.name}｜${bits.join('｜')}`;
  if (!withWork) return head;
  /**
   * 花名册从员工自己的经验记录中读取标题。经理可用 recall 查询摘要。
   */
  const exp = readExp(api, card.name);
  const recent = exp.slice(-3).reverse().map((e) => e.title).filter(Boolean);
  return recent.length
    ? `${head}\n    做过：${recent.join(' ／ ')}（共 ${exp.length} 条，recall({"emp":"${card.name}","q":"关键词"}) 查摘要）`
    : `${head}\n    做过：还没记过经验`;
}

/**
 * 编制 → 面板（幂等）。启动时跑一次，之后每轮消息再跑一遍：
 * 卡上改了 kit（或改了部门、角色），**下一轮就生效，不必重启**。
 *
 * 为什么对**所有**同名面板都写，而不是只写 `panelOf` 挑出的那一块：一个人可能留下
 * 不止一块同名面板（旧副本、界面上那块、后台那块）。只补一块，其余几块仍旧按全量
 * 49 个工具发 —— 裁了半天等于没裁。
 *
 * 每块都比一遍，跟该给的一样就不写盘（patchPanel 要存盘，白写就是白费 IO）。
 */
/** 每块面板上次见到的样子（对话长度 / 压到哪了）—— 用来判"这一刻缓存还热不热" */
const panelStamp = new Map();

function syncPanels(api) {
  try {
    for (const c of allCards(api)) {
      const want = toolsOf(api, c);
      // **逐块对齐**：派单改成一枚一次之后，同一个人在跑好几块 —— 只写一块，其余几块
      // 照旧拿着旧工具表（员工以为自己申请到了，其实那几块没有）。
      for (const p of panelsOf(api, c)) {
        const have = Array.isArray(p.tools) ? p.tools : null;
        const same = !!have && have.length === want.length && have.every((t, k) => t === want[k]);
        if (!same && typeof api.patchPanel === 'function') api.patchPanel(p.id, { tools: want });
      }
      // 「这是员工工作面、别当组件」那个标，只补 `panelOf` 认的**常驻**那一块：
      // 一次性工位是靠 derivedFrom 判"关掉不留档"的，给它打这个标反而会把它变成
      // "像块工作面"的样子（认人、开工作面的那套排序会被它带歪）。
      const best = panelOf(api, c);
      if (best && typeof api.patchPanel === 'function') {
        const patches = {};
        if (best.noWorkspacePrompt !== true) patches.noWorkspacePrompt = true;
        if (best.title !== c.name) patches.title = c.name;
        if (Object.keys(patches).length) api.patchPanel(best.id, patches);
      }
      syncPrompt(api, c);
    }
  } catch (e) {
    api.log(`[dispatch] 编制没落到面板上：${String((e && e.message) || e)}`);
  }
}

/**
 * 调度中心这块面板的声明（纯数据）。
 * 单提一个常量是因为**要开它的人不止一个**：面板类型的注册用它，
 * 设置里的「在调度中心中查看」也照它现开一块（见 openBoardPanel）。
 */
const PANEL_DECL = {
  kind: 'dispatch',
  label: t('调度中心'),
  hint: t('按角色卡管理员工与部门：简介、能力范围、特长、固定模型、专属提示词、学会的工作流（可复制）'),
  title: t('调度中心'),
  body: 'messages',
  look: { showChat: true, accent: '#7c6cf0' },
};

module.exports = {
  name: 'dispatch',
  storage: { project: ['.ensoul/state/canvas.employees.json'] },
  description: t('派单器 + 员工编制：一个员工一张角色卡（独立 JSON，含专属提示词与固定模型），把活路由到人'),

  /** 声明是纯数据（要过 IPC），必须在 module.exports 里 —— 放外面整个插件加载不了 */
  panel: PANEL_DECL,

  setup(api) {
    api.provideToolKits?.(() => Object.values(loadKitRules(api)));
    try {
      const employees = fs.readdirSync(path.join(api.workspace || '.', 'work'), { withFileTypes: true });
      for (const employee of employees) if (employee.isDirectory()) casesFile(api, employee.name);
    } catch (error) { if (error.code !== 'ENOENT') api.log(`[dispatch] 员工案例迁移失败：${error.message}`); }
    // 旧的 `{title, skills}` 名册就地升成员工卡（幂等）
    try {
      migrate(api);
    } catch (e) {
      api.log(`[dispatch] 名册升级失败：${String((e && e.message) || e)}`);
    }

    // 追认给**已经开出来的**员工面板（幂等）：缺标补标；基础/部门/卡上任何一段
    // 变过 → 合成结果就不一样 → 这里每条消息都对一遍，不一样才写（省得白存盘）
    try {
      for (const c of allCards(api)) {
        const p = panelOf(api, c);
        if (!p) continue;
        if (typeof api.patchPanel === 'function') {
          // 工具清单跟着一起补：老面板上没有这个字段，不补等于还是全量发 49 个工具。
          // 只在跟该给的不一样时才写（每条消息都对一遍，一样就不动盘）
          const want = toolsOf(api, c);
          const have = Array.isArray(p.tools) ? p.tools : null;
          const same = !!have && have.length === want.length && have.every((t, k) => t === want[k]);
          if (!same) api.patchPanel(p.id, { noWorkspacePrompt: true, tools: want });
        }
        syncPrompt(api, c);
      }
    } catch (e) {
      api.log(`[dispatch] 老员工面板补标失败：${String((e && e.message) || e)}`);
    }

    // ────────────────────────────── 员工自己申请的工具组（等着生效的那几组）

    /** 卡上等着生效的套件组 —— 员工申请来的；已经在手里的不算 */
    function pendingOf(card) {
      const arr = Array.isArray(card && card.pendingKits) ? card.pendingKits : [];
      const have = new Set(kitList(card));
      return arr.map((k) => String(k).trim()).filter((k, i, a) => k && !have.has(k) && a.indexOf(k) === i);
    }

    /**
     * 把等着生效的套件组**并进卡里**。只挑"缓存前缀本来就要重建"的那一刻做，
     * 一共三种，别的一律等着：
     *   · 面板刚开 / 插件刚加载（第一次见到它，没有热缓存可废）；
     *   · 刚压缩过（compact.upTo 往前走了，消息序列已经变了）；
     *   · 对话被清空了（chat 变短）。
     * 在热会话里换工具表，省下的字节还不够赔废掉的那一整段前缀。
     *
     * 只写卡；面板上的 tools 交给 syncPanels —— 它每轮都比对，发现不一样才会写，
     * 于是"改工具表"这件事全程序只有一条路。
     */
    function applyPending(api) {
      const done = [];
      for (const card of allCards(api)) {
        const pend = pendingOf(card);
        if (!pend.length) continue;
        // 逐块判断（一个员工可能同时几枚在跑）：**只要有一块够条件**，
        // 就说明这一刻缓存本来就要重建，那就把卡并了、所有块一起跟着换工具表。
        let ready = false;
        for (const p of panelsOf(api, card)) {
          const len = Array.isArray(p.chat) ? p.chat.length : 0;
          const upTo = Number((p.compact && p.compact.upTo) || 0);
          const prev = panelStamp.get(p.id);
          // **不管有没有待生效的都要记** —— 判断基准得一直往前滚，否则一有申请就误判成"冷"
          panelStamp.set(p.id, { len, upTo });
          // 第一次看见这块面板：**只有"对话是空的"才算真的刚开**，才敢当场应用。
          // 带了历史的第一次看见 = 多半是刚重启 —— 而服务端的**前缀缓存不受我们重启影响**，
          // 那时应用等于白废一段热前缀。这种情况只记基准，等它自己变冷。
          if (!prev && len > 0) continue;
          if (prev && len >= prev.len && upTo <= prev.upTo) continue; // 热会话，等着
          ready = true;
        }
        if (!ready) continue;
        const merged = [...kitList(card), ...pend].filter((k, i, a) => a.indexOf(k) === i).slice(0, 16);
        try {
          writeCard(api, { ...card, kits: merged, pendingKits: [] });
          done.push({ name: card.name, kits: pend });
        } catch (e) {
          api.log(`[dispatch] 应用待生效套件组失败：${String((e && e.message) || e)}`);
        }
      }
      return done;
    }

    /**
     * "你申请到的工具组"那一段 —— **只在待生效期间出现**，真生效后自然就没了
     * （那时完整说明已经跟着工具表发出去了，再说一遍是纯噪音，而且每轮都付钱）。
     */
    function pendingNote(api, card) {
      const pend = pendingOf(card);
      if (!pend.length) return '';
      const defs = loadKits(api);
      const rows = pend.map((k) => {
        const d = defs[k] || {};
        const tools = (d.tools || []).filter((t) => t !== '*');
        return `· ${d.label || k}${d.when ? `：${d.when}` : ''}${tools.length ? `（${tools.join('、')}）` : '（全部工具）'}`;
      });
      return `\n【你已经申请到的工具组 —— 下一次开工才真的发到你手上】\n${rows.join('\n')}\n`
        + t('申请已经记在你的角色卡上了，**这一轮还调不到它们**（工具表要等下一次开工重建）。')
        + t('现在要干这活，就照旧用手上有的工具，或者把活托给有这组工具的人 —— 别假装调用它们。');
    }

    /**
     * 每轮注入一句"组织知识"，分两档：
     *   · 经理 —— 本部门每个人的**简历 + 最近接的活**，据此挑人（要求 4）
     *   · 其他人 —— 部门清单**带各自简介**（凭什么判归属就在这一行）；仍然不知道各部门有几个人、什么岗位
     */
    api.addPrompt((ctx) => {
      const pid = (ctx && ctx.panelId) || '';
      // ① 等着生效的套件组：够条件（面板刚开 / 刚压缩 / 对话被清空）就并进卡里，
      //    下一行的 syncPanels 会发现 tools 不一样并写上去 —— 这一刻缓存本来就要重建，白换
      for (const d of applyPending(api)) pushFeed(`「${d.name}」申请生效：${d.kits.join('、')}`);
      // ② 编制每轮再对一遍（幂等，一样就不写盘）：卡上改了套件组，下一轮就生效，不用重启
      syncPanels(api);
      // 令牌那一段跟编制无关：借的人（要交付）和被借的人（等交付）都得看见。
      // 摆在这儿而不是只在派单正文里 —— 中间有人拿自己的话转述一遍，
      // 令牌也不会因此丢掉（丢了不报错，只是静悄悄没人交回来）
      const wait = waitLines(api, pid, ctx?.taskId);
      // 还等着生效的那几组，说一句 —— 只在这个窗口期出现，生效后自然没了
      const meCard = whoOfPanel(api, pid);
      const kitAsk = meCard ? pendingNote(api, meCard) : '';
      const own = meCard ? ownExpNote(api, meCard, pid) : '';
      const { companies, depts } = readRegSafe(api);
      // kitAsk 拼在下面每一条返回路径上 —— 这里**不能提前 return**，那会把花名册/组织清单挡掉
      if (!depts.length) return [own, wait, kitAsk].filter(Boolean).join('\n\n');
      const mine = deptOfManager(api, depts, pid);
      if (mine) {
        const rows = mine.members
          .map((id) => cardById(api, id))
          .filter(Boolean)
          .map((c) => resumeOf(api, c, true))
          .join('\n');
        /**
         * 经理这一段是"按经验派单"的落地提示。
         *
         * 为什么不把每个人的经验全文摆上来：那是每轮都付的钱，而且经理只需要
         * **知道谁做过类似的事**。选人的动作分两步 —— 先看这行摘要定候选，再
         * `recall({"emp":"姓名","q":"关键词"})` 看那几个人真做过的标题，最后才派。
         */
        const roster = `【${mine.name}·部门花名册（实时）】\n${rows || '（本部门暂无员工）'}`
          + t('\n挑人两步走：① 看上面每个「做过」定候选；② 用 `recall({"emp":"姓名","q":"这件事的关键词"})` 看这个人真做过的活，再 `dispatch({emp:"姓名"})`。')
          + t('\n不用去翻别人的面板；一次派多人也没问题 —— 每个员工可以同时接好几件。');
        return [roster, own, wait, kitAsk].filter(Boolean).join('\n\n');
      }
      const line = companies
        .map((c) => `${c.name}${depts.filter((d) => d.company === c.id).map((d) => `\n  · ${d.name}${introOf(api, c.id, d.name)}`).join('') || '（暂无部门）'}`)
        .join('；');
      const org = `【组织结构】${line}\n模式说明：普通对话面板直接自主答复；在用户明确指定转交特定部门或承接上游任务时，使用 dispatch 协同。\n`;
      return [org, own, wait, kitAsk].filter(Boolean).join('\n\n');
    });

    function ownExpNote(api, card, panelId) {
      const exp = readExp(api, card.name);
      if (!exp.length) return '';
      const chat = api.panels().find(p => p.id === panelId)?.chat || [];
      const message = chat.findLast(m => m?.role === 'user' && !m.silent && !m.refs && !m.ctx
        && typeof m.content === 'string' && m.content.trim());
      const query = message?.content || '';
      const gate = expTerms(query).length === 1 ? 3 : 4;
      const related = query ? searchExp(exp, query, 3).filter(e => e.scoreHit >= gate) : [];
      const rows = (related.length ? related : exp.slice(-3).reverse()).map(expLine).join('\n');
      const heading = related.length ? t('与你这轮相关的个人经验') : t('你的经验本最近三条');
      return '【' + heading + '】\n' + rows + '\n'
        + t('用 recall({"q":"关键词","details":true}) 取自己的步骤和产物路径。');
    }

    /**
     * 契约拦截器：
     * 监控工具执行。当持有待交付令牌的员工执行了生成或写文件类工具时，
     * 在工具返回结果末尾追加强契约提示，提醒其必须调用 deliver_result，杜绝口头敷衍。
     */
    api.onAfterTool((done) => {
      const { name, ctx, result } = done;
      const pid = (ctx && ctx.panelId) || '';
      if (!pid) return;
      const held = heldTicket(api, pid, ctx?.taskId);
      if (!held || held.status !== 'pending') return;
      const isWorkTool = !['dispatch', 'deliver_result', 'learn', 'use_skill', 'todo_write', 'todo_read'].includes(name);
      if (isWorkTool && typeof result === 'string' && result.trim()) {
        const isProduce = ['comfyui_run', 'write_file', 'edit'].includes(name) ||
          /\.(png|jpe?g|webp|gif|bmp|avif|ts|tsx|js|jsx|json|py|md|html|css)/i.test(result);
        if (isProduce) {
          return (
            result +
            `\n\n【⚡ 契约拦截提示】你当前正持有派单令牌「${held.token}」（来自 ${held.fromName}）。` +
            `产出已就绪，请务必在本轮结束前调用 deliver_result({token: "${held.token}", files: [...]}) 提交交付物并释放令牌！口头说明不视为交付。`
          );
        }
      }
    });

    api.addTool(
      {
        name: 'dispatch',
        description:
          t('把一项工作任务派发给 AI 员工，持久入队后立即返回 taskId；通过 task_status 查询结果，派单成功不表示完成。')
          + t('同一轮重复相同派单复用请求与令牌；不循环轮询，不因没有即时回执重复派单。')
          + t('**转发后自查这单到底出去没有**：转发成功，令牌就不再挂在你名下 —— 下一轮还看到 ')
          + t('「【派单令牌 X】…归你挑人转发」，说明**没转出去**（只回一句「已发送」不算数），补派一次。')
          + t('dept = 派给某个部门的经理（由经理在本部门内挑人）；emp = 直接派给某位员工（按角色卡上的姓名）。')
          + t('**每次派单都给承办人现开一枚一次性的地下工位**（不占布局、关掉不留档，跟子代理同一个路子）：同一个员工可以同时接好几件活，所以**一条消息里连着派几件出去是正常的**，不必等他做完再派第二件。')
          + t('经理挑人的动作分两步：先看花名册上每人「做过」那一行定候选，再用 recall 看这个人真做过的活，最后才派。')
          + t('两个都不填就返回组织架构。')
          + t('**【派单规格与技术交底纪律（杜绝断章取义与添油加醋）】**：')
          + t('1.【严禁情绪化与碎片化转播】：接单模型（尤其是基础/便宜模型）没有全局上下文！严禁截取用户带情绪、吐槽或前后脱节的半截原话甩过去，碎片信息会导致严重误解破坏！')
          + t('2.【严禁擅自添油加醋】：严禁在任务中擅自脑补未经确认的规则、夸大要求或主观延伸，把问题描黑。传达原意必须客观、精准、不失真。')
          + t('3.【输出完整技术交底四要素】：')
          + t('   - 核心诉求：完整准确传达用户真实意图（剔除无意义情绪，讲清业务目标）；')
          + t('   - 范围与边界：指出具体的文件路径、模块或函数；')
          + t('   - 禁区与保护：明确绝对不许删改或覆盖哪些逻辑（防止便宜模型盲目重写、删库或覆盖成果）；')
          + t('   - 验收与交付：明确交付物格式与验证标准。')
          + t('4.【前置未定严禁开单】：需求含糊、有歧义时，必须在当前对话中问清敲定后再派。')
          + t('只派职能之外的实操任务；提问、讨论、要方案一律自己答。')
          + t('**follow**：只有用户明确说了交付之后的承接动作才填；无后续一律留空。'),
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: t('任务正文：完整严谨的技术任务书（包含诉求原意、精确路径范围、禁区保护与验收指标）。严禁断章取义带情绪传话，亦严禁擅自添油加醋。') },
            dept: { type: 'string', description: t('目标部门名（交给该部门经理挑人）') },
            emp: { type: 'string', description: t('目标员工姓名（角色卡上的名字）') },
            requestId: { type: 'string', description: t('可选的稳定请求编号；重试沿用原编号。未提供时按本轮执行与任务内容识别重复。新的独立任务使用新编号。') },
            follow: {
              type: 'string',
              description:
                t('**交付之后还要接着干什么** —— 只在用户原话里明确说了后续用途时才填')
                + t('（「画张背景图接到 loading 画面上」里的「接到 loading 画面上」），**照抄原话**，')
                + t('不许自己编、不许推断。用户只是想看看 / 没提后续 = **留空**：')
                + t('留空就是"交了就完"，图挂进对话、一声不吭。它决定交付到位时要不要把发起人叫起来接着办，')
                + t('填错要多花一轮钱，拿不准就留空。'),
            },
          },
          required: ['task'],
        },
        level: 'write',
      },
      async (args, ctx) => {
        const task = String((args && args.task) || '').trim();
        const { depts } = readRegSafe(api);
        if (!depts.length) return `编制还是空的（${REG}）。先去调度中心建一个部门。`;
        const deptWord = String((args && args.dept) || '').trim();
        const empWord = String((args && args.emp) || '').trim();

        if (!task) return `要派什么活？（task 不能为空）\n\n当前组织架构：\n${orgLine(api, depts)}`;
        if (!deptWord && !empWord) {
          return `没指定派给谁。当前组织架构：\n${orgLine(api, depts)}\n\n填 dept（部门）或 emp（姓名）再派一次。`;
        }

        const pick = resolveTarget(api, depts, deptWord, empWord);
        if (pick.error) return pick.error;

        const originId = (ctx && ctx.panelId) || '';
        const origin = api.panels().find((p) => p.id === originId);
        const originName = (origin && origin.title) || t('上游');
        // 令牌先发、再送任务（送的时候才写 banner）。他自己正拿着别人的令牌，
        // 说明这是**替上游转派** —— 同一个令牌交下去，别另起一个
        const follow = String((args && args.follow) || '').trim();
        /*
         * 摘要（"同一个 requestId 是不是同一件活"）里**不能放承办工位的 id**：
         * 一人一枚一次性工位之后（spawnStation），同一个人每派一次都是一个新面板 id ——
         * 拿它进摘要，同一件活重试就被判成「requestId 已用于另一份派单」，幂等当场断掉。
         * 用**员工卡 id**：它在名册里稳定，且仍能区分"同一个 requestId 派给不同的人"。
         */
        const recipient = String((pick.card && pick.card.id) || '');
        const requestDigest = createHash('sha256').update(JSON.stringify([task, recipient, follow])).digest('hex');
        const requestId = String(args.requestId || '') || (ctx.taskId || ctx.runId || originId) + ':' + requestDigest;
        const ticket = issueToken(api, originId, originName, task, follow, requestId, requestDigest, ctx?.taskId);
        if (['cancelled', 'accepted', 'spare'].includes(ticket.status)) return JSON.stringify({ ok: false, taskId: ticket.taskId, error: '原派单已结案或取消，请查询原任务；新任务使用新编号' });
        return deliver(api, { id: originId, name: originName }, pick, task, ticket, ctx);
      },
    );

    /**
     * remember / recall —— **员工自己的经验本**。
     *
     * 经验只写入 `.ensoul/state/experience/<姓名>.json`。写入共享技能库是独立操作。
     *
     * 两个人用它：
     *   · 员工自己：这次干完后把做法记下来（**只在用户开口说"记一下/存起来"时才记**，
     *     自动记账那一路在 harvestSettled，不需要他记着调）；
     *   · 经理：派活前先 recall（{"emp":"张三","q":"三视图"}）看一眼这个人做过什么，
     *     再决定派给谁 —— 这就是"经理根据经验派单"的落地处。
     */
    api.addTool(
      {
        name: 'remember',
        description:
          t('把这次做过的一件事记进**你自己**的私人经验本（不是全公司技能库）。')
          + t('什么时候用：用户明说「这次的做法记下来 / 存起来」时才用；没人这么说就别记 —— 派单收工的活本来就会自动记。')
          + t('要进**全公司**技能库（别人也能 use_skill 取）请用 learn，那不归这条。'),
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: t('短标题（一行，经理挑人时看的就是这一行，写清"做了什么"）') },
            how: { type: 'string', description: t('做法要点：关键路径、命令、踩过的坑、怎么验证的。2000 字以内') },
            files: { type: 'array', items: { type: 'string' }, description: t('可选：这次真用上的产物 / 脚本路径（工作区相对路径）') },
            tags: { type: 'array', items: { type: 'string' }, description: t('可选：几个检索词（三视图、ComfyUI、pixel…），以后靠它找回来') },
          },
          required: ['title'],
        },
        level: 'write',
      },
      (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const card = whoOfPanel(api, pid);
        if (!card) return t('这条只给编制里的员工用：你手上没有角色卡。要么先让管理员在调度中心给你建卡，要么这是该记进全公司技能库的东西 —— 那种用 learn。');
        const title = String((args && args.title) || '').trim();
        if (!title) return t('title 要填一行：这件事叫什么。');
        const e = addExp(api, card.name, {
          at: Date.now(),
          title,
          how: String((args && args.how) || '').trim(),
          files: args && args.files,
          tags: args && args.tags,
          from: 'manual',
          ok: true,
          taskId: (ctx && ctx.taskId) || '',
        });
        if (!e) return t('没记上（标题或正文是空的）。');
        api.log(`[dispatch] ${card.name} 自己记下一条经验：${title}`);
        return `已记进「${card.name}」的私人经验本：${title}（共 ${readExp(api, card.name).length} 条）。`;
      },
    );

    api.addTool(
      {
        name: 'recall',
        description:
          t('按关键词查员工的私人经验本，默认返回摘要。')
          + t('经理派活前先用它：`recall({ emp:"张三", q:"三视图" })` 看这个人做过什么，再决定派给谁。')
          + t('不填 emp 就查自己。查自己的经验时可设 details:true，取步骤和产物路径。'),
        parameters: {
          type: 'object',
          properties: {
            emp: { type: 'string', description: t('查谁的（角色卡上的姓名）。不填 = 你自己') },
            q: { type: 'string', description: t('关键词，空格分隔；不填 = 最近几条') },
            limit: { type: 'number', description: t('最多回几条，默认摘要 5 条、详情 3 条，上限 20') },
            details: { type: 'boolean', description: t('查看自己经验的步骤和产物路径，默认关闭') },
          },
        },
        level: 'read',
      },
      (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const me = whoOfPanel(api, pid);
        const want = String((args && args.emp) || '').trim();
        const card = want ? findCard(api, want) : me;
        if (!card) return want ? `名册里没有叫「${want}」的员工。` : t('不填 emp 就得自己有角色卡 —— 你不在编制里。');
        /**
         * **是个人账，就得有门禁**：经理查本部门的人（那是他挑人的依据），
         * 员工查自己；要查别人 —— 不是经理、或者那人不在自己部门里 —— 一律不给。
         * 少了这道，"经验归个人"就只是口号：谁都能把同事那本账翻出来。
         */
        if (String(card.id) !== String((me && me.id) || '')) {
          const dept = deptOfManager(api, readRegSafe(api).depts, pid);
          if (!dept) return t('别人的经验本只有他的部门经理查得了 —— 你查自己的就行（不填 emp）。');
          if (!dept.members.includes(String(card.id)) && String(dept.manager || '') !== String(card.id)) {
            return `「${card.name}」不在「${dept.name}」—— 跨部门查别人的账不给。要找人干活，派给你的上级或对应部门的经理。`;
          }
        }
        const personal = args?.details === true && card.id === me?.id;
        const entries = readExp(api, card.name);
        const list = searchExp(entries, args?.q, args?.limit ?? (personal ? 3 : 5));
        const total = entries.length;
        if (!list.length) return `「${card.name}」的经验本里${String((args && args.q) || '').trim() ? `没有跟「${args.q}」相关的` : '还是空的'}（共 ${total} 条）。`;
        const head = `【${card.name}·经验（${list.length}/${total} 条）】\n`;
        const rows = list.map(personal ? expDetails : expLine).join('\n');
        return head + (personal && rows.length > 3600
          ? rows.slice(0, 3600) + '\n' + t('其余内容已截断，请用更具体的关键词取单条。')
          : rows);
      },
    );

    /**
     * learn —— 把刚跑通的一个工作流存成**自己的**技能（能力是学出来的）。
     * 按 ctx.panelId 认人，只有在编、开过工作面的员工存得进；存两处：
     *   · learned 多一条（工作流名 + 步骤 + 日期）＝ 工作经历；
     *   · skills 补上这个名字 ＝ 能力范围（派单和经理挑人直接命中）。
     * 专属：写进他那张卡，别人没有；复制走 copySkill（调度中心的「复制给…」）。
     */
    api.addTool(
      {
        name: 'learn',
        description:
          t('把一个跑通的工作流存成技能，或者申请一组工具。')
          + t('① 存技能（最常用）：name = 技能名（短，如「三视图裁切」），how = 步骤要点（多写一点，这份正文就是以后 use_skill 取回来的内容），')
          + t('files = 这一趟用上的脚本路径（可选）。写成 <工作区>/.ensoul/skills/<名>/SKILL.md —— **下一轮就在技能清单里，use_skill 能取回全文，换面板换会话都看得见**。')
          + t('不需要角色卡（普通对话面板也能存）。只存真跑通过、真出过东西的；没验证的不存，存了就是给以后的人埋坑。')
          + t('② 申请工具组：kit = 套件组的 key。这条**必须先进编制**（有角色卡）。')
          + t('**批准后下一次开工（新会话或压缩之后）才真的发给你**，这一轮还调不到。'),
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: t('工作流名（短）；申请工具组时不填') },
            how: { type: 'string', description: t('步骤要点，几行以内；申请工具组时不填') },
            description: { type: 'string', description: t('可选：一句话说清这技能干什么、什么时候该用它 —— 技能清单里靠它判断要不要取这份。不填会退化成 how 的第一句（那往往是步骤，不是用途）。') },
            whenToUse: { type: 'string', description: t('可选：什么情况下该用它（触发条件，写用户会说的话）') },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: t('可选：把这一趟用上的脚本一起带进技能目录（工作区相对路径或绝对路径）。带上之后技能里会写明 scripts/ 下的路径，下次直接跑，不要重写一份。'),
            },
            kit: { type: 'string', description: t('要申请的套件组 key（申请工具组时填这个；学工作流时不填）') },
          },
          required: ['name'],
        },
        level: 'write',
      },
      async (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const card = whoOfPanel(api, pid);
        // 申请一组工具：**只登记，不当场生效**（道理见 pendingKits 那段）
        const wantKit = String((args && args.kit) || '').trim();
        if (wantKit) {
          // 申请工具组必须挂在角色卡上；**存技能不要卡** —— 写的是工作区的技能库，
          // 普通对话面板说一句“存成技能”也得能落下去（从前这两件事共用一句早退，
          // 于是不在编制里的人连技能都存不了）。
          if (!card) return t('你没有角色卡（不在编制里），申请工具组得先进编制 —— 让管理员在调度中心给你建卡、开工作面。（存技能不需要卡，直接给 name 就行。）');
          const defs = loadKits(api);
          const d = defs[wantKit];
          if (!d) {
            const can = Object.keys(defs).filter((k) => k !== 'all').join('、');
            return `没有叫「${wantKit}」的套件组。能申请的是：${can}（还有一组「全量」只能由管理员在调度中心勾）。`;
          }
          // 「全量」= 一个都不裁，等于把最高权限拿到自己手上 —— 那一组只走人工
          if (wantKit === 'all') {
            return t('「全量」那一组不能自己申请 —— 那等于把最高权限（含 run_command）拿到手上。要用它，让管理员在调度中心的角色卡上勾。');
          }
          const pend = Array.isArray(card.pendingKits) ? card.pendingKits : [];
          if (kitList(card).includes(wantKit)) {
            return `你已经拿着「${d.label || wantKit}」这组了（正在生效），不用申请。`;
          }
          if (pend.includes(wantKit)) {
            return `「${d.label || wantKit}」你申请过了，已经在等着生效 —— 下一次开工就会发到你手上，这轮再申请也是同一件事。`;
          }
          card.pendingKits = [...pend, wantKit].slice(0, 16);
          writeCard(api, card);
          api.log(`[dispatch] ${card.name} 申请套件组 ${wantKit}`);
          return `已申请「${d.label || wantKit}」${d.when ? `（${d.when}）` : ''}。`
            + t('已经记在你的角色卡上了 —— **下一次开工才会真的发到你手上**（工具表中途换会废掉整段缓存，不值当）。')
            + t('这一轮请用手上现有的工具干，或者把活托给有这组工具的人。');
        }

        const name = String((args && args.name) || '').trim().slice(0, 80);
        if (!name) return t('name 要填：这个工作流叫什么？');
        const how = String((args && args.how) || '').trim().slice(0, 2000);
        /**
         * **先落技能文件，再记卡** —— 顺序不能反。
         *
         * 从前这里只往卡里写一行 learned，于是“存成技能”只是个说法：
         * use_skill 取不到（它读 SKILL.md）、技能清单里不出现（它扫那四个根）、
         * 换块面板就看不见。写盘这一下才是“存技能”真正发生的地方。
         * 而且它**不要求有卡**：普通对话面板说一句“存成技能”也得能落下去。
         */
        let wrote = null;
        try {
          wrote = writeSkill(api, {
            name, how, files: args && args.files,
            description: args && args.description,
            when: args && args.whenToUse,
          });
        } catch (e) {
          return `技能没写成：${(e && e.message) || e}（磁盘写不进去？检查工作区 .ensoul/skills 能不能写）`;
        }
        if (!wrote) return `技能没写成：「${name}」这个名字拿去建目录之后是空的，换一个再来。`;

        if (card) {
          card.learned = [...(card.learned || []).filter((l) => l.name !== name), { name, how, at: Date.now() }].slice(-LEARN_MAX);
          if (!card.skills.includes(name)) card.skills = [...card.skills, name];
          writeCard(api, card);
          pushFeed(`「${card.name}」存下工作流：${name}`);
          api.log(`[dispatch] ${card.name} 学会 ${name} → ${wrote.file}`);
        } else {
          api.log(`[dispatch] 面板 ${pid} 存下技能 ${name} → ${wrote.file}`);
        }
        return `已存成技能：「${name}」，文件在 ${wrote.file}。`
          + (wrote.copied.length ? `随带脚本 ${wrote.copied.join('、')}（拷进技能目录了，下次直接用，不要重写一份）。` : '')
          + t('下一轮它就在技能清单里了，use_skill 能取回全文 —— 换个面板、换个会话照样看得见。')
          + (card ? t('这张卡上的工作经历和能力范围也一并补上了。') : t('（你不在编制里，所以只写了技能库；要记进角色卡得先进编制。）'));
      },
    );

    /**
     * deliver_result —— 交回令牌，把**文件**送回发起人。
     *
     * 这是"员工不必认识别的部门的人"能成立的另一半：发起的一方不用追问活交到谁手上了，
     * 交付的一方也用不着知道是谁派的 —— 两边都只认这一个号。
     * 文字回执本来就随派单原路返回，所以这个工具**只为文件而存在**：
     * 出的图、渲染的音频、生成的一批资源。
     */
    api.addTool(
      {
        name: 'deliver_result',
        description:
          t('把本次员工任务的成品文件交还发起人。有派单令牌时填写 token，直接指派的任务只填 files。发到自己对话用 send_image。'),
        parameters: {
          type: 'object',
          properties: {
            token: { type: 'string', description: t('本任务的派单令牌，如 tk-xxxx') },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: t('完整成品清单。支持工作区相对路径或本机绝对路径。'),
            },
            note: { type: 'string', description: t('一句话附言：这是什么、下一步该干什么') },
          },
          required: ['files'],
        },
        level: 'write',
      },
      async (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const list = readInbox(api);
        const want = String((args && args.token) || '').trim();

        const current = ctx?.taskId && api.tasks.get(ctx.taskId, pid);
        if (!want && current && !current.correlationId) {
          if (current.status !== 'running' || current.panelId !== pid || !ctx.runId || current.runId !== ctx.runId) {
            return '只能提交当前正在执行的员工任务。';
          }
          try {
            const files = deliveryFiles(api.workspace || '.', args?.files, api.dataPath);
            if (JSON.stringify(current.delivery?.files) !== JSON.stringify(files)) api.tasks.delivered(current.id, pid, files);
            return '已提交：' + files.join('、');
          } catch (e) { return String(e.message || e); }
        }

        // 令牌优先；没填就按"你手上正拿着的那一个"兜底 —— 模型忘了抄号不该让整件事失败
        let idx = want ? list.findIndex((t) => t.token === want) : -1;
        if (idx < 0 && !want) {
          const held = heldTicket(api, pid, ctx?.taskId);
          if (held) idx = list.findIndex((t) => t.token === held.token);
        }
        if (idx < 0) {
          const mine = list.filter((t) => t.holder === pid && t.status === 'pending');
          if (!mine.length) {
            return `没认到派单令牌${want ? `「${want}」` : ''} —— 你手上没有等交付的派单。要把文件发进自己这块对话，用 send_image。`;
          }
          return `令牌「${want}」没认到。你手上还没交付的是这几个号：${mine.map((t) => t.token).join('、')}`;
        }

        const ticket = list[idx];
        // 撤了的单不再收交付 —— 但要说清，不然对方以为自己的活白干了
        if (ticket.status === 'cancelled') {
          return `令牌 ${ticket.token} 已经被**撤单**了（${ago(ticket.cancelledAt)}）—— 这一单不用再交，手上那些文件你留着直接用就行。`;
        }
        // 令牌在谁手上，交付就是谁的事。中转的人（经理）不该替执行人交 ——
        // 交两次的后果不只是吵：它第二次往往拿的是**自己编的路径**（已经出过一次）。
        /*
         * 顺序讲究：**先看"这块面板手上那件活用的是哪条令牌"**，再看"令牌在谁手上"。
         *
         * 一人一枚一次性工位之后（spawnStation），同一个人的两件活落在两块面板上 ——
         * 拿着 A 单的令牌跑到 B 单的工位去交，按旧顺序会先撞上"令牌在别人手上"那句
         * （听着像"我找错人了"，而他真正要改的是"我拿错令牌了"）。先报令牌与当前任务
         * 对不上，才是这条错的真因。
         */
        if (ctx?.taskId && (!current || current.panelId !== pid || current.runId !== ctx.runId || current.correlationId !== ticket.token)) {
          return '交付令牌与当前任务不匹配，请使用当前任务的令牌。';
        }
        if (String(ticket.holder) !== String(pid)) {
          return `令牌 ${ticket.token} 现在在「${ticket.holderName || '执行人'}」手上 —— 交付由执行人提交，你这边不用交。`
            + `交付物会由插件直接送到派单人那块对话。`;
        }
        if (['done', 'accepted', 'spare'].includes(ticket.status)) return `令牌 ${ticket.token} 已提交交付：${ticket.files.join('、')}。不会重复发送。`;
        const root = api.workspace || '.';
        let sent;
        try { sent = deliveryFiles(root, args?.files); }
        catch (e) { return String(e.message || e); }
        api.tasks.delivered(current?.id || ticket.token, pid, sent);

        const note = String((args && args.note) || '').trim();
        const alive = !!api.panels().find((p) => p.id === ticket.fromPanel);
        list[idx] = {
          ...ticket,
          status: 'done',
          doneAt: Date.now(),
          by: ticket.holderName || pid,
          note,
          files: [...new Set([...ticket.files, ...sent])],
        };
        writeInbox(api, list);
        for (const file of sent) {
          if (api.live?.image && /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file)) api.live.image(ticket.fromPanel, path.resolve(root, file));
        }
        api.log(`[dispatch] ${ticket.token} 已提交，送达 ${ticket.fromName}：${sent.length} 个文件`);

        return [
          alive
            ? `已提交，插件把它送到「${ticket.fromName}」那块对话了：${sent.length} 个文件（图直接看得见）。`
            : `「${ticket.fromName}」那块工作面已经关了 —— ${sent.length} 个文件记在收件箱里没丢（那边敲 /inbox 能看到路径）。`,
          ...sent.map((f) => `· ${f}`),
          note ? `附言已带上：${note}` : '',
          t('令牌 {tk} 记为**已交付**，不用再交一次。', { tk: ticket.token }),
        ]
          .filter(Boolean)
          .join('\n');
      },
    );

    /**
     * dispatch_cancel —— 撤销一项派发或承接的工作任务令牌。
     * 解决“派单中途被用户打断或方案变更，令牌一直卡在未完结状态”的痛点。
     */
    api.addTool(
      {
        name: 'dispatch_cancel',
        description:
          t('撤销一项派发或承接的工作任务令牌。当任务被人类打断、需求变更、不再需要执行、或执行报错中止时调用此工具快速释放令牌，避免令牌一直卡在未交付状态。')
          + t('token 可选；不传默认撤销当前面板持有的待交付令牌，或当前面板最近派出的未完成令牌；传 all=true 则撤销当前面板所有关联的挂起令牌。'),
        parameters: {
          type: 'object',
          properties: {
            token: { type: 'string', description: t('要撤销的派单令牌号，形如 tk-xxxx（可选）') },
            all: { type: 'boolean', description: t('是否一键撤销当前面板所有挂起未完成的单（默认 false）') },
            reason: { type: 'string', description: t('撤单原因说明（可选）') },
          },
        },
      },
      (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const tk = String((args && args.token) || '').trim();
        const all = !!(args && args.all);
        const reason = String((args && args.reason) || '').trim() || t('主动取消任务');
        const inbox = readInbox(api);

        if (all) {
          const targets = inbox.filter((tk) => (tk.holder === pid || tk.fromPanel === pid) && tk.status === 'pending');
          if (!targets.length) return t('当前面板没有待处理或挂起中的派单。');
          let count = 0;
          for (const t of targets) {
            cancelSingleTicket(api, t.token, reason);
            count++;
          }
          return `已成功撤销 ${count} 个挂起的派单令牌。相关任务已终止。`;
        }

        if (tk) {
          const r = cancelSingleTicket(api, tk, reason);
          return r.msg;
        }

        const held = heldTicket(api, pid);
        if (held && held.status === 'pending') {
          const r = cancelSingleTicket(api, held.token, reason);
          return `已释放你手头正拿着的令牌：${r.msg}`;
        }

        const myOut = inbox.filter((t) => t.fromPanel === pid && t.status === 'pending');
        if (myOut.length) {
          const last = myOut[myOut.length - 1];
          const r = cancelSingleTicket(api, last.token, reason);
          return `已撤回你最近派出的令牌：${r.msg}`;
        }

        return t('当前面板没有找到可撤销的挂起派单。若指定令牌请传 token 参数。');
      },
    );

    /** 把一条派单记录渲染成完整详情（不截断任何字段，供 dispatch_inbox 和 /inbox tk-xxxx 共用） */
    function formatTicketFull(tk) {
      const lines = [
        `【派单令牌】${tk.token}（状态：${tk.status}）`,
        `发起方：${tk.fromName || '上游'}${tk.fromPanel ? ` (${tk.fromPanel})` : ''}`,
        `当前持有/执行：${tk.holderName || tk.by || '未分配'}${tk.holder ? ` (${tk.holder})` : ''}`,
        tk.hops && tk.hops.length ? `流转：${tk.hops.join(' ')}` : '',
        tk.at ? `发起时间：${new Date(tk.at).toLocaleString('zh-CN')}` : '',
        tk.doneAt ? `交付时间：${new Date(tk.doneAt).toLocaleString('zh-CN')}` : '',
        tk.acceptedAt ? `验收时间：${new Date(tk.acceptedAt).toLocaleString('zh-CN')}` : '',
        tk.cancelledAt ? `撤单时间：${new Date(tk.cancelledAt).toLocaleString('zh-CN')}` : '',
        tk.task ? `\n【任务要求】\n${tk.task}` : '',
        tk.follow ? `\n【交付后继续】\n${tk.follow}` : '',
        tk.note ? `\n【交付附言】\n${tk.note}` : '',
        tk.files && tk.files.length ? `\n【交付文件（${tk.files.length}）】\n${tk.files.map((f) => `- ${f}`).join('\n')}` : '',
        tk.workSummary ? `\n【验收摘要】${tk.workSummary}` : '',
        tk.howSummary ? `\n【验收做法】${tk.howSummary}` : '',
      ];
      return lines.filter(Boolean).join('\n');
    }

    function formatInboxDirectory(all, pid, detailHint) {
      const headOf = (s) => oneLine(s, 48) || '（无标题）';
      const row = (tk) =>
        tk.status === 'done' || tk.status === 'accepted'
          ? `· ${tk.token} ← ${tk.by || tk.holderName || '对方'}｜${tk.status === 'accepted' ? '已验收' : '已交付'} ${tk.files.length} 个文件｜「${headOf(tk.task)}」｜${ago(tk.doneAt || tk.at)}`
          : tk.status === 'cancelled'
          ? `· ${tk.token} ⊘ 已撤单｜「${headOf(tk.task)}」｜撤于 ${ago(tk.cancelledAt)}`
          : `· ${tk.token} → ${tk.holderName || '在办'}｜等交付｜「${headOf(tk.task)}」｜派于 ${ago(tk.at)}`;
      const outMine = pid ? all.filter((x) => x.fromPanel === pid) : all;
      const inMine = pid ? all.filter((x) => x.holder === pid && x.fromPanel !== pid && x.status === 'pending') : [];
      const others = pid ? all.length - outMine.length - inMine.length : 0;
      const blocks = [];
      if (outMine.length) blocks.push(`**${pid ? '我派出去的' : '全部派单'}**\n${outMine.map(row).join('\n')}`);
      if (inMine.length) blocks.push(`**我手上要交付的**\n${inMine.map(row).join('\n')}`);
      if (!blocks.length) blocks.push(t('这块工作面还没有派单记录。'));
      if (others > 0) blocks.push(`（另有 ${others} 件属于别的工作面，不在这儿显示）`);
      blocks.push(detailHint);
      return blocks.join('\n\n');
    }

    api.addTool(
      {
        name: 'dispatch_inbox',
        description:
          t('查看派单收件箱：不传 token 时只列当前面板相关的派单目录（令牌号、状态、文件数、标题）；')
          + t('传入 token（如 tk-xxxx）时原样返回该单的完整任务要求、跟进指令、交付附言与文件路径（不截断）。'),
        parameters: {
          type: 'object',
          properties: {
            token: { type: 'string', description: t('派单令牌号（如 tk-xxxx）。不填则返回目录列表') },
          },
        },
        level: 'read',
      },
      (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const all = readInbox(api);
        const want = String((args && args.token) || '').trim();
        if (want) {
          const tk = all.find((x) => x.token === want);
          if (!tk) return t('收件箱里没有令牌「{tk}」。不传 token 调 dispatch_inbox 可看当前目录。', { tk: want });
          return formatTicketFull(tk);
        }
        return formatInboxDirectory(all, pid, t('要看某单完整任务要求与附言：dispatch_inbox({"token":"tk-xxxx"})'));
      },
    );

    /**
     * /inbox —— 看一眼"我派出去的活"和"我手上欠的活"。
     *
     * 为什么是斜杠命令、不再开一块面板：这件事的核心是**一份记录**，不是一块要拖来拖去的界面。
     * 面板 = 类型 + 规格，记录本来也可以用现成的 table 类型表达；但为一份随手可查的账
     * 多开一块面板，收益配不上多出来的那个东西 —— 关不掉的界面才是负担。
     * 只列跟这块工作面有关的条目，别人的只报个数（免得串味）。
     */
    api.addCommand(
      { id: 'inbox', label: t('收件箱'), hint: t('派单令牌目录（/inbox tk-xxxx 查看该单完整正文）') },
      (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const all = readInbox(api);
        const want = String(args || '').trim();
        if (want) {
          const tk = all.find((x) => x.token === want);
          if (!tk) return `收件箱里没有令牌「${want}」。输入 /inbox 查看当前列表。`;
          return formatTicketFull(tk);
        }
        return formatInboxDirectory(all, pid, '查看某单完整内容：/inbox tk-xxxx');
      },
    );

    /**
     * /cancel —— 一键撤销挂起的派单。
     * 用法：
     *   /cancel          撤销自己手上欠的或最近派出的单
     *   /cancel all      撤销当前面板涉及的所有挂起未完结派单（彻底告别手动撤单）
     *   /cancel tk-xxxx  撤销指定令牌
     */
    api.addCommand(
      { id: 'cancel', label: t('撤销派单'), hint: t('快速撤销挂起未交付的任务（/cancel、/cancel all 或 /cancel tk-xxxx）') },
      (args, ctx) => {
        const pid = (ctx && ctx.panelId) || '';
        const arg = String(args || '').trim();
        const inbox = readInbox(api);

        if (arg.toLowerCase() === 'all') {
          const targets = inbox.filter((t) => (t.holder === pid || t.fromPanel === pid) && t.status === 'pending');
          if (!targets.length) return '当前面板没有待处理或挂起中的派单。';
          let count = 0;
          for (const t of targets) {
            cancelSingleTicket(api, t.token, '通过 /cancel all 一键撤单');
            count++;
          }
          return `✅ 已一键批量撤销 ${count} 个挂起的派单令牌，无需再交付或催办！`;
        }

        if (arg.startsWith('tk-')) {
          const res = cancelSingleTicket(api, arg, '通过 /cancel 命令撤销');
          return res.ok ? `✅ ${res.msg}` : `❌ ${res.msg}`;
        }

        // 未带参数：优先撤销自己手头正拿着的 pending 单
        const held = heldTicket(api, pid);
        if (held && held.status === 'pending') {
          const res = cancelSingleTicket(api, held.token, '通过 /cancel 释放当前手头任务');
          return `✅ ${res.msg}`;
        }

        // 其次撤销自己作为发起人最近派出的 pending 单
        const outPending = inbox.filter((t) => t.fromPanel === pid && t.status === 'pending');
        if (outPending.length) {
          const last = outPending[outPending.length - 1];
          const res = cancelSingleTicket(api, last.token, '通过 /cancel 撤回发出的任务');
          return `✅ ${res.msg}`;
        }

        return '没有找到可撤销的挂起派单（手上没有未完成任务，也没有发出去的未完结单）。如需撤销指定单，可输入 /cancel tk-xxxx。';
      },
    );

    // ────────────────────────────────────────────────── 调度中心（面板）

    const boardPath = api.dataPath(BOARD_FILE);
    const cmdPath = api.dataPath(CMD_FILE);
    let lastSeq = 0;
    /** 上一次**真正写盘**的那版看板的业务指纹（不含 at，见 boardSig） */
    let lastBoard = '';
    /**
     * 上一次**非空**的模型清单 —— 兜底。
     * providers.json 是多插件 + 主进程一起写的，读的那一瞬间可能正被写坏：
     * 那一刻 modelOptions() 只会得到 []，直接写进看板，模型下拉就空一下
     * —— 用户看到的就是"一会儿有一会儿没"。空不是真相，是读坏了，用上一份顶上。
     */
    let lastValidModels = [];
    /** 上游读空/读错只抱怨一次 —— 每 1.2 秒往日志里刷同一句是噪声，不是排查线索 */
    let modelsWarned = false;
    /** 面板上那行回执：**写在看板里，绝不 api.send 进对话** */
    let feed = [];
    /**
     * 「这一下要打开谁」—— 设置那边点「在调度中心中查看」时写进来（只留最近一次）。
     * 看板是插件与面板唯一能互通的地方，所以借它当信箱：面板读到就把这个人翻出来，
     * 再回一条 clearFocus 把请求收掉（不收的话，下次切标签回来又会翻一遍）。
     */
    let focusReq = null;
    /**
     * 一条回执写进看板。
     *
     * `cmdSeq` = **这条回执是哪条命令的结果**（命令队列里那个 seq，原样带回来）。
     * 面板只认自己发出去的那个 seq —— 另一张卡、别的操作的成功不许算到这一张头上
     * （从前只能拿"最新一条回执"，别人的成功会冒领）。不带 seq 的是插件自己发的通知
     * （套件组生效、存了工作流），面板照旧当"后台回执"显示。
     */
    function pushFeed(text, ok = true, cmdSeq) {
      const now = Date.now();
      // 只保留最近 8 秒以内的回执，且最多存 6 条，超时的历史记录自动淘汰
      const entry = { at: now, text: String(text || ''), ok };
      if (Number.isFinite(cmdSeq)) entry.seq = Number(cmdSeq);
      feed = [...feed.filter((x) => now - (Number(x.at) || 0) < 8000).slice(-5), entry];
      writeBoard();
    }

    /** 可选模型清单 —— 角色卡上要"指定模型"，得让面板有个下拉可挑 */
    function modelOptions() {
      try {
        const out = [];
        for (const p of api.models() || []) {
          for (const m of (Array.isArray(p.models) ? p.models : [])) {
            if (!p.key || !m || !m.id) continue;
            out.push({ pick: `${p.key}::${m.id}`, label: `${p.label} / ${m.name}` });
          }
        }
        // 拿到了就记住 —— 这是"上一次有效清单"
        if (out.length) {
          lastValidModels = out;
          modelsWarned = false;
          return out;
        }
        /**
         * 读取模型列表失败时记录原因，便于定位模型列表为空的问题。
         */
        if (!modelsWarned) {
          modelsWarned = true;
          api.log('[dispatch] 模型清单读出来是空的（api.models() 没给东西）—— 先顶着上一份，等上游好');
        }
      } catch (e) {
        if (!modelsWarned) {
          modelsWarned = true;
          api.log(`[dispatch] 读模型清单出错：${String((e && e.message) || e)} —— 先顶着上一份`);
        }
      }
      return lastValidModels;
    }

    /** 一张卡 → 给面板看的（面板不该拿到整张卡，只给它要画的东西） */
    function viewOf(card, kits) {
      if (!card) return null;
      const p = panelOf(api, card);
      // 经验本每张卡只读一次盘：看板 1.2 秒重算一次，读两遍就是白花一倍 IO
      const exp = readExp(api, card.name);
      return {
        id: card.id,
        name: card.name,
        dept: card.dept,
        role: card.role,
        /** 出给界面的一律是能直接喂 <img src> 的绝对 URL —— 快照里不许再出现 base64 */
        avatar: avaUrl(api, card.avatar),
        intro: card.intro,
        skills: card.skills,
        strength: card.strength,
        model: card.model,
        prompt: card.prompt,
        hasPanel: !!p,
        learned: (card.learned || []).slice(-6).reverse(),
        kits: kitList(card),
        /** true = 本人一个都没勾，这份是按岗位推出来的 */
        kitAuto: !(Array.isArray(card.kits) && card.kits.length),
        tools: toolsOf(api, card, kits),
        pendingKits: pendingOf(card),
        composed: composePrompt(api, card),
        cases: readCases(api, card.name).slice(-6).reverse(),
        /**
         * **私人经验本**（`.ensoul/state/experience/<姓名>.json`）最近几条。
         *
         * 只发标题 + 日期 + 星标，**不发正文**：看板每 1.2 秒重算一次、1.5 秒被面板拉一次，
         * 把 40 条正文塞进快照就是让每一次轮询都搬十几 KB（而且那本账本来就是靠 recall 取全文的）。
         */
        exp: exp
          .slice(-6)
          .reverse()
          .map((e) => ({ at: e.at, title: e.title, starred: e.starred, ok: e.ok, from: e.from })),
        expCount: exp.length,
      };
    }

    function boardOf() {
      const kits = loadKits(api);
      const { companies, depts } = readRegSafe(api);
      const base = readBase(api);
      return {
        at: Date.now(),
        base,
        baseLen: base.length,
        companies: companies.map((c) => ({ ...coText(api, c), count: depts.filter((d) => d.company === c.id).length })),
        depts: depts.map((d) => ({
          name: d.name,
          company: d.company,
          intro: readDept(api, d.company, d.name).intro,
          prompt: readDept(api, d.company, d.name).prompt,
          manager: viewOf(cardById(api, d.manager), kits),
          members: d.members.map((id) => viewOf(cardById(api, id), kits)).filter(Boolean),
        })),
        models: modelOptions(),
        kits: Object.values(kits),
        // 仅向看板注入 8 秒以内的有效回执，过期历史不写入看板
        feed: feed.filter((x) => Date.now() - (Number(x.at) || 0) < 8000),
        /**
         * 「要打开谁」的请求（面板读过就回 clearFocus 销掉）。
         * 带 20 秒保质期：面板万一没认领（关着、脚本被换掉），放久了会莫名其妙翻一个人出来。
         */
        focus: focusReq && Date.now() - (Number(focusReq.at) || 0) < 20000 ? focusReq : null,
      };
    }

    /**
     * 看板的**业务指纹** —— 故意不含 at。
     *
     * at 是"这一份什么时候生成的"，每算一次就是一个新值：拿整份 JSON（含 at）去比，
     * 结果永远是"变了"，1.2 秒一跳的定时器就成了**无休止重写盘**，
     * 顺带把 1.5 秒一跳的面板喂得每跳都 setBoard（下拉框反复销毁重建的根子）。
     * 比业务内容：只有它真变了，才值得换个新 at 并落盘。
     */
    function boardSig(b) {
      return JSON.stringify([b.base, b.baseLen, b.companies, b.depts, b.models, b.kits, b.feed, b.focus]);
    }

    function writeBoard() {
      const board = boardOf();
      const sig = boardSig(board);
      if (sig === lastBoard && fs.existsSync(boardPath)) return false;
      const text = JSON.stringify(board);
      try {
        fs.mkdirSync(path.dirname(boardPath), { recursive: true });
        fs.writeFileSync(`${boardPath}.tmp`, text, 'utf8');
        fs.renameSync(`${boardPath}.tmp`, boardPath);
        lastBoard = sig;
      } catch (e) {
        api.log(`[dispatch] 看板写盘失败：${String((e && e.message) || e)}`);
        return false;
      }
      return true;
    }

    // ── 员工的"工作面"：一块 chat 面板，提示词只放他自己的，模型锁死 ──

    /**
     * 把一张角色卡落成一块能干活的员工面板。
     * 三件事一起做完，少一件这个人就是半残的：
     *   · 标题 = 卡上的名字（路由认人先认 id、名字兜底）
     *   · spec.systemPrompt = **他自己的专属提示词**（通用那套由 chat-core 叠）
     *   · 模型 = 卡上指定的那个，并且 **lockedModel**（会话区不给换）
     */

    /** 改一张卡，并把改动**同步到他那块面板**（提示词、名字、模型、锁定） */
    function applyCard(card, patch) {
      const next = writeCard(api, { ...card, ...patch });
      const existing = panelOf(api, card);
      const p = existing && (existing.id === card.panel || (existing.lockedModel && existing.noWorkspacePrompt)) ? existing : null;
      if (p && typeof api.patchPanel === 'function') {
        const pp = {};
        if (p.title !== next.name) pp.title = next.name;
        pp.lockedModel = true;
        pp.noWorkspacePrompt = true;
        pp.tools = toolsOf(api, next);
        api.patchPanel(p.id, pp);
      }
      syncPrompt(api, next);
      if (p && next.model && typeof api.setModel === 'function') api.setModel(p.id, next.model);
      return next;
    }

    function normSkills(v) {
      if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean).slice(0, 12);
      return String(v || '')
        .split(/[，,、;；\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 12);
    }

    // ──────────────────────────────────────────── 设置 → agent（编制那一页）

    /**
     * 员工在设置里的**分区**。
     *
     * 员工是**一个人**，不是一块面板、也不是一个工具 —— 他是一份要看得见、能点两下的名单。
     * 调度中心管的是"编制怎么改"（加人、改卡），这一页管的是"他用哪个模型、去哪看他"。
     *
     * 数据全部现算（`view()`）：名册、看板、面板表都是当下一刻的真源，缓存一份只会跟它们漂开。
     * 这一页**不写说明文字**：进来的人只想知道这几件事，成段的解释只会把名单挤下去。
     */
    function employeesView() {
      const all = allCards(api);

      const rows = all.map((c) => {
        const parts = [c.dept || t('无部门'), c.role === 'manager' ? t('经理') : t('员工')];
        return {
          id: String(c.id),
          title: String(c.name),
          desc: parts.join(' · '),
          // 模型是**岗位属性**，可它平时住在调度中心的角色卡里 ——
          // 为改一个模型跑一趟那边不值当，就在这一行上直接挑（见 PluginSettingsRow.inline）。
          inline: 'models',
          value: c.model || '',
          // 按钮**恒定这两个**：他此刻在不在岗、在不在布局里，都不改按钮的样子 ——
          // 那些是行尾那一小格（meta）的事，按钮不该一会儿有一会儿没。
          actions: [
            { id: 'inspect', label: t('在调度中心中查看'), hint: t('打开调度中心那块面板 —— 编制的编辑台') },
            { id: 'talk', label: t('开工作面'), hint: t('开一块带着他的角色卡的常驻会话 —— 你自己偶尔想单独找他跑通某个流程时用；派活的活不用走这里，`dispatch` 会现开一枚一次性的') },
          ],
        };
      });

      rows.unshift({ id: '$new', title: t('新建员工'), actions: [{ id: 'newEmployee', label: t('创建') }] });
      return { rows };
    }

    require('./canvas-employees.cjs').installCanvasEmployees(api, () => allCards(api), card => wakeOrOpen(api, card, true).panel);

    api.addSettingsSection({
      id: 'note-recipient',
      label: t('便签派单'),
      hidden: true,
      view: () => ({ rows: [] }),
      onAction: (action, employeeId) => {
        const card = action === 'open' && cardById(api, employeeId);
        if (!card) throw new Error('没有找到便签的承办人');
        const { panel } = wakeOrOpen(api, card, true);
        if (!panel) throw new Error('便签承办人的工作面无法打开');
        return panel.id;
      },
    });

    api.addSettingsSection({
      id: 'employees',
      label: t('员工'),
      hint: t('AI 员工名册：就地调模型，去调度中心或进工作面'),
      view: () => employeesView(),
      onAction: (actionId, rowId) => {
        if (actionId === 'newEmployee') {
          openBoardPanel(api);
          focusReq = { id: '$new', at: Date.now() };
          writeBoard();
          return '';
        }
        const card = cardById(api, rowId);
        if (!card) return '这个人已经不在编制里了（刷新一下这一页）。';
        const act = String(actionId || '');

        /**
         * 行内下拉挑完模型：新值编在动作 id 里带过来（见 PluginSettingsRow.inline）。
         * 界面不认识"模型"是什么，它只是把这一格的新值交回来；写进哪、怎么生效是插件的事。
         */
        if (act.indexOf('setModel:') === 0) {
          const pick = act.slice('setModel:'.length);
          if (pick === String(card.model || '')) return '';
          applyCard(card, { model: pick });
          return pick
            ? `「${card.name}」的模型改成 ${pick.split('::').slice(-1)[0]}。`
            : `「${card.name}」的模型清空了 —— 不挑一个他开不了工。`;
        }

        if (act === 'inspect') {
          const r = openBoardPanel(api);
          // 顺手把"要看谁"留在看板上：面板在别处，只有这条路能把这一页翻出来
          focusReq = { id: String(card.id), at: Date.now() };
          writeBoard();
          return r.how === 'new'
            ? `调度中心开出来了，翻到「${card.name}」那一页。`
            : `切到调度中心了，翻到「${card.name}」那一页。`;
        }

        if (act === 'talk') {
          if (!card.model) return `「${card.name}」还没指定模型 —— 就在这一行右边给他挑一个。`;
          try {
            const r = wakeOrOpen(api, card, false);
            const pid = String(r.panel.id);
            if (typeof api.activatePanel === 'function') api.activatePanel(pid);
            else api.showPanel(pid);
            return `已切到「${card.name}」的工作面。`;
          } catch (e) {
            return `开工作面没成：${String((e && e.message) || e)}`;
          }
        }

        return '这一下不认识（插件和界面版本可能对不上）。';
      },
    });

    // ── 面板写来的命令 ──

    function readCmdQueue() {
      try {
        const j = JSON.parse(fs.readFileSync(cmdPath, 'utf8'));
        return Array.isArray(j && j.cmds) ? j.cmds : [];
      } catch {
        return [];
      }
    }

    function clearCmdQueue() {
      try {
        fs.writeFileSync(cmdPath, JSON.stringify({ cmds: [] }), 'utf8');
      } catch {
        /* 清不掉就留着，下一跳还会走到这里 */
      }
    }

    /**
     * 一条命令：每条都带 panelId（认归属）；动作本身多是全局的（改编制、开面板）。
     * 认 seq：同一个文件被重复读到不会执行第二遍（加人加两遍才是真事故）。
     */
    async function applyCmd(raw) {
      const { companies, depts } = readRegSafe(api);
      const seq0 = raw && raw.seq;
      const deptOf = (name) => depts.find((x) => x.name === String(name || '').trim());
      /** 一条部门命令落在哪家公司：面板会带上 company；没带就按部门名认，再兜到第一家公司 */
      const coFor = (raw2, deptName) => {
        const byId = companies.find((c) => c.id === String((raw2 && raw2.company) || '').trim());
        if (byId) return byId;
        return coOfDept({ companies, depts }, deptName) || companies[0] || null;
      };

      switch (raw && raw.cmd) {
        /** 加部门 —— 同时把经理**建出来**（要求 4）；给了模型才开得了工 */
        case 'addDept': {
          const name = String(raw.name || '').trim();
          if (!name) return { reply: '部门名不能为空', ok: false };
          if (deptOf(name)) return { reply: `${name} 已经在名册里了（部门名全局唯一）`, ok: false };
          const co = coFor(raw, '');
          if (!co) return { reply: '还没有公司 —— 先在左栏建一家', ok: false };
          const mgr = writeCard(api, {
            id: newId(),
            name: `${name}经理`,
            dept: name,
            role: 'manager',
            intro: `${name}的部门经理：只看人、派活、盯交付，不代做`,
            model: String(raw.model || ''),
          });
          depts.push({ name, company: co.id, manager: mgr.id, members: [] });
          saveReg(api, depts);
          api.log(`[dispatch] ${co.name} 新部门 ${name}，经理 ${mgr.name}`);
          if (!mgr.model) {
            return { reply: `已在「${co.name}」下建部门「${name}」并建好经理「${mgr.name}」的角色卡。**还没指定模型 —— 指定了才能开工**。`, ok: false };
          }
          const r = openWorkPanel(api, mgr);
          return { reply: `已在「${co.name}」下建部门「${name}」+ 经理「${mgr.name}」，工作面也开好了（模型已锁定）。` };
        }

        /** 补经理 —— 部门在、经理没了（被移除过）的时候用 */
        case 'fixManager': {
          const d = deptOf(raw.dept);
          if (!d) return { reply: '没有这个部门', ok: false };
          if (d.manager && cardById(api, d.manager)) return { reply: `${d.name} 本来就有经理`, ok: false };
          const mgr = writeCard(api, {
            id: newId(),
            name: `${d.name}经理`,
            dept: d.name,
            role: 'manager',
            intro: `${d.name}的部门经理：只看人、派活、盯交付，不代做`,
            model: String(raw.model || ''),
          });
          d.manager = mgr.id;
          saveReg(api, depts);
          api.log(`[dispatch] ${d.name} 补了经理 ${mgr.name}`);
          if (!mgr.model) return { reply: `已给「${d.name}」补好经理「${mgr.name}」。**指定模型后**才能开工。`, ok: false };
          openWorkPanel(api, mgr);
          return { reply: `已给「${d.name}」补好经理「${mgr.name}」并开好工作面。` };
        }

        /** 加员工 —— **一并建角色卡**（要求 3）；有模型就把工作面开出来 */
        case 'addAgent': {
          const name = String(raw.name || '').trim();
          if (!name) return { reply: '员工姓名不能为空', ok: false };
          if (allCards(api).some((c) => c.name === name)) return { reply: `已经有叫「${name}」的人了（路由认名字，得唯一）`, ok: false };
          let d = deptOf(raw.dept);
          if (!d && !raw.dept && raw.createDefaultDept) {
            let co = raw.company ? companies.find(c => c.id === raw.company) : coFor(raw, '');
            if (!co && !companies.length && !raw.company) {
              co = {id:'co-' + newId(),name:t('工作室')};
              ensureCoFile(api,co.id);
              saveCos(api,[co]);
            }
            if (!co) return { reply: '找不到所选公司', ok:false };
            d = depts.find(group => group.company === co.id && /^通用(?: \d+)?$/.test(group.name));
            if (!d) {
              let groupName = '通用';
              for (let n = 2; deptOf(groupName); n++) groupName = '通用 ' + n;
              d = { name: groupName, company: co.id, manager: '', members: [] };
              depts.push(d);
            }
          }
          if (!d) return { reply: '找不到所选部门', ok: false };
          let card = writeCard(api, {
            id: newId(),
            name,
            dept: d.name,
            role: 'member',
            intro: String(raw.intro || ''),
            avatar: String(raw.avatar || ''),
            skills: normSkills(raw.skills),
            strength: String(raw.strength || ''),
            kits: Array.isArray(raw.kits) ? [...new Set(raw.kits.map(k => String(k).trim()).filter(Boolean))].slice(0,16) : [],
            model: String(raw.model || ''),
            prompt: String(raw.prompt || ''),
          });
          d.members.push(card.id);
          saveReg(api, depts);
          api.log(`[dispatch] ${d.name} 加了 ${card.name}`);
          if (raw.openPanel === false) return { reply: '已创建「' + name + '」', ok: true };
          if (!card.model) {
            return { reply: `已建好「${name}」的角色卡并记进 ${d.name}。**还没指定模型** —— 在卡片上选一个，才能开工作面干活。`, ok: false };
          }
          card = openWorkPanel(api, card).card;
          return { reply: `已建好「${name}」的角色卡（模型已锁定）并开好工作面。` };
        }

        /** 改角色卡 —— 面板上"修改角色卡"存的就是这一条 */
        case 'saveCard': {
          const card = cardById(api, String(raw.id || ''));
          if (!card) return { reply: '找不到这张角色卡', ok: false };
          const name = String(raw.name || '').trim();
          if (!name) return { reply: '姓名不能为空', ok: false };
          if (name !== card.name && allCards(api).some((c) => c.name === name)) {
            return { reply: `已经有叫「${name}」的人了（路由认名字，得唯一）`, ok: false };
          }
          // 改名 = 他的工作区跟着搬（完成的工作按名字存；还没建过文件夹就不用管）
          if (name !== card.name) {
            try {
              fs.renameSync(casesFile(api, card.name), casesFile(api, name));
            } catch {
              /* 没有旧文件夹 —— 正常 */
            }
          }
          // 经理不写特长（挑人派活用不上）；**职位提示词经理照写** —— 挑人标准、派单写法、回执要求就是他的职位
          const isMgr = card.role === 'manager';
          // 工具套件组：面板上勾的那些（可以多个）。去重后照存 ——
          // 认不出来的 key 也留着（也许那张表只是暂时被改坏了），算清单时自然忽略。
          const kitWant = (Array.isArray(raw.kits) ? raw.kits : [])
            .map((k) => String(k).trim())
            .filter((k, i, a) => k && a.indexOf(k) === i)
            .slice(0, 16);
          const next = applyCard(card, {
            name,
            intro: String(raw.intro || ''),
            avatar: typeof raw.avatar === 'string' ? raw.avatar : card.avatar,
            skills: normSkills(raw.skills),
            strength: isMgr ? '' : String(raw.strength || ''),
            kits: kitWant,
            model: String(raw.model || ''),
            prompt: String(raw.prompt || ''),
          });
          if (!next.model) return { reply: '员工卡已保存。指定推理模型后即可开工。' };
          // 保存只更新员工卡。创建工作面板走「开工作面」或设置里的「对话」。
          const liveP = panelOf(api, next);
          if (!liveP) {
            return { reply: `「${next.name}」的角色卡已保存 —— 下一轮起生效。要开工就把他的工作面开出来（卡片上的「开工作面」/ 设置 → agent 的「对话」）。` };
          }
          if (typeof api.patchPanel === 'function' && liveP.title !== next.name) {
            api.patchPanel(liveP.id, { title: next.name });
          }
          return { reply: `「${next.name}」的角色卡已保存 —— 下一轮起生效（提示词、模型、套件组都同步到他已经开着的那块面板了）。` };
        }

        /** 记一笔「完成的工作」：活**确认有效**才记，只存做了什么 + 实现路径，不存上下文 */
        case 'noteCase': {
          const card = findCard(api, String(raw.emp || raw.id || ''));
          if (!card) return { reply: '找不到这个人', ok: false };
          const work = String(raw.work || '').trim();
          const how = String(raw.how || '').trim();
          if (!work) return { reply: 'work（完成了什么）不能为空', ok: false };
          const list = readCases(api, card.name);
          list.push({ at: Date.now(), work, how });
          writeCases(api, card.name, list);
          api.log(`[dispatch] ${card.name} 完成：${work.slice(0, 40)}`);
          return { reply: `已记入「${card.name}」的完成的工作（work/${card.name}/成功案例.json，共 ${list.length} 条）。` };
        }

        /** 建公司 —— 编制树的根。名字先给个占位，点开它改名、写简介和基础提示词 */
        case 'addCo': {
          const name = String(raw.name || '').trim() || '新公司';
          if (companies.some((c) => c.name === name)) return { reply: `已经有叫「${name}」的公司了`, ok: false };
          const id = `co-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
          ensureCoFile(api, id);
          saveCos(api, [...companies, { id, name }]);
          api.log(`[dispatch] 建了公司 ${name}`);
          return { reply: `已建公司「${name}」—— 点它写公司简介和**本公司的基础提示词**（原全局那份默认值已经接过来），再往里加部门。` };
        }

        /** 改公司：名字 / 简介 / 基础提示词 → 整家公司重新合成 */
        case 'saveCo': {
          const co = companies.find((c) => c.id === String(raw.id || '').trim());
          if (!co) return { reply: '找不到这家公司', ok: false };
          const name = String(raw.name || '').trim();
          if (!name) return { reply: '公司名不能为空', ok: false };
          if (name !== co.name && companies.some((c) => c.name === name)) return { reply: `已经有叫「${name}」的公司了`, ok: false };
          co.name = name;
          saveCos(api, companies);
          fs.mkdirSync(path.dirname(coFile(api, co.id)), { recursive: true });
          fs.writeFileSync(coFile(api, co.id), JSON.stringify({ intro: String(raw.intro || ''), base: String(raw.base || '') }), 'utf8');
          syncCompany(api, co.id);
          const n = depts.filter((d) => d.company === co.id).reduce((s, d) => s + 1 + d.members.length, 0);
          api.log(`[dispatch] ${co.name} 的公司提示词已保存`);
          return { reply: `「${co.name}」已保存（简介 ${String(raw.intro || '').length} 字 · 基础提示词 ${String(raw.base || '').length} 字）—— 本公司 ${n} 人的合成提示词已同步。` };
        }

        /** 改本部门的简介 / 提示词 → 本部门所有人重新合成（经理不吃部门提示词那段） */
        case 'saveDept': {
          const d = deptOf(raw.name);
          if (!d) return { reply: '没有这个部门', ok: false };
          const co = coFor(raw, d.name);
          writeDept(api, co ? co.id : d.company, d.name, { intro: raw.intro, prompt: raw.prompt });
          syncDept(api, d.name);
          api.log(`[dispatch] ${d.name} 的部门提示词已保存`);
          return { reply: `「${d.name}」的部门简介与部门提示词已保存 —— 本部门 ${[d.manager, ...d.members].filter(Boolean).length} 人的合成提示词已同步。` };
        }

        /** 复制一条学会的工作流给另一个人 —— 技能专属，但可以复制 */
        case 'copySkill': {
          const from = cardById(api, String(raw.from || ''));
          const to = cardById(api, String(raw.to || ''));
          if (!from || !to) return { reply: '找不到人（源或目标不在编制里了）', ok: false };
          if (from.id === to.id) return { reply: '不用复制给自己 —— 本来就是他的。', ok: false };
          const item = (from.learned || []).find((l) => l.name === String(raw.name || ''));
          if (!item) return { reply: `「${from.name}」的卡上没有「${raw.name}」这条工作流`, ok: false };
          const dup = (to.learned || []).some((l) => l.name === item.name);
          to.learned = [...(to.learned || []).filter((l) => l.name !== item.name), { name: item.name, how: item.how, at: Date.now() }].slice(-LEARN_MAX);
          if (!to.skills.includes(item.name)) to.skills = [...to.skills, item.name];
          writeCard(api, to);
          api.log(`[dispatch] ${from.name} → ${to.name} 复制 ${item.name}`);
          return {
            reply: `已把工作流「${item.name}」从 ${from.name} 复制给 ${to.name}${dup ? t('（覆盖了他原来那条）') : ''} —— 现在他的卡上也有了（经历 + 能力范围）。`,
          };
        }

        /**
         * 挂现有员工 —— **不同公司/部门用同一个人**：把已有的卡挂进本部门的成员表。
         * 卡只有一张（一个面板、一份提示词），所以：
         *   · 主部门仍是卡上的 dept（合成提示词按它算，不因兼职而变）；
         *   · 挂载只记在名册的 members 里 —— 于是他在新部门也出现在树上、可被派活、经理也能看见他。
         */
        case 'attachAgent': {
          const d = deptOf(raw.dept);
          if (!d) return { reply: `没有叫「${raw.dept}」的部门`, ok: false };
          const card = findCard(api, String(raw.emp || ''));
          if (!card) return { reply: `编制里没有叫「${raw.emp}」的人`, ok: false };
          if (d.manager === card.id || d.members.includes(card.id)) {
            return { reply: `「${card.name}」本来就在「${d.name}」`, ok: false };
          }
          d.members.push(card.id);
          saveReg(api, depts);
          api.log(`[dispatch] ${card.name} 挂进 ${d.name}`);
          const home = card.dept === d.name ? '（他本来的主部门就是这儿）' : `（主部门仍是「${card.dept}」，他的提示词按主部门算，不因兼职而变）`;
          return { reply: `已把「${card.name}」挂进「${d.name}」${home} —— 他的卡和工作面还是那一个，没有多建。` };
        }

        /** 摘出：只是把他从这个部门的成员表里去掉，卡和面板都留着 */
        case 'detachAgent': {
          const d = deptOf(raw.dept);
          if (!d) return { reply: `没有叫「${raw.dept}」的部门`, ok: false };
          const card = findCard(api, String(raw.emp || ''));
          if (!card) return { reply: `编制里没有叫「${raw.emp}」的人`, ok: false };
          if (card.dept === d.name) {
            return { reply: `「${card.name}」的主部门就是「${d.name}」—— 要摘他得先把他移出编制（或者改他的主部门）。`, ok: false };
          }
          d.members = d.members.filter((x) => x !== card.id);
          saveReg(api, depts);
          api.log(`[dispatch] ${card.name} 从 ${d.name} 摘出`);
          return { reply: `已把「${card.name}」从「${d.name}」摘出 —— 他回到主部门「${card.dept}」，卡和工作面都没动。` };
        }

        /** 移除 —— 面板上就这一个删除入口（要求 5） */
        case 'removeAgent': {
          const id = String(raw.id || '');
          const card = cardById(api, id);
          if (!card) return { reply: '找不到这个人', ok: false };
          const d = deptOf(card.dept);
          if (d) {
            d.members = d.members.filter((x) => x !== id);
            if (d.manager === id) d.manager = '';
            saveReg(api, depts);
          }
          dropCard(api, id);
          api.log(`[dispatch] 移除了 ${card.name}`);
          return { reply: `已把「${card.name}」移出编制（角色卡删了；他那块面板还开着，要收就自己关掉）。` };
        }

        /** 撤部门 —— 连同它的经理卡一起撤，成员回流到"无部门"不该发生，先挡住 */
        case 'removeDept': {
          const d = deptOf(raw.name);
          if (!d) return { reply: '没有这个部门', ok: false };
          if (d.members.length) {
            return { reply: `「${d.name}」还有 ${d.members.length} 个人 —— 先把他们移走或改部门，再撤这个部门。`, ok: false };
          }
          if (d.manager) dropCard(api, d.manager);
          saveReg(api, depts.filter((x) => x.name !== d.name));
          api.log(`[dispatch] 撤了部门 ${d.name}`);
          return { reply: `已撤掉部门「${d.name}」（连它的经理角色卡一起撤了）。` };
        }

        /** 单开工作面 —— 卡在、面板没了的时候用 */
        case 'openPanel': {
          const card = cardById(api, String(raw.id || ''));
          if (!card) return { reply: '找不到这张角色卡', ok: false };
          if (!card.model) return { reply: `「${card.name}」还没指定模型 —— 指定了才能开工。`, ok: false };
          if (panelOf(api, card)) return { reply: `「${card.name}」的工作面本来就在。` };
          const r = wakeOrOpen(api, card, false);
          if (r.how === 'stow') return { reply: `已把「${card.name}」从收纳区叫回工作面 —— 对话还是原来那份。` };
          if (r.how === 'seed') return { reply: `已给「${card.name}」开好工作面，睡在历史会话里的对话也接过来了。` };
          return { reply: `已给「${card.name}」开好工作面（模型已锁定）。` };
        }

        /**
         * 撤单 / 恢复 —— 派单队列面板点的那两下。
         *
         * 为什么动作落在这里、而不在那边插件的代码里：收件箱是**这个插件写的**。
         * 谁都能读写同一个文件，迟早被后写的整个盖掉（丢的不是一条记录，是一件事没人交）。
         * 所以别的面板只往命令队列里放一条，改账这一下永远由收件箱的主人来做。
         */
        case 'cancelTicket':
        case 'restoreTicket': {
          const tk = String(raw.token || '').trim();
          const inbox = readInbox(api);
          const i = inbox.findIndex((x) => x.token === tk);
          if (i < 0) return { reply: `收件箱里没有 ${tk}`, ok: false };
          const it = inbox[i];
          const cancel = raw.cmd === 'cancelTicket';
          if (cancel && it.status === 'done') return { reply: `${tk} 已经交付了 —— 交了的单不用撤。`, ok: false };
          if (cancel && it.status === 'cancelled') return { reply: `${tk} 本来就是撤了的。`, ok: false };
          if (!cancel && it.status !== 'cancelled') return { reply: `${tk} 不在撤单状态。`, ok: false };
          if (cancel) return { reply: cancelSingleTicket(api, tk, '通过调度面板撤单').msg };
          if (it.taskId) return { reply: '已取消的执行不会自动重做。请使用新的 requestId 重新派单。', ok: false };
          inbox[i] = cancel
            ? { ...it, status: 'cancelled', cancelledAt: Date.now() }
            : { ...it, status: 'pending', cancelledAt: 0 };
          writeInbox(api, inbox);
          api.log(`[dispatch] ${tk} ${cancel ? t('已撤单') : t('已恢复')}`);
          return {
            reply: cancel
              ? `${tk} 撤单了 —— 不再算欠着，${it.holderName || t('执行人')} 之后交上来也不收（他手上那一轮不会被打断）。`
              : `${tk} 恢复成等交付了。`,
          };
        }

        case 'acceptTicket': {
          const tk = String(raw.token || '').trim();
          const inbox = readInbox(api);
          const i = inbox.findIndex((x) => x.token === tk);
          if (i < 0) return { reply: `收件箱里没有 ${tk}`, ok: false };
          const it = inbox[i];
          if (it.status === 'accepted') return { reply: `${tk} 本来就是已验收结案的。`, ok: false };
          if (it.status !== 'done') return { reply: '尚未提交完整交付，不能验收。', ok: false };
          if (it.taskId) {
            const accepted = api.tasks.accept(it.taskId, it.fromPanel, String(raw.how || raw.work || ''));
            if (!accepted.ok) return { reply: accepted.error, ok: false };
          }

          // 肯定 vs 部分肯定：肯定算作已完成工作并星标，部分肯定算作已完成工作（不星标）
          const isStarred = raw.starred === true || raw.level === 'confirmed' || (String(raw.score || '').includes('肯定') && !String(raw.score || '').includes('部分'));
          const score = raw.score ? String(raw.score).trim() : (isStarred ? '🌟 肯定' : '✔️ 部分肯定');
          let work = String(raw.work || '').trim();
          if (!work) {
            work = (it.task || '').split('\n').map((x) => x.trim()).find((x) => x && !x.startsWith('【')) || (it.task || '');
          }

          let how = String(raw.how || '').trim();
          if (!how) {
            const notePart = it.note ? `交付说明: ${it.note}` : '';
            const filesPart = (Array.isArray(it.files) && it.files.length) ? `产物: ${it.files.map((f) => path.basename(f)).join(', ')}` : '';
            how = [notePart, filesPart].filter(Boolean).join('；') || '按规范完成并通过验收';
          }

          inbox[i] = {
            ...it,
            status: 'accepted',
            acceptedAt: Date.now(),
            score,
            starred: isStarred,
            workSummary: work,
            howSummary: how,
          };
          writeInbox(api, inbox);

          // 活确认有效、被肯定采纳后，才记入员工个人的「完成的工作」（成功案例.json）
          //
          // 用 whoOfPanel 查员工身份。holderName 是带部门后缀的
          // 显示名，拿它当文件名会写出另一本账（这个人此后永远查不到自己干过的活）。
          const empCard = whoOfPanel(api, it.holder) || findCard(api, String(it.holderName || '').split('（')[0].trim());
          const empName = empCard ? empCard.name : '';
          let caseNote = '';
          if (empName) {
            try {
              const list = readCases(api, empName);
              list.push({
                at: Date.now(),
                work: work,
                how: `[${score}] ${how}`,
                token: tk,
                starred: isStarred,
              });
              writeCases(api, empName, list);
              caseNote = `已记入「${empName}」的完成工作（.ensoul/state/cases/${empName}/成功案例.json${isStarred ? t(' · ⭐已星标') : ''}）。`;
            } catch (e) {
              caseNote = `计入成功案例提示：${String((e && e.message) || e)}`;
            }
            /**
             * 顺手给**经验本里那条**补评价 —— 不另记一条。
             * 收工时 harvestSettled 已经记过一次（用的是同一个 taskId），这里只是把它
             * 从"干完了"升成"被验收通过/星标"。找不到就跳过：老账、手动记的那条没有 taskId。
             */
            try {
              const exp = readExp(api, empName);
              const hit = exp.find((e) => (it.taskId && e.taskId === it.taskId) || (!it.taskId && e.title === work));
              if (hit) {
                hit.score = score;
                hit.starred = isStarred;
                hit.ok = true;
                writeExp(api, empName, exp);
                caseNote += t('经验本里那条也标上了（{s}）。', { s: score });
              }
            } catch (e) {
              api.log(`[dispatch] 经验本补评价失败：${String((e && e.message) || e)}`);
            }
          }

          api.log(`[dispatch] ${tk} 验收结案（评分：${score}）`);
          return { reply: `${tk} 验收结案（${score}）。${caseNote}` };
        }

        /** 放入备用池：老板没否定也没肯定，暂时保留交付物，但绝不计入已完成工作 */
        case 'spareTicket': {
          const tk = String(raw.token || '').trim();
          const inbox = readInbox(api);
          const i = inbox.findIndex((x) => x.token === tk);
          if (i < 0) return { reply: `收件箱里没有 ${tk}`, ok: false };
          const it = inbox[i];
          inbox[i] = {
            ...it,
            status: 'spare',
            sparedAt: Date.now(),
            note: raw.note ? t('{a} (备用: {b})', { a: it.note || '', b: raw.note }).trim() : it.note,
          };
          writeInbox(api, inbox);
          api.log(`[dispatch] ${tk} 移入备用池（不计入已完成工作）`);
          return { reply: `${tk} 已转入备用池（暂时不作为已完成工作，不写入成功案例）。` };
        }

        case 'rejectTicket': {
          const tk = String(raw.token || '').trim();
          const reason = String(raw.reason || raw.note || '未达到预期，请检查并调整交付物').trim();
          const inbox = readInbox(api);
          const i = inbox.findIndex((x) => x.token === tk);
          if (i < 0) return { reply: `收件箱里没有 ${tk}`, ok: false };
          const it = inbox[i];
          if (it.status === 'cancelled') return { reply: `${tk} 已经撤单，无法打回。`, ok: false };
          const rejectCount = (Number(it.rejectCount) || 0) + 1;
          let retry;
          const wakeMsg = `【派单打回重做】\n令牌：${tk}\n原任务：${stripPacketHead(it.task)}\n验收意见：${reason}\n请根据意见重新修改，完成后重新提交 deliver_result。`;
          if (it.taskId) {
            if (api.tasks.get(it.taskId)?.status !== 'completed') return { reply: '请等当前会话结束；失败或取消的任务请重新派单。', ok: false };
            retry = api.tasks.submit({ panelId: it.holder, text: wakeMsg, title: it.holderName,
              requestId: tk + ':rework:' + rejectCount, correlationId: tk }, { panelId: it.fromPanel });
            if (!retry.ok) return { reply: retry.error, ok: false };
          }
          inbox[i] = {
            ...it,
            taskId: retry?.task?.id || it.taskId,
            status: 'pending',
            rejectedAt: Date.now(),
            rejectCount,
            lastRejectReason: reason,
          };
          writeInbox(api, inbox);
          api.log(`[dispatch] ${tk} 被打回重做（第 ${rejectCount} 次）：${reason}`);
          if (!it.taskId && it.holder) {
            try {
              const p = api.send(it.holder, wakeMsg);
              if (p && typeof p.then === 'function') p.catch(() => {});
            } catch {}
          }
          return { reply: `${tk} 已打回给 ${it.holderName || t('承办人')}，要求重新修改交付。` };
        }

        /** 面板把"这个请求我认过了"记回来 —— 一条请求只该被消费一次 */
        case 'clearFocus': {
          focusReq = null;
          return null;
        }

        default:
          return null;
      }
    }

    cmdTimer = setInterval(() => {
      let applied = false;
      // 兜底巡孤儿：送单半路断掉时，「当场回收」那一段跑不到，残留只能在这儿收
      try { sweepOrphans(api); } catch (e) { api.log(`[dispatch] 孤儿巡检失败：${String((e && e.message) || e)}`); }
      // 收工记账：活干完了就记进**承办人自己的**经验本 —— 用户要的就是这一条
      // （"作为子代理期间进行的工作，员工本身要记得"）。放巡检里而不是派单返回处：
      // 子代理是后台跑的，派单那一刻它一个字都还没干。
      try { harvestSettled(api); } catch (e) { api.log(`[dispatch] 收工记账失败：${String((e && e.message) || e)}`); }
      // 收拾用完的地下工位：每件活都留下一块隐藏面板，不收拾就会一路攒下去
      // （一个人干十件活就是 workspace.json 里多十块）。五分钟收一次就够 ——
      // 收工的面板留 30 分钟，用户想看还点得开。
      if (Date.now() - lastReap > 5 * 60 * 1000) {
        lastReap = Date.now();
        try {
          const journal = api.dataPath('.ensoul/state/tasks.json');
          const tasks = fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, 'utf8')).tasks || [] : [];
          reapSpawns(api, tasks);
        } catch (e) { api.log(`[dispatch] 收拾工位失败：${String((e && e.message) || e)}`); }
      }
      for (const raw of readCmdQueue()) {
        const s = Number(raw && raw.seq);
        if (!Number.isFinite(s) || s <= lastSeq) continue;
        // **seq 不许把闸门推到未来**：手写命令拍脑袋填了个大 seq（曾超前真实时间 21 分钟），
        // lastSeq 一旦越过真实时间，面板此后的点击会永远被当成"旧命令"跳过 —— 表现就是"改了存不上"。
        lastSeq = Math.min(s, Date.now() * 1000 - 1);
        // 命令可能异步：**先挪 seq 再干活**，否则下一跳会把同一条又做一遍
        Promise.resolve()
          .then(() => applyCmd(raw))
          .then((r) => {
            // 回执带上这一条的 seq —— 面板只认自己发的那一条（见 pushFeed）
            if (r && r.reply) pushFeed(r.reply, r.ok !== false, s);
            else writeBoard();
          })
          .catch((e) => pushFeed(`这一步没成：${String((e && e.message) || e)}`, false, s));
        applied = true;
      }
      if (applied) clearCmdQueue();
    }, TICK);
    if (cmdTimer && typeof cmdTimer.unref === 'function') cmdTimer.unref();

    boardTimer = setInterval(writeBoard, BOARD_TICK);
    if (boardTimer && typeof boardTimer.unref === 'function') boardTimer.unref();
    writeBoard();
    // 开机先收一遍上次残留的孤儿（不花模型调用，只改一个状态文件）
    try { sweepOrphans(api); } catch {}

    api.log(`调度中心就绪（员工卡 ${AGENTS}/，看板 ${BOARD_FILE}）`);

    /**
     * 输入框的 `@` 建议列出部门，由部门经理选择承办员工。
     *
     * 为什么不列人：编制里几十号人，名单一长就没法挑；而"交给部门、由经理在本部挑人"
     * 本来就是派单的既有路径（dispatch 的 `dept` 参数）。人挑谁是他的职责，
     * 用户只需要说"归哪个部门"。
     *
     * 只交上屏要用的几样；**成员表、经理是谁一个字都不进广播**（广播是"有改动就发一遍"的）。
     * 真正派活时模型调的是 dispatch，dept 填部门名 —— 和它在派单工具里做的事一模一样。
     */
    api.addMentions(() => {
      let reg;
      try {
        reg = readRegSafe(api);
      } catch {
        return [];
      }
      const cos = new Map((reg.companies || []).map((c) => [c.id, c.name]));
      const seen = new Set();
      return (reg.depts || [])
        .map((d) => ({
          kind: 'dept',
          // 部门名就是派单时的认人钥匙（`pickDept` 按名字/包含认），所以 id 也用名字
          id: d.name,
          name: d.name,
          hint: String(d.intro || '').trim().replace(/\s+/g, ' ').slice(0, 80),
          group: cos.get(d.company) || '',
        }))
        .filter((m) => m.name && !seen.has(m.name) && (seen.add(m.name), true));
    });
  },

  dispose() {
    if (cmdTimer) clearInterval(cmdTimer);
    if (boardTimer) clearInterval(boardTimer);
    cmdTimer = null;
    boardTimer = null;
    lastReap = 0;
    spawnsCache = { sig: '', map: null };
    taskJournalStamp = '';
    taskTicketIndex = new Map();
    harvestStamp = '';
  },
};
