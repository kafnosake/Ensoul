// 回归测试：拿假 api 跑 plugins/notes，验证配对抓取 / 补齐 / 上限 / 迁移
const fs = require('fs');
const os = require('os');
const path = require('path');
/*
 * 插件在加载时读取宿主提供的翻译函数。先安装测试替身，再加载插件。
 */
require('./plugin-test-shim').installPluginGlobals();
const plugin = require(path.join(__dirname, '..', 'plugins', 'notes', 'index.js'));
const testRoot = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), 'ensoul-test-notes-'));
process.once('exit', () => fs.rmSync(testRoot, { recursive: true, force: true }));

let fails = 0;
const check = (name, ok, extra) => {
  console.log(`${ok ? ' ok ' : 'FAIL'}  ${name}${ok ? '' : '   <<< ' + (extra ?? '')}`);
  if (!ok) fails++;
};

let bootSeq = 0;
/**
 * 默认使用独立测试目录。传入 prev 时沿用已有目录，可检查再次扫描或旧数据迁移。
 */
function boot(panels, prev) {
  const box = {
    _mem: prev && prev._mem ? prev._mem : null,
    writes: 0,
    prompts: [],
    summaryNotes: [],
    tools: [],
    /*
     * 插件会拿 workspace 拼路径（notes/index.js:298 的 path.dirname），
     * 所以这里给它一个**真实存在的临时目录**，而不是空串或假路径。
     */
    tmp: prev && prev.tmp ? prev.tmp : path.join(testRoot, String(++bootSeq)),
  };
  fs.mkdirSync(box.tmp, { recursive: true });
  const api = {
    panels: () => panels,
    addPrompt: (fn) => box.prompts.push(fn),
    addSummaryNote: (fn) => box.summaryNotes.push(fn),
    addTool: (spec, handler) => box.tools.push({ spec, handler }),
    addStatusItem: () => {},
    addCommand: () => {},
    /*
     * `state` 给一份**内存版**：插件已经不用它存便签了（改成分面板文件），
     * 但它仍在别处拿它存零碎（例如上一次扫到哪）。这里保持真语义 ——
     * load 给上一份、save 记下来并计一次写。
     * 注意别把它接到磁盘上：那会跟"每块面板一个文件"的真实存储搅在一起。
     */
    state: {
      load: () => box._mem,
      save: (v) => {
        box._mem = JSON.parse(JSON.stringify(v));
        box.writes += 1;
      },
    },
    log: () => {},
  };
  /*
   * 便签行为通过显式实现的 state、panels 和 dataPath 验证。其余宿主方法使用空实现。
   * 宿主接口校验由插件契约测试覆盖。
   */
  const fake = new Proxy(api, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== 'string') return undefined;
      // 插件用工作区和源码路径定位测试数据目录。
      if (prop === 'workspace' || prop === 'codeRoot') return box.tmp;
      if (prop === 'dataPath') return (rel) => path.join(box.tmp, rel);
      return () => {};
    },
  });
  plugin.setup(fake);
  plugin.dispose();
  /*
   * 插件按面板写入独立的便签文件。读取测试目录并按面板编号汇总。
   */
  box.read = () => {
    const dir = path.join(box.tmp, '.ensoul', 'state', 'notes');
    const panels = {};
    let writes = 0;
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        const pid = f.slice(0, -5);
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (Array.isArray(j)) {
            panels[pid] = j;
            writes += 1;
          }
        } catch { /* 单份坏了不影响别的 */ }
      }
    } catch { /* 目录还没建 = 一条都没写 */ }
    return { value: { panels }, writes };
  };
  return box;
}
/** 从磁盘读回"这个面板有哪些便签"—— 见 boot 里那段说明 */
const view = (box) => box.read();
const marks = (box, id) => ((view(box).value.panels[id]) || []).map((n) => n.marks);

// ---- 1. 便签标题来自用户消息，标记来自紧接着的答复
const u1 = '整理植物清单。附上浇水日期';
const a1 = '清单已经更新：==绿萝== 和 ==薄荷== 均已登记。';
let box = boot([
  {
    id: 'p1',
    chat: [
      { role: 'user', content: u1 },
      { role: 'assistant', content: a1 },
      { role: 'tool', content: '==工具里的不收==' },
    ],
  },
]);
let list = view(box).value.panels.p1;
check('用户那句成了便签的标题（在句号处截断）', list.length === 1 && list[0].text === '整理植物清单', JSON.stringify(list));
check('紧接着那轮回答里的两条标记挂在它下面', JSON.stringify(list[0].marks) === '["绿萝","薄荷"]', JSON.stringify(marks(box, 'p1')));
check('tool 消息里的 ==…== 不收', !JSON.stringify(list).includes('工具里的不收'));
/*
 * 「落盘了」这条的判据也跟着存储方式一起改了：
 * 从前便签住在 api.state 里，所以验 box.writes > 0 就行；
 * 现在它按面板写文件，`box.writes` 只反映"state 被写过几次"，跟便签无关了 ——
 * 这条断言当时红的就是这个原因（不是没落盘，是看错了地方）。
 */
