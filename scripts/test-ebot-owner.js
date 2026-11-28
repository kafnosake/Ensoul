#!/usr/bin/env node
/*
 * Ebot 为排班任务使用独立的后台面板。可见 Ebot 面板也使用 kind=ebot，
 * 因此按 kind 选择执行面板会让普通会话占用排班面板的运行状态。
 *
 *   1. 已经有 `state.owner` 而且那块面板还在 → 就用它，**不再新建**；
 *   2. `state.owner` 指的那块没了 → 新建一块**标题带「后台」**的，并把 id 记进账；
 *   3. 用户那块 kind=ebot 的面板在 `panels()` 里 → **绝不被当成后台线**。
 *
 * 跑法：node scripts/test-ebot-owner.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  installPluginGlobals,
  pluginApiStub,
} = require('./plugin-test-shim');

installPluginGlobals();

const plugin = require('../plugins/ebot/index.js');

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log(`  ok  ${name}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ebot-owner-'));
process.once('exit', () => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
});

/**
 * 测试始终提供一块可见 Ebot 面板，并按用例提供持久化后台面板。
 */
function makeApi({ ownerExists = false } = {}) {
  const saved = [];
  let created = null;
  const panels = [{ id: 'panel-user-ebot', kind: 'ebot', title: 'Ebot', tools: [] }];
  if (ownerExists) panels.push({ id: 'panel-owner', kind: 'ebot', title: 'Ebot · 后台', tools: [] });

  const api = pluginApiStub({
    workspace: TMP,
    dataRoot: TMP,
    panels: () => panels.slice(),
    state: {
      load: () => ({ jobs: [], feed: [], chat: [], today: { date: '', n: 0 }, owner: ownerExists ? 'panel-owner' : '' }),
      save: (value) => { saved.push(JSON.parse(JSON.stringify(value))); return true; },
    },
    createPanel: (partial) => {
      created = { id: 'panel-created', ...(partial || {}) };
      panels.push(created);
      return created;
    },
    /*
     * 送进模型那一步：这里只为触发 `ensureOwner()`，正文内容无关紧要。
     * **给它一个较真的假实现**（真宿主也是这么回的）：ok + content。
     */
    send: async () => ({ ok: true, content: 'ok' }),
    isRunning: () => false,
    param: (key, fallback) => (key === 'model' ? '' : fallback),
    setModel: () => {},
    log: () => {},
  });
  return { api, saved, panels, created: () => created };
}

/** 往命令文件里塞一条 chat：300ms 那条泵会读到它，进而走到 ensureOwner() */
function queueChat(api, text) {
  const cmdPath = api.dataPath('.ensoul/state/ebot.cmd.json');
  fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
  fs.writeFileSync(cmdPath, JSON.stringify({
    cmds: [{ seq: 1, panelId: 'panel-user-ebot', cmd: 'chat', text }],
  }), 'utf8');
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log('ebot 后台线归属：');

  /* ── 1. 账上已经记着后台线，那块还在 → 就用它，一个面板都不新建 ── */
  {
    const { api, saved, created } = makeApi({ ownerExists: true });
    plugin.setup(api);
    queueChat(api, '在吗');
    await wait(700);
    check('已有 owner 时不再新建面板', created() === null, created() && created().id);
    /*
     * 老面板是上一版建的，tools 是旧清单（这里给空）—— ensureOwner 该把它推到新白名单。
     */
    check('旧面板的 tools 被同步成新白名单', api.patched.length >= 1, `patched=${api.patched.length}`);
    check('后台可查公开网页和本地做法',
      api.patched.some((x) => ['recipe_search', 'web_search', 'web_fetch'].every(name => x.patch?.tools?.includes(name))),
      JSON.stringify(api.patched.map((x) => x.patch?.tools)));
    plugin.dispose();
    /* 送进模型那一侧要能拿到那块 id：state.owner 一直是 panel-owner */
    const last = saved[saved.length - 1];
    check('owner 原样留在账上', last && last.owner === 'panel-owner', last && last.owner);
  }

  /* ── 2. 账上没记、panels 里只有用户那块 → 新建**专用的后备台线**并记账 ── */
  {
    const { api, saved, panels, created } = makeApi({ ownerExists: false });
    plugin.setup(api);
    queueChat(api, '在吗');
    await wait(700);
    const made = created();
    check('没 owner 时真新建了一块', !!made, made ? made.id : 'null');
    if (made) {
      check('新建的那块是 hidden（不占布局）', made.hidden === true, String(made.hidden));
      check('新建的那块是 longFlow（不进历史）', made.longFlow === true, String(made.longFlow));
      check('新建后台启用宿主工具白名单', made.noWorkspacePrompt === true, String(made.noWorkspacePrompt));
      check('标题带「后台」，跟用户那块分得开', /后台/.test(String(made.title || '')), String(made.title));
      check(
        '工具表只为「掌全局」那几个（没有生图 / 写文件）',
        Array.isArray(made.tools) && !made.tools.includes('comfyui_run') && !made.tools.includes('write_file'),
        Array.isArray(made.tools) ? made.tools.join(',') : 'no tools',
      );
    }
    const last = saved[saved.length - 1];
    check('新建的那块 id 落进账里（下次不用再建）', last && last.owner === 'panel-created', last && last.owner);
    check('用户那块没被当成后台线', panels.every((p) => p.id !== 'panel-user-ebot' || p !== made), '');
    plugin.dispose();
  }

  /* ── 3. 一遍之后再来一遍：账上有了，就不该第二次新建 ── */
  {
    const { api, saved, created } = makeApi({ ownerExists: false });
    plugin.setup(api);
    queueChat(api, '在吗');
    await wait(700);
    const first = created();
    /* 再来一条：账上已经记了 owner，这一拍不该再建 */
    queueChat(api, '还在吗');
    await wait(700);
    const last = saved[saved.length - 1];
    check('第二次不再新建面板', created() === first, created() && created().id);
    check('owner 一直是同一个', last && last.owner === (first && first.id), last && last.owner);
    plugin.dispose();
  }

  console.log(failures ? `\nFAIL（${failures} 项）` : '\nPASS（全部通过）');
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
  console.error('跑挂了：', e);
  process.exitCode = 1;
});
