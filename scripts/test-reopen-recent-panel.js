'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');
const esbuild = require('esbuild');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-reopen-panel-'));
isolateTestProfile(profile);
process.env.ENSOUL_WORKSPACE = path.join(profile, 'work-a');
fs.mkdirSync(process.env.ENSOUL_WORKSPACE);

function loadMain() {
  const file = path.join(root, 'src/main/store.ts');
  const out = esbuild.buildSync({
    stdin: {
      contents: "export { store } from './store'; export { closedFile } from './store-panel-archive'; export { registerPanelIpc } from './panel-ipc';",
      resolveDir: path.dirname(file),
    },
    bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false, logLevel: 'silent',
  });
  const mod = { exports: {} };
  const load = createRequire(file);
  new Function('module', 'exports', 'require', '__dirname', '__filename', out.outputFiles[0].text)(
    mod, mod.exports, name => name === 'electron' ? {} : load(name), path.dirname(file), file,
  );
  return mod.exports;
}

function loadRenderer() {
  const filename = path.join(root, 'src/renderer/ui/recent-panels.ts');
  const out = esbuild.buildSync({
    entryPoints: [filename], bundle: true, format: 'cjs', write: false, logLevel: 'silent',
  });
  const module = { exports: {} };
  vm.runInNewContext(out.outputFiles[0].text, { module }, { filename });
  return module.exports;
}

test('the real store and IPC issue a ticket only for the archived tab, scoped to sender, workspace and close', () => {
  const { store, registerPanelIpc, closedFile } = loadMain();
  const handlers = new Map();
  const owner = { sender: { id: 10 } };
  const other = { sender: { id: 11 } };
  const create = ({ draft, component, ...data }) => {
    const panel = store.createPanel({ kind: 'chat', title: 'fixture', ...data });
    if (draft !== undefined || component !== undefined) store.patchPanel(panel.id, { draft, component });
    return panel;
  };
  const close = (panel, who = owner) => handlers.get('panel:close')(who, panel.id);
  const reopen = (panel, ticket, who = owner) => handlers.get('closed:reopen')(who, panel.id, ticket);
  registerPanelIpc({ handle: (name, handler) => handlers.set(name, handler) }, {
    store, refresh() {}, openWidgetEditor() {}, forgetExecution() {},
    reopen: id => store.reopenPanel(id),
    ownsDraft: (_id, event) => event === owner,
  });
  try {
    const blank = create({});
    assert.deepEqual(close(blank), { ok: true, closed: true });

    const privatePanel = create({ privacy: true, draft: 'private' });
    assert.deepEqual(close(privatePanel), { ok: true, closed: true });

    const separate = create({ longFlow: true, draft: 'keep running' });
    assert.deepEqual(close(separate), { ok: true, closed: false });

    const stowed = create({ component: 'fixture component', draft: 'go to component library' });
    assert.deepEqual(close(stowed), { ok: true, closed: true });

    const otherOwner = create({ draft: 'different owner' });
    assert.deepEqual(close(otherOwner, other), { ok: true, closed: true });

    const panel = create({ draft: 'restore me' });
    const archive = close(panel).recentArchive;
    assert.ok(archive, 'a committed ordinary panel archive carries a recovery ticket');
    assert.equal(archive.workspace, process.env.ENSOUL_WORKSPACE);
    assert.equal(reopen(panel, archive, other), 'stale');
    assert.equal(reopen(panel, { ...archive, workspace: profile }), 'stale');
    const originalWorkspace = store.state.workspace;
    store.state.workspace = path.join(profile, 'work-b');
    assert.equal(reopen(panel, archive), 'stale');
    store.state.workspace = originalWorkspace;
    assert.equal(store.panel(panel.id), undefined);

    const file = closedFile(panel.id);
    const contents = fs.readFileSync(file);
    fs.writeFileSync(file, '{');
    assert.equal(reopen(panel, archive), 'failed', 'a corrupt but present archive can be retried');
    fs.writeFileSync(file, contents);

    assert.equal(reopen(panel, undefined), true, 'ordinary history reopen retains its boolean contract');
    assert.equal(store.panel(panel.id).draft, 'restore me');
    const newer = close(panel).recentArchive;
    assert.notEqual(newer.ticket, archive.ticket);
    assert.equal(reopen(panel, archive), 'stale');
    assert.equal(reopen(panel, newer), 'restored');
    assert.equal(reopen(panel, newer), 'stale');
    assert.equal(store.panel(panel.id).draft, 'restore me');
  } finally {
    store.flushNow();
  }
});

