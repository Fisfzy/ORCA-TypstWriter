// 工具目录的统一解析：谁去找 tinymist / typst / pandoc / python，都走这里，不要再各拼各的 PATH。
//
// 优先级是确定的：用户配置的目录（Orca 的 toolchainBinDir、工作台偏好设置里的 toolchainDirs）
// → 托管 binDir → 随包 bin/ → 系统 PATH。每次调用都现算、不缓存、也不改 process.env.PATH——
// 以前是把目录永久前置进宿主的 PATH，设置里删掉之后它还留在那里，被删的工具照样找得到。
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 随包 bin/：插件自带二进制的位置（npm 包默认不带，见 tinymist.js 头注） */
function pluginBinDir() {
  return join(process.env.TYPWRITER_PLUGIN_ROOT || resolve(HERE, '..', '..'), 'bin');
}

/** Windows 上可执行文件的扩展名（PATHEXT 里实际会用到的几种）；其它平台文件名就是命令名 */
const EXTS = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

/** 同一个目录的身份：Windows 与 macOS 的磁盘都不分大小写（D:\Tools 与 d:\tools、/Tools 与 /tools 是同一处），
 *  与 orca-git.js 的 fold 一致——否则用户目录换个大小写写成托管目录，托管的那份就会被报成「用户自己提供的」 */
function dirKey(dir) {
  const key = resolve(dir);
  return process.platform === 'win32' || process.platform === 'darwin' ? key.toLowerCase() : key;
}

/** 目录列表去重：空项丢弃，同一目录的几种写法只留最先出现的那个 */
export function cleanDirList(dirs) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(dirs) ? dirs : [dirs]) {
    const dir = typeof raw === 'string' ? raw.trim() : '';
    if (!dir || seen.has(dirKey(dir))) continue;
    seen.add(dirKey(dir));
    out.push(dir);
  }
  return out;
}

/** 用户配置的工具目录，优先级从高到低：toolchainBinDir（Orca 设置）在前，toolchainDirs（工作台偏好设置）在后 */
export function userToolDirs(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  return cleanDirList([s.toolchainBinDir, ...(Array.isArray(s.toolchainDirs) ? s.toolchainDirs : [])]);
}

/**
 * 宿主各处注入的「用户工具目录」读取函数的安全包装：没给、抛错、或返回的不是数组，
 * 一律按「没有额外目录」处理——读设置出问题不该拖垮 LSP / 终端 / 编译。
 */
export function extraDirsOf(getExtraDirs) {
  if (typeof getExtraDirs !== 'function') return [];
  try {
    const dirs = getExtraDirs();
    return Array.isArray(dirs) ? dirs : [];
  } catch {
    return [];
  }
}

/** 进程的 PATH 原文；Windows 上键名大小写不定（PATH / Path / path） */
function inheritedPath(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  return key ? String(env[key] ?? '') : '';
}

function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 我们自己管理的工具目录（不含系统 PATH），按优先级：extraDirs（用户配置）→ binDir（托管）→ 插件 bin/。
 * 只返回真实存在的目录；同一个目录出现多次时只保留优先级最高的那一处。
 */
function ownToolDirs({ binDir, extraDirs = [], pluginBin } = {}) {
  const seen = new Set();
  const out = [];
  // Windows 的 PATH 里常见带引号的写法（"C:\Program Files\x"），引号不是路径的一部分
  const add = (dir) => {
    const clean = /^".*"$/.test(dir) ? dir.slice(1, -1) : dir;
    const key = dirKey(clean);
    if (seen.has(key)) return;
    seen.add(key);
    if (isDirectory(clean)) out.push(clean);
  };
  for (const dir of cleanDirList(extraDirs)) add(dir);
  if (typeof binDir === 'string' && binDir.trim()) add(binDir.trim());
  if (pluginBin) add(pluginBin);
  return out;
}

/**
 * 找工具的目录，按优先级排好：用户配置 → 托管 binDir → 插件 bin/ → 系统 PATH。
 * 只返回真实存在的目录；同一个目录出现多次时（比如既在设置里、又在 PATH 上）只保留优先级最高的那一处。
 * 传入 `env` 只是为了读它的 PATH（给测试和不走 process.env 的调用方），不会改动它。
 */
