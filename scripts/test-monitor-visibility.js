const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const sources = {
  sidebar: ['src/renderer/shell/SidebarMonitor.tsx', 'readState(ESCHAT_FILE'],
  panel: ['plugins/task-monitor/panel.tsx', "const big = await fs"],
};
const scheduler = path.join(__dirname, '../src/renderer/core/visible-poll.ts');
const runningSubscription = path.join(__dirname, '../src/renderer/core/running-panels.ts');

function compile(code) {
  return ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

function monitorEffect(kind, trackRunning = false) {
  const [file, answer] = sources[kind];
  const source = readFileSync(path.join(__dirname, '..', file), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function select(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') {
      const body = node.arguments[0]?.getText(ast);
      if (trackRunning ? /api\.chat\.onRunning|subscribeRunningPanels/.test(body) : body?.includes(answer)) {
        return node.arguments[0];
      }
    }
    return ts.forEachChild(node, select);
  }
  const effect = select(ast);
  assert.ok(effect, 'expected monitor reading effect');
  const helpers = !trackRunning && kind === 'panel' ? ast.statements.filter(node => ts.isFunctionDeclaration(node)
      && ['safeParse', 'badSnap'].includes(node.name?.text)).map(node => node.getText(ast)).join('\n') : '';
  return compile(helpers + '\nglobalThis.mountMonitor = ' + effect.getText(ast));
}

function loadExports(file, globals = {}) {
  if (!existsSync(file)) return {};
  const exports = {};
  vm.runInNewContext(compile(readFileSync(file, 'utf8')), { ...globals, exports });
  return exports;
}

function fixture(kind, hidden = false) {
  const document = new EventTarget();
  document.hidden = hidden;
  const timers = new Map();
  const reads = [];
  const units = [];
  const schedule = [];
  const waiting = new Map();
  const data = { title: 'initial' };
  let nextTimer = 0;
  let ask;
  let stop;
  const mark = kind === 'sidebar' ? 'contacts' : 'list';
  function read(name, value) {
    reads.push(name);
    const pending = waiting.get(name);
    if (!pending) return Promise.resolve(value);
    waiting.delete(name);
    pending.value = value;
    return pending.promise;
  }
  const ws = { workspace: 'fixture', panels: {} };
  const fs = {
    list: () => read('list', []),
    readJson(name) {
      const rows = name === 'contacts' ? { contacts: [] }
        : name === 'inbox' ? { entries: [] } : { panels: {} };
      return read(name, rows);
    },
    read: (name) => read(name, name === 'board' ? data.title : ''),
  };
  const ref = (current) => ({ current });
  const proc = { document, AbortController,
    setInterval(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearInterval: id => timers.delete(id),
  };
  const api = {
    fs,
    workspace: { get: () => read('workspace', { panels: { p: { title: data.title, kind: 'chat' } } }) },
    chat: {
      onAsk(fn) { ask = fn; return () => { if (ask === fn) ask = undefined; }; },
    },
  };
  const context = {
    ...proc, api, fs, panel: { id: 'monitor' }, t: (text) => text,
    SNAP_MAX: 300000, ESCHAT_NAME: 'contacts', ESCHAT_FILE: 'contacts', INBOX_FILE: 'inbox',
    TODO_FILE: 'todos', WHITEBOARD_FILE: 'board', NIGHT_STATE_FILE: 'night', EBOT_FILE: 'ebot',
    wsRef: ref(ws), sidebarWorkspace: ws.workspace, lastAskRef: ref({}),
    schedRef: ref(new Set()), setSchedPanels: (set) => schedule.push([...set]),
    schedPanelSet: (text) => new Set([text]), sameSet: (a, b) => a.size === b.size && [...a].every(id => b.has(id)),
    ebotSnippetOf: () => '', ebotRef: ref(''), nightOrdersOf: () => [], nightRef: ref([]),
    lastContactsWorkspaceRef: ref(ws.workspace), lastContactsRef: ref([]), snapBadRef: ref(''),
    validateSnapshot: (data) => ({ status: 'ready', data }), snapshotFailed: () => false,
    collectVisibleActivePanelIds: () => new Set(), starredRef: ref(new Set()),
    seenRef: ref({}), savedSeenRef: ref(''), saveSeen() {}, pinsRef: ref([]), sortUnits: (rows) => rows,
    unitsRef: ref([]), sameUnits: () => false, setSnapBad() {}, setUnits: (value) => units.push(value),
    runningIds: new Set(), runningIdsRef: ref(new Set()), refreshMonitorRef: ref(null),
  };
  Object.assign(context, loadExports(scheduler, proc));
  vm.createContext(context);
  vm.runInContext(monitorEffect(kind), context);
  return {
    units, reads, timers, schedule, data,
    mount() { stop = context.mountMonitor(); },
    dispose() { stop?.(); stop = undefined; },
    requestAsk() { ask?.(); },
    hasAsk() { return Boolean(ask); },
    visibility(value) {
      document.hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    tick() { for (const callback of [...timers.values()]) callback(); },
    firstReads() { return reads.filter(name => name === mark).length; },
    hold(name) {
      let resolve;
      let reject;
      const pending = { promise: new Promise((ok, fail) => { resolve = ok; reject = fail; }), value: undefined };
      waiting.set(name, pending);
      return error => error ? reject(error) : resolve(pending.value);
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('collapsing the sidebar pauses search until the same view is expanded again', () => {
  const [file] = sources.sidebar;
  const source = readFileSync(path.join(__dirname, '..', file), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const sidebar = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'SidebarMonitor');
  const statements = [...sidebar.body.statements];
  const find = name => statements.findIndex(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(declaration => declaration.name.getText(ast) === name));
  const first = find('q');
  const last = find('listRows');
  assert.ok(first >= 0 && last > first, 'find the sidebar list calculations');
  const script = new vm.Script(compile(
    statements.slice(first, last + 1).map(statement => statement.getText(ast)).join('\n')
      + '\nlistRows.map(row => row.k);',
  ));
  const context = {
    units: [
      { id: 'chat', name: 'Texture chat', alive: true },
      { id: 'employee', name: 'Texture employee', kind: 'employee', dept: 'Art', alive: true },
      { id: 'other-chat', name: 'Script chat', alive: true },
      { id: 'offline', name: 'Script employee', kind: 'employee', dept: 'Code', alive: false },
    ],
    nightOrders: [
      { orderId: 'texture', title: 'Texture order' },
      { orderId: 'script', title: 'Script order' },
    ],
    t: text => text,
    useMemo: calculate => calculate(),
    query: 'texture',
  };
  const rows = (view, isExpanded) => Array.from(script.runInNewContext({ ...context, view, isExpanded }));
  const collapsedRows = ['chat', 'employee', 'other-chat'];
  for (const [view, expandedRows] of [
    ['recent', ['night:texture', 'chat', 'employee']],
    ['book', ['head:Art', 'employee']],
  ]) {
    assert.deepEqual(rows(view, true), expandedRows, `${view} applies the visible search`);
    assert.deepEqual(rows(view, false), collapsedRows, `${view} keeps the avatar list available`);
    assert.deepEqual(rows(view, true), expandedRows, `${view} resumes the search upon reopening`);
  }
  context.query = 'not found';
  assert.deepEqual(rows('recent', false), collapsedRows);
});

for (const kind of Object.keys(sources)) {
  test(kind + ' does no polling in a hidden document and refreshes immediately on reveal', async (t) => {
    const host = fixture(kind, true);
    t.after(() => host.dispose());
    host.mount();
    host.tick();
    await flush();
    assert.deepEqual({ timers: host.timers.size, reads: host.reads.length, publishes: host.units.length },
      { timers: 0, reads: 0, publishes: 0 });
    host.data.title = 'latest';
    host.visibility(false);
    assert.equal(host.firstReads(), 1, 'reveal starts immediately without waiting for the timer');
    await flush();
    assert.equal(host.units.length, 1);
    if (kind === 'sidebar') {
      assert.deepEqual(host.schedule.at(-1), ['latest']);
      assert.equal(host.reads.includes('ebot'), false, 'no Ebot session row needs its history');
    }
    else assert.equal(host.units[0][0].name, 'latest');

    host.visibility(true);
    host.tick();
    await flush();
    assert.equal(host.firstReads(), 1);
    assert.equal(host.timers.size, 0);
  });

  test(kind + ' cleanup prevents pending reads from requesting more or publishing', async () => {
    const host = fixture(kind);
    const release = host.hold(kind === 'sidebar' ? 'contacts' : 'list');
    host.mount();
    const started = host.reads.length;
    assert.ok(started > 0);
    host.dispose();
    release();
    await flush();
    host.requestAsk();
    host.visibility(true);
    host.visibility(false);
    assert.equal(host.timers.size, 0);
    assert.equal(host.hasAsk(), false);
    assert.equal(host.reads.length, started);
    assert.equal(host.units.length, 0);
  });
}

test('a slow panel read stays single-flight and a hidden cycle cannot publish after reveal', async (t) => {
  const host = fixture('panel');
  t.after(() => host.dispose());
  const release = host.hold('list');
  host.mount();
  for (let n = 0; n < 5; n++) host.tick();
  assert.equal(host.firstReads(), 1);
  host.visibility(true);
  host.data.title = 'after reveal';
  host.visibility(false);
  assert.equal(host.firstReads(), 1, 'only the old request may still be in flight');
  release();
  await flush();
  assert.equal(host.firstReads(), 2, 'the reveal is retried immediately when the old request ends');
  assert.equal(host.reads.filter(step => step === 'workspace').length, 1);
  assert.equal(host.units.length, 1);
  assert.equal(host.units[0][0].name, 'after reveal');
});

test('sidebar merges concurrent approval events and skips new reads once hidden', async (t) => {
  const host = fixture('sidebar');
  t.after(() => host.dispose());
  const release = host.hold('board');
  host.mount();
  assert.equal(host.hasAsk(), true);
  await flush();
  for (let n = 0; n < 4; n++) host.requestAsk();
  host.tick();
  assert.equal(host.firstReads(), 1, 'approval events coalesce while the read is active');
  const releaseFollowUp = host.hold('board');
  release();
  await flush();
  assert.equal(host.firstReads(), 2, 'one follow-up does not await the next interval');

  for (let n = 0; n < 4; n++) host.requestAsk();
  releaseFollowUp();
  await flush();
  assert.equal(host.firstReads(), 2, 'events during that follow-up do not form an immediate read chain');

  const releaseHidden = host.hold('board');
  host.tick();
  await flush();
  const count = host.reads.length;
  const published = host.units.length;
  host.visibility(true);
  host.requestAsk();
  host.requestAsk();
  releaseHidden();
  await flush();
  assert.equal(host.reads.length, count, 'the invalidated batch does not proceed to additional files');
  assert.equal(host.units.length, published);
  host.visibility(false);
  await flush();
  assert.equal(host.firstReads(), 4, 'one current read follows reveal');
  assert.equal(host.units.length, published + 1);
});

test('revealing while the sidebar follow-up is pending does not wait for another timer', async (t) => {
  const host = fixture('sidebar');
  t.after(() => host.dispose());
  const release = host.hold('board');
  host.mount();
  await flush();
  host.requestAsk();
  const releaseFollowUp = host.hold('board');
  release();
  await flush();
  assert.equal(host.firstReads(), 2);

  host.visibility(true);
  host.visibility(false);
  assert.equal(host.firstReads(), 2);
  releaseFollowUp();
  await flush();
  assert.equal(host.firstReads(), 3);
});

test('a rejected sidebar read does not free the batch while its other reads are pending', async (t) => {
  const host = fixture('sidebar');
  t.after(() => host.dispose());
  const release = host.hold('contacts');
  const reject = host.hold('inbox');
  host.mount();

  reject(new Error('fixture read failed'));
  await flush();
  host.tick();
  await flush();
  assert.equal(host.firstReads(), 1);
  release();
  await flush();
  assert.equal(host.units.length, 0, 'failed batches cannot publish partial updates');

  host.tick();
  await flush();
  assert.equal(host.firstReads(), 2);
  assert.equal(host.units.length, 1, 'a subsequent valid batch publishes normally');
});

function runningFixture(kind, { snapshot = true, subscription = true, initial = [] } = {}) {
  const activity = [];
  const runningPanelsRef = { current: new Set(initial) };
  const runningIdsRef = { current: new Set(initial) };
  let callback;
  let offCount = 0;
  let resolve;
  let reject;
  const chat = {};
  if (snapshot) {
    chat.running = () => {
      activity.push('snapshot');
      return new Promise((ok, fail) => { resolve = ok; reject = fail; });
    };
  }
  if (subscription) {
    chat.onRunning = (receive) => {
      activity.push('subscribe');
      callback = receive;
      return () => { offCount++; callback = undefined; };
    };
  }
  const context = vm.createContext({
    ...loadExports(runningSubscription), api: { chat }, runningPanelsRef, runningIdsRef,
    setRunningIds(value) {
      runningIdsRef.current = typeof value === 'function' ? value(runningIdsRef.current) : value;
    },
  });
  vm.runInContext(monitorEffect(kind, true), context);
  const dispose = context.mountMonitor();
  return {
    activity, dispose,
    get offCount() { return offCount; },
    ids: () => [...(kind === 'sidebar' ? runningPanelsRef.current : runningIdsRef.current)].sort(),
    emit(panelId, running) { callback?.({ panelId, running }); },
    resolve(ids) { resolve(ids.map(panelId => ({ panelId }))); },
    reject() { reject(new Error('legacy bridge timeout')); },
  };
}

for (const kind of Object.keys(sources)) {
  test(kind + ' overlays the last event per panel on a delayed running snapshot', async () => {
    const host = runningFixture(kind);
    host.emit('A', true);
    host.emit('B', false);
    host.emit('A', false);
    host.emit('A', true);
    assert.deepEqual(host.ids(), ['A'], 'events are visible while the snapshot is pending');

    host.resolve(['B', 'C']);
    await flush();
    assert.deepEqual(host.ids(), ['A', 'C']);
    assert.deepEqual(host.activity, ['subscribe', 'snapshot']);
    host.emit('C', false);
    host.emit('D', true);
    assert.deepEqual(host.ids(), ['A', 'D']);
    host.dispose();
  });

  test(kind + ' unsubscribes and ignores a late running snapshot after cleanup', async () => {
    const host = runningFixture(kind);
    host.emit('A', true);
    host.dispose();
    host.emit('B', true);
    host.resolve(['C']);
    await flush();
    assert.equal(host.offCount, 1);
    assert.deepEqual(host.ids(), ['A']);
  });

  test(kind + ' accepts older snapshot-only and subscription-only bridges', async () => {
    const events = runningFixture(kind, { snapshot: false, initial: ['B'] });
    events.emit('A', true);
    events.emit('B', false);
    assert.deepEqual(events.ids(), ['A']);
    events.dispose();

    const initial = runningFixture(kind, { subscription: false });
    initial.resolve(['C']);
    await flush();
    assert.deepEqual(initial.ids(), ['C']);
    initial.dispose();

    const offline = runningFixture(kind);
    offline.emit('A', true);
    offline.reject();
    await flush();
    offline.emit('C', true);
    assert.deepEqual(offline.ids(), ['A', 'C']);
    offline.dispose();
  });
}
