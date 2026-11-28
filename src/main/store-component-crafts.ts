import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { isComponentPanel, type ComponentRef, type Panel, type PanelKind } from '../shared/types';
import { writeFileAtomicSync } from './atomic-write';
import { readTextFile } from './chat-core';
import { workspaceRoot } from './fsapi';
import { appPath } from './paths';
import { runtimePath } from './storage';

/** 个人做法固定存全局；项目发布的副本和自带模板只作为读取来源。 */
export const craftDir = () => runtimePath('.ensoul/library/components', workspaceRoot());
export const legacyCraftFile = () => runtimePath('.ensoul/library/presets.json', workspaceRoot());

/** 面板 id 当文件名：只留安全字符，免得一个怪 id 把文件写到目录外去 */
function safeCraftId(id: string): string {
  const s = String(id || '').trim().replace(/[^A-Za-z0-9._-]/g, '_');
  return s && s !== '.' && s !== '..' ? s : 'unnamed';
}

export const craftFileOf = (id: string) => path.join(craftDir(), `${safeCraftId(id)}.json`);
const removedCraftFile = (id: string) => path.join(craftDir(), '.removed', `${safeCraftId(id)}.json`);
export const craftRemoved = (id: string) => fs.existsSync(removedCraftFile(id));

/** 老的单文件里那些做法（没这份文件、或者坏了，都当没有，不吵） */
export function readLegacyCrafts(file = legacyCraftFile()): any[] {
  try {
    const j = JSON.parse(readTextFile(file));
    return Array.isArray(j?.items) ? j.items : [];
  } catch {
    return [];
  }
}

/**
 * 认一条做法归谁：**面板 id**。
 * 老条目没有 panel 字段时退回它自己的 id —— 老版本恰好是把面板 id 写进 id 的。
 */
export const craftOwner = (o: any, fallback = ''): string =>
  String(o?.panel || o?.id || fallback || '').trim();

function readEntries(file: string, legacy: boolean): any[] {
  const data = JSON.parse(readTextFile(file));
  if (legacy) return Array.isArray(data?.items) ? data.items : [];
  return data && typeof data === 'object' ? [data] : [];
}

/** 个人模板优先，其次是项目和应用模板。同一目录只扫描一次。 */
function scanCrafts(read = readEntries): any[] {
  const out: any[] = [];
  const owners = new Set<string>();
  const directories = new Set<string>();
  const workspace = workspaceRoot();
  const sources = [
    { dir: craftDir(), legacy: legacyCraftFile(), source: 'global' },
    ...(workspace ? [{ dir: path.join(workspace, '.ensoul/library/components'), legacy: path.join(workspace, '.ensoul/library/presets.json'), source: 'ws' }] : []),
    { dir: appPath('.ensoul', 'library', 'components'), legacy: appPath('.ensoul', 'library', 'presets.json'), source: 'app' },
  ];
  for (const { dir, legacy, source } of sources) {
    if (directories.has(dir)) continue;
    directories.add(dir);
    const collect = (file: string, fallback?: string) => {
      try {
        for (const item of read(file, fallback === undefined)) {
          const owner = craftOwner(item, fallback);
          if (!owner || owners.has(owner) || craftRemoved(owner)) continue;
          owners.add(owner);
          out.push({ ...item, panel: owner, source, craftPath: file });
        }
      } catch { /* 文件尚未创建、损坏或在扫描期间被移走 */ }
    };
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.json')) collect(path.join(dir, name), name.slice(0, -5));
      }
    } catch { /* 目录可能尚未创建，旧版单文件仍可读取 */ }
    collect(legacy);
  }
  return out;
}

interface CraftSummary {
  id?: string;
  panel?: string;
  name?: string;
  title?: string;
  kind?: PanelKind;
  at?: number;
  note?: string;
  bytes: number;
  stamp: string;
  legacy: boolean;
}
type SummaryFile = { stamp: string; rows: CraftSummary[] };
let summaries = new Map<string, SummaryFile>();

