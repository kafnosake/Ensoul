const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.resolve(__dirname, '../src/renderer/core/lazy-chunk.ts');
const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function fixture(storage = new Map(), clock = 100_000) {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.isConnected = true;
    }

    matches(selector) { return selector.split(/,\s*/).includes(this.tag); }
    closest(selector) { return selector === 'form' ? this.form : null; }
    hasAttribute(name) { return name === 'data-ensoul-refresh-draft' && this.refreshManaged === true; }
  }
  class HTMLInputElement extends Element {
    constructor() { super('input'); this.type = 'text'; this.value = ''; }
  }
  class HTMLTextAreaElement extends Element {
    constructor() { super('textarea'); this.value = ''; }
  }
  class HTMLSelectElement extends Element {
    constructor() { super('select'); this.value = ''; }
  }
  class HTMLFormElement extends Element {
    constructor() { super('form'); }
  }
  const document = new EventTarget();
  document.querySelector = (selector) => selector === '[data-ensoul-refresh-draft="true"]' && document.refreshDraft ? {} : null;
  const window = new EventTarget();
  const delays = [];
  let reloads = 0;
  window.location = { reload() { reloads++; } };
  const exports = {};
  vm.runInNewContext(source, {
    window, document, exports, require, Error, Element, HTMLElement: Element, HTMLInputElement,
    HTMLTextAreaElement, HTMLSelectElement, HTMLFormElement,
    Date: { now: () => clock },
    console: { warn() {} },
    queueMicrotask,
    setTimeout(callback, ms) { delays.push(ms); queueMicrotask(callback); },
    sessionStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  }, { filename });

  function event(target, type) {
    const change = new Event(type, { cancelable: true });
    change.composedPath = () => [target, document, window];
    Object.defineProperty(change, 'target', { value: target });
    document.dispatchEvent(change);
  }

  return {
    ...exports, window, document, storage, delays,
    reloads: () => reloads,
    tick: (ms) => { clock += ms; },
    textarea: () => new HTMLTextAreaElement(),
    select: () => new HTMLSelectElement(),
    form: () => new HTMLFormElement(),
    focus(target) {
      document.activeElement = target;
      if (target) event(target, 'focusin');
    },
    event,
    reject(reason = missingChunk()) {
      const rejection = new Event('unhandledrejection');
      rejection.reason = reason;
      window.dispatchEvent(rejection);
    },
  };
}

function missingChunk() {
  return new TypeError('Failed to fetch dynamically imported module: old.js');
}

test('插件代码异常直接交给面板，不刷新其他会话', async () => {
  const host = fixture();
  const failure = new TypeError('reading missing setting');
  let attempts = 0;
  await assert.rejects(() => host.loadFreshChunk(async () => { attempts++; throw failure; }), e => e === failure);
  host.installChunkGuard();
  host.reject(failure);
  assert.equal(attempts, 1);
  assert.equal(host.reloads(), 0);
});

test('暂时丢失的脚本可以在原窗口重试', async () => {
  const host = fixture();
  let attempts = 0;
  const result = await host.loadFreshChunk(async () => {
    if (++attempts === 1) throw missingChunk();
    return 'module';
  });
  assert.equal(result, 'module');
  assert.equal(attempts, 2);
  assert.deepEqual(host.delays, [250]);
  assert.equal(host.reloads(), 0);
});

test('重试失败时保留当前编辑的文字，并将原异常交给面板', async () => {
  const host = fixture();
  host.installChunkGuard();
  const field = host.textarea();
  host.focus(field);
  field.value = '仍在编辑';
  const failure = missingChunk();
  await assert.rejects(() => host.loadFreshChunk(async () => { throw failure; }), error => error === failure);
  assert.deepEqual(host.delays, [250]);
  assert.equal(host.reloads(), 0);
  assert.equal(host.storage.size, 0);
  assert.equal(field.value, '仍在编辑');
});

test('失焦未结束的输入法组合词保护全局动态加载，取消后可正常恢复', () => {
  const host = fixture();
  host.installChunkGuard();
  const field = host.textarea();
  host.focus(field);
  host.event(field, 'compositionstart');
  host.focus(null);
  host.reject();
  assert.equal(host.reloads(), 0);
  assert.equal(host.storage.size, 0);
  host.event(field, 'compositionend');
  host.reject();
  assert.equal(host.reloads(), 1);
});

test('失焦后保留未提交的表单，直到恢复原值', () => {
  const host = fixture();
  host.installChunkGuard();
  const field = host.select();
  field.form = host.form();
  field.value = 'published';
  host.focus(field);
  field.value = 'new option';
  host.event(field, 'change');
  host.focus(null);

  host.reject();
  assert.equal(host.reloads(), 0);
  assert.equal(host.window.__ensoulRequestRefresh(), 'editing');
  assert.equal(host.storage.size, 0);

  field.value = 'published';
  assert.equal(host.window.__ensoulRequestRefresh(), 'reloading');
  assert.equal(host.reloads(), 1);

});

test('表单卸载后可以重新自动刷新', () => {
  const host = fixture();
  host.installChunkGuard();
  const field = host.textarea();
  field.form = host.form();
  host.focus(field);
  field.value = 'unsaved';
  host.event(field, 'input');
  host.focus(null);
  assert.equal(host.window.__ensoulRequestRefresh(), 'editing');
  field.isConnected = false;
  field.form.isConnected = false;
  assert.equal(host.window.__ensoulRequestRefresh(), 'reloading');
  assert.equal(host.reloads(), 1);
});

test('语义标记让失焦编辑保持保护，清除标记后恢复自动刷新', () => {
  const host = fixture();
  host.installChunkGuard();
  host.document.refreshDraft = true;
  assert.equal(host.window.__ensoulRequestRefresh(), 'editing');
  host.reject();
  assert.equal(host.reloads(), 0);
  host.document.refreshDraft = false;
  assert.equal(host.window.__ensoulRequestRefresh(), 'reloading');
  assert.equal(host.reloads(), 1);
});

test('自报保存状态的受控表单保存后可刷新', () => {
  const host = fixture();
  host.installChunkGuard();
  const field = host.textarea();
  field.form = host.form();
  field.form.refreshManaged = true;
  host.focus(field);
  field.value = 'new value';
  host.event(field, 'input');
  host.focus(null);
  host.document.refreshDraft = true;
  assert.equal(host.window.__ensoulRequestRefresh(), 'editing');

  host.document.refreshDraft = false;
  assert.equal(host.window.__ensoulRequestRefresh(), 'reloading');
  assert.equal(host.reloads(), 1);
});

test('全局恢复仍间隔十秒且每窗口会话最多重载三次', () => {
  const session = new Map();
  const pageAt = (now) => {
    const page = fixture(session, now);
    page.installChunkGuard();
    page.reject();
    return page;
  };

  const first = pageAt(100_000);
  first.reject();
  assert.equal(first.reloads(), 1);
  const second = pageAt(109_999);
  assert.equal(second.reloads(), 0);
  second.tick(1);
  second.reject();
  assert.equal(second.reloads(), 1);
  assert.equal(pageAt(120_000).reloads(), 1);
  assert.equal(pageAt(130_000).reloads(), 0);
});
