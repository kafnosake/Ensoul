#!/usr/bin/env node
/*
 * 排队条「改这句」的提交判定 —— 自检
 *
 *   node scripts/test-outbox-edit.js
 *
 * 覆盖要求里的四种情况（用一份模拟队列，不起界面）：
 *   1. 保存成功            → saved，编辑框该收
 *   2. 请求明确失败        → failed，条目仍在队里（detached=false），文本留着能重试
 *   3. IPC 拒绝（Promise rejected）→ failed，同样留着
 *   4. 保存前队首开始执行  → failed 且 detached=true，文本兜给用户，**不自动重发、不新增任务**
 *
 * 用真实 Outbox 的处理函数和刷新门禁复现失焦、切行、回执竞态与切标签后的草稿恢复。
 *
 * 退出码：全绿 0，有红 1。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const OUTBOX = 'src/renderer/panel/chat/Outbox.tsx';

/** 把一个 .ts 转成 CommonJS 再在沙箱里求值（同 test-chat-timeline.js 的做法） */
function loadTs(relative, imports = {}, globals = {}) {
  const file = path.join(ROOT, relative);
  const source = fs.readFileSync(file, 'utf8');
  const out = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      jsx: ts.JsxEmit.React,
    },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(out, {
    ...globals, module, exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected import: ' + name);
      return imports[name];
    },
  }, { filename: file });
  return module.exports;
}

const { submitQueueEdit, errText } = loadTs('src/renderer/panel/chat/outboxEdit.ts');

const TEXTS = { rejected: '保存没成功：', notOk: '保存没成功（主进程没给原因）' };

/**
 * 一份模拟队列 + 一个记账器：谁被调了几次。
 *
 * `queue` 是这一条**此刻**还在不在队里 —— 第 4 种情况就靠把它提前抹掉来演。
 */
function harness(opts) {
  const calls = { save: 0, enqueue: 0, removed: 0 };
  const st = {
    /** 原条目此刻还在不在队里 */
    queued: opts.queued !== false,
  };
  const ctx = {
    save: () => {
      calls.save += 1;
      if (opts.beforeSave) opts.beforeSave(st);
      return opts.reply();
    },
    stillQueued: () => st.queued,
    describeError: errText,
    texts: TEXTS,
  };
  return { ctx, calls, st };
}

/* ── 1. 保存成功：只有这一种才该收编辑框 ─────────────────────────────── */
test('保存成功 → saved', async () => {
  const h = harness({ reply: () => ({ ok: true }) });
  const out = await submitQueueEdit(h.ctx);
  assert.equal(out.kind, 'saved');
  assert.equal(h.calls.save, 1, '只该发一次保存请求');
});

/* ── 2. 请求明确失败（ok=false 且带原因），条目还在队里 ───────────────── */
test('主进程回 ok=false 带原因 → failed 且留在队里可重试', async () => {
  const h = harness({ reply: () => ({ ok: false, error: '任务正文不能改写；请取消后提交新请求' }) });
  const out = await submitQueueEdit(h.ctx);
  assert.equal(out.kind, 'failed');
  assert.equal(out.reason, '任务正文不能改写；请取消后提交新请求', '原因要原样带给用户');
  assert.equal(out.detached, false, '条目还在队里 → 留着重试，不该走兜底');
});

/* ── 2b. 返回 ok=false 却没带 error，也必须算失败（不许读成成功） ──────── */
test('ok=false 不带原因也算失败（不当成功）', async () => {
  const h = harness({ reply: () => ({ ok: false }) });
  const out = await submitQueueEdit(h.ctx);
  assert.equal(out.kind, 'failed');
  assert.equal(out.reason, TEXTS.notOk);
  assert.equal(out.detached, false);
});

/* ── 3. IPC 拒绝 ───────────────────────────────────────────────────── */
test('IPC 拒绝（Promise rejected）→ failed，不抛给调用方', async () => {
  const h = harness({
    reply: () => {
      throw new Error('Error invoking remote method \'chat:queueEdit\': No handler registered');
    },
  });
  const out = await submitQueueEdit(h.ctx);
  assert.equal(out.kind, 'failed');
  assert.match(out.reason, /保存没成功：/);
  assert.match(out.reason, /No handler registered/);
  assert.equal(out.detached, false);
});

