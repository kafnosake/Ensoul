const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const ts = require('typescript');
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, file);

function windowLang(t, stored, writable = true) {
  let reply, broadcast;
  const pending = new Promise(resolve => { reply = resolve; });
  global.document = { documentElement: { lang: '', dataset: {} } };
  global.localStorage = { getItem: () => stored, setItem: (_key, v) => {
    if (!writable) throw new Error('read only');
    stored = v;
  } };
  global.window = { ensoul: { ui: { getLang: () => pending, setLang: async next => next, onLang: cb => { broadcast = cb; } } } };
  const file = require.resolve('../src/renderer/core/i18n.ts');
  t.after(() => {
    for (const id of [file, require.resolve('../src/shared/i18n.ts'), require.resolve('../src/renderer/core/api.ts')]) delete require.cache[id];
    delete global.document; delete global.localStorage; delete global.window;
  });
  const lang = require(file);
  return { lang, reply, broadcast };
}

test('手动选了语言时，较早发起的开机读取不能再切回来', async t => {
  const { lang, reply } = windowLang(t, 'en');
  const boot = lang.initLang();
  await lang.setLang('en');
  reply('zh');
  assert.equal(await boot, 'en');
  assert.equal(document.documentElement.lang, 'en');
});

test('其它窗口的最新语言优先于旧的开机快照', async t => {
  const { lang, reply, broadcast } = windowLang(t, 'zh');
  const boot = lang.initLang();
  broadcast('en');
  reply('zh');
  assert.equal(await boot, 'en');
});

test('本地储存不可写时仍能显示主进程保存的语言', async t => {
  const { lang, reply } = windowLang(t, 'zh', false);
  const boot = lang.initLang();
  reply('en');
  assert.equal(await boot, 'en');
  assert.equal(document.documentElement.lang, 'en');
});
