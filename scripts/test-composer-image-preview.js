'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const chat = path.resolve(__dirname, '../src/renderer/panel/chat');
const imageA = 'data:image/png;base64,AAA';
const imageB = 'data:image/png;base64,BBB';
const composerPath = path.join(chat, 'Composer.tsx');
const composer = fs.readFileSync(composerPath, 'utf8');

function load(filename, modules) {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, require: name => {
    assert.ok(name in modules, `Unexpected renderer dependency: ${name}`);
    return modules[name];
  } }, { filename });
  return exports;
}

function find(tree, matches) {
  if (Array.isArray(tree)) return tree.map(node => find(node, matches)).find(Boolean);
  if (!tree?.props) return undefined;
  if (matches(tree)) return tree;
  return find(tree.children, matches);
}

function fixture(shots) {
  assert.ok(/<DraftImageStrip\b/.test(composer), 'The Composer must render an interactive pending image strip');
  const surface = { id: 'same-panel-id' };
  const focus = [];
  const removals = [];
  const slots = [];
  let index;
  let effects;
  let tree;
  const target = (name, props = {}) => ({
    isConnected: true,
    focus: options => focus.push([name, options?.preventScroll]),
    ...props,
  });
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useRef(value) { return slots[index++] ??= { current: value }; },
    useState(initial) {
      const address = index++;
      if (!(address in slots)) slots[address] = initial;
      return [slots[address], update => { slots[address] = typeof update === 'function' ? update(slots[address]) : update; }];
    },
    useLayoutEffect(effect, deps) {
      const previous = slots[index];
      slots[index++] = deps;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) effects.push(effect);
    },
  };
  const { DraftImageStrip } = load(path.join(chat, 'DraftImageStrip.tsx'), {
    react,
    'react-dom': { createPortal: (element, mount) => ({ type: 'portal', props: { mount }, children: [element] }) },
    '../../../shared/i18n': { t: (message, vars = {}) => message.replace(/\{(\w+)\}/g, (_, key) => vars[key]) },
    './imeKeys': load(path.join(chat, 'imeKeys.ts'), {}),
  });
  function render() {
    index = 0;
    effects = [];
    tree = DraftImageStrip({ shots, onRemove: item => removals.push(item) });
    const close = find(tree, node => node.props['aria-label'] === '关闭预览');
    if (close?.props.ref) close.props.ref.current = target('close');
    effects.forEach(effect => effect());
  }
  const byLabel = label => find(tree, node => node.props['aria-label'] === label);
  const dialog = () => find(tree, node => node.props.role === 'dialog');
  const opener = target('opener', { closest: selector => selector === '.panel-surface' ? surface : null });
  render();
  return {
    byLabel, dialog, focus, opener, removals, surface,
    mount: () => find(tree, node => node.type === 'portal')?.props.mount,
    image: () => find(dialog(), node => node.type === 'img')?.props.src,
    position: () => find(dialog(), node => node.props['aria-live'] === 'polite')?.children[0],
    stage: () => find(dialog(), node => node.props.className === 'draft-image-preview-stage'),
    open(label) { byLabel(label).props.onClick({ currentTarget: opener }); render(); },
    click(label) { byLabel(label).props.onClick(); render(); },
    key(key, extras = {}) {
      const event = { key, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extras };
      dialog().props.onKeyDown(event);
      render();
      return event.defaultPrevented === true;
    },
  };
}

test('待发缩略图在所属面板打开原图并按位置区分重复项', () => {
  const images = [imageA, imageB, imageA];
  const one = fixture(images);
  const two = fixture([imageB]);
  const trigger = one.byLabel('预览第 3 张图片');
  assert.equal(trigger.type, 'button');
  assert.equal(trigger.props.type, 'button');
  one.open('预览第 3 张图片');
  assert.equal(one.mount(), one.surface);
  assert.equal(two.dialog(), undefined);
  assert.equal(one.image(), imageA);
  assert.equal(one.position(), '第 3 张，共 3 张');
  assert.deepEqual(one.focus, [['close', true]]);
  assert.equal(one.key('ArrowLeft'), true);
  assert.equal(one.image(), imageB);
  one.click('下一张图片');
  assert.equal(one.position(), '第 3 张，共 3 张');
  assert.equal(one.key('Escape', { nativeEvent: { isComposing: true } }), false);
  assert.equal(one.key('Escape'), true);
  assert.equal(one.dialog(), undefined);
  assert.deepEqual(one.focus.at(-1), ['opener', true]);
  assert.deepEqual(one.removals, []);
  assert.deepEqual(images, [imageA, imageB, imageA]);
});

test('预览对话框保留键盘焦点，点图时仍能继续用方向键', () => {
  const view = fixture([imageA, imageB]);
  view.open('预览第 1 张图片');
  const focus = [];
  const previous = { focus: () => focus.push('previous') };
  const next = { focus: () => focus.push('next') };
  const close = { focus: () => focus.push('close') };
  const currentTarget = { querySelectorAll: () => [previous, next, close] };
  assert.equal(view.key('Tab', { target: close, currentTarget }), true);
  assert.equal(view.key('Tab', { target: previous, currentTarget, shiftKey: true }), true);
  assert.deepEqual(focus, ['previous', 'close']);

  const click = { button: 0, preventDefault() { this.defaultPrevented = true; } };
  view.stage().props.onMouseDown?.(click);
  assert.equal(click.defaultPrevented, true, 'prevent focusing the document body when the image is clicked');
  assert.equal(view.key('ArrowRight'), true);
  assert.equal(view.image(), imageB);
});

test('主聊天切换工作区会重新挂载待发图片预览', () => {
  const syntax = ts.createSourceFile(composerPath, composer, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  function findStrip(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(syntax) === 'DraftImageStrip') return node;
    return ts.forEachChild(node, findStrip);
  }
  const key = findStrip(syntax)?.attributes.properties.find(prop => prop.name?.getText(syntax) === 'key');
  assert.ok(key?.initializer?.expression, 'The strip instance needs a workspace-specific key');
  const expression = ts.transpile(key.initializer.expression.getText(syntax), { target: ts.ScriptTarget.ES2022 });
  const panel = { id: 'same-panel', createdAt: 1 };
  const keyIn = workspace => vm.runInNewContext(expression, { ws: { workspace }, panel, hostKey: 'main' });
  assert.notEqual(keyIn('workspace-one'), keyIn('workspace-two'));
});

test('移除按钮独立于预览，关闭时跳过已卸载的缩略图', () => {
  const view = fixture([imageA]);
  const remove = view.byLabel('移除第 1 张图片');
  assert.equal(remove.type, 'button');
  view.click('移除第 1 张图片');
  assert.deepEqual(view.removals, [0]);
  assert.equal(view.dialog(), undefined);
  view.open('预览第 1 张图片');
  assert.equal(view.byLabel('下一张图片'), undefined);
  view.opener.isConnected = false;
  view.click('关闭预览');
  assert.equal(view.dialog(), undefined);
  assert.deepEqual(view.focus, [['close', true]]);
});
