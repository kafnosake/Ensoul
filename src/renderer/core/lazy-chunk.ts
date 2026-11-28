import React from 'react';

/**
 * 构建时 Vite 的 `emptyOutDir` 会先清空 `dist/renderer/assets`，再输出新哈希的文件。
 * 在 ui-refresh 等待本轮结束并重载窗口之前（见 holdUntilIdle），旧页面可能还会
 * 请求已经删除的懒加载模块。
 *
 *   · 第一次失败先等 250ms 重试一次：重建正好在写目录的那几百毫秒里，重试常能直接过；
 *   · 还失败就**重载这扇窗**（跟用户手点同一个效果），本窗口里这一圈最多 3 次、
 *     两次之间至少隔 10 秒 —— 真坏了（产物缺文件）就别在原地转圈，
 *     把错误抛回去交给 PanelBoundary 摆卡片。
 *
 * 局部的输入、输入法组合词和未提交表单仍可能只在界面里。编辑中交给原有的错误卡片，
 * 用户保存或取消后仍可主动重载。
 */

const AT_KEY = 'ensoul.chunkReload.at';
const N_KEY = 'ensoul.chunkReload.n';

const PASSIVE_INPUT = /^(button|submit|reset|image|hidden|checkbox|radio|range|color|file)$/;
const DRAFT_ATTRIBUTE = 'data-ensoul-refresh-draft';
type RefreshResult = 'editing' | 'reloading';

declare global {
  interface Window {
    __ensoulRequestRefresh?: () => RefreshResult;
  }
}

let refreshing = false;
let composing: Element | null = null;
const formBaselines = new WeakMap<Element, string | boolean>();
const changedFormFields = new Set<Element>();

function formOf(field: Element): HTMLFormElement | null {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
    return field.form;
  }
  return field.closest('form');
}

// 自己有保存回执的表单显式报告状态。其他原生表单靠输入、重置和提交事件判定。
function unmanagedFormOf(field: Element): HTMLFormElement | null {
  const form = formOf(field);
  return form?.hasAttribute(DRAFT_ATTRIBUTE) ? null : form;
}

function formValue(field: Element): string | boolean | undefined {
  if (field instanceof HTMLInputElement) {
    if (field.type === 'checkbox' || field.type === 'radio') return field.checked;
    if (field.type !== 'password' && field.type !== 'file') return field.value;
  }
  if (field instanceof HTMLSelectElement && field.multiple) {
    return Array.from(field.selectedOptions, option => option.index).join(',');
  }
  if (field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) return field.value;
  return undefined;
}

function canRefresh(): boolean {
  if (typeof document === 'undefined') return true;
  if (composing?.isConnected || document.querySelector(`[${DRAFT_ATTRIBUTE}="true"]`)) return false;

  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  if (focused instanceof HTMLInputElement) {
    if (!focused.disabled && !focused.readOnly && !PASSIVE_INPUT.test(focused.type)) return false;
  } else if (focused instanceof HTMLTextAreaElement || focused instanceof HTMLSelectElement) {
    if (!focused.disabled && !('readOnly' in focused && focused.readOnly)) return false;
  } else if (focused instanceof HTMLElement && (focused.isContentEditable || focused.matches('iframe, webview'))) {
    return false;
  }

  for (const field of changedFormFields) {
    const baseline = formBaselines.get(field);
    if (!field.isConnected || !unmanagedFormOf(field) || (baseline !== undefined && formValue(field) === baseline)) {
      changedFormFields.delete(field);
    }
  }
  return changedFormFields.size === 0;
}

function refreshPage(): void {
  if (refreshing) return;
  refreshing = true;
  window.location.reload();
}

function readNum(key: string): number {
  try {
    return Number(sessionStorage.getItem(key) || 0) || 0;
  } catch {
    return 0;
  }
}

function writeNum(key: string, value: number): void {
  try {
    sessionStorage.setItem(key, String(value));
  } catch {
    /* 没有 sessionStorage 就算了：只是少一道护栏 */
  }
}

