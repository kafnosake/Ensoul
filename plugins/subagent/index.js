const { createHash } = require('crypto');

/**
 * 分身预设（Agent Preset）。
 *
 * 为什么要有它：子代理存在的意义是**收窄作用域** —— 一个只负责查资料的分身，
 * 不该带着这整块面板六十多个工具上阵。工具清单摆在请求最前面，多一个就多一段
 * 无关上下文，既费钱又让它分心。
 *
 * 所以预设是「角色 + 工具子集」捆成一组：建分身时点一个名字，
 * 它就只拿到那一套手脚、只按那一份角色说明干活。
 *
 * 不点预设 = 老行为（整体继承父面板的工具与角色），一个字都不变。
 */
const PRESETS = [
  {
    name: 'researcher',
    label: '查资料',
    hint: '只读不写：搜索、抓网页、读文件、查历史做法',
    prompt: [
      '你是一个专门查资料的分身。',
      '只做一件事：把核对过的事实带回来，标明出处。',
      '不改任何文件、不跑构建、不动 git —— 那不是你的活。',
      '找不到就说找不到，别用印象补空白。',
    ].join(' '),
    tools: ['read_file', 'list_dir', 'glob', 'grep', 'search', 'web_search', 'web_fetch', 'recipe_search', 'tool_find'],
  },
  {
    name: 'coder',
    label: '写代码',
    hint: '读写文件、跑命令、构建、查符号',
    prompt: [
      '你是一个写代码的分身。',
      '先读再改：没看过的文件不许动手。改完按范围验证，别声称没验证过的事。',
      '做完一句话说清改了什么、怎么验的。',
    ].join(' '),
    tools: ['read_file', 'write_file', 'edit', 'patch_apply', 'patch_dry_run', 'list_dir', 'glob', 'grep', 'search', 'run_command', 'build_project', 'symbol_find', 'code_slice', 'type_check', 'tool_find'],
  },
  {
    name: 'reviewer',
    label: '审查',
    hint: '只看不改：读代码、查符号、看改动',
    prompt: [
      '你是一个审查的分身。',
      '只读，不动手。指出具体到文件与行的问题，按严重程度排，别写泛泛而谈的建议。',
      '没问题就直说没问题。',
    ].join(' '),
    tools: ['read_file', 'list_dir', 'glob', 'grep', 'search', 'symbol_find', 'code_slice', 'review_changes', 'git_status', 'git_diff', 'type_check', 'tool_find'],
  },
];

/** 按名字取预设；认不出就是没有（不猜） */
function presetOf(name) {
  const key = String(name || '').trim().toLowerCase();
  return key ? PRESETS.find((p) => p.name === key) || null : null;
}

/** 子代理状态按会话归属维护。 */
const NAME_MAX = 12;
/** 模型最爱填的几串空话：它们不是名字，等于没填 */
const GENERIC_NAMES = ['分身任务', '任务', '子代理', '子代理任务', '子任务', '分身', 'task', 'subagent', 'todo'];
/** 任务正文开头常见的虚词：留着它们只会白占那几个字的位置 */
const LEAD_FILLER = /^(帮我|帮忙|麻烦你?|请你?|劳驾|我们|你|把|将|给)\s*/;
/** 句子末尾常见的虚词：拼名字时落在末位会读着别扭（"核对 ComfyUI 里"） */
const TAIL_FILLER = /(\s|^)(的|里|与|和|在|了|把|将|对|为|中|上)$/;
/** 一段路径 / 文件名：这种段进名字没意义（".ensoul/state/tasks.json"） */
const PATH_LIKE = /[\\/]|^[\w.-]+\.\w{1,5}$/;
/** 纯序号段："2." "3、" —— 步骤编号不是活儿 */
const NUM_LIKE = /^\d+[.)、]?$/;

