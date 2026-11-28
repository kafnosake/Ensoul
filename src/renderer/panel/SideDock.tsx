import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Panel, SideTab } from '../../shared/types';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { useWorkspace } from '../core/useWorkspace';
import { lazyChunk } from '../core/lazy-chunk';
import { FileTree } from './FileTree';
import { SideFile, type SideFilePosition } from './SideFile';
import { openInViewer } from '../ui/file-open';
import { IconGlobe } from '../ui/icons';
import { isGenericName, nameOfRow } from './chat/subagents';
import { zoomScale } from '../ui/zoom-space';
import { pinCol } from '../ui/col-pin';
import { BrowserView } from './BrowserView';

/**
 * 嵌入别块面板的那一页 —— 懒加载。
 *
 * 为什么不能直接 import PanelSurface：SideDock 长在 PanelSurface 里面
 * （Surface → SideDock → PanelSurface），静态引就成了一个圈，
 * 模块一边求值一边等对方，最后两边都拿到 undefined。
 * 动态 import 把这次引用推到真正要画那一页的时候，圈就断了。
 */
/*
 * ==不能用 React.lazy==：每轮重建都会换掉产物文件名（vite 的 emptyOutDir + hash），
 * 而窗口要等这一轮跑完才 reload。那段窗口期里点开这一页，取到的是一个不存在的
 * 文件 —— 用户看到的就是「面板崩了，得手动重载」。lazyChunk 会先重试、再自己
 * 重载窗口，见 core/lazy-chunk.ts。
 */
const EmbeddedPanel = lazyChunk(() => import('./EmbeddedPanel'));
const SideTerminal = lazyChunk(() => import('./SideTerminal').then(mod => ({ default: mod.SideTerminal })));

/** 抽屉宽度的缺省与下限（拖动那个把手改的就是它，双击回默认） */
export const SIDE_W = 380;
export const SIDE_W_MIN = 240;

/** 落盘值夹一下：老存档里可能缺、也可能是被拖出来的怪数 */
export const paneWidth = (panel: Panel) => Math.max(SIDE_W_MIN, Math.round(panel.sideW ?? SIDE_W));

/*
 * 账本（sideTabsOf / sideActiveTab / paneViewOf / sideTabLabel / sidePatch）
 * 全在 ./side-tabs 里 —— ==这里不再留第二份实现==。
 * 上一次两处各写一遍的结果：file-open 只写老字段、这边只读数组，
 * 新点的文件被静默忽略（用户看到的“点了文件打不开”就是这么来的）。
 */
export { sideTabsOf, sideActiveTab, paneViewOf, sideTabLabel, sidePatch } from './side-tabs';
import { sideTabsOf, sideActiveTab, paneViewOf, sideTabLabel, sidePatch, withBrowserTab } from './side-tabs';

const IconFolder = () => (
  <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
    <path d="M2 4.2c0-.6.5-1.1 1.1-1.1h2.5c.3 0 .6.15.8.4l.7.9h5.8c.6 0 1.1.5 1.1 1.1v6.3c0 .6-.5 1.1-1.1 1.1H3.1c-.6 0-1.1-.5-1.1-1.1V4.2z" />
  </svg>
);

const IconTerminal = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <rect x="1.6" y="2.6" width="12.8" height="10.8" rx="1.6" />
    <path d="M4.2 6.4l2 1.6-2 1.6M7.6 9.9h3.2" />
  </svg>
);

