import { useEffect, useId, useRef, useState } from 'react';
import type { ChatStats, Panel } from '../../../shared/types';
import { api } from '../../core/api';
import { IconBranch, IconCheck, IconClock, IconCode, IconCopy, IconDatabase, IconThumbDown, IconThumbUp } from '../../ui/icons';
import { copyText } from '../../ui/clipboard';
import { fmtDur, fmtTime, fmtTokens } from './format';
import { openPath } from '../../ui/file-open';
import { openArtifactMenu } from '../../ui/artifact-menu';
import { sendHistCmd } from './useHist';
import { t } from '../../core/i18n';

/**
 * 同名文件显示**最短可区分的父路径**（`a/util.ts` / `b/util.ts`；还撞就再往上一层）。
 *
 * 为什么不用固定的 `名字`：本轮改了五处 `index.ts` 时，"能打开"和"知道打开的是哪一个"
 * 是两件事 —— 五个都写着 `index.ts` 的话，人只能挨个点开试。
 * 只有重名文件需要添加父路径，其余只显示文件名，保持页脚紧凑。
 */
function shortestLabels(files: string[]): string[] {
  const segs = files.map((f) => String(f ?? '').replace(/\\/g, '/').split('/').filter(Boolean));
  /** 取末尾 k 段（k 夹在 [1, 整条路径段数] 之间） */
  const tail = (s: string[], k: number) => s.slice(Math.max(0, s.length - Math.max(1, Math.min(k, s.length)))).join('/');
  return segs.map((s, i) => {
    const max = Math.max(1, s.length);
    let k = 1;
    while (k < max) {
      const cur = tail(s, k);
      if (!segs.some((o, j) => j !== i && tail(o, k) === cur)) break;
      k += 1;
    }
    return tail(s, k);
  });
}

/** 用户消息和两种助手脚注都按同一份剪贴板回执显示结果。 */
export function MessageCopyButton({ text, label, showLabel = false }: { text: string; label: string; showLabel?: boolean }) {
  const [feedback, setFeedback] = useState<{ text: string; state: 'done' | 'failed' } | null>(null);
  const copyState = feedback?.text === text ? feedback.state : 'idle';
  const copySeq = useRef(0);
  const resetTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => {
    copySeq.current += 1;
    clearTimeout(resetTimer.current);
  }, []);

  const onCopy = async () => {
    const seq = ++copySeq.current;
    clearTimeout(resetTimer.current);
    setFeedback(null);
    const ok = await copyText(text).catch(() => false);
    if (copySeq.current !== seq) return;
    setFeedback({ text, state: ok ? 'done' : 'failed' });
    if (ok) {
      resetTimer.current = setTimeout(() => {
        if (copySeq.current === seq) setFeedback(null);
      }, 1200);
    }
  };

  const result = copyState === 'failed' ? t('复制失败，可重试') : copyState === 'done' ? t('已复制') : '';
  const caption = result || label;
  return (
    <>
      <button
        className={`msg-act-icon${showLabel ? ' msg-copy-labeled' : ''}${copyState === 'done' ? ' is-copied' : ''}${copyState === 'failed' ? ' is-copy-failed' : ''}`}
        type="button"
        title={caption}
        aria-label={caption}
        onClick={() => void onCopy()}
      >
        {copyState === 'done' ? <IconCheck /> : <IconCopy />}
        {showLabel && <span aria-hidden="true">{caption}</span>}
      </button>
      <span className="msg-copy-live" role="status">{result}</span>
    </>
  );
}

