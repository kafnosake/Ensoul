import React from 'react';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { copyText } from '../ui/clipboard';
import { settleSubmit } from './desktop-create-submit';
import { createStopController, STOP_IDLE, type StopController } from './desktop-create-stop';

export function DesktopCreate({ panelId, initial }: { panelId: string; initial: boolean }) {
  const [phase, setPhase] = React.useState<'loading' | 'input' | 'running' | 'closed'>('loading');
  const [mode, setMode] = React.useState<'generate' | 'update'>('generate');
  const [text, setText] = React.useState('');
  const [error, setError] = React.useState('');
  /** 提交失败原因单独存一份：二次「重新展开输入框」失败时不能被它盖掉。 */
  const [reopenError, setReopenError] = React.useState('');
  const [copyHint, setCopyHint] = React.useState('');
  const sending = React.useRef(false);
  const opening = React.useRef(false);
  const reopening = React.useRef(false);
  const input = React.useRef<HTMLTextAreaElement>(null);
  /**
   * 停止配置的两项状态：`phase`（idle/stopping/stopped）、`error`（没停成的原因）。
   *
   * 以前那枚按钮是 `onClick={() => void action('cancelGenerate')}`：Promise 直接丢掉，
   * 点下去既没有等待提示、被拒也看不见，用户只能看着进度条继续转。
   */
  const [stop, setStop] = React.useState(STOP_IDLE);
  /** 这一轮配置还在跑吗 —— 同步真值，回执回来时用它判「完成与停止同时到达」 */
  const runAlive = React.useRef(false);
  /** 停止控制器：门 + 结局落状态（判据都在 desktop-create-stop 里，替身可跑） */
  const stopper = React.useRef<StopController | null>(null);
  const action = (name: string) => api.ext.sectionAction('widget-dock', 'desktop', name, panelId);
  if (!stopper.current) {
    stopper.current = createStopController({
      invoke: () => action('cancelGenerate'),
      /* 判据用同步真值 runAlive，不是 phase 的状态快照 —— 快照会晚一拍 */
      alive: () => runAlive.current,
      onChange: next => {
        /*
         * 只落状态，**不动阶段、不动草稿**：
         *   · 确认停下（stopped）之后，这一轮配置本身会以「已停止配置，已经显示的组件保留」
         *     收场 —— 提交那条路（settleSubmit）会把进度态退回输入态、草稿原样留着，
         *     所以这里不许抢先 setPhase，否则刚写的需求会跟着一起消失。
         *   · 被拒（idle + error）时也什么都不改 —— 进度照旧、草稿照旧，按钮恢复可重试。
         */
        setStop(next);
      },
    });
  }
  React.useEffect(() => {
    let active = true;
    void api.fs.read('.ensoul/state/widget-dock.json').then(raw => {
      let draft: { submitted?: boolean; inputOpen?: boolean } = {};
      try { draft = JSON.parse(raw).drafts?.[panelId] || {}; } catch { /* 兼容旧组件。 */ }
      if (!active) return;
      setMode(draft.submitted || !initial ? 'update' : 'generate');
      setPhase((draft.inputOpen ?? (initial && !draft.submitted)) ? 'input' : 'closed');
    }).catch(() => { if (active) { setMode(initial ? 'generate' : 'update'); setPhase(initial ? 'input' : 'closed'); } });
    return () => { active = false; };
  }, [panelId]);

  React.useEffect(() => api.ui.onEditWidget(request => {
    if (request.panelId !== panelId || sending.current || opening.current) return;
    opening.current = true;
    void action('composer:open').then(result => {
      if (!result.ok) throw new Error(result.error || t('无法展开输入框'));
      setMode('update');
      setError('');
      setPhase('input');
      requestAnimationFrame(() => {
        input.current?.focus();
        void action('focusInput').then(focus => { if (!focus.ok) setError(focus.error || t('无法取得键盘焦点')); });
      });
    }).catch(failure => { setError(String(failure instanceof Error ? failure.message : failure)); setPhase('input'); })
      .finally(() => { opening.current = false; });
  }), [panelId]);

  const close = async () => {
    if (sending.current) return;
    const result = await action('composer:close');
    if (result.ok) setPhase('closed');
    else setError(result.error || t('无法收起输入框'));
  };
  /**
   * 重新展开输入框 —— **独立错误处理，永不把调用方一起拖下水**。
   * 原来 submit 的失败分支直接 `await action('composer:open')` 放在 catch 里：
   * 这个 Promise 一旦也拒绝，就跳出 catch、跳过错误提示与阶段恢复，
   * 界面永远停在「正在更新」，刚写的需求也回不去。
   * 现在它只汇报自己的成败，阶段与草稿由调用方先固定好。
   */
  const reopen = async (): Promise<string> => {
    if (reopening.current) return '';
    reopening.current = true;
    try {
      const result = await action('composer:open');
      if (!result.ok) return result.error || t('无法展开输入框');
      setPhase('input');
      requestAnimationFrame(() => input.current?.focus());
      return '';
    } catch (failure) {
      return String(failure instanceof Error ? failure.message : failure);
    } finally {
      reopening.current = false;
    }
  };
  const copyDraft = async () => {
    const ok = await copyText(text);
    setCopyHint(ok ? t('需求已复制') : t('复制失败，请手动选中复制'));
    if (ok) setTimeout(() => setCopyHint(''), 2400);
  };
  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || sending.current) return;
    sending.current = true;
    setError('');
    setReopenError('');
    setCopyHint('');
    /* 新一轮配置：停止态复位，并把「这一轮还活着」这个同步真值立起来 */
    stopper.current?.reset();
    runAlive.current = true;
    try {
      setPhase('running');
      /* 三种失败结局都由 settleSubmit 收口：提交失败、重新展开返回失败、重新展开直接抛 ——
         一律退出进度态、草稿不动、原因分开显示，且不会把异常甩到这层。 */
      const outcome = await settleSubmit({
        invoke: () => action(`${mode}:${encodeURIComponent(prompt)}`),
        recover: async reason => {
          setError(reason);
          setPhase('input');
          const state = await api.fs.read('.ensoul/state/widget-dock.json').catch(() => '{}');
          try { if (JSON.parse(state).drafts?.[panelId]?.submitted) setMode('update'); } catch { /* 保留原需求。 */ }
        },
        reopen,
      });
      if (outcome.ok) {
        setText('');
        setMode('update');
        setPhase('closed');
      } else if (outcome.reopenFailure) {
        setReopenError(outcome.reopenFailure);
      }
    } finally {
      /* 这一轮结束了：迟到的停止回执从此一律作废（不补发过时错误，也不冒充已停止） */
      runAlive.current = false;
      sending.current = false;
    }
  };

  if (phase === 'loading' || phase === 'closed') return null;
  if (phase === 'running') {
    /*
     * 「正在更新」这一屏：进度点 + 停止按钮 + 停止特有的两句提示。
     *
     * 停止是**独立的一条路**：按钮在三态之间走（idle → stopping → stopped），
     * 请求在飞时禁用（连点两下也只发一次），被拒时进度照旧、就地给原因、按钮恢复可重试。
     * 只有回执确认停下（stopped）才亮「已停止」—— 在飞期间一个字都不提前亮。
     */
    const stopping = stop.phase === 'stopping';
    /* 已经确认停下了就锁住按钮：再点一下只会拿回「没有正在进行的配置」，把刚亮的「已停止」改写掉 */
    const locked = stopping || stop.phase === 'stopped';
    return <>
      <div className="desktop-create-progress" role="status" aria-label={t('正在更新组件')} />
      <button
        className="desktop-create-cancel"
        type="button"
        disabled={locked}
        title={stopping ? t('正在停止…') : stop.phase === 'stopped' ? t('已停止') : t('停止配置，保留组件')}
        aria-label={stopping ? t('正在停止…') : stop.phase === 'stopped' ? t('已停止') : t('停止配置，保留组件')}
        onClick={() => { void stopper.current?.stop(); }}
      >
        {stopping ? t('停止中') : stop.phase === 'stopped' ? t('已停止') : '✕'}
      </button>
      {/* 请求在飞：说清「已发出、在等回执」，别让人以为没反应 */}
      {stopping && <div className="desktop-create-stop-note" role="status">{t('正在停止…')}</div>}
      {/* 被拒 / 请求失败：进度与草稿都还在，原因就地摆出来，按钮已经恢复可重试 */}
      {stop.error && <div className="desktop-create-stop-error" role="alert">
        {t('停止没成功：')}{stop.error}
      </div>}
      {/* 回执说「没有正在进行的配置」/ 说法不清 / 确认停下 —— 三种都只剩一句状态说明；
          只有 stopped 那一支算「已停止」，另两种照实转述，不冒充 */}
      {stop.note && <div className={stop.phase === 'stopped' ? 'desktop-create-stop-note is-stopped' : 'desktop-create-stop-note'} role="status">{stop.note}</div>}
    </>;
  }
  return <form className="desktop-create" data-desktop-interactive="true" onSubmit={event => { event.preventDefault(); void submit(); }} onContextMenu={event => event.stopPropagation()}>
    <div className="desktop-create-input">
      <textarea ref={input} value={text} onChange={event => setText(event.target.value)} placeholder={t(mode === 'generate' ? '这个组件要做什么？' : '想怎么修改这个组件？')} aria-label={t('组件需求')}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void submit(); }
          if (event.key === 'Escape') { event.preventDefault(); void close(); }
        }} />
      <button type="submit" disabled={!text.trim() || sending.current} aria-label={t('提交需求')} title={t('提交需求')}>↑</button>
      <button type="button" className="desktop-create-close" onClick={() => void close()} aria-label={t('收起输入框')} title={t('收起输入框')}>✕</button>
    </div>
    {error && <div className="desktop-create-error" role="alert">{error}</div>}
    {reopenError && <div className="desktop-create-error" role="alert">
      {t('输入框没能重新展开：')}{reopenError}
      <button type="button" onClick={() => { setReopenError(''); void reopen().then(failure => { if (failure) setReopenError(failure); }); }}>{t('重新打开')}</button>
      <button type="button" onClick={() => void copyDraft()}>{t('复制需求')}</button>
    </div>}
    {copyHint && <div className="desktop-create-hint" role="status">{copyHint}</div>}
  </form>;
}
