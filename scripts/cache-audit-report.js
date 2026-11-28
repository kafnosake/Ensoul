#!/usr/bin/env node
/*
 * 缓存账本报告 —— 读 `%APPDATA%/ensoul/cache-audit.jsonl`，按「轮」汇总命中率与断点。
 *
 * 为什么要这个脚本：命中率掉了的时候，界面只告诉你"这一轮怎么贵了"。
 * 真正要知道的是三件事：**从哪一轮开始坏的、断在 system/tools/messages 哪一段、
 * 白读了多少**。这三件都在 jsonl 里，但要一眼看出来得有人把它按轮拼起来。
 *
 * 用法：
 *   node scripts/cache-audit-report.js                 # 今天
 *   node scripts/cache-audit-report.js --days 3        # 最近三天
 *   node scripts/cache-audit-report.js --file D:\x.jsonl
 *   node scripts/cache-audit-report.js --turn panel-xxx@m3k   # 只看某一轮
 *   node scripts/cache-audit-report.js --all           # 全部历史
 *
 * 两种格式都认（2026-11-13 前后）：
 *   · 新：每行 `kind:'round'` 就是这次请求的**增量**，带 `turn`；
 *   · 旧：每行是"这一轮到此为止的**累计值**"，没有 `turn` —— 这里按相邻差换算成增量，
 *         并且在标题上标出来，免得拿两种口径混着比。
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const file =
  argOf('--file') ||
  path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'ensoul', 'cache-audit.jsonl');

const now = Date.now();
const days = Number(argOf('--days', '0')) || 0;
const since = args.includes('--all') ? 0 : days > 0 ? now - days * 86400_000 : startOfToday();
const onlyTurn = argOf('--turn');

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

if (!fs.existsSync(file)) {
  console.error(`找不到审计文件：${file}`);
  console.error('（重启 ensoul 并让它跑过一轮对话之后才会有；路径可用 --file 指定）');
  process.exit(1);
}

const fmt = (n) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n)}`;
const pct = (n) => `${(n * 100).toFixed(1)}%`;
const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });

/* ── 读 + 归一化 ───────────────────────────────────────────────── */

const rows = [];
/** 新格式的轮末汇总行（kind:'turn'）—— 用来交叉验"逐次请求相加 == 整轮汇总" */
const turnLines = new Map();
let legacy = 0;
const lines = fs.readFileSync(file, 'utf8').split('\n');
for (const raw of lines) {
  if (!raw.trim()) continue;
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    continue;
  }
  if (r.kind === 'turn') {
    if (Number(r.at) >= since && (!onlyTurn || r.turn === onlyTurn)) turnLines.set(r.turn, r);
    continue;
  }
  if (r.kind !== 'round') continue;
  if (Number(r.at) < since) continue;
  if (!r.turn) legacy += 1;
  rows.push(r);
}

/*
 * 旧格式换算：没有 `turn` 的行走"这一轮累计值"，相邻差才是这次请求的增量；
 * 累计值跌回去（新的一轮开始）就把那行整笔算。
 */
const perCall = [];
const prev = new Map();
for (const r of rows) {
  const key = r.turn || `legacy:${r.panel}`;
  if (r.turn) {
    perCall.push({ ...r, key });
    continue;
  }
  const p = prev.get(key);
  const prompt = p && r.prompt >= p.prompt ? r.prompt - p.prompt : r.prompt;
  const hit = p && r.hit >= p.hit ? r.hit - p.hit : r.hit;
  prev.set(key, { prompt: r.prompt, hit: r.hit });
  if (prompt < 2000) continue;
  perCall.push({ ...r, key, prompt, hit, miss: prompt - hit, hitRate: hit / prompt });
}

if (!perCall.length) {
  console.log(`这段时间（${new Date(since).toLocaleString('zh-CN')} 起）没有请求记录。`);
  process.exit(0);
}

/* ── 按轮汇总 ──────────────────────────────────────────────────── */

const turns = new Map();
for (const r of perCall) {
  const key = onlyTurn && r.key !== onlyTurn ? null : r.key;
  if (!key) continue;
  let acc = turns.get(key);
  if (!acc) {
    acc = { key, panel: r.panel, at: [], prompt: 0, hit: 0, out: 0, reqs: 0, breaks: [], turns: new Set() };
    turns.set(key, acc);
  }
  acc.at.push(Number(r.at));
  acc.prompt += Number(r.prompt) || 0;
  acc.hit += Number(r.hit) || 0;
  acc.out += Number(r.out) || 0;
  acc.reqs += 1;
  if (r.break) acc.breaks.push({ seg: r.break.at, detail: r.break.detail, tailTokens: r.break.tailTokens, at: Number(r.at), req: acc.reqs, hitRate: r.hitRate });
}

const list = [...turns.values()].sort((a, b) => Math.min(...a.at) - Math.min(...b.at));

