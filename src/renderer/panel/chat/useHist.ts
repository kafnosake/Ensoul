import { usePanelEntries } from './usePanelEntries';
import type { ChatMessage } from '../../../shared/types';
import { MISSING_HASH } from '../../../shared/file-version';
import { api } from '../../core/api';

/**
 * 每块面板单独读取插件写入的历史记录。可见时的轮询和切换面板时的清理由 usePanelEntries 负责。
 */
const DIR = '.ensoul/state/histconv';
/** 每条界面命令独占文件，插件统一消费，同一窗口内按发起顺序发布。 */
const INBOX = '.ensoul/state/histconv-inbox';
let lastPublishedAt = 0;
let pendingWrite = Promise.resolve();
export type HistCmd =
  | { kind: 'jump'; key: string }
  | { kind: 'branch'; msgId: string; title?: string; switchToBranch?: boolean }
  | { kind: 'rename'; key: string; title: string }
  | { kind: 'remove'; keys: string[] }
  | { kind: 'reorder'; keys: string[] }
  | { kind: 'title'; keys: string[] };

export function sendHistCmd(panelId: string, cmd: HistCmd): Promise<void> {
  const write = pendingWrite.then(async () => {
    const at = Date.now();
    lastPublishedAt = Math.max(lastPublishedAt + 1, at);
    const name = String(lastPublishedAt).padStart(16, '0') + '-' + crypto.randomUUID();
    // 旧桥即便未传条件版本，唯一文件名也让它只写自己的命令。
    const result = await api.fs.write(
      `${INBOX}/${name}.json`, JSON.stringify({ ...cmd, pid: panelId, at }),
      panelId, { hash: MISSING_HASH, size: 0, mtimeMs: 0 }, { allowMissing: true },
    );
    if (result?.ok !== true) throw new Error(result?.error || '未收到历史命令写入回执');
  });
  pendingWrite = write.catch(() => {});
  return write;
}

/** 一次已经结束的对话：冻结（闲置）· 压缩前 · 收尾 */
export interface HistEntry {
  key: string;
  why: 'idle' | 'compress' | 'end' | 'branch' | 'active' | string;
  from: number;
  to: number;
  /** 清单里叫什么。模型起的（插件写的）；空串 = 还没起，界面退回显示开头那句 */
  title: string;
  /** 人的名次（拖过排序才有意义）；没拖过就等于 from，于是天然按时间排 */
  ord: number;
  /** 是否是当前面板活跃的会话 */
  isCurrent?: boolean;
  /** 只有用户和助手的正文（工具消息不收，见插件头注） */
  msgs: ChatMessage[];
}

/** 文件坏了、结构不对就当没有，别把面板弄崩 */
function pick(text: string): HistEntry[] {
  try {
    const j = JSON.parse(text);
    const list = j?.entries;
    const activeKey = typeof j?.activeKey === 'string' ? j.activeKey : '';
    if (!Array.isArray(list)) return [];
    return list
      .filter((e: any) => e && typeof e.key === 'string' && Array.isArray(e.msgs) && e.msgs.length > 0)
      .map((e: any) => ({
        key: String(e.key),
        why: String(e.why || ''),
        from: Number(e.from) || 0,
        to: Number(e.to) || 0,
        title: typeof e.title === 'string' ? e.title : '',
        ord: Number(e.ord) || Number(e.from) || 0,
        isCurrent: Boolean(activeKey && e.key === activeKey),
        msgs: (e.msgs as any[]).filter((m) => m && typeof m.content === 'string') as ChatMessage[],
      }));
  } catch {
    return [];
  }
}

export function useHist(panelId: string): HistEntry[] {
  return usePanelEntries(DIR, panelId, pick);
}
