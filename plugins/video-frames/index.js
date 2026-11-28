/**
 * video-frames —— 让模型真的看得见视频和 GIF。
 *
 * 模型读不了视频。以前要看一段片子里发生了什么，只能现写脚本 ffmpeg 抽几张图，
 * 再一张一张 read_image —— 十张图就是十次视觉调用，模型还得自己记哪张对哪一秒，
 * 而且漏掉的东西它根本不知道自己漏了（按 1 秒抽，0.3 秒的翻页就没了）。
 *
 * 这个插件把那条链路收成一句话：给一个视频，回一张带时间码的图。三件事：
 *   1. 按 interval 铺匀速帧（全程长什么样）；
 *   2. 在相邻两个匀速帧之间找变化最猛的那一刻塞转折帧（什么时候出事了）；
 *   3. 全部拼进一张图，每格底下标时间码 —— 模型扫一眼就能说第 5 秒切镜、第 13 秒人物出场。
 *
 * 为什么非要转折帧：一次 0.3 秒的闪光、一次翻页、一个角色突然入画，全都落在两张匀速帧
 * 之间，抽不到就等于没发生过。而变化最猛的那一帧一定落在事件发生的位置上（画面刚变的
 * 瞬间差异最大，之后趋于稳定），所以挑峰值比挑第一帧超标的更准。尺子用变化像素占比：
 * 一小块在动也抓得到，门槛 threshold 默认 3%，超过 cut_ratio（默认 45%）的算硬切。
 *
 * 落在哪（.gitignore 已经吞掉 .ensoul/tmp，看一眼就丢的东西不该进仓库）：
 *   .ensoul/tmp/video-frames/<片名>-<时刻>/     中间抽出来的单帧
 *   .ensoul/tmp/video-frames/<片名>-<时刻>.png  合成出来的图表（同时挂进对话）
 *
 * 依赖：ffmpeg / ffprobe（抽帧与探元数据，不在就直接说）、sharp（拼图，不在就只能抽帧）。
 *
 * 四份文件各管一件事：ff.js 调外部进程、detect.js 只算数、sheet.js 只画图、
 * pipeline.js 把它们串成一条流程。这个文件只做「声明 + 装配」。
 */

const pipeline = require('./pipeline');

const PARAMS = {
  default_interval: {
    label: t('默认抽帧间隔（秒）'), type: 'number', default: 1, min: 0.1, max: 600,
    hint: t('没写 interval 时用它；片长太长会自动放宽'),
  },
  default_threshold: {
    label: t('转折帧的变化门槛（%）'), type: 'number', default: 3, min: 0.2, max: 80,
    hint: t('两帧之间变了多少百分比的像素算一次事件；调小抓得更细，也更容易把噪点算进来'),
  },
  max_frames: {
    label: t('一次最多出几格'), type: 'number', default: 24, min: 2, max: 64,
    hint: t('格子太多就看不清了；超了先砍匀速帧，转折帧留着'),
  },
  cell_width: {
    label: t('每格宽度（像素）'), type: 'number', default: 360, min: 120, max: 800,
    hint: t('越大越清楚、图也越大；模型看的是整张，360 一般够'),
  },
  max_scan_fps: {
    label: t('找变化时每秒比几帧'), type: 'number', default: 10, min: 2, max: 30,
    hint: t('短片想抓更快的事件就调高；长片会自动降下来省时间'),
  },
  see_edge: {
    label: t('交给模型那一份的长边（像素）'), type: 'number', default: 1024, min: 320, max: 2048,
    hint: t('整张图表给人看；模型拿的是按这个长边压过的 jpg。调大更清楚，但请求体跟着变大，某些网关会回 413'),
  },
};

const FRAME_PROPS = {
  path: { type: 'string', description: t('视频 / GIF 路径：工作区相对路径或本机绝对路径') },
  interval: { type: 'number', description: t('多久抽一张（秒）。不写按参数默认 1 秒，片长太长时自动放宽') },
  threshold: { type: 'number', description: t('转折帧门槛：两帧之间变了多少百分比的像素算一次事件（默认 3，调小抓得更细）') },
  start: { type: 'number', description: t('只看这一段：从这里开始（秒）') },
  end: { type: 'number', description: t('看到这里为止（秒）') },
  max_frames: { type: 'number', description: t('最多出几格（默认 24；超了先砍匀速帧，转折帧留着）') },
  cols: { type: 'number', description: t('一行几格（不写按总格数自动排成接近 4:3）') },
  cell_width: { type: 'number', description: t('每格宽度像素（默认 360）') },
  out: { type: 'string', description: t('图表存到哪儿（不写就落在 .ensoul/tmp/video-frames/ 里，会被当临时产物）') },
};

module.exports = {
  name: 'video-frames',
  toolKit: { key: 'plugin.video-frames', type: t('创作'), label: t('视频规格与抽帧') },
  description: t('让模型看得见视频 / GIF：按间隔抽帧，再自动补画面突变处的转折帧，拼成一张带时间码的图表'),
  params: PARAMS,

  setup(api) {
    const KITS = ['art', 'exec'];

    // ── 1. 看片 -> 图表（主工具） ─────────────────────────────
    api.addTool(
      {
        name: 'video_frames',
        kits: KITS,
        level: 'read',
        description:
          t('给视频或 GIF 抽帧，拼成带时间码的 PNG 联系表，用来看片、找切镜和画面变化。')
          + t('给 path 即可。可指定抽帧间隔、开始和结束时间、每行格数及输出路径。'),
        parameters: { type: 'object', properties: FRAME_PROPS, required: ['path'] },
      },
      async (args, ctx) => pipeline.runPipeline(api, args, ctx, { sheet: true }),
    );

    // ── 2. 只看底细 ──────────────────────────────────────────
    api.addTool(
      {
        name: 'video_probe',
        kits: KITS,
        level: 'read',
        description:
          t('读取视频或 GIF 的技术规格，包括分辨率（宽和高）、帧率、时长、编码、音轨和动图状态。'),
        parameters: { type: 'object', properties: { path: FRAME_PROPS.path }, required: ['path'] },
      },
      async (args, ctx) => pipeline.runPipeline(api, args, ctx, { probeOnly: true }),
    );

    // ── 3. 只要一张（封面 / 末帧 / 指定秒） ───────────────────
    api.addTool(
      {
        name: 'video_frame',
        kits: KITS,
        level: 'read',
        description:
          t('取视频 / GIF 在某一个时刻的一帧，直接挂进对话让你看见（不做图表，一次 ffmpeg 就完事）。')
          + t('要封面、要对某个时间点看细节、或 video_frames 里某一格太糊想放大时用它。'),
        parameters: {
          type: 'object',
          properties: {
            path: FRAME_PROPS.path,
            at: { type: 'number', description: t('第几秒（默认 0，即首帧）') },
            cell_width: { type: 'number', description: t('取多宽（默认跟参数 cell_width 一致，给 0 = 保持原分辨率）') },
            out: { type: 'string', description: t('存到哪儿（不写落在 .ensoul/tmp/video-frames/ 里）') },
          },
          required: ['path'],
        },
      },
      async (args, ctx) => pipeline.runPipeline(api, args, ctx, { single: true }),
    );

    api.log(t('看片就绪：') + (pipeline.hasSharp() ? t('sharp 拼图（带时间码）') : t('没有 sharp，只能抽帧、拼不了图表')));
  },
};