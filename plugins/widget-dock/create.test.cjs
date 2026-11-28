const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWidgetDock } = require('./test-fixture.cjs');

function fixture(t, askModel) {
  let state = { defaultModel: 'fast::small', gesture: true };
  let panel;
  let chosen;
  let section;
  let callbacks;
  const tools = {};
  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: {
      isLoadingMainFrame: () => false,
      getURL: () => 'file:///index.html?mode=widget&panel=p1',
    },
    getBounds: () => ({ ...panel.widget }),
    setBounds: (patch) => Object.assign(panel.widget, patch),
  };
  const host = {
    available: () => true,
    mount: () => ({ ok: true }),
    watch: (handlers) => { callbacks = handlers; return { ok: true }; },
  };
  const screen = {
    screenToDipPoint: (point) => point,
    getDisplayNearestPoint: () => ({ scaleFactor: 1, workArea: { x: 0, y: 0, width: 1600, height: 900 } }),
  };
  const plugin = loadWidgetDock({ screen, BrowserWindow: { getAllWindows: () => [win] } }, host);
  const api = {
    addTool: (spec, run) => { tools[spec.name] = run; },
    addPrompt: () => {},
    log: () => {},
    addSettingsSection: (value) => { section = value; },
    state: { load: () => state, save: (next) => { state = next; return true; } },
    createPanel: (partial) => (panel = { id: 'p1', chat: [], ...partial }),
    panels: () => panel ? [panel] : [],
    patchPanel: (id, patch) => id === panel?.id ? Object.assign(panel, patch) : null,
    widgetPanels: () => panel?.widget ? [{ panelId: panel.id, box: panel.widget }] : [],
    floatWidget: (id, box) => { assert.equal(id, panel.id); panel.widget = box; return true; },
    moveWidgetPanel: (id, patch) => { assert.equal(id, panel.id); Object.assign(panel.widget, patch); return true; },
    setModel: (id, pick) => { assert.equal(id, panel.id); chosen = pick; return true; },
    modelPick: () => '',
    isRunning: () => false,
    models: () => [{ key: 'fast', models: [{ id: 'small' }] }],
    askModel,
  };
  plugin.setup(api);
  t.after(() => plugin.dispose());
  return {
    async placeDraft() {
      await tools.desk_place({ action: 'on' });
      await callbacks.onDoubleClick(500, 500);
    },
    generate: (prompt) => section.onAction(`generate:${encodeURIComponent(prompt)}`, 'p1'),
    clearModel: () => section.onAction('setModel:', '__defaultModel'),
    get modelSetting() { return section.view().rows.find((row) => row.id === '__defaultModel').value; },
    get selectedModel() { return chosen; },
    get state() { return state; },
    get panel() { return panel; },
  };
}

const clock = (props = {}) => ({ protocol: 'ensoul.desktop-ui.v1', root: { component: 'clock', props } });

test('定制组件经真实生成入口请求一次模型，保存协议正文并恢复桌面高度', async (t) => {
  const prompt = '做一个显示秒数的时钟';
  const configuration = clock({ seconds: true });
  let requests = 0;
  const desk = fixture(t, async (id, spec) => {
    assert.equal(id, 'p1');
    assert.equal(spec.pick, 'fast::small');
    assert.match(spec.system, /ensoul\.desktop-ui\.v1/);
    assert.ok(spec.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(spec.user), { current: clock(), request: prompt });
    assert.equal(desk.panel.widget.height, 260, '生成期间输入框已经收起');
    requests++;
    return '\x60\x60\x60json\n' + JSON.stringify(configuration) + '\n\x60\x60\x60';
  });
  await desk.placeDraft();
  assert.equal(desk.selectedModel, 'fast::small');
  assert.equal(desk.panel.widget.height, 324);
  assert.equal(desk.state.drafts.p1.componentHeight, 260);
  assert.equal(desk.modelSetting, 'fast::small');

  assert.equal(await desk.generate(prompt), '组件已更新');
  assert.equal(requests, 1);
  assert.equal(desk.panel.kind, 'desktop-ui');
  assert.deepEqual(JSON.parse(desk.panel.spec.text), configuration);
  assert.equal(desk.panel.widget.height, 260);
  assert.equal(desk.state.drafts.p1.submitted, true);
  assert.equal(desk.state.drafts.p1.inputOpen, false);
  assert.equal(desk.panel.chat.filter((message) => message.role === 'user').length, 1);

  await assert.rejects(() => desk.generate(prompt), /已经生成/);
  assert.equal(requests, 1);
  await desk.clearModel();
  assert.equal(desk.state.defaultModel, '');
  assert.equal(desk.state.gesture, true);
});

test('标准时钟由声明式预设创建，跳过模型请求', async (t) => {
  const desk = fixture(t, async () => assert.fail('标准组件无需调用模型'));
  await desk.clearModel();
  await desk.placeDraft();

  assert.equal(await desk.generate('做一个时钟'), '组件已更新');
  assert.equal(desk.panel.kind, 'desktop-ui');
  assert.deepEqual(JSON.parse(desk.panel.spec.text), clock());
  assert.equal(desk.panel.widget.height, 260);
});

test('模型返回目录外的属性会失败，已有的标准组件仍保留', async (t) => {
  const desk = fixture(t, async () => JSON.stringify(clock({ color: 'red' })));
  await desk.placeDraft();

  await assert.rejects(() => desk.generate('做一个红色时钟'), /组件属性不在目录中/);
  assert.equal(desk.panel.kind, 'desktop-ui');
  assert.deepEqual(JSON.parse(desk.panel.spec.text), clock());
  assert.match(desk.panel.chat.at(-1).content, /标准组件保留/);
});
