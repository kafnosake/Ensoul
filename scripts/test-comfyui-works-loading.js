'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../plugins/comfyui/panel.tsx');
const source = fs.readFileSync(filename, 'utf8') + '\nexport { WorksView };';
function compile(fileName, text = fs.readFileSync(fileName, 'utf8')) {
  return ts.transpileModule(text, {
    fileName,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  }).outputText;
}
const outputText = compile(filename, source);
const renderer = path.resolve(__dirname, '../src/renderer');
function pureModule(rel) {
  const filename = path.join(renderer, rel);
  const exports = {};
  vm.runInNewContext(compile(filename), { exports, require: () => ({}) }, { filename });
  return exports;
}
const helpers = {
  '../../src/renderer/core/fs-list': pureModule('core/fs-list.ts'),
  '../../src/renderer/panel/chat/outboxEdit': pureModule('panel/chat/outboxEdit.ts'),
  '../../src/renderer/ui/file-open': pureModule('ui/file-open.ts'),
};
const directory = 'comfyui/out';
const directorySection = 'works-directory';
const indexFile = '.ensoul/state/comfyui-image-index.json';
const archiveFile = '.ensoul/state/comfyui-image-meta.json';
const revisionSection = 'works-label-revision';
const descriptionSection = 'works-label-descriptions';
const sourceSection = 'works-label-sources';
const descriptionFile = '.ensoul/state/comfyui-image-desc.json';
const favoriteFile = '.ensoul/state/gallery-favorites.json';
const previewState = '.ensoul/state/file-preview.json';
const file = name => ({ name, path: `${directory}/${name}`, dir: false, size: 10 });
const settle = () => new Promise(setImmediate);

