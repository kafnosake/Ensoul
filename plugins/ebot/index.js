
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { createRailState } = require('./rail-state');

const CMD_FILE = '.ensoul/state/ebot.cmd.json';

/** 多久看一次：到点 / 在跑那一轮有没有结算。15 秒够 —— 这些都是分钟级的活 */
const TICK = 15_000;
const CMD_MS = 300;
/** 一轮活最多跑多久，到点强制收工（分钟） */
const MAX_RUN_MIN = 90;
const MAX_DAY_RUNS = 96;
/** 一条活最少隔多久才能再跑一次（分钟）—— 比它勤的都当写错 */
const MIN_EVERY_MIN = 5;
const MAX_CONCURRENT = 4;
/** 「它想跟你说」最多留几条 */
const MAX_FEED = 40;
/** 一条活最多记几轮结果 */
const MAX_LOG = 6;
/**
 * 每个任务保留的归档轮次数上限，包括旧版本轮次。
 */
const ARCHIVE_MAX = 12;
/** 对话那条线最多留几条（它是一条无限长的线，但盘上得有个上限） */
const MAX_CHAT = 400;
/** verify 命令上限：超过就当验不过，别把一整夜耗在一句自检上 */
const VERIFY_TIMEOUT = 5 * 60 * 1000;

const PARAMS = {
  model: {
    label: t('Ebot 用哪个模型'),
    type: 'select',
    optionsFrom: 'models',
    default: '',
    options: [{ value: '', label: t('跟随默认（不指定）') }],
    hint: t('它自己跑的那些轮用这个模型；留空就跟随软件的默认模型'),
  },
  maxDayRuns: {
    label: t('一天最多自己起几轮'),
    type: 'number',
    default: 96,
    min: 1,
    max: 500,
    hint: t('这是一道防呆（防一条写错间隔的活把账户烧穿），不是配额。打满了它会停到明天并留一句实话；真要更多就调这里'),
  },
  maxConcurrent: {
    label: t('最多同时跑几件（只算它派出去的）'),
    type: 'number',
    default: 4,
    min: 1,
    max: 20,
    hint: t('它自己派出去的活（派单 / 分身 / 后台任务）同时最多几件。到顶了它会等前面的收尾再派，不会硬塞；你自己开的活不受这条管'),
  },
};

/* ------------------------------------------------------------------ 小工具 */

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/**
 * **哪些工具算"派出去一件活"**（同时在跑上限只数这几样）。
 *
 * 只列真会在**别的面板里立刻起一轮、而且会写进任务账**的两种：派单、分身。
 *
 * 刻意不收的：
 *   · `job_start` —— 它那条账在自己插件里（`.ensoul/jobs.json`），**不记是哪块面板起的**
 *     （见 plugins/jobs 的 mirror：只有 command / cwd / status）。拿它来卡"仅限 bot 派出的"
 *     根本判不出来，强行数会把用户自己起的后台命令也算进去 —— 那就违背这条的要求了。
 *   · `ebot_order` —— 排班只是**排上**，不立刻跑（真跑由 tick 那一拍按 MAX_DAY_RUNS 那道闸放行）。
 *     在这里拦它等于把"排班"当成"派活"，反而会把主人排的班挡回去。
 */
const DISPATCH_TOOLS = new Set(['dispatch', 'subagent_run']);

function readJson(abs) {
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch {
    return null;
  }
}

/** `HH:MM` → 今天的那个时刻（毫秒）。跨天由调用方加一天 */
function atToday(hhmm, now) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return 0;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return d.getTime();
}

function reachedLimit(job, now) {
  return (job.until > 0 && now >= job.until) || (job.maxRuns > 0 && job.runs >= job.maxRuns);
}

function plannedTime(job) {
  if (job.runNowAt) return job.runNowAt;
  if (!job.every && !job.dailyAt && job.runs > 0) return 0;
  return job.nextAt;
}

/**
 * 这一条活下一次该在什么时候动。
 *
 * `every` 用"上次实际跑的时刻 + 间隔"算，不用"现在 + 间隔"——
 * 否则每一拍被跳过（上一轮还没跑完）都会把下一次往后推，最后永远不跑。
 */
function nextAt(job, now) {
  const base = Math.max(num(job.lastAt), num(job.at), num(job.createdAt));
  if (reachedLimit(job, now)) return 0;
  if (job.dailyAt) {
    const today = atToday(job.dailyAt, now);
    if (today > base && today >= now - 60_000) return today;
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return atToday(job.dailyAt, tomorrow);
  }
  if (num(job.every)) {
    if (!num(job.runs) && !num(job.lastAt)) {
      /* 设了结束时间的，第一轮也别越过它 */
      if (num(job.until) && now + 8_000 > num(job.until)) return 0;
      return now + 8_000;
    }
    const step = Math.max(MIN_EVERY_MIN, num(job.every)) * 60_000;
    // 从 base 往后推到"现在之后的第一格"：漏掉的几格不补跑，只跑下一格
    const k = Math.max(1, Math.ceil((now - base) / step));
    const hit = base + k * step;
    /* 这一格已经越过结束时间：不再排 */
    return num(job.until) && hit > num(job.until) ? 0 : hit;
  }
  // 一次性的：只认那个时刻
  return job.runs ? 0 : num(job.at);
}

/**
 * **一件「活的定义」的指纹**。
 *
 * 为什么要有：`patch` 是原地改同一个任务对象的，而一轮活跑起来之后回音是异步回来的 ——
 * 只要定义（内容 / 自检 / 频率 / 上限 / 目标）真变了，就得给这件活换一版，
 * 让**旧那一轮的回音归档到旧那一版**，不去污染当前这一版的结论与排班。
 *
 * 只认会影响「怎么跑、怎么判、什么时候跑」的那几格；`status`（暂停 / 继续）不算定义变更 ——
 * 暂停不是改了任务内容，不该因此把正在跑的那一轮判成旧版。
 */
function defOf(job) {
  const j = job && typeof job === 'object' ? job : {};
  return JSON.stringify([
    String(j.title || ''), String(j.kind || ''), String(j.prompt || ''),
    String(j.resultHint || ''), String(j.verify || ''), String(j.watch || ''),
    String(j.remind || ''), num(j.every), String(j.dailyAt || ''), num(j.at),
    String(j.model || ''), String(j.runIn || ''), num(j.maxRuns), num(j.until),
  ]);
}

const SIZE = (n) => {
  const v = Number(n) || 0;
  if (v <= 0) return t('空');
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
};

/* ------------------------------------------------------------------ 一轮活说什么 */

function brief(job) {
  /*
   * 独立任务面板用对话正文保存结论。共用后台面板的任务用 `ebot_say` 交付结论。
   */
  const own = !!String(job.panelId || '');
  /*
   * 仅在 `carryFrom` 指定旧轮次的 runId 时，将那轮结论用作新任务的草稿。
   */
  let carried = '';
  let carriedVer = 0;
  const from = String(job.carryFrom || '');
  if (from) {
    const hit = (Array.isArray(job.rounds) ? job.rounds : []).find((r) => String(r.runId || '') === from);
    if (hit) {
      carried = String(hit.text || '').slice(0, 900);
      carriedVer = num(hit.ver);
    }
  }
  const lines = [
    t('你是 Ebot 派的这一轮活，自己干完，不用一直问。'),
    '',
    t('## 要做成什么'),
    job.prompt,
    carried ? t('\n## 续用上一轮的草稿（第 {v} 版那一轮留下的）\n{v2}', { v: carriedVer, v2: carried }) : '',
    '',
    t('## 做完交什么'),
    job.resultHint ? job.resultHint : t('一段结论 + 落下的文件路径（如果有文件）'),
    '',
    t('## 怎么算做完'),
    job.verify
      ? t('会把这条命令跑一遍：`{c}`。退出码 0 才算过；过不了我会自己记下失败并提醒主人。').replace('{c}', job.verify)
      : t('没有自检命令，那就在最后一句写清"做完了什么、怎么核对"，别只写"完成了"。'),
    '',
    t('## 怎么说话（这一条最要紧）'),
  ];
  if (own) {
    lines.push(
      t('1. 这一轮跑在**它自己的面板**里 —— 你写的东西主人点开这块面板就看得到。'),
      t('2. **收尾只说结论**：不超过 200 字（"做完了没 / 结果是什么"一句答完）。'),
      t('   不写"我调用了哪些工具"、不重复中间过程、不写"综上所述 / 总结一下 / 希望对你有帮助"这类废话。'),
      t('3. 真要分几步说，就分段写（一段一个意思），别写成一整块长文。'),
    );
  } else {
    lines.push(
      t('1. **开工先说一句**：用 `ebot_say` 说你要干什么，一句话、不超过 30 字。别先铺一段计划。'),
      t('2. **每有一个能独立成立的结论就冒一句**：用 `ebot_say`，一句话，不超过 40 字。'),
      t('   别攒到最后一起倒 —— 主人是在手机上看这条聊天流，一坨千字他读不下去。'),
      t('3. **收尾只说结论**：不超过 200 字（他问的"做完了没 / 结果是什么"就这一句答完）。'),
      t('   不写"我调用了哪些工具"、不重复中间过程、不写"综上所述 / 总结一下 / 希望对你有帮助"这类废话。'),
      t('4. 一次真说不完，就**多冒几句**（每句一个意思），不要写成一整块。'),
    );
  }
  lines.push(
    '',
    t('## 三条纪律'),
    t('1. 不许虚报：这一轮没成功的工具调用，就说没调上。图、文件、数字一个都不许编。'),
    t('2. 查资料时用当前可用的检索工具，核对来源和时间。'),
    t('3. 拿不准要不要动别人的东西时停下：写完结论就收工，别顺手改不相干的文件。'),
  );
  return lines.filter((x) => x !== '').join('\n');
}

const EBOT_TOOLS = [
  // 自己那一摊
  'ebot_state',
  'ebot_order',
  'ebot_cancel',
  'ebot_say',
  'plugin_params',
  'kb_add',
  // 派活（这是它最该会的：把活交给别人，自己不当苦力）
  'dispatch',
  'subagent_run',
  'ticket_*',
  'whiteboard_node',
  'whiteboard_list',
  'job_start',
  'job_list',
  'job_output',
  'job_kill',
  // 看全局 / 溯源
  'describe_layout',
  'history_search',
  'history_read',
  'read_file',
  'list_dir',
  'grep',
  'glob',
  'search',
  'kb_map',
  'kb_read',
  'recipe_search',
  'web_search',
  'web_fetch',
  'panel_experience',
  'todo_read',
  // 提醒与交付
  'sticker_post',
  'deliver_result',
  'ask_user_question',
];

/* ------------------------------------------------------------------ 插件 */

let disposeActive = null;

