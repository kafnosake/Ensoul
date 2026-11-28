import React, { useEffect, useState } from 'react';
import type { Panel } from '../../shared/types';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { useWorkspace } from '../core/useWorkspace';
import { PanelSurface } from './PanelSurface';

/**
 * 把**另一块面板**画在右侧那一栏里。
 *
 * 子代理等后台面板打开在现有面板的右栏，避免更改停靠布局。
 *
 * ── 为什么不能只读 ws.panels ──────────────────────────────────────────
 *
 * ==子代理面板天生是 hidden（后台）的==，而 publicState 的广播里**后台面板不进布局、
 * 正文也不进广播**（见 store.publicState：摘要是给侧栏数未读用的，而 hidden 面板
 * 在面板表里但没进任何树）。所以只在 ws.panels 里找，永远找不到它 ——
 * 表现就是侧栏里一行「这块面板已经不在了」，明明它正在旁边跑。
 *
 * 正确做法：先看广播快照（已在布局里的面板这里有）；没有再直接问主进程要
 * `panel:body`（那条路读的是 panelFull，不筛 hidden）。两条都拿不到，才是真没了。
 *
 * ── 另外两件必须处理的事 ──────────────────────────────────────────────
 *
 * 1. **不能再给它挂抽屉**。被嵌入的那块自己也是 PanelSurface，它要是在侧栏里
 *    再长一条右栏，就成了俄罗斯套娃。所以把它的侧栏字段清掉再画。
 * 2. **对话要自己补正文**。广播里只有摘要（正文十几 MB 每帧都拖着走，那是卡顿的根），
 *    但这里拿到的是 body 的完整对象，所以不用再走 hydratePanel。
 */
export default function EmbeddedPanel({ panelId }: { panelId: string }) {
  const ws = useWorkspace();
  const [fetched, setFetched] = useState<Panel | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing'>('loading');

  /* 广播里有的（在布局里的面板）直接用它，省一次 IPC */
  const fromWs = ws?.panels?.[panelId];
  const panel = fromWs ?? fetched;

  useEffect(() => {
    // 广播里已经带着它了，不用再问
    if (fromWs) {
      setState('ready');
      return;
    }
    let alive = true;
    setState('loading');
    setFetched(null);
    api.panel
      .body(panelId)
      .then((full) => {
        if (!alive) return;
        if (full) {
          setFetched(full);
          setState('ready');
        } else {
          setState('missing');
        }
      })
      .catch(() => {
        if (alive) setState('missing');
      });
    return () => {
      alive = false;
    };
  }, [panelId, fromWs ? 'ws' : 'ipc']);

  if (state === 'missing') {
    return (
      <div className="side-panel-blank">
        <div>{t('这块面板已经不在了')}</div>
        <div className="side-panel-blank-note">{t('它可能被关掉或删除了。')}</div>
      </div>
    );
  }

  if (!panel || state === 'loading') {
    return (
      <div className="side-panel-blank">
        <div>{t('正在取回它的对话…')}</div>
      </div>
    );
  }

  /*
   * 拿掉这几样再画：它此刻住在**旁边**，不是一块独立面板 ——
   *   · sideTabs / sideView —— 免得在侧栏里再长一条侧栏
   *   · float / widget      —— 那些是"独立成窗"的标记，这里一律不认
   */
  const inner: Panel = {
    ...panel,
    sideTabs: [],
    sideView: undefined,
    sideActive: undefined,
    float: undefined,
    widget: undefined,
  } as Panel;

  return (
    <div className="side-panel-host">
      <PanelSurface panel={inner} hostKey={`embedded:${panelId}`} />
    </div>
  );
}
