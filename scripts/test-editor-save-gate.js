#!/usr/bin/env node
/*
 * 编辑器保存失败要显示原因并保留内容 —— 自检
 *
 *   node scripts/test-editor-save-gate.js
 *
 * 缺陷：保存（按钮与 ⌘/Ctrl+S 同一个入口）只处理成功分支 —— 权限不足、文件不可写、
 * IPC 直接 reject 时界面一个字都不说，用户分不清「还没保存 / 正在写 / 已经失败」；
 * 更坏的是等回执期间又敲的字会被那次迟到的成功回执一起标成"已保存"。
 *
 * 三层验收：
 *  ① 判据层（纯逻辑，vm 里跑真源码）：`judgeSaveReceipt` 的五种结论
 *     —— 迟到的旧世代/换了文件 → stale 一个状态都不写；
 *        成功只认票上那份正文（期间又改了字 → superseded）；
 *        没回执 / 抛异常 / 权限拒绝 / 冲突 各归各档。
 *  ② 组件层（仓库自带离屏 Electron + 真 React + 真 DOM）：EditorBody 挂上去，把
 *     `window.ensoul.fs.write` 换成受控替身，逐场景走按钮与键盘两个入口。
 *  ③ 接线（静态）：保存判据只有一份、不许拿当下正文当已保存、finally 摘「正在保存」、
 *     词典有这几句、改过的文件行尾不变。
 */

'use strict';

