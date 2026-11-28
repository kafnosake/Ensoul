/**
 * session-watcher —— 会话监管器（全局）。
 *
 * ══ 它盯着什么 ══════════════════════════════════════════════════════════
 *
 * 每一块面板**每一轮收尾之后**，看一眼它交出来的东西：这一轮是正常收完了，
 * 还是"人还在半路上、话却没了"—— 空回复、停在逗号上的半句、只留一句
 * 「我先看一下」就结束的那种。
 *
 * 认出来是后者，就**替它续一轮**（silent：进历史、不上屏，模型知道自己是为什么
 * 被叫起来的，用户看不见一条冒充「我」的话）。
 *
 * 同一块面板**连着**栽了 `maxStreak` 次（默认 3）就不发了 —— 这时候它自己就停在那儿，
 * 没有永久性损失：下一句人话一进来，连击归零，监管接着管。
 *
 * ══ 它绝不碰的三类（那是 turn-resume 的地盘）══════════════════════════════
 *
 *   · `endReason === 'failed'`  上游断掉（TIMEOUT / TRANSPORT / EMPTY_RESPONSE / …）
 *   · `endReason === 'stopped'` 用户自己按的停止
 *   · 正文里带着「输出长度上限截断」那句警告
 *
 * 那三类 plugins/turn-resume 已经认得、也接得回去，而且分得很细（退避、按类型筛）。
 * 这里再插一手，同一块面板会被发两轮 —— token 双份烧、对话还会错位。
 * 所以本插件只补 turn-resume **不管的那一格**：endReason 是 done、正文却没说完。
 *
 * ══ 怎么判（两道）════════════════════════════════════════════════════════
 *
 *   1. 启发式：空正文 / 只说几个字且一个工具都没调 / 末尾停在逗号冒号开括号上
 *      → 直接判"没说完"，不花钱。
 *   2. 模型判：`useLLM` 开着就走 `api.askModel`（`judge` 参数决定用哪个模型，
 *      默认跟面板走；**想省钱就挑一个免费模型**）。它只读这一轮的正文尾巴
 *      （最多 1600 字）+ 调过哪些工具，回一个 JSON。
 *
 * 模型那条路出错（没配、限流、超时）**不算异常**，退回启发式的结论 ——
 * 监管器自己挂掉不该把用户的面板搅乱，更不该反复重试。
 *
 * ══ 为什么是外挂 ══════════════════════════════════════════════════════════
 *
 * 读：`api.panels()` 的正文（只读，不往回写）。
 * 写：`api.send()`（起一轮）、`.ensoul/state/session-watcher.json`（自己的账）。
 * 核心一个字没改 —— 认不出、判错了，删掉这个目录就回到原样。
 */

const fs = require('fs');

const AUTO = '__auto__';
const JOURNAL = '.ensoul/state/turn-journal.json';
/** 多久扫一遍。界面上那些消息不会比这更快落定，再密只是白跑 */
const TICK = 3000;
/** 状态里最多留多少块面板的账 */
const SLOT_MAX = 200;
/** 交给模型判的时候，正文最多给它多少字（尾巴） */
const JUDGE_TAIL = 1600;
/** 模型判那一趟最多等多久 —— 它卡住不该把整轮扫描堵死 */
const JUDGE_TIMEOUT = 20000;
/** 模型那条路出错之后歇多久再用它（别每个 tick 都去撞一次） */
const JUDGE_COOLDOWN = 5 * 60 * 1000;
/** 正文被输出长度截断时核心追的那句警告 —— 这一类归 turn-resume，这里一个字都不碰 */
const CUT_RE = /(输出长度上限截断|cut off by the output length)/;

