const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function loadIndex() {
  const file = path.join(__dirname, '../src/renderer/ui/markdown-preview-text.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', js)(exports);
  return exports.indexMarkdownPreview;
}

function doc() {
  const document = { createRange: () => ({
    setStart(node, offset) { this.first = [node, offset]; },
    setEnd(node, offset) { this.last = [node, offset]; },
  }) };
  const text = data => ({ nodeType: 3, data, ownerDocument: document });
  const tag = (name, ...childNodes) => ({ nodeType: 1, tagName: name, childNodes, ownerDocument: document });
  return { text, tag };
}

test('预览按显示顺序查找，跨过行内格式时保留实际文字坐标', () => {
  const { text, tag } = doc();
  const left = text('📁文 '), right = text('  件');
  const second = text('文 件');
  const index = loadIndex()(tag('DIV', tag('P', left, tag('STRONG', right)), tag('P', second)));
  assert.equal(index.text, '📁文 件\n文 件');
  const firstMatch = index.range(2, 5);
  assert.deepEqual(firstMatch.first, [left, 2]);
  assert.deepEqual(firstMatch.last, [right, 3]);
  const later = index.range(6, 9);
  assert.equal(index.offsetOf(second, 0), 6);
  assert.equal(index.offsetOf(right, 2), 4);
  assert.deepEqual(later.first, [second, 0]);
  assert.deepEqual(later.last, [second, 3]);
});

test('代码中的缩进、空行与文件链接的显示名都可定位', () => {
  const { text, tag } = doc();
  const code = text('  a\n\n    b');
  const label = text('index.ts');
  const index = loadIndex()(tag('DIV', tag('PRE', tag('CODE', code)), tag('P', tag('BUTTON', label))));
  assert.equal(index.text, '  a\n\n    b\nindex.ts');
  const at = index.text.indexOf('    b');
  assert.deepEqual(index.range(at, at + 5).first, [code, 5]);
  assert.deepEqual(index.range(at, at + 5).last, [code, 10]);
  assert.deepEqual(index.range(index.text.indexOf('index'), index.text.length).first, [label, 0]);
  assert.equal(index.range(-1, 5), null);
  assert.equal(index.range(3, 3), null);
});

test('块、表格单元与显式换行保持界限，空预览没有可搜索的占位文字', () => {
  const { text, tag } = doc();
  const root = tag('DIV', tag('TABLE', tag('TR', tag('TD', text('甲')), tag('TD', text('乙')))),
    tag('BLOCKQUOTE', text('丙'), tag('BR'), text('丁')));
  assert.equal(loadIndex()(root).text, '甲\n乙\n丙\n丁');
  assert.equal(loadIndex()(tag('DIV')).text, '');
});
