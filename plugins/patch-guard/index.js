/**
 * patch-guard —— 让"批量改文件"回到有护栏的车道，并且拦得住"同一个脚本跑第二遍"。
 *
 * 治的是两个同源的事故（它们叠在一起最伤）：
 *
 *   一、模型要批量改代码时，习惯写个 node 脚本用 fs.writeFileSync 直接改源码。
 *       那条路**绕开了全部护栏** —— file-backup 的留底、tx-guard 的语法撤回、
 *       read-guard 的先读后写、文件租约，一层都吃不到（见 docs/file-write-safety.md：
 *       "旧插件直接用 fs、终端命令、外部编辑器和其他进程不会领取租约"）。
 *       → 这里给一个走 api.files.write 的工具 patch_apply：结构化、可校验、可留底。
 *
 *   二、补丁脚本是**非幂等**的：第一次跑完锚点已经变了，第二次要么抛错（走运），
 *       要么误匹配其他位置并改动无关文件。
 *       → 这里把它变成"系统记得它跑过、也记得它动过谁"的操作。
 *
 * 三件事，一件一环：
 *
 *   1. patch_apply —— 幂等批量编辑。目标已经是"改后"状态就跳过并如实报告；
 *      全部校验通过才动手，要么全成、要么一处不动。写入统一走 api.files.write，
 *      于是它和 edit 站在**同一条**协调器车道上。
 *
 *   2. patch_dry_run —— 只报不写。改之前先看清会改哪几处、哪几处已被应用。
 *
 *   3. 同一条改文件的命令**不要跑第二遍**（onBeforeTool 拦）。
 *
 *      ── 判据一：不看命令长什么样，只看它实际改了什么 ──
 *
 *      危险词能被 base64、变量拼接绕过去；"文件真的变了"绕不过去 —— 那是结果，不是意图。
 *      所以这里两条腿：onBeforeTool 记下跑之前工作区的样子，onAfterTool 再扫一遍，
 *      diff 出这次真正被改动的文件 + 改前改后的哈希。
 *
 *      ── 判据二：文件现在处在哪个状态，决定放不放行 ──
 *
 *      记下的是"某条命令把 A 从 before 改成了 after"。它再来时，看现在的 A：
 *
 *        现在 == before  -> 文件已经回到它当初的输入状态，重跑是一次忠实的重放 -> 放行
 *        现在 == after   -> 文件正是它上次留下的结果。脚本的锚点当初是按 before 写的，
 *                           再跑一次就会在 after 上重新匹配 —— **这正是事故** -> 拦
 *        两个都不是      -> 中间有第三方动过（别的面板、人手动、另一个脚本）,
 *                           再跑就会在陌生基准上匹配 -> 拦
 *
 *      ── 判据三：看过，就不拦 ──
 *
 *      拦的目的是逼人**先看清现状**，而不是永久禁止。所以：如果它上次改过的那些文件
 *      （处在 after 或第三方状态的）在这之后都被 read_file / code_slice 读过一遍，
 *      就放行 —— 看过之后还决定跑，那是知情的选择。这条和 read-guard 是同一个精神。
 *
 *      时间窗：只对"刚跑过"的命令设防（默认 10 分钟，可调）。隔了很久再跑同一条命令
 *      （比如两次 npm install）不该被拦 —— 事故是**紧接着**重放，不是隔天再用一次。
 *
 * 为什么不复用 restart-guard 那套 flatten/unpackScripts：那套是为了认"动进程"，
 * 判据是进程动作 + 品牌词，跟"改文件"无关。这里换判据不是省事，是因为
 * 杀进程和改文件这两件事，能绕过去的方式根本不是同一种。
 *
 * 已知边界：job_start 是**立刻返回**的（活还在后台跑），拿它前后扫描 diff 不出东西，
 * 因此变更检测只覆盖同步的 run_command。
 *
 * 状态：.ensoul/state/patch-guard.json（走 api.state）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** 可调参数（设置面板里能改，助手也能改 —— 见 plugins/plugin-kit） */
const PARAMS = {
  window: {
    label: t('同一条命令多久之内算"刚跑过"（秒）'),
    type: 'number', default: 600, min: 30, max: 86400,
    hint: t('只对这个时间窗内的重复执行设防；隔久了再跑同一条命令（比如两次 npm install）不拦'),
  },
};