const assert = require('node:assert/strict');
const { assertUniformLineEndings } = require('./assert-source-eol.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel) => read(rel).replace(/\r\n/g, '\n');
/** 判代码不能把注释算进去（注释里会提到旧写法） */
const codeOf = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function loadTs(relative, globals, requireImpl) {
  const file = path.join(ROOT, relative);
  const out = ts.transpileModule(read(relative), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.React },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(
    out,
    { module, exports: module.exports, require: requireImpl || (() => ({})), ...globals },
    { filename: file },
  );
  return module.exports;
}

/* ① 判据层 ─────────────────────────────────────────────────────────── */

const GATE = loadTs('src/renderer/panel/editorSaveGate.ts', {}, (p) =>
  p.includes('file-version') ? { MISSING_HASH: 'missing' } : {},
);

const V = (hash) => ({ hash, size: 10, mtimeMs: 1000 });
const ticket = (over = {}) => ({ seq: 1, editGen: 7, text: '甲', file: 'note.md', ...over });
const live = (over = {}) => ({ seq: 1, editGen: 7, file: 'note.md', ...over });

test('判定：写成了 → saved，且正文取**票上那份**（不是当下的）', () => {
  const v = GATE.judgeSaveReceipt(ticket(), live(), { ok: true, version: V('h1') });
  assert.equal(v.kind, 'saved');
  assert.equal(v.text, '甲');
  assert.deepEqual(v.version, V('h1'));
  assert.equal(v.superseded, false, '这期间没改字');
});

test('判定：等回执期间又改了字 → 仍算 saved，但 superseded=true（不许把新内容标成已保存）', () => {
  const v = GATE.judgeSaveReceipt(ticket(), live({ editGen: 9 }), { ok: true, version: V('h1') });
  assert.equal(v.kind, 'saved');
  assert.equal(v.superseded, true);
  assert.equal(v.text, '甲', '只认发出去的那一份');
});

test('判定：又发起了一次保存（世代号变了）→ stale，一个状态都不写', () => {
  // 判据在另一个 vm 上下文里求值，跨 realm 的 `{kind:'stale'}` 不能 deepStrictEqual 比原型 —— 只比写出的字段
  const a = GATE.judgeSaveReceipt(ticket(), live({ seq: 2 }), { ok: true, version: V('h1') });
  assert.equal(a.kind, 'stale');
  assert.equal(a.text, undefined, '过期回执不许带出正文');
  const b = GATE.judgeSaveReceipt(ticket(), live({ seq: 2 }), { ok: false, reason: 'permission', error: 'EACCES' });
  assert.equal(b.kind, 'stale', '失败的回执过期一样作废');
});

test('判定：面板已经换了文件 → stale（旧文件的回执不许落到新文件上）', () => {
  const v = GATE.judgeSaveReceipt(ticket(), live({ file: 'other.md' }), { ok: true, version: V('h1') });
  assert.equal(v.kind, 'stale');
});

test('判定：没回执 / 形状不对 → failed，绝不静默当成功', () => {
  for (const reply of [null, undefined, {}, { conflict: false }]) {
    const v = GATE.judgeSaveReceipt(ticket(), live(), reply);
    assert.equal(v.kind, 'failed', String(JSON.stringify(reply)));
    assert.equal(v.reason, 'error');
  }
});

test('判定：权限拒绝 / 已删 / 接口抛异常 → 三种分别归类', () => {
  const perm = GATE.judgeSaveReceipt(ticket(), live(), { ok: false, reason: 'permission', error: 'EACCES: permission denied' });
  assert.equal(perm.kind, 'failed');
  assert.equal(perm.reason, 'permission');
  assert.equal(perm.message, 'EACCES: permission denied');

  const gone = GATE.judgeSaveReceipt(ticket(), live(), { ok: false, reason: 'missing', error: 'ENOENT' });
  assert.equal(gone.kind, 'failed');
  assert.equal(gone.reason, 'missing');

  const thrown = GATE.judgeSaveReceipt(ticket(), live(), null, "Error invoking remote method 'fs:write': No handler registered");
  assert.equal(thrown.kind, 'failed');
  assert.equal(thrown.reason, 'thrown', 'Promise 抛出也是失败，不许当没发生');
  assert.match(thrown.message, /No handler registered/);
});

test('判定：冲突仍是独立状态（与既有三条路共存）', () => {
  const c = GATE.judgeSaveReceipt(ticket(), live(), { ok: false, conflict: true, reason: 'conflict', current: V('h9') });
  assert.equal(c.kind, 'conflict');
  assert.equal(c.deleted, false);
  const del = GATE.judgeSaveReceipt(ticket(), live(), {
    ok: false, conflict: true, reason: 'conflict', current: { hash: 'missing', size: 0, mtimeMs: 0 },
  });
  assert.equal(del.kind, 'conflict');
  assert.equal(del.deleted, true);
});

/** 无窗口执行组件的事件和状态。IPC 回执手动释放，避免靠计时猜测操作顺序。 */
function editorFixture({ initialPanel = {}, diskText = '外部改动', diskHash = 'external', holdWrite = true, initialFindMatch, holdPanelEcho = false } = {}) {
  const slots = [];
  let cursor;
  let changed;
  let effects;
  const react = {
    ...require('react'),
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, (value) => {
        const next = typeof value === 'function' ? value(slot.value) : value;
        changed ||= !Object.is(next, slot.value);
        slot.value = next;
      }];
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useMemo(calc, deps) {
      const idx = cursor++;
      const previous = slots[idx];
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        slots[idx] = { deps, value: calc() };
      }
      return slots[idx].value;
    },
    useEffect(run, deps) {
      const idx = cursor++;
      const previous = slots[idx];
      if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
      effects.push(() => { previous?.cleanup?.(); slots[idx] = { deps, cleanup: run() }; });
    },
  };
  react.useLayoutEffect = react.useEffect;

  let release;
  let keydown;
  let findMounted = false;
  const document = { activeElement: null, getSelection: () => null };
  const makeTextarea = () => ({
    ownerDocument: document, value: '', selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
    scrollTop: 80, scrollLeft: 4,
    focus() { document.activeElement = this; },
    setSelectionRange(start, end, direction = 'none') {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    },
  });
  const makeSearchInput = () => ({ focus() { document.activeElement = this; }, select() { this.selected = true; } });
  const makeLayer = () => ({ highlights: [], replaceChildren() { this.highlights = []; } });
  const makePreview = (text) => ({ contains: node => node === text, scrollTop: 0, scrollLeft: 0, focus() { document.activeElement = this; } });
  let textarea = makeTextarea();
  let searchInput = makeSearchInput();
  let layer = makeLayer();
  let previewText = {};
  let preview = makePreview(previewText);
  let mountedPreviewKey;
  let mountedFile;
  const paintModes = [];
  const commits = [];
  const makeOwner = () => {
    const body = {
      ownerDocument: document,
      contains: (node) => [textarea, searchInput, preview, previewText, body].includes(node),
      querySelector: (selector) => selector === '.file-find-bar input' ? searchInput : (selector === '.md-view' ? preview : null),
    };
    return body;
  };
  let owner = makeOwner();
  const FileFindBar = () => null;
  const MarkdownFilePreview = () => null;
  let disk = { text: diskText, version: V(diskHash) };
  let panel = { id: 'editor', file: 'note.txt', spec: { text: '原版' }, fileVersion: V('base'), ...initialPanel };
  const patchPanel = (patch) => {
    panel = { ...panel, ...patch };
    if (panel.fileDirty !== undefined) {
      panel.fileDirty = panel.spec.text !== disk.text || panel.fileVersion?.hash !== disk.version.hash;
    }
  };
  const api = {
    fs: {
      async readVersioned() { return disk; },
      async write(_file, text, _id, expected) {
        if (expected && expected.hash !== disk.version.hash) return { ok: false, conflict: true, current: disk.version };
        if (holdWrite && !release) {
          await new Promise((resolve) => { release = resolve; });
        }
        disk = { text, version: V('saved') };
        return { ok: true, version: disk.version };
      },
    },
    panel: { patch(_id, patch) { patchPanel(patch); } },
  };
  const modules = {
    react,
    '../../shared/file-version': loadTs('src/shared/file-version.ts', {}),
    './editorSaveGate': GATE,
    '../core/api': { api },
    '../ui/icons': { IconCopy: () => null, IconSave: () => null, IconSearch: () => null },
    '../ui/markdown': { renderMarkdown: (text) => text },
    '../ui/active-panel': { activePanelId: () => panel.id },
    '../ui/FileFindBar': { FileFindBar },
    './MarkdownFilePreview': { MarkdownFilePreview },
    './chat/imeKeys': loadTs('src/renderer/panel/chat/imeKeys.ts', {}),
    '../ui/textarea-find': {
      showTextareaMatch(input, host, match, reveal = true) {
        host.highlights = [match.start, match.end];
        if (reveal) input.scrollTop = 999;
      },
      syncTextareaMatchLayer() {},
    },
    '../core/i18n': { t: (message) => message },
  };
  const win = {
    addEventListener(_event, listener) { keydown = listener; },
    removeEventListener() { keydown = undefined; },
  };
  const { EditorBody } = loadTs('src/renderer/panel/EditorBody.tsx', { window: win }, (name) => {
      assert.ok(Object.hasOwn(modules, name), name);
      return modules[name];
    });
  const render = () => {
    let tree;
    do {
      cursor = 0;
      changed = false;
      effects = [];
      tree = EditorBody({ panel, setText: (text) => { if (!holdPanelEcho) patchPanel({ spec: { text } }); } });
      if (typeof tree.type === 'function') {
        const file = tree;
        if (mountedFile?.key !== file.key || mountedFile?.type !== file.type) {
          for (const slot of slots) slot?.cleanup?.();
          slots.length = 0;
          if (owner.contains(document.activeElement)) document.activeElement = null;
          textarea = makeTextarea();
          searchInput = makeSearchInput();
          layer = makeLayer();
          previewText = {};
          preview = makePreview(previewText);
          owner = makeOwner();
          mountedPreviewKey = undefined;
          findMounted = false;
          mountedFile = file;
        }
        tree = file.type(file.props);
      }
      if (tree.ref) tree.ref.current = owner;
      const previewNode = find(tree, node => node.type === MarkdownFilePreview);
      const currentMode = previewNode ? 'preview' : 'source';
      if (paintModes.at(-1) !== currentMode) paintModes.push(currentMode);
      if (previewNode && previewNode.key !== mountedPreviewKey) { preview.scrollTop = 0; preview.scrollLeft = 0; }
      mountedPreviewKey = previewNode?.key;
      const editor = find(tree, (node) => node.type === 'textarea');
      commits.push({ mode: currentMode, text: previewNode?.props.text ?? editor?.props.value });
      if (editor) {
        textarea.value = editor.props.value;
        if (editor.ref) editor.ref.current = textarea;
      }
      const bar = find(tree, (node) => node.type === FileFindBar);
      if (bar && !findMounted && initialFindMatch) {
        searchInput.focus();
        // React commits the earlier search-bar sibling's layout effect before a newly mounted layer's ref.
        bar.props.onMatch(initialFindMatch);
      }
      findMounted = Boolean(bar);
      const highlight = find(tree, (node) => node.props.className === 'editor-find-hit-layer');
      if (highlight?.ref) highlight.ref.current = layer;
      for (const effect of effects) effect();
    } while (changed);
    return tree;
  };
  function find(node, matches) {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = find(child, matches);
        if (found) return found;
      }
    } else if (node?.props) {
      if (matches(node)) return node;
      return find(node.props.children, matches);
    }
  }
  const click = async (label) => {
    const button = find(render(), ({ type, props }) => type === 'button' && (props.children === label || props.title === label));
    assert.ok(button, label);
    button.props.onClick();
    await new Promise(setImmediate);
  };
  return {
    click,
    get textarea() { return textarea; },
    get searchInput() { return searchInput; },
    get layer() { return layer; },
    document,
    get owner() { return owner; },
    get previewText() { return previewText; },
    get previewBox() { return preview; },
    paintModes,
    commits,
    sourceHost: () => find(render(), node => node.type === 'div' && Array.isArray(node.props.children) && node.props.children.some(child => child?.type === 'textarea')),
    switchFile: (file, text) => { panel = { ...panel, file, spec: { text } }; render(); },
    findBar: () => find(render(), (node) => node.type === FileFindBar)?.props,
    preview: () => find(render(), (node) => node.type === MarkdownFilePreview)?.props,
    findButton: () => find(render(), (node) => node.type === 'button' && node.props['aria-label'] === '在文件内查找'),
    focusSource: () => {
      textarea.focus();
      find(render(), (node) => node.type === 'textarea')?.props.onFocus?.();
    },
    compose(which) { render().props[which === 'start' ? 'onCompositionStart' : 'onCompositionEnd']?.(); },
    shortcut(key = 'f', extra = {}) {
      const event = { key, ctrlKey: true, target: textarea, currentTarget: owner, nativeEvent: {},
        preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
      render().props.onKeyDown?.(event);
      return event;
    },
    type: (value) => find(render(), (node) => node.type === 'textarea').props.onChange({ target: { value } }),
    text: () => find(render(), (node) => node.type === 'textarea').props.value,
    dirty: () => Boolean(find(render(), ({ props }) => props.className === 'editor-dirty')),
    conflict: () => Boolean(find(render(), ({ props }) => props.className === 'editor-conflict')),
    refresh: (text, version) => {
      disk = { text, version };
      panel = { ...panel, spec: { text }, fileVersion: version, fileDirty: false };
    },
    panel: () => panel,
    disk: () => disk,
    release: async () => {
      assert.equal(typeof release, 'function');
      release();
      await new Promise(setImmediate);
    },
    saveWithKeyboard: async () => {
      render();
      keydown({ ctrlKey: true, key: 's', preventDefault() {} });
      await new Promise(setImmediate);
    },
  };
}

