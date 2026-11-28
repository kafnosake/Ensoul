import { t } from '../shared/i18n';

/** Electron 请求与进程内测试共用处理器。单向窗口事件只交给 Electron。 */
export type RpcFn = (event: any, ...args: any[]) => any;

/** 通道名 → 能力实现 */
const table = new Map<string, RpcFn>();

export function rpcChannels(): string[] {
  return [...table.keys()].sort();
}

export function rpcCount(): number {
  return table.size;
}

export function rpcPick(channel: string): RpcFn | undefined {
  return table.get(channel);
}

export async function rpcCall(channel: string, args: any[], event: any = null): Promise<any> {
  const fn = table.get(channel);
  if (!fn) throw new Error(`没有这条能力：${channel}`);
  return await fn(event, ...args);
}

export type InvocationSource = 'native' | 'rpc';
type SourcedHandler = (source: InvocationSource, event: any, ...args: any[]) => any;

export interface RpcIpcMain {
  handle(channel: string, fn: RpcFn): RpcIpcMain;
  handleWithSource(channel: string, fn: SourcedHandler): RpcIpcMain;
  handleOnce(channel: string, fn: RpcFn): RpcIpcMain;
  removeHandler(channel: string): RpcIpcMain;
  on(channel: string, fn: (...args: any[]) => void): RpcIpcMain;
  once(channel: string, fn: (...args: any[]) => void): RpcIpcMain;
}

export function wrapIpcMain(real: any): RpcIpcMain {
  if (!real || typeof real.handle !== 'function') {
    throw new Error(t('wrapIpcMain 拿到的东西不像 ipcMain —— 检查 electron 版本或 import'));
  }

  const register = (channel: string, native: RpcFn, remote: RpcFn) => {
    real.handle(channel, native);
    table.set(channel, remote);
  };

  const wrapped: RpcIpcMain = {
    handle(channel: string, fn: RpcFn) {
      register(channel, fn, fn);
      return wrapped;
    },

    handleWithSource(channel: string, fn: SourcedHandler) {
      register(channel, (event, ...args) => fn('native', event, ...args), (event, ...args) => fn('rpc', event, ...args));
      return wrapped;
    },

    handleOnce(channel: string, fn: RpcFn) {
      // 任一入口领取时先从两端撤下；旧引用不能消费后来重新登记的同名通道。
      const once: RpcFn = (event, ...args) => {
        if (table.get(channel) !== once) throw new Error(`没有这条能力：${channel}`);
        wrapped.removeHandler(channel);
        return fn(event, ...args);
      };
      return wrapped.handle(channel, once);
    },

    removeHandler(channel: string) {
      real.removeHandler(channel);
      table.delete(channel);
      return wrapped;
    },

    on(channel: string, fn: RpcFn) {
      real.on(channel, fn);
      return wrapped;
    },

    once(channel: string, fn: (...args: any[]) => void) {
      real.once(channel, fn);
      return wrapped;
    },
  };

  // 剩下的方法一律照抄，不改行为 —— 用不到，但缺了会让替换变成"悄悄少了个功能"
  for (const name of ['off', 'addListener', 'removeListener', 'removeAllListeners', 'prependListener', 'prependOnceListener', 'emit', 'listenerCount', 'listeners', 'eventNames', 'setMaxListeners', 'getMaxListeners']) {
    const original = real[name];
    if (typeof original !== 'function') continue;
    (wrapped as any)[name] = (...args: any[]) => {
      const r = original.apply(real, args);
      // EventEmitter 那些链式方法返回 this，得还回包装后的对象
      return r === real ? wrapped : r;
    };
  }

  return wrapped;
}
