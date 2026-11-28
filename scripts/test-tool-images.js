const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-tool-images-'));
const home = isolateTestProfile(directory);
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { app: { getPath: name => name === 'home' ? home : directory } },
};
const { runAgent, takeSeePaths } = require('../dist/main/chat-core');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6+aT8AAAAASUVORK5CYII=';
const file = path.join(directory, 'fixture image.png');
fs.writeFileSync(file, Buffer.from(png, 'base64'));
const marker = `[[see: ${file}]]`;

test('tool image markers preserve the result text and report missing files', () => {
  const missing = path.join(directory, 'missing.png');
  assert.deepEqual(takeSeePaths(`Image preview\n${marker}\n[[see: ${missing}]]\nDone`), {
    text: 'Image preview\n\nDone',
    files: [file],
    missing: [missing],
  });
});

for (const protocol of ['openai-completions', 'anthropic-messages']) {
  test(protocol + ' receives tool image pixels in the next request', { timeout: 5000 }, async (t) => {
    const anthropic = protocol === 'anthropic-messages';
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
      requests.push(JSON.parse(body));
      assert.ok(requests.length <= 2);
      const first = requests.length === 1;
      let frames;
      if (anthropic) {
        const block = first ? { type: 'tool_use', id: 'one', name: 'read_image' } : { type: 'text', text: 'done' };
        frames = [{ type: 'content_block_start', index: 0, content_block: block }];
        if (first) frames.push({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } });
        frames.push({ type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn' } });
      } else {
        const call = { index: 0, id: 'one', type: 'function', function: { name: 'read_image', arguments: '{}' } };
        const delta = first ? { tool_calls: [call] } : { content: 'done' };
        frames = [{ choices: [{ delta, finish_reason: first ? 'tool_calls' : 'stop' }] }];
      }
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    await runAgent([{ role: 'user', content: 'test' }],
      { model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture', api: protocol },
      [{ type: 'function', function: { name: 'read_image', description: '', parameters: { type: 'object' } } }],
      async (name) => {
        assert.equal(name, 'read_image');
        return `Image preview\n${marker}`;
      }, { onText() {}, onTool() {} }, t.signal);
    assert.equal(requests.length, 2);
    const blocks = requests[1].messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
    const pixels = blocks.filter(block => block.type === (anthropic ? 'image' : 'image_url'));
    assert.equal(pixels.length, 1);
    if (anthropic) assert.deepEqual(pixels[0].source, { type: 'base64', media_type: 'image/png', data: png });
    else assert.equal(pixels[0].image_url.url, 'data:image/png;base64,' + png);
  });
}
