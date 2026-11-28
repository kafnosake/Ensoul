const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-context-budget-'));
const compiled = process.env.ENSOUL_CONTEXT_BUDGET_DIST || path.join(root, 'dist');
const load = name => require(path.join(compiled, 'main', name));
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { app: { getPath: name => name === 'userData' ? dir : os.homedir(), getAppPath: () => root, getVersion: () => 'test' } },
};

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const msg = (id, content, extra = {}) => ({ id, role: 'user', content, createdAt: 1, ...extra });

test('provider window, headroom, idle boundary and forced retention use the existing cutoffs', () => {
  const { contextTokensOf, compactLimits, retainContextTokens } = load('context-budget');
  const now = 3 * 24 * 60 * 60 * 1000;
  const cold = 2 * 24 * 60 * 60 * 1000;
  const current = { createdAt: now };
  assert.equal(contextTokensOf({}), 128_000);
  assert.equal(contextTokensOf({ contextWindow: NaN }), 128_000);
  assert.equal(contextTokensOf({ contextWindow: -2 }), 128_000);
  assert.equal(contextTokensOf({ contextWindow: 64_000.9 }), 64_000);
  assert.deepEqual(compactLimits({ contextWindow: 32_768 }, [], now), { windowTokens: 32_768, compactAt: 16_384 });
  assert.deepEqual(compactLimits({ contextWindow: 128_000 }, [current], now), { windowTokens: 128_000, compactAt: 64_000 });
  assert.equal(compactLimits({ contextWindow: 1_000_000 }, [{ createdAt: now - cold }, current], now).compactAt, 800_000);
  assert.equal(compactLimits({ contextWindow: 1_000_000 }, [{ createdAt: now - cold - 1 }, current], now).compactAt, 250_000);
  assert.equal(compactLimits({ contextWindow: 1_000_000 }, [{ createdAt: now - cold - 1 }, { createdAt: now - 1 }, current], now).compactAt, 800_000);
  assert.equal(retainContextTokens(32_768, false), 5_242);
  assert.equal(retainContextTokens(32_768, true), 2_621);
});

test('history estimates submitted text and projections without mutating messages', () => {
  const { estimateTokens } = load('context-budget');
  const { projectHistory } = load('turn-history');
  const input = [
    msg('user', '界面正文不参与', { sent: '中ab', images: ['reference.png'] }),
    msg('tool', '工具展示行', { role: 'tool' }),
    msg('assistant', '', { role: 'assistant', toolCalls: [{ id: 'tool-1', name: 'inspect', args: '{}', result: '甲'.repeat(9000) }] }),
  ];
  const frozen = JSON.stringify(input);
  assert.equal(estimateTokens([input[0]]), 802);
  assert.equal(estimateTokens([input[1]]), 0);
  assert.equal(estimateTokens([input[2]]), 9013);
  assert.equal(estimateTokens(input, 2, 5), estimateTokens(projectHistory(input, 2, 5)));
  assert.equal(JSON.stringify(input), frozen);
});

test('an equal-length in-place sent edit recalculates the message estimate', () => {
  const { estimateTokens } = load('context-budget');
  const user = msg('same', '界面内容', { sent: 'abcdef' });
  assert.equal(estimateTokens([user]), 2);
  user.sent = '同长中文正文';
  assert.equal(estimateTokens([user]), 6);
});

test('an equal-length replacement of tool arguments or pruned result recalculates the message estimate', () => {
  const { estimateTokens } = load('context-budget');
  const call = { id: 'call', name: 'inspect', args: '{"q":"abc"}', result: 'a'.repeat(9_000) };
  const assistant = msg('tool-reply', '', { role: 'assistant', toolCalls: [call] });
  const before = estimateTokens([assistant], 0, 1);
  call.args = '{"q":"中文字"}';
  const afterArgs = estimateTokens([assistant], 0, 1);
  assert.equal(afterArgs, before + 2);
  call.result = '中'.repeat(4_096) + 'a'.repeat(4_904);
  assert.equal(estimateTokens([assistant], 0, 1), estimateTokens([{ ...assistant }], 0, 1));
  assert.ok(estimateTokens([assistant], 0, 1) > afterArgs);
});

test('a changed plugin parameter schema invalidates cached fixed usage on an existing panel', () => {
  const { estTextTokens, fixedContextTokens, wirePlanOf } = load('context-budget');
  const { setExtensions, toolsForPanel } = load('agent');
  const { buildSystemPrompt } = load('chat-core');
  const panel = { id: 'schema', kind: 'chat', noWorkspacePrompt: true, tools: ['cache_probe'], spec: {} };
  const update = value => setExtensions({ tools: [{ spec: {
    name: 'cache_probe', description: '测试插件工具', parameters: {
      type: 'object', properties: { item: { type: 'string', enum: [value] } }, required: ['item'],
    },
  } }] });
  update('a');
  const before = fixedContextTokens(panel);
  try {
    update('一个较长的中文枚举值');
    const plan = wirePlanOf(panel, toolsForPanel(panel));
    const expected = Math.round(estTextTokens(buildSystemPrompt(panel, plan.index)) + estTextTokens(JSON.stringify(plan.wire)) + 16);
    assert.notEqual(expected, before);
    assert.equal(fixedContextTokens(panel), expected);
  } finally {
    setExtensions({ tools: [] });
  }
});