module.exports = {
  params: PARAMS,
  name: 'ebot',
  description: t('Ebot：会自己排班的助手 —— 到点自己起一轮去查资料 / 盯着活 / 校验结果 / 提醒你'),

  /**
   * 每个工作区一位 Ebot（换工作区就是另一个人、另一本账）。
   * 不声明的话默认全局一份 —— 两个项目共用一个助手，排的班和账全混。
   */
  storage: { project: ['.ensoul/state/ebot.json', CMD_FILE] },

  panel: {
    kind: 'ebot',
    label: t('Ebot'),
    hint: t('右侧边栏那条的"脑"：只管排班、盯梢、到点提醒（界面在右侧边栏，不占布局）'),
    title: t('Ebot'),
    body: 'messages',
    /** 旧面板（kind=dot）也能开成这一种 —— 上一版那套台账已经撤了，别让人打开一片空白 */
    aliases: ['dot'],
    /** 面板类型用于挂载后台会话与工具。排班台账在右侧栏，打开面板时显示简洁会话。 */
    look: { accent: '#2fb39a', showChat: true },
  },

  protocol: {
    summary:
      '会自己干活的助手：三类活（跑一件 / 盯一个文件或命令 / 到点提醒），三种排班（每 N 分钟 / 每天几点 / 某一个时刻），'
      + '一轮活在隐藏会话里跑，途中可以把进展用 ebot_say 一句一句冒进聊天流，跑完跑 verify 命令判过没过，'
      + '验不过会进「它想跟你说」并弹系统通知。',
    state: '.ensoul/state/ebot.json',
    cmd: CMD_FILE,
    commands: {
      pause: { value: 'boolean' },
      add: { title: 'string', prompt: 'string', every: 'number(分钟)', dailyAt: 'HH:MM', at: 'number(毫秒)', verify: 'string', kind: 'run|watch|remind', watch: 'string', remind: 'string' },
      patch: { id: 'string', patch: { status: 'active|paused', prompt: 'string', verify: 'string', every: 'number', dailyAt: 'HH:MM', carryFrom: 'string(旧轮次 runId，续用旧草稿)' } },
      remove: { id: 'string' },
      runNow: { id: 'string' },
      cancelRun: { id: 'string' },
      seen: { ids: 'string[]' },
      float: { on: 'boolean' },
    },
    fields: [
      'jobs[]{id,title,kind,every,dailyAt,at,prompt,verify,status,lastAt,nextAt,runs,lastResult,lastOk,logs[]}：它自己排的班',
      'jobs[].kind：run=跑一轮活 · watch=只盯着一个文件/命令 · remind=到点提醒你',
      'feed[]{id,at,kind,text,seen}：**它想跟你说的话**（结算结果 / 验没过 / 提醒）',
      'chat[]{id,at,role,text,hidden,interim,images, files}：右边栏那条聊天流；interim=1 是干活途中冒的临时一句',
      'live{jobId,title,since,runId,plannedAt,phase}：当前主要在途任务；inFlight[] 用相同结构列出所有在途任务',
      'jobs[].runNowAt：已排队的手动运行申请时间，0 表示无手动申请',
      'today{date,n}：今天自己起了几轮（吃 MAX_DAY_RUNS 硬顶）',
      'paused：歇着 —— 到点也不动，账照旧在',
      'jobs[].ver：这一件「定义」的版本号（改内容/自检/频率/上限/目标就 +1）；一轮活启动时快照 ver+plannedAt+该版 verify，回音只归档到发起它的那一版',
      'jobs[].rounds[]：旧版本的轮次归档{runId,ver,plannedAt,verify,at,ok,text,reason} —— 只供查阅，不改当前结论与排班；续用旧草稿用 patch{carryFrom: <旧轮次的 runId>}',
      'claims[]{key,runId,jobId,ver,plannedAt,at,state}：运行凭据，记录在途、结算、取消及中断',
    ],
    notes: [
      t('别直接改 state —— 走命令队列（每条带 panelId 与递增 seq）'),
      t('它一次只跑一件：排得再密也是串行的，不会并行烧账户'),
      t('重复任务最短间隔 5 分钟。每日运行上限可在 Ebot 设置里调整。'),
    ],
  },

  setup(api) {
    disposeActive?.();
    const state = normalize(api.state.load(null));
    const railState = createRailState(state);
    const cmdPath = api.dataPath(CMD_FILE);
    const scheduledPanels = new Map();
    const inFlight = new Map();
    let active = true;
    let live = null;
    let pendingSave = false;
    /**
     * **已经"提醒过一遍"的被去重格**（内存里，不落盘）：`id|ver|plannedAt`。
     * 只用来防同一句话在每 15 秒一拍的循环里反复刷屏，不参与任何判定。
     */
    const blockedNoted = new Set();

    /**
     * 落盘 —— 顺手把「此刻在跑哪一件」也写进去。
     *
     * 为什么非写不可：右边栏那颗"在干活"的点和标题上那句 `在干活`
     * 读的就是 `state.live`（见 src/renderer/shell/RightRail.tsx 的 pick()）。
     * 从前这个字段只活在 normalize 的默认值里（永远是 null），于是**排班真跑起来的时候
     * 界面上一点动静都没有** —— 用户看到的就是"它没理我"。现在 `live` 一变，
     * 账面上就跟着变。
     */
    const save = (duringDispose = false) => {
      if (!active && !duringDispose) return false;
      state.at = Date.now();
      const running = new Set(state.claims.filter((claim) => claim.state === 'running').map((claim) => claim.runId));
      state.inFlight = Array.from(inFlight.values())
        .filter((run) => run.phase !== 'remind' && running.has(run.runId))
        .map(({ jobId, title, since, runId, plannedAt, phase }) => ({ jobId, title, since, runId, plannedAt, phase }));
      state.live = state.inFlight.find((run) => run.runId === live?.runId) || state.inFlight[0] || null;
      pendingSave = api.state.save(state) === false;
      if (!pendingSave) railState.changed();
      return !pendingSave;
    };

    /**
     * **对话那条线**：右边栏里可以直接跟它说话（`cmd: 'chat'`）。
     *
     * 右侧边栏从状态中的 `chat[]` 读取完整对话。
     *
     * 它自己的那条后台面板（hidden 的 ebot 面板）才是真正跑模型的地方：
     * 这里写进来的话，下一拍被 `launch` 派给那条线，结论落回 `chat[]`。
     */
    function pushChat(role, text, jobId, extra) {
      const one = {
        id: `c${Date.now()}${Math.floor(Math.random() * 999)}`,
        at: Date.now(),
        role: role === 'user' ? 'user' : 'bot',
        text: String(text || '').slice(0, 4000),
        jobId: String(jobId || ''),
        hidden: 0,
        /* 这一条带的东西（图 / 文件），形状见 ChatItem —— 不带的就不写，别塞空数组 */
        ...(extra && typeof extra === 'object' ? extra : {}),
      };
      state.chat = [...(Array.isArray(state.chat) ? state.chat : []), one].slice(-MAX_CHAT);
      return one;
    }

    /* ── 它想跟你说 ────────────────────────────────────────────── */

    function say(kind, text, jobId) {
      const job = jobId ? state.jobs.find((x) => x.id === String(jobId)) : null;
      state.feed.unshift({
        id: `f${Date.now()}${Math.floor(Math.random() * 999)}`,
        at: Date.now(),
        kind,
        text: String(text || '').slice(0, 600),
        jobId: String(jobId || ''),
        seen: false,
        ...(job
          ? {
              job: {
                title: String(job.title || '').slice(0, 90),
                prompt: String(job.prompt || '').slice(0, 4000),
                kind: job.kind,
                every: num(job.every),
                dailyAt: String(job.dailyAt || ''),
                verify: String(job.verify || '').slice(0, 1000),
                resultHint: String(job.resultHint || '').slice(0, 300),
              },
            }
          : {}),
      });
      state.feed = state.feed.slice(0, MAX_FEED);
    }

    /**
     * 该叫你就叫你。
     *
     * 为什么走 electron.Notification 而不是自己画个气泡：这软件最小的时候你看不见，
     * 而"提醒"的全部意义就是**你不在看着它的时候**还能收到（跟 plugins/desk-notify 一个路子）。
     * 拿不到就当没这一步 —— 提醒失败不该把这一轮活弄挂。
     */
    function notify(title, body) {
      if (!process.versions.electron || process.type !== 'browser') return;
      try {
        const { Notification } = require('electron');
        if (!Notification.isSupported()) return;
        const n = new Notification({ title: String(title || 'Ebot'), body: String(body || '').slice(0, 300), silent: false });
        n.on('click', () => {
          try {
            api.activatePanel(state_ownerPanelId || '');
          } catch { /* 点不开就算了 */ }
        });
        n.show();
        // 对象必须留着引用，否则会被回收、通知一闪就没
        KEEP.push(n);
        if (KEEP.length > 8) KEEP.shift();
      } catch { /* 提醒不是开工的前提 */ }
    }

    /* ── 今天起了几轮（硬顶） ──────────────────────────────────── */

    function todayCount(now) {
      const d = new Date(now);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      if (!state.today || state.today.date !== key) {
        state.today = { date: key, n: 0 };
        return 0;
      }
      return num(state.today.n);
    }

    function bumpToday(now) {
      todayCount(now);
      state.today.n = num(state.today.n) + 1;
    }

    /* ── 命令队列 ──────────────────────────────────────────────── */

    function readCmds() {
      const raw = readJson(cmdPath);
      return raw && Array.isArray(raw.cmds) ? raw.cmds : [];
    }

    function clearCmds() {
      try {
        fs.rmSync(cmdPath, { force: true });
      } catch { /* 清不掉就留着，下一拍还会走到这里 */ }
    }

    function newJob(src) {
      const now = Date.now();
      const every = num(src.every) ? Math.max(MIN_EVERY_MIN, num(src.every)) : 0;
      const dailyAt = atToday(src.dailyAt, now) ? String(src.dailyAt) : '';
      let at = num(src.at);
      /*
       * 三种排班一个都没填 = **只跑一次**，那就"现在跑"。
       *
       * 这里原来留空 → at=0 → nextAt() 返回 0 → nextAt <= now 永远不成立，
       * 这一件排上以后**一次都不会动**（界面上看着排上了，其实是个死条）。
       * 留 8 秒的余量：让"排上"和"跑"这两件事在时间上分开，面板还来得及画出来。
       */
      if (!every && !dailyAt && !at) at = now + 8_000;
      const one = {
        id: String(src.id || `j${randomUUID()}`),
        title: String(src.title || src.prompt || t('一件活')).slice(0, 90),
        kind: ['run', 'watch', 'remind'].includes(src.kind) ? src.kind : 'run',
        prompt: String(src.prompt || '').slice(0, 4000),
        resultHint: String(src.resultHint || '').slice(0, 300),
        verify: String(src.verify || '').slice(0, 1000),
        watch: String(src.watch || '').slice(0, 400),
        remind: String(src.remind || '').slice(0, 400),
        every,
        dailyAt,
        at,
        model: String(src.model || '').trim().slice(0, 200),
        runIn: ['own', 'new', 'ebot'].includes(src.runIn) ? src.runIn : 'own',
        maxRuns: Math.max(0, num(src.maxRuns) || 0),
        /* 跑到什么时候为止（毫秒时间戳；0 = 不设限）—— 见 nextAt 里那道闸 */
        until: Math.max(0, num(src.until) || 0),
        /*
         * **定义版本**。
         *
         * 一轮活跑起来之后，回音要几十秒到几分钟才回来；这期间用户可能把任务改了
         * （内容 / 自检 / 频率 / 超时）。从前回调读的是**同一个可变对象**，于是旧那一轮
         * 会被新自检判定、按新频率顺延 nextAt —— 结论记到了不属于它的那一版上。
         *
         * 现在每次定义真变了就 `ver+1`（见 applyCmd 的 patch 分支），
         * 发起一轮时把 `ver / plannedAt / verify` 快照下来（见 launch 里的 snap），
         * 回调只归档到发起它的那一版（见 settle）。老账没有这一格 → 回落成 1。
         */
        ver: 1,
        verAt: now,
        /** 旧版本的轮次回音归档（只读查阅，不改当前版本的结论与排班） */
        rounds: [],
        /** 显式"续用旧草稿"：填一个旧轮次的 runId（见 brief 与 patch{carryFrom}） */
        carryFrom: '',
        status: 'active',
        createdAt: now,
        lastAt: 0,
        /**
         * **「上次检查」和「上次交付」这两个时刻是两件事**。
         *
         * `lastAt` 一直只有一个含义：**这一轮什么时候开跑的**。可界面上写的是
         * 「最近一次」，用户读成"它最近一次干完事是什么时候" —— 那就不对了：
         *   · 巡检跑了一圈**没发现东西**：检查动了，交付没动；
         *   · 交付失败要重试：检查不该再算一次；
         *   · 到点但被推迟 / 没开跑：两个时间都该停在上一轮。
         * 老账里没有这两个字段，读的时候一律回落到 lastAt（见 RightRail 的 pick）。
         */
        lastCheckAt: 0,
        lastDeliverAt: 0,
        nextAt: 0,
        runNowAt: 0,
        runs: 0,
        lastResult: '',
        lastOk: null,
        logs: [],
        panelId: '',
        taskId: '',
      };
      one.nextAt = nextAt(one, now);
      return one;
    }

    function applyCmd(cmd, afterCommit, tool = false) {
      if (!cmd || typeof cmd !== 'object') return false;
      switch (String(cmd.cmd || '')) {
        case 'pause':
          state.paused = !!cmd.value;
          return true;
        case 'add': {
          const one = newJob(cmd);
          const content = one.kind === 'watch' ? one.watch : one.kind === 'remind' ? one.remind || one.title : one.prompt;
          if (!content.trim() || state.jobs.some((job) => job.id === one.id)) return false;
          state.jobs = [...state.jobs, one].slice(-30);
          return true;
        }
        case 'patch': {
          const one = state.jobs.find((x) => x.id === String(cmd.id || ''));
          if (!one) return false;
          const p = cmd.patch;
          if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
          const timing = [one.every, one.dailyAt, one.at, one.maxRuns, one.until];
          /*
           * **改定义就换一版**。
           *
           * 先记下改之前的定义指纹，改完再比一次：真变了才 `ver+1`。
           * 为什么不当场把正在跑的那一轮"作废"：那一轮已经把活发出去了，
           * 收不回来；能做的只有**别让它按新定义结算**（见 settle 与 launch 里的 snap）。
           * 暂停 / 继续不算改定义（`defOf` 不收 status），所以不会平白多一版。
           */
          const before = defOf(one);
          if (p.status === 'active' || p.status === 'paused') one.status = p.status;
          if (p.title) one.title = String(p.title).slice(0, 90);
          if (p.prompt !== undefined) one.prompt = String(p.prompt).slice(0, 4000);
          if (p.resultHint !== undefined) one.resultHint = String(p.resultHint || '').slice(0, 300);
          if (p.remind !== undefined) one.remind = String(p.remind).slice(0, 400);
          if (p.watch !== undefined) one.watch = String(p.watch).slice(0, 400);
          if (p.kind && ['run', 'watch', 'remind'].includes(p.kind)) one.kind = p.kind;
          if (p.verify !== undefined) one.verify = String(p.verify).slice(0, 1000);
          if (p.every !== undefined) one.every = num(p.every) ? Math.max(MIN_EVERY_MIN, num(p.every)) : 0;
          if (p.dailyAt !== undefined) one.dailyAt = atToday(p.dailyAt, Date.now()) ? String(p.dailyAt) : '';
          if (p.at !== undefined) one.at = Math.max(0, num(p.at));
          /* 那三格也认（见 newJob 里那段注释：模型 / 在哪跑 / 跑够几次就停） */
          if (p.model !== undefined) one.model = String(p.model || '').trim().slice(0, 200);
          if (p.runIn !== undefined && ['own', 'new', 'ebot'].includes(p.runIn)) one.runIn = p.runIn;
          if (p.maxRuns !== undefined) one.maxRuns = Math.max(0, num(p.maxRuns) || 0);
          /* 跑到什么时候为止（毫秒时间戳；0 = 不设限） */
          if (p.until !== undefined) one.until = Math.max(0, num(p.until) || 0);
          /*
           * **显式「续用旧草稿」**：把旧轮次那段结论挂到新这一轮的任务书上
           * （`carryFrom` = 旧轮次的 runId；空串 = 不续用）。不写这个的话，
           * 旧那一轮的产物只留在 `rounds` 里给人翻，**不会被自动当成新轮的起稿**。
           */
          if (p.carryFrom !== undefined) one.carryFrom = String(p.carryFrom || '').slice(0, 200);
          const after = defOf(one);
          if (after !== before) {
            one.ver = num(one.ver) + 1;
            one.verAt = Date.now();
          }
          if ([one.every, one.dailyAt, one.at, one.maxRuns, one.until].some((value, i) => value !== timing[i])) {
            one.nextAt = nextAt(one, Date.now());
          }
          return true;
        }
        case 'remove': {
          const id = String(cmd.id || '');
          const ids = new Set(state.jobs.filter((job) => tool && !id || job.id === id).map((job) => job.id));
          if (!ids.size && (!tool || id)) return false;
          state.jobs = state.jobs.filter((job) => !ids.has(job.id));
          if (!tool) state.feed = state.feed.filter((entry) => !ids.has(entry.jobId));
          for (const target of ids) stageStops(target, afterCommit);
          return true;
        }
        case 'runNow': {
          const one = state.jobs.find((x) => x.id === String(cmd.id || ''));
          if (!one || reachedLimit(one, Date.now())) return false;
          if (!one.runNowAt) one.runNowAt = Date.now();
          return true;
        }
        case 'cancelRun': {
          const id = String(cmd.id || '');
          const job = state.jobs.find((one) => one.id === id);
          if (!job) return false;
          const stopped = stageStops(id, afterCommit);
          if (!stopped && !job.runNowAt) return false;
          job.runNowAt = 0;
          return true;
        }
        /*
         * **打开某件活自己的面板**（台账里那个「打开它的面板」按钮）。
         *
         * 为什么不做成脸直接调 `api.panel.activate`：脸的权限只有"读 / 写工作区文件"
         * 这四样（见 PanelFaceProps），拿不到面板控制 —— 走命令队列才是那个口子。
         */
        case 'open': {
          const one = state.jobs.find((x) => x.id === String(cmd.id || ''));
          if (!one) return false;
          const known = api.panels().some((panel) => panel.id === one.panelId);
          const place = known ? one.panelId : one.runIn === 'ebot' ? ensureOwner() : makeJobPanel(one);
          if (!place) return false;
          one.panelId = place;
          afterCommit.push(() => {
            if (!api.activatePanel(place)) throw new Error(t('打不开任务面板。'));
          });
          return true;
        }
        case 'seen': {
          const ids = Array.isArray(cmd.ids) ? cmd.ids.map(String) : [];
          for (const f of state.feed) if (ids.includes(f.id)) f.seen = true;
          return true;
        }
        case 'feedRemove': {
          const ids = Array.isArray(cmd.ids) ? cmd.ids.map(String) : [];
          const one = String(cmd.id || '');
          const jobs = Array.isArray(cmd.jobIds) ? cmd.jobIds.map(String) : [];
          const names = Array.isArray(cmd.names) ? cmd.names.map(String) : [];
          const want = ids.length ? ids : one ? [one] : [];
          if (!want.length && !jobs.length && !names.length) return false;
          const nameOf = (f) => {
            const m = /「([^」]+)」/.exec(String(f.text || ''));
            return m ? m[1] : '';
          };
          state.feed = state.feed.filter(
            (f) =>
              !want.includes(f.id) &&
              !jobs.includes(String(f.jobId || '')) &&
              !(names.length && names.includes(nameOf(f))),
          );
          return true;
        }
        /*
         * **直接跟它说话**（右边栏那个输入框）。
         *
         * 它不是一个"作业" —— 排班是排班，闲聊是闲聊。这里只把这句话记进对话线，
         * 然后由下面那一拍把它交给它自己那条后台面板（见 chatQueue）。
         */
        case 'chat': {
          const text = String(cmd.text || '').trim().slice(0, 4000);
          const imgs = Array.isArray(cmd.images) ? cmd.images.map((x) => String(x)).filter(Boolean) : [];
          const files = Array.isArray(cmd.files) ? cmd.files.map((x) => String(x)).filter(Boolean) : [];
          if (!text && !imgs.length && !files.length) return false;
          pushChat('user', text, '', {
            ...(imgs.length ? { images: imgs } : {}),
            ...(files.length ? { files } : {}),
          });
          chatQueue.push({
            text: text || (imgs.length ? t('（看图）') : t('（看文件）')),
            images: imgs,
          });
          return true;
        }
        case 'hide': {
          const id = String(cmd.id || '');
          const one = state.chat.find((c) => c.id === id);
          if (!one) return false;
          one.hidden = cmd.hide === false ? 0 : 1;
          return true;
        }
        /** 把显示上藏起来的那些**全清掉**（只清显示标记，记忆照旧） */
        case 'unhide': {
          for (const c of state.chat) c.hidden = 0;
          return true;
        }
        case 'float':
          return false;
        default:
          return false;
      }
    }

    /** 界面那块面板的 id（浮成桌宠要它；命令里带上谁点的就记谁） */
    let state_ownerPanelId = '';

    function applyAndSave(command, tool = false) {
      const before = structuredClone(state);
      const queueSize = chatQueue.length;
      const afterCommit = [];
      try {
        if (!applyCmd(command, afterCommit, tool)) return false;
        if (!save()) throw new Error(t('Ebot 状态保存失败，请重试。'));
      } catch (e) {
        Object.assign(state, before);
        chatQueue.length = queueSize;
        throw e;
      }
      for (const commit of afterCommit) commit();
      return true;
    }

    function wakeChat() {
      try {
        if (chatQueue.length && !chatTask) {
          const owner = ensureOwner();
          if (owner) pumpChat(owner);
        }
      } catch (e) {
        api.log(t('[ebot] 立刻回话失败（下一拍再试）：'), (e && e.message) || e);
      }
    }

    function drainCommands() {
      if (!active) return;
      const cmds = readCmds().sort((a, b) => num(a && a.seq) - num(b && b.seq));
      if (!cmds.length) return;
      for (const command of cmds) {
        const seq = num(command && command.seq);
        if (seq <= state.cmdSeq) continue;
        const previous = state.cmdSeq;
        state.cmdSeq = seq;
        try {
          if (!applyAndSave(command) && !save()) throw new Error(t('Ebot 状态保存失败，请重试。'));
        } catch (e) {
          state.cmdSeq = previous;
          api.log((e && e.message) || e);
          return;
        }
        if (command.panelId) state_ownerPanelId = String(command.panelId);
      }
      clearCmds();
      wakeChat();
    }

    api.addSettingsSection({
      id: 'controls',
      label: 'Ebot',
      hidden: true,
      view: railState.view,
      onAction(action, raw) {
        if (!active || action !== 'command') throw new Error(t('未知的 Ebot 操作。'));
        let command;
        try { command = JSON.parse(raw); } catch { throw new Error(t('Ebot 命令格式无效。')); }
        if (!command || typeof command !== 'object' || Array.isArray(command)) {
          throw new Error(t('Ebot 命令格式无效。'));
        }
        if (command.expectedWorkspace !== undefined && command.expectedWorkspace !== api.workspace) {
          throw new Error(t('工作区已切换，请在当前工作区重新操作。'));
        }
        const dailyAt = command.cmd === 'patch' ? command.patch?.dailyAt : command.dailyAt;
        if (dailyAt && !atToday(dailyAt, Date.now())) throw new Error(t('请输入有效的每天运行时间，格式为 HH:MM。'));
        if (['patch', 'remove', 'runNow', 'cancelRun', 'open'].includes(command.cmd)) {
          const job = state.jobs.find((one) => one.id === String(command.id || ''));
          if (!job) throw new Error(t('找不到这件 Ebot 任务。'));
          if (command.cmd === 'runNow' && reachedLimit(job, Date.now())) {
            throw new Error(t('这件任务已到结束时间或运行上限。'));
          }
        }
        if (!applyAndSave(command)) throw new Error(t('Ebot 命令未应用，请检查任务内容或操作。'));
        if (command.panelId) state_ownerPanelId = String(command.panelId);
        wakeChat();
      },
    });

    /* ── 同时在跑几件（只数它派出去的）──────────────────────────── */

    /**
     * **"这块面板算不算 Ebot 自己的"** —— 四条来源都算：
     *   · `state.owner`（它自己那条后台线，见 ensureOwner）
     *   · 此刻正在跑那一轮的面板（`live.panelId`）
     *   · 用户手上那块 kind='ebot' 的面板
     *   · **它自己开出来的工位 / 分身面板**（`derivedFrom` 沿着走能走到上面任一块）
     *
     *
     * 沿 `derivedFrom` 往上走最多 8 跳并防环：工位 → 分身 → 分身的分身都有。
     */
    function isEbotPanel(pid, scheduledOnly = false) {
      const id = String(pid || '');
      if (!id) return false;
      if (scheduledOnly && !scheduledPanels.size) return false;
      if (scheduledPanels.has(id)) return true;
      const panels = api.panels() || [];
      const byId = new Map(panels.map((x) => [String(x.id || ''), x]));
      /** 这一块自己是不是"根上的 Ebot"（不看 derivedFrom） */
      const isRoot = (x) =>
        !!x && (String(x.id || '') === String(state.owner || '') || x.kind === 'ebot');

      let cur = byId.get(id);
      if (!cur) return !scheduledOnly && id === String(state.owner || '');
      const seen = new Set();
      for (let i = 0; i < 8; i += 1) {
        if (!cur || seen.has(String(cur.id))) break;
        if (scheduledPanels.has(String(cur.id)) || (!scheduledOnly && isRoot(cur))) return true;
        seen.add(String(cur.id));
        cur = cur.derivedFrom ? byId.get(String(cur.derivedFrom)) : undefined;
      }
      return false;
    }

    /**
     * **此刻它派出去、还没结算的活有几件。**
     *
     * 数的是任务账里还没落定的那些（queued / running / cancelling）。
     *
     * ── 为什么不能直接数 `api.tasks.list(pid).length` ─────────────────────
     * 那个方法的可见性判据是"发起面板是这块 **或者 目标面板是这块**，再加上沿
     * `parentTaskId` 向上追溯"。后两种情形也会计入其他面板派来的任务。
     * 并发限制只计入 Ebot 发起的任务。
     *
     * 所以这里自己走一遍：**取整本任务账**（`api.tasks.list()` 不传面板 = 全部，
     * 见 task-service 的 visible：`!panelId` 直接放行），再沿 `parentTaskId` 找到
     * **最上面那个发起面板**，那个发起面板是 Ebot 的才算数。
     *
     * ── 为什么必须取全账、不能 `list(pid)` ────────────────────────────────
     * Ebot 的活可能派在**好几块面板**里（它的后台线、某件活的工位、用户那块 ebot 面板），
     * `list(pid)` 只给"这块发起 / 这块是目标"的那一批 —— 换个工位再派就数不到前一块
     * 派出去的，上限形同虚设。全账跑一遍只是内存里的 filter，不值得为它省。
     *
     * 孙辈（分身再派出去的）也因此能数进去 —— 机器被压住的时候，压住它的往往正是那些孙辈。
     *
     * 读不到就当 0：老核心没这个口子、或者账本一时读不出来时，
     * 宁可放行（宁可少拦一次，也别把派单整个卡死）。
     */
    function busyTasks() {
      try {
        const list = api.tasks && typeof api.tasks.list === 'function' ? api.tasks.list() : [];
        const rows = Array.isArray(list) ? list : [];
        const byId = new Map(rows.map((x) => [String((x && x.id) || ''), x]));
        /** 这条任务最上面的发起面板是谁 */
        const rootOf = (task) => {
          let cur = task;
          const seen = new Set();
          for (let i = 0; i < 8; i += 1) {
            const up = cur && cur.parentTaskId ? byId.get(String(cur.parentTaskId)) : null;
            if (!up || seen.has(String(up.id))) break;
            seen.add(String(up.id));
            cur = up;
          }
          return String((cur && cur.originPanelId) || '');
        };
        return rows.filter((x) => {
          if (!x || !['queued', 'running', 'cancelling'].includes(String(x.status || ''))) return false;
          return isEbotPanel(rootOf(x));
        });
      } catch {
        return [];
      }
    }

    function busyCount() {
      return busyTasks().length;
    }

    /** 同时在跑上限（参数优先，读不到用常量）—— 排班那一拍和工具闸门共用同一个数 */
    function concurrencyLimit() {
      return Math.max(1, num(api.param('maxConcurrent', MAX_CONCURRENT)));
    }

    /* ── 跑一件活 ──────────────────────────────────────────────── */

    function launch(pid, job) {
      /* 它正忙（还在回别人那几句）就先不派：**这一拍不算跑过**，nextAt 不动，下一拍再来 */
      try {
        if (typeof api.isRunning === 'function' && api.isRunning(pid)) {
          /* 阻塞持续 8 次轮询（约两分钟）时，提示任务在等待面板空闲。 */
          job.busyTicks = num(job.busyTicks) + 1;
          if (job.busyTicks === 8) {
            say('news', t('「{t}」到点了，但那条后台线还在忙，排队等着（每拍再试一次）。', { t: job.title }), job.id);
          }
          return false;
        }
      } catch { /* 老核心没这口子：照旧往下走 */ }
      job.busyTicks = 0;

      const run = beginRound(job, 'run', pid);
      if (!run) return false;
      const { runId } = run;
      const ctrl = new AbortController();
      run.stop = () => ctrl.abort();
      scheduledPanels.set(pid, runId);
      const endScheduledTurn = () => {
        if (scheduledPanels.get(pid) === runId) scheduledPanels.delete(pid);
      };
      const fail = (e) => {
        endScheduledTurn();
        completeRound(run, t('这一轮没回上：{e}', { e: (e && e.message) || e }), false);
      };
      let reply;
      try {
        reply = api.send(pid, brief(job), undefined, { signal: ctrl.signal });
      } catch (e) {
        fail(e);
        return true;
      }
      void Promise.resolve(reply)
        .then((res) => {
          endScheduledTurn();
          if (!active || inFlight.get(runId) !== run) return;
          const text = String((res && res.content) || (res && res.error) || '').trim();
          const body = text || t('（这一轮没交回正文）');
          const ok = res?.ok === true;
          if (!ok || !run.verify) {
            completeRound(run, body, ok);
            return;
          }
          run.phase = 'verify';
          const claim = state.claims.find((entry) => entry.runId === runId);
          if (claim) claim.phase = run.phase;
          if (!save()) {
            completeRound(run, t('自检尚未执行，Ebot 状态保存失败。'), false);
            return;
          }
          run.stop = runVerify(run.verify, (code, out) => {
            const head = code === 0
              ? t('自检过（退出码 0）。')
              : t('自检没过（退出码 {c}）。', { c: String(code) });
            const tail = out ? t('自检输出：{o}', { o: out.slice(-600) }) : '';
            completeRound(run, [head, tail, body].filter(Boolean).join('\n\n'), code === 0);
          });
        })
        .catch(fail);
      return true;
    }

    /* ── 定义版本：一轮的快照、归档与去重 ────────────────── */

    /** 去重账最多留几条（够覆盖一天的排班；只是个防呆，不参与判定以外的任何事） */
    const CLAIMS_MAX = 200;

    /** 去重键：任务id + 定义版本 + 计划触发时刻 */
    function claimKey(job, snap) {
      return `${String((job && job.id) || '')}|${num(snap && snap.ver)}|${num(snap && snap.plannedAt)}${snap?.manual ? '|manual' : ''}`;
    }

    function beginRound(job, phase, panelId = '') {
      const before = { runs: job.runs, lastAt: job.lastAt, taskId: job.taskId, panelId: job.panelId, runNowAt: job.runNowAt };
      const oldClaims = state.claims;
      const oldToday = { ...state.today };
      const oldLive = state.live;
      const oldInFlight = state.inFlight;
      const since = Date.now();
      const run = {
        runId: `ebot:${job.id}:${randomUUID()}`,
        jobId: job.id,
        title: job.title,
        ver: job.ver,
        plannedAt: plannedTime(job),
        manual: !!job.runNowAt,
        verify: phase === 'watch' ? job.watch.trim() : job.verify,
        panelId,
        phase,
        since,
      };
      state.claims = [
        { ...run, key: claimKey(job, run), at: since, state: 'running' },
        ...oldClaims,
      ].slice(0, CLAIMS_MAX);
      inFlight.set(run.runId, run);
      if (phase === 'run') live = run;
      job.runs++;
      job.lastAt = since;
      job.taskId = run.runId;
      if (panelId) job.panelId = panelId;
      job.runNowAt = 0;
      bumpToday(since);
      if (save()) return run;
      state.claims = oldClaims;
      state.today = oldToday;
      Object.assign(job, before);
      detachRound(run);
      state.live = oldLive;
      state.inFlight = oldInFlight;
      return null;
    }

    function detachRound(run, stop = false) {
      inFlight.delete(run.runId);
      if (live === run) live = null;
      if (stop) run.stop?.();
    }

    function completeRound(run, text, ok, endState = 'settled') {
      if (!active || inFlight.get(run.runId) !== run) return;
      detachRound(run, endState === 'timedOut');
      settle(run, text, ok, endState);
      save();
    }

    function stageStops(id, afterCommit) {
      let stopped = false;
      for (const run of inFlight.values()) {
        if (run.jobId !== id) continue;
        settle(run, t('这一轮已取消。'), false, 'cancelled');
        afterCommit.push(() => detachRound(run, true));
        stopped = true;
      }
      return stopped;
    }

    /** 旧版本的轮次：只落进 `rounds` 供查阅，一律不碰当前结论 / 交付时刻 / nextAt */
    function archiveRound(job, snap, text, ok, reason) {
      if (!job) return;
      job.rounds = [
        ...(Array.isArray(job.rounds) ? job.rounds : []),
        {
          runId: String(snap.runId || ''),
          ver: num(snap.ver),
          plannedAt: num(snap.plannedAt),
          verify: String(snap.verify || '').slice(0, 1000),
          title: String(snap.title || '').slice(0, 90),
          at: Date.now(),
          ok: ok === null ? null : !!ok,
          text: String(text || '').slice(0, 1200),
          reason: String(reason || ''),
        },
      ].slice(-ARCHIVE_MAX);
    }

    /**
     * **一轮活收尾的唯一入口**（`launch` / 超时那一拍都走它）。
     *
     * 判据只有一条：快照里的版本号 == 当前版本号。
     *   · 一样 → 正常结算（finish：写结论、检查/交付时刻、按当前定义推 nextAt）
     *   · 不一样 → **只归档**：不看新自检、不写检查/交付时刻、不动 nextAt
     *
     * 这就是建议里那句"旧轮次的回调会按新定义结算"的正解：旧那一轮没资格改新版本。
     */
    function settle(snap, text, ok, endState = 'settled') {
      const job = state.jobs.find((entry) => entry.id === snap.jobId);
      const claim = state.claims.find((entry) => entry.runId === snap.runId);
      const body = String(text || '').trim();
      const earlier = job && (snap.ver !== job.ver || (num(job.lastAt) > snap.since && job.taskId !== snap.runId));
      if (claim) {
        claim.state = endState === 'settled' && (!job || earlier) ? 'archived' : endState;
        claim.at = Date.now();
      }
      if (!job) return;
      if (earlier) {
        const reason = snap.ver !== job.ver
          ? t('这一轮属于第 {s} 版，当前是第 {v} 版', { s: snap.ver, v: job.ver })
          : t('当前已有更新的轮次');
        archiveRound(job, snap, body, ok, reason);
        say('news', t('「{t}」较早的一轮已归档。', { t: job.title }), job.id);
        return;
      }
      finish(job, body, ok, endState);
    }

    function recoverRounds() {
      for (const claim of state.claims) {
        if (claim.state !== 'running') continue;
        if (!claim.runId) {
          claim.state = 'interrupted';
          claim.at = Date.now();
          continue;
        }
        const job = state.jobs.find((entry) => entry.id === claim.jobId);
        const sameVersion = job && claim.ver === job.ver;
        settle({
          ...claim,
          since: claim.since || claim.at,
          title: claim.title || (sameVersion ? job.title : ''),
          verify: claim.verify || (sameVersion ? (job.kind === 'watch' ? job.watch : job.verify) : ''),
        }, t('Ebot 在这一轮中断，完成结果未知。'), false, 'interrupted');
      }
    }

    /** 自检退出、超时或取消都只处理一次。 */
    function runVerify(cmd, done) {
      let child;
      let timerId;
      let called = false;
      let out = '';
      const stop = () => {
        const kill = () => {
          try { child.kill('SIGKILL'); } catch { /* 进程可能刚退出 */ }
        };
        if (process.platform !== 'win32' || !child.pid) return kill();
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).once('error', kill);
        } catch {
          kill();
        }
      };
      const once = (code, result, terminate = false) => {
        if (called) return;
        called = true;
        clearTimeout(timerId);
        if (terminate) stop();
        done(code, result);
      };
      const cancel = () => {
        if (called) return;
        called = true;
        clearTimeout(timerId);
        stop();
      };
      try {
        child = spawn(cmd, { cwd: api.workspace || undefined, shell: true, windowsHide: true });
      } catch (e) {
        once(-1, t('起不了这条命令：{e}', { e: (e && e.message) || e }));
        return;
      }
      const grab = (b) => { out = (out + String(b)).slice(-4000); };
      child.stdout?.on('data', grab);
      child.stderr?.on('data', grab);
      timerId = setTimeout(() => {
        once(-1, t('自检超时（上限 {m} 分钟）', { m: Math.round(VERIFY_TIMEOUT / 60_000) }) + '\n' + out, true);
      }, VERIFY_TIMEOUT);
      child.on('error', (e) => once(-1, String((e && e.message) || e)));
      child.on('close', (code) => once(typeof code === 'number' ? code : -1, out));
      return cancel;
    }

    /**
     * 右边栏里那个人说的一句话 → 交给自己那条后台面板。
     *
     * 为什么不在这里 `await` 一整轮：一轮对话可能要几分钟、要调一串工具，
     * 而这条定时器每 15 秒一拍 —— 挂着等就把整条线堵死了（别的班次全停）。
     * 所以照 `launch` 那条路：**submit 一个任务**，回来那一拍结算，
     * 结论用 `pushChat('bot', …)` 落回对话线 —— 用户看到的就是"它回了一句"。
     */
    const chatQueue = [];
    /** 正在回的那一句（起手时间 + 面板 id），结算时把正文写回对话线 */
    let chatTask = null;

    /**
     * 拿到（或建出）那条**后台身份面板**的 id —— 派活、回话都用它，绝不开第二块。
     *
     * 这块面板是 hidden 的：不占布局、不进历史（longFlow）、不挡重启（noBlock）。
     * 用户那一侧看的是右侧边栏，不是这块面板。
     */
    function ensureOwner() {
      const all = api.panels();
      /*
       * 按 `state.owner` 找到专用后台面板。缺少记录时新建后台面板并持久化 ID，
       * 避免选中同样为 kind=ebot 的交互面板而阻塞排班任务。
       */
      const saved = String(state.owner || '');
      let id = '';
      if (saved) {
        const hit = all.find((p) => p.id === saved && p.kind === 'ebot');
        if (hit) {
          id = saved;
          /* 已保存的面板可能沿用旧工具列表，复用时同步当前权限。 */
          try {
            const have = Array.isArray(hit.tools) ? hit.tools : [];
            if (!hit.noWorkspacePrompt || have.length !== EBOT_TOOLS.length || EBOT_TOOLS.some((x) => !have.includes(x))) {
              api.patchPanel(id, { tools: EBOT_TOOLS, noWorkspacePrompt: true });
            }
          } catch { /* 老核心没这个口子：不影响别的事 */ }
        }
      }
      if (!id) {
        try {
          const made = api.createPanel({
            kind: 'ebot',
            title: 'Ebot · 后台',
            hidden: true,
            longFlow: true,
            noBlock: true,
            noWorkspacePrompt: true,
            tools: EBOT_TOOLS,
          });
          id = String((made && made.id) || '');
        } catch (e) {
          api.log(t('[ebot] 后台线开不出来：'), (e && e.message) || e);
        }
      }
      if (!id) return '';
      state_ownerPanelId = id;
      /* 记进账里：下次（哪怕进程重启）就不用再新建一块 —— 见上面那段注释 */
      if (String(state.owner || '') !== id) {
        state.owner = id;
        save();
      }
      /*
       * **模型**：设置里指定了就钉在这一块上（`setModel` 只钉这一块，
       * 不碰"用户上次手动选的"那个全局值 —— 那是另一块面板的事）。
       * 没指定就什么都不做，它跟着软件默认走。
       */
      const pick = String(api.param('model') || '').trim();
      if (pick) {
        try {
          api.setModel(id, pick);
        } catch { /* 老版本没有这个口子，不影响别的事 */ }
      }
      return id;
    }

    function ensureJobPanel(job) {
      const want = String((job && job.panelId) || '');
      if (job && job.runIn === 'new') {
        const prev = String(job.panelId || '');
        const made = makeJobPanel(job);
        if (made) {
          if (prev && prev !== made) {
            try {
              api.hidePanel(prev);
            } catch {
              /* 老核心没这口子：那就留着，别把这一轮也弄挂 */
            }
          }
          job.panelId = made;
        }
        return made;
      }
      if (want) {
        const hit = api.panels().find((p) => p.id === want);
        if (hit) return want;
      }
      const made = makeJobPanel(job);
      if (made && job) {
        job.panelId = made;
        save();
      }
      return made;
    }

    /** 建一块活面板（ensureJobPanel 的里子：建、钉模型、返回 id） */
    function makeJobPanel(job) {
      let id = '';
      try {
        const made = api.createPanel({
          kind: 'chat',
          title: String((job && job.title) || t('一件活')).slice(0, 40),
          /*
           * 不给工具白名单 —— 这块面板是 kind='chat' 的普通会话。
           *
           * 核心的装配规则（src/main/agent.ts 的 toolsForPanel）只在"员工工作面"
           * （`noWorkspacePrompt`）上才认 `Panel.tools` 这份白名单；给普通 chat 面板
           * 传 tools 等于白传（它照样按 'full' 权限配齐整张表）。
           * 真要把白名单收紧，就得同时打开 noWorkspacePrompt —— 那会把这块面板的
           * 系统提示换成"员工工作面"那一套底座，对"一件活在它自己面板里跑"来说
           * 是另一层改动，不在这轮顺手做（不趁手改不相干的东西）。
           *
           * 于是它跟**你亲手开的一块会话**是同一档能力，这也正是"派进去、你能看到、也能接手聊"
           * 该有的样子。收紧能力这件事留给任务书里的纪律（见 brief() 那三条），
           * 跟从前跑在后台线上时一样。
           */
          derivedFrom: String(state.owner || ''),
        });
        id = String((made && made.id) || '');
      } catch (e) {
        api.log(t('[ebot] 这件活的面板开不出来：'), (e && e.message) || e);
      }
      if (!id) return '';
      /* 模型：**这一件自己指定的优先**（job.model），没指定才跟 Ebot 的参数走 */
      const pick = String((job && job.model) || api.param('model') || '').trim();
      if (pick) {
        try {
          api.setModel(id, pick);
        } catch { /* 老核心没这个口子，不影响别的事 */ }
      }
      return id;
    }

    function flushChat(pid) {
      const head = chatQueue[0];
      if (!head) return false;
      /*
       * **它正忙就先别送** —— 这一句留在队里，等它空下来（下一拍）再发。
       *
       * 为什么必须在这儿判：`api.send` 撞上"面板仍在执行或收尾"会**立刻**返回
       * {ok:false,error}，那条红字就会被当成"它回了一句"写进对话线 ——
       * 用户看到的是"没回上：面板仍在执行"，而他明明只是又问了一句。
       * 排队的意思是"等它答完接着答"，不是"报个错给他看"。
       */
      try {
        if (typeof api.isRunning === 'function' && api.isRunning(pid)) return false;
      } catch { /* 老核心没这口子：照旧往下走 */ }
      chatQueue.shift();
      const text = String(head.text || '').trim();
      const imgs = Array.isArray(head.images) ? head.images : [];
      if (!text && !imgs.length) return false;
      const task = { at: Date.now(), panelId: pid, ctrl: new AbortController() };
      chatTask = task;
      /*
       * **fire-and-forget 地送进去**（`api.send` 会等到那一轮结束才 resolve）。
       *
       * 为什么不在 tick 里 await：tick 每 15 秒一拍，await 一整轮会把**所有班次**都堵死。
       * 所以这里只发出去、把 resolve 挂到 .then 上 —— 回来的正文直接落回对话线，
       * 用户看到的就是"它回了一句"。中间那些工具调用、思考过程**一个字都不进 chat**，
       * 因为 `send` 交回来的 `content` 就是最终明文。
       *
       * 图跟着一起送（`api.send(panelId, text, images)`）：它这一侧能看图，
       * 用户也能在右边栏看到自己发的那张。
       */
      try {
        void api.send(pid, text, imgs.length ? imgs : undefined, { signal: task.ctrl.signal })
          .then((res) => {
            if (!active || chatTask !== task) return;
            chatTask = null;
            /*
             * **"它还在跑"不算回话**：把它放回队首，下一拍再发。
             *
             * 会撞上这个：`isRunning` 判的时候它刚好空闲，可这一句递到核心那一步
             * 上一轮的收尾还没落地。旧代码把这条错误当成正文写进对话线，
             * 用户看到的就是"没回上：面板仍在执行或收尾，请使用排队或插话"。
             * 既然人是在排队等着被回答，那就老实等 —— 别把内部的守卫话术丢给他。
             */
            const err = String((res && res.error) || '');
            if (res && res.ok === false && /仍在执行|收尾|正在执行/.test(err)) {
              chatQueue.unshift(head);
              save();
              return;
            }
            const body = String((res && res.content) || err || '').trim();
            pushChat('bot', body || t('（这一句没回上）'));
            save();
            /* 队里还有人：它刚空下来，接着问下一句（不等到 15 秒那一拍） */
            if (chatQueue.length) setTimeout(() => { if (active) wakeChat(); }, 0);
          })
          .catch((e) => {
            if (!active || chatTask !== task) return;
            pushChat('bot', t('没回上：{e}', { e: (e && e.message) || e }));
            chatTask = null;
            save();
          });
        return true;
      } catch (e) {
        if (!active || chatTask !== task) return false;
        chatTask = null;
        pushChat('bot', t('没发出去：{e}', { e: (e && e.message) || e }));
        save();
        return false;
      }
    }

    /**
     * 推一下队列：没在回就发队首那条。
     *
     * 单独成一层是因为它有两个调用点（15 秒那一拍、以及"回完一条接着发下一条"）。
     * 返回 true = 真发出去了（界面要重画），false = 它正忙 / 队里是空的（看着没动）。
     */
    function pumpChat(pid) {
      if (chatTask) return false;
      const ok = flushChat(pid);
      if (ok) save();
      return ok;
    }

    /** 一件活收尾：记账、判过没过、该提醒就提醒 */
    function finish(job, text, ok, endState = 'settled') {
      job.lastResult = String(text || '').slice(0, 1200);
      job.lastOk = ok === null ? null : !!ok;
      job.logs = [...(Array.isArray(job.logs) ? job.logs : []), { at: Date.now(), ok: !!ok, text: job.lastResult }].slice(-MAX_LOG);
      /*
       * **两个时刻分开记**：
       *
       *   · `lastCheckAt` —— 这一轮**查完了**（不管查没查出东西）。界面上叫「上次检查」。
       *   · `lastDeliverAt` —— 这一轮**真把东西交出去了**（成了 / 有正文）。界面上叫「上次交付」。
       *
       * 只有成的那一轮才推交付时间；没成 / 黄了 / 只有结论没有产物，交付时间原地不动 ——
       * 这样"它上次真给我东西是什么时候"和"它上次跑是什么时候"就不会糊成一个。
       * `lastAt` 保留原义（开跑时刻），老账读上来也还有东西可用。
       */
      if (endState === 'settled') job.lastCheckAt = Date.now();
      if (ok === true && String(text || '').trim()) job.lastDeliverAt = job.lastCheckAt;
      /*
       * 一次性（没 every 也没 dailyAt）跑完就**再也不排**：nextAt 归 0。
       *
       * 这里原来无条件走 nextAt()，而一次性那条返回的就是 job.at —— 那个时刻已经过去了，
       * 于是 `nextAt <= now` 永远成立，这一件**每一拍都会重跑一遍**（15 秒一轮，烧穿账户）。
       * 界面上还看不出来（显示"该动了"），只有账单知道。
       */
      job.nextAt = job.every || job.dailyAt ? nextAt(job, Date.now()) : 0;
      if (!job.nextAt) job.doneAt = Date.now();
      if (job.kind === 'remind' && ok === true) {
        say('remind', job.remind || job.title, job.id);
        notify(t('Ebot 提醒'), job.remind || job.title);
        return;
      }
      /*
       * 成了的也要落一条账 —— 否则"它想跟你说"永远是空的，用户就不知道它到底干过活没有
       * （这正是上一版失败的地方：它什么都干，但看的人什么都看不出来）。
       * 但**成功不弹系统通知**：弹多了就变成噪音，提醒只留给"没成"和"提醒"。
       */
      if (ok !== false) {
        say('done', t('「{t}」做完了：{r}', { t: job.title, r: String(text || '').slice(0, 300) }), job.id);
        deliver(job, text);
        return;
      }
      /* 验不过 / 这一轮黄了 —— 这才是"必要的时候"该来找你的那种消息 */
      say('fail', t('「{t}」这一轮没成：{r}', { t: job.title, r: String(text || '').slice(0, 300) }), job.id);
      deliver(job, text);
      if (endState !== 'cancelled' && endState !== 'interrupted') {
        notify(t('Ebot：{t} 没成', { t: job.title }), String(text || '').slice(0, 200));
      }
    }

    function deliver(job, text) {
      const body = String(text || '').trim();
      if (!body) return;
      /*
       * 只有**提醒**还要落一句到聊天流 —— 那是它"要对你说的那句话"，不是哪件活的回执。
       * 其余（run / watch）的结论就留在它自己那块面板里，右边栏不再铺一遍。
       */
      if (job.kind !== 'run' && job.kind !== 'watch') return;
      return;
    }

    /* ── 一拍 ──────────────────────────────────────────────────── */

    function tick() {
      if (!active) return;
      const now = Date.now();
      let dirty = false;

      drainCommands();

      if (live && now - live.since >= MAX_RUN_MIN * 60_000) {
        completeRound(live, t('这一轮超过 {m} 分钟，已请求停止。', { m: MAX_RUN_MIN }), false, 'timedOut');
      }

      // 2. 到点的活：一次只开一件（串行，不并行烧钱）
      if (!live && !state.paused) {
        const cap = Math.max(1, num(api.param('maxDayRuns', MAX_DAY_RUNS)));
        if (todayCount(now) >= cap) {
          const dayKey = state.today && state.today.date ? state.today.date : '';
          if (dayKey && state.dayCapNote !== dayKey) {
            state.dayCapNote = dayKey;
            say(
              'news',
              t('今天的排班已经打满：自己起了 {n} 轮，到一天的上限 {cap} 了 —— 停到明天零点恢复（不是失效；要更多就去设置里把「一天最多自己起几轮」调大）。', {
                n: num(state.today && state.today.n),
                cap,
              }),
              '',
            );
            dirty = true;
          }
        } else {
          const runningJobs = new Set(Array.from(inFlight.values(), (run) => run.jobId));
          const due = state.jobs
            .filter((j) => {
              if (j.status !== 'active' || runningJobs.has(j.id)) return false;
              if (reachedLimit(j, now)) {
                if (j.nextAt || j.runNowAt) {
                  j.nextAt = 0;
                  j.runNowAt = 0;
                  dirty = true;
                }
                return false;
              }
              const plannedAt = plannedTime(j);
              return plannedAt > 0 && plannedAt <= now;
            })
            .sort((a, b) => plannedTime(a) - plannedTime(b));
          if (due.length) {
            const job = due[0];

            if (job.kind === 'remind') {
              const run = beginRound(job, 'remind');
              if (run) completeRound(run, t('提醒到点了。'), true);
            } else if (job.kind === 'watch') {
              const target = String(job.watch || '').trim();
              if (!target) {
                job.runNowAt = 0;
                finish(job, t('没写要盯什么。'), false);
                dirty = true;
              } else {
                const run = beginRound(job, 'watch');
                if (run) {
                  run.stop = runVerify(target, (code, out) => {
                    const body = code === 0 ? t('盯着的东西正常。') : t('盯着的东西不对了（退出码 {c}）。', { c: code });
                    completeRound(run, [body, out.slice(-500)].filter(Boolean).join('\n'), code === 0);
                  });
                }
              }
            } else {
              const limit = concurrencyLimit();
              const running = busyCount();
              if (running >= limit) {
                /*
                 * 一句话，一格只说一次（15 秒一条就是刷屏）。
                 * 判据复用 `blockedNoted`，但它会自己清空（见上面那段），够用。
                 */
                const mark = `cap|${String(job.id || '')}|${plannedTime(job)}`;
                if (!blockedNoted.has(mark)) {
                  blockedNoted.add(mark);
                  if (blockedNoted.size > 300) blockedNoted.clear();
                  say(
                    'news',
                    t('「{t}」到点了，但它派出去的活还有 {n} 件没结束（上限 {c}）—— 这一轮不开了，等它们收尾后自动接着跑。', {
                      t: job.title,
                      n: running,
                      c: limit,
                    }),
                    job.id,
                  );
                  dirty = true;
                }
              } else {
                let place = '';
                if (job.runIn === 'ebot') {
                  place = ensureOwner();
                } else {
                  /*
                   * 'own' 复用同一块、'new' 每轮新开 —— 这两档现在都在 ensureJobPanel 里
                   * 按 `runIn` 分（见那一段注释：'new' 不再记 id 回来复用）。
                   */
                  place = ensureJobPanel(job);
                }
                if (!place) {
                  job.runNowAt = 0;
                  finish(job, t('这件活的面板开不出来，这一轮派不出去。'), false);
                  dirty = true;
                } else {
                  dirty = !launch(place, job) || dirty;
                }
              }
            }
          }
        }
      }

      if (!active) return;
      // 3. 右边栏里那个人刚说的话：交给自己那条后台面板去回（一条一条来）
      if (chatQueue.length && !chatTask) {
        const owner = ensureOwner();
        if (owner && pumpChat(owner)) dirty = true;
      }
      // 4. 那一句等太久了：兜底断开（回音由 flushChat 里的 .then 负责，这里只管超时）
      if (chatTask && now - chatTask.at > MAX_RUN_MIN * 60_000) {
        pushChat('bot', t('这一句等太久了，先断开。'));
        chatTask.ctrl.abort();
        chatTask = null;
        dirty = true;
      }
      if (chatTask) dirty = true; // 还在跑：界面要显示"正在回"

      if (dirty || pendingSave) save();
    }

    // 用户接手任务会话后恢复普通工具权限。
    api.onBeforeTool((call) => {
      try {
        const pid = String((call && call.ctx && call.ctx.panelId) || '');
        if (!pid) return undefined;
        const name = String(call.name || '');
        if (name.startsWith('browser_') && isEbotPanel(pid, true)) {
          return t('无人值守的排班只用网页检索和读取。浏览器操作留给用户接手。');
        }
        if ((name === 'ebot_order' || name === 'ebot_cancel') && isEbotPanel(pid, true)) {
          return t('排班的增删和启停由用户明确要求后办理。');
        }
        const mine = isEbotPanel(pid);
        if (!mine) return undefined;
        if (DISPATCH_TOOLS.has(name)) {
          const limit = concurrencyLimit();
          /* ==别用 `live` 当变量名==：那是模块级"此刻在跑哪一件"的哨兵，遮蔽了它，
             下面那条 ebot_order 的判据就永远不成立（`live.panelId` 会读到 undefined）。 */
          const running = busyCount();
          if (running >= limit) {
            return t('现在已经有 {n} 件它派出去的活还在跑（上限 {c}）—— **这一轮不再派新活**。别重试，也别换个工具绕过去；等前面那些收尾之后再说。', {
              n: running,
              c: limit,
            });
          }
        }
        return undefined;
      } catch {
        return undefined;
      }
    });

    /* ── 给模型的工具 ──────────────────────────────────────────── */

    api.addTool(
      {
        name: 'ebot_order',
        level: 'write',
        kits: ['planner', 'ops'],
        scope: ['ebot'],
        description:
          t('用户明确要求后，给 Ebot 排一件定时任务。它到点执行，写回结果。')
          + t('三种排班：every（每 N 分钟）/ dailyAt（每天几点，写 HH:MM）/ at（某一个时刻的毫秒时间戳）；都不填 = 只跑一次。')
          + t('kind 三种：run（跑一轮活，默认）/ watch（只盯一个文件或命令，不开模型、不烧钱）/ remind（到点提醒主人）。')
          + t('verify 给一条自检命令（退出码 0 才算过）—— 这是"它能替主人判断"的唯一依据，有把握就给上。'),
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: t('短标题（列表里好看）') },
            prompt: { type: 'string', description: t('要它做成什么（写给那一轮看，越具体越好）') },
            kind: { type: 'string', enum: ['run', 'watch', 'remind'], description: t('三种活里的哪一种') },
            every: { type: 'number', description: t('每多少分钟跑一次（最小 5）') },
            dailyAt: { type: 'string', description: t('每天几点跑，写 HH:MM') },
            at: { type: 'number', description: t('只跑一次的毫秒时间戳') },
            verify: { type: 'string', description: t('自检命令，退出码 0 才算过') },
            watch: { type: 'string', description: t('watch 用：要盯的文件路径相对工作区，或一条命令') },
            remind: { type: 'string', description: t('remind 用：到点要它对主人说什么') },
            resultHint: { type: 'string', description: t('这一轮该交什么（一句话）') },
          },
          required: ['title'],
        },
      },
      (args, ctx) => {
        const pid = String((ctx && ctx.panelId) || '');
        if (!pid) return t('不知道是哪块面板排的 —— 这一件不排。');
        const cmd = {
          cmd: 'add',
          seq: Date.now(),
          panelId: pid,
          title: String((args && args.title) || ''),
          prompt: String((args && args.prompt) || ''),
          kind: String((args && args.kind) || 'run'),
          every: num(args && args.every),
          dailyAt: String((args && args.dailyAt) || ''),
          at: num(args && args.at),
          verify: String((args && args.verify) || ''),
          watch: String((args && args.watch) || ''),
          remind: String((args && args.remind) || ''),
          resultHint: String((args && args.resultHint) || ''),
        };
        /*
         * 工具**直接调 applyCmd**，不走命令文件：命令文件是给界面那张脸用的
         * （它跑在渲染进程、碰不到主进程）。模型这边本来就在主进程里，绕一圈只是多一次磁盘写。
         */
        if (!applyAndSave(cmd, true)) return t('这一件没排进去，请检查任务内容。');
        const job = state.jobs[state.jobs.length - 1];
        return t('排上了：{t}（{p}），下一次 {w}。')
          .replace('{t}', job.title)
          .replace('{p}', job.kind)
          .replace('{w}', job.nextAt ? new Date(job.nextAt).toLocaleString() : t('不排班'));
      }
    );

    api.addTool(
      {
        name: 'ebot_state',
        level: 'read',
        kits: ['ops'],
        scope: ['ebot'],
        description:
          t('看 Ebot 此刻的排班和账：「它想跟你说」里有没有没看的、手上排着什么、上一轮是怎么说的。')
          + t('要看某一件的完整结果就传 id。'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: t('看这一件的完整记录；不填 = 全看') },
          },
        },
      },
      (args) => {
        const id = String((args && args.id) || '');
        if (id) {
          const job = state.jobs.find((x) => x.id === id);
          if (!job) return t('没有这一件。');
          const lines = [
            t('=== {t}（{id}）===', { t: job.title, id: job.id }),
            t('类型：{k} · 状态：{s} · 已跑 {n} 轮 · 上次 {at}', {
              k: job.kind, s: job.status, n: num(job.runs),
              at: job.lastAt ? new Date(job.lastAt).toLocaleString() : t('还没跑过'),
            }),
            t('下一次：{n}', { n: num(job.nextAt) ? new Date(job.nextAt).toLocaleString() : t('不排班') }),
            job.verify ? t('自检命令：`{c}`', { c: job.verify }) : t('自检命令：没有'),
            job.watch ? t('盯着：{w}', { w: job.watch }) : '',
            t('定义第 {v} 版（{at} 改的）', { v: num(job.ver), at: num(job.verAt) ? new Date(num(job.verAt)).toLocaleString() : t('没记时刻') }),
          ].filter(Boolean);
          const logs = Array.isArray(job.logs) ? job.logs : [];
          if (logs.length) {
            lines.push(t('## 最近几轮'));
            for (const one of logs.slice().reverse()) {
              lines.push(`[${one.ok ? '过' : '没过'}] ${new Date(one.at).toLocaleString()}\n${one.text}`);
            }
          }
          /*
           * 旧版本轮次在归档中只读展示。需要续用旧结论时用 `carryFrom` 指定其 `runId`。
           */
          const rounds = Array.isArray(job.rounds) ? job.rounds : [];
          if (rounds.length) {
            lines.push(t('## 旧版本的轮次（只归档，不改现在的结论与排班）'));
            for (const r of rounds.slice().reverse()) {
              lines.push(
                t('· 第 {v} 版 / 计划 {p} / {at} / {ok} / runId={id}\n{text}', {
                  v: num(r.ver),
                  p: num(r.plannedAt) ? new Date(num(r.plannedAt)).toLocaleString() : '—',
                  at: new Date(num(r.at)).toLocaleString(),
                  ok: r.ok === true ? t('过') : r.ok === false ? t('没过') : t('未知'),
                  id: String(r.runId || ''),
                  text: String(r.text || '').slice(0, 600),
                }),
              );
            }
          }
          return lines.join('\n');
        }

        const lines = [t('=== Ebot ===')];
        lines.push(state.paused ? t('（歇着）') : t('（在岗）'));
        lines.push(live ? t('正在跑：{t}（自 {at} 起）', { t: live.title, at: new Date(live.since).toLocaleString() }) : t('此刻没在跑。'));
        const fresh = state.feed.filter((f) => !f.seen);
        lines.push(t('## 它想跟你说（{n} 条没看）', { n: fresh.length }));
        if (fresh.length) {
          for (const f of fresh.slice(0, 8)) lines.push(t('· [{k}] {x}', { k: f.kind, x: f.text }));
        } else {
          lines.push(t('（没有新消息）'));
        }
        lines.push(t('## 排着的班'));
        /*
         * 展示并发上限及当前占用它的任务，沿用 busyTasks 的统计范围。
         */
        const own = busyTasks();
        const limit = Math.max(1, num(api.param('maxConcurrent', MAX_CONCURRENT)));
        lines.push(t('## 它派出去、还在跑的（{n} / 上限 {c}）', { n: own.length, c: limit }));
        if (!own.length) lines.push(t('（此刻一件都没有）'));
        else for (const x of own.slice(0, 10)) lines.push(t('· [{s}] {t}', { s: x.status, t: String(x.title || x.id || '') }));
        if (!state.jobs.length) {
          lines.push(t('（还没排任何活。用 ebot_order 排一件。）'));
        } else {
          for (const j of state.jobs) {
            lines.push(t('· {id} [{s}] {t} —— {k}，下次 {n}，已跑 {r} 轮', {
              id: j.id, s: j.status, t: j.title, k: j.kind,
              n: num(j.nextAt) ? new Date(j.nextAt).toLocaleString() : t('不排班'),
              r: num(j.runs),
            }));
            if (j.lastResult) lines.push(t('   上次：{x}', { x: j.lastResult.replace(/\n/g, ' ').slice(0, 200) }));
          }
        }
        return lines.join('\n');
      }
    );

    api.addTool(
      {
        name: 'ebot_cancel',
        level: 'write',
        kits: ['ops'],
        scope: ['ebot'],
        description: t('用户明确要求后，撤掉、暂停或继续 Ebot 任务。不给 id 会撤掉全部。'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: t('哪一件；不填 = 全部') },
            action: { type: 'string', enum: ['remove', 'pause', 'resume'], description: t('撤掉 / 暂停 / 继续') },
          },
          required: ['action'],
        },
      },
      (args) => {
        const id = String((args && args.id) || '');
        const action = String((args && args.action) || 'remove');
        if (!id) {
          if (action !== 'remove') return t('要暂停/继续就得给 id。');
          const n = state.jobs.length;
          applyAndSave({ cmd: 'remove' }, true);
          return t('撤掉了 {n} 件。', { n });
        }
        const job = state.jobs.find((x) => x.id === id);
        if (!job) return t('没有这一件。');
        if (action === 'remove') {
          applyAndSave({ cmd: 'remove', id }, true);
          return t('撤掉「{t}」。', { t: job.title });
        }
        const status = action === 'pause' ? 'paused' : 'active';
        applyAndSave({ cmd: 'patch', id, patch: { status } }, true);
        return t('「{t}」现在是 {s}。', { t: job.title, s: status });
      }
    );

    let saidRound = 0;
    let saidLast = '';
    let saidPrev = '';

    api.addTool(
      {
        name: 'ebot_say',
        level: 'write',
        kits: ['ops'],
        scope: ['ebot'],
        description:
          t('干活的过程中往聊天流里**冒一句**（临时报一声，不是最终交代）。')
          + t('用法：开工先说一句"我这就去查/改"，每有一个能独立成立的结论再冒一句，最后那句交代仍然写在正文里。')
          + t('一句不超过 60 字；同一轮最多 12 句。**别把计划铺开、别复述工具调用、别写"综上所述"。**'),
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: t('这一句要说的话（≤60 字，一句一个意思）') },
          },
          required: ['text'],
        },
      },
      (args, ctx) => {
        const raw = String((args && args.text) || '').trim();
        if (!raw) return t('这一句是空的，没说出去。');
        const pid = String((ctx && ctx.panelId) || '');
        const fromJobRun = !!live && pid && pid === String(live.panelId || '');
        /*
         * 同一轮里计数会随进程一直涨 —— 每轮开头清零。
         * 判据优先用 `live.runId`（`ebot:<jobId>:<时间戳>`，天然一轮一个）；
         * 没在跑排班、而是主人在右边栏直接问话，就用那条聊天任务的起手时间当轮号。
         */
        const round = String((live && live.runId) || '') || `chat:${num(chatTask && chatTask.at)}`;
        if (round !== saidLast) {
          saidRound = 0;
          saidPrev = '';
          saidLast = round;
        }
        if (saidRound >= 12) {
          return t('这一轮已经冒了 12 句，够了 —— 直接把结论写在正文里收工。');
        }
        const text = raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
        /* 同一轮里几乎一样的那句不算数：省得它"我开始了""我开始了""我开始了" */
        if (text === saidPrev) return t('跟上一句一样，这一句不重复说。');
        saidPrev = text;
        saidRound += 1;
        if (!fromJobRun) return t('（当面聊，这句不往侧栏抄 —— 直接说在正文里就行。）');
        pushChat('bot', text, String((live && live.jobId) || ''), { interim: 1 });
        save();
        return t('说出去了（这一轮第 {n} 句）。');
      }
    );

    /* ── 每轮把它排的班摆回眼前（只给 ebot 自己那块面板）───────────
     *
     * 三条纪律：
     *   · `scope: ['ebot']` —— 别的面板一个字都不许看见（不然 B 会去干 Ebot 的活）
     *   · 它自己跑的那一轮**不读这段**（它已经在干，不需要再看见排班表）；
     *     —— 判据是 `live`：此刻正跑着、而且跑的就是这一块面板。
     *   · 没有排班也没有新消息 → 空串，不占一份 token
     */
    api.addPrompt((ctx) => {
      const pid = String((ctx && ctx.panelId) || '');
      if (!pid) return '';
      const jobPanels = api.panels().find((p) => p.id === pid);
      if (!jobPanels || jobPanels.kind !== 'ebot') return '';

      const lines = [
        t('【怎么说话（Ebot 的硬规矩，每轮都照这个）】'),
        t('· 先给一句短的：主人在手机上看这条聊天流，**第一句就要能看懂你在干什么**，不超过 30 字。'),
        t('· 一次说不完就**分成多次说**：每有一个能独立成立的结论就冒一句（用 ebot_say，一句 ≤60 字），'),
        t('  不要攒到最后一起倒。最后那句交代仍然写在正文里，≤200 字。'),
        t('· **ebot_say 只在跑排班那一轮用**（主人当时在别的面板，看不见这边）。'),
        t('  主人正在这块面板里跟你聊天时，直接说在正文里 —— 别调它，那句会被丢掉。'),
        t('· 不写的：工具调用过程、"我打算先……再……"的计划铺陈、复述上一次说过的话、'),
        t('  "综上所述 / 总结一下 / 希望对你有帮助 / 这是一个很好的问题"这类填充。'),
        t('· 不排版就不排版：短答就是一行字。要列点才用列表，别把两句话拆成一张表。'),
        t('· 拿不准就直说"没查到 / 不确定"，别用大段铺垫把不确定说成确定。'),
      ];

      /* 它自己跑的那一轮不读"这一摊的账"（它已经在干），但上面那几条照样读 */
      if (live && pid === String(live.panelId || '')) return lines.join('\n') + '\n';
      if (!state.paused && !state.jobs.length && !state.feed.some((f) => !f.seen)) {
        /* 这一摊此刻没有账可说：只把说话规矩留下，别多占字 */
        return lines.join('\n') + '\n';
      }
      lines.push('');
      lines.push(t('【Ebot 这一摊】'));
      if (state.paused) lines.push(t('（歇着：到点也不动，但账还在。）'));
      if (live) lines.push(t('此刻它自己在跑：{t}', { t: live.title }));
      const fresh = state.feed.filter((f) => !f.seen);
      if (fresh.length) {
        lines.push(t('它想跟你说（这些是它干完活带回来的，不是你说的话）：'));
        for (const f of fresh.slice(0, 6)) lines.push(t('· [{k}] {x}', { k: f.kind, x: f.text }));
        lines.push(t('把它们当"已经发生的事实"，别再问主人一遍。'));
      }
      const active = state.jobs.filter((j) => j.status === 'active');
      if (active.length) {
        lines.push(t('它排着的班：'));
        for (const j of active.slice(0, 8)) {
          lines.push(t('· {t} —— {k}，下次 {n}', {
            t: j.title, k: j.kind,
            n: num(j.nextAt) ? new Date(j.nextAt).toLocaleString() : t('不排班'),
          }));
        }
      }
      return lines.join('\n') + '\n';
    }, { scope: ['ebot'] });

    recoverRounds();
    state.jobs.forEach((j) => {
      if (num(j.nextAt) || j.status !== 'active') return;
      if (num(j.runs) > 0 && !num(j.every) && !j.dailyAt) return;
      j.nextAt = nextAt(j, Date.now());
    });
    save();

    const timer = setInterval(tick, TICK);
    if (timer && typeof timer.unref === 'function') timer.unref();

    /**
     * **命令单独一条更快的泵** —— 300ms 一跳，只读那个小命令文件。
     *
     * 为什么不并进 tick：tick 里还要查任务结算、判开工窗口，那些都是"分钟级"的事，
     * 15 秒一跳是对的；可人点一下按钮要等 15 秒，体感就是"卡了"。
     * 这条泵只做一件事：把队列里的命令执行掉，然后让界面下一拍读到新状态。
     */
    const cmdTimer = setInterval(drainCommands, CMD_MS);
    if (cmdTimer && typeof cmdTimer.unref === 'function') cmdTimer.unref();

    disposeActive = () => {
      if (!active) return;
      active = false;
      clearInterval(timer);
      clearInterval(cmdTimer);
      const hadWork = inFlight.size > 0 || !!chatTask;
      for (const run of inFlight.values()) {
        detachRound(run, true);
        settle(run, t('Ebot 停用或重载，这一轮已取消并中断。'), false, 'interrupted');
      }
      if (chatTask) {
        chatTask.ctrl.abort();
        chatTask = null;
        pushChat('bot', t('Ebot 已中断，当前回复停止。'));
      }
      if (hadWork || pendingSave) save(true);
    };

    api.log(t('Ebot 就绪（状态 .ensoul/state/ebot.json，命令 {c}，每 15 秒看一次活 / 每 300ms 看一次命令）', { c: CMD_FILE }));
  },

  dispose() {
    const dispose = disposeActive;
    disposeActive = null;
    dispose?.();
  },
};