function deriveName(task) {
  let raw = String(task || '').replace(/\r/g, '');
  /*
   * ==先剥壳再说==：分身的任务正文常常是派单/转发来的，开头挂着一串
   * `【派单令牌 tk-xxx】任务内容：【核心诉求】` —— 不剥它，提炼出来的名字就是
   * 「派单」或者「核心诉求」，跟没命名一样。剥到真内容为止（连几层都可能）。
   */
  for (let i = 0; i < 6; i += 1) {
    const before = raw;
    raw = raw.replace(/^\s*【[^】]{0,20}】\s*/, '').replace(/^\s*任务内容[:：]\s*/, '');
    /*
     * 再剥一层**元描述**：`以下为派单原文，原样转发，不二次解释。`
     * 那不是活儿本身，只是转发时的口吻 —— 留着就会提炼出「以下为派单原文」这种名字。
     * 只在开头整句就是这种话时才砍（后面紧跟真内容），不是把任意"以下"开头都砍。
     */
    raw = raw.replace(/^\s*(以下|下面|下方)[^。；;！!？?\n]{0,40}[。；;！!？?\n]\s*/, '');
    raw = raw.replace(/^\s+/, '');
    if (raw === before) break;
  }
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const first = flat.split(/[。；;！!？?\n]/)[0].replace(/^[#>*\-·\d.,、)）\s]+/, '').trim();
  let s = first.replace(LEAD_FILLER, '');
  const colon = s.search(/[:：]/);
  if (colon >= 3) s = s.slice(0, colon);
  s = s.replace(/[（(【\[].*$/, '').replace(/[，,、.。\s]+$/, '').trim();
  if (!s) return '';
  if (s.length <= NAME_MAX) return s;
  /*
   * 长了就**按词拼**，别硬切：英文标识符被切一半（`necro_archiv`）比长一点更糟。
   * 逐段往里加，加不下就停 —— 已经加进去的那部分就是名字；一段都加不下
   * （首段是个长单词）就整段留着，只要不超过 20 字。路径段和步骤序号段直接跳过。
   */
  let acc = '';
  for (const seg of s.split(/[\s、·]+/).filter(Boolean)) {
    if (PATH_LIKE.test(seg) || NUM_LIKE.test(seg)) continue;
    const head = acc ? `${acc} ${seg}` : seg;
    if (head.length > NAME_MAX) {
      if (!acc) acc = seg.length <= 20 ? seg : seg.slice(0, NAME_MAX);
      break;
    }
    acc = head;
  }
  // 尾巴上挂着的虚词、标点剥掉（剥完太短就还回去，宁可留着也别交个空名字）
  const trimmed = acc.replace(/[，,、.。\s\/\\·_:-]+$/, '').replace(TAIL_FILLER, '').trim();
  let out = trimmed.length >= 3 ? trimmed : '';
  if (!out) {
    /*
     * **按词拼拼不出人话**（首段就一个字、下一段是个长标识符，比如
     * 「拆 phase_encounter 的外部依赖」只能拼出个「拆」）：退回按字符截，
     * 优先落在空格 / 斜杠 / 标点上，别把标识符拦腰截断在半路。
     */
    const win = s.slice(0, NAME_MAX + 1);
    let cut = -1;
    for (const ch of [' ', '、', '/', '\\', '·', '-', '_', '：', ':', '，', ',']) cut = Math.max(cut, win.lastIndexOf(ch));
    out = (cut >= 4 ? s.slice(0, cut) : s.slice(0, NAME_MAX)).replace(/[，,、.。\s\/\\·_:-]+$/, '').trim() || s.slice(0, NAME_MAX);
  }
  /*
   * ==截短了就得留个记号==：原句比名字长的时候，名字末尾补一个「…」。
   * 不补的话「从资源管理器把本地图片文」看着像写坏了（句子断在半截），
   * 补上才读得懂"这是截下来的前半句"。名字本身没被截（整句就是名字）就不补。
   * 顺带把截在半路的那半个引号/括号摘掉（`定时任务的「保存…」"…` 那种）。
   */
  out = out.replace(/[「『“"'（(【\[《]+$/, '').trim();
  return out.length < s.length ? `${out}…` : out;
}

/** 落进面板标题的那个名字：优先模型给的 title，空话就现提炼，实在没有才退回老词 */
function nameOf(spec) {
  const raw = String((spec && spec.title) || '').trim();
  if (raw && !GENERIC_NAMES.includes(raw.toLowerCase())) return raw;
  return deriveName(spec && spec.task) || t('分身任务');
}

/*
 * 子任务支持前台等待与后台执行。运行时负责把后台任务的结算交给父会话。
 *   1. **后台是默认**：`run_in_background` 缺省 true。调用只回一句 `started subagent <id>`，
 *      不等着 —— "互相独立的几件活，在同一条消息里一起派出去，然后接着干自己的"，
 *      这才可能真并发。
 *   2. **前台是例外**：`run_in_background: false` 才等它收工，而且只回**最终文本**；
 *      失败回 `Error: <原因>`。子 agent 中间的探索过程不进父级上下文。
 *   3. **结算由运行时主动推**：后台那一份跑完后，结算通知（结局 + 最后一条消息）由服务
 *      投递到父级会话 —— 它既不是这次调用的返回值，也不能在那儿 await。
 *
 * 这三条落地就两个东西：一个后台登记表（落盘，插件重载/重启都还认得），
 * 一个轮询结算并推给父级的巡检器。
 */
const SETTLED = ['completed', 'failed', 'cancelled', 'interrupted'];

/** 巡检间隔：2 秒。结算通知晚两秒没人介意，1 秒一次纯属白烧 */
const WATCH_INTERVAL = 2000;
/** 前台最多等多久（毫秒）。超过就如实回"还没收工"，别把父级那一轮无限期挂住 */
const FOREGROUND_MAX_MS = 300000;

/** 掐到上限，头尾都留（失败时的报错常在末尾，只留开头等于把诊断切掉） */
function clip(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.ceil(max / 2);
  const tail = max - head;
  return `${s.slice(0, head)}\n…（中间略）…\n${s.slice(-tail)}`;
}

/**
 * 落盘的两本账：
 *   · `watch`   —— 还在跑、等结算的后台分身：taskId → { parent, title, at }
 *   · `pending` —— 结算到了、但**父面板当时闲着**的通知：panelId → [{ text, at }]
 *
 * 落盘是因为插件改一行就重载：内存里存着的话，重载一次就有一批结算永远没人知道。
 */
function stateOf(api) {
  const raw = api.state.load({ watch: {}, pending: {} });
  const o = raw && typeof raw === 'object' ? raw : {};
  return {
    watch: (o.watch && typeof o.watch === 'object') ? o.watch : {},
    pending: (o.pending && typeof o.pending === 'object') ? o.pending : {},
  };
}

function stateSave(api, next) {
  try {
    api.state.save(next);
  } catch (e) {
    api.log(t('[subagent] 分身账写不进去：'), (e && e.message) || e);
  }
}

/**
 * 结算通知包含任务最终状态和最后一条助手消息。
 *
 * ══ 为什么末尾要多那两句 ═══════════════════════════════════════════════════
 *
 * 结算通知是**把模型叫醒的那句话**，说完它就该接着干了。而这正是原来漏掉的一环：
 * 父面板派完之后早早把"手上那部分"干完、把这一轮收了（status=done），于是结算
 * 到货时它只会"哦，回来了" —— 用户看到的还是一个半成品配一句"已交付"。
 *
 * 所以通知里要点明三件事：**这件回来了 / 还差几件 / 你现在该合起来一并交**。
 */
function settleNotice(rec, others) {
  const body = String(rec.result || '').trim();
  const left = Math.max(0, Number(others) || 0);
  return [
    t('【分身结算】{title}', { title: rec.title || t('分身任务') }),
    rec.error
      ? t('结局：{s} —— {e}', { s: rec.status, e: clip(rec.error, 800) })
      : t('结局：{s}', { s: rec.status }),
    body ? t('最后一条消息：\n{body}', { body: clip(body, 4000) }) : t('（它没有留下正文）'),
    t('这条是运行时主动推给你的，不是哪次工具调用的返回值。'),
    left > 0
      ? t('还有 {n} 件没回来 —— 别急着收尾：等它们到齐，再把自己那份和它们合起来一并交付。', { n: left })
      : t('这一件回来了，手上没有别的在外面了：把你那份和它的结果合起来，给用户一个完整的交付（别只回一句"分身回来了"就完事）。'),
  ].join('\n');
}

let pollTimer = null;

/**
 * 运行时主动投递后台任务的结算。
 *
 * 推给谁、怎么推，交给核心那条分流口（`api.send(..., {steer:true})` → index.ts 的
 * chatSteerer）：
 *   · 父面板正跑着 → 进插话盒子，模型走到下一个边界就读到，**不叠第二轮**；
 *   · 父面板空闲 → 启动新一轮，标记为 silent，避免将机器通知显示为用户消息。
 *
 * 送不出去（面板被关、这轮刚好在被掐）才退到 pending —— 那是兜底，不是常态：
 * 下回它开工时由 addPrompt 带上去，插件重载 / 软件重启也不丢。
 */
function deliverNotice(api, parent, rec, others = 0) {
  const text = settleNotice(rec, others);
  const queue = () => {
    try {
      const st = stateOf(api);
      const list = Array.isArray(st.pending[parent]) ? st.pending[parent] : [];
      list.push({ text, at: Date.now() });
      st.pending[parent] = list.slice(-20);
      stateSave(api, st);
    } catch (e) {
      api.log(t('[subagent] 结算通知排队失败：'), (e && e.message) || e);
    }
  };
  try {
    const p = api.send(parent, text, undefined, { steer: true });
    if (p && typeof p.then === 'function') {
      p.then((r) => { if (!r || !r.ok) queue(); }).catch(queue);
    }
  } catch (e) {
    api.log(t('[subagent] 结算通知送不出去，先记下来：'), (e && e.message) || e);
    queue();
  }
}

/**
 * 起巡检器（只在有后台挂在跑时需要）。已经在跑就什么都不做。
 *
 * ⚠ 落盘顺序有个坑：`deliverNotice` 也会读一次账再写（它要往 pending 里加东西），
 * 而这里手里那份 `st` 是**递送之前**读的 —— 拿它写回去就会把刚加进 pending 的
 * 结算通知整条盖掉（表现是"分身跑完了，通知永远没到"）。所以先递送、最后**重读**
 * 一次账再落盘。
 */
function startWatcher(api) {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    let st;
    try {
      st = stateOf(api);
    } catch {
      return;
    }
    const ids = Object.keys(st.watch);
    if (!ids.length) {
      stopWatcher();
      return;
    }
    const done = [];
    /** 这一趟里判定为"已结算"的那些 —— 算"还差几件"时要把它们一起扣掉 */
    const settling = new Set();
    for (const id of ids) {
      let rec;
      try {
        rec = api.tasks.get(id);
      } catch {
        continue;
      }
      if (!rec) {
        // 任务记录没了（换工作区、记录被清）—— 挂在这儿的这条也就作废
        done.push(id);
        settling.add(id);
        continue;
      }
      if (!SETTLED.includes(rec.status)) continue;
      done.push(id);
      settling.add(id);
    }
    /*
     * 递送之前先把"同一个发起人手上还挂着几件"数清楚 —— 结算通知里那句话要它。
     *
     * 数的是 **watch 账上还没结算的那些**（含这一趟里刚结算的，所以要减掉 settling）：
     * 那才是"派出去、还没回来"的事实来源。拿任务表去数也一样，但这里手上就有账，
     * 不必再扫一遍（而且 watch 排除了前台等的那种，正好是"该等"的那一批）。
     */
    const leftFor = (parent) => Object.entries(st.watch)
      .filter(([wid, v]) => v && String(v.parent) === parent && !settling.has(wid))
      .length;
    for (const id of done) {
      const parent = String((st.watch[id] && st.watch[id].parent) || '');
      if (!parent) continue;
      let rec = null;
      try { rec = api.tasks.get(id); } catch { rec = null; }
      if (!rec) continue; // 记录都没了，没什么可报的
      deliverNotice(api, parent, rec, leftFor(parent));
    }
    if (!done.length) return;
    // 递送可能已经写过 pending —— 重读再摘，别拿旧账盖新账
    const fresh = stateOf(api);
    for (const id of done) delete fresh.watch[id];
    stateSave(api, fresh);
  }, WATCH_INTERVAL);
  if (pollTimer.unref) pollTimer.unref();
}

function stopWatcher() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 登记一条后台分身，并保证巡检器醒着 */
function watchAdd(api, taskId, parent, title) {
  if (!taskId || !parent) return;
  const st = stateOf(api);
  st.watch[taskId] = { parent, title: String(title || ''), at: Date.now() };
  stateSave(api, st);
  startWatcher(api);
}

/** 插件重载 / 软件重启之后：账上还挂着后台分身，巡检器要接着醒着 */
function resumeWatcher(api) {
  try {
    const st = stateOf(api);
    if (Object.keys(st.watch).length) startWatcher(api);
  } catch {
    /* 读不到账不算错 */
  }
}

/**
 * 前台模式（`run_in_background: false`）等待子任务结束。
 *
 * 只回**最终文本**：子 agent 中间的探索、工具往返全留在它自己那边 ——
 * 这正是分身的价值（你派出去的那部分上下文不用自己付）。
 */
async function waitSettled(api, taskId, ctx) {
  const deadline = Date.now() + FOREGROUND_MAX_MS;
  /*
   * 一个 abort 承诺，整段等待共用 —— 从前是每 1 秒往 signal 上挂一个 once 监听器，
   * 等五分钟就是 300 个：父面板一按停，300 个回调一起醒（还会撞上已清理的定时器）。
   */
  const aborted = new Promise((resolve) => {
    if (!ctx || !ctx.signal) return;
    if (ctx.signal.aborted) return resolve();
    ctx.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  for (;;) {
    if (ctx && ctx.signal && ctx.signal.aborted) return { status: 'aborted', error: t('已停止') };
    let rec = null;
    try {
      rec = api.tasks.get(taskId);
    } catch (e) {
      return { status: 'failed', error: String((e && e.message) || e) };
    }
    if (!rec) return { status: 'failed', error: t('任务记录不见了') };
    if (SETTLED.includes(rec.status)) return rec;
    if (Date.now() > deadline) return { ...rec, status: 'timeout' };
    await Promise.race([aborted, new Promise((resolve) => {
      const t2 = setTimeout(resolve, 1000);
      if (t2.unref) t2.unref();
    })]);
  }
}

/**
 * 把用户/模型说的模型名解析成 `provider::model`。
 *
 * 认不出就返回空串 —— **绝不猜**：猜错等于悄悄换了一个模型去干活，
 * 花的钱和干出来的东西都跟人家以为的不是一回事。
 * 只给短名（`deepseek-chat`）时，必须在全部提供方里唯一命中才算认得。
 */
function resolveModel(api, raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const list = (api.models && api.models()) || [];
  const i = s.indexOf('::');
  if (i > 0) {
    const key = s.slice(0, i);
    const id = s.slice(i + 2);
    const p = list.find((x) => x.key === key);
    return p && p.models.some((m) => m.id === id) ? key + '::' + id : '';
  }
  const hits = [];
  for (const p of list) for (const m of p.models) if (m.id === s || m.name === s) hits.push(p.key + '::' + m.id);
  return hits.length === 1 ? hits[0] : '';
}

/**
 * 真正把分身开出来。
 *
 * 模型默认跟当前面板走；只有用户明确要求换某个模型时才用另一个。
 *
 * `run_in_background` 默认为 true。下一步依赖子任务结果时传 false 并在前台等待。
 */
async function spawn(api, ctx, spec) {
  const panelId = String((ctx && ctx.panelId) || '');
  if (!api.workspace || !panelId || !String(spec.task || '').trim()) {
    return JSON.stringify({ ok: false, error: '缺少工作区、面板或任务' });
  }
  const task = String(spec.task);
  /*
   * ==名字在这里定死，之后一路用它==：面板标题、右侧栏页签、会话里那枚小方块、
   * 结算通知、以及还没结算时的提醒清单，全都读同一个 title。
   * 以前各处各取一份，模型把 title 写成「分身任务」时整条线一起失去区分度。
   */
  const title = nameOf(spec);
  const preset = presetOf(spec.preset);
  const pick = String(spec.pick || '');
  const requestId = String(spec.requestId || '') || panelId + ':'
    + createHash('sha256').update(JSON.stringify([title, task, preset ? preset.name : '', pick])).digest('hex');

  const previous = api.tasks.request(requestId, panelId);
  if (previous) {
    if (previous.text !== task || previous.title !== title) return JSON.stringify({ ok: false, error: '请求编号已用于另一份任务' });
    const reused = api.tasks.submit({ panelId: previous.panelId, text: task, title, requestId }, ctx);
    return JSON.stringify({ ok: reused.ok, error: reused.error, taskId: previous.id, panelId: previous.panelId, status: reused.task?.status, reused: true });
  }

  const child = api.createPanel({
    kind: 'chat', title, hidden: true, origin: panelId, derivedFrom: panelId,
    /*
     * **分身不许再叫人**（`Panel.noDelegate`，核心在 agent.ts 的 toolsForPanel 里执行）。
     *
     * 从前这件事只靠下面那条 `strip` 过滤 —— 而 `strip` 是做给"点了预设"那条路的，
     * 不点预设时 `tools` 白名单压根不生效（核心只在 `noWorkspacePrompt` 面板上才认
     * `Panel.tools`，而分身是 chat），于是分身拿到全量表、照样能再派一层。
     * 实测就是这样：不点预设的分身 `tool_find('subagent_run')` 一次就拿到完整参数表。
     *
     * 现在改成在**建面板那一刻**就钉死，由核心装配时执行，不依赖白名单生不生效。
     */
    noDelegate: true,
  });
  /*
   * 工具清单：点了预设就**取交集** —— 预设想要、父面板也确实有的那些。
   * 为什么取交集而不是直接用预设那张表：父面板可能本来就被白名单收窄过
   * （员工工作面的工具套件），预设不该把父面板没有的手脚发给孩子。
   */
  const parentTools = api.tools(panelId).map((tool) => tool.name);
  /**
   * 从父面板的工具名里摘掉**派活**的那几样。
   *
   * 注意它**只在点了预设时**起作用（不点预设时 `tools` 白名单不生效，见 createPanel
   * 那段的注释）。真正管住"分身不再派人"的是面板上的 `noDelegate` —— 由核心在装配时
   * 执行，两条路都覆盖。这里留着是省得预设那份清单里混进派活工具、白占参数表篇幅。
   */
  const strip = (list) => list.filter((name) => name !== 'subagent_run' && name !== 'dispatch' && name !== 'delegate_agent');
  const tools = preset
    ? strip(parentTools).filter((name) => preset.tools.includes(name))
    : strip(parentTools);
  const patch = { tools };
  if (preset) {
    /*
     * 角色说明落进 spec.systemPrompt，跟 dispatch 给员工写岗位说明是同一个位置 ——
     * 那个字段本来就表示「本面板专属要求」，模型在系统提示里看得到。
     * noWorkspacePrompt 一起打开：分身只该按预设干活，不该再叠一整套工作区说明。
     */
    patch.spec = { ...(api.panels().find((p) => p.id === child.id)?.spec || {}), systemPrompt: preset.prompt };
    patch.noWorkspacePrompt = true;
  }
  api.patchPanel(child.id, patch);
  /*
   * 模型：不指定就跟**这块面板**走 —— 分身的默认身份是"我自己的另一个线程"，
   * 用另一套模型是例外，不是默认。
   */
  const inherit = api.modelPick(panelId);
  const finalPick = pick || inherit;
  if (finalPick) api.setModel(child.id, finalPick);

  const result = api.tasks.submit({ panelId: child.id, text: task, title, requestId }, ctx);
  if (!result.ok && !result.task) { api.closePanel(child.id); return JSON.stringify({ ok: false, error: result.error }); }

/** 更新子代理状态后同步会话列表。 */
  try {
    const parent = api.panels().find((p) => p.id === panelId);
    if (parent) {
      const tabs = Array.isArray(parent.sideTabs) ? [...parent.sideTabs] : [];
      const tabId = 'panel:' + child.id;
      /*
       * 页签上写**这个分身自己的名字**（`title`）—— 右侧栏那一条页签以前写死「分身」，
       * 派三件活就是三个一模一样的「分身」，点哪个都得自己猜。嵌入的面板是 hidden 的，
       * 标题不进广播，所以名字只能在这里顺手带上去（`SideTab.label`）。
       * 名字后补也认：老页签没 label，这次拿得到就补上（不是只在"新加"那一路写）。
       */
      const next = tabs.some((x) => x && x.id === tabId)
        ? tabs.map((x) => (x.id === tabId ? { ...x, label: title } : x))
        : [...tabs, { id: tabId, kind: 'panel', panel: child.id, label: title }];
      api.patchPanel(panelId, { sideTabs: next, sideActive: tabId, sideView: 'panel' });
    }
  } catch (e) {
    // 挂不上不该连累任务本身：任务已经派出去了，只是没法在右边看
    api.log(t('[subagent] 挂到右侧失败：'), (e && e.message) || e);
  }

  const taskId = String(result.task?.id || '');
  const ready = {
    ok: result.ok, taskId, panelId: child.id, status: result.task?.status,
    reused: result.reused, error: result.error,
    preset: preset ? preset.name : null, tools: tools.length,
    model: finalPick || null, sharedModel: !pick,
  };

  /*
   * 前台（`run_in_background: false`）：等它收工，只回**最终文本**。
   * 子 agent 中间的探索与工具往返留在它自己那边 —— 那正是分身的价值。
   */
  if (spec.background === false) {
    const settled = await waitSettled(api, taskId, ctx);
    if (settled.status === 'aborted') {
      return JSON.stringify({ ...ready, ok: false, status: 'aborted', background: false, error: t('已停止') });
    }
    if (settled.status === 'timeout') {
      // 还没收工：如实说"还没收工"，别把父级这一轮无限期挂住；后台登记照旧，结算照样会推回来
      watchAdd(api, taskId, panelId, title);
      return JSON.stringify({
        ...ready, ok: true, status: 'running', background: false, timedOut: true,
        message: t('等到了上限还没收工。已转成后台挂着，它结算时会推一条通知给你。'),
      });
    }
    if (settled.status !== 'completed') {
      return `Error: ${settled.status}${settled.error ? ' —— ' + clip(settled.error, 800) : ''}`;
    }
    return String(settled.result || '').trim() || t('（它跑完了，但没有留下正文）');
  }

  /*
   * 后台（默认）：立刻回一句 `started subagent <id>`，不等着。
   * 结算时由巡检器把通知推回父面板 —— 它既不是这次调用的返回值，也不能在这儿 await。
   */
  watchAdd(api, taskId, panelId, title);
  return JSON.stringify({
    ...ready,
    background: true,
    message: `started subagent ${taskId}`,
    hint: t('它结算时，运行时会主动推一条通知给你（含结局与最后一条消息）。别在这儿等、也别循环 task_status。分身在右侧那一栏，点页签能看全过程。'),
  });
}

module.exports = {
  name: 'subagent',
  description: t('用独立会话执行分身任务，持久记录真实状态与结果；默认继承当前面板的模型；可点一套预设收窄角色与工具'),

  setup(api) {
    /**
     * 输入框里敲 `@` 能点名的人 —— **三套分身预设**（researcher / coder / reviewer）。
     *
     * 预设本来就是"角色 + 工具子集"，正好是"@ 赋予某种能力"的那个东西：
     * 用户 @ 一下，意思是"这活按这套角色的规矩、只用这套手脚去干"。
     * 清单现算（PRESETS 就写在这份代码里，改了自然就变），但**提示词与工具清单一个字
     * 都不进广播** —— 它们只在真正派出分身那一刻才用得上（见 index.ts 里那条线）。
     */
    api.addMentions(() =>
      PRESETS.map((p) => ({
        kind: 'preset',
        id: p.name,
        name: p.name,
        hint: `${p.label} —— ${p.hint}`,
        group: t('分身预设'),
      })),
    );

    api.addTool({
      name: 'subagent_run', kits: ['dev', 'exec'],
      /*
       * 默认超时是 60 秒 —— 前台模式（run_in_background: false）等的是一整轮分身干活，
       * 60 秒根本不够，会被外层熔断成 TOOL_TIMEOUT。给足 6 分钟，正好盖住
       * waitSettled 那 5 分钟的上限（超了它自己会转后台，不会真挂住）。
       */
      timeoutMs: 360000,
      description: t('把一件具体任务交给一个独立分身去做。**默认在后台跑**：立刻回 `started subagent <id>`，你接着干自己的；它收工时运行时会推一条结算通知给你（含结局与最后一条消息）。') +
        t('只有**下一步动作依赖它的结果**时才传 `run_in_background: false`，那会等它收工、只把最终文本回给你（子 agent 中间的探索不进你的上下文）。') +
        t('**默认用当前面板正在用的模型**；用户明确要求换某个模型时才传 model。') +
        t('不点 preset 就继承当前工具清单；点了 preset 只给它那一套角色与工具（收窄作用域，省上下文也少分心）。'),
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: t('任务短名：3-8 个字，一眼看出这件活在干什么（如「拆 HUD 依赖」「核 Flux 参数」）。**这是它在侧栏页签和会话里显示的名字**，别写「分身任务」「任务」这类空话 —— 那种名字会被自动从任务正文里重新提炼。'),
          },
          task: { type: 'string', description: t('完整任务、范围、限制与验收标准') },
          run_in_background: {
            type: 'boolean',
            description: t('不填 = true（后台跑，立刻返回，结算时运行时推通知给你）。只有下一步动作要等它的结果时才填 false（前台等，只回最终文本）。'),
          },
          preset: { type: 'string', description: t('可选：分身预设。researcher=查资料（只读）/ coder=写代码（读写+命令）/ reviewer=审查（只看不改）。不填 = 整体继承本面板') },
          model: { type: 'string', description: t('可选：只有用户明确要求用别的模型时才填（provider::model，或模型名）。不填 = 用当前面板正在用的模型，这是常态。') },
          requestId: { type: 'string', description: t('重试沿用的请求编号；不同任务用新编号，默认按本轮和正文识别重复') },
        }, required: ['title', 'task'],
      },
    }, (args, ctx) => {
      if (args && ctx) ctx.signal?.throwIfAborted();
      const wanted = String((args && args.model) || '').trim();

      // 认不出的模型名绝不猜：猜错等于悄悄换了一个模型去干活
      let target = '';
      if (wanted) {
        target = resolveModel(api, wanted);
        if (!target) {
          const all = ((api.models && api.models()) || [])
            .flatMap((p) => p.models.map((m) => p.key + '::' + m.id)).slice(0, 60);
          return JSON.stringify({ ok: false, error: '认不出模型「' + wanted + '」，没有派。给个清单里有的名字，或者干脆不填（= 用当前面板的模型）。', models: all });
        }
      }

      /*
       * 工具调用方只在用户明确要求时传入 model，插件直接使用该选择。
       *
       * 插件解析 `run_in_background`。仅显式传 false 才进入前台模式。
       */
      return spawn(api, ctx, {
        title: args.title, task: args.task, preset: args.preset, requestId: args.requestId,
        pick: target, background: args.run_in_background !== false,
      });
    });

    /*
     * 提示说明后台是默认模式。独立任务可一并派出，调用方继续执行其余步骤；
     * 只有下一步依赖结果时才用 `run_in_background: false`。
     *
     * 为什么非要有这一段：工具在索引里只有个名字（ptc.ts 的 renderToolIndex 连一行说明
     * 都不发），description 根本不进提示 —— 而分身有没有用，全看"该不该派"这一条判断。
     * 不写进提示，判断就永远不会发生，工具再好也摆着落灰（这就是它此前从没被用起来的原因）。
     *
     * 走 addPrompt 而不是系统提示：这段是**会变**的（跑着的分身有几条、叫什么），
     * 放系统提示等于每派一次就作废整段前缀缓存。
     */
    api.addPrompt((ctx) => {
      const pid = String((ctx && ctx.panelId) || '');
      if (!pid) return '';
      // 这块面板上没有这个工具就一个字都不说 —— 员工工作面被套件组收窄过的，
      // 说了等于让它去调一个自己没有的东西
      let hasTool = false;
      try {
        hasTool = api.tools(pid).some((x) => x && x.name === 'subagent_run');
      } catch {
        hasTool = false;
      }
      if (!hasTool) return '';

      const parts = [
        // 静态判据已经在参考件的路由表里了（tool-router 的 subagent 那一行，触发条件在前）。
        // 而路由表只在工具表变化时追加，稳的那些轮不会重发。**别把判据在这儿抄第二遍**，那是每轮全价。
        t('【分身（subagent_run）】先自查一次：这一轮有没有**互不相干、各自都要翻很多文件/跑很多命令**的活？')
          + t('有就在**同一条消息里**一起派出去（默认后台、收工时运行时推结算通知，不用查不用等）；下一步动作要等它结果时才 `run_in_background: false`。')
          + t('一句话能答的、一两步就做完的、用户只是在问问题 —— 不派。'),
    /** 在退出派单时保存可恢复的任务状态。 */
        t('派完之后**不是交活摆烂**：容易切的给分身，剩下那部分照旧你自己做完 —— 两边并行，不是把自己那份也甩出去。')
          + t('整件事**要等齐了再交付**：手上先做完你那份，然后等分身回来（结算通知会推给你），把两边结果合起来一并交待。')
          + t('还没回来的那几件就别报"完成了"、别把结论写成最终版；用户看到的是一个没做完的活配一句"已交付"，比不做还糟。'),
      ];

      // 还挂着没结算的分身 —— 摆出来，免得它下一次开工时以为那些活没人管
      try {
        const st = stateOf(api);
        const mine = Object.entries(st.watch)
          .filter(([, v]) => v && String(v.parent) === pid)
          .map(([id, v]) => `- ${v.title || id}（${id}）`);
        if (mine.length) {
          parts.push(t('你还有 {n} 个分身在跑：', { n: mine.length }) + '\n' + mine.join('\n'));
        }
        // 结算通知：闲时攒下的那些，等它这次开工一并带上，然后清掉
        const due = Array.isArray(st.pending[pid]) ? st.pending[pid] : [];
        if (due.length) {
          parts.push(due.map((x) => String(x && x.text || '')).filter(Boolean).join('\n\n'));
          delete st.pending[pid];
          stateSave(api, st);
        }
      } catch {
        /* 读账失败不影响这一轮 */
      }
      return parts.join('\n\n');
    });

    /** 插件重载之后接着巡那些还挂着的后台分身 */
    resumeWatcher(api);
  },

  /*
   * 插件重载 / 停用的时候把巡检器收掉。
   *
   * 核心会调这一下（plugins.ts 的 dispose）。不收的话，重载一次就多一个还在跑的
   * 定时器，它们手里攥着**旧的那份 api** —— 旧实例早就该歇了，却还在往 pending 里写。
   */
  dispose() {
    stopWatcher();
  },
};
