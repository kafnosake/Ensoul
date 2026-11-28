import React from 'react';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * 白板 —— 一种块，块之间随便接线，白板只负责传导。
 *
 * ── 块 = 两份数据 ────────────────────────────────────────────────
 *   text      一句大白话（用户写的）
 *   hook      AI 编译出来的逻辑，固定三段：
 *             when  什么时候动（含 manual：不自动动，等上游信号或手动按）
 *             do    动的时候做什么（signal / cmd / panel / new / note）
 *             stop  动完之后这块自身怎么处置（一直保留 / 跑完一次销毁 / …）
 *   hook.ui   这块卡片上要露出哪几条可调参数 —— 一条一个控件。前端照单子画、
 *             按 path 写回 hook，所以卡面长什么样是编译那一刻定的，
 *             加新玩法既不用改这里，也不用写死某种块。
 *
 * ── 用户能做的几件事 ─────────────────────────────────────────────
 *   双击空白   建一块，就地开始写字
 *   ✨          把这句话交给 AI，编译成能跑、能直接调参的块
 *   ✎          切回那句话重写，再编译一次
 *   拖圆点     从一块拽到另一块，接上线；一块能拽出无限条
 *   右下角     按住拉，自己决定这块多宽多高
 *   拖到顶上   存成模板
 *
 * ── 卡面上没有选单（这是刻意的）─────────────────────────────────
 *   悬停 / 选中才浮出 ✨ 和 ✕ 两个小按钮；状态靠左边那道色条：
 *   紫=还没逻辑 / 青=会动 / 灰=停用。一屏几十块，每块挂五个按钮又吵又重。
 *
 * ── 为什么不卡 ───────────────────────────────────────────────────
 *   平移 / 缩放 / 拉线 / 拖块全走 ref + 纯 DOM，松手才提交一次；
 *   轮询回来内容没变就不 setState；新建和删除是 0ms 乐观更新，
 *   墓碑数组挡住 5 秒内服务端还没删掉的那份，绝不回弹。
 *
 * ── 两扇门 ───────────────────────────────────────────────────────
 *   读  .ensoul/state/whiteboard.json      插件写、这里读
 *   写  .ensoul/state/whiteboard.cmd.json  队列，认 seq
 *   读  .ensoul/state/whiteboard.tpl.json  模板库（插件写）
 */

const FILE = '.ensoul/state/whiteboard.json';
const CMD = '.ensoul/state/whiteboard.cmd.json';
const TPL = '.ensoul/state/whiteboard.tpl.json';

/**
 * 卡片上的一条可调参数 —— 块的「接口」那一半。
 * hook 决定块怎么跑，ui 决定这块卡片上露出哪几个控件；两份都由 AI 一次编译给出来，
 * 缺了就由 defaultUi 按 hook 的形状现推一份。前端只认 type 和 path，不认识任何业务。
 */
interface FieldOpt { v: string; label: string }
interface Field {
  type: string; path?: string; label?: string; placeholder?: string;
  min?: number; max?: number; step?: number;
  units?: { v: string; label: string; f: number }[];
  options?: FieldOpt[]; run?: string;
}
interface Hook {
  when: { type: string; every: number; at: string; days: number[]; idle: number };
  do: { type: string; cmds: string[]; panelId: string; text: string; newKind: string; newTitle: string; silent: boolean };
  stop: string; times: number; after: number; dieAt: number; faded: boolean; note: string;
  ui?: Field[];
}
interface Node {
  id: string; text: string; hook: Hook | null; out: string[];
  bx: number; by: number; bw?: number; bh?: number; born: number; armed: number; lastRun: number; runs: number;
  enabled: boolean; faded: boolean;
}
interface Fire { at: number; id: string; title: string; ok: boolean; note: string }
interface Tomb { at: number; id: string; title: string; why: string }
interface Board { at: number; seq: number; nodes: Node[]; fires: Fire[]; tombs: Tomb[] }
interface TplItem { name: string; text: string; hook: Hook | null; at: number }

const DEFAULT_W = 210;
const DEFAULT_H = 120;
const MIN_Z = 0.35;
const MAX_Z = 2.2;
const GRID = 20;
const snap = (n: number) => Math.round(n / GRID) * GRID;

const pad = (n: number) => (n < 10 ? '0' + n : String(n));
const hhmm = (ms: number) => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const stamp = (ms: number) => { const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hhmm(ms); };

function human(sec: number): string {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  if (n > 0 && n % 86400 === 0) return (n / 86400) + ' 天';
  if (n > 0 && n % 3600 === 0) return (n / 3600) + ' 小时';
  if (n > 0 && n % 60 === 0) return (n / 60) + ' 分钟';
  return n + t(' 秒');
}

const WEEK = [t('日'), t('一'), t('二'), t('三'), t('四'), t('五'), t('六')];

/** 这一段逻辑说人话 —— 卡片上那行小字 */
function hookLine(h: Hook | null, faded?: boolean): string {
  if (!h) return t('还没逻辑');
  if (faded || h.faded) return t('逻辑是老的，重写一遍');
  if (h.note && h.note.trim()) return h.note.trim();
  const w = h.when;
  const when = w.type === 'every' ? t('每 ') + human(w.every)
    : w.type === 'at' ? t('每天 ') + (w.at || '09:00')
    : w.type === 'days' ? t('每周') + (w.days.map((d) => WEEK[d]).join('、') || '？') + ' ' + (w.at || '09:00')
    : w.type === 'idle' ? t('静下来 ') + w.idle + t(' 分钟后')
    : w.type === 'startup' ? t('软件启动时')
    : w.type === 'manual' ? t('等信号 / 手动按')
    : t('某个时刻');
  const a = h.do;
  const what = a.type === 'cmd' ? (a.cmds.length ? t('跑 ') + a.cmds[0].slice(0, 24) : t('跑命令（还没写）'))
    : a.type === 'panel' ? t('把话交给另一块面板')
    : a.type === 'new' ? t('开一块新面板')
    : a.type === 'signal' ? t('发出触发信号')
    : t('记一笔到对话里');
  const stop = h.stop === 'once' ? t(' · 做完自毁')
    : h.stop === 'count' ? t(' · 用满 ') + h.times + t(' 次自毁')
    : h.stop === 'after' ? t(' · 活 ') + human(h.after) + t(' 自毁')
    : h.stop === 'at' && h.dieAt ? ' · ' + stamp(h.dieAt) + t(' 自毁')
    : '';
  return when + ' → ' + what + stop;
}

