import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';

import { host } from './host';

/**
 * 图片适配层 —— 决定"交给模型的那一份图"长什么样。
 *
 * ── 为什么要把这件事单独立一层 ──────────────────────────────────────────
 *
 * 从前有两条各自为政的压图路：用户附件走 index.ts 的 `imageUrl()`（长边
 * 1568，超 600KB 就压），工具结果里的 `[[see:]]` 走 chat-core 的 `seePart()`
 * （长边 1024，超 400KB 就压）。两条都只有一个动作：**压成 jpg 78**。
 *
 * 大幅缩放和较低的 JPEG 质量会损失纹理和轮廓等像素级细节。
 *
 * ── 这一层现在的三条规矩 ─────────────────────────────────────────────
 *
 * ① 尺寸和体积符合限制时保留原始图像字节，包括 PNG。
 * ② 重编码时使用 1600px 的最长边、质量 90 和 4:4:4 色度抽样，以保留细节。
 * ③ **同一个输入必须得到同一份字节**。拟合结果落磁盘缓存，键是
 *    「绝对路径+修改时间+大小+参数」的哈希 —— 只要源文件不变，这一轮和下一轮
 *    拿到的就是同一个文件、同一串 base64。
 *
 * 第③条是为了**缓存命中**：图片的 base64 在请求里是一条很长的内容，它一变，
 * 从它开始往后的整个前缀都得重算。参考图就在历史最前面，如果每轮重新编码出来
 * 的字节略有不同，等于每轮把整段历史重建一次 —— 命中率就是这么掉的。
 *
 * ── 还有裁剪 ─────────────────────────────────────────────────────────
 *
 * 光把长边调大是笨办法：4K 截图整张发过去，模型还是看不清角落里的细节，而请求体
 * 先撑爆了。真正的解法是**让它自己裁**（`read_image` 的 x/y/w/h），裁出来的那一块
 * 是原生像素，不缩不压，还小。
 */

/** 一张图的裁剪矩形（像素坐标，左上角为原点） */
export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FitOpts {
  /** 长边上限：只有超过才缩 */
  edge?: number;
  /** 需要重编码时的 jpeg 质量 */
  quality?: number;
  /** 字节上限：没超尺寸但超了字节，也要重编码一次 */
  maxBytes?: number;
  /** 先裁再缩 */
  crop?: CropRect | null;
}

export interface FitResult {
  /** 最终交给模型的那份文件（可能是原图、也可能是缓存里的拟合结果） */
  path: string;
  width: number;
  height: number;
  bytes: number;
  /** true = 这次经过了重编码/缩放 */
  fitted: boolean;
  cropped: boolean;
}

const DEFAULT_EDGE = 1600;
const DEFAULT_QUALITY = 90;
const DEFAULT_MAX_BYTES = 1.5 * 1024 * 1024;

const CACHE_DIR = path.join(os.tmpdir(), 'ensoul-imgfit');
const CACHE_KEEP_MS = 7 * 24 * 3600 * 1000;
/** 多久扫一遍：一天一次就够 —— 但不是"进程里只扫一次"，开着不关也会按天再扫 */
const CACHE_CLEAN_INTERVAL_MS = 24 * 3600 * 1000;
/** 缓存目录总字节上限：超过就按 mtime 从旧到新回收到上限以下 */
const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024;
/** 最近这段时间内写出/用过的条目一律不动：刚写完马上就要读 */
const CACHE_PROTECT_MS = 10 * 60 * 1000;

/** sharp 是可选依赖：打包环境里没有也照样要能跑（退回宿主压图） */
function sharpLib(): any | null {
  try {
    // 故意用 require：ESM 静态 import 会把"没装 sharp"变成加载期就炸
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('sharp');
  } catch {
    return null;
  }
}

const HASH_RE = /^[0-9a-f]{20}\.(jpg|png)$/;