function fixture({ manager = false, width = 1000, preview = '', structured = false, legacyPreload = false, labelSections = false, legacySection = false, outputSection = false, mountWorks = false } = {}) {
  const slots = [];
  let componentSlots = slots;
  let mountedWorks;
  let scope;
  const calls = [];
  const listOptions = [];
  const jsonReads = [];
  const sectionCalls = [];
  const sent = [];
  const flashed = [];
  const sectionRescans = [];
  const intervals = new Map();
  const requests = new Map();
  let current = true;
  let hook;
  let effects;
  let layoutEffects;
  let tree;
  let watchResize;
  let nextTimer = 0;
  const timers = new Map();
  const scroller = { get clientWidth() { return Math.floor(width) + 52; }, scrollTop: 0 };
  const stage = { get clientWidth() { return Math.floor(width); } };
  class ResizeObserver {
    constructor(callback) { this.callback = callback; }
    observe(target) {
      watchResize = () => this.callback([{ contentRect: { width: width + (target === scroller ? 52 : 0) } }]);
    }
    disconnect() { watchResize = undefined; }
  }
  const memo = (make, deps) => {
    const slot = componentSlots[hook++] ??= {};
    if (!slot.deps || deps.some((item, index) => !Object.is(item, slot.deps[index]))) {
      slot.deps = deps;
      slot.value = make();
    }
    return slot.value;
  };
  function queueEffect(effect, deps, queue) {
    const slot = componentSlots[hook++] ??= {};
    if (!slot.deps || deps.some((item, index) => !Object.is(item, slot.deps[index]))) {
      slot.deps = deps;
      queue.push(() => {
        slot.cleanup?.();
        slot.cleanup = effect();
      });
    }
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const slot = componentSlots[hook++] ??= { value: initial };
      return [slot.value, update => { slot.value = typeof update === 'function' ? update(slot.value) : update; }];
    },
    useRef: initial => componentSlots[hook++] ??= { current: initial },
    useMemo: memo,
    useCallback: (callback, deps) => memo(() => callback, deps),
    useEffect(effect, deps) { queueEffect(effect, deps, effects); },
    useLayoutEffect(effect, deps) { queueEffect(effect, deps, layoutEffects); },
  };
  const request = name => {
    calls.push(name);
    return new Promise(resolve => {
      const pending = requests.get(name) ?? [];
      pending.push(resolve);
      requests.set(name, pending);
    });
  };
  const preloadFs = {
    read(name, panelId) {
      assert.equal(panelId, 'comfyui');
      if (name === previewState && preview !== null) return Promise.resolve(preview);
      return request(name);
    },
  };
  if (structured) preloadFs.readJson = (name, panelId) => {
    assert.equal(panelId, 'comfyui');
    jsonReads.push(name);
    return request(name);
  };
  const bridge = {
    list(name, options) { listOptions.push(options); return request(name); },
    read: name => preloadFs.read(name, 'comfyui'),
  };
  if (structured || legacyPreload) bridge.readJson = name => preloadFs.readJson(name, 'comfyui');
  const isCurrent = () => current;
  const modules = {
    ...helpers,
    react,
    '../../src/renderer/core/api': { api: { fs: preloadFs, ext: labelSections || legacySection || outputSection ? {
      section(plugin, id) {
        sectionRescans.push([plugin, id]);
        return Promise.resolve(null);
      },
      ...((labelSections || outputSection) && {
        mountedSection(plugin, id) {
          assert.equal(plugin, 'comfyui');
          if (id === directorySection) return outputSection ? request(id) : Promise.resolve(null);
          if (!labelSections) return Promise.resolve(null);
          sectionCalls.push(id);
          return request(id);
        },
      }),
    } : undefined } },
    './collections': { useCollectionScope: () => scope ?? isCurrent, FAVORITES_FILE: favoriteFile, favorites: data => ({ entries: data.items }), favoritePath: entry => entry.path },
    '../../src/renderer/core/versioned-json': { readVersionedJson: request },
    '../../src/renderer/core/useWorkspace': { useWorkspace: () => ({ workspace: 'D:/fake' }) },
    '../../src/renderer/panel/chat/shot-store': { absOf: (workspace, rel) => `${workspace}/${rel}` },
  };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: name => modules[name] ?? {}, ResizeObserver, AbortController,
    setInterval(callback, delay) { intervals.set(delay, callback); return delay; },
    clearInterval(delay) { intervals.delete(delay); },
    setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    window: { addEventListener() {}, removeEventListener() {} },
  }, { filename });
  const props = { fs: bridge, panel: { id: 'comfyui' }, panelId: 'comfyui', workspace: 'D:/fake', flash(...args) { flashed.push(args); }, async sendCmd(...args) { sent.push(args); }, onOpenWf() {} };
  const render = () => {
    hook = 0;
    effects = [];
    layoutEffects = [];
    componentSlots = slots;
    scope = undefined;
    tree = (manager || mountWorks ? exports.default : exports.WorksView)(props);
    if (mountWorks) {
      const child = nodes(tree, node => node.type === exports.WorksView)[0];
      if (mountedWorks && (!child || mountedWorks.key !== child.props.key)) {
        mountedWorks.active = false;
        for (const slot of mountedWorks.slots) slot.cleanup?.();
        mountedWorks = undefined;
        scroller.scrollTop = 0;
      }
      if (child) {
        if (!mountedWorks) {
          const lifetime = { active: true, key: child.props.key, slots: [] };
          mountedWorks = { ...lifetime, current: () => current && mountedWorks?.key === lifetime.key && mountedWorks.slots === lifetime.slots };
        }
        componentSlots = mountedWorks.slots;
        scope = mountedWorks.current;
        hook = 0;
        tree = [tree, child.type(child.props)];
      }
    }
    const missingRef = name => nodes(tree, node => node.props.className === name)[0]?.props.ref;
    const scrollRef = missingRef('cm-wflow');
    const stageRef = missingRef('cm-work-grid');
    if (scrollRef) scrollRef.current = scroller;
    if (stageRef) stageRef.current = stage;
    layoutEffects.forEach(effect => effect());
    effects.forEach(effect => effect());
  };
  const nodes = (value, select) => Array.isArray(value)
    ? value.flatMap(child => nodes(child, select))
    : !value?.props ? [] : [...(select(value) ? [value] : []), ...nodes(value.children, select)];
  render();
  return {
    calls, listOptions, jsonReads, sectionCalls, sectionRescans, sent, flashed,
    pollCatalog() { intervals.get(5000)(); },
    catalogPolling: () => intervals.has(5000),
    scrollTop: () => scroller.scrollTop,
    query: () => nodes(tree, node => node.props.placeholder === '搜文件名 / 描述…')[0]?.props.value,
    render,
    leave() { current = false; },
    cards: () => nodes(tree, node => node.type === 'img').map(node => node.props),
    imageParents() {
      const parents = new Map();
      function visit(value, parentPath) {
        if (Array.isArray(value)) {
          for (const node of value) visit(node, parentPath);
        } else if (value?.props) {
          if (value.type === 'img') parents.set(value.props.alt, parentPath);
          visit(value.children, parentPath + '/' + (value.props.className ?? value.type) + '#' + (value.props.key ?? ''));
        }
      }
      visit(tree, '');
      return parents;
    },
    stageBox: () => nodes(tree, node => node.props.className === 'cm-work-grid')[0]?.props.style,
    cardBoxes: () => nodes(tree, node => node.props.className === 'cm-work').map(node => node.props.style),
    flushSizes() {
      const batch = [...timers.values()];
      timers.clear();
      for (const callback of batch) callback();
      render();
    },
    resize(nextWidth) {
      width = nextWidth;
      watchResize();
      render();
    },
    openFirst() { nodes(tree, node => node.props.className === 'cm-work-img')[0].props.onClick(); render(); },
    action: text => nodes(tree, node => node.type === 'button' && node.children.includes(text))[0]?.props,
    search: text => nodes(tree, node => node.props.placeholder === '搜文件名 / 描述…')[0].props.onChange({ target: { value: text } }),
    scroll(metrics) {
      scroller.scrollTop = metrics.scrollTop;
      nodes(tree, node => node.props.className === 'cm-wflow')[0].props.onScroll({ currentTarget: metrics });
    },
    images: () => nodes(tree, node => node.type === 'img').map(node => node.props.alt),
    emptyText: () => nodes(tree, node => node.props.className?.split(' ').includes('cm-empty'))[0]?.children.join(''),
    descriptions: () => nodes(tree, node => node.props.className === 'cm-work-desc').map(node => node.children[0]),
    editOrigins: () => nodes(tree, node => node.props.className === 'cm-work-edit').map(node => node.props.title),
    refresh() { nodes(tree, node => node.type === 'button' && node.children.includes('刷新'))[0].props.onClick(); },
    resolve(name, result, index = 0) { requests.get(name).splice(index, 1)[0](result); },
    section(id, data) {
      this.resolve(id, data === null ? null : { rows: [{ id: 'json', value: JSON.stringify(data) }] });
    },
  };
}

