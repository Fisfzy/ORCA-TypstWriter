// Toolchain unification, the tinymist installer, the Word doctor and Typst package resolution.
// Every path here is a temp directory: nothing touches ~/.orca-typwriter, the network, or a real install.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { LspHost } from '../host/lsp.js';
import {
  buildToolEnv,
  findExecutable,
  findTinymist,
  resolveToolDirs,
  toolEnv,
  userToolDirs
} from '../host/programs.js';
import { createDispatch, parseTypstPackageSpec, tinymistInfo, typstPackageDirs, typstPackageFiles } from '../host/rpc.js';
import { Store } from '../host/state.js';
import { TINYMIST_VERSION, TinymistInstaller } from '../host/tinymist.js';
import { Terminals } from '../host/term.js';
import { TypstProjectCompiler } from '../host/typst-compile.js';
import { doctor, evaluateDoctorReport, pythonCandidates } from '../host/wordexport.js';
import { OrcaTypwriterHostServer } from './host-server.js';
import { standaloneMcpConfig } from './orca-env.js';
import { createOrcaDispatch } from './orca-rpc.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..', '..');
const WINDOWS = process.platform === 'win32';
const EXE = WINDOWS ? '.exe' : '';
/** Spelled the way Windows spells it, to prove the lookup does not care about the case of the key. */
const PATH_KEY = WINDOWS ? 'Path' : 'PATH';
const PROBE_IDS = [
  'tinymist',
  'typst',
  'pandoc',
  'python',
  'git',
  'latexmk',
  'pdflatex',
  'lualatex',
  'xelatex',
  'biber',
  'bibtex',
  'latexindent',
  'synctex'
];

async function tempDirectory(t, prefix = 'typwriter-toolchain-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in executable: for a lookup an empty file is enough (POSIX also wants the executable bit). */
async function writeProgram(dir, name) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, '');
  if (!WINDOWS) await chmod(file, 0o755);
  return file;
}

/** A process that never does anything, for an LspHost that must not start tinymist. */
function fakeProcess() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdin = Object.assign(new EventEmitter(), { write: () => true, end() {} });
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

/** install() on a platform without a prebuilt tinymist: it got past the "already installed" check and
 *  stopped at the target lookup, before any download. */
async function stopsAtTargetLookup(promise) {
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsupported');
}

/** doctor.py --json prints this and exits 0 on a machine without MathType, Word or pandoc. */
const REPORT_WITH_GAPS = {
  mathType: { dir: null, sdk_dll: null, sdk_bitness: 'unknown', prog_id: null, addin_dotm: null },
  python: { version: '3.13.1', bitness: 64, executable: 'C:\\Python313\\python.exe' },
  word: { registered: false, version: null, addin: false },
  deps: { pywin32: false, lxml: true, 'python-docx': true, PyMuPDF: false },
  interpreters: [],
  tools: { pandoc: null, xelatex: null, tex2word: null }
};

// ---------------------------------------------------------------- tool directories

test('resolveToolDirs orders user dirs, managed, plugin bin and PATH, and forgets a dir once it is removed', async (t) => {
  const base = await tempDirectory(t);
  const managed = join(base, 'managed');
  const user = join(base, 'user tools');
  const stale = join(base, 'stale');
  const sys = join(base, 'sys');
  const pluginBin = join(base, 'no-plugin-bin');
  for (const dir of [managed, user, stale, sys]) await mkdir(dir);
  await writeProgram(user, `pandoc${EXE}`);
  await writeProgram(managed, `pandoc${EXE}`);
  await writeProgram(sys, `pandoc${EXE}`);
  await writeProgram(stale, `typst${EXE}`);
  const env = { [PATH_KEY]: [sys, '', join(base, 'gone')].join(delimiter) };

  const dirs = resolveToolDirs({ binDir: managed, extraDirs: [user, stale], env, pluginBin });
  // user dirs in the order given, then managed, then PATH; a dir that does not exist is not searched
  assert.deepEqual(dirs, [user, stale, managed, sys]);
  assert.equal(findExecutable('pandoc', { dirs }), join(user, `pandoc${EXE}`));
  assert.equal(findExecutable('typst', { binDir: managed, extraDirs: [user, stale], env, pluginBin }), join(stale, `typst${EXE}`));
  assert.equal(findExecutable('nothing-here', { dirs }), null);

  // The dir is removed from the settings: nothing is cached, so the very next lookup no longer sees it.
  const afterRemoval = resolveToolDirs({ binDir: managed, extraDirs: [user], env, pluginBin });
  assert.deepEqual(afterRemoval, [user, managed, sys]);
  assert.equal(findExecutable('typst', { binDir: managed, extraDirs: [user], env, pluginBin }), null);
  assert.equal(findExecutable('pandoc', { dirs: afterRemoval }), join(user, `pandoc${EXE}`));

  // A dir that is on PATH as well is searched once, at its highest-priority place.
  assert.deepEqual(resolveToolDirs({ extraDirs: [sys], env, pluginBin }), [sys]);
  if (WINDOWS) {
    // The same dir spelled twice in different cases is one entry, spelled the way it was configured first.
    assert.deepEqual(resolveToolDirs({ binDir: managed, extraDirs: [user, user.toUpperCase()], env, pluginBin }), [user, managed, sys]);
  }

  // userToolDirs: the Orca dir first, then the workbench's list; blanks, non-strings and repeats dropped.
  assert.deepEqual(userToolDirs({ toolchainBinDir: ' /orca/bin ', toolchainDirs: ['/orca/bin', '', 7, '/b'] }), ['/orca/bin', '/b']);
  assert.deepEqual(userToolDirs(undefined), []);
});

