const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '..', 'plugins', 'desk-notify', 'index.js'), 'utf8');
const journalRel = '.ensoul/state/turn-journal.json';
const journal = path.join('isolated-desk-notify', journalRel);

function fixture({ modern = true, platform = 'win32', staticActivation = true, pendingActivation, sound = false,
  enabled = true, soundAllDone = true, headless, envHeadless, argv = [], electron = true,
  nativeSound = false } = {}) {
  const events = [];
  const notifications = [];
  const commands = new Map();
  const panels = new Map();
  const rows = [];
  const io = [];
  const journals = new Map();
  const failStats = new Set();
  let preferredJournal = journal;
  let journalParses = 0;
  let nextRead;
  let revision = 0n;
  const intervals = new Map();
  const settings = { enabled, sound, soundAllDone };
  let panelReads = 0;
  let nextInterval = 0;
  const app = new EventEmitter();
  app.on('activate', () => events.push(['main']));
  let activation;
  let activationRegistrations = 0;
  let plugin;
  let now = 1000;

  function writeJournal(file, content, stats = {}) {
    const text = typeof content === 'string' ? content : JSON.stringify({ turns: content });
    const time = BigInt(now) * 1_000_000n + ++revision;
    const mtimeNs = stats.mtimeNs ?? time;
    journals.set(file, {
      text,
      stats: {
        dev: 1n, ino: 10n, birthtimeNs: 1n, size: BigInt(Buffer.byteLength(text)),
        mtimeMs: Number(mtimeNs / 1_000_000n), mtimeNs, ctimeNs: time, ...stats,
      },
    });
  }
  writeJournal(journal, rows);

  function advance(ms) {
    const end = now + ms;
    while (true) {
      const next = [...intervals.values()].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      now = next.at;
      next.at += next.delay;
      next.run();
    }
    now = end;
  }

  class Notification extends EventEmitter {
    static isSupported() { return true; }
    show() { notifications.push(this); }
    constructor(options) {
      super();
      this.options = options;
    }
  }
  if (staticActivation) {
    Notification.handleActivation = (handler) => {
      activationRegistrations++;
      activation = handler;
      if (pendingActivation) handler(pendingActivation);
    };
  }
  const browserWindow = {
    isDestroyed: () => false,
    isFocused: () => false,
    isAlwaysOnTop: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    moveTop() {},
    focus() { events.push(['unrelated-window']); },
  };
  const fs = {
    statSync(name, options) {
      io.push(['stat', name]);
      if (failStats.delete(name)) throw new Error('fixture cannot stat this file yet');
      const file = journals.get(name);
      if (!file) throw new Error('fixture has no such file');
      return options?.bigint ? file.stats : { mtimeMs: file.stats.mtimeMs };
    },
    readFileSync(name) {
      io.push(['read', name]);
      const file = journals.get(name);
      if (!file) throw new Error('fixture has no such file');
      const afterRead = nextRead;
      nextRead = undefined;
      afterRead?.();
      return file.text;
    },
    existsSync(file) {
      if (nativeSound) io.push(['exists', file]);
      return nativeSound && file.endsWith('.wav');
    },
  };
  function mount() {
    const module = { exports: {} };
    vm.runInNewContext(source, {
      module,
      __dirname: path.join(__dirname, '..', 'plugins', 'desk-notify'),
      require(name) {
        if (name === 'electron') {
          if (!electron) throw new Error('fixture has no Electron');
          return { app, BrowserWindow: { getAllWindows: () => [browserWindow] }, Notification,
            shell: { beep: () => events.push(['sound']) } };
        }
        if (name === 'koffi' && nativeSound) return { load() {
          events.push(['winmm-load']);
          return { func: () => file => { events.push(['winmm-sound', file]); return true; } };
        } };
        if (name === 'fs') return fs;
        if (name === 'path') return path;
        if (name === 'node:crypto' || name === 'crypto') return require('node:crypto');
        throw new Error('Unexpected dependency in desk-notify: ' + name);
      },
      t: (message, params = {}) => message.replace(/\{(\w+)\}/g, (match, key) => params[key] ?? match),
      Date: class extends Date { static now() { return now; } },
      process: { platform, env: envHeadless === undefined ? {} : { ENSOUL_HEADLESS: envHeadless }, argv },
      URLSearchParams, Buffer,
      JSON: {
        stringify: JSON.stringify,
        parse(text) {
          if (typeof text === 'string' && text.startsWith('{"turns"')) journalParses++;
          return JSON.parse(text);
        },
      },
      setInterval(run, delay) {
        const id = ++nextInterval;
        intervals.set(id, { run, delay, at: now + delay });
        return id;
      },
      clearInterval(id) { intervals.delete(id); },
      setTimeout() { throw new Error('unexpected window retry'); },
    });
    plugin = module.exports;
    plugin.setup(api);
  }
  const api = {
    ...(typeof headless === 'boolean' ? { headless } : {}),
    addCommand(command, handler) { commands.set(command.id, handler); },
    dataPath(relative) { return relative === journalRel ? preferredJournal : path.join('isolated-desk-notify', relative); },
    param(key) { return settings[key] ?? plugin.params[key]?.default; },
    panels() { panelReads++; return [...panels.values()]; },
    activatePanel(id) { events.push(['legacy', id]); return panels.has(id); },
    ...(modern ? { focusPanel(id) { events.push(['panel', id]); return panels.has(id); } } : {}),
    log() {},
  };
  function start(id, title = 'test task', text = 'test result') {
    panels.set(id, { id, title, chat: [{ role: 'assistant', content: text }] });
    const row = { panelId: id, status: 'running', at: now };
    rows.push(row);
    writeJournal(journal, rows);
    return row;
  }
  function finish(row) {
    row.status = 'done';
    row.endedAt = ++now;
    writeJournal(journal, rows);
    advance(1500);
    return notifications.at(-1);
  }
  mount();
  return {
    events, notifications, panels, io, intervals, advance, start, finish,
    writeJournal,
    preferJournal(file) { preferredJournal = file; },
    removeJournal(file) { journals.delete(file); },
    failStatOnce(file) { failStats.add(file); },
    afterJournalRead(fn) { nextRead = fn; },
    get activationRegistrations() { return activationRegistrations; },
    get journalParses() { return journalParses; },
    get panelReads() { return panelReads; },
    activate(args) { activation(args); },
    dispose() { plugin.dispose(); },
    reload(next) {
      plugin.dispose();
      Object.assign(settings, next);
      mount();
    },
    complete(id, title, text) { return finish(start(id, title, text)); },
    selfTest() { return { message: commands.get('notify')(), notification: notifications.at(-1) }; },
    ring(key) { return commands.get('ring')(key); },
  };
}

