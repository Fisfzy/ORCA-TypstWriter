// Orca Native Agent Session Manager for Typwriter.
// Adapts Orca's installed agent CLIs (`orca agent list/installed/models/launch/send/wait/read`
// and `orca worktree ps`) into the `window.texpileSession` WireEvent contract consumed by
// Typwriter's Agent Panel (`nativeBridge.ts`).
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { runOrcaJson } from './orca-cli.js';

const MODEL_CACHE_TTL_MS = 5 * 60_000;
const MODEL_PROBE_TIMEOUT_MS = 8_000;
const WORKTREE_CACHE_TTL_MS = 15_000;
/** A draft nobody ever sent a message in is forgotten after a week. */
const BLANK_DRAFT_TTL_MS = 7 * 24 * 60 * 60_000;

// Most turns end within seconds: poll quickly right after a message lands, then back off.
const POLL_FAST_WINDOW_MS = 15_000;
const POLL_FAST_MS = 400;
const POLL_SLOW_MS = 1000;

// Used when `orca agent installed` lists nothing, so the catalog still offers every bundled agent.
const FALLBACK_AGENTS = [
  { id: 'claude', name: 'Claude', default: true },
  { id: 'codex', name: 'Codex', default: false },
  { id: 'antigravity', name: 'Antigravity', default: false },
  { id: 'zcode', name: 'ZCode', default: false }
];

const PERSONA_MAX_CHARS = 4000;
const PRESET_SKILLS_MAX = 20;
export const AGENT_EDIT_NOTE =
  '\n\n[Orca Edit Note] If your edit tool requires reading the file first, read only the cited line range and keep your edit strictly within those bounds.';

// Turn-level `.typ` snapshot (diff summary + revert)
const TYP_SNAPSHOT_SKIP_DIRS = new Set(['.git', 'node_modules', 'bin', '.orca']);
const TYP_SNAPSHOT_MAX_FILES = 60;
const TYP_SNAPSHOT_MAX_BYTES = 512 * 1024;
const TYP_SCAN_MAX_DEPTH = 16;
const TYP_SCAN_MAX_DIRS = 2000;
// Snapshots hold file contents, so only the most recent sessions stay revertable.
const TURN_SNAPSHOT_MAX_SESSIONS = 16;
const DIFF_CONTEXT_LINES = 3;
const DIFF_PREVIEW_MAX_CHARS = 4000;
const DIFF_LINE_MAX_CHARS = 240;
// Above this the changed middle is reported as a whole removed+added block instead of aligned line by line.
const DIFF_MAX_LCS_CELLS = 1_000_000;

export function normPath(p) {
  const s = String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function readableTitle(text) {
  const raw = String(text || '').trim();
  if (!raw) return 'New Chat';
  const m = /\[AG-EDIT\]\s*file:\/\/(.+?)#L(\d+):(\d+)/.exec(raw);
  if (m) {
    const file = decodeURIComponent(m[1]).split(/[\\/]/).pop() || m[1];
    const intent = /\[意图\]\s*([^\n]+)/.exec(raw)?.[1]?.trim() || '';
    return intent ? `${file} L${m[2]}–${m[3]} · ${intent.slice(0, 28)}` : `${file} L${m[2]}–${m[3]}`;
  }
  return raw.split(/\r?\n/)[0].slice(0, 48);
}

function baseName(target) {
  return String(target)
    .trim()
    .replace(/^file:\/\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop();
}

/** Tool label plus the file it touched (`edit_file (intro.typ)`), when the entry says which one. */
function toolDisplayName(entry) {
  const raw = String(entry.name || entry.tool || 'tool').replace(/\s+/g, ' ').trim() || 'tool';
  const target = [entry.path, entry.file, entry.target, entry.input?.path, entry.input?.file, entry.args?.path].find(
    (v) => typeof v === 'string' && v.trim()
  );
  const file = target ? baseName(target) : '';
  return file && file !== raw ? `${raw.slice(0, 120)} (${file.slice(0, 80)})` : raw;
}

/**
 * Translate `orca agent read` entries into Typwriter's `WireEvent[]` contract.
 * @param {Array<Record<string, any>>} entries
 * @param {{ ownRpcIds?: Set<string>, startSeq?: number, now?: number }} [opts]
 */
export function entriesToWireEvents(entries, { ownRpcIds, startSeq = 1, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const events = [];
  let seq = startSeq;

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') continue;
    const t = typeof entry.timestamp === 'number' ? entry.timestamp : now + i;

    if (entry.kind === 'message') {
      const text = typeof entry.text === 'string' ? entry.text : String(entry.content || '');
      if (!text) continue;
      if (entry.role === 'user') {
        const rpcId = entry.rpcId || entry.requestId;
        const source = rpcId && ownRpcIds?.has(rpcId) ? { kind: 'user-rpc', rpcId } : undefined;
        events.push({
          type: 'user/message',
          seq: seq++,
          time: t,
          data: {
            message: {
              role: 'user',
              content: [{ type: 'text', text }],
              ...(source ? { source } : {})
            }
          }
        });
      } else if (entry.role === 'assistant') {
        events.push({
          type: 'assistant/message',
          seq: seq++,
          time: t,
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text }]
            }
          }
        });
      }
      continue;
    }

    if (entry.kind === 'tool') {
      const callId = String(entry.callId || entry.id || `tool-${i}-${seq}`);
      const name = toolDisplayName(entry);
      events.push({
        type: 'tool/call',
        seq: seq++,
        time: t,
        data: { callId, name }
      });
      if (entry.state === 'completed' || entry.state === 'done' || entry.state === 'error' || entry.output !== undefined) {
        const outText =
          typeof entry.output === 'string'
            ? entry.output
            : typeof entry.detail === 'string'
              ? entry.detail
              : '';
        events.push({
          type: 'tool/result',
          seq: seq++,
          time: t,
          data: {
            callId,
            name,
            message: {
              content: outText ? [{ type: 'text', text: outText.slice(0, 400) }] : []
            }
          }
        });
      }
    }
  }

  return events;
}

/**
 * A conversation Typwriter started itself. Orca's own chats never become Typwriter conversations;
 * entries older builds adopted from `orca agent list` (keyed by the Orca session id, no `origin`)
 * stay on disk but are no longer listed or reattached.
 */
function isTypwriterEntry(entry) {
  return Boolean(entry) && (entry.origin === 'typwriter' || String(entry.sessionId || '').startsWith('draft-'));
}

function normalizeAgents(agents) {
  return agents
    .filter((a) => a?.id)
    .map((a) => ({ id: String(a.id), name: String(a.name || a.id), default: Boolean(a.default) }));
}

