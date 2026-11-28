#!/usr/bin/env node
/*
 * 外链交给系统浏览器失败时的那条提示 —— 自检。
 *
 *   node scripts/test-open-external.js
 *
 * ── 为什么要这份测试 ────────────────────────────────────────────────
 *
 * 这层逻辑**静默生效**：成功时要一个字都不冒（每成功一次弹提示就是骚扰），
 * 失败时要只给那一扇窗一条提示（广播出去会让人莫名其妙）。这两侧都是
 * "改一行判据、行为就反了，而且没有任何人会立刻发现"的那种 —— 只能靠断言钉住。
 *
 * ── 判据从源码现取，不照抄 ──────────────────────────────────────────
 *
 * 跟 `test-shell-trap.js` 同一个路子：把 `windows.ts` 里的 `openExternalSafe` /
 * `harden` / `isOwnUrl` **原文**切出来，用 TypeScript 转成 JS（仓库里本来就有
 * typescript，不用另造一套剥类型的正则），在 `vm` 沙箱里给替身后真跑一遍。
 * 抄一份实现来测，测的只是"我抄的那份对不对"，源码改歪了它照样绿。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert');
const ts = require('typescript');

const SRC_FILE = path.join(__dirname, '..', 'src', 'main', 'windows.ts');
const SRC = fs.readFileSync(SRC_FILE, 'utf8');

/**
 * 从源码里切出一个函数的完整定义（从 `function name(` 到配对的收尾大括号）。
 * 切不出来就**报错**，不静默跳过 —— 静默跳过等于这条测试消失。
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

/** 取一行顶层 const 声明（OWN_DIR 这种） */
function sliceLine(src, prefix) {
  const at = src.indexOf(prefix);
  if (at < 0) throw new Error(`源码里找不到 ${prefix} —— 判据搬家了，更新这份测试`);
  const end = src.indexOf('\n', at);
  return src.slice(at, end < 0 ? src.length : end);
}

function toJs(code) {
  return ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: false,
  }).outputText;
}

const RENDERER = 'D:\\fixture\\dist\\renderer\\index.html';

/**
 * 造一套沙箱：真实的那三个函数 + 一个窗口替身 + 一个 shell 替身。
 *
 * `fail` 控制 openExternal 成功还是失败；窗口与 webContents 的 isDestroyed 也可控 ——
 * "点完链接立刻关面板"这条路径只有它掉下来才测得出来。
 */
function makeEnv({ fail = false, winDestroyed = false, wcDestroyed = false } = {}) {
  const code = [
    sliceLine(SRC, 'const OWN_DIR ='),
    sliceFunction(SRC, 'isOwnUrl'),
    sliceFunction(SRC, 'openExternalSafe'),
    sliceFunction(SRC, 'harden'),
  ].join('\n\n');

  const sent = [];
  const opened = [];
  const handlers = {};
  const win = {
    isDestroyed: () => winDestroyed || env.flag.winDestroyed,
    webContents: {
      isDestroyed: () => wcDestroyed || env.flag.wcDestroyed,
      send: (channel, payload) => sent.push({ channel, payload }),
      setWindowOpenHandler: (fn) => { handlers.open = fn; },
      on: (ev, fn) => { handlers[ev] = fn; },
      getURL: () => env.now,
    },
  };

  const env = {
    flag: { winDestroyed, wcDestroyed },
    now: 'file:///D:/fixture/dist/renderer/index.html',
    sent,
    opened,
    handlers,
    win,
    open(httpsUrl) {
      // 把两条路径各走一遍：target=_blank 那条、以及页面自己导航那条
      if (handlers.open) handlers.open({ url: httpsUrl });
      const e = { prevented: false, preventDefault() { this.prevented = true; } };
      handlers['will-navigate']?.(e, httpsUrl);
      return e;
    },
  };

  const sandbox = {
    path,
    RENDERER,
    DEV_URL: undefined,
    console: { log() {}, warn() {}, error() {} },
    noteRecent: () => {},
    shell: {
      openExternal: (url) => {
        opened.push(url);
        return fail ? Promise.reject(new Error('boom')) : Promise.resolve();
      },
    },
  };
  env.sandbox = sandbox;

  const shim = `${toJs(code)}
globalThis.__fn = { isOwnUrl, openExternalSafe, harden };`;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(shim, ctx);
  env.fn = vm.runInContext('__fn', ctx);
  /*
   * harden 只在建窗口时调一次：这里当场调，替身把两个 handler 收下来。
   * **必须在同一个 ctx 里调** —— 换个 context 就等于换了一份全局，`__fn` 在那儿不存在，
   * harden 一次都不会跑，后面所有断言就都成了"什么都没发生"（绿得毫无意义）。
   */
  sandbox.__win = win;
  vm.runInContext('__fn.harden(__win)', ctx);
  return env;
}

