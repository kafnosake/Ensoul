import type { IpcMain } from 'electron';
import { DRAFT_READ_TIMEOUT_MS, type ChatDraftContent, type ChatQuote, type ChatSubmitDraft, type DraftMediaFields, type DraftReadResult, type DraftReadState } from '../shared/chat-draft';
import { t } from '../shared/i18n';
import { MAIN_HOST, type WorkspaceFull } from '../shared/types';
import { findPanel } from './workspace';

type DraftWorkspace = Pick<WorkspaceFull, 'panels' | 'layout' | 'floating'>;
type DraftField = keyof DraftMediaFields;
type DraftValue = DraftMediaFields[DraftField];

interface DraftOwner {
  webContentsId: number;
  hostKey: string;
}

interface DraftEntry {
  lease: (DraftOwner & { token: number }) | null;
  value: DraftValue | null;
}

interface ReadReceipt {
  source: number;
  count: number;
}

interface PendingRead extends ReadReceipt {
  release(): void;
}

interface PanelMedia {
  createdAt: number;
  privacy: boolean;
  host: string | null;
  fields: Partial<Record<DraftField, DraftEntry>>;
  rejected: Map<string, ChatSubmitDraft | null>;
  reading: Map<string, PendingRead>;
  ready: Map<string, DraftReadResult>;
  readReceipts: Map<string, ReadReceipt | null>;
}

function hasDraftContent(entry: PanelMedia): boolean {
  return Object.values(entry.fields).some(field => Boolean(field.value?.length))
    || entry.reading.size > 0 || entry.ready.size > 0
    || [...entry.rejected.values()].some(draft => draft !== null);
}

function panelHost(state: DraftWorkspace, panelId: string): string | null {
  if (!Object.hasOwn(state.panels, panelId)) return null;
  const panel = state.panels[panelId];
  if (panel.hidden) return null;
  if (panel.float) return panel.float.host;
  const placement = findPanel(state, panelId);
  if (!placement) return null;
  return placement.where === 'main' ? MAIN_HOST : placement.windowId;
}

function isField(field: unknown): field is DraftField {
  return field === 'shots' || field === 'quotes';
}

function isQuote(value: unknown): value is ChatQuote {
  if (!value || typeof value !== 'object') return false;
  const quote = value as Partial<ChatQuote>;
  return typeof quote.id === 'string' && typeof quote.content === 'string'
    && (quote.type === 'text' || quote.type === 'image' || quote.type === 'card');
}

function isDraftValue(field: DraftField, value: unknown): value is DraftValue {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (field === 'shots' ? typeof entry !== 'string' : !isQuote(entry)) return false;
  }
  return true;
}

function isDraftContent(value: unknown): value is ChatDraftContent {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<ChatDraftContent>;
  return typeof draft.draft === 'string' && isDraftValue('shots', draft.shots) && isDraftValue('quotes', draft.quoted);
}

function isSubmitDraft(value: unknown): value is ChatSubmitDraft {
  if (!isDraftContent(value)) return false;
  const { id } = value as Partial<ChatSubmitDraft>;
  return typeof id === 'string' && id.length > 0;
}

/** 未发送媒体随面板实例保留，宿主变化时撤销写入凭据。 */
export class DraftMedia {
  private panels: DraftWorkspace['panels'] | undefined;
  private nextToken = 0;
  private readonly entries = new Map<string, PanelMedia>();

  constructor(
    private readonly readWorkspace: () => DraftWorkspace,
    private readonly onRejectedChanged: (panelId: string) => void = () => {},
    private readonly hasArchive: (panelId: string, createdAt: number) => boolean = () => false,
    private readonly onReadsChanged: (panelId: string) => void = () => {},
  ) {}

  private discard(panelId: string): void {
    for (const read of this.entries.get(panelId)?.reading.values() ?? []) read.release();
    this.entries.delete(panelId);
  }

  private workspace(): DraftWorkspace {
    const state = this.readWorkspace();
    // 更换文件根会保留整张面板表。重新载入面板表才是新的会话集合。
    if (state.panels !== this.panels) {
      for (const id of this.entries.keys()) this.discard(id);
      this.panels = state.panels;
    }
    return state;
  }

  private currentEntry(state: DraftWorkspace, panelId: string, includeArchived = false): PanelMedia | undefined {
    const entry = this.entries.get(panelId);
    if (!entry) return;
    if (Object.hasOwn(state.panels, panelId)) {
      const active = state.panels[panelId];
      if (active.createdAt === entry.createdAt) {
        entry.privacy = active.privacy === true;
        return entry;
      }
    } else if (!entry.privacy && hasDraftContent(entry) && this.hasArchive(panelId, entry.createdAt)) {
      for (const field of Object.values(entry.fields)) field.lease = null;
      return includeArchived ? entry : undefined;
    }
    this.discard(panelId);
  }

  private ownedWorkspace(panelId: string, owner: DraftOwner | null): DraftWorkspace | null {
    if (!owner) return null;
    const state = this.workspace();
    return panelHost(state, panelId) === owner.hostKey ? state : null;
  }

