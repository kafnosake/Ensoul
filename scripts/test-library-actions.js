const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { bootTestHost } = require('./headless-test-host.cjs');

const json = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body));
};
const template = (id, name, extra = {}) => ({
  id, name, title: name, kind: 'chat', look: { accent: '#375bec' },
  spec: { systemPrompt: name + ' prompt' }, ...extra,
});
const craftPath = (workspace, id) => path.join(workspace, '.ensoul/library/components', id + '.json');

test('模板库通过真实主进程返回实例化和删除回执', async (t) => {
  const product = path.resolve(__dirname, '..');
  const { root, workspace, userData, invoke, store } = await bootTestHost(t, { prepare(root) {
    fs.cpSync(path.join(product, 'dist/shared'), path.join(root, 'dist/shared'), { recursive: true });
    for (const rel of ['plugins/library/index.js', 'plugins/library/presets.json', 'src/shared/ensoulpack.js']) {
      const to = path.join(root, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(product, rel), to);
    }
    json(path.join(root, 'userData/.ensoul/state/library.json'), { items: [
      template('mine-private', '私人模板', { privacy: true, chat: [{ role: 'user', content: '不能进入新面板' }], draft: '旧草稿' }),
      template('legacy-wrong-workspace', '上一个工作区的缓存', { source: 'ws', preset: true }),
    ] });
  } });
  const statePath = path.join(userData, '.ensoul/state/library.json');
  const view = () => invoke('ext:section', 'library', 'shelf');
  const row = async (id) => (await view()).rows.find((entry) => entry.value === id);
  const act = (action, key) => invoke('ext:sectionAction', 'library', 'shelf', action, key);
  const acted = async (action, id) => {
    const entry = await row(id);
    assert.ok(entry, '应列出 ' + id);
    return act(action, entry.id);
  };

  await t.test('内置、个人、声明和项目模板只创建干净的新面板', async () => {
    assert.ok(await view(), '真正的插件已安装库动作');
    assert.ok(!(await invoke('ext:sections')).some((entry) => entry.plugin === 'library' && entry.id === 'shelf'));
    assert.equal(await row('legacy-wrong-workspace'), undefined);

    const original = invoke('panel:create', { kind: 'chat', title: '已声明的原面板', spec: { systemPrompt: '原模板提示词' },
      chat: [{ id: 'm1', role: 'user', content: '既有对话', createdAt: 1 }] });
    invoke('panel:patch', original.id, { draft: '来源草稿' });
    assert.ok(invoke('cmp:declare', original.id, '声明模板'));
    json(craftPath(workspace, 'workspace-template'), template('workspace-template', '项目模板'));

    for (const [id, isPrivate] of [['panel-privacy-session', true], ['mine-private', true], [original.id, false], ['workspace-template', false]]) {
      const before = new Set(Object.keys(store.state.panels));
      assert.equal((await acted('open', id)).ok, true);
      const added = Object.values(store.state.panels).filter((panel) => !before.has(panel.id));
      assert.equal(added.length, 1);
      const [fresh] = added;
      assert.notEqual(fresh.id, id);
      assert.equal(Boolean(fresh.privacy), isPrivate);
      assert.deepEqual(fresh.chat, []);
      assert.equal(fresh.draft ?? '', '');
      assert.equal(fresh.component, undefined);
      if (id === original.id) assert.equal(fresh.spec.systemPrompt, '原模板提示词');
      if (id === 'workspace-template') assert.equal(fresh.spec.systemPrompt, '项目模板 prompt');
    }
    assert.equal(store.panel(original.id).chat[0].content, '既有对话');
    assert.equal(store.panel(original.id).draft, '来源草稿');

    const error = await act('open', '..');
    assert.equal(error.ok, false);
    const failCreate = t.mock.method(store, 'createPanel', () => null);
    try {
      assert.equal((await acted('open', 'mine-private')).ok, false);
    } finally {
      failCreate.mock.restore();
    }

    const craft = path.join(userData, '.ensoul/library/components', original.id + '.json');
    assert.ok(fs.existsSync(craft));
    const unlink = fs.unlinkSync;
    const failDelete = t.mock.method(fs, 'unlinkSync', (target) => {
      if (target === craft) throw new Error('模拟本机做法文件被占用');
      return unlink(target);
    });
    try {
      assert.equal((await acted('drop', original.id)).ok, false);
      assert.ok(await row(original.id));
      assert.ok(fs.existsSync(craft));
    } finally {
      failDelete.mock.restore();
    }
    assert.equal((await acted('drop', original.id)).ok, true);
    assert.equal(await row(original.id), undefined);
    assert.ok(!fs.existsSync(craft));
    assert.equal(store.panel(original.id).chat[0].content, '既有对话');
  });

  await t.test('重复刷新只读模板摘要，实例化读取选中的做法正文', async () => {
    const selected = craftPath(workspace, 'large-selected');
    const other = craftPath(workspace, 'large-unselected');
    json(selected, template('large-selected', '要打开', { spec: { systemPrompt: '甲'.repeat(12000) } }));
    json(other, template('large-unselected', '不打开', { spec: { systemPrompt: '乙'.repeat(12000) } }));
    assert.ok(await row('large-selected'));
    const read = fs.readFileSync;
    const calls = [];
    const spy = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === selected || file === other) calls.push(file);
      return read(file, ...args);
    });
    try {
      for (let i = 0; i < 6; i++) assert.ok(await row('large-unselected'));
      assert.deepEqual(calls, []);
      assert.equal((await acted('open', 'large-selected')).ok, true);
      assert.deepEqual(calls, [selected]);
    } finally {
      spy.mock.restore();
    }
  });

  await t.test('内置和私人移除要写入成功，当前工作区的物理文件按实际结果删除', async () => {
    const rename = fs.renameSync;
    const fail = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === statePath) throw new Error('模拟库状态无法落盘');
      return rename(from, to);
    });
    try {
      for (const id of ['panel-privacy-session', 'mine-private']) {
        assert.equal((await acted('drop', id)).ok, false);
        assert.ok(await row(id));
      }
    } finally {
      fail.mock.restore();
    }
    const other = path.join(root, 'other-project');
    fs.mkdirSync(other);
    const sameIdElsewhere = craftPath(other, 'workspace-template');
    json(sameIdElsewhere, template('workspace-template', '别的工作区同 ID'));
    const file = craftPath(workspace, 'workspace-template');
    const unlink = fs.unlinkSync;
    const lock = t.mock.method(fs, 'unlinkSync', (target) => {
      if (target === file) throw new Error('模拟当前项目文件被占用');
      return unlink(target);
    });
    try {
      assert.equal((await acted('drop', 'workspace-template')).ok, false);
      assert.ok(fs.existsSync(file));
      assert.ok(await row('workspace-template'));
    } finally {
      lock.mock.restore();
    }
    assert.equal((await acted('drop', 'workspace-template')).ok, true);
    assert.ok(!fs.existsSync(file));
    assert.equal(await row('workspace-template'), undefined);
    assert.ok(fs.existsSync(sameIdElsewhere));
    assert.equal((await acted('drop', 'mine-private')).ok, true);
    assert.equal(await row('mine-private'), undefined);
    assert.equal((await acted('drop', 'panel-privacy-session')).ok, true);
    assert.equal(await row('panel-privacy-session'), undefined);
    assert.ok(JSON.parse(fs.readFileSync(path.join(root, 'plugins/library/presets.json'), 'utf8')).items.some((item) => item.id === 'panel-privacy-session'));

    const archived = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.ok(!archived.items.some((item) => item.id === 'mine-private'));
    assert.equal(await invoke('ws:open', other), other);
    assert.equal(await row('panel-privacy-session'), undefined, '插件重新加载后仍隐藏内置项');
    assert.equal(await row('mine-private'), undefined);
    assert.ok(await row('workspace-template'));
    assert.equal(await invoke('ws:open', workspace), workspace);
  });

  await t.test('应用目录同时是工作区时，应用做法仍只在本机库中隐藏', async () => {
    assert.equal(await invoke('ws:open', root), root);
    const id = 'application-source-template';
    const file = craftPath(root, id);
    json(file, template(id, '应用做法'));
    assert.equal((await row(id)).placeholder, 'app');
    assert.equal((await acted('drop', id)).ok, true);
    assert.ok(fs.existsSync(file));
    assert.equal(await row(id), undefined);
    assert.equal(await invoke('ws:open', workspace), workspace);
    assert.equal(await row(id), undefined);
  });

  await t.test('工作区切换后拒绝旧行操作，只消费兼容格式的旧命令', async () => {
    const id = 'same-id-across-projects';
    json(craftPath(workspace, id), template(id, '老工作区模板'));
    const ticket = await row(id);
    assert.ok(ticket);
    const other = path.join(root, 'stale-target-project');
    fs.mkdirSync(other);
    assert.equal(await invoke('ws:open', other), other);
    const file = craftPath(other, id);
    json(file, template(id, '新工作区模板'));
    const visible = await row(id);
    assert.ok(visible);
    assert.notEqual(visible.id, ticket.id);
    assert.equal((await act('drop', ticket.id)).ok, false);
    assert.ok(fs.existsSync(file));

    const commandPath = path.join(other, '.ensoul/state/library.cmd.json');
    json(commandPath, [{ seq: 1, action: 'drop', id }]);
    await delay(400);
    assert.ok(fs.existsSync(file), '之前无效的裸数组历史删除不能执行');

    const previousCount = Object.keys(store.state.panels).length;
    const queuedId = 'legacy-queue-template';
    const queuedFile = craftPath(other, queuedId);
    json(queuedFile, template(queuedId, '兼容命令目标'));
    json(commandPath, {
      cmds: [
        { seq: 2, cmd: 'new', id: queuedId },
        { seq: 3, cmd: 'drop', id: queuedId },
        { seq: 4, cmd: 'import', data: JSON.stringify(template('validated-import', '旧入口导入')) },
      ],
    });
    const imported = craftPath(other, 'validated-import');
    for (let i = 0; i < 40 && !fs.existsSync(imported); i++) await delay(50);
    assert.ok(fs.existsSync(imported));
    assert.ok(!fs.existsSync(queuedFile));
    assert.ok(fs.existsSync(file));
    assert.equal(Object.keys(store.state.panels).length, previousCount + 1);
    assert.ok(await row('validated-import'));
    assert.deepEqual(JSON.parse(fs.readFileSync(commandPath, 'utf8')).cmds, []);
  });
});
