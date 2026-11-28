#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const plugins = path.join(root, 'plugins');
const roots = [path.join(root, 'src'), path.join(root, 'scripts')];
if (process.argv.includes('--all')) roots.push(plugins);

const ignored = new Set(['dist', 'node_modules', 'vendor']);
const extensions = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const missing = [];
let checked = 0;

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (!ts.isCallExpression(node)) return;
  const callee = node.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
    return node.arguments[0];
  }
}

function scan(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node) {
    const specifier = moduleSpecifier(node);
    if (specifier && ts.isStringLiteralLike(specifier) && /^\.\.?\//.test(specifier.text)) {
      const target = path.resolve(path.dirname(file), specifier.text);
      const relative = path.relative(plugins, target);
      const [plugin] = relative.split(path.sep);
      if (relative && !path.isAbsolute(relative) && plugin !== '..') {
        checked++;
        if (!fs.statSync(path.join(plugins, plugin), { throwIfNoEntry: false })?.isDirectory()) {
          const line = source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1;
          missing.push(path.relative(root, file) + ':' + line + ' → ' + specifier.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.isFile() && extensions.test(entry.name)) scan(file);
  }
}

for (const dir of roots) walk(dir);
if (missing.length) {
  console.error(['以下静态依赖引用了缺失的插件。', ...missing].join('\n'));
  process.exitCode = 1;
} else {
  console.log('已检查 ' + checked + ' 处静态插件依赖。');
}
