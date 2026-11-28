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
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-chat-renderer-'));
const firstText = '# 流式标题\n\n正在检查 **初步定位**。\n\n| 项目 | 状态 |\n| --- | --- |\n| 文字流 | 已分层 |\n\n```js\nconst first = 1;\nconst second = 2;';
const finalText = '# 最终结论\n\n**最终答案** 已完成。';

const mock = `
(() => {
  const listeners = new Map();
  const on = (event, cb) => {
    const callbacks = listeners.get(event) || new Set();
    callbacks.add(cb); listeners.set(event, callbacks);
    return () => callbacks.delete(cb);
  };
  const emit = (event, value) => {
    for (const cb of [...(listeners.get(event) || [])]) cb(value);
  };
  const subscribe = event => cb => on(event, cb);
  window.__fixtureErrors = [];
  window.addEventListener('error', event => window.__fixtureErrors.push(event.message));
  window.addEventListener('unhandledrejection', event => window.__fixtureErrors.push(String(event.reason)));
  window.__fixturePanel = {
    id: 'renderer-fixture', kind: 'chat', title: '流式验收',
    status: 'working', look: {}, spec: { body: 'messages', text: '', actions: [], fields: [] },
    revisions: [], redoRevisions: [], outbox: [],
    chat: [{ id: 'user-1', role: 'user', content: '请逐步检查并给出结论。', createdAt: 1000 }],
  };
  const workspace = {
    workspace: 'isolated-workspace',
    panels: { 'renderer-fixture': window.__fixturePanel }, models: {}, status: {},
    commands: [{ id: 'open', label: '测试命令' }],
    mentionables: [{ kind: 'dept', id: 'review-desk', name: 'Review Desk' }],
  };
  window.__fixtureBus = { on, emit };
  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => workspace, onState: subscribe('workspace') },
    panel: { patch: async () => true, body: async () => window.__fixturePanel },
    /*
     * 这一份必须是**真的 api 面**，不能只给用得到的那两个（2026-11-20 修）。
     *
     * 根因：这份 fixture 一开始只写了 read / write，而渲染层后来长出
     *   · file-open.ts 的 rootPath() → api.fs.root()（useWorkspaceRoot / toAbs 全走它）
     *   · FileTree / ShotActions → api.fs.list / api.fs.root
     * 于是 Message 组件一挂载就报 "api.fs.root is not a function"，
     * 整块面板 render 崩掉 —— 表现是「流式标题」取不到（body 根本没画出来），
     * 而不是流式本身坏了。缺的条目按 src/renderer/core/api.ts 的 fs 段补齐。
     */
    fs: {
      root: async () => '',
      list: async (dir) => dir === '.' ? [{ name: 'design notes.md', path: 'docs/design notes.md', dir: false, size: 20 }] : [],
      read: async () => '',
      readJson: async () => ({ status: 'missing' }),
      write: async () => { throw new Error('fixture must not write workspace files'); },
    },
    tasks: { list: async () => [], onChanged: subscribe('tasks') },
    ui: { onLang: subscribe('lang') },
    chat: {
      send: async (...args) => { window.__sent = args; return { ok: true }; },
      enqueue: async (...args) => { window.__queued = args; return { ok: true, item: { id: 'legacy-queued' } }; },
      steer: async (...args) => { window.__steered = args; return { ok: true, item: { id: 'legacy-steered' } }; },
      edit: async (...args) => {
        window.__lastEdit = args;
        return window.__allowEdit ? { ok: true } : { ok: false, error: '暂时无法保存' };
      },
      running: () => window.__runningResolvers
        ? new Promise(resolve => window.__runningResolvers.push(resolve))
        : Promise.resolve([]),
      liveState: async () => ({ tasks: [], images: [] }),
      askState: async () => ({ ask: null }), outbox: async () => ({ queue: [], steer: [] }),
      onDelta: subscribe('delta'), onProgress: subscribe('progress'), onRetract: subscribe('retract'),
      onRunning: subscribe('running'), onReasoning: subscribe('reasoning'), onMessage: subscribe('message'),
      onLive: subscribe('live'), onAsk: subscribe('ask'), onSteer: subscribe('steer'),
    },
  };
  localStorage.setItem('histconv.rail.renderer-fixture', '0');
  let sequence = 0;
  const payload = value => ({ panelId: 'renderer-fixture', id: 'assistant-turn', sequence: ++sequence, ...value });
  const firstText = ${JSON.stringify(firstText)};
  const answer = ${JSON.stringify(finalText)};
  const response1 = { id: 'response-1', content: firstText, afterMessageId: 'user-1', phase: 'progress', createdAt: 1100 };
  window.__fixtureStages = {
    stream() {
      emit('running', { panelId: 'renderer-fixture', running: true });
      emit('progress', payload({ responseId: 'response-1', reset: true, responses: [] }));
      emit('delta', payload({ responseId: 'response-1', offset: 0, delta: firstText }));
    },
    tool() {
      emit('progress', payload({ responseId: 'response-1', reset: true, responses: [response1] }));
      emit('message', { panelId: 'renderer-fixture', message: {
        id: 'tool-1', role: 'tool', content: '**读取 demo.ts**\\n\\n\`\`\`\\n工具结果\\n\`\`\`', createdAt: 1200,
      } });
      emit('progress', payload({ responseId: 'response-2', reset: true, responses: [response1] }));
      emit('delta', payload({ responseId: 'response-2', offset: 0, delta: answer }));
    },
    final() {
      const suffix = '\\n\\n补充结论。';
      // 故意让最后一片还在渲染节流队列里时落定，验证它不会变成重复尾巴。
      emit('delta', payload({ responseId: 'response-2', offset: answer.length, delta: suffix }));
      emit('message', { panelId: 'renderer-fixture', message: {
        id: 'assistant-turn', role: 'assistant', content: firstText + '\\n\\n' + answer + suffix,
        displayContent: answer + suffix, createdAt: 1300, streaming: false,
        responses: [response1, { id: 'response-2', content: answer + suffix, afterMessageId: 'tool-1', phase: 'answer' }],
      } });
      emit('running', { panelId: 'renderer-fixture', running: false });
    },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { t } from ${JSON.stringify(path.join(root, 'src/shared/i18n.ts').replace(/\\/g, '/'))};
import { ChatDock } from ${JSON.stringify(path.join(root, 'src/renderer/panel/ChatDock.tsx').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

import { putQuotes } from ${JSON.stringify(path.join(root, 'src/renderer/panel/chat/transfer.ts').replace(/\\/g, '/'))};
window.__attachQuotes = () => {
  putQuotes('renderer-fixture', [
    { type: 'text', content: '引用 @部门:「设计部」' },
    { type: 'text', content: '另一条引文 @预设:「coder」' },
  ]);
  window.dispatchEvent(new CustomEvent('ensoul:composer-handoff', { detail: { panelId: 'renderer-fixture' } }));
};

function Fixture() {
  const [panel, setPanel] = React.useState(window.__fixturePanel);
  const [mount, setMount] = React.useState(0);
  window.__remountPanel = () => setMount((n) => n + 1);
  React.useEffect(() => {
    const off = window.__fixtureBus.on('message', event => {
      setPanel(previous => ({ ...previous, chat: [...previous.chat, event.message] }));
    });
    window.__fixtureReady = true;
    return off;
  }, []);
  React.useLayoutEffect(() => { window.__mountDone = mount; }, [mount]);
  return <ChatDock key={mount} panel={panel} full />;
}
window.t = t;
createRoot(document.getElementById('root')).render(<Fixture />);
`;

