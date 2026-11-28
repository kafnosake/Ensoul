import * as fs from 'fs';
import { isUtf8 } from 'node:buffer';
import * as path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import { createHash, randomUUID } from 'crypto';
import { t } from '../shared/i18n';
import { firstLineEnding, type FileVersion, type FileWriteOptions, type FileWriteOutcome, type FileWriteReason, type VersionedRead } from '../shared/file-version';
import { FileConflict, fileWrites } from './file-writes';
import type { FileListOptions, PurgeReport } from '../shared/types';
import type { JsonSnapshot } from '../shared/json-snapshot';
import { isRuntimePath, logicalRuntimePath, projectDataPath, runtimePath } from './storage';

/**
 * 工作区文件访问 —— 让"文件"面板和"文本"面板有真东西可看。
 *
 * **没有默认工作区**：启动时是空的，得由人在左上角挑一个目录；挑过之后写在
 * workspace.json 里，下次自己回来。没有"替你猜一个"的兜底 —— 猜出来的目录
 * 十有八九不存在，还会让文件面板指着一个莫名其妙的地方。
 * （环境变量 ENSOUL_WORKSPACE 是显式指定，不是默认值。）
 * 所有路径都被夹在这个根里面：越界的请求直接拒绝，面板改不了外面的东西。
 */

const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', '.next']);

/** 根目录是可变的工作区 —— 左上角切了立刻生效。空串 = 还没选 */
let ROOT = process.env.ENSOUL_WORKSPACE ? path.resolve(process.env.ENSOUL_WORKSPACE) : '';

/**
 * 完全权限：关掉"路径必须落在工作区里"这条限制。
 *
 * **按会话算**：一个会话开不开，只看它自己 —— 以前这是整个工作区一个开关，
 * 在任何一块面板的输入框上点一下，别的会话也一起变成了完全权限。
 *
 * 默认以工作区为边界并拒绝越界；启用后，当前会话的文件工具可访问工作区外的路径。
 *
 * 真源在 store（workspace.json 的 panelFullAccess），这里只负责问它一句。
 */
let unconfinedOf: (panelId: string) => boolean = () => false;

/**
 * **创造模式**的第二道边界：这份软件自己的源码树。
 *
 * 为什么单开一个口径，而不是让创造模式直接开完全权限：完全权限是把"路径必须落在工作区"
 * 整条限制拆掉（任意路径都行）；而创造模式要的是一个**明确的**第二落点 —— 这份软件的
 * 源码树。两者的代价差着一个数量级，能只放开一个目录，就不该放开整台机器。
 *
 * 两个来源都由 index.ts 接：
 *   · selfRootOf —— 这份软件从哪份 checkout 跑起来的（空串 = 打包版，没有源码树可改）；
 *   · creativeOf —— 这个会话此刻是不是创造模式（真源是面板上的 Panel.mode）。
 */
let selfRootOf: () => string = () => '';
let creativeOf: (panelId: string) => boolean = () => false;

export function setSelfRootSource(fn: () => string) {
  selfRootOf = fn;
}

export function setCreativeSource(fn: (panelId: string) => boolean) {
  creativeOf = fn;
}

/** 创造模式下放行的那棵源码树（空串 = 这份软件不是从源码树跑的，那就没有第二落点） */
export function selfRoot(): string {
  try {
    return selfRootOf() || '';
  } catch {
    return '';
  }
}

/**
 * 此刻这个会话是不是"创造模式" —— 工作面是 ensoul 自己，不是工作区。
 * 跟 isUnconfined 同一个路子：靠 AsyncLocalStorage 认人，**界面自己发起的读写**没有会话上下文，一律不算。
 */
export function isCreative(): boolean {
  const me = whoAmI.getStore();
  if (!me || !me.panelId) return false;
  return creativeOf(me.panelId);
}

export function setUnconfinedSource(fn: (panelId: string) => boolean) {
  unconfinedOf = fn;
}

/**
 * 这一手读写此刻是在替哪个会话干活。
 *
 * 为什么用 AsyncLocalStorage 而不是到处传 panelId：读写的落点散在
 * readText / writeText / listDir 里，还有 applyEdit、spill 那些转手调它们的地方 ——
 * 每个签名都塞一个面板 id，等于把"哪个会话"缝进整条链路。
 * 在工具执行的入口包一次，底下全都看得到。
 */
const whoAmI = new AsyncLocalStorage<{ panelId: string; signal?: AbortSignal }>();