/** 工作区广播只需要模板摘要；正文和提示词只在用户实际打开模板时读取。 */
function catalog() {
  const current = new Map<string, SummaryFile>();
  const items = scanCrafts((file, legacy) => {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) return [];
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    let entry = summaries.get(file);
    if (!entry || entry.stamp !== stamp) {
      let rows: CraftSummary[] = [];
      try {
        rows = readEntries(file, legacy).filter(Boolean).map(({ id, panel, name, title, kind, at, note }) => ({
          id, panel, name, title, kind, at, note: String(note || '').slice(0, 200),
          bytes: Number(stat.size), stamp, legacy,
        }));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      entry = { stamp, rows };
    }
    current.set(file, entry);
    return entry.rows;
  });
  summaries = current;
  return items;
}

export function readCrafts(id?: string): any[] {
  if (id === undefined) return scanCrafts();
  const hit = catalog().find((item) => item.panel === id);
  if (!hit) return [];
  try {
    const fallback = hit.legacy ? '' : path.basename(hit.craftPath, '.json');
    const item = readEntries(hit.craftPath, hit.legacy).find((entry) => craftOwner(entry, fallback) === id);
    return item ? [{ ...item, panel: id, source: hit.source, craftPath: hit.craftPath }] : [];
  } catch { return []; }
}

export function personalCraftCount(): number {
  return catalog().filter((item) => item.source === 'global').length;
}

export function craftRefs(): ComponentRef[] {
  return catalog().flatMap((item) => {
    const id = item.panel;
    const name = String(item.name || item.title || id).trim();
    if (!name) return [];
    return [{
      id, name, kind: item.kind || 'chat', component: name, pinned: false, savedAt: Number(item.at) || 0,
      bytes: item.bytes, file: '', craftOnly: true, craftFile: safeCraftId(id) + '.json',
      craftSource: item.source, craftVersion: item.stamp, ...(item.note ? { craftNote: item.note } : {}),
    }];
  });
}

/** 这一刻这块面板的做法（手上没有就返回 null —— 调用点退回本体里那份） */
export function craftOf(id: string): { look?: any; spec?: any; chatSide?: 'left' | 'right'; chatWSide?: number } | null {
  const [hit] = readCrafts(id);
  return hit ? { look: hit.look, spec: hit.spec, chatSide: hit.chatSide, chatWSide: hit.chatWSide } : null;
}

/**
 * 做法里那部分 spec —— **text 不算**。
 * text 是"里面此刻装着什么"（浏览器里就是当前地址，翻一页就变一次），
 * 跟着仓库走只会让一份可分发的文件天天脏 diff、还把本机地址捎进去。
 * 所以 text 留在本体里（那本来就在本机），做法文件只装"这块面板是干什么的"。
 */
function craftSpec(panel: Panel): Record<string, unknown> {
  const spec = { ...((panel.spec || {}) as unknown as Record<string, unknown>) };
  delete spec.text;
  return spec;
}

/**
 * 这份面板身上**还有做法吗** —— look 里还有键，或者去掉 text 的 spec 还剩字段。
 *
 * 这是"搬过家了没"的判据，非有不可：搬完家的本体长这样 `spec: { text: "..." }` ——
 * 光看 `!panel.spec` 会把它当成**没搬过**，于是再搬一次；而这一次手上已经没有做法了，
 * 写出来的就是空的 look + 空的 spec —— **把工作区里那份好端端的做法覆盖成空**。
 * 所以判"有没有做法"必须先把 text 摘掉再看。
 */
export function hasCraft(panel: { look?: unknown; spec?: unknown; chatSide?: unknown }): boolean {
  if (panel.look && typeof panel.look === 'object' && Object.keys(panel.look).length) return true;
  if (panel.chatSide) return true;
  return Object.keys(craftSpec(panel as Panel)).length > 0;
}

/**
 * 把一块面板这一刻的做法写进**它自己那件文件**。
 *
 * 返回值是「**磁盘上现在就是这份做法了吗**」，不是「这次写盘了没」——
 * 一样的时候它不重写（不然每次保存都动一次文件，git 里全是噪声），但那也算对。
 * 调用点靠它决定能不能把本体里那半摘掉：**只有确认真落好了才敢摘**。
 */
