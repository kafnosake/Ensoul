/*
 * 「文件过滤只允许打开当前关键词的结果」的组件级验收（tk-u30rihaa）
 *
 *   node scripts/test-filetree-query-gate.js
 *
 * 缺陷：把关键词从 A 改成 B 之后，在新一轮结果回来之前
 * 按回车 / 点旧结果行，打开的是**上一轮**的首项；旧查询留下的行还留着可点。
 *
 * 打法与既有渲染层验收一致（离屏 Electron + 真 React + 真 DOM + esbuild 现编译，不新增依赖）。
 * 关键：`typeQuery` 与 `pressEnter` / `clickRow` 都在**同一个 executeJavaScript 里**连着做 ——
 * 那正是缺陷现场：用户手上已经敲了新词，React state 还停在上一次渲染。
 *
 * 验收各条：
 *   1. slow A→B 回车：改词同一 tick 按回车，A 的首项一个都不许打开；B 回来后再回车只开 B 的第一条；
 *   2. slow A→B 点旧行：同一 tick 点 A 那一行，不许打开；且 B 回来**不会**自动打开 A 留下的首项；
 *   3. 快速退格：A→AB→A 两击，停用的旧行点不动，稳定后回车开的是 A 的；
 *   4. 清空：Escape / 删空 → 回到目录树，回车不打开任何东西；
 *   5. 搜索失败（某目录读不出来）：不许说「没有匹配的文件」，回车不打开；
 *   6. 文件结果 → 目录结果：切词后旧的文件行停用；新结果里点目录行在树中展开、清空过滤；
 *   7. IPC 已兑现目录读取失败：结果不完整，可在目录恢复后续搜；
 *   8. 大目录续搜期间再次点击：已扫到的文件不会丢失；
 *   9. 搜索回执到达时，隐藏的目录树不额外遍历根目录的文件；
 *  10. 根目录和子目录读取失败显示可重试诊断，旧工作区的错误回执不污染新工作区。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const electronName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
  : process.platform === 'win32' ? 'electron.exe' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronName);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-filetree-qgate-'));

/* ── 页面那一层：受控 fs + 最小 api 面 ───────────────────────────────── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__page = { errors: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  const mk = (name, dir, p) => ({ name, dir, path: p, size: dir ? 0 : 8 });
  window.__fx = {
    data: {
      '.': [mk('alpha.txt', false, 'alpha.txt'), mk('beta.ts', false, 'beta.ts'), mk('docs', true, 'docs'), mk('src', true, 'src'), mk('lib', true, 'lib')],
      docs: [mk('doc-a.md', false, 'docs/doc-a.md')],
      src: [mk('beta-inside.txt', false, 'src/beta-inside.txt')],
      /* lib 一直没被展开过 —— 过滤扫描每次都会去列它，正好拿来验「读不出来」 */
      lib: [mk('lib-x.txt', false, 'lib/lib-x.txt')],
    },
    /* 读不出来的目录（按相对路径点名），用来验"搜索失败" */
    broken: {},
    log: [],
    opens: [],
    wsState: { workspace: 'D:/ws', panels: {}, layout: null, floating: [], models: {}, status: {}, commands: [] },
    wsCb: null,
  };

  window.__gate = { on: false, q: [] };
  const push = (rec) => { if (!window.__gate.on) { rec.go(); return; } window.__gate.q.push(rec); };
  window.__gate.release = (sel) => {
    const match = typeof sel === 'function' ? sel : (r) => r.rel === sel;
    const out = window.__gate.q.filter(match);
    window.__gate.q = window.__gate.q.filter((r) => !out.includes(r));
    out.forEach((r) => r.go());
    return out.length;
  };
  window.__gate.releaseAll = () => window.__gate.release(() => true);
  window.__gate.pending = () => window.__gate.q.map((r) => 'list:' + r.rel);

  window.ensoul = {
    mode: 'main',
    workspace: {
      get: async () => window.__fx.wsState,
      onState: (cb) => { window.__fx.wsCb = cb; },
    },
    panel: {
      patch: async () => true, body: async () => null, activate: async () => true, create: async () => null,
      openFile: async (abs) => { window.__fx.opens.push('openFile:' + abs); return true; },
    },
    fs: {
      root: async () => 'D:/ws',
      list: (rel) => {
        const key = String(rel);
        window.__fx.log.push('list:' + key);
        return new Promise((res, rej) => push({
          rel: key,
          go: () => {
            if (window.__fx.broken[key] === 'sentinel') {
              const name = key === '.' ? '打不开：root unavailable' : '打不开：lib-x unavailable';
              res([{ name, dir: false, path: '', size: 0 }]);
              return;
            }
            if (window.__fx.broken[key]) { rej(new Error('boom')); return; }
            const body = window.__fx.data[key] || [];
            res(body.map((e) => {
              const entry = { ...e };
              if (window.__fx.countRootPaths && key === '.' && !entry.dir) {
                const storedPath = entry.path;
                Object.defineProperty(entry, 'path', {
                  get() {
                    window.__fx.rootPathReads += 1;
                    return storedPath;
                  },
                });
              }
              return entry;
            }));
          },
        }));
      },
      resolve: async (rel) => { window.__fx.opens.push('resolve:' + rel); return { path: 'D:/ws/' + rel }; },
      read: async () => '', readJson: async () => ({}), write: async () => ({ ok: false }),
    },
    chat: { outbox: async () => ({ queue: [], steer: [] }), onSteer: () => () => {}, onRunning: () => () => {}, onMessage: () => () => {}, stop: async () => true },
    ui: { onLang: () => () => {}, getLang: async () => 'zh', setLang: async () => 'zh' },
    settings: { setFullAccess: async () => true, setPanelMode: async () => true },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { FileTree } from ${JSON.stringify(path.join(root, 'src/renderer/panel/FileTree.tsx').replace(/\\/g, '/'))};

createRoot(document.getElementById('root')).render(<FileTree />);
window.__ready = true;
`;

/* ── Electron 主进程：把验收各条真的走一遍 ──────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-filetree-query-gate-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 900, height: 720, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
      done({ cancel: !/^(file|data):/.test(url) });
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = (script) => win.webContents.executeJavaScript(script);
    for (let i = 0; i < 80; i += 1) {
      if (await x('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await x('Boolean(window.__ready)'), true, 'FileTree 挂上了');
    await delay(150);

    /* 页面侧的小动作 */
    const gate = (on) => x(`window.__gate.on = ${on ? 'true' : 'false'}; true`);
    const release = (sel) => x(`window.__gate.release(${JSON.stringify(sel)})`);
    const releaseNewest = (rel) => x(`(() => {
      const call = window.__gate.q.filter((r) => r.rel === ${JSON.stringify(rel)}).at(-1);
      return window.__gate.release((r) => r === call);
    })()`);
    const releaseAll = () => x('window.__gate.releaseAll()');
    const pending = () => x('window.__gate.pending()');
    /**
     * 把在途的目录请求放干净：扫描是一层一层往下走的，放一次只兑现当时排队的那些，
     * 后面几层还会接着发 —— 所以得边放边等，直到队列真的空了（否则会停在半截）。
     */
    const drain = async (ms = 4000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const rest = await pending();
        if (!rest.length) {
          await delay(120); // 留一拍：扫完最后一层可能又派新的
          if (!(await pending()).length) return true;
          continue;
        }
        await releaseAll();
        await delay(60);
      }
      return false;
    };
    const broken = (rel, on = true) => x(`window.__fx.broken[${JSON.stringify(rel)}] = ${on ? 'true' : 'false'}; true`);
    /**
     * 换一次工作区（同一个假数据）：只为一件事 —— 让 kids 缓存整份清掉，
     * 下一轮扫描才会真去列目录（否则全命中缓存，压根发不出请求，"读不出来"验不到）。
     */
    const switchWs = (label) => x(`(() => {
      window.__fx.wsState = { ...window.__fx.wsState, workspace: ${JSON.stringify(label)} };
      if (window.__fx.wsCb) window.__fx.wsCb(window.__fx.wsState);
      return true;
    })()`);
    const clearLog = () => x('window.__fx.log.length = 0; window.__fx.opens.length = 0; true');
    const opens = () => x('window.__fx.opens.slice()');
    const setValue = (text) => x(`(() => {
      const inp = document.querySelector('.ft-filter');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(text)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    /** 同上，但**同一个 tick 里接着按回车**（缺陷现场） */
    const typeAndEnter = (text) => x(`(() => {
      const inp = document.querySelector('.ft-filter');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(text)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    /** 同上，但**同一个 tick 里接着点某一行**（缺陷现场） */
    const typeAndClick = (text, name) => x(`(() => {
      const inp = document.querySelector('.ft-filter');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(text)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const row = [...document.querySelectorAll('.ft-row')]
        .find((r) => ((r.querySelector('.ft-name') || {}).textContent || '') === ${JSON.stringify(name)});
      if (!row) return { typed: true, clicked: false };
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return { typed: true, clicked: true };
    })()`);
    const pressEnter = () => x(`(() => {
      const inp = document.querySelector('.ft-filter');
      if (!inp) return false;
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    const clickContinue = () => x(`(() => {
      const btn = document.querySelector('.ft-chip');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const clickRetry = () => x(`(() => {
      const button = document.querySelector('.ft-dir-error button');
      if (!button) return false;
      button.click();
      return true;
    })()`);
    const pressEscape = () => x(`(() => {
      const inp = document.querySelector('.ft-filter');
      if (!inp) return false;
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return true;
    })()`);
    const clickRow = (name) => x(`(() => {
      const row = [...document.querySelectorAll('.ft-row')]
        .find((r) => ((r.querySelector('.ft-name') || {}).textContent || '') === ${JSON.stringify(name)});
      if (!row) return false;
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);

    const STATE = `(() => {
      const rows = [...document.querySelectorAll('.ft-row')];
      return {
        rows: rows.map((r) => (r.querySelector('.ft-name') || {}).textContent || ''),
        stale: rows.map((r) => r.classList.contains('is-stale')),
        tabIndex: rows.map((r) => r.getAttribute('tabindex')),
        ups: rows.map((r) => ((r.querySelector('.ft-up') || {}).textContent || '')),
        filter: (document.querySelector('.ft-filter') || {}).value || '',
        notes: [...document.querySelectorAll('.ft-note-main')].map((e) => e.textContent || ''),
        empties: [...document.querySelectorAll('.ft-empty')].map((e) => e.textContent || ''),
        opens: window.__fx.opens.slice(),
        log: window.__fx.log.slice(),
        pending: window.__gate.pending(),
        errors: window.__page.errors,
        dirErrors: [...document.querySelectorAll('.ft-dir-error .ft-note-main')].map((e) => e.textContent),
        retryDisabled: [...document.querySelectorAll('.ft-dir-error button')].map((b) => b.disabled),
      };
    })()`;
    const state = () => x(STATE);
    const waitFor = async (label, fn, ms = 5000) => {
      const end = Date.now() + ms;
      let last = null;
      while (Date.now() < end) {
        last = await state();
        if (fn(last)) return last;
        await delay(40);
      }
      throw new Error('等不到：' + label + ' —— 现状 ' + JSON.stringify(last));
    };

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 0. 挂载：目录树到位（过滤框空着，屏上是树） ─────────────────── */
    await step('挂载：屏上是目录树', async () => {
      await releaseAll();
      const s = await waitFor('树到位', (v) => v.rows.includes('alpha.txt'));
      assert.equal(s.filter, '', '过滤框空着');
      assert.equal(s.rows.includes('docs'), true, '目录行也在：' + JSON.stringify(s.rows));
      return { rows: s.rows };
    });

    /* ── 1. slow A→B 回车：A 的首项一个都不许打开 ────────────────────── */
    await step('slow A→B：改词同一 tick 按回车，A 的首项不许打开', async () => {
      await gate(true);
      /* A = alpha：'.' 已缓存，docs / src 要真列（压着） */
      assert.equal(await setValue('alpha'), true);
      await delay(200);
      await drain();
      const a = await waitFor('A 的结果到位', (v) => v.rows.includes('alpha.txt') && !v.rows.includes('beta.ts'));
      assert.deepEqual(a.stale, a.stale.map(() => false), 'A 那一批是当前关键词的，不该停用');
      /* 改成 B 并**同一 tick 按回车**：此刻屏上还是 A 的行 */
      await clearLog();
      const typed = await typeAndEnter('beta');
      assert.equal(typed, true, '打进去并按了回车');
      await delay(60); /* 仍在 120ms 防抖窗口里 */
      let s = await state();
      assert.equal(s.opens.length, 0, 'A 的首项不许被打开：' + JSON.stringify(s.opens));
      assert.deepEqual([...s.rows].sort(), ['alpha.txt'], '旧行还在屏上（防闪烁）：' + JSON.stringify(s.rows));
      assert.deepEqual(s.stale, s.stale.map(() => true), '旧行整批停用：' + JSON.stringify(s.stale));
      assert.deepEqual(s.tabIndex, s.tabIndex.map(() => '-1'), '停用的行不许进焦点序列：' + JSON.stringify(s.tabIndex));
      /* B 回来：回车只开 B 的第一条 */
      s = await waitFor('B 的结果到位', (v) => v.rows.includes('beta.ts') && v.stale.every((f) => !f));
      assert.equal(s.opens.length, 0, 'B 回来时**不许自动打开** A 留下的首项：' + JSON.stringify(s.opens));
      assert.equal(await pressEnter(), true);
      const after = await waitFor('打开 B 的第一条', (v) => v.opens.some((o) => o.startsWith('openFile:')));
      assert.equal(after.opens.some((o) => /alpha\.txt/.test(o)), false, '打开的不是 alpha：' + JSON.stringify(after.opens));
      assert.equal(after.opens.some((o) => /beta\.ts/.test(o)), true, '开的是 beta.ts：' + JSON.stringify(after.opens));
      assert.equal(after.errors.length, 0, '无未捕获错误：' + JSON.stringify(after.errors));
      return { blockedAtWindow: true, opened: after.opens };
    });

    /* ── 2. slow A→B 点旧行：不许打开，B 回来也不补开 ──────────────── */
    await step('slow A→B：同一 tick 点 A 的旧行不许打开，B 回来也不补开', async () => {
      await gate(false);
      assert.equal(await setValue('alpha'), true);
      await waitFor('回到 A 的结果', (v) => v.rows.includes('alpha.txt') && v.stale.every((f) => !f));
      await clearLog();
      /* 改成 B，同一 tick 点 A 那一行（缺陷现场的另一种按法） */
      const out = await typeAndClick('beta', 'alpha.txt');
      assert.equal(out.clicked, true, '那一刻 A 的行确实还在屏上（否则这条没验到）');
      await delay(80);
      let s = await state();
      assert.equal(s.opens.length, 0, '点旧行不许打开：' + JSON.stringify(s.opens));
      s = await waitFor('B 的结果到位', (v) => v.rows.includes('beta.ts') && v.stale.every((f) => !f));
      await delay(200);
      const fin = await state();
      assert.equal(fin.opens.length, 0, 'B 回来后也不许把 A 的首项补开：' + JSON.stringify(fin.opens));
      assert.equal(await pressEnter(), true);
      const opened = await waitFor('回车开 B 的', (v) => v.opens.some((o) => o.startsWith('openFile:')));
      assert.equal(opened.opens.some((o) => /alpha\.txt/.test(o)), false, '仍然是 beta：' + JSON.stringify(opened.opens));
      assert.equal(opened.opens.some((o) => /beta\.ts/.test(o)), true);
      return { clickedOldRow: true, opened: opened.opens };
    });

    /* ── 3. 快速退格：A→AB→A，两击之间旧行点不动 ────────────────────── */
    await step('快速退格：两击之间旧行停用，稳定后回车开 A 的', async () => {
      await gate(false);
      await clearLog();
      /* 先把关键词打成 alphax（无结果），再同一 tick 退成 alpha —— 中间那批行都不该可点 */
      await setValue('alphax');
      await delay(200);
      await releaseAll();
      const noHit = await state();
      assert.equal(noHit.rows.length, 0, 'alphax 没有命中：' + JSON.stringify(noHit.rows));
      assert.match(noHit.empties.join('|'), /没有匹配的文件/, '真扫完了才敢说没有：' + JSON.stringify(noHit.empties));
      /* 快速退格：一次 setValue 到 alpha，并**同一 tick 按回车** */
      await clearLog();
      await typeAndEnter('alpha');
      await delay(60);
      let s = await state();
      assert.equal(s.opens.length, 0, '退格瞬间回车不许开任何东西：' + JSON.stringify(s.opens));
      s = await waitFor('退了以后的结果到位', (v) => v.rows.includes('alpha.txt') && v.stale.every((f) => !f));
      assert.equal(await pressEnter(), true);
      const opened = await waitFor('回车开 A 的', (v) => v.opens.some((o) => o.startsWith('openFile:')));
      assert.equal(opened.opens.some((o) => /alpha\.txt/.test(o)), true, '开的是 alpha：' + JSON.stringify(opened.opens));
      assert.equal(opened.errors.length, 0, '无未捕获错误：' + JSON.stringify(opened.errors));
      return { opened: opened.opens };
    });

    /* ── 4. 清空：Escape / 删空 → 回目录树，回车不开任何东西 ─────────── */
    await step('清空：Escape 回到目录树，回车不开文件', async () => {
      await gate(false);
      await setValue('alpha');
      await waitFor('结果在', (v) => v.rows.includes('alpha.txt'));
      await clearLog();
      assert.equal(await pressEscape(), true);
      const s = await waitFor('回到目录树', (v) => v.filter === '' && v.rows.includes('docs'));
      assert.deepEqual([...s.rows].sort(), ['alpha.txt', 'beta.ts', 'docs', 'lib', 'src'].sort(), '屏上是整棵树：' + JSON.stringify(s.rows));
      assert.equal(s.stale.some(Boolean), false, '树里没有"停用"的行');
      assert.equal(await pressEnter(), true);
      await delay(120);
      const fin = await state();
      assert.equal(fin.opens.length, 0, '空关键词回车不开任何东西：' + JSON.stringify(fin.opens));
      /* 删空（不是 Escape）：走 onChange，同样要回到树 */
      await setValue('alpha');
      await waitFor('结果在', (v) => v.rows.includes('alpha.txt'));
      await clearLog();
      await typeAndEnter('');
      const back = await waitFor('删空回到树', (v) => v.filter === '' && v.rows.includes('src'));
      await delay(120);
      const fin2 = await state();
      assert.equal(fin2.opens.length, 0, '删空那一刻的回车不许开旧结果首项：' + JSON.stringify(fin2.opens));
      assert.equal(back.errors.length, 0, '无未捕获错误：' + JSON.stringify(back.errors));
      return { rows: back.rows, opens: fin2.opens };
    });

    /* ── 5. 搜索失败：读不出来的目录不许说成「没有匹配的文件」 ──────── */
    await step('搜索失败：不许说没有匹配，回车不开文件', async () => {
      await gate(false);
      /* 换一次工作区：kids 缓存整份清掉，下一轮扫描才会真去列目录 —— 否则全命中缓存，
         "读不出来"这条压根发不出请求。换完把树的根列表放干净。 */
      await broken('lib');
      await switchWs('D:/ws-x');
      await drain();
      await waitFor('换完工作区树到位', (v) => v.rows.includes('alpha.txt'));
      await clearLog();
      assert.equal(await setValue('zzz'), true);
      await delay(250);
      await drain();
      const s = await waitFor('这一轮停下', (v) => v.notes.length > 0 || v.empties.length > 0, 6000);
      assert.equal(s.rows.length, 0, '这一词一个命中都没有：' + JSON.stringify(s.rows));
      assert.equal(s.empties.some((e) => /没有匹配的文件/.test(e)), false,
        '读不出来的目录在，就不许断言没有这个文件：' + JSON.stringify(s.empties));
      assert.match(s.notes.join('|'), /结果不完整/, '旁注要说清没扫全：' + JSON.stringify(s.notes));
      assert.match(s.notes.join('|'), /没读出来/, '并且点名有目录读不出来：' + JSON.stringify(s.notes));
      assert.equal(await pressEnter(), true);
      await delay(150);
      const fin = await state();
      assert.equal(fin.opens.length, 0, '零命中时回车不许打开任何东西：' + JSON.stringify(fin.opens));
      assert.equal(fin.errors.length, 0, '无未捕获错误（读不出来不该抛出）：' + JSON.stringify(fin.errors));
      await broken('lib', false);
      return { notes: s.notes, empties: s.empties, opens: fin.opens };
    });

    /* ── 6. 文件结果 → 目录结果：旧文件行停用，点目录行在树中展开 ──── */
    await step('文件结果切目录结果：旧文件行停用，点目录行展开并清空过滤', async () => {
      await gate(false);
      assert.equal(await setValue('alpha'), true);
      await waitFor('文件结果在', (v) => v.rows.includes('alpha.txt') && v.stale.every((f) => !f));
      await clearLog();
      /* 改成 docs：同一 tick 点旧的 alpha.txt 行 —— 不许打开文件 */
      const out = await typeAndClick('docs', 'alpha.txt');
      assert.equal(out.clicked, true, '旧文件行那一刻还在屏上（否则这条没验到）');
      await delay(80);
      let s = await state();
      assert.equal(s.opens.length, 0, '从文件结果切到目录结果时，旧文件行不许开：' + JSON.stringify(s.opens));
      s = await waitFor('目录结果到位', (v) => v.rows.includes('docs') && v.stale.every((f) => !f));
      assert.equal(s.ups.length > 0, true, '结果表带上级路径（判定它是结果表，不是树）');
      /* 点目录行：在树中展开 + 清空过滤，不打开任何文件 */
      assert.equal(await clickRow('docs'), true, '点了 docs 那一行');
      const exp = await waitFor('展开 docs', (v) => v.filter === '' && v.rows.includes('doc-a.md'));
      assert.equal(exp.opens.length, 0, '点目录不该打开文件：' + JSON.stringify(exp.opens));
      assert.equal(exp.stale.some(Boolean), false, '回到树之后没有停用的行');
      assert.equal(exp.errors.length, 0, '无未捕获错误：' + JSON.stringify(exp.errors));
      return { rows: exp.rows, filter: exp.filter, opens: exp.opens };
    });

    await step('根目录失败：以诊断显示，重试只读目录', async () => {
      await gate(false);
      await x("window.__fx.broken['.'] = 'sentinel'");
      await switchWs('D:/ws-failed-root');
      const failed = await waitFor('根目录错误回执到位', (v) =>
        v.dirErrors.includes('打不开：root unavailable') || v.rows.includes('打不开：root unavailable'),
      );
      assert.deepEqual(failed.rows, [], '根目录诊断不能显示成可交互的文件行');
      assert.deepEqual(failed.dirErrors, ['打不开：root unavailable']);
      await setValue('　  ');
      await gate(true);
      await broken('.', false);
      assert.equal(await clickRetry(), true);
      const waiting = await waitFor('根目录重试在途', (v) => v.pending.includes('list:.'));
      assert.deepEqual(waiting.retryDisabled, [true], '读取期间重试按钮停用');
      await release('.');
      const recovered = await waitFor('根目录重试成功', (v) => v.rows.includes('alpha.txt') && !v.dirErrors.length);
      assert.equal(recovered.filter, '　  ', '读取目录不会改过滤框原文');
      await gate(false);
      return { rows: recovered.rows };
    });

    await step('子目录失败：诊断跟随展开状态，折叠重开可以重读', async () => {
      await broken('lib');
      await switchWs('D:/ws-failed-child');
      await waitFor('目录树到位', (v) => v.rows.includes('lib'));
      assert.equal(await clickRow('lib'), true);
      const failed = await waitFor('子目录错误回执到位', (v) => v.dirErrors.length > 0 || v.errors.length > 0);
      assert.deepEqual(failed.errors, [], 'IPC 拒绝应当转成目录诊断');
      assert.equal(failed.rows.includes('读取失败：boom'), false, '子目录诊断不能有文件行交互');
      assert.deepEqual(failed.dirErrors, ['读取失败：boom']);
      assert.equal(await clickRow('lib'), true);
      await waitFor('折叠后诊断隐藏', (v) => !v.dirErrors.length);
      await broken('lib', false);
      assert.equal(await clickRow('lib'), true);
      const reopened = await waitFor('折叠重开后重试成功', (v) => v.rows.includes('lib-x.txt'));
      assert.deepEqual(reopened.dirErrors, []);
      return { reopened: true };
    });

    await step('切换工作区：旧子目录错误回执不会覆盖新工作区同名目录', async () => {
      await x("window.__fx.broken.lib = 'sentinel'; true");
      await switchWs('D:/ws-old-error');
      await waitFor('旧树到位', (v) => v.rows.includes('lib') && !v.rows.includes('lib-x.txt'));
      assert.equal(await clickRow('lib'), true);
      await waitFor('旧目录诊断到位', (v) => v.dirErrors.length === 1);
      await gate(true);
      assert.equal(await clickRetry(), true);
      await waitFor('旧目录重试在途', (v) => v.pending.includes('list:lib'));
      await switchWs('D:/ws-new-no-error');
      await waitFor('新树读取根目录', (v) => v.pending.includes('list:.'));
      await release('.');
      await waitFor('新目录树到位', (v) => v.rows.includes('lib') && !v.dirErrors.length);
      await broken('lib', false);
      assert.equal(await clickRow('lib'), true);
      await waitFor('新旧目录请求都在途', (v) => v.pending.filter((p) => p === 'list:lib').length === 2);
      await releaseNewest('lib');
      await waitFor('新目录读取成功', (v) => v.rows.includes('lib-x.txt'));
      await x("window.__fx.broken.lib = 'sentinel'; true");
      await release('lib');
      await delay(80);
      const current = await state();
      assert.equal(current.rows.includes('lib-x.txt'), true, '新工作区已经展开的同名目录仍可浏览');
      assert.deepEqual(current.dirErrors, [], '旧工作区诊断不会写入新工作区');
      await gate(false);
      await broken('lib', false);
      return { kept: true };
    });

    await step('IPC 列目录失败：搜索结果不完整，目录恢复后可继续搜', async () => {
      await gate(false);
      await x("window.__fx.broken.lib = 'sentinel'; true");
      await switchWs('D:/ws-list-error');
      await waitFor('目录树到位', (v) => v.filter === '' && v.rows.includes('lib'));
      assert.equal(await clickRow('lib'), true);
      await waitFor('树上显示目录错误', (v) => v.dirErrors.includes('打不开：lib-x unavailable'));
      assert.equal(await setValue('lib-x'), true);
      const partial = await waitFor('搜索返回', (v) =>
        v.ups.length > 0 || v.empties.length > 0 || v.notes.some((text) => /结果不完整/.test(text)),
      );
      assert.deepEqual(partial.rows, [], 'IPC 错误文本不能成为文件命中');
      assert.match(partial.notes.join('|'), /没读出来/, '读取失败会使搜索结果不完整');
      assert.equal(partial.empties.some((text) => /没有匹配的文件/.test(text)), false);
      await broken('lib', false);
      assert.equal(await clickContinue(), true);
      const recovered = await waitFor('继续搜找到恢复后的文件', (v) => v.rows.includes('lib-x.txt'));
      assert.deepEqual(recovered.notes, []);
      return { rows: recovered.rows };
    });

    await step('大目录续搜期间再次点击：保留已扫描目录的命中', async () => {
      await gate(false);
      await x(`(() => {
        const data = {};
        data['.'] = Array.from({ length: 163 }, (_, i) => ({ name: 'folder-' + i, dir: true, path: 'folder-' + i, size: 0 }));
        for (let i = 0; i < 163; i++) {
          const name = 'marker-' + i + '.txt';
          data['folder-' + i] = [{ name, dir: false, path: 'folder-' + i + '/' + name, size: 8 }];
        }
        window.__fx.data = data;
      })()`);
      await switchWs('D:/ws-wide');
      await waitFor('大目录准备完成', (v) => v.filter === '' && v.rows.includes('folder-162'));
      await setValue('marker-16');
      await waitFor('达到首轮目录上限', (v) => v.notes.some((text) => /只翻到/.test(text)));
      await gate(true);
      assert.equal(await clickContinue(), true);
      await waitFor('续搜读取第一个未查目录', (v) => v.pending.includes('list:folder-160'));
      await release('folder-160');
      await waitFor('首个目录已扫描，第二个请求仍在途', (v) => v.pending.includes('list:folder-161'));

      await clickContinue();
      await gate(false);
      await drain();

      const finished = await waitFor('续搜完成', (v) => v.rows.includes('marker-162.txt') && v.notes.length === 0);
      assert.equal(finished.rows.includes('marker-160.txt'), true, '已扫过的目录不能丢失命中');
      assert.equal(finished.log.filter((req) => req === 'list:folder-161').length, 1, '续搜不重复列同一个目录');
      return { rows: finished.rows.length };
    });

    await step('宽目录搜索：隐藏的目录树不额外访问文件', async () => {
      const width = 1000;
      await gate(false);
      await x(`(() => {
        window.__fx.countRootPaths = true;
        window.__fx.rootPathReads = 0;
        window.__fx.data = {
          '.': [
            { name: 'branch', path: 'branch', dir: true, size: 0 },
            ...Array.from({ length: ${width} }, (_, i) => ({ name: 'wide-' + i, path: 'wide-' + i, dir: false, size: 8 })),
          ],
          branch: [],
        };
      })()`);
      await switchWs('D:/ws-search-work');
      await waitFor('宽目录树到位', (v) => v.filter === '' && v.rows.length === width + 1);
      await gate(true);
      await setValue('unmatched');
      await waitFor('搜索正在等子目录回执', (v) => v.pending.includes('list:branch'));
      await x('window.__fx.rootPathReads = 0');
      await release('branch');
      await waitFor('搜索结束', (v) => v.empties.some((text) => /没有匹配的文件/.test(text)));
      const pathReads = await x('window.__fx.rootPathReads');
      // 根目录的每个文件由搜索检查一次；隐藏树不需要再从这些路径生成行。
      assert.equal(pathReads, width, '搜索应只读取一遍根目录中的文件路径');
      return { width, pathReads };
    });

    report.ok = true;
    report.final = await state();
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
  }, 120000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root")?.innerHTML?.slice(0, 900), errors: window.__page?.errors })').catch(() => null)
      : null;
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
    console.error(error.stack || String(error));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

async function main() {
  assert.ok(fs.existsSync(electron), '隔离的 Electron 运行时必须在（node scripts/ensure-electron.js）');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'filetree-qgate-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
    nodePaths: [path.join(root, 'node_modules')], jsx: 'automatic',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <style>html,body{margin:0;height:100%;}#root{display:flex;flex-direction:column;height:100%;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], { cwd: box, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json'))
    ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8'))
    : null;
  console.log(output);
  if (!report || !report.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report }, null, 2));
  console.log(JSON.stringify({ ok: true, steps: report.steps.map((s) => s.name) }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
