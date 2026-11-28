/*
 * 文件引用选择器（FileRefPicker）的**目录隔离**验收
 *
 *   node scripts/test-file-ref-picker.js
 *
 * 用户报的现象：
 *   切目录时**标题立刻换成新目录，列表还是上一目录的文件**（请求还没回来）；
 *   快速进出目录时，迟返回的旧请求还能把当前列表盖回去。
 *   于是人会在正确的目录标题下，点到另一个目录里的同名文件 —— 插进输入框的路径是错的。
 *
 * 这条测试盯四件事（都在真 DOM 里跑，用真 React + 真组件，不 mock 组件本身）：
 *
 *   1. **成对**：任何时刻，可点行要么空（加载中/失败/空目录）、要么**属于当前标题那个目录**。
 *      两个目录各放一个同名文件 `dup.txt`，切过去时旧目录的行必须一行都不剩。
 *   2. **迟到不盖**：旧请求最后完成（A 迟迟不回、B 先回）→ 列表仍是 B 的。
 *   3. **选到的是正确那个**：在 B 下点 `dup.txt`，回调收到 `dirB/dup.txt`（不是 `dirA/dup.txt`）。
 *   4. **失败给重试、不残留旧列表**：读取失败时列表为空、出现重试；点重试对**当前目录**重发，
 *      成功后列表才回来。
 *
 * 为什么不用 react-test-renderer：仓库里没这依赖（也不该为一条测试引一个）。渲染层的既有
 * 验收（test-chat-renderer / test-chat-virtual-list）都是这套路子 —— esbuild 打一份 fixture，
 * 在离屏 Electron 里跑真 DOM。这里照抄那套，多出来的只有 mock 掉 api.fs.list。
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
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-fileref-'));

/* ── 目录内容：两个目录里各有一个同名文件 dup.txt ────────────────────── */
const ENTRIES = {
  '.': [
    { name: 'dirA', dir: true, path: 'dirA', size: 0 },
    { name: 'dirB', dir: true, path: 'dirB', size: 0 },
    { name: 'dirC', dir: true, path: 'dirC', size: 0 },
    { name: 'dirBig', dir: true, path: 'dirBig', size: 0 },
    { name: 'dir240', dir: true, path: 'dir240', size: 0 },
  ],
  dirBig: Array.from({ length: 405 }, (_, index) => {
    const name = `file-${String(index + 1).padStart(3, '0')}.txt`;
    return { name, dir: false, path: `dirBig/${name}`, size: index + 1 };
  }),
  /*
   * 240 项 —— 正好跨过 200 那道线（建议本体验收用的就是这个数）。
   * 第 230 项故意是**子目录**、第 231 项是**图片**：两者都在首批 200 之外，
   * 以前它们静默消失，人翻不到也进不去。
   */
  dir240: (() => {
    const list = [];
    for (let n = 1; n <= 240; n += 1) {
      if (n === 230) list.push({ name: 'sub230', dir: true, path: 'dir240/sub230', size: 0 });
      else if (n === 231) list.push({ name: 'shot-231.png', dir: false, path: 'dir240/shot-231.png', size: 231 });
      else {
        const name = `bulk-${String(n).padStart(3, '0')}.dat`;
        list.push({ name, dir: false, path: `dir240/${name}`, size: n });
      }
    }
    return list;
  })(),
  'dir240/sub230': [
    { name: 'deep.txt', dir: false, path: 'dir240/sub230/deep.txt', size: 1 },
  ],
  dirA: [
    { name: 'dup.txt', dir: false, path: 'dirA/dup.txt', size: 11 },
    { name: 'onlyA.txt', dir: false, path: 'dirA/onlyA.txt', size: 12 },
  ],
  dirB: [
    { name: 'dup.txt', dir: false, path: 'dirB/dup.txt', size: 21 },
    { name: 'onlyB.txt', dir: false, path: 'dirB/onlyB.txt', size: 22 },
  ],
  dirC: [
    { name: 'never.txt', dir: false, path: 'dirC/never.txt', size: 31 },
  ],
};

