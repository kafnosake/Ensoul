#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { wrap } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const entry = path.resolve(__dirname, '../plugins/run-hud/index.js');
const source = fs.readFileSync(entry, 'utf8');
const primary = { id: 1, scaleFactor: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const secondary = { id: 2, scaleFactor: 1.25, workArea: { x: -1280, y: -160, width: 1280, height: 744 } };

function inside({ x, y, width, height }, px, py) {
  return px >= x && px < x + width && py >= y && py < y + height;
}

function fixture(t, { settings = new Map(), display = primary, drift = 0, blockedResize = false, brokenShape = false,
  panelFocus = true, headless, envHeadless, argv = [] } = {}) {
  const tools = new Map();
  const app = new EventEmitter();
  const navigation = [];
  app.on('activate', () => navigation.push(['main']));
  const windows = [];
  const intervals = new Set();
  const progressReads = [];
  const ipcMain = new EventEmitter();
  const screen = new EventEmitter();
  const displayList = [primary, secondary].map((value) => ({ ...value, workArea: { ...value.workArea }, bounds: { ...value.workArea } }));
  screen.getAllDisplays = () => displayList;
  screen.getPrimaryDisplay = () => displayList[0];
  screen.getDisplayNearestPoint = ({ x, y }) => displayList.find((item) => inside(item.workArea, x, y)) || displayList[0];
  screen.getDisplayMatching = (box) => screen.getDisplayNearestPoint({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  screen.getCursorScreenPoint = () => ({ x: display.workArea.x + 100, y: display.workArea.y + 100 });

  let now = 10000;
  let running = false;
  let state = {};
  let stateReads = 0;
  let panelReads = 0;
  let current;
  let deferPaint = false;

  class BrowserWindow extends EventEmitter {
    static getAllWindows() { return windows.filter((win) => !win.destroyed); }

    constructor(options) {
      super();
      const { x, y, width, height, title } = options;
      this.box = { x, y, width: width + (blockedResize ? 120 : drift), height: height + (blockedResize ? 80 : drift) };
      this.title = title;
      this.visible = options.show !== false;
      this.ignoringMouse = false;
      this.shows = [];
      this.moves = [];
      this.paintCalls = [];
      this.queuedPaints = [];
      this.messages = [];
      this.webContents = new EventEmitter();
      this.webContents.send = (channel) => this.messages.push({ channel, visible: this.isVisible() });
      this.webContents.id = windows.length + 1;
      this.webContents.isDestroyed = () => this.destroyed;
      this.webContents.executeJavaScript = (text) => {
        this.paintCalls.push(text);
        if (deferPaint) return new Promise((resolve) => this.queuedPaints.push(resolve));
        return Promise.resolve(true);
      };
      this.webContents.getZoomFactor = () => this.zoom || 1;
      this.webContents.setZoomFactor = (zoom) => { this.zoom = zoom; };
      windows.push(this);
    }

    async loadURL() {}
    async loadFile() {}
    isDestroyed() { return Boolean(this.destroyed); }
    isVisible() { return this.visible; }
    isAlwaysOnTop() { return this.onTop; }
    isMinimized() { return false; }
    isFocused() { return false; }
    isFocusable() { return true; }
    getTitle() { return this.title; }
    setAlwaysOnTop(value) { this.onTop = value; }
    setVisibleOnAllWorkspaces() {}
    setResizable() {}
    getBounds() { return { ...this.box }; }
    getContentBounds() { return this.getBounds(); }
    getPosition() { return [this.box.x, this.box.y]; }
    getSize() { return [this.box.width, this.box.height]; }
    setPosition(x, y) {
      this.moves.push({ x, y });
      this.box.x = x;
      this.box.y = y;
    }
    setBounds(box) {
      this.moves.push({ ...box });
      this.box.x = box.x ?? this.box.x;
      this.box.y = box.y ?? this.box.y;
      if (!blockedResize) {
        if (box.width !== undefined) this.box.width = box.width + drift;
        if (box.height !== undefined) this.box.height = box.height + drift;
      }
    }
    setSize(width, height) { this.setBounds({ width, height }); }
    setIgnoreMouseEvents(value) { this.ignoringMouse = value; }
    setShape(rectangles) {
      if (brokenShape) throw new Error('native window shape unavailable');
      this.shape = rectangles;
    }
    showInactive() {
      this.shows.push({ box: this.getBounds(), shape: this.shape, ignoringMouse: this.ignoringMouse });
      this.visible = true;
    }
    show() { this.showInactive(); }
    hide() { this.visible = false; }
    destroy() {
      this.destroyed = true;
      this.hide();
      this.emit('closed');
    }
    receivesMouse(x, y) {
      const { width, height } = this.box;
      return this.isVisible() && !this.ignoringMouse && inside({ x: 0, y: 0, width, height }, x, y) &&
        (!this.shape?.length || this.shape.some((rect) => inside(rect, x, y)));
    }
    finishPageLoad() { this.webContents.emit('did-finish-load'); }
  }

  const screenFs = {
    readFileSync(file, encoding) {
      if (path.dirname(file) === path.dirname(entry)) return fs.readFileSync(file, encoding);
      throw new Error('No journals in the test workspace');
    },
    existsSync: () => false,
    readdirSync: () => [],
  };
  const sandbox = vm.createContext({
    URL,
    console,
    t: (message, args = {}) => message.replace(/\{(\w+)\}/g, (match, key) => args[key] ?? match),
    Buffer,
    Date: class extends Date { static now() { return now; } },
    process: { env: envHeadless === undefined ? {} : { ENSOUL_HEADLESS: envHeadless }, platform: 'win32', argv },
    setInterval(callback) {
      const timer = { callback, unref() {} };
      intervals.add(timer);
      return timer;
    },
    clearInterval(timer) { intervals.delete(timer); },
    setTimeout(callback) { queueMicrotask(callback); },
  });
  const api = {
    ...(typeof headless === 'boolean' ? { headless } : {}),
    addTool(definition, handler) { tools.set(definition.name, handler); },
    dataPath(name) { return path.join('isolated-run-hud-test', name); },
    param(key) { return settings.has(key) ? settings.get(key) : current?.params?.[key]?.default; },
    setParam(key, value) { settings.set(key, value); },
    state: { load() { stateReads++; return state; }, save(value) { state = value; } },
    panels() {
      panelReads++;
      return [{ id: 'panel-1', title: 'Test task', kind: 'chat' }];
    },
    isRunning: (id) => running && id === 'panel-1',
    live: { list: id => { progressReads.push(id); return []; } },
    activatePanel(id) { navigation.push(['legacy', id]); return id !== 'missing'; },
    ...(panelFocus ? { focusPanel(id) { navigation.push(['panel', id]); return id !== 'missing'; } } : {}),
    log() {},
  };
  function load() {
    const modules = new Map();
    function loadModule(file) {
      if (modules.has(file)) return modules.get(file).exports;
      const module = { exports: {} };
      modules.set(file, module);
      const body = file === entry ? source : fs.readFileSync(file, 'utf8');
      const run = new vm.Script(wrap(body), { filename: file }).runInContext(sandbox);
      run(module.exports, (name) => {
        if (name === 'electron') return { app, BrowserWindow, ipcMain, screen };
        if (name === 'path' || name === 'node:path') return path;
        if (name === 'fs' || name === 'node:fs') return screenFs;
        if (/^\.\/[\w-]+(?:\.js)?$/.test(name)) {
          return loadModule(path.resolve(path.dirname(entry), name.endsWith('.js') ? name : name + '.js'));
        }
        throw new Error('Unexpected dependency in the isolated plugin: ' + name);
      }, module, file, path.dirname(file));
      return module.exports;
    }
    current = loadModule(entry);
    current.setup(api);
  }
  t.after(() => current?.dispose());
  return {
    settings,
    navigation,
    ipcMain,
    intervals,
    progressReads,
    load,
    window: () => BrowserWindow.getAllWindows().at(-1),
    setRunning: (value) => { running = value; },
    deferPaint: (value) => { deferPaint = value; },
    stateReads: () => stateReads,
    panelReads: () => panelReads,
    ipc(channel, win, payload) { return ipcMain.emit('run-hud:' + channel, { sender: win.webContents }, payload); },
    async tool(args) { return JSON.parse(await tools.get('run_hud')(args)); },
    async probe(args) { return JSON.parse(await tools.get('run_hud_probe')(args)); },
    async tick(count = 1) {
      for (let n = 0; n < count; n++) {
        now += 1000;
        for (const timer of [...intervals]) timer.callback();
        await flush();
      }
    },
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function enabled() {
  return new Map([['enabled', true]]);
}

async function ready(host, win) {
  win.finishPageLoad();
  host.ipc('ready', win);
  await flush();
}

test('HUD rows request only the selected panel and the main action opens main', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  const win = host.window();
  await ready(host, win);

  host.ipc('jump', { webContents: { id: -1 } }, 'other-window');
  host.ipc('jump', win, '');
  for (const id of ['floating-task', 'memo-approval', 'main-task', 'missing']) host.ipc('jump', win, id);
  host.ipc('action', win, 'open-main');

  assert.deepEqual(host.navigation, [
    ['panel', 'floating-task'], ['panel', 'memo-approval'], ['panel', 'main-task'], ['panel', 'missing'], ['main'],
  ]);
});

test('HUD on an older host still uses its legacy activation for panel rows', async (t) => {
  const host = fixture(t, { settings: enabled(), panelFocus: false });
  host.load();
  const win = host.window();
  await ready(host, win);
  host.ipc('jump', win, 'main-task');
  host.ipc('jump', win, 'missing');
  assert.deepEqual(host.navigation, [['legacy', 'main-task'], ['main'], ['legacy', 'missing']]);
});

test('the native window stays hidden and ignores input until the current page paints', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.deferPaint(true);
  host.load();
  await host.tick();
  const win = host.window();
  assert.ok(win, 'explicit opt-in starts a HUD window');
  assert.equal(win.isVisible(), false, 'the page has not signaled readiness');
  assert.equal(win.ignoringMouse, true);
  win.finishPageLoad();
  host.ipc('ready', { webContents: { id: -1 } });
  await host.tick();
  assert.equal(win.paintCalls.length, 0, 'only the current window may signal readiness');
  host.ipc('ready', win);
  await host.tick();
  assert.deepEqual(win.messages, []);
  assert.equal(win.isVisible(), false, 'paint is still pending');
  assert.equal(win.ignoringMouse, true);
  assert.equal(win.queuedPaints.length, 1, 'an in-flight paint is not restarted each tick');
  win.queuedPaints[0](true);
  await flush();
  assert.equal(win.isVisible(), true);
  assert.equal(win.shows.length, 1);
  await host.tick(3);
  assert.deepEqual(win.messages, [{ channel: 'run-hud:shown', visible: true }]);
  assert.match(win.paintCalls[0], /"origin":"br"/);
});

test('the small dot receives input only within its native circular region', async (t) => {
  const host = fixture(t, { settings: enabled(), drift: 2 });
  host.load();
  const win = host.window();
  await ready(host, win);
  await host.tick();
  assert.equal(win.isVisible(), true);
  assert.equal(win.receivesMouse(1, 1), false, 'the transparent corner is clickable in the app below');
  assert.equal(win.receivesMouse(16, 16), true, 'the center remains clickable');
  assert.ok(win.getBounds().width >= 32 && win.getBounds().width <= 34);
  assert.ok(win.getBounds().height >= 32 && win.getBounds().height <= 34);
  assert.equal(win.receivesMouse(33, 16), false, 'DPI rounding does not add an input strip');
});

test('native rounding cannot leave clickable rows below a shrinking card', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  const win = host.window();
  await ready(host, win);

  // Adjacent requested sizes can resolve to the same native size at a scaled display.
  const setBounds = win.setBounds.bind(win);
  t.mock.method(win, 'setBounds', (box) => {
    setBounds(box.height === 99 || box.height === 101 ? { ...box, height: 100 } : box);
  });
  host.ipc('action', win, 'expand');
  host.ipc('layout', win, { dot: false, cardH: 101 });
  await flush();
  assert.equal(win.getBounds().height, 100);
  assert.equal(win.receivesMouse(130, 99), true);

  host.ipc('layout', win, { dot: false, cardH: 99 });
  await flush();
  assert.equal(win.getBounds().height, 100, 'the native measurement did not change');
  assert.equal(win.receivesMouse(130, 98), true, 'the last painted card row remains usable');
  assert.equal(win.receivesMouse(130, 99), false, 'the rounded-down row passes input through');
  assert.equal(win.receivesMouse(1, 1), false, 'the card keeps its round corner');

  host.ipc('action', win, 'collapse');
  await flush();
  assert.equal(win.receivesMouse(16, 16), true, 'the dot center remains usable after shrinking');
  assert.equal(win.receivesMouse(1, 1), false, 'the dot keeps its round corner');
});

test('failed bounds or shape cannot leave a transparent click blocker', async (t) => {
  for (const failure of [{ blockedResize: true }, { brokenShape: true }]) {
    const host = fixture(t, { settings: enabled(), ...failure });
    host.load();
    const win = host.window();
    if (!win) continue;
    await ready(host, win);
    await host.tick(3);
    assert.equal(win.receivesMouse(1, 1), false, 'the desktop still receives input on the transparent corner');
    assert.equal(win.receivesMouse(16, 16), false, 'unverified geometry cannot capture input');
    assert.ok(win.shows.every((show) => show.ignoringMouse), 'even the first reveal is safe');
  }
});

test('ordinary DPI rounding on the secondary display does not cause repeated geometry writes', async (t) => {
  const host = fixture(t, { settings: enabled(), display: secondary, drift: 2 });
  host.load();
  const win = host.window();
  await ready(host, win);
  await host.tick(2);
  let box = win.getBounds();
  assert.equal(inside(secondary.workArea, box.x, box.y), true);
  assert.equal(inside(secondary.workArea, box.x + box.width - 1, box.y + box.height - 1), true);
  let writes = win.moves.length;
  await host.tick(5);
  assert.deepEqual(win.getBounds(), box);
  assert.equal(win.moves.length, writes, 'the same 2-DIP measurement does not trigger another write');

  host.setRunning(true);
  host.ipc('action', win, 'expand');
  await host.tick();
  host.ipc('layout', win, { dot: false, cardH: 118, rows: 1, asks: 0, more: false });
  await host.tick(2);
  box = win.getBounds();
  assert.ok(box.width >= 260 && box.width <= 262);
  assert.ok(box.height >= 118 && box.height <= 120);
  assert.equal(inside(secondary.workArea, box.x, box.y), true);
  assert.equal(inside(secondary.workArea, box.x + box.width - 1, box.y + box.height - 1), true);
  writes = win.moves.length;
  host.ipc('layout', win, { dot: false, cardH: 118, rows: 1, asks: 0, more: false });
  await host.tick(5);
  assert.deepEqual(win.getBounds(), box);
  assert.equal(win.moves.length, writes, 'repeated content height does not reapply rounded geometry');
});

test('the card expands from the actual center of a dragged dot near a scaled display edge', async (t) => {
  const host = fixture(t, { settings: enabled(), display: secondary });
  host.load();
  const win = host.window();
  await ready(host, win);
  await host.tick();
  win.emit('will-move');
  // An arbitrary spot within the right/bottom clamp, rather than exactly at a preset corner.
  win.setPosition(-110, 490);
  win.emit('moved');
  await flush();
  const dot = win.getBounds();
  host.ipc('action', win, 'expand');
  await flush();
  const card = win.getBounds();
  assert.ok(card.x < dot.x && card.y < dot.y);
  const paint = win.paintCalls.at(-1).match(/window\.__hud\((\{.+\})\)/);
  assert.ok(paint);
  const update = JSON.parse(paint[1]);
  assert.equal(update.originX, dot.x + dot.width / 2 - card.x);
  assert.equal(update.originY, dot.y + dot.height / 2 - card.y);
});

test('the last explicit mode wins when activity changes before the next tick', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  const win = host.window();
  await ready(host, win);
  const dot = () => /"dot":true/.test(win.paintCalls.at(-1));

  host.ipc('action', win, 'expand');
  host.setRunning(true);
  host.ipc('action', win, 'collapse');
  await flush();
  const collapsedAfterStart = dot();

  host.setRunning(false);
  host.ipc('action', win, 'expand');
  await flush();
  const expandedAfterFinish = !dot();
  assert.deepEqual({ collapsedAfterStart, expandedAfterFinish }, {
    collapsedAfterStart: true,
    expandedAfterFinish: true,
  });

  host.setRunning(true);
  await host.tick();
  assert.equal(dot(), false, 'a later task can open the card automatically');
  host.setRunning(false);
  await host.tick();
  assert.equal(dot(), true, 'the later task still folds automatically when it finishes');
});

test('the ready HUD rescans idle panels on activity and at a slower fallback', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  const win = host.window();
  const ipcRenderer = new EventEmitter();
  ipcRenderer.send = (channel, payload) => host.ipcMain.emit(channel, { sender: win.webContents }, payload);
  win.webContents.send = (channel, ...values) => ipcRenderer.emit(channel, {}, ...values);
  let bridge;
  const preload = path.join(path.dirname(entry), 'preload.js');
  vm.runInNewContext(fs.readFileSync(preload, 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return { ipcRenderer, contextBridge: { exposeInMainWorld(_, value) { bridge = value; } } };
    },
  }, { filename: preload });

  win.finishPageLoad();
  bridge.ready();
  await flush();
  const dot = () => /"dot":true/.test(win.paintCalls.at(-1));
  const initialReads = host.panelReads();
  assert.equal(dot(), true);
  await host.tick(9);
  const idleReads = host.panelReads() - initialReads;
  await host.tick();
  const fallbackReads = host.panelReads() - initialReads - idleReads;

  host.setRunning(true);
  host.ipc('activity', { webContents: { id: -1 } });
  await flush();
  const ignoredUnrelatedWake = dot();
  win.webContents.send('chat:running', { panelId: 'panel-1', running: true });
  await flush();
  const wokeOnStart = !dot();
  const focusedOnStart = host.navigation.length > 0;
  const runningReads = host.panelReads();
  await host.tick(2);
  const activeReads = host.panelReads() - runningReads;

  host.setRunning(false);
  win.webContents.send('chat:running', { panelId: 'panel-1', running: false });
  await flush();
  const foldedOnFinish = dot();
  const stoppedReads = host.panelReads();
  await host.tick(9);
  const stoppedIdleReads = host.panelReads() - stoppedReads;

  assert.deepEqual({
    idleReads, fallbackReads, ignoredUnrelatedWake, wokeOnStart, focusedOnStart, activeReads, foldedOnFinish, stoppedIdleReads,
  }, {
    idleReads: 0,
    fallbackReads: 1,
    ignoredUnrelatedWake: true,
    wokeOnStart: true,
    focusedOnStart: false,
    activeReads: 2,
    foldedOnFinish: true,
    stoppedIdleReads: 0,
  });
});

