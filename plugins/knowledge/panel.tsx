import React from 'react';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * 知识库面板 —— 一本**按标签分类**的知识库的脸。
 *
 * 它只做三件事：摊开（有哪些标签、各自几条）、翻看（点一条读**全文**）、记一条 / 导一份。
 * 面板切走会被卸载，定时器跟着停；所以**只有这块面板开着的时候**那边才跑重活。
 *
 * 两条文件通道，跟 todo / 便签 / 番茄钟同一个路子：
 *   索引  .ensoul/state/knowledge.json      插件写、面板读
 *   命令  .ensoul/state/knowledge.cmd.json  面板写、插件读（队列，认 seq）
 *
 * 「开着才跑」这件事的握手：挂载时发 `watch`（带有效期），每 20 秒续一次；卸载时发 `watch off`。
 *
 * 阅读条目时优先一次读取全文。超出单次读取上限时按窗口读取，直到文件末尾。
 */

const INDEX = '.ensoul/state/knowledge.json';
const CMD = '.ensoul/state/knowledge.cmd.json';
const DIR = '.ensoul/knowledge';
/** 分段读时每次要多少字（按字符算；一段大约几屏，够看得动又不卡） */
const SLICE_CHARS = 60_000;

/** 一个标签（key 就是标签本身，可以中文） */
interface Tag {
  key: string;
  label: string;
  count: number;
  hint: string;
  seed?: boolean;
}

/**
 * 索引加载前，用九个基础分类绘制标签栏。
 *
 * 索引还没到的时候用这份垫底，同时提供中文显示名。
 * 注意：分类**不会**因为条目里写了别的词而增长 —— 那些词是关键词（keywords），只供搜索。
 */
const SEED_TAGS: Tag[] = [
  { key: 'comfyui', label: 'ComfyUI', count: 0, hint: '', seed: true },
  { key: 'ensoul', label: 'Ensoul', count: 0, hint: '', seed: true },
  { key: '3d', label: '三维建模', count: 0, hint: '', seed: true },
  { key: 'image', label: '图像生成', count: 0, hint: '', seed: true },
  { key: 'video', label: '视频生成', count: 0, hint: '', seed: true },
  { key: 'text', label: '文本处理', count: 0, hint: '', seed: true },
  { key: 'game', label: '游戏开发', count: 0, hint: '', seed: true },
  { key: 'code', label: '代码编写', count: 0, hint: '', seed: true },
  { key: 'git', label: 'Git管理', count: 0, hint: '', seed: true },
];
const labelOf = (tags: Tag[], key: string) => tags.find((z) => z.key === key)?.label || key;

/**
 * 标签色：九个种子各定一个，其余按名字散列。
 * 只用来做**一眼分辨**的那根色条和小圆点 —— 不做主色，主色还是主题的 accent。
 */
const SEED_COLOR: Record<string, string> = {
  comfyui: '#5b8cff',
  ensoul: '#3fb950',
  '3d': '#d29922',
  image: '#e5645f',
  video: '#a371f7',
  text: '#2fb8c6',
  game: '#79c0ff',
  code: '#db6d28',
  git: '#f778ba',
};
const TAG_HUES = ['#2fb8c6', '#e5645f', '#5b8cff', '#3fb950', '#d29922', '#a371f7'];
function tagColor(key: string): string {
  if (SEED_COLOR[key]) return SEED_COLOR[key];
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) % 9973;
  return TAG_HUES[h % TAG_HUES.length];
}

/** watch 心跳间隔与有效期（插件那边的上限是 45 秒，这里留足余量） */
const BEAT_MS = 20_000;
const BEAT_TTL = 45_000;
/** 索引多久读一次 —— 读的是个小 JSON，2 秒一次比事件总线便宜也丢不了 */
const POLL_MS = 2000;
/** 分段读时一段到位之前等多久再催一次（插件 700ms 一拍，2 秒还不来就是出事了） */
const SLICE_WAIT = 2500;

