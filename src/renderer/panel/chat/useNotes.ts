import type { PanelNote } from '../../../shared/types';
import { usePanelEntries } from './usePanelEntries';

const DIR = '.ensoul/state/notes';

/**
 * 挑出这个面板文件里的那几条。文件坏了、结构不对就当没有，别把面板弄崩。
 *
 * 一条便签 = 用户那句话 + 它下一轮回答里标出来的几条（marks）。老结构（扁平的
 * user/assistant 两行）认不出来就跳过 —— 插件在头一回启动时已经把它迁成新结构了。
 */
function pick(text: string): PanelNote[] {
  try {
    const list = JSON.parse(text);
    if (!Array.isArray(list)) return [];
    return list
      .filter((n: any) => n && typeof n.text === 'string' && n.text)
      .map((n: any) => ({
        at: Number(n.at) || 0,
        text: n.text as string,
        marks: Array.isArray(n.marks) ? n.marks.filter((m: any) => typeof m === 'string' && m) : [],
      }));
  } catch {
    return [];
  }
}

export function useNotes(panelId: string): PanelNote[] {
  return usePanelEntries(DIR, panelId, pick);
}
