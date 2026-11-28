const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function fixture() {
  const filename = path.resolve(__dirname, '../src/renderer/shell/useWidgetDrag.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  });
  const module = { exports: {} };
  const listeners = new Map();
  const frames = new Map();
  const calls = [];
  let dispose = () => {};
  const react = {
    useRef(current) { return { current }; },
    useEffect(subscribe) { dispose = subscribe(); },
  };
  const api = { window: {
    beginDrag: () => calls.push('begin'),
    moveDrag: () => calls.push('move'),
    endDrag: () => calls.push('end'),
  } };
  vm.runInNewContext(outputText, {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'react') return react;
      if (name === '../core/api') return { api };
      throw new Error('Unexpected module in the mock browser: ' + name);
    },
    window: {
      addEventListener: (event, listener) => listeners.set(event, listener),
      removeEventListener: (event) => listeners.delete(event),
    },
    requestAnimationFrame(run) { frames.set(1, run); return 1; },
    cancelAnimationFrame(id) { frames.delete(id); },
    getComputedStyle: () => ({ userSelect: 'none' }),
  }, { filename });

  const drag = module.exports.useWidgetDrag({ id: 'test-card', widget: { card: true } });
  const capture = new Set();
  const card = {
    contains: () => true,
    closest: () => null,
    setPointerCapture: (id) => capture.add(id),
    hasPointerCapture: (id) => capture.has(id),
    releasePointerCapture(id) {
      capture.delete(id);
      drag.onLostPointerCapture(event);
    },
  };
  const event = { pointerId: 42, button: 0, currentTarget: card, target: card, preventDefault() {} };
  return {
    calls,
    start() {
      drag.onPointerDown(event);
      drag.onPointerMove(event);
      assert.equal(capture.has(event.pointerId), true, 'the card starts with capture');
      assert.equal(frames.size, 1, 'the drag has one scheduled movement');
    },
    captured: () => capture.has(event.pointerId),
    pendingMoves: () => frames.size,
    blur: () => listeners.get('blur')(),
    close: () => dispose(),
    release: () => drag.onPointerUp(event),
  };
}

test('losing focus before pointerup ends the drag and releases the card capture', () => {
  const drag = fixture();
  drag.start();
  drag.blur();
  assert.equal(drag.captured(), false, 'drag cancellation cannot leave the old card capturing input');
  assert.equal(drag.pendingMoves(), 0);
  drag.release();
  assert.deepEqual(drag.calls, ['begin', 'end'], 'blur and pointerup end the same drag only once');
});

test('cleaning up a desktop card ends an in-flight drag only once', () => {
  const drag = fixture();
  drag.start();
  drag.close();
  assert.equal(drag.captured(), false);
  assert.equal(drag.pendingMoves(), 0);
  assert.deepEqual(drag.calls, ['begin', 'end']);
});