/** 留着的通知对象（被回收就一闪就没，见 notify） */
const KEEP = [];

/**
 * 磁盘上那份可能是旧的、被手改坏的 —— 只信字段齐全的那部分。
 * 老格式（上一版 dot 留下的）里没有 jobs/feed，那就从空开始，一条都不编。
 */
function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = {
    at: num(r.at),
    paused: !!r.paused,
    jobs: [],
    feed: [],
    /** 对话那条线（一条无限长的线，不分版） */
    chat: [],
    today: r.today && typeof r.today === 'object'
      ? { date: String(r.today.date || ''), n: num(r.today.n) }
      : { date: '', n: 0 },
    live: null,
    inFlight: [],
    /**
     * **今天"打满上限"那句话说过没有**（记日期，见 tick 里那道闸）。
     *
     * 只记日期不记布尔：跨天自然失效，不用另一处去清。不带过去的话每次重载
     * 都会重新说一遍 —— 那正是"一天一句"的反面。
     */
    dayCapNote: String(r.dayCapNote || ''),
    cmdSeq: num(r.cmdSeq),
    /**
     * 持久化专用后台面板 ID，供 ensureOwner 复用。
     */
    owner: String(r.owner || ''),
    /**
     * **持久去重账**。
     *
     * 每一项 = 一格排班被"领走"的记录：`{key, runId, jobId, ver, plannedAt, at, state}`，
     * key 就是 `任务id|版本|计划触发时刻`。落盘的理由：插件重载 / 同一拍被重复唤醒时，
     * `nextAt` 仍是那个过去的时刻，tick 会再挑中它 —— 有这一格才拦得住"同一格领两件活"。
     */
    claims: (Array.isArray(r.claims) ? r.claims : [])
      .filter((c) => c && typeof c === 'object' && c.key)
      .slice(0, 200)
      .map((c) => ({
        key: String(c.key),
        runId: String(c.runId || ''),
        jobId: String(c.jobId || ''),
        ver: num(c.ver),
        plannedAt: num(c.plannedAt),
        at: num(c.at),
        since: num(c.since),
        title: String(c.title || '').slice(0, 90),
        verify: String(c.verify || '').slice(0, 1000),
        phase: String(c.phase || ''),
        panelId: String(c.panelId || ''),
        manual: !!c.manual,
        state: String(c.state || 'running'),
      })),
  };
  const chats = Array.isArray(r.chat) ? r.chat : [];
  for (const c of chats) {
    if (!c || typeof c !== 'object' || !c.text) continue;
    out.chat.push({
      id: String(c.id || `c${num(c.at)}`),
      at: num(c.at),
      role: c.role === 'user' ? 'user' : 'bot',
      text: String(c.text).slice(0, 4000),
      jobId: String(c.jobId || ''),
      hidden: num(c.hidden) > 0 ? 1 : 0,
      /*
       * 同理，**临时那一句的标记也得原样带过去** —— 漏了它，插件重载一次，
       * 半路报的那几句就全变成"正经交代"，用户分不出哪句是最终结论。
       */
      interim: num(c.interim) > 0 ? 1 : 0,
    });
  }
  out.chat = out.chat.slice(-MAX_CHAT);
  const jobs = Array.isArray(r.jobs) ? r.jobs : [];
  for (const j of jobs) {
    if (!j || typeof j !== 'object' || !j.title) continue;
    const every = num(j.every) ? Math.max(MIN_EVERY_MIN, num(j.every)) : 0;
    const dailyAt = atToday(j.dailyAt, Date.now()) ? String(j.dailyAt) : '';
    out.jobs.push({
      id: String(j.id || `j${num(j.createdAt)}`),
      title: String(j.title).slice(0, 90),
      kind: ['run', 'watch', 'remind'].includes(j.kind) ? j.kind : 'run',
      prompt: String(j.prompt || '').slice(0, 4000),
      resultHint: String(j.resultHint || '').slice(0, 300),
      verify: String(j.verify || '').slice(0, 1000),
      watch: String(j.watch || '').slice(0, 400),
      remind: String(j.remind || '').slice(0, 400),
      every,
      dailyAt,
      at: num(j.at),
      /* 那几格（老状态里没有，缺了就给默认 —— 'own' 是这一版之前的实际行为） */
      model: String(j.model || '').trim().slice(0, 200),
      runIn: ['own', 'new', 'ebot'].includes(j.runIn) ? j.runIn : 'own',
      maxRuns: Math.max(0, num(j.maxRuns) || 0),
      until: Math.max(0, num(j.until) || 0),
      status: j.status === 'paused' ? 'paused' : 'active',
      createdAt: num(j.createdAt),
      lastAt: num(j.lastAt),
      /* 显式保留检查和交付时间，供重载后的任务卡显示。 */
      lastCheckAt: num(j.lastCheckAt),
      lastDeliverAt: num(j.lastDeliverAt),
      nextAt: num(j.nextAt),
      runNowAt: num(j.runNowAt),
      runs: num(j.runs),
      lastResult: String(j.lastResult || '').slice(0, 1200),
      lastOk: j.lastOk === true ? true : j.lastOk === false ? false : null,
      logs: (Array.isArray(j.logs) ? j.logs : [])
        .filter((x) => x && typeof x === 'object')
        .slice(-MAX_LOG)
        .map((x) => ({ at: num(x.at), ok: !!x.ok, text: String(x.text || '').slice(0, 1200) })),
      panelId: String(j.panelId || ''),
      taskId: String(j.taskId || ''),
      /*
       * **定义版本那一组**。
       *
       * 老账里根本没有这几格 —— 缺失就回落：版本号给 1（等价于"从没改过版"，
       * 于是正在跑的那一轮永远算同一版，跟这一版之前的行为一致），别让老账凭空多一版。
       */
      ver: Math.max(1, num(j.ver) || 1),
      verAt: num(j.verAt) || num(j.createdAt),
      carryFrom: String(j.carryFrom || '').slice(0, 200),
      /* 旧版本的轮次归档（只给查阅用；老账没有 = 空） */
      rounds: (Array.isArray(j.rounds) ? j.rounds : [])
        .filter((x) => x && typeof x === 'object')
        .slice(-ARCHIVE_MAX)
        .map((x) => ({
          runId: String(x.runId || ''),
          ver: num(x.ver),
          plannedAt: num(x.plannedAt),
          verify: String(x.verify || '').slice(0, 1000),
          title: String(x.title || '').slice(0, 90),
          at: num(x.at),
          ok: x.ok === true ? true : x.ok === false ? false : null,
          text: String(x.text || '').slice(0, 1200),
          reason: String(x.reason || '').slice(0, 200),
        })),
    });
  }
  const feed = Array.isArray(r.feed) ? r.feed : [];
  for (const f of feed) {
    if (!f || typeof f !== 'object' || !f.text) continue;
    /* 回执里抄的那一份任务快照（见 say）：删掉排班之后它还在，卡就还填得满 */
    const jn = f.job && typeof f.job === 'object' ? f.job : null;
    out.feed.push({
      id: String(f.id || `f${num(f.at)}`),
      at: num(f.at),
      kind: ['done', 'fail', 'remind', 'news'].includes(f.kind) ? f.kind : 'done',
      text: String(f.text).slice(0, 600),
      jobId: String(f.jobId || ''),
      seen: !!f.seen,
      ...(jn
        ? {
            job: {
              title: String(jn.title || '').slice(0, 90),
              prompt: String(jn.prompt || '').slice(0, 4000),
              kind: ['run', 'watch', 'remind'].includes(jn.kind) ? jn.kind : 'run',
              every: num(jn.every),
              dailyAt: String(jn.dailyAt || ''),
              verify: String(jn.verify || '').slice(0, 1000),
              resultHint: String(jn.resultHint || '').slice(0, 300),
            },
          }
        : {}),
    });
  }
  /* 上一版 dot 的 snap 还在 —— 留着不认，但一个字都不删：那是用户的历史，不该被我们悄悄抹掉 */
  if (r.snap && typeof r.snap === 'object' && !out._legacySnap) out._legacySnap = r.snap;
  return out;
}
