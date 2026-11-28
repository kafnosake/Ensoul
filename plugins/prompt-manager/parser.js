function slicePromptBlocks(fullText) {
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
      matchStart: (txt) => txt.indexOf(t('你运行在一个可自我进化的 agent 编辑器运行时里')),
    },
    {
      id: 'action_guide',
      title: t('行动指南（你要做什么）'),
      desc: t('提问直接回答，具体任务直接调用工具'),
      matchStart: (txt) => txt.indexOf(t('【你要做什么】')),
    },
    {
      id: 'hard_rules',
      title: t('六条硬规矩'),
      desc: t('改完必须重启、用 read_file、先想再改、不许虚报、==重点标记==、新功能先想插件'),
      matchStart: (txt) => txt.indexOf(t('六条硬规矩，每一条都是踩过坑写下来的：')),
    },
    {
      id: 'system_arch',
      title: t('软件体系与架构'),
      desc: t('面板即功能单位、三件套规范、状态/命令文件隔离、核心只留渲染与调度'),
      matchStart: (txt) => txt.indexOf(t('【这个软件的体系】（加东西之前先认清它，别自己发明结构）')),
    },
    {
      id: 'format_tools',
      title: t('排版与工具纪律'),
      desc: t('回复 markdown 排版、tools 唯一真源、改代码默认 edit、动界面前 describe_layout'),
      matchStart: (txt) => txt.indexOf(t('回复用 markdown 排版：')),
    },
    {
      id: 'float_edit',
      title: t('面板演进协议（FLOAT_EDIT）'),
      desc: t('用户要求改动面板时输出 JSON 提案、现有类型列表、自主命名标题要求'),
      matchStart: (txt) => txt.indexOf(t('用户要求改动这个面板（改标题、改外观、改面板里内容的形态、加按钮、换用途等）时')),
    },
    {
      id: 'skills',
      title: t('技能目录（Skills）'),
      desc: t('运行时按需取用的技能清单与 use_skill 硬约束'),
      matchStart: (txt) => txt.indexOf(t('【技能】下面这些是按需取用的说明')),
    },
  ];

  const matched = anchors
    .map((a) => ({ ...a, start: a.matchStart(mainText) }))
    .filter((a) => a.start !== -1)
    .sort((a, b) => a.start - b.start);

  const blocks = [];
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
module.exports = { slicePromptBlocks };