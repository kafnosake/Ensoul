/*
 * 消息列虚拟列表验收（ChatDock 的「按消息 ID 锚定的可变高度虚拟列表」）
 *
 *   node scripts/test-chat-virtual-list.js
 *
 * 用真 ChatDock + 真 CSS，在离屏 Electron 里跑 1000 条合成记录（短文本 / 长代码块 /
 * 图 / 工具组混着来），不调用任何真实模型。验的是六件事：
 *
 *   1. 挂载条数受视口与缓冲约束：从最近一页起，连续「加载更早」10 次，
 *      已加载总量一路涨，挂载条数**不跟着涨**。
 *   2. 滚到旧消息后追加流式内容 + 加载一张迟到的图：同一个消息 ID 留在视口，
 *      视口不现空白，也不跳到尾部。
 *   3. 连续改宽度：锚点那条消息仍停在原来的高度，不跳尾、不露白。
 *   4. 主动回到底部（点「回到底部」）才恢复跟随。
 *   5. 工具组还能展开，展开之后挂载量仍在界内。
 *   6. 跳到历史里某一条（逐屏逼近）：先让它挂上、再由它自己定位，途中不露白。
 *
 * 退出码 0 = 全过；非 0 时把实测数字原样打出来。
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
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-chat-vlist-'));
const imgFile = path.join(box, 'late.png');
const imgUrl = 'file:///' + imgFile.replace(/\\/g, '/');

/** 1000 条合成记录：短文本、长代码块、图、工具组混着来（尺寸差别很大，正是可变高度要顶住的） */
const makeChatSrc = `
  window.__makeChat = function () {
    const chat = [];
    let i = 0;
    while (chat.length < 1000) {
      i += 1;
      if (i % 20 === 3) {
        for (let j = 0; j < 3 && chat.length < 1000; j++) {
          chat.push({
            id: 'tool-' + i + '-' + j, role: 'tool', createdAt: 1000 + i * 10 + j,
            content: '**读取 sample' + i + '.ts**\\n\\n\\\`\\\`\\\`\\n工具输出 ' + i + ' / ' + j + '\\n\\\`\\\`\\\`',
          });
        }
        continue;
      }
      if (i % 13 === 0) {
        chat.push({
          id: 'img-' + i, role: i % 2 ? 'assistant' : 'user', createdAt: 1000 + i * 10,
          content: '第 ' + i + ' 条：这里有一张图。', images: [${JSON.stringify(imgUrl)}],
        });
        continue;
      }
      if (i % 9 === 0) {
        const lines = [];
        for (let k = 1; k <= 42; k++) lines.push('  const row' + k + ' = ' + k + '; // 长代码块第 ' + k + ' 行');
        chat.push({
          id: 'long-' + i, role: 'assistant', createdAt: 1000 + i * 10,
          content: '第 ' + i + ' 条：下面是一段长代码。\\n\\n\\\`\\\`\\\`js\\n' + lines.join('\\n') + '\\n\\\`\\\`\\\`\\n\\n收尾一句。',
        });
        continue;
      }
      chat.push({
        id: 'm-' + i, role: i % 2 ? 'assistant' : 'user', createdAt: 1000 + i * 10,
        content: '第 ' + i + ' 条：' + (i % 5 === 0 ? '这是一段稍微长一点的说明，用来让每一条的高度不一样，好把可变高度这件事真的压到极限。' : '一句短话。'),
      });
    }
    return chat;
  };
`;