interface Entry {
  id: string;
  /** 条目所在的子目录（'' = 知识库根下；新写的都在 notes） */
  dir: string;
  zone: string;
  title: string;
  /** 一行摘要（front matter 里的 brief；插件自动从正文首句取） */
  brief?: string;
  /** 分类（只有那 9 个） */
  tags: string[];
  /** 检索关键词：老条目那些自由词的落点，只供搜索，不画成分类 */
  keywords?: string[];
  source: string;
  at: number;
  bytes: number;
}


/** 插件回给这块面板的一段正文（分段读的应答） */
interface Readout {
  panelId: string;
  id: string;
  offset: number;
  total: number;
  text: string;
  at: number;
  error?: string;
}

interface Index {
  at: number;
  entries: Entry[];
  tags: Tag[];
  last: { at: number; ok: boolean; text: string };
  readout?: Readout | null;
}

/** 命令排队：连点两下也不会丢前一条（插件那边认 seq，重复读到不会执行两遍） */
let seqCounter = 0;
let chain: Promise<unknown> = Promise.resolve();
function enqueue(fs: PanelFaceProps['fs'], payload: Record<string, unknown>) {
  const run = async () => {
    seqCounter += 1;
    const seq = Date.now() * 1000 + (seqCounter % 1000);
    let list: unknown[] = [];
    try {
      const snap = await fs.readJson(CMD);
      if (snap && snap.status === 'ready') {
        const data = snap.data as any;
        if (Array.isArray(data)) list = data;
        else if (Array.isArray(data?.cmds)) list = data.cmds;
      }
    } catch {
      list = [];
    }
    list.push({ ...payload, seq });
    await fs.write(CMD, JSON.stringify({ cmds: list.slice(-20) }));
  };
  chain = chain.then(run).catch(() => {});
  return chain;
}

/** 剥掉 front matter —— 正文是给人看的，头那几行是机器认的 */
function bodyOf(text: string): string {
  const s = String(text || '');
  if (!s.startsWith('---')) return s.trim();
  const end = s.indexOf('\n---', 3);
  if (end < 0) return s.trim();
  return s.slice(end + 4).replace(/^\s*\r?\n/, '').trim();
}

