#!/usr/bin/env node
/*
 * 锁定悬浮面板的键盘 / 触屏入口 —— 自检。
 *
 *   node scripts/test-float-lock-menu.js
 *
 * ── 它盯的是哪一种"没有入口" ──────────────────────────────────────────
 * 悬浮面板（便签）**缺省就是锁着的**（见 shared/types 的 PanelFloat.locked：
 * 旧数据没有字段 = 锁住，桌面歌词那条规矩）。锁着的时候：
 *
 *   · `FloatPanel.tsx` 里那些操纵件（锁 / 拖动带 / 解除 / 改大小）**一个都不渲染**；
 *   · 解锁只认 `useFloatUnlock` 的"按住右键约 900ms"。
 *
 * 于是键盘用户（没有右键键）与触屏用户（没有右键）**没有任何解锁路径** ——
 * 面板管理菜单对他们不存在。这一版在现有的标签右键菜单里补了一条「解锁 / 锁定悬浮面板」，
 * 并按 panel.id 只改菜单所属的那一块。
 *
 * ── 验什么 ────────────────────────────────────────────────────────────
 *   1. 锁定面板可从**键盘**够到：它自己 tabIndex=0、有说明性的 aria-label，
 *      按 Shift+F10 / Enter → 面板管理菜单出现，第一项就是「解锁悬浮面板」且已拿到焦点；
 *   2. 那一项按下去 → 只对**这一块**发 `panel.moveFloat(id, {locked:false})`，
 *      回读工作区真值通过后菜单收掉、面板进入"可摆弄"状态（=.float-lock 出现）；
 *   3. 主进程**没真改**（回执 true 但回读还是锁着）→ 不许当成功：菜单留着、
 *      就地一行原因 + 「重试」，面板的锁定态一个字不动；重试成功后才解开；
 *   4. 相邻那块面板的锁**不受影响**（一次只动 panel.id 那一个）；
 *   5. 回归：普通标签右键菜单照旧（存成组件 / 关闭其他 / 关闭），也不该冒出解锁项；
 *   6. 回归：原长按手势一个字没动（静态：HOLD_MS=900、unlock 仍接 setLocked(false)）。
 *
 * 手法同 scripts/test-sidebar-rename.js：esbuild 现编译真组件，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 那一层换成按场景应答的替身。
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

/* ── 页面那一层：最小 api 面 + 可按场景应答的 moveFloat ───────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');

  window.__page = { errors: [], moves: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  /**
   * 工作区：一块锁着的便签 + 一块已经解开的邻居（验收要求"相邻面板保持原状态"），
   * 再加一块普通标签面板（不浮、没有 float）—— 用来验"普通右键菜单不许冒出解锁项"。
   */
  const panels = {
    'p-tab': { id: 'p-tab', kind: 'chat', title: '普通面板', look: { accent: '#5b8cff', density: 'normal', showChat: false }, spec: {}, status: 'idle' },
    'p-float': {
      id: 'p-float', kind: 'ghost', title: '便签', look: { accent: '#5b8cff', density: 'normal', showChat: false }, spec: {}, status: 'idle',
      float: { host: 'main', anchor: 'tab-1', rx: 0.1, ry: 0.1, width: 240, height: 170 },
    },
    'p-neighbor': {
      id: 'p-neighbor', kind: 'ghost', title: '邻居', look: { accent: '#5b8cff', density: 'normal', showChat: false }, spec: {}, status: 'idle',
      float: { host: 'main', anchor: 'tab-1', rx: 0.6, ry: 0.6, width: 200, height: 150, locked: false },
    },
  };
  const workspace = { panels, models: {}, status: {}, commands: [], layout: { id: 'tab-1', type: 'tabs', panels: ['p-tab'], active: '' }, floating: [] };
  /* 界面上那棵树读的就是**这一份**：改锁之后重画，面板壳才会跟着变 */
  window.__ws = workspace;

  /** 测试脚本用 __verdict 决定下一次 moveFloat 的结局 */
  window.__verdict = 'ok';
  const noop = () => () => {};

  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => workspace, onState: noop },
    panel: {
      moveFloat: async (id, patch) => {
        window.__page.moves.push({ id, patch });
        const v = window.__verdict;
        if (v === 'reject') throw new Error('主进程拒绝了这次改动');
        if (v === 'noop') return true;                 /* 回执说成了，但没真写下去 */
        if (v === 'false') return false;               /* 主进程明确说没受理 */
        Object.assign(workspace.panels[id].float, patch);
        /* 真应用里这一步由 workspace.onState 广播回来；替身里手动叫一次重画 */
        if (window.__refresh) window.__refresh();
        return true;
      },
      patch: async () => true,
      close: async () => ({ ok: true, closed: true, kept: true, reason: 'user' }),
      create: async () => null,
      dockFloat: async () => true,
    },
    components: { declare: async () => null },
    dock: { setRatio: async () => true, drop: async () => true },
    fs: { root: async () => '', list: async () => [], read: async () => '', readJson: async () => ({ status: 'missing' }), write: async () => { throw new Error('no'); } },
    closed: { list: async () => [] },
    chat: { running: async () => [], askState: async () => ({ ask: null }), onRunning: noop, onAsk: noop, onMessage: noop, send: async () => true },
    ui: { onLang: noop },
  };

  window.__floatLock = (id) => {
    const f = workspace.panels[id] && workspace.panels[id].float;
    return f ? f.locked !== false : null;
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { DockTree } from ${JSON.stringify(path.join(ROOT, 'src/renderer/dock/DockTree.tsx').replace(/\\/g, '/'))};

/** 面板表要能被"重画" —— 真应用靠 workspace.onState 推新快照，这里手动重挂一次 */
const ws = () => window.__ws;
window.__ws = window.__ws || {
  panels: {
    'p-tab': { id: 'p-tab', kind: 'chat', title: '普通面板', look: { accent: '#5b8cff', density: 'normal', showChat: false }, spec: {}, status: 'idle' },
    'p-float': {
      id: 'p-float', kind: 'ghost', title: '便签', look: { accent: '#5b8cff', density: 'normal', showChat: false }, spec: {}, status: 'idle',
      float: { host: 'main', anchor: 'tab-1', rx: 0.1, ry: 0.1, width: 240, height: 170 },
    },
    'p-neighbor': {
      id: 'p-neighbor', kind: 'ghost', title: '邻居', look: { accent: '#5b8cff', density: 'normal', showChat: false }, spec: {}, status: 'idle',
      float: { host: 'main', anchor: 'tab-1', rx: 0.6, ry: 0.6, width: 200, height: 150, locked: false },
    },
  },
  models: {}, status: {}, commands: [], floating: [],
  layout: { id: 'tab-1', type: 'tabs', panels: ['p-tab'], active: '' },
};

function Fixture() {
  const [, bump] = React.useReducer((n) => n + 1, 0);
  React.useEffect(() => { window.__refresh = bump; }, []);
  const w = ws();
  return (
    <DockTree
      node={w.layout}
      ws={w}
      host={{ kind: 'main' }}
      drag={null}
      onTabPointerDown={() => {}}
      onStripPointerDown={() => {}}
    />
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把几条入口真的走一遍 ────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-float-lock-menu-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 900, height: 700, show: false,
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
    assert.equal(await js('Boolean(window.__ready)'), true, '真 DockTree 挂上了');
    await delay(150);

    /** 一次全取：面板壳、菜单、菜单项、报错行、锁的真值 */
    const snap = () => js(`(() => {
      const shell = document.querySelector('.float-panel[data-x]') || [...document.querySelectorAll('.float-panel')].find((n) => n.querySelector('.float-body'));
      const floats = [...document.querySelectorAll('.float-panel')].map((n) => ({
        locked: n.classList.contains('is-locked'),
        tabIndex: n.tabIndex,
        aria: n.getAttribute('aria-label'),
        hasLockButton: Boolean(n.querySelector('.float-lock')),
      }));
      const menu = document.querySelector('.ctx-menu');
      const items = menu ? [...menu.querySelectorAll('button')].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled, focused: b === document.activeElement })) : [];
      const err = document.querySelector('.ctx-menu-err');
      return {
        floats,
        menu: Boolean(menu),
        items,
        err: err ? err.textContent.trim() : null,
        retry: Boolean(document.querySelector('.ctx-menu-retry')),
        focusedText: document.activeElement ? document.activeElement.textContent.trim() : null,
        lockA: window.__floatLock('p-float'),
        lockB: window.__floatLock('p-neighbor'),
        moves: window.__page.moves,
      };
    })()`);

    const pressKey = (sel, init) => js(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('找不到：' + ${JSON.stringify(sel)});
      el.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, ${JSON.stringify(init)})));
    })()`);

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 0. 起始：两块便签，一块锁着、一块已解开 ───────────────────────── */
    const start = await step('起始：p-float 锁着、p-neighbor 解开', async () => {
      const s = await snap();
      assert.equal(s.floats.length, 2, '两块挂件都画出来了：' + JSON.stringify(s.floats));
      assert.equal(s.lockA, true, 'p-float 缺省锁住');
      assert.equal(s.lockB, false, 'p-neighbor 已经是解开的');
      assert.equal(s.floats[0].tabIndex, 0, '锁着的便签要能被 Tab 停住');
      assert.match(String(s.floats[0].aria), /已锁定/, '要有说明怎么开菜单的 aria-label：' + String(s.floats[0].aria));
      assert.equal(s.floats[0].hasLockButton, false, '锁着时不许冒出操纵件');
      assert.equal(s.floats[1].tabIndex, -1, '解开的那块不该多一个 Tab 停靠点');
      return { lockA: s.lockA, lockB: s.lockB, tabIndex: s.floats[0].tabIndex };
    });

    /* ── 1. 键盘：Shift+F10 → 菜单第一项就是解锁，且已拿到焦点 ─────────── */
    await step('Shift+F10 → 面板管理菜单（第一项「解锁悬浮面板」）', async () => {
      await js(`(() => {
        const n = [...document.querySelectorAll('.float-panel')][0];
        if (!n) throw new Error('没有挂件');
        n.focus();
      })()`);
      await delay(60);
      await pressKey('.float-panel', { key: 'F10', shiftKey: true });
      await delay(120);
      const s = await snap();
      assert.equal(s.menu, true, 'Shift+F10 要开菜单：' + JSON.stringify(s.items));
      assert.equal(s.items[0].text, '解锁悬浮面板', '第一项必须是解锁：' + JSON.stringify(s.items));
      assert.equal(s.items[0].focused, true, '焦点要落在第一项上（回车才打得中）：' + JSON.stringify(s.items));
      assert.equal(s.items.some((i) => i.text === '存成组件'), true, '共用的是原来那个面板管理菜单');
      return { items: s.items.map((i) => i.text) };
    });

    /* ── 2. Esc 收菜单、焦点回到便签（键盘用户不会掉到别处）────────────── */
    await step('Esc 收菜单、焦点回到便签', async () => {
      await pressKey('.ctx-menu', { key: 'Escape' });
      await delay(120);
      const s = await snap();
      assert.equal(s.menu, false, 'Esc 要收掉菜单');
      const back = await js(`document.activeElement ? document.activeElement.className : null`);
      assert.match(String(back), /float-panel/, '焦点要回到那块便签，别掉到 body 上：' + String(back));
      return { focusBack: String(back) };
    });

    /* ── 2b. 触屏：在锁着的便签上长按 → 同一个菜单（触屏没有右键）────────── */
    await step('触屏长按 → 同一个面板管理菜单', async () => {
      await js(`(() => {
        const n = [...document.querySelectorAll('.float-panel')][0];
        const r = n.getBoundingClientRect();
        n.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 7, isPrimary: true,
          clientX: r.left + 20, clientY: r.top + 20,
        }));
      })()`);
      await delay(760);
      const s = await snap();
      assert.equal(s.menu, true, '触屏长按要开菜单（触屏没有右键）: ' + JSON.stringify(s.items));
      assert.equal(s.items[0].text, '解锁悬浮面板', '长按开出来的也是那一项：' + JSON.stringify(s.items));
      await pressKey('.ctx-menu', { key: 'Escape' });
      await delay(120);
      return { items: s.items.map((i) => i.text) };
    });

    /* ── 3. 主进程"没真改"：不许当成功，就地报原因 + 可重试 ────────────── */
    await step('回执 true 但回读还是锁着 → 菜单留着 + 原因 + 重试', async () => {
      await js(`window.__verdict = 'noop'`);
      await js(`(() => {
        const n = [...document.querySelectorAll('.float-panel')][0];
        n.focus();
        n.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      })()`);
      await delay(120);
      await js(`(() => {
        const b = [...document.querySelectorAll('.ctx-menu button')].find((x) => x.textContent.includes('解锁悬浮面板'));
        if (!b) throw new Error('菜单里没有解锁那一项');
        b.click();
      })()`);
      await delay(260);
      const s = await snap();
      assert.equal(s.menu, true, '没成就不许收菜单（收掉等于瞒过去）：' + JSON.stringify(s));
      assert.match(String(s.err), /没有改动/, '要就地摆一行原因：' + String(s.err));
      assert.equal(s.retry, true, '要能就地重试');
      assert.equal(s.lockA, true, '失败时锁的显示态一个字都不能动');
      assert.equal(s.floats[0].locked, true, '面板壳上仍然是锁着的样子');
      assert.equal(s.moves.length, 1, '真发过一次 moveFloat: ' + JSON.stringify(s.moves));
      assert.deepEqual(s.moves[0], { id: 'p-float', patch: { locked: false } }, '只对 p-float 发、只改 locked');
      return { err: s.err, retry: s.retry, moves: s.moves.length };
    });

    /* ── 4. 重试成功：解开这一块，菜单收掉，邻居不动 ─────────────────────── */
    await step('重试成功 → p-float 解开、邻居一位都没变', async () => {
      await js(`window.__verdict = 'ok'`);
      await js(`document.querySelector('.ctx-menu-retry').click()`);
      await delay(300);
      const s = await snap();
      assert.equal(s.lockA, false, '重试成功后 p-float 要真解开（= 刷新后还记得的那份）: ' + JSON.stringify(s.moves));
      assert.equal(s.lockB, false, '邻居本来就是解开的，也不该被碰');
      assert.equal(s.menu, false, '成功之后菜单收掉');
      assert.equal(s.floats[0].locked, false, '面板壳进入可摆弄状态');
      assert.equal(s.floats[0].hasLockButton, true, '解开后那颗锁按钮回来了');
      const touched = new Set(s.moves.map((m) => m.id));
      assert.deepEqual([...touched], ['p-float'], '一路只碰过 p-float：' + JSON.stringify([...touched]));
      return { lockA: s.lockA, lockB: s.lockB, touched: [...touched] };
    });

    /* ── 5. 回归：标签右键菜单照旧，且没有解锁项 ─────────────────────────── */
    await step('普通标签右键：老菜单不变、没有解锁项', async () => {
      await js(`(() => {
        const tab = document.querySelector('.tab[data-panel-id="p-tab"]');
        if (!tab) throw new Error('没有标签');
        const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 8, clientY: r.top + 8 }));
      })()`);
      await delay(150);
      const s = await snap();
      assert.equal(s.menu, true, '标签右键照旧出菜单');
      const texts = s.items.map((i) => i.text);
      assert.deepEqual(texts, ['存成组件', '关闭其他', '关闭'], '普通面板的菜单就是原来那三项：' + JSON.stringify(texts));
      assert.equal(texts.includes('解锁悬浮面板') || texts.includes('锁定悬浮面板'), false, '普通面板不该冒出解锁项');
      await pressKey('.ctx-menu', { key: 'Escape' });
      await delay(100);
      return { texts };
    });

    const errors = await js(`window.__page.errors`);
    assert.deepEqual(errors, [], '页面里不该有未处理异常');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, report }, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'float lock menu test timed out' }));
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

/* ── 静态护栏：原手势与"只认回执"这两条接线不许退回去 ─────────────────── */
test('接线：解锁只认回执 + 回读真值；原长按手势一个字没动', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
  /** 注释里会提到旧写法，判代码前先剥掉注释 */
  const codeOf = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');

  const lock = codeOf(read('src/renderer/panel/float-lock.ts'));
  assert.match(lock, /await api\.panel\.moveFloat\(/, '要拿 moveFloat 的回执');
  assert.match(lock, /const ws = await api\.workspace\.get\(\)/, '要回读一次真值');
  assert.match(lock, /float\.locked !== false\) !== locked/, '判据是"回读到的锁 == 想要的锁"');
  assert.match(lock, /return \{ ok: false, why: whyOf\(e\) \}/, '抛异常也要变成可显示的原因');

  const dock = codeOf(read('src/renderer/dock/DockTree.tsx'));
  const body = dock.slice(dock.indexOf('const applyLock = async (next: boolean) => {'), dock.indexOf('const hostKey ='));
  assert.ok(body.length > 0, 'applyLock 还在');
  assert.match(body, /const r = await setFloatLocked\(id, next\)/, '走同一个 helper');
  assert.match(body, /if \(r\.ok\) closeMenu\(\)/s, '成了才收菜单');
  assert.match(body, /else setLockFail\(\{ id, why: r\.why \}\)/, '没成要把原因挂出来');
  assert.equal(/setMenu\(null\)/.test(body), false, '失败不许顺手收菜单（只走 closeMenu）');
  assert.match(dock, /onClick=\{\(\) => void applyLock\(!isFloatLocked\(menuFloat\)\)\}/, '按下的是目标态：锁着→解开');
  assert.match(dock, /const menuFloat = menu \? widgets\.find\(\(p\) => p\.id === menu\.id\) : undefined;/, '菜单项按 panel.id 定位');
  assert.match(dock, /onOpenMenu=\{openMenu\}/, '便签与菜单共用同一个 openMenu');

  const gesture = codeOf(read('src/renderer/panel/useFloatUnlock.ts'));
  assert.match(gesture, /const HOLD_MS = 900;/, '长按 900ms 这条手势没被改');

  const fp = codeOf(read('src/renderer/panel/FloatPanel.tsx'));
  assert.match(fp, /useFloatUnlock\(locked, \(\) => setLocked\(false\)\)/, '手势仍接 setLocked(false)');
  assert.match(fp, /tabIndex=\{locked && onOpenMenu \? 0 : -1\}/, '锁着才多那一格 Tab 停靠点');
  assert.equal(/is-locked:focus-visible/.test(fp), false, '这边不许自己描边（描边在 float.css 里）');
});

/* ── 真组件：三条入口都走一遍（离屏 Electron）─────────────────────────── */
test('真组件：键盘开菜单解锁 / 失败留住原状态 / 邻居不动 / 右键菜单无回归（离屏 Electron）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-float-lock-menu-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'float-lock-menu-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'),
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  });

  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:;">
<style>html,body,#root{margin:0;height:100%;} .tabs-group{position:relative;height:600px;}</style>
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
  console.log('组件场景全过：' + JSON.stringify(report.report.steps));
});
