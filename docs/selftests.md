# 运行自检

在项目根目录安装依赖后执行 `npm run build`。纯 Node 测试和桌面集成测试有不同的环境要求。

| 命令 | 用途 |
| --- | --- |
| `npm run test:cache` | 工具声明和缓存前缀测试 |
| `npm run test:guards` | 工具路由、插件契约与词典检查 |
| `node scripts/run-selftests.js --only chat-stream` | 运行匹配名称的自检 |
| `npm run verify` | 构建并执行公开版自检 |

完整自检包含 Electron 和原生依赖。需要验证桌面交互时，请使用独立的测试会话。
