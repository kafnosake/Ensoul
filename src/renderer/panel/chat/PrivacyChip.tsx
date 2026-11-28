import React, { useEffect, useRef, useState } from 'react';
import { t } from '../../../shared/i18n';
import type { Panel } from '../../../shared/types';
import { api } from '../../core/api';
import { IconIncognito } from '../../ui/icons';
import { errText } from './outboxEdit';

/**
 * 无痕开关 —— 跟浏览器地址栏那枚同款：**只有图标，没有字**。
 *
 * 开关位于 ChatDock 的会话头栏，控制当前会话的记录范围。
 *   点亮 = 无痕：正文不写盘、不进历史、不进语义索引；
 *   熄灭 = 正常留痕（默认，极淡，鼠标靠近才亮）。
 *
 * 开着的时候必须**一眼看得出来** —— 没标识的隐私模式最危险：用户以为关着呢，
 * 其实没有。所以点亮态是紫底 + 呼吸光晕（样式在 chat.css 的 .privacy-chip）。
 *
 * 状态照旧存在 panel.privacy 上，按会话独立；点错了再点一下就回去。
 *
 * ── 这个开关的显示只认**已确认**的状态────────────
 *
 * 从前是 `void api.settings.setPrivacy(...)` 发出去就完事：图标、悬停提示、颜色
 * 当场翻成新状态。于是三种真事全都会变成"看着开了、其实没开"：
 *   · 请求还在路上 —— 界面已经宣称已开启（一次回滚/一次拒绝，用户就以为自己在无痕；
 *     而"以为在无痕"正是最危险的那种误判）；
 *   · 主进程拒绝 / IPC 抛异常 —— 界面照样亮着，字面上的"失败"没人看见；
 *   · 回执那一趟丢了 —— 到底开没开**不知道**，界面却已经挑了一个答案显示。
 *
 * 现在三条闸：
 *   1. **值只跟随回执**：`api.settings.setPrivacy` 返回的就是这个会话**实际存着的布尔值**
 *      （见 src/main/index.ts 的 settings:setPrivacy），用它确认，不另造回执也不改协议；
 *      回执还没回来时图标**保持旧态**，只加一个"正在动"的环（is-busy）；
 *   2. **同步门**：setState 是异步的，同一拍的第二下必须在这里被拦下（busyRef），
 *      否则连点两下会发两次请求；迟到的旧回执按序号丢弃，不许改写新结果；
 *   3. **状态不明先重读**：回执抛异常、或回执形状不对（老主进程/协议漂了），
 *      先 `workspace.get()` 读一次主进程真值再说话 —— 读到就是就是，读不到就说"没确认"，
 *      两种都不许提前宣称已开启。
 *
 * 可访问名固定为「无痕会话」（不随状态改口，读屏靠 aria-pressed 说开/关），
 * 切换中 / 失败各有一句 live region 播报，键盘焦点下描边跟着当前模式变色。
 */

/** 这个会话此刻**主进程真存着的**值。读不到（IPC 也断了）给 null —— 不许拿"没读到"当"没开" */
async function readStored(panelId: string): Promise<boolean | null> {
  try {
    const ws = await api.workspace.get();
    const v = ws?.panels?.[panelId]?.privacy;
    return typeof v === 'boolean' ? v : null;
  } catch {
    return null;
  }
}

type SwitchOutcome =
  /** 回执明确确认存成了 want */
  | { kind: 'applied'; value: boolean }
  /** 没切成：value = 重读到的当前值（读不到是 null） */
  | { kind: 'failed'; value: boolean | null; why: string };

/**
 * 发一次切换，返回结论。**从不抛异常** —— 调用方只看结论，于是不存在
 * "catch 了却照样当成成功"那条缝。
 */
async function switchPrivacy(panelId: string, want: boolean): Promise<SwitchOutcome> {
  let receipt: unknown;
  try {
    receipt = await api.settings.setPrivacy(panelId, want);
  } catch (e) {
    // 回执那一趟丢了：动作**可能已经生效**。先重读一次再决定，不盲目重跑、不提前宣称。
    const stored = await readStored(panelId);
    if (stored === want) return { kind: 'applied', value: stored };
    return { kind: 'failed', value: stored, why: errText(e) };
  }
  if (typeof receipt === 'boolean') {
    if (receipt === want) return { kind: 'applied', value: receipt };
    // 存成了别的值（多半是别处同时改过）：那也是一次明确的"没切成"，照实报
    return { kind: 'failed', value: receipt, why: '' };
  }
  // 回执形状不对（老主进程 / 协议漂了）→ 当场重读，不猜
  const stored = await readStored(panelId);
  if (stored === want) return { kind: 'applied', value: stored };
  return { kind: 'failed', value: stored, why: '' };
}

