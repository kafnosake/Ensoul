/**
 * 界面元素标记层 —— 框一块区域，软件自己把里面的 UI 单元框出来，你点哪个就编哪个号。
 *
 * ## 分工：谁打框、谁点
 *
 * **框是软件打的，不是人打的。** 人的动作只有两下：
 *   ① 按住 Alt 拖出一个范围（告诉它"我要指这一片"）
 *   ② 在这一片里点一下真正想说的东西
 * 中间那一步「把范围拆成一个个具体的 UI 单元」由 marker.ts 的 collect() 算 ——
 * 它按"作者亲手起过名字 / 本身就是控件"来认单元，取最内层，外层容器让位。
 * 所以拖完松手的那一刻，框已经全在那儿了，人不需要再描一遍。
 *
 * ## 为什么框要能点，而不是让用户直接点底下的元素
 *
 * 候选框的矩形**就等于元素自己的矩形**，所以"点框"和"点元素"命中同一块像素。
 * 但走框这条路才挡得住元素自己的 onclick —— 标记模式下点一下按钮不该真的把按钮按下去
 * （那会把界面状态改掉，指认变成破坏）。所以 picked 态里每个框 `pointer-events:auto`，
 * 底下的东西一个都碰不到。
 *
 * ## 坐标系：这里**不需要** zoom-space 换算
 *
 * 覆盖层是 `position:fixed; inset:0`（屏幕单位），`getBoundingClientRect()` 给的也是
 * 屏幕单位 —— 两端同一套，比值天然是 1。面板级缩放那两套单位只在"要把屏幕距离写进
 * 面板内部 px 样式"时才需要换算（见 ui/zoom-space.ts 的判据）。
 *
 * ## 已知边界
 *
 * webview / iframe 里是**另一个文档**：本层只能框到那个容器本身，进不去页面内部。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { workspaceNow } from '../core/useWorkspace';
import { annotGen, openAnnot, waitAnnot } from '../panel/chat/annot-drop';
import { imeOwnsKey } from '../panel/chat/imeKeys';
import { activePanelId, focusedPanelId } from './active-panel';
import { collect, composeMarks, remeasure, type BandRect, type Box, type Candidate } from './marker';

/** 一条已经编上号的标记 */
interface Mark {
  el: Element;
  index: number;
  box: Box;
}

/** 拖出这么小的一下当"单击"，不是框选 —— 免得手抖就清掉刚框好的一片 */
const CLICK_SLOP = 6;
const COMPOSER_INPUT = '.composer > textarea';

function composerPanelId(field: Element | null): string {
  if (!field?.isConnected || !field.getClientRects().length || getComputedStyle(field).visibility !== 'visible') return '';
  return focusedPanelId(field);
}

/** 文件、预览和工具面板也能被标记。接收方必须是本窗里仍然打开的对话。 */
function findReceiver(marks: Mark[], lastInput: Element | null): Element | null {
  const available = [...document.querySelectorAll(COMPOSER_INPUT)]
    .map(field => ({ field, id: composerPanelId(field) }))
    .filter(({ id }) => id && annotGen(id));
  const active = activePanelId();
  const preferred = available.find(({ id }) => id === active) ?? available.find(({ field }) => field === lastInput);
  if (preferred) return preferred.field;
  const marked = new Set(marks.map(({ el }) => focusedPanelId(el)));
  const inMarkedPanels = available.filter(({ id }) => marked.has(id));
  if (inMarkedPanels.length === 1) return inMarkedPanels[0].field;
  return available.length === 1 ? available[0].field : null;
}

function normRect(x1: number, y1: number, x2: number, y2: number): BandRect {
  return {
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    right: Math.max(x1, x2),
    bottom: Math.max(y1, y2),
  };
}

/** 截图失败时仍可插入元素描述。 */
function captureMarks(list: Mark[]): Promise<string> {
  const boxes = list.map(mark => mark.box);
  const left = Math.min(...boxes.map(box => box.left));
  const top = Math.min(...boxes.map(box => box.top));
  const right = Math.max(...boxes.map(box => box.right));
  const bottom = Math.max(...boxes.map(box => box.bottom));
  const pad = 12;
  const rect = {
    x: Math.max(0, Math.floor(left - pad)),
    y: Math.max(0, Math.floor(top - pad)),
    width: Math.min(window.innerWidth, Math.ceil(right - left + pad * 2)),
    height: Math.min(window.innerHeight, Math.ceil(bottom - top + pad * 2)),
  };
  return Promise.resolve().then(() => api.ui.captureRect(rect))
    .then(result => result?.ok && result.file ? result.file : '')
    .catch(() => '');
}

