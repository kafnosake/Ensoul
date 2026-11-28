/**
 * 渲染层的语言入口 —— 界面各处只认这一个。
 *
 * 三件事必须一起发生，缺一个就会出现"界面英文了、日期还是中式"这种半截状态：
 *   · 文案（t）
 *   · 日期/时间的格式化标签（localeTag，见 shared/i18n 的 fmtTime/fmtDate）
 *   · html lang 属性（无障碍与 CSS 断行要用）
 *
 * 存储走**主进程**（api.ui.getLang / setLang）：语言还要决定助手回话的语言和插件
 * 声明里的名字，那些在主进程和插件里 —— 只存 localStorage 的话它们看不见。
 * localStorage 也留一份：index.html 要在第一帧之前把 html lang 贴对，那时还没有 IPC。
 */

import { getLang, isLang, onLang, setLangValue, localeTag, t, fmtTime, fmtDate, LANGS, type Lang } from '../../shared/i18n';
import React from 'react';
import { api } from './api';

export const K_LANG = 'ensoul.lang';

export { t, localeTag, fmtTime, fmtDate, LANGS, onLang, getLang };
export type { Lang };

function apply(lang: Lang): void {
  setLangValue(lang, true);
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.documentElement.dataset.lang = lang;
}

// 内置面板在模块顶层取词，首帧须同步设置语言。随后再从主进程校正。
function initialLang(): Lang {
  try {
    const cached = localStorage.getItem(K_LANG);
    return isLang(cached) ? cached : 'zh';
  } catch {
    return 'zh';
  }
}
apply(initialLang());

let revision = 0;
function remember(next: Lang) {
  try {
    localStorage.setItem(K_LANG, next);
  } catch {
    // 存储不可写时，本窗口仍然使用用户选的语言。
  }
  apply(next);
}

api?.ui?.onLang?.(next => {
  if (!isLang(next)) return;
  revision++;
  if (next !== getLang()) remember(next);
});

/** 启动时校正一次。等待期间用户或其它窗口的更新优先。 */
export async function initLang(): Promise<Lang> {
  const atRequest = revision;
  try {
    const saved = await api.ui.getLang();
    if (revision === atRequest && isLang(saved) && saved !== getLang()) remember(saved);
  } catch {
    // 没有收到主进程回复时沿用当前窗口的语言。
  }
  return getLang();
}

export async function setLang(next: Lang): Promise<void> {
  revision++;
  remember(next);
  try {
    await api.ui.setLang(next);
  } catch {
    // 本窗口已更新。下次启动时仍可从主进程校正。
  }
}

/**
 * 语言一变就重画这块组件。
 *
 * 为什么要订阅：组件里取过的词都进了各自的渲染结果，光把词典换掉界面不会动 —— 不订阅的话，
 * 切语言要等到下一次交互才换字，看着像没生效。
 *
 * 用法：const { t: tr } = useLang(); —— 把 t 改名成 tr。
 * 组件里常有个叫 t 的局部变量（list.map((t) => …)），那会遮住取词函数；源码里读着没问题，
 * 压缩后调用点成了 s(...)，上屏就是白屏（见 vite.config.ts 那段）。改名躲开。
 */
export function useLang() {
  const [lang, setLang] = React.useState(getLang());
  React.useEffect(() => onLang((l) => setLang(l)), []);
  return { lang, t };
}
