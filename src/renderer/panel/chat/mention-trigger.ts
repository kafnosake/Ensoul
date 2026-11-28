type CaretTrigger = { key: '#' | '@'; query: string; start: number; end: number };

const textBoundary = /[\s()[\]{}<>"'\x60，。！？；、（）【】《》「」“”‘’]/u;
const completeReference = /#面板:「[^」]*」|@(?:部门|预设):「[^」]*」|@"(?:\\[^\r\n]|[^"\\\r\n])*"/g;
const pathPart = /[\\/]|^[A-Za-z]:|(?:^|[\p{L}\p{N}_-])\.[\p{L}\p{N}_-]/u;

/** 识别光标末尾尚未完成的 # 面板 / @ 部门与预设查询。 */
export function caretRef(value: string, caret: number): CaretTrigger | null {
  const upto = value.slice(0, caret);
  const hash = upto.lastIndexOf('#');
  const at = upto.lastIndexOf('@');
  const start = Math.max(hash, at);
  if (start < 0) return null;

  const key = hash > at ? '#' : '@';
  const query = upto.slice(start + 1);
  if (/[\s「」]/u.test(query)) return null;
  // 光标落在词中间时，等它到词尾再允许补全，避免确认后留下半个词。
  if (/^[\p{L}\p{N}\p{M}_+-]/u.test(value.slice(caret))) return null;

  for (const reference of value.matchAll(completeReference)) {
    if (reference.index >= caret) break;
    if (caret <= reference.index + reference[0].length) return null;
  }

  let left = start;
  while (left > 0 && !textBoundary.test(value[left - 1])) left--;
  let right = start + 1;
  while (right < value.length && !textBoundary.test(value[right])) right++;
  const before = value.slice(left, start);
  const after = value.slice(start + 1, right);
  // 网址、路径和紧跟英文邮箱用户名的 @ 都是正文。中文正文可以直接挨着触发键。
  if (pathPart.test(before) || pathPart.test(after)
    || (key === '@' && (/[A-Za-z0-9_+%.-]$/.test(before) || value[start + 1] === '"'))) return null;

  return { key, start, end: caret, query };
}

export function mentionPickerAction(key: string, candidateCount: number): 'previous' | 'next' | 'pick' | 'close' | null {
  if (key === 'Escape') return 'close';
  if (!candidateCount) return null;
  if (key === 'ArrowUp') return 'previous';
  if (key === 'ArrowDown') return 'next';
  if (key === 'Enter' || key === 'Tab') return 'pick';
  return null;
}
