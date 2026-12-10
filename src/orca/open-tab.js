// Helper to open or focus the Typwriter workbench inside Orca's embedded browser tab.
import { runOrcaJson } from './orca-cli.js';

/**
 * Opens `url` in Orca's embedded browser in the currently focused workspace,
 * reusing an existing Typwriter tab when one is already open.
 */
export async function openInOrcaTab(url, { forceNavigate = false } = {}) {
  if (!url) return { ok: false, reused: false, pageId: null, url: null, error: 'Missing workbench URL' };

  const targetOrigin = new URL(url).origin;
  const listed = await runOrcaJson(['tab', 'list']);
  if (listed.ok) {
    const tabs = listed.result?.tabs || listed.data?.tabs || [];
    const existing = Array.isArray(tabs)
      ? tabs.find((t) => typeof t?.url === 'string' && t.url.startsWith(`${targetOrigin}/typwriter`))
      : null;
    if (existing?.browserPageId) {
      const pageId = String(existing.browserPageId);
      const switched = await runOrcaJson(['tab', 'switch', '--page', pageId]);
      if (forceNavigate) {
        await runOrcaJson(['goto', '--page', pageId, '--url', url]);
      }
      if (switched.ok) {
        return { ok: true, reused: true, pageId, url, error: null };
      }
    }
  }

  const created = await runOrcaJson(['tab', 'create', '--url', url]);
  if (created.ok) {
    const pageId = created.result?.browserPageId || created.result?.tab?.browserPageId || null;
    return { ok: true, reused: false, pageId: pageId ? String(pageId) : null, url, error: null };
  }

  return { ok: false, reused: false, pageId: null, url, error: created.error || 'Failed to open Orca browser tab' };
}
