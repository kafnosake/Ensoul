#!/usr/bin/env node
/*
 * 插件 API 契约检查：**插件在用哪些 api.xxx，测试的假宿主给没给全**。
 *
 *   node scripts/check-plugin-api-contract.js
 *   node scripts/check-plugin-api-contract.js --verbose
 *
 * ── 为什么要有这一条 ────────────────────────────────────────────────
 *
 * `PluginHost`（src/main/plugins.ts）是插件能拿到什么的**唯一真源**。它是会长的：
 * 加 `codeRoot`、加 `dataPath`、加 `sessionState`，每加一个就有插件开始用它。
 *
 * 而测试里那些 `plugin.setup({ workspace: '', t: ..., state: ..., addTool: ... })`
 * 是**手搓的假宿主**，只写了当初那个测试需要的那几个字段。宿主一长，假宿主就不够用了 ——
 * 症状是测试报 `api.dataPath is not a function` 之类，看着像插件坏了，其实插件是对的。
 *
 * 这类错误**单项修一个是一个**，改天宿主再长一个字段又冒出来一批。
 * 所以这里把它变成一条自动检查：**在插件里被用到的 api 成员，测试桩里必须有**。
 *
 * 检查的是"用到了但桩里没有"，不检查桩里多给的 —— 多给无害。
 *
 * ── 为什么用 TypeScript 的 AST 而不是正则 ─────────────────────────────
 *
 * 第一版是正则，跑出来 11 条"插件用了宿主没提供的成员"，逐条核过去 **10 条是假阳性**：
 *   · `cli-proxy-api.exe` 里的 `api.exe`         —— 那是文件名，不是 api 成员
 *   · 注释里的 `src/renderer/core/api.ts`          —— 同上
 *   · `https://api.example.invalid/...`       —— 这是 URL
 *
 * 第二版换了 AST，但仍然报了两类假阳性（都踩过，记录在这儿免得重犯）：
 *   · **setup 的入参叫 `a`**（histconv / route 都这么写），于是文件里任何一个叫 `a`
 *     的局部变量都被当成 api —— `const a = openBox(pid).anchor` 里的 `a.text`、
 *     `.find((a) => a.id === 'go')` 里的 `a.id`、`(a, b) => b.s - a.s` 里的 `a.s` 全被报成"宿主没给的成员"。
 *   · **一个测试文件 require 了两个插件**，只在 `code.setup({...})` 里给了桩，
 *     检查器却把同文件里 `agents-md` 的用量也算到那个桩头上 —— 桩根本不是给它的。
 *
 * 所以这一版做了两件事：**认 api 的持有者并排除同名遮蔽**，以及**把每个桩精确对到它 setup 的那个插件**。
 *
 * 假阳性比漏报更糟：它会训练人忽略这条检查的输出，于是真阳性也没人看了
 * （这条规矩写在 docs/selftests.md 末节，`check-router-needs.js` 就栽过一次）。
 *
 * 退出码：0 全对得上；1 有不一致（可以串进 CI / verify）。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const verbose = process.argv.includes('--verbose');

/* ── 真源：PluginHost 接口里的顶层成员名 ─────────────────────────────── */

