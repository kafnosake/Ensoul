import { app, BrowserWindow, dialog } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { appVersion, userDataPath } from './paths';
import { t } from '../shared/i18n';

/**
 * 崩溃收口。
 *
 * 三种死法以前都是静默的：主进程抛未捕获异常（进程直接没）、渲染进程崩
 * （留一个空白窗）、窗口无响应（只能强杀）。用户看到的是"窗口不明不白消失"，
 * 手上一条线索都没有。
 *
 * 这里只做一件事：把现场落成一份文件，然后把话说清楚。不重启、不装作没事 ——
 * 第一次崩就能拿到报告，比任何兜底都值。
 */

/** 渲染层最后几十条输出，崩的时候一起带走 —— 出事前那句通常就在里面 */
const recent: string[] = [];
const MAX_RECENT = 60;

/**
 * 现在能不能把现场落盘。
 *
 * 不留痕会话开着的时候要关掉它：`recent` 那是界面最后 60 条输出，
 * 一旦里面出现过不留痕会话的内容（回答、提示、报错），写进 crash/ 就等于
 * 把“本该一个字不留”的东西抄到了盘上 —— 而且是在一次崩溃里静默发生的，
 * 用户根本不知道发生过这件事。
 *
 * 宁可不生成报告：一份报告的价值远比不上“不留痕就是不留痕”。
 * 这个开关由 index.ts 在 privacy 变化时拨（见 setPrivacyGuard）。
 */
let allowReports = true;

export function setCrashReportsAllowed(on: boolean) {
  allowReports = on !== false;
}

export function crashReportsAllowed(): boolean {
  return allowReports;
}

export function noteRecent(text: string) {
  if (!text) return;
  recent.push(text.slice(0, 400));
  if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);
}

/** 报告放这儿：跟 userData 走，不依赖工作区 —— 崩的时候工作区可能还没加载 */
function reportDir() {
  return userDataPath('crash');
}

/**
 * 同一个现场 10 分钟内只落一份（`last-crash.txt` 也一起省掉）。
 *
 * 为什么必须有：GPU 进程挂掉会自动重启，起来又挂就是一条崩溃循环 —— 实测一天写了
 * 231,127 个文件，全是同一个签名。报告的价值在于"第一次崩能看到现场"，重复的
 * 第二万份既没人看，还会把磁盘和资源管理器拖死。
 *
 * 签名只看稳定的现场特征（kind / reason / exitCode / type / 错误首句），不看栈里的
 * 地址与时间戳 —— 那是每次都会变的部分，按它去重等于没去重。
 */
const REPORT_THROTTLE_MS = 10 * 60_000;
const lastReport = new Map<string, { at: number; file: string | null }>();

function signatureOf(kind: string, detail: unknown): string {
  try {
    const d: any = detail;
    const message = detail instanceof Error ? detail.message : '';
    return `${kind}|${d?.reason ?? ''}|${d?.exitCode ?? ''}|${d?.type ?? ''}|${String(message).slice(0, 200)}`;
  } catch {
    return kind;
  }
}

function writeReport(kind: string, detail: unknown): string | null {
  // 不留痕模式下不落现场，理由见 allowReports 那段。返回 null = 调用方那句
  // “现场：xxx” 会自然省掉，不需要额外分支。
  if (!allowReports) {
    console.warn('[崩溃] 这个现场没有落盘（不留痕会话开着）');
    return null;
  }
  const sig = signatureOf(kind, detail);
  const now = Date.now();
  const prev = lastReport.get(sig);
  if (prev && now - prev.at < REPORT_THROTTLE_MS) return prev.file;
  // 先占位：万一写盘本身失败，也不该在崩溃循环里每次重试一遍
  lastReport.set(sig, { at: now, file: null });
  // 现场签名理论上很少，但别让异常情况把这张表撑大
  if (lastReport.size > 128) lastReport.clear();
  try {
    const dir = reportDir();
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date();
    const body = {
      at: at.toISOString(),
      kind,
      app: {
        version: appVersion(),
        electron: process.versions.electron,
        node: process.versions.node,
        chrome: process.versions.chrome,
      },
      platform: { os: process.platform, arch: process.arch, release: os.release() },
      error: detail instanceof Error ? { message: detail.message, stack: detail.stack } : detail,
      recent,
    };
    const file = path.join(dir, `crash-${at.toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(body, null, 2), 'utf8');
    // 再留一份不会被时间戳淹没的，回头一眼就能找到
    fs.writeFileSync(path.join(dir, 'last-crash.txt'), `${at.toISOString()}  ${kind}\n\n${JSON.stringify(body, null, 2)}\n`, 'utf8');
    lastReport.set(sig, { at: now, file });
    return file;
  } catch {
    return null;
  }
}

/** 同一个错反复抛，别糊用户一屏原生框：同类一分钟内只弹一次，且同时只留一个框 */
const ANNOUNCE_WINDOW_MS = 60_000;
const announcedAt = new Map<string, number>();
let announceOpen = false;

function canAnnounce(key: string): boolean {
  if (!app.isReady()) return false;
  const now = Date.now();
  if (now - (announcedAt.get(key) || 0) < ANNOUNCE_WINDOW_MS) return false;
  if (announceOpen) return false;
  announcedAt.set(key, now);
  announceOpen = true;
  return true;
}

function announce(key: string, title: string, detail: string) {
  if (!canAnnounce(key)) return;
  void dialog.showMessageBox({ type: 'error', title, message: title, detail, buttons: [t('知道了')] }).catch(() => {}).finally(announceDone);
}

/** 框关掉了（或弹失败了），放行下一次 */
function announceDone() {
  announceOpen = false;
}

/** 装一次，尽量早调 —— 晚一秒就有一秒的死法是静默的 */
export function installCrashGuard() {
  process.on('uncaughtException', (err) => {
    const file = writeReport('uncaught-exception', err);
    console.error('[崩溃] 主进程未捕获异常：', err);
    announce('uncaught-exception', t('主进程出错了'), `现场已经记下来了${file ? `：\n${file}` : ''}\n\n软件还活着，但状态可能不干净 —— 建议重启一次。`);
  });

  process.on('unhandledRejection', (reason) => {
    const file = writeReport('unhandled-rejection', reason);
    console.error('[崩溃] 未处理的 Promise 拒绝：', reason);
    // 这条不一定致命（很多是网络失败），记下来就行，不打扰用户
    void file;
  });

  // 界面进程崩了：窗口还在，但里面是空的 —— 至少要说一句，并且给个重载的办法
  app.on('render-process-gone', (_e, wc, details) => {
    const file = writeReport('render-process-gone', { reason: details.reason, exitCode: details.exitCode, url: wc?.getURL?.() });
    console.error('[崩溃] 渲染进程没了：', details);
    const win = wc ? BrowserWindow.fromWebContents(wc) : null;
    if (!app.isReady()) return;
    void dialog
      .showMessageBox({
        type: 'error',
        title: t('界面崩了'),
        message: t('界面进程意外退出'),
        detail: `原因：${details.reason}${file ? `\n现场：${file}` : ''}`,
        buttons: [t('重新加载界面'), t('先不管')],
        defaultId: 0,
        cancelId: 1,
      })
      .then((r) => {
        if (r.response === 0 && win && !win.isDestroyed()) win.reload();
      })
      .catch(() => {});
  });

  // GPU / 网络这些辅助进程崩了通常会自动回退，记一份就够了，不弹窗
  app.on('child-process-gone', (_e, details) => {
    writeReport('child-process-gone', details);
    console.error('[崩溃] 辅助进程没了：', details.type, details.reason);
  });
}