test('buildToolEnv gives children a PATH built from the current tool dirs and leaves process.env alone', async (t) => {
  const base = await tempDirectory(t);
  const managed = join(base, 'managed');
  const user = join(base, 'user');
  const sys = join(base, 'sys');
  for (const dir of [managed, user, sys]) await mkdir(dir);
  const inherited = [sys, '', join(base, 'gone')].join(delimiter);
  const env = { [PATH_KEY]: inherited, KEEP_ME: 'yes' };
  const pathBefore = process.env.PATH;
  const pluginBin = join(base, 'no-plugin-bin');

  const child = buildToolEnv({ binDir: managed, extraDirs: [user], windowsDirs: [sys], env, pluginBin });
  // tool dirs, then the system dirs the host's PATH may lack, then the inherited PATH; no repeats, no blanks
  assert.deepEqual(child.PATH.split(delimiter), [user, managed, sys, join(base, 'gone')]);
  assert.equal(child.KEEP_ME, 'yes');
  // Windows environment blocks are case-insensitive: exactly one spelling of PATH may survive.
  assert.deepEqual(Object.keys(child).filter((k) => k.toUpperCase() === 'PATH'), ['PATH']);
  assert.equal(env[PATH_KEY], inherited);
  assert.deepEqual(Object.keys(env), [PATH_KEY, 'KEEP_ME']);
  assert.equal(process.env.PATH, pathBefore);

  // The legacy wrapper still puts the managed dir first.
  assert.equal(toolEnv(managed, [sys]).PATH.split(delimiter).slice(0, 2).join(delimiter), [managed, sys].join(delimiter));
});

test('findTinymist says where tinymist came from, and only trusts the managed dir when asked', async (t) => {
  const base = await tempDirectory(t);
  const managed = join(base, 'managed');
  const user = join(base, 'user');
  const sys = join(base, 'sys');
  const pluginBin = join(base, 'plugin-bin');
  const managedTm = await writeProgram(managed, `tinymist${EXE}`);
  const userTm = await writeProgram(user, `tinymist${EXE}`);
  const sysTm = await writeProgram(sys, `tinymist${EXE}`);
  const pluginTm = await writeProgram(pluginBin, `tinymist${EXE}`);
  const env = { [PATH_KEY]: sys };

  // A user-configured dir outranks the managed binary; the same dir as the managed one is not "user".
  assert.deepEqual(findTinymist(managed, false, [user]), { command: userTm, source: 'user' });
  assert.deepEqual(findTinymist(managed, false, [managed.toUpperCase()]), { command: managedTm, source: 'managed' });
  assert.deepEqual(findTinymist(managed, false, []), { command: managedTm, source: 'managed' });
  // managedOnly: what the installer asks. "Is the binary I manage there?" — never the user's, never PATH's.
  assert.deepEqual(findTinymist(managed, true, [user]), { command: managedTm, source: 'managed' });
  assert.equal(findTinymist(join(base, 'empty'), true, [user]), null);
  // Without a managed binary: the plugin's own bin/, then PATH.
  assert.deepEqual(findTinymist('', false, [], { env: { PATH: '' }, pluginBin }), { command: pluginTm, source: 'managed' });
  assert.deepEqual(findTinymist('', false, [], { env, pluginBin: '' }), { command: sysTm, source: 'path' });
  assert.equal(findTinymist('', false, [], { env: { PATH: '' }, pluginBin: '' }), null);
  assert.equal(findTinymist(undefined, false, undefined), null);
});

// ---------------------------------------------------------------- installer

/** The probe wiring createDispatch uses: managed-only lookup, versions through tinymistInfo. */
function managedProbe(binDir, probes, run) {
  return () => tinymistInfo(findTinymist(binDir, true), probes, run);
}

test('the installer probe is null while managed tinymist is missing, so install() reaches the download decision', async (t) => {
  const binDir = await tempDirectory(t, 'typwriter-tinymist-');
  const probes = new Map();
  assert.equal(await managedProbe(binDir, probes)(), null);
  assert.equal(tinymistInfo(null, probes), null);
  assert.equal(tinymistInfo({ source: 'managed' }, probes), null);

  const installer = new TinymistInstaller({ binDir, probe: managedProbe(binDir, probes), forget: () => probes.clear() });
  assert.equal((await installer.status()).installed, null);

  // An unsupported platform stops install() at the target lookup, before any download.
  // Before the fix the host's own installer answered { ok: true } here with no command at all,
  // because its probe returned { available: false } — an object, and so "already installed".
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'sunos' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  await stopsAtTargetLookup(installer.install());

  // A probe that answers with an object carrying no command must not pass for "installed" either.
  const bogus = new TinymistInstaller({ binDir, probe: async () => ({ available: false }) });
  await stopsAtTargetLookup(bogus.install());
});

