import React from 'react';
import type { PanelFaceProps } from '../../src/shared/types';
import { BrowserView } from '../../src/renderer/panel/BrowserView';

export default function BrowserPanelFace({ panel }: PanelFaceProps) {
  return <BrowserView panelId={panel.id} url={panel.spec.text} />;
}
