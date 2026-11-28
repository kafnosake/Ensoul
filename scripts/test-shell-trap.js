#!/usr/bin/env node
/*
 * cmd.exe 的两个坑 —— 自检。
 *
 *   node scripts/test-shell-trap.js
 *
 * 为什么要这份测试：这两条护栏都是**静默生效**的（拦下来就是一句话，不拦就是一条命令
 * 真跑一遍）。没有测试的话，"改了判据、结果从拦变成不拦"这件事没有任何人会立刻发现 ——
 * 只会过几天又在工作区里冒出几个 `$null`。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');

/**
 * 从 agent.ts 提取待测函数后在 vm 中执行。提取失败会使测试失败。
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src', 'main', 'agent.ts');

/**
 * 把源码里一个顶层函数的完整定义切出来（从 `function name(` 到配对的收尾大括号）
 */
function sliceFunction(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`源码里找不到 function ${name} —— 判据搬家了，更新这份测试`);
  let i = src.indexOf('{', at);
  if (i < 0) throw new Error(`${name} 没有函数体`);
  let depth = 0;
  for (let j = i; j < src.length; j += 1) {
    const c = src[j];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(at, j + 1);
    }
  }
  throw new Error(`${name} 的大括号没配平 —— 切不出来`);
}

/**
 * 把切出来的 TypeScript 片段转成能跑的 JS。
 *
 * vm 无法解析 TypeScript 类型标注。这组替换只处理待测函数使用的类型语法，
 * 使测试可以在未安装 TypeScript 的环境中运行。
 */
function tsToJs(code) {
  return code
    // 参数与返回值的类型标注：`: string` / `: string | null` / `: ReturnType<X>` 等
    .replace(/:\s*(string|number|boolean|void|any|unknown|never|null|undefined)\b(\s*\|\s*(string|number|boolean|void|any|unknown|never|null|undefined)\b)*/g, '')
    .replace(/\)\s*:\s*[A-Za-z_][\w<>\[\]|.\s]*\s*\{/g, ') {') // 返回类型
    // `as Foo` 断言
    .replace(/\s+as\s+[A-Za-z_][\w<>\[\]|.]*/g, '')
    // 泛型调用 `.foo<T>(` 之类：保守一点，只处理单层
    .replace(/(\.\s*[A-Za-z_]\w*)<[A-Za-z_][\w<>\[\]|,.\s]*>\(/g, '$1(');
}

/** 从源码里取出这两个函数，装进沙箱里能直接调 */
function loadFromSource() {
  const src = fs.readFileSync(SRC, 'utf8');
  const raw = [sliceFunction(src, 'shellCommandOf'), sliceFunction(src, 'windowsShellTrap')].join('\n\n');
  const code = tsToJs(raw);
  const sandbox = {
    t: (s) => s, // 沙箱里不做翻译，返回原文
  };
  /*
   * 平台是 `process.platform`，测试要能分别验 win32 与非 win32，
   * 所以沙箱里放一个**可写**的 process 替身（只在这个沙箱内，不影响真进程）。
   */
  sandbox.process = { platform: 'win32' };
  const shim = `${code}
globalThis.__fn = { windowsShellTrap, shellCommandOf };`;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(shim, ctx);
  return {
    windowsShellTrap: (command, platform = 'win32') => {
      sandbox.process.platform = platform;
      return vm.runInContext('__fn.windowsShellTrap', ctx)(command);
    },
    shellCommandOf: (name, a) => vm.runInContext('__fn.shellCommandOf', ctx)(name, a),
    src,
  };
}

const impl = loadFromSource();

test('判据是从 agent.ts 里现取的（不是照抄一份）', () => {
  assert.ok(typeof impl.windowsShellTrap === 'function');
  // 反证：源码里确实有这两个函数，切出的文本里也应该带着它们的关键判断
  assert.ok(impl.src.includes('process.platform !== \'win32\''));
});

test('闸必须设在调度入口，且两条 shell 路径都被认出来', () => {
  const src = impl.src;
  assert.ok(src.includes('function withShellHint'), 'withShellHint 不见了 —— 判据改名了？');
  /*
   * 曾经把闸设在 run_command 的分支里，于是 job_start（也是 spawn+shell:true）
   * 完全没有设防 —— 这条断言就是防那件事复发。
   */
  assert.ok(src.includes('const trap = windowsShellTrap(shellCmd)'), '护栏没接在调度入口上');
  assert.equal(impl.shellCommandOf('run_command', { command: 'x' }), 'x');
  assert.equal(impl.shellCommandOf('job_start', { command: 'y' }), 'y');
  assert.equal(impl.shellCommandOf('read_file', { path: 'z' }), '', '不该把无关工具的命令参数当命令');
});

test('箭头函数在引号外会被 cmd.exe 解析为重定向', () => {
  assert.ok(impl.windowsShellTrap('node -e console.log([{id:1}].map(v=>v.id))'));
  assert.ok(impl.windowsShellTrap('node -e console.log(a.filter(x=>x>1))'));
});

test('双引号保护箭头函数中的重定向字符', () => {
  assert.equal(impl.windowsShellTrap('node -e "console.log([1].map(v=>v>1))"'), null);
});

test('单引号无法保护箭头函数中的重定向字符', () => {
  /*
   * cmd.exe 将单引号中的 > 当作重定向，可能在当前目录生成意外文件。
   */
  assert.ok(impl.windowsShellTrap("node -e 'console.log([1].map(v=>v>1))'"));
});

test('正常重定向不会被误伤', () => {
  assert.equal(impl.windowsShellTrap('dir > out.txt'), null);
  assert.equal(impl.windowsShellTrap('npm run build > build.log 2>&1'), null);
});

test('非 Windows 一律放行（这条坑是 cmd.exe 的，PowerShell/bash 里 => 不是重定向）', () => {
  assert.equal(impl.windowsShellTrap('node -e console.log([1].map(v=>v.id))', 'linux'), null);
});

/*
 * ── 形态二：`2>$null` ────────────────────────────────────────────────
 *
 * cmd.exe 将未加引号的 $null 视为文件名。测试还覆盖 cmd.exe 原生的 nul 重定向。
 */
test('`2>$null` 在引号外 → 拦下（cmd 里 $ 不是变量，只会建出一个名叫 $null 的文件）', () => {
  assert.ok(impl.windowsShellTrap('node -e "console.log(1)" 2>$null'));
  assert.ok(impl.windowsShellTrap('npm run build 2> $null'));
  assert.ok(impl.windowsShellTrap('node scripts/x.js >$env:TEMP\\out.txt'));
});

test('`$null` 落在双引号里（真交给 powershell 了）→ 放行', () => {
  assert.equal(impl.windowsShellTrap('powershell -Command "node -e x 2>$null"'), null);
});

test('cmd 自己的丢弃输出写法一律不许误伤（>nul / 2>nul / >nul 2>&1）', () => {
  assert.equal(impl.windowsShellTrap('node scripts/x.js >nul'), null);
  assert.equal(impl.windowsShellTrap('node scripts/x.js 2>nul'), null);
  assert.equal(impl.windowsShellTrap('npm run build >nul 2>&1'), null);
  assert.equal(impl.windowsShellTrap('dir > $ 名字'), null, '> 后面不是 $标识符 就放行');
});

test('空命令、无 => 的命令放行', () => {
  assert.equal(impl.windowsShellTrap(''), null);
  assert.equal(impl.windowsShellTrap('node --version'), null);
});
