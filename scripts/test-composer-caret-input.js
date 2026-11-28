const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');
const { testProfileEnv } = require('./isolated-test-profile.cjs');

const repo = path.resolve(__dirname, '..');
const electronName = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(repo, '.electron', process.platform + '-' + process.arch, electronName);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-composer-caret-'));

function main() {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  app.setName('ensoul-composer-caret-test');
  app.setPath('home', process.env.USERPROFILE);
  app.setPath('userData', process.env.APPDATA);
  app.on('window-all-closed', () => {});
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const { store, setWorkspaceRoot, registerPanelIpc } = require('./product.cjs');
  setWorkspaceRoot(process.env.ENSOUL_WORKSPACE, { trust: true });
  store.setWorkspaceRoot(process.env.ENSOUL_WORKSPACE);
  const delivered = [];
  const submissions = [];
  const panels = new Map();
  const takeSnapshot = () => structuredClone(store.publicState());
  let sameMillisecond;
  ipcMain.handle('ws:state', takeSnapshot);
  registerPanelIpc({
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => {
        if (channel !== 'panel:patch' || !sameMillisecond || args[0] !== sameMillisecond.id
          || args[1]?.draft !== sameMillisecond.newer) return handler(event, ...args);
        // Two real patches from different producers may land in the same native clock tick.
        const now = Date.now;
        const at = now();
        Date.now = () => at;
        try {
          store.patchPanel(args[0], { draft: sameMillisecond.older });
          sameMillisecond.snapshot = takeSnapshot();
          return handler(event, ...args);
        } finally { Date.now = now; }
      });
    },
  }, { store, refresh() {}, openWidgetEditor() {}, forgetExecution() {}, reopen: id => store.reopenPanel(id) });
  ipcMain.on('fixture:draft-ack', (_event, id, value, at) => delivered.push({ id, value, at }));
  ipcMain.on('fixture:submitted', (_event, args) => submissions.push(args));

  const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(label, read) {
    const expires = Date.now() + 3600;
    while (Date.now() < expires) {
      const value = await read();
      if (value) return value;
      await tick(20);
    }
    throw new Error('等待 ' + label + ' 超时');
  }

  async function open(id) {
    const win = new BrowserWindow({ show: false, width: 800, height: 480, webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), offscreen: true, backgroundThrottling: false,
    } });
    const wc = win.webContents;
    wc.on('preload-error', (_event, _path, error) => console.error(error));
    wc.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
    await win.loadFile(path.join(__dirname, 'fixture.html'), { query: { panel: id } });
    const x = js => wc.executeJavaScript(js);
    const state = () => x('window.caretState()');
    await until('Composer 剧本初始化', async () => {
      const errors = await x('window.caretErrors || []');
      if (errors.length) throw new Error(errors.join('\n'));
      return x('Boolean(document.querySelector(".composer textarea"))');
    });
    wc.debugger.attach('1.3');
    await x('document.querySelector(".composer textarea").focus()');
    const cdp = (method, params) => wc.debugger.sendCommand(method, params);
    const point = n => x('window.caretPoint(' + n + ')');
    const mouse = async (from, to = from) => {
      const first = await point(from);
      const last = await point(to);
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...first });
      if (to !== from) await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, ...last });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...last });
      await until('用真实鼠标选中区间', async () => {
        const s = await state();
        return s.start === Math.min(from, to) && s.end === Math.max(from, to);
      });
    };
    const arrow = async (name, code) => {
      const keys = { key: name, code: name, windowsVirtualKeyCode: code };
      await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...keys });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...keys });
    };
    const type = text => cdp('Input.insertText', { text });
    const compose = text => cdp('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    const waitAck = async (value, after = 0) => {
      const ack = await until('本地草稿保存成功 ' + value, () =>
        delivered.slice(after).find(record => record.id === id && record.value === value));
      await x('void 0');
      assert.equal(typeof ack.at, 'number', '真实 patchPanel 回执含 updatedAt');
      return ack;
    };
    const push = async state => {
      wc.send('ws:state', state);
      const item = state.panels[id];
      await until('工作区快照已送到同一 Composer', () => x('window.lastRenderedDraft === '
        + JSON.stringify(item.draft) + ' && window.lastRenderedTime === ' + item.updatedAt));
      await tick(45);
    };
    return { id, win, state, mouse, arrow, type, compose, waitAck, push };
  }

  async function run() {
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] },
      ({ url }, done) => done({ cancel: !/^(file|data):/.test(url) }));
    const errors = [];
    const fixtures = {
      english: 'alpha beta', ime: '甲乙丙丁', 'ime-same': '甲乙丙丁', 'ime-cancel': '先后', 'same-ms': 'abcd',
      external: '本地当前', 'external-selection': 'left old right', 'external-ime-cancel': '先后',
      'external-ime-commit': '先后', 'external-crlf': '原稿',
    };
    for (const [label, draft] of Object.entries(fixtures)) {
      const panel = store.createPanel({ kind: 'chat', title: label });
      store.patchPanel(panel.id, { draft });
      panels.set(label, panel.id);
    }
    const check = async (label, action) => {
      const f = await open(panels.get(label));
      try {
        await action(f);
        assert.deepEqual((await f.state()).errors, []);
        console.log('PASS ' + label);
      } catch (error) {
        errors.push(error.stack);
      } finally {
        f.win.destroy();
      }
    };

    await check('english', async f => {
      await f.mouse(6);
      await f.arrow('ArrowLeft', 37);
      await f.type('X');
      const older = 'alphaX beta';
      assert.equal((await f.state()).value, older, '方向键移动后在中间插入 ASCII 字符');
      const savedOlder = await f.waitAck(older);
      const oldSnapshot = takeSnapshot();
      assert.equal(oldSnapshot.panels[f.id].updatedAt, savedOlder.at);
      await f.mouse(7, 11);
      await f.type('中文');
      const newer = 'alphaX 中文';
      assert.equal((await f.state()).value, newer, '真实鼠标选区内替换为 Unicode 正文');
      const savedNewer = await f.waitAck(newer);
      assert.ok(savedNewer.at > savedOlder.at);
      await f.mouse(7);
      await f.arrow('ArrowRight', 39);
      assert.equal((await f.state()).start, 8, '光标在中间，已经收到本地保存回执');
      await f.push(oldSnapshot);
      const afterEcho = await f.state();
      await f.type('Y');
      const final = await f.state();
      console.log('ASCII/鼠标选区，旧广播前后 ' + JSON.stringify({
        afterEcho: { value: afterEcho.value, start: afterEcho.start }, final: final.value,
      }));
      assert.equal(final.value, 'alphaX 中Y文', '不能吞掉后来保存的文字或移动插入位置');
      assert.equal(final.start, 9);
    });

    await check('ime', async f => {
      await f.mouse(2);
      await f.compose('n');
      await f.compose('ni');
      await f.type('你');
      const older = '甲乙你丙丁';
      assert.equal((await f.state()).value, older, '真实 Chromium 合成与提交正常');
      const savedOlder = await f.waitAck(older);
      const oldSnapshot = takeSnapshot();
      assert.equal(oldSnapshot.panels[f.id].updatedAt, savedOlder.at);
      await f.type('记');
      const newer = '甲乙你记丙丁';
      assert.equal((await f.state()).value, newer);
      const savedNewer = await f.waitAck(newer);
      assert.ok(savedNewer.at > savedOlder.at);

      await f.mouse(3);
      await f.compose('hao');
      const composing = '甲乙你hao记丙丁';
      assert.equal((await f.state()).value, composing);
      // 等真实 1500ms 防抖跨过输入法候选停留。正确实现可以只保存上次已提交的文字。
      await tick(1700);
      const intermediateWasSaved = delivered.some(record => record.id === f.id && record.value === composing);
      await f.push(oldSnapshot);
      const afterEcho = await f.state();
      await f.type('好');
      const final = await f.state();
      const compositionEvents = final.events.filter(event => event.type.startsWith('composition'));
      console.log('IME 旧广播前后 ' + JSON.stringify({
        intermediateWasSaved, afterEcho: { value: afterEcho.value, start: afterEcho.start }, final: final.value, compositionEvents,
      }));
      assert.equal(final.value, '甲乙你好记丙丁', '组成中的不应中断，已提交的字符应留下');
      assert.equal(final.start, 4);
      assert.ok(compositionEvents.some(event => event.type === 'compositionend' && event.data === '好'),
        '最终中文字符由 Chromium 输入法提交');
      assert.equal(intermediateWasSaved, false, '停留超过防抖的候选拼音也不能被保存');
      await f.waitAck('甲乙你好记丙丁');
    });

    await check('ime-same', async f => {
      const initial = '甲乙丙丁';
      const expected = '甲乙好丙丁';
      await f.mouse(2);
      await f.compose('好');
      assert.equal((await f.state()).value, expected, '真正的候选暂时显示在输入框内');
      await tick(1700);
      const before = store.panel(f.id).draft;
      const after = delivered.length;
      await f.type('好');
      const final = await f.state();
      assert.equal(final.value, expected);
      assert.ok(final.events.some(event => event.type === 'compositionend' && event.data === '好'));
      assert.equal(before, initial, '候选即使与最终文字相同，也要等 Chromium 正式提交');
      await f.waitAck(expected, after);
      assert.equal(store.panel(f.id).draft, expected);
    });

    await check('ime-cancel', async f => {
      await f.mouse(1);
      await f.type('原');
      await f.compose('wei');
      const pending = '先原wei后';
      assert.equal((await f.state()).value, pending);
      await tick(1700);
      const beforeCancel = store.panel(f.id).draft;
      await f.compose('');
      const final = await f.state();
      assert.equal(final.value, '先原后', '取消应撤掉临时拼音，保留组合前尚未保存的原稿');
      assert.ok(final.events.some(event => event.type === 'compositionend' && event.data === ''));
      assert.notEqual(beforeCancel, pending, '取消之前也不能先保存临时拼音');
      assert.ok(!delivered.some(record => record.id === f.id && record.value === pending));
      await f.waitAck('先原后');
      assert.equal(store.panel(f.id).draft, '先原后');
    });

    await check('same-ms', async f => {
      const older = 'abcd from the other window';
      const newer = 'ab!cd';
      sameMillisecond = { id: f.id, older, newer };
      await f.mouse(2);
      await f.type('!');
      const ack = await f.waitAck(newer);
      const stale = sameMillisecond.snapshot;
      sameMillisecond = undefined;
      assert.equal(stale.panels[f.id].updatedAt, ack.at);
      await f.mouse(3);
      await f.push(stale);
      assert.equal((await f.state()).value, newer, '同一毫秒捕获的旧快照也不能覆盖本窗回执');
      assert.equal((await f.state()).start, 3);
    });

    await check('external', async f => {
      const before = store.panel(f.id).updatedAt;
      await f.mouse(2);
      await tick(25);
      const older = store.patchPanel(f.id, { draft: '另一窗口第一次写入' });
      const earlier = takeSnapshot();
      assert.ok(older.updatedAt > before);
      await f.push(earlier);
      assert.equal((await f.state()).value, '另一窗口第一次写入', '没有本地改字时接受真正更新的远端草稿');
      const newer = store.patchPanel(f.id, { draft: '另一窗口第二次写入' });
      const later = takeSnapshot();
      assert.ok(newer.updatedAt > earlier.panels[f.id].updatedAt);
      await f.push(later);
      assert.equal((await f.state()).value, '另一窗口第二次写入');
      await f.push(earlier);
      assert.equal((await f.state()).value, '另一窗口第二次写入', '两个远端草稿之间也不能回退');
    });

    await check('external-selection', async f => {
      await f.mouse(8, 5);
      const selection = async () => {
        const { start, end, direction } = await f.state();
        return [start, end, direction];
      };
      assert.deepEqual(await selection(), [5, 8, 'backward']);
      await tick(25);
      store.patchPanel(f.id, { draft: '++ left old right' });
      await f.push(takeSnapshot());
      assert.deepEqual(await selection(), [8, 11, 'backward'], '选区前插字后仍反向选中同一个词');
      store.patchPanel(f.id, { draft: '++ left old right +' });
      await f.push(takeSnapshot());
      assert.deepEqual(await selection(), [8, 11, 'backward'], '选区后插字也保留选区');
      await f.type('NEW');
      assert.equal((await f.state()).value, '++ left NEW right +');
    });

    await check('external-ime-cancel', async f => {
      await f.mouse(1);
      await f.compose('pin');
      const original = takeSnapshot();
      await tick(25);
      store.patchPanel(f.id, { draft: '另一窗口的草稿' });
      await f.push(takeSnapshot());
      await f.push(original);
      assert.equal((await f.state()).value, '先pin后', '等输入法结算并保留较新的外部快照');
      await f.compose('');
      await until('取消后接到暂留的外部草稿', async () => (await f.state()).value === '另一窗口的草稿');
      await tick(1700);
      assert.equal(store.panel(f.id).draft, '另一窗口的草稿');
      assert.ok(!delivered.some(record => record.id === f.id), '接收清洁草稿无需重写主进程');
    });

    await check('external-ime-commit', async f => {
      await f.mouse(1);
      await f.compose('liu');
      await tick(25);
      store.patchPanel(f.id, { draft: '延迟外部更新' });
      await f.push(takeSnapshot());
      await f.type('留');
      assert.equal((await f.state()).value, '先留后', '实际提交的本地字保留');
      await f.waitAck('先留后');
    });

    await check('external-crlf', async f => {
      await tick(25);
      store.patchPanel(f.id, { draft: '第一行\r\n第二行' });
      await f.push(takeSnapshot());
      assert.equal((await f.state()).value, '第一行\n第二行');
      store.patchPanel(f.id, { draft: '第一行\r\n新段落\r\n第二行' });
      await f.push(takeSnapshot());
      assert.equal((await f.state()).value, '第一行\n新段落\n第二行', '按文本框显示格式判断本地仍干净');
    });

    assert.deepEqual(submissions, [], '光标和 IME 编辑不会发送任何内容');
    assert.equal(errors.length, 0, errors.join('\n\n'));
  }
  run().then(() => app.exit(0), error => { console.error(error.stack); app.exit(1); });
}

