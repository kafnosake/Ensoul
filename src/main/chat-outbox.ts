import * as path from 'path';
import { t } from '../shared/i18n';
import { keptMentionOffset } from '../shared/mention-offset';
import type { OutboxItem, Panel, TaskApi, TaskRecord } from '../shared/types';
import type { store } from './store';
import { newId } from './workspace';

type OutboxStore = Pick<typeof store, 'panel' | 'reopenPanel' | 'save' | 'state'>;

export class ChatOutbox {
  private userEntries = new WeakMap<OutboxItem, Pick<OutboxItem, 'text' | 'mentionOffset'>>();

  constructor(
    private store: OutboxStore,
    private tasks: Pick<TaskApi, 'get' | 'cancel'>,
    private refresh: () => void,
  ) {}

  private entries(panel: Panel): OutboxItem[] {
    if (!Array.isArray(panel.outbox)) panel.outbox = [];
    return panel.outbox;
  }

  private changed(): void {
    this.store.save();
    this.refresh();
  }

  view(panelId: string) {
    return (this.store.panel(panelId)?.outbox ?? []).map(({ id, text, images, at, taskId }) => ({ id, text, images, at, taskId }));
  }

  isUserEntry(item: OutboxItem): boolean {
    const authorized = this.userEntries.get(item);
    return !!authorized && authorized.text === item.text && authorized.mentionOffset === item.mentionOffset;
  }

  private rememberUserEntry(item: OutboxItem): void {
    this.userEntries.set(item, { text: item.text, mentionOffset: item.mentionOffset });
  }

  append(panel: Panel, text: string, images?: string[], opts?: { userInitiated?: boolean; mentionOffset?: number; onAccepted?: () => void }): OutboxItem {
    const item: OutboxItem = {
      id: newId('q'),
      text: String(text ?? ''),
      images: images?.length ? images : undefined,
      at: Date.now(),
      ...(opts?.mentionOffset ? { mentionOffset: opts.mentionOffset } : {}),
    };
    this.entries(panel).push(item);
    opts?.onAccepted?.();
    if (opts?.userInitiated) this.rememberUserEntry(item);
    this.changed();
    return item;
  }

  addTask(task: TaskRecord): void {
    const panel = this.store.panel(task.panelId);
    if (!panel) throw new Error('任务目标面板已关闭');
    const box = this.entries(panel);
    if (box.some((item) => item.taskId === task.id)) return;
    box.push({ id: task.id, taskId: task.id, taskWorkspace: task.workspace, text: task.text, at: task.createdAt });
    this.changed();
  }

  removeTasks(ids: string[]): void {
    const removed = new Set(ids);
    for (const panel of Object.values(this.store.state.panels)) {
      if (panel.outbox?.some((item) => item.taskId && removed.has(item.taskId))) {
        panel.outbox = panel.outbox.filter((item) => !item.taskId || !removed.has(item.taskId));
      }
    }
    this.changed();
  }

  private pruneStaleTasks(panelId: string, box: OutboxItem[], workspace: string): boolean {
    let removed = false;
    for (let i = box.length - 1; i >= 0; i--) {
      const item = box[i];
      if (!item.taskId || item.taskWorkspace !== workspace) continue;
      const task = this.tasks.get(item.taskId);
      if (task?.panelId === panelId && task.status === 'queued') continue;
      box.splice(i, 1);
      removed = true;
    }
    return removed;
  }

  reopen(panelId: string, root: string): boolean {
    if (!this.store.reopenPanel(panelId)) return false;
    const panel = this.store.panel(panelId);
    if (panel && root && this.pruneStaleTasks(panelId, this.entries(panel), path.resolve(root))) this.store.save();
    return true;
  }

  next(panelId: string, root: string): OutboxItem | undefined {
    const panel = this.store.panel(panelId);
    if (!panel) return;
    const box = this.entries(panel);
    if (!box.length) return;
    const workspace = root ? path.resolve(root) : '';
    const pruned = workspace ? this.pruneStaleTasks(panelId, box, workspace) : false;
    const index = box.findIndex((item) => !item.taskId || item.taskWorkspace === workspace);
    const item = box[index];
    // 任务由 TaskService.begin 领取时移除。手写消息在发送前就移除。
    const manual = item && !item.taskId;
    if (manual) box.splice(index, 1);
    if (pruned || manual) this.changed();
    return item;
  }

  remove(panelId: string, id: string) {
    const panel = this.store.panel(panelId);
    if (!panel) return { ok: false, error: t('面板不存在') };
    const box = this.entries(panel);
    const index = box.findIndex((item) => item.id === id);
    if (index < 0) return { ok: false, error: t('这条已经开始发送了') };
    const taskId = box[index].taskId;
    if (taskId) return this.tasks.cancel(taskId, panelId);
    box.splice(index, 1);
    this.changed();
    return { ok: true };
  }

  edit(panelId: string, id: string, text: string, userInitiated = false) {
    const panel = this.store.panel(panelId);
    const item = panel && this.entries(panel).find((entry) => entry.id === id);
    if (!item) return { ok: false, error: t('这条已经开始发送了') };
    if (item.taskId) return { ok: false, error: '任务正文不能改写；请取消后提交新请求' };
    const next = String(text ?? '');
    const mentionOffset = keptMentionOffset(item.text, next, item.mentionOffset);
    item.text = next;
    if (mentionOffset) item.mentionOffset = mentionOffset;
    else delete item.mentionOffset;
    if (userInitiated) this.rememberUserEntry(item);
    else this.userEntries.delete(item);
    this.changed();
    return { ok: true };
  }

  takeForPromotion(panelId: string, id: string, runId?: string, want?: string) {
    const panel = this.store.panel(panelId);
    if (!panel) return { ok: false as const, error: t('面板不存在') };
    const box = this.entries(panel);
    const index = box.findIndex((item) => item.id === id);
    if (index < 0) return { ok: false as const, error: t('这条已经不在队列里了（可能已经开始发送）') };
    if (box[index].taskId) return { ok: false as const, error: '派单任务不能插入另一轮；请查询或取消任务' };
    if (want && want !== runId) {
      return {
        ok: false as const,
        stale: true,
        error: t('你要插的那一轮已经结束了 —— 这条还留在队列原位。想现在就发，再点一次「插队」。'),
      };
    }

    const [item] = box.splice(index, 1);
    this.changed();
    return { ok: true as const, item, index };
  }

  restore(panelId: string, item: OutboxItem, index: number): void {
    const panel = this.store.panel(panelId);
    if (!panel) return;
    const box = this.entries(panel);
    box.splice(Math.min(index, box.length), 0, item);
    this.changed();
  }
}
