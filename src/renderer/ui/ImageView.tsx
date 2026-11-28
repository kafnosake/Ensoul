import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../core/api';
import { useImageFrames } from './image-frames';
import { closeImage, openImage, subscribeImage, type ImageViewState } from './image-open';
import { useWorkspace } from '../core/useWorkspace';
import { fileUrl, isImagePath, nameOf, toAbs, useWorkspaceRoot } from './file-open';
import { isFavorite, toggleFavorite, useImageDetails } from '../panel/chat/shot-store';
import { openArtifactMenu } from './artifact-menu';
import { annotGen, openAnnot, waitAnnot } from '../panel/chat/annot-drop';
import { imeOwnsKey, isImeComposing } from '../panel/chat/imeKeys';
import { t } from '../core/i18n';

/**
 * 图片查看器覆盖打开它的面板。舞台、缩略图和批注合成直接从本地文件读取图片。
 * 笔迹和评论框使用相对图片的归一化坐标，缩放后仍能对准原图。
 */
const imagePathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();
const COMMENT_COLOR = '#ff3b30';
const PALETTE = ['#ff3b30', '#ffd60a', '#34c759', '#0a84ff', '#ffffff'];

/** 一笔笔迹（归一化坐标） */
interface Stroke {
  color: string;
  /** 屏幕上看到的笔粗（px），合成时按 frameW→naturalW 的比例换算 */
  width: number;
  points: { x: number; y: number }[];
}
/** 一条框选评论 */
interface Comment {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}

const fmtBytes = (n: number): string => {
  if (!n) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
};

export function ImageView({ panel }: { panel: string }) {
  const [view, setView] = useState<ImageViewState | null>(null);
  useEffect(() => subscribeImage(next => setView(next?.panel === panel ? next : null)), [panel]);
  if (!view || view.panel !== panel) return null;
  return <OpenImageView key={JSON.stringify([view.path, view.liveKey])} view={view} />;
}