function hostMembers() {
  const file = path.join(ROOT, 'src/main/plugins.ts');
  const source = fs.readFileSync(file, 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const names = new Set();
  let found = false;

  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'PluginHost') {
      found = true;
      for (const member of node.members) {
        const name = member.name;
        if (!name) continue;
        if (ts.isIdentifier(name) || ts.isStringLiteral(name)) names.add(name.text);
      }
      return; // 不往里走 —— 嵌套对象（state: { load; save }）内部的不算顶层成员
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);

  if (!found) throw new Error('src/main/plugins.ts 里找不到 interface PluginHost');
  /*
   * **插件自己挂在 api 上的东西不算宿主契约**（2026-11-20）。
   *
   * `plugins/voice-input` 在 setup 里写 `api.params?.language`，那个 `params` 是
   * 它**自己**在同一个 setup 里挂上去的一份配置（插件内部约定），
   * 不是宿主 PluginHost 的成员 —— 宿主那边叫 `param(key)` / `allParams()`，单复数都不同。
   *
   * 不加这一条，检查器会把它报成"插件用了宿主没提供的成员（真 bug）"，
   * 而那不是 bug，是检查器把"插件自挂"误当成了"宿主契约"。
   * 判据只有一类是稳的：**PluginHost 里没声明、插件却在读** —— 但前提是那次读
   * 真的指向宿主。自挂成员识别不了，只能靠这张白名单，且每条都要写清为什么。
   */
  const PLUGIN_OWN = new Set([
    // voice-input：api.params 是它自己在 setup 里挂的配置对象（见该文件 parseParams）
    'params',
  ]);
  for (const name of PLUGIN_OWN) names.add(name);
  return names;
}

/* ── 插件侧：谁持着 api，它上面访问了哪些成员 ─────────────────────────── */

/**
 * 一个插件的 index.js 有两种写法：
 *
 *   module.exports = { setup(api) { ... api.dataPath(...) ... } }      // 直接用入参
 *   let api; module.exports = { setup(a) { api = a; ... } };           // 存到模块级变量
 *
 * 第二种很常见（histconv / route），而入参名是 `a`、`x` 这种泛名 ——
 * 文件里任何一个同名局部变量都会撞上。所以要**先定出"谁是 api 的持有者"**：
 *   · setup 的入参名
 *   · 在 setup 体内被赋值的那个模块级变量的名字（`api = a` / `this.api = a` 之类不算）
 *
 * 然后扫整个文件里 `持有者.<成员>`，**排除被同名局部声明遮蔽的那些**。
 * 遮蔽判定：从访问节点往上一路走，任何一层函数（含 setup 体）里若有同名的参数 /
 * const / let / var / 解构绑定，就认为这里的名字指的是那个局部变量，不是 api。
 */
