// 终端：Texpile 的编译不是"编译 API"，而是往终端里敲一条命令行。
// 这里实现一个"看起来像 shell"的命令执行器：收到整行就 spawn 一次 shell 执行它，
// 把 stdout/stderr 当终端数据流回去。会话保持存活，所以连续编译没问题。
// 权衡：不支持交互式命令（我们不跑交互式命令），换来的是比 conpty 简单得多的实现。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildToolEnv, extraDirsOf } from './programs.js';

const EMIT_BUFFER_LIMIT = 200_000;
const KILL_GRACE_MS = 1000;

function stopTree(child) {
  const pid = child.pid;
  if (!pid) return; // spawn failed
  const fallback = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  };
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    try {
      const killer = spawn(join(sysRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore', windowsHide: true, timeout: 5000
      });
      killer.once('error', fallback);
      killer.once('exit', (code) => {
        if (code !== 0) fallback();
      });
    } catch {
      fallback();
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') fallback();
    return;
  }
  // shell 退出不代表进程组已空：仍有后代时保留强杀期限。
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* group already gone */
    }
  }, KILL_GRACE_MS);
  child.once('close', () => {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') clearTimeout(timer);
    }
  });
}

/**
 * 解析一个可用的 shell。宿主进程的 PATH 不一定含 System32
 * （实测 DSH 宿主里 `spawn('powershell.exe')` 直接 ENOENT），所以优先用绝对路径。
 * 返回的 name 必须是渲染端认识的：它据此决定 done-sentinel 的语法。
 */
function resolveShell() {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  if (process.platform === 'win32') {
    const candidates = [
      join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'PowerShell.exe')
    ];
    for (const c of candidates) {
      if (existsSync(c)) {
        return { exe: c, name: 'powershell', argv: (cmd) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd] };
      }
    }
    const comspec = process.env.ComSpec || process.env.COMSPEC;
    if (comspec && existsSync(comspec)) {
      return { exe: comspec, name: 'cmd', argv: (cmd) => ['/d', '/s', '/c', cmd] };
    }
  }
  return { exe: '/bin/sh', name: 'sh', argv: (cmd) => ['-c', cmd] };
}

export class Terminals {
  /**
   * @param emit (channel, payload) => void  单向下发（SSE）
   * @param binDir 我们自带的 typst/tinymist 目录
   * @param opts.getExtraDirs 可选：() => string[] 用户配置的工具目录，每执行一条命令前现问
   */
  constructor(emit, binDir, { getExtraDirs } = {}) {
    this.emit = emit;
    this.binDir = binDir;
    this.getExtraDirs = getExtraDirs;
    this.sessions = new Map();
    this.shell = resolveShell();
  }

  #env() {
    // 宿主自带的 PATH 可能极简（实测不含 System32），把系统目录补回去，
    // 否则 shell 内部的 cmd/powershell 内建之外的命令都找不到
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const sysDirs = process.platform === 'win32' ? [
      join(sysRoot, 'System32'),
      join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      join(sysRoot, 'System32', 'Wbem'),
      sysRoot
    ].filter((d) => existsSync(d)) : [];
    // PATH 每次都按当前的工具目录设置现拼：用户加了/删了目录，下一条命令立刻生效
    const env = buildToolEnv({ binDir: this.binDir, extraDirs: extraDirsOf(this.getExtraDirs), windowsDirs: sysDirs });
    delete env.NoDefaultCurrentDirectoryInExePath;
    return env;
  }

  available() {
    return { ok: true };
  }

  spawn({ id, cwd, cols, rows } = {}) {
    if (id == null) return { ok: false, error: 'Missing terminal id' };
    this.kill({ id });
    const dir = cwd && existsSync(cwd) ? cwd : homedir();
    const session = {
      id,
      cwd: dir,
      cols: Math.max(1, cols | 0) || 80,
      rows: Math.max(1, rows | 0) || 24,
      buf: '',
      child: null
    };
    this.sessions.set(id, session);
    // 给一句"提示符"，终端不会空着
    const label = process.platform === 'win32' ? dir.replace(/\//g, '\\') : dir;
    this.#write(id, `Typwriter shell (${this.shell.name}) · ${label}\r\n`);
    // shell 名字决定渲染端用哪种 done-sentinel 语法，必须和实际执行器一致
    return { ok: true, shell: this.shell.name };
  }

  #write(id, data) {
    if (!data) return;
    const capped = data.length > EMIT_BUFFER_LIMIT ? data.slice(0, EMIT_BUFFER_LIMIT) : data;
    this.emit('terminal:data', { id, data: capped });
  }

  /** 渲染端 write() 进来的原始按键 */
  input({ id, data } = {}) {
    const s = id != null ? this.sessions.get(id) : null;
    if (!s || data == null) return;

    // Ctrl+C：结束当前正在跑的命令
    if (data.includes('\u0003')) {
      this.interrupt({ id });
      s.buf = '';
      this.#write(id, '^C\r\n');
      return;
    }

    s.buf += data;
    // 回显（终端观感）
    const echo = data.replace(/\r/g, '\r\n');
    if (echo) this.#write(id, echo);

    let idx;
    while ((idx = s.buf.search(/[\r\n]/)) >= 0) {
      const line = s.buf.slice(0, idx);
      s.buf = s.buf.slice(idx + 1).replace(/^\n/, '');
      const cmd = line.trim();
      if (!cmd) continue;
      this.#runLine(s, cmd);
    }
  }

  #runLine(s, cmd) {
    if (s.child) {
      this.#write(s.id, '上一条命令还在运行，已忽略。\r\n');
      return;
    }
    const child = spawn(this.shell.exe, this.shell.argv(cmd), {
      cwd: s.cwd,
      env: this.#env(),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    s.child = child;
    const pump = (chunk) => this.#write(s.id, chunk.toString('utf8'));
    const cleanup = () => {
      child.stdout?.off('data', pump);
      child.stderr?.off('data', pump);
      if (s.child === child) {
        s.child = null;
        s.stop = null;
      }
    };
    s.stop = () => {
      cleanup();
      stopTree(child);
    };
    const fail = (e) => {
      if (s.child !== child) return;
      s.stop();
      this.#write(s.id, `\r\n[typwriter] shell 错误: ${e?.message || e}\r\n`);
    };
    child.stdout?.on('data', pump).on('error', fail);
    child.stderr?.on('data', pump).on('error', fail);
    child.on('error', fail);
    // 不发送 terminal:exit：会话是持久的，退出消息会让渲染端认为终端没了
    child.once('close', cleanup);
  }

  resize({ id, cols, rows } = {}) {
    const s = id != null ? this.sessions.get(id) : null;
    if (!s) return;
    s.cols = Math.max(1, cols | 0) || s.cols;
    s.rows = Math.max(1, rows | 0) || s.rows;
  }

  interrupt({ id } = {}) {
    const s = id != null ? this.sessions.get(id) : null;
    if (!s?.child) return false;
    s.stop();
    return true;
  }

  kill({ id } = {}) {
    const s = id != null ? this.sessions.get(id) : null;
    if (!s) return;
    s.stop?.();
    this.sessions.delete(id);
  }

  killAll() {
    for (const id of this.sessions.keys()) this.kill({ id });
  }
}
