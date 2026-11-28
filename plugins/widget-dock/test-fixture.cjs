const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

/** 真实插件、生成器及协议，只有 Electron 和原生桌面边界使用替身。 */
function loadWidgetDock(electron, host) {
  const context = vm.createContext({ t: (text) => text, setTimeout, AbortController });
  const stub = {
    electron,
    crypto: require('node:crypto'),
    './desk-host': host,
    './lifecycle': () => () => {},
    './drag': () => () => {},
  };
  const sources = {
    './index': path.join(__dirname, 'index.js'),
    './generate': path.join(__dirname, 'generate.js'),
    './protocol': path.join(__dirname, 'protocol.js'),
    // 生产由主进程构建输出该模块，离线测试在内存转译同一份源码。
    '../../dist/shared/desktop-ui': path.join(__dirname, '../../src/shared/desktop-ui.ts'),
  };
  function localRequire(name) {
    if (Object.hasOwn(stub, name)) return stub[name];
    if (localRequire.cache[name]) return localRequire.cache[name].exports;
    const filename = sources[name];
    if (!filename) throw new Error(`测试中未声明的依赖 ${name}`);
    const module = { exports: {} };
    localRequire.cache[name] = module;
    let source = fs.readFileSync(filename, 'utf8');
    if (filename.endsWith('.ts')) {
      source = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
    }
    const execute = vm.compileFunction(source, ['module', 'exports', 'require'], { filename, parsingContext: context });
    execute(module, module.exports, localRequire);
    return module.exports;
  }
  localRequire.cache = Object.create(null);
  localRequire.resolve = (name) => name;
  return localRequire('./index');
}

module.exports = { loadWidgetDock };
