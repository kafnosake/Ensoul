const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
const sketch = (...ids) => ({ type: 'tabs', slots: ids.map(id => ({ id, kind: 'chat' })), active: ids.length - 1 });
const a = { id: 'a', name: '布局甲', sketch: sketch('original'), floating: [], widgets: [] };
const b = { id: 'b', name: '布局乙', sketch: sketch('other'), floating: [], widgets: [] };
const applied = [];
const saved = [];
let failSketch = false, failWrite = false, serial = 1;
const fixtureCase = new URLSearchParams(location.search).get('fixture');
let diskText = fixtureCase === 'broken' ? 'invalid {'
  : fixtureCase === 'invalid-shape' ? '{"current":"lost","slices":[{"id":"bad"}]}'
  : fixtureCase === 'missing' ? null
  : JSON.stringify({ current: 'a', slices: [a, b], extension: 'keep' });
const version = () => diskText === null
  ? { hash: 'missing', size: 0, mtimeMs: 0 }
  : { hash: String(serial), size: diskText.length, mtimeMs: serial };
let rejectApply = false;
let current = a.sketch;
let updateWorkspace;
let revision = 0;
const workspace = () => ({
  revision: ++revision,
  layout: { type: 'tabs', id: 'main-tabs', panels: current.slots.map(s => s.id), active: current.slots[current.active]?.id },
  floating: [], widgets: [],
});
const delayed = new Map();
let timerId = -1;
const setTimeoutOriginal = window.setTimeout.bind(window);
const clearTimeoutOriginal = window.clearTimeout.bind(window);
window.setTimeout = (fn, ms, ...args) => {
  if (ms !== 700) return setTimeoutOriginal(fn, ms, ...args);
  delayed.set(--timerId, () => fn(...args));
  return timerId;
};
window.clearTimeout = (id) => id < 0 ? delayed.delete(id) : clearTimeoutOriginal(id);

window.ensoul = {
  layout: {
    sketch: async () => { if (failSketch) { failSketch = false; throw Error('无法读取布局'); } return current; },
    apply: async (next) => {
      applied.push(next.slots.map(s => s.id));
      if (rejectApply) {
        rejectApply = false;
        return false;
      }
      current = next;
      updateWorkspace(workspace());
      return true;
    },
  },
  fs: {
    read: async () => diskText,
    readVersioned: async () => diskText === null
      ? { text: '读取失败', error: 'ENOENT', version: version() }
      : { text: diskText, version: version() },
    write: async (_, content, _panel, expected) => {
      if (failWrite) { failWrite = false; throw Error('磁盘已满'); }
      if (expected && expected.hash !== version().hash) return { ok: false, reason: 'conflict', conflict: true };
      saved.push(JSON.parse(content));
      diskText = content;
      serial++;
      return { ok: true, version: version() };
    },
  },
  ui: { getZoom: async () => 1, setZoom: async () => true },
};

window.fixture = {
  applied, saved, pending: () => delayed.size,
  failSketch: () => { failSketch = true; },
  failWrite: () => { failWrite = true; },
  text: () => diskText,
  external: () => { serial++; diskText = JSON.stringify({ current: 'a', slices: [{...a, name: '外部最新布局'}] }); },
  rejectNextApply: () => { rejectApply = true; },
  flushPending: () => {
    const callbacks = [...delayed.values()];
    delayed.clear();
    for (const callback of callbacks) callback();
  },
  broadcast: () => updateWorkspace(workspace()),
  change: (...ids) => {
    current = sketch(...ids);
    updateWorkspace(workspace());
  },
};