test('编辑器切换源码和预览，能接着打字并回到刚才的阅读位置', async () => {
  const editor = editorFixture({ initialPanel: { file: 'note.md', spec: { text: '第一行\n这一段仍在改\n末尾' } } });
  assert.ok(editor.preview());
  assert.equal(editor.sourceHost(), undefined, '只读 Markdown 时不先挂载隐藏输入框');
  editor.previewBox.scrollTop = 420;
  editor.previewBox.scrollLeft = 12;
  await editor.click('源码');
  const source = editor.sourceHost();
  assert.ok(source);
  const input = editor.textarea;
  assert.equal(editor.document.activeElement, input, '切到源码即可继续输入');
  editor.type('第一行\n这一段改好了\n末尾');
  editor.textarea.setSelectionRange(4, 7, 'backward');
  editor.textarea.scrollTop = 90;
  await editor.click('预览');
  assert.ok(editor.preview());
  const hidden = editor.sourceHost();
  assert.ok(hidden && hidden.props.hidden, '同一文件的输入框在预览期间仍挂载');
  assert.equal(editor.textarea, input);
  assert.equal(editor.document.activeElement, editor.previewBox, '切回预览即可用键盘翻页');
  assert.equal(editor.previewBox.scrollTop, 420);
  assert.equal(editor.previewBox.scrollLeft, 12);
  await editor.click('源码');
  assert.equal(editor.sourceHost().props.hidden, false);
  assert.equal(editor.textarea.selectionDirection, 'backward');
  assert.deepEqual([editor.textarea.selectionStart, editor.textarea.selectionEnd, editor.textarea.scrollTop], [4, 7, 90]);
  assert.equal(editor.text(), '第一行\n这一段改好了\n末尾');

  editor.switchFile('next.md', '下一篇');
  assert.ok(editor.preview());
  assert.equal(editor.sourceHost(), undefined, '新文件单独开始一次编辑');
  assert.equal(editor.previewBox.scrollTop, 0);
  await editor.click('源码');
  assert.ok(editor.sourceHost());
  assert.notEqual(editor.textarea, input, '旧文件的输入框不复用于新文件');
});

test('编辑器首次打开 Markdown 直接排版，有未保存草稿时直接编辑', () => {
  const clean = editorFixture({ initialPanel: { file: 'note.md', spec: { text: '# 今日' } } });
  clean.preview();
  assert.deepEqual(clean.paintModes, ['preview']);
  const dirty = editorFixture({ initialPanel: { file: 'note.md', spec: { text: '草稿' }, fileDirty: true } });
  dirty.text();
  assert.deepEqual(dirty.paintModes, ['source']);
});

test('编辑器预览中换到另一篇，从新文章开头阅读', async () => {
  const editor = editorFixture({ initialPanel: { file: 'previous.md', spec: { text: '第一篇' } } });
  assert.ok(editor.preview());
  editor.previewBox.scrollTop = 640;
  editor.switchFile('next.md', '下一篇');
  assert.ok(editor.preview());
  assert.equal(editor.previewBox.scrollTop, 0);
});

test('复用同一面板打开文件时，首个提交就使用新文件的正文和模式', async () => {
  const editor = editorFixture({ initialPanel: { file: undefined, spec: { text: '' } } });
  await editor.click('预览');
  assert.equal(editor.preview().text, '');
  const openText = editor.commits.length;
  editor.switchFile('next.txt', '文本文件的第一行');
  assert.deepEqual(editor.commits[openText], { mode: 'source', text: '文本文件的第一行' });

  const openMarkdown = editor.commits.length;
  editor.switchFile('next.md', '# 另一篇');
  assert.deepEqual(editor.commits[openMarkdown], { mode: 'preview', text: '# 另一篇' });
  assert.equal(editor.sourceHost(), undefined);
});

