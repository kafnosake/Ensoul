import { t } from '../shared/i18n';
import { mentionedNames, withoutMentionTags } from '../shared/chat-references';
import type { MentionTarget, Panel } from '../shared/types';
import { runMentionTool } from './agent';
import type { ToolContext } from './plugins';
import { store } from './store';
import * as W from './workspace';

export function describePlace(panelId: string): string {
  const w = store.panel(panelId)?.widget;
  if (w) {
    const bits = [
      t('自己是一扇挂在屏幕上的挂件窗口'),
      Math.round(w.x) + ',' + Math.round(w.y) + "  " + Math.round(w.width) + '×' + Math.round(w.height),
      w.transparent ? t('背景透明') : w.card ? t('近黑卡面') : '',
      w.onTop === false ? t('不置顶') : t('常驻置顶'),
    ].filter(Boolean);
    return bits.join(' · ') + t('（不在停靠树里；收回用 widget_dock action=off）');
  }
  const at = W.findPanel(store.state, panelId);
  if (!at) return t('不在任何停靠位置');
  return at.where === 'main' ? t('主窗口的标签组里') : t('一个独立浮窗里');
}

export function mentionStart(text: string, offset?: number): number {
  return typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? Math.min(text.length, offset) : 0;
}

export function agentMentionTitles(text: string, offset = 0): { depts: string[]; presets: string[] } {
  const { depts, presets } = mentionedNames(text, mentionStart(text, offset));
  return { depts, presets };
}

function resolveRecipient(name: string, kind: MentionTarget['kind'], directory: MentionTarget[]): Recipient {
  const candidates = directory.filter(m => m.kind === kind);
  const id = candidates.find(m => m.id === name);
  if (id) return { target: id };
  const folded = name.toLowerCase();
  const exact = candidates.filter(m => m.name.toLowerCase() === folded);
  const matches = exact.length ? exact : candidates.filter(m => m.name.toLowerCase().startsWith(folded));
  if (matches.length === 1) return { target: matches[0] };
  const error = matches.length > 1
    ? t('「{name}」匹配多个收件人，请使用完整名称或 ID。', { name })
    : kind === 'dept'
      ? t('── 「{name}」：编制里现在没有这个部门，这条没有转出去（可能被撤掉了，或者名字改过了）。', { name })
      : t('── 「{name}」：没有这套预设，这条没有转出去（现在只有 researcher / coder / reviewer）。', { name });
  return { error };
}

function findMentionedPanel(name: string): Panel | undefined {
  const all = Object.values(store.state.panels) as Panel[];
  const placed = W.placedPanelIds(store.state);
  const pick = (list: Panel[]) =>
    list.find((p) => (p.title || '').trim() === name) ||
    list.find((p) => p.id === name) ||
    list.find((p) => (p.title || '').trim().startsWith(name)) ||
    list.find((p) => (p.title || '').trim().toLowerCase() === name.toLowerCase());
  return pick(all.filter((p) => placed.has(p.id))) || pick(all);
}

