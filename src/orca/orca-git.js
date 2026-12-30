// Sandboxed git engine behind the Source Control panel, the file-tree badges and History: the
// `git:*` RPC surface that src/browser/shim.js puts on window.texpileNative.
//
// The bundled SPA (app/assets) was built against Texpile's Electron git service
// (electron/src/git/*: gitService, gitHistory, gitBranches, gitCombine, gitRemote, gitFetch, gitTrust),
// so every function here takes the arguments the SPA sends, in the order it sends them, and answers
// with the shapes it reads: { ok, reason: 'no-git' | 'not-a-repo' | 'unsafe', failure, error, ... }.
// Where the SPA's order differs from a plain reading of the names it is the SPA that wins:
// gitRestore(root, hash, message), gitSync(root, message), gitCombine(root, message).
//
// Sandbox rules, applied to every call:
//   - git runs only through spawn('git', argv), never a shell, with windowsHide, a 32 MiB output
//     cap, GIT_TERMINAL_PROMPT=0 (nothing may wait on a terminal nobody can see), LC_ALL=C (failures
//     are classified by git's English words) and `-c core.quotepath=false`, so a Chinese or otherwise
//     non-ASCII paper path comes back exactly as it is on disk.
//   - the root and every file argument are realpath-confined to allowedRoots() with assertInsideRoots
//     (EACCES otherwise) and git's cwd is always the confined folder. Inherited GIT_DIR, GIT_WORK_TREE
//     and the like are dropped, so the environment cannot point git at another repository.
//   - refs, branch names, remote names and URLs are validated before they reach argv, and every path
//     goes after `--` as a :(literal) pathspec: neither `-n` nor `figure[1].typ` means anything special.
//   - a repository that starts above the open folder is used scoped to the folder, but the operations
//     that rewrite the whole working tree (switch, sync, combine) are refused there: they would change
//     files outside every allowed root.
//   - a repository's own config cannot make a mere status read start a program (core.fsmonitor is
//     forced off), nor make a fetch use the command-running ext:: transport.
//   - only a confinement violation throws (EACCES, as the fs:* handlers do); git failures resolve.
//   - a clone (gitClone) lands only in a folder inside an allowed root, from an address that passed
//     isRemoteUrl, behind `--`, and the folder must be new or empty: nothing is downloaded to be
//     refused. Its --progress output is read as it runs, so
//     the 32 MiB cap holds there too; cancelClone stops it and what it had downloaded goes.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertInsideRoots } from '../host/fsops.js';
import { runOrcaJson } from './orca-cli.js';

const MAX_BUFFER = 32 * 1024 * 1024;
const READ_TIMEOUT_MS = 2 * 60_000;
/** a commit, switch or merge runs the author's hooks and filters (Git LFS), and may wait on gpg */
const WRITE_TIMEOUT_MS = 10 * 60_000;
const NET_TIMEOUT_MS = 10 * 60_000;
/** the automatic check for new versions asks nobody anything, so it gives up sooner */
const QUIET_FETCH_TIMEOUT_MS = 3 * 60_000;
/** a clone of a large repository over a slow link takes its time; past this it is stopped, and
 *  what it had downloaded goes */
const CLONE_TIMEOUT_MS = 30 * 60_000;
/** how long an answer to "is this folder a repository" is reused: status polls often */
const REPO_RECHECK_MS = 3000;
const REPO_CACHE_LIMIT = 128;
/** Windows caps a command line at 32,767 characters */
const MAX_CLI_LENGTH = 30000;
/** a folder with at least this many new files is shown as one row */
export const FOLDER_ROW_AT = 200;
/** rows past this are left out of the status list, which then says how many there were */
export const MAX_ROWS = 2000;
const MAX_LOG = 2000;
const MAX_MESSAGE_BYTES = 16000;

/** `-c` settings every git here runs with; command-line config outranks the repository's own */
const BASE_CONFIG = [
  '-c',
  'core.quotepath=false',
  // a project's .git/config can name a program for every status to run; empty is "off" to old and new git
  '-c',
  'core.fsmonitor=',
  '-c',
  'color.ui=false',
  // an author's `true` puts gpg's words in the log output, where they would parse as versions
  '-c',
  'log.showSignature=false'
];
/** for commands that reach a remote: ext:: runs a command instead of fetching anything */
const NET_CONFIG = ['-c', 'protocol.ext.allow=never'];

/** inherited variables that would point git at another repository than the confined cwd */
const REDIRECTING_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX'
]);

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const fold = (s) => (CASE_INSENSITIVE ? String(s).toLowerCase() : String(s));

let gitMissing = false;
const repoCache = new Map();

// Refresh in insertion order so expired entries can be evicted from the front.
function rememberRepo(key, value) {
  repoCache.delete(key);
  repoCache.set(key, { at: Date.now(), value });
  if (repoCache.size > REPO_CACHE_LIMIT) repoCache.delete(repoCache.keys().next().value);
}

// ---- process ------------------------------------------------------------------------------------

/**
 * The environment of every git here: the user's own (so ~/.gitconfig, credential helpers and ssh
 * agents work) minus the repository-redirecting variables, plus the fixed sandbox settings.
 * GIT_OPTIONAL_LOCKS=0 keeps a status poll from taking .git/index.lock, which made a commit running at
 * the same moment fail. GIT_EDITOR=':' is git's own "no editor", so no hidden editor window can hang.
 */
function gitEnv(extra) {
  const inherited = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !REDIRECTING_ENV.has(key.toUpperCase())) inherited[key] = value;
  }
  return {
    ...inherited,
    ...(extra || {}),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    LANGUAGE: 'en',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_EDITOR: ':',
    GIT_MERGE_AUTOEDIT: 'no'
  };
}

const textOf = (r) => `${r.stdout || ''}\n${r.stderr || ''}`;

// A transport or hook can outlive git, even after closing its copy of the output pipes.
// Keep the operation (and any clone lock) alive through escalation in that case too.
async function stopGitTree(child) {
  if (!child.pid) return;
  const signal = (sig) => {
    if (process.platform !== 'win32') {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        // The process group may already be gone or unavailable.
      }
    }
    if (child.exitCode === null && child.signalCode === null) child.kill(sig);
  };
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 3000 }, resolve);
    }).catch(() => {});
  } else {
    signal('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  signal('SIGKILL');
  // A helper that escaped the group must not keep close waiting on inherited pipes.
  child.stdout.destroy();
  child.stderr.destroy();
}

/** One bounded git process. A clone also consumes progress lines and exposes a cancel handle. */
function runGit(args, { cwd, timeoutMs = READ_TIMEOUT_MS, env = null, net = false, onLine = null, onSpawn = null } = {}) {
  const argv = [...BASE_CONFIG, ...(net ? NET_CONFIG : []), ...args];
  return new Promise((done) => {
    const settle = (fields) =>
      done({ ok: false, code: null, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false, cancelled: false, error: null, timeoutMs, ...fields });
    let child;
    try {
      child = spawn('git', argv, { cwd, detached: process.platform !== 'win32', windowsHide: true, env: gitEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      // argv git cannot even be given (a NUL byte, say)
      return settle({ error: String(e?.message || e) });
    }
    let stopped = null;
    let stopping;
    let closed = false;
    child.stop = (reason) => {
      if (closed || stopped) return;
      stopped = reason;
      stopping = stopGitTree(child);
    };
    onSpawn?.(child);
    let out = '';
    let err = '';
    let bytes = 0;
    let pending = '';
    const take = (isOut) => (text) => {
      if (stopped) return;
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_BUFFER) return child.stop('maxbuffer');
      if (isOut) {
        out += text;
        return;
      }
      err += text;
      if (!onLine) return;
      // git redraws a progress line with a bare carriage return: each redraw is a line of its own
      pending += text;
      const lines = pending.split(/\r\n|\r|\n/);
      pending = lines.pop();
      for (const line of lines) onLine(line);
    };
    child.stdout.setEncoding('utf8').on('data', take(true));
    child.stderr.setEncoding('utf8').on('data', take(false));
    const timer = setTimeout(() => child.stop('timeout'), timeoutMs);
    let spawnError;
    child.on('error', (e) => {
      spawnError = e;
    });
    child.once('close', async (code) => {
      closed = true;
      clearTimeout(timer);
      await stopping;
      if (spawnError && !stopped) {
        return settle({
          // ENOENT is also what a cwd that vanished looks like; only a missing git counts
          missing: spawnError.code === 'ENOENT' && (!cwd || existsSync(cwd)),
          error: String(spawnError.message || spawnError).split(/\r?\n/)[0]
        });
      }
      if (pending && onLine) onLine(pending);
      settle({
        code: typeof code === 'number' ? code : null,
        stdout: out,
        stderr: err,
        // a stop of ours is reported as a signal, so read the reason rather than the exit code
        ok: code === 0 && !stopped,
        timedOut: stopped === 'timeout',
        tooLarge: stopped === 'maxbuffer',
        cancelled: stopped === 'cancelled',
        error: code === 0 || stopped ? null : (err.trim() || out.trim() || `git exited with code ${code}`).split(/\r?\n/)[0]
      });
    });
  });
}

function messageOf(r) {
  if (r.timedOut) return `git did not finish within ${Math.max(1, Math.round(r.timeoutMs / 60000))} min and was stopped`;
  if (r.tooLarge) return 'git printed more than 32 MiB';
  const text = (r.stderr || '').trim() || (r.stdout || '').trim() || r.error || `git exited with code ${r.code ?? '?'}`;
  return text.slice(0, 4000);
}

// another git holds the lock: a terminal, Orca's own source control, another editor
const LOCKED_RE = /index\.lock|unable to create '[^']*\.lock'|cannot lock ref/i;
// "cannot lock ref 'refs/heads/draft/v2': 'refs/heads/draft' exists": a name clash no wait fixes
const NAME_CLASH_RE = /exists; cannot create|cannot lock ref '[^']*': '[^']*' exists/i;

/** again while the repository is locked, as VS Code does: up to ten more tries, about 19 s in all */
async function retryLocked(attempt) {
  for (let n = 1; ; n++) {
    const r = await attempt();
    const text = textOf(r);
    if (r.ok || n > 10 || !LOCKED_RE.test(text) || NAME_CLASH_RE.test(text)) return r;
    await new Promise((wake) => setTimeout(wake, n * n * 50));
  }
}

const OK_RUN = { ok: true, code: 0, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false, error: null };

/** file lists cut to fit one command line, counting the quotes and space around each */
export function* splitInChunks(items, max = MAX_CLI_LENGTH) {
  let chunk = [];
  let length = 0;
  for (const item of items) {
    const cost = item.length + 3;
    if (length + cost > max && chunk.length) {
      yield chunk;
      chunk = [];
      length = 0;
    }
    chunk.push(item);
    length += cost;
  }
  if (chunk.length) yield chunk;
}

async function runInChunks(items, run) {
  let last = OK_RUN;
  for (const chunk of splitInChunks(items)) {
    last = await run(chunk);
    if (!last.ok) return last;
  }
  return last;
}

/** for a command that cannot be split (a commit): past the limit the list goes in a file (git 2.25+) */
async function withPathspecs(specs, run) {
  const parts = [...splitInChunks(specs)];
  if (parts.length <= 1) return run(['--', ...(parts[0] ?? [])]);
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-pathspec-'));
  try {
    const file = join(dir, 'paths');
    await writeFile(file, specs.join('\0'));
    return await run([`--pathspec-from-file=${file}`, '--pathspec-file-nul']);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- validation -----------------------------------------------------------------------------------

/** A revision from the window: HEAD or a commit hash, perhaps one parent step back. Anything else is
 *  refused before it reaches git, above all something starting with '-' (`--output=<path>`). */
export function isShowableRef(ref) {
  return typeof ref === 'string' && /^(HEAD|[0-9a-f]{4,64})(\^[0-9]?|~[0-9]{1,4})?$/i.test(ref);
}

const isCommitHash = (ref) => typeof ref === 'string' && /^[0-9a-f]{4,64}$/i.test(ref);

/** git's ref-name rules (check-ref-format --branch), plus: never an option, never a space */
export function isBranchName(name) {
  if (typeof name !== 'string' || !name || name.length > 255) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name === '@' || name === 'HEAD') return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  return name.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** A remote's name ends up in refs and config keys; these are the ones worth typing. */
export function isRemoteName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.endsWith('.lock') && !name.includes('..');
}

/** An address is a positional argument: one starting with '-' would be read as an option, and the
 *  ext:: and fd:: transports run commands rather than fetch anything. */
export function isRemoteUrl(url) {
  if (typeof url !== 'string') return false;
  const u = url.trim();
  // eslint-disable-next-line no-control-regex
  return !!u && u.length <= 2048 && !u.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(u) && !/^(ext|fd)::/i.test(u);
}

/** a message git takes as one argument: present, without NUL, short enough for a command line */
function badMessage(message, { required = true } = {}) {
  if (typeof message !== 'string' || !message.trim()) return required ? 'A commit message is required' : null;
  if (message.includes('\0')) return 'The message contains a NUL character';
  if (Buffer.byteLength(message, 'utf8') > MAX_MESSAGE_BYTES) return 'The message is too long';
  return null;
}

/** `-m` and the message for a merge, or nothing for git's own */
function mergeMessage(message) {
  const text = typeof message === 'string' ? message.trim() : '';
  return text ? ['-m', text] : [];
}

// eslint-disable-next-line no-control-regex
const IDENT_BAD = /[\x00-\x1f\x7f<>]/;

// ---- parsing --------------------------------------------------------------------------------------

const statusCode = (c) => (!c || c === '.' ? ' ' : c);

function nthSpace(s, n) {
  let at = -1;
  for (let k = 0; k < n; k++) {
    at = s.indexOf(' ', at + 1);
    if (at < 0) return -1;
  }
  return at;
}

/**
 * `git status --porcelain=v2 --branch -z`, into porcelain v1's vocabulary, which is what the SPA
 * reads: x/y are ' ' for unchanged, '?' for untracked. Paths are repo-relative, as git prints them.
 */
export function parseStatusV2(raw) {
  const out = { branch: null, detached: false, head: '', upstream: null, ab: null, files: [] };
  const records = String(raw ?? '').split('\0');
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith('# ')) {
      const space = rec.indexOf(' ', 2);
      const key = space < 0 ? rec.slice(2) : rec.slice(2, space);
      const value = space < 0 ? '' : rec.slice(space + 1);
      if (key === 'branch.oid') out.head = value === '(initial)' ? '' : value;
      else if (key === 'branch.head') {
        out.detached = value === '(detached)';
        out.branch = out.detached ? null : value;
      } else if (key === 'branch.upstream') out.upstream = value || null;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) out.ab = [Number(m[1]), Number(m[2])];
      }
      continue;
    }
    const kind = rec[0];
    if (kind === '1' || kind === '2' || kind === 'u') {
      // ordinary, renamed/copied and unmerged records carry 8, 9 and 10 fields before the path
      const at = nthSpace(rec, kind === '1' ? 8 : kind === '2' ? 9 : 10);
      if (at < 0) continue;
      const file = { path: rec.slice(at + 1), x: statusCode(rec[2]), y: statusCode(rec[3]) };
      // a rename names the path it came from in the record after it
      if (kind === '2') file.from = records[++i] ?? '';
      out.files.push(file);
    } else if (kind === '?') {
      out.files.push({ path: rec.slice(2), x: '?', y: '?' });
    }
  }
  return out;
}

