/**
 * 桌面组件「停止配置」的结局判定 —— 纯逻辑，不碰 React。
 *
 * 为什么单独抽出来：原来是 `onClick={() => void action('cancelGenerate')}`
 * —— Promise 被**直接丢弃**：点下去没有任何等待提示，回执被拒也看不见，
 * 用户只能看着进度条继续转，不知道停止请求到底发没发出去。
 *
 * 现在这一段收成 `createStopController`，五条路都能拿替身跑：
 *   1. 请求在飞 → stopping（按钮禁用、连点两下只发一次）
 *   2. 回执确认停下 → stopped（**只有这一种才亮「已停止」**，在飞时不提前亮）
 *   3. 被拒 / Promise 直接拒绝 → 进度与草稿都不动，就地给原因，按钮恢复可重试
 *   4. 回执说「没有正在进行的配置」→ 任务其实已经结束，不补发停止错误
 *   5. 回执迟到、这一轮已经结束（完成与停止同时到达）→ 以实际完成状态为准，一个字不改
 *
 * 铁律：**停止不是提交**。这里既不碰草稿、也不碰阶段，只产出停止状态与一句话。
 */

import { t } from '../core/i18n';

/** `ext:sectionAction` 的返回形状（这里只关心停止用得着的三个字段） */
export type StopReply = { ok?: boolean; reply?: string; error?: string };

/** 插件侧的两个固定回执（见 `plugins/widget-dock/index.js` 的 cancelGenerate） */
export const STOPPED_REPLY = '已停止配置';
export const NOTHING_RUNNING_REPLY = '没有正在进行的配置';

/** 一条回执被翻译成的那种「结局」 */
export type StopVerdict =
  /** 确实中止了一份在跑的配置 */
  | { kind: 'stopped'; note: string }
  /** 任务本来就已经结束 —— 不报错，也不冒充「已停止」 */
  | { kind: 'finished'; note: string }
  /** 被拒 / 请求本身失败 —— 进度与草稿都还在，按钮可重试 */
  | { kind: 'failed'; reason: string }
  /** 说法不在约定之内（插件改过文案）—— 照实转述，不替它断言 */
  | { kind: 'unclear'; note: string };

/** 停止态。`stopping` = 请求在飞；`stopped` 只表示**收到了确认**。 */
export type StopState = {
  phase: 'idle' | 'stopping' | 'stopped';
  /** 一句状态说明（已停止 / 这次配置已经结束 / 说法不清） */
  note: string;
  /** 没停成的原因 —— 就地显示，进度与草稿都不动 */
  error: string;
};

export const STOP_IDLE: StopState = { phase: 'idle', note: '', error: '' };

/**
 * 把抛出来的东西收成一句话。
 *
 * **不能只靠 `instanceof Error`**：跨 realm（自检把这份逻辑载进 vm、真界面在主窗口）
 * 时构造器不是同一个，`instanceof` 会假。判「有 message 的对象」更稳。
 */
export function reasonOf(failure: unknown): string {
  if (failure && typeof failure === 'object' && 'message' in failure) {
    const message = String((failure as { message?: unknown }).message ?? '');
    if (message) return message;
  }
  return String(failure);
}

/** 把一条停止回执翻译成结局。纯函数，替身可以直接喂。 */
export function classifyStopReply(result: StopReply | null | undefined): StopVerdict {
  if (!result || result.ok !== true) {
    return { kind: 'failed', reason: String(result?.error || t('停止请求没有成功')) };
  }
  const reply = String(result.reply || '').trim();
  if (reply === STOPPED_REPLY) return { kind: 'stopped', note: t('已停止配置，已经显示的组件保留') };
  if (reply === NOTHING_RUNNING_REPLY) return { kind: 'finished', note: t('这次配置已经结束，没有需要停止的') };
  return { kind: 'unclear', note: reply || t('停止请求已发出，但没拿到确认') };
}

/**
 * 停止请求的控制器：门（在飞只发一次）+ 结局落状态。
 * React 那边只负责把 `onChange` 接到 setState —— 判据全在这里，所以能一条条跑到。
 */
export function createStopController(steps: {
  invoke: () => Promise<StopReply>;
  /** 这一轮配置还在跑吗 —— **同步真值**（调用方拿 ref 判，别用状态快照） */
  alive: () => boolean;
  /** 状态变了就通知（React 侧 setState） */
  onChange: (next: StopState) => void;
}) {
  let state: StopState = STOP_IDLE;
  /*
   * 在飞门用**同步真值**（一个普通变量），不用 React 状态：
   * 状态要等一次重渲染才看得见，连点两下时第二下就落在那道窗口里 ——
   * 两次 cancelGenerate 都发出去，第二次拿回「没有正在进行的配置」，
   * 把刚确认的「已停止」当场改写掉。
   */
  let busy = false;

  const emit = (next: StopState) => {
    state = next;
    steps.onChange(next);
  };

  return {
    get state(): StopState {
      return state;
    },
    get busy(): boolean {
      return busy;
    },
    /** 新的一轮配置开始了：停止态复位（上一轮的「已停止」不许跟进新一轮） */
    reset(): void {
      busy = false;
      if (state !== STOP_IDLE) emit(STOP_IDLE);
    },
    /**
     * 点一次「停止配置」。返回这次到底动手了没有（false = 门没让进 / 已经不在跑了）。
     * 这层永不抛：所有异常都收成 failed，调用方不需要 catch。
     */
    async stop(): Promise<boolean> {
      if (busy || !steps.alive()) return false;
      busy = true;
      emit({ phase: 'stopping', note: '', error: '' });

      let verdict: StopVerdict;
      try {
        verdict = classifyStopReply(await steps.invoke());
      } catch (failure) {
        verdict = { kind: 'failed', reason: reasonOf(failure) };
      } finally {
        busy = false;
      }

      /*
       * 迟到的结论：这一轮已经结束了（完成与停止同时到达）。
       * 此时不补发「停止失败」、也不冒充「已停止」—— 实际完成状态说了算，
       * 只把停在半路的「正在停止」撤掉。
       */
      const late = !steps.alive();
      if (late) {
        if (state.phase === 'stopping') emit(STOP_IDLE);
        return true;
      }

      if (verdict.kind === 'stopped') {
        emit({ phase: 'stopped', note: verdict.note, error: '' });
      } else if (verdict.kind === 'failed') {
        emit({ phase: 'idle', note: '', error: verdict.reason });
      } else if (verdict.kind === 'finished') {
        emit({ phase: 'idle', note: verdict.note, error: '' });
      } else {
        emit({ phase: 'idle', note: verdict.note, error: '' });
      }
      return true;
    },
  };
}

export type StopController = ReturnType<typeof createStopController>;
