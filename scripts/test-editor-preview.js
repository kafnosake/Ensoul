const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const bin = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, bin);
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-editor-preview-'));

function installFixtureApi() {
  localStorage.setItem('ensoul.lang', 'zh');
  const effects = window.fixture = { reads: [], writes: [], copies: [], errors: [], reply: null, disk: null, keys: [] };
  window.addEventListener('keydown', event => {
    setTimeout(() => effects.keys.push({
      trusted: event.isTrusted, prevented: event.defaultPrevented, targetWindow: event.target === window,
    }), 0);
  }, true);
  window.addEventListener('mousemove', event => { effects.pointerY = event.clientY; });
  window.addEventListener('error', e => effects.errors.push(e.message));
  window.addEventListener('unhandledrejection', e => effects.errors.push(String(e.reason)));
  window.ensoul = {
    fs: {
      readVersioned: file => new Promise(resolve => effects.reads.push({ file, resolve })),
      write: async (file, text, _panelId, expected, options) => {
        effects.writes.push({ file, text, expected, allowMissing: options?.allowMissing });
        if (effects.reply) return effects.reply;
        const version = { hash: 'written', size: text.length, mtimeMs: 3 };
        if (effects.disk) {
          const found = effects.disk.version;
          if (expected && expected.hash !== found.hash) return { ok: false, conflict: true, current: found };
          effects.disk = { text, version };
        }
        return { ok: true, version };
      },
      saveCopy: async (file, text) => {
        effects.copies.push({ file, text });
        return { ok: true, path: `${file}.copy` };
      },
    },
    panel: { patch: async () => true },
    ui: { onLang: () => () => {} },
  };
}

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorBody } from './src/renderer/panel/EditorBody';
import { markActivePanel } from './src/renderer/ui/active-panel';

function FocusSplit({ scenario }) {
  const wrap = (id, children) => (
    <section className="panel-zoom-box" style={{ width: 220, height: 260 }}
      onMouseEnter={() => { markActivePanel(id); window.fixture.hovered = id; }}>
      <div className="panel-surface" data-panel-id={id}>{children}</div>
    </section>
  );
  const editor = id => (
    <EditorBody panel={{ id, kind: 'editor', file: id + '.txt', spec: { text: '草稿 ' + id },
      fileVersion: { hash: id, size: 42, mtimeMs: 1 }, fileDirty: true }} setText={() => {}} />
  );
  return <div data-keyboard-scenario={scenario} style={{ display: 'flex' }}>
    {wrap('focus-a', <>
      {editor('focus-a')}
      <button id="panel-a-action">面板动作</button>
      <div className="chatdock"><textarea id="panel-a-chat" /></div>
    </>)}
    {wrap('focus-b', editor('focus-b'))}
    {wrap('focus-chat', <div className="chatdock"><textarea id="focus-chat" /></div>)}
  </div>;
}

