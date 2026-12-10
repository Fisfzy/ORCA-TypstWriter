#!/usr/bin/env node
/**
 * Typwriter MCP Server for Orca (stdio JSON-RPC 2.0, zero external dependencies).
 *
 * Exposes Typst / Typwriter project status, workspace binding, compilation diagnostics,
 * multi-format export, and structural outline/label extraction tools to all Orca agents.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Store, orcaBinDir, orcaDataHome } from '../host/state.js';
import { TypstProjectCompiler } from '../host/typst-compile.js';
import { findOnPath, findTinymist, isProgram, toolEnv } from '../host/programs.js';
import * as wordexport from '../host/wordexport.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.TYPWRITER_PLUGIN_ROOT || resolve(HERE, '..', '..');
const BIN_DIR = orcaBinDir();

// Include fallback binary dirs read-only in PATH so existing local toolchains are found
const extraDirs = [
  BIN_DIR,
  join(PLUGIN_ROOT, 'bin'),
  join(PLUGIN_ROOT, '..', 'dsh-typwriter', 'bin'),
  join(homedir(), '.gemini', 'config', 'plugins', 'typwriter', 'bin')
].filter((d) => existsSync(d));
if (extraDirs.length) {
  process.env.PATH = [...extraDirs, process.env.PATH || process.env.Path || ''].filter(Boolean).join(delimiter);
}

const store = new Store(orcaDataHome());
const compiler = new TypstProjectCompiler({ binDir: BIN_DIR, logger: null, store });

function findTypstExe() {
  const name = process.platform === 'win32' ? 'typst.exe' : 'typst';
  const managed = join(BIN_DIR, name);
  if (isProgram(managed)) return managed;
  return findOnPath(name) || findTinymist(BIN_DIR)?.command || null;
}

function runVersion(exe) {
  return new Promise((resolveFn) => {
    execFile(exe, ['-V'], { encoding: 'utf8', timeout: 10000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        execFile(exe, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true }, (err2, out2, serr2) => {
          if (err2) resolveFn(null);
          else resolveFn((out2 || serr2 || '').trim().split(/\r?\n/)[0] || 'available');
        });
      } else {
        resolveFn((stdout || stderr || '').trim().split(/\r?\n/)[0] || 'available');
      }
    });
  });
}

async function listTypFiles(root, max = 100) {
  const out = [];
  const skip = new Set(['node_modules', '.git', '.texpile', 'out', 'output', 'build', '__pycache__']);
  async function walk(dir, depth) {
    if (depth > 6 || out.length >= max) return;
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

async function resolveProjectRoot(inputRoot) {
  if (typeof inputRoot === 'string' && inputRoot.trim()) {
    return resolve(inputRoot.trim());
  }
  const active = await store.getActiveRoot();
  if (active && existsSync(active)) return active;
  return process.cwd();
}

function runTypstCompile(exe, args, cwd) {
  return new Promise((resolveFn) => {
    const t0 = Date.now();
    let out = '';
    const child = spawn(exe, args, { cwd, env: toolEnv(BIN_DIR), windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      resolveFn({ ok: false, code: -1, output: out + '\n[timeout after 120s]', ms: Date.now() - t0 });
    }, 120_000);
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.on('data', (d) => (out += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolveFn({ ok: false, code: -1, output: String(e?.message || e), ms: Date.now() - t0 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveFn({ ok: code === 0, code: code ?? -1, output: out.trim(), ms: Date.now() - t0 });
    });
  });
}

function parseTypstOutline(text) {
  const lines = text.split(/\r?\n/);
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
  return { headings, labels, citations: [...citations].sort(), figures };
}

const TOOLS = [
  {
    name: 'typwriter_status',
    description: 'Check Typwriter status in Orca: bound paper workspace, detected .typ files, tinymist and typst toolchain versions.',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string', description: 'Optional project directory to inspect.' }
      }
    }
  },
  {
    name: 'typwriter_open_project',
    description: 'Bind a Typst/LaTeX paper directory as the active Typwriter project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string', description: 'Absolute path to the paper project folder.' }
      },
      required: ['project_root']
    }
  },
  {
    name: 'typwriter_compile',
    description: 'Compile a Typst paper to PDF and return diagnostics, output path, and build timing.',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string', description: 'Paper root directory (defaults to active Typwriter workspace).' },
        entry_file: { type: 'string', description: 'Main .typ file relative to project_root or absolute path.' }
      }
    }
  },
  {
    name: 'typwriter_export',
    description: 'Export a Typst file to PDF, PNG, or SVG.',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string', description: 'Paper root directory.' },
        entry_file: { type: 'string', description: 'Main .typ file.' },
        format: { type: 'string', enum: ['pdf', 'png', 'svg'], description: 'Target format (default: pdf).' },
        output_path: { type: 'string', description: 'Optional output file path.' }
      },
      required: ['entry_file']
    }
  },
  {
    name: 'typwriter_outline',
    description: 'Extract headings, labels, citations, and figures from a Typst (.typ) file.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .typ file (absolute or relative to active workspace).' },
        project_root: { type: 'string', description: 'Optional project root directory.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'typwriter_word_doctor',
    description: 'Inspect local Word / MathType / pandoc / python / pywin32 readiness for L2Word MathType (.docx) export.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'typwriter_word_guide',
    description: 'Return the bundled L2Word Typst-to-Word (native Equation.DSMT4 MathType, zero-OMML) conversion workflow and script paths without modifying global skill directories.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

async function handleToolCall(name, args = {}) {
  if (name === 'typwriter_status') {
    const root = await resolveProjectRoot(args.project_root);
    const tm = findTinymist(BIN_DIR);
    const typstExe = findTypstExe();
    const [tmVer, typstVer, typFiles] = await Promise.all([
      tm?.command ? runVersion(tm.command) : null,
      typstExe ? runVersion(typstExe) : null,
      existsSync(root) ? listTypFiles(root) : []
    ]);
    return {
      active_root: await store.getActiveRoot(),
      inspected_root: root,
      typ_files: typFiles,
      toolchain: {
        tinymist: { available: Boolean(tm?.command), path: tm?.command || null, version: tmVer },
        typst: { available: Boolean(typstExe), path: typstExe || null, version: typstVer }
      },
      data_home: orcaDataHome()
    };
  }

  if (name === 'typwriter_open_project') {
    const target = resolve(String(args.project_root || '').trim());
    const st = await stat(target).catch(() => null);
    if (!st || !st.isDirectory()) {
      throw new Error(`Directory not found: ${target}`);
    }
    await store.setActiveRoot(target);
    const typFiles = await listTypFiles(target);
    return { ok: true, active_root: target, typ_files: typFiles };
  }

  if (name === 'typwriter_compile') {
    const root = await resolveProjectRoot(args.project_root);
    let saved = args.entry_file ? String(args.entry_file) : undefined;
    if (saved && !isAbsolute(saved)) saved = join(root, saved);
    if (!saved) {
      const files = await listTypFiles(root, 40);
      const best = files.find((f) => /(^|\/)(main|paper|thesis)\.typ$/i.test(f)) || files[0];
      if (best) saved = join(root, best);
    }
    return compiler.compile(root, { saved });
  }

  if (name === 'typwriter_export') {
    const root = await resolveProjectRoot(args.project_root);
    const exe = findTypstExe();
    if (!exe) throw new Error('Neither typst nor tinymist executable found');
    const format = ['pdf', 'png', 'svg'].includes(args.format) ? args.format : 'pdf';
    const entry = isAbsolute(args.entry_file) ? args.entry_file : join(root, args.entry_file);
    if (!existsSync(entry)) throw new Error(`Entry file not found: ${entry}`);
    const stem = entry.replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '');
    const defaultOut = format === 'pdf' ? join(root, 'output', `${stem}.pdf`) : join(root, 'output', `${stem}-{p}.${format}`);
    const outPath = args.output_path ? (isAbsolute(args.output_path) ? args.output_path : join(root, args.output_path)) : defaultOut;
    await mkdir(dirname(outPath), { recursive: true });
    const compileArgs = ['compile', '--root', root, '--format', format, entry, outPath];
    const res = await runTypstCompile(exe, compileArgs, root);
    return { ...res, output_path: outPath, format };
  }

  if (name === 'typwriter_outline') {
    const root = await resolveProjectRoot(args.project_root);
    const target = isAbsolute(args.file_path) ? args.file_path : join(root, args.file_path);
    const text = await readFile(target, 'utf8');
    return { file: target, ...parseTypstOutline(text) };
  }

  if (name === 'typwriter_word_doctor') {
    return wordexport.doctor();
  }

  if (name === 'typwriter_word_guide') {
    const vendorDir = join(PLUGIN_ROOT, 'vendor', 'L2Word');
    const skillMd = await readFile(join(vendorDir, 'SKILL.md'), 'utf8').catch(() => '');
    return {
      ok: existsSync(join(vendorDir, 'scripts', 'run.py')),
      vendor_dir: vendorDir,
      scripts_dir: join(vendorDir, 'scripts'),
      doctor_cmd: `python "${join(vendorDir, 'scripts', 'doctor.py')}" --json`,
      pandoc_cmd: 'pandoc -f typst -t latex "<paper.typ>" -o build/paper.tex',
      pipeline_cmd: `python "${join(vendorDir, 'scripts', 'run.py')}" build/paper.tex -o "<paper.docx>" --auto-style --build-dir build`,
      rules_excerpt: skillMd.slice(0, 6000)
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ---- Minimal stdio JSON-RPC 2.0 MCP server (Content-Length & NDJSON compatible) ----
function writeMessage(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write(json + '\n');
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const reply = (result) => {
    if (id !== undefined && id !== null) writeMessage({ jsonrpc: '2.0', id, result });
  };
  const fail = (code, message) => {
    if (id !== undefined && id !== null) writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
  };

  try {
    if (method === 'initialize') {
      return reply({
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'typwriter', version: '1.7.8' }
      });
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      if (method === 'ping') return reply({});
      return;
    }
    if (method === 'tools/list') {
      return reply({ tools: TOOLS });
    }
    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return reply({
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
      });
    }
    return fail(-32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      return reply({
        isError: true,
        content: [{ type: 'text', text: String(err?.message || err) }]
      });
    }
    return fail(-32603, String(err?.message || err));
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    // Support both newline-delimited JSON and Content-Length framing
    const trimmed = buffer.trimStart();
    if (!trimmed) {
      buffer = '';
      break;
    }
    if (trimmed.startsWith('Content-Length:')) {
      const sepIdx = buffer.indexOf('\r\n\r\n');
      if (sepIdx < 0) break;
      const header = buffer.slice(0, sepIdx);
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        buffer = buffer.slice(sepIdx + 4);
        continue;
      }
      const len = Number(m[1]);
      const start = sepIdx + 4;
      if (Buffer.byteLength(buffer.slice(start), 'utf8') < len) break;
      const bodyBuf = Buffer.from(buffer.slice(start), 'utf8');
      const payload = bodyBuf.subarray(0, len).toString('utf8');
      buffer = bodyBuf.subarray(len).toString('utf8');
      try {
        void handleRequest(JSON.parse(payload));
      } catch {
        /* ignore malformed frame */
      }
    } else {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        void handleRequest(JSON.parse(line));
      } catch {
        /* ignore malformed line */
      }
    }
  }
});
