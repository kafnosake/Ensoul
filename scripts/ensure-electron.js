/**
 * 按平台和架构管理 Electron，避免同一安装目录中的运行时相互覆盖。
 *
 * 运行时保存在 `.electron/<平台>-<架构>/`。`node_modules/electron/dist`
 * 链接到当前平台的目录，`path.txt` 记录该平台的可执行文件名。
 * Windows 使用目录联接，macOS 和 Linux 使用符号链接。
 *
 * 优先读取并校验现有的 ZIP 缓存。需要联网时，脚本读取显式的
 * `--proxy` 参数或 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 环境变量，
 * 同时接受这些环境变量的小写名称。未配置代理时直接下载。
 *
 * 用法：
 *   node scripts/ensure-electron.js            # 需要时补齐并指对（差什么补什么）
 *   node scripts/ensure-electron.js --check    # 只看不动手（退出码 0 = 本机这份是好的）
 *   node scripts/ensure-electron.js --list     # 列出各个平台目录里现在有什么
 *   node scripts/ensure-electron.js --force    # 忽略缓存，重新取本机这份
 *   node scripts/ensure-electron.js --for=darwin-arm64         # 顺手把另一平台的也备好
 *   node scripts/ensure-electron.js --for=darwin-arm64 --proxy=http://proxy.example:8080
 *
 * 默认用 process.platform / process.arch 选择平台和架构。
 */

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ELECTRON_DIR = path.join(ROOT, 'node_modules', 'electron');
const BASE = path.join(ROOT, '.electron');
const DIST_LINK = path.join(ELECTRON_DIR, 'dist');
const PATH_TXT = path.join(ELECTRON_DIR, 'path.txt');

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};

const say = (msg) => console.log(`[electron] ${msg}`);

/** 某个平台上，可执行文件在它那份目录里的相对位置（和 electron 自己那套一致） */
function relExe(platform) {
  switch (platform) {
    case 'win32':
      return 'electron.exe';
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron';
    default:
      return 'electron';
  }
}

const slug = (platform, arch) => `${platform}-${arch}`;
const dirOf = (platform, arch) => path.join(BASE, slug(platform, arch));
const zipName = (platform, arch, version) => `electron-v${version}-${slug(platform, arch)}.zip`;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 这份目录装好了没有 */
function inspectDir(dir, platform, version) {
  const want = relExe(platform);
  let inner = '';
  try {
    inner = fs.readFileSync(path.join(dir, 'version'), 'utf8').trim().replace(/^v/, '');
  } catch {
    return { ok: false, why: '还没有（目录里没有 version 文件）', want };
  }
  if (inner !== version) return { ok: false, why: `里面是 ${inner}，包要的是 ${version}`, want };
  if (!fs.existsSync(path.join(dir, want))) return { ok: false, why: `找不到 ${want}`, want };
  return { ok: true, why: '', want, version: inner };
}

/** 现在 node_modules/electron/dist 指向哪儿 */
function linkState() {
  try {
    const st = fs.lstatSync(DIST_LINK);
    if (st.isSymbolicLink()) return { kind: 'link', target: path.resolve(ELECTRON_DIR, fs.readlinkSync(DIST_LINK)) };
    return { kind: 'dir', target: DIST_LINK };
  } catch {
    return { kind: 'none', target: '' };
  }
}

function describeLink() {
  const s = linkState();
  if (s.kind === 'none') return '（没有 dist）';
  if (s.kind === 'link') return `指向 .electron/${path.basename(s.target)}`;
  try {
    const p = fs.readFileSync(PATH_TXT, 'utf8');
    if (p.includes('Electron.app')) return '一份真的 macOS 目录（旧装法留下的）';
    if (p.includes('electron.exe')) return '一份真的 Windows 目录（旧装法留下的）';
  } catch {
    /* 下面统一说 */
  }
  return '一份真的目录（旧装法留下的）';
}

/** 把 dist 指到本机这一份。旧的那种"真目录"要删掉 —— 它多半是另一个系统的 */
function pointAt(dir) {
  const s = linkState();
  if (s.kind === 'link' && s.target === dir) return { ok: true, changed: false };
  if (s.kind !== 'none') {
    try {
      // 链接本身：只摘链接，不动它指向的内容；真目录：旧装法留下的，可以删
      if (s.kind === 'link') fs.rmSync(DIST_LINK);
      else fs.rmSync(DIST_LINK, { recursive: true, force: true });
    } catch (e) {
      return { ok: false, error: `旧的 dist 删不掉（可能有进程正占着它）：${e.message}` };
    }
  }
  try {
    fs.mkdirSync(BASE, { recursive: true });
    fs.symlinkSync(dir, DIST_LINK, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    return { ok: false, error: `建链接失败：${e.message}` };
  }
  return { ok: true, changed: true };
}

// ─────────────────────────────────────────── 缓存在哪儿、代理怎么找

/** @electron/get 放缓存的地方（各系统不同），外加环境变量指定的 */
function cacheRoots() {
  const out = [];
  const env = process.env.ELECTRON_CACHE || process.env.electron_config_cache;
  if (env) out.push(env);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    out.push(path.join(process.env.LOCALAPPDATA, 'electron', 'Cache'));
  }
  if (process.platform === 'darwin') out.push(path.join(os.homedir(), 'Library', 'Caches', 'electron'));
  out.push(path.join(os.homedir(), '.cache', 'electron'));
  return out;
}

