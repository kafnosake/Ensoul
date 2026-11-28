'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { bootTestHost } = require('./headless-test-host.cjs');

const CMD = '.ensoul/state/histconv.cmd.json';
const INBOX = '.ensoul/state/histconv-inbox';
const PANEL = 'hist-fixture';
const KEY = 's100';
const BOX = '.ensoul/state/histconv/' + PANEL + '.json';
const file = path.resolve(__dirname, '../plugins/histconv/index.js');
const pluginSource = fs.readFileSync(file, 'utf8');
const senderFile = path.resolve(__dirname, '../src/renderer/panel/chat/useHist.ts');
const senderSource = ts.transpileModule(fs.readFileSync(senderFile, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: senderFile,
}).outputText;
const flush = () => new Promise(setImmediate);
const command = title => ({ kind: 'rename', key: KEY, title });

function renderer(api) {
  const exports = {};
  vm.runInNewContext(senderSource, {
    exports, crypto, TextEncoder, require(name) {
      if (name === '../../core/api') return { api };
      if (name === '../../../shared/file-version') return require('../dist/shared/file-version');
      return {};
    },
  }, { filename: senderFile });
  return exports.sendHistCmd;
}

function pluginFor(safePath, fsOverrides = {}) {
  const module = { exports: {} };
  const timers = new Map();
  const chat = [
    { id: 'm1', role: 'user', content: 'history one', createdAt: 100 },
    { id: 'm2', role: 'assistant', content: 'history two', createdAt: 101 },
  ];
  const panels = [{ id: PANEL, chat }];
  const logs = [];
  let now = Date.now();
  const noop = () => {};
  vm.runInNewContext(pluginSource, {
    module, exports: module.exports, Buffer,
    require(name) { return name === 'fs' ? { ...fs, ...fsOverrides } : require(name); },
    t: text => text,
    Date: class extends Date { static now() { return now; } },
    setInterval(callback, ms) { timers.set(ms, callback); return { unref() {} }; },
    clearInterval: noop,
  }, { filename: file });
  module.exports.setup({
    dataPath: safePath,
    panels: () => panels,
    addPrompt: noop,
    addCommand: noop,
    param: (_, fallback) => fallback,
    log: (...args) => logs.push(args.join(' ')),
    patchPanel: (_, patch) => Object.assign(panels[0], patch),
    askModel: async () => '',
  });
  return {
    tick() { now += 600; timers.get(600)(); },
    dispose: module.exports.dispose,
    panels, logs,
  };
}

