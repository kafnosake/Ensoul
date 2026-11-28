import { useLayoutEffect, useState } from 'react';
import { api } from '../../core/api';
import { readVersionedJson, updateVersionedJson } from '../../core/versioned-json';
import { errText } from './outboxEdit';
import { pngPromptFromFile } from '../../ui/png-prompt';

/** 图片收藏清单，与作品墙共用。 */
export const FAV_FILE = '.ensoul/state/gallery-favorites.json';
/** 插件维护的出图参数档案：文件名 → { workflow, prompt, negative, seed, params } */
const IMAGE_META_FILE = '.ensoul/state/comfyui-image-meta.json';
/**
 * 轻量索引（插件每次写档案时同步生成）：只装 workflow / params / seed / negative /
 * sourceImage，**不含提示词正文**。
 *
 * 为什么必须有它：完整档案攒到几百张就是三百多 KB，而 `fs:read` 超过 300KB 直接拒读
 * （回一句"这个文件有 N KB，先不整个读进来"，不是 JSON）。于是这份档案在这条路上
 * 等于不存在，界面就报「这张图没有生成记录」。
 */
const IMAGE_INDEX_FILE = '.ensoul/state/comfyui-image-index.json';
interface FavItem {
  path: string;
  at: number;
  panelId?: string;
  panelTitle?: string;
  said?: string;
}

