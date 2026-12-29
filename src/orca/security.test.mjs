import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assertInsideRoots, createScopedFsOps } from '../host/fsops.js';
import {
  PINNED_SHA256,
  PINNED_SHA256_RELEASES,
  TINYMIST_VERSION,
  TYPST_VERSION,
  pinnedDigestMismatch,
  targetFor,
  typstArchiveFor,
  verifyArchiveSha256
} from '../host/tinymist.js';
import { OrcaTypwriterHostServer } from './host-server.js';
import { normalizeOrcaLocale } from './locale.js';

test('normalizeOrcaLocale maps BCP-47 locales accurately', () => {
  assert.equal(normalizeOrcaLocale('zh-CN'), 'zh-Hans');
  assert.equal(normalizeOrcaLocale('zh-Hans-CN'), 'zh-Hans');
  assert.equal(normalizeOrcaLocale('zh-TW'), 'zh-Hant');
  assert.equal(normalizeOrcaLocale('zh-HK'), 'zh-Hant');
  assert.equal(normalizeOrcaLocale('de-DE'), 'de');
  assert.equal(normalizeOrcaLocale('pt-BR'), 'pt-BR');
  assert.equal(normalizeOrcaLocale('en-US'), 'en');
  assert.equal(normalizeOrcaLocale(''), 'en');
});