/** 这块面板此刻能不能挂抽屉（挂件窗口里不挂：一整扇窗只有一块脸，没地方放） */
export function sideDockAllowed(panel: Panel, hostKey?: string): boolean {
  if (panel.widget) return false;
  if (panel.float) return false;
  if (hostKey && hostKey.startsWith('widget:')) return false;
  /*
   * ==嵌在右欄里的那一块，不是一个普通面板==：
   *   · 它不能自己再挂一条右欄 —— 那就是俄罗斯套娃，而且两层抽屉各占 22px 占位，
   *     380px 的欄里根本剩下不了多少地方；
   *   · 也不能在它里面再嵌第三块 —— 一条側欄只表达一层“旁边”。
   * 嵌入方（EmbeddedPanel）传的 hostKey 就是 `embedded:<id>`，这就是那道边界。
   */
  if (hostKey && hostKey.startsWith('embedded:')) return false;
  return true;
}

/** 抽屉占位宽度的那个 CSS 变量名（PanelSurface 里也会写一份） */
export const SIDE_VAR = '--side-w';

/** 侧栏的浏览器、文件树与本地终端入口。 */
export function SideDockHead({ panel, hostKey }: { panel: Panel; hostKey?: string }) {
  const open = paneViewOf(panel);
  if (!sideDockAllowed(panel, hostKey)) return null;
  const tabs = sideTabsOf(panel);
  const active = sideActiveTab(panel);
  const toggle = (kind: 'files' | 'terminal') => {
    const hit = tabs.find((x) => x.kind === kind);
    if (hit) {
      if (open === kind && active?.id === hit.id) {
        void api.panel.patch(panel.id, { sideView: undefined });
        return;
      }
      void api.panel.patch(panel.id, sidePatch(panel, tabs, hit.id));
      return;
    }
    const tab = { id: kind, kind };
    void api.panel.patch(panel.id, sidePatch(panel, [...tabs, tab], tab.id));
  };

  return (
    <span className='pane-head-btns'>
      <button
        type='button'
        className={`pane-head-btn${open === 'browser' ? ' is-on' : ''}`}
        aria-label={t('内置浏览器')}
        aria-pressed={open === 'browser'}
        title={t('内置浏览器')}
        onClick={(e) => {
          e.stopPropagation();
          const patch = open === 'browser' && active?.kind === 'browser'
            ? { sideView: undefined, sideTabs: tabs, sideActive: active.id }
            : withBrowserTab(panel);
          void api.panel.patch(panel.id, patch);
        }}
      >
        <IconGlobe />
      </button>
      <button
        className={`pane-head-btn${open === 'files' ? ' is-on' : ''}`}
        title={t('文件树')}
        onClick={(e) => {
          e.stopPropagation();
          toggle('files');
        }}
      >
        <IconFolder />
      </button>
      <button
        className={`pane-head-btn${open === 'terminal' ? ' is-on' : ''}`}
        title={t('终端')}
        onClick={(e) => {
          e.stopPropagation();
          toggle('terminal');
        }}
      >
        <IconTerminal />
      </button>
    </span>
  );
}

function fileTabKey(tab: SideTab): string {
  return JSON.stringify([tab.id, tab.file]);
}

