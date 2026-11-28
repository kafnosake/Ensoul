#!/usr/bin/env node
/*
 * 角色卡保存只认回执 —— 自检。
 *
 *   node scripts/test-dispatch-save-confirm.js
 *
 * 验什么（对应派单 tk-89iseswv 的三条验收）：
 *   1. 命令文件写入失败 → 点保存**不许**显示成功；草稿保留；恢复后点「重试保存」重新入队，
 *      并且要等**那一次**的回执到了才转成功。
 *   2. 提交重名 → 界面显示插件回的**这一条**错误；改成唯一名、回执到了才置成功；
 *      看板换成插件真写下的那张卡后，重开这张卡读到的是新内容。
 *   3. 等回执期间继续改提示词 + 另一张卡的回执先到 → 本卡仍是请求态、最新编辑原样留着；
 *      自己那条回执到了也只说"提交的那一版存了、屏幕上这份还没存"。
 *
 * 做法同 scripts/test-clipboard-confirm.js：esbuild 打 fixture + 仓库自带的离屏 Electron
 * （.electron/<平台-架构>/）+ executeJavaScript，在真 DOM 里跑真组件，只把 fs 那一层换成假的。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel) => read(rel).replace(/\r\n/g, '\n');
/** 注释里会提到旧写法，判代码之前先剥掉 */
const codeOf = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/* ① 接线（静态）：四处都在，而且旧写法没了 ─────────────────────────── */

