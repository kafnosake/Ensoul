const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-storage-integration-'));
const data = path.join(box, 'data');
const a = path.join(box, 'a');
const b = path.join(box, 'b');
for (const dir of [data, a, b]) fs.mkdirSync(dir);
process.env.ENSOUL_WORKSPACE = a;
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getPath: () => data, getAppPath: () => path.resolve(__dirname, '..'), getVersion: () => 'test' },
} };
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);
global.t = text => text;
const { setWorkspaceRoot } = require('../src/main/fsapi.ts');
const { projectDataPath } = require('../src/main/storage.ts');
test.after(() => fs.rmSync(box, { recursive: true, force: true }));

test('tool output remains readable in the same panel after switching projects', () => {
  const { archiveToolResult } = require('../src/main/agent.ts');
  const output = 'tool-result-'.repeat(250);
  setWorkspaceRoot(a);
  archiveToolResult('storage-test', output, { panelId: 'storage-panel' });
  const dir = path.join(data, '.ensoul/panels/storage-panel');
  assert.ok(fs.existsSync(dir), 'panel output uses fixed application data root');
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  setWorkspaceRoot(b);
  assert.equal(fs.readFileSync(path.join(dir, files[0]), 'utf8'), output);
  assert.equal(fs.existsSync(path.join(a, '.ensoul/panels/storage-panel')), false);
});

test('turn journal cache and writes follow the original project partition', () => {
  const { turnStart } = require('../src/main/turn-journal.ts');
  setWorkspaceRoot(a);
  turnStart('panel-a', 1, 'A');
  const journalA = projectDataPath('.ensoul/state/turn-journal.json', a);
  assert.ok(fs.existsSync(journalA), 'journal is stored outside project files');
  setWorkspaceRoot(b);
  turnStart('panel-b', 2, 'B');
  const journalB = projectDataPath('.ensoul/state/turn-journal.json', b);
  assert.deepEqual(JSON.parse(fs.readFileSync(journalA)).turns.map(item => item.panelId), ['panel-a']);
  assert.deepEqual(JSON.parse(fs.readFileSync(journalB)).turns.map(item => item.panelId), ['panel-b']);
});

test('tool records survive until their exact turn is committed, including two overlapping saves', () => {
  setWorkspaceRoot(a);
  const { store } = require('../src/main/store.ts');
  const { turnToolAppend, reconcileTurnTools } = require('../src/main/turn-journal.ts');
  const panel = store.createPanel({ kind: 'chat' });
  const file = projectDataPath('.ensoul/state/turn-tools/' + panel.id + '.jsonl', a);
  const call = id => ({ id, name: 'example', args: '{}', result: id });
  turnToolAppend(panel.id, 'first', call('one'));
  turnToolAppend(panel.id, 'first', call('one'));
  turnToolAppend(panel.id, 'second', call('two'));
  assert.equal(reconcileTurnTools(panel.id), true);
  assert.equal(fs.existsSync(file), true, 'a debounced save has not committed yet');
  assert.equal(reconcileTurnTools(panel.id), false);
  assert.deepEqual(panel.chat.map(m => [m.id, m.toolCalls.map(c => c.id)]), [['first', ['one']], ['second', ['two']]]);
  assert.equal(store.flushNow(), true);
  assert.equal(fs.existsSync(file), false);
});

test('private turns keep prompts and tool results out of both recovery files', () => {
  setWorkspaceRoot(a);
  const { store } = require('../src/main/store.ts');
  const { turnStart, turnStep, turnToolAppend, forgetPanelJournal } = require('../src/main/turn-journal.ts');
  const panel = store.createPanel({ kind: 'chat' });
  turnStart(panel.id, 1, 'earlier-visible');
  const file = projectDataPath('.ensoul/state/turn-tools/' + panel.id + '.jsonl', a);
  const call = { id: 'tool', name: 'example', args: '{}', result: 'private-result' };
  turnToolAppend(panel.id, 'early', call);
  store.setPanelPrivacy(panel.id, true);
  forgetPanelJournal(panel.id);
  turnStart(panel.id, 2, 'private-prompt');
  turnStep(panel.id, 'tool', 'private-note');
  turnToolAppend(panel.id, 'private', call);
  assert.equal(fs.existsSync(file), false);
  const progress = fs.readFileSync(projectDataPath('.ensoul/state/turn-journal.json', a), 'utf8');
  for (const secret of [panel.id, 'earlier-visible', 'private-prompt', 'private-note']) assert.equal(progress.includes(secret), false);
  store.flushNow();
});

