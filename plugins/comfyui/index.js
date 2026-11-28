/** Connect to ComfyUI, run API workflows and display workspace outputs. */
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

const DEFAULT_URL = 'http://127.0.0.1:8188';
const PROMPT_PH = '{{prompt}}';
const SEED_PH = '{{seed}}';
const IMAGE_PH = '{{image}}';
/** 兼容早期单百分号占位符格式 */
const LEGACY = { prompt: '%prompt%', seed: '%seed%', image: '%image%' };
const WORKFLOW_DIR = '.ensoul/comfyui/workflows';
const CARD_DIR = '.ensoul/comfyui/cards';
const CHARACTER_FILE = `${CARD_DIR}/characters.json`;
const STYLE_FILE = `${CARD_DIR}/styles.json`;
const CARD_MAX_BYTES = 4 * 1024 * 1024;
const STARTER_NAME = 't2i-default.json';
const STARTER_CHECKPOINT = 'YOUR_CHECKPOINT.safetensors';

const REQ_MS = 20_000;
const POLL_MS = 1_000;
const JSON_LIMIT = 8 * 1024 * 1024;
const IMAGE_LIMIT = 64 * 1024 * 1024;
const CLIP = 3_000;
const MAX_NAMES = 200;

let disposeLifecycle = null;

/**
 * 眼下真在跑的出图（key 的集合）。
 *
 * 用来把**僵尸行**扫掉：界面上的进度行活在核心的 liveTasks 里（每块面板一份、整块共用），
 * 只有"自己收自己"这一条退路。一旦某次出图从没走到 runDraw 的 finally（插件在跑的中途
 * 被改过、进程被打断），它那一行就永远留在那儿 —— 后面几轮的 row 只能排在它下面，
 * 用户看到的是「一串不动的 + 一个在动的」，跟"不显示进度了"一样。
 * 有这个集合，新一轮开场就能凭"没人认领"把那些行判成僵尸直接收掉。
 */
const activeKeys = new Set();


const PARAMS = {
  preview: {
    label: t('过程中推预览图'),
    type: 'bool',
    default: true,
    hint: t('出图时让 ComfyUI 把每一步的草稿也推过来 —— 对话里就能边生成边看（默认的 latent2rgb 几乎不费性能）。')
      + t('关掉只留进度条'),
  },
  url: {
    label: t('ComfyUI 地址'),
    type: 'text',
    default: DEFAULT_URL,
    hint: t('命令行版默认 8188，ComfyUI Desktop 默认 8000；在别的机器上就写 192.168.x.x:8000'),
  },
  timeout: {
    label: t('出图等待上限（秒）'),
    type: 'number',
    default: 300,
    min: 10,
    max: 3600,
    hint: t('超过就放弃等待，不再占着这一轮对话'),
  },
  out: {
    label: t('出图保存目录'),
    type: 'text',
    default: 'comfyui/out',
    hint: t('相对工作区。想直接在文件面板里看见图，就改成 pics 这类普通目录'),
  },
  see: {
    label: t('出图后自己看一眼（长边像素）'),
    type: 'number',
    default: 768,
    min: 0,
    max: 1536,
    hint: t('出完图把成品按长边缩到这么大，附回给模型看一眼 —— 好不好由它自己判断，差就重画。')
      + t('0 = 不看。768 那一档约 600 token，**而且只在出图那一轮占，不留在历史里**；')
      + t('模型不支持看图就填 0（不然接口会报错）。'),
  },
};

/** 想看哪些模型就从哪个节点上问 —— ComfyUI 把候选列表挂在节点的输入定义里 */
const NODES = {
  checkpoint: 'CheckpointLoaderSimple',
  lora: 'LoraLoader',
  vae: 'VAELoader',
  controlnet: 'ControlNetLoader',
  upscale: 'UpscaleModelLoader',
  clip: 'CLIPLoader',
  unet: 'UNETLoader',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

function clip(s, n) {
  const txt = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return txt.length > (n || CLIP) ? `${txt.slice(0, n || CLIP)}…` : txt;
}

/** 用户可能只写 127.0.0.1:8188，也可能带尾斜杠 / 已经带 http */
function origin(raw) {
  const s = String(raw || '').trim() || DEFAULT_URL;
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const url = new URL(withScheme);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !/[?#]/.test(url.href)) {
      return url.href.replace(/\/+$/, '');
    }
  } catch {
    /* Invalid addresses get the same settings error. */
  }
  throw new Error(t('ComfyUI 地址无效。请输入不含登录信息、查询参数或锚点的 HTTP 或 HTTPS 地址。'));
}

function seedOf(v) {
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.floor(n) % 0x1_0000_0000;
  return Math.floor(Math.random() * 0x1_0000_0000);
}

/** 工具给的路径必须夹在工作区里 —— 不然模型一句话就能读到工作区外的文件 */
function inside(root, rel) {
  const abs = path.resolve(root, String(rel || ''));
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error(`这个路径跑到工作区外面去了：${rel}`);
  }
  return abs;
}

function workspaceImage(root, imagePath) {
  const abs = inside(root, imagePath);
  if (!fs.existsSync(abs)) throw new Error(`找不到这张图：${imagePath}`);
  return inside(fs.realpathSync(root), fs.realpathSync(abs));
}

function rel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

/**
 * 把 t() 取回来的句子里那些 ${...} 填掉。
 *
 * 为什么需要它：t() 只认 {n} 那种占位（见 src/shared/i18n.ts），而插件里有几句
 * 早年被写成单引号字符串 —— t('工作流：${label}\n') 里的 ${label} 根本不会插值，
 * 模型收到的就是字面的「工作流：${label}」。英文词典照抄了同一份文本，两种语言都错。
 */
function fill(text, values) {
  let out = String(text == null ? '' : text);
  for (const k of Object.keys(values || {})) out = out.split('${' + k + '}').join(String(values[k]));
  return out;
}

