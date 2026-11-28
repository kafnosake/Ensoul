const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const { testProfileEnv } = require('./isolated-test-profile.cjs');

const root = path.resolve(__dirname, '..');
const electronFile = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronFile);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-draft-windows-'));

function electronMain() {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { app, BrowserWindow, ipcMain, session } = require('electron');

  app.setName('ensoul-draft-dock-probe');
  app.setPath('userData', path.join(__dirname, 'appdata'));
  app.setPath('home', path.join(__dirname, 'home'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const { store, registerDockIpc, registerPanelIpc, firstTabGroup, tabOfPanel, DraftMedia, registerDraftMediaIpc } = require('./real-main.cjs');
  const draftMedia = new DraftMedia(() => store.state);
  const saved = [];
  const savedQuotes = [];
  let dropAckFor;
  let holdNextFloatClaim = false;
  let delayed;
  let broadcasts = 0;
  const noop = () => {};
  const opened = new Map();
  let main;
  let panelId;
  let probe = null;
  let floated;
  const live = new Map();
  const refresh = () => {
    draftMedia.reconcile();
    const snapshot = store.publicState();
    const full = JSON.stringify(snapshot);
    assert.ok(!full.includes('data:image/'), '全量状态不能包含待发图片数据');
    assert.ok(!full.includes('draft-quote-content'), '全量状态不能包含待发引用内容');
    broadcasts += 1;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('ws:state', snapshot);
    }
    for (const [id, entry] of opened) {
      if (!snapshot.floating.some(w => w.id === id)) {
        entry.win.destroy();
        opened.delete(id);
      }
    }
  };

  function windowFor(id) {
    const win = new BrowserWindow({ show: false, width: 700, height: 600, webPreferences: {
      contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false,
      preload: path.join(__dirname, 'bridge.cjs'),
    } });
    win.webContents.on('console-message', event => {
      if (event.level === 'error' || event.level === 'warning') console.error('[renderer]', event.message);
    });
    win.webContents.on('preload-error', (_event, _preloadPath, error) => console.error('[preload]', error));
    const loaded = win.loadFile(path.join(__dirname, 'fixture.html'), { query: { host: id, panel: panelId } });
    return { win, loaded };
  }

  const windows = {
    isMain: wc => main?.win.webContents.id === wc,
    windowIdOf: wc => Array.from(opened.entries()).find(([, entry]) => entry.win.webContents.id === wc)?.[0] ?? null,
    cursorPoint: () => ({ x: 400, y: 600 }),
    tearSize: () => ({ width: 500, height: 400 }),
    markLive: noop,
    openFloating(id) {
      const entry = windowFor(id);
      opened.set(id, entry);
      floated = entry;
      return entry.win;
    },
    beginLive(source, win) { live.set(source, win); },
    endLive(source) {
      const id = live.get(source);
      live.delete(source);
      return id && { windowId: id };
    },
    isLive: () => false,
    isShown: () => true,
    probeAt: async () => probe,
    beginGrab: noop,
    endGrab: noop,
    sendAll: noop,
    cursorInside: () => false,
  };

  const findWorkspaceImage = (state, color) => state.images.find(x => x.url === color && x.loaded);
  const execute = (entry, snippet) => entry.win.webContents.executeJavaScript(snippet);
  const snapshot = entry => execute(entry, 'window.snapshot()');
  async function waitFor(label, fn) {
    const deadline = Date.now() + 5000;
    let last;
    while (Date.now() < deadline) {
      last = await fn();
      if (last) return last;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error('未达到夹具条件 ' + label);
  }
  const until = (label, entry, predicate) => waitFor(label, async () => {
    const state = await snapshot(entry);
    if (state.errors?.length) throw Error(JSON.stringify(state.errors));
    return predicate(state) && state;
  });
  const writeDraft = (entry, text) => execute(entry, 'window.typeDraft(' + JSON.stringify(text) + ')');
  const add = (entry, color) => execute(entry, 'window.addImage(' + JSON.stringify(color) + ')');

  async function run() {
    await app.whenReady();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => done({ cancel: !/^(file|data):/.test(url) }));
    ipcMain.handle('ws:state', () => store.publicState());
    registerDraftMediaIpc({
      handle(channel, handler) {
        ipcMain.handle(channel, (event, ...args) => {
          const reply = handler(event, ...args);
          if (channel === 'chat:setDraftMedia' && reply === true) {
            const [_, field, _token, value] = args;
            if (field === 'shots') saved.push(value);
            if (field === 'quotes') savedQuotes.push(value);
            if (field === dropAckFor) {
              dropAckFor = undefined;
              throw Error('夹具主动断开已接受图片或引用的回执');
            }
          }
          if (channel === 'chat:claimDraftMedia' && args[1] === 'shots' && holdNextFloatClaim && !windows.isMain(event.sender.id)) {
            holdNextFloatClaim = false;
            return new Promise(resolve => { delayed = () => resolve(reply); });
          }
          return reply;
        });
      },
    }, draftMedia, event => {
      const webContentsId = event.sender.id;
      const hostKey = windows.isMain(webContentsId) ? 'main' : windows.windowIdOf(webContentsId);
      return hostKey ? { webContentsId, hostKey } : null;
    });
    registerPanelIpc(ipcMain, { store, refresh, openWidgetEditor: noop, forgetExecution: noop, reopen: () => false });
    registerDockIpc(ipcMain, {
      store, windows, refresh,
      host: { windowFromEvent: event => ({ webContentsId: event.sender.id, isDestroyed: () => event.sender.isDestroyed() }), broadcast: noop },
      getZoom: () => 1,
    });

    const panel = store.createPanel({ kind: 'chat', title: '双窗附件夹具' });
    const other = store.createPanel({ kind: 'chat', title: '仅用于切标签' });
    panelId = panel.id;
    store.activate(panelId);
    main = windowFor('main');
    await main.loaded;
    await until('主窗的同一个 Composer', main, s => s.owner === panelId);
    await writeDraft(main, '主窗文字');
    const red = await add(main, '#a21010');
    const reference = (entry, id) => execute(entry, 'window.addQuote(' + JSON.stringify(id) + ')');
    await reference(main, 'quote-a');
    const before = await until('主窗图片和文字引用已就绪', main, s => findWorkspaceImage(s, red) && s.quoteIds === 'quote-a');
    await waitFor('主窗文字草稿已到真实 Store', () => store.panel(panelId)?.draft === '主窗文字');

    store.activate(other.id);
    refresh();
    await until('切标签卸载 Composer', main, s => !s.owner);
    store.activate(panelId);
    refresh();
    const tabBack = await until('同 renderer 重挂取回图片和引用', main, s => findWorkspaceImage(s, red) && s.quoteIds === 'quote-a');

    const tear = async () => {
      probe = null;
      assert.equal(await execute(main, 'window.ensoul.dock.tear(' + JSON.stringify(panelId) + ')'), true);
      await floated.loaded;
      const floating = floated;
      await until('浮窗里的同一个 Composer', floating, s => s.owner === panelId);
      await until('主窗卸载了原 Composer', main, s => !s.owner);
      await execute(main, 'window.ensoul.dock.tearEnd(false)');
      return floating;
    };
    const dockBack = async floating => {
      const mainTabId = firstTabGroup(store.state.layout).id;
      probe = { target: 'main', hit: { tabId: mainTabId, mode: 'tabs', index: 0, rect: { x: 0, y: 0, width: 40, height: 22 } } };
      await execute(floating, 'window.ensoul.dock.returnToMain()');
      await until('同一面板回主窗', main, s => s.owner === panelId);
      await waitFor('独立浮窗已关闭', () => floating.win.isDestroyed());
      assert.equal(tabOfPanel(store.state.layout, panelId).active, panelId);
    };
    const urls = (s) => s.images.map(image => image.url);
    const enter = (entry, ctrl = false) => execute(entry, 'window.pressEnter(' + ctrl + ')');
    const deleteImage = (entry, url) => execute(entry, 'window.removeImage(' + JSON.stringify(url) + ')');

    const first = await tear();
    assert.notEqual(before.renderer, (await snapshot(first)).renderer);
    assert.notEqual(main.win.webContents.id, first.win.webContents.id);
    const rendererIds = [main.win.webContents.getOSProcessId(), first.win.webContents.getOSProcessId()];
    assert.ok(rendererIds.every(pid => pid > 0));
    assert.notEqual(...rendererIds, '浮窗和主窗使用独立 Chromium renderer');
    await until('撕到浮窗后应保留主窗红图和文字引用', first, s => findWorkspaceImage(s, red) && s.quoteIds === 'quote-a');
    await dockBack(first);
    await until('原图和文字引用回到主窗', main, s => findWorkspaceImage(s, red) && s.quoteIds === 'quote-a');
    assert.deepEqual(saved, [[red]], '挂载、同窗切标签和跨窗交接无需重复写图片');

    holdNextFloatClaim = true;
    const second = await tear();
    await waitFor('浮窗已接管，桥暂扣图片回执', () => delayed);
    const saveCount = saved.length;
    const broadcastCount = broadcasts;
    await writeDraft(second, '浮窗新文字');
    await until('浮窗取到原文字引用', second, s => s.quoteIds === 'quote-a');
    await reference(second, 'quote-b');
    await until('浮窗同时显示两条引用', second, s => s.quoteIds === 'quote-a,quote-b');
    await execute(second, "document.querySelector('.quote-badge-close').click()");
    await until('浮窗已删第一条引用', second, s => s.quoteIds === 'quote-b');

    // 同一待定快照同时挡住发送、排队与插话。
    await enter(second);
    await execute(second, 'window.setBusy(true)');
    await until('显示排队/插话按钮', second, s => s.busy);
    await enter(second);
    await enter(second, true);
    assert.deepEqual((await snapshot(second)).submissions, []);
    await execute(second, 'window.setBusy(false)');

    const blue = await add(second, '#1010b7');
    const green = await add(second, '#10b710');
    await until('接管回执到达前可继续添加图片', second, s => s.images.length === 2 && s.images.every(i => i.loaded));
    await deleteImage(second, green);
    await until('回执到达前删除新图', second, s => urls(s).length === 1 && urls(s)[0] === blue);
    assert.equal(saved.length, saveCount, '初始空数组或未接管的本地草稿不能写回');
    delayed();
    delayed = undefined;
    await until('回执合并远端红图并保留本地蓝图', second, s => urls(s).join() === [red, blue].join());
    await waitFor('合并快照写入主进程', () => saved.length === saveCount + 1);
    assert.equal(broadcasts, broadcastCount, '修改附件与文字不会广播大图或刷新整个窗口');
    await waitFor('浮窗文字草稿已到真实 Store', () => store.panel(panelId)?.draft === '浮窗新文字');
    assert.equal(saved.length, saveCount + 1, '输入文字时不重传已暂存的图片');

    await deleteImage(second, red);
    await waitFor('浮窗删除旧图片已记账', () => saved.at(-1)?.length === 1 && saved.at(-1)[0] === blue);
    await dockBack(second);
    await until('回主窗显示最新图片和引用', main, s => s.draft === '浮窗新文字' && urls(s).join() === blue && s.quoteIds === 'quote-b');
    await enter(main);
    const sent = await until('实走 Composer 发送并清空', main, s => s.submissions.length === 1 && s.images.length === 0);
    assert.deepEqual(sent.submissions, [{ kind: 'send', text: '浮窗新文字', pics: [blue], quoteIds: ['quote-b'] }]);
    await waitFor('发送后持久化图片和引用的明确空数组', () => saved.at(-1)?.length === 0 && savedQuotes.at(-1)?.length === 0);
    await waitFor('文字草稿也已清空', () => store.panel(panelId)?.draft === '');

    const last = await tear();
    const cleared = await until('发送清空随窗口迁移', last, s => !s.mediaSyncing && s.sendDisabled && s.images.length === 0 && s.quoteIds === '');
    await dockBack(last);
    const final = await until('停靠回来仍没有旧图', main, s => !s.mediaSyncing && s.sendDisabled && s.images.length === 0 && s.quoteIds === '');
    for (const state of [before, tabBack, sent, cleared, final]) assert.deepEqual(state.errors, []);
    assert.deepEqual(saved, [[red], [red, blue], [blue], []]);
    assert.deepEqual(savedQuotes.map(list => list.map(item => item.id)), [
      ['quote-a'], ['quote-a', 'quote-b'], ['quote-b'], [],
    ]);
    const retry = () => execute(main, "document.querySelector('.composer-send-err.is-read[role=status] button').click()");
    dropAckFor = 'shots';
    const amber = await add(main, '#d0a810');
    await until('主进程收下图片但回执丢失', main, s => s.canRetry && urls(s).join() === amber);
    assert.deepEqual(saved.at(-1), [amber]);
    const violet = await add(main, '#7410b7');
    await until('重试前有新编辑', main, s => urls(s).join() === [amber, violet].join());
    await retry();
    const retriedShots = await until('重新接管图片完成', main, s => !s.mediaSyncing);
    assert.deepEqual(urls(retriedShots), [amber, violet], '已收下的图片不能重复，后续本地新增仍保留');

    dropAckFor = 'quotes';
    await reference(main, 'quote-ack', 'card');
    await until('主进程收下引用但回执丢失', main, s => s.canRetry && s.quoteIds === 'quote-ack');
    assert.deepEqual(savedQuotes.at(-1).map(item => item.id), ['quote-ack']);
    await reference(main, 'quote-new');
    await until('引用重试前又新增一条', main, s => s.quoteIds === 'quote-ack,quote-new');
    await retry();
    const retriedQuotes = await until('重新接管引用完成', main, s => !s.mediaSyncing);
    assert.equal(retriedQuotes.quoteIds, 'quote-ack,quote-new', 'IPC 克隆过的引用也只保留一份');
    await enter(main);
    await until('原宿主已清空附件', main, s => !s.images.length && !s.quoteIds);
    store.activate(other.id);
    refresh();
    await until('离开会话', main, s => !s.owner);
    for (const channel of ['chat:claimDraftMedia', 'chat:setDraftMedia', 'chat:getDraftReads', 'chat:startDraftRead', 'chat:finishDraftRead']) ipcMain.removeHandler(channel);
    store.activate(panelId);
    refresh();
    await until('旧主进程的新输入框', main, s => s.owner === panelId);
    await writeDraft(main, '用符号表示你的名字');
    const legacy = await until('附件获取或旧协议判定已结束', main, s => s.canRetry || !s.sendDisabled);
    assert.equal(legacy.sendDisabled, false, '旧主进程缺少附件通道时纯文字可以发送');
    const beforeLegacy = legacy.submissions.length;
    await execute(main, 'document.querySelector(".send.primary").click()');
    await until('旧主进程的纯文字点击只提交一次', main, s => s.submissions.length === beforeLegacy + 1 && s.submissions.at(-1).text === '用符号表示你的名字');
    const localImage = await add(main, '#145378');
    await until('旧主进程在本窗保留附件', main, s => urls(s).includes(localImage));
    await reference(main, 'legacy-quote');
    await until('旧主进程在本窗保留引用', main, s => s.quoteIds === 'legacy-quote');
    await enter(main);
    await until('回车也能发送本窗附件', main, s => s.submissions.length === beforeLegacy + 2 && s.submissions.at(-1).pics.includes(localImage)
      && s.submissions.at(-1).quoteIds.includes('legacy-quote'));
    const cached = await add(main, '#e67821');
    await until('旧主进程的附件已读入', main, s => urls(s).includes(cached));
    store.activate(other.id);
    refresh();
    await until('切走旧主进程的草稿', main, s => !s.owner);
    store.activate(panelId);
    refresh();
    await until('旧主进程切回后仍有且仅有原图', main, s => !s.sendDisabled && urls(s).join() === cached);

    store.activate(other.id);
    refresh();
    await until('准备拒绝附件接管', main, s => !s.owner);
    ipcMain.handle('chat:claimDraftMedia', () => null);
    store.activate(panelId);
    refresh();
    await until('已挂载但未获接管权', main, s => s.owner === panelId);
    await writeDraft(main, '等待接管');
    const denied = await until('主进程明确拒绝接管时可重试', main, s => s.canRetry);
    assert.equal(denied.sendDisabled, true);
    await enter(main);
    assert.equal((await snapshot(main)).submissions.length, beforeLegacy + 2);
    console.log('通过独立 renderer 往返、延迟接管、删除、发送、回执丢失与全量广播隔离，PID ' + rendererIds.join(', '));
    store.flushNow();
  }

  const timer = setTimeout(() => app.exit(3), 30000);
  run().then(() => { clearTimeout(timer); app.exit(0); }, error => {
    console.error(error.stack || error);
    clearTimeout(timer);
    app.exit(1);
  });
}

function preload() {
  const { contextBridge, ipcRenderer } = require('electron');
  const on = (channel, callback) => {
    const handle = (_, value) => callback(value);
    ipcRenderer.on(channel, handle);
    return () => ipcRenderer.removeListener(channel, handle);
  };
  contextBridge.exposeInMainWorld('ensoul', {
    mode: new URLSearchParams(location.search).get('host') === 'main' ? 'main' : 'floating',
    workspace: { get: () => ipcRenderer.invoke('ws:state'), onState: fn => on('ws:state', fn) },
    panel: { patch: (id, patch) => ipcRenderer.invoke('panel:patch', id, patch) },
    chat: {
      onMessage: fn => on('chat:message', fn),
      claimDraftMedia: (id, field) => ipcRenderer.invoke('chat:claimDraftMedia', id, field),
      setDraftMedia: (id, field, token, value) => ipcRenderer.invoke('chat:setDraftMedia', id, field, token, value),
      onSteer: fn => on('chat:steer', fn),
      onRunning: fn => on('chat:running', fn),
      outbox: async () => ({ queue: [], steer: [] }),
    },
    ui: { onLang: fn => on('ui:lang', fn) },
    dock: {
      tear: id => ipcRenderer.invoke('panel:tear', id),
      tearEnd: cancelled => ipcRenderer.send('win:tearEnd', cancelled),
      returnToMain: () => {
        ipcRenderer.send('float:dragBegin');
        ipcRenderer.send('float:dragEnd');
      },
    },
  });
}

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Composer } from './src/renderer/panel/chat/Composer';
import { useWorkspace } from './src/renderer/core/useWorkspace';
import { useDraftMedia } from './src/renderer/panel/chat/useDraftMedia';
import { isTabGroup } from './src/shared/types';