/** 回复下面那一条：文件改动 / 复制 / 赞踩 / 用量 / 速度 / 用时 / 时间 */
export function MessageFooter({ panel, id, stats, content }: { panel: Panel; id: string; stats: ChatStats; content: string }) {
  const files = stats.files ?? [];
  const speed = stats.ms && stats.tokensOut ? stats.tokensOut / (stats.ms / 1000) : 0;
  const [branching, setBranching] = useState(false);
  const [branchError, setBranchError] = useState('');
  /*
   * 「+ N 个文件」这一枚：折叠态是一行文字按钮，展开后把余下那些文件列出来。
   * 只动这一处渲染 —— 采集（stats.files）和消息数据一个字节都不碰。
   */
  const HEAD = 4;
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement | null>(null);
  const moreListId = useId();
  const labels = shortestLabels(files);
  const rest = files.slice(HEAD);
  const restLabels = labels.slice(HEAD);

  const onToggleMore = () => {
    const next = !moreOpen;
    setMoreOpen(next);
    // 收起之后焦点要回到这枚按钮上；展开时点它本来就拿到了焦点，不用抢
    if (!next) requestAnimationFrame(() => moreBtn.current?.focus());
  };

  const onBranch = () => {
    if (branching) return;
    setBranching(true);
    setBranchError('');
    void sendHistCmd(panel.id, {
      kind: 'branch',
      msgId: id,
      switchToBranch: true,
    }).then(() => {
      setTimeout(() => setBranching(false), 800);
    }, error => {
      setBranchError(error instanceof Error ? error.message : String(error));
      setBranching(false);
    });
  };

  return (
    <div className="msg-foot">
      {files.length > 0 && (
        <div className="foot-files">
          <span className="foot-label">{t('本轮文件改动')}</span>
          {files.slice(0, HEAD).map((f, i) => (
            <button
              className="foot-file"
              key={f}
              title={`${f} · 点开在查看器里看 · 右键更多`}
              onClick={() => void openPath(f, panel.id)}
              onContextMenu={(e) => openArtifactMenu(e, f)}
            >
              <IconCode />
              {labels[i]}
            </button>
          ))}
          {rest.length > 0 && (
            <>
              {/*
               * 展开按钮：`aria-expanded` + `aria-controls` 让读屏知道它管的是哪一列。
               * 原生 <button>，Tab 到、回车/空格按得动；折回时焦点回到它自己（onToggleMore 里）。
               */}
              <button
                ref={moreBtn}
                className={`foot-more${moreOpen ? ' is-open' : ''}`}
                type="button"
                aria-expanded={moreOpen}
                aria-controls={moreListId}
                title={moreOpen ? t('收起') : t('展开 {n} 个文件', { n: rest.length })}
                onClick={onToggleMore}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && moreOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    onToggleMore();
                  }
                }}
              >
                <span className="foot-more-caret" aria-hidden="true">
                  {moreOpen ? '▾' : '▸'}
                </span>
                {moreOpen ? t('收起') : `+ ${rest.length} ${t('个文件')}`}
              </button>
              {/*
               * 展开区独立滚动：一列很长时只滚它自己（CSS 里 max-height + overflow），
               * 不把下面的对话内容挤走。每个条目跟上面那四个走同一条路：
               * openPath 打开、openArtifactMenu 右键。
               */}
              {moreOpen && (
                <ul className="foot-more-list" id={moreListId} aria-label={t('本轮文件改动')}>
                  {rest.map((f, i) => (
                    <li key={f}>
                      <button
                        className="foot-file"
                        type="button"
                        title={`${f} · 点开在查看器里看 · 右键更多`}
                        onClick={() => void openPath(f, panel.id)}
                        onContextMenu={(e) => openArtifactMenu(e, f)}
                      >
                        <IconCode />
                        {restLabels[i]}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}

      <div className="foot-bar">
        {content.trim() && <MessageCopyButton text={content} label={t('复制回复')} />}
        <button
          className={stats.rating === 'up' ? 'is-on' : ''}
          onClick={() => void api.chat.rate(panel.id, id, 'up')}
          title={t('答得好')}
        >
          <IconThumbUp />
        </button>
        <button
          className={stats.rating === 'down' ? 'is-bad' : ''}
          onClick={() => void api.chat.rate(panel.id, id, 'down')}
          title={t('答得不好')}
        >
          <IconThumbDown />
        </button>
        <button onClick={onBranch} disabled={branching} title={branching ? t('正在创建分支…') : t('在新对话中分支')}>
          <IconBranch />
        </button>
        {branchError && <span role="alert" style={{ color: 'var(--warn)' }}>{t('操作失败:')} {branchError}</span>}

        <span className="foot-stat">
          <IconDatabase />{t('用量')}{fmtTokens(stats.total)}
          {speed > 0 ? ` · ${speed.toFixed(1)} tok/s` : ''}
        </span>
        <span className="foot-stat">
          <IconClock /> 用时 {fmtDur(stats.ms)}
        </span>
        {stats.cost && (
          <span
            className="foot-stat"
            title={t('命中 ¥{a} · 未命中 ¥{b} · 输出 ¥{c}', { a: stats.cost.hit.toFixed(4), b: stats.cost.miss.toFixed(4), c: stats.cost.out.toFixed(4) })}
          >
            ¥{stats.cost.total.toFixed(4)}
          </span>
        )}
        {/*
         * 断过前缀就标出来（见 src/main/prefix-guard.ts）。稳态这一格不该出现；
         * 出现了就说明有人在本轮中途改写了请求前缀 —— 那正是命中率掉的根因，
         * 以前只能靠翻 cache-audit.jsonl 才发现。
         */}
        {!!stats.prefixBreaks && (
          <span
            className="foot-stat"
            style={{ color: 'var(--warn, #c9861a)' }}
            title={t('这一轮断过 {n} 次请求前缀：断点往后的整段历史按全价重读了，白读约 {t} token。明细见 cache-audit.jsonl', {
              n: stats.prefixBreaks,
              t: fmtTokens(stats.brokenTokens ?? 0),
            })}
          >
            ⚠ {t('断前缀 {n} 次', { n: stats.prefixBreaks })}
          </span>
        )}
        <span className="foot-time">{fmtTime(stats.at)}</span>
      </div>
    </div>
  );
}
