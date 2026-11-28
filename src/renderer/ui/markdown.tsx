import React from 'react';
import { chatFileDestination, looksLikeFile, openPath, type ChatFileDestination } from './file-open';
import { openArtifactMenu } from './artifact-menu';
import { copyText } from './clipboard';
import { IconCheck, IconCopy } from './icons';
import { getLang, onLang, t } from '../../shared/i18n';
import { markdownInline } from './markdown-inline';
import { closesMarkdownFence, readMarkdownFence } from './markdown-fence';
import { listIndent, listMarker, MAX_LIST_DEPTH, stripListIndent, thematicBreak } from './markdown-list';

function CopyableCodeBlock({ code, source, language }: { code: string; source: string; language: string }) {
  React.useSyncExternalStore(onLang, getLang, getLang);
  const [receipt, setReceipt] = React.useState<{ source: string; ok: boolean } | null>(null);
  const request = React.useRef(0);
  const status = receipt?.source === source ? (receipt.ok ? 'copied' : 'failed') : 'idle';
  const label = t(status === 'copied' ? '已复制' : status === 'failed' ? '复制失败，可重试' : '复制代码');
  const Icon = status === 'copied' ? IconCheck : IconCopy;

  React.useEffect(() => {
    if (!receipt?.ok) return;
    const timer = setTimeout(() => setReceipt(current => current === receipt ? null : current), 1500);
    return () => clearTimeout(timer);
  }, [receipt]);

  const copy = async () => {
    const attempt = ++request.current;
    setReceipt(null);
    const ok = await copyText(source);
    if (attempt === request.current) setReceipt({ source, ok });
  };

  return (
    <div className="md-code-block">
      {/* 工具栏的字通过 data 属性呈现，消息的文本节点仍只有正文。 */}
      <div
        className="md-code-tools"
        onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
        onMouseUp={event => event.stopPropagation()}
      >
        {language && <span className="md-code-language" data-language={language} aria-hidden="true" />}
        <button
          className="md-code-copy"
          type="button"
          aria-label={label}
          data-label={label}
          data-status={status}
          onClick={copy}
          title={label}
        >
          <Icon />
        </button>
      </div>
      <pre className="md-pre"><code>{code}</code></pre>
    </div>
  );
}

interface MarkdownRenderOptions {
  /** 行内代码里的文件路径做成可点的按钮，默认开启。 */
  linkFiles?: boolean;
  /** 链接可点，默认开启。 */
  links?: boolean;
  /** 聊天正文显示逐块复制。其他 Markdown 默认只有代码本身。 */
  copyCodeBlocks?: boolean;
  /** 只有聊天里的显式文件链接以工作区为根，并用发起面板打开。 */
  filePanelId?: string;
}

/**
 * 极简 markdown 渲染 —— 只为让文档面板看起来像在读东西，不追求规范完备。
 * 支持：标题、粗体、行内代码、代码块、有序/无序列表、表格、链接、引用、分隔线、段落。
 *
 * Ebot 窄栏可以关闭 `opts.links` 和 `opts.linkFiles`，保留文字格式，
 * 避免链接或含点号的标识符在窄栏生成占用较大空间的按钮。
 */
export function renderMarkdown(src: string, opts?: MarkdownRenderOptions): React.ReactNode[] {
  return renderBlocks((src || '').split('\n'), opts, 0);
}

