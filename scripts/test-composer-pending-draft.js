'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { createComposerDraftFixture } = require('./composer-draft-fixture.cjs');

function moduleSource(name) {
  const filename = path.join(__dirname, '../src/renderer/panel/chat', name);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true,
    },
    fileName: filename,
  }).outputText;
  return (globals) => {
    const exports = {};
    vm.runInNewContext(source, { exports, ...globals }, { filename });
    return exports;
  };
}

const loadComposer = moduleSource('Composer.tsx');
const loadFileRefPicker = moduleSource('../FileRefPicker.tsx');
const loadDrafts = moduleSource('drafts.ts');
const loadAttachGate = moduleSource('attach-gate.ts');
const draftSync = moduleSource('draftSync.ts')();
const imeKeys = moduleSource('imeKeys.ts')();
const mentionTrigger = moduleSource('mention-trigger.ts')();
const flush = () => new Promise(setImmediate);

function elementIn(tree, match) {
  if (Array.isArray(tree)) return tree.map(child => elementIn(child, match)).find(Boolean);
  if (!tree?.props) return;
  return match(tree) ? tree : elementIn(tree.props.children, match);
}

// True Composer handlers and effects with separate event, IPC and render turns.
function fixture(initial, {
  busy = false, quotesUnavailable = false, sendTextOnly, quotes = [], initialShots = [],
  submit = () => Promise.resolve({ ok: true }),
} = {}) {
  const composerSlots = [];
  const pickerSlots = [];
  let slots = composerSlots;
  let index;
  let changed;
  let layout;
  let passive;
  const effect = (queue, callback, deps) => {
    const effectSlots = slots;
    const slot = index++;
    const previous = effectSlots[slot];
    if (previous && deps && deps.length === previous.deps?.length &&
        deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
    queue.push(() => {
      previous?.cleanup?.();
      effectSlots[slot] = { deps, cleanup: callback() };
    });
  };
  const react = {
    useMemo(make, deps) {
      const address = index++;
      const prev = slots[address];
      if (!prev || !deps.every((item, i) => Object.is(item, prev.deps[i]))) {
        slots[address] = { deps, value: make() };
      }
      return slots[address].value;
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef: current => slots[index++] ??= { current },
    useState(initialValue) {
      const slot = index++;
      const state = slots[slot] ??= { value: typeof initialValue === 'function' ? initialValue() : initialValue, set };
      function set(update) {
        const oldValue = state.value;
        const value = typeof update === 'function' ? update(oldValue) : update;
        state.value = value;
        changed ||= !Object.is(oldValue, value);
      }
      return [state.value, state.set];
    },
    useEffect: (fn, deps) => effect(passive, fn, deps),
    useLayoutEffect: (fn, deps) => effect(layout, fn, deps),
    useSyncExternalStore: (_, read) => read(),
    useId: () => 'fixture-model-dialog',
  };
  const window = new EventTarget();
  const document = {};
  const makeInput = () => ({
    ownerDocument: document, value: '', selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
    focus() {
      if (document.activeElement === this) return;
      document.activeElement = this;
      props.onFocus({ currentTarget: this, target: this });
    },
    setSelectionRange(start, end, direction = 'none') {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    },
  });
  let input = makeInput();
  document.activeElement = input;
  const inputRef = { current: input };
  let tree, props, pickerTree, pickerKey, chooser;
  let workspace = 'D:/fixture';
  const workspaceNow = () => ({ workspace, panels });
  const pickerAnchor = { ownerDocument: document, focus() { document.activeElement = this; } };
  let panel = { id: 'one', kind: 'chat', draft: initial, updatedAt: 50 };
  const panels = { one: panel, two: { id: 'two', kind: 'chat', draft: '另一块会话', updatedAt: 50 } };
  const persisted = new Map();
  const normalSends = [];
  let quoteSyncFailed = quotesUnavailable;
  let resolveSnapshot;
  let draftSaveTimer;
  let nextDraftWrite;
  const noop = () => {};
  const media = {
    status: 'ready', localOnly: true, value: initialShots,
    isReady: () => true, getValue: () => media.value,
    setValue(change) {
      const next = typeof change === 'function' ? change(media.value) : change;
      changed ||= next !== media.value;
      media.value = next;
    },
  };
  const reads = [];
  const attachGate = loadAttachGate();
  class FileReader {
    readAsDataURL(file) { reads.push({ file, reader: this }); }
    abort() { this.onabort?.(); }
  }
  const model = { scope: {}, status: 'loading', applyModel: noop };
  const modules = {
    react,
    'react-dom': {},
    '../../../shared/i18n': { t: text => text },
    '../../../shared/types': { WORK_MODES: [] },
    '../../core/api': { api: {
      mode: 'main', chat: {},
      workspace: {
        get: () => new Promise(resolve => { resolveSnapshot = resolve; }),
        onState() {},
      },
      panel: {
        async patch(id, fields) {
          const pending = nextDraftWrite;
          nextDraftWrite = undefined;
          const updatedAt = pending ? await pending.promise : undefined;
          const previous = persisted.get(id) ?? panels[id];
          const saved = { ...previous, ...fields, updatedAt: updatedAt ?? previous.updatedAt + 1 };
          persisted.set(id, saved);
          return saved;
        },
      },
    } },
    '../../core/useWorkspace': { useWorkspace: () => null, workspaceNow },
    './draftSync': draftSync,
    './imeKeys': imeKeys,
    './mention-trigger': mentionTrigger,
    './submitRestore': moduleSource('submitRestore.ts')(),
    './outboxEdit': moduleSource('outboxEdit.ts')(),
    './useDraftMedia': { useDraftMedia: () => media },
    './useComposerModel': { useComposerModel: () => model },
    './attach-gate': attachGate,
    './annot-drop': { enterAnnotDraft: noop, leaveAnnotDraft: noop, ANNOT_GO: 'annot:go', ANNOT_REQ: 'annot:req' },
    './transfer': { takeDraft: noop },
  };
  const pickerModules = {
    react,
    '../core/api': { api: { fs: { list: async () => [] } } },
    '../core/fs-list': { fileListError: () => null },
    '../core/i18n': { t: text => text },
    '../core/useWorkspace': { useWorkspace: workspaceNow, workspaceNow },
    '../ui/popover': { AnchoredPopover() {} },
  };
  const { FileRefPicker } = loadFileRefPicker({ document, require: name => pickerModules[name] ?? {} });
  modules['../FileRefPicker'] = { FileRefPicker };
  modules['./drafts'] = loadDrafts({ require: name => modules[name] ?? {} });
  const { Composer } = loadComposer({
    window, document, FileReader,
    setTimeout(callback, delay) {
      if (delay === 1500) draftSaveTimer = callback;
      return callback;
    },
    clearTimeout(callback) {
      if (draftSaveTimer === callback) draftSaveTimer = undefined;
    },
    require: name => modules[name] ?? {},
  });
  const plusIn = () => elementIn(tree, node => node.type === 'button' && node.props.children.includes('＋'));
  function clearPicker() {
    for (const slot of pickerSlots) slot.cleanup?.();
    pickerSlots.length = 0;
    pickerTree = undefined;
    pickerKey = undefined;
    chooser = undefined;
  }
  function renderPicker() {
    const picker = elementIn(tree, node => node.type === FileRefPicker);
    if (!picker) return clearPicker();
    const workspacePicker = FileRefPicker(picker.props);
    if (workspacePicker.props.key !== pickerKey) {
      clearPicker();
      pickerKey = workspacePicker.props.key;
    }
    slots = pickerSlots;
    index = 0;
    pickerTree = workspacePicker.type(workspacePicker.props);
    slots = composerSlots;
    const fileInput = elementIn(pickerTree, node => node.type === 'input' && node.props.type === 'file');
    if (!fileInput) return;
    if (!chooser) {
      let value = '';
      chooser = {
        files: [], opened: 0,
        get value() { return value; },
        set value(next) {
          value = next;
          if (!next) this.files = [];
        },
        click() { this.opened += 1; },
      };
    }
    const ref = fileInput.props.ref;
    if (typeof ref === 'function') ref(chooser);
    else if (ref) ref.current = chooser;
  }
  function commit() {
    let renders = 0;
    do {
      assert.ok(renders++ < 20, 'render should settle');
      index = 0;
      changed = false;
      layout = [];
      passive = [];
      tree = Composer({
        panel, hostKey: 'main', queue: [], inputRef, busy, quotes, sendTextOnly,
        quotesReady: !quoteSyncFailed, quotesUnavailable: quoteSyncFailed, getQuotesNow: () => quotes,
        send(...args) { normalSends.push(args); return submit('发送', ...args); },
        queueUp(...args) { return submit('排队', ...args); },
        steerNow(...args) { return submit('插话', ...args); },
      });
      const plusRef = plusIn()?.props.ref;
      if (plusRef) plusRef.current = pickerAnchor;
      renderPicker();
      props = elementIn(tree, node => node.type === 'textarea').props;
      const value = draftSync.draftTextareaValue(props.value);
      if (value !== input.value) {
        input.value = value;
        input.setSelectionRange(input.value.length, input.value.length);
      }
      for (const run of layout) run();
      for (const run of passive) run();
    } while (changed);
  }
  const event = () => ({ currentTarget: input, target: input });
  function type(text) {
    const { value, selectionStart, selectionEnd } = input;
    input.value = value.slice(0, selectionStart) + text + value.slice(selectionEnd);
    input.setSelectionRange(selectionStart + text.length, selectionStart + text.length);
    props.onChange(event());
  }
  commit();
  return {
    get input() { return input; },
    saved: id => persisted.get(id),
    holdNextDraftWrite() {
      nextDraftWrite = pendingSend();
      return nextDraftWrite.complete;
    },
    runDraftSave() {
      const callback = draftSaveTimer;
      draftSaveTimer = undefined;
      assert.ok(callback, 'draft autosave should be scheduled');
      callback();
    },
    broadcastPanel(fields) {
      panel = { ...(persisted.get(panel.id) ?? panel), ...fields };
      persisted.set(panel.id, panel);
      panels[panel.id] = panel;
      commit();
    },
    commit,
    focus() {
      document.activeElement = input;
      props.onFocus(event());
    },
    focusToolbar() {
      document.activeElement = { tagName: 'BUTTON' };
      props.onBlur(event());
      return document.activeElement;
    },
    switchTo(id) {
      // DockTree's PanelSurface is keyed by the active panel ID. The tab owns focus until the user returns to the textbox.
      document.activeElement = {};
      props.onBlur?.(event());
      for (const slot of slots) slot.cleanup?.();
      slots.length = 0;
      clearPicker();
      panel = panels[id];
      input = makeInput();
      inputRef.current = input;
      commit();
    },
    select(start, end, direction) {
      input.setSelectionRange(start, end, direction);
      props.onSelect(event());
    },
    async remoteDraft(text) {
      panel = { ...panel, draft: text };
      panels[panel.id] = panel;
      commit();
      assert.equal(typeof resolveSnapshot, 'function', 'same-millisecond draft is confirmed through workspace state');
      resolveSnapshot({ panels: { [panel.id]: panel } });
      await flush();
    },
    type, normalSends,
    parkedDraft: () => modules['./drafts'].readFailedSubmit(panel.id)?.draft,
    textOnly() {
      return elementIn(tree, node => node.type === 'button' && node.props.children?.includes('仅发送文字'))?.props;
    },
    sendWarning() {
      return elementIn(tree, node => node.props.className === 'composer-send-err')?.props.children.join('');
    },
    normalEnter(options = {}) {
      const key = { ...event(), key: 'Enter', ...options, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      props.onKeyDown(key);
      return key.defaultPrevented;
    },
    recoverQuoteSync() { quoteSyncFailed = false; commit(); },
    paste(clipboardData) {
      const paste = { ...event(), clipboardData, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      props.onPaste(paste);
      // Simulate the host's normal textarea action. The Composer never supplies the replacement text here.
      const text = clipboardData.getData('text/plain');
      if (!paste.defaultPrevented && text) type(text);
      commit();
      return paste.defaultPrevented;
    },
    openImagePicker() {
      const plus = plusIn();
      assert.ok(plus, 'Composer exposes the ＋ button');
      document.activeElement = pickerAnchor;
      props.onBlur(event());
      plus.props.onClick({ currentTarget: pickerAnchor, detail: 1 });
      commit();
      const picker = this.chooseImages();
      assert.equal(plus.props.title, '添加图片或引用文件');
      assert.equal(plus.props['aria-label'], '添加图片或引用文件');
      return picker;
    },
    chooseImages() {
      const choice = elementIn(pickerTree, node => node.type === 'button' && node.props.children.includes('从电脑添加图片…'));
      assert.ok(choice, 'the ＋ menu offers 从电脑添加图片…');
      const input = elementIn(pickerTree, node => node.type === 'input' && node.props.type === 'file');
      assert.equal(input?.props.accept, 'image/*');
      assert.equal(input.props.multiple, true);
      assert.equal(input.props.hidden, true);
      const nativeInput = chooser;
      const opened = nativeInput.opened;
      document.activeElement = { tagName: 'BUTTON' };
      choice.props.onClick({});
      assert.equal(nativeInput.opened, opened + 1, 'menu action opens the native input');
      const nativeEvent = { currentTarget: nativeInput, target: nativeInput };
      return {
        cancel() {
          input.props.onCancel?.(nativeEvent);
          commit();
        },
        change(files) {
          nativeInput.value = files[0]?.name ?? '';
          nativeInput.files = { ...files, length: files.length };
          input.props.onChange(nativeEvent);
          assert.equal(nativeInput.value, '');
          commit();
        },
      };
    },
    publishWorkspace(path) { workspace = path; },
    reads,
    reading: () => attachGate.readsNow(panel.id),
    shots: () => Array.from(media.value),
    attachWarning: () => elementIn(tree, node => node.props.className === 'composer-send-err is-attach')?.props.children.join(''),
    compositionStart() { props.onCompositionStart(event()); },
    compositionEnd() { props.onCompositionEnd(event()); },
  };
}

test('远端草稿排队更新时重新选择文字，随后输入只替换最新选区', async () => {
  const host = fixture('左边 中间 右边');
  host.select(3, 5, 'backward');
  host.commit();
  await host.remoteDraft('开头 左边 中间 右边');
  assert.equal(host.input.value, '左边 中间 右边', '核验已完成，新的受控值尚未提交');
  host.select(6, 8, 'backward');
  host.commit();

  host.type('好');
  host.commit();
  assert.equal(host.input.value, '开头 左边 中间 好');
});

test('临时去工具栏时也保留正在修改的位置，草稿同步后回到原处继续输入', async () => {
  for (const [start, end, expected] of [[2, 2, '前言\n甲乙新丙丁'], [1, 3, '前言\n甲新丁']]) {
    const host = fixture('甲乙丙丁');
    host.select(start, end, start === end ? 'none' : 'backward');
    host.commit();
    const toolbar = host.focusToolbar();
    await host.remoteDraft('前言\n甲乙丙丁');
    host.commit();
    assert.equal(host.input.ownerDocument.activeElement, toolbar);
    assert.deepEqual([host.input.selectionStart, host.input.selectionEnd], [start + 3, end + 3]);
    host.focus();
    host.type('新');
    host.commit();
    assert.equal(host.input.value, expected);
  }
});

test('远端草稿排队更新时开始组词，保留正在编辑的本地选区和值', async () => {
  const host = fixture('左边 中间 右边');
  host.select(3, 5, 'backward');
  host.commit();
  await host.remoteDraft('开头 左边 中间 右边');
  host.compositionStart();
  host.commit();
  assert.equal(host.input.value, '左边 中间 右边');
  host.type('好');
  host.commit();
  host.compositionEnd();
  host.commit();
  assert.equal(host.input.value, '左边 好 右边');
});

test('取消排队期间的中文组词后，采用已经核验的远端草稿', async () => {
  const host = fixture('左边 中间 右边');
  host.select(3, 5, 'backward');
  host.commit();
  await host.remoteDraft('开头 左边 中间 右边');
  host.compositionStart();
  host.commit();
  host.type('hao');
  host.commit();

  // Chrome 取消组合时恢复进入组合前的正文和选区。
  host.input.value = '左边 中间 右边';
  host.input.setSelectionRange(3, 5, 'backward');
  host.compositionEnd();
  host.commit();
  assert.equal(host.input.value, '开头 左边 中间 右边');
  assert.deepEqual([host.input.selectionStart, host.input.selectionEnd, host.input.selectionDirection],
    [6, 8, 'backward']);
});

test('远端草稿核验后尚未提交时，保留这期间输入的内容', async () => {
  const host = fixture('左边 中间 右边');
  await host.remoteDraft('开头 左边 中间 右边');
  host.select(6, 8, 'backward');
  host.type('新字');
  host.commit();
  assert.equal(host.input.value, '左边 中间 新字');
});

test('切走再回来后在原反向选区内继续组词，保留全段多行草稿及 tab 焦点', () => {
  const host = fixture('第一行😀\r\n甲旧文字乙\r\n第三行');
  const start = host.input.value.indexOf('旧文字');
  const end = start + '旧文字'.length;
  host.select(start, end, 'backward');
  host.commit();
  host.switchTo('two');
  assert.equal(host.input.value, '另一块会话');
  host.focus();
  host.select(1, 1, 'none');
  host.commit();

  host.switchTo('one');
  const input = host.input;
  assert.notEqual(input.ownerDocument.activeElement, input, '切回标签不强制聚焦草稿');
  assert.equal(input.value, '第一行😀\n甲旧文字乙\n第三行');
  assert.deepEqual([input.selectionStart, input.selectionEnd, input.selectionDirection], [start, end, 'backward']);
  host.focus();
  host.compositionStart();
  host.commit();
  host.type('jiu');
  host.commit();
  input.setSelectionRange(start, start + 3);
  host.type('新');
  host.compositionEnd();
  host.commit();
  assert.equal(input.value, '第一行😀\n甲新乙\n第三行');
  assert.equal(input.selectionStart, start + 1);
});


test('同毫秒收到未改正文的广播和保存回执后，补回的字符不会被后续广播覆盖', async () => {
  const host = fixture('abcd');
  host.select(1, 2);
  host.type('');
  host.commit();
  assert.equal(host.input.value, 'acd');

  const release = host.holdNextDraftWrite();
  host.runDraftSave();
  host.broadcastPanel({ title: '改标题', updatedAt: 51 });
  release(51);
  await flush();
  assert.equal(host.saved('one').draft, 'acd');
  assert.equal(host.saved('one').updatedAt, 51);

  host.select(1, 1);
  host.type('b');
  host.commit();
  host.broadcastPanel({ title: '再次改标题', updatedAt: 52 });
  assert.equal(host.input.value, 'abcd', '保留光标处刚补回的字符');
  assert.deepEqual([host.input.selectionStart, host.input.selectionEnd], [2, 2]);
  host.runDraftSave();
  await flush();
  assert.equal(host.saved('one').draft, 'abcd');
});

test('有效的保存回执先到、旧广播仍在时，切回继续在原中间光标输入', async () => {
  const host = fixture('第一行\n甲乙\n第三行');
  host.select(5, 5, 'none');
  host.type('你');
  host.commit();
  host.switchTo('two');
  await flush();
  assert.equal(host.saved('one').draft, '第一行\n甲你乙\n第三行');
  assert.equal(host.saved('one').updatedAt, 51);

  host.switchTo('one');
  assert.equal(host.input.value, '第一行\n甲你乙\n第三行');
  assert.deepEqual([host.input.selectionStart, host.input.selectionEnd], [6, 6]);
  host.focus();
  host.type('好');
  host.commit();
  assert.equal(host.input.value, '第一行\n甲你好乙\n第三行');
});

for (const file of ['test-composer-attach-gate.js', 'test-composer-submit-restore.js']) {
  test(file + ' 的浏览器替身按面板保存并发布带版本的回执', async () => {
    const filename = path.join(__dirname, file);
    const source = fs.readFileSync(filename, 'utf8');
    const mock = source.match(/const mock = `([\s\S]*?)`;\r?\n\r?\nconst renderer = /)?.[1];
    assert.ok(mock, 'extract only the page bridge, without executing the outer script');
    const window = new EventTarget();
    const factory = '$' + '{createComposerDraftFixture.toString()}';
    vm.runInNewContext(mock.replace(factory, createComposerDraftFixture.toString()), {
      window, localStorage: { setItem() {} },
    }, { filename });
    const state = window.__draftState;
    const { panel, workspace } = window.ensoul;
    const published = [];
    workspace.onState(snapshot => published.push(snapshot));
    const first = state.panel('one');
    const second = state.panel('two');
    const result = await panel.patch('one', { draft: '第一行\n已有草稿' });
    assert.equal(result.id, 'one');
    assert.equal(result.draft, '第一行\n已有草稿');
    assert.ok(Number.isFinite(result.updatedAt) && result.updatedAt > first.updatedAt);
    assert.equal((await workspace.get()).panels.one.draft, result.draft);
    assert.equal(state.panel('one'), first, 'an old rendered snapshot may remain until a broadcast');
    assert.equal(state.panel('two'), second);
    assert.equal(published.length, 0);
    assert.equal(await panel.patch('unknown', { draft: '不允许凭 patch 创建' }), null);
    state.setRemoteDraft('one', '真正在别处更新');
    assert.ok(state.panel('one').updatedAt > result.updatedAt);
    assert.equal(state.panel('one').draft, '真正在别处更新');
    assert.equal(published[0].panels.one, state.panel('one'));
    assert.equal(published[0].panels.two, second);
  });
}


const fakeImage = (size = 12) => ({ name: 'fixture.png', type: 'image/png', size });
test('通过 ＋ 选两张图片，读取完成后按选择顺序保留旧附件、草稿和选区', async () => {
  const original = 'data:image/png;base64,T0xE';
  const host = fixture('甲旧词乙', { initialShots: [original] });
  host.select(1, 3, 'backward');
  const picker = host.openImagePicker();
  const first = { ...fakeImage(), name: 'first.png' };
  const second = { ...fakeImage(), name: 'second.png' };
  picker.change([first, second]);
  assert.deepEqual(host.reads.map(read => read.file), [first, second]);
  assert.equal(host.reading(), 2);
  const firstData = 'data:image/png;base64,QQ==';
  const secondData = 'data:image/png;base64,Qg==';
  host.reads[1].reader.result = secondData;
  host.reads[1].reader.onload();
  host.reads[0].reader.result = firstData;
  host.reads[0].reader.onload();
  await flush();
  host.commit();
  assert.equal(host.reading(), 0);
  assert.deepEqual(host.shots(), [original, firstData, secondData]);
  assert.equal(host.input.ownerDocument.activeElement, host.input);
  assert.equal(host.input.value, '甲旧词乙');
  assert.deepEqual([host.input.selectionStart, host.input.selectionEnd, host.input.selectionDirection], [1, 3, 'backward']);
  assert.deepEqual(host.normalSends, []);
});

test('取消本地选图后，可从同一菜单再次选择且草稿与附件仍在', async () => {
  const original = 'data:image/png;base64,T0xE';
  const host = fixture('保留草稿', { initialShots: [original] });
  host.openImagePicker().cancel();
  host.chooseImages().change([]);
  await flush();
  host.commit();
  assert.deepEqual(host.reads, []);
  assert.deepEqual(host.shots(), [original]);
  assert.equal(host.input.value, '保留草稿');
  assert.deepEqual(host.normalSends, []);
});

test('工作区已经切换但菜单还未重新渲染时丢弃旧选择', async () => {
  const host = fixture('保留草稿');
  const picker = host.openImagePicker();
  host.publishWorkspace('D:/another-fixture');
  picker.change([fakeImage()]);
  await flush();
  host.commit();
  assert.deepEqual(host.reads, []);
  assert.deepEqual(host.shots(), []);
  assert.equal(host.input.value, '保留草稿');
  assert.deepEqual(host.normalSends, []);
});

const fileItem = file => ({ kind: 'file', type: 'image/png', getAsFile: () => file });
function clipboard({ plain, html, files = [], items = [] } = {}) {
  return {
    files, items,
    types: [plain !== undefined && 'text/plain', html !== undefined && 'text/html', files.length && 'Files'].filter(Boolean),
    getData(type) { return type === 'text/plain' ? plain ?? '' : type === 'text/html' ? html ?? '' : ''; },
  };
}

test('混合图片和富文本的粘贴照常替换选区，图片读失败也保留文字和后续输入', async () => {
  const host = fixture('甲旧词乙');
  const image = fakeImage();
  host.select(1, 3, 'backward');
  assert.equal(host.paste(clipboard({
    plain: '新段\n二行', html: '<p>新段</p><p>二行</p>', files: [image], items: [fileItem(image)],
  })), false);
  assert.equal(host.input.value, '甲新段\n二行乙');
  assert.equal(host.input.selectionStart, '甲新段\n二行'.length);
  assert.equal(host.reading(), 1, 'items and files describe the same transfer');
  assert.equal(host.reads.length, 1);
  host.select(0, 0);
  host.type('继续');
  host.commit();

  host.reads[0].reader.onerror();
  await flush();
  host.commit();
  assert.equal(host.input.value, '继续甲新段\n二行乙');
  assert.equal(host.reading(), 0);
  assert.deepEqual(host.shots(), []);
  assert.match(host.attachWarning() ?? '', /粘贴的图没加进附件/);
});

test('补全后长按回车不会连带发送，松手再按才提交，Shift+回车仍能连续换行', () => {
  const host = fixture('/open ');
  assert.equal(host.normalEnter({ repeat: true }), true);
  host.commit();
  assert.equal(host.normalSends.length, 0);
  assert.equal(host.input.value, '/open ');
  assert.equal(host.normalEnter({ shiftKey: true, repeat: true }), false);
  assert.equal(host.normalEnter(), true);
  assert.equal(host.normalSends.length, 1);
});

test('只有 FileList 的截图可以粘贴为附件且保留输入框中文字选区', async () => {
  const host = fixture('甲旧词乙');
  const image = fakeImage();
  host.select(1, 3, 'backward');
  assert.equal(host.paste(clipboard({ files: [image] })), true);
  assert.equal(host.reads[0].file, image);
  host.reads[0].reader.result = 'data:image/png;base64,AAAA';
  host.reads[0].reader.onload();
  await flush();
  host.commit();
  assert.deepEqual(host.shots(), ['data:image/png;base64,AAAA']);
  assert.equal(host.input.value, '甲旧词乙');
  assert.deepEqual([host.input.selectionStart, host.input.selectionEnd, host.input.selectionDirection], [1, 3, 'backward']);
});

test('无可用图文件、纯文本或 HTML 表示的粘贴都交给输入控件原生处理', async () => {
  const host = fixture('甲旧词乙');
  host.select(1, 3);
  assert.equal(host.paste(clipboard({ plain: '替换', items: [fileItem(null)] })), false);
  assert.equal(host.input.value, '甲替换乙');
  assert.equal(host.paste(clipboard({ plain: '纯文字' })), false);
  assert.equal(host.input.value, '甲替换纯文字乙');
  assert.deepEqual(host.reads, []);

  const image = fakeImage();
  assert.equal(host.paste(clipboard({ html: '<b>rich</b>', items: [fileItem(image)] })), false);
  assert.equal(host.reads[0].file, image);
  host.reads[0].reader.onerror();
  await flush();
  host.commit();
  assert.equal(host.input.value, '甲替换纯文字乙', 'the Composer never inserts clipboard HTML itself');
});

test('混合粘贴仍拒绝超过 20 MB 的图片，文本继续按当前选区粘贴', async () => {
  const host = fixture('甲旧词乙');
  const oversized = fakeImage(20 * 1024 * 1024 + 1);
  host.select(1, 3);
  assert.equal(host.paste(clipboard({ plain: '保留', files: [oversized], items: [fileItem(oversized)] })), false);
  await flush();
  host.commit();
  assert.equal(host.input.value, '甲保留乙');
  assert.deepEqual(host.reads, []);
  assert.equal(host.reading(), 0);
  assert.match(host.attachWarning() ?? '', /单张最多/);
});


function pendingSend() {
  let complete;
  let reject;
  const promise = new Promise((resolve, fail) => { complete = resolve; reject = fail; });
  return { promise, complete, reject };
}

for (const [action, busy, key] of [
  ['发送', false, {}],
  ['排队', true, {}],
  ['插话', true, { ctrlKey: true }],
]) {
  for (const editNextDraft of [false, true]) {
    const expected = editNextDraft ? '原样暂存旧稿并保留新稿' : '原样还原草稿';
    test(action + '通道失败后' + expected, async () => {
      const draft = '\n\n    alpha()\n      beta()  \n\n';
      const nextDraft = '新草稿';
      const response = pendingSend();
      const calls = [];
      const host = fixture(draft, {
        busy,
        submit(kind, text) {
          calls.push([kind, text]);
          return response.promise;
        },
      });
      assert.equal(host.normalEnter(key), true);
      host.commit();
      assert.deepEqual(calls, [[action, 'alpha()\n      beta()']]);
      assert.equal(host.input.value, '');
      if (editNextDraft) {
        host.type(nextDraft);
        host.commit();
      }

      response.reject(new Error('transport failed'));
      await flush();
      host.commit();
      assert.equal(host.input.value, editNextDraft ? nextDraft : draft);
      assert.equal(host.parkedDraft(), editNextDraft ? draft : undefined);
    });
  }
}

test('附件同步失败时仅显式发送文字，同时保留附件，收到 accepted 才清空同一份输入', async () => {
  const text = '仅发这一句\n保持下一行';
  const picture = 'data:image/png;base64,AAAA';
  const quotes = [{ id: 'quote', type: 'text', content: '保持引用' }];
  const sending = pendingSend();
  const calls = [];
  const host = fixture(text, {
    quotesUnavailable: true, initialShots: [picture], quotes,
    sendTextOnly: text => { calls.push(text); return sending.promise; },
  });
  host.normalEnter();
  assert.equal(host.normalSends.length, 0);
  assert.ok(host.textOnly(), 'must offer an explicit fallback');
  const click = host.textOnly().onClick;
  click();
  click();
  host.commit();
  assert.equal(host.textOnly().disabled, true);
  assert.deepEqual(calls, [text]);
  assert.equal(host.input.value, text);
  host.recoverQuoteSync();
  host.normalEnter();
  assert.equal(host.normalSends.length, 0, 'ordinary send cannot repeat the text during acceptance');
  sending.complete({ ok: false, accepted: true, error: 'provider failed after acceptance' });
  await flush();
  host.commit();
  assert.equal(host.input.value, '');
  assert.equal(host.sendWarning(), undefined);
  assert.deepEqual(host.shots(), [picture]);
  assert.deepEqual(quotes.map(item => item.id), ['quote']);
});

test('仅发送失败后可重试，接受回执不能清掉重新输入的相同文字或另一会话', async () => {
  const text = '开始时的草稿';
  const attempts = [];
  const host = fixture(text, {
    quotesUnavailable: true,
    sendTextOnly: () => { const next = pendingSend(); attempts.push(next); return next.promise; },
  });
  assert.ok(host.textOnly());
  host.textOnly().onClick();
  attempts[0].complete({ ok: false, accepted: false, error: '请稍后重试' });
  await flush();
  host.commit();
  assert.equal(host.input.value, text);
  assert.equal(host.sendWarning(), '请稍后重试');
  assert.equal(host.textOnly().disabled, false);

  host.textOnly().onClick();
  host.select(0, host.input.value.length);
  host.type('新的文字');
  host.commit();
  host.select(0, host.input.value.length);
  host.type(text);
  host.commit();
  attempts[1].complete({ ok: true, accepted: true });
  await flush();
  host.commit();
  assert.equal(host.input.value, text);

  host.textOnly().onClick();
  host.switchTo('two');
  attempts[2].complete({ ok: true, accepted: true });
  await flush();
  host.commit();
  assert.equal(host.input.value, '另一块会话');
});

test('旧端缺少专用操作、当前忙碌、正在同步或空白时都不提供仅发送入口', () => {
  const sendTextOnly = () => { throw new Error('not called'); };
  assert.equal(fixture('有文字', { quotesUnavailable: true }).textOnly(), undefined);
  assert.equal(fixture('有文字', { quotesUnavailable: true, busy: true, sendTextOnly }).textOnly(), undefined);
  assert.equal(fixture('有文字', { sendTextOnly }).textOnly(), undefined);
  assert.equal(fixture(' \n ', { quotesUnavailable: true, sendTextOnly }).textOnly(), undefined);
});

test('缺少新主端通道时只报告失败和保留输入，绝不回退普通发送', async () => {
  const host = fixture('保留原文', {
    quotesUnavailable: true,
    sendTextOnly: async () => { throw new Error("No handler registered for 'chat:sendTextOnly'"); },
  });
  assert.ok(host.textOnly());
  host.textOnly().onClick();
  await flush();
  host.commit();
  assert.match(host.sendWarning(), /当前桌面版本不支持仅发送文字/);
  assert.equal(host.input.value, '保留原文');
  assert.equal(host.normalSends.length, 0);
});
