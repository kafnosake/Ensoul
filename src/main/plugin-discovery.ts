import * as fs from 'fs';
import * as path from 'path';

export interface PluginCandidate {
  name: string;
  dir: string;
  file: string;
  stamp: string;
  source: string;
}

function fileStamp(stat: fs.Stats): string {
  return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
}

function belongsToPlugin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative) && !relative.split(path.sep).includes('node_modules');
}

function dependencyFiles(entry: NodeModule): Set<string> {
  const directory = path.dirname(entry.filename);
  const seen = new Set([entry.filename]);
  const pending = [...entry.children];
  const files = new Set<string>();
  for (const child of pending) {
    const file = child.filename;
    if (!file || seen.has(file) || !belongsToPlugin(directory, file)) continue;
    seen.add(file);
    files.add(file);
    pending.push(...child.children);
  }
  return files;
}

export interface PluginDependencies {
  entry: NodeModule;
  loadedAt: number;
  versions: Map<string, string>;
}

export function capturePluginDependencies(entry: NodeModule, previous?: PluginDependencies): PluginDependencies {
  const files = dependencyFiles(entry);
  // 上一版惰性加载过的文件，可能要等工具再次调用才出现在新版加载图里。
  if (previous) for (const file of dependencyFiles(previous.entry)) files.add(file);
  const versions = new Map<string, string>();
  for (const file of files) {
    try { versions.set(file, fileStamp(fs.statSync(file))); }
    catch { versions.set(file, 'missing'); }
  }
  return { entry, loadedAt: Date.now(), versions };
}

export function pluginDependenciesChanged(snapshot: PluginDependencies): boolean {
  for (const file of dependencyFiles(snapshot.entry)) {
    let stat: fs.Stats;
    try { stat = fs.statSync(file); }
    catch { return true; }
    const version = fileStamp(stat);
    const previous = snapshot.versions.get(file);
    if (previous !== undefined) {
      if (previous !== version) return true;
    } else {
      // 工具执行时才 require 的文件在这一轮首次可见。若它在上次挂载后被保存，
      // 缓存里的对象可能还是保存前的版本，重挂一次即可。
      if (stat.mtimeMs > snapshot.loadedAt || stat.ctimeMs > snapshot.loadedAt) return true;
      snapshot.versions.set(file, version);
    }
  }
  return false;
}

/** 只替换本插件的 CommonJS 缓存。失败时还原，以便上一版的工具仍能 require 旧依赖。 */
export function loadFreshPluginModule(file: string): NodeModule {
  const resolved = require.resolve(file);
  const directory = path.dirname(resolved);
  const takeCache = () => {
    const saved = new Map<string, NodeModule>();
    for (const [name, mod] of Object.entries(require.cache)) {
      if (!mod || !belongsToPlugin(directory, name)) continue;
      saved.set(name, mod);
      delete require.cache[name];
    }
    return saved;
  };
  const previous = takeCache();
  try {
    require(resolved);
    return require.cache[resolved]!;
  } catch (error) {
    takeCache();
    for (const [name, mod] of previous) require.cache[name] = mod;
    throw error;
  }
}

/** Roots are ordered workspace, personal, bundled. Only valid entries claim a name. */
export function discoverPlugins(roots: { dir: string; source: string }[]): PluginCandidate[] {
  const found = new Map<string, PluginCandidate>();
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || found.has(entry.name)) continue;
      const dir = path.join(root.dir, entry.name);
      const file = path.join(dir, 'index.js');
      try {
        const stat = fs.statSync(file);
        if (stat.isFile()) found.set(entry.name, { name: entry.name, dir, file, stamp: fileStamp(stat), source: root.source });
      } catch {
        // An extension directory can disappear while the user is installing or removing it.
      }
    }
  }
  return [...found.values()];
}
