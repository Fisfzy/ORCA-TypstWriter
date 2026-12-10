// Helper to open or focus the Typwriter workbench inside Orca's embedded browser tab.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

function resolveOrcaCli() {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const installed = join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
      if (existsSync(installed)) return installed;
    }
    return 'orca.exe';
  }
  if (process.platform === 'linux' && !process.env.ORCA_TERMINAL_HANDLE) return 'orca-ide';
  return 'orca';
}

function runOrca(args, timeoutMs = 15000) {
  const cli = resolveOrcaCli();
  return new Promise((resolve) => {
    execFile(cli, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message || String(err)).trim();
        resolve({ ok: false, error: msg, stdout: (stdout || '').trim() });
        return;
      }
      resolve({ ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
    });
  });
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Opens `url` in Orca's embedded browser in the currently focused workspace,
 * reusing an existing Typwriter tab when one is already open.
 */
export async function openInOrcaTab(url, { forceNavigate = false } = {}) {
  if (!url) return { ok: false, reused: false, pageId: null, url: null, error: 'Missing workbench URL' };

  const targetOrigin = new URL(url).origin;
  const listed = await runOrca(['tab', 'list', '--json']);
  if (listed.ok) {
    const parsed = safeJson(listed.stdout);
    const tabs = parsed?.result?.tabs || parsed?.tabs || [];
    const existing = Array.isArray(tabs)
      ? tabs.find((t) => typeof t?.url === 'string' && t.url.startsWith(`${targetOrigin}/typwriter`))
      : null;
    if (existing?.browserPageId) {
      const pageId = String(existing.browserPageId);
      const switched = await runOrca(['tab', 'switch', '--page', pageId, '--json']);
      if (forceNavigate) {
        await runOrca(['goto', '--page', pageId, '--url', url, '--json']);
      }
      if (switched.ok) {
        return { ok: true, reused: true, pageId, url, error: null };
      }
    }
  }

  const created = await runOrca(['tab', 'create', '--url', url, '--json']);
  if (created.ok) {
    const parsed = safeJson(created.stdout);
    const pageId = parsed?.result?.browserPageId || parsed?.result?.tab?.browserPageId || null;
    return { ok: true, reused: false, pageId: pageId ? String(pageId) : null, url, error: null };
  }

  return { ok: false, reused: false, pageId: null, url, error: created.error || 'Failed to open Orca browser tab' };
}
