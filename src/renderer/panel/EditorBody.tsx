import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Panel } from '../../shared/types';
import type { FileVersion, FileWriteOutcome, LineEnding, VersionedRead } from '../../shared/file-version';
import { firstLineEnding, MISSING_HASH } from '../../shared/file-version';
import { judgeSaveReceipt, type SaveFailureReason, type SaveTicket, type SaveVerdict } from './editorSaveGate';
import { api } from '../core/api';
import { IconCopy, IconSave, IconSearch } from '../ui/icons';
import { FileFindBar, type FileMatch } from '../ui/FileFindBar';
import { showTextareaMatch, syncTextareaMatchLayer } from '../ui/textarea-find';
import { MarkdownFilePreview } from './MarkdownFilePreview';
import { imeOwnsKey } from './chat/imeKeys';
import { activePanelId } from '../ui/active-panel';
import { t } from '../core/i18n';

/**
 * 行级差异 —— 「对比后合并」用它把两边摆成一处一处让人挑。
 *
 * 为什么不用第三方 diff 库：这里只要"哪几段不一样 + 两边各是什么"，
 * 不需要补丁格式、不要偏移；一个 LCS 表就够，省一个依赖。
 * 超大文件（乘积超阈值）直接整段算一处：颗粒度粗，但仍能二选一，
 * 比在这里铺一张几千万格的表强。
 */
type Segment = { kind: 'same'; lines: string[] } | { kind: 'diff'; mine: string[]; theirs: string[] };

const LCS_CELL_LIMIT = 400_000;
const MERGE_PAGE_LINES = 40;
const MISSING_FILE_VERSION: FileVersion = { hash: MISSING_HASH, size: 0, mtimeMs: 0 };

type EditorMode = 'preview' | 'source';

function initialMode(panel: Panel): EditorMode {
  return panel.spec.text && !panel.fileDirty && /\.(md|markdown|mdx)$/i.test(panel.file ?? '') ? 'preview' : 'source';
}

function textareaText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function splitLines(text: string): string[] {
  return textareaText(text).split('\n');
}

function lcsHunks(a: string[], b: string[]): Segment[] {
  if (!a.length && !b.length) return [];
  if (!a.length || !b.length) return [{ kind: 'diff', mine: a, theirs: b }];
  if (a.length * b.length > LCS_CELL_LIMIT) return [{ kind: 'diff', mine: a, theirs: b }];
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out: Segment[] = [];
  let i = 0;
  let j = 0;
  let mine: string[] = [];
  let theirs: string[] = [];
  const flush = () => {
    if (mine.length || theirs.length) {
      out.push({ kind: 'diff', mine, theirs });
      mine = [];
      theirs = [];
    }
  };
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      flush();
      const last = out[out.length - 1];
      if (last?.kind === 'same') last.lines.push(a[i]);
      else out.push({ kind: 'same', lines: [a[i]] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) mine.push(a[i++]);
    else theirs.push(b[j++]);
  }
  while (i < n) mine.push(a[i++]);
  while (j < m) theirs.push(b[j++]);
  flush();
  return out;
}

function diffSegments(a: string[], b: string[]): Segment[] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const out: Segment[] = [];
  if (p) out.push({ kind: 'same', lines: a.slice(0, p) });
  out.push(...lcsHunks(a.slice(p, a.length - s), b.slice(p, b.length - s)));
  if (s) out.push({ kind: 'same', lines: a.slice(a.length - s) });
  return out.filter((seg) => seg.kind === 'diff' ? seg.mine.length + seg.theirs.length > 0 : seg.lines.length > 0);
}

/**
 * textarea 和行差异使用 LF。落盘时统一换行沿用原样，混合换行按行对齐恢复。
 * 改写行沿用对应旧行的分隔符，新增行取附近的分隔符。
 */
function restoreLineEndings(original: string, normalized: string, fallback: LineEnding): string {
  const first = firstLineEnding(original) ?? fallback;
  const mixed = first === '\r\n'
    ? /(?<!\r)\n|\r(?!\n)/.test(original)
    : original.includes(first === '\n' ? '\r' : '\n');
  if (!mixed) return first === '\n' ? normalized : normalized.replace(/\n/g, first);

  const endings = original.match(/\r\n?|\n/g) ?? [];
  const next = normalized.split('\n');
  const result: string[] = [];
  let originalLine = 0;
  let nextLine = 0;
  let previousEnding: string | undefined;
  for (const segment of diffSegments(splitLines(original), next)) {
    const lines = segment.kind === 'same' ? segment.lines : segment.theirs;
    const originalCount = segment.kind === 'same' ? segment.lines.length : segment.mine.length;
    const nearby = endings[originalLine + originalCount - 1] ?? endings[originalLine - 1] ?? first;
    for (const [index, line] of lines.entries()) {
      result.push(line);
      if (++nextLine === next.length) continue;
      const aligned = index < originalCount ? endings[originalLine + index] : undefined;
      const ending = aligned ?? nearby;
      // 空行两侧的独立 CR、LF 会被读成一个 CRLF。保留前一道分隔符，改用完整 CRLF 表示空行。
      previousEnding = line === '' && previousEnding === '\r' && ending === '\n' ? '\r\n' : ending;
      result.push(previousEnding);
    }
    originalLine += originalCount;
  }
  return result.join('');
}

