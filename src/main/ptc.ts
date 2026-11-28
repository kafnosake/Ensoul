/**
 * PTC (Program-aided Tool Calling) 模式：
 * 1. 把所有 Native 工具的 JSON Schema 紧凑渲染为 TypeScript 接口定义
 * 2. 在可终止的工作线程中运行编排代码，工具调用由宿主执行
 */

import { findPanelKit, isResidentTool, type ToolSpec } from './agent';
import { t } from '../shared/i18n';
import { searchTools } from './tool-kits';
import * as path from 'path';
import { Worker } from 'worker_threads';

export interface PtcRunResult {
  output: string;
  subCalls: { name: string; args: any; result: string }[];
  filesWritten: string[];
}

/**
 * 将单个 JSON Schema 类型转换为简洁的 TypeScript 类型字面量
 */
function schemaToTsType(schema: any, indentLevel = 1): string {
  if (!schema) return 'any';
  if (schema.enum && Array.isArray(schema.enum)) {
    return schema.enum.map((v: any) => JSON.stringify(v)).join(' | ');
  }
  if (schema.type === 'string') return 'string';
  if (schema.type === 'number' || schema.type === 'integer') return 'number';
  if (schema.type === 'boolean') return 'boolean';
  if (schema.type === 'array') {
    const itemType = schemaToTsType(schema.items, indentLevel);
    return itemType.includes('|') ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (schema.type === 'object' || schema.properties) {
    const props = schema.properties || {};
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    const keys = Object.keys(props);
    if (!keys.length) return 'Record<string, any>';
    const pad = '  '.repeat(indentLevel);
    const innerPad = '  '.repeat(indentLevel + 1);
    const lines: string[] = ['{'];
    for (const k of keys) {
      const p = props[k];
      const opt = req.has(k) ? '' : '?';
      const desc = p?.description ? ` /** ${p.description.replace(/\n+/g, ' ')} */\n${innerPad}` : '';
      lines.push(`${innerPad}${desc}${k}${opt}: ${schemaToTsType(p, indentLevel + 1)};`);
    }
    lines.push(`${pad}}`);
    return lines.join('\n');
  }
  return 'any';
}

/** 工具说明压成一行并掐到上限 —— 按需区只留「它是干什么的」这一点线索 */
function oneLine(text: string, max = 100): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * 将传入的所有工具声明渲染成紧凑的 TypeScript SDK 接口代码。
 *
 * 分两段，账这么算：
 *   · 常驻工具（见 agent.ts 的 RESIDENT_TOOLS）给**完整签名** —— 它们是每轮都会用到的，
 *     这一段的字节会随轮数线性计费，所以必须只留真正高频的。
 *   · 其余工具只给「名字 + 一行说明」—— 参数表由 tool_find 现取，
 *     那一笔只在真正要用的那一轮付一次（见 renderToolFind）。
 *
 * 两段都在 `declare const tools` 里，所以按需那些也**可以直接调用** ——
 * 区别只是提示里没有它们的参数形状，不知道怎么写就先 tool_find。
 */
export function renderToolsSdk(tools: ToolSpec[]): string {
  const usable = tools.filter((tool) => tool.function.name !== 'run_code'); // 避免自引用
  // 安全阀：按需那一段要靠 tool_find 才取得回来。白名单（员工工具套件）把它滤掉时
  // 就必须整体退回全量 —— 否则那些工具只剩个名字，参数表再也取不到，等于被静默摘掉。
  const canDefer = usable.some((tool) => tool.function.name === 'tool_find');
  const resident = usable.filter((tool) => !canDefer || isResidentTool(tool.function.name));
  const onDemand = canDefer ? usable.filter((tool) => !isResidentTool(tool.function.name)) : [];

  const lines: string[] = [
    t('// ── PTC 模式：已注册的可用工具 SDK 声明 ──'),
    t('// 大模型无需直接发出原生 tool call，只需在 run_code 中通过 `await tools.<工具名>(参数)` 调用。'),
    t('// 原生 tools 列表只有 run_code；以下 SDK 才是当前面板实际获授权的工具清单。清单内工具可通过 run_code 调用，不能因原生列表未单列它们就声称没有工具或权限。'),
    'declare const tools: {',
  ];

  for (const tool of resident) {
    const fn = tool.function;
    const desc = fn.description ? fn.description.replace(/\n+/g, ' ') : '';
    lines.push(`  /** ${desc} */`);
    const params = fn.parameters as any;
    const req = Array.isArray(params?.required) && params.required.length > 0;
    const tsParam = schemaToTsType(params, 1);
    lines.push(`  ${fn.name}(args${req ? '' : '?'}: ${tsParam}): Promise<any>;`);
  }

  if (onDemand.length >= 64 && resident.some(s => s.function.name === 'tool_catalog')) {
    lines.push('  // await tools.tool_catalog({}) 按类型列套件，传 {kit} 看工具与参数名，再用 await tools.<工具名>(参数) 调用。');
  } else if (onDemand.length) {
    lines.push(
      '',
      t('  // ── 以下工具同样可直接调用；参数表没写在这儿，用 tool_find 现取 ──'),
      t('  // 不知道参数怎么写时：`await tools.tool_find({ name: "<名字>" })` 拿完整定义，再照它调。'),
      t('  // 哪一类活该动哪一批工具，看本轮参考件里的【遇到活先认这一句】路由表，别凭名字猜。'),
      t('  // 参数已经清楚的，直接 `await tools.<名字>(...)` 调用即可，不必先查。'),
    );
    for (const tool of onDemand) {
      const fn = tool.function;
      lines.push(`  /** ${oneLine(fn.description || '')} */`);
      lines.push(`  ${fn.name}(args?: any): Promise<any>;`);
    }
  }

  lines.push('};');
  return lines.join('\n');
}

/**
 * **原生模式的工具索引** —— 非常驻工具**只给名字**，按前缀分组连排。
 *
 * 原生 tool call 有一条硬约束：模型只能调用请求 `tools` 字段里声明过的工具。所以
 * 想省掉那一百多张参数表，就必须把「取参数表」变成模型能主动做的动作 —— 也就是
 * tool_find。两段式因此是：
 *   · 常驻工具（agent.ts 的 RESIDENT_TOOLS）参数表随请求走，随时可调；
 *   · 其余工具在这里只留名字，模型要用之前先 `tool_find({"name":"…"})` 取参数表，
 *     核心（index.ts 的 activeTools）随后把那张表补进**下一轮**请求的 tools。
 *
 * 账（本机实测）：全量 161 张参数表 34,800 token；两段式之后常驻 4,066 + 名字索引 ~700。
 * 为什么连「一句话说明」都不给：144 条说明实测 5,614 token —— 比常驻参数表还贵。
 * 工具名本身已经带语义（image_crop / comfyui_run / browser_click），不知道叫什么时
 * tool_find 支持按关键词列候选（见 renderToolFind），一次一两百 token，只在真要找时付。
 *
 * 分组按名字第一个下划线前缀：`image_crop image_resize …` 排一行，读者一眼看到族；
 * 不分组的话 144 个名字连排也能读，但分组省掉的是重复前缀带来的注意力，不是 token。
 */
export function renderToolIndex(tools: ToolSpec[]): string {
  const onDemand = tools.filter((tool) => tool.function.name !== 'run_code' && !isResidentTool(tool.function.name));
  if (!onDemand.length) return '';
  const families = new Map<string, string[]>();
  for (const tool of onDemand) {
    const name = tool.function.name;
    const cut = name.indexOf('_');
    const family = cut > 0 ? name.slice(0, cut) : t('其他');
    const list = families.get(family) ?? [];
    list.push(name);
    families.set(family, list);
  }
  return [
    t('【其余工具 · 只给了名字（参数表这次没发）】'),
    t('要用哪个就先 tool_find({"name":"工具名"}) 取它的参数表，取到之后下一轮就能直接调；不知道叫什么就往 tool_find 里给个关键词，它会列出相近的工具。'),
    t('**别凭名字猜用途**：这批工具里哪一个对应哪一类活，看本轮参考件里的【遇到活先认这一句】那张路由表 —— 它按你这块面板实际拿得到的工具逐条列了触发条件。'),
    ...[...families.entries()].map(([family, names]) => `${family}：${names.join(' ')}`),
  ].join('\n');
}

/**
 * tool_find 的回执 —— 一个工具的完整参数表。
 *
 * 这一份是**当轮的增量**：它只出现在这次工具返回里，不回写系统提示，
 * 所以取多少都不动前缀缓存 —— 这正是它比常驻便宜的原因。
 *
 * 名字对不上时**不当成错误**：索引里只发了名字，模型记不全或想按用途找都很正常。
 * 这里按「名字含这个词 / 说明里提到这个词」列候选，各带一句说明，让它自己挑。
 * 一次一两百 token，比把 144 条说明常驻在每轮请求里便宜一个数量级。
 */
export function renderToolFind(tools: ToolSpec[], name: string, style: 'native' | 'ptc' = 'ptc', rev?: number): string {
  const wanted = String(name ?? '').trim();
  const usable = tools.filter((tool) => tool.function.name !== 'run_code');
  if (!wanted) {
    return t('tool_find 要 name：想取哪一个工具的参数表。不知道叫什么就写一个关键词。');
  }
  const found = usable.find((tool) => tool.function.name === wanted);
  if (!found) {
    const hasCatalog = usable.some(s => s.function.name === 'tool_catalog');
    if (hasCatalog) {
      const kit = findPanelKit(usable, wanted);
      if (kit) return kit;
    }
    const near = searchTools(usable.map(tool => tool.function), wanted).slice(0, 12);
    if (near.length) {
      return [
        t('没有正好叫「{n}」的工具。相近的有这几个 —— 要哪个就 tool_find 它的名字取参数表：', { n: wanted }),
        ...near.map((tool) => {
          const desc = String(tool.description ?? '').replace(/\s+/g, ' ').trim();
          return `- ${tool.name}：${desc.length > 60 ? `${desc.slice(0, 59)}…` : desc}`;
        }),
      ].join('\n');
    }
    if (hasCatalog) return t('没有匹配「{n}」的工具。用 tool_catalog({}) 按类型找套件。', { n: wanted });
    const names = usable.map((tool) => tool.function.name).join('、');
    return t('这块面板上没有叫「{n}」的工具（也没有名字/说明里带这个词的）。可用的有：{list}', { n: wanted, list: names });
  }
  const fn = found.function;
  const desc = fn.description ? fn.description.replace(/\n+/g, ' ') : '';
  return [
    `// ${fn.name} —— 完整参数表${typeof rev === 'number' && rev > 0 ? `（工具表修订 ${rev}）` : ''}`,
    desc,
    '```json',
    JSON.stringify(fn.parameters ?? { type: 'object', properties: {} }),
    '```',
    '',
    /*
     * 调用方式必须按**通道**说 —— 从前这里写死 `await tools.<name>(…)`：
     * 那是 PTC（run_code 里）的写法；原生通道照它写，模型会以为工具已经直接声明了，
     * 而声明面是冻结的（见 tool-surface.ts），它其实只能经 tool_call 进来。
     */
    style === 'native'
      ? t('调用方式：') + '`tool_call({"name":"' + fn.name + '","arguments":{ … }})`'
      : t('调用方式：') + '`await tools.' + fn.name + '({ ... })`',
  ].join('\n');
}

/**
 * 构造唯一的 run_code 工具声明
 */
export function getRunCodeToolSpec(): ToolSpec {
  return {
    type: 'function',
    function: {
      name: 'run_code',
      description: t('在可终止的工作线程中执行异步 JavaScript 来调度授权工具。通过 await tools.<name>(args) 调用；工具依次执行。return 或 console.log 指定输出；没有显式输出时返回子工具结果。同一块面板的多次 run_code 共用同一个运行环境（顶层 let/const/function 会留到下一次），所以建好的索引、读进来的数据不必每轮重建；含 top-level await 或 return 的那一趟包在函数里跑，那一趟的顶层声明不保留。'),
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: t('要在异步函数体内执行的代码字符串（支持 top-level await 和 return，无需再写 async function 包装）。通过 await tools.<tool_name>(args) 调用工具。'),
          },
          description: {
            type: 'string',
            description: t('一句话说明这段程序的目标/行为。'),
          },
        },
        required: ['code'],
      },
    },
  };
}

