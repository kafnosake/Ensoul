/*
 * prefix-guard（命中率守卫）的语义钉子。
 *
 * 为什么要单独钉这一组：守卫的产物是"断没断、白读多少"，这两件事会直接进日志、
 * 进告警、甚至左右装配层要不要动请求。它报错的代价不是测试红一条，而是：
 *
 *   · 报多了 —— 每轮正常追加都喊"断了"，告警成常态，真正的断点没人看；
 *   · 报少了 —— 系统提示悄悄变了也不吭声，命中率掉了还在找别的原因。
 *
 * 所以这里钉死三件关键语义：
 *   ① 纯追加不算断点（缓存友好），但改中段必须精确指到"第几条"；
 *   ② 尾长的口径是"本次请求还剩多少字符"，不是上一轮的；
 *   ③ canonicalJson 排序键、不排序数组 —— 顺序改了就是不同请求。
 *
 * 怎么加载被测模块：仓库是 commonjs，被测文件是 TS，`--experimental-strip-types`
 * 在 Windows + 不同 node 小版本上不稳。这里改用仓库 devDependencies 里已有的
 * typescript 转译守卫和共享估算器，落到临时目录再 require —— 单测自足、不碰构建产物，
 * 也不要求先跑 `npm run build:main`（否则改了 TS 忘了 build 会测到旧代码）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-prefix-guard-'));
for (const name of ['token-estimate', 'prefix-guard']) {
  const fileName = name + '.ts';
  const source = fs.readFileSync(path.join(root, 'src', 'main', fileName), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName,
  }).outputText;
  fs.writeFileSync(path.join(box, name + '.js'), compiled, 'utf8');
}

const {
  canonicalJson,
  segmentsOf,
  hashOf,
  diffPrefix,
  estimateTokens,
  PrefixTracker,
} = require(path.join(box, 'prefix-guard.js'));

test.after(() => {
  // 删之前先确认删的是自己建的临时目录，不是别处（仓库里出过路径拼错的静默事故）
  assert.equal(path.dirname(path.resolve(box)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(box).startsWith('ensoul-prefix-guard-'));
  fs.rmSync(box, { recursive: true, force: true });
});

const seg = (system, tools, messages) => ({ system, tools, messages });
const chars = (...parts) => parts.join('').length;

// ── canonicalJson ────────────────────────────────────────────────────────

test('canonicalJson：同一个对象不同键顺序 → 同一串', () => {
  const a = canonicalJson({ model: 'm', temperature: 0.2, tools: [{ b: 1, a: 2 }] });
  const b = canonicalJson({ tools: [{ a: 2, b: 1 }], temperature: 0.2, model: 'm' });
  assert.equal(a, b);
});

test('canonicalJson：嵌套几层也一样稳（键序无影响）', () => {
  const a = canonicalJson({ x: { p: 1, q: { m: [1, 2], n: null } }, y: true });
  const b = canonicalJson({ y: true, x: { q: { n: null, m: [1, 2] }, p: 1 } });
  assert.equal(a, b);
});

test('canonicalJson：数组顺序不同 → 不同串（token 顺序变了就是不同请求）', () => {
  assert.notEqual(canonicalJson(['a', 'b']), canonicalJson(['b', 'a']));
  assert.notEqual(
    canonicalJson({ tools: [1, 2] }),
    canonicalJson({ tools: [2, 1] }),
  );
});

test('canonicalJson：不留空白、undefined 当不存在、非有限数落成 null', () => {
  assert.equal(canonicalJson({ a: 1, b: 'x' }), '{"a":1,"b":"x"}');
  assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
  assert.equal(canonicalJson([1, undefined, 2]), canonicalJson([1, 2]));
  assert.equal(canonicalJson(undefined), '');
  assert.equal(canonicalJson(Number.NaN), 'null');
  assert.equal(canonicalJson(null), 'null');
  // 环引用不抛（守卫挂在发请求的必经路上，不能在这里炸）
  const loop = { a: 1 };
  loop.self = loop;
  assert.equal(typeof canonicalJson(loop), 'string');
});

// ── segmentsOf ───────────────────────────────────────────────────────────

test('segmentsOf：OpenAI 形状（messages[0] 是 system，tools 在顶层）', () => {
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }];
  const body = {
    model: 'm',
    messages: [
      { role: 'system', content: '你是 ensoul' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在' },
    ],
    tools,
  };
  const out = segmentsOf(body);
  assert.equal(out.system, canonicalJson({ role: 'system', content: '你是 ensoul' }));
  assert.equal(out.tools, canonicalJson(tools));
  assert.equal(out.messages.length, 2, 'system 那条不该留在 messages 里，否则改一次报两次断');
  assert.equal(out.messages[0], canonicalJson({ role: 'user', content: '你好' }));
  assert.equal(out.messages[1], canonicalJson({ role: 'assistant', content: '在' }));
});

test('segmentsOf：anthropic 形状（独立 system 字段 / 顶层 messages / tools）', () => {
  const tools = [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }];
  const body = {
    model: 'm',
    system: '你是 ensoul',
    messages: [
      { role: 'user', content: '你好' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '看一下图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
    ],
    tools,
  };
  const out = segmentsOf(body);
  assert.equal(out.system, canonicalJson('你是 ensoul'));
  assert.equal(out.tools, canonicalJson(tools));
  assert.equal(out.messages.length, 2);
  // content 是 parts 数组时整体规范化：不拆、不丢字段
  assert.equal(out.messages[1], canonicalJson(body.messages[1]));
});

test('segmentsOf：没有 system → system 空串；没有 tools → tools 空串；[] 与 undefined 等价', () => {
  const bare = segmentsOf({ messages: [{ role: 'user', content: 'x' }] });
  assert.equal(bare.system, '');
  assert.equal(bare.tools, '');

  const emptyTools = segmentsOf({ messages: [{ role: 'user', content: 'x' }], tools: [] });
  assert.equal(emptyTools.tools, '', '声明了空数组和没声明，在报文里都是"没有工具"');

  const nullSystem = segmentsOf({ system: null, messages: [] });
  assert.equal(nullSystem.system, '');
  assert.deepEqual(nullSystem.messages, []);
});

test('segmentsOf：开头连着的 system/developer 都并进系统段', () => {
  const out = segmentsOf({
    messages: [
      { role: 'system', content: 'A' },
      { role: 'developer', content: 'B' },
      { role: 'user', content: 'C' },
    ],
  });
  assert.equal(out.system, canonicalJson([{ role: 'system', content: 'A' }, { role: 'developer', content: 'B' }]));
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0], canonicalJson({ role: 'user', content: 'C' }));
});

test('segmentsOf：多模态 parts 里键序不同 → 规范化后相同', () => {
  const one = segmentsOf({
    messages: [{ role: 'user', content: [{ text: 'hi', type: 'text' }] }],
  });
  const two = segmentsOf({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.equal(one.messages[0], two.messages[0]);
});

test('segmentsOf：无效输入退化成空请求而不是抛异常', () => {
  for (const bad of [null, undefined, 42, 'not json', [], '{']) {
    assert.deepEqual(segmentsOf(bad), { system: '', tools: '', messages: [] });
  }
  // 字符串形态（真实 POST body 就是字符串）必须能拆
  const fromString = segmentsOf(JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }));
  assert.equal(fromString.messages.length, 1);
});

// ── hashOf ───────────────────────────────────────────────────────────────

test('hashOf：16 位十六进制、稳定、不同内容不同指纹', () => {
  assert.match(hashOf('abc'), /^[0-9a-f]{16}$/);
  assert.equal(hashOf('abc'), hashOf('abc'));
  assert.notEqual(hashOf('abc'), hashOf('abd'));
});

// ── estimateTokens ───────────────────────────────────────────────────────

test('estimateTokens：中文一字一 token，其余三字符一 token', () => {
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(-5), 0);
  // 只有字符数（分不清宽窄）时按 3:1 下界估
  assert.equal(estimateTokens(3), 1);
  assert.equal(estimateTokens(6), 2);
  // 带原文时按宽字符精确算：4 个汉字 → 4 token
  assert.equal(estimateTokens(4, '中文字符'), 4);
  assert.equal(estimateTokens(2, '中a文'), 1 + 1 / 3);
  assert.equal(estimateTokens(5, '中文'), 3);
  // 混排："你好ab" 2 宽 + 2 窄 = 2 + 2/3
  assert.ok(Math.abs(estimateTokens(4, '你好ab') - (2 + 2 / 3)) < 1e-9);
});

// ── diffPrefix ───────────────────────────────────────────────────────────

test('diffPrefix：完全一样 → same:true、零白读', () => {
  const a = seg('S', 'T', ['m0', 'm1']);
  const d = diffPrefix(a, seg('S', 'T', ['m0', 'm1']));
  assert.equal(d.same, true);
  assert.equal(d.tailChars, 0);
  assert.equal(d.commonMessages, 2);
});

test('diffPrefix：只改 tools → at:tools，尾长从工具表算起', () => {
  const prev = seg('S', 'T1', ['m0', 'm1']);
  const next = seg('S', 'T-LONGER', ['m0', 'm1']);
  const d = diffPrefix(prev, next);
  assert.equal(d.same, false);
  assert.equal(d.at, 'tools');
  assert.equal(d.tailChars, chars(next.tools, 'm0', 'm1'));
  assert.match(d.detail, /工具表/);
});

test('diffPrefix：只改 system → at:system，尾长含工具表与全部消息', () => {
  const prev = seg('S1', 'T', ['m0', 'm1']);
  const next = seg('S2', 'T', ['m0', 'm1']);
  const d = diffPrefix(prev, next);
  assert.equal(d.same, false);
  assert.equal(d.at, 'system');
  assert.equal(d.tailChars, chars(next.system, next.tools, 'm0', 'm1'));
  assert.match(d.detail, /系统提示/);
});

test('diffPrefix：改第 3 条消息 → commonMessages:2，尾长只算从它开始的部分', () => {
  const prev = seg('S', 'T', ['m0', 'm1', 'm2', 'm3']);
  const next = seg('S', 'T', ['m0', 'm1', 'mX', 'm3']);
  const d = diffPrefix(prev, next);
  assert.equal(d.same, false);
  assert.equal(d.at, 'messages');
  assert.equal(d.commonMessages, 2);
  assert.equal(d.tailChars, chars('mX', 'm3'), '前两条还能命中，不该算进白读');
  assert.match(d.detail, /第 3 条/);
});

test('diffPrefix：纯追加不算断点（same:true、commonMessages 是上次条数、tailChars:0）', () => {
  const prev = seg('S', 'T', ['m0', 'm1']);
  const next = seg('S', 'T', ['m0', 'm1', 'm2', 'm3']);
  const d = diffPrefix(prev, next);
  assert.equal(d.same, true, '追加是缓存友好的，报断点会让正常对话每轮都报警');
  assert.equal(d.at, 'messages');
  assert.equal(d.commonMessages, 2);
  assert.equal(d.tailChars, 0);
});

test('diffPrefix：消息变少 → same:false，但本次没有更多字符要重算', () => {
  const prev = seg('S', 'T', ['m0', 'm1', 'm2']);
  const next = seg('S', 'T', ['m0']);
  const d = diffPrefix(prev, next);
  assert.equal(d.same, false);
  assert.equal(d.at, 'messages');
  assert.equal(d.commonMessages, 1);
  assert.equal(d.tailChars, 0);
});

test('diffPrefix：system 与 tools 同时变 → 只报最早那段（system）', () => {
  const d = diffPrefix(seg('S1', 'T1', ['m0']), seg('S2', 'T2', ['m0']));
  assert.equal(d.same, false);
  assert.equal(d.at, 'system');
});

// ── PrefixTracker ────────────────────────────────────────────────────────

const openAiBody = (system, userText, extra = []) => ({
  model: 'm',
  messages: [
    { role: 'system', content: system },
    { role: 'user', content: userText },
    ...extra,
  ],
  tools: [],
});

test('PrefixTracker：第一次 observe 只记基线，返回 null', () => {
  const t = new PrefixTracker();
  assert.equal(t.observe(openAiBody('S', 'hi')), null);
  assert.equal(t.breaks, 0);
  assert.equal(t.brokenChars, 0);
  assert.equal(t.brokenTokens, 0);
});

test('PrefixTracker：相同请求再 observe → same:true，不触发 onBreak', () => {
  const hits = [];
  const t = new PrefixTracker({ onBreak: (info) => hits.push(info) });
  const body = openAiBody('S', 'hi');
  t.observe(JSON.stringify(body));
  const d = t.observe(JSON.stringify(body));
  assert.ok(d);
  assert.equal(d.same, true);
  assert.equal(hits.length, 0);
  assert.equal(t.breaks, 0);
});

test('PrefixTracker：纯追加一条消息不打断（同一轮里每轮都会发生）', () => {
  const hits = [];
  const t = new PrefixTracker({ onBreak: (info) => hits.push(info) });
  t.observe(openAiBody('S', 'hi'));
  const d = t.observe(openAiBody('S', 'hi', [{ role: 'assistant', content: '好的' }]));
  assert.ok(d);
  assert.equal(d.same, true);
  assert.equal(hits.length, 0);
  assert.equal(t.breaks, 0);
  assert.equal(t.brokenChars, 0);
});

test('PrefixTracker：断一次 → breaks 1、brokenChars/tokens > 0、onBreak 拿到 seq 1', () => {
  const hits = [];
  const t = new PrefixTracker({ onBreak: (info) => hits.push(info) });
  t.observe(openAiBody('S', '你好'));
  const d = t.observe(openAiBody('S 改了', '你好'));
  assert.ok(d);
  assert.equal(d.same, false);
  assert.equal(d.at, 'system');
  assert.equal(t.breaks, 1);
  assert.ok(t.brokenChars > 0);
  assert.ok(t.brokenTokens > 0);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].seq, 1);
  assert.equal(hits[0].at, 'system');
  assert.ok(hits[0].tailTokens > 0);
  assert.equal(hits[0].tailChars, t.brokenChars);
});

test('PrefixTracker：连续断两次 → 计数 2，seq 递增', () => {
  const seqs = [];
  const t = new PrefixTracker({ onBreak: (info) => seqs.push(info.seq) });
  t.observe(openAiBody('S', 'hi'));
  t.observe(openAiBody('S1', 'hi'));
  t.observe(openAiBody('S2', 'hi'));
  assert.equal(t.breaks, 2);
  assert.deepEqual(seqs, [1, 2]);
});

test('PrefixTracker：reset() 后重新记基线，计数归零', () => {
  const t = new PrefixTracker();
  t.observe(openAiBody('S', 'hi'));
  t.observe(openAiBody('S1', 'hi'));
  assert.equal(t.breaks, 1);
  assert.ok(t.brokenChars > 0);

  t.reset();
  assert.equal(t.breaks, 0);
  assert.equal(t.brokenChars, 0);
  assert.equal(t.brokenTokens, 0);
  assert.equal(t.observe(openAiBody('完全不同的', '别的')), null, 'reset 之后第一次只记基线');
  assert.equal(t.breaks, 0);
});

test('PrefixTracker：字符串 body 与对象 body 混着用也能比（实际调用两种都会出现）', () => {
  const t = new PrefixTracker();
  t.observe(openAiBody('S', 'hi'));
  const d = t.observe(JSON.stringify(openAiBody('S', 'hi')));
  assert.ok(d);
  assert.equal(d.same, true);
});

test('PrefixTracker：onBreak 自己抛异常不影响 observe 返回，也不弄丢计数', () => {
  const t = new PrefixTracker({ onBreak: () => { throw new Error('观察者坏了'); } });
  t.observe(openAiBody('S', 'hi'));
  const d = t.observe(openAiBody('S1', 'hi'));
  assert.ok(d);
  assert.equal(d.same, false);
  assert.equal(t.breaks, 1);
  assert.ok(t.brokenChars > 0);
});

test('PrefixTracker：body 解析不出来时不动基线（别把真账搅浑）', () => {
  const t = new PrefixTracker();
  t.observe(openAiBody('S', 'hi'));
  assert.equal(t.observe('{ 半截字符串'), null);
  const d = t.observe(openAiBody('S', 'hi'));
  assert.ok(d);
  assert.equal(d.same, true);
  assert.equal(t.breaks, 0);
});

/* ── 跨轮接续：基线可以由装配层从上一轮带进来 ───────────────────────── */

