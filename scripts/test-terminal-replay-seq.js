#!/usr/bin/env node
/*
 * 终端「回放快照 + 实时增量」序号自检。
 *
 *   node scripts/test-terminal-replay-seq.js
 *   node scripts/test-terminal-replay-seq.js --delay 400     # 换一个"回执晚到"的延时
 *   node scripts/test-terminal-replay-seq.js --no-pty        # 只跑纯逻辑那一段
 *
 * 为什么要有这一条：界面重开一个**正在输出**的终端时，增量和快照是两路并行的。
 * 原来增量到了就 term.write()、回执到了就 clear() + 重放 —— 回执到达之前那几段增量
 * 被清屏抹掉（**丢最后一行**）；改成先重放再补写，快照结尾那段又被写第二遍
 * （**重复快照最后一行**）。两条都错，中间没有"差不多对"的地方。
 *
 * 分两段验：
 *   ① 纯逻辑（src/renderer/panel/terminalReplay.ts）：闸的 decide / settle / 暂存。
 *      用**可控延时**模拟"回执晚到"——延时期间塞进来的增量只能被攒着，
 *      回执一到就按 `seqAt` 划线，只补写比它大的。
 *   ② 真主进程（src/main/terminal.ts + 真 node-pty + 真 pwsh）：起一个真会话跑
 *      持续输出的命令，在输出中途重新取一次快照，验证
 *        · 增量广播的 `seq` 严格递增、回执的 `seqAt` 与快照同一刻读出；
 *        · 端到端回放后：每个 TICK 恰好出现一次（**不重复**），最后一行在（**不丢**）。
 *
 * 断电级判据：只认"屏幕上的 TICK n 每行一次、最后一行在"这两条 —— 不比对转义序列细节
 * （PowerShell 版本不同，光标控制码本来就不一样）。
 */

'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const has = (n) => args.includes(n);
const argOf = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
/** 回执"晚到"多久 —— 这段期间到达的增量会落在回执之前 */
const DELAY = Math.max(0, Number(argOf('--delay', '')) || 260);
const NO_PTY = has('--no-pty');