test('renderer ships latest first, skips consumed tickets and keeps failed recovery for a deliberate retry', async () => {
  const { hasRecentPanel, recentWorkspace, rememberRecentPanel, restoreRecentPanel } = loadRenderer();
  let workspace = 'A';
  const here = recentWorkspace(workspace);
  const note = (id, ticket) => rememberRecentPanel(here, id, id, { workspace: 'A', ticket });
  const commands = [];
  let respond;
  const open = () => restoreRecentPanel(() => workspace, (id, archive) => {
    commands.push([id, archive.ticket]);
    if (id === 'pending') return new Promise(resolve => { respond = resolve; });
    return 'restored';
  });

  // Native close acknowledgements may be delivered out of order.
  note('pending', 3);
  note('oldest', 1);
  note('middle', 2);
  assert.equal(hasRecentPanel(workspace), true);
  const first = open();
  assert.equal(await open(), null);
  assert.deepEqual(commands, [['pending', 3]]);
  respond('failed');
  assert.equal((await first).failed.id, 'pending');
  assert.equal(hasRecentPanel(workspace), true);

  const retry = open();
  respond('stale');
  assert.equal((await retry).failed, null);
  assert.deepEqual(commands, [['pending', 3], ['pending', 3], ['middle', 2]]);
  assert.equal((await open()).failed, null);
  assert.deepEqual(commands.at(-1), ['oldest', 1]);
  assert.equal(hasRecentPanel(workspace), false);

  note('pending', 4);
  const priorWorkspace = open();
  workspace = 'B';
  recentWorkspace(workspace);
  respond('failed');
  assert.equal(await priorWorkspace, null);
  assert.equal(hasRecentPanel(workspace), false);
  workspace = 'A';
  recentWorkspace(workspace);
  note('late old close', 5);
  assert.equal(hasRecentPanel(workspace), false);
});

test('reopen shortcut is local to the window, defers to visible overlays and IME, and ignores auto-repeat', () => {
  const { listenForRecentPanelShortcut } = loadRenderer();
  const listeners = new Map();
  const target = {};
  let visible = false;
  let wanted = true;
  let opens = 0;
  const layer = { getClientRects: () => [{}] };
  const win = {
    document: { querySelectorAll(selector) {
      assert.match(selector, /\.ws-pick-menu/);
      return [layer];
    } },
    getComputedStyle: () => ({ visibility: visible ? 'visible' : 'hidden' }),
    addEventListener: (key, fn) => listeners.set(key, fn),
    removeEventListener: (key, fn) => { assert.equal(fn, listeners.get(key)); listeners.delete(key); },
  };
  const stop = listenForRecentPanelShortcut(win, () => wanted, () => opens++);
  function key(extras) {
    const event = {
      key: 'T', ctrlKey: true, shiftKey: true, target,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      ...extras,
    };
    listeners.get('keydown')(event);
    return event;
  }
  visible = true;
  assert.equal(key().defaultPrevented, undefined);
  visible = false;
  assert.equal(key({ isComposing: true }).defaultPrevented, undefined);
  assert.equal(key({ keyCode: 229 }).defaultPrevented, undefined);
  listeners.get('compositionstart')({ target });
  assert.equal(key().defaultPrevented, undefined);
  listeners.get('compositionend')({ target });
  listeners.get('compositionstart')({ target });
  listeners.get('blur')({});
  assert.equal(key({ key: 't', altKey: true }).defaultPrevented, undefined);
  assert.equal(key({ repeat: true }).defaultPrevented, true);
  assert.equal(opens, 0);
  assert.ok(key({ ctrlKey: false, metaKey: true }).stopped);
  assert.equal(opens, 1);
  wanted = false;
  assert.equal(key().defaultPrevented, undefined);
  stop();
  assert.equal(listeners.size, 0);
});
