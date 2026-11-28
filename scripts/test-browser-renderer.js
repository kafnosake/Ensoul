'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function load(relative, imports = {}, globals = {}) {
  const filename = path.resolve(__dirname, '..', relative);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React, esModuleInterop: true,
    },
  });
  const exports = {};
  vm.runInNewContext(compiled.outputText, { exports, URL, require: name => imports[name], ...globals }, { filename });
  return exports;
}

const addresses = () => load('src/renderer/panel/browser-address.ts');
const tabs = () => load('src/renderer/panel/side-tabs.ts', { '../ui/file-open': { nameOf: value => value.split('/').at(-1) } });

test('the address bar resolves sites, local development addresses and search terms', () => {
  const { resolveBrowserAddress } = addresses();
  assert.equal(resolveBrowserAddress('example.test/path'), 'https://example.test/path');
  assert.equal(resolveBrowserAddress('//example.test/path'), 'https://example.test/path');
  assert.equal(resolveBrowserAddress('example.test:8443'), 'https://example.test:8443/');
  assert.equal(resolveBrowserAddress('localhost:5199'), 'http://localhost:5199/');
  assert.equal(resolveBrowserAddress('[::1]:5199'), 'http://[::1]:5199/');
  assert.equal(resolveBrowserAddress('172.20.0.2/page'), 'http://172.20.0.2/page');
  assert.equal(resolveBrowserAddress('two words'), 'https://www.bing.com/search?q=two%20words');
});

test('the renderer accepts only HTTP(S) for navigation and restored locations', () => {
  const { browserHttpUrl, resolveBrowserAddress } = addresses();
  for (const value of ['file:///C:/private.txt', 'javascript:alert(1)', 'data:text/html,test', 'ftp://example.test', 'ensoul://anything', 'https://user:secret@example.test/', 'https://', 'about:blank']) {
    assert.equal(browserHttpUrl(value), '', value);
    assert.equal(resolveBrowserAddress(value), '', value);
  }
  assert.equal(browserHttpUrl('two words'), '');
  assert.equal(browserHttpUrl('https://example.test/a?q=1#part'), 'https://example.test/a?q=1#part');
});

test('old sidebar browser locations rehydrate and join the current tab ledger', () => {
  const { paneViewOf, sideTabsOf, sideActiveTab, sidePatch, sideTabLabel, withBrowserTab } = tabs();
  let panel = { sideView: 'browser', sideUrl: 'https://example.test/article' };
  const original = sideTabsOf(panel)[0];
  assert.equal(paneViewOf(panel), 'browser');
  assert.equal(sideActiveTab(panel).url, panel.sideUrl);
  assert.equal(sideTabLabel(original), '浏览器');

  const file = { id: 'file:readme.md', kind: 'file', file: 'readme.md' };
  panel = { ...panel, ...sidePatch(panel, [original, file], file.id) };
  const reopen = withBrowserTab(panel);
  assert.equal(reopen.sideActive, original.id);
  assert.equal(reopen.sideUrl, original.url);
  assert.equal(reopen.sideTabs.length, 2);
  assert.equal(reopen.sideTabs[1], file);
  assert.equal(paneViewOf({ ...panel, ...reopen, sideView: undefined }), null);
  assert.equal(sideActiveTab({ ...panel, ...reopen }).id, original.id);
});

