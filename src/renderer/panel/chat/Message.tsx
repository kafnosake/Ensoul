import React, { useMemo, useRef, useState } from 'react';
import type { ChatStats, Panel } from '../../../shared/types';
import { renderMarkdown } from '../../ui/markdown';
import { stripDisplayedMentionTags } from './display-mentions';
import { MessageCopyButton, MessageFooter } from './MessageFooter';
import { shotUrl } from './format';
import { ShotActions } from './ShotActions';
import { imageTriggerProps } from '../../ui/image-open';
import { openArtifactMenu } from '../../ui/artifact-menu';
import { fileUrl, findImagePathIn, isElidedPath, isImagePath, looksLikeFile, mediaSrcOf, nameOf, openPath, toAbs, useServiceBase, useWorkspaceRoot } from '../../ui/file-open';
import { panelType } from '../registry';
import { useWorkspace, workspaceNow, workspaceRootSnapshot } from '../../core/useWorkspace';
import { IconCode, IconEdit, IconQuote, IconResend } from '../../ui/icons';
import { focusConversationPanel } from '../../ui/panel-focus';
import { getToolStepMode, type ToolStepMode } from '../../ui/theme';
import { t, useLang } from '../../core/i18n';
import { imeOwnsKey, isImeComposing } from './imeKeys';
import { readMessageEditDraft, useMessageEditDraft, writeMessageEditDraft } from './message-edit-drafts';

/**
 * 提案块的认法跟主进程一致（两个以上的 < / >）—— 这里兜两头：
 * 流式过程中标记还没闭合、以及主进程没认出来而留在历史里的残留。
 * 认出来就把正文和提案切开：正文照常渲染，提案画成一张能看懂的小卡。
 */
const PROP_OPEN = /<{2,}\s*FLOAT_EDIT\s*>{2,}/;
const PROP_CLOSE = /<{2,}\s*END_FLOAT_EDIT\s*>{2,}/;

function splitProposal(content: string) {
  const mo = PROP_OPEN.exec(content);
  if (!mo) return null;
  const rest = content.slice(mo.index + mo[0].length);
  const mc = PROP_CLOSE.exec(rest);
  const raw = (mc ? rest.slice(0, mc.index) : rest).trim();
  const tail = mc ? rest.slice(mc.index + mc[0].length) : '';
  const jsonText = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  let proposal: any = null;
  try {
    proposal = JSON.parse(jsonText);
  } catch {
    // 流式还没写完、或者 JSON 坏了 —— 下面按"没解析出来"画，不猜
  }
  return { body: (content.slice(0, mo.index) + tail).trim(), raw, proposal };
}

/**
 * read_file 的回执是一个信封：`<path>…</path><type>file</type><content>…</content>`。
 *
 * 以前它整份进 `<pre>`，用户展开看到的就是一堆夹着标签的原始文字。拆开之后
 * 两段话就分开了：**哪个文件**（可点，扔到查看器里看）、**正文多少行**、
 * 以及 agent 原来给的“从第几行开始读”的 footer。
 *
 * 正文里那些 `12: ` 前缀是主进程加的**行号**，原样摆着：这里不去剥它 ——
 * 代码行本身就可能以 `12: ` 开头，剥错一行比不剥难查得多。
 */
/**
 * 把消息**开头连续**的 `> ...` 引用块抽出来。
 *
 * 为什么只抽开头：正文中间也常有 `> 引文`，那是用户写的内容，不该被折叠。
 * 而引用块（划词引用、元素标记）永远是拼在正文最前面的（见 ChatDock 的 mergeQuotes）。
 *
 * 返回 `blocks` 是这段引用里**有几条 `>` 行**，用来显示「引用 N 行」。
 */
function splitQuotedBlocks(text: string): { quote: string; rest: string; blocks: number } {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim().startsWith('>')) out.push(l);
    else break;
  }
  if (!out.length) return { quote: '', rest: text, blocks: 0 };
  // 引用块后面那个空行属于分隔，不算正文
  let k = i;
  while (k < lines.length && !lines[k].trim()) k += 1;
  return { quote: out.join('\n'), rest: lines.slice(k).join('\n'), blocks: out.length };
}

