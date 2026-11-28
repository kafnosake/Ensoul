/**
 * 桌面组件「停止配置」—— 五条结局一条一条跑。
 *
 *   node scripts/test-desktop-create-stop.js
 *   或直接串进 `npm run test:selftests`（文件名是 test-*.js 就会被它扫到）
 *
 * 为什么要这一份：原来那枚按钮是 `onClick={() => void action('cancelGenerate')}`，
 * Promise 一丢，等待、被拒、迟到全都无从验证。现在判据都收在
 * `src/renderer/shell/desktop-create-stop.ts`（`createStopController`），
 * 于是五种情形都能拿替身跑，不必起 Electron：
 *
 *   1. 请求在飞 —— 只发一次、状态是 stopping、按钮该禁用
 *   2. 回执说没成功 —— 原因就地留下、按钮可重试（进度与草稿一个字没动）
 *   3. Promise 直接拒绝 —— 同上，且这层永不抛
 *   4. 回执确认停下 —— 才算「已停止」，且说的是插件那句原话
 *   5. 完成与停止同时到达 —— 迟到的回执不改界面、不补发过时错误
 *
 * 外加两条边界：回执说「没有正在进行的配置」不许冒充「已停止」；新一轮 reset 复位。
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');

/** 把那份纯逻辑 TS 载进来（`../core/i18n` 打桩成恒等 —— 这批断言只关心判据，不关心译法）。 */
function loadStopModule() {
  const filename = path.join(__dirname, '..', 'src', 'renderer', 'shell', 'desktop-create-stop.ts');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  }).outputText;
  const module = { exports: {} };
  const base = createRequire(filename);
  const req = (name) => (name === '../core/i18n' ? { t: (s) => s } : base(name));
  vm.runInNewContext(compiled, { module, exports: module.exports, require: req }, { filename });
  return module.exports;
}

const { createStopController, classifyStopReply, STOPPED_REPLY, NOTHING_RUNNING_REPLY } = loadStopModule();

/** 一个能手动放行的 Promise —— 用来把「请求在飞」这一拍停在半路。 */
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 装一台机器：alive 用同步真值变量模拟（就是 DesktopCreate 里那个 runAlive ref）。 */
function machine(invoke) {
  const box = { alive: true, states: [] };
  const stop = createStopController({
    invoke,
    alive: () => box.alive,
    onChange: (next) => box.states.push(next),
  });
  box.stop = stop;
  box.last = () => box.states[box.states.length - 1];
  return box;
}

test('情形一：请求在飞 —— 状态是 stopping、连点两下只发一次', async () => {
  let calls = 0;
  const gate = deferred();
  const box = machine(() => { calls += 1; return gate.promise; });

  const first = box.stop.stop();
  assert.equal(calls, 1, '第一下必须真的发出去');
  assert.equal(box.last().phase, 'stopping', '在飞期间只能是 stopping —— 不许提前亮「已停止」');
  assert.equal(box.stop.busy, true, '门已占用，按钮该禁用');

  const second = await box.stop.stop();
  assert.equal(second, false, '第二次点击什么都不做');
  assert.equal(calls, 1, '请求在飞期间只能有一次 cancelGenerate');

  gate.resolve({ ok: true, reply: STOPPED_REPLY });
  assert.equal(await first, true);
  assert.equal(box.last().phase, 'stopped');
});

test('情形二：回执说没成功 —— 原因就地留下、按钮恢复可重试，进度与草稿不动', async () => {
  let calls = 0;
  const box = machine(async () => {
    calls += 1;
    return calls === 1 ? { ok: false, error: '组件已经结束了' } : { ok: true, reply: STOPPED_REPLY };
  });

  assert.equal(await box.stop.stop(), true);
  assert.equal(box.last().phase, 'idle', '没停成就不许停在 stopping —— 按钮要能再点');
  assert.equal(box.last().error, '组件已经结束了', '被拒的原因必须就地显示');
  assert.equal(box.last().note, '', '没停成不写状态说明，别跟原因混成一句');
  assert.equal(box.stop.busy, false);

  /* 可重试：再点一下真的又发一次，且这次拿到确认 */
  assert.equal(await box.stop.stop(), true);
  assert.equal(calls, 2, '失败之后必须还能重试');
  assert.equal(box.last().phase, 'stopped');
  assert.equal(box.last().error, '', '成功之后旧原因要清掉');
});

