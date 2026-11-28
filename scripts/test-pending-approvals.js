const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const dist = process.env.ENSOUL_PENDING_APPROVALS_DIST || path.join(__dirname, '..', 'dist');
const { PendingApprovals, askView } = require(path.join(dist, 'main', 'pending-approvals'));

function fixture() {
  const timers = [];
  const pendingAsk = new PendingApprovals((callback, delay) => {
    const timer = { callback, delay, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  });
  return { pendingAsk, timers };
}

const ask = (name, extras) => ({
  host: 'main', kind: 'chat', text: name, confirm: '确认', cancel: '取消', then: { tool: name }, ...extras,
});

test('a cancelled or superseded timer has no authority over the new approval', () => {
  const { pendingAsk, timers } = fixture();
  const old = ask('old', { autoAcceptMs: 120_000, autoDeadline: 123_000 });
  const next = ask('new', { autoAcceptMs: 120_000, autoDeadline: 123_000 });
  const decided = [];
  const decide = current => { if (pendingAsk.take('p', current)) decided.push(current.text); };
  pendingAsk.put('p', old, () => decide(old));
  assert.equal(pendingAsk.put('p', next, () => decide(next)), old);
  assert.equal(timers[0].cancelled, true);
  timers[0].callback();
  assert.deepEqual(decided, []);
  assert.equal(pendingAsk.get('p'), next);
  timers[1].callback();
  timers[1].callback();
  assert.deepEqual(decided, ['new']);
  assert.equal(pendingAsk.get('p'), undefined);
});

test('cancel and deferred consumption clear the owned timer and keep other approvals', () => {
  const { pendingAsk, timers } = fixture();
  const first = ask('restart_project', { armed: true, autoAcceptMs: 12, autoDeadline: 15 });
  const second = ask('sample', { armed: true });
  let due = 0;
  pendingAsk.put('a', first, () => due++);
  pendingAsk.put('b', second);
  assert.equal(pendingAsk.restartArmed(), true);
  assert.equal(pendingAsk.take('a', first), first);
  assert.equal(pendingAsk.take('a', first), undefined);
  assert.equal(timers[0].cancelled, true);
  timers[0].callback();
  assert.equal(due, 0);
  assert.deepEqual([...pendingAsk.entries()], [['b', second]]);
  assert.equal(pendingAsk.restartArmed(), false);
});

test('approval view keeps the renderer contract and excludes execution and settlement data', () => {
  assert.deepEqual(askView(ask('sample', {
    armed: true, autoAcceptMs: 12, autoDeadline: 15, finishMode() {}, questions: [{ id: 'question' }],
  })), { text: 'sample', confirm: '确认', cancel: '取消', defer: '', armed: true,
    autoAcceptMs: 12, autoDeadline: 15, questions: [{ id: 'question' }] });
  assert.equal(askView(), null);
});

function requestFlow() {
  // 取真实主进程闭包，替换外部 I/O，避免启动窗口或实际执行重启。
  const filename = path.join(__dirname, '..', 'src', 'main', 'index.ts');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.ES2022, true);
  const names = new Set(['runPending', 'raiseAsk', 'requestMode', 'isRestartArmed', 'MODE_ASK_AUTO_MS', 'watchDefer', 'deferTimer', 'idleTicks']);
  const mutable = new Set(['deferTimer', 'idleTicks']);
  const declarations = [];
  function visit(node) {
    if (ts.isVariableDeclaration(node)) {
      const name = node.name.getText(source);
      if (names.has(name)) declarations.push((mutable.has(name) ? 'let ' : 'const ') + node.getText(source) + ';');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(declarations.length, names.size);
  const panel = { id: 'p', kind: 'chat', chat: [] };
  let completeTool;
  let interval;
  let busy = 0;
  const performed = [];
  const { pendingAsk, timers } = fixture();
  const sandbox = vm.createContext({
    module: { exports: {} }, console, pendingAsk, askView, modeDenials: new Map(),
    MODE_TIER: { chat: 0, exec: 1 }, MODE_NAME: { chat: '问答', exec: '执行' },
    t: s => s, toAllWindows() {}, refresh() {}, armResumeOutbox() {},
    busyCount: () => busy,
    setInterval: callback => { interval = { callback, active: true }; return interval; },
    clearInterval: timer => { timer.active = false; },
    store: { panel: () => panel, panelMode: () => 'chat', hostKeyOf: () => 'main', flushNow() {} },
    runToolConfirmed: (tool, args, context) => new Promise(resolve => {
      performed.push({ tool, args, context });
      completeTool = resolve;
    }),
    W: { newId: () => 'message' },
  });
  const code = ts.transpileModule(declarations.join('\n') + '\nmodule.exports = { runPending, raiseAsk, requestMode, watchDefer };', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  vm.runInContext(code, sandbox, { filename });
  return { ...sandbox.module.exports, pendingAsk, timers, performed, complete: out => completeTool(out),
    tick: () => { if (interval?.active) interval.callback(); }, setBusy: count => { busy = count; } };
}

const plugin = { panelId: 'p', text: '同面板的独立审批', then: { tool: 'sample' } };

test('replacing a mode approval settles it, and its old signal cannot remove the replacement', async () => {
  const flow = requestFlow();
  const controller = new AbortController();
  const wait = flow.requestMode('p', 'exec', '', '', controller.signal);
  const replacement = flow.raiseAsk(plugin);
  assert.match(await wait, /取消|作废/);
  controller.abort();
  assert.equal(flow.pendingAsk.get('p'), replacement);
  assert.equal(flow.timers[0].cancelled, true);
});

test('a late generic tool result cannot settle a newer pending mode approval', async () => {
  const flow = requestFlow();
  const first = flow.raiseAsk(plugin);
  const oldRun = flow.runPending('p', first);
  const ctrl = new AbortController();
  let modeResult;
  const mode = flow.requestMode('p', 'exec', '', '', ctrl.signal).then(out => { modeResult = out; });
  flow.complete('上一条工具的回执');
  await oldRun;
  await new Promise(setImmediate);
  assert.equal(modeResult, undefined);
  assert.equal(flow.pendingAsk.get('p').then.tool, 'set_panel_mode');
  ctrl.abort();
  await mode;
  assert.match(modeResult, /作废/);
  assert.equal(flow.pendingAsk.get('p'), undefined);
});

test('an already aborted mode request leaves an unrelated pending card intact', async () => {
  const flow = requestFlow();
  const replacement = flow.raiseAsk(plugin);
  const controller = new AbortController();
  controller.abort();
  assert.match(await flow.requestMode('p', 'exec', '', '', controller.signal), /作废/);
  assert.equal(flow.pendingAsk.get('p'), replacement);
});

test('deferred restarts require two consecutive idle checks and consume all approvals once', async () => {
  const flow = requestFlow();
  const first = ask('restart_project', { armed: true });
  const second = ask('restart_project', { armed: true });
  flow.pendingAsk.put('first', first);
  flow.pendingAsk.put('second', second);
  flow.watchDefer();
  flow.tick();
  flow.setBusy(1);
  flow.tick();
  flow.setBusy(0);
  flow.tick();
  assert.equal(flow.performed.length, 0);
  flow.tick();
  flow.tick();
  assert.equal(flow.performed.length, 1);
  assert.equal(flow.performed[0].tool, 'restart_project');
  assert.equal(flow.performed[0].args.force, true);
  assert.equal(flow.performed[0].context.panelId, 'first');
  assert.equal(flow.pendingAsk.get('first'), undefined);
  assert.equal(flow.pendingAsk.get('second'), undefined);
  flow.complete('fake restart completed');
  await new Promise(setImmediate);
});
