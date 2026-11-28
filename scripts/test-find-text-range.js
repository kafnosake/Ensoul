const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const file = path.resolve(__dirname, '../src/renderer/panel/chat/find-text-range.ts');
let find;
function findTextRange(body, query) {
  assert.ok(fs.existsSync(file), 'find-text-range.ts must locate the text in the rendered body');
  if (!find) {
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports = {};
    vm.runInNewContext(source, { exports }, { filename: file });
    find = exports.findTextRange;
  }
  return find(body, query);
}

function fixture() {
  const calls = [];
  const document = {
    defaultView: {
      getComputedStyle: element => ({ display: 'inline', visibility: 'visible', ...element.styles }),
      getSelection() { throw new Error('a find range must not change the live selection'); },
    },
    createRange() {
      const points = {
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
      };
      calls.push(points);
      return points;
    },
  };
  const text = data => ({ nodeType: 3, data, ownerDocument: document });
  function el(tag, attributes = {}, ...children) {
    const childNodes = children.map(child => typeof child === 'string' ? text(child) : child);
    const element = {
      nodeType: 1, tagName: tag.toUpperCase(), childNodes, ownerDocument: document,
      isConnected: true, parentElement: null, styles: attributes.styles ?? {},
      hasAttribute: name => Object.hasOwn(attributes, name),
      getAttribute: name => attributes[name] ?? null,
      classList: { contains: value => (attributes.class ?? '').split(/\s+/).includes(value) },
    };
    for (const child of childNodes) child.parentElement = element;
    return element;
  }
  return { el, calls };
}

function points(range) {
  assert.ok(range);
  return [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
}

test('find locates the first case-insensitive match through adjoining inline Markdown nodes', () => {
  const { el, calls } = fixture();
  const strong = el('strong', {}, 'Lan');
  const code = el('code', {}, '+ [v2]');
  const body = el('div', {}, 'Lead: P', strong, code, ' and plan+ [v2] again.');
  const range = findTextRange(body, 'plan+ [V2]');
  assert.deepEqual(points(range), [body.childNodes[0], 6, code.childNodes[0], 6]);
  assert.equal(calls.length, 1);
  assert.equal(findTextRange(body, 'P lan'), null, 'inline tags do not invent a word boundary');
});

test('collapsed whitespace across line breaks and rendered blocks keeps UTF-16 range offsets', () => {
  const { el } = fixture();
  const left = el('p', { styles: { display: 'block' } }, '🦉\tAlpha', el('br'));
  const code = el('code', {}, ' \r\n  μ');
  const right = el('pre', { styles: { display: 'block' } }, code, el('em', {}, 'Beta'));
  const body = el('div', {}, left, right);
  const range = findTextRange(body, ' alpha \n Μbeta ');
  assert.deepEqual(points(range), [left.childNodes[0], 3, right.childNodes[1].childNodes[0], 4]);
  assert.deepEqual(points(findTextRange(body, '🦉')), [left.childNodes[0], 0, left.childNodes[0], 2]);
});

test('hidden nodes and unrelated controls never supply text or glue their neighbors together', () => {
  const { el, calls } = fixture();
  const body = el('div', {}, 'left', el('button', {}, 'copy result'), 'right',
    el('span', { hidden: '' }, 'hidden text'), 'end',
    el('div', { styles: { display: 'none' } }, 'invisible style text'),
    el('span', { 'aria-hidden': 'true' }, 'decoration'),
    el('details', {}, el('summary', {}, 'fold label'), el('pre', {}, 'closed details')),
    el('span', { role: 'button' }, 'role action'));
  for (const query of ['leftright', 'left right', 'right end', 'copy result', 'hidden text',
    'invisible style', 'decoration', 'fold label', 'closed details', 'role action', ' ', 'not present']) {
    assert.equal(findTextRange(body, query), null, query);
  }
  assert.deepEqual(calls, []);
});

test('visible code remains searchable, including the Markdown inline file button', () => {
  const { el } = fixture();
  const path = el('button', { class: 'md-file' }, 'src/alpha.ts');
  const visible = el('code', {}, 'before 🧪 important');
  const folder = el('details', { open: '' }, el('summary', {}, 'code sample'), visible);
  const body = el('div', {}, 'Open ', path, '; ', el('span', { hidden: '' }, '🧪 important'), folder);
  assert.deepEqual(points(findTextRange(body, 'open SRC/ALPHA.TS')), [body.childNodes[0], 0, path.childNodes[0], 12]);
  assert.deepEqual(points(findTextRange(body, '🧪 IMPORTANT')), [visible.childNodes[0], 7, visible.childNodes[0], 19]);
});

test('a body inside a hidden ancestor cannot introduce a range', () => {
  const { el, calls } = fixture();
  const body = el('div', {}, 'invisible message');
  el('div', { styles: { display: 'none' } }, body);
  assert.equal(findTextRange(body, 'invisible'), null);
  assert.equal(calls.length, 0);
});
