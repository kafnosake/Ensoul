#!/usr/bin/env node
/*
 * 「员工当子代理」这件事在界面上看得见 —— 派单工位要挂进**发起面板的右侧栏**。
 *
 *   node scripts/test-subagent-side-tab.js
 *
 * ── 它盯的是哪条线 ────────────────────────────────────────────────────
 *
 * 子代理插件建完 hidden 面板会顺手把它挂到发起面板右栏（plugins/subagent/index.js）。
 * 派单的 spawnStation（plugins/dispatch/index.js）以前**整整漏了这一段**：
 * 工位是 hidden 的、不占布局，也不挂侧栏 —— 于是员工被派了活，界面上一个入口都没有。
 *
 * 这个测试只用真插件 + 测试垫片（scripts/plugin-test-shim.js），不碰 Electron：
 * 它验的就是「派一次活之后，发起面板的 sideTabs 里多了一页它自己的工位」，
 * 以及"页签用的是同一套字段、同一套 id 规则"（`panel:<工位 id>`）。
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');

installPluginGlobals();

/** 一块最小可用的工作区：够插件读名册、写盘、开面板 */
function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-side-tab-'));
  const write = (rel, value) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  };
  // 一张员工卡（有模型 = 开得出一枚工位）
  write('.ensoul/state/agents/emp-dev.json', {
    id: 'emp-dev', name: '开发员', dept: '开发组', role: 'member',
    model: 'stub::model', prompt: '', skills: [], learned: [], history: [],
  });
  // 名册：一个部门、经理是 owner 那块面板上的人
  write('.ensoul/state/dispatch.json', {
    companies: [{ id: 'co', name: '示例星桥工作室' }],
    depts: [{ name: '开发组', company: 'co', manager: 'emp-dev', members: ['emp-dev'] }],
  });
  return root;
}

/**
 * 任务账的**最小替身**：派单会 submit / request / get / list，测试只要它别炸、
 * 并且记下 originPanelId（挂侧栏那一处不读它，但别的分支会）。
 *
 * 为什么不直接上 dist/main 那份 TaskService：这一条验的是**挂侧栏**（插件那一段），
 * 不该被主进程构建产物拖着 —— 那样单跑这个文件就得先 build 一次。
 */
function fakeTasks() {
  let n = 0;
  const records = [];
  return {
    records,
    submit(request, context) {
      const task = { id: `task-${++n}`, status: 'queued', createdAt: Date.now(), ...request, originPanelId: context.panelId };
      records.push(task);
      return { ok: true, task };
    },
    request: (requestId, panelId) => records.find((t) => t.requestId === requestId && t.originPanelId === panelId),
    get: (id) => records.find((t) => t.id === id),
    list: () => records.slice(),
    cancel: () => ({ ok: true }),
    accept: () => ({ ok: true }),
    delivered: () => {},
    cancelCorrelation: () => ({ ok: true }),
  };
}

test('派一次活 → 发起面板右侧栏多出那枚工位', async () => {
  const root = workspace();
  const created = [];
  const patched = [];
  /** 发起面板本体：测试里它得**有 sideTabs 数组**，跟真宿主一样 */
  const origin = { id: 'owner', title: '发起人', sideTabs: [{ id: 'file:readme.md', kind: 'file', file: 'readme.md' }] };
  const panels = [origin];
  const api = pluginApiStub({
    workspace: root,
    tasks: fakeTasks(),
    panels: () => panels,
    createPanel: (partial) => {
      const panel = { id: `stub-panel-${created.length + 1}`, ...(partial || {}) };
      created.push(panel);
      panels.push(panel);
      return panel;
    },
    patchPanel: (id, patch) => {
      patched.push({ id, patch });
      const hit = panels.find((p) => p.id === id);
      if (hit) Object.assign(hit, patch);
      return hit || null;
    },
  });

  const plugin = require('../plugins/dispatch');
  plugin.setup(api);
  const dispatch = api.tools.get('dispatch');
  assert.equal(typeof dispatch, 'function', 'dispatch 工具该注册上');

  const out = JSON.parse(await dispatch({ emp: '开发员', task: '做一件小事' }, { panelId: 'owner' }));
  assert.equal(out.ok, true, `派单该成功：${out.error || ''}`);

  const station = created[0].id;
  const own = patched.find((p) => p.id === 'owner' && p.patch.sideTabs);
  assert.ok(own, '发起面板该被 patch 上一次 sideTabs');
  const tabIds = own.patch.sideTabs.map((t) => t.id);
  assert.ok(tabIds.includes(`panel:${station}`), `侧栏该多出 panel:${station}，实际 ${JSON.stringify(tabIds)}`);
  assert.equal(own.patch.sideActive, `panel:${station}`, 'sideActive 该切到这枚工位');
  assert.equal(own.patch.sideView, 'panel', 'sideView 该是 panel（跟子代理插件同一套字段）');
  assert.ok(tabIds.includes('file:readme.md'), '原有的页不能被覆盖掉');
  plugin.dispose();
});

