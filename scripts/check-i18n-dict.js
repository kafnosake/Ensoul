#!/usr/bin/env node
/*
 * 词典自检：`core.en.ts` / `i18n.prompts.ts` 这两张表还站得住吗？
 *
 *   node scripts/check-i18n-dict.js
 *
 * ── 它修的是哪几种 bug ──────────────────────────────────────────────
 *
 * 1. **死条目**：中文原文在源码里一句都找不到了，条目却还躺在词典里。
 *    它们不生效、也不报错 —— 于是"英文侧缺词"这件事被它们盖住（你以为翻过了）。
 *    更坏的是语义反错版会留在里面当参考：本次就有一条「英文模式下仍要求输出简体中文」
 *    的死条目，谁 grep 到它照着抄，语言就被锁死了。
 *
 * 2. **单位被换**：`¥` 译成 `$`。计费面板上这是钱，换一个符号等于改了数额的含义。
 *    这条规则机械可查：中文有 `¥` / `元` 而译文里出现 `$` 就是错。
 *
 * 3. **命令名被翻**：`/工具` 译成 `/tools`。斜杠命令的 id 是从代码里注册的
 *    （`plugins/slash-kit/index.js` 的 `{ id: '工具' }`），译了就指向不存在的命令。
 *
 * 4. **占位符对不上**：中文有 `{n}` 而译文没有（或反过来）。
 *    `t()` 只替换译文里能对上的 key，对不上就留着字面 `{n}` 给用户看。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DICTS = [
  path.join(ROOT, 'src', 'shared', 'locales', 'core.en.ts'),
  path.join(ROOT, 'src', 'shared', 'i18n.prompts.ts'),
];
/** 源码里可能调用 t() 的地方 */
const SOURCES = [
  path.join(ROOT, 'src', 'main'),
  path.join(ROOT, 'src', 'renderer'),
  path.join(ROOT, 'src', 'shared'),
  path.join(ROOT, 'plugins'),
];
const SKIP_DIR = new Set(['node_modules', '__pycache__', '.git', 'dist']);

/** 把词典文件解析成 [{ key, value, line }] —— 只认"一行一个条目"的写法（这两张表就是这么写的） */
function parseDict(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  lines.forEach((line, i) => {
    const m = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/.exec(line);
    if (!m) return;
    const unesc = (s) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    out.push({ key: unesc(m[1]), rawKey: m[1], value: unesc(m[2]), line: i + 1 });
  });
  return out;
}

/** 源码里所有"像不像了一句提示词"的字符串都收进来（t() 的实参不一定直接写字面量） */
function collectSourceText() {
  const chunks = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIR.has(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(e.name)) {
        try {
          chunks.push({ file: path.relative(ROOT, full), text: fs.readFileSync(full, 'utf8') });
        } catch {
          /* 读不动就跳过 */
        }
      }
    }
  };
  for (const d of SOURCES) walk(d);
  return chunks;
}

const dicts = DICTS.filter((f) => fs.existsSync(f)).map((f) => ({ file: path.relative(ROOT, f), entries: parseDict(f) }));
const sources = collectSourceText();
const allSourceText = sources.map((s) => s.text).join('\n');

/**
 * 归一化：`t()` 查表前会把真换行变成字面 `\n`（见 i18n.ts），这里同步。
 *
 * 路径中的反斜杠也要归一化。示例路径 `C:\Example` 可以通过转义写成
 * `'C:\\Example'`，也可以通过原样字符串表达。
 * 三处落成文本后的反斜杠个数各不相同。第一版没做这一步，20 条"死条目"里
 * 有一大半其实是**转义差异**造成的假阳性 —— 这类检查器一旦开始误报，
 * 人就会训练自己忽略它，那比没有更坏。
 */