/** git's unmerged codes: a U on either side, or both sides adding or deleting the same path */
export function isUnmerged(x, y) {
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
}

// the only bytes git will not emit inside a subject or an author name
const LOG_FORMAT = '%x00%H%x1f%h%x1f%an%x1f%aI%x1f%P%x1f%s%x1e%b';

export function parseGitLog(raw) {
  const entries = [];
  for (const chunk of String(raw ?? '').split('\x00')) {
    if (!chunk.trim()) continue;
    const [hash, short, author, date, parents, ...rest] = chunk.trim().split('\x1f');
    // the message last, so a separator in it cannot shift the fields before it
    const [subject, ...bodyParts] = rest.join('\x1f').split('\x1e');
    if (!hash) continue;
    const body = bodyParts.join('\x1e').trim();
    entries.push({
      hash,
      short: short ?? '',
      author: author ?? '',
      date: date ?? '',
      parentCount: (parents ?? '').trim() ? (parents ?? '').trim().split(/\s+/).length : 0,
      subject: (subject ?? '').trim(),
      ...(body ? { body } : {})
    });
  }
  return entries;
}

/** `--name-status -z`: a letter, then one path, or two (old, new) for a rename or a copy */
export function parseNameStatus(raw) {
  const out = [];
  const parts = String(raw ?? '').split('\0');
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++].trim();
    if (!code) continue;
    const letter = code[0].toUpperCase();
    const two = letter === 'R' || letter === 'C';
    const from = two ? parts[i++] : undefined;
    const path = parts[i++];
    if (!path) continue;
    if (letter === 'D') out.push({ path, status: 'D' });
    else if (letter === 'R') out.push({ path, status: 'R', from });
    else if (letter === 'A' || letter === 'C') out.push({ path, status: 'A' });
    else out.push({ path, status: 'M' });
  }
  return out;
}

/** for-each-ref lines of short name, a second field (upstream or symref) and a date */
export function parseRefs(raw) {
  const refs = [];
  for (const line of String(raw ?? '').split('\n')) {
    const [name, second, date] = line.replace(/\r$/, '').split('\x1f');
    if (name) refs.push({ name, upstream: second || null, date: date ?? '' });
  }
  return refs;
}

/**
 * `git log -z --format=%x01%H --name-only`, for one file followed across renames: each version's
 * hash and the name the file had in it, repo-relative (-z, so a name outside ASCII comes through as
 * it is, not as git's quoted octal). A version that lists no name (a merge) is left out.
 */
export function parseFileNames(raw) {
  const out = new Map();
  let hash = '';
  for (const token of String(raw ?? '').split('\0')) {
    if (token.startsWith('\x01')) hash = token.slice(1).trim();
    else if (hash && token.replace(/^\n/, '') && !out.has(hash)) out.set(hash, token.replace(/^\n/, ''));
  }
  return out;
}

/** an http(s) address without its user part, where a token can sit (https://<token>@host) */
export function withoutSignIn(url) {
  return String(url ?? '').replace(/^(https?:\/\/)[^/]*@/i, '$1');
}

/** `git remote -v`: each remote once, with the address it pushes to, signed-in parts removed */
export function parseRemotes(raw) {
  const byName = new Map();
  for (const line of String(raw ?? '').split('\n')) {
    const m = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line.replace(/\r$/, ''));
    if (!m) continue;
    const entry = byName.get(m[1]) ?? { name: m[1], fetch: '', push: '' };
    if (!entry[m[3]]) entry[m[3]] = m[2];
    byName.set(m[1], entry);
  }
  return [...byName.values()].map((r) => ({ name: r.name, url: withoutSignIn(r.push || r.fetch) }));
}

/** the safe.directory value git suggests for a repository it refuses, or the one it names */
export function unsafeRepoFrom(message) {
  if (!/dubious ownership/i.test(String(message ?? ''))) return null;
  const suggested = /safe\.directory\s+(.+?)\s*$/m.exec(message)?.[1];
  const named = /repository at '([^']+)'/.exec(message)?.[1];
  const path = (suggested ?? named ?? '').replace(/^'(.*)'$/, '$1').trim();
  return path || null;
}

export const OVERWRITE_RE = /would be overwritten by (merge|checkout)/i;

/** the files git lists, tab-indented, under "...would be overwritten by merge/checkout:" */
export function parseBlockingFiles(message) {
  const out = [];
  let listing = false;
  for (const line of String(message ?? '').split('\n')) {
    if (OVERWRITE_RE.test(line)) {
      listing = true;
      continue;
    }
    if (!listing) continue;
    if (/^\s+\S/.test(line)) out.push(line.trim());
    else if (line.trim()) listing = false;
  }
  return out;
}

// checked in this order: a 403 says both "unable to access" and a permissions phrase, and it is about
// permission, not the network
const SECRET_RE = /GH009|push cannot contain secrets|secret scanning/i;
const PROTECTED_RE = /GH006|GH013|protected branch|repository rule violations/i;
const FORBIDDEN_RE = /permission to \S+ denied|returned error: 403/i;
const AUTH_RE =
  /authentication failed|could not read (username|password)|invalid username or password|permission denied|permission to .* denied|terminal prompts disabled|returned error: 40[13]|access denied|no such identity|host key verification failed/i;
const REJECTED_RE = /non-fast-forward|fetch first|updates were rejected|\[rejected\]|behind its remote/i;
const NETWORK_RE =
  /could not resolve host|connection (timed out|refused|reset)|network is unreachable|failed to connect|operation timed out|unable to access|proxy|did not finish within/i;

/** Why an upload or a fetch did not happen; the panel turns each into its own sentence. */
export function classifyPushError(message) {
  const text = String(message ?? '');
  if (SECRET_RE.test(text)) return 'secret';
  if (PROTECTED_RE.test(text)) return 'protected';
  if (FORBIDDEN_RE.test(text)) return 'forbidden';
  if (AUTH_RE.test(text)) return 'auth';
  if (REJECTED_RE.test(text)) return 'rejected';
  if (NETWORK_RE.test(text)) return 'network';
  return 'other';
}

