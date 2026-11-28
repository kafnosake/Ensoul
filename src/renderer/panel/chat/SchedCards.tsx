import React, { useEffect, useState } from 'react';
import { t } from '../../core/i18n';
import { readSchedLive, sendSchedCmd, schedCountdown, schedWhat, schedWhen, type SchedHook, type SchedItem } from './useSched';
import {
  copyHook,
  getSchedField,
  mergeSchedUpdate,
  planSchedSave,
  resolveSchedConflict,
  schedVersion,
  snapOf,
  unionSchedPaths,
  type SchedPath,
  type SchedSnap,
} from './schedMerge';

/**
 * 定时任务卡片 —— 挂在**会话历史的下方**、消息列左边那道留白里。
 *
 * ── 只属于这个会话 ────────────────────────────────────────────────────
 * 白板状态全局共享。定时任务按创建时的 `panelId` 归属，各面板只显示自己的任务。
 *
 * ── 长什么样 ──────────────────────────────────────────────────────────
 * 圆角卡片依次显示任务正文、触发规则与动作，
 * 第三行是还剩多久（到点前才算，手动 / 启动时那种没有倒计时就不写）。
 * 一眼要能读出三件事：**这条任务是什么、什么时候动、还剩多久**。
 *
 * ── 卡片上的编辑和删除操作 ────────────────────────────────────────────
 * 鼠标压上去，右上角浮出两颗小按钮：✎ 改、✕ 删。
 *   · **✎ 改**：在卡片内修改任务描述、触发规则和命令。`sendSchedCmd('save')`
 *     由插件负责落盘，触发规则改变时才重新计算下次运行时间。
 *   · **✕ 删**：两下点实（第一下变成「确定删？」），删掉走 `sendSchedCmd('delete')`，
 *     跟白板上按 ✕ 是同一条命令，墓碑照样留。
 *
 * 数据由 HistRail 通过 useSched 一次取好传进来 —— 这一块只管画和发命令，不碰文件。
 */

/** 秒 → 还有多久（一句话）。为了让"还剩 3 分"沉下去、慢慢变，每 10 秒更一次就够 */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** 改的时候那几种触发方式，跟白板上那张卡是同一套说法（别让两处各说各的） */
const WHEN_OPTS: { v: string; label: string }[] = [
  { v: 'every', label: t('每隔一段时间') },
  { v: 'at', label: t('每天几点') },
  { v: 'days', label: t('每周几天') },
  { v: 'idle', label: t('空闲下来') },
  { v: 'startup', label: t('软件启动时') },
  { v: 'manual', label: t('等信号 / 手动') },
];

const DO_OPTS: { v: string; label: string }[] = [
  { v: 'note', label: t('记一笔到对话里') },
  { v: 'cmd', label: t('跑命令') },
  { v: 'panel', label: t('交给面板') },
  { v: 'new', label: t('开新面板') },
  { v: 'signal', label: t('发信号给下游') },
];

const WEEK = () => [t('日'), t('一'), t('二'), t('三'), t('四'), t('五'), t('六')];

/** 出发点那份 hook 拷一份能改的（编辑全程只动这份草稿，保存前不碰真的） */
function draftOf(h: SchedHook): SchedHook {
  return copyHook(h);
}

/**
 * 编辑态的那一份账（收在一个对象里，为的是「白板从外面撞进来」那一下能**一次算完** ——
 * 拆成几个 state 分几次 set，中间那一帧会闪出半份草稿：草稿还是旧的、原话已经是新的）。
 *
 * `base` 是开始编辑那一刻白板上的样子，三方合并拿它当底；每次合并完它推进到最新那一版，
 * 所以下一个外部更新仍能判出「谁改了什么」，不会越合越乱。
 */
interface EditState {
  draft: SchedHook;
  text: string;
  base: SchedSnap;
  /** 两边都改了、值还不一样：等用户选，不自动覆盖 */
  conflicts: SchedPath[];
  /** 白板改过、已经自动并进来的字段（卡上标一句「哪项已变」） */
  followed: SchedPath[];
}

