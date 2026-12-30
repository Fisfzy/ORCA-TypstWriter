// The academic features ported from dsh-typwriter: Local History, Zotero through Better BibTeX,
// citation lookups (DOI / ISBN / PMID / title search) and templates with the Typst Universe gallery,
// each through its RPC wiring in orca-rpc.js. Servers are loopback mocks (in-memory when listen
// is denied) and every folder a temp folder. Nothing here reaches a real service.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { LocalHistory, LOCAL_HISTORY_LIMITS } from '../host/localHistory.js';
import { ZOTERO_BASE, ZOTERO_MAX_ITEMS, zoteroExport, zoteroProbe, zoteroSearch } from '../host/zotero.js';
import { LOOKUP_ENDPOINTS, doiUrl, fullRange, lookupDoi, lookupIsbn, lookupPmid, medlineName, plain, searchWorks } from '../host/doi.js';
import {
  UNIVERSE_ENDPOINTS,
  adoptStagedDir,
  applyUserTemplate,
  clearTemplateIndexCache,
  createStagedDir,
  deleteUserTemplate,
  discardStagedDir,
  fetchTemplateIndex,
  fetchThumbnail,
  isInsidePath,
  isTemplateId,
  listUserTemplates,
  ownStagedDir,
  packageUrl,
  saveUserTemplate,
  surveyProject,
  templateManifest,
  templateSlug,
  templatesFromIndex,
  uniqueTemplateId,
  unpackUniverseTemplate,
  updateUserTemplate
} from '../host/templates.js';
import { createOrcaDispatch } from './orca-rpc.js';

// ---- helpers ------------------------------------------------------------------------------------------

/** a temp folder, removed when the test ends */
async function tempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

const write = async (base, rel, text) => {
  const abs = join(base, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, text, 'utf8');
  return abs;
};

// Keep the HTTP integration path where possible. Sandboxes that forbid listening can
// exercise the same routes and assertions through the hosts' injected fetch instead.
const inMemory = new Map();
let nextOrigin = 0;
async function listen(server) {
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    return null;
  }
}

async function fetch(input, init) {
  const url = new URL(input);
  if (url.origin === 'http://closed.invalid') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  const serve = inMemory.get(url.origin);
  if (!serve) return globalThis.fetch(input, init);
  const req = new Request(input, init);
  const { status, headers, body } = serve(url, { method: req.method, headers: Object.fromEntries(req.headers) }, await req.text());
  return new Response(body, { status, headers });
}

/**
 * A server on 127.0.0.1 with a port of its own. `routes` maps a path prefix to an answer
 * ({ status?, type?, body }); a prefix ending in "/" matches everything under it.
 */
async function mockServer(t, routes) {
  const hits = [];
  function serve(url, req, body) {
    hits.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });
    const route = Object.entries(routes).find(([prefix]) => url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'));
    const answer = route ? route[1](url, req, body) : { status: 404, body: 'no route' };
    return {
      status: answer.status ?? 200,
      headers: { 'content-type': answer.type ?? 'application/json' },
      body: Buffer.isBuffer(answer.body) || typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)
    };
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const answer = serve(url, req, body);
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
    });
  });
  const origin = await listen(server);
  if (!origin) {
    const key = `http://mock-${++nextOrigin}.invalid`;
    inMemory.set(key, serve);
    t.after(() => inMemory.delete(key));
    return { origin: key, hits };
  }
  t.after(() => new Promise((r) => server.close(r)));
  return { origin, hits };
}

/** an address nothing listens on, for "offline" answers */
async function closedOrigin() {
  const server = createServer();
  const origin = await listen(server);
  if (!origin) return 'http://closed.invalid';
  await new Promise((r) => server.close(r));
  return origin;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// ---- Local History ------------------------------------------------------------------------------------

test('Local History keeps a copy per save, gathers saves from one source, and skips what changed nothing', async (t) => {
  const home = join(await tempDir(t, 'typwriter-history-'), 'History');
  const h = new LocalHistory(home);
  const file = '/papers/thesis/main.typ';
  const t0 = Date.parse('2026-01-01T10:00:00Z');

  assert.deepEqual(await h.list(file), []);
  assert.equal(await h.read(file, 'nope'), null);
  assert.equal(await h.remove(file, 'nope'), false);

  const first = await h.add(file, 'v1', undefined, undefined, t0);
  assert.match(first.id, /^[A-Za-z0-9]{4}(\.typ)?$/);
  assert.equal(first.timestamp, t0);
  assert.equal(first.started, t0);
  assert.equal(first.source, undefined);
  // a save from the same kind, two minutes on, goes into the same copy
  const merged = await h.add(file, 'v2', undefined, undefined, t0 + 2 * MINUTE);
  assert.equal(merged.id, first.id);
  assert.equal(await h.read(file, first.id), 'v2');
  assert.equal(merged.timestamp, t0 + 2 * MINUTE);
  assert.equal((await h.list(file)).length, 1);
  // six minutes from when the copy started: a new copy
  const second = await h.add(file, 'v3', undefined, undefined, t0 + 8 * MINUTE);
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await h.list(file)).map((e) => e.id), [first.id, second.id]);
  // a save that changed nothing adds nothing, whatever made the last entry
  const again = await h.add(file, 'v3', undefined, undefined, t0 + 9 * MINUTE);
  assert.equal(again.id, second.id);
  assert.equal((await h.list(file)).length, 2);
  // a copy kept before a Reload holds text nothing else has: never gathered over
  const reload = await h.add(file, 'v3 before reload', 'before-reload', undefined, t0 + 9.5 * MINUTE);
  assert.equal(reload.source, 'before-reload');
  assert.equal(await h.read(file, reload.id), 'v3 before reload');
  const reload2 = await h.add(file, 'v3 before reload again', 'before-reload', undefined, t0 + 10 * MINUTE);
  assert.notEqual(reload2.id, reload.id);
  assert.equal(await h.read(file, reload.id), 'v3 before reload');
  // a shared save gathers over a shared one, and keeps where a rename's copy came from
  const shared = await h.add(file, 'shared v1', 'shared', undefined, t0 + 11 * MINUTE);
  const shared2 = await h.add(file, 'shared v2', 'shared', '/old/place.typ', t0 + 11.5 * MINUTE);
  assert.equal(shared2.id, shared.id);
  assert.equal(shared2.sourceDescription, '/old/place.typ');
  // over the size limit: nothing kept
  assert.equal(await h.add(file, 'x'.repeat(LOCAL_HISTORY_LIMITS.maxFileSize + 1), undefined, undefined, t0), null);
  assert.equal((await h.list(file)).length, 5);
  // a second file has a history of its own, and is not the first one's
  const other = '/papers/thesis/chapter.typ';
  const o = await h.add(other, 'chapter', undefined, undefined, t0);
  assert.equal((await h.list(other)).length, 1);
  assert.equal(await h.read(other, o.id), 'chapter');
  assert.equal(await h.read(file, o.id), null);
  assert.equal(LOCAL_HISTORY_LIMITS.maxFileSize, 1024 * 1024);
});

test('Local History renames, removes, names entries, and keeps a named copy when it thins by age', async (t) => {
  const home = join(await tempDir(t, 'typwriter-history-'), 'History');
  // thinning runs on every save, so the setup stays whole: every copy for 3 days, then the last of
  // each day for 4. Saves never gather, so each one is a copy of its own.
  const h = new LocalHistory(home, { keepAllMs: 3 * DAY, keepDailyMs: 4 * DAY, mergeWindowMs: 0 });
  const file = '/papers/a.typ';
  const day = Date.parse('2026-01-01T10:00:00Z');
  const at = (d, minutes) => day + d * DAY + minutes * MINUTE;
  const e = [];
  for (let i = 0; i < 3; i++) e.push(await h.add(file, `day0 save ${i}`, undefined, undefined, at(0, i * 10)));
  const d1 = await h.add(file, 'day1 save', undefined, undefined, at(1, 0));
  const d2 = await h.add(file, 'day2 save', undefined, undefined, at(2, 0));
  assert.equal((await h.list(file)).length, 5);

  assert.equal(await h.rename(file, 'nope', 'a label'), false);
  assert.equal(await h.rename(file, e[0].id, '   '), false);
  assert.equal(await h.rename(file, e[0].id, '  the version I sent  '), true);
  assert.equal((await h.list(file)).find((x) => x.id === e[0].id).source, 'the version I sent');
  assert.equal(await h.read(file, e[0].id), 'day0 save 0');

  assert.equal(await h.remove(file, d1.id), true);
  assert.equal(await h.remove(file, d1.id), false);
  assert.equal((await h.list(file)).length, 4);

  // a save six days later thins: the named copy stays though it is the oldest, day 0's other two go
  // (past the four-day daily window), day 2's stays as the last of its day inside it, the newest stays
  const last = await h.add(file, 'day6 save', undefined, undefined, at(6, 0));
  assert.deepEqual((await h.list(file)).map((x) => x.id), [e[0].id, d2.id, last.id]);
  for (const gone of [e[1], e[2], d1]) assert.equal(await h.read(file, gone.id), null, gone.id);
});

