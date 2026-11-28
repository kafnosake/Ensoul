/**
 * secret-guard —— 别把密钥喂给模型。
 *
 * 为什么要有它：密钥进了上下文就是三份泄漏 —— 发给上游提供方、写进会话历史、
 * 跟着对话被压缩进摘要。核心只做了「模型清单脱敏」那一层（providers.ts），
 * 聊天正文和工具结果这一路是敞着的：`run_command` 里 echo 一下环境变量、
 * `read_file` 读一眼 .env —— 全都不拦。
 *
 * 这里做两件事，都不改用户的文件一个字节：
 *
 *   1. **过滤工具结果**（onAfterTool）：结果交给模型之前把认得出的凭据换成
 *      `sk-****abcd`。模型仍然知道"这里有个密钥"，但拿不到它。
 *   2. **写文件前只看不改**（onBeforeWrite）：发现内容里有凭据就记一笔，
 *      让状态条上的数字涨起来 —— 但不替用户改写文件（那是他自己的东西）。
 *
 * 刻意**不动**文件编辑那几个工具的结果（edit / write_file / patch）：
 * 它们是拿内容做锚点的 —— 模型读到的正文就是下一条 edit 的 old_string，
 * 改了正文，edit 就永远对不上，模型会在"读了→改不动→再读→还是改不动"里转圈。
 * 那几个工具里发现凭据时，改成在结果后面追一句警告 —— 拦不住泄漏，但至少不许它转述出去。
 *
 * `read_file` 分两种情况：
 *   · 普通源码 —— 跟 edit 一样只追警告，因为读完马上就要拿它当锚点去改；
 *   · 凭据类文件（.env / credentials.json / *.pem / providers.json …）——
 *     **直接打码**。核心本来就不许模型自动改这些文件（agent.ts 的 looksLikeSecret），
 *     不存在"打码之后 edit 对不上"的死循环，而这条路恰恰是最容易读到真钥匙的那条。
 */

/** 认得出的凭据形状。宁可漏认，不许错认 —— 误伤会把正常内容改得看不懂。 */
const PATTERNS = [
  // OpenAI / DeepSeek / Moonshot 一类：sk- 开头。要求后面混着大写或数字，
  // 附加条件用于排除全小写的同前缀文件名。
  { re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, ok: (s) => /[A-Z]/.test(s) || /[0-9]/.test(s) },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, ok: () => true },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, ok: () => true },
  { re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, ok: () => true },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, ok: () => true },
  { re: /\bASIA[0-9A-Z]{16}\b/g, ok: () => true },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, ok: () => true },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, ok: () => true },
  { re: /\blin_api_[A-Za-z0-9]{20,}\b/g, ok: () => true },
  // Bearer / Basic 后面的那一串：只有后面够长、像样才认。
  // ok 用来挡掉 `# Basic ============...`（Ghidra 的注释分隔线踩过）：
  // 纯标点/纯重复字符不算凭据，真令牌一定是字母数字混的。
  {
    re: /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{24,})/g,
    ok: (s) => /[A-Za-z]/.test(s) && /[0-9]/.test(s) && !/^(.)\1+$/.test(s),
    keep: 1,
  },
  // 显式赋值：key = "xxx" / token: 'xxx' —— 只在值够长时认
  {
    re: /\b(api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd)\b\s*[:=]\s*["']([^"']{16,})["']/gi,
    ok: () => true,
    secret: 2,
  },
];

/** 这几个工具的正文是**拿来做锚点的**，一个字都不许改（见文件头）。 */
const ANCHOR_TOOLS = new Set(['read_file', 'edit', 'write_file', 'patch_apply', 'patch_dry_run', 'apply_patch']);

/**
 * 凭据类文件：read_file 读**这几个**的时候正文照打码（唯一的锚点豁免例外）。
 *
 * 判定和核心 agent.ts 的 looksLikeSecret 保持一致 —— 那边管"不许自动改"，
 * 这边管"读了要打码"，两处对不上的话会出现"允许读全文、却又不许改"的缝。
 * 源码文件（.ts/.js/.md …）一律不算：里面写 `secret` 是写代码，不是存钥匙。
 */