/** 一个带超时的请求。连接不上会抛 TypeError，调用处统一翻译成人话 */
async function http(url, init) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQ_MS);
  try {
    // fetch 的 abort 并不总落地（连接半死、TLS 卡住时它可能连 signal 都不看一眼），
    // 于是这个 await 永不返回 —— 出图进度行就冻在「正在提交…」上，秒数一路涨到上千。
    // 自己数一条表兜底：到点就自己抛，不指望对面配合。
    return await Promise.race([
      fetch(url, { ...(init || {}), signal: ctrl.signal, redirect: 'error' }),
      new Promise((_, reject) => {
        const hard = setTimeout(
          () => reject(new Error(`请求超时（${Math.round(REQ_MS / 1000)} 秒无响应）`)),
          REQ_MS + 5_000,
        );
        if (hard.unref) hard.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function body(res, limit) {
  const buf = Buffer.from(await Promise.race([
    // 头拿到了、身子永远读不完（连接半死）同样会把调用方吊死 —— 一样数表兜底
    res.arrayBuffer(),
    new Promise((_, reject) => {
      const hard = setTimeout(() => reject(new Error('请求超时（响应体没读完）')), REQ_MS + 5_000);
      if (hard.unref) hard.unref();
    }),
  ]));
  if (buf.length > limit) throw new Error(`响应太大（${Math.round(buf.length / 1024 / 1024)} MB），不读了`);
  return buf;
}

async function askJson(url, init, what) {
  const res = await http(url, init);
  const text = (await body(res, JSON_LIMIT)).toString('utf8');
  if (!res.ok) throw new Error(`ComfyUI ${what} 报 ${res.status}：${clip(text)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`ComfyUI ${what} 返回的不是 JSON：${clip(text)}`);
  }
}

function friendly(e, originUrl, hint) {
  const msg = String((e && e.message) || e || '');
  const cause = String((e && e.cause && (e.cause.code || e.cause.message)) || '');
  const netFail = e instanceof TypeError
    && (/fetch failed|failed to fetch|network|socket|ECONN|ENOTFOUND|ETIMEDOUT/i.test(msg + ' ' + cause));
  if (netFail || (e && e.name === 'AbortError')) {
    return `连不上 ${originUrl} —— 确认 ComfyUI 开着、地址对、防火墙没挡。`
      + t('端口别写错：命令行版默认 8188，ComfyUI Desktop 默认 8000。')
      + `${hint || ''}`;
  }
  return `没成：${(e && e.message) || e}`;
}

/** 只问一句"在不在"：通就是 true，连不上、超时、报错都当没在 */
async function alive(target) {
  try {
    const res = await http(`${target}/system_stats`);
    return res.ok;
  } catch {
    return false;
  }
}

// ─────────────────────────── 工作流 ───────────────────────────

function parseWorkflow(text, what) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('工作流是空的');
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${what} 不是合法 JSON`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
    throw new Error(`${what} 得是 API 格式的 JSON 对象（ComfyUI 里「工作流 → 导出（API）」那种）`);
  }
  return value;
}

function isRecord(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const cardText = value => typeof value === 'string' ? value.trim() : '';
const cardKey = value => cardText(value).toLowerCase();

function readCardLibrary(api, file) {
  const invalid = () => new Error(t('卡片清单格式无效，请检查文件后重新加载。'));
  try {
    const abs = api.dataPath(file);
    const info = fs.lstatSync(abs);
    if (!info.isFile() || info.size > CARD_MAX_BYTES) throw invalid();
    const bytes = fs.readFileSync(abs);
    if (bytes.length > CARD_MAX_BYTES) throw invalid();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let doc;
    try { doc = JSON.parse(text); } catch { throw invalid(); }
    if (!isRecord(doc) || !Array.isArray(doc.cards) || doc.cards.some(card => !isRecord(card))) throw invalid();
    return {
      doc, hash: crypto.createHash('sha256').update(bytes).digest('hex'),
      eol: text.match(/\r\n|[\r\n]/)?.[0] || '\n',
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return { doc: { cards: [] }, hash: 'missing', eol: '\n' };
  }
}

function findCard(cards, name, field) {
  const key = cardKey(name);
  if (!key) return;
  const id = cards.find(card => cardKey(card.id) === key);
  if (id) return id;
  const matches = cards.filter(card => cardKey(card[field]) === key
    || (field === 'name' && Array.isArray(card.aliases) && card.aliases.some(alias => cardKey(alias) === key)));
  if (matches.length > 1) throw new Error(t('有多张卡片叫「{name}」，请使用卡片 ID。', { name }));
  return matches[0];
}

function manageCharacterCards(api, args) {
  const { doc, hash, eol } = readCardLibrary(api, CHARACTER_FILE);
  const action = args?.action || 'list';
  if (action === 'list') {
    return doc.cards.length ? doc.cards.map(card => `${card.name} [${card.id}]${card.aliases?.length && Array.isArray(card.aliases) ? ' · ' + card.aliases.join(' / ') : ''}`).join('\n')
      : t('还没有角色卡。可以在画廊的角色卡页新建。');
  }
  const name = cardText(args?.name);
  const hit = findCard(doc.cards, name || args?.card?.name, 'name');
  if (action === 'get' || action === 'delete') {
    if (!hit) return t('找不到角色卡「{name}」。', { name });
    if (action === 'get') {
      const label = cardKey(args?.label);
      if (!label) return JSON.stringify(hit, null, 2);
      const asset = (Array.isArray(hit.assets) ? hit.assets : []).find(item => cardKey(item?.id) === label || cardKey(item?.label) === label);
      return asset ? JSON.stringify(asset, null, 2) : t('找不到该资料块。');
    }
    doc.cards = doc.cards.filter(card => card !== hit);
  } else if (action === 'save') {
    const raw = args?.card;
    if (!isRecord(raw)) throw new Error(t('card 得给一个角色卡对象。'));
    const title = cardText(raw.name) || name;
    if (!title) throw new Error(t('请填写角色名。'));
    if (doc.cards.some(card => card !== hit && cardKey(card.name) === cardKey(title))) throw new Error(t('已有同名角色卡。'));
    const assets = raw.assets ?? hit?.assets ?? [];
    if (!Array.isArray(assets) || assets.some(asset => !isRecord(asset) || !cardText(asset.kind))) {
      throw new Error(t('每个角色资料块都需要 kind。'));
    }
    const aliases = raw.aliases ?? hit?.aliases ?? [];
    if (!Array.isArray(aliases)) throw new Error(t('aliases 得是一组别名。'));
    const updated = {
      ...hit, ...raw, id: hit?.id || crypto.randomUUID(), name: title, at: Date.now(),
      aliases: [...new Set(aliases.map(cardText).filter(Boolean))],
      assets: assets.map(asset => ({
        ...asset, id: cardText(asset.id) || crypto.randomUUID(), kind: cardKey(asset.kind),
        label: cardText(asset.label) || cardText(asset.path) || cardText(asset.name) || cardText(asset.kind),
      })),
    };
    doc.cards = hit ? doc.cards.map(card => card === hit ? updated : card) : [updated, ...doc.cards];
  } else {
    return t('请选择 list、get、save 或 delete。');
  }
  const text = JSON.stringify(doc, null, 2).replace(/\n/g, eol);
  if (Buffer.byteLength(text) > CARD_MAX_BYTES) throw new Error(t('卡片清单超出大小上限。'));
  api.files.writeBatch([{ path: CHARACTER_FILE, expected: hash, text }]);
  return action === 'delete' ? t('已删除角色卡：{name}', { name: hit.name })
    : t('已保存角色卡：{name}', { name: cardText(args?.card?.name) || name });
}

function characterAssets(api, picks) {
  const loras = [];
  const refs = [];
  const images = [];
  if (!Array.isArray(picks) || !picks.length) return { loras, refs };
  const { doc } = readCardLibrary(api, CHARACTER_FILE);
  for (const pick of picks) {
    const [name, ...modifiers] = cardText(pick).split('|');
    const card = findCard(doc.cards, name, 'name');
    if (!card) throw new Error(t('找不到角色卡「{name}」。', { name }));
    const options = new Map(modifiers.map(option => {
      const [key, ...value] = option.split(':');
      return [cardKey(key), value.join(':').split(/[,，、]/).map(cardText).filter(Boolean)];
    }));
    const chosen = (options.get('use') || []).map(cardKey);
    const override = options.get('refs') || [];
    refs.push(...override);
    for (const asset of Array.isArray(card.assets) ? card.assets.filter(isRecord) : []) {
      if (chosen.length && !chosen.includes(cardKey(asset.label)) && !chosen.includes(cardKey(asset.id))) continue;
      const kind = cardKey(asset.kind);
      const name = cardText(asset.name);
      const file = cardText(asset.path);
      if (kind === 'lora' && name) loras.push({ name, strength: Number(asset.strength) });
      if (!override.length && file && ['ref', 'reference', 'ref-image'].includes(kind)) refs.push(file);
      if (!override.length && file && kind === 'image') images.push(file);
    }
  }
  return { loras, refs: !refs.length && picks.length === 1 ? images : refs };
}

function applyCharacterAssets(workflow, { loras, refs }, image) {
  const uses = [];
  const skipped = [];
  if (loras.length) {
    const nodes = Object.entries(workflow).filter(([, node]) => isRecord(node?.inputs));
    const isLora = node => /^LoraLoader/.test(node?.class_type || '');
    const fromModel = input => Array.isArray(input) && input[1] === 0 ? String(input[0]) : '';
    const chain = id => {
      const known = new Set();
      while (Object.hasOwn(workflow, id) && !known.has(id)) {
        known.add(id);
        const node = workflow[id];
        if (/^(CheckpointLoaderSimple|CheckpointLoader|UNETLoader)$/.test(node?.class_type || '')) return known;
        if (!isLora(node)) break;
        id = fromModel(node.inputs?.model);
      }
    };
    const byTail = new Map();
    for (const [id, node] of nodes) {
      const tail = fromModel(node.inputs.model);
      if (isLora(node) || !tail || !chain(tail)) continue;
      if (!byTail.has(tail)) byTail.set(tail, []);
      byTail.get(tail).push(id);
    }
    if (byTail.size !== 1) throw new Error(t('角色 LoRA 需要工作流有一条明确的模型链。'));
    let [tail, consumers] = byTail.entries().next().value;
    const names = new Set([...chain(tail)].map(id => cardKey(workflow[id]?.inputs?.lora_name)).filter(Boolean));
    let nextId = 1;
    for (const { name, strength } of loras) {
      const key = cardKey(name);
      if (names.has(key)) { skipped.push(name); continue; }
      while (Object.hasOwn(workflow, nextId)) nextId++;
      const id = String(nextId++);
      workflow[id] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: [tail, 0], lora_name: name, strength_model: Number.isFinite(strength) ? strength : 1 },
      };
      names.add(key);
      uses.push(name);
      tail = id;
    }
    for (const id of consumers) workflow[id].inputs.model = [tail, 0];
  }
  const hasImageSlot = Object.values(workflow).some(node => [IMAGE_PH, LEGACY.image].includes(node?.inputs?.image));
  if (!image && refs.length && !hasImageSlot && !loras.length) {
    throw new Error(t('这份工作流没有 {slot}，无法使用角色卡里的参考图。', { slot: IMAGE_PH }));
  }
  const notes = [];
  if (uses.length) notes.push(t('角色 LoRA：{names}', { names: uses.join('、') }));
  if (skipped.length) notes.push(t('已复用工作流中的 LoRA：{names}', { names: skipped.join('、') }));
  if (!image && refs.length && !hasImageSlot) notes.push(t('当前工作流没有图片入口，已使用角色 LoRA。'));
  return { image: image || (hasImageSlot ? refs[0] : '') || '', notes };
}

function styleOverrides(workflow, style, set) {
  const params = style?.params;
  if (!isRecord(params)) return { overrides: set, skipped: [] };
  const overrides = { ...set };
  const skipped = [];
  const nodes = Object.entries(workflow);
  const assign = (label, pattern, fields) => {
    const candidates = nodes.filter(([, node]) => pattern.test(node?.class_type || '')
      && isRecord(node?.inputs) && Object.keys(fields).every(field => Object.hasOwn(node.inputs, field)));
    if (candidates.length !== 1) { skipped.push(label); return; }
    for (const [field, value] of Object.entries(fields)) {
      const key = `${candidates[0][0]}.inputs.${field}`;
      if (!Object.hasOwn(overrides, key)) overrides[key] = value;
    }
  };
  if (Number.isSafeInteger(params.steps) && params.steps > 0) assign(t('步数'), /^KSampler/, { steps: params.steps });
  if (Number.isFinite(params.cfg) && params.cfg >= 0) assign(t('CFG'), /^KSampler/, { cfg: params.cfg });
  const model = cardText(params.model);
  if (model) assign(t('模型'), /^CheckpointLoader(Simple)?$/, { ckpt_name: model });
  const size = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(cardText(params.size));
  if (size && Number(size[1]) > 0 && Number(size[2]) > 0) assign(t('尺寸'), /^Empty.*Latent/, { width: Number(size[1]), height: Number(size[2]) });
  return { overrides, skipped };
}

/**
 * 把提示词 / 种子 / 源图灌进工作流。
 * 参数替换规则：文本支持内嵌占位符；图片占位符严格匹配 inputs.image 字段，
 * 而且最多一处（那个字段只能放一个文件名）。
 */
function prepare(workflow, prompt, seed, image) {
  let hits = 0;
  let images = 0;

  const inject = (v) => {
    if (typeof v === 'string') {
      let s = v;
      if (s.includes(PROMPT_PH) || s.includes(LEGACY.prompt)) {
        hits += 1;
        s = s.split(PROMPT_PH).join(prompt).split(LEGACY.prompt).join(prompt);
      }
      if (s === SEED_PH || s === LEGACY.seed) return seed;
      if (s.includes(SEED_PH) || s.includes(LEGACY.seed)) {
        s = s.split(SEED_PH).join(String(seed)).split(LEGACY.seed).join(String(seed));
      }
      return s;
    }
    if (Array.isArray(v)) return v.map(inject);
    if (isRecord(v)) {
      const out = {};
      for (const [k, child] of Object.entries(v)) out[k] = inject(child);
      return out;
    }
    return v;
  };

  const out = {};
  for (const [id, value] of Object.entries(workflow)) {
    const node = isRecord(value) ? value : null;
    if (!node || !isRecord(node.inputs)) {
      out[id] = value;
      continue;
    }
    const inputs = inject(node.inputs);
    const bare = inputs.image === IMAGE_PH || inputs.image === LEGACY.image;
    if (bare) {
      images += 1;
      if (image !== undefined) inputs.image = image;
    }
    out[id] = { ...node, inputs };
  }

  if (hits === 0) throw new Error(`工作流里没有 ${PROMPT_PH} —— 至少要在某个文本输入里写上它，提示词才有地方进`);
  if (image === undefined) {
    if (images > 0) throw new Error(`工作流里有 ${IMAGE_PH}，得同时给 image 参数（一张工作区里的图片）才能跑`);
  } else if (images === 0) {
    throw new Error(`给了 image，但工作流里没有 ${IMAGE_PH} 那个输入 —— 图生图的工作流要在 LoadImage 的 image 字段写 ${IMAGE_PH}`);
  } else if (images > 1) {
    throw new Error(`工作流里有 ${images} 处 ${IMAGE_PH}，只能留一处`);
  }
  return out;
}

/**
 * 找负向词的文本节点 id —— 给 `comfyui_run` 的 `negative` 参数用。
 *
 * 独立的 negative 参数可以自动定位负向提示词节点，调用方无需传入节点 ID。
 *
 * 认法：采样器节点的 `inputs.negative` 指向谁就是谁；没有采样器就退到第二个
 * CLIPTextEncode（第一正第二负是通行约定）。都认不出就返回空串，调用方负责说清楚。
 */
function negativeTextNodeId(workflow) {
  for (const id of Object.keys(workflow || {})) {
    const n = workflow[id];
    if (!n || !/^KSampler/.test(String(n.class_type || ''))) continue;
    const ref = n.inputs && n.inputs.negative;
    if (!Array.isArray(ref)) continue;
    const node = workflow[String(ref[0])];
    if (node && node.inputs && typeof node.inputs.text === 'string') return String(ref[0]);
  }
  const encs = Object.keys(workflow || {}).filter(
    (id) => workflow[id] && /^CLIPTextEncode/.test(String(workflow[id].class_type || '')),
  );
  if (encs.length >= 2) return encs[1];
  if (encs.length === 1) return encs[0];
  return '';
}

/**
 * 增量覆盖：{ "节点id.inputs.字段": 新值 } —— 只动写到的那几处，其余原样。
 * 路径逐段往下走；哪一段对不上就报错（写错了却悄悄不生效，比报错难查得多）。
 * 数字段当数组下标用（LoRA 这类 6.inputs.loras.0.strength 就靠它）。
 * 在 prepare 之后应用：你显式给的值是最终裁决，盖过占位符替换的结果。
 * 只活在这一次提交里，不写回磁盘 —— 原工作流一个字节不动。
 */
function applySet(workflow, set) {
  if (set === undefined || set === null) return workflow;
  if (!isRecord(set)) throw new Error('set 得是个对象：{ "节点id.inputs.字段": 新值 }');
  const keys = Object.keys(set);
  if (!keys.length) return workflow;
  for (const key of keys) {
    const segs = String(key).split('.');
    if (segs.length < 2 || segs.some((s) => !s)) {
      throw new Error(`set 的键 "${key}" 写法不对 —— 至少两段：节点id.字段，例如 6.inputs.steps`);
    }
    let host = workflow;
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i];
      const at = Number(seg);
      if (isRecord(host)) {
        if (!Object.prototype.hasOwnProperty.call(host, seg)) {
          throw new Error(`set 的 "${key}" 走不到 ${segs.slice(0, i + 1).join('.')} —— 这一层只有：${Object.keys(host).join('、') || '（空）'}`);
        }
      } else if (Array.isArray(host)) {
        if (!Number.isInteger(at) || at < 0 || at >= host.length) {
          throw new Error(`set 的 "${key}"：${segs.slice(0, i).join('.')} 是数组（长度 ${host.length}），这一段要写数字下标`);
        }
      } else {
        throw new Error(`set 的 "${key}"：${segs.slice(0, i).join('.')} 是 ${typeof host}，走不下去了`);
      }
      host = host[seg];
    }
    const last = segs[segs.length - 1];
    const lastAt = Number(last);
    if (isRecord(host)) {
      // 末段也查存在性：字段名打错时**不许静默新增**，那正是最难查的一类错。
      if (!Object.prototype.hasOwnProperty.call(host, last)) {
        throw new Error(`set 的 "${key}"：这层没有 "${last}" —— 这一层有：${Object.keys(host).join('、') || '（空）'}`);
      }
      host[last] = set[key];
    } else if (Array.isArray(host)) {
      if (!Number.isInteger(lastAt) || lastAt < 0 || lastAt >= host.length) {
        throw new Error(`set 的 "${key}"：${segs.slice(0, -1).join('.')} 是数组（长度 ${host.length}），末段要写数字下标`);
      }
      host[lastAt] = set[key];
    } else {
      throw new Error(`set 的 "${key}"：${segs.slice(0, -1).join('.')} 是 ${typeof host}，没法往里写值`);
    }
  }
  return workflow;
}

/**
 * 最小 WebSocket 客户端 —— 只够读 ComfyUI 推过来的进度和预览帧。
 *
 * 为什么不直接用 WebSocket：插件跑在 Electron 的 Node 20 里，那里**没有**全局 WebSocket
 * （系统 node 22 有，Electron 33 的 node 20 实测是 undefined），而插件只能用它自带的模块、
 * 装不了 npm 包。所以握手和帧解析自己来，够用就行：文本帧、二进制帧、分片、ping，
 * 不协商任何扩展（于是没有压缩那一层要解）。
 *
 * 连不上、握手不是 101、或者 3 秒还没握上，都返回 null —— 调用方照常出图，
 * 只是这一块没有细进度可看。进度是锦上添花，不许它挡住出图。
 */
function wsOpen(target, clientId, onText, onBinary, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    let u;
    try {
      u = new URL(`${String(target).replace(/^http/, 'ws')}/ws`);
    } catch {
      return resolve(null);
    }
    u.searchParams.set('clientId', clientId);
    const secure = u.protocol === 'wss:';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const options = { host, port: Number(u.port || (secure ? 443 : 80)) };
    const sock = secure
      ? require('tls').connect({ ...options, ...(net.isIP(host) ? {} : { servername: host }) })
      : net.connect(options);
    let settled = false;
    let buf = Buffer.alloc(0);
    let handshaked = false;
    let frag = null;
    let fragOp = 0;

    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', giveUp);
      resolve(val);
    };
    const giveUp = () => {
      try {
        sock.destroy();
      } catch {
        /* 已经断了 */
      }
      done(null);
    };
    const timer = setTimeout(giveUp, 3_000);
    signal.addEventListener('abort', giveUp, { once: true });
    sock.setNoDelay(true);
    sock.on('error', giveUp);
    sock.on('close', () => done(null));
    sock.on(secure ? 'secureConnect' : 'connect', () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n`
        + `Host: ${u.host}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaked) {
        const at = buf.indexOf('\r\n\r\n');
        if (at < 0) return; // 头还没收全
        const head = buf.slice(0, at).toString('latin1');
        buf = buf.slice(at + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) return giveUp();
        handshaked = true;
        done(sock);
      }
      // 一帧一帧往下取；不够一帧就等下一次 data
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < off + 2) return;
          len = buf.readUInt16BE(off);
          off += 2;
        } else if (len === 127) {
          if (buf.length < off + 8) return;
          const big = buf.readBigUInt64BE(off);
          // 预览帧撑死几百 KB。比这大就是出错了 —— 别把内存交给对面
          if (big > BigInt(8 * 1024 * 1024)) return giveUp();
          len = Number(big);
          off += 8;
        }
        let mask = null;
        if (masked) {
          if (buf.length < off + 4) return;
          mask = buf.slice(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;
        let payload = buf.slice(off, off + len);
        buf = buf.slice(off + len);
        if (mask) {
          const copy = Buffer.from(payload);
          for (let i = 0; i < copy.length; i += 1) copy[i] ^= mask[i % 4];
          payload = copy;
        }

        if (op === 0x8) {
          try {
            sock.destroy();
          } catch {
            /* 已经断了 */
          }
          return;
        }
        if (op === 0x9) {
          // ping 得回 pong，不然对面会当我们死了（掩码位给上、键全 0 就行）
          try {
            sock.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0]));
          } catch {
            /* 写不进去就算了 */
          }
          continue;
        }
        if (op === 0xa) continue; // pong
        if (op === 0x1 || op === 0x2) {
          frag = payload;
          fragOp = op;
        } else if (op === 0x0 && frag) {
          frag = Buffer.concat([frag, payload]);
        } else {
          continue; // 不认识的东西（压缩帧之类）直接丢
        }
        if (!fin) continue; // 还有续帧
        const whole = frag;
        frag = null;
        try {
          if (fragOp === 0x1) onText(whole.toString('utf8'));
          else onBinary(whole);
        } catch {
          /* 一帧读不懂不该把整场进度搞没 */
        }
      }
    });
  });
}

/** 二进制预览帧里，图片本体从哪开始：找 PNG 签名，或者 JPEG 的 SOI */
function imageStart(buf) {
  const png = buf.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (png >= 0) return png;
  return buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
}

/** 第一个 output 类的图（预览图不算） */
function firstImage(outputs) {
  if (!isRecord(outputs)) return null;
  for (const node of Object.values(outputs)) {
    const list = isRecord(node) && Array.isArray(node.images) ? node.images : [];
    for (const item of list) {
      if (!isRecord(item) || typeof item.filename !== 'string' || !item.filename) continue;
      const img = {
        filename: item.filename,
        subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
        type: typeof item.type === 'string' ? item.type : 'output',
      };
      if (img.type === 'output') return img;
    }
  }
  return null;
}

