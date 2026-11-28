const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { testProfileEnv } = require('./isolated-test-profile.cjs');

function runActivation(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-plugin-activation-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('ensoul-plugin-activation-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const workspace = path.join(root, 'project');
  const app = path.join(root, 'app');
  fs.mkdirSync(workspace);
  fs.mkdirSync(app);
  const program = '(' + scenario.toString() + ')()';
  const result = spawnSync(process.execPath, ['-e', program], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 8000, windowsHide: true,
    env: { ...process.env, ...testProfileEnv(root), ENSOUL_SOURCE_ROOT: app, ENSOUL_WORKSPACE: workspace },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
}

test('停用的插件可发现，再启用只启动一次，停用只释放一次', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins', 'sample');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { name: "sample", description: "sample extension", setup() { global.setupCount++ }, dispose() { global.disposeCount++ } }');
    const { loadPlugins } = require('./dist/main/plugins');
    global.setupCount = global.disposeCount = 0;
    const scan = (disabled) => loadPlugins(disabled).info.find((info) => info.name === 'sample');
    for (let i = 0; i < 3; i++) assert.equal(scan(['sample']).enabled, false);
    assert.deepEqual([setupCount, disposeCount], [0, 0]);
    assert.equal(scan([]).description, 'sample extension');
    scan([]);
    assert.deepEqual([setupCount, disposeCount], [1, 0]);
    scan(['sample']); scan(['sample']);
    assert.deepEqual([setupCount, disposeCount], [1, 1]);
    assert.equal(scan([]).enabled, true);
    assert.deepEqual([setupCount, disposeCount], [2, 1]);
  });
});

test('坏入口与停用同轮时释放旧资源，保留声明名，修复后可重新启用', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins', 'folder-name');
    fs.mkdirSync(dir, { recursive: true });
    const entry = path.join(dir, 'index.js');
    const install = (version) => fs.writeFileSync(entry, JSON.stringify(version) + '; module.exports = { name: "declared-name", setup(api) { global.running++; api.addTool({name: "sample_lifecycle"}, () => ' + JSON.stringify(version) + ') }, dispose() { global.running--; global.disposed++ } }');
    install('first');
    const { loadPlugins } = require('./dist/main/plugins');
    global.running = global.disposed = 0;
    const info = (result) => result.info.find((item) => item.name === 'declared-name');
    assert.equal(info(loadPlugins()).enabled, true);
    assert.equal(running, 1);

    fs.writeFileSync(entry, 'module.exports = { broken syntax');
    const disabled = loadPlugins(['declared-name']);
    assert.deepEqual([running, disposed], [0, 1], '同时停用时必须释放上一版');
    assert.equal(disabled.tools.some((tool) => tool.spec.name === 'sample_lifecycle'), false);
    assert.equal(info(disabled)?.enabled, false, '坏入口不能让已停用插件丢失声明名');
    assert.equal(info(disabled).stale, undefined);
    loadPlugins(['declared-name']);
    assert.deepEqual([running, disposed], [0, 1]);

    install('repaired (while disabled)');
    assert.equal(info(loadPlugins(['declared-name'])).error, undefined);
    assert.deepEqual([running, disposed], [0, 1]);
    const repaired = loadPlugins();
    assert.equal(info(repaired).enabled, true);
    assert.equal(repaired.tools.find((tool) => tool.spec.name === 'sample_lifecycle').handler(), 'repaired (while disabled)');
    assert.deepEqual([running, disposed], [1, 1]);
  });
});

test('启用的插件入口损坏时沿用旧工具，修复后自动换成新工具', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins', 'active');
    fs.mkdirSync(dir, { recursive: true });
    const entry = path.join(dir, 'index.js');
    const install = (version) => fs.writeFileSync(entry, 'module.exports = { name: "active", storage: { project: [".ensoul/state/activation-fixture.json"] }, setup(api) { global.setupCount++; api.addTool({name: "current_version"}, () => ' + JSON.stringify(version) + '); api.addTool({name: "current_data_path"}, () => api.dataPath(".ensoul/state/activation-fixture.json")) }, dispose() { global.disposeCount++ } }');
    install('first');
    const { loadPlugins } = require('./dist/main/plugins');
    global.setupCount = global.disposeCount = 0;
    const tool = (out, name = 'current_version') => out.tools.find((item) => item.spec.name === name).handler();
    const active = loadPlugins();
    assert.equal(tool(active), 'first');
    const projectFile = tool(active, 'current_data_path');
    assert.ok(projectFile.includes(path.sep + 'projects' + path.sep), projectFile);
    fs.writeFileSync(entry, 'require(');
    const stale = loadPlugins();
    assert.equal(stale.info[0].stale, true);
    assert.equal(stale.info[0].enabled, true);
    assert.match(stale.info[0].error, /沿用上一版/);
    assert.equal(tool(stale), 'first');
    assert.equal(tool(stale, 'current_data_path'), projectFile, '沿用的工具必须仍使用原项目数据目录');
    assert.deepEqual([setupCount, disposeCount], [1, 0]);
    install('repaired');
    const repaired = loadPlugins();
    assert.equal(repaired.info[0].error, undefined);
    assert.equal(tool(repaired), 'repaired');
    assert.deepEqual([setupCount, disposeCount], [2, 1]);
  });
});

