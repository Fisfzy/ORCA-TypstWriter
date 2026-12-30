import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { LspHost } from '../host/lsp.js';
import { Terminals } from '../host/term.js';
import { TinymistInstaller, targetFor } from '../host/tinymist.js';
import { WorkspaceWatcher } from '../host/watch.js';

function mockBuiltin(t, object, name, fn) {
  const mock = t.mock.method(object, name, fn);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return mock;
}

async function tempDir(t) {
  const dir = await files.mkdtemp(join(tmpdir(), 'typwriter-runtime-'));
  t.after(() => files.rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeChild(pid = 12345) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.writes = [];
  child.stdin = Object.assign(new EventEmitter(), {
    write(frame) {
      child.writes.push(JSON.parse(frame.toString().split('\r\n\r\n')[1]));
      return !child.blocked;
    },
    end() {}
  });
  child.kill = (signal) => { child.signal = signal; };
  return child;
}

function startLsp(t, ledger = null) {
  const events = [];
  const host = new LspHost(null, (...args) => events.push(args), null, ledger, { spawn: () => fakeChild() });
  t.after(() => host.stop());
  assert.ok(host.start().ok);
  return { host, events, child: host.child };
}

function frame(message) {
  const json = JSON.stringify(message);
  return Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
}

const init = JSON.stringify({ method: 'initialize', id: 1 });
const initialized = { id: 1, result: { capabilities: {} } };

test('LSP reaps only a matching tinymist start time after ESRCH, preserving inaccessible owners', {
  skip: process.platform === 'win32'
}, async (t) => {
  const ledger = join(await tempDir(t), 'children.json');
  const started = 'Wed Dec 30 10:10:10 2026';
  const entries = [2, 3, 4, 5, 6, 7].map((n) => ({ pid: 1000000 + n, owner: 2000000 + n, started }));
  await files.writeFile(ledger, JSON.stringify([...entries, { pid: -100, owner: 2000007, started }, 123,
    { pid: 1000008, owner: 2000008 }]));
  const killed = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (signal === 0) {
      const code = pid === 2000002 ? 'EPERM' : pid === 2000003 ? 'EINVAL' : 'ESRCH';
      throw Object.assign(new Error(code), { code });
    }
    killed.push([pid, signal]);
  });
  mockBuiltin(t, childProcess, 'execFile', (_exe, argv, _opts, callback) => {
    const pid = Number(argv[argv.indexOf('-p') + 1]);
    if (pid === 1000004) throw new Error('ps unavailable');
    const date = pid === 1000005 ? 'Tue Dec 29 10:10:10 2026' : started;
    const cmd = pid === 1000006 ? '/bin/other lsp' : '/tools with spaces/tinymist lsp';
    queueMicrotask(() => callback(null, `${date} ${cmd}\n`));
  });
  const { child } = startLsp(t, ledger);
  await nextTurn();
  assert.deepEqual(killed, [[1000007, 'SIGKILL']]);
  assert.deepEqual(JSON.parse(await files.readFile(ledger, 'utf8')), [
    ...entries.slice(0, 2), { pid: child.pid, owner: process.pid, started }
  ]);
});

test('LSP discards stale streams and replays a large, fragmented UTF-8 initialize response', (t) => {
  const { host, child: old, events } = startLsp(t);
  host.start('replacement');
  const child = host.child;
  host.send(init);
  host.send('{"method":"queued"}');
  old.stdout.emit('data', frame(initialized));
  old.stderr.emit('data', Buffer.from('stale'));
  old.stdin.emit('error', new Error('late EPIPE'));
  old.emit('close', 1);
  assert.equal(host.stderrTail, '');
  assert.equal(host.initialized, false);
  assert.deepEqual(events, []);

  const large = { jsonrpc: '2.0', id: 1, result: { capabilities: { text: '文'.repeat(70000) } } };
  const data = Buffer.concat([frame(large), frame({ method: 'next' })]);
  for (let offset = 0; offset < data.length; offset += 113) {
    child.stdout.emit('data', data.subarray(offset, offset + 113));
  }
  assert.deepEqual(child.writes.map((w) => w.method), ['initialize', 'initialized', 'queued']);
  assert.deepEqual(events.map(([, body]) => JSON.parse(body)), [large, { method: 'next' }]);
  host.send('{"method":"initialize","id":8}');
  assert.deepEqual(JSON.parse(events.at(-1)[1]), { ...large, id: 8 });
  assert.equal(child.writes.length, 3);
  host.stop();
  assert.equal(host.initResult, null);
  assert.equal(host.initialized, false);
});