test('编辑器切换文件时，新文件正文即使等于旧输入的中间版本也照常显示', () => {
  const editor = editorFixture({ holdPanelEcho: true });
  editor.type('另一个文件的正文');
  editor.type('上一个文件还在写的草稿');
  assert.equal(editor.text(), '上一个文件还在写的草稿');
  editor.switchFile('next.txt', '另一个文件的正文');
  assert.equal(editor.text(), '另一个文件的正文');
});

test('编辑器查找用 LF 偏移，查找栏持有焦点，关闭保留命中', () => {
  const raw = '一\r\n目标\r末尾';
  const editor = editorFixture({ initialPanel: { spec: { text: raw } }, diskText: raw });
  editor.focusSource();
  editor.textarea.setSelectionRange(2, 4, 'forward');
  assert.ok(editor.findButton(), '工具栏可发现');
  const key = editor.shortcut();
  assert.equal(key.defaultPrevented, true);
  const bar = editor.findBar();
  assert.equal(bar.initialQuery, '目标');
  assert.equal(bar.initialOffset, 2, 'the search coordinates come from the active textarea selection');
  assert.equal(bar.text, '一\n目标\n末尾');
  editor.searchInput.focus();
  bar.onMatch({ start: 5, end: 7 });
  assert.equal(editor.document.activeElement, editor.searchInput);
  assert.deepEqual(editor.layer.highlights, [5, 7]);
  assert.deepEqual([editor.textarea.selectionStart, editor.textarea.selectionEnd, editor.textarea.scrollTop], [5, 7, 999]);
  const second = editor.shortcut('f', { ctrlKey: false, metaKey: true, target: editor.searchInput });
  assert.equal(second.defaultPrevented, true);
  assert.equal(editor.searchInput.selected, true);
  bar.onClose();
  assert.equal(editor.document.activeElement, editor.textarea);
  assert.deepEqual([editor.textarea.selectionStart, editor.textarea.selectionEnd, editor.textarea.scrollTop], [5, 7, 999]);
  assert.equal(editor.findBar(), undefined);
  assert.equal(editor.panel().spec.text, raw);
});

test('编辑器查找用选词打开时，首次命中在查找栏挂载当拍就可见', () => {
  const editor = editorFixture({
    initialPanel: { spec: { text: '甲\n目标\n乙' } }, initialFindMatch: { start: 2, end: 4 },
  });
  editor.focusSource();
  editor.textarea.setSelectionRange(2, 4);
  editor.shortcut();
  assert.equal(editor.findBar().initialQuery, '目标');
  assert.equal(editor.document.activeElement, editor.searchInput);
  assert.deepEqual(editor.layer.highlights, [2, 4]);
});

test('编辑器查找无结果回原位，其他窗格和输入法不会被接管', () => {
  const editor = editorFixture({ initialPanel: { spec: { text: '起始目标和第二处' } } });
  const other = editorFixture();
  editor.focusSource();
  editor.textarea.setSelectionRange(2, 4, 'backward');
  assert.equal(editor.shortcut('f', { target: other.textarea }).defaultPrevented, undefined);
  assert.equal(editor.shortcut('f', { nativeEvent: { isComposing: true } }).defaultPrevented, undefined);
  editor.compose('start');
  assert.equal(editor.shortcut().defaultPrevented, undefined);
  editor.compose('end');
  assert.equal(editor.findBar(), undefined);
  editor.findButton().props.onClick();
  const bar = editor.findBar();
  editor.searchInput.focus();
  bar.onMatch({ start: 5, end: 8 });
  bar.onMatch(null);
  assert.deepEqual(editor.layer.highlights, []);
  bar.onClose();
  assert.deepEqual([editor.textarea.selectionStart, editor.textarea.selectionEnd, editor.textarea.selectionDirection, editor.textarea.scrollTop], [2, 4, 'backward', 80]);
  assert.equal(editor.document.activeElement, editor.textarea);
  assert.equal(other.findBar(), undefined);
});

test('编辑器查找打开后继续编辑不抢选区，切文件忽略旧回调', () => {
  const editor = editorFixture({ initialPanel: { spec: { text: '目标目标' } } });
  editor.focusSource();
  assert.equal(editor.shortcut().defaultPrevented, true);
  const bar = editor.findBar();
  editor.searchInput.focus();
  bar.onMatch({ start: 0, end: 2 });
  editor.focusSource();
  editor.textarea.setSelectionRange(4, 4);
  editor.type('目标目标新字');
  editor.findBar().onMatch({ start: 0, end: 2 });
  assert.deepEqual([editor.textarea.selectionStart, editor.textarea.selectionEnd], [4, 4]);
  editor.switchFile('next.txt', '新文件内容');
  assert.equal(editor.findBar(), undefined);
  editor.textarea.setSelectionRange(7, 7);
  const outside = {};
  editor.document.activeElement = outside;
  bar.onMatch({ start: 0, end: 2 });
  bar.onClose();
  assert.equal(editor.document.activeElement, outside);
  assert.deepEqual([editor.textarea.selectionStart, editor.textarea.selectionEnd], [7, 7]);
});

test('编辑器查找收到新正文而命中偏移不变时，仍按新排版重画高亮', () => {
  const editor = editorFixture({ initialPanel: { spec: { text: '前文\n目标' } } });
  editor.focusSource();
  editor.shortcut();
  editor.searchInput.focus();
  editor.findBar().onMatch({ start: 3, end: 5 });
  editor.textarea.scrollTop = 45;

  // FileFindBar intentionally does not emit the same coordinate pair again.
  editor.refresh('改写\n目标\n改了内容', V('external'));
  assert.equal(editor.findBar().text, '改写\n目标\n改了内容');
  assert.equal(editor.document.activeElement, editor.searchInput);
  assert.deepEqual(editor.layer.highlights, [3, 5]);
  assert.equal(editor.textarea.scrollTop, 999);
});

