import { parse, type Document, type Node } from './desktop-ui';
import type { PanelSpec } from './types';

/**
 * 桌面组件（ensoul.desktop-ui.v1）的**定点**写入。
 *
 * ── 为什么要这一份东西 ─────────────────────────────────────────────────
 *
 * 从前便签失焦保存的做法是：把渲染时那一整份配置深拷贝一份、改掉其中一段文本、
 * 再把整份 JSON 回写进 `spec.text`。这有两个毛病：
 *
 *   ① 便签一个字都没改，只是失焦，也会触发一次写盘（面板 updatedAt 跟着跳，
 *      同面板别的组件的屏幕刷新也白排一次队）；
 *   ② 渲染层手里那份配置是**上一次广播**给它的快照。这中间只要同面板的别的组件
 *      被别处改过（工具改了时钟标题、用户在编辑器里加了节点、另一块窗口里改过），
 *      失焦保存就把整份**旧快照**写回去 —— 那些改动一声不吭地没了。
 *
 * 所以这里只做两件事，都在**文本层面**、都在主进程侧（真源就在这儿）：
 *   · `mergeNoteText`：拿主进程**此刻**的 `spec.text` 解析，只为 path 指向的那一个
 *     节点写 props.text，别处（别的节点、别的配置）一个字不动；
 *     没改字 → `changed: false`，调用方据此**连盘都不写**；
 *     节点没了 / 类型变了 / 同一段被别人先改了 → 报失败原因，绝不整份回退。
 *   · `mergeSpec`：只改 spec 里点名的字段，其余字段取**当前值**，
 *     免了"调用方手里那份 spec 快照整体盖上去"这同一类风险（desktop_ui 工具就是它）。
 *
 * 纯函数、不碰磁盘、不依赖 electron —— 主进程与渲染层都能引（渲染层只引类型）。
 */

/** 定点写入失败的原因。都表示**这一笔没写**，调用方要保留本地草稿。 */
export type NotePatchReason =
  /** 配置文本不是合法的 ensoul.desktop-ui.v1 文档（根节点要改但配置坏了） */
  | 'invalid'
  /** path 指向的节点已经不在（被移除 / path 越界）—— 不复活它 */
  | 'missing'
  /** path 指向的节点还在，但已经不是便签了（比如换成了时钟）—— 不硬改类型 */
  | 'kind-changed'
  /** 这一段便签已经被别处先改过（与调用方给的基线不一致） */
  | 'conflict';

/** 定点写入的回执。`ok: true` 且 `changed: false` = 没改字，调用方一个字都不用写盘。 */
export interface NotePatchResult {
  ok: boolean;
  changed?: boolean;
  /** ok 时：合并后的**整份**配置文本（未改时与入参原文逐字相同） */
  text?: string;
  reason?: NotePatchReason;
  /** 该节点此刻在主进程里的真实文本（冲突 / 类型已变时给界面判断用） */
  current?: string;
}

/** 按 path 取节点（path 是 children 下标数组，`[]` = 根节点）。取不到就是 null。 */
export function nodeAt(document: Document, path: readonly number[]): Node | null {
  let node: Node = document.root;
  for (const step of path) {
    if (!Number.isInteger(step) || step < 0) return null;
    if (node.component !== 'column' || !Array.isArray(node.children)) return null;
    const next = node.children[step as number];
    if (!next) return null;
    node = next;
  }
  return node;
}

/**
 * 定点把 path 指向的那个**便签**的文本写成 value。
 *
 * @param currentText 主进程此刻的 spec.text（**不是**调用方渲染时那份快照）
 * @param path        节点路径（children 下标数组）
 * @param value       要写成的文本
 * @param baseline    调用方**开始编辑那一刻**读到的原文；给了才判"同一段被别处先改"，
 *                    不给 = 明说要覆盖（仍然只动这一段，不整份回退）
 */
export function mergeNoteText(
  currentText: string,
  path: readonly number[],
  value: string,
  baseline?: string | null,
): NotePatchResult {
  let document: Document;
  try {
    document = parse(currentText);
  } catch {
    // 根节点要改、而整份配置本来就坏了：这是 invalid。路径非空说明它找的是某个子节点，
    // 而那份坏配置里根本没有可用的节点树 —— 按"节点不在"处理，界面提示草稿还在。
    return { ok: false, reason: path.length ? 'missing' : 'invalid' };
  }
  const node = nodeAt(document, path);
  if (!node) return { ok: false, reason: 'missing' };
  if (node.component !== 'note') {
    return { ok: false, reason: 'kind-changed', current: node.props?.text ?? '' };
  }
  const current = node.props.text ?? '';
  if (value === current) {
    // 没改字：原文**逐字**回给调用方（不做 parse→stringify 的规范化），调用方据此不写盘。
    return { ok: true, changed: false, text: currentText, current };
  }
  if (baseline != null && baseline !== current) {
    // 同一段便签在别处被先改了：这一笔不写，把真值回给界面（草稿由界面保留）。
    return { ok: false, reason: 'conflict', current };
  }
  node.props.text = value;
  return { ok: true, changed: true, text: JSON.stringify(document), current };
}

/** spec 里允许被"点改"的字段（`undefined` 一律当"没改这一格"，不当清空）。 */
const SPEC_KEYS = ['body', 'systemPrompt', 'actions', 'fields', 'text', 'ptcMode'] as const;

/**
 * 只改 spec 里**点名**的字段，其余字段取 `current`（当前真源）。
 *
 * 返回 null = 这一笔没有任何有效字段（调用方不必写盘）。
 * 不接受 undefined 覆盖：`Object.hasOwn` 认的是"有没有写这一格"，
 * 写了 undefined 也算没改 —— 否则一次 `{ text: undefined }` 就把正文清空了。
 */
export function mergeSpec(current: PanelSpec, partial: Partial<PanelSpec> | null | undefined): PanelSpec | null {
  if (!partial || typeof partial !== 'object') return null;
  const next: PanelSpec = { ...current };
  let touched = false;
  for (const key of SPEC_KEYS) {
    if (!Object.hasOwn(partial, key)) continue;
    const value = (partial as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (key === 'actions' || key === 'fields') {
      if (!Array.isArray(value)) continue;
      (next as unknown as Record<string, unknown>)[key] = value;
    } else if (key === 'ptcMode') {
      if (typeof value !== 'boolean') continue;
      next.ptcMode = value;
    } else if (key === 'body') {
      if (typeof value !== 'string') continue;
      next.body = value as PanelSpec['body'];
    } else {
      if (typeof value !== 'string') continue;
      (next as unknown as Record<string, unknown>)[key] = value;
    }
    touched = true;
  }
  return touched ? next : null;
}
