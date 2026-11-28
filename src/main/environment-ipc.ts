import * as fs from 'fs';
import * as path from 'path';
import { t } from '../shared/i18n';
import { applyEnvPatch, envConfigView, ENV_DEFAULT_PYTHON_ID } from '../shared/env-config';
import { planPythonUnregister } from '../shared/env-remove';
import { writeFileAtomicSync } from './atomic-write';
import { environmentConfigFile, environmentRoot, readEnvironmentConfig } from './environments';
import type { Host } from './host';
import type { RpcIpcMain } from './rpc';

interface EnvironmentIpcOptions {
  host: Pick<Host, 'pickOpenFile'>;
  workspaceRoot(): string;
  dataDirectory(): string;
}

export function registerEnvironmentIpc(
  ipcMain: Pick<RpcIpcMain, 'handle'>,
  { host, workspaceRoot, dataDirectory }: EnvironmentIpcOptions,
): void {
  const envConfigFile = () => environmentConfigFile(dataDirectory());

  const readEnvConfig = () => {
    return readEnvironmentConfig(workspaceRoot(), dataDirectory());
  };

  ipcMain.handle('env:get', () => envConfigView(readEnvConfig()));

  /*
   * 写运行环境配置：**一次读—改—写**，只改 patch 点名的键，其余取此刻的真值。
   *
   * 为什么要这么写（踩过）：以前这里确实是「读整份 + 合并 + 写回」，但**前端**那边是
   * 「自己先 get 整份、合一个字段、再把整份旧快照 save 回来」—— 两处设置连着改时，
   * 后一次带回的镜像还是旧快照里的那个值，于是把前一次已经写盘的值改回去。
   * 现在合并真源只剩这一处（applyEnvPatch），前端只递它真正改动的键。
   *
   * 另外三条：
   *   · 写盘走 writeFileAtomicSync（临时文件 + rename）—— 半截文件永远不会被读到；
   *   · 回执带 `config`（写后**真值**），前端据此确认界面状态，不必再 GET 一次；
   *   · 写盘失败**不是异常**，照旧返回 `{ ok:false, code:'write', error }`（前端必须看它）。
   */
  const saveEnvPatch = (config: any) => {
    try {
      const file = envConfigFile();
      const plan = applyEnvPatch(readEnvConfig(), config);
      if (!plan.ok) return { ok: false, code: 'invalid', error: plan.error };
      if (plan.changed) writeFileAtomicSync(file, JSON.stringify(plan.next, null, 2));
      return { ok: true, changed: plan.changed, config: envConfigView(plan.next) };
    } catch (err: any) {
      return { ok: false, code: 'write', error: err?.message || String(err) };
    }
  };

  ipcMain.handle('env:save', (_e, config: any) => saveEnvPatch(config));

  /*
   * 显式部分更新通道：与 env:save 同一份合并逻辑，留着是为了让调用方一眼看出
   * 「我递的是一份 patch，不是一整份配置」—— 行为完全一样，**不额外接受任何键**。
   */
  ipcMain.handle('env:patch', (_e, patch: any) => saveEnvPatch(patch));

  ipcMain.handle('env:pickFile', async (event) => {
    const opts = {
      title: t('选择 Python 解释器可执行文件'),
      properties: ['openFile' as const],
      filters: process.platform === 'win32'
        ? [{ name: 'Python Executable', extensions: ['exe'] }, { name: 'All Files', extensions: ['*'] }]
        : [{ name: 'All Files', extensions: ['*'] }]
    };
    const r = await host.pickOpenFile(opts, event);
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  });

  ipcMain.handle('env:testPython', async (_e, pyPath: string) => {
    const { exec } = await import('child_process');
    const cmd = pyPath?.trim() || 'python';
    return new Promise((resolve) => {
      exec(`"${cmd}" --version`, { encoding: 'utf8', timeout: 5000 }, (err, stdout, stderr) => {
        const out = [(stdout || '').trim(), (stderr || '').trim()].filter(Boolean).join(' ');
        if (!err && out.toLowerCase().includes('python')) {
          resolve({ ok: true, version: out });
        } else {
          resolve({ ok: false, error: out || err?.message || t('测试执行失败') });
        }
      });
    });
  });

  // ------------------------------------------------------------ 解释器实体的勘察与移除
  // 为什么要有这一对：以前「删除」只把记录从 env-config.json 里摘掉，磁盘上那份解释器一个字节不动。
  // 下载来的解释器（.ensoul/env/python-<ver>，实测能到 1.2 GB / 4.5 万文件）一旦摘了记录就再没人认领 ——
  // 名单上干干净净，盘上一直占着。更要命的是别的功能会拿它起常驻进程（语音插件的 daemon 就是），
  // 那个进程抱着目录，之后谁删都是 EPERM。所以这里把「勘察」和「动手」分开：先让界面把多大、
  // 几个文件、被谁占着摆出来，人点头了才真动。

  /** 下载来的解释器都落在这个根下面。**只有落在这儿的记录才允许物理删除** —— 用户自己挑的解释器永远只摘名单。 */
  const envRootDir = () => environmentRoot(dataDirectory());

  /** 把任意拼法的路径拍平成小写、统一分隔符、去掉末尾斜杠，用来做安全比对 */
  const normPathKey = (p: string) => {
    try {
      return path.resolve(p).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
    } catch {
      return String(p || '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
    }
  };

  /** 这个路径是不是落在我管的 .ensoul/env 里（是 → 点删会真清盘；不是 → 只把它从名单里拿掉） */
  const insideEnvRoot = (dir: string) => {
    const root = normPathKey(envRootDir());
    const key = normPathKey(dir);
    return !!key && (key === root || key.startsWith(root + '/'));
  };

  /** 根自己不算（删根就是删所有解释器，不许） */
  const isEnvRootItself = (dir: string) => normPathKey(dir) === normPathKey(envRootDir());

  /**
   * 名单上的解释器到底"认领"了环境根下的哪些目录 —— 沿途**每一层祖先目录都算被认领**。
   *
   * 为什么不能只拿登记路径的 dirname 去比：插件用的是 api.environments.directory(name)，
   * 真实布局是 env/<名字>/<平台-架构>/Scripts/python.exe —— 登记目录在第 3 层，
   * 而扫描只遍历 env 下的第 1 层子目录，两边永远不相等，插件环境就被误判成"没人认领的残留"。
   * 用户一旦点了清理，正在用的环境（几 GB、几万个文件）会被真删，插件的常驻进程还把文件抱着，
   * 结果就是删一半留一半、环境报废。所以改成"归属判定"：登记路径往上爬到 env 根，沿途每层都算已认领。
   */
  const claimedEnvDirs = (list: any[]): Set<string> => {
    const root = normPathKey(envRootDir());
    const claimed = new Set<string>();
    for (const item of Array.isArray(list) ? list : []) {
      const exe = String(item?.path || '').trim();
      if (!looksLikeInterpreterExe(exe)) continue;
      let dir = path.dirname(path.resolve(exe));
      for (let depth = 0; depth < 16; depth += 1) {
        const key = normPathKey(dir);
        if (!key || key === root || !key.startsWith(root + '/')) break;
        claimed.add(key);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return claimed;
  };

  /** 只认解释器可执行文件本身；别拿一个 system32 下的怪东西去查「谁在用它」 */
  const looksLikeInterpreterExe = (p: string) => /^python(w)?(\.exe)?$/i.test(path.basename(p || ''));

  /** 递归量一个目录：几个文件、多少字节。量不动就如实标 partial，不编数。 */
  const measureDir = (dir: string): { files: number; bytes: number; partial: boolean } => {
    let files = 0;
    let bytes = 0;
    let partial = false;
    const walk = (d: string, depth: number) => {
      if (depth > 12) { partial = true; return; }
      let entries: any[] = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { partial = true; return; }
      for (const e of entries) {
        const full = path.join(d, e.name);
        try {
          if (e.isDirectory()) walk(full, depth + 1);
          else if (e.isFile()) { files += 1; bytes += fs.statSync(full).size; }
        } catch { partial = true; }
      }
    };
    if (fs.existsSync(dir)) walk(dir, 0); else partial = true;
    return { files, bytes, partial };
  };

  /**
   * 查有哪些活着的进程正在用这个可执行文件。
   * 命令是**固定字符串**（不含任何插值），所以引号怎么拼都写死在这儿；跑不动就返回空数组 ——
   * 宁可不报，也不能把用户引去杀错进程。
   */
  const findUsingProcesses = async (exePath: string): Promise<Array<{ pid: number; path: string; memMB: number }>> => {
    try {
      const { exec } = await import('child_process');
      const cmd = String.raw`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name LIKE 'python%'\" | Select-Object ProcessId,ExecutablePath,WorkingSetSize | ConvertTo-Json -Compress"`;
      const stdout = await new Promise<string>((res) => {
        exec(cmd, { encoding: 'utf8', timeout: 8000 }, (_err: any, so: string) => res(so || ''));
      });
      const raw = JSON.parse((stdout || '').trim() || '[]');
      const arr = Array.isArray(raw) ? raw : [raw];
      const target = normPathKey(exePath);
      return arr
        .filter((it: any) => it && it.ExecutablePath && normPathKey(it.ExecutablePath) === target)
        .map((it: any) => ({
          pid: Number(it.ProcessId) || 0,
          path: String(it.ExecutablePath),
          memMB: Math.round((Number(it.WorkingSetSize) || 0) / 1048576),
        }));
    } catch {
      return [];
    }
  };

  /**
   * 查有哪些活着的进程正跑在这个目录**里面**（做成插件环境那种常驻 python 会落在这）。
   * 跟 findUsingProcesses 的区别：那个按可执行文件精确比对，这个按目录前缀归属。
   * 用途只有一个 —— 删环境之前先把抱着它的进程收掉，否则 Windows 上必定删不干净。
   * 查不动就返回空数组：宁可不报，也不把用户引去杀错进程。
   */
  const findUsingProcessesUnder = async (dir: string): Promise<Array<{ pid: number; path: string; memMB: number }>> => {
    try {
      const { exec } = await import('child_process');
      const cmd = String.raw`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name LIKE 'python%'\" | Select-Object ProcessId,ExecutablePath,WorkingSetSize | ConvertTo-Json -Compress"`;
      const stdout = await new Promise<string>((res) => {
        exec(cmd, { encoding: 'utf8', timeout: 8000 }, (_err: any, so: string) => res(so || ''));
      });
      const raw = JSON.parse((stdout || '').trim() || '[]');
      const arr = Array.isArray(raw) ? raw : [raw];
      const prefix = normPathKey(dir);
      return arr
        .filter((it: any) => it && it.ExecutablePath && normPathKey(it.ExecutablePath).startsWith(prefix + '/'))
        .map((it: any) => ({
          pid: Number(it.ProcessId) || 0,
          path: String(it.ExecutablePath),
          memMB: Math.round((Number(it.WorkingSetSize) || 0) / 1048576),
        }));
    } catch {
      return [];
    }
  };

  /** 递归清一个目录；返回**还删不掉**的残留路径（Windows 上被进程占着的 .pyd 会卡在这） */
  const purgeDir = (dir: string, limit = 6): string[] => {
    const left: string[] = [];
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch { /* 下面逐条再扫一遍 */ }
    const collect = (d: string, depth: number) => {
      if (left.length >= limit || depth > 12) return;
      let entries: any[] = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (left.length >= limit) return;
        const full = path.join(d, e.name);
        if (e.isDirectory()) collect(full, depth + 1);
        else { try { fs.unlinkSync(full); } catch { left.push(full); } }
      }
      try { fs.rmdirSync(d); } catch { if (left.length < limit) left.push(d); }
    };
    if (fs.existsSync(dir)) collect(dir, 0);
    return left;
  };

  /**
   * 勘察一条解释器记录：磁盘上对应什么、多大、能不能真删、现在谁抱着它。**只读**，不动任何东西。
   * 界面上那个确认框就是拿它的结论写的。
   */
  ipcMain.handle('env:inspectPython', async (_e, record: { id?: string; path?: string; name?: string }) => {
    const cfg = readEnvConfig();
    const list: any[] = Array.isArray(cfg.pythons) ? cfg.pythons : [];
    const rec: any = (record && record.id ? list.find((x: any) => x.id === record.id) : null) || record || {};
    const recPath = String(rec.path || '').trim();
    if (!recPath) return { ok: false, error: t('这条记录里没有解释器路径') };

    const isExe = looksLikeInterpreterExe(recPath);
    const dir = isExe ? path.dirname(path.resolve(recPath)) : '';
    const canDelete = !!dir && insideEnvRoot(dir) && !isEnvRootItself(dir) && fs.existsSync(dir);
    const size = canDelete ? measureDir(dir) : { files: 0, bytes: 0, partial: false };
    const inUse = isExe ? await findUsingProcesses(path.resolve(recPath)) : [];

    const references: string[] = [];
    if (inUse.length > 0) references.push(t('有进程正拿它跑着'));
    if (cfg.activePythonId && rec.id && cfg.activePythonId === rec.id) references.push(t('它当前是激活解释器'));

    return {
      ok: true,
      id: rec.id || '',
      name: rec.name || '',
      path: recPath,
      dir,
      dirExists: !!dir && fs.existsSync(dir),
      fileCount: size.files,
      bytes: size.bytes,
      partial: size.partial,
      canDelete,
      inUse,
      references,
    };
  });

  /**
   * 真删一条解释器记录：先收掉抱着它的进程，再递归清目录，最后摘登记。
   * 安全闸写死在 insideEnvRoot 那一条上 —— 用户自己挑的解释器不会被这个 handler 碰到盘。
   */
  ipcMain.handle('env:removePython', async (_e, record: { id?: string; path?: string }) => {
    const file = envConfigFile();
    const cfg = readEnvConfig();
    const list: any[] = Array.isArray(cfg.pythons) ? cfg.pythons : [];
    const id = record?.id || '';
    const rec: any = list.find((x: any) => x.id === id) || null;
    const recPath = String(rec?.path || record?.path || '').trim();
    const isExe = looksLikeInterpreterExe(recPath);
    const dir = isExe ? path.dirname(path.resolve(recPath)) : '';
    const killed: number[] = [];
    let inUse: Array<{ pid: number; path: string; memMB: number }> = [];
    let disk: { mode: 'deleted' | 'refused' | 'external' | 'missing'; bytes: number; files: number; leftovers?: string[] } =
      { mode: 'missing', bytes: 0, files: 0 };

    if (!recPath) {
      disk = { mode: 'missing', bytes: 0, files: 0 };
    } else if (!isExe || !insideEnvRoot(dir) || isEnvRootItself(dir)) {
      disk = { mode: 'external', bytes: 0, files: 0 }; // 自己挑的解释器：只摘名单，一个字节都不动
    } else if (!fs.existsSync(dir)) {
      disk = { mode: 'missing', bytes: 0, files: 0 };
    } else {
      inUse = await findUsingProcesses(path.resolve(recPath));
      const size = measureDir(dir);
      // 抱着它的进程必须收掉：不收掉目录永远删不干净，而且它还在这儿等着跑
      for (const proc of inUse) {
        if (!proc.pid) continue;
        try {
          const { exec } = await import('child_process');
          await new Promise<void>((res) => {
            exec(`taskkill /PID ${proc.pid} /T /F`, { windowsHide: true }, () => res());
          });
          killed.push(proc.pid);
        } catch { /* 杀不掉也照删，删不动会如实报残留 */ }
      }
      if (killed.length) await new Promise((r) => setTimeout(r, 500)); // 给 Windows 一点时间松开文件句柄
      const leftovers = purgeDir(dir);
      if (fs.existsSync(dir)) disk = { mode: 'refused', bytes: 0, files: 0, leftovers };
      else disk = { mode: 'deleted', bytes: size.bytes, files: size.files };
    }

    /*
     * 摘登记：列表里那条拿掉，激活项落到剩下第一条。
     *
     * 合并规则**和 env:unregisterPython 走同一份纯函数**（shared/env-remove）—— 两条通道
     * 各写一套，就会出现"同一次删除、两种激活项"。
     *
     * 另外**盘和名单是两件事**，账必须分开记。从前这里只有一句 `catch { wrote = false }`，
     * 而 ok 照旧是 true、界面只看 ok 与 disk —— 于是「目录已经删了、名单没写进去」这个
     * 半成功被当成全成功报了：用户重开设置，解释器还在名单里（甚至还是激活项），
     * 不知道为什么还能选到一个已经删干净的东西。现在三件事一起改：
     *   · 写盘失败带**独立原因**（writeError），不跟磁盘现状混在一个字段里；
     *   · 没写成时 remaining / activePythonId 回**磁盘此刻的真值**（拿那份没落地的心思
     *     报数，界面会先画一屏假状态，重开才对上）；
     *   · 写盘走 writeFileAtomicSync（临时文件 + rename），与 env:patch 同一条车道。
     */
    const plan = planPythonUnregister(cfg, id);
    let wrote = true;
    let writeError = '';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (plan.ok && plan.changed) writeFileAtomicSync(file, JSON.stringify(plan.next, null, 2));
      else if (!plan.ok) throw new Error(plan.error);
    } catch (err: any) {
      wrote = false;
      writeError = err?.message || String(err);
    }

    // wrote:false 时这两格回**磁盘此刻的真值**（重开的设置页才是唯一判据）
    const intendedList = plan.ok && plan.changed ? (plan.next.pythons || []) : list;
    const intendedActive = plan.ok && plan.changed ? (plan.next.activePythonId || ENV_DEFAULT_PYTHON_ID) : (cfg.activePythonId || ENV_DEFAULT_PYTHON_ID);
    const nowActive = wrote ? intendedActive : (cfg.activePythonId || ENV_DEFAULT_PYTHON_ID);
    const nowRemaining = wrote ? intendedList.length : list.length;

    return { ok: true, id, killed, disk, wrote, writeError, remaining: nowRemaining, activePythonId: nowActive };
  });

  /**
   * **只摘登记**：把一条解释器从名单里拿掉，激活项自行回落。
   *
   * 分工写死在这里，谁改都要守住：**绝不碰磁盘文件、绝不杀进程、绝不 purgeDir**
   * —— 这个 handler 的全部本事就是改那份 json。
   *
   * 为什么要有它：env:removePython 是「清盘 + 摘登记」两件事，写配置失败（wrote:false）
   * 时用户需要一个只重试后一半的入口。让整条 removePython 再跑一遍会把盘再删一次 ——
   * 而这期间目录可能已经被用户重新装回去了，第二次删就是删别人的东西。
   *
   * 回执形状与 env:patch 一致（{ok:true,changed,config} / {ok:false,code,error}），
   * 前端复用同一套判读（envPersist 的 readEnvSaveReceipt），不另造口径。
   */
  ipcMain.handle('env:unregisterPython', (_e, record: { id?: string }) => {
    const id = String(record?.id || '').trim();
    if (!id) return { ok: false, code: 'invalid', error: t('这一条没有 id，没法只摘名单') };
    try {
      const file = envConfigFile();
      const plan = planPythonUnregister(readEnvConfig(), id);
      if (!plan.ok) return { ok: false, code: 'invalid', error: plan.error };
      // 名单里本来就没有这一条：一个字都不写（激活项也不顺手改）
      if (!plan.changed) return { ok: true, changed: false, config: envConfigView(plan.next) };
      writeFileAtomicSync(file, JSON.stringify(plan.next, null, 2));
      return { ok: true, changed: true, config: envConfigView(plan.next) };
    } catch (err: any) {
      return { ok: false, code: 'write', error: err?.message || String(err) };
    }
  });

  /** 孤儿解释器：.ensoul/env 里躺着、名单上已经没有的目录。**只列不删**。 */
  ipcMain.handle('env:listOrphans', () => {
    const cfg = readEnvConfig();
    const list: any[] = Array.isArray(cfg.pythons) ? cfg.pythons : [];
    // 认领判定走「归属」而不是「相等」：插件环境的登记目录埋在 env/<名字>/<平台-架构>/Scripts 下，
    // 拿它跟 env 的第 1 层子目录比相等永远不成立，会被误报成残留。详见 claimedEnvDirs 的注释。
    const claimed = claimedEnvDirs(list);
    const root = envRootDir();
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { return []; }
    return names
      .map((name) => ({ name, dir: path.join(root, name) }))
      .filter((it) => {
        try { return fs.statSync(it.dir).isDirectory(); } catch { return false; }
      })
      .filter((it) => !claimed.has(normPathKey(it.dir)))
      .map((it) => {
        const size = measureDir(it.dir);
        return { name: it.name, dir: it.dir, bytes: size.bytes, files: size.files };
      });
  });

  /**
   * 清一个孤儿目录（同样只认 .ensoul/env 底下的东西）。
   *
   * 动手前的两道闸，都是被真事故逼出来的：
   * ① **名单上还有人认领的目录一律拒绝** —— 判定走 claimedEnvDirs 的归属逻辑。
   *    以前只比「目录相等」，插件环境 env/<名字>/<平台-架构>/ 必被误判成残留；
   *    界面一点「清理」就真删几 GB 的活环境，而且删除走的还是 force 直删。
   *    这里再判一次，是界面之外的最后一道闸：即便列错了、或者有人直接调这条 IPC，也删不掉活环境。
   * ② **还抱着目录的进程先收掉**，删完复检，删不干净的如实回执给界面。
   *    插件环境常有常驻 python（语音 daemon 那类）抱着 torch 的 .dll/.pyd，
   *    不一并杀掉就是「删一半留一半」，包管理器的记录全乱。
   */
  ipcMain.handle('env:removeOrphan', async (_e, dirIn: string) => {
    const dir = String(dirIn || '').trim();
    if (!dir || !insideEnvRoot(dir) || isEnvRootItself(dir)) return { ok: false, error: t('这个目录不在受管的解释器根目录里，拒绝删除') };
    const live = readEnvConfig();
    const liveList: any[] = Array.isArray(live.pythons) ? live.pythons : [];
    if (claimedEnvDirs(liveList).has(normPathKey(dir))) {
      return { ok: false, error: t('这个目录还被名单上的解释器用着，拒绝删除。要清它请先在上面把那条解释器删掉。'), bytes: 0, files: 0, leftovers: [] as string[] };
    }
    if (!fs.existsSync(dir)) return { ok: true, bytes: 0, files: 0, leftovers: [] as string[] };
    const size = measureDir(dir);
    // 抱着这个目录的 python 进程（插件自己起的常驻解释器）不收掉，目录永远删不干净
    const inUse = await findUsingProcessesUnder(dir);
    for (const proc of inUse) {
      if (!proc.pid) continue;
      try {
        const { exec } = await import('child_process');
        await new Promise<void>((res) => {
          exec(`taskkill /PID ${proc.pid} /T /F`, { windowsHide: true }, () => res());
        });
      } catch { /* 杀不掉也照删，删不动会如实报残留 */ }
    }
    if (inUse.length) await new Promise((r) => setTimeout(r, 500)); // 给 Windows 一点时间松开文件句柄
    const leftovers = purgeDir(dir);
    return { ok: true, bytes: size.bytes, files: size.files, leftovers, killed: inUse.map((p) => p.pid) };
  });

  ipcMain.handle('env:detect', async () => {
    const { exec } = await import('child_process');
    const cfg = readEnvConfig();
    const pythons: Array<{ id: string; name: string; path: string; version?: string; available?: boolean }> =
      Array.isArray(cfg.pythons) && cfg.pythons.length > 0
        ? [...cfg.pythons]
        : [];

    const execP = (cmd: string, timeout = 5000): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
      return new Promise((resolve) => {
        exec(cmd, { encoding: 'utf8', timeout }, (err, stdout, stderr) => {
          if (err) resolve({ ok: false, stdout: (stdout || '').trim(), stderr: (stderr || err.message).trim() });
          else resolve({ ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
        });
      });
    };

    // 扫描本机的候选 Python 路径
    let systemCandidates: string[] = [];
    if (process.platform === 'win32') {
      const whereRes = await execP('where python', 3000);
      if (whereRes.ok && whereRes.stdout) {
        systemCandidates = whereRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      }
    } else {
      const whichRes = await execP('which -a python3 python', 3000);
      if (whichRes.ok && whichRes.stdout) {
        systemCandidates = whichRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      }
    }
    systemCandidates = Array.from(new Set(systemCandidates));

    // 如果还没有配置任何 python，默认注入系统默认 'python'
    if (pythons.length === 0) {
      pythons.push({
        id: 'py-default',
        name: t('系统默认 Python (PATH)'),
        path: 'python',
        available: true,
      });
    }

    // 探测列表里每个 python 的状态
    for (const py of pythons) {
      const testRes = await execP(`"${py.path}" --version`);
      if (testRes.ok && testRes.stdout.toLowerCase().includes('python')) {
        py.version = testRes.stdout;
        py.available = true;
      } else {
        py.version = t('不可用或未找到');
        py.available = false;
      }
    }

    const activeId = cfg.activePythonId || pythons[0]?.id || 'py-default';
    const activeEntry = pythons.find(p => p.id === activeId) || pythons[0];
    const activeCmd = activeEntry?.path || 'python';

    return {
      nodeVersion: process.version,
      mirror: cfg.mirror || 'tsinghua',
      customPypi: cfg.customPypi || '',
      customNpm: cfg.customNpm || '',
      activePythonId: activeEntry?.id || 'py-default',
      activePythonPath: activeCmd,
      activePythonVersion: activeEntry?.version || '',
      pythons,
      systemCandidates,
      python: {
        configured: activeCmd,
        activePath: activeCmd,
        version: activeEntry?.version || '',
        available: !!activeEntry?.available,
      },
    };
  });
}
