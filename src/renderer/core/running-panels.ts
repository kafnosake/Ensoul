type RunningState = { panelId: string };
type RunningEvent = RunningState & { running: boolean };

interface RunningBridge {
  running?(): Promise<readonly RunningState[]>;
  onRunning?(receive: (change: RunningEvent) => void): () => void;
}

/** 首次快照只补齐未收到过广播的面板。 */
export function subscribeRunningPanels(
  chat: RunningBridge | undefined,
  initial: ReadonlySet<string>,
  publish: (running: Set<string>) => void,
): () => void {
  const read = chat?.running;
  let pending = typeof read === 'function' ? new Map<string, boolean>() : null;
  let current = initial;
  let active = true;

  const off = typeof chat?.onRunning === 'function' ? chat.onRunning((event) => {
    if (!active || !event?.panelId || typeof event.running !== 'boolean') return;
    const { panelId, running } = event;
    pending?.set(panelId, running);
    if (current.has(panelId) === running) return;
    const next = new Set(current);
    if (running) next.add(panelId);
    else next.delete(panelId);
    current = next;
    publish(next);
  }) : undefined;

  function merge(snapshot?: readonly RunningState[]) {
    const changes = pending;
    pending = null;
    if (!active || !Array.isArray(snapshot)) return;

    const next = new Set<string>();
    for (const row of snapshot) {
      if (typeof row?.panelId === 'string' && row.panelId) next.add(row.panelId);
    }
    if (changes) {
      for (const [panelId, running] of changes) {
        if (running) next.add(panelId);
        else next.delete(panelId);
      }
    }
    if (current.size === next.size && [...next].every((id) => current.has(id))) return;
    current = next;
    publish(next);
  }

  if (typeof read === 'function') {
    try {
      void read.call(chat).then(merge, () => merge());
    } catch {
      merge();
    }
  }

  return () => {
    active = false;
    pending = null;
    off?.();
  };
}
