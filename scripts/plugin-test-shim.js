#!/usr/bin/env node
/*
 * 插件测试的公共垫片。它负责两件事，都只在**测试环境**里复刻宿主（src/main/plugins.ts）那一手：
 *
 *   1. installPluginGlobals() —— 把 `t` 铺到 globalThis（插件文件顶层就会用它）
 *   2. pluginApiStub()       —— 给出 setup(api) 用的那份 api 桩
 *
 *   const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');
 *   installPluginGlobals();
 *   const api = pluginApiStub({ workspace });
 *   plugin.setup(api);
 *   api.tools.get('fixture_tool')   // 插件注册进来的处理器
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────
 *
 * 插件是普通 CJS，文件顶层就写着 `const NOTE_PREFIX = t('【来自便利贴】');`
 * （见 plugins/notes/index.js:63）。真正的宿主在加载插件之前会先做
 * `globalThis.t = i18n.t`（src/main/lang.ts:71 的 installForPlugins，
 * plugins.ts 也会在 preparePluginStorage 里补一次）。
 *
 * 而 `node scripts/test-notes.js` 直接 require 插件 —— 宿主那一手没发生过，
 * 于是顶层那句 `t(...)` 当场 `ReferenceError: t is not defined`。
 * 这不是插件坏了，也不是测试断言错了，是**测试缺了宿主该做的事**。
 *
 * 修法刻意选"给测试补垫片"而不是"改插件加兜底"：
 *   · 每个插件自己写 `typeof t === 'function' ? t : (s) => s` 会抄几十遍；
 *   · 兜底写多了，真出事时反而看不出宿主没装 i18n。
 * 宿主那一条路保持不变（那是唯一真源），这里只在**测试环境**里复刻它。
 *
 * 宿主用 `runtimePath(rel, pluginWorkspace)` 解析 `api.dataPath(rel)`。
 * 此处用隔离的测试目录提供同一接口，插件可以按自己的存储声明读写文件。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * 把 i18n 铺进 globalThis。返回状态，方便测试自己断言。
 *
 * 刻意**不加载** src/main/lang.ts：那是 TS + 依赖 electron 的模块链，
 * 在纯 node 下 require 不动。这里复刻的是**行为契约**（`t(zh, vars)` 返回字符串），
 * 不是那一份实现 —— 测试要验的是插件逻辑，不是翻译内容。
 */
function installPluginGlobals(opts = {}) {
  if (typeof globalThis.t !== 'function') {
    /**
     * 与真 i18n 的 `t(zh, vars)` 同形：没有 vars 时原样返回，
     * 有 vars 时替换 `{name}` 占位符。中文环境下真实现也是这么干的
     * （见 src/shared/i18n.ts 的 t()）。
     */
    globalThis.t = (zh, vars) => {
      let out = String(zh);
      if (vars && typeof vars === 'object') {
        for (const k of Object.keys(vars)) out = out.split(`{${k}}`).join(String(vars[k]));
      }
      return out;
    };
  }
  if (!globalThis.__ensoulI18n) {
    globalThis.__ensoulI18n = {
      t: globalThis.t,
      getLang: () => opts.lang || 'zh',
      onLang: () => () => {},
    };
  }
  return { t: globalThis.t, i18n: globalThis.__ensoulI18n };
}

/**
 * 跟宿主的 logicalRuntimePath（src/main/storage.ts:29）同一把尺子：
 * 只收 `.ensoul/...` 这种逻辑路径，绝对路径、`..`、盘符一律拒。
 * 测试里照抄这份校验，是为了让插件写错路径当场炸，而不是悄悄落到别处。
 */
function logicalRuntimePath(rel) {
  const value = String(rel || '').replace(/\\/g, '/');
  const parts = value.split('/').filter(part => part !== '' && part !== '.');
  if (path.isAbsolute(value) || /^[a-z]:/i.test(value) || value.startsWith('/')
    || parts.some(part => part === '..' || part.includes(':') || part.includes('\0')) || parts[0] !== '.ensoul') {
    throw new Error(`无效的应用数据路径：${rel}`);
  }
  return parts.join('/');
}

/** 桩懒建的临时基准目录（测试不给 workspace / dataRoot 时用）—— 退出时统一收尾 */
const fallbackRoots = new Set();
process.once('exit', () => {
  for (const dir of fallbackRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 收尾尽力而为 */ }
  }
  fallbackRoots.clear();
});

/**
 * 一份符合宿主契约的 api 桩。只补插件真要用的那些口子（完整契约见
 * src/main/plugins.ts 的 PluginHost 接口）。
 *
 * 参数：
 *   workspace  宿主交给插件的工作区根（`api.workspace`）。空串 = 没有工作区，
 *              与真宿主"用户没选工作区"同态。
 *   dataRoot   `api.dataPath()` 落在哪个基准目录下。默认 = workspace；
 *              两个都没给时才懒建一个 os.tmpdir() 下的临时目录 —— 测试绝不
 *              去读写机器上已有的数据目录（用户真实的 .ensoul）。
 *   ...overrides  其余任何一项直接覆盖默认实现（比如 `state`、`environments`、
 *              或自定义 `addTool`）。默认实现总是先把记录写进下面那些集合。
 *
 * 返回的 api 上除了宿主契约，还挂着测试专用的观察点（真宿主没有、插件也用不到）：
 *   tools      Map<名字, handler>   —— addTool 注册进来的处理器
 *   toolSpecs  数组 { name, spec, handler }
 *   sections   数组（addSettingsSection 收到的声明）
 *   prompts    数组（addPrompt 收到的函数）
 *   commands   数组 { spec, handler }
 *   logs       数组（log() 说过的每一句）
 *   created / activated / saved —— 对应调用留下的痕迹
 *   cleanup()  删掉自己建的那个临时目录；没建过就什么都不做
 */
