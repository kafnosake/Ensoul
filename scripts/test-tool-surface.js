/*
 * tool-surface.ts 的工具声明和缓存稳定性回归检查。
 *
 * 工具声明变化可能使模型提供方重新计算后续会话上下文。
 * tool_find 在轮内更新可查询的工具，发送给模型的声明保持稳定。
 *
 * 检查三项不变量：
 *   ① 同一张工具表，无论插件加载顺序怎么变，`wire` 必须逐字节相同（数组顺序也算字节）；
 *   ② 中途多出一个非常驻工具，`wire` **一个字都不能变**（只准索引/执行侧知道它）；
 *   ③ 工具少的面板整表全发、不塞 dispatcher（别为了统一而给窄面板多绕一步）。
 *
 * 另验证 dispatcher 对字符串、平铺字段的参数归一化，以及缺少参数时的错误说明。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'main', 'tool-surface.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
  fileName: 'tool-surface.ts',
}).outputText;

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-tool-surface-'));
const builtFile = path.join(box, 'tool-surface.cjs');
fs.writeFileSync(builtFile, compiled, 'utf8');

const {
  DISPATCH_TOOL,
  SURFACE_ALL_MAX,
  planSurface,
  getDispatchToolSpec,
  normalizeDispatchArgs,
  renderSurfaceIndex,
} = require(builtFile);

test.after(() => {
  // 删之前先确认删的是自己建的临时目录（仓库里出过路径拼错删错地方的静默事故）
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-tool-surface-'));
  fs.rmSync(box, { recursive: true, force: true });
});

/** 造一张"插件工具"表：名字里带族前缀，参数个数可变 */
const tool = (name, params = []) => ({
  type: 'function',
  function: {
    name,
    description: `${name} 的说明`,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(params.map((p) => [p, { type: 'string' }])),
      required: params.slice(0, 1),
    },
  },
});

const RESIDENT = new Set(['tool_find', 'tool_call', 'read_file', 'write_file', 'edit', 'grep', 'glob', 'list_dir']);

/** 一张"一百多个工具"的编辑器面板工具表（和真机规模同量级） */
const bigTable = () => {
  const list = [
    tool('tool_find', ['name']),
    tool('read_file', ['path']),
    tool('write_file', ['path', 'content']),
    tool('edit', ['path', 'old_string', 'new_string']),
    tool('grep', ['pattern', 'path']),
    tool('glob', ['pattern']),
    tool('list_dir', ['path']),
  ];
  for (const family of ['comfyui', 'image', 'job', 'files', 'notes', 'task', 'layout']) {
    for (let i = 0; i < 20; i += 1) list.push(tool(`${family}_op${i}`, ['a', 'b', 'c']));
  }
  return list;
};

test('工具多 → 两段式：声明面 = 常驻 + tool_call，其余进索引', () => {
  const plan = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  assert.equal(plan.viaDispatcher, true);
  const names = plan.wire.map((t) => t.function.name);
  assert.ok(names.includes(DISPATCH_TOOL), '声明面里必须有 dispatcher');
  assert.equal(names.length, 1 + RESIDENT.size - 1, '常驻（tool_find 在内）+ dispatcher');
  for (const name of names) assert.ok(RESIDENT.has(name), `声明面里不该出现非常驻工具：${name}`);
  assert.ok(plan.index.includes('comfyui_op0'), '索引里要有非常驻工具');
  assert.ok(!plan.index.includes('read_file'), '常驻工具不进索引');
});

test('索引带参数名（这样模型才能不取表直接调）', () => {
  const plan = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  // comfyui_op0 有三个参数，第一个是必填 → 必填不带问号、可选带问号
  assert.match(plan.index, /comfyui_op0\(a, b\?, c\?\)/);
});

test('★ 中途多出一个非常驻工具，声明面必须逐字节不变（本轮修的就是这个）', () => {
  const before = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  const grown = [...bigTable(), tool('blender_render', ['path'])];
  const after = planSurface({ all: grown, isResident: (n) => RESIDENT.has(n) });
  assert.equal(JSON.stringify(after.wire), JSON.stringify(before.wire), '声明面变了 = 整段历史要重读');
  // 索引可以变（它进的是历史/系统提示的参考件，由 syncContext 追加），但不许把工具漏掉
  assert.ok(after.index.includes('blender_render'));
});

test('★ 插件加载顺序不同（数组顺序被打乱），声明面仍然逐字节相同', () => {
  const a = planSurface({ all: bigTable(), isResident: (n) => RESIDENT.has(n) });
  const shuffled = bigTable().slice().reverse();
  const b = planSurface({ all: shuffled, isResident: (n) => RESIDENT.has(n) });
  assert.equal(JSON.stringify(a.wire), JSON.stringify(b.wire));
  assert.equal(a.index, b.index);
});

