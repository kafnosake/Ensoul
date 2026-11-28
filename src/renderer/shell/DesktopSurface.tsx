import React from 'react';
import type { Panel } from '../../shared/types';
import { api } from '../core/api';
import { PanelBoundary } from '../panel/PanelBoundary';
import { FitBox } from '../panel/FitBox';
import { panelType, panelTypesRevision, subscribePanelTypes } from '../panel/registry';

/** 桌面只显示功能主体，会话仍由本体中的编辑入口承载。 */
export function DesktopSurface({ panel }: { panel: Panel }) {
  React.useSyncExternalStore(subscribePanelTypes, panelTypesRevision, panelTypesRevision);
  const def = panelType(panel.kind);
  if (panel.kind === 'chat' || !def) return null;

  return (
    <PanelBoundary key={panel.kind} kind={panel.kind} fallback={null}>
      <DesktopBody panel={panel} />
    </PanelBoundary>
  );
}

function DesktopBody({ panel }: { panel: Panel }) {
  return <div className="desktop-content" data-desktop-widget="true" data-panel-id={panel.id}>
    <FitBox>{panelType(panel.kind)?.body({
      panel,
      setText: (text) => void api.panel.patch(panel.id, { spec: { ...panel.spec, text } }),
      /*
       * 桌面组件的便签失焦保存走这条：只报节点路径 + 文本 + 开始编辑时的原文，
       * 真配置由主进程现取现合并 —— 这份 `panel.spec` 是上一次广播的快照，
       * 拿它整份回写会盖掉这中间别处对同面板的改动（建议 20261126-0141）。
       */
      patchNote: (path, value, baseline) => api.panel.patchNote(panel.id, path, value, baseline),
    })}</FitBox>
  </div>;
}
