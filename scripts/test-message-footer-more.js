#!/usr/bin/env node
/*
 * 回复脚注里的「本轮文件改动」—— 「+ N 个文件」那一枚现在是**带展开状态的按钮**。
 *
 *   node scripts/test-message-footer-more.js
 *
 * ── 它盯的是哪一种错 ───────────────────────────────────────────────────
 * 以前脚注只给前四个文件渲染可打开按钮，余项是一行静态文字「+ 12 个文件」：
 * 人知道还改了 12 个，但一个都查不到路径、打不开、也右键不了。
 * 现在那一行是按钮：点开就把余下的文件列出来，每个都能像前四个一样打开、也有右键菜单。
 *
 * ── 验什么（对应建议本体的六条）────────────────────────────────────────
 *   1. 0 / 4 个文件 → **不出现**展开按钮（别给四个以下的回复多长一个控件）；
 *   2. 5 / 20 个文件 → 出现按钮，默认折叠、aria-expanded="false"、展开区不在 DOM 里；
 *   3. 展开后每一条**真的打开的是它自己**（靠 api.panel.patch 的载荷认，不靠肉眼）；
 *   4. 同名不同目录的条目显示最短可区分的父路径（`a/util.ts` / `b/util.ts`）；
 *   5. 展开区自己滚（max-height 生效、scrollHeight > clientHeight），不推走下面的内容；
 *   6. 折回后焦点回到那枚按钮；按钮是真 <button>（Tab 到得了，回车/空格按得动）。
 *
 * 手法与既有渲染层验收一致：esbuild 现编译**真 MessageFooter**（连真 CSS），
 * 离屏 Electron 跑真 DOM，只把 window.ensoul 那一层换成记录型替身。
 *
 * ⚠️ 诚实边界：Electron 里合成的 KeyboardEvent **不会**触发按钮的默认激活，
 * 所以"回车按得动"这件事验的是"它是个原生可聚焦的 button + Escape 这条路自己接了"，
 * 不是真的按了回车。真机清单见交付回执。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron',
);
const BOX = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-msgfoot-'));

/* ── 页面里那一层替身：把"打开了哪个文件"记成 api.panel.patch 的载荷 ── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__page = { patches: [], errors: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));
  const ws = { workspace: 'fixture', panels: { p1: { id: 'p1', kind: 'chat', title: '对话', chat: [] } } };
  const noop = () => () => {};
  window.ensoul = {
    fs: {
      root: async () => 'WS',
      resolve: async (rel) => ({ path: 'WS/' + String(rel).replace(/^\\.\\//, '') }),
      read: async () => '',
      write: async () => {},
      list: async () => [],
    },
    workspace: { get: async () => ws, onState: noop, pick: async () => null, self: async () => ({ dir: '', workspace: 'fixture' }) },
    chat: { onMessage: noop, rate: async () => ({ ok: true }) },
    panel: {
      patch: async (id, payload) => { window.__page.patches.push({ id: String(id), payload }); return true; },
      body: async () => null,
      activate: async () => true,
      openFile: async () => true,
    },
    shell: {
      open: async () => '', openWith: async () => '', reveal: async () => '',
      saveCopy: async () => ({ ok: true }), copyImage: async () => ({ ok: true }),
    },
    components: { declare: async () => ({ ok: true }) },
    ui: { onLang: noop, getLang: async () => 'zh', setLang: async () => true },
    zoom: { getFactor: () => 1, setFactor: () => {} },
  };
})();
`;

const cssFiles = ['base.css', 'providers.css', 'chat.css', 'skills.css'].map((name) =>
  path.join(ROOT, 'src/renderer/ui/styles', name).replace(/\\/g, '/'),
);
const FOOTER = path.join(ROOT, 'src/renderer/panel/chat/MessageFooter.tsx').replace(/\\/g, '/');
const MENU = path.join(ROOT, 'src/renderer/ui/artifact-menu.tsx').replace(/\\/g, '/');
const WSP = path.join(ROOT, 'src/renderer/core/useWorkspace.ts').replace(/\\/g, '/');

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
${cssFiles.map((p) => `import ${JSON.stringify(p)};`).join('\n')}
import { MessageFooter } from ${JSON.stringify(FOOTER)};
import { ArtifactMenuHost } from ${JSON.stringify(MENU)};
import { workspaceNow } from ${JSON.stringify(WSP)};

/*
 * 预热工作区快照：openPath → openInSide 要靠 workspaceNow() 认出"这块面板能就地开一栏"。
 * 不预热的话第一下点下去 cache 还是 null，会退到"新开一块查看器面板"那条老路 ——
 * 那是另一条路，本单要验的是脚注里的按钮走的是**既有那条查看入口**。
 */