/** 工具执行的入口包一层 */
export function runAsPanel<T>(panelId: string, fn: () => T, signal?: AbortSignal): T {
  const effectiveSignal = signal ?? whoAmI.getStore()?.signal;
  return panelId || effectiveSignal ? whoAmI.run({ panelId, signal: effectiveSignal }, fn) : fn();
}

export function currentPanelSignal(): AbortSignal | undefined {
  return whoAmI.getStore()?.signal;
}

export function assertPanelActive(): void {
  currentPanelSignal()?.throwIfAborted();
}

/** 此刻这个会话开没开完全权限。**界面自己发起的读写**（文件树、编辑器）没有会话上下文，一律按工作区算 */
export function isUnconfined(): boolean {
  const me = whoAmI.getStore();
  if (!me || !me.panelId) return false;
  return unconfinedOf(me.panelId);
}

/** 手动切换项目只接受当前存在的目录。保留相对路径和 Windows UNC 的原有解析。 */
export function requireWorkspaceDirectory(dir: string): string {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error(t('请输入工作区目录。'));
  const abs = path.resolve(dir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(t('找不到工作区目录：{path}', { path: abs }));
    if (code === 'ENOTDIR') throw new Error(t('工作区路径不是目录：{path}', { path: abs }));
    throw new Error(t('无法访问工作区目录：{path}', { path: abs }));
  }
  if (!stat.isDirectory()) throw new Error(t('工作区路径不是目录：{path}', { path: abs }));
  return abs;
}

export function setWorkspaceRoot(dir: string, opts: { trust?: boolean; requireDirectory?: boolean } = {}) {
  if (opts.requireDirectory) {
    ROOT = requireWorkspaceDirectory(dir);
    return ROOT;
  }
  if (!dir) return ROOT; // 空的不算"换工作区"，更不能把已经有的那个顶掉
  const abs = path.resolve(dir);
  let err: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      if (fs.statSync(abs).isDirectory()) {
        ROOT = abs;
        return ROOT;
      }
      console.error('[工作区] 那不是个目录，保持原样：', abs);
      return ROOT;
    } catch (e) {
      // Windows：杀毒/索引器会短暂锁住目录，网络盘也可能还没就绪 —— 再问一次
      err = e;
    }
  }
  if (opts.trust) {
    // 启动时恢复已配置的根目录，允许磁盘暂时不可访问。手动打开项目走 requireDirectory。
    console.warn('[工作区] stat 问不出来，按传进来的目录直接用：', abs, err);
    ROOT = abs;
  } else {
    // 静默失败就是"分裂状态"的来源，至少得留下可查的线索
    console.error('[工作区] 目录打不开，保持原样：', abs, err);
  }
  return ROOT;
}

export function workspaceRoot(): string {
  return ROOT;
}

/**
 * 面板私有空间：`.ensoul/panels/<面板 id>/`。
 *
 * 为什么按面板分开：这里放的是**这个面板自己跑出来的临时产物**（见 agent.ts 的 spill ——
 * 一次构建几万字的输出落在里面）。混在一个平铺目录里，等于任何面板都能
 * `list_dir .ensoul/spill` 读到别的面板跑过什么命令、输出长什么样。
 * 面板之间默认互不相干，要连就走显式的通道，而不是"文件恰好放在一起"。
 */
export function panelSpaceDir(panelId: string): string {
  const id = String(panelId || "").replace(/[^\w.-]+/g, "_");
  // 只留字符，不留分隔符 —— 但 '.' 和 '..' 必须单独挡：
  // path.join('.ensoul', 'panels', '..') 正好是 .ensoul 本身。
  if (!id || id === "." || id === "..") return "";
  return path.join('.ensoul', 'panels', id);
}

/**
 * 面板**真删**时把它私有的临时产物一起收掉。
 *
 * 只在"记录真的没了"（收纳区删条目 / 彻底忘掉最近关闭）时才调：关面板不是删 ——
 * closePanel 是"放回它的家"，stowPanel 也不消费条目，那些时候这里一个字都不动。
 * 收不掉也不抛：清理失败绝不能把"删面板"变成删不掉。
 */
export function dropPanelSpace(panelId: string, report?: PurgeReport): void {
  const rel = panelSpaceDir(panelId);
  if (!rel) return;
  let abs = rel;
  try {
    const base = runtimePath('.ensoul/panels', ROOT);
    abs = runtimePath(rel, ROOT);
    // 下面一个是递归删：落点但凡不是 panels 底下的那一层，宁可什么都不删，
    // 也不能像 ".." 那样把整个 .ensoul（state、backups 全在里面）端掉。
    if (!abs.startsWith(base + path.sep)) return;
    fs.rmSync(abs, { recursive: true });
    report?.removed.push(abs);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return;
    report?.failed.push(abs);
    console.error('[面板空间] 清理失败（不影响面板本身）：', e?.message ?? e);
  }
}

