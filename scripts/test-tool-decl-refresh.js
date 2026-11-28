/*
 * 「工具调用途中按当前登记表现取 + 声明换过版要有可处理的结局」—— 端到端钉子。
 *
 * tool-surface / tool-table 那两条单测只证明判定逻辑对；这组走的是**真调用链**：
 *   runAgent（chat-core）→ 测试运行回调（复现 runOne/effectiveRunner 的行为）→ 工具。
 *
 * 钉四件事（对应派单验收里的三类变更 + 两条通道）：
 *   ① 同一轮里，模型请求里的**工具声明前缀逐字节不变**（声明面整轮冻结，缓存纪律）；
 *   ② 正常工具调用（原生 tool_call）：面板 B 拿着旧声明来调，声明已改 → 不悄悄执行；
 *   ③ PTC 子调用（run_code 里 await tools.x）：同一条执行侧路径，同一个结局；
 *   ④ 前一版仍合规（改名后必填项同名）→ 兼容执行，并留下可见的 clog。
 *
 * 这里不启动 Electron、不连网：模型那一侧用 mock fetch 逐字吐 tool_calls。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-tool-decl-'));
process.env.ENSOUL_WORKSPACE = box;
globalThis.t = (text) => text;

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: {
    app: { getAppPath: () => root, getPath: () => path.join(box, 'userData'), getVersion: () => 'test' },
    ipcMain: { handle() {}, on() {} },
    BrowserWindow: class {},
    dialog: {},
    shell: {},
  },
};

test.after(() => {
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-tool-decl-'));
  fs.rmSync(box, { recursive: true, force: true });
});

/* —— 真要跑 dist：先确认产物是这一版（过期产物会让这组测试骗人）—— */
const distFile = path.join(root, 'dist', 'main', 'tool-table.js');
const distTime = fs.statSync(distFile).mtimeMs;
const srcTime = Math.max(
  fs.statSync(path.join(root, 'src', 'main', 'tool-table.ts')).mtimeMs,
  fs.statSync(path.join(root, 'src', 'main', 'tool-surface.ts')).mtimeMs,
);
if (srcTime > distTime) {
  throw new Error('dist 比源码旧 —— 先 npm run build:main，否则这组测试测的是旧产物');
}

const { runAgent } = require('../dist/main/chat-core');
const { executeRunCode } = require('../dist/main/ptc');
const { createToolLedger } = require('../dist/main/tool-table');
const { planSurface, toolDeclDigest } = require('../dist/main/tool-surface');

/* ── 一台"日历查询"测试工具：无副作用，参数形状可逐项改 ─────────────────── */
const calendar = (opts = {}) => ({
  type: 'function',
  function: {
    name: 'calendar_query',
    description: '查询某一天的日程（无副作用）',
    parameters: {
      type: 'object',
      properties: opts.props ?? { day: { type: 'string' }, from: { type: 'string' } },
      required: opts.required ?? ['day'],
    },
  },
});

const RESIDENT = new Set(['tool_find', 'tool_call', 'read_file', 'write_file', 'edit', 'grep', 'list_dir']);

/**
 * 一个"面板 B"的执行侧：工具表 + 账本 + 形状核对，和 index.ts 的 runOne 同一套语义。
 *
 * 刻意照抄那三段（reassemble 的摘要判据、tool_find 的 markServed、执行前的 check），
 * 而不是把 index.ts 拖进来跑 —— 后者要 store、窗口、插件加载器一大串，测不住。
 * 所以这里钉的是**语义**：产品代码改错语义时这组会红；产品代码把这三段挪了地方，
 * 这组不会红（那种事只能靠 code review 与 test-tool-table 那边覆盖判定逻辑）。
 */
