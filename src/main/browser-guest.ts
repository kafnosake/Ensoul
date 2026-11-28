import { BrowserWindow, session, type IpcMain, type Session, type WebContents } from 'electron';
import type { Panel } from '../shared/types';

const PARTITION = 'persist:ensoul-browser';
const secured = new WeakSet<Session>();
const attached = new Map<number, VisibleGuest>();

interface VisibleGuest {
  wc: WebContents;
  host: WebContents;
  panelId: string;
  tabId?: string;
  workspace?: string;
}

function isBrowserUrl(raw: string): boolean {
  if (raw === 'about:blank') return true;
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

function normalizeBrowserUrl(raw: unknown): string {
  const value = String(raw || '').trim();
  if (!value || value.length > 8192 || /\s/.test(value)) return '';
  let candidate = value;
  if (/^\/\//.test(value)) candidate = 'https:' + value;
  else if (/^(?:localhost|(?:127|10)(?:\.\d+){3}|(?:192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d+){2}|\[::1\])(?=[:/?#]|$)/i.test(value)) {
    candidate = 'http://' + value;
  }
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(value) || /^[\w.-]+:\d+(?=\/|$)/.test(value)) candidate = 'https://' + value;
  return isBrowserUrl(candidate) && candidate !== 'about:blank' ? new URL(candidate).href : '';
}

function browserSession(partition: string): Session {
  const result = session.fromPartition(partition);
  if (secured.has(result)) return result;
  secured.add(result);
  result.setPermissionCheckHandler(() => false);
  result.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  result.setDevicePermissionHandler(() => false);
  result.on('will-download', (event) => event.preventDefault());
  return result;
}

function hardenBrowserPage(wc: WebContents): void {
  wc.setWindowOpenHandler(({ url, postBody }) => {
    if (!postBody && url !== 'about:blank' && isBrowserUrl(url)) {
      void wc.loadURL(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  wc.on('will-frame-navigate', (event) => {
    if (event.isMainFrame && !isBrowserUrl(event.url)) event.preventDefault();
  });
  wc.on('will-redirect', (event) => {
    if (event.isMainFrame && !isBrowserUrl(event.url)) event.preventDefault();
  });
}

export function hardenBrowserEmbedder(host: WebContents): void {
  host.on('will-attach-webview', (event, prefs, params) => {
    if (params.src && !isBrowserUrl(params.src)) {
      event.preventDefault();
      return;
    }
    delete prefs.preload;
    delete params.preload;
    delete prefs.session;
    delete prefs.enableBlinkFeatures;
    prefs.partition = PARTITION;
    params.partition = PARTITION;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.nodeIntegrationInWorker = false;
    prefs.webviewTag = false;
    prefs.webSecurity = true;
    prefs.allowRunningInsecureContent = false;
    browserSession(PARTITION);
  });
  host.on('did-attach-webview', (_event, wc) => {
    if (wc.session !== browserSession(PARTITION)) {
      wc.close();
      return;
    }
    hardenBrowserPage(wc);
    const id = wc.id;
    attached.set(id, { wc, host, panelId: '' });
    wc.once('destroyed', () => attached.delete(id));
  });
}

type BrowserPatch = Readonly<Pick<Partial<Panel>, 'spec' | 'sideTabs' | 'sideUrl'>>;

interface BrowserGuestStore {
  workspace: () => string;
  panel: (id: string) => Panel | undefined;
  patch: (id: string, patch: BrowserPatch) => void;
}

function browserTab(panel: Panel, tabId: string) {
  return panel.sideTabs?.find((tab) => tab.id === tabId && tab.kind === 'browser');
}

function legacyTab(panel: Panel, tabId: string): boolean {
  return panel.sideView === 'browser' && tabId === 't-browser'
    && !panel.sideTabs?.some((tab) => tab.kind === 'browser');
}

export function registerBrowserGuestIpc(ipc: IpcMain, store: BrowserGuestStore): void {
  ipc.handle('browser:bindGuest', (event, id: unknown, panelId: unknown, tabId: unknown) => {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof panelId !== 'string'
      || (tabId !== undefined && typeof tabId !== 'string') || !event.senderFrame) return false;
    if (event.senderFrame !== event.sender.mainFrame) return false;
    const entry = attached.get(id);
    if (!entry || entry.host !== event.sender || entry.wc.hostWebContents !== event.sender) return false;

    const panel = store.panel(panelId);
    if (!panel || (tabId === undefined
      ? panel.kind !== 'browser' && panel.kind !== 'web' && panel.spec.body !== 'web'
      : !browserTab(panel, tabId) && !legacyTab(panel, tabId))) return false;
    const workspace = store.workspace();
    if (entry.panelId) return entry.panelId === panelId && entry.tabId === tabId && entry.workspace === workspace;

    entry.panelId = panelId;
    entry.tabId = tabId;
    entry.workspace = workspace;
    const saveUrl = (url: string) => {
      if (url === 'about:blank' || !isBrowserUrl(url) || store.workspace() !== workspace) return;
      const current = store.panel(panelId);
      if (!current) return;
      if (tabId === undefined) {
        if ((current.kind === 'browser' || current.kind === 'web' || current.spec.body === 'web')
          && current.spec.text !== url) store.patch(panelId, { spec: { ...current.spec, text: url } });
        return;
      }
      const tab = browserTab(current, tabId);
      if (tab && tab.url !== url) {
        store.patch(panelId, {
          sideTabs: current.sideTabs!.map((item) => item === tab ? { ...item, url } : item),
          ...(current.sideActive === tabId ? { sideUrl: url } : {}),
        });
      } else if (legacyTab(current, tabId) && current.sideUrl !== url) {
        store.patch(panelId, { sideUrl: url });
      }
    };
    entry.wc.on('did-navigate', (_event, url) => saveUrl(url));
    entry.wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) saveUrl(url);
    });
    saveUrl(entry.wc.getURL());
    return true;
  });
}

// Browser plugins consume these host-owned surfaces without gaining access to the workbench.
Object.assign(globalThis, {
  __ensoulBrowserHost: {
    normalizeUrl: normalizeBrowserUrl,
    visible(workspace: string) {
      return [...attached.values()].filter((entry) => entry.workspace === workspace
        && !entry.host.isDestroyed() && !entry.wc.isDestroyed());
    },
    createHeadless(partitionKey: string) {
      const win = new BrowserWindow({
        show: false,
        skipTaskbar: true,
        width: 1360,
        height: 900,
        webPreferences: {
          session: browserSession(`ensoul-browser-headless-${partitionKey}`),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      hardenBrowserPage(win.webContents);
      return win;
    },
  },
});
