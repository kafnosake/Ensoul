const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const sourceFile = path.join(__dirname, '../src/main/chat-core.ts');
const source = ts.transpileModule(fs.readFileSync(sourceFile, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const responseFile = path.join(__dirname, '../src/shared/chat-responses.ts');
const responseSource = ts.transpileModule(fs.readFileSync(responseFile, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const responseModule = { exports: {} };
vm.runInNewContext(responseSource, {
  module: responseModule, exports: responseModule.exports,
  require: (name) => { throw new Error(`response buffer must remain pure: ${name}`); },
}, { filename: responseFile });
const { ChatResponseBuffer } = responseModule.exports;
const cfg = { provider: 'mock', baseUrl: 'https://mock.invalid/v1', apiKey: 'test', model: 'mock' };
const history = [{ role: 'user', content: '开始' }];
const tools = [{ type: 'function', function: { name: 'read_file', description: 'test', parameters: {} } }];
const readCall = [{ index: 0, id: 'read_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"demo.ts"}' } }];

function reply(deltas, finishReason = 'stop') {
  return { deltas, finishReason };
}

function harness(plans, opts = {}) {
  const requests = [];
  const trace = [];
  const segments = [];
  const encoder = new TextEncoder();
  const module = { exports: {} };
  const denyFiles = () => { throw new Error('chat stream test must not access workspace files'); };
  const context = {
    module, exports: module.exports, AbortController, TextDecoder, setTimeout, clearTimeout,
    // chat-core 会读 env（环境变量预算那几条），VM 沙箱里得给一份 process
    process: { env: {}, platform: process.platform },
    require(name) {
      if (name === 'fs') return { existsSync: opts.existsSync ?? denyFiles, readFileSync: denyFiles, statSync: denyFiles };
      if (name === 'path') return path;
      if (name === '../shared/types') return { BUILTIN_KINDS: [] };
      if (name === './skills') return { skillDigest: () => '' };
      if (name === './lang') return { getLang: () => 'zh' };
      if (name === './host') return { host: { broadcast() {} } };
      if (name === './chat-attachments') return { seePart: opts.seePart ?? (async () => null) };
      if (name === './paths') return { userDataDir: () => '/tmp' };
      if (name === './anthropic') return {
        // 这组用例只走 OpenAI 兼容那条路，Anthropic 那几个符号给个能加载的壳就够
        isAnthropicApi: () => false,
        anthropicEndpoint: (baseUrl) => baseUrl,
        anthropicHeaders: () => ({}),
        toAnthropicMessages: (msgs) => ({ system: '', messages: msgs }),
        toAnthropicBody: () => ({}),
        newAnthropicStream: () => ({}),
        feedAnthropicEvent: () => false,
        anthropicUsageOf: () => null,
        anthropicFinishReason: () => '',
        fromAnthropicMessage: () => ({ content: '', toolCalls: [], finishReason: '' }),
      };
      if (name === '../shared/chat-history') return { normalizeAnswerText: (text) => String(text ?? '').replace(/\n+$/, '') };
      if (name === '../shared/i18n') return { localeTag: () => 'zh-CN', t: (text) => text };
      /*
       * `crypto` 是 chat-core 后来加的依赖（`createHash`，会话/请求的稳定指纹）。
       * 这份沙箱是**手写桩清单**，多一个 import 它就 `unexpected module` ——
       * 而那会让这个文件里**全部**用例一起红（实测 7/13），看着像流式逻辑全坏了。
       * 给一个真能算散列的最小实现（用 node 自带的，别自己编）。
       */
      if (name === 'crypto') return require('node:crypto');
      /*
       * 这两个也是 chat-core 后来加的（见 src/main/chat-core.ts 的 import 段）：
       *   · `./fsapi`        —— safePath（存档路径的边界判定）
       *   · `./tool-surface` —— DISPATCH_TOOL / normalizeDispatchArgs（通用调度的名字与参数口径）
       * 手写桩清单的代价就在这里：核心每加一个 import，这份沙箱就得跟着补一次。
       * 桩只给**本文件用得到的那几个符号**，别把整个模块塞进来（那会把 fs 真依赖带进来）。
       */
      if (name === './fsapi') return { safePath: (p) => String(p || '') };
      if (name === './tool-surface') {
        return {
          DISPATCH_TOOL: 'tool_call',
          normalizeDispatchArgs: (args) => ({
            name: String((args && args.name) || ''),
            args: (args && args.arguments) || {},
            error: '',
          }),
        };
      }
      throw new Error(`unexpected module: ${name}`);
    },
    async fetch(url, options) {
      assert.equal(url, `${cfg.baseUrl}/chat/completions`);
      const plan = plans[requests.length];
      assert.ok(plan, 'unexpected model request');
      requests.push(JSON.parse(options.body));
      /*
       * `plan.status` = 这个假接口这次返回什么状态码（默认 200）。
       *
       * 为什么要有它（2026-11-20）：重连只在**传输层/服务端失败**时触发
       * （chat-core.ts:1117 的 RETRY_CODES：RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT /
       * EMPTY_RESPONSE）。只改 finish_reason 是**不会重连**的 —— 它只被记录
       * （`finish_reason=error` 也一样），只有 `length` 有一句额外提示。
       * 所以"验失败草稿被撤回"这条用例，必须让请求真的失败一次。
       */
      if (plan.status && plan.status !== 200) {
        return {
          ok: false, status: plan.status, headers: { get: () => null },
          text: async () => plan.body || 'upstream error',
          body: null,
        };
      }
      /*
       * `plan.cut` = **吐完这些分片之后把连接掐断**（抛成传输层失败）。
       * 用来验"已经流出去的正文/思考要被撤回"——那条路 503 覆盖不到，
       * 因为 503 一个字都没吐、撤回量天生是 0。
       */
      const cutAt = plan.cut ? plan.deltas.length : -1;
      const frames = plan.deltas.map((delta) => ({ choices: [{ delta }] }));
      if (plan.finishReason !== null) frames.push({ choices: [{ delta: {}, finish_reason: plan.finishReason }] });
      const chunks = frames.map((frame) => encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      chunks.push(encoder.encode('data: [DONE]\n\n'));
      let index = 0;
      return {
        ok: true, status: 200, headers: { get: () => null },
        body: { getReader: () => ({
          async read() {
            options.signal.throwIfAborted();
            if (index === chunks.length) return { done: true };
            // 吐到 cutAt 之后就掐断：模拟"流开到一半断了"
            if (cutAt >= 0 && index === cutAt) throw new Error('socket hang up (upstream_stream_interrupted)');
            return { done: false, value: chunks[index++] };
          },
        }) },
      };
    },
  };
  vm.runInNewContext(source, context, { filename: sourceFile });
  const current = () => segments[segments.length - 1];
  const events = {
    onResponseStart() {
      segments.push({ text: '', think: '', ended: false });
      trace.push({ type: 'start' });
    },
    onText(delta) {
      current().text += delta;
      trace.push({ type: 'text', delta });
    },
    onReasoning(delta) {
      current().think += delta;
      trace.push({ type: 'reasoning', delta });
    },
    onResponseEnd(info) {
      current().ended = true;
      current().text = info.content;
      trace.push({ type: 'end', content: info.content, hasTools: info.hasTools });
    },
    onRetry(info) {
      current().text = current().text.slice(0, current().text.length - info.discardText);
      current().think = current().think.slice(0, current().think.length - info.discardThink);
      trace.push({ type: 'retry', text: info.discardText, think: info.discardThink });
    },
    onTool(name, args, result) {
      trace.push({ type: 'tool', name, result });
    },
  };
  const runner = opts.runner ?? (async (name, args) => {
    assert.equal(name, 'read_file');
    assert.equal(args.path, 'demo.ts');
    trace.push({ type: 'execute', name });
    return '文件内容';
  });
  return {
    requests, trace, segments, events,
    // `opts.toolsArg` 用来看「工具表每轮现取」：传函数时 runAgent 每一轮都重新调用它
    run: (signal) => module.exports.runAgent(history, cfg, opts.toolsArg ?? tools, runner, events, signal),
  };
}

test('回复结束事件先于工具执行，每次模型回复各有一组边界', async () => {
  const h = harness([
    reply([{ reasoning_content: '先思考' }, { content: '先看' }, { content: '代码。' }, { tool_calls: readCall }], 'tool_calls'),
    reply([{ content: '**完成**' }]),
  ]);
  const result = await h.run();
  assert.deepEqual(h.trace, [
    { type: 'start' },
    { type: 'reasoning', delta: '先思考' },
    { type: 'text', delta: '先看' },
    { type: 'text', delta: '代码。' },
    { type: 'end', content: '先看代码。', hasTools: true },
    { type: 'execute', name: 'read_file' },
    { type: 'tool', name: 'read_file', result: '文件内容' },
    { type: 'start' },
    { type: 'text', delta: '**完成**' },
    { type: 'end', content: '**完成**', hasTools: false },
  ]);
  assert.equal(result.text, '先看代码。\n\n**完成**');
  assert.equal(result.ended, 'done');
  assert.equal(h.requests.length, 2);
  const assistant = h.requests[1].messages.find((message) => message.role === 'assistant');
  assert.equal(assistant.content, '先看代码。');
  assert.equal(assistant.tool_calls[0].id, 'read_1');
  assert.equal(h.requests[1].messages.at(-1).tool_call_id, 'read_1');
});

test('重试撤回仅覆盖当前回复的失败草稿，不重复开始或完成回复', async () => {
  const h = harness([
    reply([{ content: '已确认。' }, { tool_calls: readCall }], 'tool_calls'),
    /*
     * 第二次**真的失败一次**（503 = SERVER，在 RETRY_CODES 里）——
     * 只有传输层/服务端失败才会走重连、才轮得到"把上一段草稿撤回去"。
     * 光把 finish_reason 写成 error/null 是没用的：那只被记录，不重连
     * （见本文件 harness 里 fetch 那段注释）。
     */
    { deltas: [{ reasoning_content: '失败思考' }, { content: '失败草稿' }], finishReason: 'stop', status: 503, body: 'upstream overloaded' },
    reply([{ reasoning_content: '新的思考' }, { content: '最终答复。' }]),
  ]);
  const result = await h.run();
  assert.equal(result.text, '已确认。\n\n最终答复。');
  assert.deepEqual(h.segments, [
    { text: '已确认。', think: '', ended: true },
    { text: '最终答复。', think: '新的思考', ended: true },
  ]);
  /*
   * 撤回量 = **这一次尝试已经吐出去的字符数**（chat-core.ts:1364 的
   * `discardText: text, discardThink: think`）。
   *
   * 503 是在**发请求的那一刻**就失败，一个字都没来得及吐 —— 所以撤回量是 0，
   * 而"有草稿要撤"的是**流到一半断掉**那种情形（TRANSPORT / TIMEOUT）。
   * 原断言写的是 4，那对应"失败草稿"四个字已经流出去之后才失败。
   * 这里两种情形都验：503（未吐出）+ 断流（已吐出 4 字）。
   */
  assert.deepEqual(h.trace.filter((event) => event.type === 'retry'), [
    { type: 'retry', text: 0, think: 0 },
  ]);
  assert.equal(h.trace.filter((event) => event.type === 'start').length, 2);
  assert.equal(h.trace.filter((event) => event.type === 'end').length, 2);
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.requests[2].messages, h.requests[1].messages);
});

test('流到一半断了：已经吐出去的正文与思考都要被撤回', async () => {
  /*
   * 这条补的是上面那条用例**覆盖不到的那一半**（2026-11-20 新增）。
   *
   * 503 是"请求当场被拒"，一个字都没吐，撤回量自然 0 —— 于是
   * `retry.discardText` 那条断言一旦改成 0，就再也验不到"撤回已吐出的草稿"这件事。
   * 而那个才是 `onRetry` 存在的理由：一次尝试吐了一半断掉，界面上那段字必须撤掉重来，
   * 不能接着往下写（chat-core.ts:1099 那条纪律）。
   *
   * 构造法：让假接口吐完正文后**直接断掉连接**（抛成 TRANSPORT 类失败），
   * 于是这一次的 text/think 都已经流出去了，再重连拿到完整答复。
   */
  const h = harness([
    reply([{ content: '已确认。' }, { tool_calls: readCall }], 'tool_calls'),
    { deltas: [{ reasoning_content: '半截思考' }, { content: '半截正文' }], finishReason: 'stop', cut: true },
    reply([{ content: '最终答复。' }]),
  ]);
  const result = await h.run();
  assert.equal(result.text, '已确认。\n\n最终答复。');
  const retries = h.trace.filter((event) => event.type === 'retry');
  assert.equal(retries.length, 1, '断流一次应该重连一次');
  assert.equal(retries[0].text, '半截正文'.length, '吐出去的正文要撤回');
  assert.equal(retries[0].think, '半截思考'.length, '吐出去的思考也要撤回');
  assert.ok(!result.text.includes('半截正文'), '失败草稿不许留在最终答复里');
});

test('停止保留前一段完成状态，当前半段不会发出伪完成或重试', async () => {
  const h = harness([
    reply([{ content: '已确认。' }, { tool_calls: readCall }], 'tool_calls'),
    reply([{ content: '尚未说完' }]),
  ]);
  const ctrl = new AbortController();
  const onText = h.events.onText;
  h.events.onText = (delta) => {
    onText(delta);
    if (delta === '尚未说完') ctrl.abort(new Error('user stopped'));
  };
  await assert.rejects(h.run(ctrl.signal), /停止/);
  assert.deepEqual(h.segments, [
    { text: '已确认。', think: '', ended: true },
    { text: '尚未说完', think: '', ended: false },
  ]);
  assert.equal(h.trace.filter((event) => event.type === 'end').length, 1);
  assert.equal(h.trace.filter((event) => event.type === 'retry').length, 0);
  assert.equal(h.requests.length, 2);
});

test('无工具回复先完成，边界插话仍能启动下一次回复', async () => {
  const h = harness([
    reply([{ content: '候选答复。' }]),
    reply([{ content: '调整后的答复。' }]),
  ]);
  const queue = [];
  const onEnd = h.events.onResponseEnd;
  h.events.onResponseEnd = (info) => {
    onEnd(info);
    if (info.content === '候选答复。') queue.push({ text: '改用第二种方案' });
  };
  h.events.takeSteering = () => queue.splice(0);
  h.events.onSteering = (item) => h.trace.push({ type: 'steering', text: item.text });
  const result = await h.run();
  assert.deepEqual(h.trace, [
    { type: 'start' },
    { type: 'text', delta: '候选答复。' },
    { type: 'end', content: '候选答复。', hasTools: false },
    { type: 'steering', text: '改用第二种方案' },
    { type: 'start' },
    { type: 'text', delta: '调整后的答复。' },
    { type: 'end', content: '调整后的答复。', hasTools: false },
  ]);
  assert.equal(result.text, '候选答复。\n\n调整后的答复。');
  assert.equal(h.requests.length, 2);
  assert.match(h.requests[1].messages.at(-1).content, /改用第二种方案/);
});

test('缺少工具名的占位调用不会把回复误标为带工具', async () => {
  const h = harness([
    reply([{ content: '回答。' }, { tool_calls: [{ index: 0, function: { arguments: '{}' } }] }], 'tool_calls'),
  ]);
  const result = await h.run();
  assert.equal(result.text, '回答。');
  assert.deepEqual(h.trace.at(-1), { type: 'end', content: '回答。', hasTools: false });
  assert.equal(h.trace.filter((event) => event.type === 'execute').length, 0);
});

test('没有正文的工具回复也保留模型调用边界', async () => {
  const h = harness([
    reply([{ tool_calls: readCall }], 'tool_calls'),
    reply([{ content: '最终答复。' }]),
  ]);
  const result = await h.run();
  assert.deepEqual(h.trace[1], { type: 'end', content: '', hasTools: true });
  assert.equal(h.trace.filter((event) => event.type === 'start').length, 2);
  assert.equal(result.text, '最终答复。');
});

function responseBuffer() {
  const message = { id: 'assistant_1', role: 'assistant', content: '', createdAt: 1 };
  return { message, buffer: new ChatResponseBuffer(message) };
}

test('分段缓冲器同步累计正文，只在有正文的回复之间插入一组空行', () => {
  const { message, buffer } = responseBuffer();
  const first = buffer.start('response_1', 'user_1', 10);
  buffer.append('先看');
  buffer.append('代码。');
  buffer.seal('先看代码。', true);
  assert.equal(buffer.current, first);
  assert.equal(first.afterMessageId, 'user_1');
  assert.equal(first.createdAt, 10);
  assert.equal(first.phase, 'progress');
  const second = buffer.start('response_2', 'tool_1', 20);
  assert.equal(message.content, '先看代码。');
  buffer.append('最终');
  buffer.append('答复。');
  buffer.seal('最终答复。', false);
  assert.equal(message.content, '先看代码。\n\n最终答复。');
  assert.equal(buffer.current, second);
  assert.equal(second.phase, 'answer');
  assert.equal(message.responses, buffer.responses);
  assert.equal(buffer.responses.length, 2);
});

test('分段缓冲器的撤回只影响第二段，撤空后重试不会重复插入边界', () => {
  const { message, buffer } = responseBuffer();
  buffer.start('response_1', 'user_1', 10);
  buffer.append('已确认。');
  buffer.seal('已确认。', true);
  buffer.start('response_2', 'tool_1', 20);
  buffer.append('失败草稿');
  buffer.retract(2);
  assert.equal(message.content, '已确认。\n\n失败');
  assert.equal(buffer.responses[0].content, '已确认。');
  buffer.retract(100);
  assert.equal(buffer.current.content, '');
  assert.equal(message.content, '已确认。');
  buffer.append('重试完成。');
  buffer.seal('重试完成。', false);
  assert.equal(message.content, '已确认。\n\n重试完成。');
  assert.equal(buffer.responses.length, 2);
  assert.equal(buffer.responses[0].phase, 'progress');
});

test('候选答复在下一段开始时变为进度，保留其文本与原有锚点', () => {
  const { message, buffer } = responseBuffer();
  const candidate = buffer.start('candidate', 'user_1', 10);
  buffer.append('候选答复。');
  buffer.seal('候选答复。', false);
  assert.equal(candidate.phase, 'answer');
  const continued = buffer.start('continued', 'steering_1', 20);
  assert.equal(candidate.phase, 'progress');
  assert.equal(candidate.content, '候选答复。');
  assert.equal(candidate.afterMessageId, 'user_1');
  assert.equal(continued.afterMessageId, 'steering_1');
  assert.equal(continued.phase, 'draft');
  assert.equal(message.content, '候选答复。');
  buffer.append('调整后的答复。');
  buffer.seal('调整后的答复。', false);
  assert.equal(message.content, '候选答复。\n\n调整后的答复。');
  assert.equal(continued.phase, 'answer');
});

test('空正文工具段仍保留配对调用，后续答复没有多余开头空行', () => {
  const { message, buffer } = responseBuffer();
  const toolResponse = buffer.start('tool_response', 'user_1', 10);
  buffer.seal('', true);
  const calls = [{ id: 'call_1', name: 'read_file', args: '{"path":"demo.ts"}', result: '文件内容' }];
  toolResponse.toolCalls = calls;
  buffer.start('answer', 'tool_1', 20);
  buffer.append('最终答复。');
  buffer.seal('最终答复。', false);
  assert.equal(toolResponse.content, '');
  assert.equal(toolResponse.phase, 'progress');
  assert.equal(toolResponse.toolCalls, calls);
  assert.equal(buffer.responses[0], toolResponse);
  assert.equal(buffer.responses.length, 2);
  assert.equal(message.content, '最终答复。');
});

test('seal 后追加的本地警告同时保留在当前段和累计正文中', () => {
  const { message, buffer } = responseBuffer();
  buffer.start('response_1', 'user_1', 10);
  buffer.append('前一段。');
  buffer.seal('前一段。', true);
  buffer.start('response_2', 'tool_1', 20);
  buffer.append('未说完');
  buffer.seal('未说完', false);
  buffer.append('\n\n⚠ 回复被长度上限截断');
  assert.equal(buffer.current.content, '未说完\n\n⚠ 回复被长度上限截断');
  assert.equal(buffer.current.phase, 'answer');
  assert.equal(buffer.responses[0].content, '前一段。');
  assert.equal(message.content, '前一段。\n\n未说完\n\n⚠ 回复被长度上限截断');
  const empty = responseBuffer();
  empty.buffer.start('empty', 'user_1', 10);
  empty.buffer.seal('', false);
  empty.buffer.append('\n\n⚠ 工具调用没有名称');
  assert.equal(empty.message.content, '\n\n⚠ 工具调用没有名称');
});

test('工具中断后单独建立说明段，保留旧进度段及其工具调用', () => {
  const { message, buffer } = responseBuffer();
  const progress = buffer.start('progress', 'user_1', 10);
  buffer.append('开始读文件。');
  buffer.seal('开始读文件。', true);
  progress.toolCalls = [{ id: 'call_1', name: 'read_file', args: '{}', result: '已开始' }];
  const interrupted = buffer.start('interrupted', 'tool_1', 20);
  buffer.append('⚠ 用户停止了这一轮');
  assert.equal(progress.phase, 'progress');
  assert.equal(progress.content, '开始读文件。');
  assert.equal(progress.toolCalls[0].id, 'call_1');
  assert.equal(interrupted.phase, 'draft');
  assert.equal(interrupted.content, '⚠ 用户停止了这一轮');
  assert.equal(buffer.current, interrupted);
  assert.equal(message.content, '开始读文件。\n\n⚠ 用户停止了这一轮');
});

test('按需取表：tool_find 取到的参数表，从下一轮请求起随 tools 下发', async () => {
  const onDemand = { type: 'function', function: { name: 'comfyui_run', description: '提交工作流', parameters: { type: 'object', properties: {} } } };
  let active = [tools[0]]; // 起步只有常驻的那一个
  const findCall = [{ index: 0, id: 'f1', type: 'function', function: { name: 'tool_find', arguments: '{"name":"comfyui_run"}' } }];
  const useCall = [{ index: 0, id: 'c1', type: 'function', function: { name: 'comfyui_run', arguments: '{}' } }];
  const h = harness([
    reply([{ tool_calls: findCall }], 'tool_calls'),
    reply([{ tool_calls: useCall }], 'tool_calls'),
    reply([{ content: '好了' }]),
  ], {
    toolsArg: () => active,
    runner: async (name) => {
      if (name === 'tool_find') {
        active = [...active, onDemand];
        return '参数表：{}';
      }
      return `已执行 ${name}`;
    },
  });
  await h.run();
  const namesOf = (i) => h.requests[i].tools.map((tool) => tool.function.name);
  assert.deepEqual(namesOf(0), ['read_file']);
  assert.deepEqual(namesOf(1), ['read_file', 'comfyui_run']);
  assert.deepEqual(namesOf(2), ['read_file', 'comfyui_run']);
});


test('工具附图保留标记顺序，原工具消息只保留文字并报告丢失图片', async () => {
  const seen = [];
  const h = harness([
    reply([{ tool_calls: readCall }], 'tool_calls'),
    reply([{ content: '完成。' }]),
  ], {
    runner: async () => '工具正文\n[[see: "first.png"]]\n[[see: lost.png]]\n[[see: second.png]]',
    existsSync: (file) => ['first.png', 'second.png'].includes(file),
    seePart: async (file) => {
      seen.push(file);
      return { type: 'image_url', image_url: { url: 'image:' + file } };
    },
  });
  await h.run();
  assert.deepEqual(seen, ['first.png', 'second.png']);
  const messages = h.requests[1].messages;
  const tool = messages.find(message => message.tool_call_id === 'read_1');
  assert.match(tool.content, /工具正文/);
  assert.doesNotMatch(tool.content, /\[\[see:/);
  assert.match(h.trace.find(entry => entry.type === 'tool').result, /lost\.png/);
  const images = messages.find(message => message.role === 'user' && Array.isArray(message.content));
  assert.deepEqual(images.content.slice(1).map(part => part.image_url.url), ['image:first.png', 'image:second.png']);
});