test('仅改已加载的本地传递依赖就重载所属插件，坏依赖时保留上一版', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const plugins = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins');
    const dir = path.join(plugins, 'module-sample');
    const other = path.join(plugins, 'unrelated');
    const leaf = path.join(dir, 'parts', 'leaf.js');
    const dependency = path.join(dir, 'node_modules', 'fixture-package', 'index.js');
    fs.mkdirSync(path.dirname(leaf), { recursive: true });
    fs.mkdirSync(path.dirname(dependency), { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), 'const helper = require("./helper"); module.exports = { name: "module-sample", setup(api) { global.setupCount++; api.addTool({name: "module_result"}, () => helper) }, dispose() { global.disposeCount++ } }');
    fs.writeFileSync(path.join(dir, 'helper.js'), 'module.exports = require("./parts/leaf") + require("fixture-package")');
    fs.writeFileSync(dependency, 'module.exports = "+package"');
    fs.writeFileSync(leaf, 'module.exports = "first"');
    fs.writeFileSync(path.join(other, 'index.js'), 'module.exports = { name: "unrelated", setup() { global.otherCount++ } }');

    const { loadPlugins } = require('./dist/main/plugins');
    global.setupCount = global.disposeCount = global.otherCount = 0;
    const current = (out = loadPlugins()) => out.tools.find((item) => item.spec.name === 'module_result').handler();
    assert.equal(current(), 'first+package');
    assert.equal(current(), 'first+package');
    assert.deepEqual([setupCount, disposeCount, otherCount], [1, 0, 1]);
    fs.writeFileSync(dependency, 'module.exports = "+ignored-v2"');
    assert.equal(current(), 'first+package');
    assert.deepEqual([setupCount, disposeCount, otherCount], [1, 0, 1]);

    fs.writeFileSync(leaf, 'module.exports = "only the leaf changed"');
    assert.equal(current(), 'only the leaf changed+package');
    assert.deepEqual([setupCount, disposeCount, otherCount], [2, 1, 1]);
    fs.writeFileSync(leaf, 'module.exports = @');
    const stale = loadPlugins();
    assert.equal(stale.info.find((item) => item.name === 'module-sample').stale, true);
    assert.equal(current(stale), 'only the leaf changed+package');
    assert.deepEqual([setupCount, disposeCount, otherCount], [2, 1, 1]);
    fs.writeFileSync(leaf, 'module.exports = "repaired leaf"');
    assert.equal(current(), 'repaired leaf+package');
    assert.deepEqual([setupCount, disposeCount, otherCount], [3, 2, 1]);
  });
});

test('工具首次惰性加载本地模块并保存后，下一轮拿到新代码', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins', 'lazy');
    fs.mkdirSync(dir, { recursive: true });
    const helper = path.join(dir, 'lazy.js');
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { name: "lazy", setup(api) { global.starts++; api.addTool({name: "lazy_version"}, () => require("./lazy")) } }');
    fs.writeFileSync(helper, 'module.exports = "first-lazy"');
    fs.utimesSync(helper, new Date(1000000000), new Date(1000000000));
    const { loadPlugins } = require('./dist/main/plugins');
    global.starts = 0;
    const current = () => loadPlugins().tools.find((item) => item.spec.name === 'lazy_version').handler();
    assert.equal(current(), 'first-lazy');
    fs.writeFileSync(helper, 'module.exports = "second-lazy"');
    fs.utimesSync(helper, new Date(), new Date(Date.now() + 3000));
    assert.equal(current(), 'second-lazy');
    assert.equal(current(), 'second-lazy');
    assert.equal(starts, 2);
  });
});


