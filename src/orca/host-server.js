// Orca Loopback HTTP Host Server for Typwriter.
// Hardened for Issue #1:
//   - Per-session random 256-bit bearer token (`X-Typwriter-Token` / `Authorization: Bearer` / HttpOnly SameSite=Strict cookie)
//   - Strict `Host: 127.0.0.1:<port>` + same-origin `Origin` / `Sec-Fetch-Site` enforcement
//   - Required `Content-Type: application/json` on JSON POST APIs
//   - realpath workspace boundary confinement via orca-rpc + fsops
//   - Fast teardown tracking all SSE ping timers & open keep-alive sockets
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Store, orcaBinDir, orcaDataHome } from '../host/state.js';
import { assertInsideRoots } from '../host/fsops.js';
import { setOriginHint } from '../host/rpc.js';
import { clearPreviewHtmlCache, preparedPreviewHtml } from '../host/previewPage.js';
import { Terminals } from '../host/term.js';
import { LspHost } from '../host/lsp.js';
import { appFilePath, injectIndex, readIndex, sendJson, serveFileBytes, serveStatic } from '../host/static.js';
import { PreviewPageServer } from '../host/previewServer.js';
import { createLogger } from '../host/log.js';
import { WorkspaceWatcher } from '../host/watch.js';
import { hostBuild, hostStale } from '../host/host-build.js';
import { openFolderDialog } from '../host/dialog.js';
import { cleanDirList, findExecutable, findTinymist, resolveToolDirs, userToolDirs } from '../host/programs.js';
import { TypstProjectCompiler } from '../host/typst-compile.js';
import * as wordexport from '../host/wordexport.js';

import { browseList, browseMkdir } from './fs-browse.js';
import { normalizeOrcaLocale, workerStrings } from './locale.js';
import { runOrcaJson } from './orca-cli.js';
import * as orcaEnv from './orca-env.js';
import { createOrcaDispatch } from './orca-rpc.js';
import { OrcaSessionManager } from './orca-session.js';
import { RegionEditManager } from './region-edit.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..');
const BASE = '/typwriter';
const SESSION_COOKIE = 'typwriter_session';
const UI_REV_COOKIE = 'typwriter_ui_rev';

const MAX_EVENT_QUEUE_BYTES = 1024 * 1024;
const MAX_PENDING_FRAMES = 500;
const isLspFrame = (frame) => frame.startsWith('event: typst:lsp:');

// Only share reads that don't start a session, consume a result or modify the project.
const SHARED_READS = new Set([
  'fs:scan', 'fs:tree', 'fs:treeScan', 'fs:search', 'fs:read', 'fs:stat', 'fs:probe',
  'git:status', 'git:log', 'git:fileLog', 'git:show', 'git:showAt', 'git:fileAt',
  'git:changesIn', 'git:changesSince', 'git:branches', 'git:remotes', 'git:restoreInTheWay',
  'history:all', 'history:usage', 'history:list', 'history:read', 'history:readBatch',
  'doi:lookup', 'doi:search', 'doi:isbn', 'doi:pmid', 'zotero:probe', 'zotero:search',
  'templates:list', 'templates:survey', 'templates:universeIndex', 'templates:universeThumbnail',
  'typst:resolve', 'typst:packageFiles', 'toolchain:probe'
]);

/** Classify the selected CLI using the resolver's directory normalization and case rules. */
function typstSource(command, binDir, extraDirs) {
  const dir = dirname(command);
  const matches = (candidate) => cleanDirList([dir, candidate]).length === 1;
  // An empty environment excludes PATH. The default plugin bin counts as managed.
  if (resolveToolDirs({ binDir, env: {} }).some(matches)) return 'managed';
  if (resolveToolDirs({ extraDirs, pluginBin: '', env: {} }).some(matches)) return 'user';
  return 'path';
}

function sanitizePdfName(raw) {
  const base = String(raw || '')
    .split(/[\\/]/)
    .pop()
    .trim()
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .slice(0, 120);
  const name = base && base !== '.pdf' ? base : 'document';
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

/**
 * 跑一次 `-V`（不行再试 `--version`）拿版本行；起不来就 null。
 * 文件在、但不是这台机器能跑的可执行文件时，execFile 是**同步抛错**的（Windows 上 EFTYPE），
 * 并不走 error 事件：不接住它，一次状态查询就会整个失败。
 */
function probeVersion(exe) {
  if (!exe) return Promise.resolve(null);
  const attempt = (args) =>
    new Promise((resolveFn) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolveFn(value);
      };
      let child;
      try {
        child = execFile(exe, args, { encoding: 'utf8', timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
          done(err ? null : (stdout || stderr || '').trim().split(/\r?\n/)[0] || 'available');
        });
      } catch {
        done(null);
        return;
      }
      child.on('error', () => done(null));
    });
  return attempt(['-V']).then((line) => line ?? attempt(['--version']));
}

// Keep just the current key per host. A slow lookup stays shared until it settles,
// and a rejected lookup can be retried immediately.
function cachedLookup(previous, key, ttl, load) {
  if (previous && previous.key === key && previous.expires > Date.now()) return previous;
  const entry = { key, expires: Infinity };
  entry.promise = load().then(
    (value) => {
      entry.expires = Date.now() + ttl;
      return value;
    },
    (error) => {
      entry.expires = 0;
      throw error;
    }
  );
  return entry;
}

