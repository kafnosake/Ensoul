'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

installPluginGlobals();

test('员工只查自己的经验正文，部门经理查同事仍只有摘要', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-personal-recipe-'));
  const dispatch = require('../plugins/dispatch');
  t.after(() => {
    dispatch.dispose();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const panels = [
    { id: 'employee', title: 'Engineer', chat: [
      { role: 'user', content: '以前 Relay 校验怎么做？' },
      { role: 'user', content: '机器生成的提示', ctx: true },
    ] },
    { id: 'manager', title: 'Manager', chat: [] },
    { id: 'peer', title: 'Peer', chat: [{ role: 'user', content: '以前 Relay 校验怎么做？' }] },
    { id: 'outside', title: 'Outside', chat: [{ role: 'user', content: '以前 Relay 校验怎么做？' }] },
  ];
  const api = pluginApiStub({ workspace, dataRoot: path.join(workspace, 'profile'), panels: () => panels });
  const put = (rel, value) => {
    const target = api.dataPath(rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value), 'utf8');
  };
  for (const [id, name, role] of [
    ['e', 'Engineer', 'member'], ['m', 'Manager', 'manager'], ['p', 'Peer', 'member'],
  ]) {
    put('.ensoul/state/agents/' + id + '.json', {
      id, name, panel: panels.find(panel => panel.title === name).id, dept: 'Studio', role,
    });
  }
  put('.ensoul/state/dispatch.json', {
    companies: [{ id: 'studio', name: 'Studio' }],
    depts: [{ name: 'Studio', company: 'studio', manager: 'm', members: ['e', 'p'] }],
  });
  dispatch.setup(api);
  const self = { panelId: 'employee' };
  const recipe = {
    title: 'Relay 校验',
    how: '先跑原始样例。' + '核对结果。'.repeat(38) + '私有全文验收口径。',
    files: ['samples/fixture.txt'],
  };
  assert.match(await api.tools.get('remember')(recipe, self), /私人经验本/);
  const personalFile = api.dataPath('.ensoul/state/experience/Engineer.json');
  assert.match(fs.readFileSync(personalFile, 'utf8'), /私有全文验收口径/);
  assert.equal(fs.existsSync(api.dataPath('.ensoul/skills')), false);

  const recall = api.tools.get('recall');
  assert.match(await recall({ q: 'RELAY', details: true }, self), /私有全文验收口径/);
  assert.match(await recall({ q: 'RELAY', details: true }, self), /samples\/fixture.txt/);
  const manager = await recall({ emp: 'Engineer', q: 'Relay', details: true }, { panelId: 'manager' });
  assert.match(manager, /Relay 校验/);
  assert.doesNotMatch(manager, /私有全文验收口径|samples\/fixture/);
  assert.doesNotMatch(await recall({ emp: 'Engineer', q: 'Relay', details: true }, { panelId: 'peer' }), /Relay 校验|私有全文/);
  assert.doesNotMatch(await recall({ emp: 'Engineer', q: 'Relay', details: true }, { panelId: 'outside' }), /Relay 校验|私有全文/);

  const prompt = ctx => api.prompts.map(fn => fn(ctx)).join('\n');
  assert.match(prompt(self), /【与你这轮相关的个人经验】[\s\S]*Relay 校验[\s\S]*"details":true/);
  assert.doesNotMatch(prompt({ panelId: 'peer' }), /【与你这轮相关的个人经验】|私有全文/);
  assert.doesNotMatch(prompt({ panelId: 'outside' }), /【与你这轮相关的个人经验】|私有全文/);
  panels[0].chat.push({ role: 'user', content: '香蕉烘焙' });
  assert.doesNotMatch(prompt(self), /【与你这轮相关的个人经验】/);
});

test('自动召回从当前应用数据读取角色卡，用真实来源定位长步骤', t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-public-recall-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const api = pluginApiStub({
    workspace,
    dataRoot: path.join(workspace, 'profile'),
    panels: () => [{ id: 'project', chat: [{ role: 'user', content: 'Relay 纹理重建' }] }],
  });
  const file = api.dataPath('.ensoul/state/agents/worker.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    name: '工程员工', learned: [{ name: 'Relay 纹理重建', how: '操作顺序。'.repeat(70) }],
  }), 'utf8');
  require('../plugins/recall').setup(api);
  const note = api.prompts[0]({ panelId: 'project' });
  assert.match(note, /Relay 纹理重建/);
  assert.match(note, /recipe_search|\.ensoul\/state\/agents\/worker\.json/);
  assert.doesNotMatch(note, /use_skill/);
});
