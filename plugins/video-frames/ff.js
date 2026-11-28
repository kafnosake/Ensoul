/**
 * ff.js —— 外部进程那一层：调 ffprobe / ffmpeg，把视频读成「一叠灰度小图」或「某个时刻的一张图」。
 *
 * 为什么要有这一层：剩下三份文件（detect / sheet / index）里一行 spawn 都不该出现。
 * 调外部进程的坑全在这儿：Windows 下别开窗口、stderr 会一直喷日志得截、
 * 二进制帧流要从 stdout 一段段拼（分块的边界不一定对齐整帧）。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * 跑一个外部命令，把 stdout 整份收进 Buffer。
 *
 * 直接 spawn、不走 shell：路径里带空格、带中文、带 & 都不会被拆成两条命令
 * （这个项目里已经踩过一次：用 shell 拼命令，文件名里的 & 把命令截断了）。
 */
function cap(bin, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, out: Buffer.alloc(0), err: String((e && e.message) || e), code: -1 });
      return;
    }
    const bufs = [];
    let err = '';
    child.stdout.on('data', (d) => bufs.push(d));
    child.stderr.on('data', (d) => {
      err += String(d);
      /* ffmpeg 的日志可以刷到几 MB，只留尾巴：真正的原因总在最后 */
      if (err.length > 8000) err = err.slice(-8000);
    });
    child.on('error', (e) => {
      resolve({ ok: false, out: Buffer.alloc(0), err: String((e && e.message) || e), code: -1 });
    });
    child.on('close', (code) => {
      resolve({ ok: code === 0, out: Buffer.concat(bufs), err, code });
    });
  });
}

/** 这个命令在不在。模型和环境都靠它：不在就直说，别让它对着 ENOENT 猜 */
async function haveBin(bin) {
  const r = await cap(bin, ['-version']);
  return r.ok;
}

function rate(s) {
  const parts = String(s || '0/1').split('/');
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!b) return 0;
  const v = a / b;
  return Number.isFinite(v) ? v : 0;
}

/**
 * 读一个视频 / 动图的底细。
 *
 * 三件必须兜住的事：
 *   1. 动图（GIF / APNG）没有音轨、fps 常常是算出来的，nb_frames 可能为 0 —— 只能拿时长推；
 *   2. 有些容器 format.duration 缺失（裸 H.264），得退回流上的 duration；
 *   3. 推不出来就假定 25fps：宁可按 25 抽，也别让整条链路因为一个缺失字段停摆。
 */
async function probe(file) {
  const r = await cap('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (!r.ok) throw new Error('ffprobe 读不动这个文件：' + String(r.err || '').slice(-400));
  let j;
  try {
    j = JSON.parse(r.out.toString('utf8'));
  } catch (e) {
    throw new Error('ffprobe 输出不是合法 JSON（这个文件大概是坏的）：' + String(r.err || '').slice(-300));
  }
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const v = streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('这个文件里没有视频流 —— 音频、图片以外的容器都会是这样。');
  const fmt = (j.format && j.format.format_name) || '';
  const dur = Number((j.format && j.format.duration) || v.duration || 0) || 0;
  const nb = Number(v.nb_frames) || 0;
  let fps = nb && dur ? nb / dur : 0;
  if (!fps) fps = rate(v.r_frame_rate) || rate(v.avg_frame_rate) || 0;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) fps = 25;
  const frames = nb || (dur ? Math.round(dur * fps) : 0);
  return {
    width: Number(v.width) || 0,
    height: Number(v.height) || 0,
    fps,
    duration: dur,
    frames,
    codec: v.codec_name || '',
    format: fmt,
    animated: /gif|apng/.test(fmt) || /gif|apng/.test(v.codec_name || ''),
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
    sizeBytes: Number((j.format && j.format.size) || 0) || 0,
  };
}

/**
 * 把整段视频缩成「一叠很小的灰度帧」，用来找画面什么时候变。
 *
 * 为什么是灰度、为什么是 96 宽：这一步的用途只有「两帧差多少」——颜色和细节都不需要，
 * 只需要形状在动。96x54 一帧才 5KB，十分钟的视频按 10fps 扫完也就 3000 帧、几百毫秒。
 * 换成彩色全分辨率，光是把帧搬进内存就要几十秒，而这个工具天生要在对话里等着用。
 *
 * 输出按 `fps` 重采样（不是原始帧率）：原片 60fps 也没必要逐帧比，10fps 已经能抓到硬切。
 */
