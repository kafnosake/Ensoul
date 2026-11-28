/**
 * 让助手能调插件的参数 —— 一个只挂工具、不带面板的插件。
 *
 * 为什么"改参数"这件事要有个插件：参数这套机制（声明、校验、落盘、改完让插件重新
 * setup）住在核心，因为插件跑在主进程、够得着那里；但**给模型一个改参数的入口**是
 * 一个工具，工具该长在插件里 —— 核心的工具表越短，每一轮的提示词越便宜。
 *
 * 它自己不认识任何具体插件：
 *   清单  api.allParams()          —— 核心把声明和当前值一起递过来
 *   改值  api.setPluginParam(...)  —— 和设置面板里那些控件最终走的是同一份校验
 *
 * 于是"用户点着改"和"助手一句话改"永远是同一份值、同一套规则，不分两套。
 */

const fmt = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

/** 工具来的值都是字符串，按声明转成该有的类型 —— 核心还会再校验一次 */
function parse(decl, raw) {
  if (typeof raw !== 'string') return raw;
  const s = raw.trim();
  if (decl.type === 'number') return Number(s);
  if (decl.type === 'bool') return !(s === '' || s === '0' || s === 'false' || s === 'no' || s === 'off');
  return raw;
}

/** 一个插件的参数摊成几行：值、默认值（改过才标）、范围、选项、说明 */
function show(p) {
  const lines = p.params.map((d) => {
    const cur = p.values[d.key];
    const bits = [];
    if (d.type === 'number' && (d.min !== undefined || d.max !== undefined)) {
      bits.push(`${d.min !== undefined ? d.min : '-∞'}–${d.max !== undefined ? d.max : '∞'}`);
    }
    if (d.type === 'select') bits.push(`可选 ${d.options.map((o) => o.value).join(' | ')}`);
    if (d.hint) bits.push(d.hint);
    const changed = cur !== d.default ? `（默认 ${fmt(d.default)}）` : '';
    return `  · ${d.key} = ${fmt(cur)}${changed} — ${d.label}${bits.length ? `（${bits.join('；')}）` : ''}`;
  });
  return `${p.name}${p.enabled ? '' : '［已停用］'} —— ${p.description || '（没写说明）'}\n${lines.join('\n')}`;
}

/** 展开一个插件的完整契约：面板 / 工具 / 参数 / 状态与命令文件 */
function detail(s, withTools) {
  const out = [];
  out.push(`# ${s.name}${s.enabled ? '' : '［已停用］'}`);
  if (s.description) out.push(s.description);
  out.push(`位置：${s.dir}（${s.source}）`);

  if (s.panel) {
    const p = s.panel;
    out.push(
      `\n## 面板\nkind: ${p.kind}` +
        (p.aliases && p.aliases.length ? `（旧名 ${p.aliases.join(' / ')} 也认）` : '') +
        `\nbody: ${p.body || 'messages'}${p.floatBare ? '；floatBare（浮起来只有实心件吃鼠标）' : ''}` +
        (p.keepAlive ? '；keepAlive（切走不卸载）' : '')
    );
  } else {
    out.push('\n## 面板\n（没有自带面板，纯后台插件）');
  }

  out.push(`\n## 工具（${s.tools.length}）`);
  if (!s.tools.length) out.push('（没有注册工具）');
  for (const t2 of s.tools) {
    const tag = [
      t2.kits && t2.kits.length ? `套件 ${t2.kits.join(',')}` : '',
      t2.level ? `level ${t2.level}` : '',
      t2.scope && t2.scope.length ? `只在 ${t2.scope.join('/')} 面板` : '',
    ].filter(Boolean);
    out.push(`· ${t2.name}${tag.length ? `［${tag.join('；')}］` : ''}\n  ${t2.description || '（没写说明）'}`);
  }
  if (withTools) out.push('（参数表要看完整签名，读 addTool 的 parameters —— 这里不重复一遍省空间）');

  out.push(`\n## 可调参数（${s.params.length}）`);
  if (!s.params.length) out.push('（不声明参数 —— 不能通过 plugin_params 改它）');
  for (const d of s.params) {
    const cur = s.values[d.key];
    const range = d.type === 'number' ? ` ${d.min ?? '-∞'}–${d.max ?? '∞'}` : '';
    out.push(`· ${d.key} = ${fmt(cur)}（${d.type}${range}）— ${d.label}${d.hint ? `：${d.hint}` : ''}`);
  }

  const pr = s.protocol;
  if (!pr) {
    out.push(
      '\n## 接口契约\n（这个插件还没声明 protocol —— 状态/命令文件只能去读它的 index.js；' +
        '给它补一份是值得的，见 docs/plugin-spec.md §3-8）'
    );
    return out.join('\n');
  }
  if (pr.summary) out.push(`\n## 接口契约\n${pr.summary}`);
  else out.push('\n## 接口契约');
  if (pr.state) out.push(`状态文件（插件写、面板读）：${pr.state}`);
  if (pr.cmd) out.push(`命令文件（面板写、插件读）：${pr.cmd}（每条命令必须带 panelId + 递增 seq）`);
  if (pr.commands) {
    out.push('认这些命令：');
    for (const [c, a] of Object.entries(pr.commands)) {
      const args = Object.entries(a || {});
      out.push(`· ${c}${args.length ? `（${args.map(([k, v]) => `${k}: ${v}`).join('，')}）` : '（无参数）'}`);
    }
  }
  if (pr.fields && pr.fields.length) out.push(`状态里的字段：\n${pr.fields.map((f) => `· ${f}`).join('\n')}`);
  if (pr.notes && pr.notes.length) out.push(`注意：\n${pr.notes.map((f) => `· ${f}`).join('\n')}`);
  return out.join('\n');
}

