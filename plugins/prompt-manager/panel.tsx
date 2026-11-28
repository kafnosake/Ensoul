import React, { useState, useEffect } from 'react';
import type { PanelFaceProps } from '../../src/shared/types';
export interface PromptBlock {
  id: string;
  title: string;
  desc: string;
  enabled: boolean;
  content: string;
}

interface PromptManagerState {
  blocks?: PromptBlock[];
  updatedAt?: number;
}

export function slicePromptBlocks(fullText: string): PromptBlock[] {
  if (!fullText) return [];

  let mainText = fullText;
  let ptcCode = '';
  const ptcMarker = t('// ── PTC 模式：已注册的可用工具 SDK 声明 ──');
  const ptcIdx = fullText.indexOf(ptcMarker);
  if (ptcIdx !== -1) {
    mainText = fullText.slice(0, ptcIdx).trim();
    ptcCode = fullText.slice(ptcIdx).trim();
  }

  const anchors = [
    {
      id: 'identity',
      title: t('运行时身份与快照协议'),
      desc: t('定义 Agent 的自我定位、编辑器运行时与运行时快照规则'),
      matchStart: (txt: string) => txt.indexOf('你运行在一个可自我进化的 agent 编辑器运行时里'),
    },
    {
      id: 'action_guide',
      title: t('行动指南（你要做什么）'),
      desc: t('提问直接回答，具体任务直接调用工具'),
      matchStart: (txt: string) => txt.indexOf('【你要做什么】'),
    },
    {
      id: 'hard_rules',
      title: t('六条硬规矩'),
      desc: t('按范围验证与应用、用 read_file、先想再改、不许虚报、==重点标记==、新功能先想插件'),
      matchStart: (txt: string) => txt.indexOf('六条硬规矩，每一条都是踩过坑写下来的：'),
    },
    {
      id: 'system_arch',
      title: t('软件体系与架构'),
      desc: t('面板即功能单位、三件套规范、状态/命令文件隔离、核心只留渲染与调度'),
      matchStart: (txt: string) => txt.indexOf('【这个软件的体系】（加东西之前先认清它，别自己发明结构）'),
    },
    {
      id: 'format_tools',
      title: t('排版与工具纪律'),
      desc: t('回复 markdown 排版、tools 唯一真源、改代码默认 edit、动界面前 describe_layout'),
      matchStart: (txt: string) => txt.indexOf('回复用 markdown 排版：'),
    },
    {
      id: 'float_edit',
      title: t('面板演进协议（FLOAT_EDIT）'),
      desc: t('用户要求改动面板时输出 JSON 提案、现有类型列表、自主命名标题要求'),
      matchStart: (txt: string) => txt.indexOf('用户要求改动这个面板（改标题、改外观、改面板里内容的形态、加按钮、换用途等）时'),
    },
    {
      id: 'skills',
      title: t('技能目录（Skills）'),
      desc: t('运行时按需取用的技能清单与 use_skill 硬约束'),
      matchStart: (txt: string) => txt.indexOf('【技能】下面这些是按需取用的说明'),
    },
  ];

  const matched = anchors
    .map((a) => ({ ...a, start: a.matchStart(mainText) }))
    .filter((a) => a.start !== -1)
    .sort((a, b) => a.start - b.start);

  const blocks: PromptBlock[] = [];
  for (let i = 0; i < matched.length; i++) {
    const cur = matched[i];
    const next = matched[i + 1];
    const rawContent = next ? mainText.slice(cur.start, next.start) : mainText.slice(cur.start);
    blocks.push({
      id: cur.id,
      title: cur.title,
      desc: cur.desc,
      enabled: true,
      content: rawContent.trim(),
    });
  }

  if (ptcCode) {
    blocks.push({
      id: 'ptc_tools',
      title: t('PTC 工具 SDK 声明'),
      desc: t('当前会话可用工具自动生成的 TypeScript SDK 声明接口代码'),
      enabled: true,
      content: ptcCode,
    });
  }

  return blocks;
}


const STATE_FILE = '.ensoul/state/prompt-manager.json';
const CMD_FILE = '.ensoul/state/prompt-manager.cmd.json';

