/**
 * Git —— 把工作区这一刻的 git 局面摆在会话框上。
 *
 * 两件事：
 *
 *   1. **看得见**：输入框那一排显示分支 / 改动数（addStatusItem 挂在会话框底下），
 *      面板（kind: git）把文件列清楚 —— 改了哪些、哪些是新建的、哪些是临时文件。
 *   2. **分得清**：新文件按规则分成「该上传」和「该忽略」两类，并且每轮把这份判断
 *      拼在本轮消息末尾（addPrompt）—— 于是模型自己也知道：它刚写下的东西哪些要进仓库、
 *      哪些是运行时产物（会话历史、任务日志、草稿、构建产物）不该提交。
 *
 * 为什么不当场替人写 .gitignore：仓库是用户的，改 .gitignore 是一次真改动。
 * 插件只负责**标出来**（面板上、提示里），要不要落笔由人（或模型）决定 ——
 * 面板上一个按钮、加一个 git_ignore 工具，都走同一条路。
 *
 * 状态是**工作区级**的，不按面板分槽：分支、改动、未跟踪文件对每一块面板都是同一份事实
 * （跟工作区文件、AGENTS.md 同级），按面板分只会让各块面板看到各自的假象。
 * 命令队列里仍然每条带 panelId，用来记「这个动作是哪块面板点的」。
 *
 * 数据怎么过（老规矩，不开 IPC）：
 *   状态  .ensoul/state/git.json      插件写、面板读 —— 面板是哑的显示器
 *   命令  .ensoul/state/git.cmd.json  面板写、插件读 —— 每条带 panelId
 *
 * 纯只读：这里只跑 `git status` / `git check-ignore`，**不 commit、不 add、不 push**。
 * 提交是人的决定，插件不该替他按下去。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

/** 面板读这份、插件写这份（文件名就是插件名 + .json） */
const STATE = '.ensoul/state/git.json';
/** 面板写命令、插件读；队列里每条都带 panelId，插件凭它记「这个动作是哪块面板点的」 */
const CMD = '.ensoul/state/git.cmd.json';
/** 最多列这么多条路径：面板上看得完，提示里也不至于把预算吃光 */
const MAX_FILES = 200;
/** 命令检查的间隔（500ms 够跟手，读的是个几百字节的小文件） */
const TICK = 500;

/** 这些是「不同的人会设成不同值」的东西；单个面板的事不往这儿放 */
const PARAMS = {
  refresh: { label: t('刷新间隔（秒）'), type: 'number', default: 5, min: 2, max: 120, hint: t('多久看一眼 git 状态；工具调用和每轮开始前也会顺手看一眼') },
  notify: { label: t('每轮告诉模型 git 局面'), type: 'bool', default: true, hint: t('把「哪些新文件该上传、哪些该忽略」拼在本轮消息末尾；工作区干净时不发') },
  report: { label: t('提示里最多列几个文件'), type: 'number', default: 6, min: 0, max: 30, hint: t('列不下就写「还有 N 个」，面板上照样看得到全部') },
};

/**
 * 该忽略的路径：命中第一条就算。
 * 判的是**路径形状**，不是文件内容 —— 内容判不准，规则说清才敢信。
 * 改这张表等于改「什么算临时产物」这件事，是本插件唯一需要维护的知识。
 */