test('Local History lists every file under a folder, moved or deleted included, and carries entries on a move', async (t) => {
  const home = join(await tempDir(t, 'typwriter-history-'), 'History');
  const h = new LocalHistory(home);
  const base = '/papers/project';
  const t0 = Date.parse('2026-01-01T10:00:00Z');
  const main = `${base}/main.typ`;
  const sub = `${base}/sections/one.typ`;
  const m = await h.add(main, 'main', undefined, undefined, t0);
  await h.add(sub, 'section', undefined, undefined, t0 + 1000);
  await h.add('/elsewhere/other.typ', 'not under', undefined, undefined, t0);

  const all = await h.all(base);
  assert.deepEqual(
    all.map((f) => [f.resource, f.count, f.newest]),
    [
      [sub, 1, t0 + 1000],
      [main, 1, t0]
    ]
  );
  assert.deepEqual(await h.all('/papers/project/sections'), [{ resource: sub, count: 1, newest: t0 + 1000 }]);
  assert.deepEqual(await h.all('/nowhere'), []);

  // a rename within a folder: the entries follow, and one more says where the file was
  const renamed = `${base}/intro.typ`;
  assert.deepEqual(await h.move(main, renamed), [renamed]);
  const after = await h.list(renamed);
  assert.equal(after.length, 2);
  assert.equal(after[0].id, m.id);
  assert.equal(after[1].source, 'renamed');
  assert.equal(after[1].sourceDescription, main);
  assert.equal(await h.read(renamed, after[1].id), 'main', 'the new entry repeats the newest copy');
  assert.deepEqual(await h.list(main), [], 'nothing stays under the old name');
  assert.deepEqual((await h.all(base)).map((f) => f.resource).sort(), [sub, renamed].sort());

  // the whole folder moved: every file under it follows, as a move rather than a rename
  const movedTo = '/archive/project';
  assert.deepEqual((await h.move(base, movedTo)).sort(), [`${movedTo}/intro.typ`, `${movedTo}/sections/one.typ`]);
  const intro = await h.list(`${movedTo}/intro.typ`);
  assert.equal(intro.at(-1).source, 'moved');
  assert.equal(intro.at(-1).sourceDescription, renamed);
  assert.equal(await h.read(`${movedTo}/sections/one.typ`, (await h.list(`${movedTo}/sections/one.typ`))[0].id), 'section');
  // "Keep local history" off: carried along, nothing added
  const off = await h.move(`${movedTo}/intro.typ`, `${movedTo}/intro2.typ`, false);
  assert.deepEqual(off, [`${movedTo}/intro2.typ`]);
  assert.equal((await h.list(`${movedTo}/intro2.typ`)).length, intro.length);
  // a case-only rename is the same folder on this disk: carried, nothing new
  assert.deepEqual(await h.move(`${movedTo}/intro2.typ`, `${movedTo}/INTRO2.typ`, false), [`${movedTo}/INTRO2.typ`]);
  // a file with no history is not moved
  assert.deepEqual(await h.move(`${movedTo}/nothing.typ`, `${movedTo}/still.typ`), []);
});

test('Local History rebuilds a lost listing from the copies, measures itself, and prunes by age and size', async (t) => {
  const home = join(await tempDir(t, 'typwriter-history-'), 'History');
  const h = new LocalHistory(home);
  const file = '/papers/p.typ';
  const t0 = Date.parse('2026-01-01T10:00:00Z');
  const a = await h.add(file, 'aaaa', undefined, undefined, t0);
  const b = await h.add(file, 'bbbb', undefined, undefined, t0 + 10 * MINUTE);
  // the listing is lost: the copies alone are listed, timed by when they were written; and with no
  // listing, no folder names a file, so all() has nothing to show
  const folder = join(home, (await readdir(home))[0]);
  await rm(join(folder, 'entries.json'));
  const rebuilt = await h.list(file);
  assert.deepEqual(rebuilt.map((e) => e.id), [a.id, b.id]);
  assert.equal(await h.read(file, b.id), 'bbbb');
  assert.deepEqual(await h.all('/papers'), []);
  // once a listing is written again it names the file again. A rebuilt entry is timed by when its
  // copy was written, moments ago: the new save is dated past the gathering window so it is a copy
  await h.add(file, 'cccc', undefined, undefined, Date.now() + 10 * MINUTE);
  assert.equal((await h.all('/papers'))[0].count, 3);
  assert.equal(await h.usage(), 12);

  // a fresh history with a cap: prune removes the oldest unnamed copy for the cap, a named copy
  // never, and each file's newest last of all. (Saves do not gather here, so each one is a copy.)
  const small = new LocalHistory(join(await tempDir(t, 'typwriter-history-'), 'History'), { keepAllMs: 10 * MINUTE, maxTotalBytes: 17, mergeWindowMs: 0 });
  const x = '/x.typ';
  const y = '/y.typ';
  const old = await small.add(x, '12345', undefined, undefined, t0);
  const named = await small.add(x, 'named!!', undefined, undefined, t0 + MINUTE);
  await small.rename(x, named.id, 'keep me');
  const newestX = await small.add(x, '67890', undefined, undefined, t0 + 2 * MINUTE);
  const newY = await small.add(y, 'abcde', undefined, undefined, t0 + 3 * MINUTE);
  assert.equal(await small.usage(), 22);
  await small.prune(t0 + 4 * MINUTE);
  assert.deepEqual((await small.list(x)).map((e) => e.id), [named.id, newestX.id]);
  assert.deepEqual((await small.list(y)).map((e) => e.id), [newY.id]);
  assert.equal(await small.usage(), 17);
  assert.equal(await small.read(x, old.id), null);
  assert.equal(await small.read(x, named.id), 'named!!');
  // a cap nothing can satisfy takes each file's newest too, but never a named copy
  const tighter = new LocalHistory(join(await tempDir(t, 'typwriter-history-'), 'History'), { keepAllMs: 10 * MINUTE, maxTotalBytes: 10, mergeWindowMs: 0 });
  const o2 = await tighter.add(x, '12345', undefined, undefined, t0);
  const n2 = await tighter.add(x, 'named!!', undefined, undefined, t0 + MINUTE);
  await tighter.rename(x, n2.id, 'keep me');
  await tighter.add(x, '67890', undefined, undefined, t0 + 2 * MINUTE);
  await tighter.prune(t0 + 4 * MINUTE);
  assert.deepEqual((await tighter.list(x)).map((e) => e.id), [n2.id]);
  assert.equal(await tighter.read(x, o2.id), null);

  // everything goes at once
  await h.removeAll();
  assert.equal(existsSync(home), false);
  assert.equal(await h.usage(), 0);
  assert.deepEqual(await h.list(file), []);
});

// ---- Response limits and failures ----------------------------------------------------------------------

test('academic fetches reject advertised and streamed oversize bodies and cancel the source', async (t) => {
  const dir = await tempDir(t, 'typwriter-limits-');
  const mb = 1024 * 1024;
  const ua = 'Typwriter/test';
  clearTemplateIndexCache();
  t.after(clearTemplateIndexCache);
  for (const [name, limit, request] of [
    ['BibTeX', mb, (fetch) => lookupDoi('10.1000/test', fetch, ua)],
    ['registry', 4 * mb, (fetch) => lookupPmid('123', fetch, ua)],
    ['probe', 64 * 1024, (fetch) => zoteroProbe({ fetch })],
    ['search', 16 * mb, (fetch) => zoteroSearch('', { fetch })],
    ['index', 16 * mb, (fetch) => fetchTemplateIndex(fetch, ua)],
    ['thumbnail', 2 * mb, (fetch) => fetchThumbnail(fetch, ua, 'abc', '1.2.3')],
    ['archive', 64 * mb, (fetch) => unpackUniverseTemplate(fetch, ua, 'abc', '1.2.3', dir)]
  ]) {
    for (const advertised of [limit + 1, 1]) {
      let reads = 0;
      let cancelled = false;
      const stream = new ReadableStream({
        pull(controller) {
          // Neither chunk alone exceeds the limit. Stop on the second, before EOF.
          if (++reads > 2) controller.close();
          else controller.enqueue(new Uint8Array(reads === 1 ? 1 : limit));
        },
        cancel() { cancelled = true; }
      }, { highWaterMark: 0 });
      const response = new Response(stream, { headers: { 'content-length': String(advertised), 'content-type': 'image/webp' } });
      const result = request(async () => response);
      if (name === 'archive') await assert.rejects(result, /failed to download package .*too large/i);
      else {
        const answer = await result;
        assert.equal(answer.ok, false, name);
        if (name !== 'thumbnail') assert.match(answer.error, /too large/i, name);
      }
      assert.equal(reads, advertised > limit ? 0 : 2, name);
      assert.equal(cancelled, true, name);
    }
  }
  assert.deepEqual(await readdir(dir), []);
});

test('citation lookups distinguish a timed out or broken stream from invalid JSON and an unavailable service', async () => {
  const broken = (error) => async () => new Response(new ReadableStream({ pull(c) { c.error(error); } }));
  const timeout = broken(new DOMException('deadline', 'TimeoutError'));
  const aborted = broken(new DOMException('aborted', 'AbortError'));
  const dropped = broken(new TypeError('connection reset'));
  const badJson = async () => new Response('{');
  const ua = 'Typwriter/test';
  const timedOut = { ok: false, reason: 'offline', error: 'Request timed out' };
  assert.deepEqual(await lookupDoi('10.1000/test', timeout, ua), timedOut);
  assert.deepEqual(await lookupPmid('123', aborted, ua), timedOut);
  assert.deepEqual(await lookupPmid('123', dropped, ua), { ok: false, reason: 'offline', error: 'connection reset' });
  assert.deepEqual(await lookupPmid('123', badJson, ua), { ok: false, reason: 'failed', error: 'not JSON' });
  assert.deepEqual(await searchWorks('test', (url) => url.includes('crossref') ? badJson() : timeout(), ua), timedOut);

  assert.deepEqual(await zoteroProbe({ fetch: timeout }), { ok: false, running: true, bbt: false, error: 'Zotero request timed out' });
  const connectTimeout = async () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); };
  assert.match((await zoteroProbe({ fetch: connectTimeout })).error, /timed out/i);
  assert.match((await zoteroProbe({ fetch: async () => { throw new TypeError('network down'); } })).error, /network error/i);
  assert.match((await zoteroSearch('', { fetch: dropped })).error, /network error.*connection reset/i);
  assert.match((await zoteroSearch('', { fetch: badJson })).error, /invalid JSON/i);
  assert.match((await zoteroExport(['key'], 'bib', { fetch: aborted })).error, /timed out/i);
  assert.match((await zoteroSearch('', { fetch: async () => new Response(null, { status: 503 }) })).error, /503/);
});

// ---- Zotero through Better BibTeX ----------------------------------------------------------------------

test('zoteroProbe tells Zotero up, Better BibTeX ready, and nothing listening apart', async (t) => {
  let mode = 'ready';
  const { origin } = await mockServer(t, {
    '/better-bibtex/cayw': () => (mode === 'ready' ? { body: 'ready' } : mode === 'zotero' ? { status: 404, body: 'no' } : { status: 500 })
  });
  const opts = { fetch, base: `${origin}/better-bibtex` };
  assert.deepEqual(await zoteroProbe(opts), { ok: true, running: true, bbt: true });
  mode = 'zotero';
  assert.deepEqual(await zoteroProbe(opts), { ok: true, running: true, bbt: false });
  mode = 'error';
  assert.deepEqual(await zoteroProbe(opts), { ok: false, running: true, bbt: false, error: 'Zotero answered 500' });
  assert.deepEqual(await zoteroProbe({ fetch, base: `${await closedOrigin()}/better-bibtex` }), { ok: true, running: false, bbt: false });
  assert.equal(ZOTERO_BASE, 'http://127.0.0.1:23119/better-bibtex');
});