window.__prime = async () => {
  workspaceNow();
  for (let i = 0; i < 20 && !workspaceNow(); i += 1) await new Promise((r) => setTimeout(r, 20));
  return Boolean(workspaceNow());
};

let root = null;
function mount(files) {
  const host = document.getElementById('root');
  if (!root) root = createRoot(host);
  const stats = { files, total: 1200, tokensIn: 900, tokensOut: 300, ms: 1000, at: Date.now(), rating: null };
  root.render(
    React.createElement('div', { style: { width: 520, padding: 12 } },
      React.createElement(MessageFooter, {
        panel: { id: 'p1', kind: 'chat' },
        id: 'm1',
        stats,
        content: 'hi',
      }),
      React.createElement(ArtifactMenuHost),
    ),
  );
}
window.__mount = mount;
window.__ready = true;
`;

/* ── Electron 主进程：把六条真的走一遍 ──────────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-msgfoot-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  const STATE = `(() => {
    const more = document.querySelector('.foot-more');
    const list = document.querySelector('.foot-more-list');
    const headBtns = [...document.querySelectorAll('.foot-files > .foot-file')];
    const listBtns = list ? [...list.querySelectorAll('button')] : [];
    const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom) }; };
    return {
      headTexts: headBtns.map((b) => b.textContent.trim()),
      hasMore: Boolean(more),
      moreText: more ? more.textContent.replace(/[\u25b8\u25be]/g, '').trim() : null,
      moreTag: more ? more.tagName : null,
      moreTabIndex: more ? more.tabIndex : null,
      expanded: more ? more.getAttribute('aria-expanded') : null,
      controls: more ? more.getAttribute('aria-controls') : null,
      controlsExists: more ? Boolean(document.getElementById(more.getAttribute('aria-controls') || '')) : false,
      listShown: Boolean(list),
      listTexts: listBtns.map((b) => b.textContent.trim()),
      listTitles: listBtns.map((b) => b.getAttribute('title')),
      focusOnMore: more ? document.activeElement === more : false,
      listScroll: list ? { sh: list.scrollHeight, ch: list.clientHeight, overflowY: getComputedStyle(list).overflowY, maxH: getComputedStyle(list).maxHeight } : null,
      footFilesBottom: box(document.querySelector('.foot-files')),
      footBarBottom: box(document.querySelector('.foot-bar')),
      patches: window.__page.patches.slice(),
      errors: window.__page.errors.slice(),
    };
  })()`;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 620, height: 900, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, level, message) => {
      if (level === 3) console.log('[renderer:error] ' + message);
    });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = (script) => win.webContents.executeJavaScript(script);
    for (let i = 0; i < 60; i += 1) {
      if (await x('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await x('Boolean(window.__ready)'), true, 'MessageFooter 挂上了');
    assert.equal(await x('window.__prime()'), true, '工作区快照必须预热：否则点文件会退到"新开面板"那条老路');

    const state = () => x(STATE);
    const waitState = async (label, fn, ms = 4000) => {
      const end = Date.now() + ms;
      let last = null;
      while (Date.now() < end) {
        last = await state();
        if (fn(last)) return last;
        await delay(40);
      }
      throw new Error('等不到：' + label + ' —— 现状 ' + JSON.stringify(last));
    };
    const mount = async (files) => {
      await x(`window.__page.patches.length = 0; window.__mount(${JSON.stringify(files)})`);
      await delay(120);
      return state();
    };
    const clickMore = () => x(`(() => {
      const btn = document.querySelector('.foot-more');
      if (!btn) throw new Error('没有展开按钮');
      btn.focus();
      btn.click();
    })()`);
    const clickListItem = (index) => x(`(() => {
      const btns = [...document.querySelectorAll('.foot-more-list button')];
      const btn = btns[${index}];
      if (!btn) throw new Error('没有第 ${index} 条');
      btn.click();
    })()`);
    const contextListItem = (index) => x(`(() => {
      const btns = [...document.querySelectorAll('.foot-more-list button')];
      const btn = btns[${index}];
      if (!btn) throw new Error('没有第 ${index} 条');
      const box = btn.getBoundingClientRect();
      btn.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: box.left + 4, clientY: box.top + 4,
      }));
    })()`);
    const menuTitle = () => x(`(document.querySelector('.art-menu-title') || {}).textContent || null`);

    const report = { steps: [] };
    const step = async (name, fn) => {
      const value = await fn();
      report.steps.push({ name, value });
      console.log('· ' + name + ' → ' + JSON.stringify(value));
      return value;
    };

    const F4 = ['src/a.ts', 'src/b.ts', 'docs/readme.md', 'out/shot.png'];
    const F5 = [...F4, 'src/extra.ts'];
    /*
     * 20 个：第 5、6 条故意同名叫 util.ts（不同目录）——
     * 一条要验"展开后每条真打开的是它自己"，一条要验"同名能区分"。
     */
    const F20 = [
      ...F4,
      'a/util.ts',
      'b/util.ts',
      'src/p01.ts', 'src/p02.ts', 'src/p03.ts', 'src/p04.ts', 'src/p05.ts',
      'src/p06.ts', 'src/p07.ts', 'src/p08.ts', 'src/p09.ts', 'src/p10.ts',
      'src/p11.ts', 'src/p12.ts', 'src/p13.ts', 'src/p14.ts',
    ];

    await step('0 个文件：脚注那一块整个不出现', async () => {
      const s = await mount([]);
      assert.equal(s.hasMore, false, '0 个文件不该有展开按钮');
      assert.deepEqual(s.headTexts, []);
      assert.equal(s.listShown, false);
      return { hasMore: s.hasMore, head: s.headTexts.length };
    });

    await step('4 个文件：四个按钮、没有展开按钮', async () => {
      const s = await mount(F4);
      assert.equal(s.headTexts.length, 4);
      assert.equal(s.hasMore, false, '正好四个也不该出现展开按钮');
      return { head: s.headTexts };
    });

    await step('5 个文件：出现按钮、默认折叠', async () => {
      const s = await mount(F5);
      assert.equal(s.headTexts.length, 4);
      assert.equal(s.hasMore, true);
      assert.equal(s.moreText, '+ 1 个文件');
      assert.equal(s.expanded, 'false', '默认必须折叠');
      assert.equal(s.listShown, false);
      assert.equal(s.moreTag, 'BUTTON', '必须是真的 <button>（Tab 到得了）');
      assert.equal(s.moreTabIndex, 0);
      return { moreText: s.moreText, expanded: s.expanded, tag: s.moreTag };
    });

    await step('20 个文件：展开后列出余下 16 条，每条能打开它自己', async () => {
      const before = await mount(F20);
      assert.equal(before.moreText, '+ 16 个文件');
      assert.equal(before.expanded, 'false');
      await clickMore();
      const s = await waitState('展开', (v) => v.listShown);
      assert.equal(s.expanded, 'true');
      assert.equal(s.listTexts.length, 16);
      assert.equal(s.controlsExists, true, 'aria-controls 指向的展开区必须真的在 DOM 里');

      // 每一条都点一遍：打开的必须是它自己（认 api.panel.patch 的载荷）
      for (let i = 0; i < 16; i += 1) {
        const rel = F20[4 + i];
        await clickListItem(i);
        await delay(60);
        const st = await state();
        const last = st.patches[st.patches.length - 1];
        assert.ok(last, '第 ' + i + ' 条点了没有任何打开请求');
        const abs = 'ws/' + rel;
        const payload = JSON.stringify(last.payload);
        assert.ok(
          payload.includes('file:' + abs.toLowerCase()) || payload.includes(abs),
          '第 ' + i + ' 条打开的路径不对：期望 ' + abs + '，实际 ' + payload.slice(0, 200),
        );
        // 不重名的那些仍只显示文件名；重名的才拉长成 `a/util.ts` —— 见 shortestLabels
        assert.ok(
          s.listTexts[i] === rel.split('/').pop() || s.listTexts[i].endsWith('/' + rel.split('/').pop()),
          '第 ' + i + ' 条显示 ' + s.listTexts[i] + ' 与 ' + rel + ' 对不上',
        );
      }
      return { listed: s.listTexts.length, opened: 16, first: s.listTexts[0], last: s.listTexts[15] };
    });

    await step('同名不同目录：显示最短可区分的父路径', async () => {
      const s = await state();
      assert.equal(s.listTexts[0], 'a/util.ts');
      assert.equal(s.listTexts[1], 'b/util.ts');
      const collide = s.listTexts.filter((t) => t.endsWith('util.ts'));
      assert.equal(collide.length, 2, '两条 util.ts 都在');
      assert.notEqual(collide[0], collide[1], '两条 util.ts 显示得必须不一样');
      return { labels: collide };
    });

    await step('展开区独立滚动，不把下面的用量条推走', async () => {
      const s = await state();
      assert.equal(s.listScroll.overflowY, 'auto');
      assert.notEqual(s.listScroll.maxH, 'none');
      assert.ok(s.listScroll.ch <= 200, '展开区高度必须封顶，实际 ' + s.listScroll.ch);
      assert.ok(s.listScroll.sh > s.listScroll.ch, '16 条装不下，必须自己滚');
      assert.ok(
        s.footBarBottom.bottom <= 900,
        '用量条不能被推到窗口外面：' + JSON.stringify(s.footBarBottom),
      );
      return s.listScroll;
    });

    await step('右键展开区里的条目：走的是既有产物菜单', async () => {
      await contextListItem(2);
      await delay(120);
      const title = await menuTitle();
      assert.equal(title, 'p01.ts', '右键第 3 条应出它的产物菜单，实际 ' + String(title));
      await x(`document.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))`);
      await delay(60);
      return { title };
    });

    await step('折回：焦点留在这枚按钮上、展开区收起', async () => {
      await clickMore();
      await delay(120);
      const s = await waitState('折回', (v) => v.listShown === false);
      assert.equal(s.expanded, 'false');
      assert.equal(s.focusOnMore, true, '折回之后焦点必须还在按钮上');
      return { expanded: s.expanded, focusOnMore: s.focusOnMore, moreText: s.moreText };
    });

    await step('键盘：真 button + Escape 自己收（不靠鼠标）', async () => {
      await clickMore();
      await delay(120);
      const s = await waitState('再展开', (v) => v.listShown);
      assert.equal(s.moreTag, 'BUTTON');
      assert.equal(s.moreTabIndex, 0);
      await x(`(() => {
        const btn = document.querySelector('.foot-more');
        btn.focus();
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      })()`);
      const after = await waitState('Escape 收起', (v) => v.listShown === false);
      assert.equal(after.expanded, 'false');
      assert.equal(after.focusOnMore, true);
      return { tag: s.moreTag, tabIndex: s.moreTabIndex, escaped: true, focusOnMore: after.focusOnMore };
    });

    const final = await state();
    assert.deepEqual(final.errors, [], '全过程不该有未捕获错误：' + JSON.stringify(final.errors));
    report.ok = true;
    fs.writeFileSync(resultFile, JSON.stringify(report, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 60000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root")?.innerHTML?.slice(0, 1200), errors: window.__page?.errors })').catch(() => null)
      : null;
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
    console.error(error.stack || String(error));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

async function main() {
  assert.ok(fs.existsSync(ELECTRON), '隔离的 Electron 运行时必须在（node scripts/ensure-electron.js）');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: ROOT, sourcefile: 'msgfoot-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(BOX, 'bundle.js'), loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(BOX, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(BOX, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <style>html,body{margin:0;height:100%;background:#12151a;}</style>
    <link rel="stylesheet" href="bundle.css">
    </head><body><div id="root"></div>
    <script>${mock}</script><script src="bundle.js"></script></body></html>`);

  const env = { ...process.env };
  for (const [key, folder] of Object.entries({
    APPDATA: 'appdata',
    LOCALAPPDATA: 'localappdata',
    USERPROFILE: 'home',
    XDG_CONFIG_HOME: 'config',
    ENSOUL_WORKSPACE: 'workspace',
  })) {
    env[key] = path.join(BOX, folder);
    fs.mkdirSync(env[key], { recursive: true });
  }
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(ELECTRON, [path.join(BOX, 'main.cjs')], { cwd: BOX, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(BOX, 'result.json'))
    ? JSON.parse(fs.readFileSync(path.join(BOX, 'result.json'), 'utf8'))
    : null;
  console.log(output);
  if (!report || !report.ok || exitCode !== 0) throw new Error(JSON.stringify({ box: BOX, exitCode, report }, null, 2));
  console.log(JSON.stringify({ ok: true, artifactDirectory: BOX, steps: report.steps.map((s) => s.name) }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
