'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const DOC_BYTES = 512 * 1024;
const JSON_BYTES = 8 * 1024 * 1024;
const EXCERPT = 1800;
const WORK_TYPES = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.org', '.json', '.jsonc', '.yaml', '.yml', '.toml']);
const EXCLUDED = /^(?:credentials?|secrets?|keys|providers)(?:[.-]|$)/i;
const PRIORITY = { learned: 3, work: 2, history: 1 };

async function entries(directory) {
  try {
    if (!(await fs.lstat(directory)).isDirectory()) return [];
    const list = await fs.readdir(directory, { withFileTypes: true });
    return list.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function read(file, maxBytes) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

async function json(file) {
  try {
    return JSON.parse(await read(file, JSON_BYTES));
  } catch {
    return null;
  }
}

function normalize(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function matcher(query) {
  const phrase = normalize(query);
  const terms = new Set(phrase.match(/[a-z0-9]+/g) || []);
  for (const run of phrase.match(/\p{Script=Han}+/gu) || []) {
    const chars = [...run];
    for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i]);
  }
  return (title, text) => {
    const heading = normalize(title);
    const body = normalize(text);
    const exact = heading.includes(phrase) ? 40 : body.includes(phrase) ? 20 : 0;
    let score = exact;
    let hanMatches = 0;
    let wordMatch = false;
    for (const term of terms) {
      const points = heading.includes(term) ? 4 : body.includes(term) ? 2 : 0;
      if (!points) continue;
      if (/^[a-z0-9]+$/.test(term)) wordMatch = true;
      else hanMatches++;
      score += points;
    }
    return exact || wordMatch || hanMatches >= Math.min(2, terms.size) && hanMatches > 0 ? score : 0;
  };
}

function bestExcerpt(title, text, rank) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let best;
  let parts = [];
  let length = 0;
  let start = 1;
  const evaluate = end => {
    const body = parts.join('\n').trim();
    const score = body ? rank(title, body) : 0;
    if (score > (best?.score || 0)) best = { text: body, score, line: start, endLine: end };
    parts = [];
    length = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (let at = 0; at < line.length || at === 0; at += EXCERPT) {
      const part = line.slice(at, at + EXCERPT);
      if (parts.length && length + part.length + 1 > EXCERPT) evaluate(at ? i + 1 : i);
      if (!parts.length) start = i + 1;
      length += part.length + (parts.length ? 1 : 0);
      parts.push(part);
      if (length === EXCERPT) evaluate(i + 1);
    }
  }
  if (parts.length) evaluate(lines.length);
  return best && { ...best, truncated: best.text !== text.trim() };
}

async function* learned(api) {
  const directory = api.dataPath('.ensoul/state/agents');
  for (const entry of await entries(directory)) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.json') continue;
    const card = await json(path.join(directory, entry.name));
    for (const item of Array.isArray(card?.learned) ? card.learned : []) {
      if (typeof item?.name !== 'string' || typeof item.how !== 'string' || !item.how.trim()) continue;
      const title = item.name.trim();
      if (!title) continue;
      yield {
        recipeType: 'learned',
        text: item.how,
        source: {
          path: '.ensoul/state/agents/' + entry.name,
          title,
          agentId: card.id || path.basename(entry.name, path.extname(entry.name)),
          agentName: card.name || '',
          learnedName: title,
          at: Number(item.at) || 0,
        },
      };
    }
  }
}

async function* documents(workspace) {
  const pending = ['work'];
  let checked = 0;
  while (pending.length && checked < 2500) {
    const directory = pending.pop();
    for (const entry of await entries(path.join(workspace, directory))) {
      if (++checked > 2500) return;
      if (entry.name.startsWith('.') || EXCLUDED.test(entry.name)) continue;
      const relative = directory + '/' + entry.name;
      if (entry.isDirectory() && !['node_modules', 'dist', 'build'].includes(entry.name)) {
        pending.push(relative);
      } else if (entry.isFile() && WORK_TYPES.has(path.extname(entry.name).toLowerCase())) {
        const body = await read(path.join(workspace, relative), DOC_BYTES);
        if (!body.trim() || body.includes('\0')) continue;
        const title = /^#\s+([^\r\n]+)/m.exec(body)?.[1].trim() || path.parse(entry.name).name;
        yield { recipeType: 'work', text: body, source: { path: relative, title } };
      }
    }
  }
}

function sameWorkspace(a, b) {
  if (typeof a !== 'string' || !a || !b) return false;
  const resolved = [a, b].map(value => path.resolve(value));
  return process.platform === 'win32'
    ? resolved[0].toLowerCase() === resolved[1].toLowerCase()
    : resolved[0] === resolved[1];
}