async function scanFrames(file, fps, width, from, span, srcRatio) {
  const W = Math.max(16, Math.round(Number(width) || 96));
  /**
   * 高度**自己算定**，不能让 ffmpeg 的 -2 去猜。
   *
   * 以前靠「总字节能被 W*H 整除」反推：H 从 2 往上试，而 2 永远整除（减半的尺寸照样整除），
   * 于是每帧被当成 192 字节的碎条 —— 相邻帧差异全是噪声，真硬切只算出 26%、
   * 两帧小抖动反倒 46%，标签整个串了。现在按源片比例算、取偶数，反推只剩一次除法。
   */
  const ratio = Number(srcRatio) > 0 ? Number(srcRatio) : 9 / 16;
  const H = Math.max(2, Math.round((W * ratio) / 2) * 2);
  const pre = ['-v', 'error'];
  /* 只看某一段时先把读头跳过去（-ss 在 -i 前面是跳读），再用 -t 限定扫多久 */
  const t0 = Math.max(0, Number(from) || 0);
  if (t0 > 0) pre.push('-ss', String(Math.round(t0 * 1000) / 1000));
  pre.push('-i', file);
  const spanSec = Number(span) || 0;
  if (spanSec > 0) pre.push('-t', String(Math.round(spanSec * 1000) / 1000));
  const r = await cap('ffmpeg', pre.concat([
    '-an',
    '-vf', 'fps=' + fpss(fps) + ',scale=' + W + ':' + H + ':flags=fast_bilinear,format=gray',
    '-f', 'rawvideo',
    '-pix_fmt', 'gray',
    '-',
  ]));
  if (!r.ok) throw new Error('扫描画面失败：' + String(r.err || '').slice(-400));
  const total = r.out.length;
  if (!total) throw new Error('扫出来 0 帧 —— 这个文件可能没有可解码的画面。');
  /* 高度是上面算定的，这里只做一次除法；除不尽说明取到的是半帧，宁可报错也别拿碎帧去比 */
  const size = W * H;
  if (total < size) throw new Error('扫出来不到一帧（收到 ' + total + ' 字节，一帧 ' + size + '）—— 这个文件可能不是逐帧可解的。');
  const n = Math.floor(total / size);
  const frames = [];
  for (let i = 0; i < n; i++) frames.push(r.out.subarray(i * size, (i + 1) * size));
  return { frames, width: W, height: H, fps: Number(fps) || 10 };
}

/** fps 得写成干净的数字：ffmpeg 不认 12.000000000000002 */
function fpss(v) {
  const n = Math.max(0.01, Number(v) || 10);
  return String(Math.round(n * 1000) / 1000);
}

/**
 * 取某一时刻的一张图，存成 PNG。
 *
 * `-ss` 放在 `-i` 前面是**跳着读**（快），而 ffmpeg 2.1 之后默认带 accurate_seek，
 * 所以定位照样精确到帧 —— 一条 40 分钟的视频取 20 张，是一百多毫秒的事；
 * 反过来整段解码（`-ss` 放后面）就得几十秒，慢活的代价全落在对话里。
 */
async function grabFrame(file, seconds, outPath, width) {
  const t = Math.max(0, Number(seconds) || 0);
  const args = ['-y', '-v', 'error'];
  if (t > 0) args.push('-ss', String(Math.round(t * 1000) / 1000));
  args.push('-i', file, '-an', '-frames:v', '1');
  if (width > 0) args.push('-vf', 'scale=' + Math.round(width) + ':-2:flags=lanczos');
  args.push(outPath);
  const r = await cap('ffmpeg', args);
  if (!r.ok) return { ok: false, err: String(r.err || '').slice(-300) };
  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    return { ok: false, err: '取到 0 字节（' + t.toFixed(2) + 's 可能已经到片尾）' };
  }
  return { ok: true, err: '' };
}

module.exports = { cap, haveBin, probe, scanFrames, grabFrame, fpss };
