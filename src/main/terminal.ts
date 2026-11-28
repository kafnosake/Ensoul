import { spawn } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { host as HOST } from './host';
import { t } from '../shared/i18n';

/**
 * 右栏那一页「终端」背后的**真东西** —— 一个 pty 会话，按面板 id 记账。
 *
 * ── 为什么是 pty，不是"起个 shell 读 stdout" ──────────────────────────────
 *
 * 行式管道缺少 TTY，程序可能禁用颜色、进度和交互，全屏程序的光标控制也可能失效。
 * 主进程使用 node-pty（Windows 上使用 ConPTY）保留终端行为，
 * 渲染器通过 xterm 处理转义序列并显示输出。
 *
 * ── 记账单位是**面板 id**，不是组件 ─────────────────────────────────────
 *
 * 所以"切到别的页签再切回来"还是同一个 shell：屏幕上的东西一个不丢、变量还在
 * （`cd` 过的目录也在）。收进程只发生在两处：页签关掉（`term:close`）、
 * 面板关掉 / 退出软件（见 index.ts）。
 *
 * ── 为什么 node-pty 要 try/require ─────────────────────────────────────
 *
 * 它是原生模块。装不上（换了平台 / 没 prebuild）时整个软件不该跟着起不来 ——
 * 少了终端这一页，别的 99 件事照办。所以这里懒加载，失败就把话说清楚。
 */

/** 每个会话保留的回放字节上限（重挂时整段重放给 xterm） */
const KEEP_BYTES = 400_000;

/** 一份 pty 会话 */
interface TermSession {
  key: string;
  pty: any;
  /** 原始输出尾部（含转义序列）—— 界面重挂时重放这一份，屏幕就回来了 */
  raw: string;
  /**
   * **输出序号**：每往 raw 里再写一段就 +1（从 1 起）。
   *
   * 为什么要这个号：界面重开一个**正在输出**的终端时，
   * 走的是"先订增量、后拿快照、擦屏重放"三步。增量可能在快照到达之前就落进了 xterm，
   * 随后快照一到就 `clear()` 重放 —— 那几段增量被清屏抹掉；反过来要是先重放再补写，
   * 快照那段和增量那段又会重复。
   * 有了号就能划一条线：快照回执带 `seqAt`（这份 raw 覆盖到第几号），
   * 界面只补写 `seq > seqAt` 的增量 —— 抹不掉、也重不了。
   */
  seq: number;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  /**
   * **上一次调整失败、还等着重新落到 PTY 上的希望尺寸**（null = 没有欠账）。
   *
   * 有它才说得清"界面想要的尺寸"和"PTY 实际承认的尺寸"是两回事：
   * 失败时 `cols/rows` 一个字都不写，把这对值留在这里；下一次同尺寸请求因此
   * **不会命中「相同就返回 true」的去重**，会真的再去调一次 `pty.resize`。
   * 它随会话对象一起生灭 —— 重开（close 再 start）拿到的是新会话，旧实例的欠账
   * 自然不会跟到新终端上去。
   */
  pendingCols: number | null;
  pendingRows: number | null;
  startedAt: number;
  /**
   * **这一份会话的实例号**，在主进程内按新建顺序递增。
   *
   * 为什么要一个号：`restartTerminal` 是"收掉再起一个"，**同一个面板 id**。
   * 旧进程的退出通知完全可能在重开之后才姗姗来迟（ConPTY 关得慢时会晚几秒），
   * 界面收到它就会把刚刚好好的新终端标成"已结束"，还禁掉输入 —— 用户看着是
   * "重开没用"。
   * 事件里带上号、界面拿号跟当前这一份比，不等的就整个丢掉。
   */
  instanceAt: number;
  /** 进程还活着吗；退出码在 exitCode 里 */
  alive: boolean;
  exitCode: number | null;
}

const sessions = new Map<string, TermSession>();
let nextInstanceId = 1;

/** node-pty 加载一次就缓存（失败也缓存，免得每次点都重试一遍编译） */
let ptyMod: any | null = null;
let ptyErr = '';
function ptyLib(): any | null {
  if (ptyMod || ptyErr) return ptyMod;
  try {
    // 故意用 require：ESM 静态 import 会把"没装"变成加载期就炸
    ptyMod = require('node-pty');
  } catch (e: any) {
    ptyErr = String(e?.message || e);
    console.error('[终端] node-pty 加载失败（终端这一页不可用）：', ptyErr);
    ptyMod = null;
  }
  return ptyMod;
}

