const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const load = (relative, replacements = {}, globals = {}) => {
  const file = path.resolve(__dirname, '..', relative);
  const localRequire = createRequire(file);
  const localModule = { exports: {} };
  let source = fs.readFileSync(file, 'utf8');
  if (relative.endsWith('.ts')) {
    const ts = require('typescript');
    source = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
  }
  const script = new Function('require', 'module', 'exports', 'globalThis', 't', source);
  script((id) => Object.hasOwn(replacements, id) ? replacements[id] : localRequire(id),
    localModule, localModule.exports, globals, (value) => value);
  return localModule.exports;
};

const collect = (plugin, api = {}) => {
  const tools = new Map();
  const commands = new Map();
  plugin.setup({
    workspace: 'fixture',
    param: () => '',
    addTool: (spec, run) => tools.set(spec.name, { spec, run }),
    addCommand: (spec, run) => commands.set(spec.id, run),
    ...api,
  });
  return { tools, commands };
};

test('web_fetch pins public DNS and applies the same policy to redirect destinations', async () => {
  const lookedUp = [];
  const visits = [];
  const dns = { promises: {
    async lookup(host) {
      lookedUp.push(host);
      return [{ address: host === 'local.example.com' ? '192.168.10.1' : '8.8.8.8', family: 4 }];
    },
  } };
  const client = { get(url, options, consume) {
    visits.push(url.href);
    const request = new EventEmitter();
    assert.equal(options.agent, false);
    options.lookup(url.hostname, { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
    });
    queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = url.pathname === '/redirect' ? 302 : 200;
      response.headers = response.statusCode === 302 ? { location: 'https://local.example.com/' } : {};
      response.destroy = () => { response.destroyed = true; };
      consume(response);
      if (!response.destroyed) {
        response.emit('data', Buffer.from('fixture body'));
        response.emit('end');
      }
    });
    return request;
  } };
  const { requestPage } = load('plugins/web/request.js', {
    'node:dns': dns, 'node:http': client, 'node:https': client,
  });
  const page = await requestPage('https://public.example.com/index', 'text/html', 1000);
  assert.equal(page.body, 'fixture body');
  await assert.rejects(requestPage('https://public.example.com/redirect', 'text/html', 1000), /公网/);
  await assert.rejects(requestPage('http://[::ffff:127.0.0.1]/', 'text/html', 1000), /公网/);
  assert.deepEqual(visits, ['https://public.example.com/index', 'https://public.example.com/redirect']);
  assert.deepEqual(lookedUp, ['public.example.com', 'public.example.com', 'local.example.com']);
});