function splitReadOut(out: string): { file: string; body: string; footer: string } | null {
  const m = /<path>([\s\S]*?)<\/path>[\s\S]*?<content>\n?([\s\S]*?)\n?<\/content>/.exec(out);
  if (!m) return null;
  const file = m[1].trim();
  const lines = (m[2] ?? '').split('\n');
  // 末尾那句 footer 单独摆（它是给模型的指路语，不该混在代码里）
  const last = (lines[lines.length - 1] ?? '').trim();
  const footer = /^\((End of file|Showing lines|Output capped)/.test(last) ? last : '';
  if (footer) lines.pop();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return { file, body: lines.join('\n'), footer };
}

function PanelMention({ id, title }: { id: string; title: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button
        className="msg-mention"
        title={t('切到这块面板去看')}
        onClick={async () => setFailed(!(await focusConversationPanel(id)))}
      >
        <span className="mm-icon">▣</span>
        <span className="mm-name">{title || t('面板')}</span>
      </button>
      {failed && <span className="muted" role="status">{t('打不开')}</span>}
    </>
  );
}

/** 一条消息：用户靠右，助手靠左，都带角色和时间 —— 主流编辑器都长这样 */
// 用 memo 包住：流式输出时父组件每帧重渲染，历史消息不能跟着每帧重新解析一遍 markdown。
export const Message = React.memo(function Message({
  panel,
  id,
  findResult,
  role,
  content,
  edited,
  at,
  streaming,
  stepMode,
  stats,
  videos, images,
  mentions,
  assignees,
  steer,
  onQuoteImage,
  onEditUserMsg,
  onResendUserMsg,
}: {
  panel: Panel;
  id: string;
  findResult?: boolean;
  role: string;
  content: string;
  edited?: boolean;
  at: number;
  streaming?: boolean;
  stepMode?: ToolStepMode;
  stats?: ChatStats;
  /** 这条消息带的图（磁盘路径） */
  images?: string[];
  /** 这条消息带的视频（磁盘路径 + 可选首帧封面）—— 摆成能直接播的卡，不是一行文件名 */
  videos?: { path: string; poster?: string }[];
  /** 这是用户跑到一半插进去的话（不是开场那一轮） */
  steer?: boolean;
  /**
   * 这句话 `#` 到的面板 id —— 正文里那几段 `#面板:「标题」` 会被剥掉，
   * 换成下面那排徽章（点一下切到那块面板去看）。
   *
   * 为什么剥掉而不是留着：人写这句话时看到的是自己挑的"那个面板"，
   * 不是一串方括号；留着原文等于把内部编码摊在他脸上。
   */
  mentions?: string[];
  /**
   * 这句话 `@` 到的那几个要派活的人（`kind:id`）—— 跟面板徽章分两排画：
   * `#` 说的是"哪一块"，`@` 说的是"交给谁"，混在一起会让人以为叫的人也是块面板。
   */
  assignees?: string[];
  /** 引用这张图 */
  onQuoteImage?: (imgUrl: string) => void;
  /** 编辑用户消息 */
  onEditUserMsg?: (msgId: string, newContent: string) => Promise<{ ok: boolean; error?: string }>;
  /** 原会话已关闭时返回 false；成功发起后由聊天面板展示发送回执。 */
  onResendUserMsg?: (msgId: string, newText: string) => false | Promise<void>;
}) {
  const { t } = useLang();
  const mine = role === 'user';
  const isTool = role === 'tool';
  const time = new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  // 正文里如果混着 <<<FLOAT_EDIT>>> 提案块：切开，标记原文永远不直接示人
  const prop = content.includes('FLOAT_EDIT') ? splitProposal(content) : null;
  const body = prop ? prop.body : content;
  /**
   * 开头的 `> ...` 引用块（划词引用 / 元素标记都是这个形状）单独抽出来，
   * 折叠成一个可点开的徽章 —— 不然一条标记就占满整屏，用户自己说的话都看不见了。
   *
   * 只抽**开头连续**的那一段：正文中间也可能有 `> 引文`，那是内容，不该被折叠。
   */
  const quoted = mine ? splitQuotedBlocks(body) : { quote: '', rest: body, blocks: 0 };
  const shownBodyRaw = quoted.rest;
  /**
   * 两种标记都从正文里剥出去 —— 它们各自换成一枚徽章（见下面 mentionEl）。
   * 只在**用户消息**上剥：那几段标记本来就是输入框挑的时候插进来的。
   */
  const mentionIds = mine && mentions && mentions.length ? mentions : [];
  const assigneeList = mine && assignees && assignees.length ? assignees : [];
  const shownBody = stripDisplayedMentionTags(shownBodyRaw, {
    panels: mentionIds.length > 0,
    assignees: assigneeList.length > 0,
  });
  /**
   * 被点名的那几块面板 + 被点名那几路活 —— 名字都从广播里现取。
   *
   * 为什么不把名字存进消息：面板标题会改、那块也会关；部门也会改名、会被撤掉。
   * 存进历史就是一份会过期的快照；现取的话，改过名之后徽章上显示的仍是它**今天**叫什么。
   */
  const wsForMentions = useWorkspace(mentionIds.length > 0 || assigneeList.length > 0);
  const mentionEl = mentionIds.length ? (
    <div className="msg-mentions">
      {mentionIds.map((mid) => (
        <PanelMention key={mid} id={mid} title={(wsForMentions?.panels?.[mid]?.title || '').trim()} />
      ))}
    </div>
  ) : null;
  /**
   * 「这活交给谁」那一排 —— `kind:id` 里 id 用来现查名字（`ws.mentionables` 就是
   * 输入框名单的来源，和用户当时看到的是同一份）。
   *
   * 两种**分成两排**：一排是"我说的是哪个东西"，另一排是"交给谁干"，
   * 混在一起会让人以为 @ 到的那个部门也是一块面板。
   */
  const assigneeEl = assigneeList.length ? (
    <div className="msg-mentions is-assignees">
      {assigneeList.map((key) => {
        const [kind, id] = key.split(':');
        const hit = (wsForMentions?.mentionables ?? []).find((m) => m.kind === kind && m.id === id);
        return (
          <span key={key} className={`msg-mention is-who is-${kind}`} title={hit?.hint || ''}>
            <span className="mm-icon">{kind === 'preset' ? '⚙' : '☰'}</span>
            <span className="mm-name">{hit?.name || id}</span>
            <span className="pp-tag">{kind === 'preset' ? t('预设') : t('部门')}</span>
          </span>
        );
      })}
    </div>
  ) : null;
  const [quoteOpen, setQuoteOpen] = useState(false);
  const markdown = React.useMemo(
    () => renderMarkdown(shownBody, { copyCodeBlocks: true, filePanelId: panel.id }),
    [shownBody, panel.id],
  );

  // 工具行里那个路径可能是相对工作区的（`view demo.png`）—— 要拼 file:// 得有根
  const rootAbs = useWorkspaceRoot();

  const editKey = mine && onEditUserMsg ? JSON.stringify([rootAbs, panel.id, panel.createdAt, id]) : null;
  const editDraft = useMessageEditDraft(editKey);
  const editing = Boolean(editDraft);
  const savingEdit = Boolean(editDraft?.saving);
  const editToken = editDraft?.token;
  const editIme = useRef<{ token?: symbol; composing: boolean; endedAt: number }>({ composing: false, endedAt: 0 });
  const requestEditFocus = useRef<symbol>();
  const focusEditInput = React.useCallback((input: HTMLTextAreaElement | null) => {
    if (input && requestEditFocus.current && requestEditFocus.current === editToken) {
      requestEditFocus.current = undefined;
      input.focus({ preventScroll: true });
    }
  }, [editToken]);
  const currentEdit = () => {
    const current = editKey === null ? undefined : readMessageEditDraft(editKey);
    return current?.token === editToken ? current : undefined;
  };
  const openEdit = () => {
    if (editKey === null || readMessageEditDraft(editKey)) return;
    const token = Symbol();
    requestEditFocus.current = token;
    writeMessageEditDraft(editKey, { token, original: body, text: body });
  };
  const changeEdit = (text: string) => {
    const draft = currentEdit();
    if (editKey !== null && draft && !draft.saving && draft.text !== text) {
      writeMessageEditDraft(editKey, { ...draft, text });
    }
  };
  const cancelEdit = () => {
    const draft = currentEdit();
    if (editKey !== null && draft && !draft.saving) writeMessageEditDraft(editKey, undefined);
  };
  const saveEdit = async (resend = false) => {
    if (editKey === null || !onEditUserMsg) return;
    const draft = currentEdit();
    const text = draft?.text.trim();
    const ime = editIme.current;
    if (!draft || !text || draft.saving || (ime.token === draft.token && ime.composing)) return;

    const pending = { ...draft, saving: true, error: undefined };
    writeMessageEditDraft(editKey, pending);
    let result: { ok: boolean; error?: string };
    try {
      result = await onEditUserMsg(id, text);
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : undefined };
    }
    // The row can unmount during the request. Settle only the original attempt.
    if (readMessageEditDraft(editKey) !== pending) return;
    if (!result?.ok) {
      writeMessageEditDraft(editKey, { ...draft, error: result?.error || t('保存失败') });
      return;
    }
    if (resend && (workspaceRootSnapshot() !== rootAbs || onResendUserMsg?.(id, text) === false)) {
      writeMessageEditDraft(editKey, { ...draft, original: text, text, error: t('修改已保存，消息未重发。可以在这里重试。') });
      return;
    }
    writeMessageEditDraft(editKey, undefined);
  };

  /**
   * 图怎么摆：**用户自己发的在上面，助手发的在下面**。
   * 点开看大图，悬停时支持快捷引用
   */
  const shotsEl = images && images.length > 0 && (
    <div className={`msg-shots${mine ? '' : ' is-big'}`}>
      {images.map((s, i) => (
        <div className="msg-shot-wrap" key={i}>
          <img
            src={shotUrl(s)}
            alt=""
            title={t('点开看大图（能标注、能看生成参数）')}
            {...imageTriggerProps(s, panel.id)}
            /* 右键提供保存、资源管理器和复制路径等文件操作。 */
            onContextMenu={(e) => openArtifactMenu(e, s)}
          />
          {onQuoteImage && (
            <button
              className="msg-shot-quote-btn"
              title={t('引用这张图片')}
              onClick={(e) => {
                e.stopPropagation();
                onQuoteImage(s);
              }}
            >
              <IconQuote />
            </button>
          )}
          <ShotActions path={s} workspace={workspaceNow()?.workspace ?? rootAbs} />
        </div>
      ))}
    </div>
  );

  /**
   * 视频怎么摆：跟图同一块地方，但**每一段都是一张能直接播的卡**。
   *
   * 视频优先使用 send_video 通过 ffmpeg 生成的 poster，失败时由浏览器解码首帧。
   */
  const videosEl = videos && videos.length > 0 && (
    <div className="msg-videos">
      {videos.map((v, i) => (
        <VideoCard key={i} path={String(v.path || '')} poster={v.poster} panelId={panel.id} />
      ))}
    </div>
  );

  // 动作只占一行：摘要在这儿，输出点开才看 —— 不然一条动作就吃掉半屏。
  // 但**失败的那几步默认摊开**：构建没过、命令报错正是最需要被看见的东西，
  // 成功的读文件没人会去点开。
  if (isTool) {
    const [headRaw, ...rest] = content.split('\n');
    const out = rest
      .join('\n')
      .replace(/^\s*```[a-z]*\s*/i, '')
      .replace(/```\s*$/, '')
      .trim();
    // 只认工具自己报的失败标记。不要拿 /Error|错误/ 去扫整段输出 ——
    // 读源码时正文里本来就有 "Error"，那会把一大堆正常的读取也摊开，又变成噪音。
    const bad = /工具执行失败|没有这个工具|没能启动|没停下来|构建没过|构建起不来|没有执行|（退出码 [1-9]|^Error|^SyntaxError|not recognized|No such file/m.test(out);

    // 规整工具头为现代 CLI / DevTools 国际化风格，兼容历史旧格式与 markdown 标记
    let head = headRaw.replace(/\*\*/g, '').trim();
    head = head.replace(/^斜杠命令\s*\//, '/');
    head = head.replace(/^跑命令[：:]\s*/, 'run ');
    head = head.replace(/^搜\s+/, 'search ');
    head = head.replace(/^读\s+/, 'read ');
    head = head.replace(/^写\s+/, 'write ');
    head = head.replace(/^改\s+/, 'edit ');
    head = head.replace(/^看目录\s+/, 'list ');
    head = head.replace(/^正则检索\s+/, 'grep ');
    head = head.replace(/^文件匹配\s+/, 'glob ');
    head = head.replace(/^查看图片\s+/, 'view ');
    head = head.replace(/^构建项目\b/, 'build');
    head = head.replace(/^启动项目\b/, 'start');
    head = head.replace(/^停止项目\b/, 'stop');
    head = head.replace(/^构建并重启项目\b/, 'restart');
    head = head.replace(/^看项目状态\b/, 'status');
    head = head.replace(/^读项目日志\b/, 'logs');

    // 拆分出指令动词与目标参数：斜杠命令保留 cmd 徽标，工具调用直接以动词为主体（如 run / search / read），更清爽自然
    const isSlash = head.startsWith('/');
    let verb = '';
    let target = '';
    if (isSlash) {
      const m = head.match(/^(\/[\w\u4e00-\u9fa5-]+)(?:\s+(.*))?$/);
      verb = m ? m[1] : head;
      target = m && m[2] ? m[2] : '';
    } else {
      const sp = head.indexOf(' ');
      if (sp > 0) {
        verb = head.slice(0, sp);
        target = head.slice(sp + 1);
      } else {
        verb = head;
      }
    }

    const activeMode = stepMode ?? getToolStepMode();
    const isCompact = activeMode === 'compact';
    const isDetailed = activeMode === 'detailed';
    const isExpanded = activeMode === 'expanded';

    // 变更/运行类操作（写、改、运行、启停等）
    const isMutatingOrRun = /^(run|edit|write|build|start|restart|stop|delete|rm|mkdir|install|exec|bash|cmd)/i.test(verb);

    // 梯度展开策略：
    // - expanded: 全部展开
    // - detailed: 变更/运行类及出错操作自动展开，只读类操作折叠
    // - standard: 仅出错操作自动展开
    // - compact: 全部折叠为单行，失败项用红点提示，点击可展开。
    const isOpen =
      isExpanded
        ? true
        : isDetailed
        ? (bad || isMutatingOrRun)
        : isCompact
        ? false
        : bad;

    /**
     * 这一步到底看了哪张图。两处来路，都得认：
     *   · `view <路径>`（read_image）—— 直接就是目标
     *   · 插件工具（出图 / 预览 / 截图）—— 路径写在输出里，取第一张像图的
     * 认不出来就是空串，下面那一块整个不渲染。
     */
    // ⚠ 两个坑，都踩过（表现都是「图裂了，alt 里剩半截路径」）：
    //   1) 字符类里**不能排除冒号**。旧写法 `[^\s"'“”，。()（）：:]` 会把 `C:/…` 的盘符
    //      连根吃掉，只剩 `~`，拼出来是 `file:///~` —— Windows 上不存在的路径。
    //      → 绝对路径整段保留（见下面 findImagePathIn）。
    //   2) read_image 带裁剪参数时，动作行末尾会挂一段 `[crop 60,280 420×440]`，
    //      那不是路径的一部分：不剥掉，isImagePath 就认不出来（以 `]` 结尾）。
    const targetPath = target.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
    /*
     * 动作参数中的路径可能被省略。遇到省略路径时，从工具输出中提取完整路径。
     */
    const shotPath =
      verb === 'view' && isImagePath(targetPath) && !isElidedPath(targetPath)
        ? targetPath
        : findImagePathIn(out);
    const shotAbs = isImagePath(shotPath) ? toAbs(shotPath, rootAbs) : '';

    /**
     * read_file 的回执是个信封（`<path>…</path><content>…</content>`）。
     * 能拆开就画成“文件名 + 行数 + 正文”的代码块 —— “它到底读了什么”一眼看得见；
     * 拆不开（别的工具、或格式不对）就还是原来那段原样输出。
     */
    const read = verb === 'read' ? splitReadOut(out) : null;

    const outLines = out ? out.split('\n').length : 0;
    const rowClass = [
      'tool-row',
      `mode-${activeMode}`,
      isCompact && 'is-compact',
      isDetailed && 'is-detailed',
      bad && 'is-bad',
    ].filter(Boolean).join(' ');

    return (
      <details className={rowClass} open={isOpen}>
        <summary>
          {isCompact ? (
            <span className="tool-dot" title={bad ? t('执行异常 (点击展开)') : t('点击展开输出')} />
          ) : (
            <span className="tool-arrow" />
          )}
          <span className="tool-head">
            <span className={`tool-verb${isSlash ? ' is-cmd' : ''}`}>{verb}</span>
            {target &&
              (looksLikeFile(targetPath) ? (
                /* 这一步读写/查看的就是某个文件：点它直接在查看器里打开那个文件，
                   而不是靠人照着路径自己再去找一遍。要拦住默认行为 —— 这是一行
                   <summary>，不拦的话点完会把这一步折起来。 */
                <button
                  className="tool-target is-link"
                  title={`${targetPath} · ${t('点开在查看器里看')}`}
                  onContextMenu={(e) => openArtifactMenu(e, targetPath)}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void openPath(targetPath, panel.id);
                  }}
                >
                  {target}
                </button>
              ) : (
                <span className="tool-target" title={target}>{target}</span>
              ))}
          </span>
          {isDetailed && (
            <span className="tool-badge">
              {bad ? t('异常') : isMutatingOrRun ? t('已执行') : `${outLines}L`}
            </span>
          )}
          <span className="tool-time">{time}</span>
        </summary>
        {/* 这一步读的要是图，就把它摆出来 —— 让“模型看见了什么”直接落在眼前，
            而不是逼人去别处再开一次（read_image 的动作行就是 `view <路径>`）。 */}
        {shotAbs && (
          <div className="tool-shot">
            <img
              src={shotUrl(shotAbs)}
              alt={shotPath}
              title={`${shotPath} · ${t('点开看大图（能标注、能看生成参数）')}`}
              {...imageTriggerProps(shotAbs, panel.id)}
              onContextMenu={(e) => openArtifactMenu(e, shotPath)}
            />
          </div>
        )}
        {read ? (
          <div className="tool-read">
            <div className="tool-read-head">
              <button
                className="tool-read-name"
                title={`${read.file} · ${t('点开在查看器里看')}`}
                onClick={() => void openPath(read.file, panel.id)}
              >
                <IconCode />
                {read.file.split('/').pop() || read.file}
              </button>
              <span className="tool-read-note">{t('{n} 行', { n: read.body ? read.body.split('\n').length : 0 })}</span>
              <span className="tool-read-path" title={read.file}>{read.file}</span>
            </div>
            <pre className="tool-read-body"><code>{read.body || t('（空文件）')}</code></pre>
            {read.footer && <div className="tool-read-foot">{read.footer}</div>}
          </div>
        ) : (
          <pre className="tool-out">{out || t('（没有输出）')}</pre>
        )}
      </details>
    );
  }

  return (
    <div
      className={`msg msg-${mine ? 'user' : 'assistant'}${streaming ? ' is-streaming' : ''}`}
      data-msg-id={id}
      tabIndex={findResult ? -1 : undefined}
      data-find-result={findResult || undefined}
    >
      <div className="msg-main">
        {!mine && (
          <div className="msg-meta">
            <span>{t('助手')}</span>
            {edited && <span className="msg-tag">{t('已改写面板')}</span>}
            <span className="msg-time">{time}</span>
          </div>
        )}
        {mine && (steer || edited) && (
          <div className="msg-meta">
            {steer && <span className="msg-tag">{t('插话')}</span>}
            {edited && <span className="msg-tag">{t('已改写面板')}</span>}
          </div>
        )}
        <div className="msg-body">
          {mine && videosEl}
          {mine && shotsEl}
          {/*
            引用块（划词引用 / 元素标记）折叠成一个小彽章。
            内容一个字不少，只是不摊在对话里 —— 点一下展开。
          */}
          {quoted.quote && !editing && (
            <div className={'msg-quote-fold' + (quoteOpen ? ' is-open' : '')}>
              <button className="mqf-head" onClick={() => setQuoteOpen((v) => !v)}>
                <span className="mqf-caret">{quoteOpen ? '▾' : '▸'}</span>
                <span className="mqf-label">{t('引用 {n} 行', { n: quoted.blocks })}</span>
              </button>
              {quoteOpen && (
                <div className="mqf-body">{renderMarkdown(quoted.quote, { filePanelId: panel.id })}</div>
              )}
            </div>
          )}
          {editDraft ? (
            <div className="msg-user-edit" aria-busy={savingEdit}>
              <textarea
                ref={focusEditInput}
                className="msg-user-edit-input"
                aria-label={t('编辑消息')}
                value={editDraft.text}
                readOnly={savingEdit}
                onChange={(e) => changeEdit(e.target.value)}
                onCompositionStart={() => { editIme.current = { token: editToken, composing: true, endedAt: 0 }; }}
                onCompositionEnd={(e) => {
                  editIme.current = { token: editToken, composing: false, endedAt: Date.now() };
                  changeEdit(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if (currentEdit()?.saving) return;
                  const ime = editIme.current.token === editToken ? editIme.current : undefined;
                  if (ime?.composing || imeOwnsKey(e, ime?.endedAt ?? 0)) {
                    if (ime && !ime.composing && !isImeComposing(e)) ime.endedAt = 0;
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelEdit();
                  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void saveEdit();
                  }
                }}
                rows={Math.max(2, Math.min(10, editDraft.text.split('\n').length))}
              />
              {editDraft.error && <div className="msg-edit-error" role="alert">{editDraft.error}</div>}
              <div className="msg-user-edit-actions">
                <button className="mue-btn cancel" disabled={savingEdit} onClick={cancelEdit} title={t('取消修改 (Esc)')}>
                  {t('取消')}
                </button>
                <button className="mue-btn save" disabled={savingEdit || !editDraft.text.trim()} onClick={() => void saveEdit()} title={t('保存修改 (Ctrl+Enter)')}>
                  {savingEdit ? t('正在保存…') : t('保存')}
                </button>
                {onResendUserMsg && (
                  <button className="mue-btn resend" disabled={savingEdit || !editDraft.text.trim()} onClick={() => void saveEdit(true)} title={t('保存并重新发送此消息')}>
                    {t('保存并重发')}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {mentionEl}
              {assigneeEl}
              {markdown}
              {prop && <PropCard prop={prop} streaming={streaming} />}
            </>
          )}
          {!mine && videosEl}
          {!mine && shotsEl}
        </div>

        {/* 用户消息气泡下方：时间戳 + 极简轻量图标（复制、编辑、重新发送） */}
        {mine && !editing && (
          <div className="msg-foot-user">
            <span className="msg-time">{time}</span>
            <div className="msg-user-actions">
              <MessageCopyButton text={body} label={t('复制')} />
              {onEditUserMsg && (
                <button
                  className="msg-act-icon"
                  title={t('编辑')}
                  onClick={openEdit}
                >
                  <IconEdit />
                </button>
              )}
              {onResendUserMsg && (
                <button
                  className="msg-act-icon"
                  title={t('重新发送')}
                  onClick={() => onResendUserMsg(id, body)}
                >
                  <IconResend />
                </button>
              )}
            </div>
          </div>
        )}

        {role === 'assistant' && !streaming && (stats ? (
          <MessageFooter panel={panel} id={id} stats={stats} content={content} />
        ) : content.trim() && (
          <div className="msg-reply-actions">
            <MessageCopyButton text={content} label={t('复制回复')} showLabel />
          </div>
        ))}
      </div>
    </div>
  );
});

/**
 * 一段视频在对话里长什么样：**首帧封面 + 播放键**，点一下才真正播。
 *
 * ── 为什么不是直接摆一个 `<video controls>` ───────────────────────────
 *
 *   · 一屏里可能有好几段，全都带 controls 会互相打架（浏览器只允许一个在播，
 *     但每个都摊着进度条、音量键，视觉上就是一排丑盒子）；
 *   · 地址不是 `file://`：拖进度条要 206，所以走 file-preview 那个只读服务
 *     （地址见 file-open 的 useServiceBase / mediaSrcOf，令牌与工作区边界在那边）。
 *
 * 所以：没点 = 只画 poster（封面 jpg，零解码）；点了 = 换成真播放器，
 * 而且是 `autoPlay`，用户已经表达过"我要看"了。
 *
 * 封面缺了就退到 `<video preload="metadata">` 自己解第一帧 —— 那也还是画面，
 * 不是文件名。
 */
function VideoCard({ path, poster, panelId }: { path: string; poster?: string; panelId: string }) {
  const [playing, setPlaying] = useState(false);
  const [bad, setBad] = useState(false);
  const svc = useServiceBase();
  const src = mediaSrcOf(svc, path);
  const cover = poster ? fileUrl(poster) : '';

  return (
    <div className="msg-video">
      {playing ? (
        <video
          className="msg-video-el"
          src={src}
          poster={cover || undefined}
          controls
          autoPlay
          playsInline
          onError={() => setBad(true)}
        />
      ) : (
        <button
          className="msg-video-cover"
          title={t('点一下播放')}
          onClick={() => setPlaying(true)}
        >
          {/* 有封面就画封面；没有就摆一个只读了元数据的 video 让它自己解首帧 */}
          {cover ? (
            <img src={cover} alt="" />
          ) : (
            <video className="msg-video-el" src={src} preload="metadata" muted onError={() => setBad(true)} />
          )}
          <span className="msg-video-play">▶</span>
        </button>
      )}
      <div className="msg-video-foot">
        <button
          className="msg-video-name"
          title={`${path} · ${t('在右边那一栏里看')}`}
          onClick={() => void openPath(path, panelId)}
          /* 右键：换个地方打开（资源管理器里定位 / 用系统播放器开 / 复制路径） */
          onContextMenu={(e) => openArtifactMenu(e, path)}
        >
          {nameOf(path)}
        </button>
        {bad && <span className="msg-video-bad">{t('播不了（编码不支持？转成 mp4 / webm 再发）')}</span>}
      </div>
    </div>
  );
}

/** 提案卡：把标记翻译成人话 —— 改了什么、为什么改，原文折起来想看再看 */
function PropCard({ prop, streaming }: { prop: NonNullable<ReturnType<typeof splitProposal>>; streaming?: boolean }) {
  const p = prop.proposal;
  const lines: string[] = [];
  if (p) {
    if (typeof p.title === 'string' && p.title) lines.push(`标题 → ${p.title}`);
    if (typeof p.kind === 'string' && p.kind) lines.push(`类型 → ${panelType(p.kind)?.label || p.kind}`);
    if (p.look) lines.push(t('外观（配色 / 密度）有改动'));
    if (p.spec) lines.push(t('面板内容有改动'));
  }
  return (
    <div className="prop-card">
      <div className="prop-title">
        <span>{t('面板改写提案')}</span>
        {streaming && <span className="prop-state">{t('正在提交…')}</span>}
      </div>
      {lines.map((l, i) => (
        <div className="prop-line" key={i}>
          {l}
        </div>
      ))}
      {!lines.length && !p && (
        <div className="prop-line">{streaming ? t('提案还没写完…') : t('这段提案没能解析出来')}</div>
      )}
      {typeof p?.rationale === 'string' && p.rationale && <div className="prop-why">{p.rationale}</div>}
      {prop.raw && !streaming && (
        <details className="prop-more">
          <summary>{t('提案原文')}</summary>
          <pre>{prop.raw}</pre>
        </details>
      )}
    </div>
  );
}
