// 显式引用可以包含空格、@ 和引号。简单路径仍沿用 @路径 的旧格式。
const quotedPath = /"(?:\\[^\r\n]|[^"\\\r\n])*"/.source;
const tags = new RegExp('@(' + quotedPath + ')|#面板:「([^」]*)」|@(部门|预设):「([^」]*)」', 'g');
const files = new RegExp('@(' + quotedPath + ')|@([^\\s@]+)', 'g');

export function formatFileReference(path: string): string {
  return '@' + (/[\s@"#\\「]/.test(path) ? JSON.stringify(path) : path);
}

export function mentionedNames(text: string, start: number) {
  const panels = new Set<string>();
  const depts = new Set<string>();
  const presets = new Set<string>();
  for (const match of text.matchAll(tags)) {
    if (match.index < start || match[1]) continue;
    const name = (match[2] ?? match[4]).trim();
    const group = match[2] !== undefined ? panels : match[3] === '部门' ? depts : presets;
    if (name) group.add(name);
  }
  return { panels: [...panels], depts: [...depts], presets: [...presets] };
}

export function withoutMentionTags(text: string): string {
  return text.replace(tags, (tag, quoted) => quoted ? tag : ' ');
}

export function referencedFiles(text: string): string[] {
  const paths = new Set<string>();
  for (const [, quoted, bare] of withoutMentionTags(text).matchAll(files)) {
    if (bare) paths.add(bare);
    else {
      try { paths.add(JSON.parse(quoted)); }
      catch { /* 手输的引号路径含无效转义，跳过这一项。 */ }
    }
  }
  return [...paths];
}