// A private repository asked for with the wrong account reads as missing on GitHub and GitLab, so
// the message says to check both; checked after sign-in failures, which say so outright.
const NOT_FOUND_RE = /repository not found|does not appear to be a git repository|returned error: 404|not found|does not exist/i;
const CHECKOUT_FAILED_RE = /clone succeeded, but checkout failed/i;

/**
 * Why a clone did not happen. 'exists': the folder is already there and has something in it.
 * 'not-found': nothing answers at that address, or not for this account. 'invalid': the address,
 * folder or name cannot be used. The rest are classifyPushError's words for a remote that answered.
 */
export function classifyCloneError(message) {
  const push = classifyPushError(message);
  if (push === 'auth') return 'auth';
  // a repository this account may not read looks, from outside, like one that is not there
  if (push === 'forbidden') return 'not-found';
  if (NOT_FOUND_RE.test(String(message ?? ''))) return 'not-found';
  return push === 'network' ? 'network' : 'other';
}

/** the folder a clone lands in: a name, not a path. No separators, nothing Windows refuses, not . or .. */
export function isFolderName(name) {
  if (typeof name !== 'string') return false;
  // eslint-disable-next-line no-control-regex
  const refused = [...name].some((c) => c.charCodeAt(0) < 32 || c === '\x7f' || '/\\:*?"<>|'.includes(c));
  return !!name && name === name.trim() && !refused && name !== '.' && name !== '..';
}

/**
 * One line of `git clone --progress`, into the stage it names and how far along it is:
 * "Receiving objects:  45% (90/200), 1.20 MiB | 3.40 MiB/s", "remote: Compressing objects:  50% (1/2)",
 * "Checking out files: 100% (5/5), done.". Anything without a percentage ("Cloning into 'x'...",
 * "remote: Enumerating objects: 5, done.") is null: it says nothing about how far along things are.
 */
export function parseCloneProgress(line) {
  const m = /^(?:remote:\s*)?([A-Za-z][A-Za-z ]*?):\s+(\d{1,3})%\s+\(/.exec(String(line ?? ''));
  if (!m) return null;
  return { stage: m[1].trim(), percent: Math.max(0, Math.min(100, Number(m[2]))) };
}

const MARKER = /^<{7}\s|^={7}$|^>{7}\s|^\|{7}(\s|$)/;
const DIVIDER = /^={7}$/;

function headingsIn(text) {
  const lines = text.split(/\r\n|\r|\n/);
  return lines.flatMap((line, i) => (i > 0 && DIVIDER.test(line) && lines[i - 1].trim() ? [lines[i - 1]] : []));
}

/** Whether a file still holds a place a merge marked. `sides`: the file as each side has it; a lone
 *  ======= under a line one of them also has it under is a Markdown heading's underline. */
export function hasConflictMarkers(text, sides = []) {
  const s = String(text ?? '');
  if (!s.includes('<<<<<<<') && !s.includes('=======') && !s.includes('>>>>>>>') && !s.includes('|||||||')) return false;
  const headings = new Set(sides.flatMap(headingsIn));
  const lines = s.split(/\r\n|\r|\n/);
  return lines.some((line, i) => MARKER.test(line) && !(DIVIDER.test(line) && i > 0 && headings.has(lines[i - 1])));
}

/** Replace the files inside each big untracked folder with one row for the folder. */
export function collapseUntracked(entries, folders, min = FOLDER_ROW_AT) {
  if (!folders.length) return entries;
  const byPrefix = new Map();
  for (const f of folders) {
    const prefix = f.endsWith(sep) || f.endsWith('/') ? f : f + sep;
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, { prefix, order: byPrefix.size, count: 0 });
  }
  // Count only prefixes at path boundaries. For overlapping folders the first
  // qualifying one in the caller's list still wins, regardless of nesting depth.
  let hasBig = false;
  const matches = entries.map((e) => {
    if (e.x !== '?') return [];
    const parents = [];
    for (let i = 0; i < e.path.length; i++) {
      if (e.path[i] !== sep && e.path[i] !== '/') continue;
      const folder = byPrefix.get(e.path.slice(0, i + 1));
      if (!folder) continue;
      if (++folder.count >= min) hasBig = true;
      parents.push(folder);
    }
    return parents;
  });
  if (!hasBig) return entries;
  const out = [];
  const placed = new Set();
  for (const [i, e] of entries.entries()) {
    let folder;
    for (const match of matches[i]) {
      if (match.count >= min && (!folder || match.order < folder.order)) folder = match;
    }
    if (!folder) {
      out.push(e);
      continue;
    }
    if (placed.has(folder.prefix)) continue;
    placed.add(folder.prefix);
    out.push({ path: folder.prefix.slice(0, -1), x: '?', y: '?', files: folder.count });
  }
  return out;
}

/** The list cut at MAX_ROWS; rows `keep` picks (a merge's conflicts) always stay. */
export function capRows(rows, keep = () => false, max = MAX_ROWS) {
  if (rows.length <= max) return { rows };
  let room = max - rows.filter(keep).length;
  const kept = rows.filter((r) => {
    if (keep(r)) return true;
    room -= 1;
    return room >= 0;
  });
  return { rows: kept, truncated: rows.length };
}

/** what git leaves behind while an operation waits for someone to finish it */
function operationIn(gitDir) {
  if (!gitDir) return null;
  if (existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) return 'rebase';
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) return 'merge';
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  if (existsSync(join(gitDir, 'REVERT_HEAD'))) return 'revert';
  return null;
}

/** git's own binary test: a NUL byte in the first 8000 */
async function looksBinary(abs) {
  let file;
  try {
    file = await open(abs, 'r');
    const head = Buffer.alloc(8000);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    await file?.close().catch(() => {});
  }
}

/** A file both sides changed that is settled by keeping one whole side, and why. */
async function wholeFileChoice(x, y, abs) {
  if (x === 'U' && y === 'D') return existsSync(abs) ? 'deleted-by-them' : null;
  if (x === 'D' && y === 'U') return existsSync(abs) ? 'deleted-by-us' : null;
  if ((x === 'U' && y === 'U') || (x === 'A' && y === 'A')) return (await looksBinary(abs)) ? 'binary' : null;
  return null;
}

function isOutside(rel) {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

/** a repo-relative path as a pathspec naming that path and nothing else, whatever the cwd */
const topSpec = (rel) => `:(top,literal)${rel}`;

/**
 * Where a confined folder sits in its repository. `prefix` is git's --show-prefix ('' or
 * 'papers/thesis/'); paths git prints are repo-relative, paths the window holds are absolute under
 * `folder`. Walking up from the realpath'd folder lands on the physical top level.
 */
function repoView(folder, prefix, gitDir) {
  const depth = prefix.split('/').filter(Boolean).length;
  const top = depth ? resolve(folder, ...Array(depth).fill('..')) : folder;
  const foldedPrefix = fold(prefix);
  const holds = (rel) => typeof rel === 'string' && rel.length > prefix.length && fold(rel.slice(0, prefix.length)) === foldedPrefix;
  return {
    folder,
    prefix,
    top,
    gitDir,
    holds,
    /** a repo-relative path as an absolute one under the folder; null when outside it */
    fromGit: (rel) => (holds(rel) ? join(folder, rel.slice(prefix.length)) : null),
    /** the same anywhere in the repository, for paths git names outside the folder */
    anywhere: (rel) => (holds(rel) ? join(folder, rel.slice(prefix.length)) : join(top, rel)),
    /** a confined absolute path inside the folder as a repo-relative git path; null when outside */
    toGit: (abs) => {
      const rel = relative(folder, abs);
      if (!rel || isOutside(rel)) return null;
      return prefix + rel.split(sep).join('/');
    }
  };
}

const samePath = (a, b) => fold(resolve(a)) === fold(resolve(b));

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
};

const eaccesError = (what) => Object.assign(new Error(`EACCES: ${what}`), { code: 'EACCES' });
const NOT_FOLDER = Object.freeze({ ok: false, error: 'Not a folder' });

/** "Check again" after installing git: forget that it was missing, and every repository answer. */
export function gitRecheck() {
  gitMissing = false;
  repoCache.clear();
  return { ok: true };
}

// ---- the engine ---------------------------------------------------------------------------------

/** RPC channel -> engine method; the shim exposes each as window.texpileNative[method]. */
export const GIT_CHANNELS = Object.freeze({
  'git:status': 'gitStatus',
  'git:show': 'gitShow',
  'git:showAt': 'gitShowAt',
  'git:fileAt': 'gitFileAt',
  'git:log': 'gitLog',
  'git:fileLog': 'gitFileLog',
  'git:changesIn': 'gitChangesIn',
  'git:changesSince': 'gitChangesSince',
  'git:init': 'gitInit',
  'git:stage': 'gitStage',
  'git:unstage': 'gitUnstage',
  'git:discard': 'gitDiscard',
  'git:commit': 'gitCommit',
  'git:restore': 'gitRestore',
  'git:restoreInTheWay': 'gitRestoreInTheWay',
  'git:identity': 'gitIdentity',
  'git:setIdentity': 'gitSetIdentity',
  'git:branches': 'gitBranches',
  'git:switch': 'gitSwitch',
  'git:remotes': 'gitRemotes',
  'git:addRemote': 'gitAddRemote',
  'git:fetch': 'gitFetch',
  'git:fetchQuiet': 'gitFetchQuiet',
  'git:push': 'gitPush',
  'git:sync': 'gitSync',
  'git:publish': 'gitPublish',
  'git:clone': 'gitClone',
  'git:cancelClone': 'gitCancelClone',
  'git:trustRepo': 'gitTrustRepo',
  'git:combine': 'gitCombine',
  'git:finishCombine': 'gitFinishCombine',
  'git:cancelCombine': 'gitCancelCombine',
  'git:keepSide': 'gitKeepSide',
  'git:recheck': 'gitRecheck'
});

/**
 * @param {{ allowedRoots: (() => string[]) | string[], env?: Record<string, string> | null }} opts
 *   `env` is merged into every git's environment (tests isolate ~/.gitconfig with it).
 */