test('a summary rewrite reuses the persistent wire token estimate', t => {
  const { fixedContextTokens } = load('context-budget');
  const panel = { id: 'fixed', kind: 'chat', spec: {} };
  const serialize = JSON.stringify;
  let toolSerializations = 0;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (Array.isArray(value) && value[0]?.function?.parameters) toolSerializations++;
    return serialize(value, ...args);
  });
  const first = fixedContextTokens(panel);
  panel.compact = { summary: '三字节', upTo: 0 };
  assert.equal(fixedContextTokens(panel), first + 3);
  assert.equal(fixedContextTokens(panel), first + 3);
  assert.equal(toolSerializations, 1);
});

test('the changing month and runtime location count as history rather than fixed context', t => {
  const { fixedContextTokens, contextTokensOfPanel, estimateTokens } = load('context-budget');
  const { buildPanelSnapshot } = load('chat-core');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 30, 18).getTime() });
  const panel = { id: 'runtime', title: 'Fixture', kind: 'chat', spec: {}, chat: [msg('runtime', '')] };
  panel.chat[0].sent = buildPanelSnapshot(panel, '主窗口');
  const june = fixedContextTokens(panel);
  const juneSnapshot = panel.chat[0].sent;
  assert.ok(juneSnapshot.includes('2026-06-30'));
  t.mock.timers.setTime(new Date(2026, 6, 1, 18).getTime());
  panel.chat[0].sent = buildPanelSnapshot(panel, '工作区内的浮动窗口');
  assert.ok(panel.chat[0].sent.includes('2026-07-01'));
  assert.notEqual(panel.chat[0].sent, juneSnapshot);
  assert.equal(fixedContextTokens(panel), june);
  assert.equal(contextTokensOfPanel(panel), june + estimateTokens([{ ...panel.chat[0] }]));
});

test('measured usage includes only the new history and expires after model, watermark or history changes', () => {
  const { ContextBudget, contextTokensOfPanel } = load('context-budget');
  const panel = { id: 'p', kind: 'chat', spec: {}, noWorkspacePrompt: true, chat: [msg('part-1', '原始历史')] };
  let current = panel;
  let pick = 'configured::model';
  const budget = new ContextBudget({
    panel: id => id === 'p' ? current : undefined,
    pickForPanel: () => pick,
    modelForPanel: () => ({ contextWindow: 64_000 }),
  });
  const estimate = contextTokensOfPanel(panel);
  assert.deepEqual(budget.usageOf('p'), { used: estimate, window: 64_000 });
  budget.record('p', 40_000, pick);
  panel.chat.push(msg('part-2', 'ab中文'));
  assert.equal(budget.usedOf('p'), 40_003);
  assert.equal(budget.usedOf('p', 1), 40_000);
  budget.finishResponse(panel, pick, '最后一段');
  assert.equal(budget.usedOf('p'), 40_004);
  pick = 'other::model';
  assert.equal(budget.usedOf('p'), contextTokensOfPanel(panel));
  pick = 'configured::model';
  panel.compact = { summary: '', upTo: 1, prunedUpTo: 1 };
  assert.equal(budget.usedOf('p'), contextTokensOfPanel(panel));
  delete panel.compact;
  panel.chat.length = 1;
  assert.equal(budget.usedOf('p'), estimate);
  current = undefined;
  assert.equal(budget.usedOf('p'), 0);
  assert.equal(budget.usageOf('p'), null);
});

