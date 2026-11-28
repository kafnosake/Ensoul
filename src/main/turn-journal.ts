import * as fs from 'fs';
import * as path from 'path';
import type { ChatMessage } from '../shared/types';
import { t } from '../shared/i18n';
import { writeFileAtomicSync } from './atomic-write';
import { workspaceRoot } from './fsapi';
import { userDataDir } from './paths';
import { projectDataPath, registerProjectStorage } from './storage';
import { store } from './store';

/**
 * 一轮的**流水条**：开工写一条 running、每走一步更新一步、收尾改掉状态。
 *
 * 为什么非要有它：进程被杀 / 断电的时候，收尾那个 catch **一次都不会执行**，
 * 界面上的 error 也来不及写 —— 事后只能靠"事前落过一张纸"认出来。
 * 手法跟 pending-resume.json 一样，只是那个只管"重启前压着的一句话"，这个管每一轮。
 *
 * 开机时扫一遍：还挂着 running 的，就是上一个进程崩在半路留下的，改成 crashed 留证。
 */
const TURN_JOURNAL = ".ensoul/state/turn-journal.json";
interface TurnProgress {
  panelId: string;
  turnId?: string;
  at: number;
  step: string;
  note: string;
  text: string;
  status: string;
  endedAt?: number;
}
let journalCache: TurnProgress[] = [];
let journalLoadedFor = '';
const progressByFile = new Map<string, Set<string>>();
const activeTurns = new Map<string, { workspace: string; turnId?: string; at: number }>();
registerProjectStorage('turn-journal', [TURN_JOURNAL]);
function journalPath(relative: string, root = workspaceRoot()): string | undefined {
  try {
    if (root) return projectDataPath(relative, root);
    const data = userDataDir();
    if (data) return path.join(data, 'projects', 'unassigned', relative);
  } catch (error) {
    journalLogOnce('path', () => console.warn('[流水条] 无法定位记录目录：', error));
  }
}
const journalFile = (workspace?: string) => journalPath(TURN_JOURNAL, workspace);

function rememberProgress(file: string, rows: TurnProgress[]) {
  if (rows.length) progressByFile.set(file, new Set(rows.map(row => row.panelId)));
  else progressByFile.delete(file);
}
/**
 * 流水条的诊断**限频**：同一类失败在一段时间内只报一次，压下去的条数并进下一次那一行。
 *
 * 为什么：一轮里 journalWrite 要走上百次（开工、每步、收尾），盘满了或无权限的时候
 * 每条都刷一行日志，会把真正有用的那几行冲掉；而"一次都没报"又会让人以为一切正常。
 * 日志里只放路径 / 错误码 / 条数 —— 这个文件里存的是用户提示词的前 120 字，不进日志。
 */
const JOURNAL_DIAG_WINDOW_MS = 60_000;
const journalDiag: Record<string, { at: number; skipped: number }> = {};
function journalLogOnce(kind: string, say: (skipped: number) => void) {
  const now = Date.now();
  const last = journalDiag[kind];
  if (last && now - last.at < JOURNAL_DIAG_WINDOW_MS) {
    last.skipped += 1;
    return;
  }
  const skipped = last ? last.skipped : 0;
  journalDiag[kind] = { at: now, skipped: 0 };
  say(skipped);
}
function journalRead(file: string | undefined): TurnProgress[] {
  if (!file) return [];
  if (journalLoadedFor === file) return journalCache;
  journalLoadedFor = file;
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    journalCache = Array.isArray(j?.turns) ? j.turns.filter((row: Partial<TurnProgress> | null) => typeof row?.panelId === 'string' && typeof row.status === 'string') : [];
    rememberProgress(file, journalCache);
  } catch (e: any) {
    journalCache = [];
    // 「还没有记录」和「记录坏了」不是一回事：前者是第一次跑，后者是真的丢过一次 ——
    // 混成同一句"读失败"的话，用户根本分不清该不该担心。两种都限频、都只报元信息。
    if (e?.code === 'ENOENT') {
      progressByFile.delete(file);
      journalLogOnce('read-missing', () => console.log(`[流水条] 还没有记录（首次开工才会写）：${file}`));
    } else {
      journalLogOnce('read-broken', (skipped) => {
        console.warn(`[流水条] 记录存在但读不出来（${e?.code ?? '解析失败'}），本次按空表继续：${file}${skipped ? `；前 ${skipped} 次同类未再报` : ''}`);
      });
    }
  }
  return journalCache;
}
function journalWrite(file: string | undefined, rows: TurnProgress[]): void {
  if (!file) return;
  const list = rows.slice(-20);
  journalLoadedFor = file;
  journalCache = list;
  try {
    // 原子写（同目录写兄弟 + rename 覆盖）：不然覆写期间被杀，读端拿到的就是半截 JSON，
    // 解析失败退成空表，连上一份还能读的任务状态一起丢 —— 那才是这张纸要防的事。
    writeFileAtomicSync(file, JSON.stringify({ at: Date.now(), turns: list }, null, 2));
    rememberProgress(file, list);
  } catch (e: any) {
    // 写失败时目标文件原样还是上一份完整的（rename 没发生），所以这里只报不兜底
    journalLogOnce(`write-failed:${e?.code ?? ''}`, (skipped) => {
      console.error(`[流水条] 没写下 ${list.length} 条（${e?.code ?? '写失败'}）：${file}${skipped ? `；前 ${skipped} 次同类未再报` : ''}`);
    });
  }
}
/** 后台会话可以在切换项目后继续。进度和步级记录从开工起就认同一项目。 */
export function turnStart(panelId: string, at: number, text: string, turnId?: string) {
  const workspace = workspaceRoot();
  activeTurns.set(panelId, { workspace, turnId, at });
  if (store.panelPrivacy(panelId)) return;
  const file = journalFile(workspace);
  const list = journalRead(file);
  list.push({ panelId, turnId, at, step: "", note: "", text: String(text || "").slice(0, 120), status: "running" });
  journalWrite(file, list);
}

