/**
 * 知识库 —— 一个「目录」，不是一座「检索服务」。
 *
 * 它治的是这件事：头疼很久、最后终于解决的那一次，如果没人记，下一次照样从头再排查一遍；
 * 外部导进来的资料、员工跑通的做法、这个工程里的开发经验，也散在对话、笔记、聊天记录里，
 * 关掉就找不着了。这里把它们收成**一个有分区、能一眼翻、AI 会主动写也会主动读**的目录。
 *
 * ── 文件长什么样（这是全部的数据格式）────────────────────────────────
 *
 *   .ensoul/knowledge/<分区>/<条目>.md
 *
 *   一条一个 md，头上一段 front matter（纯文本，人看得懂、编辑器也改得动）：
 *
 *       ---
 *       title: edit 报「没找到原文」
 *       tags: 编辑, edit, 护栏
 *       source: manual
 *       at: 1762…
 *       ---
 *       现象：……
 *       怎么查：……
 *       根因：……
 *       对策：……
 *
 *   条目统一保存在 notes/ 下，可以通过 front matter 的 tags 同时归入多个类别。
 *   标签列表由九个基础标签和条目中的其他标签组成。
 *
 * ── 两条文件通道（跟 todo / notes / 番茄钟同一个路子）──────────────────
 *
 *   索引  .ensoul/state/knowledge.json        插件写、面板读   —— 面板是个哑的显示器
 *   命令  .ensoul/state/knowledge.cmd.json    面板写、插件读   —— 面板只是个遥控器
 *
 *
 * ── 面板打开时才执行扫描 ────────────────────────────────
 *
 * 面板挂载时发一条 `watch`（带有效期），每 20 秒续一次；卸载时发 `watch off`。
 * 插件据此决定**要不要干重活**：
 *   · 没人看着（也没有刚刚卸载留下的 30 秒尾巴）→ 只做一件几百字节的事：读命令文件；
 * 所以没打开组件的时候，它不会在后台转。
 *
 * ── 为什么是「目录」而不是「向量检索」────────────────────────────────
 *
 * 用户点得明白：**知识库只是个目录，方便查看，并让 AI 有意识地写入和读取**。
 * 目录 + 关键词搜索就够用；上向量库的代价是每轮都有人想让它把东西灌进上下文。
 */

const fs = require('fs');
const path = require('path');

/** 知识正文目录（所有条目平铺在 notes/ 下，分类全靠 tags） */
const DIR = '.ensoul/knowledge';
/** 条目落地的那个平铺子目录 */
const NOTES = 'notes';
/** 索引（插件写、面板读）—— api.state.save 落的就是这一份 */
const STATE_PATH = '.ensoul/state/knowledge.json';
/** 命令队列（面板写、插件读） */
const CMD_PATH = '.ensoul/state/knowledge.cmd.json';

/**
 * 默认分类用于为知识条目提供可复用的标签。条目可同时属于多个分类。
 */
const SEED_TAGS = [
  { key: 'comfyui', label: 'ComfyUI', hint: t('ComfyUI 本身：工作流、节点、模型、启动与显存') },
  { key: 'ensoul', label: 'Ensoul', hint: t('这个软件自己：提示词、面板、插件、工具') },
  { key: '3d', label: '三维建模', hint: t('网格、UV、材质、绑定和模型格式') },
  { key: 'image', label: '图像生成', hint: t('出图、贴图、像素资产、图像处理') },
  { key: 'video', label: '视频生成', hint: t('视频模型、图生视频、抽帧与合成') },
  { key: 'text', label: '文本处理', hint: t('写作、摘要、翻译、文档与排版') },
  { key: 'game', label: '游戏开发', hint: t('玩法、场景与交互设计') },
  { key: 'code', label: '代码编写', hint: t('写码、重构、排错、构建与测试') },
  { key: 'git', label: 'Git管理', hint: t('提交、分支、合并、回滚、仓库操作') },
];
const SEED_KEYS = SEED_TAGS.map((z) => z.key.toLowerCase());
/** 种子标签的 key→中文名表（兼容旧代码里的直接查表；新逻辑走 tagLookup） */
const SEED_HINT = Object.fromEntries(SEED_TAGS.map((z) => [z.key.toLowerCase(), { label: z.label, hint: z.hint }]));
/** 没挂标签时补哪个 —— 用户没选就落到最通用的那类，不逼人选 */
const DEFAULT_TAG = 'code';
/** 一条最多挂几个标签（再多就分不清主次了） */
const MAX_TAGS_PER_ENTRY = 6;
/** 条目最多嵌到第几层目录（老数据还留在分区子目录里，认；新写的都在 notes/） */
const MAX_DEPTH = 3;

/**
 * 一个目录名 → 能当目录用的相对路径（`dev/comfyui` 这种多层也认）。
 *
 * 信任边界在这里：分隔符进来会被当成层级，但每一段都过一遍 safeName，
 * `..`、盘符、非法字符一律筛掉 —— 于是它拼不出 DIR 之外的路径。
 * 新写的条目一律落 `notes/`，这个函数只为读老数据（还留在分区子目录里）保留。
 */
function zoneKey(raw) {
  const segs = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => safeName(s, 32))
    .filter(Boolean)
    .slice(0, MAX_DEPTH);
  return segs.join('/');
}

/**
 * 标签归一：`ComfyUI` / `comfyui` / `Comfy UI` 当成同一个。
 * 显示名由标签池决定（种子标签有中文显示名，其余原样），这里只负责出 key。
 */
function tagKey(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[#，,、;；]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 24);
}

/**
 * **扩展分类**：用户显式新增的（比如哪天做音乐了，加一个「音频处理」）。
 *
 * 为什么做成模块级的可变数组：`tagLookup` / `normTags` / `inferTags` / `scan` 这些是纯函数，
 * 但它们都必须看得见"现在有哪些分类" —— 挨个传参等于把分类表缝进整条链路。
 * 内容由 setup 从 state 装载，`kb_category` 增删时同步更新。
 *
 * 可通过 `kb_category` 或 Markdown 的 tags 扩充分类表。
 * 正文中的自由词只用于搜索。
 */
let EXTRA_TAGS = [];

/** 此刻**全部**分类：9 个基础 + 扩展的 */
function allTagDefs() {
  return SEED_TAGS.concat(EXTRA_TAGS);
}

/** 种子标签的 key 是小写英文、显示名是中文；两种写法都认（`image` / `图像生成` 是同一个） */
function tagLookup(key) {
  const k = String(key || '').trim().toLowerCase();
  if (!k) return null;
  const all = allTagDefs();
  const byKey = all.find((s) => s.key.toLowerCase() === k);
  if (byKey) return byKey;
  return all.find((s) => s.label.toLowerCase() === k) || null;
}

/**
 * 把任意一堆标签字符串收拾成干净的 key 数组：
 * 去重（大小写不敏感）、分类统一成它的规范 key（写中文名也认）、最多 MAX_TAGS_PER_ENTRY 个、
 * 一个都不剩就补 fallback。
 */
function normTags(raw, fallback) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[，,、;；]+/);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const k = tagKey(item);
    if (!k) continue;
    // 已知分类：中文名 / 英文 key / 大小写混写，统统收成它那个规范 key
    const def = tagLookup(k);
    const key = def ? def.key : k;
    const dedupe = String(key).toLowerCase();
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push(key);
    if (out.length >= MAX_TAGS_PER_ENTRY) break;
  }
  if (!out.length && fallback) out.push(fallback);
  return out;
}

/**
 * 分类的**判断规则**：命中的词只从**标题**（和已有的 keywords）里找，不看正文。
 *
 * 踩过的坑：头一版把正文也扫一遍，结果「出图提示词」那条因为正文里提到一句"视频"就被判成
 * 视频生成、「短提示词是主因」因为正文里有"分支"就被判成 Git 管理 —— 正文里随便提一句
 * 什么都没法当分类依据。标题才是"这条讲的是什么"。
 *
 * 正文只在**标题一个都判不出来**时用作兜底（下面 inferTags 里的 tier 2），
 * 而且那一档只用排他的强词，不用「视频」「帧」这种随便就会出现的词。
 */
const TAG_RULES = [
  { tag: 'comfyui', re: /comfyui|工作流|workflow|节点|采样|steps|cfg|lora|denoise|ipadapter|controlnet/i },
  { tag: 'image', re: /出图|贴图|立绘|像素|图片|图像|生图|qwen|h3|minimax|noobai|illustrious|sdxl|flux|材质图|风格卡/i },
  { tag: '3d', re: /\b3d\b|建模|网格|mesh|glb|gltf|blender|vroid|vrm|绑定|蒙皮|三视图|法线|沙盘|回转体|面数|pbr|\buv\b/i },
  { tag: 'video', re: /视频生成|图生视频|文生视频|\bi2v\b|\bt2v\b|抽帧|视频模型|视频合成/i },
  { tag: 'game', re: /godot|游戏|战斗|敌人|玩法|关卡|shader|\bhud\b|hd-?2d|像素管线|场景切换/i },
  { tag: 'git', re: /\bgit\b|commit|worktree|仓库|merge|rebase|提交记录/i },
  { tag: 'ensoul', re: /ensoul|插件|plugin|面板|panel|提示词|prompt|提示|工具|tool_|路由|dispatch|界面|renderer|preload|\bipc\b|系统提示/i },
  { tag: 'text', re: /文档|排版|摘要|翻译|文案|pptx|docx|xlsx|写作|阅读/i },
  { tag: 'code', re: /代码|构建|tsc|eslint|类型|重构|报错|异常|函数|接口|正则|测试|\bapi\b/i },
];

/**
 * 兜底层（只在标题判不出来时用）：只收排他的强词，宁可不判也不判错。
 * 「视频」「帧」「分支」这种在正文里到处都有的词，一律不进这一档。
 */
const TAG_RULES_BODY = [
  { tag: 'comfyui', re: /comfyui|工作流|\blora\b|controlnet|ipadapter/i },
  { tag: '3d', re: /blender|vroid|\bvrm\b|glb|三视图|\bpbr\b|建模/i },
  { tag: 'git', re: /\bgit\b|commit|worktree|rebase/i },
  { tag: 'game', re: /godot|gdscript/i },
  { tag: 'image', re: /出图|立绘|贴图|像素/i },
];

