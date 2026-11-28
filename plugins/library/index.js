/**
 * 模板库只保存面板做法。架子上的实例化总是打开一块新的面板。
 * 自定义模板与内置条目的隐藏选择存进插件状态，项目做法从当前项目现读。
 */
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { parseZip, safePackId, safeEntryPath } = require('../../src/shared/ensoulpack.js');

const CMD_FILE = '.ensoul/state/library.cmd.json';
const APP_PRESET_FILE = path.join(__dirname, 'presets.json');
const WS_CRAFT_DIR = '.ensoul/library/components';
const WS_LEGACY_FILE = '.ensoul/library/presets.json';
const MAX_ITEMS = 200;
const MAX_NAME = 60;
const MAX_NOTE = 200;
let timer = null;

function clone(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function asItems(record) {
  return Array.isArray(record?.items) ? record.items : [];
}

function shape(item, source) {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.id || item.panel || '').trim();
  if (safePackId(id) !== id || !id) return null;
  return {
    id,
    name: String(item.name || '').trim().slice(0, MAX_NAME) || t('未命名组件'),
    note: String(item.note || '').trim().slice(0, MAX_NOTE),
    kind: String(item.kind || 'chat').trim() || 'chat',
    title: String(item.title || '').trim().slice(0, MAX_NAME),
    look: item.look && typeof item.look === 'object' ? item.look : {},
    spec: item.spec && typeof item.spec === 'object' ? item.spec : {},
    at: Number(item.at) || 0,
    ...(item.privacy === true ? { privacy: true } : {}),
    ...(item.chatSide === 'left' || item.chatSide === 'right' ? { chatSide: item.chatSide } : {}),
    ...(typeof item.chatWSide === 'number' && item.chatWSide > 0 ? { chatWSide: item.chatWSide } : {}),
    source,
  };
}

function loadState(api) {
  const stored = api.state.load(null);
  return {
    items: asItems(stored)
      .filter((item) => item && !item.preset && (!item.source || item.source === 'mine'))
      .map((item) => shape(item, 'mine')).filter(Boolean),
    hiddenApp: Array.isArray(stored?.hiddenApp) ? stored.hiddenApp.filter((id) => id && safePackId(id) === id) : [],
  };
}

/** 只允许在当前工作区内操作。即使目录里有链接，也不能写到另一项目。 */
function workspaceFile(api, rel) {
  if (!api.workspace || !path.isAbsolute(api.workspace)) throw new Error(t('当前没有可用的工作区'));
  const root = fs.realpathSync(api.workspace);
  const target = path.resolve(root, rel);
  const check = (file) => {
    const relative = path.relative(root, file);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error(t('组件文件不在当前工作区'));
    }
  };
  check(target);
  let existing = target;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  check(fs.realpathSync(existing));
  return target;
}

function applicationRoots(api) {
  return [api.codeRoot, path.resolve(__dirname, '../..')].filter(Boolean);
}

function isApplicationWorkspace(api) {
  if (!api.workspace || !fs.existsSync(api.workspace)) return false;
  const current = fs.realpathSync(api.workspace);
  return applicationRoots(api).some((root) => {
    if (!root || !fs.existsSync(root)) return false;
    return path.relative(fs.realpathSync(root), current) === '';
  });
}

function templateFiles(api) {
  if (!api.workspace) return [];
  const dir = workspaceFile(api, WS_CRAFT_DIR);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => path.join(dir, entry.name));
}

function rawWorkspaceTemplates(api) {
  if (!api.workspace) return [];
  return [
    ...templateFiles(api).map((file) => {
      const item = readJson(file);
      return item && { ...item, id: item.panel || item.id || path.basename(file, '.json') };
    }),
    ...asItems(readJson(workspaceFile(api, WS_LEGACY_FILE))).map((item) => item && { ...item, id: item.panel || item.id }),
  ];
}