void import('./src/renderer/shell/LayoutBar').then(({ LayoutBar }) => {
  function Fixture() {
    const [ws, setWorkspace] = React.useState(workspace);
    updateWorkspace = setWorkspace;
    return <LayoutBar ws={ws} />;
  }
  createRoot(document.getElementById('root')).render(<Fixture />);
});
`;

function electronMain() {
  const { app, BrowserWindow, session } = require('electron');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const root = __dirname;
  const profile = path.join(root, 'profile');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.commandLine.appendSwitch('disable-background-networking');
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const client = session.defaultSession;
    client.webRequest.onBeforeRequest((request, respond) =>
      respond({ cancel: new URL(request.url).protocol !== 'file:' }));
    const win = new BrowserWindow({ show: false, width: 620, height: 500, webPreferences: {
      offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true,
    } });
    const js = (code) => win.webContents.executeJavaScript(code);
    const waitFor = async (expression) => {
      for (let i = 0; i < 100; i++) {
        if (await js(expression)) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('等待布局切片状态超时：' + expression);
    };
    const frames = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const clickPreset = (name) => js(`[...document.querySelectorAll('.lb-item')].find(b => b.textContent.includes(${JSON.stringify(name)})).click()`);
    try {
      await win.loadFile(path.join(root, 'fixture.html'));
      await waitFor('Boolean(document.querySelector(".lb-btn"))');
      await js('document.querySelector(".lb-btn").click()');
      await waitFor('document.querySelectorAll(".lb-item").length === 2');
      await js('fixture.broadcast()');
      await frames();

      await js('fixture.change("original", "added-before-switch")');
      await waitFor('fixture.pending() === 1');
      await clickPreset('布局乙');
      await waitFor('fixture.applied.length === 1 && !document.querySelector(".lb-item").disabled');
      assert.deepEqual(await js('fixture.saved.at(-1)?.slices.find(item => item.id === "a")?.sketch.slots.map(s => s.id)'),
        ['original', 'added-before-switch'], '切换前未过防抖的当前布局也要写进旧切片');

      await clickPreset('布局甲');
      await waitFor('fixture.applied.length === 2 && !document.querySelector(".lb-item").disabled');
      assert.deepEqual(await js('fixture.applied.at(-1)'), ['original', 'added-before-switch']);
      await js('fixture.broadcast()');
      await frames();
      assert.equal(await js('fixture.pending()'), 0, '重复广播刚应用的布局不能回写覆盖切片');

      await js('fixture.change("original", "after-failed-switch"); fixture.rejectNextApply()');
      await waitFor('fixture.pending() === 1');
      await clickPreset('布局乙');
      await waitFor('fixture.applied.length === 3 && !document.querySelector(".lb-item").disabled');
      assert.match(await js('document.querySelector(".lb-item.is-on").textContent'), /布局甲/);
      assert.equal(await js('fixture.pending()'), 1, '切换没有成功时原切片仍待保存');
      await js('fixture.flushPending()');
      await waitFor('fixture.saved.at(-1)?.slices.find(s => s.id === "a").sketch.slots.some(s => s.id === "after-failed-switch")');
      assert.equal(await js('fixture.saved.at(-1).current'), 'a');
      await js('fixture.change("original", "auto-save-retry"); fixture.failSketch()');
      await waitFor('fixture.pending() === 1');
      await js('fixture.flushPending()');
      await waitFor("document.querySelector('.lb-note')?.textContent.includes('没存下来')");
      assert.ok(!(await js("fixture.text().includes('auto-save-retry')")));
      await js("document.querySelector('.lb-note-retry').click()");
      await waitFor("fixture.text().includes('auto-save-retry')");

      await js('fixture.failWrite()');
      await clickPreset('布局乙');
      await waitFor("document.querySelector('.lb-note')?.textContent.includes('已切换，未保存')");
      assert.match(await js('document.querySelector(".lb-item.is-on").textContent'), /布局乙/);
      assert.equal(await js('fixture.saved.at(-1).current'), 'a');
      assert.equal(await js('fixture.applied.length'), 4);
      await js("document.querySelector('.lb-note-retry').click()");
      await waitFor("fixture.saved.at(-1).current === 'b' && !document.querySelector('.lb-note')");
      assert.equal(await js('fixture.applied.length'), 4, '重试只补写选中项，无需重复 apply');

      const add = () => js('document.querySelector(".lb-add").click()');
      await js('fixture.failSketch()');
      await add();
      await frames();
      assert.equal(await js('document.querySelector(".lb-add").disabled'), false, '读取布局失败也要让按钮恢复');
      assert.equal(await js('document.querySelectorAll(".lb-item").length'), 2);
      assert.ok(await js("document.querySelector('.lb-note')?.textContent.includes('布局')"));
      await js('fixture.failWrite()');
      await add();
      await frames();
      assert.equal(await js('document.querySelectorAll(".lb-item").length'), 2, '没有写成的新切片不能占据当前项');
      await add();
      await waitFor('document.querySelectorAll(".lb-item").length === 3');
      assert.equal(await js('fixture.saved.at(-1).extension'), 'keep');
      await js('fixture.external()');
      await add();
      await frames();
      assert.ok(await js("fixture.text().includes('外部最新布局')"), '保存不得覆盖其他写者刚刚添加的切片');
      for (const fixture of ['broken', 'invalid-shape']) {
        await win.loadFile(path.join(root, 'fixture.html'), { query: { fixture } });
        await waitFor('Boolean(document.querySelector(".lb-btn"))');
        await js('document.querySelector(".lb-btn").click()');
        await waitFor("Boolean(document.querySelector('.lb-note-retry'))");
        assert.equal(await js('document.querySelector(".lb-add").disabled'), true, '损坏的切片清单需要可恢复的读取错误');
        await add();
        assert.equal(await js('fixture.saved.length'), 0);
        await js("fixture.external(); document.querySelector('.lb-note-retry').click()");
        await waitFor("document.querySelector('.lb-item')?.textContent.includes('外部最新布局')");
        assert.equal(await js('document.querySelector(".lb-add").disabled'), false);
      }

      await win.loadFile(path.join(root, 'fixture.html'), { query: { fixture: 'missing' } });
      await waitFor('Boolean(document.querySelector(".lb-btn"))');
      await js('document.querySelector(".lb-btn").click()');
      await waitFor('Boolean(document.querySelector(".lb-empty"))');
      await add();
      await waitFor('document.querySelectorAll(".lb-item.is-on").length === 1');
      assert.equal(await js('fixture.saved.length'), 1, '文件确实缺失时可以首建');
    } finally {
      win.destroy();
    }
    app.quit();
  }).catch((error) => { console.error(error); app.exit(1); });
}

test('布局切片快速来回切换保留切换前尚未保存的改动', { timeout: 30000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-layout-bar-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('ensoul-layout-bar-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  isolateTestProfile(root);
  process.env.ENSOUL_WORKSPACE = path.join(root, 'workspace');
  fs.mkdirSync(process.env.ENSOUL_WORKSPACE);
  const repository = path.resolve(__dirname, '..');
  const binary = path.join(repository, '.electron', `${process.platform}-${process.arch}`, process.platform === 'darwin'
    ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron');
  assert.ok(fs.existsSync(binary), '需要已安装的平台 Electron');
  const esbuild = require('esbuild');
  await esbuild.build({
    stdin: { contents: renderer, loader: 'tsx', resolveDir: repository },
    platform: 'browser', bundle: true, outfile: path.join(root, 'renderer.js'), logLevel: 'error',
  });
  fs.writeFileSync(path.join(root, 'fixture.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>');
  const main = path.join(root, 'main.cjs');
  fs.writeFileSync(main, '(' + electronMain.toString() + ')();');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    await promisify(execFile)(binary, [main], { env, windowsHide: true, timeout: 25000 });
  } catch (error) {
    assert.fail(error.stderr || error.message);
  }
});