function inferTags(entry) {
  // tier 1：标题 + 已有标签 + 关键词 —— 这是主判据
  const titleHay = `${entry.title || ''} ${(entry.tags || []).join(' ')} ${(entry.keywords || []).join(' ')}`;
  const hit = TAG_RULES.filter((r) => r.re.test(titleHay)).map((r) => r.tag);
  if (hit.length) return normTags(hit, DEFAULT_TAG);
  // tier 2：标题什么都没说（比如"XX 报错怎么修"）才看正文开头，且只用强词
  const bodyHay = `${entry.brief || ''} ${entry.snippet || ''}`;
  const weak = TAG_RULES_BODY.filter((r) => r.re.test(bodyHay)).map((r) => r.tag);
  return normTags(weak, DEFAULT_TAG);
}

/** 目录（相对 DIR）→ 老分区的兜底标签：一个标签都没补救出来时落到它 */
const LEGACY_DIR_TAG = { dev: 'code', trial: 'code', external: 'text', staff: 'text' };

/**
 * 正文入库上限为 40 万字，截断时会明确提示。长正文可以用 kb_read 分段读完。
 */
const MAX_BODY = 400000;
/** 标题、标签的长度上限 */
const MAX_TITLE = 80;
const MAX_TAGS = 8;
/**
 * kb_read 一次回多少字，以及超了怎么续。
 *
 * 从前这里是"超过 12000 字就砍掉后面"，只说一句"已经截掉了" —— 模型于是永远读不到
 * 后半段（用户管这叫"知识库却看不了原文"）。现在改成窗口：默认从头给一段，
 * 明说"还有多少字、下一段用 offset 取"，接着取就一路取到结尾。
 *
 * **为什么是 7000 而不是更大**：核心对工具结果有一道 8000 字的落地闸（agent.ts 的 SPILL_AT），
 * 超过就把中间那段换成"已存到某个文件"。窗口留在闸下，一段就是完整的一段，
 * 不会出现"给了一段、中间又被切一刀"这种二次残缺。
 */
const READ_CHUNK = 7000;
/**
 * 目录 / 搜索结果一次最多吐多少字。
 *
 * **必须留在 8000 以下**：核心对工具结果有一道 8192 字的中间修剪（chat-core 的 PRUNE_AT），
 * 超过就把中间换成「已修剪」——一份标签清单被从中间剁掉，比给少点还糟。
 * 7600 是"够列几十条"和"永远碰不到那道闸"的折中。
 */
const MAX_TOOL_TEXT = 7600;
/** 目录里一个标签下最多列几条 */
const MAP_PER_TAG = 12;
/** 搜索命中的最多几条 */
const HITS_MAX = 8;
/** 扫目录的缓存期（面板 2 秒一读，不能每次都把目录刨一遍） */
const SCAN_TTL = 2500;
/** 有人看着时多久扫一次重活；没人时只读命令文件的间隔 */
const TICK_WATCH = 700;
const TICK_IDLE = 3000;
/** 面板 watch 一次的有效期，面板每 20 秒续一次（它崩了也不会把重活留在后台） */
const WATCH_TTL = 45000;
/** 卸载之后还干多久的活 —— 把最后那几条命令收完 */
const GRACE = 30000;
/** 索引里最多留多少条元数据（正文不在索引里，这里只是一行行目录） */
const INDEX_MAX = 500;


/** 模块级：dispose 要收掉它（插件文件改了会重装） */
let loopTimer = null;

/**
 * 路径 → 绝对路径。
 *
 * 走 `api.dataPath`，因为 `.ensoul/knowledge` 在 `module.exports.storage.project` 里声明过
 * （见文件末尾），所以它落在**这个项目的数据目录**里：换工作区就是另一本知识库，
 * 而不是全机器共用一本。插件和面板都用这条规则，两边解析到同一个目录。
 */
function abs(api, rel) {
  try {
    return api.dataPath(rel);
  } catch {
    return '';
  }
}

function ensureDir(dir) {
  try {
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* 建不出来后面读不到就是空的，不算错误 */
  }
}

/** 文件名 / id 里不许出现的东西（路径分隔符绝不能被拼进去） */
function safeName(s, max = 60) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, max);
}

function clip(text, max, hint) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  const msg = hint ? `\n…（后面还有 ${s.length - max + 40} 字未显示，请${hint}）` : t('\n…（后面还有 {n} 字，请缩小范围或加条件再查）', { n: s.length - max + 40 });
  return s.slice(0, Math.max(200, max - msg.length)) + msg;
}

/**
 * 按窗口取一段正文 —— **不砍，只分段**。
 *
 * 返回 { text, from, to, total, more }：调用方把 from/to/total 原样告诉模型，
 * 它想看后面就用同一个 offset 接着取。所以再长的条目也读得完，代价只是多调用几次。
 */
function sliceWindow(body, offset, limit) {
  const s = String(body || '');
  const total = s.length;
  const start = Math.max(0, Math.min(Number(offset) || 0, total));
  const end = Math.min(total, start + Math.max(1000, Number(limit) || READ_CHUNK));
  return { text: s.slice(start, end), from: start, to: end, total, more: end < total };
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ------------------------------------------------------------------ 读一条

/**
 * 读一条 md 的头（front matter）+ 正文前几百字。
 *
 * 只读前 4000 字节：扫目录时每个文件都要问一遍，整份读进来是浪费（正文往往几 KB）。
 * 没有 front matter 的老文件照样认 —— 用第一行非空文字当标题，不算错。
 * `snippet` 是正文开头那段：只给**推断标签**用（老条目的 brief 常常只是「现象」两个字）。
 */
/**
 * 这段文本是不是「折叠占位指针」而不是真内容？
 *
 * 核心为了保住前缀缓存，会把超长参数折叠成 `{"__ref": "路径", "chars": N, "note": "…"}`。
 * 那份形状一旦被写进知识库，一条知识就永久变成空壳（曾经 11 条这样烂掉，还附带
 * 一句「这里放不下原文」的说明 —— 人看了以为内容在别处，其实早没了）。
 */
function isArgRefText(s) {
  const t0 = String(s || '').trim();
  if (!t0.startsWith('{')) return false;
  try {
    const o = JSON.parse(t0);
    return !!o && typeof o === 'object' && typeof o.__ref === 'string';
  } catch {
    return false;
  }
}

function readMeta(file) {
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4000);
      const n = fs.readSync(fd, buf, 0, 4000, 0);
      head = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { title: '', tags: [], source: 'manual', at: 0, snippet: '' };
  }
  const meta = { title: '', tags: [], source: 'manual', at: 0, snippet: '' };
  if (head.startsWith('---')) {
    const end = head.indexOf('\n---', 3);
    const block = end > 0 ? head.slice(head.indexOf('\n') + 1, end) : '';
    for (const line of block.split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim().toLowerCase();
      const v = line.slice(i + 1).trim();
      if (!v) continue;
      if (k === 'title') meta.title = v.slice(0, MAX_TITLE);
      else if (k === 'tags') meta.tags = v.split(/[，,、]+/).map((x) => x.trim()).filter(Boolean).slice(0, MAX_TAGS);
      else if (k === 'keywords') meta.keywords = v.split(/[，,、]+/).map((x) => x.trim()).filter(Boolean).slice(0, 12);
      else if (k === 'source') meta.source = v.slice(0, 60);
      else if (k === 'at') meta.at = Number(v) || 0;
      else if (k === 'url') meta.url = v.slice(0, 200);
      else if (k === 'everymin') meta.everyMin = Number(v) || 0;
      // 一行摘要（OpenKB / llm-wiki 的 `brief`）：index.md 和 kb_map 都靠它，省得每条都读正文
      else if (k === 'brief') meta.brief = v.slice(0, 160);
    }
    if (end > 0) meta.snippet = head.slice(end + 4, end + 900);
    if (!meta.title) {
      const first = end > 0 ? head.slice(end + 4).split(/\r?\n/).find((l) => l.trim() && !l.startsWith('---')) : '';
      if (first) meta.title = first.replace(/^#+\s*/, '').trim().slice(0, MAX_TITLE);
    }
  } else {
    meta.snippet = head.slice(0, 900);
  }
  if (!meta.title) {
    const first = head.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('---'));
    if (first) meta.title = first.replace(/^#+\s*/, '').trim().slice(0, MAX_TITLE);
  }
  return meta;
}

/** 正文（剥掉 front matter）—— 面板和工具读的都是这一份 */
function bodyOf(text) {
  const s = String(text || '');
  if (!s.startsWith('---')) return s.trim();
  const end = s.indexOf('\n---', 3);
  if (end < 0) return s.trim();
  return s.slice(end + 4).replace(/^\s*\r?\n/, '').trim();
}

/**
 * 只改一个 md 的 front matter 里的 tags / keywords 两行（其它行原样保留，正文一个字不动）。
 *
 * 为什么不用 writeEntry：那一条会顺手刷新 at、重算 brief、重排 front matter ——
 * 迁移不该顺手改掉一条知识的更新时间（那会让"最近更新"的排序集体失真）。
 */
function rewriteTags(text, tags, keywords) {
  const s = String(text || '');
  const tagLine = `tags: ${(tags || []).join(', ')}`.trimEnd();
  const kwLine = keywords && keywords.length ? `keywords: ${keywords.join(', ')}` : '';
  if (!s.startsWith('---')) {
    return `---\n${tagLine}\n${kwLine ? `${kwLine}\n` : ''}---\n\n${s}`;
  }
  const end = s.indexOf('\n---', 3);
  if (end < 0) return s;
  const block = s.slice(s.indexOf('\n') + 1, end);
  const kept = block.split(/\r?\n/).filter((l) => !/^(tags|keywords)\s*:/i.test(l));
  // 两行都放在 brief 之后、source 之前 —— 跟 writeEntry 写出来的顺序一致；
  // tags 空了就整行不写（`tags: ` 后面拖个空格看着像坏了）
  const insert = [
    ...((tags || []).length ? [tagLine] : []),
    ...(kwLine ? [kwLine] : []),
  ];
  const at = kept.findIndex((l) => /^(source|at|url|everymin)\s*:/i.test(l));
  if (at >= 0) kept.splice(at, 0, ...insert);
  else kept.push(...insert);
  return `---\n${kept.join('\n')}\n---${s.slice(end + 4)}`;
}

