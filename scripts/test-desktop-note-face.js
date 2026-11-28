#!/usr/bin/env node
/*
 * 桌面便签**脸**上的三条行为自检 —— widget-dock 的 panel.tsx 里那张便签。
 *
 *   node scripts/test-desktop-note-face.js
 *
 * 守的是什么（建议 20261126-0141 的验收项，都发生在界面上，单元测试里那条验不到）：
 *   ① **没改字就失焦不提交**：从前每次失焦都会把整份配置回写一遍；
 *   ② **提交只报这一段**：送出去的是「节点路径 + 文本 + 开始编辑时读到的那格原文」，
 *      不是整份配置 —— 主进程据此定点合并（见 shared/desktop-note）；
 *   ③ 主进程回 conflict / missing 时**草稿留在本地**、界面说清楚，绝不整份回退。
 *
 * 跑法：离屏 Electron + 真 React + 真 DOM，把 `patchNote` 换成一个可编程的假实现，
 * 直接驱动 textarea 的 input / blur，断言"发出了什么、界面变成了什么"。
 * 不碰真工作区、不发网络请求。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const FACE = path.join(ROOT, 'plugins', 'widget-dock', 'panel.tsx');
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

/** 一份"时钟 + 便签"的组合组件 —— 正是建议书说的高风险形态 */
const DOC = (clockTitle, noteText) => JSON.stringify({
  protocol: 'ensoul.desktop-ui.v1',
  root: {
    component: 'column',
    props: {},
    children: [
      { component: 'clock', props: { title: clockTitle } },
      { component: 'note', props: { text: noteText } },
    ],
  },
});

/*
 * 页面里的桩：patchNote 记录每一笔调用，并可以逐笔指定结局。
 * 关键断言都读 window.__calls / window.__lastResult —— 它们是"外面真收到了什么"的唯一证据。
 */
const fixtureMock = `
(() => {
  window.__errors = [];
  window.addEventListener('error', (e) => window.__errors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));

  window.__calls = [];
  window.__results = [];          // 逐笔预置的结局（空了就回 { ok: true, changed: true }）
  window.__pushResult = (r) => window.__results.push(r);
  window.__snap = () => ({
    calls: window.__calls.slice(),
    notes: Array.from(document.querySelectorAll('.dui-note textarea')).map((el) => el.value),
    issue: document.querySelector('.dui-note-issue') ? document.querySelector('.dui-note-issue').textContent : null,
    issueButtons: Array.from(document.querySelectorAll('.dui-note-issue button')).map((el) => el.textContent),
    orphans: Array.from(document.querySelectorAll('.dui-drafts textarea')).map((el) => el.value),
    orphanLabel: document.querySelector('.dui-drafts .dui-label') ? document.querySelector('.dui-drafts .dui-label').textContent : null,
    errors: window.__errors.slice(),
  });
  /** 往便签里打一段字（模拟用户输入：走 input 事件，React 的 onChange 才认） */
  window.__type = (text) => {
    const el = document.querySelector('.dui-note textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  /**
   * 聚焦 / 失焦：**直接派 focusin / focusout**（React 17+ 的 onFocus / onBlur 就挂在它们上面）。
   *
   * 为什么不用 el.focus() / el.blur()：离屏窗口（offscreen + show:false）不是前台窗口，
   * 真实焦点转移在这条路里是不可靠的 —— 那会让"没改字不提交"这类断言**假绿**。
   * 事件一发，判据与真按一次 Tab 完全一致。
   */
  window.__focus = () => {
    const el = document.querySelector('.dui-note textarea');
    el.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  };
  window.__blur = () => {
    const el = document.querySelector('.dui-note textarea');
    el.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import DesktopUI from ${JSON.stringify(FACE.replace(/\\/g, '/'))};

/*
 * patchNote 的桩：**把每一笔都记下来**，结局按预置队列给。
 * 这是本测试的核心断言面 —— 界面到底发出去了什么、主进程回了什么之后它怎么反应。
 */
function patchNote(panelId, path, value, baseline) {
  return new Promise((resolve) => {
    window.__calls.push({ panelId, path, value, baseline });
    const preset = window.__results.length ? window.__results.shift() : { ok: true, changed: true };
    setTimeout(() => resolve(preset), 0);
  });
}

function mount(text) {
  const panel = {
    id: 'note-probe', kind: 'desktop-ui', title: '桌面组件',
    spec: { body: 'messages', systemPrompt: '', actions: [], fields: [], text },
    look: { accent: '#5b8cff', density: 'normal', showChat: true },
    chat: [],
  };
  const host = document.getElementById('root');
  if (!window.__root) window.__root = createRoot(host);
  window.__render = (next) => window.__root.render(
    <DesktopUI panel={{ ...panel, spec: { ...panel.spec, text: next ?? text } }} setText={() => {}} patchNote={(p, v, b) => patchNote(panel.id, p, v, b)} />,
  );
  window.__render(text);
}
window.__mount = mount;
mount(${JSON.stringify(DOC('上午', '旧便签'))});
setTimeout(() => { window.__ready = true; }, 0);
`;

