import React from 'react';
import { useLang } from '../core/i18n';

export function ShortcutReference() {
  const { t } = useLang();
  const common = [
    [t('发送消息或排队'), 'Enter'],
    [t('输入换行'), 'Shift+Enter'],
    [t('运行中的会话插话'), 'Ctrl/⌘+Enter'],
    [t('查找当前对话'), 'Ctrl/⌘+F'],
    [t('在文件内查找'), 'Ctrl/⌘+F'],
    [t('快速打开文件（主窗口）'), 'Ctrl/⌘+P'],
  ];
  const native = [
    [t('同组下一个标签'), 'Ctrl+Tab'],
    [t('同组上一个标签'), 'Ctrl+Shift+Tab'],
    [t('关闭面板'), 'Ctrl/⌘+W'],
    [t('重新打开最近关闭的面板'), 'Ctrl/⌘+Shift+T'],
  ];

  return (
    <details className="settings-shortcuts">
      <summary tabIndex={0}>{t('快捷键')}</summary>
      <dl className="settings-shortcut-list">
        {[...common, ...native].map(([label, key]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd><kbd>{key}</kbd></dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