test('chat can recover before choosing a project, and an unreadable journal cannot block the next turn', t => {
  const paths = require('../src/main/fsapi.ts');
  const { store } = require('../src/main/store.ts');
  const journal = require('../src/main/turn-journal.ts');
  const panel = store.createPanel({ kind: 'chat' });
  const original = paths.workspaceRoot;
  t.after(() => { paths.workspaceRoot = original; store.flushNow(); });
  paths.workspaceRoot = () => '';
  journal.turnStart(panel.id, 3, 'first message');
  journal.turnToolAppend(panel.id, 'unassigned', { id: 'one', name: 'example', args: '{}', result: 'one' });
  assert.equal(journal.reconcileTurnTools(panel.id), true);
  assert.equal(store.flushNow(), true);
  paths.workspaceRoot = () => a;
  const file = projectDataPath('.ensoul/state/turn-tools/' + panel.id + '.jsonl', a);
  fs.mkdirSync(file, { recursive: true });
  assert.equal(journal.reconcileTurnTools(panel.id), false);
  assert.ok(fs.statSync(file).isDirectory());
});

test('extension installation defaults to user scope and retains explicit project scope', () => {
  const file = path.join(__dirname, '../src/main/extension-storage.ts');
  const install = fs.existsSync(file) ? require(file).installPluginFiles : undefined;
  assert.equal(typeof install, 'function', 'managed extension installer exists');
  const plan = { id: 'storage-test', targetDir: '.ensoul/plugins/storage-test',
    files: [{ rel: 'index.js', data: Buffer.from('module.exports = {};') }] };
  const globalDir = install(plan, a);
  assert.equal(globalDir, path.join(data, '.ensoul/plugins/storage-test'));
  assert.equal(fs.readFileSync(path.join(globalDir, 'index.js'), 'utf8'), 'module.exports = {};');
  assert.equal(fs.existsSync(path.join(a, plan.targetDir)), false);
  const projectDir = install(plan, b, 'workspace');
  assert.equal(projectDir, path.join(b, plan.targetDir));
  assert.equal(fs.readFileSync(path.join(projectDir, 'index.js'), 'utf8'), 'module.exports = {};');
});

function migrationFixture(migrate) {
  const { WorkspaceMigration } = require('../src/main/workspace-migration.ts');
  const prepared = [];
  return { prepared, service: new WorkspaceMigration({
    migrateLegacy() {}, prepare: dir => prepared.push(dir), migrate,
  }) };
}

test('a failed migration leaves the original workspace active', async () => {
  const { service, prepared } = migrationFixture(async () => ({ errors: [{ source: 'state.json', error: 'locked' }] }));
  let selected = a;
  await assert.rejects(service.open(b, a, () => 0, root => { selected = root; return root; }), /locked/);
  assert.equal(selected, a);
  assert.deepEqual(prepared, [b, a]);
});

test('the active project starts even when a recent project cannot migrate', async () => {
  const { service, prepared } = migrationFixture(async root => {
    if (root === b) throw new Error('inaccessible');
    return { errors: [], reportFile: 'report.json' };
  });
  await service.start(a, [b, a], () => true);
  assert.deepEqual(prepared, [a, b, a]);
});

test('two requests cannot activate competing roots while a migration is in progress', async () => {
  let done;
  let busy = 0;
  const { service, prepared } = migrationFixture(() => new Promise(resolve => { done = resolve; }));
  const activated = [];
  const commit = dir => { activated.push(dir); return dir; };
  const first = service.open(b, a, () => busy, commit);
  await assert.rejects(service.open(a, a, () => busy, commit), /迁移/);
  busy = 1;
  done({ errors: [], reportFile: '' });
  await assert.rejects(first, /任务/);
  assert.deepEqual(activated, []);
  assert.deepEqual(prepared, [b, a]);
  busy = 0;
  const next = service.open(b, a, () => busy, commit);
  done({ errors: [], reportFile: '' });
  assert.equal(await next, b);
  assert.deepEqual(activated, [b]);
});