const mock = `
(() => {
  const listeners = new Map();
  const on = (event, cb) => {
    const callbacks = listeners.get(event) || new Set();
    callbacks.add(cb); listeners.set(event, callbacks);
    return () => callbacks.delete(cb);
  };
  const emit = (event, value) => { for (const cb of [...(listeners.get(event) || [])]) cb(value); };
  const subscribe = event => cb => on(event, cb);
  window.__errors = [];
  window.__tailObservations = 0;
  const BrowserResizeObserver = window.ResizeObserver;
  window.ResizeObserver = class extends BrowserResizeObserver {
    observe(node, options) {
      if (node.classList.contains('run-block')) window.__tailObservations += 1;
      return super.observe(node, options);
    }
  };

  window.addEventListener('error', e => window.__errors.push(e.message));
  window.addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason)));
  ${makeChatSrc}
  window.__panel = {
    id: 'vlist', kind: 'chat', title: '虚拟列表验收',
    status: 'idle', look: {}, spec: { body: 'messages', text: '', actions: [], fields: [] },
    revisions: [], redoRevisions: [], outbox: [], chat: window.__makeChat(),
  };
  let workspace = { workspace: 'fixture-first', panels: { vlist: window.__panel }, models: {}, status: {}, commands: [] };
  window.__bus = { on, emit };
  const taskProbe = {
    requests: [], records: [], legacyReads: 0, failNext: false,
    legacy: [{ id: 'legacy-task', panelId: 'vlist', title: '旧任务探针', status: 'completed' }],
  };
  window.__taskProbe = {
    change(phase) {
      const at = Date.now();
      const parentRunId = window.__panel.chat.findLast((message) => message.role === 'assistant').id;
      taskProbe.records = phase === 'clear' ? [] : [
        { id: 'test-child', parentTaskId: 'test-task', originPanelId: 'station', panelId: 'child-station',
          title: '后续检查', status: phase, createdAt: at + 1 },
        { id: 'test-task', originPanelId: 'vlist', panelId: 'station', parentRunId,
          title: '验收请求探针', status: 'completed', createdAt: at },
      ];
      for (let i = 0; i < 3; i++) emit('tasks');
    },
    fail() {
      taskProbe.failNext = true;
      emit('tasks');
    },
    switchWorkspace() {
      workspace = { ...workspace, workspace: 'fixture-second' };
      taskProbe.legacy = [];
      emit('workspace', workspace);
    },
    async afterPaint() {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return this.measure();
    },
    measure() {
      const button = document.querySelector('.dock-head button[title="查看任务状态与会话"]');
      const pop = document.querySelector('.task-pop');
      const row = document.querySelector('.subagent-chip');
      const status = row?.querySelector('.subagent-dot');
      return {
        requests: [...taskProbe.requests], listeners: listeners.get('tasks')?.size || 0,
        legacyReads: taskProbe.legacyReads,
        header: button?.textContent.trim() ?? '',
        active: status?.classList.contains('is-live') ?? false,
        done: status?.classList.contains('is-done') ?? false,
        accept: pop?.textContent.includes('确认验收') ?? false,
        legacy: pop?.textContent.includes('旧任务探针') ?? false,
      };
    },
    open() { document.querySelector('.dock-head button[title="查看任务状态与会话"]')?.click(); },
  };
  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => workspace, onState: subscribe('workspace') },
    panel: { patch: async () => true, body: async () => window.__panel },
    fs: {
      root: async () => '', list: async () => [],
      read: async (name) => {
        if (name !== '.ensoul/state/subagents.json') return '';
        taskProbe.legacyReads += 1;
        return JSON.stringify({ list: taskProbe.legacy });
      },
      readJson: async () => ({ status: 'missing' }),
      write: async () => { throw new Error('fixture must not write'); },
    },
    tasks: {
      list: async (panelId) => {
        taskProbe.requests.push(panelId);
        if (taskProbe.failNext) {
          taskProbe.failNext = false;
          throw new Error('fixture task query failed');
        }
        return structuredClone(taskProbe.records);
      },
      onChanged: subscribe('tasks'),
    },
    ui: { onLang: subscribe('lang') },
    chat: {
      running: async () => [], liveState: async () => ({ tasks: [], images: [] }),
      askState: async () => ({ ask: null }), outbox: async () => ({ queue: [], steer: [] }),
      onDelta: subscribe('delta'), onProgress: subscribe('progress'), onRetract: subscribe('retract'),
      onRunning: subscribe('running'), onReasoning: subscribe('reasoning'), onMessage: subscribe('message'),
      onLive: subscribe('live'), onAsk: subscribe('ask'), onSteer: subscribe('steer'),
    },
  };
  /* 工具组只在「简洁模式」下出现（其余模式每条工具动作各占一行） */
  localStorage.setItem('ensoul.tool.step', 'compact');
  localStorage.setItem('histconv.rail.vlist', '0');
  let sequence = 0;
  window.__stages = {
    stream(total) {
      emit('running', { panelId: 'vlist', running: true });
      const payload = extra => ({ panelId: 'vlist', id: 'stream-turn', sequence: ++sequence, ...extra });
      emit('progress', payload({ responseId: 'stream-turn', reset: true, responses: [] }));
      let sent = 0;
      const step = 200;
      const push = () => {
        const chunk = (' 流式第 ' + (sent / step + 1) + ' 段，内容继续往下堆。').repeat(4);
        emit('delta', payload({ responseId: 'stream-turn', offset: sent, delta: chunk }));
        sent += step;
        if (sent < total) setTimeout(push, 16);
      };
      push();
    },
    addText(delta, start = false) {
      const payload = extra => ({ panelId: 'vlist', id: 'stream-turn', sequence: ++sequence, ...extra });
      if (start) {
        emit('running', { panelId: 'vlist', running: true });
        emit('progress', payload({ responseId: 'stream-turn', reset: true, responses: [] }));
      }
      emit('delta', payload({ responseId: 'stream-turn', delta }));
    },
    retract(text) {
      emit('retract', { panelId: 'vlist', id: 'stream-turn', sequence: ++sequence, text, think: 0 });
    },
    appendImage() {
      emit('message', { panelId: 'vlist', message: {
        id: 'late-1', role: 'assistant', createdAt: Date.now(),
        content: '图来了（这张图是后来才落到磁盘上的）。', images: [${JSON.stringify(imgUrl)}],
      } });
    },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { t } from ${JSON.stringify(path.join(root, 'src/shared/i18n.ts').replace(/\\/g, '/'))};
import { ChatDock } from ${JSON.stringify(path.join(root, 'src/renderer/panel/ChatDock.tsx').replace(/\\/g, '/'))};
import { useWorkspace } from ${JSON.stringify(path.join(root, 'src/renderer/core/useWorkspace.ts').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

function Fixture() {
  const ws = useWorkspace();
  const [panel, setPanel] = React.useState(window.__panel);
  React.useEffect(() => {
    const offMsg = window.__bus.on('message', event =>
      setPanel(previous => ({ ...previous, chat: [...previous.chat, event.message] })));
    window.__ready = true;
    return () => offMsg();
  }, []);
  return ws ? <ChatDock panel={panel} full /> : null;
}
window.t = t;
createRoot(document.getElementById('root')).render(<Fixture />);
`;

