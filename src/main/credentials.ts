import * as fs from 'fs';
import * as path from 'path';
import { userDataPath } from './paths';
import { writeFileAtomicSync, withFileLockSync } from './atomic-write';

/**
 * 凭据库 —— 密钥单独住一个文件（`%APPDATA%\ensoul\credentials.json`），
 * 里面**只有密钥**，别的一个字都没有。配置和凭据本来就该分开住：
 * 提供方配置（地址、模型目录、显示名）是配置，密钥是凭据，两者本来就该分开存 ——
 * 混在一起的结果是「想分享配置就把密钥一起发出去了」，也分不清哪份文件该加密。
 *
 * 三层取值，从高到低：
 *   1. 进程环境变量 `ENSOUL_KEY_<提供方 key 大写>`  —— 临时换一把、或在别处跑时注入
 *   2. credentials.json
 *   3. 没有（= 这个提供方还没配密钥）
 *
 * 写入走原子写 + 跨进程文件锁（见 atomic-write.ts）。
 */

const FILE = () => userDataPath('credentials.json');
export const credentialsPath = () => FILE();

interface CredFile {
  version: number;
  keys: Record<string, string>;
}

let cache: Record<string, string> | null = null;
/** 这份缓存照着**哪个版本的文件**算出来的（mtime+size）—— 文件被外面改了就作废 */
let cacheStamp = '';

/** 真的是现在这一刻的文件指纹 */
function fileStampNow(file = FILE()): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

/**
 * 文件指纹（**1 秒 TTL**）。
 *
 * 这个函数在 `keyOf` 的热路径上：以前每取一次钥匙就 `statSync` 一次 —— 2026-11-07 的
 * IO 探针实测到 **400 次/秒**，光 stat 就把主进程的 IO 队列塞满了（同步 stat 还直接占
 * 主线程）。文件的意义是"外面改了我们才要重读"，晚 1 秒认出来没有任何代价。
 */
let stampCache = { at: 0, value: '' };

function fileStamp(): string {
  const now = Date.now();
  if (now - stampCache.at < 1000) return stampCache.value;
  stampCache = { at: now, value: fileStampNow() };
  return stampCache.value;
}

/** 提供方 key（`deepseek`、`p-mud9030z`）→ 环境变量名（`ENSOUL_KEY_DEEPSEEK`） */
function envNameOf(providerKey: string): string {
  return `ENSOUL_KEY_${String(providerKey || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** 已经留过底的那一版（mtime+size）—— 同一份坏文件不重复留 */
let quarantined = '';

/**
 * 读不动的那份先原样留一个 `.corrupt-<时间戳>` 兄弟，再当空处理。
 *
 * 为什么非留不可：这份文件被读坏之后，只要有人写一次（插件登记自己那把密钥就够），
 * 就会拿"空表 + 这一把"把整份盖掉 —— 用户原来那批密钥就此永久消失。
 * 只报一句 ["读取失败"] 是拦不住这次覆写的，得让坏的那份先落到盘上。
 */
function quarantineCorrupt(): void {
  try {
    const stamp = fileStampNow();
    if (!stamp || stamp === quarantined) return;
    const dest = `${FILE()}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(FILE(), dest);
    quarantined = stamp;
    console.error(`[凭据] 这份读不动，已原样留底：${dest}`);
  } catch (e) {
    console.error('[凭据] 读坏了，留底也没成功：', e);
  }
}

function cleanKeys(entries: Record<string, unknown>): Record<string, string> {
  const keys: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(entries)) {
    if (key && typeof value === 'string' && value) keys[key] = value;
  }
  return keys;
}

function readDisk(file: string): { raw?: Buffer; keys: Record<string, string> } {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { keys: cleanKeys({}) };
  }

  let parsed: unknown;
  try {
    // PowerShell 和记事本写过的旧文件可能有 UTF-8 BOM。
    parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    // JSON.parse 的原始异常可能带一截文件内容。
    throw new Error('凭据文件不是有效的 JSON。');
  }
  const keys = parsed && typeof parsed === 'object' && 'keys' in parsed ? parsed.keys : null;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('凭据文件缺少有效的密钥表。');
  return { raw, keys: cleanKeys(keys as Record<string, unknown>) };
}

function publishCache(file: string, keys: Record<string, string>): void {
  cache = keys;
  cacheStamp = fileStampNow(file);
  stampCache = { at: Date.now(), value: cacheStamp };
}