test('LSP rejects malformed or oversized frames and starts with a clean parser', (t) => {
  const { host, events } = startLsp(t);
  for (const bad of ['a'.repeat(8193), 'Content-Length: 16777217', 'Content-Length: 0',
    'Content-Length: 3oops', 'Content-Length: 3\r\nContent-Length: 3', 'Other: 123']) {
    const child = host.child;
    child.stdout.emit('data', Buffer.from(bad + '\r\n\r\n'));
    assert.equal(child.signal, 'SIGKILL');
    assert.equal(host.child, null);
    assert.deepEqual(events.splice(0), [['typst:lsp:exit', null]]);
    host.start();
  }
  host.child.stdout.emit('data', frame({ ok: true }));
  assert.deepEqual(events, [['typst:lsp:message', '{"ok":true}']]);
});

test('LSP pauses on each write(false), drains in order and never retries an accepted frame', (t) => {
  const { host, child } = startLsp(t);
  child.blocked = true;
  host.send(init);
  host.send('{"method":"one"}');
  child.stdout.emit('data', frame(initialized));
  host.send('{"method":"two"}');
  assert.equal(child.writes.length, 1);
  child.stdin.emit('drain');
  assert.equal(child.writes.length, 2);
  child.blocked = false;
  child.stdin.emit('drain');
  child.stdin.emit('drain');
  assert.deepEqual(child.writes.map((w) => w.method), ['initialize', 'initialized', 'one', 'two']);
});

test('LSP enforces byte limits before and after the handshake and clears stalled writes', (t) => {
  const { host } = startLsp(t);
  const payload = JSON.stringify({ text: '字'.repeat(1024 * 1024) });
  for (const ready of [false, true]) {
    const child = host.child;
    child.blocked = true;
    host.send(init);
    if (ready) child.stdout.emit('data', frame(initialized));
    for (let i = 0; i < 6; i++) host.send(payload);
    assert.equal(host.child, null);
    assert.equal(child.signal, 'SIGKILL');
    host.start();
    child.stdin.emit('drain');
    assert.deepEqual(host.child.writes, []);
  }
});

test('LSP handles asynchronous stream errors once and ignores stale close/error events', (t) => {
  const { host, events } = startLsp(t);
  for (const stream of ['stdin', 'stdout', 'stderr']) {
    const child = host.child;
    child[stream].emit('error', new Error('EPIPE'));
    child.emit('error', new Error('late'));
    child.emit('close', 1);
    assert.equal(child.signal, 'SIGKILL');
    assert.deepEqual(events.splice(0), [['typst:lsp:exit', null]]);
    host.start();
  }
});

test('replacing a terminal kills a real process group, even if a descendant ignores TERM', {
  skip: process.platform === 'win32', timeout: 6000
}, async (t) => {
  const output = [];
  const terminals = new Terminals((_channel, { data }) => output.push(data), null);
  const id = 'reuse';
  t.after(() => terminals.killAll());
  terminals.spawn({ id, cwd: process.cwd() });
  const old = terminals.sessions.get(id);
  // The background sleep keeps stdout open after the shell exits. Only SIGKILL can stop it early.
  terminals.input({ id, data: "(trap '' TERM; echo ready; exec /bin/sleep 10) & wait\r" });
  const child = old.child;
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  terminals.spawn({ id, cwd: process.cwd() });
  assert.equal(old.child, null);
  assert.notEqual(terminals.sessions.get(id), old);
  child.stdout.emit('data', Buffer.from('stale output'));
  assert.equal(output.includes('stale output'), false);
  await closed;
  assert.equal(terminals.sessions.get(id).child, null);
});

test('interrupt, Ctrl+C and killAll target POSIX groups and ignore late terminal events', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const calls = [];
  const kids = [];
  mockBuiltin(t, childProcess, 'spawn', (_exe, _argv, opts) => {
    assert.equal(opts.detached, true);
    const child = fakeChild(4000 + kids.length);
    kids.push(child);
    return child;
  });
  t.mock.method(process, 'kill', (pid, signal) => {
    if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    calls.push([pid, signal]);
  });
  const terminals = new Terminals(() => {}, null);
  const id = 'one';
  const run = () => terminals.input({ id, data: 'run\r' });
  terminals.spawn({ id });
  run();
  assert.equal(terminals.interrupt({ id }), true);
  run();
  kids[0].emit('error', new Error('late'));
  kids[0].emit('close');
  assert.equal(terminals.sessions.get(id).child, kids[1]);
  terminals.input({ id, data: '\u0003' });
  kids[1].emit('close');
  run();
  terminals.killAll();
  kids[2].emit('close');
  assert.equal(terminals.sessions.size, 0);
  assert.deepEqual(calls, [-4000, -4001, -4002].map((pid) => [pid, 'SIGTERM']));
});

