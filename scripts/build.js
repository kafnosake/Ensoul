const path = require('node:path');
const { runNpm } = require('./npm-command');

const root = path.resolve(__dirname, '..');

async function build() {
  const { build: buildRenderer } = await import('vite');
  await buildRenderer({
    root,
    plugins: [{
      name: 'ensoul-build-main',
      configResolved() {
        // 渲染配置已通过类型门禁。主进程编译成功后才开始替换渲染产物。
        const main = runNpm(['run', 'build:main'], { cwd: root, stdio: 'inherit' });
        if (main.error) throw main.error;
        if (main.status !== 0) {
          process.exitCode = main.status ?? 1;
          throw new Error('主进程构建未通过');
        }
      },
    }],
  });
}

build().catch((error) => {
  console.error(error);
  process.exitCode ||= 1;
});
