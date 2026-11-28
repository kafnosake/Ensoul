#!/usr/bin/env node
/*
 * 侧栏浮窗「重命名面板」只认主进程回执 —— 自检。
 *
 *   node scripts/test-sidebar-rename.js
 *
 * ── 它盯的是哪一种假成功 ────────────────────────────────────────────────
 * `SidebarMonitor.saveRename` 从前是：
 *
 *     setEditingId(null);                                   // ← 先收编辑框
 *     if (cur.panelId) await api.panel.patch(...).catch(() => {});   // ← 拒绝当没事
 *     saveStarredMeta(...); setHoveredUnit(...); setActiveUnit(...); setUnits(...);  // ← 无条件改名
 *
 * 于是 patch 被拒（面板不在、主进程报错、IPC 断了）之后，界面照样改成新名字，
 * 用户以为改成功了；重启一看标题还是旧的，收藏名与面板真实标题从此对不上。
 *
 * ── 验什么 ────────────────────────────────────────────────────────────
 *   1. patch 被拒（Promise rejected）→ 列表行 / 卡片 / 收藏缓存三处名字**一个都不变**，
 *      编辑框还开着、刚打的字原样还在，卡片里挂着「改名没保存」+ 可点的「重试」；
 *   2. 同一份草稿再按「重试」且这次回执成功 → 三处名字一起改成新名，编辑框与提示收掉；
 *   3. 主进程回 null（面板不在）→ 同样按失败处理（不许当成功）；
 *   4. 没有真实面板的那一行（只有收藏元数据）→ 维持纯本地路径，不发 patch、照样改名。
 *
 * 手法同 scripts/test-clipboard-confirm.js：esbuild 现编译真组件，离屏 Electron 跑真 DOM，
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

/* ── 页面那一层：最小 api 面 + 可按场景应答的 patch ───────────────────── */
const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  localStorage.setItem('ensoul_sidebar_expanded', 'true');
  /* 这一行是**收藏**的：改名成功与否都要看收藏缓存里那份名字 */
  localStorage.setItem('ensoul_sidebar_starred', JSON.stringify(['p-rename']));
  localStorage.setItem('ensoul_sidebar_starred_meta', JSON.stringify({
    'p-rename': { id: 'p-rename', name: '原名', accent: '#5b8cff', at: 1000, lastMsg: '旧消息' },
  }));

  window.__page = { errors: [], patches: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  /* 面板本体：patch 成功时这里才会真的换标题（= 主进程 store 那一步） */
  const panel = { id: 'p-rename', kind: 'chat', title: '原名', look: {}, spec: { body: 'messages' }, status: 'idle' };
  const workspace = { panels: { 'p-rename': panel }, models: {}, status: {}, commands: [], layout: null, floating: [] };

  /* 测试脚本用 __verdict 决定下一次 patch 的结局：'reject' / 'null' / 'ok' */
  window.__verdict = 'reject';
  const noop = () => () => {};

  window.ensoul = {
    workspace: { get: async () => workspace, onState: noop },
    panel: {
      patch: async (id, patch) => {
        window.__page.patches.push({ id, patch });
        const v = window.__verdict;
        if (v === 'reject') throw new Error('主进程拒绝了这次改名');
        if (v === 'null') return null;
        if (!workspace.panels[id]) return null;
        Object.assign(workspace.panels[id], patch);
        return workspace.panels[id];
      },
      activate: async () => true,
      reopen: async () => null,
    },
    fs: { root: async () => '', list: async () => [], read: async () => '', readJson: async () => ({ status: 'missing' }), write: async () => { throw new Error('no'); } },
    closed: { list: async () => [] },
    dock: { drop: async () => true },
    chat: {
      running: async () => [], askState: async () => ({ ask: null }),
      onRunning: noop, onAsk: noop, send: async () => true,
    },
    ui: { onLang: noop },
  };

  /* 名册里有一位**没有面板**的员工：那一行没有 panelId，重命名走纯本地路径 */
  const contacts = [{ id: 'emp-x', name: '员工甲', dept: '开发组', role: '测试' }];
  window.ensoul.fs.readJson = async (file) => {
    if (String(file).endsWith('eschat.json')) return { status: 'ready', data: { contacts } };
    if (String(file).endsWith('dispatch.inbox.json')) return { status: 'ready', data: { entries: [] } };
    if (String(file).endsWith('todo.json')) return { status: 'ready', data: { panels: {} } };
    return { status: 'missing' };
  };

  /** 主进程那一份面板（= 重启后读到的标题） */
  window.__panelTitle = () => workspace.panels['p-rename'].title;
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SidebarMonitor } from ${JSON.stringify(path.join(ROOT, 'src/renderer/shell/SidebarMonitor.tsx').replace(/\\/g, '/'))};