export function safePath(rel: string): string {
  if (isRuntimePath(rel)) return runtimePath(rel, ROOT);
  if (isUnconfined()) return path.resolve(ROOT, rel || '.');
  // 创造模式：边界从"工作区"扩成"工作区 + 这份软件自己的源码树"。
  //
  // 为什么不干脆等于完全权限：完全权限是拆掉整条限制（任意路径），代价大一个数量级。
  // 创造模式要的只是一个**明确的**第二落点 —— 源码树。能只放开一棵树，就不该放开整台机器。
  // 绝对路径按它字面解析；相对路径照旧按工作区（免得 "src/main/x.ts" 突然指向别处）。
  if (isCreative()) {
    const raw = String(rel || '.');
    // 绝对路径按字面解析；相对路径照旧落在工作区里（跟非创造模式一致）
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(ROOT, raw);
    const same = (dir: string) => {
      if (!dir) return false;
      const a = process.platform === 'win32' ? abs.toLowerCase() : abs;
      const b = process.platform === 'win32' ? dir.toLowerCase() : dir;
      return a === b || a.startsWith(b + path.sep);
    };
    if (same(ROOT) || same(selfRoot())) return abs;
    throw new Error(
      `越出创造模式的边界：${rel}（创造模式能改的是工作区，以及这份软件自己的源码树 ${
        selfRoot() || '（这份不是从源码树跑的，没有第二落点）'
      }；要更宽就在设置 → 通用设置 里打开"完全权限"）`,
    );
  }
  if (!ROOT) throw new Error(t('还没选工作区：点左上角「选工作区」挑一个目录'));
  const abs = path.resolve(ROOT, rel || '.');
  const checked = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const boundary = process.platform === 'win32' ? ROOT.toLowerCase() : ROOT;
  if (checked !== boundary && !checked.startsWith(boundary + path.sep)) {
    throw new Error(`越出工作区：${rel}（要跨出去，就在设置 → 通用 里打开"完全权限"）`);
  }
  return abs;
}

const safe = safePath;

export interface DirEntry {
  name: string;
  dir: boolean;
  path: string;
  size: number;
}

/** 同步与异步目录列表使用相同的中文排序，第一次列目录时才创建比较器。 */
let nameCollator: Intl.Collator | undefined;
const byDirThenName = (a: DirEntry, b: DirEntry) =>
  Number(b.dir) - Number(a.dir) || (nameCollator ??= new Intl.Collator('zh')).compare(a.name, b.name);

/**
 * stat 的并发上限：不无界 Promise.all（几千个文件同时开 stat 会挤爆 libuv 的线程池，
 * 反而比串行更慢），也不逐个 await 串行（那就是把同步阻塞换成同步阻塞）。
 * 每批 24 个、批内 Promise.all、批间顺序推进，结果顺序与入参一致。
 */
const STAT_CONCURRENCY = 24;

async function mapBounded<T, R>(items: T[], fn: (item: T) => Promise<R>, limit = STAT_CONCURRENCY): Promise<R[]> {
  const out: R[] = new Array(items.length);
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit);
    const done = await Promise.all(batch.map(fn));
    for (let j = 0; j < done.length; j++) out[i + j] = done[j];
  }
  return out;
}

/** existsSync 的异步等价物：问得到就是存在，问不到（ENOENT / 权限 / 网络盘抖）一律当不存在 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 目录枚举的异步版 —— 让主进程在等磁盘的时候还能处理别的事件。
 *
 * **语义与 `listDir` 逐条对齐**（不是"差不多"）：
 *   · safe(rel) 的边界检查仍在这一句之后、任何 await 之前跑完 —— 越界照样立刻拒；
 *   · 同一次请求固定使用进来时的工作区根，等待读盘期间切换工作区也不会影响回传路径；
 *   · SKIP 同一份（上面那个常量），不另抄一遍；
 *   · 运行目录（`.ensoul/...`）的候选顺序与同名覆盖规则原样：先工作区那份，
 *     再应用数据里那份，再 `ROOT/logical`；Map 的 set 顺序也因此不变（后到的值覆盖先到的值、
 *     但保留先到的插入位置），所以最后排出来的次序跟同步版一致；
 *   · 排序同一套：目录在前、其余按 name 的中文 collation。
 * readdir / access / stat 全走 fs.promises，文件大小默认按有界并发补查。
 * 调用方可跳过逐项 stat，此时 size 均为 0。单个 stat 失败也仍然算 0。
 */
