import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { useWorkspace, workspaceNow } from '../core/useWorkspace';
import { readFileTextPreview, errorText, missingFileHandler, type FileTextPreview } from '../ui/file-text-preview';
import { FileFindBar, type FileMatch } from '../ui/FileFindBar';
import { IconSearch } from '../ui/icons';
import { zoomScale } from '../ui/zoom-space';
import { isImeComposing } from './chat/imeKeys';
import { fileUrl, isImagePath, isTextPreviewPath, isVideoPath, mediaSrcOf, nameOf, observeSideTextRead, useServiceBase } from '../ui/file-open';

/**
 * 右侧那一栏里**正在看的那个文件**。
 *
 * ── 它是干什么的 ──────────────────────────────────────────────────────
 *
 * 在当前面板的右栏查看文件，关闭该页后会话区恢复原有宽度。
 *
 * ── 支持的文件类型 ───────────────────────────────────────────────────────
 *
 *   · 图       直接铺（`file://` 就够，`<img>` 是唯一豁免 CORS 的一种）
 *   · 视频     就地播，拖进度条是真的（地址见下面那段"为什么不能只用 file://"）
 *   · 音频     就地放，带倍速
 *   · 全景图   球面里转着看（等距柱状 2:1 那种），可一键切回平铺
 *   · 3D 模型  这一栏里塞不下那套渲染器 → 直接让上层开专用查看器面板
 *   · 文本     按行号画
 *
 * ── 为什么视频不走 `file://` ───────────────────────────────────────────
 *
 * `<video>` 拖进度条要 206 分段响应。裸 `file://` 在 Electron 的 file:// 页面里
 * 时灵时不灵（取决于 webSecurity 与协议处理），而 `plugins/file-preview` 已经起了
 * 一个**只读 + Range** 的本地服务，令牌与工作区边界都在那一侧。所以这里优先走它，
 * 拿不到服务地址（插件没启用 / 还没起来）才退回 `file://` —— 能播就先播，
 * 别为了"服务没起来"让人什么都看不了。
 *
 * 服务地址在 `.ensoul/state/file-preview.json`（插件写、这里读）。
 * **要轮询**：插件一热重载就换端口换令牌，手里那份立刻作废，
 * 而浏览器对死端口只报一句 `Failed to fetch`，什么都不说。
 *
 * 文本预览沿用主进程的 300 KB 上限和只读状态。查找使用预览实际显示的正文。
 */

/** 音频 —— 这一栏里就地播（视频见 file-open 的 isVideoPath） */
const AUDIO_EXT = /\.(mp3|wav|wave|ogg|oga|opus|flac|m4a|aac|weba)$/i;
/** 3D 模型 —— 这一栏里不渲染，交给专用查看器面板 */
const MODEL_EXT = /\.(glb|gltf|obj|stl|ply|fbx)$/i;
/** 文件名像全景的（只是提示，用户可以手动切） */
const PANO_NAME = /(pano|panorama|equirect|spherical|360|skybox|全景|球面)/i;

/* 服务地址那套（useServiceBase / svcUrl / mediaSrcOf）已收在 ui/file-open 里 ——
   ==这里不再留第二份==：两处各读一遍状态文件，插件一重载就有一边指向死端口。 */

interface ResolvedFile {
  source: string;
  target: string;
  error?: string;
}

interface TextPreview extends FileTextPreview {
  file: ResolvedFile;
}

interface PreviewLine {
  offset: number;
  text: string;
}

interface PreviewFind {
  preview: TextPreview;
  match: FileMatch | null;
  initialQuery?: string;
  initialOffset?: number;
}

function previewFindSeed(code: HTMLElement | null, viewport: HTMLElement | null, lines: readonly PreviewLine[]): Pick<PreviewFind, 'initialQuery' | 'initialOffset'> {
  if (!code || !viewport) return {};
  const selection = code.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return {};

  const range = selection.getRangeAt(0);
  const node = range.startContainer;
  if (node.nodeType !== 3 || node !== range.endContainer) return {};
  const content = node.parentElement;
  const row = content?.parentElement;
  if (!content?.classList.contains('sf-lc') || content.firstChild !== node || row?.parentElement !== code) return {};

  const line = lines[Array.prototype.indexOf.call(code.children, row)];
  const { startOffset, endOffset } = range;
  if (!line || endOffset > line.text.length || endOffset - startOffset > 256) return {};
  const initialQuery = line.text.slice(startOffset, endOffset);
  if (!initialQuery.trim()) return {};

  const frame = viewport.getBoundingClientRect();
  const visible = Array.from(range.getClientRects()).some(rect =>
    rect.top < frame.bottom && rect.bottom > frame.top && rect.left < frame.right && rect.right > frame.left,
  );
  return visible ? { initialQuery, initialOffset: line.offset + startOffset } : {};
}

