const assert = require('node:assert/strict');
const { loadWidgetDock } = require('./test-fixture.cjs');
let callbacks, section, box, fail = false, mountFail = false, returned = false;
let state = { gesture: true };
let watchCount = 0;
let alreadyWatching = false;
const mounts = [];
const logs = [], tools = {};
const win = { isDestroyed: () => false, isVisible: () => true, webContents: { isLoadingMainFrame: () => false, getURL: () => 'http://local/?mode=widget&panel=p1' } };
const unrelated = { ...win, webContents: { ...win.webContents, getURL: () => 'http://local/?mode=widget&panel=unrelated' } };
const screen = {
  screenToDipPoint: p => ({ x: p.x / 2, y: p.y / 2 }),
  getDisplayNearestPoint: () => ({ scaleFactor: 2, workArea: { x: -1000, y: 0, width: 2000, height: 1000 } }),
  getPrimaryDisplay: () => ({ workArea: { width: 2000, height: 1000 } })
};
const host = {
  available: () => true,
  watch: c => { watchCount++; callbacks = c; const already = alreadyWatching; alreadyWatching = true; return { ok: true, already }; },
  unwatch: () => { alreadyWatching = false; return { ok: true }; },
  watching: () => alreadyWatching,
  mount: (window) => { mounts.push(window); return mountFail ? { ok: false, error: 'mount injected' } : { ok: true }; },
};
const plugin = loadWidgetDock({ screen, BrowserWindow: { getAllWindows: () => [win, unrelated] } }, host);
const api = {
  addTool: (s, f) => { tools[s.name] = f; }, addSettingsSection: (value) => { section = value; }, addPrompt: () => {},
  state: { load: () => state, save: (value) => { state = value; return true; } }, log: s => logs.push(s),
  widgetPanels: () => [], panels: () => [{ id: 'p1', title: 'test' }],
  unwidgetPanel: () => { returned = true; return true; },
  createPanel: partial => { assert.equal(partial.hidden, true, 'desktop creation must not activate a main tab'); return { id: 'p1' }; }, floatWidget: (_id, b) => { if (fail) throw Error('injected'); box = b; return true; }
};
(async () => {
  plugin.setup(api);
  assert.equal(section.view().rows.find(row => row.id === '__gesture').value, 'off', 'saved gesture=true must not start a new watcher');
  await tools.desk_place({ action: 'status' });
  await tools.desk_place({});
  await tools.desk_place({ action: 'list' });
  await tools.desk_place({ action: 'wrong' });
  await section.onAction('set:on', '__defaultModel');
  await section.onAction('status', '__gesture');
  assert.equal(watchCount, 0, 'status, default, invalid tool and unrelated settings must never open the native hook');
  await tools.widget_dock({ panel: 'p1', desk: true }, {});
  assert.equal(box.card, true, 'desktop placement must use the uniform card by default');
  assert.equal(box.transparent, true, 'desktop card needs a transparent native canvas');
  await tools.desk_place({ action: 'on' });
  assert.equal(watchCount, 1, 'only explicit on opens the watcher');
  assert.ok(!mounts.includes(unrelated), 'opening the watcher cannot also change an unrelated widget window');
  await callbacks.onDoubleClick(1000, 800);
  assert.equal(box.x, 320); assert.equal(box.y, 270); assert.equal(box.width, 360);
  await callbacks.onSelect({ x: -800, y: 400, width: 800, height: 600 });
  assert.equal(box.x, -400); assert.equal(box.y, 200); assert.equal(box.width, 400); assert.equal(box.height, 364);
  fail = true; await callbacks.onDoubleClick(1000, 800);
  assert(logs.some(s => s.includes('injected')));
  fail = false; mountFail = true; await callbacks.onDoubleClick(1000, 800);
  assert.equal(returned, true, 'failed mount must return the panel to the application');
  assert(logs.some(s => s.includes('mount injected')));
  await section.onAction('set:off', '__gesture');
  assert.equal(alreadyWatching, false);
  assert.equal(state.gesture, false);
  console.log('PASS: explicit opt-in, read-only status, unrelated-window isolation, double-click, selections and failure rollback');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => plugin.dispose());