function parseCookies(header) {
  const out = Object.create(null);
  const raw = String(header || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function lockedHtmlPage(locale) {
  const s = workerStrings(locale);
  return `<!doctype html>
<html lang="${escapeHtml(normalizeOrcaLocale(locale))}">
<head><meta charset="utf-8"><title>${escapeHtml(s.lockedTitle)}</title>
<style>body{font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#111318;color:#e5e7eb}
main{max-width:460px;padding:28px;border:1px solid #2a2f3a;border-radius:12px;background:#181b22;box-shadow:0 12px 40px rgba(0,0,0,.4)}
h1{margin:0 0 10px;font-size:18px}p{margin:0;color:#9ca3af}</style></head>
<body><main><h1>${escapeHtml(s.lockedTitle)}</h1><p>${escapeHtml(s.lockedBody)}</p></main></body></html>`;
}

/** Inject session token + Orca locale + theme + bootstrap into Typwriter index.html safely. */
function injectOrcaIndex(html, { bootstrap, base, token, locale, theme }) {
  const safeJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  const injected = `<script>window.__TYPWRITER_TOKEN__=${safeJson(token)};window.__TYPWRITER_LOCALE__=${safeJson(locale)};window.__TYPWRITER_THEME__=${safeJson(theme ?? null)};</script>`;
  const withBoot = injectIndex(html, { bootstrap, base });
  const at = withBoot.indexOf('<script');
  if (at < 0) return withBoot.replace('</head>', `${injected}</head>`);
  return withBoot.slice(0, at) + injected + withBoot.slice(at);
}

export async function listTypFiles(root, max = 80) {
  if (!root || !existsSync(root)) return [];
  const out = [];
  const skip = new Set(['node_modules', '.git', '.texpile', 'out', 'output', 'build', '__pycache__']);
  async function walk(dir, depth) {
    if (depth > 5 || out.length >= max) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (out.length >= max) break;
      if (e.isDirectory()) {
        if (!skip.has(e.name)) await walk(join(dir, e.name), depth + 1);
      } else if (e.isFile() && /\.typ$/i.test(e.name)) {
        out.push(relative(root, join(dir, e.name)).replace(/\\/g, '/'));
      }
    }
  }
  await walk(root, 0);
  return out.sort();
}

export function parseTypstOutline(text) {
  const lines = String(text || '').split(/\r?\n/);
  const headings = [];
  const labels = [];
  const citations = new Set();
  const figures = [];
  let inCode = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;

    const h = /^(=+)\s+(.+?)(?:\s+<([A-Za-z0-9_.:-]+)>)?\s*$/.exec(line);
    if (h) {
      headings.push({ line: lineNo, level: h[1].length, title: h[2].trim(), label: h[3] || null });
    }
    for (const m of line.matchAll(/<([A-Za-z0-9_.:-]+)>/g)) {
      labels.push({ line: lineNo, label: m[1] });
    }
    for (const m of line.matchAll(/@([A-Za-z0-9_.:-]+)/g)) {
      citations.add(m[1]);
    }
    if (/^\s*#?figure\s*\(/.test(line)) {
      figures.push({ line: lineNo, preview: line.trim().slice(0, 100) });
    }
  }
  return {
    headings,
    labelsCount: labels.length,
    citationsCount: citations.size,
    figuresCount: figures.length
  };
}

export class OrcaTypwriterHostServer {
  #toolchain;
  #projectFiles;
  #idleTimer = null;

