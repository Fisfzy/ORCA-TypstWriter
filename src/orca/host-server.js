// Orca Loopback HTTP Host Server for Typwriter.
// Wraps the shared Typwriter backend (app/ + shim.js + RPC + SSE + LSP + PreviewPageServer + L2Word)
// on 127.0.0.1 with zero Cordis dependencies so Orca's embedded browser tab can run the full workbench.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Store, orcaBinDir, orcaDataHome } from '../host/state.js';
import { createDispatch, setOriginHint } from '../host/rpc.js';
import { preparedPreviewHtml } from '../host/previewPage.js';
import { Terminals } from '../host/term.js';
import { LspHost } from '../host/lsp.js';
import { AcpHost } from '../host/acp.js';
import { appFilePath, injectIndex, readIndex, sendJson, serveFileBytes, serveStatic } from '../host/static.js';
import { PreviewPageServer } from '../host/previewServer.js';
import { createLogger } from '../host/log.js';
import { WorkspaceWatcher } from '../host/watch.js';
import { hostBuild, hostStale } from '../host/host-build.js';
import { openFolderDialog } from '../host/dialog.js';
import { findOnPath, findTinymist, isProgram } from '../host/programs.js';
import { TypstProjectCompiler } from '../host/typst-compile.js';
import { TinymistInstaller } from '../host/tinymist.js';
import * as wordexport from '../host/wordexport.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..');
const BASE = '/typwriter';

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

/** Prepend candidate binary directories to process PATH so upstream host modules discover binaries cleanly. */
function augmentProcessPath(dirs) {
  const existing = (process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean);
  const seen = new Set(existing.map((d) => d.toLowerCase()));
  const additions = [];
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    const norm = resolve(dir);
    if (!seen.has(norm.toLowerCase())) {
      seen.add(norm.toLowerCase());
      additions.push(norm);
    }
  }
  if (additions.length) {
    process.env.PATH = [...additions, ...existing].join(delimiter);
  }
}