module.exports = {
  params: PARAMS,
  name: 'comfyui',
  storage: { project: [CARD_DIR] },
  description: t('连 ComfyUI：看队列与模型、管命名工作流、拿提示词出图并把图存回工作区'),
  panel: {
    kind: 'comfyui',
    label: t('画廊'),
    title: t('画廊'),
    hint: t('浏览本地作品、管理角色卡与风格卡、查看和运行工作流'),
    body: 'messages',
  },

  /** 对外接口契约：状态/命令文件与「出图只能走 comfyui_run」这条硬规矩 —— plugin_spec 按需取 */
  protocol: {
    summary: 'ComfyUI 的接线层：连服务、看队列与模型、管命名工作流、按工作流出图。',
    state: '.ensoul/state/comfyui.json',
    cmd: '.ensoul/state/comfyui.cmd.json',
    fields: [
      'workflows：命名工作流清单（名字，以及它有没有 ${PROMPT_PH} 提示词入口）',
      'models：上次拉到的模型清单缓存',
      'at：这份状态的生成时刻',
    ],
    notes: [
      '出图只能走 comfyui_run 工具，别用命令行绕路',
      '工作流存在 .ensoul/comfyui/workflows/；改字段用 comfyui_run 的 set 做增量，别整份重传',
      '图的存在只认 comfyui_run 的成功返回 —— 没拿到返回就不许在回复里报路径或张数',
    ],
  },

  setup(api) {
    disposeLifecycle?.();
    const root = () => api.workspace;
    let active = true;
    const beats = new Map();
    const progress = new Set();
    const intervals = new Set();
    const timeouts = new Set();

    const repeat = (fn, ms) => {
      const timer = setInterval(() => { if (active) fn(); }, ms);
      timer.unref?.();
      intervals.add(timer);
    };
    const later = (fn, ms) => {
      const timer = setTimeout(() => {
        timeouts.delete(timer);
        if (active) fn();
      }, ms);
      timeouts.add(timer);
    };
    disposeLifecycle = () => {
      active = false;
      for (const timer of intervals) clearInterval(timer);
      for (const timer of timeouts) clearTimeout(timer);
      for (const release of progress) release();
      for (const timer of beats.values()) clearInterval(timer);
      intervals.clear();
      timeouts.clear();
      progress.clear();
      beats.clear();
    };
    const selectedUrl = () => origin(api.param('url'));
    const cfg = () => {
      const t = Number(api.param('timeout'));
      const e = Number(api.param('see'));
      return {
        // 要不要让 ComfyUI 推过程预览（默认开）—— 关掉就只有进度条，没有那张半成品
        preview: api.param('preview') !== false,
        timeout: Number.isFinite(t) && t >= 10 ? Math.min(3600, t) : PARAMS.timeout.default,
        // 出图后附给模型"看一眼"的长边像素（0 = 不看，见 seeFile）
        see: Number.isFinite(e) && e >= 0 ? Math.min(1536, Math.round(e)) : PARAMS.see.default,
        out: String(api.param('out') || PARAMS.out.default),
      };
    };

    const wfDir = () => api.dataPath(WORKFLOW_DIR);
    const wfFile = (name) => path.join(wfDir(), `${name}.json`);
    const wfLogicalPath = (name) => `${WORKFLOW_DIR}/${name}.json`;
    const outDir = () => inside(root(), cfg().out);

    function pickStyle(name) {
      if (!cardText(name)) return;
      const { doc } = readCardLibrary(api, STYLE_FILE);
      const style = findCard(doc.cards, name, 'title');
      if (!style) throw new Error(t('找不到风格卡「{name}」。', { name }));
      return style;
    }

    function drawCardOptions(workflow, args, style, set) {
      const assets = characterAssets(api, args?.characters);
      const { image, notes } = applyCharacterAssets(workflow, assets, cardText(args?.image));
      const negative = cardText(args?.negative ?? style?.negativePrompt);
      const { overrides, skipped } = styleOverrides(workflow, style, set);
      let effectiveSet = overrides;
      if (skipped.length) notes.push(t('当前工作流没有明确的风格参数入口：{names}。', { names: skipped.join('、') }));
      if (negative) {
        const id = negativeTextNodeId(workflow);
        if (!id) throw new Error(t('这份工作流里认不出负向文本节点，negative 没地方放；要改负向词请改用 set 指定节点 id。'));
        effectiveSet = { ...effectiveSet, [`${id}.inputs.text`]: negative };
      }
      return { image, notes, effectiveSet };
    }

    // Create the bundled example only with the initial workflow directory.
    // Later setup calls preserve edits, renames, and intentional deletion.
    try {
      const dir = wfDir();
      if (typeof __dirname === 'string' && !fs.existsSync(dir)) {
        const bundledStarter = path.resolve(__dirname, '../..', WORKFLOW_DIR, STARTER_NAME);
        if (fs.existsSync(bundledStarter) && fs.mkdirSync(dir, { recursive: true })) {
          try {
            fs.copyFileSync(bundledStarter, path.join(dir, STARTER_NAME), fs.constants.COPYFILE_EXCL);
          } catch (error) {
            // Let the next setup retry after a failed copy. Remove only an empty directory.
            try { fs.rmdirSync(dir); } catch { /* Another writer may have populated the directory. */ }
            throw error;
          }
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') api.log('[ComfyUI] 示例工作流复制失败：' + error.message);
    }

    /**
     * 对话里那一块"进行中"的容器（在干什么、跑到哪一步、过程预览图）——
     * 界面是核心画的，插件只说该显示什么（核心的 api.live，见 src/main/plugins.ts）。
     *
     * 三处都判空：没重启过的老核心里没有 api.live，而"界面没跟上"绝不该让出图失败。
     * 也不做节流：ComfyUI 的采样进度本来就一拍一条，多余的更新只是把同一个 key 覆盖掉。
     */
    // key 按"这一次出图"给：并行跑的几张各占一行、各推各的预览，
    // 谁先跑完只收自己那一行（共用一个 key 时，先跑完的会把别人的进度一起收掉）。
    const say = {
      /**
       * 写 / 更新进度行。**返回 false = 这一行已经作废**（核心那边这一轮已收场），
       * 调用方（render 那一头）收到就自己收线，别再往界面上贴。
       *
       * 为什么要把 runId 一起递上去：写这一行的是**本插件自己的定时器**（模块级的
       * 每 2 秒一次，而清它的是核心的 liveClear(panelId) —— 从前两边谁也不认
       * 谁：清完两秒又贴回来，秒数照它自己的起点一路涨到上千，看着就是个死进程赖着不走。
       * 核心凭 runId 认主，这一轮一收场就拒写，泵自己停。
       */
      show(ctx, patch, key) {
        const id = ctx && ctx.panelId;
        if (!active) return false;
        if (!id || !api.live || typeof api.live.show !== 'function') return true;
        try {
          const ok = api.live.show(id, {
            key: key || 'comfyui',
            label: t('ComfyUI 出图'),
            runId: ctx.runId,
            ...patch,
          });
          // 老核心（没有 runId 认主这一层）的 show 返回 undefined —— 按"放行"算，
          // 不能因为内核没跟上就把出图的进度行整片停掉。
          return ok === false ? false : true;
        } catch {
          /* 界面这一头出事不影响出图 */
          return true;
        }
      },
      hide(ctx, key) {
        const id = ctx && ctx.panelId;
        if (!id || !api.live || typeof api.live.hide !== 'function') return;
        try {
          api.live.hide(id, key || 'comfyui');
        } catch {
          /* 同上 */
        }
      },
      image(ctx, file) {
        const id = ctx && ctx.panelId;
        if (!id || !api.live || typeof api.live.image !== 'function') return;
        try {
          api.live.image(id, file);
        } catch {
          /* 同上 */
        }
      },
    };
    /**
     * 每条进度线的心跳定时器（key → timer）。
     *
     * 为什么放在 runWorkflow 外面：这条线可能从**任何一处抛出**结束 —— 提交失败、
     * 查结果时连接断了、等待上限到了、这一轮被停掉。每条退出路径都记得停心跳是很容易
     * 漏的（漏一条，界面上就多一条永远跳秒数的假进度）。放在这里，runDraw 的 finally
     * 一次全停，不管从哪儿走出去。
     */

    /** 收掉某一次出图的进度线：停心跳 + 让界面上的那一行消失 */
    const stopRow = (ctx, key) => {
      const t0 = beats.get(key);
      if (t0) {
        clearInterval(t0);
        beats.delete(key);
      }
      say.hide(ctx, key);
    };

    /** 预览根目录（每次开跑时整个扫一遍，清掉上几轮的残留帧和 see 小图） */
    const previewRoot = () => api.dataPath('.ensoul/comfyui/preview');
    /** 这一次跑的预览帧落在哪儿 —— 每次跑一个自己的子目录（最多留两张），
        并行跑几张就几个目录：互相不覆盖，谁跑完只扫自己那摊 */
    /**
     * 把没人认领的僵尸行从界面上扫掉。
     *
     * 界面上的进度行住在核心的 liveTasks 里（每块面板一份、整块共用），唯一的出路是
     * 每次出图自己收自己。这一条一旦没走到（插件在跑的中途被改过、进程被打断、
     * 外层超时把那一轮掐掉却没等到 finally），那行就永远留在那儿：后面几轮只能排在
     * 它下面，看着像进度不显示了。判据是 activeKeys —— 真在跑的都登记过，剩下就是僵尸。
     */
    const sweepZombies = (ctx) => {
      const id = ctx && ctx.panelId;
      if (!id || !api.live || typeof api.live.list !== 'function') return;
      let live = [];
      try {
        live = api.live.list(id) || [];
      } catch {
        return;
      }
      for (const task of live) {
        const k = task && task.key;
        if (!k || !String(k).startsWith('comfyui-')) continue;
        if (activeKeys.has(k) || beats.has(k)) continue;
        stopRow(ctx, k);
      }
    };

    const previewDir = (slot) => path.join(previewRoot(), slot || 'x');

    /**
     * 出图后"自己看一眼"：把成品按长边缩到 `see` 那么大、存成一张 jpg，交给核心附回给模型
     * （工具结果里写一行 `[[see: 路径]]`，核心那边是 chat-core 的 takeSeePaths）。
     *
     * 用 Electron 自带的 nativeImage —— 插件跑在主进程里（plugins.ts 用真的 require 加载），
     * 直接就能用，不必为这件事装图形库（这个项目一个图片处理依赖都没有）。
     *
     * 拿不到就**干脆不看**，绝不把原图塞回去：一张 1MB 的 PNG 转 base64 是几十万字符，
     * 那比不看糟糕得多 —— 这一点上核心和插件是同一条线。
     */
    function seeFile(src, edge, dir) {
      if (!(edge > 0)) return '';
      try {
        const { nativeImage } = require('electron');
        if (!nativeImage || typeof nativeImage.createFromPath !== 'function') return '';
        const img = nativeImage.createFromPath(src);
        if (img.isEmpty()) return '';
        const size = img.getSize();
        const long = Math.max(size.width || 0, size.height || 0);
        if (!long) return '';
        // 只给 width，Electron 自己按比例缩 —— 长边就是它
        const small = long > edge
          ? img.resize({ width: Math.max(1, Math.round((size.width * edge) / long)), quality: 'good' })
          : img;
        const buf = small.toJPEG(80);
        if (!buf || !buf.length) return '';
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `see-${Date.now().toString(36)}.jpg`);
        fs.writeFileSync(file, buf);
        return file;
      } catch {
        return '';
      }
    }

    function safeName(raw) {
      const s = String(raw || '').trim();
      if (!s) throw new Error('得给个工作流名字');
      if (!/^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .-]{0,59}$/.test(s)) {
        throw new Error('名字只能是中英文、数字、空格、点、下划线、短横线，最多 60 字');
      }
      return s;
    }

    function workflowFiles(dir) {
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.json')) : [];
    }

    function listWorkflows() {
      const dir = wfDir();
      return workflowFiles(dir)
        .map((f) => {
          const abs = path.join(dir, f);
          let note = '';
          try {
            const parsed = parseWorkflow(fs.readFileSync(abs, 'utf8'), f);
            const text = JSON.stringify(parsed);
            const hasPrompt = text.includes(PROMPT_PH) || text.includes(LEGACY.prompt);
            const hasImage = text.includes(IMAGE_PH) || text.includes(LEGACY.image);
            note = [hasPrompt ? t('文生图') : t('（没写 {p}）', { p: PROMPT_PH }), hasImage ? t('图生图') : ''].filter(Boolean).join(' / ');
          } catch {
            note = t('（这份 JSON 读不了）');
          }
          const st = fs.statSync(abs);
          return { name: f.replace(/\.json$/i, ''), note, size: st.size, at: st.mtimeMs };
        })
        .sort((a, b) => b.at - a.at);
    }

    /** 提交 → 等 → 取图。等待期间只轮询，不占别的资源 */
    async function runWorkflow(target, workflow, prompt, seed, imagePath, ctx, slot, key, set) {
      const needsCheckpoint = Object.entries(workflow).some(([id, node]) =>
        node?.class_type === 'CheckpointLoaderSimple'
        && node.inputs?.ckpt_name === STARTER_CHECKPOINT
        && (!set?.[`${id}.inputs.ckpt_name`] || set[`${id}.inputs.ckpt_name`] === STARTER_CHECKPOINT));
      if (needsCheckpoint) {
        throw new Error(t('示例工作流仍使用 {name}。请用 comfyui_models 查看已安装模型，再替换工作流的模型名。', { name: STARTER_CHECKPOINT }));
      }
      const imageFile = imagePath ? workspaceImage(root(), imagePath) : '';
      const clientId = `ensoul-${Math.random().toString(36).slice(2, 10)}`;

      // ── 进度：跟 ComfyUI 开一条 WS，它把采样进度和预览帧推过来 ──
      // 用**同一个 clientId** 连（提交时也带它），这样收到的是这次的活。
      // 连不上就算了（sock 为 null）：出图照跑，只是没有细进度可看。
      const startedAt = now();
      const progressController = new AbortController();
      let sock = null;
      let killer = null;
      let pct = null;
      let mine = null; // 这次的 prompt_id；提交之后才填上，没填上时不好挑消息
      let queued = 0; // 最近一次 status 说的「前面还有几个」；0 = 已经轮到它
      let stage = 'submit'; // submit → queue → node → sample
      let nodeId = '';
      let previewFile = '';
      let lastFrame = 0;
      let frames = 0;
      let stopped = false; // close() 之后这条进度线就该安静了（别让心跳把它救活）
      const elapsed = () => `${Math.max(1, Math.round((now() - startedAt) / 1000))} 秒`;

      /*
       * 进度那一行**按状态现算**，不是来一条消息拼一句。
       *
       * 为什么必须这样：ComfyUI 的 WS 只在「有事发生」时才推（换节点、采样到下一拍）。
       * 排队等 GPU 的那几分钟一条消息都没有，界面上那句「· 799 秒」就冻在原地 ——
       * 用户盯着一串不走的秒数，只会当它已经死了（实际队列在动、图也在出）。
       * 心跳每两秒重算一次，秒数一直在走；真跑完时这一行会被收掉，不会有人以为它卡住。
       */
      const render = () => {
        if (stopped || !active) return;
        // 这一轮已经被停掉（用户按停 / 外层超时掐断 / 面板关了）就不再往界面上贴。
        // 少了这一句：abort 之后那个轮询循环还会转到它自己下一步的开头才看信号，
        // 心跳照旧每 2 秒刷一次 —— 用户看到的是「已经停了，可秒数还在跳」。
        if (ctx && ctx.signal && ctx.signal.aborted) {
          close();
          return;
        }
        const e = elapsed();
        let text;
        // 按"信息量从高到低"挑一句：有采样百分比就报百分比，其次节点，再次排队位置
        if (pct !== null) text = t('采样中 {p}% · {e}', { p: pct, e });
        else if (nodeId) text = t('执行节点 {n} · {e}', { n: nodeId, e });
        else if (queued > 0) text = t('排队中，前面还有 {q} 个 · {e}', { q: queued, e });
        else if (stage === 'queue') text = t('轮到了，正在跑 · {e}', { e });
        else if (mine) text = t('已提交，等它开始… · {e}', { e });
        else text = t('正在提交… · {e}', { e });
        /*
         * 写不进去 = 这一行已经被核心除名（它所属的那一轮收场了：用户按停、外层掐断、
         * 进程这边早就 liveClear 过）。这时**自己收线**，别再每 2 秒贴一次。
         *
         * 这就是那个「死进程」的真身：如果收尾只靠
         * runDraw 的 finally —— abort 之后 Promise.race 直接落地，runWorkflow 成了孤儿，
         * 那个 finally 谁也不知道什么时候来。于是它一边被清、一边往回贴。
         */
        const ok = say.show(ctx, { ...(previewFile ? { preview: previewFile } : {}), percent: pct, note: text }, key);
        if (ok === false) close();
      };

      /** 心跳：只把「· N 秒」推着往前走，别的字段一概不动（say.show 是合并） */
      const startBeat = () => {
        if (stopped || !active || !ctx || beats.has(key)) return;
        const beat = setInterval(render, 2_000);
        if (beat.unref) beat.unref();
        beats.set(key, beat);
      };
      /** 只停自己的心跳（不碰界面上的那一行）—— 用在「图已经出好、马上要转正」那一处 */
      const stopBeat = () => {
        const beat = beats.get(key);
        if (beat) clearInterval(beat);
        beats.delete(key);
      };

      const onMsg = (text) => {
        if (stopped || !active) return;
        let m;
        try {
          m = JSON.parse(text);
        } catch {
          return;
        }
        const d = (m && m.data) || {};
        // 同一台机器上可能还有别人在出图：认准自己的 prompt_id，别播报别人的进度
        if (mine && d.prompt_id && d.prompt_id !== mine) return;
        if (m.type === 'progress' && Number(d.max) > 0) {
          pct = Math.round((Number(d.value) / Number(d.max)) * 100);
          stage = 'sample';
          render();
        } else if (m.type === 'executing' && d.node) {
          // 换节点了：上一次的采样百分比作废（不然会拿着旧进度冒充这一段的）
          stage = 'node';
          nodeId = String(d.node);
          pct = null;
          previewFile = '';
          render();
        } else if (m.type === 'status') {
          /*
           * 这里**不写 queued**：`exec_info.queue_remaining` 是整台机器还剩几单，
           * 不是「我前面还有几个」。拿它填那一行，报出来的数字是对的、含义是错的
           * （前面明明排着 3 张，它说 1）。真实位置由 pollQueue 按 prompt_id 数出来，
           * 那是唯一真源；这里只当一次「对面还活着」的信号，顺手把秒数推一下。
           */
          if (mine && stage === 'submit') stage = 'queue';
          render();
        } else if (m.type === 'executing' && d.node === null) {
          close(); // 这张跑完了，进度到此为止（结果还是由 HTTP 那头取）
        } else if (m.type === 'execution_error' || m.type === 'execution_interrupted') {
          close();
        }
      };

      const onFrame = (buf) => {
        // 预览帧：4 字节事件类型 + 4 字节图片类型 + 图片本体（有的版本还夹一段元数据）。
        // 不照版本号猜偏移 —— 直接在帧里找 PNG / JPEG 的头，从那儿往后就是图。
        if (stopped || !active || !ctx || now() - lastFrame < 400) return; // 4 fps 足够看出"在长"，再多是白推
        const at = imageStart(buf);
        if (at < 0) return; // 未编码的预览（RGBA 裸数据）不认，跳过
        lastFrame = now();
        frames += 1;
        try {
          fs.mkdirSync(previewDir(slot), { recursive: true });
          const file = path.join(previewDir(slot), `frame-${frames}${buf[at + 1] === 0x50 ? '.png' : '.jpg'}`);
          fs.writeFileSync(file, buf.slice(at));
          // 只留最近两帧：预览图高频刷新，避免无意义的磁盘堆积与资源泄漏。
          // 文件名一直往后走是必要的 —— 名字不变的话界面会拿缓存里的旧帧，看着像卡住了。
          const all = fs
            .readdirSync(previewDir(slot))
            .map((n) => ({ n, i: Number((n.match(/-(\d+)\./) || [])[1]) }))
            .filter((x) => Number.isFinite(x.i))
            .sort((a, b) => a.i - b.i);
          for (const old of all.slice(0, -2)) {
            try {
              fs.unlinkSync(path.join(previewDir(), old.n));
            } catch {
              /* 删不掉就留着 */
            }
          }
          previewFile = file;
          render(); // 文案和进度都由 render 现算，别在这儿另拼一句
        } catch {
          /* 预览是锦上添花，出错不碍事 */
        }
      };

      /**
       * 这条进度线收工。
       *
       * **心跳必须一起停**：只断 socket 不动定时器的话，那个每两秒跑一次的 render
       * 会把已经收掉的进度行重新贴回对话里 —— 界面上就是一条永远在跳秒数的假进度。
       * stopped 是最后一道闸：render 自己也知道该安静了。
       */
      function close() {
        stopped = true;
        progressController.abort();
        stopBeat();
        if (killer) { clearTimeout(killer); killer = null; }
        if (!sock) return;
        try {
          sock.destroy();
        } catch {
          /* 已经断了 */
        }
        sock = null;
      }

      // 热重载只撤掉本地进度订阅。已提交的作业仍会经 HTTP 等待并取回成品。
      const releaseProgress = () => {
        close();
        say.hide(ctx, key);
      };

      try {
        if (active) {
          progress.add(releaseProgress);
          sock = await wsOpen(target, clientId, onMsg, onFrame, progressController.signal);
          if (stopped) close();
        }
        if (sock) {
          // 它自己收自己的尾：等待上限过了还没动静就断开，别挂在那儿
          killer = setTimeout(close, (cfg().timeout + 15) * 1000);
          killer.unref?.();
        }
        // 容器先摆出来（render 会带上秒数），再开心跳 —— 之后哪怕对面一条消息都不推，
        // 那个「· N 秒」也一直在走，用户知道它还活着。
        render();
        startBeat();

        let uploaded;
        if (imageFile) {
          const buf = fs.readFileSync(imageFile);
          if (buf.length > IMAGE_LIMIT) throw new Error('这张图超过 64 MB 了，先压一下');
          const ext = (path.extname(imageFile) || '.png').toLowerCase();
          if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
            throw new Error(`ComfyUI 只收 PNG / JPEG / WebP，这张是 ${ext}`);
          }
          const form = new FormData();
          form.append('image', new Blob([buf]), `ensoul-${now().toString(36)}${ext}`);
          const res = await http(`${target}/upload/image`, {
            method: 'POST',
            headers: { accept: 'application/json' },
            body: form,
          });
          const text = (await body(res, JSON_LIMIT)).toString('utf8');
          if (!res.ok) throw new Error(`上传源图失败（${res.status}）：${clip(text)}`);
          const payload = JSON.parse(text);
          if (!payload || typeof payload.name !== 'string' || !payload.name) {
            throw new Error(`上传源图没回文件名：${clip(text)}`);
          }
          uploaded = payload.subfolder ? `${payload.subfolder}/${payload.name}` : payload.name;
        }

        // set 是在 prepare **之后**打的：你显式给的字段是最终裁决，会盖过占位符替换的结果。
        const prepared = applySet(prepare(workflow, prompt, seed, uploaded), set);
        const accepted = await askJson(
          `${target}/prompt`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              prompt: prepared,
              client_id: clientId,
              // 过程预览：**得在这一次请求里点**（extra_data.preview_method）。
              // ComfyUI 默认 none —— 不点它，采样过程中一帧草稿都不推，
              // 对话里就只剩一条进度条（见 latent_preview.py / execution.py 的 set_preview_method）。
              ...(cfg().preview && ctx ? { extra_data: { preview_method: 'auto' } } : {}),
            }),
          },
          t('提交工作流'),
        );
        const promptId = accepted && accepted.prompt_id;
        if (typeof promptId !== 'string' || !promptId) {
          throw new Error(`ComfyUI 没回 prompt_id：${clip(JSON.stringify(accepted))}`);
        }

        mine = promptId; // 从现在起，只认这个 id 的进度
        const deadline = now() + cfg().timeout * 1000;      /*
         * WS 没连上时的兜底：没它的话，这一行会一直停在「已提交，等它开始…」上。
         * 那一刻其实可能正在排队、也可能已经在采样 —— 用户看到的是一个不走字的死行。
         * 隔几拍问一次 /queue，把「前面还有几个 / 轮到了」照实报出来（顺手让秒数继续走）。
         */
        let lastPoll = 0;
        const pollQueue = async () => {
          if (stopped || !active || !ctx || now() - lastPoll < 5_000) return;
          lastPoll = now();
          try {
            const q = await askJson(`${target}/queue`, undefined, 'queue');
            const running = Array.isArray(q && q.queue_running) ? q.queue_running : [];
            const pending = Array.isArray(q && q.queue_pending) ? q.queue_pending : [];
            const isRunning = running.some((it) => Array.isArray(it) && it[1] === promptId);
            const ahead = pending.findIndex((it) => Array.isArray(it) && it[1] === promptId);
            if (isRunning) {
              if (stage === 'submit' || stage === 'queue') stage = 'node';
              queued = 0;
            } else if (ahead >= 0) {
              if (stage !== 'node' && stage !== 'sample') stage = 'queue';
              queued = ahead;
            }
            render();
          } catch {
            /* 问不到就按原来的接着等，心跳还在走 */
          }
        };
        for (;;) {
          /*
           * 这一轮被停掉（用户按停 / run_code 那边收摊）就**当场收线走人**。
           *
           * 以前这里不看信号：停了之后这个循环照样一秒一次地转到底（等待上限可以是
           * 半小时），心跳也照样往对话里贴秒数 —— 界面上就是一条永不结束的进度条。
           * 收线要在这里做，不能指望调用方：runDraw 的 catch 只管自己那一层。
           */
          if (ctx && ctx.signal && ctx.signal.aborted) {
            close();
            throw new Error('这一轮已停止');
          }
          const hist = await askJson(`${target}/history/${encodeURIComponent(promptId)}`, undefined, '查询结果');
          const entry = hist && hist[promptId];
          if (entry) {
            const st = isRecord(entry.status) ? entry.status : {};
            if (st.status_str === 'error') {
              throw new Error(`工作流跑挂了：${clip(JSON.stringify(st.messages || st))}`);
            }
            const img = firstImage(entry.outputs);
            if (img) {
              close(); // 图有了，进度这条线收掉
              // 顺手把**实际提交的那份工作流**里的负面提示词带回去：
              // 卡片要记"这张图怎么画出来的"，正负两半都得有。
              return { promptId, img, negative: promptOf(prepared).negative, params: summarizeParams(prepared), waited: cfg().timeout * 1000 - (deadline - now()) };
            }
            if (st.completed === true) {
              throw new Error('工作流跑完了，但没输出图片 —— 检查结尾有没有 SaveImage 这类保存节点');
            }
          }
          // 兜底那一路：WS 没连上、或者对面就是不推 status 时，靠它把排队位置报出来
          await pollQueue();
          if (now() > deadline) {
            close();
            throw new Error(
              t('等了 {s} 秒还没出图（prompt_id {p}，队列里可能还排着）。', { s: cfg().timeout, p: promptId })
              + t('可以让 comfyui_status 看看队列，或者去设置里把等待上限调大。'),
            );
          }
          await sleep(POLL_MS);
        }
      } finally {
        progress.delete(releaseProgress);
        close();
      }
    }

    api.addTool(
      {
        name: 'comfyui_status', kits: ['art'],
        description:
          t('看 ComfyUI 通不通：版本、显卡、队列里排了多少、正在跑哪张。')
          + 'action 还能顺手管理队列：interrupt 打断当前那张、clear 清空排队、cancel + prompt_id 撤掉某个排队任务。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'interrupt', 'clear', 'cancel'],
              description: t('status（默认）/ interrupt 打断 / clear 清空 / cancel 撤销指定任务'),
            },
            prompt_id: { type: 'string', description: 'action=cancel 时要撤的那个 prompt_id' },
          },
          required: [],
        },
        level: 'write',
      },
      async (args) => {
        let target;
        const action = String((args && args.action) || 'status');
        try {
          target = selectedUrl();
          if (action === 'interrupt') {
            const res = await http(`${target}/interrupt`, { method: 'POST' });
            if (!res.ok) throw new Error(`打断失败（${res.status}）：${clip((await body(res, 4096)).toString('utf8'))}`);
            return `已经让 ComfyUI 打断当前那张（${target}）。`;
          }
          if (action === 'clear') {
            const res = await http(`${target}/queue`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ clear: true }),
            });
            if (!res.ok) throw new Error(`清队列失败（${res.status}）`);
            return `已经清空 ${target} 的排队任务。`;
          }
          if (action === 'cancel') {
            const id = String((args && args.prompt_id) || '').trim();
            if (!id) return 'action=cancel 需要 prompt_id —— 先用 comfyui_status 看队列里那些 id。';
            const res = await http(`${target}/queue`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ delete: [id] }),
            });
            if (!res.ok) throw new Error(`撤单失败（${res.status}）`);
            return `撤掉了排队里的 ${id}。`;
          }

          const [stats, queue] = await Promise.all([
            askJson(`${target}/system_stats`, undefined, 'system_stats'),
            askJson(`${target}/queue`, undefined, 'queue'),
          ]);
          const sys = (stats && stats.system) || {};
          const devices = Array.isArray(stats && stats.devices) ? stats.devices : [];
          const running = Array.isArray(queue && queue.queue_running) ? queue.queue_running : [];
          const pending = Array.isArray(queue && queue.queue_pending) ? queue.queue_pending : [];
          const lines = [`ComfyUI ${target} 在跑。`];
          if (sys.comfyui_version) lines.push(`版本：${sys.comfyui_version}${sys.python_version ? `（Python ${sys.python_version}）` : ''}`);
          for (const d of devices) {
            lines.push(
              `${d.name || t('设备')}：显存 ${gb(d.vram_free)} / ${gb(d.vram_total)} 空闲${d.torch_vram_total ? `，torch 占用 ${gb(d.torch_vram_total)}` : ''}`,
            );
          }
          lines.push(`队列：正在跑 ${running.length} 个，排着 ${pending.length} 个`);
          for (const item of running.slice(0, 3)) lines.push(`  · 跑着 ${(item && item[1]) || '?'}`);
          for (const item of pending.slice(0, 5)) lines.push(`  · 排队 ${(item && item[1]) || '?'}`);
          return lines.join('\n');
        } catch (e) {
          return friendly(e, target);
        }
      },
    );

    api.addTool(
      {
        name: 'comfyui_models', kits: ['art'],
        description:
          t('列出 ComfyUI 服务器上装了哪些模型（checkpoint / lora / vae / controlnet / upscale / clip / unet）。')
          + t('写提示词或改工作流之前先看一眼，别用服务器上没有的模型名。'),
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['checkpoint', 'lora', 'vae', 'controlnet', 'upscale', 'clip', 'unet', 'all'],
              description: t('看哪一类（默认 checkpoint）；all = 都列一遍'),
            },
            filter: { type: 'string', description: '名字里含这个词的才列，例如 sd / flux / xl' },
          },
          required: [],
        },
        level: 'read',
      },
      async (args) => {
        let target;
        const kind = String((args && args.kind) || 'checkpoint');
        const kinds = kind === 'all' ? Object.keys(NODES) : [kind];
        const filter = String((args && args.filter) || '').trim().toLowerCase();
        try {
          target = selectedUrl();
          const blocks = [];
          for (const k of kinds) {
            const node = NODES[k];
            if (!node) return `不认识的 kind：${k}。可选：${Object.keys(NODES).join(' / ')} / all`;
            const info = await askJson(`${target}/object_info/${node}`, undefined, `object_info/${node}`);
            const req = info && info[node] && info[node].input && info[node].input.required;
            const field = req && Object.keys(req).find((f) => Array.isArray(req[f]) && Array.isArray(req[f][0]));
            const names = field ? req[field][0].map(String) : [];
            const shown = (filter ? names.filter((n) => n.toLowerCase().includes(filter)) : names).slice(0, MAX_NAMES);
            if (!shown.length) {
              blocks.push(`${k}（用 ${node} 问的）：${names.length ? `有 ${names.length} 个，但没有名字含「${filter}」的` : t('一个都没有')}`);
              continue;
            }
            blocks.push(`${k}（${shown.length}${names.length > shown.length ? ` / 共 ${names.length}` : ''} 个）：\n${shown.map((n) => `  · ${n}`).join('\n')}`);
          }
          return `${target}\n\n${blocks.join('\n\n')}`;
        } catch (e) {
          return friendly(e, target);
        }
      },
    );

    api.addTool(
      {
        name: 'comfyui_workflow', kits: ['art'],
        description:
          t('管命名工作流（存在应用资料目录 .ensoul/comfyui/workflows/，comfyui_run 就按名字找它们）。\n')
          + t('action=list 看有哪些；get 看某一份的 JSON；save 存一份（json 参数给 API 格式的 JSON 文本，')
          + t('在 ComfyUI 里用「工作流 → 导出（API）」拿到）；delete 删掉。'),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'get', 'save', 'delete'], description: t('默认 list') },
            name: { type: 'string', description: t('工作流名字（get / save / delete 必填）') },
            json: { type: 'string', description: t('action=save 时的 API 格式工作流 JSON 文本') },
          },
          required: ['action'],
        },
        level: 'write',
      },
      (args) => {
        const action = String((args && args.action) || 'list');
        try {
          if (action === 'list') {
            const all = listWorkflows();
            if (!all.length) {
              return `还没有工作流。要加一份：在 ComfyUI 里把工作流「导出（API）」，把那段 JSON 用 comfyui_workflow action=save 存进来（文本输入里记得写 ${PROMPT_PH}，那是提示词入口）。`;
            }
            return `工作区里有 ${all.length} 份工作流（新的在前）：\n${all
              .map((w) => `  · ${w.name} —— ${w.note}，${Math.round(w.size / 1024)} KB`)
              .join('\n')}`;
          }
          const name = safeName(args && args.name);
          const abs = wfFile(name);
          if (action === 'get') {
            if (!fs.existsSync(abs)) return `没有这份工作流：${name}`;
            const text = fs.readFileSync(abs, 'utf8');
            const logical = wfLogicalPath(name);
            return `${logical}\n\n${text.length > 12_000 ? `${text.slice(0, 12_000)}\n……（已显示前 12000 字，全文共 ${text.length} 字；完整 JSON 请用 read_file 读 ${logical}）` : text}`;
          }
          if (action === 'save') {
            const parsed = parseWorkflow(args && args.json, 'json');
            const text = JSON.stringify(parsed, null, 2);
            fs.mkdirSync(wfDir(), { recursive: true });
            const existed = fs.existsSync(abs);
            fs.writeFileSync(abs, text, 'utf8');
            const bytes = Buffer.byteLength(text, 'utf8');
            const hasPrompt = text.includes(PROMPT_PH);
            return (
              `${existed ? '已覆盖' : '已保存'}：${wfLogicalPath(name)}（${parsed && Object.keys(parsed).length} 个节点，${Math.round(bytes / 1024)} KB）\n`
              + (hasPrompt
                ? `跑它：comfyui_run workflow=${name} prompt="……"`
                : `注意：这份 JSON 里没有 ${PROMPT_PH}，comfyui_run 会拒收 —— 想让它能吃提示词，就在文本节点里写上 ${PROMPT_PH}。`)
            );
          }
          if (action === 'delete') {
            if (!fs.existsSync(abs)) return `没有这份工作流：${name}`;
            fs.unlinkSync(abs);
            return `删掉了工作流 ${name}。`;
          }
          return t('action 只能是 list / get / save / delete。');
        } catch (e) {
          return `没成：${(e && e.message) || e}`;
        }
      },
    );

    api.addTool({
      name: 'comfyui_character_card', kits: ['art'], level: 'write',
      description: t('管理画廊里的角色卡。list 列出卡片，get 按名称、别名或 ID 查看，save 新建或修改，delete 删除。用 comfyui_run 的 characters 参数应用 LoRA 和参考图。'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'save', 'delete'] },
          name: { type: 'string', description: t('现有卡片的名称、别名或 ID。改名时在这里填旧名称。') },
          label: { type: 'string', description: t('get 时可按资料名称或 ID 读取单个资料块。') },
          card: {
            type: 'object',
            description: t('save 的角色卡字段，含 name、aliases、note、workflow、assets。资料块至少包含 kind，可填写 label、name、strength、path、body。'),
            properties: {
              name: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } },
              note: { type: 'string' }, workflow: { type: 'string' },
              assets: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
    }, args => {
      try { return manageCharacterCards(api, args); }
      catch (error) { return t('角色卡操作失败：{error}', { error: error?.message || String(error) }); }
    });

    api.addTool(
      {
        name: 'comfyui_run', kits: ['art'],
        description:
          t('用一份工作流出图：提交给 ComfyUI，等它跑完，把输出图下载到工作区（默认 comfyui/out/），返回本地路径。')
          + t('工作流里要有 ${PROMPT_PH} 作为提示词入口；图生图的工作流要在 LoadImage 的 image 字段写 ${IMAGE_PH}，再传 image 参数。')
          + t('负向词直接给 negative（自动落到采样器的负向文本节点），不用自己去 set 里找节点 id；只有负向词之外还要改步数/尺寸/模型这类字段时才用 set。')
          + t('想动别的字段（步数 / 尺寸 / 模型 / CFG / 采样器……）不必整份 JSON 重传：变更项塞进 set，只给改的那几处，其余原样、不落盘。')
          + t('等待上限默认 300 秒（可在插件参数里改）—— 会一直占着这一轮，急的话先 comfyui_status 看看队列。')
          + t('硬规矩：图的存在只认本工具的成功返回 —— 这一轮没拿到返回，就不许在回复里说"出了/发了/第 N 张"，不许报 seed、路径、张数，哪怕格式再像真的。'),
        parameters: {
          type: 'object',
          properties: {
            workflow: { type: 'string', description: t('工作流名字，或 API 格式 JSON。省略时使用所选风格卡的工作流。') },
            prompt: { type: 'string', description: t('这次画什么。省略时使用所选风格卡的提示词。') },
            negative: { type: 'string', description: t('负向词：直接写文本，自动落到采样器连着的那个负向文本节点。比用 set 找节点 id 省一步，也别再拿对象/指针当值。') },
            image: { type: 'string', description: `图生图的源图：工作区里的图片路径（工作流里要有 ${IMAGE_PH}）` },
            seed: { type: 'number', description: t('随机种子；不给就随机一个（返回里会告诉你这次用的哪个，好复现）') },
            style: { type: 'string', description: t('画廊里用户建立的风格卡名称或 ID，提供默认工作流、提示词和出图参数。') },
            characters: {
              type: 'array', items: { type: 'string' },
              description: t('角色卡名称、别名或 ID。可附加 |use:资料名称 和 |refs:相对图片路径。本次应用 LoRA 和一张参考图。'),
            },
            set: {
              type: 'object',
              description: t('对这份工作流的增量修改，只写有变更的字段：键是路径（节点id.inputs.字段），值是新值。')
                + t('例：{"6.inputs.steps": 30}；数组下标也行：{"7.inputs.loras.0.strength": 0.8}。')
                + t('节点 id 用 comfyui_workflow action=get 看。只活在本次提交，不写回原工作流；换源图用 image 参数，别用 set。'),
            },
          },
        },
        level: 'write',
        /**
         * **不设外层超时**：等多久由插件参数「出图等待上限」说了算（默认 300 秒，可到 3600）。
         *
         * 核心里对 comfyui_* 硬编码了一份 300 秒的外层熔断。参数调成 1800 之后，
         * 外层照样在第 300 秒把这单掐掉 —— 这里一 abort，插件回头收尾（隐藏进度行、
         * 把图挂进对话）全被拦下，界面上就留下一条永远转的"排队中 799 秒"，
         * 而 ComfyUI 那头还在跑。看着像死进程，其实活得好好的。
         *
         * 0 不会让它无限挂着：轮询自己有 deadline（就是上面那个等待上限），
         * 每个 HTTP 各有 20 秒上限，WS 另有一个 killer 兜底。
         */
        timeoutMs: 0,
      },
      runDraw,
    );

    /**
     * 出图的正身 —— 工具 comfyui_run 和斜杠命令 /draw 共用这一个 handler：
     * 出图逻辑只有一份，斜杠和工具拿到的结果一字不差。
     */
    async function runDraw(args, ctx) {
        let target;
        // 这一次跑自己占一个进度 key + 一个预览子目录：并行跑几张时各行其是，
        // 谁跑完只收自己那行、只扫自己那摊（共用一个 key 时先跑完的会把别人连带收掉）
        const slot = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        const key = `comfyui-${slot}`;
        const set = isRecord(args && args.set) ? args.set : undefined;
        activeKeys.add(key); // 认领这一行：别的出图开跑时凭它判断哪些是僵尸行
        try {
          target = selectedUrl();
          const style = pickStyle(args?.style);
          const raw = String(args?.workflow ?? style?.workflow ?? '').trim();
          if (!raw) return t('workflow 得给：工作区里工作流的名字，或者一段 API 格式 JSON。');
          /*
           * 宿主先还原长参数的存档引用。此处验证还原后的提示词类型，
           * 防止未解析的引用对象被转成字符串送入 ComfyUI。
           */
          const rawPrompt = args?.prompt ?? style?.defaultPrompt;
          if (rawPrompt !== undefined && rawPrompt !== null && typeof rawPrompt !== 'string') {
            return t(
              'prompt 要是**一段文本**，现在收到的是 {type}（多半是存档里的 __ref 指针被照抄了）。'
              + '直接把英文提示词写进 prompt 里；要复用上次那份，先用 read_file 读它的路径再把正文抄过来。',
              { type: Array.isArray(rawPrompt) ? '数组' : typeof rawPrompt },
            );
          }
          const prompt = String(rawPrompt || '').trim();
          if (!prompt) return t('prompt 得给：这次要画什么。');
          if (/\[object (Object|Array)\]/.test(prompt)) {
            return t('prompt 里出现了 [object Object] —— 那是参数被压成对象后 stringify 的结果，不是提示词。把真正的提示词文本写进来。');
          }
          if (/⟦ref:/.test(prompt)) {
            return t('prompt 里还是存档占位的 ⟦ref:…⟧ 标记，不是真文本。把原文写进 prompt（或先 read_file 读出来再抄）。');
          }
          const rawNegative = args && args.negative;
          if (rawNegative !== undefined && rawNegative !== null && typeof rawNegative !== 'string') {
            return t('negative 要是**一段文本**，现在收到的是 {type}。直接写负向词正文。', {
              type: Array.isArray(rawNegative) ? '数组' : typeof rawNegative,
            });
          }
          if (typeof rawNegative === 'string' && /⟦ref:/.test(rawNegative)) {
            return t('negative 里还是存档占位标记 ⟦ref:…⟧，不是真文本。把负向词原文写进来。');
          }
          /*
           * `set` 里的值同样只能是标量。
           *
           * 事故里负向词就是从这儿坏的：`set["8.inputs.text"]` 收到一个
           * `{ __ref, chars, note }` 指针对象，applySet 原样写进工作流节点，
           * ComfyUI 得到一整坨 JSON 当负向词。文本字段要是真文本，
           * 对象/数组一律拒跑 —— 比让它静默画歪强。
           */
          if (isRecord(set)) {
            for (const [k, v] of Object.entries(set)) {
              if (typeof v === 'object' && v !== null) {
                return t(
                  'set 的 "{k}" 收到的是 {type}，不是能写进工作流的值（多半是存档里的 __ref 指针被照抄了）。'
                  + '把它换成真正的文本/数字；要复用上次那段，先用 read_file 读出原文再抄进来。',
                  { k, type: Array.isArray(v) ? '数组' : '对象' },
                );
              }
              if (typeof v === 'string' && /\[object (Object|Array)\]/.test(v)) {
                return t('set 的 "{k}" 里出现了 [object Object] —— 那不是提示词，把真正的文本写进来。', { k });
              }
              if (typeof v === 'string' && /⟦ref:/.test(v)) {
                return t('set 的 "{k}" 里还是存档占位标记 ⟦ref:…⟧，不是能给工作流的值。把原文写进来。', { k });
              }
            }
          }

          let workflow;
          let label;
          if (raw.startsWith('{')) {
            workflow = parseWorkflow(raw, t('内联 JSON'));
            label = t('（内联 JSON）');
          } else {
            const name = safeName(raw);
            const abs = wfFile(name);
            if (!fs.existsSync(abs)) {
              const all = listWorkflows().map((w) => w.name);
              return `没找到工作流 ${name}。${all.length ? `现在有：${all.join('、')}` : '工作区里一份都没有 —— 先用 comfyui_workflow save 存一份。'}`;
            }
            workflow = parseWorkflow(fs.readFileSync(abs, 'utf8'), name);
            label = name;
          }

          const seed = seedOf(args && args.seed);
          const finalPrompt = prompt;
          const { image: sourceImage, notes: cardNotes, effectiveSet } = drawCardOptions(workflow, args, style, set);
          const started = now();
          // 顺手把**没人认领的僵尸行**扫掉：界面上的进度行住在核心的 liveTasks 里，
          // 整块面板共用一份，只有"自己收自己"这一条退路。上一次要是没走到 finally
          // （插件在跑的中途被改过、进程被打断），它那一行就永远留在那儿 ——
          // 后面几轮只能排在它下面，看着像"进度不显示了"。这里凭 activeKeys 认领关系判断。
          sweepZombies(ctx);
          // 对话里先摆出那块容器：出图要十几秒到几分钟，这期间用户要看得见它在动
          // （runWorkflow 一进去就会接管这一行，并把心跳开起来）
          say.show(ctx, { percent: null, note: t('正在提交…') }, key);
          const result = await runWorkflow(
            target,
            workflow,
            finalPrompt,
            seed,
            sourceImage || undefined,
            ctx,
            slot,
            key,
            effectiveSet,
          );

          const view = new URL(`${target}/view`);
          view.searchParams.set('filename', result.img.filename);
          if (result.img.subfolder) view.searchParams.set('subfolder', result.img.subfolder);
          view.searchParams.set('type', result.img.type || 'output');
          const res = await http(view.toString());
          if (!res.ok) throw new Error(`取图失败（${res.status}）：${clip((await body(res, 4096)).toString('utf8'))}`);
          const buf = await body(res, IMAGE_LIMIT);

          const dir = outDir();
          fs.mkdirSync(dir, { recursive: true });
          const ext = (path.extname(result.img.filename) || '.png').toLowerCase();
          const local = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${path.basename(result.img.filename, ext)}${ext}`);
          fs.writeFileSync(local, buf);
          // 这张图是从哪张图改出来的（图生图才有；文生图是空串）。
          const srcImage = sourceImage;
          try {
            recordImageMeta(local, {
              workflow: label && label !== t('（内联 JSON）') ? label : '',
              prompt: finalPrompt,
              negative: result.negative || '',
              params: result.params,
              seed,
              sourceImage: srcImage || '',
              at: Date.now(),
            });
          } catch { /* 档案写不进去不碍出图 */ }
          // 图落盘了：直接送进对话（核心把它挂在这一轮的回答上），容器收工。
          // 顺带把预览帧扫掉 —— 真正的图已经有了，那些半成品没必要留着。
          // 进队列横排里等着：整轮跑完才随回复一起发出来，不生成一张蹦一张。
          // 收掉的只是**这一次**的进度行；预览也只扫自己这摊，别碰并行还在跑的。
          say.image(ctx, local);
          stopRow(ctx, key); // 停心跳 + 收掉进度行（顺序：先把图摆上，再撤那个圈）
          try {
            fs.rmSync(previewDir(slot), { recursive: true, force: true });
          } catch {
            /* 删不掉不碍事 */
          }

          // 顺手压一张小图附回去给模型看（参数 see = 长边像素，0 = 不看）。
          // 放在扫预览帧**之后**：那张小图就住在预览目录里，别刚写完又被扫掉。
          const edge = cfg().see;
          const small = seeFile(local, edge, previewDir(slot));
          const seeLine = small
            ? `[[see: ${small}]]\n`
              // ⚠ `${edge}` 必须走 fill()：t() 只认 {n} 那种占位，写在 t('…${edge}…') 里
              // 是**原样字面量**，模型会在回执里看到一句带 `${edge}` 的废话（实测出现过）。
              + fill(t('上面那行是给你的：这张图你**看得到**（长边 ${edge} px 的小图）。看一眼再说话 —— '), { edge })
              + t('崩坏／糊／空白／不是要的东西，就自己改提示词或换 seed 重画（最多重画两次）；没问题就别折腾。\n')
            : edge > 0
              ? '（参数 see 开着，但这次没能把图附给你看：压图不可用 —— 别假装看过它。）\n'
              : '';

          return (
            t('出图完成（{s} 秒，seed {seed}）\n', { s: Math.round((now() - started) / 1000), seed })
            + fill(t('工作流：${label}\n'), { label })
            + (sourceImage ? t('源图：{f}\n', { f: sourceImage }) : '')
            + (cardNotes.length ? cardNotes.join('\n') + '\n' : '')
            + fill(t('本地文件：${rel(root(), local)}（${Math.round(buf.length / 1024)} KB）\n'), {
              'rel(root(), local)': rel(root(), local),
              'Math.round(buf.length / 1024)': Math.round(buf.length / 1024),
            })
            + t('图已经直接发进对话里了（用户能看见，不用你再贴路径）。\n')
            + seeLine
            + `远端：${result.img.filename}${result.img.subfolder ? `（${result.img.subfolder}）` : ''}，prompt_id ${result.promptId}`
          );
        } catch (e) {
          // 没成：收掉**这一次**的进度行，别让它一直转（图本来也没出）。
          // stopRow 连心跳一起停 —— 否则那个每两秒一次的重画会把这一行又贴回来。
          stopRow(ctx, key);
          return friendly(e, target, ctx && ctx.signal && ctx.signal.aborted
            ? t('（这一轮已经停了，出图没能等到结果；ComfyUI 那头可能还在跑，用 comfyui_status 看看队列。）')
            : '');
        } finally {
          activeKeys.delete(key); // 交还认领：这一行不再是"有人管"的了
          // 不管从哪条路走出去（早退的 return 也算），这条进度线都收干净
          stopRow(ctx, key);
        }
    }

    /**
     * 斜杠命令 /draw —— 输入框里敲、主进程直接执行，不经模型：
     *   /draw 一只戴围巾的猫          → 用默认工作流（t2i-default，或仅有的那份）
     *   /draw t2i-default 一只猫      → 第一个词认得工作流名就用它，剩下整段是提示词
     * 返回的就是 runDraw 的真实返回 —— 出没出图、seed 是多少，以这里为准。
     */
    api.addCommand(
      { id: 'draw', label: t('画一张'), hint: t('/draw [工作流] 提示词 —— 直接出图，不经模型') },
      (argText, ctx) => {
        const arg = String(argText || '').trim();
        if (!arg) return t('命令没有执行：/draw 后面要写画什么，例如 /draw 一只戴围巾的猫。');
        const names = listWorkflows().map((w) => w.name);
        const first = arg.split(/\s+/)[0];
        const named = names.includes(first);
        const prompt = named ? arg.slice(first.length).trim() : arg;
        if (!prompt) return t('命令没有执行：/draw 后面要写画什么。');
        if (!names.length) return t('命令没有执行：工作区里一份工作流都没有 —— 先用 comfyui_workflow save 存一份。');
        const workflow = named ? first : names.includes('t2i-default') ? 't2i-default' : names[0];
        return runDraw({ workflow, prompt }, ctx);
      },
    );

    // ── 管理器面板：命令队列（面板写、这里读，认 seq）与模型快照 ──
    /**
     * ⚠ 这个文件**必须走 api.dataPath**，不能拼 api.workspace。
     *
     * 面板那侧读写 `.ensoul/state/...` 时，核心会把它重定向到应用数据区
     * （%APPDATA%/ensoul/.ensoul/state/...）；插件拼 api.workspace 拼出来的是
     * 工作区里那份 —— **两边是两个不同的目录**，面板发什么这里都读不到。
     * 症状极其隐蔽：面板点保存、毫无反应、连报错都没有（命令躺在一个没人看的文件里）。
     * 同一个坑踩过一次（参数档案），这是第二处。
     */
    const cmdFile = api.dataPath('.ensoul/state/comfyui.cmd.json');
    const snapFile = api.dataPath('.ensoul/state/comfyui-models.json');
    let lastSeq = 0;
    let refreshing = false;

    /**
     * 面板出图的状态：进度与最近几张的成品。
     *
     * 写在一个文件里而不是 IPC：脸（渲染层）只能读写文件，这是它唯一看得见的窗口。
     * 这份状态**不按 panelId 分槽** —— 面板在界面上可能开好几块，但它们跑的是
     * 同一个 ComfyUI、同一个出图目录，分裂成几份反而会让"刚才那张去哪了"变得随机。
     */
    const drawFile = api.dataPath('.ensoul/state/comfyui-draw.json');
    let drawState = { running: false, error: '', file: '', name: '', seed: 0, prompt: '', startedAt: 0, doneAt: 0, items: [] };
    try {
      if (fs.existsSync(drawFile)) drawState = { ...drawState, ...JSON.parse(fs.readFileSync(drawFile, 'utf8')) };
    } catch { /* 读坏了就当空的：下次一写就盖回去 */ }
    const writeDrawState = (next) => {
      drawState = next;
      try {
        fs.mkdirSync(path.dirname(drawFile), { recursive: true });
        fs.writeFileSync(drawFile, JSON.stringify(next, null, 2), 'utf8');
      } catch (e) { api.log('[ComfyUI] 出图状态写入失败：' + ((e && e.message) || e)); }
    };

    /**
     * 出图参数档案：文件名 → { workflow, prompt, negative, params }。
     *
     * 为什么单独一份而不是只靠 drawState.items：items 只留最近 24 张，
     * 而且历史图（在这个功能之前出的）根本不在里面。卡片要"自带参数"，
     * 就得给每张图都有一份 —— 所以从 PNG 的 tEXt 里扫一遍建索引，
     * 以后每出一张就补一条。
     */
    const metaFile = api.dataPath('.ensoul/state/comfyui-image-meta.json');
    // 面板按需读这份工作流和参数索引；写索引直接从完整档案生成。
    const indexFile = api.dataPath('.ensoul/state/comfyui-image-index.json');

    // 两份档案各自在使用时读。只有文件确实不存在时才以空档案开始。
    const archiveReader = (file, label) => {
      let records;
      return () => {
        if (records) return records;
        try {
          const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
          if (!isRecord(data)) throw new Error('档案应为 JSON 对象');
          records = data;
        } catch (e) {
          if (e?.code === 'ENOENT') records = {};
          else api.log('[ComfyUI] ' + label + '读取失败：' + ((e && e.message) || e));
        }
        return records;
      };
    };
    const readImageMeta = archiveReader(metaFile, '参数档案');
    let readImageIndex = archiveReader(indexFile, '轻量索引');
    const readLegacyImageArchives = root() ? [
      [metaFile, '.ensoul/state/comfyui-image-meta.json'],
      [indexFile, '.ensoul/state/comfyui-image-index.json'],
    ].map(([current, logical]) => [path.resolve(current), path.resolve(root(), logical)])
      .filter(([current, legacy]) => current !== legacy)
      .map(([, legacy]) => archiveReader(legacy, '旧出图参数')) : [];
    const saveImageMeta = (imageMeta) => {
      try {
        fs.mkdirSync(path.dirname(metaFile), { recursive: true });
        fs.writeFileSync(metaFile, JSON.stringify(imageMeta, null, 2), 'utf8');
      } catch (e) {
        api.log('[ComfyUI] 参数档案写入失败：' + ((e && e.message) || e));
        return;
      }
      // 顺手同步轻量索引：每写一次档案就重建一次（条目数就是图的数量，几千条也就几十毫秒）
      try {
        const slim = {};
        for (const k of Object.keys(imageMeta)) {
          const r = imageMeta[k] || {};
          slim[k] = {
            workflow: r.workflow || '',
            params: r.params || {},
            seed: r.seed,
            negative: r.negative || '',
            sourceImage: r.sourceImage || '',
            file: r.file,
            at: r.at || 0,
          };
        }
        fs.writeFileSync(indexFile, JSON.stringify(slim, null, 2), 'utf8');
        readImageIndex = () => slim;
      } catch (e) { api.log('[ComfyUI] 轻量索引写入失败：' + ((e && e.message) || e)); }
    };
    const archivedImagePath = file => path.resolve(file).replace(/\\/g, '/');
    const recordImageMeta = (file, record) => {
      const imageMeta = readImageMeta();
      if (!imageMeta) return;
      imageMeta[path.basename(file)] = { ...record, file: archivedImagePath(file) };
      saveImageMeta(imageMeta);
    };

    /** 从元数据中提取简短名称，用于区分生成结果。 */
    const descFile = api.dataPath('.ensoul/state/comfyui-image-desc.json');
    const readImageDesc = archiveReader(descFile, '描述档案');
    const saveImageDesc = (imageDesc) => {
      try {
        fs.mkdirSync(path.dirname(descFile), { recursive: true });
        fs.writeFileSync(descFile, JSON.stringify(imageDesc, null, 2), 'utf8');
        return true;
      } catch (e) {
        api.log('[ComfyUI] 描述写入失败：' + ((e && e.message) || e));
        return false;
      }
    };

    /**
     * 删掉一张作品图：**连本地文件一起删**，再把所有记着它的地方一起清干净。
     *
     * 为什么由插件干、而不是面板自己删：面板（渲染层）手上根本没有删文件的能力
     * （preload 只放了 root/list/read/write）。真去核心加一个 `fs:remove` 是能通，
     * 但那是"为了一个插件的一句话去改主进程"，还要重启才生效 —— 命令通道已经现成。
     *
     * 顺序讲究：**先删文件**。文件删不掉（被占用 / 只读）就整个失败、一条记录都别动 ——
     * 反过来先清记录，文件还在盘上，用户会以为删掉了，实际上刚才那张还在，
     * 而且墙上再也看不到它（比删不掉更糟）。
     */
    const deleteImage = (relInput) => {
      const raw = String(relInput || '').replace(/\\/g, '/').trim();
      if (!raw) throw new Error('得给要删的图片路径');
      const workspace = root();
      const abs = inside(workspace, raw);
      /** 比较目录时在 Windows 上忽略大小写。 */
      const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      const dir = norm(path.resolve(outDir()));
      if (norm(path.dirname(abs)) !== dir) {
        throw new Error('只删得出图目录里的图：' + raw);
      }
      if (!fs.existsSync(abs)) throw new Error('这个文件已经不在了：' + raw);
      fs.unlinkSync(abs);

      const target = norm(abs);
      const sameOutput = (value) => {
        if (typeof value !== 'string') return false;
        const quoted = /^\s*(["'])(.+)\1\s*$/.exec(value);
        const name = quoted ? quoted[2] : value;
        // 路径不完整或含混时保留。旧清单里同时有相对路径、绝对路径和成对引号。
        if (!name || name !== name.trim() || /[\0\r\n]/.test(name)
          || /^["']|["']$/.test(name) || /^[a-z][a-z\d+.-]*:\/\//i.test(name)) return false;
        const portable = name.replace(/\\/g, '/');
        if (/^[a-z]:/i.test(portable)
          && (process.platform !== 'win32' || !/^[a-z]:\//i.test(portable))) return false;
        if (process.platform === 'win32' && /^\/(?!\/)/.test(portable)) return false;
        return norm(path.resolve(workspace, portable)) === target;
      };

      const base = path.basename(abs);
      // ① 参数档案和描述各自清理。暂时读不到的档案保留在原处。
      const imageMeta = readImageMeta();
      const recordedPath = imageMeta && Object.hasOwn(imageMeta, base) && imageMeta[base]?.file;
      const matchesArchive = !recordedPath || sameOutput(recordedPath);
      if (matchesArchive && imageMeta && Object.hasOwn(imageMeta, base)) {
        delete imageMeta[base];
        saveImageMeta(imageMeta);
      }
      const imageDesc = matchesArchive && readImageDesc();
      if (imageDesc && Object.hasOwn(imageDesc, base)) {
        delete imageDesc[base];
        saveImageDesc(imageDesc);
      }
      // ② 出图记录里最近那几张（面板「再来一张」用的就是它）
      if (Array.isArray(drawState.items)) {
        const items = drawState.items.filter(x => !sameOutput(x?.file));
        if (items.length !== drawState.items.length) writeDrawState({ ...drawState, items });
      }
      // ③ 收藏清单 —— 作品墙在运行时清单缺失时会回退到旧工作区文件，两份都只清当前作品。
      const favoritesFile = '.ensoul/state/gallery-favorites.json';
      for (const file of new Set([api.dataPath(favoritesFile), path.join(workspace, favoritesFile)])) {
        try {
          if (!fs.existsSync(file)) continue;
          const text = fs.readFileSync(file, 'utf8');
          const doc = JSON.parse(text);
          if (!Array.isArray(doc?.items)) continue;
          const items = doc.items.filter(f => !sameOutput(f?.path));
          if (items.length === doc.items.length) continue;
          const eol = text.match(/\r\n|[\r\n]/)?.[0] || '\n';
          fs.writeFileSync(file, JSON.stringify({ ...doc, items }, null, 2).replace(/\n/g, eol), 'utf8');
        } catch (e) {
          api.log('[ComfyUI] 收藏清单清理跳过：' + ((e && e.message) || e));
        }
      }
      api.log('[ComfyUI] 删除作品：' + raw);
    };

    const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
    const pngPromptKey = Buffer.from('prompt\0');

    /** 从 PNG 的文本块读取 API 工作流。按块长跳过像素数据和其他元数据。 */
    function pngWorkflow(file) {
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) return null;
        const size = Number(stat.size);
        const header = Buffer.alloc(8);
        const key = Buffer.alloc(pngPromptKey.length);
        const read = (buffer, position) => {
          let offset = 0;
          while (offset < buffer.length) {
            const count = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
            if (!count) return false;
            offset += count;
          }
          return true;
        };
        if (!read(header, 0) || !header.equals(pngSignature)) return null;
        let off = 8;
        while (off + 12 <= size && read(header, off)) {
          const len = header.readUInt32BE(0);
          const type = header.toString('latin1', 4);
          const next = off + 12 + len;
          if (type === 'IEND' || next > size) break;
          if ((type === 'tEXt' || type === 'iTXt') && len > key.length
            && read(key, off + 8) && key.equals(pngPromptKey)) {
            const json = Buffer.alloc(len - key.length);
            if (!read(json, off + 8 + key.length)) return null;
            const workflow = JSON.parse(json.toString('utf8'));
            return isRecord(workflow) ? { workflow, version: workLabelStamp(stat) } : null;
          }
          off = next;
        }
      } catch { /* 不是 PNG / 没元数据 */ }
      finally {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch { /* 文件已不可用 */ }
        }
      }
      return null;
    }

    /** 从一份 API 工作流里认出正负向提示词（新增节点也算） */
    function promptOf(wf) {
      const enc = (ref) => {
        if (!Array.isArray(ref)) return '';
        const n = wf[String(ref[0])];
        const t = n && n.inputs && n.inputs.text;
        return typeof t === 'string' ? t : '';
      };
      let positive = '';
      let negative = '';
      for (const id of Object.keys(wf || {})) {
        const n = wf[id];
        if (!n || !/^KSampler/.test(String(n.class_type || ''))) continue;
        positive = positive || enc(n.inputs && n.inputs.positive);
        negative = negative || enc(n.inputs && n.inputs.negative);
      }
      if (!positive) {
        for (const id of Object.keys(wf || {})) {
          const n = wf[id];
          if (!n || !/^CLIPTextEncode/.test(String(n.class_type || ''))) continue;
          const t = n.inputs && n.inputs.text;
          if (typeof t === 'string' && t.trim() && !t.includes('{{')) { positive = t; break; }
        }
      }
      return { positive: positive.trim(), negative: negative.trim() };
    }

    function scanImageVersion(file) {
      try {
        const stat = fs.statSync(file, { bigint: true });
        return stat.isFile() ? workLabelStamp(stat) : '';
      } catch {
        return '';
      }
    }

    function sameScannedImage(recorded, file) {
      return !recorded || (typeof recorded === 'string'
        && path.relative(path.resolve(root(), recorded.replace(/\\/g, '/')), file) === '');
    }

    /** 已知同名档案属于另一张图时保留原件。旧档按原有路径口径读取。 */
    function canScanImage(known, file) {
      const match = known?.pngMatch;
      const [, , , legacyFile] = Array.isArray(match) ? match : [];
      return (!known?.workflow || !!match)
        && sameScannedImage(known?.file, file) && sameScannedImage(match?.file ?? legacyFile, file);
    }

    /** 把出图目录扫一遍，给没有档案的图补上（历史图也能带参数） */
    function* scanImageMeta() {
      const dir = outDir();
      if (!fs.existsSync(dir)) return;
      let workflows;
      let imageMeta;
      let changed = false;
      for (const name of fs.readdirSync(dir)) {
        yield;
        if (!/_\d{5}_\.png$/i.test(name)) continue;
        imageMeta ??= readImageMeta();
        if (!imageMeta) return;
        const file = path.join(dir, name);
        const known = imageMeta[name];
        if (!canScanImage(known, file)) continue;
        const cached = known?.pngMatch;
        const reused = isRecord(cached) && typeof cached.version === 'string' && cached.version
          && typeof cached.signature === 'string' && isRecord(cached.params) && scanImageVersion(file) === cached.version;
        if (reused && known.workflow) continue;
        const parsed = reused ? null : pngWorkflow(file);
        if (!reused && !parsed) continue;
        const match = parsed ? {
          version: parsed.version,
          signature: workflowSignature(parsed.workflow),
          params: summarizeParams(parsed.workflow),
        } : cached;
        const matchable = match.signature && Object.keys(match.params).length;
        // 只在首次找到可匹配的图时建索引。索引逐份让出事件循环，回来后重新核对源和档案。
        if (matchable && !workflows) {
          workflows = yield* workflowIndex();
          if (imageMeta[name] !== known || scanImageVersion(file) !== match.version) continue;
        } else if (parsed && scanImageVersion(file) !== match.version) {
          continue;
        }
        const workflow = matchable ? guessWorkflow(workflows.get(match.signature) || [], match.params) : '';
        if (!parsed) {
          if (workflow) {
            imageMeta[name] = { ...known, workflow };
            changed = true;
          }
          continue;
        }
        const { positive, negative } = promptOf(parsed.workflow);
        // 只补缺失字段。用于重匹配的参数必须来自 PNG，不能混入生成记录或人工覆盖。
        const source = archivedImagePath(file);
        const pngMatch = !workflow || cached ? match : undefined;
        // 新档案自带绝对路径。旧相对或匿名档案只在扫描指纹中保留本次实际读取的路径。
        if (pngMatch && known && !path.isAbsolute(String(known.file || ''))) pngMatch.file = source;
        imageMeta[name] = {
          ...known,
          ...(!known && { file: source }),
          ...(pngMatch && { pngMatch }),
          workflow,
          prompt: known?.prompt || positive,
          negative: known?.negative || negative,
          params: { ...match.params, ...known?.params },
          at: known?.at ?? Date.now(),
        };
        changed = true;
      }
      if (changed) saveImageMeta(imageMeta);
    }

    function workflowSignature(wf) {
      const classes = Object.keys(wf).map(key => wf[key]?.class_type).filter(Boolean).map(String).sort();
      return classes.length ? crypto.createHash('sha256').update(JSON.stringify(classes)).digest('base64url') : '';
    }

    function* workflowIndex() {
      const index = new Map();
      const dir = wfDir();
      let files;
      try { files = workflowFiles(dir); } catch { return index; }
      for (const file of files) {
        yield;
        try {
          const wf = parseWorkflow(fs.readFileSync(path.join(dir, file), 'utf8'), file);
          const signature = workflowSignature(wf);
          if (!signature) continue;
          let candidates = index.get(signature);
          if (!candidates) index.set(signature, candidates = []);
          candidates.push({ name: file.replace(/\.json$/i, ''), params: summarizeParams(wf) });
        } catch { /* 忽略已删除或无法解析的工作流 */ }
      }
      return index;
    }

    /**
     * 反查这张图是用哪份命名工作流出的。
     *
     * 两道判据，挨个收窄：
     *   1. 节点结构指纹（class_type 序列）—— 一把筛掉绝大多数
     *   2. 参数指纹（模型 / 步数 / cfg / 采样器 / 尺寸）—— 专治"同一套节点、
     *      只改了参数"的那一族工作流（比如一堆 XXX-t2i 长得完全一样）
     *
     * 两道都还剩下多个候选就返回空：宁可让用户自己选，也别猜错 ——
     * 猜错会拿错工作流出图，比留空难受得多。
     */
    function guessWorkflow(candidates, params) {
      const keys = Object.keys(params);
      if (!keys.length) return '';
      const matches = candidates.filter(w => keys.every(key => w.params[key] === params[key]));
      return matches.length === 1 ? matches[0].name : '';
    }
    const imageMetaScan = scanImageMeta();
    const advanceImageMetaScan = () => {
      try {
        // 每轮只做有限次文件读取，让 IPC、界面状态与插件命令在批次之间先处理。
        for (let i = 0; i < 8; i++) if (imageMetaScan.next().done) return;
        later(advanceImageMetaScan, 0);
      } catch (e) { api.log('[ComfyUI] 参数档案扫描失败：' + ((e && e.message) || e)); }
    };
    later(advanceImageMetaScan, 1500);

    /** 模型清单快照：脸（渲染层）开不了 HTTP，靠这份文件看服务器上有什么 */
    const refreshModels = async () => {
      if (!active || refreshing) return;
      refreshing = true;
      try {
        const snap = { at: Date.now(), url: '', up: false, kinds: {} };
        try {
          snap.url = selectedUrl();
          snap.up = await alive(snap.url);
        } catch (error) {
          snap.error = error.message;
        }
        if (snap.up) {
          for (const k of ['checkpoint', 'lora', 'vae']) {
            if (!active) return;
            try {
              const node = NODES[k];
              const info = await askJson(snap.url + '/object_info/' + node, undefined, 'object_info/' + node);
              const req = info && info[node] && info[node].input && info[node].input.required;
              const field = req && Object.keys(req).find((f) => Array.isArray(req[f]) && Array.isArray(req[f][0]));
              snap.kinds[k] = field ? req[field][0].map(String) : [];
            } catch (e) { snap.kinds[k] = []; }
          }
        }
        if (!active) return;
        try {
          fs.mkdirSync(path.dirname(snapFile), { recursive: true });
          fs.writeFileSync(snapFile, JSON.stringify(snap, null, 2), 'utf8');
        } catch (e) { api.log('[ComfyUI] 模型快照写入失败：' + ((e && e.message) || e)); }
      } finally { refreshing = false; }
    };

    const askFile = api.dataPath('.ensoul/state/comfyui-ask.json');
    const writeAsk = (rec) => {
      try {
        fs.mkdirSync(path.dirname(askFile), { recursive: true });
        fs.writeFileSync(askFile, JSON.stringify(rec, null, 2), 'utf8');
      } catch (e) { api.log('[ComfyUI] 操作回执写入失败：' + ((e && e.message) || e)); }
    };

    const runMgrCmd = (c, panelId) => {
      const act = String((c && c.action) || '');
      if (act === 'rename') {
        const from = safeName(c.from);
        const to = safeName(c.to);
        if (from === to) return;
        const src = wfFile(from);
        const dst = wfFile(to);
        if (!fs.existsSync(src)) throw new Error('没有这个工作流：' + from);
        if (fs.existsSync(dst)) throw new Error('已经有叫 ' + to + ' 的了');
        fs.renameSync(src, dst);
        api.log('[ComfyUI] 工作流改名：' + from + ' → ' + to);
        return;
      }
      // 删掉一份工作流（真身文件在插件这边，脸只能发包）
      if (act === 'delete') {
        const name = safeName(c.name);
        const abs = wfFile(name);
        if (!fs.existsSync(abs)) throw new Error('没有这个工作流：' + name);
        fs.unlinkSync(abs);
        api.log('[ComfyUI] 工作流删除：' + name);
        return;
      }
      // 删掉一张作品图（连本地文件一起删）—— 脸没有删文件的能力，只能发包过来
      if (act === 'delete-image') {
        deleteImage(c.file);
        return;
      }
      /**
       * 批量删：面板多选后一次发来一串路径。
       *
       * 逐张调 deleteImage —— 一张失败（被占用 / 已经不在了）不该把剩下的也一起停掉。
       * 结果写进回执文件（脸去读），这样"删了 12 张、有 2 张没删掉"能如实报出来，
       * 而不是面板那边先乐观地摘掉 14 张、2 秒后发现还剩两张在原地。
       */
      if (act === 'delete-images') {
        const list = Array.isArray(c.files) ? c.files.map(String) : [];
        const ok = [];
        const failed = [];
        for (const f of list) {
          try { deleteImage(f); ok.push(f); } catch (e) { failed.push({ file: f, error: String((e && e.message) || e) }); }
        }
        writeAsk({ jobId: String(c.jobId || ''), ok: true, deleted: ok, failed, at: Date.now() });
        api.log('[ComfyUI] 批量删除：成功 ' + ok.length + ' / 共 ' + list.length);
        return;
      }
      // 就地改参数：把 set 合并进真身文件（键是 节点id.inputs.字段，跟 comfyui_run 的 set 同形）
      if (act === 'patch') {
        const name = safeName(c.name);
        const abs = wfFile(name);
        if (!fs.existsSync(abs)) throw new Error('没有这个工作流：' + name);
        const doc = parseWorkflow(fs.readFileSync(abs, 'utf8'), name);
        const next = applySet(doc, c.set);
        fs.writeFileSync(abs, JSON.stringify(next, null, 2), 'utf8');
        api.log('[ComfyUI] 工作流改参数：' + name);
        return;
      }
      if (act === 'refresh_models') { refreshModels().catch(() => {}); }
      // 面板里点「生成」：真的去跑一张。异步 —— 排队时面板还得能点别的，
      // 进度与结果都写进 draw 状态文件，由脸自己轮询着显示。
      if (act === 'draw') {
        runPanelDraw(c).catch((e) => {
          api.log('[ComfyUI] 面板出图失败：' + ((e && e.message) || e));
          const prior = drawState.workspace && drawState.workspace !== root() ? {} : drawState;
          writeDrawState({ ...prior, workspace: root(), running: false, error: String((e && e.message) || e) });
        });
        return;
      }
    };

    /**
     * 从这次真正提交的 workflow 里，抽出"人看得懂的那几个参数"。
     *
     * 记在出图记录里，卡片点「标记」时直接拿来用 —— 比事后读 PNG 元数据可靠：
     * 那份元数据只有节点值，没有 seed、没有"用户填的提示词"。
     */
    function summarizeParams(workflow) {
      const out = {};
      for (const id of Object.keys(workflow || {})) {
        const n = workflow[id];
        if (!n || typeof n !== 'object') continue;
        const cls = String(n.class_type || '');
        const ins = n.inputs || {};
        if (/^KSampler/.test(cls)) {
          if (typeof ins.steps === 'number') out.steps = ins.steps;
          if (typeof ins.cfg === 'number') out.cfg = ins.cfg;
          if (typeof ins.sampler_name === 'string') out.sampler = ins.sampler_name;
          if (typeof ins.scheduler === 'string') out.scheduler = ins.scheduler;
        }
        if (/^Empty.*Latent/.test(cls) && typeof ins.width === 'number' && typeof ins.height === 'number') {
          out.size = ins.width + 'x' + ins.height;
        }
        if (cls === 'CheckpointLoaderSimple' && typeof ins.ckpt_name === 'string') {
          out.model = ins.ckpt_name;
        }
        if (cls === 'UNETLoader' && typeof ins.unet_name === 'string') {
          out.model = ins.unet_name;
        }
      }
      return out;
    }

    /**
     * 面板点「生成」的正身。
     *
     * 为什么要它：面板的脸跑在渲染进程，开不了 HTTP，所以「点一下就出图」这件事
     * 只能由插件代跑。跑出来的图落 comfyui/out，进度与结果写进
     * `.ensoul/state/comfyui-draw.json`，脸每两秒读一次。
     *
     * 跟对话里 comfyui_run 的区别只有一个：**不往对话里挂图**。ctx 是假的，
     * 所以 say.show / say.image 都自动空转（那两处都判了 ctx.panelId），
     * 进度只走状态文件。别为了「顺便在对话里也显示」给它塞个真 ctx ——
     * 面板自己的出图不该污染对话流。
     */
    async function runPanelDraw(c) {
      const target = selectedUrl();
      const name = safeName(c.name);
      const abs = wfFile(name);
      if (!fs.existsSync(abs)) throw new Error('没有这个工作流：' + name);
      const style = pickStyle(c.style);
      const prompt = cardText(c.prompt ?? style?.defaultPrompt);
      if (!prompt) throw new Error('提示词是空的');
      const workflow = parseWorkflow(fs.readFileSync(abs, 'utf8'), name);
      const seed = seedOf(c.seed);
      const set = isRecord(c.set) ? c.set : undefined;
      const { image, notes, effectiveSet } = drawCardOptions(workflow, c, style, set);

      const prior = drawState.workspace && drawState.workspace !== root() ? {} : drawState;
      writeDrawState({
        ...prior, workspace: root(), running: true, error: '', cardNotes: notes, name, seed, prompt,
        startedAt: Date.now(), doneAt: 0, file: '',
      });
      api.log('[ComfyUI] 面板出图：' + name);

      const result = await runWorkflow(
        target, workflow, prompt, seed, image || undefined,
        { panelId: '' }, `p${Date.now().toString(36)}`, `panel-${name}`, effectiveSet,
      );

      const view = new URL(`${target}/view`);
      view.searchParams.set('filename', result.img.filename);
      if (result.img.subfolder) view.searchParams.set('subfolder', result.img.subfolder);
      view.searchParams.set('type', result.img.type || 'output');
      const res = await http(view.toString());
      if (!res.ok) throw new Error(`取图失败（${res.status}）`);
      const buf = await body(res, IMAGE_LIMIT);

      const dir = outDir();
      fs.mkdirSync(dir, { recursive: true });
      const ext = (path.extname(result.img.filename) || '.png').toLowerCase();
      const local = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${path.basename(result.img.filename, ext)}${ext}`);
      fs.writeFileSync(local, buf);

      const relPath = rel(root(), local);
      // 顺便写进参数档案：以文件名为键，卡片那边一查就有。
      // 这一条比 PNG 里抠出来的更全 —— 带着工作流名和用户当时填的提示词。
      try {
        recordImageMeta(local, {
          workflow: name, prompt, negative: result.negative || '', params: result.params, seed,
          sourceImage: image,
          at: Date.now(),
        });
      } catch { /* 档案写不进去不碍出图 */ }
      writeDrawState({
        ...drawState, running: false, error: '', doneAt: Date.now(),
        file: relPath, seed, name,
        // 把**这一次实际用的参数**连同图片一起记下来。
        // 为什么：卡片要"自带提示词与参数"，靠读 PNG 的 tEXt 只拿得到图里的节点值，
        // 拿不到"用户当时填了什么、用的是哪份工作流"。出图那一刻才是唯一知道全部真相
        // 的时刻，就在这儿记，别等事后从图里反推。
        items: [{ file: relPath, name, seed, prompt, at: Date.now(), params: result.params }]
          .concat(drawState.items || []).slice(0, 24),
      });
      api.log('[ComfyUI] 面板出图完成：' + relPath);
    }

    const pullCmds = () => {
      let text = '';
      try {
        if (!fs.existsSync(cmdFile)) return;
        text = fs.readFileSync(cmdFile, 'utf8');
        fs.unlinkSync(cmdFile);
      } catch { return; }
      if (!text) return;
      let doc = null;
      try { doc = JSON.parse(text); } catch { return; }
      if (!isRecord(doc)) return;
      if (doc.workspace !== undefined && (typeof doc.workspace !== 'string' || path.relative(root(), doc.workspace))) return;
      const seq = Number(doc && doc.seq) || 0;
      if (seq && seq <= lastSeq) return;
      lastSeq = seq;
      for (const c of Array.isArray(doc.cmds) ? doc.cmds : []) {
        try { runMgrCmd(c, String(doc.panelId || '')); } catch (e) { api.log('[ComfyUI] 面板命令失败：' + ((e && e.message) || e)); }
      }
    };
    /**
     * 自检：命令文件躺在**另一个目录**里时，这一整条链路是静默失效的
     * （面板点了没反应、连报错都没有）。开机查一次，指出来别让人白排查。
     */
    const auditCmdPath = () => {
      try {
        const stray = path.join(api.workspace, '.ensoul/state/comfyui.cmd.json');
        if (!fs.existsSync(stray)) return;
        const right = fs.existsSync(cmdFile) ? fs.readFileSync(cmdFile, 'utf8') : '';
        const wrong = fs.readFileSync(stray, 'utf8');
        // 只在"面板写的那份没人处理"时叫：右边那份已经在正常流转就不用管
        if (wrong.trim() && wrong !== right) {
          api.log('[ComfyUI] ⚠ 发现面板命令写在 ' + stray + '，但插件读的是 ' + cmdFile
            + ' —— 两边不是同一个目录，命令不会被执行。这是旧版本留下的路径问题。');
        }
      } catch { /* 自检失败不碍事 */ }
    };
    later(auditCmdPath, 4000);
    repeat(pullCmds, 400);

    // ── 出图规则：面板在 .ensoul/comfyui/rules.json 里维护一张追加式规则表，
    //    这里每轮把它塞回对话里。规则独立于工作流文件 —— 工作流怎么改，
    //    新会话照样认这几条默认（画面尺寸、步数、用哪个模型……）。
    const rulesFile = () => path.join(root(), '.ensoul/comfyui/rules.json');
    const readRules = () => {
      try {
        const doc = JSON.parse(fs.readFileSync(rulesFile(), 'utf8'));
        const list = Array.isArray(doc && doc.rules) ? doc.rules : [];
        return list
          .map((r, i) => ({ no: Number(r && r.no) || i + 1, text: String((r && r.text) || '').trim() }))
          .filter((r) => r.text);
      } catch { return []; }
    };
    api.addPrompt(() => {
      const list = readRules();
      if (!list.length) return '';
      return [
        '【ComfyUI 出图规则】（用户在管理器面板里定的默认，出图时按它来）',
        ...list.map((r) => `  规则${r.no}：${r.text}`),
        '这些规则优先于工作流里的原值：用 comfyui_run 出图时，把对应的字段按规则覆盖（走 set 参数，不写回工作流文件）。',
      ].join('\n');
    }, { scope: ['comfyui'] });

    api.addSettingsSection({
      id: 'works-directory', label: 'works-directory', hidden: true,
      view() {
        const workspace = root();
        let result;
        try {
          result = { workspace, directory: rel(workspace, outDir()) || '.' };
        } catch (error) {
          result = { workspace, error: String(error?.message || error) };
        }
        return { rows: [{ id: 'json', title: 'works-directory', value: JSON.stringify(result) }] };
      },
    });

    api.addSettingsSection({
      id: 'works-image-meta', label: 'works-image-meta', hidden: true,
      view(query) {
        const workspace = root();
        const respond = (status, meta) => ({ rows: [{ id: "json", title: "works-image-meta",
          value: JSON.stringify({ workspace, query, status, meta }),
        }] });
        if (query === undefined) return respond('query-required');
        if (!active || !workspace || typeof query !== 'string' || query.length > 4096 || /\0/.test(query)
            || /^[a-z][\w+.-]*:\/\//i.test(query)) return respond('missing');
        const relative = rel(workspace, path.resolve(workspace, query));
        if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)
            || !/\.(png|jpe?g|webp)$/i.test(relative)) return respond('missing');
        const name = path.basename(relative);
        const identity = file => process.platform === 'win32' ? file.toLowerCase() : file;
        for (const readArchive of [readImageMeta, readImageIndex, ...readLegacyImageArchives]) {
          const archive = readArchive();
          if (!archive || !Object.hasOwn(archive, name) || !isRecord(archive[name])) continue;
          const row = archive[name];
          if (typeof row.file === 'string' && row.file && identity(rel(workspace, path.resolve(workspace, row.file))) !== identity(relative)) {
            return respond('missing');
          }
          const meta = {
            workflow: typeof row.workflow === 'string' ? row.workflow : undefined,
            prompt: typeof row.prompt === 'string' ? row.prompt : undefined,
            negative: typeof row.negative === 'string' ? row.negative : undefined,
            sourceImage: typeof row.sourceImage === 'string' ? row.sourceImage : undefined,
            params: isRecord(row.params) ? row.params : undefined,
            seed: Number.isFinite(row.seed) ? row.seed : undefined,
          };
          const response = respond('ready', meta);
          return Buffer.byteLength(response.rows[0].value) <= 512 * 1024 ? response : respond('missing');
        }
        return respond('missing');
      },
    });

    registerWorkLabels(api, { descriptions: descFile, index: indexFile, archive: metaFile }, () => active);

  },

  dispose() {
    const release = disposeLifecycle;
    disposeLifecycle = null;
    release?.();
  },
};

