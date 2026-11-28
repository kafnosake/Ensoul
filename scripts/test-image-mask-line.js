const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const png = require('../plugins/image-tools/png');

const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');
installPluginGlobals();
const plugin = require('../plugins/image-tools');

function fixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-mask-line-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const api = pluginApiStub({ workspace });
  plugin.setup(api);
  const handler = api.tools.get('image_measure_mask_line');
  assert.equal(typeof handler, 'function', 'image_measure_mask_line must be registered');
  function mask(name, rows) {
    const width = rows[0].length;
    const data = Buffer.alloc(width * rows.length * 4, 255);
    rows.forEach((row, y) => row.forEach((alpha, x) => { data[4 * (y * width + x) + 3] = alpha; }));
    fs.writeFileSync(path.join(workspace, name), png.encode(width, rows.length, data));
    return name;
  }
  return { mask, measure: async args => JSON.parse(await handler(args)) };
}

test('column measures inclusive y extremes at alpha 128, with reference-minus-current in pixels and mm', async t => {
  const { mask, measure } = fixture(t);
  const reference = mask('reference.png', [[0, 0], [0, 127], [0, 128], [0, 0], [0, 255], [0, 1]]);
  const current = mask('current.png', [[0, 255], [0, 140], [0, 130], [0, 1], [0, 0], [0, 0]]);
  const res = await measure({ reference, current, axis: 'column', line: 1, pixels_per_mm: 4 });
  assert.deepEqual(res.reference, { first: 2, last: 4 });
  assert.deepEqual(res.current, { first: 0, last: 2 });
  assert.deepEqual(res.delta_px, { first: 2, last: 2 });
  assert.deepEqual(res.delta_mm, { first: .5, last: .5 });
});

test('row measures x from left; distinct edge errors keep their signs; no automatic calibration', async t => {
  const { mask, measure } = fixture(t);
  const reference = mask('a.png', [[255, 0, 0, 255]]);
  const current = mask('b.png', [[0, 255, 255, 0]]);
  const res = await measure({ reference, current, axis: 'row', line: 0 });
  assert.deepEqual(res.delta_px, { first: -1, last: 1 });
  assert.equal(Object.hasOwn(res, 'delta_mm'), false);
});

test('blank, opaque and unoccupied scanlines return an explicit error', async t => {
  const { mask, measure } = fixture(t);
  const current = mask('valid.png', [[0, 255], [0, 0]]);
  for (const [name, alpha, why] of [['empty', 0, /前景|空/], ['opaque', 255, /透明/]]) {
    const reference = mask(name + '.png', [[alpha, alpha], [alpha, alpha]]);
    assert.match((await measure({ reference, current, axis: 'row', line: 0 })).error, why);
  }
  assert.match((await measure({ reference: current, current, axis: 'row', line: 1 })).error, /扫描线/);
});

test('different canvas sizes, invalid lines, invalid scales and non-PNG inputs fail', async t => {
  const { mask, measure } = fixture(t);
  const a = mask('a.png', [[0, 255, 0]]);
  const b = mask('b.png', [[0, 255], [0, 255]]);
  const args = { reference: a, current: a, axis: 'row', line: 0 };
  for (const change of [{ current: b }, { line: -1 }, { line: 1 }, { line: 0.5 }, { axis: 'z' },
    { pixels_per_mm: 0 }, { pixels_per_mm: -1 }, { pixels_per_mm: '2' }, { reference: 'image.jpg' }]) {
    assert.ok((await measure({ ...args, ...change })).error, JSON.stringify(change));
  }
});