function preload() {
  const { contextBridge, ipcRenderer } = require('electron');
  const noop = () => () => {};
  const submit = (...args) => { ipcRenderer.send('fixture:submitted', args); return Promise.resolve({ ok: true }); };
  contextBridge.exposeInMainWorld('ensoul', {
    mode: 'main',
    workspace: {
      get: () => ipcRenderer.invoke('ws:state'),
      onState: fn => {
        const listener = (_, state) => fn(state);
        ipcRenderer.on('ws:state', listener);
        return () => ipcRenderer.removeListener('ws:state', listener);
      },
    },
    panel: {
      patch: (id, patch) => ipcRenderer.invoke('panel:patch', id, patch).then(result => {
        if (typeof patch.draft === 'string' && result) ipcRenderer.send('fixture:draft-ack', id, patch.draft, result.updatedAt);
        return result;
      }),
    },
    fs: { root: async () => '', list: async () => [], read: async () => '', readJson: async () => ({ status: 'missing' }) },
    chat: { onMessage: noop, onSteer: noop, onRunning: noop, outbox: async () => ({ queue: [], steer: [] }) },
    ui: { onLang: noop },
    fixture: { submit },
  });
}

const renderer = [
  "import React, { useLayoutEffect } from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { useWorkspace } from './src/renderer/core/useWorkspace';",
  "import { Composer } from './src/renderer/panel/chat/Composer';",
  "const id = new URLSearchParams(location.search).get('panel');",
  "const field = () => document.querySelector('.composer textarea');",
  "const events = [];",
  "const errors = window.caretErrors = [];",
  "window.addEventListener('error', event => errors.push(event.message));",
  "window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));",
  "for (const type of ['compositionstart', 'compositionupdate', 'compositionend', 'input']) {",
  "  document.addEventListener(type, event => { if (event.target === field()) events.push({ type, data: event.data, isComposing: event.isComposing }); }, true);",
  "}",
  "window.caretState = () => ({ value: field().value, start: field().selectionStart, end: field().selectionEnd, direction: field().selectionDirection, events, errors });",
  "window.caretPoint = offset => {",
  "  const box = field(), rect = box.getBoundingClientRect(), style = getComputedStyle(box);",
  "  const context = document.createElement('canvas').getContext('2d');",
  "  context.font = style.font;",
  "  return { x: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft) + context.measureText(box.value.slice(0, offset)).width,",
  "    y: rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2 };",
  "};",
  "function Fixture() {",
  "  const panel = useWorkspace()?.panels[id];",
  "  useLayoutEffect(() => { window.lastRenderedDraft = panel?.draft; window.lastRenderedTime = panel?.updatedAt; }, [panel]);",
  "  return panel && <Composer panel={panel} hostKey='main' busy={false} queue={[]} quotes={[]} send={window.ensoul.fixture.submit} queueUp={window.ensoul.fixture.submit} steerNow={window.ensoul.fixture.submit} />;",
  "}",
  "createRoot(document.getElementById('app')).render(<Fixture />);",
].join('\n');

