import { spawn, type ChildProcess } from 'child_process';

/**
 * 终止一棵进程树的结果 —— **"请求发出去了"不等于"进程已经没了"**。
 *
 * 原来这里只接 `error` 事件（等于只关心"命令都起不来"），`taskkill` 的非零退出
 * （进程已经不在、没权限杀、被别的进程占着）全都吞掉了 —— 调用方没法知道
 * 这一步到底成没成。现在给一个可选回调把真结果送回去，老调用方（不传回调）
 * 行为一个字不变。
 */
export interface KillResult {
  ok: boolean;
  /** 没成的话，一句可读的原因（调用方直接摆给用户看，不许编成功） */
  reason?: string;
}

export function killProcessTree(child: ChildProcess, done?: (r: KillResult) => void): void {
  const finish = (r: KillResult) => {
    try {
      done && done(r);
    } catch {
      /* 回调自己炸了不该连累终止流程 */
    }
  };
  if (!child.pid || child.exitCode !== null) {
    // 已经自己退出了：这不是失败，是"不用杀了"
    finish({ ok: true });
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    killer.on('error', (e) => {
      child.kill('SIGKILL');
      finish({ ok: false, reason: `taskkill 起不来（${e.message}），已改发 SIGKILL` });
    });
    killer.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      /*
       * 非零退出的三种常见情形：进程已经没了（最无害）、进程树里有杀不掉的孙进程、
       * 或者权限不够。都再补一发 SIGKILL —— 但它也只是"请求"，所以结论仍然是**没确认**。
       */
      child.kill('SIGKILL');
      finish({ ok: false, reason: `taskkill 退出码 ${code ?? '?'}（可能已自行退出或被系统拒绝）` });
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
      finish({ ok: true });
    } catch (e: any) {
      try {
        child.kill('SIGKILL');
        finish({ ok: false, reason: `SIGKILL 发到进程组失败（${e?.message ?? e}），已改发单进程` });
      } catch (e2: any) {
        finish({ ok: false, reason: `SIGKILL 也没发出去：${e2?.message ?? e2}` });
      }
    }
  }
}
