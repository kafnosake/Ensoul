'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function load(relative, imports = {}, globals = {}) {
  const filename = path.join(__dirname, '../src/renderer', relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    ...globals,
    exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected import ' + name);
      return imports[name];
    },
  }, { filename });
  return exports;
}

function fixture(text, initialQuery) {
  let finding = false;
  let views, current, dirty, layout, effects;
  const instances = new Map();
  const elements = new Map();
  const textNodes = new Map();
  const highlights = new Map();
  const focus = [];
  const selection = {
    removeAllRanges() { assert.fail('find must not clear the document selection'); },
    addRange() { assert.fail('find must not replace the document selection'); },
  };
  const document = {
    activeElement: null,
    getSelection: () => selection,
    createRange() {
      return {
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
        getClientRects() { return [this.startContainer.parentElement.getBoundingClientRect()]; },
        getBoundingClientRect() { return this.getClientRects()[0]; },
      };
    },
  };
  const globals = {
    CSS: { highlights },
    Highlight: class extends Set {},
    document,
    window: { document, getSelection: () => selection },
  };

  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const slot = () => current.slots[current.index++] ??= {};
  function effect(run, deps, queue) {
    const state = slot();
    if (!same(state.deps, deps)) queue.push(() => {
      state.cleanup?.();
      Object.assign(state, { deps, cleanup: run() });
    });
  }
  function memo(run, deps) {
    const state = slot();
    if (!same(state.deps, deps)) Object.assign(state, { deps, value: run() });
    return state.value;
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useEffect: (run, deps) => effect(run, deps, current.effects),
    useLayoutEffect: (run, deps) => effect(run, deps, current.layout),
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useRef(value) { return slot().ref ??= { current: value }; },
    useState(initial) {
      const state = slot();
      if (!Object.hasOwn(state, 'value')) state.value = typeof initial === 'function' ? initial() : initial;
      return [state.value, update => {
        const value = typeof update === 'function' ? update(state.value) : update;
        if (!Object.is(value, state.value)) {
          state.value = value;
          dirty = true;
        }
      }];
    },
  };
  const icons = { IconChevron() {}, IconClose() {}, IconCopy() {}, IconCheck() {} };
  const { FileFindBar } = load('ui/FileFindBar.tsx', {
    react, './icons': icons,
    '../core/i18n': { useLang: () => ({ t: value => value }) },
    '../panel/chat/imeKeys': load('panel/chat/imeKeys.ts'),
  }, globals);
  const markdown = load('ui/markdown.tsx', {
    react, './icons': icons, './file-open': { looksLikeFile: () => false },
    './artifact-menu': {}, './clipboard': {}, '../../shared/i18n': {},
    './markdown-fence': load('ui/markdown-fence.ts'),
    './markdown-list': load('ui/markdown-list.ts'),
    './markdown-inline': load('ui/markdown-inline.ts'),
  }, globals);
  const { indexMarkdownPreview } = load('ui/markdown-preview-text.ts');
  let indexCount = 0;
  const { MarkdownFilePreview } = load('panel/MarkdownFilePreview.tsx', {
    react,
    '../core/i18n': { t: value => value },
    '../ui/find-highlight': load('ui/find-highlight.ts', {}, globals),
    '../ui/FileFindBar': { FileFindBar },
    '../ui/markdown': markdown,
    '../ui/markdown-preview-text': {
      indexMarkdownPreview(root) {
        indexCount++;
        return indexMarkdownPreview(root);
      },
    },
    '../ui/zoom-space': { zoomScale: () => 1, toPanelUnits: (_, value) => value },
  }, globals);

  function nodes(jsx, location, parent) {
    if (Array.isArray(jsx)) return jsx.flatMap((child, index) => nodes(child, location + '/' + index, parent));
    if (typeof jsx === 'string' || typeof jsx === 'number') {
      const data = String(jsx);
      let node = textNodes.get(location);
      if (!node || node.data !== data || node.parentElement !== parent) {
        node = { nodeType: 3, data, ownerDocument: document, parentElement: parent };
        textNodes.set(location, node);
      }
      return [node];
    }
    if (!jsx?.type) return [];
    if (typeof jsx.type === 'function') {
      const state = instances.get(location) ?? { slots: [] };
      instances.set(location, state);
      Object.assign(state, { live: true, index: 0, layout: [], effects: [] });
      current = state;
      const output = jsx.type(jsx.props);
      const children = nodes(output, location + '/render', parent);
      layout.push(...state.layout);
      effects.push(...state.effects);
      return children;
    }
    if (jsx.type === react.Fragment) return nodes(jsx.children, location + '/fragment', parent);
    const node = elements.get(location) ?? {
      ownerDocument: document,
      scrollTop: 0,
      clientHeight: 120,
      focus(options) {
        document.activeElement = this;
        focus.push([this, options?.preventScroll]);
      },
      select() { assert.equal(this.tagName, 'INPUT'); },
      closest(selector) {
        for (let node = this; node; node = node.parentElement) {
          if (selector.startsWith('.') ? node.props.className?.split(' ').includes(selector.slice(1)) : node.tagName.toLowerCase() === selector) return node;
        }
        return null;
      },
      getBoundingClientRect() {
        const viewport = views.find(node => node.props.className === 'md-view');
        let index = -1;
        for (let row = this; row && row !== viewport; row = row.parentElement) {
          if (row.tagName === 'P') index = views.filter(node => node.tagName === 'P').indexOf(row);
        }
        const top = index < 0 ? 10 : 230 + index * 200 - (viewport?.scrollTop ?? 0);
        return { top, bottom: top + (index < 0 ? 120 : 18), left: 0, right: 100 };
      },
    };
    elements.set(location, node);
    Object.assign(node, { nodeType: 1, tagName: jsx.type.toUpperCase(), props: jsx.props, parentElement: parent });
    if (jsx.props.ref) jsx.props.ref.current = node;
    views.push(node);
    node.childNodes = nodes(jsx.children, location + '/children', node);
    return [node];
  }

  function render() {
    for (let attempts = 0; attempts < 15; attempts++) {
      dirty = false;
      layout = [];
      effects = [];
      views = [];
      for (const state of instances.values()) state.live = false;
      nodes(react.createElement(MarkdownFilePreview, {
        text, finding, initialQuery,
        onClose() { finding = false; },
      }), 'root', null);
      if (dirty) continue;
      for (const [key, state] of instances) {
        if (!state.live) {
          for (const hook of state.slots) hook?.cleanup?.();
          instances.delete(key);
        }
      }
      for (const run of layout) run();
      for (const run of effects) run();
      if (!dirty) return;
    }
    assert.fail('Markdown preview did not settle');
  }
  render();

  const ranges = () => [...highlights].filter(([name]) => name !== 'chat-find-match').flatMap(([, set]) => [...set]);
  return {
    document, highlights, focus, ranges,
    indexCount: () => indexCount,
    find: role => views.find(node => node.props.role === role),
    input: () => views.find(node => node.tagName === 'INPUT'),
    paragraphs: () => views.filter(node => node.tagName === 'P'),
    viewport: () => views.find(node => node.props.className === 'md-view'),
    open() { finding = true; render(); },
    replace(next) { text = next; render(); },
    key(key) {
      const target = views.find(node => node.tagName === 'INPUT');
      const event = {
        key, target, nativeEvent: {},
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
      };
      views.find(node => node.props.role === 'search').props.onKeyDown(event);
      render();
      return event;
    },
  };
}

