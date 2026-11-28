import React, { useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { useWorkspace } from '../core/useWorkspace';
import { DockPreview } from '../dock/DockPreview';
import { DockTree } from '../dock/DockTree';
import { dragHint, isNoop, willDetach, type DragState } from '../dock/drag';
import { useDockDrag } from '../dock/useDockDrag';
import { ComponentBar } from './ComponentBar';
import { LayoutBar } from './LayoutBar';
import { QuickOpenControl } from './QuickOpenControl';
import { WorkspacePicker } from './WorkspacePicker';
import { SidebarMonitor } from './SidebarMonitor';
import { RightRail } from './RightRail';
import { lazyChunk } from '../core/lazy-chunk';
import { ZoneHint } from './ZoneHint';
import { IconClose, IconMax, IconMin, IconMoon, IconSettings, IconSun } from '../ui/icons';
import { getThemeMode, resolvedTheme, setTheme, onAppearance, type Theme } from '../ui/theme';
import { usePanelZoom } from '../ui/ZoomOverlay';
import { useCloseActivePanel } from '../ui/active-panel';
import { useCycleDockTabs } from '../ui/useCycleDockTabs';
import { hasOpenShortcutLayer } from '../ui/shortcut-layers';
import { isImeComposing } from '../panel/chat/imeKeys';
import { MarkerLayer } from '../ui/MarkerLayer';
import { ArtifactMenuHost } from '../ui/artifact-menu';
import { ExternalLinkNotice } from '../ui/external-link-notice';
import { PanelCloseNotice } from '../ui/panel-close-notice';
import { t } from '../core/i18n';
import { ChatDock } from '../panel/ChatDock';

/**
 * 主窗口：一棵大的停靠树。
 *
 * 拖的时候每帧只做一次命中判定（rAF 合并），判定结果画成一层全局预览，
 * 松手时才改一次布局树 —— 这样拖起来才跟手。
 */
const SettingsDialog = lazyChunk(() => import('./SettingsDialog').then(mod => ({ default: mod.SettingsDialog })));

export function MainShell() {
  const ws = useWorkspace();
  // Ctrl + 滚轮认领面板级缩放（全局缩放的入口在 设置 → 外观，不挂快捷键）
  usePanelZoom();
  /** Ctrl/⌘+W 关的是当前会话 —— 那个键由主进程按住（见 main/windows.ts） */
  useCloseActivePanel(ws);
  const [showMonitor, setShowMonitor] = useState(() => localStorage.getItem('ensoul_show_monitor') !== 'false');
  /** 隐藏 = 整个组件卸载（定时器、请求全停）；再显示时重新挂载，一挂载就拉一次最新数据 */
  const setMonitor = (on: boolean) => {
    setShowMonitor(on);
    localStorage.setItem('ensoul_show_monitor', String(on));
  };
  const showMonitorRef = useRef(showMonitor);
  showMonitorRef.current = showMonitor;

  /*
   * 左右侧栏收起后保留展开入口。右栏显隐是窗口偏好，保存在 localStorage 中。
   */
  const [showRight, setShowRight] = useState(() => localStorage.getItem('ensoul_show_right_rail') !== 'false');
  const setRight = (on: boolean) => {
    setShowRight(on);
    localStorage.setItem('ensoul_show_right_rail', String(on));
  };
  const showRightRef = useRef(showRight);
  showRightRef.current = showRight;

  useEffect(() => {
    const onToggle = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setMonitor(detail);
    };
    window.addEventListener('ensoul:monitor-set', onToggle);
    return () => window.removeEventListener('ensoul:monitor-set', onToggle);
  }, []);

  /**
   * 右边栏的同款事件。
   *
   * 存在的理由很具体：内嵌面板（比如视觉小说的剧场全屏）要能把整条工作台让出来，
   * 但它够不到 MainShell 的 setRight —— 只能靠事件。左边那条早就有 `ensoul:monitor-set`，
   * 右边缺一个就成了"全屏时右边还戳着一条栏"。
   */
  useEffect(() => {
    const onToggle = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setRight(detail);
    };
    window.addEventListener('ensoul:right-set', onToggle);
    return () => window.removeEventListener('ensoul:right-set', onToggle);
  }, []);

  /**
   * 调出被隐藏的监视台：标题栏 ◈ 按钮，或 Ctrl/⌘+B。
   * 光靠一个按钮不够 —— 隐藏之后界面上一点痕迹都没有，用户找不回来（这是踩过的坑）。
   */
  useEffect(() => {
    let composing = false;
    const startComposition = () => { composing = true; };
    const endComposition = () => { composing = false; };
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.repeat || e.defaultPrevented || e.key.toLowerCase() !== 'b') return;
      if (composing || isImeComposing({ keyCode: e.keyCode, nativeEvent: e })) return;

      const source = e.composedPath()[0] ?? e.target;
      const target = source instanceof Element ? source : document.activeElement;
      if (target?.closest('input, textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], .term-host, .xterm, iframe, webview')
        || target?.closest<HTMLElement>('[contenteditable]')?.isContentEditable
        || hasOpenShortcutLayer(window)) return;

      e.preventDefault();
      if (e.shiftKey) setRight(!showRightRef.current);
      else setMonitor(!showMonitorRef.current);
    };
    // 冒泡到窗口之后，再处理还没被正文、终端或插件消费的按键。
    window.addEventListener('keydown', onKey);
    window.addEventListener('compositionstart', startComposition, true);
    window.addEventListener('compositionend', endComposition, true);
    window.addEventListener('focusout', endComposition, true);
    window.addEventListener('blur', endComposition);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('compositionstart', startComposition, true);
      window.removeEventListener('compositionend', endComposition, true);
      window.removeEventListener('focusout', endComposition, true);
      window.removeEventListener('blur', endComposition);
    };
  }, []);
  const [showSettings, setShowSettings] = useState(false);
  /** 打开设置的那颗齿轮 —— 弹层关掉之后焦点还给它（见 SettingsDialog 的 returnFocusTo） */
  const settingsBtnRef = useRef<HTMLButtonElement>(null);
  const [dismissedReturn, setDismissedReturn] = useState(() => localStorage.getItem('ensoul_widget_return_dismiss') || '');
  const returnedWidget = Object.values(ws?.panels || {}).filter(panel => panel.widgetReturn && !panel.widget).sort((a, b) => b.widgetReturn!.returnedAt - a.widgetReturn!.returnedAt)[0];
  const returnKey = returnedWidget ? `${returnedWidget.id}:${returnedWidget.widgetReturn!.returnedAt}` : '';
  const dismissReturn = () => { setDismissedReturn(returnKey); localStorage.setItem('ensoul_widget_return_dismiss', returnKey); };
  /** 白天还是夜晚：换的时候贴到 html 上，选择进 localStorage，别的窗口跟着换 */
  /** 外观模式：浅色 / 深色。真源在 ui/theme.ts，这里只镜像一份，用来画那颗按钮 */
  const [themeMode, setThemeModeState] = useState<Theme>(getThemeMode());
  // 别的窗口改了、或者系统那一档变了 —— 这颗按钮跟着换
  useEffect(() => onAppearance(() => setThemeModeState(getThemeMode())), []);
  const [pickOpen, setPickOpen] = useState(false);
  /** 挂在这个主窗口下面的浮窗 —— 它们会跟着主窗口一起动 */
  const kids = (ws?.floating ?? []).filter((f) => f.parent === 'main');
  const barRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const { drag, grab } = useDockDrag(shellRef);
  useCycleDockTabs(shellRef, { blocked: showSettings || pickOpen || Boolean(drag) });

  return (
    <div className="shell" ref={shellRef}>
      <header className="titlebar">
        <div className="brand">
          <span className="brand-mark" role="img" title="ensoul" aria-label="ensoul" />
          {kids.length > 0 && (
            <span className="win-kids" title={t('挂在这个窗口下面的浮窗：{n} 个，会跟着它一起动', { n: kids.length })}>
              ⊞ {kids.length}
            </span>
          )}

          <WorkspacePicker workspace={ws?.workspace} recent={ws?.recentWorkspaces} open={pickOpen} onOpenChange={setPickOpen} />
        </div>
        {/* 收纳区直接摆在菜单栏这一条里：左边品牌 + 工作区，中间收纳区，右边设置和窗口按钮 */}
        <ComponentBar
          ws={ws}
          barRef={barRef}
          onBar={!!drag?.bar}
          active={!!drag}
          barIndex={drag?.bar?.barIndex}
          draggingComponentId={drag?.source.kind === 'component' ? drag.source.componentId : null}
          onGrab={(componentId, name, e) => grab({ kind: 'component', componentId, name }, e)}
        />

        <div className="titlebar-actions">
          <QuickOpenControl workspace={ws?.workspace} blocked={showSettings || pickOpen || Boolean(drag)} />
          <LayoutBar ws={ws} />
          <button
            onClick={() => {
              const current = resolvedTheme();
              const next: Theme = current === 'light' ? 'dark' : 'light';
              setTheme(next);
              setThemeModeState(next);
            }}
            title={resolvedTheme() === 'light' ? t('浅色模式（点击切到深色）') : t('深色模式（点击切到浅色）')}
          >
            {resolvedTheme() === 'light' ? <IconMoon /> : <IconSun />}
          </button>
          <button
            ref={settingsBtnRef}
            onClick={() => setShowSettings(true)}
            title={t('设置（工作区、模型、技能、插件）')}
          >
            <IconSettings />
          </button>
        </div>
        <div className="win-buttons">
          <button onClick={() => void api.window.control('minimize')} title={t('最小化')}>
            <IconMin />
          </button>
          <button onClick={() => void api.window.control('maximize')} title={t('最大化')}>
            <IconMax />
          </button>
          <button className="win-close" onClick={() => void api.window.control('close')} title={t('关闭')}>
            <IconClose />
          </button>
        </div>
      </header>

      <div className="shell-body-row" style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative' }}>
        {showMonitor && (
          <SidebarMonitor
            ws={ws}
            onHide={() => setMonitor(false)}
            onGrab={(panelId, name, state, e, look) =>
              grab({ kind: 'monitor', panelId, name, state, accent: look?.accent, avatar: look?.avatar }, e)
            }
            draggingPanelId={drag?.source.kind === 'monitor' ? drag.source.panelId : null}
          />
        )}
        {!showMonitor && (
          <button
            className="sbm-reveal"
            onClick={(e) => {
              e.stopPropagation();
              setMonitor(true);
            }}
            onPointerDown={(e) => e.stopPropagation()}
            title={t('显示侧边监视台（Ctrl+B）')}
          >
            ▶
          </button>
        )}
        <main className="workspace" style={{ flex: 1, minWidth: 0 }}>
        {ws ? (
          <DockTree
            node={ws.layout}
            ws={ws}
            host={{ kind: 'main' }}
            drag={drag}
            onTabPointerDown={(panelId, tabId, e) => grab({ kind: 'panel', panelId, tabId }, e)}
            onStripPointerDown={(tabId, e) => grab({ kind: 'tabs', tabId }, e)}
          />
        ) : (
          <div className="blank">{t('正在打开工作区…')}</div>
        )}
      </main>
        {/*
         * 右边栏是 `main` 的**兄弟**，不是它里面的东西。
         *
         * 上一版摆在 `<main className="workspace">` 里，而 main 是 `flex:1` ——
         * 于是这条栏是在**挤压工作区**（标签组从 2058 缩到 831），
         * 而不是像左边那条一样"占自己那一格"。三条并排：左栏 | 工作区 | 右栏。
         */}
        {showRight && <RightRail ws={ws} onHide={() => setRight(false)} />}
        {!showRight && (
          <button
            className="right-rail-reveal"
            onClick={(e) => {
              e.stopPropagation();
              setRight(true);
            }}
            onPointerDown={(e) => e.stopPropagation()}
            title={t('显示右边栏（Ctrl+Shift+B）')}
          >
            ◀
          </button>
        )}
      </div>

      {returnedWidget && returnKey !== dismissedReturn && <div className="widget-return-notice" role="status">
        <span>{t('已收回')} · {returnedWidget.title}</span>
        <button onClick={() => void api.window.restoreWidget(returnedWidget.id)}>{t('撤销收回')}</button>
        <button aria-label={t('关闭提示')} onClick={dismissReturn}>✕</button>
      </div>}
      {/* 外链没交出去 —— 只在这一扇窗里出现（主进程只发给点它的那扇窗） */}
      <ExternalLinkNotice />
      {/* 关面板没关成：说清原因，别让人以为软件卡了（见 ui/panel-close-notice.tsx） */}
      <PanelCloseNotice />
      <ZoneHint />

      <DockPreview hit={drag?.hit ?? null} hidden={!!drag && willDetach(drag)} sameGroup={!!drag && isNoop(drag)} />
      <DragOverlay
        drag={drag}
        busy={!!ws && drag?.source.kind === 'panel' && ws.panels[drag.source.panelId]?.status === 'working'}
      />
      {showSettings && (
        <React.Suspense fallback={null}>
          <SettingsDialog workspace={ws?.workspace ?? ''} onClose={() => setShowSettings(false)} returnFocusTo={settingsBtnRef} />
        </React.Suspense>
      )}
      {/*
        界面元素标记层 —— 必须挂在**壳的最外层**（跟 DockPreview / DragOverlay 同一层）。
        挂到某块面板里的话，它只能框那一块，跨面板框就做不到了。
        它自己平时整层 pointer-events:none，不按 Alt 完全不影响任何操作。
      */}
      <MarkerLayer />
      {/*
        产物右键菜单 —— 跟 MarkerLayer 同一个理由：挂在**壳的最外层**。
        挂到某块面板里就只在那一块能弹；而对话里的图、回复底部的文件、文件树、
        查看器里那张大图都要能右键，那些地方分属不同的面板。
      */}
      <ArtifactMenuHost />
    </div>
  );
}

