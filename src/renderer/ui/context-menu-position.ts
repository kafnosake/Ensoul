import { useLayoutEffect, type RefObject } from 'react';

interface PointerPosition { x: number; y: number }

export function placeContextMenu(menu: HTMLElement, point: PointerPosition, width: number, height: number) {
  const pad = 6;
  const maxLeft = width - pad - menu.offsetWidth;
  const maxTop = height - pad - menu.offsetHeight;
  const top = point.y > maxTop ? point.y - menu.offsetHeight : point.y;
  menu.style.left = Math.max(pad, Math.min(point.x, maxLeft)) + 'px';
  menu.style.top = Math.max(pad, Math.min(top, maxTop)) + 'px';
}

/** 菜单挂在 body 下，与指针共用视口坐标。菜单加了错误行或窗口变窄时重新贴边。 */
export function useContextMenuPosition(ref: RefObject<HTMLElement>, point: PointerPosition | null) {
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu || !point) return;
    const place = () => placeContextMenu(menu, point, window.innerWidth, window.innerHeight);
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [ref, point]);
}
