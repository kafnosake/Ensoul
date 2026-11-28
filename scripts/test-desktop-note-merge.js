/*
 * 桌面便签「定点合并」的回归测试。
 *
 *   npm run build:main && node --test scripts/test-desktop-note-merge.js
 *
 * 守的是什么：便签失焦保存从前把**渲染时那一整份配置**深拷贝、改一段文本、整份回写。
 * 于是同面板别的组件在这期间被改过（时钟标题、新加节点）就会被旧快照盖掉；
 * 便签一个字都没改、只是失焦，也会写一趟盘。现在改成
 * 「只有真变更才提交 + 主进程按节点定点合并」，这里逐条钉住它：
 *
 *   ① 便签输入后、失焦之前先改同面板时钟标题，随后提交便签 → 双方改动都保留；
 *   ② 未修改就失焦 → 一个字都不写（面板 updatedAt 不动、盘上内容不变）；
 *   ③ 便签节点已被移除 → 不复活它，回 missing；
 *   ④ 同一张便签被别处先改 → 回 conflict，盘上保持别处那一版（调用方留草稿）；
 *   ⑤ 附带：类型已变（note → text）不去硬改、mergeSpec 只动点名的字段。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-desktop-note-'));
const userData = path.join(box, 'userData');
fs.mkdirSync(userData, { recursive: true });
process.env.ENSOUL_WORKSPACE = path.join(box, 'ws');
fs.mkdirSync(process.env.ENSOUL_WORKSPACE, { recursive: true });
// 从源码树里跑时启动器会带着它，它会让 paths.ts 去读真实源码树 —— 隔离必须清掉
delete process.env.ENSOUL_SOURCE_ROOT;

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: {
    app: { getAppPath: () => path.join(box, 'app'), getPath: () => userData, getVersion: () => 'test' },
  },
};
globalThis.t = (text) => text;

const { mergeNoteText, mergeSpec } = require('../dist/shared/desktop-note');
const { store } = require('../dist/main/store');

test.after(() => {
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-desktop-note-'));
  fs.rmSync(box, { recursive: true, force: true });
});

/** 一份"时钟 + 便签"的组合组件 —— 正是建议书说的高风险形态 */
const compose = (clockTitle, noteText) =>
  JSON.stringify({
    protocol: 'ensoul.desktop-ui.v1',
    root: {
      component: 'column',
      props: {},
      children: [
        { component: 'clock', props: { title: clockTitle } },
        { component: 'note', props: { text: noteText } },
      ],
    },
  });

/* ── ⑤ 纯逻辑：只动这一格，别处一个字不动 ─────────────────────────── */

test('定点合并只改 path 指向的那一个节点，文档其余部分逐字不动', () => {
  const before = compose('上午', '旧便签');
  const r = mergeNoteText(before, [1], '新便签', '旧便签');
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  const after = JSON.parse(r.text);
  assert.deepEqual(after.root.children[1].props, { text: '新便签' });
  assert.deepEqual(after.root.children[0].props, { title: '上午' }, '时钟一个字节都不该动');
  assert.equal(after.protocol, 'ensoul.desktop-ui.v1');
  assert.deepEqual(after.root.children.length, 2, '节点数不变（不新增、不删除）');
});

test('没改字时回 changed:false，且回带原文（逐字相同，不做 JSON 规范化）', () => {
  const before = '{"protocol":"ensoul.desktop-ui.v1",  "root":{"component":"note","props":{"text":"一样的"}}}';
  const r = mergeNoteText(before, [], '一样的', '一样的');
  assert.equal(r.ok, true);
  assert.equal(r.changed, false);
  assert.equal(r.text, before, '原文必须原样回给调用方 —— 它靠这个决定"不用写盘"');
});

test('节点没了 / 类型变了 / 基线对不上，三种都明确报原因且不改任何东西', () => {
  const doc = compose('上午', '旧便签');
  assert.equal(mergeNoteText(doc, [5], 'x', null).reason, 'missing');
  const changed = JSON.stringify({
    protocol: 'ensoul.desktop-ui.v1',
    root: { component: 'column', props: {}, children: [{ component: 'clock', props: {} }, { component: 'text', props: { text: '被换掉了' } }] },
  });
  const kind = mergeNoteText(changed, [1], 'x', null);
  assert.equal(kind.ok, false);
  assert.equal(kind.reason, 'kind-changed');
  assert.equal(kind.current, '被换掉了', '回带那一格此刻的真值，界面拿它说人话');
  const conflict = mergeNoteText(compose('上午', '别处先改了'), [1], '我的草稿', '旧便签');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'conflict');
  assert.equal(conflict.current, '别处先改了');
  assert.equal(mergeNoteText(compose('上午', '旧便签'), [], 'x', null).reason, 'kind-changed', '根节点是 column，不是便签');
});