function MergeSide({ label, lines, empty }: { label: string; lines: string[]; empty: string }) {
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [lines]);

  const pageCount = Math.max(1, Math.ceil(lines.length / MERGE_PAGE_LINES));
  const current = Math.min(page, pageCount - 1);
  const start = current * MERGE_PAGE_LINES;
  const end = Math.min(start + MERGE_PAGE_LINES, lines.length);
  return (
    <div className="editor-merge-side">
      <span className="editor-merge-label">{label}</span>
      <div className="editor-merge-lines" key={current}>
        {lines.length ? lines.slice(start, end).map((line, index) => (
          <div key={index}>{line || '\u00a0'}</div>
        )) : <div>{empty}</div>}
      </div>
      {pageCount > 1 && (
        <div className="editor-merge-pager" role="group" aria-label={label}>
          <button type="button" title={t('上一页')} aria-label={t('上一页')} disabled={current === 0} onClick={() => setPage(current - 1)}>‹</button>
          <span aria-live="polite">{t('第 {start}–{end} 行，共 {total} 行', { start: start + 1, end, total: lines.length })}</span>
          <button type="button" title={t('下一页')} aria-label={t('下一页')} disabled={current === pageCount - 1} onClick={() => setPage(current + 1)}>›</button>
        </div>
      )}
    </div>
  );
}

/** 非冲突错误怎么说人话（权限、已删、接口拒绝、其他）—— 界面里那一条提示用它 */
function reasonText(why: string, reason?: SaveFailureReason): string {
  if (reason === 'permission') return t('保存失败：没有写入权限（{why}）', { why });
  if (reason === 'missing') return t('保存失败：这个文件已经被删掉了');
  if (reason === 'thrown') return t('保存失败：界面没接住这次调用（{why}）', { why });
  return t('保存失败：{why}', { why });
}

/** 用键盘焦点找面板。没有明确焦点时，沿用鼠标最后经过的那块面板。 */
function saveShortcutPanel(event: KeyboardEvent): string {
  const doc = window.document;
  if (!doc) return activePanelId();

  const focused = doc.activeElement;
  const target = focused && focused !== doc.body && focused !== doc.documentElement
    ? focused : event.target instanceof Element ? event.target : null;
  if (!target || target === doc.body || target === doc.documentElement) return activePanelId();

  const owner = target.closest<HTMLElement>('.panel-surface[data-panel-id], .tab.is-on[data-panel-id], .chatdock');
  if (owner?.classList.contains('chatdock')) return '';
  return owner?.dataset.panelId ?? '';
}

type TextareaFindPosition = {
  value: string;
  start: number;
  end: number;
  direction: 'forward' | 'backward' | 'none';
  top: number;
  left: number;
};
type EditorFind = { initialQuery: string } & (
  { mode: 'source'; original: TextareaFindPosition } | { mode: 'preview' }
);

function findSeed(value: string): string {
  return /[\r\n]/.test(value) ? '' : value;
}

const LEGACY_PREVIEW_TEXT = /^(?:（这个文件有 \d+ KB，先不整个读进来）|（二进制文件，\d+ KB）)$/;

type LegacyPreview = { file: string; text: string; markedDirty: boolean; version?: FileVersion };
type PreviewCheck = { snapshot: LegacyPreview; read?: VersionedRead; error?: string };

function previewNotice(kind: NonNullable<FileVersion['preview']>): string {
  switch (kind) {
    case 'large': return t('文件太大，无法在编辑器中编辑。');
    case 'binary': return t('这是二进制文件，无法作为文本编辑。');
    case 'directory': return t('这是一个目录，没有可编辑的正文。');
    case 'encoding': return t('这个文件不是 UTF-8 文本，只能预览。');
    case 'unreadable': return t('无法读取这个文件，暂时不能编辑。');
  }
}

type EditorBodyProps = { panel: Panel; setText(text: string): void };

/**
 * 文本面板的主体：能写、能读、能存回磁盘。Markdown 文件默认显示预览。
 *
 * **保存是"打开时版本 + 条件写入"**：
 * 打开时主进程回一份版本标识（内容 sha-256），保存时原样带回去；磁盘上那一版
 * 已经不是这一份，主进程**一个字都不写**、回 `conflict`。这时草稿留在编辑器里，
 * 人从三条路里挑一条：对比后合并 / 另存副本 / 明确确认覆盖。
 * 没有外部改动时仍然是一键保存、不弹窗、不提示 —— 只有圆点消失。
 * 权限不足、文件已删这类非冲突错误，直接把原因写在编辑器上方，不留一个光秃秃的圆点。
 */
export function EditorBody(props: EditorBodyProps) {
  // 一个面板可以复用给另一个文件，文件变更时同时重建状态和原生输入框。
  return <FileEditor key={JSON.stringify([props.panel.id, props.panel.file])} {...props} />;
}

