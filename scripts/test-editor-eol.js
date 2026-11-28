const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const name = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, name);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-editor-eol-'));

function electronMain() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  const { app, BrowserWindow, ipcMain } = require('electron');

  app.setName('ensoul-editor-eol-test');
  app.setPath('userData', process.env.APPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const diskRoot = process.env.ENSOUL_WORKSPACE;
  const real = require('./real-file.cjs');
  real.setWorkspaceRoot(diskRoot, { trust: true });
  const writes = [];
  const absolute = file => path.join(diskRoot, file);
  const writeDisk = (file, content) => fs.writeFileSync(absolute(file), Buffer.from(content, 'utf8'));
  real.registerFileIpc({
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => {
        const reply = handler(event, ...args);
        if (channel === 'fs:write') writes.push({ file: args[0], text: args[1], expected: args[3], reply });
        return reply;
      });
    },
  }, { openFile: () => {}, refresh: () => {} });

  async function run() {
    await app.whenReady();
    const win = new BrowserWindow({ show: false, webPreferences: {
      offscreen: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs'),
    } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
      done({ cancel: !/^(file|data):/.test(url) });
    });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = script => win.webContents.executeJavaScript(script);
    const state = () => x(`({
      ready: Boolean(window.openEditor),
      value: document.querySelector('.editor-body textarea')?.value,
      caret: document.querySelector('.editor-body textarea')?.selectionStart,
      path: document.querySelector('.editor-path')?.textContent,
      conflict: Boolean(document.querySelector('.editor-conflict')),
      merge: Boolean(document.querySelector('.editor-merge')),
      saving: Boolean(document.querySelector('.editor-saving')),
      errors: window.errors,
    })`);
    const waitFor = async (label, matches) => {
      const until = Date.now() + 3500;
      let last;
      do {
        last = await state();
        if (matches(last)) return last;
        await new Promise(resolve => setTimeout(resolve, 20));
      } while (Date.now() < until);
      throw Error(`等待 ${label} 超时 ${JSON.stringify(last)}`);
    };
    await waitFor('离屏编辑器挂载', s => s.ready);

    const open = async (file, content) => {
      writeDisk(file, content);
      await x(`window.openEditor(${JSON.stringify(file)})`);
      const s = await waitFor('打开 ' + file, s => s.path === file && typeof s.value === 'string');
      assert.equal(s.value, content.replace(/\r\n?/g, '\n'));
    };
    const edit = async (oldLine, nextLine) => {
      const expected = await x(`(() => {
        const field = document.querySelector('.editor-body textarea');
        const from = field.value.indexOf(${JSON.stringify(oldLine)});
        if (from < 0) throw Error('没有待编辑的行');
        field.focus();
        field.setSelectionRange(from, from + ${oldLine.length});
        return {
          value: field.value.slice(0, from) + ${JSON.stringify(nextLine)} + field.value.slice(from + ${oldLine.length}),
          caret: from + ${nextLine.length},
        };
      })()`);
      if (nextLine) {
        await win.webContents.insertText(nextLine);
      } else {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
      }
      const entered = await waitFor('实际 textarea 输入', s => s.value === expected.value);
      assert.equal(entered.caret, expected.caret, '改一行后光标仍在编辑位置');
    };
    const click = label => x(`(() => {
      const button = [...document.querySelectorAll('.editor-body button')].find(b =>
        b.title === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)});
      if (!button) throw Error('按钮不存在 ' + ${JSON.stringify(label)});
      button.click();
    })()`);
    const ctrlS = () => x(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
      { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))`);
    const assertDisk = (file, expected) => {
      const raw = fs.readFileSync(absolute(file));
      const wanted = Buffer.from(expected, 'utf8');
      if (!raw.equals(wanted)) {
        let at = 0;
        while (at < raw.length && raw[at] === wanted[at]) at += 1;
        const context = bytes => JSON.stringify(bytes.subarray(Math.max(0, at - 12), at + 20).toString('utf8'));
        assert.fail('第 ' + at + ' 个字节不一致，磁盘 ' + context(raw) + '，预期 ' + context(wanted));
      }
      const hash = createHash('sha256').update(raw).digest('hex');
      assert.equal(writes.at(-1).reply.version.hash, hash, '保存回执摘要与磁盘原始字节一致');
      assert.equal(writes.at(-1).reply.version.eol, expected.match(/\r\n?|\n/)?.[0], '换行元数据描述实写字节');
    };

    const failures = [];
    const check = async (label, action) => {
      try { await action(); console.log('通过 ' + label); }
      catch (e) { failures.push(label + '\n' + (e.stack || e)); }
    };
    for (const [kind, content] of [
      ['CRLF', '标题\r\n原文\r\n结尾\r\n'],
      ['LF', '标题\n原文\n结尾\n'],
      ['CR', '标题\r原文\r结尾\r'],
      ['mixed', '标题\r\n原文\n结尾\r\n不换行'],
    ]) {
      await check(kind + ' 正常编辑并 Ctrl+S', async () => {
        const file = 'plain-' + kind + '.txt';
        const count = writes.length;
        await open(file, content);
        await edit('原文', '新文');
        await ctrlS();
        await waitFor('普通保存回执', s => writes.length === count + 1 && !s.saving);
        assertDisk(file, content.replace('原文', '新文'));
      });

      await check(kind + ' 外部改动后合并保存', async () => {
        const file = 'merge-' + kind + '.txt';
        const count = writes.length;
        await open(file, content);
        await edit('原文', '本地修改');
        const external = content.replace('原文', '原文在磁盘上刚改了');
        writeDisk(file, external);
        await click('保存（Ctrl+S）');
        await waitFor('显示条件写冲突', s => s.conflict);
        assert.equal(writes.length, count + 1);
        assert.equal(fs.readFileSync(absolute(file), 'utf8'), external);
        await click('对比后合并');
        await waitFor('打开真实行差异', s => s.merge);
        await click('用我的');
        await click('合并并保存');
        await waitFor('合并保存回执', s => writes.length === count + 2 && !s.merge);
        assert.equal(writes.at(-1).expected.hash, createHash('sha256').update(external).digest('hex'),
          '合并继续使用读取的磁盘字节摘要');
        assertDisk(file, content.replace('原文', '本地修改'));
      });
    }

    await check('混合文件插入行沿用附近换行', async () => {
      const file = 'mixed-insert.txt';
      const count = writes.length;
      await open(file, '标头\r\n中间\n保留\r\n收尾');
      await edit('中间', '中间\n插入');
      await ctrlS();
      await waitFor('混合文件插入保存', s => writes.length === count + 1 && !s.saving);
      assertDisk(file, '标头\r\n中间\n插入\n保留\r\n收尾');
    });

    await check('相邻的单 CR 与 LF 不吞掉新空行', async () => {
      const file = 'mixed-empty-line.txt';
      const count = writes.length;
      await open(file, '头\r中\n尾');
      await edit('中', '');
      await ctrlS();
      await waitFor('保存新空行', s => writes.length === count + 1 && !s.saving);
      assertDisk(file, '头\r\r\n尾');
    });

    await check('CRLF 单行草稿重挂后新添一行', async () => {
      const file = 'remounted-crlf.txt';
      const count = writes.length;
      await open(file, '第一行\r\n第二行');
      await edit('第一行\n第二行', '单行草稿');
      assert.equal(await x('window.localDraft()'), '单行草稿');
      await x("window.openEditor('remounted-crlf.txt', '单行草稿')");
      await waitFor('单行草稿已重挂', s => s.value === '单行草稿');
      await edit('单行草稿', '单行草稿\n继续写');
      await ctrlS();
      await waitFor('重挂草稿保存', s => writes.length === count + 1 && !s.saving);
      assertDisk(file, '单行草稿\r\n继续写');
    });

    await check('混合换行的远距离修改保留未动行', async () => {
      const file = 'distant-mixed-edits.txt';
      const count = writes.length;
      const lines = Array.from({ length: 1600 }, (_, i) =>
        'line-' + String(i).padStart(4, '0') + (i % 2 ? '\n' : '\r\n'));
      await open(file, lines.join(''));
      await edit('line-0001', 'line-0001\n插入');
      await edit('line-1500', '末端修改');
      await ctrlS();
      await waitFor('保存相距很远的修改', s => writes.length === count + 1 && !s.saving);
      lines[1] += '插入\n';
      lines[1500] = '末端修改\r\n';
      assertDisk(file, lines.join(''));
    });

    await check('浏览器撤销恢复原始混合分隔符', async () => {
      const file = 'mixed-undo.txt';
      const count = writes.length;
      const original = '头\r\n待删\n尾\r\n';
      await open(file, original);
      await edit('待删\n', '');
      win.webContents.undo();
      await waitFor('撤销原生输入', s => s.value === original.replace(/\r\n/g, '\n'));
      assert.equal(await x('window.localDraft()'), original);
      await ctrlS();
      assert.equal(writes.length, count, '恢复到原始字节后草稿已干净');
    });

    await check('按两边选择合并并沿用磁盘新版 LF', async () => {
      const file = 'new-disk-eol.txt';
      const count = writes.length;
      await open(file, '标头\r\n原文\r\n间隔\r\n旧尾\r\n');
      await edit('原文', '本地修改');
      writeDisk(file, '标头\n原文\n间隔\n新尾\n');
      await ctrlS();
      await waitFor('磁盘换行也参与比较', s => s.conflict);
      await click('对比后合并');
      await waitFor('打开两个差异段', s => s.merge);
      await x("[...document.querySelectorAll('.editor-merge-hunk')][1].querySelector('.editor-merge-pick button:nth-child(2)').click()");
      await click('合并并保存');
      await waitFor('保存两边的选择', s => writes.length === count + 2 && !s.merge);
      assertDisk(file, '标头\n本地修改\n间隔\n新尾\n');
    });

    assert.deepEqual((await state()).errors, []);
    assert.deepEqual(failures, []);
    win.destroy();
  }

  const timer = setTimeout(() => app.exit(3), 35000);
  run().then(() => { clearTimeout(timer); app.exit(0); }, error => {
    clearTimeout(timer); console.error(error.stack || error); app.exit(1);
  });
}

function preload() {
  const { contextBridge, ipcRenderer } = require('electron');
  contextBridge.exposeInMainWorld('ensoul', {
    fs: {
      readVersioned: (file, id) => ipcRenderer.invoke('fs:readVersioned', file, id),
      write: (file, body, id, expected, opts) => ipcRenderer.invoke('fs:write', file, body, id, expected, opts),
    },
    panel: { patch: async () => true },
    ui: { onLang: () => () => {} },
  });
}

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorBody } from './src/renderer/panel/EditorBody';
import { markActivePanel } from './src/renderer/ui/active-panel';

const id = 'editor-eol-fixture';
window.errors = [];
window.addEventListener('error', e => window.errors.push(e.message));
window.addEventListener('unhandledrejection', e => window.errors.push(String(e.reason)));
function App() {
  const [panel, setPanel] = React.useState(null);
  window.localDraft = () => panel?.spec.text;
  window.openEditor = async (file, draft) => {
    const read = await window.ensoul.fs.readVersioned(file, id);
    setPanel(current => ({
      id, kind: 'editor', file, spec: { text: draft ?? read.text }, fileVersion: read.version,
      savedText: read.text, fileDirty: draft !== undefined && draft !== read.text,
      generation: (current?.generation || 0) + 1,
    }));
    markActivePanel(id);
  };
  return panel && <div className='panel-surface' data-panel-id={id}>
    <EditorBody key={panel.generation} panel={panel}
      setText={text => setPanel(current => ({ ...current, spec: { text }, fileDirty: text !== current.savedText }))} />
  </div>;
}
createRoot(document.getElementById('app')).render(<App />);
`;

async function run() {
  const env = { ...process.env, NODE_PATH: path.join(root, 'node_modules'), ENSOUL_SOURCE_ROOT: box };
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'ENSOUL_WORKSPACE']) {
    env[key] = path.join(box, key.toLowerCase());
    fs.mkdirSync(env[key]);
  }
  delete env.ELECTRON_RUN_AS_NODE;
  assert.ok(fs.existsSync(electron), '需先准备仓库的 Electron 运行时');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, loader: 'tsx' },
    bundle: true, outfile: path.join(box, 'renderer.js'), platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await esbuild.build({
    stdin: { contents: [
      "export { setWorkspaceRoot } from './src/main/fsapi';",
      "export { registerFileIpc } from './src/main/file-ipc';",
    ].join('\n'), resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', outfile: path.join(box, 'real-file.cjs'),
  });
  fs.writeFileSync(path.join(box, 'preload.cjs'), `(${preload.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self'; connect-src 'none';">
    </head><body><div id="app"></div><script src="renderer.js"></script></body></html>`);
  const entry = path.join(box, 'main.cjs');
  fs.writeFileSync(entry, `(${electronMain.toString()})();`);
  const child = spawn(electron, [entry], { cwd: box, env, windowsHide: true, stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, `编辑器换行回归失败，测试目录 ${box}`);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
