'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function load(name, globals = {}) {
  const filename = path.resolve(__dirname, '../src/renderer/panel/chat', name);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React, esModuleInterop: true,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, ...globals }, { filename });
  return exports;
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  if (!node?.props) return;
  return predicate(node) ? node : find(node.props.children, predicate);
}

function fixture(edit = async () => ({ ok: true }), resend) {
  let now = 100;
  let workspace = 'D:/project-a';
  let slots = [];
  const focused = [];
  const refreshMarkers = new Set();
  const document = {
    body: { append(element) { refreshMarkers.add(element); } },
    createElement() {
      return {
        setAttribute(name, value) { this[name] = value; },
        remove() { refreshMarkers.delete(this); },
      };
    },
  };
  let cursor = 0;
  const calls = [];
  const resent = [];
  const react = {
    Fragment: Symbol(),
    memo: component => component,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useMemo: make => make(),
    useCallback: callback => callback,
    useSyncExternalStore(subscribe, snapshot) {
      const index = cursor++;
      const current = slots[index];
      if (current?.subscribe !== subscribe) {
        current?.unsubscribe();
        slots[index] = { subscribe, unsubscribe: subscribe(() => {}) };
      }
      return snapshot();
    },
    useRef: current => slots[cursor++] ??= { current },
    useState(value) {
      const slot = cursor++;
      slots[slot] ??= { value };
      return [slots[slot].value, next => { slots[slot].value = next; }];
    },
  };
  const clock = class extends Date { static now() { return now; } };
  const t = text => text;
  let receiveWorkspace;
  let workspaceListeners = 0;
  const api = { workspace: { onState(handler) { receiveWorkspace = handler; } } };
  const workspaceStore = load('../../core/useWorkspace.ts', {
    require: name => name === './api' ? { api } : react,
  });
  workspaceStore.workspaceNow();
  receiveWorkspace({ workspace, panels: { chat: { createdAt: 1, chat: [{ id: 'one' }] } } });
  const workspaceModules = {
    ...workspaceStore,
    useWorkspace: () => null,
    subscribeWorkspace(notify) {
      const stop = workspaceStore.subscribeWorkspace(notify);
      workspaceListeners++;
      return () => { workspaceListeners--; stop(); };
    },
  };
  const modules = {
    react,
    './imeKeys': load('imeKeys.ts', { Date: clock }),
    './message-edit-drafts': load('message-edit-drafts.ts', {
      require: name => name === 'react' ? react : workspaceModules, document,
    }),
    './display-mentions': { stripDisplayedMentionTags: text => text },
    '../../ui/markdown': { renderMarkdown: text => text },
    '../../ui/file-open': { useWorkspaceRoot: () => workspace },
    '../../core/useWorkspace': workspaceModules,
    '../../core/i18n': { useLang: () => ({ t }) },
  };
  const { Message } = load('Message.tsx', { require: name => modules[name] ?? {}, Date: clock, document });
  const props = {
    id: 'one', at: now, panel: { id: 'chat', createdAt: 1 }, role: 'user', content: '已发出的消息',
    onEditUserMsg(id, text) {
      calls.push([id, text]);
      return edit(id, text);
    },
    onResendUserMsg(id, text) { resent.push([id, text]); return resend?.(id, text); },
  };
  const render = () => {
    cursor = 0;
    return Message(props);
  };
  const input = () => find(render(), node => node.type === 'textarea')?.props;
  const button = title => find(render(), node => node.type === 'button' && node.props.title === title)?.props;
  return {
    input, button, calls, resent, focused,
    publish(panels, root = workspace) { receiveWorkspace({ workspace: root, panels }); },
    workspaceListeners: () => workspaceListeners,
    attachInput() {
      const field = input();
      const element = { focus(options) { focused.push(options); } };
      if (field?.autoFocus) element.focus();
      field?.ref?.(element);
    },
    unmount() {
      for (const slot of slots) slot?.unsubscribe?.();
      slots = [];
    },
    mount(scope = {}) {
      slots = [];
      workspace = scope.workspace ?? 'D:/project-a';
      props.panel = { id: scope.panelId ?? 'chat', createdAt: scope.createdAt ?? 1, privacy: scope.privacy };
      props.id = scope.msgId ?? 'one';
    },
    edit() { button('编辑').onClick(); },
    change(value) { input().onChange({ target: { value } }); },
    composeStart() { input().onCompositionStart?.(); },
    composeEnd(value) { input().onCompositionEnd?.({ currentTarget: { value } }); },
    key(key, extra = {}) {
      const event = { key, prevented: false, preventDefault() { this.prevented = true; }, ...extra };
      input().onKeyDown(event);
      return event.prevented;
    },
    advance(ms) { now += ms; },
    error: () => find(render(), node => node.props.role === 'alert')?.props.children.join(''),
    refreshDraft() {
      return [...refreshMarkers].find(element => element['data-ensoul-refresh-draft'] === 'true')?.['data-ensoul-refresh-draft'];
    },
  };
}