test('a managed tinymist that runs probes to its versions once, and status() and install() report it', async (t) => {
  const binDir = await tempDirectory(t, 'typwriter-tinymist-');
  const command = await writeProgram(binDir, `tinymist${EXE}`);
  const probes = new Map();
  let runs = 0;
  const run = async () => {
    runs += 1;
    return 'tinymist \nBuild Git Describe:  v0.15.12\nTypst Version:       0.15.1\n';
  };
  const expected = { command, version: '0.15.12', typstVersion: '0.15.1', source: 'managed' };
  assert.deepEqual(await managedProbe(binDir, probes, run)(), expected);
  assert.deepEqual(await managedProbe(binDir, probes, run)(), expected);
  assert.equal(runs, 1, '--version runs once per command');

  const installer = new TinymistInstaller({ binDir, probe: managedProbe(binDir, probes, run), forget: () => probes.clear() });
  assert.deepEqual(await installer.status(), { pinned: TINYMIST_VERSION, supported: true, installed: { command, version: '0.15.12', typstVersion: '0.15.1' }, step: null });
  // Present and runnable: install() is right to answer at once.
  assert.deepEqual(await installer.install(), { ok: true, command, version: '0.15.12', typstVersion: '0.15.1' });

  // A binary that cannot be run is "not installed", and even that answer is cached until forget().
  const failing = new Map();
  let attempts = 0;
  const fail = async () => {
    attempts += 1;
    throw new Error('not a valid Win32 application');
  };
  assert.equal(await tinymistInfo({ command, source: 'managed' }, failing, fail), null);
  assert.equal(await tinymistInfo({ command, source: 'managed' }, failing, fail), null);
  assert.equal(attempts, 1);
  failing.clear();
  await tinymistInfo({ command, source: 'managed' }, failing, fail);
  assert.equal(attempts, 2);
});

test('remove() deletes the managed binaries, lets the host stop the running LSP first, and names what it could not delete', async (t) => {
  const binDir = await tempDirectory(t, 'typwriter-tinymist-');
  await writeProgram(binDir, `tinymist${EXE}`);
  await writeProgram(binDir, `typst${EXE}`);
  const calls = [];
  const installer = new TinymistInstaller({
    binDir,
    probe: async () => null,
    forget: () => calls.push('forget'),
    beforeRemove: () => calls.push('beforeRemove')
  });

  assert.deepEqual(await installer.remove(), { ok: true });
  // Windows cannot delete a running exe: the host's hook runs before anything is touched.
  assert.deepEqual(calls, ['beforeRemove', 'forget']);
  assert.deepEqual(await readdir(binDir), []);

  // Something still at that path afterwards is reported, not swallowed.
  await mkdir(join(binDir, `typst${EXE}`));
  await writeFile(join(binDir, `typst${EXE}`, 'held'), '');
  const failed = await installer.remove();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'disk');
  assert.match(failed.detail, /typst/);
});

test('the host has one tinymist installer behind both install entry points, and never mutates process.env.PATH', async (t) => {
  const dataRoot = await tempDirectory(t, 'typwriter-host-');
  const binDir = join(dataRoot, 'bin');
  const userDir = join(dataRoot, 'user-tools');
  const pathBefore = process.env.PATH;
  const srv = new OrcaTypwriterHostServer({ dataRoot, binDir, preferredPort: 0, locale: 'en-US' });
  t.after(() => srv.close());

  // Not a second instance with a probe of its own: the very object the dispatch made.
  assert.equal(srv.installer, srv.dispatch.tinymistInstaller);
  assert.equal(srv.dispatch.tinymistInstaller.forget, srv.dispatch.invalidateToolchainCache);

  assert.deepEqual(await srv.dispatch.call('typst:tinymist:status', []), {
    pinned: TINYMIST_VERSION,
    supported: true,
    installed: null,
    step: null
  });

  // Both entry points now reach the download decision instead of reporting an install that never happened.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'sunos' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  await stopsAtTargetLookup(srv.dispatch.call('typst:tinymist:install', []));
  await stopsAtTargetLookup(srv.installToolchain());

  // Tool dirs come and go; the host process's PATH is not where they are kept.
  srv.setOrcaToolchainBinDir(userDir);
  srv.applyCustomBinDirs([userDir]);
  assert.deepEqual(await srv.dispatch.getExtraBinDirs(), [userDir]);
  srv.setOrcaToolchainBinDir('');
  assert.deepEqual(await srv.dispatch.getExtraBinDirs(), []);
  assert.equal(process.env.PATH, pathBefore);
});

test('toolchain probes follow the tool dirs, and invalidateToolchainCache() drops the cached answers', async (t) => {
  const dataRoot = await tempDirectory(t, 'typwriter-host-');
  const binDir = join(dataRoot, 'bin');
  const userDir = join(dataRoot, 'user-tools');
  const srv = new OrcaTypwriterHostServer({ dataRoot, binDir, preferredPort: 0, locale: 'en-US' });
  t.after(() => srv.close());
  const call = (fn, args = []) => srv.dispatch.call(fn, args);
  const probeOf = async (id) => (await call('toolchain:probe')).find((p) => p.id === id);

  // Every tool the Preferences page, the Word export and the MCP server look for is probed.
  const first = await call('toolchain:probe');
  assert.deepEqual([...first.map((p) => p.id)].sort(), [...PROBE_IDS].sort());
  assert.ok(first.every((p) => typeof p.found === 'boolean' && typeof p.command === 'string'));

  const userPandoc = await writeProgram(userDir, `pandoc${EXE}`);
  srv.setOrcaToolchainBinDir(userDir);
  assert.deepEqual(await probeOf('pandoc'), { id: 'pandoc', found: true, command: userPandoc, detail: userPandoc });

  // Cached for ten minutes: the answer outlives the file, as long as nothing says the toolchain changed.
  await rm(userPandoc);
  assert.equal((await probeOf('pandoc')).command, userPandoc);
  await call('settings:set', [{ editorFontSize: 14 }]);
  assert.equal((await probeOf('pandoc')).command, userPandoc);

  // ...until the cache is dropped.
  await srv.dispatch.invalidateToolchainCache();
  const fresh = await probeOf('pandoc');
  assert.notEqual(fresh.command, userPandoc);
  assert.equal(fresh.found, fresh.command !== 'pandoc');

  // The cache also follows the tool dirs by itself: a dir saved or removed in the settings takes effect at once.
  await writeProgram(userDir, `pandoc${EXE}`);
  srv.setOrcaToolchainBinDir('');
  await call('settings:set', [{ toolchainDirs: [userDir] }]);
  assert.equal((await probeOf('pandoc')).command, userPandoc);
  assert.deepEqual(await srv.dispatch.getExtraBinDirs(), [userDir]);
  await rm(userPandoc);
  await call('settings:set', [{ toolchainDirs: [] }]);
  assert.notEqual((await probeOf('pandoc')).command, userPandoc);
  assert.deepEqual(await srv.dispatch.getExtraBinDirs(), []);

  // `refresh` re-probes too, and the host status uses the same resolution for tinymist and typst.
  await call('settings:set', [{ toolchainDirs: [userDir] }]);
  await writeProgram(userDir, `pandoc${EXE}`);
  assert.equal((await call('toolchain:probe', [{ refresh: true }])).find((p) => p.id === 'pandoc').command, userPandoc);
  const userTinymist = await writeProgram(userDir, `tinymist${EXE}`);
  const userTypst = await writeProgram(userDir, `typst${EXE}`);
  const toolchain = await srv.probeToolchain();
  assert.deepEqual(toolchain.tinymist, { available: true, path: userTinymist, source: 'user', version: null });
  assert.deepEqual(toolchain.typst, { available: true, path: userTypst, version: null });
});