/** 上一次清扫的时刻（0 = 本进程还没扫过，进程内第一次必定扫一次） */
let lastCleanAt = 0;
/** 上一次容量评估的时刻：写入后按它节流，免得每张图都去列一遍目录 */
let lastTrimAt = 0;
/** 清扫正在跑：几轮同时到点时只跑一轮，别让两个循环扫同一批文件 */
let sweeping = false;
/** 清扫跑到一半又落了新缓存：扫完立刻补一轮，别让新字节一直挂在上限外 */
let trimPending = false;
/**
 * 本进程刚写出 / 刚用过的缓存（路径 → 单调时刻）。清扫时一律跳过它们。
 * 系统校时或复制可能导致 mtime 早于实际使用时间。用单调时钟记录最近使用，
 * 避免清扫误删即将交给 sharp 读取的缓存。
 */
const recentWrites = new Map<string, number>();

/** 单调时钟（performance.now，不受系统校时影响） */
const monoNow = (): number => performance.now();

/** 记录最近使用时间，并定期移除超过保护期的记录。 */
function markRecent(p: string): void {
  recentWrites.set(p, monoNow());
  if (recentWrites.size > 512) {
    const cut = monoNow() - CACHE_PROTECT_MS;
    for (const [k, t] of recentWrites) if (t < cut) recentWrites.delete(k);
  }
}

/** 容量评估的节流间隔：写缓存很频繁，一分钟看一次够了 */
const CACHE_TRIM_INTERVAL_MS = 60 * 1000;

