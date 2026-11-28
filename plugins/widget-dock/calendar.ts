/**
 * 桌面日历（desktop-ui 的 calendar）月视图状态 —— 纯逻辑，不碰 React / DOM / 系统时钟。
 *
 * 为什么从 panel.tsx 里抽出来：月视图原先只有一个 useState，挂载时 new Date() 定死；
 * 之后 useNow(60000) 只管「今天」的高亮 —— 跨月了今天会跳，月视图却还停在上个月。
 * 桌面组件常驻一整天是常态，正好踩这一脚。而且原来判「是不是别的月」只比
 * `date.getMonth() !== month.getMonth()`，跨年时同月号（12 月 vs 去年 12 月）会误判，
 * 于是把相邻月份的日期当成当月。
 *
 * 这里把「跟随本月 / 手动浏览」做成一枚小状态机，时间一律由外面喂进来（now 参数）：
 * 跨月、跨年、休眠恢复都能用注入的假时钟跑断言，不依赖机器真实的系统时间。
 *
 *   { mode: 'follow' | 'manual', manualMonth: Date, selected: string }
 *   · follow —— 可见月份 = now 所在的那个月，每次渲染重算，跨月自动跟上；
 *   · manual —— 可见月份钉在 manualMonth，用户翻到哪个月就是哪个月，跨月不动；
 *   · selected —— 只由用户点日期改。today 标记永远不写它，两者不混用。
 */

export type CalendarMode = 'follow' | 'manual';

export interface CalendarState {
  /** 跟随当前本地月份 / 用户手动翻到的那个月 */
  mode: CalendarMode;
  /** 手动浏览时钉住的月份（一律是该月一号） */
  manualMonth: Date;
  /** 用户显式选中的日期键，与「今天」标记互不相干 */
  selected: string;
}

/** 该月一号零时（本地时区）。 */
export function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

/** 一个日期的身份键（丢掉时分秒）。 */
export function keyOf(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** 是不是同一个年月 —— 不能只比 getMonth()：今年 12 月和去年 12 月同号。 */
export function sameMonth(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

/** 首次打开：跟随模式，选中今天（选中是快照，不会随「今天」走）。 */
export function createCalendarState(now: Date, selected: string = keyOf(now)): CalendarState {
  return { mode: 'follow', manualMonth: startOfMonth(now), selected };
}

/** 此刻该显示哪个月：跟随模式由 now 推导，手动模式钉在 manualMonth。 */
export function visibleMonth(state: CalendarState, now: Date): Date {
  return state.mode === 'follow' ? startOfMonth(now) : startOfMonth(state.manualMonth);
}

/** 「今天」的身份键。 */
export function todayKey(now: Date): string {
  return keyOf(now);
}

/** 上一月 / 下一月：基准是此刻屏幕上那个月，翻一下就进手动浏览。 */
export function shiftMonth(state: CalendarState, offset: number, now: Date): CalendarState {
  const base = visibleMonth(state, now);
  return { ...state, mode: 'manual', manualMonth: new Date(base.getFullYear(), base.getMonth() + offset, 1) };
}

/** 点月标题「回到本月」：恢复跟随；manualMonth 顺手拉回本月，免得下次翻页从旧月份起算。 */
export function backToThisMonth(state: CalendarState, now: Date): CalendarState {
  return { ...state, mode: 'follow', manualMonth: startOfMonth(now) };
}

/** 点某一天：只改 selected。 */
export function selectDate(state: CalendarState, date: Date): CalendarState {
  return { ...state, selected: keyOf(date) };
}

/** 42 格：从可见月所在周的第一天起算，含前后补齐的相邻月日期。 */
export function calendarDays(month: Date, weekStart: number): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1 - (month.getDay() - weekStart + 7) % 7);
  return Array.from({ length: 42 }, (_, i) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + i));
}
