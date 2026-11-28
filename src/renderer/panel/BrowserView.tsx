import React, { useLayoutEffect, useRef, useState } from 'react';
import type { DidFailLoadEvent, DidNavigateEvent, DidNavigateInPageEvent, WebviewTag } from 'electron';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { useWorkspace } from '../core/useWorkspace';
import { IconBrowserBack, IconBrowserForward, IconBrowserReload, IconGlobe, IconMin, IconOpenExternal, IconPlus } from '../ui/icons';
import { browserHttpUrl, resolveBrowserAddress } from './browser-address';
import './browser-view.css';

const Webview = 'webview' as React.ElementType;
const BLANK = 'about:blank';
const PARTITION = 'persist:ensoul-browser';

interface BrowserViewProps {
  panelId: string;
  tabId?: string;
  url?: string;
  compact?: boolean;
}

export function BrowserView(props: BrowserViewProps) {
  const workspace = useWorkspace()?.workspace;
  return <BrowserGuest key={JSON.stringify([workspace, props.panelId, props.tabId])} {...props} />;
}

function BrowserGuest({ panelId, tabId, url, compact = false }: BrowserViewProps) {
  const target = browserHttpUrl(url);
  const initialSrc = useRef(target || BLANK);
  const previousTarget = useRef(target);
  const activeLocation = useRef(target);
  const requested = useRef(target);
  const ready = useRef(false);
  const guest = useRef<WebviewTag>(null);
  const address = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(target);
  const [location, setLocation] = useState(target);
  const [history, setHistory] = useState({ back: false, forward: false });
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState('');
  const [addressError, setAddressError] = useState(false);
  const [bindingFailed, setBindingFailed] = useState(false);
  const [zoom, setZoom] = useState(1);

  useLayoutEffect(() => {
    const view = guest.current;
    if (!view) return;
    let mounted = true;
    const updateHistory = () => {
      try {
        const back = view.canGoBack();
        const forward = view.canGoForward();
        setHistory({ back, forward });
      } catch { /* Guest is still starting. */ }
    };
    const committed = (event: DidNavigateEvent | DidNavigateInPageEvent) => {
      if ('isMainFrame' in event && !event.isMainFrame) return;
      const next = browserHttpUrl(event.url);
      if (!next && event.url !== BLANK) return;
      activeLocation.current = next;
      requested.current = next;
      setLocation(next);
      setFailure('');
      if (document.activeElement !== address.current) setDraft(next);
      updateHistory();
    };
    const onReady = () => {
      ready.current = true;
      const bind = async () => {
        let bound = false;
        try {
          bound = await api.browser.bindGuest(view.getWebContentsId(), panelId, tabId);
        } catch { /* The host may be shutting down. */ }
        if (mounted) setBindingFailed(!bound);
      };
      void bind();
      updateHistory();
    };
    const onStart = () => {
      setLoading(true);
      setFailure('');
    };
    const onStop = () => {
      setLoading(false);
      updateHistory();
    };
    const onFail = (event: DidFailLoadEvent) => {
      if (!event.isMainFrame || event.errorCode === -3) return;
      const failedUrl = browserHttpUrl(event.validatedURL);
      if (failedUrl) {
        requested.current = failedUrl;
        if (document.activeElement !== address.current) setDraft(failedUrl);
      }
      setLoading(false);
      setFailure(event.errorDescription || t('连接被重置或服务未响应'));
    };
    view.addEventListener('dom-ready', onReady);
    view.addEventListener('did-start-loading', onStart);
    view.addEventListener('did-stop-loading', onStop);
    view.addEventListener('did-navigate', committed);
    view.addEventListener('did-navigate-in-page', committed);
    view.addEventListener('did-fail-load', onFail);
    return () => {
      mounted = false;
      view.removeEventListener('dom-ready', onReady);
      view.removeEventListener('did-start-loading', onStart);
      view.removeEventListener('did-stop-loading', onStop);
      view.removeEventListener('did-navigate', committed);
      view.removeEventListener('did-navigate-in-page', committed);
      view.removeEventListener('did-fail-load', onFail);
    };
  }, [panelId, tabId]);

  function navigate(next: string) {
    const view = guest.current;
    if (!view) return;
    requested.current = next;
    setFailure('');
    if (!ready.current) {
      view.setAttribute('src', next || BLANK);
      return;
    }
    // 网络错误由 did-fail-load 呈现。快速连续跳转也会使前一次 loadURL 被取消。
    try {
      void view.loadURL(next || BLANK).catch(() => {});
    } catch {
      setFailure(t('连接被重置或服务未响应'));
    }
  }

  useLayoutEffect(() => {
    if (previousTarget.current === target) return;
    previousTarget.current = target;
    // 主进程会把 guest 当前地址保存到面板，收到该状态时无需重新加载。
    if (target === activeLocation.current || target === requested.current) return;
    setDraft(target);
    setAddressError(false);
    navigate(target);
  }, [target]);

  const call = (method: 'goBack' | 'goForward' | 'reload') => {
    try {
      guest.current?.[method]();
    } catch { /* Guest is still starting. */ }
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const next = resolveBrowserAddress(draft);
    setAddressError(!!draft.trim() && !next);
    if (!next) return;
    navigate(next);
    setDraft(next);
    address.current?.blur();
  };
  const changeZoom = (next: number) => {
    const factor = Math.max(0.25, Math.min(3, Math.round(next * 20) / 20));
    try {
      guest.current?.setZoomFactor(factor);
      setZoom(factor);
    } catch { /* Guest is still starting. */ }
  };
  const openExternally = () => {
    const current = requested.current || location;
    if (current) window.open(current, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className={`browser-view${compact ? ' browser-view-compact' : ''}`} data-fit='off'>
      <form className='browser-toolbar' role='search' onSubmit={submit}>
        <button type='button' title={t('后退')} aria-label={t('后退')} disabled={!history.back} onClick={() => call('goBack')}><IconBrowserBack /></button>
        <button type='button' title={t('前进')} aria-label={t('前进')} disabled={!history.forward} onClick={() => call('goForward')}><IconBrowserForward /></button>
        <button type='button' title={t('刷新')} aria-label={t('刷新')} disabled={!location && !failure} onClick={() => call('reload')}><IconBrowserReload /></button>
        <input
          ref={address}
          className='browser-address'
          type='text'
          aria-label={t('搜索或输入网址')}
          aria-invalid={addressError || undefined}
          placeholder={t('搜索或输入网址')}
          autoCapitalize='none'
          spellCheck={false}
          value={draft}
          onChange={e => { setDraft(e.currentTarget.value); setAddressError(false); }}
          onFocus={e => e.currentTarget.select()}
        />
        {!compact && (
          <div className='browser-zoom'>
            <button type='button' title={t('缩小')} aria-label={t('缩小')} disabled={!location || zoom <= 0.25} onClick={() => changeZoom(zoom - 0.1)}><IconMin /></button>
            <button type='button' title={t('恢复网页缩放')} aria-label={t('恢复网页缩放')} disabled={!location || zoom === 1} onClick={() => changeZoom(1)}>{Math.round(zoom * 100)}%</button>
            <button type='button' title={t('放大')} aria-label={t('放大')} disabled={!location || zoom >= 3} onClick={() => changeZoom(zoom + 0.1)}><IconPlus /></button>
          </div>
        )}
        <button type='button' title={t('在系统默认浏览器中打开')} aria-label={t('在系统默认浏览器中打开')} disabled={!location && !requested.current} onClick={openExternally}><IconOpenExternal /></button>
      </form>
      {addressError && <div className='browser-status' role='alert'>{t('请输入 HTTP 或 HTTPS 网址。')}</div>}
      {bindingFailed && !addressError && <div className='browser-status' role='status'>{t('助手暂时无法操作此网页。')}</div>}
      <div className='browser-stage' aria-busy={loading}>
        <Webview ref={guest} src={initialSrc.current} partition={PARTITION} className='browser-guest' title={t('网页')} />
        {!location && !loading && !failure && (
          <div className='browser-placeholder'><IconGlobe /><span>{t('在上方输入网址或搜索关键词')}</span></div>
        )}
        {failure && (
          <div className='browser-placeholder browser-error' role='alert'>
            <strong>{t('无法访问此页面')}</strong>
            <span>{failure}</span>
            <button type='button' onClick={() => call('reload')}>{t('重试')}</button>
          </div>
        )}
        {loading && <div className='browser-progress' aria-hidden='true' />}
      </div>
    </div>
  );
}
