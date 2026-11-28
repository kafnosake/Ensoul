#!/usr/bin/env node
/*
 * 「应用到对话」= 一次原子提交 —— 自检
 *
 *   node --test scripts/test-annot-drop.js
 *
 * 回归场景
 *   1. 图与说明进**同一份**请求（一条 opId），两侧各自报到；
 *   2. 两侧都就位才放行落笔，两侧都落完才回成功 ack —— **ack 才算成功**；
 *   3. 合成期间草稿换代（切会话 / 关面板 / 拖动重挂）→ 两项都不写，回 stale；
 *   4. 某一侧拒收（例如输入框还在读图）→ 不出现成功，回它给的理由；
 *   5. 同一枚 opId 幂等：重复报到、重复 go 都不会加第二遍；连点两下的第二下直接领不到。
 *
 * 被测是纯逻辑+事件（src/renderer/panel/chat/annot-drop.ts），沙箱里给一个假 window。
 *
 * 退出码：全绿 0，有红 1。
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = 'src/renderer/panel/chat/annot-drop.ts';

/** 一个够用的假 window：同步派发、记下所有发出去的事件 */
function makeBus() {
  const listeners = new Map();
  const log = [];
  const w = {
    addEventListener(name, cb) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(cb);
    },
    removeEventListener(name, cb) {
      listeners.get(name)?.delete(cb);
    },
    dispatchEvent(ev) {
      log.push(ev);
      for (const cb of [...(listeners.get(ev.type) || [])]) cb(ev);
      return true;
    },
    setTimeout(fn, ms) {
      return setTimeout(fn, ms);
    },
    clearTimeout(id) {
      clearTimeout(id);
    },
  };
  return { w, log };
}

class FakeCustomEvent {
  constructor(type, init) {
    this.type = type;
    this.detail = init && init.detail;
  }
}

/** 每个用例一份干净的模块（模块级 Map 是单例，跨用例会串味） */
function loadFresh() {
  const file = path.join(ROOT, SRC);
  const source = fs.readFileSync(file, 'utf8');
  const out = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  const { w, log } = makeBus();
  vm.runInNewContext(
    out,
    { module, exports: module.exports, require: () => ({}), window: w, CustomEvent: FakeCustomEvent, setTimeout, clearTimeout },
    { filename: file },
  );
  return { api: module.exports, w, log };
}

const REQ = 'ensoul:composer-annotate';
const GO = 'ensoul:composer-annotate-go';
const ACK = 'ensoul:composer-annotate-ack';

const PANEL = 'panel-test';

/** 造一份请求（不走 openAnnot，直接手搓等价物交给 handler 用） */
const reqOf = (over = {}) => ({
  panelId: PANEL,
  opId: 'op-1',
  gen: 7,
  expected: ['image', 'quote'],
  url: 'data:image/png;base64,AAA',
  text: '【我在图上框了 1 处】\n1. 上方中间：把天空调蓝',
  count: 1,
  ...over,
});

/* ── 1. 正常这一趟：两侧都报到 → 双方各落一次笔 → 回 ok ─────────────── */
test('正常：图与说明一起进（两条 go 各写一次），两侧落完回 ok', () => {
  const { api, w, log } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const gen = api.annotGen(PANEL);
  const req = api.openAnnot(PANEL, { url: 'u', text: 't', count: 1 }, gen);
  assert.ok(req, '应当领到一份请求');

  const written = [];
  w.addEventListener(GO, (ev) => {
    const opId = ev.detail.opId;
    if (api.claimAnnot(opId, 'image')) {
      written.push('image');
      api.doneAnnot(opId, 'image');
    }
    if (api.claimAnnot(opId, 'quote')) {
      written.push('quote');
      api.doneAnnot(opId, 'quote');
    }
  });
  const acks = [];
  w.addEventListener(ACK, (ev) => acks.push(ev.detail));

  // 两侧报到（顺序随便，谁先到都不该放行）
  assert.equal(api.readyAnnot(req, 'image'), 'ready');
  assert.equal(written.length, 0, '只到一半不许落笔');
  assert.equal(w.dispatchEvent(new FakeCustomEvent(REQ, { detail: req })), true, '占位：请求本身不发 go');
  assert.equal(log.filter((e) => e.type === GO).length, 0, '此时还不该有 go');

  assert.equal(api.readyAnnot(req, 'quote'), 'ready');
  assert.equal(log.filter((e) => e.type === GO).length, 1, '两侧齐了才派一次 go');
  assert.deepEqual(written, ['image', 'quote'], '两半各写一次');
  assert.equal(acks.length, 1);
  assert.equal(acks[0].ok, true);
  assert.equal(log.filter((e) => e.type === ACK).length, 1, '只回一枚 ack');
});

