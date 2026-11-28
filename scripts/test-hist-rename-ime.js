#!/usr/bin/env node
/*
 * 侧栏历史会话「就地改名」—— 输入法（IME）组合期不许顺手提交半成品。
 *
 *   node scripts/test-hist-rename-ime.js
 *
 * ── 它盯的是哪一种错 ───────────────────────────────────────────────────
 * 从前 `HistRail` 那只编辑框对**所有** Enter 直接提交、对所有 Escape 直接退出，
 * 提交时还先把框摘掉。用拼音打标题时，"确认候选"那一下的回车会被当成提交：
 * 存进去的是半截拼音（`xinbiao`），框也没了。Escape 同理 —— 它只关框、
 * 紧接着的 blur 又把草稿提交上去了，"取消"其实没取消。
 *
 * ── 验什么（判据正文见 src/renderer/panel/chat/imeKeys.ts）──────────────
 *   1. 英语键盘：直接 Enter → 提交一次完整标题（原行为不许丢）；
 *   2. Escape 取消 → 关框、零提交，随后的 blur 也不许再提交；
 *   3. 组合期 Enter（isComposing）→ 不提交、框还在、草稿还在；
 *   4. 组合期 Escape → 不取消；
 *   5. compositionend 与 Enter **同拍**（Chromium 在 Windows 上就是这个次序）→ 仍不提交；
 *   6. 宽限过去后再 Enter → 只提交**一次**、标题完整；
 *   7. 提交之后紧跟的 blur（摘框引起的）→ 不写第二条；
 *   8. 组合期失焦 → 不提交半成品；等 compositionend 拿到完整标题才提交一次；
 *   9. 非组合的普通失焦（点外面）→ 照旧提交一次；
 *  10. 拖动历史项排序 → 照旧发一条 reorder（回归）。
 *
 * 手法与既有渲染层验收一致：esbuild 现编译**真 HistRail**，离屏 Electron 跑真 DOM，
 * 只把 window.ensoul 那一层换成按场景应答的替身（命令写进 __writes 供断言）。
 *
 * ⚠️ 诚实边界：这里是**按 Chromium 的事件次序**合成的 KeyboardEvent / CompositionEvent，
 * 不是真的微软拼音。真机验收清单见交付回执。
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

/* ── 页面那一层：最小 api 面 + 命令落进 __writes ──────────────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');

  window.__page = { errors: [], writes: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  /* 两条历史：k1 是这次要改名的那条，k2 给拖动排序用 */
  const HIST = {
    entries: [
      { key: 'k1', why: 'idle', from: 1000, to: 2000, title: '原名', ord: 2000,
        msgs: [{ role: 'user', content: '第一段对话' }] },
      { key: 'k2', why: 'idle', from: 500, to: 900, title: '更早的一条', ord: 900,
        msgs: [{ role: 'user', content: '第二段对话' }] },
    ],
    activeKey: '',
  };

  const noop = () => () => {};
  const read = async (file) => {
    if (String(file).includes('histconv/')) return JSON.stringify(HIST);
    return '';
  };
  window.ensoul = {
    fs: {
      root: async () => '',
      read,
      write: async (file, text) => { window.__page.writes.push({ file: String(file), text: String(text) }); return { ok: true }; },
      readJson: async () => ({ status: 'missing' }),
      list: async () => [],
    },
    workspace: { get: async () => ({ panels: {}, models: {}, status: {}, commands: [], layout: null, floating: [] }), onState: noop },
    panel: { patch: async () => null, activate: async () => true },
    chat: { running: async () => [], onRunning: noop },
    ui: { onLang: noop },
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { HistRail } from ${JSON.stringify(path.join(ROOT, 'src/renderer/panel/chat/HistRail.tsx').replace(/\\/g, '/'))};

function Fixture() {
  const panel = { id: 'hp', kind: 'chat', title: 'test', chatSide: true, chatW: 760, draft: '', outbox: [] };
  return (
    <div style={{ width: 400, height: 600, position: 'relative' }}>
      <HistRail panel={panel} />
    </div>
  );
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把十步真的走一遍 ───────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-hist-rename-ime-test');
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

    for (let i = 0; i < 80; i++) {
      if (await js('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await js('Boolean(window.__ready)'), true, '真 HistRail 挂上了');
    /* 等 useHist 第一拍读文件（它自己 1.5 秒一轮，这里只等第一拍落地）*/
    for (let i = 0; i < 40; i++) {
      if (await js('document.querySelectorAll(".hist-row").length === 2')) break;
      await delay(50);
    }
    assert.equal(await js('document.querySelectorAll(".hist-row").length'), 2, '两条历史都画出来了');

    /** 现状：框开没开、草稿、行上名字、写出去的命令 */
    const snap = () => js(`(() => {
      const input = document.querySelector('.hist-rename');
      const rows = [...document.querySelectorAll('.hist-row')];
      const writes = window.__page.writes;
      const cmds = writes.filter((item) => item.file.includes('histconv-inbox/')).map((item) => JSON.parse(item.text));
      return {
        editing: Boolean(input),
        draft: input ? input.value : null,
        names: rows.map((r) => r.querySelector('.hist-name') ? r.querySelector('.hist-name').textContent : ''),
        writes: writes.length,
        kinds: cmds.map((c) => c.kind),
        renames: cmds.filter((c) => c.kind === 'rename').map((c) => c.title),
        reorders: cmds.filter((c) => c.kind === 'reorder').length,
        errors: window.__page.errors,
      };
    })()`);

    const resetWrites = () => js('window.__page.writes.length = 0');
    const inputEl = `document.querySelector('.hist-rename')`;

    /** 右键第一行 → 菜单 → 点「重命名」 */
    const openRename = async (rowIndex = 0) => {
      await js(`(() => {
        const row = document.querySelectorAll('.hist-row')[${rowIndex}];
        if (!row) throw new Error('没有第 ${rowIndex} 行');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 8,
        }));
      })()`);
      await delay(80);
      await js(`(() => {
        const btn = document.querySelector('.hist-menu button');
        if (!btn) throw new Error('菜单里没有重命名');
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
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

    const blurInput = () => js(`(() => {
      const i = ${inputEl};
      if (!i) throw new Error('编辑框不在，没法失焦');
      i.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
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

    /* ── 1. 英语键盘：直接 Enter 提交一次 ─────────────────────────────── */
    await step('英语键盘 Enter → 提交一次完整标题', async () => {
      await resetWrites();
      await openRename();
      await setValue('英文标题 EN');
      await key('Enter');
      await delay(120);
      const s = await snap();
      assert.equal(s.editing, false, '提交后编辑框收起来');
      assert.deepEqual(s.renames, ['英文标题 EN'], '只写一条 rename，标题完整：' + JSON.stringify(s));
      assert.equal(s.writes, 1, '只写一次命令');
      return { renames: s.renames, writes: s.writes };
    });

    /* ── 2. Escape 取消 → 关框且零提交（随后 blur 也不许补刀）────────── */
    await step('Escape 取消 → 关框、零提交，blur 不补刀', async () => {
      await resetWrites();
      await openRename();
      await setValue('这条要取消');
      await key('Escape');
      await delay(80);
      assert.equal((await snap()).editing, false, 'Escape 要关框');
      /* 摘框之后浏览器还会派一次 blur —— 手动补一发，验证不许再提交 */
      await js(`(() => {
        document.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        return true;
      })()`);
      await delay(100);
      const s = await snap();
      assert.equal(s.writes, 0, '取消之后一条命令都不许写：' + JSON.stringify(s));
      return { writes: s.writes };
    });

    /* ── 3. 组合期 Enter → 不提交、框还在 ─────────────────────────────── */
    await step('组合期 Enter → 不提交、框与草稿都在', async () => {
      await resetWrites();
      await openRename();
      await setValue('原来的名字');
      await startComposition('xinbiao');
      await key('Enter', { isComposing: true, keyCode: 229 });
      await delay(80);
      const s = await snap();
      assert.equal(s.editing, true, '选词那一下不许把框关掉：' + JSON.stringify(s));
      assert.equal(s.writes, 0, '不许写命令（半成品拼音不许落盘）');
      assert.equal(s.draft, 'xinbiao', '草稿还是用户眼前那份');
      return { editing: s.editing, draft: s.draft };
    });

    /* ── 4. 组合期 Escape → 不取消 ───────────────────────────────────── */
    await step('组合期 Escape → 不取消（候选栏归输入法）', async () => {
      await key('Escape', { isComposing: true, keyCode: 229 });
      await delay(60);
      const s = await snap();
      assert.equal(s.editing, true, '组合期的 Escape 只关候选栏');
      assert.equal(s.writes, 0, '不许写命令');
      return { editing: s.editing };
    });

    /* ── 5. compositionend 与 Enter 同拍（Windows Chromium 的真实次序）── */
    await step('compositionend 同拍 Enter → 仍不提交', async () => {
      await composition('compositionend', '新标题');
      await setValue('新标题');
      await key('Enter'); // isComposing 已经是 false —— 正是那个坑
      await delay(60);
      const s = await snap();
      assert.equal(s.editing, true, '同拍那一下是「确认候选」，不是提交：' + JSON.stringify(s));
      assert.equal(s.writes, 0, '不写命令');
      return { editing: s.editing, draft: s.draft };
    });

    /* ── 6. 宽限过去后再 Enter → 只提交一次、标题完整 ─────────────────── */
    await step('宽限过后 Enter → 提交一次完整标题', async () => {
      await delay(120); /* 超过 IME_CONFIRM_GRACE_MS */
      await key('Enter');
      await delay(120);
      const s = await snap();
      assert.equal(s.editing, false, '第二下 Enter 才提交');
      assert.deepEqual(s.renames, ['新标题'], '标题是完整的，不是拼音：' + JSON.stringify(s));
      assert.equal(s.writes, 1, '只写一次 —— 一次 Enter 不许提交两遍');
      return { renames: s.renames, writes: s.writes };
    });

    /* ── 7. 提交后紧跟的 blur → 不写第二条 ────────────────────────────── */
    await step('提交后的 blur → 不写第二条', async () => {
      await js(`(() => {
        document.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        return true;
      })()`);
      await delay(120);
      const s = await snap();
      assert.equal(s.writes, 1, '摘框引起的 blur 不许再结算一次：' + JSON.stringify(s));
      return { writes: s.writes };
    });

    /* ── 8. 组合期失焦 → 等 compositionend 拿完整标题 ─────────────────── */
    await step('组合期失焦 → 不落半成品，compositionend 后才提交一次', async () => {
      await resetWrites();
      await openRename();
      await setValue('原名字二');
      await startComposition('shumian');
      await blurInput();
      await delay(80);
      let s = await snap();
      assert.equal(s.editing, true, '组合期失焦不许关框：' + JSON.stringify(s));
      assert.equal(s.writes, 0, '更不许把半截拼音提交上去');
      /* 输入法这时才结束组合：真机上 value 在 compositionend 之前就已经是完整标题 */
      await setValue('书面');
      await composition('compositionend', '书面');
      await delay(120);
      s = await snap();
      assert.equal(s.editing, false, '拿到完整标题后正常结算');
      assert.deepEqual(s.renames, ['书面'], '提交的是完整标题：' + JSON.stringify(s));
      assert.equal(s.writes, 1, '只写一次');
      return { renames: s.renames, writes: s.writes };
    });

    /* ── 9. 非组合的普通失焦（点外面）→ 照旧提交一次 ──────────────────── */
    await step('普通失焦（点外面）→ 照旧提交一次', async () => {
      await resetWrites();
      await openRename();
      await setValue('点外面提交的名字');
      await blurInput();
      await delay(120);
      const s = await snap();
      assert.equal(s.editing, false, '失焦照旧收框');
      assert.deepEqual(s.renames, ['点外面提交的名字'], '失焦提交原行为不许丢：' + JSON.stringify(s));
      assert.equal(s.writes, 1, '只写一次');
      return { renames: s.renames, writes: s.writes };
    });

    /* ── 10. 拖动历史项排序（回归）────────────────────────────────────── */
    await step('拖动历史项 → 照旧发一条 reorder', async () => {
      await resetWrites();
      /* 拖起与落下之间要隔一拍：drop 的判据读的是渲染闭包里的 `drag`，
         React 的 setState 不在同一个任务里就重渲染 —— 同拍连着发会读到空值 */
      await js(`(() => {
        const rows = document.querySelectorAll('.hist-row');
        const from = rows[0];
        if (!from) throw new Error('行不够');
        from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await delay(80);
      await js(`(() => {
        const rows = document.querySelectorAll('.hist-row');
        const to = rows[1];
        if (!to) throw new Error('行不够');
        to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true }));
        to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await delay(120);
      const s = await snap();
      assert.equal(s.reorders, 1, '拖走一行要发一条 reorder：' + JSON.stringify(s));
      assert.deepEqual(s.errors, [], '无未捕获错误');
      return { reorders: s.reorders };
    });

    report.ok = true;
    report.errors = await js('window.__page.errors');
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

/* ── 纯函数层：imeKeys 的判据（不依赖 Electron，先跑这一层）─────────── */
test('imeKeys：isComposing / 229 / 组合刚结束的宽限窗口', async () => {
  const esbuild = require('esbuild');
  const out = path.join(os.tmpdir(), `ensoul-ime-keys-${process.pid}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `export * from ${JSON.stringify(path.join(ROOT, 'src/renderer/panel/chat/imeKeys.ts').replace(/\\/g, '/'))};`,
      resolveDir: ROOT, sourcefile: 'ime-keys-entry.ts', loader: 'ts',
    },
    bundle: true, platform: 'neutral', format: 'esm', target: 'es2022',
    outfile: out, logLevel: 'silent',
  });
  const mod = await import('file://' + out.replace(/\\/g, '/'));
  const { isImeComposing, imeRecentlyEnded, imeOwnsKey, IME_CONFIRM_GRACE_MS } = mod;

  /* 1. 标准那一条 + 兼容键码 229 */
  assert.equal(isImeComposing({ nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ keyCode: 229 }), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false }, keyCode: 13 }), false);
  assert.equal(isImeComposing(null), false);

  /* 2. 宽限窗口 */
  assert.equal(imeRecentlyEnded(0, 0), false, '没组合过就不算');
  assert.equal(imeRecentlyEnded(1000, 1000 + IME_CONFIRM_GRACE_MS - 1), true);
  assert.equal(imeRecentlyEnded(1000, 1000 + IME_CONFIRM_GRACE_MS + 1), false);
  /* 时钟倒退（不可能，但不许当成"刚刚结束"）*/
  assert.equal(imeRecentlyEnded(2000, 1000), false);

  /* 3. imeOwnsKey：只管 Enter / Escape，别的键不背锅 */
  assert.equal(imeOwnsKey({ key: 'Enter', nativeEvent: { isComposing: false } }, 0, 1000), false, '没组合过的普通 Enter 要放行');
  assert.equal(imeOwnsKey({ key: 'Enter' }, 1000, 1010), true, '组合刚结束的同拍 Enter 归输入法');
  assert.equal(imeOwnsKey({ key: 'Escape' }, 1000, 1010), true, '同拍 Escape 也归输入法（只关候选栏）');
  assert.equal(imeOwnsKey({ key: 'a' }, 1000, 1010), false, '普通字母不许被吞掉');
  assert.equal(imeOwnsKey({ key: 'Enter' }, 1000, 1000 + IME_CONFIRM_GRACE_MS + 50), false, '过了宽限就是用户要提交');

  fs.rmSync(out, { force: true });
});

test('真组件：十步交互全过（离屏 Electron + 真 HistRail）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-hist-rename-ime-'));

  await esbuild.build({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'hist-rename-fixture.tsx', loader: 'tsx' },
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
