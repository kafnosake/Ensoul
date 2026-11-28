import { writeFileAtomicSync } from './atomic-write';
import * as fs from 'fs';
import * as path from 'path';
import { isHumanMessage } from '../shared/chat-history';
import { isComponentPanel, isDerivedPanel, type ClosedRef, type Panel, type PurgeReport } from '../shared/types';
import { readTextFile } from './chat-core';
import { userDataPath } from './paths';
import type { ClosedTabPlacement } from './workspace';

export const closedDir = () => userDataPath('closed');
export const closedFile = (id: string) => path.join(closedDir(), `${id}.json`);

const PEEK_BYTES = 4096;
const DERIVED_RE = /"derivedFrom"\s*:\s*"[^"]+"|"origin"\s*:\s*"panel-/;

function isBlankPanel(panel: Panel): boolean {
  if (panel.kind !== 'chat' || isComponentPanel(panel)) return false;
  for (const items of [panel.chat, panel.revisions, panel.redoRevisions, panel.outbox]) {
    if (Array.isArray(items) && items.length) return false;
  }
  if (panel.draft?.trim() || panel.file || panel.compact) return false;
  const spec = panel.spec;
  return !spec || !(
    spec.text?.trim() || spec.systemPrompt?.trim() || spec.actions?.length || spec.fields?.length
  );
}

type ClosedPanelRecord = Panel & {
  closedPlacement?: ClosedTabPlacement;
  replacedInlineHash?: string;
  keptForDraftMedia?: true;
};

/** 纯机器派生轨迹和空会话在关闭时直接退出。有人聊过的派生会话可从历史回到布局。 */
export function panelArchiveSnapshot(panel: Panel, hasDraftMedia = false): ClosedPanelRecord | null {
  if (!isDerivedPanel(panel)) {
    if (!isBlankPanel(panel)) return panel;
    return hasDraftMedia ? { ...panel, keptForDraftMedia: true } : null;
  }

  const hasConversation = panel.chat?.some((message) => {
    if (!isHumanMessage(message)) return false;
    const text = String(message.content ?? '').trim();
    return !text.startsWith('【派单令牌') && Boolean(text || message.images?.length || message.videos?.length);
  });
  if (!hasConversation) return null;
  const { derivedFrom: _parent, ...archive } = panel;
  if (typeof archive.origin === 'string' && archive.origin.startsWith('panel-')) archive.origin = 'ai';
  return archive;
}

/** 落盘成功之后，调用方才可从布局移走面板。原归档在改名前仍可读。 */
export function writePanelArchiveFile(file: string, body: object): void {
  writeFileAtomicSync(file, JSON.stringify(body, null, 2));
}

function readSlice(fd: number, offset: number): string {
  const buffer = Buffer.alloc(PEEK_BYTES);
  const length = fs.readSync(fd, buffer, 0, buffer.length, offset);
  return buffer.subarray(0, length).toString('utf8');
}

function readReference(file: string): ClosedRef | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(closedDir(), file), 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const head = readSlice(fd, 0);
    if (DERIVED_RE.test(head)) return null;
    // 老派生档的来源字段可能排在很长的对话后面。
    if (stat.size > PEEK_BYTES) {
      let tail = '';
      try { tail = readSlice(fd, stat.size - PEEK_BYTES); } catch { /* 还能用文件头列出归档 */ }
      if (DERIVED_RE.test(tail)) return null;
    }
    const id = file.slice(0, -'.json'.length);
    const titleMatch = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
    let title = id;
    if (titleMatch) {
      try { title = JSON.parse(`"${titleMatch[1]}"`); } catch { title = titleMatch[1]; }
    }
    const kind = /"kind"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head)?.[1] ?? 'chat';
    return { id, title, kind, closedAt: stat.mtimeMs, bytes: stat.size, file };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 目录是历史会话索引的真源，列表只读短片段。 */
export class ClosedPanelArchive {
  private cache: { key: number; list: ClosedRef[] } | null = null;

  write(id: string, panel: ClosedPanelRecord): void {
    writePanelArchiveFile(closedFile(id), panel);
    this.cache = null;
  }

  has(id: string): boolean {
    return fs.statSync(closedFile(id), { throwIfNoEntry: false })?.isFile() === true;
  }

  read(id: string): ClosedPanelRecord | null {
    try {
      const panel = JSON.parse(readTextFile(closedFile(id))) as ClosedPanelRecord | null;
      return panel && Array.isArray(panel.chat) ? panel : null;
    } catch {
      return null;
    }
  }

  remove(id: string, report?: PurgeReport): void {
    const file = closedFile(id);
    try {
      fs.unlinkSync(file);
      report?.removed.push(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        report?.failed.push(file);
        return;
      }
    }
    this.cache = null;
  }

  list(): ClosedRef[] {
    let key: number;
    let files: string[];
    try {
      key = fs.statSync(closedDir()).mtimeMs;
      if (this.cache?.key === key) return this.cache.list;
      files = fs.readdirSync(closedDir()).filter((file) => file.endsWith('.json'));
    } catch {
      return [];
    }
    const list = files.map(readReference).filter((ref) => ref !== null).sort((a, b) => b.closedAt - a.closedAt);
    this.cache = { key, list };
    return list;
  }

  /** 启动时清掉旧版留下的空会话。超过 4 KB 的归档无需整份读取。 */
  pruneBlank(): number {
    let files: string[];
    try {
      files = fs.readdirSync(closedDir()).filter((file) => file.endsWith('.json'));
    } catch {
      return 0;
    }
    let removed = 0;
    for (const file of files) {
      const full = path.join(closedDir(), file);
      try {
        if (fs.statSync(full).size > PEEK_BYTES) continue;
        const panel = JSON.parse(readTextFile(full)) as ClosedPanelRecord | null;
        if (!panel || !isBlankPanel(panel)) continue;
        // 附件草稿可能只有进程内媒体。新归档显式记录保留理由；旧的关闭元数据也能说明归档有用。
        if (panel.keptForDraftMedia === true || panel.closedPlacement?.tabId || panel.replacedInlineHash) continue;
        fs.unlinkSync(full);
        removed++;
      } catch {
        /* 读不到或删不掉的归档留在原处 */
      }
    }
    if (removed) this.cache = null;
    return removed;
  }
}
