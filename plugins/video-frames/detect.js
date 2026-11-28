/**
 * detect.js —— 只算数，不碰文件和进程：一叠灰度小帧 -> 选片计划。
 *
 * 这里做的事说清就三行：
 *   1. 相邻两帧差多少（逐像素、缩到 96 宽，够看形状在不在动）；
 *   2. 按间隔先铺一批「匀速帧」；
 *   3. 在两个匀速帧之间找**变化最猛的那一帧**塞进去 —— 那就是转折帧。
 *
 * 为什么转折帧不能只用"有没有超过阈值"判断：一次 0.3 秒的闪光、一次翻页、
 * 一次角色出场，全都夹在两个匀速帧中间，光按秒数抽会整段漏掉。而"变化最猛的那一帧"
 * 一定落在事件发生的位置上（画面刚变的瞬间差异最大，之后趋于稳定），所以挑峰值
 * 比挑"第一帧超标的"更能抓住事件本身。
 *
 * 两个量都是百分比，便于人读：
 *   mean  平均绝对差 / 255 —— 整幅画面"整体变亮了 / 变了色调"这种它涨得快；
 *   ratio 变化像素占比 —— 只有一小块在动时它才说得准（角色走过画面就靠这个）。
 * 判"算不算变"用 ratio（对局部动作敏感），报给人看时两个都给。
 */

/** 帧与帧之间"这个像素算变了"的灰度门槛（0-255）—— 低于它的多半是压缩噪点 */
const PIX_DELTA = 16;

/** 两帧之间的差异：均值、变化像素占比、以及变化发生在画面哪一块 */
function diffOf(a, b) {
  let sum = 0;
  let hit = 0;
  let minX = 1e9;
  let minY = 1e9;
  let maxX = -1;
  let maxY = -1;
  const n = a.length;
  for (let i = 0; i < n; i++) {
    const d = a[i] > b[i] ? a[i] - b[i] : b[i] - a[i];
    if (!d) continue;
    sum += d;
    if (d >= PIX_DELTA) hit += 1;
  }
  return { sum, hit, n, minX, minY, maxX, maxY };
}

/**
 * 差异 + 变化区域的外框。外框只在真的变了的地方算，所以它回答"动的在哪"：
 * 整幅硬切是满框，右下角一个 UI 数字跳动就是一小块 —— 后者常常正是要看的东西。
 */
function diffBoxed(a, b, W) {
  let sum = 0;
  let hit = 0;
  const n = a.length;
  let x0 = W;
  let y0 = 1e9;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0; i < n; i++) {
    const d = a[i] > b[i] ? a[i] - b[i] : b[i] - a[i];
    if (!d) continue;
    sum += d;
    if (d < PIX_DELTA) continue;
    hit += 1;
    const x = i % W;
    const y = (i - x) / W;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return {
    mean: (sum / n / 255) * 100,
    ratio: (hit / n) * 100,
    hit,
    box: hit ? { x0, y0, x1, y1 } : null,
  };
}

/**
 * 把整叠帧扫一遍，得到"每一帧相对前一帧变了多少"。
 * 返回的 d[i] 是第 i 帧（i>=1）相对第 i-1 帧的差异，d[0] 恒为空。
 */
function scanDiff(scan) {
  const W = scan.width;
  const frames = scan.frames;
  const d = new Array(frames.length);
  d[0] = { mean: 0, ratio: 0, hit: 0, box: null };
  for (let i = 1; i < frames.length; i++) d[i] = diffBoxed(frames[i - 1], frames[i], W);
  return d;
}

/** 时间轴 -> 第几帧。扫描是均匀重采样的，所以直接乘，别去查表 */
function frameAt(t, scanFps, total) {
  const i = Math.round(Number(t) * Number(scanFps));
  if (!Number.isFinite(i)) return 0;
  return Math.max(0, Math.min(total - 1, i));
}

/**
 * 找一段区间里的"事件"：连续高变化的那几小段，每段取峰值那一帧。
 * 一段结束后要空一小会儿才算断（gap 帧），否则一个持续 3 秒的镜头运动会被切成几十段。
 */
function burstsBetween(diff, from, to, thresholdRatio, gapFrames) {
  const out = [];
  let run = null;
  let quiet = 0;
  const end = Math.min(to, diff.length - 1);
  for (let i = Math.max(1, from); i <= end; i++) {
    const dd = diff[i];
    if (dd && dd.ratio >= thresholdRatio) {
      if (!run) run = { start: i, end: i, peak: i, peakRatio: dd.ratio, peakMean: dd.mean, box: dd.box };
      else {
        run.end = i;
        if (dd.ratio > run.peakRatio) {
          run.peak = i;
          run.peakRatio = dd.ratio;
          run.peakMean = dd.mean;
          run.box = dd.box;
        }
      }
      quiet = 0;
      continue;
    }
    if (run) {
      quiet += 1;
      if (quiet >= gapFrames) {
        out.push(run);
        run = null;
        quiet = 0;
      }
    }
  }
  if (run) out.push(run);
  return out;
}

