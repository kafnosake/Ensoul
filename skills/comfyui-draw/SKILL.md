---
name: comfyui-draw
description: 使用已连接的 ComfyUI 运行工作流，并在 Ensoul 中查看本地输出。
whenToUse: 用户要求运行 ComfyUI 工作流或查看生成结果时
---

# 使用 ComfyUI

1. 在插件设置中填写正在运行的 ComfyUI 地址。用 `comfyui_status` 查看连接和队列。
2. 用 `comfyui_models` 查询服务中已安装的模型。用 `comfyui_workflow` 查看或保存 API 格式的工作流。
3. 示例 `t2i-default` 使用标准节点。先将 checkpoint 名改成服务中已有的模型，再运行。
4. 用 `comfyui_run` 提交工作流和提示词。`{{prompt}}` 接收文本，`{{seed}}` 和 `{{image}}` 分别接收可选的种子和源图。
5. 执行成功后，使用工具返回的实际路径查看图片。默认输出目录为工作区的 `comfyui/out/`。

项目的角色卡和风格卡初始为空。用户要求复用角色时，可先用 `comfyui_character_card` 查询角色卡，再把对应名称传给 `comfyui_run` 的 `characters`。用户选好的风格卡用 `style` 指定。首次创建卡片时使用当前项目的资料。
