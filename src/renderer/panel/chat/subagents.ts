/**
 * 会话里那几个「子代理 / 工位」的取数与说法 —— 一处取、两处用。
 *
 * 会话流中的状态行与头栏任务菜单共用数据和状态文案。
 *
 * ==只读已有协议==：`api.tasks.list(panelId)` 给的就是 TaskRecord（带
 * originPanelId / panelId / status / createdAt / parentRunId）。
 * 不新造字段、不改任务数据结构 —— 这条是派单那边的账，界面只借来看。
 */
import { api } from '../../core/api';
import type { TaskRecord } from '../../../shared/types';
import { t } from '../../core/i18n';

/** 会话流里的一行 */
export interface SubRow {
  /** 任务 id（React key 用它） */
  id: string;
  taskId: string;
  /** 一行上显示的名字：工位就是员工名（任务标题的前半段），分身就是它自己的标题 */
  name: string;
  /** 完整标题（悬停看） */
  title: string;
  /**
   * 它到底在干什么 —— 任务正文压成一句（单行、截断）。
   *
   * 为什么非要有：名字只是"它是谁"，用户看这一排首先想知道的是"它在做哪件事"。
   * 以前只有名字，两枚同预设的分身（都叫「查资料」）在界面上完全一样，
   * 只能点进去才知道谁是谁。名字下面那一行就是这件事。
   */
  task: string;
  status: TaskRecord['status'];
  /** 执行会话的那块面板 id —— 点行就是把它摆到旁边那一栏 */
  target: string;
  /** 建单时刻：组内倒序与"相对时间"都用它 */
  at: number;
  /**
   * 它是**哪一轮**派出去的（助手消息 id = 那一轮的 runId）。
   * 有它就能把这一组行摆回发起它的那一轮下面，而不是全堆在会话末尾。
   */
  run: string;
}

/**
 * 任务正文压成一句话：去换行、去 Markdown 记号、砍到一句说得完的长度。
 *
 * 不截得太短（96）也不留整段：这一行是**在聊的是哪件事**，不是任务书。
 * 完整正文去头栏那颗下拉里看（那边的 summary 是任务记录原样）。
 */
const TASK_LINE_MAX = 96;

