// Orca Ecosystem Adapter for Typwriter.
// Replaces ~/.dsh and cordis.patch.yml lookups with Orca CLI queries, ~/.agents/skills,
// and plugin-owned settings storage.
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { runOrcaJson } from './orca-cli.js';
import { findOnPath } from '../host/programs.js';
import * as wordexport from '../host/wordexport.js';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
const DESC_LIMIT = 240;

function parseFrontmatter(md) {
  const out = {};
  const m = FRONTMATTER.exec(md);
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

async function scanSkillsFolder(dir, seen, out) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const md = await readFile(join(dir, e.name, 'SKILL.md'), 'utf8').catch(() => null);
    if (md === null) continue;
    const fm = parseFrontmatter(md);
    const name = fm.name || e.name;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({
      id: e.name,
      name,
      description: (fm.description || '').slice(0, DESC_LIMIT)
    });
  }
}

/**
 * List installed Orca skills plus local `.agents/skills` in workspace & user home.
 */
export async function listSkills(activeRoot = null, { cli = { runOrcaJson }, homeDir = homedir() } = {}) {
  const seen = new Set();
  const out = [];

  const r = await cli.runOrcaJson(['skills', 'installed'], { timeoutMs: 8_000 });
  if (r.ok && Array.isArray(r.result?.skills)) {
    for (const s of r.result.skills) {
      const name = s?.name || s?.id;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        id: String(s.id || name),
        name: String(name),
        description: String(s.description || '').slice(0, DESC_LIMIT),
        ...(Array.isArray(s.providers) ? { providers: s.providers } : {}),
        ...(s.sourceLabel ? { sourceLabel: String(s.sourceLabel) } : {})
      });
    }
  }

  const dirs = [
    ...(activeRoot ? [join(activeRoot, '.agents', 'skills'), join(activeRoot, '.agent', 'skills')] : []),
    join(homeDir, '.agents', 'skills')
  ];
  for (const d of dirs) {
    await scanSkillsFolder(d, seen, out);
  }

  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * List Orca plugins from `orca plugin list --json`.
 */
export async function listPlugins({ cli = { runOrcaJson } } = {}) {
  const r = await cli.runOrcaJson(['plugin', 'list'], { timeoutMs: 8_000 });
  if (!r.ok || !Array.isArray(r.result?.plugins)) return [];
  return r.result.plugins
    .map((p) => ({
      name: String(p.name || p.pluginKey || ''),
      version: String(p.version || ''),
      enabled: p.status !== 'disabled'
    }))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
}

/**
 * Orca may run the worker in Electron. Only offer a standalone Node command independent of cwd.
 * @returns {{ command: string, args: [string] } | null}
 */
export function standaloneMcpConfig(
  pluginRoot,
  { execPath = process.execPath, path = process.env.PATH || process.env.Path || '' } = {}
) {
  let command = execPath;
  if (!isAbsolute(execPath) || !/^node(?:js)?(?:\.exe)?$/i.test(basename(execPath))) {
    const searchPath = path.split(delimiter).filter(isAbsolute).join(delimiter);
    command = findOnPath(process.platform === 'win32' ? 'node.exe' : 'node', searchPath);
  }
  return command ? { command, args: [resolve(pluginRoot, 'src', 'mcp', 'server.mjs')] } : null;
}

/**
 * Merge Orca's configured MCP servers with plugin-stored custom MCP server URLs.
 */
export async function mcpList(settings, { cli = { runOrcaJson } } = {}) {
  const seen = new Set();
  const out = [];

  const r = await cli.runOrcaJson(['mcp', 'list'], { timeoutMs: 8_000 });
  if (r.ok && Array.isArray(r.result?.servers)) {
    for (const s of r.result.servers) {
      const name = String(s?.name || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        transport: s.transport || 'http',
        url: s.transport === 'command' ? `orca-mcp://${name}` : String(s.url || `orca-mcp://${name}`),
        token: '',
        managedByOrca: true
      });
    }
  }

  const stored = Array.isArray(settings?.mcpServers) ? settings.mcpServers : [];
  for (const s of stored) {
    if (!s || typeof s.name !== 'string' || typeof s.url !== 'string') continue;
    const name = s.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      url: s.url.trim(),
      token: typeof s.token === 'string' ? s.token : ''
    });
  }

  return out;
}

export async function mcpSet(servers, store) {
  const clean = (Array.isArray(servers) ? servers : [])
    .filter((s) => s && typeof s.name === 'string' && s.name.trim() && typeof s.url === 'string' && s.url.trim())
    .filter((s) => !String(s.url).startsWith('orca-mcp://'))
    .map((s) => ({
      name: s.name.trim(),
      url: s.url.trim(),
      token: typeof s.token === 'string' ? s.token.trim() : ''
    }));
  await store.setSettings({ mcpServers: clean });
  return { ok: true, servers: clean };
}

export async function mcpTest(server = {}) {
  const url = String(server?.url || '').trim();
  if (!url) return { ok: false, error: 'Missing MCP URL' };
  if (url.startsWith('orca-mcp://')) return { ok: true, status: 200 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  try {
    const headers = {};
    if (server.token) headers.authorization = `Bearer ${String(server.token).trim()}`;
    const res = await fetch(url, { method: 'GET', headers, signal: ctrl.signal });
    return { ok: res.ok || res.status === 405, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function zoteroMcpToken() {
  // Check common Zotero profile locations for llm-for-zotero MCP bearer token
  const home = homedir();
  const profileRoots = [
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'Zotero', 'Zotero', 'Profiles')] : []),
    join(home, 'Library', 'Application Support', 'Zotero', 'Profiles'),
    join(home, '.zotero', 'zotero')
  ];
  for (const root of profileRoots) {
    if (!existsSync(root)) continue;
    const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const prefs = await readFile(join(root, d.name, 'prefs.js'), 'utf8').catch(() => null);
      if (!prefs) continue;
      const m = /user_pref\("extensions\.zotero\.llm\.mcpToken",\s*"([^"]+)"\)/.exec(prefs);
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

const VALID_PRESETS = new Set(['workspace-write', 'read-only', 'full-access']);

export async function permissionGet(store) {
  const s = (await store.getSettings()) || {};
  const preset = VALID_PRESETS.has(s.agentPermissionPreset) ? s.agentPermissionPreset : 'workspace-write';
  return { ok: true, preset };
}

export async function permissionSet(preset, store) {
  const next = VALID_PRESETS.has(preset) ? preset : 'workspace-write';
  await store.setSettings({ agentPermissionPreset: next });
  return { ok: true, preset: next };
}

/** Opt-in: install L2Word Word-export skill to `~/.agents/skills/l2word-typst` (with explicit path disclosure). */
export async function wordDeploySkill(homeDir = homedir()) {
  const baseDir = join(homeDir, '.agents');
  const res = await wordexport.deploySkill(() => baseDir);
  if (!res?.ok) return res;
  return {
    ok: true,
    skillDir: res.skillDir,
    path: res.skillDir,
    name: res.name
  };
}

/** Remove opt-in L2Word skill from `~/.agents/skills/l2word-typst`. */
export async function wordRemoveSkill(homeDir = homedir()) {
  const dest = join(homeDir, '.agents', 'skills', 'l2word-typst');
  if (!existsSync(dest)) return { ok: true, removed: false, path: dest };
  await rm(dest, { recursive: true, force: true });
  return { ok: true, removed: true, path: dest };
}

export function wordSkillDeployed(homeDir = homedir()) {
  const baseDir = join(homeDir, '.agents');
  return wordexport.skillDeployed(() => baseDir);
}
