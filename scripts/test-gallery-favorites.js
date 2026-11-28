'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { bootTestHost } = require('./headless-test-host.cjs');

const FAV = '.ensoul/state/gallery-favorites.json';
const STATE = '.ensoul/state/gallery.json';
const COMMAND = '.ensoul/state/gallery.cmd.json';
const put = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};

test('作品墙真实插件与界面文件桥共享收藏，扫描保留可靠状态', async (t) => {
  const callbacks = new Map();
  const schedule = global.setInterval;
  t.mock.method(global, 'setInterval', (callback, ms, ...args) => {
    if (ms === 3000 || ms === 700) {
      const stack = new Error().stack;
      if (stack.includes(path.join('plugins', 'gallery', 'index.js'))) {
        callbacks.set(ms, callback);
        return { unref() {} };
      }
    }
    return schedule(callback, ms, ...args);
  });

  const { root, workspace, userData, invoke, store } = await bootTestHost(t, { prepare(box) {
    const file = path.join(box, 'plugins/gallery/index.js');
    put(file, fs.readFileSync(path.join(__dirname, '../plugins/gallery/index.js')));
    const project = path.join(box, 'workspace');
    put(path.join(project, 'old.png'), 'legacy image');
    put(path.join(project, 'fresh.png'), 'fresh image');
    put(path.join(project, FAV), JSON.stringify({ items: [{ path: 'old.png', at: 10 }] }));
  } });
  const { safePath } = require('../dist/main/fsapi');
  const canonical = safePath(FAV);
  const legacy = path.join(workspace, FAV);
  const stateFile = safePath(STATE);
  const cmdFile = safePath(COMMAND);
  const oldImage = path.join(workspace, 'old.png');
  const freshImage = path.join(workspace, 'fresh.png');
  assert.ok(canonical.startsWith(userData + path.sep));
  assert.notEqual(canonical, legacy);
  assert.ok(fs.existsSync(canonical), '主进程实际迁移了旧收藏');
  assert.ok(callbacks.has(3000) && callbacks.has(700));

  const scan = () => callbacks.get(3000)();
  const commands = () => callbacks.get(700)();
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const itemPaths = () => readState().items.map((it) => it.path);
  const writeFavorites = (...items) => assert.equal(invoke('fs:write', FAV, JSON.stringify({ items })).ok, true);
  const gallery = () => invoke('panel:create', { kind: 'gallery', title: '作品墙夹具' });

  await t.test('真实运行时收藏立即覆盖迁移后的旧原件，只有确实缺失才回退', () => {
    gallery();
    scan();
    assert.deepEqual(itemPaths(), [oldImage]);
    writeFavorites({path: 'fresh.png', at: 20, panelTitle: '新收藏'});
    scan();
    assert.deepEqual(itemPaths(), [freshImage]);
    assert.equal(readState().items[0].panelTitle, '新收藏');
    assert.ok(fs.readFileSync(legacy, 'utf8').includes('old.png'));

    writeFavorites({path: 'fresh.png', at: 30, panelTitle: '同路径元数据已更新'});
    scan();
    assert.equal(readState().items[0].panelTitle, '同路径元数据已更新');
    writeFavorites();
    scan();
    assert.deepEqual(itemPaths(), []);
    fs.unlinkSync(canonical);
    scan();
    assert.deepEqual(itemPaths(), [oldImage]);
  });

  await t.test('收藏或图片暂不可读保留上次可信结果，明确丢失才从墙上移除', () => {
    writeFavorites({path: 'fresh.png', at: 20});
    scan();
    assert.deepEqual(itemPaths(), [freshImage]);
    put(canonical, '{');
    scan();
    assert.deepEqual(itemPaths(), [freshImage], '破损运行时清单不回退到历史旧项目');
    writeFavorites({path: 'fresh.png', at: 30, panelTitle: '更新'});
    const read = fs.readFileSync;
    const stat = fs.statSync;
    const blocked = () => Object.assign(new Error('fixture temporarily busy'), { code: 'EBUSY' });
    const noRead = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === canonical) throw blocked();
      return read(file, ...args);
    });
    const noStat = t.mock.method(fs, 'statSync', (file, ...args) => {
      if (file === freshImage) throw blocked();
      return stat(file, ...args);
    });
    try {
      scan();
      assert.deepEqual(itemPaths(), [freshImage]);
    } finally {
      noRead.mock.restore();
      noStat.mock.restore();
    }
    scan();
    assert.equal(readState().items[0].panelTitle, '更新');
    fs.unlinkSync(freshImage);
    scan();
    assert.deepEqual(itemPaths(), []);
  });

  await t.test('无作品墙时不读收藏或逐图扫描，空闲命令文件也不反复解码', () => {
    const existing = Object.values(store.state.panels).find((panel) => panel.kind === 'gallery');
    put(freshImage, 'fresh again');
    writeFavorites({path: 'fresh.png', at: 40});
    put(legacy, JSON.stringify({ items: [{ path: 'fresh.png', at: 40 }] }));
    scan();
    assert.deepEqual(itemPaths(), [freshImage]);
    const write = invoke('fs:write', COMMAND, JSON.stringify({ cmds: [{ kind: 'refresh', seq: 1700000000000 }] }));
    assert.equal(write.ok, true);
    commands();
    assert.equal(invoke('panel:close', existing.id).closed, true);
    const calls = { favorite: 0, picture: 0, command: 0 };
    const read = fs.readFileSync;
    const stat = fs.statSync;
    const observeRead = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === canonical || file === legacy) calls.favorite++;
      if (file === cmdFile) calls.command++;
      return read(file, ...args);
    });
    const observeStat = t.mock.method(fs, 'statSync', (file, ...args) => {
      if (file === freshImage) calls.picture++;
      return stat(file, ...args);
    });
    try {
      for (let i = 0; i < 6; i++) { scan(); commands(); }
      assert.deepEqual(calls, { favorite: 0, picture: 0, command: 0 });
    } finally {
      observeRead.mock.restore();
      observeStat.mock.restore();
    }

    gallery();
    fs.unlinkSync(freshImage);
    const request = invoke('fs:write', COMMAND, JSON.stringify({ cmds: [{ kind: 'refresh', seq: 1700000000001 }] }));
    assert.equal(request.ok, true);
    commands();
    assert.deepEqual(itemPaths(), [], '外部插件和刷新按钮沿用的命令立即重扫');
  });

  await t.test('作品墙刷新与其他插件已有的时间戳命令共用同一序号水位', async () => {
    const ts = require('typescript');
    const source = fs.readFileSync(path.join(__dirname, '../plugins/gallery/panel.tsx'), 'utf8') + '\nexport { sendCmd };';
    const compiled = ts.transpileModule(source, {
      fileName: 'gallery-panel.tsx',
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const module = { exports: {} };
    new Function('require', 'module', 'exports', compiled)(require, module, module.exports);
    const bridge = {
      read: async (file) => invoke('fs:read', file),
      write: async (file, value) => invoke('fs:write', file, value),
    };
    const previous = 2000000000000;
    await bridge.write(COMMAND, JSON.stringify({ cmds: [{ kind: 'refresh', seq: previous }] }));
    commands();
    const expected = path.join(workspace, 'refreshed.png');
    put(expected, 'fixture image to add');
    writeFavorites({ path: 'refreshed.png' });
    await module.exports.sendCmd(bridge, 'refresh');
    commands();
    assert.ok(itemPaths().includes(expected), '手动刷新必须越过外部命令水位');
  });

  await t.test('不留痕对话不会进索引，切换后撤出旧快照，显式收藏只保留独立信息', () => {
    const photo = path.join(workspace, 'private.png');
    const published = path.join(workspace, 'published.png');
    put(photo, 'private image');
    put(published, 'published image');
    gallery();
    const make = (title, image, privacy) => invoke('panel:create', { kind: 'chat', title, privacy,
      chat: [{ id: title, role: 'assistant', content: title + ' 摘要', images: [image], createdAt: 50 }] });
    const privateChat = make('隐私标记-P7', photo, true);
    const publicChat = make('公开后开启隐私标记-P7', published, false);
    writeFavorites({ path: 'published.png', at: 60, panelTitle: '主动收藏', said: '手动标签' });
    // 新旧读路径给同一收藏，使隐私断言可独立检查。
    put(legacy, JSON.stringify({ items: [{ path: 'published.png', at: 60, panelTitle: '主动收藏', said: '手动标签' }] }));
    scan();
    assert.ok(!readState().items.some((item) => item.panelId === privateChat.id || item.path === photo));
    assert.equal(readState().items.find((it) => it.path === published).panelId, publicChat.id);
    for (const wall of Object.values(store.state.panels).filter((panel) => panel.kind === 'gallery')) {
      assert.equal(invoke('panel:close', wall.id).closed, true);
    }
    assert.equal(invoke('settings:setPrivacy', publicChat.id, true), true);
    scan();
    const after = readState().items.find((it) => it.path === published);
    assert.deepEqual([after.panelId, after.panelTitle, after.said, after.fav], ['', '主动收藏', '手动标签', true]);
    const disk = fs.readFileSync(stateFile, 'utf8');
    assert.ok(!disk.includes('隐私标记-P7'));
    assert.ok(!disk.includes(photo.split(path.sep).at(-1)));
  });

  assert.ok(root.includes('ensoul-headless-test-'));
});
