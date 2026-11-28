/** 局域网的 HTTP 页面可能只有同步复制事件。直接传纯文本，保留现有焦点和选区。 */
function copyThroughEvent(text: string): boolean {
  if (typeof window === 'undefined' || window.isSecureContext !== false
    || typeof document.execCommand !== 'function') return false;
  let supplied = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.isTrusted || !event.cancelable) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.clipboardData) return;
    try {
      event.clipboardData.setData('text/plain', text);
      supplied = true;
    } catch { /* 事件数据不可写。 */ }
  };
  document.addEventListener('copy', onCopy, true);
  try {
    return document.execCommand('copy') && supplied;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

/** 成功回执只来自浏览器认可的写入。显式拒绝会交给界面显示并允许重试。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    const clip = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (typeof clip?.writeText !== 'function') return copyThroughEvent(text);
    await clip.writeText(text);
    return true;
  } catch {
    return false;
  }
}