/** catch 是异步的：等它落地 */
const flush = () => new Promise((r) => setTimeout(r, 5));

/* ── ① 成功：交给系统浏览器，但一个字都不提示 ─────────────────────────── */
test('成功 → openExternal 收到链接，界面一条提示都没有', async () => {
  const env = makeEnv();
  env.fn.openExternalSafe(env.win, 'https://example.com/a');
  await flush();
  assert.deepEqual(env.opened, ['https://example.com/a'], '没有交给系统浏览器');
  assert.equal(env.sent.length, 0, '成功时不该弹提示（弹一次就是骚扰）');
});

/* ── ② 失败：两条调用路径各出现一次可读提示 ─────────────────────────── */
test('失败（两条路径）→ 各一条提示，且带着 URL', async () => {
  const env = makeEnv({ fail: true });

  // 路径一：setWindowOpenHandler（markdown 外链 / target=_blank）
  const deny = env.handlers.open({ url: 'https://example.com/blank' });
  assert.deepEqual(deny, { action: 'deny' }, 'setWindowOpenHandler 必须仍然 deny');
  await flush();
  assert.equal(env.sent.length, 1, '第一条路径没有提示');
  assert.equal(env.sent[0].channel, 'ui:externalFailed');
  assert.equal(env.sent[0].payload.url, 'https://example.com/blank');

  // 路径二：will-navigate（界面被导走那条）
  const e = { prevented: false, preventDefault() { this.prevented = true; } };
  env.handlers['will-navigate'](e, 'https://example.com/nav');
  await flush();
  assert.equal(e.prevented, true, 'must preventDefault：界面不能跳走');
  assert.equal(env.sent.length, 2, '第二条路径没有提示（或者多发了一条）');
  assert.equal(env.sent[1].payload.url, 'https://example.com/nav');

  // 成功路径绝不能混进来
  assert.deepEqual(env.opened, ['https://example.com/blank', 'https://example.com/nav']);
});

/* ── ③ 剪贴板只在手动点击时写 ─────────────────────────────────────────── */
test('主进程不碰剪贴板', () => {
  assert.ok(!/clipboard/i.test(SRC), 'windows.ts 整个文件都不该碰剪贴板');
});

function externalNotice({ write } = {}) {
  const renderer = path.join(__dirname, '..', 'src', 'renderer');
  const writes = [];
  const slots = [];
  let slot, listener, cleanup, tree;
  const navigator = write ? { clipboard: { writeText(text) { writes.push(text); return write(text); } } } : {};
  const compile = (relative, imports) => {
    const filename = path.join(renderer, relative);
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
    });
    const exports = {};
    vm.runInNewContext(outputText, { exports, navigator, require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected component import: ' + name);
      return imports[name];
    } }, { filename });
    return exports;
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useEffect(effect) { cleanup ??= effect(); },
    useRef(current) { return slots[slot++] ??= { current }; },
    useState(init) {
      const entry = slots[slot++] ??= { value: init };
      return [entry.value, update => { entry.value = typeof update === 'function' ? update(entry.value) : update; }];
    },
  };
  const clipboard = compile('ui/clipboard.ts', {});
  const { ExternalLinkNotice } = compile('ui/external-link-notice.tsx', {
    react, './clipboard': clipboard, '../core/i18n': { t: text => text },
    '../core/api': { api: { ui: { onExternalFailed(onFailed) {
      listener = onFailed;
      return () => { listener = undefined; };
    } } } },
  });
  const render = () => { slot = 0; tree = ExternalLinkNotice(); };
  const button = label => tree?.children.find(node => node?.type === 'button'
    && (node.props['aria-label'] === label || node.children.includes(label)));
  render();
  return {
    button, writes,
    notify(url) { listener({ url }); render(); },
    click(label) { const action = button(label); assert.ok(action, 'expected action: ' + label); action.props.onClick(); render(); },
    async flush() { await flush(); render(); },
  };
}