test('zoteroSearch and zoteroExport speak Better BibTeX JSON-RPC, cutting the answer to what the picker shows', async (t) => {
  const library = [
    { citekey: 'knuth1984', title: 'The TeXbook', author: [{ family: 'Knuth', given: 'Donald E.' }], issued: { 'date-parts': [[1984]] } },
    { 'citation-key': 'smith2020', title: 'A paper', author: [{ literal: 'World Health Organization' }, { family: 'Doe' }], issued: { 'date-parts': [['2020', 3]] } },
    { title: 'no citekey, no use' },
    { citekey: 'bad', title: 42, author: 'not a list' },
    ...Array.from({ length: ZOTERO_MAX_ITEMS - 3 }, (_, i) => ({ citekey: `k${i}`, title: `t${i}` })),
    // This year throws on string conversion. The picker must stop before mapping row 101.
    { citekey: 'past-limit', issued: { 'date-parts': [[{ toString: null }]] } },
    ...Array.from({ length: 1398 }, (_, i) => ({ citekey: `unused${i}` }))
  ];
  let result = library;
  let fail = null;
  const { origin, hits } = await mockServer(t, {
    '/better-bibtex/json-rpc': (url, req, body) => {
      const rpc = JSON.parse(body);
      if (fail) return fail(rpc);
      if (rpc.method === 'item.search') return { body: { jsonrpc: '2.0', result } };
      if (rpc.method === 'item.export') return { body: { jsonrpc: '2.0', result: ['@article{knuth1984}', 'ignored'] } };
      return { status: 404, body: {} };
    }
  });
  const opts = { fetch, base: `${origin}/better-bibtex` };

  const found = await zoteroSearch('  tex  ', opts);
  assert.equal(found.ok, true);
  assert.equal(found.items.length, ZOTERO_MAX_ITEMS);
  assert.equal(found.items.at(-1).citekey, `k${ZOTERO_MAX_ITEMS - 4}`);
  assert.deepEqual(found.items[0], { citekey: 'knuth1984', title: 'The TeXbook', author: 'Knuth', year: '1984' });
  assert.deepEqual(found.items[1], { citekey: 'smith2020', title: 'A paper', author: 'World Health Organization, Doe', year: '2020' });
  assert.equal(found.items.some((i) => i.title === 'no citekey, no use'), false);
  assert.deepEqual(found.items[2], { citekey: 'bad', title: '', author: '', year: '' });
  // the query went as the first param, trimmed; an empty query is a real request
  assert.deepEqual(JSON.parse(hits.at(-1).body), { jsonrpc: '2.0', method: 'item.search', params: ['tex'] });
  assert.equal(hits.at(-1).headers['content-type'], 'application/json');
  assert.equal(hits.at(-1).method, 'POST');
  await zoteroSearch('', opts);
  assert.deepEqual(JSON.parse(hits.at(-1).body).params, ['']);
  // a result that is not a list is no items, not a crash
  result = { oops: true };
  assert.deepEqual(await zoteroSearch('x', opts), { ok: true, items: [] });
  result = library;
  // the server's own errors
  fail = () => ({ body: { jsonrpc: '2.0', error: { message: 'method not found' } } });
  assert.deepEqual(await zoteroSearch('x', opts), { ok: false, error: 'method not found' });
  fail = () => ({ body: { jsonrpc: '2.0', error: {} } });
  assert.deepEqual(await zoteroSearch('x', opts), { ok: false, error: 'search failed' });
  fail = () => ({ status: 500, body: 'broken' });
  assert.deepEqual(await zoteroSearch('x', opts), { ok: false, error: 'Zotero answered 500' });
  fail = null;
  const down = await zoteroSearch('x', { fetch, base: `${await closedOrigin()}/better-bibtex` });
  assert.equal(down.ok, false);
  assert.equal(typeof down.error, 'string');

  const exported = await zoteroExport(['knuth1984', 'smith2020'], 'Better BibTeX', opts);
  assert.deepEqual(exported, { ok: true, bib: '@article{knuth1984}' });
  assert.deepEqual(JSON.parse(hits.at(-1).body), { jsonrpc: '2.0', method: 'item.export', params: [['knuth1984', 'smith2020'], 'Better BibTeX'] });
  assert.deepEqual(await zoteroExport(['a', 7, '', null], 'Better BibLaTeX', opts), { ok: true, bib: '@article{knuth1984}' });
  assert.deepEqual(JSON.parse(hits.at(-1).body).params, [['a'], 'Better BibLaTeX']);
  const before = hits.length;
  assert.deepEqual(await zoteroExport([], 'Better BibTeX', opts), { ok: false, error: 'nothing to export' });
  assert.deepEqual(await zoteroExport(['a'], '', opts), { ok: false, error: 'nothing to export' });
  assert.deepEqual(await zoteroExport('a', 'x', opts), { ok: false, error: 'nothing to export' });
  assert.equal(hits.length, before, 'nothing to export asks nothing');
  fail = () => ({ body: { jsonrpc: '2.0', result: 42 } });
  assert.deepEqual(await zoteroExport(['a'], 'x', opts), { ok: false, error: 'unexpected export response' });
  fail = () => ({ body: { jsonrpc: '2.0', result: 'plain text, as current BBT answers' } });
  assert.deepEqual(await zoteroExport(['a'], 'x', opts), { ok: true, bib: 'plain text, as current BBT answers' });
  fail = () => ({ body: { jsonrpc: '2.0', error: { message: 'no such translator' } } });
  assert.deepEqual(await zoteroExport(['a'], 'x', opts), { ok: false, error: 'no such translator' });
  fail = () => ({ status: 403, body: '' });
  assert.deepEqual(await zoteroExport(['a'], 'x', opts), { ok: false, error: 'Zotero answered 403' });
});

// ---- citation lookups ----------------------------------------------------------------------------------

const endpointsAt = (origin) => ({
  doi: `${origin}/doi`,
  crossref: `${origin}/crossref`,
  datacite: `${origin}/datacite`,
  openLibrary: `${origin}/openlibrary`,
  pubmed: `${origin}/pubmed`
});

test('lookupDoi takes a DOI to its BibTeX through doi.org, and names why it could not', async (t) => {
  let answer = { body: '@article{knuth1984,\n  title = {The TeXbook}\n}' };
  const { origin, hits } = await mockServer(t, { '/doi/': () => answer });
  const eps = endpointsAt(origin);
  const ua = 'Typwriter/test';

  const got = await lookupDoi('10.1000/xyz.123', fetch, ua, eps);
  assert.deepEqual(got, { ok: true, bibtex: '@article{knuth1984,\n  title = {The TeXbook}\n}' });
  assert.equal(hits.at(-1).path, '/doi/10.1000/xyz.123');
  assert.equal(hits.at(-1).headers.accept, 'application/x-bibtex; charset=utf-8');
  assert.equal(hits.at(-1).headers['user-agent'], ua);
  // a DOI with a slash in its suffix: each piece escaped on its own
  assert.equal(doiUrl('10.1016/S 001', eps), `${origin}/doi/10.1016/S%20001`);
  answer = { status: 404, body: '' };
  assert.deepEqual(await lookupDoi('10.1000/nope', fetch, ua, eps), { ok: false, reason: 'not-found' });
  answer = { status: 406, body: '' };
  assert.deepEqual(await lookupDoi('10.1000/nope', fetch, ua, eps), { ok: false, reason: 'no-bibtex' });
  answer = { status: 415, body: '' };
  assert.deepEqual(await lookupDoi('10.1000/nope', fetch, ua, eps), { ok: false, reason: 'no-bibtex' });
  answer = { status: 500, body: 'oops' };
  assert.deepEqual(await lookupDoi('10.1000/nope', fetch, ua, eps), { ok: false, reason: 'failed', error: 'HTTP 500' });
  // a landing page with a 200 is not an entry
  answer = { body: '<html><body>Subscribe to read</body></html>', type: 'text/html' };
  assert.deepEqual(await lookupDoi('10.1000/nope', fetch, ua, eps), { ok: false, reason: 'no-bibtex' });
  // not a DOI at all: nothing is asked
  const before = hits.length;
  for (const bad of ['', '10.12/x', '10.1234/', 'not-a-doi', '10.1234/a b', 'HTTP://10.1/x', null, 42]) {
    assert.deepEqual(await lookupDoi(bad, fetch, ua, eps), { ok: false, reason: 'not-found' }, String(bad));
  }
  assert.equal(hits.length, before);
  const offline = await lookupDoi('10.1000/xyz', fetch, ua, { ...eps, doi: await closedOrigin() });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'offline');
  assert.equal(typeof offline.error, 'string');
  assert.deepEqual(LOOKUP_ENDPOINTS, { doi: 'https://doi.org', crossref: 'https://api.crossref.org', datacite: 'https://api.datacite.org', openLibrary: 'https://openlibrary.org', pubmed: 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils' });
});

test('searchWorks asks Crossref and DataCite together, keeps what a person would cite, and lists nothing twice', async (t) => {
  const crossref = {
    message: {
      items: [
        { DOI: '10.1/a', title: ['A <i>Study</i> of TeX &amp; Friends'], author: [{ family: 'Knuth', given: 'D' }], 'container-title': ['TUGboat'], issued: { 'date-parts': [[1984, 3]] }, type: 'journal-article', 'is-referenced-by-count': 120 },
        { DOI: '10.1/b', title: ['Just a journal'], type: 'journal', 'is-referenced-by-count': 5 },
        { DOI: '10.1/c', title: ['By an organization'], author: [{ name: 'World Health Organization' }], publisher: 'WHO Press', issued: { 'date-parts': [[2020]] }, type: 'report', 'is-referenced-by-count': 0 },
        { DOI: '10.2/d', title: [], type: 'journal-article' }
      ]
    }
  };
  const datacite = {
    data: [
      { attributes: { doi: '10.48550/arxiv.2401.00001', titles: [{ title: 'Attention <sub>is</sub> All You Need' }], creators: [{ familyName: 'Vaswani', givenName: 'A' }, { name: 'Google Brain' }], publicationYear: 2017 } },
      { attributes: { doi: '10.1/A', titles: [{ title: 'A Study of TeX & Friends' }], creators: [], publicationYear: 1984 } },
      { attributes: { doi: '10.3/no-title', titles: [] } }
    ]
  };
  let fail = null;
  const { origin, hits } = await mockServer(t, {
    '/crossref/works': () => ((fail === 'crossref' || fail === 'all') ? { status: 503, body: '' } : { body: crossref }),
    '/datacite/dois': () => ((fail === 'datacite' || fail === 'all') ? { status: 429, body: '' } : { body: datacite })
  });
  const eps = endpointsAt(origin);
  const ua = 'Typwriter/test';

  const r = await searchWorks('  attention is all you need TeX  ', fetch, ua, eps);
  assert.equal(r.ok, true);
  assert.deepEqual(r.hits, [
    { doi: '10.1/a', title: 'A Study of TeX & Friends', authors: ['Knuth'], venue: 'TUGboat', year: '1984', cites: 120 },
    { doi: '10.1/c', title: 'By an organization', authors: ['World Health Organization'], venue: 'WHO Press', year: '2020', cites: 0 },
    // the same DOI in another case, from DataCite, is the same paper: not listed twice
    { doi: '10.48550/arXiv.2401.00001', title: 'Attention is All You Need', authors: ['Vaswani', 'Google Brain'], venue: 'arXiv', year: '2017', cites: 0 }
  ]);
  // three asks: Crossref by the whole query, DataCite by the phrase and by every word
  const asks = hits.map((h) => [h.path, h.query]);
  assert.equal(asks.length, 3);
  assert.equal(asks[0][0], '/crossref/works');
  assert.equal(asks[0][1]['query.bibliographic'], 'attention is all you need TeX');
  assert.equal(asks[0][1].rows, '20');
  assert.equal(asks[1][0], '/datacite/dois');
  assert.equal(asks[1][1].query, 'titles.title:"attention is all you need tex"');
  assert.equal(asks[1][1]['page[size]'], '25');
  assert.equal(asks[1][1]['client-id'], 'arxiv.content');
  assert.equal(asks[2][1].query, '(titles.title:attention OR creators.familyName:attention) AND (titles.title:is OR creators.familyName:is) AND (titles.title:all OR creators.familyName:all) AND (titles.title:you OR creators.familyName:you) AND (titles.title:need OR creators.familyName:need) AND (titles.title:tex OR creators.familyName:tex)');
  // a query of one-letter words and punctuation asks nothing
  hits.length = 0;
  assert.deepEqual(await searchWorks('  a-!  ', fetch, ua, eps), { ok: true, hits: [] });
  assert.deepEqual(await searchWorks('', fetch, ua, eps), { ok: true, hits: [] });
  assert.equal(hits.length, 0);
  // one source down: the other's answers still come
  fail = 'datacite';
  const partial = await searchWorks('attention', fetch, ua, eps);
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.hits.map((h) => h.doi), ['10.1/a', '10.1/c']);
  fail = 'crossref';
  const other = await searchWorks('attention', fetch, ua, eps);
  assert.equal(other.ok, true);
  assert.deepEqual(other.hits.map((h) => h.doi), ['10.48550/arXiv.2401.00001', '10.1/A']);
  // every source failing is a failure; one of them unreachable makes it offline
  fail = 'all';
  assert.deepEqual(await searchWorks('attention', fetch, ua, eps), { ok: false, reason: 'failed', error: 'HTTP 503' });
  fail = null;
  const dead = await closedOrigin();
  const offline = await searchWorks('attention', fetch, ua, { ...eps, crossref: dead, datacite: dead });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'offline');
});

