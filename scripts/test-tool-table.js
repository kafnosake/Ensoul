/*
 * 「工具表按内容判变更」的语义钉子 —— tool-surface.ts 的摘要 / tool-table.ts 的账本。
 *
 * 这组测试修的是一个**静默故障**：执行侧的变更判定从前只看「说明长度 + 属性个数」，
 * 于是四种**等长改写**全都判成"没变"，跳过刷新，tool_find 继续回旧参数表，模型照旧
 * 形状填参数 —— 参数被按另一套语义悄悄执行，日志里一个字都没有。
 *
 * 所以这里钉的同样是**性质**，不是函数返回什么：
 *   ① 属性改名 / required 增删 / 类型变化 / 等长描述修改 —— 摘要必须变；
 *   ② 同样内容换写法（键顺序、required 顺序、空 properties）—— 摘要必须不变；
 *   ③ 非常驻工具的声明改了，**发给模型的声明面必须逐字节不变**（缓存纪律不许破）；
 *   ④ 账本：同一版 → fresh；换过版但参数仍合规 → compat 照旧执行；
 *      换过版且参数对不上 → mismatch，**绝不猜着补**；
 *   ⑤ tool_find 的回执带修订号（模型看得出参数表换过）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const compile = (rel, out) => {
  const source = fs.readFileSync(path.join(root, rel), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path.basename(rel),
  }).outputText;
  fs.writeFileSync(out, code.replace(/require\("\.\/([a-z-]+)"\)/g, 'require("./$1")'), 'utf8');
};

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-tool-table-'));
test.after(() => {
  // 删之前确认删的是自己建的临时目录（仓库里出过路径拼错删错地方的静默事故）
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-tool-table-'));
  fs.rmSync(box, { recursive: true, force: true });
});

const surfaceFile = path.join(box, 'tool-surface.cjs');
const tableFile = path.join(box, 'tool-table.cjs');
compile('src/main/tool-surface.ts', surfaceFile);
compile('src/main/tool-table.ts', tableFile);
// tool-table 的 import 是 './tool-surface'，转成临时目录里的那份
fs.writeFileSync(
  tableFile,
  fs.readFileSync(tableFile, 'utf8').replace(/require\("([^"]*tool-surface)"\)/g, `require(${JSON.stringify(surfaceFile)})`),
  'utf8',
);

const {
  DISPATCH_TOOL,
  SURFACE_ALL_MAX,
  planSurface,
  canonicalParams,
  toolDeclDigest,
  toolsDigest,
  argsMismatch,
  normalizeDispatchArgs,
} = require(surfaceFile);
const { createToolLedger } = require(tableFile);

/** 造一枚"插件工具"：参数名、类型、必填都能单改 */
const tool = (name, opts = {}) => ({
  type: 'function',
  function: {
    name,
    description: opts.description ?? `${name} 的说明`,
    parameters: {
      type: 'object',
      properties: opts.props ?? { from: { type: 'string' }, to: { type: 'string' } },
      required: opts.required ?? ['from'],
    },
  },
});

const RESIDENT = new Set(['tool_find', 'tool_call', 'read_file', 'write_file', 'edit', 'grep', 'glob', 'list_dir', 'tool_catalog']);
const bigTable = () => {
  const list = [
    tool('tool_find', { props: { name: { type: 'string' } }, required: ['name'] }),
    tool('read_file', { props: { path: { type: 'string' } }, required: ['path'] }),
    tool('tool_catalog', { props: { group: { type: 'string' } }, required: [] }),
  ];
  for (const family of ['comfyui', 'image', 'kb', 'job', 'files']) {
    for (let i = 0; i < 20; i += 1) list.push(tool(`${family}_op${i}`, { props: { a: { type: 'string' }, b: { type: 'number' } }, required: ['a'] }));
  }
  return list;
};