function activationFor(notification) {
  const encoded = notification.options.toastXml?.match(/\blaunch="([^"]+)"/)?.[1];
  return { type: 'click', arguments: encoded?.replace(/&amp;/g, '&') ?? 'type=click&tag=unmarked' };
}

test('a completion toast waits for a click and focuses its original live panel', () => {
  const host = fixture({ platform: 'linux' });
  const floating = host.complete('floating-task');
  const expired = host.complete('closed-task');

  assert.deepEqual(host.events, []);
  host.panels.delete('closed-task');
  floating.emit('click');
  expired.emit('click');
  assert.deepEqual(host.events, [['panel', 'floating-task'], ['panel', 'closed-task']]);
});

test('Windows activates the specific toast and leaves unrelated events alone', () => {
  const host = fixture();
  const earlier = host.complete('first&=面板', 'Title <one>', 'Result & <detail>');
  const later = host.complete('later-task');
  assert.deepEqual(host.events, []);

  const earlierActivation = activationFor(earlier);
  host.activate(earlierActivation);
  earlier.emit('click');
  later.emit('click');
  host.activate(activationFor(later));
  host.activate({ type: 'click', arguments: 'type=click&tag=other-plugin' });
  host.activate({ type: 'click', arguments: '' });
  host.activate({ ...earlierActivation, type: 'reply' });

  assert.deepEqual(host.events, [['panel', 'first&=面板'], ['panel', 'later-task']]);
  assert.match(earlier.options.toastXml, /Title &lt;one&gt;/);
  assert.match(earlier.options.toastXml, /Result &amp; &lt;detail&gt;/);
  assert.match(earlier.options.toastXml, /<audio silent="true"\s*\/>/);
  assert.ok(!earlierActivation.arguments.includes('Title'));
  assert.ok(!earlierActivation.arguments.includes('Result'));
  const reopened = fixture({ pendingActivation: earlierActivation });
  assert.deepEqual(reopened.events, [['panel', 'first&=面板']]);

  const selfCheck = host.selfTest().notification;
  host.activate(activationFor(selfCheck));
  selfCheck.emit('click');
  assert.deepEqual(host.events.at(-1), ['main']);
  assert.equal(host.events.length, 3);

  const audible = fixture({ sound: true }).complete('audible');
  assert.equal(audible.options.silent, false);
  assert.doesNotMatch(audible.options.toastXml, /<audio\b/);
});

