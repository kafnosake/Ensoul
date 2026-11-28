const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function linkBuildPackages(root, names) {
  const modules = path.join(root, 'node_modules');
  fs.mkdirSync(modules);
  for (const name of names) fs.symlinkSync(path.resolve(__dirname, '../node_modules', name), path.join(modules, name), 'junction');
}

test('invalid compiler configuration fails both the build check and a baseline update', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-type-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts);
  const script = path.join(scripts, 'check-types.js');
  fs.copyFileSync(path.join(__dirname, 'check-types.js'), script);
  linkBuildPackages(root, ['typescript']);
  const baseline = path.join(scripts, 'type-baseline.json');
  const original = '{"existing.ts|TS1000":1}';
  fs.writeFileSync(baseline, original);
  for (const args of [[], ['--update']]) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stdout + result.stderr, /TS5058/);
    assert.equal(fs.readFileSync(baseline, 'utf8'), original);
  }
});

function viteFixture(t) {
  const parent = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ensoul-vite-gate-'));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('ensoul-vite-gate-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const dir of ['scripts', 'dist/main', 'dist/renderer']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  linkBuildPackages(root, ['typescript', 'vite', '@vitejs', '@babel']);
  for (const file of ['vite.config.ts', 'vite-plugin-jsx-source.ts', 'scripts/check-types.js', 'scripts/npm-command.js', 'scripts/build.js']) {
    fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(root, file));
  }
  const write = (file, contents) => fs.writeFileSync(path.join(root, file), contents, 'utf8');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  const vite = (...args) => node(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), ...args);
  write('scripts/type-baseline.json', '{}');
  write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['entry.ts'] }));
  write('index.html', '<div id="app"></div><script type="module" src="/entry.ts"></script>');
  write('dist/renderer/index.html', 'last successful renderer');
  write('dist/main/index.js', 'last successful main');
  return { root, write, read, node, vite };
}

const typeCache = 'node_modules/.cache/ensoul/renderer-types.tsbuildinfo';

function typeFixture(t) {
  const fixture = viteFixture(t);
  return {
    ...fixture,
    check: (...args) => fixture.node('scripts/check-types.js', ...args),
  };
}

function typeStatus(result, status, diagnostic) {
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, status, output);
  if (diagnostic) assert.match(output, diagnostic);
}

test('a warm renderer type check detects replacement and removal of an installed declaration', (t) => {
  const { root, read, write, check } = typeFixture(t);
  const dependency = 'node_modules/fixture-types';
  fs.mkdirSync(path.join(root, dependency));
  write(dependency + '/package.json', '{"name":"fixture-types","types":"index.d.ts"}');
  const declaration = dependency + '/index.d.ts';
  write(declaration, 'export const answer: number;');
  write('entry.ts', "import { answer } from 'fixture-types'; const value: number = answer;");
  typeStatus(check(), 0);
  assert.ok(JSON.parse(read(typeCache)).version);

  const originalStat = fs.statSync(path.join(root, declaration));
  write(declaration, 'export const answer: string;');
  fs.utimesSync(path.join(root, declaration), originalStat.atime, originalStat.mtime);
  typeStatus(check(), 1, /TS2322/);
  typeStatus(check(), 1, /TS2322/);

  fs.unlinkSync(path.join(root, declaration));
  typeStatus(check(), 1, /TS2307/);
  write(declaration, 'export const answer: number;');
  typeStatus(check(), 0);
});

test('a warm renderer type check picks up new plugin panels and drops deleted diagnostics', (t) => {
  const { root, read, write, check } = typeFixture(t);
  const plugin = 'plugins/fixture/panel.tsx';
  fs.mkdirSync(path.dirname(path.join(root, plugin)), { recursive: true });
  write('tsconfig.json', JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, types: [] },
    include: ['entry.ts', 'plugins/*/panel.tsx'],
  }));
  write('entry.ts', 'export const ready = true;');
  typeStatus(check(), 0);
  assert.ok(JSON.parse(read(typeCache)).version);

  write(plugin, 'missingPluginFunction();');
  typeStatus(check('--runtime-only'), 1, /TS2304/);
  fs.unlinkSync(path.join(root, plugin));
  typeStatus(check(), 0);
});

