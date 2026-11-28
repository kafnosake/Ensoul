import React, { useRef, useState } from 'react';
import { api } from '../../core/api';
import type { PluginStatusMenu } from '../../../shared/types';
import { t } from '../../core/i18n';
import { errText } from './outboxEdit';

/**
 * 会话框顶上那一块插件状态（git 分支、目标项目……）。
 *
 * 声明了 menu 的可以点开一个小下拉 —— git 那种只是块字，目标项目这种要能当场切。
 * 画在这儿、动作回插件的**设置分区那条老路**（ext:sectionAction）：插件只说菜单里有
 * 哪些项，核心只画一次，不新开界面体系、也不多一条 IPC。
 *
 * ── 一次动作**只认回执**，不认"发出去了" ──────────────────────────────
 * 从前这里是：点一下 / 敲回车 → setBusy → await 动作 → **finally 里无条件 setOpen(false)**，
 * 而手动目标那一路更是**先把输入框清空再发**。既不读回执也不接异常，于是插件拒绝、
 * 或者请求根本失败时，用户看到的只是菜单关掉：目标没切，输入框里那句也没了，
 * 想重试还得重新打一遍。
 *
 * 现在收菜单、清草稿**只由回执决定**（见下面 fire / settle 三条结论）：
 *   · 回执明确 ok=true → 清本次草稿、收起菜单；
 *   · 回执 ok=false（插件明确说没干成）→ 留在菜单里、草稿一个字不动，把插件给的原因显示出来；
 *   · Promise 被拒（**可能已经生效、只是回执那一趟没回来**，比如 refresh / 取新内容那半截抛了）
 *     → 先重新读一次当前状态（status 里插件的 on 标记），变了就算生效、没变才算失败；
 *     不盲目重跑一次动作。
 *
 * 执行期间另有一把**同步锁**（inflight ref）：setBusy 是异步的，同一拍里连按两下回车
 * 读到的还是旧的 busy=false —— 那会发两个动作出去。回车与点击都先过这把锁。
 */
