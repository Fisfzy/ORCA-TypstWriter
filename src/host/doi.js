// Citation lookups behind the Cite by DOI dialog: one DOI's BibTeX, a title search across Crossref
// and DataCite (arXiv), and a book by ISBN or a paper by PubMed ID.
//
// Ported from dsh-typwriter's electron/src/cite/doiLookup.ts and cite/citeSearch.ts. There the
// calls went through Electron's net.fetch for the system proxy; here `fetch` is injected, and so is
// every registry's address, so a test can answer all of them from one loopback server. The result
// shapes are the ones the dialog reads: { ok: true, ... } or { ok: false, reason, error? }, with
// 'offline' for a request that did not land and 'not-found' for one that landed on nothing.

import { text as readText } from 'node:stream/consumers';

export const LOOKUP_ENDPOINTS = Object.freeze({
  /** doi.org's content negotiation: hands the request on to whichever registry issued the DOI */
  doi: 'https://doi.org',
  crossref: 'https://api.crossref.org',
  datacite: 'https://api.datacite.org',
  openLibrary: 'https://openlibrary.org',
  pubmed: 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils'
});

const TIMEOUT_MS = 15_000;
const BIBTEX_BYTES = 1024 * 1024;
const REGISTRY_BYTES = 4 * 1024 * 1024;
// more than the dialog shows: the ranking needs room to lift the right paper out of a source's order
const CROSSREF_ROWS = 20;
const DATACITE_ROWS = 25;
// what a person would cite; Crossref also registers journals, issues, figures and peer reviews
const CITABLE = new Set([
  'journal-article',
  'proceedings-article',
  'book',
  'book-chapter',
  'monograph',
  'edited-book',
  'reference-book',
  'reference-entry',
  'posted-content',
  'report',
  'dissertation',
  'standard'
]);

const DOI_RE = /^10\.\d{4,9}\/\S+$/;
const ISBN_RE = /^\d{9}[\dX]$|^\d{13}$/;
const PMID_RE = /^\d{1,9}$/;
/** a validator's answer for an argument the dialog did not send as a string: nothing to ask */
const shaped = (re, value) => typeof value === 'string' && re.test(value);