/**
 * 一块面板的常驻运行环境（stateOwner 语义）。
 *
 * 为什么要有它：从前每次 run_code 都 new 一个 worker、跑完 terminate —— 上一次建好的
 * 索引、读进来的大文件、算好的中间量，下一次全都没了，只能重新发现一遍。DeepSeek
 * Harness 的 PTC 运行时把这件事叫 `stateOwner`：按持有者复用的常驻环境，持有者结束才释放。
 * 这里的持有者就是**一块面板**。
 *
 * 复用是安全的，因为状态本来就不该跨面板：A 面板的变量漏给 B 面板就是串味。
 * 所以池按 ownerId 分槽，谁的东西谁看得见。
 */
interface PooledWorker {
  worker: Worker;
  /** 这一台是不是正在跑一把（同一个持有者并发就另开一台，不排队） */
  busy: boolean;
  /** 它已经跑了几把 —— 用来做「跑够多少把换一台」，防的是常驻环境慢慢涨内存 */
  runs: number;
}

const workerPool = new Map<string, PooledWorker>();
/** 一台 worker 跑这么多把之后换掉 */
const MAX_RUNS_PER_WORKER = 40;

function newWorker(): Worker {
  return new Worker(path.join(__dirname, 'ptc-worker.js'), {
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
}

/**
 * 取一台 worker。空串 ownerId = 一把一清（不进池，跟从前一模一样）。
 *
 * `reusable` 说的是「这一台跑完能不能放回池里」：只有当它就是池里那个槽位的
 * 那一台时才算数。同一持有者并发时另开的那台是临时的，跑完必须拆掉。
 */
function acquireWorker(ownerId: string): { worker: Worker; reusable: boolean } {
  if (!ownerId) return { worker: newWorker(), reusable: false };
  const pooled = workerPool.get(ownerId);
  if (pooled && !pooled.busy && pooled.runs < MAX_RUNS_PER_WORKER) {
    pooled.busy = true;
    pooled.runs += 1;
    return { worker: pooled.worker, reusable: true };
  }
  // 槽位空着但跑够把数了：换一台新的，旧的收掉
  if (pooled && !pooled.busy) {
    workerPool.delete(ownerId);
    try { void pooled.worker.terminate(); } catch { /* 早就没了 */ }
  }
  const worker = newWorker();
  /* 槽位被占着（并发）时这一台只是临时的，不许占坑；其余情况它就是槽位本身 */
  const reusable = !pooled || !pooled.busy;
  if (reusable) workerPool.set(ownerId, { worker, busy: true, runs: 1 });
  return { worker, reusable };
}

/** 这一台已经不可信（崩了、被掐了）：从池里摘掉，terminate 由调用方做 */
function dropWorker(ownerId: string, worker: Worker): void {
  const pooled = ownerId ? workerPool.get(ownerId) : undefined;
  if (pooled && pooled.worker === worker) workerPool.delete(ownerId);
}

/** 这一把跑完之后：还能用就放回去，不能用了就收掉 */
function releaseWorker(ownerId: string, worker: Worker, reusable: boolean): void {
  const pooled = ownerId ? workerPool.get(ownerId) : undefined;
  if (pooled && pooled.worker === worker && reusable) {
    pooled.busy = false;
    return;
  }
  if (pooled && pooled.worker === worker) workerPool.delete(ownerId);
  try { void worker.terminate(); } catch { /* 早就没了 */ }
}

/** 收掉某个持有者的常驻环境 —— 面板关了、会话结束、上下文清空时调它 */
export function releaseRunCodeRuntime(ownerId: string): void {
  const key = String(ownerId || '');
  const pooled = key ? workerPool.get(key) : undefined;
  if (!pooled) return;
  workerPool.delete(key);
  try { void pooled.worker.terminate(); } catch { /* 早就没了 */ }
}

/** 收掉所有常驻环境（进程退出、切工作区时调） */
export function releaseAllRunCodeRuntimes(): void {
  for (const key of [...workerPool.keys()]) releaseRunCodeRuntime(key);
}

/**
 * 工作线程隔离阻塞，不是第三方代码的安全沙箱。
 *
 * `ownerId` 传同一个值 = 接着用上一次那个环境（let/const/函数声明都还在）；
 * 不传或传空 = 一把一清，跟从前一样。
 */
export async function executeRunCode(
  code: string,
  rawRunner: (name: string, args: any, signal?: AbortSignal) => Promise<string>,
  onSubTool?: (name: string, args: any, result: string) => void,
  maxSubCalls = 50,
  allowedTools?: Set<string>,
  signal?: AbortSignal,
  timeoutMs = 120_000,
  /** 常驻环境的持有者（一块面板一个）。空串 = 一把一清，跟从前一样 */
  ownerId = '',
): Promise<PtcRunResult> {
  const subCalls: { name: string; args: any; result: string }[] = [];
  const filesWritten: string[] = [];
  signal?.throwIfAborted();
  const ctrl = new AbortController();
  const runtime = acquireWorker(String(ownerId || ''));
  const worker = runtime.worker;
  /** 这一把的编号：worker 复用之后，回来的消息得认得出是哪一把的 */
  const runId = 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  let calls = 0;
  let queue = Promise.resolve();
  let callError = '';
  const done = await new Promise<{ value?: unknown; error?: string; logs?: string[] }>((resolve, reject) => {
    let settled = false;
    const finish = (value?: { value?: unknown; error?: string; logs?: string[] }, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      /* 只有「这一台已经不可信」时才真拆掉它；正常收工的那台要留在池里给下一把用 */
      if (killWorker) {
        dropWorker(String(ownerId || ''), worker);
        void worker.terminate();
      } else {
        releaseWorker(String(ownerId || ''), worker, runtime.reusable);
      }
      if (error) reject(error);
      else resolve(value!);
    };
    /** 这一台还能不能留给下一把 —— 被掐断、崩掉、超时的都不行 */
    let killWorker = false;
    const onAbort = () => {
      killWorker = true;
      ctrl.abort(signal?.reason);
      finish(undefined, signal?.reason || new Error('这一轮已停止'));
    };
    /**
     * 看门狗**可停表**：它算的是「工作线程自己在算」的时间，
     * 不含「宿主在替它等一个子工具」的时间。
     *
     * 为什么必须这样：天生该长跑的子工具不少 —— 等人回答问题、跑一条长命令、出图……
     * 拿总墙钟去掐，掐掉的是**正在正常干活的那些调用**；而真正的死循环在 worker 里，
     * 表一直走着，照旧掐得住。这一层从前就是这么把一次提问掐没的。
     */
    let timer: NodeJS.Timeout | undefined;
    const stopTimer = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
    };
    const armTimer = () => {
      stopTimer();
      timer = setTimeout(() => {
        const error = new Error('[TOOL_TIMEOUT] run_code 执行超时');
        ctrl.abort(error);
        /* 超时的那台已经不可信：不许再放回池里给下一把用 */
        killWorker = true;
        finish({ error: error.message });
      }, timeoutMs);
    };
    armTimer();
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('error', (error) => { ctrl.abort(error); finish({ error: error.message }); });
    worker.on('exit', (code) => {
      if (!settled) {
        const error = new Error(`run_code 工作线程提前退出（${code}）`);
        killWorker = true;
        ctrl.abort(error);
        finish({ error: error.message });
      }
    });
    worker.on('message', (message) => {
      if (settled) return;
      /* 常驻 worker 会带回上一把的残留消息，只认这一把的 id */
      if (message.run !== runId) return;
      if (message.type === 'done') {
        void queue.then(() => finish(message));
        return;
      }
      if (message.type !== 'call') return;
      const { name, args, id } = message;
      const denied = allowedTools && !allowedTools.has(name);
      const overLimit = calls >= maxSubCalls;
      if (denied || overLimit) {
        const error = denied ? `工具 ${name} 不在当前面板/员工授权的工具套件中`
          : `达到单次 run_code 的最大工具调用上限 (${maxSubCalls} 次)`;
        callError ||= error;
        worker.postMessage({ type: 'callResult', id, error });
        return;
      }
      calls += 1;
      queue = queue.then(async () => {
        /*
         * 宿主替它跑子工具的这段时间**停表** —— 见上面 armTimer 那段：
         * 这段时间花多久由子工具自己说了算（它有自己的 timeoutMs），
         * 不算进 run_code 的墙钟里。跑完接着计时，防的还是 worker 自己转死。
         */
        stopTimer();
        try {
          ctrl.signal.throwIfAborted();
          const result = await rawRunner(name, args, ctrl.signal);
          ctrl.signal.throwIfAborted();
          subCalls.push({ name, args, result });
          if (name === 'write_file' && args?.path && /^已写入 /.test(result)) filesWritten.push(String(args.path));
          onSubTool?.(name, args, result);
          let value: unknown = result;
          try { value = JSON.parse(result); } catch { /* 字符串结果沿用原文 */ }
          if (!settled) worker.postMessage({ type: 'callResult', id, value });
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          callError ||= text;
          if (!settled) worker.postMessage({ type: 'callResult', id, error: text });
        }
      });
    });
    /* 常驻 worker 没有 workerData 可用：这一把的代码得靠消息送进去，worker 收到才开始跑。
       不发这一条，worker 就一直闲着 —— 外面只能等到超时（这正是这次卡死的根）。 */
    try {
      worker.postMessage({ type: 'run', id: runId, code, timeoutMs });
    } catch (error) {
      killWorker = true;
      finish(undefined, error);
    }
  });
  signal?.throwIfAborted();
  const parts = done.logs || [];
  if (done.value !== undefined) parts.push(typeof done.value === 'object' ? JSON.stringify(done.value, null, 2) : String(done.value));
  if (!parts.length) parts.push(...subCalls.map((call) => `${call.name}:\n${call.result}`));
  if (done.error || callError) parts.push(`执行出错: ${done.error || callError}`);
  if (!parts.length) parts.push('[执行完成，未调用工具，也没有输出]');
  const seeTags = subCalls.flatMap((call) => Array.from(call.result.matchAll(/\[\[see:\s*([^\n\]]+?)\]\]/gi), (match) => match[0]));
  parts.push(...new Set(seeTags));
  return { output: parts.join('\n\n').trim(), subCalls, filesWritten };
}