/**
 * 在输入安全和限流均允许时重载这扇窗，返回是否发起。
 *
 * sessionStorage 是本窗口会话级的：重载后计数还在，所以"连着坏"能被认出来；
 * 用户关掉重开就是新的一圈。
 */
export function reloadForFreshChunks(reason: string): boolean {
  if (refreshing || !canRefresh()) return false;
  const tries = readNum(N_KEY);
  if (tries >= 3) return false;
  if (Date.now() - readNum(AT_KEY) < 10_000) return false;
  writeNum(N_KEY, tries + 1);
  writeNum(AT_KEY, Date.now());
  console.warn(`[chunk] ${reason} —— 窗口里那份产物已经过期，重载拿新的（第 ${tries + 1} 次）`);
  refreshPage();
  return true;
}

function isChunkFetchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|unable to preload css/i.test(message);
}

/** 仅资源获取失败时重试。插件自身抛错应留给面板的错误边界。 */
export async function loadFreshChunk<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (first) {
    if (!isChunkFetchError(first)) throw first;
    await new Promise(resolve => setTimeout(resolve, 250));
    try {
      return await load();
    } catch (again) {
      if (isChunkFetchError(again)) reloadForFreshChunks(String(again));
      throw again;
    }
  }
}

export function lazyChunk<T extends React.ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return React.lazy(() => loadFreshChunk(load));
}

/**
 * 全局兜底：不是走 lazyChunk 的那些动态 import（`openInViewer` 里按需取文件预览、
 * 注册表按需取面板类型……）取不到时，同样自己重载一次。
 *
 * **只接这一种**：消息里明确写着"取模块取不到"。别的运行时拒绝一律不碰 ——
 * 那类重载治不好，还会把用户正看着的东西刷掉。
 */
export function installChunkGuard(): void {
  if (typeof window === 'undefined' || window.__ensoulRequestRefresh) return;
  window.__ensoulRequestRefresh = () => {
    if (!canRefresh()) return 'editing';
    refreshPage();
    return 'reloading';
  };
  document.addEventListener('compositionstart', e => {
    const target = e.composedPath()[0];
    if (target instanceof Element) composing = target;
  }, true);
  document.addEventListener('compositionend', e => {
    if (composing === e.composedPath()[0]) composing = null;
  }, true);
  document.addEventListener('focusin', e => {
    const field = e.composedPath()[0];
    if (!(field instanceof Element) || !unmanagedFormOf(field) || changedFormFields.has(field)) return;
    const value = formValue(field);
    if (value !== undefined) formBaselines.set(field, value);
  }, true);
  const onFormChange = (e: Event) => {
    const field = e.composedPath()[0];
    if (!(field instanceof Element) || !unmanagedFormOf(field) || changedFormFields.has(field)) return;
    for (const previous of changedFormFields) {
      if (!previous.isConnected) changedFormFields.delete(previous);
    }
    changedFormFields.add(field);
  };
  document.addEventListener('input', onFormChange, true);
  document.addEventListener('change', onFormChange, true);
  // 被应用阻止的提交往往还要等待异步保存。原生提交或重置才可以自动清标记。
  const onFormCommit = (e: Event) => {
    const form = e.composedPath()[0];
    if (!(form instanceof HTMLFormElement)) return;
    queueMicrotask(() => {
      if (e.defaultPrevented) return;
      for (const field of changedFormFields) {
        if (formOf(field) === form) {
          formBaselines.delete(field);
          changedFormFields.delete(field);
        }
      }
    });
  };
  document.addEventListener('submit', onFormCommit, true);
  document.addEventListener('reset', onFormCommit, true);
  window.addEventListener('unhandledrejection', (e) => {
    const msg = String((e.reason && ((e.reason as Error).message || e.reason)) || '');
    if (!isChunkFetchError(msg)) return;
    reloadForFreshChunks(`有模块取不到：${msg}`);
  });
}