/**
 * 删分类时：把所有条目的这个分类词摘下来、挪进 keywords。
 *
 * 不做这一步的话，那个词会留在文件的 `tags:` 里，scan 时因为"认不出了"而被当成自由词 ——
 * 虽然不会再出现在分类栏，但文件里一直挂着一个死分类，下次谁看都觉得奇怪。
 * 正文一个字不动。
 */
function detachTagFromEntries(api, key) {
  const low = String(key || '').toLowerCase();
  let changed = 0;
  // 注意：scan 用的是**当前的分类表**，刚删掉的那个词已经认不出来了 —— 它会落进
  // `entry.keywords` 而不是 tags。所以判断"这条挂过它没有"要看 keywords 和 tags 两处。
  for (const e of scan(api)) {
    const inTags = (e.tags || []).some((x) => String(x).toLowerCase() === low);
    const inKeywords = (e.keywords || []).some((x) => String(x).toLowerCase() === low);
    if (!inTags && !inKeywords) continue;
    // 文件里可能还写着这个 tags（scan 认不出它，所以没进 e.tags）—— 直接按原文判断
    const file = abs(api, relOf(e));
    if (!file) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const m = /^tags\s*:(.*)$/im.exec(raw);
      const rawTags = m ? m[1].split(/[，,、]+/).map((x) => x.trim()).filter(Boolean) : [];
      const keepTags = rawTags.filter((x) => String(x).toLowerCase() !== low);
      const dropped = rawTags.filter((x) => String(x).toLowerCase() === low);
      if (!dropped.length) continue;
      const keywords = [...new Set([...(e.keywords || []), ...dropped])].slice(0, 12);
      const next = rewriteTags(raw, keepTags, keywords);
      if (next !== raw) {
        fs.writeFileSync(file, next, 'utf8');
        changed += 1;
      }
    } catch {
      /* 一条失败不影响别的 */
    }
  }
  return changed;
}

/**
 * 整理老条目：把它们**重新分类**成标签模型。
 *
 * 要做三件事：
 *   ① `tags:` 只留那 9 个分类 —— 用当前规则从**标题**重算（不看文件里现有的 tags，
 *      否则第一次迁错的结果会自我锁定，规则改了也纠正不回来）；
 *   ② 原来那些自由词（「显存」「404」「7788」）**搬进 `keywords:`**，不当分类；
 *   ③ 只动**老目录**（dev / trial / external / staff）里的条目 —— `notes/` 是新版数据，
 *      按标签模型写的，不动它（那里有可能是人手动改过的分类）。
 *
 * 为什么必须写回文件：`scan` 里那套推断是只读的（每次现算），不落盘的话面板和工具看到的
 * 分类会跟着推断规则变、用户也没法改掉一个判错的分类（下次又推回去）。
 *
 * 幂等：整理完再跑一遍是 0 条变动。
 */
function migrateLegacyTags(api) {
  const list = scan(api);
  const LEGACY_DIRS = new Set(['dev', 'trial', 'external', 'staff']);
  let changed = 0;
  for (const e of list) {
    const top = String(e.dir || '').split('/')[0];
    const isLegacy = e.dir === '' || LEGACY_DIRS.has(top);
    if (!isLegacy) continue; // notes/ 是新版数据，不碰
    const file = abs(api, relOf(e));
    if (!file) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const meta = readMeta(file);
      // 重算：只看标题 + 关键词，**不看自己现有的 tags**（不然旧的错判会锁住自己）
      const tags = inferTags({ title: e.title, tags: [], keywords: e.keywords || [], brief: meta.brief, snippet: meta.snippet });
      const next = rewriteTags(raw, tags, e.keywords || []);
      if (next !== raw) {
        fs.writeFileSync(file, next, 'utf8');
        changed += 1;
      }
    } catch {
      /* 一条写不进去不影响别的：下次启动还会再试 */
    }
  }
  if (changed) appendLog(api, `迁移：${changed} 条老条目重新分类（自由词搬进 keywords）`);
  return changed;
}

// ------------------------------------------------------------------ 结构件
/**
 * 目录根下那两份**结构件**：`index.md`（入口，自动生成）和 `log.md`（流水，追加）。
 *
 * 这一条照开源那几套抄的（OpenKB 的 `wiki/index.md` + `wiki/log.md`、
 * llm-wiki 的 `index.md` / `log.md`、md-knowledge-base 的 `09-Indexes` + `10-Operations`）：
 * 一个目录只要长得像 wiki，就必须有一个**能从头读到尾的入口**和**一条时间线**——
 * 否则条目一多就得靠猜文件名。两份都是自动维护的，人不该手改。
 */
function ensureStructure(api) {
  const root = abs(api, DIR);
  if (!root) return;
  ensureDir(root);
  const index = path.join(root, 'index.md');
  if (!fs.existsSync(index)) {
    fs.writeFileSync(
      index,
      [
        '# 知识库',
        '',
        '> 这份 index 由知识库插件自动维护（条目一多就重排一次）。手改会被覆盖，',
        '> 想加说明就写进各条条目自己的正文。',
        '',
      ].join('\n'),
      'utf8',
    );
  }
  const log = path.join(root, 'log.md');
  if (!fs.existsSync(log)) {
    fs.writeFileSync(log, '# 流水\n\n> 每次新增 / 导入 / 删除记一行。自动追加，别手改。\n\n', 'utf8');
  }
}

/** 追加一行流水：`- 2026-11-07 22:10 · 新增 trial/xxx` */
function appendLog(api, text) {
  const full = path.join(abs(api, DIR), 'log.md');
  try {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${today()} ${p(d.getHours())}:${p(d.getMinutes())}`;
    ensureDir(path.dirname(full));
    fs.appendFileSync(full, `- ${stamp} · ${String(text || '').replace(/\s+/g, ' ').slice(0, 200)}\n`, 'utf8');
  } catch {
    /* 记不上流水不影响正经事 */
  }
}

/**
 * 重写 `index.md`。
 *
 * 只在**签名变了**才写（条目集合 + 标签池），所以它跟着"真动了东西"走，
 * 不是每拍都刨一遍盘。没有标签、没有条目的情况也照写 —— 入口永远在。
 * 分组从"分区"换成"标签"：一条挂在多个标签下就出现在多个分组里，这正是标签该有的样子。
 */
function writeIndex(api, entries, tagPool) {
  const full = path.join(abs(api, DIR), 'index.md');
  const lines = [
    '# 知识库',
    '',
    `> 自动维护（${today()}）。分类靠标签，条目都平铺在 notes/ 下。`,
    '',
  ];
  if (!entries.length) {
    lines.push('（还空着。让助手 kb_add 记一条，或者在这块面板上点「记一条」。）', '');
  }
  for (const tg of tagPool) {
    const mine = entries.filter((e) => (e.tags || []).some((x) => String(x).toLowerCase() === String(tg.key).toLowerCase()));
    if (!mine.length) continue;
    lines.push(`## ${tg.label}（${tg.key}）`, '');
    for (const e of mine) {
      const brief = e.brief ? ` — ${e.brief}` : '';
      const others = (e.tags || []).filter((x) => String(x).toLowerCase() !== String(tg.key).toLowerCase());
      const tags = others.length ? `  \`${others.join(' ')}\`` : '';
      lines.push(`- [${e.title}](${e.dir}/${e.id}.md)${brief}${tags}`);
    }
    lines.push('');
  }
  const body = lines.join('\n');
  try {
    // 只在真的变了才落盘：这份东西每加一条就重写一遍，写盘次数该跟着"内容变了"走
    const old = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
    const sig = (s) => s.replace(/\n> 自动维护（[^）]*）。/, '\n> 自动维护。');
    if (sig(old) === sig(body)) return false;
    ensureDir(path.dirname(full));
    fs.writeFileSync(full, body, 'utf8');
    return true;
  } catch {
    return false;
  }
}


// ------------------------------------------------------------------ 扫目录

/**
 * 扫一遍知识库目录（递归最多 MAX_DEPTH 层，跳过 index.md / log.md 和点开头的）。
 *
 * **不按分区扫了**：条目可以落在任何子目录里（新写的都在 `notes/`，老数据还留在
 * `dev/` `trial/` 那些目录里），认条目靠的是"是不是 .md"，不是"在哪个目录"。
 * 每条只读前 4000 字节的头 —— 目录有几百条时这是唯一还便宜的做法。
 */
function scan(api) {
  const root = abs(api, DIR);
  const out = [];
  const walk = (dir, rel, depth) => {
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      if (d.name.startsWith('.') || d.name.startsWith('_')) continue;
      const full = path.join(dir, d.name);
      const relPath = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (depth + 1 < MAX_DEPTH) walk(full, relPath, depth + 1);
        continue;
      }
      if (!d.name.endsWith('.md')) continue;
      if (!rel && /^(index|log)\.md$/i.test(d.name)) continue; // 根下那两个结构件不算条目
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const meta = readMeta(full);
      const id = d.name.replace(/\.md$/, '');
      const dirRel = rel || '';
      const entry = {
        id,
        // dir = 相对 DIR 的子目录（'' 表示直接在根下）—— 读文件时要拼回去
        dir: dirRel,
        // zone：老字段，界面和外面都还在读；现在等于"它落在哪个目录"，新条目一律 notes
        zone: dirRel || NOTES,
        title: meta.title || id,
        brief: meta.brief || '',
        // 正文开头那几百字：只为推断标签用，不进索引（省得索引跟着变大）
        snippet: meta.snippet || '',
        source: meta.source || 'manual',
        at: Number(meta.at) || Math.round(st.mtimeMs),
        bytes: st.size,
        tags: [],
      };
      // ── 分类的来源：**只认分类表**（基础九类 + 人显式加的扩展类）─────────
      // 通过 `kb_category` 或面板显式添加新分类。正文中的自由词只用于搜索。
      //
      // 所以这里：认得出的分类留下；认不出的（「显存」「404」「7788」这种）一律退成
      // keywords —— 搜索照样命中，但不占分类栏。删掉一个扩展分类时，也靠这条自动退回。
      const own = meta.tags && meta.tags.length ? normTags(meta.tags, '') : [];
      const known = own.filter((x) => !!tagLookup(x));
      const others = own.filter((x) => !tagLookup(x));
      entry.tags = known.length ? normTags(known, '') : inferTags(entry);
      entry.keywords = [...new Set([...(meta.keywords || []), ...others])].slice(0, 12);
      // snippet 只为推断用，不进索引 / 界面（索引每 2 秒被面板读一次，别把正文也带过去）
      delete entry.snippet;
      out.push(entry);
    }
  };
  if (root) walk(root, '', 0);
  out.sort((a, b) => (b.at || 0) - (a.at || 0));
  return out;
}

