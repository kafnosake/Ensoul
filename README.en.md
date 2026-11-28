# <img src="assets/brand/png/app-icon-64.png" alt="" width="40" height="40"> Ensoul

**Ensoul is a desktop AI workspace.** Each panel can use its own model. Keep files, a terminal, a browser, and image workflows next to the conversation, or hand a task to another agent.

[简体中文](README.zh-CN.md) · [Tour chapters](#tour-chapters) · [Quick start](#quick-start) · [Development](#development) · [MIT license](LICENSE)

<a href="docs/assets/showcase/demo.mp4">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/showcase/cover.png">
    <img src="docs/assets/showcase/demo.gif" alt="A tour of Ensoul in a film club project: open the poster, check a playlist in the terminal, read the venue website, inspect video cuts, and delegate work.">
  </picture>
</a>

[Play the full tour (MP4, 1:08)](docs/assets/showcase/demo.mp4) · [Open the GIF](docs/assets/showcase/demo.gif) · [English captions (VTT)](docs/assets/showcase/tour.en.vtt) · [About the footage](docs/showcase.md)

## Tour chapters

The film club is opening at 19:00 on Saturday. Someone put 19:30 in the playlist. Follow the same project through the workspace, or play a chapter on its own.

| Start | Chapter | What happens |
| --- | --- | --- |
| 0:00 | [Panels, models, and local files](docs/assets/showcase/tour/workspace.mp4) | Dock a calendar in a conversation, detach the chat, switch its model, and open a project file. |
| 0:13 | [Permissions and local execution](docs/assets/showcase/tour/execution.mp4) | Inspect the panel’s permissions and run a playlist check in the terminal. Fix the half-hour discrepancy and run it again. |
| 0:19 | [Turn a chat into a component](docs/assets/showcase/tour/components.mp4) | Turn a conversation into a shift table with times, duties, and owners. Keep the chat and save the panel for reuse. |
| 0:25 | [Web search and browser actions](docs/assets/showcase/tour/web.mp4) | Search from chat, read the page text, then follow the program link in the built-in browser. |
| 0:32 | [Inspect a local video](docs/assets/showcase/tour/frames.mp4) | Extract frames from the opening reel and inspect the cuts on a timestamped contact sheet. |
| 0:37 | [ComfyUI workflows and artwork](docs/assets/showcase/tour/comfyui.mp4) | Inspect a workflow graph, browse posters, open character and style cards, and apply a style to the generation settings. |
| 0:47 | [Staff, experience, and subagents](docs/assets/showcase/tour/staff.mp4) | Send a sticky note to the floor manager, inspect the receipt and saved experience, then review a subagent’s execution record and accept its result. |
| 0:57 | [Schedule a task with Ebot](docs/assets/showcase/tour/ebot.mp4) | Open the pre-show reminder, inspect its schedule, and read the run record. Ebot runs while Ensoul is open. |
| 1:03 | [Plugins and skills](docs/assets/showcase/tour/extensions.mp4) | Inspect the plugin list and open a bundled skill to read the instructions available to the model. |

Video extraction requires FFmpeg and ffprobe. Contact sheets also use sharp. The ComfyUI manager connects to your own running server. This recording uses offline web fixtures, sample model replies, and local artwork. It does not call a live model or submit an image generation job.

## Quick start

Version 0.2.0 runs from source. Download and extract the source, then use the launcher for your system in the project folder. The first installation needs an internet connection.

| System | First run | Later launches |
| --- | --- | --- |
| Windows | Double-click `安装.cmd` | Double-click `启动.cmd` |
| macOS | Double-click `安装.command` | Double-click `启动.command` |

The installer sets up Node.js 22+ and Electron, installs dependencies, builds Ensoul, and opens the app. If macOS reports a permissions error after extracting the ZIP, run `chmod +x 安装.command 启动.command` in the source folder. If your network requires a proxy, set `HTTPS_PROXY` before installation.

**From a terminal (including Linux)**

Install Node.js 22+ and npm, then run these commands from the source folder. On subsequent launches, the second command opens the existing build.

```sh
npm run setup
npm run app
```

**Your first conversation**

1. Use the workspace picker in the upper left to choose a project folder.
2. Open **Settings → Models** in the upper right. Choose or add a provider, check its API endpoint, enter a key if required, and add the model you want to its catalog.
3. Click **＋** in the tab bar to open a panel, choose the model next to the message box, and ask “Which file should I read first to understand this project?”

To change the app language, open **Settings → General → Interface language**.

## Development

Ensoul is built with Electron, React, TypeScript, and Node.js. To add a tool, start with `plugins/<name>/index.js`. A bundled plugin can provide a panel UI in a sibling `panel.tsx`. Skills in `skills/` supply instructions the model can load when needed.

The following contributor guides are in Chinese.

- [Development guide](docs/development.md) covers source entry points, build commands, and tests.
- [Plugin specification](docs/plugin-spec.md) describes how to declare tools, add panels, and distribute extension packages.
- [Task handling](docs/reliable-tasks.md) and [file writes](docs/file-write-safety.md) explain dispatch, cancellation, and concurrent edits.
- [Data storage](docs/storage-scope.md) lists the locations of personal settings, workspace data, and app caches.

The original README was written by ChatGPT 6.1 Sol.