test('Windows terminal cleanup uses taskkill for the complete tree', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const spawn = mockBuiltin(t, childProcess, 'spawn', () => fakeChild());
  const terminals = new Terminals(() => {}, null);
  terminals.spawn({ id: 7 });
  terminals.input({ id: 7, data: 'run\r' });
  terminals.kill({ id: 7 });
  const [shell, kill] = spawn.mock.calls;
  assert.equal(shell.arguments[2].detached, false);
  assert.match(kill.arguments[0], /taskkill\.exe$/i);
  assert.deepEqual(kill.arguments[1], ['/T', '/F', '/PID', '12345']);
});

function fakeWatcher(t, stat) {
  mockBuiltin(t, fs, 'watch', (_root, _opts, change) =>
    Object.assign(new EventEmitter(), { change, close() {} }));
  mockBuiltin(t, files, 'stat', stat);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const batches = [];
  const watcher = new WorkspaceWatcher((_channel, data) => batches.push(data));
  watcher.setRoot(process.cwd());
  t.after(() => watcher.stop());
  return { watcher, batches };
}

test('watcher coalesces before stat, bounds concurrent work and sends all 405 paths', async (t) => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const { watcher, batches } = fakeWatcher(t, async (path) => {
    calls++;
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (path.endsWith('2.typ')) throw new Error('gone');
    return { isDirectory: () => false, birthtimeMs: 1 };
  });
  const { change } = watcher.watcher;
  change('change', '.git/index');
  change('rename', '0.typ');
  for (let i = 0; i < 405; i++) {
    change('change', `${i}.typ`);
    change('change', `${i}.typ`);
  }
  assert.equal(calls, 0);
  t.mock.timers.tick(300);
  await nextTurn();
  assert.equal(calls, 405);
  assert.ok(peak > 1 && peak <= 8);
  assert.deepEqual(batches.map((b) => b.length), [200, 200, 5]);
  assert.equal(new Set(batches.flat().map((change) => change.path)).size, 405);
  assert.deepEqual(batches[0].slice(0, 3).map((change) => change.type), ['added', 'updated', 'deleted']);
});

test('a stopped watcher cannot leak a pending stat into a new watch of the same root', async (t) => {
  let finish;
  const { watcher, batches } = fakeWatcher(t, () => new Promise((resolve) => { finish = resolve; }));
  const old = watcher.watcher;
  old.change('change', 'old.typ');
  t.mock.timers.tick(300);
  watcher.stop();
  watcher.setRoot(process.cwd());
  old.change('change', 'late.typ');
  watcher.watcher.change('change', 'new.typ');
  finish(null);
  await nextTurn();
  t.mock.timers.tick(300);
  finish(null);
  await nextTurn();
  assert.deepEqual(batches, [[{ path: join(process.cwd(), 'new.typ'), type: 'deleted' }]]);
});

const installerOptions = { skip: !targetFor(), timeout: 5000 };

// Return a release API error so each test uses the direct URL, without populating the asset cache.
function mockDownload(t, fetchArchive, curlAvailable = false) {
  let started;
  const downloading = new Promise((resolve) => { started = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('api.github.com')) return { ok: false, status: 503 };
    return fetchArchive(url, options);
  });
  const spawn = mockBuiltin(t, childProcess, 'spawn', (command, args) => {
    assert.equal(command, 'curl');
    const child = fakeChild();
    if (args[0] === '--version') queueMicrotask(() => child.emit('close', curlAvailable ? 0 : 1));
    else if (args.some((a) => String(a).includes('api.github.com'))) queueMicrotask(() => child.emit('close', 22));
    else started({ child, args });
    return child;
  });
  return { spawn, downloading };
}

test('installer cancellation covers the initial probe, is awaitable twice and is a no-op when idle', async (t) => {
  let finish;
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const installer = new TinymistInstaller({
    binDir: await tempDir(t),
    probe: () => new Promise((resolve) => { finish = resolve; })
  });
  const active = installer.install();
  assert.equal(installer.install(), active);
  const cancel = installer.cancel();
  const again = installer.cancel();
  assert.ok(cancel instanceof Promise && again instanceof Promise);
  finish(null);
  await Promise.all([cancel, again]);
  assert.equal(installer.running, null);
  assert.equal((await active).reason, 'cancelled');
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(installer.cancel() instanceof Promise);
});

test('installer cancels the release request without falling back to a download', installerOptions, async (t) => {
  const installer = new TinymistInstaller({ binDir: await tempDir(t) });
  // Simulate curl unavailable so assetsOf() uses fetch and cancellation aborts cleanly.
  const spawn = mockBuiltin(t, childProcess, 'spawn', (_command, args) => {
    const child = fakeChild();
    if (args[0] === '--version') queueMicrotask(() => child.emit('close', 1));
    else throw new Error('unexpected spawn');
    return child;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    void installer.cancel();
    signal.throwIfAborted();
  });
  assert.equal((await installer.install()).reason, 'cancelled');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(spawn.mock.callCount(), 1);
});

