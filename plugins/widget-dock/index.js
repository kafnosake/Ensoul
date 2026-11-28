/**
 * 桌面挂件台 —— 把**任意一块面板**挂到桌面上当挂件窗口。
 *
 * 它做的是一件核心里刚开出来的事：面板可以不只"浮在宿主窗口里"，而是
 * **自己成为一扇系统窗口** —— 无窗口壳、可透明、常驻置顶，主窗口最小化也还在。
 *
 * 两种"浮"的分水岭（这个插件把这条线摆到明面上）：
 *   · 浮成便签（panel 声明 floatBare）—— 浮在**宿主窗口里**，宿主最小化就没了，出不了 ensoul 的窗
 *   · 挂到桌面（本插件的 widget_dock）—— 自己就是一扇窗，压得到所有程序上面
 *
 * 为什么由插件做而不是核心直接加个菜单：挂在桌面上的是哪块面板、摆哪儿、要不要透明，
 * 是**用法**不是机制。核心只提供"面板能成为一扇窗"这件事，谁来用、怎么用由插件说。
 *
 * 状态不落自己的文件 —— 挂件的位置就在 workspace.json 的 panels[].widget 里，
 * 那是核心的账本。这个插件只是一双手，没有自己的记忆，也就不会和核心对不上。
 */

/** 面板名（标题里的一段）或 id → 面板 id；都没给就是自己那块 */
function resolvePanel(api, args, ctx) {
  const want = String((args && args.panel) || '').trim();
  if (!want) return (ctx && ctx.panelId) || '';
  let list = [];
  try {
    list = api.panels() || [];
  } catch {
    return '';
  }
  const exact = list.find((p) => p.id === want);
  if (exact) return exact.id;
  const byTitle = list.find((p) => String(p.title || '').includes(want));
  // 名字对上好几块就报名字，让调用方说清 —— 猜一块会挂错东西，比报错难查得多
  const hits = list.filter((p) => String(p.title || '').includes(want));
  if (hits.length > 1) return { ambiguous: hits.map((p) => p.title) };
  return byTitle ? byTitle.id : '';
}

const clamp = (v, min, max, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
};

let disposeDesktop = null;