function invalidateCache(): void {
  cache = null;
  cacheStamp = '';
  stampCache = { at: 0, value: '' };
}

// 同步提交配置时，进程里的读取仍用修改前的已确认版本。
let pendingRead: Record<string, string> | null = null;

/** 平常读取允许暂时退为空。所有写入入口单独读取磁盘，碰到错误会中止。 */
function readFile(): Record<string, string> {
  if (pendingRead) return pendingRead;
  const stamp = fileStamp();
  if (cache && stamp === cacheStamp) return cache;
  try {
    const { keys } = readDisk(FILE());
    cache = keys;
    cacheStamp = stamp;
    return keys;
  } catch (error) {
    quarantineCorrupt();
    console.error('[凭据] 读取失败：', error);
    return cleanKeys({});
  }
}

/** 此刻生效的那把钥匙：环境变量优先，其次文件 */
export function keyOf(providerKey: string): string {
  const env = process.env[envNameOf(providerKey)];
  if (typeof env === 'string' && env.trim()) return env.trim();
  return readFile()[providerKey] ?? '';
}

/** 这一条现在有没有钥匙（环境变量也算）—— 界面上的 hasKey 用它 */
export function hasKey(providerKey: string): boolean {
  return Boolean(keyOf(providerKey));
}

const PRIVATE_FILE = { mode: 0o600 };

function writeKeys(file: string, keys: Record<string, string>): void {
  const document: CredFile = { version: 1, keys };
  writeFileAtomicSync(file, JSON.stringify(document, null, 2), PRIVATE_FILE);
}

function withCredentialsLock<T>(operation: (file: string) => T): T {
  const file = FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLockSync(file, () => operation(file));
}

/** 显式替换整份密钥表，空串表示移除。写锁或提交失败时由调用方接收异常。 */
export function writeAll(keys: Record<string, string>): void {
  const clean = cleanKeys(keys);
  withCredentialsLock(file => {
    writeKeys(file, clean);
    publishCache(file, clean);
  });
}

function mutate<T>(edit: (keys: Record<string, string>) => boolean, commit: (changed: boolean) => T): T {
  return withCredentialsLock(file => {
    const before = readDisk(file);
    const next = Object.assign(cleanKeys({}), before.keys);
    const changed = edit(next);
    if (changed) writeKeys(file, next);

    let result: T;
    if (changed) pendingRead = before.keys;
    try {
      result = commit(changed);
    } catch (error) {
      if (changed) {
        invalidateCache();
        try {
          if (before.raw) writeFileAtomicSync(file, before.raw, PRIVATE_FILE);
          else fs.unlinkSync(file);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], '配置保存失败，凭据也未能还原。');
        }
      }
      throw error;
    } finally {
      pendingRead = null;
    }
    publishCache(file, next);
    return result;
  });
}

/**
 * 只写明确提交的条目，空串表示删除。调用方在回调中同步写入配置。
 * 配置提交失败时在同一把锁内还原凭据，成功后才更新读取缓存。
 */
export function withKeyChanges<T>(changes: Record<string, string>, commit: () => T): T {
  const entries = Object.entries(changes).filter(([key]) => key);
  if (!entries.length) return commit();
  return mutate(keys => {
    let changed = false;
    for (const [key, value] of entries) {
      if (typeof value !== 'string') throw new TypeError('密钥必须是字符串。');
      if ((keys[key] ?? '') === value) continue;
      if (value) keys[key] = value;
      else delete keys[key];
      changed = true;
    }
    return changed;
  }, commit);
}

/** 改一条（空串表示删除）。 */
export function setKey(providerKey: string, value: string): void {
  const key = String(providerKey || '');
  if (key) withKeyChanges({ [key]: String(value ?? '') }, () => {});
}

/** 合并从旧文件读到的密钥，已有的槽位保持原值。 */
export function mergeIn(keys: Record<string, string>): boolean {
  const entries = Object.entries(cleanKeys(keys));
  if (!entries.length) return false;
  return mutate(next => {
    let changed = false;
    for (const [key, value] of entries) {
      if (Object.hasOwn(next, key)) continue;
      next[key] = value;
      changed = true;
    }
    return changed;
  }, changed => changed);
}

/** 此刻文件里那份（不含环境变量层）。 */
export function fileKeys(): Record<string, string> {
  return { ...readFile() };
}
