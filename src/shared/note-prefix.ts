/**
 * 便利贴投给员工时，话题上那句话的**固定前缀**。
 *
 * 便签正文由固定前缀和便签内容组成，来源信息及回执字段另行处理。
 * notes 面板和 SidebarMonitor 共用此常量，以便按前缀识别便签消息。
 *
 * 主进程那边（`plugins/notes/index.js`）拿不到 TS 模块，它在自己文件里另写了一份
 * 同名常量并注明同步 —— 那边认前缀只为"回执时剥掉它"，字面对上即可。
 */
export const NOTE_PREFIX = '【来自便利贴】';

/**
 * 老前缀。历史消息、老便签里还带着它：
 * - 拼接时先认旧的，避免叠成两行；
 * - 回执剥前缀时两种都算。
 */
export const LEGACY_NOTE_PREFIX = '【来自便签】';

export function hasNotePrefix(text: string): boolean {
  return text.startsWith(NOTE_PREFIX) || text.startsWith(LEGACY_NOTE_PREFIX);
}

/** 移除正文开头的新旧前缀，返回便签内容。 */
export function stripNotePrefix(text: string): string {
  const t = String(text || '');
  const hit = [NOTE_PREFIX, LEGACY_NOTE_PREFIX].find((p) => t.startsWith(p));
  return hit ? t.slice(hit.length).replace(/^\s+/, '') : t;
}