export function resolveToolDirs({ binDir, extraDirs = [], env = process.env, pluginBin = pluginBinDir() } = {}) {
  const seen = new Set();
  const out = [];
  const add = (dir) => {
    if (seen.has(dirKey(dir))) return;
    seen.add(dirKey(dir));
    out.push(dir);
  };
  for (const dir of ownToolDirs({ binDir, extraDirs, pluginBin })) add(dir);
  for (const raw of inheritedPath(env).split(delimiter)) {
    const dir = raw.trim();
    // 不存在的目录里不会有程序：不列出来，省得每找一个工具都去撞一遍
    if (dir && isDirectory(dir)) add(dir);
  }
  return out;
}

/**
 * 子进程环境：工具目录（用户配置 → 托管 → 随包）前置到 PATH，后面跟 windowsDirs（宿主 PATH 里
 * 可能缺失的系统目录，比如 System32），再接原来的 PATH。返回的是副本，宿主自己的 process.env 不动。
 */
export function buildToolEnv({ binDir, extraDirs = [], windowsDirs = [], env = process.env, pluginBin } = {}) {
  const out = { ...env };
  const own = ownToolDirs({ binDir, extraDirs, pluginBin });
  const seen = new Set(own.map(dirKey));
  const path = [...own];
  for (const dir of [...cleanDirList(windowsDirs), ...inheritedPath(env).split(delimiter)]) {
    if (!dir.trim() || seen.has(dirKey(dir))) continue;
    seen.add(dirKey(dir));
    path.push(dir);
  }
  out.PATH = path.join(delimiter);
  // Windows 的环境块不分大小写，两份写法并存时以哪份为准是不确定的
  for (const key of Object.keys(out)) {
    if (key !== 'PATH' && key.toUpperCase() === 'PATH') delete out[key];
  }
  return out;
}

/** 兼容旧调用：只有托管 binDir（加可选系统目录） */
export function toolEnv(binDir, windowsDirs = []) {
  return buildToolEnv({ binDir, windowsDirs });
}

export function isProgram(path) {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOnPath(name, path = process.env.PATH || process.env.Path || '') {
  const dirs = String(path || '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = resolve(dir, name);
    if (isProgram(candidate)) return candidate;
  }
  return null;
}

/**
 * 在工具目录里找一个可执行文件，返回绝对路径；找不到返回 null。
 * `dirs` 是 resolveToolDirs() 的结果，已有就不用再解析一遍（一次探测十几个工具时省事）。
 */
export function findExecutable(name, { binDir, extraDirs = [], env = process.env, dirs, pluginBin } = {}) {
  if (typeof name !== 'string' || !name) return null;
  for (const dir of dirs ?? resolveToolDirs({ binDir, extraDirs, env, pluginBin })) {
    for (const ext of EXTS) {
      const candidate = join(dir, `${name}${ext}`);
      if (isProgram(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 找 tinymist。`managedOnly` 为 true 时只看托管的 binDir：安装器靠它判断「自带的那一份在不在」。
 * `source` 是 Texpile TinymistInfo 的契约字段：'managed' 托管目录或随包 bin/、'user' 用户配置的目录、'path' 系统 PATH。
 */
export function findTinymist(binDir, managedOnly = false, extraDirs = [], { env = process.env, pluginBin } = {}) {
  const name = process.platform === 'win32' ? 'tinymist.exe' : 'tinymist';
  const managed = typeof binDir === 'string' ? binDir.trim() : '';
  const managedKey = managed ? dirKey(managed) : null;
  const hit = (dir, source) => {
    const command = dir ? join(dir, name) : '';
    return command && isProgram(command) ? { command, source } : null;
  };
  if (!managedOnly) {
    // 与托管目录是同一处的用户目录不算「用户自己提供的」，留给下面按 managed 记
    for (const dir of cleanDirList(extraDirs)) {
      if (dirKey(dir) === managedKey) continue;
      const found = hit(dir, 'user');
      if (found) return found;
    }
  }
  const own = hit(managed, 'managed');
  if (own) return own;
  if (managedOnly) return null;
  const bundled = hit(pluginBin ?? pluginBinDir(), 'managed');
  if (bundled) return bundled;
  const command = findOnPath(name, inheritedPath(env));
  return command ? { command, source: 'path' } : null;
}
