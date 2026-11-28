/** 宽字符按一字一 token，其余按三字符一 token。只扫描字符码。 */
const isWideChar = (c: number): boolean =>
  (c >= 0x2e80 && c <= 0x9fff) ||
  (c >= 0xac00 && c <= 0xd7af) ||
  (c >= 0xf900 && c <= 0xfaff) ||
  (c >= 0xfe30 && c <= 0xfe4f) ||
  (c >= 0xff00 && c <= 0xffef);

/** 有原文就按宽窄估算。缺少原文的剩余字符按三字符一 token。 */
export function estimateTextTokens(chars: number, text?: string): number {
  const total = Number.isFinite(chars) && chars > 0 ? Math.floor(chars) : 0;
  if (!total || typeof text !== 'string' || !text) return total / 3;
  const limit = Math.min(total, text.length);
  let wide = 0;
  for (let i = 0; i < limit; i += 1) {
    if (isWideChar(text.charCodeAt(i))) wide += 1;
  }
  return wide + (total - wide) / 3;
}
