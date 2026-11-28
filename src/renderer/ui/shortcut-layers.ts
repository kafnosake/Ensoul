const layers = [
  'dialog[open]', '[aria-modal="true"]', '[role="alertdialog"]', '[role="menu"]',
  '.art-menu', '.lb-mask', '.imgview', '.is-floating', '.ws-pick-menu',
].join(',');

/** A visible transient layer owns window shortcuts even when focus stayed behind it. */
export function hasOpenShortcutLayer(win: Pick<Window, 'document' | 'getComputedStyle'>, own?: HTMLElement | null): boolean {
  return Array.from(win.document.querySelectorAll<HTMLElement>(layers)).some(element => {
    if (element === own || own?.contains(element) || !element.getClientRects().length) return false;
    const { visibility } = win.getComputedStyle(element);
    return visibility !== 'hidden' && visibility !== 'collapse';
  });
}