/** 一个命令体的指纹：只认"这条命令"，不看它跑了几次 */
const fingerprint = (name, args) => {
  const pick = [args && args.command, args && args.workdir];
  return crypto.createHash('sha1').update(String(name) + '@@' + JSON.stringify(pick || [])).digest('hex').slice(0, 16);
};

const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/** 能起任意命令的工具。job_start 是异步的，见头部说明：不参与记账 */
const SHELL_TOOLS = new Set(['run_command', 'job_start']);
const SYNC_SHELL = new Set(['run_command']);

/** "读过了"的口子 —— 这些工具跑过，就算看过那个文件 */
const READ_TOOLS = new Set(['read_file', 'code_slice']);

/** 扫描时跳过的目录：产物、缓存、依赖 —— 它们天天在变，进来了全是噪音 */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'out', 'build', '.ensoul', '.cache', '.idea', '.vscode',
  'coverage', '.venv', 'venv', '__pycache__', '.next', 'target', 'vendor', 'tmp', 'temp',
  'logs', 'comfyui', '.electron',
]);

/** 值得比对内容的后缀 */
const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '.json', '.css', '.md', '.txt',
  '.html', '.py', '.sh', '.cmd', '.bat', '.yml', '.yaml', '.toml', '.xml', '.svg',
]);

/** 单次快照最多看多少个文件 —— 超了就不扫（宁可漏拦，也不让每条命令都卡住） */
const MAX_FILES = 4000;

/**
 * ── 行尾不参与匹配（和核心 edit 同一套道理）──────────────────────────────
 *
 * 这个仓库的源码是 CRLF，而模型给 find / replace 时几乎总是按 `\n` 写。
 * 原来这里直接 `text.indexOf(find)`：多行 find 永远匹配不到，于是报「锚点不在原位」，
 * 逼着模型改成写脚本硬改 —— 而脚本那条路会绕开全部护栏（见文件头）。
 *
 * 所以匹配这一步两边都压成 `\n` 再比；命中之后回算出**原文**里的起止位置，
 * 替换只动那一段、并按文件自己的行尾落地 —— 文件别处的 CRLF 一个字节都不碰。
 */
const normalizeEol = (text) => String(text).replace(/\r\n/g, '\n');
const detectEol = (text) => {
  const i = text.indexOf('\n');
  return i > 0 && text[i - 1] === '\r' ? '\r\n' : '\n';
};
const adaptEol = (text, eol) => (eol === '\r\n' ? normalizeEol(text).replace(/\n/g, '\r\n') : normalizeEol(text));

/** 归一化文本里的下标 → 原文下标：每跨一个换行，原文多一个 `\r`；行内偏移不变。 */
const realIndexOf = (text, normIdx) => {
  if (normIdx <= 0) return 0;
  const norm = normalizeEol(text);
  if (norm === text) return normIdx;
  const line = norm.slice(0, normIdx).split('\n').length - 1;
  const lastNl = norm.lastIndexOf('\n', normIdx - 1);
  const inLine = normIdx - lastNl - 1;
  let at = 0;
  for (let k = 0; k < line; k++) {
    at = text.indexOf('\n', at) + 1;
    if (at <= 0) return normIdx;
  }
  return at + inLine;
};

/** 出现几次。用 indexOf 数 —— find 里什么字符都可能有 */
const countOf = (text, needle) => {
  if (!needle) return 0;
  let n = 0;
  let at = text.indexOf(needle);
  while (at >= 0) {
    n += 1;
    at = text.indexOf(needle, at + 1);
  }
  return n;
};

