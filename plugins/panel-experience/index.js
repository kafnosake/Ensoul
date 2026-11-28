/**
 * 面板经验 —— 「这块组件怎么用才更好」这件事的唯一一本账。
 *
 * 它治的是这个毛病：一块面板调顺手要花好几轮，中间学到的教训（哪个说法会让它跑偏、
 * 用户纠正过什么、哪句话是每轮都在白付钱的）**全散在对话里**，压缩一次就没了。
 * 下次开同款，同一个坑再踩一遍 —— 因为"上次学到的东西"没有任何地方存得住。
 *
 * ── 四样东西的分工（别再造第五样）────────────────────────────────────
 *
 *   spec.systemPrompt    这块面板**该怎么干活**（静态规矩，写在做法里）
 *   .ensoul/skills/      **跑通的工作流**（全局，跨面板、跨组件都能用）
 *   工作区经验文件          工作区的通用经验（可在 recall 插件中配置）
 *   这一份                 **这一个组件**的经验（同款克隆共享，跟着组件走）
 *
 * 前两样是"能力"，这一份是"教训"。教训只对那一类面板成立，所以它必须**绑在组件上**，
 * 不能混进全局技能库 —— 混进去就是每块面板都在读别人的坑。
 *
 * ── 归属：按**组件**存，不按面板实例存 ────────────────────────────────
 *
 * 组件声明名（`Panel.component`）就是主键：克隆出来十个实例，共用同一份经验。
 * 一份面板还没声明成组件时，退化成按面板 id 存一份 —— 聊胜于无。
 * 组件改名不丢：`state.byPanel` 把面板 id 钉在文件名上，改完接着用旧文件
 * （不然改一次名经验就重新开一份，人还以为自己写丢了）。
 *
 * ── 为什么读 `api.dataPath('.ensoul/library/experience')` ───────────────
 *
 * 跟组件做法（核心 putCraft 写的 `.ensoul/library/components/<面板 id>.json`）
 * **同一层、同一个根**：核心那边走的是 `runtimePath(rel, workspaceRoot())`，
 * 而 `.ensoul/library/` 不在工作区白名单（白名单只有 plugins / skills，见
 * src/main/storage.ts 与 docs/storage-scope.md），所以它实际落在**应用数据根**。
 * 这里同样走 api.dataPath，两边解析到同一个目录 —— 别改成相对工作区去拼，
 * 那样会凭空多出一份"空的经验账"，而做过的账全在数据根那份里。
 *
 * ── 每轮只说一句"有这个东西"，不把正文塞进去 ────────────────────────
 *
 * addPrompt 仅提供经验文件路径、条目数和适合读取的时机。
 * 理由跟 recall / todo 一样：经验会变，正文进了提示就是每轮重付一次钱，而绝大多数
 * 轮次里它跟这一句要干的事毫无关系。真要改面板的那一刻去 read 一次就够。
 *
 * 顺带一条纪律：**它不许主动改**。经验是"学到的东西"，自己改自己学到的没有意义 ——
 * 只有用户让它自我改进、或者它要动这块面板的提示词/规格时，才读、才写。
 *
 * ── 文件长什么样 ─────────────────────────────────────────────────────
 *
 * 经验记录为可在编辑器面板打开和修改的 Markdown 文件。
 * 头一行是机器认的注释 `<!-- ensoul:experience=component:名字 -->`，用来判断
 * "这个文件名是不是我这一份"——同名的两份不能互相覆盖。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** 经验文档目录（跟组件做法同根，逻辑路径） */
const DIR = '.ensoul/library/experience';
/** 一次 read 最多给多少字 —— 超过就给开头并让它走 read_file（跟 SNAPSHOT_TEXT_MAX 一个思路） */
const MAX_READ = 12000;
/** 一条经验最长多少字 —— 砍到一句读不完就没用了 */
const MAX_ENTRY = 600;
/** 整份文档的软上限：超了就不许再 append，让它先整理 */
const MAX_DOC = 60000;

