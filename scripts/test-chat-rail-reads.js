const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
const Source = {
  useHist: value => JSON.stringify({ entries: [{ key: value, title: value, msgs: [{ content: value }] }] }),
  useNotes: value => JSON.stringify([{ text: value }]),
};
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(name) {
  const document = new EventTarget();
  document.hidden = false;
  const intervals = new Set(), requests = [], values = [], effects = [], modules = new Map();
  let cursor = 0;
  const react = {
    useState(initial) {
      const slot = cursor++;
      if (!(slot in values)) values[slot] = typeof initial === 'function' ? initial() : initial;
      return [values[slot], value => { values[slot] = typeof value === 'function' ? value(values[slot]) : value; }];
    },
    useEffect(mount, deps) {
      const slot = cursor++;
      const prev = effects[slot];
      if (prev && deps.every((v, i) => v === prev.deps[i])) return;
      prev?.dispose?.();
      effects[slot] = { deps, dispose: mount() };
    },
  };
  const api = { fs: { read(file) {
    return new Promise((resolve, reject) => requests.push({ file, resolve, reject }));
  } } };
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    const mod = { exports: {} };
    const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    } }).outputText;
    vm.runInNewContext(compiled, {
      module: mod, exports: mod.exports, document, AbortController, setInterval(f) { intervals.add(f); return f; },
      clearInterval(f) { intervals.delete(f); },
      require(dep) {
        if (dep === 'react') return react;
        if (dep.endsWith('/api')) return { api };
        return load(path.resolve(path.dirname(file), dep + '.ts'));
      },
    }, { filename: file });
    modules.set(file, mod.exports);
    return mod.exports;
  }
  const hook = load(path.join(renderer, 'panel/chat/' + name + '.ts'))[name];
  return {
    requests, tick: () => intervals.forEach(f => f()),
    render(id) { cursor = 0; return Array.from(hook(id), entry => entry.title || entry.text); },
    hide(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); },
    dispose() { for (const effect of effects) effect?.dispose?.(); },
  };
}

for (const [name, encode] of Object.entries(Source)) {
  test(name + ' hides the old conversation immediately, including when the new file is empty', async () => {
    const f = fixture(name);
    f.render('first');
    f.requests[0].resolve(encode('first text'));
    await flush();
    assert.deepEqual(f.render('first'), ['first text']);
    assert.deepEqual(f.render('second'), []);
    f.requests[1].resolve('');
    await flush();
    assert.deepEqual(f.render('second'), []);
    f.dispose();
  });

  test(name + ' leaves an absent panel or closed rail empty without reading a file', () => {
    const f = fixture(name);
    assert.deepEqual(f.render(undefined), []);
    assert.deepEqual(f.render(''), []);
    f.tick();
    assert.equal(f.requests.length, 0);
    f.dispose();
  });

  test(name + ' pauses hidden reads, serializes slow replies and drops an obsolete visibility cycle', async () => {
    const f = fixture(name);
    f.hide(true);
    f.render('current');
    f.tick();
    assert.equal(f.requests.length, 0);
    f.hide(false);
    assert.equal(f.requests.length, 1);
    f.tick(); f.tick(); f.tick();
    assert.equal(f.requests.length, 1);
    f.hide(true);
    f.hide(false);
    f.requests[0].resolve(encode('obsolete'));
    await flush();
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.render('current'), []);
    f.requests[1].resolve(encode('current'));
    await flush();
    assert.deepEqual(f.render('current'), ['current']);
    f.tick();
    f.requests[2].reject(new Error('temporary bridge failure'));
    await flush();
    assert.deepEqual(f.render('current'), ['current']);
    f.dispose();
    f.tick();
    assert.equal(f.requests.length, 3);
  });
}