test('the HUD keeps its original scan cadence when the preload does not offer activity wakes', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  await ready(host, host.window());
  const initialReads = host.panelReads();
  host.setRunning(true);
  await host.tick();
  assert.equal(host.panelReads() - initialReads, 1);
  assert.match(host.window().paintCalls.at(-1), /"dot":false/);
});

test('startup and status leave an unconfigured HUD opt-in', async (t) => {
  const host = fixture(t);
  host.setRunning(true);
  host.load();
  await host.tick(2);
  const hadWindow = Boolean(host.window());
  await host.tool({ action: 'status' });
  await host.tool({});
  await host.tick();
  assert.equal(hadWindow, false);
  assert.equal(host.window(), undefined);
  assert.equal(host.settings.has('enabled'), false);
});

test('inactive HUDs leave no timers, event listeners or position reads', async (t) => {
  const work = host => ({
    timers: host.intervals.size,
    handlers: host.ipcMain.eventNames().filter(name => name.startsWith('run-hud:')).length,
    positionReads: host.stateReads(),
  });
  const host = fixture(t);
  host.load();
  await host.tick(3);
  const disabled = work(host);

  await host.tool({ action: 'open' });
  const win = host.window();
  assert.ok(win);
  await ready(host, win);
  const opened = work(host);
  await host.tool({ action: 'close' });
  await host.tick(3);
  const closed = work(host);
  await host.tool({ action: 'open' });
  assert.notEqual(host.window(), win);
  assert.equal(host.ipcMain.listenerCount('run-hud:ready'), 1, 'reopening attaches a single copy');

  const headless = fixture(t, { settings: enabled(), envHeadless: '1' });
  headless.load();
  await headless.tick(3);
  const withoutWindow = work(headless);
  assert.equal(headless.window(), undefined);
  assert.deepEqual({ disabled, opened, closed, withoutWindow }, {
    disabled: { timers: 0, handlers: 0, positionReads: 0 },
    opened: { timers: 1, handlers: 6, positionReads: 1 },
    closed: { timers: 0, handlers: 0, positionReads: 1 },
    withoutWindow: { timers: 0, handlers: 0, positionReads: 0 },
  });
});

