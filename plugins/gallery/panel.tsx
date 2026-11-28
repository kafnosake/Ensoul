import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * 作品墙 —— 把「模型曾经发给用户看过的图」排成一堵墙。
 *
 * 数据从 `plugins/gallery`（主进程）来：它扫各面板的 `ChatMessage.images`，
 * 把结果落进 `.ensoul/state/gallery.json`。这块面板只是那只**哑显示器**，
 * 以及遥控器（动作写进 `.ensoul/state/gallery.cmd.json`）。
 *
 * 为什么不在界面里自己读对话：脸只拿得到 `panel`（自己那一块），
 * 看不到别的面板聊过什么 —— 而"所有面板出过的图"正是这个面板的全部意义。
 *
 * 布局用 CSS Grid 铺一堵墙，按时间倒序。尺寸一律写自然像素，
 * 整体缩放归核心的 FitBox 管（见 make-plugin §四）—— 但这里内容是**滚得动**的，
 * 所以 FitBox 会退让、不缩放，这正是要的行为（一堵墙装不下就该滚）。
 */

interface GalleryItem {
  path: string;
  name: string;
  ext: string;
  bytes: number;
  at: number;
  missing: boolean;
  panelId: string;
  panelTitle: string;
  panelKind: string;
  msgId: string;
  said: string;
  role: string;
}

interface GalleryState {
  at: number;
  items: GalleryItem[];
  total: number;
  present?: number;
  missing?: number;
}

const CMD_FILE = '.ensoul/state/gallery.cmd.json';
const STATE_FILE = '.ensoul/state/gallery.json';

/** 一条命令一个 seq，单调涨 —— 插件认"比上次大的"（跟 useHist 同一套） */
let seq = 0;

async function sendCmd(fs: PanelFaceProps['fs'], kind: string, extra: Record<string, unknown> = {}) {
  let cmds: unknown[] = [];
  try {
    const raw = await fs.read(CMD_FILE);
    const j = JSON.parse(raw);
    if (Array.isArray(j?.cmds)) cmds = j.cmds;
  } catch {
    cmds = []; // 没这个文件 / 正在写一半：从空开始
  }
  const last = cmds.reduce<number>((highest, cmd) => {
    const value = Number((cmd as { seq?: unknown } | null)?.seq);
    return Number.isSafeInteger(value) ? Math.max(highest, value) : highest;
  }, 0);
  seq = Math.max(seq + 1, last + 1, Date.now());
  cmds.push({ kind, seq, at: Date.now(), ...extra });
  try {
    await fs.write(CMD_FILE, JSON.stringify({ cmds: cmds.slice(-40) }));
  } catch {
    /* 写不进去就算了：下一拍界面还能重试 */
  }
}

/**
 * 把磁盘绝对路径变成浏览器能显示的地址 —— 跟核心 `panel/chat/format.ts`
 * 的 shotUrl（就是 `ui/file-open.ts` 的 fileUrl）**完全一致**：`file:///` + 正斜杠，
 * 而且 `#` / `?` 必须转义。不转的话文件名里带问号就从那儿被截断；
 * 更要紧的是「重试」要在屁股后面拼 `?rv=`（见 thumbUrl）—— 不转义等于把
 * 文件名当成了 query，重试就永远取不到同一张图。
 * 之前这里写的是 `ensoul-file://`，主进程没注册这个协议，整面墙全是裂图。
 */