// ---------------------------------------------------------------- LSP, terminals, compiler

test('LspHost resolves the tool dirs at start, keeps a running server across invalidate(), and restarts cleanly on request', async (t) => {
  const managed = await tempDirectory(t, 'typwriter-lsp-managed-');
  const user = await tempDirectory(t, 'typwriter-lsp-user-');
  await writeProgram(managed, `tinymist${EXE}`);
  await writeProgram(user, `tinymist${EXE}`);
  const spawned = [];
  const events = [];
  let extraDirs = [];
  const lsp = new LspHost(
    managed,
    (channel, payload) => events.push([channel, payload]),
    null,
    null,
    {
      getExtraDirs: () => extraDirs,
      spawn: (exe, args, opts) => {
        const child = fakeProcess();
        spawned.push({ exe, args, opts, child });
        return child;
      }
    }
  );
  t.after(() => lsp.stop());

  const started = lsp.start('/paper');
  assert.deepEqual([started.ok, started.reused, started.command], [true, undefined, join(managed, `tinymist${EXE}`)]);
  assert.deepEqual(spawned[0].args, ['lsp']);
  assert.equal(spawned[0].opts.env.PATH.split(delimiter)[0], managed);
  // Same root, live server: reused, nothing else is started (the renderer restarts it on purpose otherwise).
  assert.deepEqual(lsp.start('/paper'), { ok: true, command: join(managed, `tinymist${EXE}`), reused: true });
  assert.equal(spawned.length, 1);

  // The tool dirs change while the server runs: it is left alone, with its session intact…
  extraDirs = [user];
  lsp.invalidate();
  assert.equal(spawned.length, 1);
  assert.deepEqual(events, []);
  assert.equal(lsp.restartIfRunning().restarted, true);

  // …and what runs now is the user's tinymist, started once, with the renderer told exactly once.
  assert.equal(spawned.length, 2);
  assert.deepEqual([spawned[1].exe, spawned[1].opts.env.PATH.split(delimiter)[0]], [join(user, `tinymist${EXE}`), user]);
  assert.equal(events.filter(([channel]) => channel === 'typst:lsp:exit').length, 1);
  assert.deepEqual(events[0], ['typst:lsp:exit', null]);
  assert.equal(spawned[0].child.killed, true);
  // The renderer rebuilds its session and finds the fresh server.
  assert.deepEqual(lsp.start('/paper'), { ok: true, command: join(user, `tinymist${EXE}`), reused: true });
  assert.equal(spawned.length, 2);

  // A stale server that reports its exit late does not take the new one down with it.
  const exits = events.filter(([channel]) => channel === 'typst:lsp:exit').length;
  spawned[0].child.emit('close', 1);
  spawned[0].child.emit('error', new Error('spawn ENOENT'));
  assert.equal(events.filter(([channel]) => channel === 'typst:lsp:exit').length, exits);
  assert.ok(lsp.child);

  // invalidate() while nothing extra changes: the next start() for the same root swaps the server rather than reusing it.
  lsp.invalidate();
  const swapped = lsp.start('/paper');
  assert.equal(swapped.reused, undefined);
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].child.killed, false);

  // Only the server started from the given dir is stopped (the installer's beforeRemove).
  assert.equal(lsp.stopIfRunningFrom(managed), false);
  assert.ok(lsp.child);
  assert.equal(lsp.stopIfRunningFrom(user), true);
  assert.equal(lsp.child, null);
  assert.equal(events.filter(([channel]) => channel === 'typst:lsp:exit').length, exits + 1);
  assert.equal(lsp.stopIfRunningFrom(user), false);

  // Nothing running: a restart has nothing to do.
  assert.deepEqual(lsp.restartIfRunning(), { restarted: false, root: '/paper' });
  assert.equal(spawned.length, 3);

  // Settings that cannot be read must not keep the LSP from starting: it falls back to the managed dirs.
  const resilient = new LspHost(managed, () => {}, null, null, {
    getExtraDirs: () => {
      throw new Error('settings unreadable');
    },
    spawn: () => fakeProcess()
  });
  t.after(() => resilient.stop());
  assert.equal(resilient.start('/paper').command, join(managed, `tinymist${EXE}`));
});