test('中文选词期间按 Esc 只交给输入法，已输入的两行编辑正文仍可继续改', () => {
  const row = fixture();
  row.edit();
  row.change('先改好的第一行\n等待输入');
  row.composeStart();
  assert.equal(row.key('Escape', { nativeEvent: { isComposing: true } }), false);
  assert.equal(row.input()?.value, '先改好的第一行\n等待输入');
  row.composeEnd('先改好的第一行\n等待输入');
  row.advance(51);
  assert.equal(row.key('Escape'), true);
  assert.equal(row.input(), undefined);
  assert.deepEqual(row.calls, []);
});

test('键码 229 和组合刚结束的同拍 Escape 都不丢掉编辑', () => {
  const row = fixture();
  row.edit();
  row.change('已写下的新正文');
  assert.equal(row.key('Escape', { keyCode: 229, nativeEvent: { isComposing: false } }), false);
  row.composeStart();
  row.composeEnd('已写下的新正文');
  assert.equal(row.key('Escape', { nativeEvent: { isComposing: false } }), false);
  assert.equal(row.input()?.value, '已写下的新正文');
  assert.equal(row.key('Escape'), true);
  assert.equal(row.input(), undefined);
});

test('中文确认键不会保存，随后明确按 Ctrl/Meta+Enter 才提交完整更新', async () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const row = fixture();
    row.edit();
    row.change('改好的正文\nni');
    row.composeStart();
    assert.equal(row.key('Enter', { [modifier]: true, nativeEvent: { isComposing: false } }), false);
    row.composeEnd('改好的正文\n你');
    assert.equal(row.key('Enter', { [modifier]: true, nativeEvent: { isComposing: false } }), false);
    assert.deepEqual(row.calls, []);
    assert.equal(row.key('Enter'), false, '普通回车交给 textarea 换行');
    assert.equal(row.key('Enter', { [modifier]: true }), true);
    await new Promise(setImmediate);
    assert.deepEqual(row.calls, [['one', '改好的正文\n你']]);
    assert.equal(row.input(), undefined);
    assert.deepEqual(row.resent, []);
  }
});

test('保存并重发失败仍保留编辑内容，只有保存成功才发起重发', async () => {
  let canSave = false;
  const row = fixture(async () => canSave ? { ok: true } : { ok: false, error: '暂时保存失败' });
  row.edit();
  row.change('重新编辑过的正文');
  row.button('保存并重新发送此消息').onClick();
  await new Promise(setImmediate);
  assert.equal(row.input()?.value, '重新编辑过的正文');
  assert.equal(row.error(), '暂时保存失败');
  assert.deepEqual(row.resent, []);
  canSave = true;
  row.button('保存并重新发送此消息').onClick();
  await new Promise(setImmediate);
  assert.equal(row.input(), undefined);
  assert.deepEqual(row.resent, [['one', '重新编辑过的正文']]);
});

test('空白历史消息不可保存或重发，并保留对话中的原消息', () => {
  const row = fixture();
  row.edit();
  row.change(' \t\n ');
  assert.equal(row.button('保存修改 (Ctrl+Enter)').disabled, true);
  assert.equal(row.button('保存并重新发送此消息').disabled, true);
  row.key('Enter', { ctrlKey: true });
  assert.deepEqual(row.calls, []);
  row.button('取消修改 (Esc)').onClick();
  assert.equal(row.input(), undefined);
  row.edit();
  assert.equal(row.input().value, '已发出的消息');
});