test('self-check is a main-window action and live panels retain the old-core fallback', () => {
  const host = fixture({ modern: false, staticActivation: false });
  const old = host.complete('old-core');
  const stale = host.complete('stale');
  const { message, notification } = host.selfTest();

  assert.deepEqual(host.events, []);
  assert.equal(old.options.toastXml, undefined, 'older Electron uses the default notification');
  assert.match(message, /主窗口/);
  host.panels.delete('stale');
  old.emit('click');
  stale.emit('click');
  notification.emit('click');
  assert.deepEqual(host.events, [['legacy', 'old-core'], ['main'], ['legacy', 'stale'], ['main']]);
});

test('headless notifications neither poll nor play sound, including without Electron', () => {
  const pendingActivation = {
    type: 'click',
    arguments: 'type=click&source=ensoul-desk-notify&tag=11111111-1111-1111-1111-111111111111&panel=',
  };
  for (const options of [
    { argv: ['--headless'] }, { envHeadless: '1' }, { envHeadless: ' TRUE ' },
    { envHeadless: 'yes' }, { envHeadless: 'ON' }, { headless: true, envHeadless: '0' },
    { headless: true, electron: false },
  ]) {
    const host = fixture({ sound: true, nativeSound: true, pendingActivation, ...options });
    assert.equal(host.activationRegistrations, 0, 'must not register Windows notification activation');
    assert.equal(host.intervals.size, 0);
    const row = host.start('headless-task');
    host.advance(1500);
    host.finish(row);
    host.advance(4500);
    assert.match(host.selfTest().message, /无头模式/);
    assert.match(host.ring('soft'), /无头模式/);
    assert.match(host.ring(), /无头模式/);
    assert.deepEqual(host.notifications, []);
    assert.deepEqual(host.events, []);
    assert.deepEqual(host.io, []);
    assert.equal(host.panelReads, 0);
  }
});

test('pure Node /ring never reaches the native sound backend on a headless host', () => {
  const host = fixture({ headless: true, electron: false, nativeSound: true });
  const message = host.ring('soft');
  assert.deepEqual(host.events, []);
  assert.match(message, /无头模式/);
});

test('false launch flags and the explicit desktop host keep notifications and sound available', () => {
  for (const options of [
    { envHeadless: '0' }, { envHeadless: ' false ' },
    { headless: false, envHeadless: '1', argv: ['--headless'] },
  ]) {
    const host = fixture({ nativeSound: true, ...options });
    assert.equal(host.intervals.size, 1);
    assert.equal(host.activationRegistrations, 1);
    assert.ok(host.complete('desktop-task'));
    assert.ok(host.selfTest().notification);
    assert.match(host.ring('soft'), /正在播/);
    assert.ok(host.events.some(([action]) => action === 'winmm-sound'));
  }
});