function recentMentionLines(p: Panel, selfId: string): string {
  if (p.id === selfId) return '';
  const chat = Array.isArray(p.chat) ? p.chat : [];
  const rows: string[] = [];
  for (let i = chat.length - 1; i >= 0 && rows.length < 6; i -= 1) {
    const m = chat[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (m.silent || m.refs || m.ctx) continue;
    const body = String(m.content ?? '').replace(/\s+/g, ' ').trim();
    if (!body) continue;
    rows.unshift(`${m.role === 'user' ? t('用户') : t('它')}：${body.length > 180 ? body.slice(0, 180) + '…' : body}`);
  }
  return rows.length ? t('最近几句：') + '\n' + rows.join('\n') : '';
}

export function panelMentionBlock(titles: string[], selfId: string): string {
  if (!titles.length) return '';
  const parts: string[] = [
    t('【用户点名的面板】这句话里 # 到了下面这几块 —— 他说的「那个 / 它」指的就是它们，不是你自己这一块。'),
  ];
  for (const name of titles) {
    const p = findMentionedPanel(name);
    if (!p) {
      parts.push(t('── 「{name}」：现在没有这么一块面板（可能已经关掉了，或者标题改过了）', { name }));
      continue;
    }
    const specIn = { ...p.spec };
    if (typeof specIn.text === 'string' && specIn.text.length > 400) {
      specIn.text = specIn.text.slice(0, 400) + t('…（共 {n} 字，要看全用 read_file）', { n: specIn.text.length });
    }
    if (typeof specIn.systemPrompt === 'string' && specIn.systemPrompt.trim()) {
      specIn.systemPrompt = t('（{n} 字，略 —— 那是它自己的额外要求）', { n: specIn.systemPrompt.length });
    }
    const tag = p.id === selfId ? t('（就是你自己这一块）') : '';
    parts.push([
      `── 「${(p.title || '').trim() || p.id}」${tag}`,
      `${t('种类：')}${p.kind}   ${t('位置：')}${describePlace(p.id)}`,
      `${t('ID：')}${p.id}`,
      p.file ? `${t('绑定文件：')}${p.file}` : '',
      t('规格：') + JSON.stringify(specIn),
      recentMentionLines(p, selfId),
    ].filter(Boolean).join('\n'));
  }
  return parts.join('\n');
}

type Recipient = { target: MentionTarget } | { error: string };

export function resolveMentions(text: string, offset?: number) {
  const body = String(text || '');
  const start = mentionStart(body, offset);
  const names = mentionedNames(body, start);
  const titles = names.panels;
  const panelIds = [...new Set(titles.map(name => findMentionedPanel(name)?.id).filter((id): id is string => !!id))];
  const recipients: Recipient[] = [];
  const assignees = new Set<string>();
  if (names.depts.length || names.presets.length) {
    // 同一次发送只取一份名册，徽章和实际收件人一致。
    const directory = store.mentionTargets();
    for (const [kind, entries] of [['dept', names.depts], ['preset', names.presets]] as const) {
      for (const name of entries) {
        const recipient = resolveRecipient(name, kind, directory);
        if ('target' in recipient) {
          const key = kind + ':' + recipient.target.id;
          if (assignees.has(key)) continue;
          assignees.add(key);
        }
        recipients.push(recipient);
      }
    }
  }
  return { titles, panelIds, recipients, assignees: [...assignees], start };
}



export async function routeToAssignees(
  text: string,
  mentions: ReturnType<typeof resolveMentions>,
  selfId: string,
  baseCtx: ToolContext,
  userInitiated: boolean,
) {
  // 只去掉输入中的控制标记，拼在前面的卡片和引文照原样交给收件人。
  const instruction = withoutMentionTags(text.slice(mentions.start)).replace(/\s{2,}/g, ' ').trim();
  const task = text.slice(0, mentions.start) + instruction;
  if (!task.trim()) return { ok: false, content: t('这句话里只有点名，没有要办的事 —— 把要他做的事补上再发一次。') };
  /*
   * 同一句话里还 `#` 了某块面板：把那块的事实一起带过去。
   * 收件人不在这个窗口里看着屏幕，只给它一句"改那个"，它只会瞎猜。
   */
  const facts = panelMentionBlock(mentions.titles, selfId);
  const body = facts ? `${facts}\n\n${task}` : task;
  const rows: string[] = [];
  let accepted = 0;
  const firstLine = ((instruction || task).split(/\r?\n/).map((l) => l.trim()).find((l) => l) || '').slice(0, 60);

  for (const recipient of mentions.recipients) {
    if ('error' in recipient) {
      rows.push(recipient.error);
      continue;
    }
    const hit = recipient.target;
    const kind = hit.kind;
    try {
      const reply = kind === 'dept'
        ? await runMentionTool('dispatch', { task: body, dept: hit.name }, baseCtx, userInitiated)
        : await runMentionTool(
          'subagent_run',
          { title: firstLine || hit.name, task: body, preset: hit.id, run_in_background: true },
          baseCtx,
          userInitiated,
        );
      if (reply.kind !== 'executed') {
        const reason = reply.kind === 'blocked' ? reply.output : reply.receipt;
        rows.push(t('── 「{name}」这一单没发出去：{e}', { name: hit.name, e: reason }));
        continue;
      }
      const result = describeRouteResult(kind, hit, reply.receipt);
      if (result.ok) accepted++;
      rows.push(result.content);
    } catch (e: any) {
      rows.push(t('── 「{name}」这一单没发出去：{e}', { name: hit.name, e: String(e?.message ?? e) }));
    }
  }
  if (accepted > 0 && accepted === mentions.recipients.length) {
    rows.unshift(t('**这句话已经交给 @ 到的那一路去办**（当前这块面板不再自己跑一轮）。'));
  }
  return { ok: accepted > 0, content: rows.join('\n') };
}

function describeRouteResult(
  kind: 'dept' | 'preset',
  hit: MentionTarget,
  raw: string,
) {
  let brief: any = null;
  try {
    brief = JSON.parse(raw);
  } catch {
    /* 工具回的是人话（比如"编制还是空的"），照原样往下走 */
  }
  const status = typeof brief?.status === 'string' ? brief.status.trim().toLowerCase() : '';
  if (brief?.ok === false || ['failed', 'cancelling', 'cancelled', 'interrupted', 'aborted'].includes(status)) {
    return { ok: false, content: `── 「${hit.name}」${t('这一单没发出去：')}${String(brief?.error || status || t('原因不明'))}` };
  }
  const legacyId = kind === 'preset' ? /^started subagent ([\w.:-]+)$/.exec(raw.trim())?.[1] : undefined;
  const taskId = typeof brief?.taskId === 'string' ? brief.taskId.trim() : '';
  const legacyTask = brief?.ok === undefined && !brief?.error && (taskId || legacyId);
  if (brief?.ok !== true && !legacyTask) {
    return { ok: false, content: `── 「${hit.name}」\n${raw.trim() || t('（它没有回话）')}` };
  }
  const id = taskId || legacyId;
  const who = kind === 'dept'
    ? t('{d}（由部门经理挑人）', { d: hit.name })
    : t('「{p}」这套分身', { p: hit.name });
  const tail = status === 'completed' ? '' : kind === 'dept'
    ? t('交付时它会把产物挂回这块面板；用 task_status 看进度。')
    : t('它在右侧那一栏跑着，收工会推结算通知过来。');
  const content = [
    `── ${t('已交给')}${who}`,
    id ? t('任务号：{id}', { id }) : '',
    tail,
  ].filter(Boolean).join('\n');
  return { ok: true, content };
}
