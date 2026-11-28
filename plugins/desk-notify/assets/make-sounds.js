/**
 * 在本目录生成短促、无混响的完成提示音（*.wav）。
 * 音色由正弦基频、泛音与指数衰减包络合成。
 *
 * 跑法（纯 Node，不引任何依赖）：
 *   node plugins/desk-notify/assets/make-sounds.js
 *
 * 产物是**二进制 wav**，所以写入只能走脚本；脚本本身（这个文件）是源，改它。
 * 改完音色要重跑一次才出新 wav。
 */
const fs = require('fs');
const path = require('path');

const SR = 44100;
/**
 * 低通处理前的归一化峰值约为 -16 dBFS。
 */
const PEAK = 0.16;

/** 写一个 16bit 单声道 PCM wav；data 是 Float32Array（-1..1） */
function writeWav(file, data) {
  const n = data.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // 单声道
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, data[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
  return (n / SR).toFixed(3);
}

/**
 * 一个音：正弦基频 + 几个泛音，指数衰减。
 * attack 4ms 是为了不出现"咔"的一声（直接从振幅 0 跳到满会削出一声爆音）。
 */
function voice(t, freq, t0, dur, tau, partials) {
  const x = t - t0;
  if (x < 0 || x > dur) return 0;
  let s = 0;
  for (let i = 0; i < partials.length; i++) {
    const ratio = partials[i][0];
    const amp = partials[i][1];
    // 泛音给一点相位偏移，避免所有分量在 t=0 同时叠成一个尖峰
    s += amp * Math.sin(2 * Math.PI * freq * ratio * x + (ratio > 1 ? 0.9 * ratio : 0));
  }
  const env = Math.exp(-x / tau) * (x < 0.004 ? x / 0.004 : 1);
  return s * env;
}

/** 把一堆 note 混成一条轨，归一化到 PEAK，头尾各削一小段避免边界咔哒 */
function mix(notes, total) {
  const n = Math.ceil(total * SR);
  const out = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let s = 0;
    for (const nt of notes) s += voice(t, nt.freq, nt.t0, nt.dur, nt.tau, nt.partials);
    // 尾巴 12ms 线性收到 0
    const tail = total - t;
    if (tail < 0.012) s *= Math.max(0, tail / 0.012);
    out[i] = s;
    if (Math.abs(s) > peak) peak = Math.abs(s);
  }
  const g = peak > 0 ? PEAK / peak : 0;
  for (let i = 0; i < n; i++) out[i] *= g;
  lowpass(out, 3200);
  return out;
}

/**
 * 一阶低通（RC 型）。
 *
 * 为什么加：纯正弦叠几个泛音在频谱上是"干净"的，但听感偏尖锐、偏电子 ——
 * 真实的钟/铃/木琴在高频是**衰减很快**的，能量集中在 3~4k 以下。
 * 直接把 3.2k 以上压掉，听感立刻就"木"了，不再像电子表。
 * 一阶（-6dB/倍频程）足够了，二阶会把 attack 那一下也削钝，听起来发闷。
 */
function lowpass(buf, cutoff) {
  const rc = 1 / (2 * Math.PI * cutoff);
  const dt = 1 / SR;
  const a = dt / (rc + dt);
  let prev = 0;
  for (let i = 0; i < buf.length; i++) {
    prev = prev + a * (buf[i] - prev);
    buf[i] = prev;
  }
}

/** 以基音为主，加入少量二次和三次谐波。 */
const CLEAN = [
  [1, 1],
  [2, 0.12],
  [3, 0.03],
];

/** soft 使用 E5 到 B5 的上行纯五度。 */
const soft = [
  { freq: 659.25, t0: 0, dur: 0.5, tau: 0.15, partials: CLEAN },
  { freq: 987.77, t0: 0.1, dur: 0.5, tau: 0.13, partials: CLEAN },
];

/** bell：单个钟音，非谐和泛音比（1 : 2.76 : 5.4），尾巴长一点，安静。
 *  基频用 G5(784) —— 比第一版的 C6(1046) 低，长尾才不会发亮发刺。 */
const bell = [
  {
    freq: 783.99,
    t0: 0,
    dur: 1.3,
    tau: 0.38,
    partials: [
      [1, 1],
      [2.76, 0.22],
      [5.4, 0.07],
      [8.93, 0.03],
    ],
  },
];

/** chime：三音快速上行琶音（G5 B5 D6），清亮一点的选择 */
const chime = [
  { freq: 783.99, t0: 0, dur: 0.6, tau: 0.2, partials: CLEAN },
  { freq: 987.77, t0: 0.085, dur: 0.6, tau: 0.2, partials: CLEAN },
  { freq: 1174.66, t0: 0.17, dur: 0.7, tau: 0.22, partials: CLEAN },
];

/** pop：极短一声，适合"不想被声音占用注意力"的人。比第一版低一档，不那么"哔"。 */
const pop = [
  { freq: 880.0, t0: 0, dur: 0.16, tau: 0.045, partials: [[1, 1], [2, 0.12]] },
];

const JOBS = [
  ['done-soft.wav', soft, 0.62],
  ['done-bell.wav', bell, 1.32],
  ['done-chime.wav', chime, 0.9],
  ['done-pop.wav', pop, 0.18],
];

const dir = __dirname;
for (const [name, notes, total] of JOBS) {
  const len = writeWav(path.join(dir, name), mix(notes, total));
  console.log(name, len + 's');
}