/**
 * 标签池 = **现有的全部分类**（9 个基础 + 人显式新增的扩展）。
 *
 * 可通过 `kb_category`、面板或 Markdown 的 tags 添加分类。
 * 自由词写入 `keywords`，仅用于搜索。
 */
function tagPoolOf(entries) {
  const counts = new Map();
  for (const e of entries) {
    for (const tg of e.tags || []) {
      // 归一化到分类的规范 key：`图像生成` 和 `image` 是同一类，不能各算一栏
      const def = tagLookup(tg);
      const k = def ? def.key : String(tg);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  return allTagDefs().map((s) => {
    const match = [...counts.keys()].find((k) => k.toLowerCase() === s.key.toLowerCase());
    return {
      key: match || s.key,
      label: s.label,
      hint: s.hint || '',
      seed: SEED_KEYS.includes(String(s.key).toLowerCase()),
      count: match ? counts.get(match) || 0 : 0,
    };
  });
}

/** 条目的标签显示名（`comfyui` → `ComfyUI`） */
function tagLabel(key) {
  return tagLookup(key)?.label || String(key || '');
}


/** 按 id 找一条（也认标题的精确匹配 / 包含匹配，模型常常只记得标题） */
function pickEntry(entries, key) {
  const k = String(key || '').trim();
  if (!k) return null;
  const low = k.toLowerCase();
  return (
    entries.find((e) => e.id === k)
    || entries.find((e) => e.title === k)
    || entries.find((e) => e.title.toLowerCase() === low)
    || entries.find((e) => e.id.toLowerCase() === low)
    || entries.find((e) => e.title.toLowerCase().includes(low))
    || entries.find((e) => e.id.toLowerCase().includes(low))
    || null
  );
}

/** 条目文件的相对路径（`dir` 是它所在的子目录，'' 表示直接在知识库根下） */
function relOf(entry) {
  return entry.dir ? `${DIR}/${entry.dir}/${entry.id}.md` : `${DIR}/${entry.id}.md`;
}

// ------------------------------------------------------------------ 写一条

function frontMatter(meta) {
  const lines = ['---', `title: ${meta.title}`];
  if (meta.brief) lines.push(`brief: ${meta.brief}`);
  if (meta.tags && meta.tags.length) lines.push(`tags: ${meta.tags.join(', ')}`);
  // keywords 跟 tags 分开：tags 是**分类**（只有那 9 个），keywords 是**检索线索**（随便写）
  if (meta.keywords && meta.keywords.length) lines.push(`keywords: ${meta.keywords.join(', ')}`);
  lines.push(`source: ${meta.source}`);
  lines.push(`at: ${meta.at}`);
  if (meta.url) lines.push(`url: ${meta.url}`);
  if (meta.everyMin) lines.push(`everyMin: ${meta.everyMin}`);
  lines.push('---');
  return lines.join('\n');
}

/**
 * 写一条（新建或整篇替换同一条）。
 * 返回 { ok, id, dir, rel, tags, title, error } —— 不抛错，失败当一句话回去。
 *
 * **新条目一律落 `notes/`**，分类靠 tags，不靠目录。要改一条已有的（给了 input.id 且磁盘上能找到），
 * 就**原地改它**（老数据还躺在 `dev/` `trial/` 里，改它不该顺手把文件搬走 —— 搬走会让外面
 * 拿旧路径的东西全断）。
 */
function writeEntry(api, input) {
  // 标题是**给人看的原文**，只有文件名才走 safeName —— 把「（不启 Electron）」这类
  // 括号、空格在标题里也吃掉，面板上读起来就是残的（真被用户指出过一次）
  const title = String(input.title || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE)
    || t('未命名条目');
  const rawBody = String(input.body || '');
  const body = rawBody.length > MAX_BODY
    ? `${rawBody.slice(0, MAX_BODY)}\n\n…（原文 ${rawBody.length} 字，超过单条 ${MAX_BODY} 字上限，后面 ${rawBody.length - MAX_BODY} 字没存进来；要留全文就拆成几条）`
    : rawBody.trim();
  if (!body) return { ok: false, error: t('正文是空的，什么都没写。') };
  // 正文本身是个「折叠占位指针」＝ 这条知识已经残了（真发生过：11 条正文全变成
  // {"__ref": ".ensoul/panels/…/arg-refs/xxx.txt"}，chars、note 都在，就是没有内容）。
  // 根因是长参数在上下文里被折叠成指针后又被原样写回来。这里直接拒掉，
  // 让它当场报错而不是安静地存一条空壳。
  if (isArgRefText(body)) {
    return {
      ok: false,
      error: t('正文是个 __ref 占位指针（{"__ref": …}），不是真内容 —— 这条存进去就是空壳。'
        + '要写入请把正文原文展开成普通 md 再调一次。'),
    };
  }

  const root = abs(api, DIR);
  if (!root) return { ok: false, error: t('取不到知识库目录（应用数据路径不可用）。') };

  // 改已有那条？按 id 在整棵树里找，找到就原地改
  const wantId = safeName(input.id, 60);
  let target = wantId ? pickEntry(scan(api), wantId) : null;

  // 一行摘要（index.md / kb_map 用它，省得每条都翻正文）。
  // 不给 brief 时：原地改就**沿用旧的那一句**（比从正文新猜一句准）；新建才从正文推 ——
  // 而且推的时候要跳过标题行，否则排障类的正文第一行永远是「## 现象」，
  // 目录里就变成一整排「现象 / 结论」，谁都不知道那条讲什么（真发生过 30 条）。
  const derivedBrief = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s/.test(l) && !/^[-*|>`]/.test(l))
    .map((l) => l.replace(/[*`]/g, ''))
    .join(' ');
  const brief = String(input.brief || '').replace(/\s+/g, ' ').trim().slice(0, 160)
    || (target && target.brief ? target.brief : '')
    || derivedBrief.slice(0, 160)
    || '';

  // 分类：**只收分类表里认得的**。给了别的词就落到 keywords（检索用），不当分类 ——
  // 这样分类栏不会被随手写的词撑爆（认得的口径 = 基础九类 + 人显式加的那些）。
  const wanted = normTags(input.tags, '');
  let tags = wanted.filter((x) => !!tagLookup(x));
  const extraKeywords = wanted.filter((x) => !tagLookup(x));
  if (!tags.length) tags = inferTags({ title, tags: [], brief });

  if (target && target.title && String(input.title || '').trim() && target.title !== title) {
    // 标题文案变了不影响文件位置（改名会让外面的旧链接断），只改正文里的 title
  }
  const dirRel = target ? target.dir : NOTES;
  const dir = path.join(root, dirRel);
  ensureDir(dir);

  // id：改了就用原来那个；新建就照标题造，撞了加序号
  let id = target ? target.id : wantId;
  const isNew = !target;
  if (!id) {
    id = safeName(title, 48) || `kb-${Date.now().toString(36)}`;
    let n = 2;
    const base = safeName(title, 44);
    while (fs.existsSync(path.join(dir, `${id}.md`))) id = `${base}-${n++}`;
  }
  const rel = dirRel ? `${DIR}/${dirRel}/${id}.md` : `${DIR}/${id}.md`;
  // keywords：显式给的 + 标签里挑剩下的那些非分类词 + 原来那条已有的（原地改别丢）
  const keywords = [...new Set([
    ...(Array.isArray(input.keywords) ? input.keywords : String(input.keywords || '').split(/[，,、;；]+/)).map((x) => String(x || '').trim()).filter(Boolean),
    ...extraKeywords,
    ...(target && target.keywords ? target.keywords : []),
  ])].slice(0, 12);
  const meta = {
    title,
    brief,
    tags,
    keywords,
    source: String(input.source || 'manual').slice(0, 60),
    at: Date.now(),
    url: String(input.url || '').slice(0, 200),
    everyMin: Number(input.everyMin) || 0,
  };
  try {
    fs.writeFileSync(path.join(dir, `${id}.md`), `${frontMatter(meta)}\n\n${body}\n`, 'utf8');
  } catch (e) {
    return { ok: false, error: t('写入失败：') + (e && e.message ? e.message : String(e)) };
  }
  appendLog(api, `${isNew ? t('新增') : t('改')} ${dirRel ? `${dirRel}/` : ''}${id}  [${tags.join(' ')}]`);
  return { ok: true, id, dir: dirRel, zone: dirRel || NOTES, rel, title, tags, keywords, isNew };
}

/** 删一条：**按 id 在整棵树里找**（目录是活的，不能靠一份名单遍历） */
function removeEntry(api, id) {
  const clean = safeName(id, 60);
  if (!clean) return { ok: false, error: t('没说要删哪一条。') };
  const hit = pickEntry(scan(api), clean);
  if (!hit) return { ok: false, error: t('没找到这一条：{id}', { id: clean }) };
  const full = abs(api, relOf(hit));
  try {
    if (full && fs.existsSync(full)) {
      fs.unlinkSync(full);
      appendLog(api, `${t('删掉')} ${hit.dir ? `${hit.dir}/` : ''}${hit.id}`);
      return { ok: true, id: hit.id, dir: hit.dir, zone: hit.dir || NOTES };
    }
  } catch (e) {
    return { ok: false, error: t('删不掉：') + (e && e.message ? e.message : String(e)) };
  }
  return { ok: false, error: t('没找到这一条：{id}', { id: clean }) };
}