function pluginUsage(dir) {
  const indexPath = path.join(dir, 'index.js');
  if (!fs.existsSync(indexPath)) return null;
  const source = fs.readFileSync(indexPath, 'utf8');
  const ast = ts.createSourceFile(indexPath, source, ts.ScriptTarget.Latest, true);

  /** setup 函数节点（两种写法都收） */
  const setupFns = [];
  const findSetup = (node) => {
    if (ts.isMethodDeclaration(node) && node.name && node.name.getText(ast) === 'setup' && node.body) {
      setupFns.push(node);
    } else if (
      (ts.isFunctionExpression(node) || ts.isArrowFunction(node))
      && node.parent
      && ts.isPropertyAssignment(node.parent)
      && node.parent.name.getText(ast) === 'setup'
      && node.body
    ) {
      setupFns.push(node);
    }
    ts.forEachChild(node, findSetup);
  };
  findSetup(ast);
  if (!setupFns.length) return null;

  /** 持有者名字：入参名 + setup 体内被赋值的模块级变量名 */
  const holders = new Set();
  for (const fn of setupFns) {
    const params = fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : '')).filter(Boolean);
    for (const name of params) holders.add(name);

    const assignTargets = (node) => {
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.right)
        && params.includes(node.right.text)
        && ts.isIdentifier(node.left)
      ) {
        holders.add(node.left.text);
      }
      // `api = this.api = x` 这类链式赋值也收
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.right)
        && params.includes(node.right.text)
      ) {
        const left = node.left;
        if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression)) holders.add(left.expression.text);
      }
      ts.forEachChild(node, assignTargets);
    };
    assignTargets(fn.body);
  }

  /**
   * 这个标识符在某处是否被同名局部声明遮蔽。
   *
   * **setup 自己的入参不算遮蔽** —— 那是真正的 api。第一版没排它，
   * 于是"在 setup 里直接写 api.xxx"的插件全被判成被遮蔽，
   * 83 个插件只认出 4 个（剩下的都以为自己是"局部变量"），假阴性。
   * setup 体内的 `const api = ...` 照旧算遮蔽（那是真换了东西）。
   */
  const shadowed = (node, name) => {
    let up = node.parent;
    while (up) {
      if (ts.isFunctionLike(up)) {
        const boundHere = [];
        const isSetup = setupFns.includes(up);
        if (!isSetup) for (const p of up.parameters ?? []) boundHere.push(...bindingNames(p.name));
        if (up.body) boundHere.push(...localDeclarations(up.body));
        if (boundHere.includes(name)) return true;
      }
      up = up.parent;
    }
    return false;
  };

  const members = new Set();
  /**
   * 这次 `api.xxx` 访问**有没有自带兜底** —— 有就不该被当成硬依赖。
   *
   * 为什么要管（2026-11-20）：插件里大量是**可选**用宿主能力，写法都是
   *   `const t = api.t || ((s) => s);`          （code-intelligence:384）
   *   `void checkCommands(api, api.params || {});`（voice-input:506）
   *   `api.params?.language`                      （可选链）
   * 这些**没给也能跑**，但第一版判据只看"出现了 api.xxx"，于是把
   * `api.t` / `api.params` 报成"插件用了宿主没提供的成员（真 bug）" ——
   * 而宿主确实没有 `t` / `params`（`t` 是全局、`params` 是插件自己的函数参数）。
   * 假阳性比漏报更糟：它会让这份检查器一起被忽略（同文件头那条纪律）。
   */
  /**
   * 这次 `api.xxx` 访问**有没有自带兜底** —— 有就不该被当成硬依赖。
   *
   * 写法上大量是**可选**用宿主能力：
   *   `const t = api.t || ((s) => s);`            （code-intelligence:384）
   *   `void checkCommands(api, api.params || {});`（voice-input:506）
   *   `api.params?.language`                       （可选链）
   * 这些**没给也能跑**，但只看"出现了 api.xxx"会把它报成
   * "插件用了宿主没提供的成员（真 bug）" —— 而宿主确实没有 `t` / `params`。
   * 假阳性比漏报更糟：会让整份检查器被忽略（同文件头那条纪律）。
   *
   * 实现注意：**不能用"一路往上找祖先"那种写法**（试过，第一版就错了）——
   * 从 `api.params` 往上第一跳是 CallExpression 的实参，再往上 cur 已经被替换成
   * 实参节点，于是 `up.left === cur` 永远不成立。正确做法是直接看
   * **这个节点本身**是不是某个 `||` / `??` 的左操作数。
   */
  const hasFallback = (node) => {
    const parent = node.parent;
    if (!parent) return false;
    // api.x || d  /  api.x ?? d
    if (ts.isBinaryExpression(parent)
      && (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
        || parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      && parent.left === node) return true;
    // api.x?.y  /  api.x?.()  —— 根那次访问本身也是可选的
    if ((ts.isPropertyAccessExpression(parent) || ts.isCallExpression(parent))
      && parent.questionDotToken && parent.expression === node) return true;
    // `if (api.x)` 这种先判再用
    if (ts.isIfStatement(parent) && parent.expression === node) return true;
    /*
     * `typeof api.x === 'function'` —— **能力探测**，也是自带兜底的写法。
     * dispatch 里用的就是它（`if (card.model && typeof api.setModel === 'function') api.setModel(...)`）：
     * 宿主没给这一项时它整句跳过，不是崩。
     * 第一版只认 `||` / `??` / `?.` / `if(x)`，于是把 4 个能力探测报成"桩里没有" —— 假阳性。
     */
    if (ts.isTypeOfExpression(parent) && parent.expression === node) {
      const up = parent.parent;
      if (up && ts.isBinaryExpression(up)
        && (up.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
          || up.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
          || up.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
          || up.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)) return true;
    }
    // `api.x && api.x()` / `api.x?.()` 之外的 `&&` 左操作数也算兜底
    if (ts.isBinaryExpression(parent)
      && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && parent.left === node) return true;
    return false;
  };

  const walk = (node) => {
    if (
      ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && holders.has(node.expression.text)
      && ts.isIdentifier(node.name)
      && !shadowed(node.expression, node.expression.text)
      && !hasFallback(node)
    ) {
      members.add(node.name.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(ast);

  return members.size ? { members, holders: [...holders] } : null;
}

/** 一个绑定名里出现的所有标识符（`a` / `{ a, b }` / `{ a: x }` 里的 a 和 x） */
function bindingNames(nameNode) {
  if (!nameNode) return [];
  if (ts.isIdentifier(nameNode)) return [nameNode.text];
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    return nameNode.elements.flatMap((el) => {
      if (ts.isBindingElement(el)) return bindingNames(el.name);
      return [];
    });
  }
  return [];
}

/** 一个块/函数体里 `const/let/var` 声明的名字（只取这一层，不去兄弟函数里找） */
function localDeclarations(bodyNode) {
  const names = [];
  const visit = (node) => {
    // 别钻进嵌套函数：那里的声明不属于这一层
    if (node !== bodyNode && ts.isFunctionLike(node)) return;
    if (ts.isVariableDeclaration(node)) names.push(...bindingNames(node.name));
    ts.forEachChild(node, visit);
  };
  visit(bodyNode);
  return names;
}

/* ── 测试侧：假宿主字面量里给了哪些成员，以及它 setup 的是哪个插件 ────── */

/**
 * 认 `plugin.setup({ ... })` 里那个**字面量对象**（或 `const api = {...}; plugin.setup(api)`），
 * 并把这次 setup **对到具体的插件**：
 *
 *   const code = require('../plugins/code-intelligence');   →   code.setup({...}) 是 code-intelligence 的桩
 *
 * 对不上（`unknownThing.setup(...)`）的桩**跳过不查** —— 查不准就报假阳性，
 * 而假阳性比漏报更糟（见文件头）。
 *
 * 为什么不再手搓状态机：第一版手搓了花括号配平 + 一条"单行多个键"的正则兜底，
 * 那条兜底把 `toolsForPanel({...})` 里的键也当成了假宿主成员 —— 假阳性。
 */
function stubsInFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const results = []; // { members:Set<string>, line:number, plugin:string|null }

  /** 同文件里 `const NAME = {...}` / `function NAME(){}` 的对象字面量 */
  const findObjectVar = (name) => {
    let hit = null;
    const walk = (node) => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === name
        && node.initializer
        && ts.isObjectLiteralExpression(node.initializer)
      ) {
        hit = node.initializer;
      }
      ts.forEachChild(node, walk);
    };
    walk(ast);
    return hit;
  };

  /** `const X = require('../plugins/<名>')` → X 是哪个插件 */
  const bindings = new Map();
  const findBindings = (node) => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && node.initializer.arguments.length
      && ts.isStringLiteral(node.initializer.arguments[0])
    ) {
      const m = /(?:^|\/)plugins\/([^'"/]+)/.exec(node.initializer.arguments[0].text);
      if (m) bindings.set(node.name.text, m[1]);
    }
    ts.forEachChild(node, findBindings);
  };
  findBindings(ast);

  const collectKeys = (obj, into) => {
    for (const prop of obj.properties) {
      const nameNode = prop.name;
      if (!nameNode) continue;
      if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) into.add(nameNode.text);
      else if (ts.isSpreadAssignment(prop) && ts.isIdentifier(prop.expression)) {
        const inner = findObjectVar(prop.expression.text);
        if (inner) collectKeys(inner, into);
      }
    }
  };

  /** 这个测试文件是不是 require 了公共桩（只有它给的成员才算"桩里有"） */
  const requiresTestShim = /require\(['"]\.\/plugin-test-shim['"]\)/.test(source);

  /** 同文件里 `const NAME = someCall({...})` 的对象字面量实参 */
  const findCallInit = (name) => {
    let hit = null;
    const walk = (node) => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === name
        && node.initializer
        && ts.isCallExpression(node.initializer)
        && node.initializer.arguments.length
        && ts.isObjectLiteralExpression(node.initializer.arguments[0])
      ) {
        hit = node.initializer.arguments[0];
      }
      ts.forEachChild(node, walk);
    };
    walk(ast);
    return hit;
  };

  /**
   * 这个变量是不是"由 pluginApiStub 派生"的。
   *
   * 要认三种写法（都是**推荐用法**，认不出就会误报一大片）：
   *   const api = pluginApiStub({...})
   *   const stub = pluginApiStub({...}); const api = { ...stub, xxx }
   *   plugin.setup(pluginApiStub({...}))
   *
   * 前两种要顺着 `...stub` 那条线回溯一层：只认"对象字面量里 spread 了某个
   * 同样是 pluginApiStub 产物的变量"。
   */
  const derivedFromStub = (name, depth = 0) => {
    if (depth > 3) return false;
    let found = false;
    const walk = (node) => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === name
        && node.initializer
      ) {
        const init = node.initializer;
        // 直接 `= pluginApiStub(...)`
        if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'pluginApiStub') {
          found = true;
        }
        // `= { ...stub, xxx }` —— 顺着 spread 回溯
        if (ts.isObjectLiteralExpression(init)) {
          for (const prop of init.properties) {
            if (ts.isSpreadAssignment(prop) && ts.isIdentifier(prop.expression) && derivedFromStub(prop.expression.text, depth + 1)) {
              found = true;
            }
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(ast);
    return found;
  };

  const visit = (node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'setup'
      && node.arguments.length
    ) {
      const arg = node.arguments[0];
      const members = new Set();
      /** 这次 setup 用的是公共桩吗（`pluginApiStub({...})` / `pluginApiStub()`） */
      let viaStub = false;
      if (ts.isObjectLiteralExpression(arg)) {
        collectKeys(arg, members);
      } else if (ts.isIdentifier(arg)) {
        const obj = findObjectVar(arg.text);
        if (obj) collectKeys(obj, members);
        /*
         * `const api = pluginApiStub({...}); plugin.setup(api)` —— 推荐写法之一。
         * 公共桩按 PluginHost 真源给全成员，所以这一路要标记 viaStub，
         * 之后跳过"桩里没有 xxx"的逐条核对（那些成员它其实都给）。
         */
        if (!obj) {
          const callInit = findCallInit(arg.text);
          if (callInit) {
            viaStub = true;
            if (ts.isObjectLiteralExpression(callInit)) collectKeys(callInit, members);
          }
        }
        /*
         * 兜底：这个变量是不是**由公共桩派生**的（`{ ...stub, xxx }` 那种）。
         * 是就标记 viaStub —— 公共桩按 PluginHost 真源给全成员，
         * 之后不该再逐条报"桩里没有 xxx"。
         */
        if (!viaStub && derivedFromStub(arg.text)) viaStub = true;
      } else if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)) {
        /*
         * `plugin.setup(pluginApiStub({ ... }))` —— **推荐的写法**（2026-11-20）。
         *
         * 认这个形状很重要：插件纷纷改用公共桩之后，检查器原来只认对象字面量，
         * 于是把"已经完全按规范改好的测试"又报了一整屏"桩里没有 xxx" ——
         * 那些成员公共桩**其实都给**。假阳性到这种程度，检查器就失去意义了（同文件头）。
         *
         * 判据：调用名是 pluginApiStub，且它来自 scripts/plugin-test-shim.js。
         * 命中就把内层字面量当**局部覆盖**收集，之后跳过缺成员核对。
         */
        if (arg.expression.text === 'pluginApiStub' && requiresTestShim) {
          viaStub = true;
          const inner = arg.arguments[0];
          if (inner && ts.isObjectLiteralExpression(inner)) collectKeys(inner, members);
        }
      }
      if (members.size || viaStub) {
        const callee = node.expression.expression;
        const plugin = ts.isIdentifier(callee) ? (bindings.get(callee.text) ?? null) : null;
        const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
        results.push({ members, line, plugin, viaStub });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return results;
}