function normalizeModel(m) {
  const efforts = Array.isArray(m.efforts) ? m.efforts.map((e) => (typeof e === 'string' ? e : e?.value)).filter(Boolean) : [];
  const defaultEffort = m.defaultEffort ? String(m.defaultEffort) : null;
  const reasoning = {};
  if (efforts.length) reasoning.efforts = efforts;
  if (defaultEffort) reasoning.defaultEffort = defaultEffort;
  return {
    id: String(m.id),
    name: String(m.label || m.name || m.id),
    isDefault: Boolean(m.isDefault),
    defaultEffort,
    ...(Object.keys(reasoning).length ? { reasoning } : {})
  };
}

/** Fill in the agent's own default model/effort when the saved selection only names a provider. */
function resolveDefaultSelection(current, groups) {
  const resolved = { ...current };
  if (resolved.model || !Array.isArray(groups)) return resolved;
  const group = groups.find((g) => g.id === resolved.provider) || groups[0];
  const model = group?.models?.find((m) => m.isDefault) || group?.models?.[0];
  if (!model) return resolved;
  if (model.id !== 'default') resolved.model = model.id;
  resolved.reasoningEffort = current.reasoningEffort ?? model.reasoning?.defaultEffort ?? null;
  return resolved;
}

export function paperDirectoryNote(cwd) {
  return `[Typwriter Paper Directory: ${cwd}]\nPlease operate on files inside this directory.`;
}

/** `[Typwriter Assistant Preset]` preamble from the persona / preferred-skills settings, or `''`. */
export function presetHeader(settings) {
  const persona = typeof settings.agentPersona === 'string' ? settings.agentPersona.trim().slice(0, PERSONA_MAX_CHARS) : '';
  const raw = settings.agentPresetSkills;
  const listed = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，\n]/) : [];
  const skills = [...new Set(listed.map((s) => String(s).trim()).filter(Boolean))].slice(0, PRESET_SKILLS_MAX);
  if (!persona && !skills.length) return '';
  const lines = ['[Typwriter Assistant Preset]'];
  if (persona) lines.push(`Persona: ${persona}`);
  if (skills.length) lines.push(`Preferred Skills: ${skills.join(', ')}`);
  return lines.join('\n');
}

// ---- Turn-level `.typ` snapshot, diff and revert ----

const SAME = 0;
const DEL = 1;
const ADD = 2;

/** Lines carrying their (normalized) line ending, so a lost final newline still counts as a change. */
function splitLines(text) {
  const s = String(text ?? '').replace(/\r\n?/g, '\n');
  return s ? s.match(/[^\n]*\n|[^\n]+$/g) || [] : [];
}

function sameText(a, b) {
  return a === b || splitLines(a).join('') === splitLines(b).join('');
}

/** Longest-common-subsequence length of every suffix pair; `lineOps` walks it back into an edit script. */
function lcsTable(a, b) {
  const w = b.length + 1;
  const dp = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  return dp;
}

/**
 * Line-level edit script between two texts, as `{ t, s }` ops in file order.
 * The common head and tail are trimmed first, so the LCS table only covers the changed middle.
 */
function lineOps(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tailA = a.length;
  let tailB = b.length;
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA--;
    tailB--;
  }
  const midA = a.slice(head, tailA);
  const midB = b.slice(head, tailB);
  const ops = [];
  for (let i = 0; i < head; i++) ops.push({ t: SAME, s: a[i] });

  if (midA.length * midB.length > DIFF_MAX_LCS_CELLS) {
    for (const s of midA) ops.push({ t: DEL, s });
    for (const s of midB) ops.push({ t: ADD, s });
  } else {
    const w = midB.length + 1;
    const dp = lcsTable(midA, midB);
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        ops.push({ t: SAME, s: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        ops.push({ t: DEL, s: midA[i] });
        i++;
      } else {
        ops.push({ t: ADD, s: midB[j] });
        j++;
      }
    }
    for (; i < midA.length; i++) ops.push({ t: DEL, s: midA[i] });
    for (; j < midB.length; j++) ops.push({ t: ADD, s: midB[j] });
  }

  for (let i = tailA; i < a.length; i++) ops.push({ t: SAME, s: a[i] });
  return ops;
}

function clipLine(line) {
  const s = line.replace(/\n$/, '');
  return s.length > DIFF_LINE_MAX_CHARS ? `${s.slice(0, DIFF_LINE_MAX_CHARS)}…` : s;
}

/** Compact unified-diff preview of one file with `DIFF_CONTEXT_LINES` of context, capped at `maxChars`. */
function unifiedPreview(path, status, ops, maxChars = DIFF_PREVIEW_MAX_CHARS) {
  const truncatedNote = '\n… (diff truncated)';
  const lines = [
    `--- ${status === 'created' ? '/dev/null' : `a/${path}`}`,
    `+++ ${status === 'deleted' ? '/dev/null' : `b/${path}`}`
  ];
  let used = lines[0].length + lines[1].length + 1;
  const push = (line) => {
    if (used + line.length + 1 > maxChars - truncatedNote.length) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };
  // `-start,count` / `+start,count`; an empty side is shown as the line it sits after.
  const range = (start, count) => (count === 0 ? `${start - 1},0` : `${start}${count === 1 ? '' : `,${count}`}`);

  let truncated = false;
  let i = 0;
  let oldLine = 1;
  let newLine = 1;
  while (i < ops.length && !truncated) {
    if (ops[i].t === SAME) {
      oldLine++;
      newLine++;
      i++;
      continue;
    }
    // Changes separated by no more than their combined context share one hunk.
    let last = i;
    let gap = 0;
    for (let k = i + 1; k < ops.length && gap <= 2 * DIFF_CONTEXT_LINES; k++) {
      if (ops[k].t === SAME) gap++;
      else {
        last = k;
        gap = 0;
      }
    }
    const from = Math.max(0, i - DIFF_CONTEXT_LINES);
    const to = Math.min(ops.length - 1, last + DIFF_CONTEXT_LINES);
    let oldCount = 0;
    let newCount = 0;
    for (let k = from; k <= to; k++) {
      if (ops[k].t !== ADD) oldCount++;
      if (ops[k].t !== DEL) newCount++;
    }
    oldLine -= i - from;
    newLine -= i - from;
    truncated = !push(`@@ -${range(oldLine, oldCount)} +${range(newLine, newCount)} @@`);
    for (let k = from; k <= to && !truncated; k++) {
      const op = ops[k];
      truncated = !push(`${op.t === SAME ? ' ' : op.t === DEL ? '-' : '+'}${clipLine(op.s)}`);
      if (op.t !== ADD) oldLine++;
      if (op.t !== DEL) newLine++;
    }
    i = to + 1;
  }
  const text = lines.join('\n');
  return truncated ? `${text}${truncatedNote}` : text;
}

