/*
 * 「附件读取完成前不提交草稿」的组件级验收
 *
 *   node scripts/test-composer-attach-gate.js
 *
 * 缺陷：拖入 / 粘贴的图还在 readAsDataUrl 里转，
 * 用户按回车 / 点排队 / 点插话 —— 提交的是**旧的 shots 快照**，草稿当场清空，
 * 迟到的读取回调再把图塞进**新**草稿：用户以为带图发出去的那一条里没有图，
 * 图却漏到了下一条。
 *
 * 验收各条（原文照抄建议，逐条在这里跑）：
 *   1. 带文字拖入两张图后**立即**按 Enter → 完成前零提交；
 *   2. 排队路径（忙碌会话按 Enter = 排队）同样完成前零提交；
 *   3. 插话路径（忙碌会话 Ctrl/⌘+Enter）同样完成前零提交；
 *   4. 读完之后用户主动提交**一次**，两个附件都在**同一条**里；
 *   5. 一张图读失败：给出明确提示，且失败那张不塞进下一条；
 *   6. 关闭面板（切到另一块新会话）时迟到的回调**不写入新草稿**；
 *   7. 无附件的普通纯文本消息**不增加任何等待**。
 *
 * 「可控延迟」怎么造的：把页面的 `window.FileReader` 换成一个受控替身 ——
 * `readAsDataURL` 只把请求压进 `window.__reads.pending`，什么时候 load / error
 * 由测试脚本 `window.__finish(rec)` / `__finishAll()` 说了算。于是"读完之前"那一段
 * 被无限拉长，按 Enter 的那一下一定落在读取中。
 *
 * 手法与既有渲染层验收一致（离屏 Electron + 真 React + 真 DOM + esbuild 现编译），
 * 不新增依赖。
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const esbuild = require('esbuild');
const { createComposerDraftFixture } = require('./composer-draft-fixture.cjs');

const root = path.resolve(__dirname, '..');
const electronName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
  : process.platform === 'win32' ? 'electron.exe' : 'electron';
const electron = path.join(root, '.electron', `${process.platform}-${process.arch}`, electronName);
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-attach-gate-'));

/* ── 页面那一层：受控 FileReader + 最小 api 面 ─────────────────────── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__page = { errors: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  /* 受控读取：真身不用了，一切都由测试脚本按 rec 兑现 */
  window.__reads = { pending: [], done: 0, failed: 0 };
  window.__finish = (rec) => {
    if (!rec || rec.done) return;
    rec.done = true;
    window.__reads.pending = window.__reads.pending.filter((r) => r !== rec);
    const fail = (rec.file.name || '').indexOf('FAIL') >= 0;
    if (fail) {
      window.__reads.failed += 1;
      try { rec.r.onerror && rec.r.onerror(new Event('error')); } catch (e) {}
      return;
    }
    window.__reads.done += 1;
    rec.r.result = 'data:' + (rec.file.type || 'image/png') + ';base64,' + btoa(rec.file.name || 'x');
    try { rec.r.onload && rec.r.onload(new Event('load')); } catch (e) {}
  };
  window.__finishAll = () => { let guard = 0; while (window.__reads.pending.length && guard++ < 50) window.__finish(window.__reads.pending[0]); };
  /* 只兑现**某一张**（按文件名）—— 单图失败 / 半批到手的用例用它 */
  window.__finishByName = (name) => window.__finish(window.__reads.pending.find((r) => (r.file.name || '') === name));
  const RealReader = window.FileReader;
  window.FileReader = class GateReader {
    constructor() { this.result = ''; this.onload = null; this.onerror = null; this.onabort = null; }
    readAsDataURL(file) { window.__reads.pending.push({ file, r: this, done: false }); }
    readAsText() { throw new Error('not used'); }
    abort() {}
  };
  window.FileReader.__real = RealReader;

  /* 调用账：三条提交路径各记一笔 */
  window.__calls = { send: [], queue: [], steer: [] };

  const noop = () => () => {};
  const draftState = (${createComposerDraftFixture.toString()})('gate-');
  window.__draftState = draftState;
  window.ensoul = {
    mode: 'main',
    workspace: { get: draftState.get, onState: draftState.onState },
    panel: { patch: draftState.patch, body: async () => null, activate: async () => true, create: async () => null },
    fs: { root: async () => '', list: async () => [], read: async () => '', readJson: async () => ({}), write: async () => { throw new Error('no'); } },
    chat: { outbox: async () => ({ queue: [], steer: [] }), onSteer: noop, onRunning: noop, onMessage: noop, stop: async () => true },
    ui: { onLang: noop, getLang: async () => 'zh' },
    settings: { setFullAccess: async () => true, setPanelMode: async () => true },
  };
})();
`;

const renderer = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Composer } from ${JSON.stringify(path.join(root, 'src/renderer/panel/chat/Composer.tsx').replace(/\\/g, '/'))};
import ${JSON.stringify(path.join(root, 'src/renderer/ui/styles.css').replace(/\\/g, '/'))};

function Fixture() {
  const [pid, setPid] = React.useState('gate-a');
  const [busy, setBusy] = React.useState(false);
  const state = window.__draftState;
  const panel = React.useSyncExternalStore(state.onState, () => state.panel(pid));
  window.__fixture = { setPid, setBusy };

  const send = (text, pics) => { window.__calls.send.push({ text, pics }); return Promise.resolve({ ok: true }); };
  const queueUp = (text, pics) => { window.__calls.queue.push({ text, pics }); return Promise.resolve({ ok: true }); };
  const steerNow = (text, pics) => { window.__calls.steer.push({ text, pics }); return Promise.resolve({ ok: true }); };

  return (
    <div style={{ width: 720 }}>
      <Composer
        key={pid}
        panel={panel}
        hostKey="host"
        busy={busy}
        send={send}
        queueUp={queueUp}
        steerNow={steerNow}
        queue={[]}
      />
    </div>
  );
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__ready = true;
`;

