/*
 * edit 和 patch_apply 的失败保护与兼容性检查。
 *
 * 锚点定位失败会返回 -1。写入前必须拒绝无效偏移，避免覆盖文件开头。
 * 测试涵盖以下情形：
 *
 *   · 锚点找不到 / 出现多次 / 换算对不上 → 一个字符都不写
 *   · 行尾不参与匹配（CRLF 文件用 LF 锚点也能命中），但文件自己的行尾不被搅乱
 *   · replace_all 真的全改
 *   · 一次失败之后紧接着的正确编辑不受影响（不歪、不偏移）
 *   · patch_apply：CRLF 匹配、批量要么全改要么不动、重复应用不重复插入
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-edit-safety-'));
process.env.ENSOUL_WORKSPACE = box;
globalThis.t = (text) => text;

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: {
  app: { getAppPath: () => root, getPath: () => path.join(box, 'userData'), getVersion: () => 'test' },
  ipcMain: { handle() {}, on() {} }, BrowserWindow: class {}, dialog: {}, shell: {},
} };

const { runTool } = require('../dist/main/agent');

const CTX = { panelId: 'p-edit-safety', host: 'main', kind: 'chat' };

test.after(() => {
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-edit-safety-'));
  fs.rmSync(box, { recursive: true, force: true });
});

const put = (name, content) => {
  const file = path.join(box, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
};
const read = (name) => fs.readFileSync(path.join(box, name), 'utf8');
const edit = (args) => runTool('edit', args, CTX);

test('旧版实现把"锚点找不到"落成 if (false)：现在必须一个字符都不改', async () => {
  const name = 'missing-anchor.ts';
  const before = 'export function f() {\n  return 1;\n}\n';
  put(name, before);

  const result = await edit({
    path: name,
    old_string: 'const ghost = 999;\n',
    new_string: 'const ghost = 111;\n',
  });

  assert.match(result, /没找到这段原文/);
  assert.equal(read(name), before, '锚点没找到时文件必须一个字节都没变');
});

test('锚点出现多次时拒绝，文件不变', async () => {
  const name = 'duplicate-anchor.ts';
  const before = 'const VALUE = 1;\nconst other = 2;\nconst VALUE = 1;\n';
  put(name, before);

  const result = await edit({ path: name, old_string: 'const VALUE = 1;', new_string: 'const VALUE = 9;' });

  assert.match(result, /出现了 2 次/);
  assert.equal(read(name), before);
});

test('CRLF 文件用 LF 锚点能命中，且改完不混进 LF 行', async () => {
  const name = 'crlf.ts';
  put(name, 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n');

  const result = await edit({
    path: name,
    old_string: 'const a = 1;\nconst b = 2;',
    new_string: 'const a = 10;\nconst b = 20;',
  });

  assert.match(result, /已改/);
  assert.equal(read(name), 'const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n');
  // 整个文件里不能出现"前面不是 \r 的 \n"
  assert.equal(/\n/.test(read(name).replace(/\r\n/g, '')), false);
});

test('replace_all 真的全改，并如实报处数', async () => {
  const name = 'replace-all.ts';
  put(name, 'foo();\nbar();\nfoo();\nbaz();\nfoo();\n');

  const result = await edit({ path: name, old_string: 'foo();', new_string: 'qux();', replace_all: true });

  assert.match(result, /共 3 处/);
  assert.equal(read(name), 'qux();\nbar();\nqux();\nbaz();\nqux();\n');
});

test('一次失败之后紧接着的正确编辑不歪（不偏移、不吃字）', async () => {
  const name = 'after-failure.ts';
  put(name, 'A\nB\nC\n');

  const failed = await edit({ path: name, old_string: 'ZZZ', new_string: 'YYY' });
  assert.match(failed, /没找到这段原文/);
  assert.equal(read(name), 'A\nB\nC\n');

  const ok = await edit({ path: name, old_string: 'B', new_string: 'B2' });
  assert.match(ok, /已改/);
  assert.equal(read(name), 'A\nB2\nC\n');
});

test('write_file 写新文件：内容逐字落盘，父目录自动补', async () => {
  const name = 'nested/new-file.txt';
  const body = '第一行\n第二行\n';
  const result = await runTool('write_file', { path: name, content: body }, CTX);
  assert.match(result, /已写入/);
  assert.equal(read(name), body);
});

test('写入不改文件名的大小写（Windows 上 rename 会把 Foo.tsx 变成 foo.tsx）', async () => {
  const name = 'CaseKeep.tsx';
  put(name, 'const a = 1;\n');
  // 模型给的路径大小写随手指 —— Windows 不敏感，读得到也写得到，但落盘那一步
  // 以前会按模型给的大小写 rename，把仓库里的文件名悄悄改小写（tsc TS1261 的来源）
  await runTool('write_file', { path: 'casekeep.tsx', content: 'const a = 2;\n' }, CTX);
  assert.ok(fs.readdirSync(box).includes('CaseKeep.tsx'), '磁盘上的文件名必须保持原样：' + fs.readdirSync(box).join(','));
  assert.equal(read(name), 'const a = 2;\n');

  const edited = await edit({ path: 'casekeep.tsx', old_string: 'const a = 2;', new_string: 'const a = 3;' });
  assert.match(edited, /已改/);
  assert.ok(fs.readdirSync(box).includes('CaseKeep.tsx'));
  assert.equal(read(name), 'const a = 3;\n');
});

// ── patch_apply：同一套"不许改坏"红线 ──────────────────────────────────

function patchTools(workspace) {
  const state = { data: null };
  const tools = {};
  const plugin = require('../plugins/patch-guard');
  plugin.setup({
    t: (text) => text,
    workspace,
    param: (key, fallback) => fallback,
    state: {
      load: (fallback) => (state.data === null ? fallback : structuredClone(state.data)),
      save: (value) => { state.data = structuredClone(value); return true; },
    },
    files: { write: (rel, text) => fs.writeFileSync(path.join(workspace, rel), text, 'utf8') },
    addTool: (spec, handler) => { tools[spec.name] = handler; },
    addPrompt: () => {},
    onBeforeTool: () => {},
    onAfterTool: () => {},
    log: () => {},
  });
  return tools;
}

test('patch_apply：CRLF 文件用 LF 锚点能命中，写回仍是 CRLF', () => {
  const name = 'crlf-patch.ts';
  put(name, 'const a = 1;\r\nconst b = 2;\r\n');
  const tools = patchTools(box);

  const result = tools.patch_apply({
    patches: [{ path: name, find: 'const a = 1;\nconst b = 2;', replace: 'const a = 1;\nconst b = 3;' }],
  });

  assert.match(result, /已改 1 个文件/);
  assert.equal(read(name), 'const a = 1;\r\nconst b = 3;\r\n');
});

test('patch_apply：一条坏、整批不动（不留半成品）', () => {
  const a = 'atomic-a.ts';
  const b = 'atomic-b.ts';
  put(a, 'const one = 1;\n');
  put(b, 'const two = 2;\n');
  const tools = patchTools(box);

  const result = tools.patch_apply({
    patches: [
      { path: a, find: 'const one = 1;', replace: 'const one = 11;' },
      { path: b, find: 'const missing = 0;', replace: 'const missing = 1;' },
    ],
  });

  assert.match(result, /没有执行/);
  assert.equal(read(a), 'const one = 1;\n');
  assert.equal(read(b), 'const two = 2;\n');
});

test('patch_apply：已经应用过的补丁重发只跳过，不重复动手', () => {
  const name = 'patch-twice.ts';
  put(name, 'const flag = false;\n');
  const tools = patchTools(box);
  const patch = { patches: [{ path: name, find: 'const flag = false;', replace: 'const flag = true;' }] };

  assert.match(tools.patch_apply(patch), /已改 1 个文件/);
  const again = tools.patch_apply(patch);
  assert.match(again, /已经应用过/);
  assert.equal(read(name), 'const flag = true;\n');
});

test('patch_apply：replace 里含 find 的补丁重发也不重复插入', () => {
  const name = 'patch-grow.ts';
  put(name, 'x\nA\n');
  const tools = patchTools(box);
  const patch = { patches: [{ path: name, find: 'A', replace: 'A\nB' }] };

  assert.match(tools.patch_apply(patch), /已改 1 个文件/);
  assert.equal(read(name), 'x\nA\nB\n');

  const again = tools.patch_apply(patch);
  assert.match(again, /已经应用过/);
  assert.equal(read(name), 'x\nA\nB\n', '重发同一条补丁不能把 B 再插一遍');
});

test('patch_apply：find 出现多次时拒绝，文件不变', () => {
  const name = 'patch-dup.ts';
  const before = 'same();\nsame();\n';
  put(name, before);
  const tools = patchTools(box);

  const result = tools.patch_apply({ patches: [{ path: name, find: 'same();', replace: 'other();' }] });

  assert.match(result, /出现了 2 次/);
  assert.equal(read(name), before);
});
