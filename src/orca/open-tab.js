// Helper to open or focus the Typwriter workbench inside Orca's embedded browser tab.
import { execFile } from 'node:child_process';

function resolveOrcaCli() {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND;
  if (process.platform === 'linux' && !process.env.ORCA_TERMINAL_HANDLE) return 'orca-ide';
  return 'orca';
}

function runOrca(args, timeoutMs = 15000) {
  const cli = resolveOrcaCli();
  return new Promise((resolve) => {
    execFile(cli, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: (stderr || err.message || String(err)).trim(), stdout: (stdout || '').trim() });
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
 * Opens `url` in Orca's embedded browser, reusing an existing Typwriter tab when one is already open.
 */
export async function openInOrcaTab(url, { worktreePath = null } = {}) {
  if (!url) return { ok: false, error: 'Missing workbench URL' };

  const targetOrigin = new URL(url).origin;
  const listArgs = ['tab', 'list', '--json'];
  if (worktreePath) listArgs.push('--worktree', `path:${worktreePath}`);

  const listed = await runOrca(listArgs);
  if (listed.ok) {
    const parsed = safeJson(listed.stdout);
    const tabs = parsed?.result?.tabs || parsed?.tabs || [];
    const existing = Array.isArray(tabs)
      ? tabs.find((t) => typeof t?.url === 'string' && t.url.startsWith(`${targetOrigin}/typwriter`))
      : null;
    if (existing?.browserPageId) {
      // Navigate/refresh if root param changed, and focus the tab
      const nav = await runOrca(['goto', '--page', String(existing.browserPageId), '--url', url, '--json']);
      if (nav.ok) {
        return { ok: true, reused: true, pageId: String(existing.browserPageId), url };
      }
    }
  }

  const createArgs = ['tab', 'create', '--url', url, '--json'];
  if (worktreePath) createArgs.push('--worktree', `path:${worktreePath}`);
  const created = await runOrca(createArgs);
  if (created.ok) {
    const parsed = safeJson(created.stdout);
    const pageId = parsed?.result?.browserPageId || parsed?.result?.tab?.browserPageId || null;
    return { ok: true, reused: false, pageId: pageId ? String(pageId) : null, url };
  }

  return { ok: false, url, error: created.error || 'Failed to open Orca browser tab' };
}