/* ── Electron 主进程：把验收各条真的走一遍 ──────────────────────────── */
function electronMain() {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');

  app.setName('ensoul-attach-gate-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const resultFile = path.join(__dirname, 'result.json');
  let win;
  let timeout;

  async function run() {
    await app.whenReady();
    win = new BrowserWindow({
      width: 900, height: 700, show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on('console-message', (_e, _l, message) => console.log('[renderer] ' + message));
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const x = (script) => win.webContents.executeJavaScript(script);
    for (let i = 0; i < 60; i += 1) {
      if (await x('Boolean(window.__ready)')) break;
      await delay(50);
    }
    assert.equal(await x('Boolean(window.__ready)'), true, 'Composer 挂上了');
    await delay(120);

    /* 页面侧的小动作集合 */
    const typeText = (text) => x(`(() => {
      const ta = document.querySelector('.composer textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      return ta.value;
    })()`);

    /* 拖入：DataTransfer + 真 DragEvent —— 走的就是用户那条路（Composer 的 onDropHere） */
    const drop = (names) => x(`(() => {
      const ta = document.querySelector('.composer textarea');
      const dt = new DataTransfer();
      for (const n of ${JSON.stringify(names)}) {
        dt.items.add(new File([new Uint8Array([1,2,3])], n, { type: 'image/png' }));
      }
      ta.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return dt.files.length;
    })()`);

    const pressEnter = (ctrl) => x(`(() => {
      const ta = document.querySelector('.composer textarea');
      ta.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true, ctrlKey: ${ctrl ? 'true' : 'false'},
      }));
      return true;
    })()`);

    /** 现状：草稿、缩略图数、读取中那格、按钮禁用、提示行、三类调用次数 */
    const STATE = `(() => {
      const ta = document.querySelector('.composer textarea');
      const reading = document.querySelector('.shot.is-reading');
      const sends = document.querySelectorAll('.send');
      return {
        draft: ta ? ta.value : null,
        shots: document.querySelectorAll('.shot:not(.is-reading)').length,
        readingText: reading ? (reading.textContent || '').trim() : '',
        sendDisabled: [...sends].some((b) => b.disabled),
        sendTitle: ([...sends].map((b) => b.title || '').join(' | ')),
        hint: (document.querySelector('.composer-send-err.is-read')?.textContent || '').trim(),
        attachErr: (document.querySelector('.composer-send-err.is-attach')?.textContent || '').trim(),
        pendings: window.__reads.pending.length,
        calls: { send: window.__calls.send.length, queue: window.__calls.queue.length, steer: window.__calls.steer.length },
        last: { send: window.__calls.send.slice(-1)[0], queue: window.__calls.queue.slice(-1)[0], steer: window.__calls.steer.slice(-1)[0] },
        errors: window.__page.errors,
      };
    })()`;
    const state = () => x(STATE);
    const waitFor = async (label, fn, ms = 4000) => {
      const end = Date.now() + ms;
      let last = null;
      while (Date.now() < end) {
        last = await state();
        if (fn(last)) return last;
        await delay(40);
      }
      throw new Error('等不到：' + label + ' —— 现状 ' + JSON.stringify(last));
    };

    const report = { ok: false, steps: [] };
    const step = async (name, fn) => {
      const out = await fn();
      report.steps.push({ name, out });
      console.log('· ' + name + ' → ' + JSON.stringify(out));
      return out;
    };

    /* ── 1. 带文字拖入两张 → 立刻 Enter：零提交 ─────────────────────── */
    await step('拖入两张 + 立刻 Enter（读取中）', async () => {
      await typeText('这条要带两张图');
      assert.equal(await drop(['a.png', 'b.png']), 2, '两张图被接住');
      await delay(20);
      await pressEnter(false);
      await delay(60);
      const s = await state();
      assert.equal(s.calls.send, 0, '读取完成前不许提交：' + JSON.stringify(s.calls));
      assert.equal(s.draft, '这条要带两张图', '草稿必须还在（没被清空）');
      assert.equal(s.readingText.indexOf('正在读取 2 张') >= 0, true, '输入框上要显示读取中：' + s.readingText);
      assert.equal(s.sendDisabled, true, '读取中发送按钮该是禁用的');
      assert.match(s.hint, /正在读/, '键盘 Enter 这条路必须说一句人话：' + s.hint);
      assert.equal(s.pendings, 2, '两张都还在读');
      return { draft: s.draft, readingText: s.readingText, sendDisabled: s.sendDisabled, hint: s.hint };
    });

    /* ── 2. 两张都读完 → 用户主动按一次：一条，两张都在 ─────────────── */
    await step('读完 → 按一次 Enter', async () => {
      await x('window.__finishAll()');
      const s = await waitFor('两张到手', (v) => v.shots === 2 && v.readingText === '');
      assert.equal(s.sendDisabled, false, '读完之后按钮恢复');
      assert.equal(s.calls.send, 0, '读完**不自己发**（要用户按一次）');
      await pressEnter(false);
      const after = await waitFor('提交一次', (v) => v.calls.send === 1);
      const pics = after.last.send.pics || [];
      assert.equal(pics.length, 2, '两个附件都在同一条里：' + JSON.stringify(pics));
      assert.equal(after.last.send.text, '这条要带两张图', '正文也跟着这条');
      assert.equal(after.draft, '', '发出去之后草稿清空');
      assert.equal(after.calls.send, 1, '只提交了一次');
      assert.equal(after.errors.length, 0, '无未捕获错误：' + JSON.stringify(after.errors));
      return { pics: pics.length, text: after.last.send.text, calls: after.calls };
    });

    /* ── 3. 排队路径（忙碌会话按 Enter）─────────────────────────────── */
    await step('忙碌会话：读取中按 Enter（排队）零提交', async () => {
      await x('window.__fixture.setBusy(true)');
      await delay(40);
      await typeText('排队也要带图');
      assert.equal(await drop(['c.png', 'd.png']), 2, '两张图被接住');
      await delay(20);
      await pressEnter(false);
      await delay(60);
      const s = await state();
      assert.equal(s.calls.queue, 0, '读取中不许排队：' + JSON.stringify(s.calls));
      assert.equal(s.draft, '排队也要带图', '草稿还在');
      assert.equal(s.sendDisabled, true, '忙碌态两颗按钮都禁用');
      assert.match(s.hint, /正在读/, '要有一句说明');
      return { calls: s.calls, sendDisabled: s.sendDisabled, hint: s.hint };
    });

    await step('读完 → 再按 Enter：一条排队，两张都在', async () => {
      await x('window.__finishAll()');
      await waitFor('两张到手', (v) => v.shots === 2 && v.readingText === '');
      await pressEnter(false);
      const s = await waitFor('排队一次', (v) => v.calls.queue === 1);
      assert.equal((s.last.queue.pics || []).length, 2, '排队的这条里两张都在');
      return { pics: (s.last.queue.pics || []).length, calls: s.calls };
    });

    /* ── 4. 插话路径（忙碌会话 Ctrl+Enter）───────────────────────────── */
    await step('忙碌会话：读取中按 Ctrl+Enter（插话）零提交', async () => {
      await typeText('插话也要带图');
      assert.equal(await drop(['e.png', 'f.png']), 2, '两张图被接住');
      await delay(20);
      await pressEnter(true);
      await delay(60);
      const s = await state();
      assert.equal(s.calls.steer, 0, '读取中不许插话：' + JSON.stringify(s.calls));
      assert.equal(s.draft, '插话也要带图', '草稿还在');
      assert.match(s.hint, /正在读/, '要有一句说明');
      return { calls: s.calls, hint: s.hint };
    });

    await step('读完 → Ctrl+Enter：一条插话，两张都在', async () => {
      await x('window.__finishAll()');
      await waitFor('两张到手', (v) => v.shots === 2 && v.readingText === '');
      await pressEnter(true);
      const s = await waitFor('插话一次', (v) => v.calls.steer === 1);
      assert.equal((s.last.steer.pics || []).length, 2, '插话的这条里两张都在');
      return { pics: (s.last.steer.pics || []).length, calls: s.calls };
    });

    /* ── 5. 一张读失败：明确提示、不塞进下一条 ──────────────────────── */
    await step('一张读失败（ok.png + FAIL-x.png）', async () => {
      await x('window.__fixture.setBusy(false)');
      await delay(40);
      await typeText('一张能读一张读不出来');
      const base = (await state()).calls.send;
      assert.equal(await drop(['ok.png', 'FAIL-x.png']), 2, '两张都被接住');
      await delay(20);
      await pressEnter(false);
      await delay(60);
      const mid = await state();
      assert.equal(mid.calls.send, base, '读的时候不提交（基线 ' + base + '）');
      await x('window.__finishAll()');
      const s = await waitFor('结算完成', (v) => v.readingText === '' && v.pendings === 0);
      assert.equal(s.shots, 1, '只有成功那张进了附件：' + s.shots);
      assert.match(s.attachErr, /读不出来/, '失败必须说清：' + s.attachErr);
      await pressEnter(false);
      const after = await waitFor('提交一次', (v) => v.calls.send === base + 1);
      assert.equal((after.last.send.pics || []).length, 1, '失败那张不许塞进这一条');
      return { shots: s.shots, attachErr: s.attachErr, pics: (after.last.send.pics || []).length };
    });

    /* ── 6. 切换标签：完成结果只归原会话 ─────────────────────────────── */
    await step('读取中切到新会话，图片只回到原会话', async () => {
      const base = (await state()).calls.send;
      await typeText('这张图归原会话');
      assert.equal(await drop(['late.png']), 1, '图被接住');
      await delay(20);
      const before = await state();
      assert.equal(before.readingText.indexOf('正在读取 1 张') >= 0, true, '先进入读取中');
      /* 关掉面板 / 切标签 = 卸载重挂：换一个新面板 id（key 变了，旧组件卸载） */
      await x('window.__fixture.setPid("gate-b")');
      await delay(120);
      const fresh = await state();
      assert.equal(fresh.draft, '', '新会话里没有旧草稿');
      assert.equal(fresh.shots, 0, '新会话里没有旧图');
      assert.equal(fresh.readingText, '', '新会话不该被旧的读取中拖住（卸载即归零）');
      /* 空草稿本来就没什么可发（按钮禁用是"没内容"的既有行为），
         这里要证的是**禁用原因不是"在读"** —— title 里一个字都不许提读取。 */
      assert.equal(/正在读取/.test(fresh.sendTitle), false, '新会话的按钮不该因为读取中被拖住：' + fresh.sendTitle);
      /* 迟到的那一次结算到达 */
      await x('window.__finishAll()');
      await delay(200);
      const after = await state();
      assert.equal(after.shots, 0, '迟到的回调不许写进新草稿');
      assert.equal(after.attachErr, '', '也不许把提示打到新草稿上');
      assert.equal(after.draft, '', '新草稿一个字都不许被旧回调改');
      assert.equal(after.calls.send, base, '整个过程没有额外提交');
      /* 最后：新会话自己打一句——它必须立刻能发（没有被旧读取闸卡住） */
      await typeText('新会话自己的一句');
      const typed = await state();
      assert.equal(typed.sendDisabled, false, '新会话打出字来就能发');
      assert.equal(typed.readingText, '', '旧读取中不会跟到新会话');
      await pressEnter(false);
      await waitFor('新会话照常提交', (v) => v.calls.send === base + 1);
      await x('window.__fixture.setPid("gate-a")');
      const returned = await waitFor('回到读图的原会话', (v) => v.draft === '这张图归原会话');
      assert.equal(returned.shots, 1, '离开时读取成功的图片应属于原会话');
      await x('window.__fixture.setPid("gate-b")');
      return { after: { shots: after.shots, draft: after.draft, attachErr: after.attachErr }, returned: returned.shots };
    });

    /* ── 7. 无附件的纯文本消息：不增加任何等待 ───────────────────────── */
    await step('纯文本消息零等待', async () => {
      const base = (await state()).calls.send;
      await typeText('没有附件的一句');
      const before = await state();
      assert.equal(before.readingText, '', '没图就没有读取中');
      assert.equal(before.pendings, 0, '一个读取请求都没发');
      await pressEnter(false);
      const s = await waitFor('立刻提交', (v) => v.calls.send === base + 1, 1200);
      assert.equal(s.last.send.pics.length, 0, '纯文本没图');
      assert.equal(s.draft, '', '发完清空');
      assert.equal(s.errors.length, 0, '无未捕获错误');
      return { pics: s.last.send.pics.length, calls: s.calls };
    });

    report.ok = true;
    report.reads = await x('({ done: window.__reads.done, failed: window.__reads.failed, pending: window.__reads.pending.length })');
    fs.writeFileSync(resultFile, JSON.stringify(report, null, 2));
    clearTimeout(timeout);
    win.destroy();
    app.quit();
  }

  timeout = setTimeout(() => {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: 'timed out' }));
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  }, 60000);

  run().catch(async (error) => {
    const diag = win && !win.isDestroyed()
      ? await win.webContents.executeJavaScript('({ html: document.getElementById("root")?.innerHTML?.slice(0, 900), errors: window.__page?.errors })').catch(() => null)
      : null;
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: error.stack || String(error), diag }, null, 2));
    console.error(error.stack || String(error));
    clearTimeout(timeout);
    if (win && !win.isDestroyed()) win.destroy();
    process.exitCode = 1;
    app.quit();
  });
}

async function main() {
  assert.ok(fs.existsSync(electron), '隔离的 Electron 运行时必须在（node scripts/ensure-electron.js）');
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'attach-gate-fixture.tsx', loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130',
    outfile: path.join(box, 'bundle.js'), loader: { '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  fs.writeFileSync(path.join(box, 'main.cjs'), `(${electronMain.toString()})();`);
  fs.writeFileSync(path.join(box, 'fixture.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none';">
    <style>html,body{margin:0;height:100%;}#root{display:flex;flex-direction:column;}</style>
    </head><body><div id="root"></div><script>${mock}</script><script src="bundle.js"></script></body></html>`);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [path.join(box, 'main.cjs')], { cwd: box, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  const report = fs.existsSync(path.join(box, 'result.json'))
    ? JSON.parse(fs.readFileSync(path.join(box, 'result.json'), 'utf8'))
    : null;
  console.log(output);
  if (!report || !report.ok || exitCode !== 0) throw new Error(JSON.stringify({ box, exitCode, report }, null, 2));
  console.log(JSON.stringify({ ok: true, steps: report.steps.map((s) => s.name), reads: report.reads }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
