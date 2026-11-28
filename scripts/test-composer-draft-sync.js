const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const file = path.resolve(__dirname, '../src/renderer/panel/chat/draftSync.ts');
const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exportsForTest = {};
new Function('exports', code)(exportsForTest);
const { beginDraftWrite, draftTextareaValue, mapDraftSelection, observeDraftText, settleDraftWrite } = exportsForTest;

const reverse = (start, end) => ({ start, end, direction: 'backward' });
const fresh = () => ({ saved: 'A', observed: 'A', updatedAt: 10 });

test('外部草稿在反向选区前后插入文字时仍选中原词', () => {
  const previous = 'left old right';
  assert.deepEqual(mapDraftSelection(previous, '! ' + previous, reverse(5, 8)), reverse(7, 10));
  assert.deepEqual(mapDraftSelection(previous, previous + ' !', reverse(5, 8)), reverse(5, 8));
  assert.deepEqual(mapDraftSelection('AwordZ', 'BBwordYY', reverse(1, 5)), reverse(2, 6));
  assert.deepEqual(mapDraftSelection(previous, 'left +old right', reverse(5, 8)), reverse(6, 9));
  assert.deepEqual(mapDraftSelection(previous, 'left old+ right', reverse(5, 8)), reverse(5, 8));
});

test('外部草稿在完整且唯一的原文两端插入文字时保留正文中的光标', () => {
  const previous = 'left old right';
  const caret = { start: 7, end: 7, direction: 'none' };
  for (const prefix of ['[', 'left older: [']) {
    const offset = caret.start + prefix.length;
    assert.deepEqual(mapDraftSelection(previous, prefix + previous + ']', caret), {
      ...caret, start: offset, end: offset,
    });
  }
});

test('外部草稿中的完整原文有多处重叠时，光标落在改动末尾', () => {
  const caret = { start: 1, end: 1, direction: 'none' };
  assert.deepEqual(mapDraftSelection('aaa', '[aaaa]', caret), { ...caret, start: 6, end: 6 });
});

test('原词被替换则折叠选区，部分重叠只保留未修改的边缘', () => {
  assert.deepEqual(mapDraftSelection('aaOLDzz', 'aaNEWERzz', reverse(2, 5)), reverse(7, 7));
  assert.deepEqual(mapDraftSelection('aaOLDzz', 'aaNEWERzz', reverse(0, 4)), reverse(0, 2));
  assert.deepEqual(mapDraftSelection('aaOLDzz', 'aaNEWERzz', reverse(4, 7)), reverse(7, 9));
  assert.deepEqual(mapDraftSelection('Lword wordR', 'Xword wordY', reverse(1, 5)), reverse(11, 11));
});

test('UTF-16 共同前后缀完整保留代理对，替换 emoji 后选区不跨半个字符', () => {
  assert.deepEqual(mapDraftSelection('a😀z', 'a😃z', reverse(1, 3)), reverse(3, 3));
  assert.deepEqual(mapDraftSelection('a😀z', 'a🨀z', reverse(1, 3)), reverse(3, 3));
  assert.deepEqual(mapDraftSelection('😀xy', '😀!xy', reverse(2, 4)), reverse(3, 5));
});

test('已保存或已在途的草稿跳过重复写，A→B→A 仍提交最后的 A', () => {
  const state = fresh();
  assert.equal(beginDraftWrite(state, 'A'), null);
  const first = beginDraftWrite(state, 'B');
  assert.ok(first);
  assert.equal(beginDraftWrite(state, 'B'), null);
  const final = beginDraftWrite(state, 'A');
  assert.ok(final);
  settleDraftWrite(state, final, { updatedAt: 11 });
  settleDraftWrite(state, first, { updatedAt: 11 });
  assert.equal(state.saved, 'A');
  assert.equal(state.observed, 'A');
  assert.equal(beginDraftWrite(state, 'A'), null);
});

test('本窗两笔写入的成功回执在同毫秒到达时保留最后一笔', () => {
  const state = fresh();
  const first = beginDraftWrite(state, 'B');
  const final = beginDraftWrite(state, 'C');
  settleDraftWrite(state, first, { updatedAt: 11 });
  settleDraftWrite(state, final, { updatedAt: 11 });
  assert.deepEqual([state.observed, state.saved, state.updatedAt], ['C', 'C', 11]);
});

test('外部正文同毫秒改动后又回到原文时不接受迟到的旧回执', () => {
  const state = fresh();
  const older = beginDraftWrite(state, 'B');
  observeDraftText(state, 'C');
  observeDraftText(state, 'A');
  Object.assign(state, { saved: 'A', updatedAt: 11 });
  settleDraftWrite(state, older, { updatedAt: 11 });
  assert.deepEqual([state.observed, state.saved, state.updatedAt], ['A', 'A', 11]);
});

test('文本框的 LF 与服务端的 CRLF 等价时跳过回写，保留已接收的原始内容', () => {
  const raw = 'first\r\nsecond\rthird';
  const visible = 'first\nsecond\nthird';
  const state = { ...fresh(), saved: raw, observed: raw };
  assert.equal(draftTextareaValue(raw), visible);
  assert.equal(beginDraftWrite(state, visible), null);
  assert.equal(state.saved, raw);
  assert.equal(state.observed, raw);
});

test('Windows 换行表示变化不会使本地多行草稿的保存回执失效', () => {
  const state = { saved: '上行\n末尾', observed: '上行\n末尾', updatedAt: 10 };
  const write = beginDraftWrite(state, '上行\n中末尾');
  observeDraftText(state, '上行\r\n末尾');
  state.updatedAt = 11;
  settleDraftWrite(state, write, { updatedAt: 11 });
  assert.equal(state.saved, '上行\n中末尾');
  assert.ok(beginDraftWrite(state, '上行\n末尾'), '用户随后删掉中间的字仍需保存');
});

test('纠正写入失败后可以重试，迟到的前一笔回执不掩盖待保存内容', () => {
  const state = fresh();
  const first = beginDraftWrite(state, 'B');
  const final = beginDraftWrite(state, 'A');
  settleDraftWrite(state, final, null);
  settleDraftWrite(state, first, { updatedAt: 11 });
  assert.equal(state.saved, 'B');
  assert.ok(beginDraftWrite(state, 'A'));
});

test('外部新草稿已经送达时，较早或同毫秒的旧回执不回退接收版本', () => {
  for (const updatedAt of [11, 12, NaN]) {
    const state = fresh();
    const older = beginDraftWrite(state, 'B');
    observeDraftText(state, 'C');
    Object.assign(state, { saved: 'C', updatedAt: 12 });
    settleDraftWrite(state, older, { updatedAt });
    assert.deepEqual([state.observed, state.saved, state.updatedAt], ['C', 'C', 12]);
  }
});
