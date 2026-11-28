import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PanelFaceProps, PluginSettingsView } from '../../src/shared/types';

interface ComponentEntry {
  key: string;
  id: string;
  name: string;
  kind: string;
  note: string;
  source: string;
}

const KIND_LABELS: Record<string, string> = {
  chat: '对话',
  files: '文件',
  editor: '编辑器',
  table: '表格',
  form: '表单',
  web: '网页',
  pomodoro: '番茄钟',
  todo: '任务清单',
  schedule: '白板',
  remote: '远程访问',
  browser: '浏览器',
  canvas: '无限画布',
  dispatch: '调度中心',
  tickets: '派单队列',
  billing: '实时计费',
  eschat: 'ESchat',
  'whale-pet': '桌宠',
  sticker: '便利贴',
  notes: '便签',
  library: '组件库',
  'pixel-canvas': '像素画板',
  'prompt-manager': '提示词管理台',
  'task-monitor': '任务监视器',
  'computer-control': '电脑控制台',
  'voice-input': '语音输入',
  git: 'Git',
  mcp: 'MCP生态',
  'star-chart': 'AI星图',
  'codex-radar': '额度雷达',
};

const SOURCE_LABELS: Record<string, string> = {
  app: '内置模板',
  global: '本机声明',
  ws: '工作区模板',
  mine: '私人模板',
};

function entriesOf(view: PluginSettingsView | null): ComponentEntry[] {
  if (!view || !Array.isArray(view.rows) || (view.empty && !view.rows.length)) {
    throw new Error(view?.empty || '模板库暂不可用');
  }
  return view.rows.flatMap((row) => typeof row.value === 'string' && row.value && row.id
    ? [{ key: row.id, id: row.value, name: row.title, kind: row.meta || 'chat', note: row.desc || '', source: row.placeholder || '' }]
    : []);
}

export default function LibraryPanel(_props: PanelFaceProps) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<ComponentEntry[]>([]);
  const [operatingId, setOperatingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean; fromList?: boolean } | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const generation = useRef(0);

  const scanData = useCallback(async () => {
    if (pending.current) return;
    const request = ++generation.current;
    try {
      const view = await window.ensoul.ext.section('library', 'shelf');
      if (mounted.current && request === generation.current) {
        setItems(entriesOf(view));
        setFeedback((value) => value?.fromList ? null : value);
      }
    } catch (error) {
      if (mounted.current && request === generation.current) {
        setFeedback({ failed: true, fromList: true, text: error instanceof Error ? error.message : String(error) });
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void scanData();
    const timer = setInterval(() => { void scanData(); }, 2000);
    return () => {
      mounted.current = false;
      generation.current++;
      clearInterval(timer);
    };
  }, [scanData]);

  const filteredList = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => [item.name, item.id, item.kind, item.note].some((value) => value.toLowerCase().includes(q)));
  }, [items, query]);

  const act = async (action: 'open' | 'drop', item: ComponentEntry) => {
    if (pending.current) return;
    if (action === 'drop') {
      const prompt = item.source === 'app'
        ? `从模板库隐藏「${item.name}」？`
        : `确定删除模板「${item.name}」(${item.id})？`;
      if (!window.confirm(prompt)) return;
    }
    pending.current = true;
    generation.current++;
    setOperatingId(item.id);
    setFeedback(null);
    try {
      const result = await window.ensoul.ext.sectionAction('library', 'shelf', action, item.key);
      if (!mounted.current) return;
      if (result?.view) {
        try { setItems(entriesOf(result.view)); } catch { /* 列表读失败时继续显示现有条目 */ }
      }
      if (result?.ok) {
        if (result.reply) setFeedback({ failed: false, text: result.reply });
      } else {
        setFeedback({ failed: true, text: result?.error || '模板库操作失败' });
      }
    } catch (error) {
      if (mounted.current) setFeedback({ failed: true, text: error instanceof Error ? error.message : String(error) });
    } finally {
      pending.current = false;
      if (mounted.current) setOperatingId(null);
    }
  };

  return (
    <div className="lib-root">
      {/* 顶部操作与筛选栏 */}
      <div className="lib-header">
        <div className="lib-header-left">
          <span className="lib-title-badge">组件管理大盘</span>
          <span className="lib-count-tag">共 {items.length} 个条目</span>
        </div>

        <div className="lib-header-right">
          <input
            type="text"
            className="lib-search-input"
            placeholder="搜索名称 / ID / 类型..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="lib-btn lib-btn-refresh"
            onClick={scanData}
            disabled={operatingId !== null}
            title="刷新列表"
          >
            刷新
          </button>
        </div>
      </div>

      {feedback && (
        <div className="lib-feedback" role={feedback.failed ? 'alert' : 'status'}>{feedback.text}</div>
      )}

      {/* 数据表格区 */}
      <div className="lib-body">
        {filteredList.length === 0 ? (
          <div className="lib-empty">
            {query.trim() ? '未匹配到符合条件的组件' : '暂无组件记录'}
          </div>
        ) : (
          <table className="lib-grid">
            <thead>
              <tr>
                <th style={{ width: '22%' }}>组件名称</th>
                <th style={{ width: '20%' }}>标识 ID</th>
                <th style={{ width: '14%' }}>面板类型</th>
                <th style={{ width: '26%' }}>备注 / 来源</th>
                <th style={{ width: '18%', textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredList.map((c) => {
                const isBusy = operatingId === c.id;
                return (
                  <tr key={c.id}>
                    <td className="lib-col-name font-medium">
                      {c.name}
                    </td>
                    <td className="lib-col-id mono">{c.id}</td>
                    <td className="lib-col-kind">
                      <span className="lib-tag-kind">
                        {KIND_LABELS[c.kind] || c.kind}
                      </span>
                    </td>
                    <td className="lib-col-note" title={c.note || c.source}>
                      {c.note || SOURCE_LABELS[c.source] || '模板'}
                    </td>
                    <td className="lib-col-action" style={{ textAlign: 'right' }}>
                      <div className="lib-action-group">
                        <button
                          type="button"
                          className="lib-btn lib-btn-primary"
                          disabled={operatingId !== null}
                          onClick={() => void act('open', c)}
                          title="按模板创建一块新面板"
                        >
                          {isBusy ? '处理中...' : '实例化'}
                        </button>
                        <button
                          type="button"
                          className="lib-btn lib-btn-danger"
                          disabled={operatingId !== null}
                          onClick={() => void act('drop', c)}
                        >
                          {c.source === 'app' ? '隐藏' : '删除'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* 底部信息栏 */}
      <div className="lib-footer">
        <span>当前加载: {filteredList.length} / {items.length}</span>
      </div>
    </div>
  );
}
