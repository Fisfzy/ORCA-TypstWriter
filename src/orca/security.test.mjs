import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assertInsideRoots, createScopedFsOps } from '../host/fsops.js';
import { PINNED_SHA256, verifyArchiveSha256 } from '../host/tinymist.js';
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

    // 5. Authenticated /typwriter/?token=... sets HttpOnly Strict cookie & injects zh-Hans locale
    const authPageRes = await fetch(`${base}/typwriter/?token=${srv.authToken}`);
    assert.equal(authPageRes.status, 200);
    const setCookie = authPageRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /typwriter_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const authHtml = await authPageRes.text();
    assert.ok(authHtml.includes('window.__TYPWRITER_LOCALE__="zh-Hans"'));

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
