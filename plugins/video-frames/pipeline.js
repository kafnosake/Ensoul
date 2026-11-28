
/**
 * pipeline.js —— 一条主流程：探 -> 扫 -> 选 -> 抽 -> 拼。三条工具共用它，参数不同而已。
 *
 * 为什么单独一份：流程里每一步都可能半路失败（ffprobe 读不动、扫出 0 帧、抽帧全空、
 * 图表超标），失败的话术要统一成人话，让模型照着改参数。放在 index.js 里会把
 * 工具声明那一小段淹掉 —— 那个文件只该有「声明 + 装配」。
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const ff = require('./ff');
const detect = require('./detect');
const sheetMod = require('./sheet');

const NL = String.fromCharCode(10);

/** 图表上限：核心的 [[see:]] 通道单张 4MB，这里留一点余量 */
const SHEET_LIMIT = 3.5 * 1024 * 1024;

/**
 * 交给模型的**那一份副本**的长边（像素）。整张 PNG 只给人看，模型看压缩副本。
 *
 * 为什么这件事不能省：[[see:]] 走的是一张图转 base64 塞进请求体 —— 体积乘 4/3。
 * 一张 2200px 宽的图表 PNG 两三兆，转完就冲过不少网关的请求体上限，接口回 413，
 * 整轮对话当场断掉（用户看到的是"模型说到一半没了"）。长边 1024 + jpg 78 之后
 * 同一张图稳定在 100~200KB，时间码在缩过的格子里仍然读得清。
 */
const SEE_EDGE = 1024;

/** sharp 只在真要用它时 require（别人 clone 没装依赖时，抽帧这条路照样通） */
let sharpMod;
let sharpTried = false;
function sharp() {
  if (!sharpTried) {
    sharpTried = true;
    try { sharpMod = require('sharp'); } catch (e) { sharpMod = null; }
  }
  return sharpMod;
}

/** 上一次抽帧失败的原始原因：抽帧全失败时把它原样交出去，别让模型猜 */
let lastErr = '';

/** 工作区里的临时落点：.ensoul/tmp 已被 .gitignore 整个吞掉，看一眼就丢的东西住这儿 */
function tmpRoot(api) {
  return path.join(api.workspace, '.ensoul', 'tmp', 'video-frames');
}

function stampName() {
  return Date.now() + '-' + randomUUID();
}

/** 输入路径：认工作区相对路径与本机绝对路径两种（跟 image-tools 一个规矩） */
function resolveIn(api, p) {
  const raw = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return null;
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(api.workspace, raw);
}

function relTo(api, abs) {
  try {
    return path.relative(api.workspace, abs).split(path.sep).join('/');
  } catch (e) {
    return abs;
  }
}

/**
 * 文件名进路径之前先洗一遍。用**码点集合**而不是正则字符类：Windows 上
 * 反斜杠、斜杠、冒号这些都不能进文件名，而把它们写进正则就得层层转义 ——
 * 这个仓库行尾不统一，多一层反斜杠就多一个坏文件的机会。
 */
const BAD_NAME_CODES = new Set([92, 47, 58, 42, 63, 34, 60, 62, 124, 32]);
function safeName(s) {
  let out = '';
  for (const ch of String(s || '')) {
    out += BAD_NAME_CODES.has(ch.charCodeAt(0)) ? '_' : ch;
    if (out.length >= 40) break;
  }
  return out || 'clip';
}

/** 人类可读的时长：1:23 / 12:05 / 1:02:03 */
function humanDur(s) {
  const v = Math.max(0, Number(s) || 0);
  const h = Math.floor(v / 3600);
  const m = Math.floor((v - h * 3600) / 60);
  const sec = v - h * 3600 - m * 60;
  const p2 = (n) => (n < 10 ? '0' + n : String(n));
  if (h > 0) return h + ':' + p2(m) + ':' + p2(Math.round(sec));
  return m + ':' + p2(Math.round(sec));
}

