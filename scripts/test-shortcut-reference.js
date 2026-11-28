const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const root = path.resolve(__dirname, '..');
function load(relative, imports = {}) {
  const filename = path.join(root, relative);
  assert.ok(fs.existsSync(filename), relative + ' must render the shortcut reference');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React, esModuleInterop: true },
    fileName: filename,
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), 'unexpected import ' + name);
      return imports[name];
    },
  }, { filename });
  return exports;
}

function markup(lang) {
  const i18n = load('src/shared/i18n.ts', {
    './locales/core.en': load('src/shared/locales/core.en.ts'),
    './i18n.prompts': load('src/shared/i18n.prompts.ts'),
  });
  i18n.setLangValue(lang);
  const { ShortcutReference } = load('src/renderer/shell/ShortcutReference.tsx', {
    react: React, '../core/i18n': { useLang: () => ({ t: i18n.t }) },
  });
  return renderToStaticMarkup(React.createElement(ShortcutReference));
}

test('settings displays a native expandable reference in place of the old blocking shortcut alert', () => {
  const settings = fs.readFileSync(path.join(root, 'src/renderer/shell/SettingsDialog.tsx'), 'utf8');
  assert.doesNotMatch(settings, /window\.alert\('常用快捷键/);
  assert.match(settings, /<ShortcutReference\s*\/>/);
  const html = markup('zh');
  assert.match(html, /<details[^>]*><summary[^>]*tabindex="0"[^>]*>快捷键<\/summary>/);
  assert.match(html, /发送消息或排队[\s\S]*?<kbd>Enter<\/kbd>/);
  assert.match(html, /输入换行[\s\S]*?<kbd>Shift\+Enter<\/kbd>/);
  assert.match(html, /运行中的会话插话[\s\S]*?<kbd>Ctrl\/⌘\+Enter<\/kbd>/);
  assert.match(html, /同组下一个标签[\s\S]*?<kbd>Ctrl\+Tab<\/kbd>/);
  assert.match(html, /同组上一个标签[\s\S]*?<kbd>Ctrl\+Shift\+Tab<\/kbd>/);
  assert.match(html, /重新打开最近关闭的面板[\s\S]*?<kbd>Ctrl\/⌘\+Shift\+T<\/kbd>/);
});

test('English desktop reference includes contextual and window shortcuts', () => {
  const output = markup('en');
  assert.match(output, />Shortcuts<\/summary>/);
  assert.match(output, /Quick open file \(main window\)[\s\S]*?<kbd>Ctrl\/⌘\+P<\/kbd>/);
  assert.match(output, /Find in this conversation[\s\S]*?<kbd>Ctrl\/⌘\+F<\/kbd>/);
  assert.match(output, /Find in file[\s\S]*?<kbd>Ctrl\/⌘\+F<\/kbd>/);
  assert.doesNotMatch(output, /[\u4e00-\u9fff]|View and edit/);
  assert.match(output, /Close panel[\s\S]*?<kbd>Ctrl\/⌘\+W<\/kbd>/);
  assert.match(output, /Reopen last closed panel[\s\S]*?<kbd>Ctrl\/⌘\+Shift\+T<\/kbd>/);
});