export const PrivacyChip = ({ panel }: { panel: Panel }) => {
  const panelId = panel.id;
  /** 广播带来的真值（主进程每次 setPrivacy 都会 refresh 一次，所以它迟早会到） */
  const propValue = panel.privacy === true;
  /** 回执确认过、而广播还没追上时的那个值。确认过就不算"提前宣称"，广播追上了就交还给它 */
  const [ack, setAck] = useState<{ id: string; value: boolean } | null>(null);
  /** 正在切去的目标值；null = 没有在飞的请求 */
  const [busyWant, setBusyWant] = useState<boolean | null>(null);
  /** 上一次失败的原因（本身就写着"仍是哪个模式"），重开一次就清掉 */
  const [note, setNote] = useState('');
  const busyRef = useRef(false);
  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => () => {
    aliveRef.current = false;
  }, []);
  // 广播一旦把这块面板的新状态推过来，本地这份账就**整体交还给它**
  // （不管推来的值等不等于 ack：别处同时改过、或服务端回滚，都以广播为主）。
  // ack 只是"回执已确认、广播还没追上"那一段的临时显示，不是第二份真相。
  useEffect(() => {
    setAck(null);
  }, [panelId, propValue]);

  const shown = ack && ack.id === panelId ? ack.value : propValue;
  const modeName = (on: boolean) => (on ? t('无痕模式') : t('正常留痕模式'));

  const toggle = async (e: React.MouseEvent) => {
    // 头栏整行是折叠开关：不拦住的话，点图标会顺手把会话收起来
    e.stopPropagation();
    // 同步门：setState 是异步的，同一拍的第二下在这里就拦掉（只发一次请求）
    if (busyRef.current) return;
    busyRef.current = true;
    const want = !shown;
    const seq = ++seqRef.current;
    setBusyWant(want);
    setNote('');
    const out = await switchPrivacy(panelId, want);
    // 迟到的旧回执一个字节都不许改（序号对不上就整条丢掉）
    if (!aliveRef.current || seqRef.current !== seq) return;
    busyRef.current = false;
    setBusyWant(null);
    if (out.kind === 'applied') {
      setAck({ id: panelId, value: out.value });
      return;
    }
    /* 三种说法分开：回执被拒 / 回执中断但重读到值 / 回执中断且连重读也读不到。
       共同点是**都不说"已开启"**，而且都明确说出此刻仍是哪个模式。 */
    if (out.why || out.value === null) {
      setNote(
        out.value === null
          ? t('没能确认这次切换是否生效（{why}）：仍按上次确认的「{mode}」显示，可再点一次重试', {
            why: out.why || t('回执中断'),
            mode: modeName(shown),
          })
          : t('没能确认这次切换是否生效（{why}）：仍是「{mode}」，可再点一次重试', {
            why: out.why || t('回执中断'),
            mode: modeName(out.value),
          }),
      );
      return;
    }
    setNote(
      t('这次没切成「{target}」：仍是「{mode}」，可再点一次重试', {
        target: modeName(want),
        mode: modeName(out.value),
      }),
    );
  };

  const title = busyWant !== null
    ? t('正在切换到「{mode}」……请求还没回来，重复点击不会再来一次', { mode: modeName(busyWant) })
    : note
      ? note
      : shown
        ? t('无痕浏览中：正文不写盘、不进历史、不进语义索引 —— 点一下退出，从现在起正常保存')
        : t('无痕浏览：点一下开启，正文不写盘、不进历史、不进语义索引');
  /** 读屏只播这两件事：正在切换 / 切不成（成功由 aria-pressed 自己说） */
  const liveNote = busyWant !== null ? t('无痕会话：正在切换…') : note;

  return (
    <>
      <button
        type="button"
        className={`privacy-chip${shown ? ' is-on' : ''}${busyWant !== null ? ' is-busy' : ''}${note ? ' is-failed' : ''}`}
        onClick={toggle}
        /* 名字固定，不随状态改口：读屏念的是「无痕会话，已按下 / 未按下」 */
        aria-label={t('无痕会话')}
        aria-pressed={shown}
        aria-busy={busyWant !== null ? true : undefined}
        aria-disabled={busyWant !== null ? true : undefined}
        title={title}
      >
        <IconIncognito />
      </button>
      {/* 视觉上完全看不见，但留在无障碍树里（用的是和 .chat-live 同一套 clip，见 chat.css） */}
      <span className="privacy-live" role="status" aria-live="polite" aria-atomic="true">
        {liveNote}
      </span>
    </>
  );
};