/**
 * 量挂载条数、视口、锚点位置 …… 全在页面里算：浏览器里才有真布局。
 * 口径和 ChatDock 里 mountedItems() 一致：跳过占位块 / 按钮 / 空白提示 / 正在发生那块。
 */
const PROBE = `
window.__probe = {
  mounted() {
    const log = document.querySelector('.dock-log');
    if (!log) return -1;
    return [...log.children].filter(c => {
      const cls = c.className || '';
      return !(cls === 'dock-spacer' || cls === 'dock-more' || cls === 'dock-blank' || cls === 'run-block');
    }).length;
  },
  metrics() {
    const log = document.querySelector('.dock-log');
    if (!log) return null;
    const ids = [...log.querySelectorAll('[data-msg-id]')].map(n => n.getAttribute('data-msg-id'));
    return {
      scrollTop: Math.round(log.scrollTop),
      scrollHeight: Math.round(log.scrollHeight),
      clientHeight: log.clientHeight,
      atBottom: log.scrollHeight - log.scrollTop - log.clientHeight < 2,
      mounted: window.__probe.mounted(),
      spacers: [...log.children].filter(c => (c.className || '') === 'dock-spacer').length,
      moreText: document.querySelector('.dock-more')?.textContent || '',
      firstId: ids[0] || '',
      lastId: ids[ids.length - 1] || '',
      total: window.__panel.chat.length,
    };
  },
  /** 视口顶部那条：谁的底端还压在视口上沿以下。返回 id 和它离视口上沿多远 */
  topItem() {
    const log = document.querySelector('.dock-log');
    if (!log) return null;
    const own = log.getBoundingClientRect();
    const k = (() => { let z = 1; for (let n = log; n; n = n.parentElement) { const v = parseFloat(getComputedStyle(n).zoom); if (v && v !== 1) z *= v; } return z; })();
    const kids = [...log.children].filter(c => {
      const cls = c.className || '';
      return !(cls === 'dock-spacer' || cls === 'dock-more' || cls === 'dock-blank' || cls === 'run-block');
    });
    for (const kid of kids) {
      const r = kid.getBoundingClientRect();
      const top = (r.top - own.top) / k;
      const bottom = (r.bottom - own.top) / k;
      if (bottom > 1) {
        const el = kid.matches('[data-msg-id]') ? kid : kid.querySelector('[data-msg-id]');
        return { id: el ? el.getAttribute('data-msg-id') : '', offset: Math.round(top), height: Math.round(r.height / k) };
      }
    }
    return null;
  },
  /** 露白检测：视口里不能有"没被任何东西盖住"的空段（条目之间 11px 的缝不算）。
      只把 .dock-spacer 当空白 —— 按钮和「正在发生」那一块都是真实内容。
      只算**落在视口里**的那一段：视口外的条目（上面/下面的）跟"露不露白"无关。 */
  blankRows() {
    const log = document.querySelector('.dock-log');
    if (!log) return ['no-log'];
    const r = log.getBoundingClientRect();
    const top = r.top + 1;
    const bottom = r.bottom - 1;
    const kids = [...log.children].filter(c => (c.className || '') !== 'dock-spacer');
    if (!kids.length) return ['empty'];
    const bands = kids
      .map(k => { const b = k.getBoundingClientRect(); return [Math.max(top, b.top), Math.min(bottom, b.bottom)]; })
      .filter(b => b[1] > b[0])
      .sort((a, b) => a[0] - b[0]);
    if (!bands.length) return ['empty-view'];
    const bad = [];
    let cursor = top;
    for (const [s, e] of bands) {
      if (s - cursor > 24) bad.push(Math.round(s - top));
      if (e > cursor) cursor = e;
    }
    if (bottom - cursor > 24) bad.push(Math.round(cursor - top));
    return bad;
  },
  /** 同一条消息此刻在视口里的位置 */
  where(id) {
    const el = document.querySelector('[data-msg-id="' + id + '"]');
    if (!el) return null;
    const log = document.querySelector('.dock-log');
    const own = log.getBoundingClientRect();
    const k = (() => { let z = 1; for (let n = log; n; n = n.parentElement) { const v = parseFloat(getComputedStyle(n).zoom); if (v && v !== 1) z *= v; } return z; })();
    const r = el.getBoundingClientRect();
    return { offset: Math.round((r.top - own.top) / k), height: Math.round(r.height / k) };
  },
  setScroll(y) {
    const log = document.querySelector('.dock-log');
    log.scrollTop = y;
    return log.scrollTop;
  },
  setWidth(w) {
    const dock = document.querySelector('.chatdock');
    dock.style.setProperty('--chat-w', w + 'px');
  },
  /**
   * 逐屏逼近某一条（模拟"跳转到历史命中项"：先让它挂上，再由它自己定位）。
   * **每一步都要等一两帧**：挂载窗口是被 React 重排出来的，同一个 tick 里连滚
   * 几十次 DOM 只会停在原地（这也是为什么它得是 async）。
   */
  async seek(id, steps) {
    const log = document.querySelector('.dock-log');
    const mountedIds = () => [...log.querySelectorAll('[data-msg-id]')].map(n => n.getAttribute('data-msg-id'));
    const blanks = [];
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let i = 0; i < (steps || 60); i++) {
      if (document.querySelector('[data-msg-id="' + id + '"]')) return { found: true, rounds: i, blanks };
      const ids = mountedIds();
      if (!ids.length) return { found: false, rounds: i, blanks, why: 'nothing mounted' };
      const first = ids[0], last = ids[ids.length - 1];
      const order = [...window.__panel.chat.map(m => m.id)];
      const want = order.indexOf(id);
      if (want < order.indexOf(first)) {
        log.scrollTop = Math.max(0, log.scrollTop - log.clientHeight * 0.9);
        // 滚到已加载范围的顶了还没找到 → 点「显示更早」扩一页（数据不在文档里就先加载）
        if (log.scrollTop <= 0) document.querySelector('.dock-more')?.click();
      } else log.scrollTop = log.scrollTop + log.clientHeight * 0.9;
      log.dispatchEvent(new Event('scroll'));
      await frame();
      const b = window.__probe.blankRows();
      if (b.length) blanks.push(b.slice(0, 3));
    }
    return { found: Boolean(document.querySelector('[data-msg-id="' + id + '"]')), rounds: steps || 60, blanks };
  },
};
true;
`;

