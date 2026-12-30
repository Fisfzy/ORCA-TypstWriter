import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs, { copyFile, link, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, Server } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleepFor } from 'node:timers/promises';
import test from 'node:test';

import { LocalHistory } from '../host/localHistory.js';
import { clearPreviewHtmlCache, preparedPreviewHtml } from '../host/previewPage.js';
import { OrcaTypwriterHostServer } from './host-server.js';

/** A pause that never keeps the test process alive on its own. */
const sleep = (ms) => sleepFor(ms, undefined, { ref: false });

async function waitFor(predicate, what, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A loopback port nobody listens on, to hand to a host as the port it prefers. */
async function freePort() {
  const probe = createNetServer();
  const port = await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve(probe.address().port));
  });
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/**
 * Stands in for tinymist's data plane, the loopback server the preview page talks to: preparing a
 * page fetches the one it serves at `/`. Returns the `127.0.0.1:<port>` to hand to the workbench.
 */
async function listenDataPlane(t) {
  const server = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>preview</title></head><body><script>const ws = new URL("/", window.location.href);</script></body></html>'
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Left open by a failed test, it must not be what keeps the test process alive.
  server.unref();
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return `127.0.0.1:${server.address().port}`;
}

/**
 * Removes a temp folder. On Windows a child that was just killed keeps its working folder locked
 * for a moment longer, so a busy folder is tried again before it counts as a failure.
 */
async function removeDir(dir) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt >= 100 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code)) throw e;
      await sleep(100);
    }
  }
}

/**
 * A host of its own: its state, log and binaries live in a temp folder, and nothing asks a real Orca.
 * A host built without that folder would run against the person's real ~/.orca-typwriter, so the
 * folder is checked on the host, not just handed to it.
 */
async function newHost(t, preferredPort, idleReclaimMs) {
  const dataDir = await mkdtemp(join(tmpdir(), 'typwriter-close-host-'));
  const srv = new OrcaTypwriterHostServer({
    dataRoot: dataDir,
    binDir: join(dataDir, 'bin'),
    preferredPort,
    idleReclaimMs,
    locale: 'en-US',
    cli: { async runOrcaJson() { return { ok: true, result: {} }; } }
  });
  assert.equal(srv.dataRoot, dataDir, 'the test host keeps its state in the temp folder');
  assert.equal(srv.store.root, dataDir, 'the test host keeps its state in the temp folder');
  assert.equal(srv.logger.file, join(dataDir, 'host.log'), 'the test host logs into the temp folder');
  t.after(async () => {
    await srv.close();
    await removeDir(dataDir);
  });
  return srv;
}

/**
 * A `tinymist` the host really starts: this Node, hard-linked (copied when the link is refused)
 * under the tool's name in the host's bin dir. `tinymist lsp` then runs the file `lsp` in the
 * paper folder: it writes its pid down and stays up until it is killed, like a language server would.
 */
async function installTinymistStandIn(srv, paperDir) {
  await mkdir(srv.binDir, { recursive: true });
  const exe = join(srv.binDir, process.platform === 'win32' ? 'tinymist.exe' : 'tinymist');
  await link(process.execPath, exe).catch(() => copyFile(process.execPath, exe));
  await writeFile(
    join(paperDir, 'lsp'),
    "require('node:fs').writeFileSync('tinymist.pid', String(process.pid));\nprocess.stdin.resume();\nsetInterval(() => {}, 1000);\n",
    'utf8'
  );
}

