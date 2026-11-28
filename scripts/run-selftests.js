#!/usr/bin/env node
/*
 * 把 scripts/ 下所有自检脚本**真的跑一遍**，报一张实况表。
 *
 *   node scripts/run-selftests.js                 # 全跑
 *   node scripts/run-selftests.js --only chat     # 只跑名字含 chat 的
 *   node scripts/run-selftests.js --skip chat     # 跳过名字含 chat 的
 *   node scripts/run-selftests.js --timeout 30000 # 全局超时
 *   node scripts/run-selftests.js --no-slow       # 跳过慢于 SLOW_MS 的那几个（提交前求快）
 *   node scripts/run-selftests.js --fail-fast     # 第一个红的就停
 *   node scripts/run-selftests.js --json out.json # 另存一份机器可读结果
 *
 * ── 为什么要这个 ────────────────────────────────────────────────────
 *
 * 仓库里有 40 多个 test-*.js / check-*.js。它们存在很久了，但**没有任何东西在跑它们**
 * （`package.json` 的 verify 只串了其中五六条）。于是"哪些已经腐化了"没人知道 ——
 * 一个跑不动的测试脚本比没有测试更坏：它看起来像是覆盖了。
 *
 * 这份脚本只做一件事：跑，记退出码与耗时，把红的挑出来。它不修任何东西。
 *
 * 退出码：全绿 0；有红 1（可以串进 CI / verify 当门禁）。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { testProfileEnv } = require('./isolated-test-profile.cjs');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');

const args = process.argv.slice(2);
const has = (n) => args.includes(n);
const argOf = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const only = argOf('--only', '');
const skip = argOf('--skip', '');
const TIMEOUT = Number(argOf('--timeout', '')) || 60000;
const SLOW_MS = Number(argOf('--slow-ms', '')) || 20000;
const noSlow = has('--no-slow');
const failFast = has('--fail-fast');
const jsonPath = argOf('--json', '');

/** 跑得慢、需要单独放宽的那几个（名字 → 毫秒）。--timeout 只当默认值。 */
const TIMEOUT_OVERRIDES = {
  // 需要更长时间预算的布局或界面测试。
  'test-workspace-snapshots.js': 180000,
  'test-settings-dialog.js': 120000,
  'test-chat-renderer.js': 120000,
};

/*
 * 发现 test-* 和 check-* 脚本，并显式加入核心运行时自检。
 * 所以这里显式点名，不靠改文件名（改名会打断别的引用，也没必要）。
 */
const EXTRA_SELFTESTS = ['selftest.js'];

/*
 * 要跑哪些：test-*.js 与 check-*.js。
 * **排除自己**（跑自己会递归）。
 */
const allFiles = fs
  .readdirSync(SCRIPTS)
  .filter((f) => /^(test|check)-.*\.(js|cjs)$/.test(f))
  .filter((f) => !f.startsWith('run-selftests'))
  .concat(EXTRA_SELFTESTS.filter((f) => fs.existsSync(path.join(SCRIPTS, f))))
  .sort();

/*
 * 谁算"慢脚本"（--no-slow 要跳过谁、汇总里要点名谁）：
 * 硬编码名单会过期 —— 今天 30 秒的，重构之后可能 3 秒；今天 2 秒的，加个大样本就变成 40 秒。
 * 所以**以上一次实跑记录的耗时为准**（落盘在 .ensoul/tmp/selftest-timings.json），
 * 第一次跑（还没记录）才退到 TIMEOUT_OVERRIDES 的静态线索。
 */
const TIMINGS_FILE = path.join(ROOT, '.ensoul', 'tmp', 'selftest-timings.json');

function loadTimings() {
  try {
    const data = JSON.parse(fs.readFileSync(TIMINGS_FILE, 'utf8'));
    return data && typeof data === 'object' && data.loops ? data.loops : {};
  } catch {
    return {};
  }
}

const lastTimings = loadTimings();
const KNOWN_SLOW = new Set(allFiles.filter((file) => (
  Object.hasOwn(lastTimings, file)
    ? Number(lastTimings[file]) > SLOW_MS
    : Object.hasOwn(TIMEOUT_OVERRIDES, file)
)));

const files = allFiles
  .filter((f) => (only ? f.includes(only) : true))
  .filter((f) => (skip ? !f.includes(skip) : true))
  .filter((f) => (noSlow ? !KNOWN_SLOW.has(f) : true));

if (!files.length) {
  console.error('没有匹配的自检脚本，门禁未执行。请检查筛选条件。');
  process.exit(1);
}

/** 读取 TAP 最后一份汇总。Windows 子进程的行尾可能是 CRLF。 */
function tapStats(out) {
  const lines = [...out.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm)];
  const start = lines.findLastIndex(([, key]) => key === 'tests');
  if (start < 0) return null;
  const stats = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const [, key, count] of lines.slice(start)) stats[key] = Number(count);
  return stats;
}