const push = (s: TermSession, chunk: string) => {
  s.raw += chunk;
  if (s.raw.length > KEEP_BYTES) s.raw = s.raw.slice(s.raw.length - KEEP_BYTES);
  // 先加号再广播：广播里那个号必须是「这一段已经落进 raw 了」，跟 raw 才一一对应
  s.seq += 1;
  try {
    /*
     * `seq` / `instanceAt` 是**新增字段**，老界面不认也不影响（它只看 panelId + data）。
     * `instanceAt` 让界面能认出「这是我重开之前那一份迟到的增量」，别补进新屏幕。
     */
    HOST.broadcast('term:data', { panelId: s.key, data: chunk, seq: s.seq, instanceAt: s.instanceAt });
  } catch {
    /* 没有窗口时静默丢弃 —— 跟其它广播一个规矩 */
  }
};

/**
 * 这一档平台起哪个壳。
 *
 * Windows 上优先使用 PowerShell 7，再尝试 Windows PowerShell 5.1。
 * 查找顺序为 Program Files、PATH、System32。设置 UTF-8 输出编码，
 * 防止外部程序的非 ASCII 文本在 PTY 中显示异常。
 */
function resolveShell(): { exe: string; args: string[]; name: string } {
  if (process.platform !== 'win32') {
    const sh = process.env.SHELL || '/bin/bash';
    return { exe: sh, args: ['-i'], name: path.basename(sh) };
  }
  const candidates: string[] = [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')];
  for (const raw of String(process.env.PATH || '').split(';')) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (dir) candidates.push(path.join(dir, 'pwsh.exe'));
  }
  candidates.push(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  for (const c of candidates) {
    try {
      if (os.platform() === 'win32' && require('fs').statSync(c).isFile()) {
        const pwsh = c.toLowerCase().includes('pwsh.exe');
        return { exe: c, args: pwsh ? ['-NoLogo', '-NoProfile'] : ['-NoLogo', '-NoProfile'], name: pwsh ? 'pwsh' : 'PowerShell' };
      }
    } catch {
      /* 下一个候选 */
    }
  }
  return { exe: 'powershell.exe', args: ['-NoLogo', '-NoProfile'], name: 'PowerShell' };
}

/**
 * 收掉一棵进程树。
 *
 * 为什么要 taskkill /T：pty 底下照样会再拉 node / npm / python —— 只杀头一个，
 * 子进程会留下来继续占端口（comfyui 那边踩过同一个坑）。
 */
function killPty(s: TermSession) {
  try {
    s.pty.kill();
  } catch {
    /* 已经死了 */
  }
  const pid = s.pty?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    // pty 自己 kill 之后，被它拉起来的孙子进程未必跟着走 —— 按 pid 补一刀
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } catch {
      /* 收不掉不抛：这是"尽力收尾" */
    }
  }
}

