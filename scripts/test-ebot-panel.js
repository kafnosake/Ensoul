const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const renderer = path.resolve(__dirname, '../src/renderer');
function compile(relative) {
  const filename = path.join(renderer, relative);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
    fileName: filename,
  });
  return { filename, outputText };
}
const railSource = compile('shell/RightRail.tsx');
const pollSource = compile('core/visible-poll.ts');
const workspace = 'D:/isolated-ebot-fixture';

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node?.props) return [];
  return [node, ...elements(node.children)];
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node?.props) return textOf(node.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

function fixture(initialState = {}) {
  const hooks = [];
  let cursor;
  let effects;
  let dirty;
  let tree;
  let commands = [];
  let state = initialState;
  let revision = 1;
  let actionError = '';
  const timers = new Set();
  const browser = {
    AbortController,
    document: { body: {}, addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval: fn => (timers.add(fn), fn),
    clearInterval: fn => timers.delete(fn),
    setTimeout: () => 1,
    clearTimeout() {},
  };
  const visiblePoll = {};
  vm.runInNewContext(pollSource.outputText, { exports: visiblePoll, ...browser }, { filename: pollSource.filename });
  const useEffect = (effect, deps) => {
    const hook = hooks[cursor++] ??= {};
    if (!hook.deps || deps.some((dep, i) => !Object.is(dep, hook.deps[i]))) {
      effects.push(() => {
        hook.cleanup?.();
        Object.assign(hook, { deps, cleanup: effect() });
      });
    }
  };
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const index = cursor++;
      const hook = hooks[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [hook.value, update => {
        const value = typeof update === 'function' ? update(hook.value) : update;
        if (!Object.is(value, hook.value)) {
          hook.value = value;
          dirty = true;
        }
      }];
    },
    useRef(value) { return hooks[cursor++] ??= { current: value }; },
    useMemo(factory, deps) {
      const hook = hooks[cursor++] ??= {};
      if (!hook.deps || deps.some((dep, i) => !Object.is(dep, hook.deps[i]))) {
        Object.assign(hook, { deps, value: factory() });
      }
      return hook.value;
    },
    useEffect,
    useLayoutEffect: useEffect,
    useId() { return 'fixture-' + cursor++; },
  };
  const api = {
    providers: { catalog: async () => [] },
    ext: {
      mountedSection: async (plugin, section, query) => {
        assert.deepEqual([plugin, section], ['ebot', 'controls']);
        const note = String(revision);
        return { note, rows: query === `rail:${note}` ? [] : [{ value: JSON.stringify(state) }] };
      },
      sectionAction: async (plugin, section, action, raw) => {
        assert.deepEqual([plugin, section, action], ['ebot', 'controls', 'command']);
        commands.push(JSON.parse(raw));
        if (actionError) return { ok: false, error: actionError, view: null };
        return { ok: true, view: null };
      },
    },
  };
  const imports = {
    react,
    'react-dom': { createPortal: node => node },
    '../core/api': { api },
    '../core/i18n': { t: (message, values = {}) => message.replace(/\{(\w+)\}/g, (_, name) => values[name]) },
    '../core/visible-poll': visiblePoll,
    '../panel/panelAvatarUrl': { panelAvatarUrl: () => '' },
    '../ui/markdown': { renderMarkdown: () => [] },
    './RightRail.css': {},
  };
  const exports = {};
  vm.runInNewContext(railSource.outputText, {
    exports,
    require(name) {
      assert(Object.hasOwn(imports, name), 'unexpected import ' + name);
      return imports[name];
    },
    ...browser,
  }, { filename: railSource.filename });
  function render() {
    let passes = 0;
    do {
      assert(++passes <= 12, 'render settled');
      dirty = false;
      cursor = 0;
      effects = [];
      const rail = exports.RightRail({ ws: { workspace }, onHide() {} });
      tree = typeof rail.type === 'function' ? rail.type(rail.props) : rail;
      for (const effect of effects) effect();
    } while (dirty);
  }
  async function update() {
    for (let pass = 0; pass < 3; pass++) {
      await new Promise(resolve => setImmediate(resolve));
      if (dirty) render();
    }
  }
  render();

  return {
    update,
    async replaceState(next) {
      state = next;
      revision++;
      for (const timer of [...timers]) timer();
      await update();
    },
    find: predicate => elements(tree).find(predicate),
    all: predicate => elements(tree).filter(predicate),
    get text() { return textOf(tree); },
    get commands() { return commands; },
    rejectActions(error) { actionError = error; },
    click(node) {
      assert.equal(typeof node?.props.onClick, 'function');
      node.props.onClick({ currentTarget: {}, stopPropagation() {} });
      render();
    },
    change(node, value) {
      assert.equal(typeof node?.props.onChange, 'function');
      node.props.onChange({ target: { value }, currentTarget: { value } });
      render();
    },
  };
}

const byText = (value, type = 'button') => node => node.type === type && textOf(node) === value;
const byClass = name => node => String(node.props.className || '').split(' ').includes(name);
const taskRow = title => node => byClass('ebdot-row')(node) && textOf(node).includes(title);
const job = (fields = {}) => ({ id: 'job-a', title: '例行备份', kind: 'run', prompt: '备份文件', every: 60, ...fields });

test('新建按钮打开可以保存的表单，只有有效内容才写一条 add 命令', async () => {
  const view = fixture();
  await view.update();
  view.click(view.find(byClass('ebchat-add')));
  assert.match(view.text, /新建一件定时任务/);
  assert.equal(view.find(byText('暂停')), undefined);
  assert.equal(view.find(byText('删掉这件')), undefined);
  view.click(view.find(byText('保存')));
  await view.update();
  assert.match(view.text, /请填写任务内容/);
  assert.equal(view.commands.length, 0);
  view.change(view.find(byClass('ebtask-prompt')), '整理导出文件');
  view.click(view.find(byText('保存')));
  await view.update();
  assert.equal(view.commands.length, 1);
  assert.equal(view.commands[0].cmd, 'add');
  assert.equal(view.commands[0].prompt, '整理导出文件');
  assert.equal(view.find(byClass('ebtask-card')), undefined);
});

test('编辑名称保留自定义执行间隔和已设置的结束次数', async () => {
  const view = fixture({ jobs: [job({ every: 25, maxRuns: 7 })] });
  await view.update();
  view.click(view.find(taskRow('例行备份')));
  assert(view.find(node => node.props.value === '25')?.props.options.some(option => option.label === '25 分钟'));
  assert(view.find(node => node.type === 'input' && node.props.value === '7'));
  view.change(view.find(node => node.type === 'input' && node.props.value === '例行备份'), '归档');
  view.click(view.find(byText('保存')));
  await view.update();
  assert.equal(view.commands.length, 1);
  assert.equal(view.commands[0].cmd, 'patch');
  assert.equal(view.commands[0].id, 'job-a');
  assert.equal(view.commands[0].patch.every, 25);
  assert.equal(view.commands[0].patch.maxRuns, 7);
});

test('编辑保留精确到分的日程和已有的截止时间，拒绝会自动进位的日期', async () => {
  const until = new Date(2030, 5, 8, 18, 27, 49, 321).getTime();
  const view = fixture({ jobs: [job({ every: 0, dailyAt: '09:35', until })] });
  await view.update();
  view.click(view.find(taskRow('例行备份')));
  assert(view.find(node => node.props.value === '09:35')?.props.options.some(option => option.label === '09:35'));
  const untilInput = view.find(node => node.type === 'input' && String(node.props.value).startsWith('2030-06-08'));
  assert(untilInput);
  view.change(untilInput, '2030-02-30 18:27');
  view.click(view.find(byText('保存')));
  await view.update();
  assert.match(view.text, /请输入有效的结束时间/);
  assert.equal(view.commands.length, 0);
  view.change(view.find(node => node.type === 'input' && node.props.value === '2030-02-30 18:27'), untilInput.props.value);
  view.click(view.find(byText('保存')));
  await view.update();
  assert.equal(view.commands[0].patch.dailyAt, '09:35');
  assert.equal(view.commands[0].patch.until, until);
});

test('在途校验优先于暂停状态，手动排队和已结束任务分别显示正确状态', async () => {
  const view = fixture({
    paused: true,
    jobs: [
      job({ id: 'failed', title: '归档报表', runs: 1, lastOk: false }),
      job({ id: 'queued', title: '扫描日志', runNowAt: Date.now() }),
      job({ id: 'verifying', title: '核对备份', status: 'paused' }),
    ],
    inFlight: [{ jobId: 'verifying', title: '核对备份', phase: 'verify', since: Date.now() }],
  });
  await view.update();
  assert.match(textOf(view.find(taskRow('核对备份'))), /正在校验/);
  assert.match(textOf(view.find(taskRow('扫描日志'))), /已排队.*调度已暂停/);
  assert.match(textOf(view.find(taskRow('归档报表'))), /执行失败/);
  assert.equal(view.find(byClass('is-typing')), undefined);
});

test('任务行支持键盘，任务卡有标题，立即运行通过同一个操作接口', async () => {
  const view = fixture({ jobs: [job()] });
  await view.update();
  const row = view.find(taskRow('例行备份'));
  assert.equal(row.type, 'button');
  view.click(row);
  const dialog = view.find(node => node.type === 'dialog');
  assert(dialog?.props['aria-labelledby']);
  assert(view.find(node => node.props.id === dialog.props['aria-labelledby']));
  view.click(view.find(byText('立即运行')));
  await view.update();
  assert.deepEqual(view.commands, [{ cmd: 'runNow', id: 'job-a', expectedWorkspace: workspace }]);
});

test('删掉任务须明确确认，后台拒绝时保留编辑窗口和任务', async () => {
  const view = fixture({ jobs: [job()] });
  await view.update();
  view.click(view.find(taskRow('例行备份')));
  view.click(view.find(byText('删掉这件')));
  await view.update();
  assert.equal(view.commands.length, 0);
  view.rejectActions('状态无法写入');
  view.click(view.find(byText('确认删除')));
  await view.update();
  assert.deepEqual(view.commands, [{ cmd: 'remove', id: 'job-a', expectedWorkspace: workspace }]);
  assert(view.find(byClass('ebtask-card')));
  assert.match(view.text, /状态无法写入/);
  assert(view.find(taskRow('例行备份')));
});

test('发送失败保留输入内容，输入法确认键不发送', async () => {
  const view = fixture();
  await view.update();
  view.change(view.find(byClass('ebchat-input')), '备份已修改的文档');
  const input = view.find(byClass('ebchat-input'));
  input.props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault() { assert.fail('IME event consumed'); } });
  assert.equal(view.commands.length, 0);
  view.rejectActions('插件暂不可用');
  view.click(view.find(byText('发送')));
  await view.update();
  assert.equal(view.find(byClass('ebchat-input')).props.value, '备份已修改的文档');
  assert.match(view.text, /发送失败：插件暂不可用/);
  assert.equal(view.find(byClass('is-typing')), undefined);
});

