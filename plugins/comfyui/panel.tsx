import React from 'react';
import { CardPanel } from './card-panel';
import { cardMessage, cardTitle, type GalleryCard, type CharacterCard, type StyleCard } from './cards';
import { favoritePath, favorites, FAVORITES_FILE, useCollectionScope } from './collections';
import { readVersionedJson, updateVersionedJson } from '../../src/renderer/core/versioned-json';
import { useWorkspace } from '../../src/renderer/core/useWorkspace';
import { fileListError } from '../../src/renderer/core/fs-list';
import { absOf } from '../../src/renderer/panel/chat/shot-store';
import { errText } from '../../src/renderer/panel/chat/outboxEdit';
import { fileUrl as shotUrl, readServiceBase, svcUrl } from '../../src/renderer/ui/file-open';
import { api } from '../../src/renderer/core/api';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * ComfyUI 管理器 —— 工作流与模型的可视化管理台。
 *
 * 分工（谁写谁读，一个字都别越界）：
 *   .ensoul/comfyui/workflows/*.json   插件管真身（save/delete），这里只读 + 发改名命令
 *   .ensoul/comfyui/meta.json          这张脸自己读写：工作流描述、模型风格描述
 *   .ensoul/state/comfyui.cmd.json     脸写、插件读的命令队列（改名 / 出图，认 seq）
 *
 * 接线视图是**只读**的：按节点逐张卡片渲染，引用画成「← #N 节点类型」，占位符高亮。
 * 不给编辑 —— 改接线是改 API JSON，错了 comfyui_run 直接失败，得走对话或 ComfyUI 本体。
 */

const WF_DIR = '.ensoul/comfyui/workflows';
const META_FILE = '.ensoul/comfyui/meta.json';
const RULES_FILE = '.ensoul/comfyui/rules.json';
const CMD_FILE = '.ensoul/state/comfyui.cmd.json';
/** 插件跑完出图后写的状态：进度 + 最近几张成品（脸每两秒读一次） */
const DRAW_FILE = '.ensoul/state/comfyui-draw.json';
/** 插件维护的出图参数档案：文件名 → { workflow, prompt, negative, seed, params } */
const IMAGE_META_FILE = '.ensoul/state/comfyui-image-meta.json';
/**
 * 轻量索引由插件在写入完整档案时重建。保留工作流、参数、种子、负向提示和源图路径。
 * 完整档案还含提示词正文，超出文件桥上限时可以从原图的 PNG 元数据读提示词。
 */
const IMAGE_INDEX_FILE = '.ensoul/state/comfyui-image-index.json';
/**
 * 「按风格改写提示词」的回执 —— 插件写、这张脸读。
 *
 * 为什么要文件：模型只在主进程够得着（api.askModel），脸跑在渲染层。
 * 面板把请求发进命令队列（comfyui.cmd.json），插件问完模型把结果写在这儿。
 */
const ASK_FILE = '.ensoul/state/comfyui-ask.json';

const PH = { prompt: '{{prompt}}', seed: '{{seed}}', image: '{{image}}' };
const PH_OLD = { prompt: '%prompt%', seed: '%seed%', image: '%image%' };

interface Meta {
  workflows: Record<string, string>;
  models: Record<string, string>;
  /** 工作流分组：name → 组名（空 = 未分组）。不写进就当作未分组 */
  groups?: Record<string, string>;
  /** 被收进「隐藏」的工作流名 —— 88 份里常用的就那么几个 */
  hidden?: string[];
}

/** 一条出图规则：no 是它在追加序列里的编号（只增不改） */
interface Rule { no: number; text: string }

interface WfRow { name: string; size: number }

interface WfNode { id: string; class_type?: string; inputs?: Record<string, unknown> }

const EMPTY_META: Meta = { workflows: {}, models: {}, groups: {}, hidden: [] };

function parseMeta(text: string): Meta {
  try {
    const j = JSON.parse(text || '{}');
    return {
      workflows: j && typeof j.workflows === 'object' && j.workflows ? j.workflows : {},
      models: j && typeof j.models === 'object' && j.models ? j.models : {},
      groups: j && typeof j.groups === 'object' && j.groups ? j.groups : {},
      hidden: Array.isArray(j && j.hidden) ? j.hidden.map(String) : [],
    };
  } catch {
    return { workflows: {}, models: {}, groups: {}, hidden: [] };
  }
}

/** 两份工作流清单是否一样（按名字+大小）：一样就沿用旧引用，省得每 3 秒整屏重排 */
function sameRows(a: WfRow[], b: WfRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].size !== b[i].size) return false;
  }
  return true;
}

/** 读工作流 JSON：认 API 格式（{id:{class_type,inputs}}），也认 UI 导出格式（{nodes:[…]}） */
function parseWf(text: string): WfNode[] | null {
  let j: any;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object') return null;

  // UI 导出格式：{ nodes: [{ id, type, widgets_values, inputs }] }
  if (Array.isArray(j.nodes)) {
    return j.nodes.map((n: any) => ({
      id: String(n.id ?? '?'),
      class_type: String(n.type ?? n.class_type ?? '?'),
      inputs: n.inputs && typeof n.inputs === 'object' ? n.inputs : {},
      __ui: true,
    })) as WfNode[];
  }

  const ids = Object.keys(j);
  ids.sort((a, b) => {
    const na = Number(a); const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.localeCompare(b);
  });
  return ids.map((id) => ({ id, ...(j[id] || {}) }));
}

/** 节点类型的人话标签；没列到的原样显示 */
const CLS: Record<string, string> = {
  CheckpointLoaderSimple: '模型加载',
  CheckpointLoader: '模型加载',
  UNETLoader: 'UNET 加载',
  CLIPLoader: 'CLIP 加载',
  VAELoader: 'VAE 加载',
  LoraLoader: 'LoRA 加载',
  LoraLoaderModelOnly: 'LoRA 加载',
  ControlNetLoader: 'ControlNet 加载',
  ControlNetApply: 'ControlNet 应用',
  UpscaleModelLoader: '放大模型加载',
  ImageUpscaleWithModel: '模型放大',
  CLIPTextEncode: '文本编码',
  KSampler: '采样',
  KSamplerAdvanced: '采样（高级）',
  EmptyLatentImage: '空白潜空间',
  EmptySD3LatentImage: '空白潜空间',
  VAEDecode: 'VAE 解码',
  VAEEncode: 'VAE 编码',
  VAEEncodeForInpaint: 'VAE 编码（修补）',
  SaveImage: '保存图片',
  PreviewImage: '预览图片',
  LoadImage: '读入图片',
  GrowMask: '扩张遮罩',
  FeatherMask: '羽化遮罩',
  ImageScale: '图像缩放',
};

// ══════════════════════════════════════════════════════════════════════
// 接线图：盒子 + 贝塞尔连线，自动分层布局（只读，但看着像 ComfyUI 原生）
// ══════════════════════════════════════════════════════════════════════

type NKind = 'load' | 'text' | 'sample' | 'latent' | 'vae' | 'mask' | 'image' | 'out' | 'other';

/** 盒子头上色用的粗分类 —— 一眼分出「加载 / 文本 / 采样 / 解码 / 输出」 */
function kindOf(cls: string): NKind {
  const c = cls.toLowerCase();
  if (/(checkpoint|unetloader|loraloader|cliploader|vaeloader|controlnetloader|upscalemodelloader|ipadapter)/.test(c)) return 'load';
  if (c.indexOf('encode') >= 0 && c.indexOf('clip') >= 0) return 'text';
  if (c.indexOf('ksampler') === 0) return 'sample';
  if (c.indexOf('empty') === 0) return 'latent';
  if (c.indexOf('vae') >= 0) return 'vae';
  if (c.indexOf('mask') >= 0) return 'mask';
  if (c.indexOf('save') >= 0 || c.indexOf('preview') >= 0) return 'out';
  if (c.indexOf('image') >= 0) return 'image';
  return 'other';
}

const G_W = 210;
const G_HEAD = 26;
const G_ROW = 18;
const G_LABEL = 17;
const G_MAXROWS = 8;
const G_GAPX = 52;

function cut(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

interface GRowB { k: string; v: string; ref: boolean; ph: boolean }

interface GBox {
  id: string; cls: string; label: string; kind: NKind;
  rows: GRowB[]; more: number; rowAt: Record<string, number>;
  x: number; y: number; w: number; h: number;
}

interface GEdge { key: string; from: string; to: string; name: string }

/** 盒子正文那几行：引用画成 #目标，标量截断；超出上限就记个「+N 项」 */
function graphRows(n: WfNode): { rows: GRowB[]; more: number; rowAt: Record<string, number> } {
  const rows: GRowB[] = [];
  const rowAt: Record<string, number> = {};
  let more = 0;
  for (const [k, v] of Object.entries((n.inputs || {}) as Record<string, unknown>)) {
    if (rows.length >= G_MAXROWS) { more++; continue; }
    rowAt[k] = rows.length;
    if (isRef(v)) rows.push({ k, v: '#' + String(v[0]), ref: true, ph: false });
    else if (typeof v === 'string') rows.push({ k, v: cut(v, 16), ref: false, ph: hasAnyPh(v) });
    else rows.push({ k, v: cut(JSON.stringify(v), 16), ref: false, ph: false });
  }
  return { rows, more, rowAt };
}

/**
 * DAG 分层布局：x 按「最长路径」分层，y 往「前驱中心」上靠，跑三遍就挺齐了。
 * 跟 XMind / ComfyUI 原生一个路子：左进右出，源头在左，产物在右。
 */
function layoutGraph(nodes: WfNode[]) {
  const byId = new Map<string, WfNode>();
  for (const n of nodes) byId.set(String(n.id), n);
  const ids = nodes.map((n) => String(n.id));

  const preds = new Map<string, string[]>();
  const edges: GEdge[] = [];
  for (const id of ids) preds.set(id, []);
  for (const n of nodes) {
    const to = String(n.id);
    for (const [k, v] of Object.entries((n.inputs || {}) as Record<string, unknown>)) {
      if (!isRef(v)) continue;
      const from = String(v[0]);
      if (!byId.has(from)) continue;
      edges.push({ key: from + '>' + to + '/' + k, from, to, name: k });
      if (preds.get(to)!.indexOf(from) < 0) preds.get(to)!.push(from);
    }
  }

  const layer = new Map<string, number>();
  const walk = (id: string, seen: Record<string, boolean>): number => {
    const got = layer.get(id);
    if (got !== undefined) return got;
    if (seen[id]) return 0;
    seen[id] = true;
    let deep = 0;
    for (const p of preds.get(id) || []) deep = Math.max(deep, walk(p, seen) + 1);
    delete seen[id];
    layer.set(id, deep);
    return deep;
  };
  for (const id of ids) walk(id, {});

  const cols = new Map<number, string[]>();
  for (const id of ids) {
    const L = layer.get(id) || 0;
    const list = cols.get(L);
    if (list) list.push(id); else cols.set(L, [id]);
  }
  const order = [...cols.keys()].sort((a, b) => a - b);

  const box = new Map<string, GBox>();
  for (const id of ids) {
    const raw = byId.get(id)!;
    const cls = String(raw.class_type || '?');
    const gr = graphRows(raw);
    const lines = gr.rows.length + (gr.more ? 1 : 0);
    box.set(id, {
      id, cls, label: CLS[cls] || '', kind: kindOf(cls),
      rows: gr.rows, more: gr.more, rowAt: gr.rowAt,
      x: 0, y: 0, w: G_W, h: G_HEAD + Math.max(1, lines) * G_ROW + G_LABEL + 6,
    });
  }

  const GAPY = 26;
  const mid = (id: string) => { const b = box.get(id)!; return b.y + b.h / 2; };

  for (let pass = 0; pass < 3; pass++) {
    for (const L of order) {
      const list = cols.get(L)!;
      for (const id of list) box.get(id)!.x = L * (G_W + G_GAPX);

      const want: Record<string, number> = {};
      if (L > 0) {
        for (const id of list) {
          const ps = preds.get(id) || [];
          let sum = 0;
          for (const p of ps) sum += mid(p);
          want[id] = ps.length ? sum / ps.length : mid(id);
        }
        list.sort((a, b) => {
          const d = (want[a] || 0) - (want[b] || 0);
          return d !== 0 ? d : (a < b ? -1 : 1);
        });
      }

      let y = 0;
      for (const id of list) {
        const b = box.get(id)!;
        if (L > 0) y = Math.max(y, (want[id] || 0) - b.h / 2);
        b.y = y;
        y += b.h + GAPY;
      }
      // 整列居中，别让某一列吊在天上
      let top = Infinity; let bottom = -Infinity;
      for (const id of list) { const b = box.get(id)!; top = Math.min(top, b.y); bottom = Math.max(bottom, b.y + b.h); }
      const shift = -(top + bottom) / 2;
      for (const id of list) box.get(id)!.y += shift;
    }
  }

  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const id of ids) {
    const b = box.get(id)!;
    minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
  }
  const PAD = 20;
  for (const id of ids) { const b = box.get(id)!; b.x += PAD - minX; b.y += PAD - minY; }

  return {
    list: ids.map((id) => box.get(id)!),
    map: box,
    edges,
    width: Math.max(1, maxX - minX) + PAD * 2,
    height: Math.max(1, maxY - minY) + PAD * 2,
  };
}

