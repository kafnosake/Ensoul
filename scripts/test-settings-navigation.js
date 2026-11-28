const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/shared/settings-navigation.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const moduleObject = { exports: {} };
vm.runInNewContext(compiled.outputText, { module: moduleObject, exports: moduleObject.exports });
const { placeSettingsSections } = moduleObject.exports;
const ids = pages => Array.from(pages, page => page.id);

test('插件分区可以紧接其他插件分区，且不受登记顺序影响', () => {
  const pages = [
    { id: 'plugin:fixture:advanced', after: 'plugin:fixture:general' },
    { id: 'plugin:other:settings' },
    { id: 'plugin:fixture:general' },
  ];
  assert.deepEqual(ids(placeSettingsSections([], pages)), [
    'plugin:other:settings', 'plugin:fixture:general', 'plugin:fixture:advanced',
  ]);
});

test('内置锚点、同一锚点的兄弟分区和后续分区保留稳定顺序', () => {
  const base = [{ id: 'look' }, { id: 'model' }, { id: 'plugins' }];
  const sections = [{ id: 'one', after: 'model' }, { id: 'two', after: 'model' }, { id: 'nested', after: 'one' }, { id: 'loose' }];
  assert.deepEqual(ids(placeSettingsSections(base, sections)), ['look', 'model', 'one', 'nested', 'two', 'plugins', 'loose']);
  assert.deepEqual(ids(base), ['look', 'model', 'plugins']);
});

test('锚点不存在或形成循环时，插件分区仍然可见', () => {
  const sections = [{ id: 'search', after: 'missing' }, { id: 'a', after: 'b' }, { id: 'b', after: 'a' }, { id: 'self', after: 'self' }];
  assert.deepEqual(ids(placeSettingsSections([], sections)), ['search', 'a', 'b', 'self']);
});

test('从会话可直达模型设置，从齿轮仍打开通用设置', () => {
  const filename = path.join(__dirname, '../src/renderer/shell/SettingsDialog.tsx');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const exports = {};
  const react = { createElement: (_type, props) => props, useState: value => [value, () => {}] };
  vm.runInNewContext(outputText, { exports, require: name => name === 'react' ? react : {} });
  const open = options => exports.SettingsDialog({ workspace: '/fixture', onClose() {}, ...options });
  assert.equal(open({ initialPage: 'model' }).initialPage, 'model');
  assert.equal(open({}).initialPage, 'look');
});
