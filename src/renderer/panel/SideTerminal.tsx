import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api, type TermStartView } from '../core/api';
import { t } from '../core/i18n';
import { createReplayGate } from './terminalReplay';
import { emptySizeLedger, planResizeAttempt, resetSizeLedger, settleResizeReceipt, type SizeLedger } from './terminalSizeRetry';

/**
 * 右侧那一栏里的**终端页** —— 真终端，不是"文本框 + 行命令"。
 *
 * 主进程用 `node-pty` 开持久 PTY（Windows 上使用 ConPTY），界面由
 * `xterm` 渲染原始字节流。与行式管道相比，PTY 提供完整终端行为。
 *   · 没有 tty，`npm` / `git` / 编译器的彩色输出和进度条会自己降级；
 *   · `vim` / `top` / `less` 直接把画面糊掉（光标定位丢了）；
 *   · 中文经 stdin 进去会变乱码（cmd.exe 那条路实测过）。
 *
 * ── 三个必须记住的接线点 ────────────────────────────────────────────────
 *
 * 1. **会话按面板 id 记账**（不是按这个组件）：页签关掉再拉开、切到别的页再切回来，
 *    都还是同一个 pty —— `cd` 过的目录、跑着的 REPL 都还在。所以输出**不从 props 来**，
 *    而是 `term.start()` 拿一整段回放 + 订 `term.data` 增量。
 * 2. **卸载不关进程**：组件卸载（切页签）只意味着"不看它了"，不意味着"结束它"。
 *    收 pty 是页签关掉时的事（`api.term.close`，见 SideDock 的 closeTab）。
 * 3. **尺寸要报回去**：xterm 量出几列几行就得 `term.resize` 告诉 pty ——
 *    少了这一条，全屏程序会按 80×24 画，右边和下边全歪。
 */