const normKey = (s) => (s.includes('\n') ? s.replace(/\n/g, '\\n') : s);
/** 比对用：换行、反斜杠、引号转义、连续空白都压成一个标准形 */
const loose = (s) =>
  normKey(s)
    .replace(/\\\\/g, '\\') // 文件里写 \\、源码里写 \\ —— 先压成一层
    .replace(/\\"/g, '"') // 词典里的 \" 与源码里的 " 是同一个引号
    .replace(/\\/g, '') // 剩下的一律去掉：路径分隔符的个数在两边永远对不齐，而它对"是不是同一句话"没有意义
    .replace(/\s+/g, ' ')
    .trim();

const looseSource = loose(allSourceText);
/** 判断"这句中文原文还在不在源码里"：字面命中算在；压平反斜杠与空白后再命中一次 */
const aliveInSource = (key) =>
  allSourceText.includes(normKey(key)) || allSourceText.includes(key) || looseSource.includes(loose(key));

const problems = [];
const push = (kind, file, line, msg) => problems.push({ kind, file, line, msg });

let total = 0;
let dead = 0;
for (const d of dicts) {
  for (const e of d.entries) {
    total += 1;
    // 只对中文原文做"还在不在"的判断（英文原文的条目不管）
    if (!/[\u4e00-\u9fa5]/.test(e.key)) continue;
    if (!aliveInSource(e.key)) {
      dead += 1;
      push('死条目', d.file, e.line, `源码里已找不到这句中文原文：${e.key.slice(0, 40)}`);
    }
  }
}

/* ── 单位被换 ─────────────────────────────────────────────────────── */
for (const d of dicts) {
  for (const e of d.entries) {
    const zhMoney = /[¥￥]|\d+\s*元/.test(e.key);
    const enMoney = /\$\d|\$\{/.test(e.value) || /:\s*\$/.test(e.value);
    if (zhMoney && enMoney) {
      push('单位被换', d.file, e.line, `中文用 ¥/元，译文写成 $：${e.key.slice(0, 30)} → ${e.value.slice(0, 40)}`);
    }
  }
}

/* ── 命令名被翻 ───────────────────────────────────────────────────── */
/*
 * **必须用真实的命令 id 当判据**，不能拿「中文里出现了 `/xxx`」去猜。
 * 第一版就是那么猜的，结果把"命中/未命中"、"深色/浅色"、"读取/写入"这类
 * 中文里正常的分隔斜杠全当成命令，一次报 23 条假阳性 —— 那种检查器等于没有，
 * 还会训练人忽略它的输出。
 *
 * 命令 id 的真源在插件里（`plugins/slash-kit/index.js` 的 `{ id: '工具' }`，
 * 其它插件各 autoaddCommand）。这里把源码里 `addCommand({ id: 'x' })` 的 id 收起来，
 * 只查"中文提到了某个**已知**命令 id、而译文里那个 `/id` 不见了"。
 */
const commandIds = new Set();
for (const s of sources) {
  for (const m of s.text.matchAll(/addCommand\(\s*\{[^}]{0,200}?\bid:\s*'([A-Za-z\u4e00-\u9fa5][\w\u4e00-\u9fa5-]{0,15})'/g)) {
    commandIds.add(m[1]);
  }
}
for (const d of dicts) {
  for (const e of d.entries) {
    for (const id of commandIds) {
      const token = '/' + id;
      if (!e.key.includes(token)) continue;
      // 译文里既没有 /id，也没有 id 本身 —— 说明它被译成了别的词
      if (!e.value.includes(token) && !e.value.includes(id)) {
        push('命令名被翻', d.file, e.line, `/${id} 在译文里消失了：${e.value.slice(0, 60)}`);
        break;
      }
    }
  }
}

/* ── 占位符对不上 ─────────────────────────────────────────────────── */
const ph = (s) => new Set([...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]));
for (const d of dicts) {
  for (const e of d.entries) {
    const a = ph(e.key);
    const b = ph(e.value);
    const lost = [...a].filter((x) => !b.has(x));
    if (lost.length) {
      push('占位符丢失', d.file, e.line, `译文少了 {${lost.join('},{')}}：${e.value.slice(0, 60)}`);
    }
  }
}

/* ── 输出 ─────────────────────────────────────────────────────────── */
const byKind = new Map();
for (const p of problems) {
  if (!byKind.has(p.kind)) byKind.set(p.kind, []);
  byKind.get(p.kind).push(p);
}

console.log(`扫了 ${dicts.length} 张词典 / ${total} 条 / 源码 ${sources.length} 个文件`);
console.log('');
if (!problems.length) {
  console.log('✓ 没有死条目、没有单位被换、没有命令名被翻、占位符都对得上。');
} else {
  for (const [kind, list] of byKind) {
    console.log(`── ${kind}：${list.length} 条`);
    for (const p of list.slice(0, 12)) console.log(`   ${p.file}:${p.line}  ${p.msg}`);
    if (list.length > 12) console.log(`   …还有 ${list.length - 12} 条`);
    console.log('');
  }
  console.log(`合计 ${problems.length} 处。死条目 ${dead} 条不影响运行，但会盖住"其实没翻"这件事。`);
  process.exitCode = 1;
}
