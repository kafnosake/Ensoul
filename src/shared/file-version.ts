/**
 * 编辑器保存用的**版本标识**与**条件写入结果** —— 主进程和渲染层共用的那一份。
 *
 * 为什么单开一个文件、不塞进 types.ts：
 *   · 这边是纯类型 + 纯比较函数，没有 t()、没有 crypto（渲染层也会 import 它，
 *     shared 里一旦出现 node 的 crypto，vite 那条链就断）；
 *   · 摘要算法只住在主进程（见 main/fsapi 的 versionOfRel），这边只描述形状。
 *
 * 标识长什么样：`hash` 是**磁盘内容的 sha-256**（大文件降级成 `size:mtime`，
 * 见 fsapi 里那段注释）。`missing` 表示"这个文件此刻不存在" —— 它必须能被表达，
 * 否则"文件被删了"和"文件是空的"在比较里长得一样，旧稿就会被静默写回去。
 */

export type LineEnding = '\r\n' | '\n' | '\r';

/** 新插入的行沿用文档中的第一个换行符。 */
export function firstLineEnding(text: string): LineEnding | undefined {
  return text.match(/\r\n|[\r\n]/)?.[0] as LineEnding | undefined;
}

/** 磁盘上某一个时刻的内容标识 */
export interface FileVersion {
  /** 内容摘要；`missing` = 文件此刻不存在 */
  hash: string;
  /** 显示正文的摘要，仅在它与磁盘字节摘要不同时记录。 */
  displayHash?: string;
  /** 正文里实际出现的第一种换行符，单行或只读预览省略。 */
  eol?: LineEnding;
  /** 只有可编辑的 UTF-8 正文才可用作写回基线。 */
  preview?: 'large' | 'binary' | 'directory' | 'encoding' | 'unreadable';
  /** 字节数（缺省文件为 0） */
  size: number;
  /** 修改时间（缺省文件为 0）—— 只用来在界面上说"什么时候被改过" */
  mtimeMs: number;
}

export const COLLECTION_MAX_BYTES = 4 * 1024 * 1024;

export interface FileReadOptions {
  purpose?: 'collection';
  expectedWorkspace?: string;
}

export interface FileWriteOptions {
  expectedWorkspace?: string;
  allowMissing?: boolean;
  /** 普通编辑器保存可在回执发出前同步记录成功版本。 */
  recordEditorBaseline?: boolean;
}

/** 条件写入为什么没写成 —— 界面按这个分别说人话 */
export type FileWriteReason = 'conflict' | 'missing' | 'permission' | 'error';

/**
 * 保存的结果。
 *
 * `conflict` 是**独立状态**，不是"写入错误的一种"：普通错误是"没写成，请你修环境"，
 * 冲突是"写不写由你来定"—— 界面必须留着草稿并给出三条路（对比合并 / 另存副本 /
 * 明确覆盖），不能只弹一句"保存失败"。
 */
export interface FileWriteOutcome {
  ok: boolean;
  /** true = 磁盘那个版本和打开时不是同一份，界面该留着草稿让用户选 */
  conflict?: boolean;
  /** 没写成的原因分类；ok 为 true 时不带 */
  reason?: FileWriteReason;
  /** 磁盘此刻的版本（冲突 / 文件已删时给，界面拿它去拉最新内容做对比） */
  current?: FileVersion;
  /** 写成之后的新版本（ok 为 true 时给，界面用它当下一次保存的基线） */
  version?: FileVersion;
  /** 主进程已经为发起保存的面板提交了基线。 */
  editorBaselineRecorded?: boolean;
  /** 给用户看的那句话（主进程原文，可能带 EACCES 之类） */
  error?: string;
}

/** 空文件 / 不存在的文件该用哪个 hash 判等 */
export const MISSING_HASH = 'missing';

/**
 * 「打开文件」的返回：内容与版本来自**同一次**读取。
 *
 * 分两次读会拿到"正文是旧的、版本是新的"这种错配基线 —— 用户第一次保存
 * 就被判成冲突，而磁盘上其实一个字都没变过。
 */
export interface VersionedRead {
  text: string;
  version: FileVersion;
  /** 读不了时的原话（这时 text 里是那句「读取失败：…」，跟老 fs:read 一致） */
  error?: string;
}

export function isMissingVersion(v: FileVersion | null | undefined): boolean {
  return !v || v.hash === MISSING_HASH;
}

/** 两份版本是不是同一份内容（只比摘要：size/mtime 会跟着无关的 touch 变） */
export function sameVersion(a: FileVersion | null | undefined, b: FileVersion | null | undefined): boolean {
  const ha = a?.hash ?? '';
  const hb = b?.hash ?? '';
  return ha !== '' && ha === hb;
}