const params = new URLSearchParams(location.search);
const host = params.get('host');
const panelId = params.get('panel');
const renderer = Math.random().toString(36).slice(2);
const errors = [];
const submissions = [];
addEventListener('error', event => errors.push(event.message));
addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
function activeIn(node) {
  if (!node) return false;
  if (isTabGroup(node)) return node.active === panelId;
  return node.children.some(activeIn);
}
function DraftComposer({ panel }) {
  const quotes = useDraftMedia(panel.id, 'quotes', () => [], host);
  const [busy, setBusy] = React.useState(false);
  window.setBusy = setBusy;
  window.addQuote = (id) => quotes.setValue(list => [...list, {
    id, type: 'text', content: 'draft-quote-content: ' + id,
  }]);
  const submit = kind => async (text, pics) => {
    submissions.push({ kind, text, pics, quoteIds: quotes.getValue().map(item => item.id) });
    quotes.setValue([]);
    return { ok: true };
  };
  return <div data-owner={panel.id} data-quote-ids={quotes.value.map(item => item.id).join(',')}>
    <Composer panel={panel} hostKey={host}
      busy={busy} queue={[]} send={submit('send')} queueUp={submit('queue')} steerNow={submit('steer')}
      quotes={quotes.value} quotesReady={quotes.status === 'ready'} quotesReadyNow={quotes.isReady}
      quotesUnavailable={quotes.status === 'unavailable'} retryQuotes={quotes.retry}
      onRemoveQuote={id => quotes.setValue(list => list.filter(item => item.id !== id))} />
  </div>;
}