test('lookupIsbn builds a book from Open Library, lookupPmid a DOI or an article from PubMed', async (t) => {
  let edition = { body: { title: 'The TeXbook', subtitle: 'Computers & Typesetting', publishers: ['Addison-Wesley'], publish_date: '1984' } };
  let work = { body: { docs: [{ author_name: ['Donald E. Knuth'] }] } };
  let summary = {
    body: {
      result: {
        12345: {
          title: 'Attention is all you need.',
          fulljournalname: 'Advances in Neural Information Processing Systems',
          source: 'NeurIPS',
          volume: '30',
          issue: '',
          pages: '5998-6008',
          pubdate: '2017 Dec',
          authors: [
            { name: 'Vaswani A', authtype: 'Author' },
            { name: 'World Health Organization', authtype: 'CollectiveName' }
          ],
          articleids: [
            { idtype: 'pubmed', value: '12345' },
            { idtype: 'doi', value: '10.5555/3295222' }
          ]
        }
      }
    }
  };
  const { origin, hits } = await mockServer(t, {
    '/openlibrary/isbn/': () => edition,
    '/openlibrary/search.json': () => work,
    '/pubmed/esummary.fcgi': () => summary
  });
  const eps = endpointsAt(origin);
  const ua = 'Typwriter/test';

  const book = await lookupIsbn('0201134489', fetch, ua, eps);
  assert.deepEqual(book, { ok: true, bibtex: '@book{isbn,\n  title = {The TeXbook: Computers & Typesetting},\n  author = {Donald E. Knuth},\n  publisher = {Addison-Wesley},\n  year = {1984},\n  isbn = {0201134489},\n}' });
  assert.equal(hits.at(-2).path, '/openlibrary/isbn/0201134489.json');
  assert.equal(hits.at(-1).path, '/openlibrary/search.json');
  assert.equal(hits.at(-1).query.isbn, '0201134489');
  // with no author record the book has no author line
  work = { status: 404, body: '' };
  assert.deepEqual(await lookupIsbn('9780262033848', fetch, ua, eps), { ok: true, bibtex: '@book{isbn,\n  title = {The TeXbook: Computers & Typesetting},\n  publisher = {Addison-Wesley},\n  year = {1984},\n  isbn = {9780262033848},\n}' });
  // nothing at that ISBN
  edition = { status: 404, body: '' };
  assert.deepEqual(await lookupIsbn('0000000000', fetch, ua, eps), { ok: false, reason: 'not-found' });
  edition = { status: 500, body: '' };
  assert.deepEqual(await lookupIsbn('0000000000', fetch, ua, eps), { ok: false, reason: 'failed', error: 'HTTP 500' });
  edition = { body: { publishers: ['x'] } };
  assert.deepEqual(await lookupIsbn('0000000000', fetch, ua, eps), { ok: false, reason: 'not-found' });
  // not an ISBN: nothing is asked
  const before = hits.length;
  for (const bad of ['', '123', '12345678901234', 'abcdefghij', '978-0-262-03384-8', null]) assert.deepEqual(await lookupIsbn(bad, fetch, ua, eps), { ok: false, reason: 'not-found' }, String(bad));
  assert.equal(hits.length, before);
  const offline = await lookupIsbn('0000000000', fetch, ua, { ...eps, openLibrary: await closedOrigin() });
  assert.equal(offline.reason, 'offline');

  // a PubMed record with a DOI: the DOI is the citation
  assert.deepEqual(await lookupPmid('12345', fetch, ua, eps), { ok: true, doi: '10.5555/3295222' });
  assert.equal(hits.at(-1).path, '/pubmed/esummary.fcgi');
  assert.equal(hits.at(-1).query.id, '12345');
  assert.equal(hits.at(-1).query.retmode, 'json');
  // without one: an article built from the record
  delete summary.body.result[12345].articleids[1];
  const article = await lookupPmid('12345', fetch, ua, eps);
  assert.equal(article.ok, true);
  assert.equal(
    article.bibtex,
    [
      '@article{pmid12345,',
      '  title = {Attention is all you need},',
      '  author = {Vaswani, A. and {World Health Organization}},',
      '  journal = {Advances in Neural Information Processing Systems},',
      '  volume = {30},',
      '  pages = {5998--6008},',
      '  year = {2017},',
      '  eprint = {12345},',
      '  eprinttype = {pubmed},',
      '}'
    ].join('\n')
  );
  // a record with no DOI that is not a DOI's shape is not taken for one
  summary.body.result[12345].articleids.push({ idtype: 'doi', value: 'not a doi' });
  assert.equal((await lookupPmid('12345', fetch, ua, eps)).bibtex.startsWith('@article{pmid12345,'), true);
  // an unknown or erroneous record, a record with no title, and not an ID
  summary = { body: { result: { 9: { error: 'Cannot get document summary' } } } };
  assert.deepEqual(await lookupPmid('9', fetch, ua, eps), { ok: false, reason: 'not-found' });
  summary = { body: { result: { 9: { title: '' } } } };
  assert.deepEqual(await lookupPmid('9', fetch, ua, eps), { ok: false, reason: 'not-found' });
  summary = { status: 404, body: '' };
  assert.deepEqual(await lookupPmid('9', fetch, ua, eps), { ok: false, reason: 'not-found' });
  summary = { status: 503, body: '' };
  assert.deepEqual(await lookupPmid('9', fetch, ua, eps), { ok: false, reason: 'failed', error: 'HTTP 503' });
  const count = hits.length;
  for (const bad of ['', 'abc', '1234567890', '12 3', '-5', null, 7]) assert.deepEqual(await lookupPmid(bad, fetch, ua, eps), { ok: false, reason: 'not-found' }, String(bad));
  assert.equal(hits.length, count);
  const gone = await lookupPmid('12345', fetch, ua, { ...eps, pubmed: await closedOrigin() });
  assert.equal(gone.reason, 'offline');

  // the pure helpers
  assert.equal(medlineName('Vaswani A'), 'Vaswani, A.');
  assert.equal(medlineName('Smith JA'), 'Smith, J. A.');
  assert.equal(medlineName('SMITH J'), 'Smith, J.');
  assert.equal(medlineName('de la Cruz MD'), 'de la Cruz, M. D.');
  assert.equal(medlineName('Vaswani'), 'Vaswani');
  assert.equal(fullRange('5998-6008'), '5998--6008');
  assert.equal(fullRange('737-8'), '737--738');
  assert.equal(fullRange('123-5'), '123--125');
  assert.equal(fullRange('e10042'), 'e10042');
  assert.equal(fullRange(''), '');
  assert.equal(plain('A <i>Study</i>  of   TeX &amp; Friends &#39;x&#39; &lt;y&gt;'), "A Study of TeX & Friends 'x' <y>");
  assert.equal(plain('<math><mi>x</mi></math>'), 'x');
});

// ---- templates -----------------------------------------------------------------------------------------

