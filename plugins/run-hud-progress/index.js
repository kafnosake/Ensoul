/**
 * run-hud-progress —— 让模型**自己**说它在干什么。
 *
 * ══ 为什么非要有这一层 ═══════════════════════════════════════════════════
 *
 * 浮窗和侧边栏要显示"跑到哪一步"。能自动拿到的东西只有两种，都不能看：
 *
 *   · `turn-journal` 的 `step`  —— 工具**做完之后**落的原文，
 *     长这样：`run powershell -NoProfile -Command "if (Test-Path ...`
 *   · `liveTurn.actions` 的最后一条 —— 同上，还更碎
 *
 * 这些工具日志未必能说明工作现在进行到哪一步。
 *
 * 真正的进度只有干这件事的人说得准。所以给它一个工具，让它想说的时候说一句：
 *
 *     progress({ text: "正在跑三视图贴图，已完成 2/4 张" })
 *
 * 它落到核心现成的 `api.live`（LiveTask）上 —— 那条通道本来就是给"这一轮正在
 * 进行的东西"准备的（ComfyUI 出图一直用它），于是对话区、浮窗、侧边栏三处
 * **一次接上，不用各写一套**。
 *
 * ══ 没报怎么办 ═══════════════════════════════════════════════════════════
 *
 * 不硬编一个假的。上层有序：AI 报的 > 核心落的最近一步 > "干活中"。
 * 这一层只负责"报"这件事，不替任何人决定没报时该显示什么。
 *
 * ══ 什么时候该报 ═════════════════════════════════════════════════════════
 *
 * 提示词里写清楚了：**只在长活里报**。每读一个文件就报一次，是在给用户刷屏，
 * 也让浮窗一直闪。所以工具说明和 `addPrompt` 都强调了这一点。
 */

/** 进度容器在 LiveTask 里的 key：固定一个，反复写就是覆盖，不会堆一串 */
const LIVE_KEY = 'progress';
/** 一句话最多多长 —— 浮窗一格就放得下这么多，再长自己就被截了 */
const TEXT_MAX = 60;

module.exports = {
  name: 'run-hud-progress',
  description: t('让模型自己报一句"现在在干什么"（progress 工具），浮窗与侧边栏照着显示'),

  setup(api) {
    api.addTool({
      name: 'progress',
      level: 'read',
      description: t(
        '报一句"现在在干什么"，显示在运行浮窗和侧边栏上（给人看的进度）。' +
        '**只在本轮要干很久的时候用**：跑构建、出图、批量改文件、长命令、几轮工具调用。' +
        '一句话说清在做什么 + 做到哪了，像"正在跑三视图贴图，2/4 张"。' +
        '读个文件、查一下目录这种一两秒的事别报，报多了就是刷屏。' +
        '每轮报过的那句会在本轮结束时自动收起，不用手动清。',
      ),
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: t('一句人话，如"正在跑构建"/"正在出第 2/4 张图"') },
          percent: { type: 'number', description: t('可选：0-100 的真实进度。不知道就别给，别编一个出来') },
        },
        required: ['text'],
      },
    }, (args, ctx) => {
      const panelId = ctx && ctx.panelId;
      const text = String((args && args.text) || '').trim().slice(0, TEXT_MAX);
      if (!panelId) return JSON.stringify({ ok: false, error: t('不知道是哪块面板在跑') });
      if (!text) return JSON.stringify({ ok: false, error: t('text 不能是空的') });
      if (!api.live || typeof api.live.show !== 'function') {
        return JSON.stringify({ ok: false, error: t('这个内核版本没有 api.live，进度报不上去') });
      }

      const value = args.percent;
      const pct = typeof value === 'string' && value.trim() ? Number(value) : value;
      // 核心按字段合并；切到只有文字的新步骤时，清掉上一步的百分比。
      const percent = Number.isFinite(pct) && pct >= 0 && pct <= 100 ? Math.round(pct) : undefined;
      api.live.show(panelId, { key: LIVE_KEY, label: text, percent });
      // 不 echo 正文：这只是一条状态，模型不需要读回自己刚写的那句，省一份上下文
      return JSON.stringify({ ok: true });
    });

    /**
     * 提示词：告诉模型"有这么一个东西、什么时候该用"。
     *
     * 为什么放进提示而不是只靠工具说明：工具说明只在它决定调工具时才被读，
     * 而这个工具是"顺手报一句"的性质 —— 不提醒，它就永远不会想到去用。
     */
    api.addPrompt(() => [
      '## 报进度',
      '本轮要干很久的时候（跑构建、出图、批量改文件、长命令），每隔一阵调一次 `progress`，',
      '用一句人话写清在做什么、做到哪了 —— 那句会显示在运行浮窗和侧边栏上，人靠它知道你在动。',
      '例：`progress({ text: "正在跑三视图贴图，2/4 张" })`。',
      '读文件、查目录这种一两秒的事别报；报多了是刷屏，浮窗会一直闪。',
    ].join(''));

    api.log(t('[run-hud-progress] 已就绪：progress 工具 → api.live（浮窗与侧边栏共用这一条）'));
  },
};