test('ComfyUI 作品先提交本地图片列表，独立补齐慢描述和源图角标', async () => {
  const view = fixture();
  assert.deepEqual(view.calls, [directory], 'Catalog fetch comes before optional reads');
  assert.equal(view.listOptions[0]?.includeSize, false);
  const latest = 'B_00002_.png';
  const older = 'A_00001_.png';
  view.resolve(directory, [file(older), file(latest), file('ref.png')]);
  await settle();
  view.render();
  assert.deepEqual(view.images().sort(), [older, latest]);
  for (const card of view.cards()) {
    assert.equal(card.loading, 'eager', 'Start the first image in each column immediately');
    assert.equal(card.decoding, 'async');
    assert.ok(card.width > 0 && card.height > 0, 'Reserve space before native lazy loading checks the viewport');
  }
  assert.ok(view.calls.includes(indexFile));
  assert.ok(view.calls.includes(descriptionFile));
  assert.ok(view.calls.includes(favoriteFile));
  assert.deepEqual(view.descriptions(), []);
  view.resolve(indexFile, JSON.stringify({ [latest]: { sourceImage: 'images/base.png' } }));
  view.resolve(descriptionFile, JSON.stringify({ [latest]: '一张测试图' }));
  view.resolve(favoriteFile, { data: { items: [] } });
  await settle();
  view.render();
  assert.deepEqual(view.images().sort(), [older, latest]);
  assert.deepEqual(view.descriptions(), ['一张测试图']);
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/base.png']);
});

test('旧 preload 未提供结构化读方法时，面板仍用同一个文件权限读取作品资料', async () => {
  const view = fixture({ legacyPreload: true });
  const name = 'A_00001_.png';
  view.resolve(directory, [file(name)]);
  await settle();
  view.render();
  assert.deepEqual(view.calls.filter(file => [indexFile, descriptionFile].includes(file)), [indexFile, descriptionFile]);
  view.resolve(indexFile, '读取失败：ENOENT: no such file');
  view.resolve(descriptionFile, JSON.stringify({ [name]: '旧版也有描述' }));
  await settle();
  view.resolve(archiveFile, JSON.stringify({ [name]: { sourceImage: 'images/base.png' } }));
  await settle();
  view.render();
  assert.deepEqual(view.descriptions(), ['旧版也有描述']);
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/base.png']);
});

test('作品元数据轮询保留最后有效值，明确清空或删除时才撤下描述', async () => {
  const view = fixture({ structured: true });
  const name = 'B_00002_.png';
  const ready = data => ({ status: 'ready', data });
  async function update(index, description) {
    view.resolve(directory, [file(name)]);
    await settle();
    view.render();
    view.resolve(indexFile, index);
    view.resolve(descriptionFile, description);
    await settle();
    view.render();
  }
  const descriptions = ready({ [name]: '保留这段描述' });
  const firstIndex = ready({ [name]: { sourceImage: 'images/base.png' } });
  const noSource = ready({ [name]: { sourceImage: '' } });

  await update(firstIndex, descriptions);
  assert.deepEqual(view.descriptions(), ['保留这段描述']);
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/base.png']);

  view.refresh();
  await update({ status: 'too_large', bytes: 300001, limit: 300000 }, { status: 'invalid', error: 'fixture' });
  assert.deepEqual(view.descriptions(), ['保留这段描述']);
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/base.png']);

  view.refresh();
  await update(noSource, ready({}));
  assert.deepEqual(view.descriptions(), []);
  assert.deepEqual(view.editOrigins(), []);

  view.refresh();
  await update(ready({}), descriptions);
  assert.deepEqual(view.descriptions(), ['保留这段描述']);

  view.refresh();
  await update(noSource, { status: 'missing' });
  assert.deepEqual(view.descriptions(), []);
  assert.equal(view.calls.includes(archiveFile), false);
  assert.deepEqual(view.jsonReads, Array(5).fill([indexFile, descriptionFile]).flat());
});

