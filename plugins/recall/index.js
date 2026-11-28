/**
 * recall —— 把「以前踩过的坑」每轮摆到模型眼前。
 *
 * 每轮从经验库选择与最新用户消息相关的条目，通过 addPrompt 按需提供。
 *
 * 每轮提示附在本轮用户消息末尾，系统提示的缓存前缀保持稳定。
 *
 * 数据源（只读，不认识就跳过，一个都没有也不报错）：
 *   pitfallsFile              显式配置的工作区内 Markdown 文件，格式为 **X1. 症状** —— 根因/对策
 *   .ensoul/state/agents/*.json 员工角色卡里的 learned（跑通过的做法）
 */

const fs = require('fs');
const path = require('path');

/** 解析好的条目缓存多久重读一次（源文件改了要能跟上，但不必每轮都 stat） */
const CACHE_MS = 15000;
/** 一轮最多塞几条 —— 多了就是往上下文里灌垃圾，模型反而不看 */
const MAX_ITEMS_DEFAULT = 4;
/** 用最低分过滤由常见二元组造成的弱匹配。 */
const MIN_SCORE_DEFAULT = 6;
/** 这一整块最长多少字 */
const MAX_CHARS = 1400;

function insideWorkspace(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

module.exports = {
  name: 'recall',
  description: t('经验自动召回：每轮按你这句挑出以前踩过的坑，摆到模型眼前（不靠它自己想不起来去查）'),

  params: {
    on: { label: t('启用自动召回'), type: 'toggle', default: true, hint: t('关掉之后只剩 /recall 手动看') },
    pitfallsFile: {
      label: t('工作区经验文件'),
      type: 'text',
      default: '',
      hint: t('可选的工作区相对 Markdown 路径。留空时仅召回员工经验。'),
    },
    maxItems: {
      label: t('每轮最多几条'),
      type: 'number',
      default: MAX_ITEMS_DEFAULT,
      min: 1,
      max: 10,
      hint: t('每条是一句症状 + 一句对策，给多了会淹掉正事'),
    },
    minScore: {
      label: t('相关度门槛'),
      type: 'number',
      default: MIN_SCORE_DEFAULT,
      min: 1,
      max: 60,
      hint: t('低于这个分就不发。调小 = 多召回几条但容易带进无关的，调大 = 只挑最像的'),
    },
    allTurn: {
      label: t('没匹配上时也发'),
      type: 'toggle',
      default: false,
      hint: t('开 = 哪怕这句跟哪条都对不上，也把最常用的几条发出去；关 = 对不上就不打扰'),
    },
  },

  setup(api) {
    const root = () => api.workspace || '';
    const AGENTS = () => api.dataPath('.ensoul/state/agents');

    let cache = { at: 0, file: '', items: [] };

    const configuredFile = () => {
      const workspace = root();
      const value = String(api.param('pitfallsFile', '') || '').trim().replace(/\\/g, '/');
      if (!workspace || !/\.md$/i.test(value) || path.isAbsolute(value) || /[:\0\r\n]/.test(value)) return '';
      const file = path.resolve(workspace, value);
      return insideWorkspace(workspace, file) ? path.relative(workspace, file).split(path.sep).join('/') : '';
    };

    /** 踩坑史 → [{code, title, body}]。文件不在 / 读坏了都只是空数组。 */
    const parsePitfalls = (file) => {
      const out = [];
      if (!file) return out;
      let raw = '';
      try {
        const workspace = fs.realpathSync(root());
        const source = fs.realpathSync(path.resolve(workspace, file));
        if (!insideWorkspace(workspace, source) || !fs.statSync(source).isFile()) return out;
        raw = fs.readFileSync(source, 'utf8');
      } catch {
        return out;
      }
      let cur = null;
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\*\*([A-Z]\d+)\.\s*(.+?)\*\*\s*(.*)$/.exec(line);
        if (m) {
          if (cur) out.push(cur);
          // 标题后面那段常以「—— 」起头（原文是「**症状** —— 根因/对策」），
          // 留着头就成了「—— —— 文件是 CRLF」，念起来像结巴
          cur = { file, code: m[1], title: m[2].trim(), body: m[3].replace(/^[—\-\s]+/, '').trim(), from: t('踩坑史') };
          continue;
        }
        if (!cur) continue;
        // 引用出处那几行不收：召回要的是症状和对策，出处只在追原文时有用
        if (/^>\s*出处/.test(line.trim())) {
          if (cur) { out.push(cur); cur = null; }
          continue;
        }
        const s = line.trim();
        if (!s) { out.push(cur); cur = null; continue; }
        if (s.startsWith('#')) { out.push(cur); cur = null; continue; }
        cur.body += ' ' + s;
      }
      if (cur) out.push(cur);
      return out.filter((x) => x.title && x.body);
    };

    /** 员工角色卡里的 learned —— 那是「真跑通过才存」的做法，比文档里的更实 */
    const readLearned = () => {
      const out = [];
      let names = [];
      const directory = AGENTS();
      try {
        if (!fs.lstatSync(directory).isDirectory()) return out;
        names = fs.readdirSync(directory, { withFileTypes: true })
          .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.json')
          .map(entry => entry.name);
      } catch {
        return out;
      }
      for (const f of names) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(directory, f), 'utf8').replace(/^\uFEFF/, ''));
          const list = Array.isArray(j && j.learned) ? j.learned : [];
          for (const it of list) {
            const title = String((it && it.name) || '').trim();
            const body = String((it && it.how) || '').trim();
            if (!title || !body) continue;
            out.push({ code: '', title, body, from: (j.name || t('员工')) + t(' 的经验') });
          }
        } catch {
          /* 一张卡读坏了不影响别的 */
        }
      }
      return out;
    };

    const items = () => {
      const now = Date.now();
      const file = configuredFile();
      if (file === cache.file && now - cache.at < CACHE_MS && cache.items.length) return cache.items;
      cache = { at: now, file, items: [...parsePitfalls(file), ...readLearned()] };
      return cache.items;
    };

    /**
     * 打分：把这句话切成 ASCII 词 + 中文二元组，按命中的字在标题/正文里的权重加总。
     *
     * 为什么是二元组：中文没有空格，整词切要词典（这项目里没有），单字又太泛
     * （「的」「不」命中一切）。二元组是这里能做到的最粗但还管用的一层。
     */
    const tokens = (text) => {
      const s = String(text || '').slice(0, 600);
      const set = new Set();
      for (const w of s.match(/[A-Za-z_][A-Za-z0-9_.-]{1,}/g) || []) set.add(w.toLowerCase());
      const han = s.replace(/[^\u4e00-\u9fa5]+/g, ' ');
      for (const seg of han.split(' ')) {
        for (let i = 0; i + 2 <= seg.length; i++) set.add(seg.slice(i, i + 2));
      }
      return [...set];
    };

    const score = (item, toks) => {
      const title = String(item.title).toLowerCase();
      const body = String(item.body).toLowerCase();
      let n = 0;
      for (const k of toks) {
        if (title.includes(k)) n += 4;
        else if (body.includes(k)) n += 1;
      }
      return n;
    };

    /** 这一块面板最后一句人话 —— 拿它当"这轮在说什么" */
    const lastUserText = (panelId) => {
      const p = (api.panels() || []).find((x) => x.id === panelId);
      const chat = (p && Array.isArray(p.chat)) ? p.chat : [];
      for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        // 机器铺垫（refs 工具与技能清单 / ctx 面板与插件上下文 / silent 状态变更）
        // 也挂在 role:'user' 上，但它们不是用户说的话 —— 拿它们当"这轮在说什么"，
        // 召回就把「（本轮可用工具与技能清单）」当关键词去搜，搜出来的全是噪声。
        if (m && m.role === 'user' && !m.silent && !m.refs && !m.ctx
          && typeof m.content === 'string' && m.content.trim()) return m.content;
      }
      return '';
    };

    const one = (it) => {
      const body = String(it.body || '').replace(/\s+/g, ' ').trim();
      const head = '- ' + (it.code ? '[' + it.code + '] ' : '') + it.title;
      if (body.length <= 240) return `${head} —— ${body}`;
      const ptr = it.code
        ? `read_file ${it.file} 查 ${it.code}`
        : `recipe_search 按标题查「${it.title}」`;
      return `${head}（详情共 ${body.length} 字，按需取：${ptr}）`;
    };

    api.addPrompt((ctx) => {
      if (!api.param('on', true)) return '';
      const pid = (ctx && ctx.panelId) || '';
      const q = lastUserText(pid);
      if (!q) return '';
      const all = items();
      if (!all.length) return '';

      const toks = tokens(q);
      const gate = Math.max(1, Number(api.param('minScore', MIN_SCORE_DEFAULT)) || MIN_SCORE_DEFAULT);
      const ranked = all
        .map((it) => ({ it, n: score(it, toks) }))
        .filter((x) => x.n >= gate)
        .sort((a, b) => b.n - a.n);

      const max = Math.max(1, Number(api.param('maxItems', MAX_ITEMS_DEFAULT)) || MAX_ITEMS_DEFAULT);
      const picked = ranked.slice(0, max).map((x) => x.it);
      if (!picked.length && !api.param('allTurn', false)) return '';

      // 一条都没匹配上、但用户要求每轮都发：把编号靠前的几条当"常备"发出去
      const list = picked.length ? picked : all.slice(0, max);

      const head = t('【以前踩过的坑】挑的是跟你这句相关的，照着躲，别从头再踩一遍：');
      const lines = [];
      let used = head.length;
      for (const it of list) {
        const s = one(it);
        if (used + s.length > MAX_CHARS) break;
        used += s.length;
        lines.push(s);
      }
      return [head, ...lines].join('\n');
    });

    // 手动看一眼现在手上有哪些经验（不用等它自动冒出来）
    api.addCommand(
      { id: 'recall', label: t('看经验库'), hint: t('/recall —— 列出已收进召回库的条目，不改任何东西') },
      async () => {
        const all = items();
        if (!all.length) return t('召回库为空。暂无踩坑记录或角色卡工作流。');
        cache.at = 0; // 手动看的时候强制重读一遍，别拿旧缓存糊弄
        const fresh = items();
        return t('召回库共 ') + fresh.length + t(' 条：') + '\n' +
          fresh.slice(0, 40).map(one).join('\n');
      },
    );

    const n = items().length;
    api.log(t('经验召回就绪：') + n + t(' 条（踩坑史 + 员工经验），每轮按当前这句挑最多 ') +
      String(api.param('maxItems', MAX_ITEMS_DEFAULT)) + t(' 条'));
  },
};