/**
 * 本机缓存里有没有这个平台的包。
 * 缓存目录是一层哈希目录（哈希算的是下载地址），所以每层都翻一下。
 */
function findCachedZip(platform, arch, version) {
  const name = zipName(platform, arch, version);
  for (const root of cacheRoots()) {
    const direct = path.join(root, name);
    if (fs.existsSync(direct)) return direct;
    let subs = [];
    try {
      subs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const s of subs) {
      const p = path.join(root, s, name);
      if (fs.existsSync(p)) return p;
    }
  }
  return '';
}

function resolveProxy() {
  const { env } = process;
  return valueOf('proxy') || env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy ||
    env.ALL_PROXY || env.all_proxy || '';
}

/** 对一下 sha256（electron 自带 checksums.json，缓存里的包也照验，免得解开一个坏包） */
function verifyZip(zip, platform, arch, version) {
  const sums = readJson(path.join(ELECTRON_DIR, 'checksums.json'));
  const want = sums && sums[zipName(platform, arch, version)];
  if (!want) return { ok: true, why: '（没有该平台的校验值，跳过）' };
  try {
    const got = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    if (got !== want) return { ok: false, why: `sha256 对不上（期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）` };
    return { ok: true, why: '' };
  } catch (e) {
    return { ok: false, why: `读不了 zip：${e.message}` };
  }
}

/** 把一份 zip 解到目标目录（用 electron 自己依赖的 extract-zip，行为一致） */
async function extractInto(zip, dir) {
  const extract = require('extract-zip');
  fs.mkdirSync(dir, { recursive: true });
  await extract(zip, { dir });
}

function writeMeta(dir, platform, arch, version) {
  try {
    fs.writeFileSync(
      path.join(dir, '.ensoul-platform.json'),
      JSON.stringify({ platform, arch, version, installedAt: new Date().toISOString() }, null, 2),
      'utf8',
    );
  } catch {
    /* 记不上不影响使用 */
  }
}

/** 走 electron 自己的安装脚本（联网那条路），并带上代理 */
function fetchViaInstaller(dir, platform, arch, version, proxy, force) {
  const installer = path.join(ELECTRON_DIR, 'install.js');
  if (!fs.existsSync(installer)) return { ok: false, error: 'node_modules/electron 是残缺的（没有 install.js）。先跑 npm install。' };

  const usesProxy = proxy || process.env.GLOBAL_AGENT_HTTPS_PROXY || process.env.GLOBAL_AGENT_HTTP_PROXY;
  say(usesProxy ? '通过配置的代理下载' : '直接联网下载');
  const r = spawnSync(process.execPath, [installer], {
    cwd: ELECTRON_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_OVERRIDE_DIST_PATH: dir,
      npm_config_platform: platform,
      npm_config_arch: arch,
      ...(force ? { force_no_cache: 'true' } : {}),
      ...(usesProxy ? { ELECTRON_GET_USE_PROXY: 'true' } : {}),
      ...(proxy
        ? {
            HTTP_PROXY: proxy,
            HTTPS_PROXY: proxy,
            http_proxy: proxy,
            https_proxy: proxy,
            GLOBAL_AGENT_HTTP_PROXY: proxy,
            GLOBAL_AGENT_HTTPS_PROXY: proxy,
          }
        : {}),
    },
  });
  if (r.status !== 0) return { ok: false, error: '下载/解包失败。' };
  return { ok: true };
}

/** 补齐某个平台的那一份。**先本地缓存，再联网（带代理）** */
async function fetchInto(dir, platform, arch, version, force) {
  if (!force) {
    const zip = findCachedZip(platform, arch, version);
    if (zip) {
      const check = verifyZip(zip, platform, arch, version);
      if (check.ok) {
        say(`用本机缓存里的包，不走网络：${zip}`);
        try {
          await extractInto(zip, dir);
          writeMeta(dir, platform, arch, version);
          return { ok: true, offline: true };
        } catch (e) {
          say(`解包失败：${e.message}（改走 electron 自己的安装脚本）`);
        }
      } else {
        say(`缓存里那份不能用：${check.why}（改走 electron 自己的安装脚本）`);
      }
    }
  }

  const proxy = resolveProxy();
  const viaInstaller = fetchViaInstaller(dir, platform, arch, version, proxy, force);
  if (!viaInstaller.ok) {
    say(viaInstaller.error);
    say('请检查网络或通过 --proxy / HTTPS_PROXY 配置代理后重试。');
    say(`也可以将 ${zipName(platform, arch, version)} 放入 Electron 下载缓存，或用 ELECTRON_CACHE 指定缓存目录。`);
    return { ok: false };
  }
  writeMeta(dir, platform, arch, version);
  return { ok: true };
}