export async function listDirAsync(rel = '.', options?: FileListOptions): Promise<DirEntry[]> {
  const root = ROOT;
  const includeSize = options?.includeSize !== false;
  const abs = safe(rel);
  const logical = isRuntimePath(rel) ? logicalRuntimePath(rel) : '';
  if (logical) {
    const entries = new Map<string, DirEntry>();
    const candidates = [abs];
    if (root) candidates.push(projectDataPath(logical, root), path.join(root, logical));
    const workspaceDir = path.join(root, logical);
    for (const dir of new Set(candidates)) {
      if (!(await pathExists(dir))) continue;
      const listing = await fs.promises.readdir(dir, { withFileTypes: true });
      const picked = await mapBounded(listing, async (entry) => {
        if (SKIP.has(entry.name)) return null;
        const child = logical + '/' + entry.name;
        const full = path.join(dir, entry.name);
        const isDir = entry.isDirectory();
        const selected = runtimePath(child, root);
        if (!isDir && selected !== full) return null;
        if (isDir && selected !== full && !candidates.includes(selected)) {
          if (!(await pathExists(selected)) && dir === workspaceDir) return null;
        }
        let size = 0;
        if (includeSize && !isDir) {
          try { size = (await fs.promises.stat(full)).size; } catch { /* 文件刚被移走 */ }
        }
        return { name: entry.name, dir: isDir, path: child, size } as DirEntry;
      });
      for (const item of picked) if (item) entries.set(item.name, item);
    }
    return [...entries.values()].sort(byDirThenName);
  }
  const listing = await fs.promises.readdir(abs, { withFileTypes: true });
  const relativeDir = path.relative(root, abs);
  const entries = listing.filter(d => !SKIP.has(d.name)).map(d => ({
    name: d.name, dir: d.isDirectory(), path: path.join(relativeDir, d.name).split(path.sep).join('/'), size: 0,
  }));
  if (includeSize) {
    await mapBounded(entries, async entry => {
      if (entry.dir) return;
      try { entry.size = (await fs.promises.stat(path.join(abs, entry.name))).size; } catch { /* 文件刚被移走 */ }
    });
  }
  return entries.sort(byDirThenName);
}

export function listDir(rel = '.'): DirEntry[] {
  const root = ROOT;
  const abs = safe(rel);
  const logical = isRuntimePath(rel) ? logicalRuntimePath(rel) : '';
  if (logical) {
    const entries = new Map<string, DirEntry>();
    const candidates = [abs];
    if (root) candidates.push(projectDataPath(logical, root), path.join(root, logical));
    for (const dir of new Set(candidates)) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const child = logical + '/' + entry.name;
        const full = path.join(dir, entry.name);
        const isDir = entry.isDirectory();
        const selected = runtimePath(child, root);
        if (!isDir && selected !== full) continue;
        if (isDir && selected !== full && !candidates.includes(selected)) {
          if (!fs.existsSync(selected) && dir === path.join(root, logical)) continue;
        }
        let size = 0;
        try { size = isDir ? 0 : fs.statSync(full).size; } catch { /* 文件刚被移走 */ }
        entries.set(entry.name, { name: entry.name, dir: isDir, path: child, size });
      }
    }
    return [...entries.values()].sort(byDirThenName);
  }
  return fs
    .readdirSync(abs, { withFileTypes: true })
    .filter((d) => !SKIP.has(d.name))
    .map((d) => {
      const full = path.join(abs, d.name);
      let size = 0;
      try {
        size = d.isDirectory() ? 0 : fs.statSync(full).size;
      } catch {
        size = 0;
      }
      return { name: d.name, dir: d.isDirectory(), path: path.relative(root, full).split(path.sep).join('/'), size };
    })
    .sort(byDirThenName);
}

export function readText(rel: string, maxBytes = 300_000, observe = false): string {
  const abs = safe(rel);
  const st = fs.statSync(abs);
  if (st.isDirectory()) return '';
  if (st.size > maxBytes) return `（这个文件有 ${Math.round(st.size / 1024)} KB，先不整个读进来）`;
  const raw = fs.readFileSync(abs);
  // 二进制就只说一句，别把乱码灌进面板
  if (raw.subarray(0, 8000).includes(0)) return `（二进制文件，${Math.round(st.size / 1024)} KB）`;
  if (observe) fileWrites.observe(abs, raw, whoAmI.getStore()?.panelId || '');
  return raw.toString('utf8');
}