/** 可调参数（设置里能改，助手也能改 —— 见 plugins/plugin-kit） */
const PARAMS = {
  auto: {
    label: t('开着监管'),
    type: 'bool',
    default: true,
    hint: t('关掉之后它就只是个看客：什么都判、什么都不发'),
  },
  useLLM: {
    label: t('让模型看一眼再定'),
    type: 'bool',
    default: true,
    hint: t('关掉就只靠启发式（空正文 / 半句话）—— 不花钱，但认不出"说了一句我先看看就结束了"这种'),
  },
  watchAll: {
    label: t('每一轮都让模型过一眼'),
    type: 'bool',
    default: true,
    hint: t('开 = 每一轮收尾后都问一次模型（真·全程 AI 监管，贵一点，挑个免费模型就不花钱）；关 = 只在启发式拿不准时才问（正常收尾一律不问，几乎零成本）'),
  },
  judge: {
    label: t('监管用哪个模型'),
    type: 'select',
    default: AUTO,
    options: [{ value: AUTO, label: t('跟面板走（用它自己的模型）') }],
    optionsFrom: 'models',
    hint: t('监管器只读一段不到两千字的尾巴，判一次很便宜 —— 挑一个免费模型最划算'),
  },
  maxStreak: {
    label: t('连着栽几次就撒手'),
    type: 'number',
    default: 3,
    min: 1,
    max: 10,
    hint: t('同一块面板连续这么多次"没说完"就不再发续跑命令了 —— 它自己会停在那儿；下一句人话一进来，计数归零'),
  },
  window: {
    label: t('多久之内算「连着」（秒）'),
    type: 'number',
    default: 900,
    min: 60,
    max: 86400,
    hint: t('隔太久的那一条既不算"刚断的"、也不接着上一次的连击 —— 也就是多久之内还算这一次出事'),
  },
  backoff: {
    label: t('两次续跑之间最少隔多久（秒）'),
    type: 'number',
    default: 8,
    min: 3,
    max: 600,
    hint: t('给上游缓一口气，也免得自己刷自己'),
  },
  only: {
    label: t('只管这些面板类型'),
    type: 'text',
    default: '',
    hint: t('逗号分隔的面板种类（chat, codex-radar …）；留空 = 所有面板都管'),
  },
};

let timer = null;
/** 模型那条路刚出过错：这段时间退回启发式，别每个 tick 都去撞一次 */
let judgeDownUntil = 0;