export function SideDock({ panel, hostKey }: { panel: Panel; hostKey?: string }) {
  const open = paneViewOf(panel);
  const host = useRef<HTMLDivElement>(null);
  const workspace = useWorkspace()?.workspace;
  const tabs = sideTabsOf(panel);
  const active = sideActiveTab(panel);
  const filePositions = useMemo(() => new Map<string, SideFilePosition>(), [workspace, panel.id, panel.createdAt]);
  const activeFileKey = active?.kind === 'file' ? fileTabKey(active) : null;
  const getFilePosition = useCallback(() => {
    if (activeFileKey === null) return;
    let position = filePositions.get(activeFileKey);
    if (!position) {
      position = { top: 0, left: 0 };
      filePositions.set(activeFileKey, position);
    }
    return position;
  }, [filePositions, activeFileKey]);

  useLayoutEffect(() => {
    if (!filePositions.size) return;
    const openFiles = new Set(tabs.filter(tab => tab.kind === 'file').map(fileTabKey));
    for (const key of filePositions.keys()) {
      if (!openFiles.has(key)) filePositions.delete(key);
    }
  }, [filePositions, tabs]);

  /**
   * 这一次拖宽手势的收尾把手 —— 组件卸载时叫一次。
   *
   * 只挂 pointerup 收不住：触屏被系统手势打断（pointercancel）、指针捕获丢失、
   * 拖到一半切走窗口（blur）、抽屉被关掉（组件卸载）—— 这四条路径上 pointerup
   * 一次都不会来。少收一次，`--side-w` 就停在拖动中途那个宽度上、会话列宽钉子
   * 不撤、body 上的 is-resizing 一直在，之后布局和鼠标都还带着拖动逻辑。
   */
  const resizeCleanup = useRef<(() => void) | null>(null);
  /*
   * 依赖里带上 open：抽屉被收起来时 `<aside>` 就卸载了，可 SideDock 这个组件本身还活着 ——
   * 只挂 [] 的话那条路径上收尾一次都不会跑（残留还是在）。open 一换就收一次，最省事。
   */
  useEffect(() => () => resizeCleanup.current?.(), [open]);

  /**
   * ==给页签补真名==（只补一次，补完写盘）。
   *
   * 有两种页需要补：
   *   1. 老存档里的嵌入页只记了 `panel: <id>`，那时页签上写死一个「分身」；
   *   2. **更常见的一种**：名字是建页签那一刻写进 `label` 的，而那时插件还没学会
   *      提炼名字 —— 于是就写成「分身任务」这种空话。这里得把它当成"没名字"重取。
   *
   * 名字从哪儿取：先问 `panel:body` 拿面板标题；标题也是空话（老记录就这样），
   * 就从**任务账**里按面板 id 反查那一件的正文，用与会话流同一套规则
   * （`nameOfRow`）提炼。两条都拿不到就不动它，留着原样。
   *
   * 为什么不在渲染里现取：异步，页签会先闪一下旧名再变；而且那块面板一旦被回收，
   * 每次渲染都要白问主进程一遍。补完落盘，一次就够。
   *
   * ==必须放在上面那个 early return 之前==：hooks 的调用次序不能因为
   * `sideDockAllowed` 变假而少一个。依赖只认"哪几页还缺名"，别的页开关不触发它。
   */
  const needName = (x: SideTab) => x.kind === 'panel' && !!x.panel && isGenericName(String(x.label || ''));
  const missKey = tabs
    .filter(needName)
    .map((x) => String(x.panel))
    .join(',');
  useEffect(() => {
    if (!missKey) return;
    let alive = true;
    const ids = missKey.split(',');
    void (async () => {
      // 任务账一次就够：它按本面板给的清单里带着 title 与正文
      const tasks = await api.tasks.list(panel.id).catch(() => []);
      const rows = await Promise.all(ids.map(async (id) => {
        const body = await api.panel.body(id).catch(() => null);
        const title = String(body?.title || '');
        if (!isGenericName(title)) return [id, title] as const;
        const rec = tasks.find((x) => String(x.panelId) === id);
        const better = rec ? nameOfRow(String(rec.title || ''), String(rec.text || '')) : '';
        return [id, isGenericName(better) ? '' : better] as const;
      }));
      if (!alive) return;
      const got = new Map(rows.filter(([, name]) => name));
      if (!got.size) return;
      // 重新读一遍当前那几页：这一趟期间用户可能刚关掉一页，别把它写回来
      const next = sideTabsOf(panel).map((x) => (needName(x) && got.has(String(x.panel))
        ? { ...x, label: got.get(String(x.panel)) }
        : x));
      void api.panel.patch(panel.id, { sideTabs: next });
    })();
    return () => {
      alive = false;
    };
  }, [missKey, panel.id]);

  if (!sideDockAllowed(panel, hostKey)) return null;

  /**
   * 把一串页写回面板，**顺手把老三个字段同步成当前那一页**。
   *
   * 后者不是冗余：`panel.sideFile` 还被别的路读着（file-preview 插件就是拿它
   * 决定工作区外的文件放不放行）。只写 sideTabs 不写它，那一栏能看，但区外文件
   * 会一直 403。两份一起写，谁也不靠谁。
   */
  const writeTabs = (next: SideTab[], activeId?: string) => {
    const act = next.find((x) => x.id === (activeId || active?.id)) ?? next[next.length - 1] ?? null;
    void api.panel.patch(panel.id, sidePatch(panel, next, act?.id));
  };

  /** 关掉一页；关到一张不剩就把抽屉收起 */
  const closeTab = (id: string) => {
    const gone = tabs.find((x) => x.id === id);
    const next = tabs.filter((x) => x.id !== id);
    /*
     * ==终端页关掉 = 那个 shell 也收掉==。
     *
     * 切换页签时保留终端进程。关闭终端页签时结束其进程树，
     * 防止用户退出页签后进程仍留在系统中。
     */
    if (gone?.kind === 'terminal') void api.term.close(panel.id).catch(() => {});
    if (!next.length) {
      void api.panel.patch(panel.id, { sideTabs: [], sideActive: undefined, sideView: undefined });
    } else {
      writeTabs(next, panel.sideActive === id ? next[next.length - 1].id : panel.sideActive);
    }
    /*
     * ==关掉这一页 = 不再看它，不等于叫停它==。
     *
     * 关闭子代理页签只移除这个查看入口。调用 chat:stop 会中断运行，
     * 调用 panel.close 则可能回收派生会话，其历史依照 isDerivedPanel 不会另存归档。
     *
     * 侧栏这一页只是**一个看它的窗口**，它自己那块面板（hidden 的）该活多久
     * 由派它出来的那一方决定。所以这里一个字节都不动它：页签摘掉就完了，
     * 面板还在面板表里、那一轮照常跑，结算通知照常推回父面板；
     * 想再看它，点会话流里那一行（ChatDock 的 SubAgentStrip）就能重新挂回来。
     *
     * 真要结束它，那是**关掉那块面板本身**（停它的按钮、任务清单里的取消），
     * 不是关一页视图。
     */
  };

  /**
   * 拖抽屉左缘改宽度。
   *
   * 拖动中只写 CSS 变量（不写盘、不走 React）：每动一下就 patch 一次面板，
   * 主进程会把整棵树广播回来 —— 拖个边把界面刷上百遍，正是"拖一下卡一下"的来源。
   * 松手才落一次 `sideW`。
   */
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const shell = (e.currentTarget as HTMLElement).closest('.panel-surface') as HTMLElement | null;
    if (!shell) return;
    // 上一笔还没收就再来一回（几乎只有连点两下把手）：先把上一笔彻底收了
    resizeCleanup.current?.();
    const pointerId = e.pointerId;
    let finished = false;
    const rect = shell.getBoundingClientRect();
    const k = zoomScale(shell) || 1;
    /** 按下那一刻的宽度 —— 取消 / 被中断时要退回的就是它 */
    const startW = paneWidth(panel);
    document.body.classList.add('is-resizing');
    document.body.classList.add('is-pane-resizing');
    // 拖这一栏的时候面板跟着变宽变窄 —— 会话列宽里含 calc(100% - 44px)，
    // 容器一变，屏幕上每一条消息都要重新折行一次。钉住列宽，松手再放（见 ui/col-pin.ts）。
    const pin = pinCol(shell);

    /*
     * ==真实布局跟手，但消息不重排==。
     *
     * 每帧改 --side-w（那一栏宽度）本身很便宜。贵的是**跟着一起变**的东西：
     * 会话列宽 --col-w 里含 calc(100% - 44px)，容器一变，屏幕上每一条消息
     * 都要重新折行一次 —— 几百条 × 每秒上百帧，那就是「拖一下卡成幻灯片」。
     *
     * 所以按下先用 pinCol() 把列宽钉在眼下的像素值上：拖动中只有这一栏在动，
     * 消息保持原折行；松手撤钉、按最终宽度重排一次。
     *
     * 这样用户看到的是真边界在跟手，不是一条替身线。
     */
    let w = startW;
    let raf = 0;
    const paint = () => {
      raf = 0;
      shell.style.setProperty('--side-w', `${w}px`);
      // 右栏拖到很宽时会话区可能比钉子还窄，那一小段才把钉子压下来（正常范围里不触发）
      pin.clamp(rect.width / k - w);
    };
    /**
     * 这一次手势的收尾。**所有退出路径都走它**，而且它自己幂等（进来先看 finished）。
     *
     * keep = true 是正常松手：把宽度落在 `sideW` 上一次盘。
     * keep = false 是取消 / 被打断 / 卸载：把 `--side-w` 退回按下那一刻的值、
     *   撤钉、撤 rAF、摘掉 body 上那两个 class，**一个字不写盘**。
     */
    const end = (keep: boolean) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('lostpointercapture', lost, true);
      window.removeEventListener('blur', blur);
      if (resizeCleanup.current === onUnmount) resizeCleanup.current = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      pin.release();
      document.body.classList.remove('is-resizing');
      document.body.classList.remove('is-pane-resizing');
      if (keep) {
        // 到这里才真正改宽度 —— 一次，不是每帧一次
        void api.panel.patch(panel.id, { sideW: w });
      } else {
        // 撤回未确认的预览：宽度回到拖动前那个值，React 下次写不写都对得上
        shell.style.setProperty('--side-w', `${startW}px`);
      }
    };
    const move = (ev: PointerEvent) => {
      // 只认**按下那一根针**：别的窗口 / 别的触点正在拖，不归这一段管
      if (ev.pointerId !== pointerId) return;
      const raw = (rect.right - ev.clientX) / k;
      const max = Math.max(SIDE_W_MIN, (rect.width / k) * 0.8);
      w = Math.round(Math.max(SIDE_W_MIN, Math.min(max, raw)));
      if (!raf) raf = requestAnimationFrame(paint);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end(true);
    };
    /** 触屏被系统手势打断 / 指针被抢走 —— pointerup 不会来了，按取消收 */
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end(false);
    };
    /** 指针捕获丢了（含 window 没了、DOM 重排把元素挪走）→ 也按取消收 */
    const lost = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end(false);
    };
    /** 拖到一半切走窗口 / 失焦：pointerup 收不到，按取消收 */
    const blur = () => end(false);
    /** 卸载时走的这一份：只收尾，不碰别的（幂等靠 finished） */
    const onUnmount = () => end(false);

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    // lostpointercapture 不冒泡 —— 只有挂在捕获阶段才收得到
    window.addEventListener('lostpointercapture', lost, true);
    window.addEventListener('blur', blur);
    resizeCleanup.current = onUnmount;
    // 按下先按在当下这个宽度上，免得第一帧跳一下
    paint();
  };

  return (
    <>
      {/*
        ==入口搬到那一栏的顶上，竖轨去掉了==。
        以前这道竖轨钉在会话区右边（22px，后来 36px），图标垂直居中 —— 白占一列宽，
        而且跟"右边是另一个区域"这个意思打架。现在三个开关并进抽屉头栏，跟页签同一行；
        抽屉没开的时候它们根本不渲染，会话区该多宽就多宽。
      */}

      {open && (
        <aside className='pane-drawer' ref={host}>
          <div className='pane-drawer-head'>
            {/*
              每个已打开的内容各有一个页签。页签不收缩，超出宽度时由
              .pane-drawer-tabs 横向滚动，保留可识别的标题。
            */}
            <div className='pane-drawer-tabs'>
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  className={`pane-tab${active?.id === tab.id ? ' is-on' : ''}`}
                  onClick={() => writeTabs(tabs, tab.id)}
                  /*
                   * ==中键 = 关这一页==，跟左边标签栏（dock/DockTree 的 .tab）同一条规矩：
                   * 左键切页、中键关页、✕ 也关页。主标签栏早就这么干了，这一栏以前只能
                   * 去够那个小小的 ✕，页开多了就难受。
                   *
                   * 只用 pointerdown：中键不产生 click，等 click 是等不到的；
                   * 而且按下当场就要挡住 Chromium 的自动滚动（不挡的话会在页签栏上出现
                   * 一个滚动光标，松手还可能滚一屏）。
                   */
                  onPointerDown={(e) => {
                    if (e.button !== 1) return;
                    e.preventDefault();
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                  onAuxClick={(e) => {
                    if (e.button !== 1) return;
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  title={`${tab.kind === 'file' ? String(tab.file || '') : tab.kind === 'browser' ? tab.url || t('浏览器') : sideTabLabel(tab)}\n${t('中键关闭这一页')}`}
                >
                  <span className='pane-tab-name'>{tab.kind === 'browser' ? t('浏览器') : sideTabLabel(tab)}</span>
                  {/*
                    ✕ 关闭当前页签。双击把手或点击尾部可收起侧栏。
                  */}
                  <span
                    className='pane-tab-x'
                    role='button'
                    title={t('关掉这一页')}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
                    }}
                  >
                    ✕
                  </span>
                </button>
              ))}
            </div>
            {/*
              照着这一栏一格一格关太慢时的出口：一次关掉**看得见的那些文件页**。
               浏览器、文件树、终端和分身保留。
              只剩一页时它不出现 —— 那时页签上那个 ✕ 就够了。
            */}
            {tabs.filter((x) => x.kind === 'file').length > 1 && (
              <button
                className='pane-tab-clear'
                title={t('关掉这一栏里所有的文件页')}
                onClick={() => {
                  const keep = tabs.filter((x) => x.kind !== 'file');
                  writeTabs(keep, keep[keep.length - 1]?.id);
                }}
              >
                {t('清理')}
              </button>
            )}
          </div>

          <div className='pane-drawer-body'>
            {active?.kind === 'file' ? (
              <SideFile
                key={activeFileKey}
                file={String(active.file || '')}
                panelId={panel.id}
                getScrollPosition={getFilePosition}
                onOpenPanel={(p) => void openInViewer(p, panel.id)}
              />
            ) : active?.kind === 'browser' ? (
              <BrowserView panelId={panel.id} tabId={active.id} url={active.url} compact />
            ) : active?.kind === 'terminal' ? (
              /*
               * 终端页：进程按**面板 id** 记账（见 main/terminal.ts），
               * 所以切页签回来还是同一个 shell —— 这一页关掉才收进程（见 closeTab）。
               */
              <React.Suspense fallback={<div aria-busy="true" />}>
                <SideTerminal key={active.id} panelId={panel.id} />
              </React.Suspense>
            ) : active?.kind === 'panel' ? (
              <React.Suspense fallback={<div>{t('正在取回它的对话…')}</div>}>
                <EmbeddedPanel panelId={String(active.panel || '')} />
              </React.Suspense>
            ) : (
              <FileTree
                from={panel.id}
                browseKey={JSON.stringify(['drawer', hostKey, panel.id, panel.createdAt, active?.id])}
              />
            )}
          </div>

          {/* 抽屉左缘那道线 ==就是拖动把手==：竖轨撤掉之后，它是两块之间唯一的可视边界，
              用户看着它拖，鼠标就一定进得来。双击回到默认宽度。 */}
          <div
            className='pane-drawer-grip'
            title={t('拖动改宽度，双击恢复默认')}
            onPointerDown={startResize}
            onDoubleClick={() => void api.panel.patch(panel.id, { sideW: SIDE_W })}
          />
        </aside>
      )}
    </>
  );
}