module.exports = {
  dispose() { if (disposeDesktop) disposeDesktop(); disposeDesktop = null; },
  name: 'widget-dock',
  panel: { kind: 'desktop-ui', label: '桌面组件', title: '桌面组件', floatBare: true, body: 'messages', text: '{"protocol":"ensoul.desktop-ui.v1","root":{"component":"calendar","props":{"weekStartsOn":1}}}' },
  description: t('把任意面板挂到桌面上当挂件窗口：无壳、可透明、常驻置顶，主窗口关了它还在。'),
  setup(api) {
    // 旧实例已由宿主 dispose；辅助模块也随本次重挂更新。
    for (const helper of ['./desk-host', './lifecycle', './drag', './protocol', './generate', './material']) delete require.cache[require.resolve(helper)];
    api.addTool(
      {
        name: 'widget_dock',
        kits: ['ui'],
        description:
          t('把一块面板挂到桌面上，或收回。挂件窗口**没有窗口壳、能透明、常驻置顶** —— 压在所有程序上面，主窗口最小化也不消失，所以能当桌宠 / 桌面时钟 / 状态灯。')
          + t('跟"浮成便签"不同：那个浮在 ensoul 窗口里面，这个自己就是一扇系统窗口。')
          + t('action 不给就是挂上去；list 看现在挂了哪些；off 收回停靠树。'),
        parameters: {
          type: 'object',
          properties: {
            panel: { type: 'string', description: t('哪块面板（标题里的一段或面板 id）；不填就是自己这块') },
            action: {
              type: 'string',
              enum: ['on', 'off', 'move', 'list'],
              description: t('on = 挂到桌面（缺省）；off = 收回停靠树；move = 挪位置/改大小；list = 看现在挂了哪些'),
            },
            x: { type: 'number', description: t('窗口左边（屏幕像素）；不填落右下角') },
            y: { type: 'number', description: t('窗口上边（屏幕像素）；不填落右下角') },
            width: { type: 'number', description: t('窗口宽（像素，缺省 320）') },
            height: { type: 'number', description: t('窗口高（像素，缺省 240）') },
            transparent: { type: 'boolean', description: t('背景透明 —— 形象有轮廓的挂件（桌宠那类）才开') },
            on_top: { type: 'boolean', description: t('常驻置顶；沉入桌面层时自动关闭') },
             desk: { type: 'boolean', description: t('沉入 Windows 桌面层；切到其他程序后会被盖住，不挡事') },
              card: { type: 'boolean', description: t('统一黑色半透明桌面卡面；底层窗口自动透明') },
          },
        },
        // 它能改"面板摆在哪"，跟改文件不是一回事，但同属"动界面"这一档
        level: 'write',
      },
      async (args, ctx) => {
        const action = String((args && args.action) || 'on').toLowerCase();

        if (action === 'list') {
          const list = api.widgetPanels() || [];
          if (!list.length) return t('现在桌面上没有挂件。');
          const rows = list.map((w) => {
            const p = (api.panels() || []).find((x) => x.id === w.panelId);
            const b = w.box;
            return `· ${p ? p.title : w.panelId} —— ${b.x},${b.y} ${b.width}×${b.height}${b.transparent ? ' 透明' : b.card ? ' 卡面' : ''}${deskHas(w.panelId) ? '（沉在桌面层）' : b.onTop === false ? '（不置顶）' : ''}`;
          });
          return `桌面上有 ${list.length} 个挂件：\n${rows.join('\n')}`;
        }

        const hit = resolvePanel(api, args, ctx);
        if (hit && hit.ambiguous) {
          return `有 ${hit.ambiguous.length} 块面板都叫这个名字（${hit.ambiguous.join('、')}），说清是哪一块，或者直接用面板 id。`;
        }
        const pid = String(hit || '');
        if (!pid) return t('找不到这块面板。给 panel 说清是哪一个（标题里的一段或面板 id）。');

        if (action === 'off') {
          if (!api.unwidgetPanel(pid)) return t('这块面板本来就不在桌面上。');
          return `已把「${titleOf(api, pid)}」收回停靠树。`;
        }

        if (action === 'move') {
          const patch = {};
          if (args.x !== undefined) patch.x = clamp(args.x, -10000, 10000, 0);
          if (args.y !== undefined) patch.y = clamp(args.y, -10000, 10000, 0);
          if (args.width !== undefined) patch.width = clamp(args.width, 80, 4000, 320);
          if (args.height !== undefined) patch.height = clamp(args.height, 60, 4000, 240);
          if (args.on_top !== undefined) patch.onTop = args.on_top !== false;
          if (!api.moveWidgetPanel(pid, patch)) return t('这块面板不在桌面上，没法挪 —— 先 widget_dock 挂上去。');
          const at = (api.widgetPanels() || []).find((w) => w.panelId === pid);
          return at ? `「${titleOf(api, pid)}」现在在 ${at.box.x},${at.box.y}，${at.box.width}×${at.box.height}。` : t('已挪好。');
        }

        // on：位置不填就落右下角（挂件默认是"贴在屏幕边上看着"的东西）
        const wa = screenSize(api);
        const width = clamp(args.width, 80, wa.width, 320);
        const height = clamp(args.height, 60, wa.height, 240);
        const x = args.x !== undefined ? clamp(args.x, -10000, 10000, 0) : Math.max(0, wa.width - width - 32);
        const desk = args.desk === true;
         const y = args.y !== undefined ? clamp(args.y, -10000, 10000, 0) : Math.max(0, wa.height - height - 80);
        const ok = api.floatWidget(pid, {
          x, y, width, height,
          transparent: desk || args.transparent === true,
          card: desk || args.card === true,
          onTop: desk ? false : args.on_top !== false,
        });
        if (!ok) return t('挂不上去 —— 这块面板可能已经被并回布局了。');
        deskRemember(pid, desk);
        if (desk) {
          const mounted = await mountWidget(pid);
          if (!mounted.ok) {
            deskRemember(pid, false);
            api.unwidgetPanel(pid);
            return t('桌面挂载失败：') + mounted.error;
          }
          return `已把「${titleOf(api, pid)}」放在桌面层：${x},${y} ${width}×${height}。`;
        }
        return (
          `已把「${titleOf(api, pid)}」挂到桌面：${x},${y} ${width}×${height}`
          + `${args.transparent === true ? '（背景透明）' : ''}，常驻置顶。`
          + '\n它现在是一扇独立窗口 —— 主窗口最小化也还在，会一直压在其他程序上面。'
          + '\n（收回用 widget_dock action=off；这个插件的输入框里能改 x/y/大小/透明。）'
        );
      },
    );

    /* ══════════════════════════════════════════════════════════════════
     * 桌面手势 —— 组件沉进桌面层，双击 / 框选就地生成
     *
     * 上一版铺了一层透明膜盖住桌面来收手势。那层膜是**我们的窗口**，落在它
     * 上面的鼠标事件 Explorer 再也收不到 —— 图标双击、右键菜单、拖拽全瘫，
     * 而唯一能关它的开关就在这个软件里面，用户等于被锁死。已经拆掉。
     *
     * 现在走**监听**：WH_MOUSE_LL 只在事件流上旁听，回调从不拦截，桌面该怎么
     * 用还怎么用。配 WindowFromPoint 判"这一下落在桌面上没有"，是才认。
     *
     * 挂载本身在 desk-host.js（SetParent + WS_CHILD 那套），这里只管接线。
     * ══════════════════════════════════════════════════════════════════ */

    function deskMod() {
      return require('./desk-host');
    }

    /** 这台机器能不能做桌面层（不是 Windows、或 koffi 没装好 → 做不了） */
    function deskOk() {
      try {
        return deskMod().available();
      } catch {
        return false;
      }
    }

    /**
     * **沉进桌面层的是哪几块面板** —— 这本账归插件自己。
     *
     * 以前这个选择记在核心的 panel.widget.desk 上，于是核心得认得"桌面层"这回事。
     * 现在核心只管"面板能成为一扇系统窗口"，沉不沉进桌面层是**这一只手**的用法，
     * 账就记在自己的状态文件里（.ensoul/state/widget-dock.json）。
     */
    function deskLedger() {
      try {
        const st = api.state.load({}) || {};
        return Array.isArray(st.deskPanels) ? st.deskPanels.map(String) : [];
      } catch {
        return [];
      }
    }

    function deskHas(pid) {
      return deskLedger().includes(String(pid));
    }

    function deskRemember(pid, on) {
      try {
        const st = api.state.load({}) || {};
        const list = new Set(Array.isArray(st.deskPanels) ? st.deskPanels.map(String) : []);
        if (on) list.add(String(pid));
        else list.delete(String(pid));
        api.state.save(Object.assign({}, st, { deskPanels: [...list] }));
      } catch {
        /* 记不下去不拦这次动作 */
      }
    }

    /** 手势开关开着没有 —— 存插件自己的状态文件，跟挂件位置那个账本分开 */
    function gestureWanted() {
      try {
        const st = api.state.load({}) || {};
        return st.gesture === true;
      } catch {
        return false;
      }
    }

    function rememberGesture(on) {
      try {
        const st = api.state.load({}) || {};
        api.state.save(Object.assign({}, st, { gesture: !!on }));
      } catch {
        /* 存不下去也别拦着这次开关 —— 下一次再看它自己会掉回默认 */
      }
    }

    /**
     * 找出现在**真开着**的挂件窗口。
     *
     * 插件跟核心跑在同一个进程里，所以直接问窗口层要 —— 核心不用为此开任何口子。
     * 认法：挂件窗口加载时带着 `mode=widget` 这个查询串（见 windows.openWidget），
     * 顺着它把 panelId 也读回来。
     */
    function widgetWindows() {
      const out = [];
      try {
        const { BrowserWindow } = require('electron');
        for (const w of BrowserWindow.getAllWindows()) {
          if (w.isDestroyed()) continue;
          let q = '';
          try {
            q = String(w.webContents.getURL() || '').split('?')[1] || '';
          } catch {
            continue;
          }
          if (!/(^|&)mode=widget(&|$)/.test(q) || /(^|&)edit=1(&|$)/.test(q)) continue;
          const m = /(^|&)panel=([^&]*)/.exec(q);
          out.push({ win: w, panelId: m ? decodeURIComponent(m[2]) : '' });
        }
      } catch {
        /* 窗口层还没起来 */
      }
      return out;
    }

    function setComposer(pid, open) {
      const window = widgetWindows().find(item => item.panelId === pid)?.win;
      const widget = (api.widgetPanels() || []).find(item => item.panelId === pid && item.box.card);
      if (!window || !widget) throw new Error(t('找不到桌面组件窗口'));
      const state = api.state.load({}) || {};
      const draft = state.drafts?.[pid] || {};
      const expanded = draft.inputOpen ?? Boolean(draft.componentHeight && !draft.submitted);
      if (expanded === open) return;
      const current = window.getBounds();
      const componentHeight = open ? current.height : (draft.componentHeight || Math.max(40, current.height - 64));
      const height = componentHeight + (open ? 64 : 0);
      window.setBounds({ height });
      api.moveWidgetPanel(pid, { height });
      api.state.save({ ...state, drafts: { ...state.drafts, [pid]: { ...draft, componentHeight, inputOpen: open } } });
    }

    const generator = require('./generate')(api, setComposer);
    api.addTool({
      name: 'desktop_ui', kits: ['ui'], level: 'write',
      description: '用 ensoul.desktop-ui.v1 JSON 更新桌面组件；只支持目录中的日历、时钟、便签、文字、column。不写源码或 CSS，不需要构建。',
      parameters: { type: 'object', properties: { configuration: { type: 'object', properties: { protocol: { type: 'string', enum: ['ensoul.desktop-ui.v1'] }, root: { type: 'object' } }, required: ['protocol', 'root'] } }, required: ['configuration'] },
    }, (args, ctx) => {
      const panel = api.panels().find(item => item.id === ctx.panelId);
      if (!panel) throw new Error('面板已不存在');
      const document = require('./protocol').parse(args.configuration);
      /*
       * **只写点名的几格**，别拿手里这份快照整份盖上去（建议 20261126-0141）。
       *
       * 从前这里传的是 `{ ...panel.spec, text, actions: [], fields: [] }`：
       * `panel` 是主进程内存里那个活对象，所以"此刻多半是真源"——但那是一个隐式前提，
       * 而且 `text` 本身就是整份配置，只要有任何一处"读完 → 拼 → 写"之间插进来的改动
       * （另一个窗口、另一个工具），整份回写就把它盖掉。
       * 现在交给主进程现取现合并（见 shared/desktop-note 的 mergeSpec），这里只说改哪几格。
       */
      const payload = { text: JSON.stringify(document), actions: [], fields: [] };
      const saved = typeof api.replaceDesktopSpec === 'function'
        ? api.replaceDesktopSpec(panel.id, payload)
        : api.patchPanel(panel.id, { kind: 'desktop-ui', spec: payload });
      if (!saved) throw new Error('配置未保存');
      return '组件配置已更新';
    });

    /**
     * 把一扇挂件窗口挂进桌面层。等窗口建出来再挂 —— 面板刚变挂件那一刻，
     * 窗口是下一跳才出现的（store 先记、windows.sync 后建）。
     */
    async function mountWidget(pid) {
      try {
        const result = await mountWidgetImpl(pid);
        if (!result.ok && !result.already) api.log(t('桌面挂载失败：') + result.error);
        return result;
      } catch (error) {
        const message = String(error.stack || error);
        api.log(t('桌面挂载失败：') + message);
        return { ok: false, error: message };
      }
    }

    async function mountWidgetImpl(pid) {
      const host = deskMod();
      for (let i = 0; i < 25; i++) {
        const hit = widgetWindows().find((w) => w.panelId === pid);
        if (hit && hit.win.isVisible() && !hit.win.webContents.isLoadingMainFrame()) return host.mount(hit.win);
        await sleep(120);
      }
      return { ok: false, error: t('组件窗口没建出来') };
    }

    /** 把组件收回顶层（用户不想让它沉在桌面里了） */
    function undeskAll() {
      let n = 0;
      try {
        const host = deskMod();
        for (const { win } of widgetWindows()) {
          const r = host.unmount(win);
          if (r.ok) n++;
        }
      } catch {
        /* 摘不动就留着 */
      }
      return n;
    }

    /**
     * 在桌面上那块地方放一个组件。
     *
     * 坐标是**屏幕物理像素**（低级钩子给的原始值），而窗口位置要的是 DIP ——
     * 缩放不是 100% 的屏幕上这两者差着 scaleFactor 倍，不换算就会偏。
     */
    async function placeAt(payload) {
      if (!payload || !payload.box) return { ok: false, error: t('没说要放在哪儿') };
      const b = payload.coordinateSpace === 'dip' ? payload.box : physicalBoxToDip(payload.box);
      const box = {
        x: Math.round(Number(b.x || 0)),
        y: Math.round(Number(b.y || 0)),
        width: Math.max(120, Math.round(Number(b.width) || 0) || 360),
        height: Math.max(90, Math.round(Number(b.height) || 0) || 260),
      };

      let pid = String(payload.panelId || '');
      let made = false;
      if (!pid) {
        try {
          const p = api.createPanel({ hidden: true, kind: String(payload.create || 'chat'), title: t('桌面组件'),
            spec: { body: 'messages', systemPrompt: t('这是静默桌面组件。桌面只显示功能主体；聊天、推理、开发进度、报错详情都留在 Ensoul 的编辑会话中，不加默认标题、欢迎语或聊天入口。通过 FLOAT_EDIT 改成实际内容类型；常规交互用本地状态与插件逻辑，不启动模型，不后台反复构建。视觉由宿主统一提供：黑色半透明背景、8px 圆角、白色主文字、浅灰次文字；内容根节点必须透明、继承字体和颜色，不再画背景、外阴影、边框或大圆角，不用整个组件 opacity。使用 var(--text)、var(--dim)、var(--card)、var(--line)、var(--accent)；布局可直接用 desktop-stack/desktop-row/desktop-value/desktop-label/desktop-button，8px 间距，少色彩和装饰。只显示功能必需的文字与控制；交互节点用 button/input 等语义标签，自定义交互区标 data-desktop-interactive，以免触发拖动。优先速度、稳定、清晰和易用，复用这套样式，不逐个试风格。'), text: '', actions: [], fields: [] } });
          pid = String((p && p.id) || '');
          made = true;
        } catch (e) {
          return { ok: false, error: t('新建面板没成：') + String((e && e.message) || e) };
        }
      }
      if (!pid) return { ok: false, error: t('没说要放哪块面板') };

      const draft = made && String(payload.create || 'chat') === 'chat';
      if (draft) {
        const state = api.state.load({}) || {};
        const pick = String(state.defaultModel || '');
        if (pick) api.setModel(pid, pick);
        api.state.save({ ...state, drafts: { ...state.drafts, [pid]: { componentHeight: box.height, submitted: false, inputOpen: true } } });
      }
      const height = box.height + (draft ? 64 : 0);
      const { screen } = require('electron');
      const workArea = screen.getDisplayNearestPoint({ x: box.x, y: box.y }).workArea;
      const y = Math.max(workArea.y, Math.min(box.y, workArea.y + workArea.height - height));
      const ok = api.floatWidget(pid, {
        x: box.x, y, width: box.width, height,
        // 沉进桌面层就不能再置顶 —— 置顶会把它从桌面层里顶出来
        onTop: false,
        // 桌面上生成的一律是**近黑卡面**：贴在壁纸上看的小卡片，不是透明形象
        card: true,
      });
      if (!ok) {
        // 面板建出来了却挂不上：别留一个孤儿摊在布局里
        if (made) maybeClosePanel(pid);
        return { ok: false, error: t('挂不上去 —— 这块面板可能已经被并回布局了') };
      }
      // 窗口是下一跳才建出来的，挂进桌面层得等着它
      deskRemember(pid, true);
      const mounted = await mountWidget(pid);
      if (!mounted.ok) {
        deskRemember(pid, false);
        api.unwidgetPanel(pid);
        return { ok: false, panelId: pid, error: mounted.error };
      }
      return { ok: true, panelId: pid, title: titleOf(api, pid) };
    }

    /** 双击处放一个默认大小的组件（钩子给的是点击点，窗口以它为中心） */
    function placeAtClick(x, y) {
      const { screen } = require('electron');
      const point = screen.screenToDipPoint({ x: Math.round(x), y: Math.round(y) });
      const wa = screen.getDisplayNearestPoint(point).workArea;
      const w = 360;
      const h = 260;
      const px = point.x - w / 2;
      const py = point.y - h / 2;
      return placeAt({
        create: 'chat',
        coordinateSpace: 'dip',
        box: {
          x: Math.max(wa.x, Math.min(px, wa.x + wa.width - w)),
          y: Math.max(wa.y, Math.min(py, wa.y + wa.height - h)),
          width: w,
          height: h,
        },
      });
    }

    /** 打开桌面手势。已经开着就原样返回 —— 钩子只该有一条 */
    async function runGesture(action) {
      try {
        const result = await action();
        if (result && result.ok === false) api.log(t('桌面手势失败：') + result.error);
      } catch (error) {
        api.log(t('桌面手势失败：') + String(error.stack || error));
      }
    }

    function gesturesOn() {
      if (!deskOk()) {
        return { ok: false, error: t('这个平台收不了桌面手势（只做了 Windows）') };
      }
      let r;
      try {
        r = deskMod().watch({
          onDoubleClick: (x, y) => runGesture(() => placeAtClick(x, y)),
          onSelect: (box) => runGesture(() => placeAt({ create: 'chat', box })),
        });
      } catch (e) {
        return { ok: false, error: t('手势没接上：') + String((e && e.message) || e) };
      }
      if (r.ok === false) return r;
      rememberGesture(true);
      return { ok: true, already: r.already };
    }

    function gesturesOff() {
      try {
        deskMod().unwatch();
      } catch {
        /* 本来就没接 */
      }
      rememberGesture(false);
      return { ok: true };
    }

    /** 手势真的在收没有（状态说开着、钩子没了 → 按关着算） */
    function gesturesLive() {
      try {
        return gestureWanted() && deskMod().watching();
      } catch {
        return false;
      }
    }

    /**
     * 把一块面板从组件里拿掉。
     *
     * 「收回」和「删除」是两件事，别混：
     *   收回 → 它还是那块面板，只是摆回布局里（unwidgetPanel）
     *   删除 → 这块面板本身不要了（closePanel：声明过的回组件库，没声明的进历史会话）
     */
    function maybeClosePanel(id) {
      const pid = String(id || '');
      if (!pid) return false;
      if (typeof api.closePanel === 'function') return Boolean(api.closePanel(pid));
      return false;
    }

    /* 助手可启用桌面手势。放置位置由用户在桌面上选择。 */
    api.addTool(
      {
        name: 'desk_place',
        kits: ['ui'],
        description:
          t('开关**桌面手势** —— 打开后，用户在真实桌面上双击、或拖拽框选一个区域，就地放一个桌面组件。')
          + t('它是个**常驻开关**，不是一次动作：开一次它一直在，直到再关（**不随软件启动自动打开**）。')
          + t('收手势走的是系统级鼠标监听，**不铺任何窗口、不碰桌面本身** —— 桌面图标、右键菜单、拖拽照常。')
          + t('跟 widget_dock 的分工：那个用坐标挂（坐标要有人先想好，挂出来是置顶浮窗）；')
          + t('这个让用户**直接用鼠标在桌面上指**，生成的是**沉在桌面层里**的组件 —— 切到别的程序会被盖住，不挡事。'),
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['on', 'off', 'status'],
              description: t('on = 打开；off = 关掉；status = 只看现在开着没有（缺省）'),
            },
          },
        },
        level: 'write',
      },
      async (args) => {
        const act = String((args && args.action) || 'status').trim().toLowerCase();

        if (act === 'status' || act === 'list') {
          const live = gesturesLive();
          const n = (api.widgetPanels() || []).length;
          if (!deskOk()) {
            return t('这台机器做不了桌面层组件（这个能力只做了 Windows，或 koffi 没装上）。')
              + '\n挂到桌面上当置顶挂件这条路照旧可用（widget_dock）。';
          }
          return live
            ? `桌面手势开着 —— 到桌面上双击或框选就能放组件。现在桌面上有 ${n} 个组件。`
            : t('桌面手势关着。要开就说 action=on。');
        }

        if (act !== 'on' && act !== 'off') return t('这一下不认识（插件和界面版本可能对不上）。');
        const r = act === 'off' ? gesturesOff() : gesturesOn();
        if (r.ok === false) return r.error;
        if (act === 'off') return t('桌面手势关掉了。已经放上去的组件还在桌面上。');
        return r.already
          ? t('桌面手势本来就开着 —— 到桌面上双击或框选就行。')
          : t('桌面手势打开了 —— 让用户到桌面上双击，或拖拽框选一个区域。')
            + '\n（收手势是系统级监听，不铺窗口、不碰桌面本身；组件的删除按钮就在组件上。）';
      },
    );

    /**
     * 设置里的「桌面组件」分区 —— 锚在**模型正下方**。
     *
     * 为什么锚在那儿：模型和它都是"进设置第一眼要调的东西"。插件分区默认坠在所有
     * 内置页末尾，那要翻过一整列才找得到，等于白摆。声明 after:'model' 就贴着站。
     * 这个锚点是核心的通用口子（见 PluginSettingsRef.after），不是给这一个插件特设的。
     */
    function deskView() {
      const list = api.widgetPanels() || [];
      const rows = list.map((w) => {
        const p = (api.panels() || []).find((x) => x.id === w.panelId);
        const b = w.box;
        return {
          id: String(w.panelId),
          title: (p && p.title) || w.panelId,
          desc: `${b.x},${b.y} · ${b.width}×${b.height}${b.transparent ? ' · 透明' : b.card ? ' · 近黑卡面' : ''}${deskHas(w.panelId) ? ' · 沉在桌面层' : b.onTop === false ? ' · 不置顶' : ''}`,
          meta: p ? undefined : t('面板已不在'),
          actions: [
            { id: 'focus', label: t('拉到中间'), hint: t('照着它的大小，摆到当前屏幕中央') },
            { id: 'putback', label: t('收回'), hint: t('不删面板，只是摆回布局里') },
            { id: 'remove', label: t('删除'), hint: t('连着这块面板一起拿掉（声明过的回组件库，其余进历史会话）') },
          ],
        };
      });
      const on = gesturesLive();
      const can = deskOk();
      return {
        note:
          t('桌面组件**沉在桌面那一层**（壁纸之上、图标之上）：桌面上看得见，')
          + t('切去任何程序都会被盖住 —— 它不挡事，也不抢焦点。')
          + t('\n打开上面那个开关，就能在真实桌面上**双击**放一个组件，或**拖拽框选**一块地方。')
          + t('方框下方会出现输入框；输入需求并按 Enter，用这里选的模型生成。点击编辑可在组件下方继续修改。'),
        rows: [
          { id: '__defaultModel', role: 'control', title: t('生成模型'), inline: 'models', value: String((api.state.load({}) || {}).defaultModel || ''), placeholder: t('跟随本体默认模型'), desc: t('桌面创建和就地修改时使用。') },
          {
            id: '__gesture',
            role: 'control',
            title: t('桌面手势'),
            desc: !can
              ? t('这台机器做不了（只做了 Windows，或 koffi 没装上）')
              : on
                ? t('开着 —— 到桌面上双击或框选，随时能放组件')
                : t('关着 —— 打开后，在桌面上双击或框选就能放组件'),
            inline: 'switch',
            value: on ? 'on' : 'off',
          },
          ...rows,
        ],
        empty: t('桌面上现在没有组件 —— 打开上面的开关，去桌面上双击或框选。'),
      };
    }

    api.addSettingsSection({
      id: 'desktop',
      label: t('桌面组件'),
      hint: t('把组件沉进桌面那一层 —— 在真实桌面上双击或框选，就地放一个'),
      // 桌面组件的设置归入扩展组。
      group: 'extension',
      order: 20,
      view: () => deskView(),
      async onAction(actionId, rowId) {
        const act = String(actionId || '');
        const rid = String(rowId || '');

        if (act === 'cancelGenerate') return generator.cancel(rid) ? '已停止配置' : '没有正在进行的配置';
        if (act === 'glass') return JSON.stringify(require('./material')());
        if (act === 'composer:open' || act === 'composer:close') {
          if (act === 'composer:open' && (api.isRunning(rid) || generator.isPending(rid))) throw new Error(t('组件正在更新'));
          setComposer(rid, act === 'composer:open');
          return t('输入框已更新');
        }
        if (act === 'focusInput') {
          if (!deskHas(rid)) throw new Error(t('这块组件不在桌面上'));
          const window = widgetWindows().find(item => item.panelId === rid)?.win;
          if (!window) throw new Error(t('找不到桌面组件窗口'));
          const result = require('./desk-host').focusInput(window);
          if (!result.ok) throw new Error(result.error);
          return t('输入已就绪');
        }
        if (rid === '__defaultModel' && act.startsWith('setModel:')) {
          const pick = act.slice('setModel:'.length);
          if (pick && !(api.models() || []).some(provider => (provider.models || []).some(model => `${provider.key}::${model.id}` === pick))) throw new Error(t('这个模型已不在配置中'));
          const state = api.state.load({}) || {};
          api.state.save({ ...state, defaultModel: pick });
          return t('桌面组件生成模型已更新');
        }
        if (act.startsWith('generate:') || act.startsWith('update:')) {
          const prompt = decodeURIComponent(act.slice(act.indexOf(':') + 1)).trim();
          if (!prompt) throw new Error('请输入组件需求');
          return generator.run(rid, prompt, act.startsWith('generate:'));
        }

        // 开关那一行：界面递过来的是 set:on / set:off
        if (rid === '__gesture' && (act === 'set:on' || act === 'set:off')) {
          const on = act === 'set:on';
          const r = on ? gesturesOn() : gesturesOff();
          if (r.ok === false) return r.error;
          if (on) {
            return r.already
              ? t('桌面手势本来就开着 —— 到桌面上双击或框选试试。')
              : t('桌面手势打开了 —— 到桌面上双击，或拖拽框选一个区域。');
          }
          return t('桌面手势关掉了。已经放上去的组件还在桌面上，要拿掉它们用下面每一行的「删除」。');
        }

        // 「沉进桌面层 / 拉回置顶」——同一批组件两种站法之间的切换
        if (act === 'deskify' || act === 'undesk') {
          const host = deskMod();
          const hit = widgetWindows().find((w) => w.panelId === rid);
          if (!hit) return t('这扇组件窗口现在没开着。');
          const r = act === 'deskify' ? host.mount(hit.win) : host.unmount(hit.win);
          if (r.ok === false && !r.already) return r.error;
          // 记下这份选择：开关重开、核心重建窗口时按它恢复
          deskRemember(rid, act === 'deskify');
          api.moveWidgetPanel(rid, act === 'deskify' ? { onTop: false } : { onTop: true });
          return act === 'deskify'
            ? `已把「${titleOf(api, rid)}」沉进桌面层 —— 切到别的程序会被盖住。`
            : `已把「${titleOf(api, rid)}」拉回置顶档 —— 它现在压在所有程序上面。`;
        }

        if (act === 'putback') {
          if (!api.unwidgetPanel(rid)) return t('这块面板本来就不在桌面上。');
          return `已把「${titleOf(api, rid)}」收回布局 —— 面板还在。`;
        }

        if (act === 'remove') {
          // 先摘挂件状态再关面板：反过来的话面板没了，那扇窗会先变成一块空白
          api.unwidgetPanel(rid);
          if (!maybeClosePanel(rid)) return t('这块面板没关掉（它可能已经不在工作区里了）。');
          return `已把「${titleOf(api, rid)}」从桌面拿掉。`;
        }

        if (act === 'focus') {
          const at = (api.widgetPanels() || []).find((w) => w.panelId === rid);
          if (!at) return t('这块面板已经不在桌面上了。');
          const wa = screenSize(api);
          const w = at.box.width, h = at.box.height;
          api.moveWidgetPanel(rid, {
            x: Math.max(0, Math.round((wa.width - w) / 2)),
            y: Math.max(0, Math.round((wa.height - h) / 2)),
          });
          return `已把「${titleOf(api, rid)}」拉到屏幕中间。`;
        }

        return t('这一下不认识（插件和界面版本可能对不上）。');
      },
    });

    /*
     * **绝不自作主张把覆盖层铺回去。**
     *
     * 这一条是拿真事故换的：上一版会照上次的状态在启动时自动铺。可这层铺满整块
     * 屏幕、又吃掉所有鼠标事件 —— 用户开机就被困住：点哪儿都在"放组件"，连这个
     * 软件自己都点不动，而唯一能关它的开关就在这个软件里。**等于没有逃生的门。**
     *
     * 所以开关必须有人去按。宁可多按一下，也不能让软件自己把门锁上。
     */

    /*
     * 挂件多出来的那一维，核心不知道：**沉没沉进系统桌面层**。
     *
     * 核心只知道"这块面板是一扇挂件窗口"（它没见过 SetParent 那件事）—— 所以
     * 位置快照里只能报到"挂在屏幕上"。而"切别的程序会不会被盖住"这件事，
     * 只有这个插件清楚，就由它每轮补一句。自己是挂件时才出声。
     */
    api.addPrompt((ctx) => {
      const pid = String((ctx && ctx.panelId) || '');
      if (!pid) return '';
      const widget = (api.widgetPanels() || []).find((item) => item.panelId === pid);
      const panel = api.panels().find(item => item.id === pid);
      if (panel?.kind === 'desktop-ui') return '这是 ensoul.desktop-ui.v1 声明式组件。修改时仅用 desktop_ui 更新 JSON；不要写源码或 CSS，不要构建或重启。目录支持 calendar、clock、note、text、column，材质与缩放由宿主负责。当前配置：' + panel.spec.text;
      const appearance = widget && widget.box.card ? t('这是静默桌面组件。桌面只显示功能主体；聊天、推理、开发进度、报错详情都留在 Ensoul 的编辑会话中，不加默认标题、欢迎语或聊天入口。通过 FLOAT_EDIT 改成实际内容类型；常规交互用本地状态与插件逻辑，不启动模型，不后台反复构建。视觉由宿主统一提供：黑色半透明背景、8px 圆角、白色主文字、浅灰次文字；内容根节点必须透明、继承字体和颜色，不再画背景、外阴影、边框或大圆角，不用整个组件 opacity。使用 var(--text)、var(--dim)、var(--card)、var(--line)、var(--accent)；布局可直接用 desktop-stack/desktop-row/desktop-value/desktop-label/desktop-button，8px 间距，少色彩和装饰。只显示功能必需的文字与控制；交互节点用 button/input 等语义标签，自定义交互区标 data-desktop-interactive，以免触发拖动。优先速度、稳定、清晰和易用，复用这套样式，不逐个试风格。') : '';
      if (!deskHas(pid)) return appearance;
      return appearance + t('这块面板现在沉在系统桌面层：位于壁纸和图标之上、普通应用之下。切到其他程序会被盖住；收回用 widget_dock action=off。');
    });

    const disposeWindows = require('./lifecycle')(api, deskHas);
    const disposeDrag = require('./drag')(api);
    disposeDesktop = () => { generator.dispose(); disposeDrag(); disposeWindows(); };
    api.log(t('桌面组件就绪'));
  },
};