test('template names, ids and paths are checked before anything is read or written through them', () => {
  assert.equal(templateSlug('My Paper!'), 'my-paper');
  assert.equal(templateSlug('  Résumé  '), 'resume');
  assert.equal(templateSlug('论文'), 'template');
  assert.equal(templateSlug('con'), 'template-con');
  assert.equal(templateSlug('a'.repeat(100)).length, 48);
  assert.equal(templateSlug('---'), 'template');
  assert.equal(uniqueTemplateId('my paper', []), 'my-paper');
  assert.equal(uniqueTemplateId('my paper', ['my-paper']), 'my-paper-2');
  assert.equal(uniqueTemplateId('my paper', ['My-Paper', 'my-paper-2']), 'my-paper-3');
  for (const ok of ['a', 'my-paper', 'my-paper-2', 'template-con', 'x'.repeat(60)]) assert.equal(isTemplateId(ok), true, ok);
  for (const bad of ['', '-a', 'My_Paper', 'a/b', 'a\\b', '..', '.hidden', 'a b', 'x'.repeat(61), null, 7]) assert.equal(isTemplateId(bad), false, String(bad));
  for (const ok of ['main.typ', 'sections/one.typ', 'refs.bib', 'deep/nest/ed/file.pdf', 'a\\b.typ']) assert.equal(isInsidePath(ok), true, ok);
  for (const bad of ['', '..', '../x', 'a/../../b', '/abs', 'C:\\x', 'a\0b', null, 3]) assert.equal(isInsidePath(bad), false, String(bad));
});

test('a saved template is built whole before it is listed, applied without overwriting, replaced and deleted', async (t) => {
  const base = await tempDir(t, 'typwriter-templates-');
  const dir = join(base, 'templates');
  const project = join(base, 'project');
  await write(project, 'main.typ', '= Thesis\n');
  await write(project, join('sections', 'one.typ'), '== One\n');
  await write(project, 'refs.bib', '@book{k}\n');
  await write(project, 'scratch.log', 'noise\n');

  // nothing saved yet: an empty list, and nothing made for it
  assert.deepEqual(await listUserTemplates(dir), []);
  assert.equal(existsSync(dir), false);

  const saved = await saveUserTemplate(dir, { root: project, files: ['main.typ', 'sections/one.typ', 'refs.bib'], name: '  Thesis ', description: ' A starter ', lang: 'typst', mainFile: 'main.typ' });
  assert.deepEqual(saved, { id: 'thesis', name: 'Thesis', description: 'A starter', lang: 'typst', mainFile: 'main.typ', createdAt: saved.createdAt });
  assert.equal(await readFile(join(dir, 'thesis', 'template.json'), 'utf8'), `{\n\t"name": "Thesis",\n\t"description": "A starter",\n\t"lang": "typst",\n\t"mainFile": "main.typ",\n\t"createdAt": ${saved.createdAt}\n}\n`);
  assert.equal(await readFile(join(dir, 'thesis', 'files', 'sections', 'one.typ'), 'utf8'), '== One\n');
  assert.equal(existsSync(join(dir, 'thesis', 'files', 'scratch.log')), false);
  assert.equal(existsSync(join(dir, 'thesis', 'files', 'refs.bib')), true);
  // a second of another name is listed by name (a name differing only in case would sort by locale)
  const two = await saveUserTemplate(dir, { root: project, files: ['main.typ'], name: 'Zeta', lang: 'typst', mainFile: 'main.typ' });
  assert.equal(two.id, 'zeta');
  assert.deepEqual((await listUserTemplates(dir)).map((x) => [x.id, x.name]), [
    ['thesis', 'Thesis'],
    ['zeta', 'Zeta']
  ]);

  // apply: copied into a folder of the user's, keeping what is already there
  const target = join(base, 'target');
  await write(target, 'refs.bib', '@book{mine}\n');
  const main = await applyUserTemplate(dir, 'thesis', target);
  assert.equal(main, join(target, 'main.typ'));
  assert.equal(await readFile(main, 'utf8'), '= Thesis\n');
  assert.equal(await readFile(join(target, 'refs.bib'), 'utf8'), '@book{mine}\n');
  assert.equal(await readFile(join(target, 'sections', 'one.typ'), 'utf8'), '== One\n');
  // update, replace, delete
  const updated = await updateUserTemplate(dir, 'thesis', '  ', 'Changed');
  assert.equal(updated.name, 'Thesis');
  assert.equal(updated.description, 'Changed');
  assert.equal((await listUserTemplates(dir))[0].description, 'Changed');
  const replaced = await saveUserTemplate(dir, { root: project, files: ['refs.bib'], name: 'Thesis', description: 'Only the bib', lang: 'latex', mainFile: 'refs.bib', replaceId: 'thesis' });
  assert.equal(replaced.id, 'thesis');
  assert.equal(replaced.lang, 'latex');
  assert.equal(existsSync(join(dir, 'thesis', 'files', 'main.typ')), false, 'the old files are gone with the old folder');
  assert.equal(await readFile(join(dir, 'thesis', 'files', 'refs.bib'), 'utf8'), '@book{k}\n');
  assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith('.saving')), [], 'no work folder is left behind');
  await deleteUserTemplate(dir, 'zeta');
  assert.deepEqual((await listUserTemplates(dir)).map((x) => x.id), ['thesis']);
  assert.equal(existsSync(join(dir, 'zeta')), false);

  // a template saved as its Git remote has no files, and no token in the address
  const remote = await saveUserTemplate(dir, { root: project, name: 'From GitHub', lang: 'typst', mainFile: 'paper.typ', remote: 'https://ghp_secret@github.com/a/b.git' });
  assert.equal(remote.remote, 'https://github.com/a/b.git');
  assert.equal(existsSync(join(dir, 'from-github', 'files')), false);
  assert.equal((await listUserTemplates(dir)).find((x) => x.id === 'from-github').remote, 'https://github.com/a/b.git');
  await assert.rejects(applyUserTemplate(dir, 'from-github', target), /cloned from its Git address/);

  // what cannot be saved is said before anything is made
  const nope = async (req, said) => {
    await assert.rejects(saveUserTemplate(dir, req), said);
    assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith('.saving')), []);
  };
  await nope(null, /needs a name/);
  await nope({ root: project, files: ['main.typ'], name: ' ', lang: 'typst', mainFile: 'main.typ' }, /needs a name/);
  await nope({ root: project, files: ['main.typ'], name: 'x', lang: 'word', mainFile: 'main.typ' }, /Unknown template format/);
  await nope({ root: project, files: ['main.typ'], name: 'x', lang: 'typst', mainFile: 'main.typ', replaceId: '../x' }, /Unknown template/);
  await nope({ root: project, files: ['main.typ'], name: 'x', lang: 'typst', mainFile: 'other.typ' }, /not among the files/);
  await nope({ root: project, files: ['../secret'], name: 'x', lang: 'typst', mainFile: 'main.typ' }, /outside the folder/);
  await nope({ root: project, files: ['main.typ'], name: 'x', lang: 'typst', mainFile: '/abs/main.typ' }, /not among the files/);
  await nope({ root: project, files: 'main.typ', name: 'x', lang: 'typst', mainFile: 'main.typ' }, /outside the folder/);
  await nope({ root: project, name: 'x', lang: 'typst', mainFile: 'main.typ', remote: '--upload-pack=x' }, /cannot be used/);
  await nope({ root: project, name: 'x', lang: 'typst', mainFile: 'main.typ', remote: 'ext::sh -c x' }, /cannot be used/);
  await nope({ root: project, name: 'x', lang: 'typst', mainFile: '../x', remote: 'https://github.com/a/b.git' }, /outside the folder/);
  await nope({ files: ['main.typ'], name: 'x', lang: 'typst', mainFile: 'main.typ' }, /Missing folder/);
  // a file that cannot be read leaves no half template behind
  await assert.rejects(saveUserTemplate(dir, { root: project, files: ['not-there.typ'], name: 'x', lang: 'typst', mainFile: 'not-there.typ' }), /ENOENT/);
  assert.deepEqual((await listUserTemplates(dir)).map((x) => x.id), ['from-github', 'thesis']);
  assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith('.saving')), []);
  // update and delete check the id they are given
  await assert.rejects(updateUserTemplate(dir, '../x', 'a', 'b'), /Unknown template/);
  await assert.rejects(updateUserTemplate(dir, 'nope', 'a', 'b'), /no longer exists/);
  await assert.rejects(deleteUserTemplate(dir, '../x'), /Unknown template/);
  await assert.rejects(applyUserTemplate(dir, '../x', target), /Unknown template/);
  await assert.rejects(applyUserTemplate(dir, 'nope', target), /no longer exists/);
  // a folder that is not a template is skipped by the list
  await write(dir, join('junk', 'template.json'), 'not json');
  await mkdir(join(dir, 'no-manifest'));
  assert.deepEqual((await listUserTemplates(dir)).map((x) => x.id), ['from-github', 'thesis']);
});

test('surveyProject lists the files a template would copy, minus noise folders and links, and past a limit', async (t) => {
  const base = await tempDir(t, 'typwriter-survey-');
  const project = join(base, 'project');
  await write(project, 'main.typ', '= x\n');
  await write(project, join('figures', 'a.png'), '\u0001\u0002\u0003');
  await write(project, join('.git', 'HEAD'), 'ref\n');
  await write(project, join('.texpile', 'state.json'), '{}');
  await write(project, join('node_modules', 'pkg', 'index.js'), '');
  await write(project, join('build', 'out.pdf'), 'pdf');
  await write(project, join('output', 'o.pdf'), 'pdf');
  await write(project, join('_draft', 'draft.pdf'), 'pdf');
  await write(project, join('refs', 'keep.bib'), '@book{k}\n');

  const survey = await surveyProject(project, 2000);
  assert.equal(survey.truncated, false);
  assert.equal(survey.limit, 2000);
  assert.deepEqual(
    survey.files.map((f) => [f.path, f.size]).sort(),
    [
      ['figures/a.png', 3],
      ['main.typ', 4],
      ['refs/keep.bib', 9]
    ]
  );
  // a symbolic link to a folder is not followed, and a link to elsewhere is not a file of the project
  const elsewhere = join(base, 'elsewhere');
  await write(elsewhere, 'secret.typ', 'top secret\n');
  await symlink(elsewhere, join(project, 'linked'));
  await symlink(join(elsewhere, 'secret.typ'), join(project, 'linked.typ'));
  assert.deepEqual((await surveyProject(project, 2000)).files.map((f) => f.path).sort(), ['figures/a.png', 'main.typ', 'refs/keep.bib']);
  // past the limit the walk stops and says so
  const small = await surveyProject(project, 2);
  assert.equal(small.files.length, 2);
  assert.equal(small.truncated, true);
  assert.equal(small.limit, 2);
  // a folder that cannot be read is empty, not a failure
  assert.deepEqual(await surveyProject(join(base, 'nope')), { files: [], truncated: false, limit: 2000 });
});

