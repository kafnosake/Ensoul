const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
const composerPath = path.join(renderer, 'panel/chat/Composer.tsx');
const composer = ts.createSourceFile(composerPath, fs.readFileSync(composerPath, 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const transpile = text => ts.transpileModule(text, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise(setImmediate);

function find(node, predicate) {
  return predicate(node) ? node : ts.forEachChild(node, child => find(child, predicate));
}

function chip({ info, modelStatus = 'loading', lockedModel = false }) {
  const button = find(composer, node => ts.isJsxElement(node) &&
    node.openingElement.tagName.getText(composer) === 'button' &&
    node.openingElement.attributes.getText(composer).includes('model-chip'));
  assert.ok(button, 'Composer renders its own model trigger');
  const labels = ['modelLabel', 'modelHint'].map(name =>
    find(composer, node => ts.isVariableDeclaration(node) && node.name.getText(composer) === name)).filter(Boolean);
  return vm.runInNewContext(transpile('(() => {\n' + labels.map(label => 'const ' + label.getText(composer) + ';\n').join('') +
    'return (' + button.getText(composer) + ');\n})()'), {
    React: { createElement(type, props, ...children) { return { type, props, children }; } },
    info, modelStatus, panel: { lockedModel }, modelBtn: { current: null }, modelOpen: false,
    modelListId: 'models-1', models: false, setModels() {}, toggleModels() {}, t: text => text,
  });
}

const snapshot = (panel, ...models) => ({
  workspace: '/fixture', panels: { [panel.id]: panel },
  models: Object.fromEntries(models),
});
const model = (pick, model, hasKey = true) => ({ pick, model, hasKey });
const receipt = (pick, name, hasKey = true) => ({ pick, name, hasKey, provider: 'Fixture', think: '' });
const alpha = { id: 'alpha', createdAt: 101 };
const beta = { id: 'beta', createdAt: 202 };

function fixture({ initial = null, missingBridge = false } = {}) {
  const filename = path.join(renderer, 'panel/chat/useComposerModel.ts');
  assert.ok(fs.existsSync(filename), 'Composer needs a scoped model state rather than the window model fallback');
  const slots = [];
  let cursor;
  let effects;
  let ws = initial;
  const reads = [];
  const matches = (a, b) => a && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useMemo(create, deps) {
      const slot = slots[cursor++] ??= {};
      if (!matches(slot.deps, deps)) Object.assign(slot, { deps, value: create() });
      return slot.value;
    },
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useEffect(run, deps) {
      const slot = slots[cursor++] ??= {};
      if (matches(slot.deps, deps)) return;
      effects.push(() => {
        slot.cleanup?.();
        Object.assign(slot, { deps, cleanup: run() });
      });
    },
  };
  react.useLayoutEffect = react.useEffect;
  const api = { model: missingBridge ? undefined : { get(id) {
    const reply = deferred();
    reads.push({ id, ...reply });
    return reply.promise;
  } } };
  const exports = {};
  const modules = { react, '../../core/api': { api }, '../../core/useWorkspace': { workspaceNow: () => ws } };
  vm.runInNewContext(transpile(fs.readFileSync(filename, 'utf8')), { exports,
    require(name) { assert.ok(Object.hasOwn(modules, name), 'unexpected import ' + name); return modules[name]; },
  }, { filename });
  function render(panel = alpha) {
    cursor = 0;
    effects = [];
    const view = exports.useComposerModel(ws, panel, 'main');
    effects.forEach(run => run());
    return view;
  }
  return { render, reads, broadcast(value) { ws = value; } };
}

test('模型按钮加载期间不显示没配模型或缺密钥；只在真实回执缺密钥时标红', () => {
  const loading = chip({ modelStatus: 'loading' });
  assert.doesNotMatch(loading.props.className, /is-bare/);
  assert.equal(loading.children.find(child => child?.props?.className === 'chip-name').children[0], '正在读取模型…');
  assert.equal(loading.props['aria-busy'], true);
  assert.equal(loading.props['aria-haspopup'], 'dialog');
  const failure = chip({ modelStatus: 'unavailable' });
  assert.doesNotMatch(failure.props.className, /is-bare/);
  assert.equal(failure.children.find(child => child?.props?.className === 'chip-name').children[0], '无法读取模型');
  const missing = chip({ info: model('fixture::one', 'Model One', false), modelStatus: 'ready' });
  assert.match(missing.props.className, /is-bare/);
});

test('模型名即使在窄栏被隐藏，悬停和无障碍名字也能读到实际模型与状态', () => {
  const unlocked = chip({ info: model('fixture::nova', 'Nova 4'), modelStatus: 'ready' });
  assert.match(unlocked.props.title, /Nova 4.*换模型/);
  assert.match(unlocked.props['aria-label'], /Nova 4/);

  const locked = chip({ info: model('fixture::raw-model', '', false), modelStatus: 'ready', lockedModel: true });
  assert.equal(locked.props.disabled, true);
  assert.match(locked.props.title, /fixture::raw-model.*由角色卡指定.*没配密钥/);
  assert.match(locked.props['aria-label'], /fixture::raw-model.*由角色卡指定.*没配密钥/);
});

test('model popover follows its trigger and a late close cannot dismiss a different panel’s picker', () => {
  const modelList = find(composer, node => ts.isJsxSelfClosingElement(node)
    && node.tagName.getText(composer) === 'ModelList');
  const settings = find(composer, node => ts.isJsxSelfClosingElement(node)
    && node.tagName.getText(composer) === 'ComposerModelSettings');
  const declarations = ['modelLayer', 'modelOpen', 'toggleModels', 'closeModelLayer', 'openModelSettings'].map(name =>
    find(composer, node => ts.isVariableDeclaration(node) && node.name.getText(composer) === name));
  assert.ok(modelList && settings && declarations.every(Boolean));
  const program = transpile('(() => {\n' + declarations.map(node => 'const ' + node.getText(composer) + ';').join('\n')
    + '\nreturn { toggleModels, menu: modelOpen ? (' + modelList.getText(composer) + ') : null,'
    + 'settings: modelLayer?.kind === "settings" ? (' + settings.getText(composer) + ') : null };\n})()');
  let models = null;
  const scopeA = {};
  const scopeB = {};
  const anchor = {};
  const applyModel = () => {};
  const render = modelScope => vm.runInNewContext(program, {
    React: { createElement(type, props) { return props; } },
    panel: { id: modelScope === scopeA ? 'alpha' : 'beta' }, models, modelScope,
    modelListId: 'models-1', ModelList() {}, ComposerModelSettings() {}, modelBtn: { current: anchor }, applyModel,
    ws: { workspace: '/project' },
    setModels(update) { models = update(models); },
  });

  assert.equal(render(scopeA).menu, null);
  render(scopeA).toggleModels({ detail: 0 });
  const old = render(scopeA).menu;
  assert.equal(old.id, 'models-1');
  assert.equal(old.anchor, anchor);
  assert.equal(old.focusOnOpen, true);
  assert.equal(old.onModelChanged, applyModel);
  assert.equal(render(scopeB).menu, null);
  render(scopeB).toggleModels({ detail: 1 });
  assert.equal(render(scopeB).menu.focusOnOpen, false);
  old.onClose();
  assert.equal(render(scopeB).menu.panelId, 'beta');
  const beta = render(scopeB).menu;
  beta.onOpenSettings();
  assert.equal(render(scopeB).menu, null);
  const dialog = render(scopeB).settings;
  assert.equal(dialog.workspace, '/project');
  assert.equal(dialog.anchor, anchor);
  beta.onClose();
  assert.ok(render(scopeB).settings, 'the dismissed menu cannot close the settings it just opened');
  assert.equal(render(scopeA).settings, null);
  dialog.onClose();
  assert.equal(render(scopeB).settings, null);
});

test('provider settings loads at the model page in a body portal and only an active close restores the anchor', () => {
  const filename = path.join(renderer, 'panel/chat/ComposerModelSettings.tsx');
  assert.ok(fs.existsSync(filename), 'the Composer needs its own scoped settings portal');
  const document = { body: {} };
  const anchor = { isConnected: true, focused: [], focus(options) { this.focused.push(options?.preventScroll); } };
  const exports = {};
  let cleanup;
  let closes = 0;
  const react = {
    useRef: current => ({ current }),
    useLayoutEffect(effect) { cleanup = effect(); },
    createElement(type, props, ...children) { return { type, props, children }; },
    Suspense: Symbol('Suspense'),
  };
  const Settings = () => {};
  const modules = {
    react: { ...react, default: react },
    'react-dom': { createPortal: (body, target) => ({ body, target }) },
    '../../core/lazy-chunk': { lazyChunk: () => Settings },
  };
  vm.runInNewContext(transpile(fs.readFileSync(filename, 'utf8')), {
    exports, document,
    require(name) { assert.ok(Object.hasOwn(modules, name), 'unexpected import ' + name); return modules[name]; },
  }, { filename });
  const portal = exports.ComposerModelSettings({ workspace: '/project', anchor, onClose: () => { closes++; } });
  assert.equal(portal.target, document.body);
  const settings = portal.body.children[0];
  assert.equal(settings.type, Settings);
  assert.equal(settings.props.initialPage, 'model');
  assert.equal(settings.props.workspace, '/project');
  settings.props.onClose();
  assert.equal(closes, 1);
  assert.deepEqual(anchor.focused, [true]);
  cleanup();
  settings.props.onClose();
  assert.equal(closes, 1);
  assert.deepEqual(anchor.focused, [true]);
});

test('primary snapshot reads the current panel only; a missing panel model is fetched by panel id', async () => {
  const f = fixture();
  assert.equal(f.render().status, 'loading');
  assert.equal(f.reads.length, 0);
  f.broadcast(snapshot(alpha, ['main', model('wrong::host', 'Host Model')]));
  const loading = f.render();
  assert.equal(loading.info, undefined);
  assert.equal(loading.status, 'loading');
  assert.deepEqual(f.reads.map(item => item.id), ['alpha']);
  f.reads[0].resolve(receipt('fixture::one', 'Model One'));
  await tick();
  assert.equal(f.render().info.model, 'Model One');
  assert.equal(f.reads.length, 1);

  f.broadcast(snapshot(alpha, ['alpha', model('fixture::two', 'Model Two', false)]));
  assert.equal(f.render().info.model, 'Model Two');
  assert.equal(f.render().info.hasKey, false);
  assert.equal(f.reads.length, 1, 'a healthy workspace snapshot does not add an IPC call');
  f.broadcast(snapshot(alpha, ['alpha', model('fixture::two', 'Model Two', false)], ['main', model('new::default', 'New Default')]));
  assert.equal(f.render().info.model, 'Model Two', 'a host default change cannot replace an explicitly fixed panel model');
});

test('accepted changes appear before the broadcast and later workspace updates supersede them', () => {
  const f = fixture({ initial: snapshot(alpha, ['alpha', model('fixture::one', 'Model One')]) });
  const before = f.render();
  before.applyModel(receipt('fixture::two', 'Model Two'));
  assert.equal(f.render().info.model, 'Model Two');

  f.broadcast(snapshot(alpha, ['alpha', model('fixture::three', 'Model Three')]));
  assert.equal(f.render().info.model, 'Model Three');
  before.applyModel(receipt('fixture::old', 'Late Reply'));
  assert.equal(f.render().info.model, 'Model Three');
});

test('a pending lookup from the previous panel cannot replace the new panel or a newer accepted selection', async () => {
  const f = fixture({ initial: snapshot(alpha) });
  const alphaView = f.render();
  f.broadcast(snapshot(beta));
  const betaView = f.render(beta);
  betaView.applyModel(receipt('fixture::selected', 'Selected on Beta'));
  alphaView.applyModel(receipt('fixture::alpha', 'Old Alpha'));
  f.reads[0].resolve(receipt('fixture::stale', 'Old Alpha Request'));
  f.reads[1].resolve(receipt('fixture::before', 'Before Selection'));
  await tick();
  assert.equal(f.render(beta).info.model, 'Selected on Beta');
});

test('real read failures are distinct from an empty confirmed configuration', async () => {
  const f = fixture({ initial: snapshot(alpha) });
  const view = f.render();
  f.reads[0].reject(new Error('fixture read error'));
  await tick();
  assert.equal(f.render().status, 'unavailable');
  view.applyModel(receipt('', '', false));
  assert.equal(f.render().status, 'ready');
  assert.equal(f.render().info.hasKey, false);
  assert.equal(f.render().info.pick, '');
  const shim = fixture({ initial: snapshot(alpha), missingBridge: true });
  assert.equal(shim.render().status, 'unavailable');
});