test('旧作品索引缺少源图字段时才补读全档，显式空值优先于旧记录', async () => {
  const view = fixture({ structured: true });
  const older = 'A_00001_.png';
  const newer = 'B_00002_.png';
  const ready = data => ({ status: 'ready', data });
  const oldArchive = ready({ [older]: { sourceImage: 'images/legacy.png' }, [newer]: { sourceImage: 'images/stale.png' } });
  async function update(index, archive) {
    view.resolve(directory, [file(older), file(newer)]);
    await settle();
    view.render();
    view.resolve(indexFile, index);
    view.resolve(descriptionFile, { status: 'missing' });
    await settle();
    assert.equal(view.jsonReads.at(-1), archiveFile);
    view.resolve(archiveFile, archive);
    await settle();
    view.render();
  }

  await update({ status: 'missing' }, oldArchive);
  assert.deepEqual(view.editOrigins(), [
    '图像编辑成品 · 源图 images/stale.png', '图像编辑成品 · 源图 images/legacy.png',
  ]);

  const mixedIndex = ready({ [older]: { workflow: 'old' }, [newer]: { sourceImage: '' } });
  view.refresh();
  await update(mixedIndex, { status: 'error', error: 'fixture temporarily busy' });
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/legacy.png']);

  view.refresh();
  await update(mixedIndex, { status: 'missing' });
  assert.deepEqual(view.editOrigins(), []);
});

test('作品标签版本相同时跳过投影，分别提交变化的描述与源图', async () => {
  const view = fixture({ structured: true, labelSections: true });
  const workspace = 'D:/fake';
  const name = 'A_00001_.png';
  const ready = (version, labels) => ({ workspace, version, status: 'ready', labels });
  async function revision(descriptions, sources) {
    const before = view.sectionCalls.length;
    await settle();
    view.resolve(directory, [file(name)]);
    await settle();
    view.render();
    assert.deepEqual(view.images(), [name]);
    assert.deepEqual(view.sectionCalls.slice(before), [revisionSection]);
    view.section(revisionSection, { workspace, descriptions, sources });
    await settle();
    return view.sectionCalls.slice(before + 1).sort();
  }

  assert.deepEqual(await revision('d1', 's1'), [descriptionSection, sourceSection]);
  const labels = Object.fromEntries(Array.from({ length: 1200 }, (_, i) =>
    ['fixture_' + String(i).padStart(5, '0') + '_.png', '一张测试合成画面'.repeat(12)]));
  labels[name] = '可检索的作品描述';
  assert.ok(Buffer.byteLength(JSON.stringify(labels)) > 300000);
  view.section(descriptionSection, ready('d2', labels));
  await settle();
  view.render();
  assert.deepEqual(view.descriptions(), ['可检索的作品描述']);
  assert.deepEqual(view.editOrigins(), []);
  view.search('可检索');
  view.render();
  assert.deepEqual(view.images(), [name]);
  view.search('');
  view.render();

  view.section(sourceSection, ready('s1', { [name]: 'images/base.png' }));
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/base.png']);

  view.refresh();
  assert.deepEqual(await revision('d2', 's1'), [], 'The returned projection version is the displayed version');
  view.refresh();
  assert.deepEqual(await revision('d2', 's2'), [sourceSection]);
  view.section(sourceSection, { workspace, version: 's2', status: 'invalid' });
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 images/base.png']);

  view.refresh();
  assert.deepEqual(await revision('d2', 's2'), [sourceSection]);
  view.section(sourceSection, { workspace, version: 's2', status: 'missing' });
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), []);
  assert.deepEqual(view.descriptions(), ['可检索的作品描述']);
  assert.deepEqual(view.jsonReads, []);
  assert.deepEqual(view.sectionRescans, []);
});

