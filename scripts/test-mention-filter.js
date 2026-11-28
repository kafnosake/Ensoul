const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const esbuild = require('esbuild');

/*
 * `#` / `@` 名单的**筛选与排序** —— 纯数据那一层（`src/renderer/panel/mention-filter.ts`）。
 *
 * 验证内部 id 不参与匹配，零命中时返回空列表，以及中文全拼和首字母匹配。
 */
const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'src', 'renderer', 'panel', 'mention-filter.ts');
const TRIGGER_ENTRY = path.join(ROOT, 'src', 'renderer', 'panel', 'chat', 'mention-trigger.ts');

/** 把 TS 现编译成 CJS 再跑 —— 不依赖有没有先 build 过 */
function loadFilter(entry) {
  const out = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    write: false,
    logLevel: 'silent',
  });
  const code = out.outputFiles[0].text;
  const mod = { exports: {} };
  const req = createRequire(entry);
  const fn = new Function('module', 'exports', 'require', code);
  fn(mod, mod.exports, req);
  return mod.exports;
}

const { panelCandidates, agentCandidates } = loadFilter(ENTRY);
const { caretRef, mentionPickerAction } = loadFilter(TRIGGER_ENTRY);

/** 一份跟 workspace 同形的面板表（只带筛选用得上的字段） */
function wsWith(panels, extra = {}) {
  return {
    panels,
    floating: [],
    widgets: [],
    layout: { type: 'tabs', panels: Object.keys(panels), active: Object.keys(panels)[0] },
    ...extra,
  };
}

const panels = {
  'panel-a1': { id: 'panel-a1', title: '新面板', kind: 'chat' },
  'panel-demo4xy-1ec': { id: 'panel-demo4xy-1ec', title: '组件清单核对', kind: 'chat' },
  'panel-z9': { id: 'panel-z9', title: '调度样例', kind: 'dispatch' },
  'panel-q8': { id: 'panel-q8', title: 'ZETA高清样例', kind: 'chat' },
  'panel-x7': { id: 'panel-x7', title: '重力图示', kind: 'chat' },
};
const ws = wsWith(panels);

/* ── 1. id 不参与筛选 ─────────────────────────────────────────────── */
{
  // 只出现在内部 id 中的字符不参与匹配。
  for (const q of ['4', '9', '8', '7', '-', 'demo', 'panel', 'ec']) {
    const hit = panelCandidates(ws, q, 'panel-a1');
    assert.equal(hit.length, 0, `「${q}」是从 id 里来的，不该筛出任何面板，却得到 ${hit.map((c) => c.title).join('/')}`);
  }
  // 反过来的那半条：明文命中照常
  const hit = panelCandidates(ws, '调度', 'panel-a1');
  assert.deepEqual(hit.map((c) => c.title), ['调度样例']);
}

/* ── 2. 零命中返回空（界面靠它收起名单） ────────────────────────── */
{
  const wsAgents = {
    ...ws,
    mentionables: [
      { kind: 'dept', id: '插图组', name: '插图组', hint: '绘制示例', group: '示例星桥工作室' },
      { kind: 'preset', id: 'researcher', name: 'researcher', hint: '查资料', group: '分身预设' },
    ],
  };
  // `@` 打一个字对不上：空。两个键同一个判据。
  assert.equal(agentCandidates(wsAgents, 'zzzz').length, 0);
  assert.equal(panelCandidates(ws, 'zzzz', 'panel-a1').length, 0);
  // 空查询给全部（刚敲下那个键，人要看"有哪些"）
  assert.equal(agentCandidates(wsAgents, '').length, 2);
  assert.equal(panelCandidates(ws, '', 'panel-a1').length, 5);
}

/* ── 3. 拼音：全拼、首字母都通 ───────────────────────────────────── */
{
  // 全拼
  const full = panelCandidates(ws, 'zujian', 'panel-a1');
  assert.equal(full[0]?.title, '组件清单核对', `全拼 zujian 应命中组件清单核对，得到 ${full.map((c) => c.title).join('/')}`);

  // 首字母
  for (const [q, want] of [
    ['xmb', '新面板'],
    ['ddyl', '调度样例'],
    ['zjqdhd', '组件清单核对'],
  ]) {
    const hit = panelCandidates(ws, q, 'panel-a1');
    assert.equal(hit[0]?.title, want, `首字母 ${q} 该命中「${want}」，得到 ${hit.map((c) => c.title).join('/')}`);
  }

  // 半截全拼（人打着打着就停了）
  const half = panelCandidates(ws, 'xiao', 'panel-a1');
  assert.equal(half.length, 0, 'xiao 不该命中（没有哪个标题念这个）');
  const half2 = panelCandidates(ws, 'diaodu', 'panel-a1');
  assert.equal(half2[0]?.title, '调度样例');

  // 多音字「重」按拼音表的 zhòng 匹配。
  const zhong = panelCandidates(ws, 'zhongli', 'panel-a1');
  assert.equal(zhong[0]?.title, '重力图示', `zhongli 应命中重力图示，得到 ${zhong.map((c) => c.title).join('/')}`);

  // 单字母不参与拼音（只有明文算）：一块面板名字里恰好有字母 'a' 才算
  // 类型名不含 a/b/c，以免它本身匹配筛选内容。
  const one = { panels: { p: { id: 'p', title: '新面板', kind: 'editor' } }, floating: [], widgets: [],
    layout: { type: 'tabs', panels: ['p'], active: 'p' } };
  assert.equal(panelCandidates(one, 'a', 'x').length, 0, '单字母 a 不该因为拼音命中「新面板」');
  assert.equal(panelCandidates(one, 'x', 'x').length, 0, '单字母 x 也不该命中（xmb 的第一个字母）');
}

