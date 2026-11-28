import React from 'react';
import { t } from '../../shared/i18n';
import type { MentionTarget } from '../../shared/types';
import { AnchoredPopover } from '../ui/popover';
import type { PanelCandidate } from './mention-filter';

/*
 * 这里只管**画**：名单上出现哪几条由 `mention-filter.ts` 算（它才是唯一真源，
 * 而且是纯数据 —— 单测直接啃那个文件，不用把 React 拖进来）。
 */

/**
 * 输入框里那两个**触发键**的名单浮层 —— `#` 挑面板，`@` 挑人。
 *
 * 两件事本来就不一样，所以长相也得不一样：
 *   · `#` 是"我说的是**哪一块**面板" —— 给模型补一份那块面板的事实（种类/位置/规格/最近几句），
 *     它才知道"改那个"里的"那个"是谁。
 *   · `@` 是"这活**交给谁**干" —— 部门（dispatch）或分身预设。核心把那句话翻译成一段明确的
 *     派活指令（见 index.ts 的 agentMentionBlock），模型照着调 dispatch / subagent_run。
 *
 * 名单都是**这一刻真能选的**：面板取停靠树/浮窗/挂件里真开着的；那一路取插件现算的那份
 * （`ws.mentionables`，dispatch 报编制里的部门、subagent 报自己那三套预设）。
 *
 * 走锚点浮层（见 ui/popover.tsx）：就地 absolute 会被面板里那些 `overflow:hidden` 裁掉，
 * 被裁的那块收不到指针事件 —— 指针一移出去就把整个名单关掉。
 */

/** 一行：左边图标、中间名字、右边灰字（`#` 用 kind，`@` 用 group） */
function Row({
  icon,
  name,
  right,
  tag,
  selected,
  onPick,
}: {
  icon: string;
  name: string;
  right?: string;
  tag?: string;
  selected: boolean;
  onPick(): void;
}) {
  return (
    <button
      className={`rp-row${selected ? ' is-sel' : ''}`}
      onMouseDown={e => { if (e.button === 0) e.preventDefault(); }}
      onClick={onPick}
    >
      <span className="rp-icon">{icon}</span>
      <span className="rp-name">{name}</span>
      {tag && <span className="pp-tag">{tag}</span>}
      {right && <span className="pp-kind">{right}</span>}
    </button>
  );
}

export function MentionPicker({
  mode,
  anchor,
  panels,
  agents,
  sel,
  onPickPanel,
  onPickAgent,
  onClose,
}: {
  mode: 'panel' | 'agent';
  anchor: HTMLElement | null | React.RefObject<HTMLElement | null>;
  panels: PanelCandidate[];
  agents: MentionTarget[];
  /** 键盘选中的那一行（↑↓ 在输入框里按，这里只负责画） */
  sel: number;
  onPickPanel(item: PanelCandidate): void;
  onPickAgent(item: MentionTarget): void;
  onClose(): void;
}) {
  const list = mode === 'panel' ? panels : agents;
  return (
    <AnchoredPopover anchor={anchor} className="ref-picker mention-picker" width={mode === 'panel' ? 300 : 320} onClose={onClose}>
      <div className="rp-head">
        <span>
          {mode === 'panel'
            ? t('# 选面板 — ↑↓ 选，回车插入（可打拼音或首字母）')
            : t('@ 选派活的那一路 — ↑↓ 选，回车插入（可打拼音或首字母）')}
        </span>
        <span className="rp-dir">{t('{n} 项', { n: list.length })}</span>
      </div>
      <div className="rp-list">
        {list.length === 0 && (
          <div className="pp-empty">
            {mode === 'panel'
              ? t('没有匹配的面板（这里只列真开着的）')
              : t('没有匹配的部门或预设（部门来自编制，预设就那三套）')}
          </div>
        )}
        {mode === 'panel'
          ? panels.slice(0, 80).map((it, i) => (
              <Row
                key={it.id}
                icon="▣"
                name={it.title || t('没名字的面板')}
                tag={it.self ? t('自己') : undefined}
                right={it.kind || undefined}
                selected={i === sel}
                onPick={() => onPickPanel(it)}
              />
            ))
          : agents.slice(0, 80).map((it, i) => (
              <Row
                key={`${it.kind}:${it.id}`}
                icon={it.kind === 'dept' ? '☰' : '⚙'}
                name={it.name}
                tag={it.kind === 'dept' ? t('部门') : t('预设')}
                right={it.group || undefined}
                selected={i === sel}
                onPick={() => onPickAgent(it)}
              />
            ))}
      </div>
    </AnchoredPopover>
  );
}