test('PrefixTracker：给了 baseline 时，第一次观测就会和它比（轮首被改坏也看得见）', () => {
  const seed = new PrefixTracker();
  seed.observe(openAiBody('S', 'hi'));
  const carried = seed.snapshot();
  assert.ok(carried, 'snapshot 要能拿到最后一帧');

  // 轮首正常追加一条用户消息：不算断点
  const ok = new PrefixTracker({ baseline: carried });
  const d1 = ok.observe(openAiBody('S', 'hi', '下一句'));
  assert.ok(d1, '带基线时第一次观测就该有结论，而不是 null');
  assert.equal(d1.same, true);
  assert.equal(ok.breaks, 0);

  // 轮首被改坏（系统提示变了）：必须报断点，而且指到 system
  const bad = new PrefixTracker({ baseline: carried });
  const d2 = bad.observe(openAiBody('S 变了', 'hi'));
  assert.ok(d2);
  assert.equal(d2.same, false);
  assert.equal(d2.at, 'system');
  assert.equal(bad.breaks, 1);
});

test('PrefixTracker：没给 baseline 时第一次仍是 null，snapshot 不覆盖调用方的旧基线', () => {
  const seed = new PrefixTracker();
  seed.observe(openAiBody('S', 'hi'));
  const carried = seed.snapshot();

  const fresh = new PrefixTracker();
  assert.equal(fresh.observe(openAiBody('S', 'hi')), null, '第一次只记基线');
  assert.ok(fresh.snapshot(), '观测之后 snapshot 有值');

  // 装配层用 `?? 旧值` 的写法时，null 不该把旧基线冲掉
  const keep = fresh.snapshot() ?? carried;
  assert.equal(keep.system, carried.system);
});

