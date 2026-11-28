#!/usr/bin/env node
/*
 * 路由表的 `need` 名字是**真的**吗？—— 逐字核一遍。
 *
 *   node scripts/check-router-needs.js            # 只看源码里声明了哪些工具名
 *   node scripts/check-router-needs.js --tools    # 连插件的 addTool 名字一起收
 *
 * ── 它修的是哪种 bug ───────────────────────────────────────────────
 *
 * `src/main/tool-router.ts` 的每一行都带 `need: ['名字', …]`：点名的工具**全部在场**
 * 这一行才输出。判据是字符串相等，所以名字写错一个字母的后果是
 * **那一整行永远不出现，而且不报错** —— 模型永远不知道这条路由存在，
 * 而人看提示词时也看不出少了什么（少一行谁会注意到）。
 *
 * 这份脚本把三份清单对起来：
 *   1. ROUTES 里出现过的所有 need 名字（源码扫）
 *   2. 核心工具的真实名字（src/main/agent.ts 的 spec('名字', …) + T0/T1/T2 集合 + 通用调度）
 *   3. 插件工具的真实名字（各插件 index.js 里的 addTool({ name: '…' })）—— 加 --tools 才扫
 *
 * 任何一个 need 名字对不上 → 退出码 1，并指出是哪一行。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ROUTER = path.join(ROOT, 'src', 'main', 'tool-router.ts');
const AGENT = path.join(ROOT, 'src', 'main', 'agent.ts');

/** 源码里所有声称"我有这个工具"的名字来源 */
function coreToolNames() {
  const names = new Set();
  const src = fs.readFileSync(AGENT, 'utf8');

  // spec('名字', …) / spec("名字", …) —— agent.ts 里核心工具就是这么声明的
  for (const m of src.matchAll(/\bspec\(\s*'([a-z0-9_]+)'/g)) names.add(m[1]);

  // T0_TOOLS / T1_TOOLS / T2_TOOLS 三张档位表里的名字也算（它们要么也在 spec 里，要么是内部件）
  for (const m of src.matchAll(/const T[012]_TOOLS = new Set\(\[([\s\S]*?)\]\);/g)) {
    for (const s of m[1].matchAll(/'([a-z0-9_]+)'/g)) names.add(s[1]);
  }

  /*
   * 通用调度（tool_call）**不是插件工具、也不在 spec() 里** —— 它由 tool-surface.ts
   * 现生成，路由表靠 opts.dispatcher 判在场（见 buildToolRouter 的注释）。
   * 所以这里显式认它。
   */
  names.add('tool_call');
  return names;
}

/**
 * 插件可能住在三处（优先级从高到低，与 src/main/plugins.ts 的 pluginRoots 一致）：
 *   1. 工作区 `<ws>/.ensoul/plugins`  —— 用户自己装的
 *   2. userData `<APPDATA>/ensoul/.ensoul/plugins` —— 全局装的
 *   3. 源码树 `plugins/` —— 软件自带
 * 只扫第 3 处的话，工作区里装的 tool-catalog 会被误报成"名字对不上"。
 */
function pluginRoots() {
  if (process.argv.includes('--bundled')) return [path.join(ROOT, 'plugins')];
  const roots = [];
  const ws = workspaceOf();
  if (ws) roots.push(path.join(ws, '.ensoul', 'plugins'));
  const appData = process.env.APPDATA || process.env.XDG_CONFIG_HOME;
  if (appData) roots.push(path.join(appData, 'ensoul', '.ensoul', 'plugins'));
  roots.push(path.join(ROOT, 'plugins'));
  return roots;
}

/** 当前工作区（读 workspace.json 的 `workspace` 字段；读不到就空串） */
function workspaceOf() {
  try {
    const appData = process.env.APPDATA || (process.platform === 'darwin'
      ? path.join(process.env.HOME || '', 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'));
    if (!appData) return '';
    const raw = fs.readFileSync(path.join(appData, 'ensoul', 'workspace.json'), 'utf8');
    const st = JSON.parse(raw);
    return String(st?.workspace || '');
  } catch {
    return '';
  }
}

/**
 * 插件工具名 —— 扫各插件 index.js 里的 addTool({ name: '…' })。
 *
 * 三种注册写法都要认（漏一种就会误报"名字对不上"）：
 *   1. `addTool({ name: 'x', … })` —— 最常见；
 *   2. `const NAME = 'x'; … addTool({ name: NAME, level: … })` —— 先存常量再传；
 *   3. `const tool = (name, …) => api.addTool({ name, … }); tool('x', …)` ——
 *      通过同一个包装函数注册一组工具。
 *
 * 同一个插件名在多个根里出现时**先出现的赢**（跟 pluginRoots 的覆盖规则一致）。
 */
function pluginToolNames() {
  const names = new Set();
  const claimed = new Set();
  for (const root of pluginRoots()) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (d.startsWith('.') || d.startsWith('_')) continue;
      if (claimed.has(d)) continue; // 高优先级的同名插件已经算过
      claimed.add(d);
      const file = path.join(root, d, 'index.js');
      let src;
      try {
        src = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      // 写法 1：addTool({ name: 'x' … })
      for (const m of src.matchAll(/addTool\(\s*\{[\s\S]{0,200}?\bname:\s*['"]([a-z0-9_]+)['"]/g)) names.add(m[1]);
      // 写法 2：先存常量再传 —— `const NAME = 'x'; addTool({ name: NAME, … })`
      // 注意这里不能要求后面跟着 `level:`：不少插件（tool-catalog）写的是 `name: SELF,` 换行再接 description
      for (const m of src.matchAll(/addTool\([\s\S]{0,300}?\bname:\s*([A-Za-z_$][\w$]*)\s*,/g)) {
        const varName = m[1];
        const lit = new RegExp(`(?:const|let|var)\\s+${varName}\\s*=\\s*['"]([a-z0-9_]+)['"]`).exec(src);
        if (lit) names.add(lit[1]);
      }
      // 写法 3：同族注册器 —— 先找到那个「把 name 直通给 addTool」的包装，再收它的调用点
      for (const m of src.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*\(\s*name\b[^)]*\)\s*=>\s*api\.addTool\(/g)) {
        const wrapper = m[1];
        const callRe = new RegExp(`\\b${wrapper}\\(\\s*['"]([a-z0-9_]+)['"]`, 'g');
        for (const c of src.matchAll(callRe)) names.add(c[1]);
      }
    }
  }
  return names;
}

/** ROUTES 里的 need 名字 → 出现在哪一行 */
function routerNeeds() {
  const src = fs.readFileSync(ROUTER, 'utf8');
  const out = [];
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    const m = /need:\s*\[([^\]]*)\]/.exec(line);
    if (!m) return;
    const names = [...m[1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]);
    if (names.length) out.push({ line: i + 1, names });
  });
  return out;
}

/*
 * **插件默认要扫**。第一版把扫插件做成 `--tools` 可选项，于是直接
 * `node scripts/check-router-needs.js`（不带参数，比如被一揽子跑自检的脚本叫到）时
 * 插件工具一个都不在场，27 行真路由被当成"名字拼错" —— 假阳性比漏报更糟，
 * 它会训练人忽略这个检查器的输出。
 * 现在反过来：默认扫，`--no-tools` 才是"只看核心工具"的那个快模式。
 */
const withPlugins = !process.argv.includes('--no-tools');
const core = coreToolNames();
const plugin = withPlugins ? pluginToolNames() : new Set();
const all = new Set([...core, ...plugin]);
const rows = routerNeeds();

let bad = 0;
for (const row of rows) {
  const missing = row.names.filter((n) => !all.has(n));
  if (!missing.length) continue;
  bad += 1;
  // 顺手给个"最像的那个"，拼错一个字母时最有用
  const guess = missing
    .map((n) => {
      const near = [...all].filter((x) => x.startsWith(n.slice(0, 4)) || n.startsWith(x.slice(0, 4)));
      return near.length ? `${n}（像 ${near.slice(0, 3).join(' / ')}）` : n;
    })
    .join('、');
  console.log(`✗ tool-router.ts:${row.line}  need 里这些名字对不上任何工具：${guess}`);
}

console.log('');
console.log(`核了 ${rows.length} 行路由表 / ${core.size} 个核心工具名${withPlugins ? ` + ${plugin.size} 个插件工具名` : '（**插件没扫**：--no-tools 模式只能验核心工具，插件工具会被误报成拼错）'}`);

/*
 * `--no-tools` 是排查用的快模式，它**必然**报一堆假阳性（插件工具全都不在场）。
 * 那种结果不许被当成失败、也不许被当成通过 —— 它会同时骗过 CI 和人眼。
 * 所以这一档不设退出码，但在输出里说清楚：只能当"看一眼前几条"用。
 */
if (!withPlugins) {
  console.log('（--no-tools：以上缺失基本是"插件没扫"造成的假阳性，**不能当结论**。要真判就重跑不带参数。）');
  process.exitCode = 0;
} else if (bad) {
  console.log(`${bad} 行里有拼错的名字 —— 那一整行**永远不会出现，而且不报错**。`);
  process.exitCode = 1;
} else {
  console.log('✓ 所有 need 名字都对得上 —— 没有静默失效的路由行。');
}
