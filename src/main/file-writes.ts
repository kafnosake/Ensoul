import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';

export interface FileWriteEvent {
  toolCallId: string;
  toolName: string;
  panelId: string;
  path: string;
  before: string | null;
  beforeHash: string;
  afterHash: string;
  /** 写入钩子可在提交前检查最终文本。 */
  after?: string;
}
/** 写入钩子可选返回只在磁盘提交成功后运行的回调。 */
type AfterCommit = () => void;
export type FileWriteHook = (event: FileWriteEvent) => void | AfterCommit;
type BatchWrite = { path: string; text: string; expected: string };
type Call = { id: string; name: string; panelId: string; hooks: FileWriteHook[] };
type Lease = { callId: string; panelId: string; expected: string };

export class FileConflict extends Error {
  readonly code = 'FILE_CONFLICT';
  constructor(readonly file: string, message: string) { super(message); }
  result() { return JSON.stringify({ ok: false, code: this.code, path: this.file, error: this.message, next: '重新读取文件，按当前版本修改；不要盲目重试覆盖。' }); }
}

/**
 * 跟 realpath 一个意思，但**大小写以磁盘为准**。
 *
 * Node 的 `fs.realpathSync` 在 Windows 上会把最后一段按调用方给的大小写原样返回；
 * 只有 `.native`（GetFinalPathNameByHandle）才拿得到磁盘上的真名。落盘路径要的是后者，
 * 否则 `FloatingShell.tsx` 会被一次"随手写的大小写" rename 成 `floatingshell.tsx`。
 */
function realpathOf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return fs.realpathSync(target);
  }
}

/**
 * 一个文件**最后是谁写的** —— 跨面板覆盖的唯一判据。
 *
 * 为什么光有租约不够：租约是"这一次工具调用"的寿命，`release()` 一调就没了
 * （见 agent.ts 的 finally）。于是 A 面板改完 → 租约释放 → B 面板整份 write_file
 * 覆盖上去，协调器**一句话都没有** —— 而这正是"一个面板把别的面板改了一半的文件盖掉"
 * 的那条路。租约管的是"同时"，这里管的是"先后"。
 */
type LastWriter = { panelId: string; toolCallId: string; toolName: string; at: number };

export class FileWriteCoordinator {
  private calls = new AsyncLocalStorage<Call>();
  private leases = new Map<string, Lease>();
  private observations = new Map<string, Map<string, string>>();
  private lastWriters = new Map<string, LastWriter>();

  /**
   * 此刻正在替谁干活。插件要知道"这条写入是谁发起的"，而面板身份只存在
   * AsyncLocalStorage 里 —— 不暴露这一个口子，插件只能靠猜或者自己再记一套。
   */
  current(): { id: string; name: string; panelId: string } | null {
    const call = this.calls.getStore();
    return call ? { id: call.id, name: call.name, panelId: call.panelId } : null;
  }

  /** 这个文件最后被哪个面板写过（没有就 null） */
  lastWriter(file: string): LastWriter | null {
    return this.lastWriters.get(this.id(file)) ?? null;
  }

  /**
   * 这个文件在本机上的**真实路径** —— 大小写以磁盘为准。
   *
   * 为什么不再顺手把它压成小写（以前是 `resolved.toLowerCase()`）：
   * Windows 上 `fs.renameSync(tmp, 'foo.ts')` 会把文件名的大小写**真的改掉**。
   * 模型写的路径大小写常常是随手来的（Windows 不敏感，读得到也写得到），
   * 于是每一次原子写都悄悄把 `FloatingShell.tsx` 改成 `floatingshell.tsx`。
   * 攒一阵子仓库就烂了：tsc 报 TS1261（同名不同大小写）、Linux 上 import 全挂。
   * 所以**身份**和**落盘路径**分开：身份大小写不敏感（见 id），落盘用磁盘上的真名。
   */
  private key(file: string): string {
    let parent = path.resolve(file), suffix: string[] = [];
    while (!fs.existsSync(parent)) {
      const next = path.dirname(parent);
      if (next === parent) break;
      suffix.unshift(path.basename(parent)); parent = next;
    }
    const resolved = path.join(realpathOf(parent), ...suffix);
    if (!suffix.length) return resolved;
    // 文件已存在：realpath 拿到的是磁盘上的真实大小写；新建文件没有"真名"可依，
    // 名字就是调用方给的那个。
    try {
      return fs.existsSync(resolved) ? realpathOf(resolved) : resolved;
    } catch {
      return resolved;
    }
  }