export function HeadStatusChip({ s }: {
  s: { id: string; text: string; title?: string; menu?: PluginStatusMenu };
}) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState({ left: 0, top: 0 });
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  /** 上一次动作没成的原因（就显示在菜单里）；空 = 没出事 */
  const [note, setNote] = useState<string>('');
  /** 同步锁：这一下动作还没回来之前，不许再发第二下 */
  const inflight = useRef(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = s.menu;

  if (!menu) return <span className="head-status" title={s.title}>{s.text}</span>;

  const toggle = () => {
    const r = btn.current?.getBoundingClientRect();
    if (r) setAt({ left: r.left, top: r.bottom + 6 });
    setNote('');
    setOpen((v) => !v);
  };

  /** 重读"当前选中的是哪一个" —— 只在结果不明时用（读不到回 null，按"没生效"处理） */
  const reread = async (): Promise<PluginStatusMenu | null> => {
    try {
      const ws = await api.workspace.get();
      for (const list of Object.values(ws.status || {})) {
        const hit = Array.isArray(list) ? list.find((x) => x.id === s.id) : null;
        if (hit && hit.menu) return hit.menu;
      }
    } catch {
      /* 读不到状态就按"没查到"处理，由调用方当成没生效 */
    }
    return null;
  };

  /**
   * 发一次动作，回一句结论。**从不抛出**：拒绝、ok=false 都归成 failed ——
   * 于是不存在"catch 了却照样把菜单关掉"的那条缝。
   */
  const fire = async (action: string, row: string): Promise<FireOutcome> => {
    if (inflight.current) return { kind: 'skipped' };
    inflight.current = true;
    setBusy(true);
    setNote('');
    const before = onFingerprint(menu);
    try {
      const r: ActionReceipt | null = await api.ext.sectionAction(menu.plugin, menu.section, action, row);
      if (r && r.ok === true) return { kind: 'applied' };
      // 业务失败：插件明确说这一下没干成 —— 收菜单就等于瞒着用户
      return { kind: 'failed', reason: (r && (r.error || r.reply)) || t('插件没有确认这次改动已经生效') };
    } catch (e) {
      // 回执那一趟被拒：动作可能已经生效。先重读当前状态再决定，不盲目重跑。
      const fresh = await reread();
      if (fresh && onFingerprint(fresh) !== before) return { kind: 'applied' };
      return { kind: 'failed', reason: errText(e) || t('请求失败，没能确认这次改动是否生效') };
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };

  /** 按结论收尾：**只有 applied 才收菜单、清本次草稿** */
  const settle = (out: FireOutcome, clearDraft = false) => {
    if (out.kind === 'skipped') return;
    if (out.kind === 'applied') {
      if (clearDraft) setDraft('');
      setNote('');
      setOpen(false);
      return;
    }
    setNote(out.reason);
  };

  const manual = menu.manual;

  return (
    <>
      <button
        ref={btn}
        className={'head-status head-status-btn' + (open ? ' is-open' : '')}
        title={s.title}
        onClick={toggle}
      >
        {s.text}
        <span className="hs-caret">▾</span>
      </button>
      {open && (
        <>
          <div className="hs-mask" onClick={() => setOpen(false)} />
          <div className="hs-menu" style={{ left: at.left, top: at.top }}>
            <div className="hs-head">{menu.title || s.text}</div>
            {menu.items.map((it, i) => (
              <button
                key={`${it.action}:${it.row}:${i}`}
                className={'hs-item' + (it.on ? ' is-on' : '')}
                disabled={busy}
                onClick={() => { void fire(it.action, it.row).then((o) => settle(o)); }}
              >
                <span className="hs-item-label">
                  {it.on ? '● ' : ''}
                  {it.label}
                </span>
                {it.desc && <span className="hs-item-desc">{it.desc}</span>}
              </button>
            ))}
            {manual && (
              <div className="hs-manual">
                <input
                  value={draft}
                  placeholder={manual.placeholder || ''}
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    const v = draft.trim();
                    // 空的、或者上一发还没回来 —— 这一下不发（连按两下回车只算一次）
                    if (!v || inflight.current) return;
                    void fire(manual.actionPrefix + v, manual.row).then((o) => settle(o, true));
                  }}
                />
              </div>
            )}
            {note && <div className="hs-note" style={NOTE_STYLE}>{note}</div>}
          </div>
        </>
      )}
    </>
  );
}

/** 主进程 `ext:sectionAction` 的回执（结构沿用现有的：ok / reply / error / view） */
interface ActionReceipt {
  ok?: boolean;
  reply?: string;
  error?: string;
  view?: unknown;
}

/** 一次动作的结论 —— 界面只按这个决定"收不收菜单、清不清草稿" */
type FireOutcome =
  | { kind: 'applied' }
  | { kind: 'failed'; reason: string }
  /** 上一发还没回来，这一下被锁挡住（什么都没发） */
  | { kind: 'skipped' };

/**
 * 菜单里"哪几项此刻是选中的"的指纹。
 *
 * 只回答一个问题：那次**结果不明**的提交到底生效没有 —— 生效了，插件重算出来的
 * on 标记就会变；没变就是没生效。读的是插件的账，不是界面自己的猜测。
 */
function onFingerprint(m: PluginStatusMenu | null | undefined): string {
  if (!m || !Array.isArray(m.items)) return '';
  return m.items
    .filter((it) => it.on)
    .map((it) => `${it.action}\u0001${it.row}`)
    .join('\u0002');
}

/** 没成时那句原因：跟着菜单走，不另开弹层，也不用去动 chat.css */
const NOTE_STYLE: React.CSSProperties = {
  padding: '4px 8px 4px',
  fontSize: 10.5,
  lineHeight: 1.45,
  color: 'var(--danger, #e05353)',
  whiteSpace: 'normal',
  wordBreak: 'break-word',
};