function Fixture() {
  const ws = useWorkspace();
  const root = host === 'main' ? ws?.layout : ws?.floating.find(w => w.id === host)?.root;
  const panel = activeIn(root) && ws?.panels[panelId];
  return panel ? <DraftComposer panel={panel} /> : null;
}
window.snapshot = () => ({
  owner: document.querySelector('[data-owner]')?.dataset.owner || '',
  quoteIds: document.querySelector('[data-owner]')?.dataset.quoteIds || '',
  draft: document.querySelector('textarea')?.value || '',
  images: Array.from(document.querySelectorAll('.composer .shot img'), img => ({
    url: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0,
  })),
  errors,
  renderer,
  submissions,
  busy: !!document.querySelector('.send.is-queue'),
  sendDisabled: !!document.querySelector('.send.primary')?.disabled,
  mediaSyncing: !!document.querySelector('.composer-send-err.is-read[role="status"]'),
  canRetry: !!document.querySelector('.composer-send-err.is-read[role="status"] button'),
});
window.typeDraft = (value) => {
  const textarea = document.querySelector('textarea');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
};
window.pressEnter = ctrlKey => {
  document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', ctrlKey, bubbles: true, cancelable: true,
  }));
};
window.removeImage = url => {
  const img = Array.from(document.querySelectorAll('.composer .shot img')).find(item => item.getAttribute('src') === url);
  img.closest('.shot').querySelector('.shot-remove').click();
};
window.addImage = async (color) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 12;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 12, 12);
  const url = canvas.toDataURL('image/png');
  const bytes = Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0));
  const image = new File([bytes], 'fixture.png', { type: 'image/png' });
  const transfer = new DataTransfer();
  transfer.items.add(image);
  document.querySelector('textarea').dispatchEvent(new DragEvent('drop', {
    dataTransfer: transfer, bubbles: true, cancelable: true,
  }));
  return url;
};

