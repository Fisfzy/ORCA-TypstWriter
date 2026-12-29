// Zotero citation bridge, via Better BibTeX's localhost server (fixed port 23119).
//
// Ported from dsh-typwriter's electron/src/zotero.ts; there the calls were ipcMain handlers, here
// they are plain functions with `fetch` and the server's address injected, so a test can stand a
// Better BibTeX up on a loopback port of its own. src/orca/orca-rpc.js wires them to zotero:*.
//
// Three thin calls and no state: probe (is Zotero up, does it have BBT), search (JSON-RPC
// item.search - library matches with their citekeys, feeding the in-app picker dialog), and
// export (JSON-RPC item.export - the picked entries as BibTeX/BibLaTeX text). The renderer
// cannot make these requests itself: its CSP has no connect-src for the Zotero port, and that
// is fine - loopback fetches from the host are the same idiom the Typst preview pages use.
//
// Deliberately NOT Better BibTeX's CAYW picker: that pops a window of Zotero's own, behind a
// one-at-a-time integration lock, and the request blocks while it is open - it read as a hang
// and wedged itself when the window went unnoticed. Searching and picking inside the app keeps
// the whole flow visible and lock-free.

export const ZOTERO_BASE = 'http://127.0.0.1:23119/better-bibtex';

/** the matches a picker row shows, at most this many: "the whole library" can be thousands */
export const ZOTERO_MAX_ITEMS = 100;

const message = (err) => (err instanceof Error ? err.message : String(err));

/** one JSON-RPC call to Better BibTeX; { result, error } as the server answered, never thrown */
async function rpc(base, method, params, fetch, timeoutMs) {
  const res = await fetch(`${base}/json-rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) return { http: res.status };
  return (await res.json()) ?? {};
}

/**
 * running: the port answered at all (Zotero's connector server). bbt: the better-bibtex route
 * exists AND reports ready - a plain Zotero answers the port but 404s the path. Never fails:
 * "not running" is an answer, not an error.
 */
export async function zoteroProbe({ fetch = globalThis.fetch, base = ZOTERO_BASE } = {}) {
  try {
    const res = await fetch(`${base}/cayw?probe=1`, { signal: AbortSignal.timeout(2000) });
    const text = await res.text();
    return { ok: true, running: true, bbt: res.ok && /ready/i.test(text) };
  } catch {
    return { ok: true, running: false, bbt: false };
  }
}

/**
 * Library matches for a query, with their citekeys. An EMPTY query is a real request:
 * item.search('') returns the whole library, which is what fills the picker before the user
 * types. Capped, because "whole library" can be thousands. CSL-JSON entries, cut down to what
 * the picker rows show, plus the key everything is by; an entry without a citekey is no use.
 */
export async function zoteroSearch(query, { fetch = globalThis.fetch, base = ZOTERO_BASE } = {}) {
  const q = typeof query === 'string' ? query.trim() : '';
  try {
    const answer = await rpc(base, 'item.search', [q], fetch, 10_000);
    if (answer.http) return { ok: false, error: `Zotero answered ${answer.http}` };
    if (answer.error) return { ok: false, error: answer.error.message ?? 'search failed' };
    const items = (Array.isArray(answer.result) ? answer.result : [])
      .map((raw) => {
        const o = raw && typeof raw === 'object' ? raw : {};
        const citekey = typeof o.citekey === 'string' ? o.citekey : typeof o['citation-key'] === 'string' ? o['citation-key'] : '';
        const authors = Array.isArray(o.author) ? o.author : [];
        const author = authors
          .map((a) => (a && typeof a === 'object' ? (typeof a.family === 'string' ? a.family : typeof a.literal === 'string' ? a.literal : '') : ''))
          .filter(Boolean)
          .join(', ');
        const issued = o.issued && typeof o.issued === 'object' ? o.issued : undefined;
        const parts = issued?.['date-parts'];
        const year = String(parts?.[0]?.[0] ?? '');
        return { citekey, title: typeof o.title === 'string' ? o.title : '', author, year };
      })
      .filter((i) => i.citekey)
      .slice(0, ZOTERO_MAX_ITEMS);
    return { ok: true, items };
  } catch (err) {
    return { ok: false, error: message(err) };
  }
}

/**
 * The picked entries as bib text, through the named BBT translator (e.g. 'Better BibTeX' or
 * 'Better BibLaTeX'). Current BBT returns the text; some versions wrapped it in an array, so the
 * first string in either is taken.
 */
export async function zoteroExport(keys, translator, { fetch = globalThis.fetch, base = ZOTERO_BASE } = {}) {
  const list = (Array.isArray(keys) ? keys : []).filter((k) => typeof k === 'string' && k);
  const name = typeof translator === 'string' ? translator : '';
  if (!list.length || !name) return { ok: false, error: 'nothing to export' };
  try {
    const answer = await rpc(base, 'item.export', [list, name], fetch, 30_000);
    if (answer.http) return { ok: false, error: `Zotero answered ${answer.http}` };
    if (answer.error) return { ok: false, error: answer.error.message ?? 'export failed' };
    const result = answer.result;
    const bib = typeof result === 'string' ? result : Array.isArray(result) ? result.find((r) => typeof r === 'string') : null;
    if (typeof bib !== 'string') return { ok: false, error: 'unexpected export response' };
    return { ok: true, bib };
  } catch (err) {
    return { ok: false, error: message(err) };
  }
}