function Fixture() {
  const [panel, setPanel] = React.useState(null);
  const [split, setSplit] = React.useState('');
  window.showSplit = setSplit;
  window.showEditor = ({ file, text, version, dirty = false }) => {
    setPanel({ id: 'preview-test', kind: 'editor', file, spec: { text }, fileVersion: version, fileDirty: dirty });
    markActivePanel('preview-test');
  };
  if (split) return <FocusSplit key={split} scenario={split} />;
  return panel && <EditorBody key={panel.file} panel={panel}
    setText={text => setPanel(previous => ({ ...previous, spec: { text } }))} />;
}
createRoot(document.getElementById('app')).render(<Fixture/>);
`;

function electronMain() {
  const assert = require('node:assert/strict');
  const { createHash } = require('node:crypto');
  const { app, BrowserWindow } = require('electron');
  const path = require('node:path');

  app.setName('ensoul-editor-preview-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const version = (hash, preview, size = 8) => ({ hash, size, mtimeMs: 1, preview });
  const largeText = '（这个文件有 400 KB，先不整个读进来）';
  const binaryText = '（二进制文件，12 KB）';
  const draft = '手写草稿\n保留换行';
  let win;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
      done({ cancel: !/^(file|data):/.test(url) });
    });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = js => win.webContents.executeJavaScript(js);
    const state = () => x(`(() => {
      const el = document.querySelector('.editor-body');
      const field = el?.querySelector('textarea');
      return {
        ready: !!window.showEditor,
        file: el?.querySelector('.editor-path')?.textContent,
        editable: !!field && !field.readOnly,
        value: field?.value,
        content: el?.textContent || '',
        buttons: [...(el?.querySelectorAll('button') || [])].map(b => b.title ? b.title : b.textContent.trim()),
        merging: !!el?.querySelector('.editor-merge'),
        reads: window.fixture.reads.map(r => r.file),
        writes: window.fixture.writes,
        copies: window.fixture.copies,
        errors: window.fixture.errors,
        keys: window.fixture.keys,
        hovered: window.fixture.hovered,
        pointerY: window.fixture.pointerY,
        keyboardScenario: document.querySelector('[data-keyboard-scenario]')?.dataset.keyboardScenario,
      };
    })()`);
    const waitFor = async (label, condition) => {
      const deadline = Date.now() + 2500;
      let current;
      do {
        current = await state();
        if (condition(current)) return current;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      throw Error(`等待 ${label} 超时 ${JSON.stringify(current)}`);
    };
    await waitFor('挂载测试组件', s => s.ready);
    const open = async panel => {
      await x(`window.showEditor(${JSON.stringify(panel)})`);
      return waitFor(panel.file, s => s.file === panel.file);
    };
    const click = label => x(`(() => {
      const button = [...document.querySelectorAll('.editor-body button')].find(b =>
        b.title === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)});
      if (!button) throw Error('没有按钮 ' + ${JSON.stringify(label)});
      button.click();
    })()`);
    const key = () => x(`window.dispatchEvent(new KeyboardEvent('keydown',
      { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))`);
    const resolveRead = (file, reply) => x(`(() => {
      const read = window.fixture.reads.findLast(r => r.file === ${JSON.stringify(file)});
      if (!read) throw Error('没有读盘请求');
      read.resolve(${JSON.stringify(reply)});
    })()`);
    const setWriteReply = reply => x(`window.fixture.reply = ${JSON.stringify(reply)}`);
    const setDisk = disk => x(`window.fixture.disk = ${JSON.stringify(disk)}`);
    const verifyReadOnly = async (s, expected) => {
      assert.equal(s.editable, false, '只读版本不出现可编辑的文本框');
      assert.ok(!s.buttons.includes('保存（Ctrl+S）'), '只读版本没有保存按钮');
      assert.ok(!s.buttons.includes('源码'));
      assert.equal(await key(), true, '只读版本不接管 Ctrl+S');
      assert.equal((await state()).writes.length, s.writes.length);
      if (expected) assert.ok(s.content.includes(expected), s.content);
    };

    const failures = [];
    const check = async (label, fn) => {
      try { await fn(); console.log(`通过 ${label}`); }
      catch (e) { failures.push(`${label}\n${e.stack || e}`); }
    };
    for (const [kind, text, expected = text] of [
      ['large', largeText],
      ['binary', binaryText],
      ['directory', '', '这是一个目录'],
      ['encoding', '这个文件不是 UTF-8 文本，只能预览。'],
      ['unreadable', '读取失败：EACCES: permission denied'],
    ]) {
      await check(`显式 ${kind} 预览`, async () => {
        const s = await open({ file: `${kind}.txt`, text, version: version(kind, kind) });
        await verifyReadOnly(s, expected);
      });
    }

    await check('旧版占位内容等磁盘核验，核验后保持只读', async () => {
      const file = 'old-large.txt';
      const s = await open({ file, text: largeText, version: version('old-large', undefined, 409600), dirty: true });
      await verifyReadOnly(s);
      await waitFor('按当前文件读盘', s => s.reads.includes(file));
      await resolveRead(file, { text: largeText, version: version('new-large', 'large', 409600) });
      const checked = await waitFor('只读结果', s => s.content.includes(largeText));
      await verifyReadOnly(checked, largeText);
      assert.ok(!checked.buttons.includes('另存副本'));
    });

    await check('普通文本就是占位句时仍可编辑', async () => {
      const file = 'literal.txt';
      const textVersion = version(createHash('sha256').update(largeText).digest('hex'), undefined, Buffer.byteLength(largeText));
      await open({ file, text: largeText, version: textVersion });
      const first = await waitFor('可编辑或请求核验', s => s.editable || s.reads.includes(file));
      if (first.reads.includes(file)) await resolveRead(file, { text: largeText, version: textVersion });
      const editable = await waitFor('核验为普通正文', s => s.editable);
      assert.equal(editable.value, largeText);
      assert.ok(editable.buttons.includes('保存（Ctrl+S）'));
    });

    await check('未保存草稿恰是占位字样，核验基线后仍保留草稿', async () => {
      const file = 'literal-draft.txt';
      const original = '磁盘原正文';
      const originalVersion = version(createHash('sha256').update(original).digest('hex'), undefined, Buffer.byteLength(original));
      await open({ file, text: largeText, version: originalVersion, dirty: true });
      const first = await waitFor('恢复草稿或核验基线', s => s.editable || s.reads.includes(file));
      if (first.reads.includes(file)) await resolveRead(file, { text: original, version: originalVersion });
      const restored = await waitFor('恢复为可编辑草稿', s => s.editable);
      assert.equal(restored.value, largeText);
      assert.ok(restored.buttons.includes('保存（Ctrl+S）'));
    });

    await check('旧占位之后磁盘变为可读文本，编辑器显示实际正文', async () => {
      const file = 'now-text.txt';
      const text = '已恢复的磁盘正文';
      const initial = await open({ file, text: binaryText, version: version('old-binary'), dirty: true });
      await verifyReadOnly(initial);
      await waitFor('核验已可读的文件', s => s.reads.includes(file));
      await resolveRead(file, { text, version: version('text') });
      const readable = await waitFor('显示实际文本', s => s.editable);
      assert.equal(readable.value, text);
      assert.ok(readable.buttons.includes('保存（Ctrl+S）'));
    });

    for (const [detectedOnSave, kind, error] of [[true, 'binary'], [false, 'binary'], [false, 'unreadable', 'EACCES: permission denied']]) {
      await check(`${detectedOnSave ? '保存冲突' : '对比读盘'}发现 ${kind}`, async () => {
        const file = detectedOnSave ? 'conflict-on-save.txt' : `conflict-on-read-${kind}.txt`;
        const disk = version('disk', kind);
        await setWriteReply({ ok: false, conflict: true, current: detectedOnSave ? disk : version('external') });
        const initial = await open({ file, text: draft, version: version('base'), dirty: true });
        assert.equal(initial.value, draft);
        await click('保存（Ctrl+S）');
        await waitFor('保存冲突', s => s.buttons.includes('另存副本'));
        if (!detectedOnSave) {
          await click('对比后合并');
          await waitFor('读磁盘内容', s => s.reads.includes(file));
          await resolveRead(file, { text: error ? `读取失败：${error}` : binaryText, version: disk, error });
          await waitFor('只读通知或进入对比', s => s.merging || !s.buttons.includes('对比后合并'));
        }
        const s = await state();
        assert.equal(s.merging, false, '占位提示不能进入逐行比较');
        assert.ok(!s.buttons.includes('对比后合并'));
        assert.ok(!s.buttons.includes('确认覆盖'));
        await verifyReadOnly(s, draft);
        if (error) assert.ok(s.content.includes(error), '保留磁盘读失败的具体原因');
        assert.equal(s.writes.length, initial.writes.length + 1);
        await click('另存副本');
        const copied = await waitFor('另存回执', s => s.copies.some(c => c.file === file));
        assert.deepEqual(copied.copies.find(c => c.file === file), { file, text: draft });
      });
    }

    await check('确认覆盖期间磁盘再次变化，保留二进制磁盘文件和草稿', async () => {
      const external = { text: '另一个编辑器中的文字', version: version('reviewed') };
      await setWriteReply(null);
      await setDisk(external);
      const initial = await open({ file: 'second-change.txt', text: draft, version: version('base'), dirty: true });
      await click('保存（Ctrl+S）');
      await waitFor('第一次文本冲突', s => s.buttons.includes('确认覆盖'));
      await setDisk({ text: binaryText, version: version('now-binary', 'binary') });
      await click('确认覆盖');
      const retried = await waitFor('收到第二次写入回执', s => s.writes.length === initial.writes.length + 2);
      assert.equal(retried.writes.at(-1).expected?.hash, external.version.hash, '只确认覆盖第一次看到的磁盘版本');
      const readOnlyAfterRetry = await waitFor('识别二进制磁盘文件', s => !s.buttons.includes('确认覆盖'));
      await verifyReadOnly(readOnlyAfterRetry, draft);
      assert.equal(await x('window.fixture.disk.version.hash'), 'now-binary');
    });

    await check('确认后磁盘未变，一次确认即可保存', async () => {
      const external = { text: '当前磁盘上的文字', version: version('stable') };
      await setWriteReply(null);
      await setDisk(external);
      const initial = await open({ file: 'confirm-stable.txt', text: draft, version: version('base'), dirty: true });
      await click('保存（Ctrl+S）');
      await waitFor('可确认覆盖', s => s.buttons.includes('确认覆盖'));
      await click('确认覆盖');
      const written = await waitFor('成功保存', s =>
        !s.buttons.includes('确认覆盖') && s.writes.length === initial.writes.length + 2);
      assert.equal(written.writes.at(-1).expected?.hash, external.version.hash);
      assert.equal(await x('window.fixture.disk.text'), draft);
    });

    for (const kind of ['binary', 'text', 'missing']) {
      await check(`旧冲突回执无版本时先核盘 ${kind}`, async () => {
        const file = `no-current-${kind}.txt`;
        await setWriteReply({ ok: false, conflict: true });
        const { writes } = await open({ file, text: draft, version: version('base'), dirty: true });
        await click('保存（Ctrl+S）');
        await waitFor('冲突无版本', s => s.buttons.includes('确认覆盖'));
        await click('确认覆盖');
        const verifying = await waitFor('发起核验或直接写入', s =>
          s.reads.includes(file) || s.writes.length > writes.length + 1);
        assert.ok(verifying.reads.includes(file), '确认前必须获得可核验的版本');
        assert.equal(verifying.writes.length, writes.length + 1, '核验回执前无需写盘');
        const verified = kind === 'binary'
          ? { text: binaryText, version: version('binary', 'binary') }
          : kind === 'missing'
            ? { text: '读失败：ENOENT', version: version('missing', undefined, 0), error: 'ENOENT' }
            : { text: '可写文本', version: version('text-current') };
        await setDisk(verified);
        await setWriteReply(null);
        await resolveRead(file, verified);
        if (kind === 'binary') {
          const preview = await waitFor('核验后显示只读', s => !s.buttons.includes('确认覆盖'));
          await verifyReadOnly(preview, draft);
          assert.equal(preview.writes.length, writes.length + 1);
        } else {
          const written = await waitFor('带被核验版本保存', s => s.writes.length === writes.length + 2);
          assert.equal(written.writes.at(-1).expected?.hash, verified.version.hash);
          assert.equal(written.writes.at(-1).allowMissing, kind === 'missing');
          assert.equal(await x('window.fixture.disk.text'), draft);
        }
      });
    }

    await setWriteReply(null);
    await setDisk(null);
    const hover = async id => {
      const point = await x(`(() => {
        const box = document.querySelector('[data-panel-id="' + ${JSON.stringify(id)} + '"]').parentElement.getBoundingClientRect();
        return { x: Math.round(box.left + box.width - 5), y: Math.round(box.top + 5) };
      })()`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
      await waitFor('鼠标经过 ' + id, s => s.hovered === id);
    };
    for (const [label, selector, targetWindow, owner] of [
      ['源码焦点优先于鼠标经过的邻居', '[data-panel-id="focus-a"] .body-code', false, 'focus-a'],
      ['面板按钮焦点同样认所属面板', '#panel-a-action', false, 'focus-a'],
      ['独立聊天输入焦点不触发编辑器保存', '#focus-chat', false, null],
      ['同面板聊天输入焦点也不触发保存', '#panel-a-chat', false, null],
      ['事件发给 window 也认当前焦点', '[data-panel-id="focus-a"] .editor-tools button', true, 'focus-a'],
      ['无焦点时 window 事件仍用原活动面板', null, true, 'focus-b'],
    ]) {
      await check(label, async () => {
        win.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 310 });
        await waitFor('鼠标退出夹具区域', s => s.pointerY === 310);
        await x(`window.showSplit(${JSON.stringify(label)})`);
        await waitFor('分屏夹具更新', s => s.keyboardScenario === label);
        if (selector) {
          const focused = await x(`(() => {
            const field = document.querySelector(${JSON.stringify(selector)});
            field.focus();
            return document.activeElement === field;
          })()`);
          assert.equal(focused, true, '焦点真实落到被测控件');
        }
        await hover('focus-b');
        const focusedAfterHover = await x(selector
          ? `document.activeElement === document.querySelector(${JSON.stringify(selector)})`
          : 'document.activeElement === document.body');
        assert.equal(focusedAfterHover, true, '鼠标经过邻居没有改变浏览器焦点');
        const before = await state();
        if (targetWindow) {
          await key();
        } else {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'S', modifiers: ['control'] });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'S', modifiers: ['control'] });
        }
        const after = await waitFor('键盘事件派发完毕', s => s.keys.length === before.keys.length + 1);
        assert.equal(after.keys.at(-1).trusted, !targetWindow, '原生按键必须由 Chromium 派发');
        assert.equal(after.keys.at(-1).targetWindow, targetWindow, '实际事件目标符合场景');
        assert.deepEqual(after.writes.slice(before.writes.length).map(w => w.file), owner ? [owner + '.txt'] : []);
        assert.equal(after.keys.at(-1).prevented, Boolean(owner));
      });
    }

    assert.deepEqual((await state()).errors, [], '离屏页面没有未捕获异常');
    assert.deepEqual(failures, []);
  }

  const timeout = setTimeout(() => app.exit(2), 30000);
  run().then(() => app.exit(0), e => { console.error(e.stack || e); app.exit(1); }).finally(() => {
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
  });
}

async function main() {
  assert.ok(fs.existsSync(electron), '需先准备仓库的 Electron 运行时');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, loader: 'tsx' },
    bundle: true, outfile: path.join(sandbox, 'fixture.js'), platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  fs.writeFileSync(path.join(sandbox, 'fixture.html'), `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; connect-src 'none';">
    </head><body><div id="app"></div><script>(${installFixtureApi.toString()})();</script>
    <script src="fixture.js"></script></body></html>`);
  const entry = path.join(sandbox, 'main.cjs');
  fs.writeFileSync(entry, `(${electronMain.toString()})();`);
  const env = { ...process.env };
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'ENSOUL_WORKSPACE']) {
    env[key] = path.join(sandbox, key.toLowerCase());
    fs.mkdirSync(env[key]);
  }
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [entry], { cwd: sandbox, env, windowsHide: true, stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, `离屏预览测试失败，测试目录 ${sandbox}`);
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