test('旧源图全档暂时失败时合并索引里已确认的空值并继续重试', async () => {
  const view = fixture({ labelSections: true });
  const workspace = 'D:/fake';
  const older = 'A_00001_.png';
  const newer = 'B_00002_.png';
  async function readSources(version) {
    await settle();
    view.resolve(directory, [file(older), file(newer)]);
    await settle();
    view.render();
    view.section(revisionSection, { workspace, descriptions: 'd1', sources: version });
    await settle();
    assert.equal(view.sectionCalls.at(-1), sourceSection);
  }
  await readSources('s1');
  view.section(descriptionSection, { workspace, version: 'd1', status: 'missing' });
  view.section(sourceSection, {
    workspace, version: 's1', status: 'ready', labels: { [older]: 'older.png', [newer]: 'old-value.png' },
  });
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 old-value.png', '图像编辑成品 · 源图 older.png']);

  view.pollCatalog();
  await readSources('s2');
  view.section(sourceSection, {
    workspace, version: 's2', status: 'invalid', labels: { [newer]: '' },
  });
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), ['图像编辑成品 · 源图 older.png']);

  view.pollCatalog();
  await readSources('s2');
  view.section(sourceSection, { workspace, version: 's2', status: 'missing' });
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), []);
});

test('作品元数据投影丢弃其他工作区和离开后的回包', async () => {
  const view = fixture({ structured: true, labelSections: true });
  const workspace = 'D:/fake';
  const other = 'D:/other';
  const name = 'A_00001_.png';
  async function catalog() {
    await settle();
    view.resolve(directory, [file(name)]);
    await settle();
    view.render();
  }
  await catalog();
  view.section(revisionSection, { workspace: other, descriptions: 'd1', sources: 's1' });
  await settle();
  assert.deepEqual(view.sectionCalls, [revisionSection]);

  view.refresh();
  await catalog();
  view.section(revisionSection, { workspace, descriptions: 'd1', sources: 's1' });
  await settle();
  view.section(descriptionSection, { workspace: other, version: 'd1', status: 'ready', labels: { [name]: '其他项目' } });
  await settle();
  view.render();
  assert.deepEqual(view.descriptions(), []);
  view.leave();
  view.section(sourceSection, { workspace, version: 's1', status: 'ready', labels: { [name]: 'images/late.png' } });
  await settle();
  view.render();
  assert.deepEqual(view.editOrigins(), []);
  assert.deepEqual(view.jsonReads, []);
});

test('旧 ComfyUI 后端没有版本分区时仍走带面板身份的文件桥', async () => {
  const view = fixture({ structured: true, labelSections: true });
  const name = 'A_00001_.png';
  await settle();
  view.resolve(directory, [file(name)]);
  await settle();
  view.render();
  view.section(revisionSection, null);
  await settle();
  assert.deepEqual(view.jsonReads, [indexFile, descriptionFile]);
  view.resolve(indexFile, { status: 'ready', data: { [name]: { sourceImage: '' } } });
  view.resolve(descriptionFile, { status: 'ready', data: { [name]: '兼容旧后端' } });
  await settle();
  view.render();
  assert.deepEqual(view.descriptions(), ['兼容旧后端']);
});

test('只有旧 section 桥时，首屏和定时刷新都不触发插件重扫', async () => {
  const view = fixture({ structured: true, legacySection: true });
  const name = 'A_00001_.png';
  async function update(description) {
    view.resolve(directory, [file(name)]);
    await settle();
    view.render();
    await settle();
    assert.deepEqual(view.sectionRescans, []);
    view.resolve(indexFile, { status: 'ready', data: { [name]: { sourceImage: '' } } });
    view.resolve(descriptionFile, { status: 'ready', data: { [name]: description } });
    await settle();
    view.render();
    assert.deepEqual(view.descriptions(), [description]);
  }
  await update('初次读取');
  view.pollCatalog();
  await update('定时刷新');
});

test('作品目录跟随插件配置，切换时丢掉旧请求和已打开的同名原图', async () => {
  const view = fixture({ outputSection: true, structured: true });
  const workspace = 'D:/fake';
  const first = 'renders/a';
  const second = 'renders/#b';
  const name = 'same_00001_.png';
  async function selectDirectory(directory) {
    view.section(directorySection, { workspace, directory });
    await settle();
    view.render();
  }
  assert.deepEqual(view.calls, [directorySection]);
  await selectDirectory(first);
  assert.deepEqual(view.calls, [directorySection, first]);
  view.resolve(first, [file(name)]);
  await settle();
  view.render();
  assert.equal(view.cards()[0].src, 'file:///D:/fake/renders/a/' + name);
  view.openFirst();
  assert.equal(view.cards().length, 2);

  view.pollCatalog();
  await selectDirectory(first);
  view.pollCatalog();
  await selectDirectory(second);
  assert.deepEqual(view.cards(), []);
  assert.match(view.emptyText(), /正在读取/);
  view.resolve(second, [file(name)]);
  view.resolve(first, [file(name), file("old_00002_.png")]);
  await settle();
  view.render();
  assert.deepEqual(view.images(), [name]);
  assert.equal(view.cards()[0].src, 'file:///D:/fake/renders/%23b/' + name);

  view.pollCatalog();
  view.section(directorySection, { workspace, error: '出图目录越出工作区' });
  await settle();
  view.render();
  assert.deepEqual(view.cards(), []);
  assert.match(view.emptyText(), /越出工作区/);
  assert.equal(view.calls.includes(directory), false);
  assert.deepEqual(view.sectionRescans, []);
});

