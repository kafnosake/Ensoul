import type { FileListEntry } from '../core/fs-list';

const WORKSPACE_LIMIT = 12;
const FILE_LIMIT = 12;
const history = new Map<string, readonly FileListEntry[]>();
const empty: readonly FileListEntry[] = [];

function scopeOf(workspace: string) {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(workspace);
  if (!windows && !workspace.startsWith('/')) return null;
  const base = (windows ? workspace.replace(/\\/g, '/') : workspace).replace(/\/+$/, '') + '/';
  return { base, key: windows ? base.toLowerCase() : base, windows };
}

function isProjectFile(parts: string[]): boolean {
  return parts.every(part => part && part !== '.' && part !== '..');
}

export function recentFiles(workspace: string): readonly FileListEntry[] {
  const scope = scopeOf(workspace);
  return (scope && history.get(scope.key)) || empty;
}

/** Only call after the shared open route confirms an existing file opened from a public context. */
export function recordRecentFile(workspace: string, resolvedAbsolutePath: string): void {
  const scope = scopeOf(workspace);
  if (!scope) return;
  const absolute = scope.windows ? resolvedAbsolutePath.replace(/\\/g, '/') : resolvedAbsolutePath;
  if (!(scope.windows ? absolute.toLowerCase() : absolute).startsWith(scope.key)) return;

  const path = absolute.slice(scope.base.length);
  const parts = path.split('/');
  if (!isProjectFile(parts)) return;
  const file = { path, name: parts[parts.length - 1], dir: false, size: 0 };
  const matches = (entry: FileListEntry) => scope.windows
    ? entry.path.toLowerCase() === path.toLowerCase()
    : entry.path === path;
  const previous = history.get(scope.key) ?? empty;
  history.delete(scope.key);
  history.set(scope.key, [file, ...previous.filter(entry => !matches(entry))].slice(0, FILE_LIMIT));
  if (history.size > WORKSPACE_LIMIT) {
    const oldest = history.keys().next().value;
    if (oldest !== undefined) history.delete(oldest);
  }
}

export function forgetRecentFile(workspace: string, file: FileListEntry): void {
  const scope = scopeOf(workspace);
  if (!scope) return;
  const previous = history.get(scope.key);
  if (!previous?.includes(file)) return;
  const next = previous.filter(entry => entry !== file);
  if (next.length) history.set(scope.key, next);
  else history.delete(scope.key);
}
