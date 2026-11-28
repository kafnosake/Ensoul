#!/usr/bin/env node
/*
 * 排队条「改这句」的编辑框 —— 输入法（IME）组合期不许把「确认候选」那一下的回车当成保存。
 *
 *   node scripts/test-outbox-ime.js
 *
 * ── 它盯的是哪一种错 ───────────────────────────────────────────────────
 * 从前 Outbox.tsx 那只 `<input class="outbox-edit">` 对**所有** Enter 直接 submitEdit、
 * 对所有 Escape 直接 setEditing(null)。用中文输入法打拼音时，"上屏选词"那一下的回车
 * 会被当成保存：存进去的是半截拼音（`xinbiao`），编辑框也随之收起 —— 而这条半成品
 * 这一轮跑完还会照常被发出去。Escape 同理：候选窗口开着时按一下，编辑框就没了。
 *
 * ── 验什么（判据正文见 src/renderer/panel/chat/imeKeys.ts）──────────────
 *   1. 英语键盘：Enter → 保存一次、编辑框收起（原行为不许丢）；
 *   2. 组合期 Enter（isComposing + 229）→ 零保存、框还在、草稿还在（第一次回车只上屏）；
 *   3. compositionend 与 Enter **同拍**（Chromium 在 Windows 上就是这个次序）→ 仍不保存；
 *   4. 宽限过去后再 Enter → 只保存**一次**、文字是完整那句（不是拼音）；
 *   5. 组合期 Escape → 不取消：框还在、草稿还在、零保存；
 *   6. compositionend 同拍 Escape → 仍不取消；
 *   7. 宽限过后 Escape → 照旧取消（收框、零保存）；
 *   8. 无组合的普通 Escape → 照旧取消（回归）。
 *
 * 手法与既有渲染层验收一致：esbuild 现编译**真 Outbox**，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 那一层换成按场景应答的替身（保存请求记进 __page.saves 供断言）。
 *
 * ⚠️ 诚实边界：这里是**按 Chromium 的事件次序**合成的 KeyboardEvent / CompositionEvent，
 * 不是真的微软拼音。真机验收清单见交付回执。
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
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron',
);

/* ── 页面那一层：最小 api 面 + 保存请求落进 __page.saves ──────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');

  window.__page = { errors: [], saves: [], steers: 0, removes: 0 };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  /* 队里就一条：这条就是要改写的那条（id 要和 fixtureRenderer 里那份 props 对上） */
  const QUEUE = [{ id: 'q1', text: '原来的那句', at: 1000 }];
  const noop = () => () => {};

  window.ensoul = {
    workspace: {
      onState: noop,
      get: async () => ({ workspace: 'outbox-ime-fixture', panels: { hp: { createdAt: 1000, outbox: QUEUE } } }),
    },
    chat: {
      onMessage: noop,
      outbox: async () => ({ queue: QUEUE, steer: [], runId: '' }),
      onSteer: noop,
      onRunning: noop,
      /* 保存请求：记下来 + 一律回 ok（"存上了"这一条判据由 test-outbox-edit.js 覆盖） */
      queueEdit: async (panelId, id, text) => {
        window.__page.saves.push({ panelId: String(panelId), id: String(id), text: String(text) });
        return { ok: true };
      },
      queueSteer: async () => { window.__page.steers += 1; return { ok: true }; },
      queueRemove: async () => { window.__page.removes += 1; return { ok: true }; },
    },
    ui: { onLang: noop, getLang: async () => 'zh', setLang: async () => true },
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Outbox } from ${JSON.stringify(path.join(ROOT, 'src/renderer/panel/chat/Outbox.tsx').replace(/\\/g, '/'))};

/* 队列从 props 来（真界面也是这样：跟着工作区快照回来） */
const QUEUE = [{ id: 'q1', text: '原来的那句', at: 1000 }];

