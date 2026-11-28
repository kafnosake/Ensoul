const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
function load(relative, imports, globals) {
  const filename = path.join(renderer, relative);
  assert.ok(fs.existsSync(filename), relative + ' must provide the titlebar workspace picker');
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

const root = 'C:\\Projects\\Alpha';
const recent = 'C:\\Projects\\Beta';
function fixture() {
  let open = false;
  let workspace = root;
  let now = 1000;
  let tree;
  let refs;
  let effects;
  let cursor;
  const slots = [];
  const calls = [];
  const replies = [];
  const document = {};
  const element = name => ({ name, focus() { document.activeElement = this; } });
  const trigger = element('trigger');
  const input = element('input');
  const menu = element('menu');
  const folder = element('folder');
  const outside = element('outside');
  document.body = element('body');
  document.activeElement = outside;
  const owned = node => [trigger, input, menu, folder].includes(node);
  const container = { contains: owned };
  function send(...args) {
    calls.push(args);
    return new Promise((resolve, reject) => replies.push({ resolve, reject }));
  }
  const react = {
    Fragment: Symbol('fragment'),
    createElement(type, props, ...children) {
      if (props?.ref) {
        const target = type === 'input' ? input : props['aria-haspopup'] ? trigger :
          props.role === 'dialog' ? menu : container;
        refs.push(() => { props.ref.current = target; });
      }
      return { type, props: props ?? {}, children };
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: initial };
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useId() { return 'workspace-picker-' + cursor++; },
    useLayoutEffect(effect, deps) {
      const slot = slots[cursor++] ??= {};
      if (!slot.deps || !deps.every((dep, i) => Object.is(dep, slot.deps[i]))) {
        effects.push(() => {
          slot.cleanup?.();
          Object.assign(slot, { deps, cleanup: effect() });
        });
      }
    },
  };
  react.useEffect = react.useLayoutEffect;
  const globals = { document, Date: { now: () => now } };
  const translate = (key, vars = {}) => key.replace(/\{(\w+)\}/g, (_, name) => vars[name]);
  const { WorkspacePicker } = load('shell/WorkspacePicker.tsx', {
    react,
    '../core/api': { api: { workspace: { open: dir => send('open', dir), pick: () => send('pick') } } },
    '../core/i18n': { t: translate, useLang: () => ({ t: translate }) },
    '../ui/icons': { IconFolderOpen() {}, IconChevron() {} },
    '../panel/chat/imeKeys': load('panel/chat/imeKeys.ts', {}, globals),
  }, globals);
  function all(node) {
    if (Array.isArray(node)) return node.flatMap(all);
    return node?.props ? [node, ...all(node.children)] : [];
  }
  const find = predicate => all(tree).find(predicate);
  const control = name => find(node => node.props.className?.split(' ').includes(name));
  const field = () => find(node => node.type === 'input');
  const feedback = () => control('ws-pick-feedback')?.children.flat(Infinity).join('') ?? '';
  const visible = () => Boolean(control('ws-pick-menu'));
  const render = () => {
    cursor = 0;
    refs = [];
    effects = [];
    tree = WorkspacePicker({ workspace, recent: [recent, 'c:/projects/alpha/'], open, onOpenChange: value => { open = value; } });
    refs.forEach(attach => attach());
    effects.forEach(run => run());
  };
  const click = (name, focus) => {
    focus?.focus();
    control(name).props.onClick({});
    render();
  };
  function key(key, nativeEvent = {}, extra = {}) {
    const event = {
      defaultPrevented: false,
      stopped: false,
      key, nativeEvent, currentTarget: { value: field()?.props.value },
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      ...extra,
    };
    field()?.props.onKeyDown?.(event);
    if (!event.stopped) control('ws-pick').props.onKeyDown?.(event);
    render();
    return event;
  }
  async function settle(value, rejected = false) {
    const reply = replies.shift();
    assert.ok(reply, 'a workspace request is waiting');
    reply[rejected ? 'reject' : 'resolve'](value);
    await new Promise(resolve => setImmediate(resolve));
    render();
  }
  render();
  return {
    document, calls, outside, trigger, input, folder, control, field, visible, feedback, key, settle,
    clock(next) { now = next; },
    rootChanged(next) { workspace = next; render(); },
    show() { click('ws-pick-btn', trigger); },
    pick() { click('ws-pick-add', folder); },
    dismissOutside() { outside.focus(); click('ws-pick-mask'); },
    tabOutside() {
      outside.focus();
      control('ws-pick').props.onBlur({ relatedTarget: outside, currentTarget: container });
      render();
    },
    type(value) { field().props.onChange({ target: { value } }); render(); },
    compose(state) { field().props['onComposition' + state](); },
    clickCurrent() { find(node => node.props['aria-current'] === 'true').props.onClick({}); render(); },
    triggerRepeatRequest() {
      const { onClick } = control('ws-pick-add').props;
      onClick({});
      onClick({});
      render();
    },
  };
}

test('manual input survives an unchanged root and a rejected request, then closes on successful correction', async () => {
  const view = fixture();
  view.show();
  assert.equal(view.document.activeElement, view.input);
  assert.equal(view.control('ws-pick-menu').props.id, view.control('ws-pick-btn').props['aria-controls']);
  const bad = '  "C:\\Projects\\Not a directory"  ';
  view.type(bad);
  assert.equal(view.key('Enter').defaultPrevented, true);
  assert.deepEqual(view.calls, [['open', 'C:\\Projects\\Not a directory']]);
  await view.settle(root);
  assert.equal(view.visible(), true);
  assert.equal(view.field().props.value, bad);
  assert.match(view.feedback(), /未切换/);

  view.type(recent);
  view.key('Enter');
  await view.settle(new Error("Error invoking remote method 'ws:open': Error: 请先结束当前任务"), true);
  assert.equal(view.field().props.value, recent);
  assert.match(view.feedback(), /请先结束当前任务/);
  assert.doesNotMatch(view.feedback(), /remote method|Error:/);
  view.key('Enter');
  view.rootChanged(recent); // The workspace broadcast can arrive ahead of the IPC return.
  assert.equal(view.visible(), true);
  await view.settle(recent);
  assert.equal(view.visible(), false);
  assert.equal(view.document.activeElement, view.trigger);
});

test('canceling the folder dialog preserves input and a shared pending gate suppresses concurrent attempts', async () => {
  const view = fixture();
  view.show();
  view.type(recent);
  view.triggerRepeatRequest();
  view.key('Enter');
  assert.deepEqual(view.calls, [['pick']]);
  await view.settle(null);
  assert.equal(view.visible(), true);
  assert.equal(view.field().props.value, recent);
  assert.equal(view.feedback(), '');
  view.pick();
  await view.settle('c:/projects/alpha/');
  assert.equal(view.visible(), false);
  assert.equal(view.document.activeElement, view.trigger);
  view.show();
  view.pick();
  await view.settle(recent);
  assert.equal(view.visible(), false);
  assert.equal(view.document.activeElement, view.trigger);
});

test('current directory short-circuits and Enter and Escape let the IME confirm its candidate', () => {
  const view = fixture();
  view.show();
  view.clickCurrent();
  assert.equal(view.visible(), false);
  assert.deepEqual(view.calls, []);
  view.show();
  view.type('  "c:/projects/alpha/"  ');
  view.compose('Start');
  assert.equal(view.key('Enter', { isComposing: true }).defaultPrevented, false);
  assert.equal(view.key('Escape', {}, { keyCode: 229 }).defaultPrevented, false);
  view.compose('End');
  assert.equal(view.key('Enter').defaultPrevented, false);
  assert.equal(view.visible(), true);
  view.clock(1060);
  view.key('Enter');
  assert.equal(view.visible(), false);
  assert.equal(view.document.activeElement, view.trigger);
  assert.deepEqual(view.calls, []);
});

test('Escape dismisses a pending attempt and an old response cannot close a reopened chooser or steal focus', async () => {
  const view = fixture();
  view.show();
  view.pick();
  assert.equal(view.key('Escape').defaultPrevented, true);
  assert.equal(view.document.activeElement, view.trigger);
  view.show();
  view.outside.focus();
  await view.settle(recent);
  assert.equal(view.visible(), true);
  assert.equal(view.document.activeElement, view.outside);
  view.dismissOutside();
  assert.equal(view.visible(), false);
  assert.equal(view.document.activeElement, view.outside);
});

test('moving focus to another titlebar control dismisses the chooser without moving that focus back', () => {
  const view = fixture();
  view.show();
  view.tabOutside();
  assert.equal(view.visible(), false);
  assert.equal(view.document.activeElement, view.outside);
});

test('the real main shell keeps the folder selector out of the branding image and still blocks other titlebar commands', () => {
  const shell = fs.readFileSync(path.join(renderer, 'shell/MainShell.tsx'), 'utf8');
  assert.match(shell, /<div className="brand">/);
  assert.match(shell, /<span className="brand-mark" role="img"/);
  assert.match(shell, /<WorkspacePicker\b[\s\S]*?open=\{pickOpen\}/);
  assert.match(shell, /<QuickOpenControl workspace=\{ws\?\.workspace\} blocked=\{showSettings \|\| pickOpen \|\| Boolean\(drag\)\}/);
  const chrome = fs.readFileSync(path.join(renderer, 'ui/styles/chrome.css'), 'utf8');
  assert.match(chrome, /\.ws-pick-menu\s*\{[^}]*max-height:[^;]*100vh[^}]*overflow-y:\s*auto/);
});