/* ── 2. 连点两下：第二条领不到（上一趟还没结算就挡） ─────────────────── */
test('连点两下：同一块面板上第二下直接领不到（不会重复添加）', () => {
  const { api } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const r1 = api.openAnnot(PANEL, { url: 'u1', text: 't1' }, api.annotGen(PANEL));
  assert.ok(r1);
  const r2 = api.openAnnot(PANEL, { url: 'u2', text: 't2' }, api.annotGen(PANEL));
  assert.equal(r2, null, '上一趟没落定，第二下必须领不到');
});

/* ── 3. go 重放 / 两侧各收多次：每样只写一次 ─────────────────────────── */
test('go 事件重放：同一枚 opId 的每一半只发一次落笔权', () => {
  const { api } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const req = api.openAnnot(PANEL, { url: 'u', text: 't' }, api.annotGen(PANEL));
  assert.equal(api.readyAnnot(req, 'image'), 'ready');
  assert.equal(api.readyAnnot(req, 'quote'), 'ready');

  assert.equal(api.claimAnnot(req.opId, 'image'), true);
  assert.equal(api.claimAnnot(req.opId, 'image'), false, '第二遍不许再写');
  assert.equal(api.claimAnnot(req.opId, 'quote'), true);
  assert.equal(api.claimAnnot(req.opId, 'quote'), false);
  // 重复报到也不会再派 go
  assert.equal(api.readyAnnot(req, 'image'), 'ready');
  assert.equal(api.doneAnnot(req.opId, 'image'), undefined);
  assert.equal(api.doneAnnot(req.opId, 'quote'), undefined);
});

/* ── 4. 合成期间切了会话（草稿换代）→ 两项都不写、回 stale ───────────── */
test('合成期间草稿换代：回 stale，且不写任何一项', () => {
  const { api, w, log } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const gen = api.annotGen(PANEL); // 发起方在**合成之前**取的世代号
  const req = api.openAnnot(PANEL, { url: 'u', text: 't' }, gen);
  assert.ok(req);

  const written = [];
  w.addEventListener(GO, (ev) => {
    if (api.claimAnnot(ev.detail.opId, 'image')) written.push('image');
  });
  const acks = [];
  w.addEventListener(ACK, (ev) => acks.push(ev.detail));

  // 合成这几百毫秒里：面板卸载重挂（切标签 / 拖成浮窗 / 切了会话）
  api.leaveAnnotDraft(PANEL);
  api.enterAnnotDraft(PANEL);

  assert.equal(acks.length, 1, '换代当场就该回 nack，别让发起方干等超时');
  assert.equal(acks[0].ok, false);
  assert.equal(acks[0].reason, 'stale');
  assert.deepEqual(written, [], '一项都不许写进新草稿');
  assert.equal(log.filter((e) => e.type === GO).length, 0);
  // 报到时也会被挡
  assert.equal(api.readyAnnot(req, 'image'), 'stale');
});

test('旧输入框迟到卸载时，新输入框的截图仍能收到；离开最后一份草稿才释放身份', () => {
  const { api } = loadFresh();
  const absent = api.annotGen(PANEL);
  api.enterAnnotDraft(PANEL);
  const old = api.annotGen(PANEL);
  api.enterAnnotDraft(PANEL);
  const current = api.annotGen(PANEL);
  const req = api.openAnnot(PANEL, { text: '新草稿的标记' }, current);
  api.leaveAnnotDraft(PANEL, old);
  assert.equal(api.annotGen(PANEL), current);
  assert.equal(api.readyAnnot(req, 'quote'), 'ready');
  api.leaveAnnotDraft(PANEL, current);
  assert.equal(api.annotGen(PANEL), absent);
  api.enterAnnotDraft(PANEL);
  assert.notEqual(api.annotGen(PANEL), old);
  assert.notEqual(api.annotGen(PANEL), current);
});

/* ── 5. 草稿拒收：不出现成功，回它给的说明 ───────────────────────────── */
test('某一侧拒收：回失败 + 理由，绝不回 ok', () => {
  const { api, w } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const req = api.openAnnot(PANEL, { url: 'u', text: 't' }, api.annotGen(PANEL));
  const acks = [];
  w.addEventListener(ACK, (ev) => acks.push(ev.detail));

  assert.equal(api.readyAnnot(req, 'image', '输入框还在读刚要加进来的图'), 'refused');
  assert.equal(acks.length, 1);
  assert.equal(acks[0].ok, false);
  assert.equal(acks[0].reason, '输入框还在读刚要加进来的图');
  // 这条已经结算，另一侧再来也没有 go、也不会写成第二轮成功
  assert.equal(api.readyAnnot(req, 'quote'), 'dup');
  assert.equal(api.claimAnnot(req.opId, 'quote'), false);
});

/* ── 6. 只给一半（没有说明 / 没有图）：只等那一半 ────────────────────── */
test('只有说明（没有图）：不等图那一侧就能落笔', () => {
  const { api, log } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const req = api.openAnnot(PANEL, { text: 'just text' }, api.annotGen(PANEL));
  assert.deepEqual([...req.expected], ['quote']);
  assert.equal(api.readyAnnot(req, 'image'), 'skip', '不含它那半 → skip，不算报到');
  assert.equal(api.readyAnnot(req, 'quote'), 'ready');
  assert.equal(log.filter((e) => e.type === GO).length, 1);
  assert.equal(api.claimAnnot(req.opId, 'quote'), true);
  assert.equal(api.doneAnnot(req.opId, 'quote'), undefined);
});