/**
 * 三段 —— append 落在哪一段由调用方挑。
 * 为什么分三段而不是一坨：「待验证的猜想」跟「定下来的规矩」混在一起，
 * 下一个人（或下一次的它）就会把猜想当规矩照着做。
 */
const SECTIONS = {
  rule: { title: '定下来的规矩' },
  pitfall: { title: '踩过的坑' },
  guess: { title: '待验证的猜想' },
};
const SECTION_LABEL = { rule: '规矩', pitfall: '坑', guess: '猜想' };

/** 认一条经验行：`- 2026-11-07 · ……` */
const ENTRY_RE = /^-\s+\d{4}-\d{2}-\d{2}\s*·/;

/**
 * 跨轮记的两本小账：
 *   byPanel  面板 id → 绑定的文件名（组件改名时靠它续上，不至于经验一夜清空）
 *   created  归属 key → 建过的时间（用户删掉那本账之后，不再替他重建）
 */
function loadState(api) {
  const raw = api.state.load(null) || {};
  const byPanel = {};
  if (raw.byPanel && typeof raw.byPanel === 'object') {
    for (const [k, v] of Object.entries(raw.byPanel)) {
      const pid = String(k || '').trim();
      const file = String(v || '').trim();
      if (pid && file) byPanel[pid] = file;
    }
  }
  const created = {};
  if (raw.created && typeof raw.created === 'object') {
    for (const [k, v] of Object.entries(raw.created)) {
      const key = String(k || '').trim();
      const at = Number(v) || 0;
      if (key && at) created[key] = at;
    }
  }
  return { byPanel, created };
}

/** 文件名净化：中文原样留着（这是给人看的），只掐掉真的会出事的字符 */
function safeName(raw) {
  return String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
}

const shortHash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 8);

/** 文档头里那行机器认的注释 —— 用来判断"这个文件名是不是我这一份" */
const stampOf = (owner) => `<!-- ensoul:experience=${owner} -->`;

function isDocOf(text, owner) {
  return String(text || '').slice(0, 400).includes(stampOf(owner));
}

/**
 * 新建时的骨架 —— 「自我改进的要点」就写在这儿，只在 read 那一刻付一次钱。
 *
 * 这六条是**给读的人（模型或人）**的自检清单，不是给它的规矩：每一条都在问
 * "这块面板现在的写法有没有毛病"，而不是"你该怎么做"。所以它必须是问句，
 * 而且每一条都指向一个**看得见、改得动**的东西（提示词里的某一句话、某一处注入）。
 */
function skeleton(title, owner, component) {
  const what = component ? `组件「${component}」` : `面板（${owner}）`;
  return [
    stampOf(owner),
    '',
    `# 经验 · ${title}`,
    '',
    `> 这是${what}的经验账。有组件声明的，同款克隆出来的实例**共用这一份**。`,
    '> 它不是提示词，是用下来学到的东西 —— 只写**验证过**的：真踩过的坑、用户明确纠正过的地方、定下来的规矩。',
    '> 一条一行：`- 2026-11-07 · 现象 → 对策`。别写"可能""注意一下"这种没法执行的句子。',
    '',
    '## 自我改进的要点（动手改这块面板之前逐条过一遍）',
    '',
    '1. **它最常被用来干的那一件事**，提示词里写清步骤了吗？该先查的东西（工具、文件、路径、技能）有没有写成第一步？',
    '2. **用户纠正过的地方**，提示词里是不是还留着旧说法？同一个地方被纠正两次，就是这份文档没记下来。',
    '3. **哪些话是每轮都在付钱的**（每轮重发的注入、长清单、大段规格）？能挪到"需要时才查"的就挪过去。',
    '4. **哪些事实会变**（路径、端口、模型名、版本号、人名）？会变的不该写死在提示词里，该让它现查。',
    '5. **有没有两条规矩互相矛盾**？读完这份经验，能不能一句话说清"这块面板该怎么干活"？说不清就是规矩写多了。',
    '6. **这次要不要动 spec？** 只记经验、不动 spec 是最安全的。要动就跟用户说清改哪一句、为什么。',
    '',
    '## 定下来的规矩',
    '',
    '（还没有）',
    '',
    '## 踩过的坑',
    '',
    '（还没有）',
    '',
    '## 待验证的猜想',
    '',
    '（还没有）',
    '',
  ].join('\n');
}