/** 起会话（已经活着就直接返回它 + 回放） */
export function startTerminal(
  key: string,
  cwd: string,
  cols = 100,
  rows = 30,
): {
  ok: boolean;
  shell?: string;
  cwd?: string;
  text?: string;
  cols?: number;
  rows?: number;
  instanceAt?: number;
  /**
   * **快照截止序号**：`text` 这一段 raw 覆盖到第几号输出。
   *
   * 界面拿它划线：`seq > seqAt` 的增量要补写，`seq <= seqAt` 的已经在那段 raw 里了。
   * 它跟 `text` 是**同一次同步读**出来的（中间插不进任何一段输出），所以两者必然对得上。
   */
  seqAt?: number;
  alive?: boolean;
  exitCode?: number | null;
  error?: string;
} {
  const id = String(key || '');
  if (!id) return { ok: false, error: t('没有面板 id，起不了终端') };
  const live = sessions.get(id);
  if (live && live.alive) {
    return {
      ok: true,
      shell: live.shell,
      cwd: live.cwd,
      text: live.raw,
      cols: live.cols,
      rows: live.rows,
      /* 复用同一个 shell 时也要把号带回去 —— 界面靠它对齐"我现在盯的是哪一份" */
      instanceAt: live.instanceAt,
      /* 这段 raw 覆盖到第几号 —— 界面只补写比它大的增量（建议 20261125-2251） */
      seqAt: live.seq,
      alive: true,
    };
  }
  if (live) sessions.delete(id);

  const lib = ptyLib();
  if (!lib) return { ok: false, error: t('装不上 node-pty，终端这一页起不来：') + ptyErr };

  const spec = resolveShell();
  const dir = String(cwd || '').trim() || process.cwd();
  let pty: any;
  try {
    pty = lib.spawn(spec.exe, spec.args, {
      name: 'xterm-256color',
      cols: Math.max(20, Math.round(cols)),
      rows: Math.max(5, Math.round(rows)),
      cwd: dir,
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      /*
       * ==必须用 node-pty 自带的那份 conpty.dll==（`useConptyDll: true`）。
       *
       * 走系统自带 ConPTY 时，`pty.kill()` 会 fork 一个 `conpty_console_list_agent`
       * 去枚举子进程，那个 agent 在你已经退出的控制台里 `AttachConsole` 失败，
       * 直接把**主进程**打崩（实测：Electron 主进程 exit 1，报 AttachConsole failed）。
       * 这一步换成本包的 dll 之后走的是另一条 kill 分支（只 destroy 输入句柄 + 关 pipe），
       * 不再 fork 那个 agent —— 收终端不再可能拖垮整个软件。
       *
       * 不写 `encoding`：Windows 上它只会回一句「Setting encoding on Windows is not
       * supported」，而 onData 本来给的就是字符串。
       */
      useConpty: true,
      useConptyDll: true,
    });
  } catch (e: any) {
    return { ok: false, error: t('起不来终端：') + (e?.message || e) };
  }

  const s: TermSession = {
    key: id,
    pty,
    raw: '',
    seq: 0,
    cwd: dir,
    shell: spec.name,
    cols: Math.max(20, cols),
    rows: Math.max(5, rows),
    /* 新会话：没有欠账 */
    pendingCols: null,
    pendingRows: null,
    startedAt: Date.now(),
    instanceAt: nextInstanceId++,
    alive: true,
    exitCode: null,
  };
  sessions.set(id, s);

  pty.onData((d: string) => push(s, d));
  pty.onExit(({ exitCode }: { exitCode: number }) => {
    s.alive = false;
    s.exitCode = exitCode ?? 0;
    // 结束语走同一条广播：界面据此把"已结束"画在最后一行
    push(s, `\r\n\x1b[2m[进程已结束 · 退出码 ${s.exitCode}]\x1b[0m\r\n`);
    /**
     * **再单独发一条结构化的退出事件**。
     *
     * 原来只有上面那一行**终端文本**。界面上那张顶栏写着 shell 和路径，看着跟活着
     * 一模一样；输入也照旧往主进程发，只被静默拒掉（`writeTerminal` 回 ok:false，
     * 界面根本没接那个结果）—— 用户看着就是"终端卡住了"。
     *
     * 带 `instanceAt`：重开之后旧进程迟到的这条通知，界面靠它认出"这不是我现在这一份"。
     */
    try {
      HOST.broadcast('term:exit', { panelId: s.key, exitCode: s.exitCode, instanceAt: s.instanceAt });
    } catch {
      /* 没有窗口时静默丢弃 —— 跟其它广播一个规矩 */
    }
  });

  /*
   * ==不起手写任何"钉编码"的命令==。
   *
   * 试过两种写法：`try{...}catch{}` 和单纯的 `$OutputEncoding = ...`。前者会让
   * PSReadLine 以为这一行还没写完，屏幕上多出一行 `>>` 续行提示；后者在 pty 刚
   * 起来的瞬间写进去，第一行字符还没落到正确位置，屏幕同样多一截残影。
   *
   * 而这两条其实**都不必要**：pty + `TERM=xterm-256color` 下中文本来就通
   * （`echo 中文测试`、`python -c "print('中文')"` 实测都是干净的）。
   * 行式管道那条路才需要钉编码 —— 那是另一条路，别把它的补丁带进来。
   */

  return {
    ok: true,
    shell: s.shell,
    cwd: s.cwd,
    text: s.raw,
    cols: s.cols,
    rows: s.rows,
    instanceAt: s.instanceAt,
    /* 刚起来的这一份也可能已经吐了几段（提示符 / 欢迎语），照样把截止号带回去 */
    seqAt: s.seq,
    alive: s.alive,
    exitCode: s.exitCode,
  };
}

/**
 * 往 pty 写。**原样写，不补回车** —— xterm 的 onData 里 Enter 已经是 `\r`，
 * 再补一次就成了空行；Ctrl+C 这类控制键也靠这条通道过去。
 */