  private ensureEntry(state: DraftWorkspace, panelId: string): PanelMedia {
    const existing = this.currentEntry(state, panelId);
    if (existing) return existing;
    const panel: PanelMedia = {
      createdAt: state.panels[panelId].createdAt, privacy: state.panels[panelId].privacy === true,
      host: panelHost(state, panelId), fields: {}, rejected: new Map(),
      reading: new Map(), ready: new Map(), readReceipts: new Map(),
    };
    this.entries.set(panelId, panel);
    return panel;
  }

  /** 归档仅保存面板本体。待发媒体在当前进程内可随归档恢复。 */
  hasContent(panelId: string): boolean {
    const panel = this.currentEntry(this.workspace(), panelId);
    return panel ? hasDraftContent(panel) : false;
  }

  isOwnedBy(panelId: string, owner: DraftOwner | null): boolean {
    return this.ownedWorkspace(panelId, owner) !== null;
  }

  /** 布局改变时撤回旧窗口的凭据，归档消失时释放媒体。 */
  reconcile(): void {
    const state = this.workspace();
    for (const panelId of this.entries.keys()) {
      const panel = this.currentEntry(state, panelId, true);
      if (!panel) continue;
      const host = panelHost(state, panelId);
      for (const entry of Object.values(panel.fields)) {
        if (entry.lease?.hostKey !== host) entry.lease = null;
      }
      if (panel.host !== host) {
        panel.host = host;
        if (host && (panel.reading.size || panel.ready.size)) this.onReadsChanged(panelId);
      }
    }
  }

  claim(panelId: unknown, field: unknown, owner: DraftOwner | null): { token: number; value: DraftValue | null } | null {
    if (!owner || typeof panelId !== 'string' || !isField(field)) return null;
    const state = this.workspace();
    if (panelHost(state, panelId) !== owner.hostKey) return null;

    const panel = this.ensureEntry(state, panelId);
    const stored = panel.fields[field]?.value ?? null;
    const token = ++this.nextToken;
    panel.fields[field] = { lease: { ...owner, token }, value: stored };
    return { token, value: stored?.slice() ?? null };
  }

  set(panelId: unknown, field: unknown, token: unknown, value: unknown, owner: DraftOwner | null, reads?: unknown): boolean {
    if (!owner || typeof panelId !== 'string' || !isField(field)) return false;
    const state = this.workspace();
    if (panelHost(state, panelId) !== owner.hostKey) return false;

    const panel = this.currentEntry(state, panelId);
    const entry = panel?.fields[field];
    const lease = entry?.lease;
    if (!lease || lease.token !== token || lease.webContentsId !== owner.webContentsId || lease.hostKey !== owner.hostKey) return false;
    if (!isDraftValue(field, value)) return false;
    entry.value = value.slice();
    if (field === 'shots' && panel && Array.isArray(reads)) {
      let changed = false;
      for (const id of reads) if (typeof id === 'string' && panel.ready.delete(id)) changed = true;
      if (changed) this.onReadsChanged(panelId);
    }
    return true;
  }