test('同一个渲染里的保存与重发点击只提交一次', async () => {
  let settle;
  const receipt = new Promise(resolve => { settle = resolve; });
  const row = fixture(() => receipt);
  row.edit();
  row.change('等候保存的文字');
  const save = row.button('保存修改 (Ctrl+Enter)');
  const resend = row.button('保存并重新发送此消息');
  save.onClick();
  resend.onClick();
  assert.deepEqual(row.calls, [['one', '等候保存的文字']]);
  assert.equal(row.input().readOnly, true);
  assert.equal(row.button('取消修改 (Esc)').disabled, true);
  settle({ ok: true });
  await new Promise(setImmediate);
  assert.equal(row.input(), undefined);
  assert.deepEqual(row.resent, []);
});

test('保存回执未到达或正文还有改动时，自动刷新标记继续存在', async () => {
  let settle;
  const receipt = new Promise(resolve => { settle = resolve; });
  const row = fixture(() => receipt);
  row.edit();
  assert.equal(row.refreshDraft(), undefined);
  row.button('保存修改 (Ctrl+Enter)').onClick();
  assert.equal(row.refreshDraft(), 'true');
  settle({ ok: false, error: '暂时没有保存' });
  await new Promise(setImmediate);
  assert.equal(row.refreshDraft(), undefined);
  row.change('仍有更改');
  assert.equal(row.refreshDraft(), 'true');
  row.button('取消修改 (Esc)').onClick();
  assert.equal(row.refreshDraft(), undefined);
});

test('输入法仍在确认候选时，保存按钮不能提交临时拼音', async () => {
  const row = fixture();
  row.edit();
  row.composeStart();
  row.change('ni');
  row.button('保存修改 (Ctrl+Enter)').onClick();
  assert.deepEqual(row.calls, []);
  row.composeEnd('你');
  row.button('保存修改 (Ctrl+Enter)').onClick();
  await new Promise(setImmediate);
  assert.deepEqual(row.calls, [['one', '你']]);
  assert.equal(row.input(), undefined);
});

test('编辑器说明重发会一起保存，等待回执时能看到保存进度', async () => {
  let finish;
  const row = fixture(() => new Promise(resolve => { finish = resolve; }));
  row.edit();
  assert.equal(row.input()['aria-label'], '编辑消息');
  const resend = row.button('保存并重新发送此消息');
  assert.equal(resend.children.join(''), '保存并重发');
  resend.onClick();
  assert.equal(row.button('保存修改 (Ctrl+Enter)').children.join(''), '正在保存…');
  finish({ ok: true });
  await new Promise(setImmediate);
  assert.equal(row.resent.length, 1);
});

test('滚回原消息后恢复未保存的正文，只有主动开启编辑才聚焦', () => {
  const row = fixture();
  row.edit();
  row.attachInput();
  assert.equal(row.focused.length, 1);
  row.change('还没保存\n第二行');
  row.unmount();
  row.mount();
  assert.equal(row.input()?.value, '还没保存\n第二行');
  row.attachInput();
  assert.equal(row.focused.length, 1);
  row.button('取消修改 (Esc)').onClick();
  row.unmount();
  row.mount();
  assert.equal(row.input(), undefined);
  row.edit();
  assert.equal(row.input().value, '已发出的消息');
});

test('点保存并重发后切走，回来能区分「已经保存」和「还没重发」，也能就地重试', async () => {
  for (const scope of [{ panelId: 'other' }, { workspace: 'D:/other' }]) {
    let settle, available = false;
    const row = fixture(() => new Promise(resolve => { settle = resolve; }), () => available);
    row.edit();
    row.change('保存并重试的内容');
    row.button('保存并重新发送此消息').onClick();
    row.unmount();
    row.mount(scope);
    if (scope.workspace) row.publish({}, scope.workspace);
    settle({ ok: true });
    await new Promise(setImmediate);
    assert.equal(row.input(), undefined);
    assert.equal(row.resent.length, scope.workspace ? 0 : 1);
    row.unmount();
    row.mount();
    if (scope.workspace) row.publish({ chat: { id: 'chat', createdAt: 1, chat: [{ id: 'one' }] } });
    assert.equal(row.input()?.value, '保存并重试的内容');
    assert.match(row.error(), /修改已保存，消息未重发/);
    assert.equal(row.refreshDraft(), undefined);
    available = true;
    row.button('保存并重新发送此消息').onClick();
    settle({ ok: true });
    await new Promise(setImmediate);
    assert.equal(row.input(), undefined);
  }
});