/**
 * 选片计划：匀速帧 + 转折帧，去重、排序、按预算收。
 *
 * 预算满了先扔匀速帧 —— 转折帧是这次调用真正想看的东西（用户要的就是它），
 * 匀速帧只是"全程长什么样"的底子，少几张不影响看懂。
 */
function plan(opts) {
  const scan = opts.scan;
  const diff = opts.diff;
  const dur = Number(opts.duration) || 0;
  /** 这一段在整片里的起点：报出去的时间码必须是整片里的时间，用户才跳得准 */
  const offset = Math.max(0, Number(opts.offset) || 0);
  const fps = Number(scan.fps) || 10;
  const interval = Math.max(0.05, Number(opts.interval) || 1);
  const threshold = Math.max(0.01, Number(opts.threshold) || 3);
  const cutRatio = Math.max(threshold, Number(opts.cutRatio) || 45);
  const maxFrames = Math.max(2, Math.round(Number(opts.maxFrames) || 30));
  /** 两个选中的时刻靠得太近就只留一个：1 秒间隔的片子里，0.1 秒两张就是重复 */
  const minGap = Math.min(0.5, interval / 2);
  const gapFrames = Math.max(2, Math.round(fps * 0.4));

  const picked = [];
  const push = (t, kind, info) => {
    /* 先夹进这一段的长度，再加上整片偏移 —— 这两个数不是一回事，别合并成一句 */
    const time = offset + Math.max(0, Math.min(Math.max(0, dur - 0.001), t));
    const near = picked.find((p) => Math.abs(p.t - time) < minGap);
    if (near) {
      /* 同一个位置两种身份撞上了：转折 / 硬切比匀速重要，把它升级，不新增一条 */
      const rank = { tick: 0, turn: 1, cut: 2 };
      if (rank[kind] > rank[near.kind]) {
        near.kind = kind;
        near.info = info || near.info;
      }
      return;
    }
    picked.push({ t: time, kind, info: info || null });
  };

  const ticks = [];
  for (let t = 0; t < Math.max(0.02, dur - 0.02); t += interval) ticks.push(t);
  if (!ticks.length) ticks.push(0);
  for (const t of ticks) push(t, 'tick', null);

  /* 转折帧：相邻两个匀速帧之间各找一遍，外加片尾后面那一小段（最后一帧到片尾常常有动作） */
  const marks = ticks.concat([Math.max(0, dur)]);
  for (let k = 1; k < marks.length; k++) {
    const a = frameAt(marks[k - 1], fps, scan.frames.length);
    const b = frameAt(marks[k], fps, scan.frames.length);
    if (b <= a) continue;
    for (const run of burstsBetween(diff, a + 1, b, threshold, gapFrames)) {
      const kind = run.peakRatio >= cutRatio ? 'cut' : 'turn';
      push(run.peak / fps, kind, {
        ratio: run.peakRatio,
        mean: run.peakMean,
        box: run.box,
        from: offset + run.start / fps,
        to: offset + run.end / fps,
      });
    }
  }

  picked.sort((x, y) => x.t - y.t);

  let droppedTicks = 0;
  while (picked.length > maxFrames) {
    /* 从后往前扔匀速帧：留着前面的（开场）与转折，砍中段的重复底子 */
    let idx = -1;
    for (let i = picked.length - 1; i >= 0; i--) {
      if (picked[i].kind === 'tick') {
        idx = i;
        break;
      }
    }
    if (idx < 0) break;
    picked.splice(idx, 1);
    droppedTicks += 1;
  }
  return { picked, droppedTicks, minGap };
}

/** 时间 -> mm:ss.cc（报告里每一行都用它，模型和我看的是同一个数） */
function stamp(t) {
  const s = Math.max(0, Number(t) || 0);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  const p2 = (x) => (x < 10 ? '0' + x : String(x));
  const cc = Math.round(rest * 100);
  const ss = Math.floor(cc / 100);
  return p2(m) + ':' + p2(ss) + '.' + p2(cc % 100);
}

module.exports = { PIX_DELTA, diffOf, diffBoxed, scanDiff, frameAt, burstsBetween, plan, stamp };