  constructor({
    pluginRoot = DEFAULT_PLUGIN_ROOT,
    dataRoot = orcaDataHome(),
    binDir = orcaBinDir(),
    preferredPort = 24780,
    idleReclaimMs = 60_000,
    extraBinDirs = [],
    locale = process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'en',
    orcaTheme = null,
    onToolchainDirChange = null,
    cli = { runOrcaJson },
    onLog = null
  } = {}) {
    this.pluginRoot = pluginRoot;
    this.dataRoot = dataRoot;
    this.binDir = binDir;
    this.preferredPort = preferredPort;
    this.idleReclaimMs = idleReclaimMs;
    this.extraBinDirs = extraBinDirs;
    this.orcaLocale = locale;
    this.orcaTheme = orcaTheme === 'dark' || orcaTheme === 'light' ? orcaTheme : null;
    this.orcaTypography = null;
    this.orcaToolchainBinDir = Array.isArray(extraBinDirs) && extraBinDirs[0] ? String(extraBinDirs[0]).trim() : '';
    this.onToolchainDirChange = onToolchainDirChange;
    this.onLog = onLog;

    this.authToken = randomBytes(32).toString('hex');
    this.appDir = join(pluginRoot, 'app');
    this.shimFile = join(pluginRoot, 'src', 'browser', 'shim.js');

    this.store = new Store(dataRoot);
    // LSP / 终端找工具时同步读 store.state 里的 toolchainDirs：先把设置加载进来，
    // 否则第一个 start/spawn 看到的是空状态。
    void this.store.load().catch(() => {});
    this.logger = createLogger(dataRoot);
    this.clients = new Map();
    this.pendingReads = new Map();
    // A write invalidates shared results without ending the underlying reads.
    this.inFlightReads = new Set();
    this.pingTimers = new Set();
    this.pendingFrames = [];
    this.pendingFrameBytes = 0;
    this.claimedRoots = new Set();

    this.installEvents = new EventEmitter();
    this.emit = (channel, payload) => {
      // The sidebar can install even when the browser server is stopped or has no SSE clients.
      if (channel === 'typst:tinymist:progress' || channel === 'typst:tinymist:finished') {
        if (channel === 'typst:tinymist:finished') this.#toolchain = null;
        this.installEvents.emit(channel, payload);
      }
      const frame = `event: ${channel}\ndata: ${JSON.stringify(payload)}\n\n`;
      if (this.clients.size === 0) {
        // Between close() and the next start() no page is listening: what the children still emit
        // as they go down would only be replayed to the next workbench.
        if (this.stopped) return;
        const bytes = Buffer.byteLength(frame);
        if (bytes > MAX_EVENT_QUEUE_BYTES) return;
        this.pendingFrames.push(frame);
        this.pendingFrameBytes += bytes;
        while (this.pendingFrames.length > MAX_PENDING_FRAMES || this.pendingFrameBytes > MAX_EVENT_QUEUE_BYTES) {
          const stale = this.pendingFrames.findIndex(isLspFrame);
          this.#dropPendingFrame(stale < 0 ? 0 : stale);
        }
        return;
      }
      for (const send of this.clients.values()) send(frame);
    };

    // 工具目录不再永久前置进 process.env.PATH：那样设置里删掉的目录会一直留在 PATH 里，
    // 被删的工具照样找得到。每个用到工具的地方在启动进程前按当前设置现拼环境（programs.js）。
    this.customBinDirs = [];
    const toolDirs = () => this.#userToolDirs();
    this.terminals = new Terminals(this.emit, binDir, { getExtraDirs: toolDirs });
    this.watcher = new WorkspaceWatcher(this.emit, this.logger);
    this.lsp = new LspHost(binDir, this.emit, this.logger, join(dataRoot, 'lsp-children.json'), { getExtraDirs: toolDirs });
    // Legacy DSH ACP is retired in Orca: agents run through OrcaSessionManager. This inert stub only
    // fills the `acp` slot the upstream dispatch expects, and never spawns `dsh`.
    this.acp = {
      detect: () => ({}),
      start: async () => ({ ok: false, reason: 'orca-native' }),
      prompt: async () => ({ ok: false, error: 'Legacy ACP disabled' }),
      cancel: () => {},
      answer: () => {},
      setConfig: async () => ({}),
      chats: async () => [],
      openChat: async () => ({ ok: false }),
      close: () => {}
    };
    this.previewServer = new PreviewPageServer(this.logger);
    this.compiler = new TypstProjectCompiler({ binDir, logger: this.logger, store: this.store, getExtraDirs: toolDirs });

    this.orcaSession = new OrcaSessionManager({ store: this.store, logger: this.logger, cli });
    // Selection edits run in throwaway terminal agents, closed once kept or reverted.
    this.regionEdits = new RegionEditManager({ store: this.store, logger: this.logger, cli, sessions: this.orcaSession });

    this.dispatch = createOrcaDispatch({
      store: this.store,
      terminals: this.terminals,
      lsp: this.lsp,
      acp: this.acp,
      appDir: this.appDir,
      binDir,
      clearPendingLsp: () => this.#clearPendingLsp(),
      previewServer: this.previewServer,
      logger: this.logger,
      watcher: this.watcher,
      emit: this.emit,
      allowedRoots: () => this.#allowedRoots(),
      orcaSession: this.orcaSession,
      orcaEnv,
      getLocale: () => this.orcaLocale,
      getOrcaTypography: () => this.orcaTypography,
      getOrcaToolchainBinDir: () => this.orcaToolchainBinDir,
      // Local History and saved templates live with the rest of the plugin's data
      dataRoot: this.dataRoot,
      onToolchainDirChange: async (dir) => {
        this.setOrcaToolchainBinDir(dir);
        if (typeof this.onToolchainDirChange === 'function') {
          await this.onToolchainDirChange(dir);
        }
      }
    });
    // The worker can also call the dispatcher directly, without an HTTP request.
    const dispatchCall = this.dispatch.call;
    this.dispatch.call = (fn, args) => {
      this.#cancelIdleReclaim();
      return dispatchCall(fn, args);
    };

    // 安装器只此一份：面板的 installToolchain() 与工作台的 typst:tinymist:* 用同一个实例。
    // 以前这里另建过一个，它的 probe 在没装时也返回一个对象（{ available: false }），
    // install() 把它当成「已经装好」，第一行就返回成功——面板显示安装成功，其实什么都没下载。
    this.installer = this.dispatch.tinymistInstaller;
    this.dispatch.setOrcaToolchainBinDirSource?.(() => this.orcaToolchainBinDir);

    this.server = null;
    this.port = 0;
    this.starting = null;
    /** The teardown a close() is running; a start() that comes meanwhile waits for it. */
    this.closing = null;
    /** Set by close(), cleared when start() listens again: in between no page can be listening. */
    this.stopped = false;
  }

  setOrcaLocale(bcp47) {
    if (typeof bcp47 === 'string' && bcp47.trim()) {
      const prevMapped = normalizeOrcaLocale(this.orcaLocale);
      this.orcaLocale = bcp47.trim();
      const nextMapped = normalizeOrcaLocale(this.orcaLocale);
      if (nextMapped !== prevMapped) {
        // effectiveSettings() follows this.orcaLocale on every read unless the user chose a language.
        // Writing here would race settings:set and could erase that choice.
        this.emit('orca:locale-changed', { locale: nextMapped });
      }
    }
  }

  setOrcaTheme(colorScheme) {
    if ((colorScheme === 'light' || colorScheme === 'dark') && colorScheme !== this.orcaTheme) {
      this.orcaTheme = colorScheme;
      this.emit('orca:theme-changed', { colorScheme });
    }
  }

  setOrcaTypography(typo) {
    if (typo && typeof typo === 'object') {
      this.orcaTypography = typo;
      this.emit('orca:typography-changed', typo);
    }
  }

  setOrcaToolchainBinDir(dir) {
    const clean = String(dir || '').trim();
    if (clean === this.orcaToolchainBinDir) return;
    this.orcaToolchainBinDir = clean;
    this.#toolchain = null;
    // 目录真变了才作废探测缓存：worker 每次设置变化都会调到这里，目录没变就不必重探
    this.dispatch?.invalidateToolchainCache?.();
  }

  applyCustomBinDirs(dirs) {
    const next = cleanDirList(dirs);
    if (next.join('\n') === this.customBinDirs.join('\n')) return;
    this.customBinDirs = next;
    this.dispatch?.invalidateToolchainCache?.();
  }