test('external link copy is explicit, writes the full URL and shows failure until a confirmed retry', async () => {
  const url = 'https://example.invalid/path/' + 'a'.repeat(80) + '?test=fixture';
  const unsupported = externalNotice();
  unsupported.notify(url);
  unsupported.click('复制链接');
  await unsupported.flush();
  assert.ok(unsupported.button('复制失败，可重试'));

  let attempt = 0;
  const view = externalNotice({ write: async () => { if (++attempt === 1) throw Error('denied'); } });
  view.notify(url);
  assert.deepEqual(view.writes, []);
  view.click('复制链接');
  await view.flush();
  assert.ok(view.button('复制失败，可重试'));
  view.click('复制失败，可重试');
  await view.flush();
  assert.ok(view.button('已复制'));
  assert.deepEqual(view.writes, [url, url]);
});

test('late link copy outcomes cannot mark a new notice, including the same URL after dismissal', async () => {
  const pending = [];
  const view = externalNotice({ write: () => new Promise(resolve => pending.push(resolve)) });
  const one = 'https://example.invalid/one';
  const two = 'https://example.invalid/two';
  view.notify(one);
  view.click('复制链接');
  view.notify(two);
  pending[0]();
  await view.flush();
  assert.ok(view.button('复制链接'));

  view.click('复制链接');
  view.click('关闭提示');
  view.notify(two);
  pending[1]();
  await view.flush();
  assert.ok(view.button('复制链接'));
  assert.deepEqual(view.writes, [one, two]);
});

/* ── ④ 同页目录锚点仍然放行（长文里的 TOC 靠它） ────────────────────── */
test('同页锚点放行、不交给浏览器', () => {
  const env = makeEnv();
  env.now = 'file:///D:/fixture/dist/renderer/index.html#intro';
  const e = { prevented: false, preventDefault() { this.prevented = true; } };
  env.handlers['will-navigate'](e, 'file:///D:/fixture/dist/renderer/index.html#chapter-2');
  assert.equal(e.prevented, false, '同页锚点被挡了 —— 长文目录会跳不动');
  assert.deepEqual(env.opened, []);
});

/* ── ⑤ 非 http(s) 一律不交给系统浏览器 ─────────────────────────────── */
test('非 http(s)（file: / javascript: / 自定义协议）都不交给系统浏览器、也不提示', async () => {
  const env = makeEnv({ fail: true });
  for (const bad of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'mailto:a@b.c', 'vscode://x']) {
    env.fn.openExternalSafe(env.win, bad);
    const e = { prevented: false, preventDefault() { this.prevented = true; } };
    env.handlers['will-navigate'](e, bad);
    env.handlers.open({ url: bad });
    assert.equal(e.prevented, true, `${bad} 竟然被放行了`);
  }
  await flush();
  assert.deepEqual(env.opened, [], '非 http(s) 必须一个都不交给系统');
  assert.equal(env.sent.length, 0);
});

/* ── ⑥ 窗口已关 → 静默收尾，绝不广播 ─────────────────────────────── */
test('触发它的窗口已经销毁 → 静默收尾（不 send、也不退化成广播）', () => {
  for (const which of ['win', 'wc']) {
    const env = makeEnv({ fail: true });
    // 先把窗口拆掉，再让那次失败的 reject 落地 —— 正是"点完链接立刻关面板"的时序
    env.fn.openExternalSafe(env.win, 'https://example.com/x');
    env.flag[which === 'win' ? 'winDestroyed' : 'wcDestroyed'] = true;
    return flush().then(() => {
      assert.equal(env.sent.length, 0, `${which} 已销毁还往它发消息（会变成向别处广播）`);
    });
  }
});

/* ── ⑦ 只发给自己那一扇窗 ────────────────────────────────────────── */
test('两个窗口：谁的链接失败就只提示谁', async () => {
  const a = makeEnv({ fail: true });
  const b = makeEnv({ fail: true });
  a.fn.openExternalSafe(a.win, 'https://a.example.com');
  await flush();
  assert.equal(a.sent.length, 1);
  assert.equal(b.sent.length, 0, '另一扇窗也跟着弹了 —— 那正是广播的坏处');
  assert.equal(a.sent.filter((s) => s.channel === 'ui:externalFailed').length, 1);
});

/* ── ⑧ 日志里不许出现链接（URL 常带 token / 查询参数） ───────────── */
test('失败日志只记一句不含链接的话', () => {
  const impl = SRC.slice(
    SRC.indexOf('function openExternalSafe('),
    SRC.indexOf('function harden(win:'),
  );
      const warnLine = impl.split('\n').find((l) => l.includes('console.warn'));
  assert.ok(warnLine, '失败时得留一句日志，不然这种事没人查得出来');
  assert.ok(!/url/i.test(warnLine), '日志里带了 url —— 会连 token 一起落盘');
});