function replaceFile(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function removeProjectTemplate(api, id) {
  if (isApplicationWorkspace(api)) throw new Error(t('应用自带的模板只能从库中隐藏'));
  const matching = (item, fallback) => String(item?.panel || item?.id || fallback || '').trim() === id;
  const edits = [];
  for (const file of templateFiles(api)) {
    const before = fs.readFileSync(file);
    let item;
    try { item = JSON.parse(before.toString('utf8')); } catch { continue; }
    if (item && matching(item, path.basename(file, '.json'))) edits.push({ file, before, after: null });
  }
  const legacy = workspaceFile(api, WS_LEGACY_FILE);
  if (fs.existsSync(legacy)) {
    if (!fs.lstatSync(legacy).isFile()) throw new Error(t('组件清单不是可修改的文件'));
    const before = fs.readFileSync(legacy);
    let record;
    try { record = JSON.parse(before.toString('utf8')); } catch { /* 无法读取的旧清单保持原样 */ }
    const items = asItems(record);
    const keep = items.filter((item) => !matching(item));
    if (keep.length < items.length) {
      edits.push({ file: legacy, before, after: JSON.stringify({ ...record, items: keep }, null, 2) });
    }
  }
  if (!edits.length) throw new Error(t('当前工作区已找不到这份组件文件'));

  const changed = [];
  try {
    for (const change of edits) {
      if (!fs.readFileSync(change.file).equals(change.before)) throw new Error(t('组件文件已变化，请刷新后重试'));
      if (change.after === null) fs.unlinkSync(change.file);
      else replaceFile(change.file, change.after);
      changed.push(change);
    }
  } catch (error) {
    for (const change of changed.reverse()) replaceFile(change.file, change.before);
    throw error;
  }
}

function catalog(api, state) {
  const entries = new Map();
  const add = (raw, source) => {
    const item = shape(raw, source);
    if (item && !(source === 'app' && state.hiddenApp.includes(item.id))) entries.set(item.id, item);
  };
  for (const raw of asItems(readJson(APP_PRESET_FILE))) add(raw, 'app');
  const projectSource = isApplicationWorkspace(api) ? 'app' : 'ws';
  if (api.componentRefs) {
    const roots = applicationRoots(api);
    for (const ref of api.componentRefs()) {
      let source = ref.craftOnly ? ref.craftSource : 'global';
      if (source !== 'global' && source !== 'app' && source !== 'ws') continue;
      // 老迁移可能在全局数据里留下同 ID 的应用副本。仍按自带条目隐藏，别删任何做法。
      if (ref.craftOnly && source === 'global' && ref.id && safePackId(ref.id) === ref.id
          && roots.some((root) => fs.existsSync(path.join(root, WS_CRAFT_DIR, ref.id + '.json')))) source = 'app';
      const item = shape({
        id: ref.id, name: ref.component || ref.name, kind: ref.kind, title: ref.name, note: ref.craftNote, at: ref.savedAt,
      }, source === 'ws' ? projectSource : source);
      if (item && !(item.source === 'app' && state.hiddenApp.includes(item.id))) {
        entries.set(item.id, { ...item, component: true, version: ref.craftVersion });
      }
    }
  } else {
    for (const raw of rawWorkspaceTemplates(api).reverse()) add(raw, projectSource);
  }
  for (const item of state.items) add(item, 'mine');
  return [...entries.values()].sort((a, b) => b.at - a.at);
}

function findItem(items, key) {
  const id = String(key || '').trim();
  const low = id.toLowerCase();
  if (!id) return null;
  return items.find((item) => item.id === id)
    || items.find((item) => item.name === id)
    || items.find((item) => item.name.toLowerCase() === low)
    || items.find((item) => item.name.toLowerCase().includes(low));
}

function nameList(items) {
  return items.length ? items.map((item) => item.name + '（' + item.kind + '）').join('、') : t('（库里还空着）');
}

/** 仍接受老版直接 JSON 和 .ensoulpack，但都先校验再操作文件。 */
function parseImport(data) {
  if (!data) throw new Error(t('导入失败：数据为空'));
  if (data.trim().startsWith('{')) return JSON.parse(data);
  const files = parseZip(Buffer.from(data, 'base64'));
  const mfRaw = files.get('manifest.json');
  if (!mfRaw) throw new Error(t('根目录下缺少 manifest.json'));
  const mf = JSON.parse(mfRaw.toString('utf8'));
  if (mf.spec !== 1) throw new Error(t('不认识的包规范版本：') + mf.spec);
  if (mf.type !== 'component') throw new Error(t('这个包不是组件包（type 是 ') + mf.type + t('）'));
  const list = Array.isArray(mf.files)
    ? mf.files
    : Object.entries(mf.files || {}).map(([p, s]) => ({ path: p, sha256: s }));
  for (const file of list) {
    const body = files.get(file.path);
    if (!body) throw new Error(t('包里缺文件：') + file.path);
    if (file.sha256 && createHash('sha256').update(body).digest('hex') !== file.sha256) {
      throw new Error(t('文件摘要对不上：') + file.path);
    }
  }
  for (const [name, data] of files) {
    if (name === 'manifest.json' || !name.endsWith('.json')) continue;
    if (!safeEntryPath(name)) throw new Error(t('包里有不合规的条目名（不许绝对路径、不许 .. 越界）：') + name);
    return JSON.parse(data.toString('utf8'));
  }
  return null;
}

module.exports = {
  name: 'library',
  description: t('模板库：把一块面板的做法（类型 + 规格 + 外观 + 提示词）存成模板，随时一键新建一个干净的同款'),

  /** 声明是纯数据（要过 IPC），必须在 module.exports 里面 —— 放外面整个插件加载不了 */
  panel: {
    kind: 'library',
    label: t('模板库'),
    hint: t('存下来的做法模板都在这儿，点一下新建一个干净的同款面板'),
    title: t('模板库'),
    body: 'messages',
  },

  setup(api) {
    let state = loadState(api);
    const items = () => catalog(api, state);
    // 工作区切换会重建插件。旧列表的操作键不能指向新工作区同 id 条目。
    const shelf = randomUUID();
    let lastSeq = 0;
    const key = (item) => createHash('sha256').update(JSON.stringify([shelf, item])).digest('hex');

    function saveState(next) {
      if (api.state.save({ ...next, at: Date.now() }) === false) throw new Error(t('模板库保存失败'));
      state = next;
    }

    function componentTemplate(item) {
      const craft = api.componentCrafts(item.id).find((entry) => entry.id === item.id);
      if (craft) return shape(craft, item.source);
      const live = api.panels().find((panel) => panel.id === item.id);
      if (!live) throw new Error(t('找不到这块面板的模板做法'));
      const { text: _text, ...spec } = live.spec || {};
      return shape({ ...live, name: live.component || live.title, spec }, item.source);
    }

    /** 只传做法字段，使用者可重复打开空白副本。 */
    function openItem(entry, titleArg) {
      const item = entry.component ? componentTemplate(entry) : entry;
      const panel = api.createPanel({
        title: String(titleArg || '').trim().slice(0, MAX_NAME) || item.title || item.name,
        kind: item.kind,
        look: clone(item.look),
        spec: clone(item.spec),
        ...(item.privacy === true ? { privacy: true } : {}),
        ...(item.chatSide ? { chatSide: item.chatSide } : {}),
        ...(item.chatWSide ? { chatWSide: item.chatWSide } : {}),
      });
      if (!panel?.id || panel.id === item.id) throw new Error(t('面板没建起来（组件里的类型可能已经不可用了）。'));
      return panel;
    }

    function dropItem(item) {
      if (item.source === 'app') {
        saveState({ ...state, hiddenApp: [...state.hiddenApp, item.id] });
      } else if (item.source === 'mine') {
        saveState({ ...state, items: state.items.filter((entry) => entry.id !== item.id) });
      } else if (item.source === 'ws') {
        removeProjectTemplate(api, item.id);
      } else {
        api.removeComponent(item.id);
      }
      if (items().some((entry) => entry.id === item.id && entry.source === item.source)) {
        throw new Error(t('模板没有移除，请刷新后重试'));
      }
    }

    function act(action, item) {
      if (!item) throw new Error(t('模板已变更，请刷新列表'));
      if (action === 'open') return t('已新建面板：') + openItem(item).title;
      if (action === 'drop') {
        dropItem(item);
        return (item.source === 'app' ? t('已隐藏内置模板：') : t('已删除模板：')) + item.name;
      }
      throw new Error(t('模板库动作不存在'));
    }

    api.addSettingsSection?.({
      id: 'shelf',
      label: t('模板库'),
      hidden: true,
      view: () => ({
        rows: items().map((item) => ({
          id: key(item), value: item.id, title: item.name, desc: item.note,
          meta: item.kind, placeholder: item.source,
        })),
      }),
      onAction: (action, rowId) => act(action, items().find((item) => key(item) === rowId)),
    });

    api.addTool(
      {
        name: 'template_save', kits: ['ui'],
        description:
          t('把一块面板的**做法**存成组件（类型 + 规格 + 外观 + 提示词，**不含对话**），以后可以随时新建同款的干净面板。')
          + t('不给 panelId 就是存**当前这块面板**。同名再存一次就是更新那一份（改顺手了再存一遍）。')
          + t('存的是"这么做"而不是"这一个"：要连整段对话一起留住，用顶上的收纳区（把面板拖上去）。'),
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: t('组件名 —— 短、说清它是干什么的（会显示在组件库面板上）') },
            panelId: { type: 'string', description: t('存哪一块面板的做法；不写就是当前这块') },
            note: { type: 'string', description: t('一句说明（可选）：这个组件是做什么用的') },
          },
          required: ['name'],
        },
        level: 'write',
      },
      (args, ctx) => {
        const name = String((args && args.name) || '').trim().slice(0, MAX_NAME);
        if (!name) return t('要给组件起个名字（name）。');

        const all = api.panels();
        const want = String((args && args.panelId) || '').trim() || (ctx && ctx.panelId) || '';
        const src = all.find((p) => p.id === want);
        if (!src) {
          return `找不到那块面板${want ? `（${want}）` : ''} —— 现在开着的有：`
            + (all.length ? all.map((p) => `${p.title}（${p.kind} · ${p.id}）`).join('、') : t('（一块也没有）'));
        }

        const item = {
          name,
          note: String((args && args.note) || '').trim().slice(0, MAX_NOTE),
          kind: src.kind,
          title: src.title || '',
          look: clone(src.look),
          spec: clone(src.spec),
          at: Date.now(),
          ...(src.privacy === true ? { privacy: true } : {}),
          ...(src.chatSide ? { chatSide: src.chatSide } : {}),
          ...(src.chatWSide ? { chatWSide: src.chatWSide } : {}),
          source: 'mine',
        };
        // 只认用户自己那份 —— 撞上同名出厂模板不算"更新"，是另存一份改过的（出厂那份就此让位）
        const old = state.items.find((i) => i.name === name);
        item.id = old?.id || 'c' + randomUUID();
        const personal = [item, ...state.items.filter((i) => i.id !== item.id)].slice(0, MAX_ITEMS);
        saveState({ ...state, items: personal });

        return `已${old ? '更新' : '存下'}组件「${name}」：${src.kind} 面板的做法（对话没带进来）。`
          + `要照它新建一个：template_open({"name":"${name}"})。现在模板库里共 ${items().length} 个模板。`;
      },
    );

    api.addTool(
      {
        name: 'template_open', kits: ['ui'],
        description:
          t('从组件库里的一个组件**新建一块面板**（同款做法、干净的一份，可以开很多个）。')
          + t('name 给组件名或它的 id。要接着聊原来那一个，就用顶上的收纳区，别用这个。'),
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: t('组件名或 id') },
            title: { type: 'string', description: t('新面板的标题（可选；默认用组件存下来的标题）') },
          },
          required: ['name'],
        },
        level: 'write',
      },
      (args) => {
        const entries = items();
        const item = findItem(entries, (args && args.name) || '');
        if (!item) {
          return `组件库里没有「${String((args && args.name) || '').trim()}」。现在有的是：${nameList(entries)}`;
        }
        const p = openItem(item, args && args.title);
        return `已新建面板「${p.title}」（${item.kind}，照组件「${item.name}」的做法，对话是空的）。`;
      },
    );

    api.addTool(
      {
        name: 'template_list', kits: ['ui'],
        description: t('把组件库里存着的组件列一遍（名字、类型、说明）—— 想知道"我手上有哪些可以随手开的东西"时用它。'),
        parameters: { type: 'object', properties: {} },
        level: 'read',
      },
      () => {
        const entries = items();
        const presets = entries.filter((i) => i.source === 'app' || i.source === 'ws').length;
        if (!entries.length) {
          return t('模板库还空着。看中哪块面板，用 template_save 把它的做法存成模板（{name:"模板名"}，不给 panelId 就是当前这块）。');
        }
        const tagOf = (i) => (i.source === 'app' ? t('·出厂') : i.source === 'ws' ? t('·可分发') : '');
        return `组件库（${entries.length} 个${presets ? `，其中 ${presets} 个是可分发的做法（出厂 + 本工作区）` : ''}）：\n`
          + entries
            .map((i, n) => `${n + 1}. ${i.name}  [${i.kind}]${tagOf(i)}${i.note ? ` —— ${i.note}` : ''}`)
            .join('\n');
      },
    );


    function importTemplate(raw) {
      const comp = parseImport(String(raw.data || ''));
      if (!comp || !comp.kind) throw new Error(t('组件定义无效（缺 kind）'));
      const id = safePackId(comp.id);
      if (!id) throw new Error(t('组件 id 不合法（只许字母、数字、点、下划线、连字符，且不能是 . 或 ..）：') + String(comp.id ?? ''));
      const known = items();
      const conflict = known.some((entry) => entry.id === id || entry.name === comp.name);
      const itemId = conflict && raw.overwrite !== true ? 'panel-imp-' + randomUUID() : id;
      const name = itemId === id ? comp.name : String(comp.name || '') + t('（导入）');
      const { source: _source, ...item } = shape({ ...comp, id: itemId, name }, 'ws');
      const target = workspaceFile(api, path.join(WS_CRAFT_DIR, item.id + '.json'));
      if (fs.existsSync(target)) {
        const existing = readJson(target);
        if (!fs.lstatSync(target).isFile() || String(existing?.panel || existing?.id || '') !== item.id) {
          throw new Error(t('目标文件已属于另一份模板'));
        }
      }
      replaceFile(target, JSON.stringify({ ...item, panel: item.id }, null, 2));
      api.log(t('已导入组件「') + item.name + t('」，落盘 ') + target);
    }

    function tick() {
      if (!api.workspace || !fs.existsSync(api.workspace)) return;
      try {
        const file = workspaceFile(api, CMD_FILE);
        const queue = readJson(file)?.cmds;
        if (!Array.isArray(queue) || !queue.length) return;
        // 先消费，避免应用重启时重复执行。曾经无法识别的裸数组不进入这里。
        replaceFile(file, JSON.stringify({ cmds: [] }));
        for (const raw of queue) {
          const seq = Number(raw?.seq);
          if (!Number.isFinite(seq) || seq <= lastSeq) continue;
          lastSeq = seq;
          try {
            if (raw.cmd === 'import') importTemplate(raw);
            else if (raw.cmd === 'new' || raw.cmd === 'drop') {
              const id = String(raw.id || raw.item?.id || '');
              api.log(act(raw.cmd === 'new' ? 'open' : 'drop', items().find((item) => item.id === id)));
            }
          } catch (error) {
            api.log(t('模板库操作被拒绝：') + error.message);
          }
        }
      } catch (error) {
        api.log(t('模板库命令读取失败：') + error.message);
      }
    }

    timer = setInterval(tick, 300);
    timer.unref?.();
  },

  dispose() {
    if (timer) clearInterval(timer);
    timer = null;
  },
};