test('fsops confines reads, writes, and deletes inside allowed workspace roots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-fs-fence-'));
  try {
    const ws = join(dir, 'paper');
    const outside = join(dir, 'secret.txt');
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, 'main.typ'), '= Hello\n', 'utf8');
    await writeFile(outside, 'top-secret', 'utf8');

    const scoped = createScopedFsOps(() => [ws]);

    const okRead = await scoped.fsRead(join(ws, 'main.typ'));
    assert.equal(okRead.content, '= Hello\n');

    await assert.rejects(() => scoped.fsRead(outside), /EACCES/);
    await assert.rejects(() => scoped.fsRead(join(ws, '..', 'secret.txt')), /EACCES/);
    await assert.rejects(() => scoped.fsWrite(outside, 'hack'), /EACCES/);
    await assert.rejects(() => scoped.fsOp({ action: 'delete', path: outside }), /EACCES/);
    await assert.rejects(() => scoped.fsOp({ action: 'rename', from: join(ws, 'main.typ'), to: outside }), /EACCES/);
    await assert.rejects(() => assertInsideRoots(outside, []), /EACCES/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tinymist verifyArchiveSha256 accepts valid digest and deletes tampered archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-sha-'));
  try {
    const archive = join(dir, 'test.zip');
    const content = Buffer.from('hello-typst-binary');
    const digest = createHash('sha256').update(content).digest('hex');
    await writeFile(archive, content);

    const verified = await verifyArchiveSha256(archive, 'test.zip', { 'test.zip': digest });
    assert.equal(verified, digest);

    await writeFile(archive, Buffer.from('tampered-bytes'));
    await assert.rejects(
      () => verifyArchiveSha256(archive, 'test.zip', { 'test.zip': digest }),
      /SHA-256 verification failed/
    );
    await assert.rejects(
      () => verifyArchiveSha256(archive, 'unknown.zip', PINNED_SHA256),
      /Missing pinned SHA-256/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// GitHub's own asset digests (the release asset `digest` field of api.github.com), fetched for the
// audit. The macOS ARM64 tinymist archive is a different file in every release, which is the whole
// point of pinning: one table cannot be right for two releases at once.
const GITHUB_SHA256 = {
  'v0.15.12': {
    'tinymist-aarch64-apple-darwin.tar.gz': '5f77362580b0bfc8a31b47718dfe3f426ce854d59f04030ade398f1926167b06',
    'tinymist-x86_64-apple-darwin.tar.gz': '557a9febd4320b190970ca37b8536e3789c853dcf4b435828c355b3fdb967e9d'
  },
  'v0.15.8': {
    'tinymist-aarch64-apple-darwin.tar.gz': 'c3e8673fe4b7d8d21ad6d90e3c0684317191e1350758f7eaa02b5bde84339885'
  }
};
const ARM64 = 'tinymist-aarch64-apple-darwin.tar.gz';

test('the macOS ARM64 tinymist digest is pinned to the release actually installed, and to no other', () => {
  // what is pinned is v0.15.12's archive: byte for byte what GitHub publishes for that release
  assert.equal(TINYMIST_VERSION, '0.15.12');
  assert.equal(PINNED_SHA256[ARM64], GITHUB_SHA256['v0.15.12'][ARM64]);
  assert.equal(PINNED_SHA256['tinymist-x86_64-apple-darwin.tar.gz'], GITHUB_SHA256['v0.15.12']['tinymist-x86_64-apple-darwin.tar.gz']);
  // v0.15.8 ships another file under the same asset name: the pin must never be read as that one
  assert.notEqual(GITHUB_SHA256['v0.15.8'][ARM64], PINNED_SHA256[ARM64]);
  // every platform the installer downloads for has a well-formed digest for both of its archives
  for (const key of ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64']) {
    const target = targetFor(...key.split('-'));
    assert.ok(target, key);
    const typst = typstArchiveFor(target);
    const names = [`tinymist-${target.triple}${target.kind === 'zip' ? '.zip' : '.tar.gz'}`, `typst-${typst.triple}${typst.ext}`];
    for (const name of names) assert.match(PINNED_SHA256[name] ?? '', /^[a-f0-9]{64}$/, name);
  }
  for (const [name, digest] of Object.entries(PINNED_SHA256)) assert.match(digest, /^[a-f0-9]{64}$/, name);
});

test('a digest from another release never passes verification, and the archive is deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-sha-'));
  const there = async (p) => stat(p).then(() => true, () => false);
  try {
    const archive = join(dir, ARM64);
    // a stand-in archive (not 30 MB) whose digest is, of course, neither release's
    const content = Buffer.from('not-the-real-archive');
    for (const release of [GITHUB_SHA256['v0.15.12'], GITHUB_SHA256['v0.15.8']]) {
      await writeFile(archive, content);
      await assert.rejects(
        () => verifyArchiveSha256(archive, ARM64, { [ARM64]: release[ARM64] }),
        (e) => {
          assert.match(e.message, /SHA-256 verification failed/);
          assert.equal(e.reason, 'checksum');
          assert.ok(e.message.includes(release[ARM64]), 'names the digest it expected');
          return true;
        }
      );
      assert.equal(await there(archive), false, 'the archive is gone');
    }
    // a malformed pin (not 64 hex digits) is refused outright rather than compared loosely
    for (const bad of ['', 'abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), null, 42]) {
      await writeFile(archive, content);
      await assert.rejects(() => verifyArchiveSha256(archive, ARM64, { [ARM64]: bad }), /Missing pinned SHA-256/);
      assert.equal(await there(archive), false, String(bad));
    }
    // an upper-case pin is the same digest; a missing table is a missing digest
    const upper = createHash('sha256').update(content).digest('hex').toUpperCase();
    await writeFile(archive, content);
    assert.equal(await verifyArchiveSha256(archive, ARM64, { [ARM64]: upper }), upper.toLowerCase());
    await writeFile(archive, content);
    await assert.rejects(() => verifyArchiveSha256(archive, ARM64, null), /Missing pinned SHA-256/);
    assert.equal(await there(archive), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pinnedDigestMismatch says so before any download when the digest table is for another release', () => {
  // as shipped: the table belongs to the releases the installer names
  assert.equal(pinnedDigestMismatch('tinymist'), null);
  assert.equal(pinnedDigestMismatch('typst'), null);
  assert.equal(PINNED_SHA256_RELEASES.tinymist, TINYMIST_VERSION);
  assert.equal(PINNED_SHA256_RELEASES.typst, TYPST_VERSION);
  // a version bumped without new digests, backwards (0.15.8) or forwards (0.16.0): both releases named
  for (const bumped of ['0.15.8', '0.16.0']) {
    const said = pinnedDigestMismatch('tinymist', { versions: { tinymist: bumped, typst: TYPST_VERSION } });
    assert.match(said, /holds tinymist 0\.15\.12 digests but the installer wants 0\.(15\.8|16\.0)/);
  }
  assert.match(pinnedDigestMismatch('typst', { versions: { tinymist: TINYMIST_VERSION, typst: '0.16.0' } }), /holds typst 0\.15\.1 digests/);
  assert.match(pinnedDigestMismatch('unknown'), /No pinned release recorded/);
  // the digests moved on with the version: nothing to say
  assert.equal(pinnedDigestMismatch('tinymist', { releases: { tinymist: '0.16.0' }, versions: { tinymist: '0.16.0' } }), null);
});

test('host-server enforces token auth, Host/Origin checks, Content-Type, and fast close', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'typwriter-sec-host-'));
  const wsDir = join(dataDir, 'paper');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'main.typ'), '= Paper\n', 'utf8');

  const cli = {
    async runOrcaJson(args) {
      if (args[0] === 'agent' && args[1] === 'installed') {
        return { ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } };
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        return { ok: true, result: { models: [{ id: 'claude-test', label: 'Claude Test' }] } };
      }
      return { ok: true, result: {} };
    }
  };

  const srv = new OrcaTypwriterHostServer({
    dataRoot: dataDir,
    preferredPort: 0,
    locale: 'zh-CN',
    cli
  });

  try {
    await srv.setActiveRoot(wsDir);
    const info = await srv.start();
    const base = info.baseUrl;

    // 1. Unauthenticated endpoints return 401
    for (const [method, path, body] of [
      ['POST', '/typwriter/api/rpc', JSON.stringify({ fn: 'settings:get', args: [] })],
      ['POST', '/typwriter/api/fs-browse/list', JSON.stringify({})],
      ['POST', '/typwriter/api/orca-session/list', JSON.stringify({})],
      ['POST', '/typwriter/api/orca-session/turnDiff', JSON.stringify({})],
      ['POST', '/typwriter/api/orca-session/revertTurn', JSON.stringify({})],
      ['POST', '/typwriter/api/orca-session/openInOrca', JSON.stringify({})],
      ['GET', '/typwriter/api/events', undefined],
      ['GET', `/typwriter/api/file?path=${encodeURIComponent(join(wsDir, 'main.typ'))}`, undefined],
      ['POST', '/typwriter/api/pdf-save?name=test.pdf', 'PDF']
    ]) {
      const r = await fetch(base + path, {
        method,
        headers: body && method === 'POST' && !path.includes('pdf-save') ? { 'content-type': 'application/json' } : {},
        body
      });
      assert.equal(r.status, 401, `${method} ${path} should require token`);
    }

    // 2. Unauthenticated root index returns locked page (401) and does NOT leak token
    const lockedRes = await fetch(`${base}/typwriter/`);
    assert.equal(lockedRes.status, 401);
    const lockedBody = await lockedRes.text();
    assert.equal(lockedBody.includes(srv.authToken), false);

    // 3. Cross-origin Origin header rejected with 403
    const evilOriginRes = await fetch(`${base}/typwriter/api/rpc`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
        'x-typwriter-token': srv.authToken
      },
      body: JSON.stringify({ fn: 'settings:get', args: [] })
    });
    assert.equal(evilOriginRes.status, 403);

    // 4. Non-JSON Content-Type rejected with 415
    const badCtRes = await fetch(`${base}/typwriter/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-typwriter-token': srv.authToken
      },
      body: '{}'
    });
    assert.equal(badCtRes.status, 415);

    // 5. Authenticated /typwriter/?token=... sets HttpOnly Strict cookies, injects locale, and evicts stale cache once per rev
    const authPageRes = await fetch(`${base}/typwriter/?token=${srv.authToken}`);
    assert.equal(authPageRes.status, 200);
    const setCookie = authPageRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /typwriter_session=/);
    assert.match(setCookie, /typwriter_ui_rev=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.equal(authPageRes.headers.get('clear-site-data'), '"cache"');
    const authHtml = await authPageRes.text();
    assert.ok(authHtml.includes('window.__TYPWRITER_LOCALE__="zh-Hans"'));

    const cookiePairs = (authPageRes.headers.getSetCookie?.() || [setCookie])
      .map((c) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
    const secondPageRes = await fetch(`${base}/typwriter/`, {
      headers: { cookie: cookiePairs }
    });
    assert.equal(secondPageRes.status, 200);
    assert.equal(secondPageRes.headers.get('clear-site-data'), null);

    // 5b. Hashed JS bundles use ETag no-cache (never immutable), while hashed binary assets stay immutable
    const assetNames = await readdir(join(srv.appDir, 'assets'));
    const jsAsset = assetNames.find((n) => /-[\w-]{8}\.js$/.test(n));
    const wasmAsset = assetNames.find((n) => /-[\w-]{8}\.wasm$/.test(n));
    assert.ok(jsAsset && wasmAsset);
    const jsRes = await fetch(`${base}/typwriter/assets/${jsAsset}`);
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers.get('cache-control'), 'no-cache');
    assert.ok(jsRes.headers.get('etag'));
    const wasmRes = await fetch(`${base}/typwriter/assets/${wasmAsset}`, { method: 'HEAD' });
    assert.equal(wasmRes.status, 200);
    assert.match(wasmRes.headers.get('cache-control') || '', /immutable/);

    // 6. Authenticated RPC enforces workspace fence
    const okSettingsRes = await fetch(`${base}/typwriter/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
      body: JSON.stringify({ fn: 'settings:get', args: [] })
    });
    const okSettingsJson = await okSettingsRes.json();
    assert.equal(okSettingsJson.ok, true);
    assert.equal(okSettingsJson.value.uiLocale, 'zh-Hans');

    const outsideReadRes = await fetch(`${base}/typwriter/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
      body: JSON.stringify({ fn: 'fs:read', args: [join(dataDir, '..', 'outside.txt')] })
    });
    const outsideReadJson = await outsideReadRes.json();
    assert.equal(outsideReadJson.ok, false);
    assert.match(outsideReadJson.error, /EACCES/);

    // 7. Authenticated modelCatalog & fs-browse work
    const catRes = await fetch(`${base}/typwriter/api/orca-session/modelCatalog`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
      body: '{}'
    });
    const catJson = await catRes.json();
    assert.equal(catJson.ok, true);
    assert.equal(catJson.value.groups[0].id, 'claude');

    // 8. Legacy DSH ACP is inert: its RPCs are refused, and `dsh` is never spawned. The `acp` slot
    //    holds the stub, whose start() refuses instead of starting a process.
    assert.deepEqual(await srv.acp.start(), { ok: false, reason: 'orca-native' });
    for (const [fn, args, refused] of [
      [
        'acp:prewarm',
        [],
        { ok: false, reason: 'orca-native', error: 'Legacy ACP is disabled; use Orca native session bridge' }
      ],
      ['agent:run', [{}], { ok: false, error: 'Inline refine is replaced by Orca Agent selection editing' }]
    ]) {
      const legacyRes = await fetch(`${base}/typwriter/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
        body: JSON.stringify({ fn, args })
      });
      const legacyJson = await legacyRes.json();
      assert.equal(legacyJson.ok, true, `${fn} should be answered`);
      assert.deepEqual(legacyJson.value, refused, `${fn} should be refused`);
    }

    const t0 = Date.now();
    await srv.close();
    assert.ok(Date.now() - t0 < 1000, 'server should close quickly without 2000ms timeout');
  } finally {
    await srv.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('host-server syncs Orca theme, editor typography, and toolchain directory', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'typwriter-sync-host-'));
  const toolchainChanges = [];
  const srv = new OrcaTypwriterHostServer({
    dataRoot: dataDir,
    preferredPort: 0,
    locale: 'en-US',
    onToolchainDirChange: (dir) => {
      toolchainChanges.push(dir);
    }
  });

  const rpc = async (base, fn, args = []) => {
    const r = await fetch(`${base}/typwriter/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
      body: JSON.stringify({ fn, args })
    });
    return r.json();
  };

  try {
    const info = await srv.start();
    const base = info.baseUrl;

    // 1. Theme sync injects window.__TYPWRITER_THEME__="dark"
    srv.setOrcaTheme('dark');
    const htmlRes = await fetch(`${base}/typwriter/?token=${srv.authToken}`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('window.__TYPWRITER_THEME__="dark"'));

    // 2. Typography sync: wordWrap: 'off' -> sourceLineWrap: false, overridden by settings:set
    srv.setOrcaTypography({ wordWrap: 'off' });
    const s1 = await rpc(base, 'settings:get');
    assert.equal(s1.ok, true);
    assert.equal(s1.value.sourceLineWrap, false);

    const setWrap = await rpc(base, 'settings:set', [{ sourceLineWrap: true }]);
    assert.equal(setWrap.ok, true);
    srv.setOrcaTypography({ wordWrap: 'off' });
    const s2 = await rpc(base, 'settings:get');
    assert.equal(s2.ok, true);
    assert.equal(s2.value.sourceLineWrap, true);

    // 3. Toolchain dir sync: setOrcaToolchainBinDir -> toolchainDirs[0], settings:set -> onToolchainDirChange
    srv.setOrcaToolchainBinDir('/custom/typst/bin');
    const s3 = await rpc(base, 'settings:get');
    assert.equal(s3.ok, true);
    assert.equal(s3.value.toolchainDirs?.[0], '/custom/typst/bin');

    const setTc = await rpc(base, 'settings:set', [{ toolchainDirs: ['/next/bin'] }]);
    assert.equal(setTc.ok, true);
    assert.deepEqual(toolchainChanges, ['/next/bin']);
  } finally {
    await srv.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
