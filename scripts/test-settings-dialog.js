const fs = require('node:fs');
const path = require('node:path');

if (process.versions.electron) {
  const { app, BrowserWindow, session } = require('electron');
  const assert = require('node:assert/strict');
  const [htmlFile, outputFile, profile, screenshotDirectory] = process.argv.slice(2);
  app.setPath('userData', profile);
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    let blockedRequests = 0;
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => {
      blockedRequests++;
      callback({ cancel: true });
    });
    const window = new BrowserWindow({ show: false, width: 1280, height: 900,
      webPreferences: { offscreen: true, contextIsolation: true, sandbox: true } });
    const evaluate = source => window.webContents.executeJavaScript(source);
    const pause = duration => new Promise(resolve => setTimeout(resolve, duration));
    const waitFor = async (label, source) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (await evaluate(source)) return;
        await pause(25);
      }
      throw new Error(`等待超时：${label}`);
    };
    const clickPage = label => evaluate(`(() => {
      const button = Array.from(document.querySelectorAll('.set-nav-item')).find(item => item.querySelector('.set-nav-label')?.textContent === ${JSON.stringify(label)});
      if (!button) throw new Error('没有找到设置分区');
      button.click();
    })()`);
    const snapshot = async name => {
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const image = await window.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotDirectory, name), image.toPNG());
    };
    const controlsPage = 'document.querySelector(".set-body").dataset.page === "plugin:fixture-controls:display"';
    const densitySelect = 'document.querySelector("select[aria-label=显示密度]")';
    const setTheme = theme => evaluate('window.applyFixtureTheme(' + JSON.stringify(theme) + ')');
    const measure = () => evaluate(`(() => {
      const body = document.querySelector('.set-body');
      const bounds = body.getBoundingClientRect();
      const items = Array.from(body.querySelectorAll('.ext-row, .set-block')).map(item => {
        const box = item.getBoundingClientRect();
        return { text: item.textContent.trim().slice(0, 60), left: box.left, right: box.right, width: box.width };
      });
      const nav = document.querySelector('.set-nav');
      const selected = nav.querySelector('[aria-selected=true]');
      const navBounds = nav.getBoundingClientRect();
      const selectedBounds = selected?.getBoundingClientRect();
      const selectedVisible = selectedBounds && selectedBounds.left >= navBounds.left - 1 && selectedBounds.right <= navBounds.right + 1;
      return { page: body.dataset.page, viewport: innerWidth, clientWidth: body.clientWidth, scrollWidth: body.scrollWidth,
        orientation: nav.getAttribute('aria-orientation'), selectedVisible,
        left: bounds.left, right: bounds.right, outside: items.filter(item => item.left < bounds.left - 1 || item.right > bounds.right + 1) };
    })()`);
    try {
      await window.loadFile(htmlFile);
      await waitFor('完整设置页导航', 'document.querySelectorAll(".set-nav-item").length === 9');
      const navigation = await evaluate('Array.from(document.querySelectorAll(".set-nav-label")).map(item => item.textContent)');
      const selectedZoom = () => evaluate("document.querySelector('.set-zoom-ticks [aria-pressed=true]')?.textContent");
      const paint = () => evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
      const pickZoom = p => evaluate("[...document.querySelectorAll('.set-zoom-ticks button')].find(b => b.textContent === '" + p + "%').click()");
      await evaluate('window.settingsFixture.zoom.broadcast(1.5); window.settingsFixture.zoom.releaseInitial(1)');
      await paint();
      assert.equal(await selectedZoom(), '150%', '打开设置时的迟到读取不能盖掉另一窗口的新比例');
      await pickZoom(125);
      await pickZoom(175);
      await evaluate('window.settingsFixture.zoom.pending.get(1.75).resolve(1.75); window.settingsFixture.zoom.pending.get(1.25).resolve(1.25)');
      await paint();
      assert.equal(await selectedZoom(), '175%', '较早的按钮回执不能盖掉最后选中的比例');
      await pickZoom(75);
      await evaluate("window.settingsFixture.zoom.pending.get(.75).reject(Error('窗口已关闭'))");
      await waitFor('缩放写入失败提示', "document.querySelector('.set-zoom-ticks')?.closest('section').querySelector('[role=alert]')?.textContent.includes('窗口已关闭')");
      assert.equal(await selectedZoom(), '175%');
      await evaluate('window.settingsFixture.zoom.broadcast(1)');
      await paint();
      assert.equal(await selectedZoom(), '100%');
      await snapshot('settings-dialog-look.png');
      await clickPage('显示选项');
      await waitFor('显示密度下拉', `Boolean(${densitySelect})`);
      const chooseDensity = value => evaluate(`(() => {
        const select = ${densitySelect};
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await chooseDensity('compact');
      await waitFor('紧凑布局已保存', `${densitySelect}?.value === "compact" && !${densitySelect}.disabled`);
      await clickPage('模型');
      await clickPage('显示选项');
      await waitFor('再次打开保留紧凑布局', `${densitySelect}?.value === "compact"`);
      await evaluate('window.settingsFixture.failNextAction = true');
      await chooseDensity('comfortable');
      await waitFor('保存失败可见且控件恢复', `document.querySelector("[role=alert]")?.textContent.includes("测试保存失败") && !${densitySelect}.disabled`);
      const failedValue = await evaluate(`${densitySelect}.value`);
      await chooseDensity('comfortable');
      await waitFor('失败后仍能保存', `${densitySelect}?.value === "comfortable" && !document.querySelector("[role=alert]")`);
      const savedActions = await evaluate('window.settingsFixture.actions');
      const sectionReads = await evaluate('window.settingsFixture.reads');
      const layouts = [];
      for (const [width, height, zoom] of [[920, 1000, 1], [1280, 1000, 1], [1600, 1000, 1], [1600, 1000, 1.65], [600, 480, 1]]) {
        window.setSize(width, height);
        window.webContents.setZoomFactor(zoom);
        await pause(75);
        await clickPage('显示选项');
        await waitFor('插件设置控件', `${controlsPage} && document.querySelectorAll(".fx-switch").length === 13`);
        await pause(100);
        layouts.push({ width, zoom, ...await measure() });
        if (width === 1600 && zoom === 1.65) await snapshot('settings-dialog-plugin.png');
        if (width === 600) {
          await setTheme('dark');
          await snapshot('settings-dialog-compact-dark.png');
          await setTheme('light');
        }
        await clickPage('模型');
        await waitFor('显示模型设置', 'document.querySelector(".set-body").dataset.page === "model"');
        await pause(100);
        layouts.push({ width, zoom, ...await measure() });
      }
      window.setSize(1280, 900);
      await pause(75);
      await clickPage('通用设置');
      await waitFor('通用设置', 'document.querySelector(".set-body").dataset.page === "look"');
      await evaluate('document.querySelector(".set-body").scrollTop = 9999');
      const scrollBefore = await evaluate('document.querySelector(".set-body").scrollTop');
      const lookSize = await evaluate('document.querySelector(".modal").offsetHeight');
      const keyboard = await evaluate(`(() => {
        const tabs = Array.from(document.querySelectorAll('.set-nav-item'));
        tabs[0].focus();
        tabs[0].dispatchEvent(new KeyboardEvent('keydown', {key:'End', bubbles:true}));
        return {
          orientation: document.querySelector('.set-nav').getAttribute('aria-orientation'),
          focused: document.activeElement.querySelector('.set-nav-label')?.textContent,
          selected: document.querySelector('[aria-selected="true"] .set-nav-label')?.textContent,
          stops: tabs.filter(tab => tab.tabIndex === 0).length,
        };
      })()`);
      const debuggerClient = window.webContents.debugger;
      debuggerClient.attach('1.3');
      await debuggerClient.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      // Chrome DevTools 输入在离屏窗口也可用，不用让测试窗口抢桌面焦点。
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r' });
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
      debuggerClient.detach();
      await waitFor('Enter 打开显示选项', controlsPage);
      const enteredPane = await evaluate(`(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Tab', bubbles:true, cancelable:true}));
        return document.activeElement.getAttribute('role');
      })()`);
      await clickPage('模型');
      await waitFor('模型', 'document.querySelector(".set-body").dataset.page === "model"');
      const modelSize = await evaluate('document.querySelector(".modal").offsetHeight');
      await clickPage('通用设置');
      await waitFor('回到通用设置', 'document.querySelector(".set-body").dataset.page === "look"');
      const scrollAfter = await evaluate('document.querySelector(".set-body").scrollTop');
      await evaluate('window.settingsFixture.delayDisplaySection = true');
      await clickPage('显示选项');
      await waitFor('挂起显示选项页', 'typeof window.settingsFixture.releaseSection === "function"');
      await clickPage('空测试分区');
      await waitFor('空分区页内容', 'Boolean(document.querySelector(".ext-blank"))');
      await evaluate('window.settingsFixture.releaseSection()');
      await pause(100);
      const staleSectionVisible = await evaluate(`Boolean(${densitySelect})`);
      await evaluate('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
      await pause(100);
      const returnedFocus = await evaluate('document.activeElement.id');
      const firstLoads = await evaluate('window.settingsFixture.sectionLoads');
      await evaluate('window.settingsFixture.gateLocations = true; document.querySelector("#settings-trigger").click()');
      await waitFor('组件位置请求已发出', 'typeof window.settingsFixture.failLocations === "function"');
      const parallelReads = await evaluate('window.settingsFixture.sectionLoads') > firstLoads;
      await evaluate('window.settingsFixture.failLocations()');
      await waitFor('部分数据失败仍可导航', 'Boolean(document.querySelector(".set-nav-item"))');
      await clickPage('组件');
      const healthySection = await evaluate('Array.from(document.querySelectorAll(".set-nav-label")).some(label => label.textContent === "显示选项")');
      const failure = await evaluate('document.querySelector(".set-body [role=alert]")?.textContent || ""');
      await evaluate('Array.from(document.querySelectorAll(".set-body button")).find(b => b.textContent === "重试")?.click() ?? null');
      let recovered = false;
      if (failure) {
        await waitFor('重试后显示已读取的组件位置', 'document.querySelector(".set-body").innerText.includes("fixture/components") && !document.querySelector(".set-body [role=alert]")');
        recovered = true;
      }
      debuggerClient.attach('1.3');
      await debuggerClient.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      const pressKey = async (key, code, keyCode, modifiers = 0, text) => {
        const input = { key, code, windowsVirtualKeyCode: keyCode, modifiers };
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', {
          ...input, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}),
        });
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...input, type: 'keyUp' });
      };
      const tab = shift => pressKey('Tab', 'Tab', 9, shift ? 8 : 0);
      const space = () => pressKey(' ', 'Space', 32, 0, ' ');
      const confirm = () => pressKey('Enter', 'Enter', 13, 0, '\r');
      const pointerClick = async selector => {
        const box = await evaluate(`(() => {
          const button = document.querySelector(${JSON.stringify(selector)});
          button.scrollIntoView({ block: 'nearest' });
          const { left, top, width, height } = button.getBoundingClientRect();
          return { x: left + width / 2, y: top + height / 2 };
        })()`);
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...box });
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...box, button: 'left', clickCount: 1 });
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...box, button: 'left', clickCount: 1 });
      };
      const disclosure = selector => evaluate(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)});
        const region = document.getElementById(node.getAttribute('aria-controls'));
        const outline = getComputedStyle(node);
        return { button: node instanceof HTMLButtonElement, expanded: node.getAttribute('aria-expanded'),
          focused: document.activeElement === node, visible: region ? region.getClientRects().length > 0 : null,
          focusRing: node.matches(':focus-visible') && outline.outlineStyle === 'solid' && outline.outlineOffset === '-2px' };
      })()`);
      const firstExtension = async (page, selector) => {
        await clickPage(page);
        await waitFor('扩展行已出现', `document.querySelector(${JSON.stringify(selector)})`);
        await evaluate('document.querySelector(".set-body").focus()');
        await tab();
        assert.deepEqual(await disclosure(selector), {
          button: true, expanded: 'false', focused: true, visible: false, focusRing: true,
        }, page + '页 Tab 应落到原生展开按钮');
      };

      await firstExtension('技能', '.ext-skill-head');
      await snapshot('settings-skill-keyboard-focus.png');
      assert.deepEqual(await evaluate('window.settingsFixture.skillReads'), []);
      await space();
      await waitFor('Space 展开技能，正文按需读取', 'document.querySelector(".ext-skill-pre")?.textContent === "离屏技能正文"');
      assert.equal((await disclosure('.ext-skill-head')).expanded, 'true');
      await tab();
      assert.equal(await evaluate('document.activeElement.closest(".ext-skill") && document.activeElement.getAttribute("aria-expanded") === null'), true);
      await confirm();
      await waitFor('技能启停独立提交', 'window.settingsFixture.toggles.length === 1');
      assert.equal((await disclosure('.ext-skill-head')).expanded, 'true');
      await tab(true);
      await confirm();
      assert.equal((await disclosure('.ext-skill-head')).visible, false);
      await pointerClick('.ext-skill-head');
      await waitFor('真实指针也可以展开技能', 'document.querySelector(".ext-skill-head").getAttribute("aria-expanded") === "true"');
      assert.deepEqual(await evaluate('window.settingsFixture.skillReads'), ['fixture-skill']);

      await firstExtension('插件', '.plg-head');
      await confirm();
      await waitFor('Enter 展开插件', 'document.querySelectorAll(".plg-tool-head").length === 2');
      await tab();
      assert.equal(await evaluate('document.activeElement.closest(".plg-row") && document.activeElement.getAttribute("aria-expanded") === null'), true);
      await space();
      await waitFor('插件启停独立提交', 'window.settingsFixture.toggles.length === 2');
      assert.equal((await disclosure('.plg-head')).expanded, 'true');
      await tab();
      const tools = '.plg-tool-head';
      assert.equal(await evaluate('document.activeElement === document.querySelector(".plg-tool-head")'), true);
      assert.equal((await disclosure(tools)).focusRing, true);
      await space();
      assert.equal((await disclosure(tools)).expanded, 'true');
      await confirm();
      assert.equal((await disclosure(tools)).visible, false);
      await space();
      await pointerClick('.plg-tool:last-child .plg-tool-head');
      await waitFor('两条工具保持各自展开', 'document.querySelectorAll(".plg-tool-head[aria-expanded=true]").length === 2');
      assert.equal((await disclosure(tools)).visible, true);
      await snapshot('settings-plugin-tools-expanded.png');
      const extensionToggles = await evaluate('window.settingsFixture.toggles');
      assert.deepEqual(extensionToggles, [['skill', 'fixture-skill', false], ['plugin', 'fixture-tools', true]]);
      debuggerClient.detach();
      for (const [width, height, zoom] of [[600, 480, 1], [1600, 1000, 1.65]]) {
        window.setSize(width, height);
        window.webContents.setZoomFactor(zoom);
        await pause(75);
        for (const [page, head] of [['技能', '.ext-skill-head'], ['插件', '.plg-head']]) {
          await clickPage(page);
          await waitFor('紧凑扩展列表', `document.querySelector(${JSON.stringify(head)})`);
          const layout = await evaluate(`(() => {
            const pane = document.querySelector('.set-body');
            const disclosure = pane.querySelector(${JSON.stringify(head)});
            const card = disclosure.parentElement.getBoundingClientRect();
            const button = disclosure.getBoundingClientRect();
            const toggle = disclosure.nextElementSibling.getBoundingClientRect();
            return { width: pane.clientWidth, scroll: pane.scrollWidth, inside:
              button.left >= card.left - 1 && button.right <= toggle.left + 1 && toggle.right <= card.right + 1 };
          })()`);
          assert.ok(layout.inside && layout.scroll <= layout.width + 1, page + '页在 ' + width + ' / ' + zoom + ' 保持同行且不越界');
        }
      }
      window.webContents.setZoomFactor(1);
      window.setSize(1280, 900);
      await clickPage('组件');
      const retryReads = 'document.querySelector(".set-read-error button")';
      const switchWorkspace = 'Array.from(document.querySelectorAll(".set-body button")).find(button => button.textContent.trim() === "把工作区换成这份软件所在的目录")';
      const readNames = () => evaluate('Array.from(document.querySelectorAll(".cmp-row .cmp-name"), button => button.textContent.trim())');
      await waitFor('原工作区组件可见', 'document.querySelector(".cmp-row .cmp-name")?.textContent === "原工作区组件"');
      await evaluate('window.settingsFixture.workspaces.failList = true; window.reloadFixtureSettings()');
      await waitFor('同区重读失败', `${retryReads} && !${retryReads}.disabled`);
      const sameWorkspaceNames = await readNames();
      await evaluate('window.settingsFixture.workspaces.holdList = true; ' + retryReads + '.click()');
      await waitFor('原工作区组件请求在等待', 'typeof window.settingsFixture.workspaces.releaseList === "function"');
      await evaluate('window.settingsFixture.workspaces.failList = true; ' + switchWorkspace + '.click()');
      await waitFor('已切换且新工作区组件库读取失败', `window.settingsFixture.workspaces.homeListFailed && ${retryReads} && !${retryReads}.disabled`);
      const failedWorkspaceNames = await readNames();
      if (failedWorkspaceNames.length) throw new Error('切换工作区后仍显示旧组件：' + failedWorkspaceNames.join(', '));
      const workspacePage = await evaluate('document.querySelector(".set-body").dataset.page');
      await evaluate('window.settingsFixture.workspaces.releaseList()');
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const afterLateWorkspaceNames = await readNames();
      await evaluate(retryReads + '.click()');
      await waitFor('新工作区重试成功', 'document.querySelector(".cmp-row .cmp-name")?.textContent === "应用目录组件"');
      const recoveredWorkspaceNames = await readNames();

      await evaluate('window.switchFixtureWorkspace(window.settingsFixture.workspaces.external)');
      await waitFor('外部工作区切换刷新组件', 'document.querySelector(".cmp-row .cmp-name")?.textContent === "外部工作区组件"');
      const externalWorkspaceNames = await readNames();
      await evaluate('window.settingsFixture.workspaces.busy = true; ' + switchWorkspace + '.click()');
      await waitFor('任务拦截错误同步显示', 'Array.from(document.querySelectorAll(".set-body [role=alert]")).some(node => node.textContent.includes("请先结束当前任务，再切换工作区"))');
      const rejectedWorkspace = await evaluate('window.settingsFixture.workspaces.current === window.settingsFixture.workspaces.external');
      const rejectedWorkspaceNames = await readNames();
      await evaluate('window.confirm = () => true; true');
      const press = (text) => evaluate('Array.from(document.querySelectorAll(".set-body button")).find(b => b.textContent.trim() === ' + JSON.stringify(text) + ')?.click()');
      const alertText = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(Array.from(document.querySelectorAll(".set-body [role=alert]"), el => el.textContent).join(" ")))) )');
      await press('打开');
      const openComponentError = await alertText();
      await press('收进收纳区');
      const pinError = await alertText();
      await press('克隆一个');
      const cloneError = await alertText();
      await press('删除');
      const componentFailure = await alertText();
      await clickPage('历史会话');
      await press('彻底删除');
      const historyFailure = await alertText();
      await press('放回来');
      const reopenFailure = await alertText();
      await clickPage('组件');
      await evaluate('window.settingsFixture.workspaces.holdRemove = true');
      await press('删除');
      await waitFor('删除回执被暂缓', 'typeof window.settingsFixture.workspaces.releaseRemove === "function"');
      await evaluate('window.switchFixtureWorkspace(window.settingsFixture.workspaces.home)');
      await waitFor('新工作区已经显示', 'document.querySelector(".cmp-row .cmp-name")?.textContent === "应用目录组件"');
      await evaluate('window.settingsFixture.workspaces.releaseRemove()');
      await alertText();
      const namesAfterOldDelete = await readNames();

      fs.writeFileSync(outputFile, JSON.stringify({ navigation, sectionReads, layouts, blockedRequests, savedActions, failedValue,
        extensionToggles,
        sameWorkspaceNames, failedWorkspaceNames, workspacePage, afterLateWorkspaceNames, recoveredWorkspaceNames,
        externalWorkspaceNames, rejectedWorkspace, rejectedWorkspaceNames,
        keyboard, enteredPane, lookSize, modelSize, scrollBefore, scrollAfter, staleSectionVisible, returnedFocus,
        parallelReads, healthySection, failure, recovered, componentFailure, historyFailure, reopenFailure, namesAfterOldDelete, openComponentError, pinError, cloneError,
        errors: await evaluate('window.settingsFixture.errors') }, null, 2));
      window.destroy();
      app.quit();
    } catch (error) {
      window.destroy();
      throw error;
    }
  }).catch(error => { console.error(error); app.exit(1); });
} else {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const os = require('node:os');
  const vm = require('node:vm');
  const ts = require('typescript');
  const { pathToFileURL } = require('node:url');
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const run = promisify(execFile);
  const repository = path.resolve(__dirname, '..');
  const electron = process.platform === 'win32' ? path.join(repository, '.electron/win32-x64/electron.exe')
    : process.platform === 'darwin' ? path.join(repository, `.electron/darwin-${process.arch}/Electron.app/Contents/MacOS/Electron`)
      : path.join(repository, `.electron/${process.platform}-${process.arch}/electron`);
  const clone = value => JSON.parse(JSON.stringify(value));

  async function registeredFixture() {
    const hostFile = path.join(repository, 'src/main/plugins.ts');
    const hostSource = ts.createSourceFile(hostFile, fs.readFileSync(hostFile, 'utf8'), ts.ScriptTarget.Latest, true);
    let registration, serialization;
    const visit = node => {
      if (ts.isMethodDeclaration(node) && node.name.getText(hostSource) === 'addSettingsSection' && node.body) registration = node.getText(hostSource);
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'settingsSections') serialization = node.getText(hostSource);
      ts.forEachChild(node, visit);
    };
    visit(hostSource);
    assert.ok(registration && serialization, '必须使用实际宿主注册和输出函数');
    const instances = new Map();
    const context = vm.createContext({ module: { exports: {} }, exports: {}, instances,
      loadPlugins() {}, store: { disabledPlugins: () => [] } });
    context.exports = context.module.exports;
    const transpile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    vm.runInContext(transpile(serialization), context, { filename: hostFile });
    const register = (name, declarations) => {
      const inst = { name, info: { enabled: true }, sections: [] };
      context.inst = inst;
      const host = vm.runInContext(transpile(`({${registration}})`), context, { filename: hostFile });
      for (const declaration of declarations) host.addSettingsSection(declaration);
      instances.set(name, inst);
      return inst;
    };

    register('fixture-controls', [{
      id: 'display', label: '显示选项', after: 'plugin:fixture-general:options',
      view: () => ({ rows: [
        { id: 'density', role: 'control', title: '显示密度', inline: 'select', value: 'comfortable',
          options: [{ value: 'comfortable', label: '宽松' }, { value: 'compact', label: '紧凑' }],
          actions: [{ id: 'configure', label: '保存' }] },
        ...Array.from({ length: 13 }, (_, index) => ({
          id: `option-${index + 1}`, title: `显示选项 ${index + 1}`, desc: '由插件声明和保存的显示设置',
          inline: 'switch', value: 'off', actions: [{ id: 'enable', label: '启用' }],
        })),
      ] }),
    }]);
    register('fixture-empty', [{ id: 'empty', label: '空测试分区', after: 'model', view: () => ({ rows: [] }) }]);
    register('fixture-general', [{ id: 'options', label: '插件选项', view: () => ({ rows: [] }) }]);
    const refs = clone(await context.module.exports.settingsSections());
    const views = Object.fromEntries(Array.from(instances.values()).flatMap(inst => inst.sections.map(section => [`${inst.name}:${section.id}`, clone(section.view())])));
    return { refs, views };
  }

  test('插件分区与完整设置弹层遵循实际宿主契约', { timeout: 45000 }, async t => {
    assert.ok(fs.existsSync(electron), '需要已有的平台 Electron，测试不会安装依赖');
    const esbuild = require('esbuild');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-settings-dialog-'));
    t.after(() => {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('ensoul-settings-dialog-'));
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const workspace = path.join(directory, 'workspace');
    fs.mkdirSync(workspace);
    const registered = await registeredFixture();
    const fixture = { ...registered, reads: [], errors: [], actions: [], toggles: [], sectionLoads: 0 };
    const htmlFile = path.join(directory, 'fixture.html');
    const bundleFile = path.join(directory, 'fixture.js');
    const outputFile = path.join(directory, 'result.json');
    const profile = path.join(directory, 'profile');
    fs.mkdirSync(profile);
    const screenshotDirectory = process.env.ENSOUL_SETTINGS_SCREENSHOTS || path.join(repository, '.ensoul/tmp');
    fs.mkdirSync(screenshotDirectory, { recursive: true });
    fs.writeFileSync(htmlFile, `<!doctype html><html data-theme="light"><head><meta charset="utf-8">
      <link rel="stylesheet" href="${pathToFileURL(path.join(repository, 'src/renderer/ui/styles.css')).href}">
      <style>*{animation:none!important;transition:none!important}</style></head><body><div id="fixture"></div>
      <script>localStorage.setItem('ensoul.theme','light');localStorage.setItem('ensoul.lang','zh');
      window.settingsFixture=${JSON.stringify(fixture)};
      const skills = [{ name:'fixture-skill', description:'测试技能说明', bytes:80, enabled:true, source:'fixture', root:'fixture/skills' }];
      window.settingsFixture.skillReads = [];
      const toolPlugin = { name:'fixture-tools', description:'Test tools', enabled:false, source:'bundled', dir:'fixture',
        tools:[{name:'first-tool',description:'第一个工具的说明'},{name:'second-tool',description:'第二个工具的说明'}],
        params:[], values:{},
      };
      window.addEventListener('error', event => window.settingsFixture.errors.push(event.message));
      window.addEventListener('unhandledrejection', event => window.settingsFixture.errors.push(String(event.reason)));
      const noSubscription = () => () => {};
      const workspaces = window.settingsFixture.workspaces = {
        current:${JSON.stringify(workspace)}, home:${JSON.stringify(path.join(directory, 'app-checkout'))}, external:${JSON.stringify(path.join(directory, 'external-workspace'))},
      };
      const zoom = window.settingsFixture.zoom = { value: 1, first: true, pending: new Map() };
      const getWorkspace = () => ({ workspace:workspaces.current, panels:{} });
      let onWorkspaceState;
      window.switchFixtureWorkspace = root => {
        workspaces.current = root;
        onWorkspaceState?.(getWorkspace());
      };
      const componentRecord = name => ({ id:name, name, kind:'text', savedAt:0, bytes:32, file:'fixture.json' });
      window.ensoul={
        settings:{get:async()=>({workspace:workspaces.current,configPath:'fixture.json',model:{},providers:[]})},
        ext:{list:async()=>({plugins:[structuredClone(toolPlugin)],skills:structuredClone(skills)}),
          readSkill:async name=>{ window.settingsFixture.skillReads.push(name); return '离屏技能正文'; },
          toggle:async (kind,name,enabled)=>{
            window.settingsFixture.toggles.push([kind,name,enabled]);
            if (kind === 'plugin') toolPlugin.enabled = enabled;
            else if (name === skills[0].name) skills[0].enabled = enabled;
            return {plugins:[structuredClone(toolPlugin)],skills:structuredClone(skills)};
          },
          sections:async()=>{ window.settingsFixture.sectionLoads++; return structuredClone(window.settingsFixture.refs); },
          section:async(plugin,section)=>{
            window.settingsFixture.reads.push({plugin,section});
            if (section === 'display' && window.settingsFixture.delayDisplaySection) {
              window.settingsFixture.delayDisplaySection = false;
              await new Promise(resolve => { window.settingsFixture.releaseSection = resolve; });
            }
            return structuredClone(window.settingsFixture.views[plugin+':'+section]||{rows:[]});
          },
          sectionAction:async(plugin,section,action,row)=>{
            if(window.settingsFixture.failNextAction){window.settingsFixture.failNextAction=false;throw Error('测试保存失败')}
            window.settingsFixture.actions.push({plugin,section,action,row});
            const view=window.settingsFixture.views[plugin+':'+section];
            view.rows.find(item=>item.id===row).value=action.slice(action.indexOf(':')+1);
            return {ok:true,view:structuredClone(view)};
          }},
        components:{list:async()=>{
          if(workspaces.failList){
            workspaces.failList=false;
            if(workspaces.current === workspaces.home) workspaces.homeListFailed=true;
            throw Error('fixture component list unavailable');
          }
          if(workspaces.holdList){
            workspaces.holdList=false;
            await new Promise(resolve=>{ workspaces.releaseList=resolve; });
            return [componentRecord('迟到的原组件')];
          }
          const name = workspaces.current === workspaces.home ? '应用目录组件'
            : workspaces.current === workspaces.external ? '外部工作区组件' : '原工作区组件';
          return [componentRecord(name)];
        },create:async()=>null,pin:async()=>false,clone:async()=>null,remove:async()=>{
          if (!workspaces.holdRemove) throw Error('组件文件正被占用');
          await new Promise(resolve => { workspaces.releaseRemove = resolve; });
          return [componentRecord('旧删除结果')];
        },where:async()=>{
          if(window.settingsFixture.gateLocations){
            window.settingsFixture.gateLocations=false;
            await new Promise((_, reject)=>{ window.settingsFixture.failLocations=()=>reject(Error('fixture location unavailable')); });
          }
          return {bodyDir:'fixture/components',bodyCount:0,craftDir:'',craftCount:0};
        }},
        workspace:{
          self:async()=>({dir:workspaces.home,workspace:workspaces.current}), get:async()=>getWorkspace(),
          onState:callback=>{ onWorkspaceState=callback; return () => {}; },
          open:async dir=>{
            if(workspaces.busy) throw Error('请先结束当前任务，再切换工作区');
            window.switchFixtureWorkspace(dir);
            return dir;
          },
        },
        chat:{onMessage:noSubscription},
        closed:{list:async()=>[{id:'closed-test',title:'归档例子',kind:'chat',file:'closed-test.json',bytes:10,closedAt:1}]},
        panel:{forget:async()=>({list:await window.ensoul.closed.list(),report:{removed:[],failed:['archive.json']}}),reopen:async()=>false},
        ui:{
          getZoom:async()=>{
            if (!zoom.first) return zoom.value;
            zoom.first = false;
            return new Promise(resolve=>{ zoom.releaseInitial = resolve; });
          },
          onZoom:callback=>{
            zoom.broadcast = value => { zoom.value = value; callback(value); };
            return () => { zoom.broadcast = null; };
          },
          setZoom:value=>new Promise((resolve,reject)=>zoom.pending.set(value, {resolve,reject})),
          onLang:noSubscription,
        }
      };</script><script src="${pathToFileURL(bundleFile).href}"></script></body></html>`);
    await esbuild.build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';
      import {SettingsDialog} from './src/renderer/shell/SettingsDialog';
      import {useWorkspace} from './src/renderer/core/useWorkspace';
      import {setLangValue} from './src/shared/i18n';
      import {setTheme} from './src/renderer/ui/theme';
      window.reloadFixtureSettings = () => setLangValue('zh');
      window.applyFixtureTheme = setTheme;
      function Fixture() {
        const trigger = React.useRef(null);
        const [open, setOpen] = React.useState(true);
        const workspace = useWorkspace()?.workspace ?? '';
        return <><button id="settings-trigger" ref={trigger} onClick={()=>setOpen(true)}>设置</button>
          {open && <SettingsDialog workspace={workspace} onClose={()=>setOpen(false)} returnFocusTo={trigger}/>}</>;
      }
      createRoot(document.querySelector('#fixture')).render(<Fixture/>);`,
      resolveDir: repository, loader: 'tsx', sourcefile: 'settings-dialog-fixture.tsx' },
      bundle: true, platform: 'browser', format: 'iife', outfile: bundleFile,
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
      plugins: [{ name: 'fixture-registry', setup(build) {
        build.onResolve({ filter: /^\.\.\/panel\/registry$/ }, () => ({ path: 'registry', namespace: 'fixture-registry' }));
        build.onLoad({ filter: /.*/, namespace: 'fixture-registry' }, () => ({ contents: `export function panelType(){return {label:'测试组件'};}`, loader: 'js' }));
      } }],
    });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await run(electron, [__filename, htmlFile, outputFile, profile, screenshotDirectory], { env, windowsHide: true, timeout: 30000 });
    const result = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
    await t.test('宿主传递锚点与行数，导航按锚点排序并请求正确的分区', () => {
      const reference = registered.refs.find(section => section.id === 'display');
      assert.equal(reference.after, 'plugin:fixture-general:options');
      assert.equal(reference.count, 13);
      const index = result.navigation.indexOf('插件选项');
      assert.ok(index >= 0);
      assert.equal(result.navigation[index + 1], '显示选项');
      assert.ok(result.sectionReads.some(read => read.plugin === 'fixture-controls' && read.section === 'display'));
    });
    await t.test('插件下拉即时提交，重新打开保留值，保存失败可重试', () => {
      assert.deepEqual(result.savedActions.map(action => action.action), ['configure:compact', 'configure:comfortable']);
      assert.ok(result.savedActions.every(action => action.row === 'density' && action.plugin === 'fixture-controls'));
      assert.equal(result.failedValue, 'compact');
    });
    await t.test('两种页面在常规窗口、紧凑窗口及 165% 缩放下没有横向溢出', () => {
      assert.equal(result.layouts.length, 10);
      const failures = result.layouts.filter(layout => layout.scrollWidth > layout.clientWidth + 1 || layout.outside.length);
      assert.deepEqual(failures, [], `设置内容横向越界：${JSON.stringify(failures, null, 2)}`);
      assert.ok(result.layouts.filter(layout => layout.width === 600)
        .every(layout => layout.orientation === 'horizontal' && layout.selectedVisible));
      assert.equal(result.blockedRequests, 0);
      assert.deepEqual(result.errors, []);
    });
    await t.test('设置导航只占一个 Tab 停靠点，End 移动焦点，Escape 还原焦点', () => {
      assert.deepEqual(result.keyboard, { orientation: 'vertical', focused: '显示选项', selected: '通用设置', stops: 1 });
      assert.equal(result.enteredPane, 'tabpanel');
      assert.equal(result.returnedFocus, 'settings-trigger');
    });
    await t.test('切换分类时弹层高度稳定，正文回到顶部', () => {
      assert.ok(result.scrollBefore > 0);
      assert.equal(result.scrollAfter, 0);
      assert.equal(result.modelSize, result.lookSize);
    });
    await t.test('组件位置读取失败时，其余设置同时加载，用户可以原地重试', () => {
      assert.equal(result.parallelReads, true, '插件分区应与组件位置请求同时发出');
      assert.equal(result.healthySection, true, '独立数据源的插件分区仍可使用');
      assert.match(result.failure, /组件/);
      assert.equal(result.recovered, true);
    });
    await t.test('慢返回的插件分区不会覆盖当前分区', () => {
      assert.equal(result.staleSectionVisible, false);
    });
    await t.test('技能、插件和工具用键盘与鼠标各自展开，启停为独立按钮', () => {
      assert.deepEqual(result.extensionToggles, [['skill', 'fixture-skill', false], ['plugin', 'fixture-tools', true]]);
    });
    await t.test('工作区改变后隔离旧组件和迟到请求，失败可以保留组件页重试', () => {
      assert.deepEqual(result.sameWorkspaceNames, ['原工作区组件']);
      assert.equal(result.workspacePage, 'components');
      assert.deepEqual(result.failedWorkspaceNames, []);
      assert.deepEqual(result.afterLateWorkspaceNames, []);
      assert.deepEqual(result.recoveredWorkspaceNames, ['应用目录组件']);
    });
    await t.test('组件和历史页都就地显示失败并保留可重试项', () => {
      assert.match(result.openComponentError, /打开/);
      assert.match(result.pinError, /收纳区/);
      assert.match(result.cloneError, /克隆/);
      assert.match(result.componentFailure, /组件文件正被占用/);
      assert.match(result.historyFailure, /1 份/);
      assert.match(result.reopenFailure, /恢复|放回来/);
      assert.deepEqual(result.namesAfterOldDelete, ['应用目录组件']);
    });
    await t.test('外部工作区变化刷新设置，任务拒绝切换时旧区仍可用', () => {
      assert.deepEqual(result.externalWorkspaceNames, ['外部工作区组件']);
      assert.equal(result.rejectedWorkspace, true);
      assert.deepEqual(result.rejectedWorkspaceNames, ['外部工作区组件']);
    });
    console.log(`完整设置页截图：${path.join(screenshotDirectory, 'settings-dialog-look.png')}；${path.join(screenshotDirectory, 'settings-dialog-plugin.png')}`);
  });
}
