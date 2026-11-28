import { t } from '../shared/i18n';
import type { SteerItem } from './chat-core';
import type { RunningEntry } from './run-registry';
import { newId } from './workspace';

type SteeringOptions = {
  system?: boolean;
  want?: string;
  clientId?: string;
  userInitiated?: boolean;
  mentionOffset?: number;
  onAccepted?: () => void;
};
type SteeringEntry = SteerItem & { mentionOffset?: number };
type SteeringItems = Pick<SteerItem, 'id' | 'text' | 'images' | 'run'>[];

export class ChatSteering {
  private entries = new Map<string, SteeringEntry[]>();
  private recentSubmissions = new Map<string, Set<string>>();
  private userEntries = new WeakMap<SteeringEntry, Pick<SteeringEntry, 'text' | 'mentionOffset'>>();

  constructor(
    private running: ReadonlyMap<string, Pick<RunningEntry, 'runId'>>,
    private publish: (panelId: string, items: SteeringItems) => void,
  ) {}

  isUserEntry(item: SteeringEntry): boolean {
    const authorized = this.userEntries.get(item);
    return !!authorized && authorized.text === item.text && authorized.mentionOffset === item.mentionOffset;
  }

  view(panelId: string): SteeringItems {
    return (this.entries.get(panelId) ?? []).map(({ id, text, images, run }) => ({ id, text, images, run }));
  }

  hasSeen(panelId: string, clientId?: string): boolean {
    return Boolean(clientId && this.recentSubmissions.get(panelId)?.has(clientId));
  }

  remember(panelId: string, clientId?: string): void {
    if (!clientId) return;
    const submissions = this.recentSubmissions.get(panelId) ?? new Set<string>();
    submissions.add(clientId);
    this.recentSubmissions.set(panelId, submissions);
    if (submissions.size > 64) {
      const oldest = submissions.values().next().value;
      if (oldest) submissions.delete(oldest);
    }
  }

  target(panelId: string, want?: string) {
    const run = this.running.get(panelId);
    if (!run) {
      return {
        ok: false as const,
        stale: true,
        error: want
          ? t('你要插的那一轮已经结束了 —— 这句话没有插进去，还在你输入框里。想接着做就自己按发送（或排队）。')
          : t('它现在没在跑 —— 插话是插进正在跑的那一轮的。直接发送就行。'),
      };
    }
    if (want && want !== run.runId) {
      return {
        ok: false as const,
        stale: true,
        error: t('那一轮已经结束了 —— 这句话没有插进去，还在你输入框里。想接着做就自己按发送（或排队）。'),
      };
    }
    return { ok: true as const, runId: run.runId };
  }

  push(panelId: string, text: string, images?: string[], options: SteeringOptions = {}) {
    const target = this.target(panelId, options.want);
    if (!target.ok) return target;
    if (this.hasSeen(panelId, options.clientId)) {
      options.onAccepted?.();
      return { ok: true as const, item: undefined, duplicate: true };
    }
    const item: SteeringEntry = {
      id: newId('s'),
      text: String(text ?? ''),
      images: images?.length ? images : undefined,
      system: options.system || undefined,
      run: target.runId,
      ...(options.mentionOffset ? { mentionOffset: options.mentionOffset } : {}),
    };
    if (options.userInitiated) this.userEntries.set(item, { text: item.text, mentionOffset: item.mentionOffset });
    this.entries.set(panelId, [...(this.entries.get(panelId) ?? []), item]);
    this.remember(panelId, options.clientId);
    options.onAccepted?.();
    this.publish(panelId, this.view(panelId));
    return { ok: true as const, item };
  }

  /** 每个步骤只领当前轮的插话，收尾时领走其余条目转回待发队列。 */
  take(panelId: string, runId?: string): SteeringEntry[] {
    const list = this.entries.get(panelId);
    if (!list?.length) return [];
    const taken = runId ? list.filter((item) => item.run === runId) : list;
    if (!taken.length) return [];
    const rest = runId ? list.filter((item) => item.run !== runId) : [];
    if (rest.length) this.entries.set(panelId, rest);
    else this.entries.delete(panelId);
    this.publish(panelId, this.view(panelId));
    return taken;
  }
}