test('renderer type checking recovers when its cache becomes corrupt or unusable', (t) => {
  const { root, read, write, check } = typeFixture(t);
  write('entry.ts', 'export const ready = true;');
  typeStatus(check(), 0);
  const { version } = JSON.parse(read(typeCache));
  write(typeCache, JSON.stringify({ version, fileNames: 'broken cache data' }));
  write('entry.ts', "const value: number = 'wrong';");
  typeStatus(check(), 1, /TS2322/);
  assert.ok(Array.isArray(JSON.parse(read(typeCache)).fileNames));

  const cacheDirectory = path.dirname(typeCache);
  fs.unlinkSync(path.join(root, typeCache));
  fs.rmdirSync(path.join(root, cacheDirectory));
  write(cacheDirectory, 'cache path is occupied');
  typeStatus(check(), 1, /TS2322/);
  write('entry.ts', 'export const ready = true;');
  typeStatus(check(), 0);
});

test('standalone renderer build rejects TS2322 before replacing its last output', (t) => {
  const { write, read, vite } = viteFixture(t);
  write('entry.ts', "const value: number = 'wrong'; document.body.textContent = String(value);");

  const result = vite('build');
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /TS2322/);
  assert.equal(read('dist/renderer/index.html'), 'last successful renderer');
});

test('Vite accepts an existing ordinary diagnostic recorded in the type baseline', (t) => {
  const { write, vite } = viteFixture(t);
  write('entry.ts', "const value: number = 'legacy'; document.body.textContent = String(value);");
  write('scripts/type-baseline.json', '{"entry.ts|TS2322":1}');

  const result = vite('build');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('Vite rejects calling a non-function even if the type baseline lists it', (t) => {
  const { write, read, vite } = viteFixture(t);
  write('entry.ts', 'const handler = 1; handler();');
  write('scripts/type-baseline.json', '{"entry.ts|TS2349":1}');

  const result = vite('build');
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /TS2349/);
  assert.equal(read('dist/renderer/index.html'), 'last successful renderer');
});

test('Vite dev can load with a normal type mismatch and still rejects undefined names', (t) => {
  const { write, node } = viteFixture(t);
  const loadDev = () => node('--input-type=module', '-e', "import { resolveConfig } from 'vite'; await resolveConfig({}, 'serve');");
  write('entry.ts', "const value: number = 'wrong';");
  const mismatch = loadDev();
  assert.ifError(mismatch.error);
  assert.equal(mismatch.status, 0, mismatch.stdout + mismatch.stderr);

  write('entry.ts', 'missingRendererFunction();');
  const missingName = loadDev();
  assert.ifError(missingName.error);
  assert.notEqual(missingName.status, 0, missingName.stdout + missingName.stderr);
  assert.match(missingName.stdout + missingName.stderr, /TS2304/);
});

function fullBuildFixture(t) {
  const fixture = viteFixture(t);
  const { root, write } = fixture;
  const { runNpm } = require('./npm-command');
  const { scripts } = require('../package.json');
  write('package.json', JSON.stringify({ scripts: {
    build: scripts.build,
    'build:renderer': scripts['build:renderer'],
    'build:main': 'node build-main-fixture.cjs',
  } }));
  write('build-main-fixture.cjs', "require('node:fs').writeFileSync('dist/main/index.js', 'new main');");
  return {
    ...fixture,
    build: (env = process.env) => runNpm(['run', 'build'], { cwd: root, encoding: 'utf8', env }),
  };
}

test('full build runs the renderer compiler exactly once', (t) => {
  const { root, write, read, build } = fullBuildFixture(t);
  write('entry.ts', "document.body.textContent = 'ready';");
  const probe = path.join(root, 'count-tsc.cjs').split(path.sep).join('/');
  write('count-tsc.cjs', [
    "const path = require('node:path');",
    "if (process.argv[1]?.endsWith(path.join('typescript', 'bin', 'tsc')) && process.argv.includes('tsconfig.json'))",
    "  require('node:fs').appendFileSync(path.join(__dirname, 'tsc-runs.log'), 'ran\\n');",
  ].join('\n'));
  const env = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require="' + probe + '"'].filter(Boolean).join(' ') };

  const result = build(env);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(read('tsc-runs.log'), 'ran\n');
  assert.equal(read('dist/main/index.js'), 'new main');
  assert.match(read('dist/renderer/index.html'), /assets\//);
});

test('full build leaves both previous outputs in place when the renderer type gate fails', (t) => {
  const { write, read, build } = fullBuildFixture(t);
  write('entry.ts', "const value: number = 'wrong';");

  const result = build();
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /TS2322/);
  assert.equal(read('dist/main/index.js'), 'last successful main');
  assert.equal(read('dist/renderer/index.html'), 'last successful renderer');
});

test('full build leaves the previous renderer in place when building main fails', (t) => {
  const { write, read, build } = fullBuildFixture(t);
  write('entry.ts', "document.body.textContent = 'ready';");
  write('build-main-fixture.cjs', "console.error('fixture main failure'); process.exit(1);");

  const result = build();
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /fixture main failure/);
  assert.equal(read('dist/renderer/index.html'), 'last successful renderer');
});