  startRead(
    panelId: unknown, id: unknown, count: unknown, owner: DraftOwner | null,
    onDestroyed: (abort: () => void) => () => void,
  ): boolean {
    if (!owner || typeof panelId !== 'string' || typeof id !== 'string' || !id
      || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return false;
    const state = this.ownedWorkspace(panelId, owner);
    if (!state) return false;
    const panel = this.ensureEntry(state, panelId);
    if (panel.readReceipts.has(id)) return false;
    panel.readReceipts.set(id, null);

    const expire = () => this.settleRead(
      panelId, { id, shots: [], error: t('图片读取已中断，请重新添加。') }, owner.webContentsId, 'interrupted',
    );
    const timer = setTimeout(expire, DRAFT_READ_TIMEOUT_MS);
    timer.unref();
    const unsubscribe = onDestroyed(expire);
    panel.reading.set(id, {
      source: owner.webContentsId,
      count,
      release: () => { clearTimeout(timer); unsubscribe(); },
    });
    this.onReadsChanged(panelId);
    return true;
  }

  finishRead(panelId: unknown, id: unknown, shots: unknown, error: unknown, source: number): boolean {
    if (typeof panelId !== 'string' || typeof id !== 'string' || typeof error !== 'string' || !isDraftValue('shots', shots)) return false;
    return this.settleRead(panelId, { id, shots: shots as string[], error }, source, 'source');
  }

  private settleRead(
    panelId: string, result: DraftReadResult, source: number, completion: 'source' | 'interrupted',
  ): boolean {
    const panel = this.currentEntry(this.workspace(), panelId, true);
    if (!panel) return false;
    const { id, shots } = result;
    const receipt = panel.readReceipts.get(id);
    // 结果被宿主取走后，原来源仍可能补问一次回执。只保留来源和张数。
    if (receipt) return completion === 'source' && receipt.source === source && shots.length <= receipt.count;

    const read = panel.reading.get(id);
    if (!read || read.source !== source || shots.length > read.count) return false;
    panel.reading.delete(id);
    read.release();
    panel.ready.set(id, { ...result, shots: shots.slice() });
    if (completion === 'source') panel.readReceipts.set(id, { source, count: read.count });
    this.onReadsChanged(panelId);
    return true;
  }

  getReads(panelId: unknown, owner: DraftOwner | null): DraftReadState | null {
    if (typeof panelId !== 'string') return null;
    const state = this.ownedWorkspace(panelId, owner);
    if (!state) return null;
    const panel = this.currentEntry(state, panelId);
    return {
      pending: panel ? [...panel.reading.values()].reduce((count, read) => count + read.count, 0) : 0,
      ready: panel ? [...panel.ready.values()] : [],
    };
  }

  hasDraftReads(panelId: string): boolean {
    const panel = this.currentEntry(this.workspace(), panelId);
    return Boolean(panel && (panel.reading.size || panel.ready.size));
  }

  readingFrom(source: number): boolean {
    for (const panel of this.entries.values()) {
      for (const read of panel.reading.values()) if (read.source === source) return true;
    }
    return false;
  }

  /** 发件窗可能先退场。入站时验它的归属，拒绝后只验原面板实例是否还在。 */
  captureRejection(panelId: unknown, value: unknown, owner: DraftOwner | null): (() => string | undefined) | undefined {
    if (typeof panelId !== 'string' || !isSubmitDraft(value)) return;
    const state = this.ownedWorkspace(panelId, owner);
    if (!state) return;
    const panel = this.ensureEntry(state, panelId);
    return () => {
      if (this.currentEntry(this.workspace(), panelId) !== panel) return;
      const { id, draft, shots, quoted } = value;
      if (!panel.rejected.has(id)) {
        panel.rejected.set(id, { id, draft, shots, quoted });
        this.onRejectedChanged(panelId);
      }
      return id;
    };
  }

  getRejected(panelId: unknown, owner: DraftOwner | null): ChatSubmitDraft[] {
    if (typeof panelId !== 'string') return [];
    const state = this.ownedWorkspace(panelId, owner);
    const panel = state && this.currentEntry(state, panelId);
    return panel ? [...panel.rejected.values()].filter((draft): draft is ChatSubmitDraft => draft !== null) : [];
  }

  resolveRejected(
    panelId: unknown, ids: unknown, merged: unknown, owner: DraftOwner | null,
    writeDraft?: (panelId: string, draft: string) => boolean,
  ): boolean {
    if (typeof panelId !== 'string' || !Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === 'string')) return false;
    if (merged !== null && !isDraftContent(merged)) return false;
    const state = this.ownedWorkspace(panelId, owner);
    const panel = state && this.currentEntry(state, panelId);
    const selected = new Set<string>(ids);
    if (!panel || [...selected].some((id) => !panel.rejected.get(id))) return false;
    if (merged !== null) {
      if (!writeDraft?.(panelId, merged.draft)) return false;
      panel.fields.shots = { lease: panel.fields.shots?.lease ?? null, value: merged.shots.slice() };
      panel.fields.quotes = { lease: panel.fields.quotes?.lease ?? null, value: merged.quoted.slice() };
    }
    // 同一拒绝回执重复到达时，已接回或丢弃的草稿不能再次出现。
    for (const id of selected) panel.rejected.set(id, null);
    this.onRejectedChanged(panelId);
    return true;
  }
}

export function registerDraftMediaIpc(
  ipcMain: Pick<IpcMain, 'handle'>,
  drafts: DraftMedia,
  sourceOf: (event: unknown) => DraftOwner | null,
  writeDraft?: (panelId: string, draft: string) => boolean,
): void {
  ipcMain.handle('chat:claimDraftMedia', (event, panelId: unknown, field: unknown) =>
    drafts.claim(panelId, field, sourceOf(event)));
  ipcMain.handle('chat:setDraftMedia', (event, panelId: unknown, field: unknown, token: unknown, value: unknown, reads?: unknown) =>
    drafts.set(panelId, field, token, value, sourceOf(event), reads));
  ipcMain.handle('chat:startDraftRead', (event, panelId: unknown, id: unknown, count: unknown) =>
    drafts.startRead(panelId, id, count, sourceOf(event), (abort) => {
      const sender = event.sender;
      sender.once('destroyed', abort);
      sender.once('render-process-gone', abort);
      return () => {
        sender.off('destroyed', abort);
        sender.off('render-process-gone', abort);
      };
    }));
  ipcMain.handle('chat:finishDraftRead', (event, panelId: unknown, id: unknown, shots: unknown, error: unknown) =>
    drafts.finishRead(panelId, id, shots, error, event.sender.id));
  ipcMain.handle('chat:getDraftReads', (event, panelId: unknown) => drafts.getReads(panelId, sourceOf(event)));
  ipcMain.handle('chat:getRejectedDrafts', (event, panelId: unknown) =>
    drafts.getRejected(panelId, sourceOf(event)));
  ipcMain.handle('chat:resolveRejectedDrafts', (event, panelId: unknown, ids: unknown, merged: unknown) =>
    drafts.resolveRejected(panelId, ids, merged, sourceOf(event), writeDraft));
}