test('删除确认发出当前配置目录下的精确路径', async () => {
  const view = fixture({ outputSection: true, structured: true });
  const workspace = 'D:/fake';
  const custom = 'renders/current';
  const name = 'same_00001_.png';
  const configured = { workspace, directory: custom };
  view.section(directorySection, configured);
  await settle();
  view.resolve(custom, [file(name)]);
  await settle();
  view.render();
  view.openFirst();
  view.action('删除').onClick();
  view.render();
  view.action('删除').onClick();
  view.section(directorySection, configured);
  await settle();
  assert.equal(view.sent.length, 1);
  assert.equal(view.sent[0][0][0].action, 'delete-image');
  assert.equal(view.sent[0][0][0].file, custom + '/' + name);
  assert.equal(view.sent[0][1], workspace);
});

test('出图目录已切换但画廊尚未轮询时，旧确认不会删除任一同名文件', async () => {
  const view = fixture({ outputSection: true, structured: true });
  const workspace = 'D:/fake';
  const first = 'renders/first';
  const second = 'renders/second';
  const name = 'same_00001_.png';
  view.section(directorySection, { workspace, directory: first });
  await settle();
  view.resolve(first, [file(name)]);
  await settle();
  view.render();
  view.openFirst();
  view.action('删除').onClick();
  view.render();
  const confirm = view.action('删除').onClick;
  confirm();
  view.section(directorySection, { workspace, directory: second });
  await settle();
  assert.deepEqual(view.sent, []);

  view.section(directorySection, { workspace, directory: second });
  await settle();
  view.resolve(second, [file(name)]);
  await settle();
  view.render();
  confirm();
  await settle();
  assert.deepEqual(view.sent, []);
  assert.equal(view.cards()[0].src, 'file:///D:/fake/renders/second/' + name);
});

test('作品缩略图的本地 URL 编码路径内的井号和问号', async () => {
  const view = fixture();
  view.resolve(directory, [file('B #?_00002_.png')]);
  await settle();
  view.render();
  assert.equal(view.cards()[0].src, 'file:///D:/fake/comfyui/out/B%20%23%3F_00002_.png');
});

test('作品卡片首次只请求缩略图，点开看原图，缩略图失败只回退一次', async () => {
  const preview = JSON.stringify({ ok: true, port: 1234, token: 'fixture', thumbnail: true });
  const view = fixture({ preview });
  view.resolve(directory, [file('B #?_00002_.png')]);
  await settle();
  view.render();
  const card = view.cards()[0];
  const original = 'file:///D:/fake/comfyui/out/B%20%23%3F_00002_.png';
  assert.equal(card.src, 'http://127.0.0.1:1234/fs/fixture/D%3A/fake/comfyui/out/B%20%23%3F_00002_.png?thumb=1');
  let url = card.src, changes = 0;
  const image = { getAttribute: () => url, set src(next) { url = next; changes++; } };
  card.onError({ currentTarget: image });
  card.onError({ currentTarget: image });
  assert.equal(url, original);
  assert.equal(changes, 1);
  view.openFirst();
  assert.equal(view.cards().at(-1).src, original);
});

test('预览服务迟到或未提供缩略图时，当前图片只请求一次原图', async () => {
  const old = JSON.stringify({ ok: true, port: 1234, token: 'old' });
  const oldView = fixture({ preview: old });
  oldView.resolve(directory, [file('one_00001_.png')]);
  await settle();
  oldView.render();
  const original = 'file:///D:/fake/comfyui/out/one_00001_.png';
  assert.equal(oldView.cards()[0].src, original);
  const slow = fixture({ preview: null });
  slow.resolve(directory, [file('one_00001_.png')]);
  await settle();
  slow.render();
  assert.equal(slow.cards()[0].src, undefined);
  slow.flushSizes();
  assert.equal(slow.cards()[0].src, original);
  slow.resolve(previewState, JSON.stringify({ ok: true, port: 1234, token: 'late', thumbnail: true }));
  await settle();
  slow.render();
  assert.equal(slow.cards()[0].src, original);
});

