import React, { useEffect, useRef } from 'react';
import type { DockNode } from '../../shared/types';
import { isTabGroup } from '../../shared/types';
import { api } from '../core/api';
import { useWorkspace } from '../core/useWorkspace';
import { DockPreview } from '../dock/DockPreview';
import { ZoneHint } from './ZoneHint';
import { DockTree } from '../dock/DockTree';
import { dragHint, isNoop, readTabDrafts, willDetach } from '../dock/drag';
import { DRAG_THRESHOLD, useDockDrag } from '../dock/useDockDrag';
import { IconClose, IconCollect, IconMax, IconMin } from '../ui/icons';
import { usePanelZoom } from '../ui/ZoomOverlay';
import { activateDockTab, useCloseActivePanel } from '../ui/active-panel';
import { useCycleDockTabs } from '../ui/useCycleDockTabs';
import { MarkerLayer } from '../ui/MarkerLayer';
import { ArtifactMenuHost } from '../ui/artifact-menu';
import { ExternalLinkNotice } from '../ui/external-link-notice';
import { PanelCloseNotice } from '../ui/panel-close-notice';
import { t } from '../core/i18n';

/**
 * 我那个标签的中心在本窗口里的位置 —— 当跟手锚点报给主进程。
 *
 * 直接量 DOM：标签栏的左内边距、把手宽度、有没有窗口按钮，这些都只有这一层知道。
 * 量不到就退回一个大致值（新窗口的标签永远紧挨左端）。
 */
function anchorHere(): [number, number] {
  const tab = document.querySelector<HTMLElement>('.floating-shell .tab');
  const r = tab?.getBoundingClientRect();
  if (!r) return [60, 17];
  return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
}

/** 这扇浮窗里一共几个标签（整棵树数一遍） */
const countTabs = (node: DockNode): number =>
  isTabGroup(node) ? node.panels.length : countTabs(node.children[0]) + countTabs(node.children[1]);

/**
 * 浮窗：一棵小的停靠树。
 *
 * 它不是一个"装单个面板的盒子" —— 里面照样能叠标签、能分成几块、能再拖出新的浮窗，
 * 和主窗口用的是同一个 DockTree。右下角可以拉大小；标题栏拖回主窗口就停靠回去。
 */
