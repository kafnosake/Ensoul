const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

/*
 * 会话卡（定时任务卡片）编辑态遇上白板外部更新 —— **真渲染**验收
 *
 *   node scripts/test-sched-cards-merge.js
 *
 * 为什么要真跑一遍：合并判据有单测（test-sched-merge.js），但"草稿还在不在、提示长什么样、
 * 保存按钮是不是被拦下"这三件事只在真 DOM 上才看得出。做法照 test-chat-renderer.js：
 * 起一扇离屏 Electron 窗口，用 esbuild 把 SchedCards 打成一个 bundle 塞进去。
 *
 * 守的是 tk-kp9sc6ir 那条验收（两个入口开同一任务）：
 *   1. 编辑命令时从白板改执行时刻 → 草稿不消失，两处改动都在，卡上标出"哪项已变"；
 *   2. 两处编辑同一字段 → 出冲突提示，保存被拦下，**不自动覆盖**；
 *   3. 没在编辑时照旧跟随外部更新（不许固定成旧值）。
 */

const root = path.resolve(__dirname, '..');
const electronName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
  : process.platform === 'win32' ? 'electron.exe' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronName);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-sched-merge-'));

/** 白板那一条（两个版本只在想改的字段上有差别） */
const NODE = (over) => ({
  id: 'n1',
  panelId: 'renderer-fixture',
  text: '每早八点跑构建',
  hook: {
    when: { type: 'at', every: 3600, at: '08:00', days: [], idle: 10 },
    do: { type: 'cmd', cmds: ['npm run build'], panelId: 'renderer-fixture', text: '', newKind: '', newTitle: '' },
    stop: 'never', times: 1, after: 3600, dieAt: 0, note: '每早八点构建',
  },
  armed: 0, born: 0, runs: 0, enabled: true, faded: false,
  ...(over || {}),
});

const mock = `
(() => {
  window.__fixtureErrors = [];
  window.addEventListener('error', e => window.__fixtureErrors.push(e.message));
  window.addEventListener('unhandledrejection', e => window.__fixtureErrors.push(String(e.reason)));
  /* 白板那份：测试用 __board 换内容，api.fs.read 读的就是它 */
  window.__board = ${JSON.stringify({ at: 0, seq: 0, nodes: [NODE()], fires: [], tombs: [] })};
  window.__cmds = [];
  const listeners = new Set();
  window.ensoul = {
    mode: 'main',
    workspace: { get: async () => ({ panels: {}, models: {}, status: {}, commands: [] }), onState: () => () => {} },
    panel: { patch: async () => true, body: async () => null },
    fs: {
      root: async () => '',
      list: async () => [],
      read: async (file) => {
        if (file === '.ensoul/state/whiteboard.json') return JSON.stringify(window.__board);
        if (file === '.ensoul/state/whiteboard.cmd.json') return JSON.stringify({ seq: 0, cmds: window.__cmds });
        return '';
      },
      readJson: async () => ({ status: 'missing' }),
      write: async (file, content) => {
        if (file === '.ensoul/state/whiteboard.cmd.json') {
          window.__cmdFile = content;
          const o = JSON.parse(content);
          window.__cmds = o.cmds || [];
          return true;
        }
        throw new Error('fixture must not write workspace files');
      },
    },
    tasks: { list: async () => [], onChanged: () => () => {} },
    ui: { onLang: () => () => {}, getLang: async () => 'zh', setLang: async () => true },
    chat: {
      running: async () => [], liveState: async () => ({ tasks: [], images: [] }),
      askState: async () => ({ ask: null }), outbox: async () => ({ queue: [], steer: [] }),
      onDelta: () => () => {}, onProgress: () => () => {}, onRetract: () => () => {},
      onRunning: () => () => {}, onReasoning: () => () => {}, onMessage: () => () => {},
      onLive: () => () => {}, onAsk: () => () => {}, onSteer: () => () => {},
    },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, 'src/shared/i18n.ts').replace(/\\/g, '/'))};
import { SchedCards } from ${JSON.stringify(path.join(root, 'src/renderer/panel/chat/SchedCards.tsx').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

function Fixture() {
  const [items, setItems] = React.useState([]);
  React.useEffect(() => {
    const read = () => {
      const nodes = (window.__board.nodes || []).filter(n => n.panelId === 'renderer-fixture' && n.hook && !n.hook.faded);
      setItems(nodes.map(n => ({ id: n.id, text: n.text, hook: n.hook, armed: n.armed || 0, born: n.born || 0, runs: n.runs || 0 })));
    };
    window.__refresh = read;
    read();
    window.__fixtureReady = true;
  }, []);
  return <div style={{ padding: 12, width: 420 }}><SchedCards items={items} width={400} /></div>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`;

