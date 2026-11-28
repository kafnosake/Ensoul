import React, { useEffect, useMemo, useState } from 'react';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * 归档路由台 —— 这块脸只是**档案柜的看板**，一个字的判断都不做。
 *
 * 判断（找谁、凭什么、要不要发）全在主进程（`plugins/route/index.js`），
 * 这里只做两件事：
 *
 *   读 `.ensoul/state/route/view.json`   —— 插件算好的瘦身索引（哑的显示器）
 *   写 `.ensoul/state/route.cmd.json`    —— 点一下塞一条命令（遥控器）
 *
 * 为什么 view.json 是**瘦身版**：界面读文件走 `fs:read`，它有 300 KB 硬上限
 * （超了只回一句占位文字，JSON.parse 当场失败 —— 看着就像插件没在跑）。
 * 完整索引（含首末句原文）留在 index.json 给插件自己读，给界面的是
 * 一份只有标题 / 时间 / 工具名 / 计数的账，十几 KB。
 *
 * 三条按钮，别的都不做：
 *   重建索引   —— 档案柜新关了几块面板之后刷新一次
 *   忘掉一条   —— 从这份账里划掉一段（归档文件本身一个字节不动）
 *   接着干     —— 复制一份接续面板，带一句"要办什么"过去
 *
 * 接着干为什么也在这儿：`route_go` 那个工具只给接线员的**工作面**用，
 * 而这块看板本来就只给接线员（工具 scope = ['route']）。手动点一下比让模型
 * 转录一遍更省，也不会把"发没发"记到别人头上。
 */

interface ViewItem {
  id: string;
  title: string;
  panel: string;
  group: string;
  human: number;
  tools: string[];
  at: number;
}

interface ViewGroup {
  key: string;
  count: number;
}

interface View {
  at: number;
  closed: number;
  skipped: number;
  total: number;
  groups: ViewGroup[];
  items: ViewItem[];
}

const VIEW = '.ensoul/state/route/view.json';
const CMD = '.ensoul/state/route.cmd.json';
const TICK_MS = 1600;

/** 命令队列：认 seq（重放不会执行第二遍），每条带 panelId（认是谁点的） */
let seq = 0;

function when(ms: number): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleDateString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

/** 活儿名的中文名（跟插件那边的 GROUP_RULES 一一对应；认不出来就原样显示） */
const GROUP_NAME: Record<string, string> = {
  comfyui: '出图 / 工作流',
  plugin: '插件',
  panel: '面板 / 组件',
  model: '模型 / 上下文',
  image: '图片资产',
  git: 'git / 发布',
  dispatch: '派单 / 编制',
  other: '未归类',
};