export function FloatingShell({ windowId }: { windowId: string }) {
  const ws = useWorkspace();
  usePanelZoom();
  /** Ctrl/⌘+W 关的是当前会话 —— 那个键由主进程按住（见 main/windows.ts） */
  useCloseActivePanel(ws);
  const win = ws?.floating.find((w) => w.id === windowId);
  const shellRef = useRef<HTMLDivElement>(null);
  const { drag, grab, isTracking } = useDockDrag(shellRef, windowId);
  useCycleDockTabs(shellRef, { windowId, blocked: Boolean(drag) });
  const windowDrag = useRef<{ pointerId: number; x: number; y: number; started: boolean; panelId?: string; frame: number } | null>(null);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const g = windowDrag.current;
      if (!g || g.pointerId !== e.pointerId) return;
      if (!g.started) {
        if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < DRAG_THRESHOLD) return;
        g.started = true;
        try { shellRef.current?.setPointerCapture(g.pointerId); } catch { /* 合成事件没有系统捕获 */ }
        api.window.beginDrag();
      }
      if (!g.frame) {
        g.frame = requestAnimationFrame(() => {
          g.frame = 0;
          api.window.moveDrag();
        });
      }
    };
    const finish = (cancelled: boolean, pointerId?: number) => {
      const g = windowDrag.current;
      if (!g || (pointerId !== undefined && g.pointerId !== pointerId)) return;
      windowDrag.current = null;
      if (g.frame) cancelAnimationFrame(g.frame);
      if (g.started) {
        if (!cancelled) api.window.moveDrag();
        const drafts = cancelled ? undefined : readTabDrafts(shellRef.current);
        if (drafts) api.window.endDrag(false, drafts);
        else api.window.endDrag(cancelled);
      } else if (!cancelled && g.panelId) {
        void activateDockTab(g.panelId);
      }
    };
    const onUp = (e: PointerEvent) => finish(false, e.pointerId);
    const onCancel = (e: PointerEvent) => finish(true, e.pointerId);
    const onBlur = () => finish(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('lostpointercapture', onCancel, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('lostpointercapture', onCancel, true);
      window.removeEventListener('blur', onBlur);
      onBlur();
    };
  }, [windowId]);

  /**
   * 撕下来的这一拖：**这块窗口自己就是光标底下那扇窗**，所以"还按着 / 松开了"由它来证明。
   *
   * 指针事件里带着按钮状态（buttons），这是唯一可靠的依据：
   *   · 收到 pointermove 且按钮按下 → 报一句"还按着"，主进程的看门狗就知道这一拖还活着；
   *     手停在半空不动时收不到 move，所以只要按钮还按着，就每 200ms 补一句
   *     （这个补报有来源：按钮真抬起来、或者光标离开这块窗口，它就停）。
   *   · 收到松手（pointerup，或者哪次 move 里按钮已经抬起）→ 当场报"松手了"。
   *
   * 这一步不能省：源窗口那边常常已经收不到事件了（指针在这块窗口身上），
   * 只靠它报松手，这一拖就会永远挂在半路。
   */
  useEffect(() => {
    /** 只有"刚被撕下来、正挂在光标下"的那一块才报证据；它落地之后就不再报了 */
    let armed = false;
    let active = true;
    let pointerId: number | undefined;
    let timer = 0;
    /** 证据的有效期：动一下就续 5 秒；静着不动，它自己会枯掉 */
    let until = 0;
    const stop = () => {
      if (timer) {
        window.clearInterval(timer);
        timer = 0;
      }
    };
    const beat = () => {
      /*
       * 证据必须**会自己枯掉**。它是"还按着"的证明，可万一按钮其实早抬了
       * （松手那一刻没送到我们任何一扇窗），一条永远响下去的证明会把看门狗按死，
       * 这一拖就再也收不了尾 —— 那才是真正的卡死。所以静默过了有效期就停。
       */
      if (performance.now() > until) {
        stop();
        return;
      }
      api.window.tearTick();
    };
    const arm = (ms: number) => {
      until = performance.now() + ms;
      if (!timer) timer = window.setInterval(beat, 200);
      api.window.tearTick();
    };
    const onMove = (e: PointerEvent) => {
      if (!armed || !e.isPrimary || (pointerId !== undefined && pointerId !== e.pointerId)) return;
      pointerId = e.pointerId;
      if (e.buttons & 1) arm(8000);
      else finish(e, false);
    };
    const disarm = () => {
      armed = false;
      stop();
    };
    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (!armed || !e.isPrimary || (pointerId !== undefined && pointerId !== e.pointerId)) return;
      disarm();
      api.window.tearEnd(cancelled);
    };
    const onUp = (e: PointerEvent) => finish(e, false);
    const onCancel = (e: PointerEvent) => finish(e, true);
    const offEnd = api.window.onDragEnd(() => {
      active = false;
      disarm();
    });
    void api.window.isLive().then((v) => {
      if (!active || !v) return;
      /*
       * 证据**当场就开始报**，不等第一次 pointermove。
       *
       * 这一刻按钮一定是按着的 —— 这一拖正是"按着拖动"刚撕出来的。以前要等第一次
       * pointermove 才开张，可撕出来之后手常常先停一下：这一停，一条证据都没有，
       * 看门狗以为松手了，当场把还在进行的一拖结算掉 —— 就是"拖出去之后就脱离控制"。
       */
      /*
       * 先把**我自己的**标签中心报给主进程当跟手锚点。
       *
       * 越早越好：窗口是按"源窗口推出来的近似位置"建的，报过去它当场纠正偏移并重摆，
       * 之后整场跟手就都压在这个真值上。这一步只有新窗口做得到 —— 源窗口量的是
       * 它自己那条标签栏，跟这里不是一回事（见 drag.ts 里 tabAnchor 的说明）。
       */
      api.window.readyAnchor(...anchorHere());
      armed = true;
      arm(5000);
      api.window.liveReady();
    });
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      active = false;
      disarm();
      offEnd();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [windowId]);

  const stop = (e: React.PointerEvent) => e.stopPropagation();

  const startWindowDrag = (e: React.PointerEvent, panelId?: string) => {
    if (e.button !== 0 || isTracking() || windowDrag.current) return;
    const started = panelId === undefined;
    windowDrag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, started, panelId, frame: 0 };
    if (!started) {
      e.preventDefault();
      return;
    }
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成事件没有系统捕获 */ }
    api.window.beginDrag();
  };

  return (
    <div
      className={`floating-shell${drag ? ' is-dragging' : ''}`}
      ref={shellRef}
    >
      {/*
       * 浮窗**没有**自己的标题栏 —— 顶上那一条就是标签栏（浏览器那样）。
       *
       * 原来那条 header 只干两件事（拖窗口、放窗口按钮），却占掉一整行，
       * 还把视觉焦点从标签上抢走。现在两件事各自并进标签栏那一条：
       *   · 拖窗口   → 标签栏的空白处（界面上它本来就是"窗口的顶"）
       *   · 窗口按钮 → 浮在这一条的右端（.floating-tools），位置和浏览器一致
       */}
      {/*
       * 左端那个小把手：浮窗没有标题栏，**挪窗口**得有个抓得住的地方。
       * 标签栏的空白处也能拖（见下面 stripTitle），但窗口里标签一多就一点空白都不剩 ——
       * 所以再给一个永远在、体积又小的把手。双击支持铺满全屏 / 还原。
       */}
      <span
        className="float-grip"
        onPointerDown={(e) => startWindowDrag(e)}
        onDoubleClick={() => void api.window.control('maximize')}
        title={t('按住这里拖动这个窗口；双击铺满全屏 / 还原')}
      />

      <div
        className="floating-tools"
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          void api.window.control('maximize');
        }}
      >
        {win?.parent && (
          <span className="win-flag" title={t('这个窗口挂在别的窗口上，会跟着它一起动')}>
            {t('附属')}
          </span>
        )}
        <div className="win-buttons">
          <button onPointerDown={stop} onClick={() => void api.window.attach(windowId)} title={t('停靠回主窗口')}>
            <IconCollect />
          </button>
          <button onPointerDown={stop} onClick={() => void api.window.control('minimize')} title={t('最小化')}>
            <IconMin />
          </button>
          <button onPointerDown={stop} onClick={() => void api.window.control('maximize')} title={t('最大化')}>
            <IconMax />
          </button>
          <button className="win-close" onPointerDown={stop} onClick={() => void api.window.control('close')} title={t('关闭并停靠回主窗口')}>
            <IconClose />
          </button>
        </div>
      </div>

      <main className="workspace">
        {ws && win ? (
          <DockTree
            node={win.root}
            ws={ws}
            host={{ kind: 'floating', windowId }}
            drag={drag}
            stripTitle={t('拖动这一条的空白处 = 移动这个窗口；双击 = 铺满全屏 / 还原')}
            onTabPointerDown={(panelId, tabId, e) => {
              /*
               * 这扇浮窗里**只有一个标签**时，拖它就该是搬这扇窗本身，而不是
               * 撕出一块新窗、把这一扇留成空壳（界面上就是旁边多一块只剩"+"的白窗）。
               * 判据就是整棵树里的标签总数：1 个 → 搬窗；2 个以上 → 才撕。
               */
              if (win && countTabs(win.root) <= 1) startWindowDrag(e, panelId);
              else if (!windowDrag.current) grab({ kind: 'panel', panelId, tabId }, e);
            }}
            onStripPointerDown={(_tabId, e) => startWindowDrag(e)}
            onStripDoubleClick={() => void api.window.control('maximize')}
          />
        ) : (
          <div className="blank">
            {ws
              ? t('这块浮窗里已经没有内容了，它马上会被收回（不该一直留在屏幕上）。')
              : t('正在打开浮窗…')}
          </div>
        )}
      </main>

      <ZoneHint />
      <DockPreview hit={drag?.hit ?? null} hidden={!!drag && willDetach(drag)} sameGroup={!!drag && isNoop(drag)} />


      {drag && <div className="drag-hint">{dragHint(drag)}</div>}

      <div className="resize-handle" title={t('浮窗边缘与角落均可拉伸缩放')} />

      {/* 浮窗里也要能框：挂壳层最外层，跟主窗口一致 */}
      <MarkerLayer />
      <ArtifactMenuHost />
      {/* 外链没交出去 —— 浮窗里点的那条链接，提示就落在这一扇窗里 */}
      <ExternalLinkNotice />
      {/* 关面板没关成 —— 同一份本地订阅，失败只在这扇窗里说一句 */}
      <PanelCloseNotice />
    </div>
  );
}
