/** Stored locations must already be explicit web URLs. */
export function browserHttpUrl(value: string | undefined): string {
  const raw = String(value || '').trim();
  if (!/^https?:\/\/[^\s/\\?#]/i.test(raw) || /[\\\x00-\x1f\x7f]/.test(raw)) return '';
  try {
    const url = new URL(raw);
    return url.username || url.password ? '' : url.href;
  } catch {
    return '';
  }
}

/** Turn a human-entered hostname or search into a guest navigation. */
export function resolveBrowserAddress(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  if (raw.startsWith('//')) return browserHttpUrl(`https:${raw}`);

  const host = /^((?:[^\s:/?#\\]+\.[^\s:/?#\\]+|localhost|\[[\da-f:.]+\]))(?::\d+)?(?:[/?#]|$)/i.exec(raw)?.[1];
  if (host) {
    const local = /^(?:localhost$|\[::1\]$|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(host);
    return browserHttpUrl(`${local ? 'http' : 'https'}://${raw}`);
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(raw)) return browserHttpUrl(raw);
  return `https://www.bing.com/search?q=${encodeURIComponent(raw)}`;
}
