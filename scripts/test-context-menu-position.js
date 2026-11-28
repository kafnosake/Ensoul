const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const ts = require('typescript');

require.extensions['.ts'] = (mod, file) => mod._compile(
  ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, file,
);

const { placeContextMenu } = require('../src/renderer/ui/context-menu-position.ts');

function place(x, y, w, h, width = 600, height = 440) {
  const menu = { offsetWidth: w, offsetHeight: h, style: {} };
  placeContextMenu(menu, { x, y }, width, height);
  return menu.style;
}

test('菜单在普通位置贴着指针，在右下角完整翻回窗口', () => {
  assert.deepEqual(place(72, 30, 170, 120), { left: '72px', top: '30px' });
  assert.deepEqual(place(598, 430, 170, 120), { left: '424px', top: '310px' });
});

test('菜单撑满小窗口时带边距，点在外侧或内容变高都能重新定位', () => {
  assert.deepEqual(place(-10, -20, 118, 88, 130, 100), { left: '6px', top: '6px' });
  assert.deepEqual(place(200, 400, 168, 428), { left: '200px', top: '6px' });
  assert.deepEqual(place(999, 999, 170, 120), { left: '424px', top: '314px' });
});