/* ── 4. 保存前队首开始执行：条目被移走 ───────────────────────────────── */
test('保存前条目已离队 → failed+detached，且不自动重发、不新增任务', async () => {
  const h = harness({
    // 演"队首开始执行把它移走"：请求已经发出，但回执回来时它不在队里了
    reply: () => ({ ok: false, error: '这条已经开始发送了' }),
    beforeSave: (st) => {
      st.queued = false;
    },
  });
  const out = await submitQueueEdit(h.ctx);
  assert.equal(out.kind, 'failed');
  assert.equal(out.detached, true, '已离队要标出来，界面才会把文本兜给用户');
  assert.equal(out.reason, '这条已经开始发送了');
  assert.equal(h.calls.save, 1, '不许自动重发');
  assert.equal(h.calls.enqueue, 0, '不许自动新增任务');
});

/* ── 4b. 离队时抛的是异常（通道断了）也要判成 detached ───────────────── */
test('已离队 + 异常 → 仍是 detached', async () => {
  const h = harness({
    reply: () => {
      throw new Error('Object has been destroyed');
    },
    beforeSave: (st) => {
      st.queued = false;
    },
  });
  const out = await submitQueueEdit(h.ctx);
  assert.equal(out.kind, 'failed');
  assert.equal(out.detached, true);
  assert.equal(h.calls.save, 1);
  assert.equal(h.calls.enqueue, 0);
});

/* ── 5. 问不到队列时宁可留着重试，也不把文本甩给兜底 ─────────────────── */
test('stillQueued 自己失败 → 按"还在队里"处理', async () => {
  const ctx = {
    save: () => ({ ok: false, error: '这条已经开始发送了' }),
    stillQueued: () => {
      throw new Error('IPC down');
    },
    describeError: errText,
    texts: TEXTS,
  };
  const out = await submitQueueEdit(ctx);
  assert.equal(out.kind, 'failed');
  assert.equal(out.detached, false);
});

