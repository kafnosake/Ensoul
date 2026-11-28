const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
function load(relative, imports, globals) {
  const filename = path.join(renderer, relative);
  assert.ok(fs.existsSync(filename), relative + ' must provide the quick-open control');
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

function fixture() {
  let workspace = 'project-a';
  let blocked = false;
  let currentRoot = workspace;
  let activePanel = 'pointer-panel';
  let otherLayer = false;
  let slots = [];
  let cursor;
  let effects;
  let tree;
  let wasOpen = false;
  const focus = [];
  class HTMLElement {
    constructor(id, panelId) {
      this.id = id;
      this.dataset = panelId ? { panelId } : {};
      this.isConnected = true;
      this.tabIndex = 0;
    }
    focus(options) {
      document.activeElement = this;
      focus.push([this.id, options?.preventScroll]);
    }
    getClientRects() { return [{}]; }
    matches() { return false; }
    closest() { return this.dataset.panelId ? this : null; }
  }
  const origin = new HTMLElement('editor', 'focus-panel');
  const buttonElement = new HTMLElement('title-button');
  const search = new HTMLElement('tree-search');
  search.matches = selector => selector === '.ft-filter';
  const close = new HTMLElement('dialog-close');
  const dialogElement = new HTMLElement('dialog');
  dialogElement.contains = node => node === search || node === close || node === dialogElement;
  dialogElement.querySelectorAll = () => [close, search];
  const modal = new HTMLElement('other-overlay');
  const document = {
    body: new HTMLElement('body'),
    activeElement: origin,
    querySelectorAll: selector => selector.includes('aria-modal') && otherLayer ? [modal] : [],
  };
  const window = Object.assign(new EventTarget(), {
    getComputedStyle: element => ({ visibility: element.visibility ?? 'visible' }),
  });
  const react = {
    Fragment: Symbol(),
    createElement(type, props, ...children) {
      props ??= {};
      if (props.ref) {
        if (props.role === 'dialog') props.ref.current = dialogElement;
        if (type === 'button' && props['aria-haspopup'] === 'dialog') props.ref.current = buttonElement;
      }
      return { type, props, children };
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(init) {
      const slot = slots[cursor++] ??= { value: typeof init === 'function' ? init() : init };
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useId() { return 'quick-open-' + cursor++; },
    useEffect(effect, deps) {
      const slot = slots[cursor++] ??= {};
      if (!slot.deps || !deps.every((dep, i) => Object.is(dep, slot.deps[i]))) {
        effects.push(() => {
          slot.cleanup?.();
          Object.assign(slot, { deps, cleanup: effect() });
        });
      }
    },
  };
  react.useLayoutEffect = react.useEffect;
  function FileTree() {}
  window.document = document;
  const globals = { HTMLElement, Element: HTMLElement, document, window, Date: { now: () => 1000 } };
  const { QuickOpenControl } = load('shell/QuickOpenControl.tsx', {
    react,
    'react-dom': { createPortal: (body, target) => { assert.equal(target, document.body); return body; } },
    '../panel/FileTree': { FileTree },
    '../panel/chat/imeKeys': load('panel/chat/imeKeys.ts', {}, globals),
    '../core/useWorkspace': { workspaceNow: () => ({ workspace: currentRoot }) },
    '../core/i18n': { useLang: () => ({ t: value => value }) },
    '../ui/active-panel': { activePanelId: () => activePanel },
    '../ui/shortcut-layers': load('ui/shortcut-layers.ts', {}, globals),
    '../ui/icons': { IconSearch() {}, IconClose() {} },
    '../ui/styles/quick-open.css': {},
  }, globals);
  const getTree = () => all(tree).find(node => node.type === FileTree);
  const getButton = () => all(tree).find(node => node.props['aria-haspopup'] === 'dialog');
  const getDialog = () => all(tree).find(node => String(node.props['aria-modal']) === 'true');
  const render = () => {
    cursor = 0;
    effects = [];
    tree = QuickOpenControl({ workspace, blocked });
    const opened = Boolean(getTree());
    if (opened && !wasOpen) search.focus({ preventScroll: true }); // FileTree owns input focus on mount.
    wasOpen = opened;
    for (const effect of effects) effect();
  };
  function dispatch(type, { prevented = false, consumed = false, ...props } = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), props);
    Object.defineProperty(event, 'target', { value: document.activeElement });
    if (prevented) event.preventDefault();
    if (!consumed) window.dispatchEvent(event);
    render();
    return event;
  }
  render();
  return {
    origin, buttonElement, search, close, focus, document,
    tree: getTree, button: getButton, dialog: getDialog,
    key: (key, props = {}) => dispatch('keydown', { key, ...props }),
    compose: type => dispatch('composition' + type),
    clickTitle() {
      const button = getButton();
      button.props.onPointerDown?.({});
      document.activeElement = buttonElement;
      button.props.onClick({ currentTarget: buttonElement, detail: 1 });
      render();
    },
    setRoot(next) { workspace = currentRoot = next; render(); },
    setBlocked(value) { blocked = value; render(); },
    setLayer(value) { otherLayer = value; },
    setActive(value) { activePanel = value; },
    openedFile() { getTree().props.onOpened(); render(); },
    rerender: render,
    unmount() {
      for (const slot of slots) slot?.cleanup?.();
      slots = [];
    },
  };
}

test('Ctrl-or-Command+P opens from the actual focused panel; repeat is ignored and toggling restores focus', () => {
  const view = fixture();
  assert.equal(view.key('p', { ctrlKey: true }).defaultPrevented, true);
  assert.equal(view.tree().props.quickOpen, true);
  assert.equal(view.tree().props.from, 'focus-panel');
  assert.equal(view.dialog().props.id, view.button().props['aria-controls']);
  assert.equal(view.document.activeElement, view.search);
  assert.equal(view.key('p', { ctrlKey: true, repeat: true }).defaultPrevented, true);
  assert.ok(view.tree());
  assert.equal(view.key('P', { metaKey: true }).defaultPrevented, true);
  assert.equal(view.tree(), undefined);
  assert.equal(view.document.activeElement, view.origin);
  assert.deepEqual(view.focus, [['tree-search', true], ['editor', true]]);
});

test('titlebar opening retains the source before the button receives focus; Escape restores the button', () => {
  const view = fixture();
  assert.equal(view.button().props['aria-label'], '快速打开文件');
  view.clickTitle();
  assert.equal(view.tree().props.from, 'focus-panel');
  view.key('Escape');
  assert.equal(view.tree(), undefined);
  assert.equal(view.document.activeElement, view.buttonElement);
});

test('a successful file open leaves the destination focus intact and old callbacks cannot close a new sheet', () => {
  const view = fixture();
  view.key('p', { ctrlKey: true });
  const oldReply = view.tree().props.onOpened;
  const destination = { id: 'new-editor' };
  view.document.activeElement = destination;
  view.openedFile();
  assert.equal(view.document.activeElement, destination);
  view.document.activeElement = view.origin;
  view.key('p', { ctrlKey: true });
  oldReply();
  view.rerender();
  assert.ok(view.tree());
  assert.ok(!view.focus.some(([id]) => id === 'editor'));
});

test('workspace changes close the old sheet without reviving its focus', () => {
  const view = fixture();
  view.key('p', { ctrlKey: true });
  const oldReply = view.tree().props.onOpened;
  view.setRoot('project-b');
  assert.equal(view.tree(), undefined);
  assert.ok(!view.focus.some(([id]) => id === 'editor'));
  view.document.activeElement = view.origin;
  view.key('p', { ctrlKey: true });
  oldReply();
  view.rerender();
  assert.ok(view.tree());
});

test('existing dialogs, consumed key events and composition keep their shortcuts', () => {
  const view = fixture();
  view.setBlocked(true);
  assert.equal(view.key('p', { ctrlKey: true }).defaultPrevented, false);
  assert.equal(view.tree(), undefined);
  view.setBlocked(false);
  view.setLayer(true);
  assert.equal(view.key('p', { ctrlKey: true }).defaultPrevented, false);
  assert.equal(view.tree(), undefined);
  view.setLayer(false);
  view.key('p', { ctrlKey: true, prevented: true });
  assert.equal(view.tree(), undefined);
  assert.equal(view.key('p', { ctrlKey: true, isComposing: true }).defaultPrevented, false);
  view.compose('start');
  assert.equal(view.key('p', { ctrlKey: true }).defaultPrevented, false);
  view.compose('end');
  assert.equal(view.key('p', { ctrlKey: true }).defaultPrevented, true);
  view.compose('start');
  assert.equal(view.key('Escape').defaultPrevented, false);
  view.compose('end');
  assert.equal(view.key('Escape', { consumed: true }).defaultPrevented, false); // FileTree owns the candidate confirmation.
  assert.ok(view.tree());
  assert.equal(view.key('Escape').defaultPrevented, true);
  assert.equal(view.tree(), undefined);
  view.unmount();
  assert.equal(view.key('p', { ctrlKey: true }).defaultPrevented, false);
});

test('the file-opening control is in the main titlebar only', () => {
  const read = name => fs.readFileSync(path.join(renderer, 'shell', name + '.tsx'), 'utf8');
  assert.ok(/className="titlebar-actions">[\s\S]{0,350}<QuickOpenControl\b/.test(read('MainShell')), 'main titlebar owns QuickOpenControl');
  assert.doesNotMatch(read('FloatingShell'), /QuickOpenControl/);
  assert.doesNotMatch(read('WidgetShell'), /QuickOpenControl/);
});