  /** 身份键：同一个文件的不同写法必须是同一把锁、同一份读取基线（Windows 大小写不敏感） */
  private id(file: string): string {
    const key = this.key(file);
    return process.platform === 'win32' ? key.toLowerCase() : key;
  }

  hash(data: Buffer | null): string { return data === null ? 'missing' : createHash('sha256').update(data).digest('hex'); }
  private read(file: string): Buffer | null {
    try { return fs.readFileSync(file); }
    catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
  }
  revision(file: string): string { return this.hash(this.read(this.key(file))); }
  observe(file: string, data: Buffer, panelId: string): void {
    if (!panelId) return;
    const reads = this.observations.get(panelId) || new Map<string, string>();
    const key = this.id(file);
    reads.delete(key); reads.set(key, this.hash(data));
    if (reads.size > 512) reads.delete(reads.keys().next().value!);
    this.observations.set(panelId, reads);
  }
  withCall<T>(call: Call, fn: () => T): T { return this.calls.run(call, fn); }
  acquire(file: string): void {
    const call = this.calls.getStore();
    if (!call) throw new Error('写入缺少工具调用身份');
    const full = this.key(file), key = this.id(file), lease = this.leases.get(key);
    if (lease && lease.callId !== call.id) throw new FileConflict(file, `文件正由面板 ${lease.panelId || '其他调用'} 修改或验证`);
    const current = this.hash(this.read(full));
    const observed = this.observations.get(call.panelId)?.get(key);
    if (observed !== undefined && observed !== current) throw new FileConflict(file, '文件自上次读取后已经变化，本次没有写入');

    // ── 跨面板覆盖：这一道管的是"先后"，租约管的是"同时" ──
    //
    // 判据：**别的面板**写过这个文件，而且**本面板从没读过它**，就要拦。
    // 为什么"没读过"是关键：读过的面板手里有一份基线（observations 那条已经核过
    // 内容一致），它再写是"照着现状改"，不是"拿记忆里的旧版本盖上去"。
    // 没读过的面板连文件现在长什么样都不知道 —— 它的写入只可能有两来路：
    // 整份覆盖（write_file / restore_backup），或者凭印象改（edit 已在别处防了）。
    // 两种都会把这中间别人的改动抹掉，而那正是最难查的事故：不是报错，是安静的丢。
    const prevWriter = this.lastWriters.get(key);
    if (prevWriter && prevWriter.panelId && call.panelId && prevWriter.panelId !== call.panelId
      && prevWriter.toolCallId !== call.id && observed === undefined) {
      throw new FileConflict(file,
        `这个文件刚被面板 ${prevWriter.panelId} 通过 ${prevWriter.toolName} 改过，而本面板没读过它现在的样子。`
        + '先用 read_file 看清现状再改 —— 否则会把别人的改动整段抹掉。');
    }

    this.leases.set(key, { callId: call.id, panelId: call.panelId, expected: current });
  }
  release(callId: string): void {
    for (const [key, lease] of this.leases) if (lease.callId === callId) this.leases.delete(key);
  }
  private check(key: string, full: string, current: string): Lease | undefined {
    const lease = this.leases.get(key), call = this.calls.getStore();
    if (lease && lease.callId !== call?.id) throw new FileConflict(full, '文件仍在其他调用的修改或验证中');
    if (lease && lease.expected !== current) throw new FileConflict(full, '文件在本次执行期间被其他来源改动');
    return lease;
  }
  private put(key: string, data: Buffer | null, expected: string): void {
    if (data === null) {
      if (this.hash(this.read(key)) !== expected) throw new FileConflict(key, '删除前版本已变化');
      if (expected !== 'missing') fs.unlinkSync(key);
      return;
    }
    fs.mkdirSync(path.dirname(key), { recursive: true });
    const tmp = `${key}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, data);
      if (fs.existsSync(key)) fs.chmodSync(tmp, fs.statSync(key).mode);
      if (this.hash(this.read(key)) !== expected) throw new FileConflict(key, '提交前版本已变化');
      fs.renameSync(tmp, key);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  private prepareHooks(call: Call, full: string, before: Buffer | null, beforeHash: string, afterHash: string, after?: Buffer): AfterCommit[] {
    const event: FileWriteEvent = { toolCallId: call.id, toolName: call.name, panelId: call.panelId,
      path: full, before: before?.toString('utf8') ?? null, beforeHash, afterHash, after: after?.toString('utf8') };
    const committed: AfterCommit[] = [];
    for (const hook of call.hooks) {
      const done = hook(event);
      if (typeof done === 'function') committed.push(done);
    }
    return committed;
  }
  private notifyCommitted(hooks: AfterCommit[]): void {
    for (const done of hooks) {
      try { done(); }
      catch (error) { console.error('[文件提交钩子]', error); }
    }
  }
  private recordWrite(call: Call | undefined, full: string, key: string, lease: Lease | undefined,
    data: Buffer, beforeHash: string, afterHash: string): void {
    if (lease) lease.expected = afterHash;
    if (!call?.panelId) return;
    this.observe(full, data, call.panelId);
    if (afterHash !== beforeHash) {
      this.lastWriters.set(key, { panelId: call.panelId, toolCallId: call.id, toolName: call.name, at: Date.now() });
      if (this.lastWriters.size > 4096) this.lastWriters.delete(this.lastWriters.keys().next().value!);
    }
  }
  write(file: string, data: Buffer, text: boolean, expectedHash?: string): string {
    const full = this.key(file), key = this.id(file);
    const before = this.read(full), beforeHash = this.hash(before);
    if (expectedHash !== undefined && beforeHash !== expectedHash) throw new FileConflict(full, '文件自打开后已变化');
    const call = this.calls.getStore();
    if (call && !this.leases.has(key)) this.acquire(full);
    const lease = this.check(key, full, beforeHash);
    const afterHash = this.hash(data);
    const hooks = text && call && afterHash !== beforeHash
      ? this.prepareHooks(call, full, before, beforeHash, afterHash, data) : [];
    this.put(full, data, beforeHash);
    this.recordWrite(call, full, key, lease, data, beforeHash, afterHash);
    this.notifyCommitted(hooks);
    return afterHash;
  }
  writeBatch(writes: BatchWrite[]): void {
    const call = this.calls.getStore();
    if (!call) throw new Error('批量写入缺少工具调用身份');
    const keys = new Set<string>();
    const plans = writes.map(({ path: file, text, expected }) => {
      const full = this.key(file), key = this.id(full);
      if (keys.has(key)) throw new Error(`批量写入重复指定文件：${file}`);
      keys.add(key);
      if (!this.leases.has(key)) this.acquire(full);
      const before = this.read(full), beforeHash = this.hash(before);
      const lease = this.check(key, full, beforeHash);
      if (beforeHash !== expected) throw new FileConflict(file, '文件自批量计划生成后已变化');
      const data = Buffer.from(text, 'utf8'), afterHash = this.hash(data);
      return { full, key, before, beforeHash, lease, data, afterHash };
    });
    const changed = plans.filter((plan) => plan.beforeHash !== plan.afterHash);
    const hooks = changed.flatMap((plan) => this.prepareHooks(call, plan.full, plan.before, plan.beforeHash, plan.afterHash, plan.data));
    const written: typeof changed = [];
    try {
      for (const plan of changed) {
        this.put(plan.full, plan.data, plan.beforeHash);
        written.push(plan);
      }
      for (const plan of plans) {
        if (this.hash(this.read(plan.full)) !== plan.afterHash) throw new FileConflict(plan.full, '批量提交期间文件已变化');
      }
    } catch (error) {
      const conflicts = [];
      for (const plan of written.reverse()) {
        try { this.put(plan.full, plan.before, plan.afterHash); }
        catch (restoreError) {
          const reason = restoreError instanceof Error ? restoreError.message : String(restoreError);
          conflicts.push({ path: plan.full, reason });
        }
      }
      if (conflicts.length) {
        const detail = conflicts.map(({ path, reason }) => `${path}（${reason}）`).join('、');
        throw new FileConflict(conflicts[0].path, `批量提交失败，以下文件未撤回：${detail}`);
      }
      throw error;
    }
    for (const plan of changed) this.recordWrite(call, plan.full, plan.key, plan.lease, plan.data, plan.beforeHash, plan.afterHash);
    this.notifyCommitted(hooks);
  }
  restore(file: string, before: string | null, expected: string): void {
    const full = this.key(file), key = this.id(file), current = this.hash(this.read(full));
    const lease = this.check(key, full, current);
    if (current !== expected) throw new FileConflict(file, '回滚目标已被后续修改，保留当前文件');
    const data = before === null ? null : Buffer.from(before, 'utf8');
    this.put(full, data, expected);
    if (lease) lease.expected = this.hash(data);
    const call = this.calls.getStore();
    if (call?.panelId) {
      const reads = this.observations.get(call.panelId);
      reads?.set(key, this.hash(data));
    }
  }
}
export const fileWrites = new FileWriteCoordinator();
