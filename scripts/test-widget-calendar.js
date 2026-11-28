#!/usr/bin/env node
/*
 * 桌面组件日历「跨月跟随」自检 —— widget-dock 的 calendar 脸。
 *
 *   node scripts/test-widget-calendar.js
 *
 * 为什么要有这一条：桌面日历在挂载时只 new Date() 定死一次可见月份，之后
 * useNow(60000) 只管「今天」的高亮。桌面组件挂一整天是常态 —— 跨过午夜之后
 * 今天的高亮跳到了下个月的格子上，月视图却还钉在上个月，那一格还被画成「非本月」
 * 的淡色。用户看到的就是「日历不跟着走」。
 *
 * 分两段验：
 *   ① 纯逻辑（plugins/widget-dock/calendar.ts）：注入假时钟跑状态机 —— 跨月、跨年、
 *      手动浏览不跳月、「回到本月」恢复跟随、selected 不被 today 冲掉。不依赖机器真实时间。
 *   ② 真组件（离屏 Electron + 真 React + 真 DOM）：把 Date.now 换成可控假时钟，
 *      逐条复跑上面这套场景，并验证窗口隐藏 / 恢复可见时读一次真时间做校正。
 *
 * 断电级判据（跟契约一致）：DOM 结构与类名不许动 —— aria-label / aria-pressed /
 * is-today / is-other / dui-* 全部保留，验收与样式都依赖它们。
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const MODEL = path.join(ROOT, 'plugins', 'widget-dock', 'calendar.ts');
const FACE = path.join(ROOT, 'plugins', 'widget-dock', 'panel.tsx');

/** 把 TS 现编译成 CJS 再跑 —— 不要求先 build 过 */
function loadModel() {
  const out = esbuild.buildSync({
    entryPoints: [MODEL],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    write: false,
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  const fn = new Function('module', 'exports', 'require', out.outputFiles[0].text);
  fn(mod, mod.exports, createRequire(MODEL));
  return mod.exports;
}

/* ── ① 纯逻辑：假时钟里的状态机 ─────────────────────────────── */

const model = loadModel();
const at = (iso) => new Date(iso); // 不带 Z = 本地时区，跟组件读的本地时间一致

{
  /* 跨月：11/30 23:59 → 12/01 00:01 */
  let now = at('2026-11-30T23:59:00');
  let state = model.createCalendarState(now);
  assert.equal(model.visibleMonth(state, now).getMonth(), 10, '首开显示 11 月');
  assert.equal(state.selected, model.keyOf(now), '首开选中今天');

  now = at('2026-12-01T00:01:00');
  assert.equal(model.visibleMonth(state, now).getMonth(), 11, '跟随模式下跨月自动切到 12 月');
  assert.equal(model.visibleMonth(state, now).getFullYear(), 2026);
  assert.equal(model.todayKey(now), model.keyOf(now), '今天换成 12-01');
  assert.notEqual(model.todayKey(now), model.keyOf(at('2026-11-30T23:59:00')), '11-30 不再是今天');
  assert.equal(state.selected, '2026-10-30', 'selected 是快照，没被「今天」改掉');

  /* 跨年：12/31 23:59 → 01/01 00:01 */
  now = at('2026-12-31T23:59:00');
  assert.equal(model.visibleMonth(state, now).getMonth(), 11);
  now = at('2027-01-01T00:01:00');
  const jan = model.visibleMonth(state, now);
  assert.equal(jan.getFullYear(), 2027, '跨年要切到新年份');
  assert.equal(jan.getMonth(), 0, '跨年要切到 1 月');
  assert.equal(model.sameMonth(new Date(2026, 11, 28), jan), false, '去年 12 月不算本月');
  assert.equal(model.sameMonth(new Date(2027, 0, 15), jan), true, '今年 1 月算本月');

  /* 手动浏览：翻了就不跟着跳 */
  state = model.shiftMonth(state, -1, now); // 从 1 月往前 → 2026-12
  assert.equal(state.mode, 'manual', '翻页进入手动浏览');
  assert.equal(model.visibleMonth(state, now).getMonth(), 11);
  now = at('2027-02-01T00:01:00');
  assert.equal(model.visibleMonth(state, now).getMonth(), 11, '手动浏览跨月不许跳');
  now = at('2027-06-01T00:01:00');
  assert.equal(model.visibleMonth(state, now).getMonth(), 11, '手动浏览长驻再跨月也不许跳');

  /* 回到本月 → 恢复跟随，之后再跨月仍跟着走 */
  state = model.backToThisMonth(state, now);
  assert.equal(state.mode, 'follow', '点标题回到跟随');
  assert.equal(model.visibleMonth(state, now).getMonth(), 5, '立刻显示当前月（6 月）');
  now = at('2027-07-01T00:01:00');
  assert.equal(model.visibleMonth(state, now).getMonth(), 6, '恢复跟随后继续自动跟随');

  /* selected 与 today 各管各的 */
  state = model.selectDate(state, new Date(2027, 6, 20));
  assert.equal(state.selected, '2027-6-20', '点日期只改 selected');
  now = at('2027-08-01T00:01:00');
  assert.equal(state.selected, '2027-6-20', '跨月后 selected 仍是用户点的那天，不被今天覆盖');
  assert.equal(model.todayKey(now), '2027-7-1');

  /* 42 格：从可见月所在周的第一天起算，含相邻月补齐 */
  const grid = model.calendarDays(new Date(2027, 0, 1), 1);
  assert.equal(grid.length, 42);
  assert.equal(grid[0].getDay(), 1, 'weekStartsOn=1 时首格是周一');
  const outside = grid.filter((d) => !model.sameMonth(d, new Date(2027, 0, 1)));
  assert.ok(outside.length > 0, '1 月的格子里有相邻月的日期');
  assert.ok(grid.some((d) => model.keyOf(d) === '2027-0-1'), '当月 1 号在格子里');
  console.log('① 纯逻辑：跨月 / 跨年 / 手动浏览不跳月 / 回到本月恢复跟随 / selected 不被 today 冲掉 —— 全过');
}

/* ── ② 真组件：离屏 Electron 里挂 widget-dock 的日历脸 ───────── */

const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

/*
 * 假时钟：把 Date.now 换成可控值，并把 setInterval 收进手里 —— 组件里那个
 * 60000ms 的心跳由 __tick() 手动推一下，于是「跨月」不用等真的一分钟。
 * visibilityState 也做成可写，好模拟「窗口被盖住 / 休眠后恢复」。
 */
const fixtureMock = `
(() => {
  window.__errors = [];
  window.addEventListener('error', (e) => window.__errors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));

  window.__nowMs = new Date('2026-11-30T23:59:00').getTime();
  Date.now = () => window.__nowMs;
  window.__setNow = (iso) => { window.__nowMs = new Date(iso).getTime(); };

  const timers = [];
  window.setInterval = (fn) => { timers.push(fn); return 0; };
  window.clearInterval = () => {};
  window.__tick = () => { timers.forEach((fn) => fn()); };

  window.__visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => window.__visibility, configurable: true });
  Object.defineProperty(document, 'hidden', { get: () => window.__visibility === 'hidden', configurable: true });
  window.__hide = () => { window.__visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); };
  window.__show = () => { window.__visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')); };

  window.__snap = () => {
    const days = Array.from(document.querySelectorAll('.dui-days button'));
    const cls = (el) => el.className;
    /* aria-label 是 toLocaleDateString() 出来的本地串（zh-CN 下形如 2026/11/30）；
       统一折成 y-m-d（月从 1 起）再比，免得被本机区域格式牵着走。 */
    const day = (el) => {
      const parts = String(el.getAttribute('aria-label') || '').split('/');
      return parts.length === 3 ? parts[0] + '-' + Number(parts[1]) + '-' + Number(parts[2]) : String(el.getAttribute('aria-label'));
    };
    return {
      month: document.querySelector('.dui-month') ? document.querySelector('.dui-month').textContent : null,
      dayCount: days.length,
      headerButtons: document.querySelectorAll('.dui-calendar > header button').length,
      today: days.filter((el) => cls(el).includes('is-today')).map(day),
      other: days.filter((el) => cls(el).includes('is-other')).length,
      pressed: days.filter((el) => el.getAttribute('aria-pressed') === 'true').map(day),
      pressedIsToday: days.filter((el) => el.getAttribute('aria-pressed') === 'true' && cls(el).includes('is-today')).length,
      errors: window.__errors.slice(),
    };
  };
  window.__clickDay = (n) => {
    const days = Array.from(document.querySelectorAll('.dui-days button'));
    const hit = days.find((el) => el.textContent.trim() === String(n) && !el.className.includes('is-other'));
    if (!hit) throw new Error('没找到当月的 ' + n + ' 号');
    hit.click();
  };
  window.__clickPrev = () => document.querySelector('.dui-calendar > header button[aria-label="上个月"]').click();
  window.__clickNext = () => document.querySelector('.dui-calendar > header button[aria-label="下个月"]').click();
  window.__clickTitle = () => document.querySelector('.dui-month').click();
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import DesktopUI from ${JSON.stringify(FACE.replace(/\\/g, '/'))};

const panel = {
  id: 'calendar-probe', kind: 'widget', title: '日历',
  spec: { body: 'messages', text: JSON.stringify({ protocol: 'ensoul.desktop-ui.v1', root: { component: 'calendar', props: { weekStartsOn: 1 } } }), systemPrompt: '', fields: [], actions: [] },
  look: { accent: '#5b8cff', density: 'normal', showChat: true },
  chat: [],
};
createRoot(document.getElementById('root')).render(<DesktopUI panel={panel} setText={() => {}} />);
setTimeout(() => { window.__ready = true; }, 0);
`;

function electronMain() {
  /* eslint-disable no-undef */
  const { app, BrowserWindow, session } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-widget-calendar');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:/.test(d.url) }));
    win = new BrowserWindow({
      width: 420, height: 420, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, m) => console.log(m));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const js = (code) => win.webContents.executeJavaScript(code);
    for (let i = 0; i < 60; i++) {
      if (await js('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await js('Boolean(window.__ready)'), true, '日历组件要挂上');

    const reports = [];
    const snap = () => js('window.__snap()');
    const settle = async () => { await delay(60); };

    /* ── 场景 1：11/30 23:59 → 12/01 00:01，跟随视图自动切月 ── */
    let s = await snap();
    assert.equal(s.month, '2026年11月', '首开显示本月（11 月）');
    assert.equal(s.dayCount, 42, '42 格不变');
    assert.equal(s.headerButtons, 3, 'header 三个按钮不变');
    assert.equal(s.today.length, 1, '只有一格 is-today');
    assert.equal(s.today[0], '2026-11-30', '今天 = 11/30，实际是 ' + s.today[0]);

    await js('window.__clickDay(15)');
    await settle();
    s = await snap();
    assert.equal(s.pressed.length, 1, '点 15 号之后它被选中');
    assert.equal(s.pressedIsToday, 0, '选中的是 15 号，不是今天');

    await js("window.__setNow('2026-12-01T00:01:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2026年12月', '跨月后月视图自动切到 12 月');
    assert.equal(s.today.length, 1, '只标记新的今天');
    assert.equal(s.today[0], '2026-12-1', '今天 = 12/01，实际是 ' + s.today[0]);
    assert.equal(s.today.some((label) => label === '2026-11-30'), false, '11-30 不再是 is-today');
    assert.equal(s.pressed.length, 0, 'selected 还是 11 月 15 号，没被「今天」冲掉（这格不在 12 月视图里）');
    reports.push({ scenario: 'nov→dec', month: s.month, today: s.today, pressed: s.pressed });

    /* ── 场景 2：跨年 12/31 23:59 → 01/01 00:01 ── */
    await js("window.__setNow('2026-12-31T23:59:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2026年12月');
    await js("window.__setNow('2027-01-01T00:01:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年1月', '跨年要切到 2027 年 1 月');
    assert.equal(s.today.length, 1, '跨年后仍只有一格今天');
    assert.equal(s.today[0], '2027-1-1', '今天 = 1/1，实际是 ' + s.today[0]);
    assert.ok(s.other > 0, '相邻月补齐的格子仍带 is-other');
    reports.push({ scenario: 'cross-year', month: s.month, today: s.today, other: s.other });

    /* ── 场景 3：手动翻到旧月份，不跟着跳 ── */
    await js('window.__clickPrev()');
    await settle();
    s = await snap();
    assert.equal(s.month, '2026年12月', '上一月 → 2026 年 12 月（手动浏览）');
    await js("window.__setNow('2027-02-01T00:01:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2026年12月', '手动浏览过午夜不许跳月');
    await js("window.__setNow('2027-06-01T00:01:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2026年12月', '手动浏览长驻再跨几个月也不许跳');
    reports.push({ scenario: 'manual-hold', month: s.month });

    /* ── 场景 4：「回到本月」恢复跟随，之后再跨月仍跟着走 ── */
    await js('window.__clickTitle()');
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年6月', '点月标题回到当前月');
    await js("window.__setNow('2027-07-01T00:01:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年7月', '恢复跟随后跨月仍自动跟随');
    assert.equal(s.today[0], '2027-7-1', '今天跟着到 7/1，实际是 ' + s.today[0]);
    reports.push({ scenario: 'back-to-today', month: s.month, today: s.today });

    /* ── 场景 5：窗口被盖住（休眠）跨午夜，恢复可见时按真时间校正 ── */
    await js("window.__setNow('2027-07-31T23:59:00'); window.__tick();");
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年7月');
    await js('window.__hide()');
    await js("window.__setNow('2027-08-01T00:05:00')");   // 休眠期间时间走过午夜，没有任何节拍
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年7月', '隐藏期间没有节拍，界面仍是旧月份');
    await js('window.__show()');                          // 恢复可见 → 立刻读一次真时间
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年8月', '恢复可见后按实际本地时间校正到 8 月');
    assert.equal(s.today.length, 1);
    assert.equal(s.today[0], '2027-8-1', '今天 = 8/1，实际是 ' + s.today[0]);
    reports.push({ scenario: 'resume-after-sleep', month: s.month, today: s.today, other: s.other });

    /* ── 场景 6（顺带）：focus 事件也补一次校正 ── */
    await js('window.__hide()');
    await js("window.__setNow('2027-09-01T00:00:30')");
    await js('window.__show()');
    await js('window.dispatchEvent(new Event("focus"))');
    await settle();
    s = await snap();
    assert.equal(s.month, '2027年9月', 'focus 时读一次真时间');
    reports.push({ scenario: 'focus-catchup', month: s.month, today: s.today });

    const errors = s.errors;
    assert.deepEqual(errors, [], '页面里不该有未处理异常');
    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, reports }, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'widget calendar test timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 30000);

  run().catch(async (error) => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
  /* eslint-enable no-undef */
}

{
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-widget-calendar-'));
  esbuild.buildSync({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'calendar-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
<style>html,body,#root{margin:0;height:100%;width:100%;} html{color-scheme:dark;}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const reportFile = path.join(box, 'result.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (!report || !report.ok) {
    throw new Error(JSON.stringify({ box, status: r.status, report, output: out.slice(-4000) }, null, 2));
  }
  fs.rmSync(box, { recursive: true, force: true });
  console.log('② 真组件：' + JSON.stringify(report.reports));
}