async function run() {
  const workspace = path.join(box, 'workspace');
  fs.mkdirSync(workspace);
  const env = { ...process.env, ...testProfileEnv(box), NODE_PATH: path.join(repo, 'node_modules'),
    ENSOUL_SOURCE_ROOT: box, ENSOUL_WORKSPACE: workspace };
  delete env.ELECTRON_RUN_AS_NODE;
  assert.ok(fs.existsSync(electron), 'tests require the repository-local Electron binary');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: repo, loader: 'tsx' },
    bundle: true, platform: 'browser', outfile: path.join(box, 'renderer.js'),
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await esbuild.build({
    stdin: { contents: [
      "export { store } from './src/main/store';",
      "export { setWorkspaceRoot } from './src/main/fsapi';",
      "export { registerPanelIpc } from './src/main/panel-ipc';",
    ].join('\n'), resolveDir: repo },
    bundle: true, platform: 'node', packages: 'external', outfile: path.join(box, 'product.cjs'),
  });
  fs.writeFileSync(path.join(box, 'preload.cjs'), '(' + preload.toString() + ')();');
  fs.writeFileSync(path.join(box, 'fixture.html'), '<!doctype html><meta charset="utf-8">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'self\' data:; connect-src \'none\'; style-src \'unsafe-inline\'">'
    + '<style>body{margin:0}textarea{display:block;width:620px;padding:10px;border:1px solid;font:24px/32px monospace;}</style>'
    + '<div id="app"></div><script src="renderer.js"></script>');
  const entry = path.join(box, 'main.cjs');
  fs.writeFileSync(entry, '(' + main.toString() + ')();');
  const child = spawn(electron, [entry], { cwd: box, env, windowsHide: true, stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(code, 0, 'Composer caret regression failed. Test directory: ' + box);
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 });
}

run().catch(error => { console.error(error.stack); process.exitCode = 1; });