/** What the workbench page calls: `POST /typwriter/api/rpc` with the session token. */
async function pageRpc(srv, baseUrl, fn, args = []) {
  const res = await fetch(`${baseUrl}/typwriter/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
    body: JSON.stringify({ fn, args })
  });
  return res.json();
}

/** Reads the event stream until its text matches `re`, and returns everything read so far. */
async function readStreamUntil(stream, re) {
  const decoder = new TextDecoder();
  let text = '';
  while (!re.test(text)) {
    const chunk = await Promise.race([stream.read(), sleep(8000)]);
    if (!chunk || chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

const pidIsListed = async (srv, pid) =>
  JSON.parse(await readFile(join(srv.dataRoot, 'lsp-children.json'), 'utf8')).some((entry) => entry.pid === pid);

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

test('Orca locale changes reach open pages and bootstrap without overwriting a language choice', async (t) => {
  const srv = await newHost(t, 0);
  const settings = () => srv.dispatch.call('settings:get', []);
  const bootstrap = () => srv.dispatch.call('window:bootstrap', []);
  await srv.store.setSettings({ uiLocale: 'en', uiLocaleOverride: false });
  srv.setOrcaLocale('zh-CN');
  srv.setOrcaLocale('zh-Hans');
  assert.equal((await settings()).uiLocale, 'zh-Hans');
  assert.equal((await bootstrap()).settings.uiLocale, 'zh-Hans');
  assert.equal(srv.pendingFrames.length, 1, 'equivalent locale tags need only one update');
  assert.match(srv.pendingFrames[0], /event: orca:locale-changed\ndata: .*"locale":"zh-Hans"/);

  await srv.dispatch.call('settings:set', [{ uiLocale: 'de' }]);
  const writes = t.mock.method(srv.store, 'setSettings');
  srv.setOrcaLocale('zh-TW');
  assert.equal(srv.orcaLocale, 'zh-TW');
  assert.equal(writes.mock.callCount(), 0, 'changing Orca language must not write user settings');
  assert.equal((await srv.store.getSettings()).uiLocaleOverride, true);
  assert.equal((await settings()).uiLocale, 'de');
  assert.equal((await bootstrap()).settings.uiLocale, 'de');
});

test('shipped workspace hides its web menu only behind the two-way native menu capability', async () => {
  // Follow the current entry's chunks so a stale asset cannot make an old build pass.
  const app = new URL('../../app/', import.meta.url);
  const asset = (name) => readFile(new URL(`assets/${name}`, app), 'utf8');
  const html = await readFile(new URL('index.html', app), 'utf8');
  const entry = /<script type="module"[^>]+src="[^"]*assets\/([^"/]+\.js)"/.exec(html);
  assert.ok(entry, 'missing SPA entry');
  const routes = new Set((await asset(entry[1])).match(/WorkspaceView-[\w-]+\.js/g));
  const workspace = (await Promise.all([...routes].map(asset))).join('\n');
  assert.ok(workspace.includes('<nav class="app-no-drag'), 'missing workspace menu');

  // Vite renames the flag and the helper. Identify the flag beside the native action handlers,
  // then trace its initializer to the imported function instead of relying on a particular hash.
  const gate = /(?:let|const|var) ([\w$]+)=([\w$]+)\(\);[^;]{0,80}\(\{file:[\w$]+,newFile:[\w$]+,openFolder:/.exec(workspace);
  assert.ok(gate, 'the menu flag must use the capability helper, not isMac && isDesktop()');
  assert.ok(workspace.includes(`=>{${gate[1]}||`), 'the web menu renders when the flag is false');
  const imports = workspace.matchAll(/import\{([^}]+)\}from"\.\/([^"/]+\.js)"/g);
  for (const [, names, file] of imports) {
    const binding = names.split(',').find((name) => name.split(' as ').at(-1) === gate[2]);
    if (!binding) continue;
    const code = await asset(file);
    const check = /function ([\w$]+)\([^{}]*\)\{return [^{}]*typeof [\w$]+\?\.publishMenuState===?`function`&&typeof [\w$]+\.onMenuAction===?`function`/.exec(code);
    assert.ok(check, 'both menu methods must be callable');
    const exported = binding.split(' as ')[0];
    const specifier = check[1] === exported ? exported : `${check[1]} as ${exported}`;
    assert.ok(code.split('export{').at(-1).split('}')[0].split(',').includes(specifier), 'the menu uses the checked export');
    return;
  }
  assert.fail('missing native menu capability import');
});

test('host-server close() leaves nothing of the workbench behind, and start() serves it again', async (t) => {
  const srv = await newHost(t, await freePort());
  const plane = await listenDataPlane(t);
  const paperDir = join(srv.dataRoot, 'paper');
  const claimedDir = join(srv.dataRoot, 'claimed');
  await mkdir(paperDir, { recursive: true });
  await mkdir(claimedDir, { recursive: true });
  await writeFile(join(paperDir, 'main.typ'), '= Paper\n', 'utf8');
  await writeFile(join(claimedDir, 'notes.md'), '# notes\n', 'utf8');
  await installTinymistStandIn(srv, paperDir);
  const preferredPort = srv.preferredPort;
  await srv.setActiveRoot(paperDir);

  const first = await srv.start();
  assert.equal(first.port, preferredPort);
  const base = first.baseUrl;

  // ---- A workbench that has been used for a while ----
  // An event emitted before any page listened is kept for it.
  srv.emit('orca:theme-changed', { colorScheme: 'dark' });
  assert.equal(srv.pendingFrames.length, 1);

  // The page's event stream: it collects what was kept for it, and stays open and idle.
  const events = await fetch(`${base}/typwriter/api/events?token=${srv.authToken}`);
  assert.equal(events.status, 200);
  const stream = events.body.getReader();
  assert.match(await readStreamUntil(stream, /orca:theme-changed/), /"colorScheme":"dark"/);
  assert.equal(srv.pendingFrames.length, 0);
  await waitFor(() => srv.clients.size === 1 && srv.pingTimers.size === 1, 'the event stream to be registered');

  // A folder the page claimed next to the bound paper, and the file watcher the claim started.
  assert.equal((await pageRpc(srv, base, 'workspace:claim', [claimedDir])).ok, true);
  await srv.setActiveRoot(paperDir);
  assert.equal(srv.watcher.root, claimedDir);
  assert.ok(srv.watcher.watcher);
  assert.equal((await pageRpc(srv, base, 'fs:read', [join(claimedDir, 'notes.md')])).ok, true);

  // A preview page, served from a loopback port of its own.
  const preview = await pageRpc(srv, base, 'typst:preview:prepare', [{ host: plane }]);
  assert.equal(preview.ok, true);
  assert.equal((await fetch(preview.value.url)).status, 200);
  assert.ok(srv.previewServer.port > 0);

  // The language server, started for the paper.
  const lspStarted = await pageRpc(srv, base, 'typst:lsp:start', [paperDir]);
  assert.equal(lspStarted.ok, true);
  const lspChild = srv.lsp.child;
  assert.ok(lspChild?.pid);
  await waitFor(() => existsSync(join(paperDir, 'tinymist.pid')), 'the language server to start');
  const lspPid = Number(await readFile(join(paperDir, 'tinymist.pid'), 'utf8'));
  assert.equal(lspPid, lspChild.pid);
  assert.equal(await pidIsListed(srv, lspPid), true);

  // A terminal busy with a command that would outlast the close.
  assert.equal((await pageRpc(srv, base, 'terminal:spawn', [{ id: 't1', cwd: paperDir }])).ok, true);
  const shell = srv.terminals.shell.name;
  const longRun =
    shell === 'powershell' ? 'Start-Sleep -Seconds 60' : shell === 'cmd' ? 'for /l %g in (1,0,2) do rem' : 'exec sleep 60';
  await pageRpc(srv, base, 'terminal:input', [{ id: 't1', data: `${longRun}\r` }]);
  await waitFor(() => srv.terminals.sessions.get('t1')?.child?.pid, 'the terminal to start its command');
  const shellChild = srv.terminals.sessions.get('t1').child;

  // ---- Close ----
  const logs = [];
  srv.onLog = (line) => logs.push(line);
  await srv.close();

  // The server is gone, port included.
  assert.deepEqual(srv.endpointInfo(), { running: false, port: 0, baseUrl: null, workbenchUrl: null });
  assert.equal(srv.server, null);
  assert.equal(srv.starting, null);
  assert.equal(srv.closing, null);
  assert.equal(srv.stopped, true);
  await assert.rejects(() => fetch(`${base}/health`));
  assert.deepEqual(logs, ['[typwriter-orca] stopped']);

  // The event stream ended with it, with its ping timer.
  assert.equal(srv.clients.size, 0);
  assert.equal(srv.pingTimers.size, 0);
  const streamEnded = await Promise.race([stream.read().then(() => true, () => true), sleep(3000).then(() => false)]);
  assert.equal(streamEnded, true, "the page's event stream ends when the workbench closes");

  // The children are dead, and no longer listed as anyone's.
  assert.equal(srv.lsp.child, null);
  await waitFor(() => hasExited(lspChild), 'the language server to be killed');
  await waitFor(async () => srv.lsp.children.size === 0 && !(await pidIsListed(srv, lspPid)), 'the language server to be buried');
  assert.equal(srv.terminals.sessions.size, 0);
  await waitFor(() => hasExited(shellChild), "the terminal's shell to be killed");

  // The preview server and the watcher are down.
  assert.equal(srv.previewServer.server, null);
  assert.equal(srv.previewServer.port, 0);
  assert.equal(srv.previewServer.pages.size, 0);
  await assert.rejects(() => fetch(preview.value.url));
  assert.equal(srv.watcher.watcher, null);
  assert.equal(srv.watcher.root, null);

  // Nothing of this workbench is kept for the next one: neither queued events nor claimed folders.
  assert.equal(srv.pendingFrames.length, 0);
  assert.equal(srv.claimedRoots.size, 0);
  srv.emit('typst:lsp:exit', 0);
  srv.emit('orca:theme-changed', { colorScheme: 'light' });
  assert.equal(srv.pendingFrames.length, 0, 'nothing emitted while the workbench is closed is kept');
  assert.equal(srv.orcaSession.closed, true);

  // The binding is what the person chose: it stays.
  assert.equal(await srv.store.getActiveRoot(), paperDir);

  // ---- Start again: the same host, no reload ----
  const again = await srv.start();
  assert.equal(again.port, preferredPort, 'the restart takes its port back, so the tab keeps its address');
  assert.equal((await fetch(`${again.baseUrl}/health`)).status, 200);
  const page = await fetch(`${again.baseUrl}/typwriter/?token=${srv.authToken}`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('window.__TYPWRITER_TOKEN__'));
  assert.equal(srv.orcaSession.closed, false);
  assert.equal(srv.stopped, false);

  // The workbench is as clean as a freshly activated one: the folder the last page claimed is
  // closed again until the new page claims it, which also brings the watcher back.
  const refused = await pageRpc(srv, again.baseUrl, 'fs:read', [join(claimedDir, 'notes.md')]);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /EACCES/);
  assert.equal((await pageRpc(srv, again.baseUrl, 'workspace:claim', [claimedDir])).ok, true);
  assert.equal((await pageRpc(srv, again.baseUrl, 'fs:read', [join(claimedDir, 'notes.md')])).ok, true);
  await waitFor(() => srv.watcher.watcher, 'the watcher to restart');
  assert.equal(srv.watcher.root, claimedDir);

  // Events are kept for a page again.
  srv.emit('orca:theme-changed', { colorScheme: 'dark' });
  assert.equal(srv.pendingFrames.length, 1);

  // A preview page is served again, from a new preview server.
  const preview2 = await pageRpc(srv, again.baseUrl, 'typst:preview:prepare', [{ host: plane }]);
  assert.equal(preview2.ok, true);
  assert.equal((await fetch(preview2.value.url)).status, 200);

  // The language server starts again for the new page.
  assert.equal((await pageRpc(srv, again.baseUrl, 'typst:lsp:start', [paperDir])).ok, true);
  assert.ok(srv.lsp.child?.pid);
  assert.notEqual(srv.lsp.child.pid, lspPid);
});

test('host-server start() and close() can overlap without leaving a server behind', async (t) => {
  const srv = await newHost(t, 0);

  // close() while start() is still listening: the listener lands, and is closed with the rest.
  const starting = srv.start();
  const closing = srv.close();
  const [opened] = await Promise.all([starting, closing]);
  assert.equal(opened.running, true);
  assert.equal(srv.endpointInfo().running, false);
  assert.equal(srv.starting, null);
  assert.equal(srv.closing, null);
  await assert.rejects(() => fetch(`${opened.baseUrl}/health`));

  // start() while close() is still running: it waits for the close, then gets a server of its own.
  const first = await srv.start();
  const oldServer = srv.server;
  const teardown = srv.close();
  const restart = srv.start();
  const second = await Promise.all([teardown, restart]).then(([, info]) => info);
  assert.equal(srv.endpointInfo().running, true);
  assert.notEqual(srv.server, oldServer);
  assert.equal((await fetch(`${second.baseUrl}/health`)).status, 200);
  await assert.rejects(() => fetch(`${first.baseUrl}/health`));

  // Two closes at once are one teardown, and closing an idle host is fine.
  const [a, b] = [srv.close(), srv.close()];
  assert.equal(a, b);
  await Promise.all([a, b]);
  assert.equal(srv.closing, null);
  assert.equal(srv.endpointInfo().running, false);
  await srv.close();
  assert.equal(srv.endpointInfo().running, false);
});

test('host-server close() stops everything else when one part will not stop, and never rejects', async (t) => {
  const srv = await newHost(t, 0);
  const paperDir = join(srv.dataRoot, 'paper');
  await mkdir(paperDir, { recursive: true });
  await srv.setActiveRoot(paperDir);
  await srv.start();
  await srv.dispatch.call('workspace:claim', [paperDir]);
  assert.ok(srv.watcher.watcher);

  srv.terminals.killAll = () => {
    throw new Error('terminals stuck');
  };
  await srv.close();
  assert.equal(srv.endpointInfo().running, false);
  assert.equal(srv.watcher.watcher, null);
  assert.equal(srv.previewServer.server, null);
  assert.equal(srv.orcaSession.closed, true);
  await waitFor(async () => /close: terminals did not stop: terminals stuck/.test(await readFile(srv.logger.file, 'utf8')), 'the log line');
});

// Drive the real HTTP request handler without a socket. Tests can control exactly
// when the response becomes writable again, or close it while a read is pending.
async function inMemoryHost(t, idleReclaimMs) {
  const srv = await newHost(t, 0, idleReclaimMs);
  t.mock.method(Server.prototype, 'listen', function () {
    this.address = () => ({ port: 24780 });
    queueMicrotask(() => this.emit('listening'));
    return this;
  });
  await srv.start();
  function request(route, body) {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    req.method = body ? 'POST' : 'GET';
    req.url = '/typwriter/api/' + route;
    req.headers = { host: '127.0.0.1:24780', 'content-type': 'application/json', 'x-typwriter-token': srv.authToken };
    const res = new EventEmitter();
    res.writeHead = (code) => { res.statusCode = code; return res; };
    res.frames = [];
    res.write = (frame) => { res.frames.push(frame); return false; };
    res.destroy = () => { res.destroyed = true; res.emit('close'); };
    res.done = new Promise((resolve) => {
      res.end = (text) => resolve(text ? JSON.parse(text) : null);
    });
    srv.server.emit('request', req, res);
    return res;
  }
  return { srv, request };
}

function mockPreviewFetch(t) {
  clearPreviewHtmlCache();
  t.after(clearPreviewHtmlCache);
  return t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    text: async () => '<body>ws://127.0.0.1:23625</body>'
  }));
}

test('preview HTML retains the eight most recently used pages and clears even across a pending fetch', async (t) => {
  const fetchPage = mockPreviewFetch(t);
  const page = (i) => preparedPreviewHtml({ host: '127.0.0.1:' + (24000 + i) });
  for (let i = 0; i < 8; i++) await page(i);
  await page(0);
  await page(8);
  await page(0);
  assert.equal(fetchPage.mock.callCount(), 9, 'a hit moved the oldest page to the back');
  await page(1);
  assert.equal(fetchPage.mock.callCount(), 10, 'the ninth page evicted the least recent one');

  const pending = page(9);
  clearPreviewHtmlCache();
  await pending;
  await page(9);
  assert.equal(fetchPage.mock.callCount(), 12, 'an old request cannot repopulate a cleared cache');
  for (const i of [1, 0, 8, 7, 6, 5, 4, 3]) await page(i);
  assert.equal(fetchPage.mock.callCount(), 20);
});

test('offline SSE backlog caps UTF-8 bytes and count, dropping LSP traffic first and replaying in order', async (t) => {
  const { srv, request } = await inMemoryHost(t);
  const checkBytes = () => {
    assert.equal(srv.pendingFrameBytes, srv.pendingFrames.reduce((n, frame) => n + Buffer.byteLength(frame), 0));
    assert.ok(srv.pendingFrameBytes <= 1024 * 1024);
  };
  const large = '中'.repeat(180_000);
  srv.emit('keep', 1);
  srv.emit('typst:lsp:message', large);
  srv.emit('newer', large);
  checkBytes();
  assert.equal(srv.pendingFrames.length, 2);
  assert.match(srv.pendingFrames[0], /^event: keep/);
  assert.ok(srv.pendingFrames[1].startsWith('event: newer'));
  srv.emit('last', large);
  srv.emit('oversize', 'x'.repeat(1024 * 1024));
  checkBytes();
  assert.equal(srv.pendingFrames.length, 1);
  assert.ok(srv.pendingFrames[0].startsWith('event: last'));
  const stream = request('events');
  assert.equal(srv.pendingFrameBytes, 0);
  stream.emit('drain');
  assert.ok(stream.frames[1].startsWith('event: last'));
  stream.destroy();

  for (let i = 0; i <= 500; i++) srv.emit('small', i);
  checkBytes();
  assert.equal(srv.pendingFrames.length, 500);
  assert.equal(srv.pendingFrames[0], 'event: small\ndata: 1\n\n');
  assert.equal(srv.pendingFrames.at(-1), 'event: small\ndata: 500\n\n');
  await srv.close();
  assert.equal(srv.pendingFrameBytes, 0);
});

test('idle reclaim follows the last SSE disconnect, cancels on reconnect or RPC and keeps the host usable', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { srv, request } = await inMemoryHost(t, 50);
  const http = srv.server;
  await srv.setActiveRoot(srv.dataRoot);
  const fetchPage = mockPreviewFetch(t);
  const page = () => preparedPreviewHtml({ host: '127.0.0.1:24000' });
  await page();
  const stops = [
    t.mock.method(srv.lsp, 'stop'),
    t.mock.method(srv.previewServer, 'close'),
    t.mock.method(srv.watcher, 'stop')
  ];
  const counts = () => stops.map((stop) => stop.mock.callCount());
  const killAll = t.mock.method(srv.terminals, 'killAll');
  const closeSessions = t.mock.method(srv.orcaSession, 'close');
  const rpc = () => request('rpc', JSON.stringify({ fn: 'settings:get' })).done;
  const first = request('events');
  const other = request('events');
  first.destroy();
  t.mock.timers.tick(50);
  assert.deepEqual(counts(), [0, 0, 0]);
  other.destroy();
  t.mock.timers.tick(49);
  const back = request('events');
  back.destroy();
  t.mock.timers.tick(1);
  assert.deepEqual(counts(), [0, 0, 0], 'the previous disconnect cannot stop a new session');
  assert.equal((await rpc()).ok, true);
  t.mock.timers.tick(50);
  assert.deepEqual(counts(), [0, 0, 0], 'RPC activity cancels reclaim even without SSE');
  request('events').destroy();
  await srv.dispatch.call('settings:get', []);
  t.mock.timers.tick(50);
  assert.deepEqual(counts(), [0, 0, 0], 'direct RPC activity also cancels reclaim');
  await page();
  assert.equal(fetchPage.mock.callCount(), 1);

  request('events').destroy();
  srv.emit('typst:lsp:message', 'old');
  srv.emit('keep', '中');
  srv.emit('typst:lsp:exit', 0);
  t.mock.timers.tick(49);
  assert.deepEqual(counts(), [0, 0, 0]);
  t.mock.timers.tick(1);
  assert.deepEqual(counts(), [1, 1, 1]);
  assert.deepEqual(srv.pendingFrames, ['event: keep\ndata: "中"\n\n']);
  assert.equal(srv.pendingFrameBytes, Buffer.byteLength(srv.pendingFrames[0]));
  assert.equal(killAll.mock.callCount(), 0);
  assert.equal(closeSessions.mock.callCount(), 0);
  assert.equal(await srv.store.getActiveRoot(), srv.dataRoot);
  assert.equal(srv.server, http);
  assert.equal((await rpc()).ok, true);
  await page();
  assert.equal(fetchPage.mock.callCount(), 2, 'idle reclaim clears cached HTML');

  request('events').destroy();
  await srv.close();
  t.mock.timers.tick(50);
  assert.deepEqual(counts(), [2, 2, 2], 'teardown cancels the remaining timer');
  await page();
  assert.equal(fetchPage.mock.callCount(), 3, 'teardown clears cached HTML');
});

test('an in-flight read still protects services after a write invalidates shared results', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { srv, request } = await inMemoryHost(t, 50);
  const stop = t.mock.method(srv.lsp, 'stop');
  let release;
  srv.dispatch.handlers['fs:read'] = () => new Promise((resolve) => { release = resolve; });
  srv.dispatch.handlers['fs:write'] = () => true;
  const stream = request('events');
  const read = request('rpc', JSON.stringify({ fn: 'fs:read' }));
  await request('rpc', JSON.stringify({ fn: 'fs:write' })).done;
  assert.equal(srv.pendingReads.size, 0);
  stream.destroy();
  t.mock.timers.tick(50);
  assert.equal(stop.mock.callCount(), 0);
  release('done');
  assert.equal((await read.done).value, 'done');
  assert.equal(srv.inFlightReads.size, 0);
});

test('idleReclaimMs zero disables idle cleanup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { srv, request } = await inMemoryHost(t, 0);
  const stop = t.mock.method(srv.lsp, 'stop');
  request('events').destroy();
  t.mock.timers.tick(120_000);
  assert.equal(stop.mock.callCount(), 0);
});

test('PDF saves claim names exclusively, including the last available suffix', async (t) => {
  const { srv, request } = await inMemoryHost(t);
  const save = (body) => request('pdf-save?name=paper.pdf', body);
  const results = await Promise.all(['one', 'two', 'three'].map((body) => save(body).done));
  assert.equal(new Set(results.map((r) => r.path)).size, 3);
  assert.deepEqual(await Promise.all(results.map((r) => readFile(r.path, 'utf8'))), ['one', 'two', 'three']);
  const dir = join(srv.dataRoot, 'exports');
  for (let i = 3; i < 999; i += 12) {
    await Promise.all(Array.from({ length: 12 }, (_, j) => writeFile(join(dir, 'paper (' + (i + j) + ').pdf'), 'existing')));
  }
  const last = await save('last').done;
  assert.equal(last.path, join(dir, 'paper (999).pdf'));
  const full = save('too many');
  const result = await full.done;
  assert.equal(full.statusCode, 409);
  assert.equal(result.saved, false);
  assert.ok(result.error);
  assert.equal(await readFile(last.path, 'utf8'), 'last');
});

test('SSE queues only after a blocked write, resumes in order and evicts only the stalled client', async (t) => {
  const { srv, request } = await inMemoryHost(t);
  srv.emit('before', 1);
  const slow = request('events');
  const other = request('events');
  other.write = (frame) => { other.frames.push(frame); return true; };
  other.emit('drain');
  srv.emit('during', 2);
  assert.deepEqual(slow.frames, [': typwriter events\n\n']);
  assert.equal(slow.listenerCount('drain'), 1);
  slow.emit('drain');
  assert.deepEqual(slow.frames.slice(1), ['event: before\ndata: 1\n\n']);
  slow.emit('drain');
  assert.equal(slow.frames[2], 'event: during\ndata: 2\n\n');
  srv.emit('large', '中'.repeat(180_000));
  assert.equal(srv.clients.size, 2);
  srv.emit('large', '中'.repeat(180_000));
  assert.equal(slow.destroyed, true);
  assert.equal(slow.listenerCount('drain'), 0);
  assert.equal(srv.clients.size, 1);
  assert.equal(srv.pingTimers.size, 1);
  assert.equal(other.frames.length, 4);
  other.destroy();
  assert.equal(srv.pingTimers.size, 0);
});

test('disconnected RPC reads share work with retries, but distinct arguments and writes run separately', async (t) => {
  const { srv, request } = await inMemoryHost(t);
  const rpc = (fn, arg) => request('rpc', JSON.stringify({ fn, args: [arg] }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  srv.dispatch.call = async (fn, [arg]) => {
    calls.push([fn, arg]);
    if (arg === 'slow') await gate;
    if (arg === 'fail') throw new Error('read failed');
    return arg;
  };
  const dropped = rpc('fs:scan', 'slow');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  dropped.destroy();
  const retry = rpc('fs:scan', 'slow');
  assert.equal((await rpc('fs:scan', 'other').done).value, 'other');
  assert.equal(calls.length, 2);
  release();
  assert.equal((await retry.done).value, 'slow');
  assert.equal((await rpc('fs:scan', 'slow').done).value, 'slow');
  assert.equal((await rpc('fs:scan', 'fail').done).ok, false);
  assert.equal(srv.pendingReads.size, 0);
  await Promise.all([rpc('fs:write', 'same').done, rpc('fs:write', 'same').done]);
  assert.equal(calls.length, 6);
});

test('close waits for installer cancellation and disposes both history timers on every start', async (t) => {
  const timeout = t.mock.method(globalThis, 'setTimeout');
  const interval = t.mock.method(globalThis, 'setInterval');
  const clearOnce = t.mock.method(globalThis, 'clearTimeout');
  const clearDaily = t.mock.method(globalThis, 'clearInterval');
  const { srv } = await inMemoryHost(t);
  let cancelled = 0;
  srv.installer.cancel = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    cancelled++;
  };
  for (let i = 1; i <= 2; i++) {
    await srv.start();
    await srv.close();
    assert.equal(cancelled, i);
    const timers = timeout.mock.calls.filter((c) => c.arguments[1] === 60_000);
    const daily = interval.mock.calls.filter((c) => c.arguments[1] === 86_400_000);
    assert.equal(timers.length, i);
    assert.equal(daily.length, i);
    assert.ok(clearOnce.mock.calls.some((c) => c.arguments[0] === timers.at(-1).result));
    assert.ok(clearDaily.mock.calls.some((c) => c.arguments[0] === daily.at(-1).result));
  }
});

test('status shares project walks and tool probes, then refreshes on configuration or install', async (t) => {
  const srv = await newHost(t, 0);
  const root = join(srv.dataRoot, 'paper');
  await mkdir(root);
  await writeFile(join(root, 'main.typ'), '= Title');
  const files = srv.listProjectFiles(root);
  assert.equal(srv.listProjectFiles(root), files);
  assert.equal(await srv.detectMainTypFile(root), 'main.typ');
  assert.deepEqual(await files, ['main.typ']);
  const dirs = t.mock.method(srv.dispatch, 'getExtraBinDirs');
  const pending = srv.probeToolchain();
  assert.equal(srv.probeToolchain(), pending);
  await pending;
  assert.equal(srv.probeToolchain(), pending);
  assert.equal(dirs.mock.callCount(), 1);
  srv.setOrcaToolchainBinDir(root);
  await srv.probeToolchain();
  assert.equal(dirs.mock.callCount(), 2);
  srv.installer.install = async () => ({ ok: true });
  await srv.installToolchain();
  await srv.probeToolchain();
  assert.equal(dirs.mock.callCount(), 3);
});

test('history readMany loads one listing and reads each present snapshot once with bounded concurrency', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'typwriter-history-batch-'));
  t.after(() => removeDir(home));
  const history = new LocalHistory(home, { mergeWindowMs: 0 });
  const file = join(home, 'paper.typ');
  const texts = Array.from({ length: 12 }, (_, i) => i ? 'draft ' + i : '');
  const entries = await Promise.all(texts.map((value) => history.add(file, value)));
  const ids = entries.map((entry) => entry.id);
  const originalRead = fs.readFile;
  let active = 0;
  let peak = 0;
  const dirs = t.mock.method(fs, 'readdir');
  const reads = t.mock.method(fs, 'readFile', async (...args) => {
    active++;
    peak = Math.max(peak, active);
    try {
      return await originalRead(...args);
    } finally {
      active--;
    }
  });
  // LocalHistory imports named functions from the built-in module.
  syncBuiltinESMExports();
  try {
    const missing = ['abcd', '../outside', '__proto__', 1234, null];
    const contents = await history.readMany(file, [...ids, ids[1], ...missing]);
    assert.deepEqual(contents, Object.fromEntries([
      ...ids.map((id, i) => [id, texts[i]]),
      ...missing.map((id) => [id, null])
    ]));
    assert.equal(dirs.mock.callCount(), 1);
    const files = reads.mock.calls.map((call) => basename(call.arguments[0]));
    assert.deepEqual(files.sort(), ['entries.json', ...ids].sort());
    assert.ok(peak > 1 && peak <= 8);
  } finally {
    dirs.mock.restore();
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test('history:readBatch uses the same file key as history:read and confines both paths', async (t) => {
  const { srv, request } = await inMemoryHost(t);
  const root = join(srv.dataRoot, 'paper');
  const file = join(root, 'main.typ');
  await mkdir(root);
  await srv.setActiveRoot(root);
  const rpc = (fn, ...args) => request('rpc', JSON.stringify({ fn, args })).done;
  const { id } = (await rpc('history:add', file, 'chapter one')).value;
  const single = await rpc('history:read', file, id);
  assert.deepEqual(single, { ok: true, value: 'chapter one' });
  const batch = (dir, path) => rpc('history:readBatch', dir, path, [id, 'abcd']);
  assert.deepEqual(await batch(root, file), {
    ok: true, value: { ok: true, contents: { [id]: single.value, abcd: null } }
  });
  for (const result of [await batch(srv.dataRoot, file), await batch(root, join(srv.dataRoot, 'outside.typ'))]) {
    assert.equal(result.ok, false);
    assert.match(result.error, /EACCES/);
  }
  assert.deepEqual(await batch(root, 'main.typ'), await rpc('history:read', 'main.typ', id));
});

test('history rejects oversize saves immediately and orders file updates around global maintenance', async (t) => {
  const srv = await newHost(t, 0);
  const history = new LocalHistory(join(srv.dataRoot, 'History'), { mergeWindowMs: 0, maxFileSize: 4, maxEntries: 24 });
  const a = join(srv.dataRoot, 'a.typ');
  const b = join(srv.dataRoot, 'b.typ');
  const saves = Array.from({ length: 30 }, (_, i) => history.add(a, String(i), undefined, undefined, i));
  const unrelated = history.add(b, 'b');
  const prune = history.prune(31);
  const oversize = history.add(a, '中文');
  assert.equal(await Promise.race([oversize, prune]), null);
  assert.equal(await Promise.race([unrelated, saves.at(-1)]), await unrelated);
  const moved = history.move(a, b, false);
  const afterMove = history.list(b);
  await Promise.all([...saves, prune, moved]);
  assert.deepEqual((await afterMove).map((entry) => entry.timestamp).slice(0, 24), Array.from({ length: 24 }, (_, i) => i + 6));
  assert.equal(await history.usage(), 45);
  assert.deepEqual(await history.list(a), []);
});