/**
 * 跟着指针的一句落点提示。
 *
 * 跟手的东西是**那块面板本体的真窗口** —— 一离开标签栏就撕出来。
 * 界面上不再画任何"模拟的小窗"：一块假窗户跟着走，只会盖住底下的落点。
 *
 * busy = 这一轮还没跑完（收不进去，提示里要说清）
 */
function DragOverlay({ drag, busy }: { drag: DragState | null; busy?: boolean }) {
  if (!drag) return null;

  return (
    <>
      <div className="drag-hint">
        {drag.source.kind === 'component' ? (
          drag.outside ? (
            t('松开 → 不打开，入口还在组件区里')
          ) : drag.hit?.mode === 'center' ? (
            t('松开 → 打开到这儿，并进这组标签')
          ) : drag.hit ? (
            t('松开 → 打开到这儿，分成新的一块')
          ) : (
            t('拖到某块区域的中间或边上再松手 → 打开到那儿')
          )
        ) : (
          dragHint(drag)
        )}
      </div>

      {/*
        监视台里抓出来的会话：跟手一张半透明的影子卡（便签靠浏览器的 drag image，
        我们这条是自绘指针管线，浏览器不会给图 —— 得自己画一张跟着光标走）。
        pointer-events:none 才不挡 elementFromPoint 的命中判定（同 .drag-hint）。
      */}
      {drag.source.kind === 'monitor' && (
        <div className="drag-session-ghost" style={{ left: drag.x, top: drag.y }}>
          <span className="dsg-avatar" style={{ background: drag.source.accent || 'var(--accent)' }}>
            {drag.source.avatar ? <img src={drag.source.avatar} alt="" /> : drag.source.name.trim().charAt(0) || '?'}
          </span>
          <span className="dsg-name">{drag.source.name}</span>
        </div>
      )}
    </>
  );
}



/** 指针是不是落在这一块里（收纳区那条就是靠它判"松手要不要收起来"） */
function inRect(el: HTMLElement | null, x: number, y: number): boolean {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}
