const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const root = path.resolve(__dirname, '..');
const program = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(root, '.electron', process.platform + '-' + process.arch, program);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-submit-windows-'));
isolateTestProfile(box);
const workspace = path.join(box, 'workspace');
const plugin = path.join(box, 'plugins', 'submit-window-fixture');
fs.mkdirSync(workspace);
fs.mkdirSync(plugin, { recursive: true });
fs.writeFileSync(path.join(plugin, 'index.js'), [
  'module.exports={name:"submit-window-fixture",setup(api){',
  '  api.addCommand({id:"test-submit"},async args=>{',
  '    if (args==="competing") await new Promise(resolve=>setTimeout(resolve,500));',
  '    return args==="accepted-fails" ? "工具执行失败：fixture" : "local fixture";',
  '  });',
  '}};',
].join('\n'));

async function electronMain() {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  const root = process.env.ENSOUL_SUBMIT_WINDOW_REPO;
  const dist = process.env.ENSOUL_SUBMIT_WINDOW_DIST || path.join(root, 'dist');
  const load = (file) => require(path.join(dist, 'main', file));
  app.setName('ensoul-submit-recovery-test');
  app.setPath('userData', process.env.APPDATA);
  app.setPath('sessionData', process.env.APPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  for (const flag of ['disable-background-networking', 'disable-component-update', 'no-proxy-server']) app.commandLine.appendSwitch(flag);
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
  globalThis.fetch = async () => { throw new Error('network disabled in this fixture'); };
  load('toast-identity').ensureToastIdentity = () => {};
  load('crash').installCrashGuard = () => {};

  const { store } = load('store');
  const { windows } = load('windows');
  const { firstTabGroup } = load('workspace');
  const { rpcPick } = load('rpc');
  const { electronHost } = load('host-electron');
  const broadcastHost = electronHost.broadcast.bind(electronHost);
  let holdRunEndFor;
  let heldRunEnd;
  electronHost.broadcast = (channel, payload) => {
    if (holdRunEndFor && !holdRunEndFor.isDestroyed() && channel === 'chat:running' && !payload.running) {
      heldRunEnd = { channel, payload };
      for (const win of BrowserWindow.getAllWindows()) {
        if (win !== holdRunEndFor && !win.isDestroyed()) win.webContents.send(channel, payload);
      }
      return;
    }
    broadcastHost(channel, payload);
  };
  load('host').setHost(electronHost);
  let main;
  const floating = windows.floating;
  const broadcast = windows.broadcast.bind(windows);
  windows.broadcast = () => {
    for (const [id, win] of floating) {
      if (!win.isDestroyed() && !store.state.floating.some(item => item.id === id)) windows.closeFloating(id);
    }
    broadcast();
  };
  windows.isMain = (id) => main?.webContents.id === id;
  windows.windowIdOf = (id) => [...floating].find(([, win]) => !win.isDestroyed() && win.webContents.id === id)?.[0] ?? null;
  windows.beginGrab = () => {};
  windows.endGrab = () => {};
  windows.cursorPoint = () => ({ x: 400, y: 460 });
  windows.probeAt = async () => ({
    target: 'main',
    hit: { tabId: firstTabGroup(store.state.layout).id, mode: 'tabs', index: 0, rect: { x: 0, y: 0, width: 50, height: 30 } },
  });

  const receipts = new Map();
  let resolveArrived = false;
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handle) => register(channel, (event, ...args) => {
    const result = handle(event, ...args);
    if (channel === 'chat:resolveRejectedDrafts' && result === true) {
      resolveArrived = true;
      // 主端已经接回，延后这一条回执以区分取回时和收到回执时的输入。
      return new Promise(resolve => setTimeout(() => resolve(result), 220));
    }
    if (channel === 'chat:steer' && heldRunEnd && holdRunEndFor === BrowserWindow.fromWebContents(event.sender)) {
      event.sender.send(heldRunEnd.channel, heldRunEnd.payload);
      heldRunEnd = undefined;
      holdRunEndFor = undefined;
    }
    if (channel === 'chat:send' || channel === 'chat:enqueue' || channel === 'chat:steer') {
      Promise.resolve(result).then(
        reply => receipts.set(args[1], reply),
        error => receipts.set(args[1], { ok: false, error: String(error) }),
      );
    }
    return result;
  });
  load('index');

  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] },
    ({ url }, answer) => answer({ cancel: !/^(file|data):/.test(url) }));

  const until = async (label, predicate) => {
    for (let i = 0; i < 180; i++) {
      const result = await predicate();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('未达到夹具条件：' + label);
  };
  await until('IPC 已注册', () => rpcPick('chat:send'));
  const file = path.join(dist, 'renderer', 'index.html');
  const preload = path.join(dist, 'preload', 'index.js');
  const windowFor = () => new BrowserWindow({
    show: false, width: 1050, height: 750,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false },
  });
  const evaluate = (win, code) => win.webContents.executeJavaScript(code);
  const dockAfter = async (win, action, label) => {
    let scriptError;
    // 停靠会销毁执行脚本的源窗，跨进程脚本回执此时可能来不及返回。由主端观察关闭。
    void evaluate(win, '(()=>{' + action
      + 'window.ensoul.window.beginDrag(); window.ensoul.window.endDrag();})()')
      .catch(error => { scriptError = error; });
    await until(label, () => {
      if (win.isDestroyed()) return true;
      if (scriptError) throw scriptError;
      return false;
    });
  };
  const replyFor = (text) => until('原生提交回执 ' + text, () => receipts.get(text));
  const type = (win, text) => evaluate(win, [
    '(() => { const box = document.querySelector(".composer textarea");',
    'Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(box,',
    JSON.stringify(text),
    '); box.dispatchEvent(new Event("input",{bubbles:true})); })()',
  ].join(''));
  const inspect = (win) => evaluate(win, [
    '({draft:document.querySelector(".composer textarea")?.value ?? null,',
    'photos:[...document.querySelectorAll(".composer .shot img")].map(x=>x.getAttribute("src")),',
    'quotes:[...document.querySelectorAll(".composer .quote-badge-text")].map(x=>x.title||x.textContent),',
    'recoveries:document.querySelectorAll(".is-submit-lost").length})',
  ].join(''));

  const seedDraftMedia = async (win, placementId, panelId, values) => {
    await win.loadURL('data:text/html,<html></html>?mode=floating&window=' + placementId);
    const seeded = await evaluate(win, [
      '(async()=>{const id=', JSON.stringify(panelId), ', values=', JSON.stringify(values),
      ';for(const k of Object.keys(values)){const lease=await window.ensoul.chat.claimDraftMedia(id,k);',
      'if(!lease||!await window.ensoul.chat.setDraftMedia(id,k,lease.token,values[k]))return false;}return true;})()',
    ].join(''));
    assert.equal(seeded, true);
  };

  const panel = store.createPanel({ kind: 'chat', title: '真实提交回归' });
  store.activate(panel.id);
  const placement = store.detachPanel(panel.id);
  main = windowFor();
  const source = windowFor();
  floating.set(placement.id, source);
  try {
    const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIroAAAAASUVORK5CYII=';
    const quote = { id: 'quote-fixture', type: 'text', content: '原样保留这条引用', source: '测试来源' };
    await seedDraftMedia(source, placement.id, panel.id, { shots: [photo], quotes: [quote] });
    await Promise.all([
      main.loadFile(file, { query: { mode: 'main' } }),
      source.loadFile(file, { query: { mode: 'floating', window: placement.id } }),
    ]);
    await until('浮窗真实 Composer 已接管图片和引用', async () => {
      const view = await inspect(source);
      return view.photos.includes(photo) && view.quotes.includes(quote.content)
        && await evaluate(source, '!document.querySelector(".composer .send.primary")?.disabled');
    });

    const raw = '  原始输入保留首尾空格  ';
    await type(source, raw);
    await until('输入框显示原稿', async () => (await inspect(source)).draft === raw);
    await dockAfter(source, [
      'void window.ensoul.chat.send(', JSON.stringify(panel.id), ',"/test-submit competing");',
      'document.querySelector(".composer .send.primary").click();',
    ].join(''), '真实停靠后浮窗关闭');
    const rejection = await until('发送入口明确拒绝原稿', () =>
      [...receipts].find(([text, result]) => text.includes(raw.trim()) && result.ok === false)?.[1]);
    assert.match(rejection.error, /面板仍在执行或收尾/);
    assert.ok(rejection.retainedDraftId, '真实拒绝回执应确认主进程保留了原稿');
    const retained = await evaluate(main, 'window.ensoul.chat.getRejectedDrafts(' + JSON.stringify(panel.id) + ')');
    assert.deepEqual(retained, [{ id: rejection.retainedDraftId, draft: raw, shots: [photo], quoted: [quote] }]);
    assert.ok(!store.panel(panel.id).chat.some(msg => msg.content.includes(raw.trim())));
    assert.ok(!store.panel(panel.id).outbox?.some(item => item.text.includes(raw.trim())));

    await until('目标 Composer 看到可恢复项', async () => (await inspect(main)).recoveries === 1);
    const newer = '较新的草稿  ';
    await type(main, newer);
    await until('新文字写进目标输入框', async () => (await inspect(main)).draft === newer);
    await until('接回按钮可用', () => evaluate(main, '!document.querySelector(".is-submit-lost .handoff-lost-take")?.disabled'));
    await evaluate(main, 'document.querySelector(".is-submit-lost .handoff-lost-take").click()');
    await until('取回原子操作已写进主进程', () => resolveArrived);
    assert.equal(store.panel(panel.id).draft, newer + '\n\n' + raw);
    const latest = newer + '等回执时继续输入  ';
    await type(main, latest);
    const resolved = await until('原话、图片、引用原样接在最新输入后', async () => {
      const view = await inspect(main);
      return view.draft === latest + '\n\n' + raw && view.photos.includes(photo)
        && view.quotes.includes(quote.content) && view.recoveries === 0 && view;
    });
    await until('接回后主进程保留最新文字', () => store.panel(panel.id).draft === resolved.draft);
    await until('有限斜杠命令结束', () => !rpcPick('chat:outbox')(null, panel.id).runId);

    await evaluate(main, 'document.querySelectorAll(".composer .shot-remove, .composer .quote-badge-close").forEach(button => button.click())');
    await until('后续命令不携带前一草稿附件', async () => {
      const view = await inspect(main);
      return !view.photos.length && !view.quotes.length;
    });
    await type(main, '/test-submit accepted-fails');
    await until('非忙发送按钮', () => evaluate(main, '!document.querySelector(".composer .send.primary")?.disabled'));
    await evaluate(main, 'document.querySelector(".composer .send.primary").click()');
    const acceptedFailure = await replyFor('/test-submit accepted-fails');
    assert.equal(acceptedFailure.ok, false);
    assert.equal(acceptedFailure.accepted, true);
    await until('命令失败也已入史', () => store.panel(panel.id).chat.some(msg => msg.content === '/test-submit accepted-fails'));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal((await inspect(main)).recoveries, 0, '已入历史的失败不能又挂一份未发送稿');
    assert.equal((await inspect(main)).draft, '', '已入历史的失败不能恢复已提交的原文');
    console.log('通过真实双窗停靠、拒绝回执恢复文字图片引用、保留新输入及入史失败去重');

    const steerPanel = store.createPanel({ kind: 'chat', title: '过期插话回归' });
    store.activate(steerPanel.id);
    const steerPlacement = store.detachPanel(steerPanel.id);
    const steerSource = windowFor();
    floating.set(steerPlacement.id, steerSource);
    await seedDraftMedia(steerSource, steerPlacement.id, steerPanel.id, { shots: [photo], quotes: [quote] });
    await steerSource.loadFile(file, { query: { mode: 'floating', window: steerPlacement.id } });
    await until('插话浮窗已接管图片和引用', async () => {
      const view = await inspect(steerSource);
      return view.photos.includes(photo) && view.quotes.includes(quote.content);
    });
    const rawSteer = '  只给刚才那一轮的补充  ';
    await type(steerSource, rawSteer);
    await until('插话框已填写原稿', async () => (await inspect(steerSource)).draft === rawSteer);
    // 真实轮次自然收尾。只控制源窗收到完成广播的顺序，原生插话和停靠处理器照常执行。
    holdRunEndFor = steerSource;
    const steerPanelId = JSON.stringify(steerPanel.id);
    await evaluate(steerSource, 'void window.ensoul.chat.send(' + steerPanelId + ',"/test-submit competing")');
    await until('浮窗可给这一轮插话', () => evaluate(steerSource,
      '!!document.querySelector(".composer .send.is-steer:not(:disabled)")'));
    await until('主端轮次已经结束，源窗尚未收到完成广播', () =>
      heldRunEnd?.payload.panelId === steerPanel.id && !rpcPick('chat:outbox')(null, steerPanel.id).runId);
    await dockAfter(steerSource, 'document.querySelector(".composer .send.is-steer").click();',
      '插话后立即停靠并关闭源窗');
    const stale = await until('原生插话命中真实 stale 拒绝', () =>
      [...receipts].find(([text, result]) => text.includes(rawSteer.trim()) && result.stale)?.[1]);
    assert.equal(stale.ok, false);
    const afterSteer = rpcPick('chat:outbox')(null, steerPanel.id);
    assert.deepEqual(afterSteer.steer, []);
    assert.deepEqual(afterSteer.queue, []);
    assert.ok(!store.panel(steerPanel.id).chat.some(msg => msg.content.includes(rawSteer.trim())));
    assert.ok(stale.retainedDraftId, '过期插话的原始草稿需要跨越源窗销毁');
    const retainedSteer = await evaluate(main, 'window.ensoul.chat.getRejectedDrafts(' + steerPanelId + ')');
    assert.deepEqual(retainedSteer, [{ id: stale.retainedDraftId, draft: rawSteer, shots: [photo], quoted: [quote] }]);
    await until('停靠后可手动取回过期插话', () => evaluate(main,
      '!!document.querySelector(".is-submit-lost .handoff-lost-take:not(:disabled)")'));
    await evaluate(main, 'document.querySelector(".is-submit-lost .handoff-lost-take").click()');
    await until('过期插话文字、图片和引用原样取回', async () => {
      const view = await inspect(main);
      return view.draft === rawSteer && view.photos.includes(photo) && view.quotes.includes(quote.content) && !view.recoveries;
    });
    console.log('通过真实过期插话停靠后恢复原稿，未插入、未排队、未入史');

    const tabCloseButton = (title) => 'Array.from(document.querySelectorAll(".tab-x")).find(button=>button.getAttribute("aria-label")?.endsWith(' +
      JSON.stringify(title) + '))';
    const closeDraft = async (title, initial, rawDraft) => {
      const closing = store.createPanel({ kind: 'chat', title });
      store.patchPanel(closing.id, { draft: initial });
      store.activate(closing.id);
      windows.broadcast();
      const closeButton = tabCloseButton(title);
      await until('关闭草稿夹具已激活 ' + title, async () =>
        (await inspect(main)).draft === initial && await evaluate(main, '!!(' + closeButton + ')'));
      assert.equal(store.panel(closing.id).draft, initial);
      await evaluate(main, [
        '(()=>{const box=document.querySelector(".composer textarea");',
        'Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(box,',
        JSON.stringify(rawDraft),
        ');box.dispatchEvent(new Event("input",{bubbles:true}));',
        '(', closeButton, ').click();})()',
      ].join(''));
      await until('关闭草稿后面板已移出布局 ' + title, () => !store.panel(closing.id));
      const reopened = await evaluate(main, 'window.ensoul.panel.reopen(' + JSON.stringify(closing.id) + ')');
      return { reopened, draft: store.panel(closing.id)?.draft };
    };

    const rawCloseDraft = '  关闭前最后输入的原稿  ';
    assert.deepEqual(await closeDraft('立刻关闭的普通草稿', '旧的已同步文本', rawCloseDraft),
      { reopened: true, draft: rawCloseDraft }, '恢复归档必须带回关闭前尚未防抖同步的文字');
    assert.deepEqual(await closeDraft('仅有未同步草稿的普通会话', '', rawCloseDraft),
      { reopened: true, draft: rawCloseDraft }, '只有未同步草稿的普通会话也应可以恢复');
    console.log('通过普通聊天立即关闭、恢复归档并取回最新输入');

    const mediaPanel = store.createPanel({ kind: 'chat', title: '仅附件草稿的会话' });
    const mediaPlacement = store.detachPanel(mediaPanel.id);
    const mediaSource = windowFor();
    floating.set(mediaPlacement.id, mediaSource);
    await seedDraftMedia(mediaSource, mediaPlacement.id, mediaPanel.id, { shots: [photo], quotes: [quote] });
    await mediaSource.loadFile(file, { query: { mode: 'floating', window: mediaPlacement.id } });
    await until('附件和引用确实显示在即将关闭的浮窗', async () => {
      const view = await inspect(mediaSource);
      return view.draft === '' && view.photos.includes(photo) && view.quotes.includes(quote.content);
    });
    const mediaCloseButton = tabCloseButton(mediaPanel.title);
    let closeError;
    void evaluate(mediaSource, '(' + mediaCloseButton + ').click()').catch(error => { closeError = error; });
    await until('附件浮窗关闭且面板已归档', () => {
      if (mediaSource.isDestroyed()) return !store.panel(mediaPanel.id);
      if (closeError) throw closeError;
      return false;
    });
    const mediaId = JSON.stringify(mediaPanel.id);
    const archive = require('node:fs').readFileSync(load('store-panel-archive').closedFile(mediaPanel.id), 'utf8');
    assert.ok(!archive.includes(photo) && !archive.includes(quote.content), '未发送媒体只应在进程内保留');
    assert.equal(await evaluate(main, 'window.ensoul.panel.reopen(' + mediaId + ')'), true);
    // 带有浮窗布局的归档可以恢复出浮窗，把它停靠后用真实 Composer 检查媒体。
    store.dock(mediaPanel.id, { where: 'main', tabId: firstTabGroup(store.state.layout).id, mode: 'center' });
    store.activate(mediaPanel.id);
    windows.broadcast();
    await until('恢复的聊天继续持有图片和引用', async () => {
      const view = await inspect(main);
      return view.draft === '' && view.photos.includes(photo) && view.quotes.includes(quote.content);
    });
    console.log('通过仅媒体会话关闭和恢复，归档中没有原始媒体');

    const stowPanel = store.createPanel({ kind: 'chat', title: '即时收纳最新草稿' });
    store.patchPanel(stowPanel.id, { draft: '主进程里的旧稿' });
    store.activate(stowPanel.id);
    windows.broadcast();
    const stowId = JSON.stringify(stowPanel.id);
    await until('收纳目标和草稿框已挂载', async () =>
      (await inspect(main)).draft === '主进程里的旧稿'
      && await evaluate(main, '!!document.querySelector(".cmpfav-slot")'));
    const stowDraft = '  刚输入就拖入收纳的草稿\n原样保留  ';
    await evaluate(main, '(' + ((id, draft) => {
      const box = document.querySelector('.composer textarea');
      const tab = document.querySelector('.tab[data-panel-id="' + id + '"] .tab-select');
      const bar = document.querySelector('.cmpfav-slot').getBoundingClientRect();
      const start = tab.getBoundingClientRect();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, draft);
      box.dispatchEvent(new Event('input', { bubbles: true }));
      tab.dispatchEvent(new PointerEvent('pointerdown', {
        button: 0, bubbles: true, pointerId: 99, clientX: start.left + 4, clientY: start.top + 4,
      }));
      window.dispatchEvent(new PointerEvent('pointerup', {
        button: 0, pointerId: 99, clientX: bar.left + bar.width / 2, clientY: bar.top + bar.height / 2,
      }));
    }).toString() + ')(' + stowId + ',' + JSON.stringify(stowDraft) + ')');
    await until('真实标签拖进顶部收纳区', () => !store.panel(stowPanel.id));
    assert.equal(await evaluate(main, 'window.ensoul.components.create(' + stowId + ')'), stowPanel.id);
    assert.equal(store.panel(stowPanel.id).draft, stowDraft);
    await until('收纳恢复后显示刚才的输入', async () => (await inspect(main)).draft === stowDraft);
    console.log('通过真实标签即时拖入收纳及恢复最新草稿');

    // 真正的剪贴板事件和真实 FileReader。只拦首次起读，固定关闭或移窗发生在读取之前。
    const holdPaste = (win) => evaluate(win, '(' + ((url) => {
      const read = FileReader.prototype.readAsDataURL;
      const held = [];
      FileReader.prototype.readAsDataURL = function(file) {
        if (file.name !== 'fixture-pending.png') return read.call(this, file);
        held.push(fail => {
          if (fail) this.onerror?.(new ProgressEvent('error'));
          else read.call(this, file);
        });
      };
      window._finishPaste = (fail = false) => {
        FileReader.prototype.readAsDataURL = read;
        for (const resume of held.splice(0)) resume(fail);
      };
      const bytes = Uint8Array.from(atob(url.split(',')[1]), char => char.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'fixture-pending.png', { type: 'image/png' }));
      document.querySelector('.composer textarea').dispatchEvent(new ClipboardEvent('paste', {
        bubbles: true, cancelable: true, clipboardData: transfer,
      }));
      return held.length;
    }).toString() + ')(' + JSON.stringify(photo) + ')');
    const readingPanel = async (title, privacy = false) => {
      const panel = store.createPanel({ kind: 'chat', title, privacy });
      store.activate(panel.id);
      windows.broadcast();
      await until('读取夹具已挂载 ' + title, async () => (await inspect(main)).draft === ''
        && await evaluate(main, '!!(' + tabCloseButton(title) + ')'));
      await type(main, title);
      assert.equal(await holdPaste(main), 1);
      return panel;
    };
    const received = async (win, panelId) => {
      const view = await inspect(win);
      if (view.photos.length !== 1 || view.photos[0] !== photo) return false;
      const status = await evaluate(win, 'window.ensoul.chat.getDraftReads(' + JSON.stringify(panelId) + ')');
      return status?.pending === 0 && status.ready.length === 0;
    };
    windows.openFloating = (id) => {
      const win = windowFor();
      floating.set(id, win);
      void win.loadFile(file, { query: { mode: 'floating', window: id } });
      return win;
    };
    const readingFloat = await readingPanel('读图期间浮出');
    assert.equal(await evaluate(main, 'window.ensoul.panel.openFloat(' + JSON.stringify(readingFloat.id) + ')'), true);
    const floatedId = store.state.floating.find(item => item.root.panels?.includes(readingFloat.id)).id;
    const readingTarget = floating.get(floatedId);
    await until('目标窗已看到原草稿及读取提示', async () => (await inspect(readingTarget)).draft === readingFloat.title
      && await evaluate(readingTarget, '!!document.querySelector(".composer .send.primary:disabled")'));
    const unrelated = store.createPanel({ kind: 'chat', title: '原宿主的其他会话' });
    store.activate(unrelated.id);
    windows.broadcast();
    await until('旧宿主切到没有图片的其他会话', async () =>
      (await inspect(main)).draft === '' && await evaluate(main, '!!(' + tabCloseButton(unrelated.title) + ')'));
    await evaluate(main, 'window._finishPaste()');
    await until('浮出后原会话取回图片且只确认一次', () => received(readingTarget, readingFloat.id));
    assert.deepEqual((await inspect(main)).photos, [], '原宿主的其他会话不能收到这张图');

    const readClose = await readingPanel('读图期间关闭');
    await evaluate(main, '(' + tabCloseButton(readClose.title) + ').click()');
    await until('读图会话已归档', () => !store.panel(readClose.id));
    await evaluate(main, 'window._finishPaste()');
    assert.equal(await evaluate(main, 'window.ensoul.panel.reopen(' + JSON.stringify(readClose.id) + ')'), true);
    await evaluate(main, 'window.ensoul.panel.activate(' + JSON.stringify(readClose.id) + ')');
    await until('普通会话重新打开后收到迟到的原图', () => received(main, readClose.id));

    const pendingFloat = async (title, privacy = false) => {
      const panel = store.createPanel({ kind: 'chat', title, privacy });
      const placement = store.detachPanel(panel.id);
      const win = windows.openFloating(placement.id);
      await until('浮窗读取夹具已创建 ' + title, () =>
        evaluate(win, '!!(' + tabCloseButton(title) + ') && !!document.querySelector(".composer textarea")').catch(() => false));
      assert.equal(await holdPaste(win), 1);
      // await 同一源窗的 IPC 请求，确认 begin 已排在关闭之前。
      const status = await evaluate(win, 'window.ensoul.chat.getDraftReads(' + JSON.stringify(panel.id) + ')');
      assert.equal(status.pending, 1);
      void evaluate(win, '(' + tabCloseButton(title) + ').click()').catch(() => {});
      await until('标签已经关掉 ' + title, () => !store.panel(panel.id));
      return { panel, win, id: placement.id };
    };
    const fromClosingFloat = await pendingFloat('仅剩一个标签的浮窗读图');
    assert.ok(windows.waitingForDraftReads.has(fromClosingFloat.id), '关闭只等待读取的源窗已经退场但仍可完成');
    assert.equal(fromClosingFloat.win.isDestroyed(), false);
    void evaluate(fromClosingFloat.win, 'void window._finishPaste()').catch(() => {});
    await until('读完释放关闭的源窗', () => fromClosingFloat.win.isDestroyed());
    assert.equal(await evaluate(main, 'window.ensoul.panel.reopen(' + JSON.stringify(fromClosingFloat.panel.id) + ')'), true);
    store.dock(fromClosingFloat.panel.id, { where: 'main', tabId: firstTabGroup(store.state.layout).id, mode: 'center' });
    store.activate(fromClosingFloat.panel.id);
    windows.broadcast();
    await until('浮窗关闭后重开可取回仅有的附件', () => received(main, fromClosingFloat.panel.id));

    const privateFloat = await pendingFloat('不留痕读图会话', true);
    await until('不留痕关闭马上释放源窗', () => privateFloat.win.isDestroyed());
    assert.equal(await evaluate(main, 'window.ensoul.panel.reopen(' + JSON.stringify(privateFloat.panel.id) + ')'), false);

    await type(readingTarget, '图读失败的提示');
    assert.equal(await holdPaste(readingTarget), 1);
    await evaluate(readingTarget, 'window._finishPaste(true)');
    await until('失败后原目标提示失败且原图只保留一张', async () => await received(readingTarget, readingFloat.id)
      && await evaluate(readingTarget, '/读不出来/.test(document.querySelector(".composer-send-err.is-attach")?.textContent || "")'));
    const quitFloat = await pendingFloat('退出时仍在读图的浮窗');
    assert.ok(windows.waitingForDraftReads.has(quitFloat.id));
    app.emit('before-quit');
    windows.closeFinishedDraftWindows();
    await until('退出信号无需等待读取即可释放隐藏浮窗', () => quitFloat.win.isDestroyed());
    assert.equal(main.isVisible(), false);
    console.log('通过读取中浮出、关开、隐藏窗清理、不留痕、失败提示和退出释放');
    store.flushNow();
  } finally {
    for (const win of floating.values()) if (!win.isDestroyed()) win.destroy();
    if (!main.isDestroyed()) main.destroy();
  }
}

const entry = path.join(box, 'main.cjs');
fs.writeFileSync(entry, '(' + electronMain.toString() + ')().then(() => require("electron").app.exit(0), error => { console.error(error); require("electron").app.exit(1); });');
const env = {
  ...process.env, ENSOUL_HEADLESS: '1', ENSOUL_SOURCE_ROOT: box, ENSOUL_WORKSPACE: workspace,
  ENSOUL_SUBMIT_WINDOW_REPO: root, NODE_PATH: path.join(root, 'node_modules'),
};
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(electron, [entry], { cwd: box, env, encoding: 'utf8', windowsHide: true, timeout: 33000 });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
assert.ifError(result.error);
assert.equal(result.status, 0, '真实双窗提交失败，夹具目录 ' + box);
fs.rmSync(box, { recursive: true, force: true });
