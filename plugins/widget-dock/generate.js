'use strict';
const { parse, preset, starter } = require('./protocol');
const { randomUUID } = require('crypto');
const SYSTEM = t('你只负责桌面组件配置，不写源码，不调用工具，不设计 CSS。只输出 JSON，无说明和 Markdown。协议：{"protocol":"ensoul.desktop-ui.v1","root":{"component":"calendar","props":{"weekStartsOn":1}}}。组件目录：calendar props={title?:string,weekStartsOn?:0|1,showWeekNumbers?:boolean}；clock props={title?:string,hour12?:boolean,seconds?:boolean}；note props={title?:string,text?:string}；text props={text:string}；column props={} children=[1到6个组件]。不允许颜色、样式、尺寸、HTML、脚本、外部资源。调整时保留未提及的当前配置。不支持的需求只输出 {"unsupported":"简短原因"}。');
module.exports = function install(api, setComposer) {
  const pending = new Map();
  const message = (role, content) => ({ id: randomUUID(), role, content, createdAt: Date.now() });
  return {
    isPending(pid) { return pending.has(pid); },
    cancel(pid) { const controller = pending.get(pid); if (!controller) return false; controller.abort(new Error('已停止配置，已经显示的组件保留')); return true; },
    async run(pid, prompt, creating) {
      const original = api.panels().find(panel => panel.id === pid);
      if (!original?.widget?.card) throw new Error('桌面组件已不存在');
      const state = api.state.load({}) || {};
      if (pending.has(pid) || api.isRunning(pid)) throw new Error('组件正在更新');
      if (creating && state.drafts?.[pid]?.submitted) throw new Error('已经生成，请通过编辑修改');
      const ready = preset(prompt);
      const pick = String(state.defaultModel || api.modelPick(pid) || '');
      const controller = new AbortController();
      pending.set(pid, controller);
      let beforeKind = original.kind;
      let beforeText = original.spec.text;
      let base = null;
      try {
        setComposer(pid, false);
        const closedState = api.state.load({}) || {};
        api.state.save({ ...closedState, drafts: { ...closedState.drafts, [pid]: { ...closedState.drafts?.[pid], submitted: true } } });
        const request = message('user', prompt);
        api.patchPanel(pid, { chat: [...original.chat, request] });
        let current = null;
        if (beforeKind === 'desktop-ui') { try { current = parse(beforeText); } catch { /* 允许修复配置。 */ } }
        let document = ready;
        base = !ready && beforeKind === 'chat' ? starter(prompt) : null;
        if (base) {
          beforeKind = 'desktop-ui';
          beforeText = JSON.stringify(base);
          current = base;
          const placed = api.patchPanel(pid, {
            kind: beforeKind,
            spec: { ...original.spec, text: beforeText, actions: [], fields: [], systemPrompt: t('这是 ensoul.desktop-ui.v1 声明式桌面组件。用 desktop_ui 工具更新 JSON 配置；不要写源码、CSS、构建或重启。') },
            chat: [...original.chat, message('assistant', '标准组件已放置，正在配置定制项。')],
          });
          if (!placed) throw new Error('组件已关闭，未能放置标准组件');
        }
        if (!document) {
          if (!pick || !api.models().some(provider => (provider.models || []).some(model => `${provider.key}::${model.id}` === pick))) throw new Error('请在桌面组件设置中选择可用的生成模型');
          if (!api.setModel(pid, pick)) throw new Error('无法设置生成模型');
          const raw = await api.askModel(pid, { system: SYSTEM, user: JSON.stringify({ current, request: prompt }), pick, maxTokens: 700, signal: controller.signal });
          const answer = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
          if (answer.unsupported) throw new Error(String(answer.unsupported).slice(0, 200));
          document = parse(answer);
        }
        if (controller.signal.aborted) throw controller.signal.reason;
        const panel = api.panels().find(item => item.id === pid);
        if (!panel?.widget || panel.kind !== beforeKind || panel.spec.text !== beforeText || panel.chat.filter(item => item.role === 'user').at(-1)?.id !== request.id || api.isRunning(pid)) throw new Error('组件在生成期间已被修改或收回，本次结果未覆盖现有内容');
        const text = JSON.stringify(document);
        const patched = api.patchPanel(pid, {
          kind: 'desktop-ui',
          spec: { ...panel.spec, text, actions: [], fields: [], systemPrompt: t('这是 ensoul.desktop-ui.v1 声明式桌面组件。用 desktop_ui 工具更新 JSON 配置；不要写源码、CSS、构建或重启。桌面只显示功能内容，样式、缩放和交互由目录实现。') },
          chat: [...panel.chat, message('assistant', `组件配置已更新：\n${text}`)],
        });
        if (!patched) throw new Error('组件已关闭，配置未保存');
        return '组件已更新';
      } catch (error) {
        const failure = controller.signal.aborted ? controller.signal.reason : error;
        const panel = api.panels().find(item => item.id === pid);
        if (panel && !controller.signal.aborted) api.patchPanel(pid, { chat: [...panel.chat, message('assistant', `${base ? '标准组件保留，定制项未完成' : '配置未更新'}：${String(failure?.message || failure)}`)] });
        throw failure;
      } finally { pending.delete(pid); }
    },
    dispose() { for (const controller of pending.values()) controller.abort(new Error('插件已重新加载，本次生成已取消')); pending.clear(); },
  };
};