function looksLikeSecretPath(p) {
  const s = String(p || '').toLowerCase().replace(/\\/g, '/');
  if (/\.(ts|tsx|js|jsx|mjs|cjs|md|css|scss|less|html|vue|svelte)$/.test(s)) return false;
  if (/\.json$/.test(s)) return /(^|\/)(keys?|mcp|credentials?|secrets?|providers?)\.json$/.test(s);
  return /credential|provider|secret|\btoken|apikey|api_key|\.env(\b|$)|mcp\.json|keys?\.json|\.pem$|\.key$|id_rsa|id_ed25519/.test(s);
}

/** 留头留尾：前 3 后 4，够人认出是哪一把，又不够拿去用 */
function mask(secret) {
  const s = String(secret || '');
  if (s.length <= 10) return '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

/**
 * 把一段文本里的凭据换掉。返回 { text, hits }。
 *
 * 每条 pattern 的 `keep` 说明"第几个捕获组要保留"（Bearer 那个词本身、
 * `api_key =` 那个键名都要留着，只换值），其余照常替换。
 */
function scrub(text) {
  let out = String(text ?? '');
  const hits = [];
  for (const p of PATTERNS) {
    out = out.replace(p.re, (...m) => {
      const whole = m[0];
      const groups = m.slice(1, -2);
      if (p.secret && groups.length >= p.secret) {
        const secret = groups[p.secret - 1];
        if (!p.ok(secret)) return whole;
        hits.push(secret);
        /*
         * 只把那个 secret 原地换掉，前后的字一个不动 ——
         * 从前用 lastIndexOf + slice(0, pos) 会把尾巴整段丢掉
         * （`api_key = "xxx"` 打完成 `api_key = "sk-****abcd`，闭合引号没了）。
         */
        const at = whole.indexOf(secret);
        const cut = at >= 0 ? at : whole.length - secret.length;
        return whole.slice(0, cut) + mask(secret) + whole.slice(cut + secret.length);
      }
      if (!p.ok(whole)) return whole;
      hits.push(whole);
      return mask(whole);
    });
  }
  return { text: out, hits };
}

module.exports = {
  name: 'secret-guard',
  description: t('工具结果里认得出的密钥与令牌在交给模型之前打码；写文件时只记录不改写'),

  setup(api) {
    /** 这一路认出来过几处、各自在哪个工具里 —— 只放内存，不落盘（别把密钥的痕迹存下来） */
    let total = 0;
    const byTool = new Map();
    let lastAt = 0;

    const note = (tool, count, kind) => {
      if (!count) return;
      total += count;
      const key = kind === 'warn' ? `${tool}（只警告未打码）` : tool;
      byTool.set(key, (byTool.get(key) || 0) + count);
      lastAt = Date.now();
      api.log(`secret-guard：${tool} 里认出 ${count} 处凭据${kind === 'warn' ? '，只记警告未打码' : '，已打码'}`);
    };

    api.onAfterTool((done) => {
      if (!done || typeof done.result !== 'string' || !done.result) return;
      const res = scrub(done.result);
      if (!res.hits.length) return;

      const isSecretRead =
        done.name === 'read_file' && looksLikeSecretPath(done.args && done.args.path);
      const willMask = !ANCHOR_TOOLS.has(done.name) || isSecretRead;
      note(done.name, res.hits.length, willMask ? 'mask' : 'warn');

      if (ANCHOR_TOOLS.has(done.name)) {
        /*
         * read_file 读凭据类文件 = 唯一该打码的锚点工具。
         * 那几个文件核心本来就不许自动改，模型就算想 edit 也会被挡回去，
         * 不存在"打码导致锚点对不上"的死循环；而这条路最容易读到真钥匙。
         */
        if (isSecretRead) return res.text;
        /*
         * 其余锚点工具不能改正文（模型拿它当锚点）。但也不能一声不响 ——
         * 追一句警告，让它知道手里这份东西里带着凭据，别转述、别贴进文件。
         */
        return [
          done.result,
          '',
          t('（secret-guard：上面这份内容里有 {n} 处看起来是密钥/令牌。别把它原样写进任何文件、也别在回复里复述 —— 要用就引用变量名。）', { n: res.hits.length }),
        ].join('\n');
      }
      return res.text;
    });

    /*
     * 写前钩子：真的接住参数（签名是 `(rel, next)`，见 agent.ts 的 write_file / applyEdit）。
     *
     * 从前这里写成 `() => undefined` —— 注释承诺"记一笔"，代码一个数都不记，
     * 于是这个钩子等于不存在（2026-11 发现并补上）。
     *
     * 只记不改：那是用户自己的文件，密钥可能本来就该在 .env 里；
     * 插件替他动手改，等于替他改了仓库内容。这里只让状态条的账对得上。
     */
    api.onBeforeWrite((rel, next) => {
      if (typeof next !== 'string' || !next) return;
      const res = scrub(next);
      if (!res.hits.length) return;
      // 只留文件名，别把整条路径塞进悬停（长路径会把 title 撑成一行乱码）
      const short = String(rel || '?').replace(/\\/g, '/').split('/').pop() || '?';
      note('写入 ' + short, res.hits.length);
    });

    api.addStatusItem({
      id: 'secret-guard',
      /**
       * 光一个数字对不上号 —— 用户看到「已挡 1 处」会翻遍会话去找那 1 处在哪，
       * 而它其实是**跨面板、跨对话累计**的（重启才归零）。悬停把明细摆出来，
       * 至少让人知道这数字从哪来。`title` 是 StatusItem 的原生字段。
       */
      text: () => (total ? `🔒 认出 ${total} 处凭据` : ''),
      title: () => {
        if (!total) return t('这一轮运行期间还没在工具结果里认出过凭据。');
        const lines = [t('这一整个运行期间累计认出 {n} 处（跨面板、跨对话，重启才归零）：', { n: total })];
        // 按次数从多到少排
        const rows = [...byTool.entries()].sort((a, b) => b[1] - a[1]);
        for (const [tool, count] of rows.slice(0, 8)) lines.push(`· ${tool} ×${count}`);
        if (rows.length > 8) lines.push(t('……另有 {n} 个来源', { n: rows.length - 8 }));
        if (lastAt) lines.push('', t('最近一次：{t}', { t: new Date(lastAt).toLocaleTimeString() }));
        lines.push(
          '',
          t('带「只警告未打码」的那些是 edit / write_file / patch 的结果：正文不能改（模型拿它当锚点），只追了一句警告。'),
          t('它只看工具结果（run_command / read_file …），不看你在输入框里敲的草稿。'),
        );
        return lines.join('\n');
      },
    });

    api.addTool(
      {
        name: 'secret_scan',
        level: 'read',
        description: t('扫一遍工作区里像密钥/令牌的字符串，报出文件与行号（不打印密钥本身）。收尾前自查、或者怀疑哪个文件写进了凭据时用它。'),
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: t('只扫这个子目录（相对工作区）。不传就扫整个工作区') },
            limit: { type: 'number', description: t('最多报多少条，默认 30') },
          },
        },
      },
      async (args) => {
        const fs = require('fs');
        const path = require('path');
        const root = api.workspace;
        if (!root) return '还没选工作区，没得扫。';
        const base = path.resolve(root, String(args?.path || '.'));
        const cap = Math.max(1, Math.min(200, Number(args?.limit) || 30));
        const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', '.electron', '__pycache__']);
        const MAX_BYTES = 2 * 1024 * 1024;
        const found = [];
        const walk = (dir) => {
          if (found.length >= cap) return;
          let entries = [];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const e of entries) {
            if (found.length >= cap) return;
            if (SKIP.has(e.name)) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              walk(full);
              continue;
            }
            let st;
            try {
              st = fs.statSync(full);
            } catch {
              continue;
            }
            if (!st.isFile() || st.size > MAX_BYTES) continue;
            let text;
            try {
              text = fs.readFileSync(full, 'utf8');
            } catch {
              continue;
            }
            if (text.indexOf('sk-') < 0 && !/[A-Za-z0-9_]{20,}/.test(text)) continue;
            const res = scrub(text);
            if (!res.hits.length) continue;
            /* 只报位置，不回显密钥 —— 这份报告本身会进上下文 */
            const lines = text.split('\n');
            for (let i = 0; i < lines.length; i += 1) {
              if (scrub(lines[i]).hits.length) {
                found.push(`${path.relative(root, full)}:${i + 1}  ${lines[i].trim().slice(0, 80).replace(/[A-Za-z0-9_-]{12,}/g, '***')}`);
                if (found.length >= cap) break;
              }
            }
          }
        };
        walk(base);
        if (!found.length) return t('扫完了：没找到像密钥/令牌的东西。');
        return [t('扫到 {n} 处（只报位置，密钥本身没回显）：', { n: found.length }), '', ...found].join('\n');
      },
    );

    api.log('secret-guard 就位：工具结果里的凭据交给模型之前打码');
  },
};