function coverageNote(stats) {
  if (!stats) return '（非 TAP，只看退出码）';
  const parts = [`${stats.pass}/${stats.tests} 项通过`];
  if (stats.skipped) parts.push(`跳过 ${stats.skipped} 项`);
  if (stats.todo) parts.push(`待办 ${stats.todo} 项`);
  return parts.join('，');
}

function skipNote(out, stats) {
  const reason = /^\s*ok [^\r\n]* # SKIP(?: +([^\r\n]+))?/m.exec(out)?.[1]?.trim();
  const summary = stats.todo ? coverageNote(stats) : `${stats.skipped}/${stats.tests} 项跳过`;
  return reason ? `${summary}（${reason}）` : summary;
}

/**
 * 老式自检（`scripts/selftest.js` 那种）自己打的统计：结尾一行 `84/87 通过`。
 * 不认它就只能说"（非 TAP，只看退出码）"—— 而它明明有 87 条断言，白白浪费信息。
 */
function plainStats(out) {
  const m = /(\d+)\/(\d+)\s*通过/.exec(out);
  if (!m) return null;
  const pass = Number(m[1]);
  const tests = Number(m[2]);
  return { pass, tests, fail: tests - pass };
}

/** 失败时抓最有信息量的那一行（一行结论用） */
function noteOf(out) {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  return (
    lines.find((l) => /^not ok /.test(l))
    /* 老式自检输出的失败行是 `FAIL  断言名 — 细节`。 */
    || lines.find((l) => /^FAIL\b/.test(l))
    || lines.find((l) => /(❌|✗|RENDER_ERROR)/.test(l))
    || lines.find((l) => /(Error|error:|TypeError|ReferenceError|Cannot find)/.test(l))
    || lines[lines.length - 1]
    || ''
  ).slice(0, 150);
}

const rows = [];
let reds = 0;
function runScript(file, timeout) {
  let profile;
  try {
    const parent = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(parent, 'ensoul-selftest-profile-'));
    profile = { parent, dir };
    profile.identity = fs.lstatSync(dir);
    const workspace = path.join(dir, 'workspace');
    const temporary = path.join(dir, 'tmp');
    fs.mkdirSync(workspace);
    fs.mkdirSync(temporary);
    const env = {
      ...process.env,
      ...testProfileEnv(dir),
      ENSOUL_WORKSPACE: workspace,
      TEMP: temporary,
      TMP: temporary,
      TMPDIR: temporary,
    };
    // node:test 的父进程环境会让直接运行的子脚本输出 IPC 数据，而非 TAP。
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [path.join(SCRIPTS, file)], {
      cwd: ROOT, env, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    });
    return { result, profile };
  } catch (error) {
    return { result: { error, status: null }, profile };
  }
}

function finishProfile(profile, retain, out) {
  if (!profile) return {};
  const { dir, parent, identity } = profile;
  try {
    const current = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!current) {
      return retain ? { profile: dir, profileError: '诊断目录已不存在' } : {};
    }
    if (!identity || !current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino
        || current.birthtimeMs !== identity.birthtimeMs || path.dirname(fs.realpathSync(dir)) !== parent) {
      throw new Error('临时目录身份已变化，未操作此目录');
    }
    if (retain) {
      fs.writeFileSync(path.join(dir, 'selftest.log'), out, { encoding: 'utf8', flag: 'wx' });
      return { profile: dir };
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
    return {};
  } catch (error) {
    return { profile: dir, profileError: error.message };
  }
}

for (const f of files) {
  const timeout = TIMEOUT_OVERRIDES[f] || TIMEOUT;
  const started = Date.now();
  const { result: r, profile } = runScript(f, timeout);
  const ms = Date.now() - started;
  const out = String(r.stdout || '') + String(r.stderr || '') + (r.error ? '\n' + (r.error.stack || r.error) : '');
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  const stats = tapStats(out) || plainStats(out);
  const code = r.status === null ? -1 : r.status;

  let verdict;
  if (timedOut) verdict = '超时';
  else if (r.error && !timedOut) verdict = '跑不动';
  else if (code !== 0) verdict = '失败';
  else if (stats?.fail > 0 || stats?.cancelled > 0) verdict = '失败';
  else if (stats?.tests === 0) verdict = '未执行';
  else if (stats?.pass === 0 && stats.skipped + stats.todo === stats.tests) verdict = '跳过';
  else verdict = '通过';

  let note;
  if (verdict === '通过') note = coverageNote(stats);
  else if (verdict === '跳过') note = skipNote(out, stats);
  else if (verdict === '未执行') note = 'TAP 未运行任何用例';
  else if (timedOut) note = `超过 ${Math.round(timeout / 1000)}s 被杀 —— 要么真慢、要么卡住`;
  else note = noteOf(out);

  const retain = verdict !== '通过' && verdict !== '跳过';
  const saved = finishProfile(profile, retain, out);
  rows.push({ f, verdict, ms, code, timeout, note, stats, out, ...saved });
  if (retain) reds += 1;

  const symbol = verdict === '通过' ? '✓' : verdict === '跳过' ? '–' : '✗';
  console.log(`${symbol} ${f.padEnd(34)} ${String(ms).padStart(6)}ms  ${verdict}${note ? '  ' + note : ''}`);
  if (saved.profile) {
    const detail = saved.profileError ? `（${saved.profileError}）` : '（原始输出见 selftest.log）';
    console.log(`  ${retain ? '诊断临时目录' : '临时目录清理失败'} ${saved.profile}${detail}`);
  }

  if (failFast && reds > 0) {
    console.log(`\n--fail-fast：第一个红的就停（还剩 ${files.length - rows.length} 个没跑）`);
    break;
  }
}

