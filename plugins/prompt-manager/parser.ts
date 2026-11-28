/**
 * 原生系统提示词精准拆块算法（Native Prompt Slicer）
 *
 * 将当前环境真实发出的完整系统提示词（含 PTC 工具 SDK）精准拆解为 8 个功能块：
 * 1. 运行时身份与快照协议 (identity)
 * 2. 行动指南：你要做什么 (action_guide)
 * 3. 六条硬规矩 (hard_rules)
 * 4. 软件体系与架构 (system_arch)
 * 5. 排版与工具纪律 (format_tools)
 * 6. 面板演进协议：FLOAT_EDIT (float_edit)
 * 7. 技能目录 (skills)
 * 8. PTC 工具 SDK 声明 (ptc_tools)
 */

export function slicePromptBlocks(fullText: string) {
  if (!fullText) return [];

  // 分离 PTC 工具 SDK 部分
  let mainText = fullText;
  let ptcCode = '';
  const ptcMarker = t('// ── PTC 模式：已注册的可用工具 SDK 声明 ──');
  const ptcIdx = fullText.indexOf(ptcMarker);
  if (ptcIdx !== -1) {
    mainText = fullText.slice(0, ptcIdx).trim();
    ptcCode = fullText.slice(ptcIdx).trim();
  }

  // 定义各段的切割标志
  const anchors = [
    {
      id: 'identity',
      title: t('运行时身份与快照协议'),
      desc: t('定义 Agent 的自我定位、编辑器运行时与运行时快照规则'),
      matchStart: (t: string) => t.indexOf(t('你运行在一个可自我进化的 agent 编辑器运行时里')),
    },
    {
      id: 'action_guide',
      title: t('行动指南（你要做什么）'),
      desc: t('提问直接回答，具体任务直接调用工具'),
      matchStart: (t: string) => t.indexOf(t('【你要做什么】')),
    },
    {
      id: 'hard_rules',
      title: t('六条硬规矩'),
      desc: t('改完必须重启、用 read_file、先想再改、不许虚报、==重点标记==、新功能先想插件'),
      matchStart: (t: string) => t.indexOf(t('六条硬规矩，每一条都是踩过坑写下来的：')),
    },
    {
      id: 'system_arch',
      title: t('软件体系与架构'),
      desc: t('面板即功能单位、三件套规范、状态/命令文件隔离、核心只留渲染与调度'),
      matchStart: (t: string) => t.indexOf(t('【这个软件的体系】')),
    },
    {
      id: 'format_tools',
      title: t('排版与工具纪律'),
      desc: t('回复 markdown 排版、tools 唯一真源、改代码默认 edit、动界面前 describe_layout'),
      matchStart: (t: string) => t.indexOf(t('回复用 markdown 排版：')),
    },
    {
      id: 'float_edit',
      title: t('面板演进协议（FLOAT_EDIT）'),
      desc: t('用户要求改动面板时输出 JSON 提案、现有类型列表、自主命名标题要求'),
      matchStart: (t: string) => t.indexOf(t('用户要求改动这个面板（改标题、改外观、改面板里内容的形态、加按钮、换用途等）时，')),
    },
    {
      id: 'skills',
      title: t('技能目录（Skills）'),
      desc: t('运行时按需取用的技能清单与 use_skill 硬约束'),
      matchStart: (t: string) => t.indexOf(t('【技能】下面这些是按需取用的说明，正文不在提示里。')),
    },
  ];

  // 计算每一块在文本中的实际起始位置
  const found: Array<{ id: string; title: string; desc: string; idx: number }> = [];
  for (const a of anchors) {
    const idx = a.matchStart(mainText);
    if (idx !== -1) {
      found.push({ ...a, idx });
    }
  }
  found.sort((a, b) => a.idx - b.idx);

  const blocks: Array<{ id: string; title: string; desc: string; enabled: boolean; content: string }> = [];
  for (let i = 0; i < found.length; i++) {
    const cur = found[i];
    const nextIdx = i + 1 < found.length ? found[i + 1].idx : mainText.length;
    const content = mainText.slice(cur.idx, nextIdx).trim();
    blocks.push({
      id: cur.id,
      title: cur.title,
      desc: cur.desc,
      enabled: true,
      content,
    });
  }

  // 如果有 PTC 工具 SDK
  if (ptcCode) {
    blocks.push({
      id: 'ptc_tools',
      title: t('PTC 工具 SDK 声明'),
      desc: t('当前会话可用工具自动生成的 TypeScript SDK 声明接口'),
      enabled: true,
      content: ptcCode,
    });
  }

  return blocks;
}
