import * as fs from 'fs';
import type { MentionTarget } from '../shared/types';
import { userDataPath } from './paths';
import type { LoadedPlugins, MentionFn } from './plugins';
import { store } from './store';

function recipients(items: MentionFn[]): MentionTarget[] {
  const out: MentionTarget[] = [];
  for (const fn of items) {
    try {
      const got = fn();
      if (Array.isArray(got)) out.push(...got);
    } catch (e: any) {
      console.error('[人名册] 某个插件登记失败：', e?.message ?? e);
    }
  }
  const seen = new Set<string>();
  return out.filter((m) => {
    if (typeof m?.name !== 'string' || !m.name || typeof m.id !== 'string' || !m.id || (m.kind !== 'dept' && m.kind !== 'preset')) return false;
    const key = `${m.kind}:${m.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

let lastStatusNames: string | undefined;

/** 安装、热加载或停用插件时发布同一批界面声明。处理函数留在主进程。 */
export function publishPluginViews({ status, commands, mentions }: LoadedPlugins): void {
  const names = status.map(item => item.id).join(', ');
  if (names !== lastStatusNames) {
    lastStatusNames = names;
    try {
      fs.appendFileSync(userDataPath('plugins.log'), `[${new Date().toISOString()}] 状态部件 ${status.length} 个：${names || '（无）'}\n`);
    } catch { /* 日志失败不影响加载。 */ }
  }

  store.setStatusSource(panelId => status.flatMap(item => {
    try {
      const text = item.text(panelId, null);
      if (!text) return [];
      return [{
        id: item.id, slot: item.slot === 'head' ? 'head' : 'composer', text,
        title: item.title?.(panelId, null), menu: item.menu?.(panelId, null) || undefined,
      }];
    } catch {
      return [];
    }
  }));
  store.setCommandSource(() => commands.map(({ id, label, hint }) => ({ id, label, hint })));
  store.setMentionSource(() => recipients(mentions));
}