function loadMainSource(node, module, script) {
  const loader = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const ts = require('typescript');",
    "require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {",
    "  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },",
    "}).outputText, file);",
    "process.env.APPDATA = process.env.XDG_CONFIG_HOME = process.cwd();",
    "process.env.ENSOUL_SOURCE_ROOT = process.cwd();",
    "process.env.ENSOUL_WORKSPACE = path.join(process.cwd(), 'external');",
    "const main = require(process.argv[1]);",
  ].join('\n');
  const result = node('-e', loader + '\n' + script, path.resolve(__dirname, '../src/main', module + '.ts'));
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}

test('renderer build keeps the selected external project checker before its own build script', (t) => {
  const { root, write, read, node } = viteFixture(t);
  fs.mkdirSync(path.join(root, 'external', 'scripts'), { recursive: true });
  write('external/package.json', JSON.stringify({ scripts: { 'build:renderer': 'node build-fixture.cjs' } }));
  write('external/scripts/check-types.js', "require('node:fs').appendFileSync('steps.log', 'check\\n');");
  write('external/build-fixture.cjs', "require('node:fs').appendFileSync('steps.log', 'renderer\\n');");

  loadMainSource(node, 'project', "main.buildRenderer().then((result) => require('node:assert/strict').equal(result.ok, true, result.out));");
  assert.equal(read('external/steps.log'), 'check\nrenderer\n');
});

test('full build inputs track the orchestration script and npm helper', (t) => {
  const { node } = viteFixture(t);
  loadMainSource(node, 'project-build', [
    "const assert = require('node:assert/strict');",
    "const full = () => main.buildInput(process.cwd(), 'full');",
    "for (const file of ['scripts/build.js', 'scripts/npm-command.js']) {",
    "  const before = full();",
    "  fs.appendFileSync(file, '\\n// changed');",
    "  assert.notEqual(full(), before, file);",
    "}",
  ].join('\n'));
});

