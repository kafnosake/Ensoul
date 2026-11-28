'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Module = require('node:module');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

installPluginGlobals();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-recipes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project');
  const dataRoot = path.join(root, 'profile');
  const api = pluginApiStub({ workspace, dataRoot });
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  };
  return { root, workspace, dataRoot, api, put };
}

test('本地查做法返回角色卡工作流和 work 正文，排除员工自留经验本及符号链接', async t => {
  const { root, workspace, api, put } = fixture(t);
  const agents = api.dataPath('.ensoul/state/agents');
  put(path.join(agents, 'worker.json'), {
    id: 'worker', name: '工程员工',
    learned: [{ name: 'Atlas 纹理重建', how: '先校准像素，然后导出图集。', at: 1234 }],
  });
  put(path.join(agents, 'bad.json'), '{broken');
  put(api.dataPath('.ensoul/state/experience/worker.json'), [
    { title: 'Atlas 纹理重建', how: '员工私人文本' },
  ]);
  put(path.join(workspace, 'work', 'manual.md'), '# Atlas 纹理重建\n验证像素完整。');
  put(path.join(workspace, 'manual.md'), 'Atlas 纹理重建 根目录以外的选项。');
  put(path.join(workspace, 'work', 'credentials.json'), 'Atlas 纹理重建 凭据文件。');
  const outside = path.join(root, 'outside');
  put(path.join(outside, 'external.md'), 'Atlas 纹理重建 外部文件。');
  fs.symlinkSync(outside, path.join(workspace, 'work', 'external'), 'junction');

  const file = path.join(__dirname, '..', 'plugins', 'recipes', 'index.js');
  assert.ok(fs.existsSync(file), '发行插件应提供本地 recipe_search');
  require(file).setup(api);
  assert.equal(api.toolSpecs.find(x => x.name === 'recipe_search').spec.level, 'read');
  const search = api.tools.get('recipe_search');
  const { hits } = JSON.parse(await search({ query: 'ATLAS 纹理重建' }));
  assert.deepEqual(hits.map(x => x.recipeType), ['learned', 'work']);
  assert.equal(hits[0].source.agentId, 'worker');
  assert.equal(hits[0].source.learnedName, 'Atlas 纹理重建');
  assert.match(hits[0].text, /校准像素/);
  assert.equal(hits[1].source.path, 'work/manual.md');
  assert.match(hits[1].text, /验证像素/);
  assert.deepEqual(JSON.parse(await search({ query: '香蕉烘焙' })).hits, []);
});

test('查做法限制数量和正文并能直接看到本次刚保存的条目', async t => {
  const { api, put } = fixture(t);
  require('../plugins/recipes').setup(api);
  const search = api.tools.get('recipe_search');
  const file = api.dataPath('.ensoul/state/agents/worker.json');
  put(file, { learned: [
    { name: 'Relay 第一流程', how: '细节'.repeat(800) },
    { name: 'Relay 第二流程', how: '短正文' },
  ] });
  const first = JSON.parse(await search({ query: 'relay', limit: 1, maxChars: 500 }));
  assert.equal(first.hits.length, 1);
  assert.equal(first.returnedChars, 500);
  assert.equal(first.hits[0].text.length, 500);
  assert.equal(first.hits[0].truncated, true);
  put(file, { learned: [{ name: 'Relay 第三流程', how: '重新加载后可直接使用' }] });
  assert.equal(JSON.parse(await search({ query: 'relay' })).hits[0].source.learnedName, 'Relay 第三流程');
});

test('逐次选择查会话，跳过私密、当前会话、其他工作区和旧的无归属会话', async t => {
  const { api, dataRoot, workspace, put } = fixture(t);
  const original = Module._load;
  let profileReads = 0;
  t.mock.method(Module, '_load', function (name, ...args) {
    if (name === 'electron') {
      profileReads++;
      return { app: { getPath: () => dataRoot } };
    }
    return original.call(this, name, ...args);
  });
  const chat = content => [{ id: 'answer', role: 'assistant', content }];
  put(path.join(dataRoot, 'workspace.json'), { workspace, panels: {
    archivedBody: { id: 'archivedBody', title: '拆分会话' },
    self: { id: 'self', chat: chat('tracker 当前会话') },
    private: { id: 'private', privacy: true, chat: chat('tracker 私密会话') },
  } });
  put(path.join(dataRoot, 'panels', 'archivedBody.json'), { chat: [
    ...chat('tracker 拆分的做法'), { role: 'user', ctx: true, content: 'tracker 机器上下文' },
  ] });
  for (const panel of [
    { id: 'own', workspace, chat: chat('tracker 已归档的做法') },
    { id: 'other', workspace: workspace + '-other', chat: chat('tracker 另一个项目') },
    { id: 'unscoped', chat: chat('tracker 旧会话') },
  ]) put(path.join(dataRoot, 'closed', panel.id + '.json'), panel);
  require('../plugins/recipes').setup(api);
  const search = api.tools.get('recipe_search');
  const ctx = { panelId: 'self' };
  assert.deepEqual(JSON.parse(await search({ query: 'tracker' }, ctx)).hits, []);
  assert.equal(profileReads, 0);
  const result = JSON.parse(await search({ query: 'tracker', includeHistory: true }, ctx));
  assert.deepEqual(result.hits.map(x => x.source.panelId).sort(), ['archivedBody', 'own']);
  assert.ok(result.hits.every(hit => hit.recipeType === 'history'));
});