// ── 块的接口层：卡片上画什么，全由这份字段清单说了算 ──────────────
//
// 没有一行是「如果是定时块就画时间框」这种判断 —— 那样每加一种玩法都要改这里。
// 这里只有一条路：拿到字段清单（AI 编译时给的 ui，缺的用 defaultUi 按 hook 现推），
// 按 type 画控件，按 path 写回 hook。块长成什么样，是 AI 编译那一刻定的。

const WHEN_OPTS: FieldOpt[] = [
  { v: 'every', label: t('每隔一段时间') },
  { v: 'at', label: t('每天几点') },
  { v: 'days', label: t('每周几天') },
  { v: 'idle', label: t('空闲下来') },
  { v: 'startup', label: t('软件启动时') },
  { v: 'manual', label: t('等信号 / 手动') },
];
const DO_OPTS: FieldOpt[] = [
  { v: 'signal', label: t('发信号给下游') },
  { v: 'cmd', label: t('跑命令') },
  { v: 'panel', label: t('交给面板') },
  { v: 'new', label: t('开新面板') },
  { v: 'note', label: t('记一笔') },
];
const STOP_OPTS: FieldOpt[] = [
  { v: 'never', label: t('一直保留（可重复）') },
  { v: 'once', label: t('跑完一次就销毁') },
  { v: 'count', label: t('用满 N 次销毁') },
  { v: 'after', label: t('活满 N 秒销毁') },
  { v: 'at', label: t('到某个时刻销毁') },
];
const SEC_UNITS = [
  { v: 's', label: t('秒'), f: 1 },
  { v: 'm', label: t('分'), f: 60 },
  { v: 'h', label: t('时'), f: 3600 },
  { v: 'd', label: t('天'), f: 86400 },
];

const getAt = (o: any, p: string): any =>
  (p ? String(p).split('.').reduce((a: any, k) => (a == null ? undefined : a[k]), o) : undefined);

/** 按 path 往 hook 里写一个值，沿途各层都拷一份（不能改到原对象） */
const setAt = (o: any, p: string, v: any): Hook => {
  const ks = String(p).split('.');
  const c: any = Object.assign({}, o);
  let t = c;
  for (let i = 0; i < ks.length - 1; i += 1) {
    t[ks[i]] = Object.assign({}, t[ks[i]] || {});
    t = t[ks[i]];
  }
  t[ks[ks.length - 1]] = v;
  return c as Hook;
};

/** 这条参数属于哪一种触发 / 动作 / 寿命 —— 换了类型就别再把上一种的框摆出来 */
function ownedBy(p: string, h: Hook): boolean {
  const w = h.when.type;
  const d = h.do.type;
  const s = h.stop;
  if (p === 'when.every') return w === 'every';
  if (p === 'when.at') return w === 'at' || w === 'days';
  if (p === 'when.days') return w === 'days';
  if (p === 'when.idle') return w === 'idle';
  if (p === 'do.cmds') return d === 'cmd';
  if (p === 'do.panelId') return d === 'panel';
  if (p === 'do.newKind' || p === 'do.newTitle') return d === 'new';
  if (p === 'do.text') return d !== 'cmd';
  if (p === 'times') return s === 'count';
  if (p === 'after') return s === 'after';
  if (p === 'dieAt') return s === 'at';
  return true;
}

/** 兜底清单：AI 没给 ui，或者块的类型刚被切过 —— 按 hook 现在的形状现推一份 */
function defaultUi(h: Hook): Field[] {
  const f: Field[] = [];
  const w = h.when.type;
  const d = h.do.type;
  f.push({ path: 'when.type', type: 'select', label: t('什么时候'), options: WHEN_OPTS });
  if (w === 'every') f.push({ path: 'when.every', type: 'number', label: t('每隔'), min: 1, units: SEC_UNITS });
  if (w === 'at') f.push({ path: 'when.at', type: 'time', label: t('每天') });
  if (w === 'days') {
    f.push({ path: 'when.days', type: 'days', label: t('每周') });
    f.push({ path: 'when.at', type: 'time', label: t('在') });
  }
  if (w === 'idle') f.push({ path: 'when.idle', type: 'number', label: t('空闲满'), min: 1, max: 1440, step: 1 });
  f.push({ path: 'do.type', type: 'select', label: t('做什么'), options: DO_OPTS });
  if (d === 'cmd') f.push({ path: 'do.cmds', type: 'lines', label: t('命令'), placeholder: t('每行一条') });
  if (d === 'panel') {
    f.push({ path: 'do.panelId', type: 'text', label: t('交给'), placeholder: t('面板 ID') });
    f.push({ path: 'do.text', type: 'text', label: t('内容') });
  }
  if (d === 'new') {
    f.push({ path: 'do.newKind', type: 'text', label: t('种类'), placeholder: 'chat' });
    f.push({ path: 'do.newTitle', type: 'text', label: t('标题') });
    f.push({ path: 'do.text', type: 'text', label: t('开场白') });
  }
  if (d === 'signal' || d === 'note') {
    f.push({ path: 'do.text', type: 'text', label: d === 'signal' ? t('信号内容') : t('内容') });
  }
  f.push({ path: 'stop', type: 'select', label: t('动完之后'), options: STOP_OPTS });
  if (h.stop === 'count') f.push({ path: 'times', type: 'number', label: t('次数'), min: 1, max: 999, step: 1 });
  if (h.stop === 'after') f.push({ path: 'after', type: 'number', label: t('只活'), min: 1, units: SEC_UNITS });
  if (h.stop === 'at') f.push({ path: 'dieAt', type: 'time', label: t('销毁于') });
  if (w === 'manual') f.push({ type: 'button', label: t('▶ 立即触发一次'), run: 'run' });
  return f;
}

