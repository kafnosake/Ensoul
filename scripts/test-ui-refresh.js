'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../plugins/ui-refresh/index.js');
const source = fs.readFileSync(filename, 'utf8');
const fixtureRoot = path.resolve(__dirname, '..', 'ui-refresh-in-memory');
const brandedApp = path.join(fixtureRoot, '.electron', 'brand', 'resources', 'app');
const renderer = pathToFileURL(path.join(fixtureRoot, 'dist', 'renderer', 'index.html')).href;
const appUrl = (mode = 'main') => renderer + '?mode=' + mode;
const flush = () => new Promise(resolve => setImmediate(resolve));

function windowAt(url, state = 'ready') {
  const target = { url, state, checks: 0, reloads: 0, direct: 0 };
  target.webContents = {
    getURL: () => target.url,
    async executeJavaScript(script) {
      target.checks++;
      const page = target.state === 'legacy' ? {} : {
        __ensoulRequestRefresh() {
          if (target.state === 'editing') return 'editing';
          target.reloads++;
          return 'reloading';
        },
      };
      return vm.runInNewContext(script, { window: page, location: { href: target.navigatedTo || target.url } });
    },
    reloadIgnoringCache() { target.direct++; },
  };
  return target;
}

function fixture(t, windows, branded = false) {
  const watchers = new Map();
  const intervals = new Set();
  const timeouts = new Set();
  const statuses = [];
  const logs = [];
  let running = false;
  let mtime = 0;
  let builds = 0;
  let onBuild = () => {};
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    process: { platform: process.platform, env: branded ? { ENSOUL_SOURCE_ROOT: fixtureRoot } : {} },
    t: (value) => value,
    URL,
    require(name) {
      if (name === 'electron') return {
        app: { getAppPath: () => branded ? brandedApp : fixtureRoot },
        BrowserWindow: { getAllWindows: () => windows },
      };
      if (name === 'fs') return {
        existsSync: directory => !directory.startsWith(brandedApp + path.sep),
        watch(directory, _, listener) {
          watchers.set(directory, listener);
          return { close() { watchers.delete(directory); } };
        },
        statSync: () => ({ isFile: () => true, mtimeMs: ++mtime }),
        mkdirSync() {},
        writeFileSync: (_, value) => statuses.push(JSON.parse(value)),
      };
      if (name === 'url' || name === 'node:url' || name === 'path') return require(name);
      throw new Error('Unexpected dependency: ' + name);
    },
    setTimeout(callback) { timeouts.add(callback); return callback; },
    clearTimeout(callback) { timeouts.delete(callback); },
    setInterval(callback) { intervals.add(callback); return callback; },
    clearInterval(callback) { intervals.delete(callback); },
  }, { filename });
  const plugin = module.exports;
  plugin.setup({
    param: (key, fallback) => key === 'enabled' || fallback,
    log: (line) => logs.push(line),
    panels: () => [{ id: 'panel' }],
    isRunning: () => running,
    dataPath: (name) => path.join(fixtureRoot, name),
    async buildProject() { builds++; await onBuild(); return { ok: true }; },
  });
  t.after(() => plugin.dispose());
  return {
    statuses, logs, intervals,
    builds: () => builds,
    setRunning: (value) => { running = value; },
    duringBuild: (fn) => { onBuild = fn; },
    async edit() {
      watchers.get(path.join(fixtureRoot, 'src', 'renderer'))?.('change', 'test.tsx');
      for (const callback of [...timeouts]) { timeouts.delete(callback); callback(); }
      await flush();
    },
    async tick() {
      for (const callback of [...intervals]) callback();
      await flush();
    },
  };
}

test('only the current Ensoul renderer can refresh and an editing window retries separately', async (t) => {
  const safe = windowAt(appUrl());
  const editing = windowAt(appUrl('floating'), 'editing');
  const old = windowAt(appUrl('widget'), 'legacy');
  const remote = windowAt('https://remote.invalid/index.html?mode=main');
  const hud = windowAt('data:text/html,example');
  const shot = windowAt(appUrl('shot'));
  const navigated = windowAt(appUrl('widget'));
  navigated.navigatedTo = 'https://remote.invalid/';
  const windows = [safe, editing, old, remote, hud, shot, navigated];
  const host = fixture(t, windows);
  await host.edit();

  assert.deepEqual(windows.map(w => [w.checks, w.reloads, w.direct]), [
    [1, 1, 0],
    [1, 0, 0],
    [1, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [1, 0, 0],
  ]);
  assert.equal(host.statuses.at(-1).reloaded, 1);
  assert.equal(host.statuses.at(-1).held, true);
  assert.equal(host.builds(), 1);

  await host.tick();
  assert.equal(safe.checks, 1);
  assert.equal(editing.checks, 2);
  assert.equal(host.statuses.at(-1).held, true);
  editing.state = 'ready';
  await host.tick();
  assert.equal(editing.reloads, 1);
  assert.equal(host.statuses.at(-1).held, false);
  assert.equal(host.statuses.at(-1).reloaded, 2);
  assert.equal(host.intervals.size, 0);
  assert.equal(host.builds(), 1);
});

test('the branded launcher watches and refreshes the source checkout', async (t) => {
  const sourceWindow = windowAt(appUrl());
  const wrapperWindow = windowAt(pathToFileURL(path.join(brandedApp, 'dist', 'renderer', 'index.html')).href + '?mode=main');
  const host = fixture(t, [sourceWindow, wrapperWindow], true);
  await host.edit();
  assert.equal(host.builds(), 1, 'editing the source must trigger a renderer build');
  assert.equal(sourceWindow.reloads, 1);
  assert.equal(wrapperWindow.checks, 0);
});

test('a task started during build still holds refresh until it finishes', async (t) => {
  const target = windowAt(appUrl());
  const host = fixture(t, [target]);
  host.duringBuild(() => { host.setRunning(true); });
  await host.edit();
  assert.equal(target.checks, 0);
  assert.equal(host.statuses.at(-1).held, true);
  await host.tick();
  assert.equal(target.checks, 0);
  host.setRunning(false);
  await host.tick();
  assert.equal(target.reloads, 1);
  assert.equal(host.statuses.at(-1).held, false);
});