function isRef(v: unknown): v is [string, number] {
  return Array.isArray(v) && v.length >= 2 && typeof v[0] === 'string';
}

/** 值里含任意一种已知占位符（两种写法都算）—— 用来决定要不要高亮这一格 */
const PH_ALL = [PH.prompt, PH.seed, PH.image, PH_OLD.prompt, PH_OLD.seed, PH_OLD.image];
function hasAnyPh(v: unknown): boolean {
  return typeof v === 'string' && PH_ALL.some((p) => v.includes(p));
}


const kb = (n: number) => Math.max(1, Math.round(n / 1024)) + ' KB';

const LEGEND: Record<NKind, string> = {
  load: '加载', text: '文本', sample: '采样', latent: '潜空间',
  vae: 'VAE', mask: '遮罩', image: '图像', out: '输出', other: '其它',
};

/*
 * 节点分类色 —— **降饱和**的一档。
 *
 * 这些颜色是接线图的图例（加载/文本/采样…），必须彼此可分，所以不能全走灰；
 * 但原来那组（#8b6cf0 #e0574a …）饱和度太高，一张图里七八个色块跳出来，
 * 整块面板就变成"配色板"，跟这版"只留一处强调色"的口径打架。
 * 这里统一往灰里掺：还能分得清，但不抢戏。
 */
const KIND_COLOR: Record<NKind, string> = {
  load: '#7d6cb0', text: '#b08a4a', sample: '#b0655e', latent: '#5a88b0',
  vae: '#4f938a', mask: '#9478ad', image: '#5f9a78', out: '#4f8f72', other: '#7a8699',
};

/**
 * 接线图 —— 真正的一张节点图：盒子在左、产物在右，连线是贝塞尔曲线。
 *
 * 只读，但看和，操作上和 ComfyUI 原生一致：
 *   · 拖空白处平移，滚轮缩放（以指针为锚），右上角有 +/−/归位
 *   · 悬停或点中一个盒子 → 只高亮它和它的上下游连线，其余压暗
 *   · 连接线的落点对准**目标节点的那一行输入**，不是笼统的盒子中心
 *
 * 不给拖拽/连线编辑 —— 改接线是改 API JSON，错了 comfyui_run 直接失败，得走对话或 ComfyUI 本体。
 */