function renderBlocks(lines: string[], opts: MarkdownRenderOptions | undefined, listDepth: number): React.ReactNode[] {
  const linkFiles = opts?.linkFiles !== false;
  const links = opts?.links !== false;
  const out: React.ReactNode[] = [];
  let seq = 0;
  // 稳定的 key：同一个块在两次渲染之间必须拿到同一个 key，React 才会复用 DOM。
  // 这里以前是全局递增计数器，每次渲染 key 全变 → 整棵子树被卸载重建，
  // 流式输出时每个 token 重建一次，是界面卡死的元凶之一。
  const k = () => `md-${out.length}-${seq++}`;

  const fileButton = ({ file, line }: ChatFileDestination, label: React.ReactNode, title?: string) => (
    <button
      type="button"
      className="md-file"
      key={k()}
      title={title ?? file + ' · ' + t('打开文件')}
      onClick={() => void openPath(file, opts?.filePanelId, line)}
      onContextMenu={event => openArtifactMenu(event, file)}
    >{label}</button>
  );
  const renderParts = (parts: ReturnType<typeof markdownInline>, fileButtons: boolean): React.ReactNode => parts.map(part => {
    if (typeof part === 'string') return part;
    switch (part.kind) {
      case 'code': {
        const label = part.text;
        if (fileButtons) {
          const file = opts?.filePanelId ? chatFileDestination(label, 'code') : looksLikeFile(label) ? { file: label } : undefined;
          if (file) return fileButton(file, label);
        }
        return <code key={k()}>{label}</code>;
      }
      case 'strong': return <strong key={k()}>{renderParts(part.children, fileButtons)}</strong>;
      case 'mark': return <mark className="hl" key={k()}>{renderParts(part.children, fileButtons)}</mark>;
      case 'link': {
        const target = links && fileButtons && opts?.filePanelId ? chatFileDestination(part.href) : undefined;
        if (target) return fileButton(target, renderParts(part.children, false), part.title);
        return links
          ? <a className="md-a" href={part.href} title={part.title} target="_blank" rel="noreferrer" key={k()}>{renderParts(part.children, false)}</a>
          : <span className="md-a is-plain" key={k()}>{renderParts(part.children, false)}</span>;
      }
    }
  });
  const inline = (text: string) => renderParts(markdownInline(text), linkFiles);

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    const fence = readMarkdownFence(line);
    if (fence) {
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !closesMarkdownFence(lines[i], fence)) {
        buf.push(lines[i]);
        i += 1;
      }
      const closed = i < lines.length;
      i += 1;
      const code = buf.join('\n');
      if (opts?.copyCodeBlocks) {
        const language = fence.info.split(/\s+/, 1)[0];
        // 闭合围栏前的换行属于源码，保留现有正文偏移的同时原样复制它。
        const source = closed && buf.length ? code + '\n' : code;
        out.push(<CopyableCodeBlock key={k()} code={code} source={source} language={language} />);
      } else {
        out.push(<pre className="md-pre" key={k()}><code>{code}</code></pre>);
      }
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      const Tag = (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[level - 1];
      out.push(
        <Tag className={`md-h md-h${level}`} key={k()}>
          {inline(h[2])}
        </Tag>,
      );
      i += 1;
      continue;
    }

    if (thematicBreak.test(line)) {
      out.push(<hr className="md-hr" key={k()} />);
      i += 1;
      continue;
    }

    const first = listDepth < MAX_LIST_DEPTH ? listMarker(line) : undefined;
    if (first) {
      const key = k();
      const items: React.ReactNode[] = [];
      let marker = first;
      for (;;) {
        const body = [marker.text];
        i++;
        // 子块按这一项文字的起始列缩进；退回外层的正文或另一种列表就结束本项。
        while (i < lines.length) {
          const continuation = lines[i];
          if (continuation.trim() && listIndent(continuation) < marker.contentIndent) break;
          body.push(stripListIndent(continuation, marker.contentIndent));
          i++;
        }
        items.push(<li key={k()}>{renderBlocks(body, opts, listDepth + 1)}</li>);
        const next = i < lines.length ? listMarker(lines[i]) : undefined;
        if (!next || next.indent !== first.indent || next.style !== first.style) break;
        marker = next;
      }
      out.push(first.start === undefined
        ? <ul className="md-ul" key={key}>{items}</ul>
        : <ol className="md-ul" start={first.start} key={key}>{items}</ol>);
      continue;
    }

    // 表格：表头行 + 分隔行（|---|---|）+ 数据行，三者缺一不可 ——
    // 只凭"这一行有竖线"就当表格，会把普通句子里的竖线误认成表格。
    if (line.includes('|') && i + 1 < lines.length) {
      const delim = lines[i + 1];
      if (/^[|:\-\s]+$/.test(delim) && delim.includes('-') && delim.includes('|')) {
        const split = (row: string): string[] =>
          row
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
        const align = (m: string): 'left' | 'center' | 'right' =>
          m.startsWith(':') && m.endsWith(':') ? 'center' : m.endsWith(':') ? 'right' : 'left';
        const head = split(line);
        const marks = split(delim);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(split(lines[i]));
          i += 1;
        }
        out.push(
          <table className="md-table" key={k()}>
            <thead>
              <tr>
                {head.map((c, ci) => (
                  <th key={k()} style={{ textAlign: align(marks[ci] || '') }}>
                    {inline(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={k()}>
                  {r.map((c, ci) => (
                    <td key={k()} style={{ textAlign: align(marks[ci] || '') }}>
                      {inline(c)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>,
        );
        continue;
      }
    }


    if (/^\s*>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(
        <blockquote className="md-quote" key={k()}>
          {buf.map((t, n) => (
            <React.Fragment key={k()}>
              {n > 0 && <br />}
              {inline(t)}
            </React.Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const buf: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !readMarkdownFence(lines[i]) &&
      !thematicBreak.test(lines[i]) &&
      !(listDepth < MAX_LIST_DEPTH && listMarker(lines[i])) &&
      !/^(#{1,6}\s|\s*>|\s*\|)/.test(lines[i])
    ) {
      buf.push(lines[i]);
      i += 1;
    }
    out.push(
      <p className="md-p" key={k()}>
        {buf.map((t, n) => (
          <React.Fragment key={k()}>
            {n > 0 && <br />}
            {inline(t)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return out;
}