/** 字段在卡上叫什么 —— 说「哪项已变」得是人话，不能甩路径 */
function pathLabel(p: SchedPath): string {
  switch (p) {
    case 'text':
      return t('原话');
    case 'when.type':
      return t('什么时候');
    case 'when.at':
      return t('几点');
    case 'when.every':
      return t('间隔');
    case 'when.idle':
      return t('空闲时长');
    case 'when.days':
      return t('每周哪几天');
    case 'do.type':
      return t('做什么');
    default:
      return t('命令');
  }
}

/** 某个字段的值写成一句短话（冲突那几行要让人一眼看出差在哪） */
function showField(s: SchedSnap, p: SchedPath): string {
  const v = getSchedField(s, p);
  if (p === 'when.days') {
    const arr = Array.isArray(v) ? v : [];
    return arr.length ? arr.map((i) => WEEK()[i] || '').join('') : '—';
  }
  if (Array.isArray(v)) return v.length ? v.join(' ; ') : '—';
  const str = String(v == null ? '' : v).trim();
  return str || '—';
}

function Card({ it, now, width }: { it: SchedItem; now: number; width: number }) {
  /**
   * 正在改这张卡（null = 没在改）。
   * 草稿、原话、原始版本、冲突、已跟进的字段收在同一个小对象里 —— 见上面 EditState。
   */
  const [cur, setCur] = useState<EditState | null>(null);
  /** 删除确认：第一下点变「确定删」，第二下才真删 */
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 一句说明（保存被冲突拦下、这一拍没读到白板最新版）—— 不许静默 */
  const [warn, setWarn] = useState('');

  /*
   * 白板从外面改了这条 → **不再 setDraft(null)**（那是从前把用户草稿撞掉的真源）。
   *
   * 在编辑态就做三方合并：
   *   · 白板改、自己没改的那几项 → 直接跟进来，并在卡上标出「哪项已变」；
   *   · 自己改、白板没改的 → 一个字都不动（这份草稿就是要救的东西）；
   *   · 两边都改了同一项、值还不一样 → 不进 draft，进 conflicts，等用户选「保留草稿 / 接受新版」。
   *
   * 不在编辑态时这里什么都不用做：平常态直接读 props 画，外部更新照样跟得上（不固定成旧值）。
   * 也不再因为"这条变了"就把删除确认退回去 —— 那是两件不相干的事。
   */
  useEffect(() => {
    setCur((c) => {
      if (!c) return c;
      const live = snapOf(it.text, it.hook);
      if (schedVersion(live) === schedVersion(c.base)) return c;
      const r = mergeSchedUpdate(c.base, { text: c.text, hook: c.draft }, live);
      return {
        draft: r.draft,
        text: r.text,
        base: r.base,
        conflicts: unionSchedPaths(c.conflicts, r.conflicts),
        followed: unionSchedPaths(c.followed, r.followed),
      };
    });
  }, [it.id, it.text, JSON.stringify(it.hook)]);

  // 编辑态下面直接用 cur（非空），平常态用 props —— 两个分支不再共用一份 state。
  const when = schedWhen(it.hook);
  const what = schedWhat(it.hook);
  const left = schedCountdown(it, now);
  /** 一句人话优先；用户那句为空就退回逻辑摘要（AI 编译时给的 note） */
  const title = it.text.trim() || it.hook.note || t('定时任务');

  const begin = () => {
    // 记下**开始编辑那一刻白板的那一版**（三方合并的底），之后全靠它判「谁改了什么」
    setCur({ draft: draftOf(it.hook), text: it.text, base: snapOf(it.text, it.hook), conflicts: [], followed: [] });
    setSure(false);
    setWarn('');
  };

  const commit = async () => {
    if (!cur || busy) return;
    setBusy(true);
    setWarn('');
    /*
     * 保存前**先对一次版本**：这份草稿是基于 `base` 那一版合并出来的。白板要是又往前走了
     * 一步，直接拿整份 hook 去写就是把中间那一版**静默盖掉**。
     *
     * 判据是现读一次文件（同步真值），不信 props 那一拍 —— props 最老能差 1.5 秒。
     * 读不到**不当成「没更新」**（三态）：退回上一次读到的 props 那版照样比一次，只是多说一句。
     */
    const liveNow = await readSchedLive(it.id).catch(() => null);
    const plan = planSchedSave(
      cur,
      liveNow ? snapOf(liveNow.text, liveNow.hook) : null,
      snapOf(it.text, it.hook),
    );
    if (!plan.send) {
      // 版本已前进、且撞在同一项上 → **不发命令**，把合并结果摆回卡上让用户先选
      setCur(plan.book);
      setBusy(false);
      setWarn(plan.blind
        ? t('这一拍没读到白板最新版：按上次读到的那版合并，冲突先选掉再保存')
        : t('白板刚又改过：先把下面这几项选掉再保存'));
      return;
    }
    await sendSchedCmd('save', it.id, { text: plan.text.trim(), hook: plan.draft });
    setBusy(false);
    setCur(null);
  };

  const remove = async () => {
    if (busy) return;
    if (!sure) {
      setSure(true);
      // 3 秒没点第二下就退回去，别让一颗红的按钮一直挂着
      setTimeout(() => setSure(false), 3000);
      return;
    }
    setBusy(true);
    await sendSchedCmd('delete', it.id);
    setBusy(false);
  };

  /** 按 path 往草稿里写一个值（只拷改动那条路，别的原样） */
  const setIn = (path: 'when.type' | 'when.at' | 'when.every' | 'when.idle' | 'do.type' | 'do.cmds', v: any) => {
    setCur((c) => {
      if (!c) return c;
      const next = draftOf(c.draft) as any;
      if (path === 'when.type') {
        next.when.type = v;
        // 换成"每天几点"而时刻还空着 → 给个 09:00，否则一保存就是个空时刻
        if (v === 'at' && !next.when.at) next.when.at = '09:00';
      } else if (path === 'when.at') next.when.at = v;
      else if (path === 'when.every') next.when.every = Math.max(1, Math.round(Number(v) || 3600));
      else if (path === 'when.idle') next.when.idle = Math.max(1, Math.round(Number(v) || 10));
      else if (path === 'do.type') {
        next.do.type = v;
        if (v === 'cmd' && !next.do.cmds.length) next.do.cmds = [''];
      } else if (path === 'do.cmds') next.do.cmds = String(v).split('\n').map((x) => x.trim()).filter(Boolean);
      // 用户自己动了这一项 → 它不再是"白板改过、你不知道"的那一项，提示随之退场
      return { ...c, draft: next as SchedHook, followed: c.followed.filter((x) => x !== path) };
    });
  };

  const flipDay = (i: number) => {
    setCur((c) => {
      if (!c) return c;
      const next = draftOf(c.draft);
      const arr = next.when.days;
      next.when.days = arr.includes(i) ? arr.filter((x) => x !== i) : [...arr, i].sort();
      return { ...c, draft: next, followed: c.followed.filter((x) => x !== 'when.days') };
    });
  };

  /**
   * 冲突里点一下：
   *   · 「保留草稿」= 这一项一个字不动（保存时按草稿那份写出去）；
   *   · 「接受新版」= 这一项改成白板那一版的值（base 就是白板最新那一版）。
   * 两种都只动这一项，别的字段原样；选完就从 conflicts 里摘掉（摘完才能保存）。
   */
  const resolve = (p: SchedPath, choice: 'mine' | 'theirs') => {
    setCur((c) => {
      if (!c) return c;
      if (choice === 'theirs') {
        const r = resolveSchedConflict(c.draft, c.text, c.base, p, 'theirs');
        return { ...c, draft: r.draft, text: r.text, conflicts: c.conflicts.filter((x) => x !== p) };
      }
      return { ...c, conflicts: c.conflicts.filter((x) => x !== p) };
    });
    setWarn('');
  };

  // ── 编辑态 ───────────────────────────────────────────────────────────
  if (cur) {
    const w = cur.draft.when;
    const d = cur.draft.do;
    return (
      <div className="sched-card is-editing" style={{ maxWidth: width }}>
        <div className="sched-card-title">{t('改这条定时任务')}</div>

        {/* 白板那边刚改过的那几项：已经并进草稿了，但必须让用户知道 —— 不许悄悄换掉一部分 */}
        {cur.followed.length > 0 && (
          <div className="sched-merge">
            {t('白板那边刚改过：')}
            {cur.followed.map(pathLabel).join('、')}
            {t('（已并进草稿）')}
          </div>
        )}

        {/* 两边都改了同一项：不自动覆盖，逐项让用户选。没选掉之前保存会被拦下 */}
        {cur.conflicts.length > 0 && (
          <div className="sched-merge is-conflict">
            <div className="sched-merge-head">{t('这几项两边都改了 —— 选一个，不自动覆盖')}</div>
            {cur.conflicts.map((p) => (
              <div className="sched-merge-row" key={p}>
                <span className="sched-merge-which">{pathLabel(p)}</span>
                <span className="sched-merge-vals">
                  {t('草稿 ')}{showField({ text: cur.text, hook: cur.draft }, p)}
                  {' / '}
                  {t('新版 ')}{showField(cur.base, p)}
                </span>
                <button className="sched-btn is-mini" onClick={() => resolve(p, 'mine')}>{t('保留草稿')}</button>
                <button className="sched-btn is-mini" onClick={() => resolve(p, 'theirs')}>{t('接受新版')}</button>
              </div>
            ))}
          </div>
        )}

        {warn && <div className="sched-merge is-warn">{warn}</div>}

        <label className="sched-edit-row">
          <span>{t('干什么')}</span>
          <input
            className="sched-edit-in"
            value={cur.text}
            placeholder={t('一句人话，说清这条任务要干什么')}
            onChange={(e) => setCur((c) => (c ? { ...c, text: e.target.value, followed: c.followed.filter((x) => x !== 'text') } : c))}
          />
        </label>

        <label className="sched-edit-row">
          <span>{t('什么时候')}</span>
          <select className="sched-edit-in" value={w.type} onChange={(e) => setIn('when.type', e.target.value)}>
            {WHEN_OPTS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
            {!WHEN_OPTS.some((o) => o.v === w.type) ? <option value={w.type}>{w.type}</option> : null}
          </select>
        </label>

        {(w.type === 'at' || w.type === 'days') && (
          <label className="sched-edit-row">
            <span>{w.type === 'days' ? t('在') : t('几点')}</span>
            <input
              className="sched-edit-in"
              type="time"
              value={w.at || '09:00'}
              onChange={(e) => setIn('when.at', e.target.value)}
            />
          </label>
        )}

        {w.type === 'days' && (
          <div className="sched-edit-row">
            <span>{t('每周')}</span>
            <div className="sched-edit-days">
              {WEEK().map((label, i) => (
                <button
                  key={label}
                  className={'sched-day' + (w.days.includes(i) ? ' on' : '')}
                  onClick={() => flipDay(i)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        {w.type === 'every' && (
          <label className="sched-edit-row">
            <span>{t('每隔')}</span>
            <span className="sched-edit-grow">
              <input
                className="sched-edit-in"
                type="number"
                min={1}
                value={Math.max(1, Math.round(w.every / 60))}
                onChange={(e) => setIn('when.every', Number(e.target.value) * 60)}
              />
              <em>{t('分')}</em>
            </span>
          </label>
        )}

        {w.type === 'idle' && (
          <label className="sched-edit-row">
            <span>{t('空闲满')}</span>
            <span className="sched-edit-grow">
              <input
                className="sched-edit-in"
                type="number"
                min={1}
                max={1440}
                value={w.idle}
                onChange={(e) => setIn('when.idle', e.target.value)}
              />
              <em>{t('分')}</em>
            </span>
          </label>
        )}

        <label className="sched-edit-row">
          <span>{t('做什么')}</span>
          <select className="sched-edit-in" value={d.type} onChange={(e) => setIn('do.type', e.target.value)}>
            {DO_OPTS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
            {!DO_OPTS.some((o) => o.v === d.type) ? <option value={d.type}>{d.type}</option> : null}
          </select>
        </label>

        {d.type === 'cmd' && (
          <label className="sched-edit-row is-col">
            <span>{t('命令')}</span>
            <textarea
              className="sched-edit-in sched-edit-area"
              rows={2}
              value={d.cmds.join('\n')}
              placeholder={t('每行一条')}
              onChange={(e) => setIn('do.cmds', e.target.value)}
            />
          </label>
        )}

        <div className="sched-edit-actions">
          <button
            className="sched-btn is-primary"
            disabled={busy || cur.conflicts.length > 0}
            title={cur.conflicts.length ? t('先把上面那几项冲突选掉') : undefined}
            onClick={() => void commit()}
          >
            {busy ? t('保存中…') : t('保存')}
          </button>
          <button className="sched-btn" disabled={busy} onClick={() => { setCur(null); setWarn(''); }}>
            {t('取消')}
          </button>
        </div>
      </div>
    );
  }

  // ── 平常态 ───────────────────────────────────────────────────────────
  return (
    <div className="sched-card" style={{ maxWidth: width }} title={`${title}\n${when} → ${what}${left ? `\n${left}` : ''}`}>
      {/* 改 / 删：常驻在标题右边（不再等悬停 —— 藏起来的入口等于没有入口）。
          标题自己让出这一点宽度，按钮就不会盖住字。 */}
      <div className="sched-card-head">
        <div className="sched-card-title">{title}</div>
        <div className="sched-card-acts">
          <button className="sched-act" title={t('改这条')} onClick={(e) => { e.stopPropagation(); begin(); }}>
            ✎
          </button>
          <button
            className={'sched-act' + (sure ? ' is-sure' : '')}
            title={sure ? t('再点一下真删掉') : t('删掉这条')}
            disabled={busy}
            onClick={(e) => { e.stopPropagation(); void remove(); }}
          >
            {sure ? t('删？') : '✕'}
          </button>
        </div>
      </div>

      <div className="sched-card-line">
        <span className="sched-card-when">{when}</span>
        <span className="sched-card-arrow">→</span>
        <span className="sched-card-what">{what}</span>
      </div>
      {(left || it.runs > 0) && (
        <div className="sched-card-foot">
          {left && <span className="sched-card-left">{left}</span>}
          {it.runs > 0 && <span className="sched-card-runs">{t('已跑 {n} 次', { n: it.runs })}</span>}
        </div>
      )}
    </div>
  );
}

export function SchedCards({ items, width }: { items: SchedItem[]; width: number }) {
  const now = useTicker(items.some((it) => it.armed > 0));
  if (!items.length) return null;
  return (
    <div className="sched-cards">
      <div className="sched-cards-head">
        {t('定时任务')}
        <span className="sched-cards-n">{items.length}</span>
      </div>
      {items.map((it) => (
        <Card key={it.id} it={it} now={now} width={width} />
      ))}
    </div>
  );
}

/** 给别处用的判断：这块面板有没有活着的定时任务（侧栏拿它决定要不要打底） */
export function hasSched(items: SchedItem[]): boolean {
  return items.length > 0;
}

export default SchedCards;