export function SideTerminal({ panelId, cwd }: { panelId: string; cwd?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [meta, setMeta] = useState<{ shell?: string; cwd?: string; alive?: boolean; exitCode?: number; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const termRef = useRef<Terminal | null>(null);
  const restartRef = useRef<((cwd?: string) => Promise<void>) | null>(null);
  const requestRef = useRef(0);
  /** 这一页的 pty 起来了没有（起来了才往主进程写） */
  const liveRef = useRef(false);
  /**
   * **我现在盯的是哪一份会话**（主进程给的实例号）。
   *
   * 重开 = 收掉再起一个，**同一个面板 id**。旧进程的退出通知可能晚几秒才到，
   * 那时界面已经把新终端画好了 —— 不认号的话，旧通知会把新终端标成"已结束"、
   * 还禁掉输入，用户看到的就是"重开没用"。所以退出事件一律先比对 `instanceAt`。
   */
  const instRef = useRef<number>(0);

  /**
   * **尺寸那两笔账**（希望尺寸 / 飞行中的那一次）：判定全在 `panel/terminalSizeRetry.ts`
   * 里（纯逻辑，自检脚本直接跑），这里只负责把账接上 IPC。
   *
   * 从前 `syncSize` 是 `void api.term.resize(...).catch(() => {})` —— 成功失败一视同仁，
   * 失败之后界面这边也不留任何痕迹：主进程那边（旧写法）顺手把"实际尺寸"写成了新值，
   * 于是下一次同尺寸请求被去重掉、永远调不到底层 PTY（全屏程序按旧行列数画歪）。
   * 现在失败就把这对希望值挂成欠账，等**下一次观察事件**（`measure()` → `syncSize`）
   * 用同一尺寸再试一次；只有回执成功才清掉它。不新增定时轮询。
   */
  const ledgerRef = useRef<SizeLedger>(emptySizeLedger());

  /**
   * 把当前尺寸报给主进程（列/行）；没起来就什么都不做。
   *
   * 三条规矩（`planResizeAttempt` / `settleResizeReceipt` 里各一条）：
   *   · 尺寸变了 → 旧欠账作废（界面已经不想要那一对了），改记新的；
   *   · 同一份实例、同一对尺寸还在飞 → 不重复发（回执回来再决定）；
   *   · 回执成功才清欠账，且只在"还是同一份会话、账上还是这一对"时清 ——
   *     中途被重开过（`instanceAt` 变了）的那次回执不许动新终端的账。
   */
  const syncSize = () => {
    const term = termRef.current;
    if (!term || !liveRef.current) return;
    const cols = term.cols;
    const rows = term.rows;
    const inst = instRef.current;
    const request = requestRef.current;
    const plan = planResizeAttempt({ cols, rows, inst, ledger: ledgerRef.current });
    ledgerRef.current = plan.ledger;
    if (!plan.send) return;
    const finish = (ok: boolean | undefined) => {
      if (request !== requestRef.current) return;
      ledgerRef.current = settleResizeReceipt({
        ok,
        cols,
        rows,
        inst,
        currentInst: instRef.current,
        ledger: ledgerRef.current,
      });
    };
    void api.term.resize(panelId, cols, rows).then(
      (ok) => finish(ok === true),
      () => finish(undefined), // 被拒 = 没调成，走同一条分支：欠账留着
    );
  };

  useEffect(() => {
    const el = host.current;
    if (!el) return;

    /*
     * 建 xterm。主题取面板的 CSS 变量 —— 这一栏跟别处同一套配色，
     * 不在这里自己写死十六进制（用户换主题时终端不该是唯一没跟着变的那块）。
     */
    const css = getComputedStyle(el);
    const v = (name: string, fallback: string) => String(css.getPropertyValue(name) || '').trim() || fallback;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, 'Courier New', monospace",
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 5000,
      allowProposedApi: true,
      theme: {
        background: v('--panel', '#1b1d21'),
        foreground: v('--text', '#e6e8ec'),
        cursor: v('--accent-fg', '#8fb3ff'),
        selectionBackground: v('--accent-soft', 'rgba(91,140,255,0.35)'),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    termRef.current = term;

    /* 挂了 / 改尺寸就重新量一次 —— 抽屉宽度本来就是拖出来的 */
    const measure = () => {
      try {
        fit.fit();
      } catch {
        /* 容器还没尺寸时 fit 会抛，忽略即可 */
      }
      syncSize();
    };
    measure();

    const ro = new ResizeObserver(measure);
    ro.observe(el);

    /* 键盘 → pty：原样写（Enter 在 xterm 里已经是 \r，不补回车） */
    const keySub = term.onData((data) => {
      if (!liveRef.current) return;
      void api.term.write(panelId, data).catch(() => {});
    });
    /* 选中即复制 —— 终端里这是最常用的一下，逼人再去按 Ctrl+C 很别扭 */
    const selSub = term.onSelectionChange(() => {
      const s = term.getSelection();
      if (s) void navigator.clipboard?.writeText(s).catch(() => {});
    });

    /*
     * ── 订阅增量输出并重放快照 ─────────────────────────────────────
     *
     * 增量**必须先订上**、再发起 `term.start` —— 顺序反了，回执到达之前那几段输出
     * 谁也接不住。订上之后它们不直接进 xterm，而是进闸暂存；等回执（带快照 +
     * `seqAt` 截止序号）到了，闸先清屏写快照，然后只补写 `seq > seqAt` 的那几段。
     * 于是两件事同时被证伪：快照之前到达的增量不会被清屏抹掉（不丢），
     * 快照里已经有的那几段也不会被补写第二遍（不重）。
     */
    const gate = createReplayGate((s) => term.write(s));

    /* 增量：原始字节流原样过闸，一行都不许自己过滤 */
    const off = api.term.onData((p) => {
      if (p.panelId !== panelId) return;
      gate.push({ data: p.data, seq: Number(p.seq) || undefined, instanceAt: Number(p.instanceAt) || undefined });
    });

    // 先订退出，再发启动/重开。回执到前只按实例暂存退出码，尾到的旧实例不会影响新实例。
    let pendingExits: Map<number, number> | null = null;
    const offExit = api.term.onExit((event) => {
      if (event.panelId !== panelId) return;
      const instance = Number(event.instanceAt) || 0;
      const exitCode = Number(event.exitCode) || 0;
      if (pendingExits) {
        pendingExits.set(instance, exitCode);
        return;
      }
      if (instance !== instRef.current) return;
      liveRef.current = false;
      setMeta((meta) => ({ ...meta, alive: false, exitCode }));
    });

    const openSession = async (operation: 'start' | 'restart', targetCwd?: string) => {
      if (pendingExits) return;
      const exits = new Map<number, number>();
      pendingExits = exits;
      const request = ++requestRef.current;
      const previous = instRef.current;
      instRef.current = 0;
      liveRef.current = false;
      gate.reset();
      ledgerRef.current = resetSizeLedger();
      if (operation === 'start') setMeta({});
      setBusy(true);

      let reply: TermStartView;
      try {
        reply = await api.term[operation](panelId, targetCwd, term.cols, term.rows);
      } catch (error) {
        reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (request !== requestRef.current) return;
      pendingExits = null;
      setBusy(false);
      if (!reply?.ok) {
        const error = reply?.error || t('终端起不来');
        const exitCode = exits.get(previous);
        setMeta((meta) => ({ ...meta, alive: exitCode === undefined ? undefined : false, exitCode, error }));
        return;
      }

      const instance = Number(reply.instanceAt) || 0;
      const exitCode = exits.get(instance) ?? (reply.alive === false ? (reply.exitCode ?? 0) : undefined);
      instRef.current = instance;
      liveRef.current = exitCode === undefined;
      gate.settle({ text: reply.text ?? '', seqAt: reply.seqAt, instanceAt: instance });
      setMeta({ shell: reply.shell, cwd: reply.cwd, alive: liveRef.current, exitCode });
      measure();
    };
    restartRef.current = (targetCwd) => openSession('restart', targetCwd);
    void openSession('start', cwd);

    return () => {
      requestRef.current += 1;
      restartRef.current = null;
      off();
      offExit();
      ro.disconnect();
      keySub.dispose();
      selSub.dispose();
      gate.reset();
      term.dispose();
      termRef.current = null;
      instRef.current = 0;
      liveRef.current = false;
      // 只离开这个界面，进程留给关闭页签时收。
    };
    // cwd 变化不重建现有会话，下一次用户主动重开时使用新的 cwd。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId]);

  /** 点一下空白处把焦点交回终端 —— "点了不响应"是终端最常见的操作错误 */
  const refocus = () => termRef.current?.focus();

  /**
   * 顶栏那一行。
   *
   * 进程退出了就**别再说它活着**：原来这里一直只写 `shell · cwd`，
   * 而滚屏里那行「[进程已结束 · 退出码 N]」滚上去就看不见了 —— 用户看着
   * 顶栏跟活着一模一样，敲字又没反应（被主进程静默拒掉），只能说"卡住了"。
   * 现在按 `meta.alive` 分：活着照旧，结束了就把退出码写在这里（滚屏照旧能翻）。
   */
  const head = meta.alive === false
    ? `${meta.shell || t('终端')} · ${t('已结束 · 退出码 {n}', { n: meta.exitCode ?? 0 })}`
    : [meta.shell || t('终端'), meta.cwd || ''].filter(Boolean).join(' · ');

  return (
    <div className='term-page' onClick={refocus} data-alive={meta.alive === false ? 'false' : 'true'}>
      <div className='term-bar' onClick={(e) => e.stopPropagation()}>
        <span className='term-bar-path' title={head} dir='rtl'>
          {head}
        </span>
        <button className='term-restart' title={t('重开这一页（会结束当前进程）')} onClick={() => void restartRef.current?.(cwd)} disabled={busy}>
          {busy ? t('正在起…') : t('重开')}
        </button>
      </div>

      {meta.error ? <div className='term-err'>{meta.error}</div> : null}

      {/*
        已经结束了就给一句明话 + 把输入关掉的那只开关（xterm 那层没法真"禁用"，
        所以在上面盖一层不吃指针的提示条；点一下就走「重开」）。
        不弹每键一次的提示 —— 建议里点名那是噪音。
      */}
      {meta.alive === false && (
        <div className='term-dead'>
          {t('这一页的进程已经结束了（退出码 {n}）—— 滚屏还能翻，要接着用点右上「重开」。', { n: meta.exitCode ?? 0 })}
        </div>
      )}

      {/* xterm 自己管滚动与光标；这一格只负责给它地方 */}
      <div className='term-host' ref={host} />
    </div>
  );
}