test('mergeSpec 只认点名的字段，undefined 不算"要清空"', () => {
  const current = { body: 'messages', systemPrompt: 'S', actions: [{ id: 'a', label: 'A', prompt: 'p' }], fields: [], text: 'T1' };
  const merged = mergeSpec(current, { text: 'T2' });
  assert.deepEqual(merged, { ...current, text: 'T2' }, '没点名的字段取当前真源');
  assert.equal(mergeSpec(current, { text: undefined }), null, 'undefined 不是一次改动');
  assert.equal(mergeSpec(current, {}), null);
  assert.equal(mergeSpec(current, null), null);
});

/* ── ①②③④ 真 store：判据全在主进程这一侧 ────────────────────────── */

function deskPanel(specText) {
  const panel = store.createPanel({ kind: 'desktop-ui', title: '桌面组件', spec: { ...{ body: 'messages', systemPrompt: '', actions: [], fields: [] }, text: specText } });
  return panel;
}

test('验收①②：先改时钟标题、再提交便签 —— 双方改动都保留', () => {
  const id = deskPanel(compose('上午', '旧便签')).id;

  // ① 同面板别的组件在便签编辑期间被改（走老的 panel:patch 那一跳）
  assert.equal(store.patchPanel(id, { spec: { text: compose('下午', '旧便签') } }).spec.text, compose('下午', '旧便签'));

  // 随后便签失焦提交 —— 调用方手里的快照还是"上午"那一份，主进程必须只动这一段
  const r = store.patchDesktopNote(id, [1], '新便签', '旧便签');
  assert.equal(r.ok, true);
  const after = JSON.parse(store.panel(id).spec.text);
  assert.equal(after.root.children[0].props.title, '下午', '时钟那次改动不许被旧快照盖掉');
  assert.equal(after.root.children[1].props.text, '新便签');

  // ② 没改字就失焦：连盘都不写（updatedAt 不动、内容不变）
  store.flushNow();
  const stamp = store.panel(id).updatedAt;
  const snapshot = store.panel(id).spec.text;
  const idle = store.patchDesktopNote(id, [1], '新便签', '新便签');
  assert.equal(idle.ok, true);
  assert.equal(idle.changed, false);
  assert.equal(store.panel(id).updatedAt, stamp, '没改字不该动 updatedAt（那会连带触发一次界面刷新）');
  assert.equal(store.panel(id).spec.text, snapshot);
});

test('验收③：便签节点已被移除 —— 不复活它', () => {
  const id = deskPanel(compose('上午', '旧便签')).id;
  // 别处把这一个子节点删掉了（只剩时钟）
  store.patchPanel(id, {
    spec: { text: JSON.stringify({ protocol: 'ensoul.desktop-ui.v1', root: { component: 'column', props: {}, children: [{ component: 'clock', props: { title: '上午' } }] } }) },
  });
  const r = store.patchDesktopNote(id, [1], '我的草稿', '旧便签');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing');
  const after = JSON.parse(store.panel(id).spec.text);
  assert.equal(after.root.children.length, 1, '不许因为一次失焦就把删掉的节点写回来');
  assert.equal(after.root.children[0].component, 'clock');
});

test('验收④：同一张便签被别处先改 —— 报冲突、盘上保持别处那一版', () => {
  const id = deskPanel(compose('上午', '旧便签')).id;
  // 同一字段在提交草稿之前已被另一端更新。
  store.patchPanel(id, { spec: { text: compose('上午', '别处的版本') } });
  const r = store.patchDesktopNote(id, [1], '我的草稿', '旧便签');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'conflict');
  assert.equal(r.current, '别处的版本', '回带真值，界面才能说清"被改成了什么"');
  const after = JSON.parse(store.panel(id).spec.text);
  assert.equal(after.root.children[1].props.text, '别处的版本', '冲突时一个字都不许写');

  // 用户按「用我的」：不带基线 = 明确要覆盖这一格（仍只改这一段，不整份回退）
  const forced = store.patchDesktopNote(id, [1], '我的草稿', null);
  assert.equal(forced.ok, true);
  const merged = JSON.parse(store.panel(id).spec.text);
  assert.equal(merged.root.children[1].props.text, '我的草稿');
  assert.equal(merged.root.children[0].props.title, '上午');
});

test('没改字之外：patch payload 里 spec 只带 text 时，别的 spec 字段取当前真源', () => {
  const id = deskPanel(compose('上午', '旧便签')).id;
  store.patchPanel(id, { spec: { systemPrompt: '别人写的提示词' } });
  // desktop_ui 工具那条路的写法：只报 text / actions / fields
  const merged = store.replaceDesktopSpec(id, { text: compose('上午', '工具改的'), actions: [], fields: [] });
  assert.equal(merged.spec.systemPrompt, '别人写的提示词', '整份覆盖正是本缺陷，这一格必须还在');
  assert.equal(merged.spec.text, compose('上午', '工具改的'));
});