test('同一个输入调两次，结果逐字节相同（纯函数）', () => {
  const all = bigTable();
  const a = planSurface({ all, isResident: (n) => RESIDENT.has(n) });
  const b = planSurface({ all, isResident: (n) => RESIDENT.has(n) });
  assert.deepEqual(a, b);
  assert.equal(a.sig, b.sig);
});

test('工具少 → 整表全发，不塞 dispatcher、不给索引', () => {
  const small = [tool('tool_find', ['name']), tool('read_file', ['path']), tool('write_file', ['path'])];
  assert.ok(small.length <= SURFACE_ALL_MAX);
  const plan = planSurface({ all: small, isResident: (n) => RESIDENT.has(n) });
  assert.equal(plan.viaDispatcher, false);
  assert.equal(plan.index, '');
  assert.equal(plan.wire.length, small.length);
  assert.ok(!plan.wire.some((t) => t.function.name === DISPATCH_TOOL));
});

test('没有 tool_find（取不回参数表）→ 绝不做两段式，别把工具静默摘掉', () => {
  const many = bigTable().filter((t) => t.function.name !== 'tool_find');
  assert.ok(many.length > SURFACE_ALL_MAX);
  const plan = planSurface({ all: many, isResident: (n) => RESIDENT.has(n) });
  assert.equal(plan.viaDispatcher, false);
  assert.equal(plan.wire.length, many.length);
});

test('dispatcher 声明本身：名字固定、arguments 是对象、不带 parallelSafe', () => {
  const spec = getDispatchToolSpec();
  assert.equal(spec.function.name, DISPATCH_TOOL);
  assert.equal(spec.function.parameters.required[0], 'name');
  assert.equal(spec.function.parameters.properties.arguments.type, 'object');
  /*
   * 声明上**不许**带 parallelSafe：那会让所有经 dispatcher 的调用（包括写文件）
   * 一起并发。并发的判定在调用现场按**内层**工具名做（chat-core 的 safeName），
   * 这样只读的照样并发、写死的照样是栅栏。
   */
  assert.equal(spec.parallelSafe, undefined);
});

test('同名工具（跨插件重名）时，索引也不许取决于数组顺序', () => {
  const a = tool('dup_name', ['x']);
  a.function.description = 'A 插件的说明';
  const b = tool('dup_name', ['x', 'y']);
  b.function.description = 'B 插件的说明';
  const one = planSurface({ all: [...bigTable(), a, b], isResident: (n) => RESIDENT.has(n) });
  const two = planSurface({ all: [...bigTable().reverse(), b, a], isResident: (n) => RESIDENT.has(n) });
  /*
   * 声明面里没有它们（非常驻），赌的是**索引**逐字节相同：`byName` 撞名时按
   * 说明、参数 JSON 长度兜底，否则同名那两条的相对顺序跟着插件加载顺序走，
   * 系统提示里的索引就跟着抖（每次抖动 = 轮首一次全价重算）。
   */
  assert.equal(one.index, two.index);
  assert.equal(JSON.stringify(one.wire), JSON.stringify(two.wire));
});

test('参数归一化：正常对象', () => {
  const r = normalizeDispatchArgs({ name: 'comfyui_run', arguments: { workflow: 'x', prompt: 'y' } });
  assert.equal(r.error, undefined);
  assert.equal(r.name, 'comfyui_run');
  assert.deepEqual(r.args, { workflow: 'x', prompt: 'y' });
});

test('参数归一化：arguments 是 JSON 字符串（模型常犯）→ 解析成对象', () => {
  const r = normalizeDispatchArgs({ name: 'comfyui_run', arguments: '{"workflow":"x"}' });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.args, { workflow: 'x' });
});

test('参数归一化：参数平铺在外层 → 收进来', () => {
  const r = normalizeDispatchArgs({ name: 'comfyui_run', workflow: 'x', prompt: 'y' });
  assert.equal(r.name, 'comfyui_run');
  assert.deepEqual(r.args, { workflow: 'x', prompt: 'y' });
});

test('参数归一化：没有 name → 报错要能教会它怎么填', () => {
  const r = normalizeDispatchArgs({ arguments: {} });
  assert.match(r.error, /name/);
});

test('参数归一化：arguments 是坏 JSON → 报错带原文片段（报错也会进历史，下一轮要读得懂）', () => {
  const r = normalizeDispatchArgs({ name: 'x', arguments: '{not json' });
  assert.match(r.error, /arguments/);
  assert.match(r.error, /not json/);
});

test('参数归一化：arguments 是数组 → 拒绝（不是对象）', () => {
  const r = normalizeDispatchArgs({ name: 'x', arguments: [1, 2] });
  assert.match(r.error, /对象/);
});

test('索引渲染：没有非常驻工具时返回空串（不占字数）', () => {
  const all = [tool('read_file', ['path']), tool('tool_find', ['name'])];
  assert.equal(renderSurfaceIndex(all, (n) => RESIDENT.has(n)), '');
});
