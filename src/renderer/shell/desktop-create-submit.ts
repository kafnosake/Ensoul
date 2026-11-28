/**
 * 桌面组件「需求提交」的结局判定 —— 纯逻辑，不碰 React。
 *
 * 为什么单独抽出来：原来整段写在 DesktopCreate.submit 的 catch 里，
 * 失败分支直接 `await action('composer:open')` —— 这个 Promise 一旦也拒绝，
 * 就跳出 catch、跳过错误提示与阶段恢复，界面永远停在「正在更新」，
 * 刚写的需求也回不去编辑。抽成纯流程之后三条路都能用替身跑：
 *   1. 提交失败 + 重新展开成功
 *   2. 提交失败 + 重新展开返回失败
 *   3. 提交失败 + 重新展开直接抛
 * 三种都必须**退出进度态、保留草稿、把原因说出来**，且绝不把异常抛给调用方。
 *
 * 铁律：**重新展开输入框不是再次提交**。这里只调用 reopen，不碰 invoke。
 */

export type SubmitOutcome = {
  /** 这次提交本身成没成 */
  ok: boolean;
  /** 提交失败的原因（界面要原样显示） */
  reason?: string;
  /** 重新展开输入框失败的原因 —— 只影响能否就地编辑，不影响草稿与阶段 */
  reopenFailure?: string;
};

export async function settleSubmit(steps: {
  /** 真正提交需求的那一步 */
  invoke: () => Promise<{ ok: boolean; error?: string }>;
  /** 提交失败后**先**固定阶段与草稿（退出进度态、保留文字） */
  recover: (reason: string) => void | Promise<void>;
  /** 再把输入框重新展开 —— 只汇报自己的成败 */
  reopen: () => Promise<string>;
}): Promise<SubmitOutcome> {
  let result: { ok: boolean; error?: string };
  try {
    result = await steps.invoke();
  } catch (failure) {
    const reason = String(failure instanceof Error ? failure.message : failure);
    return { ok: false, reason, reopenFailure: await safeReopen(steps, reason) };
  }
  if (result.ok) return { ok: true };
  const reason = result.error || '提交失败';
  return { ok: false, reason, reopenFailure: await safeReopen(steps, reason) };
}

/** 先落定失败原因与阶段，再重新展开；这一步自己吞掉所有异常，只返回文案。 */
async function safeReopen(steps: { recover: (reason: string) => void | Promise<void>; reopen: () => Promise<string> }, reason: string): Promise<string | undefined> {
  try {
    await steps.recover(reason);
  } catch {
    /* 恢复阶段本身失败也不能把提交结局吞掉 */
  }
  try {
    const failure = await steps.reopen();
    /* reopen 约定：空串就是展开成功 —— 别把空串当成一个「失败原因」带出去 */
    return failure || undefined;
  } catch (failure) {
    return String(failure instanceof Error ? failure.message : failure);
  }
}