/** the address a DOI is asked at: each piece escaped on its own, for the slashes are the DOI's, and doi.org reads them as such */
export function doiUrl(doi, endpoints = LOOKUP_ENDPOINTS) {
  return `${endpoints.doi}/${doi.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Cite by DOI's one network call: the BibTeX for a DOI, through doi.org's content negotiation.
 *
 * doi.org hands the request on to whichever registry issued the DOI (Crossref for most journals,
 * DataCite for arXiv and datasets, mEDRA, JaLC, ...), and each of them can answer
 * application/x-bibtex. A registry that cannot sends its landing page instead, with a 200, so an
 * answer counts only if it is an entry.
 */
export async function lookupDoi(doi, fetch, userAgent, endpoints = LOOKUP_ENDPOINTS) {
  if (!shaped(DOI_RE, doi)) return { ok: false, reason: 'not-found' };
  const got = await getText(doiUrl(doi, endpoints), fetch, userAgent, 'application/x-bibtex; charset=utf-8', BIBTEX_BYTES);
  if (got.status === 406 || got.status === 415) return { ok: false, reason: 'no-bibtex' };
  if (!got.ok) return failure(got);
  const bibtex = got.body;
  return /^\s*@\w+\s*\{/.test(bibtex) ? { ok: true, bibtex } : { ok: false, reason: 'no-bibtex' };
}

/**
 * Papers matching a title, from Crossref and from DataCite (which is where arXiv registers): both
 * ways of asking DataCite, by the whole phrase and by every word, run alongside Crossref. A source
 * that fails is simply not in the list; only when all three fail is the search a failure, and then
 * 'offline' if any of them could not be reached.
 */
export async function searchWorks(query, fetch, userAgent, endpoints = LOOKUP_ENDPOINTS) {
  const q = query.trim().slice(0, 300);
  const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter((w) => w.length > 1) ?? [];
  if (!words.length) return { ok: true, hits: [] };

  const datacite = (text) => {
    const url =
      `${endpoints.datacite}/dois?query=${encodeURIComponent(text)}&client-id=arxiv.content&page%5Bsize%5D=${DATACITE_ROWS}` +
      '&fields%5Bdois%5D=doi,titles,creators,publicationYear';
    return getJson(url, fetch, userAgent);
  };
  const crossref = getJson(
    `${endpoints.crossref}/works?query.bibliographic=${encodeURIComponent(q)}&rows=${CROSSREF_ROWS}` +
      '&select=DOI,title,author,container-title,publisher,issued,type,is-referenced-by-count',
    fetch,
    userAgent
  );
  const phrase = datacite(`titles.title:"${words.join(' ')}"`);
  const everyWord = datacite(words.map((w) => `(titles.title:${w} OR creators.familyName:${w})`).join(' AND '));

  const [c, p, e] = await Promise.all([crossref, phrase, everyWord]);
  if (!c.ok && !p.ok && !e.ok) {
    const failed = [c, p, e].find((a) => a.reason === 'offline') ?? c;
    return { ok: false, reason: failed.reason, error: failed.error };
  }

  const hits = [];
  const seen = new Set();
  const add = (hit) => {
    if (!hit || seen.has(hit.doi.toLowerCase())) return;
    seen.add(hit.doi.toLowerCase());
    hits.push(hit);
  };
  if (c.ok) for (const item of asArray(field(field(c.body, 'message'), 'items'))) add(crossrefHit(item));
  for (const answer of [p, e]) if (answer.ok) for (const item of asArray(field(answer.body, 'data'))) add(dataciteHit(item));
  return { ok: true, hits };
}

/** A book by its ISBN, as a @book entry: Open Library's edition record for the title and publisher,
 *  its search for the authors (the edition names only their keys). */
export async function lookupIsbn(isbn, fetch, userAgent, endpoints = LOOKUP_ENDPOINTS) {
  if (!shaped(ISBN_RE, isbn)) return { ok: false, reason: 'not-found' };
  const [edition, work] = await Promise.all([
    getJson(`${endpoints.openLibrary}/isbn/${isbn}.json`, fetch, userAgent),
    getJson(`${endpoints.openLibrary}/search.json?isbn=${isbn}&fields=author_name&limit=1`, fetch, userAgent)
  ]);
  if (!edition.ok) return failure(edition);
  const title = [text(field(edition.body, 'title')), text(field(edition.body, 'subtitle'))].filter(Boolean).join(': ');
  if (!title) return { ok: false, reason: 'not-found' };
  const authors = work.ok
    ? asArray(field(asArray(field(work.body, 'docs'))[0], 'author_name'))
        .map(text)
        .filter(Boolean)
    : [];
  const fields = {
    title,
    // "Donald E. Knuth" is a name BibTeX splits itself; "van" and "de" particles included
    author: authors.join(' and '),
    publisher: asArray(field(edition.body, 'publishers')).map(text).find(Boolean) ?? '',
    year: /\b(\d{4})\b/.exec(text(field(edition.body, 'publish_date')))?.[1] ?? '',
    isbn
  };
  return { ok: true, bibtex: entry('book', 'isbn', fields) };
}

/** A paper by its PubMed ID: its DOI when the record has one, which is the better citation; else a
 *  @article built from the record. */
export async function lookupPmid(pmid, fetch, userAgent, endpoints = LOOKUP_ENDPOINTS) {
  if (!shaped(PMID_RE, pmid)) return { ok: false, reason: 'not-found' };
  const got = await getJson(`${endpoints.pubmed}/esummary.fcgi?db=pubmed&id=${pmid}&retmode=json`, fetch, userAgent);
  if (!got.ok) return failure(got);
  const record = field(field(got.body, 'result'), pmid);
  if (!record || field(record, 'error') || !text(field(record, 'title'))) return { ok: false, reason: 'not-found' };

  const doi = asArray(field(record, 'articleids'))
    .filter((id) => text(field(id, 'idtype')) === 'doi')
    .map((id) => text(field(id, 'value')))
    .find((v) => DOI_RE.test(v));  if (doi) return { ok: true, doi };

  const names = asArray(field(record, 'authors'))
    .map((a) => (text(field(a, 'authtype')) === 'CollectiveName' ? `{${text(field(a, 'name'))}}` : medlineName(text(field(a, 'name')))))
    .filter(Boolean);
  const fields = {
    // the record's own punctuation: a closing full stop, and brackets around a translated title
    title: text(field(record, 'title'))
      .replace(/^\[(.*)\]\.?$/, '$1')
      .replace(/\.$/, ''),
    author: names.join(' and '),
    journal: text(field(record, 'fulljournalname')).replace(/\s*\([^)]*\)$/, '') || text(field(record, 'source')),
    volume: text(field(record, 'volume')),
    number: text(field(record, 'issue')),
    pages: fullRange(text(field(record, 'pages'))),
    year: /^(\d{4})/.exec(text(field(record, 'pubdate')))?.[1] ?? '',
    eprint: pmid,
    eprinttype: 'pubmed'
  };
  return { ok: true, bibtex: entry('article', `pmid${pmid}`, fields) };
}

// ---- plumbing ---------------------------------------------------------------------------------------

// Shared by the academic fetches. Cancel rejected responses so the connection can be released.
export function discardBody(res) {
  res.body?.cancel().catch(() => {});
}

/** Content-Length may be absent or describe compressed bytes. Count the decoded chunks too.
 *  Exiting the loop early cancels the fetch stream, including when a disk write fails. */
export async function* limitedBody(res, limit) {
  const tooLarge = () => new RangeError(`Response too large (limit ${limit} bytes)`);
  if (Number(res.headers.get('content-length')) > limit) {
    discardBody(res);
    throw tooLarge();
  }
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw tooLarge();
    yield chunk;
  }
}

// A fetch deadline can surface as AbortError while consuming the body.
export function isTimeout(err) {
  const code = err?.cause?.code ?? err?.code;
  return err?.name === 'TimeoutError' || err?.name === 'AbortError' || code === 'ETIMEDOUT' || /^UND_ERR_\w+_TIMEOUT$/.test(code);
}

async function getText(url, fetch, userAgent, accept, limit) {
  try {
    const res = await fetch(url, {
      headers: { Accept: accept, 'User-Agent': userAgent },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) {
      discardBody(res);
      return { ok: false, reason: 'failed', status: res.status, error: `HTTP ${res.status}` };
    }
    return { ok: true, body: await readText(limitedBody(res, limit)) };
  } catch (e) {
    if (e instanceof RangeError) return { ok: false, reason: 'failed', error: e.message };
    if (isTimeout(e)) return { ok: false, reason: 'offline', error: 'Request timed out' };
    return { ok: false, reason: 'offline', error: e instanceof Error ? e.message : String(e) };
  }
}

async function getJson(url, fetch, userAgent) {
  const got = await getText(url, fetch, userAgent, 'application/json', REGISTRY_BYTES);
  if (!got.ok) return got;
  try {
    return { ok: true, body: JSON.parse(got.body) };
  } catch {
    return { ok: false, reason: 'failed', error: 'not JSON' };
  }
}

function failure(got) {
  return got.status === 404 ? { ok: false, reason: 'not-found' } : { ok: false, reason: got.reason, error: got.error };
}

function crossrefHit(item) {
  const doi = text(field(item, 'DOI'));
  const title = plain(text(asArray(field(item, 'title'))[0]));
  if (!doi || !title || !CITABLE.has(text(field(item, 'type')))) return null;
  const year = asArray(asArray(field(field(item, 'issued'), 'date-parts'))[0])[0];
  return {
    doi,
    title,
    authors: asArray(field(item, 'author'))
      .map((a) => text(field(a, 'family')) || text(field(a, 'name')))
      .filter(Boolean),
    venue: plain(text(asArray(field(item, 'container-title'))[0])) || text(field(item, 'publisher')),
    year: typeof year === 'number' ? String(year) : '',
    cites: Number(field(item, 'is-referenced-by-count')) || 0
  };
}

function dataciteHit(item) {
  const a = field(item, 'attributes');
  const doi = text(field(a, 'doi'));
  const title = plain(text(field(asArray(field(a, 'titles'))[0], 'title')));
  if (!doi || !title) return null;
  return {
    // DataCite lower-cases the prefix; arXiv writes it 10.48550/arXiv.<id>
    doi: doi.replace(/^10\.48550\/arxiv\./i, '10.48550/arXiv.'),
    title,
    authors: asArray(field(a, 'creators'))
      .map((c) => text(field(c, 'familyName')) || text(field(c, 'name')))
      .filter(Boolean),
    venue: 'arXiv',
    year: String(field(a, 'publicationYear') ?? ''),
    cites: 0
  };
}

/** MEDLINE's "Smith JA" as BibTeX's "Smith, J. A.", and its capitals-only old records in title case */
export function medlineName(name) {
  const m = /^(.*\S)\s+([A-Z]{1,4})$/.exec(name.trim());
  if (!m) return name.trim();
  const family = m[1] === m[1].toUpperCase() ? m[1].toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase()) : m[1];
  return `${family}, ${m[2].split('').join('. ')}.`;
}

/** "737-8" is 737 to 738: MEDLINE drops the leading digits the end page shares with the start */
export function fullRange(pages) {
  const m = /^(\d+)-(\d+)$/.exec(pages);
  if (!m || m[2].length >= m[1].length) return pages.replace('-', '--');
  return `${m[1]}--${m[1].slice(0, m[1].length - m[2].length)}${m[2]}`;
}

export function entry(type, key, fields) {
  // values are plain text; only an organization author keeps its braces, to stay one name
  const lines = Object.entries(fields)
    .filter(([, v]) => v)
    .map(([k, v]) => `  ${k} = {${k === 'author' ? v : v.replace(/[{}]/g, '')}},`);
  return `@${type}{${key},\n${lines.join('\n')}\n}`;
}

/** registry titles carry markup (<i>, <sub>, MathML) and entities; the list shows words */
export function plain(s) {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function field(o, name) {
  return o && typeof o === 'object' ? o[name] : undefined;
}

function asArray(o) {
  return Array.isArray(o) ? o : [];
}

function text(o) {
  return typeof o === 'string' ? o.trim() : typeof o === 'number' ? String(o) : '';
}
