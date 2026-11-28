'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const transpile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const timeline = {};
new Function('exports', transpile(read('src/renderer/panel/chat/timeline.ts')))(timeline);
const dockSource = read('src/renderer/panel/ChatDock.tsx');
const ast = ts.createSourceFile('ChatDock.tsx', dockSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const dock = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ChatDock');

function find(predicate) {
  function visit(node) { return predicate(node) ? node : ts.forEachChild(node, visit); }
  return visit(dock);
}
const variable = name => find(node => ts.isVariableDeclaration(node) && (
  node.name.getText(ast) === name || (ts.isArrayBindingPattern(node.name) && node.name.elements[0]?.name?.getText(ast) === name)
));
const part = name => {
  const node = variable(name);
  return node ? 'const ' + node.getText(ast) + ';' : '';
};
const attribute = (tag, name) => tag.attributes.properties.find(prop => ts.isJsxAttribute(prop) && prop.name.getText(ast) === name);
const tagWithClass = name => find(node => ts.isJsxElement(node) && attribute(node.openingElement, 'className')?.initializer?.getText(ast).includes(name));

const jump = tagWithClass('dock-jump');
const log = tagWithClass('dock-log');
const program = transpile([
  ...['follow', 'away', 'newBelow', 'newBelowRef', 'markNewBelow', 'clearNewBelow', 'stick', 'pinBottom', 'jumpToLatest'].map(part),
  part('showMore'),
  part('flush'),
  part('applyEvent'),
  'const message = ' + find(node => ts.isCallExpression(node) && node.expression.getText(ast) === 'api.chat.onMessage').arguments[0].getText(ast) + ';',
  'const scroll = ' + attribute(log.openingElement, 'onScroll').initializer.expression.getText(ast) + ';',
  '({ message, scroll, showMore, stream: applyEvent, render: () => ' + jump.getText(ast).replace(/\bnewBelow\b/g, 'readNewBelow()') + ' });',
].filter(Boolean).join('\n'));

function fixture() {
  const state = { away: false, newBelow: false, notices: 0, focus: [], scrolls: 0 };
  const viewport = {
    clientHeight: 250, scrollHeight: 1000, top: 750,
    get scrollTop() { return this.top; },
    set scrollTop(value) { state.scrolls += 1; this.top = value; },
    focus(options) { state.focus.push(options.preventScroll); },
  };
  const frames = [];
  const api = vm.createContext({
    ...timeline,
    log: { current: viewport },
    initialReading: null,
    pendingReading: { current: null },
    lastTop: { current: viewport.top },
    anchor: { current: null },
    scrollRef: { current: 0 },
    tickRef: { current: 0 },
    scrollDriven: { current: false },
    FOLLOW_SLACK: 80,
    keepAt: { current: 0 },
    start: 300,
    PAGE: 100,
    setFrom: value => { state.from = value; },
    captureAnchor: () => {},
    setTick: () => {},
    setOpen: () => {},
    setThinking: () => {},
    resetDraft: () => {},
    trimThinking: () => {},
    cancelWrite: () => {},
    setStream: () => {},
    setLiveResponses: () => {},
    resetLive: () => {},
    say: () => {},
    panel: { id: 'chat' },
    activeAssistant: { current: null },
    completedAssistant: { current: null },
    runningRun: { current: '' },
    streamView: { current: timeline.emptyChatStream() },
    s: { text: '', raf: 0, timer: 0 },
    NO_LIVE_RESPONSES: [],
    useRef: current => ({ current }),
    requestAnimationFrame(fn) { frames.push(fn); return frames.length; },
    setTimeout(fn) { frames.push(fn); return frames.length; },
    IconArrowDown: 'arrow',
    t: text => text,
    React: {
      useCallback: fn => fn,
      createElement(type, props, ...children) {
        return { type, props, children };
      },
    },
  });
  let slots = 0;
  api.useState = () => {
    const key = slots++ ? 'newBelow' : 'away';
    return [false, value => {
      if (key === 'newBelow' && value !== state.newBelow) state.notices++;
      state[key] = value;
    }];
  };
  api.readNewBelow = () => state.newBelow;
  const actions = vm.runInContext(program, api, { filename: 'chat-dock-latest' });
  function move(top) {
    viewport.top = top;
    actions.scroll({ currentTarget: viewport });
    flush();
  }
  function flush() {
    while (frames.length) frames.shift()();
  }
  function delta(delta, sequence = 1) {
    actions.stream({ kind: 'delta', value: { panelId: 'chat', id: 'assistant-live', delta, sequence } });
    flush();
  }
  function message(fields) {
    actions.message({ panelId: 'chat', message: { id: 'reply', role: 'assistant', content: '', ...fields } });
  }
  function label() {
    const button = actions.render();
    return button.children.flatMap(child => typeof child === 'object' ? child?.children ?? [] : [child])
      .filter(child => typeof child === 'string').join(' ');
  }
  return { state, viewport, actions, move, flush, delta, message, label };
}

test('新正文提示只在离开尾部后出现，连续输出不重复提示也不挪阅读位置', () => {
  const f = fixture();
  f.delta('已经看过的回复', 1);
  assert.equal(f.state.notices, 0);
  f.move(300);
  assert.equal(f.label(), '回到最新');
  f.delta(' ', 2);
  assert.equal(f.state.newBelow, false, '空白增量不算正文');
  f.delta('这里有新增正文', 3);
  assert.equal(f.label(), '有新内容 · 回到最新');
  f.delta('还有更多', 4);
  assert.equal(f.state.notices, 1);
  assert.equal(f.viewport.top, 300);
  assert.equal(f.state.scrolls, 0);
});

test('只提示可读成稿，旧内容或工具状态不改变阅读位置', () => {
  const f = fixture();
  f.move(300);
  f.actions.showMore();
  assert.equal(f.state.from, 200, '向前加载一页历史');
  assert.equal(f.state.newBelow, false);
  f.message({ role: 'tool', content: '工具进度' });
  f.message({ silent: true, content: '内部消息' });
  f.message({ content: '隐藏原文', displayContent: '' });
  f.actions.stream({ kind: 'progress', value: { panelId: 'chat', id: 'assistant-live', responses: [], sequence: 1 } });
  assert.equal(f.state.newBelow, false);
  assert.equal(f.state.scrolls, 0);
  f.message({ id: 'image-reply', images: ['new.png'] });
  assert.equal(f.state.newBelow, true);
  assert.equal(f.viewport.top, 300);
});

test('键盘回到最新把焦点交给会话区，手动回到最新也清掉提示', () => {
  const f = fixture();
  f.move(300);
  f.message({ content: '新的回复来了' });
  const button = f.actions.render();
  assert.equal(button.type, 'button');
  assert.equal(button.props.type, 'button');
  button.props.onClick({ detail: 0 });
  f.flush();
  assert.equal(f.state.away, false);
  assert.equal(f.state.newBelow, false);
  assert.deepEqual(f.state.focus, [true]);
  assert.equal(f.viewport.top, 750);

  f.move(350);
  f.delta('下一轮', 1);
  assert.equal(f.state.newBelow, true);
  f.move(750);
  assert.equal(f.state.away, false);
  assert.equal(f.state.newBelow, false);
});
