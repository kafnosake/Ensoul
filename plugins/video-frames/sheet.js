/**
 * sheet.js — 把一堆帧拼成一张「带时间码的图表」（contact sheet / 九宫格）。
 *
 * 为什么非要是**一张**：模型看十张图和看一张图，差价不在字节，在它得一张一张读、
 * 还要自己记哪张对应哪一秒。拼成一张、每格标上时间码，它扫一眼就能说出
 * 「第 3 秒人物出场、第 7 秒镜头切了」—— 这是这个工具存在的全部理由。
 *
 * 两条实现路径，一张脸：
 *   优先使用 sharp 缩放和合成图像。
 *   ffmpeg tile 滤镜 —— 不在就退过去（见 index.js 的 fallbackSheet）。
 * 走哪条不影响参数与回执，模型不用知道底下换了谁。
 *
 * ── 拼出来的图是**两副身子**，别混成一份 ────────────────────────────────
 *
 *   人看的那张：整张 PNG，格子大、能放大，落在磁盘、挂在对话里；
 *   模型看的那张：长边压到 see_edge 的 jpg，只有几百 KB，专供 [[see:]] 那条通道。
 *
 * 为什么必须分开：[[see:]] 的图是**转成 base64 塞进请求体**的。一张 2200px 宽的
 * PNG 动辄两三 MB，base64 之后乘 4/3，整个请求体就奔着 4MB 去了 —— 相当一部分
 * 模型网关的上限就在那儿，回一个 413 把整轮对话当场掐死（模型连话都没说完）。
 * 而格子按 360px 拼、24 格，模型那边本来也用不上原尺寸：它看的是"第几秒发生了什么"。
 */

const fs = require('fs');
const path = require('path');

const NL = String.fromCharCode(10);

/** 每格左边距 / 上边距（也是整张图的外边距） */
const GAP = 6;
/** 时间码那一条的高度 —— 字号 13 时刚好装得下 */
const LABEL_H = 22;

/** 时间 -> mm:ss.cc；和报告里那个数一模一样，模型才能对上 */
function stamp(t) {
  const s = Math.max(0, Number(t) || 0);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  const p2 = (x) => (x < 10 ? '0' + x : String(x));
  const cc = Math.round(rest * 100);
  const ss = Math.floor(cc / 100);
  return p2(m) + ':' + p2(ss) + '.' + p2(cc % 100);
}

/** 转折帧用暖色底、硬切用红底、匀速帧用深灰 —— 一眼能看出这格为什么在这儿 */
function labelColors(kind) {
  if (kind === 'cut') return { bg: '#7a1f1f', fg: '#ffe9e9' };
  if (kind === 'turn') return { bg: '#6b4300', fg: '#ffeedd' };
  return { bg: '#1b1b1b', fg: '#cfcfcf' };
}

/** SVG 里的文字要转义，否则时间码里的冒号没事、但万一混进 & < > 就整条坏掉 */
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 一排几格。给每格定宽之后，按总数挑一个接近 4:3 的排版 ——
 * 4 格排成 4x1 会是一条长带，模型看细节时反而更累。
 */
function gridFor(count, cellW, cellH) {
  const maxCols = 6;
  let best = { cols: Math.min(maxCols, count), rows: Math.ceil(count / Math.min(maxCols, count)) };
  let bestScore = Infinity;
  for (let cols = 1; cols <= Math.min(maxCols, count); cols++) {
    const rows = Math.ceil(count / cols);
    const w = cols * (cellW + GAP) + GAP;
    const h = rows * (cellH + LABEL_H + GAP) + GAP;
    /* 理想比例：横向略宽于纵向，接近照片墙的观感 */
    const ratio = w / h;
    const score = Math.abs(Math.log(ratio / 1.35));
    if (score < bestScore) { bestScore = score; best = { cols, rows }; }
  }
  return best;
}

/**
 * 拼图。frames: [{ file, t, kind, note }]，顺序即版面顺序（调用方已排好）。
 * 返回 { ok, out, width, height, err } —— 失败不抛，交给上层变成一句话。
 */
