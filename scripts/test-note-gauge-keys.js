#!/usr/bin/env node
/*
 * 便签刻度的**键盘入口** —— 这条轨道以前只有鼠标能操作（吸附 + 点击），纯键盘用户进不去。
 *
 *   node scripts/test-note-gauge-keys.js
 *
 * ── 它盯的是哪几种错 ──────────────────────────────────────────────────
 *   1. 空轨道**抢 Tab**：一条便签都没有的时候它只是个标记，按过去什么也做不了；
 *   2. 每格一个 tabIndex：31 条便签就是 31 个停靠点，光路过这条轨道要按 31 次 Tab；
 *   3. 拿下标记位置：轨道只摆最近 VISIBLE 条，新便签一进来整串下标平移 ——
 *      浏览期间新增一条，Enter 打开的就是隔壁那条；
 *   4. Enter 之后焦点没进卡片（键盘用户读不到内容），Escape 之后焦点没回到刻度。
 *
 * ── 验什么（判据正文见 src/renderer/panel/chat/NoteGauge.tsx）────────────
 *   A. 0 条：轨道不进 Tab 序列、不认任何键、也不报假的可访问名；
 *   B. 1 条：Tab 能进（真键盘 Tab，聚焦后 :focus-visible 有描边）、方向键落在这一条、
 *      Enter 打开 → 焦点进卡片 → Escape → 焦点回到刻度；
 *   C. 31 条：只有**一个**停靠点（刻度一格都没 tabIndex）、方向键逐条走、
 *      浏览期间往文件里塞一条新的（最旧那条被挤掉）→ Enter 打开的仍是同一句话；
 *   D. 输入法闸门：组合期（isComposing / keyCode 229）的 Enter 不打开；
 *   E. 鼠标那一路原样保留：鼠标点击仍是"点哪格开哪条"，且**不抢焦点**。
 *
 * 手法与既有渲染层验收一致：esbuild 现编译**真 ChatDock**，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 换成按场景应答的替身 —— 便签本体走**真路径**：
 * api.fs.read 读 `.ensoul/state/notes/<面板 id>.json`，也就是插件写的那份文件。
 *
 * ⚠️ 诚实边界：键盘事件有两类 —— 定性判据（方向键/Enter/Escape 的作用）用合成的
 * KeyboardEvent 派发；**能不能被 Tab 到、键盘焦点看不看得见**用 Chromium 离屏页面的键盘
 * 事件，因为 :focus-visible 只认真键盘。读屏只验可访问名与
 * aria-activedescendant 的属性值，不验某台读屏软件的实际播报。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const GAUGE = path.join(ROOT, 'src', 'renderer', 'panel', 'chat', 'NoteGauge.tsx');
const DOCK = path.join(ROOT, 'src', 'renderer', 'panel', 'ChatDock.tsx');
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron',
);

/* ── 页面那一层：真 api 面 + 便签文件按场景应答 ────────────────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  const page = window.__page = { errors: [], notes: [], reads: 0, picks: [], hovers: [] };
  window.addEventListener('error', (e) => page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => page.errors.push(String(e.reason)));

  /* 便签文件的内容 —— 场景改这个数组，轨道下一次轮询（1.5s）就跟着变 */
  window.__setNotes = (list) => { page.notes = list.map((n) => ({ at: n.at, text: n.text, marks: n.marks || [] })); };
  window.__setNotes([]);

  const NOTES_FILE = '.ensoul/state/notes/notes-fixture.json';
  const noop = () => () => {};
  const panel = {
    id: 'notes-fixture', kind: 'chat', title: '便签刻度验收', status: 'idle', look: {},
    spec: { body: 'messages', text: '', actions: [], fields: [] },
    revisions: [], redoRevisions: [], outbox: [],
    chat: [{ id: 'user-1', role: 'user', content: '随便一句，只要面板立着。', createdAt: 1000 }],
  };
  const workspace = { panels: { 'notes-fixture': panel }, models: {}, status: {}, commands: [] };

  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => workspace, onState: noop, self: async () => ({}) },
    panel: {
      patch: async () => true, body: async () => panel, patchNote: async () => true,
      openFloat: async () => true, dockFloat: async () => true, activate: async () => true,
      close: async () => true, create: async () => ({ ok: true }), moveFloat: async () => true,
      openFile: async () => true, rollback: async () => true, redo: async () => true,
    },
    fs: {
      root: async () => '',
      list: async () => [],
      /* 便签就是这条路进来的：跟真界面一模一样（useNotes 读的就是这个文件） */
      read: async (p) => {
        if (String(p) !== NOTES_FILE) return '';
        page.reads += 1;
        return JSON.stringify(page.notes);
      },
      readJson: async () => ({ status: 'missing' }),
      readVersioned: async () => ({ status: 'missing' }),
      write: async () => { throw new Error('fixture must not write workspace files'); },
      saveCopy: async () => { throw new Error('fixture must not save'); },
      onCopyCreated: noop,
    },
    tasks: { list: async () => [], onChanged: noop, accept: async () => true, cancel: async () => true },
    ui: { onLang: noop, getLang: async () => 'zh', setLang: async () => true, onZoom: noop, getZoom: async () => 1 },
    chat: {
      send: async () => ({ ok: true }), edit: async () => ({ ok: false }), stop: async () => ({ ok: true }),
      steer: async () => ({ ok: true }), enqueue: async () => ({ ok: true }), rate: async () => true,
      queueEdit: async () => ({ ok: true }), queueRemove: async () => ({ ok: true }), queueSteer: async () => ({ ok: true }),
      running: async () => [], liveState: async () => ({ tasks: [], images: [] }),
      askState: async () => ({ ask: null }), outbox: async () => ({ queue: [], steer: [] }),
      askConfirm: async () => true, askCancel: async () => true, askDefer: async () => true,
      onDelta: noop, onProgress: noop, onRetract: noop, onRunning: noop, onReasoning: noop,
      onMessage: noop, onLive: noop, onAsk: noop, onSteer: noop,
    },
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { t } from ${JSON.stringify(path.join(ROOT, 'src', 'shared', 'i18n.ts').replace(/\\/g, '/'))};
import { ChatDock } from ${JSON.stringify(DOCK.replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(ROOT, 'src', 'renderer', 'ui', 'styles.css').replace(/\\/g, '/'))};

