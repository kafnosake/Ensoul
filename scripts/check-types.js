/**
 * 渲染层类型门禁 —— 「改完不看类型就出货」这件事的闸门。
 *
 * 为什么要有它：build:main 本来就是 tsc，**主进程一直有这道关**；只有渲染层没有 ——
 * build:renderer 走 vite，esbuild 只剥类型、不看类型。于是 groupOf(t: number) 里
 * 一句 t('更早')（形参把 import 进来的 t() 挡住了）能一路溜到用户面前：
 * 产物里翻成 U0(s){…s("更早")}，跑起来才报 "s is not a function"，
 * 当场炸掉**所有** chat 面板。tsc 抓这个错是零误报的（TS2349 数字不可调用）。
 *
 * ── 为什么是棘轮，不是一刀切 ─────────────────────────────────────────
 * 存量还挂着一批类型错误（记账见 scripts/type-baseline.json）。直接挂死会挡住今天的
 * 构建，于是一个都不修 —— 那是反效果。棘轮只咬**新增**：存量记账放着，谁新添一笔当场变红。
 * 存量清掉一点，就 --update 收紧一点，直到归零。名字缺失或误调用始终拦截。
 *
 * 跑法：
 *   node scripts/check-types.js            # 检查新增类型错误与运行时错误（Vite 构建也走这条）
 *   node scripts/check-types.js --update   # 清完存量，把基线收紧到现在
 *   node scripts/check-types.js --all      # 一条都不许有（基线归零后用它）
 */

const { spawnSync } = require('child_process');
const { randomUUID } = require('node:crypto');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(__dirname, 'type-baseline.json');
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const typeCacheDir = path.join(ROOT, 'node_modules', '.cache', 'ensoul');

const args = process.argv.slice(2);
const update = args.includes('--update');
const strict = args.includes('--all');
const runtimeOnly = args.includes('--runtime-only');
const runtimeErrorCodes = new Set(['TS2304', 'TS2552', 'TS2349']);

function compilerOutput(result) {
  return (result.stdout || '') + (result.stderr || '');
}

function compileTypes() {
  const compile = (flags = []) => spawnSync(process.execPath,
    [TSC, '-p', 'tsconfig.json', '--noEmit', '--pretty', 'false', ...flags], { cwd: ROOT, encoding: 'utf8' });
  const saved = path.join(typeCacheDir, 'renderer-types.tsbuildinfo');
  // tsbuildinfo 中的路径相对于缓存所在目录。每次用自己的文件，写完再发布，避免并行读取半写文件。
  const staged = path.join(typeCacheDir, randomUUID() + '.tsbuildinfo');
  try {
    fs.mkdirSync(typeCacheDir, { recursive: true });
    let loaded = true;
    try {
      fs.copyFileSync(saved, staged);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      loaded = false;
    }
    const flags = ['--incremental', '--tsBuildInfoFile', staged];
    let result = compile(flags);
    if (loaded && result.status > 0 && !/error TS\d+:/.test(compilerOutput(result))) {
      // 损坏的缓存可能让编译器退出且没有 TypeScript 诊断，重新完整检查。
      fs.unlinkSync(staged);
      result = compile(flags);
    }
    if (!/^error TS5033:/m.test(compilerOutput(result))) {
      if (result.status !== null && !result.error) {
        try { fs.renameSync(staged, saved); } catch { /* 缓存发布失败不改变本次检查结果 */ }
      }
      return result;
    }
  } catch {
    // 缓存目录不可用时仍执行类型检查。
  } finally {
    try { fs.unlinkSync(staged); } catch { /* 临时文件已发布或未生成 */ }
  }
  return compile();
}

/**
 * 错误按「文件|错误码」分桶计数 —— **不拿行号做键**：行号随编辑天天漂，
 * 拿它当键会让棘轮天天误报，误报几次就没人看了。
 */