/* ── 4. 混着英文的名字：明文与全拼都认 ──────────────────────────── */
{
  // 英文字母和中文全拼可以混合匹配。
  const mixed = panelCandidates(ws, 'zeta', 'panel-a1');
  assert.equal(mixed[0]?.title, 'ZETA高清样例');
  const mixedPinyin = panelCandidates(ws, 'zetagaoqing', 'panel-a1');
  assert.equal(mixedPinyin[0]?.title, 'ZETA高清样例', `zetagaoqing 应命中，得到 ${mixedPinyin.map((c) => c.title).join('/')}`);
}

/* ── 5. 名字优先于说明（@ 那一路） ──────────────────────────────── */
{
  const wsAgents = {
    ...ws,
    mentionables: [
      { kind: 'dept', id: '插图组', name: '插图组', hint: 'researcher 可协助', group: '示例星桥工作室' },
      { kind: 'preset', id: 'researcher', name: 'researcher', hint: '查资料', group: '分身预设' },
    ],
  };
  // 两边都能命中 resc，但名字命中的那个要排前面
  const hit = agentCandidates(wsAgents, 'res');
  assert.equal(hit[0]?.name, 'researcher', `名字命中该排在前，得到 ${hit.map((m) => m.name).join('/')}`);
}

/* ── 6. 排序：开头命中 > 中间命中 ────────────────────────────────── */
{
  const many = {
    'p1': { id: 'p1', title: '旧面板', kind: 'chat' },
    'p2': { id: 'p2', title: '面板工坊', kind: 'chat' },
    'p3': { id: 'p3', title: '新面板', kind: 'chat' },
  };
  const w = { panels: many, floating: [], widgets: [], layout: { type: 'tabs', panels: ['p1', 'p2', 'p3'], active: 'p1' } };
  const hit = panelCandidates(w, '面板', 'x');
  // 「面板工坊」开头就是「面板」；「旧面板」/「新面板」在中间 —— 开头那个要第一
  assert.equal(hit[0]?.title, '面板工坊', `开头命中该排第一，得到 ${hit.map((c) => c.title).join('/')}`);
  assert.equal(hit.length, 3);
}

/* ── 7. 光标编辑中的 @/# 候选 ──────────────────────────────────── */
{
  const triggerAt = (sample) => {
    const caret = sample.indexOf('|');
    return caretRef(sample.slice(0, caret) + sample.slice(caret + 1), caret);
  };

  for (const sample of [
    '联系 alice@|example.com',
    '联系 alice@example.com|',
    '打开 https://example.test/doc#|overview',
    '打开 example.test#overview|',
    '查看 C:\\notes\\@|draft.txt',
    '查看 notes/#draft|',
    '查看 @docs/README|',
    '查看 @README.md|',
    '查看 @"资料 @|草稿 #1.md"',
    '查看 #|面板:「收件箱」',
    '交给 @|部门:「运维」',
    '交给 @预设:「东区 @| 运维」',
    '交给 @rev|iew 后再继续',
  ]) {
    assert.equal(triggerAt(sample), null, `${sample} 不应开启候选或占用选词键`);
  }

  for (const [sample, key, query] of [
    ['first @rev|', '@', 'rev'],
    ['first @rev| and then', '@', 'rev'],
    ['换行\n@|', '@', ''],
    ['请@审|', '@', '审'],
    ['查看#面板|，然后修改', '#', '面板'],
  ]) {
    const start = sample.lastIndexOf(key);
    assert.deepEqual(triggerAt(sample), { key, query, start, end: sample.indexOf('|') }, sample);
  }

  for (const [key, action] of [['ArrowUp', 'previous'], ['ArrowDown', 'next'], ['Tab', 'pick']]) {
    assert.equal(mentionPickerAction(key, 0), null, `空名单时 ${key} 仍归正文`);
    assert.equal(mentionPickerAction(key, 1), action, `有候选时 ${key} 操作候选`);
  }
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'z']) {
    assert.equal(mentionPickerAction(key, 1), null, `${key} 始终归正文`);
  }
}

console.log('mention-filter: 全部通过');
