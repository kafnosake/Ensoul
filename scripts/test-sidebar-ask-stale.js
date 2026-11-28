#!/usr/bin/env node
/*
 * 侧栏「等你确认 / 等待选择」的三态自检 —— 「读到了」「没读到」「确实没有」。
 *
 *   node scripts/test-sidebar-ask-stale.js
 *
 * ── 它盯的是哪一种假消失 ────────────────────────────────────────────────
 * `SidebarMonitor` 每拍对每块面板问一次 `api.chat.askState(id)`，从前那句是
 *
 *     .catch(() => null)                  // ← 读失败与"确实没有请求"落成同一个值
 *     if (!hit || !hit.ask) return;       // ← 于是这一拍就把标记丢了
 *
 * 后果：仍在等人点头的面板短暂掉出置顶位、下一拍又跳回来；持续失败时黄点彻底没了 ——
 * 用户看到的是"它是不是不用我管了"。
 *
 * ── 验什么 ────────────────────────────────────────────────────────────
 *   1. 两块面板都读到「无请求」→ 谁都不带黄标；
 *   2. A 读到待确认、B 读失败 → A 带实时黄标（不标「暂未刷新」），B 一无所有（没被拖下水）；
 *   3. A 读失败、B 读到待确认 → A 的黄标与文案**一个都不掉**、只多一枚「暂未刷新」，
 *      且 A 仍排在 B 前面（置顶位没丢）；
 *   4. A 读到「无请求」（这是唯一合法的清除路径）→ 黄标与文案一起消失；
 *   5. 面板被移除（A 从 workspace 里拿掉）→ 标记也不残留。
 *
 * 手法同 scripts/test-sidebar-rename.js：esbuild 现编译真组件，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 那一层换成按场景应答的替身 —— 不碰真审批、不改真源码状态。
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron',
);

/* ── 页面那一层：按面板分别应答的 askState ────────────────────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  localStorage.setItem('ensoul_sidebar_expanded', 'true');

  window.__page = { errors: [], calls: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  const mkPanel = (id, title) => ({ id, kind: 'chat', title, look: {}, spec: { body: 'messages' }, status: 'idle', createdAt: 1000 });
  const workspace = {
    panels: { 'p-a': mkPanel('p-a', '面板甲'), 'p-b': mkPanel('p-b', '面板乙') },
    models: {}, status: {}, commands: [], layout: null, floating: [],
  };

  /**
   * 每块面板的"下一次 askState 怎么答"：
   *   'null'    → 成功、确实没有请求
   *   'reject'  → 读取失败（主进程/IPC 这一拍没答上来）
   *   其它字符串 → 成功、有待确认请求（字符串就是那句文本）
   */
  window.__verdict = { 'p-a': 'null', 'p-b': 'null' };
  const noop = () => () => {};

  window.ensoul = {
    workspace: { get: async () => workspace, onState: noop },
    panel: { patch: async () => null, activate: async () => true, reopen: async () => null },
    fs: { root: async () => '', list: async () => [], read: async () => '', write: async () => { throw new Error('no'); }, readJson: async () => ({ status: 'missing' }) },
    closed: { list: async () => [] },
    dock: { drop: async () => true },
    chat: {
      running: async () => [],
      askState: async (id) => {
        const v = window.__verdict[id];
        window.__page.calls.push({ id, v });
        if (v === 'reject') throw new Error('主进程这次没答上来');
        if (v === 'null') return { ask: null };
        return { ask: { text: v, confirm: '确认', cancel: '取消' } };
      },
      onRunning: noop, onAsk: noop, send: async () => true,
    },
    ui: { onLang: noop },
  };

  window.ensoul.fs.readJson = async (file) => {
    if (String(file).endsWith('eschat.json')) return { status: 'ready', data: { contacts: [] } };
    if (String(file).endsWith('dispatch.inbox.json')) return { status: 'ready', data: { entries: [] } };
    if (String(file).endsWith('todo.json')) return { status: 'ready', data: { panels: {} } };
    return { status: 'missing' };
  };

  /** 把某块面板从工作区里拿掉（= 面板被移除）。fixture 里那棵树就是这个对象，见下面 __ws */
  window.__ws = workspace;
  window.__removePanel = (id) => { delete workspace.panels[id]; };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SidebarMonitor } from ${JSON.stringify(path.join(ROOT, 'src/renderer/shell/SidebarMonitor.tsx').replace(/\\/g, '/'))};