/* ── ① 四种等长改写，摘要必须变 ─────────────────────────────────────── */
test('★ 属性改名（个数不变）→ 声明摘要必须变', () => {
  const before = toolDeclDigest(tool('comfyui_run', { props: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from'] }));
  const after = toolDeclDigest(tool('comfyui_run', { props: { start: { type: 'string' }, to: { type: 'string' } }, required: ['from'] }));
  assert.notEqual(before, after);
});

test('★ required 增删（属性个数不变）→ 声明摘要必须变', () => {
  const before = toolDeclDigest(tool('comfyui_run', { required: ['from'] }));
  const after = toolDeclDigest(tool('comfyui_run', { required: ['from', 'to'] }));
  assert.notEqual(before, after);
});

test('★ 类型变化 string→number（字数甚至更短）→ 声明摘要必须变', () => {
  const before = toolDeclDigest(tool('job_start', { props: { timeout: { type: 'string' } } }));
  const after = toolDeclDigest(tool('job_start', { props: { timeout: { type: 'number' } } }));
  assert.notEqual(before, after);
});

test('★ 等长描述修改（字符数一模一样）→ 声明摘要必须变', () => {
  const a = tool('kb_add', { description: '把一条经验记进知识库，附标签。' });
  const b = tool('kb_add', { description: '把一条经验记进知识库，附类别。' });
  assert.equal(a.function.description.length, b.function.description.length);
  assert.notEqual(toolDeclDigest(a), toolDeclDigest(b));
});

/* ── ② 同一内容的不同写法，摘要必须稳 ─────────────────────────────── */
test('键顺序不同、required 顺序不同、空 properties → 摘要相同（不许乱抖）', () => {
  const one = tool('x', { props: { a: { type: 'string' }, b: { type: 'number' } }, required: ['a', 'b'] });
  const two = tool('x', { props: { b: { type: 'number' }, a: { type: 'string' } }, required: ['b', 'a'] });
  assert.equal(toolDeclDigest(one), toolDeclDigest(two));
  // 空 properties 等于没写
  const emptyProps = { type: 'object', properties: {}, required: [] };
  const bare = { type: 'object' };
  assert.equal(canonicalParams(emptyProps), canonicalParams(bare));
});

test('整表摘要与插件加载顺序无关（排序后再算）', () => {
  const a = toolsDigest(bigTable(), 'x');
  const b = toolsDigest(bigTable().slice().reverse(), 'x');
  assert.equal(a, b);
});

test('scope 变了就是另一张表（换档 / 换授权范围）', () => {
  assert.notEqual(toolsDigest(bigTable(), 'chat'), toolsDigest(bigTable(), 'code'));
});

/* ── ③ 声明面：非常驻工具的声明改了，wire 逐字节不动 ─────────────── */
test('★ 非常驻工具的声明被改（改名/必填/类型），发给模型的声明面仍然逐字节相同', () => {
  const before = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  assert.equal(before.viaDispatcher, true);
  const mutated = bigTable().map((t) => {
    if (!t.function.name.startsWith('comfyui_')) return t;
    return tool(t.function.name, { props: { start: { type: 'string' }, b: { type: 'number' }, c: { type: 'string' } }, required: ['start', 'c'] });
  });
  const after = planSurface({ all: mutated, isResident: (n) => RESIDENT.has(n) });
  assert.equal(JSON.stringify(after.wire), JSON.stringify(before.wire), '声明面变了 = 整段历史要重读，缓存纪律被破');
  // 但索引必须跟着变（它进的是历史/参考件，靠内容追加）
  assert.notEqual(after.index, before.index);
  assert.ok(after.index.includes('comfyui_op0(b?, c, start)'), '索引里的参数名与必填标记要跟着新声明走（参数名按排序列出）');
});

test('声明面里的 dispatcher 一个字都没变（它是通用调度，跟子工具形状无关）', () => {
  const before = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  const after = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  const d1 = before.wire.find((t) => t.function.name === DISPATCH_TOOL);
  const d2 = after.wire.find((t) => t.function.name === DISPATCH_TOOL);
  assert.equal(JSON.stringify(d1), JSON.stringify(d2));
});

test('两段式判据没被顺手改掉（工具少的面板仍然整表全发）', () => {
  const small = [tool('tool_find', { props: { name: { type: 'string' } }, required: ['name'] }), tool('read_file')];
  assert.ok(small.length <= SURFACE_ALL_MAX);
  assert.equal(planSurface({ all: small, isResident: (n) => RESIDENT.has(n) }).viaDispatcher, false);
});

/* ── ④ 账本：fresh / compat / mismatch 三种结局 ──────────────────── */
const runToolSpec = () => tool('calendar_query', {
  props: { at: { type: 'string' }, day: { type: 'string' } },
  required: ['at', 'day'],
});

test('没给过表 → fresh（模型照索引/声明面直接调的，不存在旧形状）', () => {
  const ledger = createToolLedger();
  assert.equal(ledger.check([runToolSpec()], 'calendar_query', { at: 'x' }).status, 'fresh');
});

test('同一版 → fresh，且修订号一直不变', () => {
  const ledger = createToolLedger(3);
  const tools = [runToolSpec()];
  ledger.markServed(tools, 'calendar_query');
  assert.equal(ledger.check(tools, 'calendar_query', { at: 'x', day: 'y' }).status, 'fresh');
  assert.equal(ledger.rev(), 3);
  assert.equal(ledger.bump(), 4);
});

test('★ 属性改名后旧参数仍合规（改名后的必填项刚好同名）→ compat，照旧执行', () => {
  const ledger = createToolLedger();
  const before = [tool('calendar_query', { props: { day: { type: 'string' }, at: { type: 'string' } }, required: ['day'] })];
  ledger.markServed(before, 'calendar_query');
  // 只多了一个可选参数：旧形状照样合规
  const after = [tool('calendar_query', { props: { day: { type: 'string' }, at: { type: 'string' }, tz: { type: 'string' } }, required: ['day'] })];
  ledger.bump();
  const verdict = ledger.check(after, 'calendar_query', { day: '2026-11-26' });
  assert.equal(verdict.status, 'compat');
  assert.equal(verdict.fromRev, 0);
  assert.equal(verdict.toRev, 1);
});

test('★ required 增删后旧参数缺必填 → mismatch，不许猜着补', () => {
  const ledger = createToolLedger();
  const before = [tool('calendar_query', { props: { day: { type: 'string' }, at: { type: 'string' } }, required: ['day'] })];
  ledger.markServed(before, 'calendar_query');
  const after = [tool('calendar_query', { props: { day: { type: 'string' }, at: { type: 'string' } }, required: ['day', 'at'] })];
  ledger.bump();
  const verdict = ledger.check(after, 'calendar_query', { day: '2026-11-26' });
  assert.equal(verdict.status, 'mismatch');
  assert.match(verdict.reason, /at/);
});

test('★ 属性改名后旧参数名已不在声明里 → mismatch（不会悄悄把 from 当别的字段跑）', () => {
  const ledger = createToolLedger();
  const before = [tool('calendar_query', { props: { from: { type: 'string' }, day: { type: 'string' } }, required: ['day'] })];
  ledger.markServed(before, 'calendar_query');
  const after = [tool('calendar_query', { props: { start: { type: 'string' }, day: { type: 'string' } }, required: ['day'] })];
  ledger.bump();
  const verdict = ledger.check(after, 'calendar_query', { from: 'x', day: 'y' });
  assert.equal(verdict.status, 'mismatch');
  assert.match(verdict.reason, /from/);
});

test('★ 类型变化后旧参数值类型对不上 → mismatch', () => {
  const ledger = createToolLedger();
  const before = [tool('calendar_query', { props: { count: { type: 'string' } } })];
  ledger.markServed(before, 'calendar_query');
  const after = [tool('calendar_query', { props: { count: { type: 'number' } } })];
  ledger.bump();
  // "3" 这种能宽松转换的算合规；对象给 number 就不是
  assert.equal(ledger.check(after, 'calendar_query', {}).status, 'compat');
  const bogus = ledger.check(after, 'calendar_query', { count: { a: 1 } });
  assert.equal(bogus.status, 'mismatch');
});

test('工具从表里消失 → 交给下层"不在授权"报错，账本不抢着说话', () => {
  const ledger = createToolLedger();
  ledger.markServed([runToolSpec()], 'calendar_query');
  assert.equal(ledger.check([], 'calendar_query', {}).status, 'fresh');
});

test('forget 之后不再判旧账（面板重开 / 清空对话）', () => {
  const ledger = createToolLedger();
  const served = [tool('calendar_query', { props: { day: { type: 'string' } }, required: ['day'] })];
  ledger.markServed(served, 'calendar_query');
  ledger.forget();
  const now = [tool('calendar_query', { props: { day: { type: 'string' } }, required: ['day', 'at'] })];
  assert.equal(ledger.check(now, 'calendar_query', { day: 'x' }).status, 'fresh');
});

/* ── ⑤ 校验器本身：宁可漏报不许误报 ─────────────────────────────── */
test('argsMismatch：additionalProperties 开着就不查多余参数名', () => {
  const t = {
    type: 'function',
    function: {
      name: 'x',
      description: '',
      parameters: { type: 'object', properties: { a: { type: 'object', additionalProperties: true } }, additionalProperties: true },
    },
  };
  assert.equal(argsMismatch(t, { a: { anything: 1 }, more: 2 }), null);
});

test('argsMismatch：数组要 array，对象要 object', () => {
  const t = { type: 'function', function: { name: 'x', description: '', parameters: { type: 'object', properties: { a: { type: 'array' } } } } };
  assert.match(argsMismatch(t, { a: { k: 1 } }), /array/);
  const u = { type: 'function', function: { name: 'x', description: '', parameters: { type: 'object', properties: { a: { type: 'object' } } } } };
  assert.match(argsMismatch(u, { a: [1, 2] }), /object/);
});

test('argsMismatch：没有声明 / 声明不是对象 → 不判（坏工具不该把执行连根带走）', () => {
  assert.equal(argsMismatch({ type: 'function', function: { name: 'x', description: '', parameters: {} } }, { a: 1 }), null);
  assert.equal(argsMismatch(undefined, { a: 1 }), null);
});

test('normalizeDispatchArgs 的口径没被顺手改掉（改名那一路仍然报错要能教会模型）', () => {
  const r = normalizeDispatchArgs({ name: 'x', arguments: '{not json' });
  assert.match(r.error, /arguments/);
});
