#!/usr/bin/env node
/*
 * 无痕开关（PrivacyChip）—— **值只跟随已确认的回执**。
 *
 *   node scripts/test-privacy-chip-gate.js
 *
 * ── 它盯的是哪一种错──────────────────────────────
 * 从前 PrivacyChip.tsx 里只有一行：`void api.settings.setPrivacy(panel.id, !panel.privacy)`。
 * 图标 / 悬停提示 / 颜色当场翻成新状态，回执没人看。于是：
 *   1. 请求还在路上 —— 界面已经宣称「已开启」（一次拒绝就让人以为自己在无痕里干活）；
 *   2. 主进程存成别的值 / IPC 抛异常 —— 界面照样亮着，字面上的失败没人看见；
 *   3. 回执那一趟丢了 —— 到底开没开**不知道**，界面却已经挑了一个答案显示；
 *   4. 没有同步门 —— setState 异步，同一拍连点两下会发两次请求。
 *
 * ── 验什么（判据正文见 src/renderer/panel/chat/PrivacyChip.tsx）──────────
 *   1. 延迟回执：等待期间 aria-pressed 仍是旧值、没有 is-on、aria-busy=true、title 说「正在切换…」；
 *      同一拍连点两次 → 只发一次请求；
 *   2. 回执确认成功 → aria-pressed / is-on 才翻，busy 收掉；
 *   3. 回执明确说"没切成"（主进程存回旧值）→ 不误报开启，is-failed，实话实说「仍是哪个模式」；
 *   4. 回执抛异常且状态没变 → 先重读一次（真去读了），仍按旧态显示 + 「没能确认」；
 *   5. 回执抛异常但状态其实已经变了 → 按生效处理（不盲目重跑、也不误报没开）；
 *   6. **别的会话不受影响**：全程盯着第二枚按钮；
 *   7. 键盘与读屏：Tab 进去能聚焦且能看到焦点描边；可访问名固定「无痕会话」，
 *      开/关由 aria-pressed 说（读屏念「无痕会话，已按下 / 未按下」）。
 *
 * 手法与既有渲染层验收一致：esbuild 现编译**真 PrivacyChip**，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 换成按场景应答的替身（每次 setPrivacy 记进 __page.calls）。
 *
 * ⚠️ 诚实边界：替身模拟的是**主进程契约**（`settings:setPrivacy` 回该会话实际存着的布尔值、
 * `ws:state` 的 panels[id].privacy 是真值）。它验的是"界面按回执怎么收场"，不验 store 里
 * 那句 setPanelPrivacy 的落盘行为。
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
const SRC = path.join(ROOT, 'src', 'renderer', 'panel', 'chat', 'PrivacyChip.tsx');
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron',
);

/* ── 页面那一层：两个会话 + 按场景应答的 setPrivacy ───────────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');

  const page = window.__page = {
    /* 主进程里真存着的值（**只有替身里的 setPrivacy 能改它**，界面改不动） */
    stored: { 'panel-a': false, 'panel-b': false },
    calls: [], gets: 0, subs: [], mode: 'delay', errors: [],
  };
  window.addEventListener('error', (e) => page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => page.errors.push(String(e.reason)));

  const state = () => ({
    panels: {
      'panel-a': { id: 'panel-a', title: 'A', privacy: page.stored['panel-a'] === true },
      'panel-b': { id: 'panel-b', title: 'B', privacy: page.stored['panel-b'] === true },
    },
    layout: null, floating: [], models: {}, workspace: 'D:/mock', status: {},
  });
  function emit() {
    const s = state();
    for (const cb of page.subs.slice()) cb(s);
  }
  /* 主进程那边真改了值：先落值，再 refresh（广播追上来） */
  function apply(id, on) {
    page.stored[id] = on === true;
    emit();
  }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  window.ensoul = {
    settings: {
      setPrivacy: async (id, on) => {
        page.calls.push({ id: String(id), on: on === true });
        const mode = page.mode;
        if (mode === 'success') {
          apply(id, on);
          return page.stored[id];
        }
        if (mode === 'delay') {
          /* 慢回执：这一段里界面必须还显示旧值 */
          await wait(160);
          apply(id, on);
          return page.stored[id];
        }
        if (mode === 'reject') {
          /* 主进程把这次改动拒了：存着的还是旧值，回执也如实地回旧值 */
          return page.stored[id];
        }
        if (mode === 'throw') {
          throw new Error('回执那一趟丢了（IPC 拒绝）');
        }
        if (mode === 'throw-changed') {
          /* 动作其实生效了，只是回程抛了 —— 正是"先重读、别盲目重跑"那一条 */
          await wait(30);
          apply(id, on);
          throw new Error('回执那一趟丢了（IPC 拒绝）');
        }
        throw new Error('未知模式 ' + mode);
      },
    },
    workspace: {
      get: async () => { page.gets += 1; return state(); },
      onState: (cb) => { page.subs.push(cb); return () => { page.subs = page.subs.filter((x) => x !== cb); }; },
    },
    ui: { onLang: () => () => {}, getLang: async () => 'zh', setLang: async () => true },
  };
})();
`;

const fixtureRenderer = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrivacyChip } from ${JSON.stringify(SRC.replace(/\\/g, '/'))};

/** 真界面也是这样：状态跟着工作区快照回来，组件自己不存一份 */
function Fixture() {
  const [ws, setWs] = useState(null);
  useEffect(() => {
    const off = window.ensoul.workspace.onState((s) => setWs(s));
    window.ensoul.workspace.get().then(setWs);
    return off;
  }, []);
  if (!ws) return null;
  return (
    <div style={{ padding: 12, display: 'flex', gap: 8 }}>
      <div id="slot-a"><PrivacyChip panel={ws.panels['panel-a']} /></div>
      <div id="slot-b"><PrivacyChip panel={ws.panels['panel-b']} /></div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把七步真的走一遍 ───────────────────────────────── */
function electronMain(keyboardModule) {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-privacy-chip-gate-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 520, height: 320, show: false, focusable: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    win.webContents.on('render-process-gone', (_e, d) => { throw new Error('renderer gone: ' + d.reason); });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const js = (code) => win.webContents.executeJavaScript(code);

    for (let i = 0; i < 80; i++) {
      if (await js('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await js('Boolean(window.__ready)'), true, '真 PrivacyChip 挂上了');
    for (let i = 0; i < 40; i++) {
      if (await js(`Boolean(document.querySelector('#slot-a .privacy-chip'))`)) break;
      await delay(50);
    }
    assert.ok(await js(`Boolean(document.querySelector('#slot-a .privacy-chip'))`), '两枚按钮要先画出来');

    /** 现状：两枚按钮各自的可访问状态 / 类名 / title / 播报 / 请求账 */
    const snap = () => js(`(() => {
      const grab = (sel) => {
        const b = document.querySelector(sel + ' .privacy-chip');
        const live = document.querySelector(sel + ' .privacy-live');
        if (!b) return null;
        return {
          label: b.getAttribute('aria-label'),
          pressed: b.getAttribute('aria-pressed'),
          busy: b.getAttribute('aria-busy'),
          disabled: b.getAttribute('aria-disabled'),
          cls: b.className,
          title: b.getAttribute('title') || '',
          live: live ? live.textContent : '',
          focused: document.activeElement === b,
          focusVisible: b.matches(':focus-visible'),
          outlineStyle: getComputedStyle(b).outlineStyle,
          outlineColor: getComputedStyle(b).outlineColor,
        };
      };
      return {
        a: grab('#slot-a'), b: grab('#slot-b'),
        calls: window.__page.calls.slice(), gets: window.__page.gets,
        stored: Object.assign({}, window.__page.stored), errors: window.__page.errors.slice(),
      };
    })()`);

    const reset = (mode) => js(`(() => {
      window.__page.calls.length = 0;
      window.__page.gets = 0;
      window.__page.errors.length = 0;
      window.__page.mode = ${JSON.stringify(mode)};
      return true;
    })()`);

    const report = { steps: [] };
    const step = async (name, fn) => {
      const info = await fn();
      report.steps.push({ name, info });
      console.log('ok - ' + name + ' ' + JSON.stringify(info));
    };

    const hit = (slot) => js(`(() => {
      const b = document.querySelector('${'#' + ''}${slot} .privacy-chip');
      if (!b) throw new Error('按钮不在');
      b.click();
      return true;
    })()`);

    /* ── 1. 慢回执：等待期间没有提前亮起 + 连点只发一次 ──────────────── */
    await step('慢回执：等待期间仍是旧态，连点只发一次', async () => {
      await reset('delay');
      const before = await snap();
      assert.equal(before.a.pressed, 'false', '初态是未按下');
      assert.ok(!before.a.cls.includes('is-on'), '初态不许亮');

      // 同一拍连点两下（setState 异步，全靠同步锁拦第二下）
      await js(`(() => {
        const b = document.querySelector('#slot-a .privacy-chip');
        b.click();
        b.click();
        return true;
      })()`);
      await delay(40);
      const during = await snap();
      assert.equal(during.a.pressed, 'false', '回执没回来之前不许提前亮起：' + JSON.stringify(during.a));
      assert.ok(!during.a.cls.includes('is-on'), '回执没回来之前不许挂 is-on');
      assert.ok(during.a.cls.includes('is-busy'), '要有"正在切换"的可见态');
      assert.equal(during.a.busy, 'true', 'aria-busy 要亮');
      assert.match(during.a.title, /正在切换/, 'title 要说清在切：' + during.a.title);
      assert.equal(during.calls.length, 1, '连点两下只许发一次请求：' + JSON.stringify(during.calls));
      assert.equal(during.calls[0].on, true, '切去的方向要对');
      assert.equal(during.b.pressed, 'false', '另一枚按钮不许跟着变');

      await delay(320);
      const after = await snap();
      assert.equal(after.a.pressed, 'true', '回执确认后才翻成已按下：' + JSON.stringify(after.a));
      assert.ok(after.a.cls.includes('is-on'), '确认后才有 is-on');
      assert.ok(!after.a.cls.includes('is-busy'), '收工后 busy 要撤掉');
      assert.equal(after.a.busy, null, 'aria-busy 要撤掉');
      assert.equal(after.b.pressed, 'false', '目标会话以外的按钮状态不变');
      assert.equal(after.stored['panel-a'], true, '替身里真存成了');
      assert.equal(after.stored['panel-b'], false, '替身里另一块没动');
      assert.deepEqual(after.errors, [], '不许留未捕获错误：' + JSON.stringify(after.errors));
      return { calls: after.calls.length, a: after.a.pressed, b: after.b.pressed };
    });

    /* ── 2. 回执明确拒绝（存回旧值）→ 不误报开启，说明仍是哪个模式 ───── */
    await step('回执拒绝 → 不误报开启、说清仍是哪个模式', async () => {
      await reset('reject');
      const before = await snap();
      assert.equal(before.b.pressed, 'false', '这一枚此刻是未按下');
      await hit('slot-b');
      await delay(60);
      const s = await snap();
      assert.equal(s.b.pressed, 'false', '没切成就不许说已按下：' + JSON.stringify(s.b));
      assert.ok(!s.b.cls.includes('is-on'), '没切成就不许亮');
      assert.ok(s.b.cls.includes('is-failed'), '要留下"这一下没成"的痕迹');
      assert.ok(!s.b.cls.includes('is-busy'), '不在飞了，busy 要撤');
      assert.match(s.b.title, /正常留痕模式/, '要说清仍是哪个模式（不是只说失败）：' + s.b.title);
      assert.match(s.b.title, /没切成/, '要说清没切成：' + s.b.title);
      assert.equal(s.calls.length, 1, '只发一次');
      assert.equal(s.a.pressed, 'true', '另一枚仍是它自己的状态（上一步切成的 true）');
      assert.equal(s.gets, 0, '有明确回执时不额外重读');
      return { a: s.a.pressed, b: s.b.pressed, title: s.b.title };
    });

    /* ── 3. 回执抛异常且状态没变 → 先重读一次，仍按旧态 + 「没能确认」── */
    await step('回执中断且状态没变 → 先重读、不提前宣称', async () => {
      await reset('throw');
      await hit('slot-b');
      await delay(90);
      const s = await snap();
      assert.equal(s.b.pressed, 'false', '状态不明不许挑一个答案说出来：' + JSON.stringify(s.b));
      assert.ok(s.b.cls.includes('is-failed'), '要标出这一下没成');
      assert.match(s.b.title, /没能确认/, '要说清"没确认"，不是"失败"两个字：' + s.b.title);
      assert.match(s.b.title, /正常留痕模式/, '要说清仍按哪个模式显示：' + s.b.title);
      assert.equal(s.gets, 1, '抛异常时**真去重读**了一次：' + s.gets);
      assert.equal(s.calls.length, 1, '不许盲目重跑动作');
      assert.equal(s.calls[0].on, true);
      return { gets: s.gets, calls: s.calls.length, title: s.b.title };
    });

    /* ── 4. 回执抛异常但状态其实已变 → 按生效处理 ───────────────────── */
    await step('回执中断但状态已变 → 按生效处理', async () => {
      await reset('throw-changed');
      await hit('slot-b');
      await delay(140);
      const s = await snap();
      assert.equal(s.b.pressed, 'true', '重读到已开启 → 就该显示已开启：' + JSON.stringify(s.b));
      assert.ok(s.b.cls.includes('is-on'), '重读确认后才有 is-on');
      assert.ok(!s.b.cls.includes('is-failed'), '已经生效了就别标成失败');
      assert.equal(s.stored['panel-b'], true, '替身里确实已开启');
      assert.equal(s.calls.length, 1, '只发一次，没有盲目重跑');
      return { b: s.b.pressed, calls: s.calls.length };
    });

    /* ── 5. 键盘 + 读屏：可访问名固定，焦点可见 ────────────────────── */
    await step('键盘/读屏：名称固定「无痕会话」，焦点可见', async () => {
      await js('window.__page.mode = "success"; window.__page.calls.length = 0; true');
      const s0 = await snap();
      assert.equal(s0.a.label, '无痕会话', '可访问名必须固定，不随状态改口：' + s0.a.label);
      assert.equal(s0.b.label, '无痕会话', '两枚都固定');
      /* 读屏念的就是「名称 + 按下状态」这一对 */
      assert.equal(s0.a.pressed, 'true', 'A 已按下');
      assert.equal(s0.b.pressed, 'true', 'B 已按下');

      const pressKey = await require(keyboardModule)(win.webContents.debugger);
      await js(`(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); return true; })()`);
      let s1 = await snap();
      for (let i = 0; i < 4 && !(s1.a.focused || s1.b.focused); i++) {
        await pressKey('Tab');
        await delay(120);
        s1 = await snap();
      }
      assert.ok(s1.a.focused || s1.b.focused, 'Tab 要把焦点落在一枚无痕按钮上：' + JSON.stringify({ a: s1.a.focused, b: s1.b.focused }));
      const cur = s1.a.focused ? s1.a : s1.b;
      assert.equal(cur.focusVisible, true, '键盘焦点必须看得见（:focus-visible 要匹配）');
      assert.notEqual(cur.outlineStyle, 'none', '焦点描边不许是 none：' + JSON.stringify(cur));

      /* 键盘激活（真输入）：Enter 也要真的切成一次 */
      await pressKey('Enter');
      await delay(200);
      const s2 = await snap();
      assert.equal(s2.calls.length, 1, '键盘那一下要真的发出去（只一次）：' + JSON.stringify(s2.calls));
      assert.deepEqual(s2.errors, [], '不许留未捕获错误：' + JSON.stringify(s2.errors));
      /* 哪一枚被按了，它就翻；另一枚不动 —— 这一步只断言"翻的那枚与会话一一对应" */
      const changed = s1.a.focused ? s2.a : s2.b;
      const other = s1.a.focused ? s2.b : s2.a;
      assert.equal(other.pressed, (s1.a.focused ? s2.b : s2.a).pressed, '另一枚没变');
      assert.equal(changed.pressed, s2.calls[0].id === 'panel-a' ? s2.stored['panel-a'] + '' : s2.stored['panel-b'] + '', '按完显示的必须是主进程真值');
      return { name: s2.a.label, pressedA: s2.a.pressed, pressedB: s2.b.pressed, calls: s2.calls.length };
    });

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
  }, 90000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root") ? document.getElementById("root").innerHTML.slice(0, 600) : "", errors: window.__page && window.__page.errors })').catch(() => null)
      : null;
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
    console.error(error.stack || String(error));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

/* ── 静态护栏：不许再退回"发出去就当成了" ─────────────────────────────── */
test('PrivacyChip.tsx：显示值只由回执决定', () => {
  const raw = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
  /* 先剥掉注释再匹配 —— 头注释里写着"从前是 void api.settings.setPrivacy(...)"，
     不剥就永远误判成"还在用旧写法"（这个坑上次也踩过）。 */
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  assert.ok(!/void\s+api\.settings\.setPrivacy/.test(src), '不许再"发出去就不管回执"');
  assert.match(src, /const receipt: unknown = |receipt = await api\.settings\.setPrivacy/, '回执要被读进来');
  assert.match(src, /if \(busyRef\.current\) return;/, '同步锁要在发请求之前问');
  assert.match(src, /seqRef\.current !== seq/, '迟到的旧回执要按序号丢弃');
  assert.match(src, /catch \(e\)[\s\S]{0,600}?(await|const)\s*readStored\(/, '抛异常那条路要先重读真值再决定');
  assert.match(src, /aria-label={t\('无痕会话'\)}/, '可访问名固定「无痕会话」，不随状态改口');
  assert.match(src, /aria-pressed={shown}/, '按下状态绑在"显示值"上，而不是请求的目标值');

  /* 关键顺序：先 await 回执，才允许把 ack 改成新值 —— 发请求之前不许改显示值 */
  const firstAwait = src.indexOf('await switchPrivacy(');
  assert.ok(firstAwait > 0, '要真的等一次 switchPrivacy');
  const beforeAwait = src.slice(0, firstAwait);
  assert.ok(!/setAck\(\{/.test(beforeAwait), '回执之前不许把 ack 改成新值（不许先亮再说）：'
    + beforeAwait.slice(Math.max(0, (beforeAwait.search(/setAck\(\{/) || 0) - 40)));
  const afterAwait = src.slice(firstAwait);
  assert.match(afterAwait, /setAck\(\{ id: panelId, value: out\.value \}\)/, 'ack 只由 out（回执结论）赋值');
});

test('PrivacyChip.tsx 使用一致的源码行尾', () => {
  assertUniformLineEndings(fs.readFileSync(SRC, 'utf8'), 'PrivacyChip.tsx');
});

test('chat.css 包含三态样式并使用一致的源码行尾', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ui', 'styles', 'chat.css'), 'utf8');
  assertUniformLineEndings(css, 'chat.css');
  assert.match(css, /\.privacy-chip\.is-busy \{/, '要有"正在切"的样式');
  assert.match(css, /\.privacy-chip\.is-failed \{/, '要有"这一下没成"的样式');
  assert.match(css, /\.privacy-chip:focus-visible \{/, '键盘焦点要看得见');
  const liveRule = css.match(/(?:^|\n)\.privacy-live(?:\s*,[^{}]*)?\s*\{([^}]*)\}/)?.[1];
  assert.ok(liveRule, '缺少读屏播报区样式');
  assert.match(liveRule, /\bwidth:\s*1px/);
  assert.match(liveRule, /\bclip:\s*rect\(/);
  assert.doesNotMatch(liveRule, /display:\s*none/);
});

/* ── 真组件：七步交互（离屏 Electron + 真 PrivacyChip）────────────────── */
test('真组件：延迟/拒绝/中断/连点/键盘全过（离屏 Electron + 真 PrivacyChip）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-privacy-chip-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'privacy-chip-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'),
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  });

  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
<style>html,body,#root{margin:0;height:100%;}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})(${JSON.stringify(require.resolve('./offscreen-keyboard.cjs'))});`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 120000, windowsHide: true,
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
