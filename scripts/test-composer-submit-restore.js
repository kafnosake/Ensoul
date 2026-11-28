/*
 * 「发不出去不能覆盖下一份草稿」的组件级验收（真 React + 真 DOM + 离屏 Electron）
 *
 *   node scripts/test-composer-submit-restore.js
 *
 * 缺陷：发送 / 排队 / 插话提交后先清空输入框，
 * 若主进程回执挂着（或返回失败 / Promise reject），失败还原会**无条件**把正文与附件
 * 写回输入框 —— 于是用户在等待期间打的新字、拖的新图被整份盖掉。
 *
 * 验收各条（照抄建议那一条，逐条在这里跑）：
 *   1. 发送回执失败 + 期间打了新字 → 新字原样保留、旧内容停在可恢复项，接回后两份都在；
 *   2. 发送回执失败 + 没动手 → 旧草稿原样还原；
 *   3. 排队回执失败 + 期间拖了新图 → 新图不动、旧的一份停在可恢复项；
 *   4. 插话回执失败（stale）→ 文案保留、新输入不被盖；
 *   5. 两次提交乱序：先回来的那条还原后，后回来的一条**不许再盖**（只停成可恢复项）；
 *   6. 成功路径不产生可恢复项、不多一句提示；
 *   7. Promise reject 与 {ok:false} 走同一条还原路；
 *   8. 排队失败前离开原会话：回来仍能接回多行草稿和附件；
 *   9. 引用文件弹层打开时，输入法确认回车不提交草稿；
 *  10. 发送成功后的新草稿与附件保留，切回会话时旧快照不会盖掉内存稿。
 *
 * 手法与 test-composer-attach-gate.js 一致：esbuild 现编译 Composer，离屏窗口跑，
 * 回执由测试脚本按名字手动兑现（`__release('send', {ok:false})`）。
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
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-submit-restore-'));

/* ── 页面那一层：最小 api 面 + 可控回执 ─────────────────────────────── */
const mock = `
(() => {
  localStorage.setItem('ensoul.lang', 'zh');
  window.__page = { errors: [] };
  window.addEventListener('error', (e) => window.__page.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__page.errors.push(String(e.reason)));

  /* 三条路各攒一串待兑现的回执：测试脚本按名字 release */
  window.__calls = { send: [], queue: [], steer: [] };
  window.__pending = { send: [], queue: [], steer: [] };
  window.__draftWrites = [];
  window.__release = (kind, verdict) => {
    const p = window.__pending[kind].shift();
    if (!p) throw new Error('没有挂着的 ' + kind + ' 回执');
    if (verdict === 'reject') p.reject(new Error('IPC 断了'));
    else p.resolve(verdict);
    return window.__pending[kind].length;
  };
  /* 按**指定位置**兑现：乱序回执那条用例要"后发的先回来"，不能只按 FIFO 取 */
  window.__releaseAt = (kind, index, verdict) => {
    const p = window.__pending[kind][index];
    if (!p) throw new Error('没有第 ' + index + ' 个挂着的 ' + kind + ' 回执');
    window.__pending[kind].splice(index, 1);
    if (verdict === 'reject') p.reject(new Error('IPC 断了'));
    else p.resolve(verdict);
    return window.__pending[kind].length;
  };
  window.__pendingCount = (kind) => window.__pending[kind].length;

  const noop = () => () => {};
  const draftState = (${createComposerDraftFixture.toString()})('submit-');
  window.__draftState = draftState;
  window.ensoul = {
    mode: 'main',
    workspace: { get: draftState.get, onState: draftState.onState },
    panel: {
      patch: async (id, patch) => {
        if (Object.hasOwn(patch, 'draft')) window.__draftWrites.push({ id, draft: patch.draft });
        return draftState.patch(id, patch);
      },
      body: async () => null, activate: async () => true, create: async () => null,
    },
    fs: { root: async () => '', list: async () => [{ name: 'reference.txt', dir: false, path: 'reference.txt', size: 1 }], read: async () => '', readJson: async () => ({}), write: async () => { throw new Error('no'); } },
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

/** 把一次调用挂起来，等测试脚本按 kind 兑现（回执慢 = 用户的等待窗口） */
const hang = (kind) => (text, pics) =>
  new Promise((resolve, reject) => {
    window.__calls[kind].push({ text, pics });
    window.__pending[kind].push({ resolve, reject });
  });

function Fixture() {
  const [pid, setPid] = React.useState('sub-a');
  const [busy, setBusy] = React.useState(false);
  const [quotes, setQuotes] = React.useState([]);
  const state = window.__draftState;
  const panel = React.useSyncExternalStore(state.onState, () => state.panel(pid));
  window.__fixture = { pid, setPid, setBusy, setRemoteDraft: state.setRemoteDraft, quotes: () => quotes.length };

  const send = hang('send');
  const queueUp = hang('queue');
  const steerNow = hang('steer');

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
        quotes={quotes}
        onPutQuotes={(lost) => setQuotes((prev) => (prev.length ? prev : lost))}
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

  app.setName('ensoul-submit-restore-test');
  app.setPath('userData', path.join(__dirname, 'userData'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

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
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, done) => {
      done({ cancel: !/^(file|data):/.test(url) });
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

    const typeText = (text) => x(`(() => {
      const ta = document.querySelector('.composer textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      return ta.value;
    })()`);

    const drop = (names) => x(`(async () => {
      const ta = document.querySelector('.composer textarea');
      const dt = new DataTransfer();
      for (const n of ${JSON.stringify(names)}) {
        /* 每张图的字节按名字派生 —— data URL 各不相同，才测得出"接回来两张都在"
           （否则同字节的两张图会被按 URL 去重成一份，那是另一条正确行为） */
        const bytes = new Uint8Array([1, 2, 3, ...[...n].map((c) => c.charCodeAt(0) % 251)]);
        dt.items.add(new File([bytes], n, { type: 'image/png' }));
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

    const release = (kind, verdict) =>
      x(`(() => window.__release(${JSON.stringify(kind)}, ${JSON.stringify(verdict)}))()`);
    /** 乱序那条：兑现**最新挂着的那个**（后发的那条先回）*/
    const releaseLast = (kind, verdict) =>
      x(`(() => window.__releaseAt(${JSON.stringify(kind)}, window.__pendingCount(${JSON.stringify(kind)}) - 1, ${JSON.stringify(verdict)}))()`);
    const takeLost = (cls) =>
      x(`(() => { const b = document.querySelector('.composer-send-err.${cls} .handoff-lost-take'); if (!b) return false; b.click(); return true; })()`);
    const dropLost = (cls) =>
      x(`(() => { const b = document.querySelector('.composer-send-err.${cls} .handoff-lost-drop'); if (!b) return false; b.click(); return true; })()`);

    /** 现状：草稿、图数、三类调用与挂起回执、提示两行、可恢复项 */
    const STATE = `(() => {
      const ta = document.querySelector('.composer textarea');
      return {
        panelId: window.__fixture.pid,
        draft: ta ? ta.value : null,
        shots: document.querySelectorAll('.shot:not(.is-reading)').length,
        shotsUrls: [...document.querySelectorAll('.shot:not(.is-reading)')].length,
        err: (document.querySelector('.composer-send-err:not(.is-attach):not(.is-read):not(.is-handoff-lost):not(.is-submit-lost)')?.textContent || '').trim(),
        lost: (document.querySelector('.composer-send-err.is-submit-lost span')?.textContent || '').trim(),
        handoffLost: (document.querySelector('.composer-send-err.is-handoff-lost span')?.textContent || '').trim(),
        calls: { send: window.__calls.send.length, queue: window.__calls.queue.length, steer: window.__calls.steer.length },
        pending: { send: window.__pendingCount('send'), queue: window.__pendingCount('queue'), steer: window.__pendingCount('steer') },
        last: { send: window.__calls.send.slice(-1)[0], queue: window.__calls.queue.slice(-1)[0], steer: window.__calls.steer.slice(-1)[0] },
        quotes: window.__fixture.quotes(),
        fileRows: document.querySelectorAll('.ref-picker:not(.mention-picker) .rp-row').length,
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

    /* ── 1. 发送失败 + 期间打了新字：新字不动，旧内容单独可取回 ─────────── */
    await step('发送失败（期间打新字）→ 新草稿保住、旧内容可恢复', async () => {
      await typeText('第一份：要发出去的那句');
      await pressEnter(false);
      const sent = await waitFor('发出一次', (v) => v.calls.send === 1);
      assert.equal(sent.draft, '', '提交后先清空（乐观）');
      /* 回执还没回来 —— 用户已经接着打新字（这就是缺陷发生的那一刻） */
      await typeText('第二份：我后来写的新一句');
      await delay(60);
      await release('send', { ok: false, error: '没发出去（主进程没接）' });
      const s = await waitFor('失败落地', (v) => Boolean(v.lost));
      assert.equal(s.draft, '第二份：我后来写的新一句', '新输入必须原样保留：' + JSON.stringify(s.draft));
      assert.match(s.lost, /没发出去的那份还留着/, '要有一行说清旧的那份还在：' + s.lost);
      assert.match(s.err, /框里已经是你刚写的新内容/, '失败原因也要说：' + s.err);
      /* 接回来：两份都在，接在后面 */
      assert.equal(await takeLost('is-submit-lost'), true, '要有「接到框里」');
      const back = await state();
      assert.equal(
        back.draft,
        '第二份：我后来写的新一句\n\n第一份：要发出去的那句',
        '接回是接在后面，两份都在：' + JSON.stringify(back.draft),
      );
      assert.equal(back.lost, '', '接回后可恢复项收掉');
      assert.equal(back.errors.length, 0, '无未捕获错误：' + JSON.stringify(back.errors));
      return { kept: s.draft, merged: back.draft };
    });

    /* ── 2. 发送失败 + 没动手：旧草稿原样还原 ─────────────────────────── */
    await step('发送失败（没动手）→ 旧草稿原样还原、不出现可恢复项', async () => {
      await typeText('独一份：没人动过');
      await pressEnter(false);
      await waitFor('发出第二次', (v) => v.calls.send === 2);
      await delay(30);
      await release('send', { ok: false, error: '没发出去' });
      const s = await waitFor('还原落地', (v) => v.draft === '独一份：没人动过');
      assert.equal(s.draft, '独一份：没人动过', '原样还回框里');
      assert.equal(s.lost, '', '没开始新输入 → 不该产生可恢复项');
      assert.match(s.err, /没发出去/, '要给一句为什么');
      return { draft: s.draft, lost: s.lost };
    });

    /* ── 3. 排队失败 + 期间拖进新图：新图不动、旧的一份停成可恢复项 ────── */
    await step('排队失败（期间拖了新图）→ 新图保留、旧内容可恢复', async () => {
      await x('window.__fixture.setBusy(true)');
      await delay(40);
      await typeText('排队那份：带图的一句');
      assert.equal(await drop(['q1.png']), 1, '图被接住');
      const withPic = await waitFor('图进附件', (v) => v.shots === 1);
      await pressEnter(false); // busy → 排队
      const q = await waitFor('排队一次', (v) => v.calls.queue === 1);
      assert.equal((q.last.queue.pics || []).length, 1, '排队那一下带着一张图：' + JSON.stringify(q.last.queue));
      assert.equal(q.draft, '', '提交后清空');
      /* 回执没回来，用户又拖了一张新图进来 */
      assert.equal(await drop(['q2.png']), 1, '新图被接住');
      await delay(40);
      await release('queue', { ok: false, error: '没排上队' });
      const s = await waitFor('排队失败落地', (v) => Boolean(v.lost));
      assert.equal(s.shots, 1, '新拖的那张图必须还在：' + s.shots);
      assert.equal(s.draft, '', '新草稿是空的（他没打字）');
      assert.match(s.lost, /1 张图/, '可恢复项里要记着那张旧图：' + s.lost);
      /* 接回：旧的图也回来，两张都在 */
      assert.equal(await takeLost('is-submit-lost'), true);
      const back = await state();
      assert.equal(back.shots, 2, '接回后两张图都在：' + back.shots);
      await x('window.__fixture.setBusy(false)');
      return { shots: s.shots, after: back.shots };
    });

    /* ── 4. 插话失败（stale）+ 期间打新字：文案保留、新输入不被盖 ──────── */
    await step('插话失败（stale，期间打新字）→ 文案保留、新输入不被盖', async () => {
      await x('window.__fixture.setBusy(true)');
      await delay(40);
      await typeText('插进去的那一句');
      await pressEnter(true); // Ctrl+Enter → 插话
      await waitFor('插话一次', (v) => v.calls.steer === 1);
      await typeText('插话之后我又写的一段');
      await delay(40);
      await release('steer', { ok: false, stale: true });
      const s = await waitFor('插话失败落地', (v) => Boolean(v.lost));
      assert.equal(s.draft, '插话之后我又写的一段', '新输入必须原样保留：' + JSON.stringify(s.draft));
      assert.match(
        s.err,
        /你要插的那一轮在你按下之后就结束了/,
        'stale 的文案必须保留（告诉用户"别指望它，自己按一下"）：' + s.err,
      );
      assert.equal(s.pending.steer, 0, '回执已兑现');
      assert.equal(await dropLost('is-submit-lost'), true, '可以丢掉不要');
      const gone = await state();
      assert.equal(gone.lost, '', '丢弃后可恢复项收掉');
      assert.equal(gone.draft, '插话之后我又写的一段', '丢弃旧的那份也不许动新草稿');
      await x('window.__fixture.setBusy(false)');
      return { kept: s.draft, err: s.err };
    });

    /* ── 5. 两次提交乱序：后回来的那条不许再盖 ─────────────────────────── */
    await step('回执乱序：seq2 先回（还原），seq1 后回（只停、不盖）', async () => {
      await typeText('乱序 A：先发的那句');
      await pressEnter(false);
      await waitFor('A 发出', (v) => v.calls.send === 3);
      await typeText('乱序 B：后发的那句');
      await pressEnter(false);
      await waitFor('B 发出', (v) => v.calls.send === 4);
      assert.equal((await state()).pending.send, 2, '两条回执都挂着手');
      /* 后发的先回来、且失败：框里此刻是它刚清空的样子 → 还原 B（取最后挂着的那个 = 后发的那条）*/
      await releaseLast('send', { ok: false, error: '没发出去' });
      const b = await waitFor('B 还原', (v) => v.draft === '乱序 B：后发的那句');
      assert.equal(b.lost, '', 'B 是"没人动过"那一档，不该产生可恢复项');
      /* 先发的后回来：框里已经是 B 的字，绝不许盖掉它 */
      await release('send', { ok: false, error: '没发出去' });
      await delay(80);
      const s = await waitFor('A 回执落地', (v) => Boolean(v.lost));
      assert.equal(s.draft, '乱序 B：后发的那句', '早发的失败不许盖掉晚发的还原结果：' + JSON.stringify(s.draft));
      assert.match(s.lost, /没发出去的那份还留着/, 'A 的那一份停成可恢复项：' + s.lost);
      assert.equal(s.pending.send, 0, '两条都兑现了');
      /* 收摊：把 A 的旧稿接回来看看也在 */
      assert.equal(await takeLost('is-submit-lost'), true);
      const merged = await state();
      assert.equal(merged.draft, '乱序 B：后发的那句\n\n乱序 A：先发的那句', '接回后两份都在：' + JSON.stringify(merged.draft));
      return { kept: s.draft, merged: merged.draft };
    });

    /* ── 6. 成功路径：不产生可恢复项、不多一句提示 ─────────────────────── */
    await step('成功回执 → 无可恢复项、无提示、框保持清空', async () => {
      const base = (await state()).calls.send;
      await typeText('这一条会成功');
      await pressEnter(false);
      await waitFor('发出', (v) => v.calls.send === base + 1);
      const mid = await state();
      assert.equal(mid.draft, '', '提交后清空');
      await release('send', { ok: true });
      await delay(120);
      const s = await state();
      assert.equal(s.draft, '', '成功后框保持清空');
      assert.equal(s.lost, '', '成功不产生可恢复项');
      assert.equal(s.err, '', '成功不多一句提示');
      return { draft: s.draft, lost: s.lost, err: s.err };
    });

    /* ── 7. Promise reject 与 {ok:false} 同一条路 ──────────────────────── */
    await step('回执 reject（IPC 断了）→ 同一条还原路', async () => {
      const base = (await state()).calls.send;
      await typeText('通道断掉的那一句');
      await pressEnter(false);
      await waitFor('发出', (v) => v.calls.send === base + 1);
      await release('send', 'reject');
      const s = await waitFor('reject 还原', (v) => v.draft === '通道断掉的那一句');
      assert.equal(s.draft, '通道断掉的那一句', 'reject 也要把字还回来');
      assert.equal(s.lost, '', '没动手 → 不产生可恢复项');
      assert.match(s.err, /没发出去（IPC 断了）/, '要说清是通道断了：' + s.err);
      assert.equal(s.errors.length, 0, 'reject 必须被兜住，不许变成未捕获拒绝：' + JSON.stringify(s.errors));
      return { draft: s.draft, err: s.err };
    });

    await step('排队失败前切换会话：原会话可以取回完整草稿', async () => {
      const switchTab = async (id) => {
        await x(`window.__fixture.setPid(${JSON.stringify(id)})`);
        await waitFor('切换到 ' + id, (v) => v.panelId === id);
      };
      for (const returnBeforeFailure of [false, true]) {
        const source = 'queue-source-' + returnBeforeFailure;
        const other = 'queue-other-' + returnBeforeFailure;
        const unsent = '排队第一行\n  缩进的第二行';
        const newer = '原会话里的新输入';

        await x('window.__fixture.setBusy(true)');
        await switchTab(source);
        await typeText(unsent);
        await drop(['queue-before-switch.png']);
        await waitFor('附件已读入', (v) => v.shots === 1);
        const base = (await state()).calls.queue;
        await pressEnter(false);
        const queued = await waitFor('排队请求发出', (v) => v.calls.queue === base + 1 && v.draft === '');
        assert.equal(queued.last.queue.pics.length, 1);
        await switchTab(other);
        await typeText('另一个会话的草稿');
        if (returnBeforeFailure) {
          await switchTab(source);
          await typeText(newer);
        }
        await release('queue', { ok: false, error: '没排上队' });
        if (!returnBeforeFailure) {
          const out = await state();
          assert.equal(out.draft, '另一个会话的草稿');
          assert.equal(out.lost, '', '其他会话不能收到这份失败稿');
          await switchTab(source);
        }
        const ready = await waitFor('原会话显示可恢复稿', (v) => Boolean(v.lost));
        assert.equal(ready.draft, returnBeforeFailure ? newer : '');
        assert.match(ready.lost, /1 张图/);
        assert.equal(await takeLost('is-submit-lost'), true);
        const composed = returnBeforeFailure ? newer + '\n\n' + unsent : unsent;
        const back = await waitFor('完整草稿接回', (v) => v.draft === composed && v.shots === 1 && !v.lost);
        assert.equal(back.calls.queue, base + 1, '取回草稿不会重发');
      }
      return { recovered: 2 };
    });

    await step('文件引用弹层打开：输入法的确认回车不提交草稿', async () => {
      await x("window.__fixture.setBusy(false); window.__fixture.setPid('ime-submit')");
      await waitFor('输入框已切换', (v) => v.panelId === 'ime-submit');
      await typeText('尚未发出的草稿');
      await x("document.querySelector('.composer .cbtn[title=引用文件]').click()");
      await waitFor('文件引用列表已打开', (v) => v.fileRows === 1);
      const before = (await state()).calls;

      await x(`(() => {
        const ta = document.querySelector('.composer textarea');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        ta.focus();
        ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        setter.call(ta, '输入法确认的中文');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        // Windows Chromium 可能先给 compositionend，再给未标记 isComposing 的确认回车。
        ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '输入法确认的中文' }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      })()`);
      const confirmed = await state();
      assert.deepEqual(confirmed.calls, before, '确认输入法候选不得发消息');
      assert.equal(confirmed.draft, '输入法确认的中文', '确认候选只把中文送进输入框');
      assert.equal(confirmed.fileRows, 1, '确认候选不会选中文件引用');

      await delay(80);
      await pressEnter(false);
      const sent = await waitFor('下一次回车按原有方式发送', (v) => v.calls.send === before.send + 1);
      assert.equal(sent.last.send.text, '输入法确认的中文');
      await release('send', { ok: true });
      return { sent: sent.calls.send - before.send };
    });

    await step('切回会话：保留本地草稿，仍接收真正的新快照', async () => {
      const switchTab = async (id) => {
        await x(`window.__fixture.setPid(${JSON.stringify(id)})`);
        await waitFor('活动会话 ' + id, (v) => v.panelId === id);
      };
      await switchTab('success-source');
      await typeText('发送第一行\n发送第二行');
      await drop(['sent-image.png']);
      await waitFor('发送前的附件就位', (v) => v.shots === 1);
      const base = (await state()).calls.send;
      await pressEnter(false);
      const submitted = await waitFor('已发出，旧草稿已清空', (v) => v.calls.send === base + 1 && v.draft === '' && v.shots === 0);
      assert.equal(submitted.last.send.pics.length, 1);

      await switchTab('success-other');
      await typeText('另一会话独立草稿');
      await drop(['other-image.png']);
      await waitFor('另一会话的附件就位', (v) => v.shots === 1);
      await switchTab('success-source');
      const empty = await state();
      assert.equal(empty.draft, '');
      assert.equal(empty.shots, 0);
      assert.equal(await x("window.__draftWrites.some((write) => write.id === 'success-other' && write.draft === '另一会话独立草稿')"), true);

      await typeText('发送后新写的草稿');
      await drop(['new-image.png']);
      await waitFor('发送后的新附件就位', (v) => v.shots === 1);
      const imageSource = await x("document.querySelector('.shot img').getAttribute('src')");
      assert.notEqual(imageSource, submitted.last.send.pics[0]);
      await release('send', { ok: true });
      const finished = await waitFor('成功回执已返回', (v) => v.pending.send === 0);
      assert.equal(finished.draft, '发送后新写的草稿');
      assert.equal(await x("document.querySelector('.shot img').getAttribute('src')"), imageSource);
      assert.equal(finished.lost, '');

      // draft-only patch 已回执，但主进程还没有随其它状态广播新草稿。
      await switchTab('success-other');
      const back = await state();
      assert.equal(back.draft, '另一会话独立草稿', '上一份主进程快照不能覆盖切回时的内存稿');
      assert.equal(back.shots, 1, '附件仍随这份草稿保存');
      await x("window.__fixture.setRemoteDraft('success-other', '另一窗口真正更新的草稿')");
      const updated = await waitFor('主进程的新草稿进入输入框', (v) => v.draft === '另一窗口真正更新的草稿');
      assert.equal(updated.shots, 1);
      return { preserved: back.shots, updated: updated.shots };
    });

    report.ok = true;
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
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, error: String(error && error.stack || error), diag }, null, 2));
    console.error(error && error.stack || String(error));
    console.error(JSON.stringify(diag, null, 2));
    process.exitCode = 1;
    if (win && !win.isDestroyed()) win.destroy();
    app.quit();
  });
}

async function main() {
  assert.ok(fs.existsSync(electron), '隔离的 Electron 运行时必须在（node scripts/ensure-electron.js）');
  /*
   * 用 stdin + resolveDir=仓库根：临时目录里没有 node_modules，从那儿解析 react 会失败
   * （test-composer-attach-gate.js 踩过这一下，这里同一个做法）。
   */
  await esbuild.build({
    stdin: { contents: renderer, resolveDir: root, sourcefile: 'submit-restore-fixture.tsx', loader: 'tsx' },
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
  console.log(JSON.stringify({ ok: true, steps: report.steps.map((s) => s.name) }, null, 2));
}

async function writeRenderer() {
  const file = path.join(box, 'renderer.tsx');
  fs.writeFileSync(file, renderer);
  return file;
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
