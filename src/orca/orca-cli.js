// Orca CLI 调用层：定位 orca 可执行文件，execFile 直调（不经 shell），把 --json 输出解析成结构化结果。
// 约定：这里的函数永不抛异常——非零退出码、超时、找不到程序、JSON 损坏一律折成 { ok: false, error }，
// 调用方据此降级（会话列表少一块 Orca 数据、模型目录只剩默认项……），而不是让宿主 RPC 整个失败。
//
// Windows 注意：orca.cmd 会被 cmd.exe 重新解析 %*，多行或含特殊字符的 prompt 会被截断甚至被执行
// （orca.cmd 自己的注释也这么写）；所以 ORCA_CLI_COMMAND 指向 .cmd/.bat 时优先换成同目录的原生 orca.exe。
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 单次调用 stdout 上限：`orca skills installed --json` / `agent read --limit 100` 可能远超默认的 1 MiB */
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * 定位 Orca CLI。
 * 1. ORCA_CLI_COMMAND（Orca 给自己的终端/worker 注入的绝对路径）
 * 2. win32：%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe，不存在则交给 PATH 找 orca.exe
 * 3. linux 且不在 Orca 终端里（无 ORCA_TERMINAL_HANDLE）：orca-ide（避开 GNOME 读屏器同名的 orca）
 * 4. 其它：orca
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [opts] 仅供测试注入；默认读 process.env / process.platform
 */
export function resolveOrcaCli({ env = process.env, platform = process.platform } = {}) {
  const custom = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim().replace(/^"(.*)"$/, '$1') : '';
  if (custom) {
    if (platform === 'win32' && /\.(cmd|bat)$/i.test(custom)) {
      const exe = join(dirname(custom), 'orca.exe');
      if (existsSync(exe)) return exe;
    }
    return custom;
  }
  if (platform === 'win32') {
    const exe = join(env.LOCALAPPDATA || '', 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
    // LOCALAPPDATA 为空时 join 出的是相对路径，不能拿当前目录去碰运气
    if (env.LOCALAPPDATA && existsSync(exe)) return exe;
    return 'orca.exe';
  }
  if (platform === 'linux' && !env.ORCA_TERMINAL_HANDLE) return 'orca-ide';
  return 'orca';
}

function describeSpawnError(err, command, timeoutMs) {
  if (!err) return null;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return 'aborted';
  if (err.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL')) return `Orca CLI 超时（${Math.round(timeoutMs / 1000)}s）`;
  if (err.code === 'ENOENT') return `未找到 Orca CLI（${command}）：请确认 Orca 已安装，或设置 ORCA_CLI_COMMAND`;
  if (err.code === 'EINVAL' && /\.(cmd|bat)$/i.test(command)) return `无法直接执行 ${command}：请把 ORCA_CLI_COMMAND 指向 orca.exe`;
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'Orca CLI 输出过大';
  const msg = String(err.message || err);
  return msg.split(/\r?\n/)[0].slice(0, 400);
}

/**
 * 执行一次 Orca CLI（execFile 直调，不经 shell：prompt 里的换行、引号、& | % 都原样到达）。
 * @param {string[]} args
 * @param {{ timeoutMs?: number, cwd?: string, signal?: AbortSignal, command?: string }} [opts]
 *   command 仅供测试/诊断覆盖可执行文件；signal 用于取消（取消即杀子进程）
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, error: string | null, code: number | null, timedOut: boolean, aborted: boolean }>}
 */
export function runOrca(args, { timeoutMs = 15000, cwd, signal, command } = {}) {
  const exe = command || resolveOrcaCli();
  const argv = (Array.isArray(args) ? args : []).map((a) => String(a));
  // cwd 不存在时 spawn 会报 ENOENT，被误读成"找不到 orca"；不存在就退回继承当前目录
  const workDir = typeof cwd === 'string' && cwd && existsSync(cwd) ? cwd : undefined;
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, stdout: '', stderr: '', error: 'aborted', code: null, timedOut: false, aborted: true });
      return;
    }
    try {
      execFile(
        exe,
        argv,
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, cwd: workDir, maxBuffer: MAX_BUFFER, signal },
        (err, stdout, stderr) => {
          const aborted = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
          const timedOut = Boolean(err && !aborted && err.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL'));
          resolve({
            ok: !err,
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
            error: describeSpawnError(err, exe, timeoutMs),
            code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
            timedOut,
            aborted
          });
        }
      );
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: '', error: describeSpawnError(e, exe, timeoutMs), code: null, timedOut: false, aborted: false });
    }
  });
}

/** 宽松 JSON：去 BOM；整体解析失败时取第一个 { 到最后一个 } 再试（CLI 偶尔在 JSON 前打警告行） */
export function parseJsonLoose(text) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // BOM
  s = s.trim();
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(s.slice(a, b + 1));
      } catch {
        /* fallthrough */
      }
    }
    return undefined;
  }
}

function errorText(e) {
  if (!e) return null;
  if (typeof e === 'string') return e;
  if (typeof e === 'object') {
    const msg = typeof e.message === 'string' ? e.message : null;
    const code = typeof e.code === 'string' ? e.code : null;
    if (msg && code && !msg.includes(code)) return `${code}: ${msg}`;
    return msg || code || null;
  }
  return String(e);
}

function firstLine(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return line ? line.slice(0, 400) : null;
}

/**
 * 执行 `orca ... --json` 并解析。永不抛异常。
 * 非零退出码时仍会解析 stdout（`orca agent wait` 的 timed_out 退出码是 2，但 JSON 照样有用）：
 * 返回值里 ok=false，但 data/result 照常给出，调用方可以自己看 result.status。
 * @param {string[]} args
 * @param {{ timeoutMs?: number, cwd?: string, signal?: AbortSignal, command?: string }} [opts]
 * @returns {Promise<{ ok: boolean, data: any, result: any, error: string | null, raw: string, code: number | null, errorCode: string | null, stderr: string, timedOut: boolean, aborted: boolean }>}
 */
export async function runOrcaJson(args, opts = {}) {
  const list = (Array.isArray(args) ? args : []).map((a) => String(a));
  if (!list.includes('--json')) list.push('--json');
  const r = await runOrca(list, opts);
  const raw = r.stdout;
  const data = parseJsonLoose(raw);
  const base = { raw, code: r.code, stderr: r.stderr, timedOut: r.timedOut, aborted: r.aborted };
  if (data === undefined) {
    return {
      ok: false,
      data: null,
      result: null,
      error: r.error || firstLine(r.stderr) || (raw.trim() ? `Orca CLI 输出不是 JSON：${raw.trim().slice(0, 160)}` : 'Orca CLI 无输出'),
      errorCode: null,
      ...base
    };
  }
  const isObj = data !== null && typeof data === 'object';
  const result = isObj && 'result' in data ? data.result : null;
  const cliOk = !(isObj && data.ok === false);
  const ok = r.ok && cliOk;
  const errorCode = isObj && data.error && typeof data.error === 'object' && typeof data.error.code === 'string' ? data.error.code : null;
  const error = ok ? null : errorText(isObj ? data.error : null) || r.error || firstLine(r.stderr) || `Orca CLI 失败（退出码 ${r.code ?? '?'}）`;
  return { ok, data, result, error, errorCode, ...base };
}