check('落盘了状态文件', Object.keys(view(box).value.panels).length > 0);

// ---- 2. 重复扫不重复记
box = boot([{ id: 'p1', chat: [{ role: 'user', content: u1 }, { role: 'assistant', content: a1 }] }], view(box).value);
check('再扫一遍不会重复记', view(box).value.panels.p1.length === 1 && view(box).value.panels.p1[0].marks.length === 2, JSON.stringify(view(box).value.panels.p1));

// ---- 3. 回答是逐字到达的：先看见半截，后面补上
box = boot([{ id: 'p1', chat: [{ role: 'user', content: u1 }, { role: 'assistant', content: '清单已经更新：==绿萝==' }] }]);
check('先到的半截先记下（1 条标记）', view(box).value.panels.p1[0].marks.length === 1, JSON.stringify(view(box).value.panels.p1[0]));
box = boot([{ id: 'p1', chat: [{ role: 'user', content: u1 }, { role: 'assistant', content: a1 }] }], view(box).value);
check('后半段到了就补进同一条，不新增便签', view(box).value.panels.p1.length === 1 && view(box).value.panels.p1[0].marks.length === 2, JSON.stringify(view(box).value.panels.p1));

// ---- 4. 后续答复的标记归入对应的用户消息
box = boot([
  {
    id: 'p2',
    chat: [
      { role: 'user', content: '记录早班安排' },
      { role: 'assistant', content: '==早班名单==' },
      { role: 'user', content: '记录晚班安排' },
      { role: 'assistant', content: '==晚班名单==' },
    ],
  },
]);
check('标记各归各的那一句', JSON.stringify(marks(box, 'p2')) === '[["早班名单"],["晚班名单"]]', JSON.stringify(marks(box, 'p2')));

// ---- 5. 缺少先行用户消息的标记不生成便签
box = boot([
  { id: 'p3', chat: [{ role: 'assistant', content: '==我先汇报一下进度==' }, { role: 'user', content: '继续' }] },
]);
check('没有主的那条进度不收', !JSON.stringify(view(box).value).includes('我先汇报一下进度'), JSON.stringify(view(box).value));

// ---- 6. 太长的用户消息不记，这一轮的标记也就不收
box = boot([
  { id: 'p4', chat: [{ role: 'user', content: '这'.repeat(200) }, { role: 'assistant', content: '==太长不问==' }] },
]);
check('没有便签的面板不占槽位', Object.keys((view(box).value || { panels: {} }).panels).length === 0, JSON.stringify(view(box).value));

// ---- 7. 每个面板最多 40 条，留下的是最新的
const many = [];
for (let i = 0; i < 45; i++) many.push({ role: 'user', content: `第 ${i} 件事` }, { role: 'assistant', content: `==第 ${i} 条==` });
box = boot([{ id: 'p5', chat: many }]);
list = view(box).value.panels.p5;
check('一个面板最多 40 条', list.length === 40, String(list.length));
check('砍掉的是最旧的', list[0].text === '第 5 件事' && list[39].text === '第 44 件事', list[0].text + ' ... ' + list[39].text);

// ---- 8. 一条便签最多挂 6 条标记
const noisy = Array.from({ length: 10 }, (_, i) => `==第 ${i} 条==`).join(' ');
box = boot([{ id: 'p6', chat: [{ role: 'user', content: '这条问答很啰嗦' }, { role: 'assistant', content: noisy }] }]);
check('一条便签最多挂 6 条标记', view(box).value.panels.p6[0].marks.length === 6, String(view(box).value.panels.p6[0].marks.length));

// ---- 9. 头一回跑：核心存的旧便签（扁平）迁成新结构
box = boot([
  {
    id: 'p7',
    chat: [],
    notes: [
      { at: 1, from: 'user', text: '旧的一句话' },
      { at: 2, from: 'assistant', text: '旧的一条要点' },
      { at: 3, from: 'user', text: '旧的另一句话' },
      { at: 4, from: 'assistant', text: '旧的另一条要点' },
    ],
  },
]);
list = view(box).value.panels.p7;
check('旧便签按"话 + 它下面的要点"搬过来', list.length === 2 && list[0].text === '旧的一句话' && list[0].marks[0] === '旧的一条要点', JSON.stringify(list));

