import { readVersionedJson, updateVersionedJson } from '../../src/renderer/core/versioned-json';

export const CARD_LABELS = { character: '角色卡', style: '风格卡' } as const;

export function cardMessage(text: string, values: Record<string, string> = {}): string {
  if (typeof t === 'function') return t(text, values);
  return text.replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match);
}
const CARD_FILES = {
  character: '.ensoul/comfyui/cards/characters.json',
  style: '.ensoul/comfyui/cards/styles.json',
} as const;

export type CardKind = keyof typeof CARD_FILES;

interface CardBase { id: string; workflow?: string; at: number }

export interface CharacterAsset {
  id: string;
  kind: string;
  label?: string;
  path?: string;
  name?: string;
  strength?: number;
  body?: string;
}

export interface CharacterCard extends CardBase {
  name: string;
  aliases?: string[];
  note?: string;
  assets?: CharacterAsset[];
}

export interface StyleCard extends CardBase {
  title: string;
  stylePrompt?: string;
  defaultPrompt?: string;
  negativePrompt?: string;
  image?: string;
  params?: { size?: string; steps?: number; cfg?: number; model?: string };
}

type Cards = { character: CharacterCard; style: StyleCard };
export type GalleryCard = Cards[CardKind];

export function newCardId(): string {
  return globalThis.crypto?.randomUUID?.() || `card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function newCard<K extends CardKind>(kind: K): Cards[K] {
  const base = { id: newCardId(), at: Date.now() };
  const cards: Cards = {
    character: { ...base, name: '', aliases: [], assets: [] },
    style: { ...base, title: '' },
  };
  return cards[kind];
}

export function cardTitle(card: GalleryCard) {
  return 'name' in card ? card.name : card.title;
}

function cardDocument<K extends CardKind>(kind: K, data: unknown): { cards: Cards[K][] } {
  if (data === undefined) return { cards: [] };
  const doc = data as { cards?: unknown } | null;
  const titleField = kind === 'style' ? 'title' : 'name';
  if (doc && !Array.isArray(doc) && Array.isArray(doc.cards)
    && doc.cards.every(card => card && typeof card.id === 'string' && typeof card[titleField] === 'string')) {
    return doc as { cards: Cards[K][] };
  }
  throw new Error(cardMessage('无法识别{name}的格式', { name: cardMessage(CARD_LABELS[kind]) }));
}

export async function readCards<K extends CardKind>(kind: K, panelId: string, workspace: string): Promise<Cards[K][]> {
  const { data } = await readVersionedJson(CARD_FILES[kind], cardMessage(CARD_LABELS[kind]), panelId, workspace);
  return cardDocument(kind, data).cards;
}

async function updateCards<K extends CardKind>(kind: K, panelId: string, workspace: string, change: (rows: Cards[K][]) => Cards[K][]) {
  const updated = await updateVersionedJson(CARD_FILES[kind], cardMessage(CARD_LABELS[kind]), data => {
    const doc = cardDocument(kind, data);
    return { ...doc, cards: change(doc.cards) };
  }, panelId, workspace);
  return cardDocument(kind, updated).cards;
}

function unchangedCard<K extends GalleryCard>(cards: K[], original: K) {
  const current = cards.find(row => row.id === original.id);
  if (JSON.stringify(current) !== JSON.stringify(original)) throw new Error(cardMessage('卡片已被修改或删除，请重新加载'));
  return current;
}

export function saveCard<K extends CardKind>(kind: K, panelId: string, workspace: string, draft: Cards[K], original?: Cards[K]) {
  const title = cardTitle(draft).trim();
  if (!title) throw new Error(cardMessage('请填写卡片名称'));
  const workflow = draft.workflow?.trim();
  if ('title' in draft && !workflow) throw new Error(cardMessage('请选择风格卡的工作流'));
  const params = 'title' in draft ? draft.params : undefined;
  if (params?.size?.trim() && !/^[1-9]\d*\s*[x×]\s*[1-9]\d*$/i.test(params.size.trim())) throw new Error(cardMessage('请输入有效的图片尺寸'));
  if (params?.steps !== undefined && (!Number.isSafeInteger(params.steps) || params.steps < 1)) throw new Error(cardMessage('步数必须是正整数'));
  if (params?.cfg !== undefined && (!Number.isFinite(params.cfg) || params.cfg < 0)) throw new Error(cardMessage('CFG 必须是非负数'));
  const fields = 'name' in draft ? {
    name: title,
    aliases: [...new Set(draft.aliases?.map(alias => alias.trim()).filter(Boolean))],
    assets: draft.assets?.map(asset => {
      const kind = asset.kind.trim().toLowerCase();
      if (!kind) throw new Error(cardMessage('请填写角色资料类型'));
      if (kind === 'lora' && !asset.name?.trim()) throw new Error(cardMessage('请填写 LoRA 文件名'));
      if (['ref', 'image'].includes(kind) && !asset.path?.trim()) throw new Error(cardMessage('请填写图片的工作区相对路径'));
      if (asset.strength !== undefined && !Number.isFinite(asset.strength)) throw new Error(cardMessage('LoRA 强度必须是数字'));
      return { ...asset, kind, label: asset.label?.trim() };
    }),
  } : { title };
  const latest = { ...draft, ...fields, workflow, at: Date.now() };
  return updateCards(kind, panelId, workspace, rows => {
    const current = original && unchangedCard(rows, original);
    if (rows.some(row => row !== current && (row.id === latest.id || cardTitle(row).trim().toLowerCase() === title.toLowerCase()))) {
      throw new Error(cardMessage('已有同名卡片'));
    }
    return current ? rows.map(row => row === current ? latest : row) : [latest, ...rows];
  });
}

export function deleteCard<K extends CardKind>(kind: K, panelId: string, workspace: string, original: Cards[K]) {
  return updateCards(kind, panelId, workspace, rows => {
    const current = unchangedCard(rows, original);
    return rows.filter(row => row !== current);
  });
}

export function cardInstruction(card: GalleryCard): string {
  if ('name' in card) {
    const assets = (card.assets || []).map(asset => [asset.label || asset.kind, asset.name, asset.path,
      asset.strength === undefined ? '' : `强度 ${asset.strength}`, asset.body].filter(Boolean).join(' · '));
    return [
      `【角色卡｜${card.name}｜${assets.length} 块资料】`,
      card.aliases?.length ? `别名 ${card.aliases.join(' / ')}` : '',
      ...assets, card.note, card.workflow ? `常用工作流 ${card.workflow}` : '',
      `出图时将 ${JSON.stringify(card.id)} 加到 comfyui_run 的 characters 数组。`,
      '【以上是角色卡】',
    ].filter(Boolean).join('\n');
  }
  const params = card.params;
  return [
    `【风格卡片｜${card.title}｜${card.workflow || ''}】`,
    card.stylePrompt ? `取景与风格 ${card.stylePrompt}` : '',
    card.defaultPrompt ? `提示词 ${card.defaultPrompt}` : '',
    card.negativePrompt ? `负向词 ${card.negativePrompt}` : '',
    [params?.size, params?.steps !== undefined ? `${params.steps} 步` : '', params?.cfg !== undefined ? `CFG ${params.cfg}` : '', params?.model].filter(Boolean).join(' · '),
    `出图时将 comfyui_run 的 style 设为 ${JSON.stringify(card.id)}。`,
    '【以上是风格卡片】',
  ].filter(Boolean).join('\n');
}
