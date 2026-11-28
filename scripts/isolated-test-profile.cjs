const fs = require('node:fs');
const path = require('node:path');

// 插件也会直接读系统目录，不一定经过 Electron 的路径替身。
function testProfileEnv(root) {
  const home = path.join(root, 'home');
  const dirs = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'localappdata'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
  };
  for (const dir of new Set(Object.values(dirs))) fs.mkdirSync(dir, { recursive: true });
  return dirs;
}

function isolateTestProfile(root) {
  const dirs = testProfileEnv(root);
  Object.assign(process.env, dirs);
  return dirs.HOME;
}

module.exports = { isolateTestProfile, testProfileEnv };
