const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const IDLE_MS = 10 * 60_000;
const DIGEST = `(() => {
  const raw = document.body?.innerText || '';
  return { title: document.title, url: location.href, size: raw.length, text: raw.trim().slice(0, 5000) };
})()`;

function sideTabs(panel) {
  const tabs = Array.isArray(panel.sideTabs) ? panel.sideTabs : [];
  if (panel.sideView !== 'browser' || tabs.some((tab) => tab.kind === 'browser')) return tabs;
  return [...tabs, { id: 't-browser', kind: 'browser', url: panel.sideUrl || '' }];
}

module.exports = {
  name: 'browser',
  description: t('内置浏览器，支持在右栏、面板或离屏会话中打开网页'),

  panel: {
    kind: 'browser',
    label: t('浏览器'),
    title: t('浏览器'),
    hint: t('在工作台中浏览网页'),
    body: 'web',
    keepAlive: true,
  },

  setup(api) {
    const workspace = api.workspace;
    const host = () => globalThis.__ensoulBrowserHost;
    const sessions = new Map();
    const preferred = new Map();
    const drop = (panelId) => {
      const entry = sessions.get(panelId);
      if (!entry) return false;
      sessions.delete(panelId);
      clearTimeout(entry.timer);
      if (!entry.win.isDestroyed()) entry.win.destroy();
      return true;
    };
    const touch = (entry) => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => drop(entry.panelId), IDLE_MS);
      entry.timer.unref();
    };
    const state = {
      workspace,
      preferred,
      getHeadless(panelId) {
        const entry = sessions.get(panelId);
        if (!entry || entry.win.isDestroyed()) return null;
        touch(entry);
        return entry.win.webContents;
      },
      dispose() {
        for (const panelId of sessions.keys()) drop(panelId);
      },
    };
    globalThis.__ensoulBrowserState = state;

    function openInSide(panel, url) {
      const tabs = sideTabs(panel);
      const existing = tabs.find((tab) => tab.kind === 'browser' && tab.url === url);
      const tab = existing || { id: `browser:${createHash('sha256').update(url).digest('hex').slice(0, 20)}`, kind: 'browser', url };
      api.patchPanel(panel.id, {
        sideTabs: existing ? tabs : [...tabs, tab],
        sideActive: tab.id,
        sideView: 'browser',
        sideUrl: url,
      });
      api.activatePanel(panel.id);
      preferred.set(panel.id, { panelId: panel.id, tabId: tab.id });
      return t('已在右栏打开网页：') + url;
    }

    function openInPanel(panelId, title, url) {
      const panels = api.panels();
      const own = panels.find((item) => item.id === panelId && item.kind === 'browser');
      const previous = preferred.get(panelId);
      const reusable = previous?.tabId === undefined && panels.find(
        (item) => item.id === previous?.panelId && item.kind === 'browser',
      );
      const existing = own || reusable;
      const target = existing || api.createPanel({
        kind: 'browser',
        title: title || t('浏览器'),
        spec: { body: 'web', text: url, actions: [], fields: [], systemPrompt: '' },
      });
      if (existing) {
        api.patchPanel(existing.id, { spec: { ...existing.spec, text: url }, ...(title ? { title } : {}) });
        api.showPanel(existing.id);
      }
      api.activatePanel(target.id);
      preferred.set(panelId, { panelId: target.id });
      return t('已在浏览器面板打开网页：') + url + '\n' + t('浏览器面板 ID：') + target.id;
    }

    async function openHeadless(panelId, url, signal) {
      let entry = sessions.get(panelId);
      if (!entry || entry.win.isDestroyed()) {
        const key = createHash('sha256').update(workspace + '\0' + panelId).digest('hex').slice(0, 24);
        const win = host().createHeadless(key);
        entry = { panelId, win, timer: null };
        sessions.set(panelId, entry);
        win.once('closed', () => {
          if (sessions.get(panelId)?.win === win) drop(panelId);
        });
      }
      touch(entry);
      preferred.set(panelId, { headless: true });
      const wc = entry.win.webContents;
      const controller = new AbortController();
      const deadline = AbortSignal.timeout(20_000);
      const combined = AbortSignal.any([deadline, controller.signal, ...(signal ? [signal] : [])]);
      try {
        combined.throwIfAborted();
        const reading = (async () => {
          await wc.loadURL(url);
          return wc.executeJavaScriptInIsolatedWorld(1001, [{ code: DIGEST }], false);
        })();
        const expired = delay(21_000, undefined, { signal: combined, ref: false });
        const page = await Promise.race([reading, expired]);
        return [page.title || t('(无标题)'), page.url, '', page.text || t('这个页面没有可读正文。'),
          page.size > page.text.length ? t('正文已截断。') : ''].filter(Boolean).join('\n');
      } catch (error) {
        if (combined.aborted && !wc.isDestroyed()) wc.stop();
        return t('离屏打开失败：') + (error?.message || error);
      } finally {
        controller.abort();
      }
    }

    const sideHost = (panelId) => api.panels().find(
      (item) => item.id === panelId && !item.hidden && !item.widget && !item.float,
    );
    api.addTool(
      {
        name: 'browser_open',
        level: 'write',
        kits: ['ui'],
        description: t('在内置浏览器打开 HTTP 或 HTTPS 网页。默认离屏并返回正文。用户要看时可挂到右栏，或按要求打开独立面板。'),
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: t('要打开的网址') },
            mode: { type: 'string', enum: ['headless', 'side', 'panel'] },
            title: { type: 'string', description: t('独立浏览器面板的标题') },
            close: { type: 'boolean', description: t('关闭当前面板的离屏网页') },
          },
        },
      },
      async (args, ctx) => {
        const panelId = String(ctx?.panelId || '');
        if (!panelId || !host()) return t('当前会话没有可用的浏览器宿主。');
        if (args?.close) {
          if (preferred.get(panelId)?.headless) preferred.delete(panelId);
          return drop(panelId) ? t('已关闭离屏网页。') : t('当前面板没有离屏网页。');
        }
        const url = host().normalizeUrl(args?.url);
        if (!url) return t('请输入有效的 HTTP 或 HTTPS 网址。');
        ctx?.signal?.throwIfAborted();
        if (args?.mode === 'panel') return openInPanel(panelId, String(args?.title || '').trim(), url);
        if (args?.mode === 'side') {
          const panel = sideHost(panelId);
          if (panel) return openInSide(panel, url);
          return t('当前面板无法显示右栏，已改用离屏。') + '\n' + await openHeadless(panelId, url, ctx?.signal);
        }
        return openHeadless(panelId, url, ctx?.signal);
      },
    );

    api.addCommand({ id: 'browser', label: t('在浏览器打开'), hint: t('/browser <网址>') }, (args, ctx) => {
      const url = host()?.normalizeUrl(args);
      if (!url) return t('用法：/browser <网址>');
      const panelId = String(ctx?.panelId || '');
      const panel = sideHost(panelId);
      return panel ? openInSide(panel, url) : openInPanel(panelId, '', url);
    });
  },

  dispose() {
    globalThis.__ensoulBrowserState?.dispose();
    delete globalThis.__ensoulBrowserState;
  },
};