/** 把一份 TS 连同它的依赖现编成 CJS —— 不要求先 build 过 */
function loadTs(rel, extraExports) {
  const file = path.join(ROOT, rel);
  const out = esbuild.buildSync({
    stdin: {
      contents: `export * from ${JSON.stringify('./' + path.basename(rel).replace(/\.tsx?$/, ''))};${extraExports || ''}`,
      resolveDir: path.dirname(file),
      sourcefile: 'selftest-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    write: false,
    logLevel: 'silent',
    /* 原生模块与 electron 不能打包，留成 require */
    external: ['node-pty', 'sharp', 'electron'],
  });
  const mod = { exports: {} };
  const fn = new Function('module', 'exports', 'require', '__filename', out.outputFiles[0].text);
  fn(mod, mod.exports, createRequire(file), file);
  return mod.exports;
}

const ascii = (s) => String(s ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(['ok', name]);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures += 1;
    results.push(['FAIL', name]);
    console.log(`  ✗ ${name}\n      ${String((e && e.message) || e)}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    results.push(['ok', name]);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures += 1;
    results.push(['FAIL', name]);
    console.log(`  ✗ ${name}\n      ${String((e && e.message) || e)}`);
  }
}

/** 建一条闸 + 记录它往"屏幕"上写了什么 */
function harness() {
  const writes = [];
  const gate = createReplayGate((s) => writes.push(s));
  return { gate, writes, screen: () => ascii(writes.join('')) };
}

/* ══ ① 纯逻辑：闸的划线 ══════════════════════════════════════════════ */

let createReplayGate;
let decide;

function part1() {
  console.log('① 纯逻辑 —— terminalReplay.ts 的暂存与补写判定');
  const R = loadTs('src/renderer/panel/terminalReplay.ts');
  createReplayGate = R.createReplayGate;
  decide = R.decide;
  assert.equal(typeof createReplayGate, 'function', 'terminalReplay.ts 没导出 createReplayGate');
  assert.equal(typeof decide, 'function', 'terminalReplay.ts 没导出 decide');

  check('decide：快照未到时一律 buffer（不许写进屏幕）', () => {
    assert.equal(decide(false, 3, 2, 111, 111), 'buffer');
    assert.equal(decide(false, undefined, undefined, 111, 111), 'buffer');
  });

  check('decide：快照已到 —— seq <= seqAt 丢掉，seq > seqAt 补写', () => {
    assert.equal(decide(true, 2, 2, 111, 111), 'drop');
    assert.equal(decide(true, 1, 2, 111, 111), 'drop');
    assert.equal(decide(true, 3, 2, 111, 111), 'write');
  });

  check('decide：旧实例迟到的增量整条丢掉（重开前那份的尾巴不许补进新屏幕）', () => {
    assert.equal(decide(false, 5, 0, 100, 200), 'drop');
    assert.equal(decide(true, 9, 4, 100, 200), 'drop');
  });

  check('decide：两边都没号（老主进程降级）时选"不丢"', () => {
    assert.equal(decide(true, undefined, 4, 111, 111), 'write');
    assert.equal(decide(true, 5, undefined, 111, 111), 'write');
  });

  check('闸：回执到达前的增量攒着，settle 后只补写比 seqAt 大的', () => {
    const { gate, writes, screen } = harness();
    gate.push({ data: 'C1\n', seq: 1, instanceAt: 111 }); // 已在快照里
    gate.push({ data: 'C2\n', seq: 2, instanceAt: 111 }); // 已在快照里
    gate.push({ data: 'C3\n', seq: 3, instanceAt: 111 }); // 快照之后才到
    assert.equal(gate.pending(), 3, '三段都该先攒着');
    assert.equal(writes.length, 0, '快照没到，一个字都不该往屏幕写');
    gate.settle({ text: 'SNAP1\nSNAP2\n', seqAt: 2, instanceAt: 111 });
    assert.equal(writes[0], '\x1b[2J\x1b[H', '先擦屏');
    assert.equal(writes[1], 'SNAP1\nSNAP2\n', '再写快照');
    assert.equal(writes.length, 3, '只该补写一段：C3');
    gate.push({ data: 'C4\n', seq: 4, instanceAt: 111 });
    assert.deepEqual(writes.slice(2), ['C3\n', 'C4\n']);
    assert.equal(screen(), 'SNAP1\nSNAP2\nC3\nC4\n');
  });

  check('闸：settle 是幂等的入口 —— 再 settle 一次不会把上次的暂存补第二遍', () => {
    const { gate, writes, screen } = harness();
    gate.push({ data: 'A\n', seq: 1, instanceAt: 111 });
    gate.settle({ text: 'S\n', seqAt: 0, instanceAt: 111 });
    assert.equal(screen(), 'S\nA\n');
    gate.settle({ text: 'S\n', seqAt: 0, instanceAt: 111 });
    assert.equal(screen(), 'S\nA\nS\n', '第二次 settle 只该重画快照，不该补写 A');
    assert.equal(writes.filter((w) => w === 'A\n').length, 1, 'A 被补写了两遍');
  });

  check('闸：重开时 reset 之后，旧实例的迟到增量被丢掉、新快照照常落', () => {
    const { gate, screen } = harness();
    gate.push({ data: 'OLD-TAIL\n', seq: 99, instanceAt: 700 });
    gate.reset(); // 重开：闸关回去
    gate.push({ data: 'OLD-LATE\n', seq: 100, instanceAt: 700 }); // 旧进程迟到
    gate.push({ data: 'NEW1\n', seq: 1, instanceAt: 900 });
    gate.settle({ text: 'NEW-SNAP\n', seqAt: 0, instanceAt: 900 });
    gate.push({ data: 'NEW2\n', seq: 2, instanceAt: 900 });
    assert.equal(screen(), 'NEW-SNAP\nNEW1\nNEW2\n', `屏幕内容：${JSON.stringify(screen())}`);
  });

  check('闸：暂存有上限，快照迟迟不到不会把内存撑爆（保住最后几段）', () => {
    const { gate } = harness();
    const big = 'x'.repeat(100_000);
    for (let i = 0; i < 20; i += 1) gate.push({ data: big, seq: i + 1, instanceAt: 1 });
    assert.ok(gate.pending() < 20, `暂存没被裁剪：${gate.pending()} 段`);
  });

  return checkAsync(
    `闸：回执晚到 ${DELAY}ms 时重新打开仍在输出的终端（不丢最后一行、不重复快照最后一行）`,
    async () => {
      /*
       * 场景：会话已经吐了 P1..P2 → 界面挂载并**先订阅** → 回执要 DELAY 毫秒才到，
       * 期间 P3..P4 到达（只能进闸）→ 回执带快照（覆盖到 P2）+ seqAt=2 → P5 再来。
       */
      const { gate, writes } = harness();
      gate.push({ data: 'P1\n', seq: 1, instanceAt: 4242 });
      gate.push({ data: 'P2\n', seq: 2, instanceAt: 4242 });
      gate.reset(); // 挂载：闸关回去（真实界面里 remount 就是新闸）
      /* 挂载第一件事：订阅增量 */
      gate.push({ data: 'P3\n', seq: 3, instanceAt: 4242 });
      await delay(Math.round(DELAY / 2)); // 回执还在路上，输出继续来
      gate.push({ data: 'P4\n', seq: 4, instanceAt: 4242 });
      await delay(Math.round(DELAY / 2));
      /* 回执到：快照覆盖到第 2 号 */
      gate.settle({ text: 'P1\nP2\n', seqAt: 2, instanceAt: 4242 });
      gate.push({ data: 'P5\n', seq: 5, instanceAt: 4242 });

      const body = ascii(writes.join(''));
      const lines = body.split('\n').filter(Boolean);
      assert.deepEqual(lines, ['P1', 'P2', 'P3', 'P4', 'P5'], `屏幕内容不对：${JSON.stringify(lines)}`);
      /* 不重：快照最后一行 P2 只出现一次 */
      assert.equal(lines.filter((l) => l === 'P2').length, 1, 'P2 被写了两遍（重复快照最后一行）');
      /* 不丢：最后到达的那一行在屏幕上，且确实是最后一行 */
      assert.ok(lines.includes('P5'), 'P5 丢了（最后一行没落到屏幕上）');
      assert.equal(lines[lines.length - 1], 'P5', `最后一行不是 P5：${lines[lines.length - 1]}`);
      /* 闸真的没在回执之前写过字（老写法正是"先写增量、后清屏"） */
      assert.equal(writes.length, 5, `应该恰好五段：擦屏 / 快照 / P3 / P4 / P5 —— 回执之前一段都不该写；实际 ${writes.length} 段`);
      assert.equal(writes[0], '\x1b[2J\x1b[H', '第一段必须是擦屏（老写法会在擦屏前先写增量）');
    },
  );
}

/* ══ ② 真主进程 + 真 pty ══════════════════════════════════════════════ */

async function part2() {
  if (NO_PTY) {
    console.log('② 真 pty 段：--no-pty 跳过');
    return;
  }
  console.log('② 真主进程 —— 真 pty 会话上的 seq / seqAt 与端到端回放');
  const M = loadTs('src/main/terminal.ts', "export { setHost } from './host';");
  const { startTerminal, writeTerminal, closeTerminal, setHost } = M;

  /** 收广播的假宿主 */
  const events = [];
  setHost({
    broadcast(channel, payload) {
      if (channel === 'term:data') events.push({ ...payload });
    },
  });

  const KEY = 'selftest-replay-seq';
  const started = startTerminal(KEY, ROOT, 100, 30);
  if (!started || !started.ok) {
    console.log(`  · 真 pty 起不来（${started && started.error}），这一段跳过`);
    return;
  }

  await checkAsync('主进程：增量广播的 seq 严格递增（1,2,3…），每条都带 instanceAt', async () => {
    /* 8 行、每行隔 150ms —— 总时长约 1.2 秒，够中途插一次"重新打开界面" */
    writeTerminal(KEY, "1..8 | ForEach-Object { 'TICK ' + $_; Start-Sleep -Milliseconds 150 }\r");
    for (let i = 0; i < 40 && events.length < 2; i += 1) await delay(50);
    assert.ok(events.length >= 2, `等不到输出（只有 ${events.length} 段）`);

    /* 界面挂载：从这一刻起收增量 —— 先订阅、把增量丢进闸暂存 */
    const writes = [];
    const gate = createReplayGate((s) => writes.push(s));
    let cursor = 0;
    const consume = () => {
      for (; cursor < events.length; cursor += 1) {
        const ev = events[cursor];
        gate.push({ data: ev.data, seq: ev.seq, instanceAt: ev.instanceAt });
      }
    };
    consume();
    const pendingAtMount = gate.pending();

    /* 回执还在路上：这段时间的输出只能进闸 */
    await delay(DELAY);
    consume();

    /* 回执到：同一刻读出的快照 + seqAt */
    const snap = startTerminal(KEY, ROOT, 100, 30);
    assert.ok(snap && snap.ok && snap.alive, '重新取快照失败（会话该还活着）');
    assert.equal(typeof snap.seqAt, 'number', '启动回执没带 seqAt（快照截止序号）');
    gate.settle({ text: snap.text, seqAt: snap.seqAt, instanceAt: snap.instanceAt, clear: true });

    /* 剩下的继续来，直到 TICK 8 落屏 */
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await delay(60);
      consume();
      if (/TICK 8/.test(ascii(writes.join('')))) break;
    }
    consume();

    /* ── seq 单调递增 ── */
    let last = 0;
    for (const ev of events) {
      assert.equal(typeof ev.seq, 'number', '广播里缺 seq 字段');
      assert.ok(ev.seq > last, `seq 没有递增：${last} → ${ev.seq}`);
      last = ev.seq;
    }
    assert.ok(events.length >= 8, `等待期间收到的 PowerShell 输出段数不足（${events.length} 段）`);

    /* ── 端到端：不重、不丢 ── */
    const screen = ascii(writes.join(''));
    const ticks = [...screen.matchAll(/TICK (\d+)/g)].map((m) => Number(m[1]));
    const nums = [...new Set(ticks)];
    for (const n of nums) {
      assert.equal(ticks.filter((x) => x === n).length, 1, `TICK ${n} 出现了 ${ticks.filter((x) => x === n).length} 次（重复写）`);
    }
    assert.ok(nums.includes(1), `TICK 1 不在屏幕上：${JSON.stringify(nums)}`);
    assert.ok(nums.includes(8), `最后一行 TICK 8 不在屏幕上（丢了）：${JSON.stringify(nums)}`);
    /* 快照最后一行不许重复 */
    const snapLines = ascii(snap.text).split(/\r?\n/).filter((l) => /TICK \d+/.test(l));
    const snapLast = snapLines.length
      ? [...snapLines[snapLines.length - 1].matchAll(/TICK (\d+)/g)].map((m) => Number(m[1])).pop()
      : undefined;
    if (snapLast !== undefined) {
      assert.equal(ticks.filter((x) => x === snapLast).length, 1, `快照最后一行 TICK ${snapLast} 被补写了第二遍`);
    }
    console.log(
      `     实况：广播 ${events.length} 段 / 回执 seqAt=${snap.seqAt} / 挂载后暂存 ${pendingAtMount} 段 / 屏幕 TICK ${JSON.stringify(nums)}`,
    );
  });

  closeTerminal(KEY);
  /* 收尾确认：会话已收掉（不然这个 pwsh 会一直挂着） */
  check('主进程：closeTerminal 之后这一份会话不再广播', () => {
    assert.equal(writeTerminal(KEY, 'x').ok, false, '关闭后还写得进去');
  });
}

/* ── 入口 ── */
(async () => {
  await part1();
  await part2();
  const bad = results.filter(([s]) => s === 'FAIL');
  console.log(`\n${results.length - bad.length}/${results.length} 通过${bad.length ? `，${bad.length} 失败` : ''}`);
  process.exit(bad.length ? 1 : 0);
})();