/**
 * One file's change. `addedLines` / `removedLines` / `diffPreview` are the canonical fields;
 * `added` / `removed` / `diff` repeat them under the names the workbench's shim renders.
 * @returns {{ path: string, status: 'modified'|'created'|'deleted', addedLines: number, removedLines: number, diffPreview: string, added: number, removed: number, diff: string }}
 */
function fileDiff(path, status, oldText, newText) {
  const ops = lineOps(oldText, newText);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.t === ADD) added++;
    else if (op.t === DEL) removed++;
  }
  const diff = unifiedPreview(path, status, ops);
  return { path, status, addedLines: added, removedLines: removed, diffPreview: diff, added, removed, diff };
}

/**
 * Read every `.typ` file under `cwd` into `{ files: Map<relPosixPath, content>, complete }`.
 * Symlinks are never followed. `complete` is false when a cap or a read error left a `.typ` file
 * out, i.e. when "not in `files`" does not prove "does not exist".
 */
export async function scanTypFiles(cwd) {
  const files = new Map();
  let complete = true;
  if (typeof cwd !== 'string' || !cwd.trim() || !existsSync(cwd)) return { files, complete };

  const root = resolve(cwd);
  const dirs = [root];
  const depths = [0];
  for (let d = 0; d < dirs.length; d++) {
    let dirents;
    try {
      dirents = await readdir(dirs[d], { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const entry of dirents) {
      if (entry.isDirectory()) {
        if (TYP_SNAPSHOT_SKIP_DIRS.has(entry.name)) continue;
        if (depths[d] >= TYP_SCAN_MAX_DEPTH || dirs.length >= TYP_SCAN_MAX_DIRS) {
          complete = false;
          continue;
        }
        dirs.push(join(dirs[d], entry.name));
        depths.push(depths[d] + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.typ')) {
        if (files.size >= TYP_SNAPSHOT_MAX_FILES) {
          complete = false;
          continue;
        }
        const full = join(dirs[d], entry.name);
        try {
          // Only UTF-8 is snapshotted: restoring re-encodes the stored string, which must be lossless.
          if ((await stat(full)).size > TYP_SNAPSHOT_MAX_BYTES) {
            complete = false;
            continue;
          }
          const bytes = await readFile(full);
          if (!isUtf8(bytes)) {
            complete = false;
            continue;
          }
          files.set(relative(root, full).split(sep).join('/'), bytes.toString('utf8'));
        } catch {
          complete = false;
        }
      }
    }
  }
  return { files, complete };
}

/** `Map<relPosixPath, content>` of the `.typ` files under `cwd`; empty when `cwd` is missing. */
export async function snapshotTypFiles(cwd) {
  return (await scanTypFiles(cwd)).files;
}

/**
 * Compare two `snapshotTypFiles` results into per-file entries (see `fileDiff` for the fields).
 * Files only in `after` count as created only when `created` is on: that needs a `before` that
 * captured every `.typ` file, or an older unseen file would be mistaken for a new one.
 */
export function diffTypFiles(before, after, { created = true } = {}) {
  const files = [];
  for (const [path, oldText] of before) {
    if (!after.has(path)) files.push(fileDiff(path, 'deleted', oldText, null));
    else if (!sameText(oldText, after.get(path))) files.push(fileDiff(path, 'modified', oldText, after.get(path)));
  }
  if (created) {
    for (const [path, newText] of after) {
      if (!before.has(path)) files.push(fileDiff(path, 'created', null, newText));
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * `.typ` changes under `snap.cwd` since `snap` (`{ cwd, before, complete }` from `scanTypFiles`).
 * `partial` is set when not every file was tracked.
 */
export async function diffSnapshot(snap) {
  const scan = await scanTypFiles(snap.cwd);
  const root = resolve(snap.cwd);
  const tracked = new Map();
  let partial = !snap.complete || !scan.complete;
  for (const [rel, text] of snap.before) {
    if (scan.files.has(rel) || !existsSync(resolve(root, rel))) tracked.set(rel, text);
    else partial = true; // still on disk but outside the scan caps: its changes cannot be judged
  }
  // Only a complete "before" scan proves an unseen file is new. Otherwise reverting could delete a paper file.
  const files = diffTypFiles(tracked, scan.files, { created: snap.complete });
  return { files, partial };
}

/**
 * Put the `.typ` files under `snap.cwd` back the way `snap` saw them: rewritten and deleted files are
 * restored, files created since are removed. Every path is checked to stay inside `snap.cwd` before
 * anything is written. Resolves `{ ok, restored }` or `{ ok: false, error }`.
 */
export async function restoreSnapshot(snap) {
  const root = resolve(snap.cwd);
  const inside = root.endsWith(sep) ? root : `${root}${sep}`;
  const target = (rel) => {
    const abs = resolve(root, rel);
    return abs.startsWith(inside) ? abs : null;
  };
  try {
    const { files } = await diffSnapshot(snap);
    // Validate every path before touching the disk, so a bad one leaves the paper as it is.
    if (files.some((f) => !target(f.path))) {
      return { ok: false, error: 'Snapshot contains a path outside the paper directory' };
    }
    const restored = [];
    for (const f of files) {
      const abs = target(f.path);
      if (f.status === 'created') {
        await rm(abs, { force: true });
      } else {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, snap.before.get(f.path), 'utf8');
      }
      restored.push(f.path);
    }
    return { ok: true, restored };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** Of several workspaces opened on one folder, the folder's own one (not an extra `::workspace:` instance). */
function preferFolderWorkspace(candidates) {
  return candidates.find((w) => !String(w?.worktreeId || '').includes('::workspace:')) || candidates[0] || null;
}

export class OrcaSessionManager {
  /**
   * @param {{ store: any, logger?: any, cli?: { runOrcaJson: typeof runOrcaJson } }} opts
   */
  constructor({ store, logger = null, cli = { runOrcaJson }, pollIntervalMs = 1200 }) {
    this.store = store;
    this.logger = logger;
    this.cli = cli;
    this.pollIntervalMs = pollIntervalMs;
    this.sessionsFile = join(store.root, 'orca-sessions.json');
    this.sessions = null;
    this.saving = null;

    /** @type {Map<string, Set<{ req: any, res: any, ping: ReturnType<typeof setInterval>, closed: boolean }>>} */
    this.followers = new Map();
    /** @type {Map<string, number>} */
    this.seqCounters = new Map();
    /** @type {Map<string, { cancelled: boolean }>} */
    this.activeTurns = new Map();
    /** @type {Set<string>} */
    this.ownRpcIds = new Set();
    /** @type {Map<string, { turnId: string, cwd: string, before: Map<string, string>, complete: boolean, createdAt: number }>} */
    this.turnSnapshots = new Map();
    /** @type {Map<string, { turnId: string, sessionId: string, cwd: string, files: Array<Record<string, any>>, partial: boolean, createdAt: number }>} */
    this.lastTurnDiff = new Map();

    this.modelCache = { at: 0, groups: null, installed: null, agents: null };
    this.worktreeCache = { at: 0, list: [] };
    this.closed = false;
  }

  async #loadSessions() {
    if (this.sessions) return this.sessions;
    try {
      const raw = await readFile(this.sessionsFile, 'utf8');
      const parsed = JSON.parse(raw);
      this.sessions = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      this.sessions = {};
    }
    return this.sessions;
  }

  async #saveSessions() {
    const map = await this.#loadSessions();
    this.saving = (this.saving || Promise.resolve())
      .then(async () => {
        await mkdir(dirname(this.sessionsFile), { recursive: true });
        const tmp = `${this.sessionsFile}.tmp`;
        await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8');
        await rename(tmp, this.sessionsFile);
      })
      .catch((err) => {
        this.logger?.write?.(`[orca-session] saveSessions failed: ${err?.message || err}`);
      });
    return this.saving;
  }

  #nextSeq(sessionId) {
    const cur = this.seqCounters.get(sessionId) || 1;
    this.seqCounters.set(sessionId, cur + 1);
    return cur;
  }

  #pushFrame(sessionId, frame) {
    const set = this.followers.get(sessionId);
    if (!set || set.size === 0) return;
    const payload = `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;
    for (const sub of [...set]) {
      if (sub.closed) {
        set.delete(sub);
        continue;
      }
      try {
        sub.res.write(payload);
      } catch {
        this.#removeFollower(sessionId, sub);
      }
    }
  }

  #pushEvent(sessionId, event) {
    const seq = typeof event.seq === 'number' ? event.seq : this.#nextSeq(sessionId);
    const cur = this.seqCounters.get(sessionId) || 1;
    if (seq >= cur) this.seqCounters.set(sessionId, seq + 1);
    this.#pushFrame(sessionId, {
      type: 'event',
      event: { time: Date.now(), ...event, seq }
    });
  }

  #removeFollower(sessionId, sub) {
    if (!sub || sub.closed) return;
    sub.closed = true;
    clearInterval(sub.ping);
    const set = this.followers.get(sessionId);
    if (set) {
      set.delete(sub);
      if (set.size === 0) this.followers.delete(sessionId);
    }
  }

  async #getWorktrees(force = false) {
    if (!force && this.worktreeCache.list.length && Date.now() - this.worktreeCache.at < WORKTREE_CACHE_TTL_MS) {
      return this.worktreeCache.list;
    }
    const r = await this.cli.runOrcaJson(['worktree', 'ps', '--limit', '50'], { timeoutMs: 10_000 });
    const list = r.ok && Array.isArray(r.result?.worktrees) ? r.result.worktrees : [];
    if (r.ok) {
      this.worktreeCache = { at: Date.now(), list };
    }
    return list;
  }

  /**
   * Best `--worktree` selector for a paper directory: the workspace opened on that folder (its own
   * one when the folder is open in several), else the longest workspace containing it.
   * `isSubfolder` is true when `cwd` sits inside the matched worktree rather than being it, in which
   * case the prompt still has to name the paper directory.
   */
  async findWorkspaceSelector(cwd) {
    return this.#findWorktreeSelector(cwd);
  }

  async #findWorktreeSelector(cwd) {
    const none = { selector: null, isSubfolder: false };
    if (typeof cwd !== 'string' || !cwd) return none;
    const target = normPath(cwd);
    const pickSelector = (w) =>
      w.identity?.key
        ? `identity:${w.identity.key}`
        : w.address?.worktree
          ? w.address.worktree
          : w.worktreeId
            ? `id:${w.worktreeId}`
            : null;

    const list = await this.#getWorktrees();
    const exact = preferFolderWorkspace(list.filter((w) => normPath(w?.path) === target));
    const exactSelector = exact ? pickSelector(exact) : null;
    if (exactSelector) return { selector: exactSelector, isSubfolder: false };

    // Longest listed ancestor: the paper folder inside a repo worktree.
    let ancestorDepth = 0;
    let ancestors = [];
    for (const w of list) {
      const p = normPath(w?.path);
      if (!p || !target.startsWith(`${p}/`) || p.length < ancestorDepth) continue;
      if (p.length > ancestorDepth) ancestors = [];
      ancestors.push(w);
      ancestorDepth = p.length;
    }
    const ancestor = preferFolderWorkspace(ancestors);
    const ancestorSelector = ancestor ? pickSelector(ancestor) : null;
    if (ancestorSelector) return { selector: ancestorSelector, isSubfolder: true };

    // A folder `worktree ps` does not list yet.
    if (existsSync(cwd)) return { selector: `path:${cwd}`, isSubfolder: false };
    return none;
  }

  async #getInstalledAgents() {
    if (this.modelCache.installed && Date.now() - this.modelCache.at < MODEL_CACHE_TTL_MS) {
      return this.modelCache.installed;
    }
    const r = await this.cli.runOrcaJson(['agent', 'installed'], { timeoutMs: 10_000 });
    const agents = r.ok && Array.isArray(r.result?.agents) ? r.result.agents : [];
    if (agents.length) {
      this.modelCache.installed = agents;
    }
    return agents;
  }

  /** Installed agents, or the bundled four when the CLI lists none, as `{ raw, list }`. */
  async #agentRoster() {
    const installed = await this.#getInstalledAgents();
    const raw = installed.length ? installed : FALLBACK_AGENTS;
    return { raw, list: normalizeAgents(raw) };
  }

  /** Installed agents as `{ id, name, default }`, falling back to the bundled four. */
  async getInstalledAgents() {
    return (await this.#agentRoster()).list;
  }

  async getInstalledAgentsMap() {
    const agents = await this.#getInstalledAgents();
    const out = {};
    for (const a of agents) {
      if (a?.id) out[String(a.id)] = true;
    }
    return out;
  }

  async getCurrentSelection() {
    const settings = (await this.store.getSettings()) || {};
    const saved = settings.orcaAgentSelection;
    if (saved && typeof saved === 'object' && saved.provider) {
      return {
        provider: String(saved.provider),
        model: saved.model ? String(saved.model) : null,
        reasoningEffort: saved.reasoningEffort ? String(saved.reasoningEffort) : null
      };
    }
    const installed = await this.#getInstalledAgents();
    const def = installed.find((a) => a.default) || installed[0] || { id: 'claude' };
    return {
      provider: String(def.id),
      model: null,
      reasoningEffort: null
    };
  }

  invalidateModelCache() {
    this.modelCache = { at: 0, groups: null, installed: null, agents: null };
  }

  /**
   * Agent groups with their models, plus the installed `agents` and the `default` selection with the
   * agent's own default model/effort filled in when the saved selection only names a provider.
   */
  async modelCatalog() {
    const current = await this.getCurrentSelection();
    if (!this.modelCache.groups || Date.now() - this.modelCache.at >= MODEL_CACHE_TTL_MS) {
      const { raw, list: agents } = await this.#agentRoster();

      const groups = await Promise.all(
        agents.map(async ({ id, name }) => {
          let models = [];
          try {
            const r = await this.cli.runOrcaJson(['agent', 'models', '--agent', id], {
              timeoutMs: MODEL_PROBE_TIMEOUT_MS
            });
            if (r.ok && Array.isArray(r.result?.models)) {
              models = r.result.models.filter((m) => m && m.id).map(normalizeModel);
            }
          } catch {
            /* fall back to default entry */
          }
          if (!models.length) {
            models = [{ id: 'default', name: `${name} (Default)`, isDefault: true, defaultEffort: null }];
          }
          return { id, name, models };
        })
      );

      this.modelCache = { at: Date.now(), groups, installed: raw, agents };
    }

    return {
      default: resolveDefaultSelection(current, this.modelCache.groups),
      groups: this.modelCache.groups,
      agents: this.modelCache.agents
    };
  }

  /** The agent's default model from the cached catalog (probing it first when cold), or `null`. */
  async #defaultModelOf(agentId) {
    if (!this.modelCache.groups) await this.modelCatalog().catch(() => null);
    const models = this.modelCache.groups?.find((g) => g.id === agentId)?.models || [];
    return models.find((m) => m.isDefault && m.id !== 'default') || models.find((m) => m.id !== 'default') || null;
  }

  /**
   * Persist the agent/model/effort selection and apply it to `sessionId`.
   * A live Orca session cannot change its agent or model (`orca agent send` keeps what it was
   * launched with). Switching agent there continues in a fresh draft and reports `nextSessionId`;
   * switching only the model keeps the conversation as it is, saves the choice for new conversations
   * and reports the model the conversation still runs as `sessionModel`.
   */
  async selectModel({ sessionId, provider, model, reasoningEffort, autoSwitchSession = true } = {}) {
    const prev = await this.getCurrentSelection();
    const nextProvider = provider ? String(provider) : prev.provider;
    // Another agent does not know the previous agent's model id or effort. When the caller switches
    // without having chosen a model (`undefined`, or the explicit `null` the workbench sends), start
    // from the new agent's own default model.
    const useAgentDefault = Boolean(provider) && nextProvider !== prev.provider && !model;
    const fresh = useAgentDefault ? await this.#defaultModelOf(nextProvider) : null;
    const nextModel = model ? String(model) : useAgentDefault ? (fresh?.id ?? null) : model === undefined ? prev.model : null;
    const nextEffort =
      reasoningEffort !== undefined
        ? reasoningEffort
          ? String(reasoningEffort)
          : null
        : useAgentDefault
          ? (fresh?.defaultEffort ?? null)
          : prev.reasoningEffort;
    const next = { provider: nextProvider, model: nextModel, reasoningEffort: nextEffort };
    await this.store.setSettings({ orcaAgentSelection: next });

    if (!sessionId) return { selected: next };
    const map = await this.#loadSessions();
    const entry = map[sessionId];
    if (!entry) return { selected: next };

    if (!entry.orcaSessionId) {
      // Nothing launched yet: the new agent simply takes over this draft.
      entry.agent = next.provider || entry.agent;
      entry.model = next.model;
      entry.reasoningEffort = next.reasoningEffort;
      await this.#saveSessions();
      return { selected: next };
    }

    if (next.provider && entry.agent && next.provider !== entry.agent) {
      let nextSessionId = null;
      if (autoSwitchSession !== false) {
        nextSessionId = (await this.createSession({ cwd: entry.cwd })).sessionId;
      }
      return {
        selected: next,
        switchedAgentOnLiveSession: true,
        previousAgent: entry.agent,
        newAgent: next.provider,
        nextSessionId
      };
    }

    // Same agent, other model: the launched conversation keeps its model; new ones take the choice.
    return {
      selected: next,
      keptLiveSession: true,
      sessionModel: {
        provider: entry.agent || next.provider,
        model: entry.model ?? null,
        reasoningEffort: entry.reasoningEffort ?? null
      }
    };
  }

  async modelInfo() {
    const cat = await this.modelCatalog();
    const models = [];
    const effortSet = new Set();
    for (const g of cat.groups) {
      for (const m of g.models) {
        const efforts = m.reasoning?.efforts ? [...m.reasoning.efforts] : null;
        if (efforts) efforts.forEach((e) => effortSet.add(e));
        models.push({
          provider: g.id,
          id: m.id,
          name: m.name,
          contextWindow: null,
          efforts
        });
      }
    }
    return {
      ok: true,
      models,
      current: cat.default,
      efforts: effortSet.size ? [...effortSet] : ['low', 'medium', 'high', 'xhigh']
    };
  }

  /**
   * Typwriter's own conversations, newest first. Orca's other chats are never listed, even in the
   * paper's own workspace; `orca agent list` only refreshes the time and title of conversations
   * Typwriter launched. Drafts that never got a message are forgotten after a week.
   */
  async listSessions() {
    const map = await this.#loadSessions();
    const now = Date.now();
    let pruned = false;
    for (const [key, entry] of Object.entries(map)) {
      const stale =
        entry &&
        isTypwriterEntry(entry) &&
        entry.blank &&
        !entry.orcaSessionId &&
        now - (Number(entry.updatedAt || entry.createdAt) || 0) > BLANK_DRAFT_TTL_MS;
      if (stale) {
        delete map[key];
        pruned = true;
      }
    }
    if (pruned) await this.#saveSessions();

    const agentRes = await this.cli.runOrcaJson(['agent', 'list'], { timeoutMs: 10_000 });

    const byKey = new Map();
    const byRealId = new Map();
    for (const entry of Object.values(map)) {
      if (!entry || !entry.sessionId || !isTypwriterEntry(entry)) continue;
      const item = {
        sessionId: entry.sessionId,
        updatedAt: entry.updatedAt || entry.createdAt || now,
        cwd: String(entry.cwd || '').replace(/\\/g, '/'),
        blank: Boolean(entry.blank),
        agent: entry.agent || 'claude',
        model: entry.model ?? null,
        reasoningEffort: entry.reasoningEffort ?? null,
        launched: Boolean(entry.orcaSessionId),
        title: entry.title || null
      };
      byKey.set(entry.sessionId, item);
      if (entry.orcaSessionId) byRealId.set(String(entry.orcaSessionId), item);
    }

    const liveAgents = agentRes.ok && Array.isArray(agentRes.result?.agents) ? agentRes.result.agents : [];
    for (const a of liveAgents) {
      const item = a?.orcaSessionId ? byRealId.get(String(a.orcaSessionId)) : null;
      if (!item) continue;
      item.updatedAt = Math.max(item.updatedAt, Number(a.updatedAt) || 0);
      if (!item.title && a.title) item.title = a.title;
    }

    const items = [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    return { items };
  }

  /**
   * Reattach `sessionId` when it is one of Typwriter's own conversations; anything else (an Orca
   * chat id, an unknown or forgotten id, or no id) starts a fresh draft for `cwd`.
   */
  async createSession({ cwd, sessionId } = {}) {
    const map = await this.#loadSessions();
    const sel = await this.getCurrentSelection();
    const cleanCwd = String(cwd || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');

    if (sessionId && isTypwriterEntry(map[sessionId])) {
      return { sessionId, agentPreset: map[sessionId].agent || sel.provider || 'claude' };
    }

    const draftId = `draft-${randomUUID()}`;
    map[draftId] = {
      sessionId: draftId,
      origin: 'typwriter',
      orcaSessionId: null,
      cwd: cleanCwd,
      agent: sel.provider || 'claude',
      model: sel.model,
      reasoningEffort: sel.reasoningEffort,
      title: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      blank: true
    };
    await this.#saveSessions();
    return { sessionId: draftId, agentPreset: map[draftId].agent };
  }

  /**
   * The stored conversation for `sessionId`. An id Typwriter does not know is never read as an Orca
   * chat: it behaves as an empty draft, and its first prompt launches a new conversation.
   */
  async #resolveSessionEntry(sessionId) {
    const map = await this.#loadSessions();
    if (map[sessionId]) return map[sessionId];
    return {
      sessionId,
      origin: 'typwriter',
      orcaSessionId: null,
      cwd: '',
      agent: (await this.getCurrentSelection()).provider || 'claude',
      model: null,
      reasoningEffort: null,
      blank: false
    };
  }

  async page({ sessionId, maxMessages = 100 } = {}) {
    const entry = await this.#resolveSessionEntry(sessionId);
    if (!entry.orcaSessionId) {
      return { records: [], hasMore: false };
    }
    const limit = Math.min(100, Math.max(1, Number(maxMessages) || 100));
    const r = await this.cli.runOrcaJson(
      ['agent', 'read', `orca_session_id:${entry.orcaSessionId}`, '--limit', String(limit)],
      { timeoutMs: 15_000 }
    );
    if (!r.ok || !Array.isArray(r.result?.entries)) {
      return { records: [], hasMore: false };
    }
    const records = entriesToWireEvents(r.result.entries, { ownRpcIds: this.ownRpcIds });
    if (records.length) {
      this.seqCounters.set(sessionId, records[records.length - 1].seq + 1);
    }
    return { records, hasMore: Boolean(r.result?.limited) };
  }

  async prompt({ sessionId, text, requestId } = {}) {
    if (!sessionId) throw new Error('Missing sessionId');
    const body = String(text || '').trim();
    if (!body) throw new Error('Empty prompt');

    const map = await this.#loadSessions();
    const entry = await this.#resolveSessionEntry(sessionId);
    const sel = await this.getCurrentSelection();
    const agent = entry.agent || sel.provider || 'claude';
    // The saved model belongs to the saved agent: a draft made under another agent must not borrow
    // it (`--agent claude --model <a Gemini id>`), so it launches with its own agent's default.
    const inherits = agent === sel.provider;
    const model = entry.model ?? (inherits ? sel.model : null);
    const effort = model ? (entry.reasoningEffort ?? (inherits ? sel.reasoningEffort : null)) : null;

    entry.blank = false;
    entry.updatedAt = Date.now();
    if (!entry.orcaSessionId) {
      // What the conversation launches with is what it keeps: record it for the model switcher.
      entry.agent = agent;
      entry.model = model ?? null;
      entry.reasoningEffort = effort ?? null;
    }
    if (!entry.title) {
      entry.title = readableTitle(body);
      this.#pushEvent(sessionId, { type: 'session/title', data: { title: entry.title } });
    }
    map[sessionId] = entry;
    await this.#saveSessions();

    if (requestId) this.ownRpcIds.add(requestId);
    // `abort` stops the turn's `agent wait` child when the workbench closes underneath it
    const turnState = { cancelled: false, abort: new AbortController() };
    this.activeTurns.set(sessionId, turnState);
    // Orca's edit tools read the whole file first: keep the agent inside the cited range.
    const outgoing = body.includes('[AG-EDIT]') ? `${body}${AGENT_EDIT_NOTE}` : body;

    if (!entry.orcaSessionId) {
      const worktreeInfo = await this.#findWorktreeSelector(entry.cwd);
      const settings = (await this.store.getSettings()) || {};
      let launchPrompt = outgoing;
      // Without a worktree the agent starts elsewhere; in an ancestor worktree it would roam the
      // whole repo. Either way, name the paper directory explicitly.
      if ((!worktreeInfo.selector || worktreeInfo.isSubfolder) && entry.cwd) {
        launchPrompt = `${paperDirectoryNote(entry.cwd)}\n\n${launchPrompt}`;
      }
      const preset = presetHeader(settings);
      if (preset) launchPrompt = `${preset}\n\n${launchPrompt}`;

      const args = ['agent', 'launch', '--agent', agent, '--surface', 'chat', '--prompt', launchPrompt];
      if (worktreeInfo.selector) args.push('--worktree', worktreeInfo.selector);
      if (model && model !== 'default') {
        args.push('--model', model);
        if (effort) args.push('--effort', effort);
      }

      await this.#beginTurnSnapshot(sessionId, entry.cwd);
      const r = await this.cli.runOrcaJson(args, { timeoutMs: 45_000 });
      if (!r.ok) {
        this.activeTurns.delete(sessionId);
        this.turnSnapshots.delete(sessionId);
        const msg = r.error || 'Failed to launch Orca agent';
        this.#pushEvent(sessionId, { type: 'turn/error', data: { error: msg } });
        throw new Error(msg);
      }

      const realId =
        r.result?.outcome?.sessionId ||
        r.result?.outcome?.orcaSessionId ||
        r.result?.orcaSessionId ||
        r.result?.sessionId ||
        r.result?.agent?.orcaSessionId ||
        null;

      if (realId) {
        entry.orcaSessionId = String(realId);
        map[sessionId] = entry;
        await this.#saveSessions();
        void this.#trackTurnCompletion(sessionId, entry.orcaSessionId, null, turnState);
      } else {
        this.activeTurns.delete(sessionId);
        this.#pushEvent(sessionId, {
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Agent started in Orca.' }] } }
        });
        this.#pushEvent(sessionId, { type: 'turn/end' });
      }
      return { accepted: true, sessionId };
    }

    await this.#beginTurnSnapshot(sessionId, entry.cwd);
    const r = await this.cli.runOrcaJson(
      ['agent', 'send', `orca_session_id:${entry.orcaSessionId}`, '--text', outgoing],
      { timeoutMs: 30_000 }
    );
    if (!r.ok) {
      this.activeTurns.delete(sessionId);
      this.turnSnapshots.delete(sessionId);
      const msg = r.error || 'Failed to send message to Orca agent';
      this.#pushEvent(sessionId, { type: 'turn/error', data: { error: msg } });
      throw new Error(msg);
    }

    const sendRequestId =
      r.result?.receipt?.requestId ||
      r.result?.mutation?.requestId ||
      r.result?.requestId ||
      r.result?.id ||
      null;
    void this.#trackTurnCompletion(sessionId, entry.orcaSessionId, sendRequestId, turnState);
    return { accepted: true, sessionId };
  }

  async #trackTurnCompletion(sessionId, orcaSessionId, sendRequestId, turnState) {
    const turnSnap = this.turnSnapshots.get(sessionId);
    try {
      const beforePage = await this.page({ sessionId, maxMessages: 100 });
      const seenTools = new Set(
        beforePage.records.filter((r) => r.type === 'tool/call' || r.type === 'tool/result').map((r) => `${r.type}:${r.data?.callId}`)
      );
      const initialAssistantCount = beforePage.records.filter((r) => r.type === 'assistant/message').length;
      let pushedAssistantCount = initialAssistantCount;
      let seenWorking = false;

      const ACTIVE_STATES = new Set(['working', 'running', 'queued', 'thinking', 'streaming']);
      const ERROR_STATES = new Set(['error', 'failed']);
      const ABORT_STATES = new Set(['interrupted', 'cancelled']);

      const pushNewEvents = (events) => {
        for (const ev of events) {
          if (ev.type === 'tool/call' || ev.type === 'tool/result') {
            const key = `${ev.type}:${ev.data?.callId}`;
            if (!seenTools.has(key)) {
              seenTools.add(key);
              this.#pushEvent(sessionId, ev);
            }
          }
        }
        const assistants = events.filter((e) => e.type === 'assistant/message');
        if (assistants.length > pushedAssistantCount) {
          for (let i = pushedAssistantCount; i < assistants.length; i++) {
            this.#pushEvent(sessionId, assistants[i]);
          }
          pushedAssistantCount = assistants.length;
        }
        return assistants;
      };

      const emitTurnDiffIfAny = async () => {
        // A newer turn on this session replaced the snapshot: that turn owns the diff.
        if (!turnSnap || this.turnSnapshots.get(sessionId) !== turnSnap) return;
        try {
          const { files, partial } = await this.#diffSince(turnSnap);
          // The scan is async: an aborted turn must not be summarized after its `turn/aborted`.
          if (this.closed || turnState.cancelled) return;
          if (!files.length) {
            this.lastTurnDiff.delete(sessionId);
            return;
          }
          const diff = { turnId: turnSnap.turnId, sessionId, cwd: turnSnap.cwd, files, partial, createdAt: Date.now() };
          this.lastTurnDiff.set(sessionId, diff);
          this.#pushEvent(sessionId, { type: 'typwriter/turn-diff', data: diff });
        } catch (err) {
          this.logger?.write?.(`[orca-session] turn diff failed: ${err?.message || err}`);
        }
      };
      const finishTurn = async () => {
        await emitTurnDiffIfAny();
        // The diff scan is async: the turn may have been cancelled or the manager closed meanwhile.
        if (this.closed || turnState.cancelled) return;
        this.#pushEvent(sessionId, { type: 'turn/end' });
      };

      let waitSettled = false;
      const waitPromise = sendRequestId
        ? this.cli.runOrcaJson(['agent', 'wait', String(sendRequestId), '--timeout', '300'], {
            timeoutMs: 310_000,
            signal: turnState.abort.signal
          }).finally(() => {
            waitSettled = true;
          })
        : null;

      const startedAt = Date.now();
      const deadline = startedAt + 300_000;
      while (!this.closed && !turnState.cancelled && Date.now() < deadline) {
        if (waitPromise && waitSettled) break;
        const elapsed = Date.now() - startedAt;
        const delay = elapsed < POLL_FAST_WINDOW_MS ? Math.min(this.pollIntervalMs, POLL_FAST_MS) : Math.min(this.pollIntervalMs, POLL_SLOW_MS);
        await new Promise((r) => setTimeout(r, delay));
        if (this.closed || turnState.cancelled) break;
        if (waitPromise && waitSettled) break;

        const r = await this.cli.runOrcaJson(
          ['agent', 'read', `orca_session_id:${orcaSessionId}`, '--limit', '100'],
          { timeoutMs: 12_000 }
        );
        if (!r.ok || !Array.isArray(r.result?.entries)) continue;

        const events = entriesToWireEvents(r.result.entries, { ownRpcIds: this.ownRpcIds });
        pushNewEvents(events);

        const state = typeof r.result?.state === 'string' ? r.result.state.toLowerCase() : '';
        if (ACTIVE_STATES.has(state)) {
          seenWorking = true;
        }

        // When `agent wait` is tracking an `agent send` turn, let waitPromise authoritatively
        // decide turn completion so we never mistake the previous turn's lingering `done` state.
        if (!waitPromise) {
          if (ERROR_STATES.has(state)) {
            this.#pushEvent(sessionId, { type: 'turn/error', data: { error: r.error || 'Agent turn failed' } });
            return;
          }
          if (ABORT_STATES.has(state)) {
            this.#pushEvent(sessionId, { type: 'turn/aborted' });
            return;
          }
          if (state === 'done' && (pushedAssistantCount > initialAssistantCount || seenWorking || Date.now() - startedAt >= 5000)) {
            await finishTurn();
            return;
          }
          if (!state && pushedAssistantCount > initialAssistantCount) {
            await finishTurn();
            return;
          }
        }
      }

      if (this.closed || turnState.cancelled) return;

      if (waitPromise) {
        const wr = await waitPromise;
        const r = await this.cli.runOrcaJson(
          ['agent', 'read', `orca_session_id:${orcaSessionId}`, '--limit', '100'],
          { timeoutMs: 12_000 }
        );
        const events = r.ok && Array.isArray(r.result?.entries) ? entriesToWireEvents(r.result.entries, { ownRpcIds: this.ownRpcIds }) : [];
        pushNewEvents(events);

        const status = wr.result?.status;
        if (wr.ok || status === 'done' || status === 'shared') {
          await finishTurn();
        } else {
          this.#pushEvent(sessionId, { type: 'turn/error', data: { error: wr.error || 'Agent turn failed' } });
        }
      } else {
        await finishTurn();
      }
    } catch (err) {
      if (!this.closed && !turnState.cancelled) {
        this.#pushEvent(sessionId, { type: 'turn/error', data: { error: err?.message || String(err) } });
      }
    } finally {
      if (this.activeTurns.get(sessionId) === turnState) {
        this.activeTurns.delete(sessionId);
      }
    }
  }

  /** Capture the paper's `.typ` files right before a turn, so the turn can be summarized and reverted. */
  async #beginTurnSnapshot(sessionId, cwd) {
    // Once this turn replaces the previous snapshot, the previous turn can no longer be reverted.
    this.lastTurnDiff.delete(sessionId);
    this.turnSnapshots.delete(sessionId);
    try {
      if (typeof cwd !== 'string' || !cwd || !existsSync(cwd)) return;
      const { files, complete } = await scanTypFiles(cwd);
      this.turnSnapshots.set(sessionId, { turnId: randomUUID(), cwd, before: files, complete, createdAt: Date.now() });
    } catch (err) {
      this.logger?.write?.(`[orca-session] turn snapshot failed: ${err?.message || err}`);
    } finally {
      // The entry is re-set on every turn, so insertion order runs least-recent first.
      for (const stale of this.turnSnapshots.keys()) {
        if (this.turnSnapshots.size <= TURN_SNAPSHOT_MAX_SESSIONS) break;
        this.turnSnapshots.delete(stale);
        this.lastTurnDiff.delete(stale);
      }
    }
  }

  /** `.typ` changes since `snap`. `partial` is set when not every file was tracked. */
  async #diffSince(snap) {
    return diffSnapshot(snap);
  }

  /** Diff of the last finished turn of `sessionId`, or `null` when it changed no `.typ` file. */
  async getLastTurnDiff({ sessionId } = {}) {
    return { ok: true, diff: (sessionId && this.lastTurnDiff.get(sessionId)) || null };
  }

  /**
   * Put the paper's `.typ` files back the way they were before the last turn: rewritten and deleted
   * files are restored from the snapshot, files the turn created are removed.
   */
  async revertLastTurn({ sessionId, turnId } = {}) {
    const snap = sessionId ? this.turnSnapshots.get(sessionId) : null;
    if (!snap || (turnId && snap.turnId !== turnId)) {
      return { ok: false, error: 'No revertable snapshot found for this turn' };
    }
    if (this.activeTurns.has(sessionId)) {
      return { ok: false, error: 'Cannot revert while the agent is still working on this turn' };
    }
    const r = await restoreSnapshot(snap);
    if (r.ok) {
      this.lastTurnDiff.delete(sessionId);
      this.turnSnapshots.delete(sessionId);
    }
    return r;
  }

  /**
   * Rename one of Typwriter's conversations. A launched one is renamed in Orca too
   * (`orca chat rename`), so its tab and Session History show the same name.
   */
  async renameSession({ sessionId, title } = {}) {
    const name = String(title || '').trim().slice(0, 120);
    if (!name) return { ok: false, error: 'Empty title' };
    const map = await this.#loadSessions();
    const entry = sessionId ? map[sessionId] : null;
    if (!entry || !isTypwriterEntry(entry)) return { ok: false, error: 'Unknown conversation' };
    entry.title = name;
    await this.#saveSessions();
    let orca = null;
    if (entry.orcaSessionId) {
      const r = await this.cli.runOrcaJson(['chat', 'rename', '--session', String(entry.orcaSessionId), '--name', name], { timeoutMs: 10_000 });
      orca = r.ok ? true : r.error || false;
    }
    this.#pushEvent(sessionId, { type: 'session/title', data: { title: name } });
    return { ok: true, title: name, renamedInOrca: orca === true, ...(orca && orca !== true ? { orcaError: orca } : {}) };
  }

  /**
   * Drop a conversation from Typwriter's list. Orca has no way to delete a chat, so a launched one
   * stays in Orca's own history; Typwriter just stops showing it.
   */
  async forgetSession({ sessionId } = {}) {
    const map = await this.#loadSessions();
    if (!sessionId || !map[sessionId]) return { ok: false, error: 'Unknown conversation' };
    const turn = this.activeTurns.get(sessionId);
    if (turn) {
      turn.cancelled = true;
      turn.abort?.abort();
      this.activeTurns.delete(sessionId);
    }
    delete map[sessionId];
    this.turnSnapshots.delete(sessionId);
    this.lastTurnDiff.delete(sessionId);
    await this.#saveSessions();
    return { ok: true };
  }

  /** Where the session's live Orca agent is (`orca agent show`), for opening it in Orca's UI. */
  async openInOrca({ sessionId } = {}) {
    const entry = sessionId ? await this.#resolveSessionEntry(sessionId) : null;
    if (!entry?.orcaSessionId) {
      return { ok: false, error: 'Session has not been launched in Orca yet' };
    }
    const r = await this.cli.runOrcaJson(['agent', 'show', `orca_session_id:${entry.orcaSessionId}`], { timeoutMs: 5000 });
    return { ok: true, orcaSessionId: entry.orcaSessionId, agent: entry.agent, show: r.ok ? r.result : null };
  }

  async cancel({ sessionId } = {}) {
    if (!sessionId) return { ok: true };
    const turn = this.activeTurns.get(sessionId);
    if (turn) {
      turn.cancelled = true;
      this.activeTurns.delete(sessionId);
    }
    this.#pushEvent(sessionId, { type: 'turn/aborted' });
    return { ok: true };
  }

  async follow(sessionId, req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.write(': orca-session\n\n');

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        this.#removeFollower(sessionId, sub);
      }
    }, 25_000);
    ping.unref?.();

    const sub = { req, res, ping, closed: false };
    let set = this.followers.get(sessionId);
    if (!set) {
      set = new Set();
      this.followers.set(sessionId, set);
    }
    set.add(sub);

    req.on('close', () => this.#removeFollower(sessionId, sub));

    try {
      const { records } = await this.page({ sessionId, maxMessages: 100 });
      if (!sub.closed && !this.closed) {
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', records })}\n\n`);
      }
    } catch {
      if (!sub.closed && !this.closed) {
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', records: [] })}\n\n`);
      }
    }
  }

  async close() {
    this.closed = true;
    for (const turn of this.activeTurns.values()) {
      turn.cancelled = true;
      // Its `agent wait` child polls Orca for up to five minutes, and nobody is left to hear it
      turn.abort?.abort();
    }
    this.activeTurns.clear();
    for (const [sessionId, set] of [...this.followers.entries()]) {
      for (const sub of [...set]) {
        this.#removeFollower(sessionId, sub);
        try {
          sub.res.end();
        } catch {
          /* ignore */
        }
      }
    }
    this.followers.clear();
    this.turnSnapshots.clear();
    this.lastTurnDiff.clear();
  }

  /**
   * After close() the manager takes workbench sessions again. What close() dropped (followers,
   * turn snapshots, last turn diffs) stays dropped: the reopened workbench starts over.
   */
  reopen() {
    this.closed = false;
  }
}