function clock(at: number): string {
  if (!at) return '—';
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function ago(at: number, now: number): string {
  if (!at) return '';
  const d = Math.max(0, now - at);
  if (d < 60_000) return '刚刚';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  return `${Math.floor(d / 86_400_000)} 天前`;
}

/** 行内：`**粗**` 与 `` `代码` `` —— 只认这两种，够看一份记录 */
function inline(text: string, keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<b key={`${keyPrefix}b${n++}`}>{tok.slice(2, -2)}</b>);
    else out.push(<code key={`${keyPrefix}c${n++}`}>{tok.slice(1, -1)}</code>);
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * 极简 md 渲染：标题、代码块、无序列表、空行分隔。
 * 不引 markdown 库（一份记录犯不上为一个渲染器背一整个依赖），也不走
 * dangerouslySetInnerHTML —— 知识正文是外部导进来的，天然不可信。
 */
function renderMd(text: string): React.ReactNode {
  const lines = text.split(/\r?\n/);
  const nodes: React.ReactNode[] = [];
  let code: string[] | null = null;
  let list: string[] | null = null;

  const flushList = () => {
    if (!list) return;
    const items = list;
    list = null;
    nodes.push(
      <ul className="kb-md-list" key={`l${nodes.length}`}>
        {items.map((it, i) => (
          <li key={i}>{inline(it, `li${nodes.length}-${i}`)}</li>
        ))}
      </ul>,
    );
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (code) {
      if (/^```/.test(line.trim())) {
        nodes.push(
          <pre className="kb-md-code" key={`c${nodes.length}`}>
            {code.join('\n')}
          </pre>,
        );
        code = null;
      } else {
        code.push(raw);
      }
      continue;
    }
    if (/^```/.test(line.trim())) {
      flushList();
      code = [];
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line.trim());
    if (h) {
      flushList();
      const lvl = h[1].length;
      nodes.push(
        <div className={`kb-md-h kb-md-h${lvl}`} key={`h${nodes.length}`}>
          {inline(h[2], `h${nodes.length}`)}
        </div>,
      );
      continue;
    }
    const li = /^[-*+]\s+(.*)$/.exec(line.trim());
    if (li) {
      if (!list) list = [];
      list.push(li[1]);
      continue;
    }
    if (!line.trim()) {
      flushList();
      continue;
    }
    flushList();
    nodes.push(
      <p className="kb-md-p" key={`p${nodes.length}`}>
        {inline(line, `p${nodes.length}`)}
      </p>,
    );
  }
  if (code) {
    nodes.push(
      <pre className="kb-md-code" key={`c${nodes.length}`}>
        {code.join('\n')}
      </pre>,
    );
  }
  flushList();
  return nodes;
}

/** 排障类条目的骨架（用户认这个印子：现象 → 怎么查 → 根因 → 对策） */
const TRIAL_SKELETON = ['现象：', '', '怎么查：', '', '根因：', '', '对策：'].join('\n');

interface Form {
  mode: 'new' | 'edit';
  id: string;
  title: string;
  /** 分类：逗号分隔的一行文本，提交时拆成数组（只认那 9 个） */
  tags: string;
  /** 检索关键词：逗号分隔，只供搜索，不进分类栏 */
  keywords: string;
  body: string;
}

export default function KnowledgePanel({ panel, fs }: PanelFaceProps) {
  const [idx, setIdx] = React.useState<Index | null>(null);
  /** 选中的分类（多选；空 = 全部） */
  const [picked, setPicked] = React.useState<string[]>([]);
  const [q, setQ] = React.useState('');
  const [open, setOpen] = React.useState<string>('');
  const [body, setBody] = React.useState<string>('');
  const [loading, setLoading] = React.useState(false);
  /** 已取到第几个字（分段读的进度）与正文总字数 */
  const [progress, setProgress] = React.useState({ got: 0, total: 0 });
  const [form, setForm] = React.useState<Form | null>(null);
  const [importing, setImporting] = React.useState(false);
  const [imp, setImp] = React.useState({ path: '', tags: 'text' });
  /** 分段读的请求水位：每发一次 +1，晚到的旧应答直接丢掉 */
  const sliceReq = React.useRef(0);

  // ── 索引轮询 ─────────────────────────────────────────────────────────
  React.useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const snap = await fs.readJson(INDEX);
        if (!alive) return;
        if (!snap || snap.status !== 'ready') {
          setIdx({ at: 0, entries: [], tags: [], last: { at: 0, ok: true, text: '' } });
          return;
        }
        const d = snap.data as any;
        setIdx({
          at: Number(d?.at) || 0,
          entries: Array.isArray(d?.entries) ? (d.entries as Entry[]) : [],
          // 老存档里这个字段叫 zones；现在发的是标签池，两个名字都认，免得重启前一片空白
          tags: Array.isArray(d?.tags) ? (d.tags as Tag[]) : Array.isArray(d?.zones) ? (d.zones as Tag[]) : [],
          last: {
            at: Number(d?.last?.at) || 0,
            ok: d?.last?.ok !== false,
            text: String(d?.last?.text || ''),
          },
          readout: d?.readout && typeof d.readout === 'object' ? (d.readout as Readout) : null,
        });
      } catch {
        if (alive) setIdx(null);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // fs 是外壳每次渲染现造的一个对象：把它写进依赖＝每帧重起一个定时器（插件面板的老坑）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.id]);

  // ── 「开着才跑」的握手 ────────────────────────────────────────────────
  React.useEffect(() => {
    void enqueue(fs, { cmd: 'watch', panelId: panel.id, ttl: BEAT_TTL });
    const beat = setInterval(() => {
      void enqueue(fs, { cmd: 'watch', panelId: panel.id, ttl: BEAT_TTL });
    }, BEAT_MS);
    return () => {
      clearInterval(beat);
      // 卸载就是"别看了"：插件据此立刻停掉扫目录
      void enqueue(fs, { cmd: 'watch', panelId: panel.id, off: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.id]);

  const now = Date.now();
  const entries = idx?.entries || [];
  /** 标签池：插件算出来的；还没有索引时用内置那九个垫一下 */
  const tags: Tag[] = idx?.tags && idx.tags.length ? idx.tags : SEED_TAGS;

  const cur = entries.find((e) => e.id === open) || null;
  /** 读一条时用的相对路径 */
  const relOf = (e: Entry) => (e.dir ? `${DIR}/${e.dir}/${e.id}.md` : `${DIR}/${e.id}.md`);

  /**
   * 分段读：整份能读就读整份；整份读不了（核心那边对单次读有字节上限）就
   * 让插件按窗口切 —— 一路读到尾，不"干脆不看"。
   */
  const loadBody = React.useCallback(
    async (e: Entry, offset = 0) => {
      const mine = sliceReq.current + 1;
      sliceReq.current = mine;
      setLoading(true);
      if (offset === 0) {
        setBody('');
        setProgress({ got: 0, total: 0 });
      }
      let text = '';
      if (offset === 0) {
        try {
          text = await fs.read(relOf(e));
        } catch {
          text = '';
        }
        // 核心的"太大不读"是一句人话而不是内容 —— 认出来就走分段
        if (/先不整个读进来|读取失败|二进制文件/.test(text) && text.length < 400) text = '';
      }
      if (text) {
        const full = bodyOf(text);
        if (sliceReq.current === mine) {
          setBody(full);
          setProgress({ got: full.length, total: full.length });
          setLoading(false);
        }
        return;
      }
      // 分段：命令发给插件，结果从索引的 readout 回来（下面那个 effect 收）
      await enqueue(fs, { cmd: 'slice', panelId: panel.id, id: e.id, offset, len: SLICE_CHARS });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fs, panel.id],
  );

  /** 打开一条就取它 */
  React.useEffect(() => {
    if (!open) {
      setBody('');
      setProgress({ got: 0, total: 0 });
      return;
    }
    const e = entries.find((x) => x.id === open);
    if (!e) return;
    void loadBody(e, 0);
    // entries 每 2 秒换一份新数组；只用 id 当依赖，避免每拍重读一遍
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** 插件回来的那一段：接在已有正文后面 */
  React.useEffect(() => {
    const r = idx?.readout;
    if (!r || !open || String(r.panelId || '') !== panel.id || r.id !== open) return;
    if (r.error) {
      setBody((b) => (b ? `${b}\n\n（后面的内容读不出来：${r.error}）` : `（这一条读不出来：${r.error}）`));
      setLoading(false);
      return;
    }
    setBody((prev) => {
      if (!r.offset) return r.text;
      return prev ? `${prev}${r.text}` : r.text;
    });
    setProgress({ got: (r.offset || 0) + r.text.length, total: r.total || 0 });
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx?.readout?.at]);

  /** 还没取完就自动接着要下一段 —— 长条目自己会滚到底，不用人点 */
  React.useEffect(() => {
    if (!open || !cur || loading) return;
    if (!progress.total || progress.got >= progress.total) return;
    const timer = setTimeout(() => {
      void loadBody(cur, progress.got);
    }, 120);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loading, progress.got, progress.total]);

  /** 分段迟迟不来：给个提示，别让人对着"正在读"发呆 */
  React.useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => {
      setLoading(false);
      setBody((b) => (b ? b : '（这一段还没回来。点一下正文区域可以重试。）'));
    }, SLICE_WAIT);
    return () => clearTimeout(timer);
  }, [loading]);

  /** 选了哪些标签，一条命中几个 */
  const hitOf = React.useCallback(
    (e: Entry) => {
      if (!picked.length) return 0;
      const mine = (e.tags || []).map((x) => String(x).toLowerCase());
      return picked.filter((w) => mine.some((m) => m === w || m.includes(w) || w.includes(m))).length;
    },
    [picked],
  );

  const shown = React.useMemo(() => {
    const kw = q.trim().toLowerCase();
    return entries
      .filter((e) => (picked.length ? hitOf(e) > 0 : true))
      .filter((e) => {
        if (!kw) return true;
        return (
          e.title.toLowerCase().includes(kw)
          || (e.brief || '').toLowerCase().includes(kw)
          || (e.tags || []).some((x) => String(x).toLowerCase().includes(kw))
          || (e.keywords || []).some((x) => String(x).toLowerCase().includes(kw))
          || e.id.toLowerCase().includes(kw)
        );
      })
      .sort((a, b) => hitOf(b) - hitOf(a) || (b.at || 0) - (a.at || 0));
  }, [entries, picked, q, hitOf]);

  const counts = React.useMemo(() => {
    const out: Record<string, number> = { all: entries.length };
    for (const z of tags) {
      out[z.key] = entries.filter((e) => (e.tags || []).some((x) => String(x).toLowerCase() === z.key.toLowerCase())).length;
    }
    return out;
  }, [entries, tags]);

  const toggleTag = (key: string) => {
    setPicked((list) => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]));
  };

  /** 通过面板或 kb_category 显式添加分类。 */
  const addCategory = async () => {
    const raw = window.prompt('新增一个分类 —— 只在新方向现有几类概括不了时才加（例：音频处理）\n\n输入显示名：');
    if (!raw || !raw.trim()) return;
    const label = raw.trim().slice(0, 24);
    const key = label.replace(/\s+/g, '-');
    const hint = window.prompt('一句话说明这一类收什么（可以留空）：', '') || '';
    await enqueue(fs, { cmd: 'category_add', panelId: panel.id, key, label, hint: hint.trim() });
  };

  const pick = (e: Entry) => {
    if (e.id === open) {
      setOpen('');
      return;
    }
    setOpen(e.id);
    setForm(null);
    setImporting(false);
  };

  /** 新记一条。`pre` 不传＝眼下选中的标签带过去；传空数组＝一个都不选 */
  const startNew = (pre?: string[]) => {
    const use = pre === undefined ? picked : pre;
    setForm({
      mode: 'new',
      id: '',
      title: '',
      tags: use.join(', '),
      keywords: '',
      body: '',
    });
    setImporting(false);
    setOpen('');
  };

  const startEdit = (e: Entry) => {
    setForm({
      mode: 'edit',
      id: e.id,
      title: e.title,
      tags: (e.tags || []).join(', '),
      keywords: (e.keywords || []).join(', '),
      body,
    });
    setImporting(false);
  };

  const submit = async () => {
    if (!form) return;
    const title = form.title.trim();
    const text = form.body.trim();
    if (!title) {
      window.alert('先给这一条起个名字 —— 它会当文件名。');
      return;
    }
    if (!text) {
      window.alert('正文是空的，记下来点什么再存。');
      return;
    }
    await enqueue(fs, {
      cmd: 'add',
      panelId: panel.id,
      title,
      tags: form.tags,
      keywords: form.keywords,
      body: text,
      id: form.mode === 'edit' ? form.id : '',
    });
    setForm(null);
    if (form.mode === 'edit') setOpen(form.id);
  };

  const doImport = async () => {
    const path = imp.path.trim();
    if (!path) {
      window.alert('请输入工作区里的相对路径。');
      return;
    }
    await enqueue(fs, {
      cmd: 'import',
      panelId: panel.id,
      path,
      tags: imp.tags,
    });
    setImporting(false);
    setImp({ path: '', tags: 'text' });
  };

  const removeEntry = async (e: Entry) => {
    if (!window.confirm(`删掉「${e.title}」？文件会真的从这里消失。`)) return;
    await enqueue(fs, { cmd: 'remove', panelId: panel.id, id: e.id });
    if (open === e.id) setOpen('');
  };


  /** 表单里的标签建议：点一下就加进去 */
  const addTagToForm = (key: string) => {
    setForm((f) => {
      if (!f) return f;
      const list = f.tags.split(/[，,、]+/).map((x) => x.trim()).filter(Boolean);
      if (list.some((x) => x.toLowerCase() === key.toLowerCase())) return f;
      return { ...f, tags: [...list, key].join(', ') };
    });
  };

  return (
    <div className="kb-panel">
      {/* ── 头：条数 + 动作 ───────────────────────────────────────── */ }
      <div className="kb-head">
        <span className="kb-title">知识库</span>
        <span className="kb-count">
          {entries.length} 条 / {tags.length} 个分类
        </span>
        <span className={`kb-msg${idx?.last?.text && !idx.last.ok ? ' is-bad' : ''}`} title={idx?.last?.text || ''}>
          {idx?.last?.text ? `${idx.last.ok ? '' : '⚠ '}${idx.last.text}` : ''}
        </span>
        <span className="kb-gap" />
        <button type="button" className="kb-btn" onClick={() => void enqueue(fs, { cmd: 'rescan', panelId: panel.id })}>
          重新扫
        </button>
        <button type="button" className="kb-btn" onClick={() => { setForm(null); setImporting(true); }}>
          导入
        </button>
        <button type="button" className="kb-btn kb-btn-primary" onClick={() => startNew()}>
          记一条
        </button>
      </div>

      {/* ── 分类栏：就那 9 个，可多选（选两个 = 这两类都要）────────── */ }
      <div className="kb-zones">
        <div className="kb-seg">
          <button
            type="button"
            className={`kb-zone${!picked.length ? ' is-on' : ''}`}
            onClick={() => setPicked([])}
          >
            全部 <em>{counts.all || 0}</em>
          </button>
          {tags.map((z) => (
            <button
              key={z.key}
              type="button"
              className={`kb-zone${picked.includes(z.key) ? ' is-on' : ''}`}
              onClick={() => toggleTag(z.key)}
              onDoubleClick={() => startNew([z.key])}
              title={
                (z.hint ? `${z.key} —— ${z.hint}\n` : `${z.key}\n`)
                + '点一下选中（可以多选），双击直接往这一类记一条'
              }
            >
              <i className="kb-zone-dot" style={{ background: tagColor(z.key) }} />
              {z.label} <em>{counts[z.key] || 0}</em>
            </button>
          ))}
          <button
            type="button"
            className="kb-zone kb-zone-add"
            onClick={addCategory}
            title="新增一个分类：现有几类概括不了新的方向时才加（例：开始做音乐 → 加「音频处理」）"
          >
            ＋分类
          </button>
        </div>
        <span className="kb-gap" />
        <input
          className="kb-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜标题 / 摘要 / 分类 / 关键词…"
        />
      </div>


      <div className="kb-split">
        {/* ── 左：条目清单 ─────────────────────────────────────── */ }
        <div className="kb-list">
          {form && (
            <div className="kb-item is-form">
              <span className="kb-item-zone">{form.mode === 'new' ? '新建' : '编辑'}</span>
              <span className="kb-item-title">{form.title || '（还没写名字）'}</span>
            </div>
          )}
          {!shown.length ? (
            <div className="kb-empty">
              {q.trim()
                ? `没有匹配「${q.trim()}」的条目。`
                : picked.length
                  ? '这些分类下还没有条目。双击分类直接记一条。'
                  : '还一条都没有。点右上角「记一条」。'}
            </div>
          ) : (
            shown.map((e) => (
              <div
                key={`${e.dir}/${e.id}`}
                className={`kb-item${e.id === open ? ' is-on' : ''}`}
                onClick={() => pick(e)}
                title={relOf(e)}
              >
                <span className="kb-item-title">{e.title}</span>
                {e.brief ? <span className="kb-item-brief">{e.brief}</span> : null}
                <span className="kb-item-meta">
                  {clock(e.at)}
                  {picked.length > 1 && hitOf(e) ? ` · 命中 ${hitOf(e)} 类` : ''}
                  {(e.tags || []).length ? ` · ${(e.tags || []).slice(0, 3).map((x) => labelOf(tags, x)).join('、')}` : ''}
                </span>
              </div>
            ))
          )}
        </div>

        {/* ── 右：正文 / 表单 ──────────────────────────────────── */ }
        <div className="kb-body">
          {form ? (
            <div className="kb-form">
              <div className="kb-form-row">
                <label className="kb-lab">名字</label>
                <input
                  className="kb-input kb-grow"
                  value={form.title}
                  onChange={(e) => setForm((f) => (f ? { ...f, title: e.target.value } : f))}
                  placeholder="一句话说清这条是什么（它当文件名）"
                />
              </div>
              <div className="kb-form-row">
                <label className="kb-lab">分类</label>
                <input
                  className="kb-input kb-grow"
                  value={form.tags}
                  onChange={(e) => setForm((f) => (f ? { ...f, tags: e.target.value } : f))}
                  placeholder="下面九个里挑，逗号分隔，可以多个"
                />
                <label className="kb-lab">关键词</label>
                <input
                  className="kb-input kb-grow"
                  value={form.keywords}
                  onChange={(e) => setForm((f) => (f ? { ...f, keywords: e.target.value } : f))}
                  placeholder="检索用：模型名、报错串、端口号…"
                />
              </div>
              <div className="kb-form-row kb-form-tags">
                {tags.map((z) => (
                  <button
                    key={z.key}
                    type="button"
                    className={`kb-chip${(form.tags || '').toLowerCase().includes(z.key.toLowerCase()) ? ' is-on' : ''}`}
                    onClick={() => addTagToForm(z.key)}
                    title={z.hint || z.key}
                  >
                    {z.label}
                  </button>
                ))}
              </div>
              <textarea
                className="kb-textarea"
                value={form.body}
                onChange={(e) => setForm((f) => (f ? { ...f, body: e.target.value } : f))}
                placeholder="正文（md）。排障类的照这个印子写：现象 → 怎么查 → 根因 → 对策"
              />
              <div className="kb-form-row">
                <button
                  type="button"
                  className="kb-btn"
                  onClick={() => setForm((f) => (f ? { ...f, body: f.body.trim() ? f.body : TRIAL_SKELETON } : f))}
                  title="填一个排障骨架（现象 / 怎么查 / 根因 / 对策）"
                >
                  排障骨架
                </button>
                <span className="kb-form-note">
                  {form.mode === 'edit' ? '原地整篇更新这一条（文件就是它）。' : '存成一个 md：'}
                  {form.mode === 'new' ? <> <code>{DIR}/notes/</code></> : null}
                </span>
                <span className="kb-gap" />
                <button type="button" className="kb-btn" onClick={() => setForm(null)}>取消</button>
                <button type="button" className="kb-btn kb-btn-primary" onClick={() => void submit()}>
                  {form.mode === 'edit' ? '保存' : '存进知识库'}
                </button>
              </div>
            </div>
          ) : importing ? (
            <div className="kb-form">
              <div className="kb-form-row">
                <label className="kb-lab">文件</label>
                <input
                  className="kb-input kb-grow"
                  value={imp.path}
                  onChange={(e) => setImp((v) => ({ ...v, path: e.target.value }))}
                  placeholder="例如 docs/reference.md"
                />
              </div>
              <div className="kb-form-row">
                <label className="kb-lab">标签</label>
                <input
                  className="kb-input kb-grow"
                  value={imp.tags}
                  onChange={(e) => setImp((v) => ({ ...v, tags: e.target.value }))}
                  placeholder="逗号分隔，默认 text"
                />
              </div>
              <div className="kb-form-row">
                <span className="kb-gap" />
                <button type="button" className="kb-btn" onClick={() => setImporting(false)}>取消</button>
                <button type="button" className="kb-btn kb-btn-primary" onClick={() => void doImport()}>
                  导进知识库
                </button>
              </div>
            </div>
          ) : cur ? (
            <div className="kb-page">
              <div className="kb-detail-head">
                <div className="kb-detail-title">{cur.title}</div>
                <div className="kb-detail-meta">
                  {(cur.tags || []).map((tg) => (
                    <span
                      key={tg}
                      className="kb-tag-zone"
                      style={{ background: tagColor(tg) }}
                      onClick={() => toggleTag(tg)}
                      title="点一下按这个分类筛"
                    >
                      {labelOf(tags, tg)}
                    </span>
                  ))}
                  {(cur.keywords || []).length ? (
                    <span className="kb-keywords" title="检索关键词（搜索能命中，不当分类）">
                      {(cur.keywords || []).map((k) => (
                        <span key={k} className="kb-tag-kw" onClick={() => setQ(k)}>{k}</span>
                      ))}
                    </span>
                  ) : null}
                  <span className="kb-detail-when">
                    {clock(cur.at)} · {Math.max(1, Math.round(cur.bytes / 1024))} KB
                    {progress.total > 0 ? ` · ${progress.total} 字` : ''}
                  </span>
                  <span className="kb-gap" />
                  <button type="button" className="kb-btn" onClick={() => startEdit(cur)}>编辑</button>
                  <button type="button" className="kb-btn kb-btn-danger" onClick={() => void removeEntry(cur)}>
                    删掉
                  </button>
                </div>
              </div>
              <div className="kb-detail-body">
                {body ? renderMd(body) : <span className="kb-loading">{loading ? '正在读…' : '（空）'}</span>}
                {loading && body ? <div className="kb-loading">正在读后面的部分…</div> : null}
                {!loading && progress.total > 0 && progress.got < progress.total ? (
                  <button
                    type="button"
                    className="kb-btn kb-btn-more"
                    onClick={() => cur && void loadBody(cur, progress.got)}
                  >
                    继续读（已读 {progress.got} / {progress.total} 字）
                  </button>
                ) : null}
              </div>
              <div className="kb-detail-foot">
                文件：<code>{relOf(cur)}</code>
              </div>
            </div>
          ) : (
            /* 没点开任何一条时：一屏**分类索引**，每一类一张卡片，直接能点进去记一条 */
            <div className="kb-index">
              <div className="kb-index-head">
                <div className="kb-index-title">知识库</div>
                <div className="kb-index-sub">
                  {entries.length ? `共 ${entries.length} 条 · ${tags.length} 个分类` : '一本还空着的知识库'}
                </div>
              </div>
              {!entries.length && (
                <div className="kb-blank-note">
                  写第一条：点右上角「记一条」，挑一个或多个标签。头疼很久最后解决的那种按
                  现象 → 怎么查 → 根因 → 对策 写，下次照这个印子就能少排一遍。
                </div>
              )}
              <div className="kb-cards">
                {tags.map((z) => {
                  const items = entries.filter((e) => (e.tags || []).some((x) => String(x).toLowerCase() === z.key.toLowerCase()));
                  return (
                    <div className={`kb-card${z.seed ? '' : ' is-extra'}`} key={z.key}>
                      <div className="kb-card-head">
                        <span className="kb-card-bar" style={{ background: tagColor(z.key) }} />
                        <span className="kb-card-name">{z.label}</span>
                        <span className="kb-card-count">{items.length}</span>
                        <button
                          type="button"
                          className="kb-card-add"
                          onClick={() => startNew([z.key])}
                          title={`往「${z.label}」记一条`}
                        >
                          ＋
                        </button>
                      </div>
                      {items.length ? (
                        items.slice(0, 6).map((e) => (
                          <div className="kb-card-row" key={e.id} onClick={() => pick(e)} title={e.title}>
                            <div className="kb-card-row-title">{e.title}</div>
                            {e.brief ? <div className="kb-card-row-brief">{e.brief}</div> : null}
                          </div>
                        ))
                      ) : (
                        <div className="kb-card-empty">{z.hint || '还空着'}</div>
                      )}
                      {items.length > 6 ? <div className="kb-card-more">…还有 {items.length - 6} 条</div> : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