function Fixture() {
  /* 直接用 mock 里那一份工作区（同一个对象）—— 第 5 步要把它从 panels 里拿掉，
     两边各拿一个对象的话那边删了这边看不见，用例就成了假的 */
  const ws = window.__ws;
  return <SidebarMonitor ws={ws} onHide={() => {}} />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：四个场景真的按时间跑一遍 ────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-sidebar-ask-stale-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 520, height: 720, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    win.webContents.on('render-process-gone', (_e, d) => { throw new Error('renderer gone: ' + d.reason); });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const js = (code) => win.webContents.executeJavaScript(code);

    for (let i = 0; i < 60; i++) {
      if (await js('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await js('Boolean(window.__ready)'), true, '真 SidebarMonitor 挂上了');

    /** 每行的现场：黄标、stale 标、那句文案、状态文字 */
    const snap = () => js(`(() => {
      const rows = [...document.querySelectorAll('.sbm-item')].map((row) => {
        const badge = row.querySelector('.sbm-badge.is-ask');
        return {
          panelId: row.dataset.panelId || null,
          unitId: row.dataset.unitId || null,
          name: row.querySelector('.sbm-name')?.textContent || null,
          hasAsk: Boolean(badge),
          askChar: badge ? badge.textContent.trim() : null,
          staleBadge: Boolean(row.querySelector('.sbm-badge.is-ask.is-stale')),
          staleTag: row.querySelector('.sbm-ask-stale')?.textContent?.trim() || null,
          askTag: row.querySelector('.sbm-ask-tag')?.textContent?.trim() || null,
          askText: row.querySelector('.sbm-ask-text')?.textContent?.trim() || null,
          snippet: row.querySelector('.sbm-snippet')?.textContent?.trim() || null,
          /* 状态文字只在 title 里（展开态那一行没有别的出口） */
          title: row.getAttribute('title') || '',
        };
      });
      return { rows, calls: window.__page.calls.slice(-6) };
    })()`);

    const rowOf = (s, id) => s.rows.find((r) => r.panelId === id) || null;
    const setVerdict = (map) => js(`(() => { Object.assign(window.__verdict, ${JSON.stringify(map)}); })()`);
    /** 轮询是每秒一拍；等够两拍再读，避免读到上一拍的残留 */
    const tick = (ms = 2400) => delay(ms);

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 0. 起始：两块都读到"无请求" → 谁都不带黄标 ───────────────────── */
    await step('都读到无请求 → 没有黄标', async () => {
      await setVerdict({ 'p-a': 'null', 'p-b': 'null' });
      await tick();
      const s = await snap();
      const a = rowOf(s, 'p-a');
      const b = rowOf(s, 'p-b');
      assert.ok(a && b, '两块面板都要在侧栏里：' + JSON.stringify(s.rows));
      assert.equal(a.hasAsk, false, '甲没有待确认请求就不该有黄标：' + JSON.stringify(a));
      assert.equal(b.hasAsk, false, '乙同样：' + JSON.stringify(b));
      return { rows: s.rows.map((r) => r.name) };
    });

    /* ── 1. A 读到待确认、B 读失败 → A 实时黄标，B 一无所有 ─────────────── */
    await step('A 有待确认 + B 读失败 → A 照旧亮，B 不被拖住', async () => {
      await setVerdict({ 'p-a': '等你确认这条', 'p-b': 'reject' });
      await tick();
      const s = await snap();
      const a = rowOf(s, 'p-a');
      const b = rowOf(s, 'p-b');
      assert.equal(a.hasAsk, true, '甲要亮黄标：' + JSON.stringify(a));
      assert.equal(a.askTag, '待确认', '标签是「待确认」：' + JSON.stringify(a));
      assert.equal(a.askText, '等你确认这条', '文案是主进程给的那句：' + JSON.stringify(a));
      assert.equal(a.staleBadge, false, '这是实时读数，不许标 stale：' + JSON.stringify(a));
      assert.equal(a.staleTag, null, '实时读数不带「暂未刷新」：' + JSON.stringify(a));
      assert.match(a.title, /等你确认/, '状态文字要说等你确认：' + JSON.stringify(a.title));
      assert.equal(b.hasAsk, false, '乙读失败但本来就没请求 —— 不许凭空冒出黄标：' + JSON.stringify(b));
      return { a: { askTag: a.askTag, askText: a.askText }, b: { hasAsk: b.hasAsk } };
    });

    /* ── 2. A 读失败、B 读到待确认 → A 的黄标与文案一个都不掉，只多「暂未刷新」 */
    await step('A 读失败 → 标记保留 + 标「暂未刷新」；B 照常更新', async () => {
      await setVerdict({ 'p-a': 'reject', 'p-b': '等你选择这条' });
      await tick();
      const s = await snap();
      const a = rowOf(s, 'p-a');
      const b = rowOf(s, 'p-b');
      assert.equal(a.hasAsk, true, '读失败时标记不许掉（这正是本次修的缺陷）：' + JSON.stringify(a));
      assert.equal(a.askText, '等你确认这条', '文案沿用上一次读到的那份：' + JSON.stringify(a));
      assert.equal(a.staleTag, '暂未刷新', '要明说这一拍没读到：' + JSON.stringify(a));
      assert.equal(a.staleBadge, true, '黄标要带 stale 样式（不呼吸）：' + JSON.stringify(a));
      assert.match(a.title, /暂未刷新/, '状态文字里也要写：' + JSON.stringify(a.title));
      /* B 是这一拍读到的，正常亮；且 A 仍在 B 之前（置顶位没丢） */
      assert.equal(b.hasAsk, true, '乙照常更新出自己的请求：' + JSON.stringify(b));
      assert.equal(b.staleBadge, false, '乙是实时读数：' + JSON.stringify(b));
      assert.equal(b.staleTag, null, '乙不带 stale）：' + JSON.stringify(b));
      const order = s.rows.filter((r) => r.panelId).map((r) => r.panelId);
      assert.ok(order.indexOf('p-a') < order.indexOf('p-b'), '甲仍在置顶位：' + JSON.stringify(order));
      return { a: { askText: a.askText, staleTag: a.staleTag }, b: { askText: b.askText }, order };
    });

    /* ── 3. A 又读到真值（文案变了）→ stale 收掉、文案换成新的 ───────────── */
    await step('A 恢复读取 → stale 收掉、换成新文案', async () => {
      await setVerdict({ 'p-a': '等你确认这条（改了）' });
      await tick();
      const s = await snap();
      const a = rowOf(s, 'p-a');
      assert.equal(a.hasAsk, true, '标记还亮着：' + JSON.stringify(a));
      assert.equal(a.askText, '等你确认这条（改了）', '文案换成这一次读到的：' + JSON.stringify(a));
      assert.equal(a.staleTag, null, '恢复实时读数后不许再挂「暂未刷新」：' + JSON.stringify(a));
      assert.equal(a.staleBadge, false, '也不许再挂 stale 样式：' + JSON.stringify(a));
      return { askText: a.askText, staleTag: a.staleTag };
    });

    /* ── 4. A 读到"无请求" → 唯一合法的清除路径：黄标与文案一起消失 ─────── */
    await step('A 明确读到无请求 → 标记消失', async () => {
      await setVerdict({ 'p-a': 'null' });
      await tick();
      const s = await snap();
      const a = rowOf(s, 'p-a');
      assert.equal(a.hasAsk, false, '读到无请求就必须清掉黄标：' + JSON.stringify(a));
      assert.equal(a.staleTag, null, '也不许留着「暂未刷新」：' + JSON.stringify(a));
      assert.equal(a.askText, null, '文案一起清：' + JSON.stringify(a));
      return { hasAsk: a.hasAsk };
    });

    /* ── 5. 面板被移除 → 标记不残留 ─────────────────────────────────────── */
    await step('面板被移除 → 标记不残留', async () => {
      /* 先让它重新亮起来，再从工作区里拿掉 —— 走同一条"被移除就清"的路 */
      await setVerdict({ 'p-a': '等你确认这条' });
      await tick();
      const before = await snap();
      assert.equal(rowOf(before, 'p-a').hasAsk, true, '先亮起来：' + JSON.stringify(rowOf(before, 'p-a')));
      await js(`window.__removePanel('p-a')`);
      await tick();
      await setVerdict({ 'p-a': 'null' });
      await tick();
      const after = await snap();
      assert.equal(rowOf(after, 'p-a'), null, '面板拿掉后这一行也不在了：' + JSON.stringify(after.rows));
      return { removed: true, rows: after.rows.map((r) => r.name) };
    });

    const errors = await js(`window.__page.errors`);
    assert.deepEqual(errors, [], '页面里不该有未处理异常');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, report }, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'sidebar ask-stale test timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 60000);

  run().catch((error) => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

/* ── 静态护栏：接线上不许退回"读失败就当没有请求" ─────────────────────── */
test('接线：askState 的三态分开处理，只有「读到无请求」/「面板移除」能清标记', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/shell/SidebarMonitor.tsx'), 'utf8').replace(/\r\n/g, '\n');
  /** 注释里会讲旧写法，判代码前先剥掉注释 */
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const start = code.indexOf('const unitsByPanel = new Map<string, MonitorUnit>();');
  assert.ok(start > 0, '那段读审批快照的代码还在');
  const body = code.slice(start, code.indexOf('if (stale(gen)) return;', start));
  assert.ok(body.length > 0, '截到了那一批读值与发布的代码');

  /* 老写法：一 catch 就把 null 当成"没有请求" —— 绝对不许回来 */
  assert.equal(/askState\(id\)\.catch\(\(\)\s*=>\s*null\)/.test(body), false, '不许再把读取失败吞成"没有请求"');

  /* 三态：成功/失败分开；失败要留日志（不许静默） */
  assert.match(body, /\.then\(/, '要拿成功那一支');
  assert.match(body, /\(err: unknown\)/, '失败那一支要接住错误');
  assert.match(body, /console\.warn\(/, '读取失败要留痕，不许静默吞掉');

  /* 上一次读数缓存 + stale 标注 */
  assert.match(body, /lastAskRef\.current\[id\]/, '失败时要沿用上一次真正读到的那份');
  assert.match(body, /applyAsk\(u, knownAsk, true\)/, '沿用时要标 stale');
  assert.match(body, /if \(!res\.ask\)/, '「读到无请求」要单独一支');
  assert.match(body, /delete lastAskRef\.current\[id\]/, '只有「读到无请求」/「面板移除」能删掉缓存');

  /* 面板被移除也要清（否则那块面板回来时是旧读数） */
  assert.match(body, /if \(!unitsByPanel\.has\(id\)\) delete lastAskRef\.current\[id\]/, '不在列表里的面板要连缓存一起清');

  /* 缓存不许当批准依据：侧栏这一行没有批准入口（批准在面板里的 AskBar） */
  assert.equal(/askConfirm/.test(code), false, '侧栏不许自己拿去批准 —— 缓存只是显示');
});

test('真组件：读到 / 没读到 / 确实没有，三态各走各的（离屏 Electron）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-sidebar-ask-stale-'));

  /**
   * `panelAvatarUrl.ts` 用 `import.meta.glob`（vite 才有）—— 离屏打包里换成一张都没有的替身，
   * 组件会退回首字母字形，跟"美术还没出那一张"同一个分支。
   */
  const stubAvatars = {
    name: 'stub-panel-avatars',
    setup(build) {
      build.onResolve({ filter: /panelAvatarUrl$/ }, () => ({ path: 'panelAvatarUrl', namespace: 'stub-avatar' }));
      build.onLoad({ filter: /.*/, namespace: 'stub-avatar' }, () => ({
        contents: 'export function panelAvatarUrl() { return undefined; }\n',
        loader: 'js',
      }));
    },
  };

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'sidebar-ask-stale-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'),
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [stubAvatars],
    logLevel: 'silent',
  });

  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:;">
<style>html,body,#root{margin:0;height:100%;}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 120000, windowsHide: true,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const reportFile = path.join(box, 'result.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (!report || !report.ok) {
    throw new Error(JSON.stringify({ box, status: r.status, report, output: out.slice(-4000) }, null, 2));
  }
  fs.rmSync(box, { recursive: true, force: true });
  console.log('组件场景全过：' + JSON.stringify(report.report.steps.map((s) => s.name)));
});