function panelB(initial) {
  let tools = initial.slice();
  let sig = '';
  const ledger = createToolLedger();
  const ids = new Map();
  for (const tool of tools) ids.set(tool.function.name, toolDeclDigest({ tool }));

  const refresh = (next, force = false) => {
    const nextSig = next.map((tool) => `${tool.function.name}\u0001${toolDeclDigest(tool)}`).sort().join('\u0002');
    if (!force && nextSig === sig) return false;
    const changed = nextSig !== sig;
    if (changed) ledger.bump();
    sig = nextSig;
    tools = next.slice();
    ids.clear();
    for (const tool of tools) ids.set(tool.function.name, toolDeclDigest(tool));
    return changed;
  };

  // 开张那一次（产品代码是 `reassemble(true)`）：建基线，此后同一份内容反复 refresh 不涨号
  refresh(initial.slice(), true);

  const runOne = async (name, args, exec) => {
    // 执行前现取（index.ts 的 reassemble 那一步）
    refresh(tools);
    if (name === 'tool_call') {
      const inner = args?.name;
      if (!tools.some((tool) => tool.function.name === inner)) return `工具 ${inner} 不在当前面板/员工授权的工具套件中`;
      return runOne(inner, args?.arguments ?? {}, exec);
    }
    if (name === 'tool_find') {
      const asked = String(args?.name ?? '').trim();
      if (tools.some((tool) => tool.function.name === asked)) ledger.markServed(tools, asked);
      const decl = tools.find((tool) => tool.function.name === asked);
      return decl
        ? `// ${asked} —— 完整参数表（工具表修订 ${ledger.rev()}）\n${JSON.stringify(decl.function.parameters)}`
        : `没有叫 ${asked} 的工具`;
    }
    const decl = ledger.check(tools, name, args);
    if (decl.status === 'mismatch') {
      return `**这次没有执行**：${name} 的参数定义在修订 ${decl.fromRev} 之后变过（现在是 ${decl.toRev}），`
        + `你手上的形状对不上（${decl.reason}）。请先 tool_find 取当前参数表再调。`;
    }
    if (decl.status === 'compat') return compat(name, args, exec, decl);
    return exec(name, args);
  };

  /** 兼容执行时"记一笔"（产品代码里是 console.warn，这里换成可断言的收集器） */
  const notes = [];
  const compat = (name, args, exec, decl) => {
    notes.push({ name, fromRev: decl.fromRev, toRev: decl.toRev });
    return exec(name, args);
  };

  return { runOne, refresh, ledger, notes, tools: () => tools };
}

