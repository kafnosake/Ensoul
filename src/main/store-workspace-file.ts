import type { Panel, WorkspaceFull } from '../shared/types';
import { readTextFile } from './chat-core';
import { userDataPath } from './paths';
import { writeFileAtomicSync } from './atomic-write';

export const workspaceFile = () => userDataPath('workspace.json');
export const workspaceBackupFile = () => `${workspaceFile()}.bak`;

type WorkspaceSnapshot = Pick<WorkspaceFull, 'panels' | 'layout'> & Partial<WorkspaceFull> & {
  fullAccess?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasDockTree(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === 'tabs') return Array.isArray(value.panels);
  return value.type === 'split' && Array.isArray(value.children)
    && value.children.length === 2 && value.children.every(hasDockTree);
}

function readSnapshot(file: string, label: string): WorkspaceSnapshot | null {
  try {
    const raw = JSON.parse(readTextFile(file)) as unknown;
    if (!isRecord(raw) || !isRecord(raw.panels) || !hasDockTree(raw.layout)) {
      throw new Error('工作区快照结构无效');
    }
    return raw as WorkspaceSnapshot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[工作区]', label, '读取失败：', error);
    }
    return null;
  }
}

export function readWorkspaceSnapshot(): { data: WorkspaceSnapshot; recovered: boolean } | null {
  const primary = readSnapshot(workspaceFile(), '主文件');
  if (primary) return { data: primary, recovered: false };

  const backup = readSnapshot(workspaceBackupFile(), '备份');
  if (!backup) return null;
  console.warn('[工作区] 已从备份恢复');
  return { data: backup, recovered: true };
}

/** 只保留启动时丢弃该面板需要的信息。 */
export const privatePanelRecord = (id: string): Pick<Panel, 'id' | 'privacy'> => ({ id, privacy: true });

export function redactWorkspaceHistory(id: string): void {
  for (const file of [workspaceFile(), workspaceBackupFile()]) {
    const snapshot = readSnapshot(file, '隐私处理');
    if (!snapshot || !Object.hasOwn(snapshot.panels, id)) continue;
    try {
      const panels = { ...snapshot.panels, [id]: privatePanelRecord(id) };
      writeFileAtomicSync(file, JSON.stringify({ ...snapshot, panels }, null, 2));
    } catch (error) {
      console.error('[工作区] 清理不留痕会话失败：', file, error);
    }
  }
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
}

/** 兼容内联正文与拆分的骨架，并让旧版设置继续走现有的迁移。 */
export function restoreWorkspace(
  raw: WorkspaceSnapshot,
  readPanel: (id: string, skeleton: Panel) => Panel | null,
): WorkspaceFull {
  const panels: Record<string, Panel> = {};
  for (const [id, skeleton] of Object.entries(raw.panels)) {
    if (!isRecord(skeleton)) continue;
    const panel = readPanel(id, skeleton);
    if (!panel) continue;
    if (raw.fullAccess && panel.kind === 'chat') panel.fullAccess = true;
    panels[id] = panel;
  }
  const panelModels = isRecord(raw.panelModels) ? raw.panelModels : {};
  const windowModels = isRecord(raw.windowModels) ? raw.windowModels : {};
  const pick = (picks: Record<string, string>) => Object.values(picks).find((value) => typeof value === 'string' && value);
  return {
    panels,
    layout: raw.layout,
    floating: Array.isArray(raw.floating) ? raw.floating.filter((window) => window && hasDockTree(window.root)) : [],
    panelModels,
    windowModels,
    thinks: isRecord(raw.thinks) ? raw.thinks : {},
    workspace: typeof raw.workspace === 'string' ? raw.workspace : process.env.ENSOUL_WORKSPACE || '',
    recentWorkspaces: stringsOf(raw.recentWorkspaces),
    lastPick: (typeof raw.lastPick === 'string' && raw.lastPick) || pick(panelModels) || pick(windowModels) || '',
    componentBarMax: typeof raw.componentBarMax === 'number' && Number.isFinite(raw.componentBarMax)
      ? raw.componentBarMax
      : undefined,
    componentOrder: stringsOf(raw.componentOrder),
    components: Array.isArray(raw.components) ? raw.components.filter((entry) => (
      isRecord(entry) && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.kind === 'string'
    )) : undefined,
    disabledSkills: stringsOf(raw.disabledSkills),
    disabledPlugins: stringsOf(raw.disabledPlugins),
    ...(raw.defaultFullAccess === true ? { defaultFullAccess: true } : {}),
  };
}
