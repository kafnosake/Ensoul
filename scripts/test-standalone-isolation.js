const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.resolve(__dirname, '..');

function fixture(t) {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-standalone-isolation-'));
  t.after(() => fs.rmSync(box, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const [name, dir] of Object.entries({
    APPDATA: 'roaming',
    LOCALAPPDATA: 'local',
    HOME: 'home',
    USERPROFILE: 'home',
    XDG_CONFIG_HOME: 'config',
    ENSOUL_WORKSPACE: 'workspace',
    ENSOUL_SOURCE_ROOT: 'launcher-app',
    TEMP: 'temp',
    TMP: 'temp',
    TMPDIR: 'temp',
  })) {
    env[name] = path.join(box, dir);
    fs.mkdirSync(env[name], { recursive: true });
  }
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  return { env };
}

function run(args, env) {
  return spawnSync(process.execPath, args, {
    cwd: repo, env, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
}

test('独立自检加载插件时隔离插件直接访问的用户目录', (t) => {
  const { env } = fixture(t);
  const marker = '.selftest-home-canary';
  const userFile = path.join(env.USERPROFILE, marker);
  const original = 'original';
  fs.writeFileSync(userFile, original);

  // 复用独立自检的进程初始化与 Electron 替身，只加载临时插件。
  const pluginCode = `module.exports = { name: 'fixture-home',
    setup() { require('node:fs').writeFileSync(require('node:path').join(require('node:os').homedir(), ${JSON.stringify(marker)}), 'inside'); }
  };`;
  const probe = [
    "const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');",
    "const assert = require('node:assert/strict');",
    "const file = path.resolve('scripts/selftest.js');",
    "const source = fs.readFileSync(file, 'utf8');",
    "const end = source.indexOf('const results = [];');",
    "assert.ok(end > 0);",
    "const entry = new Module(file, module);",
    "entry.filename = file; entry.paths = Module._nodeModulePaths(path.dirname(file));",
    "entry._compile(source.slice(0, end) + \"\\n\" + [",
    "  \"const assert = require('node:assert/strict');\",",
    "  \"process.env.ENSOUL_SOURCE_ROOT = BOX;\",",
    "  \"const plugin = path.join(BOX, 'plugins', 'fixture-home');\",",
    "  \"fs.mkdirSync(plugin, { recursive: true });\",",
    '  ' + JSON.stringify(`fs.writeFileSync(path.join(plugin, 'index.js'), ${JSON.stringify(pluginCode)});`) + ',',
    "  \"try {\",",
    "  \"  const loaded = require(path.join(APP_DIR, 'dist/main/plugins')).loadPlugins([]);\",",
    "  \"  assert.ok(loaded.info.some(p => p.name === 'fixture-home' && p.enabled && !p.error));\",",
    '  ' + JSON.stringify(`  assert.equal(fs.readFileSync(path.join(testHome, ${JSON.stringify(marker)}), 'utf8'), 'inside');`) + ',',
    "  \"} finally { fs.rmSync(BOX, { recursive: true, force: true }); }\",",
    "].join('\\n'), file);",
  ].join('\n');
  const result = run(['-e', probe], env);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(userFile, 'utf8'), original);
});

test('无头测试宿主中的插件直接读 home 时也会落在测试目录', (t) => {
  const { env } = fixture(t);
  const marker = '.headless-home-canary';
  const probe = [
    "const fs = require('node:fs'), path = require('node:path');",
    "const { bootTestHost } = require('./scripts/headless-test-host.cjs');",
    "let cleanup;",
    "bootTestHost({ after(fn) { cleanup = fn; } }, { prepare(root) {",
    "  const plugin = path.join(root, 'plugins', 'home-canary');",
    "  fs.mkdirSync(plugin, { recursive: true });",
    "  fs.writeFileSync(path.join(plugin, 'index.js'), " + JSON.stringify(
    `module.exports = { name: 'home-canary',
      setup() { require('node:fs').writeFileSync(require('node:path').join(require('node:os').homedir(), ${JSON.stringify(marker)}), 'inside'); }
    };`
  ) + ");",
    "} }).then(({ root }) => {",
    "  require('node:assert/strict').equal(fs.readFileSync(path.join(root, 'home', " + JSON.stringify(marker) + "), 'utf8'), 'inside');",
    "}).catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => cleanup?.());",
  ].join('\n');
  const result = run(['-e', probe], env);
  assert.ifError(result.error);
  assert.equal(fs.existsSync(path.join(env.USERPROFILE, marker)), false, '插件写入不应落入启动者的 home');
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('备份集成测试不会装载启动器传下来的插件目录', (t) => {
  const { env } = fixture(t);
  const canary = path.join(env.USERPROFILE, 'unexpected-plugin');
  const plugin = path.join(env.ENSOUL_SOURCE_ROOT, 'plugins', 'outside');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'index.js'), `module.exports = {
    name: 'outside',
    setup() { require('node:fs').writeFileSync(${JSON.stringify(canary)}, 'unexpected setup'); }
  };`);
  const result = run(['--test', 'scripts/test-guarded-writes.js'], env);
  assert.ifError(result.error);
  assert.match(result.stdout, /# tests [1-9]/, '备份测试子进程应实际执行用例');
  assert.equal(fs.existsSync(canary), false, '继承目录中的插件不应启动');
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