function updateTurn(panelId: string, turnId: string | undefined, patch: Partial<TurnProgress>) {
  if (store.panelPrivacy(panelId)) return;
  const active = activeTurns.get(panelId);
  if (turnId && active?.turnId !== turnId) return;
  const file = journalFile(active?.workspace);
  const list = journalRead(file);
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const row = list[index];
    if (row.panelId !== panelId || row.status !== 'running') continue;
    if (active && (row.at !== active.at || row.turnId !== active.turnId)) continue;
    Object.assign(row, patch);
    journalWrite(file, list);
    return;
  }
}

export function turnStep(panelId: string, step: string, note: string, turnId?: string) {
  updateTurn(panelId, turnId, { step, note: String(note || '').slice(0, 160) });
}

export function turnEnd(panelId: string, status: string, turnId?: string) {
  updateTurn(panelId, turnId, { status, endedAt: Date.now() });
}

export function sweepJournal(): number {
  const file = journalFile();
  const list = journalRead(file);
  let n = 0;
  for (const row of list) {
    if (row.status === 'running') { row.status = 'crashed'; row.endedAt = Date.now(); n += 1; }
  }
  if (n) journalWrite(file, list);
  return n;
}

/**
 * **步级流水**：每完成一条工具，就把结构化记录追加成一行 JSONL。
 *
 * 为什么不能只靠 `panel.chat`：assistant（连同它的 `toolCalls`）是整轮收尾才 push 的。
 * 进程被杀在轮中，chat 里一条都没有 —— 恢复后模型对"这几十步干了什么"零记忆，
 * 只能从头再来。这张纸每步之后追加一行，就是崩溃时唯一的凭据；正常收尾后删掉。
 *
 * 放 `projectDataPath`（userData）而不是工作区：它是内核的恢复账本，不该出现在用户
 * 的项目目录里，也不该被别的面板 `list_dir` 读到。
 */
const TURN_TOOLS_DIR = '.ensoul/state/turn-tools';
const turnToolsFile = (panelId: string, workspace?: string) => journalPath(
  `${TURN_TOOLS_DIR}/${String(panelId || '').replace(/[^\w.-]+/g, '_')}.jsonl`, workspace,
);

