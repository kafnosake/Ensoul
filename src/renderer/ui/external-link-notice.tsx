import React, { useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { copyText } from './clipboard';

type LinkNotice = { url: string; copyState?: 'done' | 'failed' };

/** 当前窗口打开外链失败时显示提示。按钮按完整地址复制，提示内只显示短地址。 */
export function ExternalLinkNotice() {
  const [notice, setNotice] = useState<LinkNotice | null>(null);
  const current = useRef<LinkNotice | null>(null);
  const show = (next: LinkNotice | null) => {
    current.current = next;
    setNotice(next);
  };

  useEffect(() => {
    const off = api.ui.onExternalFailed(({ url: failed }) => {
      const url = String(failed || '');
      if (url) show({ url });
    });
    return () => {
      current.current = null;
      off();
    };
  }, []);

  if (!notice) return null;
  const { url, copyState } = notice;

  const copy = async () => {
    if (current.current !== notice) return;
    const attempt = { url };
    show(attempt);
    const ok = await copyText(url);
    if (current.current === attempt) show({ url, copyState: ok ? 'done' : 'failed' });
  };

  return (
    <div className="external-link-notice" role="alert">
      <span className="eln-text" title={url}>
        {t('未能打开默认浏览器')}
        <span className="eln-url">{shorten(url)}</span>
      </span>
      <button type="button" onClick={() => void copy()}>
        {copyState === 'done' ? t('已复制') : copyState === 'failed' ? t('复制失败，可重试') : t('复制链接')}
      </button>
      <button type="button" aria-label={t('关闭提示')} onClick={() => show(null)}>✕</button>
    </div>
  );
}

/** 截短只为了不把这一条撑爆：保留头尾，中间用省略号 —— 认得出是哪个站点就够了 */
function shorten(url: string, max = 64): string {
  if (url.length <= max) return url;
  return `${url.slice(0, max - 12)}…${url.slice(-8)}`;
}
