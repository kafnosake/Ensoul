const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { installPluginGlobals, pluginApiStub } = require('../../scripts/plugin-test-shim');

installPluginGlobals();
const recall = require('./index');

test('Recall reads only explicitly configured Markdown inside the current workspace', async (t) => {
  const tempRoot = path.resolve(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(tempRoot, 'ensoul-recall-test-'));
  t.after(() => {
    if (path.dirname(scratch) === tempRoot && path.basename(scratch).startsWith('ensoul-recall-test-')) {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  const workspace = fs.mkdirSync(path.join(scratch, 'workspace'), { recursive: true });
  const dataRoot = path.join(scratch, 'runtime');
  const outside = fs.mkdirSync(path.join(scratch, 'outside'), { recursive: true });
  const file = path.join(workspace, 'reference.md');
  const foreignFile = path.join(outside, 'reference.md');
  fs.writeFileSync(file, '**A1. Local reference** — ' + 'Local content. '.repeat(20));
  fs.writeFileSync(foreignFile, '**A1. Foreign reference** — Foreign content.');
  fs.symlinkSync(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  const agents = path.join(dataRoot, '.ensoul', 'state', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'test.json'), JSON.stringify({
    name: 'Test agent',
    learned: [{ name: 'Employee recipe', how: 'Result instructions' }],
  }));

  const read = t.mock.method(fs, 'readFileSync');
  let configured = '';
  const api = pluginApiStub({
    workspace,
    dataRoot,
    param: (key, fallback) => key === 'pitfallsFile' ? configured : fallback,
    panels: () => [{ id: 'test-panel', chat: [{ role: 'user', content: 'Local reference' }] }],
  });
  recall.setup(api);
  const list = api.commands[0].handler;
  const prompt = () => api.prompts[0]({ panelId: 'test-panel' });
  assert.match(await list(), /Employee recipe/);
  assert.doesNotMatch(prompt(), /Local reference/);
  assert.ok(read.mock.calls.every(({ arguments: [filePath] }) => !String(filePath).endsWith('.md')));

  configured = 'reference.md';
  const listed = await list();
  assert.match(listed, /Local reference/);
  assert.match(listed, /read_file reference\.md/);
  assert.match(prompt(), /Local reference/);

  const readsBeforeDeniedPaths = read.mock.calls.length;
  for (const refused of ['../outside/reference.md', foreignFile, 'linked/reference.md', '']) {
    configured = refused;
    assert.doesNotMatch(prompt(), /Local reference|Foreign reference/);
    const result = await list();
    assert.match(result, /Employee recipe/);
    assert.doesNotMatch(result, /Local reference|Foreign reference/);
  }
  assert.ok(read.mock.calls.slice(readsBeforeDeniedPaths)
    .every(({ arguments: [filePath] }) => !String(filePath).endsWith('.md')));
});