/**
 * 磁盘上这个文件**此刻的版本标识** —— 编辑器"打开时那一版"就是它。
 *
 * 为什么要有它：保存一直是全量覆盖，于是
 * "A 还开着草稿、B 从外面改了同一个文件"这种情况下，A 一按保存就把 B 的改动
 * 整段盖掉，而且**一点提示都没有**。判据只能是"磁盘还是不是我打开时那一份"，
 * 所以打开时得把当下的内容摘要一起带回去。
 *
 * 摘要用 sha-256（全文，不是抽样）：抽样能给假阳性 —— 改在抽不到的地方就判成"没变"。
 * 超大文件（> 8 MB）才降级成 `size:mtime`：这种尺寸编辑器本来也不整个读进来
 * （readText 自己会切到"先不整个读进来"那句话），再算一遍 sha 只是白烧 CPU。
 *
 * 文件不存在**必须能表达**（hash = 'missing'）：否则"被删了"和"空文件"在比较里
 * 长得一样，用户明确点过覆盖也没写在真文件上，而"旧稿静默写回"正是要防的那件事。
 */
export function versionOfRel(rel: string): FileVersion {
  const abs = safe(rel);
  return versionOfAbs(abs);
}

const HASH_SIZE_LIMIT = 8 * 1024 * 1024;

function largeFileHash(size: number, mtimeMs: number): string {
  return `big:${size}:${Math.floor(mtimeMs)}`;
}

export function versionOfAbs(abs: string): FileVersion {
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hash: 'missing', size: 0, mtimeMs: 0 };
    throw error;
  }
  if (st.isDirectory()) return { hash: `dir:${st.mtimeMs}`, size: 0, mtimeMs: st.mtimeMs };
  const base = { size: st.size, mtimeMs: st.mtimeMs };
  if (st.size > HASH_SIZE_LIMIT) return { hash: largeFileHash(st.size, st.mtimeMs), ...base };
  const raw = fs.readFileSync(abs);
  // 读的途中被换了：内容才是准的，size 按读到的算
  return { hash: createHash('sha256').update(raw).digest('hex'), size: raw.length, mtimeMs: st.mtimeMs };
}

/**
 * 编辑器保存的那一套：**打开时版本 + 条件写入**。
 *
 * 三段，落点各一处，别自成一套：
 *   ① 打开（fs:readVersioned / panel:openFile）→ 主进程回内容 + 版本；
 *   ② 保存（fs:write 带 expectedVersion）→ 主进程拿 writeTextIfUnchanged 比一遍；
 *   ③ 界面对 conflict 留草稿、给「对比后合并 / 另存副本 / 明确覆盖」三条路。
 *
 * 这里是第 ①/② 段的主进程侧：一次把内容与版本一起读出来（分两次读会拿到
 * "正文是旧的、版本是新的"这种错配基线，用户第一次保存就被判冲突）。
 */

function failedVersionedRead(error: unknown): VersionedRead {
  const message = error instanceof Error ? error.message : String(error);
  const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  return {
    text: `${t('读取失败：')}${message}`, error: message,
    version: missing ? { hash: 'missing', size: 0, mtimeMs: 0 }
      : { hash: 'unreadable', size: 0, mtimeMs: 0, preview: 'unreadable' },
  };
}

function workspaceChanged(expected?: string): boolean {
  if (expected === undefined || expected === ROOT) return false;
  return !ROOT || !path.isAbsolute(expected) || path.relative(ROOT, expected) !== '';
}

