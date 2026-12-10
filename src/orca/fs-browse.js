import { existsSync } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, parse, resolve, sep } from 'node:path';

const WINDOWS = process.platform === 'win32';
const DRIVES = '__DRIVES__';
const COMPUTER = { name: 'Computer', path: DRIVES };
const MAX_ENTRIES = 500;

function breadcrumbs(target) {
  const { root } = parse(target);
  const crumbs = WINDOWS ? [{ ...COMPUTER }] : [];
  crumbs.push({ name: WINDOWS ? root.slice(0, -1) : root, path: root });
  let current = root;
  for (const name of target.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, name);
    crumbs.push({ name, path: current });
  }
  return crumbs;
}

function listDrives(home) {
  const entries = [];
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = letter + ':\\';
    if (existsSync(root)) entries.push({ name: root, path: root, kind: 'dir' });
  }
  return { path: DRIVES, home, crumbs: [{ ...COMPUTER }], entries, truncated: false };
}

export async function browseList({ path = '', mode = 'folder', extensions = [], fallbackRoot = '' } = {}) {
  const home = homedir();
  if (WINDOWS && path === DRIVES) return listDrives(home);

  const target = resolve(path || (fallbackRoot && existsSync(fallbackRoot) ? fallbackRoot : home));
  let contents;
  try {
    contents = await readdir(target, { withFileTypes: true });
  } catch (error) {
    throw new Error('无法读取目录「' + target + '」（' + error.code + '）', { cause: error });
  }

  const allowed = new Set((Array.isArray(extensions) ? extensions : [])
    .filter((extension) => typeof extension === 'string')
    .map((extension) => extension.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean));
  const isWindowsRoot = WINDOWS && target === parse(target).root;
  const directories = [];
  const files = [];

  for (const entry of contents) {
    const { name } = entry;
    if (isWindowsRoot && ['system volume information', '$recycle.bin'].includes(name.toLowerCase())) continue;
    const entryPath = join(target, name);
    const type = entry.isSymbolicLink() ? await stat(entryPath).catch(() => null) : entry;
    const hidden = name.startsWith('.') ? { hidden: true } : {};
    if (type?.isDirectory()) {
      directories.push({ name, path: entryPath, kind: 'dir', ...hidden });
    } else if (mode === 'file' && type?.isFile()) {
      const extension = extname(name).slice(1).toLowerCase();
      if (allowed.size === 0 || allowed.has(extension)) {
        files.push({ name, path: entryPath, kind: 'file', ...hidden });
      }
    }
  }

  const byName = (left, right) => left.name.localeCompare(right.name);
  const entries = [...directories.sort(byName), ...files.sort(byName)];
  return {
    path: target,
    home,
    crumbs: breadcrumbs(target),
    entries: entries.slice(0, MAX_ENTRIES),
    truncated: entries.length > MAX_ENTRIES
  };
}

export async function browseMkdir({ parent, name } = {}) {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName || trimmedName === '.' || trimmedName === '..' || /[\\/<>:"|?*\p{Cc}]/u.test(name)
    || (WINDOWS && trimmedName.endsWith('.'))) {
    throw new Error('文件夹名称无效');
  }

  if (typeof parent !== 'string' || !parent.trim()) throw new Error('请选择有效的父文件夹');
  const directory = resolve(parent);
  const details = await stat(directory).catch((error) => {
    throw new Error('无法访问父文件夹「' + directory + '」（' + error.code + '）', { cause: error });
  });
  if (!details.isDirectory()) throw new Error('路径「' + directory + '」不是文件夹');

  const target = join(directory, trimmedName);
  try {
    await mkdir(target);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('路径「' + target + '」已存在', { cause: error });
    throw new Error('无法创建文件夹「' + target + '」（' + error.code + '）', { cause: error });
  }
  return { path: target };
}