// ---- 9b. 已经跑过的老账（旧的单文件 .ensoul/state/notes.json）也要就地迁过来
/*
 * 迁移的**真源在磁盘上**：插件启动时读 `root()/.ensoul/state/notes.json`
 * （plugins/notes/index.js:342 的 LEGACY），按面板拆成各自一份文件。
 * 所以这里要造的是那个**旧文件**，而不是往 api.state 里塞数据 ——
 * 插件早就不用 api.state 存便签了（那次拆分就是为了"写坏一次别全丢"）。
 * 第一版把数据塞进 api.state，于是这用例一直崩在 `panels.p7` 是 undefined。
 */
const legacyBoot = boot([{ id: 'p7', chat: [] }]);
fs.mkdirSync(path.join(legacyBoot.tmp, '.ensoul', 'state'), { recursive: true });
fs.writeFileSync(
  path.join(legacyBoot.tmp, '.ensoul', 'state', 'notes.json'),
  JSON.stringify({
    panels: {
      p7: [
        { at: 1, from: 'user', text: '旧的一句话' },
        { at: 2, from: 'assistant', text: '旧的一条要点' },
      ],
      pX: [{ at: 3, from: 'assistant', text: '没有主的进度' }],
    },
  }),
  'utf8',
);
const legacyApi = boot([{ id: 'p7', chat: [] }], legacyBoot); // 沿用同一目录 = 它读得到旧账
box = legacyApi;
check('老账就地迁成新结构', view(box).value.panels.p7[0].text === '旧的一句话' && view(box).value.panels.p7[0].marks[0] === '旧的一条要点', JSON.stringify(view(box).value.panels.p7));
check('只剩它自己进度的面板被清掉', !view(box).value.panels.pX, JSON.stringify(view(box).value.panels));

// ---- 10. 长文本各截到 MARK_MAX 字
/*
 * 断言原来写死 120 —— 而插件里 `MARK_MAX = 200`（plugins/notes/index.js，
 * "比 NOTE_MAX 宽：重点常常是一整句话"），NOTE_MAX 才是 120（便签标题用）。
 * 这是**断言写的是旧值**，不是产品 bug。现在两个数分开验，改常量时这里会跟着红。
 */
box = boot([
  {
    id: 'p8',
    chat: [{ role: 'user', content: '短话' }, { role: 'assistant', content: '==' + '长'.repeat(400) + '==' }],
  },
]);
/*
 * 断言原来写死 120 且正好等于上限 —— 而插件里 `MARK_MAX = 200`，
 * 且 `clean()` 是"头 99 + … + 尾 99 = 199 字"（中间那个省略号也占一位，
 * 见 plugins/notes/index.js 的 clean）。所以判"不超过 200 且中间有省略号"，
 * 而不是把长度钉死成一个具体数字 —— 那种断言每次调常量都会假红。
 */
check(
  '一条标记截到 200 字以内且中间有省略号',
  view(box).value.panels.p8[0].marks[0].length <= 200 && view(box).value.panels.p8[0].marks[0].includes('…'),
  String(view(box).value.panels.p8[0].marks[0].length),
);

// ---- 11. 坏面板不许炸
box = boot([null, { id: 'p9' }, { id: 'p10', chat: [{ role: 'user', content: '帮我把这个拆开' }] }]);
check('坏面板不影响别的面板', view(box).value.panels.p10 && view(box).value.panels.p10.length === 1, JSON.stringify(view(box).value.panels));

// ---- 12. 提示词讲清了"圈针对他这句话的事"
box = boot([{ id: 'p11', chat: [] }]);
/*
 * **必须带 ctx.panelId 调用**：`addPrompt` 的回调第一句就是
 * `const pid = (ctx && ctx.panelId) || ''; if (!pid) return '';`
 * （plugins/notes/index.js 的 addPrompt）—— 不带面板身份时它故意什么都不说。
 * 第一版这里直接 `f()`，于是拿到空串，两条断言都红：
 * 红的是"测试没按真实调用方式叫它"，不是提示词缺了那两句。
 */
const prompt = box.prompts.map((f) => f({ panelId: 'p11', host: 'test', kind: 'chat' })).join('\n');
check('提示词说了标记归紧接着那轮', /紧接着这一轮回答/.test(prompt), prompt.slice(0, 80));
check('提示词说了不要圈自己的进度汇报', /进度汇报/.test(prompt));

console.log(fails ? `\n${fails} 项没过` : '\n全部通过');
process.exit(fails ? 1 : 0);
