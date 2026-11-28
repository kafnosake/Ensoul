import type { Panel } from '../shared/types';

/** 组件克隆保留做法和既有对话，待发任务和正在进行的工作仍归原面板。 */
export function clonePanelInstance(source: Panel, id: string): Panel {
  const now = Date.now();
  const copy: Panel = { ...source, id, chat: source.chat ?? [], revisions: [], status: 'idle', createdAt: now, updatedAt: now };
  delete copy.outbox;
  delete copy.awaitingTasks;
  delete copy.awaitingNames;
  delete copy.live;
  delete copy.liveTurn;
  delete copy.summary;
  delete copy.redoRevisions;
  delete copy.closedAt;
  delete copy.float;
  delete copy.widget;
  delete copy.widgetReturn;
  delete copy.hidden;
  delete copy.pinned;
  if (copy.compact?.pending) {
    const { pending: _pending, ...completed } = copy.compact;
    copy.compact = completed;
  }
  return structuredClone(copy);
}