test('the drawer button opens, collapses and restores a legacy browser without replacing file tabs', () => {
  const react = {
    Fragment: Symbol(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useRef: current => ({ current }), useMemo: make => make(), useCallback: fn => fn,
    useLayoutEffect() {}, useEffect() {},
  };
  const BrowserView = function BrowserView() {};
  const file = { id: 'file:readme.md', kind: 'file', file: 'readme.md' };
  let panel = { id: 'host', sideView: 'browser', sideUrl: 'https://example.test/', sideTabs: [file] };
  const { SideDockHead, SideDock } = load('src/renderer/panel/SideDock.tsx', {
    react,
    '../core/api': { api: { panel: { patch(id, fields) { assert.equal(id, panel.id); panel = { ...panel, ...fields }; } } } },
    '../core/i18n': { t: value => value }, '../core/useWorkspace': { useWorkspace: () => null },
    '../core/lazy-chunk': { lazyChunk: () => null }, '../ui/icons': {}, '../ui/file-open': {},
    './BrowserView': { BrowserView }, './FileTree': {}, './SideFile': {}, './chat/subagents': {},
    '../ui/zoom-space': {}, '../ui/col-pin': {}, './side-tabs': tabs(),
  });
  const children = node => !node?.props ? [] : [node, ...node.children.flatMap(children)];
  const browserButton = () => children(SideDockHead({ panel })).find(node => node.props.title === '内置浏览器');
  const click = () => browserButton().props.onClick({ stopPropagation() {} });

  assert.equal(browserButton().props['aria-pressed'], true);
  click();
  assert.equal(browserButton().props['aria-pressed'], false);
  assert.equal(children(SideDock({ panel })).some(node => node.type === BrowserView), false);
  click();
  assert.equal(browserButton().props['aria-pressed'], true);
  assert.equal(panel.sideTabs[0], file);
  assert.deepEqual({ ...children(SideDock({ panel })).find(node => node.type === BrowserView).props },
    { panelId: 'host', tabId: 't-browser', url: 'https://example.test/', compact: true });
});

test('both layout web panels and the bundled browser use the isolated guest', () => {
  const react = { createElement: (type, props) => ({ type, props }) };
  const BrowserView = function BrowserView() {};
  const { panelType } = load('src/renderer/panel/registry.tsx', {
    react,
    '../../shared/types': { defaultLook: () => ({}) }, './FileTree': {}, './EditorBody': {},
    './BrowserView': { BrowserView }, '../core/api': {}, '../core/i18n': { t: value => value },
  });
  const { default: BrowserPanelFace } = load('plugins/browser/panel.tsx', {
    react, '../../src/renderer/panel/BrowserView': { BrowserView },
  });
  const panel = { id: 'browser-panel', spec: { text: 'https://example.test/' } };
  assert.equal(panelType('web').create().spec.body, 'web');
  for (const view of [panelType('web').body({ panel }), BrowserPanelFace({ panel })]) {
    assert.equal(view.type, BrowserView);
    assert.equal(view.props.panelId, panel.id);
    assert.equal(view.props.tabId, undefined);
    assert.equal(view.props.url, panel.spec.text);
  }
});

function browserFixture() {
  const slots = [];
  const bindings = [];
  const assigned = [];
  const external = [];
  let cursor = 0;
  let pending = [];
  let address = 'about:blank';
  const guest = new EventTarget();
  Object.assign(guest, {
    setAttribute(name, url) { assert.equal(name, 'src'); assigned.push(url); },
    async loadURL(url) { assigned.push(url); },
    getWebContentsId: () => 12,
    getURL: () => address,
    canGoBack: () => address !== 'about:blank',
    canGoForward: () => false,
    reload: () => assigned.push('reload'),
  });
  const bar = { blur() {} };
  const document = { activeElement: null };
  const slot = () => slots[cursor++] ??= {};
  function effect(run, deps) {
    const target = slot();
    if (!target.deps || !deps || deps.some((value, index) => !Object.is(value, target.deps[index]))) {
      pending.push(() => {
        target.cleanup?.();
        target.deps = deps;
        target.cleanup = run();
      });
    }
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useRef(initial) { return slot().ref ??= { current: initial }; },
    useState(initial) {
      const target = slot();
      if (!Object.hasOwn(target, 'value')) target.value = typeof initial === 'function' ? initial() : initial;
      return [target.value, next => { target.value = typeof next === 'function' ? next(target.value) : next; }];
    },
    useLayoutEffect: effect,
  };
  const { BrowserView } = load('src/renderer/panel/BrowserView.tsx', {
    react,
    '../core/api': { api: { browser: { async bindGuest(...args) { bindings.push(args); return true; } } } },
    '../core/i18n': { t: value => value },
    '../core/useWorkspace': { useWorkspace: () => ({ workspace: 'D:/test' }) },
    '../ui/icons': new Proxy({}, { get: () => () => null }),
    './browser-address': addresses(),
    './browser-view.css': {},
  }, { document, window: { open: (...args) => external.push(args) } });
  const nodesOf = node => !node?.props ? [] : [node, ...node.children.flatMap(nodesOf)];
  let props;
  function render(next = props) {
    props = next;
    cursor = 0;
    pending = [];
    const view = BrowserView(next);
    const nodes = nodesOf(typeof view.type === 'function' ? view.type(view.props) : view);
    nodes.find(node => node.type === 'webview').props.ref.current = guest;
    nodes.find(node => node.type === 'input').props.ref.current = bar;
    pending.forEach(run => run());
    return nodes;
  }
  function emit(name, fields = {}) {
    const event = Object.assign(new Event(name), fields);
    if (fields.url && fields.isMainFrame !== false) address = fields.url;
    guest.dispatchEvent(event);
  }
  return { render, emit, bindings, assigned, external, unmount: () => slots.forEach(slot => slot.cleanup?.()) };
}

test('a sidebar guest binds to its actual panel and tab while restored file URLs stay inert', () => {
  const f = browserFixture();
  const webview = f.render({ panelId: 'owner', tabId: 'browser:stable', url: 'file:///C:/private.txt' }).find(node => node.type === 'webview');
  assert.equal(webview.props.src, 'about:blank');
  assert.equal(webview.props.partition, 'persist:ensoul-browser');
  for (const pref of ['allowpopups', 'preload', 'nodeintegration', 'disablewebsecurity']) assert.equal(webview.props[pref], undefined);
  f.emit('dom-ready');
  assert.deepEqual(f.bindings, [[12, 'owner', 'browser:stable']]);
  f.unmount();
  f.emit('dom-ready');
  assert.equal(f.bindings.length, 1);
});

test('page navigation reflects redirects and same-page URLs without reloading on persistence', () => {
  const f = browserFixture();
  const base = { panelId: 'browser-panel', url: 'https://example.test/a' };
  f.render(base);
  f.emit('dom-ready');
  assert.deepEqual(f.bindings, [[12, 'browser-panel', undefined]]);
  f.emit('did-navigate', { url: 'https://example.test/b' });
  assert.equal(f.render().find(node => node.type === 'input').props.value, 'https://example.test/b');
  f.render({ ...base, url: 'https://example.test/b' });
  assert.deepEqual(f.assigned, []);
  f.emit('did-navigate-in-page', { url: 'https://elsewhere.test/#frame', isMainFrame: false });
  assert.equal(f.render().find(node => node.type === 'input').props.value, 'https://example.test/b');
  f.emit('did-navigate-in-page', { url: 'https://example.test/b#section', isMainFrame: true });
  assert.equal(f.render().find(node => node.type === 'input').props.value, 'https://example.test/b#section');
  f.render({ ...base, url: 'https://example.test/c' });
  assert.deepEqual(f.assigned, ['https://example.test/c']);
});

test('entering an address navigates only the guest and retry handles a failed load', () => {
  const f = browserFixture();
  f.render({ panelId: 'browser-panel' });
  const submit = value => {
    f.render().find(node => node.type === 'input').props.onChange({ currentTarget: { value } });
    f.render().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  };
  submit('javascript:alert(1)');
  assert.deepEqual(f.assigned, []);
  submit('https://example.test/new');
  assert.deepEqual(f.assigned, ['https://example.test/new']);
  f.emit('did-fail-load', { errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', isMainFrame: true });
  const retry = f.render().find(node => node.type === 'button' && node.children.includes('重试'));
  assert.ok(retry);
  retry.props.onClick();
  assert.deepEqual(f.assigned, ['https://example.test/new', 'reload']);
  assert.deepEqual(f.external, []);
});

test('the main window CSP continues to block remote frames and resources', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  assert.ok(csp);
  assert.match(csp, /(?:^|; )frame-src 'none';/);
  assert.match(csp, /(?:^|; )object-src 'none';/);
  assert.doesNotMatch(csp, /(?:^| )https?:(?:[ ;]|$)/);
});