test('历史命令经过真实文件 IPC，多窗口与旧命令互不覆盖', async t => {
  const host = await bootTestHost(t);
  const { safePath } = require('../dist/main/fsapi');
  const runtimeFile = (rel) => {
    const abs = safePath(rel);
    assert.ok(abs.startsWith(host.userData + path.sep), 'only the isolated runtime directory may be written');
    return abs;
  };
  const realWrite = (...args) => host.invoke('fs:write', ...args);
  const contents = rel => JSON.parse(fs.readFileSync(runtimeFile(rel), 'utf8'));
  const initial = { at: 70, entries: [{
    key: KEY, title: '原始标题', why: 'end', from: 100, to: 101, ord: 100,
    msgs: [
      { id: 'm1', role: 'user', content: 'history one', createdAt: 100 },
      { id: 'm2', role: 'assistant', content: 'history two', createdAt: 101 },
    ],
  }] };
  const start = (overrides) => {
    assert.equal(realWrite(BOX, JSON.stringify(initial)).ok, true);
    return pluginFor(runtimeFile, overrides);
  };

  await t.test('旧窗口重开后，较小或相同 seq 的新指令仍执行', () => {
    const plugin = start();
    try {
      for (const [seq, title] of [[15, '旧窗口十五'], [1, '重开一'], [1, '第二窗口一']]) {
        assert.equal(realWrite(CMD, JSON.stringify({ cmds: [{ ...command(title), seq, pid: PANEL }] })).ok, true);
        plugin.tick();
        assert.equal(contents(BOX).entries.find(e => e.key === KEY).title, title);
      }
    } finally { plugin.dispose(); }
  });

  await t.test('两个窗口并发与期间的旧队列写入都能处理，同窗指令保持顺序', async () => {
    const applied = [];
    const plugin = start({
      writeFileSync(abs, text, ...args) {
        const box = runtimeFile(BOX);
        if (abs === box || abs.startsWith(box + '.')) applied.push(JSON.parse(text).entries.find(e => e.key === KEY)?.title);
        return fs.writeFileSync(abs, text, ...args);
      },
    });
    try {
      let releaseFirst;
      const ready = new Promise(resolve => { releaseFirst = resolve; });
      const started = [];
      const readWaiters = [];
      async function read(rel, ...args) {
        const snapshot = host.invoke('fs:read', rel, ...args);
        return new Promise(resolve => {
          readWaiters.push(() => resolve(snapshot));
          if (readWaiters.length >= 3) readWaiters.splice(0).forEach(deliver => deliver());
        });
      }
      const a = renderer({ fs: { read, async write(rel, text, ...args) {
        const incoming = JSON.parse(text);
        started.push(incoming.title ?? incoming.cmds?.at(-1)?.title);
        if (started.length === 1) await ready;
        return realWrite(rel, text, ...args);
      } } });
      const b = renderer({ fs: { read, write: async (rel, text) => realWrite(rel, text) } });
      const one = a(PANEL, command('窗口甲先'));
      const two = a(PANEL, command('窗口甲后'));
      const three = b(PANEL, command('窗口乙'));
      await flush();
      assert.equal(realWrite(CMD, JSON.stringify({ cmds: [{ ...command('旧窗口'), seq: 1, pid: PANEL }] })).ok, true);
      const startedBeforeRelease = [...started];
      releaseFirst();
      await Promise.all([one, two, three]);

      plugin.tick();
      assert.deepEqual(startedBeforeRelease, ['窗口甲先']);
      assert.equal(applied.filter(title => title === '窗口甲先').length, 1);
      assert.equal(applied.filter(title => title === '窗口甲后').length, 1);
      assert.equal(applied.filter(title => title === '窗口乙').length, 1);
      assert.equal(applied.filter(title => title === '旧窗口').length, 1);
      assert.ok(applied.indexOf('窗口甲先') < applied.indexOf('窗口甲后'));
      assert.deepEqual(fs.readdirSync(runtimeFile(INBOX)), []);
    } finally { plugin.dispose(); }
  });

  await t.test('明确写失败返回原因，后续写不会被失败锁住', async () => {
    let attempt = 0;
    const send = renderer({ fs: {
      async read(rel) { return host.invoke('fs:read', rel); },
      async write(...args) {
        if (++attempt === 1) return { ok: false, error: 'queue read-only fixture' };
        return realWrite(...args);
      },
    } });
    await assert.rejects(send(PANEL, command('失败')), /queue read-only fixture/);
    await assert.doesNotReject(send(PANEL, command('重试')));
    const plugin = start();
    plugin.dispose();
  });

  await t.test('超过旧上限的命令逐条交付，成功领取后重载只重试清理', async () => {
    const applied = [];
    const boxPath = runtimeFile(BOX);
    const modified = (abs, text) => {
      if (abs === boxPath || abs.startsWith(boxPath + '.')) {
        applied.push(JSON.parse(text).entries.find(e => e.key === KEY)?.title);
      }
    };
    let blockClean = true;
    const denied = Object.assign(new Error('busy cleanup file'), { code: 'EBUSY' });
    const overrides = {
      writeFileSync(abs, text, ...args) {
        modified(abs, text);
        return fs.writeFileSync(abs, text, ...args);
      },
      unlinkSync(abs) {
        if (blockClean && String(abs).endsWith('.done')) throw denied;
        return fs.unlinkSync(abs);
      },
    };
    const first = start(overrides);
    let restarted;
    try {
      const send = renderer({ fs: { write: async (...args) => realWrite(...args) } });
      const titles = Array.from({ length: 45 }, (_, i) => '标题 ' + String(i + 1));
      await Promise.all(titles.map(title => send(PANEL, command(title))));
      first.tick();
      assert.deepEqual(applied.slice(-45), titles);

      await send(PANEL, { kind: 'branch', msgId: 'm1', switchToBranch: false });
      first.tick();
      const branches = () => contents(BOX).entries.filter(e => e.why === 'branch').map(e => e.key);
      const firstBranches = branches();
      assert.equal(firstBranches.length, 1);
      assert.ok(fs.readdirSync(runtimeFile(INBOX)).every(name => name.endsWith('.done')));
      first.dispose();
      restarted = pluginFor(runtimeFile, overrides);
      restarted.tick();
      assert.deepEqual(branches(), firstBranches);
      blockClean = false;
      restarted.tick();
      assert.deepEqual(fs.readdirSync(runtimeFile(INBOX)), []);
      assert.deepEqual(branches(), firstBranches);
    } finally { restarted?.dispose(); first.dispose(); }
  });

  await t.test('写入历史失败时不会切到新分支，失败命令和已有历史都留在磁盘', async () => {
    let fail = false;
    const boxPath = runtimeFile(BOX);
    const denied = Object.assign(new Error('history archive fixture is read-only'), { code: 'EACCES' });
    const plugin = start({
      writeFileSync(abs, ...args) {
        if (fail && (abs === boxPath || abs.startsWith(boxPath + '.'))) throw denied;
        return fs.writeFileSync(abs, ...args);
      },
    });
    try {
      const send = renderer({ fs: { write: async (...args) => realWrite(...args) } });
      const before = fs.readFileSync(boxPath, 'utf8');
      await send(PANEL, { kind: 'branch', msgId: 'm1', switchToBranch: true });
      fail = true;
      plugin.tick();
      assert.equal(plugin.panels[0].chat.length, 2);
      assert.equal(fs.readFileSync(boxPath, 'utf8'), before);
      assert.ok(plugin.logs.some(line => line.includes(denied.message)));
      assert.ok(fs.readdirSync(runtimeFile(INBOX)).some(name => name.endsWith('.failed')));
    } finally { plugin.dispose(); }
  });
});