function pluginApiStub(overrides = {}) {
  const workspace = typeof overrides.workspace === 'string' ? overrides.workspace : '';
  const slotState = new Map();
  const record = {
    tools: new Map(),
    toolSpecs: [],
    sections: [],
    prompts: [],
    commands: [],
    logs: [],
    created: [],
    activated: [],
    saved: [],
    patched: [],
    beforeTool: [],
    afterTool: [],
    beforeWrite: [],
    reasoning: [],
    summaryNotes: [],
    /** 敲 `@` 能点名的人（插件用 api.addMentions 登记的现算函数） */
    mentions: [],
  };
  let fallbackRoot = '';
  const dataRoot = () => {
    if (typeof overrides.dataRoot === 'string' && overrides.dataRoot) return overrides.dataRoot;
    if (workspace) return workspace;
    if (!fallbackRoot) {
      fallbackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-plugin-api-'));
      fallbackRoots.add(fallbackRoot);
    }
    return fallbackRoot;
  };
  const cleanup = () => {
    if (!fallbackRoot) return;
    fallbackRoots.delete(fallbackRoot);
    try { fs.rmSync(fallbackRoot, { recursive: true, force: true }); } catch { /* 收尾尽力而为 */ }
    fallbackRoot = '';
  };

  const defaults = {
    headless: true,
    t: (text, vars) => {
      let out = String(text);
      if (vars && typeof vars === 'object') for (const k of Object.keys(vars)) out = out.split(`{${k}}`).join(String(vars[k]));
      return out;
    },
    workspace,
    // 宿主 src/main/plugins.ts:2184 —— 项目声明的路径按实例工作区隔离
    dataPath: rel => path.join(dataRoot(), logicalRuntimePath(rel)),
    codeRoot: '',
    // src/main/plugins.ts:1828 —— 环境目录由核心算好交给插件
    environments: {
      directory: () => path.join(dataRoot(), 'env'),
      registerPython: () => {},
    },
    // src/main/plugins.ts:683
    panels: () => [],
    // src/main/plugins.ts:2204 —— 一份插件一份状态
    state: {
      load: fallback => (fallback === undefined ? {} : fallback),
      save: value => { record.saved.push(value); return true; },
    },
    // src/main/plugins.ts:2185 —— 按面板分槽，槽里只进内存
    sessionState: {
      load: (fallback, panelId) => (panelId && slotState.has(panelId) ? slotState.get(panelId) : fallback),
      save: (value, panelId) => { if (!panelId) return false; slotState.set(panelId, value); return true; },
    },
    // src/main/plugins.ts:1912 / 1915 / 2016 / 2032
    addPrompt: fn => record.prompts.push(fn),
    addCommand: (spec, handler) => record.commands.push({ spec, handler }),
    addSettingsSection: spec => record.sections.push(spec),
    /*
     * 工具钩子：PluginsHost 里的 onBeforeTool / onAfterTool / onBeforeWrite /
     * onReasoning（src/main/plugins.ts 的 PluginHost）。
     * 以前这里只给了 addTool，于是任何用到钩子的插件在测试里就
     * `api.onAfterTool is not a function`（dispatch 就用它接工具结果）。
     *
     * 给的是**记下来**而不是空实现：测试若想断言"钩子被挂上了"，能拿得到。
     */
    onBeforeTool: fn => record.beforeTool.push(fn),
    onAfterTool: fn => record.afterTool.push(fn),
    onBeforeWrite: fn => record.beforeWrite.push(fn),
    onReasoning: fn => record.reasoning.push(fn),
    addSummaryNote: fn => record.summaryNotes.push(fn),
    /*
     * `addMentions`（2026-11-22 补）—— 输入框敲 `@` 时那份"能点名的人"。
     * dispatch 与 subagent 在 setup 里都会挂一份，桩里没有就红在
     * `api.addMentions is not a function`。存下来（不是空跑）：测试能断言挂上了。
     */
    addMentions: fn => record.mentions.push(fn),
    addTool: (spec, handler) => {
      record.tools.set(spec?.name, handler);
      record.toolSpecs.push({ name: spec?.name, spec, handler });
    },
    createPanel: partial => {
      const panel = { id: `stub-panel-${record.created.length + 1}`, ...(partial || {}) };
      record.created.push(panel);
      return panel;
    },
    activatePanel: id => { record.activated.push(id); return true; },
    /*
     * `patchPanel` —— 宿主上真实存在的一个口子（src/main/plugins.ts:2158），
     * 插件可以用它更新已经打开的面板。
     * 桩里原来没有它：插件在测试里一路 `typeof api.patchPanel` 兜住、行为对，
     * 但"真推过去了没有"验不到 —— 所以补上，并记进 record.patched。
     */
    patchPanel: (id, patch) => {
      record.patched.push({ id, patch });
      const hit = record.created.find((p) => p.id === id);
      if (hit) Object.assign(hit, patch || {});
      return hit || null;
    },
    log: (...args) => record.logs.push(args),
    refresh: () => {},
    param: (_key, fallback) => fallback,
    setParam: () => {},
    allParams: () => [],
  };

  return { ...defaults, ...record, cleanup, ...overrides };
}

module.exports = { installPluginGlobals, pluginApiStub, logicalRuntimePath };
