const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { bootTestHost } = require('./headless-test-host.cjs');

const fixtureUrl = 'https://usage-fixture.invalid/v1/chat/completions';

function completion(usage, tool) {
  const delta = tool ? {
    tool_calls: [{
      index: 0, id: 'read-workspace', type: 'function',
      function: { name: 'list_dir', arguments: '{"path":"."}' },
    }],
  } : { content: '真实输出' };
  const data = {
    choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }],
    usage: {
      prompt_tokens: usage.prompt,
      completion_tokens: usage.completion,
      total_tokens: usage.total,
      prompt_tokens_details: { cached_tokens: usage.hit },
    },
  };
  return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

const overflow = () => new Response('maximum context length was exceeded', { status: 400 });
const denied = () => new Response('forbidden', { status: 403 });
const summary = () => Response.json({ choices: [{ message: { content: '已压缩的测试摘要' } }] });

test('真实对话用量与缓存审计按模型逐次回执累计', async (t) => {
  const { userData, invoke, store } = await bootTestHost(t);
  invoke('providers:save', {
    key: 'usage-fixture',
    label: 'Usage fixture',
    api: 'openai-completions',
    baseUrl: 'https://usage-fixture.invalid/v1',
    apiKey: 'isolated-fake-key',
    models: [{ id: 'usage-model', name: 'Usage model', contextWindow: 128_000 }],
  });

  async function sendWithResponses(test, name, steps) {
    const panel = invoke('panel:create', { kind: 'chat', title: name });
    invoke('model:set', panel.id, { pick: 'usage-fixture::usage-model' });
    const history = store.panel(panel.id).chat;
    for (let i = 0; i < 8; i++) {
      history.push({
        id: 'history-' + i, role: i % 2 === 0 ? 'user' : 'assistant',
        content: ('message ' + i + ' ').repeat(650), createdAt: Date.now() - 1000 + i,
      });
    }

    let requests = 0;
    const mismatches = [];
    test.mock.method(globalThis, 'fetch', async (url, options) => {
      const step = steps[requests++];
      if (url !== fixtureUrl || !step) {
        mismatches.push({ url, unexpectedRequest: requests });
        return denied();
      }
      const body = JSON.parse(options.body);
      if (body.stream !== step.stream) mismatches.push({ request: requests, stream: body.stream });
      return step.respond();
    });

    const result = await invoke('chat:send', panel.id, '开始测试');
    assert.deepEqual(mismatches, []);
    assert.equal(requests, steps.length, result.error);
    assert.ok(store.panel(panel.id).compact?.summary, '第一次错误后真实压缩并进入重试');
    const assistant = store.panel(panel.id).chat.findLast((message) => message.role === 'assistant');
    const rows = fs.readFileSync(path.join(userData, 'cache-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      .filter((row) => row.panel === panel.id);
    return { result, stats: assistant.stats, endReason: assistant.endReason, rows };
  }

  const stream = (respond) => ({ stream: true, respond });
  const spend = (prompt, completionTokens, total, hit, tool = true) =>
    stream(() => completion({ prompt, completion: completionTokens, total, hit }, tool));
  const compact = { stream: false, respond: summary };
  const auditFields = ({ prompt, hit, miss, out }) => [prompt, hit, miss, out];
  const assertAuditSums = (rows, expected) => {
    const rounds = rows.filter((row) => row.kind === 'round');
    const finish = rows.filter((row) => row.kind === 'turn');
    assert.deepEqual(rounds.map(auditFields), expected);
    assert.deepEqual(rounds.map((row) => row.req), expected.map((_, index) => index + 1));
    assert.equal(finish.length, 1);
    assert.ok(rounds.every((row) => row.turn === finish[0].turn && Number.isFinite(row.turnHitRate)));
    assert.equal(finish[0].reqs, expected.length);
    const totals = expected.reduce((sum, row) => sum.map((value, index) => value + row[index]), [0, 0, 0, 0]);
    assert.deepEqual(auditFields(finish[0]), totals);
    return rounds;
  };

  await t.test('重试首笔大于原累计，审计整笔记账并保留小请求的真实用量', async (t) => {
    const { result, stats, rows } = await sendWithResponses(t, '重试后成功', [
      spend(3100, 11, 3600, 450), stream(overflow), compact,
      spend(46_000, 22, 50_000, 10_000), spend(1200, 7, 1600, 300, false),
    ]);
    assert.equal(result.ok, true, result.error);
    const rounds = assertAuditSums(rows, [[3100, 450, 2650, 11], [46_000, 10_000, 36_000, 22]]);
    assert.equal(rounds[0].warn, undefined);
    assert.equal(rounds[1].warn, 'prefix-break?');
    assert.ok(rounds[1].break?.at);
    assert.deepEqual([stats.tokensIn, stats.tokensOut, stats.total, stats.cacheHit], [50_300, 40, 55_200, 10_750]);
  });

  await t.test('重试第二次失败，助手回执保留两次的已报用量', async (t) => {
    const { result, stats, endReason, rows } = await sendWithResponses(t, '重试后失败', [
      spend(4900, 40, 5000, 1000), stream(overflow), compact,
      spend(8400, 20, 8500, 3000), stream(denied),
    ]);
    assert.equal(result.ok, false);
    assert.equal(endReason, 'failed');
    assert.deepEqual([stats.tokensIn, stats.tokensOut, stats.total, stats.cacheHit], [13_300, 60, 13_500, 4000]);
    assertAuditSums(rows, [[4900, 1000, 3900, 40], [8400, 3000, 5400, 20]]);
  });

  await t.test('现有缓存审计报告能交叉验证逐次行与轮末汇总', () => {
    const report = spawnSync(process.execPath, [
      path.join(__dirname, 'cache-audit-report.js'),
      '--all', '--file', path.join(userData, 'cache-audit.jsonl'),
    ], { encoding: 'utf8' });
    assert.ifError(report.error);
    assert.equal(report.status, 2, report.stderr);
    assert.match(report.stdout, /逐次请求增量/);
    assert.match(report.stdout, /✓ 全部一致/);
  });
});