function Fixture() {
  return (
    <div style={{ width: 460, height: 320, position: 'relative' }}>
      <Outbox panelId="hp" queue={QUEUE} busy={false} />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把八步真的走一遍 ───────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-outbox-ime-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 560, height: 420, show: false,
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
    assert.equal(await js('Boolean(window.__ready)'), true, '真 Outbox 挂上了');

    /* 排队那一段要画出来（挂载时先问一次 chat:outbox） */
    for (let i = 0; i < 40; i++) {
      if (await js('document.querySelectorAll(".outbox-row").length >= 1')) break;
      await delay(50);
    }
    assert.ok(await js('document.querySelectorAll(".outbox-row").length >= 1'), '队列那一条要画出来');

    /** 现状：框开没开、草稿、保存按钮标题、已经发出去的保存请求 */
    const snap = () => js(`(() => {
      const input = document.querySelector('.outbox-edit');
      const btns = [...document.querySelectorAll('.outbox-btn')];
      const saveBtn = btns.find((b) => { const x = b.textContent.trim(); return x === '存' || x === '存…'; });
      const errEl = document.querySelector('.outbox-edit-err');
      return {
        editing: Boolean(input),
        draft: input ? input.value : null,
        saveBtn: saveBtn ? saveBtn.textContent.trim() : null,
        saves: window.__page.saves.slice(),
        err: errEl ? errEl.textContent : '',
        errors: window.__page.errors.slice(),
      };
    })()`);

    const resetSaves = () => js('window.__page.saves.length = 0');
    const inputEl = `document.querySelector('.outbox-edit')`;

    /** 点那一条上的「改」→ 编辑框开起来 */
    const openEdit = async () => {
      await js(`(() => {
        const btn = [...document.querySelectorAll('.outbox-btn')].find((b) => b.textContent.trim() === '改');
        if (!btn) throw new Error('没有「改」按钮');
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await delay(80);
      const s = await snap();
      assert.equal(s.editing, true, '编辑框要开起来：' + JSON.stringify(s));
      return s;
    };

    /** 把输入框的值改成 v（React 受控组件要走原生 setter + input 事件） */
    const setValue = (v) => js(`(() => {
      const i = ${inputEl};
      if (!i) throw new Error('编辑框不在');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, ${JSON.stringify(v)});
      i.dispatchEvent(new Event('input', { bubbles: true }));
      return i.value;
    })()`);

    const key = (k, opts = {}) => js(`(() => {
      const i = ${inputEl};
      if (!i) throw new Error('编辑框不在，收不到按键');
      i.dispatchEvent(new KeyboardEvent('keydown', Object.assign({
        key: ${JSON.stringify(k)}, bubbles: true, cancelable: true,
      }, ${JSON.stringify(opts)})));
      return true;
    })()`);

    const composition = (type, data = '') => js(`(() => {
      const i = ${inputEl};
      if (!i) throw new Error('编辑框不在，收不到组合事件');
      i.dispatchEvent(new CompositionEvent(${JSON.stringify(type)}, { bubbles: true, cancelable: true, data: ${JSON.stringify(data)} }));
      return true;
    })()`);

    /** 组合开始：记状态 + 打半截拼音（preedit 会进 value） */
    const startComposition = async (preedit = 'xinbiao') => {
      await composition('compositionstart');
      await setValue(preedit);
      await delay(20);
    };

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 1. 英语键盘：直接 Enter 保存一次 ─────────────────────────────── */
    await step('英语键盘 Enter → 保存一次、编辑框收起', async () => {
      await resetSaves();
      await openEdit();
      await setValue('英文那句 EN');
      await key('Enter');
      await delay(120);
      const s = await snap();
      assert.equal(s.editing, false, '保存回来之后编辑框收起来：' + JSON.stringify(s));
      assert.equal(s.saves.length, 1, '只发一次保存请求：' + JSON.stringify(s.saves));
      assert.equal(s.saves[0].id, 'q1', '保存的是这一条');
      assert.equal(s.saves[0].text, '英文那句 EN', '存的是完整那句');
      return { saves: s.saves, editing: s.editing };
    });

    /* ── 2. 组合期 Enter → 零保存、框与草稿都在（第一次回车只上屏）───── */
    await step('组合期 Enter → 零保存、框与草稿都在', async () => {
      await resetSaves();
      await openEdit();
      await setValue('原来的那句');
      await startComposition('xinbiao');
      await key('Enter', { isComposing: true, keyCode: 229 });
      await delay(80);
      const s = await snap();
      assert.equal(s.editing, true, '选词那一下不许把框关掉：' + JSON.stringify(s));
      assert.equal(s.saves.length, 0, '不许发保存请求（半截拼音不许落盘）：' + JSON.stringify(s.saves));
      assert.equal(s.draft, 'xinbiao', '草稿还是用户眼前那份');
      assert.equal(s.saveBtn, '存', '不许出现「存…」提交态');
      return { editing: s.editing, draft: s.draft, saves: s.saves.length, saveBtn: s.saveBtn };
    });

    /* ── 3. compositionend 与 Enter 同拍 → 仍不保存（Chromium 的那个坑）── */
    await step('组合结束同拍 Enter → 仍不保存（宽限窗口）', async () => {
      await setValue('新标题');
      await composition('compositionend', '新标题');
      await key('Enter'); // isComposing 已经是 false —— 正是那个坑
      await delay(60);
      const s = await snap();
      assert.equal(s.editing, true, '同拍那一下是「确认候选」，不是保存：' + JSON.stringify(s));
      assert.equal(s.saves.length, 0, '不写保存请求');
      assert.equal(s.draft, '新标题', 'compositionend 补进来的必须是完整那句：' + JSON.stringify(s.draft));
      return { editing: s.editing, draft: s.draft, saves: s.saves.length };
    });

    /* ── 4. 宽限过去后再 Enter → 只保存一次、文字完整 ─────────────────── */
    await step('宽限过后 Enter → 保存一次完整那句', async () => {
      await delay(120); /* 超过 IME_CONFIRM_GRACE_MS */
      await key('Enter');
      await delay(120);
      const s = await snap();
      assert.equal(s.editing, false, '第二下 Enter 才保存');
      assert.equal(s.saves.length, 1, '只保存一次 —— 一次 Enter 不许提交两遍：' + JSON.stringify(s.saves));
      assert.equal(s.saves[0].text, '新标题', '存的是完整那句，不是拼音：' + JSON.stringify(s.saves));
      assert.equal(s.err, '', '这一条没出错');
      return { saves: s.saves, editing: s.editing };
    });

    /* ── 5. 组合期 Escape → 不取消：框在、草稿在、零保存 ───────────────── */
    await step('组合期 Escape → 不取消、零保存', async () => {
      await resetSaves();
      await openEdit();
      await setValue('原来的那句');
      await startComposition('shumian');
      await key('Escape', { isComposing: true, keyCode: 229 });
      await delay(80);
      const s = await snap();
      assert.equal(s.editing, true, '候选开着时的 Escape 只关候选，不许收起编辑框：' + JSON.stringify(s));
      assert.equal(s.draft, 'shumian', '文本不许丢');
      assert.equal(s.saves.length, 0, '更不许顺手保存');
      return { editing: s.editing, draft: s.draft, saves: s.saves.length };
    });

    /* ── 6. compositionend 同拍 Escape → 仍不取消 ──────────────────────── */
    await step('组合结束同拍 Escape → 仍不取消', async () => {
      await setValue('书面');
      await composition('compositionend', '书面');
      await key('Escape');
      await delay(60);
      const s = await snap();
      assert.equal(s.editing, true, '同拍那一下至多把候选栏关了，编辑框要留在原地：' + JSON.stringify(s));
      assert.equal(s.draft, '书面', '文本仍在');
      assert.equal(s.saves.length, 0);
      return { editing: s.editing, draft: s.draft };
    });

    /* ── 7. 宽限过后 Escape → 照旧取消（收框、零保存）─────────────────── */
    await step('宽限过后 Escape → 照旧取消', async () => {
      await delay(120);
      await key('Escape');
      await delay(80);
      const s = await snap();
      assert.equal(s.editing, false, '组合结束之后的 Escape 仍可取消编辑');
      assert.equal(s.saves.length, 0, '取消就是一条都不保存：' + JSON.stringify(s.saves));
      return { editing: s.editing, saves: s.saves.length };
    });

    /* ── 8. 无组合的普通 Escape → 照旧取消（回归）─────────────────────── */
    await step('普通 Escape → 照旧取消（回归）', async () => {
      await resetSaves();
      await openEdit();
      await setValue('这条要取消');
      await key('Escape');
      await delay(80);
      const s = await snap();
      assert.equal(s.editing, false, '普通 Escape 要收框');
      assert.equal(s.saves.length, 0, '取消不许留下任何保存请求');
      assert.deepEqual(s.errors, [], '全程无未捕获错误：' + JSON.stringify(s.errors));
      return { editing: s.editing, saves: s.saves.length, errors: s.errors };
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

/* ── 静态护栏：这一道判据不许被人再删回"直接提交" ───────────────────── */
test('Outbox.tsx：编辑框的 keydown 先过输入法判据，再谈保存/取消', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Outbox.tsx'), 'utf8').replace(/\r\n/g, '\n');

  assert.match(src, /import \{ imeOwnsKey, isImeComposing \} from '\.\/imeKeys';/, '判据只该用 imeKeys.ts 那一条（别再就地现写一套）');
  // test-outbox-edit.js exercises composition ownership and committed text on the real component.
  const keydown = src.slice(src.indexOf('onKeyDown={(e) => {'));
  const guard = keydown.indexOf('imeOwnsKey(e,');
  assert.ok(guard >= 0, '键盘事件要经过输入法判据');
  for (const key of ['Enter', 'Escape']) {
    assert.ok(keydown.indexOf(`if (e.key === '${key}')`) > guard, `判据必须在 ${key} 提交或取消之前`);
  }
});

test('Outbox.tsx 使用一致的源码行尾', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Outbox.tsx'), 'utf8');
  assertUniformLineEndings(src, 'Outbox.tsx');
});

/* ── 真组件：八步交互（离屏 Electron + 真 Outbox）────────────────────── */
test('真组件：八步 IME 交互全过（离屏 Electron + 真 Outbox）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-outbox-ime-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'outbox-ime-fixture.tsx', loader: 'tsx' },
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