/** 补齐 + 指对 */
async function ensure(platform, arch, force) {
  const pkg = readJson(path.join(ELECTRON_DIR, 'package.json'));
  if (!pkg) {
    // 依赖安装由 setup.js 统一负责。
    say('缺少 node_modules/electron，尚未安装项目依赖。');
    say('首次使用请打开根目录的安装.cmd（Windows）或安装.command（macOS）。');
    say('命令行也可以运行 npm run setup，统一安装依赖、准备 Electron 并构建。');
    return 1;
  }
  const version = String(pkg.version || '');
  const dir = dirOf(platform, arch);
  const state = inspectDir(dir, platform, version);

  if (state.ok && !force) {
    say(`.electron/${slug(platform, arch)} 已经就绪（electron ${version}）`);
  } else {
    if (!state.ok) say(`.electron/${slug(platform, arch)} ${state.why}`);
    const got = await fetchInto(dir, platform, arch, version, force);
    if (!got.ok) return 1;
    const after = inspectDir(dir, platform, version);
    if (!after.ok) {
      say(`装完还是不对：${after.why}`);
      return 1;
    }
  }

  const mine = platform === process.platform && arch === process.arch;
  if (!mine) {
    say(`另一个平台的那份已备好：.electron/${slug(platform, arch)}（本机的链接没动）`);
    return 0;
  }

  const pointed = pointAt(dir);
  if (!pointed.ok) {
    say(pointed.error);
    return 1;
  }
  try {
    fs.writeFileSync(PATH_TXT, relExe(platform), 'utf8');
  } catch (e) {
    say(`path.txt 写不了：${e.message}`);
    return 1;
  }
  if (pointed.changed) say(`node_modules/electron/dist 已指向 .electron/${slug(platform, arch)}`);
  say(`本机就绪：electron ${version}（${slug(platform, arch)}）`);
  return 0;
}

function list() {
  const pkg = readJson(path.join(ELECTRON_DIR, 'package.json'));
  const version = pkg ? String(pkg.version || '') : '?';
  say(`node_modules/electron/dist 现在：${describeLink()}`);
  say(`包要求的版本：${version}`);
  let names = [];
  try {
    names = fs.readdirSync(BASE, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    say('还没有 .electron 目录（跑一次 node scripts/ensure-electron.js 就会建）');
    return 0;
  }
  if (!names.length) {
    say('.electron 是空的');
    return 0;
  }
  for (const name of names.sort()) {
    const dir = path.join(BASE, name);
    const meta = readJson(path.join(dir, '.ensoul-platform.json')) || {};
    const st = inspectDir(dir, name.split('-')[0], version);
    const mine = name === slug(process.platform, process.arch) ? '*' : ' ';
    const when = meta.installedAt ? `  装于 ${meta.installedAt.slice(0, 16).replace('T', ' ')}` : '';
    say(`  ${mine} .electron/${name}  ${st.ok ? '完整' : `不完整（${st.why}）`}${when}`);
  }
  say('（* = 本机这个平台）');
  return 0;
}

async function main() {
  if (has('--soft') && process.env.ELECTRON_SKIP_BINARY_DOWNLOAD === '1') {
    say('跳过依赖安装阶段的本体下载；由安装入口统一准备 Electron。');
    return 0;
  }
  if (has('--list')) return list();
  const soft = has('--soft');

  const forWhat = valueOf('for');
  if (forWhat) {
    const m = /^([a-z0-9]+)-([a-z0-9_]+)$/.exec(forWhat);
    if (!m) {
      say('--for 的写法是 <平台>-<架构>，例如 --for=darwin-arm64');
      return 1;
    }
    return ensure(m[1], m[2], false);
  }

  const platform = process.platform;
  const arch = process.arch;
  const pkg = readJson(path.join(ELECTRON_DIR, 'package.json'));
  const version = pkg ? String(pkg.version || '') : '';

  if (has('--check')) {
    const state = inspectDir(dirOf(platform, arch), platform, version);
    const link = linkState();
    const rightLink = link.kind === 'link' && path.basename(link.target) === slug(platform, arch);
    if (state.ok && rightLink) {
      say(`本机正确：electron ${version}（${slug(platform, arch)}），dist 指向 .electron/${slug(platform, arch)}`);
      return 0;
    }
    say(`本机不对：${state.ok ? `本体在，但 dist ${describeLink()}` : state.why}`);
    return 1;
  }

  return ensure(platform, arch, has('--force'));
}

main()
  .then((code) => {
    // --soft 用于 npm 的 postinstall。Electron 准备失败时，启动器会尝试重新准备运行时。
    if (code !== 0 && process.argv.includes('--soft')) {
      say('（--soft：这次不算安装失败。启动时脚本会再试一次。）');
      return 0;
    }
    return code;
  })
  .then((code) => process.exit(code))
  .catch((e) => {
    say(`Electron 准备失败：${e && e.message}`);
    process.exit(process.argv.includes('--soft') ? 0 : 2);
  });