test('headless launch flags and host capability keep HUD tools, listeners and polling inactive', async t => {
  for (const options of [
    { argv: ['--headless'] }, { argv: ['--headless'], envHeadless: '0' },
    { envHeadless: '1' }, { envHeadless: 'TRUE' },
    { envHeadless: '  Yes  ' }, { envHeadless: 'on' }, { headless: true, envHeadless: '0' },
  ]) {
    const settings = enabled();
    const host = fixture(t, { settings, ...options });
    host.setRunning(true);
    host.load();
    assert.equal(host.window(), undefined, 'the HUD does not open a window during headless setup');

    for (const action of ['status', 'open', 'close']) {
      const result = await host.tool({ action });
      assert.equal(result.ok, false);
      assert.equal(result.headless, true);
      assert.equal(result.visible, false);
      assert.equal(result.watching, false);
      assert.match(result.message, /无头模式/);
    }
    const probe = await host.probe({ click: true });
    assert.equal(probe.headless, true);
    assert.match(probe.message, /无头模式/);
    await host.tick(5);

    assert.equal(host.window(), undefined);
    assert.equal(host.ipcMain.eventNames().length, 0);
    assert.equal(host.intervals.size, 0);
    assert.equal(host.stateReads(), 0);
    assert.equal(host.panelReads(), 0);
    assert.equal(settings.get('enabled'), true, 'headless tools do not change persistent settings');
    assert.deepEqual(host.navigation, []);
  }
});