function lineAt(lines: readonly PreviewLine[], offset: number): number {
  let lo = 0;
  let hi = lines.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].offset <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Mark the actual text nodes so the browser's selection and copied text stay intact. */
function revealMatch(viewport: HTMLElement, code: HTMLElement, lines: readonly PreviewLine[], match: FileMatch) {
  const first = lineAt(lines, match.start);
  const last = lineAt(lines, match.end - 1);
  const row = code.children[first];
  if (!row) return;

  const ranges: Range[] = [];
  for (let i = first; i <= last; i++) {
    const line = lines[i];
    const start = Math.max(0, match.start - line.offset);
    const end = Math.min(line.text.length, match.end - line.offset);
    const node = code.children[i]?.lastElementChild?.firstChild;
    if (!node || start >= end) continue;
    const range = code.ownerDocument.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    ranges.push(range);
  }

  const top = ranges[0]?.getClientRects()[0]?.top ?? row.getBoundingClientRect().top;
  viewport.scrollTop += (top - viewport.getBoundingClientRect().top) / zoomScale(viewport) - Math.min(40, viewport.clientHeight * 0.2);

  const name = 'side-file-find-match';
  const registry = globalThis.CSS?.highlights;
  if (!ranges.length || !registry || typeof Highlight === 'undefined') {
    row.classList.add('is-find-line');
    return () => row.classList.remove('is-find-line');
  }
  const highlight = registry.get(name) ?? new Highlight();
  for (const range of ranges) highlight.add(range);
  registry.set(name, highlight);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size && registry.get(name) === highlight) registry.delete(name);
  };
}

export interface SideFilePosition {
  top: number;
  left: number;
}

