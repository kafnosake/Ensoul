'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

function loadTs(relativePath, imports = {}) {
  const filename = path.join(__dirname, '..', relativePath);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `unexpected import ${name}`);
      return imports[name];
    },
  }, { filename });
  return exports;
}

const { composeMessage } = loadTs('src/renderer/panel/chat/compose-message.ts');
const { keptMentionOffset } = loadTs('src/shared/mention-offset.ts');
const { mentionedNames } = loadTs('src/shared/chat-references.ts');

function boundary(original, edited) {
  return keptMentionOffset(original.combinedText, edited, original.mentionOffset);
}

test('格式不变的多段引文可以编辑，且保持正文点名', () => {
  const body = '@部门:「实际收件人」 请检查这些例子';
  const original = composeMessage(body, [], [
    { type: 'text', content: '原 @预设:「第一段」\n第二行' },
    { type: 'text', content: '原 @预设:「第二段」' },
  ]);
  const edited = original.combinedText.replaceAll('原', '修改引用').replaceAll('\n', '\r\n');
  const offset = boundary(original, edited);
  assert.equal(edited.slice(offset), body);
  const recipients = mentionedNames(edited, offset);
  assert.deepEqual([...recipients.presets], []);
  assert.deepEqual([...recipients.depts], ['实际收件人']);
});

test('删除整个引文后，新正文能指定收件人', () => {
  const original = composeMessage('原来的正文', [], [{ type: 'text', content: '例子 @预设:「引用人」' }]);
  const edited = '@部门:「实际收件人」 请重试';
  const offset = boundary(original, edited);
  assert.equal(offset, undefined);
  assert.deepEqual([...mentionedNames(edited, offset ?? 0).depts], ['实际收件人']);
});

test('正文没有改动时，在它之前增加一段引文也会扩大保护范围', () => {
  const body = '@部门:「实际收件人」 请检查';
  const keep = { type: 'text', content: '原始引文' };
  const original = composeMessage(body, [], [keep]);
  const edited = composeMessage(body, [], [keep, { type: 'text', content: '新增 @预设:「引用人」' }]);
  assert.equal(boundary(original, edited.combinedText), edited.mentionOffset);
});

test('已知正文即使以引用格式开头，也保留其中原来明确写入的点名', () => {
  const body = '> @部门:「实际收件人」 请参考';
  const original = composeMessage(body, [], [{ type: 'text', content: '原引用 @预设:「引用人」' }]);
  const edited = original.combinedText.replace('原引用', '改过的引用');
  const offset = boundary(original, edited);
  assert.equal(edited.slice(offset), body);
  assert.deepEqual([...mentionedNames(edited, offset).depts], ['实际收件人']);
  assert.equal(boundary(original, body), undefined, '删除整个前缀保留相同的正文');
});

test('多条引文内的标签在调整内容后仍不派单', () => {
  const body = '@部门:「实际收件人」 请检查';
  const original = composeMessage(body, [], [
    { type: 'text', content: '旧提示 @预设:「提示」' },
    { type: 'text', content: '旧描述 @预设:「描述」' },
    { type: 'text', content: '旧引文 @预设:「引文」' },
  ]);
  const edited = original.combinedText.replaceAll('旧', '改过的');
  const offset = boundary(original, edited);
  assert.equal(edited.slice(offset), body);
  const recipients = mentionedNames(edited, offset);
  assert.deepEqual([...recipients.presets], []);
  assert.deepEqual([...recipients.depts], ['实际收件人']);
});

test('多行引文的尾行被删掉后，已有确切正文边界仍可用', () => {
  const body = '@部门:「实际收件人」 请检查';
  const original = composeMessage(body, [], [{
    type: 'text', content: '测试引用\n提示 @预设:「引文」\n说明结束',
  }]);
  const edited = original.combinedText.replace('\n> 说明结束', '');
  assert.notEqual(edited, original.combinedText);
  const offset = boundary(original, edited);
  assert.equal(edited.slice(offset), body);
  assert.deepEqual([...mentionedNames(edited, offset).presets], []);
});

test('旧版引用不变时沿用偏移，修改正文仍能点名', () => {
  const original = composeMessage('原来的正文', [], [{ type: 'card', content: '旧版引用 @预设:「引用人」' }]);
  const edited = original.combinedText.replace('原来的正文', '改为 @部门:「实际收件人」 核对');
  const offset = boundary(original, edited);
  assert.equal(offset, original.mentionOffset);
  const recipients = mentionedNames(edited, offset);
  assert.deepEqual([...recipients.presets], []);
  assert.deepEqual([...recipients.depts], ['实际收件人']);
});

test('未附加引文的历史正文沿用原有点名范围', () => {
  const previous = '> 用户直接输入的正文';
  const edited = '> @预设:「实际收件人」 请再试';
  for (const offset of [undefined, 0]) {
    const kept = keptMentionOffset(previous, edited, offset);
    assert.equal(kept, undefined);
    assert.deepEqual([...mentionedNames(edited, kept ?? 0).presets], ['实际收件人']);
  }
});

test('仅含引文的历史内容中，同行新增标签仍在引文内', () => {
  const original = composeMessage('', [], [{ type: 'text', content: '一段引文' }]);
  const edited = original.combinedText + ' @预设:「引文示例」';
  const offset = boundary(original, edited);
  assert.equal(offset, edited.length);
  assert.deepEqual([...mentionedNames(edited, offset).presets], []);
});

test('编辑已排队消息时，移动点名边界并保持原有的授权判定', () => {
  const { ChatOutbox } = loadTs('src/main/chat-outbox.ts', {
    path,
    '../shared/i18n': { t: value => value },
    '../shared/mention-offset': { keptMentionOffset },
    './workspace': { newId: () => 'q1' },
  });
  const panel = { id: 'p', outbox: [] };
  const queue = new ChatOutbox({ panel: id => id === panel.id ? panel : undefined, save() {} }, {}, () => {});
  const original = composeMessage('原来的正文', [], [{ type: 'text', content: '原例 @预设:「引用人」' }]);
  const entry = queue.append(panel, original.combinedText, [], { userInitiated: true, mentionOffset: original.mentionOffset });
  const edited = '> 改过的例子 @预设:「引用人」\n\n@部门:「实际收件人」 请检查';
  assert.equal(queue.edit(panel.id, entry.id, edited, true).ok, true);
  assert.equal(queue.isUserEntry(entry), true);
  const recipients = mentionedNames(entry.text, entry.mentionOffset);
  assert.deepEqual([...recipients.presets], []);
  assert.deepEqual([...recipients.depts], ['实际收件人']);
  assert.equal(queue.edit(panel.id, entry.id, edited, false).ok, true);
  assert.equal(queue.isUserEntry(entry), false);
});
