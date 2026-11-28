/**
 * 终端「回放快照 + 实时增量」的对齐闸 —— **纯逻辑**，不碰 React / xterm（自检脚本能直接跑）。
 *
 * ── 终端快照与增量输出的回放顺序 ──────────────────────────────────
 *
 * 界面重开一个**正在输出**的终端时，两路数据是并行的：
 *   A. `term:data` 增量广播（一直流过来，不等谁）；
 *   B. `term:start` / `term:restart` 的 await 回执（带一段 raw 快照 + 尺寸）。
 *
 * 原来的写法是「增量到了就直接 `term.write()`，回执到了就 `clear()` + 重放快照」。
 * 于是 B 到达之前的那几段 A 会被随后的清屏抹掉 —— 用户看到的是
 * "重开之后最后一行没了"。反过来若先重放再补写，快照结尾那几段又会被写第二遍。
 *
 * ── 划线靠的是序号 ─────────────────────────────────────────────────────
 *
 * 主进程每 `push` 一段输出就给会话的 `seq` +1，并在两处带出来：
 *   · `term:data` 广播里 `seq`（这一段是第几号）；
 *   · 启动 / 重开 / 读取回执里 `seqAt`（**那段 raw 覆盖到第几号**）。
 *
 * 闸的规矩只有三条，都在 `decide` 里：
 *   · 快照还没到 → `buffer`（一个字都不许往 xterm 写，写了也会被清屏抹掉）；
 *   · 快照到了 → `seq > seqAt` 的 `write`（补写），`seq <= seqAt` 的 `drop`（快照里已有）。
 *
 * 另外还挡一类脏数据：重开 = 同一个面板 id 换一份新会话，旧进程迟到的增量
 * 带着旧 `instanceAt`，对不上就整条丢掉（跟 `term:exit` 那条同一个规矩）。
 */

/** 一段输出增量。`seq` / `instanceAt` 缺省时按"老版本主进程"处理（见 decide） */
export interface TermChunk {
  data: string;
  seq?: number;
  instanceAt?: number;
}

/** 一次快照回执里闸需要的那几样 */
export interface TermSnapshot {
  /** 快照正文（原始字节流，含转义序列） */
  text: string;
  /** 这段 text 覆盖到第几号输出；缺省 = 主进程没给号 */
  seqAt?: number;
  /** 这份会话的实例号；缺省时沿用闸当前认的那一份 */
  instanceAt?: number;
  /** 写快照之前要不要先清屏（默认 true —— 重挂时旧屏幕不该留着） */
  clear?: boolean;
}

/** 一段增量的处置：攒着 / 写进去 / 丢掉 */
export type ReplayDecision = 'buffer' | 'write' | 'drop';

/**
 * 单看一段增量该怎么处置。
 *
 * @param settled      快照到没到（false = 还没到，只能攒）
 * @param seq          这一段的序号（undefined = 主进程没给）
 * @param seqAt        快照截止序号（undefined = 主进程没给）
 * @param instanceAt   这一段的实例号（undefined = 主进程没给）
 * @param wantInstance 界面此刻盯的那一份实例号（0 = 还不知道，不做拦截）
 */
export function decide(
  settled: boolean,
  seq: number | undefined,
  seqAt: number | undefined,
  instanceAt: number | undefined,
  wantInstance: number,
): ReplayDecision {
  // 不是当前这一份会话 → 重开前那份的尾巴，一条都不许补进新屏幕
  if (instanceAt !== undefined && wantInstance && Number(instanceAt) !== Number(wantInstance)) return 'drop';
  if (!settled) return 'buffer';
  /*
   * 快照到了但两边都没号（老主进程 / 回执被降级）：没法判重。
   * 这里选**不丢** —— 丢最后一行比多写一行更坏（多写一眼能看出来，丢了要人回忆）。
   */
  if (seq === undefined || seqAt === undefined) return 'write';
  return Number(seq) > Number(seqAt) ? 'write' : 'drop';
}

/** 暂存上限（字节）—— 快照迟迟不到时别把内存撑爆；超了丢**最旧**的，保住最后几行 */
const MAX_BUFFER = 400_000;

/** 闸的对外形状 */
export interface ReplayGate {
  /** 收到一段增量 */
  push(chunk: TermChunk): void;
  /** 快照到了：清屏 + 写快照 + 补写比截止号大的那几段（一次性把闸打开） */
  settle(snap: TermSnapshot): void;
  /** 把闸关回去、暂存清空（重开 / 卸载） */
  reset(): void;
  /** 现在攒着几段（排查用） */
  pending(): number;
  /** 此刻这条闸认的是哪一份会话 */
  instance(): number;
  /** 快照是否已经落定 */
  isSettled(): boolean;
}

/**
 * 建一条闸。`sink` 就是"真写进 xterm"那一下 —— 闸不认 xterm，只认这个回调。
 */
export function createReplayGate(sink: (s: string) => void): ReplayGate {
  let settled = false;
  let seqAt = 0;
  let want = 0;
  let buf: TermChunk[] = [];
  let bytes = 0;

  const trim = () => {
    while (bytes > MAX_BUFFER && buf.length > 1) {
      bytes -= String(buf[0].data ?? '').length;
      buf.shift();
    }
  };

  return {
    push(chunk) {
      const data = String(chunk?.data ?? '');
      if (!data) return;
      const c: TermChunk = { data, seq: chunk.seq, instanceAt: chunk.instanceAt };
      const act = decide(settled, c.seq, seqAt, c.instanceAt, want);
      if (act === 'buffer') {
        buf.push(c);
        bytes += data.length;
        trim();
        return;
      }
      if (act === 'write') sink(data);
    },
    settle(snap) {
      settled = true;
      seqAt = snap?.seqAt === undefined ? 0 : Number(snap.seqAt) || 0;
      /* 回执里没带实例号就沿用闸当前认的那一份（不要把它清零，否则旧实例的尾巴就会混进来） */
      const got = Number(snap?.instanceAt);
      if (Number.isFinite(got) && got) want = got;
      if (snap?.clear !== false) sink('\x1b[2J\x1b[H');
      sink(String(snap?.text ?? ''));
      /* 补写：只补比截止号大的 —— 快照里已经有的那几段绝不再来一遍 */
      const tail = buf;
      buf = [];
      bytes = 0;
      for (const c of tail) {
        if (decide(true, c.seq, seqAt, c.instanceAt, want) === 'write') sink(String(c.data ?? ''));
      }
    },
    reset() {
      settled = false;
      seqAt = 0;
      want = 0;
      buf = [];
      bytes = 0;
    },
    pending() {
      return buf.length;
    },
    instance() {
      return want;
    },
    isSettled() {
      return settled;
    },
  };
}