function electronMain() {
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
app.setName('ensoul-sched-merge-test');
app.setPath('userData', path.join(__dirname, 'userData'));
app.disableHardwareAcceleration();
const delay = ms => new Promise(r => setTimeout(r, ms));
const resultFile = path.join(__dirname, 'result.json');
let window;
let timeout;

/* 往受控输入框里填值：走原生 setter + input 事件，React 才收得到。
   末尾必须 void 0：executeJavaScript 会把**最后一句的值**带回来，而赋值表达式的值是个函数
   —— 那一手会撞上 "An object could not be cloned"（不是界面坏了，是回传不了）。 */
const TYPE = `window.__type = (selector, value) => {
  const el = document.querySelector(selector);
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}; void 0;`;

async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:/.test(d.url) }));
  window = new BrowserWindow({
    width: 520, height: 760, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  window.webContents.on('render-process-gone', (_e, d) => { throw new Error('renderer gone: ' + d.reason); });
  await window.loadFile(path.join(__dirname, 'fixture.html'));
  const run = script => window.webContents.executeJavaScript(script);
  const shot = async name => fs.writeFileSync(path.join(__dirname, name), (await window.webContents.capturePage()).toPNG());
  for (let i = 0; i < 40; i++) {
    if (await run('Boolean(window.__fixtureReady)')) break;
    await delay(50);
  }
  assert.equal(await run('Boolean(window.__fixtureReady)'), true, 'SchedCards 没挂上');

  /* ── 0. 平常态先看一眼 ─────────────────────────────────────────── */
  await run(TYPE);
  await delay(120);
  const plain0 = await run(`(() => ({
    cards: document.querySelectorAll('.sched-card').length,
    title: document.querySelector('.sched-card-title')?.textContent,
    when: document.querySelector('.sched-card-when')?.textContent,
    errors: window.__fixtureErrors,
  }))()`);
  assert.equal(plain0.cards, 1);
  assert.match(plain0.title, /每早八点跑构建/);
  assert.match(plain0.when, /08:00/);
  assert.deepEqual(plain0.errors, []);

  /* ── 1. 进编辑态，改命令 ───────────────────────────────────────── */
  await run(`document.querySelector('.sched-act').click()`);
  await delay(120);
  await run(`window.__type('.sched-edit-area', 'npm run build\\nnpm test')`);
  await delay(120);
  const editing = await run(`(() => ({
    editing: Boolean(document.querySelector('.sched-card.is-editing')),
    cmds: document.querySelector('.sched-edit-area')?.value,
    at: document.querySelector('input[type=time]')?.value,
  }))()`);
  assert.equal(editing.editing, true);
  assert.equal(editing.cmds, 'npm run build\nnpm test');
  assert.equal(editing.at, '08:00');

  /* ── 2. 白板从外面改「执行时刻」→ 草稿不消失，两处改动都在 ──────── */
  await run(`window.__board.nodes[0].hook.when.at = '09:30'; window.__refresh()`);
  await delay(200);
  const merged = await run(`(() => ({
    editing: Boolean(document.querySelector('.sched-card.is-editing')),
    cmds: document.querySelector('.sched-edit-area')?.value,
    at: document.querySelector('input[type=time]')?.value,
    notice: document.querySelector('.sched-merge')?.textContent,
    conflict: Boolean(document.querySelector('.sched-merge.is-conflict')),
    saveDisabled: document.querySelector('.sched-btn.is-primary')?.disabled,
    errors: window.__fixtureErrors,
  }))()`);
  assert.equal(merged.editing, true, '外部更新把编辑态踢掉了（草稿就没了）');
  assert.equal(merged.cmds, 'npm run build\nnpm test', '草稿里的命令被撞掉了');
  assert.equal(merged.at, '09:30', '白板改的时刻没并进来');
  assert.match(merged.notice, /白板那边刚改过/, '没说清哪项变了');
  assert.match(merged.notice, /几点/, '跟进项没说成具体字段');
  assert.equal(merged.conflict, false, '不相干的改动不该报冲突');
  assert.equal(merged.saveDisabled, false, '不相干的两个改动不该拦保存');
  assert.deepEqual(merged.errors, []);
  await shot('merged.png');

  /* ── 3. 两处编辑同一字段 → 冲突，保存被拦下 ───────────────────── */
  await run(`window.__board.nodes[0].hook.do.cmds = ['npm run build:dev']; window.__refresh()`);
  await delay(200);
  const conflicted = await run(`(() => ({
    conflict: Boolean(document.querySelector('.sched-merge.is-conflict')),
    head: document.querySelector('.sched-merge-head')?.textContent,
    row: document.querySelector('.sched-merge-row')?.textContent,
    buttons: [...document.querySelectorAll('.sched-btn.is-mini')].map(b => b.textContent),
    cmds: document.querySelector('.sched-edit-area')?.value,
    saveDisabled: document.querySelector('.sched-btn.is-primary')?.disabled,
    errors: window.__fixtureErrors,
  }))()`);
  assert.equal(conflicted.conflict, true, '两边改同一项却没出冲突提示');
  assert.match(conflicted.row, /命令/, '冲突没说清是哪一项');
  assert.deepEqual(conflicted.buttons.slice(0, 2), ['保留草稿', '接受新版']);
  assert.equal(conflicted.cmds, 'npm run build\nnpm test', '冲突时草稿被自动覆盖了');
  assert.equal(conflicted.saveDisabled, true, '冲突没选掉，「保存」还可以按下（会静默覆盖白板那版）');
  assert.deepEqual(conflicted.errors, []);
  await shot('conflict.png');

  /* ── 4. 点「保留草稿」→ 保存放行，命令里带的是草稿 + 新版时刻 ──── */
  await run(`document.querySelectorAll('.sched-btn.is-mini')[0].click()`);
  await delay(150);
  const resolved = await run(`(() => ({
    conflict: Boolean(document.querySelector('.sched-merge.is-conflict')),
    saveDisabled: document.querySelector('.sched-btn.is-primary')?.disabled,
  }))()`);
  assert.equal(resolved.conflict, false);
  assert.equal(resolved.saveDisabled, false);

  await run(`document.querySelector('.sched-btn.is-primary').click()`);
  await delay(400);
  const afterSave = await run(`(() => ({
    editing: Boolean(document.querySelector('.sched-card.is-editing')),
    sent: JSON.parse(window.__cmdFile || '{}'),
    errors: window.__fixtureErrors,
  }))()`);
  assert.equal(afterSave.editing, false, '保存完没退出编辑态');
  const sent = afterSave.sent.cmds || [];
  assert.equal(sent.length, 1, '保存没发出一条命令');
  assert.equal(sent[0].cmd, 'save');
  assert.deepEqual(sent[0].patch.hook.do.cmds, ['npm run build', 'npm test'], '保存发出去的不是草稿的命令');
  assert.equal(sent[0].patch.hook.when.at, '09:30', '保存把白板改过的时刻盖回去了');
  assert.deepEqual(afterSave.errors, []);

  /* ── 5. 没在编辑时照旧跟随外部更新 ───────────────────────────── */
  await run(`window.__board.nodes[0].text = '改成午后跑构建'; window.__board.nodes[0].hook.when.at = '13:00'; window.__refresh()`);
  await delay(200);
  const following = await run(`(() => ({
    title: document.querySelector('.sched-card-title')?.textContent,
    when: document.querySelector('.sched-card-when')?.textContent,
    mergeBlocks: document.querySelectorAll('.sched-merge').length,
    errors: window.__fixtureErrors,
  }))()`);
  assert.match(following.title, /改成午后跑构建/, '没在编辑时没跟上外部更新（固定成旧值了）');
  assert.match(following.when, /13:00/, '没在编辑时时刻没跟上');
  assert.equal(following.mergeBlocks, 0, '没在编辑却冒出了合并提示');
  assert.deepEqual(following.errors, []);
  await shot('following.png');

  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, plain0, editing, merged, conflicted, resolved, afterSave, following }, null, 2));
  clearTimeout(timeout);
  window.destroy();
  app.quit();
}
timeout = setTimeout(() => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'sched merge renderer test timed out' }));
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
}, 30000);
run().catch(async error => {
  const diagnostics = window && !window.isDestroyed()
    ? await window.webContents.executeJavaScript('({ errors: window.__fixtureErrors, html: document.getElementById("root")?.innerHTML })')
    : null;
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diagnostics }));
  clearTimeout(timeout);
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
});
}

async function main() {
  assert.ok(fs.existsSync(electron), 'isolated Electron runtime exists');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'sched-merge-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <link rel="stylesheet" href="bundle.css"></head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], { cwd: box, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json')) ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8')) : null;
  if (!report?.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report, output }, null, 2));
  console.log(JSON.stringify({
    ok: true,
    artifactDirectory: box,
    screenshots: ['merged.png', 'conflict.png', 'following.png'].map(n => path.join(box, n)),
    checks: ['编辑命令时白板改时刻：草稿不丢、时刻并进来、卡上标出哪项已变', '两处改同一字段：冲突提示 + 保存被拦下', '点「保留草稿」后保存带上草稿命令与新版时刻', '没在编辑时跟随外部更新'],
  }, null, 2));
}
main().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
