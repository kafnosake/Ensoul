/** 只在文档可见时取数。事件触发的刷新在慢读期间合并为一次。 */
export function pollWhenVisible(read: (signal: AbortSignal) => Promise<void>, delay = 1000) {
  let scope: AbortController | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inflight = false;
  let pending = false;

  function request(urgent: boolean, allowFollowUp = true): void {
    if (!scope || document.hidden) return;
    if (inflight) {
      if (urgent) pending = true;
      return;
    }
    pending = false;
    inflight = true;
    void run(scope.signal, allowFollowUp);
  }

  async function run(signal: AbortSignal, allowFollowUp: boolean): Promise<void> {
    try {
      await read(signal);
    } catch {
      // 一次读失败不影响下一次刷新。
    } finally {
      inflight = false;
      // 同一可见周期只立即补读一次。切回前台则优先读取新的可见周期。
      if (pending && (allowFollowUp || signal.aborted)) request(false, signal.aborted);
    }
  }

  function pause(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    scope?.abort();
    scope = null;
    pending = false;
  }

  function onVisibility(): void {
    if (document.hidden) {
      pause();
    } else if (!scope) {
      scope = new AbortController();
      timer = setInterval(() => request(false), delay);
      request(true);
    }
  }

  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  return {
    refresh: () => request(true),
    dispose() {
      document.removeEventListener('visibilitychange', onVisibility);
      pause();
    },
  };
}
