import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export function toolEnv(binDir, windowsDirs = []) {
  const env = { ...process.env };
  env.PATH = [binDir, ...windowsDirs, env.PATH || env.Path].filter(Boolean).join(delimiter);
  delete env.Path;
  return env;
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
  const dirs = path.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = resolve(dir, name);
    if (isProgram(candidate)) return candidate;
  }
  return null;
}

export function findTinymist(binDir, managedOnly = false) {
  const name = process.platform === 'win32' ? 'tinymist.exe' : 'tinymist';
  const bundled = binDir && join(binDir, name);
  if (bundled && isProgram(bundled)) return { command: bundled, source: 'managed' };
  const command = !managedOnly && findOnPath(name);
  return command ? { command, source: 'path' } : null;
}