// ------------------------------------------------------------------ 导入

/** 网页正文：剥标签。够用就行 —— 这里不是抓站工具，别当解析器 */
function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|h\d|li|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function importInto(api, input) {
  const rel = String(input.path || '').trim();
  let text = '';
  let title = String(input.title || '').trim();
  let from = '';

  if (rel) {
    // 只认工作区里的相对路径 —— 绝对路径和 .. 一律不收（这是导入，不是文件浏览器）
    if (path.isAbsolute(rel) || rel.split(/[/\\]/).some((p) => p === '..')) {
      return { ok: false, error: t('只能导工作区里的相对路径（不要绝对路径、不要 ..）。') };
    }
    const full = path.join(api.workspace || '.', rel);
    try {
      const raw = fs.readFileSync(full, 'utf8');
      text = /<html|<p|<div/i.test(raw.slice(0, 400)) ? htmlToText(raw) : raw.trim();
      from = rel;
      if (!title) title = rel.split(/[/\\]/).pop().replace(/\.\w+$/, '');
    } catch (e) {
      return { ok: false, error: t('读不到这个文件（{p}）：{msg}', { p: rel, msg: (e && e.message) || String(e) }) };
    }
  } else {
    return { ok: false, error: t('请输入工作区内的文件路径。') };
  }

  if (!text) return { ok: false, error: t('文件正文为空。') };
  return writeEntry(api, {
    tags: normTags(input.tags, 'text'),
    title: title || t('导入的资料'),
    body: `${text}\n\n---\n${t('来源：')}${from}\n${t('导入时间：')}${new Date().toISOString()}`,
    source: 'import',
  });
}

// ------------------------------------------------------------------ 模块

