#!/usr/bin/env node
/*
 * 「PTY 改尺寸失败之后还能不能再用同一个尺寸重试」的验收（tk-aysff2q4）
 *
 *   node scripts/test-terminal-resize-retry.js
 *
 * ── 它盯的是哪一种假成功 ────────────────────────────────────────────────
 * `src/main/terminal.ts` 的 `resizeTerminal` 从前是：
 *
 *     if (c === s.cols && r === s.rows) return true;   // ← 去重
 *     s.cols = c; s.rows = r;                          // ← 先认账
 *     try { s.pty.resize(c, r); return true; } catch { return false; }   // ← 再调 pty
 *
 * 于是"调失败"在会话状态里留不下任何痕迹：第二次请求**同样行列数**时会命中去重、
 * 直接回 true —— 底层 PTY 从来没被调成过，界面却按新宽度渲染，shell 仍按旧行列数换行。
 *
 * ── 分两段验 ────────────────────────────────────────────────────────────
 *   ① 主进程（真 `resizeTerminal` + **假 node-pty**）：首次 110×35 抛错 → 回 false、
 *      上一成功尺寸不清零；第二次同尺寸 → 真的再调一次底层并成功；第三次 → 去重不再调。
 *      另验：重开之后新会话从"没有欠账"开始、下限钳制照旧、死会话回 false。
 *   ② 界面那一侧（`src/renderer/panel/terminalSizeRetry.ts` 纯逻辑）：欠账怎么记、
 *      什么时候清、实例号变了（终端重开）旧的回执与新终端不许互相串账；
 *      再补几道静态护栏，防以后有人把 `catch(() => {})` 那套写回 `SideTerminal.syncSize`。
 *
 * 退出码：全绿 0，有红 1。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');

/* ── 假 node-pty：每次 resize 都记账，可按次数制造失败 ───────────────── */

const PTY_STUB = `
const G = (globalThis.__ptyStub = globalThis.__ptyStub || {
  spawns: [], resizes: [], failNext: 0, failAlways: false,
});
class FakePty {
  constructor() {
    this.pid = undefined;      // 没有 pid：killPty 的 taskkill 那一刀会自己跳过
    this.killed = false;
    this.resizes = [];         // 这一份实例自己被要求过多大的行列
    this.cols = 0;
    this.rows = 0;
    G.spawns.push(this);
  }
  onData(cb) { this.dataCb = cb; }
  onExit(cb) { this.exitCb = cb; }
  write() {}
  resize(cols, rows) {
    G.resizes.push({ cols, rows, pty: this });
    this.resizes.push({ cols, rows });
    if (G.failNext > 0) { G.failNext -= 1; throw new Error('resize failed (test double)'); }
    if (G.failAlways) throw new Error('resize always fails (test double)');
    this.cols = cols;
    this.rows = rows;
  }
  kill() { this.killed = true; }
}
module.exports = { spawn() { return new FakePty(); } };
`;

/** 把一份 TS 连同依赖现编成 CJS；`node-pty` 换成上面那份假实现（不要求先 build 过） */
function loadTsWithFakePty(rel, extraExports) {
  const file = path.join(ROOT, rel);
  /* 先把假件求值出来（`globalThis.__ptyStub` 立刻可用 —— 主进程那边是懒加载 node-pty 的） */
  loadPtyStub();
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
    /* sharp / electron 不能打包，留成 require；node-pty 也留成 require —— 下面那个
       fakeRequire 在加载期把它换成假件（esbuild 的**同步** API 不接受 plugins） */
    external: ['sharp', 'electron', 'node-pty'],
  });
  const mod = { exports: {} };
  /** 只在 `node-pty` 这一处动 require，别的照常走真 require */
  const fakeRequire = (name) => (name === 'node-pty' ? loadPtyStub() : createRequire(file)(name));
  const fn = new Function('module', 'exports', 'require', '__filename', out.outputFiles[0].text);
  fn(mod, mod.exports, fakeRequire, file);
  return mod.exports;
}

/** 假 node-pty 只求值一次（同一份 G 状态被主进程模块与测试共用） */
let ptyStub = null;
function loadPtyStub() {
  if (ptyStub) return ptyStub;
  const mod = { exports: {} };
  new Function('module', 'exports', PTY_STUB)(mod, mod.exports);
  ptyStub = mod.exports;
  return ptyStub;
}

/** 同一套手法，但不需要假件（纯逻辑那一段） */
function loadTs(rel) {
  return loadTsWithFakePty(rel);
}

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

/* ══ ① 主进程：真 resizeTerminal + 假 node-pty ═══════════════════════════ */