export default function RouteBoard(props: PanelFaceProps) {
  const { panel, fs } = props;
  const [view, setView] = useState<View | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [group, setGroup] = useState('');
  const [pick, setPick] = useState('');
  const [ask, setAsk] = useState('');
  const [note, setNote] = useState('');

  /** 每 1.6 秒当一只笨眼睛 —— 内容没变就不 setState（省一次重渲染） */
  useEffect(() => {
    let alive = true;
    let last = '';
    const tick = async () => {
      try {
        const text = await fs.read(VIEW);
        if (!alive) return;
        if (text === last) return;
        last = text;
        const j = JSON.parse(text) as View;
        setView(j && typeof j === 'object' ? j : null);
        setErr('');
      } catch (e: any) {
        if (!alive) return;
        // 文件还没建出来（插件第一次跑之前）不是错误，安静等下一拍
        setErr(String(e?.message ?? e));
      }
    };
    void tick();
    const h = window.setInterval(tick, TICK_MS);
    return () => {
      alive = false;
      window.clearInterval(h);
    };
  }, [fs]);

  const send = async (cmd: Record<string, unknown>) => {
    let cmds: unknown[] = [];
    try {
      const raw = await fs.read(CMD);
      const j = JSON.parse(raw);
      if (Array.isArray(j?.cmds)) cmds = j.cmds;
    } catch {
      cmds = []; // 没这个文件 / 正在写一半：从空开始，插件那边照旧读得到
    }
    seq += 1;
    cmds.push({ ...cmd, panelId: panel.id, seq, at: Date.now() });
    await fs.write(CMD, JSON.stringify({ cmds: cmds.slice(-40) }));
  };

  const items = useMemo(() => {
    const all = view?.items ?? [];
    const key = q.trim().toLowerCase();
    return all.filter((r) => {
      if (group && r.group !== group) return false;
      if (!key) return true;
      return `${r.title} ${r.panel} ${r.tools.join(' ')}`.toLowerCase().includes(key);
    });
  }, [view, q, group]);

  const total = view?.total ?? 0;
  const groups = view?.groups ?? [];

  return (
    <div className='route-board'>
      <div className='route-head'>
        <div className='route-stats'>
          <b>{t('归档')}</b> {view ? view.closed : '—'} {t('份')}
          <span className='route-dot'>·</span>
          <b>{t('可用')}</b> {total} {t('段')}
          <span className='route-dot'>·</span>
          <b>{t('跳过')}</b> {view ? view.skipped : '—'} {t('份空壳 / 非对话面板')}
          {view?.at ? <span className='route-at'>{t('上次编在 ')}{when(view.at)}</span> : null}
        </div>
        <div className='route-acts'>
          <input
            className='route-q'
            value={q}
            placeholder={t('按标题 / 工具名过滤（不花钱）')}
            onChange={(e) => setQ(e.target.value)}
          />
          <button
            onClick={() => {
              setNote(t('已重建索引，等下一拍刷新'));
              void send({ kind: 'rescan' });
            }}
          >
            {t('重建索引')}
          </button>
        </div>
      </div>

      {groups.length > 0 && (
        <div className='route-groups'>
          <button className={group ? 'chip' : 'chip on'} onClick={() => setGroup('')}>
            {t('全部')} {total}
          </button>
          {groups.map((g) => (
            <button
              key={g.key}
              className={group === g.key ? 'chip on' : 'chip'}
              onClick={() => setGroup(group === g.key ? '' : g.key)}
            >
              {GROUP_NAME[g.key] || g.key} {g.count}
            </button>
          ))}
        </div>
      )}

      {err && !view && <div className='route-blank'>{t('索引还没建出来（插件第一次跑之后会自动建一份）。')}</div>}

      <div className='route-list'>
        {items.map((r) => (
          <div key={r.id} className={pick === r.id ? 'route-row on' : 'route-row'}>
            <div className='route-main' onClick={() => setPick(pick === r.id ? '' : r.id)}>
              <div className='route-title'>{r.title || r.panel}</div>
              <div className='route-meta'>
                {when(r.at)} · {r.human} {t('句人话')}
                {r.panel && r.title && r.panel !== r.title ? ` · ${t('原面板：')}${r.panel}` : ''}
                {r.tools.length ? ` · ${r.tools.slice(0, 4).join(' ')}` : ''}
              </div>
            </div>
            <div className='route-btns'>
              <button
                onClick={() => {
                  setPick(r.id);
                  setAsk('');
                }}
              >
                {t('接着干')}
              </button>
              <button
                className='ghost'
                title={t('只从这份账里划掉，归档文件一个字节不动')}
                onClick={() => void send({ kind: 'forget', id: r.id })}
              >
                {t('忘掉')}
              </button>
            </div>
            {pick === r.id && (
              <div className='route-ask'>
                <input
                  value={ask}
                  placeholder={t('这次要办什么？（一句话，原话最好）')}
                  onChange={(e) => setAsk(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || !ask.trim()) return;
                    void send({ kind: 'go', id: r.id, question: ask.trim() });
                    setNote(t('已复制一份接续面板，去它的对话里看进度'));
                    setPick('');
                    setAsk('');
                  }}
                />
                <button
                  disabled={!ask.trim()}
                  onClick={() => {
                    if (!ask.trim()) return;
                    void send({ kind: 'go', id: r.id, question: ask.trim() });
                    setNote(t('已复制一份接续面板，去它的对话里看进度'));
                    setPick('');
                    setAsk('');
                  }}
                >
                  {t('发过去')}
                </button>
              </div>
            )}
          </div>
        ))}
        {view && !items.length && (
          <div className='route-blank'>
            {q || group ? t('没有符合这个过滤条件的旧会话。') : t('档案柜里还没有能接着聊的旧会话。')}
          </div>
        )}
      </div>

      {note && <div className='route-note'>{note}</div>}
    </div>
  );
}