test('另一个工作区、面板实例或消息不会读到当前无痕消息的草稿', () => {
  const row = fixture();
  row.mount({ privacy: true });
  row.edit();
  row.change('只在当前窗口的内容');
  for (const scope of [
    { workspace: 'D:/project-b' }, { panelId: 'other' }, { createdAt: 2 }, { msgId: 'two' },
  ]) {
    row.unmount();
    row.mount(scope);
    assert.equal(row.input(), undefined);
  }
  row.unmount();
  row.mount({ privacy: true });
  assert.equal(row.input()?.value, '只在当前窗口的内容');
});

test('切换标签超过了保存等待期，回到原消息可继续处理失败，成功后恢复普通消息', async () => {
  const replies = [];
  const row = fixture(() => new Promise(resolve => replies.push(resolve)));
  row.edit();
  row.change('有待重试的内容');
  row.button('保存修改 (Ctrl+Enter)').onClick();
  row.unmount();
  assert.equal(row.refreshDraft(), 'true');
  row.mount();
  assert.equal(row.input()?.readOnly, true);
  row.unmount();
  row.mount({ panelId: 'other' });
  row.edit();
  row.change('另一标签的正文');
  replies[0]({ ok: false, error: '请重试保存' });
  await new Promise(setImmediate);
  assert.equal(row.input()?.value, '另一标签的正文');
  assert.equal(row.error(), undefined);
  row.unmount();
  row.mount();
  assert.equal(row.input()?.value, '有待重试的内容');
  assert.equal(row.error(), '请重试保存');
  row.button('保存修改 (Ctrl+Enter)').onClick();
  row.unmount();
  replies[1]({ ok: true });
  await new Promise(setImmediate);
  row.mount();
  assert.equal(row.input(), undefined);
  row.unmount();
  row.mount({ panelId: 'other' });
  assert.equal(row.input()?.value, '另一标签的正文');
  row.button('取消修改 (Esc)').onClick();
  assert.equal(row.refreshDraft(), undefined);
});

test('快照确认面板关闭、换代或清空后，释放未挂载草稿的刷新保护', () => {
  for (const panels of [
    {},
    { chat: { createdAt: 2, summary: { count: 1 } } },
    { chat: { createdAt: 1, summary: { count: 0 } } },
  ]) {
    const row = fixture();
    row.edit();
    row.change('关闭前未保存的编辑');
    row.unmount();
    row.publish({}, 'D:/project-b');
    assert.equal(row.refreshDraft(), 'true', '切换到别的工作区并未关闭原面板');
    row.publish(panels);
    assert.equal(row.refreshDraft(), undefined);
    assert.equal(row.workspaceListeners(), 0);
    row.mount();
    assert.equal(row.input(), undefined);
  }
});

test('骨架缺正文时保留草稿，完整正文确认那条消息已删除后释放', () => {
  const row = fixture();
  row.edit();
  row.change('那一条的草稿');
  row.unmount();
  row.publish({ chat: { createdAt: 1, summary: { count: 2 } } });
  row.publish({ chat: { createdAt: 1, summary: { count: 2 }, chat: [] } });
  row.mount();
  assert.equal(row.input()?.value, '那一条的草稿');
  row.unmount();
  row.publish({ chat: { createdAt: 1, summary: { count: 2 }, chat: [
    { id: 'surviving-1' }, { id: 'surviving-2' },
  ] } });
  assert.equal(row.refreshDraft(), undefined);
  row.mount();
  assert.equal(row.input(), undefined);
});

test('迟到的保存失败不会重建已删除消息的草稿', async () => {
  let finish;
  const row = fixture(() => new Promise(resolve => { finish = resolve; }));
  assert.equal(row.workspaceListeners(), 0);
  row.edit();
  row.change('等待结果');
  row.button('保存修改 (Ctrl+Enter)').onClick();
  row.unmount();
  row.publish({ chat: { createdAt: 1, chat: [{ id: 'a-new-message' }] } });
  assert.equal(row.refreshDraft(), undefined);
  finish({ ok: false, error: '旧消息已不存在' });
  await new Promise(setImmediate);
  assert.equal(row.refreshDraft(), undefined);
  assert.equal(row.workspaceListeners(), 0);
  row.mount();
  assert.equal(row.input(), undefined);
  assert.equal(row.error(), undefined);
});