const by = (v) => rows.filter((r) => r.verdict === v);
const passRows = by('通过');
const skippedRows = by('跳过');
const emptyRows = by('未执行');
const failRows = by('失败');
const timeoutRows = by('超时');
const errorRows = by('跑不动');
const slow = rows.filter((r) => r.ms > SLOW_MS);

console.log('');
console.log('─'.repeat(96));
console.log(
  `共 ${rows.length} 个脚本：通过 ${passRows.length} / 跳过 ${skippedRows.length} / 失败 ${failRows.length} / 未执行 ${emptyRows.length} / 超时 ${timeoutRows.length} / 跑不动 ${errorRows.length}`,
);
if (slow.length) {
  console.log(`慢于 ${Math.round(SLOW_MS / 1000)} 秒的 ${slow.length} 个：${slow.map((r) => `${r.f}(${Math.round(r.ms / 1000)}s)`).join('、')}`);
}
const bad = [...failRows, ...emptyRows, ...timeoutRows, ...errorRows];
if (bad.length) {
  console.log('');
  console.log('红的清单（这些要么修、要么从清单里拿掉 —— 留着就是"看起来覆盖了"）：');
  for (const r of bad) console.log(`  ✗ ${r.f}  ${r.verdict}  exit=${r.code}  ${r.note}`);
  /*
   * **把红项的原样输出落一份**（2026-11-21 加）。
   *
   * 为什么：摘要里只有一行（`not ok 5 - …`），而"串行下红、单跑却绿"这类问题
   * 恰恰需要看**完整**输出才知道是哪条断言、期望值差多少。上次因此多跑了整轮。
   * 只落红项（绿的不写），文件名固定，方便直接 read_file 看。
   */
  const detailFile = path.join(ROOT, '.ensoul', 'tmp', 'selftest-failures.txt');
  try {
    fs.mkdirSync(path.dirname(detailFile), { recursive: true });
    const chunks = bad.map((r) => {
      const head = `===== ${r.f}  ${r.verdict}  exit=${r.code}  ${Math.round(r.ms / 1000)}s =====`;
      // 每份最多留 4000 字：够看清断言差异，又不至于几千行
      return `${head}\n${String(r.out || '').slice(0, 4000)}`;
    });
    fs.writeFileSync(detailFile, chunks.join('\n\n'), 'utf8');
    console.log(`\n红项的完整输出在 ${path.relative(ROOT, detailFile)}（${bad.length} 份）`);
  } catch (e) {
    console.log(`（红项输出落盘失败：${e && e.message}）`);
  }
}
console.log('');
if (bad.length) console.log('有自检失败。');
else if (!passRows.length) console.log('所选脚本均已跳过，本次没有执行测试。');
else {
  const skipped = rows.reduce((sum, row) => sum + (row.stats?.skipped || 0), 0);
  console.log(skipped ? `✓ 已执行的自检通过，跳过 ${skipped} 项。` : '✓ 全部通过。');
}

if (jsonPath) {
  const out = path.join(ROOT, jsonPath);
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), total: rows.length, reds: bad.length, rows }, null, 2));
  console.log(`机器可读结果已写到 ${out}`);
}

/* 把这一轮的耗时记下来，下次 --no-slow 就按**真实耗时**判定谁是慢脚本，不靠硬编码名单 */
try {
  const loops = { ...lastTimings };
  for (const r of rows) {
    if (r.verdict !== '跳过' && r.verdict !== '未执行') loops[r.f] = r.ms;
  }
  fs.mkdirSync(path.dirname(TIMINGS_FILE), { recursive: true });
  fs.writeFileSync(TIMINGS_FILE, JSON.stringify({ at: new Date().toISOString(), slowMs: SLOW_MS, loops }, null, 2));
} catch {
  /* 记不下就算了，只是下一次少一点先验，不该让门禁本身失败 */
}

process.exitCode = bad.length ? 1 : 0;