  /** 用户配置的工具目录，优先级从高到低：Orca 设置的 toolchainBinDir、applyCustomBinDirs 给的、
   *  工作台偏好设置里的 toolchainDirs。每次调用都现读，不缓存。 */
  #userToolDirs() {
    return userToolDirs({
      toolchainBinDir: this.orcaToolchainBinDir,
      toolchainDirs: [
        ...this.customBinDirs,
        ...(Array.isArray(this.store.state?.settings?.toolchainDirs) ? this.store.state.settings.toolchainDirs : [])
      ]
    });
  }

  #allowedRoots() {
    const roots = [];
    const active = this.store.state?.activeRoot;
    if (active) roots.push(active);
    for (const r of this.claimedRoots) roots.push(r);
    return roots;
  }

  #expectedHost() {
    return `127.0.0.1:${this.port}`;
  }

  #expectedOrigin() {
    return `http://127.0.0.1:${this.port}`;
  }

  #checkOriginAndHost(req) {
    const host = String(req.headers.host || '').trim().toLowerCase();
    if (!this.port || host !== this.#expectedHost().toLowerCase()) {
      return { ok: false, status: 403, error: 'Invalid Host header' };
    }
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      return { ok: false, status: 403, error: 'Cross-site request blocked' };
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (String(origin).trim() !== this.#expectedOrigin()) {
        return { ok: false, status: 403, error: 'Cross-origin request blocked' };
      }
    }
    return { ok: true };
  }

  #headerToken(req) {
    const custom = req.headers['x-typwriter-token'];
    if (typeof custom === 'string' && custom.trim()) return custom.trim();
    const auth = req.headers.authorization;
    if (typeof auth === 'string') {
      const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (m) return m[1].trim();
    }
    return '';
  }

  #hasHeaderToken(req) {
    return tokensEqual(this.#headerToken(req), this.authToken);
  }

  #hasCookieOrQueryToken(req, url) {
    if (this.#hasHeaderToken(req)) return true;
    const qTok = url?.searchParams?.get('token') || '';
    if (tokensEqual(qTok, this.authToken)) return true;
    const cookies = parseCookies(req.headers.cookie);
    return tokensEqual(cookies[SESSION_COOKIE] || '', this.authToken);
  }

  #requireJsonContentType(req, res) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return false;
    }
    return true;
  }

  #readBody(req, limit = 64 * 1024 * 1024) {
    return new Promise((resolveFn, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > limit) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolveFn(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  #readRpc(fn, args) {
    // A retry after disconnect can join the same work, but never across a change of roots.
    const key = JSON.stringify([fn, args, this.#allowedRoots()]);
    const pending = this.pendingReads.get(key);
    if (pending) return pending;
    const result = this.dispatch.call(fn, args).finally(() => {
      this.inFlightReads.delete(result);
      if (this.pendingReads.get(key) === result) this.pendingReads.delete(key);
    });
    this.inFlightReads.add(result);
    this.pendingReads.set(key, result);
    return result;
  }

  #dropPendingFrame(index) {
    const [frame] = this.pendingFrames.splice(index, 1);
    this.pendingFrameBytes -= Buffer.byteLength(frame);
  }

  #clearPendingLsp() {
    for (let i = this.pendingFrames.length - 1; i >= 0; i--) {
      if (isLspFrame(this.pendingFrames[i])) this.#dropPendingFrame(i);
    }
  }

  #cancelIdleReclaim() {
    if (this.#idleTimer === null) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #scheduleIdleReclaim() {
    if (!(this.idleReclaimMs > 0) || this.stopped || this.closing || this.#idleTimer !== null) return;
    const timer = setTimeout(() => {
      // The handle also identifies this disconnect, even if a cancelled callback runs late.
      if (this.#idleTimer !== timer) return;
      this.#idleTimer = null;
      if (this.clients.size || this.stopped || this.closing || this.inFlightReads.size) return;

      // Start all three stops in this turn, before a reconnect can start fresh services.
      void this.#stopResource('lsp', () => this.lsp.stop());
      void this.#stopResource('preview server', () => this.previewServer.close());
      void this.#stopResource('watcher', () => this.watcher.stop());
      clearPreviewHtmlCache();
      this.#clearPendingLsp();
    }, this.idleReclaimMs);
    this.#idleTimer = timer;
    timer.unref?.();
  }

  #openEvents(res) {
    this.#cancelIdleReclaim();
    // Deleting while iterating preserves FIFO order without shifting the backlog on every write.
    const queue = new Set();
    let queuedBytes = 0;
    let paused = false;
    const cleanup = () => {
      clearInterval(ping);
      this.pingTimers.delete(ping);
      if (this.clients.delete(res) && this.clients.size === 0) this.#scheduleIdleReclaim();
      res.off('drain', drain);
      queue.clear();
    };
    const disconnect = () => {
      cleanup();
      res.destroy();
    };
    const send = (frame) => {
      if (!this.clients.has(res)) return;
      if (paused) {
        const bytes = Buffer.byteLength(frame);
        queuedBytes += bytes;
        if (queuedBytes > MAX_EVENT_QUEUE_BYTES) return disconnect();
        queue.add({ frame, bytes });
        return;
      }
      try {
        // false means the frame was accepted. Only subsequent frames need buffering.
        if (!res.write(frame)) {
          paused = true;
          res.once('drain', drain);
        }
      } catch {
        disconnect();
      }
    };
    const drain = () => {
      paused = false;
      for (const item of queue) {
        queue.delete(item);
        queuedBytes -= item.bytes;
        send(item.frame);
        if (paused) break;
      }
    };
    const ping = setInterval(() => send(': ping\n\n'), 25000);
    ping.unref?.();
    this.pingTimers.add(ping);
    res.once('close', cleanup);
    res.once('error', disconnect);
    this.clients.set(res, send);
    send(': typwriter events\n\n');
    const pending = this.pendingFrames.splice(0);
    this.pendingFrameBytes = 0;
    for (const frame of pending) send(frame);
  }

  async #handle(req, res) {
    const guard = this.#checkOriginAndHost(req);
    if (!guard.ok) {
      return sendJson(res, guard.status, { ok: false, error: guard.error });
    }

    const url = new URL(req.url || '/', this.#expectedOrigin());
    const p = url.pathname;

    // Minimal health check (no sensitive metadata)
    if (p === '/health' || p === `${BASE}/health`) {
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/') {
      const qs = url.search || '';
      res.writeHead(302, { location: `${BASE}/${qs}#/workspace` });
      return res.end();
    }

    // ---- Authenticated JSON POST APIs (strict header token + application/json) ----
    if (p === `${BASE}/api/rpc` && req.method === 'POST') {
      if (!this.#hasHeaderToken(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!this.#requireJsonContentType(req, res)) return;
      // Count activity immediately, including retries that join an existing read.
      this.#cancelIdleReclaim();
      let body;
      try {
        body = JSON.parse(await this.#readBody(req));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: `bad request: ${e?.message || e}` });
      }
      const { fn, args = [], oneway } = body || {};
      try {
        setOriginHint(req.headers.origin || this.#expectedOrigin());
        if (fn === 'workspace:claim' && typeof args[0] === 'string' && args[0].trim()) {
          this.claimedRoots.add(args[0]);
        }
        const read = SHARED_READS.has(fn);
        if (read && res.destroyed) return;
        if (!read && /^(fs|git|history|templates|workspace):/.test(fn)) this.pendingReads.clear();
        const value = await (read ? this.#readRpc(fn, args) : this.dispatch.call(fn, args));
        if (fn === 'typst:tinymist:install' || fn === 'typst:tinymist:remove' || (fn === 'toolchain:probe' && args[0]?.refresh)) {
          this.#toolchain = null;
        }
        if (!read && /^(fs|git|templates):/.test(fn)) this.#projectFiles = null;
        if ((fn === 'dialog:openFolder' || fn === 'dialog:pickFolder') && typeof value === 'string' && value.trim()) {
          this.claimedRoots.add(value);
        } else if (fn === 'dialog:pickFile' && typeof value === 'string' && value.trim()) {
          this.claimedRoots.add(dirname(value));
        }
        if (res.destroyed) return;
        if (oneway) {
          res.writeHead(204).end();
          return;
        }
        return sendJson(res, 200, { ok: true, value: value ?? null });
      } catch (e) {
        if (res.destroyed) return;
        if (!String(fn).startsWith('fs:') && !String(fn).startsWith('agent:')) {
          this.logger.write(`[rpc] ${fn} failed: ${String(e?.message || e)}`);
        }
        return sendJson(res, 200, { ok: false, error: String(e?.message || e) });
      }
    }

    if (p === `${BASE}/api/fs-browse/list` && req.method === 'POST') {
      if (!this.#hasHeaderToken(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!this.#requireJsonContentType(req, res)) return;
      try {
        const body = JSON.parse((await this.#readBody(req)) || '{}');
        const value = await browseList({
          path: body.path || '',
          mode: body.mode === 'file' ? 'file' : 'folder',
          extensions: body.extensions || [],
          fallbackRoot: (await this.store.getActiveRoot()) || ''
        });
        return sendJson(res, 200, { ok: true, value });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e?.message || e) });
      }
    }

    if (p === `${BASE}/api/fs-browse/mkdir` && req.method === 'POST') {
      if (!this.#hasHeaderToken(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!this.#requireJsonContentType(req, res)) return;
      try {
        const body = JSON.parse((await this.#readBody(req)) || '{}');
        const value = await browseMkdir({ parent: body.parent, name: body.name });
        return sendJson(res, 200, { ok: true, value });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e?.message || e) });
      }
    }

    if (p.startsWith(`${BASE}/api/orca-session/`)) {
      const action = p.slice(`${BASE}/api/orca-session/`.length);
      if (action === 'follow' && req.method === 'GET') {
        if (!this.#hasCookieOrQueryToken(req, url)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        const sessionId = url.searchParams.get('sessionId') || '';
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing sessionId' });
        return this.orcaSession.follow(sessionId, req, res);
      }
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      }
      if (!this.#hasHeaderToken(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (!this.#requireJsonContentType(req, res)) return;
      let body;
      try {
        body = JSON.parse((await this.#readBody(req)) || '{}');
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: `bad request: ${e?.message || e}` });
      }
      try {
        let value;
        if (action === 'list') value = await this.orcaSession.listSessions();
        else if (action === 'create') value = await this.orcaSession.createSession(body);
        else if (action === 'prompt') value = await this.orcaSession.prompt(body);
        else if (action === 'cancel') value = await this.orcaSession.cancel(body);
        else if (action === 'page') value = await this.orcaSession.page(body);
        else if (action === 'modelCatalog') value = await this.orcaSession.modelCatalog();
        else if (action === 'selectModel') value = await this.orcaSession.selectModel(body);
        // Turn-diff bridges are optional on OrcaSessionManager: without one the workbench gets a harmless stub.
        else if (action === 'turnDiff') value = typeof this.orcaSession.getLastTurnDiff === 'function' ? await this.orcaSession.getLastTurnDiff(body) : { ok: true, diff: null };
        else if (action === 'revertTurn') value = typeof this.orcaSession.revertLastTurn === 'function' ? await this.orcaSession.revertLastTurn(body) : { ok: false, error: 'revertTurn unavailable' };
        else if (action === 'openInOrca') value = typeof this.orcaSession.openInOrca === 'function' ? await this.orcaSession.openInOrca(body) : { ok: false, error: 'openInOrca unavailable' };
        else if (action === 'regionEdit') value = await this.regionEdits.start(body);
        else if (action === 'renameSession') value = await this.orcaSession.renameSession(body);
        else if (action === 'forgetSession') value = await this.orcaSession.forgetSession(body);
        else if (action === 'regionEditStatus') value = this.regionEdits.status(body);
        else if (action === 'regionEditFinish') value = await this.regionEdits.finish(body);
        else if (action === 'regionEditOpen') value = await this.regionEdits.open(body);
        else return sendJson(res, 404, { ok: false, error: `unknown session action: ${action}` });
        return sendJson(res, 200, { ok: true, value });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e?.message || e) });
      }
    }

    if (p === `${BASE}/api/pdf-save` && req.method === 'POST') {
      if (!this.#hasHeaderToken(req)) return sendJson(res, 401, { saved: false, error: 'unauthorized' });
      const raw = await new Promise((resolveFn, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
          size += c.length;
          if (size > 256 * 1024 * 1024) {
            reject(new Error('PDF too large'));
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        req.on('end', () => resolveFn(Buffer.concat(chunks)));
        req.on('error', reject);
      }).catch((e) => {
        sendJson(res, 413, { saved: false, error: String(e?.message || e) });
        return null;
      });
      if (!raw) return;
      if (!raw.length) return sendJson(res, 400, { saved: false, error: 'empty body' });
      const dir = (await this.store.getActiveRoot()) || join(this.dataRoot, 'exports');
      const wanted = sanitizePdfName(url.searchParams.get('name'));
      await mkdir(dir, { recursive: true });
      const stem = wanted.replace(/\.pdf$/i, '');
      for (let n = 0; n < 1000; n++) {
        const target = join(dir, n ? `${stem} (${n}).pdf` : wanted);
        try {
          await writeFile(target, raw, { flag: 'wx' });
        } catch (e) {
          if (e.code === 'EEXIST') continue;
          return sendJson(res, 500, { saved: false, error: String(e.message || e) });
        }
        this.logger.write(`[pdf-save] ${target} (${raw.length} B)`);
        return sendJson(res, 200, { saved: true, path: target });
      }
      return sendJson(res, 409, { saved: false, error: 'No available PDF filename for ' + wanted });
    }

    // ---- Authenticated GET streams & files ----
    if (p === `${BASE}/preview-page`) {
      if (!this.#hasCookieOrQueryToken(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
      try {
        const html = await preparedPreviewHtml({
          host: url.searchParams.get('host') ?? '',
          background: url.searchParams.get('bg') ?? '#ffffff',
          foreground: url.searchParams.get('fg') ?? '#000000',
          scrollbarThumb: url.searchParams.get('thumb') ?? '#888888',
          scrollbarRadius: url.searchParams.get('radius') ?? '6',
          dark: url.searchParams.get('dark') === '1'
        });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(html);
      } catch (e) {
        return sendJson(res, 502, { error: String(e?.message || e) });
      }
    }

    if (p === `${BASE}/api/file`) {
      if (!this.#hasCookieOrQueryToken(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
      const rawPath = url.searchParams.get('path') || '';
      try {
        await assertInsideRoots(rawPath, this.#allowedRoots());
      } catch {
        return sendJson(res, 403, { error: 'path outside the open workspace' });
      }
      return serveFileBytes(req, res, { allowedRoots: () => this.#allowedRoots() });
    }

    if (p === `${BASE}/api/events`) {
      if (!this.#hasCookieOrQueryToken(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      });
      return this.#openEvents(res);
    }

    if (p === `${BASE}/shim.js`) {
      return serveStatic(req, res, this.shimFile);
    }

    if (p === BASE || p === `${BASE}/`) {
      if (p === BASE) {
        const qs = url.search || '';
        res.writeHead(302, { location: `${BASE}/${qs}` });
        return res.end();
      }
      if (!this.#hasCookieOrQueryToken(req, url)) {
        const htmlLock = lockedHtmlPage(this.orcaLocale);
        res.writeHead(401, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store'
        });
        return res.end(htmlLock);
      }

      const activeRoot = await this.store.getActiveRoot();
      const mappedLocale = normalizeOrcaLocale(this.orcaLocale);
      const settings = this.dispatch.effectiveSettings
        ? await this.dispatch.effectiveSettings()
        : await (async () => {
            const rawSettings = (await this.store.getSettings()) || {};
            return {
              ...rawSettings,
              uiLocale: rawSettings.uiLocaleOverride && rawSettings.uiLocale ? rawSettings.uiLocale : mappedLocale
            };
          })();

      const qRoot = url.searchParams.get('root');
      let open = activeRoot ? { kind: 'folder', path: activeRoot } : null;
      if (qRoot && existsSync(qRoot)) {
        open = { kind: 'folder', path: qRoot };
        await this.store.setActiveRoot(qRoot);
        this.claimedRoots.add(qRoot);
      }
      const html = await readIndex(this.appDir).catch(() => null);
      if (html === null) {
        return sendJson(res, 500, { error: 'app/index.html missing' });
      }
      const uiRev = hostBuild();
      const cookies = parseCookies(req.headers.cookie);
      const out = injectOrcaIndex(html, {
        bootstrap: {
          open,
          settings,
          orcaTheme: this.orcaTheme,
          orcaTypography: this.orcaTypography,
          hostBuild: uiRev,
          hostStale: await hostStale()
        },
        base: `${BASE}/`,
        token: this.authToken,
        locale: mappedLocale,
        theme: this.orcaTheme
      });
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'set-cookie': [
          `${SESSION_COOKIE}=${encodeURIComponent(this.authToken)}; HttpOnly; SameSite=Strict; Path=${BASE}`,
          `${UI_REV_COOKIE}=${encodeURIComponent(uiRev)}; HttpOnly; SameSite=Strict; Path=${BASE}`
        ]
      };
      // Evict any previously cached immutable JS chunks whenever the host/UI build revision changes.
      if (cookies[UI_REV_COOKIE] !== uiRev) {
        headers['clear-site-data'] = '"cache"';
      }
      res.writeHead(200, headers);
      return res.end(out);
    }

    if (p.startsWith(`${BASE}/`)) {
      let rel = p.slice(BASE.length + 1);
      if (rel.startsWith('app/')) rel = rel.slice(4);
      if (!rel) return sendJson(res, 404, { error: `not found: ${p}` });
      const file = appFilePath(this.appDir, rel);
      if (!file) return sendJson(res, 403, { error: 'forbidden' });
      return serveStatic(req, res, file);
    }

    return sendJson(res, 404, { error: `not found: ${p}` });
  }

  async start() {
    // A close still running owns the server: it finishes first, or the new server would be torn
    // down together with the old one.
    if (this.closing) await this.closing;
    if (this.server && this.port) {
      return this.endpointInfo();
    }
    if (this.starting) return this.starting;
    this.starting = new Promise((resolveFn, reject) => {
      const server = createServer((req, res) => {
        this.#handle(req, res).catch((err) => {
          if (res.headersSent) {
            res.end();
            return;
          }
          sendJson(res, 500, { error: String(err?.message || err) });
        });
      });
      const listenPort = Number(this.preferredPort) > 0 ? Number(this.preferredPort) : 0;
      const onError = (err) => {
        if (listenPort > 0 && err?.code === 'EADDRINUSE') {
          server.listen(0, '127.0.0.1');
          return;
        }
        this.starting = null;
        reject(err);
      };
      server.on('error', onError);
      server.once('listening', () => {
        server.off('error', onError);
        const addr = server.address();
        this.server = server;
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        this.starting = null;
        // A new workbench: the session bridge takes sessions again, and the last one's events
        // were dropped rather than kept for this one.
        this.stopped = false;
        this.dispatch.startHistoryPruning?.();
        this.orcaSession.reopen();
        // Selection-edit agents a previous run left open are closed now (their changes stay).
        this.regionEdits.cleanupLeftovers().catch(() => {});
        const msg = `[typwriter-orca] listening on http://127.0.0.1:${this.port}${BASE}/#/workspace`;
        this.logger.write(msg);
        this.onLog?.(msg);
        resolveFn(this.endpointInfo());
      });
      server.listen(listenPort, '127.0.0.1');
    });
    return this.starting;
  }

  endpointInfo() {
    const baseUrl = this.port ? `http://127.0.0.1:${this.port}` : null;
    return {
      running: Boolean(this.server && this.port),
      port: this.port,
      baseUrl,
      workbenchUrl: baseUrl ? `${baseUrl}${BASE}/#/workspace` : null
    };
  }

  authenticatedWorkbenchUrl(root = null) {
    if (!this.port) return null;
    const base = `http://127.0.0.1:${this.port}${BASE}/?token=${encodeURIComponent(this.authToken)}`;
    const withRoot = root ? `${base}&root=${encodeURIComponent(root)}` : base;
    return `${withRoot}#/workspace`;
  }

  async setActiveRoot(root) {
    const clean = typeof root === 'string' && root.trim() ? resolve(root.trim()) : null;
    if (clean && !existsSync(clean)) {
      throw new Error(`Directory does not exist: ${clean}`);
    }
    await this.store.setActiveRoot(clean);
    if (clean) this.claimedRoots.add(clean);
    return clean;
  }

  async pickFolder() {
    const cur = (await this.store.getActiveRoot()) || '';
    const s = workerStrings(this.orcaLocale);
    const picked = await openFolderDialog({ defaultPath: cur, title: s.pickFolderTitle, logger: this.logger });
    if (picked) {
      await this.setActiveRoot(picked);
    }
    return picked;
  }

  probeToolchain() {
    const key = JSON.stringify(this.#userToolDirs());
    this.#toolchain = cachedLookup(this.#toolchain, key, 30_000, () => this.#readToolchain());
    return this.#toolchain.promise;
  }

  async #readToolchain() {
    // 与 LSP / 终端 / 编译同一套解析：用户配置的目录 → 托管 binDir → 随包 bin/ → PATH
    const extraDirs = await this.dispatch.getExtraBinDirs();
    const tm = findTinymist(this.binDir, false, extraDirs);
    const typstPath = findExecutable('typst', { binDir: this.binDir, extraDirs });
    const [tmVersion, typstVersion] = await Promise.all([
      probeVersion(tm?.command || null),
      probeVersion(typstPath)
    ]);
    return {
      tinymist: {
        available: Boolean(tm?.command),
        path: tm?.command || null,
        source: tm?.source || null,
        version: tmVersion
      },
      typst: {
        available: Boolean(typstPath),
        path: typstPath || null,
        // Only identify a working CLI. A file named typst may fail both version probes.
        ...(typstVersion ? { source: typstSource(typstPath, this.binDir, extraDirs) } : {}),
        version: typstVersion
      },
      l2wordBundled: existsSync(join(this.pluginRoot, 'vendor', 'L2Word', 'scripts', 'doctor.py'))
    };
  }

  listProjectFiles(root) {
    this.#projectFiles = cachedLookup(this.#projectFiles, root, 1500, () => listTypFiles(root, 50));
    return this.#projectFiles.promise;
  }

  async detectMainTypFile(root) {
    if (!root || !existsSync(root)) return null;
    try {
      const cfg = JSON.parse(await readFile(join(root, '.texpile', 'config.json'), 'utf8'));
      if (typeof cfg?.main === 'string' && /\.typ$/i.test(cfg.main)) {
        const candidate = isAbsolute(cfg.main) ? cfg.main : join(root, cfg.main);
        if (existsSync(candidate)) return relative(root, candidate).replace(/\\/g, '/');
      }
    } catch {
      /* no project config */
    }
    const files = await this.listProjectFiles(root);
    if (!files.length) return null;
    const preferred = files.find((f) => /(^|\/)(main|paper|thesis)\.typ$/i.test(f));
    return preferred || files[0];
  }

  async compile(rootOverride = null, fileOverride = null) {
    const root = rootOverride ? resolve(rootOverride) : await this.store.getActiveRoot();
    if (!root || !existsSync(root)) {
      return { ok: false, error: 'no-workspace', detail: 'No Typst project folder is bound yet.', ms: 0 };
    }
    const mainRel = fileOverride || (await this.detectMainTypFile(root));
    if (!mainRel) {
      return { ok: false, error: 'no-main', detail: `No .typ files found under ${root}`, ms: 0 };
    }
    const saved = isAbsolute(mainRel) ? mainRel : join(root, mainRel);
    return this.compiler.compile(root, { saved });
  }

  async getOutline(rootOverride = null, fileOverride = null) {
    const root = rootOverride ? resolve(rootOverride) : await this.store.getActiveRoot();
    if (!root || !existsSync(root)) {
      return { ok: false, file: null, headings: [], labelsCount: 0, citationsCount: 0, figuresCount: 0, error: 'No workspace bound' };
    }
    const mainRel = fileOverride || (await this.detectMainTypFile(root));
    if (!mainRel) {
      return { ok: false, file: null, headings: [], labelsCount: 0, citationsCount: 0, figuresCount: 0, error: 'No .typ files found' };
    }
    const abs = isAbsolute(mainRel) ? mainRel : join(root, mainRel);
    const content = await readFile(abs, 'utf8').catch(() => null);
    if (content === null) {
      return { ok: false, file: mainRel, headings: [], labelsCount: 0, citationsCount: 0, figuresCount: 0, error: `Cannot read ${mainRel}` };
    }
    const parsed = parseTypstOutline(content);
    return { ok: true, file: mainRel, ...parsed };
  }

  async installToolchain() {
    // The installer creates binDir itself. Start it synchronously so Cancel reaches the initial probe.
    try {
      return await this.installer.install();
    } finally {
      this.#toolchain = null;
    }
  }

  cancelInstallToolchain() {
    return this.installer?.cancel?.();
  }

  async doctorWordExport() {
    return wordexport.doctor({ binDir: this.binDir, extraDirs: await this.dispatch.getExtraBinDirs() });
  }

  async deployWordSkillToOrca() {
    return orcaEnv.wordDeploySkill();
  }

  async removeWordSkillFromOrca() {
    return orcaEnv.wordRemoveSkill();
  }

  isWordSkillDeployed() {
    return orcaEnv.wordSkillDeployed();
  }

  /**
   * Stops the loopback server with everything the workbench runs: its SSE streams, the tinymist
   * LSP, the terminals, the preview server and the file watcher. What is left is the host as it
   * was before its first start() (the bound paper folder and the settings included), so the next
   * start() serves a clean workbench. Never rejects; a call that comes while one is running
   * answers with that one.
   */
  close() {
    if (!this.closing) {
      this.closing = this.#teardown()
        .catch((e) => {
          this.logger.write(`[typwriter-orca] close failed: ${String(e?.message || e)}`);
        })
        .finally(() => {
          this.closing = null;
        });
    }
    return this.closing;
  }

  async #stopResource(what, stop) {
    try {
      await stop();
    } catch (e) {
      this.logger.write(`[typwriter-orca] close: ${what} did not stop: ${String(e?.message || e)}`);
    }
  }

  async #teardown() {
    this.#cancelIdleReclaim();
    clearPreviewHtmlCache();
    // A start() still listening would settle into a server nobody owns: let it land first, then
    // close it with the rest.
    if (this.starting) await this.starting.catch(() => {});
    this.stopped = true;
    const server = this.server;
    this.server = null;
    this.port = 0;
    // Stop listening at once, and do not wait for keep-alive and SSE sockets to time out.
    const serverClosed = new Promise((resolveFn) => {
      if (!server) return resolveFn();
      server.close(() => resolveFn());
      server.closeAllConnections?.();
    });
    for (const timer of this.pingTimers) {
      clearInterval(timer);
    }
    this.pingTimers.clear();
    for (const res of this.clients.keys()) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.pendingReads.clear();
    this.inFlightReads.clear();
    this.#projectFiles = this.#toolchain = null;
    // Each one runs even when the one before it fails: a child that will not stop must not keep
    // the others alive.
    for (const [what, stop] of [
      ['dispatch', () => this.dispatch?.dispose?.()],
      ['tinymist installer', () => this.cancelInstallToolchain()],
      ['region edits', () => this.regionEdits.close()],
      ['orca sessions', () => this.orcaSession.close()],
      ['terminals', () => this.terminals.killAll()],
      ['lsp', () => this.lsp.stop()],
      ['acp', () => this.acp.close()],
      ['preview server', () => this.previewServer.close()],
      ['watcher', () => this.watcher.stop()]
    ]) {
      await this.#stopResource(what, stop);
    }
    // What the closed workbench queued up or claimed belongs to it alone: the next workbench
    // claims its folder again when its page loads.
    this.pendingFrames.length = 0;
    this.pendingFrameBytes = 0;
    this.claimedRoots.clear();
    await serverClosed;
    const msg = '[typwriter-orca] stopped';
    this.logger.write(msg);
    this.onLog?.(msg);
  }
}
