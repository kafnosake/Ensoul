import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ModelInfo, Panel, Workspace } from '../../../shared/types';
import { api, type ModelPick } from '../../core/api';
import { workspaceNow } from '../../core/useWorkspace';

type ModelPanel = Pick<Panel, 'id' | 'createdAt'>;

interface LocalModel {
  scope: object;
  broadcast?: ModelInfo;
  info: ModelInfo | null;
}

function hasPanel(workspace: Workspace | null, panel: ModelPanel): boolean {
  return workspace?.panels?.[panel.id]?.createdAt === panel.createdAt;
}

function modelInfo(pick: ModelPick): ModelInfo | null {
  if (!pick || typeof pick.pick !== 'string' || typeof pick.name !== 'string' || typeof pick.hasKey !== 'boolean') return null;
  return { pick: pick.pick, model: pick.name, hasKey: pick.hasKey };
}

/** 当前对话有效的模型。已确认的菜单回执只补上等待工作区广播的间隔。 */
export function useComposerModel(workspace: Workspace | null, panel: ModelPanel, hostKey: string) {
  const root = workspace?.workspace;
  const scope = useMemo(() => ({}), [root, panel.id, panel.createdAt, hostKey]);
  const active = useRef<object | null>(null);
  const revision = useRef(0);
  const [local, setLocal] = useState<LocalModel | null>(null);
  const knownPanel = hasPanel(workspace, panel);
  const broadcast = knownPanel ? workspace?.models?.[panel.id] : undefined;
  const readMissing = knownPanel && !broadcast && typeof api.model?.get === 'function';
  const localCurrent = local?.scope === scope && local.broadcast === broadcast;
  const info = (localCurrent ? local.info : broadcast) ?? undefined;
  const status = info ? 'ready' : !workspace || (readMissing && !localCurrent) ? 'loading' : 'unavailable';

  useLayoutEffect(() => {
    active.current = scope;
    return () => { active.current = null; };
  }, [scope]);

  function publish(info: ModelInfo | null) {
    const latest = workspaceNow();
    if (active.current !== scope || latest?.workspace !== root || !hasPanel(latest, panel)
      || latest?.models?.[panel.id] !== broadcast) return;
    revision.current += 1;
    setLocal({ scope, broadcast, info });
  }

  useEffect(() => {
    if (!readMissing) return;
    let alive = true;
    const request = revision.current;
    const finish = (info: ModelInfo | null) => {
      if (alive && request === revision.current) publish(info);
    };
    void api.model.get(panel.id).then(pick => finish(modelInfo(pick)), () => finish(null));
    return () => { alive = false; };
  }, [scope, readMissing]);

  return {
    scope, info, status,
    applyModel(pick: ModelPick) {
      const next = modelInfo(pick);
      if (next) publish(next);
    },
  };
}