test('编辑器查找匹配层按显示文本测量换行、同步内滚动且无需焦点', () => {
  const { showTextareaMatch, syncTextareaMatchLayer } = loadTs('src/renderer/ui/textarea-find.ts', {});
  const node = () => ({
    style: { setProperty(key, value) { this[key] = value; } },
    children: [],
    get firstElementChild() { return this.children[0]; },
    append(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    remove() { this.removed = true; },
    getBoundingClientRect() { return { left: 5, top: 10 }; },
  });
  const body = node();
  const seen = [];
  const doc = {
    activeElement: {},
    body,
    defaultView: { getComputedStyle: () => ({ getPropertyValue: key => key === 'tab-size' ? '2' : '' }) },
    createElement: node,
    createTextNode: value => ({ value }),
    createRange: () => ({
      setStart(text, index) { seen.push([text.value, index]); },
      setEnd(text, index) { seen.push([text.value, index]); },
      getClientRects() { return [
        { left: 105, top: 310, width: 22, height: 16 },
        { left: 22, top: 332, width: 13, height: 16 },
      ]; },
    }),
  };
  const origin = doc.activeElement;
  const input = {
    ownerDocument: doc, wrap: 'soft', value: 'a\tb\nc', clientWidth: 95, clientHeight: 90,
    offsetTop: 1, offsetLeft: 2, clientTop: 1, clientLeft: 1, scrollTop: 0, scrollLeft: 0,
    focus() { assert.fail('search must not focus the textarea'); },
  };
  const layer = node();
  showTextareaMatch(input, layer, { start: 1, end: 5 });
  assert.deepEqual(seen, [['a\tb\nc', 1], ['a\tb\nc', 5]]);
  assert.equal(body.children[0].style['tab-size'], '2');
  assert.equal(body.children[0].style.width, '95px');
  assert.equal(body.children[0].removed, true);
  assert.deepEqual([input.scrollLeft, input.scrollTop], [88, 270]);
  assert.equal(doc.activeElement, origin);
  const marks = layer.firstElementChild;
  assert.equal(marks.children.length, 2);
  assert.equal(marks.children[0].style.left, '100px');
  assert.equal(marks.children[1].style.top, '322px');
  assert.equal(marks.style.transform, 'translate(-88px, -270px)');
  assert.deepEqual([layer.style.left, layer.style.top], ['3px', '2px']);
  input.scrollTop = 200;
  syncTextareaMatchLayer(input, layer);
  assert.equal(marks.style.transform, 'translate(-88px, -200px)');
});

test('编辑器查找预览选词交由可见正文，不启用源码选择器', () => {
  const editor = editorFixture({ initialPanel: { file: 'readme.md', spec: { text: '**可见正文**' } } });
  assert.equal(editor.preview().finding, false);
  const otherSelection = { anchorNode: {}, focusNode: {}, toString: () => '其他面板' };
  editor.document.getSelection = () => otherSelection;
  editor.findButton().props.onClick();
  assert.equal(editor.preview().initialQuery, '');
  editor.preview().onClose();
  const visible = { anchorNode: editor.previewText, focusNode: editor.previewText, toString: () => '可见正文' };
  editor.document.getSelection = () => visible;
  editor.findButton().props.onClick();
  assert.equal(editor.preview().finding, true);
  assert.equal(editor.preview().initialQuery, '可见正文');
  assert.equal(editor.findBar(), undefined);
});

test('合并保存尚未回执时取消对比并继续编辑，保留新草稿和已写入的版本', async () => {
  const { click, type, text, dirty, panel, disk, release } = editorFixture();
  type('第一份草稿');
  await click('保存（Ctrl+S）');
  await click('对比后合并');
  await click('用磁盘的');
  await click('合并并保存');
  await click('取消');
  type('取消对比后继续写的内容');
  await release();

  assert.equal(disk().text, '外部改动');
  assert.equal(panel().spec.text, '取消对比后继续写的内容');
  assert.equal(text(), panel().spec.text);
  assert.ok(dirty());
  assert.equal(panel().fileVersion.hash, 'saved');
  await click('保存（Ctrl+S）');
  assert.equal(disk().text, '取消对比后继续写的内容');
});

test('换文件后旧保存回执不会修改新文件的正文或基线', async () => {
  const editor = editorFixture({ diskHash: 'base' });
  editor.type('旧文件的草稿');
  await editor.click('保存（Ctrl+S）');
  editor.switchFile('next.txt', '新文件的正文');
  await editor.release();
  assert.equal(editor.disk().text, '旧文件的草稿');
  assert.equal(editor.text(), '新文件的正文');
  assert.equal(editor.panel().fileVersion.hash, 'base');
  assert.equal(editor.dirty(), false);
});

test('标签重挂后未保存的正文仍能用快捷键保存', async () => {
  const { dirty, disk, saveWithKeyboard } = editorFixture({
    initialPanel: { fileDirty: true, spec: { text: '恢复的草稿' } },
    diskHash: 'base',
    holdWrite: false,
  });
  assert.ok(dirty(), '新挂载的编辑器仍要提示有未保存内容');
  await saveWithKeyboard();
  assert.equal(disk().text, '恢复的草稿');
  assert.equal(dirty(), false);
});

test('旧稿缺少基线时快捷键保存仍保护当前磁盘内容', async () => {
  const { dirty, conflict, disk, saveWithKeyboard } = editorFixture({
    initialPanel: { fileDirty: true, fileVersion: undefined, spec: { text: '没有记录来源的旧稿' } },
    holdWrite: false,
  });
  await saveWithKeyboard();
  assert.equal(disk().text, '外部改动');
  assert.ok(dirty());
  assert.ok(conflict(), '需要显式处理冲突');
});

test('干净编辑器刷新后显示磁盘正文并以新版本为保存基线', async () => {
  const { dirty, text, refresh, type, disk, saveWithKeyboard } = editorFixture({
    initialPanel: { fileDirty: false },
    holdWrite: false,
  });
  assert.equal(dirty(), false);
  refresh('已刷新', V('refreshed'));
  assert.equal(text(), '已刷新');
  assert.equal(dirty(), false, '外部刷新不应标成用户的未保存编辑');
  type('从刷新的版本继续编辑');
  await saveWithKeyboard();
  assert.equal(disk().text, '从刷新的版本继续编辑');
});

test('大段相同行在合并时可以原样写回，删除段不会多出空行', async () => {
  const common = 'x' + '\n';
  const prefix = common.repeat(135_000);
  const diskText = prefix + '\n';
  const draft = prefix + '本地新增\n\n';
  assert.ok(Buffer.byteLength(draft, 'utf8') < 300_000);
  const { click, type, disk } = editorFixture({ diskText, holdWrite: false });

  type(draft);
  await click('保存（Ctrl+S）');
  await click('对比后合并');
  await click('用磁盘的');
  await click('合并并保存');

  assert.equal(disk().version.hash, 'saved');
  assert.equal(disk().text, diskText);
});

/* ② 组件层：真 EditorBody 挂进离屏 Electron ─────────────────────────── */

const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

const fixtureMock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__pageErrors = [];
  window.addEventListener('error', (e) => window.__pageErrors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__pageErrors.push(String(e.reason)));

  /* 受控的写盘替身：场景由测试脚本通过 window.__mode 换 */
  window.__mode = 'ok';
  window.__writes = [];
  const later = (ms, fn) => new Promise((res, rej) => setTimeout(() => { try { fn(res, rej); } catch (e) { rej(e); } }, ms));
  const okReply = (text) => ({ ok: true, version: { hash: 'h' + window.__writes.length, size: text.length, mtimeMs: 2000 } });
  window.__diskText = '';

  const noop = () => () => {};
  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => ({ panels: {}, models: {}, status: {}, commands: [] }), onState: noop },
    panel: { patch: async () => true, body: async () => null, activate: async () => true, create: async () => null },
    fs: {
      root: async () => '',
      list: async () => [],
      read: async () => window.__diskText,
      readVersioned: async () => ({ text: window.__diskText, version: { hash: 'disk', size: window.__diskText.length, mtimeMs: 1 } }),
      write: (rel, text) => {
        window.__writes.push({ rel, text, mode: window.__mode });
        const mode = window.__mode;
        if (mode === 'throwNow') throw new Error("Error invoking remote method 'fs:write': No handler registered");
        if (mode === 'perm') return later(40, (res) => res({ ok: false, reason: 'permission', error: 'EACCES: permission denied, open \\'' + rel + '\\'' }));
        if (mode === 'reject') return later(40, (_res, rej) => rej(new Error("Error invoking remote method 'fs:write': No handler registered")));
        if (mode === 'slow') return later(240, (res) => res(okReply(text)));
        if (mode === 'slowPerm') return later(240, (res) => res({ ok: false, reason: 'permission', error: 'EPERM: operation not permitted' }));
        if (mode === 'rejectSlow') return later(240, (_res, rej) => rej(new Error('channel closed')));
        if (mode === 'conflict') return Promise.resolve({ ok: false, conflict: true, current: { hash: 'disk', size: window.__diskText.length, mtimeMs: 1 } });
        return Promise.resolve(okReply(text));
      },
      saveCopy: async () => ({ ok: true, path: 'note （副本）.md' }),
    },
    chat: { outbox: async () => ({ queue: [], steer: [] }), onSteer: noop, onRunning: noop, onMessage: noop, stop: async () => true },
    ui: { onLang: noop, getLang: async () => 'zh', onClosePanel: noop },
    settings: { setFullAccess: async () => true, setPanelMode: async () => true },
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorBody } from ${JSON.stringify(path.join(ROOT, 'src/renderer/panel/EditorBody.tsx').replace(/\\/g, '/'))};
import { markActivePanel } from ${JSON.stringify(path.join(ROOT, 'src/renderer/ui/active-panel.ts').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(ROOT, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

const panel = {
  id: 'p-edit-1',
  kind: 'file',
  title: 'note.md',
  file: 'note.md',
  fileVersion: { hash: 'base', size: 0, mtimeMs: 1 },
  look: {},
  spec: { body: 'text', text: '', actions: [], fields: [] },
};
markActivePanel(panel.id);
window.__panelText = '';
/** 当前打开的文件 —— 场景 6 用它验"切了文件之后旧回执作废" */
window.__file = 'note.md';
window.__setFile = (f) => {
  window.__file = f;
  window.__panelText = '';
  window.__fixture.bump((n) => n + 1);
};

function Fixture() {
  const [tick, bump] = React.useState(0);
  window.__fixture = { bump };
  window.__setPanelText = (v) => { window.__panelText = v; };
  return (
    <div style={{ width: 760, height: 460 }}>
      <EditorBody
        key={window.__file + tick}
        panel={{ ...panel, file: window.__file, title: window.__file, spec: { ...panel.spec, text: window.__panelText } }}
        setText={(v) => window.__setPanelText(v)}
      />
    </div>
  );
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

function electronMain() {
  /* eslint-disable no-undef */
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-editor-save-gate-test');
  const data = path.join(__dirname, 'userData');
  fs.mkdirSync(data, { recursive: true });
  app.setPath('userData', data);
  app.setPath('sessionData', data);
  app.commandLine.appendSwitch('disable-background-networking');
  app.disableHardwareAcceleration();
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 900, height: 600, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, reply) => reply({ cancel: true }));
    win.webContents.on('console-message', (_e, _l, m) => console.log('[renderer] ' + m));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = (s) => win.webContents.executeJavaScript(s);
    for (let i = 0; i < 60; i += 1) {
      if (await x('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await x('Boolean(window.__ready)'), true, 'EditorBody 挂上了');
    await delay(120);

    /** 敲字：走原生 setter + input 事件（React 才收得到） */
    const type = (text) => x(`(() => {
      const ta = document.querySelector('.editor-body textarea');
      if (!ta) return 'no-textarea';
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify('')} + ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return ta.value;
    })()`);

    const clickSave = () => x(`(() => {
      const btns = [...document.querySelectorAll('.editor-tools button')];
      const b = btns.find((el) => el.getAttribute('title') && el.querySelector('svg'));
      if (!b) return 'no-save-button';
      b.click();
      return 'clicked';
    })()`);

    const pressCtrlS = () => x(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
      return true;
    })()`);

    const clickByText = (label, selector = '.editor-note-actions button') => x(`(() => {
      const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => (el.textContent || '').trim() === ${JSON.stringify(label)});
      if (!b) return 'missing';
      b.click();
      return 'clicked';
    })()`);

    /** 现状快照：正文、圆点、正在保存、失败条、按钮禁用、已发生的写盘 */
    const STATE = `(() => {
      const ta = document.querySelector('.editor-body textarea');
      const note = document.querySelector('.editor-note');
      const saveBtn = [...document.querySelectorAll('.editor-tools button')].find((el) => el.getAttribute('title') && el.querySelector('svg'));
      return {
        text: ta ? ta.value : null,
        path: (document.querySelector('.editor-path')?.textContent || '').trim(),
        dirty: Boolean(document.querySelector('.editor-dirty')),
        saving: (document.querySelector('.editor-saving')?.textContent || '').trim(),
        note: note ? (note.querySelector('span')?.textContent || '').trim() : '',
        noteActions: note ? [...note.querySelectorAll('button')].map((b) => (b.textContent || '').trim()) : [],
        saveDisabled: saveBtn ? saveBtn.disabled : null,
        writes: window.__writes.slice(),
        errors: window.__pageErrors,
      };
    })()`;

    const reports = [];
    const setMode = (m) => x(`(window.__mode = ${JSON.stringify(m)}, window.__writes.length = 0, true)`);

    /* ── 场景 1：权限拒绝（按钮入口）──────────────────────────────── */
    await x(`window.__panelText = ''`);
    await type('第一稿');
    await setMode('slowPerm');
    await clickSave();
    await delay(60);
    let snap = await x(STATE);
    assert.equal(snap.saving, '正在保存…', '回执没回来时要说「正在保存」');
    assert.equal(snap.dirty, false, '正在保存时不再同时亮未保存圆点');
    await delay(300);
    snap = await x(STATE);
    assert.equal(snap.saving, '', '回执落地后「正在保存」要摘掉');
    assert.match(snap.note, /没有写入权限/, '权限不足要说清是权限：' + snap.note);
    assert.match(snap.note, /EPERM/, '要把主进程的原话带出来');
    assert.equal(snap.dirty, true, '失败时草稿仍是未保存');
    assert.equal(snap.text, '第一稿', '内容一个字节都不许丢');
    assert.deepEqual(snap.noteActions, ['重试', '另存副本', '×'], '失败必须给出下一步');
    assert.equal(snap.saveDisabled, false, '失败后能再按');
    reports.push({ scenario: 'permission', note: snap.note, text: snap.text, dirty: snap.dirty });

    /* ── 场景 2：接口拒绝（Promise 抛出，用快捷键这一路）────────── */
    await setMode('reject');
    await pressCtrlS();
    await delay(80);
    snap = await x(STATE);
    assert.match(snap.note, /界面没接住这次调用/, 'IPC 抛出要单独说一句：' + snap.note);
    assert.match(snap.note, /No handler registered/);
    assert.equal(snap.saving, '', '抛了也必须退出「正在保存」');
    assert.equal(snap.text, '第一稿');
    assert.equal(snap.dirty, true);
    reports.push({ scenario: 'ipc-reject', note: snap.note });

    /* ── 场景 3：重试成功 → 提示消失、圆点消失 ────────────────────── */
    await setMode('ok');
    await clickByText('重试');
    await delay(60);
    snap = await x(STATE);
    assert.equal(snap.note, '', '成功后提示要消失');
    assert.equal(snap.dirty, false, '成功后未保存圆点消失');
    assert.equal(snap.writes.length, 1);
    reports.push({ scenario: 'retry-saved', writes: snap.writes.length });

    /* ── 场景 4：慢写期间又输入 —— 旧回执不许把新内容标成已保存 ───── */
    await setMode('slow');
    await type('第二稿');
    await clickSave();
    await delay(40);
    snap = await x(STATE);
    assert.equal(snap.saving, '正在保存…');
    await type('第二稿+又敲了两行');
    await delay(300); // 慢写回执在这一段落地
    snap = await x(STATE);
    assert.equal(snap.text, '第二稿+又敲了两行', '新输入还在');
    assert.equal(snap.dirty, true, '旧回执不许把新内容标成已保存');
    assert.equal(snap.saving, '', '回执后摘掉正在保存');
    assert.equal(snap.note, '', '成功不弹提示');
    assert.equal(snap.writes.length, 1, '这期间没有重复发');
    reports.push({ scenario: 'superseded', text: snap.text, dirty: snap.dirty });

    /* ── 场景 5：慢写期间再按保存 —— 一次只飞一张票，旧回执不许把新内容标成已保存 ── */
    await setMode('slow');
    await clickSave(); // 240ms 后才落地
    await delay(30);
    snap = await x(STATE);
    assert.equal(snap.saving, '正在保存…');
    await type('第三稿');
    await clickSave(); // 飞着的时候按：不许再发第二张
    await delay(60);
    snap = await x(STATE);
    assert.equal(snap.writes.length, 1, '一次只飞一张票（连按不发第二次）');
    await delay(300); // 第一张回执落地
    snap = await x(STATE);
    assert.equal(snap.dirty, true, '回执落的是"第二稿"那一份，新敲的字仍未保存');
    assert.equal(snap.saving, '');
    /* 再按一次才真正把新内容落盘 */
    await x(`window.__mode = 'ok'`);
    await clickSave();
    await delay(80);
    snap = await x(STATE);
    assert.equal(snap.dirty, false, '重试成功之后圆点消失');
    assert.equal(snap.note, '', '成功不弹提示');
    reports.push({ scenario: 'single-ticket', writes: snap.writes.length, dirty: snap.dirty });

    /* ── 场景 6：慢写期间面板换了文件 —— 旧回执不许落到新文件上 ───── */
    await setMode('slow');
    await clickSave();
    await delay(30);
    await x(`window.__setFile('other.md')`);
    await delay(300); // 上一份文件的回执在这段落地
    snap = await x(STATE);
    assert.equal(snap.path, 'other.md', '面板已经换文件了');
    assert.equal(snap.dirty, false, '新文件没有草稿，不该冒出未保存圆点');
    assert.equal(snap.note, '', '旧文件的回执不许在新文件上留提示');
    reports.push({ scenario: 'file-switch-stale', path: snap.path, dirty: snap.dirty });

    const lhs = Array.from({ length: 10_000 }, (_, i) => 'draft row ' + (i + 1)).join('\n');
    const rhs = Array.from({ length: 10_000 }, (_, i) => 'disk row ' + (i + 1)).join('\n');
    assert.ok(Buffer.byteLength(lhs) < 300_000 && Buffer.byteLength(rhs) < 300_000);
    await x(`(window.__setFile('large-diff.txt'), window.__diskText = ${JSON.stringify(rhs)})`);
    await delay(50);
    await type(lhs);
    await setMode('conflict');
    assert.equal(await clickSave(), 'clicked');
    assert.equal(await clickByText('对比后合并', '.editor-conflict-actions button'), 'clicked');
    const sideState = () => x(`[...document.querySelectorAll('.editor-merge-side')].map(side => {
      const scroller = side.querySelector('.editor-merge-lines');
      return {
        nodes: side.querySelectorAll('div').length,
        lines: Array.from(scroller?.children ?? [], line => line.textContent),
        boundedScroll: scroller?.clientHeight === 240 && scroller.scrollHeight > 240,
      };
    })`);
    const firstPage = await sideState();
    const firstCounts = firstPage.map((side) => side.nodes);
    assert.equal(firstPage.length, 2);
    assert.ok(firstCounts.every((count) => count <= 44), '两侧首屏各限 40 行，实际 DOM 数 ' + firstCounts);
    assert.deepEqual(firstPage[0].lines, Array.from({ length: 40 }, (_, i) => 'draft row ' + (i + 1)));
    assert.ok(firstPage.every((side) => side.boundedScroll), '每侧应有独立的 240px 文本滚动区');
    const page = (label) => x(`(() => {
      const button = document.querySelector('.editor-merge-side button[title="${label}"]');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`);
    assert.equal(await page('下一页'), true);
    const nextPage = await sideState();
    assert.deepEqual(nextPage.map((side) => side.nodes), firstCounts);
    assert.deepEqual(nextPage[0].lines, Array.from({ length: 40 }, (_, i) => 'draft row ' + (i + 41)));
    assert.deepEqual(nextPage[1], firstPage[1], '翻页只影响当前侧');
    assert.equal(await page('上一页'), true);
    assert.deepEqual(await sideState(), firstPage);
    assert.equal(await clickByText('用磁盘的', '.editor-merge-pick button'), 'clicked');
    await setMode('ok');
    assert.equal(await clickByText('合并并保存', '.editor-merge-actions button'), 'clicked');
    assert.equal(await x(`window.__writes[0]?.text === window.__diskText`), true, '整段选择必须写回完整正文');
    reports.push({ scenario: 'bounded-merge-dom', firstCounts, linesSaved: 10_000 });

    const errors = await x(`window.__pageErrors`);
    assert.deepEqual(errors, [], '页面里不该有未处理异常');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, reports }, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'editor save gate test timed out' }));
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
  /* eslint-enable no-undef */
}

test('真组件：EditorBody 保存回执和大段对比分页', () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-editor-save-'));
  esbuild.buildSync({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'editor-save-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
    // 整套 styles.css 会拖进图标 / 字体：这里只是给组件挂个样式，不校验视觉，二进制一律当 dataurl 收
    loader: { '.svg': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl', '.mp3': 'dataurl' },
  });
  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
<link rel="stylesheet" href="bundle.css">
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
  console.log('组件场景全过：' + JSON.stringify(report.reports));
});

/* ③ 接线（静态） ─────────────────────────────────────────────────── */

test('接线：保存判据只有一份，按钮与快捷键同入口，失败给下一步，行尾不变', () => {
  const body = flat('src/renderer/panel/EditorBody.tsx');
  const bodyCode = codeOf(body);
  const gate = flat('src/renderer/panel/editorSaveGate.ts');
  const css = flat('src/renderer/ui/styles/panel.css');

  assert.match(body, /import \{ judgeSaveReceipt/, '判据要走编辑器共用的那份');
  assert.equal((bodyCode.match(/api\.fs\.write\(/g) || []).length, 2, '写盘只有两处：save() 与「合并并保存」');
  assert.match(bodyCode, /const verdict: SaveVerdict = judgeSaveReceipt\(/, 'save() 要判回执');
  assert.equal(/if \(r\.ok\) \{\s*setSaved\(text\)/.test(bodyCode), false, '不许拿当下正文当已保存（要票上那份）');
  assert.match(bodyCode, /setSaved\(verdict\.text\)/, '成功只把票上那份标成已保存');
  assert.match(bodyCode, /\} finally \{[\s\S]{0,160}?setSaving\(false\)/, '「正在保存」必须在 finally 里摘');
  assert.match(bodyCode, /setFailure\(\{ reason: verdict\.reason/, '失败原因要留成状态');
  assert.match(bodyCode, /if \(busy\) return;\s*const file = panel\.file;/, '一次只飞一张票：有动作在飞时不许再发第二次写盘');
  assert.match(bodyCode, /savingRef\.current = true;/, '按钮与键盘共用同一个「正在飞」标记');
  assert.match(bodyCode, /e\.preventDefault\(\);[\s\S]{0,200}?void save\(\)/, '快捷键那一路也要走同一个 save()');
  assert.match(body, /role="status"/, '正在保存/失败都要能被读屏读到');
  assert.match(body, /{t\('正在保存…'\)}/, '要有「正在保存」这一句');

  /* 词典：新加的三句都得有英文 */
  const dict = flat('src/shared/locales/core.en.ts');
  for (const k of ['"正在保存…":', '"再存一次":', '"保存失败：界面没接住这次调用（{why}）":', '"另存成一个新文件，不覆盖磁盘上那一份":']) {
    assert.ok(dict.includes(k), '英文词典缺 ' + k);
  }

  /* 样式：正在保存与失败动作条各有自己的规则 */
  assert.match(css, /\.editor-saving \{/, '缺 .editor-saving');
  assert.match(css, /\.editor-note-actions \{/, '缺 .editor-note-actions');

  /* 行尾：同一份文件里不许混排（老文件是 CRLF 就全程 CRLF，新文件纯 LF 也行） */
  for (const rel of [
    'src/renderer/panel/EditorBody.tsx',
    'src/renderer/panel/editorSaveGate.ts',
    'src/renderer/ui/styles/panel.css',
    'src/shared/locales/core.en.ts',
  ]) {
    assertUniformLineEndings(read(rel), rel);
  }
});

test('判据不依赖 React/i18n —— 能被 node 直接求值（它是纯逻辑那份真源）', () => {
  const src = codeOf(flat('src/renderer/panel/editorSaveGate.ts'));
  assert.equal(/from 'react'/.test(src), false, '判据不许拖进 React');
  assert.equal(/i18n/.test(src), false, '判据不许引 i18n（否则 node 单测要造词典）');
  assert.match(src, /export function judgeSaveReceipt/, '只有这一个入口');
});
