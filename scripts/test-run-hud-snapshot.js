const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function fixture() {
  // Extract the actual HUD data functions. Native and renderer code is never required.
  const file = path.join(__dirname, '..', 'plugins', 'run-hud', 'index.js');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const wanted = new Set(['liveOf', 'runningPanels', 'snapshot', 'human']);
  const declarations = [];
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && wanted.has(node.name?.text)) declarations.push(node.getText(source));
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'seenStarts') {
      declarations.push('const ' + node.getText(source) + ';');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  let now = 100_000;
  let panels = [];
  const running = new Set();
  const reads = [];
  const progressReads = [];
  const progress = new Map();
  const sandbox = vm.createContext({
    path, ROWS_MAX: 3, JOURNAL: 'turn-journal.json', layoutHeight: (_asks, count) => count * 20,
    Date: { now: () => now }, t: value => value,
    fs: {
      readdirSync: dir => { reads.push(dir); return ['inactive-project']; },
      readFileSync: file => { reads.push(file); return JSON.stringify({ turns: [{ panelId: 'stale-journal', at: 99_000, step: 'shell command' }] }); },
      existsSync: () => true,
    },
    api: {
      dataPath: file => file,
      panels: () => panels,
      isRunning: id => running.has(id),
      live: { list: id => { progressReads.push(id); return progress.get(id) || []; } },
    },
  });
  vm.runInContext(declarations.join('\n') + '\nglobalThis.readSnapshot = snapshot;', sandbox, { filename: file });
  return {
    snapshot: () => JSON.parse(JSON.stringify(sandbox.readSnapshot())),
    update: (list, ids) => { panels = list; running.clear(); ids.forEach(id => running.add(id)); },
    stepTime: next => { now = next; },
    progress, reads, progressReads,
  };
}

test('an idle snapshot makes no journal, directory or progress reads', () => {
  const hud = fixture();
  hud.update([{ id: 'old', title: '旧记录', status: 'working' }], []);
  const snapshot = hud.snapshot();
  assert.deepEqual(snapshot.rows, []);
  assert.equal(snapshot.more, 0);
  assert.equal(snapshot.total, 0);
  assert.deepEqual(hud.reads, []);
  assert.deepEqual(hud.progressReads, []);
});

test('active rows use the current assistant creation time, newest first, and read progress only for the visible rows', () => {
  const hud = fixture();
  hud.update([
    { id: 'stale-journal', title: '最早', liveTurn: { createdAt: 80_000, actions: ['debug log'] } },
    { id: 'newer', title: '最新', liveTurn: { createdAt: 97_000 } },
    { id: 'middle', liveTurn: { createdAt: 96_000 } },
    { id: 'older', liveTurn: { createdAt: 90_000 } },
    { id: 'not-running', title: '磁盘旧状态', status: 'working', liveTurn: { createdAt: 98_000 } },
  ], ['stale-journal', 'newer', 'middle', 'older']);
  hud.progress.set('newer', [{ label: '' }, { label: '生成中', note: '测试', percent: 140 }]);
  const view = hud.snapshot();
  assert.deepEqual(view.rows.map(r => [r.panelId, r.at, r.elapsed, r.step, r.pct]), [
    ['newer', 97_000, '3s', '生成中 · 测试', 100],
    ['middle', 96_000, '4s', '干活中', -1],
    ['older', 90_000, '10s', '干活中', -1],
  ]);
  assert.equal(view.total, 4);
  assert.equal(view.more, 1);
  assert.deepEqual(hud.progressReads, ['newer', 'middle', 'older']);
  assert.deepEqual(hud.reads, []);
});

test('a run without a published assistant advances until the actual start arrives and is forgotten when idle', () => {
  const hud = fixture();
  hud.update([{ id: 'panel', title: '等待正文' }], ['panel']);
  assert.equal(hud.snapshot().rows[0].elapsed, '0s');
  hud.stepTime(104_000);
  assert.equal(hud.snapshot().rows[0].elapsed, '4s');
  hud.update([{ id: 'panel', liveTurn: { createdAt: 95_000 } }], ['panel']);
  assert.equal(hud.snapshot().rows[0].elapsed, '9s');
  hud.update([{ id: 'panel' }], []);
  hud.snapshot();
  hud.stepTime(108_000);
  hud.update([{ id: 'panel' }], ['panel']);
  assert.equal(hud.snapshot().rows[0].elapsed, '0s');
  assert.deepEqual(hud.reads, []);
});

test('progress keeps unknown percentages out of the HUD and preserves real zero and numeric input', () => {
  const file = path.join(__dirname, '..', 'plugins', 'run-hud-progress', 'index.js');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, t: message => message }, { filename: file });
  // Progress updates share a key. The real core merges each update into the previous one.
  const mainFile = path.resolve(__dirname, '../src/main/index.ts');
  const main = ts.createSourceFile(mainFile, fs.readFileSync(mainFile, 'utf8'), ts.ScriptTarget.ES2022, true);
  let setupSink;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(main) === 'setLiveSink') setupSink = node;
    else ts.forEachChild(node, visit);
  }
  visit(main);
  assert.ok(setupSink);
  let live, report;
  vm.runInNewContext(ts.transpileModule(setupSink.getText(main), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    setLiveSink(sink) { live = sink; }, liveTasks: new Map(), liveOwner: new Map(), livePush() {},
  });
  module.exports.setup({
    addTool(_spec, fn) { report = fn; }, addPrompt() {}, log() {},
    live,
  });
  for (const [percent, expected] of [
    [null, undefined], ['', undefined], ['  ', undefined], [false, undefined], [[], undefined],
    [undefined, undefined], [-1, undefined], [101, undefined], [0, 0], ['0', 0], [' 32.6 ', 33], [100, 100], [null, undefined],
  ]) {
    const result = report({ text: '进度', percent }, { panelId: 'panel-a' });
    assert.equal(JSON.parse(result).ok, true);
    const [shown] = live.list('panel-a');
    assert.equal(shown.label, '进度');
    assert.equal(shown.percent, expected);
  }
});
