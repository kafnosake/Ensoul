const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const { isolateTestProfile } = require('./isolated-test-profile.cjs');

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import LibraryPanel from './plugins/library/panel';

const project = { id: 'ticket-project', value: 'project', title: '项目模板', meta: 'chat', placeholder: 'ws' };
const builtIn = { id: 'ticket-app', value: 'builtin', title: '内置模板', meta: 'chat', placeholder: 'app' };
let rows = [project, builtIn];
let nextReceipt;
window.fixture = { calls: [], confirm: false, native: [], writes: [], next: (result) => { nextReceipt = result; } };
window.confirm = () => window.fixture.confirm;
window.ensoul = {
  components: {
    list: async () => rows.map(row => ({ id: row.value, name: row.title })),
    create: async (id) => { window.fixture.native.push(['create', id]); return null; },
    remove: async (id) => { window.fixture.native.push(['remove', id]); return []; },
  },
  ext: {
    section: async () => ({ rows }),
    sectionAction: async (plugin, section, action, id) => {
      window.fixture.calls.push({ plugin, section, action, id });
      const receipt = nextReceipt;
      if (receipt.ok && action === 'drop') rows = rows.filter(row => row.id !== id);
      return { ...receipt, view: { rows } };
    },
  },
};
const fs = {
  readJson: async () => ({ status: 'missing' }),
  write: async (...args) => { window.fixture.writes.push(args); return { ok: true }; },
};
createRoot(document.getElementById('root')).render(<LibraryPanel panel={{ id: 'shelf' }} fs={fs} />);
`;

function electronMain() {
  const { app, BrowserWindow, session } = require('electron');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const profile = path.join(__dirname, 'profile');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.commandLine.appendSwitch('disable-background-networking');
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest((request, respond) =>
      respond({ cancel: new URL(request.url).protocol !== 'file:' }));
    const win = new BrowserWindow({ show: false, width: 650, height: 560, webPreferences: {
      offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true,
    } });
    const js = (code) => win.webContents.executeJavaScript(code);
    const waitFor = async (expression) => {
      for (let i = 0; i < 100; i++) {
        if (await js(expression)) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('等待模板库状态超时：' + expression);
    };
    const button = (name, action) =>
      `[...document.querySelectorAll('tbody tr')].find(row => row.textContent.includes(${JSON.stringify(name)}))
        ?.querySelector(${JSON.stringify(action)})`;
    const click = (name, action) => js(button(name, action) + '?.click()');
    try {
      await win.loadFile(path.join(__dirname, 'fixture.html'));
      await waitFor('document.querySelectorAll("tbody tr").length === 2');
      await js('fixture.next({ ok: false, error: "后端没有新建面板" })');
      await click('项目模板', '.lib-btn-primary');
      await waitFor('fixture.calls.length + fixture.native.length === 1');
      assert.deepEqual(await js('fixture.calls[0]'), { plugin: 'library', section: 'shelf', action: 'open', id: 'ticket-project' });
      await waitFor('document.querySelector("[role=alert]")?.textContent.includes("后端没有新建面板")');
      assert.equal(await js('document.querySelectorAll("tbody tr").length'), 2);

      await click('项目模板', '.lib-btn-danger');
      assert.equal(await js('fixture.calls.length'), 1, '取消确认不能送出删除请求');
      await js('fixture.confirm = true; fixture.next({ ok: false, error: "模板文件被占用" })');
      await click('项目模板', '.lib-btn-danger');
      await waitFor('document.querySelector("[role=alert]")?.textContent.includes("模板文件被占用")');
      assert.equal(await js('document.querySelectorAll("tbody tr").length'), 2);

      await js('fixture.next({ ok: true, reply: "已删除模板：项目模板" })');
      await click('项目模板', '.lib-btn-danger');
      await waitFor('document.querySelectorAll("tbody tr").length === 1');
      assert.equal(await js(button('内置模板', '.lib-btn-danger') + '.textContent'), '隐藏');
      await js('fixture.next({ ok: true, reply: "已隐藏内置模板：内置模板" })');
      await click('内置模板', '.lib-btn-danger');
      await waitFor('document.querySelectorAll("tbody tr").length === 0');
      assert.match(await js('document.querySelector("[role=status]").textContent'), /已隐藏内置模板/);
      assert.deepEqual(await js('fixture.native'), []);
      assert.deepEqual(await js('fixture.writes'), []);
    } finally {
      win.destroy();
    }
    app.quit();
  }).catch((error) => { console.error(error); app.exit(1); });
}

test('模板库面板按真实动作回执操作，不把空结果或失败当成功', { timeout: 30000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-library-ui-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('ensoul-library-ui-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  isolateTestProfile(root);
  process.env.ENSOUL_WORKSPACE = path.join(root, 'workspace');
  fs.mkdirSync(process.env.ENSOUL_WORKSPACE);
  const repository = path.resolve(__dirname, '..');
  const binary = path.join(repository, '.electron', `${process.platform}-${process.arch}`, process.platform === 'darwin'
    ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron');
  assert.ok(fs.existsSync(binary), '需要已安装的平台 Electron');
  await require('esbuild').build({
    stdin: { contents: renderer, loader: 'tsx', resolveDir: repository },
    platform: 'browser', bundle: true, outfile: path.join(root, 'renderer.js'), logLevel: 'error',
  });
  fs.writeFileSync(path.join(root, 'fixture.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>');
  const main = path.join(root, 'main.cjs');
  fs.writeFileSync(main, '(' + electronMain.toString() + ')();');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    await promisify(execFile)(binary, [main], { env, windowsHide: true, timeout: 25000 });
  } catch (error) {
    assert.fail(error.stderr || error.message);
  }
});
