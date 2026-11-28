import { useEffect, useState } from 'react';
import { api } from '../../core/api';
import { pollWhenVisible } from '../../core/visible-poll';

const EMPTY: never[] = [];

/** 便签和历史各按面板存一份文件。切换时立即收起旧数据，当前文件读完再显示。 */
export function usePanelEntries<T>(directory: string, panelId: string, parse: (text: string) => T[]): T[] {
  const safeId = String(panelId || '').replace(/[^\w.-]+/g, '_');
  const file = safeId && `${directory}/${safeId}.json`;
  const [snapshot, setSnapshot] = useState<{ file: string; entries: T[] } | null>(null);

  useEffect(() => {
    if (!file) return;
    let previous: string | undefined;
    const poll = pollWhenVisible(async signal => {
      const text = await api.fs.read(file);
      if (signal.aborted || text === previous) return;
      previous = text;
      setSnapshot({ file, entries: text ? parse(text) : EMPTY });
    }, 1500);
    return poll.dispose;
  }, [file, parse]);

  return snapshot?.file === file ? snapshot.entries : EMPTY;
}