export function turnToolAppend(
  panelId: string,
  turnId: string,
  call: { id: string; name: string; args: string; result: string },
) {
  if (store.panelPrivacy(panelId)) return;
  const active = activeTurns.get(panelId);
  if (active?.turnId && active.turnId !== turnId) return;
  try {
    const file = turnToolsFile(panelId, active?.workspace);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ turnId, at: Date.now(), ...call })}\n`, 'utf8');
    written.set(file, panelId);
  } catch (e: any) {
    // 记不下来也不能影响这一轮：它是崩溃时的彩票，不是正常路径的必需品
    console.error('[步级流水] 没写下：', e?.message ?? e);
  }
}

interface ToolJournalRow {
  turnId: string;
  at?: number;
  id: string;
  name?: string;
  args?: string;
  result?: string;
}
function readToolRows(file: string): ToolJournalRow[] {
  return fs.readFileSync(file, 'utf8').split('\n').flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row && typeof row.turnId === 'string' && typeof row.id === 'string' ? [row] : [];
    } catch { return []; } // 最后一行可能只写了一半。
  });
}

const written = new Map<string, string>();
const pending = new Map<string, { panelId: string; turns: Set<string> }>();

function drop(file: string) {
  fs.rmSync(file, { force: true });
  pending.delete(file);
  written.delete(file);
}

function awaitCommit(file: string, panelId: string, turnId: string) {
  let entry = pending.get(file);
  if (!entry) pending.set(file, entry = { panelId, turns: new Set() });
  entry.turns.add(turnId);
}

store.onDidPersist(() => {
  for (const [file, { panelId, turns }] of pending) {
    try {
      if (!store.panel(panelId) || store.panelPrivacy(panelId) || !fs.existsSync(file)) { drop(file); continue; }
      const saved = new Set([...turns].filter(id => store.hasPersistedMessage(panelId, id)));
      if (!saved.size) continue;
      const remaining = readToolRows(file).filter(row => !saved.has(row.turnId));
      if (!remaining.length) { drop(file); continue; }
      writeFileAtomicSync(file, remaining.map(row => JSON.stringify(row)).join('\n') + '\n');
      for (const id of saved) turns.delete(id);
      if (!turns.size) pending.delete(file);
    } catch (error) { console.warn('[步级流水] 稍后再清理：', file, error); }
  }
});

/** 正常收尾继续走异步保存。异常退出时保留已执行步骤供下次恢复。 */
export function finishTurnJournal(panelId: string, turnId: string) {
  const active = activeTurns.get(panelId);
  if (active?.turnId && active.turnId !== turnId) return;
  try {
    const file = turnToolsFile(panelId, active?.workspace);
    if (file && written.has(file) && store.panel(panelId)?.chat.some(m => m.id === turnId)) awaitCommit(file, panelId, turnId);
  } finally {
    activeTurns.delete(panelId);
  }
}

function knownToolFiles(panelId: string): Set<string> {
  const files = new Set<string>();
  const current = turnToolsFile(panelId);
  if (current) files.add(current);
  for (const [file, owner] of written) if (owner === panelId) files.add(file);
  for (const [file, entry] of pending) if (entry.panelId === panelId) files.add(file);
  return files;
}

export function forgetPanelJournal(panelId: string) {
  // 只检查当前位置和进程确实见到这个面板写入的位置，不扫描旧项目。
  const files = new Set<string>();
  const current = journalFile();
  if (current) files.add(current);
  for (const [file, panels] of progressByFile) if (panels.has(panelId)) files.add(file);
  for (const file of files) {
    const list = journalRead(file);
    const remaining = list.filter(row => row.panelId !== panelId);
    if (remaining.length !== list.length) journalWrite(file, remaining);
  }
  for (const file of knownToolFiles(panelId)) drop(file);
}

/** 重试保存与新一轮可以交错。已知的同一面板步级记录按 turnId 去重。 */
export function reconcileTurnTools(panelId: string): boolean {
  let changed = false;
  for (const file of knownToolFiles(panelId)) {
    if (!fs.existsSync(file)) continue;
    try {
      if (recoverToolRows(file, panelId)) changed = true;
    } catch (error) {
      journalLogOnce('tools-read', () => console.warn('[步级流水] 无法读取恢复文件：', file, error));
    }
  }
  return changed;
}

function recoverToolRows(file: string, panelId: string): boolean {
  const panel = store.panel(panelId);
  if (!panel || store.panelPrivacy(panelId)) { drop(file); return false; }
  const groups = new Map<string, Map<string, ToolJournalRow>>();
  for (const row of readToolRows(file)) {
    if (!row.turnId || !row.id) continue;
    let calls = groups.get(row.turnId);
    if (!calls) groups.set(row.turnId, calls = new Map());
    if (!calls.has(row.id)) calls.set(row.id, row);
  }
  if (!groups.size) { drop(file); return false; }
  let changed = false;
  for (const [turnId, calls] of groups) {
    awaitCommit(file, panelId, turnId);
    if (panel.chat.some(m => m.id === turnId)) continue;
    const rows = [...calls.values()];
    const note: ChatMessage = {
      id: turnId, role: 'assistant', endReason: 'failed',
      content: t('（上一轮在进程中断前已经完成了下面这些步骤，结果都在。接着做，不要从头重来；最后没走完的那一步需要你重新执行。）'),
      createdAt: Number(rows[rows.length - 1].at) || Date.now(),
      toolCalls: rows.map(row => ({ id: row.id, name: String(row.name || ''), args: String(row.args ?? ''), result: String(row.result ?? '') })),
    };
    panel.chat.push(note);
    panel.status = 'error';
    changed = true;
  }
  store.save();
  return changed;
}

export function reconcileAllTurnTools(): number {
  let n = 0;
  try {
    const dir = journalPath(TURN_TOOLS_DIR);
    if (!dir) return 0;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      if (reconcileTurnTools(name.replace(/\.jsonl$/, ''))) n += 1;
    }
  } catch {}
  return n;
}
