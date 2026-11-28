const test = require('node:test');
const assert = require('node:assert/strict');
const { bootTestHost } = require('./headless-test-host.cjs');

test('提前绑定了应用数据目录时，测试宿主在打开工作区之前拒绝启动', async (t) => {
  // 只载入路径工具；prepare 的哨兵确保旧版也没有机会启动产品或迁移数据。
  require('../dist/main/paths');
  let prepared = false;
  await assert.rejects(bootTestHost(t, { prepare() {
    prepared = true;
    throw new Error('测试哨兵：禁止启动产品');
  } }), /测试宿主的数据目录未隔离/);
  assert.equal(prepared, false);
});

// Run only singleton/activation code with inert Electron objects. No process or window is started.
function startup({ argv = [], env = {}, primary = true, ready = true } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const ts = require('typescript');
  const filename = path.join(__dirname, '..', 'src/main/index.ts');
  const source = fs.readFileSync(filename, 'utf8');
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.ES2022, true);
  const initial = source.slice(source.indexOf('const HEADLESS ='), source.indexOf('installCrashGuard();'));
  const activation = ast.statements.find(node => ts.isExpressionStatement(node)
    && ts.isCallExpression(node.expression) && node.expression.expression.getText(ast) === 'app.on'
    && node.expression.arguments[0]?.text === 'second-instance');
  const calls = [];
  let launch, second;
  vm.runInNewContext(ts.transpileModule(initial + activation.getText(ast), { compilerOptions: {
    target: ts.ScriptTarget.ES2022,
  } }).outputText, {
    process: { platform: 'win32', env, argv }, appIdentity: { appId: 'test' },
    app: {
      requestSingleInstanceLock(data) { launch = data; return primary; },
      isReady: () => ready, exit() {},
      setAppUserModelId() { calls.push('aumid'); },
      on(_event, fn) { second = (args = [], data = {}) => fn({}, args, '', data); },
    },
    windows: { showMainWindow() { calls.push('focus'); } },
    refresh() { calls.push('refresh'); }, ensureToastIdentity() { calls.push('register'); },
  }, { filename });
  return { calls, launch, second };
}

test('headless or duplicate startup skips Windows shell registration', () => {
  const service = startup({ env: { ENSOUL_HEADLESS: ' yes ' } });
  assert.deepEqual(service.calls, []);
  assert.equal(service.launch.headless, true);
  service.second();
  assert.deepEqual(service.calls, []);
  assert.deepEqual(startup({ argv: ['--headless'] }).calls, []);
  assert.deepEqual(startup({ primary: false }).calls, []);
  assert.deepEqual(startup({ env: { ENSOUL_HEADLESS: '0' } }).calls, ['aumid', 'register']);
});

test('a headless second instance leaves the active desktop alone; a normal launch reopens it', () => {
  const desktop = startup();
  desktop.calls.length = 0;
  desktop.second([], { headless: true });
  desktop.second(['--headless']);
  assert.deepEqual(desktop.calls, []);
  desktop.second([], { headless: false });
  desktop.second();
  assert.deepEqual(desktop.calls, ['focus', 'refresh', 'focus', 'refresh']);
  const early = startup({ ready: false });
  early.calls.length = 0;
  early.second();
  assert.deepEqual(early.calls, []);
});