export function MarkerLayer() {
  /** 标记模式开着没有 —— Alt 拖一下就开，Esc 关 */
  const [armed, setArmed] = useState(false);
  /** 正在拖的那个选框（鼠标坐标） */
  const [band, setBand] = useState<BandRect | null>(null);
  const [cands, setCands] = useState<Candidate[]>([]);
  const [marks, setMarks] = useState<Mark[]>([]);
  /** 一句话状态：插进去了 / 没插进去 */
  const [note, setNote] = useState('');
  const [applying, setApplying] = useState(false);
  const pending = useRef<symbol | null>(null);
  /**
   * Alt 此刻按着没有。
   *
   * 框**只在按着 Alt 的时候才吃指针**（见 CSS 的 .is-alt）：不按 Alt 时框整层
   * `pointer-events:none` 穿过去 —— 界面上该点的都能点。不这么分的话，
   * 框一旦画出来就压在底下那排按钮上，"标记"变成了"把界面锁住"。
   */
  const [altHeld, setAltHeld] = useState(false);

  // 标记层的按钮也会接收键盘焦点，保留这次标记期间用户最后编辑的输入框。
  const receiver = useRef<Element | null>(null);
  const lastInput = useRef<Element | null>(null);
  const armedRef = useRef(armed);
  armedRef.current = armed;
  const altRef = useRef(false);
  const dragging = useRef<{ x: number; y: number } | null>(null);
  const marksRef = useRef<Mark[]>(marks);
  marksRef.current = marks;
  const candsRef = useRef<Candidate[]>(cands);
  candsRef.current = cands;

  const close = useCallback(() => {
    pending.current = null;
    receiver.current = null;
    setApplying(false);
    setArmed(false);
    setBand(null);
    setCands([]);
    setMarks([]);
    setNote('');
    dragging.current = null;
  }, []);

  const applyMarks = useCallback(async () => {
    if (pending.current) return;
    const list = marksRef.current.filter(mark => mark.el.isConnected);
    if (!list.length) return;
    const field = receiver.current ?? findReceiver(list, lastInput.current);
    const target = composerPanelId(field);
    const generation = annotGen(target);
    if (!target || !generation) {
      setNote(t('原输入框不可用。打开要接收引用的面板后再试。'));
      return;
    }

    const operation = Symbol();
    pending.current = operation;
    setApplying(true);
    setNote('');
    try {
      const repo = Promise.resolve().then(() => api.workspace.self())
        .then(result => result?.dir || '').catch(() => '');
      // 先截图，标记层仍显示编号和选区。
      const [file, root] = await Promise.all([captureMarks(list), repo]);
      if (pending.current !== operation) return;
      if (annotGen(target) !== generation || composerPanelId(field) !== target) {
        setNote(t('截图时输入框已切换，本次未插入。'));
        return;
      }

      const ws = workspaceNow();
      const panelTitle = (id: string) => ws?.panels[id]?.title || ws?.panels[id]?.kind || '';
      const text = composeMarks(list.map(({ el, index }) => ({ el, index })), panelTitle, root);
      const request = openAnnot(target, { url: file, text, count: list.length }, generation);
      if (!request) {
        setNote(t('输入框还有标注待处理，请稍后再试。'));
        return;
      }
      const receipt = await waitAnnot(request, 2000);
      if (pending.current !== operation) return;
      if (receipt.ok) {
        close();
      } else {
        const reason = receipt.reason === 'stale'
          ? t('截图时输入框已切换，本次未插入。')
          : receipt.reason === 'timeout' || receipt.reason === 'no-window'
            ? t('输入框未接收这份引用。')
            : receipt.reason;
        setNote(reason);
      }
    } catch {
      if (pending.current === operation) setNote(t('未能插入引用，请再试。'));
    } finally {
      if (pending.current === operation) {
        pending.current = null;
        setApplying(false);
      }
    }
  }, [close]);

  /**
   * 鼠标手势。
   *
   * 全部挂在 **window 的捕获阶段**：Alt+拖是要"从元素手里抢走这一下"的 ——
   * 落在按钮上按下就会把按钮按下去，落在文字上就会拉出一片选区。捕获阶段
   * preventDefault + stopPropagation 才拦得住，冒泡阶段太晚。
   *
   * 判据写 `e.altKey` 而不是"记着 Alt 按没按"：Windows 上按一下 Alt 可能先把焦点
   * 送到菜单栏去，keydown 不一定轮得到这里；而指针事件上的 altKey 是同一刻的真值。
   */
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      if (!(e.target instanceof Element) || !e.target.matches(COMPOSER_INPUT)) return;
      lastInput.current = e.target;
      if (armedRef.current) receiver.current = e.target;
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      /*
       * **判据只有 Alt 一条 —— 但"已经在标记里"的情况要分开处理。**
       *
       * 两种情况，动作完全不同：
       *   · 还没框（armed=false）：只有按住 Alt 才起头。不按 Alt = 界面完全正常。
       *   · 已经框好（armed=true）：框是"下一步该点哪儿"的那一层，点框由框自己接
       *     （CSS 里 pointer-events:auto）；而**点在框外**= 这人想回去用界面了 ——
       *     这一下就地退出标记，把点击让给他的目标。框完松手照样能接着点，
       *     想正常用界面就往外点一下，不需要记任何键。
       */
      const inLayer = (e.target as HTMLElement | null)?.closest?.('.ensoul-mark-root');
      if (inLayer) return; // 点框/提示条：交给它们自己

      /*
       * **Alt 优先，永远先判它。**
       *
       * 以前是"框已经画出来了 → 点框外就退出"，结果**连续框选根本做不到**：
       * 想框第二片的时候，这一下按下（还带着 Alt）先被当成"点框外"，标记当场收掉，
       * 于是每轮只能框一次。
       *
       * 现在按一下带上 Alt 就是"我要再框一片" —— 不管已经框了多少，都接着框，
       * 候选累积（同一个元素框两次不重复，见 setCands 那段）。
       * 不带 Alt 才按老规矩：点框外 = 这人想回去用界面了。
       */
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const input = document.activeElement;
        if (input?.matches(COMPOSER_INPUT)) receiver.current = input;
        setArmed(true);
        setNote('');
        dragging.current = { x: e.clientX, y: e.clientY };
        setBand(normRect(e.clientX, e.clientY, e.clientX, e.clientY));
        return;
      }

      if (armedRef.current) {
        // 没按 Alt、又点在框外 —— 退出，并把这一下还给底下的界面
        close();
        return;
      }
    };

    const onMove = (e: PointerEvent) => {
      // Alt 按住没有随时跟着指针更新：Windows 上按 Alt 不一定有 keydown 落到这里，
      // 而指针事件上的 altKey 是同一刻的真值。框能不能点就靠它（见 CSS 的 .is-alt）。
      if (altRef.current !== e.altKey) {
        altRef.current = e.altKey;
        setAltHeld(e.altKey);
      }
      const from = dragging.current;
      if (!from) return;
      e.preventDefault();
      setBand(normRect(from.x, from.y, e.clientX, e.clientY));
    };

    const onUp = (e: PointerEvent) => {
      const from = dragging.current;
      if (!from) return;
      dragging.current = null;
      const sel = normRect(from.x, from.y, e.clientX, e.clientY);
      setBand(null);

      // 几乎没动 = 只是按了一下。不清空已框好的东西，什么都不做
      if (sel.right - sel.left < CLICK_SLOP || sel.bottom - sel.top < CLICK_SLOP) {
        // 这一下连框都没框成：本来就没框到东西的话，整层直接收掉 ——
        // 不然"Alt 点了一下空白"会留下一块没有框、只有提示条的空舞台
        if (!candsRef.current.length && !marksRef.current.length) close();
        return;
      }

      const found = collect(sel);
      /*
       * 这一片里没认出可以单独的东西 —— **当无事发生**。
       *
       * 不摆一句"换个范围再框"的提示：那等于把用户的 Alt 拖拽变成了一个错误，
       * 而他本来只是想看看这儿有什么。框没框出来就什么都不该留下 ——
       * 已经框好/标好的那些照旧留着（这一下是加框，不是重来）。
       */
      if (!found.length) {
        if (!candsRef.current.length && !marksRef.current.length) close();
        return;
      }
      /*
       * **累积，不覆盖。** 连着框几片，就是要把几处东西凑成一组指认 ——
       * 第二片一盖掉第一片，连续框选就没有意义了。
       *
       * 同一个元素被框到两次只留一份（靠 el 引用比较）：两片的边可能都压到它，
       * 位置以最新一次量的为准（元素可能刚被别的框挤动了）。
       */
      setCands((prev) => {
        const seen = new Set(prev.map((c) => c.el));
        const add = found.filter((c) => !seen.has(c.el));
        if (!add.length) return prev.map((c) => ({ el: c.el, rect: remeasure(c.el) }));
        return [...prev, ...add].map((c) => ({ el: c.el, rect: remeasure(c.el) }));
      });
    };

    let composing = false;
    let imeEndedAt = 0;
    const onCompositionStart = () => { composing = true; };
    const onCompositionEnd = () => { composing = false; imeEndedAt = Date.now(); };
    const onKey = (e: KeyboardEvent) => {
      // 跟着 Alt 的按下/抬起切"框吃不吃指针"。keydown 可能来得比 pointer 早，
      // 所以两边都记 —— pointermove 里也会比对一次（见 onMove）。
      if (e.key === 'Alt' || e.altKey) {
        if (!altRef.current) {
          altRef.current = true;
          setAltHeld(true);
        }
      }
      if (composing || imeOwnsKey({ key: e.key, keyCode: e.keyCode, nativeEvent: e }, imeEndedAt)) return;
      if (e.key === 'Escape') {
        if (armedRef.current) close();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === 'Enter'
        && armedRef.current && marksRef.current.length) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) void applyMarks();
      }
    };

    /**
     * 松开 Alt —— 框立刻不再吃指针。
     * 挂 window：焦点在输入框里时事件照样冒到这里，而用户松手那一刻不管焦点在哪都得生效。
     */
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== 'Alt') return;
      altRef.current = false;
      setAltHeld(false);
    };

    /** 窗口失焦（Alt+Tab 切走）时 altKey 不会再变回来 —— 一并松开，别让界面卡在"点不动" */
    const onBlur = () => {
      altRef.current = false;
      setAltHeld(false);
      dragging.current = null;
      setBand(null);
    };

    window.addEventListener('focusin', onFocus, true);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('compositionstart', onCompositionStart, true);
    window.addEventListener('compositionend', onCompositionEnd, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focusin', onFocus, true);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('compositionstart', onCompositionStart, true);
      window.removeEventListener('compositionend', onCompositionEnd, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [applyMarks, close]);

  /** 滚动 / 改窗口大小时重新量：框必须一直贴着元素，否则"点框"点到的就是别处 */
  useEffect(() => {
    if (!armed) return;
    const reflow = () => {
      setCands((prev) => prev.filter((c) => c.el.isConnected).map((c) => ({ el: c.el, rect: remeasure(c.el) })));
      setMarks((prev) =>
        prev.filter((m) => m.el.isConnected).map((m) => ({ ...m, box: remeasure(m.el) })),
      );
    };
    window.addEventListener('scroll', reflow, true);
    window.addEventListener('resize', reflow);
    return () => {
      window.removeEventListener('scroll', reflow, true);
      window.removeEventListener('resize', reflow);
    };
  }, [armed]);

  /** 元素被 React 卸掉了 —— 编号要跟着收回，不然引用里会出现一个已经不存在的目标 */
  useEffect(() => {
    if (!armed) return;
    const timer = setInterval(() => {
      setMarks((prev) => (prev.some((m) => !m.el.isConnected) ? prev.filter((m) => m.el.isConnected) : prev));
    }, 1000);
    return () => clearInterval(timer);
  }, [armed]);

  const toggleMark = (el: Element) => {
    setMarks((prev) => {
      const at = prev.findIndex((m) => m.el === el);
      if (at >= 0) {
        // 取消这一个，后面的号往前挪 —— 引用里的编号必须连续，不然读起来像漏了
        const rest = prev.filter((_, i) => i !== at);
        return rest.map((m, i) => ({ ...m, index: i + 1 }));
      }
      return [...prev, { el, index: prev.length + 1, box: remeasure(el) }];
    });
  };

  if (!armed) return null;

  /*
   * 操作条贴哪儿：**选区（或已标记的框）的右下角**，跟着它走。
   *
   * 不是固定在视口顶上 —— 那一段是系统拖拽区，按钮点不到；而且条贴着自己的框，
   * 眼睛不用来回跳（Snipaste 就是这样）。
   * 下面、右侧放不下时翻到左边 / 上方；都放不下就贴视口边缘（clamp）。
   */
  const anchor = (() => {
    const boxes = marks.length ? marks.map((m) => m.box) : cands.map((c) => c.rect);
    if (!boxes.length) return null;
    return {
      right: Math.max(...boxes.map((b) => b.right)),
      bottom: Math.max(...boxes.map((b) => b.bottom)),
      left: Math.min(...boxes.map((b) => b.left)),
      top: Math.min(...boxes.map((b) => b.top)),
    };
  })();

  const HUD_W = 300;
  const HUD_H = 40;
  const hudStyle: React.CSSProperties = (() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (!anchor) {
      // 还没框到东西：居中偏下，不压顶部拖拽区
      return { left: Math.max(8, (vw - HUD_W) / 2), bottom: 24 };
    }
    // 默认贴在选区的右下角外侧
    let left = anchor.right + 8;
    let top = anchor.bottom + 8;
    if (left + HUD_W > vw - 8) left = anchor.left - HUD_W - 8; // 右边放不下 → 翻到左边
    if (left < 8) left = Math.max(8, Math.min(vw - HUD_W - 8, anchor.left)); // 还是不行 → 贴着选区左边
    if (top + HUD_H > vh - 8) top = anchor.top - HUD_H - 8; // 下面放不下 → 翻到上方
    if (top < 8) top = Math.max(8, vh - HUD_H - 8);
    return { left, top };
  })();

  return (
    <div className={'ensoul-mark-root' + (altHeld ? ' is-alt' : '')}>
      {/* 拖拽中的选框：只是画给人看的，不吃指针 */}
      {band && (
        <div
          className="ensoul-mark-band"
          style={{ left: band.left, top: band.top, width: band.right - band.left, height: band.bottom - band.top }}
        />
      )}

      {/* 候选框：软件自己框出来的那些，点一下就等于指认它 */}
      {cands.map((c, i) => {
        const picked = marks.find((m) => m.el === c.el);
        return (
          <div
            key={`c-${i}`}
            className={'ensoul-mark-box' + (picked ? ' is-picked' : '')}
            style={{ left: c.rect.left, top: c.rect.top, width: c.rect.width, height: c.rect.height }}
            onPointerDown={(e) => {
              // 别让这一下被上面那条"开始新框选"的捕获监听抢走
              e.stopPropagation();
              e.preventDefault();
              toggleMark(c.el);
            }}
            title={t('点一下：把这块编上号（再点一下取消）')}
          >
            {picked && <span className="ensoul-mark-num">{picked.index}</span>}
          </div>
        );
      })}

      {/* 已经编好号、但这一轮框选没覆盖到的（框过之后再滚走的那些）：照样画着 */}
      {marks
        .filter((m) => !cands.some((c) => c.el === m.el))
        .map((m) => (
          <div
            key={`m-${m.index}`}
            className="ensoul-mark-box is-picked"
            style={{ left: m.box.left, top: m.box.top, width: m.box.width, height: m.box.height }}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.preventDefault();
              toggleMark(m.el);
            }}
            title={t('点一下取消这个标记')}
          >
            <span className="ensoul-mark-num">{m.index}</span>
          </div>
        ))}

      {/*
        操作条 —— 贴在**选区右下角**，不是在视口顶上（Snipaste 就是这样）。

        为什么不放顶部：主窗口顶上 46px 是 `.titlebar`，它带 `-webkit-app-region: drag`
        —— 那是**系统级拖拽区**，鼠标事件被系统直接吃掉，DOM 一个都收不到。
        以前就摆在 `top:12px`，于是「插入引用」怎么点都没反应（而框能点，因为框在内容区）。
        现在的落点跟着框选范围走：你框在哪，条就在哪，永远不会遇到拖拽区。

        文字只留最短一句：这一步本来就是在点框，不需要再教怎么写。
      */}
      <div
        className="ensoul-mark-hud"
        style={hudStyle}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <span className="ensoul-mark-hint" role="status">
          {note || (applying ? t('正在插入引用…') : cands.length
            ? t('点框加序号 · Alt 拖可再框一片')
            : t('按住 Alt 拖选范围'))}
        </span>
        {marks.length > 0 && (
          <>
            <span className="ensoul-mark-count">{t('已标记 {n} 个', { n: marks.length })}</span>
            <button className="ensoul-mark-btn is-primary" disabled={applying} onClick={() => void applyMarks()}>
              {t('插入引用')}
            </button>
          </>
        )}
        <button className="ensoul-mark-btn" onClick={close} title={t('退出（Esc）')}>
          {t('退出')}
        </button>
      </div>
    </div>
  );
}