test('disabling both automatic effects performs no disk polling or panel reads', () => {
  const host = fixture({ enabled: false, soundAllDone: false, sound: true });
  host.advance(60_000);
  assert.deepEqual({
    timers: host.intervals.size,
    journalReads: host.io.filter(([op, file]) => op === 'read' && file === journal).length,
    allDiskCalls: host.io.length,
    panelReads: host.panelReads,
  }, { timers: 0, journalReads: 0, allDiskCalls: 0, panelReads: 0 });
  assert.deepEqual(host.events, []);
  const { notification } = host.selfTest();
  assert.ok(notification, 'manual notification self-check is still available');
  assert.deepEqual(host.events, []);
});

test('notifications alone skip the background sound ledgers', () => {
  const host = fixture({ soundAllDone: false });
  host.complete('notification-only');
  assert.equal(host.notifications.length, 1);
  assert.deepEqual([...new Set(host.io.filter(([op]) => op === 'read').map(([, file]) => path.basename(file)))],
    ['turn-journal.json']);
});

function completedRows(host, id) {
  host.panels.set(id, { id, title: id, chat: [] });
  return [{ panelId: id, at: 1250, endedAt: 1500, status: 'done' }];
}

function journalReads(host) {
  return host.io.filter(([op, file]) => op === 'read' && path.basename(file) === 'turn-journal.json');
}

test('one minute of idle polls reads and parses the same journal just once', () => {
  for (const settings of [
    { enabled: true, soundAllDone: false }, { enabled: false, soundAllDone: true },
  ]) {
    const host = fixture(settings);
    host.advance(60_000);
    assert.equal(journalReads(host).length, 1, 'only the initial snapshot reads the file');
    assert.equal(host.journalParses, 1, 'the same bytes are not parsed on later polls');
    assert.equal(host.io.filter(([op, file]) => op === 'stat' && file === journal).length, 42);
    assert.deepEqual(host.notifications, []);
    assert.deepEqual(host.events, []);
  }
});

test('same-size replacement, nanosecond mtime and nanosecond ctime change the snapshot', () => {
  const host = fixture({ soundAllDone: false });
  const time = 3_000_000_000n;
  const first = { ino: 20n, mtimeNs: time, ctimeNs: time };
  const changes = [
    ['a-one', first],
    ['b-two', { ...first, ino: 21n }],
    ['c-tri', { ...first, ino: 21n, mtimeNs: time + 1n }],
    ['d-for', { ...first, ino: 21n, mtimeNs: time + 1n, ctimeNs: time + 1n }],
  ];
  const readsAtStart = journalReads(host).length;
  for (const [index, [id, stats]] of changes.entries()) {
    host.writeJournal(journal, completedRows(host, id), stats);
    host.advance(1500);
    assert.equal(host.notifications.length, index + 1);
    assert.equal(journalReads(host).length, readsAtStart + index + 1);
  }
  host.advance(4500);
  assert.equal(host.notifications.length, changes.length, 'stable snapshots do not repeat a completed turn');
  assert.equal(journalReads(host).length, readsAtStart + changes.length);
});

test('source switches, a missing file and a failed stat never hold the old snapshot', () => {
  const host = fixture({ soundAllDone: false });
  const project = path.join('different-project', journalRel);
  const metadata = { ino: 30n, mtimeNs: 3_000_000_000n, ctimeNs: 3_000_000_000n };
  host.writeJournal(journal, completedRows(host, 'main'), metadata);
  host.advance(1500);

  host.writeJournal(project, completedRows(host, 'proj'), metadata);
  host.preferJournal(project);
  host.advance(1500);
  assert.equal(journalReads(host).at(-1)[1], project);
  assert.equal(host.notifications.length, 2);

  host.removeJournal(project);
  host.advance(1500);
  assert.equal(journalReads(host).at(-1)[1], journal);
  host.removeJournal(journal);
  host.advance(1500);
  host.writeJournal(journal, completedRows(host, 'back'), metadata);
  host.advance(1500);
  assert.equal(host.notifications.length, 3, 'a returning file is read even at the old fingerprint');

  host.failStatOnce(journal);
  host.advance(1500);
  host.writeJournal(journal, completedRows(host, 'stat'), metadata);
  host.advance(1500);
  assert.equal(host.notifications.length, 4, 'after a failed stat the same fingerprint retries');
});