const WORK_LABEL_FILE_LIMIT = 16 * 1024 * 1024;
const WORK_LABEL_REPLY_LIMIT = 4 * 1024 * 1024;

function workLabelStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function workLabelFile(file) {
  try {
    const stat = await fs.promises.lstat(file, { bigint: true });
    const status = stat.isFile() && stat.size <= WORK_LABEL_FILE_LIMIT ? 'ready' : 'invalid';
    return { status, version: workLabelStamp(stat) };
  } catch (error) {
    const status = ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'invalid';
    return { status, version: status };
  }
}

function projectWorkLabels(raw, source) {
  try {
    const doc = JSON.parse(raw.toString('utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { status: 'invalid' };
    const labels = Object.create(null);
    let legacy = false;
    for (const [name, row] of Object.entries(doc)) {
      if (source && (!row || typeof row !== 'object' || Array.isArray(row))) return { status: 'invalid' };
      const label = source ? row.sourceImage : row;
      if (source && label == null) {
        legacy = true;
        continue;
      }
      if (typeof label !== 'string') return { status: 'invalid' };
      labels[name] = label.trim();
    }
    return { status: 'ready', labels, legacy };
  } catch {
    return { status: 'invalid' };
  }
}

function workLabelReader(file, source = false) {
  let cached;
  let pending;
  async function read() {
    let handle;
    try {
      handle = await fs.promises.open(file, 'r');
      const stat = await handle.stat({ bigint: true });
      const version = workLabelStamp(stat);
      // 检查打开的文件仍是已登记的普通文件，再按已核验的长度读取。
      const opened = await workLabelFile(file);
      if (opened.status !== 'ready') return opened;
      if (opened.version !== version) return { status: 'invalid', version: opened.version };
      const raw = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < raw.length) {
        const { bytesRead } = await handle.read(raw, offset, raw.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const latest = await workLabelFile(file);
      if (latest.status !== 'ready') return latest;
      if (latest.version !== version || offset !== raw.length) return { status: 'invalid', version: latest.version };
      cached = { ...projectWorkLabels(raw, source), version };
      return cached;
    } catch {
      const latest = await workLabelFile(file);
      return latest.status === 'missing' ? latest : { status: 'invalid', version: latest.version };
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }
  return async () => {
    const current = await workLabelFile(file);
    if (current.status !== 'ready') return current;
    if (cached?.version === current.version) return cached;
    pending ??= read().finally(() => { pending = undefined; });
    return pending;
  };
}

function registerWorkLabels(api, files, isActive) {
  const workspace = String(api.workspace || '');
  const generation = crypto.randomBytes(8).toString('hex');
  const version = (...parts) => [generation, ...parts].join('|');
  const readDescriptions = workLabelReader(files.descriptions);
  const readIndex = workLabelReader(files.index, true);
  const readArchive = workLabelReader(files.archive, true);

  function register(suffix, view) {
    const id = 'works-label-' + suffix;
    let previous;
    api.addSettingsSection({ id, label: id, hidden: true, async view() {
      const result = await view();
      if (result.status && !isActive()) return { rows: [{ id: 'json', title: id,
        value: JSON.stringify({ workspace, version: result.version, status: 'invalid' }),
      }] };
      const hasLabels = result.labels !== undefined;
      if (result.version && previous?.version === result.version
        && previous.status === result.status && previous.hasLabels === hasLabels) return previous.view;
      let value = JSON.stringify({ workspace, ...result });
      if (Buffer.byteLength(value) > WORK_LABEL_REPLY_LIMIT) {
        value = JSON.stringify({ workspace, version: result.version, status: 'invalid' });
      }
      const response = { rows: [{ id: 'json', title: id, value }] };
      if (result.version) previous = { version: result.version, status: result.status, hasLabels, view: response };
      return response;
    } });
  }

  register('revision', async () => {
    const [descriptions, index, archive] = await Promise.all([
      workLabelFile(files.descriptions), workLabelFile(files.index), workLabelFile(files.archive),
    ]);
    return { descriptions: version(descriptions.version), sources: version(index.version, archive.version) };
  });
  register('descriptions', async () => {
    const result = await readDescriptions();
    return { version: version(result.version), status: result.status, labels: result.labels };
  });
  register('sources', async () => {
    const index = await readIndex();
    const needsArchive = index.status === 'missing' || index.legacy;
    const archive = await (needsArchive ? readArchive() : workLabelFile(files.archive));
    const stamp = version(index.version, archive.version);
    if (index.status === 'invalid') return { version: stamp, status: 'invalid' };
    if (needsArchive && archive.status === 'invalid') {
      // 旧全档暂时读不出时，索引中已声明的源图（包括显式空值）仍然有效。
      return { version: stamp, status: 'invalid', labels: index.labels };
    }
    if (index.status === 'missing' && archive.status === 'missing') return { version: stamp, status: 'missing' };
    return { version: stamp, status: 'ready', labels: { ...archive.labels, ...index.labels } };
  });
}

/** 显存数字是人看的，别丢一堆字节 */
function gb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 GB';
  return `${Math.round((n / 1024 / 1024 / 1024) * 10) / 10} GB`;
}