const IGNORE_RULES = [
  // 写 `.ensoul/*`，**别写 `.ensoul/`**：后者连 library/ 一起吞掉，而 .gitignore 里
  // 那条 `!.ensoul/library/` 是补不回来的（父目录被排除时，里面的文件没法再拉回来）——
  // 于是另一台机器上新建的组件根本进不了版本管理。来龙去脉见 .gitignore 第 52 行那段。
  { gi: '.ensoul/*', re: /(^|\/)\.ensoul\//, note: '运行时状态：会话历史、任务日志、改前备份、面板缓存' },
  { gi: '.anycode/', re: /(^|\/)\.anycode\//, note: '改名前的旧状态目录' },
  { gi: '.electron/', re: /(^|\/)\.electron\//, note: '各平台各一份的 Electron 本体' },
  { gi: 'node_modules/', re: /(^|\/)node_modules\//, note: '依赖' },
  { gi: 'dist/', re: /(^|\/)dist\//, note: '构建产物' },
  { gi: '.cache/', re: /(^|\/)\.cache\//, note: '缓存' },
  { gi: '__pycache__/', re: /(^|\/)__pycache__\//, note: 'Python 缓存' },
  { gi: '_scratch/', re: /(^|\/)_scratch\//, note: '草稿 / 一次性脚本' },
  { gi: '.tmp-*', re: /(^|\/)\.tmp-/, note: t('临时文件') },
  { gi: '*.log', re: /\.log$/i, note: t('日志') },
  { gi: '*.tmp', re: /\.tmp$/i, note: t('临时文件') },
  { gi: '*.bak', re: /\.bak$/i, note: t('改前自动留的备份') },
  { gi: '*.pyc', re: /\.pyc$/i, note: t('Python 字节码') },
  { gi: '.DS_Store', re: /(^|\/)\.DS_Store$/, note: t('macOS 的目录元数据') },
];

/** git status 那个两字母代码里，字母是什么意思（给人看的单字） */
const MARK = { M: t('改'), A: t('增'), D: t('删'), R: t('改名'), C: t('复制'), U: t('冲突'), '?': t('新') };

function blank(reason) {
  return {
    ok: false,
    reason: String(reason || ''),
    at: Date.now(),
    branch: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    staged: [],
    changed: [],
    added: [],
    ignore: [],
    suggestions: [],
    truncated: 0,
  };
}

/** 跑一条 git 命令（异步版：彻底避免在 Windows 下阻塞 Electron 主进程消息循环） */
function gitAsync(cwd, args, input) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn('git', args, {
        cwd,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (e) {
      return resolve({ ok: false, out: '', err: String((e && e.message) || e) });
    }
    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
    child.stdout?.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => resolve({ ok: false, out, err: String((e && e.message) || e) }));
    child.on('close', (code) => resolve({ ok: code === 0, out, err: err.trim() }));
  });
}

/** 跑一条 git 命令（同步版，仅兜底） */
function git(cwd, args, input) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    input: input === undefined ? undefined : input,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) return { ok: false, out: '', err: String(r.error.message || r.error) };
  return { ok: r.status === 0, out: r.stdout || '', err: String(r.stderr || '').trim() };
}

/** 路径里带引号 / 怪字符时 git 会加引号转义，拿回来先还原 */
function unwrap(p) {
  const s = String(p || '');
  if (s.length > 1 && s[0] === '"' && s[s.length - 1] === '"') return s.slice(1, -1).replace(/\\(.)/g, '$1');
  return s;
}

function ruleOf(p) {
  for (const r of IGNORE_RULES) if (r.re.test(p)) return r;
  return null;
}

/** `## main...origin/main [ahead 1, behind 2]` → 分支 / 上游 / 领先落后 */
function parseHead(line) {
  const out = { branch: '', upstream: '', ahead: 0, behind: 0 };
  const s = String(line).replace(/^##\s*/, '');
  const box = s.match(/\[(.*?)\]/);
  if (box) {
    for (const bit of box[1].split(',')) {
      const m = bit.trim().match(/^(ahead|behind)\s+(\d+)$/);
      if (m) out[m[1]] = Number(m[2]);
    }
  }
  const head = (box ? s.slice(0, box.index) : s).trim();
  const dots = head.indexOf('...');
  if (dots >= 0) {
    out.branch = head.slice(0, dots);
    out.upstream = head.slice(dots + 3);
  } else {
    out.branch = head.replace(/^No commits yet on\s+/, '') || head;
  }
  return out;
}

/** 跑不起来的原因翻成人话 */
function why(err) {
  const s = String(err || '').trim();
  const low = s.toLowerCase();
  if (/not a git repository/.test(low)) return t('这个工作区不是 git 仓库（还没有 git init）');
  if (/enoent|not recognized|不是内部或外部命令|no such file/.test(low)) return t('没找到 git 命令（这台机器上装了吗）');
  return s.split('\n')[0] || t('git 跑不起来');
}

function parseStatusOutput(out) {
  const lines = out.split(/\r?\n/).filter((l) => l.length > 0);
  const head = lines.length && lines[0].slice(0, 3) === '## ' ? parseHead(lines.shift()) : { branch: '', upstream: '', ahead: 0, behind: 0 };

  const staged = [];
  const changed = [];
  const added = [];
  const ignore = [];
  let truncated = 0;

  for (const line of lines) {
    if (staged.length + changed.length + added.length + ignore.length >= MAX_FILES) {
      truncated += 1;
      continue;
    }
    const x = line[0] || ' ';
    const y = line[1] || ' ';
    let p = unwrap(line.slice(3).trim());
    const arrow = p.indexOf(' -> '); // 重命名是 "R  old -> new"，认后半截
    if (arrow >= 0) p = unwrap(p.slice(arrow + 4));
    if (!p) continue;

    // 未跟踪（'??'）= 这次新冒出来的文件：按规则分「该上传」和「该忽略」
    if (x === '?') {
      const r = ruleOf(p);
      if (r) ignore.push({ path: p, rule: r.gi, note: r.note, covered: true });
      else added.push(p);
      continue;
    }

    if (x !== ' ' && x !== '!') staged.push({ path: p, mark: MARK[x] || x, code: `${x}${y.trim()}` });
    if (y !== ' ' && y !== '?') changed.push({ path: p, mark: MARK[y] || y, code: `${x.trim()}${y}` });
  }

  return { head, staged, changed, added, ignore, truncated };
}

function finishCollect(parsed) {
  const { head, staged, changed, added, ignore, truncated } = parsed;
  const missing = ignore.filter((i) => !i.covered);
  const suggestions = [];
  for (const r of IGNORE_RULES) if (missing.some((m) => m.rule === r.gi) && !suggestions.includes(r.gi)) suggestions.push(r.gi);

  return {
    ok: true,
    at: Date.now(),
    branch: head.branch,
    upstream: head.upstream,
    ahead: head.ahead,
    behind: head.behind,
    staged,
    changed,
    added,
    ignore,
    suggestions,
    truncated,
  };
}

/** 异步检测：彻底避免后台周期性执行时把主进程卡住半秒 */
async function collectAsync(root) {
  const cwd = root || process.cwd();
  const st = await gitAsync(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-b', '-uall']);
  if (!st.ok) return blank(why(st.err));

  const parsed = parseStatusOutput(st.out);
  if (parsed.ignore.length) {
    const ci = await gitAsync(cwd, ['check-ignore', '--stdin'], parsed.ignore.map((i) => i.path).join('\n'));
    const covered = new Set(String(ci.out || '').split(/\r?\n/).filter(Boolean).map(unwrap));
    for (const it of parsed.ignore) it.covered = covered.has(it.path);
  }
  return finishCollect(parsed);
}

/**
 * 看一遍现在的局面。同步版仅供兜底。
 */
function collect(root) {
  const cwd = root || process.cwd();
  const st = git(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-b', '-uall']);
  if (!st.ok) return blank(why(st.err));

  const parsed = parseStatusOutput(st.out);
  if (parsed.ignore.length) {
    const ci = spawnSync('git', ['check-ignore', '--stdin'], {
      cwd,
      input: parsed.ignore.map((i) => i.path).join('\n'),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const covered = new Set(String(ci.stdout || '').split(/\r?\n/).filter(Boolean).map(unwrap));
    for (const it of parsed.ignore) it.covered = covered.has(it.path);
  }
  return finishCollect(parsed);
}

/** 把「没列下的还有几个」说清楚 —— 截断不能让人以为就这么点 */
const more = (n) => (n > 0 ? `……还有 ${n} 个` : '');

function listSome(items, max) {
  if (!items.length) return '';
  const head = items.slice(0, max);
  const rest = items.length - head.length;
  return `${head.join('、')}${rest > 0 ? `……还有 ${rest} 个` : ''}`;
}

/** 给模型的完整版（git_status 工具用） */
function renderText(s) {
  if (!s.ok) return `看不出 git 状态：${s.reason}`;
  const out = [];
  out.push(
    `分支 ${s.branch || '（游离 HEAD）'}`
      + (s.upstream ? `（跟踪 ${s.upstream}）` : '')
      + (s.ahead ? `，领先 ${s.ahead}` : '')
      + (s.behind ? `，落后 ${s.behind}` : ''),
  );
  const sec = (title, rows) => {
    if (!rows.length) return;
    out.push('', `${title}（${rows.length}）：`);
    out.push(...rows.map((x) => `  ${x}`));
  };
  sec(t('已暂存（准备提交）'), s.staged.map((r) => `${r.mark} ${r.path}`));
  sec(t('工作区改动（还没暂存）'), s.changed.map((r) => `${r.mark} ${r.path}`));
  sec(t('新建 —— 该上传（没被 .gitignore 盖住、也不算产物）'), s.added.map((p) => `+ ${p}`));
  sec(
    t('临时 —— 该忽略'),
    s.ignore.map((r) => `· ${r.path}（${r.rule}｜${r.note}${r.covered ? '' : '｜**还没被 .gitignore 盖住**'}）`),
  );
  if (s.suggestions.length) {
    out.push('', `建议补进 .gitignore：${s.suggestions.map((x) => `\`${x}\``).join('  ')}（用 git_ignore 工具，或者 Git 面板上那个按钮）`);
  }
  if (!s.staged.length && !s.changed.length && !s.added.length && !s.ignore.length) out.push('工作区干净，没有未提交的东西。');
  if (s.truncated) out.push('', `（只列了前 ${MAX_FILES} 条，还有 ${s.truncated} 条没列）`);
  return out.join('\n');
}

/** 每轮拼在本轮消息末尾的那一小段：只报有用的，干净就不说话 */
function renderPrompt(s, max) {
  if (!s || !s.ok) return '';
  if (!s.staged.length && !s.changed.length && !s.added.length && !s.ignore.length) return '';

  const lines = [];
  const bits = [`分支 ${s.branch || t('游离 HEAD')}`];
  if (s.ahead) bits.push(`领先 ${s.ahead}`);
  if (s.behind) bits.push(`落后 ${s.behind}`);
  const dirty = s.staged.length + s.changed.length;
  if (dirty) bits.push(`${dirty} 个已跟踪文件有改动`);
  lines.push(`【工作区 git】${bits.join('，')}。`);

  if (s.added.length) lines.push(`新文件、**该上传**的 ${s.added.length} 个：${listSome(s.added, max)}`);
  if (s.ignore.length) {
    const stay = s.ignore.length - s.ignore.filter((i) => i.covered).length;
    lines.push(
      `临时文件、**该忽略**的 ${s.ignore.length} 个（${stay} 个还没被 .gitignore 盖住）：${listSome(s.ignore.map((i) => i.path), max)}`,
    );
  }
  if (s.suggestions.length) lines.push(`⚠ 建议补进 .gitignore：${s.suggestions.map((x) => `\`${x}\``).join(' ')}（Git 面板上一个按钮就能补）`);
  lines.push('（这份分类是 git 插件按路径规则判的：源码目录里的新文件算该上传，状态 / 日志 / 草稿 / 产物算该忽略。插件只做只读的 git status，**不会替你 commit 或 push**。）');
  return lines.join('\n');
}

/**
 * 把条目补进工作区根的 .gitignore —— 去重，已有的一个字不动。
 * 面板按钮和 git_ignore 工具走的是同一个函数：两条路要么都写对，要么都不写。
 */
function addIgnore(root, entries) {
  const want = (Array.isArray(entries) ? entries : [])
    .map((s) => String(s == null ? '' : s).trim())
    .filter(Boolean);
  if (!want.length) return { added: [], text: '没给要补的条目。' };

  const file = path.join(root || '.', '.gitignore');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    text = ''; // 还没有这份文件，那就从这一条开始建
  }
  const has = new Set(text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  const add = [];
  for (const e of want) if (!has.has(e) && !add.includes(e)) add.push(e);
  if (!add.length) return { added: [], text: '这些条目 .gitignore 里已经有了，没动它。' };

  const body = text && !text.endsWith('\n') ? `${text}\n` : text;
  try {
    fs.writeFileSync(file, `${body}${add.join('\n')}\n`, 'utf8');
  } catch (err) {
    return { added: [], text: `写 .gitignore 失败：${(err && err.message) || err}` };
  }
  return { added: add, text: `已把 ${add.length} 条补进 .gitignore：${add.join('、')}` };
}

/**
 * 模块级：dispose 要能收掉定时器。
 * 插件文件改了会重装（见 plugins.ts 的 mount / dispose），旧实例的 setInterval
 * 要是留在外面，每改一次这个插件就多一个永远在跑的 git status。
 */
let stopTimers = null;

module.exports = {
  params: PARAMS,
  name: 'git',
  storage: { project: ['.ensoul/state/git.json', '.ensoul/state/git.cmd.json'] },
  description: t('在会话框上显示工作区的 git 局面（分支、改动、新增），并标出哪些新文件该提交、哪些该忽略'),
  dispose() {
    if (stopTimers) stopTimers();
    stopTimers = null;
  },

  /** 对外接口契约：状态/命令文件、认哪条命令、状态里有什么 —— plugin_spec 按需取 */
  protocol: {
    summary: '只读地跑 git status / check-ignore，把工作区局面写进状态文件供面板和模型看；提交、add、push 一律由人决定，插件不替你按。',
    state: '.ensoul/state/git.json',
    cmd: '.ensoul/state/git.cmd.json',
    commands: {
      ignore: { entries: 'string[]（要补进 .gitignore 的模式）' },
    },
    fields: [
      'branch：当前分支名',
      'files：改动清单（path / status / ignored 这类字段，按 MAX_FILES=200 封顶）',
      'at：这份状态的生成时刻（毫秒时间戳）',
    ],
    notes: [
      '状态是**工作区级**的，不按面板分槽 —— 分支和改动对每块面板都是同一份事实',
      '命令仍每条带 panelId，但只用来记「这个动作是哪块面板点的」',
      '要提交请用 git_commit 工具，别往命令文件里塞 —— 这个插件刻意不 commit/add/push',
    ],
  },

  /** 自带一种面板类型：脸在 panel.tsx、皮在 panel.css（声明必须是纯数据，且要写在 module.exports 里面） */
  panel: {
    kind: 'git',
    label: 'Git',
    hint: t('分支、改动、新增文件：哪些该提交、哪些该忽略'),
    title: 'Git',
    body: 'messages',
  },

  setup(api) {
    const root = api.workspace;
    const interval = Math.max(2, Math.round(Number(api.param('refresh')) || 5)) * 1000;
    const notify = api.param('notify') !== false;
    const maxReport = Math.max(0, Math.round(Number(api.param('report')) || 6));
    const cmdPath = api.dataPath(CMD);

    let last = blank('');
    /** 正在跑的那一趟；大家一律等它，不拿旧数据糊弄调用方 */
    let pending = null;
    /** 写过 .gitignore：在那之前开跑的那趟信不得，收尾后得再补一趟 */
    let rerun = false;
    /** 上一份写盘内容（去掉时间戳比）——局面没变就不写盘，面板照样每 1.2 秒读到同一份 */
    let print = '';
    /** 面板命令的 seq 水位：同一个文件被重复读到不会重复执行 */
    let seqAt = 0;

    const save = (snap) => {
      const p = JSON.stringify({ ...snap, at: 0 });
      if (p === print) return;
      print = p;
      api.state.save(snap);
      // 状态条是**广播的时候现算**的，所以这里数据变了得让界面重画一次 ——
      // 不喊这一声，顶上的分支和数字会一直是上一轮那份。
      // 只在局面真的变了时才喊（上面那个 early return 就是它），不然每 5 秒一遍
      // 全量广播太贵。
      try {
        api.refresh?.();
      } catch {
        /* 界面没接上也不影响插件自己算 */
      }
    };

    /**
     * 重看一遍。**有趟在跑就等它** —— 旧写法是 `if (collecting) return last`，
     * 于是「刚补完 .gitignore 紧接着问状态」拿到的还是写盘之前那份，
     * 看起来像补了没生效（selftest 那条 FAIL 就是它）。
     * `rerun` 管另一件事：写盘**之后**才开跑的才算数，之前开跑的等它收尾再补一趟。
     */
    const refresh = () => {
      if (pending) return rerun ? pending.then(() => refresh()) : pending;
      rerun = false; // 这一趟开跑在写盘之后，数就是新的
      const run = (async () => {
        try {
          last = await collectAsync(root);
          save(last);
        } catch {
          /* git 失败不抛 */
        }
      })();
      pending = run;
      const done = () => {
        if (pending === run) pending = null;
      };
      run.then(done, done);
      return run.then(() => last);
    };

    void refresh();

    const readQueue = () => {
      try {
        const j = JSON.parse(fs.readFileSync(cmdPath, 'utf8'));
        return Array.isArray(j && j.cmds) ? j.cmds : [];
      } catch {
        return []; // 还没发过命令，或者正读到一半 —— 下一跳再说
      }
    };
    const clearQueue = () => {
      try {
        fs.writeFileSync(cmdPath, JSON.stringify({ cmds: [] }), 'utf8');
      } catch {
        /* 清不掉也无所谓：seq 不会再大过水位，同一批不会被执行两次 */
      }
    };

    /** 面板写来的命令 —— 每条都带 panelId，日志里记着是哪个面板点的它 */
    const applyCmds = () => {
      const cmds = readQueue();
      if (!cmds.length) return;
      clearQueue();
      const fresh = cmds.filter((c) => c && Number(c.seq) > seqAt && String(c.panelId || ''));
      if (!fresh.length) return;
      for (const c of fresh) seqAt = Math.max(seqAt, Number(c.seq) || 0);
      for (const c of fresh) {
        if (c.cmd !== 'ignore') continue;
        const r = addIgnore(root, c.entries);
        api.log(`[${c.panelId}] ${r.text}`);
        if (r.added.length) {
          rerun = true;
          void refresh();
        }
      }
    };

    // 主进程的 interval 不受面板卸载、窗口最小化的影响 —— 面板自己算倒计时那套在这儿不适用
    const ticker = setInterval(() => {
      applyCmds();
      if (Date.now() - (last.at || 0) >= interval) void refresh();
    }, TICK);
    stopTimers = () => clearInterval(ticker);

    api.addStatusItem({
      id: 'git',
      /**
       * 挂在**会话框顶上那一条**（`slot: 'head'`，跟「对话 · N 条」同一行）——
       * 这是"这个工作区现在的处境"，抬眼就该在；压在输入框那排（那是"要发出去的东西"）
       * 得低头找，位置不对。
       */
      slot: 'head',
      text() {
        const s = last;
        if (!s.ok) return '';
        const bits = [s.branch || t('游离 HEAD')];
        if (s.ahead) bits.push(`↑${s.ahead}`);
        if (s.behind) bits.push(`↓${s.behind}`);
        if (s.staged.length) bits.push(t('暂存 {n}', { n: s.staged.length }));
        if (s.changed.length) bits.push(t('改 {n}', { n: s.changed.length }));
        if (s.added.length) bits.push(t('新 {n}', { n: s.added.length }));
        if (s.ignore.length) bits.push(t('临时 {n}', { n: s.ignore.length }));
        return bits.join(' · ');
      },
      title() {
        const s = last;
        if (!s.ok) return s.reason || '';
        const lines = [t('分支 {b}{up}', { b: s.branch || t('游离 HEAD'), up: s.upstream ? t('（跟踪 {u}）', { u: s.upstream }) : '' })];
        if (s.ahead || s.behind) lines.push(t('领先 {a} / 落后 {b}', { a: s.ahead, b: s.behind }));
        lines.push(t('已暂存 {a} · 工作区改动 {b} · 新建该上传 {c} · 临时该忽略 {d}', { a: s.staged.length, b: s.changed.length, c: s.added.length, d: s.ignore.length }));
        const miss = s.ignore.filter((i) => !i.covered).length;
        if (miss) lines.push(t('其中 {n} 个临时文件 .gitignore 还没盖住', { n: miss }));
        lines.push(t('（Git 面板里能看到全部文件名，也能一键把建议补进 .gitignore）'));
        return lines.join('\n');
      },
    });

    api.addTool(
      {
        name: 'git_worktree', kits: ['dev', 'release'], level: 'write',
        description: t('并行改代码的隔离车道：action=list 看有哪些、create 建一条、remove 删一条。'),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'create', 'remove'], description: t('要做什么') },
            name: { type: 'string', description: t('车道名（create/remove 必填），只许 a-z 0-9 - _ .') },
            force: { type: 'boolean', description: t('remove 时强制删（目录里有改动才需要）') },
          },
          required: ['action'],
        },
      },
      async (args) => {
        const a = args || {};
        const act = String(a.action || 'list');
        if (act === 'list') return worktreeReport();
        if (act === 'create') return worktreeCreate(a.name);
        if (act === 'remove') return worktreeRemove(a.name, !!a.force);
        return t('action 只认 list / create / remove。');
      },
    );

    api.addTool(
      {
        name: 'git_status', kits: ['dev', 'release'],
        description:
          '看工作区这一刻的 git 局面：当前分支、已暂存与未暂存的改动、未跟踪的新文件，'
          + t('并且把新文件分成「该上传」（源码、文档这类该进仓库的）和「该忽略」（运行时状态、日志、草稿、产物）两类。')
          + t('只读，不会 commit / push。要补 .gitignore 用 git_ignore。'),
        parameters: { type: 'object', properties: {} },
        level: 'read',
      },
      async () => renderText(await refresh()),
    );

    api.addTool(
      {
        name: 'git_ignore', kits: ['dev', 'release'],
        description:
          '把几条模式补进工作区根目录的 .gitignore（去重，已有的一个字不动）。'
          + t('用于「这些东西是临时产物、不该进仓库」。只写 .gitignore，不碰别的文件。'),
        parameters: {
          type: 'object',
          properties: {
            entries: {
              type: 'array',
              description: t('要补的 .gitignore 模式，比如 ".ensoul/"、"*.log"、"dist/"'),
              items: { type: 'string' },
            },
          },
          required: ['entries'],
        },
        level: 'write',
      },
      async (args) => {
        const r = addIgnore(root, args && args.entries);
        // 写完**等它真看一遍**再回话：不等的话「状态已重看」是句假话，
        // 而紧跟其后的 git_status 也可能撞上写盘之前那趟，拿到旧数据。
        if (r.added.length) {
          rerun = true;
          await refresh();
        }
        return r.added.length ? `${r.text}\n（git 状态已重看：这几个现在算「该忽略」，不会再出现在该上传那一栏里。）` : r.text;
      },
    );

    /* ---- worktree：给并行改代码留一条隔离的物理车道 ---- */
    /**
     * 为什么要有它：这个软件里同时有好几块面板在改同一份源码。靠「注意点」躲不开 ——
     * 两块面板改同一个文件，后写的把先写的盖掉，两边都以为自己改成了。
     * worktree 是 git 的原生物理隔离：同一个仓库、同一个 .git，各自一份工作目录、
     * 各自一条分支。改坏了删掉目录就干净了，不污染主工作区。
     *
     * 落点固定在 .ensoul/worktrees/ 下面（.ensoul 本来就该被 ignore），不让模型随手指定路径。
     */
    const WT_BASE = '.ensoul/worktrees';

    /** 解析 `git worktree list --porcelain` 的输出 */
    const listWorktrees = () => {
      const r = git(root, ['worktree', 'list', '--porcelain']);
      if (!r.ok) return [];
      const out = [];
      let cur = null;
      for (const line of r.out.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) {
          if (cur) out.push(cur);
          cur = { path: line.slice(9).trim(), head: '', branch: '' };
        } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
        else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
        else if (cur && line === 'detached') cur.branch = '(detached)';
      }
      if (cur) out.push(cur);
      return out;
    };

    /** 名字只许 a-z0-9-_：它是目录名，也是分支名 */
    const safeName = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

    /** 列出这个仓库已有的 worktree（path 是绝对路径，relative 是相对工作区） */
    const worktreeReport = () => {
      const list = listWorktrees();
      if (!list.length) return t('git worktree 跑不起来（可能这个目录还不是 git 仓库）。');
      const lines = [t('现有的 worktree：')];
      for (const w of list) {
        const rel = path.relative(root, w.path) || '.';
        lines.push(`  ${rel}  ${w.branch || t('（无分支）')}`);
      }
      return lines.join('\n');
    };

    /** 删掉一条隔离车道（只删 .ensoul/worktrees 下面的，别处一律不碰） */
    const worktreeRemove = (name, force) => {
      const safe = safeName(name);
      const rel = `${WT_BASE}/${safe}`;
      const argv = ['worktree', 'remove', rel];
      if (force) argv.push('--force');
      const r = git(root, argv);
      if (!r.ok) return t('删不掉：') + why(r.err || r.out);
      return t('已删掉隔离车道 {p}。分支 wt/{n} 还在，要用 git branch -D wt/{n} 才真删。', { p: rel, n: safe });
    };

    /** 新建一条隔离车道：目录落在 .ensoul/worktrees/<名字>，分支名同名 */
    const worktreeCreate = (name) => {
      const safe = safeName(name);
      if (!safe) return t('名字不合法：只许 a-z 0-9 - _ . ，且不能为空。');
      const rel = `${WT_BASE}/${safe}`;
      const abs = path.join(root, rel);
      if (fs.existsSync(abs)) return t('{p} 已经存在了 —— 先 git_worktree remove 再建，或者换个名字。', { p: rel });
      const r = git(root, ['worktree', 'add', '-b', `wt/${safe}`, abs, 'HEAD']);
      if (!r.ok) return t('建不出来：') + why(r.err || r.out);
      return [
        t('已建好隔离车道：{p}（分支 wt/{n}，从 HEAD 起）', { p: rel, n: safe }),
        t('在那边干活就切过去：target_dir 用 use 指到这个目录，或者直接在那条路径读写文件。'),
        t('改坏了用 git_worktree remove 删掉，主工作区一个字没动。'),
      ].join('\n');
    };

    // ── 写动作：diff / commit / push ─────────────────────────────────────
    /**
     * 为什么补这三个动作：从前模型只能用 run_command 自己拼 git 命令，
     * 「什么该进仓库」这层判断就全落在它临场的手上 —— 一次 git clean -fd
     * 把别人面板还没提交的改动整锅端掉过（见历史《开源发版打包台面板改造》）。
     * 这里做成有护栏的动作：提交前拿这张 IGNORE_RULES 表再挡一道，
     * 危险开关（--force / clean / reset --hard）一律不给 —— 那种事得人自己来。
     */
    const CAP = 20000;
    const cap = (s) => (String(s).length > CAP ? String(s).slice(0, CAP) + "\n…（还要更多就给 path 缩小范围，别整份看）" : String(s));
    const gitText = (r) => String(r.out || "").trim() || String(r.err || "").trim() || t("（没有输出）");

    api.addTool(
      {
        name: "git_diff", kits: ["dev", "release"],
        description:
          t("看改动到底改了什么：默认看还没暂存的那部分，staged=true 看已暂存的那部分。")
          + t("给 path 就只看那一个文件（大仓库里必给，否则一坨）；stat=true 只给每个文件改了几行的统计。")
          + t("提交之前先用它核一遍 —— 别凭 git_status 的文件名猜内容。"),
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: t("只看这一个文件或目录（工作区相对路径）") },
            staged: { type: "boolean", description: t("true = 看已经 add 过的那部分") },
            stat: { type: "boolean", description: t("true = 只给每个文件改了几行几列的统计") },
            ref: { type: "string", description: t("跟某个提交比，比如 HEAD~3；不写就是工作区跟暂存区比") },
          },
        },
        level: "read",
      },
      async (args) => {
        const a = args || {};
        const argv = ["--no-pager", "diff"];
        if (a.stat) argv.push("--stat");
        if (a.staged) argv.push("--cached");
        if (a.ref) argv.push(String(a.ref));
        argv.push("--");
        if (a.path) argv.push(String(a.path));
        const r = await gitAsync(root, argv);
        if (!r.ok) return t("git diff 跑不起来：") + why(r.err);
        const body = gitText(r);
        if (body === t("（没有输出）")) {
          return a.staged
            ? t("暂存区里没有改动 —— 先 git add，或者把 staged 去掉看未暂存那部分。")
            : t("这个范围里没有改动。");
        }
        return cap(body);
      },
    );

    api.addTool(
      {
        name: "git_commit", kits: ["dev", "release"],
        description:
          t("把改动提交进本地仓库（只动本地，不 push）。提交前会用本插件那张「该忽略」表再挡一道：")
          + t(".ensoul/、日志、草稿、构建产物这类路径一律拒绝 —— 它们不该进版本管理。")
          + t("files 给要提交的路径清单；不写就只提交已经 add 过的那部分；all=true 把「该上传」的新文件和改动一起 add 进来。"),
        parameters: {
          type: "object",
          properties: {
            message: { type: "string", description: t("提交信息（必填）：这一次改了什么、为什么") },
            files: { type: "array", items: { type: "string" }, description: t("要提交的路径清单（工作区相对路径）") },
            all: { type: "boolean", description: t("true = 把当前改动和「该上传」的新文件全部 add 进来一起提交") },
          },
          required: ["message"],
        },
        level: "full",
      },
      async (args) => {
        const a = args || {};
        const message = String(a.message || "").trim();
        if (!message) return t("得给提交信息 message —— 空着提交等于往历史里丢一个说不清的点。");
        const snap = await refresh();
        if (!snap || !snap.ok) return t("先看不成 git 局面：") + ((snap && snap.reason) || t("未知原因"));

        let want = (Array.isArray(a.files) ? a.files : []).map((p) => String(p || "").trim()).filter(Boolean);
        if (!want.length && a.all) want = [...snap.changed.map((c) => c.path), ...snap.added];

        // 护栏：这张表说该忽略的，一律不许进提交
        const blocked = [];
        const keep = [];
        for (const p of want) {
          const rule = ruleOf(p);
          if (rule) blocked.push(p + "（" + rule.gi + "｜" + rule.note + "）");
          else keep.push(p);
        }
        if (blocked.length) {
          return t("这些路径不该进版本管理，这次提交被拒了：") + "\n" + blocked.map((x) => "  · " + x).join("\n")
            + "\n" + t("它们是运行时状态 / 日志 / 草稿 / 产物 —— 要留着就用 git_ignore 盖住，或者从 files 里去掉。");
        }
        if (!keep.length && !snap.staged.length) {
          return t("没有可提交的东西：暂存区空的，files 也没给。先 git add，或者给 files / all=true。");
        }

        if (keep.length) {
          const add = await gitAsync(root, ["add", "--", ...keep]);
          if (!add.ok) return t("git add 失败：") + why(add.err);
        }
        const r = await gitAsync(root, ["commit", "-m", message]);
        if (!r.ok) {
          const msg = String(r.err || "").trim() || String(r.out || "").trim();
          return t("提交没成：") + (msg.split("\n")[0] || "") + "\n" + gitText(r);
        }
        rerun = true;
        const after = await refresh();
        return [
          t("提交好了（只进本地，还没 push）："),
          cap(gitText(r)),
          "",
          after && after.ok ? renderText(after) : "",
        ].filter(Boolean).join("\n");
      },
    );

    api.addTool(
      {
        name: "git_push", kits: ["release"],
        description:
          t("把本地领先的那些提交推到远端。本地分支还没有对应远端时会自动加 -u 建跟踪关系。")
          + t("只推、不改历史：强制推一律不给 —— 那种事得人自己来。"),
        parameters: {
          type: "object",
          properties: {
            remote: { type: "string", description: t("远端名，默认 origin") },
            branch: { type: "string", description: t("分支名，默认当前分支") },
          },
        },
        level: "full",
      },
      async (args) => {
        const a = args || {};
        const snap = await refresh();
        if (!snap || !snap.ok) return t("先看不成 git 局面：") + ((snap && snap.reason) || t("未知原因"));
        const branch = String(a.branch || snap.branch || "").trim();
        const remote = String(a.remote || "origin").trim();
        if (!branch) return t("现在不在任何分支上（游离 HEAD）—— 先 checkout 一个分支再推。");
        const first = !snap.upstream;
        const r = first ? await gitAsync(root, ["push", "-u", remote, branch]) : await gitAsync(root, ["push", remote, branch]);
        rerun = true;
        const after = await refresh();
        return [
          r.ok
            ? (first ? t("推上去了，并建好了跟踪关系：") + remote + "/" + branch : t("推上去了：") + remote + "/" + branch)
            : t("推送失败：") + why(r.err),
          cap(gitText(r)),
          after && after.ok ? renderText(after) : "",
        ].filter(Boolean).join("\n");
      },
    );


    // 每轮把「哪些该上传、哪些该忽略」摆到模型眼前 —— 拼在本轮用户消息末尾，不进系统提示。
    // 快照太旧就现跑一次（几十毫秒），保证它看到的是这一轮开始时的真实局面。
    api.addPrompt(() => {
      if (!notify) return '';
      // PromptFn 只吃字符串，这儿没法 await —— 旧写法把 refresh() 的 Promise 直接递给
      // renderPrompt，`s.ok` 永远是 undefined，于是快照一过 3 秒这段提示就整段消失。
      // 改成：顺手重看一趟（下一拍自然就准了），这一拍先按 last 出。
      if (Date.now() - (last.at || 0) > 3000) void refresh();
      return renderPrompt(last, maxReport);
    });

    api.log(`Git 就位（每 ${interval / 1000} 秒盯一次；状态：${STATE}）`);
  },
};