export function readTextVersioned(rel: string, maxBytes = 300_000, expectedWorkspace?: string): VersionedRead {
  try {
    if (workspaceChanged(expectedWorkspace)) return failedVersionedRead(t('工作区已切换，请在原工作区重试。'));
    const abs = safe(rel);
    const st = fs.statSync(abs);
    const { size, mtimeMs } = st;
    if (st.isDirectory()) return { text: '', version: { hash: `dir:${mtimeMs}`, size: 0, mtimeMs, preview: 'directory' } };
    if (!st.isFile()) return failedVersionedRead(t('只能读取普通文件。'));
    if (size > maxBytes) return {
      text: `（这个文件有 ${Math.round(size / 1024)} KB，先不整个读进来）`,
      version: { hash: largeFileHash(size, mtimeMs), size, mtimeMs, preview: 'large' },
    };
    // 只分配已核过大小的缓冲区；即使此刻换成超大文件，也不会把它整个读入。
    const fd = fs.openSync(abs, 'r');
    let raw: Buffer;
    try {
      raw = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const n = fs.readSync(fd, raw, offset, size - offset, offset);
        if (!n) break;
        offset += n;
      }
      const end = fs.fstatSync(fd);
      if (offset !== size || end.size !== size || end.mtimeMs !== mtimeMs) {
        return failedVersionedRead(t('文件在读取期间发生变化，请重新打开。'));
      }
    } finally { fs.closeSync(fd); }
    const version = { hash: fileWrites.hash(raw), size, mtimeMs };
    if (raw.includes(0)) return { text: `（二进制文件，${Math.round(size / 1024)} KB）`, version: { ...version, preview: 'binary' } };
    if (!isUtf8(raw)) return { text: t('这个文件不是 UTF-8 文本，只能预览。'), version: { ...version, preview: 'encoding' } };
    const text = raw.toString('utf8');
    const eol = firstLineEnding(text);
    return { text, version: eol ? { ...version, eol } : version };
  } catch (error) {
    return failedVersionedRead(error);
  }
}

/** 把一条写盘异常归成"界面该怎么说话"的那几档（index.ts 的最外层 catch 也用它） */
export function writeReasonOf(error: any): FileWriteReason {
  const code = String(error?.code ?? '');
  if (code === 'ENOENT') return 'missing';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'permission';
  if (code === 'FILE_CONFLICT') return 'conflict';
  return 'error';
}

/**
 * **条件写入**：磁盘还是 `expect` 那一份才写，否则什么都不写、回 conflict。
 *
 * 这是编辑器保存那一手要用的口子。`writeText` 原样留着（助手新建文件、插件、
 * 状态落盘都走它，它们手里没有"打开时那一版"这个概念）。
 *
 * 判据与写入之间不留观察窗口：比对和落盘都用 fileWrites 的**原子替换**
 * （写临时文件 → 再核一次版本 → rename），rename 之前那次核对是最后一道。
 * 拿不到 `expect` 就退化成无条件写 —— **缺版本时保持原行为**（老调用不能坏）。
 */
export function writeTextIfUnchanged(
  rel: string,
  text: string,
  expect?: FileVersion | null,
  opts: FileWriteOptions = {},
): FileWriteOutcome {
  assertPanelActive();
  if (workspaceChanged(opts.expectedWorkspace)) return { ok: false, reason: 'error', error: t('工作区已切换，请在原工作区重试。') };
  const abs = safe(rel);
  if (expect?.preview) return { ok: false, reason: 'error', error: t('这份文件只能预览。') };
  try {
    let expectedHash = expect?.hash;
    if (expect && expectedHash) {
      // 先比元信息，避免小文本被替换成大文件后，还要整份读入才发现冲突。
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (st ? !st.isFile() || st.size !== expect.size : expectedHash !== 'missing') {
        throw new FileConflict(abs, st ? t('磁盘上的这份已经被别人改过了：{path}', { path: rel }) : t('文件已经不在了：{path}', { path: rel }));
      }
      if (expectedHash.startsWith('big:')) {
        // 旧档只有大小与时间，同尺寸的覆盖无法识别；保留草稿，交回冲突处理。
        if (!expect.displayHash) throw new FileConflict(abs, t('这份旧草稿缺少原文件的内容摘要，请先核对磁盘版本。'));
        expectedHash = expect.displayHash;
      }
    }
    const raw = Buffer.from(text, 'utf8');
    const contentHash = fileWrites.write(abs, raw, true, expectedHash);
    // 已经提交成功。之后其他进程移走文件，只影响能否获知时间，不改变本次写入的结果。
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(abs).mtimeMs; } catch { /* 下次保存仍按刚写入的内容摘要比较 */ }
    const version: FileVersion = raw.length > HASH_SIZE_LIMIT && mtimeMs !== 0
      ? { hash: largeFileHash(raw.length, mtimeMs), displayHash: contentHash, size: raw.length, mtimeMs }
      : { hash: contentHash, size: raw.length, mtimeMs };
    const eol = firstLineEnding(text);
    if (eol) version.eol = eol;
    return { ok: true, version };
  } catch (error: any) {
    const reason = writeReasonOf(error);
    if (reason === 'conflict') {
      return { ok: false, conflict: true, reason, current: readTextVersioned(rel).version, error: String(error.message) };
    }
    return { ok: false, reason, error: String(error?.message ?? error) };
  }
}

