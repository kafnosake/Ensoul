import type { AskSpec } from './plugins';

export interface PendingAsk {
  host: string;
  kind: string;
  text: string;
  confirm: string;
  cancel: string;
  defer?: string;
  armed?: boolean;
  questions?: AskSpec['questions'];
  live?: boolean;
  autoAcceptMs?: number;
  autoDeadline?: number;
  then: AskSpec['then'];
  /** 只有阻塞式换档申请会等待结果，回执属于这一条请求。 */
  finishMode?: (out: string) => void;
}

interface Entry {
  ask: PendingAsk;
  cancelTimer?: () => void;
}

type Schedule = (callback: () => void, delay: number) => () => void;
const schedule: Schedule = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
};

export class PendingApprovals {
  private readonly pending = new Map<string, Entry>();

  constructor(private readonly scheduleAuto: Schedule = schedule) {}

  get(panelId: string): PendingAsk | undefined {
    return this.pending.get(panelId)?.ask;
  }

  *entries(): IterableIterator<[string, PendingAsk]> {
    for (const [panelId, entry] of this.pending) yield [panelId, entry.ask];
  }

  restartArmed(): boolean {
    for (const { ask } of this.pending.values()) {
      if (ask.armed && ask.then.tool === 'restart_project') return true;
    }
    return false;
  }

  put(panelId: string, ask: PendingAsk, autoAccept?: () => void): PendingAsk | undefined {
    const old = this.pending.get(panelId);
    const entry: Entry = { ask };
    this.pending.set(panelId, entry);
    old?.cancelTimer?.();
    if (autoAccept && ask.autoDeadline && ask.autoAcceptMs) {
      entry.cancelTimer = this.scheduleAuto(() => {
        if (this.pending.get(panelId) !== entry) return;
        entry.cancelTimer = undefined;
        autoAccept();
      }, ask.autoAcceptMs);
    }
    return old?.ask;
  }

  /** 先取走才能执行或取消。挂在旧任务上的回调必须带它当初持有的请求。 */
  take(panelId: string, expected?: PendingAsk): PendingAsk | undefined {
    const current = this.pending.get(panelId);
    if (!current || (expected && current.ask !== expected)) return;
    this.pending.delete(panelId);
    current.cancelTimer?.();
    return current.ask;
  }
}

export const askView = (ask?: PendingAsk) => ask ? {
  text: ask.text,
  confirm: ask.confirm,
  cancel: ask.cancel,
  defer: ask.defer ?? '',
  armed: Boolean(ask.armed),
  ...(ask.autoDeadline ? { autoAcceptMs: ask.autoAcceptMs, autoDeadline: ask.autoDeadline } : {}),
  ...(ask.questions?.length ? { questions: ask.questions } : {}),
} : null;