export function taskLineOf(text: string): string {
  let s = String(text || '').replace(/\r/g, '').replace(/^[#>*\-\s]+/gm, '');
  /*
   * ==剥掉派单那层壳==。派单的任务正文长这样：
   * `【派单令牌 tk-xxx】任务内容：【核心诉求】\n从资源管理器拖图片……`
   * 直接压成一行，用户看到的是令牌号 + 「核心诉求」这种小标题，而不是活是什么。
   * 所以**反复**剥掉开头那一串 `【…】`、`任务内容：`、转发口吻那句元描述，
   * 剥到真内容为止（令牌、几个小标题可能连着来），再把换行压成空格。
   */
  for (let i = 0; i < 6; i += 1) {
    const before = s;
    s = s.replace(/^\s*【[^】]{0,20}】\s*/, '').replace(/^\s*任务内容[:：]\s*/, '');
    s = s.replace(/^\s*(以下|下面|下方)[^。；;！!？?\n]{0,40}[。；;！!？?\n]\s*/, '');
    s = s.replace(/^\s+/, '');
    if (s === before) break;
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > TASK_LINE_MAX ? `${s.slice(0, TASK_LINE_MAX)}…` : s;
}

/**
 * 一行上那个名字。
 *
 * 工位的标题是 `员工名 · 任务名`（见 dispatch 的 spawnStation），所以取前半段；
 * 分身的标题就是它自己提炼出来的短名（见 plugins/subagent 的 nameOf），原样用。
 *
 * 老记录里还躺着「分身任务」「任务」这种**空话标题**（那时的插件不兜底），
 * 名字会是同一个词、几行分不清谁是谁。所以这里再兜一道：空话标题就地
 * 从任务正文里提炼（规则与插件那份一致：取第一句、砍 Markdown、截短）。
 */
const GENERIC_TITLES = ['分身任务', '任务', '子代理', '子代理任务', '子任务', '分身', 'task', 'subagent', 'todo'];
const NAME_MAX = 12;

/**
 * 这个名字是**空话**吗（「分身任务」「任务」这类什么都看不出来的词）。
 *
 * 为什么要把它单独暴露出去：右侧栏那种页签上的名字是**建的时候写下来的**，
 * 老存档里写的就是空话。补名那一路（SideDock）得先认出"这个不算名字"才会去重取。
 */
export function isGenericName(name: string): boolean {
  const s = String(name || '').trim();
  return !s || GENERIC_TITLES.includes(s.toLowerCase());
}

function derivedName(text: string): string {
  let flat = String(text || '').replace(/#/g, ' ').replace(/\r/g, '');
  // 跟 taskLineOf 同一套剥壳：令牌、`任务内容：`、`【核心诉求】`、转发口吻那句元描述
  for (let i = 0; i < 6; i += 1) {
    const before = flat;
    flat = flat.replace(/^\s*【[^】]{0,20}】\s*/, '').replace(/^\s*任务内容[:：]\s*/, '');
    flat = flat.replace(/^\s*(以下|下面|下方)[^。；;！!？?\n]{0,40}[。；;！!？?\n]\s*/, '');
    flat = flat.replace(/^\s+/, '');
    if (flat === before) break;
  }
  flat = flat.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const first = flat.split(/[。；;！!？?\n]/)[0].replace(/^[*\-·\d.,、)）\s]+/, '')
    .replace(/^(帮我|帮忙|麻烦你?|请你?|劳驾|我们|你|把|将|给)\s*/, '')
    .trim();
  const colon = first.search(/[:：]/);
  const s = (colon >= 3 ? first.slice(0, colon) : first).replace(/\s*[（(【\[].*$/, '').trim();
  /*
   * 截短了留一个「…」（规则与插件那份一致）：不然「从资源管理器把本地图片文」
   * 看着像句子被写断了。顺带摘掉截在半路的引号 / 括号。
   */
  if (s.length <= NAME_MAX) return s;
  return `${s.slice(0, NAME_MAX).replace(/[「『“"'（(【\[《]+$/, '').trim()}…`;
}

export function nameOfRow(title: string, text = ''): string {
  const s = String(title || '').trim();
  /*
   * `员工名 · 任务名` 那条：**前半段就是"谁"**，直接用（派单的工位就是这个形状）。
   * 没有分隔符 = 整串是"这件事叫什么"，可能是一整句需求（派单历史里全是那种，
   * 几十上百字）—— 那种要压短，否则名字那一格永远是省略号，几行看着一样。
   */
  const parts = s.split(/\s*·\s*/);
  const head = (parts[0] || '').trim();
  if (parts.length > 1 && head) return head;
  if (!isGenericName(s)) {
    return s.length > NAME_MAX ? derivedName(s) || s.slice(0, NAME_MAX) : s;
  }
  /*
   * 空话标题（或者压根没标题）：从任务正文提炼。
   * 提不出来就退回标题本身 —— 至少页签上不会空着，而 `t('子代理')` 只留给连标题都没有的。
   */
  return derivedName(text) || head || s || t('子代理');
}

/**
 * 把任务记录收成会话里能画的行。
 *
 * **只收本面板派出去的**（originPanelId === 本面板）：别的面板派的活在这块面板里
 * 冒出来，会让每块面板都长一片行。没有执行会话的（panelId 为空）也不收 ——
 * 点进去没地方可去。
 */
export async function listSubRows(panelId: string): Promise<SubRow[]> {
  if (!api.tasks) return [];
  return subRowsOf(await api.tasks.list(panelId), panelId);
}

export function subRowsOf(records: readonly TaskRecord[], panelId: string): SubRow[] {
  return records
    .filter((x) => x.originPanelId === panelId && x.panelId)
    .map((x) => {
      const title = String(x.title || '');
      return {
        id: x.id,
        taskId: x.id,
        name: nameOfRow(title, x.text),
        title: title || nameOfRow(title, x.text),
        /*
         * ==这一行是"它在做哪件事"，不是名字的重复==。
         * 名字和正文往往不一样（工位的标题是 `员工名 · 任务名`，分身的是提炼出的短名），
         * 真撞上了就别再画一遍 —— 交给界面判空（见 ChatDock 那枚方块）。
         */
        task: taskLineOf(x.text),
        // 自己那轮说完了、孩子还在跑 → 这一行仍算进行中（见 effectiveStatus）
        status: effectiveStatus(records, x),
        target: String(x.panelId),
        at: Number(x.createdAt) || 0,
        run: String(x.parentRunId || ''),
      };
    })
    .sort((a, b) => b.at - a.at);
}

/** 还在跑着的那几个状态 */
export function isLive(status: string): boolean {
  return status === 'running' || status === 'queued' || status === 'cancelling';
}

/**
 * 一件活**真的**收工了吗。
 *
 * `status === 'completed'` 只说明「它自己那一轮会话结束了」，不等于这件活做完了 ——
 * 一个分身/工位在跑的过程中完全可能再派出下一层（经理 → 员工工位 → 分身），
 * 它自己那轮照样正常收场，孩子还在别人的面板里跑。这时界面上照着 `completed`
 * 写「已完成」，用户看到的就是「明明子代理还在跑，它跟我说已完成」。
 *
 * 判据因此是**家族**：自己 completed 之后，还把活着的子孙数一遍 ——
 * 有任何一个 queued / running / cancelling，这件活就还是进行中。
 *
 * 只读已有的 parentTaskId 链，不新造字段、不改任务账（见本文件开头那条规矩）。
 */
export function effectiveStatus(records: readonly TaskRecord[], task: Pick<TaskRecord, 'id' | 'status'>): TaskRecord['status'] {
  if (task.status !== 'completed') return task.status;
  const byParent = new Map<string, TaskRecord[]>();
  for (const r of records) {
    const parent = String(r.parentTaskId || '');
    if (!parent) continue;
    const bucket = byParent.get(parent);
    if (bucket) bucket.push(r);
    else byParent.set(parent, [r]);
  }
  const stack = [String(task.id)];
  const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of byParent.get(id) || []) {
      if (isLive(child.status)) return 'running';
      // 只往下走那些自己已经收工的孩子：失败/被撤的孩子不会再有新活挂着
      if (child.status === 'completed') stack.push(String(child.id));
    }
  }
  return 'completed';
}

/** 收场得不像样的那几个状态 */
export function isBad(status: string): boolean {
  return status === 'failed' || status === 'cancelled' || status === 'interrupted' || status === 'stopped';
}

/**
 * 一行上的那句话说成什么。
 *
 * 按任务状态显示发送、进度与完成信息。
 */
export function rowPhrase(row: Pick<SubRow, 'name' | 'status'>): string {
  if (isBad(row.status)) return t('{name} 中断了', { name: row.name });
  if (row.status === 'completed') return t('{name} 已完成', { name: row.name });
  if (row.status === 'queued') return t('已向 {name} 发送消息', { name: row.name });
  return t('{name} 进行中', { name: row.name });
}

/**
 * 方块上那两个字：已完成 / 进行中 / 排队中 / 中断了 / 已回收。
 *
 * 为什么不复用 `rowPhrase`：那句话是"已向 X 发送消息"这种整句，塞进 88px 的方块
 * 里会被省略号切成"已向…"。方块只留状态词，名字单独占一行 —— 一眼看出谁在跑。
 */
export function shortState(status: string, gone = false): string {
  if (gone) return t('已回收');
  if (isBad(status)) return t('中断了');
  if (status === 'completed') return t('已完成');
  if (status === 'queued') return t('排队中');
  return t('进行中');
}

/**
 * 相对时间：刚刚 / n 分钟前 / n 小时前 / n 天前。
 *
 * 较新的任务显示相对时间，时间较早时切换到日期。
 */
export function agoOf(at: number, now = Date.now()): string {
  if (!at) return '';
  const sec = Math.max(0, Math.round((now - at) / 1000));
  if (sec < 60) return t('刚刚');
  const min = Math.round(sec / 60);
  if (min < 60) return t('{n} 分钟前', { n: min });
  const hour = Math.round(min / 60);
  if (hour < 24) return t('{n} 小时前', { n: hour });
  const day = Math.round(hour / 24);
  if (day < 8) return t('{n} 天前', { n: day });
  return new Date(at).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}
