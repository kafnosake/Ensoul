import type { DraftSync } from './drafts';

export interface DraftSelection {
  start: number;
  end: number;
  direction: HTMLTextAreaElement['selectionDirection'];
}

export function draftTextareaValue(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1);
  const right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function uniqueIndex(text: string, selected: string): number {
  const index = text.indexOf(selected);
  return index >= 0 && text.indexOf(selected, index + 1) === -1 ? index : -1;
}

/** 用文本两端未改动的部分定位原选区，正文被完整且唯一地保留时也能定位正文内的光标。选中的内容被完全替换时，光标留在改动之后。 */
export function mapDraftSelection(before: string, after: string, selection: DraftSelection): DraftSelection {
  const { start, end, direction } = selection;
  if (start === end && start > 0 && start < before.length && after.length > before.length + 1) {
    const offset = uniqueIndex(after, before);
    if (offset > 0 && offset + before.length < after.length) {
      const caret = start + offset;
      return { start: caret, end: caret, direction };
    }
  }
  let first = 0;
  while (first < before.length && first < after.length && before[first] === after[first]) first++;
  if (splitsSurrogatePair(before, first) || splitsSurrogatePair(after, first)) first--;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > first && newEnd > first && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (splitsSurrogatePair(before, oldEnd) || splitsSurrogatePair(after, newEnd)) {
    oldEnd++;
    newEnd++;
  }
  const shift = newEnd - oldEnd;
  if (end <= first) return selection;
  if (start >= oldEnd) return { start: start + shift, end: end + shift, direction };
  if (start >= first && end <= oldEnd) {
    if (start < end) {
      const selected = before.slice(start, end);
      const index = uniqueIndex(after.slice(first, newEnd), selected);
      // 两端都修改时，仅在两份正文的改动区各有唯一一处原选词时移动选区。
      if (index >= 0 && uniqueIndex(before.slice(first, oldEnd), selected) === start - first) {
        return { start: first + index, end: first + index + selected.length, direction };
      }
    }
    return { start: newEnd, end: newEnd, direction };
  }
  return {
    start: start < first ? start : newEnd,
    end: end > oldEnd ? end + shift : first,
    direction,
  };
}

interface DraftWrite {
  order: number;
  text: string;
  observedRevision: number;
}

export interface DraftCheckpoint extends DraftSync {
  selection?: { value: string; range: DraftSelection };
  latestWrite?: { order: number; text?: string };
  acknowledgedWrite?: number;
  observedRevision?: number;
}

/** 工作区广播只有正文变化才算一次新的草稿观测。 */
export function observeDraftText(checkpoint: DraftCheckpoint, text: string): boolean {
  if (text === checkpoint.observed) return false;
  if (draftTextareaValue(text) !== draftTextareaValue(checkpoint.observed)) {
    checkpoint.observedRevision = (checkpoint.observedRevision ?? 0) + 1;
  }
  checkpoint.observed = text;
  return true;
}

export function beginDraftWrite(checkpoint: DraftCheckpoint, text: string): DraftWrite | null {
  const latest = checkpoint.latestWrite;
  // 写出的内容即使尚无回执，也会影响下一次保存。用户撤回到上一个已存版本时仍要提交。
  const baseline = latest ? latest.text : checkpoint.saved;
  if (baseline === text || (baseline !== undefined && draftTextareaValue(baseline) === draftTextareaValue(text))) return null;
  const write = {
    order: (latest?.order ?? checkpoint.acknowledgedWrite ?? 0) + 1,
    text,
    observedRevision: checkpoint.observedRevision ?? 0,
  };
  checkpoint.latestWrite = write;
  return write;
}

export function settleDraftWrite(checkpoint: DraftCheckpoint, write: DraftWrite, receipt?: { updatedAt: number } | null): void {
  if (checkpoint.latestWrite?.order === write.order) {
    // 失败的回执留下不确定状态，下次可以重试，包括重写上一个已存版本。
    checkpoint.latestWrite = receipt ? undefined : { order: write.order };
  }
  if (!receipt || write.order < (checkpoint.acknowledgedWrite ?? 0)) return;
  checkpoint.acknowledgedWrite = write.order;
  const updatedAt = receipt.updatedAt;
  const knownAt = checkpoint.updatedAt;
  if (Number.isFinite(updatedAt) && knownAt !== undefined && updatedAt < knownAt) return;
  // 时间相同时看正文是否在此期间收到过更新，避免面板标题等变化误伤本地回执。
  if ((!Number.isFinite(updatedAt) || updatedAt === knownAt) && write.text !== checkpoint.observed
    && write.observedRevision !== (checkpoint.observedRevision ?? 0)) return;
  if (Number.isFinite(updatedAt)) checkpoint.updatedAt = updatedAt;
  checkpoint.observed = write.text;
  checkpoint.saved = write.text;
}
