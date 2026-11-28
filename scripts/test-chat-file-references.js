const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootTestHost } = require('./headless-test-host.cjs');

test('实际发送能带上带空格和 @ 的工作区文件', async (t) => {
  const { invoke, workspace } = await bootTestHost(t);
  fs.mkdirSync(path.join(workspace, '资料'));
  const file = '资料/会议 @ 周五.md';
  fs.writeFileSync(path.join(workspace, file), '完整路径的正文');
  fs.writeFileSync(path.join(workspace, '资料/会议'), '不应带入的同名前缀');
  fs.writeFileSync(path.join(workspace, 'notes.md'), '旧格式的正文');
  fs.writeFileSync(path.join(workspace, 'empty.md'), '');
  invoke('providers:save', {
    key: 'fixture', label: 'Fixture', api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'test', models: [{ id: 'local', name: 'Local', contextWindow: 128000 }],
  });
  const panel = invoke('panel:create', { kind: 'chat', title: '文件引用测试' });
  invoke('model:set', panel.id, { pick: 'fixture::local' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const reply = { choices: [{ delta: { content: '收到' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(reply) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const text = '读 @' + JSON.stringify(file) + ' @notes.md @empty.md @资料 和 @' + JSON.stringify(file);
  const sent = await invoke('chat:send', panel.id, text);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(requests.length, 1);
  const prompt = JSON.stringify(requests[0].messages);
  assert.equal(prompt.split('完整路径的正文').length - 1, 1);
  assert.ok(prompt.includes('旧格式的正文'));
  assert.ok(prompt.includes('【工作区文件 empty.md】'));
  assert.ok(!prompt.includes('【工作区文件 资料】'));
  assert.ok(!prompt.includes('不应带入的同名前缀'));
});

test('文件选择器的文本格式保留完整路径，并与点名语法区分', () => {
  const { formatFileReference, referencedFiles, mentionedNames, withoutMentionTags } = require('../dist/shared/chat-references');
  assert.equal(formatFileReference('docs/笔记.md'), '@docs/笔记.md');
  for (const file of ['assets/规划 2 @3.md', 'docs/#面板:「计划」.md', '@部门:「剪辑」.md', 'notes/"原稿".md', 'drafts\\会议 纪要.md']) {
    const ref = formatFileReference(file);
    const text = ref + ' #面板:「工作台」 @部门:「编辑」';
    assert.deepEqual(referencedFiles(text), [file]);
    assert.deepEqual(mentionedNames(text, 0), { panels: ['工作台'], depts: ['编辑'], presets: [] });
    assert.equal(withoutMentionTags(text).trim(), ref);
  }
});