createRoot(document.querySelector('#app')).render(<Fixture />);
`;

async function run() {
  assert.ok(fs.existsSync(electron), '需先准备仓库的 Electron 运行时');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, loader: 'tsx' },
    format: 'iife', platform: 'browser', outfile: path.join(box, 'fixture.js'), bundle: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await esbuild.build({
    stdin: { contents: [
      "export { store } from './src/main/store';",
      "export { registerDockIpc } from './src/main/dock-ipc';",
      "export { registerPanelIpc } from './src/main/panel-ipc';",
      "export { firstTabGroup, tabOfPanel } from './src/main/workspace';",
      "export { DraftMedia, registerDraftMediaIpc } from './src/main/draft-media';",
    ].join('\n'), resolveDir: root, loader: 'ts' },
    format: 'cjs', platform: 'node', packages: 'external', target: 'node22',
    outfile: path.join(box, 'real-main.cjs'), bundle: true,
  });
  fs.writeFileSync(path.join(box, 'fixture.html'), "<meta charset=\"utf-8\">\n<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none';\">\n<div id=\"app\"></div><script src=\"fixture.js\"></script>\n");
  fs.writeFileSync(path.join(box, 'bridge.cjs'), `(${preload.toString()})();`);
  const entry = path.join(box, 'main.cjs');
  fs.writeFileSync(entry, `(${electronMain.toString()})();`);
  const workspace = path.join(box, 'workspace');
  fs.mkdirSync(workspace);
  const env = { ...process.env, ...testProfileEnv(box), NODE_PATH: path.join(root, 'node_modules'),
    ENSOUL_SOURCE_ROOT: box, ENSOUL_WORKSPACE: workspace };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [entry], { cwd: box, env, windowsHide: true, stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, `离屏双窗回归失败，夹具目录 ${box}`);
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 });
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