/** 最终那份清单：结构开关恒定在位，AI 给的参数优先，缺的由兜底补，按钮永远排最后 */
function fieldsOf(h: Hook): Field[] {
  const def = defaultUi(h);
  const ai = (h.ui || []).filter((f) => f && (f.type === 'button' || ownedBy(f.path || '', h)));
  const out: Field[] = [];
  for (const d of def) out.push(ai.find((a) => a.path === d.path) || d);
  for (const a of ai) {
    if (out.indexOf(a) >= 0) continue;
    if (out.some((x) => x.path === a.path && x.type === a.type)) continue;
    out.push(a);
  }
  const btns = out.filter((x) => x.type === 'button');
  return out.filter((x) => x.type !== 'button').concat(btns);
}

/** 一条参数 = 一个控件。只有按 type 分的几种画法，没有任何「如果是定时块就怎样」的判断 */
function FieldRow({ f, hook, onSet, onRun }: { f: Field; hook: Hook; onSet: (h: Hook) => void; onRun: () => void }) {
  const p = f.path || '';
  const raw = getAt(hook, p);
  /** 数字框打字打到一半不提交：一提交就被下限夹回去，那没法打 */
  const [draft, setDraft] = React.useState<string | null>(null);
  /** 挡住冒泡：不然点一下输入框卡片就跟着跑了 */
  const hold = (e: React.PointerEvent) => e.stopPropagation();
  const set = (v: any) => onSet(setAt(hook, p, v));

  if (f.type === 'button') {
    return (
      <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
        <button className="wb-widget-btn" onClick={(e) => { e.stopPropagation(); onRun(); }}>
          {f.label || t('▶ 触发')}
        </button>
      </div>
    );
  }

  if (f.type === 'select') {
    const opts = f.options || [];
    const v = String(raw == null ? '' : raw);
    return (
      <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
        <span className="wb-widget-label">{f.label}</span>
        <select className="wb-widget-pick" value={v} onChange={(e) => set(e.target.value)}>
          {v && !opts.some((o) => o.v === v) ? <option value={v}>{v}</option> : null}
          {opts.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
        </select>
      </div>
    );
  }

  if (f.type === 'time') {
    const v = typeof raw === 'number' && raw > 0 ? hhmm(raw) : String(raw || '');
    return (
      <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
        <span className="wb-widget-label">{f.label}</span>
        <input type="time" className="wb-widget-time" value={v} onChange={(e) => set(e.target.value)} />
      </div>
    );
  }

  if (f.type === 'days') {
    const arr: number[] = Array.isArray(raw) ? raw.filter((x: any) => Number.isInteger(x)) : [];
    const flip = (i: number) => set(arr.includes(i) ? arr.filter((x) => x !== i) : arr.concat([i]).sort());
    return (
      <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
        <span className="wb-widget-label">{f.label}</span>
        <div className="wb-days">
          {WEEK.map((w, i) => (
            <button
              key={w}
              className={'wb-day' + (arr.includes(i) ? ' on' : '')}
              title={t('星期') + w}
              onClick={(e) => { e.stopPropagation(); flip(i); }}
            >
              {w}
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (f.type === 'toggle') {
    const on = raw === true || raw === 'true' || raw === 1;
    return (
      <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
        <span className="wb-widget-label">{f.label}</span>
        <button className={'wb-toggle' + (on ? ' on' : '')} onClick={(e) => { e.stopPropagation(); set(!on); }}>
          {on ? t('开') : t('关')}
        </button>
      </div>
    );
  }

  if (f.type === 'number') {
    const units = f.units && f.units.length ? f.units : null;
    const n = Number(raw);
    let cur = units ? units[0] : null;
    if (units) {
      for (const u of units) if (Number.isFinite(n) && n > 0 && n % u.f === 0 && u.f >= (cur ? cur.f : 1)) cur = u;
    }
    const factor = cur ? cur.f : 1;
    const disp = Number.isFinite(n) ? n / factor : 0;
    const clamp = (v: number) => {
      let x = Math.round(Number(v) || 0);
      if (f.min != null && x < f.min) x = f.min;
      if (f.max != null && x > f.max) x = f.max;
      return x;
    };
    const commit = (d: number) => {
      const v = clamp(d * factor);
      if (v !== n) set(v);
    };
    return (
      <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
        <span className="wb-widget-label">{f.label}</span>
        <div className="wb-widget-input-group">
          <input
            className="wb-widget-num"
            type="number"
            value={draft != null ? draft : String(disp)}
            min={f.min != null && f.min % factor === 0 ? f.min / factor : undefined}
            max={f.max != null && f.max % factor === 0 ? f.max / factor : undefined}
            step={f.step || 1}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => { if (draft != null) { commit(Number(draft)); setDraft(null); } }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') { setDraft(null); (e.target as HTMLInputElement).blur(); }
            }}
          />
          {units ? (
            <select
              className="wb-widget-unit"
              value={cur ? cur.v : ''}
              onChange={(e) => {
                const u = units.find((x) => x.v === e.target.value);
                if (!u) return;
                // 换单位 = 同一个数换算过去，屏幕上的数不该跳
                const base = draft != null ? Number(draft) : disp;
                setDraft(null);
                const v = clamp((Number(base) || 0) * u.f);
                if (v !== n) set(v);
              }}
            >
              {units.map((u) => <option key={u.v} value={u.v}>{u.label}</option>)}
            </select>
          ) : null}
        </div>
      </div>
    );
  }

  if (f.type === 'lines') {
    const arr: string[] = Array.isArray(raw) ? raw.map((x: any) => String(x)) : [];
    return (
      <div className="wb-widget-field wb-widget-field-wide" data-nodrag onPointerDown={hold}>
        <span className="wb-widget-label">{f.label}</span>
        <textarea
          className="wb-widget-lines"
          rows={2}
          defaultValue={arr.join('\n')}
          placeholder={f.placeholder}
          onBlur={(e) => {
            const v = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean);
            if (v.join('\n') !== arr.join('\n')) set(v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.currentTarget.value = arr.join('\n'); e.currentTarget.blur(); }
          }}
        />
      </div>
    );
  }

  // text
  return (
    <div className="wb-widget-field" data-nodrag onPointerDown={hold}>
      <span className="wb-widget-label">{f.label}</span>
      <input
        className="wb-widget-text"
        type="text"
        defaultValue={String(raw == null ? '' : raw)}
        placeholder={f.placeholder}
        onBlur={(e) => { if (e.target.value !== String(raw == null ? '' : raw)) set(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') { e.currentTarget.value = String(raw == null ? '' : raw); e.currentTarget.blur(); }
        }}
      />
    </div>
  );
}

/** 只信字段齐全的那部分（磁盘上那份可能半截、可能被人手改过） */
function parseBoard(text: string): Board | null {
  try {
    const o = JSON.parse(text || '{}');
    if (!o || typeof o !== 'object') return null;
    return {
      at: Number(o.at) || 0,
      seq: Number(o.seq) || 0,
      nodes: Array.isArray(o.nodes) ? (o.nodes as Node[]) : [],
      fires: Array.isArray(o.fires) ? (o.fires as Fire[]) : [],
      tombs: Array.isArray(o.tombs) ? (o.tombs as Tomb[]) : [],
    };
  } catch {
    return null;
  }
}

export default function WhiteboardPanel({ panel, fs }: PanelFaceProps) {
  const [st, setSt] = React.useState<Board | null>(null);
  const [missing, setMissing] = React.useState(false);
  const [tpls, setTpls] = React.useState<TplItem[]>([]);
  /** 选中的块（右侧那一栏看它） */
  const [sel, setSel] = React.useState('');
  /** 正在就地打字的那一块 */
  const [typing, setTyping] = React.useState('');
  /**
   * 谁的小菜单开着：'' 关着，'board' 是顶上那个，别的值是某一块的。
   *
   * 为什么块上一个按钮都不留、全收进这里面：一屏几十块，每块挂五个按钮就是
   * 几百个可点目标 —— 看着吵，点击还要命中，DOM 也重。常态只有字，要用才展开。
   */
  const [menu, setMenu] = React.useState('');
  /** 右边那个浮层开的是哪一页（'' = 收着，不占地方） */
  const [side, setSide] = React.useState<'' | 'tpl' | 'log'>('');
  const [busy, setBusy] = React.useState('');
  /** 视图：平移 + 缩放。白板无限大，靠这个走 */
  /**
   * 视图（平移 + 缩放）。**故意不是 state** —— 存 ref、transform 直接打在 .wb-world 上。
   *
   * 为什么：这一层每秒都在被拖动，走 setState 就是每帧重渲整块白板（所有块、
   * 所有连线一起重画）。一个几十块的白板拖起来就成 PPT 了。这里只改一个 CSS
   * transform，React 一次都不惊动。
   */
  const viewRef = React.useRef({ x: 40, y: 30, z: 1 });
  const worldRef = React.useRef<HTMLDivElement | null>(null);
  const ghostRef = React.useRef<SVGLineElement | null>(null);
  const wrapRef = React.useRef<HTMLDivElement | null>(null);

  /** 把这几个数字变成一次 CSS 改动（不返回、不 setState） */
  const paint = () => {
    const w = worldRef.current;
    const v = viewRef.current;
    if (w) w.style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.z + ')';
    if (wrapRef.current) wrapRef.current.style.backgroundPosition = v.x + 'px ' + v.y + 'px';
  };

  // 首屏落位：transform 不走 React，那就在挂载后自己写一次（不写就一直停在原点）
  React.useEffect(() => { paint(); }, []);

  const lastJson = React.useRef('');
  /** 刚提交、插件还没回写的改动：轮询回来时用它盖住服务器那份，免得打字被打断 */
  const localRef = React.useRef<Record<string, { patch: Record<string, any>; t: number }>>({});
  /** 刚刚删除的节点：轮询在服务端未删除前依然过滤掉它，绝不回弹 */
  const deletedRef = React.useRef<Record<string, number>>({});

  // ── 读：每 1.2 秒看一眼；内容没变就什么都不做 ──────────────────────
  React.useEffect(() => {
    let alive = true;
    const tick = async () => {
      let text = '';
      try { text = (await fs.read(FILE)) || ''; } catch { text = ''; }
      if (!alive) return;
      const parsed = parseBoard(text);
      if (!parsed) { setMissing(true); return; }
      setMissing(false);
      const now = Date.now();
      for (const id of Object.keys(deletedRef.current)) {
        if (now - deletedRef.current[id] > 5000) delete deletedRef.current[id];
      }
      parsed.nodes = parsed.nodes.filter((x) => !deletedRef.current[x.id]);
      for (const node of parsed.nodes) {
        node.out = node.out.filter((to) => !deletedRef.current[to]);
      }
      for (const id of Object.keys(localRef.current)) {
        const hit = localRef.current[id];
        if (now - hit.t > 3000) { delete localRef.current[id]; continue; }
        const n = parsed.nodes.find((x) => x.id === id);
        if (n) Object.assign(n, hit.patch);
      }
      const json = JSON.stringify(parsed.nodes) + '|' + parsed.fires.length + '|' + parsed.seq;
      if (json === lastJson.current) return;   // 一模一样：这一跳什么都不做
      lastJson.current = json;
      setSt(parsed);
    };
    void tick();
    const timer = setInterval(() => void tick(), 1200);
    return () => { alive = false; clearInterval(timer); };
  }, [fs]);

  // 模板库：不常变，慢一点看
  React.useEffect(() => {
    let alive = true;
    const tick = async () => {
      let text = '';
      try { text = (await fs.read(TPL)) || ''; } catch { text = ''; }
      if (!alive) return;
      try {
        const o = JSON.parse(text || '{}');
        setTpls(Array.isArray(o && o.items) ? o.items : []);
      } catch { /* 半截文件先不理 */ }
    };
    void tick();
    const timer = setInterval(() => void tick(), 3000);
    return () => { alive = false; clearInterval(timer); };
  }, [fs]);

  // ── 写：只往队列里叠一条，认 seq ─────────────────────────────────
  const send = React.useCallback(
    async (cmd: Record<string, any>) => {
      let cur: any = {};
      try { cur = JSON.parse((await fs.read(CMD)) || '{}'); } catch { cur = {}; }
      const cmds = Array.isArray(cur && cur.cmds) ? cur.cmds : [];
      const seq = (Number(cur && cur.seq) || 0) + 1;
      cmds.push(Object.assign({ seq, at: Date.now() }, cmd));
      await fs.write(CMD, JSON.stringify({ seq, cmds: cmds.slice(-40) }));
    },
    [fs],
  );

  /** 改一块的一处：本地先按乐观值显示（不等插件回写），命令同时发出去 */
  /** 瞬间删除节点：本地立即抹除，0 延迟响应，不等后台轮询 */
  /** 乐观新建块：0 毫秒即时上屏，不等后台轮询 */
  const addNode = React.useCallback(
    (bx: number, by: number, text = '', hook: Hook | null = null) => {
      const tempId = 'n_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const newNode: Node = {
        id: tempId,
        text,
        hook,
        out: [],
        bx,
        by,
        bw: DEFAULT_W,
        bh: DEFAULT_H,
        born: Date.now(),
        armed: 0,
        lastRun: 0,
        runs: 0,
        enabled: true,
        faded: false,
      };
      // 1. 本地立即更新 state，0 毫秒卡片出现
      setSt((cur) => {
        const base: Board = cur || { at: Date.now(), seq: 0, nodes: [], fires: [], tombs: [] };
        return {
          ...base,
          nodes: [...base.nodes, newNode],
        };
      });
      // 2. 立即设为选中并直接进入输入态
      setSel(tempId);
      if (!text) setTyping(tempId);
      // 3. 异步发送给后台
      void send({ cmd: 'add', id: tempId, bx, by, text, hook, panelId: panel.id });
      return tempId;
    },
    [panel.id, send],
  );

  const dropNode = React.useCallback(
    (id: string) => {
      deletedRef.current[id] = Date.now();
      delete localRef.current[id];
      setSt((cur) => {
        if (!cur) return cur;
        const nodes = cur.nodes.filter((n) => n.id !== id).map((n) => ({
          ...n,
          out: n.out.filter((to) => to !== id),
        }));
        return { ...cur, nodes };
      });
      void send({ cmd: 'delete', id });
    },
    [send],
  );

  const patch = React.useCallback(
    (id: string, p: Record<string, any>) => {
      const prev = (localRef.current[id] || {}).patch || {};
      localRef.current[id] = { patch: Object.assign({}, prev, p), t: Date.now() };
      setSt((cur) => {
        if (!cur) return cur;
        const nodes = cur.nodes.map((n) => (n.id === id ? (Object.assign({}, n, p) as Node) : n));
        return Object.assign({}, cur, { nodes });
      });
      void send(Object.assign({ cmd: 'save', id }, p));
    },
    [send],
  );

  // ── 视图：滚轮缩放（朝鼠标那个点缩）、空白处拖动平移 ──────────────
  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const v = viewRef.current;
    const z = Math.min(MAX_Z, Math.max(MIN_Z, v.z * (e.deltaY < 0 ? 1.12 : 0.89)));
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const wx = (px - v.x) / v.z;
    const wy = (py - v.y) / v.z;
    viewRef.current = { x: px - wx * z, y: py - wy * z, z };
    paint();
  };

  const onBoardDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // 只有点在空白上才平移 / 取消选择；点在块上由块自己处理
    const target = e.target as HTMLElement;
    if (target.closest('.wb-card') || target.closest('.wb-bar') || target.closest('.wb-side') || target.closest('.wb-foot')) return;
    setSel('');
    setMenu('');   // 点空白：菜单收掉，右栏也收掉
    setSide('');
    if (e.button !== 0 && e.button !== 1) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const v0 = viewRef.current;
    // 只挪那一层 + 只拖动这一张纸的 transform：不 setState，所以拖多快都不重画
    const move = (ev: PointerEvent) => {
      viewRef.current = { x: v0.x + (ev.clientX - x0), y: v0.y + (ev.clientY - y0), z: v0.z };
      paint();
      // 格线背景要跟着走，否则像在冰面上滑
      if (wrap) wrap.style.backgroundPosition = (viewRef.current.x + 0) + 'px ' + (viewRef.current.y + 0) + 'px';
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** 屏幕坐标 → 白板坐标 */
  const toWorld = (cx: number, cy: number) => {
    const wrap = wrapRef.current;
    const v = viewRef.current;
    if (!wrap) return { x: 0, y: 0 };
    const rect = wrap.getBoundingClientRect();
    return { x: (cx - rect.left - v.x) / v.z, y: (cy - rect.top - v.y) / v.z };
  };

  // ── 双击空白：建一块，就地开始打字（不用先建再去别处编辑）───────
  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('.wb-card') || target.closest('.wb-bar') || target.closest('.wb-side') || target.closest('.wb-foot')) return;
    const w = toWorld(e.clientX, e.clientY);
    addNode(snap(w.x), snap(w.y));
  };

  /** 手动拉伸块尺寸：直接改 DOM style，松手时 patch 提交 */
  const startResize = (e: React.PointerEvent, n: Node) => {
    e.preventDefault();
    e.stopPropagation();
    const cardEl = (e.currentTarget.closest('.wb-card') as HTMLElement);
    if (!cardEl) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const w0 = n.bw || DEFAULT_W;
    const h0 = n.bh || DEFAULT_H;
    const v = viewRef.current;
    let finalW = w0;
    let finalH = h0;

    const move = (ev: PointerEvent) => {
      const dw = (ev.clientX - x0) / v.z;
      const dh = (ev.clientY - y0) / v.z;
      finalW = Math.max(130, Math.round(w0 + dw));
      finalH = Math.max(70, Math.round(h0 + dh));
      cardEl.style.width = finalW + 'px';
      cardEl.style.height = finalH + 'px';
    };

    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      patch(n.id, { bw: finalW, bh: finalH });
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ── 拖一块 ───────────────────────────────────────────────────────
  const startDrag = (e: React.PointerEvent<HTMLDivElement>, n: Node) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-nodrag]') || target.closest('.wb-dot')) return;
    setSel(n.id);
    const el = (e.currentTarget as HTMLElement);
    const x0 = e.clientX;
    const y0 = e.clientY;
    const v = viewRef.current;
    const bx0 = n.bx;
    const by0 = n.by;
    let moved = false;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) / v.z;
      const dy = (ev.clientY - y0) / v.z;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      // 只改 DOM，不走 setState —— 每一帧都重渲整块白板才是卡的根源
      el.style.left = (bx0 + dx) + 'px';
      el.style.top = (by0 + dy) + 'px';
      // 相连的线**故意不跟着走**：每帧重渲整块白板就是卡的根源。
      // 松手落位时会提交一次，线再对齐 —— 拖的时候只看块就够了。
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!moved) return;
      const wrap = wrapRef.current;
      const r = wrap ? wrap.getBoundingClientRect() : null;
      // 拖到顶部栏区域：存为模板
      if (r && ev.clientY < r.top + 46) {
        const name = window.prompt(t('把这块便签存为模板，输入名称：'), (n.text || '').slice(0, 14) || t('便签模板'));
        if (name && name.trim()) {
          void send({ cmd: 'tpl', op: 'save', name: name.trim(), node: { text: n.text, hook: n.hook } });
        }
      }
      const dx = (ev.clientX - x0) / v.z;
      const dy = (ev.clientY - y0) / v.z;
      patch(n.id, { bx: Math.max(0, snap(bx0 + dx)), by: Math.max(0, snap(by0 + dy)) });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ── 从圆点拉一条线 ───────────────────────────────────────────────
  const startLink = (e: React.PointerEvent<HTMLSpanElement>, n: Node) => {
    e.preventDefault();
    e.stopPropagation();
    setSel(n.id);
    // 那根追着鼠标的线也是直接改 DOM：它每帧都在动，走 state 等于每帧重画全板
    const g = ghostRef.current;
    const wrap = wrapRef.current;
    const toLocal = (ev: PointerEvent) => {
      const r = wrap ? wrap.getBoundingClientRect() : ({ left: 0, top: 0 } as DOMRect);
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };
    if (g && wrap) {
      const r = wrap.getBoundingClientRect();
      const from = { x: e.clientX - r.left, y: e.clientY - r.top };
      g.setAttribute('x1', String(from.x));
      g.setAttribute('y1', String(from.y));
      g.setAttribute('x2', String(from.x));
      g.setAttribute('y2', String(from.y));
      g.style.display = '';
    }
    const move = (ev: PointerEvent) => {
      if (!g) return;
      const p = toLocal(ev);
      g.setAttribute('x2', String(p.x));
      g.setAttribute('y2', String(p.y));
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (g) g.style.display = 'none';
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const card = el && el.closest ? (el.closest('.wb-card') as HTMLElement | null) : null;
      const to = card ? String(card.getAttribute('data-id') || '') : '';
      if (to && to !== n.id) {
        patch(n.id, { out: [...new Set(n.out.concat([to]))] });
      } else {
        setSel(n.id);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** 把一块的话交给本面板的 AI，让它写出逻辑 */
  const compile = async (n: Node) => {
    const text = (n.text || '').trim();
    if (!text) { setSel(n.id); setTyping(n.id); return; }
    setBusy(n.id);
    await send({ cmd: 'compile', id: n.id, panelId: panel.id });
    // 编译是异步的（要等模型回话），面板这头松手就好 —— 结果会通过轮询回来
    setTimeout(() => setBusy(''), 2500);
  };

  // 没摆过位置的新块（-1）：按顺序码在左上，别叠在一起
  const placed = React.useMemo(() => {
    const list = (st ? st.nodes : []).map((n) => Object.assign({}, n));
    let slot = 0;
    for (const n of list) {
      if (n.bx < 0 || n.by < 0) {
        n.bx = 40 + (slot % 4) * (DEFAULT_W + 36);
        n.by = 40 + Math.floor(slot / 4) * (DEFAULT_H + 36);
        n.by = 40 + Math.floor(slot / 4) * 168;
        slot += 1;
      }
    }
    return list;
  }, [st]);

  const at = (id: string) => placed.find((n) => n.id === id);
  /** 出口圆点 / 入口圆点的白板坐标 */
  const nodeW = (n: Node) => n.bw || DEFAULT_W;
  const nodeH = (n: Node) => n.bh || DEFAULT_H;
  const outDot = (n: Node) => ({ x: n.bx + nodeW(n), y: n.by + nodeH(n) / 2 });
  const inDot = (n: Node) => ({ x: n.bx, y: n.by + nodeH(n) / 2 });

  // 新块建好后自动进入打字状态（刚双击出来那一块，直接就能写）
  const pendingRef = React.useRef(false);
  React.useEffect(() => {
    if (!pendingRef.current || !st) return;
    const fresh = st.nodes.filter((n) => !n.text);
    if (!fresh.length) return;
    const last = fresh[fresh.length - 1];
    pendingRef.current = false;
    setSel(last.id);
    setTyping(last.id);
  }, [st]);

  const fires = st ? st.fires : [];
  const tombs = st ? st.tombs : [];

  // ── 画 ───────────────────────────────────────────────────────────
  return (
    <div className="wb-board" data-fit="off">
      {/* 顶上一条：这块白板上的全部动作 */}
      <div className="wb-bar">
        <span className="wb-bar-title">{t('白板')}</span>
        <div className="wb-drop-zone">{t('↑ 拖拽便签到顶部存为模板')}</div>
        <span className="wb-bar-grow" />
        <button
          className="wb-bar-btn"
          title={t('新建一块便签')}
          onClick={() => {
            const r = wrapRef.current?.getBoundingClientRect();
            const w = toWorld((r?.left || 0) + 80, (r?.top || 0) + 80);
            addNode(snap(w.x), snap(w.y));
          }}
        >
          + 新建便签
        </button>
        <button
          className="wb-bar-btn"
          title={t('模板库')}
          onClick={() => setSide(side === 'tpl' ? '' : 'tpl')}
        >
          {t('模板库')}
        </button>
        <button
          className="wb-bar-btn"
          title={t('每块动过什么、哪块被销毁了')}
          onClick={() => setSide(side === 'log' ? '' : 'log')}
        >
          {t('执行记录')}
        </button>
        <button
          className="wb-bar-btn"
          title={t('重置视角到原点')}
          onClick={() => {
            viewRef.current = { x: 40, y: 30, z: 1 };
            paint();
          }}
        >
          {t('复位')}
        </button>
      </div>

      <div className="wb-main">
        <div
          className="wb-wrap"
          ref={wrapRef}
          onWheel={onWheel}
          onPointerDown={onBoardDown}
          onDoubleClick={onDoubleClick}
        >
          <div className="wb-world" ref={worldRef} style={{ transform: 'translate(' + viewRef.current.x + 'px,' + viewRef.current.y + 'px) scale(' + viewRef.current.z + ')' }}>
            {/* 连线：从每块的出口拽到下游的入口 */}
            <svg className="wb-links">
              {placed.map((n) => n.out.map((to) => {
                const t = at(to);
                if (!t) return null;
                const a = outDot(n);
                const b = inDot(t);
                const dx = Math.max(40, Math.abs(b.x - a.x) * 0.45);
                const d = 'M ' + a.x + ' ' + a.y + ' C ' + (a.x + dx) + ' ' + a.y + ', ' + (b.x - dx) + ' ' + b.y + ', ' + b.x + ' ' + b.y;
                return React.createElement('path', { key: n.id + '>' + to, d, className: 'wb-link', 'data-from': n.id, 'data-to': to });
              }))}
            </svg>

            {/* 块：卡面上只有你自己写的那句话。状态靠左边那道色条说，不靠文字 */}
            {placed.map((n) => {
              const on = sel === n.id;
              const edit = typing === n.id;
              const hook = n.hook;
              const live = Boolean(hook && !hook.faded && n.enabled);
              const mine = menu === n.id;
              return (
                <div
                  key={n.id}
                  data-id={n.id}
                  className={'wb-card'
                    + (on ? ' on' : '')
                    + (live ? ' live' : ' blank')
                    + (n.enabled ? '' : ' off')
                    + (busy === n.id ? ' busy' : '')}
                  style={{ left: n.bx, top: n.by, width: n.bw || DEFAULT_W, height: n.bh || DEFAULT_H }}
                  onPointerDown={(e) => startDrag(e, n)}
                  onClick={() => setSel(n.id)}
                >
                  <span className="wb-dot wb-dot-in" data-nodrag />

                  {/* 卡片正文形态：已编译出逻辑则呈现交互功能块；未编译或编辑中呈现文本 */}
                  {edit ? (
                    <textarea
                      className="wb-body wb-editing"
                      data-nodrag
                      autoFocus
                      rows={3}
                      defaultValue={n.text}
                      onPointerDown={(e) => e.stopPropagation()}
                      onBlur={(e) => { patch(n.id, { text: e.target.value }); setTyping(''); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setTyping('');
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          (e.target as HTMLTextAreaElement).blur();
                        }
                      }}
                    />
                  ) : hook && !hook.faded ? (
                    /* ── 已经由 LLM 编译生成的功能块表单 ── */
                    <div className="wb-widget" data-nodrag>
                      <div className="wb-widget-header">
                        <span className="wb-widget-title" title={n.text}>
                          {hook.note || t('功能块')}
                        </span>
                        <button
                          className="wb-widget-edit-btn"
                          title={t('改回那句话，重新交给 AI 编译')}
                          onClick={(e) => { e.stopPropagation(); setTyping(n.id); setSel(n.id); }}
                        >
                          ✎
                        </button>
                      </div>

                      {/* 卡片上画哪几个控件，由 hook.ui（AI 编译时给的字段清单）说了算；缺的现推 */}
                      {fieldsOf(hook).map((f) => (
                        <FieldRow
                          key={(f.path || '') + '|' + f.type + '|' + String(getAt(hook, f.path || ''))}
                          f={f}
                          hook={hook}
                          onSet={(h) => patch(n.id, { hook: h })}
                          onRun={() => {
                            setBusy(n.id);
                            void send({ cmd: 'run', id: n.id });
                            setTimeout(() => setBusy(''), 1500);
                          }}
                        />
                      ))}

                      {/* 底下那行：状态（点一下停用/启用）+ 这块的原话 */}
                      <div className="wb-widget-footer">
                        <button
                          className="wb-widget-state"
                          title={n.enabled ? t('点一下停用这块') : t('点一下重新启用这块')}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => { e.stopPropagation(); patch(n.id, { enabled: !n.enabled }); }}
                        >
                          {n.enabled ? t('● 运行中') : t('○ 已停用')}
                        </button>
                        <span className="wb-widget-raw" title={n.text}>{n.text}</span>
                      </div>
                    </div>
                  ) : (
                    /* ── 未编译时的初始便利贴 ── */
                    <div
                      className="wb-body"
                      data-nodrag
                      title={t('双击改写文本；右上角 ✨ 由 AI 编译逻辑')}
                      onDoubleClick={(e) => { e.stopPropagation(); setTyping(n.id); setSel(n.id); setMenu(''); }}
                    >
                      {n.text || <span className="wb-void">{t('（双击写一句话）')}</span>}
                    </div>
                  )}

                  <span className="wb-dot wb-dot-out" data-nodrag onPointerDown={(e) => startLink(e, n)} />

                  {/* 右下角拖动手柄：手动拉伸便签宽高 */}
                  <span className="wb-resize" data-nodrag onPointerDown={(e) => startResize(e, n)} title={t('拖拽调整便签大小')} />

                  {/* 卡片操作：仅在悬浮或选中时显现两个直观小按钮，无冗长选单 */}
                  {(on || sel === n.id) && (
                    <div className="wb-card-actions" data-nodrag onPointerDown={(e) => e.stopPropagation()}>
                      <button
                        className="wb-act-btn wb-act-ai"
                        title={t('让 AI 为这句话编写调度逻辑')}
                        disabled={busy === n.id}
                        onClick={(e) => { e.stopPropagation(); void compile(n); }}
                      >
                        {busy === n.id ? '…' : '✨'}
                      </button>
                      <button
                        className="wb-act-btn wb-act-del"
                        title={t('删除该便签')}
                        onClick={(e) => {
                          e.stopPropagation();
                          dropNode(n.id);
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  )}</div>
              );
            })}

            {!placed.length && <div className="wb-hint">{t('双击空白建一块')}</div>}
          </div>

          {/* 拉线时那根追着鼠标的线。常驻、默认藏 —— 拉线时直接改它，不走 React */}
          <svg className="wb-ghostline">
            <line ref={ghostRef} style={{ display: 'none' }} x1={0} y1={0} x2={0} y2={0} />
          </svg>
        </div>

        {/* 右边那层：默认收着（白板就是白板，不该常驻一栏记录）。
            要用才从顶上点出来，看完点 ✕ 就没了 */}
        {side && (
          <div className="wb-side" onPointerDown={(e) => e.stopPropagation()}>
            <div className="wb-side-h">
              <span>{side === 'tpl' ? t('模板') : t('执行记录')}</span>
              <button className="wb-x" title={t('收起来')} onClick={() => setSide('')}>✕</button>
            </div>

            {side === 'tpl' && (
              <>
                {!tpls.length && <div className="wb-side-empty">{t('还没有模板。把一块便签拖到顶上那条，就能存成模板。')}</div>}
                {tpls.map((tpl) => (
                  <div className="wb-tpl" key={tpl.name}>
                    <div className="wb-tpl-txt">
                      <b>{tpl.text || tpl.name}</b>
                      <em>{hookLine(tpl.hook)}</em>
                    </div>
                    <button className="wb-mini" title={t('照这个模板放一块新的')} onClick={() => { pendingRef.current = true; addNode(-1, -1, tpl.text, tpl.hook); setSide(''); }}>{t('用它')}</button>
                    <button className="wb-mini wb-danger" title={t('从模板库删掉')} onClick={() => void send({ cmd: 'tplDel', name: tpl.name })}>✕</button>
                  </div>
                ))}
              </>
            )}

            {side === 'log' && (
              <>
                {!fires.length && <div className="wb-side-empty">{t('还没有动过。')}</div>}
                {fires.slice(0, 16).map((f, i) => (
                  <div className="wb-log" key={f.at + '_' + i}>
                    <span className={f.ok ? 'ok' : 'no'}>{f.ok ? '✓' : '✗'}</span>
                    <em>{f.title || f.id}</em>
                    <i>{hhmm(f.at)}</i>
                    {f.note ? <div className="wb-log-note">{String(f.note).split('\n')[0].slice(0, 90)}</div> : null}
                  </div>
                ))}
                <div className="wb-side-h wb-side-h2">{t('销毁记录')}</div>
                {!tombs.length && <div className="wb-side-empty">{t('还没有块被销毁过。')}</div>}
                {tombs.slice(0, 12).map((t, i) => (
                  <div className="wb-log" key={t.at + '_t' + i}>
                    <span className="no">†</span>
                    <em>{t.title || t.id}</em>
                    <i>{stamp(t.at)}</i>
                    <div className="wb-log-note">{t.why}</div>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