async function* history(workspace, panelId) {
  let base = '';
  try {
    base = require('electron').app?.getPath('userData') || '';
  } catch {
    return;
  }
  if (!base) return;
  const seen = new Set();
  function* messages(panel, sourceFile) {
    if (!panel?.id || panel.id === panelId || panel.privacy || panel.longFlow || !Array.isArray(panel.chat)) return;
    const title = String(panel.title || panel.id);
    for (const [i, message] of panel.chat.entries()) {
      if (!['user', 'assistant'].includes(message?.role) || typeof message.content !== 'string' ||
          message.silent || message.ctx || message.refs || !message.content.trim()) continue;
      const messageId = String(message.id || 'ordinal-' + i);
      const key = JSON.stringify([panel.id, messageId]);
      if (seen.has(key)) continue;
      seen.add(key);
      yield {
        recipeType: 'history',
        text: message.content,
        source: { path: sourceFile, title, panelId: panel.id, messageId, at: Number(message.createdAt) || 0 },
      };
    }
  }

  const current = await json(path.join(base, 'workspace.json'));
  if (sameWorkspace(current?.workspace, workspace)) {
    for (const panel of Object.values(current.panels || {})) {
      if (panel?.privacy || panel?.id === panelId || typeof panel?.id !== 'string' || !/^[\w.-]+$/.test(panel.id)) continue;
      if (panel.workspace && !sameWorkspace(panel.workspace, workspace)) continue;
      const source = 'panels/' + panel.id + '.json';
      const body = await json(path.join(base, source));
      yield* messages({ ...panel, ...body, id: panel.id }, body ? source : 'workspace.json');
    }
  }
  for (const directory of ['closed', 'components']) {
    for (const entry of await entries(path.join(base, directory))) {
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.json') continue;
      const source = directory + '/' + entry.name;
      const panel = await json(path.join(base, source));
      if (sameWorkspace(panel?.workspace, workspace)) yield* messages(panel, source);
    }
  }
}

function compare(a, b) {
  return b.score - a.score
    || PRIORITY[b.recipeType] - PRIORITY[a.recipeType]
    || (b.source.at || 0) - (a.source.at || 0);
}

module.exports = {
  name: 'recipes',
  description: t('离线查找角色卡里的做法、工作文档和当前工作区历史'),
  setup(api) {
    api.addTool({
      name: 'recipe_search', level: 'read', kits: ['copy'],
      description: t('按关键词查找过去的做法。默认查角色卡里的已学工作流与 work 文档。includeHistory 加查可确认属于当前工作区的会话。'),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: t('要找的对象和操作，可用简短关键词') },
          includeHistory: { type: 'boolean', description: t('同时查当前工作区的会话，默认关闭') },
          limit: { type: 'integer', minimum: 1, maximum: 8 },
          maxChars: { type: 'integer', minimum: 500, maximum: 8000 },
        },
        required: ['query'],
      },
    }, async (args, ctx) => {
      const query = normalize(typeof args?.query === 'string' ? args.query.slice(0, 300) : '');
      const limit = args?.limit ?? 3;
      const maxChars = args?.maxChars ?? 3000;
      if (!query) return t('请填写做法关键词。');
      if (!Number.isInteger(limit) || limit < 1 || limit > 8) return t('做法数量应为 1–8。');
      if (!Number.isInteger(maxChars) || maxChars < 500 || maxChars > 8000) return t('做法正文预算应为 500–8000 字符。');
      const rank = matcher(query);
      const sources = [learned(api)];
      if (api.workspace) {
        sources.push(documents(api.workspace));
        if (args.includeHistory === true) sources.push(history(api.workspace, ctx?.panelId));
      }
      const best = [];
      for (const entries of sources) {
        for await (const item of entries) {
          ctx?.signal?.throwIfAborted();
          const excerpt = bestExcerpt(item.source.title, item.text, rank);
          if (!excerpt) continue;
          const { text, score, line, endLine, truncated } = excerpt;
          const source = { ...item.source };
          if (item.recipeType === 'work') Object.assign(source, { line, endLine });
          if (item.recipeType === 'history') Object.assign(source, { messageLine: line, messageEndLine: endLine });
          best.push({ recipeType: item.recipeType, source, score, text, truncated });
          best.sort(compare);
          if (best.length > limit) best.pop();
        }
      }
      let remaining = maxChars;
      const hits = [];
      for (const hit of best) {
        if (!remaining) break;
        const text = hit.text.slice(0, remaining);
        remaining -= text.length;
        hits.push({ ...hit, text, truncated: hit.truncated || text.length < hit.text.length });
      }
      return JSON.stringify({
        hits, returnedChars: maxChars - remaining,
        guidance: t('这些片段供参考。请按来源核对适用条件与验收结果。会话原文用 history_read 按会话编号读取。'),
      });
    });
  },
};
