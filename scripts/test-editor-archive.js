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
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-editor-archive-'));

function electronMain() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  const { app, BrowserWindow, ipcMain } = require('electron');

  app.setName('ensoul-editor-archive-test');
  app.setPath('userData', process.env.APPDATA);
  app.setPath('home', process.env.USERPROFILE);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  const diskRoot = process.env.ENSOUL_WORKSPACE;
  const { store, setWorkspaceRoot, registerFileIpc, registerPanelIpc, closedFile } = require('./product.cjs');
  setWorkspaceRoot(diskRoot, { trust: true });
  store.setWorkspaceRoot(diskRoot);
  const put = (file, text) => fs.writeFileSync(path.join(diskRoot, file), Buffer.from(text));
  const get = file => fs.readFileSync(path.join(diskRoot, file), 'utf8');
  const savedHash = text => createHash('sha256').update(text).digest('hex');
  const readArchive = id => JSON.parse(fs.readFileSync(closedFile(id), 'utf8'));
  const noOp = () => {};
  const writes = [];
  const copyNotices = [];
  let delayedWrite;
  let delayedListing;
  let holdListingFor;
  let delayedResolve;
  let holdResolveFor;
  let deliveredResolves = 0;
  let holdSuccessfulWrite = false;
  let deliveredWrites = 0;
  const deliveredListings = new Map();
  let win;

  const refresh = () => {
    if (win && !win.isDestroyed()) win.webContents.send('ws:state', store.publicState());
  };
  ipcMain.handle('ws:state', () => store.publicState());
  ipcMain.on('fixture:writeDelivered', () => { deliveredWrites += 1; });
  ipcMain.on('fixture:resolveDelivered', () => { deliveredResolves += 1; });
  ipcMain.on('fixture:listDelivered', (_event, dir) => {
    deliveredListings.set(dir, (deliveredListings.get(dir) ?? 0) + 1);
  });
  registerPanelIpc(ipcMain, {
    store, refresh, openWidgetEditor: noOp, forgetExecution: noOp, reopen: id => store.reopenPanel(id),
  });
  registerFileIpc({
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => {
        const result = handler(event, ...args);
        if (channel === 'fs:list' && args[0] === holdListingFor) {
          holdListingFor = undefined;
          return Promise.resolve(result).then(entries => new Promise(resolve => {
            delayedListing = () => resolve(entries);
          }));
        }
        if (channel === 'fs:resolve' && args[0] === holdResolveFor) {
          holdResolveFor = undefined;
          return new Promise(resolve => { delayedResolve = () => resolve(result); });
        }
        if (channel !== 'fs:write') return result;
        writes.push({ file: args[0], text: args[1], expected: args[3], result });
        if (holdSuccessfulWrite && result.ok) {
          holdSuccessfulWrite = false;
          return new Promise(resolve => { delayedWrite = () => resolve(result); });
        }
        return result;
      });
    },
  }, {
    openFile: (rel, text, version) => store.openFile(rel, text, version),
    refresh,
    recordEditorSave: store.recordEditorSave.bind(store),
    copyCreated(event) {
      copyNotices.push(event);
      win.webContents.send('fs:copyCreated', event);
    },
  });

  async function run() {
    await app.whenReady();
    const copyDir = 'copy docs';
    const sourceName = 'original @ note.txt';
    const source = copyDir + '/' + sourceName;
    const firstCopy = 'original @ note （副本）.txt';
    const savedCopy = 'original @ note （副本2）.txt';
    const pendingDir = 'pending tree';
    const keyboardDir = '00-keyboard';
    fs.mkdirSync(path.join(diskRoot, keyboardDir));
    put(keyboardDir + '/first.txt', '目录里用键盘打开的正文\n');
    put(' report.txt', '首空格是真实文件名的一部分\n');
    put('report.txt', '另一份相似名字的文件\n');
    put('draft...approved.txt', '连续三个点也是文件名\n');
    put('说明…终稿.txt', 'Unicode 省略号也是文件名\n');
    fs.mkdirSync(path.join(diskRoot, pendingDir));
    fs.mkdirSync(path.join(diskRoot, copyDir));
    put(source, '初始内容\r\n');
    put(copyDir + '/' + firstCopy, '已占用文件名\r\n');
    win = new BrowserWindow({ show: false, webPreferences: {
      offscreen: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs'),
    } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
      done({ cancel: !/^(file|data):/.test(url) });
    });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = script => win.webContents.executeJavaScript(script);
    const state = () => x(`({
      ready: Boolean(window.editor),
      id: document.querySelector('.panel-surface')?.dataset.panelId,
      file: document.querySelector('.editor-path')?.textContent,
      value: document.querySelector('.editor-body textarea')?.value,
      dirty: Boolean(document.querySelector('.editor-dirty')),
      conflict: Boolean(document.querySelector('.editor-conflict')),
      merge: Boolean(document.querySelector('.editor-merge')),
      note: document.querySelector('.editor-note')?.textContent,
      tree: [...document.querySelectorAll('.ft-row:not(.is-stale) .ft-name')].map(row => row.textContent),
      errors: window.errors,
    })`);
    const wait = async (label, matches) => {
      const until = Date.now() + 4000;
      let last;
      do {
        last = await state();
        if (matches(last)) return last;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < until);
      throw Error(`等待 ${label} 超时 ${JSON.stringify(last)}`);
    };
    await wait('夹具挂载', s => s.ready);
    const open = async (file, text) => {
      put(file, text);
      assert.equal(await x(`window.editor.open(${JSON.stringify(file)})`), true);
      return wait('打开 ' + file, s => s.file === file && typeof s.value === 'string');
    };
    const enter = text => x(`window.editor.edit(${JSON.stringify(text)})`);
    const close = async (id, finalText) => {
      const result = await x(`window.editor.close(${JSON.stringify(finalText) ?? 'undefined'})`);
      assert.deepEqual(result, { ok: true, closed: true });
      await wait('原编辑器卸载', s => s.id !== id);
      assert.ok((await x('window.editor.recent()')).some(item => item.id === id));
      return readArchive(id);
    };
    const reopen = async id => {
      assert.equal(await x(`window.editor.reopen(${JSON.stringify(id)})`), true);
      return wait('从最近关闭恢复同一面板', s => s.id === id && typeof s.value === 'string');
    };
    const click = label => x(`(() => {
      const button = [...document.querySelectorAll('.editor-body button')].find(b =>
        b.title === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)});
      if (!button) throw Error('按钮不存在 ' + ${JSON.stringify(label)});
      button.click();
    })()`);
    const pickRow = name => x(`(() => {
      const row = [...document.querySelectorAll('.ft-row .ft-name')].find(r => r.textContent === ${JSON.stringify(name)});
      if (!row) throw Error('文件树没有这一项 ' + ${JSON.stringify(name)});
      row.closest('.ft-row').click();
    })()`);
    const check = async (label, test) => {
      try { await test(); console.log('通过 ' + label); }
      catch (e) { failures.push(label + '\n' + (e.stack || e)); }
    };
    const failures = [];

    await check('最后输入与关闭同一轮，归档保留草稿及原盘基线', async () => {
      const file = 'normal-crlf.txt';
      const original = '一行\r\n原文字\r\n';
      const { id } = await open(file, original);
      const archived = await close(id, '一行\n末笔文字\n');
      assert.equal(archived.spec.text, '一行\r\n末笔文字\r\n');
      assert.equal(archived.fileVersion.hash, savedHash(original));
      assert.equal(get(file), original, '关闭归档只存会话草稿');

      const external = '另一编辑器改动\r\n';
      put(file, external);
      const restored = await reopen(id);
      assert.equal(restored.value, '一行\n末笔文字\n');
      assert.equal(restored.dirty, true);
      await enter('恢复后追加的新草稿\n');
      const count = writes.length;
      await click('保存（Ctrl+S）');
      await wait('磁盘变化被判冲突', s => s.conflict && writes.length === count + 1);
      assert.equal(writes.at(-1).expected.hash, savedHash(original));
      assert.equal(store.panel(id).spec.text, '恢复后追加的新草稿\r\n');
      assert.equal(get(file), external);
    });

    await check('旧归档缺少版本时不能用新草稿覆盖当前磁盘', async () => {
      const file = 'old-unversioned.txt';
      const { id } = await open(file, '读取失败：这恰好是普通正文首行\n旧内容');
      const old = await close(id);
      delete old.fileVersion;
      fs.writeFileSync(closedFile(id), JSON.stringify(old));
      const external = '关闭期间已经写入的新磁盘内容\n';
      put(file, external);
      const restored = await reopen(id);
      assert.equal(restored.value, old.spec.text);
      const latest = '读取失败：这恰好是普通正文首行\n用户改到末行';
      await enter(latest);
      await wait('收到旧档正文变更广播', () => store.panel(id)?.spec.text === latest);
      await x('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const count = writes.length;
      await x(`(() => {
        const field = document.querySelector('.editor-body textarea');
        field.focus();
        field.dispatchEvent(new KeyboardEvent('keydown', {
          key: 's', ctrlKey: true, bubbles: true, cancelable: true,
        }));
      })()`);
      await wait('快捷键提交了此次保存', () => writes.length === count + 1);
      assert.equal(get(file), external, '没有基线时不能覆盖已经存在的文件');
      assert.equal(writes.at(-1).expected?.hash, 'missing');
      await wait('保留草稿，并提示当前盘不是旧基线', s => s.conflict);
      assert.equal((await state()).value, '读取失败：这恰好是普通正文首行\n用户改到末行');
    });

    await check('已写盘的合并回执跨关闭恢复后不能修改新草稿', async () => {
      const file = 'pending-merge.txt';
      const original = '头\n待改正文\n共同分隔\n旧尾\n';
      const local = '头\n第一次草稿\n共同分隔\n旧尾\n';
      const external = '头\n待改正文\n共同分隔\n磁盘新尾\n';
      const combined = '头\n第一次草稿\n共同分隔\n磁盘新尾\n';
      const later = '恢复后正在编辑的新内容\n';
      const { id } = await open(file, original);
      await enter(local);
      put(file, external);
      await click('保存（Ctrl+S）');
      await wait('因外部更改冲突', s => s.conflict);
      await click('对比后合并');
      await wait('打开逐段对比', s => s.merge);
      await x("document.querySelectorAll('.editor-merge-hunk')[1].querySelector('button:nth-child(2)').click()");
      holdSuccessfulWrite = true;
      await click('合并并保存');
      await wait('合并写入完成但回执挂起', () => Boolean(delayedWrite));
      assert.equal(get(file), combined);
      await close(id);
      await reopen(id);
      await enter(later);
      await wait('恢复后新稿已到 Store', () => store.panel(id)?.spec.text === later);
      const received = deliveredWrites;
      delayedWrite();
      delayedWrite = undefined;
      await wait('迟到回执确实送到原 renderer', () => deliveredWrites === received + 1);
      await x('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(store.panel(id).spec.text, later, '前一个挂载的合并结果不能覆盖后来这份草稿');
      assert.equal((await state()).value, later);
      assert.equal(get(file), combined);
    });

    await check('写盘成功未回执就关闭，恢复后下一次保存沿用已写入版本', async () => {
      const file = 'pending-save.txt';
      const initial = '上一版原文\n';
      const saved = '正在存的正文\n';
      const newer = '未随该次写入的下一笔草稿\n';
      const final = '恢复后又修改的一笔\n';
      const { id } = await open(file, initial);
      await enter(saved);
      holdSuccessfulWrite = true;
      await click('保存（Ctrl+S）');
      await wait('普通写入完成但回执挂起', () => Boolean(delayedWrite));
      assert.equal(get(file), saved);
      const archived = await close(id, newer);
      assert.equal(archived.spec.text, newer);
      assert.equal(archived.fileVersion.hash, savedHash(saved));
      const reopened = await reopen(id);
      assert.equal(reopened.value, newer);
      assert.equal(reopened.dirty, true);
      delayedWrite();
      delayedWrite = undefined;
      await enter(final);
      const count = writes.length;
      await click('保存（Ctrl+S）');
      await wait('恢复后的该次保存已到主进程', () => writes.length === count + 1);
      assert.equal(writes.at(-1).expected.hash, savedHash(saved), '已确认写盘的版本应成为关闭归档的基线');
      assert.equal(get(file), final);
    });

    await check('同一次保存归档后，真实的磁盘新版本仍会冲突', async () => {
      const file = 'pending-save-then-external.txt';
      const initial = '第一版\n';
      const saved = '成功写盘的草稿\n';
      const laterDraft = '关闭前又输入了一笔\n';
      const external = '关闭后外部写入\n';
      const { id } = await open(file, initial);
      await enter(saved);
      holdSuccessfulWrite = true;
      await click('保存（Ctrl+S）');
      await wait('成功写盘回执被挂起', () => Boolean(delayedWrite));
      await close(id, laterDraft);
      put(file, external);
      const reopened = await reopen(id);
      assert.equal(reopened.value, laterDraft);
      delayedWrite();
      delayedWrite = undefined;
      const count = writes.length;
      await click('保存（Ctrl+S）');
      await wait('外部版本仍触发冲突', s => s.conflict && writes.length === count + 1);
      assert.equal(writes.at(-1).expected.hash, savedHash(saved));
      assert.equal(get(file), external);
    });

    await check('另存副本不会被更早发出的目录回执从树上擦掉', async () => {
      const file = pendingDir + '/old.txt';
      const copy = 'old （副本）.txt';
      await open(file, '原文\n');
      holdListingFor = pendingDir;
      await pickRow(pendingDir);
      await wait('目录的旧磁盘列表读取完成但未回执', () => Boolean(delayedListing));
      await enter('要保存的副本\n');
      put(file, '另外的磁盘版本\n');
      await click('保存（Ctrl+S）');
      await wait('原文件冲突', s => s.conflict);
      await click('另存副本');
      await wait('新列目录请求已显示副本', s => s.tree.includes(copy));
      const received = deliveredListings.get(pendingDir) ?? 0;
      delayedListing();
      delayedListing = undefined;
      await wait('旧目录回执已确实送到 renderer', () => deliveredListings.get(pendingDir) === received + 1);
      await x('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.ok((await state()).tree.includes(copy));
      assert.equal(get(pendingDir + '/' + copy), '要保存的副本\n');
    });

    await check('另存独占定位正确文件，常驻文件树无需重新打开就能找到副本', async () => {
      await wait('文件树的测试目录', s => s.tree.includes(copyDir));
      await pickRow(copyDir);
      await wait('已缓存原文件和占用的首个副本名', s => s.tree.includes(sourceName) && s.tree.includes(firstCopy));
      await pickRow(sourceName);
      const original = await wait('从文件树打开实际原文件', s => s.file?.endsWith(sourceName));
      const draft = '草稿第一行\n草稿第二行\n';
      const disk = '外部程序更新的原文件\r\n';
      put(source, disk);
      await enter(draft);
      await click('保存（Ctrl+S）');
      await wait('触发原文件冲突以使用另存入口', s => s.conflict);
      await click('另存副本');
      const copied = await wait('副本成功回执带实际续号', s => s.note?.includes(savedCopy));
      assert.equal(copied.id, original.id);
      assert.equal(copied.file, original.file);
      assert.equal(copied.dirty, true);
      assert.equal(copied.value, draft);
      assert.equal(get(source), disk);
      assert.equal(get(copyDir + '/' + firstCopy), '已占用文件名\r\n');
      assert.equal(get(copyDir + '/' + savedCopy), draft.replaceAll('\n', '\r\n'));
      await wait('原地刷出副本的准确文件树行', s => s.tree.includes(savedCopy));
      assert.equal(copyNotices.at(-1)?.dir, copyDir);
      await pickRow(savedCopy);
      const opened = await wait('主动点击后才打开准确的副本', s => s.file?.endsWith(savedCopy));
      assert.notEqual(opened.id, original.id);
      assert.equal(opened.value, draft);
      assert.equal(opened.dirty, false);
      await pickRow(sourceName);
      await wait('回到原草稿', s => s.id === original.id);
      assert.equal((await state()).value, draft);

      await x("window.editor.filter('副本')");
      await wait('进入已有副本的过滤视图', s => s.tree.includes(savedCopy) && !s.tree.includes(sourceName));
      await click('保存（Ctrl+S）');
      await wait('原文件仍有冲突', s => s.conflict);
      await click('另存副本');
      const thirdCopy = 'original @ note （副本3）.txt';
      await wait('已有过滤词也找得到新写的副本', s => s.tree.includes(thirdCopy));
      assert.equal((await state()).id, original.id);
      await x("window.editor.filter('')");
    });

    await check('另存因父目录变成文件而失败，仍保留原编辑目标和草稿', async () => {
      const original = await wait('正在编辑原文件', s => s.file?.endsWith(sourceName));
      const movedDir = 'moved-copy-docs';
      fs.renameSync(path.join(diskRoot, copyDir), path.join(diskRoot, movedDir));
      put(copyDir, '现在这里是普通文件');
      const count = copyNotices.length;
      await click('另存副本');
      const failed = await wait('真实文件系统错误显示在界面', s => s.note?.includes('另存失败'));
      assert.equal(failed.file, original.file);
      assert.equal(failed.id, original.id);
      assert.equal(failed.value, original.value);
      assert.equal(failed.dirty, true);
      assert.equal(copyNotices.length, count);
      assert.equal(get(movedDir + '/' + sourceName), '外部程序更新的原文件\r\n');
      assert.ok(!fs.readdirSync(path.join(diskRoot, movedDir)).some(name => name.startsWith('.ensoul-copy-')));
    });

    await check('文件树点击按实际文件名打开，保留首空格与省略号', async () => {
      for (const [name, content] of [
        [' report.txt', '首空格是真实文件名的一部分\n'],
        ['draft...approved.txt', '连续三个点也是文件名\n'],
        ['说明…终稿.txt', 'Unicode 省略号也是文件名\n'],
      ]) {
        await wait('显示真实文件名 ' + name, s => s.tree.includes(name));
        const before = await state();
        await pickRow(name);
        const opened = await wait('打开了对应文件', s => s.file !== before.file);
        assert.ok(opened.file.endsWith(name));
        assert.equal(opened.value, content);
      }
    });

    await check('普通文件树用一个 Tab 停靠点、方向键和 Enter 浏览目录', async () => {
      await wait('根目录文件树已准备', s => s.tree[0] === keyboardDir);
      const cdp = win.webContents.debugger;
      cdp.attach('1.3');
      try {
        await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        const key = async (value, code) => {
          const input = { key: value, code: value, windowsVirtualKeyCode: code };
          await cdp.sendCommand('Input.dispatchKeyEvent', value === 'Enter'
            ? { ...input, type: 'keyDown', text: '\r' }
            : { ...input, type: 'rawKeyDown' });
          await cdp.sendCommand('Input.dispatchKeyEvent', { ...input, type: 'keyUp' });
        };
        const focusedRow = () => x('document.activeElement.querySelector(".ft-name")?.textContent');
        await x('document.querySelector(".ft-filter").focus()');
        await key('Tab', 9);
        assert.equal(await focusedRow(), keyboardDir, 'Tab 应进入目录而非跳过文件树');
        assert.equal(await x('Array.from(document.querySelectorAll(".ft-row")).filter(row => row.tabIndex === 0).length'), 1);
        await key('ArrowDown', 40);
        assert.equal(await focusedRow(), (await state()).tree[1]);
        await key('Home', 36);
        assert.equal(await focusedRow(), keyboardDir);
        await key('ArrowRight', 39);
        await wait('方向键展开目录', s => s.tree.includes('first.txt'));
        await key('ArrowRight', 39);
        assert.equal(await focusedRow(), 'first.txt');
        await key('Enter', 13);
        const opened = await wait('键盘打开子文件', s => s.file?.endsWith('first.txt'));
        assert.equal(opened.value, '目录里用键盘打开的正文\n');
        await key('ArrowLeft', 37);
        assert.equal(await focusedRow(), keyboardDir);
        await key('ArrowLeft', 37);
        assert.ok(!(await state()).tree.includes('first.txt'));

        await x("window.editor.filter('draft...approved'); document.querySelector('.ft-filter').focus()");
        await wait('匹配实际文件名的过滤结果', s => s.tree.length === 1 && s.tree[0] === 'draft...approved.txt');
        await key('Tab', 9);
        assert.equal(await focusedRow(), 'draft...approved.txt');
        await key('Enter', 13);
        await wait('键盘打开过滤结果', s => s.file?.endsWith('draft...approved.txt'));
        await x("window.editor.filter('')");
      } finally {
        cdp.detach();
      }
    });

    await check('切到新工作区时，文件树发出的旧打开请求作废', async () => {
      const name = 'report.txt';
      await wait('旧工作区原文件可用', s => s.tree.includes(name));
      const before = (await state()).id;
      holdResolveFor = name;
      await pickRow(name);
      await wait('主进程已找到旧文件但尚未回执', () => Boolean(delayedResolve));
      const nextRoot = path.join(__dirname, 'second-workspace');
      fs.mkdirSync(nextRoot);
      fs.writeFileSync(path.join(nextRoot, name), '新工作区里另一份 report\n');
      setWorkspaceRoot(nextRoot);
      store.setWorkspaceRoot(nextRoot);
      refresh();
      await wait('新工作区的目录上屏', s => s.tree.length === 1 && s.tree[0] === name);
      const count = deliveredResolves;
      delayedResolve();
      delayedResolve = undefined;
      await wait('旧文件位置回执已送到', () => deliveredResolves === count + 1);
      await x('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal((await state()).id, before);
      assert.ok(!Object.values(store.state.panels).some(panel => panel.file === path.join(diskRoot, name)));
      await pickRow(name);
      const opened = await wait('新树的同名文件可正常打开', s => s.file === path.join(nextRoot, name));
      assert.equal(opened.value, '新工作区里另一份 report\n');
    });

    assert.deepEqual((await state()).errors, []);
    assert.deepEqual(failures, []);
    store.flushNow();
    win.destroy();
  }

  const timer = setTimeout(() => app.exit(3), 35000);
  run().then(() => { clearTimeout(timer); app.exit(0); }, error => {
    clearTimeout(timer); console.error(error.stack || error); app.exit(1);
  });
}

function preload() {
  const { contextBridge, ipcRenderer } = require('electron');
  const on = (channel, cb) => {
    const listener = (_, value) => cb(value);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
  contextBridge.exposeInMainWorld('ensoul', {
    workspace: { get: () => ipcRenderer.invoke('ws:state'), onState: fn => on('ws:state', fn) },
    chat: { onMessage: fn => on('chat:message', fn) },
    logs: { append: () => {} },
    ui: { onLang: () => () => {} },
    panel: {
      openFile: (file, id) => ipcRenderer.invoke('panel:openFile', file, id),
      patch: (id, patch) => ipcRenderer.invoke('panel:patch', id, patch),
      close: id => ipcRenderer.invoke('panel:close', id),
      reopen: id => ipcRenderer.invoke('closed:reopen', id),
      recent: () => ipcRenderer.invoke('closed:list'),
    },
    fs: {
      root: () => ipcRenderer.invoke('fs:root'),
      list: (dir, id) => ipcRenderer.invoke('fs:list', dir, id)
        .then(entries => { ipcRenderer.send('fixture:listDelivered', dir); return entries; }),
      resolve: (file, id, options) => ipcRenderer.invoke('fs:resolve', file, id, options)
        .then(reply => { ipcRenderer.send('fixture:resolveDelivered'); return reply; }),
      saveCopy: (file, text, id) => ipcRenderer.invoke('fs:saveCopy', file, text, id),
      onCopyCreated: cb => on('fs:copyCreated', cb),
      readVersioned: (file, id) => ipcRenderer.invoke('fs:readVersioned', file, id),
      write: (file, text, id, expected, options) => ipcRenderer.invoke('fs:write', file, text, id, expected, options)
        .then(reply => { ipcRenderer.send('fixture:writeDelivered'); return reply; }),
    },
  });
}

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorBody } from './src/renderer/panel/EditorBody';
import { FileTree } from './src/renderer/panel/FileTree';
import { useWorkspace } from './src/renderer/core/useWorkspace';
import { closePanel } from './src/renderer/ui/panel-close-notice';
import { markActivePanel } from './src/renderer/ui/active-panel';

window.errors = [];
window.addEventListener('error', e => window.errors.push(e.message));
window.addEventListener('unhandledrejection', e => window.errors.push(String(e.reason)));
function setField(selector, value) {
  const field = document.querySelector(selector);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
}
const setInput = value => setField('.editor-body textarea', value);
function App() {
  const ws = useWorkspace();
  const panel = ws?.panels[ws.layout.active];
  const api = window.ensoul;
  window.editor = {
    open: api.panel.openFile, recent: api.panel.recent, reopen: api.panel.reopen, edit: setInput,
    filter: value => setField('.ft-filter', value),
    close(value) {
      if (value !== undefined) setInput(value);
      return closePanel(panel.id, panel.title);
    },
  };
  React.useEffect(() => { if (panel) markActivePanel(panel.id); }, [panel?.id]);
  return <>
    <FileTree from="fixture-files" />
    {panel && <div className='panel-surface' data-panel-id={panel.id}>
      <EditorBody key={panel.id} panel={panel}
        setText={text => void api.panel.patch(panel.id, { spec: { ...panel.spec, text } })} />
    </div>}
  </>;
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
      "export { store } from './src/main/store';",
      "export { setWorkspaceRoot } from './src/main/fsapi';",
      "export { registerFileIpc } from './src/main/file-ipc';",
      "export { registerPanelIpc } from './src/main/panel-ipc';",
      "export { closedFile } from './src/main/store-panel-archive';",
    ].join('\n'), resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', outfile: path.join(box, 'product.cjs'),
  });
  fs.writeFileSync(path.join(box, 'preload.cjs'), `(${preload.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self'; connect-src 'none';">
    </head><body><div id="app"></div><script src="renderer.js"></script></body></html>`);
  const entry = path.join(box, 'main.cjs');
  fs.writeFileSync(entry, `(${electronMain.toString()})();`);
  const child = spawn(electron, [entry], { cwd: box, env, windowsHide: true, stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, `编辑器归档回归失败，测试目录 ${box}`);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