function part1() {
  console.log('① 主进程 —— resizeTerminal 只对"已经成功落到 pty 上"的尺寸去重');
  const M = loadTsWithFakePty('src/main/terminal.ts', "export { setHost } from './host';");
  const { startTerminal, resizeTerminal, closeTerminal, readTerminal, setHost } = M;
  const G = globalThis.__ptyStub;

  /* 没有窗口的宿主：广播没人听，业务照跑 */
  setHost({ broadcast() {} });

  const KEY = 'selftest-resize-retry';
  const mk = () => {
    G.resizes.length = 0;
    G.failNext = 0;
    G.failAlways = false;
  };

  return checkAsync(`首次 110×35 抛错 → 同一尺寸第二次真的再调底层；第三次去重`, async () => {
    mk();
    closeTerminal(KEY);
    const boot = startTerminal(KEY, ROOT, 100, 30);
    assert.equal(boot.ok, true, `假 pty 该起得来：${boot.error || ''}`);
    assert.equal(boot.cols, 100);
    assert.equal(boot.rows, 30);

    /* 第一次：110×35 —— 底层抛错 */
    G.failNext = 1;
    assert.equal(resizeTerminal(KEY, 110, 35), false, '调失败必须回 false');
    assert.equal(G.resizes.filter((r) => r.cols === 110 && r.rows === 35).length, 1, '第一次确实调过底层一次');

    /* 上一成功尺寸不许被失败污染：会话仍报 100×30 */
    const after = startTerminal(KEY, ROOT, 100, 30);
    assert.equal(after.cols, 100, `失败之后会话尺寸被改写成了 ${after.cols}（上一成功尺寸必须保住）`);
    assert.equal(after.rows, 30, `失败之后会话行数被改写成了 ${after.rows}`);

    /* 第二次：**同样** 110×35 —— 必须真去调底层，并且这次成功 */
    const second = resizeTerminal(KEY, 110, 35);
    assert.equal(second, true, '同一尺寸的第二次请求必须真的去调底层（不许被"失败过的那一对"去重掉）');
    assert.equal(
      G.resizes.filter((r) => r.cols === 110 && r.rows === 35).length,
      2,
      '第二次没有调用底层 pty.resize —— 又落回了"写状态就去重"的老坑',
    );

    /* 此时会话认账的尺寸才变成 110×35 */
    const now = startTerminal(KEY, ROOT, 100, 30);
    assert.equal(now.cols, 110, '成功之后会话尺寸该更新为 110');
    assert.equal(now.rows, 35, '成功之后会话行数该更新为 35');

    /* 第三次：同样 110×35 —— 已经成功应用过，去重生效、不再调底层 */
    assert.equal(resizeTerminal(KEY, 110, 35), true, '已成功应用过的同尺寸该直接回 true');
    assert.equal(
      G.resizes.filter((r) => r.cols === 110 && r.rows === 35).length,
      2,
      '第三次仍然调了底层 pty.resize —— 去重被删掉了',
    );

    /* 下限钳制照旧（20 列 / 5 行），不许为了让测试过而放宽 */
    assert.equal(resizeTerminal(KEY, 3, 1), true, '钳制后应当成功');
    const clamped = G.resizes[G.resizes.length - 1];
    assert.equal(clamped.cols, 20, `列下限该钳到 20，实际 ${clamped.cols}`);
    assert.equal(clamped.rows, 5, `行下限该钳到 5，实际 ${clamped.rows}`);

    closeTerminal(KEY);
  }).then(() =>
    checkAsync(`重开之后新会话从"没有欠账"开始（旧实例没落地的尺寸不许跟过去）`, async () => {
      mk();
      closeTerminal(KEY);
      const realNow = Date.now;
      let first, second;
      try {
        Date.now = () => 1700000000000;
        first = startTerminal(KEY, ROOT, 100, 30);
        assert.equal(first.ok, true);

        G.failNext = 1;
        assert.equal(resizeTerminal(KEY, 110, 35), false);

        // 同一毫秒重开的 PTY 也有自己的实例号。
        closeTerminal(KEY);
        second = startTerminal(KEY, ROOT, 100, 30);
        assert.equal(second.ok, true);
      } finally {
        Date.now = realNow;
      }
      assert.notEqual(second.instanceAt, first.instanceAt, '同一毫秒内重开也必须拿到新实例号');
      assert.equal(readTerminal(KEY).instanceAt, second.instanceAt);
      const newPty = G.spawns[G.spawns.length - 1];
      assert.equal(newPty.resizes.length, 0, '新终端还没被要求过任何尺寸');

      /* 新会话请求 110×35：必须真的调新 pty（不许被旧实例的欠账或旧尺寸挡住） */
      const ok = resizeTerminal(KEY, 110, 35);
      assert.equal(ok, true, '新会话上的 110×35 该成功');
      assert.equal(newPty.resizes.length, 1, '新 pty 没被调到（旧实例的欠账漏到了新终端）');
      assert.deepEqual(
        { cols: newPty.resizes[0].cols, rows: newPty.resizes[0].rows },
        { cols: 110, rows: 35 },
      );

      closeTerminal(KEY);
    }),
  ).then(() =>
    check(`死会话 / 不存在的会话：一律回 false，不写任何账`, () => {
      mk();
      assert.equal(resizeTerminal('selftest-no-such', 100, 30), false, '不存在的会话该回 false');
      closeTerminal(KEY);
      startTerminal(KEY, ROOT, 100, 30);
      const pty = G.spawns[G.spawns.length - 1];
      /* 让这一份"死掉"：onExit 回调就是主进程收到进程退出的那条路 */
      pty.exitCb({ exitCode: 0 });
      const before = G.resizes.length;
      assert.equal(resizeTerminal(KEY, 120, 40), false, '已结束的会话该回 false');
      assert.equal(G.resizes.length, before, '已结束的会话不该再去调底层 pty.resize');
      closeTerminal(KEY);
    }),
  );
}

