const { requestPage } = require('./request');

const FETCH_MS = 25_000;
const SEARCH_MS = 12_000;
const MAX_CHARS = 60_000;
const PAGE_ACCEPT = 'text/html,text/plain,application/json;q=0.9,application/xml;q=0.8';
const SEARCH_ACCEPT = 'text/html,application/rss+xml,application/xml;q=0.9,application/json;q=0.9';

const SEARCH_SOURCES = [
  { name: t('必应'), url: (q) => 'https://cn.bing.com/search?q=' + encodeURIComponent(q) + '&format=rss' },
  { name: t('必应'), url: (q) => 'https://cn.bing.com/search?q=' + encodeURIComponent(q) },
  { name: 'DuckDuckGo', url: (q) => 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q) },
];

/** 去掉 CDATA / 标签 / 常见实体，留纯文本 */
function unesc(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&ensp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从一次搜索响应里提结果 —— 四种形状都认，认不出就回空表：
 *   JSON（自带搜索服务）/ RSS（必应 format=rss）/ 必应 HTML（li.b_algo）/ DuckDuckGo HTML
 * 每种都只取"标题 + 链接 + 摘要"三样。
 */
function parseHits(body, type, count) {
  const hits = [];
  const add = (title, url, snippet) => {
    if (hits.length >= count || !url) return;
    try {
      const parsed = new URL(String(url).replaceAll('&amp;', '&').trim());
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
      hits.push({ title: unesc(title).slice(0, 250), url: parsed.href, snippet: unesc(snippet) });
    } catch {
      // Ignore malformed or non-web links in search output.
    }
  };

  // 1) JSON —— 自带的搜索服务/接口
  if (/json/i.test(type) || /^\s*[{[]/.test(body)) {
    try {
      const j = JSON.parse(body);
      const list = Array.isArray(j) ? j : j.results || j.items || j.data || [];
      for (const it of list.slice(0, count)) {
        add(it.title || it.name, it.url || it.link || it.href, it.snippet || it.summary || it.description || it.text);
      }
      if (hits.length) return hits;
    } catch {
      /* 不是 JSON，往下走 */
    }
  }

  // 2) RSS / Atom —— 必应 /search?format=rss 走这条
  if (/<(rss|feed|channel)[\s>]/i.test(body)) {
    for (const m of body.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const b = m[1];
      add(
        (/<title>([\s\S]*?)<\/title>/.exec(b) || [])[1] || '',
        (/<link>([\s\S]*?)<\/link>/.exec(b) || [])[1] || '',
        (/<description>([\s\S]*?)<\/description>/.exec(b) || [])[1] || '',
      );
      if (hits.length >= count) break;
    }
    if (hits.length) return hits;
  }

  // 3) 必应 HTML
  if (/b_algo/.test(body)) {
    for (const m of body.matchAll(/<li class="b_algo"[\s\S]*?(?=<li class="b_algo"|<\/ol>|<\/main>|$)/g)) {
      const b = m[0];
      const h2 = (/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(b) || [])[1] || '';
      if (!h2) continue;
      add(
        h2,
        (/<a[^>]+href="(https?:\/\/[^"]+)"/.exec(h2) || [])[1] || '',
        (/<div class="b_caption"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/.exec(b) || [])[1] ||
          (/<p[^>]*>([\s\S]*?)<\/p>/.exec(b) || [])[1] ||
          '',
      );
      if (hits.length >= count) break;
    }
    if (hits.length) return hits;
  }

  // 4) DuckDuckGo HTML（兜底：留着原来那套正则，能连上它时照旧好用）
  if (/result__a/.test(body)) {
    const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snip = [...body.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => unesc(m[1]));
    let m;
    let i = 0;
    while ((m = re.exec(body)) && hits.length < count) {
      let href = m[1];
      const uddg = /[?&]uddg=([^&]+)/.exec(href);
      try { if (uddg) href = decodeURIComponent(uddg[1]); } catch { continue; }
      add(m[2], href, snip[i] || '');
      i += 1;
    }
  }

  return hits;
}

/**
 * 把命中的几条拼成模型读得懂的清单 —— 各来源共用同一种形状。
 * 有了它，换搜索源就不用再动渲染那一坨：DeepSeek、必应、DDG 产出的都是 { title, url, snippet }。
 */
function renderHits(q, hits, source) {
  return (
    '「' + q + t('」的搜索结果（') + hits.length + t(' 条，来源 ') + source + '）：\n\n' +
    hits
      .map((h, n) => {
        const snip = h.snippet ? (h.snippet.length > 600 ? h.snippet.slice(0, 600) + '…' : h.snippet) : '';
        return (n + 1) + '. ' + (h.title || t('(无标题)')) + '\n   ' + h.url + (snip ? '\n   ' + snip : '');
      })
      .join('\n\n')
  );
}

/** 把 HTML 剥成能读的正文。不追求完美排版，只求"人能看懂、模型不用猜标签" */
function htmlToText(html) {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').trim();
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n· ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

module.exports = {
  name: 'web',
  description: t('联网：抓网页/接口正文（web_fetch）、搜关键词（web_search）'),

  params: {
    searchUrl: {
      type: 'text',
      default: '',
      label: t('自定义搜索网址'),
      hint: t('留空使用必应和 DuckDuckGo。也可填写包含 {query} 的公网 HTTPS 网址，用 {count} 表示条数。配置后仅向该服务发送搜索。'),
    },
  },

  setup(api) {
    api.addTool(
      {
        name: 'web_fetch',
        kits: ['copy'],
        level: 'read',
        description: t('读取已知公网网址的正文。支持 HTML、纯文本和 JSON。'),
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: t('完整的 HTTP 或 HTTPS 网址') },
            max_chars: { type: 'number', description: t('正文字符上限，默认 12000，最多 60000') },
          },
          required: ['url'],
        },
      },
      async (args, ctx) => {
        const url = String(args?.url || '').trim();
        if (!/^https?:\/\//i.test(url)) return t('请输入完整的 HTTP 或 HTTPS 网址。');
        const cap = Math.trunc(Math.min(MAX_CHARS, Math.max(500, Number(args?.max_chars) || 12_000)));
        try {
          const page = await requestPage(url, PAGE_ACCEPT, FETCH_MS, ctx?.signal);
          if (!page.ok) return `${page.url} · HTTP ${page.status}`;
          let title = '';
          let body = page.body;
          if (/json/i.test(page.type)) {
            try {
              body = JSON.stringify(JSON.parse(body), null, 2);
            } catch {
              // Keep the original response if the declared JSON is malformed.
            }
          } else if (/html|xml/i.test(page.type) || (!page.type && /^\s*</.test(body))) {
            const parsed = htmlToText(body);
            title = unesc(parsed.title).slice(0, 250);
            body = parsed.text;
          } else if (page.type && !/^text\//i.test(page.type)) {
            return t('该网址的响应格式暂不支持读取正文。');
          }
          const heading = [page.url, title, `${body.length} ${t('字符')}`].filter(Boolean).join('\n');
          const excerpt = body.slice(0, cap) || t('这个页面没有可读正文。');
          return heading + '\n\n' + excerpt + (body.length > cap ? '\n\n' + t('正文已截断，可调大 max_chars 重试。') : '');
        } catch (error) {
          return t('抓取失败：') + (error?.message || error);
        }
      },
    );

    api.addTool(
      {
        name: 'web_search',
        kits: ['copy'],
        level: 'read',
        description: t('搜公开网页，返回标题、链接和摘要。默认不需要密钥。'),
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            count: { type: 'number', description: t('要几条结果，默认 6，上限 10') },
          },
          required: ['query'],
        },
      },
      async (args, ctx) => {
        const query = String(args?.query || '').trim();
        if (!query) return t('web_search 需要 query。');
        const count = Math.trunc(Math.min(10, Math.max(1, Number(args?.count) || 6)));
        const custom = String(api.param('searchUrl') || '').trim();
        if (custom && (!custom.startsWith('https://') || !custom.includes('{query}'))) {
          return t('自定义搜索需要包含 {query} 的公网 HTTPS 网址。');
        }
        const sources = custom ? [{
          name: t('自定义源'),
          url: (q) => custom.replaceAll('{query}', encodeURIComponent(q)).replaceAll('{count}', String(count)),
        }] : SEARCH_SOURCES;
        const failures = [];
        for (const source of sources) {
          if (ctx?.signal?.aborted) return t('已取消网页搜索。');
          try {
            const result = await requestPage(source.url(query), SEARCH_ACCEPT, SEARCH_MS, ctx?.signal);
            if (!result.ok) {
              failures.push(`${source.name} · HTTP ${result.status}`);
              continue;
            }
            const hits = parseHits(result.body, result.type, count);
            if (hits.length) return renderHits(query, hits, source.name);
            failures.push(source.name + t('：没有可用的搜索结果'));
          } catch (error) {
            failures.push(source.name + '：' + (error?.message || error));
          }
        }
        return t('搜索未取得结果。') + '\n' + failures.join('\n');
      },
    );
  },
};
