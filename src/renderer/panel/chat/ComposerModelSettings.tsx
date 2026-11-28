import React, { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { lazyChunk } from '../../core/lazy-chunk';

const SettingsDialog = lazyChunk(() => import('../../shell/SettingsDialog').then(module => ({ default: module.SettingsDialog })));

interface ComposerModelSettingsProps {
  workspace: string;
  anchor: HTMLButtonElement | null;
  onClose(): void;
}

export function ComposerModelSettings({ workspace, anchor, onClose }: ComposerModelSettingsProps) {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function close() {
    if (!active.current) return;
    active.current = false;
    onClose();
    if (anchor?.isConnected && !anchor.disabled) anchor.focus({ preventScroll: true });
  }

  return createPortal(
    <React.Suspense fallback={null}>
      <SettingsDialog workspace={workspace} initialPage="model" onClose={close} />
    </React.Suspense>,
    document.body,
  );
}
