#!/usr/bin/env node
/*
 * 会话顶上那颗「项目 ▾」—— 手动目标提交**只认插件回执**，失败不许把草稿吃掉。
 *
 *   node scripts/test-head-status-gate.js
 *
 * ── 它盯的是哪一种错────────────────────────
 * 从前 HeadStatus.tsx 里：`setDraft('')` → `void fire(...)` → `finally { setOpen(false) }`。
 * 三件事一起出问题：
 *   1. 输入框先清空 —— 插件拒绝时用户那句话已经没了，重试要重新打；
 *   2. 回执没人看 —— `ok:false`（表里没有这个项目、目录建不出来）跟成功长得一样；
 *   3. 异常没人接 —— Promise 被拒时 finally 照样收菜单，界面像"切过去了"；
 *   4. 没有同步锁 —— setBusy 是异步的，同一拍连按两下回车会发两个动作。
 *
 * ── 验什么（判据正文见 src/renderer/panel/chat/HeadStatus.tsx）────────────
 *   1. 业务失败（ok:false）→ 菜单还在、草稿原样、显示插件给的原因、当前目标没变；
 *   2. 抛出异常且状态没变 → 同上，且**不重跑**（只发过一次动作）；
 *   3. 抛出异常但状态已变（回执那一趟丢了）→ 按生效处理：收菜单、清草稿、目标已刷新；
 *   4. 成功 → 只提交一次、收菜单、清草稿、新目标状态刷新；
 *   5. 同一拍连按两下回车 → 只发一次动作；
 *   6. 空草稿回车 → 一个动作都不发；
 *   7. 点菜单项（不是手动那行）失败 → 一样留在菜单里显示原因。
 *
 * 手法与既有渲染层验收一致：esbuild 现编译**真 HeadStatus**，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 换成按场景应答的替身（动作调用记进 __page.calls 供断言）。
 *
 * ⚠️ 诚实边界：替身模拟的是**主进程契约**（`ext:sectionAction` 回 {ok, reply, error, view}，
 * workspace.get() 给 status）。它验的是"界面按回执怎么收场"，不是插件里的业务判定。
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
const SRC = path.join(ROOT, 'src', 'renderer', 'panel', 'chat', 'HeadStatus.tsx');
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron',
);

/* ── 页面那一层：状态 + 按场景应答的 sectionAction ───────────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');

  const page = window.__page = {
    calls: [], applied: [], errors: [], mode: 'success', subs: [], state: { current: '' }, emits: 0,
  };
  window.addEventListener('error', (e) => page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => page.errors.push(String(e.reason)));

  /* 菜单里的项 + 手动那行：跟 target-dir 插件交给核心的那份同一个形状 */
  function item() {
    const cur = page.state.current;
    return {
      id: 'target-dir',
      slot: 'head',
      text: cur ? '项目 ' + cur : '全局 · 整个工作区',
      title: '当前目标项目',
      menu: {
        title: '目标项目',
        plugin: 'target-dir',
        section: 'target-dir',
        items: [
          { label: '全局 · 整个工作区', desc: '取消选定', on: !cur, action: 'global', row: '' },
          { label: '项目A', desc: '项目A 的路径', on: cur === '项目A', action: 'use', row: '项目A' },
        ],
        manual: { placeholder: '工作区里的相对路径', actionPrefix: 'add:', row: '__add' },
      },
    };
  }

  const workspace = () => ({ status: { 'panel-x': [item()] } });
  function emit() {
    page.emits += 1;
    for (const cb of page.subs.slice()) cb(workspace());
  }
  /* 替身里真的把状态改掉 —— 界面只能从 workspace.get()/onState 看出"生效了没有" */
  function apply(name) {
    page.state.current = name;
    page.applied.push(name);
    emit();
  }
  /* 这一下落在哪个目标上（跟 target-dir 插件同一套语义：add: 走前缀，use 走 row） */
  const targetOf = (action, row) => (action === 'global' ? '' : action.startsWith('add:') ? action.slice(4) : String(row || ''));

  window.ensoul = {
    ext: {
      sectionAction: async (plugin, section, action, row) => {
        page.calls.push({ plugin: String(plugin), section: String(section), action: String(action), row: String(row) });
        if (page.mode === 'success') {
          apply(targetOf(action, row));
          return { ok: true, reply: '已切过去', view: null };
        }
        if (page.mode === 'fail') {
          return { ok: false, error: '表里没有「' + String(action.slice(4) || row) + '」' };
        }
        if (page.mode === 'throw') {
          throw new Error('回执那一趟丢了（IPC 拒绝）');
        }
        if (page.mode === 'throw-changed') {
          /* 动作其实生效了，只是回程抛了 —— 正是"别盲目重跑"那一条 */
          apply(targetOf(action, row));
          throw new Error('回执那一趟丢了（IPC 拒绝）');
        }
        throw new Error('未知模式 ' + page.mode);
      },
    },
    workspace: {
      get: async () => workspace(),
      onState: (cb) => { page.subs.push(cb); return () => { page.subs = page.subs.filter((x) => x !== cb); }; },
    },
    ui: { onLang: () => () => {}, getLang: async () => 'zh', setLang: async () => true },
  };
})();
`;

const fixtureRenderer = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { HeadStatusChip } from ${JSON.stringify(SRC.replace(/\\/g, '/'))};

/** 真界面也是这样：状态跟着工作区快照回来，不是组件自己偷偷存一份 */
function Fixture() {
  const [s, setS] = useState(null);
  useEffect(() => {
    const off = window.ensoul.workspace.onState((ws) => setS(ws.status['panel-x'][0]));
    window.ensoul.workspace.get().then((ws) => setS(ws.status['panel-x'][0]));
    return off;
  }, []);
  return (
    <div style={{ width: 460, height: 360, position: 'relative' }}>
      {s ? <HeadStatusChip s={s} /> : null}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把七步真的走一遍 ───────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-head-status-gate-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 560, height: 460, show: false,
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
    assert.equal(await js('Boolean(window.__ready)'), true, '真 HeadStatus 挂上了');

    for (let i = 0; i < 40; i++) {
      if (await js(`Boolean(document.querySelector('.head-status-btn'))`)) break;
      await delay(50);
    }
    assert.ok(await js(`Boolean(document.querySelector('.head-status-btn'))`), '顶上那颗要先画出来');

    /** 现状：菜单开没开、草稿、原因、当前目标、已经发出去的动作 */
    const snap = () => js(`(() => {
      const chip = document.querySelector('.head-status-btn');
      const menu = document.querySelector('.hs-menu');
      const input = document.querySelector('.hs-manual input');
      const note = document.querySelector('.hs-note');
      return {
        open: Boolean(menu),
        draft: input ? input.value : null,
        inputDisabled: input ? Boolean(input.disabled) : null,
        note: note ? note.textContent : '',
        target: chip ? chip.textContent.replace('▾', '').trim() : null,
        calls: window.__page.calls.slice(),
        applied: window.__page.applied.slice(),
        errors: window.__page.errors.slice(),
      };
    })()`);

    const reset = (mode) => js(`(() => {
      window.__page.calls.length = 0;
      window.__page.applied.length = 0;
      window.__page.mode = ${JSON.stringify(mode)};
      return true;
    })()`);

    const openMenu = async () => {
      await js(`(() => {
        const b = document.querySelector('.head-status-btn');
        b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await delay(80);
      const s = await snap();
      assert.equal(s.open, true, '菜单要开起来：' + JSON.stringify(s));
      return s;
    };

    const setValue = (v) => js(`(() => {
      const i = document.querySelector('.hs-manual input');
      if (!i) throw new Error('手动输入框不在');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, ${JSON.stringify(v)});
      i.dispatchEvent(new Event('input', { bubbles: true }));
      return i.value;
    })()`);

    const enter = (times = 1) => js(`(() => {
      const i = document.querySelector('.hs-manual input');
      if (!i) throw new Error('手动输入框不在，收不到回车');
      for (let n = 0; n < ${times}; n++) {
        i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }
      return true;
    })()`);

    const clickItem = (label) => js(`(() => {
      const it = [...document.querySelectorAll('.hs-item')].find((b) => b.textContent.includes(${JSON.stringify(label)}));
      if (!it) throw new Error('菜单里没有「${label}」');
      it.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 1. 业务失败：留在菜单、草稿原样、显示原因、目标没变 ─────────── */
    await step('业务失败（ok:false）→ 保留输入与当前目标，显示原因', async () => {
      await reset('fail');
      await openMenu();
      await setValue('新项目');
      await enter();
      await delay(150);
      const s = await snap();
      assert.equal(s.open, true, '插件拒绝了也不许把菜单收掉：' + JSON.stringify(s));
      assert.equal(s.draft, '新项目', '草稿一个字都不许丢：' + JSON.stringify(s));
      assert.equal(s.inputDisabled, false, '失败之后要能就地再按一次回车');
      assert.match(s.note, /表里没有|插件/, '要显示插件给的原因：' + JSON.stringify(s.note));
      assert.equal(s.target, '全局 · 整个工作区', '当前目标不许被当成切过去了');
      assert.equal(s.calls.length, 1, '只发一次动作：' + JSON.stringify(s.calls));
      assert.equal(s.calls[0].action, 'add:新项目', '手动那行发的是 actionPrefix + 输入');
      assert.equal(s.calls[0].row, '__add');
      assert.deepEqual(s.errors, [], '不许留未捕获错误：' + JSON.stringify(s.errors));
      return { open: s.open, draft: s.draft, note: s.note, target: s.target, calls: s.calls.length };
    });

    /* ── 2. 异常且没生效：同上，且不重跑 ─────────────────────────────── */
    await step('抛出异常（状态没变）→ 保留输入与当前目标，显示原因，不重跑', async () => {
      await reset('throw');
      await enter();
      await delay(180);
      const s = await snap();
      assert.equal(s.open, true, '回执被拒不许把菜单收掉：' + JSON.stringify(s));
      assert.equal(s.draft, '新项目', '草稿仍在：' + JSON.stringify(s));
      assert.match(s.note, /丢了|IPC|请求失败|确认/, '要显示一句原因：' + JSON.stringify(s.note));
      assert.equal(s.target, '全局 · 整个工作区', '当前目标没变');
      assert.equal(s.calls.length, 1, '只重读状态、不盲目重跑动作：' + JSON.stringify(s.calls));
      assert.equal(s.applied.length, 0, '替身那边确实什么都没生效');
      assert.deepEqual(s.errors, [], '不许留未捕获错误：' + JSON.stringify(s.errors));
      return { open: s.open, draft: s.draft, note: s.note, calls: s.calls.length };
    });

    /* ── 3. 异常但已生效：按生效收场 ─────────────────────────────────── */
    await step('抛出异常但状态已变 → 收菜单、清草稿、目标刷新', async () => {
      await reset('throw-changed');
      await enter();
      await delay(180);
      const s = await snap();
      assert.equal(s.target, '项目 新项目', '替身把目标切了，重读该看得出来：' + JSON.stringify(s.target));
      assert.equal(s.open, false, '已经生效了就该收菜单：' + JSON.stringify(s));
      assert.equal(s.draft, null, '生效才清草稿（输入框随菜单一起消失）');
      assert.equal(s.calls.length, 1, '重读状态不算动作，不许再发一次：' + JSON.stringify(s.calls));
      assert.deepEqual(s.errors, [], '不许留未捕获错误：' + JSON.stringify(s.errors));
      return { target: s.target, open: s.open, calls: s.calls.length };
    });

    /* ── 4. 成功：只提交一次、收菜单、清草稿、目标刷新 ───────────────── */
    await step('成功 → 只提交一次、收菜单、清草稿、新目标刷新', async () => {
      await reset('success');
      await openMenu();
      await setValue('项目B');
      await enter();
      await delay(150);
      const s = await snap();
      assert.equal(s.open, false, '成功才收菜单：' + JSON.stringify(s));
      assert.equal(s.draft, null, '成功才清掉本次草稿');
      assert.equal(s.target, '项目 项目B', '新目标状态要刷新：' + JSON.stringify(s.target));
      assert.equal(s.calls.length, 1, '只提交一次：' + JSON.stringify(s.calls));
      assert.equal(s.note, '', '成（）功就不该留原因');
      assert.deepEqual(s.errors, [], '不许留未捕获错误：' + JSON.stringify(s.errors));
      return { target: s.target, open: s.open, calls: s.calls.length };
    });

    /* ── 5. 同一拍连按两下回车 → 只发一次 ────────────────────────────── */
    await step('连按两次回车 → 只发一次动作', async () => {
      await reset('success');
      await openMenu();
      await setValue('项目C');
      await enter(2);
      await delay(200);
      const s = await snap();
      assert.equal(s.calls.length, 1, '同一拍两下回车只算一次：' + JSON.stringify(s.calls));
      assert.equal(s.target, '项目 项目C', '结果只该切到那个目标一次：' + JSON.stringify(s.target));
      assert.deepEqual(s.errors, [], '不许留未捕获错误：' + JSON.stringify(s.errors));
      return { calls: s.calls.length, target: s.target };
    });

    /* ── 6. 空草稿回车 → 一个动作都不发，菜单不动 ─────────────────────── */
    await step('空草稿回车 → 不发动作', async () => {
      await reset('success');
      await openMenu();
      await setValue('   ');
      await enter();
      await delay(120);
      const s = await snap();
      assert.equal(s.calls.length, 0, '空白没有可提交的：' + JSON.stringify(s.calls));
      assert.equal(s.open, true, '菜单留在原地');
      assert.equal(s.draft, '   ', '用户打的字照旧留着');
      return { calls: s.calls.length, open: s.open };
    });

    /* ── 7. 点菜单项失败 → 一样留在菜单里显示原因 ────────────────────── */
    await step('点菜单项失败 → 留在菜单、显示原因', async () => {
      await reset('fail');
      await clickItem('项目A');
      await delay(150);
      const s = await snap();
      assert.equal(s.open, true, '点菜单项失败也不许收菜单：' + JSON.stringify(s));
      assert.match(s.note, /表里没有|插件/, '要显示原因：' + JSON.stringify(s.note));
      assert.equal(s.calls.length, 1, '只发一次：' + JSON.stringify(s.calls));
      assert.equal(s.calls[0].action, 'use');
      assert.equal(s.calls[0].row, '项目A');
      assert.equal(s.target, '项目 项目C', '当前目标不动');
      assert.deepEqual(s.errors, [], '不许留未捕获错误：' + JSON.stringify(s.errors));
      return { open: s.open, note: s.note, calls: s.calls.length };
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

/* ── 静态护栏：不许再退回"先清草稿 + finally 收菜单" ─────────────────── */
test('HeadStatus.tsx：清草稿与收菜单只由回执决定', () => {
  const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');

  assert.match(src, /inflight\.current = true;/, '要有同步锁（setBusy 是异步的，挡不住同一拍的第二下）');
  assert.match(src, /if \(inflight\.current\) return \{ kind: 'skipped' \};/, '锁要先问再用');
  assert.match(src, /r && r\.ok === true/, '只认"插件明确确认成功"这一个回执（不是 r?.ok 就算）');
  assert.match(src, /catch \(e\)[\s\S]{0,400}?reread\(\)/, '异常那条路要先重读当前状态再决定（不许直接重跑）');

  /* 收菜单 / 清草稿 只许出现在 settle 的 applied 分支里 */
  const settle = src.slice(src.indexOf('const settle = '), src.indexOf('const manual = menu.manual;'));
  assert.match(settle, /if \(out\.kind === 'applied'\) \{[\s\S]{0,200}?setDraft\(''\);[\s\S]{0,120}?setOpen\(false\);/,
    'applied 才清草稿 + 收菜单');
  assert.match(settle, /setNote\(out\.reason\)/, '失败要留下原因');

  /* 全文件里 setDraft('') / setOpen(false) 不许再出现在别的地方（尤其不许在发请求之前） */
  const clears = (src.match(/setDraft\(''\)/g) || []).length;
  assert.equal(clears, 1, 'setDraft(\'\') 只该在成功收场那一处');
  const closes = (src.match(/setOpen\(/g) || []).length;
  /* 4 处：初始 false、toggle 取反、成功收场 false、遮罩点击 false —— 多一处就说明收菜单又散出去了 */
  assert.equal(closes, 4, 'setOpen 只该有这几处（toggle / 遮罩 / 成功收场 / 初值）');

  /* 从前那条缝：setDraft('') 紧跟着发请求 —— 发请求之前不许动草稿 */
  const enterBlock = src.slice(src.indexOf("if (e.key !== 'Enter') return;"));
  assert.ok(enterBlock.indexOf('inflight.current') < enterBlock.indexOf('void fire('), '回车要先过锁再发');
  assert.ok(!enterBlock.includes("setDraft('')"), '回车那一路不许自己清草稿');
});

test('HeadStatus.tsx 使用一致的源码行尾', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assertUniformLineEndings(src, 'HeadStatus.tsx');
});

/* ── 真组件：七步交互（离屏 Electron + 真 HeadStatus）────────────────── */
test('真组件：失败/异常/成功/双击全过（离屏 Electron + 真 HeadStatus）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-head-status-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'head-status-fixture.tsx', loader: 'tsx' },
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
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);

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