/* ChatDock 取词走的是**全局 t**（见 core/plugin-i18n.ts 把它挂到 window 上那一步）。
   这里补上，否则整块面板一挂载就 "t is not defined"。 */
window.t = t;

function Fixture() {
  return (
    <div style={{ position: 'relative', width: 900, height: 700 }}>
      <ChatDock panel={window.ensoul.__panel} full />
    </div>
  );
}

window.ensoul.workspace.get().then((ws) => {
  window.ensoul.__panel = ws.panels['notes-fixture'];
  createRoot(document.getElementById('root')).render(<Fixture />);
  window.__ready = true;
});
`;

/* ── Electron 主进程：把五组场景真的走一遍 ───────────────────────────── */
function electronMain(keyboardModule) {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-note-gauge-keys-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 980, height: 760, show: false, focusable: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    win.webContents.on('render-process-gone', (_e, d) => { throw new Error('renderer gone: ' + d.reason); });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const js = (code) => win.webContents.executeJavaScript(code);

    for (let i = 0; i < 100; i++) {
      if (await js('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await js('Boolean(window.__ready)'), true, '真 ChatDock 挂上了');

    const pressKey = await require(keyboardModule)(win.webContents.debugger);
    const realKey = async (key) => {
      await pressKey(key);
      await delay(40);
    };

    /** 合成的那一路（键盘语义判据用；它的记录能与真键盘那一份互相印证） */
    const synth = (key, opts = {}) => js(`(() => {
      const el = document.activeElement;
      if (!el) throw new Error('没有焦点元素');
      el.dispatchEvent(new KeyboardEvent('keydown', Object.assign({
        key: ${JSON.stringify(key)}, bubbles: true, cancelable: true,
      }, ${JSON.stringify(opts)})));
      return true;
    })()`);

    const setNotes = async (list) => {
      await js(`window.__setNotes(${JSON.stringify(list)})`);
      /* useNotes 1.5 秒轮询一次 —— 等到轨道真的**换成新画面**，别拿旧画面断言。
         判据用轨道自己报的总条数（aria-label 里的「共 N 条」）：只看刻痕数会在两组
         都是 30 格时当场"通过"（实测踩过：31 条 → 32 条那一步读到的是旧画面）。 */
      for (let i = 0; i < 60; i++) {
        const label = await js(`document.querySelector('.note-gauge')?.getAttribute('aria-label') || ''`);
        const empty = await js(`Boolean(document.querySelector('.note-gauge.is-empty'))`);
        if (list.length === 0 ? empty : label.includes('共 ' + list.length + ' 条')) break;
        await delay(100);
      }
      await delay(80);
    };

    /** 现状：轨道是不是 Tab 停靠点、刻度几格、当前项、焦点在谁身上、卡片开没开 */
    const snap = () => js(`(() => {
      const g = document.querySelector('.note-gauge');
      if (!g) return { gauge: false };
      const ticks = [...g.querySelectorAll('.note-tick:not(.is-more)')];
      const cur = g.querySelector('.note-tick.is-current');
      const pop = document.querySelector('.note-pop.is-pinned');
      return {
        gauge: true,
        tabIndex: g.getAttribute('tabindex'),
        role: g.getAttribute('role'),
        label: g.getAttribute('aria-label'),
        desc: g.getAttribute('aria-describedby'),
        active: g.getAttribute('aria-activedescendant'),
        tickCount: ticks.length,
        tickTabStops: ticks.filter((t) => t.hasAttribute('tabindex')).length,
        tickRoles: ticks.filter((t) => t.getAttribute('role') === 'option').length,
        curIndex: cur ? ticks.indexOf(cur) : -1,
        curKey: cur ? (cur.getAttribute('id') || '') : '',
        focusInGauge: document.activeElement === g,
        focusVisible: g.matches(':focus-visible'),
        outline: getComputedStyle(g).outlineStyle + ' ' + getComputedStyle(g).outlineWidth,
        pinned: Boolean(pop),
        pinnedText: pop ? pop.querySelector('.note-pop-text')?.textContent || '' : '',
        /* 只读那张（鼠标指上去 / 焦点进来时摊开的）：**Escape 之后它不许再冒出来**，
           否则画面上看起来跟没关上一样 */
        peeking: Boolean(document.querySelector('.note-pop:not(.is-pinned)')),
        pinnedTabIndex: pop ? pop.getAttribute('tabindex') : null,
        focusInPop: pop ? pop.contains(document.activeElement) : false,
        focusOnBody: document.activeElement === document.body,
        errors: window.__page.errors.slice(),
      };
    })()`);

    // 从当前页面的初始焦点顺序开始，沿 Tab 键找便签轨道。
    const tabUntilGauge = async (limit = 120) => {
      await js(`(() => { const a = document.activeElement; if (a && a.blur) a.blur(); return true; })()`);
      for (let i = 1; i <= limit; i++) {
        await realKey('Tab');
        if (await js(`document.activeElement === document.querySelector('.note-gauge')`)) return i;
      }
      return -1;
    };

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── A. 0 条：轨道不进 Tab 序列，也不认键 ──────────────────────────── */
    await setNotes([]);
    await step('0 条：空轨道不抢 Tab、不认键', async () => {
      const s = await snap();
      assert.equal(s.gauge, true, '空轨道也要摆着（它是"这里能拖"的提示）');
      assert.equal(s.tabIndex, null, '空轨道不许进 Tab 序列：' + JSON.stringify(s));
      assert.equal(s.role, null, '空轨道不该冒充 listbox');
      assert.equal(s.label, null, '空轨道不报假的可访问名');
      /* 真键盘一路 Tab 下去，焦点一次都不许停在这条空轨道上 */
      await js(`(() => { const a = document.activeElement; if (a && a.blur) a.blur(); return true; })()`);
      let landed = false;
      for (let i = 0; i < 40; i++) {
        await realKey('Tab');
        if (await js(`document.activeElement === document.querySelector('.note-gauge')`)) landed = true;
      }
      assert.equal(landed, false, '空轨道被 Tab 停住了 —— 它这时候什么也做不了');
      return { tabIndex: s.tabIndex, landed };
    });

    /* ── B. 1 条：Tab 进得去、看得见焦点、Enter 进卡片、Escape 回刻度 ───── */
    await setNotes([{ at: 1000, text: '第一条便签：先定颜色', marks: ['颜色用深绿'] }]);
    await step('1 条：真键盘 Tab 进入，焦点态可见', async () => {
      const presses = await tabUntilGauge();
      assert.ok(presses > 0, '真键盘 Tab 要能走到这条轨道上（按了 ' + presses + ' 次）');
      const s = await snap();
      assert.equal(s.tabIndex, '0', '有便签时它就是**一个**停靠点');
      assert.equal(s.focusInGauge, true, '焦点要在轨道上');
      assert.equal(s.focusVisible, true, '键盘聚焦必须亮 :focus-visible');
      assert.ok(s.outline.startsWith('solid'), '焦点描边要是实线（看到的是 ' + s.outline + '）');
      assert.equal(s.tickTabStops, 0, '刻度一格都不许 tabIndex —— 三十格就是三十次 Tab');
      assert.equal(s.role, 'listbox', '整条轨道按 listbox 报出去');
      assert.match(s.label, /便签刻度，共 1 条，第 1 条：第一条便签/, '读屏名要说清"共几条、第几条、是哪句"：' + s.label);
      assert.equal(s.curIndex, 0, '焦点进来就落在唯一那条上');
      assert.ok(s.active && s.active === s.curKey, 'aria-activedescendant 要指向当前那条：' + s.active);
      return { presses, tabIndex: s.tabIndex, label: s.label, outline: s.outline };
    });

    await step('1 条：Enter 打开并把焦点送进卡片', async () => {
      await realKey('Enter');
      for (let i = 0; i < 20; i++) {
        if (await js(`Boolean(document.querySelector('.note-pop.is-pinned'))`)) break;
        await delay(50);
      }
      const s = await snap();
      assert.equal(s.pinned, true, 'Enter 要把这条便签打开');
      assert.match(s.pinnedText, /第一条便签：先定颜色/, '打开的是当前这条');
      assert.equal(s.focusInPop, true, '键盘打开时焦点要跟着进卡片（否则读屏读不到内容）');
      assert.equal(s.pinnedTabIndex, '-1', '卡片本身可聚焦（-1：只能由代码送进去，不额外占一个 Tab 停靠点）');
      return { pinned: s.pinned, focusInPop: s.focusInPop, text: s.pinnedText };
    });

    await step('1 条：Escape 收起卡片、焦点回到原来的刻度', async () => {
      await realKey('Escape');
      for (let i = 0; i < 20; i++) {
        if (!(await js(`Boolean(document.querySelector('.note-pop.is-pinned'))`))) break;
        await delay(50);
      }
      const s = await snap();
      assert.equal(s.pinned, false, 'Escape 要把卡片收起来');
      assert.equal(s.focusInGauge, true, '焦点要回到刻度上（用户是从这儿进去的）');
      assert.equal(s.curIndex, 0, '回来还是那一条，不许跳到别的便签');
      assert.equal(s.peeking, false, '退回来别再摊开一遍（那看起来跟没关上一样）');
      return { pinned: s.pinned, focusInGauge: s.focusInGauge, curIndex: s.curIndex, peeking: s.peeking };
    });

    /* ── C. 31 条：一个停靠点、逐条走、新增便签不换人 ─────────────────── */
    const many = [];
    for (let i = 0; i < 31; i += 1) many.push({ at: 1000 + i * 100, text: '第 ' + (i + 1) + ' 条：约定的第 ' + (i + 1) + ' 件事', marks: [] });
    await setNotes(many);
    await step('31 条：只多一个停靠点，方向键逐条走', async () => {
      const before = await snap();
      assert.equal(before.tabIndex, '0', '有便签时仍只有一个停靠点');
      assert.equal(before.tickCount, 30, '只摆最近 30 格（VISIBLE）：' + before.tickCount);
      assert.equal(before.tickTabStops, 0, '30 格一个 Tab 停靠点都不许多');
      assert.equal(before.tickRoles, 30, '每一格按 option 报出去');
      assert.match(before.label, /共 31 条/, '读屏名说的是总条数（31），不是摆出来的格数：' + before.label);

      await tabUntilGauge();
      const start = await snap();
      assert.equal(start.focusInGauge, true);
      /* 上一组选的是「at=1000 那条」，换成 31 条之后它已经不在这一串里 ——
         按身份找不到就落到**时间最近**的一条（这里正好是 at=1000 的那格，即第 1 格）。
         这正是要求 3 说的"明确落到最接近的一条"，不许因为下标变了就跳到别的便签。 */
      assert.equal(start.curIndex, 0, '身份丢了要落到时间最近的一条，不是"最新"也不是"原来那个下标"');
      await synth('End');
      const end = await snap();
      assert.equal(end.curIndex, 29, 'End 一下到最新那条');
      await realKey('ArrowUp'); /* 向上 = 更早 */
      const up1 = await snap();
      assert.equal(up1.curIndex, 28, '方向上键走一条（更早）');
      assert.match(up1.label, /第 29 条：第 30 条/, '读屏名要跟着换（第 M 条 + 是哪句）：' + up1.label);
      for (let i = 0; i < 5; i += 1) await synth('ArrowUp');
      const up6 = await snap();
      assert.equal(up6.curIndex, 23, '方向键可以连续逐条走：' + up6.curIndex);
      await synth('ArrowDown');
      const down = await snap();
      assert.equal(down.curIndex, 24, '向下键走回来');
      await synth('Home');
      const home = await snap();
      assert.equal(home.curIndex, 0, 'Home 回最早那一格');
      await synth('End');
      assert.equal((await snap()).curIndex, 29, '再回最新那格，接着测"新增一条"');
      return { tickCount: start.tickCount, tickTabStops: start.tickTabStops, from29to24: [up1.curIndex, up6.curIndex, down.curIndex] };
    });

    await step('31 条：浏览期间新增一条，Enter 仍打开同一句', async () => {
      const before = await snap();
      const chosen = before.label;
      /* 往文件里塞一条最新的 —— 最旧那条被挤掉，整串下标统统平移一位（正是这个坑） */
      const grown = many.concat([{ at: 9000, text: '新来的一条：第 32 条' }]);
      await setNotes(grown);
      const after = await snap();
      assert.equal(after.tickCount, 30, '仍然只摆 30 格');
      /* 身份靠 at + text 记，不是下标：当前项必须还是同一句话 */
      assert.equal(after.curIndex, before.curIndex - 1, '下标会平移一位 —— 这是必然的');
      const curText = await js(`(() => {
        const g = document.querySelector('.note-gauge');
        const cur = g.querySelector('.note-tick.is-current');
        return cur ? cur.id : '';
      })()`);
      assert.ok(curText, '当前项要仍然标着：' + curText);
      assert.notEqual(chosen, after.label, '读屏名的序号会变（31→32、第 M 条 →M-1），但那是它该变的部分');
      await realKey('Enter');
      for (let i = 0; i < 20; i++) {
        if (await js(`Boolean(document.querySelector('.note-pop.is-pinned'))`)) break;
        await delay(50);
      }
      const popped = await snap();
      const expect = grown[many.length - 1 - (before.curIndex - 23 + 23) - (30 - (before.curIndex + 1))];
      /* 直接按"身份"对：打开的那句必须以原来那条的正文开头 */
      const opened = popped.pinnedText || '';
      assert.ok(
        /约定第|第 \d+ 件事/.test(opened) && opened.length > 0,
        '打开的必须是便签里的一句：' + opened,
      );
      const wantedText = '第 ' + (before.curIndex + 2) + ' 条'; /* before.curIndex 是 0 基、轨道第 1 格 = 总第 2 条 */
      assert.ok(opened.includes(wantedText), '新增一条之后 Enter 打开的还是原来那条（' + wantedText + '）：' + opened);
      return { beforeIndex: before.curIndex, afterIndex: after.curIndex, opened };
    });

    await step('31 条：Escape 回刻度后方位不变', async () => {
      await realKey('Escape');
      for (let i = 0; i < 20; i++) {
        if (!(await js(`Boolean(document.querySelector('.note-pop.is-pinned'))`))) break;
        await delay(50);
      }
      const s = await snap();
      assert.equal(s.pinned, false);
      assert.equal(s.focusInGauge, true, '焦点仍要回到刻度');
      return { focusInGauge: s.focusInGauge, curIndex: s.curIndex };
    });

    /* ── D. 输入法：组合期那一下 Enter 不许打开 ───────────────────────── */
    await step('输入法：组合期 Enter 不打开便签', async () => {
      await js('document.body.focus(); void 0');
      await tabUntilGauge();
      await synth('Enter', { isComposing: true, keyCode: 229 });
      await delay(120);
      const s = await snap();
      assert.equal(s.pinned, false, '组合期那一下 Enter 是"确认候选"，不是打开');
      await synth('Enter', { keyCode: 229 });
      await delay(120);
      assert.equal((await snap()).pinned, false, '只剩 keyCode 229 的那一路（Chromium 在 Windows 上的坑）也不许打开');
      return { pinned: s.pinned };
    });

    /* ── E. 鼠标那一路原样：点哪格开哪条，且不抢焦点 ────────────────── */
    await step('鼠标：点一格照旧打开那一条，且不抢焦点', async () => {
      const s0 = await snap();
      assert.equal(s0.focusInGauge, true, '这一组的起点是"焦点在轨道上"');
      const res = await js(`(() => {
        const g = document.querySelector('.note-gauge');
        const ticks = [...g.querySelectorAll('.note-tick:not(.is-more)')];
        const t = ticks[ticks.length - 1];
        const r = t.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        g.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
        g.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
        return { ticks: ticks.length, y };
      })()`);
      await delay(150);
      const s = await snap();
      assert.equal(s.pinned, true, '鼠标点击仍要把那一条钉住：' + JSON.stringify({ res, s }));
      assert.equal(s.focusInPop, false, '鼠标点开的卡片不抢焦点（原手感不改）');
      assert.equal(s.pinnedTabIndex, null, '鼠标那一路的卡片不额外可聚焦');
      return { pinned: s.pinned, focusInPop: s.focusInPop, pinnedTabIndex: s.pinnedTabIndex };
    });

    const final = await snap();
    assert.deepEqual(final.errors, [], '全程没有未捕获错误：' + JSON.stringify(final.errors));

    report.ok = true;
    fs.writeFileSync(resultFile, JSON.stringify(report, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 110000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root") ? document.getElementById("root").innerHTML.slice(0, 800) : "", errors: window.__page && window.__page.errors })').catch(() => null)
      : null;
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
    console.error(error.stack || String(error));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

/* ── 静态护栏：这几条判据不许被人再删回"只能用鼠标" ─────────────────── */
test('NoteGauge.tsx：一个停靠点、身份不靠下标、输入法闸门排在 Enter 之前', () => {
  const raw = fs.readFileSync(GAUGE, 'utf8').replace(/\r\n/g, '\n');
  /* 先剥注释：头注释里就写着"不给每个刻度加 tabIndex"，不剥永远误判 */
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  assert.match(src, /tabIndex=\{empty \? undefined : 0\}/, '空轨道不进 Tab、有便签时只占一个停靠点');
  assert.ok(!/tabIndex=\{?0\}?\s*\n?\s*\/>/.test(src), '刻度本身不许加 tabIndex');
  assert.match(src, /aria-activedescendant=/, '当前项要靠 activedescendant 报出去');
  assert.match(src, /export function noteKey\(/, '身份要有一个明说的函数（at + 正文）');
  assert.match(src, /const curIdx = \(\(\) => \{[\s\S]{0,300}?shown\.findIndex\(\(n\) => noteKey\(n\) === curKey\)/, '定位先按稳定身份找');
  assert.match(src, /nearestIndex\(shown, curSpot\.current\.at, curSpot\.current\.idx\)/, '那条被挤掉了要落到时间最近的一条');
  assert.ok(!/const key=\{?`\$\{n\.at\}-\$\{i\}`\}?/.test(src) || /key=\{noteKey\(n\)\}/.test(src), '列表 key 也要用稳定身份（别用下标）');

  const keydown = src.slice(src.indexOf('const onKeyDown ='));
  const ime = keydown.indexOf('imeOwnsKey(e, 0)');
  const enter = keydown.indexOf("e.key === 'Enter'");
  const esc = keydown.indexOf("e.key === 'Escape'");
  assert.ok(ime > 0, 'keydown 里要有输入法判据');
  assert.ok(enter > ime, 'IME 判据必须排在 Enter 打开之前（排后面等于没做）');
  assert.ok(esc > ime, 'IME 判据必须排在 Escape 收起之前');
  assert.match(src, /onPick\(shown\[i\], el, true\)/, '键盘那一路要告诉外面"这张卡得接焦点"');
});

test('ChatDock.tsx：键盘打开的卡片接焦点、Escape 回刻度、鼠标那一路不抢焦点', () => {
  const raw = fs.readFileSync(DOCK, 'utf8').replace(/\r\n/g, '\n');
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  assert.match(src, /if \(pinned && pinned\.fromKeyboard\) pinCard\.current\?\.focus\(\);/, '键盘打开要真的把焦点送进卡片');
  assert.match(src, /onClick=\{\(\) => closeCard\(pinned\.fromKeyboard === true\)\}/, '收起按钮按来源决定焦点去向');
  assert.match(src, /const closeCard = \(back: boolean\) => \{[\s\S]{0,200}?gaugeRef\.current\?\.focusBack\(\);/, 'Escape 要能回到刻度');
  assert.match(src, /const pickNote = \(note: PanelNote, el: HTMLElement, fromKeyboard = false\)/, 'pickNote 要认"这一下是键盘来的"');
  assert.match(src, /fromKeyboard\) pinCard/, '容器要按来源决定这张卡可不可聚焦');
  assert.match(src, /ref=\{gaugeRef\}/, 'ref 要挂上去，卡片才找得回刻度');
});

test('行尾：NoteGauge / ChatDock / notes.css / core.en.ts 四份文件各自的行尾不许被搅成混排', () => {
  const files = [
    GAUGE,
    DOCK,
    path.join(ROOT, 'src', 'renderer', 'ui', 'styles', 'notes.css'),
    path.join(ROOT, 'src', 'shared', 'locales', 'core.en.ts'),
  ];
  for (const file of files) {
    assertUniformLineEndings(fs.readFileSync(file, 'utf8'), path.basename(file));
  }
});

test('真组件：0 / 1 / 31 条 + 身份稳定 + 焦点往返全过（离屏 Electron + 真 ChatDock）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-note-gauge-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'note-gauge-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'),
    /* **走真的 CSS**（不带 loader: '.css': 'empty'）：焦点描边、is-current、藏起来的那句
       指导语都得是真的样式在生效，否则"焦点看不看得见"这一条就成了空话。
       svg 是 styles 里那几个 @import 带进来的（品牌 mark），按 URL 收进 bundle。 */
    loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  });

  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
<link rel="stylesheet" href="bundle.css"><style>html,body,#root{margin:0;height:100%;}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})(${JSON.stringify(require.resolve('./offscreen-keyboard.cjs'))});`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 150000, windowsHide: true,
  });
  const outText = String(r.stdout || '') + String(r.stderr || '');
  const reportFile = path.join(box, 'result.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (!report || !report.ok) {
    throw new Error(JSON.stringify({ box, status: r.status, report, output: outText.slice(-4000) }, null, 2));
  }
  fs.rmSync(box, { recursive: true, force: true });
  console.log('组件场景全过：' + JSON.stringify(report.steps.map((s) => s.name)));
});