function probeVersion(exe) {
  if (!exe) return Promise.resolve(null);
  return new Promise((resolveFn) => {
    execFile(exe, ['-V'], { encoding: 'utf8', timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        execFile(exe, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true }, (err2, out2, serr2) => {
          if (err2) resolveFn(null);
          else resolveFn((out2 || serr2 || '').trim().split(/\r?\n/)[0] || 'available');
        });
      } else {
        resolveFn((stdout || stderr || '').trim().split(/\r?\n/)[0] || 'available');
      }
    });
  });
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
  constructor({
    pluginRoot = DEFAULT_PLUGIN_ROOT,
    dataRoot = orcaDataHome(),
    binDir = orcaBinDir(),
    preferredPort = 24780,
    extraBinDirs = [],
    onLog = null
  } = {}) {
    this.pluginRoot = pluginRoot;
    this.dataRoot = dataRoot;
    this.binDir = binDir;
    this.preferredPort = preferredPort;
    this.extraBinDirs = extraBinDirs;
    this.onLog = onLog;

    this.appDir = join(pluginRoot, 'app');
    this.shimFile = join(pluginRoot, 'src', 'browser', 'shim.js');

    // Also probe sibling/existing user installs read-only so users with tinymist/typst already installed work immediately
    const fallbackBinDirs = [
      ...extraBinDirs,
      binDir,
      join(pluginRoot, 'bin'),
      join(pluginRoot, '..', 'dsh-typwriter', 'bin'),
      join(homedir(), '.gemini', 'config', 'plugins', 'typwriter', 'bin')
    ];
    augmentProcessPath(fallbackBinDirs);

    this.store = new Store(dataRoot);
    this.logger = createLogger(dataRoot);
    this.clients = new Set();
    this.pendingFrames = [];
    this.claimedRoots = new Set();

    this.emit = (channel, payload) => {
      const frame = `event: ${channel}\ndata: ${JSON.stringify(payload)}\n\n`;
      if (this.clients.size === 0) {
        this.pendingFrames.push(frame);
        if (this.pendingFrames.length > 500) this.pendingFrames.shift();
        return;
      }
      for (const res of this.clients) {
        try {
          res.write(frame);
        } catch {
          this.clients.delete(res);
        }
      }
    };

    this.terminals = new Terminals(this.emit, binDir);
    this.watcher = new WorkspaceWatcher(this.emit, this.logger);
    this.lsp = new LspHost(binDir, this.emit, this.logger, join(dataRoot, 'lsp-children.json'));
    this.acp = new AcpHost(this.emit, {
      binDir,
      command: 'dsh',
      argsFor: () => ['--profile', 'acp'],
      workspace: () => this.store.state?.activeRoot || null
    });
    this.previewServer = new PreviewPageServer(this.logger);
    this.compiler = new TypstProjectCompiler({ binDir, logger: this.logger, store: this.store });
    this.installer = new TinymistInstaller({
      binDir,
      emit: this.emit,
      logger: this.logger,
      probe: async () => {
        const hit = findTinymist(binDir, true);
        return hit ? { available: true, source: hit.source, path: hit.command, version: await probeVersion(hit.command) } : { available: false };
      },
      forget: () => {}
    });

    const clearPendingLsp = () => {
      for (let i = this.pendingFrames.length - 1; i >= 0; i--) {
        if (this.pendingFrames[i].startsWith('event: typst:lsp:')) this.pendingFrames.splice(i, 1);
      }
    };

    const pickDirectory = async () => openFolderDialog({ defaultPath: (await this.store.getActiveRoot()) || '', logger: this.logger });

    this.dispatch = createDispatch({
      store: this.store,
      terminals: this.terminals,
      lsp: this.lsp,
      acp: this.acp,
      appDir: this.appDir,
      binDir,
      clearPendingLsp,
      previewServer: this.previewServer,
      pickDirectory,
      logger: this.logger,
      watcher: this.watcher,
      emit: this.emit
    });

    this.server = null;
    this.port = 0;
    this.starting = null;
  }

  applyCustomBinDirs(dirs) {
    augmentProcessPath(dirs);
  }

  #allowedRoots() {
    const roots = [];
    const active = this.store.state?.activeRoot;
    if (active) roots.push(active);
    for (const r of this.claimedRoots) roots.push(r);
    return roots;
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

  async #handle(req, res) {
    const url = new URL(req.url || '/', `http://127.0.0.1:${this.port || 80}`);
    const p = url.pathname;

    if (p === '/health' || p === `${BASE}/health`) {
      return sendJson(res, 200, {
        ok: true,
        port: this.port,
        activeRoot: await this.store.getActiveRoot(),
        clients: this.clients.size
      });
    }

    if (p === '/') {
      const qs = url.search || '';
      res.writeHead(302, { location: `${BASE}/${qs}#/workspace` });
      return res.end();
    }

    if (p === `${BASE}/preview-page`) {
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
      return serveFileBytes(req, res, { allowedRoots: () => this.#allowedRoots() });
    }

    if (p === `${BASE}/api/pdf-save` && req.method === 'POST') {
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
      let target = join(dir, wanted);
      const stem = wanted.replace(/\.pdf$/i, '');
      for (let n = 1; existsSync(target) && n < 1000; n++) target = join(dir, `${stem} (${n}).pdf`);
      await writeFile(target, raw);
      this.logger.write(`[pdf-save] ${target} (${raw.length} B)`);
      return sendJson(res, 200, { saved: true, path: target });
    }

    if (p === `${BASE}/api/events`) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      });
      res.write(': typwriter events\n\n');
      this.clients.add(res);
      if (this.pendingFrames.length) {
        const buffered = this.pendingFrames.splice(0, this.pendingFrames.length);
        for (const f of buffered) {
          try {
            res.write(f);
          } catch {
            break;
          }
        }
      }
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        this.clients.delete(res);
      });
      return;
    }

    if (p === `${BASE}/api/rpc` && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await this.#readBody(req));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: `bad request: ${e?.message || e}` });
      }
      const { fn, args = [], oneway } = body || {};
      try {
        setOriginHint(req.headers.origin || `http://127.0.0.1:${this.port}`);
        if (fn === 'workspace:claim') this.claimedRoots.add(args[0]);
        const value = await this.dispatch.call(fn, args);
        if (oneway) {
          res.writeHead(204).end();
          return;
        }
        return sendJson(res, 200, { ok: true, value: value ?? null });
      } catch (e) {
        if (!String(fn).startsWith('fs:') && !String(fn).startsWith('agent:')) {
          this.logger.write(`[rpc] ${fn} failed: ${String(e?.message || e)}`);
        }
        return sendJson(res, 200, { ok: false, error: String(e?.message || e) });
      }
    }

    if (p === `${BASE}/shim.js`) {
      return serveStatic(req, res, this.shimFile);
    }

    if (p === BASE || p === `${BASE}/`) {
      if (p === BASE) {
        res.writeHead(302, { location: `${BASE}/` });
        return res.end();
      }
      const activeRoot = await this.store.getActiveRoot();
      const settings = await this.store.getSettings();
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
      const out = injectIndex(html, {
        bootstrap: { open, settings, hostBuild: hostBuild(), hostStale: await hostStale() },
        base: `${BASE}/`
      });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      });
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
        // If a user-configured fixed port is busy, fall back cleanly to ephemeral port 0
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
    const picked = await openFolderDialog({ defaultPath: cur, logger: this.logger });
    if (picked) {
      await this.setActiveRoot(picked);
    }
    return picked;
  }

  async probeToolchain() {
    const tm = findTinymist(this.binDir);
    const typstName = process.platform === 'win32' ? 'typst.exe' : 'typst';
    const managedTypst = join(this.binDir, typstName);
    const typstPath = isProgram(managedTypst) ? managedTypst : findOnPath(typstName);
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
        version: typstVersion
      },
      l2wordBundled: existsSync(join(this.pluginRoot, 'vendor', 'L2Word', 'scripts', 'doctor.py'))
    };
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
    const files = await listTypFiles(root, 40);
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
    await mkdir(this.binDir, { recursive: true });
    return this.installer.install();
  }

  async doctorWordExport() {
    return wordexport.doctor();
  }

  async deployWordSkillToOrca() {
    const agentsHome = join(homedir(), '.agents');
    return wordexport.deploySkill(agentsHome);
  }

  async close() {
    this.terminals.killAll();
    this.lsp.stop();
    this.acp.close();
    this.previewServer.close();
    this.watcher.stop();
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.port = 0;
      await new Promise((resolveFn) => srv.close(() => resolveFn()));
    }
  }
}
