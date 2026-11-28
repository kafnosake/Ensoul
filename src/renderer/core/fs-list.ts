import type { EvolveApi } from './api';

export type FileListEntry = Awaited<ReturnType<EvolveApi['fs']['list']>>[number];

/** fs:list 兼容旧调用，读取失败时返回一条没有路径的诊断。 */
export function fileListError(entries: readonly FileListEntry[]): string | undefined {
  const [entry] = entries;
  if (entries.length === 1 && !entry.dir && entry.path === '' && entry.name.startsWith('打不开：')) {
    return entry.name;
  }
}
