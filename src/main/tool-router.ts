/**
 * 「什么时候该动用什么」—— 一张**按工具在场情况现生成**的路由表。
 *
 * ══ 它是为了修哪个病 ════════════════════════════════════════════════════════
 *
 * 为控制每轮上下文体积，工具索引只列名称和参数名。路由表补充简短的
 * 使用条件，帮助模型根据任务选择工作流、工具、插件或子代理。
 *
 * ══ 三条硬约束（改动前先读）══════════════════════════════════════════════════
 *
 *   1. **这张表会变**（插件装了、停用了、工具被 scope 裁掉了都会变），所以它**不许进
 *      系统提示**（prompt-protocol §1：前缀变一个字节，KV cache 全废）。它挂在
 *      buildTurnReferences 那一段里，由 index.ts 走 `syncContext('refs', …)` ——
 *      内容真变了才往后追一条，稳的那些轮直接命中。
 *   2. **每一行都带 `need`**：点名的工具必须在这块面板的工具表里**全部在场**才输出这一行。
 *      不这么写的话，一块被白名单收窄过的员工面板会被告知去调一个它根本没有的工具 ——
 *      那是静默的功能消失，比不给提示坏得多。
 *   3. **真源是工具表本身**，不是手写的名单（prompt-protocol §3）。这里只记
 *      「活 → 工具名」，不在别处再抄一份工具清单。
 *
 * ══ 什么不该往这里加 ════════════════════════════════════════════════════════
 *
 *   · 某个工具的**参数形状** —— 那是 tool_find 的事，写在这儿等于把参数表搬到 refs 里；
 *   · 某个插件的**动态状态**（还剩几条任务、此刻什么进度）—— 那走插件自己的 addPrompt，
 *     它每轮都在变，待在这张表里会把 refs 每轮打成未命中；
 *   · **具体做法**（工作流怎么连、命令参数怎么写）—— 那是技能正文，这里只点一句
 *     "先去 use_skill 取哪一类"。
 */

import { t } from '../shared/i18n';
import { panelToolCatalog } from './agent';

interface RouteRule {
  /** 这些工具**全部在场**，这一行才出现（空数组 = 无条件出现） */
  need: string[];
  /** 这一行说的那句话 */
  text: string;
}

/**
 * 顺序就是**该被想起来的优先级**：最容易忘的放最前。
 *
 * 先列子任务和委派条件，再列专用工作流与工具参数查询。
 */
const ROUTES: RouteRule[] = [
  { need: ['subagent_run'], text: t('独立的多步子任务可并行 subagent_run；自己继续其余部分，收齐结果再交付。') },
  { need: ['dispatch'], text: t('点名员工或部门的岗位任务用 dispatch，带上目标、范围和验收要求。') },
  { need: ['use_skill'], text: t('专用工作流先用 use_skill 查名称或用途。') },
  { need: ['tool_find'], text: t('已知工具名用 tool_find 查参数。') },
  { need: ['tool_call'], text: t('未直接声明的工具用 tool_call({name,arguments})。') },
  { need: ['kb_read', 'kb_map'], text: t('查项目知识库的资料条目用 kb_map、kb_read。') },
  { need: ['comfyui_run'], text: t('生图用 comfyui_run，先查工作流。') },
  { need: ['job_start'], text: t('长命令或常驻服务用 job_start。') },
  { need: ['build_project', 'restart_project'], text: t('主进程、preload、shared 改动构建后用 restart_project 申请重启。') },
  { need: ['read_logs', 'grep'], text: t('异常先 read_logs、grep 取证。') },
  { need: ['describe_layout'], text: t('改停靠布局先 describe_layout。当前面板改名直接回复标题提案。') },
  { need: ['todo_write'], text: t('多步任务用 todo_write 跟踪。') },
  { need: ['edit'], text: t('修改源码用 edit、write_file 或获授权的补丁工具。批量修改后先核对再重试。') },
  { need: ['ask_user_question'], text: t('需要用户决定时用 ask_user_question。') },
  { need: ['git_status'], text: t('查仓库状态用 git_status。') },
  { need: ['request_mode'], text: t('权限不足用 request_mode 申请。') },
  { need: ['sticker_post'], text: t('把指定内容贴回面板用 sticker_post。') },
  { need: ['task_status'], text: t('查后台任务用 task_status。') },
  { need: ['comfyui_workflow', 'comfyui_models'], text: t('查真实工作流和模型名用 comfyui_workflow、comfyui_models。') },
  { need: ['comfyui_character_card', 'comfyui_run'], text: t('在 ComfyUI 复用已有卡片时，comfyui_run 可按名称指定 characters 或 style。角色资料用 comfyui_character_card 查询。') },
  { need: ['web_search', 'web_fetch'], text: t('查公开网页先用 web_search 找链接，再用 web_fetch 读正文。') },
  { need: ['browser_open'], text: t('查网页界面用 browser_open，默认 headless；用户要看才用 side，明确要独立面板才用 panel。') },
  { need: ['browser_snapshot', 'browser_click', 'browser_type'], text: t('网页操作先用 browser_snapshot 核对页面与元素，再执行用户要求的点击或填表。发送内容、提交表单和其他外部操作需要用户授权。') },
  { need: ['history_search', 'history_read'], text: t('查以前的对话用 history_search、history_read，注明来源。') },
  { need: ['recipe_search'], text: t('找以前怎么完成类似任务，用 recipe_search 查本地经验和做法。') },
  { need: ['video_frames', 'video_frame'], text: t('看本地视频或 GIF，用 video_frames 生成带时间码的拼图，用 video_frame 查指定时刻。') },
  { need: ['ebot_order'], text: t('用户要求按时提醒或定期执行任务时，用 ebot_order 登记。') },
  { need: ['symbol_find', 'code_slice', 'type_check'], text: t('定位代码用 symbol_find、code_slice，类型检查用 type_check。') },
  { need: ['plan_mode', 'plan_submit'], text: t('需要用户审核的大改造用 plan_mode、plan_submit。') },
  { need: ['whiteboard_node'], text: t('在白板记录事项用 whiteboard_node。') },
  { need: ['template_save', 'template_open'], text: t('复用面板配置用 template_save、template_open。') },
  { need: ['progress'], text: t('长任务用 progress 更新进度。') },
  { need: ['deliver_result'], text: t('员工交成品文件用 deliver_result。') },
];

/**
 * 生成这一段。这块面板上点名的工具一个都不在场时返回空串（不占字数）。
 *
 * **别把它做成常量拼好的字符串** —— 工具表是随插件增删和 scope 裁剪变的，
 * 拼一次就定死的表迟早和实际工具表对不上，而且对不上时不报错。
 *
 * `opts.dispatcher`：这块面板有没有 `tool_call` 通用调度（见 tool-surface.ts）。
 * 它不是插件工具、不在 `tools` 里，所以不能靠 `have` 判 —— 只能由装配层告诉这里。
 */
export function buildToolRouter(
  tools: readonly { function: { name: string } }[],
  opts: { dispatcher?: boolean } = {},
): string {
  const have = new Set(tools.map((x) => x.function.name));
  const present = (n: string) => have.has(n) || (n === 'tool_call' && opts.dispatcher === true);
  const rows = ROUTES.filter((r) => r.need.every(present)).map((r) => r.text);
  if (have.has('tool_catalog') && have.size >= 64) {
    rows.unshift(panelToolCatalog(tools, {}));
  }
  if (!rows.length) return '';
  return [t('【工具用途】'), ...rows].join('\n');
}