function runnerFixture(t) {
  const parent = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ensoul-selftest-gate-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    assert.ok(path.basename(root).startsWith('ensoul-selftest-gate-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts);
  const runner = path.join(scripts, 'run-selftests.js');
  for (const file of ['run-selftests.js', 'isolated-test-profile.cjs']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(scripts, file));
  }
  const script = (name, source) => fs.writeFileSync(path.join(scripts, name), source);
  const caller = Object.fromEntries(
    ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'ENSOUL_WORKSPACE', 'TEMP', 'TMP', 'TMPDIR']
      .map(key => [key, path.join(root, 'caller', ['TEMP', 'TMP', 'TMPDIR'].includes(key) ? 'tmp' : key)]),
  );
  for (const dir of Object.values(caller)) fs.mkdirSync(dir, { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [runner, ...args], {
    cwd: root, env: { ...process.env, ...caller }, encoding: 'utf8',
  });
  const rows = () => JSON.parse(fs.readFileSync(path.join(root, 'report.json'), 'utf8')).rows;
  return { root, caller, script, run, rows, timings: path.join(root, '.ensoul', 'tmp', 'selftest-timings.json') };
}

test('自检中所有 TAP 用例跳过时单列跳过，保留上次真实执行的耗时', (t) => {
  const gate = runnerFixture(t);
  fs.mkdirSync(path.dirname(gate.timings), { recursive: true });
  fs.writeFileSync(gate.timings, JSON.stringify({ loops: { 'test-optional.js': 32_000 } }));
  gate.script('test-optional.js', "require('node:test')('local model', { skip: 'missing local weights' }, () => {});");
  const result = gate.run('--only', 'optional', '--json', 'report.json');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /通过 0 \/ 跳过 1/);
  assert.match(result.stdout, /missing local weights/);
  assert.match(result.stdout, /本次没有执行测试/);
  const [row] = gate.rows();
  assert.equal(row.verdict, '跳过');
  assert.equal(row.stats.skipped, 1);
  const timings = JSON.parse(fs.readFileSync(gate.timings, 'utf8'));
  assert.equal(timings.loops['test-optional.js'], 32_000);
});

test('混合 TAP 结果报告通过数和跳过数，跳过跟失败分开', (t) => {
  const gate = runnerFixture(t);
  gate.script('test-mixed.js', [
    "const test = require('node:test');",
    "test('offline', () => {});",
    "test('model', { skip: 'missing model' }, () => {});",
  ].join('\n'));
  const result = gate.run('--only', 'mixed', '--json', 'report.json');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\/2 项通过，跳过 1 项/);
  const [row] = gate.rows();
  assert.equal(row.verdict, '通过');
  assert.equal(row.stats.pass, 1);
  assert.equal(row.stats.skipped, 1);
});

test('筛选后没有脚本时明确报告门禁未执行', (t) => {
  const gate = runnerFixture(t);
  gate.script('test-exists.js', "require('node:test')('offline', () => {});");
  const result = gate.run('--only', 'absent');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /没有匹配的自检脚本，门禁未执行/);
});

test('每个自检的用户目录和工作区与调用方及其他自检隔离，退出后收回', (t) => {
  const gate = runnerFixture(t);
  const unrelated = path.join(gate.root, 'unrelated');
  fs.mkdirSync(unrelated);
  const canary = path.join(unrelated, 'keep.txt');
  fs.writeFileSync(canary, 'keep');
  const keys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'ENSOUL_WORKSPACE', 'TEMP', 'TMP', 'TMPDIR'];
  for (const name of ['first', 'second']) {
    gate.script('test-probe-' + name + '.js', [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const os = require('node:os');",
      'const dirs = ' + JSON.stringify(keys) + '.map(key => process.env[key]);',
      "const bundle = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-bundle-'));",
      "fs.writeFileSync(path.join(bundle, 'renderer.js'), 'fixture output');",
      'fs.symlinkSync(' + JSON.stringify(unrelated) + ', path.join(bundle, "reference"), "junction");',
      'fs.writeFileSync(' + JSON.stringify('probe-' + name + '.json') + ', JSON.stringify({dirs, bundle}));',
      "for (const dir of new Set(dirs)) fs.writeFileSync(path.join(dir, 'probe-child'), 'sample');",
    ].join('\n'));
  }
  const result = gate.run('--only', 'probe');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const readProbe = name => JSON.parse(fs.readFileSync(path.join(gate.root, 'probe-' + name + '.json')));
  const first = readProbe('first');
  const second = readProbe('second');
  for (const [index, key] of keys.entries()) {
    assert.notEqual(first.dirs[index], gate.caller[key], key + ' leaked the caller profile');
    assert.notEqual(first.dirs[index], second.dirs[index], key + ' reused across tests');
    assert.ok(!fs.existsSync(first.dirs[index]) && !fs.existsSync(second.dirs[index]), key + ' was left behind');
    assert.ok(!fs.existsSync(path.join(gate.caller[key], 'probe-child')));
  }
  for (const proof of [first, second]) {
    assert.equal(path.dirname(proof.bundle), proof.dirs[keys.indexOf('TEMP')]);
    assert.ok(!fs.existsSync(proof.bundle), '编译产物应随本次私有临时目录回收');
  }
  assert.deepEqual(fs.readdirSync(gate.caller.TEMP), []);
  assert.equal(fs.readFileSync(canary, 'utf8'), 'keep');
});

