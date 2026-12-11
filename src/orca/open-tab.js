// The Typwriter workbench's tab in Orca's embedded browser: open or focus it, and close it.
import { runOrcaJson } from './orca-cli.js';

/** The embedded-browser tabs that show the Typwriter workbench served from `origin`. */
function typwriterTabs(tabs, origin) {
  if (!Array.isArray(tabs)) return [];
  return tabs.filter((t) => typeof t?.url === 'string' && t.url.startsWith(`${origin}/typwriter`));
}

/**
 * Opens `url` in Orca's embedded browser in the currently focused workspace,
 * reusing an existing Typwriter tab when one is already open.
 */
export async function openInOrcaTab(url, { forceNavigate = false } = {}) {
  if (!url) return { ok: false, reused: false, pageId: null, url: null, error: 'Missing workbench URL' };

  const targetOrigin = new URL(url).origin;
  const listed = await runOrcaJson(['tab', 'list']);
  if (listed.ok) {
    const existing = typwriterTabs(listed.result?.tabs || listed.data?.tabs || [], targetOrigin)[0] ?? null;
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

/**
 * Closes every embedded-browser tab that shows the Typwriter workbench served from `baseUrl`
 * (the tabs `openInOrcaTab` reuses), and no other page. Never throws: when the tabs cannot be
 * listed, or one of them cannot be closed, the tabs closed before it are still counted.
 * @param {string} baseUrl `http://127.0.0.1:<port>` the workbench is served from
 * @param {{ cli?: { runOrcaJson: typeof runOrcaJson } }} [opts]
 * @returns {Promise<{ ok: true, closedCount: number } | { ok: false, closedCount: number, error: string }>}
 */
export async function closeOrcaTabs(baseUrl, { cli = { runOrcaJson } } = {}) {
  let closedCount = 0;
  try {
    if (!baseUrl) return { ok: true, closedCount };
    const origin = new URL(baseUrl).origin;
    const listed = await cli.runOrcaJson(['tab', 'list']);
    if (!listed?.ok) {
      return { ok: false, closedCount, error: listed?.error || 'Failed to list Orca browser tabs' };
    }
    const own = typwriterTabs(listed.result?.tabs || listed.data?.tabs || [], origin);
    let error = null;
    for (const tab of own) {
      const pageId = String(tab.browserPageId ?? '').trim();
      const closed = pageId ? await cli.runOrcaJson(['tab', 'close', '--page', pageId]) : null;
      if (closed?.ok) closedCount += 1;
      else error ??= closed?.error || `Failed to close Orca browser tab ${pageId || '(no page id)'}`;
    }
    return error ? { ok: false, closedCount, error } : { ok: true, closedCount };
  } catch (e) {
    return { ok: false, closedCount, error: String(e?.message || e) };
  }
}
