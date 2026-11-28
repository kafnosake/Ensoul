import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * Git 面板 —— 一块哑显示器 + 一个按钮。
 *
 * 它自己**不跑 git**：跑 git 的是插件（主进程，见 plugins/git/index.js），
 * 那份结果写在 `.ensoul/state/git.json`，这里每 1.2 秒读一次。
 * 为什么不让脸直接跑命令：脸只有读/写工作区文件这四样能力，跑不了进程 ——
 * 也不该跑：面板切到别的标签页会被卸载，谁在盯着 git 就成了运气问题。
 *
 * 那一个按钮（把建议补进 .gitignore）走的是**命令文件**：
 * `.ensoul/state/git.cmd.json` 里排一条 { seq, panelId, cmd, entries }，
 * 插件下一跳读到就执行。seq 单调递增，同一个文件被重复读到不会执行两遍。
 *
 * 状态是**工作区级**的（分支、改动、未跟踪文件对每块面板都是同一份事实），
 * 所以这里没有"这是谁的"那一层 —— 命令里带 panelId 只是为了记下是谁点的。
 */

interface Row {
  path: string;
  mark?: string;
  code?: string;
  rule?: string;
  note?: string;
  covered?: boolean;
}

interface Snapshot {
  ok: boolean;
  reason?: string;
  at?: number;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  staged?: Row[];
  changed?: Row[];
  added?: string[];
  ignore?: Row[];
  suggestions?: string[];
  truncated?: number;
}

const STATE = '.ensoul/state/git.json';
const CMD = '.ensoul/state/git.cmd.json';

const rows = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
const names = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);

function parse(text: string): Snapshot | null {
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object') return null;
    return {
      ok: !!j.ok,
      reason: String(j.reason || ''),
      at: Number(j.at) || 0,
      branch: String(j.branch || ''),
      upstream: String(j.upstream || ''),
      ahead: Number(j.ahead) || 0,
      behind: Number(j.behind) || 0,
      staged: rows(j.staged),
      changed: rows(j.changed),
      added: names(j.added),
      ignore: rows(j.ignore),
      suggestions: names(j.suggestions),
      truncated: Number(j.truncated) || 0,
    };
  } catch {
    return null;
  }
}

function ago(ms: number): string {
  const d = Math.max(0, Date.now() - (Number(ms) || 0));
  if (d < 5000) return t('刚刚');
  if (d < 60_000) return t('{n} 秒前', { n: Math.round(d / 1000) });
  if (d < 3_600_000) return t('{n} 分钟前', { n: Math.round(d / 60_000) });
  return t('{n} 小时前', { n: Math.round(d / 3_600_000) });
}

/**
 * 命令排成一条队列往后发 —— 两次点击挨得再近也不会丢掉前一条。
 * 这个 Promise 链是模块级的（不是每挂载一次一条）：面板卸载重挂也不该乱序。
 */
let chain: Promise<void> = Promise.resolve();

function enqueue(fs: PanelFaceProps['fs'], payload: Record<string, unknown>) {
  const run = async () => {
    let cmds: unknown[] = [];
    try {
      const j = JSON.parse(await fs.read(CMD));
      if (Array.isArray(j?.cmds)) cmds = j.cmds;
    } catch {
      cmds = []; // 还没发过命令，或者正读到一半
    }
    cmds.push(payload);
    await fs.write(CMD, JSON.stringify({ cmds: cmds.slice(-20) }));
  };
  // 一步失败不能把后面排队的都卡死
  chain = chain.then(run).catch(() => {});
  return chain;
}

