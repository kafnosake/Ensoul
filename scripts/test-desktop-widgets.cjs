// node scripts/test-desktop-widgets.cjs — hidden rendering and input regression.
// node scripts/test-desktop-widgets.cjs --native-desktop — opt-in Windows Explorer mounting diagnostic.
if (process.argv.includes('--native-desktop') && process.platform !== 'win32') {
  throw new Error('The native Explorer diagnostic requires Windows.');
}
if (!process.versions.electron) {
  const path = require('node:path');
  const { spawn } = require('node:child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const program = process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  const electron = path.join(__dirname, '../.electron', process.platform + '-' + process.arch, program);
  const child = spawn(electron, [__filename, ...process.argv.slice(2)], { env, windowsHide: true, stdio: 'inherit' });
  child.on('error', error => { console.error(error); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const {app,BrowserWindow,ipcMain,screen}=require('electron');
  const fs=require('fs'),os=require('os'),path=require('path'),assert=require('node:assert/strict');
  const nativeDesktop = process.argv.includes('--native-desktop');
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-desktop-qa-'));
  app.setName('ensoul-desktop-qa');
  app.setPath('userData', path.join(output, 'profile'));
  global.t=s=>s;
  const root=path.resolve(__dirname,'..');
  const host = nativeDesktop ? require(path.join(root, 'plugins/widget-dock/desk-host.js')) : null;
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  let win, moves=[], requests=0, cursor={x:100,y:100};
  let shown = false;
  const close = () => {
    if (!win || win.isDestroyed()) return;
    host?.unmount(win);
    win.destroy();
  };
  /** 渲染层抛过的报错（见下面 console-message 那段：它必须影响退出码，否则是假绿） */
  const renderErrors=[];
  app.whenReady().then(async()=>{
    screen.getCursorScreenPoint=()=>cursor;
    const p={id:'desktop-probe',title:'DO_NOT_SHOW_TITLE',kind:'chat',spec:{body:'messages',text:'',systemPrompt:'',actions:[{id:'secret',label:'DO_NOT_SHOW_ACTION',prompt:'never'}],fields:[]},look:{accent:'#000000',density:'normal',showChat:true},chat:[{role:'assistant',content:'DO_NOT_SHOW_REASONING'}],widget:{card:true,onTop:false,x:60,y:60,width:360,height:324}};
    const snapshot={workspace:root,panels:{[p.id]:p},widgets:[{panelId:p.id,box:p.widget}],windows:[],closed:[]};
    ipcMain.handle('ws:state',()=>snapshot);
    ipcMain.handle('ext:list',()=>({plugins:[]}));
    ipcMain.handle('ui:lang:get',()=> 'zh');
    ipcMain.handle('panel:body',()=>p);
    const creation={drafts:{[p.id]:{componentHeight:260,submitted:false}}};
    ipcMain.handle('fs:read',()=>JSON.stringify(creation));
    /*
     * 桌面组件这一路上，渲染层**不止**发 generate: —— 这条断言原来无条件地拿
     * `generate:` 前缀去切每一次 sectionAction 的 actionId（2026-11-20 修）。
     *
     * 于是组件一挂上就炸：DesktopGlass（shell/DesktopGlass.tsx:10）第一件事是
     * `sectionAction('widget-dock','desktop','glass',panelId)` 取壁纸材质，
     * 旧桩把它当成 generate 切开，断言得到 '' 而不是需求文本，整个 handler 抛
     * AssertionError —— 表现成 "center alpha 107 must be translucent"
     * （材质没拿到，卡面只剩底色 rgba(14,18,23,0.42) ≈ 107）。
     *
     * 这是**桩陈旧**，不是组件坏了：真正要验的（一次提交、只发一次需求、
     * 提交后输入框消失）原样保留，只是先把别的 action 各自应答掉。
     */
    ipcMain.handle('ext:sectionAction',async(_e,plugin,section,action,id)=>{
      assert.equal(plugin,'widget-dock');assert.equal(section,'desktop');assert.equal(id,p.id);
      const act=String(action);
      if(act==='glass'){
        /*
         * 材质给一张**合成**的纯色不透明图，不去读本机壁纸：这一条验的是
         * "玻璃层画出来了没有"（中心落在半透明区间、四角全透明），
         * 壁纸取样取决于当前环境（读取失败返回 image:null，玻璃层不绘制，
         * 中心 alpha 只有卡面底色 107）—— 拿它当输入等于把断言绑在某台机器的桌面上。
         */
        const px='iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAvUlEQVR4nOXOIQEAIBAAsUvxEk3/gnyMCcT8mnPfz9IBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gEtHdDSAS0d0NIBLR3Q0gFtAev4sTzs7vr1AAAAAElFTkSuQmCC';
        return {ok:true,view:null,reply:JSON.stringify({image:'data:image/png;base64,'+px,displays:[{x:0,y:0,width:1920,height:1080}],dimensions:{width:1920,height:1080}})};
      }
      if(act==='focusInput'||act.startsWith('composer:'))return {ok:true,view:null};
      assert(act.startsWith('generate:'),'unexpected action '+act);
      assert.equal(decodeURIComponent(act.slice('generate:'.length)),'做一个时钟');
      requests++;creation.drafts[p.id].submitted=true;win.setBounds({height:260});await delay(160);p.kind='table';p.spec.text='12:34,25';win.webContents.send('ws:state',snapshot);return {ok:true,view:null};});
    // DesktopGlass 同时读缩放（preload 的 ui:zoom:get）；没有 handler 会让渲染层抛红。
    ipcMain.handle('ui:zoom:get',()=>1);
    require(path.join(root,'plugins/widget-dock/drag.js'))({widgetPanels:()=>snapshot.widgets,moveWidgetPanel:(id,patch)=>{assert.equal(id,p.id);moves.push(patch);Object.assign(p.widget,patch);win.webContents.send('ws:state',snapshot);return true;},log:message=>console.error(message)});
    win = new BrowserWindow({
      x: 60, y: 60, width: 360, height: 324, frame: false, transparent: true, show: false, skipTaskbar: true,
      webPreferences: {
        preload: path.join(root, 'dist/preload/index.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
        offscreen: !nativeDesktop, backgroundThrottling: false,
      },
    });
    win.on('show', () => { shown = true; });
    if (!nativeDesktop) {
      const getBounds = win.getBounds.bind(win);
      const setBounds = win.setBounds.bind(win);
      let position = null;
      win.getBounds = () => ({ ...getBounds(), ...position });
      win.setBounds = (box) => {
        // Exercise real drag IPC while keeping the hidden fixture stationary on the OS desktop.
        if (box.x != null && box.y != null && box.width == null && box.height == null) {
          position = { x: box.x, y: box.y };
        } else {
          setBounds(box);
        }
      };
    }
    /*
     * 渲染层的报错**必须变成退出码**（2026-11-20 修，这是一处假绿）。
     *
     * 原来这里只 `console.log('RENDER_ERROR …')` —— 打印完继续跑，
     * 进程照样 exit 0。于是"渲染层抛了断言、卡片没画出来"这种失败，
     * 在这份脚本里表现是**通过**（`run-selftests.js` 只看退出码）。
     * 假绿比红更糟：它让人以为覆盖到了。
     *
     * 现在把它们记下来，在脚本跑完前统一判定（见文件末尾的 renderErrors 检查）。
     */
    win.webContents.on('console-message', (_e, level, message) => {
      if (level === 3) {
        console.log('RENDER_ERROR ' + message.slice(0, 250));
        renderErrors.push(String(message).slice(0, 500));
      }
    });
    await win.loadFile(path.join(root,'dist/renderer/index.html'),{query:{mode:'widget',panel:p.id}});
    if (host) {
      win.showInactive();
      await delay(650);
      const mount = host.mount(win);
      assert(mount.ok, mount.error);
      await delay(350);
      assert(host.stillMounted(win));
    } else {
      await delay(650);
      assert.equal(win.isVisible(), false, 'the default test window must stay hidden');
    }
    const draft=await win.webContents.executeJavaScript('({text:document.body.innerText,inputs:document.querySelectorAll(".desktop-create textarea").length})');assert.equal(draft.inputs,1,'draft needs one request input');assert(!draft.text.includes('DO_NOT_SHOW'),'chat and title must stay hidden');
    let img=await win.webContents.capturePage();const draftPreview=path.join(output,'desktop-create-preview.png');fs.writeFileSync(draftPreview,img.toPNG());const size=img.getSize(),pixels=img.toBitmap();const alpha=(x,y)=>pixels[(y*size.width+x)*4+3];
    const alphaCenter=alpha(Math.floor(size.width/2),Math.floor(size.height/2)),alphaCorner=alpha(0,0);
    assert(alphaCenter>160&&alphaCenter<230,`center alpha ${alphaCenter} must be translucent`);assert.equal(alphaCorner,0,'outside corner must be fully transparent');
    const rect = () => {
      if (host) {
        const koffi = require(path.join(root, 'node_modules/koffi'));
        const nativeRect = koffi.load('user32.dll').func('bool GetWindowRect(uintptr_t h, _Out_ RECT *r)');
        const result = {};
        assert(nativeRect(Number(win.getNativeWindowHandle().readBigUInt64LE()), result));
        return result;
      }
      const { x, y, width, height } = win.getBounds();
      const point = screen.dipToScreenPoint({ x, y });
      const scale = screen.getDisplayNearestPoint({ x, y }).scaleFactor;
      return { left: point.x, top: point.y, right: point.x + width * scale, bottom: point.y + height * scale };
    };
    const beforeNative = rect(), beforeImage = (await win.webContents.capturePage()).getSize();
    const before=win.getBounds();Object.assign(p.widget,before);
    // Real Chromium input drives pointer capture, then the native move handler.
    win.webContents.sendInputEvent({type:'mouseMove',x:40,y:12});
    win.webContents.sendInputEvent({type:'mouseDown',globalX:100,globalY:100,x:40,y:12,button:'left',clickCount:1});
    await delay(40);cursor={x:160,y:130};
    win.webContents.sendInputEvent({type:'mouseMove',globalX:160,globalY:130,x:100,y:42,button:'left'});
    await delay(180);
    const after=win.getBounds();const afterNative=rect(),afterImage=(await win.webContents.capturePage()).getSize();assert.equal(moves.length,0,'no workspace commit during drag');
    win.webContents.sendInputEvent({type:'mouseUp',globalX:160,globalY:130,x:40,y:12,button:'left',clickCount:1});await delay(100);
    assert.equal(afterNative.right-afterNative.left,beforeNative.right-beforeNative.left,'native width must stay fixed');
    assert.equal(afterNative.bottom-afterNative.top,beforeNative.bottom-beforeNative.top,'native height must stay fixed');
    assert.deepEqual(afterImage,beforeImage,'renderer pixel dimensions must stay fixed');
    const startPixel=screen.dipToScreenPoint({x:before.x,y:before.y}),goalPixel=screen.dipToScreenPoint({x:before.x+60,y:before.y+30});
    assert(Math.abs(afterNative.left-beforeNative.left-(goalPixel.x-startPixel.x))<=1,'horizontal drag may round at most one physical pixel');
    assert(Math.abs(afterNative.top-beforeNative.top-(goalPixel.y-startPixel.y))<=1,'vertical drag may round at most one physical pixel');
    assert.equal(moves.length,1,'drag must commit only once on release');
    console.log(JSON.stringify({alphaCenter,alphaCorner,dragPixels:{x:afterNative.left-beforeNative.left,y:afterNative.top-beforeNative.top},scale:screen.getDisplayNearestPoint({x:before.x,y:before.y}).scaleFactor,rendererSizeUnchanged:true,commits:moves.length}));
    await win.webContents.executeJavaScript("document.querySelector('.desktop-create textarea').focus()");await win.webContents.insertText('做一个时钟');await delay(40);win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});await delay(350);assert.equal(requests,1,'double Enter must dispatch exactly once');assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.desktop-create').length"),0,'composer must disappear after submission');
    const content=await win.webContents.executeJavaScript(`(()=>{document.documentElement.dataset.theme='light';document.documentElement.style.setProperty('--text','#000');const el=document.querySelector('.desktop-content');const td=el.querySelector('td');const b=document.createElement('button');b.textContent='Test';b.id='interaction-test';b.onclick=()=>b.dataset.clicked='yes';el.append(b);const r=b.getBoundingClientRect();return {text:document.body.innerText,color:getComputedStyle(td).color,chats:document.querySelectorAll('.chat-dock,.panel-actions,.desktop-draft').length,button:{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}}})()`);
    assert(content.text.includes('12:34'));assert(!content.text.includes('DO_NOT_SHOW'));assert.equal(content.chats,0);assert.equal(content.color,'rgb(243, 245, 248)');
    const count=moves.length,point=content.button;
    win.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:1});win.webContents.sendInputEvent({type:'mouseUp',...point,button:'left',clickCount:1});await delay(100);
    assert.equal(moves.length,count,'button must not drag');assert.equal(await win.webContents.executeJavaScript("document.querySelector('#interaction-test').dataset.clicked"),'yes');
    await win.webContents.executeJavaScript("document.querySelector('#interaction-test').remove()");
    win.webContents.sendInputEvent({type:'mouseLeave',x:0,y:0});await delay(180);
    img=await win.webContents.capturePage();const out=path.join(output,'desktop-glass-preview.png');fs.writeFileSync(out,img.toPNG());
    if (!nativeDesktop) {
      assert.equal(shown, false, 'regression testing must never show a desktop card');
      assert.equal(win.isVisible(), false, 'the regression window is hidden through cleanup');
    }
    console.log(JSON.stringify({
      PASS: 'one-shot composer, one dispatch, alpha, clean corners, drag with one final commit, light-theme contrast, chat isolation, interactive button',
      mode: nativeDesktop ? 'native-desktop' : 'offscreen',
      visible: shown,
      previews: [draftPreview, out],
    }));
    /*
     * 收工前统一判一次渲染层报错（见 console-message 那段）。
     * 有就只能判失败 —— 否则"渲染层抛了断言"会被 exit 0 盖成通过。
     */
    if (renderErrors.length) {
      console.error(`渲染层报错 ${renderErrors.length} 次，判失败：\n- ${renderErrors.join('\n- ')}`);
      close(); app.exit(1);
      return;
    }
    close(); app.quit();
  }).catch(e => { console.error(e); close(); app.exit(1); });
  setTimeout(() => { close(); app.exit(2); }, 15000).unref();
}
