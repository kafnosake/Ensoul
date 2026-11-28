import { parameterHint } from './tool-surface';

/** Runtime membership is computed from installed tools. Only authored rules belong in storage. */
export interface KitDefinition {
  key: string;
  label: string;
  type?: string;
  when?: string;
  tools: string[];
}
export type PluginKit = Pick<KitDefinition, 'key' | 'label' | 'type'>;
export interface KitTool {
  defaultKit?: PluginKit;
  name: string;
  plugin?: string;
  pluginLabel?: string;
  kits?: string[];
  hidden?: boolean;
  description?: string;
  parameters?: Record<string, unknown>;
}

const labels: Record<string, [string, string]> = {
  core: ['工作台', '内置工具'], base: ['工作台', '基本功能'], exec: ['工作台', '执行'], planner: ['协作', '任务调度'],
  art: ['创作', '美术出图'], canvas: ['创作', '无限画布'], design: ['创作', '设计'],
  copy: ['知识与复用', '文案与检索'],
  route: ['知识与复用', '归档会话'], ui: ['工作台', '界面与模板'],
  dev: ['工程', '开发与构建'], ops: ['工程', '运维与长任务'], release: ['工程', '版本发布'],
};

// Core tools have no plugin to contribute their own metadata.
const core: Record<string, string[]> = {
  base: ['list_dir','read_file','read_image','read_logs','use_skill','tool_find','tool_catalog','request_mode','refresh_turn'],
  dev: ['grep','glob','search','edit','write_file','run_command','build_project','start_project','stop_project','restart_project','project_status'],
  ui: ['describe_layout','component_declare','component_remove','component_clone'],
};
const familyOf = (s: KitTool) => s.plugin && s.name.includes('_') ? s.plugin + '/' + s.name.split('_', 1)[0] : '';
const descriptionLabel = (s: string) => s.split(/[：:。；;\n]/, 1)[0].trim().slice(0, 30);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function resolveKits(tools: KitTool[], rules: KitDefinition[] = []): KitDefinition[] {
  const specs = tools.filter(s => s.name && !s.hidden);
  const defs = new Map(rules.map(d => [d.key, d]));
  const membership = new Map<string, Set<string>>();
  const hints = new Map<string, string[]>();
  const defaults = new Map<string, PluginKit>();
  const ownerHints = new Map<string, string[]>();
  function learn(map: Map<string, string[]>, key: string, sample: string[]) {
    const previous = map.get(key);
    map.set(key, previous ? previous.filter(k => sample.includes(k)) : sample);
  }
  function add(key: string, name: string) {
    if (!key || key === 'all' || key.includes('*')) return;
    let members = membership.get(key);
    if (!members) membership.set(key, members = new Set());
    members.add(name);
  }
  const named = new Map<string, string[]>();
  const patterns: {key: string; re: RegExp}[] = [];
  for (const def of defs.values()) {
    if (def.key === 'all') continue;
    for (const name of def.tools) {
      if (name.includes('*')) {
        const parts = name.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        patterns.push({ key: def.key, re: new RegExp('^' + parts.join('.*') + '$') });
      } else {
        named.set(name, [...(named.get(name) || []), def.key]);
      }
    }
  }
  for (const spec of specs) {
    const family = familyOf(spec);
    // Repeated examples narrow inheritance to the kits all siblings share.
    const sample = spec.kits?.length ? spec.kits : named.get(spec.name);
    if (family && sample?.length) learn(hints, family, sample);
    if (spec.plugin && spec.kits?.length) learn(ownerHints, spec.plugin, spec.kits);
    if (spec.defaultKit?.key) defaults.set(spec.defaultKit.key, spec.defaultKit);
  }
  for (const spec of specs) {
    const pinned = named.get(spec.name) || [];
    for (const key of pinned) add(key, spec.name);
    for (const { key, re } of patterns) if (re.test(spec.name)) add(key, spec.name);
    const family = hints.get(familyOf(spec));
    if (spec.defaultKit?.key) add(spec.defaultKit.key, spec.name);
    const inherited = family ?? ownerHints.get(spec.plugin || '');
    const keys = spec.kits?.length ? spec.kits : inherited;
    if (keys?.length) {
      for (const key of keys) add(key, spec.name);
    } else if (spec.plugin && !spec.defaultKit?.key) {
      const key = 'plugin.' + spec.plugin;
      defaults.set(key, { key, label: descriptionLabel(spec.pluginLabel || '') || spec.plugin });
      add(key, spec.name);
    } else if (!spec.plugin && !pinned.length) {
      const key = Object.keys(core).find(k => core[k].includes(spec.name)) || 'core';
      add(defs.has(key) ? 'core' : key, spec.name);
    }
  }
  return Array.from(membership, ([key, members]) => {
    const def = defs.get(key);
    const meta = Object.hasOwn(labels, key) ? labels[key] : undefined;
    const plugin = defaults.get(key);
    return { key, type: def?.type || plugin?.type || meta?.[0] || (def ? '自定义' : '插件'),
      label: def?.label || plugin?.label || meta?.[1] || key, when: def?.when || '', tools: [...members].sort(compare) };
  }).sort((a, b) => compare(a.type, b.type) || compare(a.key, b.key));
}