const COPY_LINK_UNSUPPORTED = new Set([
  'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV',
  // Windows exFAT 把不支持硬链接的 ERROR_INVALID_FUNCTION 映射成 EISDIR。
  ...(process.platform === 'win32' ? ['EISDIR'] : []),
]);

/** 同目录另存副本。写完临时文件后独占发布，遇到已存在的名字就续号。 */
export function saveCopyOf(rel: string, text: string): { ok: boolean; path?: string; error?: string } {
  assertPanelActive();
  const abs = safe(rel);
  const dir = path.dirname(abs);
  const logicalDir = isRuntimePath(rel) ? path.posix.dirname(logicalRuntimePath(rel)) : undefined;
  const base = path.basename(abs);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  const temp = path.join(dir, `.ensoul-copy-${randomUUID()}.tmp`);
  let staged = false;
  let copyOnly = false;
  const publish = (target: string) => {
    if (!copyOnly) {
      try {
        fs.linkSync(temp, target);
        return;
      } catch (error) {
        if (!COPY_LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
        copyOnly = true;
      }
    }
    // COPYFILE_EXCL 保证不覆盖已有目标。是否原子可见由平台的复制实现决定。
    fs.copyFileSync(temp, target, fs.constants.COPYFILE_EXCL);
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(temp, 'wx');
    staged = true;
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }

    for (let i = 1; i <= 200; i++) {
      const name = i === 1 ? `${stem} （副本）${ext}` : `${stem} （副本${i}）${ext}`;
      const logical = logicalDir && path.posix.join(logicalDir, name);
      const target = path.join(dir, name);
      try {
        publish(target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') continue;
        // Windows 独占复制遇到同名目录可能报 EPERM，仍然只跳过该名字。
        if (copyOnly && (code === 'EPERM' || code === 'EISDIR')
          && fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) continue;
        throw error;
      }
      // 单文件专属存储的副本可能不属于同一逻辑路径，保留原文件的实际目录。
      if (logical) return { ok: true, path: safe(logical) === target ? logical : target };
      const relOut = ROOT ? path.relative(ROOT, target) : target;
      const outside = relOut === '..' || relOut.startsWith('..' + path.sep) || path.isAbsolute(relOut);
      return { ok: true, path: outside ? target : relOut.split(path.sep).join('/') };
    }
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) };
  } finally {
    if (staged) {
      try { fs.unlinkSync(temp); } catch { /* 临时文件可能已被移除，清理失败不改变发布结果。 */ }
    }
  }
  return { ok: false, error: t('这一目录里已经堆了两百份副本，先整理一下再另存吧') };
}

export function readJsonSnapshot(rel: string): JsonSnapshot {
  const limit = 300_000;
  let raw: Buffer;
  try {
    const abs = safe(rel);
    const stat = fs.statSync(abs);
    if (stat.size > limit) return { status: 'too_large', bytes: stat.size, limit };
    raw = fs.readFileSync(abs);
    if (raw.length > limit) return { status: 'too_large', bytes: raw.length, limit };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', error: String((error as Error).message) };
  }
  try {
    return { status: 'ready', data: JSON.parse(raw.toString('utf8')) as unknown };
  } catch (error) {
    return { status: 'invalid', error: String((error as Error).message) };
  }
}

/**
 * 写回文件 —— 编辑器保存用（助手新建文件也走这里）。路径同样夹在工作区里。
 *
 * 缺的父目录在这里补上：不补的话，写 `plugins/history/index.js` 这种还不存在的路径
 * 只会得到一句 ENOENT —— 工具说明写着"新建文件也用这个"，实际却只能在别人已经
 * 建好的目录里写。file-backup / jobs 给自己的落盘早就是这么干的。
 */
export function writeText(rel: string, text: string) {
  assertPanelActive();
  const abs = safe(rel);
  fileWrites.write(abs, Buffer.from(text, 'utf8'), true);
  return true;
}

/**
 * 写**二进制**回文件 —— 装扩展包用。
 *
 * 插件包里可能有 png、字体、wasm 这类东西，走 writeText 那句 'utf8' 会把它们
 * 毁掉（而且毁得很安静：写是成功了，文件是坏的）。所以另开一个口子，而不是给
 * writeText 加个参数 —— 那个口子是编辑器和助手在用的，语义不该跟着变。
 *
 * 路径照样夹在工作区里。调用方（ext:installPack）已经把包里的每个条目名净化过
 * 一遍，这里是第二道；两道都在，是因为"能往任意位置写文件"这件事的代价太大。
 */