test('panel.tsx：点保存不再即时显示「已保存」，入队失败不再被吞', () => {
  const code = codeOf(flat('plugins/dispatch/panel.tsx'));

  assert.equal(
    /t\('已保存「\{name\}」的角色卡…'/.test(code),
    false,
    '点击那条路径上不许再直接显示「已保存」',
  );
  assert.match(code, /const saveCard = \(card: Card\)/, '保存要走 saveCard');
  assert.match(code, /onSave=\{\(\) => saveCard\(sel\)\}/, 'CardEditor 的 onSave 指向 saveCard');
  assert.match(code, /正在保存「\{name\}」的角色卡…（等插件确认）/, '入队后显示的是"等确认"，不是"已保存"');
  assert.match(code, /没等到「\{name\}」的保存确认/, '迟迟没回执要单独提示');
  assert.match(
    code,
    /function enqueue\(fs: PanelFaceProps\['fs'\], payload: Record<string, unknown>\): Promise<\{ ok: boolean; error\?: string \}>/,
    'enqueue 要把这一条的结局交回调用端',
  );
  assert.match(code, /const r = await fs\.write\(CMD/, '写盘结果要真的读出来');
  assert.match(code, /if \(!r \|\| r\.ok !== true\) return \{ ok: false/, '写盘失败不许当成功');
  assert.match(code, /const mine = chain\.then\(run, run\)/, '上一条失败不该把这一条也带下水');
  // 失败态不许 4 秒自己消失（`?` 是正则量词，得转义）
  assert.match(code, /const hold = n\.tone === 'bad' \|\| \(n\.tone === 'info' && !!n\.retry\)/, '失败/可重试的提示不许自动消失');
  assert.match(code, /noteTimer\.current = hold \? null : setTimeout/, '要用 hold 这个判据挡在计时器前面');
  assert.match(code, /retryRef\.current && retryRef\.current\(\)/, '失败提示上要有重试入口');
});

test('panel.tsx：回执按 seq 认人，草稿没被回执清空', () => {
  const code = codeOf(flat('plugins/dispatch/panel.tsx'));
  assert.match(code, /feed: \{ at: number; text: string; ok: boolean; seq\?: number \}\[\]/, 'feed 要能带 seq');
  assert.match(code, /\.filter\(\(f\) => Number\(f\.seq\) === w\.seq\)\.pop\(\)/, '只认自己那一条回执');
  assert.match(code, /const editedSince = sameCard && draftSig\(now as Card\) !== w\.sig/, '回执落地要判"这之后又改了没"');
  assert.match(code, /现在屏幕上这份还没存/, '又改了的话不许说"已保存"了事');
  // 成功回执**一个字都不许动草稿** —— 把那一段 effect 单独切出来判（整份里 setDraft 到处都是）
  const effectStart = code.indexOf('const w = saveWait.current;');
  const effectEnd = code.indexOf('}, [board?.feed]);', effectStart);
  assert.ok(effectStart > 0 && effectEnd > effectStart, '找得到"认回执"的那段 effect');
  const effect = code.slice(effectStart, effectEnd);
  assert.equal(/setDraft\(/.test(effect), false, '成功回执不许去清草稿');
  assert.equal(/setPrompt|setName/.test(effect), false, '回执也不许去改用户正在打的字');
});

test('index.js：回执带上这条命令的 seq（复用队列里的 seq，不另造协议）', () => {
  const code = codeOf(flat('plugins/dispatch/index.js'));
  assert.match(code, /function pushFeed\(text, ok = true, cmdSeq\)/, 'pushFeed 要接命令 id');
  assert.match(code, /if \(Number\.isFinite\(cmdSeq\)\) entry\.seq = Number\(cmdSeq\)/, 'seq 跟着回执写进看板');
  assert.match(code, /pushFeed\(r\.reply, r\.ok !== false, s\)/, '命令结果回执要带本条 seq');
  assert.match(code, /pushFeed\(`这一步没成：\$\{String\(\(e && e\.message\) \|\| e\)\}`, false, s\)/, '异常回执也要带 seq');
  // 业务校验一条都不许动
  for (const rule of ['找不到这张角色卡', '姓名不能为空', '已经有叫', '（路由认名字，得唯一）']) {
    assert.ok(code.includes(rule), `saveCard 的校验原话要照旧：${rule}`);
  }
});

/* ② 真组件：离屏 Electron 里挂 DispatchPanel ─────────────────────────── */

const ELECTRON = path.join(
  ROOT,
  '.electron',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);

const member = (o) => ({
  id: 'b1', name: '乙', dept: '美术组', role: 'member', avatar: '', intro: '画画', skills: ['立绘'],
  strength: '', model: 'p::m', prompt: '画图', hasPanel: false, cases: [], ...o,
});

const fixtureMock = `
(() => {
  window.__fixtureErrors = [];
  window.addEventListener('error', (e) => window.__fixtureErrors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => window.__fixtureErrors.push(String(e.reason)));

  /* 取词函数：真组件里 t 是全局的（渲染层由 plugin-i18n 挂上去）—— 这里只做占位替换 */
  window.t = (key, params) => {
    if (!params) return key;
    return String(key).replace(/\\{(\\w+)\\}/g, (m, k) => (k in params ? String(params[k]) : m));
  };

  window.__board = {
    at: 1, base: '基础提示词', baseLen: 5,
    companies: [{ id: 'co1', name: '星海', intro: '', base: '基础提示词', count: 2 }],
    depts: [{
      name: '美术组', company: 'co1', intro: '', prompt: '',
      manager: { id: 'a1', name: '阿甲', dept: '美术组', role: 'manager', avatar: '', intro: '管人',
        skills: ['派单'], strength: '', model: 'p::m', prompt: '职位', hasPanel: false, cases: [] },
      members: [${JSON.stringify(member({}))}],
    }],
    models: [{ pick: 'p::m', label: '提供方 / 模型' }],
    kits: [],
    feed: [],
    focus: null,
  };

  /* 假的 fs：写命令文件可以按场景失败；看板每跳给一份深拷贝（sig 才会跟着 feed 变） */
  window.__fsState = { writeMode: 'ok', cmds: [], writes: [] };
  window.__fs = {
    async read() { return JSON.stringify({ cmds: window.__fsState.cmds.slice() }); },
    async readJson() { return { status: 'ready', data: JSON.parse(JSON.stringify(window.__board)) }; },
    async write(rel, text) {
      window.__fsState.writes.push(text);
      if (window.__fsState.writeMode === 'fail') return { ok: false, error: 'EACCES: 模拟写盘失败' };
      try { window.__fsState.cmds = JSON.parse(text).cmds || []; } catch (e) { return { ok: false, error: String(e) }; }
      return { ok: true };
    },
    async list() { return []; },
  };

  const setNative = (el, v) => {
    const proto = Object.getPrototypeOf(el);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const noteEl = () => document.querySelector('.dp-top .dp-note');

  window.__sim = {
    writeMode(m) { window.__fsState.writeMode = m; },
    lastCmd() { const l = window.__fsState.cmds; return l.length ? l[l.length - 1] : null; },
    cmdCount() { return window.__fsState.cmds.length; },
    /** 插件那条回执进场（下一跳看板轮询就会带上它） */
    feed(entry) { window.__board.feed = window.__board.feed.slice(-4).concat([{ at: Date.now(), ok: true, text: '', ...entry }]); },
    /** 看板里的卡换成插件真写下去的那张 */
    setCard(id, patch) {
      for (const d of window.__board.depts) {
        if (d.manager && d.manager.id === id) d.manager = Object.assign({}, d.manager, patch);
        d.members = d.members.map((c) => (c.id === id ? Object.assign({}, c, patch) : c));
      }
    },
    rows() { return Array.from(document.querySelectorAll('.dp-emp')); },
    clickRow(i) { const r = window.__sim.rows()[i]; if (r) r.click(); },
    clickCompany() { const r = document.querySelector('.dp-dept-row'); if (r) r.click(); },
    nameInput() { return document.querySelectorAll('.dp-card input[type=text]')[0]; },
    name() { const e = window.__sim.nameInput(); return e ? e.value : null; },
    promptBox() { return document.querySelector('.dp-card textarea.prompt'); },
    prompt() { const e = window.__sim.promptBox(); return e ? e.value : null; },
    setName(v) { setNative(window.__sim.nameInput(), v); },
    setPrompt(v) { setNative(window.__sim.promptBox(), v); },
    setDuty(v) { setNative(document.querySelectorAll('.dp-create input[type=text]')[1], v); },
    save() { const b = document.querySelector('.dp-card-foot .dp-primary'); if (!b) return false; b.click(); return true; },
    saveBtn() { return Boolean(document.querySelector('.dp-card-foot .dp-primary')); },
    note() { const n = noteEl(); return n ? n.textContent : null; },
    noteBad() { const n = noteEl(); return n ? n.className.indexOf('bad') >= 0 : false; },
    retry() { const b = document.querySelector('.dp-retry'); if (!b) return false; b.click(); return true; },
    hasRetry() { return Boolean(document.querySelector('.dp-retry')); },
  };
})();
`;

const fixtureRenderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import DispatchPanel from ${JSON.stringify(path.join(ROOT, 'plugins/dispatch/panel.tsx').replace(/\\/g, '/'))};

createRoot(document.getElementById('root')).render(
  <DispatchPanel panel={{ id: 'p1', title: '调度中心' }} fs={window.__fs} />,
);
window.__ready = true;
`;

function electronMain() {
/* eslint-disable no-undef */
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

app.setName('ensoul-dispatch-save-confirm-test');
app.setPath('userData', path.join(__dirname, 'userData'));
app.disableHardwareAcceleration();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const resultFile = path.join(__dirname, 'result.json');
/** 看板 1.5 秒一跳地读回来 —— 每条回执进场后要等过一跳才算落到界面上 */
const POLL = 1750;
let window;
let timeout;

async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^https?:/.test(d.url) }));
  window = new BrowserWindow({
    width: 1200, height: 760, show: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
  });
  window.webContents.on('console-message', (_e, _l, m) => console.log(m));
  await window.loadFile(path.join(__dirname, 'fixture.html'));
  const js = (code) => window.webContents.executeJavaScript(code);
  for (let i = 0; i < 60; i++) {
    if (await js('Boolean(window.__ready)')) break;
    await delay(50);
  }
  assert.equal(await js('Boolean(window.__ready)'), true, 'DispatchPanel mounts');
  await delay(POLL / 2); // 等第一跳看板读回来，组织树铺开

  const reports = [];

  /* ── 验收 1：命令文件写不进去 → 不许显示成功；草稿保留；恢复后能重试 ── */
  await js(`window.__sim.writeMode('fail'); window.__sim.clickRow(1)`);
  await delay(150);
  assert.equal(await js('window.__sim.name()'), '乙', '点开的是成员那张卡');
  await js(`window.__sim.setPrompt('第一版提示词')`);
  await delay(80);
  await js(`window.__sim.save()`);
  await delay(250);
  let snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), prompt: window.__sim.prompt(), retry: window.__sim.hasRetry(), cmds: window.__sim.cmdCount() })`);
  assert.equal(snap.bad, true, '写盘失败要出红态');
  assert.match(snap.note, /没写进队列/, '要说清是哪一步失败');
  assert.match(snap.note, /EACCES/, '把系统那句原话带出来');
  assert.equal(/已保存/.test(snap.note), false, '写盘失败时一个字都不许说已保存');
  assert.equal(snap.prompt, '第一版提示词', '草稿（提示词）原样留着');
  assert.equal(snap.retry, true, '要给出重试入口');
  assert.equal(snap.cmds, 0, '命令一个都没进队列');

  await js(`window.__sim.writeMode('ok'); window.__sim.retry()`);
  await delay(250);
  snap = await js(`({ n: window.__sim.cmdCount(), cmd: window.__sim.lastCmd(), note: window.__sim.note(), retry: window.__sim.hasRetry() })`);
  assert.equal(snap.n, 1, '点重试才真的入队了一次');
  assert.equal(snap.cmd.cmd, 'saveCard');
  assert.equal(snap.cmd.prompt, '第一版提示词', '重试用的是现在屏幕上那份草稿');
  assert.match(snap.note, /正在保存/, '入队之后是"等确认"，不是成功');
  assert.equal(/已保存/.test(snap.note), false, '入队成功不等于存上了');
  // 这次的回执到了才允许说存上
  await js(`window.__sim.feed({ text: '「乙」的角色卡已保存 —— 下一轮起生效。', ok: true, seq: ${await js('window.__sim.lastCmd().seq')} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), retry: window.__sim.hasRetry(), prompt: window.__sim.prompt() })`);
  assert.equal(snap.bad, false, '回执到了才转成功态');
  assert.match(snap.note, /角色卡已保存/);
  assert.equal(snap.retry, false, '成功后不该还挂着重试');
  assert.equal(snap.prompt, '第一版提示词', '成功也不清草稿');
  reports.push({ scenario: 'write-fail-then-retry', note: snap.note, cmds: snap.n });

  /* ── 验收 2：重名被插件拒 → 显示这一条错误；改成唯一名才成功；重开卡读到新内容 ── */
  await js(`window.__sim.setName('阿甲')`);
  await delay(100);
  await js(`window.__sim.save()`);
  await delay(250);
  const dupSeq = await js('window.__sim.lastCmd().seq');
  await js(`window.__sim.feed({ text: '已经有叫「阿甲」的人了（路由认名字，得唯一）', ok: false, seq: ${dupSeq} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), name: window.__sim.name(), retry: window.__sim.hasRetry() })`);
  assert.equal(snap.bad, true, '重名要出红态');
  assert.match(snap.note, /没存上/, '失败要明说没存上');
  assert.match(snap.note, /已经有叫「阿甲」的人了/, '要把插件那句原话摆出来');
  assert.equal(snap.name, '阿甲', '名字那一栏还是用户填的那个（草稿没被清）');
  assert.equal(snap.retry, true, '失败要能重试');

  await js(`window.__sim.setName('丙'); window.__sim.setPrompt('第二版提示词')`);
  await delay(100);
  await js(`window.__sim.save()`);
  await delay(250);
  const okSeq = await js('window.__sim.lastCmd().seq');
  // 这一条先到的是**别人**的（seq 差一截）—— 本卡不许转成功
  await js(`window.__sim.feed({ text: '「阿甲」的角色卡已保存 —— 下一轮起生效。', ok: true, seq: ${okSeq + 5} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad() })`);
  assert.equal(/已保存/.test(snap.note || ''), false, '别的卡的回执不许算到这张头上');
  assert.match(snap.note, /正在保存/, '本卡仍是请求态');

  await js(`window.__sim.feed({ text: '「丙」的角色卡已保存 —— 下一轮起生效。', ok: true, seq: ${okSeq} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), name: window.__sim.name(), prompt: window.__sim.prompt(), retry: window.__sim.hasRetry() })`);
  assert.equal(snap.bad, false, '自己的成功回执到了才转绿');
  assert.match(snap.note, /角色卡已保存/, '显示插件回来的那句');
  assert.equal(snap.retry, false, '成功后不该还挂着重试');
  assert.equal(snap.name, '丙');
  assert.equal(snap.prompt, '第二版提示词', '成功也没清用户的草稿');
  reports.push({ scenario: 'dup-name-then-fixed', note: snap.note, name: snap.name });

  // 「重新打开角色卡能读到新内容」—— 看板换成插件真写下去的那张卡，切走再切回来
  await js(`window.__sim.setCard('b1', { name: '丙', prompt: '第二版提示词' })`);
  await delay(POLL + 400);
  await js(`window.__sim.clickCompany()`);
  await delay(250);
  await js(`window.__sim.clickRow(1)`);
  await delay(250);
  snap = await js(`({ name: window.__sim.name(), prompt: window.__sim.prompt() })`);
  assert.equal(snap.name, '丙', '重开的卡读到的就是新名字');
  assert.equal(snap.prompt, '第二版提示词', '重开的卡读到的就是新提示词');
  reports.push({ scenario: 'reopen-reads-new', name: snap.name, prompt: snap.prompt });

  /* ── 验收 3：等回执期间继续改 + 别的回执先到 → 本卡不许被标成已保存 ── */
  await js(`window.__sim.setPrompt('第三版提示词')`);
  await delay(100);
  await js(`window.__sim.save()`);
  await delay(250);
  const mySeq = await js('window.__sim.lastCmd().seq');
  await js(`window.__sim.setPrompt('第三版提示词 + 又改了')`);
  await delay(100);
  await js(`window.__sim.feed({ text: '「阿甲」的角色卡已保存 —— 下一轮起生效。', ok: true, seq: ${mySeq + 7} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), prompt: window.__sim.prompt() })`);
  assert.equal(/已保存/.test(snap.note || ''), false, '别人的回执不许把本卡标成已保存');
  assert.match(snap.note, /正在保存/, '本卡仍是请求态');
  assert.equal(snap.prompt, '第三版提示词 + 又改了', '这期间的最新编辑原样留着');

  // 自己那条终于到了：但屏幕这份又被改过 —— 只认"提交那一版存了"
  await js(`window.__sim.feed({ text: '「丙」的角色卡已保存 —— 下一轮起生效。', ok: true, seq: ${mySeq} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), prompt: window.__sim.prompt(), retry: window.__sim.hasRetry() })`);
  assert.match(snap.note, /提交的那一版已保存/, '要说清存下去的是哪一版');
  assert.match(snap.note, /现在屏幕上这份还没存/, '屏幕这份还没存必须说出来');
  assert.equal(snap.bad, false, '这不算失败（那一版确实存了）');
  assert.equal(snap.prompt, '第三版提示词 + 又改了', '最新编辑一个字都不许被回执清掉');
  assert.equal(snap.retry, true, '给一颗"再存一次"');

  // 再存一次：这次中间没改，回执到了就是干干净净的成功
  await js(`window.__sim.retry()`);
  await delay(250);
  const finalSeq = await js('window.__sim.lastCmd().seq');
  await js(`window.__sim.feed({ text: '「丙」的角色卡已保存 —— 下一轮起生效。', ok: true, seq: ${finalSeq} })`);
  await delay(POLL);
  snap = await js(`({ note: window.__sim.note(), bad: window.__sim.noteBad(), prompt: window.__sim.prompt() })`);
  assert.equal(snap.bad, false);
  assert.match(snap.note, /角色卡已保存/);
  assert.equal(snap.prompt, '第三版提示词 + 又改了', '这次存的就是屏幕上这份，草稿照旧不动');
  reports.push({ scenario: 'stale-other-receipt', note: '别人的回执被忽略；自己的只认提交那一版' });

  // 从顶栏进入，失败保留草稿，收到自己的成功回执才离开新建表单。
  await js("document.querySelector('.dp-add-person').click()");
  await delay(80);
  await js("window.__sim.setName('采编'); window.__sim.setDuty('提取编号'); window.__sim.save()");
  await delay(120);
  const create = await js('window.__sim.lastCmd()');
  assert.equal(create.cmd, 'addAgent');
  assert.equal(create.openPanel, false);
  assert.equal(create.intro, '提取编号');
  assert.equal(create.prompt, undefined);
  await js("window.__sim.feed({ok:false, text:'同名', seq:" + create.seq + "})");
  await delay(POLL);
  assert.equal(await js('window.__sim.name()'), '采编');
  assert.equal(await js("document.querySelector('.dp-create [role=alert]').textContent"), '同名');
  await js("window.__sim.setName('新采编'); window.__sim.save()");
  await delay(120);
  const retryCreate = await js('window.__sim.lastCmd()');
  await js("const d=window.__board.depts[0]; d.members.push({...d.members[0],id:'fixture-new',name:'新采编',dept:d.name,intro:'提取编号',prompt:''}); window.__sim.feed({ok:true,text:'已创建',seq:" + retryCreate.seq + "})");
  await delay(POLL);
  assert.equal(await js("Boolean(document.querySelector('.dp-create'))"), false);
  assert.equal(await js('window.__sim.name()'), '新采编');
  reports.push({ scenario: 'create-employee-confirmed' });

  const errors = await js(`window.__fixtureErrors`);
  assert.deepEqual(errors, [], '页面里不该有未处理异常');

  fs.writeFileSync(resultFile, JSON.stringify({ ok: true, reports }, null, 2));
  clearTimeout(timeout);
  window.destroy();
  app.quit();
}

timeout = setTimeout(() => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'dispatch save-confirm test timed out' }));
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
}, 150000);