function WiringGraph({ nodes, name, onBack }: { nodes: WfNode[]; name: string; onBack: () => void }) {
  const graph = React.useMemo(() => layoutGraph(nodes), [nodes]);
  const [view, setView] = React.useState({ x: 0, y: 0, k: 1 });
  const [lit, setLit] = React.useState<string | null>(null);
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const drag = React.useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);


  /** 把整张图缩放到刚好填进画布（留一点边）—— 换工作流、改窗口尺寸时都重算 */
  const fit = React.useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const k = Math.min(1.6, Math.max(0.34, Math.min(
      (r.width - 28) / Math.max(1, graph.width),
      (r.height - 28) / Math.max(1, graph.height),
      1.1,
    )));
    setView({ k, x: (r.width - graph.width * k) / 2, y: (r.height - graph.height * k) / 2 });
  }, [graph.width, graph.height]);

  React.useEffect(() => {
    setLit(null);
    fit();
  }, [name, fit]);

  // 画布尺寸变了（分栏拖动、窗口缩放）也重新适配一次
  React.useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  // 滚轮缩放：得用原生监听才能 preventDefault（React 的 wheel 是被动的）
  React.useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setView((v) => {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const k2 = Math.min(2.4, Math.max(0.6, v.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
        // 让指针下的那个点保持不动
        const wx = (px - v.x) / v.k;
        const wy = (py - v.y) / v.k;
        return { k: k2, x: px - wx * k2, y: py - wy * k2 };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const onDown = (e: React.MouseEvent) => {
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
  };
  const onMove = (e: React.MouseEvent) => {
    const d = drag.current;
    if (!d) return;
    setView((v) => ({ ...v, x: d.vx + (e.clientX - d.x), y: d.vy + (e.clientY - d.y) }));
  };
  const onUp = () => { drag.current = null; };

  const zoom = (f: number) => setView((v) => ({ ...v, k: Math.min(2.4, Math.max(0.6, v.k * f)) }));
  const reset = () => fit();

  /** 高亮集合：点中的盒子、它左右两跳的邻居，以及牵涉到的连线 */
  const { litNodes, litEdges } = React.useMemo(() => {
    if (!lit) return { litNodes: null as Set<string> | null, litEdges: null as Set<string> | null };
    const ns = new Set<string>([lit]);
    for (const e of graph.edges) {
      if (e.from === lit) ns.add(e.to);
      if (e.to === lit) ns.add(e.from);
    }
    const es = new Set<string>();
    for (const e of graph.edges) if (e.from === lit || e.to === lit) es.add(e.key);
    return { litNodes: ns, litEdges: es };
  }, [lit, graph]);

  const dim = (id: string) => litNodes !== null && !litNodes.has(id);

  const model = nodes.find((n) => String(n.class_type || '').startsWith('CheckpointLoader'));
  const latent = nodes.find((n) => String(n.class_type || '').startsWith('Empty'));
  const sampler = nodes.find((n) => String(n.class_type || '').startsWith('KSampler'));
  const flat = JSON.stringify(nodes.map((n) => n.inputs || {}));
  const hasPrompt = [PH.prompt, PH_OLD.prompt].some((p) => flat.indexOf(p) >= 0);
  const hasImage = [PH.image, PH_OLD.image].some((p) => flat.indexOf(p) >= 0);
  const hasSeed = [PH.seed, PH_OLD.seed].some((p) => flat.indexOf(p) >= 0);

  return (
    <div className='cm-wiring'>
      <div className='cm-bar'>
        <span className='cm-cur'>{name}</span>
        {onBack && <button className='cm-btn cm-btn-xs' onClick={onBack} title='回到工作流列表'>换一份</button>}
        <span className='cm-gap' />
        <span className='cm-chip'>{nodes.length} 个节点</span>
        <span className='cm-chip'>{graph.edges.length} 条连线</span>
      </div>
      <div className='cm-sum'>
        {model && <span className='cm-chip cm-chip-k'><b>模型</b>{String(model.inputs?.ckpt_name || '')}</span>}
        {latent && latent.inputs && (
          <span className='cm-chip cm-chip-k'><b>尺寸</b>{String(latent.inputs.width)}×{String(latent.inputs.height)}</span>
        )}
        {sampler && sampler.inputs && (
          <span className='cm-chip cm-chip-k'>
            <b>采样</b>{String(sampler.inputs.steps)} 步 · cfg {String(sampler.inputs.cfg)} · {String(sampler.inputs.sampler_name || '')}
          </span>
        )}
        {hasPrompt && <span className='cm-chip cm-slot'>文生图 {'{{prompt}}'}</span>}
        {hasImage && <span className='cm-chip cm-slot'>图生图 {'{{image}}'}</span>}
        {hasSeed && <span className='cm-chip cm-slot'>含 {'{{seed}}'}</span>}
      </div>
      {nodes.some((n: any) => n.__ui) && (
        <div className='cm-note cm-warn'>
          这份像是 ComfyUI 界面导出的格式，连线可能不全。要让 comfyui_run 跑得动，请在 ComfyUI 里用「导出（API）」存一份。
        </div>
      )}
      <div className='cm-graph' ref={wrapRef}
        onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={onUp}>
        <svg width='100%' height='100%'>
          <g transform={`translate(${view.x}, ${view.y}) scale(${view.k})`}>
            {graph.edges.map((e) => {
              const a = graph.map.get(e.from);
              const b = graph.map.get(e.to);
              if (!a || !b) return null;
              const x1 = a.x + a.w;
              const y1 = a.y + G_HEAD + (a.rows.length * G_ROW) / 2 + 4;
              const ri = b.rowAt[e.name];
              const x2 = b.x;
              const y2 = ri === undefined ? b.y + b.h / 2 : b.y + G_HEAD + (ri + 0.5) * G_ROW;
              const dx = Math.max(30, Math.abs(x2 - x1) * 0.5);
              const on = litEdges === null || litEdges.has(e.key);
              return (
                <path key={e.key}
                  className={'cm-edge' + (litEdges && litEdges.has(e.key) ? ' is-on' : '')}
                  opacity={on ? 1 : 0.14}
                  d={`M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`} />
              );
            })}
            {graph.list.map((b) => {
              const color = KIND_COLOR[b.kind];
              const active = lit === b.id;
              return (
                <g key={b.id} className='cm-gnode'
                  onMouseEnter={() => setLit(b.id)} onMouseLeave={() => setLit(null)}
                  opacity={dim(b.id) ? 0.22 : 1}>
                  <rect className={'cm-gbox' + (active ? ' is-on' : '')}
                    x={b.x} y={b.y} width={b.w} height={b.h} rx={8} />
                  <path d={`M ${b.x} ${b.y + 8} a 8 8 0 0 1 8 -8 h ${b.w - 16} a 8 8 0 0 1 8 8 v ${G_HEAD - 8} h ${-(b.w)} z`}
                    fill={color} opacity={active ? 1 : 0.85} />
                  <text className='cm-gid' x={b.x + 8} y={b.y + 15}>#{b.id}</text>
                  <text className='cm-gcls' x={b.x + b.w - 8} y={b.y + 15} textAnchor='end'>
                    {cut(b.cls, 26)}
                  </text>
                  {b.rows.map((r, i) => {
                    const yy = b.y + G_HEAD + (i + 0.5) * G_ROW;
                    return (
                      <g key={r.k}>
                        <text className='cm-gk' x={b.x + 9} y={yy + 4}>{cut(r.k, 13)}</text>
                        <text className={'cm-gv' + (r.ph ? ' is-ph' : '') + (r.ref ? ' is-ref' : '')}
                          x={b.x + b.w - 9} y={yy + 4} textAnchor='end'>
                          {r.ref ? '◀ ' + r.v : r.v}
                        </text>
                      </g>
                    );
                  })}
                  {b.more > 0 && (
                    <text className='cm-gmore' x={b.x + 9} y={b.y + G_HEAD + b.rows.length * G_ROW + 6}>
                      + 还有 {b.more} 项
                    </text>
                  )}
                  {b.label && (
                    <text className='cm-glabel' x={b.x + 9} y={b.y + b.h - 5}>{b.label}</text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
        <div className='cm-zoombar'>
          <button className='cm-btn' onClick={() => zoom(1.2)} title='放大'>＋</button>
          <button className='cm-btn' onClick={() => zoom(1 / 1.2)} title='缩小'>－</button>
          <button className='cm-btn' onClick={reset} title='归位'>归位</button>
        </div>
        <div className='cm-legend'>
          {(['load', 'text', 'sample', 'latent', 'vae', 'out'] as NKind[]).map((k) => (
            <span className='cm-legend-i' key={k}>
              <i style={{ background: KIND_COLOR[k] }} />
              {LEGEND[k]}
            </span>
          ))}
        </div>
      </div>
      <div className='cm-note'>连线为只读；拖空白平移、滚轮缩放、悬停看上下游。改接线请在 ComfyUI 里改完用「导出（API）」存回来。</div>
    </div>
  );
}


/**
 * 出图规则面板 —— 追加式的「默认规矩」：规则1、规则2……
 * 存在 .ensoul/comfyui/rules.json，插件每轮把它塞回对话，
 * 所以不管工作流文件怎么改，新会话出图照样吃这几条默认。
 * 一行一条（「默认尺寸 1280x720」这样写就成），改完即存。
 */
function RulesPanel({ rules, draft, onDraft, onAdd, onRemove }: {
  rules: Rule[];
  draft: string;
  onDraft: (s: string) => void;
  onAdd: () => void;
  onRemove: (no: number) => void;
}) {
  return (
    <div className='cm-rules'>
      <div className='cm-params-head'>出图规则<span className='cm-count'>新会话里默认按这些来（追加式）</span></div>
      {rules.length === 0 && (
        <div className='cm-rules-empty'>还没有规则。下面写一条，例如「默认画布 1280x720」「默认 20 步」。</div>
      )}
      {rules.map((r) => (
        <div className='cm-rule' key={r.no}>
          <span className='cm-rule-no'>规则{r.no}</span>
          <span className='cm-rule-tx'>{r.text}</span>
          <button className='cm-rule-x' title='删除这条规则' onClick={() => onRemove(r.no)}>✕</button>
        </div>
      ))}
      <div className='cm-rules-add'>
        <input value={draft} placeholder='追加一条规则，例如：默认 20 步'
          onChange={(e) => onDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onAdd(); }} />
        <button className='cm-btn cm-primary' onClick={onAdd}>追加</button>
      </div>
    </div>
  );
}

interface DrawState {
  cardNotes?: string[];
  workspace?: string;
  running?: boolean; error?: string; file?: string;
  name?: string; seed?: number; prompt?: string;
  startedAt?: number; doneAt?: number;
  items?: DrawItem[];
}

/** 一条出图记录 —— 插件出图时写下来的"这次的真相" */
interface DrawItem {
  file: string;      // 工作区相对路径（comfyui/out/x.png）
  name: string;      // 工作流名
  seed?: number;
  prompt?: string;
  at: number;
  params?: Record<string, unknown>;  // steps / cfg / sampler / size / model
}

/** 作品墙里的一张图 */
interface WorkItem {
  catalogGeneration: number;
  file: string;
  rel?: string;
  name: string;
  /**
   * 从哪张图**编辑**出来的（只有图生图的成品才有）。
   * 空/没有 = 这张图是起点（文生图），不是谁的成品。
   *
   * 为什么挂在项上：作品墙上要**一眼分出**"我自己画的"和"我改出来的" ——
   * 两者混在一起，用户看不出墙上哪几张其实是同一个源头的产物。
   */
  srcImage?: string;
  /** 从元数据生成易于识别的标题。 */
  desc?: string;
}

/**
 * 出图工作台 —— 这块面板唯一 gallery 干不了的事。
 *
 * 为什么要有：作品墙（gallery）只收「已经发给用户看过的图」，它不收图也不产图；
 * 用户真正缺的是「在这儿填提示词、挑工作流、点一下就出，出来能连着试几张」。
 *
 * 脸开不了 HTTP，所以真跑图的是插件：这里只往命令队列写一条 draw，
 * 插件跑完把结果写进 .ensoul/state/comfyui-draw.json，这里轮询着读。
 */
function DrawPanel({ open, fs, sendCmd, flash, wfNodes, workspace, selection, removeCard, prompt, setPrompt, neg, setNeg }: {
  open: string | null;
  fs: PanelFaceProps['fs'];
  sendCmd: (cmds: any[], expectedWorkspace?: string) => Promise<void>;
  flash: (msg: string, bad?: boolean) => void;
  wfNodes: WfNode[] | null;
  workspace: string;
  selection: DrawCardSelection;
  removeCard: (id: string) => void;
  prompt: string;
  setPrompt: (text: string) => void;
  neg: string;
  setNeg: (text: string) => void;
}) {
  const [seed, setSeed] = React.useState('');
  const [state, setState] = React.useState<DrawState>({});
  const [now, setNow] = React.useState(Date.now());
  /** 工作区绝对路径 —— 出图记录里存的是相对路径（comfyui/out/x.png），
   *  直接喂给 <img> 拼出来是没有盘符的 file:///comfyui/...，一张裂图。
   *  必须自己接上工作区根，跟作品墙那边同一个道理。 */
  const [root, setRoot] = React.useState('');
  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = String(await api.fs.root() || '').replace(/[\\/]+$/, '');
        if (alive) setRoot(r);
      } catch { /* 拿不到就退化成相对拼接 */ }
    })();
    return () => { alive = false; };
  }, []);
  /** 相对路径 → 能直接显示的地址 */
  const absUrl = (rel?: string) => {
    const s = String(rel || '').replace(/\\/g, '/');
    if (!s) return '';
    if (/^[a-zA-Z]:\//.test(s)) return shotUrl(s);
    return shotUrl(root ? root + '/' + s.replace(/^\/+/, '') : s);
  };

  const read = React.useCallback(async () => {
    try {
      const next = JSON.parse((await fs.read(DRAW_FILE)) || '{}') as DrawState;
      setState(next.workspace && next.workspace !== workspace ? {} : next);
    } catch { /* 没跑过就是空的 */ }
  }, [fs, workspace]);

  React.useEffect(() => {
    void read();
    const t1 = setInterval(() => void read(), 2000);
    const t2 = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(t1); clearInterval(t2); };
  }, [read]);

  /** 从工作流里认出「负面提示词」那一格 —— 出图时要把它和正向分开填 */
  const negField = React.useMemo(() => {
    if (!wfNodes) return '';
    for (const n of wfNodes) {
      const ins = (n.inputs || {}) as Record<string, unknown>;
      if (typeof ins.text === 'string' && ins.text.length > 40
        && !ins.text.includes('{{prompt}}') && ins.text.includes(',')) {
        return String(n.id) + '.inputs.text';
      }
    }
    return '';
  }, [wfNodes]);

  const run = async (again = false) => {
    if (!open) { flash('先从左栏挑一份工作流', true); return; }
    const text = (prompt || (again && state.prompt) || '').trim();
    if (!text) { flash('提示词是空的', true); return; }
    const set: Record<string, unknown> = {};
    if (!selection.style && negField && neg.trim()) set[negField] = neg.trim();
    // 尺寸/步数等由「出图规则」管，这里只发提示词与 seed
    const s = String(seed).trim();
    try {
      await sendCmd([{
        action: 'draw', name: open, prompt: text,
        seed: s && Number.isFinite(Number(s)) ? Number(s) : undefined,
        style: selection.style?.id,
        characters: selection.characters.length ? selection.characters.map(card => card.id) : undefined,
        negative: selection.style ? neg.trim() : undefined,
        set: Object.keys(set).length ? set : undefined,
      }], workspace);
      flash('已提交出图：' + open);
      setTimeout(() => void read(), 800);
    } catch (error) {
      flash(cardMessage('提交出图失败：{error}', { error: errText(error) }), true);
    }
  };

  const secs = state.running && state.startedAt ? Math.max(0, Math.round((now - state.startedAt) / 1000)) : 0;
  const items = state.items || [];

  return (
    <div className='cm-draw'>
      {/*
        窄侧栏中提示词占两行，负面词和 seed 共用一行，给预览舞台保留空间。
        表单过高会让舞台超出 cm-body.cm-split 的可见范围。
      */}
      <div className='cm-draw-form'>
        {(selection.style || selection.characters.length > 0) && <div className='cm-draw-card-list'>
          {[...(selection.style ? [selection.style] : []), ...selection.characters].map(card =>
            <button className='cm-btn cm-btn-xs' key={card.id} aria-label={cardMessage('移除 {name}', { name: cardTitle(card) })}
              onClick={() => removeCard(card.id)}>{cardTitle(card)} ×</button>)}
        </div>}
        <textarea className='cm-draw-prompt' rows={2} value={prompt}
          placeholder={open ? '这次画什么（英文通常更稳）' : '先从左栏挑一份工作流'}
          onChange={(e) => setPrompt(e.target.value)} />
        <div className='cm-draw-row'>
          <input className='cm-draw-neg' value={neg} onChange={(e) => setNeg(e.target.value)}
            placeholder={selection.style ? cardMessage('负面提示词（可选）') : negField ? '负面提示词（可选，会写进 ' + negField + '）' : '这份工作流没有认出负面提示词格'} />
          <input className='cm-draw-seed' value={seed} onChange={(e) => setSeed(e.target.value)}
            placeholder='seed（空=随机）' />
        </div>
        <div className='cm-draw-row'>
          <span className='cm-gap' />
          <button className='cm-btn' onClick={() => void run(true)} disabled={!open || !!state.running}>再来一张</button>
          <button className='cm-btn cm-primary' onClick={() => void run(false)} disabled={!open || !!state.running}>
            {state.running ? '出图中 ' + secs + 's' : '生成'}
          </button>
        </div>
        {!open && <div className='cm-note'>左栏点一份工作流，这里就能出图。</div>}
        {state.error && <div className='cm-note cm-warn'>上次没成：{state.error}</div>}
        {!state.error && state.cardNotes?.map(note => <div key={note} className='cm-note'>{note}</div>)}
      </div>

      <div className='cm-draw-stage'>
        {state.running && (
          <div className='cm-draw-wait'>
            <div className='cm-draw-spin' />
            <div>正在跑 {state.name || open}…{secs}s</div>
          </div>
        )}
        {!state.running && state.file && (
          <a className='cm-draw-hero' href={absUrl(state.file)} target='_blank' rel='noreferrer'>
            <img src={absUrl(state.file)} alt='出图' />
          </a>
        )}
        {!state.running && !state.file && (
          <div className='cm-draw-blank'>出来的图会显示在这儿</div>
        )}
      </div>

      {items.length > 0 && (
        <div className='cm-draw-strip'>
          {items.map((it) => (
            <a className='cm-draw-thumb' key={it.file + it.at} href={absUrl(it.file)} target='_blank' rel='noreferrer'
              title={it.prompt}>
              <img src={absUrl(it.file)} alt={it.name} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 作品分区 —— 出图产出的所有图，支持收藏与分页。
 *
 * 数据来源：出图目录里真实的文件（不是某一轮对话的残留）。
 * 收藏写 .ensoul/state/gallery-favorites.json（gallery 插件读同一份，
 * 所以这边点 ❤️ → 作品墙那边也亮）。
 */
const DEFAULT_OUT_DIR = 'comfyui/out';
const WORKS_PAGE_SIZE = 24;
const WORKS_GAP = 16;
const WORKS_FALLBACK_RATIO = 0.7;
/** 每张作品的一句中文画面描述，按文件名索引。 */
const IMAGE_DESC_FILE = '.ensoul/state/comfyui-image-desc.json';

type WorkLabelSnapshot =
  | { status: 'ready'; labels: Record<string, string>; legacy: boolean }
  | { status: 'missing' | 'unavailable' };

type WorkLabelKind = 'descriptions' | 'sources';

function parseWorkLabels(doc: unknown, field?: 'sourceImage'): WorkLabelSnapshot {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { status: 'unavailable' };
  const labels: Record<string, string> = Object.create(null);
  let legacy = false;
  for (const [name, row] of Object.entries(doc as Record<string, unknown>)) {
    if (field && (!row || typeof row !== 'object' || Array.isArray(row))) return { status: 'unavailable' };
    const label = field ? (row as Record<string, unknown>)[field] : row;
    if (field && label == null) {
      legacy = true;
      continue;
    }
    if (typeof label !== 'string') return { status: 'unavailable' };
    labels[name] = label.trim();
  }
  return { status: 'ready', labels, legacy };
}

/** 未挂载返回 null，读取失败留待后续刷新。 */
async function readWorksSection(id: string): Promise<Record<string, unknown> | null | undefined> {
  try {
    const view = await api.ext.mountedSection('comfyui', id);
    if (view === null) return null;
    const raw = view?.rows.find(row => row.id === 'json')?.value;
    if (typeof raw !== 'string') return;
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) {
    if (String(error).endsWith("No handler registered for 'ext:mountedSection'")) return null;
  }
}

function workDirectory(reply: Record<string, unknown> | null | undefined, workspace: string, known: boolean) {
  if (reply === null && !known) return { directory: DEFAULT_OUT_DIR };
  if (reply?.workspace !== workspace) return;
  if (typeof reply.error === 'string' && reply.error) return { directory: null, error: reply.error };
  const { directory } = reply;
  if (typeof directory !== 'string' || /[\\\0]/.test(directory) || /^[A-Za-z]:/.test(directory)) return;
  if (directory === '.' || directory.split('/').every(part => part && part !== '.' && part !== '..')) return { directory };
}

async function readWorkLabels(fs: PanelFaceProps['fs'], file: string, field?: 'sourceImage'): Promise<WorkLabelSnapshot> {
  // 面板文件桥的包装函数也能在尚未更新的 preload 上存在。
  const preloadFs = api?.fs;
  const structured = typeof fs.readJson === 'function' && (!preloadFs || typeof preloadFs.readJson === 'function');
  try {
    let doc: unknown;
    if (structured) {
      const snapshot = await fs.readJson(file);
      if (snapshot.status === 'missing') return { status: 'missing' };
      if (snapshot.status !== 'ready') return { status: 'unavailable' };
      doc = snapshot.data;
    } else {
      const raw = await fs.read(file);
      if (/^读取失败[：:]\s*ENOENT\b/.test(raw)) return { status: 'missing' };
      doc = JSON.parse(raw);
    }

    return parseWorkLabels(doc, field);
  } catch (error) {
    return { status: !structured && (error as { code?: string } | null)?.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
}

interface WorksScroll {
  top: number;
  anchor?: { file: string; offset: number };
}

interface WorksPosition {
  directory: string;
  verified: boolean;
  query: string;
  onlyFav: boolean;
  limit: number;
  scroll: WorksScroll;
  ratios: Map<string, number>;
}

function WorksView({ fs, panelId, workspace, flash, sendCmd, position }: {
  fs: PanelFaceProps['fs'];
  panelId: string;
  workspace: string;
  flash: (msg: string, bad?: boolean) => void;
  sendCmd: (cmds: any[], expectedWorkspace?: string) => Promise<void>;
  position?: React.MutableRefObject<WorksPosition | null>;
}) {
  const isCurrent = useCollectionScope(workspace);
  const resumeScroll = React.useRef<WorksScroll | null>(null);
  const restoredTop = React.useRef<number>();
  const [items, setItems] = React.useState<WorkItem[]>([]);
  const [catalog, setCatalog] = React.useState({ revision: 0, error: '' });
  const catalogRead = React.useRef({
    requested: 0, committed: 0, checked: 0, generation: 0, known: false,
    directory: undefined as string | null | undefined,
  });
  const isCurrentCatalog = (generation: number) => isCurrent()
    && catalogRead.current.directory != null && generation === catalogRead.current.generation;
  const isCurrentWork = (item: WorkItem) => isCurrentCatalog(item.catalogGeneration);
  const [previewBase, setPreviewBase] = React.useState<string>();
  const previewPending = React.useRef(false);
  const failedPreview = React.useRef('');
  const refreshPreview = React.useCallback(() => {
    if (previewPending.current) return;
    previewPending.current = true;
    void readServiceBase(fs, 'thumbnail').then(base => {
      if (isCurrent()) setPreviewBase(base);
    }).finally(() => { previewPending.current = false; });
  }, [fs, isCurrent]);
  React.useEffect(refreshPreview, [refreshPreview]);
  React.useEffect(() => {
    if (!items.length || previewBase !== undefined) return;
    // 目录已经就绪时，给慢服务一个短期限，随后直接用本地原图。
    const timer = setTimeout(() => setPreviewBase(chosen => chosen ?? ''), 100);
    return () => clearTimeout(timer);
  }, [items.length, previewBase]);
  const [sources, setSources] = React.useState<Record<string, string>>({});
  const [descriptions, setDescriptions] = React.useState<Record<string, string>>({});
  const detailsRead = React.useRef({
    checking: false, versioned: false,
    pending: new Set<WorkLabelKind>(),
    versions: new Map<WorkLabelKind, string>(),
  });
  const [favs, setFavs] = React.useState<unknown[]>([]);
  const [favBusy, setFavBusy] = React.useState(false);
  const savingFav = React.useRef(false);
  const favRead = React.useRef(0);
  const favReadError = React.useRef('');
  const [onlyFav, setOnlyFav] = React.useState(false);
  const [limit, setLimit] = React.useState(WORKS_PAGE_SIZE);
  const [query, setQuery] = React.useState('');
  /**
   * 多选模式：墙上批量管理用（几十上百张时，一张张点 ✕ 太慢）。
   * 打开后点图不再放大，改成勾选；删除仍然先弹确认 —— 那一下是**真删盘上的文件**。
   */
  const [selectMode, setSelectMode] = React.useState(false);
  const [picked, setPicked] = React.useState<string[]>([]);
  const [delMany, setDelMany] = React.useState(false);
  /** 瀑布流内层的内容宽度和已量出的图片比例。 */
  const [gridW, setGridW] = React.useState(0);
  const [ratio, setRatio] = React.useState<Record<string, number>>({});
  const gridRef = React.useRef<HTMLDivElement | null>(null);
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  /**
   * 待确认删除的那张图（点 ✕ 先弹这一格，不直接动手）。
   * 删图和删工作流不一样：**这一下会把盘上的原图一起删掉**，救不回来。
   */
  const [delImg, setDelImg] = React.useState<WorkItem | null>(null);
  const [delBusy, setDelBusy] = React.useState(false);
  const [open, setOpen] = React.useState<WorkItem | null>(null);
  const reload = React.useCallback(async () => {
    if (!isCurrent()) return;
    const state = catalogRead.current;
    const request = ++state.requested;
    const reply = typeof api?.ext?.mountedSection === 'function' ? await readWorksSection('works-directory') : null;
    if (!isCurrent() || request <= state.checked) return;
    state.checked = request;
    const configuration = workDirectory(reply, workspace, state.known || position?.current?.verified === true);
    if (!configuration) {
      state.committed = request;
      setCatalog({ revision: request, error: '暂时读不到 ComfyUI 出图目录配置，请刷新重试。' });
      return;
    }
    state.known ||= reply !== null;
    const { directory, error: directoryError } = configuration;
    if (directory !== state.directory) {
      const saved = position?.current;
      const resume = state.directory === undefined && saved && saved.directory === directory ? saved : undefined;
      state.directory = directory;
      state.generation++;
      if (position) position.current = directory === null ? null : (resume ?? {
        directory, verified: state.known, query: '', onlyFav: false, limit: WORKS_PAGE_SIZE,
        scroll: { top: 0 }, ratios: new Map(),
      });
      resumeScroll.current = resume?.scroll ?? null;
      restoredTop.current = undefined;
      if (ratioTimer.current) clearTimeout(ratioTimer.current);
      ratioTimer.current = undefined;
      ratioBuf.current = {};
      setRatio(resume ? Object.fromEntries(resume.ratios) : {});
      setItems([]);
      setOpen(null);
      setDelImg(null);
      setDelMany(false);
      setDelBusy(false);
      setSelectMode(false);
      setPicked([]);
      setQuery(resume?.query ?? '');
      setOnlyFav(resume?.onlyFav ?? false);
      setLimit(resume?.limit ?? WORKS_PAGE_SIZE);
      if (gridRef.current) gridRef.current.scrollTop = 0;
      setCatalog({ revision: 0, error: '' });
    }
    if (directory === null) {
      state.committed = request;
      setCatalog({ revision: request, error: directoryError || 'ComfyUI 出图目录无效。' });
      return;
    }

    const generation = state.generation;
    const root = workspace.replace(/[\\/]+$/, '');
    const prefix = directory === '.' ? '' : directory + '/';
    // 绝对路径可列举工作区里真实的 .ensoul 子目录，避免文件桥把它解释为应用数据。
    const target = /^\.ensoul(?:\/|$)/.test(directory) ? root + '/' + directory : directory;
    let names: string[] | undefined;
    let error = '';
    try {
      const list = await fs.list(target, { includeSize: false });
      const failure = fileListError(list || []);
      // 新目录在第一张图保存前可以确实不存在。
      if (failure && !/\bENOENT\b/.test(failure)) throw new Error(failure);
      names = (list || []).filter(f => !f.dir && !/[\\/]/.test(f.name) && /_\d{5}_\.(png|jpe?g|webp)$/i.test(f.name))
        .map(f => f.name).reverse();
    } catch (failure) {
      error = errText(failure);
    }
    if (!isCurrent() || generation !== state.generation || request <= state.committed) return;
    state.committed = request;
    if (names) setItems(previous => {
      if (previous.length === names.length && previous.every((item, i) => item.name === names[i])) return previous;
      return names.map(name => {
        const rel = prefix + name;
        return { rel, file: root + '/' + rel, name, catalogGeneration: generation };
      });
    });
    setCatalog({ revision: request, error });
    return names;
  }, [fs, isCurrent, position, workspace]);

  const verifyCurrentCatalog = async (generation: number) => {
    if (!isCurrentCatalog(generation)) return false;
    if (typeof api?.ext?.mountedSection !== 'function') return true;
    const reply = await readWorksSection('works-directory');
    if (!isCurrentCatalog(generation)) return false;
    const state = catalogRead.current;
    const next = workDirectory(reply, workspace, state.known);
    if (next && next.directory === state.directory) return true;
    void reload();
    return false;
  };
  const verifyCurrentWork = (item: WorkItem) => verifyCurrentCatalog(item.catalogGeneration);

  const reloadDetails = React.useCallback(async () => {
    const read = detailsRead.current;
    if (!isCurrent() || read.checking) return;
    read.checking = true;
    const loadSources = async () => {
      const indexed = await readWorkLabels(fs, IMAGE_INDEX_FILE, 'sourceImage');
      if (!isCurrent() || indexed.status === 'unavailable') return;
      if (indexed.status === 'ready' && !indexed.legacy) {
        setSources(indexed.labels);
        return;
      }

      // 新索引为所有作品写源图字段。显式空值表示这张作品没有源图。
      const archive = await readWorkLabels(fs, IMAGE_META_FILE, 'sourceImage');
      if (!isCurrent()) return;
      if (archive.status === 'unavailable') {
        if (indexed.status === 'ready') setSources(previous => ({ ...previous, ...indexed.labels }));
        return;
      }
      const legacy = archive.status === 'ready' ? archive.labels : {};
      setSources(indexed.status === 'ready' ? { ...legacy, ...indexed.labels } : legacy);
    };
    const loadDescriptions = async () => {
      const snapshot = await readWorkLabels(fs, IMAGE_DESC_FILE);
      if (!isCurrent() || snapshot.status === 'unavailable') return;
      setDescriptions(snapshot.status === 'ready' ? snapshot.labels : {});
    };

    async function loadProjection(kind: WorkLabelKind, version: string, commit: (labels: Record<string, string>) => void) {
      if (read.pending.has(kind) || read.versions.get(kind) === version) return;
      read.pending.add(kind);
      try {
        const projection = await readWorksSection('works-label-' + kind);
        if (!isCurrent() || projection?.workspace !== workspace || typeof projection.version !== 'string') return;
        if (projection.status === 'missing') {
          commit({});
        } else if (projection.status === 'ready' || (kind === 'sources' && projection.status === 'invalid')) {
          const snapshot = parseWorkLabels(projection.labels);
          if (snapshot.status !== 'ready') return;
          if (projection.status === 'invalid') {
            // 旧全档读失败时，只应用索引内已经确认的源图字段，下次仍补读全档。
            setSources(previous => ({ ...previous, ...snapshot.labels }));
            return;
          }
          commit(snapshot.labels);
        } else {
          return;
        }
        read.versions.set(kind, projection.version);
      } finally {
        read.pending.delete(kind);
      }
    }

    try {
      const revision = typeof api?.ext?.mountedSection === 'function' ? await readWorksSection('works-label-revision') : null;
      if (!isCurrent()) return;
      if (revision === null && !read.versioned) {
        await Promise.all([loadSources(), loadDescriptions()]);
        return;
      }
      if (revision?.workspace !== workspace || typeof revision.descriptions !== 'string' || typeof revision.sources !== 'string') return;
      read.versioned = true;
      void loadProjection('descriptions', revision.descriptions, setDescriptions);
      void loadProjection('sources', revision.sources, setSources);
    } finally {
      read.checking = false;
    }
  }, [fs, isCurrent, workspace]);

  const reloadFavorites = React.useCallback(async () => {
    if (!isCurrent() || savingFav.current) return;
    const request = ++favRead.current;
    try {
      const { data } = await readVersionedJson(FAVORITES_FILE, '收藏清单', panelId, workspace);
      if (isCurrent() && request === favRead.current) {
        setFavs(favorites(data).entries);
        favReadError.current = '';
      }
    } catch (error) {
      const message = errText(error);
      if (isCurrent() && request === favRead.current && favReadError.current !== message) {
        favReadError.current = message;
        flash(message, true);
      }
    }
  }, [flash, isCurrent, panelId, workspace]);

  React.useEffect(() => {
    void reload();
    const t = setInterval(() => void reload(), 5000);
    return () => clearInterval(t);
  }, [reload]);

  // 作品卡片提交后再读补充信息，描述、源图或收藏的慢回包不挡图片。
  React.useEffect(() => {
    if (!catalog.revision) return;
    void reloadDetails();
    void reloadFavorites();
  }, [catalog.revision, reloadDetails, reloadFavorites]);
  React.useEffect(() => {
    if (catalog.revision > 1 && (!previewBase || failedPreview.current === previewBase)) refreshPreview();
  }, [catalog.revision, previewBase, refreshPreview]);

  const favSet = React.useMemo(
    () => new Set(favs.map(favoritePath).filter(Boolean).map(file => absOf(workspace, file))),
    [favs, workspace],
  );
  const isFav = (it: WorkItem) => favSet.has(absOf(workspace, it.rel || it.file));

  const toggleFav = async (it: WorkItem) => {
    if (savingFav.current || !await verifyCurrentWork(it) || savingFav.current) return;
    const desired = !isFav(it);
    const path = it.rel || it.file;
    const at = Date.now();
    const key = absOf(workspace, path);
    const sameImage = (entry: unknown) => absOf(workspace, favoritePath(entry)) === key;
    savingFav.current = true;
    setFavBusy(true);
    ++favRead.current;
    try {
      const data = await updateVersionedJson(FAVORITES_FILE, '收藏清单', current => {
        if (!isCurrentWork(it)) return current;
        const { entries, replace } = favorites(current);
        if (entries.some(sameImage) === desired) return current;
        return replace(desired ? [{ path, at }, ...entries] : entries.filter(entry => !sameImage(entry)));
      }, panelId, workspace);
      if (!isCurrentWork(it)) return;
      setFavs(favorites(data).entries);
      favReadError.current = '';
      flash(desired ? '已收藏，作品墙那边也能看到' : '已取消收藏');
    } catch (error) {
      if (isCurrentWork(it)) flash('收藏没写进去：' + errText(error), true);
    } finally {
      savingFav.current = false;
      setFavBusy(false);
    }
  };

  /**
   * 删掉这张作品 —— **连盘上的原图一起删**。
   *
   * 脸没有删文件的能力（preload 只给了 root/list/read/write），所以走命令通道发包：
   * 插件那边先 unlink 文件，再清参数档案 / 出图记录 / 收藏清单 —— 一处不清，
   * 就会留下"指着空气的记录"（标记卡片读出空档案、收藏留下灰块）。
   *
   * 失败一定说清楚：文件被占用 / 不在 out 目录里时，插件会抛，这里原样转告 ——
   * 静默失败比删不掉更糟，用户会以为删了。
   */
  const doDeleteImage = async () => {
    if (!delImg || delBusy) return;
    const it = delImg;
    if (!await verifyCurrentWork(it)) return;
    setDelBusy(true);
    try {
      await sendCmd([{ action: 'delete-image', file: it.rel || it.file }], workspace);
      if (!isCurrentWork(it)) return;
      /**
       * 命令是**异步**的（插件 400ms 一拍去读），这里没有回执可等。
       * 所以先把它从列表里摘掉、立刻重扫一次，2.4 秒后再扫一次对账：
       * 插件说删成功，第二次扫就不该再出现它；要是还在，说明那一下没成。
       */
      catalogRead.current.committed = catalogRead.current.requested;
      setItems((prev) => prev.filter((x) => x.file !== it.file));
      setDelImg(null);
      if (open && open.file === it.file) setOpen(null);
      flash('已提交删除：' + it.name);
      /**
       * 顺手叫作品墙立刻重扫一遍。
       *
       * 两个插件各有一份命令文件（comfyui.cmd.json / gallery.cmd.json），
       * 给错文件等于什么都没发 —— 而作品墙那边本来 3 秒一拍，等得起；
       * 但用户刚点完删除就切过去看到它还在，会以为没删掉。
       * 这里直接往 gallery 的命令文件里追加一条 refresh（seq 用时间戳，单调）。
       */
      try {
        let cmds: any[] = [];
        try {
          const j = JSON.parse((await fs.read('.ensoul/state/gallery.cmd.json')) || '{}');
          if (Array.isArray(j && j.cmds)) cmds = j.cmds;
        } catch { cmds = []; }
        cmds.push({ kind: 'refresh', seq: Date.now(), at: Date.now() });
        await fs.write('.ensoul/state/gallery.cmd.json', JSON.stringify({ cmds: cmds.slice(-40) }));
      } catch { /* 发不出去就等它自己那一拍 */ }
      setTimeout(() => void reload(), 600);
      setTimeout(async () => {
        if (!isCurrentWork(it)) return;
        const names = await reload();
        if (!isCurrentWork(it) || !names) return;
        if (names.includes(it.name)) flash('没能删掉：' + it.name + '（可能被占用）', true);
        else flash('已删除：' + it.name);
      }, 2400);
    } catch (error) {
      if (isCurrentWork(it)) flash('删除未提交：' + errText(error), true);
    } finally {
      if (isCurrentWork(it)) setDelBusy(false);
    }
  };

  const shown = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q && !onlyFav) return items;
    return items.filter((it) => {
      if (onlyFav && !isFav(it)) return false;
      // 描述也算搜索对象 —— 文件名认不出画的是什么，描述认得出
      return !q || it.name.toLowerCase().includes(q) || (descriptions[it.name] || '').toLowerCase().includes(q);
    });
  }, [items, onlyFav, query, favSet, descriptions]);

  // 全集参与筛选和全选，只有已经展示的作品需要计算列高和附上说明。
  const visibleCount = Math.min(shown.length, limit);
  const showMore = () => setLimit(Math.min(shown.length, visibleCount + WORKS_PAGE_SIZE));
  const resetPage = () => {
    resumeScroll.current = null;
    restoredTop.current = undefined;
    if (position?.current) position.current.scroll = { top: 0 };
    setLimit(WORKS_PAGE_SIZE);
    if (gridRef.current) gridRef.current.scrollTop = 0;
  };
  const layout = React.useMemo(() => {
    const contentWidth = gridW || 1000;
    const cols = Math.min(6, Math.max(1, Math.round(contentWidth / 250)));
    const width = (contentWidth - (cols - 1) * WORKS_GAP) / cols;
    const bottoms = Array<number>(cols).fill(0);
    // 卡片留在同一父节点，以便比例和列数变化时只移动已经挂载的图片。
    const cards = shown.slice(0, visibleCount).map(item => {
      let col = 0;
      for (let i = 1; i < cols; i++) if (bottoms[i] < bottoms[col]) col = i;
      const top = bottoms[col] ? bottoms[col] + WORKS_GAP : 0;
      const height = width / (ratio[item.file] || WORKS_FALLBACK_RATIO);
      bottoms[col] = top + height;
      return { item, box: { top, left: col * (width + WORKS_GAP), width, height } };
    });
    return { cards, height: Math.max(...bottoms) };
  }, [shown, visibleCount, gridW, ratio]);

  React.useLayoutEffect(() => {
    const saved = position?.current;
    if (!saved || !catalog.revision || saved.directory !== catalogRead.current.directory) return;
    saved.verified = catalogRead.current.known;
    saved.query = query;
    saved.onlyFav = onlyFav;
    saved.limit = limit;

    const el = gridRef.current;
    const pending = resumeScroll.current;
    if (!el || !pending || !layout.cards.length) return;
    // 等本次目录提交并铺出可滚动的卡片，比例不齐时也能先定位到同一张图。
    const anchor = pending.anchor;
    const card = anchor && layout.cards.find(({ item }) => item.file === anchor.file);
    const nextTop = card && anchor ? card.box.top + anchor.offset : pending.top;
    if (el.scrollTop !== nextTop) {
      el.scrollTop = Math.max(0, nextTop);
      restoredTop.current = el.scrollTop;
    }
    resumeScroll.current = null;
  }, [catalog.revision, layout, limit, onlyFav, position, query]);

  // 已挂载的图片保留首次选定的来源。迟到或重启的缩略图服务供后续作品使用。
  const committedBases = React.useRef(new Map<string, string | undefined>());
  const cardBases = React.useMemo(() => new Map(layout.cards.map(({ item }) =>
    [item.file, committedBases.current.get(item.file) ?? previewBase] as const)), [layout, previewBase]);
  React.useLayoutEffect(() => { committedBases.current = cardBases; }, [cardBases]);

  React.useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const take = (width: number) => { if (width > 0) setGridW(width); };
    // 内层铺满去掉滚动条和 padding 后的内容区，布局像素也不受面板缩放变换影响。
    const measure = () => take(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(([entry]) => take(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const togglePick = (it: WorkItem) => {
    const key = it.rel || it.file;
    setPicked((prev) => (prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key]));
  };

  /**
   * 批量删：一次发包，等回执（ask 文件里 deleted / failed 两份清单）。
   *
   * 为什么不像单张那样"先乐观地从列表里摘掉"：几十张里可能有几张被占用删不掉，
   * 先摘掉再对账会让用户看到"删了 20 张→2 秒后剩 17 张"这种反复；
   * 等回执再重扫，一次就是最终结果。
   */
  const doDeleteMany = async () => {
    if (!picked.length || delBusy) return;
    const files = [...picked];
    const generation = catalogRead.current.generation;
    if (!await verifyCurrentCatalog(generation)) return;
    const jobId = 'del-' + Date.now().toString(36);
    setDelBusy(true);
    try {
      await sendCmd([{ action: 'delete-images', jobId, files }], workspace);
      let receipt: any = null;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        if (!isCurrentCatalog(generation)) return;
        try {
          const j = JSON.parse((await fs.read(ASK_FILE)) || '{}');
          if (j && j.jobId === jobId) { receipt = j; break; }
        } catch { /* 还没写出来 */ }
      }
      await reload();
      if (!isCurrentCatalog(generation)) return;
      setDelMany(false);
      setPicked([]);
      if (!receipt) {
        // 没有回执：文件那边多半删了，只是没等到回话 —— 别谎报成功，如实说
        flash('没等到插件的回执，已刷新列表 —— 对着墙再确认一眼', true);
        return;
      }
      const failed: any[] = Array.isArray(receipt.failed) ? receipt.failed : [];
      const okCount = Array.isArray(receipt.deleted) ? receipt.deleted.length : 0;
      if (failed.length) {
        flash('删了 ' + okCount + ' 张，' + failed.length + ' 张没删掉（' + String(failed[0].error || '').slice(0, 40) + '）', true);
      } else {
        flash('已删除 ' + okCount + ' 张');
      }
      // 让作品墙立刻重扫一遍（同单张删除那段：两个插件各有一份命令文件）
      try {
        let cmds: any[] = [];
        try {
          const j = JSON.parse((await fs.read('.ensoul/state/gallery.cmd.json')) || '{}');
          if (Array.isArray(j && j.cmds)) cmds = j.cmds;
        } catch { cmds = []; }
        cmds.push({ kind: 'refresh', seq: Date.now(), at: Date.now() });
        await fs.write('.ensoul/state/gallery.cmd.json', JSON.stringify({ cmds: cmds.slice(-40) }));
      } catch { /* 发不出去就等它自己那一拍 */ }
    } catch (error) {
      if (isCurrentCatalog(generation)) flash('删除未提交：' + errText(error), true);
    } finally {
      if (isCurrentCatalog(generation)) setDelBusy(false);
    }
  };

  /**
   * 量出来的宽高比**攒一批再落地**。
   *
   * 近视口的图片集中完成时合并布局更新。卡片在批次提交前占用估算高度，
   * 图片按实际比例缩放进盒子，避免盖到下一张。
   */
  const ratioBuf = React.useRef<Record<string, number>>({});
  const ratioTimer = React.useRef<any>(undefined);
  const noteRatio = (file: string, r: number) => {
    if (!(r > 0)) return;
    const recent = position?.current?.ratios;
    if (recent) {
      recent.delete(file);
      recent.set(file, r);
      const oldest = recent.keys().next().value;
      if (recent.size > 96 && oldest !== undefined) recent.delete(oldest);
    }
    if (Math.abs((ratio[file] ?? ratioBuf.current[file] ?? 0) - r) < 0.005) return;
    ratioBuf.current[file] = r;
    if (ratioTimer.current) return;
    ratioTimer.current = setTimeout(() => {
      ratioTimer.current = undefined;
      const add = ratioBuf.current;
      ratioBuf.current = {};
      if (!Object.keys(add).length) return;
      setRatio((prev) => ({ ...prev, ...add }));
    }, 120);
  };
  React.useEffect(() => () => { if (ratioTimer.current) clearTimeout(ratioTimer.current); }, []);

  return (
    <div className='cm-works'>
      <div className='cm-bar cm-wf-top'>
        <span className='cm-title'>作品</span>
        <span className='cm-count'>{shown.length} 张{favSet.size ? ' · 收藏 ' + favSet.size : ''}</span>
        <input className='cm-wf-search' value={query} placeholder='搜文件名 / 描述…'
          onChange={(e) => { resetPage(); setQuery(e.target.value); }} />
        <button className={'cm-btn' + (onlyFav ? ' is-on' : '')}
          onClick={() => { resetPage(); setOnlyFav((v) => !v); }}>
          只看收藏
        </button>
        <button className={'cm-btn' + (selectMode ? ' is-on' : '')}
          onClick={() => { setSelectMode((v) => !v); setPicked([]); }}>
          多选
        </button>
        {selectMode && (
          <>
            <button className='cm-btn cm-btn-xs'
              onClick={() => setPicked(picked.length === shown.length
                ? []
                : shown.map((it) => it.rel || it.file))}>
              {picked.length === shown.length ? '全不选' : '全选'}
            </button>
            <button className='cm-btn cm-btn-xs cm-danger' disabled={!picked.length}
              onClick={() => setDelMany(true)}>
              删除选中{picked.length ? '（' + picked.length + '）' : ''}
            </button>
          </>
        )}
        <button className='cm-btn cm-btn-xs' onClick={() => void reload()}>刷新</button>
      </div>
      {!catalog.revision ? (
        <div className='cm-empty' role='status'>正在读取作品…</div>
      ) : catalog.error && !items.length ? (
        <div className='cm-empty cm-warn' role='status'>作品读取失败：{catalog.error}</div>
      ) : !shown.length && (
        <div className='cm-empty'>
          {!items.length ? '出图目录还是空的 —— 去「工作流」页跑一张。'
            : query.trim() ? '没有找到与「' + query.trim() + '」匹配的作品。'
            : '还没有收藏的作品。鼠标移到图上，点一下红心即可收藏。'}
        </div>
      )}

      <div className='cm-wflow' ref={gridRef}
        onScroll={event => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          const priorTop = restoredTop.current;
          restoredTop.current = undefined;
          if (scrollTop === priorTop) return;
          const saved = position?.current;
          if (saved && layout.cards.length && !resumeScroll.current) {
            const scroll: WorksScroll = { top: scrollTop };
            for (const { item, box } of layout.cards) {
              if (box.top > scrollTop) break;
              scroll.anchor = { file: item.file, offset: scrollTop - box.top };
            }
            saved.scroll = scroll;
          }
          if (visibleCount < shown.length && scrollHeight - scrollTop <= clientHeight * 1.5) showMore();
        }}>
          <div className='cm-work-grid' ref={stageRef} style={{ height: layout.height }}>
            {layout.cards.map(({ item, box }) => {
              const it = { ...item, srcImage: sources[item.name], desc: descriptions[item.name] };
              const fav = isFav(it);
              const key = it.rel || it.file;
              const on = picked.includes(key);
              const originalUrl = shotUrl(it.file);
              const base = cardBases.get(it.file);
              const thumbUrl = base && !/^[\\/]{2}/.test(it.file) ? svcUrl(base, it.file) + '?thumb=1' : undefined;
              return (
                <div className='cm-work' key={it.file} style={box}>
                  <div className={'cm-work-img' + (on ? ' is-picked' : '') + (selectMode ? ' is-selmode' : '')}
                    onClick={() => (selectMode ? togglePick(it) : setOpen(it))}>
                    <img src={base === undefined ? undefined : thumbUrl || originalUrl} alt={it.name}
                      loading={box.top === 0 ? 'eager' : 'lazy'} decoding='async' width={7} height={10}
                      onError={(e) => {
                        const image = e.currentTarget;
                        if (thumbUrl && image.getAttribute('src') === thumbUrl) {
                          image.src = originalUrl;
                          if (base && base === previewBase && failedPreview.current !== base) {
                            failedPreview.current = base;
                            refreshPreview();
                          }
                        }
                      }}
                      onLoad={(e) => {
                        const el = e.currentTarget;
                        if (!isCurrentWork(it) || !el.naturalWidth || !el.naturalHeight) return;
                        noteRatio(it.file, el.naturalWidth / el.naturalHeight);
                      }} />
                    {/* 悬停时显示图像编辑成品的源文件名。 */}
                    {it.srcImage && (
                      <div className='cm-work-edit' title={'图像编辑成品 · 源图 ' + it.srcImage}>
                        改自 {String(it.srcImage).replace(/\\/g, '/').split('/').pop()}
                      </div>
                    )}
                    {/* 中文描述：插件出图时让模型写的一句（"画的是什么"），悬停才显示 */}
                    {it.desc && (
                      <div className='cm-work-desc' title={it.desc}>{it.desc}</div>
                    )}
                    {/* 文件名压在图片底部：外层铺一条渐变，内层 span 是那颗半透明胶囊 */}
                    <div className='cm-work-name cm-work-name-top' title={it.name}>
                      <span>{it.name}</span>
                    </div>
                    {/*
                      多选状态勾：只在这张被选中时出现，压在左上角（右上角留给三枚按钮）。
                      单选模式下不画 —— 墙上不该有常驻的空框。
                    */}
                    {selectMode && (
                      <div className={'cm-work-check' + (on ? ' is-on' : '')} aria-hidden>
                        <svg viewBox='0 0 16 16' width='10' height='10' fill='none'
                          stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
                          <path d='M3.4 8.4 6.4 11.4 12.6 4.8' />
                        </svg>
                      </div>
                    )}
                    <button className={'cm-work-fav' + (fav ? ' is-on' : '')}
                      title={fav ? '取消收藏' : '收藏到作品墙'} disabled={favBusy}
                      onClick={(e) => { e.stopPropagation(); void toggleFav(it); }}>
                      {/* 收藏按钮在悬停时显示，实心表示已收藏。 */}
                      <svg viewBox='0 0 16 16' width='11' height='11' fill={fav ? 'currentColor' : 'none'}
                        stroke='currentColor' strokeWidth='1.5' strokeLinejoin='round'>
                        <path d='M8 13.6 2.9 8.5a3.1 3.1 0 0 1 4.4-4.4L8 4.8l.7-.7a3.1 3.1 0 0 1 4.4 4.4z' />
                      </svg>
                    </button>
                    {/*
                      删除：跟收藏、标记同一套外观（悬停才显形、线条图标）。
                      这一下会**连盘上的原图一起删**，所以点它只是弹确认，不直接动手。
                    */}
                    <button className='cm-work-del' title='删除这张图（连本地文件一起删）'
                      onClick={(e) => { e.stopPropagation(); setDelImg(it); }}>
                      <svg viewBox='0 0 16 16' width='11' height='11' fill='none'
                        stroke='currentColor' strokeWidth='1.5' strokeLinecap='round' strokeLinejoin='round'>
                        <path d='M3 4.5h10M6.2 4.5V3.2h3.6v1.3M4.4 4.5l.6 8.3h6l.6-8.3M6.6 6.8v4M9.4 6.8v4' />
                      </svg>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        {visibleCount < shown.length && (
          <button type='button' className='cm-btn cm-works-more' onClick={showMore}>显示更多</button>
        )}
      </div>

      {open && (
        <div className='cm-lb' onClick={() => setOpen(null)}>
          <img src={shotUrl(open.file)} alt={open.name} />
          {/*
            大图下面补一句中文描述 —— 放大看时最想知道"这张画的是什么"，
            而墙上那枚角标只在悬停出现、还截断了半句。
          */}
          {open.desc && <div className='cm-lb-desc'>{open.desc}</div>}
          <div className='cm-lb-bar' onClick={(e) => e.stopPropagation()}>
            <span className='cm-lb-name'>{open.name}</span>
            <span className='cm-gap' />
            <button className='cm-btn'
              disabled={favBusy} onClick={() => void toggleFav(open)}>{isFav(open) ? '取消收藏' : '收藏'}</button>
            <button className='cm-btn cm-danger' onClick={() => {
              const it = open;
              setOpen(null);
              setDelImg(it);
            }}>删除</button>
            <button className='cm-btn' onClick={() => setOpen(null)}>关闭</button>
          </div>
        </div>
      )}

      {/*
        删除确认 —— 和"删工作流"同一个样式（cm-confirm + cm-danger），
        措辞把后果说死：盘上的原图一起没，删了找不回来。
      */}
      {delImg && (
        <div className='cm-lb' onClick={() => { if (!delBusy) setDelImg(null); }}>
          <div className='cm-mark-box' onClick={(e) => e.stopPropagation()}>
            <div className='cm-mark-title'>删除这张图？</div>
            <img className='cm-mark-thumb' src={shotUrl(delImg.file)} alt='' />
            <div className='cm-mark-hint cm-mark-hint-warn'>
              会连本地文件一起删掉：<b>{delImg.rel || delImg.name}</b><br />
              删了找不回来。作品墙、收藏、参数档案里的记录也会一起清掉。
            </div>
            <div className='cm-mark-acts'>
              <button className='cm-btn' onClick={() => setDelImg(null)} disabled={delBusy}>取消</button>
              <button className='cm-btn cm-danger' onClick={() => void doDeleteImage()} disabled={delBusy}>
                {delBusy ? '正在删…' : '删除'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/*
        批量删除确认 —— 措辞同单张那份，数量摆出来：这是几十张一起没，更得说死。
      */}
      {delMany && (
        <div className='cm-lb' onClick={() => { if (!delBusy) setDelMany(false); }}>
          <div className='cm-mark-box' onClick={(e) => e.stopPropagation()}>
            <div className='cm-mark-title'>删除选中的 {picked.length} 张图？</div>
            <div className='cm-mark-hint cm-mark-hint-warn'>
              会连本地文件一起删掉，删了找不回来。<br />
              作品墙、收藏、参数档案里的记录也会一起清掉。
            </div>
            <div className='cm-mark-acts'>
              <button className='cm-btn' onClick={() => setDelMany(false)} disabled={delBusy}>取消</button>
              <button className='cm-btn cm-danger' onClick={() => void doDeleteMany()} disabled={delBusy}>
                {delBusy ? '正在删…' : '删除这 ' + picked.length + ' 张'}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

interface DrawCardSelection { characters: CharacterCard[]; style?: StyleCard }

const EMPTY_DRAW_CARDS: DrawCardSelection = { characters: [] };

export default function ComfyuiManagerPanel({ panel, fs }: PanelFaceProps) {
  const workspace = useWorkspace()?.workspace ?? '';
  const [tab, setTab] = React.useState<'works' | 'wf' | 'character' | 'style'>('works');
  const [selection, setSelection] = React.useState<DrawCardSelection>(EMPTY_DRAW_CARDS);
  const [prompt, setPrompt] = React.useState('');
  const [neg, setNeg] = React.useState('');
  // 只记当前面板的浏览位置，作品列表仍在每次打开时重新读取。
  const worksPosition = React.useMemo(() => ({ current: null as WorksPosition | null }), [panel.id, workspace]);
  const [rows, setRows] = React.useState<WfRow[]>([]);
  const [workflowCount, setWorkflowCount] = React.useState(0);
  const workflowRead = React.useRef({ requested: 0, committed: 0 });
  const [wfLoaded, setWfLoaded] = React.useState(false);
  const [meta, setMeta] = React.useState<Meta>({ ...EMPTY_META });
  const [query, setQuery] = React.useState('');
  const [sort, setSort] = React.useState<'name' | 'size'>('name');
  const [open, setOpen] = React.useState<string | null>(null);
  const [wf, setWf] = React.useState<WfNode[] | null>(null);
  const [wfErr, setWfErr] = React.useState('');
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [renameTo, setRenameTo] = React.useState('');
  const [noting, setNoting] = React.useState<string | null>(null);
  const [noteDraft, setNoteDraft] = React.useState('');
  const [styleFor, setStyleFor] = React.useState<string | null>(null);
  const [styleDraft, setStyleDraft] = React.useState('');
  const [tip, setTip] = React.useState('');
  const [warn, setWarn] = React.useState('');
  const [confirmDel, setConfirmDel] = React.useState<string | null>(null);
  const [rules, setRules] = React.useState<Rule[]>([]);
  const [ruleDraft, setRuleDraft] = React.useState('');
  /** 右栏底下那张接线图默认收起 —— 出图才是这块面板的主场，图占地方 */
  const [showWiring, setShowWiring] = React.useState(false);
  /** 工作流管理：只看常用（滤掉隐藏的）/ 按分组筛 */
  const [hideHidden, setHideHidden] = React.useState(true);
  const [wfGroup, setWfGroup] = React.useState<string>('__all');
  const seqRef = React.useRef(0);
  const tipTimer = React.useRef<any>(undefined);

  React.useLayoutEffect(() => {
    setSelection(EMPTY_DRAW_CARDS);
    setPrompt('');
    setNeg('');
  }, [panel.id, workspace]);

  const flash = React.useCallback((msg: string, bad = false) => {
    setTip(msg);
    setWarn(bad ? msg : '');
    if (tipTimer.current) clearTimeout(tipTimer.current);
    tipTimer.current = setTimeout(() => { setTip(''); setWarn(''); }, bad ? 4200 : 2600);
  }, []);

  const applyCard = (card: GalleryCard) => {
    if ('name' in card) {
      setSelection(current => ({ ...current, characters: [...current.characters.filter(item => item.id !== card.id), card] }));
      if (!open && card.workflow) setOpen(card.workflow);
    } else {
      setSelection(current => ({ ...current, style: card }));
      if (card.workflow) setOpen(card.workflow);
      if (card.defaultPrompt) setPrompt(card.defaultPrompt);
      setNeg(card.negativePrompt || '');
    }
    setTab('wf');
    flash(cardMessage('已应用{name}', { name: cardTitle(card) }));
  };

  const removeDrawCard = (id: string) => setSelection(current => ({
    style: current.style?.id === id ? undefined : current.style,
    characters: current.characters.filter(card => card.id !== id),
  }));

  React.useEffect(() => () => { if (tipTimer.current) clearTimeout(tipTimer.current); }, []);

  const readMeta = React.useCallback(async () => {
    // 读失败或文件写到一半（JSON 解析不过）时保留内存里的旧值：
    // 以前这里会退成空 meta，下一次保存就把描述/分组/隐藏整份清掉
    try { const raw = await fs.read(META_FILE); JSON.parse(raw || '{}'); setMeta(parseMeta(raw)); } catch { /* 保留旧值 */ }
  }, [fs]);

  const readRules = React.useCallback(async () => {
    try {
      const doc = JSON.parse((await fs.read(RULES_FILE)) || '{}');
      const list = Array.isArray(doc && doc.rules) ? doc.rules : [];
      setRules(list
        .map((r: any, i: number) => ({ no: Number(r && r.no) || i + 1, text: String((r && r.text) || '').trim() }))
        .filter((r: Rule) => r.text));
    } catch { /* 读失败保留旧规则，别因一次失败清空后再整份写回 */ }
  }, [fs]);

  const refresh = React.useCallback(async () => {
    const request = ++workflowRead.current.requested;
    try {
      const list = await fs.list(WF_DIR, { includeSize: tab !== 'works' });
      if (request < workflowRead.current.committed) return;
      const error = fileListError(list || []);
      if (error && !/\bENOENT\b/.test(error)) throw new Error(error);
      workflowRead.current.committed = request;
      const files = (list || []).filter((f) => !f.dir && f.name.toLowerCase().endsWith('.json'));
      setWorkflowCount(files.length);
      if (tab !== 'works') {
        const wfRows = files.map((f) => ({ name: f.name.replace(/\.json$/i, ''), size: f.size }));
        setRows((prev) => (sameRows(prev, wfRows) ? prev : wfRows));
      }
    } catch { /* 列目录失败保留上次的清单 */ }
    if (tab !== 'works') setWfLoaded(true);
    if (tab === 'wf') await Promise.all([readMeta(), readRules()]);
  }, [fs, readMeta, readRules, tab]);

  React.useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  // 打开的接线单独慢一点拉：别让轮询把正在看的视图顶来顶去
  React.useEffect(() => {
    if (!open) { setWf(null); setWfErr(''); return; }
    if (tab !== 'wf') return;
    let alive = true;
    const load = async () => {
      try {
        const nodes = parseWf(await fs.read(WF_DIR + '/' + open + '.json'));
        if (!alive) return;
        if (!nodes) { setWf(null); setWfErr('这份文件不是合法的 API 工作流 JSON'); return; }
        setWf(nodes); setWfErr('');
      } catch (e) {
        if (!alive) return;
        setWf(null); setWfErr(String((e && (e as any).message) || e));
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => { alive = false; clearInterval(timer); };
  }, [open, fs, tab]);

  const sendCmd = async (cmds: any[], expectedWorkspace?: string) => {
    seqRef.current = Math.max(Date.now(), seqRef.current + 1);
    const payload = JSON.stringify({ panelId: panel.id, seq: seqRef.current, workspace: expectedWorkspace, cmds });
    if (expectedWorkspace) {
      const receipt = await api.fs.write(CMD_FILE, payload, panel.id, undefined, { expectedWorkspace });
      if (receipt?.ok !== true) throw new Error(receipt?.error || cardMessage('无法提交面板命令'));
    } else {
      await fs.write(CMD_FILE, payload);
    }
  };

  const saveMeta = async (m: Meta): Promise<boolean> => {
    const r = await fs.write(META_FILE, JSON.stringify(m, null, 2));
    if (r && r.ok === false) { flash('保存失败：' + (r.error || ''), true); return false; }
    setMeta(m);
    return true;
  };

  const doRename = async () => {
    const from = renaming || '';
    const to = renameTo.trim();
    if (!to || to === from) { setRenaming(null); return; }
    if (!/^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .-]{0,59}$/.test(to)) {
      flash('名字只能用中英文、数字、空格、点、下划线、短横线，最多 60 字', true); return;
    }
    if (rows.some((r) => r.name === to)) { flash('已经有叫「' + to + '」的了', true); return; }
    const next: Meta = { ...meta, workflows: { ...meta.workflows }, models: { ...meta.models } };
    if (typeof next.workflows[from] === 'string') {
      next.workflows[to] = next.workflows[from];
      delete next.workflows[from];
    }
    if (!(await saveMeta(next))) return;
    await sendCmd([{ action: 'rename', from, to }]);
    setRenaming(null);
    if (open === from) setOpen(to);
    flash('已改名：' + from + ' → ' + to);
    setTimeout(() => void refresh(), 900);
  };

  const saveRules = async (list: Rule[]): Promise<boolean> => {
    const r = await fs.write(RULES_FILE, JSON.stringify({ rules: list }, null, 2));
    if (r && r.ok === false) { flash('保存规则失败：' + (r.error || ''), true); return false; }
    setRules(list);
    return true;
  };

  const addRule = async () => {
    const text = ruleDraft.trim();
    if (!text) return;
    const nextNo = rules.reduce((m, r) => Math.max(m, r.no), 0) + 1;
    const next = rules.concat([{ no: nextNo, text }]);
    if (await saveRules(next)) {
      setRuleDraft('');
      flash('已追加 规则' + nextNo + '：' + text);
    }
  };

  const delRule = async (no: number) => {
    const next = rules.filter((r) => r.no !== no);
    if (await saveRules(next)) flash('已删除 规则' + no);
  };


  const doDelete = async (name: string) => {
    await sendCmd([{ action: 'delete', name }]);
    const next: Meta = { ...meta, workflows: { ...meta.workflows }, models: { ...meta.models } };
    delete next.workflows[name];
    await saveMeta(next);
    setConfirmDel(null);
    if (open === name) setOpen(null);
    flash('已删除工作流：' + name);
    setTimeout(() => void refresh(), 800);
  };

  const saveNote = async () => {
    const name = noting || '';
    const next: Meta = { ...meta, workflows: { ...meta.workflows }, models: { ...meta.models } };
    if (noteDraft.trim()) next.workflows[name] = noteDraft.trim();
    else delete next.workflows[name];
    if (await saveMeta(next)) { flash(noteDraft.trim() ? '描述已保存' : '描述已清空'); setNoting(null); }
  };

  const saveStyle = async () => {
    const name = styleFor || '';
    const next: Meta = { ...meta, workflows: { ...meta.workflows }, models: { ...meta.models } };
    if (styleDraft.trim()) next.models[name] = styleDraft.trim();
    else delete next.models[name];
    if (await saveMeta(next)) { flash(styleDraft.trim() ? '风格描述已保存' : '风格描述已清空'); setStyleFor(null); }
  };

  const styleOf = (n: string) => (typeof meta.models[n] === 'string' ? meta.models[n] : '');

  const visible = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const hidden = new Set(meta.hidden || []);
    const list = rows
      .filter((r) => {
        // 「只看常用」= 把收进隐藏的那批滤掉。88 份里常用的就那么几个，
        // 全铺出来只会干扰；隐藏只是不摆，文件一个字节都没动。
        if (hideHidden && hidden.has(r.name)) return false;
        if (wfGroup !== '__all' && (meta.groups?.[r.name] || '') !== wfGroup) return false;
        if (!q) return true;
        const note = (meta.workflows[r.name] || '').toLowerCase();
        return r.name.toLowerCase().includes(q) || note.includes(q);
      });
    list.sort((a, b) => (sort === 'size' ? b.size - a.size : a.name.localeCompare(b.name)));
    return list;
  }, [rows, meta, query, sort, hideHidden, wfGroup]);

  /** 工作流用到的所有分组名（含空组"未分组"）—— 下拉里现拼，不另存一份清单 */
  const groupNames = React.useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) set.add(meta.groups?.[r.name] || '');
    return [...set].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  }, [rows, meta]);

  const hiddenCount = (meta.hidden || []).length;

  /** 把一个工作流收进/移出「隐藏」 */
  const toggleHide = async (name: string) => {
    const cur = new Set(meta.hidden || []);
    if (cur.has(name)) cur.delete(name); else cur.add(name);
    await saveMeta({ ...meta, hidden: [...cur] });
  };

  /** 改一个工作流的分组（空串 = 未分组） */
  const setGroup = async (name: string, group: string) => {
    const groups = { ...(meta.groups || {}) };
    if (group.trim()) groups[name] = group.trim(); else delete groups[name];
    await saveMeta({ ...meta, groups });
  };

  // ── 右栏：接线图（只读）。没选工作流时给一句空态，选了就画图 ──
  const renderWiring = () => {
    if (open === null) {
      return (
        <div className='cm-stage-empty'>
          <div className='cm-stage-empty-i'>◇</div>
          <div className='cm-stage-empty-t'>从左边点一份工作流，这里显示它的接线图</div>
          <div className='cm-stage-empty-s'>只读视图：可拖空白平移、滚轮缩放、悬停看上下游</div>
        </div>
      );
    }
    if (!wf && !wfErr) return <div className='cm-note'>读取中…</div>;
    if (wfErr) return <div className='cm-note cm-warn'>读不出来：{wfErr}</div>;
    return (
      <WiringGraph
        nodes={wf || []}
        name={open}
        onBack={() => setOpen(null)}
      />
    );
  };

  // ── 工作流列表 ────────────────────────────────────────────────
  const renderWfList = () => (
    <div className='cm-list'>
      {/*
        左栏只有 268px 宽，而这一列原先占了**四行**（标题条 / 筛选条 / 搜索框 / 列表）。
        在这个面板里主体区只有 320 出头的高度，四行控件就吃掉一整张卡片还多 ——
        于是"105 份工作流"打开时第一屏只看得到一份半。现在压成两行：
        第一行 标题 + 计数 + 搜索 + 两个按钮，第二行 分组筛选。
      */}
      <div className='cm-bar cm-wf-top'>
        <span className='cm-title'>工作流</span>
        <span className='cm-count'>{visible.length} / {rows.length}</span>
        <input className='cm-wf-search' value={query} placeholder='搜名字或描述…'
          onChange={(e) => setQuery(e.target.value)} />
        <button className='cm-btn cm-btn-xs' onClick={() => setSort(sort === 'name' ? 'size' : 'name')}
          title='切换排序'>
          {sort === 'name' ? '按名字' : '按大小'}
        </button>
        <button className='cm-btn cm-btn-xs' onClick={() => void refresh()}>刷新</button>
      </div>
      <div className='cm-wf-filter'>
        <select className='cm-wf-sel' value={wfGroup} onChange={(e) => setWfGroup(e.target.value)}
          title='按分组筛'>
          <option value='__all'>全部分组</option>
          {groupNames.map((g) => (
            <option key={g || '__none'} value={g}>{g || '未分组'}</option>
          ))}
        </select>
        <label className='cm-wf-only' title='把收进「隐藏」的滤掉，只留下常用的几份'>
          <input type='checkbox' checked={hideHidden} onChange={(e) => setHideHidden(e.target.checked)} />
          只看常用
        </label>
        {hiddenCount > 0 && <span className='cm-count'>已隐藏 {hiddenCount}</span>}
        <span className='cm-gap' />
      </div>
      {wfLoaded && !rows.length && (
        <div className='cm-empty'>
          还没有工作流。在 ComfyUI 里导出（API）后存进来，或让助手用 comfyui_workflow 存一份。
        </div>
      )}
      {rows.length > 0 && !visible.length && <div className='cm-empty'>没有匹配「{query}」的工作流。</div>}
      {visible.map((r) => (
        <div className={(open === r.name ? 'cm-row cm-row-click is-sel' : 'cm-row cm-row-click')}
          key={r.name} onClick={() => setOpen(r.name)} title='点击查看接线图'>
          <div className='cm-row-main'>
            {renaming === r.name ? (
              <input className='cm-name-in' autoFocus value={renameTo}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenameTo(e.target.value)}
                onBlur={() => void doRename()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void doRename();
                  if (e.key === 'Escape') { e.stopPropagation(); setRenaming(null); }
                }} />
            ) : (
              <span className='cm-row-name' title={r.name + '（点名字改名）'}
                onClick={(e) => { e.stopPropagation(); setRenaming(r.name); setRenameTo(r.name); setNoting(null); }}>
                {r.name}
              </span>
            )}
            <span className='cm-row-size'>{kb(r.size)}</span>
            {meta.groups?.[r.name] ? (
              <span className='cm-wf-group'>{meta.groups[r.name]}</span>
            ) : null}
            {/*
              两枚动作（收进常用 / ✨ 提炼）**不进布局**：绝对定位浮在右端，
              只在悬停/选中时显形（见 panel.css 里 `.cm-row-acts2` 那段）。
              左栏只有 268px，它们占 40px 行内宽度就足以把长名字断成两行。
              语义全靠 title（悬停即见），不做成隐藏动作 —— 藏起来就等于没人找得到。
            */}
            <div className='cm-row-acts2'>
              <button className='cm-ico' title={((meta.hidden || []).includes(r.name) ? '移出' : '收进') + '「只看常用」'}
                onClick={(e) => { e.stopPropagation(); void toggleHide(r.name); }}>
                {(meta.hidden || []).includes(r.name) ? '⊙' : '⊘'}
              </button>
              <button className='cm-ico cm-ico-danger' title='删除这份工作流'
                onClick={(e) => { e.stopPropagation(); setConfirmDel(confirmDel === r.name ? null : r.name); }}>✕</button>
            </div>
          </div>
          {confirmDel === r.name && (
            <div className='cm-confirm' onClick={(e) => e.stopPropagation()}>
              删掉「{r.name}」？此操作不可撤销。
              <button className='cm-btn cm-danger' onClick={() => void doDelete(r.name)}>删除</button>
              <button className='cm-btn' onClick={() => setConfirmDel(null)}>取消</button>
            </div>
          )}
          {noting === r.name ? (
            <div className='cm-edit cm-edit-col' onClick={(e) => e.stopPropagation()}>
              <textarea autoFocus rows={2} value={noteDraft} placeholder='这份工作流是干什么的…'
                onChange={(e) => setNoteDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') setNoting(null); }} />
              <div className='cm-edit-acts'>
                <button className='cm-btn cm-primary' onClick={() => void saveNote()}>保存</button>
                <button className='cm-btn' onClick={() => setNoting(null)}>取消</button>
              </div>
            </div>
          ) : (
            <div className={meta.workflows[r.name] ? 'cm-row-note cm-row-edit' : 'cm-row-note cm-row-edit cm-row-addnote'}
              title='点这里加/改描述'
              onClick={(e) => { e.stopPropagation(); setNoting(r.name); setNoteDraft(meta.workflows[r.name] || ''); setRenaming(null); }}>
              {meta.workflows[r.name] || '＋ 加描述'}
            </div>
          )}
        </div>
      ))}
    </div>
  );


  return (
    <div className={'cm-root' + (tab === 'works' ? ' is-stage' : '')}>
      <div className='cm-tabs'>
        <button className={tab === 'works' ? 'cm-tab is-on' : 'cm-tab'} onClick={() => setTab('works')}>
          作品
        </button>
        <button className={tab === 'wf' ? 'cm-tab is-on' : 'cm-tab'} onClick={() => setTab('wf')}>
          工作流{workflowCount ? <span className='cm-tab-n'>{workflowCount}</span> : null}
        </button>
        <button className={tab === 'character' ? 'cm-tab is-on' : 'cm-tab'} onClick={() => setTab('character')}>{typeof t === 'function' ? t('角色卡') : '角色卡'}</button>
        <button className={tab === 'style' ? 'cm-tab is-on' : 'cm-tab'} onClick={() => setTab('style')}>{typeof t === 'function' ? t('风格卡') : '风格卡'}</button>
        <span className='cm-gap' />
        {tip && <span className={warn ? 'cm-tip cm-tip-warn' : 'cm-tip'}>{tip}</span>}
      </div>
      {tab === 'works' ? (
        workspace && <WorksView key={workspace + ':' + panel.id} fs={fs} panelId={panel.id} workspace={workspace} position={worksPosition}
          flash={flash} sendCmd={sendCmd} />
      ) : tab === 'wf' ? (
        <div className='cm-body cm-split'>
            <div className='cm-pane-left'>
              {renderWfList()}
              <RulesPanel rules={rules} draft={ruleDraft} onDraft={setRuleDraft}
                onAdd={() => void addRule()} onRemove={(no) => void delRule(no)} />
            </div>
            <div className='cm-pane-right'>
              <DrawPanel key={workspace + ':' + panel.id} open={open} fs={fs} sendCmd={sendCmd} flash={flash} wfNodes={wf} workspace={workspace}
                selection={selection} removeCard={removeDrawCard} prompt={prompt} setPrompt={setPrompt} neg={neg} setNeg={setNeg} />
              <div className={'cm-wiring-wrap' + (showWiring ? ' is-open' : '')}>
                <button className='cm-wiring-toggle' onClick={() => setShowWiring((v) => !v)}>
                  {showWiring ? '▾ 收起接线图' : '▸ 看看接线图'}
                  {open ? '（' + open + '）' : '（先挑一份工作流）'}
                </button>
                {showWiring && open && renderWiring()}
              </div>
            </div>
        </div>
      ) : workspace && <CardPanel key={workspace + ':' + panel.id + ':' + tab} kind={tab} workspace={workspace} panelId={panel.id}
        workflows={rows.map(row => row.name)} onApply={applyCard} />}
    </div>
  );
}