module.exports = {
  name: 'knowledge',
  toolKit: { key: 'plugin.knowledge', type: t('知识与复用'), label: t('项目知识库') },
  description: t('知识库：一个目录一本，**分类靠标签**（内置 ComfyUI / Ensoul / 三维建模 / 图像生成 / 视频生成 / 文本处理 / 游戏开发 / 代码编写 / Git管理 九类，可自增），AI 会主动写也会主动读'),

  /**
   * 声明自己占哪些应用数据路径 —— 都在 `storage.project` 里，所以**跟着工作区走**：
   * 换个项目就是另一本知识库。（放 workspace 里会被全机器共用，那是笔记不是知识库。）
   */
  storage: {
    project: [STATE_PATH, CMD_PATH, DIR],
  },

  /** 自带一种面板：脸在 panel.tsx、皮在 panel.css */
  panel: {
    kind: 'knowledge',
    label: t('知识库'),
    hint: t('一本按标签分类的知识库：ComfyUI / Ensoul / 三维建模 / 图像生成 / 视频生成 / 文本处理 / 游戏开发 / 代码编写 / Git管理'),
    title: t('知识库'),
    body: 'messages',
    look: { showChat: false },
  },

  setup(api) {
    // 条目落地的平铺目录先建出来 —— 新写的一律进这里
    ensureDir(abs(api, `${DIR}/${NOTES}`));
    ensureStructure(api);
    // 老条目（分区时代写的）补一次种子标签并写回 front matter：幂等，跑几遍就是同一个结果
    try {
      const n = migrateLegacyTags(api);
      if (n) api.log(t('知识库：{n} 条老条目补上了标签', { n }));
    } catch (e) {
      api.log(t('知识库：老条目标签迁移没跑完（不影响使用，下次再试）'), e && e.message ? e.message : e);
    }

    const state = loadState();
    const cmdAbs = abs(api, CMD_PATH);
    /** 每个面板最后一次说要「看着」的时刻 -> 有效期 */
    const watchers = new Map();
    let lastActive = 0;
    let lastSeq = Number(state.cmdSeq) || 0;
    let cache = { at: 0, entries: [] };

    /** 状态可能是旧的、被人手改坏的 —— 只信字段齐全的那部分 */
    function loadState() {
      const raw = api.state.load(null) || {};
      return {
        at: Number(raw.at) || 0,
        entries: [],
        // 命令水位：记着"执行到第几条了"。插件重装（改文件、参数变更）会把内存里那份清掉，
        // 于是启动时若没有这一份，就会把命令文件里**已经跑过的**那几条重跑一遍
        // —— 症状是记一条知识，重装之后变成两条（同名自动加序号，看着像自己复制了一份）。
        cmdSeq: Number(raw.cmdSeq) || 0,
        // 人显式新增的分类（`kb_category` 加的）；9 个基础分类写在代码里，不进存档
        extraTags: Array.isArray(raw.extraTags)
          ? raw.extraTags
              .filter((x) => x && typeof x === 'object' && String(x.key || '').trim())
              .map((x) => ({
                key: String(x.key).trim().slice(0, 24),
                label: String(x.label || x.key).trim().slice(0, 24),
                hint: String(x.hint || '').slice(0, 120),
              }))
              .slice(0, 40)
          : [],
        // 分段读的应答：只活在内存里，不写进存档（重装插件后重新要就是了）
        readout: null,
        last: raw.last && typeof raw.last === 'object'
          ? { at: Number(raw.last.at) || 0, ok: raw.last.ok !== false, text: String(raw.last.text || '') }
          : { at: 0, ok: true, text: '' },
      };
    }

    function entries() {
      const now = Date.now();
      if (now - cache.at < SCAN_TTL && cache.entries.length) return cache.entries;
      cache = { at: now, entries: scan(api) };
      return cache.entries;
    }

    /** 把存档里那份扩展分类装进模块级变量（scan / normTags 这些纯函数靠它认得新分类） */
    function applyExtraTags() {
      EXTRA_TAGS = (state.extraTags || []).map((x) => ({ key: x.key, label: x.label || x.key, hint: x.hint || '' }));
    }
    applyExtraTags();

    /** 索引写盘：只在真的变了才写（面板 2 秒读一次，签名不变就不吵它） */
    function syncState(force) {
      const list = entries().slice(0, INDEX_MAX);
      // 标签池跟着一起发出去：面板画标签栏、模型挑标签都靠它
      const tags = tagPoolOf(list).map((tg) => ({
        key: tg.key,
        label: tg.label,
        hint: tg.hint || '',
        seed: tg.seed === true,
        count: tg.count || 0,
      }));
      const sig = JSON.stringify(list) + '|' + JSON.stringify(tags) + '|' + JSON.stringify(state.last)
        + '|' + JSON.stringify(state.readout || null);
      if (!force && sig === state.sig) return false;
      state.sig = sig;
      state.at = Date.now();
      state.entries = list;
      state.tags = tags;
      // 根下那份入口重排一次（内容没变它自己会跳过写盘）
      writeIndex(api, list, tags);
      api.state.save({
        at: state.at,
        entries: state.entries,
        tags: state.tags,
        // 老面板/老代码还在读 zones 这个字段，留一份"等价物"不至于把它读崩：
        // 分区概念已经没了，这里给的就是标签池
        zones: state.tags,
        last: state.last,
        // 面板分段读的应答（面板拿它接下一段），不进磁盘存档也无所谓，但面板读的是这份快照
        readout: state.readout || null,
        // 人显式加的那些分类 —— 必须落盘，否则下次启动就忘了
        extraTags: state.extraTags || [],
        // 命令水位也要落盘：插件重装之后靠它不去重跑已经执行过的那几条
        cmdSeq: Number(lastSeq) || 0,
      });
      return true;
    }

    /** 给面板回一句话（面板读索引里的 last 显示出来） */
    function note(ok, text) {
      state.last = { at: Date.now(), ok: !!ok, text: String(text || '') };
      cache.at = 0; // 下一次 syncState 一定重写
      syncState(true);
    }

    // ── 面板发来的命令 ───────────────────────────────────────────────

    function readCmds() {
      if (!cmdAbs) return [];
      try {
        const j = JSON.parse(fs.readFileSync(cmdAbs, 'utf8'));
        if (Array.isArray(j)) return j;
        return Array.isArray(j && j.cmds) ? j.cmds : [];
      } catch {
        return []; // 还没发过，或者正读到一半 —— 下一跳再说
      }
    }

    /**
     * 收掉已经执行过的那几条。
     *
     * **不能整份清空**：面板在"我们读完之后、清空之前"那一瞬间写进来的命令会被一起抹掉
     * （用户点了「记一条」，索引里什么都不长，日志里也什么都不报）。
     * 所以这里**重新读一次**当前的队列，只留 seq 比已执行到的更大的那些。
     */
    function clearCmds() {
      if (!cmdAbs) return;
      try {
        const now = JSON.parse(fs.readFileSync(cmdAbs, 'utf8'));
        const list = Array.isArray(now) ? now : Array.isArray(now && now.cmds) ? now.cmds : [];
        const keep = list.filter((c) => c && Number(c.seq) > lastSeq);
        fs.writeFileSync(cmdAbs, JSON.stringify({ cmds: keep }), 'utf8');
      } catch {
        /* 清不掉就留着，下一跳还会走到这里 */
      }
    }

    function applyCmds() {
      const list = readCmds();
      if (!list.length) return;
      const fresh = list.filter((c) => c && Number(c.seq) > lastSeq);
      // 先把水位抬到这一批的最高值，再清队列 —— 顺序反了会留下已经跑过的条目
      // （clearCmds 是照"当前水位"重新读一遍、只留更大的，水位没抬就等于什么都不清）
      if (fresh.length) lastSeq = Math.max(...fresh.map((c) => Number(c.seq) || 0));
      clearCmds();
      if (!fresh.length) return;
      for (const c of fresh) {
        const pid = String(c.panelId || '');
        if (pid) {
          watchers.set(pid, Number(c.expires) || Date.now() + WATCH_TTL);
          lastActive = Date.now();
        }
        try {
          runCmd(c, pid);
        } catch (e) {
          note(false, (e && e.message) || String(e));
          api.log(t('[knowledge] 命令执行失败：'), e && e.message ? e.message : e);
        }
      }
      // 水位落盘：不落的话插件下一次重装会把这一批已经跑过的命令再跑一遍
      syncState(true);
    }

    function runCmd(c, pid) {
      const cmd = String(c.cmd || '');
      switch (cmd) {
        case 'watch': {
          if (c.off === true) watchers.delete(pid);
          else watchers.set(pid, Date.now() + (Number(c.ttl) || WATCH_TTL));
          return;
        }
        case 'rescan': {
          cache.at = 0;
          syncState(true);
          return;
        }
        case 'add': {
          const r = writeEntry(api, {
            title: c.title,
            tags: c.tags,
            keywords: c.keywords,
            body: c.body,
            source: 'manual',
            id: c.id,
          });
          cache.at = 0;
          note(
            r.ok,
            r.ok
              ? `${r.isNew === false ? t('已更新') : t('已记入')}「{tg}」：{t}`
                .replace('{tg}', (r.tags || []).map(tagLabel).join(' / ') || t('未分类'))
                .replace('{t}', r.title)
              : r.error,
          );
          api.log(t('[knowledge] 面板 {p} 写入知识：{t}', { p: pid || '?', t: r.ok ? r.title : r.error }));
          return;
        }
        case 'remove': {
          const r = removeEntry(api, c.id);
          cache.at = 0;
          note(r.ok, r.ok ? t('已删掉：{id}', { id: r.id }) : r.error);
          return;
        }
        case 'import': {
          void importInto(api, { path: c.path, tags: c.tags, title: c.title })
            .then((r) => {
              cache.at = 0;
              note(r.ok, r.ok ? t('已导入：{t}', { t: r.title }) : r.error);
            })
            .catch((e) => note(false, (e && e.message) || String(e)));
          return;
        }
        /**
         * 面板上「＋分类」：显式新增一个分类。
         * 跟 `kb_category` 同一个落点 —— 分类**只能人显式加**，不从正文里自动长。
         */
        case 'category_add': {
          const key = tagKey(c.key || c.label || '');
          if (!key) return;
          if (tagLookup(key)) {
            note(true, t('已经有这个分类了：{l}', { l: tagLookup(key).label }));
            return;
          }
          const item = {
            key: key.slice(0, 24),
            label: String(c.label || key).trim().slice(0, 24) || key,
            hint: String(c.hint || '').slice(0, 120),
          };
          state.extraTags = [...(state.extraTags || []), item].slice(0, 40);
          applyExtraTags();
          cache.at = 0;
          appendLog(api, `新增分类 ${item.key}（${item.label}）`);
          note(true, t('已新增分类「{l}」', { l: item.label }));
          return;
        }
        case 'category_remove': {
          const def = tagLookup(c.key || '');
          if (!def || SEED_KEYS.includes(String(def.key).toLowerCase())) return;
          state.extraTags = (state.extraTags || []).filter((x) => String(x.key).toLowerCase() !== String(def.key).toLowerCase());
          applyExtraTags();
          // 条目上还写着这个分类词的，就地把它挪进 keywords（否则它会变成一个无主分类）
          detachTagFromEntries(api, def.key);
          cache.at = 0;
          appendLog(api, `删掉分类 ${def.key}`);
          note(true, t('已删掉分类「{l}」', { l: def.label }));
          return;
        }
        /**
         * 面板要一段正文（分段读）。
         *
         * 为什么由插件来切：核心的 `fs.read` 对单次读有字节上限，超了只回一句
         * 「这个文件有 N KB，先不整个读进来」—— 知识库面板就再也看不到自己那一条了。
         * 这里在主进程直接切片，回在索引的 readout 里，面板接着往下要，一路读到尾。
         */
        case 'slice': {
          const e = pickEntry(entries(), c.id);
          const out = { panelId: pid || '', id: String(c.id || ''), offset: 0, total: 0, text: '', at: Date.now(), error: '' };
          if (!e) {
            out.error = t('没找到这一条');
          } else {
            let text = '';
            try {
              text = bodyOf(fs.readFileSync(abs(api, relOf(e)), 'utf8'));
            } catch (err) {
              out.error = (err && err.message) || String(err);
            }
            if (text) {
              const win = sliceWindow(text, Number(c.offset) || 0, Number(c.len) || READ_CHUNK);
              out.offset = win.from;
              out.total = win.total;
              out.text = win.text;
            }
          }
          state.readout = out;
          syncState(true);
          return;
        }
        default:
          return;
      }
    }

    /** 标签显示名（`comfyui` → `ComfyUI`，其余原样） */
    function tagShow(key) {
      return tagLabel(key);
    }

    // ── 只有「开着」才跑的那一套 ──────────────────────────────────────

    function heavyTick(now) {
      // 没人看着了：把重活停掉。命令照旧收（尾巴 30 秒），所以这里只返回
      for (const [pid, until] of watchers) if (until <= now) watchers.delete(pid);
      if (watchers.size) lastActive = now;
      const entriesNow = entries(); // 最多 2.5 秒扫一遍目录
      if (entriesNow.length || cache.at) syncState(false);
    }

    /**
     * 一圈。**没人看着的时候它只做一件事**：读命令文件（几百字节）。
     */
    function run() {
      let heavy = false;
      try {
        applyCmds();
        const now = Date.now();
        heavy = watchers.size > 0 || now - lastActive < GRACE;
        if (heavy) heavyTick(now);
      } catch (e) {
        api.log(t('[knowledge] 轮询出错：'), e && e.message ? e.message : e);
      }
      loopTimer = setTimeout(run, heavy ? TICK_WATCH : TICK_IDLE);
    }

    // 开局扫一遍写索引：面板一打开就有东西看（这一次很轻，就是几十个 readdir）
    cache = { at: 0, entries: scan(api) };
    syncState(true);
    applyCmds();
    loopTimer = setTimeout(run, TICK_IDLE);

    // ── 工具 ────────────────────────────────────────────────────────

    /** 标签池（种子 9 个 + 条目里出现的其它标签），带条数 */
    const tagsNow = () => tagPoolOf(entries());

    api.addTool(
      {
        name: 'kb_map',
        level: 'read',
        description:
          t('知识库的目录。**两步用法**：')
          + t('① 不给 tags —— 返回现在的分类（基础九类 + 人后来加的扩展类，含条数）。先看这一步，挑出跟眼前这件事对得上的分类。')
          + t('② 给了 tags（一个或多个）—— 返回**命中这些分类的所有条目标题**，按命中分类数量分级排序'
            + '（命中 2 个的排在前，命中 1 个的在后），每条带 id 与一句话摘要。')
          + t('**不读正文** —— 要正文再拿 id 去 kb_read。基础九类：ComfyUI / Ensoul / 三维建模 / 图像生成 / '
            + '视频生成 / 文本处理 / 游戏开发 / 代码编写 / Git管理（不够用可以用 kb_category 显式加）；'
            + '其它词是关键词（keywords），用 kb_read 的 q 搜。'),
        parameters: {
          type: 'object',
          properties: {
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: t('一个或多个分类标签（先用不带 tags 的调用看清有哪 9 个）。命中几个标签就按几个分级排序'),
            },
            limit: { type: 'number', description: t('最多列多少条（默认 40）') },
          },
        },
      },
      (args) => {
        const want = normTags((args && args.tags) || [], '').map((x) => String(x).toLowerCase());
        const list = entries();
        const pool = tagsNow();
        const limit = Math.max(1, Math.min(200, Number((args && args.limit) || 40)));

        // ① 没给标签：把 9 个分类摊出来让模型挑（就 9 行，不占地方）
        if (!want.length) {
          const lines = [
            t('知识库现有 {n} 条知识，分 {c} 类：', { n: list.length, c: pool.length }),
          ];
          for (const tg of pool) {
            const hint = tg.hint ? `  —— ${tg.hint}` : '';
            lines.push(`· ${tg.label}（${tg.key}）${tg.count} 条${hint}`);
          }
          lines.push(
            '',
            t('下一步：挑一个或多个分类，kb_map({"tags":["{a}","{b}"]}) —— 命中分类越多的条目排得越前。', {
              a: pool[0] ? pool[0].key : 'code',
              b: pool[1] ? pool[1].key : 'ensoul',
            }),
            t('要找具体某个词（比如「显存」「winerror」）就用 kb_read 的 q 搜正文，那不归分类管。'),
          );
          return clip(lines.join('\n'), MAX_TOOL_TEXT);
        }

        // ② 给了标签：按命中数分级
        const scored = [];
        for (const e of list) {
          const mine = (e.tags || []).map((x) => String(x).toLowerCase());
          const hit = want.filter((w) => mine.some((m) => m === w || m.includes(w) || w.includes(m)));
          if (!hit.length) continue;
          scored.push({ e, hit });
        }
        if (!scored.length) {
          return t('没有一条挂在这些标签上：{t}。\n现在的标签池：{p}', {
            t: want.join('、'),
            p: pool.map((x) => `${x.key}(${x.count})`).join('、'),
          });
        }
        scored.sort((a, b) => b.hit.length - a.hit.length || (b.e.at || 0) - (a.e.at || 0));
        const lines = [
          t('标签「{t}」命中了 {n} 条（按命中标签数分级）：', {
            t: want.map((w) => tagLabel(w)).join(' + '),
            n: scored.length,
          }),
        ];
        let lastLevel = -1;
        for (const s of scored.slice(0, limit)) {
          if (s.hit.length !== lastLevel) {
            lastLevel = s.hit.length;
            lines.push('', t('── 命中 {n} 个标签 ──', { n: s.hit.length }));
          }
          const brief = s.e.brief ? ` — ${s.e.brief}` : '';
          const others = (s.e.tags || []).filter((x) => !want.includes(String(x).toLowerCase()));
          const tagStr = others.length ? `  [${others.map(tagLabel).join('、')}]` : '';
          lines.push(`· ${s.e.title}${brief}${tagStr}  (${s.e.id})`);
        }
        if (scored.length > limit) lines.push(t('…还有 {n} 条没列，加 limit 或再细选标签。', { n: scored.length - limit }));
        lines.push('', t('取正文：kb_read({"id":"<上面括号里那个>"})。'));
        return clip(lines.join('\n'), MAX_TOOL_TEXT);
      },
    );

    api.addTool(
      {
        name: 'kb_read',
        level: 'read',
        description:
          t('读知识库里的一条（给 id 或标题）—— **可以完整读到全文**：默认从头给一段，返回里写明总字数与下一段 offset，'
            + '接着取就一路读到结尾（长条目分几次取完，内容一个字都不丢）。')
          + t('也可以给 q 在**正文里搜**（回命中片段和那一条的 id），或者给 tags 只看挂了这些标签的条目。')
          + t('kb_map 挑标签 → kb_read 取正文。写进去的东西是给下一次的自己看的，按「能不能帮我少走一趟弯路」来挑。'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: t('条目的 id（kb_map 里括号里那个），也可以直接给标题') },
            q: { type: 'string', description: t('搜关键词：标题、标签、正文都搜') },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: t('只看挂了这些标签的条目（配合 q 用；按命中标签数排序）'),
            },
            offset: { type: 'number', description: t('从正文第几个字开始取（读长条目时用上一次返回里的 next offset；不写就是从头）') },
            limit: { type: 'number', description: t('这一次最多取多少字（默认 12000）') },
          },
        },
      },
      (args) => {
        const id = String((args && args.id) || '').trim();
        const q = String((args && args.q) || '').trim();
        const wantTags = normTags((args && args.tags) || [], '').map((x) => String(x).toLowerCase());
        const offset = Number((args && args.offset) || 0) || 0;
        const limit = Number((args && args.limit) || 0) || READ_CHUNK;
        const list = entries();

        if (!id && !q && !wantTags.length) {
          return t('要给 id（读某一条）、q（搜一下）或 tags（按标签筛）。目录用 kb_map。') + '\n'
            + t('现在一共 {n} 条。', { n: list.length });
        }

        // ── 读一条：**按窗口给，不砍** ───────────────────────────────
        if (id) {
          const e = pickEntry(list, id);
          if (!e) return t('没找到这条：{id}。用 kb_map 看目录，或者 kb_read 带 q 搜。', { id });
          const file = abs(api, relOf(e));
          let text = '';
          try {
            text = fs.readFileSync(file, 'utf8');
          } catch (err) {
            return t('这条读不出来（{id}）：{m}', { id: e.id, m: (err && err.message) || String(err) });
          }
          const body = bodyOf(text);
          // 正文只剩失效的 __ref 时，明确报告内容缺失。
          if (isArgRefText(body)) {
            return t('# {t}\n分类：{tg} ｜ **正文是空壳**\n文件：{rel}\n\n'
              + '这条的正文被写成了 `{{"__ref": …}}` 占位指针（当初长参数被折叠后原样写回来了），'
              + '指向的 `arg-refs` 文件已被清理，**内容不可恢复**。\n'
              + '要救它只能从当年的对话记录里重建，重建好之后用 kb_add({id}) 整篇覆盖。',
            {
              t: e.title,
              tg: (e.tags || []).map(tagLabel).join('、') || t('（无）'),
              rel: relOf(e),
            });
          }
          const win = sliceWindow(body, offset, limit);
          const head = [
            `# ${e.title}`,
            t('分类：{tags} ｜ 更新：{at} ｜ 字数：{n}', {
              tags: (e.tags || []).map(tagLabel).join('、') || t('（无）'),
              at: new Date(e.at || 0).toLocaleString('zh-CN'),
              n: win.total,
            }),
            (e.keywords || []).length ? t('关键词：{k}', { k: e.keywords.join('、') }) : '',
            t('文件：{rel}', { rel: relOf(e) }),
            win.total > win.text.length || win.from > 0
              ? t('这一段是第 {a}–{b} 字（共 {n} 字）。', { a: win.from + 1, b: win.to, n: win.total })
              : '',
          ].filter(Boolean).join('\n');
          const tail = win.more
            ? t('\n\n…（还有 {n} 字没给。要继续读就再调一次：kb_read({{"id":"{id}","offset":{o}}})；'
              + '这一段之后一直到结尾都在，内容一个字都没丢。）', { n: win.total - win.to, id: e.id, o: win.to })
            : t('\n\n（全文到此为止，共 {n} 字。）', { n: win.total });
          return `${head}\n\n${win.text}${tail}`;
        }

        // ── 按标签筛（可选再叠加 q）────────────────────────────────
        let pool = list;
        if (wantTags.length) {
          const scored = [];
          for (const e of pool) {
            const mine = (e.tags || []).map((x) => String(x).toLowerCase());
            const hit = wantTags.filter((w) => mine.some((m) => m === w || m.includes(w) || w.includes(m)));
            if (hit.length) scored.push({ e, level: hit.length });
          }
          scored.sort((a, b) => b.level - a.level || (b.e.at || 0) - (a.e.at || 0));
          pool = scored.map((s) => s.e);
        }

        // ── 搜：标题/标签/正文一起搜，回命中的那几行 ────────────────
        if (!q) {
          const lines = [t('挂了标签「{t}」的有 {n} 条：', { t: wantTags.map(tagLabel).join(' + '), n: pool.length })];
          for (const e of pool.slice(0, 40)) {
            const brief = e.brief ? ` — ${e.brief}` : '';
            lines.push(`· ${e.title}${brief}  (${e.id})`);
          }
          if (pool.length > 40) lines.push(t('…还有 {n} 条，加 q 或换标签。', { n: pool.length - 40 }));
          return clip(lines.join('\n'), MAX_TOOL_TEXT);
        }

        const hits = [];
        const low = q.toLowerCase();
        for (const e of pool) {
          // 标题、分类标签、关键词都算命中线索（关键词正是老条目那些自由词的落点）；
          // 同时搜索摘要，作者可能只在摘要中记录某些数字或关键词。
          if (
            e.title.toLowerCase().includes(low)
            || String(e.brief || '').toLowerCase().includes(low)
            || (e.tags || []).some((x) => String(x).toLowerCase().includes(low))
            || (e.keywords || []).some((x) => String(x).toLowerCase().includes(low))
          ) {
            hits.push({ e, line: '' });
            continue;
          }
          let text = '';
          try {
            text = bodyOf(fs.readFileSync(abs(api, relOf(e)), 'utf8'));
          } catch {
            continue;
          }
          const at = text.toLowerCase().indexOf(low);
          if (at >= 0) {
            const from = Math.max(0, at - 60);
            hits.push({ e, line: text.slice(from, at + 140).replace(/\s+/g, ' ').trim() });
          }
        }
        if (!hits.length) return t('没有搜到「{q}」。目录用 kb_map 看；确实没有就记一条（kb_add）。', { q });
        const lines = [t('搜「{q}」命中了 {n} 条：', { q, n: hits.length })];
        for (const h of hits.slice(0, HITS_MAX)) {
          lines.push(`· ${h.e.title}（${h.e.id}，${(h.e.tags || []).map(tagLabel).join('、')}）`);
          if (h.line) lines.push(`    …${h.line}…`);
        }
        if (hits.length > HITS_MAX) lines.push(t('…还有 {n} 条没列，缩小关键词。', { n: hits.length - HITS_MAX }));
        lines.push(t('\n取全文：kb_read({"id":"<上面那个 id>"})'));
        return clip(lines.join('\n'), MAX_TOOL_TEXT);
      },
    );

    api.addTool(
      {
        name: 'kb_add',
        level: 'write',
        description:
          t('往知识库里**记一条**（新写的都落进 notes/，分类靠 tags，立刻能被 kb_map 看见）。')
          + t('tags 是**分类**，一条可以挂多个（例：["comfyui","image"]）。分类固定九类：'
            + 'comfyui（ComfyUI）/ ensoul（这个软件）/ 3d（三维建模）/ image（图像生成）/ video（视频生成）/ '
            + 'text（文本处理）/ game（游戏开发）/ code（代码编写）/ git（Git管理）。不写就按标题与正文自动判。')
          + t('想留检索线索（模型名、报错串、端口号这种）就传 keywords —— 它进搜索索引，**不进分类栏**。')
          + t('头疼很久最后解决的那类，按这个骨架写：**现象 → 怎么查 → 根因 → 对策**（下次照这个印子少排一遍）。')
          + t('给 id 就是整篇改写那一条（原来那份原地更新）；不给就是新的一条。只记**验证过**的，别写猜测。'),
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: t('一句话说清这条是什么（会当文件名，别太长）') },
            body: { type: 'string', description: t('正文（md）。排障类就按 现象 / 怎么查 / 根因 / 对策 分四段') },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: t('分类标签，可多个，只认那 9 个（comfyui/ensoul/3d/image/video/text/game/code/git，中文名也认）'),
            },
            keywords: {
              type: 'array',
              items: { type: 'string' },
              description: t('检索关键词（模型名、报错串、端口号…），只进搜索，不进分类。例：["显存","winerror 10013"]'),
            },
            brief: {
              type: 'string',
              description: t('一行摘要（kb_map / index.md 就显示它）。**别省**：不写就从正文第一句取，而排障类的第一句往往是「## 现象」，'
                + '目录里一整排「现象 / 结论」谁都不知道那条是什么。写清"这条讲什么、结论是哪一句"，60 字以内。'),
            },
            id: { type: 'string', description: t('要整篇改写哪一条（给 kb_map 里那个 id；不写就是新建）') },
          },
          required: ['title', 'body'],
        },
      },
      (args) => {
        const r = writeEntry(api, {
          title: (args && args.title) || '',
          tags: (args && args.tags) || '',
          keywords: (args && args.keywords) || '',
          brief: (args && args.brief) || '',
          body: (args && args.body) || '',
          source: 'manual',
          id: (args && args.id) || '',
        });
        cache.at = 0;
        syncState(true);
        if (!r.ok) return t('没记下：{m}', { m: r.error });
        const kw = (r.keywords || []).length ? t('\n关键词：{k}', { k: r.keywords.join('、') }) : '';
        return t('{verb}：{t}\n分类：{tg}{kw}\n文件：{rel}\n这一类下现在一共 {n} 条。', {
          verb: r.isNew === false ? t('已更新') : t('已记入'),
          t: r.title,
          tg: (r.tags || []).map(tagLabel).join('、') || t('（无）'),
          kw,
          rel: r.rel,
          n: entries().filter((e) => (e.tags || []).some((x) => String(r.tags[0]).toLowerCase() === String(x).toLowerCase())).length,
        });
      },
    );

    /**
     * 删条目 —— 整理知识库时缺的就是这一把。
     *
     * 为什么要有：合并同类项 / 剔掉被推翻的结论时，**只能靠人手去删文件**的话，
     * 模型就只剩"再记一条新的"，重复条目越攒越多。删必须跟记一样是正式工具，
     * 而且要一次能删一批（合并常常是十几条并一条）。
     */
    api.addTool(
      {
        name: 'kb_remove',
        level: 'write',
        description:
          t('**删掉**知识库里的若干条（先 kb_map / kb_read 看清是哪些，再动手）。')
          + t('整理时用：合并同类项之后把被并掉的那些删掉、剔掉已被推翻的结论、删重复条目。')
          + t('id 或 ids 给 id（kb_map 括号里那个）或完整标题；两个都认。删前会先把命中清单回给你 —— 传 dryRun 就只回清单不删。')
          + t('**删是不可逆的**（没有回收站）：合并时先把新条 kb_add 好，再回来删旧的。'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: t('要删的那一条（id 或标题）') },
            ids: {
              type: 'array',
              items: { type: 'string' },
              description: t('一次删一批（合并之后通常要删好几条）'),
            },
            dryRun: { type: 'boolean', description: t('只列出会删哪些，不真删') },
          },
        },
      },
      (args) => {
        const raw = [
          ...(Array.isArray(args && args.ids) ? args.ids : String((args && args.ids) || '').split(/[\r\n]+/)),
          (args && args.id) || '',
        ].map((x) => String(x || '').trim()).filter(Boolean);
        if (!raw.length) return t('要说删哪一条：id 或 ids（先用 kb_map 看目录）。');
        const dry = !!(args && args.dryRun);
        const gone = [];
        const miss = [];
        const seen = new Set();
        for (const key of raw) {
          cache.at = 0; // 每删一条都要重新扫：否则下一轮还在拿删之前的目录
          const hit = pickEntry(entries(), key);
          if (!hit) { miss.push(key); continue; }
          if (seen.has(hit.id)) continue;
          seen.add(hit.id);
          if (dry) { gone.push(`· ${hit.title}（${hit.dir ? `${hit.dir}/` : ''}${hit.id}）`); continue; }
          const r = removeEntry(api, hit.id);
          if (r.ok) gone.push(`· ${hit.title}（${r.dir ? `${r.dir}/` : ''}${r.id}）`);
          else miss.push(`${key}（${r.error}）`);
        }
        cache.at = 0;
        syncState(true);
        const head = dry
          ? t('将删掉 {n} 条（dryRun，什么都没动）：', { n: gone.length })
          : t('删掉 {n} 条：', { n: gone.length });
        const tail = miss.length ? t('\n\n没找到 / 没删成 {n} 条：{l}', { n: miss.length, l: miss.join('；') }) : '';
        return clip([head, ...gone].join('\n') + tail, MAX_TOOL_TEXT);
      },
    );

    api.addTool(
      {
        name: 'kb_category',
        level: 'write',
        description:
          t('**显式新增/删除一个分类**。分类默认九类：ComfyUI / Ensoul / 三维建模 / 图像生成 / 视频生成 / '
            + '文本处理 / 游戏开发 / 代码编写 / Git管理。这九类概括不了新的方向时（比如开始做音乐 → 加「音频处理」）'
            + '就调这里加一个 —— 这是**唯一**让分类增长的方式。')
          + t('不要为了"这条更精确"就新建分类：分类是给人一眼挑的，越少越好；具体的东西写进 keywords。')
          + t('action="remove" 只是把它从分类表里摘掉，条目上的那个词会退回 keywords，正文不受影响。'),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['add', 'remove', 'list'], description: t('add 新增 / remove 删除 / list 只看现有分类') },
            key: { type: 'string', description: t('分类的 key（短、英文小写或中文都行，例：audio）') },
            label: { type: 'string', description: t('显示名（例：音频处理；不写就用 key）') },
            hint: { type: 'string', description: t('一句话说明这一类收什么（例：音乐、配音、音频处理）') },
          },
          required: ['action'],
        },
      },
      (args) => {
        const action = String((args && args.action) || 'list');
        if (action === 'list') {
          return t('现在的分类（{n} 个）：\n', { n: allTagDefs().length })
            + allTagDefs().map((s) => `· ${s.label}（${s.key}）${s.hint ? ` —— ${s.hint}` : ''}`).join('\n');
        }
        const key = tagKey((args && args.key) || '');
        if (!key) return t('要给 key（这个分类的短名，例：audio / 音频处理）。');
        if (action === 'add') {
          if (tagLookup(key)) return t('已经有这个分类了：{k}（不用重复加）', { k: tagLookup(key).label });
          const item = {
            key: key.slice(0, 24),
            label: String((args && args.label) || key).trim().slice(0, 24) || key,
            hint: String((args && args.hint) || '').slice(0, 120),
          };
          state.extraTags = [...(state.extraTags || []), item].slice(0, 40);
          applyExtraTags();
          cache.at = 0;
          syncState(true);
          appendLog(api, `新增分类 ${item.key}（${item.label}）`);
          return t('已新增分类「{l}」（{k}）。现在一共 {n} 个：{all}\n'
            + '接下来 kb_add 的 tags 里就能写它了。', {
            l: item.label,
            k: item.key,
            n: allTagDefs().length,
            all: allTagDefs().map((s) => s.label).join(' / '),
          });
        }
        if (action === 'remove') {
          const def = tagLookup(key);
          if (!def) return t('没有这个分类：{k}', { k: key });
          if (SEED_KEYS.includes(String(def.key).toLowerCase())) {
            return t('「{l}」是九个基础分类之一，不能删（要换方向就新增一个，别删这个）。', { l: def.label });
          }
          state.extraTags = (state.extraTags || []).filter((x) => String(x.key).toLowerCase() !== String(def.key).toLowerCase());
          applyExtraTags();
          // 条目上还写着它的，摘下来挪进 keywords（否则文件里留着一个死分类）
          detachTagFromEntries(api, def.key);
          cache.at = 0;
          syncState(true);
          appendLog(api, `删掉分类 ${def.key}`);
          return t('已删掉分类「{l}」。挂着它的条目已经把那个词退回 keywords，正文一个字没动。', { l: def.label });
        }
        return t('action 只能是 add / remove / list。');
      },
    );

    api.addTool(
      {
        name: 'kb_import',
        level: 'write',
        description:
          t('将工作区中的文本文件导入知识库，并保存指定标签。'),
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: t('工作区里的相对路径') },
            title: { type: 'string', description: t('条目名（不写就从文件名推一个）') },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: t('挂哪些标签（例：["comfyui","image"]；不写默认 text）'),
            },
          },
            required: ['path'],
        },
      },
      async (args, ctx) => {
        const r = await importInto(api, {
          path: args && args.path,
          title: args && args.title,
          tags: args && args.tags,
        });
        cache.at = 0;
        syncState(true);
        if (!r.ok) return t('没导进来：{m}', { m: r.error });
        return t('已导入「{t}」（{n} 字），标签：{tg}\n文件：{rel}', {
          t: r.title,
          n: entries().find((e) => e.id === r.id)?.bytes || 0,
          tg: (r.tags || []).map(tagLabel).join('、') || t('（无）'),
          rel: r.rel,
        }) + (ctx && ctx.panelId ? '' : '');
      },
    );

    // ── 每轮那一句：告诉它有这个目录，不发正文 ────────────────────────────
    /**
     * 只报"有这个东西、几个标签、共几条、怎么用"，正文一个字不发。
     * 理由：知识库是**工作区级的一份**（换工作区换一本），跟 AGENTS.md 同级 ——
     * 不是某块面板的私产，所以没写 scope；正文每轮进提示就是替同一段字付全价。
     */
    api.addPrompt((ctx) => {
      const pid = String((ctx && ctx.panelId) || ''); // 只为"这块面板所在的工作区"确认一句，不按它分槽
      if (!pid) return '';
      const list = entries();
      const pool = tagsNow();
      const parts = pool.map((tg) => `${tg.label}(${tg.count})`).join(' / ');
      return [
        t('【知识库】这个工作区有一本知识库（{dir}）：{n} 条，分类 {c} 个（基础九类 + 按需新增）：{p}。', {
          dir: DIR,
          n: list.length,
          c: pool.length,
          p: parts || t('（还没有分类）'),
        }),
        t('查的时候**两步**：先 kb_map() 看分类，再 kb_map({tags:[…]}) 按分类取标题（命中分类多的排前面），最后 kb_read({id}) 取正文。'),
        t('记的时候 kb_add({title, body, tags:[…], keywords:[…], brief})：一条可以挂多个分类；具体的东西（模型名、报错串）写 keywords，不进分类。排障类按 现象 → 怎么查 → 根因 → 对策 写。外部资料用 kb_import。'),
        t('**brief 一定要写**：一行说清这条讲什么、结论是哪句（目录里显示的就是它）。省了它就从正文第一句取，而排障类第一句永远是「## 现象」，目录里一整排「现象 / 结论」根本认不出是哪条。'),
        t('整理（合并同类项 / 剔掉被推翻的结论）用 kb_remove({ids:[…]})，先 dryRun 看一眼要删哪些；**先 kb_add 好新条再删旧的**，删是没有回收站的。'),
        t('现有分类概括不了新方向时，用 kb_category 显式加一个（例：开始做音乐就加 audio / 音频处理）；**别为了精确就新建分类**，也别让正文里的词自动变成分类。'),
        t('kb_read 读长条目是**分窗口**的：返回里写明下一段 offset，接着取就能读到全文 —— 第一次只给一段不代表内容不全。'),
        t('只记验证过的，别写猜测，也别把已经写在 AGENTS.md 的规矩抄一遍。'),
      ].join('\n');
    });

    api.log(t('知识库就绪（{dir}）', { dir: DIR }));
  },

  dispose() {
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = null;
  },
};
