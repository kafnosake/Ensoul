const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
function load(relative, imports, globals) {
  const filename = path.join(renderer, relative);
  assert.ok(fs.existsSync(filename), relative + ' must provide file text search');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React, esModuleInterop: true },
    fileName: filename,
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    ...globals, exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected import ' + name);
      return imports[name];
    },
  }, { filename });
  return exports;
}

function all(node) {
  if (Array.isArray(node)) return node.flatMap(all);
  return node?.props ? [node, ...all(node.children)] : [];
}
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node?.props) return textOf(node.children);
  return ['string', 'number'].includes(typeof node) ? String(node) : '';
}

function fixture(initialText = '', initialQuery, initialOffset) {
  let source = initialText;
  let documentVersion = null;
  let tree;
  let cursor;
  let pending;
  let dirty;
  let now = 1000;
  let selections = 0;
  let closes = 0;
  const slots = [];
  const matches = [];
  const focus = [];
  const inputElement = {
    focus: options => focus.push(options?.preventScroll === true),
    select: () => selections++,
  };
  const useEffect = (effect, deps) => {
    const slot = slots[cursor++] ??= {};
    if (!slot.deps || !deps.every((dep, index) => Object.is(dep, slot.deps[index]))) {
      pending.push(() => {
        slot.cleanup?.();
        Object.assign(slot, { deps, cleanup: effect() });
      });
    }
  };
  const react = {
    createElement(type, props, ...children) {
      props ??= {};
      if (props.ref && type === 'input') props.ref.current = inputElement;
      return { type, props, children };
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, update => {
        const value = typeof update === 'function' ? update(slot.value) : update;
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
      }];
    },
    useMemo(fn, deps) {
      const slot = slots[cursor++] ??= {};
      if (!slot.deps || !deps.every((dep, index) => Object.is(dep, slot.deps[index]))) Object.assign(slot, { deps, value: fn() });
      return slot.value;
    },
    useEffect, useLayoutEffect: useEffect,
  };
  const globals = { Date: { now: () => now } };
  const { FileFindBar, findFileMatches } = load('ui/FileFindBar.tsx', {
    react,
    '../panel/chat/imeKeys': load('panel/chat/imeKeys.ts', {}, globals),
    '../core/i18n': { useLang: () => ({ t: value => value }) },
    './icons': { IconSearch() {}, IconClose() {}, IconChevron() {} },
  }, globals);
  const input = () => all(tree).find(node => node.type === 'input');
  const button = name => all(tree).find(node => node.type === 'button' && node.props['aria-label'] === name);
  function render() {
    let tries = 0;
    do {
      assert.ok(++tries < 5, 'render must settle');
      dirty = false;
      cursor = 0;
      pending = [];
      tree = FileFindBar({
        text: source, initialQuery, initialOffset, documentVersion,
        onMatch: value => { matches.push(value ? { start: value.start, end: value.end } : null); },
        onClose: () => closes++,
      });
      if (!dirty) for (const effect of pending) effect();
    } while (dirty);
  }
  render();
  return {
    find: (text, query) => Array.from(findFileMatches(text, query), match => ({ start: match.start, end: match.end })),
    tree: () => tree, button, input, focus, matches,
    selections: () => selections,
    closes: () => closes,
    status: () => textOf(all(tree).find(node => node.props.role === 'status')),
    change(value) {
      const target = { value };
      input().props.onChange({ currentTarget: target, target });
      render();
    },
    key(key, extras = {}) {
      const event = {
        key, target: inputElement, nativeEvent: {},
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        ...extras,
      };
      (input().props.onKeyDown ?? tree.props.onKeyDown)(event);
      render();
      return event;
    },
    compose(type, value) {
      input().props['onComposition' + type]({ currentTarget: { value } });
      render();
    },
    update(text, revision = documentVersion) { source = text; documentVersion = revision; render(); },
    click(name) { button(name).props.onClick(); render(); },
    advance(ms) { now += ms; },
  };
}

test('file search returns literal case-insensitive UTF-16 coordinates without blending raw whitespace', () => {
  const { find } = fixture();
  assert.deepEqual(find('İ🧪 A+B (Ω)\r\na+b (ω)\nother', 'a+b (ω)'), [{ start: 4, end: 11 }, { start: 13, end: 20 }]);
  assert.deepEqual(find('x\r\ny\r\nz', '\r\n'), [{ start: 1, end: 3 }, { start: 4, end: 6 }]);
  assert.deepEqual(find('alpha\nbeta alpha   beta', 'alpha beta'), []);
  assert.deepEqual(find('base\nnew', 'basenew'), []);
  assert.deepEqual(find('a🙂 b', '🙂'), [{ start: 1, end: 3 }]);
  assert.deepEqual(find('[x] [x]', '[x]'), [{ start: 0, end: 3 }, { start: 4, end: 7 }]);
  assert.deepEqual(find('a b', ' '), [{ start: 1, end: 2 }]);
  assert.deepEqual(find('anything', ''), []);
});

