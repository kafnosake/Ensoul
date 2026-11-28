'use strict';

// Electron 的系统命中区域是矩形数组；相邻同宽的扫描行可以合并。
function roundedRegion(width, height, radius, left = 0, top = 0) {
  const r = Math.min(radius, width / 2, height / 2);
  const rects = [];
  for (let y = 0; y < height; y++) {
    const dy = Math.max(0, r - Math.min(y + 0.5, height - y - 0.5));
    const inset = Math.ceil(r - Math.sqrt(Math.max(0, r * r - dy * dy)));
    const x = left + inset;
    const span = width - 2 * inset;
    if (span <= 0) continue;
    const previous = rects.at(-1);
    if (previous && previous.x === x && previous.width === span) previous.height++;
    else rects.push({ x, y: top + y, width: span, height: 1 });
  }
  return rects;
}

function fitBounds(screen, anchor, width, height, corner, displayPoint) {
  const display = screen.getDisplayNearestPoint(anchor || displayPoint);
  const area = display.workArea;
  const margin = 8;
  const minX = area.x + margin, minY = area.y + margin;
  const maxX = Math.max(minX, area.x + area.width - width - margin);
  const maxY = Math.max(minY, area.y + area.height - height - margin);
  const x = anchor?.x ?? (corner.endsWith('l') ? minX : maxX);
  const y = anchor?.y ?? (corner.startsWith('t') ? minY : maxY);
  return { x: Math.round(Math.min(maxX, Math.max(minX, x))), y: Math.round(Math.min(maxY, Math.max(minY, y))), width, height };
}

// 多屏缩放会给很小的 HWND 多留几 DIP；原生区域始终限在实际绘制的轮廓内。
const geometryAllowance = process.platform === 'win32' ? 6 : 2;

class HudSurface {
  constructor(window) {
    this.window = window;
    this.regionKey = '';
    this.boundsKey = '';
    this.blocked = false;
    this.block();
  }

  block() {
    if (!this.blocked) this.window.setIgnoreMouseEvents(true);
    this.blocked = true;
  }

  hide() {
    this.block();
    if (this.window.isVisible()) this.window.hide();
  }

  prepare(bounds, dot, scale) {
    const win = this.window;
    const key = [bounds.x, bounds.y, bounds.width, bounds.height, scale].join('/');
    try {
      let actual = win.getBounds();
      const changed = Math.abs(actual.width - bounds.width) > geometryAllowance || Math.abs(actual.height - bounds.height) > geometryAllowance;
      if (this.boundsKey !== key || changed) {
        this.block();
        win.setResizable(true);
        try { win.setBounds(bounds); } finally { win.setResizable(false); }
        actual = win.getBounds();
        this.boundsKey = key;
      }
      const content = win.getContentBounds?.() ?? actual;
      if (Math.abs(content.width - bounds.width) > geometryAllowance || Math.abs(content.height - bounds.height) > geometryAllowance) {
        this.regionKey = '';
        this.hide();
        return false;
      }
      const width = Math.min(content.width, bounds.width);
      const height = Math.min(content.height, bounds.height);
      // 原生尺寸取整后可能相同，绘制区域变小时仍要裁掉多余的命中区。
      const regionKey = [dot, content.width, content.height, width, height, scale].join('/');
      if (regionKey !== this.regionKey) {
        this.block();
        if (process.platform === 'win32' || process.platform === 'linux') {
          win.setShape(roundedRegion(width, height, dot ? width / 2 : 15));
        }
        this.regionKey = regionKey;
      }
      return true;
    } catch {
      this.regionKey = '';
      this.hide();
      return false;
    }
  }

  reveal() {
    if (!this.window.isVisible()) {
      this.window.showInactive();
      this.window.webContents.send('run-hud:shown');
    }
    if (this.blocked) this.window.setIgnoreMouseEvents(false);
    this.blocked = false;
  }
}

module.exports = { HudSurface, fitBounds };