function Fixture() {
  const ws = {
    panels: { 'p-rename': { id: 'p-rename', kind: 'chat', title: '原名', look: {}, spec: { body: 'messages' }, status: 'idle' } },
    models: {}, status: {}, commands: [], layout: null, floating: [],
  };
  return <SidebarMonitor ws={ws} onHide={() => {}} />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：三个场景真的点一遍 ──────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-sidebar-rename-test');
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

    /** 快照：列表行 / 卡片 / 收藏缓存 / 编辑框 / 提示条，一次全取 */
    const snap = () => js(`(() => {
      const row = document.querySelector('.sbm-item[data-panel-id="p-rename"]');
      const pop = document.querySelector('.sbm-popover');
      const input = document.querySelector('.sbm-pop-name-input');
      const shown = document.querySelector('.sbm-pop-name');
      const err = document.querySelector('.sbm-pop-rename-err');
      let meta = {};
      try { meta = JSON.parse(localStorage.getItem('ensoul_sidebar_starred_meta') || '{}'); } catch {}
      return {
        rowName: row ? row.querySelector('.sbm-name')?.textContent : null,
        cardName: shown ? shown.textContent : null,
        cardOpen: Boolean(pop),
        editing: Boolean(input),
        draft: input ? input.value : null,
        error: err ? err.textContent : null,
        retry: Boolean(document.querySelector('.sbm-pop-rename-retry')),
        metaName: meta['p-rename'] ? meta['p-rename'].name : null,
        patches: window.__page.patches.length,
        popText: pop ? pop.textContent.slice(0, 160) : null,
      };
    })()`);

    /** 悬到某一列行的那一行 → 等 120ms 的悬停闸 → 卡片出来 */
    const hoverRow = async (rowSel) => {
      /*
       * React 的 onMouseEnter 是从 **mouseover** 合成的（它不看原生 mouseenter）：
       * 直接 dispatch 'mouseenter' 组件收不到，卡片永远不会冒出来 —— 上一版就栽在这儿。
       * relatedTarget 给 body 才算是"从外面进来"，mouseover 还必须是冒泡的。
       */
      await js(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSel)});
        if (!row) throw new Error('找不到这一行：' + ${JSON.stringify(rowSel)});
        const rect = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('mouseover', {
          bubbles: true, relatedTarget: document.body,
          clientX: rect.left + 10, clientY: rect.top + 10,
        }));
      })()`);
      await delay(220);
    };
    const openCard = () => hoverRow('.sbm-item[data-panel-id="p-rename"]');
    const startRename = async (name = '新名字') => {
      await js(`document.querySelector('.sbm-pop-name-wrap').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
      await delay(120);
      await js(`(() => {
        const input = document.querySelector('.sbm-pop-name-input');
        if (!input) throw new Error('编辑框没开');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(name)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await delay(60);
    };
    /**
     * 让编辑框"失焦"。
     *
     * 别用 `i.blur()`：离屏窗口没有真焦点，blur 事件不一定发；而且 React 的 `onBlur`
     * 走的是**冒泡的 focusout**，原生 blur 不冒泡它也收不到。这里直接派 focusout。
     */
    const blurInput = async () => {
      await js(`(() => {
        const i = document.querySelector('.sbm-pop-name-input');
        if (!i) throw new Error('编辑框不在，没法失焦');
        i.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      })()`);
      await delay(200);
    };

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 0. 起始：卡片能开、编辑框能开 ─────────────────────────────────── */
    await step('卡片与编辑框就位', async () => {
      await openCard();
      let s = await snap();
      assert.equal(s.cardOpen, true, '悬停要出卡片：' + JSON.stringify(s));
      await startRename();
      s = await snap();
      assert.equal(s.editing, true);
      assert.equal(s.draft, '新名字');
      return { cardName: s.cardName, draft: s.draft };
    });

    /* ── 1. patch 被拒：三处名字不变、草稿还在、提示可重试 ─────────────── */
    await step('patch 被拒 → 名字不变 + 草稿在 + 可重试', async () => {
      await js(`window.__verdict = 'reject'`);
      await blurInput();
      const s = await snap();
      assert.equal(s.rowName, '原名', '列表行名字必须还是旧的：' + JSON.stringify(s));
      assert.equal(s.metaName, '原名', '收藏缓存名字必须还是旧的');
      assert.equal(s.editing, true, '编辑框不许收起：' + JSON.stringify(s));
      assert.equal(s.draft, '新名字', '刚打的字不许丢：' + JSON.stringify(s));
      assert.match(String(s.error), /改名没保存/, '要有可重试的提示：' + JSON.stringify(s));
      assert.equal(s.retry, true, '提示旁边要有「重试」：' + JSON.stringify(s));
      assert.equal(s.patches, 1, '确实发过一次 patch：' + JSON.stringify(s));
      assert.equal(s.cardName, null, '编辑框还在时卡片上不该显示成新名字');
      return { rowName: s.rowName, draft: s.draft, error: s.error.trim() };
    });

    /* ── 2. 重试成功：三处一起改、编辑框与提示收掉 ─────────────────────── */
    await step('重试成功 → 列表 / 卡片 / 收藏一起改成新名', async () => {
      await js(`window.__verdict = 'ok'`);
      await js(`document.querySelector('.sbm-pop-rename-retry').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
      await delay(200);
      const s = await snap();
      assert.equal(s.rowName, '新名字', '列表行要改成新名：' + JSON.stringify(s));
      assert.equal(s.metaName, '新名字', '收藏缓存要跟着改');
      assert.equal(s.editing, false, '成功后编辑框收掉');
      assert.equal(s.error, null, '成功后提示收掉');
      assert.equal(s.cardName, '新名字', '卡片标题是新名');
      assert.equal(await js(`window.__panelTitle()`), '新名字', '主进程那份（= 重启后的标题）也是新名');
      return { rowName: s.rowName, metaName: s.metaName, panelTitle: '新名字' };
    });

    /* ── 3. 主进程回 null（面板不在）：不许当成功 ───────────────────────── */
    await step('patch 回 null → 按失败处理', async () => {
      await openCard();
      await startRename('又改一次');
      await js(`window.__verdict = 'null'`);
      await blurInput();
      const s = await snap();
      assert.equal(s.rowName, '新名字', '名字不该被 null 回执改掉：' + JSON.stringify(s));
      assert.equal(s.editing, true, 'null 也要留着草稿：' + JSON.stringify(s));
      assert.equal(s.draft, '又改一次', '草稿原样留着：' + JSON.stringify(s));
      assert.match(String(s.error), /没有这块面板|改名没保存/, '要说清是没这块面板：' + String(s.error));
      return { rowName: s.rowName, draft: s.draft, error: String(s.error).trim() };
    });

    /* ── 4. 纯本地那一行（没有真实面板）：维持原路径 ────────────────────── */
    await step('没有真实面板的行 → 纯本地改名（不发 patch）', async () => {
      /* 通讯录里那位员工没有面板：panelId 为空。先切到那一屏 */
      await js(`(() => {
        const tab = [...document.querySelectorAll('.sbm-view')].find((b) => b.textContent.includes('通讯录'));
        if (!tab) throw new Error('没有通讯录那一屏');
        tab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()`);
      await delay(200);
      await hoverRow('.sbm-item[data-unit-id="emp-x"]');
      await startRename();
      const before = await snap();
      assert.equal(before.editing, true, '员工那一行也能开编辑框：' + JSON.stringify(before));
      /* 这一行没有 true panel —— 改名只写本地，一次 patch 都不该发 */
      await blurInput();
      const s = await snap();
      assert.equal(s.patches, 3, '纯本地路径不许再发 patch（前三条用例各发过 1 次）: ' + JSON.stringify(s));
      assert.equal(s.editing, false, '纯本地改完就收编辑框');
      assert.equal(s.error, null, '纯本地路径不会报失败');
      assert.equal(await js(`window.__panelTitle()`), '新名字', '主进程那份一个字都没被这一路碰到');
      return { patches: s.patches - 3, editing: s.editing };
    });

    const errors = await js(`window.__page.errors`);
    assert.deepEqual(errors, [], '页面里不该有未处理异常');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, report }, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'sidebar rename test timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 40000);

  run().catch((error) => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

/* ── 静态护栏：接线上不许退回"吞拒绝 + 无条件改名" ───────────────────── */
test('saveRename 的接线：以回执为唯一确认点', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/shell/SidebarMonitor.tsx'), 'utf8').replace(/\r\n/g, '\n');
  /** 注释里会提到旧写法，判代码前先剥掉注释 */
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const body = code.slice(code.indexOf('const saveRename = async () => {'), code.indexOf('const closePopover'));
  assert.ok(body.length > 0, 'saveRename 还在');
  assert.equal(/catch\(\(\)\s*=>\s*\{\}\)/.test(body), false, '不许再把 patch 的拒绝吞掉');
  assert.match(body, /const saved = await api\.panel\.patch\(/, '要拿回执');
  assert.match(body, /if \(failed\)/, '失败要单独分支');
  assert.match(body, /setEditingId\(cur\.id\)/, '失败要把编辑框挂回去（草稿不丢）');
  assert.match(body, /setRenameError\(\{ id: cur\.id, why: failed \}\)/, '失败要给可重试的提示');
  /* 提交显示名与收藏缓存那几句必须在失败分支之后 —— 用位置比一遍 */
  const failedIdx = body.indexOf('if (failed)');
  const commitIdx = body.indexOf('saveStarredMeta(starredMetaRef.current)');
  assert.ok(failedIdx > 0 && commitIdx > failedIdx, '先判回执、再提交名字');
  /* 回车 + 失焦会连发两次：回执落地必须先判序号，迟到的旧结局不许改写现场 */
  const seqIdx = body.indexOf('renameSeqRef.current !== seq');
  assert.ok(seqIdx > body.indexOf('await api.panel.patch('), '回执之后要判序号');
  /* 纯本地那一路不能被这次改造弄丢：没有 panelId 就不发 patch */
  assert.match(body, /if \(cur\.panelId\)/, '纯本地路径的判据还在');
});

test('真组件：拒绝 → 名字不变草稿在；重试成功 → 三处一致（离屏 Electron）', async () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-sidebar-rename-'));

  /**
   * `panelAvatarUrl.ts` 用 `import.meta.glob`（vite 才有）—— 离屏打包里换成一张都没有的替身，
   * 头像资源缺失时，组件会显示名称的首字母。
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
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'sidebar-rename-fixture.tsx', loader: 'tsx' },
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
    cwd: box, env, encoding: 'utf8', timeout: 90000, windowsHide: true,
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
