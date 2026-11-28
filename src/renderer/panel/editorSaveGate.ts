import { MISSING_HASH, type FileVersion, type FileWriteOutcome, type FileWriteReason } from '../../shared/file-version';

/**
 * 编辑器保存的**回执闸门** —— 一种判据，按钮与快捷键共用。
 *
 * 它只回答一件事：这一次写盘的回执回来了，**该不该按它改界面**、按它改成什么样。
 * 不碰 React、不引 i18n，能被 node 直接单测（见 `scripts/test-editor-save-gate.js`）。
 *
 * ── 为什么非要有这一层判断 ─────────────────────────────────────────
 *
 * 1. **迟到回执**：等回执期间用户又按下保存（或者面板已经切到另一个文件），
 *    先前那次的结果回来时，界面早就是另一个局面了。拿它去 `setSaved` / 清提示，
 *    等于把**新内容**标成"已保存"、把**新提示**抹掉 —— 用户看着"存好了"，
 *    下次打开却少几行。所以发出去时记一张票（世代号 + 文件 + 内容世代），
 *    落地前先比：不是当下这一次 → `stale`，一个状态都不写。
 *
 * 2. **期间又改了字**：写盘那一份是"按下保存那一刻的正文"，回执回来时框里
 *    可能已经多了几行。这时成功只说明**那一份**落了盘 —— 只能 `setSaved(票上的正文)`，
 *    绝不能把当下的正文一起标成已保存（`superseded` 就是这件事的判据）。
 *
 * 3. **失败要分类**：权限不足（EACCES/EPERM/EROFS）、文件已删、接口拒绝（Promise 抛了）
 *    是三种不同的话，界面得分别说清，别一律"保存失败"。
 */

/** 发出去那一刻的现场 —— 回执落地时拿它和"当下的现场"比 */
export interface SaveTicket {
  /** 这一次保存的世代号：只有最后一次有效 */
  seq: number;
  /** 发出时刻的内容世代（每次敲字 +1） */
  editGen: number;
  /** 发出去的那份正文 —— **成功时只有它能被标成"已保存"** */
  text: string;
  /** 这一份属于哪个文件（切了文件之后迟到回执一律作废） */
  file: string;
}

/** 回执落地那一刻的现场 */
export interface LiveSaveState {
  seq: number;
  editGen: number;
  file: string;
}

/** 失败的原因分类：主进程那四档 + 渲染层自己接住的异常 */
export type SaveFailureReason = FileWriteReason | 'thrown';

export type SaveVerdict =
  /** 过期回执（又发起了一次保存 / 面板已换了文件）：什么都不许写 */
  | { kind: 'stale' }
  /** 写成了：`text` 是票上的正文，`superseded` = 这期间用户又改了字 */
  | { kind: 'saved'; file: string; text: string; version: FileVersion | null; superseded: boolean }
  /** 磁盘那一版不是我们手上这一份：草稿留着，等人挑（与既有的三条路共存） */
  | { kind: 'conflict'; file: string; current: FileVersion | null; deleted: boolean }
  /** 没写成：原因分类 + 原话，草稿一个字都不动 */
  | { kind: 'failed'; file: string; reason: SaveFailureReason; message: string };

/**
 * 判一张回执。`reply` 是主进程那份 `FileWriteOutcome`，`thrown` 是调用本身抛出来的话
 * （IPC 通道异常 / `No handler registered` —— 这种也要算失败，不许静默）。
 */
export function judgeSaveReceipt(
  ticket: SaveTicket,
  live: LiveSaveState,
  reply: FileWriteOutcome | null | undefined,
  thrown?: string,
): SaveVerdict {
  // 不是我这一次的回执 —— 迟到的旧结果不许改写当下这一格
  if (live.seq !== ticket.seq) return { kind: 'stale' };
  // 面板已经换了文件：这条回执属于上一个文件，落到新文件上就是"凭空已保存"
  if (live.file !== ticket.file) return { kind: 'stale' };
  const file = ticket.file;
  if (thrown) return { kind: 'failed', file, reason: 'thrown', message: thrown };
  // 没回执 / 形状不对：不许当成成功（"点了就当成功"正是这条缺陷）
  if (!reply || typeof reply.ok !== 'boolean') {
    return { kind: 'failed', file, reason: 'error', message: '' };
  }
  if (reply.ok) {
    return {
      kind: 'saved',
      file,
      text: ticket.text,
      version: reply.version ?? null,
      superseded: live.editGen !== ticket.editGen,
    };
  }
  if (reply.conflict) {
    const current = reply.current ?? null;
    return { kind: 'conflict', file, current, deleted: !current || current.hash === MISSING_HASH };
  }
  return { kind: 'failed', file, reason: reply.reason ?? 'error', message: reply.error ?? '' };
}