export function putCraft(panel: Panel, commitArchive?: () => void): boolean {
  if (!isComponentPanel(panel)) return false;
  // 手上没有做法（本体里摘过了、面板又没开）：什么都不做，
  // 别拿空值把那份好端端的做法覆盖成空的
  if (!hasCraft(panel)) return false;
  const name = String(panel.component || '').trim();
  if (!name || !panel.id) return false;

  const file = craftFileOf(panel.id);
  const spec = craftSpec(panel);
  let at = Date.now();
  /** 说明是人写的一句话，不是做法的一部分 —— 重写做法时别把它冲掉 */
  let note = '';
  let same = false;
  try {
    const cur = JSON.parse(readTextFile(file));
    note = String(cur?.note || '').trim().slice(0, 200);
    same =
      Boolean(cur) && craftOwner(cur) === panel.id &&
      cur.name === name &&
      cur.kind === panel.kind &&
      cur.title === (panel.title || '') &&
      JSON.stringify(cur.look) === JSON.stringify(panel.look) &&
      JSON.stringify(cur.spec) === JSON.stringify(spec) &&
      cur.chatSide === panel.chatSide &&
      cur.chatWSide === panel.chatWSide;
    at = Number(cur?.at) || at;
  } catch {
    /* 还没这份文件（或者坏了）：往下写就是了 */
  }

  const body = {
    id: panel.id,
    panel: panel.id,
    name,
    kind: panel.kind,
    title: panel.title || '',
    look: panel.look,
    spec,
    ...(panel.chatSide ? { chatSide: panel.chatSide } : {}),
    ...(panel.chatWSide ? { chatWSide: panel.chatWSide } : {}),
    ...(note ? { note } : {}),
    at,
  };
  const removed = removedCraftFile(panel.id);
  let removedBackup = fs.existsSync(removed) ? `${removed}.${randomUUID()}.tmp` : undefined;
  let recipeBackup = !same && (commitArchive || removedBackup) ? `${file}.${randomUUID()}.tmp` : undefined;
  let recipeWritten = false;
  let markerMoved = false;
  try {
    if (!same) {
      writeFileAtomicSync(file, JSON.stringify(body, null, 2) + '\n', { backup: recipeBackup });
      recipeWritten = true;
    }
    if (removedBackup) {
      fs.renameSync(removed, removedBackup);
      markerMoved = true;
    }
    commitArchive?.();
    return true;
  } catch (error) {
    // 本体未提交时，把模板和撤销标记改回原状。靠同卷改名恢复，磁盘满时也无需重写旧正文。
    if (markerMoved && removedBackup) {
      try { fs.renameSync(removedBackup, removed); }
      catch (restoreError) {
        console.error('[做法] 撤销标记恢复失败，保留原文件：', removedBackup, restoreError);
        removedBackup = undefined;
      }
    }
    if (recipeWritten && recipeBackup) {
      try {
        if (fs.existsSync(recipeBackup)) fs.renameSync(recipeBackup, file);
        else fs.unlinkSync(file);
      } catch (restoreError) {
        console.error('[做法] 原模板恢复失败：', recipeBackup, restoreError);
        recipeBackup = undefined;
      }
    }
    if (commitArchive) throw error;
    console.error('[做法] 提交失败：', error);
    return false;
  } finally {
    for (const backup of [recipeBackup, removedBackup]) {
      if (backup) {
        try { fs.unlinkSync(backup); } catch { /* 不存在或被占用的临时备份不影响提交 */ }
      }
    }
  }
}

/** 用户撤销了某个组件：**只删它自己那一件**，别人的文件一个都不碰 */
export function dropCraft(id: string): void {
  const marker = removedCraftFile(id);
  const alreadyRemoved = craftRemoved(id);
  if (!alreadyRemoved) writeFileAtomicSync(marker, JSON.stringify({ id, at: Date.now() }));
  try {
    const items = readLegacyCrafts();
    const keep = items.filter((item) => craftOwner(item) !== id);
    if (keep.length < items.length) {
      const legacy = legacyCraftFile();
      const raw = JSON.parse(readTextFile(legacy));
      writeFileAtomicSync(legacy, JSON.stringify({ ...raw, items: keep }, null, 2) + '\n');
    }
    try {
      fs.unlinkSync(craftFileOf(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } catch (error) {
    if (!alreadyRemoved) fs.unlinkSync(marker);
    throw error;
  }
}