function shotUrl(p: string): string {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s) return '';
  return 'file:///' + encodeURI(s.replace(/^\//, '')).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

/**
 * 缩略图 / 大图的取图地址。`v` 是**重试代数**，只有非 0 才拼上去：
 * `file://` 的 query 不参与取文件，但 Web 缓存按键是整条 URL ——
 * 换一个 v 就是让浏览器重新发一次请求、重新解一次码。这正是「重试」
 * 与「刷新」恢复通路的实现方式（不是清个标记敷衍）。
 */
function thumbUrl(p: string, v: number): string {
  const base = shotUrl(p);
  if (!base) return '';
  return v > 0 ? `${base}?rv=${v}` : base;
}

function fmtSize(n: number): string {
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtTime(at: number): string {
  if (!at) return '';
  const d = new Date(at);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export default function GalleryPanel({ panel, fs }: PanelFaceProps) {
  const [state, setState] = useState<GalleryState>({ at: 0, items: [], total: 0 });
  const [open, setOpen] = useState<GalleryItem | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);
  /**
   * 两个**不同**的状态，别再混成一个：
   *   missing   —— 后端扫盘判定「没这个文件」了（it.missing）
   *   thumbBad  —— 文件还在，但这一次没取到 / 解不成码（预览失败）
   * 早先把 onError 也塞进 broke 集合，两档共用「文件已不在」，用户会把好图当成删掉的素材。
   */
  const [thumbBad, setThumbBad] = useState<Set<string>>(new Set());
  /**
   * 重试代数（path → n）。只有人按「重试 / 刷新」才 +1 —— 它就是恢复通路：
   * 换一条带 cache-bust 的 src、并换 key 强制重挂载 = 真的再发一次请求。
   * 自动轮询绝不碰它（见 tick 里的说明）。
   */
  const [retryGen, setRetryGen] = useState<Map<string, number>>(new Map());
  /** 大图那一层自己的失败态：大图是**另一次请求**，跟墙上缩略图的成败互不代表 */
  const [bigBad, setBigBad] = useState(false);
  const fileApi = useRef(fs);
  fileApi.current = fs;

  // 只在作品墙挂载期间读取快照。文件桥随外部渲染更新，轮询沿用原节奏。
  useEffect(() => {
    let disposed = false;
    let pending = false;
    let lastRaw: string | undefined;
    let lastVer = new Map<string, string>();
    const tick = async () => {
      if (pending) return;
      pending = true;
      try {
        const raw = await fileApi.current.read(STATE_FILE);
        if (disposed || raw === lastRaw) return;
        const j = JSON.parse(raw) as GalleryState;
        if (Array.isArray(j?.items)) {
          /**
           * 有新扫描结果时，只有**同一路径的文件版本变了**（bytes / at 跟上次记的不同，
           * 说明这张图被重出、被替换、被重新发过）才清掉它的失败标记 ——
           * 别的理由一律不清：两秒一拍无条件重试，等于让一张永远解不开的图长年霸着解码。
           */
          const changed: string[] = [];
          const versions = new Map<string, string>();
          for (const it of j.items) {
            if (!it || !it.path) continue;
            const ver = `${Number(it.bytes) || 0}|${Number(it.at) || 0}`;
            const prevVer = lastVer.get(it.path);
            if (prevVer !== undefined && prevVer !== ver) changed.push(it.path);
            versions.set(it.path, ver);
          }
          lastRaw = raw;
          lastVer = versions;
          if (changed.length) {
            setThumbBad((prev) => {
              if (!changed.some((p) => prev.has(p))) return prev;
              const next = new Set(prev);
              for (const p of changed) next.delete(p);
              return next;
            });
            setRetryGen((prev) => {
              // 这里**不能**像上面那样先判「prev 里有没有」就跳过：失败项的代数
              // 先前根本没进过这张表（只有点重试才写），跳过就等于"说了重试却没换地址"。
              const next = new Map(prev);
              for (const p of changed) next.set(p, (next.get(p) || 0) + 1);
              return next;
            });
          }
          setState(j);
          setOpen((prev) => prev ? j.items.find((item) => item.path === prev.path) ?? null : null);
        }
      } catch {
        /* 保留最后一次可靠快照，下一拍重读。 */
      } finally {
        pending = false;
      }
    };
    void sendCmd(fileApi.current, 'refresh');
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [panel.id]);

  const shown = useMemo(
    () => (onlyMissing ? state.items.filter((x) => x.missing) : state.items),
    [state.items, onlyMissing],
  );

  const missingCount = state.items.filter((x) => x.missing).length;

  /** 只重发**当前这一张**：清掉它的失败标记（图才会重新挂上去）、代数 +1（地址才算新的） */
  const retryOne = (path: string) => {
    setThumbBad((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
    setRetryGen((prev) => {
      const next = new Map(prev);
      next.set(path, (next.get(path) || 0) + 1);
      return next;
    });
  };

  /** 把当前仍失败的项统一重试一次（等效于逐个点「重试」，而不是只把集合清空） */
  const retryAllFailed = () => {
    if (thumbBad.size === 0) return;
    const paths = Array.from(thumbBad);
    setThumbBad(new Set());
    setRetryGen((prev) => {
      const next = new Map(prev);
      for (const p of paths) next.set(p, (next.get(p) || 0) + 1);
      return next;
    });
  };

  /* 打开 / 换一张大图，失败态跟着重置 —— 上一张的失败不该挂在这一张身上 */
  useEffect(() => {
    setBigBad(false);
  }, [open]);

  /* 大图：Esc 关掉 */
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="gallery">
      <header className="gallery-head">
        <span className="gallery-count">
          {state.items.length ? `${state.items.length} 张` : '还没有图'}
          {missingCount > 0 && (
            <button
              className={`gallery-chip${onlyMissing ? ' on' : ''}`}
              onClick={() => setOnlyMissing((v) => !v)}
              title="这些文件已经不在磁盘上了（被清掉 / 换了机器）"
            >
              {missingCount} 张已失联
            </button>
          )}
        </span>
        <span className="gallery-spacer" />
        <button
          className="gallery-btn"
          onClick={() => {
            void sendCmd(fs, 'refresh');
            // 刷新不只是「重新扫一遍对话」：仍失败的预览也要各重试一次，
            // 否则点完还是那一片「预览加载失败」，恢复通路等于没接上
            retryAllFailed();
          }}
          title="重新扫一遍所有面板的对话（顺带把加载失败的预览重试一次）"
        >
          刷新
        </button>
      </header>

      {shown.length === 0 && (
        <div className="gallery-blank">
          {state.items.length === 0
            ? '还没有图。等模型在对话里发图（出图、截图、发参考图都算），它们会自己出现在这儿。'
            : '这一档是空的。'}
        </div>
      )}

      <div className="gallery-wall">
        {shown.map((it) => {
          const gen = retryGen.get(it.path) || 0;
          const bad = !it.missing && thumbBad.has(it.path);
          return (
            <figure
              key={it.path}
              className={`gallery-cell${it.missing ? ' missing' : ''}${bad ? ' bad' : ''}`}
              onClick={() => setOpen(it)}
              title={`${it.name}\n${fmtSize(it.bytes)} · ${fmtTime(it.at)}\n来自「${it.panelTitle || it.panelId}」`}
            >
              {it.missing ? (
                <div className="gallery-gone">
                  <span className="gallery-gone-name">{it.name}</span>
                  <span className="gallery-gone-note">文件已不在</span>
                </div>
              ) : bad ? (
                <div className="gallery-bad">
                  <span className="gallery-bad-name">{it.name}</span>
                  <span className="gallery-bad-note">预览加载失败</span>
                  <button
                    className="gallery-bad-retry"
                    onClick={(e) => {
                      // 别冒泡到 figure：点「重试」不该顺手把大图打开
                      e.stopPropagation();
                      retryOne(it.path);
                    }}
                    title="只重新加载这一张（文件还在，多半是这次没取到 / 没解成码）"
                  >
                    重试
                  </button>
                </div>
              ) : (
                <img
                  /* key 带上代数：换一条 src 但 URL 之外的缓存还在时，重挂载才真的重发请求 */
                  key={`${it.path}#${gen}`}
                  src={thumbUrl(it.path, gen)}
                  alt={it.name}
                  loading="lazy"
                  onError={() =>
                    setThumbBad((prev) => {
                      if (prev.has(it.path)) return prev;
                      const next = new Set(prev);
                      next.add(it.path);
                      return next;
                    })
                  }
                  onLoad={() =>
                    setThumbBad((prev) => {
                      if (!prev.has(it.path)) return prev;
                      const next = new Set(prev);
                      next.delete(it.path);
                      return next;
                    })
                  }
                />
              )}
              <figcaption>
                <span className="gallery-src">{it.panelTitle || it.panelId}</span>
                <span className="gallery-at">{fmtTime(it.at)}</span>
              </figcaption>
            </figure>
          );
        })}
      </div>

      {open && (
        <div className="gallery-lightbox" onClick={() => setOpen(null)}>
          <div className="gallery-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="gallery-lightbox-bar">
              <span className="gallery-lightbox-name">{open.name}</span>
              <span className="gallery-lightbox-meta">
                {fmtSize(open.bytes)} · {fmtTime(open.at)} · 来自「{open.panelTitle || open.panelId}」
              </span>
              <span className="gallery-spacer" />
              <button
                className="gallery-btn"
                onClick={() => void fs.write('.ensoul/state/gallery.open.json', JSON.stringify({ path: open.path, at: Date.now() }))}
                title="把这张图的路径记到工作区，方便别的面板引用"
              >
                记下路径
              </button>
              <button className="gallery-btn" onClick={() => setOpen(null)}>
                关闭
              </button>
            </div>
            {open.missing ? (
              <div className="gallery-blank">这个文件已经不在磁盘上了。</div>
            ) : bigBad ? (
              <div className="gallery-bad big">
                <span className="gallery-bad-note">预览加载失败</span>
                <button
                  className="gallery-bad-retry"
                  onClick={() => {
                    setBigBad(false);
                    setRetryGen((prev) => {
                      const next = new Map(prev);
                      next.set(open.path, (next.get(open.path) || 0) + 1);
                      return next;
                    });
                  }}
                  title="只重新加载这张大图（文件还在，多半是这次没取到 / 没解成码）"
                >
                  重试
                </button>
              </div>
            ) : (
              <img
                key={`${open.path}#big${retryGen.get(open.path) || 0}`}
                className="gallery-lightbox-img"
                src={thumbUrl(open.path, retryGen.get(open.path) || 0)}
                alt={open.name}
                onError={() => setBigBad(true)}
              />
            )}
            {open.said && <div className="gallery-lightbox-said">{open.said}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