test('false launch flags and an explicit desktop host still honor the HUD opt-in', async t => {
  for (const options of [
    { envHeadless: '0' }, { envHeadless: ' false ' },
    { headless: false, envHeadless: '1', argv: ['--headless'] },
  ]) {
    const host = fixture(t, options);
    host.load();
    assert.equal(host.window(), undefined);
    assert.equal(host.intervals.size, 0);
    await host.tool({ action: 'open' });
    const win = host.window();
    assert.ok(win);
    await ready(host, win);
    assert.equal(win.isVisible(), true);
  }
});

test('a HUD probe checks the visible row without sending input, including under an overlay', async t => {
  const host = fixture(t, { settings: enabled() });
  host.setRunning(true);
  host.load();
  const win = host.window();
  await ready(host, win);
  const row = {
    dataset: { pid: 'task' }, textContent: 'Task',
    getBoundingClientRect: () => ({ left: 4, top: 40, width: 200, height: 24 }),
    closest: () => row,
  };
  let hit = row;
  const document = { querySelectorAll: () => [row], elementFromPoint: () => hit };
  win.webContents.executeJavaScript = async code => vm.runInNewContext(code, { document });
  const events = [];
  win.webContents.sendInputEvent = event => events.push(event.type);
  const result = await host.probe({ row: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'inspect');
  assert.equal(result.row.pid, 'task');
  assert.deepEqual(events, []);
  hit = null;
  assert.equal((await host.probe({ row: 0, click: true })).ok, false);
  assert.deepEqual(events, [], 'a clipped or obscured row cannot receive a probe click');
});

test('explicit click diagnostics distinguish the requested row from an unrelated user jump', async t => {
  const host = fixture(t, { settings: enabled() });
  host.setRunning(true);
  host.load();
  const win = host.window();
  await ready(host, win);
  win.webContents.executeJavaScript = async () => ({ ok: true, hit: true, x: 50, y: 45, pid: 'task', text: 'Task' });
  let jumped = 'another-task';
  const events = [];
  win.webContents.sendInputEvent = event => {
    events.push(event.type);
    if (event.type === 'mouseUp') host.ipc('jump', win, jumped);
  };
  assert.equal((await host.probe({ row: 0, click: true })).ok, false);
  jumped = 'task';
  const result = await host.probe({ row: 0, click: true });
  assert.equal(result.ok, true);
  assert.equal(result.clicked.pid, 'task');
  assert.deepEqual(events, ['mouseMove', 'mouseDown', 'mouseUp', 'mouseMove', 'mouseDown', 'mouseUp']);
});

test('closing stays in force during task changes, status calls, reload, and restart', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  const previous = host.window();
  await ready(host, previous);
  await host.tick();
  assert.equal(previous.isVisible(), true);
  host.ipc('close', previous);
  assert.equal(host.settings.get('enabled'), false);
  assert.equal(previous.isVisible(), false);

  host.setRunning(true);
  await host.tick(2);
  host.setRunning(false);
  await host.tick(2);
  assert.equal(previous.isVisible(), false);
  await host.tool({ action: 'status' });
  await host.tool({});
  await host.tick();
  assert.equal(host.settings.get('enabled'), false, 'querying the plugin cannot opt in');
  assert.equal(previous.isVisible(), false);

  const readyListeners = host.ipcMain.listenerCount('run-hud:ready');
  const closeListeners = host.ipcMain.listenerCount('run-hud:close');
  host.load(); // Plugin-loader hot refresh can replace the module before the old instance disposes.
  host.setRunning(true);
  await host.tick(2);
  assert.equal(host.window(), undefined);
  assert.equal(host.ipcMain.listenerCount('run-hud:ready'), readyListeners);
  assert.equal(host.ipcMain.listenerCount('run-hud:close'), closeListeners);
  assert.ok(host.intervals.size <= 1);

  const restarted = fixture(t, { settings: host.settings });
  restarted.setRunning(true);
  restarted.load();
  await restarted.tick();
  assert.equal(restarted.window(), undefined);
  await restarted.tool({ action: 'open' });
  await restarted.tick();
  const fresh = restarted.window();
  assert.ok(fresh);
  assert.equal(fresh.isVisible(), false, 'a reopened window needs its own ready signal');
  await ready(restarted, fresh);
  await restarted.tick();
  assert.equal(fresh.isVisible(), true);
  assert.equal(restarted.settings.get('enabled'), true);
  await restarted.tool({ action: 'close' });
  await restarted.tick();
  assert.equal(fresh.isVisible(), false);
  assert.equal(restarted.settings.get('enabled'), false);
});