/** 上限可由 ENSOUL_IMGFIT_CACHE_MAX_BYTES 覆盖（测试用，平时就是 512MB） */
function cacheMaxBytes(): number {
  const n = Number(process.env.ENSOUL_IMGFIT_CACHE_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_CACHE_BYTES;
}

/** 删一个文件，删不掉就跳过 —— 单个失败不许影响别的条目 */
async function unlinkQuiet(p: string): Promise<void> {
  try {
    await fs.promises.unlink(p);
  } catch {
    /* 清不掉（被占用 / 已经没了）就算了 */
  }
}

/**
 * 扫一遍缓存目录：先按时间清过期，再按字节上限从旧到新回收。
 *
 * 只有两个动作会删东西，而两个动作都只认 `HASH_RE` 命中的缓存自身文件、
 * 且必须就在 CACHE_DIR 里；混在目录里的其它文件（用户原图之类）一个字节都不碰。
 * 全程 `fs.promises`，单个失败吞掉：它跑在请求路径旁边，不许拖慢也不许外抛。
 */
async function sweepCache(maxBytes: number, now: number): Promise<void> {
  // 复核几轮：清扫本身要花时间，期间写的缓存不在第一轮台账里，一轮删完可能仍超上限
  // —— 重新读一遍目录再算，别等下一次（那是一天后）。正常情况下第二轮开头就直接收工。
  for (let round = 0; round < 3; round++) {
    let names: string[];
    try {
      names = await fs.promises.readdir(CACHE_DIR);
    } catch {
      return; // 目录都读不了就算了
    }
    const root = path.resolve(CACHE_DIR);
    /** 可以回收的（过了缓冲期、没过期）：按 mtime 排序用 */
    const recyclable: { path: string; mtimeMs: number; size: number }[] = [];
    /** 台账：目录里所有缓存自身文件的字节，含缓冲期内那批（它们也占地方） */
    let total = 0;
    for (const f of names) {
      // 只认缓存自己的文件名：别的文件连 stat 都不做
      if (!HASH_RE.test(f)) continue;
      const p = path.join(CACHE_DIR, f);
      if (path.dirname(path.resolve(p)) !== root) continue;
      try {
        const st = await fs.promises.stat(p);
        if (!st.isFile()) continue;
        // 本进程刚写出/刚用过的：一律不动（不信 mtime，见 recentWrites 的注释）
        const mine = recentWrites.get(p);
        if (mine !== undefined && monoNow() - mine < CACHE_PROTECT_MS) {
          total += st.size; // 不许删，但字节照样算在总账里
          continue;
        }
        const age = now - st.mtimeMs;
        if (age < CACHE_PROTECT_MS) {
          total += st.size; // 同样：不许删，字节照算
          continue;
        }
        if (age > CACHE_KEEP_MS) {
          await unlinkQuiet(p); // 过期
          continue;
        }
        total += st.size;
        recyclable.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* 单个文件读不动不影响别的 */
      }
    }

    if (total <= maxBytes) return; // 没超上限（或已降下来了）就不回收
    if (!recyclable.length) return; // 只剩缓冲期内那批：没得动，别空转
    recyclable.sort((a, b) => a.mtimeMs - b.mtimeMs); // 从旧到新
    for (const e of recyclable) {
      if (total <= maxBytes) break;
      await unlinkQuiet(e.path);
      total -= e.size;
    }
    // 删完了仍超上限（同时有新文件落地）→ 下一轮重算；否则下一轮开头即返回
  }
}

/**
 * 统一的清扫入口：到点就**在请求旁边**扫一遍，不 await、不抛。
 * `source` 只决定按哪条节流计时：schedule = 一天一次的全量清扫；write = 写完新缓存后的容量复核。
 */
function runSweep(source: 'schedule' | 'write'): void {
  const now = Date.now();
  if (sweeping) {
    // 已经有一轮在扫：这次写入先记下来，扫完立刻补一轮 ——
    // 否则刚落地的那份没进台账，容量会一直顶在上限之上直到下一次写入
    if (source === 'write') trimPending = true;
    return;
  }
  if (source === 'schedule') {
    if (now - lastCleanAt < CACHE_CLEAN_INTERVAL_MS) return;
    lastCleanAt = now;
  } else {
    if (now - lastTrimAt < CACHE_TRIM_INTERVAL_MS) return;
    lastTrimAt = now;
  }
  startSweep(now);
}

/** 真正开跑一轮（节流判断在外面做过了） */
function startSweep(now: number): void {
  sweeping = true;
  void sweepCache(cacheMaxBytes(), now)
    .catch(() => {
      /* 清扫只是维护，出错绝不影响取图 */
    })
    .finally(() => {
      sweeping = false;
      if (trimPending) {
        trimPending = false;
        lastTrimAt = Date.now();
        startSweep(Date.now()); // 补扫被上一轮挡掉的那次写入
      }
    });
}

/**
 * 到点（距上次清扫超过一天）就在旁边扫一遍。进程内第一次必定扫 —— 这正是
 * 原来 `cleaned` 布尔做不到的那件事：那时候一旦置 true，这个进程再也不扫了。
 */
function maybeSweepCache(): void {
  runSweep('schedule');
}

/**
 * 写完一份缓存后再评估一次容量（节流一分钟）。
 * 光靠一天一次不够 —— 一天之内连着裁几十张，到下一次清扫时早就顶过上限了。
 */
function maybeTrimCache(): void {
  runSweep('write');
}

function clampRect(rect: CropRect, W: number, H: number): CropRect | null {
  const x = Math.max(0, Math.floor(Number(rect.x) || 0));
  const y = Math.max(0, Math.floor(Number(rect.y) || 0));
  const w = Math.min(Math.floor(Number(rect.w) || 0), W - x);
  const h = Math.min(Math.floor(Number(rect.h) || 0), H - y);
  if (w < 8 || h < 8) return null;
  return { x, y, w, h };
}

/**
 * 把一张图弄成"该交给模型的样子"。
 *
 * 返回 null 表示这张图读不动（不存在 / 解不开 / 目录）—— 调用方按"看不到这张图"
 * 处理，不要当异常抛。
 */
export async function fitImageForModel(file: string, opts: FitOpts = {}): Promise<FitResult | null> {
  const src = String(file ?? '');
  if (!src) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(src);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const edge = Math.max(320, Math.round(Number(opts.edge) || DEFAULT_EDGE));
  const quality = Math.max(60, Math.min(96, Math.round(Number(opts.quality) || DEFAULT_QUALITY)));
  const maxBytes = Math.max(64 * 1024, Math.round(Number(opts.maxBytes) || DEFAULT_MAX_BYTES));

  const sharp = sharpLib();
  if (!sharp) {
    // 没有 sharp：能不压就不压，非压不可才求宿主（Electron 的 nativeImage）
    const needBytes = stat.size > maxBytes;
    if (!opts.crop && !needBytes) {
      return { path: src, width: 0, height: 0, bytes: stat.size, fitted: false, cropped: false };
    }
    try {
      const small = await host.shrinkImage(src, edge);
      if (!small) return null;
      const s2 = fs.statSync(small);
      return { path: small, width: 0, height: 0, bytes: s2.size, fitted: true, cropped: false };
    } catch {
      return null;
    }
  }

  let meta: { width?: number; height?: number };
  try {
    meta = await sharp(src).metadata();
  } catch {
    return null;
  }
  const W = Number(meta.width ?? 0);
  const H = Number(meta.height ?? 0);
  if (!W || !H) return null;

  const rect = opts.crop ? clampRect(opts.crop, W, H) : null;
  const cw = rect ? rect.w : W;
  const ch = rect ? rect.h : H;
  const needScale = Math.max(cw, ch) > edge;
  const needBytes = stat.size > maxBytes;
  const needWork = !!rect || needScale || needBytes;

  // ① 够用就不动它 —— 原图原样发，字节与磁盘上完全一致
  if (!needWork) {
    return { path: src, width: W, height: H, bytes: stat.size, fitted: false, cropped: false };
  }

  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch {
    return null;
  }
  maybeSweepCache();

  // ③ 键与输出路径都是确定的：同样的输入永远落到同一个文件
  const key = crypto
    .createHash('sha1')
    .update(
      [
        path.resolve(src),
        String(stat.mtimeMs),
        String(stat.size),
        String(edge),
        String(quality),
        rect ? `${rect.x},${rect.y},${rect.w},${rect.h}` : '0',
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 20);
  const out = path.join(CACHE_DIR, `${key}.jpg`);

  try {
    if (fs.existsSync(out)) {
      const s = fs.statSync(out);
      const m = await sharp(out).metadata();
      markRecent(out); // 刚用过：算它"新鲜"，清扫时不动
      return {
        path: out,
        width: Number(m.width ?? 0),
        height: Number(m.height ?? 0),
        bytes: s.size,
        fitted: true,
        cropped: !!rect,
      };
    }
  } catch {
    /* 缓存坏了就走下面重新生成 */
  }

  try {
    let pipe = sharp(src);
    if (rect) pipe = pipe.extract({ left: rect.x, top: rect.y, width: rect.w, height: rect.h });
    if (needScale) {
      pipe = pipe.resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true });
    }
    // chromaSubsampling 4:4:4：木纹、细边、红色标记这类东西在 4:2:0 下会糊成一片
    const buf: Buffer = await pipe
      .jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:4:4' })
      .toBuffer();
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, out);
    markRecent(out); // 刚写出：清扫绝不许动它（下面还要立刻读它）
    maybeTrimCache(); // 又落了一份：顺手看一眼总容量（不 await，节流一分钟）
    const m = await sharp(out).metadata();
    return {
      path: out,
      width: Number(m.width ?? 0),
      height: Number(m.height ?? 0),
      bytes: buf.length,
      fitted: true,
      cropped: !!rect,
    };
  } catch {
    return null;
  }
}

/**
 * 只裁不缩：read_image 带 x/y/w/h 时用。裁图本身就是"放大镜"——
 * 拿到的是原生像素，比整张大图缩下去强得多。
 */
export async function cropImageForModel(
  file: string,
  rect: CropRect,
  edge = DEFAULT_EDGE,
): Promise<FitResult | null> {
  return fitImageForModel(file, { crop: rect, edge, quality: 92, maxBytes: 1.5 * 1024 * 1024 });
}

/** 图像原始尺寸（没有 sharp 就返回 0，让调用方只报个文件大小） */
export async function imageSize(file: string): Promise<{ width: number; height: number } | null> {
  const sharp = sharpLib();
  if (!sharp) return null;
  try {
    const m = await sharp(file).metadata();
    return { width: Number(m.width ?? 0), height: Number(m.height ?? 0) };
  } catch {
    return null;
  }
}
