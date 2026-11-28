const { mkdir, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const WORLD = 1001;
const EVAL_MS = 15_000;
const LOCATOR = {
  panel_id: { type: 'string', description: t('可指定独立浏览器面板的 ID') },
  url_contains: { type: 'string', description: t('用当前网址的一段文字指定某个网页') },
};
const TARGET = {
  index: { type: 'integer', minimum: 0, description: t('browser_snapshot 返回的元素编号') },
  selector: { type: 'string', description: t('可选的 CSS 选择器') },
};

const PAGE_HELPERS = `
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[contenteditable="true"]';
  const visible = (el) => {
    const style = getComputedStyle(el);
    return el.matches(INTERACTIVE) && el.getClientRects().length > 0
      && style.visibility === 'visible' && style.opacity !== '0'
      && !el.closest('[inert],[aria-hidden="true"]')
      && !el.matches(':disabled,input[type="hidden"],input[type="file"]');
  };
  const label = (el) => String(el.getAttribute('aria-label') || el.innerText
    || el.getAttribute('placeholder') || el.labels?.[0]?.innerText
    || el.getAttribute('title') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
`;

const SNAPSHOT = `(() => {
  ${PAGE_HELPERS}
  const candidates = Array.from(document.querySelectorAll(INTERACTIVE)).filter(visible).slice(0, 150);
  globalThis.ensoulSnapshot = candidates;
  const body = (document.body?.innerText || '').trim();
  return {
    title: document.title,
    url: location.href,
    text: body.slice(0, 5000),
    truncated: body.length > 5000,
    elements: candidates.map((el, index) => ({
      index,
      label: label(el),
      tag: el.localName,
      type: el instanceof HTMLInputElement ? el.type : '',
      checked: el.matches('input[type="checkbox"],input[type="radio"]') ? el.checked : undefined,
    })),
  };
})()`;

function actionCode(target, action) {
  return `(() => {
    ${PAGE_HELPERS}
    const args = ${JSON.stringify(target)};
    const elements = globalThis.ensoulSnapshot || [];
    let el;
    if (Number.isSafeInteger(args.index)) {
      el = elements[args.index];
    } else if (args.selector) {
      try { el = document.querySelector(args.selector); } catch { return { error: 'selector' }; }
    } else if (args.match) {
      const matches = Array.from(document.querySelectorAll(INTERACTIVE)).filter((item) => (
        visible(item) && label(item).toLowerCase().includes(args.match.toLowerCase())
      ));
      if (matches.length === 1) [el] = matches;
    }
    if (!el?.isConnected || !visible(el)) return { error: 'target' };
    ${action}
  })()`;
}

const CLICK = `
  el.scrollIntoView({ block: 'center' });
  el.click();
  return { tag: el.localName };
`;

const TYPE = `
  if (el instanceof HTMLSelectElement) {
    const choices = Array.from(el.options).filter((option) => (
      !option.disabled && !option.closest('optgroup[disabled]')
      && (option.value === args.value || option.textContent.trim() === args.value)
    ));
    if (choices.length !== 1) return { error: 'option' };
    el.selectedIndex = choices[0].index;
  } else {
    const input = el instanceof HTMLInputElement;
    const textarea = el instanceof HTMLTextAreaElement;
    if (input && !/^(text|search|tel|url|email|password|number|date|datetime-local|month|time|week)$/.test(el.type)) {
      return { error: 'field' };
    }
    if ((input || textarea) && el.readOnly || !input && !textarea && !el.isContentEditable) return { error: 'field' };
    el.scrollIntoView({ block: 'center' });
    el.focus();
    if (input || textarea) {
      const proto = input ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const next = (args.clear ? '' : el.value) + args.value;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, next);
    } else {
      el.textContent = (args.clear ? '' : el.textContent) + args.value;
    }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if (args.submit && el.form) HTMLFormElement.prototype.requestSubmit.call(el.form);
  return { tag: el.localName, submitted: Boolean(args.submit && el.form) };
`;

const ERRORS = {
  selector: t('CSS 选择器无效。'),
  target: t('没有找到唯一的可操作元素。请重新获取网页快照。'),
  field: t('该元素不能输入文字。'),
  option: t('没有找到唯一匹配的选项。'),
};

async function bounded(run, timeout, signal, onAbort) {
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(timeout);
  const limit = AbortSignal.any([stop.signal, deadline, ...(signal ? [signal] : [])]);
  try {
    limit.throwIfAborted();
    return await Promise.race([run(), delay(timeout + 1000, undefined, { signal: limit, ref: false })]);
  } catch (error) {
    if (limit.aborted) onAbort?.();
    throw error;
  } finally {
    stop.abort();
  }
}

module.exports = {
  name: 'browser-control',
  description: t('读取内置浏览器页面，执行点击、填写、跳转和截图'),

  setup(api) {
    const workspace = api.workspace;
    const host = () => globalThis.__ensoulBrowserHost;
    const browserState = () => {
      const state = globalThis.__ensoulBrowserState;
      return state?.workspace === workspace ? state : undefined;
    };
    const url = (wc) => wc.getURL();

    function findGuest(args, panelId) {
      const panels = api.panels();
      const active = panels.find((panel) => panel.id === panelId);
      const viewOf = new Map(panels.map((panel) => [panel.id, panel]));
      const pages = (host()?.visible(workspace) || []).filter((entry) => {
        const panel = viewOf.get(entry.panelId);
        if (!panel || !/^https?:\/\//i.test(url(entry.wc))) return false;
        if (entry.tabId === undefined) {
          return panel.kind === 'browser' || panel.kind === 'web' || panel.spec?.body === 'web';
        }
        return panel.sideTabs?.some((tab) => tab.id === entry.tabId && tab.kind === 'browser')
          || (!panel.sideTabs?.some((tab) => tab.kind === 'browser')
            && panel.sideView === 'browser' && entry.tabId === 't-browser');
      });
      const deduped = [...new Map(pages.map((entry) => [JSON.stringify([entry.panelId, entry.tabId]), entry])).values()];
      const state = browserState();
      const ownHeadless = state?.getHeadless(panelId);
      const targetId = String(args?.panel_id || '').trim();
      const part = String(args?.url_contains || '').trim().toLowerCase();
      if (targetId || part) {
        const identified = deduped.filter((entry) => (!targetId || entry.panelId === targetId)
          && (!part || url(entry.wc).toLowerCase().includes(part)));
        if (ownHeadless && (!targetId || targetId === panelId) && part && url(ownHeadless).toLowerCase().includes(part)) {
          identified.push({ wc: ownHeadless });
        }
        if (identified.length === 1) return identified[0];
        if (identified.length > 1) return { error: t('有多个网页符合条件，请用更具体的网址片段或面板 ID。') };
        return null;
      }
      const preferred = state?.preferred.get(panelId);
      if (preferred?.headless && ownHeadless) return { wc: ownHeadless };
      if (preferred && !preferred.headless) {
        const found = deduped.find((entry) => entry.panelId === preferred.panelId && entry.tabId === preferred.tabId);
        if (found) return found;
      }
      const activeTab = active?.sideView === 'browser' ? active.sideActive
        || active.sideTabs?.find((tab) => tab.kind === 'browser')?.id || 't-browser' : undefined;
      const visible = deduped.find((entry) => entry.panelId === panelId && entry.tabId === activeTab);
      return visible || (ownHeadless ? { wc: ownHeadless } : null);
    }

    async function pick(args, ctx) {
      const panelId = String(ctx?.panelId || '');
      if (panelId && host()) {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          const target = findGuest(args, panelId);
          if (target) return target;
          if (attempt < 9) await delay(250, undefined, { signal: ctx?.signal });
        }
      }
      return { error: t('没有找到可操作的网页。先用 browser_open 打开，或指定已经打开的浏览器面板。') };
    }

    async function runSelected(run, args, ctx) {
      try {
        const selected = await pick(args, ctx);
        if (selected.error) return selected.error;
        ctx?.signal?.throwIfAborted();
        return await run(selected.wc, args || {}, ctx);
      } catch (error) {
        return t('浏览器操作失败：') + (error?.message || error);
      }
    }

    const add = (name, level, description, properties, run, required) => api.addTool({
        name,
        level,
        kits: ['ui'],
        description,
        parameters: { type: 'object', properties: { ...LOCATOR, ...properties }, ...(required ? { required } : {}) },
      }, (args, ctx) => runSelected(run, args, ctx));

    const evaluate = (wc, code, ctx) => bounded(
      () => wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }], false),
      EVAL_MS,
      ctx?.signal,
    );
    const target = (args) => ({ index: args.index, selector: String(args.selector || ''), match: String(args.text || '') });

    add('browser_snapshot', 'read', t('读取网页可见正文和交互元素。用快照编号定位接下来要点击或填写的元素。'), {},
      async (wc, _args, ctx) => {
        const page = await evaluate(wc, SNAPSHOT, ctx);
        const items = page.elements.map(({ index, tag, type, label, checked }) => [
          `[${index}]`, type ? `${tag}:${type}` : tag, label,
          checked === undefined ? '' : checked ? t('已勾选') : t('未勾选'),
        ].filter(Boolean).join(' '));
        return [page.title || t('(无标题)'), page.url, '', t('可交互元素'), ...items, '',
          t('页面正文'), page.text || t('这个页面没有可读正文。'), page.truncated ? t('正文已截断。') : ''].join('\n');
      },
    );

    add('browser_click', 'full', t('点击用户要求操作的网页元素。可用快照编号、CSS 选择器或唯一可见文字。'), {
      ...TARGET,
      text: { type: 'string', description: t('页面上唯一匹配的可见文字') },
    }, async (wc, args, ctx) => {
      const result = await evaluate(wc, actionCode(target(args), CLICK), ctx);
      return result.error ? ERRORS[result.error] : t('已点击。请用 browser_snapshot 确认结果。');
    });

    add('browser_type', 'full', t('填写网页输入框，或为下拉选单选中指定选项。用户授权提交表单时可使用 submit。'), {
      ...TARGET,
      text: { type: 'string', description: t('填写的文字或选项') },
      value: { type: 'string', description: t('与 text 等价，可留空以清空输入框') },
      clear: { type: 'boolean', description: t('填写前先清空当前文字，默认为 true') },
      submit: { type: 'boolean', description: t('填写后提交所属表单，默认为 false') },
    }, async (wc, args, ctx) => {
      const value = args.value ?? args.text;
      if (typeof value !== 'string') return t('请提供要填写的文字或选项。');
      const params = { ...target(args), match: '', value, clear: args.clear !== false, submit: args.submit === true };
      const result = await evaluate(wc, actionCode(params, TYPE), ctx);
      if (result.error) return ERRORS[result.error];
      return result.submitted ? t('已填写并请求提交表单。') : t('已填写。');
    });

    add('browser_navigate', 'full', t('让内置浏览器跳转到另一个 HTTP 或 HTTPS 网址。'), {
      url: { type: 'string', description: t('要打开的网址') },
    }, async (wc, args, ctx) => {
      const destination = host()?.normalizeUrl(args.url);
      if (!destination) return t('请输入有效的 HTTP 或 HTTPS 网址。');
      await bounded(() => wc.loadURL(destination), 20_000, ctx?.signal, () => {
        if (!wc.isDestroyed()) wc.stop();
      });
      return t('已跳转到：') + url(wc);
    }, ['url']);

    add('browser_screenshot', 'write', t('截取内置浏览器当前视口并把截图发到本轮对话。'), {},
      async (wc, _args, ctx) => {
        const image = await bounded(() => wc.capturePage(), EVAL_MS, ctx?.signal);
        const png = image.toPNG();
        if (!png.length) return t('截图为空。');
        ctx.signal?.throwIfAborted();
        const dir = api.dataPath(`.ensoul/panels/${ctx.panelId}/browser-shots`);
        await mkdir(dir, { recursive: true });
        const file = path.join(dir, 'browser-' + randomUUID() + '.png');
        await writeFile(file, png, { flag: 'wx' });
        api.live.image(ctx.panelId, file);
        return t('已截图并发到当前对话。');
      },
    );
  },
};