/* ══ ② 界面侧：尺寸那两笔账（纯逻辑） ════════════════════════════════════ */

function part2() {
  console.log('② 界面侧 —— terminalSizeRetry.ts 的欠账 / 飞行 / 实例号');
  const R = loadTs('src/renderer/panel/terminalSizeRetry.ts');
  const { emptySizeLedger, planResizeAttempt, settleResizeReceipt, resetSizeLedger } = R;
  assert.equal(typeof planResizeAttempt, 'function', 'terminalSizeRetry.ts 没导出 planResizeAttempt');
  assert.equal(typeof settleResizeReceipt, 'function', 'terminalSizeRetry.ts 没导出 settleResizeReceipt');

  check(`第一对尺寸就发；失败之后同一对**再发**（不许记成"已经成功"）`, () => {
    let led = emptySizeLedger();
    const first = planResizeAttempt({ cols: 110, rows: 35, inst: 901, ledger: led });
    assert.equal(first.send, true, '第一次必须发');
    led = first.ledger;
    /* 主进程回 false：欠账留着，飞行摘掉 */
    led = settleResizeReceipt({ ok: false, cols: 110, rows: 35, inst: 901, currentInst: 901, ledger: led });
    assert.deepEqual(led.pending, { cols: 110, rows: 35 }, '失败之后待同步尺寸必须留着');
    assert.equal(led.inflight, null, '这一趟回来了，飞行该摘掉');
    /* 下一次观察事件：同样 110×35 → 必须再发 */
    const retry = planResizeAttempt({ cols: 110, rows: 35, inst: 901, ledger: led });
    assert.equal(retry.send, true, '失败过的那对尺寸必须能再试一次（这正是本次缺陷）');
    led = retry.ledger;
    /* 这一次成功：欠账清掉 */
    led = settleResizeReceipt({ ok: true, cols: 110, rows: 35, inst: 901, currentInst: 901, ledger: led });
    assert.equal(led.pending, null, '成功之后待同步尺寸该清掉');
    assert.equal(led.inflight, null);
    /* 成功后同一对再来一次观察事件：照发也没关系（主进程那边会去重），但账上不再挂着欠账 */
    const again = planResizeAttempt({ cols: 110, rows: 35, inst: 901, ledger: led });
    assert.equal(again.send, true, '观察事件仍要报（去重是主进程的事，界面不做第二套判断）');
    assert.deepEqual(again.ledger.pending, { cols: 110, rows: 35 }, '账上永远是"我想要的这一对"');
  });

  check(`同一对尺寸还在飞 → 不叠第二次；回执到了再决定`, () => {
      let led = emptySizeLedger();
      const a = planResizeAttempt({ cols: 120, rows: 40, inst: 902, ledger: led });
      assert.equal(a.send, true);
      led = a.ledger;
      const b = planResizeAttempt({ cols: 120, rows: 40, inst: 902, ledger: led });
      assert.equal(b.send, false, '同一对还在飞，不该重复发');
      led = b.ledger;
      /* 飞行中尺寸又变了 → 新的那一对要发 */
      const c = planResizeAttempt({ cols: 130, rows: 42, inst: 902, ledger: led });
      assert.equal(c.send, true, '尺寸变了就该发新的那一对');
      assert.deepEqual(c.ledger.pending, { cols: 130, rows: 42 }, '欠账换成新的那一对（旧的不再想要了）');
      /* 新的成功了；**旧的迟到回执不许清掉/改写新的账** */
      led = settleResizeReceipt({ ok: true, cols: 130, rows: 42, inst: 902, currentInst: 902, ledger: c.ledger });
      assert.equal(led.pending, null);
      const late = settleResizeReceipt({ ok: false, cols: 120, rows: 40, inst: 902, currentInst: 902, ledger: led });
      assert.equal(late.pending, null, '迟到的旧失败不许把已经成功的新尺寸又挂回欠账');
  });

  check(`回执被拒（Promise rejected，ok 为 undefined）走同一条分支：欠账留着`, () => {
      let led = emptySizeLedger();
      led = planResizeAttempt({ cols: 100, rows: 30, inst: 903, ledger: led }).ledger;
      led = settleResizeReceipt({ ok: undefined, cols: 100, rows: 30, inst: 903, currentInst: 903, ledger: led });
      assert.deepEqual(led.pending, { cols: 100, rows: 30 }, 'reject 也要留欠账');
      assert.equal(led.inflight, null);
  });

  check(`调整失败期间终端重开：旧实例的回执与欠账都不许动新终端`, () => {
      /* 旧实例 903 请求 110×35 失败（欠账挂上） */
      let led = emptySizeLedger();
      led = planResizeAttempt({ cols: 110, rows: 35, inst: 903, ledger: led }).ledger;
      led = settleResizeReceipt({ ok: false, cols: 110, rows: 35, inst: 903, currentInst: 903, ledger: led });
      assert.deepEqual(led.pending, { cols: 110, rows: 35 });

      /* 重开：账整笔作废，新终端从零开始 */
      led = resetSizeLedger();
      assert.equal(led.pending, null, '重开之后不许带着旧实例的欠账');
      assert.equal(led.inflight, null);

      /* 新实例 904 报自己的尺寸 */
      const n = planResizeAttempt({ cols: 96, rows: 28, inst: 904, ledger: led });
      assert.equal(n.send, true);
      assert.deepEqual(n.ledger.pending, { cols: 96, rows: 28 });

      /* 旧实例的迟到回执（成功也好失败也好）都不许改新终端的账 */
      const stale = settleResizeReceipt({ ok: true, cols: 110, rows: 35, inst: 903, currentInst: 904, ledger: n.ledger });
      assert.deepEqual(stale.pending, { cols: 96, rows: 28 }, '旧实例回执不许清/改新终端的账');
      const staleFail = settleResizeReceipt({ ok: false, cols: 96, rows: 28, inst: 903, currentInst: 904, ledger: n.ledger });
      assert.deepEqual(staleFail.pending, { cols: 96, rows: 28 }, '实例号对不上的失败也不许记账');
      assert.equal(staleFail.inflight?.inst, 904, '新实例自己那一趟还在飞，别被旧回执摘掉');
  });

  check(`静态护栏：syncSize 只认回执、不吞错、不新增轮询；重开时账整笔作废`, () => {
      const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const src = read('src/renderer/panel/SideTerminal.tsx');
      /** 注释里会提到旧写法（`catch(() => {})`），判代码不能把它算进去 */
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      /* 只判 syncSize 这一段 —— 文件里别处（键盘写入 / 选中即复制）用 catch(() => {}) 与本次缺陷无关 */
      const at = code.indexOf('const syncSize = ');
      assert.ok(at > 0, 'SideTerminal 里找不到 syncSize');
      const body = code.slice(at, code.indexOf('\n  };', at) + 4);

      assert.equal(/\.catch\(\(\)\s*=>\s*\{\}\)/.test(body), false, 'syncSize 又把失败吞掉了（catch(() => {}) 只该留在注释里）');
      assert.match(body, /planResizeAttempt\(\{/, 'syncSize 要走 planResizeAttempt（欠账 / 飞行由纯逻辑算）');
      assert.match(body, /settleResizeReceipt\(\{/, 'syncSize 的回执要交给 settleResizeReceipt');
      assert.match(code, /resetSizeLedger\(\)/, '重开（restart）时账要整笔作废');
      assert.equal(/setInterval|setTimeout\(.*syncSize/.test(code), false, '不许新增定时轮询去重试尺寸');

      const helper = read('src/renderer/panel/terminalSizeRetry.ts');
      assert.match(helper, /export function planResizeAttempt/, '重试判定只该有一份');
      assert.match(helper, /export function settleResizeReceipt/);

      for (const rel of ['src/renderer/panel/SideTerminal.tsx', 'src/renderer/panel/terminalSizeRetry.ts', 'src/main/terminal.ts']) {
        assertUniformLineEndings(read(rel), rel);
      }
  });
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

/* ── 入口 ── */
(async () => {
  await part1();
  await part2();
  const bad = results.filter(([s]) => s === 'FAIL');
  console.log(`\n${results.length - bad.length}/${results.length} 通过${bad.length ? `，${bad.length} 失败` : ''}`);
  process.exit(bad.length ? 1 : 0);
})();
