# Ensoul 0.2.0 功能巡览

回声放映室是为这次录制创建的示例工作区。片中用到的海报、片头、节目单和现场记录都属于这个项目。工作区要解决的第一个问题是让节目单和播放清单使用同一个开场时间。

[完整视频](assets/showcase/demo.mp4) · [循环动图](assets/showcase/demo.gif) · [静态封面](assets/showcase/cover.png) · [分享图](assets/showcase/share.png) · [英文字幕](assets/showcase/tour.en.vtt)

| 起点 | 章节 |
| --- | --- |
| 0:00 | [面板、模型和本地文件](assets/showcase/tour/workspace.mp4) |
| 0:13 | [授权范围与本地执行](assets/showcase/tour/execution.mp4) |
| 0:19 | [把对话改成组件](assets/showcase/tour/components.mp4) |
| 0:25 | [搜索、读网页与浏览器操作](assets/showcase/tour/web.mp4) |
| 0:32 | [本地视频抽帧](assets/showcase/tour/frames.mp4) |
| 0:37 | [ComfyUI 工作流和作品](assets/showcase/tour/comfyui.mp4) |
| 0:47 | [员工派单、经验和子代理](assets/showcase/tour/staff.mp4) |
| 0:57 | [Ebot 排班与回执](assets/showcase/tour/ebot.mp4) |
| 1:03 | [插件与技能](assets/showcase/tour/extensions.mp4) |

## 画面从哪里来

- 使用发布版的渲染层和 preload，在临时工作区中录制。面板停靠、模型菜单、工作区文件、组件声明与技能正文都由 Ensoul 的界面展示。镜头按操作重点裁切，指针轨迹经编排。
- 节目单网站使用本地示例数据。搜索与正文提取走发布版插件的解析逻辑，内置浏览器实际打开页面并点击节目单。终端中的失败和通过来自两次本地播放清单校验。
- 视频插件实际调用 FFmpeg 与 sharp 处理示例片头，生成带时间码的帧图。ComfyUI 的画廊、接线图和卡片使用本地样本，选中风格卡会更新工作流参数。没有连接真实 ComfyUI 服务提交生成。
- 便利贴使用派单和回执处理逻辑。员工回复、子代理的任务进度和 Ebot 执行记录采用虚构数据，演示过程中没有调用在线模型。

[查看嵌入会话的挂件](assets/showcase/embed.png) · [查看员工会话与原便利贴](assets/showcase/collaborate.png)