console.log(`文件：${file}`);
console.log(`口径：${legacy ? '新（增量）+ 旧（已换算）' : '新（逐次请求增量）'} · 时间范围 ${new Date(since).toLocaleString('zh-CN')} 起`);
console.log('');

const pad = (s, n) => String(s).padEnd(n);
console.log(pad('开始', 9), pad('面板', 22), pad('请求', 4), pad('prompt', 8), pad('命中率', 7), pad('断点', 4), pad('白读', 8), '轮次');
console.log('─'.repeat(92));

let allPrompt = 0;
let allHit = 0;
let allBreaks = 0;
let allBroken = 0;
const broken = [];

for (const t of list) {
  const rate = t.prompt > 0 ? t.hit / t.prompt : 0;
  const brokenTok = t.breaks.reduce((n, b) => n + (Number(b.tailTokens) || 0), 0);
  allPrompt += t.prompt;
  allHit += t.hit;
  allBreaks += t.breaks.length;
  allBroken += brokenTok;
  console.log(
    pad(clock(Math.min(...t.at)), 9),
    pad(t.panel, 22),
    pad(t.reqs, 4),
    pad(fmt(t.prompt), 8),
    pad(pct(rate), 7),
    pad(t.breaks.length || '', 4),
    pad(t.breaks.length ? fmt(brokenTok) : '', 8),
    // 旧格式没有轮次编号，是按面板归并的（一块面板里混了多轮），标签要写清楚
    t.key.includes('@') ? t.key.split('@')[1] : t.key.startsWith('legacy:') ? '（旧格式/面板）' : t.key,
  );
  if (t.breaks.length) broken.push(t);
}

console.log('─'.repeat(92));
const overall = allPrompt > 0 ? allHit / allPrompt : 0;
console.log(
  pad('合计', 9),
  pad(`${list.length} 轮`, 22),
  pad(perCall.length, 4),
  pad(fmt(allPrompt), 8),
  pad(pct(overall), 7),
  pad(allBreaks || '', 4),
  pad(allBreaks ? fmt(allBroken) : '', 8),
);

/* ── 断点明细：坏在哪一段，一眼定位 ───────────────────────────── */

if (broken.length) {
  console.log('');
  console.log(`有断点的轮次（${broken.length} 轮）—— 稳态应当是 0 行：`);
  for (const t of broken) {
    console.log('');
    console.log(`· ${t.panel}  ${t.key}   ${t.reqs} 次请求 / 命中率 ${pct(t.prompt ? t.hit / t.prompt : 0)}`);
    for (const b of t.breaks) {
      console.log(`    #${b.req} ${clock(b.at)}  断在 ${pad(b.seg || '?', 9)} ${b.detail || ''}`);
      console.log(`       白读 ≈ ${fmt(Number(b.tailTokens) || 0)} token（这一段之后整段历史按全价重读）`);
    }
  }
  console.log('');
  console.log('排查提示：');
  console.log('  · tools    → 有代码改了声明面（本协议 I1；查 tool-surface.ts / wirePlanOf）');
  console.log('  · system   → 系统提示里混进了会变的东西（I3；查 buildSystemPrompt 的入参）');
  console.log('  · messages → 历史中段被改写/截断（I2；查投影、摘图、tool 配对修复、压缩水位）');
  console.log('详见 docs/cache-prefix-protocol.md');
} else if (legacy) {
  console.log('');
  console.log('这段时间的记录都是**旧格式**（没有断点归因字段）—— 不能据此下"纪律守住了"的结论。');
  console.log('重启 ensoul、让它跑过一轮新对话之后，新格式的行里会带 break / turn，那时才验得出来。');
} else {
  console.log('');
  console.log('✓ 这段时间没有断点 —— 前缀纪律守住了。');
}

/* ── 与轮末汇总行交叉验（只有新格式才有 kind:'turn'） ───────────── */

if (turnLines.size) {
  console.log('');
  console.log("轮末汇总行交叉验（逐次请求相加 vs kind:'turn' 那一行）：");
  let bad = 0;
  for (const t of list) {
    const tl = turnLines.get(t.key);
    if (!tl) continue;
    const same =
      Math.abs(Number(tl.prompt) - t.prompt) < 1
      && Math.abs(Number(tl.hit) - t.hit) < 1
      && Math.abs(Number(tl.out ?? 0) - t.out) < 1
      && Number(tl.reqs) === t.reqs;
    if (!same) {
      bad += 1;
      console.log(`  ✗ ${t.key}: 逐次 ${t.reqs} 请求 / ${fmt(t.prompt)} / 命中 ${fmt(t.hit)} ≠ 汇总 ${tl.reqs} / ${fmt(tl.prompt)} / ${fmt(tl.hit)}`);
    }
  }
  console.log(bad ? `  ${bad} 轮对不上 —— 守卫/审计有 bug，或者那一轮没走完进程就被重启了` : '  ✓ 全部一致');
}

/* ── 便于脚本化取用的退出码：有断点就非 0 ─────────────────────── */

process.exitCode = allBreaks > 0 ? 2 : 0;
