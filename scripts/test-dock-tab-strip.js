const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const ts = require('typescript');

require.extensions['.ts'] = (mod, file) => mod._compile(
  ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, file,
);

const { revealTab, scrollTabStrip, scrollDraggedTab } = require('../src/renderer/dock/tab-strip.ts');

function strip(scrollLeft = 100) {
  return { clientWidth: 220, scrollWidth: 700, scrollLeft };
}
const tab = (offsetLeft, offsetWidth = 90) => ({ offsetLeft, offsetWidth });

test('标签切换仅滚动自己的标题栏，左右两侧只补足被遮住的部分', () => {
  const rail = strip();
  revealTab(rail, tab(300));
  assert.equal(rail.scrollLeft, 170);
  revealTab(rail, tab(130));
  assert.equal(rail.scrollLeft, 130);
  revealTab(rail, tab(160));
  assert.equal(rail.scrollLeft, 130);
});

test('隐藏的标签栏、已删除的标签和比栏还宽的标签', () => {
  const rail = strip();
  revealTab(rail, null);
  assert.equal(rail.scrollLeft, 100);
  revealTab(rail, tab(305, 250));
  assert.equal(rail.scrollLeft, 305);
  rail.clientWidth = 0;
  revealTab(rail, tab(60));
  assert.equal(rail.scrollLeft, 305);
});

function wheel(rail, deltaY, extra = {}) {
  let consumed = false;
  scrollTabStrip(rail, {
    deltaX: 0, deltaY, deltaMode: 0, ...extra, preventDefault() { consumed = true; },
  });
  return consumed;
}

test('纵向滚轮浏览标签，兼容按像素、行和页报告的鼠标', () => {
  const rail = strip();
  assert.equal(wheel(rail, 32), true);
  assert.equal(rail.scrollLeft, 132);
  assert.equal(wheel(rail, -2, { deltaMode: 1 }), true);
  assert.equal(rail.scrollLeft, 100);
  assert.equal(wheel(rail, 1, { deltaMode: 2 }), true);
  assert.equal(rail.scrollLeft, 320);
  assert.equal(wheel(rail, 999), true);
  assert.equal(rail.scrollLeft, 480);
  assert.equal(wheel(rail, 20), false);
});

test('保留触控板横向手势、组合滚轮和已经处理的事件', () => {
  const rail = strip();
  for (const extra of [{ deltaX: 10 }, { ctrlKey: true }, { metaKey: true }, { altKey: true },
    { shiftKey: true }, { defaultPrevented: true }]) {
    assert.equal(wheel(rail, 4, extra), false);
    assert.equal(rail.scrollLeft, 100);
  }
  const short = { clientWidth: 220, scrollWidth: 220, scrollLeft: 0 };
  assert.equal(wheel(short, 10), false);
});

test('拖着标签靠近栏两端时才滚动，触及尽头或离开时收住', () => {
  const rail = Object.assign(strip(), { getBoundingClientRect: () => ({ left: 40, right: 260, width: 220 }) });
  assert.equal(scrollDraggedTab(rail, 130, 16), false);
  assert.equal(scrollDraggedTab(rail, 35, 16), false);
  assert.equal(scrollDraggedTab(rail, 42, 16), true);
  assert.ok(rail.scrollLeft < 100);
  const previous = rail.scrollLeft;
  assert.equal(scrollDraggedTab(rail, 258, 16), true);
  assert.ok(rail.scrollLeft > previous);
  rail.scrollLeft = 479;
  assert.equal(scrollDraggedTab(rail, 260, 16), true);
  assert.equal(rail.scrollLeft, 480);
  assert.equal(scrollDraggedTab(rail, 260, 16), false);
});

test('大量标签滚到末段后，拖动预览仍按原数组下标插入，读取布局次数受限', () => {
  let measured = 0;
  let header = true;
  const tabs = Array.from({ length: 256 }, (_, i) => ({
    dataset: { panelIdx: String(i * 2) },
    getBoundingClientRect() { measured++; return { left: i * 20 - 4500, width: 20 }; },
  }));
  const rect = { left: 0, top: 0, right: 600, bottom: 500, width: 600, height: 500 };
  const group = {
    dataset: { tabId: 'many' },
    getBoundingClientRect: () => rect,
    querySelector: selector => selector === '.tabs'
      ? { dataset: { panelCount: '514' }, querySelectorAll: () => tabs }
      : { getBoundingClientRect: () => rect },
  };
  const doc = { elementFromPoint: () => ({ closest: s => s === '[data-tab-id]' ? group : header ? {} : null }) };
  const file = require.resolve('../src/renderer/dock/drag.ts');
  const script = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const drag = {};
  new Function('require', 'exports', 'document', script)(() => ({}), drag, doc);

  for (const [x, index] of [[450, 494], [451, 496], [630, 514]]) {
    measured = 0;
    const hit = drag.hitDock(x, 10);
    assert.equal(hit.index, index);
    assert.ok(measured <= 9, '定位插槽时读取了 ' + measured + ' 枚标签的布局');
  }
  header = false;
  measured = 0;
  assert.equal(drag.hitDock(280, 210), null);
  assert.equal(measured, 0, '正文中间没有插槽');
});