test('派第二件活 → 侧栏是两页，不是顶掉前一页；重复挂同一枚只切过去', async () => {
  const root = workspace();
  const created = [];
  const patched = [];
  const origin = { id: 'owner', title: '发起人', sideTabs: [] };
  const panels = [origin];
  const api = pluginApiStub({
    workspace: root,
    tasks: fakeTasks(),
    panels: () => panels,
    createPanel: (partial) => {
      const panel = { id: `stub-panel-${created.length + 1}`, ...(partial || {}) };
      created.push(panel);
      panels.push(panel);
      return panel;
    },
    patchPanel: (id, patch) => {
      patched.push({ id, patch });
      const hit = panels.find((p) => p.id === id);
      if (hit) Object.assign(hit, patch);
      return hit || null;
    },
  });
  const plugin = require('../plugins/dispatch');
  plugin.setup(api);
  const dispatch = api.tools.get('dispatch');

  await dispatch({ emp: '开发员', task: '第一件' }, { panelId: 'owner' });
  await dispatch({ emp: '开发员', task: '第二件' }, { panelId: 'owner' });

  const last = patched.filter((p) => p.id === 'owner' && p.patch.sideTabs).pop();
  const ids = last.patch.sideTabs.map((t) => t.id);
  assert.equal(ids.length, 2, `两件活该是两页，实际 ${JSON.stringify(ids)}`);
  assert.ok(ids[0] !== ids[1], '两页各自是各自的工位');
  plugin.dispose();
});

test('同一枚工位重复挂 → 只切过去，不叠第二页', async () => {
  const root = workspace();
  const created = [];
  const patched = [];
  const origin = { id: 'owner', title: '发起人', sideTabs: [] };
  const panels = [origin];
  /** 每次 createPanel 都给**同一枚** id：这就是"同一枚工位被重复挂"的那种局面 */
  const api = pluginApiStub({
    workspace: root,
    tasks: fakeTasks(),
    panels: () => panels,
    createPanel: (partial) => {
      const panel = { id: 'stub-panel-same', ...(partial || {}) };
      created.push(panel);
      panels.push(panel);
      return panel;
    },
    patchPanel: (id, patch) => {
      patched.push({ id, patch });
      const hit = panels.find((p) => p.id === id);
      if (hit) Object.assign(hit, patch);
      return hit || null;
    },
  });
  const plugin = require('../plugins/dispatch');
  plugin.setup(api);
  const dispatch = api.tools.get('dispatch');

  await dispatch({ emp: '开发员', task: '第一件' }, { panelId: 'owner' });
  await dispatch({ emp: '开发员', task: '第二件' }, { panelId: 'owner' });

  const last = patched.filter((p) => p.id === 'owner' && p.patch.sideTabs).pop();
  const ids = last.patch.sideTabs.map((t) => t.id);
  assert.equal(ids.length, 1, `同一枚工位只该有一页，实际 ${JSON.stringify(ids)}`);
  assert.equal(ids[0], 'panel:stub-panel-same', 'id 规则必须是 panel:<面板 id>');
  assert.equal(last.patch.sideActive, 'panel:stub-panel-same', '重复挂该把这一页切成当前页');
  plugin.dispose();
});

test('挂不上不能连累派单（patchPanel 抛错也照派）', async () => {
  const root = workspace();
  const created = [];
  const origin = { id: 'owner', title: '发起人', sideTabs: [] };
  const api = pluginApiStub({
    workspace: root,
    tasks: fakeTasks(),
    panels: () => [origin],
    createPanel: (partial) => {
      const panel = { id: `stub-panel-${created.length + 1}`, ...(partial || {}) };
      created.push(panel);
      return panel;
    },
    patchPanel: (id, patch) => {
      // 只让"挂侧栏"这一下炸，别的 patch（工位自己的工具白名单）照常
      if (patch && patch.sideTabs) throw new Error('side dock is on fire');
      return null;
    },
  });
  const plugin = require('../plugins/dispatch');
  plugin.setup(api);
  const dispatch = api.tools.get('dispatch');
  const out = JSON.parse(await dispatch({ emp: '开发员', task: '照派' }, { panelId: 'owner' }));
  assert.equal(out.ok, true, '挂侧栏失败不该让派单失败');
  assert.ok(out.taskId, '任务该照旧登记上');
  plugin.dispose();
});