function OpenImageView({ view }: { view: ImageViewState }) {
  const panel = view.panel;
  const viewerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    viewerRef.current?.focus({ preventScroll: true });
  }, []);
  /** 原始大小（true）还是缩到看得见全图（false）。换图时复位 */
  const [full, setFull] = useState(false);
  /** 手动的额外缩放（1 = 按 fit/full 算出来的那个比例） */
  const [zoom, setZoom] = useState(1);
  const [note, setNote] = useState('');
  const { frame, natural, bad, liveNote, pct, stop, finalBad, onLoad, onError, retryImage, retryFinal } = useImageFrames(view);

  useEffect(() => {
    setFull(false);
    setZoom(1);
  }, [view]);

  // ── 这张图本身的那些事实 ────────────────────────────────────────────
  const rootAbs = useWorkspaceRoot();
  const ws = useWorkspace();
  const shown = frame.path;
  const name = nameOf(shown);

  /** 这个会话里发过的图（新的在前）—— 左列那一排 */
  const chat = ws?.panels?.[panel]?.chat;
  const rail = useMemo(() => {
    const limit = 60;
    const paths: string[] = [];
    const seen = new Set<string>();
    const history = chat ?? [];
    for (let m = history.length - 1; m >= 0 && paths.length < limit; m--) {
      const images = history[m]?.images;
      if (!Array.isArray(images)) continue;
      for (let i = images.length - 1; i >= 0 && paths.length < limit; i--) {
        const raw = images[i];
        if (!raw || /^data:/i.test(raw) || !isImagePath(raw)) continue;
        const path = toAbs(raw, rootAbs);
        const key = imagePathKey(path);
        if (path && !seen.has(key)) {
          paths.push(path);
          seen.add(key);
        }
      }
    }
    if (shown && !seen.has(imagePathKey(shown))) {
      if (paths.length === limit) paths.pop();
      paths.unshift(shown);
    }
    return paths;
  }, [chat, rootAbs, shown]);

  const details = useImageDetails(shown, frame.url, ws?.workspace);
  const meta = details?.meta;
  const [promptFor, setPromptFor] = useState<AbortSignal | null>(null);
  const promptOpen = !!details && promptFor === details.signal;

  // ── 缩放 ────────────────────────────────────────────────────────────
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageBox, setStageBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStageBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [view]);

  /*
   * 缩到多少。
   *
   * **小图绝不放大** —— `Math.min(1, …)` 那个 1 是这条的命根子。上一版漏了它，
   * 于是一张 140×125 的截图被算成放大 8 倍铺满整块面板，糊成一片色块。
   * 看图的天条是：小图按它自己的像素 1:1 摆在中间（宁可四周留白），
   * 大图才等比缩到装进窗口，只有用户自己按 1:1 / 加号才允许超过 100%。
   *
   * ==留白要给得省==：这里扣掉的每一像素都是从图上抢来的。上一版左右各扣 24、
   * 上下扣 56 + 64，左边还常驻一列 104px 的缩略图 —— 一块 600px 宽的面板里
   * 留给图的只剩三百多，于是"明明放得下的大图被压得小小一张"。
   *
   * ==这几个数必须和 `.imgview-stage` 的 padding 一模一样==（见 chat.css），
   * 因为 stageBox 量的是 clientWidth/Height，里面含着 padding。
   * 底部那 68 是给**浮 bar**（底部工具条）让的位置 —— 它是 absolute 浮在
   * 画面底部的胶囊，不占布局，所以只能靠留白避开它。
   * 再留 1px 安全余量：算出来的框正好等于可用宽时，浏览器按亚像素排一遍可能
   * 溢出那么一丁点，`overflow:auto` 立刻给你一条横向滚动条（预览里复现过）。
   */
  const PAD_X = 12;
  const PAD_T = 12;
  /*
   * 底部留白只剩画布自己的呼吸边（12px，跟 `.imgview-stage` 的 padding 对齐）。
   *
   * 上一版这里是 `68 + (meta ? 30 : 0)` —— 因为底部那两块是 absolute 浮层，
   * 只能靠留白硬避开，那正是「叠在上面」的来路。现在底部那一排（出图记录 /
   * 批注 / 工具条）是 `.imgview-dock` 里真占位的子项，
   * **舞台的底部 padding 才等于图到那排的距离**，所以这里写 12，多一像素都不行。
   */
  const PAD_B = 12;
  const SAFETY = 1;

  const fitScale = useMemo(() => {
    if (!natural || !stageBox.w || !stageBox.h) return 0;
    const availW = Math.max(1, stageBox.w - PAD_X * 2 - SAFETY);
    const availH = Math.max(1, stageBox.h - PAD_T - PAD_B - SAFETY);
    return Math.min(1, availW / natural.w, availH / natural.h);
  }, [natural, stageBox, PAD_B]);

  const scale = fitScale ? (full ? 1 : fitScale) * zoom : 0;
  const zoomPct = scale ? Math.round(scale * 100) : 0;

  const toFit = useCallback(() => {
    setFull(false);
    setZoom(1);
  }, []);
  const toActual = () => {
    setFull(true);
    setZoom(1);
  };
  const stepZoom = (d: number) =>
    setZoom((z) => Math.min(8, Math.max(0.1, Math.round((z + d) * 1000) / 1000)));

  /*
   * 画布盒子的大小。**向下取整**，不四舍五入：
   * 640px 高、适配比 0.4690 → 300.16，round 成 300 就比可用的 299 高 1px，
   * 那 1px 会当场把滚动条顶出来（然后舞台变窄、图再缩一次，看着像抖）。
   * 少 1px 谁都看不出来，多 1px 就是一条滚动条。
   */
  const frameW = natural && scale ? Math.max(1, Math.floor(natural.w * scale)) : 0;
  const frameH = natural && scale ? Math.max(1, Math.floor(natural.h * scale)) : 0;

  /*
   * 滚轮缩放（Ctrl/⌘ + 滚轮，跟系统看图器一个手势）。
   *
   * 必须走**原生监听 + passive:false**：Electron 里 Ctrl+滚轮默认是整窗缩放，
   * React 的 onWheel 是挂在根上的被动监听，preventDefault 不生效 ——
   * 结果就是"想放大图，整个界面放大了"。
   */
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      stepZoom(e.deltaY > 0 ? -0.15 : 0.15);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [view]);

  // ── 标注 ────────────────────────────────────────────────────────────
  const [tool, setTool] = useState<'none' | 'pen' | 'comment'>('none');
  const [color, setColor] = useState(PALETTE[0]);
  const [penW, setPenW] = useState(4);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [asking, setAsking] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [askText, setAskText] = useState('');
  const [band, setBand] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const bandStart = useRef<{ x: number; y: number } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef<Stroke | null>(null);
  const annotating = strokes.length > 0 || comments.length > 0;

  /**
   * ── 正在写的这一处批注：state 一份，同步真值一份 ────────────────────
   *
   * `askingRef` 和 `asking` **同进同出**（所有写入点只走 `openAsking` / `settleAsking`）。
   * 为什么要多这一份：外层 Esc 监听挂在 document 上、拿的是原生事件 —— 同一拍里
   * React 的 setState 还没重渲染，读 `asking` 读到的还是上一帧，于是「有正在写的
   * 批注」这一档会被判成「没有」，整块看图照样关掉（这正是原缺陷的样子）。
   *
   * `composingRef` / `imeEndedRef` 是输入法那两件（判据在 panel/chat/imeKeys.ts，
   * 别就地另写一套）：组合期、以及组合刚在同一拍结束的那一下，键归输入法。
   */
  const askingRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const composingRef = useRef(false);
  const imeEndedRef = useRef(0);

  /** 焦点还给画布 —— 取消 / 记下之后都走这里，人接着能拖下一个框 */
  const focusCanvas = useCallback(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    try {
      cv.focus({ preventScroll: true });
    } catch {
      cv.focus();
    }
  }, []);

  /** 开一处新批注：state 与同步真值一起写，不留半截状态 */
  const openAsking = useCallback((box: { x: number; y: number; w: number; h: number }) => {
    askingRef.current = box;
    setAsking(box);
    setAskText('');
  }, []);

  /**
   * 关掉**当前这一处**批注（取消 / 记下都走它）：只清这一处的输入和位置。
   * 已经记下的 `comments` / `strokes`（同一张图上还没应用的那些）一个都不动 ——
   * 丢了就找不回来，那正是这一单要保住的东西。
   */
  const settleAsking = useCallback(() => {
    askingRef.current = null;
    setAsking(null);
    setAskText('');
    focusCanvas();
  }, [focusCanvas]);

  /** 换图 → 标注清空（笔迹画的是**这张**图，不能挪到别的图上） */
  useEffect(() => {
    setStrokes([]);
    setComments([]);
    setTool('none');
    setAsking(null);
    /*
     * 同步真值跟着一起清：换图后 `asking` 已经是 null，ref 若还留着上一个框，
     * 下一次 Esc 就会被当成「正在写批注」去取消一个不存在的输入 —— 窗口反而关不掉。
     */
    askingRef.current = null;
    setAskText('');
    setBand(null);
  }, [shown]);

  const paint = useCallback(() => {
    const cv = canvasRef.current;
    if (!cv || !frameW || !frameH) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(frameW * dpr);
    cv.height = Math.round(frameH * dpr);
    cv.style.width = frameW + 'px';
    cv.style.height = frameH + 'px';
    const g = cv.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, frameW, frameH);
    for (const s of strokes) {
      if (!s.points.length) continue;
      g.strokeStyle = s.color;
      g.lineWidth = Math.max(1, s.width);
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      s.points.forEach((p, i) => {
        if (i === 0) g.moveTo(p.x * frameW, p.y * frameH);
        else g.lineTo(p.x * frameW, p.y * frameH);
      });
      if (s.points.length === 1) {
        const p = s.points[0];
        g.fillStyle = s.color;
        g.arc(p.x * frameW, p.y * frameH, Math.max(1, s.width / 2), 0, Math.PI * 2);
        g.fill();
      } else {
        g.stroke();
      }
    }
    comments.forEach((c, i) => {
      const x = c.x * frameW;
      const y = c.y * frameH;
      const w = c.w * frameW;
      const h = c.h * frameH;
      g.strokeStyle = COMMENT_COLOR;
      g.lineWidth = 2;
      g.setLineDash([6, 4]);
      g.strokeRect(x, y, w, h);
      g.setLineDash([]);
      const r = 10;
      g.fillStyle = COMMENT_COLOR;
      g.beginPath();
      g.arc(Math.min(frameW - r, x + r + 2), Math.min(frameH - r, y + r + 2), r, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#fff';
      g.font = '11px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(String(i + 1), Math.min(frameW - r, x + r + 2), Math.min(frameH - r, y + r + 2));
    });
  }, [strokes, comments, frameW, frameH]);

  useEffect(() => {
    paint();
  }, [paint]);

  /** 指针 → 归一化坐标 */
  const at = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width))),
      y: Math.min(1, Math.max(0, (e.clientY - box.top) / Math.max(1, box.height))),
    };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'none') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = at(e);
    if (tool === 'pen') {
      const st: Stroke = { color, width: penW, points: [p] };
      drawing.current = st;
      setStrokes((all) => [...all, st]);
    } else {
      bandStart.current = p;
      setBand({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
    }
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'none') return;
    const p = at(e);
    if (tool === 'pen' && drawing.current) {
      drawing.current.points.push(p);
      setStrokes((all) => [...all.slice(0, -1), { ...drawing.current!, points: [...drawing.current!.points] }]);
      return;
    }
    if (tool === 'comment' && bandStart.current) {
      setBand({ x0: bandStart.current.x, y0: bandStart.current.y, x1: p.x, y1: p.y });
    }
  };

  const onUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'none') return;
    if (tool === 'pen') {
      drawing.current = null;
      return;
    }
    const start = bandStart.current;
    bandStart.current = null;
    const b = band;
    setBand(null);
    if (!start || !b) return;
    const x = Math.min(b.x0, b.x1);
    const y = Math.min(b.y0, b.y1);
    const w = Math.abs(b.x1 - b.x0);
    const h = Math.abs(b.y1 - b.y0);
    // 手抖一下不算框
    if (w < 0.015 || h < 0.015) {
      void e;
      return;
    }
    openAsking({ x, y, w, h });
  };

  const commitComment = () => {
    const text = askText.trim();
    // 判据用同步真值：`asking` 是 state，在事件回调里可能还停在上一帧
    const box = askingRef.current;
    if (!box) return;
    if (text) {
      setComments((all) => [...all, { id: 'c-' + Date.now().toString(36), ...box, text }]);
    }
    /*
     * 记下之后**结束输入、焦点回画布**（`settleAsking` 一并做）。
     * 只清这一处：已经记下的那些 `comments` 一个不动。
     */
    settleAsking();
    setTool('none');
  };

  /** 框的那一块在图上的位置，用一句人读得懂的话说 */
  const where = (c: Comment): string => {
    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    const v = cy < 0.34 ? t('上方') : cy > 0.66 ? t('下方') : t('中部');
    const hz = cx < 0.34 ? t('左侧') : cx > 0.66 ? t('右侧') : t('中间');
    return `${v}${hz}`;
  };

  // ── 合成带批注的图 → 送进对话输入框 ──────────────────────────────────
  const [applying, setApplying] = useState(false);

  const compose = async (): Promise<string> => {
    if (!natural) throw new Error(t('这张图还没解码完'));
    const cv = document.createElement('canvas');
    cv.width = natural.w;
    cv.height = natural.h;
    const g = cv.getContext('2d');
    if (!g) throw new Error(t('拿不到画布上下文'));

    // 合成读取舞台正在显示的那一版图片。
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error(t('这张图读不进画布：文件可能已经不在了（{p}）', { p: shown })));
      img.src = frame.url;
    });
    g.drawImage(img, 0, 0, natural.w, natural.h);

    const sx = natural.w;
    const sy = natural.h;
    for (const s of strokes) {
      if (!s.points.length) continue;
      g.strokeStyle = s.color;
      g.lineWidth = Math.max(2, (s.width * sx) / Math.max(1, frameW));
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      s.points.forEach((p, i) => {
        if (i === 0) g.moveTo(p.x * sx, p.y * sy);
        else g.lineTo(p.x * sx, p.y * sy);
      });
      if (s.points.length === 1) {
        g.fillStyle = s.color;
        g.arc(s.points[0].x * sx, s.points[0].y * sy, Math.max(2, g.lineWidth / 2), 0, Math.PI * 2);
        g.fill();
      } else {
        g.stroke();
      }
    }
    comments.forEach((c, i) => {
      g.strokeStyle = COMMENT_COLOR;
      g.lineWidth = Math.max(3, sx / 400);
      g.setLineDash([12, 8]);
      g.strokeRect(c.x * sx, c.y * sy, c.w * sx, c.h * sy);
      g.setLineDash([]);
      const r = Math.max(12, Math.round(sx * 0.014));
      const cx = Math.min(sx - r, c.x * sx + r + 2);
      const cy = Math.min(sy - r, c.y * sy + r + 2);
      g.fillStyle = COMMENT_COLOR;
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#fff';
      g.font = `${Math.round(r * 1.2)}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(String(i + 1), cx, cy);
    });
    return cv.toDataURL('image/png');
  };

  /** 把标注写成一段话 —— 发送时才展开成引用块 */
  const briefOf = (): string => {
    const lines: string[] = [];
    if (comments.length) {
      lines.push(t('【我在图上框了 {n} 处】', { n: comments.length }));
      comments.forEach((c, i) => lines.push(`${i + 1}. ${where(c)}：${c.text}`));
    }
    if (strokes.length) {
      lines.push(t('【另外用笔标了 {n} 处】', { n: strokes.length }) + t('（笔迹已经画进随附的那张图里）'));
    }
    lines.push(t('【要做的】按上面这些标注改这张图。源图：{p}', { p: shown }));
    return lines.join('\n');
  };

  /**
   * 等草稿层回执的上限。两侧都是同步处理的，正常几十毫秒就回；这么久没回，
   * 基本就是那块输入框已经不在了（面板被关掉 / 切走）。
   */
  const ANNOT_ACK_MS = 5000;

  const applyToChat = async () => {
    if (applying || !annotating) return;
    setApplying(true);
    try {
      /**
       * 世代号在**合成之前**取：合成要几百毫秒，那之间草稿完全可能被换掉
       * （切会话、关面板、拖成浮窗都是卸载重挂）。拿合成之后的世代号等于把这件事漏掉。
       */
      const gen = annotGen(panel);
      const shot = await compose();
      /*
       * 图与说明作为**同一次提交**交给草稿层（登记表见 annot-drop.ts）：
       * 两侧（Composer 的 shots / ChatDock 的 quotes）各写自己那一半，
       * 都写成了才回 ack —— **拿到 ack 才算成功**。没有回执就当没成。
       */
      const req = openAnnot(panel, { url: shot, text: briefOf(), count: comments.length || strokes.length }, gen);
      if (!req) {
        setNote(t('上一次还没落定（或没什么可填的），这一步先没做'));
        window.setTimeout(() => setNote(''), 4000);
        return;
      }
      const res = await waitAnnot(req, ANNOT_ACK_MS);
      if (!res.ok) {
        /*
         * 失败就**留在画笔 / 标注这一层**：批注一个字都没丢，`applying` 在 finally 放开，
         * 原地就能再点一次。绝不出那句"已填进输入框" —— 那正是原缺陷的样子。
         */
        const why =
          res.reason === 'stale'
            ? t('合成这几百毫秒里输入框换了（切了会话 / 它被关掉）')
            : res.reason === 'timeout' || res.reason === 'no-window'
              ? t('输入框没有回答（它可能已经不在了）')
              : res.reason;
        setNote(t('没填进输入框：{why}。批注还在，可以再点一次', { why }));
        window.setTimeout(() => setNote(''), 6000);
        return;
      }
      setTool('none');
      setNote(t('已合成一张带批注的图，填进输入框等你确认（没有自动出图）'));
      window.setTimeout(() => setNote(''), 4000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const blocked = (error instanceof DOMException && error.name === 'SecurityError') || /tainted|SecurityError/i.test(message);
      setNote(blocked
        ? t('浏览器限制了画布导出。请用系统看图器确认原图可读，再重试应用批注。')
        : message);
      window.setTimeout(() => setNote(''), 5200);
    } finally {
      setApplying(false);
    }
  };

  // ── 收藏 ───────────────────────────────────────────────────────
  const [fav, setFav] = useState(false);
  useEffect(() => {
    setNote('');
  }, [shown, frame.url, ws?.workspace]);

  useEffect(() => {
    let alive = true;
    if (!shown) return;
    void isFavorite(shown).then((on) => {
      if (alive) setFav(on);
    });
    return () => {
      alive = false;
    };
  }, [shown]);

  const doFav = async () => {
    if (!shown) return;
    const r = await toggleFavorite(shown);
    if (!r.ok) {
      setNote(t('收藏失败：{e}', { e: r.error || '' }));
      window.setTimeout(() => setNote(''), 4000);
      return;
    }
    setFav(r.fav);
    setNote(r.fav ? t('已收藏到作品墙') : t('已取消收藏'));
    window.setTimeout(() => setNote(''), 1800);
  };

  /*
   * 点在无关地方要能关掉 —— 但有标注正在进行时**不能关**：
   * 这一层一关，画了一半的框、写了一半的评论全没了（那是没法撤销的损失）。
   * 那时点空白只是"把正在画的笔/框放掉"，让人有地方松手，不误杀。
   */
  const onBackdrop = () => {
    // 同步真值：点空白那一下，`asking` 的 state 可能还没重渲染
    if (askingRef.current) {
      settleAsking();
      return;
    }
    if (tool !== 'none') {
      setTool('none');
      return;
    }
    closeImage();
  };

  const selectImage = useCallback((path: string) => {
    if (!view.liveKey && imagePathKey(path) === imagePathKey(shown)) toFit();
    else openImage(path, panel, view.returnTo);
    void api.panel.patch(panel, { file: path });
  }, [panel, shown, toFit, view.liveKey, view.returnTo]);

  // Escape leaves the active annotation first. Arrow keys share the thumbnail route and stay in this viewer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const escape = e.key === 'Escape';
      if (!escape && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const target = e.target instanceof Element ? e.target : document.activeElement;
      if (!target || !viewerRef.current?.contains(target) || e.defaultPrevented) return;
      const like = { key: e.key, keyCode: e.keyCode, nativeEvent: e };
      if (composingRef.current || imeOwnsKey(like, imeEndedRef.current)) {
        if (!composingRef.current && !isImeComposing(like)) imeEndedRef.current = 0;
        return;
      }
      if (escape) {
        e.preventDefault();
        if (askingRef.current) settleAsking();
        else closeImage();
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || tool !== 'none' || askingRef.current
          || strokes.length || comments.length || target.closest('input,textarea,select,[contenteditable],[role="textbox"]')) return;
      const index = rail.findIndex(path => imagePathKey(path) === imagePathKey(shown));
      const next = rail[index + (e.key === 'ArrowLeft' ? -1 : 1)];
      if (index < 0 || !next) return;
      e.preventDefault();
      selectImage(next);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [comments.length, rail, selectImage, settleAsking, shown, strokes.length, tool]);

  const liveStatus = finalBad
    ? t('成品暂不可读')
    : view.liveKey
      ? stop === 'done'
        ? t('已完成')
        : stop === 'gone'
          ? t('生成结束了，只留下这一帧')
          : liveNote || t('实时预览')
      : '';
  const status = note || liveStatus;

  const dims = natural ? `${natural.w}×${natural.h}` : '';
  const ext = (name.split('.').pop() || '').toUpperCase();

  return (
    <div
      className={'imgview' + (rail.length > 0 ? ' has-rail' : '')}
      ref={viewerRef}
      role="dialog"
      aria-label={name || t('（还没选图）')}
      tabIndex={-1}
      onMouseDown={onBackdrop}
    >
      {/* ── 顶栏：浮在图上，不占画布 —— 文件名 / 尺寸 / 缩放 / 交给系统 ── */}
      <div className="imgview-bar" onMouseDown={(e) => e.stopPropagation()}>
        <div className="imgview-id">
          {view.liveKey && !stop && <span className="live-spin" />}
          <span className="imgview-name" title={shown}>{name || t('（还没选图）')}</span>
          {/*
           * 分辨率**只在底部那一行**（就是原来写种子那格）—— 同一件事写两遍
           * 会让人以为有两个尺寸，而那颗 chip 在窄面板本来也会被收掉。
           */}
          {ext && <span className="imgview-chip">{ext}</span>}
          {status && <span className={`imgview-live${stop ? ' is-done' : ''}`} title={note || undefined}>{status}</span>}
        </div>
        <div className="imgview-acts">
          {/*
           * 成品读不出来时给一颗**真能点**的重试：它照失败那条路径再解一次，
           * 解成功才切图、才标完成。放在顶栏而不是画布中央 —— 画面停在上一好帧，
           * 不该被一块"读不出来"整块盖掉（那正是这一版要修的那种观感）。
           * 挂在右边那一组（不挂左边）：左边那个格子是 overflow:hidden 的，
           * 长文件名会把这颗章挤没。
           */}
          {finalBad && (
            <button
              className="imgview-tool"
              style={{ color: 'var(--warn)', padding: '3px 9px' }}
              onClick={retryFinal}
              title={t('再读一次这张成品（读出来才会切过去）')}
            >
              {t('重试')}
            </button>
          )}
          {/*
           * 缩放这一组照系统看图器的样子：− / 百分比 / + / 适应。
           * 百分比那颗点一下就回 100%（== 原始大小），这是最常要的那一下，
           * 所以它自己就是按钮，不再单独占一个"1:1"。
           */}
          <span className="imgview-zoom">
            <button onClick={() => stepZoom(-0.15)} title={t('缩小')} disabled={!natural}>−</button>
            <button className="pct" onClick={toActual} disabled={!natural} title={t('原始大小（100%）')}>
              {zoomPct ? zoomPct + '%' : '—'}
            </button>
            <button onClick={() => stepZoom(0.15)} title={t('放大')} disabled={!natural}>+</button>
            <button className={'fit' + (!full && zoom === 1 ? ' is-on' : '')} onClick={toFit} disabled={!natural} title={t('缩放装进窗口')}>
              {t('适应')}
            </button>
          </span>
          <button className="icon" onClick={() => void api.shell.open(shown)} title={t('用系统默认的看图程序打开')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M14 4h6v6" />
              <path d="M20 4l-8 8" />
              <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </svg>
            <span className="lbl">{t('用系统看图器打开')}</span>
          </button>
          <button className="icon reveal" onClick={() => void api.shell.reveal(shown)} title={t('在资源管理器里定位到这张图')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M3 7a1 1 0 0 1 1-1h5l2 2h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
            </svg>
            <span className="lbl">{t('在文件夹里显示')}</span>
          </button>
          <button className="icon imgview-x" onClick={closeImage} title={t('关闭（Esc 也行）')}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </div>
      {view.liveKey && !stop && (
        <div className={`imgview-prog${pct === null ? ' is-indet' : ''}`}>
          {pct !== null && <i style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />}
        </div>
      )}

      {/* ── 左列（这个会话发过的图）+ 舞台 ─────────────────────────── */}
      {/* 这一层**不拦事件**：点空白处该关就关。会拦事件的只有各浮层自己
          （工具条、缩略图列、图本身），它们各自 stopPropagation。 */}
      <div className="imgview-body">
        {/*
         * 左侧图片列表**常驻**，从一打开就在那儿 —— 不用悬停、不用去边缘找。
         * 它是 flex 里真占位的一列（把画布往右挤），所以不会压在图上。
         */}
        {rail.length > 0 && (
          <div className="imgview-rail" onMouseDown={(e) => e.stopPropagation()}>
            <div className="imgview-rail-head">
              {t('这个会话的图 {n}', { n: rail.length })}
            </div>
            {rail.map((p) => (
              <button
                key={p}
                className={'imgview-thumb' + (imagePathKey(p) === imagePathKey(shown) ? ' is-on' : '')}
                title={nameOf(p)}
                onClick={() => selectImage(p)}
              >
                <img src={fileUrl(p)} alt={nameOf(p)} loading="lazy" />
              </button>
            ))}
          </div>
        )}
        <div className="imgview-stage" ref={stageRef}>
          {/* 图那一片**不拦事件**：点图四周那圈空处 = 点背景 = 关 */}
          {!shown ? (
            <div className="imgview-blank">{t('还没有图')}</div>
          ) : bad ? (
            <div className="imgview-blank" onMouseDown={(e) => e.stopPropagation()}>
              <div>{t('这张图读不出来：')}{shown}</div>
              <button
                className="imgview-tool"
                style={{ color: 'var(--warn)', marginTop: 8 }}
                onClick={retryImage}
                title={t('再读一次这张图')}
              >
                {t('重试')}
              </button>
            </div>
          ) : (
            <div
              className="imgview-frame"
              style={frameW && frameH ? { width: frameW, height: frameH } : { maxWidth: '100%', maxHeight: '100%' }}
              onMouseDown={(e) => e.stopPropagation()}
              /*
               * 右键这张大图 → 同一列产物菜单。
               *
               * 挂在外框上而不是 <img> 上：图上盖着一整块 <canvas>（画框标注用），
               * 右键的指针落点其实是 canvas，挂在 img 上就永远收不到。
               */
              onContextMenu={(e) => {
                e.stopPropagation();
                openArtifactMenu(e, shown);
              }}
            >
              <img
                key={frame.url}
                src={frame.url}
                alt={name}
                draggable={false}
                onLoad={e => onLoad(e.currentTarget)}
                onError={onError}
                /*
                 * 双击在"适应窗口"与"原始大小"之间换 —— 旧手势照旧留着：
                 * 有人就是这么用的，别为了新工具条把它删掉。
                 */
                onDoubleClick={() => { setZoom(1); setFull((v) => !v); }}
              />
              {/* 焦点回收的落点：`tabIndex={-1}` 只为程序聚焦，不进 Tab 序列 */}
              <canvas
                ref={canvasRef}
                tabIndex={-1}
                className={'imgview-draw' + (tool !== 'none' ? ' is-drawing' : '')}
                onPointerDown={onDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
              />
              {band && frameW > 0 && (
                <div
                  className="imgview-band"
                  style={{
                    left: Math.min(band.x0, band.x1) * frameW,
                    top: Math.min(band.y0, band.y1) * frameH,
                    width: Math.abs(band.x1 - band.x0) * frameW,
                    height: Math.abs(band.y1 - band.y0) * frameH,
                  }}
                />
              )}
              {/* 评论输入：贴在被框的框下方（window.prompt 在 Electron 里压根不弹） */}
              {asking && frameW > 0 && (
                <div
                  className="imgview-ask"
                  style={{
                    left: Math.min(Math.max(4, asking.x * frameW), Math.max(4, frameW - 236)),
                    top: Math.min(asking.y * frameH + asking.h * frameH + 8, Math.max(4, frameH - 120)),
                  }}
                >
                  <textarea
                    autoFocus
                    rows={2}
                    value={askText}
                    placeholder={t('这一处要怎么改？例如"这里的雾气太浓，去掉"')}
                    onChange={(e) => setAskText(e.target.value)}
                    onKeyDown={(e) => {
                      /*
                       * 输入法优先：组合期间、以及组合刚在同一拍结束的那一下，Enter / Esc
                       * 是输入法在选词 —— 不提交、也不取消这处批注，而且**不让它往上传**：
                       * 外层那个 document 上的 Esc 监听会把整块看图关掉。
                       */
                      if (composingRef.current || imeOwnsKey(e, imeEndedRef.current)) {
                        if (!composingRef.current && !isImeComposing(e)) imeEndedRef.current = 0;
                        e.stopPropagation();
                        return;
                      }
                      if (e.key === 'Escape') {
                        // 只取消这一处：preventDefault + stopPropagation 双保险，外层不许关窗
                        e.preventDefault();
                        e.stopPropagation();
                        settleAsking();
                        return;
                      }
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commitComment();
                    }}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={(e) => {
                      composingRef.current = false;
                      imeEndedRef.current = Date.now();
                      // 最后一拍可能没跑到 onChange —— 按输入框里的真值补一次
                      const v = e.currentTarget.value;
                      setAskText((prev) => (prev === v ? prev : v));
                    }}
                  />
                  <div className="imgview-ask-acts">
                    <button onClick={() => settleAsking()}>{t('取消')}</button>
                    <button className="primary" onClick={commitComment}>{t('记下')}</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/*
       * ── 底部那一排：**占位**的一列，不浮在图上 ────────────────────────
       *
       * 顺序从上到下：出图记录 / 批注清单 / 工具条。
       * 它们同在一个 `.imgview-dock` 里，共用**一根居中轴** —— 上一版各自
       * absolute + 各自 left:50%，宽度不同就对不上，而且全压在图的右下沿。
       * 缩略图列在左边真占位，所以这一列的左边要让出 `--rail-w`，中线才跟图对齐。
       */}
      <div className="imgview-dock" onMouseDown={(e) => e.stopPropagation()}>
        {/*
         * 出图记录那一行：**只在真有时才画**。
         *
         * 上一版无条件铺一条底栏，里面那两句"这张图没有出图记录（不是 ComfyUI 出的，
         * 或者是旧图）"常年挂着 —— 一张普通截图看的时候，底下顶着一条谁也读不懂的
         * 否定句。没记录就是没记录，不用占着画面解释。
         *
         * ==种子那一格换成分辨率了==（用户：「种子位置改成写分辨率」）。
         * 看图这块从不干"拿同一个 seed 重跑一遍"那件事，种子摆在这儿只是占地方；
         * 宽×高才是看图时真会问的一句。
         */}
        {(meta || dims) && (
          <div className="imgview-foot" onMouseDown={(e) => e.stopPropagation()}>
            <div className="imgview-meta">
              {meta && meta.workflow ? <span className="wf" title={String(meta.workflow)}>{String(meta.workflow)}</span> : null}
              {dims ? <span className="imgview-res" title={t('这张图的像素尺寸')}>{dims}</span> : null}
              {meta && String(meta.prompt || '').trim() ? (
                <span
                  className={'imgview-prompt' + (promptOpen ? ' is-open' : '')}
                  title={t('点一下展开/收起整段提示词')}
                  onClick={() => setPromptFor(promptOpen ? null : details?.signal ?? null)}
                >
                  {String(meta.prompt)}
                </span>
              ) : null}
            </div>
          </div>
        )}

        {/* ── 批注清单（每条一行，点 × 删） ─────────────────────────── */}
        {comments.length > 0 && (
          <div className="imgview-comments" onMouseDown={(e) => e.stopPropagation()}>
            {comments.map((c, i) => (
              <div className="imgview-comment" key={c.id}>
                <span className="n">{i + 1}</span>
                <span className="txt"><i>{where(c)}：</i>{c.text}</span>
                <button className="del" onClick={() => setComments((all) => all.filter((x) => x.id !== c.id))} title={t('删掉这条')}>×</button>
              </div>
            ))}
          </div>
        )}

        {/* ── 工具条：这一列的最后一格（它自己那条） ───────────────── */}
        <div className="imgview-tools" onMouseDown={(e) => e.stopPropagation()}>
          <button
            className={'imgview-tool' + (tool === 'pen' ? ' is-on' : '')}
            onClick={() => setTool((v) => (v === 'pen' ? 'none' : 'pen'))}
            disabled={!shown}
            title={t('用笔在图上来回标（笔迹会烧进合成的那张图里）')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M4 20l4-1 11-11 3 3-11 11-1 4z" />
            </svg>
            {t('标注')}
          </button>
          {tool === 'pen' && (
            <span className="imgview-swatches">
              {PALETTE.map((c) => (
                <button
                  key={c}
                  className={'imgview-swatch' + (color === c ? ' is-on' : '')}
                  style={{ background: c }}
                  onClick={() => setColor(c)}
                  title={c}
                />
              ))}
              <input
                className="imgview-size"
                type="range"
                min={1}
                max={16}
                value={penW}
                onChange={(e) => setPenW(Number(e.target.value) || 4)}
                title={t('笔粗')}
              />
            </span>
          )}
          <button
            className={'imgview-tool' + (tool === 'comment' ? ' is-on' : '')}
            onClick={() => setTool((v) => (v === 'comment' ? 'none' : 'comment'))}
            disabled={!shown}
            title={t('框一块区域，写一句这里要改什么')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <rect x="3" y="5" width="18" height="14" rx="2" strokeDasharray="4 3" />
              <path d="M8 12h8" />
            </svg>
            {t('添加评论')}
          </button>
          <button className="imgview-tool" onClick={() => setStrokes((all) => all.slice(0, -1))} disabled={!strokes.length} title={t('撤销最后一笔')}>
            {t('撤销')}
          </button>
          <button
            className="imgview-tool"
            onClick={() => { setStrokes([]); setComments([]); setTool('none'); }}
            disabled={!annotating}
            title={t('把这次画的都清掉（图本身一个字节不动）')}
          >
            {t('清空')}
          </button>
          <button
            className="imgview-tool"
            onClick={() => void applyToChat()}
            disabled={!annotating || applying}
            title={t('合成一张带批注的图，填进输入框 —— 由你按发送')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M4 12l6 6L20 6" />
            </svg>
            {applying ? t('合成中…') : t('应用到对话')}
          </button>
          <span className="imgview-gap" />
          <button className={'imgview-tool' + (fav ? ' is-on' : '')} onClick={() => void doFav()} disabled={!shown} title={t('收藏到作品墙')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill={fav ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8">
              <path d="M12 20s-7-4.4-7-9a4 4 0 0 1 7-2.5A4 4 0 0 1 19 11c0 4.6-7 9-7 9z" />
            </svg>
            {fav ? t('已收藏') : t('收藏')}
          </button>
        </div>
      </div>
    </div>
  );
}