/* ── anthropic 的 cache_control：它不进 token 流，不许被当成断点 ───────────── */

test('cache_control 不算变化：最后一条消息从「带标记的 parts」变回「纯字符串」仍是同一份前缀', () => {
  const withMark = {
    messages: [
      { role: 'system', content: 'S' },
      { role: 'user', content: '早先那句' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '回答', cache_control: { type: 'ephemeral' } }],
      },
    ],
  };
  const withoutMark = {
    messages: [
      { role: 'system', content: 'S' },
      { role: 'user', content: '早先那句' },
      { role: 'assistant', content: '回答' },
    ],
  };
  const t = new PrefixTracker();
  t.observe(withMark);
  const d = t.observe(withoutMark);
  assert.ok(d);
  assert.equal(d.same, true, 'cache_control + parts→string 在服务端是同一串 token，不该报警');
  assert.equal(t.breaks, 0);
});

test('anthropic 顶层 system 带 cache_control / 是 parts 数组时也不误报', () => {
  const a = { system: [{ type: 'text', text: '你是助手' }], messages: [{ role: 'user', content: 'hi' }] };
  const b = { system: '你是助手', messages: [{ role: 'user', content: 'hi' }] };
  const t = new PrefixTracker();
  t.observe(a);
  const d = t.observe(b);
  assert.ok(d);
  assert.equal(d.same, true);
});

test('带图的 parts 不许被压平：内容真的不同就要报断点', () => {
  const a = { messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:x' } }] }] };
  const b = { messages: [{ role: 'user', content: '看图' }] };
  const t = new PrefixTracker();
  t.observe(a);
  const d = t.observe(b);
  assert.ok(d);
  assert.equal(d.same, false);
  assert.equal(d.at, 'messages');
});