function FileEditor({ panel, setText }: EditorBodyProps) {
  const [mode, setMode] = useState<EditorMode>(() => initialMode(panel));
  const [saved, setSaved] = useState<string | null>(panel.fileDirty ? null : panel.spec.text);
  /** 文本框里真正显示的内容 —— 以本地这一份为准，理由见下面那段 effect */
  const [text, setLocal] = useState(panel.spec.text);
  /** 手上这一份草稿是**基于磁盘哪一版**写出来的（条件写入的基线） */
  const [base, setBase] = useState<FileVersion | null>(panel.fileVersion ?? null);
  /** 保存被拒：磁盘变了 / 文件没了。草稿一个字节不动，等人挑 */
  const [conflict, setConflict] = useState<{ current: FileVersion | null; deleted: boolean } | null>(null);
  /** 非冲突错误（权限、其他）的原话 —— 显示在编辑器上方，不是只留个圆点 */
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  /**
   * 保存这一手的**三态**：`saving` = 回执还没回来，
   * `failure` = 没写成、原因记在这里。成功不留任何提示（圆点自己消失就够）。
   * 按钮与快捷键都走下面同一个 `save()`，判据只有这一份。
   */
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<{ reason: SaveFailureReason; message: string; file: string } | null>(null);
  /** 保存的世代号：只有最后一次发出的那一张票能落地（迟到的旧回执一律作废） */
  const saveSeq = useRef(0);
  /** 内容世代：每敲一下 +1。回执回来时比一比，才知道这期间用户有没有又改了字 */
  const editGen = useRef(0);
  /** 对比视图：磁盘那一份 + 切好的段落 + 每段选哪边 */
  const [merge, setMerge] = useState<{ disk: string; segments: Segment[]; picks: ('mine' | 'theirs')[]; version: FileVersion | null } | null>(null);
  /** 刚发出去、还没回来的那几份内容：用来认出"这是我的回声" */
  const sent = useRef<string[]>([]);
  const [previewCheck, setPreviewCheck] = useState<PreviewCheck | null>(null);
  // 只核验打开时的旧快照，用户后来输入的同样字句属于普通正文。
  const [legacy] = useState<LegacyPreview | null>(() => {
    const { file, fileVersion: version, fileDirty, spec } = panel;
    if (!file || version?.preview || (fileDirty && version?.displayHash)) return null;
    if (!version?.hash.startsWith('dir:') && !LEGACY_PREVIEW_TEXT.test(spec.text)) return null;
    return { file, text: spec.text, markedDirty: fileDirty === true, version };
  });
  const verifyLegacy = legacy !== null && !panel.fileVersion?.preview
    && panel.spec.text === legacy.text
    && panel.fileVersion?.hash === legacy.version?.hash
    && panel.fileVersion?.mtimeMs === legacy.version?.mtimeMs;
  const checked = verifyLegacy && previewCheck?.snapshot === legacy ? previewCheck : null;

  useEffect(() => {
    if (!verifyLegacy || !legacy) return;
    let active = true;
    void api.fs.readVersioned(legacy.file, panel.id).then(
      (read) => {
        if (!active) return;
        setPreviewCheck({ snapshot: legacy, read });
        if (read.error === undefined && !read.version.preview) {
          // 版本仍是原基线时，面板里的未保存正文是独立草稿。
          const keepDraft = legacy.markedDirty && legacy.version?.hash === read.version.hash;
          if (!keepDraft) setLocal(read.text);
          setSaved(read.text);
          setBase(read.version);
        }
      },
      (err: unknown) => {
        if (active) setPreviewCheck({ snapshot: legacy, error: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => { active = false; };
  }, [verifyLegacy, legacy, panel.id]);

  /**
   * 面板状态是**异步回来的**：敲一下 → IPC → 主进程改 → 广播回来，中间还夹着一次整份写盘。
   * 打字快过这个来回时，回来的旧内容会盖到 DOM 上 —— 光标跳到最后，刚敲的字也没了。
   * 所以这里以本地这一份为准：回来的要是我们刚发出去的那几份之一，就当回声丢掉；
   * 只有**不是**自己敲的（打开别的文件、对话改写面板、恢复）才换进来。
   */
  useEffect(() => {
    const next = panel.spec.text ?? '';
    const i = sent.current.lastIndexOf(next);
    if (i >= 0) {
      // 自己的旧回声，扔掉；比它晚发出去的还留着
      sent.current = sent.current.slice(i + 1);
      return;
    }
    sent.current = [];
    setLocal(next);

    /**
     * 换工作区 / 重启恢复根之后，主进程会把冻住的"读取失败"换成真读到的内容。
     * 那时"已保存"还停在旧错误上，不跟着走就会凭空冒出一个"未保存"的点，
     * 甚至让人存不进去 —— 所以这个时刻单独对齐一次。
     */
    if ((saved ?? '').startsWith(t('读取失败：')) && !next.startsWith(t('读取失败：'))) setSaved(next);
  }, [panel.spec.text]);

  /**
   * 基线跟着主进程那份走：打开文件、换工作区重读、以及**我们自己刚保存成功**
   * 都会把面板上的 `fileVersion` 换成新值。只在"手上没有草稿、也没在冲突里"时跟 ——
   * 有草稿时换基线等于替用户决定"从新版开始改"，那是错的。
   */
  useEffect(() => {
    const v = panel.fileVersion;
    // 缺少正文摘要的旧档可能只凭提示词上报干净，不能据此清掉刚输入的草稿。
    const verified = v && (v.hash !== MISSING_HASH || v.displayHash);
    const clean = verified && panel.fileDirty === false && text === panel.spec.text && sent.current.length === 0;
    if (clean) setSaved(text);
    if (!v || verifyLegacy || conflict || merge || panel.fileDirty === true) return;
    if (!clean && text !== saved) return;
    setBase((prev) => (
      prev && prev.hash === v.hash && prev.mtimeMs === v.mtimeMs && prev.preview === v.preview && prev.eol === v.eol ? prev : v
    ));
  }, [panel.fileVersion?.hash, panel.fileVersion?.displayHash, panel.fileVersion?.mtimeMs, panel.fileVersion?.preview, panel.fileVersion?.eol, panel.fileDirty, panel.spec.text, text, verifyLegacy]);

  /** 敲字：本地立刻生效，同时把这一份发给面板状态 */
  const onInput = (v: string) => {
    setLocal(v);
    // 内容世代 +1：正在飞的那张保存票回来时，靠它认出"这期间用户又改了字"
    editGen.current += 1;
    sent.current.push(v);
    if (sent.current.length > 64) sent.current.shift();
    setText(v);
  };

  const savedTextarea = useMemo(() => saved === null ? null : textareaText(saved), [saved]);
  const draftEnding = base?.eol ?? firstLineEnding(saved ?? '') ?? '\n';
  const onTextareaChange = (value: string) => {
    if (saved !== null && value === savedTextarea) {
      onInput(saved);
      return;
    }
    // 逐次对齐当前草稿，避免相距很远的两次小改动合成一个大段差异，导致换行错位。
    onInput(restoreLineEndings(text, value, draftEnding));
  };
  const dirty = Boolean(panel.file) && text !== saved;
  const previewKind = conflict?.current?.preview ?? checked?.read?.version.preview ?? panel.fileVersion?.preview ?? base?.preview;
  const previewError = checked?.error ?? checked?.read?.error;
  const checkingPreview = verifyLegacy && !checked;
  const verifyFailed = verifyLegacy && checked !== null && (!checked.read || checked.read.error !== undefined);
  const readOnly = Boolean(previewKind || checkingPreview || verifyFailed);
  const readOnlyDraft = readOnly && dirty && !verifyLegacy && Boolean(conflict || panel.fileDirty);
  const previewMessage = checkingPreview
    ? t('读取中…')
    : previewKind ? previewNotice(previewKind) : t('读取磁盘上的那份失败了：{why}', { why: previewError || t('（主进程没给原因）') });
  const previewDetails = checked?.read?.text ?? (panel.fileVersion?.preview ? panel.spec.text : '');

  // 迟到的回执只属于发起它的挂载，即使随后又打开同一文件。
  const mounted = useRef(false);
  const stillOpen = () => mounted.current;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  /**
   * 「正在飞的那一次保存」—— 键盘那一路的 effect 依赖里没有 saving/busy，
   * 闭包里的 state 会停在旧渲染上；所以两路共用这一个 ref，判据只有一份。
   *
   * **一次只飞一张票**：飞着的时候再按保存一律不发第二张 —— 两次写会拿同一份旧基线
   * 去比，第二张必然被判成"磁盘被别人改了"，而那其实是自己刚写进去的。
   * 等这张回执落地，草稿仍是未保存，人再按一次就行。
   */
  const savingRef = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      savingRef.current = false;
    };
  }, []);

  /**
   * 确认覆盖使用冲突提示里的磁盘版本。磁盘再变一次，就提示新的冲突。
   *
   * **按钮与 ⌘/Ctrl+S 都走这一个**，判据只有下面这一份：
   *   · 发出时领一张票：世代号 + 内容世代 + 那一份正文 + 哪个文件；
   *   · 回执回来先判票 —— 不是当下这一次（又按了一次 / 换了文件）就 `stale`，一个状态都不写；
   *   · 成功了只把**票上那份正文**标成已保存（这期间又敲了字 → 仍显示未保存）；
   *   · 没写成把原因分类留着（权限 / 已删 / 接口拒绝 / 其他），草稿一个字不动，可重试或另存；
   *   · 「正在保存」在 finally 里摘掉 —— Promise 抛了也摘，不会永久卡在写入中。
   */
  const save = async (force = false) => {
    if (!panel.file || !stillOpen() || readOnlyRef.current || savingRef.current) return;
    if (force && !conflict) return;
    // 另一件正在飞的动作（对比读取 / 另存 / 上一次保存）—— 别跟它抢，等它落地
    if (busy) return;
    const file = panel.file;
    /** 发出去的就是这一份：成功时**只有它**能被标成已保存 */
    const sentText = text;
    const ticket: SaveTicket = { seq: ++saveSeq.current, editGen: editGen.current, text: sentText, file };
    savingRef.current = true;
    setBusy(true);
    setSaving(true);
    setNote('');
    setFailure(null);
    let reply: FileWriteOutcome | null = null;
    let thrown = '';
    try {
      // 旧归档缺版本时先按未知文件处理，已有磁盘内容由条件写拦住。
      let expected = force ? conflict?.current ?? null : base ?? MISSING_FILE_VERSION;
      if (force && !expected?.hash) {
        // 兼容没带当前版本的旧冲突回执。
        const read = await api.fs.readVersioned(file, panel.id);
        if (!stillOpen() || saveSeq.current !== ticket.seq) return;
        if (read.version?.preview) {
          setConflict({ current: read.version, deleted: false });
          if (read.error) setNote(t('读取磁盘上的那份失败了：{why}', { why: read.error }));
          return;
        }
        if (!read.version?.hash || (read.error && read.version.hash !== MISSING_HASH)) {
          setNote(t('读取磁盘上的那份失败了：{why}', { why: read.error || t('（主进程没给原因）') }));
          return;
        }
        expected = read.version;
      }
      const allowMissing = expected?.hash === MISSING_HASH;
      reply = await api.fs.write(file, sentText, panel.id, expected, { allowMissing, recordEditorBaseline: true });
    } catch (e: any) {
      // IPC 通道异常 / No handler registered：一样是失败，不许静默
      thrown = String(e?.message ?? e);
    } finally {
      // 无论成败、无论抛不抛，「正在保存」都要摘掉（否则一次 rejected 就永久停在那里）
      if (stillOpen()) {
        savingRef.current = false;
        setSaving(false);
        setBusy(false);
      }
    }
    if (!stillOpen()) return;
    const verdict: SaveVerdict = judgeSaveReceipt(
      ticket,
      { seq: saveSeq.current, editGen: editGen.current, file },
      reply,
      thrown || undefined,
    );
    if (verdict.kind === 'stale') return;
    if (verdict.kind === 'saved') {
      // 只认票上那一份：期间又敲了字的话 `text` 已经比它新，圆点照样亮着
      setSaved(verdict.text);
      setBase(verdict.version);
      setConflict(null);
      setMerge(null);
      setFailure(null);
      // 老桥或主进程无法确认同一份正文时，仍由本次有效回执推进面板基线。
      if (verdict.version && !reply?.editorBaselineRecorded) {
        void api.panel.patch(panel.id, { fileVersion: verdict.version } as Partial<Panel>);
      }
      return;
    }
    if (verdict.kind === 'conflict') {
      setConflict({ current: verdict.current, deleted: verdict.deleted });
      return;
    }
    // 非冲突错误：原因写在编辑器里，草稿留着
    setFailure({ reason: verdict.reason, message: verdict.message, file });
    setNote(reasonText(verdict.message || t('（主进程没给原因）'), verdict.reason));
  };

  /** 「对比后合并」：把磁盘那一份读回来，切成一处一处 */
  const openMerge = async () => {
    const file = panel.file;
    if (!file || !stillOpen() || busy || readOnly) return;
    setBusy(true);
    try {
      const r = await api.fs.readVersioned(file, panel.id);
      if (!stillOpen()) return;
      if (r.version?.preview) {
        setConflict({ current: r.version, deleted: false });
        if (r.error) setNote(t('读取磁盘上的那份失败了：{why}', { why: r.error }));
        setMerge(null);
        return;
      }
      // 文件已经被删：这不是"读失败"，是"磁盘那边是空的" —— 照样能对比
      const gone = r.version?.hash === MISSING_HASH;
      if (r.error && !gone) {
        setNote(t('读取磁盘上的那份失败了：{why}', { why: r.error }));
        setConflict({ current: r.version ?? null, deleted: false });
        return;
      }
      const disk = gone ? '' : r.text;
      const segments = diffSegments(splitLines(text), splitLines(disk));
      const picks = segments.filter((seg) => seg.kind === 'diff').map(() => 'mine' as 'mine' | 'theirs');
      setMerge({ disk, segments, picks, version: r.version ?? null });
      setConflict({ current: r.version ?? null, deleted: gone });
    } catch (e: any) {
      if (stillOpen()) setNote(t('读取磁盘上的那份失败了：{why}', { why: String(e?.message ?? e) }));
    } finally {
      if (stillOpen()) setBusy(false);
    }
  };

  /** 段落里那些"相同"的长段只报行数，别把几千行铺进 DOM */
  const rows = useMemo(() => {
    let d = -1;
    return (merge?.segments ?? []).map((seg) => (seg.kind === 'diff' ? { seg, di: ++d } : { seg, di: -1 }));
  }, [merge]);

  const mergedText = useMemo(() => {
    if (!merge) return '';
    let diffIndex = 0;
    const chunks: string[] = [];
    for (const seg of merge.segments) {
      const lines = seg.kind === 'same'
        ? seg.lines
        : merge.picks[diffIndex++] === 'theirs' ? seg.theirs : seg.mine;
      // 空段不引入换行，真正的空行仍留在合并结果里。
      if (lines.length) chunks.push(lines.join('\n'));
    }
    return restoreLineEndings(merge.disk, chunks.join('\n'), firstLineEnding(text) ?? draftEnding);
  }, [merge, text, draftEnding]);

  const pickHunk = (di: number, side: 'mine' | 'theirs') => {
    setMerge((prev) => {
      if (!prev) return prev;
      const picks = prev.picks.slice();
      picks[di] = side;
      return { ...prev, picks };
    });
  };

  /**
   * 「合并并保存」：以**刚才读到的那一版磁盘内容**当基线写回去
   * （不是无条件写）—— 合并的这几秒里磁盘又变了，还是要再拦一次。
   */
  const saveMerged = async () => {
    const file = panel.file;
    if (!file || !stillOpen() || !merge || busy || readOnly) return;
    const generation = editGen.current;
    setBusy(true);
    setNote('');
    try {
      const expected = merge.version ?? MISSING_FILE_VERSION;
      const r: FileWriteOutcome = await api.fs.write(file, mergedText, panel.id, expected, {
        allowMissing: expected?.hash === MISSING_HASH,
      });
      if (!stillOpen()) return;
      if (r.ok) {
        // 写盘期间可以取消对比继续编辑。回执只推进保存基线，新输入留在草稿里。
        if (editGen.current === generation) onInput(mergedText);
        setSaved(mergedText);
        setBase(r.version ?? null);
        setMerge(null);
        setConflict(null);
        if (r.version) void api.panel.patch(panel.id, { fileVersion: r.version } as Partial<Panel>);
        return;
      }
      if (r.conflict) {
        const current = r.current ?? null;
        setConflict({ current, deleted: !current || current.hash === MISSING_HASH });
        setNote(t('磁盘上的这份在这几秒里又变了，再对比一次'));
        setMerge(null);
        return;
      }
      setNote(reasonText(r.error || t('（主进程没给原因）'), r.reason));
    } catch (e: any) {
      if (stillOpen()) setNote(reasonText(String(e?.message ?? e), 'thrown'));
    } finally {
      if (stillOpen()) setBusy(false);
    }
  };

  /** 「另存副本」：写成同目录下一个**不存在**的新文件，绝不覆盖已有文件 */
  const saveCopyAs = async () => {
    if (!panel.file || !stillOpen() || busy || (readOnly && !readOnlyDraft)) return;
    setBusy(true);
    try {
      const r = await api.fs.saveCopy(panel.file, text, panel.id);
      if (!stillOpen()) return;
      if (r.ok && r.path) {
        setNote(t('已另存为 {path}（磁盘上那一份没有动）', { path: r.path }));
        setFailure(null);
      } else setNote(t('另存失败：{why}', { why: r.error ?? t('（主进程没给原因）') }));
    } catch (e: any) {
      if (stillOpen()) setNote(t('另存失败：{why}', { why: String(e?.message ?? e) }));
    } finally {
      if (stillOpen()) setBusy(false);
    }
  };

  useEffect(() => {
    // 分屏里的编辑器共用 window。只接手归属本面板的保存快捷键。
    if (readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      if (!((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's')) return;
      if (!stillOpen() || readOnlyRef.current || e.defaultPrevented || saveShortcutPanel(e) !== panel.id) return;
      e.preventDefault();
      // 与按钮**同一个入口**：正在飞 / 有草稿 都在 save() 里判，这里只决定"要不要惊动它"
      if (panel.file && (savingRef.current || text !== saved)) void save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel.id, panel.file, text, saved, base, readOnly]);

  const editorRoot = useRef<HTMLDivElement>(null);
  const sourceInput = useRef<HTMLTextAreaElement>(null);
  const matchLayer = useRef<HTMLDivElement>(null);
  const composing = useRef({ active: false, ended: 0 });
  const [find, setFind] = useState<EditorFind | null>(null);
  const requestedFind = useRef<EditorFind | null>(null);
  const sourceHit = useRef<{ owner: EditorFind; match: FileMatch | null; value: string }>();
  const touchedSource = useRef<EditorFind | null>(null);
  const sourceText = useMemo(() => textareaText(text), [text]);
  const documentVisible = !readOnly && !merge;
  const activeFind = documentVisible && find?.mode === mode ? find : null;
  const findLabel = t('在文件内查找');
  const viewSwitch = useRef<{ top: number; left: number; pending: boolean }>();
  const changeMode = (next: EditorMode) => {
    if (mode === next) {
      if (next === 'source' && documentVisible) sourceInput.current?.focus({ preventScroll: true });
      return;
    }
    const preview = mode === 'preview' ? editorRoot.current?.querySelector<HTMLElement>('.md-view') : null;
    const previous = viewSwitch.current;
    viewSwitch.current = {
      top: preview?.scrollTop ?? previous?.top ?? 0,
      left: preview?.scrollLeft ?? previous?.left ?? 0,
      pending: true,
    };
    setMode(next);
  };

  useLayoutEffect(() => {
    const view = viewSwitch.current;
    if (!view?.pending) return;
    view.pending = false;
    if (!documentVisible) return;
    if (mode === 'source') {
      sourceInput.current?.focus({ preventScroll: true });
    } else {
      const preview = editorRoot.current?.querySelector<HTMLElement>('.md-view');
      if (preview) {
        preview.focus({ preventScroll: true });
        preview.scrollTop = view.top;
        preview.scrollLeft = view.left;
      }
    }
  }, [mode, documentVisible]);

  useLayoutEffect(() => {
    composing.current = { active: false, ended: 0 };
  }, [mode]);

  useLayoutEffect(() => {
    if (!activeFind) matchLayer.current?.replaceChildren();
    if (!find || activeFind) return;
    requestedFind.current = null;
    sourceHit.current = undefined;
    touchedSource.current = null;
    setFind(null);
  }, [find, activeFind]);

  const inCurrentFind = (current: EditorFind | null): current is EditorFind =>
    current !== null && requestedFind.current === current && stillOpen();

  const onSourceMatch = (match: FileMatch | null) => {
    const input = sourceInput.current;
    const layer = matchLayer.current;
    if (activeFind?.mode !== 'source' || !inCurrentFind(activeFind) || !input || !layer || input.value !== sourceText) return;
    sourceHit.current = { owner: activeFind, match, value: input.value };
    if (!match || input.ownerDocument.activeElement === input || !editorRoot.current?.contains(input.ownerDocument.activeElement)) {
      layer.replaceChildren();
      return;
    }
    input.setSelectionRange(match.start, match.end);
    showTextareaMatch(input, layer, match);
  };

  useLayoutEffect(() => {
    // 正文变了但命中偏移相同时，查找栏不重复通知，排版仍需重新测量。
    const last = sourceHit.current;
    if (last && last.owner === activeFind && last.value !== sourceText) onSourceMatch(last.match);
  }, [activeFind, sourceText]);

  useLayoutEffect(() => {
    const input = sourceInput.current;
    const layer = matchLayer.current;
    if (activeFind?.mode !== 'source' || !input || !layer || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const last = sourceHit.current;
      if (last?.owner === activeFind && inCurrentFind(activeFind) && last.match && last.value === input.value
        && input.ownerDocument.activeElement !== input && layer.firstElementChild) {
        showTextareaMatch(input, layer, last.match, false);
      }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [activeFind]);

  const openFind = () => {
    const root = editorRoot.current;
    if (!root || !documentVisible || composing.current.active) return;
    if (activeFind) {
      const query = root.querySelector<HTMLInputElement>('.file-find-bar input');
      query?.focus({ preventScroll: true });
      query?.select();
      if (activeFind.mode === 'source' && sourceHit.current?.owner === activeFind) onSourceMatch(sourceHit.current.match);
      return;
    }

    let session: EditorFind;
    if (mode === 'source') {
      const input = sourceInput.current;
      if (!input) return;
      const { value, selectionStart: start, selectionEnd: end, selectionDirection: direction } = input;
      session = {
        mode, initialQuery: findSeed(value.slice(start, end)),
        original: { value, start, end, direction, top: input.scrollTop, left: input.scrollLeft },
      };
    } else {
      const preview = root.querySelector('.md-view');
      const selected = root.ownerDocument.getSelection();
      const initialQuery = selected && preview?.contains(selected.anchorNode) && preview.contains(selected.focusNode)
        ? findSeed(selected.toString()) : '';
      session = { mode, initialQuery };
    }
    requestedFind.current = session;
    setFind(session);
  };

  const closeFind = () => {
    if (!inCurrentFind(activeFind)) return;
    requestedFind.current = null;
    const last = sourceHit.current;
    sourceHit.current = undefined;
    const sourceWasFocused = touchedSource.current === activeFind;
    touchedSource.current = null;
    setFind(null);
    if (activeFind.mode !== 'source') return;
    const input = sourceInput.current;
    const focused = input?.ownerDocument.activeElement;
    if (!input || !focused || focused === input || !editorRoot.current?.contains(focused)) return;

    const hadMatch = last?.owner === activeFind && last.match !== null && last.value === input.value;
    const restore = !hadMatch && !sourceWasFocused && activeFind.original.value === input.value;
    const { original } = activeFind;
    const top = restore ? original.top : input.scrollTop;
    const left = restore ? original.left : input.scrollLeft;
    if (restore) input.setSelectionRange(original.start, original.end, original.direction);
    input.focus({ preventScroll: true });
    input.scrollTop = top;
    input.scrollLeft = left;
  };

  const onFindKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!documentVisible || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)
      || composing.current.active || imeOwnsKey(event, composing.current.ended)) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      openFind();
    } else if (event.key === 'Escape' && activeFind?.mode === 'source' && event.target === sourceInput.current) {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  };

  const copy = () => void navigator.clipboard?.writeText(text ?? '');

  return (
    <div
      className="editor-body"
      ref={editorRoot}
      data-ensoul-refresh-draft={dirty || saving ? 'true' : undefined}
      onKeyDown={onFindKey}
      onCompositionStart={() => { composing.current = { active: true, ended: 0 }; }}
      onCompositionEnd={() => { composing.current = { active: false, ended: Date.now() }; }}
    >
      <div className="editor-bar">
        <span className="editor-path" title={panel.file ?? ''}>
          {panel.file ?? t('未命名')}
        </span>
        {dirty && (!readOnly || readOnlyDraft) && !saving && (
          <span className="editor-dirty" title={t('未保存')}>
            ●
          </span>
        )}
        {saving && (
          <span className="editor-saving" role="status">
            {t('正在保存…')}
          </span>
        )}
        {!readOnly && (
          <div className="editor-tools">
            <button className={mode === 'preview' ? 'is-on' : ''} aria-pressed={mode === 'preview'} onClick={() => changeMode('preview')}>
              {t('预览')}
            </button>
            <button className={mode === 'source' ? 'is-on' : ''} aria-pressed={mode === 'source'} onClick={() => changeMode('source')}>
              {t('源码')}
            </button>
            {panel.file && (
              <button
                className={dirty ? 'is-dirty' : ''}
                onClick={() => void save()}
                title={saving ? t('正在保存…') : t('保存（Ctrl+S）')}
              >
                <IconSave />
              </button>
            )}
            {documentVisible && (
              <button
                type="button"
                className={activeFind ? 'is-on' : ''}
                aria-label={findLabel}
                aria-expanded={Boolean(activeFind)}
                aria-keyshortcuts="Control+F Meta+F"
                title={findLabel + ' (Ctrl/⌘+F)'}
                onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
                onClick={openFind}
              >
                <IconSearch />
              </button>
            )}
            <button onClick={copy} title={t('复制全文')}>
              <IconCopy />
            </button>
          </div>
        )}
      </div>

      {!readOnly && failure && (
        <div className="editor-note" role="status">
          <span>{note}</span>
          <div className="editor-note-actions">
            <button onClick={() => void save()} disabled={saving} title={t('再存一次')}>
              {t('重试')}
            </button>
            <button onClick={() => void saveCopyAs()} disabled={saving} title={t('另存成一个新文件，不覆盖磁盘上那一份')}>
              {t('另存副本')}
            </button>
            <button onClick={() => { setFailure(null); setNote(''); }} title={t('知道了')}>
              ×
            </button>
          </div>
        </div>
      )}

      {(!failure || readOnly) && note && (
        <div className="editor-note" role="status">
          <span>{note}</span>
          <button onClick={() => setNote('')} title={t('知道了')}>
            ×
          </button>
        </div>
      )}

      {!readOnly && conflict && (
        <div className="editor-conflict">
          <span className="editor-conflict-text">
            {conflict.current && conflict.deleted
              ? t('这个文件已经不在了（可能被删掉或移走）。你的草稿还在，选一条往下走：')
              : t('磁盘上的这份在你打开之后被别人改过了。你的草稿还在，选一条往下走：')}
          </span>
          <div className="editor-conflict-actions">
            <button onClick={() => void openMerge()}>{t('对比后合并')}</button>
            <button onClick={() => void saveCopyAs()}>{t('另存副本')}</button>
            <button className="is-danger" onClick={() => void save(true)}>{t('确认覆盖')}</button>
          </div>
        </div>
      )}

      {activeFind?.mode === 'source' && (
        <FileFindBar
          text={sourceText}
          initialQuery={activeFind.initialQuery}
          initialOffset={activeFind.original.start}
          onMatch={onSourceMatch}
          onClose={closeFind}
        />
      )}

      {readOnly ? (
        <div className="md-view">
          <p role="status">{previewMessage}</p>
          {readOnlyDraft ? (
            <>
              <button onClick={() => void saveCopyAs()} disabled={busy}>{t('另存副本')}</button>
              <pre>{text}</pre>
            </>
          ) : previewDetails && previewDetails !== previewMessage ? (
            <pre>{previewDetails}</pre>
          ) : null}
        </div>
      ) : merge ? (
        <div className="editor-merge">
          <div className="editor-merge-head">
            <span>{t('逐处挑留哪一边，最后按「合并并保存」写回')}</span>
            <div className="editor-merge-actions">
              <button onClick={() => void saveMerged()}>{t('合并并保存')}</button>
              <button onClick={() => setMerge(null)}>{t('取消')}</button>
            </div>
          </div>
          <div className="editor-merge-body">
            {merge.segments.length === 1 && merge.segments[0].kind === 'same' ? (
              <div className="muted">{t('（两边的文字一模一样）')}</div>
            ) : null}
            {rows.map(({ seg, di }, idx) =>
              seg.kind === 'same' ? (
                seg.lines.length > 8 ? (
                  <div key={`s${idx}`} className="editor-merge-more">
                    {t('…相同的 {n} 行…', { n: seg.lines.length })}
                  </div>
                ) : (
                  <div key={`s${idx}`} className="editor-merge-same">
                    {seg.lines.map((line, k) => (
                      <div key={`s${idx}-${k}`}>{line || '\u00a0'}</div>
                    ))}
                  </div>
                )
              ) : (
                <div key={`d${idx}`} className="editor-merge-hunk">
                  <div className="editor-merge-pick">
                    <button
                      className={merge.picks[di] === 'mine' ? 'is-on' : ''}
                      onClick={() => pickHunk(di, 'mine')}
                    >
                      {t('用我的')}
                    </button>
                    <button
                      className={merge.picks[di] === 'theirs' ? 'is-on' : ''}
                      onClick={() => pickHunk(di, 'theirs')}
                    >
                      {t('用磁盘的')}
                    </button>
                    <span className="editor-merge-which">{t('第 {n} 处不同', { n: di + 1 })}</span>
                  </div>
                  <div className="editor-merge-sides">
                    <MergeSide label={t('我的')} lines={seg.mine} empty={'\u00a0'} />
                    <MergeSide label={t('磁盘的')} lines={seg.theirs} empty={t('（这里磁盘上没有内容）')} />
                  </div>
                </div>
              ),
            )}
          </div>
        </div>
      ) : mode === 'preview' ? (
        <MarkdownFilePreview
          text={text}
          finding={activeFind?.mode === 'preview'}
          initialQuery={activeFind?.initialQuery}
          onClose={closeFind}
        />
      ) : null}
      {/* 保留编辑过的输入框，来回看预览时浏览器能接续原来的选区和撤销栈。 */}
      {documentVisible && (mode === 'source' || viewSwitch.current) && (
        <div
          hidden={mode !== 'source'}
          style={{ position: 'relative', display: mode === 'source' ? 'flex' : 'none', flex: 1, minHeight: 160, minWidth: 0 }}
        >
          <textarea
            className="body-code"
            ref={sourceInput}
            style={{ minWidth: 0 }}
            value={sourceText}
            spellCheck={false}
            onChange={(e) => onTextareaChange(e.target.value)}
            onFocus={() => {
              touchedSource.current = activeFind;
              matchLayer.current?.replaceChildren();
            }}
            onScroll={(e) => {
              if (matchLayer.current) syncTextareaMatchLayer(e.currentTarget, matchLayer.current);
            }}
            placeholder={t('在这里写点什么；左边点一个文件会把内容读进来，Ctrl+S 存回磁盘。')}
          />
          {/* 查找栏挂载时就会报告首个命中，因此着色层随源码视图常驻。 */}
          <div
            className="editor-find-hit-layer"
            aria-hidden="true"
            ref={matchLayer}
            style={{ position: 'absolute', overflow: 'hidden', pointerEvents: 'none' }}
          />
        </div>
      )}
    </div>
  );
}