// 所有系统手势坐标在此转换；业务层统一使用 DIP。
function physicalBoxToDip(box) {
  const { screen } = require('electron');
  const point = screen.screenToDipPoint({ x: Math.round(Number(box.x) || 0), y: Math.round(Number(box.y) || 0) });
  const scale = screen.getDisplayNearestPoint(point).scaleFactor;
  return { x: point.x, y: point.y, width: Number(box.width) / scale, height: Number(box.height) / scale };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function titleOf(api, id) {
  try {
    const p = (api.panels() || []).find((x) => x.id === id);
    return (p && p.title) || id;
  } catch {
    return id;
  }
}

/**
 * 主屏的**整块** bounds（含原点）。
 *
 * 覆盖层铺的是这一块，页面里的坐标是相对它的 —— 换成屏幕坐标要加这个原点。
 * 多显示器时只认主屏（见 desk-layer.js 顶部那段）。
 */
function screenBounds(api) {
  try {
    const s = require('electron').screen;
    if (s && typeof s.getPrimaryDisplay === 'function') {
      const b = s.getPrimaryDisplay().bounds;
      if (b && b.width) {
        return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
      }
    }
  } catch {
    /* 掉到默认值 */
  }
  return { x: 0, y: 0, width: 1280, height: 800 };
}

/**
 * 主屏工作区大小 —— 用来把"没写坐标"的挂件放到右下角。
 *
 * 拿不到（纯 Node、或窗口层还没起来）就给一个保守的默认值：
 * 位置估歪了用户拖一下就好，而给 0,0 会正好压在左上角的标题栏上，那更烦人。
 */
function screenSize(api) {
  try {
    const s = require('electron').screen;
    if (s && typeof s.getPrimaryDisplay === 'function') {
      const wa = s.getPrimaryDisplay().workArea;
      if (wa && wa.width) return { width: Math.round(wa.width), height: Math.round(wa.height) };
    }
  } catch {
    /* 掉到默认值 */
  }
  return { width: 1280, height: 800 };
}
