/**
 * PTC 工作线程 —— 可终止，**也可以复用**。
 *
 * 两条纪律压在这里：
 *
 *   1. **常驻**：同一个运行环境可以被下一次 run_code 接着用。
 *      let / const / 函数声明都留在 vm 上下文里 —— 上一次建好的索引、
 *      读进来的大文件、算好的中间量，下一次直接拿来用，不必重新发现一遍。
 *      （DeepSeek Harness 的 PTC 运行时把这件事叫 stateOwner：按持有者
 *      复用的常驻环境，持有者结束才释放。这里由 ptc.ts 按面板管。）
 *
 *   2. **顶 await / 顶 return 有代价**：含 `await` 或 `return` 的代码走不了 vm 的
 *      顶层脚本（语法上不存在顶层 await，return 只在函数体里），只能包成 async
 *      函数跑 —— 那一趟的声明**不落进上下文**。所以只有真需要时才付这个代价，
 *      普通代码一律走常驻那条路。结果里会把走的是哪条路明说出来，
 *      模型才知道自己下一次该怎么写。
 *
 * 另外，同步死循环现在由 vm 自己的 timeout 掐断（不是杀线程），
 * 那样 worker 还能活着接着用；只有"异步挂着不回来"才惊动外层看门狗。
 */
import * as vm from 'vm';
import { parentPort } from 'worker_threads';

const port = parentPort!;
/** 当前这一把的编号 —— worker 会被复用，回包必须带着它，外层才认得出是哪一把 */
let currentRun = '';
/** 子工具调用编号 —— 每一轮从 1 重来（外层只按当前这一轮认它） */
let seq = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
let issued: Promise<unknown>[] = [];

port.on('message', (message) => {
  if (message?.type === 'callResult') {
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.error) call.reject(new Error(message.error));
    else call.resolve(message.value);
    return;
  }
  if (message?.type === 'run') void execute(message);
});

const tools = new Proxy({}, {
  get: (_target, name) => {
    if (typeof name !== 'string' || name === 'then') return undefined;
    return (args: unknown = {}) => {
      const id = ++seq;
      const call = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        port.postMessage({ type: 'call', run: currentRun, id, name, args });
      });
      issued.push(call);
      void call.catch(() => {});
      return call;
    };
  },
});

const logs: string[] = [];
let logsSize = 0;
/** 攒到这个量就停手 —— 收尾时统一留头留尾，别把尾巴上的报错整条丢掉 */
const LOGS_CAP = 200_000;
const format = (value: unknown) => (typeof value === 'object' ? JSON.stringify(value) : String(value));
const output = (...values: unknown[]) => {
  if (logsSize >= LOGS_CAP) return;
  const line = values.map(format).join(' ').slice(0, 20_000);
  logs.push(line);
  logsSize += line.length;
};
const consoleProxy = { log: output, warn: output, error: output, info: output, debug: output };

/**
 * 常驻作用域。
 *
 * 用 vm 上下文而不是 AsyncFunction 的作用域，正是为了"下一次还看得见"：
 * `vm.runInContext` 跑出来的顶层 let/const/function 声明会落在这个上下文的
 * global 上，下一次 run 时仍在。AsyncFunction 每次都是一套全新作用域，
 * 跑完就什么都没了 —— 那正是从前"每轮重新导入一遍库"的根。
 */
const context = vm.createContext({ tools, console: consoleProxy } as vm.Context, {
  name: 'ptc-runtime',
  codeGeneration: { strings: true, wasm: false },
});

interface RunRequest {
  type: 'run';
  id: string;
  code: string;
  /** 同步部分的时间预算；0 = 不设（异步挂着由外层看门狗管） */
  timeoutMs: number;
}

async function execute(message: RunRequest) {
  const { id, code } = message;
  currentRun = id;
  logs.length = 0;
  logsSize = 0;
  pending.clear();
  issued = [];
  seq = 0;

  let value: unknown;
  let error = '';
  /** 'context' = 声明留在了上下文里；'isolated' = 包进了 async 函数，这一趟不留 */
  let scope: 'context' | 'isolated' = 'context';

  /**
   * 这两类语法错不是「代码写错了」，是「这段代码在 vm 顶层脚本里根本写不出来」：
   *   · top-level await —— 顶层脚本没有这个概念
   *   · 顶层 return      —— 只有函数体里才有
   * 遇到就换 async 函数再跑一次，代价是这一趟的声明不落进常驻上下文。
   */
  const needsAsyncWrap = (text: string) => /await is only valid|Illegal return statement|Unexpected reserved word/i.test(text);

  /**
   * 让一段代码能与上下文里已有的声明共存：**去掉顶层 `const` / `let` 关键字，只留赋值**。
   *
   * 为什么需要它：常驻上下文里 `let fs = require('fs')` 跑过一次，第二次再写同名 `let`
   * 就是 SyntaxError（`Identifier 'fs' has already been declared`）。而模型每轮都习惯
   * 从头 require 一遍 —— 不处理的话，常驻化反而变成「第二轮必崩」。
   *
   * **不能降成 `var`**：同一作用域里 `let x` 与后来的 `var x` 照样冲突（`var` 会被
   * 提前到脚本顶部再次声明）。只把关键字去掉、留成裸赋值 `x = ...`，那才是纯粹的
   * 「重新赋值」，跟前一次的声明和平共处。
   *
   * 只动**行首**的声明（可带缩进）：字符串里、模板串里、注释里的 `const` 一律不碰；
   * 函数体内的也碰不到（它们本来就是局部作用域，重名无害）。
   */
  const softenDeclarations = (src: string) =>
    src.replace(/^([ \t]*)(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/gm, '$1$2 =');

  const timeout = Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) : undefined;
  try {
    /* 先按原样跑：模型自己管好的声明不该被改写（包括它有意写 const 的那些） */
    const script = new vm.Script(code, { filename: 'run_code.js' });
    value = script.runInContext(context, timeout ? { timeout, breakOnSigint: true } : {});
  } catch (err: any) {
    /*
     * 重名声明：这一趟原样跑不了（上下文里已经有同名的 let/const），
     * 把顶层声明降成 var 再来一次 —— 也就是「重新赋值」，正是模型想干的事。
     * 这一步只改语法形式、不改语义，所以声明仍然留在常驻上下文里。
     */
    if (err instanceof SyntaxError && /has already been declared/i.test(err.message)) {
      try {
        const script = new vm.Script(softenDeclarations(code), { filename: 'run_code.js' });
        value = script.runInContext(context, timeout ? { timeout, breakOnSigint: true } : {});
      } catch (again: any) {
        error = again instanceof Error ? again.message : String(again);
      }
    } else if (err instanceof SyntaxError && needsAsyncWrap(err.message)) {
      scope = 'isolated';
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        value = await new AsyncFunction('tools', 'console', code)(tools, consoleProxy);
      } catch (inner: any) {
        error = inner instanceof Error ? inner.message : String(inner);
      }
    } else {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  /* 代码已经收工，但可能还有没落地的子工具调用 —— 等它们，结果只记不抛 */
  if (issued.length) await Promise.allSettled(issued);
  port.postMessage({ type: 'done', run: id, id, value, error, logs, scope });
}