function electronMain() {
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
app.setName('ensoul-chat-renderer-test');
app.setPath('userData', path.join(__dirname, 'userData'));
app.disableHardwareAcceleration();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const resultFile = path.join(__dirname, 'result.json');
let window;
let timeout;
async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }));
  window = new BrowserWindow({
    width: 1180, height: 850, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  window.webContents.on('console-message', (_event, _level, message) => console.log(message));
  window.webContents.on('render-process-gone', (_event, details) => { throw new Error('renderer gone: ' + details.reason); });
  await window.loadFile(path.join(__dirname, 'fixture.html'));
  const execute = script => window.webContents.executeJavaScript(script);
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await execute('Boolean(window.__fixtureReady)')) break;
    await delay(50);
  }
  assert.equal(await execute('Boolean(window.__fixtureReady)'), true, 'real ChatDock mounts');
  await delay(100);
  await execute('window.__fixtureStages.stream()');
  await delay(250);
  const streaming = await execute(`(() => {
    const body = document.querySelector('.live-write-body');
    const style = body && getComputedStyle(body);
    return {
      heading: body?.querySelector('h1')?.textContent,
      bold: body?.querySelector('strong')?.textContent,
      table: body?.querySelector('table')?.textContent,
      code: body?.querySelector('pre code')?.textContent,
      height: body?.getBoundingClientRect().height,
      display: style?.display, errors: window.__fixtureErrors,
    };
  })()`);
  assert.equal(streaming.heading, '流式标题');
  assert.equal(streaming.bold, '初步定位');
  assert.match(streaming.table, /文字流/);
  assert.equal(streaming.code, 'const first = 1;\nconst second = 2;');
  assert.ok(streaming.height > 0, 'streaming Markdown has visible layout');
  assert.deepEqual(streaming.errors, []);
  fs.writeFileSync(path.join(__dirname, 'streaming.png'), (await window.webContents.capturePage()).toPNG());

  await execute('window.__fixtureStages.tool()');
  await delay(250);
  const layered = await execute(`(() => {
    const progress = document.querySelector('[data-msg-id="response:response-1"]');
    const tool = document.querySelector('.tool-row');
    return {
      progressHeading: progress?.querySelector('h1')?.textContent,
      beforeTool: Boolean(progress && tool && (progress.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING)),
      currentHeading: document.querySelector('.live-write-body h1')?.textContent,
      count: document.querySelectorAll('[data-msg-id="response:response-1"]').length,
      errors: window.__fixtureErrors,
    };
  })()`);
  assert.equal(layered.progressHeading, '流式标题');
  assert.equal(layered.beforeTool, true, 'progress is before its tool');
  assert.equal(layered.currentHeading, '最终结论');
  assert.equal(layered.count, 1);
  assert.deepEqual(layered.errors, []);

  await execute('window.__fixtureStages.final()');
  await delay(350);
  const final = await execute(`(() => {
    const log = document.querySelector('.dock-log');
    const progress = document.querySelector('[data-msg-id="response:response-1"]');
    const tool = document.querySelector('.tool-row');
    const answer = document.querySelector('[data-msg-id="assistant-turn"]');
    return {
      progressCount: document.querySelectorAll('[data-msg-id="response:response-1"]').length,
      finalCount: document.querySelectorAll('[data-msg-id="assistant-turn"]').length,
      liveCount: document.querySelectorAll('.live-write').length,
      headings: [...log.querySelectorAll('h1')].map(node => node.textContent),
      finalBody: answer?.querySelector('.msg-body')?.textContent,
      suffixCount: (log.textContent.match(/补充结论。/g) || []).length,
      beforeTool: Boolean(progress && tool && (progress.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING)),
      beforeAnswer: Boolean(tool && answer && (tool.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING)),
      errors: window.__fixtureErrors,
    };
  })()`);
  assert.equal(final.progressCount, 1);
  assert.equal(final.finalCount, 1);
  assert.equal(final.liveCount, 0, 'final event clears the pending streaming tail');
  assert.deepEqual(final.headings, ['流式标题', '最终结论']);
  assert.match(final.finalBody, /最终答案/);
  assert.equal(final.suffixCount, 1);
  assert.equal(final.beforeTool, true);
  assert.equal(final.beforeAnswer, true);
  assert.deepEqual(final.errors, []);
  fs.writeFileSync(path.join(__dirname, 'final.png'), (await window.webContents.capturePage()).toPNG());
  const editButton = '[data-msg-id="user-1"] button[title="编辑"]';
  await execute('document.querySelector(' + JSON.stringify(editButton) + ').click()');
  await execute(`(() => {
    const field = document.querySelector('.msg-user-edit-input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '保留这份正文');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await execute("document.querySelector('.mue-btn.resend').click()");
  await delay(50);
  assert.deepEqual(await execute('window.__lastEdit'), ['renderer-fixture', 'user-1', '保留这份正文']);
  assert.equal(await execute('Boolean(window.__sent)'), false, '保存失败时不会重发');
  assert.equal(await execute("document.querySelector('.msg-user-edit-input')?.value"), '保留这份正文');
  assert.match(await execute("document.querySelector('.msg-user-edit [role=alert]')?.textContent"), /暂时无法保存/);
  await execute("window.__allowEdit = true; document.querySelector('.mue-btn.save').click()");
  await delay(50);
  assert.equal(await execute("Boolean(document.querySelector('.msg-user-edit'))"), false);

  // 重发历史消息时，暂存引用继续留给下一条新消息。
  await execute('window.__attachQuotes()');
  await delay(80);
  const remount = async (expected) => {
    await execute('window.__remountPanel()');
    for (let i = 0; i < 80 && await execute('window.__mountDone') !== expected; i++) await delay(20);
    assert.equal(await execute('window.__mountDone'), expected, '会话必须已重新挂载');
  };
  await remount(1);
  await execute(`document.querySelector('[data-msg-id="user-1"] button[title="重新发送"]').click()`);
  assert.equal((await execute('window.__sent'))[1], '请逐步检查并给出结论。');
  assert.equal(await execute('document.querySelectorAll(".composer .quote-badge").length'), 2);

  const until = async (label, check) => {
    for (let i = 0; i < 70; i++) {
      if (await check()) return;
      await delay(20);
    }
    throw new Error('等待 ' + label + ' 超时');
  };
  const running = (on, runId) => execute('window.__fixtureBus.emit("running", '
    + JSON.stringify({ panelId: 'renderer-fixture', running: on, runId }) + ')');
  const editDraft = text => execute('(() => { const box = document.querySelector(".composer textarea");'
    + 'Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ' + JSON.stringify(text) + ');'
    + 'box.dispatchEvent(new Event("input", { bubbles: true })); })()');
  const pressSubmit = async kind => {
    const button = '.composer .send' + kind;
    await until('提交按钮 ' + kind, () => execute('!!document.querySelector(' + JSON.stringify(button + ':not(:disabled)') + ')'));
    await execute('document.querySelector(' + JSON.stringify(button) + ').click()');
  };

  // 引用只作为上下文，点名范围从本次输入起算。
  await running(false);
  await editDraft('带上刚才的引用');
  await pressSubmit('.primary');
  await until('新消息带上暂存引文', () => execute('window.__sent?.[1].endsWith("带上刚才的引用")'));
  const [, sentText, , mentionOffset] = await execute('window.__sent');
  assert.match(sentText, /另一条引文 @预设:「coder」/);
  assert.match(sentText, /> 引用 @部门:「设计部」/);
  assert.equal(sentText.slice(mentionOffset), '带上刚才的引用');
  assert.equal(sentText.split('另一条引文 @预设:「coder」').length - 1, 1);
  await remount(2);
  assert.equal(await execute('document.querySelectorAll(".composer .quote-badge").length'), 0,
    '已发送的引文不能在下次切回标签时复活');

  await running(false);
  await editDraft('旧回执普通正文');
  await pressSubmit('.primary');
  await until('旧形状发送回执', () => execute('window.__sent?.[1] === "旧回执普通正文"'));
  assert.deepEqual((await execute('window.__sent')).slice(0, 4), ['renderer-fixture', '旧回执普通正文', [], 0]);

  await execute('window.__runningResolvers = [];');
  await running(true);
  await editDraft('旧回执排队');
  await pressSubmit('.is-queue');
  await until('旧形状排队回执', () => execute('Boolean(window.__queued)'));
  assert.deepEqual((await execute('window.__queued')).slice(0, 4), ['renderer-fixture', '旧回执排队', [], 0]);

  // 老主进程广播没有 runId，实时快照仍用助手消息的 id 标记当前这一轮。
  await editDraft('补给旧协议这一轮');
  await pressSubmit('.is-steer');
  await until('缺轮次时保留原文', () => execute('document.querySelector(".composer textarea")?.value === "补给旧协议这一轮"'));
  assert.equal(await execute('Boolean(window.__steered)'), false);
  await until('收到旧广播后重新问当前轮次', () => execute('window.__runningResolvers.length === 1'));
  await execute('window.__runningResolvers.shift()([{ panelId: "renderer-fixture", id: "legacy-active" }])');
  await pressSubmit('.is-steer');
  await until('旧形状插话回执', () => execute('Boolean(window.__steered)'));
  assert.deepEqual((await execute('window.__steered')).slice(0, 4),
    ['renderer-fixture', '补给旧协议这一轮', [], 'legacy-active']);

  await running(false);
  await running(true);
  await until('旧轮次读取已发出', () => execute('window.__runningResolvers.length === 1'));
  await running(false);
  await running(true, 'current-broadcast');
  await execute('window.__runningResolvers.shift()([{ panelId: "renderer-fixture", id: "stale-snapshot" }])');
  await editDraft('补给较新的广播');
  await pressSubmit('.is-steer');
  await until('针对新广播提交', () => execute('window.__steered?.[1] === "补给较新的广播"'));
  assert.equal((await execute('window.__steered'))[3], 'current-broadcast');

  // 此处必须走浏览器的真实选区和键盘，不能执行 JS 后只派一个 change。
  await running(false);
  const wc = window.webContents;
  wc.debugger.attach('1.3');
  const input = (method, params) => wc.debugger.sendCommand('Input.' + method, params);
  const controlKey = async (key, windowsVirtualKeyCode, modifiers = 0) => {
    const code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
    const data = { key, code, windowsVirtualKeyCode, modifiers };
    await input('dispatchKeyEvent', { type: 'rawKeyDown', ...data });
    await input('dispatchKeyEvent', { type: 'keyUp', ...data });
  };
  const mac = process.platform === 'darwin';
  const undoRedo = async (label, before, after) => {
    await controlKey('z', 90, mac ? 4 : 2);
    await until('撤销' + label, async () => (await value()) === before);
    if (mac) await controlKey('z', 90, 4 | 8);
    else await controlKey('y', 89, 2);
    await until('重做' + label, async () => (await value()) === after);
  };
  const nativeDraft = async text => {
    await execute('(() => { const box = document.querySelector(".composer textarea"); box.focus(); box.select(); })()');
    await input('insertText', { text });
    await until('真实文字输入', () => execute('document.querySelector(".composer textarea").value === ' + JSON.stringify(text)));
  };
  const clickAt = async point => {
    await input('dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await input('dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };
  const caretPoint = prefix => execute('(() => {'
    + 'const box=document.querySelector(".composer textarea"), r=box.getBoundingClientRect(), s=getComputedStyle(box);'
    + 'const context=document.createElement("canvas").getContext("2d"); context.font=s.fontSize+" "+s.fontFamily;'
    + 'return {x:r.left+parseFloat(s.paddingLeft)+context.measureText(' + JSON.stringify(prefix) + ').width+0.15,'
    + 'y:r.top+parseFloat(s.paddingTop)+parseFloat(s.fontSize)*0.65};})()');
  const caretAt = async prefix => clickAt(await caretPoint(prefix));
  const centerOf = selector => execute('(() => { const r=document.querySelector(' + JSON.stringify(selector)
    + ').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()');
  const dragSelection = async (from, to) => {
    await input('dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', clickCount: 1 });
    await input('dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
    await input('dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 });
  };
  const dropText = async (point, text) => {
    const data = { items: [{ mimeType: 'text/plain', data: text }], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await input('dispatchDragEvent', { type, ...point, data });
    }
  };
  const selection = () => execute('(() => {const box=document.querySelector(".composer textarea");'
    + 'return [box.selectionStart,box.selectionEnd,box.selectionDirection]})()');
  const caret = () => execute('document.querySelector(".composer textarea").selectionStart');
  const value = () => execute('document.querySelector(".composer textarea").value');

  await nativeDraft('first @rev');
  await until('带结果的部门菜单', () => execute('!!document.querySelector(".mention-picker .rp-row")'));
  await caretAt('fi');
  assert.equal(await caret(), 2);
  await controlKey('Tab', 9);
  assert.equal(await value(), 'first @rev', '移开光标后，Tab 不得从旧位置插入部门');
  assert.equal(await execute('document.activeElement.matches(".composer textarea")'), false, 'Tab 仍参与浏览器焦点导航');

  await caretAt('first @rev');
  await until('鼠标回到触发词重新打开匹配', () => execute('!!document.querySelector(".mention-picker .rp-row")'));
  await controlKey('Tab', 9);
  await until('Tab 插入当前位置的部门', async () => (await value()) === 'first @部门:「Review Desk」 ');
  assert.equal(await execute('document.activeElement.matches(".composer textarea")'), true);
  await undoRedo('部门补全', 'first @rev', 'first @部门:「Review Desk」 ');

  await nativeDraft('alpha\nsecond @rev');
  await until('第二行触发部门菜单', () => execute('!!document.querySelector(".mention-picker .rp-row")'));
  await caretAt('al');
  const firstLine = await caret();
  await controlKey('ArrowDown', 40);
  assert.ok(await caret() > firstLine + 3, '移动到另一行后，下箭头要移动真实光标');

  await nativeDraft('@rev');
  await until('鼠标选择部门菜单', () => execute('!!document.querySelector(".mention-picker .rp-row")'));
  await clickAt(await execute('(() => { const r=document.querySelector(".mention-picker .rp-row").getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()'));
  await until('鼠标点选插入部门', async () => (await value()) === '@部门:「Review Desk」 ');

  await nativeDraft('/op');
  await until('带结果的斜杠命令菜单', () => execute('!!document.querySelector(".slash-pop .sp-item")'));
  await controlKey('Home', 36);
  assert.equal(await caret(), 0);
  await controlKey('Tab', 9);
  assert.equal(await value(), '/op', '离开斜杠触发位置，Tab 不应改写命令');
  await caretAt('/op');
  await until('回到斜杠触发位置重新打开', () => execute('!!document.querySelector(".slash-pop .sp-item")'));
  await controlKey('Tab', 9);
  await until('Tab 补全正在输入的斜杠命令', async () => (await value()) === '/open ');
  await undoRedo('斜杠补全', '/op', '/open ');

  const chooseFile = async () => {
    await clickAt(await centerOf('.composer [aria-label="添加图片或引用文件"]'));
    await until('文件引用列表', () => execute('!!document.querySelector(".ref-picker:not(.mention-picker) .rp-row")'));
    await clickAt(await centerOf('.ref-picker:not(.mention-picker) .rp-row'));
  };
  const previous = 'left selected right';
  const withFile = 'left @"docs/design notes.md" selected right';
  await nativeDraft(previous);
  await dragSelection(await caretPoint('left selected'), await caretPoint('left '));
  assert.deepEqual(await selection(), [5, 13, 'backward']);
  await chooseFile();
  assert.equal(await value(), withFile, '文件引用插在反向选择的活动端，并保留选中文本');
  assert.equal(await caret(), withFile.indexOf('selected'));

  await undoRedo('文件引用', previous, withFile);

  await input('insertText', { text: 'next ' });
  assert.equal(await value(), 'left @"docs/design notes.md" next selected right');

  await nativeDraft('aaBBccDD');
  await dragSelection(await caretPoint(''), await caretPoint('aa'));
  assert.deepEqual((await selection()).slice(0, 2), [0, 2]);
  await dropText(await caretPoint('aaBBcc'), 'DROP');
  assert.equal(await value(), 'aaBBccDROPDD', '文本应插到真实落点，旧选区内容不能丢');
  await undoRedo('输入框拖入', 'aaBBccDD', 'aaBBccDROPDD');

  await nativeDraft(previous);
  await dragSelection(await caretPoint('left selected'), await caretPoint('left '));
  assert.deepEqual(await selection(), [5, 13, 'backward']);
  await dropText(await centerOf('.composer-bar'), 'DROPPED');
  const withDrop = await value();
  assert.equal(withDrop.replace('DROPPED', ''), previous, '落在外圈也保留已有选区文字');
  assert.ok(withDrop.includes('DROPPED'));
  await undoRedo('外圈拖入', previous, withDrop);

  await nativeDraft('restored draft');
  await remount(3);
  await until('新挂载仍显示旧草稿', async () => (await value()) === 'restored draft');
  // 还没点过这个 textarea，就直接从工具栏引用文件。
  await chooseFile();
  const restoredWithFile = 'restored draft @"docs/design notes.md" ';
  assert.equal(await value(), restoredWithFile);
  await input('insertText', { text: 'next' });
  assert.equal(await value(), restoredWithFile + 'next');
  await undoRedo('引用后的继续键入', restoredWithFile, restoredWithFile + 'next');

  await execute('void Object.defineProperty(document,"execCommand",{configurable:true,value:undefined})');
  try {
    await nativeDraft('left right');
    await caretAt('left ');
    await chooseFile();
    const fallback = 'left @"docs/design notes.md" right';
    assert.equal(await value(), fallback);
    await remount(4);
    assert.equal(await value(), fallback, 'setRangeText 回落应同步到 React 草稿');
  } finally {
    await execute('delete document.execCommand');
  }

  await nativeDraft('keep all');
  await caretAt('keep');
  const selectedWords = await execute('(() => {'
    + 'const body=document.querySelector(\'[data-msg-id="user-1"] .msg-body\');'
    + 'body.scrollIntoView({block:"center"}); const walk=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);'
    + 'let leaf=walk.nextNode(); while(leaf && leaf.length<4) leaf=walk.nextNode();'
    + 'const range=document.createRange(); range.setStart(leaf,0); range.setEnd(leaf,4);'
    + 'const r=range.getBoundingClientRect(); const y=r.top+r.height/2;'
    + 'return {from:{x:r.left+0.1,y},to:{x:r.right-0.1,y},phrase:range.toString()}; })()');
  await dragSelection(selectedWords.from, selectedWords.to);
  await until('消息划词工具栏', () => execute('!!document.querySelector(".selection-toolbar .st-btn")'));
  await clickAt(await centerOf('.selection-toolbar .st-btn[title="引用选中文字到输入框"]'));
  await until('划词只添一枚引用徽章', () => execute('document.querySelector(".quote-badge.is-text .quote-badge-text")?.title === '
    + JSON.stringify(selectedWords.phrase)));
  assert.equal(await value(), 'keep all');
  assert.equal(await caret(), 4);
  assert.equal(await execute('document.activeElement.matches(".composer textarea")'), true);
  await input('insertText', { text: 'next' });
  assert.equal(await value(), 'keepnext all', '划词引用后继续输入不移动原有光标');

  wc.debugger.detach();
  assert.deepEqual(await execute('window.__fixtureErrors'), []);

  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, streaming, layered, final }, null, 2));
  clearTimeout(timeout);
  window.destroy();
  app.quit();
}
timeout = setTimeout(() => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'renderer test timed out' }));
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
}, 25000);
run().catch(async error => {
  const diagnostics = window && !window.isDestroyed()
    ? await window.webContents.executeJavaScript('({ errors: window.__fixtureErrors, html: document.getElementById("root")?.innerHTML })')
    : null;
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diagnostics }));
  clearTimeout(timeout);
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
});
}

async function run() {
  assert.ok(fs.existsSync(electron), 'isolated Electron runtime exists');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'chat-renderer-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <link rel="stylesheet" href="bundle.css"><style>html,body,#root{height:100%;margin:0;}#root{display:flex;flex-direction:column;}.chatdock.is-full{height:100%;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], { cwd: box, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json')) ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8')) : null;
  if (!report?.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report, output }, null, 2));
  console.log(JSON.stringify({ ok: true, artifactDirectory: box, screenshots: [path.join(box, 'streaming.png'), path.join(box, 'final.png')], checks: ['流式标题/粗体/表格/未闭合多行代码', '进度→工具→后续正文', '完成后进度不重复、临时尾巴清除', '历史修改失败保留草稿并允许重试', '切回标签后卡片和引文保留，发送后清空且不参与点名', '旧主进程发送与排队回执兼容', '旧开始广播恢复轮次标识，迟到快照不能覆盖较新广播', '光标移开或回到 @ 和 / 候选后按真实键盘', '文件引用保留选区并支持撤销重做，文本拖入按坐标保留原文'] }, null, 2));
}
run().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
