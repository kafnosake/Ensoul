import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { jsxSourcePlugin } from './vite-plugin-jsx-source';

const here = path.dirname(fileURLToPath(import.meta.url));
const typeCheck = path.join(here, 'scripts', 'check-types.js');
const devPort = 5199;

export default defineConfig(({ command }) => {
  // 在配置求值阶段拦下错误，此时 Vite 还没有清理上次的 dist。
  const flags = command === 'serve' ? ['--runtime-only'] : [];
  try {
    execFileSync(process.execPath, [typeCheck, ...flags], { cwd: here, stdio: 'inherit' });
  } catch (error) {
    throw new Error('渲染层类型检查未通过', { cause: error });
  }

  return {
    base: './',
    root: '.',
    plugins: [
      jsxSourcePlugin(),
      react(),
      {
        name: 'ensoul-dev-csp',
        apply: 'serve',
        transformIndexHtml(html) {
          return html.replace(/connect-src [^;"]+/, (directive) =>
            `${directive} ws://127.0.0.1:${devPort} ws://localhost:${devPort}`,
          );
        },
      },
    ],
    /**
     * 构建标识 —— 打进出包，面板崩溃现场会把它一起记下来（见 PanelBoundary）。
     * 这一项是打包机器的时间戳，跟 dist 里的产物文件名一一对应：拿到一份
     * 带着压缩栈的报告（index-XXXX.js:198:11108）能立刻认出是哪个版本。
     */
    define: {
      __BUILD_TAG__: JSON.stringify(new Date().toISOString()),
    },
    build: {
      outDir: 'dist/renderer',
      emptyOutDir: true,
      target: 'chrome128',
    },
    server: { port: devPort, strictPort: true },
  };
});