module.exports = {
  name: 'plugin-kit',
  description: t('给助手上两个工具：plugin_params 看/改插件参数，plugin_spec 看插件的接口契约'),

  setup(api) {
    api.addTool(
      {
        name: 'plugin_params', kits: ['ui'],
        description:
          t('看和改插件的可调参数。插件会声明若干参数（时长、上限、开关、提示词片段……），') +
          t('这里能列出来并改掉；改完那个插件会**重新准备**一次，新值从下一次工具调用起生效。') +
          t('插件没声明参数时列表是空的 —— 那种插件就是没有可调的东西。'),
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'set', 'reset'],
              description: t('list = 看全部（默认）；set = 改一条；reset = 恢复默认'),
            },
            plugin: { type: 'string', description: t('插件名（set / reset 必填，如 pomodoro）') },
            key: { type: 'string', description: t('参数名（set / reset 必填，如 work）') },
            value: { type: 'string', description: t('新值（set 必填）。开关写 true / false，数字直接写数字') },
          },
          required: ['action'],
        },
        level: 'write',
      },
      (args) => {
        const list = api.allParams();
        const action = String((args && args.action) || 'list');

        if (action === 'list') {
          if (!list.length) return t('当前没有插件声明可调参数。');
          return `插件的可调参数（${list.length} 个插件）：\n\n${list.map(show).join('\n\n')}`;
        }

        const name = String((args && args.plugin) || '').trim();
        const key = String((args && args.key) || '').trim();
        const p = list.find((x) => x.name === name);
        if (!p) {
          const names = list.map((x) => x.name).join('、');
          return `没有这个插件：${name || '(没填)'}\n有参数的插件：${names || '（一个都没有）'}`;
        }
        const decl = p.params.find((d) => d.key === key);
        if (!decl) return `插件 ${name} 没有参数 ${key || '(没填)'}\n它有：${p.params.map((d) => d.key).join('、')}`;

        const before = p.values[key];
        const next = action === 'reset' ? null : parse(decl, args && args.value);
        const r = api.setPluginParam(name, key, next);
        if (!r || !r.ok) return `没改成：${(r && r.error) || '未知原因'}`;

        const after = (api.allParams().find((x) => x.name === name) || { values: {} }).values[key];
        if (before === after) return `${name}.${key} 本来就是 ${fmt(after)}，没动它。`;
        return `${name}.${key}：${fmt(before)} → ${fmt(after)}（${action === 'reset' ? '已恢复默认' : '已改'}）。\n参数改完那个插件会重新准备一次，下一次用它就是新值。`;
      },
    );

    api.log(t('就绪：plugin_params 工具（看 / 改插件参数）'));

    /**
     * 第二个工具：**看插件的接口契约**。
     *
     * 为什么和 plugin_params 分开而不是塞进同一个：一个是「改值」，一个是「看形状」。
     * 合成一个的话，"我只想知道 git 面板能发什么命令"也会被带着看一遍所有参数。
     *
     * 为什么是"按需取"而不是写进系统提示：几十个插件的契约按轮计价，
     * 还会把稳定前缀打掉（缓存全废）。所以这里只给**清单**，要细节再取一份。
     */
    api.addTool(
      {
        name: 'plugin_spec', kits: ['ui'], level: 'read',
        description:
          t('看插件的接口契约：它有什么工具、接受哪些命令、状态/命令文件长什么样、参数什么形状。') +
          t('不给 name 就是清单（一行一个插件）；给了 name 就展开那一个的全部细节。') +
          t('要操作或改造某个插件、又不知道它的接口时用它，别去翻 index.js。'),
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: t('插件名，如 git / pomodoro / comfyui；不填 = 列清单') },
            tools: { type: 'boolean', description: t('展开时要不要带上每个工具的参数表（默认不带，省空间）') },
          },
        },
        level: 'read',
      },
      (args) => {
        const specs = typeof api.pluginSpecs === 'function' ? api.pluginSpecs() : [];
        if (!specs.length) return t('没有装载任何插件。');

        const want = String((args && args.name) || '').trim();
        if (!want) {
          const lines = specs
            .filter((s) => s.enabled)
            .map((s) => {
              const bits = [];
              if (s.panel) bits.push(`面板 ${s.panel.kind}`);
              if (s.tools.length) bits.push(`工具 ${s.tools.map((t2) => t2.name).join('/')}`);
              if (s.protocol && s.protocol.commands) bits.push(`命令 ${Object.keys(s.protocol.commands).join('/')}`);
              if (s.params.length) bits.push(`${s.params.length} 个参数`);
              if (s.protocol) bits.push('有契约');
              return `· ${s.name} —— ${s.description || '（没写说明）'}${bits.length ? `\n    ${bits.join('；')}` : ''}`;
            });
          return (
            `已装载插件（${lines.length} 个）：\n\n${lines.join('\n')}\n\n` +
            t('要看某一个的完整契约：plugin_spec({ name: "git" })。')
          );
        }

        const s = specs.find((x) => x.name === want) || specs.find((x) => x.name.toLowerCase() === want.toLowerCase());
        if (!s) {
          return `没有这个插件：${want}\n已装载：${specs.filter((x) => x.enabled).map((x) => x.name).join('、')}`;
        }

        return detail(s, Boolean(args && args.tools));
      },
    );

    api.log(t('就绪：plugin_spec 工具（看插件接口契约）'));
  },
};