/** Match all the search terms across the name, description and parameter names. */
export function searchTools(tools: KitTool[], query: string): KitTool[] {
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase();
  const phrase = normalize(query).trim();
  const terms = [...new Set(phrase.split(/[\s_./:-]+/u).filter(Boolean))];
  if (!terms.length) return [];
  const ranked = [];
  for (const tool of tools) {
    const name = normalize(tool.name);
    const fields = normalize([name, tool.description, ...Object.keys(tool.parameters?.properties || {})].join(' '));
    if (!terms.every(t => fields.includes(t))) continue;
    const nameHits = terms.filter(t => name.includes(t)).length;
    const tier = name === phrase || name === terms.join('_') ? 3 : name.includes(phrase) ? 2 : nameHits === terms.length ? 1 : 0;
    ranked.push({ tool, tier, nameHits, phraseHit: Number(fields.includes(phrase)) });
  }
  ranked.sort((a,b) => b.tier - a.tier || b.nameHits - a.nameHits || b.phraseHit - a.phraseHit || compare(a.tool.name,b.tool.name));
  return ranked.map(r => r.tool);
}

interface CatalogArgs { kit?: string; type?: string; keyword?: string; group?: string; offset?: number }
export function renderKitCatalog(kits: KitDefinition[], visible: KitTool[], args: CatalogArgs = {}): string {
  const byName = new Map(visible.map(s => [s.name, s]));
  const available = kits.map(k => ({ ...k, tools: k.tools.filter(n => byName.has(n)) })).filter(k => k.tools.length);
  const term = (s?: string) => String(s ?? '').trim().toLowerCase();
  const wanted = term(args.kit || args.group);
  const keyword = term(args.keyword);
  const type = term(args.type);
  let matches = type ? available.filter(k => term(k.type).includes(type)) : available;
  let listing = !!keyword;
  if (wanted) {
    const exact = matches.find(k => term(k.key) === wanted || term(k.label) === wanted);
    const byType = matches.filter(k => term(k.type) === wanted);
    const byLabel = exact ? [exact] : matches.filter(k => term(k.label).includes(wanted));
    if (!exact && byType.length) {
      matches = byType;
    } else if (byLabel.length) {
      matches = byLabel;
      listing ||= byLabel.length === 1;
    } else {
      matches = args.group ? matches.filter(k => term(k.type).includes(wanted)) : [];
    }
  }
  if (listing) {
    const names = new Set(matches.flatMap(k => k.tools));
    const rows = keyword ? searchTools([...names].map(n => byName.get(n)!), keyword).map(s => s.name) : [...names].sort(compare);
    if (!rows.length) return '当前面板没有匹配的工具。用 tool_catalog({}) 查看可用套件。';
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const page = rows.slice(offset, offset + 32).map(n => {
      const s = byName.get(n)!;
      const params = parameterHint(s.parameters, 'catalog') || '()';
      const desc = (s.description || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return n + params + ' ' + desc;
    });
    if (offset + page.length < rows.length) page.push('共 ' + rows.length + ' 项。同条件传 offset=' + (offset + page.length) + ' 继续。');
    return page.join('\n') || '已到这组工具的末尾。';
  }
  if (!matches.length) return '当前面板没有匹配的套件。用 tool_catalog({}) 查看可用套件。';
  const types = new Map<string, string[]>();
  for (const k of matches) {
    const key = k.type || '插件';
    if (!types.has(key)) types.set(key, []);
    types.get(key)!.push(k.label + ' [' + k.key + ']');
  }
  return [...types].map(([k, entries]) => k + '：' + entries.join('、')).join('\n') + '\n用 tool_catalog({kit:"套件标识"}) 查看该组工具和参数名。';
}