function run() {
  if (!fs.existsSync(TSC)) {
    console.error('找不到 typescript —— 先 npm install');
    process.exit(2);
  }
  const r = compileTypes();
  const out = compilerOutput(r);
  if (r.error || r.signal || r.status === null) {
    console.error('类型检查器没有正常结束：', r.error?.message || r.signal || '没有退出状态');
    process.exit(2);
  }
  const buckets = new Map();
  const items = [];
  for (const raw of out.split(/\r?\n/)) {
    const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(raw.trim());
    if (!m) continue;
    const file = m[1].replace(/\\/g, '/');
    const key = file + '|' + m[4];
    buckets.set(key, (buckets.get(key) || 0) + 1);
    items.push({ file, line: Number(m[2]), code: m[4], msg: m[5], key });
  }
  const globalError = out.split(/\r?\n/).some(line => /^\s*error TS\d+:/.test(line));
  if (globalError || (r.status !== 0 && items.length === 0)) {
    console.error(out.trim() || '类型检查器执行失败，退出码 ' + r.status);
    process.exit(2);
  }
  return { buckets, items };
}

const { buckets, items } = run();

// 开发服务器保留原有启动检查，常规的类型问题由打包时的基线门禁处理。
if (runtimeOnly) {
  const errors = items.filter(({ code }) => runtimeErrorCodes.has(code));
  for (const { file, line, code, msg } of errors.slice(0, 20)) {
    console.error(`${file}(${line}): error ${code}: ${msg}`);
  }
  process.exit(errors.length ? 1 : 0);
}

function writeBaseline(obj) {
  const sorted = {};
  for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
  fs.writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
}

if (update) {
  const obj = {};
  for (const [k, n] of buckets) obj[k] = n;
  writeBaseline(obj);
  console.log('基线已收紧：' + Object.keys(obj).length + ' 笔记账，共 ' + items.length + ' 个错误');
  process.exit(0);
}

let base = {};
try {
  base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
} catch {
  base = {};
}

const regressions = [];
const debts = [];
let stored = 0;

for (const [key, n] of buckets) {
  const code = key.slice(key.lastIndexOf('|') + 1);
  const allowed = strict || runtimeErrorCodes.has(code) ? 0 : base[key] || 0;
  stored += Math.min(n, allowed);
  if (n > allowed) regressions.push({ key, n, allowed, over: n - allowed });
  else if (n < allowed) debts.push({ key, n, allowed });
}

// 基线里记着、这次一个都没有了 = 已经修好，可以收紧
const cleared = [];
for (const key of Object.keys(base)) {
  if (!buckets.has(key)) cleared.push({ key, allowed: base[key] });
}

if (regressions.length) {
  console.log('');
  console.log('── 类型门禁：拦下 ' + regressions.length + ' 处错误 ──');
  for (const r of regressions) {
    const [file, code] = r.key.split('|');
    console.log('  ' + code + '  ' + file + '   （允许 ' + r.allowed + ' → 现在 ' + r.n + '）');
  }
  const shown = new Set(regressions.map((r) => r.key));
  const detail = items.filter((it) => shown.has(it.key));
  console.log('');
  console.log('  原文：');
  for (const d of detail.slice(0, 25)) {
    console.log('    ' + d.file + '(' + d.line + '): ' + d.code + ': ' + d.msg.slice(0, 160));
  }
  if (detail.length > 25) console.log('    ……还有 ' + (detail.length - 25) + ' 条');
  console.log('');
  console.log('  请修复以上错误。确认普通类型报错可暂留时，可以用');
  console.log('  node scripts/check-types.js --update 重新记账。');
  console.log('');
  process.exit(1);
}

console.log('类型门禁：通过（存量记账 ' + stored + ' 条，没有新增）');
if (cleared.length) {
  console.log('  ↓ 这些桶已经清空，可以 --update 收紧基线：');
  for (const c of cleared.slice(0, 20)) console.log('    ' + c.key.split('|')[1] + '  ' + c.key.split('|')[0]);
}
if (debts.length) {
  console.log('  ↓ 这些桶变少了，可以 --update 收紧：');
  for (const d of debts.slice(0, 20)) console.log('    ' + d.key.split('|')[1] + '  ' + d.key.split('|')[0] + '  ' + d.allowed + ' → ' + d.n);
}
process.exit(0);
