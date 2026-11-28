const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
function fixture() {
  const app = new EventEmitter(), mounts = new Set(), logs = [], windows = [];
  const make = (id, mode, edit = false) => {
    const win = new EventEmitter();
    win.id = id; win.destroyed = false; win.visible = true;
    win.isDestroyed = () => win.destroyed; win.isVisible = () => win.visible;
    win.webContents = new EventEmitter();
    win.webContents.isLoadingMainFrame = () => false;
    win.webContents.getURL = () => `http://local/?mode=${mode}&panel=${id}${edit ? '&edit=1' : ''}`;
    win.calls = { top: [], taskbar: [] };
    win.setAlwaysOnTop = function (...args) { assert.equal(this, win); win.calls.top.push(args); };
    win.setSkipTaskbar = function (...args) { assert.equal(this, win); win.calls.taskbar.push(args); if (win.failTaskbar) { win.failTaskbar = false; throw Error('native rejected'); } };
    win.originalTop = win.setAlwaysOnTop; win.originalTaskbar = win.setSkipTaskbar;
    windows.push(win); return win;
  };
  const desktop = make('desk', 'widget'), main = make('main', 'main'), editor = make('edit', 'widget', true), floating = make('float', 'widget');
  const host = {
    isMounted: win => mounts.has(win), stillMounted: win => mounts.has(win),
    mount: win => { win.setAlwaysOnTop(false); mounts.add(win); return { ok: true }; },
    unmount: win => mounts.delete(win), forget: win => mounts.delete(win), releaseAll: () => mounts.clear(),
  };
  const api = { widgetPanels: () => windows.map(win => ({ panelId: win.id })), log: message => logs.push(message) };
  const sandbox = { URL, module: { exports: {} }, require: name => name === 'electron' ? { app, BrowserWindow: { getAllWindows: () => windows } } : host, t: s => s };
  vm.runInNewContext(fs.readFileSync(__dirname + '/lifecycle.js', 'utf8'), sandbox);
  const dispose = sandbox.module.exports(api, id => id === 'desk');
  return { dispose, desktop, main, editor, floating, host, mounts, app, logs };
}
const f = fixture();
assert(f.mounts.has(f.desktop));
for (let i = 0; i < 600; i++) { f.desktop.setAlwaysOnTop(false, 'screen-saver'); f.desktop.setSkipTaskbar(true); }
assert.equal(f.desktop.calls.top.length, 1, 'mount disables topmost once; refreshes do not repeat it');
assert.equal(f.desktop.calls.taskbar.length, 1, '600 repeated taskbar updates must cause one native call');
for (const win of [f.main, f.editor, f.floating]) {
  assert.equal(win.setAlwaysOnTop, win.originalTop, 'unowned windows must retain original methods');
  assert.equal(win.setSkipTaskbar, win.originalTaskbar);
}
f.desktop.setAlwaysOnTop(true, 'screen-saver');
f.desktop.setAlwaysOnTop(true, 'screen-saver');
f.desktop.setAlwaysOnTop(true, 'floating');
f.desktop.setAlwaysOnTop(true, 'floating', 1);
f.desktop.setAlwaysOnTop(false, 'screen-saver');
assert.equal(f.desktop.calls.top.length, 5, 'real changes in level, relative level and enabled state must apply');
f.desktop.failTaskbar = true;
assert.throws(() => f.desktop.setSkipTaskbar(false), /native rejected/);
f.desktop.setSkipTaskbar(false);
f.desktop.setSkipTaskbar(false);
assert.equal(f.desktop.calls.taskbar.length, 3, 'failed native call must remain retryable');
f.host.unmount(f.desktop);
f.desktop.setAlwaysOnTop(false); f.desktop.setAlwaysOnTop(false);
assert.equal(f.desktop.calls.top.length, 7, 'detached window must bypass the desktop cache');
f.dispose();
assert.equal(f.desktop.setAlwaysOnTop, f.desktop.originalTop);
assert.equal(f.desktop.setSkipTaskbar, f.desktop.originalTaskbar);
assert.equal(f.app.listenerCount('browser-window-created'), 0);
assert.equal(f.desktop.listenerCount('show'), 0);
assert.equal(f.desktop.webContents.listenerCount('did-finish-load'), 0);
assert.equal(f.logs.length, 0);
const closed = fixture();
closed.desktop.emit('close');
assert.equal(closed.desktop.setAlwaysOnTop, closed.desktop.originalTop, 'close must restore adapters even before destruction');
assert.equal(closed.desktop.setSkipTaskbar, closed.desktop.originalTaskbar);
closed.desktop.emit('closed'); closed.dispose();
const extended = fixture();
const adapter = extended.desktop.setAlwaysOnTop;
const external = function (...args) { return adapter.apply(this, args); };
extended.desktop.setAlwaysOnTop = external;
extended.dispose();
assert.equal(extended.desktop.setAlwaysOnTop, external, 'dispose must preserve a later owner of the method');
console.log('PASS: 600 desktop refreshes = 0 repeat topmost writes + 1 taskbar write; real changes, failed native calls, unmounted bypass, editor isolation, close and precise disposal');
