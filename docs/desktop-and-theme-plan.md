# 桌面宿主与主题材质

## 桌面宿主

桌面组件由 `plugins/widget-dock` 接入。Windows 适配器位于 `desk-host.js`，使用 Explorer 桌面窗口结构和原生子窗口挂载。普通悬浮挂件继续由应用窗口管理器负责。桌面归属由插件状态记录，收回或恢复组件时保留面板身份和会话。

桌面卡片将功能和编辑分开放置。桌面显示可交互的功能内容，编辑在 Ensoul 的会话窗口进行。公共卡面由宿主渲染，插件内容可使用 `desktop-stack`、`desktop-row`、`desktop-value`、`desktop-label` 和 `desktop-button` 样式。按钮和输入控件处理各自的交互，自定义交互区域可标记 `data-desktop-interactive`。组件目录、壁纸取样与恢复流程见 [桌面组件协议](desktop-ui.md)。

桌面挂载前记录屏幕坐标，挂载后用 `ScreenToClient` 转换到父窗口坐标。移动用 `SWP_NOSIZE` 保留尺寸，调整尺寸用 `SWP_NOMOVE` 保留位置。注销宿主时恢复窗口方法和原生样式。挂载失败时收回应用并报告原因。

## 主题

在设置的「外观 → 主题」调整深浅模式、主题色卡与窗口不透明度。色卡派生窗口背景、内容表面和强调色。背景不透明度由渲染层着色计算，文本、图标和控件保持独立的不透明度。主题偏好通过 `src/renderer/ui/theme.ts` 保存和通知各窗口。

页面内毛玻璃由 CSS 处理，作用范围是当前窗口内的网页内容。系统材质需要调用平台窗口 API，主窗口和桌面子窗口的能力需要分别验证。参考 [Electron 窗口样式说明](https://www.electronjs.org/docs/latest/tutorial/custom-window-styles#limitations) 和 [系统材质 API](https://www.electronjs.org/docs/latest/api/browser-window#winsetbackgroundmaterialmaterial-windows)。

## 验证

- 桌面宿主覆盖不同 DPI 和多显示器布局、Win+D、Explorer 重启、应用退出以及挂载失败的回退。卡片的交互区域和原生窗口坐标应一致，卡片之外的桌面图标仍可操作。
- 主题覆盖深浅切换、色卡恢复、跨窗口同步和重启后恢复，确认文字及按钮对比度。
- 隔离的声明式组件测试位于 `scripts/test-desktop-widgets.cjs`。