test('declaration plans retain their object and refresh on equal-length declaration changes', () => {
  const { wirePlanOf } = load('context-budget');
  const { planSurface } = load('tool-surface');
  const { isResidentTool } = load('agent');
  const panel = { kind: 'chat', tools: ['files'], spec: {} };
  const makeTool = name => ({
    type: 'function',
    function: { name, description: '说明十', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  });
  const tools = [makeTool('tool_find'), makeTool('read_file'), ...Array.from({ length: 50 }, (_, i) => makeTool('example_' + i))];
  const original = wirePlanOf(panel, tools);
  const expected = planSurface({ all: tools, isResident: isResidentTool, scope: panel.kind + '\u0001files' });
  assert.deepEqual({ wire: original.wire, index: original.index, viaDispatcher: original.viaDispatcher },
    { wire: expected.wire, index: expected.index, viaDispatcher: expected.viaDispatcher });
  assert.equal(wirePlanOf(panel, [...tools]), original);
  assert.equal(original.viaDispatcher, true);
  const next = tools.slice();
  next[1] = { ...tools[1], function: { ...tools[1].function, description: '说明一' } };
  assert.notEqual(wirePlanOf(panel, next), original);
  assert.equal(wirePlanOf(panel, next).wire.find(tool => tool.function.name === 'read_file').function.description, '说明一');
  assert.equal(original.wire.find(tool => tool.function.name === 'read_file').function.description, '说明十');
});

test('summary cap keeps its recent tail and overflow excludes credentials and rate limits', () => {
  const { capSummaryInput, isContextOverflow } = load('context-budget');
  const max = '甲'.repeat(300_000);
  assert.equal(capSummaryInput(max), max);
  const cut = capSummaryInput('最旧' + max);
  assert.ok(cut.endsWith(max));
  assert.ok(cut.startsWith('（更早的部分已在压缩前按 300000 字符上限截断'));
  assert.ok(!cut.includes('最旧' + max));
  assert.equal(isContextOverflow({ status: 400, message: 'prompt is too long' }), true);
  assert.equal(isContextOverflow({ status: 413 }), true);
  assert.equal(isContextOverflow({ statusCode: 429, message: 'too many tokens' }), false);
  assert.equal(isContextOverflow({ status: 401, message: 'body too large' }), false);
  assert.equal(isContextOverflow(new Error('network closed')), false);
});

test('summarization picks the first configured provider with a key and keeps reasoning', () => {
  const { compactModelOf, contextTokensOf } = load('context-budget');
  const { resolvePick, upsert } = load('providers');
  const entry = { label: 'Fixture', api: 'anthropic-messages', baseUrl: 'https://fixture.invalid', models: [{ id: 'summary', name: 'Summary' }] };
  upsert({ ...entry, key: 'missing-key', apiKey: '' });
  upsert({ ...entry, key: 'usable', apiKey: 'fixture-only' });
  const fallback = { provider: 'fallback', model: 'chat', apiKey: 'existing', baseUrl: 'https://fixture.invalid', think: 'high' };
  assert.equal(compactModelOf([() => 'missing-key::summary'], {}, fallback), fallback);
  const picked = compactModelOf([() => '  ', () => 'missing-key::summary', () => ' usable::summary '], {}, fallback);
  assert.deepEqual(picked, { ...resolvePick('usable::summary'), think: 'high' });
  assert.equal(picked.api, 'anthropic-messages');
  assert.equal(contextTokensOf(picked), 128_000);
});

test('delegated work uses its own instructions and only advertises usable references', () => {
  const { buildSystemPrompt, buildTurnReferences } = load('chat-core');
  const panel = { kind: 'chat', derivedFrom: 'parent', noDelegate: true, spec: { systemPrompt: 'KEEP_ROLE_BODY' } };
  const normal = { ...panel, noDelegate: false };
  const system = buildSystemPrompt(panel, 'TOOL_INDEX');
  assert.match(system, /KEEP_ROLE_BODY/);
  assert.match(system, /TOOL_INDEX/);
  assert.doesNotMatch(system, /<<<FLOAT_EDIT>>>/);
  assert.match(buildSystemPrompt(normal), /<<<FLOAT_EDIT>>>/);
  const refs = buildTurnReferences(panel, [], [{ kind: 'unrelated-panel-fixture' }], 'SDK_TEST', 'ROUTE_TEST', false);
  assert.match(refs, /SDK_TEST/);
  assert.match(refs, /ROUTE_TEST/);
  assert.doesNotMatch(refs, /unrelated-panel-fixture|use_skill/);
});

test('an OpenAI-compatible provider receives the off setting on direct, streaming and tool calls', async t => {
  const { askOnce, streamChat, runAgent } = load('chat-core');
  const cfg = { apiKey: 'fixture-only', baseUrl: 'https://inference.example.invalid/v1', provider: 'opaque-id',
    model: 'fixture-model', think: 'off' };
  const messages = [{ role: 'user', content: 'OK' }];
  const requests = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.reasoning_effort !== 'none' || body.enable_thinking !== false) return new Response('Invalid option', { status: 400 });
    if (!body.stream) return Response.json({ choices: [{ message: { content: 'OK' } }] });
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  assert.equal(await askOnce(cfg, '', 'OK'), 'OK');
  assert.equal(await streamChat(messages, { onDelta() {}, onDone() {}, onError: assert.fail }, undefined, cfg), 'OK');
  const result = await runAgent(messages, cfg, [], async () => assert.fail('unexpected tool'),
    { onText() {}, onTool() {} });
  assert.equal(result.text, 'OK');
  assert.equal(requests.length, 3);
});