test('预览服务迟到时保留已展示的原图，搜索和翻页的新图用缩略图', async () => {
  const view = fixture({ preview: null });
  const rows = Array.from({ length: 48 }, (_, i) => file('作品_' + String(i).padStart(5, '0') + '_.png'));
  view.resolve(directory, rows);
  await settle();
  view.render();
  view.flushSizes();
  const originals = view.cards().map(card => card.src);
  assert.ok(originals.every(url => url.startsWith('file:')));
  view.resolve(previewState, JSON.stringify({ ok: true, port: 1234, token: 'late', thumbnail: true }));
  await settle();
  view.render();
  view.action('显示更多').onClick();
  view.render();
  assert.deepEqual(view.cards().slice(0, 24).map(card => card.src), originals);
  assert.ok(view.cards().slice(24).every(card => card.src.includes('/fs/late/') && card.src.endsWith('?thumb=1')));
});

test('预览服务在首次目录显示之后才启动，下一次刷新能找到缩略图', async () => {
  const view = fixture({ preview: null });
  view.resolve(previewState, '{}');
  view.resolve(directory, [file('a_00001_.png')]);
  await settle();
  view.render();
  assert.match(view.cards()[0].src, /^file:/);
  view.pollCatalog();
  view.resolve(directory, [file('a_00001_.png'), file('b_00002_.png')]);
  await settle();
  view.render();
  assert.equal(view.calls.filter(name => name === previewState).length, 2);
  view.resolve(previewState, JSON.stringify({ ok: true, port: 1234, token: 'ready', thumbnail: true }));
  await settle();
  view.render();
  view.search('找不到'); view.render();
  view.search('b_'); view.render();
  assert.match(view.cards()[0].src, /\/fs\/ready\/.+\?thumb=1$/);
});

test('一千张作品先显示一屏，接近底部再追加，仍可直接搜到全集末尾', async () => {
  const view = fixture();
  const files = Array.from({ length: 1000 }, (_, i) => file('作品_' + String(i).padStart(5, '0') + '_.png'));
  view.resolve(directory, files);
  await settle();
  view.render();
  assert.equal(view.cards().length, 24);
  assert.equal(view.cards().filter(card => card.loading === 'eager').length, 4);
  view.scroll({ scrollHeight: 2500, scrollTop: 10, clientHeight: 600 });
  view.render();
  assert.equal(view.cards().length, 24);
  view.scroll({ scrollHeight: 2500, scrollTop: 1800, clientHeight: 600 });
  view.render();
  assert.equal(view.cards().length, 48);
  view.action('显示更多').onClick();
  view.render();
  assert.equal(view.cards().length, 72);
  view.search('没有匹配的合成文件');
  view.render();
  assert.match(view.emptyText(), /没有找到/);
  assert.doesNotMatch(view.emptyText(), /目录还是空的/);
  view.search('00000');
  view.render();
  assert.deepEqual(view.images(), ['作品_00000_.png']);
  assert.equal(view.action('显示更多'), undefined);
  view.search('');
  view.render();
  assert.equal(view.cards().length, 24);
});

test('作品瀑布流在图片尺寸回报和面板缩放后保留图片节点并维持卡片边界', async () => {
  const width = 1100;
  const view = fixture({ width });
  const files = Array.from({ length: 30 }, (_, i) => file('layout_' + String(i).padStart(5, '0') + '_.png'));
  view.resolve(directory, files);
  await settle();
  view.render();
  const initialParents = view.imageParents();
  const checkMounts = () => {
    const current = view.imageParents();
    const changed = [...initialParents].filter(([name, parent]) => current.get(name) !== parent).length;
    assert.equal(changed, 0, 'A layout update must keep the same keyed image parent');
  };
  const sizes = [[1920, 1080], [704, 1536], [1024, 1024], [512, 1536]];
  view.cards().filter(card => card.loading === 'eager').slice(0, 4).forEach((card, i) => {
    const [naturalWidth, naturalHeight] = sizes[i];
    card.onLoad({ currentTarget: { naturalWidth, naturalHeight } });
  });
  view.flushSizes();
  checkMounts();

  function checkBounds(contentWidth, count) {
    const gap = 16;
    const colWidth = (contentWidth - gap * (count - 1)) / count;
    const bottoms = Array(count).fill(0);
    for (const { top, left, width, height } of view.cardBoxes()) {
      const col = Math.round(left / (colWidth + gap));
      assert.ok(col >= 0 && col < count);
      assert.ok(Math.abs(left - col * (colWidth + gap)) < 0.01);
      assert.ok(Math.abs(width - colWidth) < 0.01);
      assert.ok(left + width <= contentWidth + 0.01);
      assert.ok(height > 0);
      const nextTop = bottoms[col] ? bottoms[col] + gap : 0;
      assert.ok(Math.abs(top - nextTop) < 0.01);
      bottoms[col] = top + height;
    }
    assert.ok(Math.abs(view.stageBox().height - Math.max(...bottoms)) < 0.01);
    assert.deepEqual(view.images(), files.slice(-24).reverse().map(entry => entry.name), 'Cards follow catalog order');
    assert.ok(view.action('显示更多'));
  }
  checkBounds(width, 4);
  assert.ok(Math.abs(view.cardBoxes()[0].height - (width - 48) / 4 * 1080 / 1920) < 0.01);

  view.resize(600.5);
  checkMounts();
  checkBounds(600.5, 2);

  view.resize(100);
  checkMounts();
  checkBounds(100, 1);
});

