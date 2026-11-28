'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../src/main/index.ts');
const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function visit(node, wanted) {
  return wanted(node) ? node : ts.forEachChild(node, child => visit(child, wanted));
}
function loadHandler(globals) {
  const registration = visit(source, node => ts.isCallExpression(node)
    && node.expression.getText(source) === 'rawIpcMain.handle'
    && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'chat:sendTextOnly');
  assert.ok(registration, 'text-only submissions need a separate, desktop-only handler');
  const { outputText } = ts.transpileModule(registration.getText(source), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  let handler;
  vm.runInNewContext(outputText, {
    ...globals, rawIpcMain: { handle(_channel, callback) { handler = callback; } },
  }, { filename });
  return handler;
}

const identity = { workspace: '/test/old', createdAt: 120 };
function fixture(doSend) {
  const state = { workspace: identity.workspace };
  const panel = { id: 'one', createdAt: identity.createdAt, draft: 'current draft' };
  const shots = ['untouched'];
  const quoted = [{ id: 'kept' }];
  let owner = 'native';
  let hasReads = false;
  const sends = [];
  const handle = loadHandler({
    store: { state, panel: id => id === panel.id ? panel : null },
    draftMedia: {
      isOwnedBy: (id, source) => id === panel.id && source === owner,
      hasDraftReads: () => hasReads,
    },
    draftOwnerFromEvent: event => event.owner,
    submissionFailure: error => ({ ok: false, error: String(error.message ?? error) }),
    pendingReadFailure: () => ({ ok: false, error: '仍有图片在读取' }),
    t: text => text,
    doSend(...args) { sends.push(args); return doSend(...args); },
  });
  return {
    panel, shots, quoted, sends,
    call: (event = { owner: 'native' }, scope = identity, text = '  发送文字\n第二行  ') =>
      handle(event, panel.id, text, scope),
    changeOwner() { owner = 'floating'; },
    pendReads() { hasReads = true; },
    changeWorkspace() { state.workspace = '/test/new'; },
  };
}

test('desktop handler rejects stale hosts, panel instances, workspaces, and malformed text', async () => {
  const f = fixture(async () => { throw new Error('must not be invoked'); });
  assert.equal((await f.call({ owner: null })).accepted, false);
  assert.equal((await f.call({ owner: 'native' }, { ...identity, createdAt: 119 })).accepted, false);
  assert.equal((await f.call({ owner: 'native' }, identity, ' \n ')).accepted, false);
  assert.equal((await f.call({ owner: 'native' }, identity, { text: 'wrong payload' })).accepted, false);
  f.changeOwner();
  assert.equal((await f.call()).accepted, false);
  f.changeOwner();
  f.changeWorkspace();
  assert.equal((await f.call({ owner: 'floating' })).accepted, false);
  assert.deepEqual(f.sends, []);
  assert.equal(f.panel.draft, 'current draft');
});

test('pending image reads are rejected before dispatch and untouched', async () => {
  const f = fixture(async () => { throw new Error('must not be invoked'); });
  f.pendReads();
  const reply = await f.call();
  assert.equal(reply.accepted, false);
  assert.match(reply.error, /图片在读取/);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.shots, ['untouched']);
  assert.deepEqual(f.quoted, [{ id: 'kept' }]);
});

test('acceptance returns when the original text enters history, even if the model later fails', async () => {
  let finish;
  const model = new Promise((_, reject) => { finish = reject; });
  const f = fixture((_id, _text, _images, opts) => {
    opts.onAccepted();
    return model;
  });
  const reply = await f.call();
  assert.equal(reply.ok, true);
  assert.equal(reply.accepted, true);
  assert.equal(f.sends[0][1], '发送文字\n第二行');
  assert.ok(f.sends[0][2] === undefined || f.sends[0][2].length === 0);
  assert.equal(f.sends[0][4], true, 'still a user-initiated message');
  finish(new Error('model fixture failure after acceptance'));
  await new Promise(setImmediate);
  assert.equal(f.panel.draft, 'current draft');
  assert.deepEqual(f.shots, ['untouched']);
  assert.deepEqual(f.quoted, [{ id: 'kept' }]);
});

test('a preaccept rejection reports failure, without a replay draft or misleading success', async () => {
  const f = fixture(async () => ({ ok: false, error: 'busy' }));
  const reply = await f.call();
  assert.equal(reply.ok, false);
  assert.equal(reply.accepted, false);
  assert.equal(reply.error, 'busy');
  assert.equal(reply.retainedDraftId, undefined);

  const absentAcceptance = fixture(async () => ({ ok: true }));
  assert.equal((await absentAcceptance.call()).accepted, false);
});


test('ChatDock sends no draft quotes, images, or checkpoint on the new channel and never falls back to normal send', async () => {
  const dockFile = path.resolve(__dirname, '../src/renderer/panel/ChatDock.tsx');
  const dock = ts.createSourceFile(dockFile, fs.readFileSync(dockFile, 'utf8'),
    ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const send = visit(dock, node => ts.isVariableDeclaration(node) && node.name.getText(dock) === 'send');
  assert.ok(send);
  const { outputText } = ts.transpileModule('const ' + send.getText(dock) + ';\nsend;', {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const sent = [];
  const unexpected = () => { throw new Error('text-only must leave the ordinary media flow untouched'); };
  const api = { chat: {
    sendTextOnly(...args) { sent.push(args); return Promise.resolve({ ok: true, accepted: true }); },
    send: unexpected,
  } };
  const noop = () => {};
  const action = vm.runInNewContext(outputText, {
    api, panel: { id: 'one', createdAt: 120 }, workspace: '/test/old', busy: false,
    quoteMedia: { getValue: unexpected }, clearQuotes: unexpected,
    composeMessage(text, images, quotes) {
      assert.equal(images.length, 0);
      assert.equal(quotes.length, 0);
      return { combinedText: text, combinedPics: [], mentionOffset: 0 };
    },
    resendVersion: { current: 0 }, sendVersion: { current: 0 }, t: value => value,
    setResendError: noop, setBusy: noop, setOpen: noop, pinBottom: noop, resetLive: noop, say: noop,
  }, { filename: dockFile });
  assert.equal((await action('正文', ['must-not-send'], { textOnly: true })).accepted, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 3);
  assert.equal(sent[0][0], 'one');
  assert.equal(sent[0][1], '正文');
  assert.equal(sent[0][2].workspace, '/test/old');
  assert.equal(sent[0][2].createdAt, 120);
  delete api.chat.sendTextOnly;
  const failure = await action('正文', [], { textOnly: true });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /不支持仅发送文字/);
});