function humanSize(b) {
  const n = Number(b) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

/** 扫描帧数上限：灰度帧是「一叠」不是「一股」，超了内存不好看 —— 长片自动降扫描帧率 */
const SCAN_MAX_FRAMES = 3000;

/** 抽帧：逐张 -ss 跳读，24 张两秒左右（整段解码会慢到几十秒） */
async function grabAll(file, picked, cellWidth, dir, onTick) {
  const out = [];
  for (let i = 0; i < picked.length; i++) {
    const p = picked[i];
    const target = path.join(dir, 'f' + String(i).padStart(3, '0') + '.png');
    const r = await ff.grabFrame(file, p.t, target, Math.round(cellWidth * 1.25));
    if (r.ok) out.push({ file: target, t: p.t, kind: p.kind, info: p.info });
    else lastErr = r.err;
    if (typeof onTick === 'function') onTick(i + 1, picked.length);
  }
  return out;
}

/** 图表超过上限就缩格子重拼：缩一点不影响判断，但模型那边是真吃不下超大的图 */
async function fitSheetSize(opts, limitBytes) {
  let r = await sheetMod.compose(opts);
  let cell = Number(opts.cellWidth) || 360;
  let round = 0;
  while (r.ok && round < 3) {
    let size = 0;
    try { size = fs.statSync(r.out).size; } catch (e) { break; }
    if (size <= limitBytes) break;
    cell = Math.max(120, Math.round(cell * 0.75));
    round += 1;
    r = await sheetMod.compose(Object.assign({}, opts, { cellWidth: cell }));
  }
  return r;
}

/** 只报底细、不抽帧：想知道「这片子多长、值不值得抽」时用它，比抽帧快得多 */
function reportOnly(api, src, info) {
  const lines = [
    t('素材：') + relTo(api, src),
    t('时长 ') + humanDur(info.duration) + t(' · 画面 ') + info.width + 'x' + info.height
      + t(' · ') + info.fps.toFixed(2) + ' fps',
    t('约 ') + info.frames + t(' 帧 · 编码 ') + (info.codec || '?')
      + t(' · 封装 ') + (info.format || '?') + t(' · ') + humanSize(info.sizeBytes),
  ];
  lines.push(info.hasAudio ? t('有音轨。') : t('没有音轨。'));
  if (info.animated) lines.push(t('动图（GIF / APNG），可用 video_frames 生成带时间码的联系表。'));
  return lines.join(NL);
}

/**
 * 回执：模型照着念就对了，所以时间码、为什么选这一帧、变化多大全写进来。
 * 一份说不清的回执，会让模型对着图表瞎猜 —— 那还不如不给它看。
 */
function receipt(api, src, info, planned, made, frameCount, see) {
  const picked = planned.picked;
  const turns = picked.filter((p) => p.kind === 'turn');
  const cuts = picked.filter((p) => p.kind === 'cut');
  const lines = [];
  lines.push(t('看完了 ') + relTo(api, src) + t('：') + humanDur(info.duration)
    + t(' · ') + info.width + 'x' + info.height + t(' · ') + info.fps.toFixed(2) + ' fps');
  lines.push(t('拼成一张图：') + relTo(api, made.out) + t('（') + made.cols + 'x' + made.rows + t(' 格，')
    + made.width + 'x' + made.height + t(' 像素，每格底下标着时间码）')
    + (see && see.ok && see.out !== made.out
      ? t('；交给你看的是按长边 ') + see.edge + t(' 压过的那一份（') + Math.round(see.bytes / 1024) + t(' KB），内容一样，图省请求体 ')
      : ''));
  lines.push(t('取帧 ') + frameCount + t(' 张：匀速 ') + (picked.length - turns.length - cuts.length)
    + t(' 张，转折 ') + turns.length + t(' 张，硬切 ') + cuts.length + t(' 张')
    + (planned.droppedTicks ? t('；超过上限砍掉了 ') + planned.droppedTicks + t(' 张匀速帧') : '') + '。');

  const hot = cuts.concat(turns).sort((a, b) => a.t - b.t);
  if (hot.length) {
    lines.push(t('画面明显变化的位置（这些就是自动补进来的转折帧）：'));
    for (const p of hot.slice(0, 20)) {
      const i = p.info || {};
      const seg = [sheetMod.stamp(p.t)];
      if (p.kind === 'cut') seg.push(t('硬切（') + Math.round(i.ratio || 0) + t('% 的像素变了）'));
      else seg.push(t('变化 ') + Math.round(i.ratio || 0) + '%');
      if (i.from != null && i.to != null) {
        seg.push(t('事件区间 ') + sheetMod.stamp(i.from) + '-' + sheetMod.stamp(i.to));
      }
      lines.push('  · ' + seg.join(' · '));
    }
  } else {
    lines.push(t('整段没有超过门槛的画面变化（画面是平的）—— 匀速帧就是全部信息。'));
  }

  lines.push('');
  lines.push(t('画面就在上面那张图里，直接看它，不用再 read_image。'));
  lines.push(t('要更细：带上 interval（更小）或 threshold（更小）再来一次；只想看某一段就给 start / end 秒。'));
  return lines.join(NL);
}

/**
 * 只要一张（封面 / 末帧 / 指定秒）。
 * 单独一条路：不扫画面、不拼图，一次 ffmpeg 就完事 —— 要封面图时不该等整套流程。
 */
async function grabOne(api, src, info, args, panelId, done) {
  const t0 = Math.max(0, Math.min(info.duration > 0 ? info.duration - 0.05 : 0, Number(args && args.at) || 0));
  const cw = Number(args && args.cell_width);
  const width = Number.isFinite(cw) ? Math.round(cw) : Math.max(120, Math.round(Number(api.param('cell_width')) || 360));
  const outRaw = String((args && args.out) || '').trim();
  const out = outRaw
    ? resolveIn(api, outRaw)
    : path.join(tmpRoot(api), safeName(path.basename(src, path.extname(src))) + '-' + stampName() + '.png');
  try { fs.mkdirSync(path.dirname(out), { recursive: true }); } catch (e) { /* 目录已存在 */ }
  const r = await ff.grabFrame(src, t0, out, width);
  done();
  if (!r.ok) return t('抽这一帧失败了：') + r.err;
  try { if (panelId && api.live) api.live.image(panelId, out); } catch (e) { /* 界面不在不影响结果 */ }
  return t('取到了 ') + relTo(api, src) + t(' 在 ') + sheetMod.stamp(t0) + t(' 的那一帧：')
    + relTo(api, out) + NL + '[[see: ' + out + ']]';
}

/**
 * 主流程。三条工具共用它，参数不同而已。
 * 每一步都能半路失败，失败信息一律是人话 —— 模型好照着改参数。
 */
async function runPipeline(api, args, ctx, opts) {
  const o = opts || {};
  const src = resolveIn(api, args && args.path);
  if (!src) return t('得给 path：视频或 GIF 在工作区里的路径（也可以给本机绝对路径）。');
  if (!fs.existsSync(src)) return t('找不到这个文件：') + String(args && args.path);
  let st;
  try { st = fs.statSync(src); }
  catch (e) { return t('读不到文件信息：') + String((e && e.message) || e); }
  if (!st.isFile()) return String(args && args.path) + t(' 是个目录，不是文件 —— 要给具体某个视频或 GIF。');

  /* 依赖先探一遍：不在就直说，别让模型对着 ENOENT 乱猜 */
  if (!(await ff.haveBin('ffprobe'))) {
    return t('本机找不到 ffprobe，读不了视频。ffmpeg / ffprobe 装上（一般在同一份安装包里）之后再来。');
  }
  if (!(await ff.haveBin('ffmpeg'))) {
    return t('本机找不到 ffmpeg，抽不了帧。装上之后再来。');
  }

  const panelId = ctx && ctx.panelId;
  const liveKey = 'video-frames';
  /* 慢活要在对话里看得见：进度条 + 当前在第几步（摆一下就走，界面不在也不影响结果） */
  const say = (label, note, percent) => {
    try { if (panelId && api.live) api.live.show(panelId, { key: liveKey, label, note, percent }); }
    catch (e) { /* 界面不在不该让这次调用失败 */ }
  };
  const done = () => {
    try { if (panelId && api.live) api.live.hide(panelId, liveKey); } catch (e) { /* 同上 */ }
  };

  try {
    say(t('读片头信息'), path.basename(src), null);
    const info = await ff.probe(src);
    const dur = Number(info.duration) || 0;
    if (o.probeOnly) { done(); return reportOnly(api, src, info); }
    if (!(dur > 0)) {
      return t('这段素材量不出时长（ffprobe 没给出 duration），没法按时间轴抽帧。')
        + t('换一份带时间轴的封装（mp4 / mov / webm）再来。');
    }

    /* 封面 / 末帧这种"只要一张"的请求走单独一条路，不用扫也不用拼图 */
    if (o.single) return await grabOne(api, src, info, args, panelId, done);

    const maxFrames = Math.max(2, Math.round(Number(args && args.max_frames) || api.param('max_frames') || 24));
    const from = Math.max(0, Math.min(dur - 0.05, Number(args && args.start) || 0));
    const toRaw = Number(args && args.end);
    const to = toRaw > 0 ? Math.min(dur, Math.max(from + 0.05, toRaw)) : dur;
    const span = Math.max(0.05, to - from);

    /* 间隔：没给就按参数来；片长太长自动放宽（不然十分钟按 1 秒抽是 600 张） */
    let interval = Number(args && args.interval) || 0;
    const autoInterval = !(interval > 0);
    if (autoInterval) interval = Math.max(0.1, Number(api.param('default_interval')) || 1);
    if (autoInterval && span / interval > maxFrames) interval = Math.max(0.1, span / maxFrames);
    const threshold = Number(args && args.threshold) > 0
      ? Number(args.threshold)
      : Math.max(0.2, Number(api.param('default_threshold')) || 3);
    const cutRatio = Number(args && args.cut_ratio) > 0 ? Number(args.cut_ratio) : 45;

    /* 扫描帧率：想抓的东西越短越要扫得密；总帧数得夹在预算里 */
    let scanFps = Math.min(Number(api.param('max_scan_fps')) || 10, Math.max(2, info.fps > 0 ? info.fps : 10), 30);
    if (span * scanFps > SCAN_MAX_FRAMES) scanFps = Math.max(1, SCAN_MAX_FRAMES / span);

    say(t('扫描画面变化'), t('按 ') + scanFps.toFixed(1) + t(' 帧/秒 比相邻帧 · ') + humanDur(span), 15);
    const scan = await ff.scanFrames(src, scanFps, 96, from, span, info.height / (info.width || 1));
    const diff = detect.scanDiff(scan);

    const planned = detect.plan({
      scan, diff, duration: span, offset: from,
      interval, threshold, cutRatio, maxFrames,
    });
    if (!planned.picked.length) return t('一帧都没选出来 —— 这段素材可能解码不出画面。');

    const cellWidth = Math.max(120, Math.round(Number(args && args.cell_width) || api.param('cell_width') || 360));
    const base = safeName(path.basename(src, path.extname(src))) + '-' + stampName();
    const dir = path.join(tmpRoot(api), base);
    fs.mkdirSync(dir, { recursive: true });

    say(t('抽 ') + planned.picked.length + t(' 张关键帧'), path.basename(src), 40);
    const frames = await grabAll(src, planned.picked, cellWidth, dir, (i, n) => {
      say(t('抽 ') + n + t(' 张关键帧'), t('第 ') + i + '/' + n, 40 + Math.round((i / n) * 40));
    });
    if (!frames.length) return t('抽帧全失败了。ffmpeg 给的原因是：') + lastErr;

    if (o.sheet === false) {
      done();
      return t('抽好了 ') + frames.length + t(' 张，在 ') + relTo(api, dir) + t(' 里（一张张看就用 read_image）。');
    }

    say(t('拼图表'), t('带时间码，共 ') + frames.length + t(' 格'), 85);
    const outRaw = String((args && args.out) || '').trim();
    const sheetAbs = outRaw ? resolveIn(api, outRaw) : path.join(tmpRoot(api), base + '.png');
    const sp = sharp();
    if (!sp) {
      done();
      return t('本机没有 sharp，拼不了带时间码的图表 —— 但帧都抽好了（') + relTo(api, dir)
        + t('），用 read_image 一张张看吧。装上依赖（npm i）之后就有图表了。');
    }
    const made = await fitSheetSize({
      sharp: sp, frames, cellWidth,
      cols: Number(args && args.cols) || 0,
      srcWidth: info.width, srcHeight: info.height,
      out: sheetAbs,
    }, SHEET_LIMIT);
    const seeEdge = Math.max(320, Math.round(Number(api.param('see_edge')) || SEE_EDGE));
    if (!made.ok) { done(); return t('拼图失败：') + made.err; }

    /**
     * 交给模型的那一份单独压一遍 —— **绝对不能把整张 PNG 塞进 [[see:]]**。
     * 那条通道是把图转成 base64 放进请求体的：2200px 宽的 PNG 转完四兆多，
     * 不少模型网关当场回 413，整轮对话直接死掉（模型连话都说不出来）。
     * 模型要的只是"第几秒发生了什么"，长边 1024 的 jpg 完全够。
     */
    const see = await sheetMod.seeCopy({
      sharp: sp, out: made.out, edge: seeEdge, dest: sheetAbs,
    });
    done();

    /* 图挂进这一轮：用户能直接看见（整张大的），模型看的是压过的那一份 */
    try { if (panelId && api.live) api.live.image(panelId, made.out); } catch (e) { /* 界面不在不影响结果 */ }

    return receipt(api, src, info, planned, made, frames.length, see)
      + NL + '[[see: ' + see.out + ']]';
  } catch (e) {
    done();
    return t('看片失败：') + String((e && e.message) || e);
  }
}

module.exports = { runPipeline, reportOnly, receipt, hasSharp: () => !!sharp() };
