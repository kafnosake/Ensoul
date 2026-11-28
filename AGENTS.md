# Ensoul 开发约定

Ensoul 是一个可扩展的面板式 Agent 工作台。通用面板机制放在 `src/`，独立功能优先放在 `plugins/<name>/`。

- 主进程、preload 或共享类型变更后，用 `npm run build` 验证。
- 插件界面随渲染端构建。插件接口及示例见 [插件规范](docs/plugin-spec.md)。
- 测试使用临时工作区与独立配置目录，保护开发者正在使用的桌面与数据。
- 开发环境和启动方式见 [开发指南](docs/development.md)。