/* ── 7. 两样都没给：领不到（不发空请求） ────────────────────────────── */
test('什么都没有：openAnnot 返回 null', () => {
  const { api } = loadFresh();
  api.enterAnnotDraft(PANEL);
  assert.equal(api.openAnnot(PANEL, {}, api.annotGen(PANEL)), null);
});

/* ── 8. 超时：算失败、并顺手把这一条结算掉（不许卡住下一趟） ─────────── */
test('超时 = 失败；且结算掉，下一趟还能领', async () => {
  const { api, w } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const req = api.openAnnot(PANEL, { url: 'u', text: 't' }, api.annotGen(PANEL));
  assert.ok(req);
  // 没人接（两侧都不在）：waitAnnot 会等超时
  const res = await api.waitAnnot(req, 30);
  assert.equal(res.ok, false, '没回执不许当成功');
  assert.equal(res.reason, 'timeout');
  // 已经结算 → 这块面板不会再卡在"有一条没结算"
  const next = api.openAnnot(PANEL, { url: 'u2', text: 't2' }, api.annotGen(PANEL));
  assert.ok(next, '超时之后必须还能再提交一次');
  void w;
});

/* ── 9. 正常 routed 一趟：waitAnnot 先挂监听再派请求，同步两侧也能收到 ── */
test('waitAnnot：先挂监听再派请求 —— 同步处理的回执不会漏掉', async () => {
  const { api, w } = loadFresh();
  api.enterAnnotDraft(PANEL);
  const req = api.openAnnot(PANEL, { url: 'u', text: 't' }, api.annotGen(PANEL));
  assert.ok(req);

  // 模拟两侧：报到 + 领笔 + 落完（全程同步）
  w.addEventListener(REQ, (ev) => {
    const r = ev.detail;
    api.readyAnnot(r, 'image');
    api.readyAnnot(r, 'quote');
  });
  w.addEventListener(GO, (ev) => {
    const opId = ev.detail.opId;
    if (api.claimAnnot(opId, 'image')) api.doneAnnot(opId, 'image');
    if (api.claimAnnot(opId, 'quote')) api.doneAnnot(opId, 'quote');
  });

  const res = await api.waitAnnot(req, 1000);
  assert.equal(res.ok, true, '两侧同步回完也必须收到回执（这就是"先挂监听"的意义）');
});

/* ── 10. 静态护栏：看图器那边不许再留旧的 fire-and-forget 两条 ───────── */
test('护栏：ImageView 的 applyToChat 不再无回执地连派旧事件', () => {
  const file = path.join(ROOT, 'src/renderer/ui/ImageView.tsx');
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('const applyToChat = async');
  assert.ok(start > 0, 'applyToChat 还在吧？定位失败说明结构变了');
  const end = text.indexOf('// ── 收藏', start);
  assert.ok(end > start, '批注处理函数应在收藏动作之前结束');
  const body = text.slice(start, end);
  assert.ok(!body.includes("new CustomEvent('ensoul:composer-shot'"), '旧的 shot 派发又写回来了');
  assert.ok(!body.includes("new CustomEvent('ensoul:composer-quote'"), '旧的 quote 派发又写回来了');
  assert.ok(body.includes('waitAnnot('), '应用回执门 waitAnnot 不见了');
  assert.ok(body.includes('if (!res.ok)'), '失败分支不见了 —— 不许失败也提示成功');
});

test('护栏：两侧消费者都接了同一份请求，并各自 claim 一次', () => {
  for (const [file, part] of [
    ['src/renderer/panel/chat/Composer.tsx', 'image'],
    ['src/renderer/panel/ChatDock.tsx', 'quote'],
  ]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(text.includes('ANNOT_REQ'), `${file} 没接请求`);
    assert.ok(text.includes('readyAnnot('), `${file} 没报到`);
    assert.ok(text.includes(`claimAnnot(`), `${file} 没领落笔权`);
    assert.ok(text.includes('doneAnnot('), `${file} 没回执`);
    assert.ok(text.includes(`'${part}'`), `${file} 领的不是它那一半`);
  }
});

/* ── 11. 护栏：登记表里必须有世代判据（防以后被"简化"掉） ─────────────── */
test('护栏：annot-drop 里有世代判据与幂等位', () => {
  const text = fs.readFileSync(path.join(ROOT, SRC), 'utf8');
  assert.ok(text.includes('annotGen'), '世代号没了');
  assert.ok(text.includes('gen !==') || text.includes('gen)'), '世代对号没了');
  assert.ok(text.includes('claimed'), '每样只发一次落笔权的位没了');
  assert.ok(text.includes('goSent'), 'go 只派一次的位没了');
  assert.ok(text.includes('timeout'), '超时要算失败');
});