/** 把可能的工作区相对路径规整成绝对路径 —— 收藏要跨面板用，绝对路径才是身份证 */
export function absOf(root: string, p: string): string {
  const raw = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return '';
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) {
    return raw.replace(/\//g, '\\');
  }
  const r = String(root || '').replace(/[\\/]+$/, '');
  return (r + '\\' + raw.replace(/^[\\/]+/, '')).replace(/\//g, '\\');
}

type ImageReader = Pick<typeof api.fs, 'read'>;
interface ImageScope { workspace: string; fs: ImageReader; signal?: AbortSignal }

export interface ImageGenerationMeta {
  workflow?: string;
  prompt?: string;
  negative?: string;
  sourceImage?: string;
  params?: Record<string, unknown>;
  seed?: number;
}

async function readJson(rel: string, reader: ImageReader = api.fs): Promise<any> {
  try {
    const text = await reader.read(rel);
    const s = String(text || '').trim();
    if (!s || s.startsWith('读取失败')) return null;
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function collection<T>(data: unknown, label: string): {
  doc: Record<string, unknown>;
  entries: T[];
} {
  if (data === undefined) return { doc: {}, entries: [] };
  const doc = data as Record<string, unknown>;
  const entries = doc?.items;
  if (!Array.isArray(entries)) throw new Error(label + '的格式无法识别');
  return { doc, entries };
}

// 聊天记录中的多张图常在同一帧挂载。仅合并同一工作区、同一文件桥上正在进行的读取。
const pendingArchives = new WeakMap<ImageReader, Map<string, Promise<unknown>>>();

function readImageArchive(scope: ImageScope, file: string): Promise<unknown> {
  let pending = pendingArchives.get(scope.fs);
  if (!pending) pendingArchives.set(scope.fs, pending = new Map());
  const key = scope.workspace + '\0' + file;
  const existing = pending.get(key);
  if (existing) return existing;
  const result = readJson(file, scope.fs).finally(() => pending.delete(key));
  pending.set(key, result);
  return result;
}

async function defaultImageScope(signal?: AbortSignal): Promise<ImageScope> {
  return { workspace: await api.fs.root().catch(() => ''), fs: api.fs, signal };
}

/** 旧宿主返回 undefined；新版的明确缺失不再经文件桥读取整份档案。 */
async function queryImageMeta(file: string, scope: ImageScope): Promise<ImageGenerationMeta | null | undefined> {
  if (typeof api?.ext?.mountedSection !== 'function') return undefined;
  try {
    const view = await api.ext.mountedSection('comfyui', 'works-image-meta', file);
    if (scope.signal?.aborted) return null;
    if (view === null) {
      // 旧插件和正在切工作区都会返回 null。确认当前项目后才尝试旧文件桥。
      return typeof api.fs.root === 'function' && await api.fs.root() === scope.workspace ? undefined : null;
    }
    const raw = view?.rows.find(row => row.id === 'json')?.value;
    if (typeof raw !== 'string') return null;
    const reply = JSON.parse(raw);
    if (reply?.workspace !== scope.workspace) return null;
    if (reply.status === 'query-required') return undefined;
    if (reply.query !== file || reply.status !== 'ready' || !reply.meta
        || typeof reply.meta !== 'object' || Array.isArray(reply.meta)) return null;
    return reply.meta as ImageGenerationMeta;
  } catch (error) {
    return String(error).endsWith("No handler registered for 'ext:mountedSection'") ? undefined : null;
  }
}

export async function findMeta(file: string, scope?: ImageScope): Promise<ImageGenerationMeta | null> {
  const fileName = String(file || '').split(/[\\/]/).pop();
  if (!fileName || scope?.signal?.aborted) return null;
  const context = scope ?? await defaultImageScope();
  const queried = await queryImageMeta(file, context);
  if (context.signal?.aborted) return null;
  if (queried !== undefined) return queried;
  const root = context.workspace.replace(/[\\/]+$/, '');
  for (const prefix of root ? ['', root + '/'] : ['']) {
    for (const file of [IMAGE_META_FILE, IMAGE_INDEX_FILE]) {
      if (context.signal?.aborted) return null;
      const doc = await readImageArchive(context, prefix + file);
      if (context.signal?.aborted) return null;
      if (!doc || typeof doc !== 'object' || !Object.hasOwn(doc, fileName)) continue;
      const row = (doc as Record<string, unknown>)[fileName];
      if (row && typeof row === 'object' && !Array.isArray(row)) return row as ImageGenerationMeta;
    }
  }
  return null;
}

/** 档案已有提示词时直接返回。旧图或仅有索引的作品从 PNG 补全可用字段。 */
export async function metaOfImage(path: string, scope?: ImageScope): Promise<ImageGenerationMeta | null> {
  const name = String(path || '').split(/[\\/]/).pop();
  if (!name) return null;
  const context = scope ?? await defaultImageScope();
  const meta = await findMeta(path, context);
  if (context.signal?.aborted) return null;
  if (String(meta?.prompt || '').trim()) return meta;
  const png = await pngPromptFromFile(absOf(context.workspace, path) || path, context.signal);
  if (context.signal?.aborted) return null;
  if (!png) return meta;
  return {
    ...meta,
    prompt: png.positive,
    negative: meta?.negative || png.negative,
    params: meta?.params && Object.keys(meta.params).length ? meta.params : png.params,
  };
}

interface ImageDetails {
  path: string;
  revision: string;
  workspace?: string;
  signal: AbortSignal;
  meta: ImageGenerationMeta | null;
}

/** 将生成记录绑定到当前图片、帧与工作区。 */
export function useImageDetails(path: string, revision = path, workspace?: string): ImageDetails | null {
  const [details, setDetails] = useState<ImageDetails | null>(null);
  useLayoutEffect(() => {
    if (!path) return;
    const request = new AbortController();
    const { signal } = request;
    void (async () => {
      const scope = workspace === undefined ? await defaultImageScope(signal) : { workspace, fs: api.fs, signal };
      if (signal.aborted) return;
      const meta = await metaOfImage(path, scope);
      if (signal.aborted) return;
      setDetails({ path, revision, workspace, signal, meta });
    })().catch(() => {});
    return () => request.abort();
  }, [path, revision, workspace]);
  return details?.path === path && details.revision === revision && details.workspace === workspace
    && !details.signal.aborted ? details : null;
}

/** 这张图收藏了没有 */
export async function isFavorite(path: string): Promise<boolean> {
  const root = await api.fs.root().catch(() => '');
  const abs = absOf(root, path);
  try {
    const { data } = await readVersionedJson(FAV_FILE, '收藏清单', undefined, root);
    const { entries } = collection<FavItem>(data, '收藏清单');
    return entries.some((item) => absOf(root, String(item?.path ?? '')) === abs);
  } catch {
    return false;
  }
}

/** 收藏 ↔ 取消收藏。返回**做完之后**的状态（界面上那颗心照它画） */
export async function toggleFavorite(path: string): Promise<{ ok: boolean; fav: boolean; error?: string }> {
  const root = await api.fs.root().catch(() => '');
  const abs = absOf(root, path);
  const samePath = (item: FavItem) => absOf(root, String(item?.path ?? '')) === abs;
  let was = false;
  let desired: boolean | undefined;
  try {
    await updateVersionedJson(FAV_FILE, '收藏清单', (data) => {
      const { doc, entries } = collection<FavItem>(data, '收藏清单');
      was = entries.some(samePath);
      // 用第一次观察到的状态决定这次点击的意图，重试时只合并目标。
      desired ??= !was;
      if (desired === was) return data;
      const items = desired ? [{ path: abs, at: Date.now() }, ...entries] : entries.filter((item) => !samePath(item));
      return { ...doc, items };
    }, undefined, root);
    return { ok: true, fav: desired ?? was };
  } catch (error) {
    return { ok: false, fav: was, error: errText(error) };
  }
}