test('a collapsed running dot skips invisible progress and elapsed updates until expanded', async t => {
  const host = fixture(t, { settings: enabled() });
  host.setRunning(true);
  host.load();
  const win = host.window();
  await ready(host, win);
  host.ipc('action', win, 'collapse');
  await flush();
  const reads = host.progressReads.length;
  const frames = win.paintCalls.length;
  await host.tick(15);
  assert.equal(win.paintCalls.length, frames, 'the collapsed dot still shows the same task count');
  assert.equal(host.progressReads.length, reads, 'no hidden row needs a progress query');
  host.ipc('action', win, 'expand');
  await flush();
  assert.equal(host.progressReads.length, reads + 1);
  assert.match(win.paintCalls.at(-1), /"panelId":"panel-1"/);
  assert.match(win.paintCalls.at(-1), /"elapsed":"15s"/);
});

test('a slow page paints the first running task and skips outdated elapsed times', async t => {
  const host = fixture(t, { settings: enabled() });
  host.setRunning(true);
  host.deferPaint(true);
  host.load();
  const win = host.window();
  await ready(host, win);
  await host.tick(5);
  assert.equal(win.queuedPaints.length, 1, 'only one page update is awaiting acknowledgement');
  assert.equal(win.isVisible(), false);
  win.queuedPaints.shift()(100);
  await flush();
  assert.equal(win.isVisible(), true, 'a fresh elapsed time cannot starve the first usable frame');
  assert.equal(win.queuedPaints.length, 1);
  assert.match(win.paintCalls.at(-1), /"elapsed":"5s"/);
  win.queuedPaints.shift()(100);
  await flush();
  assert.equal(win.paintCalls.length, 2);
});