test('staging: a Universe template is unpacked into a folder of ours, and only such a folder is adopted or discarded', async (t) => {
  const base = await tempDir(t, 'typwriter-staging-');
  const dir = join(base, 'templates');
  const staged = await createStagedDir(dir);
  assert.equal(staged.startsWith(join(dir, '.staging')), true);
  assert.deepEqual(await readdir(staged), []);
  assert.equal(ownStagedDir(dir, staged), staged);
  assert.equal(ownStagedDir(dir, join(dir, '.staging', 'abc')), join(dir, '.staging', 'abc'));
  for (const bad of [null, 7, '', join(base, 'elsewhere'), join(dir, '.staging'), join(dir, '.staging', '..', 'thesis'), join(dir, '.staging', 'a', 'b'), base, '/']) {
    assert.throws(() => ownStagedDir(dir, bad), /Unknown staging folder/, String(bad));
  }

  await write(staged, 'main.typ', '= From Universe\n');
  await write(staged, join('lib', 'x.typ'), 'x\n');
  await write(staged, join('.git', 'HEAD'), 'ref\n');
  const project = join(base, 'project');
  await write(project, 'main.typ', '= Mine, kept\n');
  await adoptStagedDir(dir, staged, project);
  assert.equal(await readFile(join(project, 'main.typ'), 'utf8'), '= Mine, kept\n');
  assert.equal(await readFile(join(project, 'lib', 'x.typ'), 'utf8'), 'x\n');
  assert.equal(existsSync(join(project, '.git')), false);
  assert.equal(existsSync(staged), false);
  // adopting or discarding a folder that is not ours touches nothing
  await assert.rejects(adoptStagedDir(dir, join(base, 'elsewhere'), project), /Unknown staging folder/);
  await assert.rejects(discardStagedDir(dir, base), /Unknown staging folder/);
  assert.equal(existsSync(base), true);
  const second = await createStagedDir(dir);
  await write(second, 'x.typ', 'x\n');
  await discardStagedDir(dir, second);
  assert.equal(existsSync(second), false);
});

test('the Typst Universe index is cut to templates the installed Typst can build, fetched once a sitting', async (t) => {
  clearTemplateIndexCache();
  const index = [
    { name: 'modern-cv', version: '1.1.0', description: 'A CV', authors: ['Ada Lovelace <ada@x.io>'], keywords: ['cv'], categories: ['cv'], compiler: '0.13.0', template: { path: 'src', entrypoint: 'main.typ', thumbnail: 'thumbnail.png' } },
    { name: 'modern-cv', version: '1.0.0', compiler: '0.11.0', template: { path: 'src', entrypoint: 'main.typ' } },
    { name: 'thesis', version: '0.2.0', description: 'Needs a new Typst', compiler: '0.16.0', template: { path: '.', entrypoint: 'main.typ' } },
    { name: 'not-a-template', version: '1.0.0', compiler: '0.13.0' },
    { name: 'Bad_Name', version: '1.0.0', template: { path: '.', entrypoint: 'main.typ' } },
    { name: 'bad-version', version: '1.0', template: { path: '.', entrypoint: 'main.typ' } },
    { name: 'no-entrypoint', version: '1.0.0', template: { path: '.' } },
    { name: 'pre0', version: '0.1.0', compiler: '0.12.0', template: { path: '.', entrypoint: 'main.typ' } },
    'garbage',
    null
  ];
  // the pure cut: one entry per package at its newest version, by name, the malformed skipped
  assert.deepEqual(templatesFromIndex(index).map((x) => [x.name, x.version]), [
    ['modern-cv', '1.1.0'],
    ['pre0', '0.1.0'],
    ['thesis', '0.2.0']
  ]);
  assert.deepEqual(templatesFromIndex(index)[0], { name: 'modern-cv', version: '1.1.0', description: 'A CV', authors: ['Ada Lovelace'], keywords: ['cv'], categories: ['cv'], thumbnail: true });
  assert.equal(templatesFromIndex(index)[1].thumbnail, false);
  // with a Typst to build with, a version that needs a newer one is passed over; one that needs
  // exactly this Typst builds
  assert.deepEqual(templatesFromIndex(index, '0.15.1').map((x) => [x.name, x.version]), [
    ['modern-cv', '1.1.0'],
    ['pre0', '0.1.0']
  ]);
  assert.deepEqual(templatesFromIndex(index, '0.13.0').map((x) => x.name), ['modern-cv', 'pre0']);
  // and when the newest version is too new, the package is still had at the newest one that builds
  assert.deepEqual(templatesFromIndex(index, '0.12.9').map((x) => [x.name, x.version]), [
    ['modern-cv', '1.0.0'],
    ['pre0', '0.1.0']
  ]);
  assert.deepEqual(templatesFromIndex(index, '0.10.0').map((x) => x.name), []);
  // a Typst version that is not one shows everything rather than nothing
  assert.deepEqual(templatesFromIndex(index, 'unknown').map((x) => x.name), ['modern-cv', 'pre0', 'thesis']);
  assert.deepEqual(templatesFromIndex(null), []);
  assert.deepEqual(templatesFromIndex({}), []);

  // fetched when the gallery asks, then kept for the sitting
  let served = 0;
  const { origin, hits } = await mockServer(t, {
    '/preview/index.json': () => {
      served += 1;
      return { body: index };
    }
  });
  const eps = { index: `${origin}/preview/index.json`, thumbnails: `${origin}/preview/thumbnails`, packages: `${origin}/preview/packages` };
  const [got, unfiltered] = await Promise.all([
    fetchTemplateIndex(fetch, 'Typwriter/test', '0.15.1', eps),
    fetchTemplateIndex(fetch, 'Typwriter/test', null, eps)
  ]);
  assert.deepEqual(unfiltered.templates.map((x) => x.name), ['modern-cv', 'pre0', 'thesis']);
  assert.equal(got.ok, true);
  assert.deepEqual(got.templates.map((x) => x.name), ['modern-cv', 'pre0']);
  assert.equal(served, 1);
  assert.equal(hits[0].headers['user-agent'], 'Typwriter/test');
  // the same Typst again: not downloaded; another Typst: filtered from the copy, still not downloaded
  assert.deepEqual((await fetchTemplateIndex(fetch, 'Typwriter/test', '0.15.1', eps)).templates.map((x) => x.name), ['modern-cv', 'pre0']);
  assert.deepEqual((await fetchTemplateIndex(fetch, 'Typwriter/test', null, eps)).templates.map((x) => x.name), ['modern-cv', 'pre0', 'thesis']);
  assert.equal(served, 1);
  clearTemplateIndexCache();
  await fetchTemplateIndex(fetch, 'Typwriter/test', null, eps);
  assert.equal(served, 2);

  // the list cannot be had: said why, and nothing kept of it
  clearTemplateIndexCache();
  const broken = await mockServer(t, { '/index.json': () => ({ status: 503, body: '' }) });
  assert.deepEqual(await fetchTemplateIndex(fetch, 'Typwriter/test', null, { index: `${broken.origin}/index.json` }), { ok: false, reason: 'failed', error: 'HTTP 503' });
  const junk = await mockServer(t, { '/index.json': () => ({ body: 'not json' }) });
  const notJson = await fetchTemplateIndex(fetch, 'Typwriter/test', null, { index: `${junk.origin}/index.json` });
  assert.equal(notJson.ok, false);
  assert.equal(notJson.reason, 'failed');
  const empty = await mockServer(t, { '/index.json': () => ({ body: [{ name: 'pkg', version: '1.0.0' }] }) });
  assert.deepEqual(await fetchTemplateIndex(fetch, 'Typwriter/test', null, { index: `${empty.origin}/index.json` }), { ok: false, reason: 'failed', error: 'The index lists no templates.' });
  assert.deepEqual(await fetchTemplateIndex(fetch, 'Typwriter/test', null, { index: `${empty.origin}/index.json` }), { ok: false, reason: 'failed', error: 'The index lists no templates.' }, 'a list with nothing in it is not cached either');
  const offline = await fetchTemplateIndex(fetch, 'Typwriter/test', null, { index: `${await closedOrigin()}/index.json` });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'offline');
  // nothing was kept of any of them: the next good list is fetched
  assert.equal((await fetchTemplateIndex(fetch, 'Typwriter/test', null, eps)).ok, true);
  assert.equal(served, 3);

  // thumbnails, as bytes; the addresses are built strictly from the name and version
  const thumbs = await mockServer(t, { '/preview/thumbnails/': () => ({ body: Buffer.from([1, 2, 3, 4]), type: 'image/webp' }) });
  const withThumbs = { ...eps, thumbnails: `${thumbs.origin}/preview/thumbnails` };
  assert.deepEqual(await fetchThumbnail(fetch, 'Typwriter/test', 'modern-cv', '1.1.0', withThumbs), { ok: true, bytes: { base64: 'AQIDBA==' }, type: 'image/webp' });
  assert.equal(thumbs.hits.at(-1).path, '/preview/thumbnails/modern-cv-1.1.0-small.webp');
  assert.deepEqual(await fetchThumbnail(fetch, 'Typwriter/test', 'modern-cv', '1.0', withThumbs), { ok: false });
  assert.deepEqual(await fetchThumbnail(fetch, 'Typwriter/test', '../x', '1.0.0', withThumbs), { ok: false });
  assert.deepEqual(await fetchThumbnail(fetch, 'Typwriter/test', null, null, withThumbs), { ok: false });
  assert.equal(thumbs.hits.length, 1, 'a bad name or version asks nothing');
  const notImage = await mockServer(t, { '/preview/thumbnails/': () => ({ body: 'nope', type: 'text/html' }) });
  assert.deepEqual(await fetchThumbnail(fetch, 'Typwriter/test', 'modern-cv', '1.1.0', { ...eps, thumbnails: `${notImage.origin}/preview/thumbnails` }), { ok: false });
  assert.deepEqual(await fetchThumbnail(fetch, 'Typwriter/test', 'modern-cv', '1.1.0', { ...eps, thumbnails: await closedOrigin() }), { ok: false });
  assert.equal(packageUrl('modern-cv', '1.1.0', eps), `${origin}/preview/packages/modern-cv-1.1.0.tar.gz`);
  assert.equal(packageUrl('../x', '1.0.0', eps), null);
  assert.equal(packageUrl('x', '1.0', eps), null);
  assert.equal(packageUrl('x', '1.0.0/../../y', eps), null);
  assert.equal(packageUrl(7, '1.0.0', eps), null);
  assert.deepEqual(UNIVERSE_ENDPOINTS, { index: 'https://packages.typst.org/preview/index.json', thumbnails: 'https://packages.typst.org/preview/thumbnails', packages: 'https://packages.typst.org/preview' });
  clearTemplateIndexCache();
});