async function compose(opts) {
  const sharp = opts.sharp;
  const frames = Array.isArray(opts.frames) ? opts.frames : [];
  if (!frames.length) return { ok: false, err: '没有可拼的帧' };
  const cellW = Math.max(64, Math.round(Number(opts.cellWidth) || 400));
  /* 格高按源片比例算，乘之前先夹住：竖屏 9:16 的片子格高能到 700 多，那样一张图就太大了 */
  const srcRatio = Number(opts.srcHeight) > 0 && Number(opts.srcWidth) > 0
    ? Number(opts.srcHeight) / Number(opts.srcWidth)
    : 9 / 16;
  const cellH = Math.max(36, Math.round(cellW * Math.min(1.6, Math.max(0.2, srcRatio))));
  const g = gridFor(frames.length, cellW, cellH);
  const cols = opts.cols > 0 ? Math.min(Number(opts.cols), frames.length) : g.cols;
  const rows = Math.ceil(frames.length / cols);
  const W = cols * (cellW + GAP) + GAP;
  const H = rows * (cellH + LABEL_H + GAP) + GAP;
  const parts = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = GAP + col * (cellW + GAP);
    const top = GAP + row * (cellH + LABEL_H + GAP);
    let img = null;
    try {
      img = await sharp(f.file)
        .resize(cellW, cellH, { fit: 'contain', background: '#000000' })
        .toBuffer();
    } catch (e) {
      img = null;
    }
    if (img) parts.push({ input: img, left, top });
    else {
      /* 这一格读不动也要占位：让模型知道「这一秒没图」，比悄悄少一格强 */
      const miss = Buffer.from('<svg width="' + cellW + '" height="' + cellH + '"><rect width="' + cellW + '" height="' + cellH + '" fill="#241010"/><text x="12" y="28" font-family="sans-serif" font-size="15" fill="#ffbbbb">frame missing</text></svg>');
      parts.push({ input: miss, left, top });
    }
    const c = labelColors(f.kind);
    const label = stamp(f.t) + (f.note ? '  ' + esc(f.note) : '') + (f.kind === 'cut' ? '  切' : f.kind === 'turn' ? '  变' : '');
    const svg = Buffer.from(
      '<svg width="' + cellW + '" height="' + LABEL_H + '">'
      + '<rect width="' + cellW + '" height="' + LABEL_H + '" fill="' + c.bg + '"/>'
      + '<text x="6" y="16" font-family="sans-serif" font-size="13" fill="' + c.fg + '">'
      + esc(label) + '</text></svg>',
    );
    parts.push({ input: svg, left, top: top + cellH });
  }
  const out = opts.out;
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await sharp({ create: { width: W, height: H, channels: 3, background: '#0b0b0b' } })
      .composite(parts)
      .png({ compressionLevel: 9 })
      .toFile(out);
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  }
  return { ok: true, out, width: W, height: H, cols, rows, cellW, cellH, err: '' };
}

/**
 * 给模型看的那一份：长边缩到 edge、压成 jpg。
 *
 * 为什么不是把 PNG 直接交出去：请求体里的图是 base64，体积乘 4/3 —— 一张 2~3MB 的
 * 图表正好落在很多网关的上限上，413 一来整轮对话就没了。缩到长边 1024、jpg 质量 78，
 * 实测同一张图从 2.8MB 掉到 120KB 上下，时间码照样看得清（字号 13 在 360px 格里
 * 缩到 1/2 还有 7px 高，够读数字）。
 *
 * 返回 { ok, out, bytes } —— 失败不抛：拿不到小图就退回原图，让上层那道上限去兜底，
 * 总比"因为压不了所以不给模型看"强。
 */
async function seeCopy(opts) {
  const sharp = opts.sharp;
  const edge = Math.max(320, Math.round(Number(opts.edge) || 1024));
  const src = opts.out;
  if (!sharp || !src) return { ok: false, out: src, bytes: 0, edge: 0, err: '没有 sharp' };
  const out = String(opts.dest || src).replace(/\.png$/i, '') + '-see.jpg';
  try {
    await sharp(src)
      /* 只给长边：宽高比跟图表一致，模型看到的版面和用户那张一模一样 */
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toFile(out);
    let bytes = 0;
    try { bytes = fs.statSync(out).size; } catch (e) { bytes = 0; }
    return { ok: true, out, bytes, edge, err: '' };
  } catch (e) {
    return { ok: false, out: src, bytes: 0, edge: 0, err: String((e && e.message) || e) };
  }
}

module.exports = { compose, seeCopy, gridFor, stamp, GAP, LABEL_H, NL };