function electronMain() {
  /* eslint-disable no-undef */
  const { app, BrowserWindow, session } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  /*
   * 这段函数是 **toString() 之后丢进临时目录里跑的**，外面的 DOC 在那儿不存在 ——
   * 必须自己带一份（同样的形状：时钟 + 便签的组合组件）。
   */
  const DOC = (clockTitle, noteText) => JSON.stringify({
    protocol: 'ensoul.desktop-ui.v1',
    root: {
      component: 'column',
      props: {},
      children: [
        { component: 'clock', props: { title: clockTitle } },
        { component: 'note', props: { text: noteText } },
      ],
    },
  });

  app.setName('ensoul-desktop-note-face');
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
      width: 420, height: 460, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, m) => console.log(m));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const js = (code) => win.webContents.executeJavaScript(code);
    for (let i = 0; i < 60; i++) {
      if (await js('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await js('Boolean(window.__ready)'), true, '便签脸要挂上');
    const settle = () => delay(60);
    const reports = [];

    /* ── ① 没改字就失焦：一笔都不许发 ── */
    let s = await js('window.__snap()');
    assert.deepEqual(s.notes, ['旧便签'], '便签原文要渲染出来，实际 ' + JSON.stringify(s.notes));
    await js('window.__focus()');
    await js('window.__blur()');
    await settle();
    s = await js('window.__snap()');
    assert.deepEqual(s.calls, [], '没改字就失焦不该发出任何一笔 patchNote，实际 ' + JSON.stringify(s.calls));
    reports.push({ scenario: 'idle-blur', calls: s.calls.length });

    /* ── ② 改了字再失焦：只报这一段 —— 路径 + 文本 + 开始编辑时那一格的原文 ── */
    await js('window.__focus()');
    await js('window.__type("我的草稿")');
    await settle();
    await js('window.__blur()');
    await settle();
    s = await js('window.__snap()');
    assert.equal(s.calls.length, 1, '改过字要发一笔，实际 ' + s.calls.length);
    assert.deepEqual(s.calls[0].path, [1], '报的是便签那个节点（根 column 的第 1 个子节点）');
    assert.equal(s.calls[0].value, '我的草稿');
    assert.equal(s.calls[0].baseline, '旧便签', '基线是**开始编辑那一刻这一格**的原文');
    reports.push({ scenario: 'submit-once', call: s.calls[0] });

    /* ── ②b 别的组件在这期间被改（广播新配置）：手上这份草稿不许被盖掉 ── */
    await js(`window.__render(${JSON.stringify(DOC('下午', '旧便签'))})`);
    await settle();
    s = await js('window.__snap()');
    assert.deepEqual(s.notes, ['我的草稿'], '时钟标题变了，但正在编辑的便签内容不许被广播盖掉');
    // 时钟那一格确实换了（否则说明这条广播根本没送到）
    const clockTitle = await js('document.querySelector(".dui-clock .dui-label") ? document.querySelector(".dui-clock .dui-label").textContent : ""');
    assert.equal(clockTitle, '下午', '同面板别的组件照常显示新值');
    reports.push({ scenario: 'broadcast-during-typing', note: s.notes[0], clock: clockTitle });

    /* ── ③ 主进程回 conflict：草稿留着、原地提示、不整份回退 ── */
    // 让界面先回到"主进程那一版"，再模拟一次冲突的提交
    await js(`window.__render(${JSON.stringify(DOC('下午', '旧便签'))})`);
    await js('window.__pushResult({ ok: false, reason: "conflict", current: "别处的版本" })');
    await js('window.__focus()');
    await js('window.__type("我的第二稿")');
    await settle();
    await js('window.__blur()');
    await settle();
    s = await js('window.__snap()');
    assert.equal(s.calls.length, 2, '冲突也是"发过一笔"');
    assert.deepEqual(s.notes, ['我的第二稿'], '冲突之后草稿必须还在输入框里');
    assert.ok(s.issue && s.issue.includes('别处的版本'), '要提示"在别处已被改成…"，实际 ' + JSON.stringify(s.issue));
    assert.deepEqual(s.issueButtons, ['用我的', '用别处的'], '两条出路都要给');
    reports.push({ scenario: 'conflict', note: s.notes[0], issue: s.issue });

    /* ── ③b 冲突时失焦不自动重投（要不要覆盖别处那一版由用户按按钮定） ── */
    await js('window.__focus()');
    await js('window.__blur()');
    await settle();
    s = await js('window.__snap()');
    assert.equal(s.calls.length, 2, '冲突状态下单纯失焦不许再撞一次');
    // 按「用我的」：明确覆盖这一格（不带基线）
    await js('window.__pushResult({ ok: true, changed: true })');
    await js('Array.from(document.querySelectorAll(".dui-note-issue button")).find(b => b.textContent === "用我的").click()');
    await settle();
    s = await js('window.__snap()');
    assert.equal(s.calls.length, 3, '「用我的」要真发一笔');
    assert.equal(s.calls[2].baseline, null, '明确覆盖 = 不带基线');
    assert.equal(s.calls[2].value, '我的第二稿');
    assert.equal(s.issue, null, '写成了提示条要收起来，实际 ' + JSON.stringify(s.issue));
    reports.push({ scenario: 'force-mine', call: s.calls[2] });

    /* ── ④ 节点已被移除（missing）：不复活它，草稿单独摆出来 ── */
    // 先把主进程的结局预置成 missing，再失焦提交一笔 —— 模拟"编辑期间那张便签被别处删掉了"
    await js('window.__pushResult({ ok: false, reason: "missing" })');
    await js('window.__focus()');
    await js('window.__type("节点没了之后的草稿")');
    await settle();
    await js('window.__blur()');
    await settle();
    s = await js('window.__snap()');
    assert.equal(s.calls.length, 4, '这一笔要真发出去（否则验不到失败路径）');
    await js(`window.__render(${JSON.stringify(JSON.stringify({ protocol: 'ensoul.desktop-ui.v1', root: { component: 'clock', props: { title: '上午' } } }))})`);
    await settle();
    let orphan = await js('window.__snap()');
    assert.deepEqual(orphan.notes, [], '便签节点没了，界面上不该凭空冒出一个来');
    assert.equal(orphan.orphans.length, 1, '那份没写进去的草稿要摆出来（不是悄悄丢掉）');
    assert.equal(orphan.orphans[0], '节点没了之后的草稿');
    assert.ok(orphan.orphanLabel && orphan.orphanLabel.includes('已经不在了'), '要说清为什么没写进去，实际 ' + JSON.stringify(orphan.orphanLabel));
    reports.push({ scenario: 'orphan-draft', orphan: orphan.orphans[0] });

    /* 丢弃草稿 → 那块条子收掉（不往任何地方写） */
    await js('Array.from(document.querySelectorAll(".dui-drafts-actions button")).find(b => b.textContent === "丢弃草稿").click()');
    await settle();
    orphan = await js('window.__snap()');
    assert.equal(orphan.orphans.length, 0);

    s = await js('window.__snap()');
    assert.deepEqual(s.errors, [], '页面里不该有未处理异常：' + JSON.stringify(s.errors));

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, reports }, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'desktop note face test timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 30000);

  run().catch((error) => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
  /* eslint-enable no-undef */
}

assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-desktop-note-face-'));
esbuild.buildSync({
  stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'note-fixture.tsx', loader: 'tsx' },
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
const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], { cwd: box, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
const out = String(r.stdout || '') + String(r.stderr || '');
const reportFile = path.join(box, 'result.json');
const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
if (!report || !report.ok) {
  throw new Error(JSON.stringify({ box, status: r.status, report, output: out.slice(-4000) }, null, 2));
}
fs.rmSync(box, { recursive: true, force: true });
console.log('✓ 便签脸：' + JSON.stringify(report.reports));