test('collapse requested while the card is painting never enables the discarded card shape', async t => {
  const host = fixture(t, { settings: enabled() });
  host.load();
  const win = host.window();
  await ready(host, win);
  host.deferPaint(true);
  host.ipc('action', win, 'expand');
  host.ipc('action', win, 'collapse');
  assert.equal(win.queuedPaints.length, 1);
  assert.equal(win.receivesMouse(100, 20), false);
  win.queuedPaints.shift()(100);
  await flush();
  assert.equal(win.queuedPaints.length, 1);
  assert.equal(win.receivesMouse(100, 20), false);
  assert.equal(win.ignoringMouse, true);
  win.queuedPaints.shift()(true);
  await flush();
  assert.equal(win.receivesMouse(16, 16), true);
  assert.equal(win.getBounds().width, 32);
});

test('a late paint cannot revive the window closed while it was loading', async (t) => {
  const host = fixture(t, { settings: enabled() });
  host.deferPaint(true);
  host.load();
  const previous = host.window();
  await ready(host, previous);
  await host.tick();
  assert.equal(previous.queuedPaints.length, 1);
  await host.tool({ action: 'close' });

  host.deferPaint(false);
  await host.tool({ action: 'open' });
  const replacement = host.window();
  assert.ok(replacement);
  assert.notEqual(previous, replacement);
  assert.equal(replacement.isVisible(), false);
  previous.queuedPaints[0](true);
  await flush();
  assert.equal(previous.isVisible(), false);
  assert.equal(replacement.isVisible(), false);
  assert.equal(replacement.ignoringMouse, true);

  await ready(host, replacement);
  await host.tick();
  assert.equal(replacement.isVisible(), true);
});