test('partial JSON and replacement during a read retry without announcing the wrong file', () => {
  const host = fixture({ platform: 'linux', soundAllDone: false });
  const readyRows = completedRows(host, 'first');
  const readyText = JSON.stringify({ turns: readyRows });
  const clock = { mtimeNs: 4_000_000_000n, ctimeNs: 4_000_000_000n };
  host.writeJournal(journal, readyText.slice(0, -1) + ' ', clock);
  host.advance(1500);
  assert.equal(host.notifications.length, 0);
  host.writeJournal(journal, readyText, clock);
  host.advance(1500);
  assert.equal(host.notifications.length, 1, 'the same fingerprint recovers after a partial write');

  const obsolete = completedRows(host, 'older');
  const replacement = completedRows(host, 'newer');
  host.writeJournal(journal, obsolete, { ...clock, ino: 20n });
  host.afterJournalRead(() => host.writeJournal(journal, replacement, { ...clock, ino: 21n }));
  host.advance(1500);
  assert.equal(host.notifications.length, 1, 'an unstable read is discarded');
  host.advance(1500);
  assert.equal(host.notifications.length, 2);
  host.notifications.at(-1).emit('click');
  assert.deepEqual(host.events, [['panel', 'newer']]);

  host.writeJournal(journal, completedRows(host, 'again'), { ...clock, ino: 22n });
  host.afterJournalRead(() => host.failStatOnce(journal));
  host.advance(1500);
  assert.equal(host.notifications.length, 2);
  host.advance(1500);
  assert.equal(host.notifications.length, 3, 'the post-read stat failure does not cache the read');
});

test('invalid journal shape is retried and unavailable file identity disables caching', () => {
  const host = fixture({ soundAllDone: false });
  const valid = JSON.stringify({ turns: completedRows(host, 'shape-first') });
  const stamp = { ino: 31n, mtimeNs: 5_000_000_000n, ctimeNs: 5_000_000_000n };
  host.writeJournal(journal, valid.replace('"turns"', '"junks"'), stamp);
  host.advance(1500);
  assert.equal(host.notifications.length, 0);
  host.writeJournal(journal, valid, stamp);
  host.advance(1500);
  assert.equal(host.notifications.length, 1, 'parseable but invalid journal data must not be cached');

  const incomplete = { ...stamp, ino: 0n };
  host.writeJournal(journal, completedRows(host, 'no-file-id'), incomplete);
  host.advance(1500);
  host.writeJournal(journal, completedRows(host, 'new-content'), incomplete);
  host.advance(1500);
  assert.equal(host.notifications.length, 3, 'read afresh when the filesystem cannot verify file identity');
});

test('remount ignores completed work from the off period and notices later completions once', () => {
  const host = fixture({ soundAllDone: false });
  host.complete('before-disabling');
  assert.equal(host.notifications.length, 1);

  host.reload({ enabled: false });
  host.complete('completed-while-off');
  const running = host.start('running-across-remount');
  host.advance(4500);
  assert.equal(host.notifications.length, 1);

  host.reload({ enabled: true });
  assert.equal(host.intervals.size, 1);
  host.advance(3000);
  assert.equal(host.notifications.length, 1);
  host.finish(running);
  host.advance(4500);
  assert.equal(host.notifications.length, 2);
  assert.match(host.notifications.at(-1).options.title, /干完了/);
  host.dispose();
  assert.equal(host.intervals.size, 0);
  host.complete('after-dispose');
  assert.equal(host.notifications.length, 2);
});

test('sound alone rings once after the running batch settles', () => {
  const host = fixture({ enabled: false, platform: 'linux' });
  const first = host.start('first task');
  const second = host.start('second task');
  host.advance(1500);
  host.finish(first);
  host.advance(4500);
  assert.deepEqual(host.events, []);
  host.finish(second);
  host.advance(4500);
  assert.equal(host.notifications.length, 0);
  assert.deepEqual(host.events, [['sound']]);
});