test('目录轮询没有新增或删图时复用当前卡片的位置', async () => {
  const view = fixture();
  const name = 'first_00001_.png';
  view.resolve(directory, [file(name)]);
  await settle();
  view.render();
  const initialBox = view.cardBoxes()[0];
  view.refresh();
  view.resolve(directory, [file(name)]);
  await settle();
  view.render();
  assert.equal(view.cardBoxes()[0], initialBox);
  view.refresh();
  view.resolve(directory, [file(name), file('next_00002_.png')]);
  await settle();
  view.render();
  assert.deepEqual(view.images(), ['next_00002_.png', name]);
});

test('较早的目录读取回得更晚时，保持最近提交的作品列表', async () => {
  const view = fixture();
  assert.deepEqual(view.calls, [directory]);
  view.refresh();
  const newest = 'new_00002_.png';
  view.resolve(directory, [file(newest)], 1);
  await settle();
  view.render();
  assert.deepEqual(view.images(), [newest]);
  view.resolve(directory, [file('stale_00001_.png')]);
  await settle();
  view.render();
  assert.deepEqual(view.images(), [newest]);
});

test('切回同一作品目录恢复筛选、分页、滚动与最近测量的图片比例', async () => {
  const view = fixture({ mountWorks: true, outputSection: true });
  const workspace = 'D:/fake';
  const output = 'renders/current';
  const files = Array.from({ length: 130 }, (_, i) => file('hit_' + String(i).padStart(5, '0') + '_.png'));
  async function returnCatalog(dir) {
    view.section(directorySection, { workspace, directory: dir });
    await settle();
    view.resolve(dir, files);
    await settle();
    view.render();
  }
  await returnCatalog(output);
  view.search('hit');
  view.render();
  view.action('显示更多').onClick();
  view.render();
  view.action('显示更多').onClick();
  view.render();
  assert.equal(view.cards().length, 72);
  for (const [i, card] of view.cards().entries()) {
    const [naturalWidth, naturalHeight] = i % 4 === 0 ? [768, 1536] : [1536, 1024];
    card.onLoad({ currentTarget: { naturalWidth, naturalHeight } });
  }
  view.flushSizes();
  const top = view.cardBoxes()[55].top;
  const scrollTop = top + 5;
  view.scroll({ scrollHeight: 8000, scrollTop, clientHeight: 600 });
  view.action('工作流').onClick();
  view.render();
  assert.equal(view.catalogPolling(), false);
  assert.deepEqual(view.cards(), []);
  view.action('作品').onClick();
  view.render();
  assert.deepEqual(view.cards(), [], "no cards before the current directory is verified");
  await returnCatalog(output);
  assert.equal(view.query(), 'hit');
  assert.equal(view.cards().length, 72);
  assert.ok(Math.abs(view.cardBoxes()[55].top - top) < 0.01);
  assert.ok(Math.abs(view.scrollTop() - scrollTop) < 1);
  assert.equal(view.calls.filter(file => file === output).length, 2);

  view.action('工作流').onClick();
  view.render();
  view.action('作品').onClick();
  view.render();
  await returnCatalog('renders/new');
  assert.equal(view.query(), '');
  assert.equal(view.cards().length, 24);
  assert.equal(view.scrollTop(), 0);
});

test('默认作品页只加载工作流页签计数，进入工作流后才读规则及描述', async () => {
  const workflows = '.ensoul/comfyui/workflows';
  const rules = '.ensoul/comfyui/rules.json';
  const metadata = '.ensoul/comfyui/meta.json';
  const view = fixture({ manager: true });
  assert.deepEqual(view.calls, [workflows]);
  assert.equal(view.listOptions[0]?.includeSize, false, 'Counting workflows should not stat each file');
  view.resolve(workflows, []);
  await settle();
  view.render();
  assert.deepEqual(view.calls, [workflows], 'The initial works tab should not read hidden workflow data');

  view.action('工作流').onClick();
  view.render();
  assert.notEqual(view.listOptions[1]?.includeSize, false, 'The workflow list displays real file sizes');
  view.resolve(workflows, []);
  await settle();
  assert.deepEqual(view.calls, [workflows, workflows, metadata, rules]);
});