test('terminals build their PATH from the tool dirs at the moment each command runs', { timeout: 60_000 }, async (t) => {
  const managed = await tempDirectory(t, 'typwriter-term-managed-');
  const user = await tempDirectory(t, 'typwriter-term-user-');
  const chunks = [];
  let extraDirs = [user];
  const terminals = new Terminals(
    (_channel, payload) => chunks.push(payload.data),
    managed,
    { getExtraDirs: () => extraDirs }
  );
  t.after(() => terminals.killAll());
  const shell = terminals.shell.name;
  const printPath = shell === 'powershell' ? 'Write-Output $env:PATH' : shell === 'cmd' ? 'echo %PATH%' : 'echo $PATH';

  const run = async (id) => {
    terminals.spawn({ id });
    terminals.input({ id, data: `${printPath}\r` });
    const deadline = Date.now() + 30_000;
    while (terminals.sessions.get(id)?.child && Date.now() < deadline) {
      await new Promise((wake) => setTimeout(wake, 50));
    }
    return chunks.splice(0).join('').split(/\r?\n/).map((line) => line.trim());
  };

  const withUser = await run('t1');
  assert.ok(withUser.some((line) => line.startsWith(user)), `PATH should start with the user dir: ${withUser.join(' | ')}`);

  // The user dir is removed from the settings: the next command no longer sees it.
  extraDirs = [];
  const withoutUser = await run('t2');
  assert.ok(withoutUser.some((line) => line.startsWith(managed)), `PATH should start with the managed dir: ${withoutUser.join(' | ')}`);
  assert.equal(withoutUser.some((line) => line.startsWith(user)), false);
});

test('TypstProjectCompiler reads the toolchain dirs from the store, or its own source, each time it compiles', async (t) => {
  const root = await tempDirectory(t, 'typwriter-compile-');
  await writeFile(join(root, 'main.typ'), '= Hi\n');

  const fromStore = new TypstProjectCompiler({
    binDir: join(root, 'none'),
    logger: null,
    store: { state: { settings: { toolchainDirs: ['/from-store/a', '/from-store/b', ''] } } }
  });
  assert.deepEqual(fromStore.getExtraDirs(), ['/from-store/a', '/from-store/b']);
  const own = new TypstProjectCompiler({ binDir: join(root, 'none'), logger: null, store: {}, getExtraDirs: () => ['/own'] });
  assert.deepEqual(own.getExtraDirs(), ['/own']);

  // No tinymist anywhere and a settings source that throws: a clean "unsupported" answer, never a crash.
  const before = process.env.PATH;
  process.env.PATH = join(root, 'no-programs-here');
  t.after(() => {
    process.env.PATH = before;
  });
  const broken = new TypstProjectCompiler({
    binDir: join(root, 'none'),
    logger: null,
    store: {},
    getExtraDirs: () => {
      throw new Error('settings unreadable');
    }
  });
  const result = await broken.compile(root, { saved: join(root, 'main.typ') });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'unsupported');
  assert.equal(typeof result.ms, 'number');
});

// ---------------------------------------------------------------- Word doctor

test('evaluateDoctorReport computes blocked and per-item checks from a report whose doctor run exited 0', () => {
  // doctor.py --json returned this with exit code 0: the old `blocked: exitCode !== 0` read it as "ready".
  const verdict = evaluateDoctorReport(REPORT_WITH_GAPS);
  assert.equal(verdict.blocked, true);
  assert.deepEqual(
    verdict.checks.map((c) => `${c.id}:${c.ok ? 'ok' : 'missing'}`),
    [
      'mathType.dir:missing',
      'mathType.prog_id:missing',
      'mathType.addin_dotm:missing',
      'word.registered:missing',
      'word.addin:missing',
      'deps.lxml:ok',
      'deps.python-docx:ok',
      'deps.pywin32:missing',
      'tools.pandoc:missing'
    ]
  );
  assert.deepEqual(verdict.blockers.map((b) => b.id), [
    'mathType.dir',
    'mathType.prog_id',
    'mathType.addin_dotm',
    'word.registered',
    'word.addin',
    'deps.pywin32',
    'tools.pandoc'
  ]);
  assert.match(verdict.blockers.find((b) => b.id === 'tools.pandoc').message, /pandoc/);
  // PyMuPDF is optional: it is not one of the checks.

  // Everything in place: not blocked, with what was found as the detail.
  const READY = {
    mathType: { dir: 'D:\\MathType', prog_id: '"D:\\MathType\\MathType.exe"', addin_dotm: 'D:\\MathType\\Office Support\\64\\MathType Commands 2016.dotm' },
    word: { registered: true, version: 'Word.Application.16', addin: true, startup_dir: 'C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Word\\STARTUP' },
    deps: { pywin32: true, lxml: true, 'python-docx': true, PyMuPDF: false },
    interpreters: [{ path: 'C:\\Python313\\python.exe', ready: true }],
    tools: { pandoc: 'pandoc.EXE 3.6.4' }
  };
  const ready = evaluateDoctorReport(READY);
  assert.equal(ready.blocked, false);
  assert.deepEqual(ready.blockers, []);
  assert.equal(ready.checks.filter((c) => c.ok).length, 9);
  assert.equal(ready.checks.find((c) => c.id === 'tools.pandoc').detail, 'pandoc.EXE 3.6.4');
  assert.equal(ready.checks.find((c) => c.id === 'mathType.addin_dotm').detail, 'MathType Commands 2016.dotm');

  // pywin32 missing in the current interpreter, but another one can run the pipeline: not blocked, and it says which.
  const otherPython = evaluateDoctorReport({
    ...REPORT_WITH_GAPS,
    deps: { ...REPORT_WITH_GAPS.deps, pywin32: false },
    interpreters: [{ path: 'C:\\Python311\\python.exe', ready: true, pywin32: true }]
  });
  assert.equal(otherPython.checks.find((c) => c.id === 'deps.pywin32').ok, true);
  assert.equal(otherPython.checks.find((c) => c.id === 'deps.pywin32').detail, 'C:\\Python311\\python.exe');
  // An interpreter that only has pywin32 is not "ready": it cannot run the pipeline by itself.
  const halfReady = evaluateDoctorReport({ ...REPORT_WITH_GAPS, interpreters: [{ path: 'C:\\Python311\\python.exe', ready: false, pywin32: true }] });
  assert.equal(halfReady.checks.find((c) => c.id === 'deps.pywin32').ok, false);

  // The add-in hint names the template to copy and the folder to copy it to.
  const noAddin = evaluateDoctorReport({ ...READY, word: { ...READY.word, addin: false } });
  assert.equal(noAddin.blocked, true);
  assert.match(noAddin.blockers[0].message, /MathType Commands 2016\.dotm.*STARTUP/);

  // A missing or malformed report is "blocked", not a crash.
  for (const bad of [null, undefined, 'nope', 7, []]) {
    const v = evaluateDoctorReport(bad);
    assert.equal(v.blocked, true);
    assert.equal(v.checks.length, 9);
  }
});