/* ── 静态护栏：界面那一层不许再把"发出去了"当成"存好了" ──────────────── */
test('Outbox.tsx：通用操作会显示主进程返回的失败或拒绝', () => {
  const flat = fs.readFileSync(path.join(ROOT, OUTBOX), 'utf8').replace(/\r\n/g, '\n');
  // 通用操作（插队 / 移出队列）也要接住 rejected —— 从前只认"带 error 的 ok=false"
  assert.match(
    flat,
    /void p\.then\(\s*\(r\)[\s\S]{0,200}?\(e\) => setErr\(/,
    'act() 必须同时接住 ok=false 与 Promise 拒绝两种失败形态',
  );
  // 而且 ok=false 不带原因时也要报（不许静默）
  assert.match(flat, /if \(!r\?\.ok\) setErr\(r\?\.error \|\| t\(/, 'ok=false 不带 error 时也要给出说法，不许静默吞掉');
});

test('Outbox.tsx 使用一致的源码行尾', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/panel/chat/Outbox.tsx'), 'utf8');
  assertUniformLineEndings(src, 'Outbox.tsx');
});

function outboxFixture({ writeClipboard = async () => {} } = {}) {
  const panelId = 'test-panel';
  const rows = [{ id: 'a', text: '原文 A', at: 1 }, { id: 'b', text: '原文 B', at: 2 }];
  let queue = rows;
  let ws = { workspace: 'project-a', panels: { [panelId]: { createdAt: 1, outbox: queue } } };
  const requests = [];
  const workspaceListeners = new Set();
  const markers = new Set();
  let slots = [];
  let cursor;
  let dirty;
  let effects;
  let tree = null;
  function setupHook(key, value, cleanup) {
    const slot = slots[cursor++] ??= {};
    if (slot.key !== key) {
      effects.push(() => {
        slot.cleanup?.();
        Object.assign(slot, { key, cleanup: cleanup() });
      });
    }
    return value;
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) {
      const slot = slots[cursor++] ??= { value: typeof init === 'function' ? init() : init };
      return [slot.value, update => {
        const value = typeof update === 'function' ? update(slot.value) : update;
        if (!Object.is(value, slot.value)) {
          slot.value = value;
          dirty = true;
        }
      }];
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useCallback(callback, deps) {
      const slot = slots[cursor++] ??= {};
      if (deps.some((dep, i) => !Object.is(dep, slot.deps?.[i]))) Object.assign(slot, { callback, deps });
      return slot.callback;
    },
    useEffect(effect, deps) {
      const before = slots[cursor]?.key;
      const key = before && deps.every((dep, i) => Object.is(dep, before[i])) ? before : deps;
      setupHook(key, undefined, effect);
    },
    useSyncExternalStore(subscribe, snapshot) {
      return setupHook(subscribe, snapshot(), () => subscribe(() => { dirty = true; }));
    },
  };
  const api = {
    chat: {
      outbox: async () => ({ queue, steer: [], runId: '' }),
      onSteer: () => () => {},
      onRunning: () => () => {},
      queueEdit: (panel, id, text) => new Promise(resolve => requests.push({ panel, id, text, resolve })),
    },
    workspace: {
      onState(listener) {
        workspaceListeners.add(listener);
        return () => workspaceListeners.delete(listener);
      },
    },
  };
  const document = Object.assign(new EventTarget(), {
    activeElement: null, // Clicking outside of the non-form input blurs it.
    body: { append: node => markers.add(node) },
    createElement() {
      return { setAttribute(name, value) { this[name] = value; }, remove() { markers.delete(this); } };
    },
    querySelector(selector) {
      assert.equal(selector, '[data-ensoul-refresh-draft="true"]');
      return [...markers, ...nodes(tree).map(node => node.props)]
        .find(node => node['data-ensoul-refresh-draft'] === 'true') || null;
    },
  });
  let reloads = 0;
  const window = Object.assign(new EventTarget(), { location: { reload: () => reloads++ } });
  class Element {}
  const clock = { Date: { now: () => 1000 } };
  const globals = {
    ...clock, document, window, Element, HTMLElement: Element, HTMLInputElement: Element,
    HTMLTextAreaElement: Element, HTMLSelectElement: Element, HTMLFormElement: Element,
  };
  const copy = [];
  const navigator = writeClipboard === null ? {} : { clipboard: { writeText(value) {
    copy.push(value);
    return writeClipboard(value);
  } } };
  const clipboard = loadTs('src/renderer/ui/clipboard.ts', {}, { navigator });
  const { Outbox } = loadTs(OUTBOX, {
    react, './format': { fmtTime: String }, '../../core/api': { api },
    '../../core/i18n': { t: value => value },
    '../../core/useWorkspace': { useWorkspace: () => ws, workspaceNow: () => ws },
    './outboxEdit': { submitQueueEdit, errText },
    './imeKeys': loadTs('src/renderer/panel/chat/imeKeys.ts', {}, clock),
    '../../ui/clipboard': clipboard,
  }, { ...globals, navigator });
  loadTs('src/renderer/core/lazy-chunk.ts', { react }, globals).installChunkGuard();

  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(nodes);
    return node?.props ? [node, ...nodes(node.children)] : [];
  }
  function render() {
    do {
      dirty = false;
      cursor = 0;
      effects = [];
      tree = Outbox({ panelId, queue, busy: true });
      for (const effect of effects) effect();
    } while (dirty);
  }
  const row = id => nodes(tree).find(node => node.props.key === id && node.props.className?.startsWith('outbox-row'));
  const input = id => nodes(row(id)).find(node => node.type === 'input');
  const button = (id, title) => nodes(row(id)).find(node => node.type === 'button' && node.props.title === title);
  const click = (id, title) => { button(id, title).props.onClick(); render(); };
  const keyEvent = (field, key) => ({ key, currentTarget: field.props, nativeEvent: {}, preventDefault() {} });
  const orphanCards = () => nodes(tree).filter(node => node.props.className === 'outbox-orphan');
  const orphanButton = (text, title) => {
    const entry = orphanCards().find(node => nodes(node).some(child => child.props.title === text));
    return nodes(entry).find(node => node.type === 'button' && node.children.includes(title));
  };
  const orphanAction = (text, title) => { orphanButton(text, title).props.onClick(); render(); };
  const changeWorkspace = next => {
    ws = next;
    for (const listener of workspaceListeners) listener(ws);
    if (tree) render();
  };
  render();
  return {
    requests, input, click, copy, keyEvent,
    edit(id) { if (!input(id)) click(id, '改这句'); },
    key(id, key) { const field = input(id); field.props.onKeyDown(keyEvent(field, key)); render(); },
    text(id, value) { input(id).props.onChange({ target: { value } }); render(); },
    composition(id, type, value) {
      input(id).props[type === 'start' ? 'onCompositionStart' : 'onCompositionEnd']({ currentTarget: { value } });
      render();
    },
    setQueue(ids) {
      queue = rows.filter(row => ids.includes(row.id));
      changeWorkspace({ ...ws, panels: { [panelId]: { ...ws.panels[panelId], outbox: queue } } });
    },
    async reply(index, result) {
      requests[index].resolve(result);
      await new Promise(resolve => setImmediate(resolve));
      if (slots.length) render();
    },
    orphans: () => nodes(tree).filter(node => node.props.className === 'outbox-orphan-text').map(node => node.props.title),
    orphanAction, orphanButton,
    async flush() { await new Promise(setImmediate); render(); },
    unmount() {
      for (const slot of slots) slot?.cleanup?.();
      slots = [];
      tree = null;
    },
    mount: render,
    switchRoot: workspace => changeWorkspace({ ...ws, workspace }),
    closePanel: () => changeWorkspace({ ...ws, panels: {} }),
    reopenPanel: () => changeWorkspace({ ...ws, panels: { [panelId]: { createdAt: 2, outbox: queue } } }),
    requestRefresh: () => window.__ensoulRequestRefresh(),
    reloads: () => reloads,
  };
}

test('Outbox blocks automatic refresh after a non-form edit loses focus until Escape cancels it', () => {
  const view = outboxFixture();
  view.edit('a');
  view.text('a', '失焦后还没存的文字');
  assert.equal(view.requestRefresh(), 'editing');
  assert.equal(view.reloads(), 0);
  view.key('a', 'Escape');
  assert.equal(view.input('a'), undefined);
  assert.equal(view.requestRefresh(), 'reloading');
  assert.equal(view.reloads(), 1);
});

test('Outbox protects a save in flight until it gets a successful reply', async () => {
  const view = outboxFixture();
  view.edit('a');
  view.key('a', 'Enter');
  assert.equal(view.requests.length, 1);
  assert.equal(view.input('a').props.readOnly, true);
  assert.equal(view.requestRefresh(), 'editing');
  view.unmount();
  await view.reply(0, { ok: true });
  view.mount();
  assert.equal(view.input('a'), undefined);
  assert.equal(view.requestRefresh(), 'reloading');
});

test('switching rows retains both drafts and an earlier reply closes only its own row', async () => {
  const view = outboxFixture();
  view.edit('a');
  view.text('a', '改写 A');
  view.edit('b');
  view.text('b', '改写 B');
  view.edit('a');
  assert.equal(view.input('a').props.value, '改写 A');
  const field = view.input('a');
  field.props.onKeyDown(view.keyEvent(field, 'Enter'));
  field.props.onKeyDown(view.keyEvent(field, 'Enter'));
  view.edit('b');
  assert.equal(view.input('b').props.value, '改写 B');
  view.click('b', '保存（回车）');
  assert.deepEqual(view.requests.map(({ panel, id, text }) => [panel, id, text]), [
    ['test-panel', 'a', '改写 A'], ['test-panel', 'b', '改写 B'],
  ]);
  view.key('b', 'Escape');
  assert.equal(view.input('b').props.readOnly, true);
  await view.reply(0, { ok: true });
  assert.equal(view.input('a'), undefined);
  assert.equal(view.input('b').props.value, '改写 B');
  await view.reply(1, { ok: false, error: '暂未保存' });
  assert.equal(view.input('b').props.value, '改写 B');
  assert.equal(view.requestRefresh(), 'editing');
  view.click('b', '取消（Esc）');
  assert.equal(view.input('b'), undefined);
  assert.equal(view.requestRefresh(), 'reloading');
});

test('IME confirmation stays with the edited row and commits its final text only on intentional Enter', async () => {
  const view = outboxFixture();
  view.edit('a');
  view.edit('b');
  view.composition('a', 'start');
  view.text('a', 'pinyin');
  view.key('a', 'Enter');
  view.key('a', 'Escape');
  assert.equal(view.requests.length, 0);
  assert.equal(view.input('a').props.value, 'pinyin');
  view.composition('a', 'end', '完整文字');
  view.key('a', 'Enter');
  assert.equal(view.requests.length, 0);
  view.key('b', 'Enter');
  view.key('a', 'Enter');
  assert.deepEqual(view.requests.map(({ id, text }) => [id, text]), [['b', '原文 B'], ['a', '完整文字']]);
  await view.reply(0, { ok: true });
  await view.reply(1, { ok: true });
});

test('even while unmounted, departures from the queue keep each edited row recoverable', async () => {
  const view = outboxFixture();
  view.edit('a');
  view.text('a', '已离队的 A');
  view.click('a', '保存（回车）');
  view.edit('b');
  view.text('b', '已离队的 B');
  view.unmount();
  view.setQueue([]);
  await view.reply(0, { ok: false, error: '已发送' });
  view.mount();
  assert.deepEqual(view.orphans().sort(), ['已离队的 A', '已离队的 B']);
  assert.equal(view.requestRefresh(), 'editing');
  view.orphanAction('已离队的 A', '复制改写文本');
  assert.deepEqual(view.copy, ['已离队的 A']);
  view.orphanAction('已离队的 A', '知道了');
  assert.deepEqual(view.orphans(), ['已离队的 B']);
  assert.equal(view.requestRefresh(), 'editing');
  view.orphanAction('已离队的 B', '知道了');
  assert.equal(view.requestRefresh(), 'reloading');
});

test('recoverable copy shows unavailable and rejected writes, and a retry keeps the original text', async () => {
  const text = '  尚未发送的改写  ';
  let attempts = 0;
  const write = async () => { if (++attempts === 1) throw new Error('denied'); };
  for (const writeClipboard of [null, write]) {
    const view = outboxFixture({ writeClipboard });
    view.edit('a');
    view.text('a', text);
    view.setQueue(['b']);
    view.orphanAction(text, '复制改写文本');
    await view.flush();
    assert.ok(view.orphanButton(text, '复制失败，可重试'));
    assert.deepEqual(view.orphans(), [text]);
    if (!writeClipboard) continue;

    view.orphanAction(text, '复制失败，可重试');
    await view.flush();
    assert.ok(view.orphanButton(text, '已复制'));
    assert.deepEqual(view.copy, [text, text]);
  }
});

test('an earlier recovery copy cannot override a newer copy or a recreated card', async () => {
  const pending = [];
  const view = outboxFixture({ writeClipboard: () => new Promise(resolve => pending.push(resolve)) });
  const text = '  要复制的原文  ';
  view.edit('a');
  view.text('a', text);
  view.setQueue(['b']);
  view.orphanAction(text, '复制改写文本');
  view.orphanAction(text, '复制改写文本');
  assert.deepEqual(view.copy, [text, text]);

  pending[0]();
  await view.flush();
  assert.ok(view.orphanButton(text, '复制改写文本'), 'a pending newer request has no success receipt yet');
  pending[1]();
  await view.flush();
  assert.ok(view.orphanButton(text, '已复制'));

  view.orphanAction(text, '已复制');
  view.orphanAction(text, '知道了');
  view.setQueue(['a', 'b']);
  view.edit('a');
  view.text('a', text);
  view.setQueue(['b']);
  pending[2]();
  await view.flush();
  assert.ok(view.orphanButton(text, '复制改写文本'));
});

test('tab and question-card remounts recover the text from the same window and workspace', () => {
  const view = outboxFixture();
  view.edit('a');
  view.text('a', '与上次相同的草稿');
  view.unmount();
  assert.equal(view.requestRefresh(), 'editing');
  view.mount();
  assert.equal(view.input('a').props.value, '与上次相同的草稿');
  view.unmount();
  view.mount();
  assert.equal(view.input('a').props.value, '与上次相同的草稿');
  view.key('a', 'Escape');
  view.unmount();
  assert.equal(view.requestRefresh(), 'reloading');
});

test('foreign workspace drafts do not hold refresh, and closed panels do not restore an older instance', async () => {
  const view = outboxFixture();
  view.edit('a');
  view.text('a', '不留给其他会话');
  view.key('a', 'Enter');
  view.switchRoot('project-b');
  assert.equal(view.input('a'), undefined);
  assert.equal(view.requestRefresh(), 'reloading');
  view.switchRoot('project-a');
  assert.equal(view.input('a').props.value, '不留给其他会话');
  assert.equal(view.requestRefresh(), 'editing');
  view.unmount();
  view.closePanel();
  await view.reply(0, { ok: false, error: '迟到的回执' });
  view.reopenPanel();
  view.mount();
  assert.equal(view.input('a'), undefined);
  assert.equal(view.requestRefresh(), 'reloading');
});