export function writeTerminal(key: string, data: string): { ok: boolean; error?: string } {
  const s = sessions.get(String(key || ''));
  if (!s) return { ok: false, error: t('终端没起来（先点开这一页）') };
  if (!s.alive) return { ok: false, error: t('这一页的进程已经结束了，点「重开」再起一个') };
  try {
    s.pty.write(String(data ?? ''));
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * 改尺寸：xterm 里量出几列几行，pty 也得知道 —— 不然全屏程序会画歪。
 *
 * ── 顺序是**先调 pty、成功了才认账**（缺陷修复，tk-aysff2q4）────────────────
 *
 * 从前是先把 `s.cols/s.rows` 写成新值、再去 `s.pty.resize`，catch 里只回 false。
 * 于是"调失败"这件事在会话状态里留不下任何痕迹：下一次**同样行列数**的请求
 * 会在去重那一行 `c === s.cols && r === s.rows` 提前 return true —— 底层 PTY 从来
 * 没被调成过，界面却按新宽度渲染，shell 仍按旧行列数换行（全屏程序画歪）。
 *
 * 现在三件事分开：
 *   · `s.cols/s.rows` 只表示**PTY 真的承认了的尺寸**，失败一个字都不写；
 *   · 失败的那对希望值记进 `pendingCols/pendingRows`（欠账），使同样尺寸的下一次
 *     请求不命中去重、真去再调一次；
 *   · 去重照旧存在，但只覆盖"已经成功应用过的尺寸"。
 */
export function resizeTerminal(key: string, cols: number, rows: number): boolean {
  const s = sessions.get(String(key || ''));
  if (!s || !s.alive) return false;
  const c = Math.max(20, Math.round(Number(cols) || s.cols));
  const r = Math.max(5, Math.round(Number(rows) || s.rows));
  /* 相同尺寸的去重：只对**已经成功落到 pty 上**的那一对成立 */
  if (c === s.cols && r === s.rows) {
    /* 当前尺寸就是要的那个 —— 之前的欠账不必再挂着了 */
    s.pendingCols = null;
    s.pendingRows = null;
    return true;
  }
  try {
    s.pty.resize(c, r);
  } catch (e: any) {
    /* 失败：保住上一成功尺寸（别清零、别写新值），把这对待同步尺寸记成欠账 */
    const retry = s.pendingCols === c && s.pendingRows === r;
    s.pendingCols = c;
    s.pendingRows = r;
    try {
      console.error(
        `[终端] pty 改尺寸失败（${c}×${r}${retry ? '，这是同一尺寸的重试' : ''}），` +
          `实际仍是 ${s.cols}×${s.rows}，下次同尺寸请求会再试：`,
        e?.message || e,
      );
    } catch {
      /* 日志不该影响结论 */
    }
    return false;
  }
  /* 成功之后才认账：这两个数从此代表"pty 实际的行列数" */
  s.cols = c;
  s.rows = r;
  s.pendingCols = null;
  s.pendingRows = null;
  return true;
}

/** 读一遍现有输出（切页签回来 / 重挂时用；平时走广播的增量） */
export function readTerminal(key: string): {
  ok: boolean;
  text: string;
  shell?: string;
  cwd?: string;
  alive?: boolean;
  exitCode?: number | null;
  instanceAt?: number;
  /** 同 `startTerminal` 的回执：这段 text 覆盖到第几号输出 */
  seqAt?: number;
} {
  const s = sessions.get(String(key || ''));
  if (!s) return { ok: false, text: '' };
  return {
    ok: true,
    text: s.raw,
    shell: s.shell,
    cwd: s.cwd,
    alive: s.alive,
    /* 重挂时也要知道"它已经结束了、退出码是几" —— 否则重挂回来又是一副活着的顶栏 */
    exitCode: s.exitCode,
    instanceAt: s.instanceAt,
    seqAt: s.seq,
  };
}

/** 收掉会话（页签关了 / 面板关了 / 退出软件） */
export function closeTerminal(key: string): boolean {
  const id = String(key || '');
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  killPty(s);
  return true;
}

/** 重开：收掉再起一个（新 shell、新屏幕，cwd 回到工作区根） */
export function restartTerminal(key: string, cwd: string, cols = 100, rows = 30) {
  closeTerminal(key);
  return startTerminal(key, cwd, cols, rows);
}

/** 退出前把这一批 pty 全收掉 —— 不然它们会一直挂在系统里 */
export function closeAllTerminals(): number {
  const n = sessions.size;
  for (const id of [...sessions.keys()]) closeTerminal(id);
  return n;
}

/** 此刻有几个终端活着 —— 排查用 */
export function terminalCount(): number {
  return sessions.size;
}