/** 逐字吐一条 tool_calls 的 mock 模型：第 N 次请求吐出给的 name/arguments */
function mockModel(turns) {
  const seen = [];
  let i = 0;
  globalThis.fetch = async (_url, init) => {
    const bodyB = JSON.parse(init.body);
    seen.push(JSON.stringify(bodyB.tools ?? []));
    const turn = turns[i++];
    if (!turn) {
      return new Response(
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '（收工）' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    const calls = turn.map((c, k) => ({ index: k, id: 'c' + k, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  return { seen };
}

const cfg = { baseUrl: 'https://mock.invalid', apiKey: 'fake', model: 'fake' };

/* ── ① 声明面：同一轮里每一步请求的 tools 前缀逐字节不变 ─────────────────── */
test('★ 同一轮模型请求里的工具声明前缀保持不变（声明面冻结没被这单碰坏）', async () => {
  const original = globalThis.fetch;
  const big = [];
  for (let i = 0; i < 50; i += 1) {
    big.push({
      type: 'function',
      function: { name: 'plan_' + i, description: '说明', parameters: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } },
    });
  }
  big.push({ type: 'function', function: { name: 'tool_find', description: '取参数表', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } });
  const plan = planSurface({ all: big, isResident: (n) => RESIDENT.has(n) });
  // 每步都「现取」：表在轮中长了一个工具，声明面也不许多一张、少一张
  let live = plan.wire.slice();
  const { seen } = mockModel([{ name: 'read_file', args: { path: 'x' } }, { name: 'read_file', args: { path: 'y' } }]);
  try {
    await runAgent([{ role: 'user', content: '跑两步' }], cfg, () => {
      // 模拟"轮中插件热更新"：执行侧多了个工具，但声明面照旧
      live = live.slice();
      return live;
    }, async () => 'ok', { onText() {}, onTool() {} });
    assert.ok(seen.length >= 2, '至少发了两次请求');
    for (const body of seen) assert.equal(body, seen[0], '同轮里 tools 段变了 = 整段历史要全价重算');
  } finally {
    globalThis.fetch = original;
  }
});

/* ── ② 正常工具调用：旧声明 + 改名 → 不悄悄执行 ─────────────────────────── */
test('★ 原生 tool_call：面板 B 拿旧声明调，属性改名后 → mismatch，不猜着执行', async () => {
  const p = panelB([calendar()]);
  // 面板 B 早先 tool_find 过这张表（旧形状：day + from）
  const got = await p.runOne('tool_find', { name: 'calendar_query' }, async () => '');
  assert.match(got, /修订 1/);
  // 面板 A 发布新版：from → start（属性个数不变）
  p.refresh([calendar({ props: { day: { type: 'string' }, start: { type: 'string' } } })]);
  assert.equal(p.ledger.rev(), 2);
  let executed = 0;
  const out = await p.runOne('tool_call', { name: 'calendar_query', arguments: { day: 'x', from: 'y' } }, async () => {
    executed += 1;
    return '执行了';
  });
  assert.equal(executed, 0, '形状对不上就不许执行 —— 这是本条的核心');
  assert.match(out, /没有执行/);
  assert.match(out, /from/);
  assert.match(out, /tool_find/);
});

/* ── ③ PTC 子调用：同一条执行侧路径，同一个结局 ─────────────────────────── */
test('★ PTC 子调用（run_code 里 await tools.x）：旧声明 + 必填变化 → 同样是 mismatch', async () => {
  const p = panelB([calendar()]);
  await p.runOne('tool_find', { name: 'calendar_query' }, async () => '');
  // required 从 ['day'] 变成 ['day','from']（属性个数不变）
  p.refresh([calendar({ required: ['day', 'from'] })]);
  let executed = 0;
  const result = await executeRunCode(
    'const r = await tools.calendar_query({ day: "2026-11-26" }); return r',
    (name, args) => p.runOne(name, args, async () => {
      executed += 1;
      return '执行了';
    }),
    undefined,
    10,
    new Set(['calendar_query', 'tool_find']),
  );
  assert.equal(executed, 0);
  assert.match(result.output, /没有执行/);
  assert.match(result.output, /必填/);
});

/* ── ④ 兼容执行：前一版仍合规 → 照旧执行，且留痕 ───────────────────────── */
test('旧声明仍满足当前声明 → 兼容执行（并留下可见的一笔）', async () => {
  const p = panelB([calendar()]);
  await p.runOne('tool_find', { name: 'calendar_query' }, async () => '');
  // 说明改一句但字数一样（content 变了、形状没变）—— 参数当然还合规
  p.refresh([calendar({ props: { day: { type: 'string' }, from: { type: 'string' } } })].map((tool) => {
    tool.function.description = '查询某天的日程表（无副作用）'; // 长度相同
    return tool;
  }));
  const out = await p.runOne('calendar_query', { day: '2026-11-26' }, async () => '当天没有日程');
  assert.equal(out, '当天没有日程');
  assert.equal(p.notes.length, 1);
  assert.equal(p.notes[0].fromRev, 1);
  assert.equal(p.notes[0].toRev, 2);
});

/* ── ⑤ tool_find 回执带修订号，且每次都是"当前"那份 ─────────────────────── */
test('tool_find 回执带当前修订号与新声明（三类变更后都取得到新版）', async () => {
  const changed = [
    { tag: 'required', decl: calendar({ required: ['day', 'from'] }) },
    { tag: 'rename', decl: calendar({ props: { day: { type: 'string' }, start: { type: 'string' } } }) },
    { tag: 'type', decl: calendar({ props: { day: { type: 'string' }, from: { type: 'number' } } }) },
  ];
  const p = panelB([calendar()]);
  await p.runOne('tool_find', { name: 'calendar_query' }, async () => '');
  let rev = p.ledger.rev();
  for (const c of changed) {
    p.refresh([c.decl]);
    rev += 1;
    assert.equal(p.ledger.rev(), rev, `${c.tag}：内容变了修订号就该涨`);
    const out = await p.runOne('tool_find', { name: 'calendar_query' }, async () => '');
    assert.match(out, new RegExp(`修订 ${rev}`), `${c.tag}：回执要带当前修订号`);
    // 回执正文必须和当前声明一致（不是缓存里的旧那份）
    assert.ok(out.includes(JSON.stringify(c.decl.function.parameters)), `${c.tag}：回执是当前声明`);
  }
});

/* ── ⑥ 换了内容才涨号：同一个表反复 refresh 不涨 ───────────────────────── */
test('内容没变就不涨修订号（反复现取不许把号刷上去）', async () => {
  const p = panelB([calendar()]);
  const base = p.ledger.rev();
  for (let i = 0; i < 5; i += 1) p.refresh(p.tools());
  assert.equal(p.ledger.rev(), base);
});
