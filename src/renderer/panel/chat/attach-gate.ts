/** 本窗读取按面板保留。暂时卸载输入框只换订阅，工作区确认移除时才清掉。 */
export interface ReadResult {
  shots: string[];
  error: string;
}

interface DraftReads {
  pending: number;
  ready: ReadResult[];
}

export interface ReadBatch {
  panelId: string;
  state: DraftReads;
  count: number;
  done?: boolean;
}

const drafts = new Map<string, DraftReads>();
type Listener = (pending: number, ready: ReadResult[]) => void;
const watchers = new Map<string, Listener>();

function notify(panelId: string): void {
  const state = drafts.get(panelId);
  const listen = watchers.get(panelId);
  if (listen) listen(state?.pending ?? 0, state?.ready.splice(0) ?? []);
  if (state && !state.pending && !state.ready.length) drafts.delete(panelId);
}

export function startReads(panelId: string, count: number): ReadBatch | null {
  if (count <= 0) return null;
  const state = drafts.get(panelId) ?? { pending: 0, ready: [] };
  drafts.set(panelId, state);
  state.pending += count;
  notify(panelId);
  return { panelId, state, count };
}

export function settleReads(batch: ReadBatch, result?: ReadResult): void {
  const { panelId, count, state } = batch;
  if (batch.done || drafts.get(panelId) !== state) return;
  batch.done = true;
  if (result) state.ready.push(result);
  state.pending -= count;
  notify(panelId);
}

/** 把读完的图片交给当前面板所在的窗口，再解除本窗口的读取状态。 */
export async function handoffRead(
  batch: ReadBatch, result: ReadResult, finish: (result: ReadResult) => Promise<boolean>, warning: string,
): Promise<void> {
  const failed = { shots: [], error: warning };
  // 回执也可能在图片已收到后丢失。重试沿用原 ID，主进程保留首次结果。
  let accepted = false;
  for (const payload of [result, result, failed]) {
    try {
      accepted = await finish(payload);
      break;
    } catch {
      // 图片持续传不过去时，最后用不含图片的回执解除目标窗口的读取状态。
    }
  }
  settleReads(batch, accepted ? undefined : failed);
}

export function readsNow(panelId: string): number {
  return drafts.get(panelId)?.pending ?? 0;
}

export function dropReads(panelId: string): void {
  if (drafts.delete(panelId)) notify(panelId);
}

export function watchReads(panelId: string, listen: Listener): () => void {
  watchers.set(panelId, listen);
  notify(panelId);
  return () => {
    if (watchers.get(panelId) === listen) watchers.delete(panelId);
  };
}