/** a package tarball as packages.typst.org serves it, built with the system tar */
function pack(dir, archive) {
  execFileSync('tar', ['-czf', archive, '-C', dir, '.'], { stdio: 'ignore' });
}

test('unpacking a Universe package copies the folder its manifest names, and nothing else', async (t) => {
  assert.deepEqual(templateManifest('[package]\nname = "x"\n\n[template]\npath = "src"\nentrypoint = "main.typ"\n\n[tool]\nx = 1\n'), { path: 'src', entrypoint: 'main.typ' });
  assert.deepEqual(templateManifest("[template]\npath = '.'\nentrypoint = 'lib/paper.typ'\n"), { path: '.', entrypoint: 'lib/paper.typ' });
  assert.equal(templateManifest('[package]\nname = "x"\n'), null);
  assert.equal(templateManifest('[template]\npath = "src"\n'), null);
  assert.equal(templateManifest(''), null);

  const base = await tempDir(t, 'typwriter-universe-');
  const pkg = join(base, 'pkg');
  await write(pkg, 'typst.toml', '[package]\nname = "thesis"\nversion = "1.0.0"\n\n[template]\npath = "src"\nentrypoint = "main.typ"\ndescription = "A thesis"\n');
  await write(pkg, join('src', 'main.typ'), '= Thesis\n');
  await write(pkg, join('src', 'chapters', 'one.typ'), '== One\n');
  await write(pkg, 'README.md', 'not part of the template\n');
  const files = {};
  files['thesis-1.0.0.tar.gz'] = await packBytes(pkg, base, 'thesis');
  // a package whose manifest climbs out of the archive
  const evil = join(base, 'evil');
  await write(evil, 'typst.toml', '[template]\npath = "src/../../.."\nentrypoint = "x.typ"\n');
  await write(evil, join('src', 'x.typ'), 'x\n');
  files['evil-1.0.0.tar.gz'] = await packBytes(evil, base, 'evil');
  // a package that names an entry file it does not ship
  const lying = join(base, 'lying');
  await write(lying, 'typst.toml', '[template]\npath = "."\nentrypoint = "nope.typ"\n');
  await write(lying, 'main.typ', 'x\n');
  files['lying-1.0.0.tar.gz'] = await packBytes(lying, base, 'lying');
  // a package that is not a template, and one whose tarball is not one
  const plain = join(base, 'plain');
  await write(plain, 'typst.toml', '[package]\nname = "plain"\n');
  files['plain-1.0.0.tar.gz'] = await packBytes(plain, base, 'plain');
  files['corrupt-1.0.0.tar.gz'] = Buffer.from('not a tarball');

  const { origin, hits } = await mockServer(t, {
    '/preview/packages/': (url) => {
      const body = files[url.pathname.split('/').pop()];
      return body ? { body, type: 'application/gzip' } : { status: 404, body: '' };
    }
  });
  const eps = { packages: `${origin}/preview/packages` };
  const into = join(base, 'staged');
  await mkdir(into);
  const r = await unpackUniverseTemplate(fetch, 'Typwriter/test', 'thesis', '1.0.0', into, eps);
  assert.deepEqual(r, { entryPath: 'main.typ' });
  assert.equal(await readFile(join(into, 'main.typ'), 'utf8'), '= Thesis\n');
  assert.equal(await readFile(join(into, 'chapters', 'one.typ'), 'utf8'), '== One\n');
  assert.equal(existsSync(join(into, 'README.md')), false, 'only the template folder is copied on');
  assert.equal(existsSync(join(into, 'typst.toml')), false);
  assert.equal(hits.at(-1).path, '/preview/packages/thesis-1.0.0.tar.gz');
  assert.equal(hits.at(-1).headers['user-agent'], 'Typwriter/test');
  // a package that would write above the folder, one that lies about its entry, one that is not a
  // template, one that is not an archive, one that is not there, and names that cannot be asked for
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'evil', '1.0.0', into, eps), /names a template entry file it does not ship/);
  assert.equal(existsSync(join(base, 'x.typ')), false);
  assert.equal(existsSync(join(into, 'x.typ')), false);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'lying', '1.0.0', into, eps), /names a template entry file it does not ship/);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'plain', '1.0.0', into, eps), /plain is not a template/);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'corrupt', '1.0.0', into, eps), /tar|archive|gzip|format/i);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'missing', '1.0.0', into, eps), /failed to download package \(HTTP 404\)/);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', '../x', '1.0.0', into, eps), /Unknown template/);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'thesis', '1.0', into, eps), /Unknown template/);
  await assert.rejects(unpackUniverseTemplate(fetch, 'Typwriter/test', 'thesis', '1.0.0', into, { packages: await closedOrigin() }), /failed to download package/);
  // nothing of any of those reached the folder, and no work folder is left behind in the temp folder
  assert.deepEqual((await readdir(into)).sort(), ['chapters', 'main.typ']);
});

async function packBytes(dir, base, name) {
  const archive = join(base, `${name}-1.0.0.tar.gz`);
  pack(dir, archive);
  return readFile(archive);
}

// ---- the RPC wiring ----------------------------------------------------------------------------------------

/** a dispatch whose data folder, network and workspace are the test's own */
async function wired(t, extra = {}) {
  const base = await tempDir(t, 'typwriter-wired-');
  const root = join(base, 'workspace');
  await mkdir(root);
  const outside = join(base, 'outside');
  await mkdir(outside);
  const settings = { localHistory: true };
  const store = {
    root: base,
    state: { activeRoot: root },
    getActiveRoot: async () => root,
    getSettings: async () => settings,
    setSettings: async (partial) => Object.assign(settings, partial),
    save: async () => {}
  };
  const dispatch = createOrcaDispatch({
    fetch,
    store,
    terminals: {},
    lsp: {},
    acp: {},
    appDir: base,
    binDir: base,
    allowedRoots: () => [root],
    orcaSession: { cli: { runOrcaJson: async () => ({ ok: true }) } },
    orcaEnv: {},
    dataRoot: join(base, 'data'),
    getTypstVersion: async () => '0.15.1',
    ...extra
  });
  return { base, root, outside, settings, dispatch, call: (fn, ...args) => dispatch.call(fn, args) };
}

test('history:* goes through the dispatch confined to the workspace, with the data under dataRoot', async (t) => {
  const w = await wired(t);
  const { call, root, outside, settings } = w;
  const file = join(root, 'main.typ');
  await writeFile(file, 'v1\n', 'utf8');

  // every path is confined, and must be absolute; every other argument must be a bounded string
  const eacces = { code: 'EACCES' };
  await assert.rejects(call('history:add', outside, 'x'), eacces);
  await assert.rejects(call('history:add', join(root, '..', 'outside', 'x.typ'), 'x'), eacces);
  await assert.rejects(call('history:list', outside), eacces);
  await assert.rejects(call('history:read', outside, 'abcd'), eacces);
  await assert.rejects(call('history:remove', outside, 'abcd'), eacces);
  await assert.rejects(call('history:rename', outside, 'abcd', 'x'), eacces);
  await assert.rejects(call('history:all', outside), eacces);
  await assert.rejects(call('history:move', outside, root), eacces);
  await assert.rejects(call('history:move', root, outside), eacces);
  await assert.rejects(call('history:add', 'relative.typ', 'x'), /Not an absolute path/);
  await assert.rejects(call('history:add', null, 'x'), /Not an absolute path/);
  await assert.rejects(call('history:add', file, 42), /Not a string/);
  await assert.rejects(call('history:add', file, 'x', 7), /Not a string/);
  await assert.rejects(call('history:add', file, 'x', 'a'.repeat(201)), /Not a string/);
  await assert.rejects(call('history:read', file, 'a'.repeat(65)), /Not a string/);
  await assert.rejects(call('history:read', file, null), /Not a string/);
  await assert.rejects(call('history:rename', file, 'abcd', 'a'.repeat(201)), /Not a string/);
  assert.equal(await call('history:usage'), 0);
  assert.equal(existsSync(join(w.base, 'data', 'History')), false, 'asking how much there is makes nothing');

  // a save is kept under dataRoot, never in the project
  const entry = await call('history:add', file, 'v1\n');
  assert.match(entry.id, /^[A-Za-z0-9]{4}/);
  assert.deepEqual(await call('history:list', file), [entry]);
  assert.equal(await call('history:read', file, entry.id), 'v1\n');
  assert.equal(existsSync(join(w.base, 'data', 'History')), true);
  assert.deepEqual(await readdir(root), ['main.typ']);
  assert.equal(await call('history:usage'), 3);
  assert.deepEqual(await call('history:all', root), [{ resource: file, count: 1, newest: entry.timestamp, exists: true }]);
  // a deleted file's copies are found too, and said to be gone
  await rm(file);
  assert.equal((await call('history:all', root))[0].exists, false);
  assert.equal(await call('history:read', file, entry.id), 'v1\n');
  // rename, remove, removeAll
  assert.equal(await call('history:rename', file, entry.id, 'sent to supervisor'), true);
  assert.equal((await call('history:list', file))[0].source, 'sent to supervisor');
  assert.equal(await call('history:remove', file, entry.id), true);
  assert.deepEqual(await call('history:list', file), []);
  await call('history:add', file, 'again\n');
  await call('history:removeAll');
  assert.equal(await call('history:usage'), 0);
  assert.equal(existsSync(join(w.base, 'data', 'History')), false);

  // "Keep local history" off: a save keeps nothing, a move carries the old entries and adds none
  await call('history:add', file, 'kept\n');
  settings.localHistory = false;
  assert.equal(await call('history:add', file, 'not kept\n'), null);
  assert.equal(await call('history:read', file, (await call('history:list', file))[0].id), 'kept\n');
  const movedTo = join(root, 'renamed.typ');
  assert.deepEqual(await call('history:move', file, movedTo), [movedTo]);
  assert.equal((await call('history:list', movedTo)).length, 1, 'carried along, and no new entry');
});