/* ── 页面里那一层 mock：允许多个同 rel 的请求同时在飞，按调用顺序手动兑现 ── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  let workspace = { workspace: 'fixture-a', panels: {} };
  let onWorkspace;
  window.__picked = [];
  window.__closed = 0;
  window.__pageErrors = [];
  window.addEventListener('error', event => window.__pageErrors.push(event.message));
  window.addEventListener('unhandledrejection', event => window.__pageErrors.push(String(event.reason)));
  window.__mock = {
    calls: [],
    switchWorkspace(path) {
      workspace = { workspace: path, panels: {} };
      onWorkspace?.(workspace);
    },
    list(rel) {
      return new Promise((resolve, reject) => {
        window.__mock.calls.push({ rel, resolve, reject, done: false });
      });
    },
    /** 兑现**最近一次**还没回的同 rel 请求；返回它的序号 */
    resolveLast(rel, entries) {
      for (let i = window.__mock.calls.length - 1; i >= 0; i -= 1) {
        const c = window.__mock.calls[i];
        if (c.rel !== rel || c.done) continue;
        c.done = true;
        c.resolve(entries);
        return i;
      }
      throw new Error('没有在飞的请求：' + rel);
    },
    rejectLast(rel, message) {
      for (let i = window.__mock.calls.length - 1; i >= 0; i -= 1) {
        const c = window.__mock.calls[i];
        if (c.rel !== rel || c.done) continue;
        c.done = true;
        c.reject(new Error(message));
        return i;
      }
      throw new Error('没有在飞的请求：' + rel);
    },
    unresolved(rel) {
      return window.__mock.calls.filter(c => c.rel === rel && !c.done).map(c => c.rel).length;
    },
    /** 这一目录一共发过几次请求（重试要看它是不是真又发了一次） */
    count(rel) {
      return window.__mock.calls.filter(c => c.rel === rel).length;
    },
  };
  window.ensoul = {
    fs: {
      root: async () => '',
      list: rel => window.__mock.list(rel),
      read: async () => '',
      readJson: async () => ({ status: 'missing' }),
      write: async () => { throw new Error('fixture 不写工作区文件'); },
    },
    workspace: { get: async () => workspace, onState: fn => { onWorkspace = fn; } },
    chat: { onMessage: () => {} },
    panel: { patch: async () => true, body: async () => null },
    ui: { onLang: () => () => {} },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { FileRefPicker } from ${JSON.stringify(path.join(root, 'src/renderer/panel/FileRefPicker.tsx').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

function Fixture() {
  const [open, setOpen] = React.useState(true);
  const anchor = document.getElementById('anchor');
  return open && <FileRefPicker
    anchor={anchor}
    onPick={p => window.__picked.push(p)}
    onClose={() => { window.__closed += 1; if (window.__unmountOnClose) setOpen(false); }}
  />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把步骤真的走一遍 ──────────────────────────────── */
function electronMain() {
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ENTRIES = __ENTRIES__;

app.setName('ensoul-file-ref-test');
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

/** 页面里的现状：标题、可点行、是不是在加载 / 失败 / 空 / 有没有截断计数 */
const STATE = `(() => {
  const rows = [...document.querySelectorAll('.rp-row')].map(b => ({
    name: b.querySelector('.rp-name')?.textContent || '',
  }));
  const note = document.querySelector('.rp-note');
  const foot = document.querySelector('.rp-foot');
  const filter = document.querySelector('.rp-filter');
  return {
    dirText: document.querySelector('.rp-dir')?.textContent ?? null,
    headText: document.querySelector('.rp-head')?.textContent ?? '',
    loading: note?.textContent === '读取中…',
    errorText: document.querySelector('.rp-note.is-error')?.textContent || '',
    more: Boolean(document.querySelector('.rp-more')),
    countText: (document.querySelector('.rp-count')?.textContent || '').trim(),
    foot: Boolean(foot),
    filterValue: filter ? filter.value : null,
    filterPlaceholder: filter ? filter.getAttribute('placeholder') : null,
    emptyNote: Boolean(note && !note.classList.contains('is-error') && (note.textContent || '').includes('空目录')),
    nomatch: Boolean(note && !note.classList.contains('is-error') && (note.textContent || '').includes('没有匹配')),
    waiting: window.__mock.calls.filter(c => !c.done).map(c => c.rel),
    error: Boolean(document.querySelector('.rp-note.is-error')),
    retry: Boolean(document.querySelector('.rp-note.is-error button')),
    rows,
    names: rows.map(r => r.name),
    picked: window.__picked.slice(),
    closed: window.__closed,
    focus: document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
    focusedText: document.activeElement?.closest('.ref-picker')?.contains(document.activeElement)
      ? document.activeElement.textContent.trim().slice(0, 80) : '',
    scroll: document.querySelector('.rp-list')?.scrollTop ?? null,
    errors: window.__pageErrors || [],
  };
})()`;

async function run() {
  await app.whenReady();
  win = new BrowserWindow({
    width: 900, height: 700, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
    done({ cancel: !/^(file|data):/.test(url) });
  });
  win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
  await win.loadFile(path.join(__dirname, 'fixture.html'));
  const x = (script) => win.webContents.executeJavaScript(script);
  win.webContents.debugger.attach('1.3');
  const input = (method, args) => win.webContents.debugger.sendCommand(method, args);
  const key = async (key, windowsVirtualKeyCode) => {
    const event = { key, code: key, windowsVirtualKeyCode };
    await input('Input.dispatchKeyEvent', key === 'Enter'
      ? { type: 'keyDown', text: '\r', unmodifiedText: '\r', ...event }
      : { type: 'rawKeyDown', ...event });
    await input('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const compose = text => input('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  for (let i = 0; i < 40; i += 1) {
    if (await x('Boolean(window.__ready)')) break;
    await delay(50);
  }
  assert.equal(await x('Boolean(window.__ready)'), true, 'FileRefPicker 挂上了');
  await delay(80);

  const state = () => x(STATE);
  const waitFor = async (label, fn, ms = 4000) => {
    const end = Date.now() + ms;
    let last = null;
    while (Date.now() < end) {
      last = await state();
      if (fn(last)) return last;
      await delay(40);
    }
    throw new Error('等不到：' + label + ' —— 现状 ' + JSON.stringify(last));
  };
  const clickRow = (name) => x(`(() => {
    const row = [...document.querySelectorAll('.rp-row')].find(b => (b.querySelector('.rp-name')?.textContent || '') === ${JSON.stringify(name)});
    if (!row) throw new Error('没有这一行：' + ${JSON.stringify(name)});
    row.click();
  })()`);
  const clickUp = () => x(`(() => {
    const btn = document.querySelector('.rp-head button');
    if (!btn) throw new Error('没有「上一层」按钮');
    btn.click();
  })()`);
  const clickRetry = () => x(`document.querySelector('.rp-note.is-error button').click()`);
  const resolve = (rel, entries = ENTRIES[rel]) => x(`window.__mock.resolveLast(${JSON.stringify(rel)}, ${JSON.stringify(entries)})`);
  const clickMore = () => x(`(() => {
    const btn = document.querySelector('.rp-more');
    if (!btn) throw new Error('没有「显示更多」按钮');
    btn.click();
  })()`);
  /** 过滤框是受控输入：必须走原生 setter + input 事件，React 才收得到 */
  const setFilter = (text) => x(`(() => {
    const el = document.querySelector('.rp-filter');
    if (!el) throw new Error('没有过滤框');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  })()`);
  /** 「显示更多」必须是一个真能聚焦的控件（键盘用户 Tab 得到、回车按得动） */
  const moreIsKeyboardReachable = () => x(`(() => {
    const btn = document.querySelector('.rp-more');
    if (!btn) return { ok: false, why: '没有按钮' };
    if (btn.tagName !== 'BUTTON') return { ok: false, why: '不是 button：' + btn.tagName };
    if (btn.hasAttribute('disabled')) return { ok: false, why: '被 disabled' };
    btn.focus();
    const focused = document.activeElement === btn;
    return { ok: focused, text: btn.textContent, tabIndex: btn.tabIndex };
  })()`);
  const reject = (rel, msg) => x(`window.__mock.rejectLast(${JSON.stringify(rel)}, ${JSON.stringify(msg)})`);
  const count = (rel) => x(`window.__mock.count(${JSON.stringify(rel)})`);
  const unresolved = (rel) => x(`window.__mock.unresolved(${JSON.stringify(rel)})`);

  const report = { steps: [] };
  const step = async (name, fn) => {
    const value = await fn();
    report.steps.push({ name, value });
    console.log('· ' + name + ' → ' + JSON.stringify(value));
    return value;
  };

  /* ── 1. 开局：根目录还在飞 → 不许有任何可点行 ─────────────────────── */
  await step('开局加载中', async () => {
    const s = await state();
    assert.equal(s.rows.length, 0, '还没拿到列表时不该画出任何行：' + JSON.stringify(s));
    assert.equal(s.loading, true, '该显示加载中');
    assert.equal(await unresolved('.'), 1, '根目录应有且只有一个在飞的请求');
    return { loading: s.loading, rows: s.rows.length };
  });

  await resolve('.');
  await waitFor('根目录列表', s => s.names.join(',') === 'dirA,dirB,dirC,dirBig,dir240');

  /* ── 2. 进 dirA：切过去的那一瞬，旧列表必须立刻清空 ────────────────── */
  await step('切到 dirA（请求未回）', async () => {
    await clickRow('dirA');
    await delay(60);
    const s = await state();
    assert.equal(s.dirText, 'dirA', '标题已是新目录');
    assert.equal(s.rows.length, 0, '新目录还没回来时，旧目录的行必须一行都不剩：' + JSON.stringify(s.names));
    assert.equal(s.loading, true, '正在读新目录');
    assert.equal(await unresolved('dirA'), 1);
    return { dirText: s.dirText, rows: s.rows.length };
  });

  /* ── 3. 退回根目录（第二个请求），再进 dirB —— 三次请求交叠 ────────── */
  await clickUp();
  await delay(40);
  assert.equal((await state()).dirText, '', '回到根目录后标题为空');
  assert.equal((await state()).rows.length, 0, '根目录重读期间同样不许留 dirA 的行');
  await resolve('.');
  await waitFor('根目录重读完成', s => s.names.join(',') === 'dirA,dirB,dirC,dirBig,dir240');

  await clickRow('dirB');
  await delay(40);
  assert.equal(await unresolved('dirB'), 1, 'dirB 的请求在飞');
  assert.equal(await unresolved('dirA'), 1, 'dirA 的旧请求还挂着（这就是要顶住的那一次）');

  /* ── 4. 迟到不盖：先兑现 dirB，再兑现 dirA（旧请求最后完成） ───────── */
  await step('旧请求最后完成', async () => {
    await resolve('dirB');
    await waitFor('dirB 列表', s => s.names.join(',') === 'dup.txt,onlyB.txt');
    // 现在让 dirA 那份迟到的结果回来 —— 它必须被整份丢弃
    await resolve('dirA');
    await delay(120);
    const s = await state();
    assert.equal(s.dirText, 'dirB', '标题仍是 dirB');
    assert.deepEqual(s.names, ['dup.txt', 'onlyB.txt'], '迟到的 dirA 结果不许盖上来：' + JSON.stringify(s.names));
    assert.equal(s.errors.length, 0, '不该有未捕获错误：' + JSON.stringify(s.errors));
    return { dirText: s.dirText, names: s.names };
  });

  /* ── 5. 同名文件：在 dirB 下点 dup.txt，必须拿到 dirB 的那一条 ──────── */
  await step('同名文件选对', async () => {
    await clickRow('dup.txt');
    await delay(60);
    const s = await state();
    assert.deepEqual(s.picked, ['dirB/dup.txt'], '插进输入框的必须是 dirB 的路径：' + JSON.stringify(s.picked));
    assert.equal(s.closed, 1, '选完文件照旧 onClose 一次');
    return { picked: s.picked, closed: s.closed };
  });

  /* ── 6. 读取失败：给重试，不残留旧列表 ────────────────────────────── */
  await step('读取失败', async () => {
    await clickUp();
    await delay(40);
    assert.equal((await state()).rows.length, 0, '回根目录时先清空');
    await resolve('.');
    await waitFor('根目录（第三次）', s => s.names.join(',') === 'dirA,dirB,dirC,dirBig,dir240');
    await clickRow('dirC');
    await delay(40);
    await reject('dirC', '读取失败：ENOENT');
    await waitFor('失败提示', s => s.error === true);
    const s = await state();
    assert.equal(s.rows.length, 0, '失败时不许残留旧列表：' + JSON.stringify(s.names));
    assert.equal(s.retry, true, '失败要给「重试」按钮');
    assert.equal(s.loading, false, '失败态不该同时显示加载中');
    return { error: s.error, retry: s.retry, rows: s.rows.length };
  });

  await step('重试对当前目录重发', async () => {
    const before = await count('dirC');
    await clickRetry();
    await delay(40);
    const after = await count('dirC');
    assert.equal(after, before + 1, '重试必须真的再发一次请求');
    const mid = await state();
    assert.equal(mid.error, false, '重试期间错误提示收起');
    assert.equal(mid.loading, true, '重试期间显示加载中');
    assert.equal(mid.rows.length, 0, '重试期间不许有可点行');
    await resolve('dirC');
    const done = await waitFor('重试成功', s => s.names.join(',') === 'never.txt');
    return { before, after, names: done.names };
  });

  const failures = [];
  const scenario = async (name, verify) => {
    try {
      await step(name, async () => {
        await win.loadFile(path.join(__dirname, 'fixture.html'));
        await waitFor('新场景的根目录请求', s => s.waiting.includes('.'));
        await resolve('.');
        await waitFor('新场景的根目录列表', s => s.names.includes('dirBig'));
        return verify();
      });
    } catch (error) {
      failures.push(name + ' — ' + error.message);
    }
  };

  await scenario('大目录可以继续查看，重新进入时回到首批', async () => {
    await clickRow('dirBig');
    await waitFor('大目录读取', s => s.waiting.includes('dirBig'));
    await resolve('dirBig');
    const first = await waitFor('首批 200 项', s => s.rows.length === 200);
    assert.equal(first.more, true, '大目录要有可见的「显示更多」按钮');
    assert.equal(first.countText, '已显示 200 / 405', '必须自己说出截断了多少：' + JSON.stringify(first.countText));
    const reach = await moreIsKeyboardReachable();
    assert.equal(reach.ok, true, '「显示更多」必须能聚焦（Tab 到、回车按得动）：' + JSON.stringify(reach));
    await clickMore();
    const second = await waitFor('第二批', s => s.names.includes('file-201.txt') && s.rows.length === 400);
    assert.equal(second.countText, '已显示 400 / 405', '追加之后计数跟着走');
    await x("document.querySelector('.rp-more').focus()");
    await key('Enter', 13);
    const all = await waitFor('最后一批', s => s.rows.length === 405);
    assert.match(all.focusedText, /file-401.txt/, '最后一批展开后焦点落到首条新文件');
    assert.equal(all.more, false, '全展开后收起更多按钮');
    assert.equal(all.countText, '已显示 405 / 405', '全部可见时计数也如实');
    await clickRow('file-405.txt');
    assert.deepEqual((await state()).picked, ['dirBig/file-405.txt']);

    await clickUp();
    await waitFor('回到根目录的请求', s => s.waiting.includes('.'));
    await resolve('.');
    await waitFor('回到根目录的列表', s => s.names.includes('dirBig'));
    await clickRow('dirBig');
    await waitFor('再次打开大目录', s => s.waiting.includes('dirBig'));
    await resolve('dirBig');
    const reset = await waitFor('再次进入只显示首批', s => s.rows.length > 0);
    assert.equal(reset.rows.length, 200, '重新进入要回到首批，别一次渲染上千行');
    assert.equal(reset.more, true);
    return { loaded: all.rows.length, reopened: reset.rows.length, count: all.countText };
  });

  /* ── 建议本体的验收点：240 项、第 230 个子目录 / 第 231 张图片 ──────── */
  await scenario('240 项：第 231 张图片能过滤直接命中并引用', async () => {
    await clickRow('dir240');
    await waitFor('dir240 读取', s => s.waiting.includes('dir240'));
    await resolve('dir240');
    const first = await waitFor('dir240 首批', s => s.rows.length === 200);
    assert.equal(first.countText, '已显示 200 / 240', '240 项的目录必须显示计数');
    assert.equal(first.names.includes('shot-231.png'), false, '首批 200 项里当然还没有第 231 项');
    assert.equal(first.filterValue, '', '过滤框初始是空的');

    await setFilter('shot-231');
    const hit = await waitFor('过滤命中第 231 项', s => s.names.join(',') === 'shot-231.png');
    assert.equal(hit.rows.length, 1, '过滤是对全集做的 —— 不必先「显示更多」就该命中：' + JSON.stringify(hit.names));
    assert.match(hit.countText, /匹配 1 条/, '过滤命中时计数要说清是匹配数：' + JSON.stringify(hit.countText));
    assert.equal(hit.more, false, '过滤后只剩 1 条，不该还挂着「显示更多」');

    await clickRow('shot-231.png');
    const pickedShot = await waitFor('第 231 项被引用', s => s.picked.includes('dir240/shot-231.png'));
    assert.deepEqual(pickedShot.picked, ['dir240/shot-231.png'], '排在第 231 的图片必须能引用：' + JSON.stringify(pickedShot.picked));

    // 清掉过滤 → 计数回到全集
    await x(`document.querySelector('.rp-clear').click()`);
    const cleared = await waitFor('清掉过滤', s => s.filterValue === '' && s.rows.length === 200);
    assert.equal(cleared.countText, '已显示 200 / 240');

    // 第 230 项是子目录：先「显示更多」再进去
    await clickMore();
    const more = await waitFor('240 项全部可见', s => s.rows.length === 240);
    assert.equal(more.names.includes('sub230'), true, '排在第 230 的子目录必须能翻到');
    await clickRow('sub230');
    await waitFor('进入 sub230', s => s.waiting.includes('dir240/sub230'));
    await resolve('dir240/sub230');
    const inside = await waitFor('子目录内容', s => s.names.join(',') === 'deep.txt');
    assert.equal(inside.dirText, 'dir240/sub230', '真的进到了那一层');
    assert.equal(inside.foot, false, '小目录不该留计数那一排');
    assert.equal(inside.filterValue, null, '小目录不该长出过滤框');
    return { count: first.countText, filtered: hit.countText, entered: inside.dirText };
  });

  await scenario('过滤对全集、无匹配与真空目录分别说明', async () => {
    await clickRow('dir240');
    await waitFor('dir240 读取', s => s.waiting.includes('dir240'));
    await resolve('dir240');
    await waitFor('dir240 首批', s => s.rows.length === 200);

    await setFilter('zzz-nothing');
    const none = await waitFor('无匹配', s => s.nomatch === true);
    assert.equal(none.rows.length, 0, '筛没了就不该还有可点行');
    assert.equal(none.emptyNote, false, '有 240 个文件、只是筛没了 —— 不能说「空目录」');
    assert.equal(none.filterValue, 'zzz-nothing', '过滤词还在框里，人能看见自己筛了什么');

    // 清空过滤 → 回到首批
    await x(`document.querySelector('.rp-clear').click()`);
    await waitFor('过滤清空', s => s.filterValue === '' && s.rows.length === 200);

    // 真·空目录：主进程回一份空列表
    await clickUp();
    await waitFor('回根目录', s => s.waiting.includes('.'));
    await resolve('.');
    await waitFor('根目录', s => s.names.includes('dir240'));
    await clickRow('dirC');
    await waitFor('dirC 读取', s => s.waiting.includes('dirC'));
    await resolve('dirC', []);
    const empty = await waitFor('空目录提示', s => s.emptyNote === true);
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.nomatch, false, '真空目录不能说「没有匹配」');
    assert.equal(empty.foot, false, '0 项没有计数那一排');
    assert.equal(empty.filterValue, null, '0 项不该有过滤框');
    return { none: none.rows.length, empty: empty.emptyNote };
  });

  await scenario('小目录不引入额外交互，切目录重置计数与过滤', async () => {
    await clickRow('dirA');
    await waitFor('dirA 读取', s => s.waiting.includes('dirA'));
    await resolve('dirA');
    const small = await waitFor('dirA 列表', s => s.names.join(',') === 'dup.txt,onlyA.txt');
    assert.equal(small.foot, false, '2 项的目录不显示计数');
    assert.equal(small.more, false, '2 项的目录不显示「显示更多」');
    assert.equal(small.filterValue, null, '2 项的目录不长出过滤框');

    // 进大目录、筛一个词、立刻退回根目录：新目录不许带着旧过滤词和旧计数
    await clickUp();
    await waitFor('回根目录', s => s.waiting.includes('.'));
    await resolve('.');
    await waitFor('根目录', s => s.names.includes('dir240'));
    await clickRow('dir240');
    await waitFor('dir240 读取', s => s.waiting.includes('dir240'));
    await resolve('dir240');
    await waitFor('dir240 首批', s => s.rows.length === 200);
    await setFilter('sub230');
    await waitFor('筛到子目录', s => s.names.join(',') === 'sub230');

    // 换目录（不等待回执）：过滤词必须当场清空
    await clickUp();
    const mid = await state();
    assert.equal(mid.dirText, '', '标题已回根目录');
    assert.equal(mid.rows.length, 0, '旧目录的行一行都不许留');
    assert.equal(mid.foot, false, '旧目录的计数不许留到新目录加载期间');
    await resolve('.');
    const root = await waitFor('根目录回来', s => s.names.includes('dir240'));
    assert.equal(root.foot, false, '5 项的根目录不该有计数那一排');
    assert.equal(root.filterValue, null, '旧的过滤框不许跟过来');

    // 再进大目录：过滤已重置、计数属于这一次的列表
    await clickRow('dir240');
    await waitFor('dir240 重读', s => s.waiting.includes('dir240'));
    await resolve('dir240');
    const again = await waitFor('再次进 dir240', s => s.rows.length === 200);
    assert.equal(again.filterValue, '', '重新进来时过滤词是空的');
    assert.equal(again.countText, '已显示 200 / 240', '计数是当前目录的：' + JSON.stringify(again.countText));
    assert.equal(again.names[0], 'bulk-001.dat');
    return { small: small.names.length, again: again.countText };
  });

  await scenario('主进程的读取失败回执不能作为文件选中', async () => {
    await clickRow('dirC');
    await waitFor('dirC 读取', s => s.waiting.includes('dirC'));
    await resolve('dirC', [{ name: '打不开：ENOENT', dir: false, path: '', size: 0 }]);
    const failure = await waitFor('失败回执被处理', s => s.error || s.rows.length > 0);
    assert.equal(failure.error, true, '主进程返回失败哨兵时应显示错误提示');
    assert.match(failure.errorText, /ENOENT/);
    assert.equal(failure.rows.length, 0);
    assert.equal(failure.retry, true);
    await clickRetry();
    await waitFor('重试当前目录', s => s.waiting.includes('dirC'));
    await resolve('dirC');
    const recovered = await waitFor('重试恢复 dirC', s => s.names.includes('never.txt'));
    assert.deepEqual(recovered.picked, []);
    return { names: recovered.names };
  });

  await scenario('切换工作区清除可选旧行，旧根目录回执不能覆盖新列表', async () => {
    await clickRow('dirB');
    await waitFor('A 的 dirB 读取', s => s.waiting.includes('dirB'));
    await resolve('dirB');
    await waitFor('A 的 dirB 列表', s => s.names.includes('dup.txt'));

    const oldRowStillMounted = await x(`(() => {
      const row = document.querySelector('.rp-row');
      window.__mock.switchWorkspace('fixture-b');
      const connected = row.isConnected;
      row.click();
      return connected;
    })()`);
    assert.equal(oldRowStillMounted, true, '旧行还挂在 DOM 时触发点击，覆盖广播到提交之间的窗口');
    assert.deepEqual((await state()).picked, [], '状态广播到达后，旧行不能插入路径');
    const loading = await waitFor('B 重新读取根目录', s => s.waiting.includes('.'));
    assert.equal(loading.dirText, '');
    assert.equal(loading.rows.length, 0);

    await x("window.__mock.switchWorkspace('fixture-c')");
    await waitFor('C 重新读取根目录', s => s.waiting.filter(rel => rel === '.').length === 2);
    await resolve('.', [{ name: 'onlyC.txt', dir: false, path: 'onlyC.txt', size: 42 }]);
    await waitFor('C 的列表', s => s.names.includes('onlyC.txt'));
    await resolve('.', [{ name: 'oldB.txt', dir: false, path: 'oldB.txt', size: 43 }]);
    // 等 Chromium 提交回执触发的更新，再确认旧列表没有盖回来。
    await x('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const current = await state();
    assert.deepEqual(current.names, ['onlyC.txt']);
    await clickRow('onlyC.txt');
    assert.deepEqual((await state()).picked, ['onlyC.txt']);
    return { names: current.names };
  });

  await scenario('键盘进入目录和重试时保留选择器焦点', async () => {
    await x("document.querySelector('.rp-row').focus()");
    await key('Enter', 13);
    const loading = await waitFor('Enter 打开 dirA', s => s.dirText === 'dirA' && s.loading);
    await reject('dirA', '暂时无法读取');
    const failed = await waitFor('读取失败后出现重试', s => s.retry);
    assert.equal(failed.focusedText, '重试', '刚才的目录行消失，键盘焦点应落到当前可操作的重试');
    assert.notEqual(loading.focus, 'BODY', '异步加载时焦点留在选择器');
    await key('Enter', 13);
    await waitFor('通过重试按钮读取 dirA', s => s.waiting.includes('dirA'));
    await resolve('dirA');
    const ready = await waitFor('重试后第一项成为可操作焦点', s => s.names.includes('dup.txt') && /rp-row/.test(s.focus));
    assert.match(ready.focusedText, /dup.txt/);
    await key('Enter', 13);
    assert.deepEqual((await state()).picked, ['dirA/dup.txt']);
    return { failed: failed.focusedText, first: ready.focusedText };
  });

  await scenario('外部接手焦点时目录回执不会抢回', async () => {
    await x("document.querySelector('.rp-row').focus()");
    await key('Enter', 13);
    await waitFor('已开始读 dirA', s => s.waiting.includes('dirA'));
    await x("document.getElementById('outside').focus()");
    await resolve('dirA');
    const ready = await waitFor('收到 dirA 结果', s => s.names.includes('dup.txt'));
    assert.equal(ready.focus, 'outside');
    return { focus: ready.focus };
  });

  await scenario('换过滤词回到首个结果，清除后保留搜索焦点', async () => {
    await clickRow('dirBig');
    await waitFor('大目录读取', s => s.waiting.includes('dirBig'));
    await resolve('dirBig');
    await waitFor('首批可用', s => s.rows.length === 200);
    await clickMore();
    await waitFor('第二批滚动进视口', s => s.rows.length === 400 && s.scroll > 0);
    await x("document.querySelector('.rp-filter').focus()");
    await input('Input.insertText', { text: 'file' });
    const filtered = await waitFor('新过滤词应用', s => s.filterValue === 'file' && s.rows.length === 200);
    await x("document.querySelector('.rp-clear').focus()");
    await key('Enter', 13);
    const cleared = await waitFor('真正清掉过滤词', s => s.filterValue === '');
    assert.deepEqual({ scroll: filtered.scroll, focus: cleared.focus }, { scroll: 0, focus: 'rp-filter' },
      '从首个匹配项开始显示，清除后回来继续搜索');
    return { top: filtered.scroll, focus: cleared.focus };
  });

  await scenario('搜索中的输入法 Escape 不关闭候选，退出时回到触发键', async () => {
    await clickRow('dirBig');
    await waitFor('大目录读取', s => s.waiting.includes('dirBig'));
    await resolve('dirBig');
    await waitFor('搜索可用', s => s.filterValue === '');
    await x("window.__unmountOnClose = true; document.querySelector('.rp-filter').focus()");
    await compose('拼');
    await waitFor('拼音候选已进原生搜索框', s => s.filterValue === '拼');
    await key('Escape', 27);
    assert.equal((await state()).closed, 0, '输入法可独占这一次 Escape');
    await compose('');

    await x(`(() => {
      const search = document.querySelector('.rp-filter');
      search.addEventListener('compositionend', () => {
        window.__sameTurnEscape = true;
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }, { once: true });
    })()`);
    await compose('候');
    await input('Input.insertText', { text: '候' });
    assert.equal(await x('window.__sameTurnEscape'), true, '组合结算已和这次按键同拍送达');
    assert.equal((await state()).closed, 0, '同拍的取消键仍留给输入法');
    await delay(80);
    await key('Escape', 27);
    const closed = await waitFor('关闭后焦点回到触发键', s => s.closed === 1 && s.focus === 'anchor');
    return { focus: closed.focus };
  });

  assert.deepEqual(failures, []);
  const final = await state();
  assert.deepEqual(final.errors, [], '全过程不该有未捕获错误：' + JSON.stringify(final.errors));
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
}, 40000);

run().catch(async (error) => {
  const diag = win && !win.isDestroyed()
    ? await win.webContents.executeJavaScript('({ html: document.getElementById("root")?.innerHTML?.slice(0, 800), errors: window.__pageErrors })').catch(() => null)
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
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'file-ref-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString().replace('__ENTRIES__', JSON.stringify(ENTRIES))})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <link rel="stylesheet" href="bundle.css">
    <style>html,body{margin:0;height:100%;}#anchor{position:fixed;left:40px;top:300px;width:60px;height:24px;}</style>
    </head><body><button id="anchor">+</button><input id="outside"><div id="root"></div>
    <script>${mock}</script><script src="bundle.js"></script></body></html>`);

  const env = { ...process.env };
  for (const [key, folder] of Object.entries({
    APPDATA: 'appdata',
    LOCALAPPDATA: 'localappdata',
    USERPROFILE: 'home',
    XDG_CONFIG_HOME: 'config',
    ENSOUL_WORKSPACE: 'workspace',
  })) {
    env[key] = path.join(box, folder);
    fs.mkdirSync(env[key]);
  }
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
  console.log(JSON.stringify({ ok: true, artifactDirectory: box, steps: report.steps.map((s) => s.name) }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
