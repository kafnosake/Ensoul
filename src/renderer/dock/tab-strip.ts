/** 标签以本栏为定位父级，位置与滚动距离都使用本地 CSS 像素。 */
export function revealTab(rail: HTMLElement, tab: HTMLElement | null) {
  if (!tab || !rail.clientWidth) return;
  const left = tab.offsetLeft;
  const right = left + Math.min(tab.offsetWidth, rail.clientWidth);
  if (left < rail.scrollLeft) rail.scrollLeft = left;
  else if (right > rail.scrollLeft + rail.clientWidth) rail.scrollLeft = right - rail.clientWidth;
}

export function scrollTabStrip(rail: HTMLElement, event: WheelEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.deltaX || !event.deltaY) return;
  const limit = rail.scrollWidth - rail.clientWidth;
  if (limit <= 0) return;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1;
  const next = Math.max(0, Math.min(limit, rail.scrollLeft + event.deltaY * unit));
  if (next === rail.scrollLeft) return;
  event.preventDefault();
  rail.scrollLeft = next;
}

/** 只有滚动真的推进才续下一帧，拖到尽头即可停下。 */
export function scrollDraggedTab(rail: HTMLElement, x: number, elapsed: number): boolean {
  const limit = rail.scrollWidth - rail.clientWidth;
  if (limit <= 0) return false;
  const { left, right, width } = rail.getBoundingClientRect();
  const edge = Math.min(32, width / 4);
  if (!edge || x < left || x > right) return false;
  const strength = Math.max(0, 1 - (right - x) / edge) - Math.max(0, 1 - (x - left) / edge);
  if (!strength) return false;
  const step = Math.sign(strength) * Math.max(1, Math.abs(strength) * Math.min(32, elapsed) * 0.8);
  const before = rail.scrollLeft;
  rail.scrollLeft = Math.max(0, Math.min(limit, before + step));
  return rail.scrollLeft !== before;
}