test('情形三：Promise 直接拒绝 —— 收成失败原因，这层永不抛', async () => {
  const box = machine(async () => { throw new Error('主进程没回话'); });

  /* 关键：这一句不许 reject —— 它是「永不抛」的证据 */
  assert.equal(await box.stop.stop(), true);
  assert.equal(box.last().phase, 'idle');
  assert.equal(box.last().error, '主进程没回话');
  assert.equal(box.stop.busy, false, '拒绝之后门也要放行，否则永远点不动');
});

test('情形四：确认停下 —— 只有这一种亮「已停止」，用的是插件那句原话', async () => {
  const box = machine(async () => ({ ok: true, reply: STOPPED_REPLY }));

  await box.stop.stop();
  assert.equal(box.last().phase, 'stopped');
  assert.match(box.last().note, /已停止配置，已经显示的组件保留/);
  assert.equal(box.last().error, '');
});

test('情形五：完成与停止同时到达 —— 迟到的回执一个字都不改界面', async () => {
  let calls = 0;
  const gate = deferred();
  const box = machine(() => { calls += 1; return gate.promise; });
  const pending = box.stop.stop();
  assert.equal(box.last().phase, 'stopping');

  /* 回执还没回来，这一轮已经跑完了（提交那条路把 runAlive 放倒） */
  box.alive = false;
  gate.resolve({ ok: false, error: '组件已经结束了' });
  assert.equal(await pending, true);

  assert.equal(box.last().phase, 'idle', '停在半路的「正在停止」要撤掉');
  assert.equal(box.last().error, '', '完成之后不许补发过时的停止错误');
  assert.equal(box.last().note, '', '也不许补一句「已停止」冒充它');
  assert.equal(calls, 1);
});

test('边界：回执说「没有正在进行的配置」—— 不冒充已停止，也不报错', async () => {
  const box = machine(async () => ({ ok: true, reply: NOTHING_RUNNING_REPLY }));
  await box.stop.stop();
  assert.equal(box.last().phase, 'idle', '任务本来就不在跑了，不许亮「已停止」');
  assert.equal(box.last().error, '');
  assert.match(box.last().note, /已经结束/);
});

test('边界：新一轮 reset 清掉上一轮的「已停止」', async () => {
  const box = machine(async () => ({ ok: true, reply: STOPPED_REPLY }));
  await box.stop.stop();
  assert.equal(box.last().phase, 'stopped');

  box.stop.reset();
  assert.equal(box.last().phase, 'idle');
  assert.equal(box.last().note, '');
  assert.equal(box.stop.busy, false);
});

test('边界：早就不在跑了 —— 点击直接被门挡下，一次都不发', async () => {
  let calls = 0;
  const box = machine(async () => { calls += 1; return { ok: true, reply: STOPPED_REPLY }; });
  box.alive = false;
  assert.equal(await box.stop.stop(), false);
  assert.equal(calls, 0);
});

test('边界：说法变了（插件改文案）—— 照实转述，不替它断言', () => {
  const verdict = classifyStopReply({ ok: true, reply: '已经停下来了' });
  assert.equal(verdict.kind, 'unclear');
  assert.equal(verdict.note, '已经停下来了');
  assert.equal(classifyStopReply({ ok: false }).kind, 'failed');
  assert.equal(classifyStopReply(null).kind, 'failed');
});

test('接线：DesktopCreate 的运行分支真的接了这套控制器（防回退）', () => {
  /*
   * 这一条是**静态接线检查**，不是行为断言 —— 它防的是「哪天有人把按钮改回
   * `void action('cancelGenerate')`、把 Promise 又丢掉」这种回退。
   * 行为本身上面那些条已经逐条跑过了。
   *
   * 断言前先**剥掉注释**：文件头那段解释恰恰引用了旧写法（那就是它要防的东西），
   * 不剥就会把自己的说明当成违规代码。
   */
  const raw = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'shell', 'DesktopCreate.tsx'), 'utf8');
  const source = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(source.includes('createStopController('), '必须用控制器，不是裸调 action');
  assert.ok(!source.includes("void action('cancelGenerate')"), '旧写法（丢弃 Promise）不许回来');
  assert.ok(source.includes('stopper.current?.stop()'), '按钮必须走控制器');
  assert.ok(source.includes('disabled={locked}'), '在飞/已停止期间必须禁用按钮');
  assert.ok(source.includes("t('正在停止…')"), '在飞期间要给等待提示');
  assert.ok(source.includes("t('停止没成功：')"), '被拒时必须就地给原因');
  assert.ok(source.includes("stop.phase === 'stopped'"), '「已停止」只在确认之后才亮');
  assert.ok(source.includes('runAlive.current = false'), '这一轮结束时必须把同步真值放倒（迟到回执作废）');
});