test('doctor() runs Python without a shell, moves on to the next interpreter when one fails, and puts the tool dirs first on PATH', async (t) => {
  const tools = await tempDirectory(t, 'typwriter-python-');
  const sys = await tempDirectory(t, 'typwriter-python-sys-');
  // Windows: python, python3, then the py launcher; POSIX: python3, then python.
  for (const name of WINDOWS ? ['python.exe', 'py.exe'] : ['python', 'python3']) await writeProgram(tools, name);
  const candidates = pythonCandidates({ extraDirs: [tools], env: { [PATH_KEY]: sys } });
  const expected = WINDOWS
    ? [
        { command: join(tools, 'python.exe'), args: [] },
        { command: join(tools, 'py.exe'), args: ['-3'] }
      ]
    : [
        { command: join(tools, 'python3'), args: [] },
        { command: join(tools, 'python'), args: [] }
      ];
  assert.deepEqual(candidates, expected);
  // Nothing to be found: the bare name is kept so that the real spawn reports why.
  assert.deepEqual(pythonCandidates({ env: { [PATH_KEY]: sys } }), [{ command: 'python', args: [] }]);

  const calls = [];
  const result = await doctor({
    extraDirs: [tools],
    env: { [PATH_KEY]: sys },
    spawn: (command, args, opts) => {
      const child = fakeProcess();
      calls.push({ command, args, opts });
      const first = calls.length === 1;
      setImmediate(() => {
        if (first) {
          // The Microsoft Store stand-in for python.exe: starts, then exits 9009.
          child.stderr.emit('data', Buffer.from('Python was not found; run without arguments to install from the Microsoft Store'));
          child.emit('close', 9009);
        } else {
          child.stdout.emit('data', Buffer.from(JSON.stringify(REPORT_WITH_GAPS)));
          child.emit('close', 0);
        }
      });
      return child;
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.blocked, true);
  assert.equal(result.checks.length, 9);
  assert.deepEqual(result.blockers.map((b) => b.id), evaluateDoctorReport(REPORT_WITH_GAPS).blockers.map((b) => b.id));
  assert.deepEqual(result.python, WINDOWS ? { command: join(tools, 'py.exe'), args: ['-3'] } : { command: join(tools, 'python'), args: [] });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.opts.shell, undefined, 'no shell: the arguments go to the interpreter as they are');
    assert.equal(call.opts.cwd, join(PLUGIN_ROOT, 'vendor', 'L2Word'));
    assert.equal(call.opts.env.PATH.split(delimiter)[0], tools, 'the configured tool dirs come before PATH');
  }
  const last = calls[calls.length - 1];
  assert.deepEqual(last.args, [...(WINDOWS ? ['-3'] : []), 'scripts/doctor.py', '--json']);
});

test('every Python failing is reported as a failure to run, not as a ready environment', async (t) => {
  const tools = await tempDirectory(t, 'typwriter-python-');
  await writeProgram(tools, `python${EXE}`);
  let attempts = 0;
  const result = await doctor({
    extraDirs: [tools],
    env: { [PATH_KEY]: '' },
    spawn: () => {
      attempts += 1;
      const child = fakeProcess();
      setImmediate(() => child.emit('close', 2));
      return child;
    }
  });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, undefined);
  assert.equal(result.checks, undefined);
  assert.ok(result.error, 'the last attempt explains what went wrong');
  assert.equal(attempts, 1);
});

// ---------------------------------------------------------------- Typst packages