test('聊天历史达到上限时，新的最终回复仍能清除回话状态', async () => {
  const line = (id, role = 'bot') => ({ id, role, text: id, at: Date.now() });
  const view = fixture({ chat: [line('old')] });
  await view.update();
  view.change(view.find(byClass('ebchat-input')), '一句新消息');
  view.click(view.find(byText('发送')));
  await view.update();
  assert(view.find(byClass('is-typing')));
  await view.replaceState({ chat: [line('latest')] });
  assert.equal(view.find(byClass('is-typing')), undefined);
});

test('删除近期活动仅提交该行对应的回执 ID', async () => {
  const view = fixture({ feed: [
    { id: 'older', jobId: 'old-job', kind: 'done', at: 3, text: '「日报」做完了' },
    { id: 'newer', jobId: 'new-job', kind: 'fail', at: 5, text: '「日报」没成' },
    { id: 'reminder', jobId: 'old-job', kind: 'remind', at: 4, text: '「日报」提醒内容' },
  ] });
  await view.update();
  view.click(view.find(taskRow('日报')));
  view.click(view.find(byText('删掉这条')));
  await view.update();
  assert.equal(view.commands.length, 0);
  view.click(view.find(byText('确认删除')));
  await view.update();
  assert.deepEqual(view.commands, [{ cmd: 'feedRemove', ids: ['older', 'newer'], expectedWorkspace: workspace }]);
});
