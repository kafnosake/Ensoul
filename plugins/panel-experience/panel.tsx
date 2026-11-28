import React from 'react';
import type { PanelFaceProps } from '../../src/shared/types';

/**
 * 面板经验 —— 一本账的架子。
 *
 * 它**不写文件**，只读：正文归插件（`panel_experience` 工具）和用户自己（编辑器）管。
 * 脸碰不到核心、也不该碰 —— 跟 todo / git 那几块同一个分工：插件写、面板读。
 *
 * 为什么这个面板要存在：经验是个 md，本来用编辑器就能看。可**它散在哪个文件、
 * 哪个组件有哪几本**，光靠文件目录翻不出来（文件名是组件名，但组件可能被改名、
 * 可能是按面板 id 存的）。这块面板把「谁有账、几条、什么时候更新的」一次列清，
 * 点开就能看正文。
 */

const DIR = '.ensoul/library/experience';
/** 认一条经验行：`- 2026-11-07 · ……`（跟插件那边 ENTRY_RE 必须一致） */
const ENTRY_RE = /^-\s+\d{4}-\d{2}-\d{2}\s*·/;

interface Doc {
  file: string;
  title: string;
  owner: string;
  entries: number;
  chars: number;
  body: string;
}

/** 从文档正文里抠出标题、归属 */
function parseDoc(file: string, text: string): Doc {
  const head = text.slice(0, 400);
  const m = /<!--\s*ensoul:experience=([^\s>]+)\s*-->/.exec(head);
  const owner = m ? m[1] : '';
  const h1 = /^#\s+经验\s*·\s*(.+)$/m.exec(text);
  const entries = text.split(/\r?\n/).filter((l) => ENTRY_RE.test(l.trim())).length;
  return {
    file,
    title: (h1 ? h1[1] : file.replace(/\.md$/, '')).trim(),
    owner,
    entries,
    chars: text.length,
    body: text,
  };
}

const sectionOf = (body: string, title: string): string => {
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() === '## ' + title);
  if (at < 0) return '';
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines
    .slice(at + 1, end)
    .map((l) => l.trim())
    .filter((l) => l && l !== '（还没有）')
    .join('\n');
};

export default function PanelExperienceFace({ panel, fs }: PanelFaceProps) {
  const [docs, setDocs] = React.useState<Doc[]>([]);
  const [open, setOpen] = React.useState<string>('');
  const [note, setNote] = React.useState('');

  React.useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const list = await fs.list(DIR);
        const files = list.filter((x) => !x.dir && x.name.endsWith('.md') && !x.name.startsWith('.'));
        const out: Doc[] = [];
        for (const f of files) {
          const text = await fs.read(f.path);
          if (!text) continue;
          out.push(parseDoc(f.name, text));
        }
        if (!alive) return;
        // 条目多的排前面：常用的那几本放最上
        out.sort((a, b) => b.entries - a.entries || a.title.localeCompare(b.title));
        setDocs(out);
      } catch {
        // 目录还没建出来（一本账都没有）→ 就当成空，不报错也不白屏
        if (alive) setDocs([]);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // 依赖只写 panel.id：fs 是外壳每次渲染现造的一个对象，把它写进依赖
    // 等于每帧重起一个定时器（轮询会越积越多）—— 这是插件面板的老坑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.id]);

  const cur = docs.find((d) => d.file === open) || null;

  if (!docs.length) {
    return (
      <div className="body-blank">
        <div className="blank-title">{panel.title || t('面板经验')}</div>
        <div className="blank-note">
          {t('还没有任何经验账。')}
          <br />
          {t('让助手在一段对话里说一句「把这次学到的东西记下来」，它就会写一条（')}
          <code>panel_experience</code>
          {t('）；也可以自己新建 ')}
          <code>
            {DIR}/{t('组件名')}.md
          </code>
          {t('。')}
        </div>
      </div>
    );
  }

  return (
    <div className="pe-panel">
      <div className="pe-head">
        <span className="pe-count">{t('{n} 本经验账', { n: docs.length })}</span>
        <span className="pe-dir">{DIR}</span>
      </div>
      <div className="pe-split">
        <ul className="pe-list">
          {docs.map((d) => (
            <li
              key={d.file}
              className={`pe-item${d.file === open ? ' is-on' : ''}`}
              onClick={() => setOpen(d.file === open ? '' : d.file)}
              title={d.file}
            >
              <span className="pe-item-title">{d.title}</span>
              <span className="pe-item-meta">
                {d.owner.startsWith('component:') ? t('组件') : t('面板')} · {d.entries} {t('条')}
              </span>
            </li>
          ))}
        </ul>
        <div className="pe-body">
          {!cur ? (
            <div className="pe-hint">{t('左边挑一本看 —— 一份就是一块组件的经验账（纯 md，编辑器也能直接改）。')}</div>
          ) : (
            <>
              <div className="pe-body-head">
                <b>{cur.title}</b>
                <span>
                  {cur.entries} {t('条')} / {cur.chars} {t('字')}
                </span>
              </div>
              {(['定下来的规矩', '踩过的坑', '待验证的猜想'] as const).map((sec) => {
                const body = sectionOf(cur.body, sec);
                if (!body) return null;
                return (
                  <section key={sec} className="pe-sec">
                    <h4>{sec}</h4>
                    <pre>{body}</pre>
                  </section>
                );
              })}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