module.exports = {
  name: 'panel-experience',
  description: t('面板经验：给每个组件（或单个面板）一本经验账，写清这块面板怎么用才更好、自我改进时该看什么'),

  /**
   * 状态按工作区隔离：`byPanel` 里是面板 id → 文件名。
   * 面板 id 在不同工作区之间可能撞（都是从 panel- 开头生成的），不隔离就会
   * 把另一个项目的经验绑到这一块面板上 —— 那种错很难看出来，只能一开始就别混。
   */
  storage: { project: ['.ensoul/state/panel-experience.json'] },

  /** 自带一种面板：一本账的架子（看有几本、各自几条、内容是什么） */
  panel: {
    kind: 'panel-experience',
    label: t('面板经验'),
    hint: t('每个组件一本经验账：以前踩过的坑、用户纠正过的地方、定下来的规矩'),
    title: t('面板经验'),
    body: 'messages',
    look: { showChat: false, density: 'compact' },
  },

  setup(api) {
    /** 逻辑路径 → 绝对路径。跟核心存组件做法走同一个 runtimePath，两边一定对得上 */
    const absOf = (rel) => api.dataPath(rel);
    const dirAbs = () => absOf(DIR);
    /** 面板那边读的是同一个逻辑路径（它走 fs.read，按同一套映射解析） */
    const relOf = (file) => DIR + '/' + file;

    let state = loadState(api);
    /** 把两本小账一起落盘 —— **必须整份写**，少写一本就是把另一本抹掉 */
    const persist = () => {
      try {
        api.state.save({ byPanel: state.byPanel, created: state.created, at: Date.now() });
      } catch {
        /* 存不下也不致命：下一轮按组件名再找一遍就行 */
      }
    };
    const bind = (panelId, file) => {
      if (!panelId || !file) return;
      if (state.byPanel[panelId] === file) return;
      state.byPanel[panelId] = file;
      persist();
    };

    const panelOf = (panelId) => {
      try {
        return api.panels().find((p) => p.id === panelId) || null;
      } catch {
        return null;
      }
    };

    /**
     * 这块面板的经验文档是哪个文件（不建）。
     *
     * 三条规矩，顺序不能换：
     *   1. **已经绑过、文件还在** → 用它。组件改名之后靠这一条续上。
     *   2. **有组件声明** → 找同名的（同款共享）。撞上别的组件占着的名字时
     *      挂个短 hash 另开一份 —— 宁可多一份文件，也不能让两个组件写同一本账。
     *   3. **没有组件** → 这份面板独有。
     */
    function resolveFile(panel) {
      const pid = String(panel.id || '');
      const comp = String(panel.component || '').trim();
      const owner = comp ? 'component:' + comp : 'panel:' + pid;
      const bound = state.byPanel[pid];
      if (bound && fs.existsSync(path.join(dirAbs(), bound))) return bound;

      if (comp) {
        const want = safeName(comp) || 'component';
        const plain = want + '.md';
        const hashed = want + '-' + shortHash(comp) + '.md';
        let text = '';
        try {
          text = fs.readFileSync(path.join(dirAbs(), plain), 'utf8');
        } catch {
          // 还没这份文件 → 就用这个名字新建
          bind(pid, plain);
          return plain;
        }
        if (isDocOf(text, owner)) {
          bind(pid, plain);
          return plain;
        }
        // 名字被别的组件占着 → 带 hash 另开一份
        bind(pid, hashed);
        return hashed;
      }

      const own = 'panel-' + (safeName(pid) || shortHash(pid)) + '.md';
      bind(pid, own);
      return own;
    }

    const docPath = (file) => path.join(dirAbs(), file);

    function readDoc(file) {
      try {
        return fs.readFileSync(docPath(file), 'utf8');
      } catch {
        return '';
      }
    }

    /** 数真正的经验行（骨架里的"（还没有）"和标题都不算） */
    function countEntries(text) {
      return String(text || '')
        .split(/\r?\n/)
        .filter((l) => ENTRY_RE.test(l.trim())).length;
    }

    /** 这份面板有没有经验账、几条、在哪个文件（addPrompt / info / list 共用） */
    function statOf(panel) {
      const file = resolveFile(panel);
      const text = readDoc(file);
      return {
        file,
        rel: relOf(file),
        exists: !!text.trim(),
        count: countEntries(text),
        chars: text.length,
        owner: String(panel.component || '').trim(),
        title: String(panel.title || '').trim(),
      };
    }

    /**
     * 把一条经验塞进指定段的末尾。
     *
     * 为什么要认段落而不是一律追加到文件尾：文件尾是「待验证的猜想」，
     * 一律往那儿追等于把规矩降级成猜想。段落找不到（人手动删了标题）就补一个 ——
     * 人改过的文件不该让工具写坏，也不该让工具拒绝干活。
     */
    function insertInto(text, section, line) {
      const title = SECTIONS[section].title;
      const lines = String(text || '').split(/\r?\n/);
      const at = lines.findIndex((l) => l.trim() === '## ' + title);
      if (at < 0) {
        return String(text || '').replace(/\s*$/, '') + `\n\n## ${title}\n\n${line}\n`;
      }
      // 这一段到下一个 `## ` 之前就是它的地盘
      let end = lines.length;
      for (let i = at + 1; i < lines.length; i++) {
        if (/^##\s/.test(lines[i])) {
          end = i;
          break;
        }
      }
      // 往回跳过尾部空行和"（还没有）"占位
      let ins = end;
      while (ins > at + 1 && (lines[ins - 1].trim() === '' || lines[ins - 1].trim() === '（还没有）')) ins--;
      if (ins === at + 1) {
        // 这一段是空的：标题下面直接写
        lines.splice(at + 1, end - at - 1, '', line, '');
      } else {
        lines.splice(ins, 0, line);
      }
      return lines.join('\n');
    }

    /** 落盘：走 api.files.write —— 那条路有留底（file-backup），经验被写坏能回滚 */
    function writeDoc(file, text) {
      api.files.write(relOf(file), text);
      return relOf(file);
    }

    /** 这份账归谁 —— 文档头那行注释认的就是它（有组件按组件，没有按面板） */
    const ownerOf = (panel, st) => (st.owner ? 'component:' + st.owner : 'panel:' + panel.id);

    /**
     * 保证**有组件声明**的面板有一本账（没有就照骨架建一份），返回 stat。
     *
     * 首次启用时会为组件建立一份经验文档。
     *
     * 为什么只建一次、且记在 state 里：用户可能**故意**删掉某一本（这组件不需要经验账）。
     * 只判"文件在不在"的话，删掉下一轮又长回来 —— 那种"删不掉"比没有功能更让人恼火。
     * 所以建过一次就记 `created`，之后再也不替他重建；他哪天想再用，append 一次就回来了。
     */
    function ensureDoc(panel) {
      const st = statOf(panel);
      if (st.exists) return st;
      // 建过一次就记住。用户删掉那本账，是"这组件不需要它"，不是"再来一份"——
      // 只判文件在不在的话，删掉下一轮又长回来，比没有这个功能更让人恼火。
      //
      // 这个记号按**面板 id**记，不按组件名：组件一改名，按名字记的那一份就全对不上，
      // 于是"删掉又长回来"在改名之后立刻重演一次。面板 id 是这块面板一辈子的身份证。
      const key = String(panel.id || '');
      if (state.created[key]) return st;
      writeDoc(st.file, skeleton(st.title || st.file, ownerOf(panel, st), st.owner));
      state.created[key] = Date.now();
      persist();
      return statOf(panel);
    }

    const today = () => {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    };

    const clip = (s, max) => {
      const x = String(s || '').trim().replace(/\r\n/g, '\n');
      return x.length > max ? x.slice(0, max) + '…' : x;
    };

    // ── 工具 ────────────────────────────────────────────────────────────

    api.addTool(
      {
        name: 'panel_experience',
        level: 'write',
        description:
          t('读写「这块面板/这个组件的经验账」—— 以前踩过的坑、用户纠正过的地方、定下来的规矩。')
          + t('行动：info 看有没有、几条；read 读正文；append 追加一条；write 整篇重写；list 看所有组件谁有账。')
          + t('只在两种时候动它：用户让你自我改进，或者你要改这块面板的提示词/规格/每轮注入之前。别没事去读。')
          + t('写进去的必须是**验证过**的，一条一行，格式 `- YYYY-MM-DD · 现象 → 对策`。'),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['info', 'read', 'append', 'write', 'list'], description: t('要做什么') },
            panelId: { type: 'string', description: t('哪块面板（默认就是当前这块）') },
            section: {
              type: 'string',
              enum: Object.keys(SECTIONS),
              description: t('append 落在哪一段：rule 规矩 / pitfall 坑 / guess 猜想（默认 pitfall）'),
            },
            text: { type: 'string', description: t('append / write 的正文。一条一句话，别写猜测；write 是整篇替换') },
          },
          required: ['action'],
        },
      },
      (args, ctx) => {
        const action = String((args && args.action) || 'info');

        if (action === 'list') {
          let files = [];
          try {
            files = fs.readdirSync(dirAbs()).filter((f) => f.endsWith('.md') && !f.startsWith('.'));
          } catch {
            return t('还没有任何经验账（目录还没建出来）：') + DIR;
          }
          if (!files.length) return t('还没有任何经验账。') + t('（目录：') + DIR + '）';
          const rows = files.map((f) => {
            const text = readDoc(f);
            return `· ${f.replace(/\.md$/, '')} —— ${countEntries(text)} 条 / ${text.length} 字`;
          });
          return [t('现在的经验账（都在 ') + DIR + t(' 下）：'), ...rows].join('\n');
        }

        const pid = String((args && args.panelId) || (ctx && ctx.panelId) || '');
        const panel = pid ? panelOf(pid) : null;
        if (!panel) {
          return pid
            ? t('找不到那块面板（{id}）—— 它可能已经被关掉了。', { id: pid })
            : t('不知道是哪块面板。');
        }

        const st = statOf(panel);
        const who = st.owner ? t('组件「{n}」', { n: st.owner }) : t('这块面板');

        if (action === 'info') {
          if (!st.exists) {
            return t('{w}还没有经验账。要用就先 append 记一条 —— 记第一件真正学到的事，别先写提纲。', { w: who })
              + '\n' + t('（第一条会落在 {rel}）', { rel: st.rel });
          }
          return [
            t('{w}的经验账：{rel}', { w: who, rel: st.rel }),
            t('现在 {n} 条 / {c} 字。', { n: st.count, c: st.chars }),
            t('读它：panel_experience({"action":"read"})；加一条：{"action":"append","section":"pitfall","text":"…"}'),
          ].join('\n');
        }

        if (action === 'read') {
          if (!st.exists) return t('{w}还没有经验账 —— 现在没有可读的。', { w: who });
          const text = readDoc(st.file);
          if (text.length > MAX_READ) {
            return (
              text.slice(0, MAX_READ)
              + t('\n\n…（只印了开头，全文 {n} 字。看全用 read_file 读 {rel}）', { n: text.length, rel: st.rel })
            );
          }
          return text;
        }

        if (action === 'append') {
          const section = String((args && args.section) || 'pitfall');
          const key = SECTIONS[section] ? section : 'pitfall';
          const body = clip(args && args.text, MAX_ENTRY);
          if (!body) return t('要写什么？text 是空的。');
          const base = st.exists
            ? readDoc(st.file)
            : skeleton(st.title || st.file, ownerOf(panel, st), st.owner);
          if (base.length > MAX_DOC) {
            return t('这份经验账已经 {n} 字了 —— 先整理一遍（把过时的删掉、把重复的并掉）再追加。', { n: base.length });
          }
          const line = `- ${today()} · ${body.replace(/\s*\n\s*/g, ' ')}`;
          const next = insertInto(base, key, line);
          writeDoc(st.file, next);
          api.refresh();
          return t('已记进「{w}」的{sec}段：{rel}（现在 {n} 条）。', {
            w: who,
            sec: SECTION_LABEL[key],
            rel: st.rel,
            n: countEntries(next),
          });
        }

        if (action === 'write') {
          const body = String((args && args.text) || '').trim();
          if (!body) return t('write 是整篇替换，正文不能是空的（真要清空就直接改那个文件）。');
          if (body.length > MAX_DOC) return t('太长了（{n} 字），经验账不该写成一本手册。', { n: body.length });
          // 机器认的那行注释必须留在头里，不然下一次就认不出这是谁的文件
          const stamp = stampOf(ownerOf(panel, st));
          const next = body.includes(stamp) ? body : stamp + '\n\n' + body;
          writeDoc(st.file, next.replace(/\s*$/, '') + '\n');
          api.refresh();
          return t('「{w}」的经验账已整篇重写：{rel}（{n} 条 / {c} 字）。', {
            w: who,
            rel: st.rel,
            n: countEntries(next),
            c: next.length,
          });
        }

        return t('action 只能是 info / read / append / write / list。');
      },
    );

    // ── 每轮那一句 ──────────────────────────────────────────────────────

    /**
     * 每轮提示仅包含经验文件路径、条目数和适合读取的时机。
     * 理由跟 recall / todo 一样：经验会变，正文进了提示就是每轮重付一次钱，
     * 而绝大多数轮次里它跟这一句要干的事毫无关系。
     *
     * 两种面板的待遇不一样，这是有意的：
     *   · 有组件声明的面板自动创建经验文件，并在每轮提示中引用。
     *   · **没声明的普通面板** → 只有它已经写了账才提一句。没写就一个字不说 ——
     *     每块临时对话都催一遍"你该有个经验账"，那是把噪声当功能。
     */
    api.addPrompt((ctx) => {
      const pid = String((ctx && ctx.panelId) || '');
      if (!pid) return '';
      const panel = panelOf(pid);
      if (!panel) return '';
      const comp = String(panel.component || '').trim();
      let st;
      try {
        st = comp ? ensureDoc(panel) : statOf(panel);
      } catch {
        return '';
      }
      if (!st.exists) return '';
      const who = st.owner ? t('这块组件（{n}）', { n: st.owner }) : t('这块面板');
      if (!st.count) {
        return [
          t('【面板经验】{w}有一本经验账，但还空着：{rel}', { w: who, rel: st.rel }),
          t('里面写了「自我改进的要点」那几条自检、以及三段空位（规矩 / 坑 / 猜想）。**别主动去读、也别说它**。'),
          t('等用户让你自我改进、或者你发现某件事**已经验证过**了（用户纠正过你、某个说法一定跑偏、某个工具该怎么调），才 append 记一条。'),
        ].join('\n');
      }
      return [
        t('【面板经验】{w}有一本经验账：{rel}（{n} 条）。', { w: who, rel: st.rel, n: st.count }),
        t('里面是以前踩过的坑、用户纠正过的地方、定下来的规矩 —— **别主动读，也别主动改它**。'),
        t('只有两种情况去读：用户让你自我改进（"你看看自己该改什么"），或者你要动这块面板的提示词/规格/每轮注入之前。读用 panel_experience({"action":"read"})。'),
      ].join('\n');
    });

    api.log(t('面板经验就绪（{dir}）', { dir: DIR }));
  },
};
