/** 滚到命中的第一行，同时处理代码块的独立滚动。高亮按 Range 归属清理，不改动选区。 */
export function revealTextMatch(viewport: HTMLElement, range: Range | null, scale: number, fallback?: HTMLElement) {
  const line = () => range?.getClientRects()[0];
  const code = range?.startContainer.parentElement?.closest('pre');
  let rect = line();
  if (code && rect) {
    const box = code.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) code.scrollTop += (rect.top - box.top) / scale - 8;
    if (rect.left < box.left || rect.right > box.right) code.scrollLeft += (rect.left - box.left) / scale - 8;
    rect = line();
  }
  const area = viewport.getBoundingClientRect();
  if (rect && (rect.left < area.left || rect.right > area.right)) viewport.scrollLeft += (rect.left - area.left) / scale - 8;
  const top = rect?.top ?? fallback?.getBoundingClientRect().top;
  if (top == null) return;
  const inset = rect ? Math.min(64, viewport.clientHeight * 0.2) : 12;
  viewport.scrollTop += (top - area.top) / scale - inset;

  if (!range || !globalThis.CSS?.highlights || typeof Highlight === 'undefined') return;
  const registry = CSS.highlights;
  const name = 'ensoul-find-match';
  const mark = registry.get(name) ?? new Highlight();
  mark.add(range);
  registry.set(name, mark);
  return () => {
    mark.delete(range);
    if (!mark.size && registry.get(name) === mark) registry.delete(name);
  };
}