export function createOrcaGit({ allowedRoots, env = null } = {}) {
  const rootsNow = () => {
    const value = typeof allowedRoots === 'function' ? allowedRoots() : allowedRoots;
    return Array.isArray(value) ? value : [];
  };

  const git = async (args, opts = {}) => {
    const r = await runGit(args, { ...opts, env });
    if (r.missing) gitMissing = true;
    return r;
  };

  // ---- confinement ----

  const confine = (p) => {
    if (typeof p !== 'string' || !p.trim()) return Promise.reject(eaccesError('path outside allowed workspace roots'));
    return assertInsideRoots(p, rootsNow());
  };

  const confineDir = async (p) => {
    const safe = await confine(p);
    const st = await stat(safe).catch(() => null);
    return st?.isDirectory() ? safe : null;
  };

  const confineAll = (paths) => Promise.all((Array.isArray(paths) ? paths : []).map((p) => confine(p)));

  const isInsideRoots = async (p) => {
    try {
      await assertInsideRoots(p, rootsNow());
      return true;
    } catch {
      return false;
    }
  };

  /** the deepest existing folder above a confined path, itself still inside an allowed root */
  const fileDir = async (abs) => {
    let dir = dirname(abs);
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    return (await isInsideRoots(dir)) ? dir : null;
  };

  // ---- repository ----

  const noGit = (extra = {}) => ({ ok: false, reason: 'no-git', ...extra });

  const reasonOf = (rr, extra = {}) => ({ ok: false, reason: rr.reason, ...(rr.unsafe ? { unsafe: rr.unsafe } : {}), ...extra });

  const gitFailure = (r, extra = {}) => {
    if (r.missing) return noGit(extra);
    const unsafe = unsafeRepoFrom(textOf(r));
    if (unsafe) return { ok: false, reason: 'unsafe', unsafe, ...extra };
    return { ok: false, error: messageOf(r), ...extra };
  };

  const openRepo = async (folder) => {
    if (gitMissing) return { reason: 'no-git' };
    const key = fold(folder);
    const cutoff = Date.now() - REPO_RECHECK_MS;
    for (const [cached, entry] of repoCache) {
      if (entry.at > cutoff) break;
      repoCache.delete(cached);
    }
    const hit = repoCache.get(key);
    if (hit) return hit.value;
    const r = await git(['rev-parse', '--is-inside-work-tree', '--git-dir', '--show-prefix'], { cwd: folder });
    if (r.missing) return { reason: 'no-git' };
    if (!r.ok) {
      // a folder another account owns: git says which, and gitTrustRepo can list it as safe
      const unsafe = unsafeRepoFrom(textOf(r));
      if (unsafe) return { reason: 'unsafe', unsafe };
      const value = { reason: 'not-a-repo' };
      // only the definite answer is reused; a permissions error or a corrupt repo may be transient
      if (/not a git repository/i.test(textOf(r))) rememberRepo(key, value);
      return value;
    }
    const [inside, gitDirLine = '', prefix = ''] = r.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
    // inside .git itself, or a bare repository: there is no working tree to show
    const value = inside === 'true' && gitDirLine ? { repo: repoView(folder, prefix, resolve(folder, gitDirLine)) } : { reason: 'not-a-repo' };
    rememberRepo(key, value);
    return value;
  };

  /** confined folder + repository, or the result to hand back as it is */
  const folderRepo = async (root, extra = {}) => {
    const folder = await confineDir(root);
    if (!folder) return { done: { ...NOT_FOLDER, ...extra } };
    const rr = await openRepo(folder);
    if (!rr.repo) return { done: reasonOf(rr, extra) };
    return { folder, repo: rr.repo };
  };

  /** the operations that rewrite the whole working tree need the whole repository to be allowed */
  const outsideRepo = (repo) => ({
    ok: false,
    error: `This folder is part of a larger repository that starts at ${repo.top}, outside the open folder; switch branches, sync and combine it from Orca's Source Control instead.`
  });

  /** absolute, confined paths as repo-relative :(top,literal) pathspecs; every one inside the folder */
  const specsFor = (repo, absList) => {
    const specs = [];
    for (const abs of absList) {
      const rel = repo.toGit(abs);
      if (!rel) return { error: `Not a file in this folder: ${abs}` };
      specs.push(topSpec(rel));
    }
    return { specs };
  };

  const headOf = async (folder) => {
    const r = await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: folder });
    if (r.ok) return { head: r.stdout.trim(), known: true };
    // -q: an unborn HEAD exits 1 and prints nothing
    return { head: '', known: r.code === 1 && !r.stderr.trim() };
  };

  const statusOf = async (folder, args = []) => {
    const r = await git(['status', '--porcelain=v2', '-z', ...args], { cwd: folder });
    return r.ok ? { ok: true, ...parseStatusV2(r.stdout) } : { ok: false, run: r };
  };

  const mergeInProgress = async (folder) => {
    const r = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: folder });
    return r.ok && r.stdout.trim() !== '';
  };

  const upstreamExists = async (folder) => {
    const r = await git(['rev-parse', '--verify', '-q', '@{u}'], { cwd: folder });
    return r.ok && r.stdout.trim() !== '';
  };

  const aheadBehind = async (folder) => {
    const r = await git(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { cwd: folder });
    const [a, b] = r.ok ? r.stdout.trim().split(/\s+/) : [];
    return [Number(a) || 0, Number(b) || 0];
  };

  const currentBranch = async (folder) => {
    const r = await git(['symbolic-ref', '-q', 'HEAD'], { cwd: folder });
    return { branch: r.ok ? r.stdout.trim().replace(/^refs\/heads\//, '') || null : null, run: r };
  };

  /** the remote and the branch on it this branch tracks, read from config: splitting 'origin/x/y'
   *  cannot tell a remote called 'origin/x' from a branch called 'x/y' */
  const upstreamOf = async (folder, branch) => {
    const [remote, merge] = await Promise.all(
      ['remote', 'merge'].map((k) => git(['config', '--get', `branch.${branch}.${k}`], { cwd: folder }))
    );
    const remoteName = remote.ok ? remote.stdout.trim() : '';
    const mergeRef = merge.ok ? merge.stdout.trim() : '';
    if (!remoteName || !mergeRef) return null;
    return { remote: remoteName, ref: mergeRef.replace(/^refs\/heads\//, '') };
  };

  const remoteNames = async (folder) => {
    const r = await git(['remote'], { cwd: folder });
    return r.ok ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  };

  /** whether a file both sides changed still holds a marked place (stages 2 and 3 are the sides) */
  const stillMarked = async (folder, rel, abs) => {
    let text;
    try {
      text = await readFile(abs, 'utf8');
    } catch {
      return false;
    }
    if (!hasConflictMarkers(text)) return false;
    const sides = await Promise.all(
      [':2:', ':3:'].map(async (stage) => {
        const r = await git(['cat-file', 'blob', `${stage}${rel}`], { cwd: folder });
        return r.ok ? r.stdout : '';
      })
    );
    return hasConflictMarkers(text, sides);
  };

  /** big folders of new files as one row each; asked of git only when there are enough new files */
  const withFolderRows = async (folder, repo, entries, repos) => {
    if (entries.filter((e) => e.x === '?').length < FOLDER_ROW_AT) return entries;
    const listed = await git(['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '--full-name', '-z', '--', '.'], {
      cwd: folder
    });
    if (!listed.ok) return entries;
    const folders = listed.stdout
      .split('\0')
      .filter((p) => p.endsWith('/'))
      .map((p) => repo.fromGit(p.slice(0, -1)))
      .filter(Boolean);
    const rows = collapseUntracked(entries, folders);
    if (!rows.some((row) => row.files)) return rows;
    // a folder git calls wholly new may also hold ignored files or a repository of its own: never
    // offered for deleting as a whole
    const ig = await git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--full-name', '-z', '--', '.'], { cwd: folder });
    const ignored = ig.ok
      ? ig.stdout
          .split('\0')
          .filter(Boolean)
          .map((p) => repo.fromGit(p.replace(/\/$/, '')))
          .filter(Boolean)
      : [];
    const kept = [...ignored, ...repos];
    return rows.map((row) => (row.files && kept.some((p) => p.startsWith(row.path + sep)) ? { ...row, ignoredInside: true } : row));
  };

  // the file did not exist at that revision (or there is no revision yet): an empty baseline
  const NO_BASELINE_RE = /exists on disk, but not in|does not exist in|unknown revision|bad revision|invalid object name|not a valid object name|ambiguous argument/i;

  const showBlob = async (repo, ref, rel) => {
    const r = await git(['cat-file', 'blob', `${ref}:${rel}`], { cwd: repo.folder });
    if (r.ok) return { ok: true, hasHead: true, content: r.stdout };
    if (r.missing) return noGit({ hasHead: false });
    const msg = messageOf(r);
    if (NO_BASELINE_RE.test(msg)) return { ok: true, hasHead: false, content: '' };
    return { ok: false, hasHead: false, error: msg };
  };

  const showFile = async (filePath, ref) => {
    const abs = await confine(filePath);
    if (!isShowableRef(ref)) return { ok: false, hasHead: false, error: 'Invalid revision' };
    const dir = await fileDir(abs);
    if (!dir) return { ok: false, hasHead: false, error: 'Not a file in an open folder' };
    const rr = await openRepo(dir);
    if (!rr.repo) return reasonOf(rr, { hasHead: false });
    const rel = rr.repo.toGit(abs);
    if (!rel) return { ok: false, hasHead: false, error: 'Not a file in this repository' };
    return showBlob(rr.repo, ref, rel);
  };

  /** git's repo-relative changes as absolute paths, keeping only those inside the folder */
  const insideFolder = (repo, changes) =>
    changes
      .filter((c) => repo.holds(c.path))
      .map((c) => {
        const path = repo.fromGit(c.path);
        if (c.status !== 'R') return { path, status: c.status };
        const from = repo.fromGit(c.from);
        // renamed in from outside the folder: here it is simply a new file
        return from ? { path, status: 'R', from } : { path, status: 'A' };
      });

  /**
   * What a folder of a larger repository commits: what is staged in the folder and nothing else. A
   * file staged outside it in a terminal is in no row of the panel; `--only` leaves it staged.
   */
  const onlyInFolder = async (folder, repo) => {
    if (!repo.prefix) return {};
    const r = await git(['diff', '--cached', '--name-only', '--no-renames', '-z'], { cwd: folder });
    if (!r.ok) {
      const { head } = await headOf(folder);
      return head ? { error: messageOf(r) } : {};
    }
    const staged = r.stdout.split('\0').filter(Boolean);
    const inside = staged.filter((p) => repo.holds(p));
    if (inside.length === staged.length) return {};
    if (!inside.length) return { error: 'nothing to commit in this folder' };
    return { specs: inside.map(topSpec) };
  };

  /** `git commit`, failing when HEAD did not move: "nothing to commit" and a silent hook both exit
   *  with their reason on stdout */
  const commitOrFail = async (folder, args) => {
    const before = await headOf(folder);
    const r = await retryLocked(() => git(['commit', ...args], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    if (r.missing) return noGit();
    const after = await headOf(folder);
    if (after.head && after.head !== before.head) return { ok: true };
    return { ok: false, error: messageOf(r) || 'git did not commit' };
  };

  const commitFolder = async (folder, repo, args) => {
    const only = await onlyInFolder(folder, repo);
    if (only.error) return { ok: false, error: only.error };
    if (!only.specs) return commitOrFail(folder, args);
    return withPathspecs(only.specs, (pathspecArgs) => commitOrFail(folder, [...args, '--only', ...pathspecArgs]));
  };

  /** Uncommitted work a merge with `upstream` would overwrite, and anything staged (repo-relative). */
  const mergeBlockers = async (folder, upstream) => {
    const st = await statusOf(folder, ['--untracked-files=no']);
    if (!st.ok) return { run: st.run };
    const diff = await git(['diff', '--name-only', '--no-renames', '-z', `HEAD...${upstream}`], { cwd: folder });
    const theirs = new Set(diff.ok ? diff.stdout.split('\0') : []);
    return { files: st.files.filter((f) => theirs.has(f.path) || (f.x !== ' ' && f.x !== '?')).map((f) => f.path) };
  };

  // ---- status, history, contents ----

  async function gitStatus(root) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const repo = rr.repo;
    // `.`, the folder: in a larger repository the rest of it is scanned for nothing
    const r = await git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'], { cwd: folder });
    if (!r.ok) return gitFailure(r);
    const st = parseStatusV2(r.stdout);
    const entries = [];
    const repos = [];
    for (const f of st.files) {
      // a repository inside this one (a cloned template) is 'dir/': not a file of this project's
      if (f.path.endsWith('/')) {
        const nested = repo.fromGit(f.path.slice(0, -1));
        if (nested) repos.push(nested);
        continue;
      }
      const path = repo.fromGit(f.path);
      if (!path) continue;
      const entry = { path, x: f.x, y: f.y };
      if (f.from && f.x === 'R') {
        const from = repo.fromGit(f.from);
        if (from) entry.from = from;
      }
      if (isUnmerged(f.x, f.y)) {
        // a whole-file choice is still a choice to make: marked until it is made
        const choose = await wholeFileChoice(f.x, f.y, path);
        if (choose) entry.choose = choose;
        entry.markers = !!choose || (await stillMarked(folder, f.path, path));
      }
      entries.push(entry);
    }
    const { rows, truncated } = capRows(await withFolderRows(folder, repo, entries, repos), (e) => isUnmerged(e.x, e.y));
    // a configured upstream that is gone (pruned) has no ahead/behind line: nothing to sync with
    const tracking = st.upstream && st.ab ? st.upstream : null;
    return {
      ok: true,
      branch: st.detached ? 'HEAD' : st.branch,
      entries: rows,
      ...(truncated ? { truncated } : {}),
      tracking,
      ahead: tracking ? st.ab[0] : 0,
      behind: tracking ? st.ab[1] : 0,
      hasCommits: st.head !== '',
      detached: st.detached,
      head: st.head,
      operation: operationIn(repo.gitDir),
      // spelled as the window opened it when it is the folder itself, so the SPA does not mistake a
      // realpath difference (a junction, a mapped drive) for a repository that starts higher up
      repoRoot: samePath(repo.top, folder) ? String(root) : repo.top
    };
  }

  /** committed (HEAD) contents of a file, for diffing against the working copy */
  function gitShow(filePath) {
    return showFile(filePath, 'HEAD');
  }

  /** a file's contents at a commit, found through the file's own folder */
  function gitShowAt(filePath, ref) {
    return showFile(filePath, ref);
  }

  /** a file at `ref`, found through the project folder: a file whose folder was deleted since has no
   *  directory left to find its repository from */
  async function gitFileAt(root, path, ref) {
    const folder = await confineDir(root);
    if (!folder) return { ...NOT_FOLDER, hasHead: false };
    if (typeof path !== 'string' || !path.trim()) return { ok: false, hasHead: false, error: 'Missing path' };
    const abs = await confine(isAbsolute(path) ? path : resolve(folder, path));
    if (!isShowableRef(ref)) return { ok: false, hasHead: false, error: 'Invalid revision' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr, { hasHead: false });
    const rel = rr.repo.toGit(abs);
    if (!rel) return { ok: false, hasHead: false, error: 'Not a file in this folder' };
    return showBlob(rr.repo, ref, rel);
  }

  /** newest first, scoped to the folder; one more than asked is read, which is how hasMore is known */
  async function gitLog(root, limit) {
    const { folder, repo, done } = await folderRepo(root);
    if (done) return done;
    const want = clampInt(limit, 1, MAX_LOG, 100);
    // a pathspec at the top level would only simplify the history (dropping merges)
    const args = ['log', `--max-count=${want + 1}`, `--format=${LOG_FORMAT}`, ...(repo.prefix ? ['--', '.'] : [])];
    const r = await git(args, { cwd: folder });
    if (!r.ok) {
      if (r.missing) return noGit();
      // an unborn HEAD has no log, which is a valid empty history rather than a failure
      if (/does not have any commits yet|unknown revision|bad revision|bad default revision/i.test(textOf(r))) {
        return { ok: true, entries: [], hasMore: false };
      }
      return gitFailure(r);
    }
    const all = parseGitLog(r.stdout);
    return { ok: true, entries: all.slice(0, want), hasMore: all.length > want };
  }

  /**
   * `path` on each version where the file was named other than `rel`, as the absolute path it had
   * then (null when that was outside the open folder). A version git lists no name for (a merge)
   * had the name of the version before it, so names are carried oldest to newest.
   */
  const namesThen = (entries, nameAt, rel, repo) => {
    let then = rel;
    return [...entries]
      .reverse()
      .map((e) => {
        then = nameAt.get(e.hash) ?? then;
        return then === rel ? e : { ...e, path: repo.fromGit(then) };
      })
      .reverse();
  };

  /**
   * One file's versions, newest first, following it across renames (`git log --follow`): the
   * Timeline's history of a file. Scoped to the folder like gitLog; one more than asked is read,
   * which is how hasMore is known. A file git has never seen has no versions, which is not a failure.
   */
  async function gitFileLog(root, path, limit) {
    const { folder, repo, done } = await folderRepo(root);
    if (done) return done;
    if (typeof path !== 'string' || !path.trim()) return { ok: false, error: 'Missing path' };
    const abs = await confine(isAbsolute(path) ? path : resolve(folder, path));
    const rel = repo.toGit(abs);
    // outside the folder there is nothing to show for it; a version's path is repo-relative only inside
    if (!rel) return { ok: true, entries: [], hasMore: false };
    const want = clampInt(limit, 1, MAX_LOG, 50);
    const max = `--max-count=${want + 1}`;
    // --follow takes exactly one path, and the literal top-level magic is what keeps a name such
    // as figure[1].typ meaning the file it names, whatever the cwd
    const spec = ['--', topSpec(rel)];
    const r = await git(['log', '--follow', max, `--format=${LOG_FORMAT}`, ...spec], { cwd: folder });
    if (!r.ok) {
      if (r.missing) return noGit();
      // an unborn HEAD, or a file git has never seen: no versions, which is a valid empty history
      if (/does not have any commits yet|unknown revision|bad revision|bad default revision/i.test(textOf(r))) {
        return { ok: true, entries: [], hasMore: false };
      }
      return gitFailure(r);
    }
    const all = parseGitLog(r.stdout);
    const entries = all.slice(0, want);
    if (!entries.length) return { ok: true, entries, hasMore: false };
    // --follow reaches back past renames, where the file had another name: each version carries the
    // name it had then, or a comparison would look up a path that version never held
    const names = await git(['log', '--follow', '-z', max, '--format=%x01%H', '--name-only', ...spec], { cwd: folder });
    return { ok: true, entries: namesThen(entries, names.ok ? parseFileNames(names.stdout) : new Map(), rel, repo), hasMore: all.length > want };
  }

  /** what differs from a version NOW (commit -> working tree): what restoring it would change */
  async function gitChangesSince(root, hash) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isShowableRef(hash)) return { ok: false, error: 'Invalid revision' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const r = await git(['diff', '--name-status', '-z', hash, '--', '.'], { cwd: folder });
    if (!r.ok) return gitFailure(r);
    return { ok: true, entries: insideFolder(rr.repo, parseNameStatus(r.stdout)) };
  }

  /** what one version itself changed, against its first parent (a project's first: against nothing) */
  async function gitChangesIn(root, hash) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isCommitHash(hash)) return { ok: false, error: 'Invalid revision' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const parentRun = await git(['rev-parse', '--verify', '-q', `${hash}^1`], { cwd: folder });
    if (parentRun.missing) return noGit();
    const parent = parentRun.ok ? parentRun.stdout.trim() || null : null;
    const r = parent
      ? await git(['diff', '--name-status', '-z', '-M', parent, hash, '--', '.'], { cwd: folder })
      : await git(['diff-tree', '--root', '-r', '-M', '-z', '--no-commit-id', '--name-status', hash, '--', '.'], { cwd: folder });
    if (!r.ok) return gitFailure(r);
    return { ok: true, parent, entries: insideFolder(rr.repo, parseNameStatus(r.stdout)) };
  }

  // ---- making versions ----

  /** git init the folder, on a branch called main unless the author chose a default of their own */
  async function gitInit(dir) {
    const folder = await confineDir(dir);
    if (!folder) return NOT_FOLDER;
    if (gitMissing) return noGit();
    const chosen = await git(['config', '--get', 'init.defaultBranch'], { cwd: folder });
    if (chosen.missing) return noGit();
    let r;
    if (chosen.ok && chosen.stdout.trim()) r = await git(['init', '-q'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS });
    else {
      r = await git(['init', '-q', '-b', 'main'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS });
      // git before 2.28 has no -b
      if (!r.ok && !r.missing && /unknown switch|unknown option/i.test(textOf(r))) {
        r = await git(['init', '-q'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS });
      }
    }
    repoCache.clear();
    return r.ok ? { ok: true } : gitFailure(r);
  }

  /** stage files (git add, which records deletions too); no paths stages the whole folder */
  async function gitStage(root, paths) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const abs = await confineAll(paths);
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const { specs, error } = abs.length ? specsFor(rr.repo, abs) : { specs: ['.'] };
    if (error) return { ok: false, error };
    const r = await runInChunks(specs, (chunk) =>
      retryLocked(() => git(['add', '--', ...chunk], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }))
    );
    return r.ok ? { ok: true } : gitFailure(r);
  }

  /** unstage files (reset HEAD); before the first commit, `rm --cached`. No paths: the whole folder. */
  async function gitUnstage(root, paths) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const abs = await confineAll(paths);
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const { specs, error } = abs.length ? specsFor(rr.repo, abs) : { specs: ['.'] };
    if (error) return { ok: false, error };
    const r = await runInChunks(specs, (chunk) =>
      retryLocked(() => git(['reset', '-q', 'HEAD', '--', ...chunk], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }))
    );
    if (r.ok) return { ok: true };
    if (r.missing) return noGit();
    // only with no commits yet, where reset has no HEAD to go back to: `rm --cached` over a repository
    // with history would make the next version delete every file that was not ticked
    const { head, known } = await headOf(folder);
    if (head || !known) return gitFailure(r);
    const rm2 = await runInChunks(specs, (chunk) =>
      retryLocked(() => git(['rm', '-q', '--cached', '-r', '--ignore-unmatch', '--', ...chunk], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }))
    );
    return rm2.ok ? { ok: true } : gitFailure(rm2);
  }

  /** put tracked files back as the last version has them (staged or not); new files are the
   *  caller's to move to the Trash */
  async function gitDiscard(root, paths) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const abs = await confineAll(paths);
    if (!abs.length) return { ok: false, error: 'No files to discard' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const { specs, error } = specsFor(rr.repo, abs);
    if (error) return { ok: false, error };
    const { head } = await headOf(folder);
    const r = await runInChunks(specs, (chunk) =>
      retryLocked(() => git(['checkout', '-q', ...(head ? ['HEAD'] : []), '--', ...chunk], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }))
    );
    return r.ok ? { ok: true } : gitFailure(r);
  }

  /** commit what is staged in the folder */
  async function gitCommit(root, message) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const bad = badMessage(message);
    if (bad) return { ok: false, error: bad };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    return commitFolder(folder, rr.repo, ['-m', message]);
  }

  /** every path that differs between `hash` and HEAD, scoped to the folder (repo-relative) */
  const rewrittenBy = async (folder, hash) => {
    const r = await git(['diff', '--name-status', '--no-renames', '-z', hash, 'HEAD', '--', '.'], { cwd: folder });
    return r.ok ? { changes: parseNameStatus(r.stdout) } : { run: r };
  };

  /** uncommitted work the restore would overwrite, and anything staged in the folder (repo-relative) */
  const restoreBlockers = async (folder, repo, changed) => {
    const st = await statusOf(folder, ['--untracked-files=no', '--', '.']);
    if (!st.ok) return { run: st.run };
    const rewritten = new Set(changed.map((c) => c.path));
    return { files: st.files.filter((f) => rewritten.has(f.path) || (f.x !== ' ' && f.x !== '?' && repo.holds(f.path))).map((f) => f.path) };
  };

  /** what has to be saved as a version before a restore to `hash` can go ahead (absolute) */
  async function gitRestoreInTheWay(root, hash) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isShowableRef(hash)) return { ok: false, error: 'Invalid revision' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const changed = await rewrittenBy(folder, hash);
    if (changed.run) return gitFailure(changed.run);
    const blocked = await restoreBlockers(folder, rr.repo, changed.changes);
    if (blocked.run) return gitFailure(blocked.run);
    return { ok: true, files: blocked.files.map((rel) => rr.repo.anywhere(rel)) };
  }

  /**
   * Roll the folder back to `hash` by writing that version FORWARD as a new commit: the restore is
   * itself an ordinary version, undone by restoring the one above it. Refused over uncommitted work
   * it would overwrite and over new files it would replace.
   */
  async function gitRestore(root, hash, message) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isShowableRef(hash)) return { ok: false, error: 'Invalid revision' };
    const bad = badMessage(message);
    if (bad) return { ok: false, error: bad === 'A commit message is required' ? 'A message is required' : bad };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const repo = rr.repo;
    const changed = await rewrittenBy(folder, hash);
    if (changed.run) return gitFailure(changed.run);
    if (!changed.changes.length) return { ok: false, failure: 'same', error: 'That version matches the current one.' };
    const blocked = await restoreBlockers(folder, repo, changed.changes);
    if (blocked.run) return gitFailure(blocked.run);
    if (blocked.files.length) return { ok: false, error: 'Save a version first: there are unsaved changes.' };

    // a file git does not track now, at a name that version has: checkout would replace it without a
    // word. New files and ignored ones are both the author's, and git lists them apart.
    const listed = await Promise.all(
      [[], ['--ignored']].map((opt) => git(['ls-files', '--others', ...opt, '--exclude-standard', '--full-name', '-z', '--', '.'], { cwd: folder }))
    );
    const failed = listed.find((r) => !r.ok);
    if (failed) return gitFailure(failed);
    const untracked = new Set(listed.flatMap((r) => r.stdout.split('\0')).filter(Boolean));
    const inTheWay = changed.changes.map((c) => c.path).filter((rel) => untracked.has(rel));
    if (inTheWay.length) {
      return {
        ok: false,
        untracked: inTheWay.map((rel) => repo.anywhere(rel)),
        error: `Restoring would replace new files that are in no version: ${inTheWay.join(', ')}`
      };
    }

    const done = [];
    for (const c of changed.changes) {
      done.push(c);
      const spec = topSpec(c.path);
      // A (target -> now): added since, so restoring removes it; read from the two versions, never
      // from why a checkout failed
      const r =
        c.status === 'A'
          ? await retryLocked(() => git(['rm', '-q', '-f', '--ignore-unmatch', '--', spec], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }))
          : await retryLocked(() => git(['checkout', hash, '--', spec], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
      if (!r.ok) {
        await undoRestore(folder, done);
        return gitFailure(r);
      }
    }
    return commitFolder(folder, repo, ['-m', message]);
  }

  /** a restore that failed part-way, put back as the last version has it, as far as git can */
  const undoRestore = async (folder, done) => {
    for (const c of done) {
      const spec = topSpec(c.path);
      const undo = c.status === 'D' ? ['rm', '-q', '-f', '--ignore-unmatch', '--', spec] : ['checkout', 'HEAD', '--', spec];
      await git(undo, { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS });
    }
  };

  /** the name and email git will put on a commit (local, global or system config); null when unset */
  async function gitIdentity(root) {
    const folder = await confineDir(root);
    const none = { ok: true, name: null, email: null };
    if (!folder || gitMissing) return none;
    const read = async (key) => {
      const r = await git(['config', '--get', key], { cwd: folder });
      return r.ok ? r.stdout.trim() || null : null;
    };
    const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
    return { ok: true, name, email };
  }

  /** write the commit identity to THIS repository's config (never the global one); an empty field
   *  leaves that setting as it was */
  async function gitSetIdentity(root, name, email) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const n = typeof name === 'string' ? name.trim() : '';
    const e = typeof email === 'string' ? email.trim() : '';
    if (n.length > 200 || IDENT_BAD.test(n)) return { ok: false, error: 'That name cannot be used for commits' };
    if (e.length > 254 || IDENT_BAD.test(e) || /\s/.test(e)) return { ok: false, error: 'That email cannot be used for commits' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    for (const [key, value] of [
      ['user.name', n],
      ['user.email', e]
    ]) {
      if (!value) continue;
      const r = await git(['config', '--local', '--', key, value], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS });
      if (!r.ok) return gitFailure(r);
    }
    return { ok: true };
  }

  // ---- branches ----

  async function gitBranches(root) {
    const { folder, done } = await folderRepo(root);
    if (done) return done;
    const refs = (second, prefix) =>
      git(['for-each-ref', '--sort=-committerdate', `--format=%(refname:lstrip=2)%1f%(${second})%1f%(committerdate:iso-strict)`, prefix], {
        cwd: folder
      });
    const [localRun, remoteRun] = await Promise.all([refs('upstream:lstrip=2', 'refs/heads'), refs('symref', 'refs/remotes')]);
    if (!localRun.ok) return gitFailure(localRun);
    const local = parseRefs(localRun.stdout);
    // branches only on a remote: less a remote's HEAD, which points at one of the others, and less
    // what a local branch already follows
    const followed = new Set(local.map((b) => b.upstream));
    const remote = (remoteRun.ok ? parseRefs(remoteRun.stdout) : [])
      .filter((b) => !b.upstream && !followed.has(b.name))
      .map((b) => ({ ...b, upstream: null }));
    const { branch } = await currentBranch(folder);
    return { ok: true, current: branch, local, remote };
  }

  /**
   * Check out a branch; unsaved work git can carry over comes along, work the switch would
   * overwrite stops it ('dirty', with the files). A remote branch ('origin/x') goes to the local
   * branch following it, made with --track when there is none.
   */
  async function gitSwitch(root, name) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isBranchName(name)) return { ok: false, error: `Invalid branch name: ${String(name).slice(0, 80)}` };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const repo = rr.repo;
    if (!(await isInsideRoots(repo.top))) return outsideRepo(repo);
    if (operationIn(repo.gitDir)) return { ok: false, failure: 'busy' };
    const localRun = await git(['for-each-ref', '--format=%(refname:lstrip=2)%1f%(upstream:lstrip=2)', 'refs/heads'], { cwd: folder });
    if (!localRun.ok) return gitFailure(localRun);
    const local = parseRefs(localRun.stdout);
    let argv;
    if (local.some((b) => b.name === name)) argv = ['switch', '-q', '--', name];
    else {
      const remoteRun = await git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/remotes'], { cwd: folder });
      const remotes = remoteRun.ok ? remoteRun.stdout.split('\n').map((s) => s.trim()) : [];
      if (!remotes.includes(name)) return { ok: false, failure: 'missing' };
      const follower = local.find((b) => b.upstream === name)?.name;
      argv = follower ? ['switch', '-q', '--', follower] : ['switch', '-q', '--track', '--', name];
    }
    const r = await retryLocked(() => git(argv, { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    if (!r.ok) {
      if (r.missing) return noGit();
      const msg = messageOf(r);
      if (OVERWRITE_RE.test(msg)) return { ok: false, failure: 'dirty', files: parseBlockingFiles(msg).map((p) => repo.anywhere(p)), error: msg };
      return gitFailure(r);
    }
    const { branch } = await currentBranch(folder);
    repoCache.delete(fold(folder));
    return { ok: true, branch: branch ?? '' };
  }

  // ---- remotes ----

  async function gitRemotes(root) {
    const { folder, repo, done } = await folderRepo(root);
    if (done) return done;
    const r = await git(['remote', '-v'], { cwd: folder });
    if (!r.ok) return gitFailure(r);
    return { ok: true, remotes: parseRemotes(r.stdout), atTopLevel: repo.prefix === '' };
  }

  /** record a remote; nothing is sent until the branch is published to it */
  async function gitAddRemote(root, name, url) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isRemoteName(name)) return { ok: false, error: `"${String(name).slice(0, 80)}" cannot be the name of a remote` };
    if (!isRemoteUrl(url)) return { ok: false, error: 'That is not the address of a repository' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const r = await git(['remote', 'add', '--', name, url.trim()], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS });
    return r.ok ? { ok: true } : gitFailure(r);
  }

  const netFailure = (r, remote) => {
    if (r.missing) return noGit();
    const msg = messageOf(r);
    return { ok: false, failure: classifyPushError(msg), error: msg, ...(remote ? { remote } : {}) };
  };

  /** send `branch` to `remote` as `target`, both refs in full so a same-named tag cannot interfere */
  const pushBranch = (folder, remote, branch, target, opts = []) =>
    git(['push', ...opts, '--', remote, `refs/heads/${branch}:refs/heads/${target}`], { cwd: folder, timeoutMs: NET_TIMEOUT_MS, net: true });

  /** send this branch to `remote` for the first time and make it the upstream (push -u) */
  async function gitPublish(root, remote) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (!isRemoteName(remote)) return { ok: false, failure: 'other', error: `"${String(remote).slice(0, 80)}" is not a remote` };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    // a name git does not know as a remote would be taken as a path or an address
    if (!(await remoteNames(folder)).includes(remote)) return { ok: false, failure: 'other', error: `"${remote}" is not a remote of this repository`, remote };
    const { branch } = await currentBranch(folder);
    if (!branch) return { ok: false, failure: 'other', error: 'There is no branch to publish.', remote };
    const r = await pushBranch(folder, remote, branch, branch, ['--set-upstream']);
    return r.ok ? { ok: true, remote } : netFailure(r, remote);
  }

  /**
   * Send this branch's versions to the upstream it already tracks (Upload). Push only: it never
   * fetches, merges or rebases, so it cannot rewrite anyone's files; a remote that has moved on is
   * reported and left alone ('rejected'), and taking its versions in is Sync's job. Never forced.
   */
  async function gitPush(root) {
    const { folder, done } = await folderRepo(root);
    if (done) return done;
    const { branch } = await currentBranch(folder);
    // a detached HEAD, or a branch tracking nothing: nowhere to send it; giving it somewhere is gitPublish
    if (!branch) return { ok: false, failure: 'no-upstream' };
    const up = await upstreamOf(folder, branch);
    if (!up) return { ok: false, failure: 'no-upstream' };
    const r = await pushBranch(folder, up.remote, branch, up.ref);
    return r.ok ? { ok: true, remote: up.remote } : netFailure(r, up.remote);
  }

  /** check for new versions: fetch the remote this branch syncs with and say how far behind it is */
  const fetchUpstream = async (root, timeoutMs) => {
    const { folder, done } = await folderRepo(root);
    if (done) return done;
    const { branch } = await currentBranch(folder);
    if (!branch) return { ok: false, failure: 'no-upstream' };
    const up = await upstreamOf(folder, branch);
    if (!up) return { ok: false, failure: 'no-upstream' };
    // --prune: a branch deleted there is dropped here too, or it would look alive for ever
    const r = await git(['fetch', '--prune', '--', up.remote], { cwd: folder, timeoutMs, net: true });
    if (!r.ok) return netFailure(r, up.remote);
    if (!(await upstreamExists(folder))) return { ok: false, failure: 'no-upstream', remote: up.remote };
    const [ahead, behind] = await aheadBehind(folder);
    return { ok: true, remote: up.remote, ahead, behind };
  };

  function gitFetch(root) {
    return fetchUpstream(root, NET_TIMEOUT_MS);
  }

  function gitFetchQuiet(root) {
    return fetchUpstream(root, QUIET_FETCH_TIMEOUT_MS);
  }

  /** bring the upstream's commits in, or leave everything exactly as it was */
  const takeIn = async (folder, diverged, message) => {
    if (!diverged) {
      // nothing here the remote lacks: move forward; git refuses, touching nothing, over unsaved work
      const r = await retryLocked(() => git(['merge', '--ff-only', '@{u}'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
      const msg = textOf(r);
      if (OVERWRITE_RE.test(msg)) return { ok: false, failure: 'dirty', files: parseBlockingFiles(msg), error: messageOf(r) };
      const [, behind] = await aheadBehind(folder);
      return behind === 0 ? { ok: true } : { ok: false, failure: 'other', error: messageOf(r) || 'git did not move to the new versions' };
    }
    const blockers = await mergeBlockers(folder, '@{u}');
    if (blockers.run) return { ok: false, failure: 'other', error: messageOf(blockers.run) };
    if (blockers.files.length) return { ok: false, failure: 'dirty', files: blockers.files };
    // a conflict exits 1 with its report on stdout; the state it leaves is the answer
    const r = await retryLocked(() => git(['merge', '--no-edit', ...mergeMessage(message), '@{u}'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    if (await mergeInProgress(folder)) {
      const st = await statusOf(folder);
      const conflicted = st.ok ? st.files.filter((f) => isUnmerged(f.x, f.y)).map((f) => f.path) : [];
      await retryLocked(() => git(['merge', '--abort'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
      return conflicted.length
        ? { ok: false, failure: 'conflict', files: conflicted, error: messageOf(r) }
        : { ok: false, failure: 'other', error: messageOf(r) };
    }
    const msg = textOf(r);
    if (OVERWRITE_RE.test(msg)) return { ok: false, failure: 'dirty', files: parseBlockingFiles(msg), error: messageOf(r) };
    const [, behind] = await aheadBehind(folder);
    return behind === 0 ? { ok: true } : { ok: false, failure: 'other', error: messageOf(r) || 'git did not join the two histories' };
  };

  /**
   * Bring this branch level with its upstream: fetch, take in what the remote has, then send what it
   * does not. Never leaves the project half-combined: a conflicting merge is undone and its files
   * named ('conflict'); unsaved work in the way stops it before anything is tried ('dirty').
   */
  async function gitSync(root, message) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const bad = badMessage(message, { required: false });
    if (bad) return { ok: false, failure: 'other', error: bad };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const repo = rr.repo;
    if (!(await isInsideRoots(repo.top))) return outsideRepo(repo);
    const { branch } = await currentBranch(folder);
    if (!branch) return { ok: false, failure: 'no-upstream' };
    const up = await upstreamOf(folder, branch);
    if (!up) return { ok: false, failure: 'no-upstream' };
    const fetched = await git(['fetch', '--prune', '--', up.remote], { cwd: folder, timeoutMs: NET_TIMEOUT_MS, net: true });
    if (!fetched.ok) return netFailure(fetched, up.remote);
    // the branch was deleted on the remote and the fetch pruned it: nothing to sync with
    if (!(await upstreamExists(folder))) return { ok: false, failure: 'no-upstream', remote: up.remote };
    const [ahead, behind] = await aheadBehind(folder);
    if (behind > 0) {
      const took = await takeIn(folder, ahead > 0, message);
      if (!took.ok) {
        // files in the way as absolute paths, as a switch and Combine give them
        return { ...took, ...(took.failure === 'dirty' ? { files: (took.files ?? []).map((f) => repo.anywhere(f)) } : {}), remote: up.remote };
      }
    }
    const [toSend] = await aheadBehind(folder);
    if (toSend > 0) {
      const pushed = await pushBranch(folder, up.remote, branch, up.ref);
      if (!pushed.ok) return netFailure(pushed, up.remote);
    }
    return { ok: true, remote: up.remote, pulled: behind, pushed: toSend };
  }

  // ---- combining two lines of work ----

  /**
   * Merge the upstream into this branch and leave whatever git cannot join marked in the files: the
   * step after Sync reported a conflict. Never over unsaved work the merge would touch.
   */
  async function gitCombine(root, message) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const bad = badMessage(message, { required: false });
    if (bad) return { ok: false, error: bad };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const repo = rr.repo;
    if (!(await isInsideRoots(repo.top))) return outsideRepo(repo);
    if (operationIn(repo.gitDir)) return { ok: false, failure: 'busy' };
    const st = await statusOf(folder, ['--branch', '--untracked-files=no']);
    if (!st.ok) return gitFailure(st.run);
    const tracking = st.upstream && st.ab ? st.upstream : null;
    if (!st.branch || st.detached || !tracking || !isBranchName(tracking)) return { ok: false, failure: 'no-upstream' };
    const blockers = await mergeBlockers(folder, tracking);
    if (blockers.run) return gitFailure(blockers.run);
    if (blockers.files.length) return { ok: false, failure: 'dirty', files: blockers.files.map((p) => repo.anywhere(p)) };
    // by the upstream's own name rather than @{u}: git writes it into every marked place
    const r = await retryLocked(() => git(['merge', '--no-edit', ...mergeMessage(message), tracking], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    if (await mergeInProgress(folder)) {
      const after = await statusOf(folder);
      const conflicts = after.ok ? after.files.filter((f) => isUnmerged(f.x, f.y)).map((f) => repo.anywhere(f.path)) : [];
      return { ok: true, with: tracking, conflicts };
    }
    const msg = textOf(r);
    if (OVERWRITE_RE.test(msg)) return { ok: false, failure: 'dirty', files: parseBlockingFiles(msg).map((p) => repo.anywhere(p)) };
    const [, behind] = await aheadBehind(folder);
    return behind === 0 ? { ok: true, with: tracking, conflicts: [] } : { ok: false, error: messageOf(r) || 'git did not join the two histories' };
  }

  /** save the merge as a version; refused while any file still holds a marked place */
  async function gitFinishCombine(root) {
    const { folder, repo, done } = await folderRepo(root);
    if (done) return done;
    if (!(await isInsideRoots(repo.top))) return outsideRepo(repo);
    if (!(await mergeInProgress(folder))) return { ok: false, failure: 'not-combining' };
    const st = await statusOf(folder);
    if (!st.ok) return gitFailure(st.run);
    const conflicted = st.files.filter((f) => isUnmerged(f.x, f.y));
    const marked = [];
    for (const f of conflicted) {
      const abs = repo.anywhere(f.path);
      if ((await wholeFileChoice(f.x, f.y, abs)) || (await stillMarked(folder, f.path, abs))) marked.push(abs);
    }
    if (marked.length) return { ok: false, failure: 'markers', files: marked };
    // -A: a file one side deleted is settled by its absence as much as by its presence
    const added = await runInChunks(conflicted.map((f) => topSpec(f.path)), (chunk) =>
      retryLocked(() => git(['add', '-A', '--', ...chunk], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }))
    );
    if (!added.ok) return gitFailure(added);
    // strip: git's "# Conflicts:" list is a comment for an editor
    return commitOrFail(folder, ['--no-edit', '--cleanup=strip']);
  }

  /** put everything back as it was before the merge started; nothing to cancel is not a failure */
  async function gitCancelCombine(root) {
    const { folder, repo, done } = await folderRepo(root);
    if (done) return done;
    if (!(await isInsideRoots(repo.top))) return outsideRepo(repo);
    if (!(await mergeInProgress(folder))) return { ok: true };
    const r = await retryLocked(() => git(['merge', '--abort'], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    return r.ok ? { ok: true } : gitFailure(r);
  }

  /** one side's whole file, for a file both sides changed (a figure, a PDF, or one a side deleted) */
  async function gitKeepSide(root, path, side) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    const abs = await confine(path);
    if (side !== 'mine' && side !== 'theirs') return { ok: false, error: 'Not a side of the merge' };
    const rr = await openRepo(folder);
    if (!rr.repo) return reasonOf(rr);
    const repo = rr.repo;
    const rel = repo.toGit(abs);
    if (!rel) return { ok: false, error: 'Not a file in this repository' };
    const spec = topSpec(rel);
    if (!(await mergeInProgress(folder))) return { ok: false, error: 'Nothing is being combined' };
    const st = await statusOf(folder, ['--', spec]);
    if (!st.ok) return gitFailure(st.run);
    const f = st.files.find((e) => fold(e.path) === fold(rel) && isUnmerged(e.x, e.y));
    if (!f) return { ok: false, error: 'This file is not being combined' };
    const whole = await wholeFileChoice(f.x, f.y, abs);
    const r = await retryLocked(() => git(['checkout', side === 'mine' ? '--ours' : '--theirs', '--', spec], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    if (r.ok) {
      // nothing in a figure shows the choice was made: recording it is what does
      if (!whole) return { ok: true };
      const added = await retryLocked(() => git(['add', '--', spec], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
      return added.ok ? { ok: true } : gitFailure(added);
    }
    // keeping the side that deleted the file keeps it deleted
    if (!/does not have (our|their) version/i.test(textOf(r))) return gitFailure(r);
    const removed = await retryLocked(() => git(['rm', '-q', '--', spec], { cwd: folder, timeoutMs: WRITE_TIMEOUT_MS }));
    return removed.ok ? { ok: true } : gitFailure(removed);
  }

  // ---- cloning ----

  /** the clone running now, if any: gitCancelClone stops it through its child */
  let clone = null;

  /** a folder with something in it; one that is not there at all is what a clone wants */
  const occupied = async (dir) => {
    try {
      return (await readdir(dir)).length > 0;
    } catch {
      return false;
    }
  };

  /** a clone whose own files are there: git exits non-zero for a submodule it could not fetch, but
   *  leaves the project checked out */
  async function checkedOut(dir) {
    const r = await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir });
    return r.ok && r.stdout.trim() !== '' && occupied(join(dir, '.git'));
  }

  /**
   * `git clone` the address into `<parent>/<name>`, for someone who was sent a GitHub link rather
   * than a zip. The parent is confined to an allowed root (EACCES outside one), so the new folder is
   * inside it too; the folder must not exist yet, or be empty: git refuses anything else, and saying
   * so first ('exists') means nothing is downloaded to be refused. `--progress` is read as it runs
   * and each { stage, percent } goes to onProgress (the git:cloneProgress event).
   *
   * A failure leaves nothing behind. Except when the project itself arrived and only a submodule
   * did not (a private one, most often): then it is opened, and the author told. `shallow` takes the
   * newest version only, for a template whose history is left behind anyway.
   */
  async function gitClone(url, parent, name, opts, onProgress = null) {
    // an address starting with '-' would be read as an option; ext:: and fd:: run commands rather than fetch
    if (!isRemoteUrl(url) || !isFolderName(name)) {
      return { ok: false, failure: 'invalid', error: 'That is not the address of a repository, or that name cannot be a folder' };
    }
    if (clone) return { ok: false, failure: 'busy', error: 'A clone is already running; stop it first' };
    const current = { child: null, cancelled: false };
    clone = current;
    try {
      return await cloneInto(current, url, parent, name, opts, onProgress);
    } finally {
      if (clone === current) clone = null;
    }
  }

  async function cloneInto(current, url, parent, name, opts, onProgress) {
    // a parent outside every allowed root throws EACCES, as every other root argument does
    const folder = await confineDir(parent);
    if (!folder) return { ok: false, failure: 'invalid', error: 'Not a folder' };
    if (gitMissing) return noGit();
    const shallow = !!opts && typeof opts === 'object' && opts.shallow === true;
    const target = join(folder, name);
    if (await occupied(target)) return { ok: false, failure: 'exists', path: target };
    if (current.cancelled) return { ok: false, failure: 'cancelled', path: target };
    const depth = shallow ? ['--depth', '1', '--shallow-submodules'] : [];
    // git redraws a line it finishes with the same percentage twice; one event per step is enough
    let lastStep = null;
    const r = await git(['clone', '--progress', '--recurse-submodules', ...depth, '--', url.trim(), target], {
      cwd: folder,
      timeoutMs: CLONE_TIMEOUT_MS,
      net: true,
      onSpawn: (child) => {
        current.child = child;
      },
      onLine: (line) => {
        const p = parseCloneProgress(line);
        if (!p || !onProgress) return;
        const step = `${p.stage}:${p.percent}`;
        if (step === lastStep) return;
        lastStep = step;
        onProgress(p);
      }
    });
    current.child = null;
    if (r.missing) return noGit();
    const gone = async () => {
      if (clone === current) await rm(target, { recursive: true, force: true }).catch(() => {});
    };
    // git removes the folder it made when it is stopped; a git that did not is helped, as the folder
    // was empty to begin with (checked above) and nothing of a stopped clone is worth keeping
    if (current.cancelled || r.cancelled) {
      await gone();
      return { ok: false, failure: 'cancelled', path: target };
    }
    if (r.ok) {
      repoCache.clear();
      return { ok: true, path: target };
    }
    const msg = messageOf(r);
    // the history arrived but its files could not be written (a Git LFS download that failed, a
    // name this system refuses): opened, every file would read as deleted, and saving a version
    // would record that. The folder goes, so trying again starts clean
    if (CHECKOUT_FAILED_RE.test(msg)) {
      await gone();
      return { ok: false, failure: 'checkout', error: msg, path: target };
    }
    if (await checkedOut(target)) {
      repoCache.clear();
      return { ok: true, path: target, submodules: msg };
    }
    if (await occupied(target)) await gone();
    return { ok: false, failure: classifyCloneError(msg), error: msg, path: target };
  }

  /** stop the clone running; git removes what it had downloaded. Nothing running is not a failure. */
  async function gitCancelClone() {
    if (!clone) return { ok: true };
    clone.cancelled = true;
    clone.child?.stop('cancelled');
    return { ok: true };
  }

  // ---- trust ----

  /**
   * List the repository git refuses ("dubious ownership": a USB drive, a folder copied from another
   * account) in the global safe.directory. The path is asked of git again rather than taken from the
   * window, and only a repository inside an allowed root is ever trusted.
   */
  async function gitTrustRepo(root) {
    const folder = await confineDir(root);
    if (!folder) return NOT_FOLDER;
    if (gitMissing) return noGit();
    const probe = await git(['rev-parse', '--show-toplevel'], { cwd: folder });
    // nothing refused: already trusted, perhaps from a terminal
    if (probe.ok) return { ok: true };
    if (probe.missing) return noGit();
    const suggested = unsafeRepoFrom(textOf(probe));
    if (!suggested) return { ok: false, error: messageOf(probe) };
    const onDisk = suggested.replace(/^%\(prefix\)\//, '');
    if (!(await isInsideRoots(onDisk))) {
      return { ok: false, error: `Only a repository inside the open folder can be trusted here (git refuses ${suggested}).` };
    }
    // from the home folder: the global config is not the refused repository's to answer for
    const home = homedir();
    const listed = await git(['config', '--global', '--get-all', 'safe.directory'], { cwd: home });
    const already = listed.ok && listed.stdout.split(/\r?\n/).some((line) => line.trim() === suggested);
    if (!already) {
      const added = await git(['config', '--global', '--add', 'safe.directory', suggested], { cwd: home, timeoutMs: WRITE_TIMEOUT_MS });
      if (!added.ok) return gitFailure(added);
    }
    // the refusal was remembered as "no repository here"
    gitRecheck();
    return { ok: true, path: suggested };
  }

  return {
    gitStatus,
    gitShow,
    gitShowAt,
    gitFileAt,
    gitLog,
    gitFileLog,
    gitChangesIn,
    gitChangesSince,
    gitInit,
    gitStage,
    gitUnstage,
    gitDiscard,
    gitCommit,
    gitRestore,
    gitRestoreInTheWay,
    gitIdentity,
    gitSetIdentity,
    gitBranches,
    gitSwitch,
    gitRemotes,
    gitAddRemote,
    gitFetch,
    gitFetchQuiet,
    gitPush,
    gitSync,
    gitPublish,
    gitClone,
    gitCancelClone,
    gitTrustRepo,
    gitCombine,
    gitFinishCombine,
    gitCancelCombine,
    gitKeepSide,
    gitRecheck: async () => gitRecheck()
  };
}

// ---- Orca's native diff ---------------------------------------------------------------------------

/**
 * Show changes in Orca's own diff tab: one file (`orca file diff <path> --focus`) or every git-changed
 * file of the worktree (`orca file open-changed --focus`). The caller confines `root` and `filePath`;
 * `cli` is injectable for tests. Never throws.
 * @param {{ root?: string | null, filePath?: string | null, cli?: { runOrcaJson: typeof runOrcaJson } }} opts
 */
export async function openOrcaDiff({ root = null, filePath = null, cli = { runOrcaJson } } = {}) {
  const runner = cli && typeof cli.runOrcaJson === 'function' ? cli : { runOrcaJson };
  const cwd = typeof root === 'string' && root.trim() ? root : undefined;
  const file = typeof filePath === 'string' && filePath.trim() ? filePath : null;
  // an absolute path never starts with '-'; anything else could be read as an option
  if (file && (!isAbsolute(file) || file.startsWith('-'))) return { ok: false, error: 'Not an absolute file path' };
  const args = file ? ['file', 'diff', file, '--focus'] : ['file', 'open-changed', '--focus'];
  try {
    const r = await runner.runOrcaJson(args, { cwd, timeoutMs: 20_000 });
    if (r?.ok) return { ok: true };
    return { ok: false, error: String(r?.error || 'Orca could not open the diff') };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