test('Markdown preview finds rendered occurrences, keeps the selection, and returns focus on Escape', () => {
  const view = fixture('📁 文 **件号**\n\n再次 文 件号', '文 件号');
  assert.equal(view.indexCount(), 0);
  assert.equal(view.find('search'), undefined);
  assert.equal(view.paragraphs().length, 2);

  const sentinel = {};
  const otherHighlight = new Set([sentinel]);
  view.highlights.set('chat-find-match', otherHighlight);
  view.open();
  assert.ok(view.indexCount() > 0);
  assert.equal(view.document.activeElement, view.input());
  const [first] = view.ranges();
  assert.equal(view.ranges().length, 1);
  assert.equal(first.startContainer.data.slice(first.startOffset), '文 ');
  assert.equal(first.endContainer.parentElement.tagName, 'STRONG');
  assert.equal(first.endOffset, '件号'.length);
  const firstScroll = view.viewport().scrollTop;
  assert.ok(firstScroll > 0);

  const next = view.key('Enter');
  assert.ok(next.defaultPrevented && next.stopped);
  assert.equal(view.ranges().length, 1);
  const [second] = view.ranges();
  assert.notEqual(second, first);
  assert.equal(second.startContainer.data.slice(second.startOffset, second.endOffset), '文 件号');
  assert.ok(view.viewport().scrollTop > firstScroll);
  assert.equal(view.document.activeElement, view.input());
  assert.equal(view.highlights.get('chat-find-match'), otherHighlight);

  const esc = view.key('Escape');
  assert.ok(esc.defaultPrevented && esc.stopped);
  assert.equal(view.find('search'), undefined);
  assert.equal(view.ranges().length, 0);
  assert.deepEqual(view.focus.at(-1), [view.viewport(), true]);
  assert.deepEqual([...otherHighlight], [sentinel]);
});

test('replacing open Markdown disposes old ranges and finds newly rendered text', () => {
  const view = fixture('第一处 **目标**\n\n第二处 目标', '目标');
  view.open();
  const [original] = view.ranges();
  assert.ok(original);
  const scroll = view.viewport().scrollTop;

  // The previous offset is still valid, but now it falls in another paragraph without a match.
  view.replace('无\n\n后续正文已替换');
  assert.equal(view.ranges().length, 0);
  assert.equal(view.viewport().scrollTop, scroll, 'a stale offset must not scroll to an unrelated paragraph');
  assert.ok(view.find('search'));
  assert.equal(view.document.activeElement, view.input());

  view.replace('现在又有 **目标**');
  const [range] = view.ranges();
  assert.equal(view.ranges().length, 1);
  assert.notEqual(range, original);
  assert.equal(range.startContainer.data, '目标');
  assert.equal(view.document.activeElement, view.input());

  // A valid hit with identical displayed offsets must still be mapped to the new DOM.
  view.replace('现在还有 目标');
  const [sameOffset] = view.ranges();
  assert.equal(view.ranges().length, 1);
  assert.notEqual(sameOffset, range);
  assert.equal(sameOffset.startContainer.parentElement.tagName, 'P');
  assert.equal(sameOffset.startContainer.data.slice(sameOffset.startOffset, sameOffset.endOffset), '目标');
});

test('从第三段选中同一个词开始查找，继续查找才循环回到首段', () => {
  const view = fixture('目标甲\n\n目标乙\n\n目标丙', '目标');
  const third = view.paragraphs()[2].childNodes[0];
  const selection = view.document.getSelection();
  selection.rangeCount = 1;
  selection.getRangeAt = () => ({ startContainer: third, startOffset: 0 });
  view.open();
  assert.equal(view.ranges()[0].startContainer.data, '目标丙');
  view.key('Enter');
  assert.equal(view.ranges()[0].startContainer.data, '目标甲');
});