test('typst:packageFiles reads a package from the cache and refuses anything that could leave it', async (t) => {
  const root = await tempDirectory(t, 'typwriter-packages-');
  const pkg = join(root, 'preview', 'cetz', '0.3.4');
  await mkdir(join(pkg, 'src'), { recursive: true });
  const manifest = 'package = { name = "cetz", version = "0.3.4", entrypoint = "lib.typ" }\n';
  const lib = '#import "src/canvas.typ": *\n';
  const canvas = '#let canvas(..args) = {}\n';
  await writeFile(join(pkg, 'typst.toml'), manifest);
  await writeFile(join(pkg, 'lib.typ'), lib);
  await writeFile(join(pkg, 'src', 'canvas.typ'), canvas);
  await writeFile(join(pkg, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(pkg, 'LICENSE'), 'MIT');
  const expected = { 'typst.toml': manifest, 'lib.typ': lib, 'src/canvas.typ': canvas };
  // TYPST_PACKAGE_CACHE_PATH is typst's own override; it is read when the call is made. HOME points
  // nowhere, so the default cache dirs of whoever runs the test are never consulted.
  const env = { TYPST_PACKAGE_CACHE_PATH: root, HOME: join(root, 'home') };

  assert.deepEqual(await typstPackageFiles('@preview/cetz:0.3.4', env), expected);
  assert.equal(await typstPackageFiles('@preview/cetz:0.9.9', env), null, 'a version that is not cached');
  assert.equal(await typstPackageFiles('@preview/not-installed:0.3.4', env), null);

  // Through the RPC channel the workbench calls, over the host's HTTP API.
  const dataRoot = await tempDirectory(t, 'typwriter-packages-host-');
  const srv = new OrcaTypwriterHostServer({ dataRoot, binDir: join(dataRoot, 'bin'), preferredPort: 0, locale: 'en-US' });
  const previous = process.env.TYPST_PACKAGE_CACHE_PATH;
  process.env.TYPST_PACKAGE_CACHE_PATH = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.TYPST_PACKAGE_CACHE_PATH;
    else process.env.TYPST_PACKAGE_CACHE_PATH = previous;
    await srv.close();
  });
  assert.deepEqual(await srv.dispatch.call('typst:packageFiles', ['@preview/cetz:0.3.4']), expected);
  const info = await srv.start();
  const reply = await fetch(`${info.baseUrl}/typwriter/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-typwriter-token': srv.authToken },
    body: JSON.stringify({ fn: 'typst:packageFiles', args: ['@preview/cetz:0.3.4'] })
  });
  assert.equal(reply.status, 200);
  assert.deepEqual((await reply.json()).value, expected);

  // Traversal and malformed specs never reach the disk.
  for (const bad of [
    '@preview/../../etc:1.0.0',
    '@preview/..:1.0.0',
    '@../cetz:0.3.4',
    '@preview/cetz/..:0.3.4',
    '@preview/cetz:0.3.4/..',
    '@preview/cetz:0.3.4\\..',
    '@preview/C:\\etc:0.3.4',
    '@preview/cetz:0.3',
    '@preview/cetz:*',
    '@preview/./cetz:0.3.4',
    'preview/cetz:0.3.4',
    '',
    null,
    undefined,
    42,
    {}
  ]) {
    assert.equal(parseTypstPackageSpec(bad), null, `spec parsed: ${String(bad)}`);
    assert.equal(await typstPackageFiles(bad, env), null, `files returned for: ${String(bad)}`);
    assert.equal(await srv.dispatch.call('typst:packageFiles', [bad]), null);
  }
  // The surrounding whitespace is harmless, the rest of the spec is not.
  assert.deepEqual(await typstPackageFiles(' @preview/cetz:0.3.4 ', env), expected);

  // A package dir that is a link to somewhere else is not followed: the cache root is the boundary.
  const outside = await tempDirectory(t, 'typwriter-outside-');
  await mkdir(join(outside, '0.1.0'));
  await writeFile(join(outside, '0.1.0', 'typst.toml'), 'package = { name = "secret" }\n');
  await mkdir(join(root, 'preview', 'linked'));
  await symlink(join(outside, '0.1.0'), join(root, 'preview', 'linked', '0.1.0'), WINDOWS ? 'junction' : 'dir');
  assert.equal(await typstPackageFiles('@preview/linked:0.1.0', env), null);
  assert.equal(typstPackageDirs(env)[0], root);
});

test('typstPackageDirs covers typst cache and data dirs, with TYPST_PACKAGE_CACHE_PATH first', () => {
  const dirs = typstPackageDirs({ LOCALAPPDATA: '/local', APPDATA: '/roaming', HOME: '/home/u' });
  assert.deepEqual(dirs, [
    join('/local', 'typst', 'packages'),
    join('/roaming', 'typst', 'packages'),
    join('/home/u', 'Library', 'Caches', 'typst', 'packages'),
    join('/home/u', 'Library', 'Application Support', 'typst', 'packages'),
    join('/home/u', '.cache', 'typst', 'packages'),
    join('/home/u', '.local', 'share', 'typst', 'packages')
  ]);
  // XDG locations are searched too, and a dir that is listed twice appears once.
  const xdg = typstPackageDirs({ HOME: '/home/u', XDG_CACHE_HOME: '/xcache', XDG_DATA_HOME: '/xdata' });
  assert.deepEqual(xdg, [
    join('/home/u', 'Library', 'Caches', 'typst', 'packages'),
    join('/home/u', 'Library', 'Application Support', 'typst', 'packages'),
    join('/xcache', 'typst', 'packages'),
    join('/xdata', 'typst', 'packages'),
    join('/home/u', '.cache', 'typst', 'packages'),
    join('/home/u', '.local', 'share', 'typst', 'packages')
  ]);
  // The env overrides come first; a list of dirs is split on the platform separator.
  assert.deepEqual(typstPackageDirs({ HOME: '/home/u', TYPST_PACKAGE_CACHE_PATH: ['/p1', '', '/p2'].join(delimiter) }).slice(0, 2), ['/p1', '/p2']);
});

// ---------------------------------------------------------------- dispatch with a bare store

test('createDispatch reports the tool dirs that are configured and survives a host that passes no LSP or terminals', async (t) => {
  const dataRoot = await tempDirectory(t, 'typwriter-dispatch-');
  const store = new Store(dataRoot);
  await store.setSettings({ toolchainDirs: ['/from-store'] });
  const dispatch = createDispatch({ store, terminals: {}, lsp: {}, acp: {}, binDir: join(dataRoot, 'bin') });
  // No Orca dir source yet: the workbench's own list.
  assert.deepEqual(await dispatch.getExtraBinDirs(), ['/from-store']);
  dispatch.setOrcaToolchainBinDirSource(() => '/from-orca');
  assert.deepEqual(await dispatch.getExtraBinDirs(), ['/from-orca', '/from-store']);
  dispatch.setOrcaToolchainBinDirSource(() => {
    throw new Error('host gone');
  });
  assert.deepEqual(await dispatch.getExtraBinDirs(), ['/from-store']);
  // Invalidating with nothing behind the LSP slot is harmless.
  dispatch.invalidateToolchainCache();
  assert.equal(await dispatch.call('typst:packageFiles', ['@preview/typwriter-no-such-package:0.0.0']), null);
  assert.ok(Array.isArray(await dispatch.call('toolchain:probe', [])));
});

// ---------------------------------------------------------------- MCP server

test('enabling Typwriter never registers an MCP server across Orca workspaces', async () => {
  const manifest = JSON.parse(await readFile(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8'));
  assert.equal(Object.hasOwn(manifest.contributes, 'mcpServers'), false);
});

test('manual MCP setup prefers Node and resolves a standalone binary when hosted in Electron', async (t) => {
  const bin = await tempDirectory(t, 'typwriter node bin ');
  const node = await writeProgram(bin, `node${EXE}`);
  const execPath = join(bin, `Orca${EXE}`);
  assert.equal(standaloneMcpConfig(PLUGIN_ROOT, { execPath: node, path: '' }).command, node);
  assert.equal(standaloneMcpConfig(PLUGIN_ROOT, { execPath, path: bin }).command, node);
  assert.equal(standaloneMcpConfig(PLUGIN_ROOT, { execPath, path: '.' }), null);
});

test('manual MCP config initializes and lists tools from an unrelated cwd, then exits on EOF', async (t) => {
  const { version } = JSON.parse(await readFile(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const cwd = await tempDirectory(t, 'unrelated workspace ');
  const stateDir = await tempDirectory(t, 'typwriter-mcp-');
  const { command, args } = standaloneMcpConfig(PLUGIN_ROOT);
  assert.ok(isAbsolute(command));
  assert.deepEqual(args, [join(PLUGIN_ROOT, 'src', 'mcp', 'server.mjs')]);
  const messages = [
    {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'typwriter-test', version: '0' } }
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' }
  ];
  const child = spawnSync(command, args, {
    cwd,
    env: { ...process.env, TYPWRITER_STATE_DIR: stateDir, TYPWRITER_PLUGIN_ROOT: undefined },
    input: messages.map((message) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join(''),
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(replies.map((reply) => reply.id), [1, 2]);
  assert.deepEqual(replies[0].result.serverInfo, { name: 'typwriter', version });
  assert.ok(replies[1].result.tools.some((tool) => tool.name === 'typwriter_status'));
  assert.deepEqual(await readdir(stateDir), [], 'startup and discovery write no state');
  assert.deepEqual(await readdir(cwd), []);
});

test('createOrcaDispatch invalidates probe caches on settings:set even when firstDir is unchanged', async (t) => {
  const dataRoot = await tempDirectory(t, 'typwriter-orca-rpc-');
  const binDir = join(dataRoot, 'bin');
  const firstDir = join(dataRoot, 'tools-1');
  const secondDir = join(dataRoot, 'tools-2');
  await mkdir(firstDir, { recursive: true });
  await mkdir(secondDir, { recursive: true });
  const store = new Store(dataRoot);
  const toolchainChanges = [];
  const dispatch = createOrcaDispatch({
    store,
    terminals: {},
    lsp: {},
    acp: {},
    appDir: join(PLUGIN_ROOT, 'app'),
    binDir,
    allowedRoots: () => [dataRoot],
    orcaSession: { getInstalledAgentsMap: () => ({}), modelInfo: () => ({}), selectModel: async () => ({ selected: {} }) },
    orcaEnv: {},
    onToolchainDirChange: (dir) => toolchainChanges.push(dir)
  });

  const pandoc2 = await writeProgram(secondDir, `pandoc${EXE}`);
  await dispatch.call('settings:set', [{ toolchainDirs: [firstDir, secondDir] }]);
  let probes = await dispatch.call('toolchain:probe', []);
  assert.equal(probes.find((p) => p.id === 'pandoc')?.command, pandoc2);

  // Removing the second directory while keeping firstDir identical must still invalidate probeCache.
  await rm(pandoc2);
  await dispatch.call('settings:set', [{ toolchainDirs: [firstDir] }]);
  probes = await dispatch.call('toolchain:probe', []);
  assert.notEqual(probes.find((p) => p.id === 'pandoc')?.command, pandoc2);
  assert.deepEqual(toolchainChanges, [firstDir, firstDir]);
});