test('prefilled search focuses and selects its input; keyboard and buttons cycle the real matches', () => {
  const view = fixture('hit HIT Hit', 'hit');
  assert.equal(view.tree().props.className, 'file-find-bar');
  assert.equal(view.input().props.value, 'hit');
  assert.equal(view.status(), '1 / 3');
  assert.deepEqual(view.focus, [true]);
  assert.equal(view.selections(), 1);
  assert.equal(view.key('f', { ctrlKey: true }).prevented, true);
  assert.equal(view.key('F', { metaKey: true }).prevented, true);
  assert.equal(view.selections(), 3);
  assert.equal(view.key('Enter', { shiftKey: true }).prevented, true);
  assert.equal(view.status(), '3 / 3');
  view.click('下一个匹配项');
  assert.equal(view.status(), '1 / 3');
  view.key('Enter');
  assert.equal(view.status(), '2 / 3');
  view.click('上一个匹配项');
  assert.equal(view.status(), '1 / 3');
  assert.deepEqual(view.matches, [
    { start: 0, end: 3 }, { start: 8, end: 11 }, { start: 0, end: 3 },
    { start: 4, end: 7 }, { start: 0, end: 3 },
  ]);
  view.key('Escape');
  assert.equal(view.closes(), 1);
});

test('a prefilled search starts at the selected occurrence, even deep in a long file', () => {
  const text = Array.from({ length: 64 }, (_, index) => 'keyword at line ' + (index + 1)).join('\n');
  const offset = text.indexOf('keyword at line 30');
  const view = fixture(text, 'keyword', offset);
  assert.equal(view.status(), '30 / 64');
  assert.deepEqual(view.matches, [{ start: offset, end: offset + 7 }]);
});

test('the initial offset survives a deferred index and is consumed before manual navigation', () => {
  const text = 'hit first\n\nhit selected\n\nhit last';
  const selected = text.indexOf('hit selected');
  const last = text.indexOf('hit last');
  const view = fixture('', 'hit', selected + 1);
  assert.equal(view.status(), '没有匹配的内容');
  assert.deepEqual(view.matches, []);
  const index = {};
  view.update(text, index);
  assert.equal(view.status(), '2 / 3');
  assert.deepEqual(view.matches, [{ start: selected, end: selected + 3 }]);
  view.key('Enter');
  assert.equal(view.status(), '3 / 3');
  assert.deepEqual(view.matches.at(-1), { start: last, end: last + 3 });

  view.update(text, {});
  assert.equal(view.status(), '3 / 3');
  assert.deepEqual(view.matches.slice(-2), [{ start: last, end: last + 3 }, { start: last, end: last + 3 }]);

  view.update('new\n' + text);
  assert.equal(view.status(), '3 / 3');
  assert.deepEqual(view.matches.at(-1), { start: last + 4, end: last + 7 });
});

test('editing the original keyword gives up its pending offset before results arrive', () => {
  const view = fixture('', 'hit', 20);
  view.change('different');
  view.change('hit');
  view.update('hit first\n-----------hit second');
  assert.equal(view.status(), '1 / 2');
  assert.deepEqual(view.matches, [{ start: 0, end: 3 }]);
});

test('a refreshed file keeps the same occurrence when text was added ahead of it', () => {
  const original = 'hit first\nhit chosen\nhit third';
  const view = fixture(original, 'hit');
  view.key('Enter');
  const offset = original.indexOf('hit chosen');
  assert.deepEqual(view.matches.at(-1), { start: offset, end: offset + 3 });
  const added = 'hit added above\n----------\n';
  view.update(added + original);
  const moved = offset + added.length;
  assert.equal(view.status(), '3 / 4');
  assert.deepEqual(view.matches.at(-1), { start: moved, end: moved + 3 });

  view.update((added + original).replace('hit chosen\n', ''));
  assert.equal(view.status(), '3 / 3');
  assert.deepEqual(view.matches.at(-1), { start: moved, end: moved + 3 });
});

test('empty or unchanged ranges never replay callback just because the host rerenders', () => {
  const view = fixture('there is one hit');
  assert.deepEqual(view.matches, []);
  view.change('hit');
  const one = { start: 13, end: 16 };
  assert.deepEqual(view.matches, [one]);
  view.update('there is one HIT');
  view.change('HIT');
  view.key('Enter');
  assert.deepEqual(view.matches, [one]);
  view.change('missing');
  assert.equal(view.status(), '没有匹配的内容');
  view.update('still no result');
  view.change('different missing');
  view.change('');
  assert.deepEqual(view.matches, [one, null]);
});

test('IME candidate confirmation neither navigates nor closes, then deliberate Enter and Escape work', () => {
  const view = fixture('测试一 测试二');
  view.compose('Start');
  view.change('ceshi');
  assert.equal(view.input().props.value, 'ceshi');
  assert.equal(view.status(), '');
  assert.equal(view.key('Escape').prevented, undefined);
  assert.equal(view.key('Enter', { keyCode: 229 }).prevented, undefined);
  assert.equal(view.closes(), 0);
  assert.deepEqual(view.matches, []);
  view.compose('End', '测试');
  assert.equal(view.status(), '1 / 2');
  view.key('Enter');
  assert.equal(view.status(), '1 / 2');
  view.key('Enter');
  assert.equal(view.status(), '2 / 2');
  view.compose('Start');
  view.compose('End', '测试');
  view.key('Escape');
  assert.equal(view.closes(), 0);
  view.advance(51);
  assert.equal(view.key('Escape').prevented, true);
  assert.equal(view.closes(), 1);
  view.click('关闭查找');
  assert.equal(view.closes(), 2);
});
