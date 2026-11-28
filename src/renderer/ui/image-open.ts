import type { KeyboardEvent, MouseEvent } from 'react';
import { isImeComposing } from '../panel/chat/imeKeys';

/**
 * 看图：**谁都能叫开，同时只有一份 —— 而且只开在发起的那块面板里**。
 *
 * 为什么是一个模块级的小仓库，而不是给组件传 prop：
 * 图出现在好几个地方（助手回复里的图、进行中那块的过程图和成品图），
 * 而查看层同时只能有一份 —— 两边靠这里接起来。
 * 传 prop 的话，那个回调得一路穿过 chat 面板的每一层，而且它一变
 * Message（memo 过的）就整排重渲染 —— 为了一张图不值。
 *
 * 状态里为什么要带 panel：查看层不住在根上，它住在**每块面板里**
 * （见 panel/PanelSurface 和 ui/ImageView）。一份全局状态要落到具体某一块面板上，
 * 就得知道这张图是**谁**点开的 —— 不是这块面板开的图，那块面板里的查看层不亮。
 *
 * 文件名刻意不叫 imageView —— 和组件 ImageView.tsx 只差一个字母的大小写，
 * 在 Windows / macOS 上会撞（`./ui/ImageView` 会解析到这个文件），
 * 而且这种撞法只在某些平台上报错，最难查。
 */
export type ImageViewState = {
  /** 要看的图（磁盘路径） */
  path: string;
  /** 在哪块面板里点开的 —— 查看层只在那块面板里铺开 */
  panel: string;
  /** 缩略图可能随长对话虚拟列表卸载，关闭时只恢复仍挂载的原入口。 */
  returnTo?: HTMLElement;
  /**
   * 生成中的图片通过 LiveTask.key 订阅 chat:live，实时更新预览，
   * 任务完成后切换到成品。未提供此字段时按静态图片打开。
   */
  liveKey?: string;
};

let current: ImageViewState | null = null;
let revision = 0;
const subs = new Set<(s: ImageViewState | null) => void>();

const emit = (s: ImageViewState | null) => {
  current = s;
  revision++;
  subs.forEach((f) => f(s));
};

/** 点开一张图：path 是磁盘路径，panel 是**发起的那块面板 id** */
export const openImage = (path: string, panel: string, returnTo?: HTMLElement) => emit({ path, panel, returnTo });

/**
 * 点开一张**还在生成中**的图：从这一帧起一路跟着它换，出完自动切成品。
 *
 * `liveKey` 就是 LiveCard 里那条任务的 key（`say.show` 全程只用同一个 key），
 * 查看层凭它去 live 快照里认自己该看哪一条 —— 并行跑好几张时各跟各的，不串。
 */
export const openLiveImage = (path: string, panel: string, liveKey: string, returnTo?: HTMLElement) =>
  emit({ path, panel, liveKey, returnTo });

export function imageTriggerProps(path: string, panel: string, liveKey?: string) {
  const open = (trigger: HTMLImageElement) => {
    if (liveKey) openLiveImage(path, panel, liveKey, trigger);
    else openImage(path, panel, trigger);
  };
  return {
    role: 'button',
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLImageElement>) => open(event.currentTarget),
    onKeyDown(event: KeyboardEvent<HTMLImageElement>) {
      if ((event.key !== 'Enter' && event.key !== ' ') || event.defaultPrevented || isImeComposing(event)
          || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) open(event.currentTarget);
    },
  };
}

/** 关闭后回到原缩略图，并保留对话滚动位置。 */
export function closeImage() {
  const trigger = current?.returnTo;
  const closedAt = revision + 1;
  emit(null);
  if (trigger) queueMicrotask(() => {
    if (revision === closedAt && trigger.isConnected) trigger.focus({ preventScroll: true });
  });
}

/** 查看层挂载时订阅 —— 返回退订 */
export function subscribeImage(fn: (s: ImageViewState | null) => void) {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}