module.exports = {
  params: PARAMS,
  name: 'session-watcher',
  description: t('会话监管器：每一轮收尾后看一眼交出来的东西，是"没说完"就替它续一轮；连着栽 3 次就撒手'),

  /** 账按工作区隔离 —— 换个工作区不该还挂着上一个工作区的连击计数 */
  storage: { project: ['.ensoul/state/session-watcher.json'] },

  setup(api) {
    const num = (v, d, lo, hi) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return d;
      return Math.min(hi, Math.max(lo, n));
    };
    const conf = {
      auto: api.param('auto') !== false,
      useLLM: api.param('useLLM') !== false,
      watchAll: api.param('watchAll') !== false,
      judge: String(api.param('judge') || AUTO),
      maxStreak: num(api.param('maxStreak'), 3, 1, 10),
      window: num(api.param('window'), 900, 60, 86400) * 1000,
      backoff: num(api.param('backoff'), 8, 3, 600) * 1000,
      only: String(api.param('only') || '')
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    };

    // ── 账：按面板分槽（slots[panelId]）——————————————
    const raw = api.state.load(null) || {};
    let slots = raw && typeof raw.panels === 'object' && raw.panels ? { ...raw.panels } : {};

    function save() {
      // 只留最近动过的那一批，不然这个文件会一直长
      const keys = Object.keys(slots)
        .sort((a, b) => Number(slots[b] && slots[b].at) - Number(slots[a] && slots[a].at))
        .slice(0, SLOT_MAX);
      const next = {};
      for (const k of keys) next[k] = slots[k];
      slots = next;
      try {
        api.state.save({ at: Date.now(), panels: slots });
      } catch (e) {
        api.log(`[session-watcher] 账写不下去：${(e && e.message) || e}`);
      }
    }

    function slotOf(pid) {
      const s = slots[pid];
      return s && typeof s === 'object' ? s : {};
    }

    /** 面板上那条账变了没有 —— 变了才喊界面重画 */
    let stamp = '';
    function syncView() {
      const key = Object.keys(slots)
        .map((k) => `${k}:${slots[k] && slots[k].streak}:${slots[k] && slots[k].halted ? 1 : 0}`)
        .sort()
        .join('|');
      if (key === stamp) return;
      stamp = key;
      api.refresh();
    }

    /**
     * 这一轮"没说完"的**硬凭据**（不花钱那一档）。
     *
     * 只放三条进去，每一条都得是"不可能正常成这样"的形状：
     *   · 正文是空的
     *   · 只回了几个字，而且一个工具都没调（真干了活的会有 actions）
     *   · 末尾停在逗号 / 冒号 / 开括号上
     *
     * 灰色的（结尾没标点的长回复、末尾是"接下来我…"的预告）交给模型判 ——
     * 表格、代码块、列表都能合法地以 `|`、`）`、` ``` ` 收尾，靠正则硬判一定误伤。
     */
    function sniff(msg) {
      const body = String(msg.content || '').trim();
      const acted = (Array.isArray(msg.actions) && msg.actions.length) || (Array.isArray(msg.toolCalls) && msg.toolCalls.length);
      /**
       * 正文是空的：**但要看它有没有调过工具**。
       *
       * 一轮跑到一半、调完工具还没开口的那种中间消息也会是空的；而"这一轮真的
       * 什么都没说就收尾了"才是事故。后者才判 cut，前者交给模型（判不准就当正常）——
       * 凭空给一块正常跑着的面板发一轮，比漏救一次坏得多。
       */
      if (!body) return acted ? { verdict: 'gray', why: t('正文是空的，但调过工具') } : { verdict: 'cut', why: t('正文是空的') };
      if (body.length <= 8 && !acted) return { verdict: 'cut', why: t('只回了几个字、什么都没做') };
      if (/(，|、|,|：|:|——|—|（|\(|「|《)\s*$/.test(body)) {
        return { verdict: 'cut', why: t('停在半句上（末尾是没写完的标点）') };
      }
      if (/(然后|接下来我|下面我|等我|待续|未完|先看一下)\s*$/.test(body)) {
        return { verdict: 'gray', why: t('末尾是「接着做」的预告') };
      }
      if (body.length > 120) {
        const tail = body.slice(-40);
        if (!/[。！？!?…~」』）)】|`"”'’]\s*$/.test(tail)) {
          return { verdict: 'gray', why: t('长回复的结尾没有收口') };
        }
      }
      return { verdict: 'ok', why: '' };
    }

    /** 这一轮调了什么、走到哪一步 —— 交给监管模型当上下文（不给它，它只能瞎猜） */
    function stepsOf(panelId, at) {
      try {
        const j = JSON.parse(fs.readFileSync(api.dataPath(JOURNAL), 'utf8'));
        const rows = (Array.isArray(j && j.turns) ? j.turns : []).filter(
          (row) => row && row.panelId === panelId && (!at || Number(row.at || 0) <= at + 60000),
        );
        const last = rows[rows.length - 1];
        return last && last.step ? String(last.step).slice(0, 80) : '';
      } catch {
        return '';
      }
    }

    /** 模型判那一趟：只回 JSON，认得出来才算数，认不出就当它没说话 */
    async function judge(panel, last) {
      if (!conf.useLLM) return null;
      if (Date.now() < judgeDownUntil) return null;
      if (typeof api.askModel !== 'function') return null;
      const pick = conf.judge === AUTO ? '' : conf.judge;
      const body = String(last.content || '');
      const tail = body.slice(-JUDGE_TAIL);
      const acts = (Array.isArray(last.actions) ? last.actions : []).slice(-6).join('；') || t('（这一轮一个工具都没调）');
      const step = stepsOf(panel.id, Number(last.stats && last.stats.at) || Number(last.createdAt) || 0);
      const system =
        t('你是一个会话监管器。你只做一件事：判断一段 AI 助手的回复是不是「正常收尾」。')
        + t('只输出 JSON，不要解释、不要 Markdown、不要加代码块。');
      const user =
        t('这一轮回复的正文结尾（可能前面还有更多，这里只给最后一段）：')
        + `\n<<<\n${tail}\n>>>\n\n`
        + t('这一轮调过的工具：{a}', { a: acts })
        + (step ? `\n${t('最后停在这一步：{s}', { s: step })}` : '')
        + '\n\n'
        + t('判断口径：')
        + '\n- cut：正文明显说到一半就没了；或者整轮只剩一句空话 / 预告 / 自我陈述，什么也没交付（例如「我先看一下」然后就结束了）。'
        + '\n- ok：正常收尾 —— 交付完成、给出结论、向用户提问、等用户确认、报告失败并说明原因，这些都算 ok。'
        + '\n\n'
        + '{"verdict":"ok"|"cut","why":"不超过20字"}';
      const ctrl = new AbortController();
      const killer = setTimeout(() => ctrl.abort(new Error('judge timeout')), JUDGE_TIMEOUT);
      try {
        const answer = await api.askModel(panel.id, { system, user, maxTokens: 120, pick, signal: ctrl.signal });
        const m = /"verdict"\s*:\s*"(ok|cut)"/i.exec(String(answer || ''));
        if (!m) return null;
        const why = /"why"\s*:\s*"([^"]{0,60})"/.exec(String(answer || ''));
        return { verdict: m[1].toLowerCase(), why: why ? why[1] : '' };
      } catch (e) {
        judgeDownUntil = Date.now() + JUDGE_COOLDOWN;
        api.log(`[session-watcher] 监管模型这次没答上来（${(e && e.message) || e}）—— ${Math.round(JUDGE_COOLDOWN / 60000)} 分钟内改用启发式`);
        return null;
      } finally {
        clearTimeout(killer);
      }
    }

    /** 续跑那一句：说清"你上一轮没说完"，但**不许从头重来** */
    function reviveText(last, why) {
      return t('【会话监管】你上一轮没有正常收尾（{w}）。接着刚才那一轮的位置把它做完：先看一眼已经落地的结果（该读的读一眼），再往下做 —— 不要从头重来，也不要复述这一条。', {
        w: why || t('话说到一半就停了'),
      });
    }

    /** 这一格记一笔"看过了"，顺手把连击按窗口算清 */
    function mark(panelId, patch) {
      const s = { ...slotOf(panelId), ...patch, at: Date.now() };
      slots[panelId] = s;
      save();
      syncView();
      return s;
    }

    async function look(panel) {
      const chat = Array.isArray(panel.chat) ? panel.chat : [];
      let idx = -1;
      let last = null;
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const m = chat[i];
        if (m && m.role === 'assistant' && !m.silent) {
          last = m;
          idx = i;
          break;
        }
      }
      if (!last || last.streaming) return;
      /**
       * 那条助手消息之后**已经有人说过话**（真正的用户发言，或他自己插的话）
       * —— 这一轮早被接上了，这里一个字都不该说。少了这一条，正常聊着聊着也会被续一轮。
       *
       * 两个必须排除的东西：
       *   · `refs` / `ctx` 那两条机器铺垫 —— 它们也挂在 role:'user' 上，下一轮一开口就
       *     先插两条。拿它们当"用户回来了"，用户真没回来也会被判成接上了，
       *     本该接回来的那一轮就丢了（turn-resume 踩过同一个坑）。
       *   · `silent` 那句别的插件替我发的机器触发语 —— 那不是人说的话。
       */
      let spokeAfter = false;
      let humanAfter = false;
      for (let i = idx + 1; i < chat.length; i += 1) {
        const m = chat[i];
        if (!m || m.role !== 'user') continue;
        if (m.refs || m.ctx) continue;
        spokeAfter = true;
        if (!m.silent) humanAfter = true;
      }
      const prev0 = slotOf(panel.id);
      /**
       * 撒手之后人又开口了 —— **连击归零，监管重新开始管**。
       *
       * 少了这一条，"连着 3 次就撒手"会变成"这块面板这辈子只许栽 3 次"：
       * 撒手那一刻的账还带着 `at`，用户下一句话之后它一开口又栽，窗口里接着数成
       * 第 4 次、当场再撒手一次 —— 人明明已经给过新机会，它却再也不动了。
       *
       * `sentAt` 也必须一起清掉：留着它，新一轮会被"两次续跑之间最少隔多久"挡回去
       * （人刚给了新机会，凭什么还受上一轮的退避约束）。自检抓到的就是这个 ——
       * 连击归零了、续跑却一次都没发出去。
       */
      if (
        Number(prev0.at)
        && (prev0.halted || Number(prev0.streak) > 0)
        && chat.some((m) => m && m.role === 'user' && !m.silent && !m.refs && !m.ctx && Number(m.createdAt || 0) > Number(prev0.at))
      ) {
        mark(panel.id, { streak: 0, halted: false, why: '', msgId: '', sentAt: 0 });
      }
      if (spokeAfter) return;
      // 这一条已经看过了：判过的、发过的都算，不重复
      if (slotOf(panel.id).msgId === last.id) return;

      // ── 三类不归这里管（turn-resume 的地盘）──────────────────────
      if (last.endReason === 'stopped') {
        // 用户按的停 —— 不光不管，连击也该归零：那是人的意思，不是它栽了
        if (slotOf(panel.id).streak || slotOf(panel.id).halted) mark(panel.id, { streak: 0, halted: false });
        return;
      }
      if (last.endReason === 'failed') return;
      if (CUT_RE.test(String(last.content || ''))) return;

      // 太老的就不算了：用户多半早换话题了，这会儿冒一句"接着刚才"只会让人莫名其妙
      const endedAt = Number(last.stats && last.stats.at) || Number(last.createdAt) || 0;
      if (!endedAt) return;
      const age = Date.now() - endedAt;
      if (age > conf.window) {
        mark(panel.id, { msgId: last.id, verdict: 'stale', why: t('隔太久了') });
        return;
      }

      // ── 判 ────────────────────────────────────────────────────────
      const fast = sniff(last);
      let verdict = fast.verdict;
      let why = fast.why;
      if (verdict !== 'cut' && conf.useLLM) {
        /**
         * 硬的凭据已经判"没说完"就不要再去问一遍模型 —— 白花一次。
         *
         * `watchAll` 开着 = 每一轮都问（全程 AI 监管）；关着 = 只问灰色地带，
         * 正常收尾（fast 判 ok）直接放过 —— 这是那个"每轮翻倍花钱"的开关。
         */
        const worthAsking = conf.watchAll || verdict === 'gray';
        if (worthAsking) {
          const said = await judge(panel, last);
          if (said) {
            verdict = said.verdict;
            why = said.why || why;
          } else if (verdict === 'gray') {
            // 模型没答上来，灰色地带按"正常"办 —— 宁可漏救一次，也不凭空起一轮
            verdict = 'ok';
          }
        }
      }
      if (verdict === 'gray') verdict = 'ok';

      if (verdict !== 'cut') {
        // 正常收尾：连击归零，账上只留"看过了"
        mark(panel.id, { msgId: last.id, verdict: 'ok', why: '' , streak: 0, halted: false });
        return;
      }

      // ── 连击记账 ──────────────────────────────────────────────────
      const prev = slotOf(panel.id);
      const live = Number(prev.at) && Date.now() - Number(prev.at) <= conf.window;
      const streak = (live ? Number(prev.streak) || 0 : 0) + 1;
      const halted = streak >= conf.maxStreak;
      const now = Date.now();
      const cooling = live && Number(prev.sentAt) && now - Number(prev.sentAt) < conf.backoff;

      if (halted) {
        mark(panel.id, { msgId: last.id, verdict: 'cut', why, streak, halted: true });
        api.log(`[session-watcher] ${panel.title || panel.id} 连着 ${streak} 次没说完，不再发续跑命令（等下一句人话）`);
        return;
      }
      if (cooling) return; // 这一跳先不动，下次再说 —— 但**不记 msgId**，所以下一跳还会看这一条
      if (api.isRunning(panel.id)) return;

      // 先记账再发：发送那条路可能立刻改写会话，反过来的话同一跳里可能再发一次
      mark(panel.id, { msgId: last.id, verdict: 'cut', why, streak, halted: false, sentAt: now });
      const text = reviveText(last, why);
      Promise.resolve(api.send(panel.id, text, undefined, { silent: true, steer: true }))
        .then((r) => {
          if (r && r.ok === false) api.log(`[session-watcher] ${panel.title || panel.id} 没续上：${r.error || '没发出去'}`);
          else api.log(`[session-watcher] 已替 ${panel.title || panel.id} 续一轮（第 ${streak} 次，原因：${why || '没说完'}）`);
        })
        .catch((e) => api.log(`[session-watcher] 续跑出错：${(e && e.message) || e}`));
    }

    let busy = false;
    async function tick() {
      if (!conf.auto || busy) return;
      busy = true;
      try {
        const list = (api.panels() || []).filter(
          (p) => p && p.id && (!conf.only.length || conf.only.includes(String(p.kind || ''))),
        );
        /**
         * 并发看，不串行 —— 一轮判断要等一次模型（最长 20 秒），逐块排队的话
         * 十块面板就是三分钟，排在后面的那块早过窗口了。每块各自的 try 在下面。
         */
        await Promise.all(
          list.map((p) =>
            Promise.resolve()
              .then(() => look(p))
              .catch((e) => api.log(`[session-watcher] ${p.id} 这一格没看住：${(e && e.message) || e}`)),
          ),
        );
      } finally {
        busy = false;
      }
    }

    // ── 会话框顶上那一小块：抬眼就在 ────────────────────────────────────
    api.addStatusItem({
      id: 'session-watcher',
      slot: 'head',
      text(panelId) {
        const s = slotOf(panelId);
        if (s.halted) return t('⚠ 监管已停 · 连着 {n} 次', { n: Number(s.streak) || 0 });
        if (Number(s.streak) > 0) return t('⏳ 监管续跑 · 第 {n} 次', { n: Number(s.streak) || 0 });
        return '';
      },
      title(panelId) {
        const s = slotOf(panelId);
        if (!s.at) return '';
        const lines = [];
        if (s.halted) {
          lines.push(t('这块面板连着 {n} 次没正常收尾，监管已经不再发续跑命令了。', { n: Number(s.streak) || 0 }));
          lines.push(t('它自己会停在这儿 —— 你说一句人话，计数就归零，监管重新开始管。'));
        } else if (Number(s.streak) > 0) {
          lines.push(t('已经替它续了 {n} 次。连着 {m} 次还没收住就撒手。', { n: Number(s.streak) || 0, m: conf.maxStreak }));
        }
        if (s.why) lines.push(t('最后一次判的是：{w}', { w: s.why }));
        lines.push(t('隔了 {n} 秒前判的', { n: Math.round((Date.now() - Number(s.at)) / 1000) }));
        return lines.join('\n');
      },
    });

    // ── 键盘上那条路：/监管 ────────────────────────────────────────────
    api.addCommand(
      {
        id: '监管',
        label: t('会话监管器'),
        hint: t('/监管 —— 看监管器在管什么；「重来」把当前这块的连击归零；「全部重来」把所有面板归零'),
      },
      (argText, ctx) => {
        const arg = String(argText || '').trim();
        const pid = String((ctx && ctx.panelId) || '');
        const reset = (one) => {
          const targets = one && pid ? [pid] : Object.keys(slots);
          for (const t2 of targets) {
            const s = slotOf(t2);
            slots[t2] = { ...s, streak: 0, halted: false, why: '', msgId: '', at: Date.now() };
          }
          save();
          syncView();
          return t('已经把 {n} 块面板的连击计数归零，监管重新开始管。', { n: targets.length });
        };
        if (arg === '重来') return reset(true);
        if (arg === '全部重来' || arg === '全部') return reset(false);
        const rows = Object.entries(slots).filter(([, s]) => s && (Number(s.streak) > 0 || s.halted));
        if (!rows.length) return t('监管器现在没记着谁栽过 —— 所有面板上一轮都正常收了尾。');
        return [
          t('监管器手上的账（连着没说完的面板）：'),
          ...rows.map(([id, s]) =>
            `- ${id}：${t('连击 {n}', { n: Number(s.streak) || 0 })}${s.halted ? t('（已撒手）') : ''}${s.why ? t('，最后一次判：{w}', { w: s.why }) : ''}`,
          ),
          t('要让它接着管：/监管 重来（当前这块）或 /监管 全部重来。'),
        ].join('\n');
      },
    );

    timer = setInterval(() => void tick(), TICK);
    if (timer && typeof timer.unref === 'function') timer.unref();
    api.log(
      t('会话监管器就绪（开着：{a}；模型判：{b}；连着 {n} 次撒手；窗口 {w} 秒）', {
        a: conf.auto ? t('是') : t('否'),
        b: conf.useLLM
          ? (conf.watchAll ? t('每一轮都问') : t('只问拿不准的')) + t('，模型：{m}', { m: conf.judge === AUTO ? t('跟面板走') : conf.judge })
          : t('只用启发式'),
        n: conf.maxStreak,
        w: Math.round(conf.window / 1000),
      }),
    );
    // 开机先跑一趟：上一次进程如果在半路没了，这里能立刻把落下的那份接回来
    void tick();
  },

  dispose() {
    if (timer) clearInterval(timer);
    timer = null;
  },
};
