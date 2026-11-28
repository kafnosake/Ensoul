const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const page = `
window.__emptyGlob = () => ({});
localStorage.setItem('ensoul_sidebar_expanded', 'true');
const panel = (id) => ({ id, kind: 'chat', title: id, status: 'idle', createdAt: 100, look: {} });
const workspace = (root) => ({
  workspace: root, panels: { 'p-a':panel('p-a'), 'p-b':panel('p-b') }, models:{}, status:{}, commands:[], floating:[],
  layout: { type:'tabs', id:'main', panels:['p-a','p-b'], active:'p-a' },
});
const storageSet = Storage.prototype.setItem;
const counts = { askState:0, asks:0, closed:0, seen:0 };
Storage.prototype.setItem = function (key, val) {
  if (key === 'ensoul_sidebar_seen') counts.seen++;
  return storageSet.call(this, key, val);
};
const intervals = new Map();
let next = -1;
const setIntervalOriginal = window.setInterval.bind(window);
const clearIntervalOriginal = window.clearInterval.bind(window);
window.setInterval = (callback, delay, ...args) => {
  if (delay !== 1000) return setIntervalOriginal(callback, delay, ...args);
  intervals.set(--next, () => callback(...args));
  return next;
};
window.clearInterval = (id) => id < 0 ? intervals.delete(id) : clearIntervalOriginal(id);
let askCallback;
const noop = () => () => {};
window.fixture = {
  counts, asks: [], breakRead: false, initial: workspace('workspace-a'),
  scope: (name) => window.fixture.renderWorkspace(workspace(name)),
  tick: () => { for (const callback of intervals.values()) callback(); },
  emitAsk: () => askCallback?.({panelId:'p-a',ask:window.fixture.asks[0]?.ask ?? null}),
  pinOffline: () => {
    localStorage.setItem('ensoul_sidebar_starred', JSON.stringify(['offline']));
    window.fixture.remount();
  },
};
window.ensoul = {
  workspace:{get:async () => window.fixture.initial,onState:noop},
  fs:{readJson:async()=>({status:'missing'}),read:async()=>''},
  chat:{
    running:async()=>[],onRunning:noop,
    onAsk:(callback)=>{askCallback=callback;return ()=>{if(askCallback===callback) askCallback=undefined;};},
    askState:async()=>{counts.askState++;return {ask:null};},
    asks:async (detailed)=>{
      counts.asks++;
      if(detailed!==true || window.fixture.breakRead) throw new Error('暂未取得批量快照');
      return window.fixture.asks;
    },
  },
  closed:{list:async()=>{counts.closed++;return [{id:'offline',title:'真实归档标题',kind:'chat'}];}},
  ui:{onLang:noop},
};
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SidebarMonitor } from './src/renderer/shell/SidebarMonitor';
function Fixture() {
  const [workspace, setWorkspace] = React.useState(window.fixture.initial);
  const [key, setKey] = React.useState(0);
  window.fixture.renderWorkspace = setWorkspace;
  window.fixture.remount = () => setKey(k => k + 1);
  return <SidebarMonitor key={key} ws={workspace} onHide={() => {}} />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`;

function electronMain() {
  const { app, BrowserWindow, session } = require('electron');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const profile = path.join(__dirname, 'profile');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.commandLine.appendSwitch('disable-background-networking');
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest((request, respond) =>
      respond({ cancel: !['file:', 'data:'].includes(new URL(request.url).protocol) }));
    const win = new BrowserWindow({ show:false, width:650, height:560, webPreferences:{
      offscreen:true, contextIsolation:true, sandbox:true, backgroundThrottling:false,
    } });
    const js = (code) => win.webContents.executeJavaScript(code);
    const wait = async (expression) => {
      for (let retry=0; retry<100; retry++) {
        if (await js(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('等待侧栏状态超时：' + expression);
    };
    const ask = (view) => js('fixture.asks = ' + JSON.stringify(view ? [{panelId:'p-a',ask:view}] : []));
    const badge = "document.querySelector('[data-panel-id=\"p-a\"] .sbm-badge.is-ask')";
    try {
      await win.loadFile(path.join(__dirname, 'fixture.html'));
      await wait('document.querySelectorAll(".sbm-item").length === 2');
      assert.equal(await js('fixture.counts.asks'), 1, '首拍使用一份批量确认快照');
      assert.equal(await js('fixture.counts.askState'), 0);
      assert.equal(await js('fixture.counts.closed'), 0);
      assert.equal(await js('fixture.counts.seen'), 1, '首次已有可见面板要建立水位');

      for (let i = 2; i <= 5; i++) {
        await js('fixture.tick()');
        await wait('fixture.counts.asks === ' + i);
      }
      assert.deepEqual(await js('fixture.counts'), { asks:5, askState:0, closed:0, seen:1 });

      await ask({text:'表单问题',confirm:'确认',cancel:'取消',questions:[{id:'one',question:'选择你的选项'}]});
      await js('fixture.emitAsk()');
      await wait(badge + '?.textContent === "?"');

      await js('fixture.breakRead = true; fixture.tick()');
      await wait(badge + '?.classList.contains("is-stale")');

      await ask(null);
      await js('fixture.breakRead = false; fixture.tick()');
      await wait('!' + badge);

      await ask({text:'换工作区前的确认',confirm:'确认',cancel:'取消'});
      await js('fixture.emitAsk()');
      await wait('Boolean(' + badge + ')');
      await ask(null);
      await js('fixture.breakRead = true; fixture.scope("workspace-b")');
      await wait('!' + badge);

      await js('fixture.breakRead = false; fixture.pinOffline()');
      await wait('Array.from(document.querySelectorAll(".sbm-name")).some(node => node.textContent === "真实归档标题")');
      assert.equal(await js('fixture.counts.closed'), 1, '有离线收藏才需要历史索引');
    } finally {
      win.destroy();
    }
    app.exit(0);
  }).catch((error) => { console.error(error); app.exit(1); });
}

test('侧栏空闲只批量读取确认，无离线收藏不读归档，未读水位稳定不写', { timeout: 25000 }, async (t) => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-sidebar-idle-'));
  t.after(() => {
    assert.equal(path.dirname(box), path.resolve(os.tmpdir()));
    assert.ok(path.basename(box).startsWith('ensoul-sidebar-idle-'));
    fs.rmSync(box, {recursive:true,force:true});
  });
  isolateTestProfile(box);
  process.env.ENSOUL_WORKSPACE = path.join(box, 'workspace');
  fs.mkdirSync(process.env.ENSOUL_WORKSPACE);
  const root = path.resolve(__dirname,'..');
  const bin = path.join(root,'.electron',process.platform + '-' + process.arch,
    process.platform==='win32' ? 'electron.exe' : process.platform==='darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
  await require('esbuild').build({
    stdin:{contents:renderer,resolveDir:root,loader:'tsx'},platform:'browser',bundle:true,outfile:path.join(box,'bundle.js'),
    define:{'import.meta.glob':'__emptyGlob','process.env.NODE_ENV':'"production"'},loader:{'.css':'empty'},logLevel:'error',
  });
  fs.writeFileSync(path.join(box,'fixture.html'), '<meta charset="utf-8"><div id="root"></div><script src="page.js"></script><script src="bundle.js"></script>');
  fs.writeFileSync(path.join(box,'page.js'),page);
  const main = path.join(box,'main.cjs');
  fs.writeFileSync(main, '(' + electronMain.toString() + ')();');
  const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
  try {
    await promisify(execFile)(bin, [main], {env,windowsHide:true,timeout:21000});
  } catch (error) {
    assert.fail(error.stderr || error.message);
  }
});