test('a signal aborted at download start prevents even the curl probe', installerOptions, async (t) => {
  let callsAtDownloadStart = -1;
  const { spawn } = mockDownload(t, assert.fail);
  const installer = new TinymistInstaller({
    binDir: await tempDir(t),
    emit(_channel, step) {
      if (step.phase === 'download') {
        callsAtDownloadStart = spawn.mock.callCount();
        void installer.cancel();
      }
    }
  });
  assert.equal((await installer.install()).reason, 'cancelled');
  assert.equal(spawn.mock.callCount(), callsAtDownloadStart);
});

test('installer cancel kills curl and waits for close and temporary directory cleanup', installerOptions, async (t) => {
  const { spawn, downloading } = mockDownload(t, assert.fail, true);
  const installer = new TinymistInstaller({ binDir: await tempDir(t) });
  const active = installer.install();
  const { child, args } = await downloading;
  assert.deepEqual(spawn.mock.calls[0].arguments[1], ['--version']);
  const work = dirname(args[args.indexOf('-o') + 1]);
  let settled = false;
  const cancelled = installer.cancel().then(() => { settled = true; });
  await nextTurn();
  assert.equal(child.signal, 'SIGKILL');
  assert.equal(settled, false);
  assert.equal(fs.existsSync(work), true);
  child.emit('close', null);
  await cancelled;
  assert.equal(installer.running, null);
  assert.equal(fs.existsSync(work), false);
  assert.equal((await active).reason, 'cancelled');
});

test('curl has an overall deadline even while progress polling is active', installerOptions, async (t) => {
  const { downloading } = mockDownload(t, assert.fail, true);
  const installer = new TinymistInstaller({ binDir: await tempDir(t) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const active = installer.install();
  const { child } = await downloading;
  t.mock.timers.tick(15 * 60_000);
  assert.equal(child.signal, 'SIGKILL');
  child.emit('close', null);
  assert.match((await active).detail, /curl timed out/);
});

test('fetch pipeline handles a disk error under backpressure and cancels the open response', installerOptions, async (t) => {
  let cancelled = false;
  mockDownload(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65536)); },
    cancel() { cancelled = true; }
  })));
  mockBuiltin(t, fs, 'createWriteStream', () => new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, done) {
      setImmediate(() => done(Object.assign(new Error('full'), { code: 'ENOSPC' })));
    }
  }));
  const installer = new TinymistInstaller({ binDir: await tempDir(t) });
  const result = await installer.install();
  assert.equal(result.reason, 'disk');
  assert.equal(cancelled, true);
  assert.equal(installer.running, null);
});

test('installer cancellation aborts a fetch pipeline mid-body and removes the partial file', installerOptions, async (t) => {
  let cancelled = false;
  mockDownload(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65536)); },
    cancel() { cancelled = true; }
  })));
  const create = fs.createWriteStream;
  const writer = mockBuiltin(t, fs, 'createWriteStream', (...args) => create(...args));
  const installer = new TinymistInstaller({
    binDir: await tempDir(t),
    emit(_channel, step) {
      if (step.phase === 'download' && step.received) void installer.cancel();
    }
  });
  assert.equal((await installer.install()).reason, 'cancelled');
  assert.equal(cancelled, true);
  assert.equal(fs.existsSync(dirname(writer.mock.calls[0].arguments[0])), false);
});

test('a timed-out curl probe falls back to fetch and resumes a partial archive before verification', installerOptions, async (t) => {
  const ranges = [];
  const progress = [];
  const installer = new TinymistInstaller({
    binDir: await tempDir(t),
    emit(_channel, step) { if (step.phase) progress.push(step); }
  });
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    if (url.includes('api.github.com')) return { ok: false, status: 503 };
    ranges.push(headers.range);
    return headers.range
      ? new Response('cd', { status: 206, headers: { 'content-length': '2' } })
      : new Response('ab', { headers: { 'content-length': '4' } });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = fakeChild();
  mockBuiltin(t, childProcess, 'spawn', () => {
    queueMicrotask(() => {
      t.mock.timers.tick(5000);
      child.emit('close', null);
    });
    return child;
  });
  const result = await installer.install();
  assert.equal(child.signal, 'SIGKILL');
  assert.deepEqual(ranges, [undefined, 'bytes=2-']);
  assert.deepEqual(progress.at(-1), { phase: 'verify', tool: 'tinymist', received: 4, total: 4 });
  assert.equal(result.reason, 'checksum', 'the synthetic archive must fail the real checksum check');
});