run().catch(async (error) => {
  fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error) }));
  clearTimeout(timeout);
  if (window && !window.isDestroyed()) window.destroy();
  process.exitCode = 1;
  app.quit();
});
/* eslint-enable no-undef */
}

test('真组件：DispatchPanel 逐场景验保存回执（写盘失败 / 重名拒绝 / 别人的回执不冒领）', () => {
  assert.ok(fs.existsSync(ELECTRON), '仓库自带的离屏 Electron 运行时要在（.electron/<平台-架构>/）');
  assert.ok(fs.existsSync(path.join(ROOT, 'node_modules', 'esbuild')), 'esbuild 要在（npm install）');
  const esbuild = require('esbuild');
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-dispatch-save-'));
  esbuild.buildSync({
    stdin: { contents: fixtureRenderer, resolveDir: ROOT, sourcefile: 'dispatch-save-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(
    path.join(box, 'fixture.html'),
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
<style>html,body,#root{margin:0;height:100%;} .dp-note.bad{color:#c00}</style>
</head><body><div id="root"></div><script>${fixtureMock}</script><script src="bundle.js"></script></body></html>`,
  );
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(ELECTRON, [path.join(box, 'main.cjs')], {
    cwd: box, env, encoding: 'utf8', timeout: 180000, windowsHide: true,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const reportFile = path.join(box, 'result.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (!report || !report.ok) {
    throw new Error(JSON.stringify({ box, status: r.status, report, output: out.slice(-4000) }, null, 2));
  }
  fs.rmSync(box, { recursive: true, force: true });
  console.log('角色卡保存回执全过：' + JSON.stringify(report.reports));
});
