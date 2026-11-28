const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
let callback, onDesktop = true;
const deferred = [], selections = [], doubles = [];
const counts = { decode: 0, next: 0, hitTest: 0, className: 0, unhook: 0, unregister: 0 };
const functions = {
  WindowFromPoint: () => { counts.hitTest++; return 200; },
  GetClassNameA: (_h, out) => { counts.className++; out.write(onDesktop ? 'Progman\0' : 'Chrome_WidgetWin_1\0'); return 7; },
  SetWindowsHookExW: () => 1,
  UnhookWindowsHookEx: () => { counts.unhook++; return true; },
  CallNextHookEx: () => { counts.next++; return 7; },
  GetModuleHandleW: () => 1,
};
const koffi = {
  struct: name => name, proto: name => name, pointer: p => p,
  load: () => ({ func: declaration => functions[/\b(\w+)\(/.exec(declaration)[1]] || (() => 0) }),
  register: fn => { callback = fn; return fn; },
  unregister: () => { counts.unregister++; },
  decode: p => { counts.decode++; return p; },
};
const sandbox = { module: { exports: {} }, process: { platform: 'win32' }, require: () => koffi, Buffer, t: s => s, setTimeout: fn => deferred.push(fn) };
vm.runInNewContext(fs.readFileSync(__dirname + '/desk-host.js', 'utf8'), sandbox);
const host = sandbox.module.exports;
assert.equal(host.watch({ onSelect: box => selections.push(box), onDoubleClick: (...p) => doubles.push(p) }).ok, true);
const mouse = (msg, x = 0, y = 0, code = 0) => assert.equal(callback(code, msg, { pt: { x, y } }), 7, 'every mouse event must pass through');
for (let i = 0; i < 1000; i++) mouse(0x200, i, i);
for (const msg of [0x203, 0x204, 0x205, 0x20a, 0x20e]) mouse(msg);
mouse(0x201, 0, 0, -1);
assert.equal(counts.decode, 0, 'idle moves, wheel and right click must not decode native coordinates');
assert.equal(counts.hitTest, 0);
assert.equal(counts.className, 0);
assert.equal(counts.next, 1006);
mouse(0x201, 10, 10);
for (let i = 0; i < 1000; i++) mouse(0x200, 11 + i, 11 + i);
mouse(0x202, 230, 160);
assert.equal(counts.decode, 1002, 'only active desktop selection reads movement coordinates');
assert.equal(counts.hitTest, 1, 'desktop hit testing occurs once at pointer down');
assert.equal(counts.className, 1);
assert.equal(selections.length, 0, 'gesture work must be deferred out of native hook');
deferred.splice(0).forEach(fn => fn());
assert.equal(selections.length, 1);
assert.deepEqual(JSON.parse(JSON.stringify(selections[0])), { x: 10, y: 10, width: 220, height: 150 });
onDesktop = false;
const beforeDecode = counts.decode;
mouse(0x201, 10, 10);
for (let i = 0; i < 1000; i++) mouse(0x200, i, i);
mouse(0x202, 230, 160);
assert.equal(counts.decode - beforeDecode, 1, 'component dragging must not run desktop selection decoding');
assert.equal(counts.hitTest, 2);
assert.equal(selections.length, 1);
onDesktop = true;
mouse(0x201, 10, 10); mouse(0x202, 10, 10); mouse(0x201, 10, 10); mouse(0x202, 10, 10);
deferred.splice(0).forEach(fn => fn());
assert.equal(doubles.length, 1, 'double-click creation remains available');
mouse(0x201, 20, 20); mouse(0x202, 260, 180);
assert.equal(deferred.length, 1, 'one gesture is queued before the toggle is turned off');
const firstCallback = callback;
assert.equal(host.unwatch().ok, true);
assert.equal(counts.unhook, 1); assert.equal(counts.unregister, 1);
assert.equal(host.watch({ onSelect: box => selections.push(box) }).ok, true);
deferred.splice(0).forEach(fn => fn());
assert.equal(selections.length, 1, 'an old queued gesture must not run after off/on');

const beforeLateNative = counts.decode;
assert.equal(firstCallback(0, 0x201, { pt: { x: 20, y: 20 } }), 7);
assert.equal(counts.decode, beforeLateNative, 'stale native callbacks also pass through without decoding');
assert.equal(host.unwatch().ok, true);
assert.equal(counts.unregister, 2);
console.log('PASS: 1,000 idle moves = 0 coordinate decodes; 1,000 widget drag moves = 0 coordinate decodes; one hit test per desktop selection; input passthrough, double-click and disposal');