const EXAMPLE_PROMPT = `【你要做什么】
你是一名阅读助手。概括用户提供的文章，并列出最多三个要点。

回复用 markdown 排版：
先写一句摘要，再用项目符号列出要点。文章没有交代的信息请标为未知。`;

export default function PromptManagerPanel({ panel, fs }: PanelFaceProps) {
  const [tab, setTab] = useState<'blocks' | 'raw' | 'preview'>('blocks');
  const [blocks, setBlocks] = useState<PromptBlock[]>([]);
  const [showingExample, setShowingExample] = useState(false);
  const [selectedBlockId, setSelectedBlockId] = useState<string>('identity');
  const [editingContent, setEditingContent] = useState<string>('');
  const [savedTip, setSavedTip] = useState<string>('');

  // 初始化与加载
  useEffect(() => {
    let mounted = true;
    const loadState = async () => {
      try {
        const text = await fs.read(STATE_FILE);
        if (text && mounted) {
          const parsed = JSON.parse(text);
          if (parsed && Array.isArray(parsed.blocks) && parsed.blocks.length > 0) {
            setBlocks(parsed.blocks);
            return;
          }
        }
      } catch {}
      if (mounted) {
        setBlocks(slicePromptBlocks(EXAMPLE_PROMPT));
        setShowingExample(true);
      }
    };
    loadState();
  }, []);

  const curBlock = blocks.find((b) => b.id === selectedBlockId) || blocks[0];

  useEffect(() => {
    if (curBlock) {
      setEditingContent(curBlock.content);
    }
  }, [curBlock?.id]);

  // 保存当前块修改
  const handleSaveCurrentBlock = async () => {
    if (!curBlock) return;
    const nextBlocks = blocks.map((b) => (b.id === curBlock.id ? { ...b, content: editingContent } : b));
    setBlocks(nextBlocks);
    try {
      await fs.write(
        CMD_FILE,
        JSON.stringify({
          action: 'save_blocks',
          blocks: nextBlocks,
        })
      );
      setSavedTip(t('已保存当前块内容'));
      setTimeout(() => setSavedTip(''), 2000);
    } catch (e: any) {
      setSavedTip(t('保存失败: ') + e.message);
    }
  };

  // 开关某个块
  const handleToggleBlock = async (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const nextBlocks = blocks.map((b) => (b.id === id ? { ...b, enabled: !b.enabled } : b));
    setBlocks(nextBlocks);
    try {
      await fs.write(
        CMD_FILE,
        JSON.stringify({
          action: 'save_blocks',
          blocks: nextBlocks,
        })
      );
    } catch {}
  };

  const handleLoadExample = async () => {
    const raw = slicePromptBlocks(EXAMPLE_PROMPT);
    setBlocks(raw);
    setShowingExample(true);
    if (raw.length > 0) setSelectedBlockId(raw[0].id);
    try {
      await fs.write(
        CMD_FILE,
        JSON.stringify({
          action: 'reset_to_raw',
          rawPrompt: EXAMPLE_PROMPT,
        })
      );
      setSavedTip(t('已载入示例提示词'));
      setTimeout(() => setSavedTip(''), 2500);
    } catch {}
  };

  // 实时合成预览
  const composedPreview = blocks
    .filter((b) => b.enabled)
    .map((b) => b.content)
    .join('\n\n');

  return (
    <div className="pm-container">
      {/* 顶部栏 */}
      <div className="pm-topbar">
        <div className="pm-brand">
          <span className="pm-badge">PROMPT</span>
          <span className="pm-title">{showingExample ? t('提示词管理台 · 示例') : t('提示词管理台')}</span>
        </div>
        <div className="pm-tabs">
          <button className={`pm-tab ${tab === 'blocks' ? 'active' : ''}`} onClick={() => setTab('blocks')}>
            功能块拆解掌控 ({blocks.length} 块)
          </button>
          <button className={`pm-tab ${tab === 'preview' ? 'active' : ''}`} onClick={() => setTab('preview')}>
            {t('合并器实时预览')}
          </button>
          <button className={`pm-tab ${tab === 'raw' ? 'active' : ''}`} onClick={() => setTab('raw')}>
            {t('示例原文')}
          </button>
        </div>
      </div>

      {/* 主体区 */}
      <div className="pm-body">
        {tab === 'blocks' && (
          <>
            {/* 左侧拆块清单 */}
            <div className="pm-sidebar">
              <div className="pm-sidebar-header">
                <span>{t('提示词块')}</span>
                <button className="pm-btn-reset" onClick={handleLoadExample} title={t('用内置示例替换当前提示词块')}>
                  {t('载入示例')}
                </button>
              </div>
              <div className="pm-block-list">
                {blocks.map((b) => {
                  const isSel = b.id === curBlock?.id;
                  return (
                    <div
                      key={b.id}
                      className={`pm-block-item ${isSel ? 'selected' : ''}`}
                      onClick={() => setSelectedBlockId(b.id)}
                    >
                      <div className="pm-block-item-header">
                        <span className="pm-block-item-title">
                          <span style={{ opacity: b.enabled ? 1 : 0.4 }}>{b.title}</span>
                        </span>
                        <span
                          className={`pm-switch ${b.enabled ? 'on' : 'off'}`}
                          onClick={(e) => handleToggleBlock(b.id, e)}
                          title={b.enabled ? t('点击禁用此块') : t('点击启用此块')}
                        >
                          {b.enabled ? t('启用中') : t('已关闭')}
                        </span>
                      </div>
                      <div className="pm-block-desc">{b.desc}</div>
                      <div className="pm-block-stats">{b.content.length} 字符</div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 右侧查看与微调编辑 */}
            <div className="pm-main-panel">
              {curBlock ? (
                <>
                  <div className="pm-editor-header">
                    <div className="pm-editor-title">
                      <span>{curBlock.title}</span>
                      <span style={{ fontSize: 11, color: '#94a3b8', marginLeft: 8 }}>({curBlock.desc})</span>
                    </div>
                    <div className="pm-editor-actions">
                      {savedTip && <span style={{ color: '#10b981', fontSize: 11 }}>{savedTip}</span>}
                      <button
                        className={`pm-btn-toggle ${curBlock.enabled ? 'turn-off' : 'turn-on'}`}
                        onClick={() => handleToggleBlock(curBlock.id)}
                      >
                        {curBlock.enabled ? t('停用此块') : t('启用此块')}
                      </button>
                      <button className="pm-btn-save" onClick={handleSaveCurrentBlock}>
                        {t('保存微调')}
                      </button>
                    </div>
                  </div>
                  <div className="pm-editor-body">
                    <textarea
                      className="pm-textarea"
                      value={editingContent}
                      onChange={(e) => setEditingContent(e.target.value)}
                      placeholder={t('该块内容为空...')}
                    />
                  </div>
                  <div className="pm-footer-info">
                    <span>
                      {curBlock.enabled ? t('参与合并预览') : t('已从合并预览中排除')}
                    </span>
                  </div>
                </>
              ) : (
                <div style={{ padding: 20, color: '#64748b' }}>{t('未选定任何功能块')}</div>
              )}
            </div>
          </>
        )}

        {/* 实时合并预览 */}
        {tab === 'preview' && (
          <div className="pm-preview-wrap">
            <div className="pm-preview-header">
              <div>
                <span style={{ fontWeight: 600, color: '#f1f5f9' }}>{t('合并器产出终态预览')}</span>
                <span className="pm-preview-desc" style={{ marginLeft: 10 }}>
                  （已按开启的 {blocks.filter((b) => b.enabled).length}/{blocks.length} 个功能块依序组装）
                </span>
              </div>
              <span style={{ fontSize: 11, color: '#64748b' }}>
                共计 {composedPreview.length} 字符
              </span>
            </div>
            <div className="pm-code-view">{composedPreview}</div>
          </div>
        )}

        {/* 内置示例的完整原文 */}
        {tab === 'raw' && (
          <div className="pm-preview-wrap">
            <div className="pm-preview-header">
              <div>
                <span style={{ fontWeight: 600, color: '#f1f5f9' }}>{t('示例提示词')}</span>
                <span className="pm-preview-desc" style={{ marginLeft: 10 }}>
                  {t('用于演示拆分和合并预览')}
                </span>
              </div>
              <span style={{ fontSize: 11, color: '#64748b' }}>
                共计 {EXAMPLE_PROMPT.length} 字符
              </span>
            </div>
            <div className="pm-code-view">{EXAMPLE_PROMPT}</div>
          </div>
        )}
      </div>
    </div>
  );
}