test('修改参数后立即回显，并只重新启动使用该参数的插件', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const plugins = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins');
    const install = (name, source) => {
      const dir = path.join(plugins, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.js'), source);
    };
    install('configured', [
      'module.exports = { name: "configured", params: { enabled: { type: "bool", default: true } },',
      'setup(api) { const enabled = api.param("enabled");',
      'global.configuredSetups.push(enabled); api.addTool({name: "captured_enabled"}, () => enabled); },',
      'dispose() { global.configuredDisposed++; } };',
    ].join(' '));
    install('untouched', [
      'module.exports = { name: "untouched", params: { enabled: { type: "bool", default: true } },',
      'setup() { global.untouchedSetups++; }, dispose() { global.untouchedDisposed++; } };',
    ].join(' '));

    const { loadPlugins, pluginParamViews, setPluginParam } = require('./dist/main/plugins');
    global.configuredSetups = [];
    global.configuredDisposed = global.untouchedSetups = global.untouchedDisposed = 0;
    const scan = () => loadPlugins();
    const activeState = (loaded) => loaded.tools.find((tool) => tool.spec.name === 'captured_enabled').handler();
    const displayedState = () => pluginParamViews().find((entry) => entry.name === 'configured').values.enabled;
    assert.equal(activeState(scan()), true);

    assert.deepEqual(setPluginParam('configured', 'enabled', false), { ok: true });
    assert.equal(displayedState(), false, 'the settings view reads the saved value immediately');
    assert.equal(activeState(scan()), false, 'setup sees the value even after the settings view reads it');
    assert.deepEqual(configuredSetups, [true, false]);
    assert.equal(configuredDisposed, 1);
    assert.deepEqual([untouchedSetups, untouchedDisposed], [1, 0]);

    assert.deepEqual(setPluginParam('configured', 'enabled', false), { ok: true });
    assert.equal(activeState(scan()), false);
    assert.deepEqual(configuredSetups, [true, false], 'writing the same value does not reconfigure a plugin');

    assert.deepEqual(setPluginParam('configured', 'enabled', null), { ok: true });
    assert.equal(displayedState(), true);
    assert.equal(activeState(scan()), true);
    assert.deepEqual(configuredSetups, [true, false, true]);
    assert.deepEqual([configuredDisposed, untouchedSetups, untouchedDisposed], [2, 1, 0]);
  });
});

test('显式选择默认值与恢复默认分别保存和移除覆盖值', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const { loadPlugins, setPluginParam } = require('./dist/main/plugins');
    const { runtimePath } = require('./dist/main/storage');
    const dir = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins', 'configured');
    const entry = path.join(dir, 'index.js');
    const params = runtimePath('.ensoul/state/plugin-params.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.dirname(params), { recursive: true });
    fs.writeFileSync(params, JSON.stringify({ configured: { followDefault: false } }));
    const install = (defaultValue, stamp) => {
      const params = {
        pinned: { type: 'bool', default: defaultValue },
        followDefault: { type: 'bool', default: defaultValue },
      };
      fs.writeFileSync(entry, [
        'module.exports = { name: "configured", params: ' + JSON.stringify(params) + ',',
        'setup(api) { global.mounts++; const values = [api.param("pinned"), api.param("followDefault")];',
        'api.addTool({ name: "read_selection" }, () => values); } };',
      ].join(' '));
      fs.utimesSync(entry, stamp, stamp);
    };
    global.mounts = 0;
    const current = () => loadPlugins().tools.find((tool) => tool.spec.name === 'read_selection').handler();
    install(false, new Date('2026-01-01'));
    assert.deepEqual(current(), [false, false]);

    assert.deepEqual(setPluginParam('configured', 'pinned', false), { ok: true });
    assert.deepEqual(setPluginParam('configured', 'followDefault', null), { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(params, 'utf8')), { configured: { pinned: false } });
    assert.deepEqual(current(), [false, false]);
    assert.equal(mounts, 1, 'persistence changes alone should not rerun setup');

    install(true, new Date('2026-01-02'));
    assert.deepEqual(current(), [false, true], 'an explicit choice survives a later default change');
    assert.equal(mounts, 2);
  });
});

test('plugins see whether the running host actually has a desktop', (t) => {
  runActivation(t, () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(process.env.ENSOUL_SOURCE_ROOT, 'plugins', 'probe');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'),
      'module.exports = { name: "probe", setup(api) { global.modes.push(api.headless) } }');
    const { loadPlugins } = require('./dist/main/plugins');
    const { setHost } = require('./dist/main/host');
    global.modes = [];
    loadPlugins();
    loadPlugins(['probe']);
    setHost({}); // A fake desktop implementation has no native methods or window.
    loadPlugins();
    assert.deepEqual(global.modes, [true, false]);
  });
});