export function writeBytes(rel: string, data: Buffer): boolean {
  assertPanelActive();
  const abs = safe(rel);
  fileWrites.write(abs, data, false);
  return true;
}

/**
 * 界面上点开的那个文件，**到底在磁盘的哪儿**。
 *
 * 相对路径先按工作区拼；工作区里没有这一条、而这份软件自己的源码树里正好有，
 * 就落到源码树 —— 跟 agent 的 `resolveScope` 是**同一条规矩**（那边给 search /
 * grep / glob 用）。为什么必须补这一跳，是踩出来的：
 *
 * 如果相对路径仅在源码树存在，始终按工作区拼接会得到 ENOENT。
 *
 * ⚠ 只做"找得着"这件事，不做"放行"：落到源码树之后能不能真读，仍然由
 * `safePath` 的边界判定（完全权限 / 创造模式）说了算 —— 越界时它会给出带路径的真错，
 * 那比一句 ENOENT 有用得多。
 *
 * 写路径**不走这里**：一次写把落点悄悄换到另一棵树，代价太大。
 */
export function resolveOpenTarget(rel: string, { literal = false }: { literal?: boolean } = {}): { path: string; exists: boolean } {
  const raw = literal ? String(rel || '') : String(rel || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return { path: '', exists: false };

  const isFile = (p: string): boolean => {
    if (!p) return false;
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  // 文件列表给的是磁盘上的准确名字，不能再清理空白或改指源码树里的同名文件。
  if (literal) {
    const file = safePath(raw);
    return { path: file, exists: isFile(file) };
  }
  const sameOrUnder = (child: string, dir: string): boolean => {
    if (!dir) return false;
    // 两边都过一遍 path.resolve：Windows 上 `C:/Path/To/Ensoul` 和 `C:\Path\To\Ensoul` 是同一个目录，
    // 但直接比字符串就不等（踩过：源码树那条永远也匹配不上，于是相对路径一直"找不到"）
    const a = process.platform === 'win32' ? path.resolve(child).toLowerCase() : path.resolve(child);
    const b = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    return a === b || a.startsWith(b + path.sep);
  };
  /** 把一条绝对路径按某个根换算成相对路径（不在这棵树下就返回空串） */
  const relOf = (abs: string, dir: string): string => {
    if (!dir || !sameOrUnder(abs, dir)) return '';
    const r = path.relative(path.resolve(dir), path.resolve(abs));
    return r && !r.startsWith('..') ? r : '';
  };

  /** 工作区那一条（越界的不算"没找到"，那是有意拒绝，别替它改道） */
  let inWorkspace = '';
  try {
    inWorkspace = safePath(raw);
  } catch {
    inWorkspace = path.isAbsolute(raw) ? path.resolve(raw) : '';
  }
  if (isFile(inWorkspace)) return { path: inWorkspace, exists: true };

  const self = selfRoot();

  if (path.isAbsolute(raw)) {
    /*
     * 绝对路径**也再试一次另一棵树**。
     *
     * 为什么：右栏的页签是落盘的（`sideTabs[].file`），那些条目可能是上一版按工作区
     * 拼出来的错落点（`C:\Path\To\Workspace\scripts\audit-plugins.js`）。用户在对话里
     * 再点一次同样的文件时，得让它自己修好 —— 否则那条坏页签会一直冻在"读取失败"。
     * 判断很保守：只在这条路径**不属于本树**、而"它相对那棵树的那一段"在另一棵树里
     * 确实存在时才换。文件真没了的话，两棵树都找不到，仍旧报原来的路径。
     */
    if (self) {
      const relFromWs = relOf(raw, ROOT);
      if (relFromWs) {
        const cand = path.resolve(self, relFromWs);
        if (sameOrUnder(cand, self) && isFile(cand)) return { path: cand, exists: true };
      }
      const relFromSelf = relOf(raw, self);
      if (relFromSelf && ROOT) {
        const cand = path.resolve(ROOT, relFromSelf);
        if (sameOrUnder(cand, ROOT) && isFile(cand)) return { path: cand, exists: true };
      }
    }
    return { path: inWorkspace || raw, exists: false };
  }

  if (self) {
    const cand = path.resolve(self, raw);
    if (sameOrUnder(cand, self) && isFile(cand)) return { path: cand, exists: true };
  }
  return { path: inWorkspace || raw, exists: false };
}
