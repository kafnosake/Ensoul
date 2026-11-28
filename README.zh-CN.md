# <img src="assets/brand/png/app-icon-64.png" alt="" width="40" height="40"> Ensoul

**Ensoul 把对话、文件、终端和工具放在同一个桌面工作区。** 每块面板可以单独选模型。你可以把一块面板改成放映值班表，让另一块里的 AI 员工去核对节目单。

[English](README.en.md) · [分段演示](#分段演示) · [快速开始](#快速开始) · [开发与扩展](#开发与扩展) · [MIT 许可](LICENSE)

<a href="docs/assets/showcase/demo.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/showcase/cover.png">
    <img src="docs/assets/showcase/demo.gif" alt="Ensoul 功能巡览：在周六放映项目里打开海报、核对播放清单、浏览网页、检查视频关键帧、运行面板任务。">
  </picture>
</a>

[播放完整巡览（MP4，1:08）](docs/assets/showcase/demo.mp4) · [查看 GIF](docs/assets/showcase/demo.gif) · [演示素材说明](docs/showcase.md)

## 分段演示

回声放映室定了周六 19:00 开场，播放清单却写成了 19:30。下面用同一个示例项目过一遍工作台，每段均可单独播放。

| 起点 | 单独播放 | 画面内容 |
| --- | --- | --- |
| 0:00 | [面板、模型和本地文件](docs/assets/showcase/tour/workspace.mp4) | 分栏打开会话和待办，把日历拖进会话，再拆出浮窗、切换模型、预览项目文件。 |
| 0:13 | [授权范围与本地执行](docs/assets/showcase/tour/execution.mp4) | 查看面板的操作权限，在终端核对播放清单。发现开场时间写晚了半小时，修正后再跑一次。 |
| 0:19 | [把对话改成组件](docs/assets/showcase/tour/components.mp4) | 把对话面板改成有时间、事项、负责人三列的放映值班表，保留原会话，再将它存成组件。 |
| 0:25 | [搜索、读网页与浏览器操作](docs/assets/showcase/tour/web.mp4) | 从对话发起搜索、读取网页正文，在内置浏览器点开场地的节目单。 |
| 0:32 | [本地视频抽帧](docs/assets/showcase/tour/frames.mp4) | 从片头抽取关键帧，点开拼图，对照时间码找到切镜。 |
| 0:37 | [ComfyUI 工作流和作品](docs/assets/showcase/tour/comfyui.mp4) | 打开工作流接线图，浏览海报，查看角色卡和风格卡，并将风格卡应用到出图参数。 |
| 0:47 | [员工派单、经验和子代理](docs/assets/showcase/tour/staff.mp4) | 把便利贴派给场务，查看原卡回执和员工经验。打开临时子代理的执行记录，验收它交回的结果。 |
| 0:57 | [Ebot 排班与回执](docs/assets/showcase/tour/ebot.mp4) | 查看开场前的提醒、触发条件和本次运行的回执。Ebot 随应用运行。 |
| 1:03 | [插件与技能](docs/assets/showcase/tour/extensions.mp4) | 在设置里查看插件，展开一份内置技能，读它交给模型的操作说明。 |

抽取本地视频需要 FFmpeg 和 ffprobe，生成拼图还需要 sharp。ComfyUI 管理器连接你自己运行的服务。录像采用离线网页、示例模型回复和本地作品，未调用在线模型或提交出图。

## 快速开始

0.2.0 以源码发布。下载并解压源码，在根目录使用与你系统对应的入口。首次安装需要联网。

| 系统 | 第一次使用 | 以后启动 |
| --- | --- | --- |
| Windows | 双击 `安装.cmd` | 双击 `启动.cmd` |
| macOS | 双击 `安装.command` | 双击 `启动.command` |

安装入口会准备 Node.js 22+ 和 Electron，安装依赖，构建并打开应用。如果 macOS 解压后提示没有执行权限，在源码目录运行 `chmod +x 安装.command 启动.command`。网络需要代理时，可在安装前设置 `HTTPS_PROXY`。

**通过终端安装（包括 Linux）**

先准备 Node.js 22+ 和 npm，在源码根目录运行以下两条命令。日后可用第二条直接打开已有构建。

```sh
npm run setup
npm run app
```

**第一次对话**

1. 点击左上角的工作区名称，选择一个项目文件夹。
2. 打开右上角的 **设置 → 模型**，选择或添加提供方，核对 API 地址，按需填写密钥，再将要用的模型加入目录。
3. 点标签栏的 **＋** 新建面板，在输入框旁选好模型，试着问它「这个项目从哪个文件开始读？」

界面语言可在 **设置 → 通用设置 → 界面语言** 中切换。

## 开发与扩展

Ensoul 使用 Electron、React、TypeScript 和 Node.js。添加工具可从 `plugins/<name>/index.js` 开始。仓库内的插件还可以用同目录的 `panel.tsx` 提供面板界面。技能说明放在 `skills/`，供模型按需读取。

- [开发指南](docs/development.md)包含源码入口、构建命令和对应的测试范围。
- [插件规范](docs/plugin-spec.md)说明如何声明工具、接入面板和分发扩展包。
- [任务机制](docs/reliable-tasks.md)和[文件写入规则](docs/file-write-safety.md)说明多面板如何派单、取消任务和处理同时写入。
- [数据存储说明](docs/storage-scope.md)列出个人设置、工作区数据和应用缓存的位置。

初版 README 由 ChatGPT 6.1 Sol 撰写。