test('web tools use read-only schemas and parse search fallback and fetched content', async () => {
  const calls = [];
  const { tools } = collect(load('plugins/web/index.js', { './request': {
    async requestPage(url) {
      calls.push(url);
      if (calls.length === 1) return { ok: false, status: 503 };
      if (calls.length === 2) return {
        ok: true, type: 'text/html',
        body: '<li class="b_algo"><h2><a href="https://example.com/test">fixture result</a></h2><p>summary</p></li>',
      };
      return {
        ok: true, url, type: 'text/html',
        body: '<title>fixture title</title><script>filtered</script><p>visible body</p>',
      };
    },
  } }));
  const search = tools.get('web_search');
  const fetch = tools.get('web_fetch');
  assert.equal(search.spec.level, 'read');
  assert.equal(fetch.spec.level, 'read');
  assert.deepEqual(Object.keys(fetch.spec.parameters.properties), ['url', 'max_chars']);
  assert.match(await search.run({ query: 'fixture result' }), /fixture result[\s\S]+https:\/\/example\.com\/test/);
  assert.match(calls[0], /^https:\/\/cn\.bing\.com\//);
  assert.match(calls[1], /^https:\/\/cn\.bing\.com\//);
  const result = await fetch.run({ url: 'https://example.com/test' });
  assert.match(result, /visible body/);
  assert.doesNotMatch(result, /filtered/);
});

function guestOf(host, id, session, initial) {
  const guest = new EventEmitter();
  return Object.assign(guest, {
    id, session, hostWebContents: host, address: initial,
    getURL: () => guest.address,
    isDestroyed: () => false,
    close: () => { guest.closed = true; },
    setWindowOpenHandler: (handler) => { guest.popup = handler; },
    async loadURL(url) { guest.address = url; },
  });
}

test('browser guest hooks force isolated preferences, scope IPC, and persist only the matching tab', () => {
  const isolated = new EventEmitter();
  isolated.setPermissionCheckHandler = (fn) => { isolated.check = fn; };
  isolated.setPermissionRequestHandler = (fn) => { isolated.request = fn; };
  isolated.setDevicePermissionHandler = (fn) => { isolated.device = fn; };
  const globals = {};
  const browser = load('src/main/browser-guest.ts', { electron: {
    session: { fromPartition: () => isolated },
  } }, globals);
  const host = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
  browser.hardenBrowserEmbedder(host);
  const forbidden = { preventDefault() { this.prevented = true; } };
  host.emit('will-attach-webview', forbidden, {}, { src: 'file:///document' });
  assert.equal(forbidden.prevented, true);
  const prefs = { preload: 'unsafe', nodeIntegration: true, contextIsolation: false, webviewTag: true };
  host.emit('will-attach-webview', {}, prefs, { src: 'https://example.com/' });
  assert.equal(prefs.preload, undefined);
  assert.equal(prefs.partition, 'persist:ensoul-browser');
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.webviewTag, false);
  assert.equal(isolated.check(), false);
  isolated.request(null, 'media', (granted) => assert.equal(granted, false));

  const wc = guestOf(host, 3, isolated, 'https://example.com/');
  host.emit('did-attach-webview', {}, wc);
  const blocked = { url: 'file:///document', isMainFrame: true, preventDefault() { this.prevented = true; } };
  wc.emit('will-frame-navigate', blocked);
  assert.equal(blocked.prevented, true);
  assert.deepEqual(wc.popup({ url: 'file:///document' }), { action: 'deny' });
  assert.equal(globals.__ensoulBrowserHost.visible('fixture').length, 0);
  const page = { id: 'browser', kind: 'chat', sideActive: 'file', sideView: 'file', sideTabs: [
    { id: 'file', kind: 'file', file: 'example.md' },
    { id: 'page', kind: 'browser', url: 'https://example.com/' },
  ] };
  let bind;
  const store = {
    workspace: () => 'fixture',
    panel: (id) => id === page.id ? page : undefined,
    patch: (_id, patch) => Object.assign(page, patch),
  };
  browser.registerBrowserGuestIpc({ handle: (_name, callback) => { bind = callback; } }, store);
  assert.equal(bind({ sender: host, senderFrame: {} }, 3, 'browser', 'page'), false);
  assert.equal(bind({ sender: host, senderFrame: host.mainFrame }, 3, 'browser', 'page'), true);
  assert.equal(globals.__ensoulBrowserHost.visible('fixture').length, 1);
  wc.emit('did-navigate-in-page', {}, 'https://example.com/subframe', false);
  assert.equal(page.sideTabs[1].url, 'https://example.com/');
  wc.emit('did-navigate', {}, 'https://example.com/next');
  assert.equal(page.sideTabs[1].url, 'https://example.com/next');
  assert.equal(page.sideTabs[0].file, 'example.md');
  assert.equal(page.sideActive, 'file');
  assert.equal(page.sideView, 'file');
  wc.emit('destroyed');
  assert.equal(globals.__ensoulBrowserHost.visible('fixture').length, 0);
});

test('browser controls run fixed actions in the selected guest without returning field values', async () => {
  class Form {
    requestSubmit() { this.submitted = true; }
  }
  class Input {
    isConnected = true;
    localName = 'input';
    type = 'text';
    form = new Form();
    #value = 'private initial value';
    get value() { return this.#value; }
    set value(value) { this.#value = value; }
    getAttribute(name) { return name === 'aria-label' ? 'Fixture field' : null; }
    getClientRects() { return [{}]; }
    matches(selector) { return selector.startsWith('a,button,'); }
    closest() { return null; }
    scrollIntoView() {}
    focus() {}
    dispatchEvent() {}
    click() { this.clicked = true; }
  }
  const input = new Input();
  const primary = 'https://example.com/owned';
  const outside = 'https://example.com/outside';
  const context = vm.createContext({
    document: { title: 'Fixture', body: { innerText: 'visible text' }, querySelectorAll: () => [input] },
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    location: { href: primary },
    HTMLInputElement: Input,
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
    HTMLFormElement: Form,
    Event,
  });
  const guest = {
    getURL: () => primary,
    executeJavaScriptInIsolatedWorld(world, scripts, gesture) {
      assert.equal(world, 1001);
      assert.equal(gesture, false);
      return vm.runInContext(scripts[0].code, context);
    },
  };
  const outsideGuest = {
    getURL: () => outside,
    executeJavaScriptInIsolatedWorld() { assert.fail('selected the wrong browser guest'); },
  };
  const panels = [{ id: 'mine', kind: 'browser' }, { id: 'other', kind: 'browser' }];
  const globals = { __ensoulBrowserHost: { visible: () => [
    { panelId: 'other', wc: outsideGuest },
    { panelId: 'mine', wc: guest },
  ] } };
  const { tools } = collect(load('plugins/browser-control/index.js', {}, globals), { panels: () => panels });
  assert.equal(tools.has('browser_eval'), false);
  const ctx = { panelId: 'mine' };
  const snapshot = await tools.get('browser_snapshot').run({}, ctx);
  assert.match(snapshot, /Fixture field/);
  assert.doesNotMatch(snapshot, /private initial value/);
  assert.match(await tools.get('browser_click').run({ index: 0 }, ctx), /已点击/);
  assert.equal(input.clicked, true);
  assert.match(await tools.get('browser_type').run({ index: 0, text: 'example' }, ctx), /已填写/);
  assert.equal(input.value, 'example');
  assert.equal(input.form.submitted, undefined);
});

test('browser_open preserves other side tabs and attaches the browser tab to the originating panel', async () => {
  const active = { id: 'origin', kind: 'chat', sideView: 'file', sideTabs: [{ id: 'file', kind: 'file', file: 'other.txt' }] };
  const globals = { __ensoulBrowserHost: { normalizeUrl: (url) => new URL(url).href } };
  const plugin = load('plugins/browser/index.js', {}, globals);
  const { tools } = collect(plugin, {
    panels: () => [active],
    patchPanel(id, patch) {
      assert.equal(id, active.id);
      Object.assign(active, patch);
    },
    activatePanel: (id) => assert.equal(id, active.id),
  });
  assert.match(await tools.get('browser_open').run({ mode: 'side', url: 'https://example.com/' }, { panelId: active.id }), /已在右栏/);
  assert.equal(active.sideTabs.length, 2);
  assert.equal(active.sideTabs[0].file, 'other.txt');
  assert.equal(active.sideTabs[1].url, 'https://example.com/');
  assert.equal(active.sideTabs[1].id, active.sideActive);
  const result = await tools.get('browser_open').run({ mode: 'side', url: 'https://example.com/' }, { panelId: active.id });
  assert.match(result, /已在右栏/);
  assert.equal(active.sideTabs.length, 2);
  plugin.dispose();
});
