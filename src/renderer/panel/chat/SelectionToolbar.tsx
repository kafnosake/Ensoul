import React, { useState } from 'react';
import { IconCheck, IconCopy, IconHighlight, IconQuote } from '../../ui/icons';
import { t } from '../../core/i18n';

export interface SelectionPos {
  x: number;
  y: number;
  selectedText: string;
  msgId?: string;
  /** 选区起点在该条消息 .msg-body 文本里的绝对偏移 / 长度 —— 只用于本地标记落库 */
  start?: number;
  len?: number;
  /** 选区与已有高亮相交 → 浮窗按钮显示「取消标记」 */
  isMarked?: boolean;
  /** 与选区相交的已有高亮 id（取消标记用） */
  hlIds?: string[];
  range?: Range;
}

/**
 * 复制那一格的三态：
 *   idle  —— 还没按 / 按了在等回执
 *   done  —— 系统剪贴板确认写进去了，才显示「已复制」并收浮窗
 *   failed—— API 不存在或写入被拒，显示「复制失败，可重试」，**浮窗不关、选区不动**
 *
 * 从前这里没有回执：`onCopy` 返回 void，按一下无条件 setCopied(true) 再 600ms 关闭 ——
 * 剪贴板其实没写进去时，用户看到「已复制」、下次粘贴还是旧内容。现在 onCopy 必须回 Promise<boolean>。
 */
type CopyState = 'idle' | 'done' | 'failed';

interface SelectionCopy {
  pos: SelectionPos;
  pending: boolean;
  timer?: number;
}

export function SelectionToolbar({
  pos,
  onQuote,
  onCopy,
  onHighlight,
  onClose,
}: {
  pos: SelectionPos;
  onQuote: (text: string) => void;
  /** 真把文字写进系统剪贴板了吗 —— 只认这个结论，不认"点了按钮" */
  onCopy: (text: string) => Promise<boolean>;
  onHighlight: (pos: SelectionPos) => void;
  onClose: () => void;
}) {
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const liveCopy = React.useRef<SelectionCopy | null>(null);
  React.useLayoutEffect(() => {
    const attempt: SelectionCopy = { pos, pending: false };
    liveCopy.current = attempt;
    setCopyState('idle');
    return () => {
      liveCopy.current = null;
      if (attempt.timer !== undefined) window.clearTimeout(attempt.timer);
    };
  }, [pos]);

  // 坐标边界防溢出
  const toolbarWidth = copyState === 'failed' ? 262 : pos.isMarked ? 210 : 190;
  const toolbarHeight = 36;
  const clampedX = Math.max(8, Math.min(pos.x, window.innerWidth - toolbarWidth - 12));
  let clampedY = pos.y + 4;
  if (clampedY + toolbarHeight > window.innerHeight - 10) {
    clampedY = Math.max(8, pos.y - toolbarHeight - 16);
  }

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    const attempt = liveCopy.current;
    if (!attempt || attempt.pos !== pos || attempt.pending || attempt.timer !== undefined) return;
    attempt.pending = true;
    setCopyState('idle');
    let copied = false;
    try {
      copied = await onCopy(pos.selectedText);
    } catch {
      // 调用方同步抛错或返回拒绝，都留着当前选区供用户重试。
    }
    if (liveCopy.current !== attempt) return;
    attempt.pending = false;
    if (!copied) {
      setCopyState('failed');
      return;
    }
    setCopyState('done');
    attempt.timer = window.setTimeout(() => {
      if (liveCopy.current === attempt) onClose();
    }, 600);
  };

  const handleQuote = (e: React.MouseEvent) => {
    e.stopPropagation();
    onQuote(pos.selectedText);
    onClose();
  };

  const handleHighlight = (e: React.MouseEvent) => {
    e.stopPropagation();
    onHighlight(pos);
    onClose();
  };

  return (
    <div
      className="selection-toolbar"
      style={{ left: clampedX, top: clampedY }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button className="st-btn" onClick={handleQuote} title={t('引用选中文字到输入框')}>
        <IconQuote />
        <span>{t('引用')}</span>
      </button>
      <button
        className={`st-btn${copyState === 'done' ? ' is-copied' : ''}${copyState === 'failed' ? ' is-copy-failed' : ''}`}
        onClick={handleCopy}
        title={copyState === 'failed' ? t('复制失败，可重试') : t('复制选中文本')}
      >
        {copyState === 'done' ? <IconCheck /> : <IconCopy />}
        <span>
          {copyState === 'done' ? t('已复制') : copyState === 'failed' ? t('复制失败，可重试') : t('复制')}
        </span>
      </button>
      <button className="st-btn" onClick={handleHighlight} title={pos.isMarked ? t('取消标记') : t('标记高亮')}>
        <IconHighlight />
        <span>{pos.isMarked ? t('取消标记') : t('标记')}</span>
      </button>
    </div>
  );
}