export function SideFile({
  file,
  panelId,
  getScrollPosition,
  onOpenPanel,
  onClose,
}: {
  file: string;
  /**
   * 这一栏长在哪块面板上。
   *
   * ==它不是拿来拼路径的，是拿去换权限的==：主进程的完全权限 / 创造模式按会话算，
   * 少了它，这块面板再怎么开着完全权限，右栏点开工作区外的文件（比如这份软件
   * 自己的源码）也只会得到一句"越出工作区"。见 preload 的 fs 那段。
   */
  panelId?: string;
  getScrollPosition?(): SideFilePosition | undefined;
  onOpenPanel(path: string): void;
  /** 收起这一栏（不是清文件）—— 看完就收，会话区自己弹回原来的宽度 */
  onClose?(): void;
}) {
  const abs = String(file || '').trim();
  const workspace = useWorkspace()?.workspace;
  const [retry, setRetry] = useState(0);
  const source = JSON.stringify([workspace, panelId, abs, retry]);
  const [result, setResult] = useState<TextPreview | null>(null);
  const [find, setFind] = useState<PreviewFind | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const code = useRef<HTMLDivElement>(null);
  /** 全景还是平铺 —— 缺省按文件名猜，用户可以手动扳 */
  const [pano, setPano] = useState<boolean | null>(null);
  /**
   * 这张图**加载失败**了没有。
   *
   * 通过 onError 显示错误提示和完整路径，便于排查缺失文件或省略路径。
   */
  const [imgErr, setImgErr] = useState(false);

  /**
   * 这一栏真正要读/显示的那个路径。
   *
   * ==为什么不是直接拿 `abs`==：右栏拿到的常常是一条**相对样子**的路径
   * （`scripts/audit-plugins.js`、`src/main/index.ts`）。按工作区拼出来，
   * 是一个根本不存在的文件 —— 而它说的其实是**这份软件自己**里面那个。
   * 落点跟 agent 的 search/grep 用同一条规矩，那份规矩在主进程里
   * （fsapi.resolveOpenTarget），这里只认它给的答案。
   *
   * 第一帧先按原样画（问主进程要一次 IPC），问回来就换 —— 不会闪，
   * 因为相对路径那条本来就显示不出来。
   */
  const [resolved, setResolved] = useState<ResolvedFile | null>(null);
  useEffect(() => {
    if (!abs) return;
    let dead = false;
    const finish = (target: string, error?: string) => {
      if (!dead && workspaceNow()?.workspace === workspace) setResolved({ source, target, error });
    };
    async function resolveFile() {
      try {
        const value = await api.fs.resolve?.(abs, panelId);
        finish(value?.path || abs, value?.error);
      } catch (error) {
        finish(abs, missingFileHandler(error, 'fs:resolve') ? undefined : errorText(error));
      }
    }
    void resolveFile();
    return () => { dead = true; };
  }, [abs, panelId, workspace, source]);
  const resolvedFile = resolved?.source === source ? resolved : null;
  const target = resolvedFile?.target || abs;

  const isImg = isImagePath(target);
  const isVideo = isVideoPath(target);
  const isAudio = AUDIO_EXT.test(target);
  const isModel = MODEL_EXT.test(target);
  const isText = isTextPreviewPath(target);
  const asPano = isImg && (pano ?? PANO_NAME.test(nameOf(target)));
  const svc = useServiceBase(asPano || isVideo || isAudio);

  // 换了文件就把"全景/平铺"的手动选择清掉，重新按名字猜
  useEffect(() => {
    setPano(null);
    setImgErr(false);
  }, [source, target]);

  /** 媒体地址：服务在就走服务，不在就退回 file://（图永远走 file://，它不受 CORS 管） */
  const mediaSrc = !target ? '' : mediaSrcOf(svc, target);

  useEffect(() => {
    if (!resolvedFile || !isText || resolvedFile.error !== undefined) return;
    let dead = false;
    const file = resolvedFile;
    const current = () => !dead && workspaceNow()?.workspace === workspace;
    void readFileTextPreview(file.target, panelId, workspace, current).then(preview => {
      if (!preview || !current()) return;
      const text = preview.state === 'ok' ? preview.text.replace(/\r\n?/g, '\n') : preview.text;
      setResult({ file, state: preview.state, text });
    });
    return () => { dead = true; };
  }, [resolvedFile, isText, panelId, workspace]);

  const preview = result?.file === resolvedFile ? result : null;
  const state = resolvedFile?.error !== undefined ? 'fail' : preview?.state ?? 'loading';
  const err = resolvedFile?.error ?? preview?.text ?? '';
  const text = state === 'ok' ? err : '';
  const searchable = preview?.state === 'ok' && Boolean(text);
  const findOpen = searchable && find?.preview === preview;
  const match = findOpen ? find.match : null;

  useEffect(() => setFind(null), [source]);

  const lines = useMemo(() => {
    const result: PreviewLine[] = [];
    let offset = 0;
    for (const line of text.split('\n')) {
      result.push({ offset, text: line });
      offset += line.length + 1;
    }
    return result;
  }, [text]);

  const codeView = useMemo(() => (
    <div className="sf-code" ref={code}>
      {lines.map((line, index) => (
        <div className="sf-line" key={index}>
          <span className="sf-ln">{index + 1}</span>
          <span className="sf-lc">{line.text || ' '}</span>
        </div>
      ))}
    </div>
  ), [lines]);

  useLayoutEffect(() => {
    const node = viewport.current;
    if (state !== 'ok' || !node || !code.current) return;
    const position = getScrollPosition?.();
    if (!position) return;
    node.scrollTop = Math.min(position.top, Math.max(0, node.scrollHeight - node.clientHeight));
    node.scrollLeft = Math.min(position.left, Math.max(0, node.scrollWidth - node.clientWidth));
    // Snapshot the mounted viewport, including its last scroll before a tab switch.
    return () => {
      position.top = node.scrollTop;
      position.left = node.scrollLeft;
    };
  }, [state, preview, getScrollPosition]);

  useLayoutEffect(() => {
    if (match && viewport.current && code.current) return revealMatch(viewport.current, code.current, lines, match);
  }, [match, lines]);

  // A waiting link can be delivered during subscription, after scroll restoration.
  useLayoutEffect(() => {
    const node = viewport.current;
    const body = code.current;
    if (!workspace || !panelId || preview?.state !== 'ok' || !node || !body) return;

    let active = true;
    let marked: Element | undefined;
    const stop = observeSideTextRead(workspace, panelId, preview.file.target, line => {
      if (!active || !Number.isSafeInteger(line) || line < 1) return;
      const row = body.children[Math.min(line, body.children.length) - 1];
      if (!row) return;
      if (marked !== row) {
        marked?.classList.remove('is-reference-line');
        row.classList.add('is-reference-line');
        marked = row;
      }

      const frame = node.getBoundingClientRect();
      const target = row.getBoundingClientRect();
      if (target.top < frame.top || target.bottom > frame.bottom) {
        node.scrollTop += (target.top - frame.top) / zoomScale(node);
      }
    });
    return () => {
      active = false;
      stop();
      marked?.classList.remove('is-reference-line');
    };
  }, [workspace, panelId, preview]);

  function openFind() {
    if (!searchable) return;
    if (!findOpen) {
      setFind({ preview, match: null, ...previewFindSeed(code.current, viewport.current, lines) });
      return;
    }
    const input = root.current?.querySelector<HTMLInputElement>('.file-find-bar input');
    input?.focus({ preventScroll: true });
    input?.select();
  }

  function onFindKey(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!searchable || event.defaultPrevented || isImeComposing(event)) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f') return;
    event.preventDefault();
    event.stopPropagation();
    openFind();
  }

  if (!abs) {
    return (
      <div className="sf-empty">
        <div className="sf-empty-title">{t('这一栏是空的')}</div>
        <div className="sf-empty-note">{t('在对话里点一个文件或一张图，它就会在这儿打开。')}</div>
      </div>
    );
  }

  /** 名字像全景，或者用户自己扳过去了 */

  return (
    <div className="sf" ref={root} onKeyDown={onFindKey}>
      <div className="sf-head">
        <span className="sf-name" title={target}>
          {nameOf(target)}
        </span>
        <span className="sf-gap" />
        {searchable && (
          <button
            type="button"
            className="sf-btn sf-find"
            title={t('在文件内查找')}
            aria-label={t('在文件内查找')}
            aria-expanded={findOpen}
            onClick={openFind}
          ><IconSearch /></button>
        )}
        {isImg && (
          <button
            className={'sf-btn' + (asPano ? ' is-primary' : '')}
            title={t('等距柱状全景（2:1）就切到球面里转着看；普通图切回平铺')}
            onClick={() => setPano(!asPano)}
          >
            {asPano ? t('平铺') : t('全景')}
          </button>
        )}
        {!isImg && (
          <button className="sf-btn" title={t('在查看器面板里打开')} onClick={() => onOpenPanel(target)}>
            {t('单独打开')}
          </button>
        )}
        {onClose && (
          <button className="sf-btn sf-x" title={t('收起这一栏')} onClick={onClose}>
            ✕
          </button>
        )}
      </div>

      {findOpen && (
        <FileFindBar
          text={text}
          initialQuery={find?.initialQuery}
          initialOffset={find?.initialOffset}
          onMatch={match => setFind(current => current?.preview === preview ? { ...current, match } : current)}
          onClose={() => {
            setFind(null);
            viewport.current?.focus({ preventScroll: true });
          }}
        />
      )}

      <div className="sf-body" ref={viewport} tabIndex={searchable ? 0 : undefined}>
        {state === 'fail' ? (
          /*
           * ==读不到时要说清是哪一种、并且给得出下一步==。
           *
           * 最常见的一条就是"越出工作区"（文件在工作区外面，而这块面板没开
           * 完全权限）。只摆一句原始错误，人做了也没用 —— 得告诉他去哪儿开、
           * 并且给出"单独打开"这条能绕开这一栏的出口。
           */
          <div className="sf-note">
            {t('读不了这个文件：')}{err}
            {/越出工作区|越出创造模式的边界/.test(err) && (
              <div style={{ marginTop: 8 }}>
                {t('这个文件在工作区外面。要在这儿看它，在设置 → 通用 里给这块面板打开"完全权限"。')}
              </div>
            )}
            <div style={{ marginTop: 10 }}>
              <button className="sf-btn" onClick={() => setRetry(count => count + 1)}>{t('重试')}</button>
              <button className="sf-btn" onClick={() => onOpenPanel(target)}>
                {t('还是在查看器面板里试试')}
              </button>
            </div>
          </div>
        ) : asPano ? (
          <PanoView key={mediaSrc} url={mediaSrc} />
        ) : isImg ? (
          imgErr ? (
            /*
             * 图挂不上时给一句人话，而不是留个裂图标。
             * 可能是模型省略了完整路径，也可能是文件已经删除或移动。
             * 显示完整路径，便于判断是否需要重新定位文件。
             */
            <div className="sf-note">
              {t('这张图打不开 —— 要么路径被缩写过（中间那段写成了 …），要么文件已经不在了。')}
              <div className="sf-bad-path" title={target}>{target}</div>
              <div style={{ marginTop: 10 }}>
                <button className="sf-btn" onClick={() => onOpenPanel(target)}>
                  {t('还是在查看器面板里试试')}
                </button>
              </div>
            </div>
          ) : (
            <div className="sf-image">
              {/* 图走 file://（`<img>` 天生豁免跨源）；只读服务的授权是异步的，图不该等它 */}
              <img src={fileUrl(target)} alt={target} title={target} onError={() => setImgErr(true)} />
            </div>
          )
        ) : isVideo ? (
          <div className="sf-media">
            <video key={mediaSrc} className="sf-video" src={mediaSrc} controls preload="metadata" />
            <div className="sf-media-note">
              {svc
                ? t('拖进度条走的是分段读取（Range），不会把整个视频搬进内存。')
                : t('只读预览服务还没起来，这里先用本地文件直接播 —— 拖进度条可能不顺，重新打开一次就好。')}
            </div>
          </div>
        ) : isAudio ? (
          <div className="sf-media">
            <div className="sf-audio">
              <div className="sf-audio-name">{nameOf(target)}</div>
              <audio key={mediaSrc} className="sf-video" src={mediaSrc} controls preload="metadata" />
            </div>
          </div>
        ) : isModel ? (
          <div className="sf-note">
            {t('3D 模型这一栏里转不开（要 WebGL 画布 + Draco 解码器）。')}
            <div style={{ marginTop: 10 }}>
              <button className="sf-btn is-primary" onClick={() => onOpenPanel(target)}>
                {t('在查看器里打开模型')}
              </button>
            </div>
          </div>
        ) : isText ? (
          state === 'loading' ? (
            <div className="sf-note">{t('读取中…')}</div>
          ) : state === 'note' ? (
            <div className="sf-note">{err}</div>
          ) : codeView
        ) : (
          <div className="sf-note">
            {t('这种文件这一栏里认不出来。')}
            <div style={{ marginTop: 8 }}>
              <button className="sf-btn is-primary" onClick={() => onOpenPanel(target)}>
                {t('在查看器面板里打开')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 全景：把等距柱状图贴到**球内壁**上，相机站在球心。
 *
 * 为什么不用贴到平面上再缩放：全景的经纬关系到头就断了，平铺拉得再准，
 * 一抬头就是一片糊；贴球上，抬头低头左右转都是正经透视。
 *
 * 交互只有三样（这一栏很窄，多了没地方放）：
 *   拖 = 转视角，滚轮 = 改视场角（拉近拉远），双击 = 回正前方。
 */
function PanoView({ url }: { url: string; }) {
  const host = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(true);
  /** 视角状态留在 ref 里：拖动是每帧改的，走 React 重渲染只会抖 */
  const look = useRef({ lon: 0, lat: 0, fov: 75 });

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let dead = false;
    let cleanup = () => {};

    void (async () => {
      try {
        const THREE = await import('three');
        const tex = await new THREE.TextureLoader().loadAsync(url);
        if (dead || !host.current) {
          tex.dispose?.();
          return;
        }
        tex.colorSpace = THREE.SRGBColorSpace;

        const geo = new THREE.SphereGeometry(500, 64, 40);
        // 贴在**内壁**：法线翻过来，不然看到的是镜像
        geo.scale(-1, 1, 1);
        const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex }));
        const scene = new THREE.Scene();
        scene.add(mesh);

        const camera = new THREE.PerspectiveCamera(look.current.fov, 1, 0.1, 1200);
        const renderer = new THREE.WebGLRenderer({ antialias: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        el.appendChild(renderer.domElement);

        // 按需渲染：静止时一帧都不画（原来是无条件逐帧 render，空转烧 GPU）。
        // 只有画面真变的时候才标脏：首次就绪、视角/视场角变了、尺寸变了、WebGL context 恢复。
        // 同一帧里标脏多次只排一个 rAF —— 一次 pointermove 就是一大把，合并成一帧。
        let raf = 0;
        const requestRender = () => {
          if (raf || dead) return;
          raf = requestAnimationFrame(() => {
            raf = 0;
            if (dead) return;
            renderer.render(scene, camera);
          });
        };

        const aim = () => {
          const s = look.current;
          const phi = THREE.MathUtils.degToRad(90 - s.lat);
          const theta = THREE.MathUtils.degToRad(s.lon);
          camera.fov = s.fov;
          camera.updateProjectionMatrix();
          camera.lookAt(
            500 * Math.sin(phi) * Math.cos(theta),
            500 * Math.cos(phi),
            500 * Math.sin(phi) * Math.sin(theta),
          );
          requestRender();
        };

        const resize = () => {
          const w = el.clientWidth || 1;
          const h = el.clientHeight || 1;
          renderer.setSize(w, h, false);
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
          requestRender();
        };
        // 尺寸先定、再摆视角：aim()/resize() 各自会标脏，同一帧内只排一次 rAF，首次出画不再额外排队
        resize();
        aim();

        // context 丢了又恢复（驱动重置 / 显存被回收）时画布内容需要重画一次
        const onContextRestored = () => requestRender();
        renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);
        // 窗口最小化 / 遮挡后重新可见时缓冲内容可能已失效，补一帧（面板本身切走切回由 ResizeObserver 覆盖）
        const onVisible = () => {
          if (document.visibilityState === 'visible') requestRender();
        };
        document.addEventListener('visibilitychange', onVisible);
        // 首次出画兜底：上面两处若因尺寸为 0 没排上，这里保证有一帧
        requestRender();

        // ── 交互：拖转、滚轮改视场角、双击回正 ──
        let dragging = false;
        let last = { x: 0, y: 0 };
        const down = (e: PointerEvent) => {
          dragging = true;
          last = { x: e.clientX, y: e.clientY };
          el.setPointerCapture?.(e.pointerId);
        };
        const move = (e: PointerEvent) => {
          if (!dragging) return;
          const s = look.current;
          const k = s.fov / 900;
          s.lon -= (e.clientX - last.x) * k * 2;
          s.lat = Math.max(-89, Math.min(89, s.lat + (e.clientY - last.y) * k * 2));
          last = { x: e.clientX, y: e.clientY };
          aim();
        };
        const up = (e: PointerEvent) => {
          dragging = false;
          el.releasePointerCapture?.(e.pointerId);
        };
        const wheel = (e: WheelEvent) => {
          e.preventDefault();
          const s = look.current;
          s.fov = Math.max(20, Math.min(105, s.fov + Math.sign(e.deltaY) * 4));
          aim();
        };
        const reset = () => {
          look.current = { lon: 0, lat: 0, fov: 75 };
          aim();
        };
        el.addEventListener('pointerdown', down);
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
        el.addEventListener('wheel', wheel, { passive: false });
        el.addEventListener('dblclick', reset);
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
        ro?.observe(el);

        setBusy(false);

        cleanup = () => {
          // 把没送出的那一帧取消干净（之后 dead=true，requestRender 也不会再排新的）
          if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
          }
          renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
          document.removeEventListener('visibilitychange', onVisible);
          ro?.disconnect();
          el.removeEventListener('pointerdown', down);
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
          el.removeEventListener('pointercancel', up);
          el.removeEventListener('wheel', wheel);
          el.removeEventListener('dblclick', reset);
          geo.dispose();
          (mesh.material as any)?.dispose?.();
          tex.dispose?.();
          renderer.dispose();
          if (renderer.domElement.parentNode) renderer.domElement.parentNode.removeChild(renderer.domElement);
        };
      } catch (e: any) {
        if (!dead) {
          setBusy(false);
          setErr(String((e && e.message) || e));
        }
      }
    })();

    return () => {
      dead = true;
      cleanup();
    };
  }, [url]);

  return (
    <div className="sf-pano">
      <div className="sf-pano-view" ref={host} />
      {busy && <div className="sf-pano-tip">{t('正在贴全景…')}</div>}
      {!!err && <div className="sf-pano-tip">{t('这张图没能当全景打开：')}{err}</div>}
      {!busy && !err && <div className="sf-pano-tip">{t('拖动转视角 · 滚轮调焦距 · 双击回正前方')}</div>}
    </div>
  );
}
