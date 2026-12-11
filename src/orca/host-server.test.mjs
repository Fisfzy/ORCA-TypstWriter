import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import test from 'node:test';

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
async function newHost(t, preferredPort) {
  const dataDir = await mkdtemp(join(tmpdir(), 'typwriter-close-host-'));
  const srv = new OrcaTypwriterHostServer({
    dataRoot: dataDir,
    binDir: join(dataDir, 'bin'),
    preferredPort,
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