test('zotero:* and doi:* run through the dispatch against the injected server and endpoints', async (t) => {
  const { origin } = await mockServer(t, {
    '/better-bibtex/cayw': () => ({ body: 'ready' }),
    '/better-bibtex/json-rpc': (url, req, body) => {
      const rpc = JSON.parse(body);
      return { body: { jsonrpc: '2.0', result: rpc.method === 'item.search' ? [{ citekey: 'k', title: 'T', author: [], issued: {} }] : '@book{k}' } };
    },
    '/doi/': () => ({ body: '@article{x}' }),
    '/crossref/works': () => ({ body: { message: { items: [] } } }),
    '/datacite/dois': () => ({ body: { data: [] } }),
    '/openlibrary/isbn/': () => ({ body: { title: 'T' } }),
    '/openlibrary/search.json': () => ({ body: { docs: [] } }),
    '/pubmed/esummary.fcgi': () => ({ body: { result: { 1: { title: 'T', articleids: [{ idtype: 'doi', value: '10.1000/x' }] } } } })
  });
  const w = await wired(t, { zoteroBase: `${origin}/better-bibtex`, doiEndpoints: endpointsAt(origin) });
  const { call } = w;
  assert.deepEqual(await call('zotero:probe'), { ok: true, running: true, bbt: true });
  assert.deepEqual(await call('zotero:search', { query: 'tex' }), { ok: true, items: [{ citekey: 'k', title: 'T', author: '', year: '' }] });
  assert.deepEqual(await call('zotero:search', 'plain string'), { ok: true, items: [{ citekey: 'k', title: 'T', author: '', year: '' }] });
  assert.deepEqual(await call('zotero:export', { keys: ['k'], translator: 'Better BibTeX' }), { ok: true, bib: '@book{k}' });
  assert.deepEqual(await call('zotero:export', 'not an object'), { ok: false, error: 'nothing to export' });
  assert.deepEqual(await call('doi:lookup', { doi: '10.1000/xyz' }), { ok: true, bibtex: '@article{x}' });
  assert.deepEqual(await call('doi:lookup', { doi: '  10.1000/xyz  ' }), { ok: true, bibtex: '@article{x}' });
  assert.deepEqual(await call('doi:lookup', { doi: 'nope' }), { ok: false, reason: 'not-found' });
  assert.deepEqual(await call('doi:lookup', null), { ok: false, reason: 'not-found' });
  assert.deepEqual(await call('doi:search', { query: '  ' }), { ok: true, hits: [] });
  assert.deepEqual(await call('doi:search', { query: 'something to find' }), { ok: true, hits: [] });
  assert.deepEqual(await call('doi:isbn', { isbn: '0000000000' }), { ok: true, bibtex: '@book{isbn,\n  title = {T},\n  isbn = {0000000000},\n}' });
  assert.deepEqual(await call('doi:pmid', { pmid: '1' }), { ok: true, doi: '10.1000/x' });
  assert.deepEqual(await call('doi:pmid', { pmid: 'x' }), { ok: false, reason: 'not-found' });
  // a number where a string was due is nothing asked, not an error
  assert.deepEqual(await call('doi:pmid', { pmid: 1 }), { ok: false, reason: 'not-found' });
  assert.deepEqual(await call('doi:lookup', { doi: 42 }), { ok: false, reason: 'not-found' });
  assert.deepEqual(await call('doi:isbn', { isbn: 9780262033848 }), { ok: false, reason: 'not-found' });
  assert.deepEqual(await call('doi:search', { query: 42 }), { ok: true, hits: [] });
});

test('templates:* through the dispatch: project folders are confined, staging folders must be our own', async (t) => {
  const index = [{ name: 'thesis', version: '1.0.0', compiler: '0.13.0', template: { path: 'src', entrypoint: 'main.typ' } }];
  const pkgRoot = await tempDir(t, 'typwriter-pkg-');
  const pkg = join(pkgRoot, 'pkg');
  await write(pkg, 'typst.toml', '[template]\npath = "src"\nentrypoint = "main.typ"\n');
  await write(pkg, join('src', 'main.typ'), '= Thesis\n');
  const bytes = await packBytes(pkg, pkgRoot, 'thesis');
  const { origin } = await mockServer(t, {
    '/preview/index.json': () => ({ body: index }),
    '/preview/packages/': () => ({ body: bytes, type: 'application/gzip' })
  });
  const universe = { index: `${origin}/preview/index.json`, thumbnails: `${origin}/preview/thumbnails`, packages: `${origin}/preview/packages` };
  const w = await wired(t, { universeEndpoints: universe });
  const { call, root, outside, base } = w;
  const eacces = { code: 'EACCES' };
  clearTemplateIndexCache();

  assert.deepEqual(await call('templates:list'), []);
  await write(root, 'main.typ', '= Mine\n');
  await write(root, join('figures', 'a.png'), 'png');
  // survey, save and apply are confined to the workspace
  await assert.rejects(call('templates:survey', outside), eacces);
  await assert.rejects(call('templates:survey', 'relative'), /Not an absolute path/);
  await assert.rejects(call('templates:survey', null), /Missing folder/);
  const survey = await call('templates:survey', root);
  assert.deepEqual(survey.files.map((f) => f.path).sort(), ['figures/a.png', 'main.typ']);
  assert.equal(survey.truncated, false);
  await assert.rejects(call('templates:save', { root: outside, files: ['x'], name: 'x', lang: 'typst', mainFile: 'x' }), eacces);
  await assert.rejects(call('templates:save', { files: ['x'], name: 'x', lang: 'typst', mainFile: 'x' }), /Missing folder/);
  await assert.rejects(call('templates:save', 'junk'), /needs a name/);
  await assert.rejects(call('templates:save', null), /needs a name/);
  const saved = await call('templates:save', { root, files: ['main.typ'], name: 'Thesis', description: 'd', lang: 'typst', mainFile: 'main.typ' });
  assert.equal(saved.id, 'thesis');
  assert.deepEqual((await call('templates:list')).map((x) => x.id), ['thesis']);
  assert.equal(existsSync(join(base, 'data', 'templates', 'thesis', 'template.json')), true);
  // update, delete
  assert.equal((await call('templates:update', { id: 'thesis', name: 'Renamed', description: '' })).name, 'Renamed');
  await assert.rejects(call('templates:update', { id: '../x', name: 'a', description: '' }), /Unknown template/);
  await assert.rejects(call('templates:update', '../x'), /Unknown template/);
  // apply: into the workspace only, never overwriting
  const target = join(root, 'new');
  await mkdir(target);
  await write(target, 'main.typ', '= Kept\n');
  await assert.rejects(call('templates:apply', { id: 'thesis', root: outside }), eacces);
  await assert.rejects(call('templates:apply', { id: 'thesis', root: 'rel' }), /Not an absolute path/);
  await assert.rejects(call('templates:apply', { id: '../x', root: target }), /Unknown template/);
  assert.equal(await call('templates:apply', { id: 'thesis', root: target }), join(target, 'main.typ'));
  assert.equal(await readFile(join(target, 'main.typ'), 'utf8'), '= Kept\n');
  // staging: ours to create, ours to adopt and discard only
  const staged = await call('templates:stage');
  assert.equal(staged.startsWith(join(base, 'data', 'templates', '.staging')), true);
  await assert.rejects(call('templates:adopt', { dir: outside, root: target }), /Unknown staging folder/);
  await assert.rejects(call('templates:adopt', { dir: staged, root: outside }), eacces);
  await assert.rejects(call('templates:adopt', { dir: staged, root: 'rel' }), /Not an absolute path/);
  await assert.rejects(call('templates:discard', outside), /Unknown staging folder/);
  // the gallery: the index filtered by the Typst version the dispatch was given, and the package into our folder
  const gallery = await call('templates:universeIndex');
  assert.equal(gallery.ok, true);
  assert.deepEqual(gallery.templates.map((x) => x.name), ['thesis']);
  await assert.rejects(call('templates:universeUnpack', { name: 'thesis', version: '1.0.0', dir: outside }), /Unknown staging folder/);
  await assert.rejects(call('templates:universeUnpack', { name: '../x', version: '1.0.0', dir: staged }), /Unknown template/);
  assert.deepEqual(await call('templates:universeUnpack', { name: 'thesis', version: '1.0.0', dir: join(staged) }), { entryPath: 'main.typ' });
  assert.equal(await readFile(join(staged, 'main.typ'), 'utf8'), '= Thesis\n');
  // adopt copies it into the project and drops the staging folder; discarding what is already gone is nothing
  assert.equal(await call('templates:adopt', { dir: staged, root: join(root, 'fresh') }), undefined);
  assert.equal(await readFile(join(root, 'fresh', 'main.typ'), 'utf8'), '= Thesis\n');
  assert.equal(existsSync(staged), false);
  assert.equal(await call('templates:discard', staged), undefined);
  const second = await call('templates:stage');
  assert.equal(await call('templates:discard', second), undefined);
  assert.equal(existsSync(second), false);
  // thumbnails come as bytes through the dispatch; a bad name or version asks nothing
  assert.deepEqual(await call('templates:universeThumbnail', { name: 'thesis', version: '1.0.0' }), { ok: false });
  assert.deepEqual(await call('templates:universeThumbnail', { name: 'bad name', version: '1.0.0' }), { ok: false });
  // delete
  assert.equal(await call('templates:delete', 'thesis'), undefined);
  assert.deepEqual(await call('templates:list'), []);
  await assert.rejects(call('templates:delete', '../x'), /Unknown template/);

  // the Typst version the dispatch is given decides what the gallery lists, from the same cached index
  const w2 = await wired(t, { universeEndpoints: universe, getTypstVersion: async () => '0.12.0' });
  assert.deepEqual((await w2.call('templates:universeIndex')).templates, []);
  const w3 = await wired(t, { universeEndpoints: universe, getTypstVersion: async () => null });
  assert.deepEqual((await w3.call('templates:universeIndex')).templates.map((x) => x.name), ['thesis']);
  const w4 = await wired(t, { universeEndpoints: universe, getTypstVersion: undefined });
  // no source given: the installed tinymist is asked, and with none found every template is listed
  assert.equal((await w4.call('templates:universeIndex')).ok, true);
  clearTemplateIndexCache();
});