test('失败的截图等产物和日志留下路径，其余用例仍正常执行和清理', (t) => {
  const gate = runnerFixture(t);
  gate.script('test-retain-first.js', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const os = require('node:os');",
    "const artifact = path.join(os.tmpdir(), 'failure.png');",
    "fs.writeFileSync(artifact, 'fixture failure screenshot');",
    "console.error('FAIL fixture; diagnostic ' + artifact);",
    "process.exitCode = 1;",
  ].join('\n'));
  gate.script('test-retain-second.js', "require('node:test')('still runs', () => {});");
  const result = gate.run('--only', 'retain', '--json', 'report.json');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const [failed, passed] = gate.rows();
  assert.equal(failed.verdict, '失败');
  assert.equal(passed.verdict, '通过');
  assert.equal(passed.stats.pass, 1);
  assert.ok(!passed.profile);
  assert.ok(failed.profile && fs.existsSync(failed.profile));
  assert.equal(path.dirname(failed.profile), gate.caller.TEMP);
  assert.ok(result.stdout.includes(failed.profile));
  const artifact = path.join(failed.profile, 'tmp', 'failure.png');
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'fixture failure screenshot');
  assert.match(fs.readFileSync(path.join(failed.profile, 'selftest.log'), 'utf8'), /FAIL fixture; diagnostic/);
});

test('某个临时目录清理被占用时报告该目录，后续脚本照常清理', (t) => {
  const gate = runnerFixture(t);
  const injector = path.join(gate.root, 'block-cleanup.cjs');
  fs.writeFileSync(injector, [
    "if (require('node:path').basename(process.argv[1] || '') === 'run-selftests.js') {",
    "  const fs = require('node:fs');",
    "  const rm = fs.rmSync;",
    "  let blocked = false;",
    "  fs.rmSync = (dir, ...args) => {",
    "    if (!blocked && String(dir).includes('ensoul-selftest-profile-')) {",
    "      blocked = true; throw Object.assign(new Error('fixture locked cleanup'), {code:'EBUSY'});",
    "    }",
    "    return rm(dir, ...args);",
    "  };",
    "}",
  ].join('\n'));
  gate.caller.NODE_OPTIONS = '--require="' + injector.split(path.sep).join('/') + '"';
  for (const name of ['first', 'second']) {
    gate.script('test-locked-' + name + '.js', "require('node:test')('pass', () => {});");
  }
  const result = gate.run('--only', 'locked', '--fail-fast', '--json', 'report.json');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /fixture locked cleanup/);
  const [locked, succeeding] = gate.rows();
  assert.equal(locked.stats.pass, 1);
  assert.equal(succeeding.stats.pass, 1);
  assert.ok(locked.profile && result.stdout.includes(locked.profile));
  assert.ok(!succeeding.profile);
  assert.deepEqual(fs.readdirSync(gate.caller.TEMP), [path.basename(locked.profile)]);
});
