import { app, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import appIdentity from '../shared/app-identity.json';
import { appDir } from './paths';

/**
 * Windows 上「这条通知是谁发的」—— 只在通知卡片上显形的那一层身份。
 *
 * ── 这张卡片为什么写着 Electron ────────────────────────────────────────
 *
 * 窗口与任务栏显示进程身份，通知头由 AUMID 决定。若缺少 AUMID 对应的
 * DisplayName 与 IconUri 注册，Windows 会从开始菜单快捷方式推断身份。
 * 非打包 Electron 的 EnsureShortcut() 会给同一 AUMID 生成 ProductName 对应的
 * 快捷方式。直接运行 electron.exe 可能生成 Electron.lnk，通知便显示默认名称和图标。
 *
 * ── 所以这里做两件事 ───────────────────────────────────────────────────
 *
 *   1. 登记 AUMID 的 DisplayName / IconUri —— 有它，卡片头就不再需要去翻 lnk；
 *   2. 把那条**抢了同一个 AUMID** 的 `Electron.lnk` 挪走（改名成 .bak，不删：
 *      万一判断错了还能自己挪回来）。
 *
 * 只做第 1 条就能把卡片改对；第 2 条是为了让"哪个快捷方式代表这个应用"这件事
 * 不再有两份答案 —— 两条同 AUMID 的 lnk 在通知中心里会互相顶，谁是当前那条
 * 取决于注册顺序，这种不确定不该留着。
 *
 * 只碰 HKCU 与当前用户的开始菜单；拿不到权限就跳过，绝不影响启动。
 */

/** 开始菜单 Programs 目录（FOLDERID_Programs 对应用户级那一份） */
function programsDir(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
}

/** 登记给 AUMID 用的图标：优先平台 ico（toast 头像那一格认这个），退到资产里的 png */
function iconFile(): string {
  const candidates = [
    path.join(appDir(), 'assets', 'brand', 'platform', 'ensoul.ico'),
    path.join(appDir(), 'assets', 'brand', 'png', 'app-icon-256.png'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* 下一个 */
    }
  }
  return '';
}

/** 写一条 HKCU 注册表值（用 reg.exe，不引第三方依赖） */
function regAdd(key: string, name: string, value: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['add', key, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'],
      { windowsHide: true },
      (err) => resolve(!err),
    );
  });
}

/**
 * 返回目标 exe 的文件名（小写、不带路径）—— 读 lnk 用，读不出来给空串。
 *
 * 为什么不用 Electron 的 `shell.readShortcutLink` 一类的接口去判 AUMID：
 * 它能不能带回 PKEY_AppUserModel_ID 这件事跟版本有关，赌错了就会误判；
 * 而"目标是个裸 electron.exe"这一条，光看路径就够了 —— 活的判断标准不是
 * "它自报什么身份"，而是"它指向的是开发壳还是品牌壳"。
 */
function targetName(lnk: string): string {
  try {
    const detail = shell.readShortcutLink(lnk);
    return path.basename(String(detail.target || '')).toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 把抢了同一个 AUMID 的 `Electron.lnk` 挪成 `Electron.lnk.bak-<时间戳>`。
 *
 * 三条都满足才动手：文件在、目标叫 electron.exe、以及它现在确实是**影子**
 * （名字就叫 Electron.lnk —— 用户自己给别的 electron 应用建的快捷方式不会叫这个，
 * 而 Electron 自己生成的就是这个名字）。
 *
 * 不改名成 `.bak` 之外的任何形式：这个目录是用户的，留一条能自己挪回来的路径，
 * 比"删干净"重要。
 */
function retireShadowShortcut(appId: string): string {
  const lnk = path.join(programsDir(), 'Electron.lnk');
  try {
    if (!fs.existsSync(lnk)) return '';
  } catch {
    return '';
  }
  if (targetName(lnk) !== 'electron.exe') return '';
  // 只挪"挂着我们这个 AUMID"的那条 —— 万一它根本不是我们的影子，碰它不礼貌
  let aumid = '';
  try {
    aumid = String((shell.readShortcutLink(lnk) as any).appUserModelId || '');
  } catch {
    aumid = '';
  }
  if (!aumid) return ''; // 读不出身份就不动：宁可留着，也不误伤
  if (aumid.toLowerCase() !== appId.toLowerCase()) return '';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const to = `${lnk}.bak-${stamp}`;
  try {
    fs.renameSync(lnk, to);
    return to;
  } catch (e: any) {
    console.warn(`[应用身份] 挪走 ${lnk} 失败：${e?.message ?? e}`);
    return '';
  }
}

/**
 * 把 Windows 上的应用身份补齐。幂等、失败只记日志、不抛。
 *
 * 时机：`app.setAppUserModelId` 之后、开窗之前调一次。它跟"窗口建起来"没有依赖，
 * 只是两条发出去的 reg.exe —— 阻塞几毫秒，比让第一张通知卡片显错名字强。
 */
export function ensureToastIdentity(appId: string = appIdentity.appId): void {
  if (process.platform !== 'win32') return;
  const id = String(appId || '').trim();
  if (!id) return;
  const name = app.getName() || 'ensoul';
  const icon = iconFile();
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${id}`;

  void (async () => {
    // DisplayName 必须给：卡片头那行字就是它。缺了它 Windows 会去猜（猜的结果见文件头）
    const okName = await regAdd(key, 'DisplayName', name);
    let okIcon = true;
    if (icon) okIcon = await regAdd(key, 'IconUri', icon);
    const moved = retireShadowShortcut(id);
    if (!okName || !okIcon) {
      console.warn(`[应用身份] 登记 AUMID ${id} 没成功（通知卡片可能仍显示别的名字）`);
    } else {
      console.log(`[应用身份] 已登记 ${id} → ${name}${icon ? `（图标 ${icon}）` : ''}`);
    }
    if (moved) console.log(`[应用身份] 已挪走抢身份的快捷方式：${moved}`);
  })();
}
