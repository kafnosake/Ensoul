import { useCallback, useLayoutEffect, useRef } from 'react';
import { workspaceNow } from '../../src/renderer/core/useWorkspace';

export const FAVORITES_FILE = '.ensoul/state/gallery-favorites.json';

type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
}

/** 尚未创建的文件用当前格式。旧文件保留原数组位置和其余字段。 */
function collection(data: unknown, keys: string[], label: string) {
  if (data === undefined) {
    return { entries: [] as unknown[], replace: (entries: unknown[]) => ({ [keys[0]]: entries }) };
  }
  if (Array.isArray(data) && keys.length > 1) {
    return { entries: data as unknown[], replace: (entries: unknown[]) => entries };
  }
  const doc = record(data);
  const key = keys.find(candidate => Array.isArray(doc?.[candidate]));
  if (!key) throw new Error(label + '的格式无法识别');
  return {
    entries: doc![key] as unknown[],
    replace: (entries: unknown[]) => ({ ...doc, [key]: entries }),
  };
}

export function favorites(data: unknown) {
  return collection(data, ['items'], '收藏清单');
}

export function favoritePath(entry: unknown): string {
  const value = record(entry)?.path;
  return typeof value === 'string' ? value : '';
}

export function isCollectionWorkspace(workspace: string): boolean {
  return !!workspace && workspaceNow()?.workspace === workspace;
}

/** 等待中的回复只属于发起操作时挂载的工作区页面。 */
export function useCollectionScope(workspace: string) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(() => mounted.current && isCollectionWorkspace(workspace), [workspace]);
}
