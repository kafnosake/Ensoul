'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function source(relativePath) {
  const filename = path.resolve(__dirname, '..', relativePath);
  return ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.ES2022, true);
}

function find(node, predicate) {
  return predicate(node) ? node : ts.forEachChild(node, child => find(child, predicate));
}

function extract(file, predicate, name) {
  const node = find(file, predicate);
  assert.ok(node, `${name} is present in ${file.fileName}`);
  return node.getText(file);
}

function declaration(file, kind, name) {
  return extract(file, node => kind(node) && node.name?.getText(file) === name, name);
}

function evaluate(file, code, globals) {
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return vm.runInNewContext(outputText, globals, { filename: file.fileName });
}

function pureExports(relativePath) {
  const file = source(relativePath);
  const exports = {};
  evaluate(file, file.text, { exports });
  return exports;
}

const main = source('src/main/index.ts');
const storeSource = source('src/main/store.ts');
const edit = extract(main, node => ts.isCallExpression(node)
  && node.expression.getText(main) === 'ipcMain.handle'
  && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])
  && node.arguments[0].text === 'chat:edit', 'chat:edit');
const storeConstants = ['BODY_KEYS', 'SUM_IDS_MAX']
  .map(name => `const ${declaration(storeSource, ts.isVariableDeclaration, name)};`).join('\n');
const storeMethods = ['panel', 'summarizedPanel', 'publicState']
  .map(name => declaration(storeSource, ts.isMethodDeclaration, name)).join('\n');
const storeProjection = declaration(storeSource, ts.isFunctionDeclaration, 'toSkeleton');
const { keptMentionOffset } = pureExports('src/shared/mention-offset.ts');
const { isHumanMessage } = pureExports('src/shared/chat-history.ts');

function fixture() {
  const historyMessage = { id: 'old', role: 'user', content: 'old history body', sent: 'old model input' };
  const panel = {
    id: 'p', kind: 'chat',
    chat: [
      historyMessage,
      { id: 'recent', role: 'user', content: 'latest request' },
      { id: 'reply', role: 'assistant', content: 'latest reply' },
    ],
    compact: [], revisions: [], redoRevisions: [],
  };
  let handler;
  const savedRevisions = [];
  const noop = () => {};
  const store = evaluate(storeSource, `
    ${storeConstants}
    ${storeProjection}
    class Store { ${storeMethods} }
    const store = Object.assign(new Store(), storeFixture);
    ${edit};
    store;
  `, {
    ipcMain: { handle(_channel, callback) { handler = callback; } },
    MAIN_HOST: 'main', isHumanMessage, keptMentionOffset, t: value => value,
    describePick: () => ({}), refresh: noop,
    storeFixture: {
      ws: { panels: { p: panel }, layout: null, floating: [], windowModels: {}, workspace: '/fixture' },
      pickForPanel: noop, pickFor: noop, widgetList: () => [], statusOf: noop, contextOf: noop,
      commandsOf: () => [], mentionTargets: () => [], componentRefs: () => [],
      componentBarMax: () => 5, paceOf: noop,
      save: () => savedRevisions.push(panel.chatEditRevision),
    },
  });
  return { panel, historyMessage, savedRevisions, state: () => store.publicState(), edit: (id, text) => handler(null, panel.id, id, text) };
}

test('editing an old history message initializes and increments its panel revision', () => {
  const f = fixture();
  assert.equal(f.panel.chatEditRevision, undefined);
  assert.equal(f.edit('old', '  updated history body  ').ok, true);
  assert.equal(f.historyMessage.content, 'updated history body');
  assert.equal(f.historyMessage.sent, undefined);
  assert.equal(f.panel.chatEditRevision, 1);
  assert.equal(f.edit('old', 'updated again').ok, true);
  assert.equal(f.panel.chatEditRevision, 2);
  assert.deepEqual(f.savedRevisions, [1, 2]);
});

test('empty, unchanged and missing-message edits leave the panel revision untouched', () => {
  const f = fixture();
  assert.equal(f.edit('old', 'updated history body').ok, true);
  assert.equal(f.edit('old', ' \n ').ok, false);
  assert.equal(f.edit('old', ' updated history body ').ok, true);
  assert.equal(f.edit('absent', 'anything').ok, false);
  assert.equal(f.historyMessage.content, 'updated history body');
  assert.equal(f.panel.chatEditRevision, 1);
  assert.deepEqual(f.savedRevisions, [1]);
});

test('editing history revises the public skeleton without republishing the message body', () => {
  const f = fixture();
  const before = f.state().panels.p;
  assert.equal(f.edit('old', 'updated history body').ok, true);
  const skeleton = f.state().panels.p;
  assert.equal(skeleton.chatEditRevision, 1);
  assert.deepEqual(skeleton.summary, before.summary);
  for (const key of ['chat', 'compact', 'revisions', 'redoRevisions']) {
    assert.equal(Object.hasOwn(skeleton, key), false, `${key} is excluded from the broadcast`);
  }
  assert.doesNotMatch(JSON.stringify(skeleton), /updated history body/);
});
