import React from 'react';
import { BUILTIN_KINDS, type Panel } from '../../shared/types';
import { preloadPanelFace } from '../panel/pluginPanels';
import { api } from '../core/api';
import { useWorkspace, hydratePanel, workspaceNow } from '../core/useWorkspace';
import { PanelSurface } from '../panel/PanelSurface';
import { t } from '../core/i18n';

/**
 * 「把这一块面板单独渲染出来」的那扇窗（mode=shot，见 main/shot.ts）。
 *
 * ── 它解决的是哪件事 ────────────────────────────────────────────────────
 *
 * 停靠树只挂载活动面板。截取后台面板时，通过独立窗口渲染目标面板，
 * 由主进程调用 capturePage，避免切换当前布局。
 *
 * ── 三条边界 ───────────────────────────────────────────────────────────
 *
 *   1. **这扇窗用户永远看不见**：主进程把它摆到屏幕外且 show:false。所以这里
 *      **不许**为了"画得准"去请求 show / 改尺寸 / 抢焦点。
 *   2. **画完必须举手**（`api.shot.ready()`）。主进程就是靠这一句决定什么时候截的 ——
 *      它自己数秒数会两头不讨好：快了截到半块、慢了白等。画的过程中任何异常走
 *      `api.shot.fail()`，主进程把原话带回去（不然界面那边只会看到"超时"）。
 *   3. **这里不订阅、不改任何状态**：只读这份快照、只画这一块。它在几秒后就被销毁，
 *      留下任何副作用（改激活面板、写 patch）都是给用户埋雷。
 */

/** 等这些图（面板里的缩略图、图标）画完再举手 —— 截到一排裂图比截不到更糟 */
const IMAGES_MS = 2500;

function waitImages(root: Element | null): Promise<void> {
  if (!root) return Promise.resolve();
  const pending = [...root.querySelectorAll<HTMLImageElement>('img')].filter((el) => !el.complete);
  if (!pending.length) return Promise.resolve();
  return new Promise((resolve) => {
    let done = 0;
    const finish = () => {
      done += 1;
      if (done >= pending.length) resolve();
    };
    for (const el of pending) {
      el.addEventListener('load', finish, { once: true });
      el.addEventListener('error', finish, { once: true });
    }
    // 有的图会卡在"永远不触发 load"的状态（远端 404 挂住）：给它一个上限，别把截图拖到超时
    setTimeout(resolve, IMAGES_MS);
  });
}

function bodyIncomplete(panel: Panel | undefined): boolean {
  return (panel?.summary?.count ?? 0) > (Array.isArray(panel?.chat) ? panel.chat.length : 0);
}

export function ShotShell({ panelId, catalog }: { panelId: string; catalog: Promise<number> }) {
  const ws = useWorkspace();
  const host = React.useRef<HTMLDivElement | null>(null);
  const announced = React.useRef(false);
  const bodyRequest = React.useRef<{ panelId: string; result: ReturnType<typeof hydratePanel> }>();
  const failShot = React.useCallback((error: unknown) => {
    if (announced.current) return;
    announced.current = true;
    api.shot?.fail(error instanceof Error ? error.message : String(error || t('渲染出错')));
  }, []);

  /** 这块要么是 chat（会话本身就是正文），要么是别的面板；只有后者才谈得上"要不要会话框" */
  const raw = ws?.panels?.[panelId];
  const kind = raw?.kind;
  // ebot 的正文由 PanelSurface 直接渲染，不需要加载同名插件的界面。
  const isChatKind = kind === 'chat' || kind === 'ebot';
  const [loadedKind, setLoadedKind] = React.useState<string>();
  const waitForFace = !!kind && !isChatKind && !(BUILTIN_KINDS as readonly string[]).includes(kind) && loadedKind !== kind;
  React.useEffect(() => {
    if (!kind || !waitForFace) return;
    let active = true;
    void catalog.then(() => {
      const face = preloadPanelFace(kind);
      if (!face) throw new Error(`${t('未知的面板类型：')}${kind}`);
      return face;
    }).then(() => {
      if (active) setLoadedKind(kind);
    }, error => {
      if (active) failShot(error);
    });
    return () => { active = false; };
  }, [kind, catalog, waitForFace, failShot]);
  const wantChat = new URLSearchParams(location.search).get('shotChat') !== '0' || isChatKind;

  // 只截主体时不读隐藏的会话；需要正文时先等它到齐，再挂载消息列。
  const needBody = (isChatKind || Boolean(wantChat && raw?.look.showChat)) && bodyIncomplete(raw);

  /** 等到正文进了最新快照，再从该次提交等字体、图片和合成帧。 */
  React.useEffect(() => {
    if (!raw || waitForFace || announced.current) return;
    let dead = false;
    void (async () => {
      try {
        if (needBody) {
          if (bodyRequest.current?.panelId !== panelId) {
            bodyRequest.current = { panelId, result: hydratePanel(panelId) };
          }
          await bodyRequest.current.result;
          if (dead) return;
          const latest = workspaceNow()?.panels[panelId];
          if (latest && bodyIncomplete(latest)) {
            failShot(`${t('正文读不出来：')}${latest.title}`);
          }
          // 快照变完整会启动新的一轮，在真实消息列提交后再回执。
          return;
        }
        await document.fonts?.ready?.catch?.(() => undefined);
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        await waitImages(host.current);
        // 再让一帧：图片解码完成到真正上屏之间还有一次合成
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        if (dead || announced.current || raw !== workspaceNow()?.panels[panelId]) return;
        announced.current = true;
        api.shot?.ready();
      } catch (error) {
        if (!dead) failShot(error);
      }
    })();
    return () => {
      dead = true;
    };
  }, [raw, panelId, needBody, waitForFace, failShot]);

  /**
   * 面板类型自己的脸崩了（插件写坏了）—— 主进程在等一句"好了"，等不到只能超时。
   * 这里把原话提前报回去，错误信息才有内容。
   */
  React.useEffect(() => {
    const onErr = (e: ErrorEvent) => failShot(e.error ?? e.message);
    window.addEventListener('error', onErr);
    return () => window.removeEventListener('error', onErr);
  }, [failShot]);

  /**
   * 「快照到了、里头没有这块面板」= 它已经被关掉了。
   * 等主进程超时太委屈（用户要多等十几秒才拿到一句"超时"），把原话直接报回去。
   * 必须写在 hook 里：渲染体里调副作用在 React 里是未定义行为。
   */
  const missing = Boolean(ws) && !raw;
  React.useEffect(() => {
    if (missing) failShot(t('这块面板不在快照里（大概已经关掉了）'));
  }, [missing, failShot]);

  if (!ws || waitForFace || needBody) {
    // 快照或正文还在读取时只保留窗口底色。
    return <div className="shot-shell" ref={host} />;
  }
  if (!raw) {
    return <div className="shot-shell shot-blank">{t('这块面板不在快照里')}</div>;
  }

  /**
   * 非会话面板的"无会话框"版本：**改的是这一份副本的 look，不是面板本身**。
   * 真面板的 showChat 一个字节都没动 —— 这里改到 WS 上，用户的界面会跟着变。
   */
  const panel: Panel = wantChat ? (raw as Panel) : { ...(raw as Panel), look: { ...raw.look, showChat: false } };

  return (
    <div className="shot-shell" ref={host}>
      <PanelSurface panel={panel} hostKey={`shot:${panelId}`} onRenderError={failShot} />
    </div>
  );
}