/* ── 主流程 ──────────────────────────────────────────────────────── */
const host = hostMembers();
if (verbose) console.log(`契约真源 PluginHost 成员 ${host.size} 个：${[...host].join(', ')}\n`);

const pluginsDir = path.join(ROOT, 'plugins');
const pluginDirs = fs
  .readdirSync(pluginsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
  .map((d) => path.join(pluginsDir, d.name));

const usage = new Map(); // 插件名 → { members, holders }
for (const dir of pluginDirs) {
  const found = pluginUsage(dir);
  if (found) usage.set(path.basename(dir), found);
}
if (verbose) {
  for (const [name, found] of usage) console.log(`  ${name}（持有者 ${found.holders.join('/')}）：${[...found.members].join(', ')}`);
}

/* 插件用了宿主根本没给的成员 —— 那是真 bug（运行时会 undefined），比测试陈旧更严重 */
const outOfContract = [];
for (const [name, found] of usage) {
  for (const member of found.members) {
    if (!host.has(member)) outOfContract.push({ plugin: name, member });
  }
}

const scriptsDir = path.join(ROOT, 'scripts');
const testFiles = fs.readdirSync(scriptsDir).filter((f) => /^(test|check)-.*\.js$/.test(f));

const mismatches = [];
let stubsChecked = 0;
let stubsUnresolved = 0;
for (const f of testFiles) {
  const stubs = stubsInFile(path.join(scriptsDir, f));
  for (const stub of stubs) {
    if (!stub.plugin) {
      stubsUnresolved += 1;
      continue;
    }
    const used = usage.get(stub.plugin);
    if (!used) continue;
    stubsChecked += 1;
    /*
     * 用了公共桩的测试：桩里**有 PluginHost 的全部成员**（`pluginApiStub` 按真源给全），
     * 所以这次只该查"插件用了宿主根本没有的东西"（已在上面报成 outOfContract），
     * 不该再逐条报"桩里没有 xxx" —— 那是**假阳性**（2026-11-20）。
     * 判据：这次 setup 的实参来自 scripts/plugin-test-shim.js 的 pluginApiStub。
     */
    if (stub.viaStub) continue;
    for (const member of used.members) {
      if (!host.has(member)) continue; // 宿主没有的已经在上面报成真 bug，不在这儿重复
      if (!stub.members.has(member)) {
        mismatches.push({ file: f, line: stub.line, plugin: stub.plugin, member });
      }
    }
  }
}

console.log(
  `扫了 ${usage.size} 个插件 / ${testFiles.length} 个自检脚本 / ${stubsChecked} 处假宿主`
  + (stubsUnresolved ? `（另 ${stubsUnresolved} 处 setup 对不到具体插件，跳过不查）` : ''),
);

if (outOfContract.length) {
  console.log('\n✗ 插件用了宿主没提供的成员（真 bug，不只是测试陈旧）：');
  for (const item of outOfContract) console.log(`  · ${item.plugin}: api.${item.member}`);
}

if (mismatches.length) {
  console.log('\n✗ 假宿主缺成员（插件在用、测试桩没给）：');
  for (const item of mismatches) {
    console.log(`  · scripts/${item.file}:${item.line}  ${item.plugin} 要用 api.${item.member}，桩里没有`);
  }
  console.log('\n  修法：让这个测试改用 scripts/plugin-test-shim.js 的平替，别再各自手搓。');
}

if (outOfContract.length || mismatches.length) {
  process.exitCode = 1;
} else {
  console.log('\n✓ 假宿主与插件实际用量对得上。');
  process.exitCode = 0;
}
