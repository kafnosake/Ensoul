#!/usr/bin/env node
/*
 * 后端回执对账 —— 自检（插件这一头）。
 *
 *   node scripts/test-dispatch-save-seq.js
 *
 * 验的是 `pushFeed` 那条接线真的跑得出结果，而不只是源码里长得对：
 *   1. 写进一条 saveCard 命令 → 看板 feed 最后一条是成功回执，**seq 与本条命令一致**，卡上提示词真改了；
 *   2. 再写一条重名的 saveCard → 回执 ok:false（插件原话照旧），**seq 也一致**，卡上名字一个字没动。
 *
 * 全程只在临时目录里跑（真名册、真卡、真命令队列，都是临时造的一份），
 * 不碰工作区、不碰应用资料目录，跑完自己删干净。做法同 scripts/test-engines-*.js 那类
 * 假宿主自检：手搓一个最小 api，插件照常 setup。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/** 插件在模块顶层就取词（真跑时主进程先挂 t）—— 这里补一个占位的 */
globalThis.t = (key, params) => {
  if (!params) return String(key);
  return String(key).replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
};

const noop = () => {};
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-save-seq-'));
const ws = path.join(box, 'ws');
const write = (rel, text) => {
  const p = path.join(ws, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof text === 'string' ? text : JSON.stringify(text), 'utf8');
};
const readJson = (rel) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ws, rel), 'utf8'));
  } catch {
    return null;
  }
};

/* 最小名册 + 两张卡（一张经理、一张成员） */
write('.ensoul/state/dispatch.json', { depts: [{ name: '美术组', company: 'co1', manager: 'a1', members: ['b1'] }] });
write('.ensoul/state/companies/co1.json', { id: 'co1', name: '星海', intro: '', base: '' });
write('.ensoul/state/agents/a1.json', { id: 'a1', name: '阿甲', dept: '美术组', role: 'manager', intro: '', skills: [], strength: '', model: 'p::m', prompt: '', avatar: '' });
write('.ensoul/state/agents/b1.json', { id: 'b1', name: '乙', dept: '美术组', role: 'member', intro: '', skills: [], strength: '', model: 'p::m', prompt: '', avatar: '' });

const api = new Proxy(
  {
    workspace: ws,
    dataPath: (rel) => path.join(ws, rel),
    log: noop,
    models: () => [{ key: 'p', label: 'P', models: [{ id: 'm', name: 'M' }] }],
    panels: () => [],
    tasks: { get: () => null, list: () => [] },
    allPluginTools: () => [],
    allParams: () => [],
    panelsOf: () => [],
    send: () => Promise.resolve(),
    createPanel: () => ({ id: 'x' }),
    live: {},
  },
  { get: (target, key) => (key in target ? target[key] : noop) },
);

const plugin = require(path.join(ROOT, 'plugins', 'dispatch', 'index.js'));
plugin.setup(api);

const TICK_MS = 900; // 插件每 300ms 看一次命令队列，等三跳足够

/** 写一条命令，等它被消费，回看板最后一条回执 */
function fire(cmd) {
  write('.ensoul/state/dispatch.cmd.json', { cmds: [cmd] });
  return new Promise((resolve) => setTimeout(() => resolve(readJson('.ensoul/state/dispatch.board.json')), TICK_MS));
}

(async () => {
  try {
    const seq1 = Date.now() * 1000;
    let board = await fire({
      seq: seq1, panelId: 'p1', cmd: 'saveCard', id: 'b1',
      name: '乙', intro: '', skills: '', strength: '', model: 'p::m', prompt: '新提示词', avatar: '', kits: [],
    });
    const ok = (board.feed || []).slice(-1)[0];
    assert.equal(Number(ok.seq), seq1, '成功回执要带本条命令的 seq');
    assert.equal(ok.ok, true, '这一条该是成功');
    assert.match(ok.text, /角色卡已保存/, '回执是插件自己那句原话');
    assert.equal(readJson('.ensoul/state/agents/b1.json').prompt, '新提示词', '卡真的写下去了');

    const seq2 = seq1 + 1;
    board = await fire({
      seq: seq2, panelId: 'p1', cmd: 'saveCard', id: 'b1',
      name: '阿甲', intro: '', skills: '', strength: '', model: 'p::m', prompt: 'x', avatar: '', kits: [],
    });
    const bad = (board.feed || []).slice(-1)[0];
    assert.equal(Number(bad.seq), seq2, '业务拒绝的回执也要带本条 seq');
    assert.equal(bad.ok, false, '重名要如实回 ok:false');
    assert.match(bad.text, /已经有叫「阿甲」的人了/, '校验原话照旧');
    assert.equal(readJson('.ensoul/state/agents/b1.json').name, '乙', '被拒的这次不许动卡');

    console.log('后端回执对账全过：', JSON.stringify({ ok: { seq: ok.seq, text: ok.text.slice(0, 24) }, bad: { seq: bad.seq, text: bad.text } }));
    fs.rmSync(box, { recursive: true, force: true });
  } catch (e) {
    console.error(String((e && e.stack) || e));
    fs.rmSync(box, { recursive: true, force: true });
    process.exitCode = 1;
  }
})();
