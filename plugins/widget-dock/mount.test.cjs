const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(failPosition = false) {
  let parent = 0;
  let style = 0x90c40000;
  let rect = { left: 80, top: 80, right: 380, bottom: 300 };
  const original = { ...rect };
  const origin = { x: -1440, y: -1777 };
  const calls = [];
  let failed = false;
  const functions = {
    FindWindowA: () => 200,
    FindWindowExA: () => 201,
    GetWindowLongPtrW: () => style,
    SetWindowLongPtrW: (_h, _i, value) => { style = value; },
    GetWindowRect: (_h, out) => { calls.push('rect'); Object.assign(out, rect); return true; },
    GetParent: () => parent,
    SetParent: (_h, next) => {
      calls.push('parent');
      parent = next;
      if (next) rect = { left: rect.left + origin.x, top: rect.top + origin.y, right: rect.right + origin.x, bottom: rect.bottom + origin.y };
      return 0;
    },
    ScreenToClient: (_h, point) => { point.x -= origin.x; point.y -= origin.y; return true; },
    SetWindowPos: (_h, after, x, y, width, height, flags) => {
      calls.push({ after, flags });
      if (failPosition && !failed) { failed = true; return false; }
      const left = x + (parent ? origin.x : 0), top = y + (parent ? origin.y : 0);
      rect = { left, top, right: left + width, bottom: top + height };
      return true;
    },
  };
  const koffi = { struct: name => name, load: () => ({ func: declaration => functions[/\b(\w+)\(/.exec(declaration)[1]] || (() => 0) }) };
  const sandbox = { module: { exports: {} }, process: { platform: 'win32' }, require: name => name === 'electron' ? { screen: { dipToScreenPoint: p => ({ x: p.x * 2, y: p.y * 2 }), getDisplayNearestPoint: () => ({ scaleFactor: 2 }) } } : koffi, Buffer, t: s => s };
  vm.runInNewContext(fs.readFileSync(__dirname + '/desk-host.js', 'utf8'), sandbox);
  const handle = Buffer.alloc(8); handle.writeBigUInt64LE(100n);
  const originalSetBounds = () => {};
  const win = { getNativeWindowHandle: () => handle, setAlwaysOnTop: () => {}, isDestroyed: () => false, setBounds: originalSetBounds, getBounds: () => ({ x: rect.left / 2, y: rect.top / 2, width: (rect.right - rect.left) / 2, height: (rect.bottom - rect.top) / 2 }) };
  return { host: sandbox.module.exports, win, calls, original, originalSetBounds, state: () => ({ rect, parent, style }) };
}

const mounted = fixture();
assert.equal(mounted.host.mount(mounted.win).ok, true);
assert.deepEqual(mounted.state().rect, mounted.original, 'negative desktop origin must not displace the card');
assert(mounted.calls.indexOf('rect') < mounted.calls.indexOf('parent'), 'capture screen bounds before reparenting');
assert.equal(mounted.calls.find(call => typeof call === 'object').after, 0, 'HWND_TOP is zero');
assert.equal(mounted.host.stillMounted(mounted.win), true);
assert.equal(mounted.host.mount(mounted.win).already, true);
assert.equal(mounted.state().style & 0x00c40000, 0, 'desktop must not keep a native frame outside CSS corners');
mounted.host.forget(mounted.win);
assert.equal(mounted.win.setBounds, mounted.originalSetBounds, 'forget must restore native window methods');
assert.equal(mounted.host.isMounted(mounted.win), false, 'destroyed windows must not retain reusable native handles');

const moved = fixture();
assert.equal(moved.host.mount(moved.win).ok, true);
moved.win.setBounds({ ...moved.win.getBounds(), x: -200, y: 100 });
assert.deepEqual(moved.state().rect, { left: -400, top: 200, right: -100, bottom: 420 }, 'screen DIP movement must preserve size and account for parent origin');
moved.win.setBounds({ ...moved.win.getBounds(), x: 120, y: 80, width: 200 });
assert.deepEqual(moved.state().rect, { left: 240, top: 160, right: 640, bottom: 380 }, 'explicit resizing must apply display scale');
assert.equal(moved.host.unmount(moved.win).ok, true);
assert.equal(moved.win.setBounds, moved.originalSetBounds, 'unmount must restore original bounds method');
assert.equal(moved.state().style, 0x90c40000, 'unmount must restore original frame styles');

const rejected = fixture(true);
assert.equal(rejected.host.mount(rejected.win).ok, false, 'failed placement cannot report mounted');
assert.equal(rejected.state().parent, 0);
assert.equal(rejected.state().style, 0x90c40000);
assert.deepEqual(rejected.state().rect, rejected.original);
assert.equal(rejected.host.isMounted(rejected.win), false);
console.log('PASS: negative desktop origin, child z-order, clean native frame, screen DIP movement, resize, method restoration, failed-position rollback');
