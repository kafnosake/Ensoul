// Exercise the built renderer and sandboxed preload, including real Vite chunk requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const crashMessage = '测试插件渲染异常';
const bodyError = '正文读不出来：离屏对话';
const loadedMessage = '等待后才补齐的会话正文';

if (!process.versions.electron) {
  require('node:test')('plugin panels in a regular window and an isolated screenshot window', async t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-panel-shot-'));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
    const env = { ...process.env, ENSOUL_SHOT_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], {
      cwd: root, env, encoding: 'utf8', timeout: 45000, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const report = JSON.parse(fs.readFileSync(path.join(profile, 'results.json'), 'utf8'));
    await t.test('shots wait for the plugin catalog and lazy face, including old kinds', () => {
      assert.equal(report.prompt.signalsBeforeCatalog, 0);
      assert.equal(report.prompt.displayedFace, true);
      assert.equal(report.prompt.loadedAfterCatalog, true);
      assert.deepEqual(report.prompt.signals, [{ type: 'ready' }]);
    });
    for (const scenario of ['disabled', 'missing']) {
      await t.test(scenario + ' plugin fails with its kind instead of capturing the unknown type placeholder', () => {
        assert.deepEqual(report[scenario].signals, [{ type: 'fail', reason: '未知的面板类型：old-prompt-manager' }]);
      });
    }
    await t.test('a render exception reports the original message once and skips crash writes', () => {
      assert.deepEqual(report.crashed.signals, [{ type: 'fail', reason: crashMessage }]);
      assert.equal(report.crashed.writes, 0);
    });
    await t.test('the normal widget keeps its local state across parent rerenders', () => {
      assert.equal(report.widget.keptTab, true);
      assert.equal(report.widget.keptNode, true);
    });
    await t.test('chat uses its built-in renderer when no plugin face is registered', () => {
      assert.equal(report.chat.displayedFace, true, JSON.stringify(report.chat));
      assert.deepEqual(report.chat.signals, [{ type: 'ready' }]);
    });
    for (const scenario of ['bodyRejected', 'bodyMissing', 'bodyShort', 'bodyStale']) {
      await t.test(scenario + ' sends failure when the snapshot still lacks the advertised chat', () => {
        assert.deepEqual(report[scenario].signals, [{ type: 'fail', reason: bodyError }]);
        assert.equal(report[scenario].bodyCalls, 1);
      });
    }
    await t.test('a face-only capture can render while its hidden conversation is unavailable', () => {
      assert.equal(report.faceOnly.bodyCalls, 0);
      assert.equal(report.faceOnly.displayedFace, true);
      assert.deepEqual(report.faceOnly.signals, [{ type: 'ready' }]);
    });
    await t.test('a delayed conversation capture waits for the returned messages to appear', () => {
      assert.equal(report.bodyDelayed.signalsBeforeBody, 0);
      assert.equal(report.bodyDelayed.bodyCalls, 1);
      assert.equal(report.bodyDelayed.displayedMessage, true);
      assert.deepEqual(report.bodyDelayed.signals, [{ type: 'ready' }]);
    });
  });
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { defaultLook, defaultSpec } = require('../dist/shared/types');
  const profile = process.env.ENSOUL_SHOT_PROFILE;
  const renderer = process.env.ENSOUL_SHOT_RENDERER_DIR || path.join(root, 'dist/renderer');
  app.setPath('userData', profile);
  app.on('window-all-closed', () => {});
  const promptPanel = { id: 'probe', kind: 'old-prompt-manager', title: '提示词管理', chat: [],
    look: { ...defaultLook(), showChat: false }, spec: defaultSpec('chat') };
  const plugin = { name: 'prompt-manager', enabled: true,
    panel: { kind: 'prompt-manager', aliases: ['old-prompt-manager'], label: '提示词管理' } };
  const timeout = setTimeout(() => { console.error('截图或面板未收到回执'); app.exit(1); }, 40000);
  let fixture;
  const snapshot = panel => ({ panels: { probe: panel }, models: {}, floating: [], widgets: [], components: [] });
  ipcMain.handle('ext:list', () => { fixture.catalogRequested(); return fixture.catalog; });
  ipcMain.handle('ws:state', () => snapshot(fixture.panel));
  ipcMain.handle('panel:body', () => {
    fixture.bodyCalls++;
    return fixture.readBody();
  });
  ipcMain.handle('ui:lang:get', () => 'zh');
  ipcMain.handle('fs:read', () => '');
  ipcMain.handle('fs:root', () => '');
  ipcMain.handle('fs:write', () => { fixture.writes++; return true; });
  ipcMain.on('shot:ready', event => {
    if (event.sender.id === fixture.webContentsId) fixture.signals.push({ type: 'ready' });
  });
  ipcMain.on('shot:fail', (event, reason) => {
    if (event.sender.id === fixture.webContentsId) fixture.signals.push({ type: 'fail', reason });
  });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (label, condition) => {
    const deadline = Date.now() + 3500;
    do {
      if (await condition()) return;
      await pause(20);
    } while (Date.now() < deadline);
    throw new Error('等待超时：' + label);
  };
  const paint = 'new Promise(resolve => { let frames=0; function tick(){ if (++frames<8) requestAnimationFrame(tick); else resolve() } requestAnimationFrame(tick) })';

  async function run({ panel = promptPanel, plugins = [plugin], mode = 'shot', crash = false, selector = '.pm-container',
    readBody = () => panel, deferBody = false, newerPanel } = {}) {
    let catalogRequested, release;
    const requested = new Promise(resolve => { catalogRequested = resolve; });
    const catalog = new Promise(resolve => { release = () => resolve({ plugins }); });
    const window = new BrowserWindow({ show: false, width: 640, height: 480, webPreferences: {
      preload: path.join(root, 'dist/preload/index.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false,
    } });
    let releaseBody;
    const bodyGate = deferBody && new Promise(resolve => { releaseBody = resolve; });
    const loadBody = deferBody ? async () => { await bodyGate; return readBody(); } : readBody;
    fixture = { panel, catalogRequested, catalog, readBody: loadBody, bodyCalls: 0,
      webContentsId: window.webContents.id, signals: [], writes: 0 };
    try {
      const scripts = new Set();
      window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        if (details.url.startsWith('file:') && new URL(details.url).pathname.endsWith('.js')) scripts.add(details.url);
        callback({ cancel: /^https?:/.test(details.url) });
      });
      const query = mode === 'shot' ? { mode, shotPanel: panel.id, shotChat: '0' } : { mode, panel: panel.id };
      await window.loadFile(path.join(renderer, 'index.html'), { query });
      await requested;
      const measure = code => window.webContents.executeJavaScript(code);
      await measure(paint);
      const signalsBeforeCatalog = fixture.signals.length;
      const startup = new Set(scripts);
      if (crash) {
        // 让面板渲染抛错，模块导入与求值仍能完成。
        await measure('(() => { const translate = window.t; window.t = (key, params) => {' +
          'if (key === "合并器实时预览") throw new Error(' + JSON.stringify(crashMessage) + '); return translate(key, params); }; })()');
      }
      release();
      if (mode === 'widget') {
        const previewTab = '.pm-tab:nth-child(2)';
        await until('提示词管理面板', () => measure('Boolean(document.querySelector(".pm-container"))'));
        await measure('window.originalTab = document.querySelector("' + previewTab + '"); window.originalTab.click()');
        await until('切换到合并预览', () => measure('window.originalTab.classList.contains("active")'));
        window.webContents.send('ws:state', snapshot({ ...panel, uiZoom: 1.25 }));
        await until('外层重绘', () => measure('document.querySelector(".panel-zoom-inner")?.style.zoom === "1.25"'));
        return {
          keptTab: await measure('document.querySelector("' + previewTab + '").classList.contains("active")'),
          keptNode: await measure('document.querySelector("' + previewTab + '") === window.originalTab'),
        };
      }
      let signalsBeforeBody;
      if (deferBody) {
        await until('请求会话正文', () => fixture.bodyCalls > 0);
        if (newerPanel) window.webContents.send('ws:state', snapshot(newerPanel));
        await measure(paint);
        signalsBeforeBody = fixture.signals.length;
        releaseBody();
      }
      await until('截图回执', () => fixture.signals.length > 0);
      await measure(paint);
      return {
        signalsBeforeCatalog,
        signalsBeforeBody,
        bodyCalls: fixture.bodyCalls,
        displayedMessage: await measure('document.body.innerText.includes(' + JSON.stringify(loadedMessage) + ')'),
        signals: fixture.signals,
        writes: fixture.writes,
        displayedFace: await measure('Boolean(document.querySelector(' + JSON.stringify(selector) + '))'),
        loadedAfterCatalog: [...scripts].some(url => !startup.has(url)),
        error: await measure('document.querySelector(".crash-msg")?.textContent'),
      };
    } finally {
      window.destroy();
    }
  }

  async function check() {
    const report = {};
    report.prompt = await run();
    report.disabled = await run({ plugins: [{ ...plugin, enabled: false }] });
    report.missing = await run({ plugins: [{ ...plugin, name: 'panel-without-a-built-face' }] });
    report.crashed = await run({ crash: true });
    report.widget = await run({ mode: 'widget' });
    const chat = { ...promptPanel, kind: 'chat', title: '离屏对话' };
    report.chat = await run({ panel: chat, plugins: [], selector: '.chatdock' });
    const summary = { ...chat, chat: undefined, summary: { count: 2 } };
    const messages = [
      { id: 'first', role: 'user', content: '第一条消息', createdAt: 1 },
      { id: 'last', role: 'user', content: loadedMessage, createdAt: 2 },
    ];
    const bodyFixture = { panel: summary, plugins: [], selector: '.chatdock' };
    report.bodyRejected = await run({ ...bodyFixture, readBody: () => { throw new Error('模拟 IPC 失败'); } });
    report.bodyMissing = await run({ ...bodyFixture, readBody: () => null });
    report.bodyShort = await run({ ...bodyFixture, readBody: () => ({ ...summary, chat: messages.slice(0, 1) }) });
    const earlier = { ...summary, summary: { count: 1 } };
    report.bodyStale = await run({
      ...bodyFixture, panel: earlier, newerPanel: summary, deferBody: true,
      readBody: () => ({ ...earlier, chat: messages.slice(0, 1) }),
    });
    report.bodyDelayed = await run({ ...bodyFixture, deferBody: true, readBody: () => ({ ...summary, chat: messages }) });
    report.faceOnly = await run({
      panel: { ...promptPanel, look: { ...promptPanel.look, showChat: true }, chat: undefined, summary: { count: 2 } },
      readBody: () => null,
    });
    fs.writeFileSync(path.join(profile, 'results.json'), JSON.stringify(report));
  }
  app.whenReady().then(check).then(() => { clearTimeout(timeout); app.exit(0); }, error => {
    clearTimeout(timeout); console.error(error); app.exit(1);
  });
}