export default function GitPanel({ panel, fs }: PanelFaceProps) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [sent, setSent] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const text = await fs.read(STATE);
      if (!alive) return;
      const s = parse(text);
      setSnap(s);
    };
    void tick();
    const timer = setInterval(() => void tick(), 1200);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.id]);

  const patch = useCallback(
    (entries: string[]) => {
      seq.current += 1;
      void enqueue(fs, { seq: Date.now() * 1000 + (seq.current % 1000), panelId: panel.id, cmd: 'ignore', entries });
      setSent((n) => n + 1);
    },
    [fs, panel.id],
  );

  if (!snap) {
    return (
      <div className="body-blank">
        <div className="blank-title">{panel.title || 'Git'}</div>
        <div className="blank-note">
          {t('还没有 git 状态。装了 git 插件的话，它每隔几秒看一次工作区，这里就会显示分支和改动。')}
        </div>
      </div>
    );
  }

  if (!snap.ok) {
    return (
      <div className="body-blank">
        <div className="blank-title">{panel.title || 'Git'}</div>
        <div className="blank-note">{snap.reason || t('看不出 git 状态。')}</div>
      </div>
    );
  }

  const staged = snap.staged ?? [];
  const changed = snap.changed ?? [];
  const added = snap.added ?? [];
  const ignore = snap.ignore ?? [];
  const sugg = (snap.suggestions ?? []).filter(Boolean);
  const miss = ignore.filter((i) => !i.covered).length;
  const clean = !staged.length && !changed.length && !added.length && !ignore.length;

  return (
    <div className="git-panel">
      <div className="git-head">
        <span className="git-branch" title={snap.upstream ? `跟踪 ${snap.upstream}` : t('还没有上游分支')}>
          {snap.branch || t('游离 HEAD')}
        </span>
        {!!snap.ahead && <span className="git-track">↑{snap.ahead}</span>}
        {!!snap.behind && <span className="git-track">↓{snap.behind}</span>}
        <span className="git-when">{snap.at ? ago(snap.at) : ''}</span>
      </div>

      {clean && <div className="git-clean">{t('工作区干净：没有未提交的改动。')}</div>}

      {!!added.length && (
        <section className="git-sec is-add">
          <h4>
            新建 · 该上传 <b>{added.length}</b>
            <span className="git-hint">{t('没被 .gitignore 盖住，也不是产物 —— 该进仓库')}</span>
          </h4>
          <ul>
            {added.map((p) => (
              <li key={p}>
                <span className="git-mark">+</span>
                <span className="git-path">{p}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!!ignore.length && (
        <section className="git-sec is-ignore">
          <h4>
            临时 · 该忽略 <b>{ignore.length}</b>
            <span className="git-hint">{miss ? `${miss} 个还没被 .gitignore 盖住` : t('都已被 .gitignore 盖住')}</span>
          </h4>
          <ul>
            {ignore.map((it) => (
              <li key={it.path}>
                <span className="git-mark">·</span>
                <span className="git-path">{it.path}</span>
                <span className="git-why" title={it.note || ''}>
                  {it.rule}
                  {it.covered ? '' : t(' · 未盖住')}
                </span>
              </li>
            ))}
          </ul>
          {!!sugg.length && (
            <div className="git-act">
              <button type="button" className="git-btn" onClick={() => patch(sugg)}>
                {t('把建议补进 .gitignore')}
              </button>
              <span className="git-hint">{sugg.join(' ')}</span>
              {sent > 0 && <span className="git-hint">{t('已交给插件…')}</span>}
            </div>
          )}
        </section>
      )}

      {!!staged.length && (
        <section className="git-sec">
          <h4>
            已暂存 <b>{staged.length}</b>
          </h4>
          <ul>
            {staged.map((r) => (
              <li key={`s${r.path}`}>
                <span className="git-mark">{r.mark}</span>
                <span className="git-path">{r.path}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!!changed.length && (
        <section className="git-sec">
          <h4>
            工作区改动 <b>{changed.length}</b>
            <span className="git-hint">{t('还没暂存')}</span>
          </h4>
          <ul>
            {changed.map((r) => (
              <li key={`c${r.path}`}>
                <span className="git-mark">{r.mark}</span>
                <span className="git-path">{r.path}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!!snap.truncated && <div className="git-hint git-more">{t('还有')}{snap.truncated} 条没列出来</div>}
      <div className="git-foot">{t('只读：插件不 commit、不 push，也不改 .gitignore（除非你点上面那个按钮）')}</div>
    </div>
  );
}