function electronMain() {
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
app.setName('ensoul-chat-vlist-test');
app.setPath('userData', path.join(__dirname, 'userData'));
app.disableHardwareAcceleration();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const resultFile = path.join(__dirname, 'result.json');
let win;
let timeout;

async function run() {
  await app.whenReady();
  win = new BrowserWindow({
    width: 1180, height: 900, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  win.webContents.on('console-message', (_e, _l, message) => console.log(message));
  await win.loadFile(path.join(__dirname, 'fixture.html'));
  const x = script => win.webContents.executeJavaScript(script);
  for (let i = 0; i < 40; i++) {
    if (await x('Boolean(window.__ready && window.__probe)')) break;
    await delay(50);
  }
  assert.equal(await x('Boolean(window.__ready && window.__probe)'), true, 'ChatDock + 探针挂上了');
  await delay(250);
  await x(`if (!window.__probe) window.__probe = null;`);
  await delay(10);
  // 探针在挂载前就绪也行：再兜一次
  if (!(await x('Boolean(window.__probe)')) ) await x(PROBE);

  const report = { steps: [] };
  const step = async (name, fn) => {
    const value = await fn();
    report.steps.push({ name, value });
    console.log('· ' + name + ' → ' + JSON.stringify(value));
    return value;
  };

  const taskRefresh = await step('任务清单挂载一次，每批状态变化读取一次', async () => {
    const read = () => x('window.__taskProbe.measure()');
    const until = async (check) => {
      for (let i = 0; i < 80; i++) {
        const snap = await read();
        if (check(snap)) return snap;
        await delay(25);
      }
      assert.fail('任务界面未更新：' + JSON.stringify(await read()));
    };

    const mounted = await until((s) => s.header.includes('1 个任务'));
    await x("window.__taskProbe.change('running')");
    await until((s) => s.header.includes('3 个任务') && s.active);
    await x('window.__taskProbe.open()');
    const running = await until((s) => s.legacy);
    assert.equal(running.accept, false, '后代仍在运行，父任务不能验收');

    await x('window.__taskProbe.fail()');
    await until((s) => s.requests.length > running.requests.length);
    const failed = await x('window.__taskProbe.afterPaint()');

    await x("window.__taskProbe.change('completed')");
    const done = await until((s) => s.done && s.accept);
    assert.equal(done.legacy, true, '旧任务仍显示在头栏');

    await x("window.__taskProbe.change('clear')");
    const cleared = await until((s) => s.header.includes('1 个任务') && !s.done && !s.active);
    assert.ok(cleared.requests.every((id) => id === 'vlist'), '每次都查询当前会话');
    return {
      reads: [mounted.requests.length, running.requests.length - mounted.requests.length,
        failed.requests.length - running.requests.length, done.requests.length - failed.requests.length,
        cleared.requests.length - done.requests.length],
      listeners: mounted.listeners,
      legacyReads: cleared.legacyReads,
      retainedAfterError: failed.header === running.header && failed.active && failed.legacy,
    };
  });
  assert.deepEqual(taskRefresh.reads, [1, 1, 1, 1, 1], '挂载及四批状态变化各读取一次');
  assert.equal(taskRefresh.listeners, 1, '同一会话只订阅一次任务变化');
  assert.equal(taskRefresh.legacyReads, 1, '旧文件挂载时读取一次');
  assert.equal(taskRefresh.retainedAfterError, true, '任务读取失败时继续显示两处已有的任务和旧记录');

  await x('window.__taskProbe.switchWorkspace()');
  const switched = await x(`(async () => {
    for (let i = 0; i < 120; i++) {
      const s = await window.__taskProbe.afterPaint();
      if (s.legacyReads > 1 && s.requests.length > 5) return s;
    }
    return window.__taskProbe.measure();
  })()`);
  assert.equal(switched.header, '', '切换工作区后清掉前一个工作区的旧记录');
  assert.equal(switched.legacyReads, 2, '同 ID 面板切到不同工作区时只补读一次旧文件');
  assert.equal(switched.requests.length, 6, '同 ID 面板切到不同工作区时也要重读任务表');

  // ── 1. 只挂视口那几条 ────────────────────────────────────────────────
  const m0 = await step('初始（贴底、最近一页）', async () => {
    await delay(400);
    return x('window.__probe.metrics()');
  });
  assert.ok(m0.mounted > 0 && m0.mounted <= 60, '挂载条数应在视口 + 缓冲之内，实测 ' + m0.mounted);
  assert.ok(m0.scrollHeight > m0.clientHeight * 3, '占位块应把整段历史的高度顶出来');
  assert.ok(m0.atBottom, '首屏应落在最下面那条');

  // ── 2. 连续加载更早 10 次：总量涨，挂载不涨 ─────────────────────────
  const loads = [];
  for (let i = 1; i <= 10; i++) {
    await x(`document.querySelector('.dock-more')?.click()`);
    await delay(160);
    loads.push(await x('window.__probe.metrics()'));
  }
  report.loads = loads.map(m => ({ mounted: m.mounted, scrollHeight: m.scrollHeight, more: m.moreText.replace(/\s+/g, ' ') }));
  console.log('· 10 次加载更早 → ' + JSON.stringify(report.loads));
  const mountedMax = Math.max(...loads.map(l => l.mounted), m0.mounted);
  assert.ok(mountedMax <= 60, '挂载条数不随已加载总量增长，最大 ' + mountedMax);
  assert.ok(loads[loads.length - 1].scrollHeight > m0.scrollHeight, '已加载范围应真的变大（占位高度跟着涨）');
  // 「显示更早」按钮：要么放满了不再出现，要么只剩不到一页的量
  const lastMore = loads[loads.length - 1].moreText || '';
  const rest = /还有\s*([0-9]+)\s*条/.exec(lastMore);
  assert.ok(!lastMore || (rest && Number(rest[1]) <= 100), '已经放满时按钮应消失或只剩不到一页：' + lastMore);

  // ── 3. 滚到旧消息 → 追加流式 + 迟到的图 ───────────────────────────
  const anchorId = await step('滚到中部并记锚点', async () => {
    await x('window.__probe.setScroll(percent => 0)'); // 占位，真正设值在下一行
    const target = Math.round(loads[loads.length - 1].scrollHeight * 0.35);
    await x('window.__probe.setScroll(' + target + ')');
    await delay(220);
    return x('window.__probe.topItem()');
  });
  assert.ok(anchorId && anchorId.id, '应有视口顶部那一条');
  const before = await x('window.__probe.where(' + JSON.stringify(anchorId.id) + ')');

  const streaming = await step('旧消息可见时流式输出', async () => x(`(async () => {
    const createdTimes = new Set(window.__panel.chat.map(message => message.createdAt));
    const formatTime = Date.prototype.toLocaleTimeString;
    let historyFormats = 0;
    let formatMs = 0;
    Date.prototype.toLocaleTimeString = function (...args) {
      if (!createdTimes.has(this.getTime())) return formatTime.apply(this, args);
      const start = performance.now();
      try {
        return formatTime.apply(this, args);
      } finally {
        historyFormats += 1;
        formatMs += performance.now() - start;
      }
    };

    const completed = () => document.querySelector('.live-write-body')?.textContent.includes('流式第 13 段');
    const log = document.querySelector('.dock-log');
    const text = document.createTreeWalker(
      log.querySelector('[data-msg-id="' + ${JSON.stringify(anchorId.id)} + '"] .msg-body'),
      NodeFilter.SHOW_TEXT,
    ).nextNode();
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(text.length, 4));
    selection.addRange(range);
    const selected = selection.toString();
    const frames = [];
    let last = performance.now();
    let visibleUpdates = 0;
    let previousStream = '';
    try {
      window.__stages.stream(2600);
      while (!completed() && frames.length < 120) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const now = performance.now();
        frames.push(now - last);
        last = now;
        const stream = document.querySelector('.live-write-body')?.textContent;
        if (stream && stream !== previousStream) visibleUpdates += 1;
        previousStream = stream;
      }
      const stableSelection = Boolean(selected) && selection.toString() === selected
        && selection.anchorNode === text && text.isConnected;
      frames.sort((a, b) => a - b);
      return {
        complete: Boolean(completed()),
        visibleUpdates,
        stableSelection,
        historyFormats,
        formatMs: Math.round(formatMs * 100) / 100,
        p95: Math.round(frames[Math.floor(frames.length * 0.95)] * 100) / 100,
      };
    } finally {
      Date.prototype.toLocaleTimeString = formatTime;
      selection.removeAllRanges();
    }
  })()`));
  assert.equal(streaming.complete, true, '流式输出应显示最后一段');
  assert.ok(streaming.visibleUpdates > 1, '输出应分多次更新');
  assert.equal(streaming.stableSelection, true, '读旧消息时流式输出应保住原选区');
  assert.equal(streaming.historyFormats, 0, '仅更新流式正文时，静止的历史消息和工具组应复用已有渲染');
  await x('window.__stages.appendImage()');
  await delay(900);
  const after = await step('流式 + 迟到图之后', async () => x('window.__probe.metrics()'));
  const whereAfter = await x('window.__probe.where(' + JSON.stringify(anchorId.id) + ')');
  const blanksAfter = await x('window.__probe.blankRows()');
  report.anchor = { id: anchorId.id, before, after: whereAfter, blanks: blanksAfter };
  console.log('· 锚点保持 → ' + JSON.stringify(report.anchor));
  assert.ok(whereAfter, '锚的那条必须还在视口里（同一个消息 ID）');
  assert.ok(Math.abs(whereAfter.offset - before.offset) <= 3, '锚点不该漂：' + JSON.stringify({ before, after: whereAfter }));
  assert.ok(!after.atBottom, '读历史时不该被拽到尾部');
  assert.deepEqual(blanksAfter, [], '视口里不该露白：' + JSON.stringify(blanksAfter));

  // ── 4. 连续改宽度：不跳尾、不露白、锚点还在 ────────────────────────
  const widths = [];
  for (const w of [520, 900, 640, 460, 820, 560]) {
    await x('window.__probe.setWidth(' + w + ')');
    await delay(220);
    const m = await x('window.__probe.metrics()');
    const own = await x('window.__probe.where(' + JSON.stringify(anchorId.id) + ')');
    const blank = await x('window.__probe.blankRows()');
    widths.push({ w, mounted: m.mounted, atBottom: m.atBottom, own: own && own.offset, blanks: blank.length });
    assert.ok(!m.atBottom, '改宽度时不该跳到尾部（宽度 ' + w + '）');
    assert.equal(blank.length, 0, '宽度 ' + w + ' 不该露白');
    assert.ok(own, '宽度 ' + w + ' 之后锚点那条仍要在视口里');
    assert.ok(m.mounted <= 90, '宽度变化后挂载条数仍受约束：' + m.mounted);
  }
  report.widths = widths;
  console.log('· 连续改宽度 → ' + JSON.stringify(widths));
  await x('window.__probe.setWidth(760)');
  await delay(200);

  // ── 5. 主动回到底部才恢复跟随 ─────────────────────────────────────
  const jumped = await step('点回到底部', async () => {
    await x(`document.querySelector('.dock-jump')?.click()`);
    await delay(400);
    return x('window.__probe.metrics()');
  });
  assert.ok(jumped.atBottom, '点「回到底部」应真回到底');
  assert.equal(jumped.lastId.length > 0, true);

  // ── 6. 工具组展开 + 挂载量 ────────────────────────────────────────
  const group = await step('工具组展开', async () => {
    // 工具组混在 1000 条里：从底部**往上**逐屏找一块挂着它的（往上滚 = 真的脱离跟随）
    let hit = await x(`Boolean(document.querySelector('.tool-group-card'))`);
    for (let i = 0; i < 140 && !hit; i++) {
      hit = await x(`(() => {
        const log = document.querySelector('.dock-log');
        log.scrollTop = Math.max(0, log.scrollTop - log.clientHeight * 0.9);
        log.dispatchEvent(new Event('scroll'));
        return Boolean(document.querySelector('.tool-group-card'));
      })()`);
      await delay(40);
    }
    await delay(260);
    const card = await x(`(() => {
      const c = document.querySelector('.tool-group-card');
      if (!c) return null;
      c.querySelector('summary').click();
      return { open: Boolean(c.open), list: Boolean(c.querySelector('.tool-group-list')) };
    })()`);
    await delay(200);
    const m = await x('window.__probe.metrics()');
    const list = await x(`Boolean(document.querySelector('.tool-group-list'))`);
    return { card, list, mounted: m.mounted, blanks: (await x('window.__probe.blankRows()')).length };
  });
  assert.ok(group.card, '简洁模式下应有一块工具组');
  assert.equal(group.list, true, '工具组点开之后内部步骤要真的挂出来');
  assert.ok(group.mounted <= 90, '展开工具组之后挂载条数仍在界内：' + group.mounted);
  assert.equal(group.blanks, 0, '展开之后不该露白');

  // ── 7. 跳转到历史中部某一条 ──────────────────────────────────────
  const target = await step('跳转到历史命中项', async () => {
    const order = await x('window.__panel.chat.map(m => m.id)');
    const id = order[Math.floor(order.length * 0.45)];
    // 先把历史**全部加载进来**（滚到顶再点「显示更早」是同一件事，这里直接点够）
    for (let i = 0; i < 12; i++) {
      const more = await x(`Boolean(document.querySelector('.dock-more'))`);
      if (!more) break;
      await x(`document.querySelector('.dock-more').click()`);
      await delay(150);
    }
    const r = await x('window.__probe.seek(' + JSON.stringify(id) + ', 120)');
    await delay(200);
    const where = await x('window.__probe.where(' + JSON.stringify(id) + ')');
    return { id, ...r, where, blanks: await x('window.__probe.blankRows()') };
  });
  assert.equal(target.found, true, '应能定位到那一条（' + target.id + '）');
  assert.deepEqual(target.blanks, [], '跳转途中不该露白：' + JSON.stringify(target.blanks));
  assert.ok(target.where, '定位之后那条要在视口里');

  // ── 8. 进度：同一份数据下的滚动帧时间（改造后） ───────────────────
  const frames = await step('滚动 240 帧的耗时', async () => {
    return x(`(async () => {
      const log = document.querySelector('.dock-log');
      log.scrollTop = Math.round(log.scrollHeight * 0.2);
      const times = [];
      let last = performance.now();
      for (let i = 0; i < 240; i++) {
        await new Promise(r => requestAnimationFrame(r));
        const now = performance.now();
        times.push(now - last);
        last = now;
        log.scrollTop += 40;
      }
      times.sort((a, b) => a - b);
      return {
        mounted: window.__probe.mounted(),
        p50: Math.round(times[Math.floor(times.length * 0.5)] * 100) / 100,
        p95: Math.round(times[Math.floor(times.length * 0.95)] * 100) / 100,
        max: Math.round(times[times.length - 1] * 100) / 100,
      };
    })()`);
  });
  assert.ok(frames.mounted <= 90, '滚动过程中挂载条数仍受约束：' + frames.mounted);

  // ── 9. 往上滑（用户报的那个 bug）：小步长滚动不能被拽回底部、不能崩 ──
  const upward = await step('往上滑（8px 步长 × 120 次）', async () => {
    return x(`(async () => {
      const log = document.querySelector('.dock-log');
      const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      document.querySelector('.dock-jump')?.click();   // 先回到底部，从"跟着走"的状态开始
      await frame();
      const start = log.scrollTop;
      const readRect = log.getBoundingClientRect;
      let viewportRectReads = 0;
      let backJumps = 0;
      log.getBoundingClientRect = function () {
        viewportRectReads += 1;
        return readRect.call(this);
      };
      try {
        for (let i = 0; i < 120; i++) {
          const before = log.scrollTop;
          log.scrollTop = Math.max(0, before - 8);
          await frame();
          if (log.scrollTop > before) backJumps += 1;
        }
      } finally {
        delete log.getBoundingClientRect;
      }
      return {
        moved: Math.round(start - log.scrollTop),
        expected: 960,
        backJumps,
        viewportRectReads,
        mounted: window.__probe.mounted(),
        away: Boolean(document.querySelector('.dock-jump')),
        errors: window.__errors,
      };
    })()`);
  });
  assert.ok(upward.moved >= 900, '往上滑必须真的滑上去：' + JSON.stringify(upward));
  assert.equal(upward.backJumps, 0, '不能让用户滑一格、被拽回一格');
  // 每个滚动事件只需读一次视口坐标，少量额外读取来自可变高度修正。
  assert.ok(upward.viewportRectReads <= 240, '上滑时不应按条目重复读取视口边界：' + upward.viewportRectReads);
  assert.equal(upward.away, true, '离开底部之后要浮出「回到底部」');
  assert.deepEqual(upward.errors, [], '往上滑不该崩');
  assert.ok(upward.mounted <= 90, '往上滑过程中挂载量仍受约束：' + upward.mounted);

  const followed = await step('流式收缩后继续跟随', async () => x(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const wait = async (test) => {
      for (let i = 0; i < 120 && !test(); i++) await frame();
      return Boolean(test());
    };
    const log = document.querySelector('.dock-log');
    const bottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 2;
    const away = () => Boolean(document.querySelector('.dock-jump'));
    document.querySelector('.dock-jump')?.click();
    await wait(bottom);
    for (let i = 0; i < 3; i++) await frame();
    const para = String.fromCharCode(10, 10);
    const text = '起点' + (para + '一段长的流式回复，用来产生实际高度。').repeat(85) + '首块末尾';
    const growth = (para + '增长部分。').repeat(50) + '新块末尾';
    window.__stages.addText(text, true);
    const initial = await wait(() => document.querySelector('.live-write-body')?.textContent.endsWith('首块末尾') && bottom());
    const before = log.scrollTop;
    window.__stages.retract(text.length - 2);
    const shrank = await wait(() => document.querySelector('.live-write-body')?.textContent === '起点' && bottom());
    for (let i = 0; i < 5; i++) await frame();
    const wasAway = away();
    const after = log.scrollTop;
    window.__stages.addText(growth);
    const grew = await wait(() => document.querySelector('.live-write-body')?.textContent.endsWith('新块末尾'));
    for (let i = 0; i < 8; i++) await frame();
    return { initial, shrank, grew, before, after, wasAway, atBottom: bottom(), away: away(), distance: log.scrollHeight - log.scrollTop - log.clientHeight };
  })()`));
  assert.ok(followed.initial && followed.shrank && followed.grew, '完整看到收缩与后续增长');
  assert.ok(followed.before - followed.after > 300, '收缩应触发浏览器自动夹住 scrollTop');
  assert.equal(followed.wasAway, false, '自动夹到新底部不应误判为用户上滑');
  assert.equal(followed.atBottom, true, '后续内容继续跟随');
  const interrupted = await step('回到底部后立即向上读', async () => x(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const log = document.querySelector('.dock-log');
    const bottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 2;
    const at = () => Math.round(log.scrollTop);
    log.scrollTop -= 400;
    for (let i = 0; i < 12 && !document.querySelector('.dock-jump'); i++) await frame();
    const jump = document.querySelector('.dock-jump');
    if (!jump) return { jump: false };
    jump.click();
    const pinned = at();
    log.scrollTop -= 8;
    const manual = at();
    // Chromium sends the normal scroll event for the latest position before the next animation frame.
    for (let i = 0; i < 10; i++) await frame();
    const after = at();
    const away = Boolean(document.querySelector('.dock-jump'));
    window.__stages.addText(String.fromCharCode(10, 10) + '后续内容。');
    for (let i = 0; i < 12; i++) await frame();
    return { jump: true, pinned, manual, after, away, following: bottom() };
  })()`));
  assert.equal(interrupted.jump, true);
  assert.equal(interrupted.pinned - interrupted.manual, 8);
  assert.equal(interrupted.away, true, '回底后的八像素上滑立刻退出跟随');
  assert.ok(interrupted.after <= interrupted.manual + 1, '已排队的滚动帧不能抢回底部');
  assert.equal(interrupted.following, false, '旧内容阅读中新增数据也不给拽走');

  const observed = await step('虚拟列表换行时尾部观察器', async () => x(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const log = document.querySelector('.dock-log');
    const tail = log.lastElementChild;
    const begin = window.__tailObservations;
    let changes = 0;
    const mo = new MutationObserver(entries => { changes += entries.length; });
    mo.observe(log, { childList: true });
    for (let i = 0; i < 24; i++) {
      log.scrollTop = Math.max(0, log.scrollTop - 200);
      await frame();
    }
    mo.disconnect();
    return { sameTail: tail === log.lastElementChild, changes, observations: window.__tailObservations - begin };
  })()`));
  assert.equal(observed.sameTail, true, '滚动历史时流式尾块保持挂载');
  assert.ok(observed.changes > 0, '测试应跨过多个虚拟窗口');
  assert.equal(observed.observations, 0, '虚拟消息换页不应反复观察同一个流式尾块');

  const errors = await x('window.__errors');
  assert.deepEqual(errors, [], '过程里不该有未捕获错误');
  report.errors = errors;
  report.ok = true;

  fs.writeFileSync(path.join(__dirname, 'shot.png'), (await win.webContents.capturePage()).toPNG());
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
}, 60000);
run().catch(async error => {
  const diag = win && !win.isDestroyed()
    ? await win.webContents.executeJavaScript('({ errors: window.__errors, mounted: (window.__probe && window.__probe.mounted()) })').catch(() => null)
    : null;
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
  console.error(error.stack || String(error));
  clearTimeout(timeout);
  if (win && !win.isDestroyed()) win.destroy();
  process.exitCode = 1;
  app.quit();
});
}

async function run() {
  assert.ok(fs.existsSync(electron), '隔离的 Electron 运行时必须在');
  // 迟到的那张图：先别存在，几秒之后才落盘 —— 图落地后条目自己长高，锚点得稳住
  setTimeout(() => {
    require('sharp')({ create: { width: 900, height: 1200, channels: 3, background: { r: 210, g: 90, b: 120 } } })
      .png().toFile(imgFile).catch(() => fs.writeFileSync(imgFile, 'x'));
  }, 1500);

  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'chat-vlist-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data: file:; img-src 'self' data: file:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <link rel="stylesheet" href="bundle.css"><style>html,body,#root{height:100%;margin:0;}#root{display:flex;flex-direction:column;}.chatdock.is-full{height:100%;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script>${PROBE}</script><script src="bundle.js"></script></body></html>`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], { cwd: box, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json')) ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8')) : null;
  console.log(output);
  if (!report || !report.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report }, null, 2));
  console.log(JSON.stringify({
    ok: true,
    artifactDirectory: box,
    mountedMax: Math.max(...report.loads.map((l) => Number(l.mounted) || 0)),
    loads: report.loads,
    widths: report.widths,
    frames: report.steps.find((s) => s.name.indexOf('滚动') >= 0)?.value,
  }, null, 2));
}

run().catch((error) => { console.error(error.stack || String(error)); process.exitCode = 1; });