module.exports = {
  params: PARAMS,
  name: 'patch-guard',
  description: t('批量改文件走有护栏的车道（patch_apply 幂等编辑），并拦住破坏性脚本的第二次执行'),

  setup(api) {
    const t = api.t || ((s) => s);
    const ROOT = String(api.workspace || '');
    const WINDOW_MS = Math.max(30, Number(api.param('window', 600)) || 600) * 1000;

    // ── 状态 ────────────────────────────────────────────────────────────
    // panels[panelId] = { fp, at, files: { <相对路径>: { before, after } } }
    const load = () => {
      const raw = api.state.load(null) || {};
      return { panels: raw.panels || {}, receipts: raw.receipts || {} };
    };
    const save = (state) => {
      for (const history of [state.panels, state.receipts]) {
        const keys = Object.keys(history);
        for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete history[k];
      }
      return api.state.save(state);
    };

    /** panelId -> Set<相对路径> —— 这次会话里"看过"的文件。故意不落盘：重启后该重新看 */
    const reads = new Map();
    const markRead = (id, rel) => {
      if (!id || !rel) return;
      const set = reads.get(id) || new Set();
      set.add(String(rel).replace(/\\/g, '/'));
      if (set.size > 500) set.delete(set.values().next().value);
      reads.set(id, set);
    };

    /** 工作区内的相对路径 -> 绝对路径；越界返回空串 */
    const inside = (rel) => {
      if (!ROOT) return '';
      const abs = path.resolve(ROOT, String(rel || ''));
      const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
      const r = norm(ROOT.replace(/[\\/]+$/, ''));
      const a = norm(abs);
      return a === r || a.startsWith(r + path.sep) || a.startsWith(r + '/') ? abs : '';
    };

    const readOf = (abs) => {
      try { return fs.readFileSync(abs, 'utf8'); } catch { return null; }
    };

    /** 单个文件多大就不参与比对（超大生成物不该把一次快照拖死） */
    const MAX_FILE_BYTES = 2 * 1024 * 1024;

    /**
     * 内容哈希缓存：rel -> { key: `${mtimeMs}:${size}`, hash }。
     *
     * 每次 shell 命令前后各取一次快照。仅在 mtime 或大小变更后重读文件，
     * 以减少主线程上的同步磁盘读取。
     */
    const hashCache = new Map();

    /**
     * 给工作区拍一张快照：相对路径 -> 内容哈希。
     * 只比内容，不比 mtime —— mtime 会被 checkout、被工具碰一下就变，那样满盘噪声。
     *
     * **异步走**：几千次 stat / 读盘不该占着主进程唯一那条事件循环（主进程一停，
     * 所有窗口一起停）。异步之后这些等待落在 IO 线程池里，界面不受影响。
     */
    const snap = async () => {
      const out = new Map();
      if (!ROOT) return out;
      const walk = async (dir) => {
        if (out.size >= MAX_FILES) return;
        let ents;
        try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (out.size >= MAX_FILES) return;
          if (SKIP_DIRS.has(e.name)) continue;
          const p = path.join(dir, e.name);
          if (e.isDirectory()) { await walk(p); continue; }
          if (!e.isFile()) continue;
          if (!TEXT_EXT.has(path.extname(e.name).toLowerCase())) continue;
          let st;
          try { st = await fs.promises.stat(p); } catch { continue; }
          if (st.size > MAX_FILE_BYTES) continue;
          const rel = path.relative(ROOT, p).replace(/\\/g, '/');
          const key = `${st.mtimeMs}:${st.size}`;
          const hit = hashCache.get(rel);
          if (hit && hit.key === key) { out.set(rel, hit.hash); continue; }
          let text;
          try { text = await fs.promises.readFile(p, 'utf8'); } catch { continue; }
          const hash = sha(text);
          hashCache.set(rel, { key, hash });
          out.set(rel, hash);
        }
      };
      await walk(ROOT);
      return out;
    };

    /** 两张快照之间变了哪些文件 —— 这就是"这条命令实际改了什么" */
    const diff = (before, after) => {
      const changed = new Map();
      for (const [rel, hash] of after) {
        if (before.get(rel) !== hash) changed.set(rel, { before: before.get(rel) || 'missing', after: hash });
      }
      for (const [rel, hash] of before) {
        if (!after.has(rel)) changed.set(rel, { before: hash, after: 'missing' });
      }
      return changed;
    };

    const hashNow = (rel) => {
      const abs = inside(rel);
      const now = abs ? readOf(abs) : null;
      return now === null ? 'missing' : sha(now);
    };

    // ── 一、patch_apply / patch_dry_run ────────────────────────────────

    const planStep = (text, { find, replace, expect }) => {
      if (!find) return { error: t('find 为空，无法定位修改') };
      const normal = normalizeEol(text);
      const matches = countOf(normal, find);
      const replacements = countOf(normal, replace);
      const coveredByReplacement = replace.includes(find) && matches === countOf(replace, find);
      const finish = (next, done) => {
        if (expect && !normalizeEol(next).includes(expect)) return { error: t('改完之后没有出现 expect 里的内容') };
        return { next, done };
      };
      if (replacements === 1 && (matches === 0 || coveredByReplacement)) return finish(text, true);
      if (!matches) return { error: t('找不到 find，且不能唯一确认 replace 在位。请先 read_file 查看当前内容') };
      if (matches > 1) return { error: t('find 出现了 ' + matches + ' 次，改哪一处不确定。请提供唯一的 find') };

      const offset = normal.indexOf(find);
      const start = realIndexOf(text, offset);
      const end = realIndexOf(text, offset + find.length);
      if (normalizeEol(text.slice(start, end)) !== find) return { error: t('定位换算对不上原文') };
      const next = text.slice(0, start) + adaptEol(replace, detectEol(text)) + text.slice(end);
      return finish(next, next === text);
    };

    const runPatch = (args, dry) => {
      const list = Array.isArray(args && args.patches) ? args.patches : [];
      if (!list.length) return t('patches 是空的：一次至少要发一条 { path, find, replace }');
      if (list.length > 40) return t('一次最多 40 条 —— 再多请分批，好定位是哪儿改坏的');

      const files = new Map();
      const bad = [];
      const skips = [];
      let realRoot;
      try { realRoot = fs.realpathSync.native(ROOT); }
      catch { return t('没有可用的工作区目录'); }
      for (const raw of list) {
        const given = String(raw?.path || '').trim();
        const abs = inside(given);
        if (!given || !abs) {
          bad.push([given || '（空路径）', t('路径为空或跑到工作区外面了')]);
          continue;
        }
        let full;
        try { full = fs.realpathSync.native(abs); }
        catch {
          bad.push([given, t('文件不存在或读不出来 —— 新建文件请用 write_file')]);
          continue;
        }
        const relative = path.relative(realRoot, full);
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
          bad.push([given, t('目标文件不在工作区内')]);
          continue;
        }
        const rel = relative.replace(/\\/g, '/');
        const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
        let plan = files.get(key);
        if (!plan) {
          plan = { rel, full, steps: [], changed: 0 };
          files.set(key, plan);
        }
        plan.steps.push({
          find: normalizeEol(raw?.find ?? ''),
          replace: normalizeEol(raw?.replace ?? ''),
          expect: normalizeEol(raw?.expect ?? ''),
        });
      }

      const state = load();
      for (const [key, plan] of files) {
        const original = readOf(plan.full);
        if (original === null) {
          bad.push([plan.rel, t('文件不存在或读不出来 —— 新建文件请用 write_file')]);
          continue;
        }
        plan.before = sha(original);
        plan.next = original;
        plan.signature = sha(JSON.stringify([key, plan.steps]));
        const receipt = state.receipts[plan.signature];

        // 有些中间态会在同一计划里被消耗，删除也没有 replace 可查。核对完整版本才能识别重放。
        if (receipt?.after === plan.before) {
          skips.push([plan.rel, t('文件与已应用补丁的结果一致')]);
          continue;
        }
        if (receipt && receipt.before !== plan.before) {
          if (plan.steps.every((step) => planStep(original, step).done)) {
            skips.push([plan.rel, t('文件有后续编辑，补丁目标仍符合预期')]);
            continue;
          }
          bad.push([plan.rel, t('文件在这组补丁执行后又变过。请先 read_file，再按现状调整补丁')]);
          continue;
        }
        for (const step of plan.steps) {
          const result = planStep(plan.next, step);
          if (result.error) {
            bad.push([plan.rel, result.error]);
            break;
          }
          plan.next = result.next;
          if (result.done) skips.push([plan.rel, t('这处已符合补丁结果')]);
          else plan.changed += 1;
        }
      }

      const lines = [];
      if (skips.length) {
        lines.push(t('### 已经应用过（跳过）'));
        for (const [rel, note] of skips) lines.push('- ' + rel + ' — ' + note);
      }
      if (bad.length) {
        lines.unshift(t('**这批补丁没有执行：有条目未通过校验。**'), '');
        for (const [rel, reason] of bad) lines.push('- ' + rel + ' — ' + reason);
        return lines.join('\n');
      }

      const plans = [...files.values()];
      const work = plans.filter((plan) => sha(plan.next) !== plan.before);
      if (dry) {
        lines.unshift(t('**dry-run：将有 ' + work.length + ' 个文件被改（没有写入）。**'), '');
        for (const plan of work) lines.push('- ' + plan.rel + ' — ' + t('将替换 ' + plan.changed + ' 处'));
        return lines.join('\n');
      }
      if (!work.length) {
        lines.unshift(t('**这批补丁没有任何文件被改动。**'), '');
        return lines.join('\n');
      }

      if (typeof api.files.writeBatch === 'function') {
        api.files.writeBatch(plans.map(({ rel, next, before }) => ({ path: rel, text: next, expected: before })));
      } else {
        if (plans.length > 1) return t('批量提交需要更新后的主进程，请重启后再试。');
        const [plan] = work;
        if (sha(readOf(plan.full) ?? '') !== plan.before) return t('文件在补丁生成后已变化，补丁没有执行。');
        api.files.write(plan.rel, plan.next);
      }

      for (const plan of work) {
        delete state.receipts[plan.signature];
        state.receipts[plan.signature] = { before: plan.before, after: sha(plan.next) };
      }
      if (!save(state)) lines.push(t('本次补丁已经提交，但无法保存应用记录。重发前请先用 patch_dry_run 核对。'));
      lines.unshift(t('**已改 ' + work.length + ' 个文件。**'), '');
      for (const plan of work) lines.push('- 已改：' + plan.rel);
      return lines.join('\n');
    };

    api.addTool(
      {
        name: 'patch_apply', kits: ['dev'],
        description:
          t('批量改文件：一次发一组补丁，逐条校验后**要么全改、要么一处不动**，写入走和 edit 同一条护栏车道（有留底、有语法校验、有先读后写）。')
          + t('每条 { path, find, replace }：find 是要替换掉的原文（原样、含缩进），replace 是换成什么（空串=删掉这段）。')
          + t('同一文件的补丁按顺序执行。能确认已应用的补丁会跳过，并报告校验结果。')
          + t('找不到唯一锚点、又不能确认补丁已经应用时，整批补丁不会写入。')
          + t('要用它取代"写个 node 脚本 fs.writeFileSync 批量改源码"—— 脚本那条路绕开了留底、语法校验和先读后写。')
          + t('改之前想先看清会改哪几处，用 patch_dry_run。'),
        parameters: {
          type: 'object',
          properties: {
            patches: {
              type: 'array',
              description: t('要改的几处，每处一条'),
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string', description: t('相对工作区的文件路径') },
                  find: { type: 'string', description: t('要被替换掉的原文，必须原样且全局唯一') },
                  replace: { type: 'string', description: t('换成什么；空串表示删掉这一段') },
                  expect: { type: 'string', description: t('可选：改完之后文件里应该出现这段内容，用来防改错地方') },
                },
                required: ['path', 'find'],
              },
            },
          },
          required: ['patches'],
        },
        level: 'write',
      },
      (args) => runPatch(args, false),
    );

    api.addTool(
      {
        name: 'patch_dry_run', kits: ['dev'],
        description:
          t('只检查不写：把这组补丁逐条验一遍，报出哪几个文件会被改、哪几处已经应用过了、哪几处锚点对不上。')
          + t('参数和 patch_apply 一模一样。改重要文件之前先跑它。'),
        parameters: {
          type: 'object',
          properties: {
            patches: { type: 'array', description: t('要试算的补丁，同 patch_apply'), items: { type: 'object' } },
          },
          required: ['patches'],
        },
        level: 'read',
      },
      (args) => runPatch(args, true),
    );

    // ── 二、同一条改文件的命令，不要跑第二遍 ──────────────────────────

    /** panelId -> { fp, before: Map } —— 命令跑之前的快照，跑完就消费掉 */
    const pending = new Map();

    api.onBeforeTool(async (call) => {
      if (!call || !SYNC_SHELL.has(call.name) || !call.args) return;
      const cmd = String(call.args.command || '');
      if (!cmd) return;

      const id = (call.ctx && call.ctx.panelId) || '';
      if (!id) return;
      const fp = fingerprint(call.name, call.args);
      const state = load();
      const prev = state.panels[id];

      if (prev && prev.fp === fp && prev.files && Date.now() - Number(prev.at || 0) < WINDOW_MS) {
        const set = reads.get(id) || new Set();
        const unresolved = [];
        const unread = [];
        for (const rel of Object.keys(prev.files)) {
          const rec = prev.files[rel] || {};
          const now = hashNow(rel);
          if (now === rec.before) continue; // 回到它当初的输入状态 —— 重跑是忠实的重放
          unresolved.push(rel);
          if (!set.has(rel)) unread.push(rel);
        }

        if (unresolved.length && unread.length) {
          prev.at = Number(prev.at) || Date.now();
          save(state);
          const shown = unread.slice(0, 6);
          const out = [
            t('**没有执行：这条命令刚刚跑过一次，而它上次改过的文件还是它留下的样子。**'),
            t('脚本的锚点是按**改之前**的内容写的。再跑一遍，它会在**改之后**的内容上重新匹配 ——'),
            t('匹配不到就无事发生，匹配到别处就删掉本不该动的代码。这就是重复执行会误删的来路。'),
            '',
            t('它上次改过、这次还没看过的文件：'),
          ];
          for (const f of shown) out.push('  · ' + f);
          if (unread.length > shown.length) out.push('  · ……还有 ' + (unread.length - shown.length) + ' 个');
          out.push('');
          out.push(t('要往下走，选一条：'));
          out.push(t('1. 先用 read_file 看清这些文件现在是什么样。**看过之后这条命令就能跑** —— 拦的是"没看就重放"，不是"不许重跑"。'));
          out.push(t('2. 真要改，把补丁内容按**现状**重写（find 改了就是一条新命令，不受这条管）。'));
          out.push(t('3. 批量改代码改用 **patch_apply**：它幂等，重复应用只会报"已经应用过"然后跳过。'));
          return out.join('\n');
        }
      }

      // 记账：记下"跑之前" —— 跑完在 onAfterTool 里 diff
      pending.set(id, { fp: fp, before: await snap() });
      if (pending.size > 64) pending.delete(pending.keys().next().value);
    });

    api.onAfterTool(async (done) => {
      if (!done) return;
      const id = (done.ctx && done.ctx.panelId) || '';

      // 看过文件就记一笔 —— 上面那条"看过就放行"靠它
      if (READ_TOOLS.has(done.name) && done.args && done.args.path) markRead(id, done.args.path);

      if (!done.name || !SYNC_SHELL.has(done.name) || !id) return;
      const held = pending.get(id);
      if (!held) return;
      pending.delete(id);

      let changed;
      try { changed = diff(held.before, await snap()); } catch { return; }
      if (!changed.size) return; // 这条命令什么都没改 —— 不留记账，第二次也不拦

      const files = {};
      for (const [rel, rec] of changed) files[rel] = { before: rec.before, after: rec.after };
      const state = load();
      state.panels[id] = { fp: held.fp, at: Date.now(), files: files };
      save(state);
    });

    // ── 三、让规矩一开始就在场 ────────────────────────────────────────
    // 不靠"犯错后被拦"：新建的每一块面板，提示里本身就带着这条。
    api.addPrompt(() => [
      t('【改文件】'),
      t('· 改工作区源码一律用 edit / write_file / patch_apply。别写 node 脚本用 fs.writeFileSync 批量改 —— 那条路绕开了留底、语法校验和先读后写。'),
      t('· 确实需要脚本做批量替换时，脚本只输出 diff 或 dry-run 结果，真正的写入回到 edit / patch_apply。'),
      t('· 同一个改文件的脚本**不要紧接着跑第二遍**：第一遍之后锚点已经变了，第二遍会删到别处。要先看清文件现状，再决定怎么改。'),
    ].join('\n'));

    api.log('patch-guard 就绪（幂等批量编辑 + 重复执行拦截）');
  },
};
