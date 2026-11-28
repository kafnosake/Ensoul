/**
 * 拖右栏宽度期间，把**会话列宽**钉在按下那一刻的值 —— 让拖动丝滑，而布局仍然真实跟手。
 *
 * ── 这治的是什么 ────────────────────────────────────────────────────────
 *
 * 拖动右栏时，面板本身要跟着变宽变窄（这是要的，边界必须跟手）。可会话列宽
 * `--col-w` 里含一项 `calc(100% - 44px)`：容器一变，列宽就跟着变，**屏幕上每一条
 * 消息都要重新折行一次**。884 条消息 × 每秒上百帧 = 拖一下卡成幻灯片。
 *
 * 钉住之后：拖动中只有右栏在动，消息保持原折行，一个字都不重排；
 * 松手撤钉，按最终宽度重排**一次**。
 *
 * ── 为什么这次不会重演 `--col-w-pin` 那次事故 ────────────────────────────
 *
 * 老版本把钉子写成行内变量，却只在 `pointerup` 上撤 —— pointerup 太容易丢
 * （鼠标滑出窗口、被系统抢焦点、pointercancel），一丢就永久钉死：容器后来变窄，
 * 列还按老宽度排版，输入框被挤出可视区。
 *
 * 现在四道兜底：
 *   · `pointerup` / `pointercancel` / `blur` 都撤；
 *   · 每次按下**先清一次**上一轮的残留 —— 就算某次真的全丢了，下一次按下也会抹掉；
 *   · `clamp()` 每帧把钉子夹进容器当前可用宽度，钉子再歪也溢不出去。
 *
 * ── 为什么还要 clamp ────────────────────────────────────────────────────
 *
 * 钉子是不动的像素值，而容器在动。右栏一路拖到很宽时，会话区可能比钉子还窄，
 * 那时列会捅出容器、右边被裁。clamp() 在那种情况下把钉子压到可用宽度上
 * —— 只有真的挤到极限才会重新折行，正常拖动范围里一次都不会触发。
 */

import { zoomScale } from './zoom-space';

export type ColPin = {
  /** 撤钉（幂等） */
  release(): void;
  /**
   * 把钉子夹进「容器可用宽度」。
   * @param avail 这一列最多能有多宽（面板内部 px）
   */
  clamp(avail: number): void;
};

/** 列两边至少留的留白（跟 chat.css 的 44px、constants 的 SESSION_GUTTER 同源） */
const GUTTER = 22;

export function pinCol(shell: HTMLElement): ColPin {
  const docks = Array.from(shell.querySelectorAll<HTMLElement>('.chatdock'));
  const pins: { dock: HTMLElement; max: number; wrote: number }[] = [];

  for (const d of docks) {
    // 先清残留：上一次万一没撤干净，留着就等于把列宽钉在错的数上
    d.style.removeProperty('--col-w-pin');
    const log = d.querySelector<HTMLElement>('.dock-log');
    if (!log) continue;
    const k = zoomScale(d) || 1;
    // 量的是**此刻眼见的那一列**（可能已经被 calc 夹过），钉的就是它
    const w = Math.round(log.getBoundingClientRect().width / k);
    if (!w) continue;
    d.style.setProperty('--col-w-pin', `${w}px`);
    pins.push({ dock: d, max: w, wrote: w });
  }
  if (!pins.length) return { release() {}, clamp() {} };

  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    for (const p of pins) p.dock.style.removeProperty('--col-w-pin');
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
    window.removeEventListener('blur', release);
  };

  /**
   * 只在「可用宽度比钉子还窄」时才动 —— 也就是右栏快拖到极限的那一小段。
   * 其余时候一个字都不写，拖动全程零额外样式计算。
   */
  const clamp = (avail: number) => {
    if (done) return;
    const room = Math.floor(avail - GUTTER * 2);
    if (room <= 0) return;
    for (const p of pins) {
      const want = p.max < room ? p.max : room;
      // 值没变就别写 —— 往 style 里写同一个值也会让浏览器重新算一次这条自定义属性
      if (want === p.wrote) continue;
      p.wrote = want;
      p.dock.style.setProperty('--col-w-pin', `${want}px`);
    }
  };

  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', release);
  return { release, clamp };
}
