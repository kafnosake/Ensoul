'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MainShell } from './src/renderer/shell/MainShell';
import { FloatingShell } from './src/renderer/shell/FloatingShell';
import { t } from './src/renderer/core/i18n';
import './src/renderer/ui/styles.css';
window.t = t;
createRoot(document.getElementById('root')).render(
  location.hash ? <FloatingShell windowId="float" /> : <MainShell />,
);
`;

function mockApi() {
  const { ipcRenderer } = require('electron');
  window.__emptyGlob = () => ({});
  const tabs = (id, ids) => ({ type: 'tabs', id, panels: ids, active: ids[0] });
  const split = (id, direction, children) => ({ type: 'split', id, direction, children, ratio: 0.5 });
  const main = split('main-split', 'row', [
    tabs('main-left', ['a', 'b']),
    split('main-column', 'column', [tabs('main-right', ['c']), tabs('main-bottom', ['d'])]),
  ]);
  const workspace = {
    workspace: 'fixture', layout: main, models: {}, commands: [], widgets: [],
    componentRefs: ['cmp', 'cmp2'].map(id => ({ id, name: id, pinned: true, kind: 'text' })),
    floating: [{ id: 'float', root: tabs('float-tabs', ['a', 'b']) }],
    panels: Object.fromEntries(['a', 'b', 'c', 'd'].map(id => [id, {
      id, kind: id === 'd' ? 'chat' : id === 'c' ? 'editor' : 'text', title: 'Panel ' + id, status: 'idle', look: {},
      chat: [],
      draft: id === 'd' ? '保留草稿' : undefined,
      spec: { body: id === 'd' ? 'messages' : id === 'c' ? 'code' : 'text', text: id, actions: [], fields: [] },
    }])),
  };
  const workspaceListeners = new Set();
  const broadcastWorkspace = () => {
    for (const callback of workspaceListeners) callback(structuredClone(workspace));
  };
  const methods = {
    workspace: {
      get: async () => structuredClone(workspace),
      onState(callback) { workspaceListeners.add(callback); return () => workspaceListeners.delete(callback); },
    },
    panel: {
      close: async id => {
        const reply = await ipcRenderer.invoke('close-panel', id);
        if (reply?.ok) {
          const commit = () => {
            const group = location.hash ? workspace.floating[0].root : main.children[0];
            group.panels = group.panels.filter(panelId => panelId !== id);
            if (group.active === id) group.active = group.panels[0] ?? null;
            broadcastWorkspace();
          };
          if (reply.holdLayout) window.commitCloseLayout = commit;
          else commit();
        }
        return reply;
      },
      activate: async id => {
        ipcRenderer.send('operation', 'panel.activate', [id]);
        const group = location.hash ? workspace.floating[0].root : main.children[0];
        group.active = id;
        broadcastWorkspace();
        return true;
      },
    },
    chat: {
      running: async () => [], askState: async () => ({ ask: null }), liveState: async () => null,
      getRejectedDrafts: async () => [],
    },
    ui: { getZoom: async () => 1, captureRect: async () => ({ ok: false }) },
    window: { probeCursor: () => ipcRenderer.invoke('probe') },
    components: { list: async () => workspace.componentRefs },
  };
  const namespace = group => new Proxy(methods[group] || {}, {
    get(obj, key) {
      if (obj[key]) return obj[key];
      if (group === 'chat' && ['claimDraftMedia', 'setDraftMedia', 'getDraftReads'].includes(key)) return undefined;
      if (String(key).startsWith('on')) return () => () => {};
      return (...args) => {
        if (['dock', 'panel', 'window', 'components'].includes(group)) {
          ipcRenderer.send('operation', group + '.' + String(key), args);
        }
        return Promise.resolve(key === 'list' ? [] : key !== 'isLive');
      };
    },
  });
  const groups = {};
  window.ensoul = new Proxy({ mode: location.hash ? 'float' : 'main' }, {
    get(obj, group) { return obj[group] ?? (groups[group] ??= namespace(group)); },
  });
  localStorage.setItem('ensoul_show_monitor', 'false');
  localStorage.setItem('ensoul_show_right_rail', 'false');
  window.patchFixturePanel = (id, patch) => {
    Object.assign(workspace.panels[id], patch);
    broadcastWorkspace();
  };
  window.nextFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  window.point = (selector) => {
    const el = document.querySelector(selector);
    if (!el) throw new Error('Missing drag target ' + selector);
    const rect = el.getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2];
  };
  window.pointer = (type, selector, coords, id = 1) => {
    const [clientX, clientY] = coords;
    const event = new PointerEvent('pointer' + type, {
      bubbles: true, cancelable: true, button: 0, buttons: type === 'up' || type === 'cancel' ? 0 : 1,
      pointerId: id, pointerType: 'mouse', isPrimary: id === 1, clientX, clientY,
    });
    (selector ? document.querySelector(selector) : window).dispatchEvent(event);
  };
}

async function runElectron() {
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  const operations = [];
  const pendingCloses = [];
  ipcMain.handle('close-panel', (_event, id) => new Promise(resolve => pendingCloses.push({ id, resolve })));
  ipcMain.on('operation', (_, name, args) => operations.push({ name, args }));
  let resolveFirstProbe;
  let probeCount = 0;
  ipcMain.handle('probe', () => {
    probeCount += 1;
    return probeCount === 1 ? new Promise(resolve => { resolveFirstProbe = resolve; }) : null;
  });

  const open = async (hash) => {
    const window = new BrowserWindow({ show: false, width: 1000, height: 650, webPreferences: {
      offscreen: true, backgroundThrottling: false, nodeIntegration: true, contextIsolation: false,
    } });
    window.webContents.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
    await window.loadFile(path.join(__dirname, 'index.html'), { hash });
    const execute = source => window.webContents.executeJavaScript(source);
    const devtools = window.webContents.debugger;
    devtools.attach('1.3');
    execute.press = async (key, code, windowsVirtualKeyCode) => {
      const params = { key, code, windowsVirtualKeyCode };
      await devtools.sendCommand('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' });
      if (key === 'Enter') {
        await devtools.sendCommand('Input.dispatchKeyEvent', { ...params, type: 'char', text: '\r' });
      }
      await devtools.sendCommand('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
    };
    execute.type = text => devtools.sendCommand('Input.insertText', { text });
    execute.mouse = (type, x, y, options = {}) => devtools.sendCommand(
      'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...options },
    );
    execute.click = async (x, y) => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await execute.mouse(type, x, y);
      }
    };
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await execute('Boolean(document.querySelector(".tab[data-panel-id=a]"))')) return execute;
      await delay(25);
    }
    throw new Error('窗口未挂载 ' + hash);
  };

  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] },
    ({ url }, reply) => reply({ cancel: !/^(file|data):/.test(url) }));
  const main = await open('');
  const float = await open('floating');
  const waitFor = async (label, condition) => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const result = await condition();
      if (result) return result;
      await delay(15);
    }
    throw new Error(label);
  };

  const addGap = (execute, groupId) => execute(`(() => {
    const group = document.querySelector('[data-tab-id="${groupId}"]');
    return group.querySelector('.tab-add').getBoundingClientRect().left
      - [...group.querySelectorAll('.tabs .tab')].at(-1).getBoundingClientRect().right;
  })()`);
  for (const [execute, groupId] of [[main, 'main-right'], [main, 'main-left'], [float, 'float-tabs']]) {
    const gap = await addGap(execute, groupId);
    assert.ok(gap >= 0 && gap <= 8, `新建按钮应紧贴末尾标签：${groupId} 相距 ${gap}px`);
  }
  await main('patchFixturePanel("c", { title: "需要省略的长标签".repeat(30) })');
  await waitFor('长标签没有更新', () => main('document.querySelector("[data-panel-id=c] .tab-title").textContent.startsWith("需要省略")'));
  const longGap = await addGap(main, 'main-right');
  await main('patchFixturePanel("c", { title: "Panel c" }); nextFrame()');

  // 靠近按钮上沿按下，停一拍再抬手。位置偏移会把抬手送到背景上。
  const reveal = '.right-rail-reveal';
  const before = await main('document.querySelector("' + reveal + '").getBoundingClientRect().toJSON()');
  const x = before.right - 6;
  const y = before.top + 4;
  await main.mouse('mouseMoved', x, y, { button: 'none' });
  await main.mouse('mousePressed', x, y, { buttons: 1 });
  await delay(180);
  const pressedY = await main('document.querySelector("' + reveal + '").getBoundingClientRect().top');
  await main.mouse('mouseReleased', x, y);
  await main('nextFrame()');
  const railOpened = await main('!!document.querySelector(".ebchat")');
  if (railOpened) {
    await main.click(...await main('point(".ebchat-x")'));
    await waitFor('右栏收起后应恢复展开按钮', () => main('!!document.querySelector("' + reveal + '")'));
    assert.equal(await main('document.querySelector("' + reveal + '").getBoundingClientRect().top'), before.top);
  }

  // 当前选中的是没有对话的文件面板。Alt 引用应当进入本窗口唯一可用的对话。
  const source = '.tab[data-panel-id=c] .tab-select';
  const destination = '.panel-surface[data-panel-id=d] .composer';
  await waitFor('聊天输入框未挂载', () => main('!!document.querySelector(' + JSON.stringify(destination + ' textarea') + ')'))
    .catch(async error => { throw new Error(error.message + ': ' + await main('document.querySelector("[data-tab-id=main-bottom] .tabs-body").innerHTML.slice(0, 1200)')); });
  const markFileTab = async () => {
    await main('document.querySelector(' + JSON.stringify(source) + ').focus()');
    const box = await main('document.querySelector(' + JSON.stringify(source) + ').getBoundingClientRect().toJSON()');
    await main.mouse('mousePressed', box.left - 1, box.top, { buttons: 1, modifiers: 1 });
    await main.mouse('mouseMoved', box.right + 1, box.bottom, { buttons: 1, modifiers: 1 });
    await main.mouse('mouseReleased', box.right + 1, box.bottom, { modifiers: 1 });
    const [markX, markY] = await waitFor('Alt 拖选没有产生候选框', () => main(
      `document.querySelector('.ensoul-mark-box') && point('.ensoul-mark-box')`,
    ));
    await main.click(markX, markY);
    await waitFor('没能勾选标签作为引用', () => main('!!document.querySelector(".ensoul-mark-num")'));
    await main.click(...await main('point(".ensoul-mark-btn.is-primary")'));
    await main('nextFrame()');
  };
  await markFileTab();
  const marker = await main(`({
    quote: document.querySelector(${JSON.stringify(destination + ' .quote-badge-text')})?.title || '',
    draft: document.querySelector(${JSON.stringify(destination + ' textarea')}).value,
    status: document.querySelector('.ensoul-mark-hint')?.textContent || '',
  })`);
  console.log('操作回归', JSON.stringify({ longGap, rightRailButtonShift: pressedY - before.top, railOpened, marker }));
  assert.ok(longGap >= 0 && longGap <= 8, '截断长标题后，新建按钮仍应紧邻该标签');
  assert.ok(Math.abs(pressedY - before.top) < 1, '按住右栏展开按钮时位置应固定');
  assert.equal(railOpened, true, '点击按钮边缘也能展开右栏');
  assert.match(marker.quote, /Panel c/, marker.status || '引用应进入唯一可用的对话');
  assert.equal(marker.draft, '保留草稿', '插入引用保留输入框原有内容');
  const sibling = '.panel-surface[data-panel-id=a] .composer';
  const fieldOf = selector => 'document.querySelector(' + JSON.stringify(selector + ' textarea') + ')';
  const quotesIn = selector => 'document.querySelectorAll(' + JSON.stringify(selector + ' .quote-badge') + ').length';
  await main('patchFixturePanel("a", { look: { showChat: true } })');
  await waitFor('第二个聊天输入框未挂载', () => main('!!' + fieldOf(sibling)));
  await main(fieldOf(sibling) + '.focus()');
  await markFileTab();
  assert.equal(await main(quotesIn(sibling)), 1, '两个输入框可用时使用最近编辑的对话');
  assert.equal(await main(quotesIn(destination)), 1, '另一块对话的草稿不会收到这次引用');
  await main('patchFixturePanel("a", { look: {} }); nextFrame()');

  const measure = async (execute, sequence) => {
    operations.length = 0;
    await execute(`(async () => {
      const a = '.tab[data-panel-id=a]';
      const b = ${execute === main ? "'[data-tab-id=main-right] .tab[data-panel-id=c]'" : "'.tab[data-panel-id=b]'"};
      const [from, to] = [point(a), point(b)];
      ${sequence}
      await nextFrame();
    })()`);
    return operations.filter(operation => ['dock.drop', 'panel.activate', 'panel.tear', 'window.endDrag'].includes(operation.name));
  };
  const fast = 'pointer("down", a, from); pointer("move", null, to); pointer("up", null, to);';
  const cancel = 'pointer("down", a, from); pointer("move", null, to); await nextFrame(); pointer("cancel", null, to);';
  const changed = 'pointer("down", a, from); pointer("move", null, to); await nextFrame(); pointer("up", null, from);';
  const mismatched = 'pointer("down", a, from); pointer("move", null, to); await nextFrame(); pointer("up", null, to, 2);';
  const release = 'pointer("up", null, to);';
  const report = {};
  for (const [name, execute] of [['main', main], ['float', float]]) {
    report[name] = {
      fast: await measure(execute, fast),
      cancel: await measure(execute, cancel),
      changed: await measure(execute, changed),
      mismatched: await measure(execute, mismatched),
      release: await measure(execute, release),
    };
  }
  operations.length = 0;
  await float(`(async () => {
    const grip = '.float-grip';
    const [x, y] = point(grip);
    pointer('down', grip, [x, y]);
    pointer('move', null, [x + 25, y]);
    pointer('cancel', null, [x + 25, y]);
    await nextFrame();
    pointer('down', grip, [x, y]);
    pointer('move', null, [x + 25, y]);
    pointer('up', null, [x + 25, y]);
    await nextFrame();
  })()`);
  const whole = operations.map(({ name, args }) => [name, ...args]);
  assert.deepEqual(whole, [
    ['window.beginDrag'], ['window.endDrag', true],
    ['window.beginDrag'], ['window.moveDrag'], ['window.endDrag', false],
  ], '整窗取消只结束会话，正常快抬补发最终坐标');

  operations.length = 0;
  await main(`(async () => {
    const source = '.cmpfav-item[data-cmp-id=cmp] button';
    const outside = [innerWidth + 8, 100];
    pointer('down', source, point(source));
    pointer('move', null, outside);
    await nextFrame();
    pointer('cancel', null, outside);
    pointer('down', source, point(source), 2);
    pointer('move', null, outside, 2);
    await nextFrame();
  })()`);
  assert.equal(probeCount, 1, '首轮跨窗口探测正在等待响应');
  resolveFirstProbe({ target: 'main', hit: { bar: true, barIndex: 1, rect: {} } });
  await main(`(async () => {
    await nextFrame();
    pointer('up', null, [innerWidth + 8, 100], 2);
    await nextFrame();
  })()`);
  assert.ok(!operations.some(({ name }) => name === 'components.reorder'), '旧的探测响应不能重排下一轮手势的组件');

  operations.length = 0;
  const gutterMotion = await main(`(async () => {
    document.documentElement.dataset.fxMotion = 'off';
    const steps = [['.gutter-row', 'ArrowRight', 0], ['.gutter-column', 'ArrowDown', 1]];
    const deltas = [];
    for (const [selector, key, axis] of steps) {
      const before = point(selector)[axis];
      document.querySelector(selector).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await nextFrame();
      deltas.push(point(selector)[axis] - before);
    }
    return deltas;
  })()`);
  assert.ok(gutterMotion.every(delta => delta > 0), 'Right/Down 分别向右下移动实际分隔线');
  assert.deepEqual(operations.filter(({ name }) => name === 'dock.setRatio').map(({ args }) => args.slice(0, 2)),
    [['main-split', 0.52], ['main-column', 0.52]]);
  console.log(JSON.stringify({ ...report, whole, probeCount, gutterMotion }, null, 2));
  assert.equal(report.main.fast[0]?.args[1]?.tabId, 'main-right');
  assert.equal(report.main.changed[0]?.args[1]?.tabId, 'main-left', '抬手位置优先于上一帧预览');
  for (const result of Object.values(report)) {
    assert.deepEqual(result.fast.map(operation => operation.name), ['dock.drop'], '帧回调前松手仍按真实落点放下');
    assert.deepEqual(result.cancel, [], '取消不提交落点，也不激活标签');
    assert.deepEqual(result.mismatched, [], '另一个指针松手时当前拖拽继续');
    assert.deepEqual(result.release.map(operation => operation.name), ['dock.drop'], '原指针松手时完成拖拽');
  }
  for (const [host, execute] of [['main', main], ['floating', float]]) {
    const a = '.tab[data-panel-id=a]';
    const b = '.tab[data-panel-id=b]';
    const panelActions = () => operations.filter(({ name }) => name.startsWith('panel.'));
    operations.length = 0;
    assert.equal(await execute('document.querySelector(' + JSON.stringify(a + ' .tab-select') + ').tabIndex'), 0);
    await execute('document.querySelector(' + JSON.stringify(a + ' .tab-x') + ').focus()');
    await execute.press('Tab', 'Tab', 9);
    assert.equal(await execute('document.activeElement.closest(".tab")?.dataset.panelId === "b"'), false,
      host + ' 的 Tab 不会跳到未选中标签的关闭按钮或聊天按钮');
    await execute('document.querySelector(' + JSON.stringify(a + ' .tab-select') + ').focus()');
    await execute.press('ArrowRight', 'ArrowRight', 39);
    assert.equal(await execute('document.activeElement.textContent.trim()'), 'Panel b',
      host + ' 的方向键能浏览同一组的其他标题');
    assert.deepEqual(panelActions(), [], host + ' 的方向键只移动焦点');
    assert.equal(await execute('document.querySelector(".tab.is-on").dataset.panelId'), 'a');
    assert.equal(await execute(`document.activeElement.matches(':focus-visible') &&
      getComputedStyle(document.activeElement, '::after').borderBottomWidth === '2px'`), true,
      host + ' 的键盘焦点有可见的下划线');
    await execute.press('Enter', 'Enter', 13);
    await execute('nextFrame()');
    assert.deepEqual(panelActions(), [{ name: 'panel.activate', args: ['b'] }], host + ' 的 Enter 只切换一次');
    assert.equal(await execute('document.activeElement.getAttribute("aria-pressed")'), 'true');
    assert.equal(await execute('document.querySelector(".tab.is-on").dataset.panelId'), 'b');

    operations.length = 0;
    await execute('document.querySelector(' + JSON.stringify(a + ' button[aria-pressed]') + ').focus()');
    await execute.press(' ', 'Space', 32);
    await execute('nextFrame()');
    assert.deepEqual(panelActions(), [{ name: 'panel.activate', args: ['a'] }], host + ' 的 Space 只切换一次');
    assert.equal(await execute('document.querySelector(".tab.is-on").dataset.panelId'), 'a');

    operations.length = 0;
    await execute.click(...await execute('point(' + JSON.stringify(b + ' .tab-title') + ')'));
    await execute('nextFrame()');
    assert.deepEqual(panelActions(), [{ name: 'panel.activate', args: ['b'] }], host + ' 的鼠标点击只切换一次');
  }
  const selector = id => '.tab[data-panel-id=' + id + ']';
  const closeButton = id => selector(id) + ' .tab-x';
  const textBox = '[data-tab-id=main-right] textarea.body-code';
  const clickOn = async (execute, css) => execute.click(...await execute('point(' + JSON.stringify(css) + ')'));
  const focusIs = css => main('document.activeElement.matches(' + JSON.stringify(css) + ')');
  const closeRequest = async id => {
    const pending = await waitFor('没有收到关闭请求 ' + id, () => pendingCloses[0]);
    assert.equal(pending.id, id);
    return pendingCloses.shift().resolve;
  };

  await clickOn(main, closeButton('b'));
  const failClose = await closeRequest('b');
  await waitFor('点击关闭按钮应该先拿到焦点', () => focusIs(closeButton('b')));
  failClose({ ok: false, kept: true, reason: 'archive-write-failed' });
  await waitFor('关闭失败的提示未显示', () => main('Boolean(document.querySelector(".panel-close-notice"))'));
  assert.equal(await focusIs(closeButton('b')), true, '关闭失败仍保留关闭按钮的焦点');

  await clickOn(main, closeButton('b'));
  const delayedClose = await closeRequest('b');
  await clickOn(main, textBox);
  await waitFor('另一组编辑器应收到原生点击焦点', () => focusIs(textBox));
  delayedClose({ ok: true, closed: true });
  await waitFor('标签未关闭', () => main('!document.querySelector(".tab[data-panel-id=b]")'));
  await main('nextFrame()');
  assert.equal(await focusIs(textBox), true, '迟到的关闭回执不能把焦点从另一组编辑器抢走');
  await main.type(' continued');
  assert.match(await main('document.querySelector(' + JSON.stringify(textBox) + ').value'), /continued/,
    '关闭回执之后的真实键入必须继续进入此前选择的编辑器');

  await clickOn(main, closeButton('a'));
  const closeBeforeLayout = await closeRequest('a');
  closeBeforeLayout({ ok: true, closed: true, holdLayout: true });
  await waitFor('关闭回执未先于布局到达', () => main('Boolean(window.commitCloseLayout)'));
  await main('nextFrame()');
  assert.equal(await focusIs(closeButton('a')), true, '旧标签仍在 DOM 时不能提前移动焦点');
  await clickOn(main, textBox);
  await waitFor('布局等待期间编辑器应拿到焦点', () => focusIs(textBox));
  await main('window.commitCloseLayout()');
  await waitFor('关闭布局未到达', () => main('!document.querySelector(".tab[data-panel-id=a]")'));
  await main('nextFrame()');
  assert.equal(await focusIs(textBox), true, '布局晚到也不能从已经开始编辑的位置夺回焦点');

  // 键盘关闭仍在同组：有相邻标题则接回标题，只剩一个时接到组的新建按钮。
  const floatFocusIs = selector => float('document.activeElement.matches(' + JSON.stringify(selector) + ')');
  await float('document.querySelector(' + JSON.stringify(closeButton('b')) + ').focus()');
  await float.press('Enter', 'Enter', 13);
  const closeWithNeighbor = await closeRequest('b');
  closeWithNeighbor({ ok: true, closed: true });
  await waitFor('同组相邻标签没有接回键盘焦点', () => floatFocusIs(selector('a') + ' .tab-select'));
  await float.press('Tab', 'Tab', 9);
  await waitFor('Tab 没有进入当前标签的操作按钮', () => floatFocusIs(selector('a') + ' .tab-chat'));
  await float.press('Tab', 'Tab', 9);
  await waitFor('Tab 没有进入当前标签的关闭按钮', () => floatFocusIs(closeButton('a')));
  await float.press('Enter', 'Enter', 13);
  const closeLast = await closeRequest('a');
  closeLast({ ok: true, closed: true });
  await waitFor('关闭同组最后一个标签时新建按钮没有接回键盘焦点', () => floatFocusIs('.tab-add'));
  console.log('通过关闭失败原位、异步回执不打断编辑和同组键盘焦点恢复');
  app.exit(0);
}

async function run() {
  const box = await fs.mkdtemp(path.join(os.tmpdir(), 'ensoul-dock-pointer-'));
  const source = '(' + mockApi.toString() + ')();';
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, loader: 'tsx' }, bundle: true,
    platform: 'browser', loader: { '.png': 'dataurl', '.webp': 'dataurl', '.svg': 'dataurl' },
    define: { 'import.meta.glob': '__emptyGlob' },
    outfile: path.join(box, 'bundle.js'), logLevel: 'error',
  });
  await Promise.all([
    fs.writeFile(path.join(box, 'mock.js'), source),
    fs.writeFile(path.join(box, 'main.cjs'), '(' + runElectron.toString() + ')().catch(error => { console.error(error); require("electron").app.exit(1); });'),
    fs.writeFile(path.join(box, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="bundle.css"><div id="root"></div><script src="mock.js"></script><script src="bundle.js"></script>'),
  ]);
  const name = process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin'
    ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(path.join(root, '.electron', process.platform + '-' + process.arch, name), [path.join(box, 'main.cjs')], {
    env, cwd: box, windowsHide: true, stdio: 'inherit', timeout: 30000,
  });
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(exit, 0, box);
}

run().catch(error => { console.error(error); process.exitCode = 1; });
