// Real-git tests for the sandboxed engine (src/orca/orca-git.js) and its RPC wiring (orca-rpc.js).
// Every repository lives in a temp folder; ~/.gitconfig and the system config are swapped for an empty
// file through the engine's `env`, so nothing here reads or writes the developer's own git setup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  GIT_CHANNELS,
  capRows,
  classifyPushError,
  collapseUntracked,
  createOrcaGit,
  gitRecheck,
  hasConflictMarkers,
  isBranchName,
  isRemoteName,
  isRemoteUrl,
  isShowableRef,
  openOrcaDiff,
  parseBlockingFiles,
  parseStatusV2,
  unsafeRepoFrom
} from './orca-git.js';
import { createOrcaDispatch } from './orca-rpc.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();
const needsGit = { skip: HAS_GIT ? false : 'git is not installed' };

/** a temp paper folder (the only allowed root), a folder outside it, and a git with isolated config */
async function sandbox(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'typwriter-git-')));
  const gitconfig = join(base, 'gitconfig');
  await writeFile(gitconfig, '');
  // GIT_CEILING_DIRECTORIES: never find a repository above the sandbox, wherever the temp folder is
  const env = { GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: base };
  const root = join(base, 'paper');
  const outside = join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const git = createOrcaGit({ allowedRoots: () => [root], env });
  /** plain git for setting the scene, as a terminal would */
  const sh = (args, cwd = root) =>
    execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      env: { ...process.env, ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const write = async (rel, text, at = root) => {
    const abs = join(at, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text, 'utf8');
    return abs;
  };
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { base, root, outside, env, gitconfig, git, sh, write };
}

/** init + a repo-local identity, through the engine */
async function initRepo(s) {
  assert.deepEqual(await s.git.gitInit(s.root), { ok: true });
  assert.deepEqual(await s.git.gitSetIdentity(s.root, 'Ada', 'ada@example.com'), { ok: true });
}

async function commitAll(s, message) {
  assert.deepEqual(await s.git.gitStage(s.root, []), { ok: true });
  assert.deepEqual(await s.git.gitCommit(s.root, message), { ok: true });
  return s.sh(['rev-parse', 'HEAD']).trim();
}

const codes = (entries) => Object.fromEntries((entries ?? []).map((e) => [e.path, e.x + e.y]));

test('gitInit, repo-local identity and status of untracked, staged, modified and Chinese-named files', needsGit, async (t) => {
  const s = await sandbox(t);
  const { git, root } = s;

  assert.deepEqual(await git.gitStatus(root), { ok: false, reason: 'not-a-repo' });
  assert.deepEqual(await git.gitInit(root), { ok: true });
  let st = await git.gitStatus(root);
  assert.equal(st.ok, true);
  assert.equal(st.branch, 'main');
  assert.equal(st.hasCommits, false);
  assert.equal(st.head, '');
  assert.equal(st.detached, false);
  assert.equal(st.tracking, null);
  assert.equal(st.operation, null);
  assert.equal(st.repoRoot, root);
  assert.deepEqual(st.entries, []);

  assert.deepEqual(await git.gitIdentity(root), { ok: true, name: null, email: null });
  assert.deepEqual(await git.gitSetIdentity(root, '  Ada 论文 ', 'ada@example.com'), { ok: true });
  assert.deepEqual(await git.gitIdentity(root), { ok: true, name: 'Ada 论文', email: 'ada@example.com' });
  // written to this repository only, never to the global config
  assert.equal(s.sh(['config', '--local', '--get', 'user.name']).trim(), 'Ada 论文');
  assert.equal(await readFile(s.gitconfig, 'utf8'), '');
  assert.equal((await git.gitSetIdentity(root, 'Evil\n[core]', 'x@example.com')).ok, false);
  assert.equal((await git.gitSetIdentity(root, 'Ada', 'a b@example.com')).ok, false);

  const main = await s.write('main.typ', '= Title\n');
  const chapter = await s.write(join('章节', '第一章 引言.typ'), '中文内容\n');
  st = await git.gitStatus(root);
  assert.deepEqual(codes(st.entries), { [main]: '??', [chapter]: '??' });

  assert.deepEqual(await git.gitStage(root, [main]), { ok: true });
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [main]: 'A ', [chapter]: '??' });
  // before the first commit, unstaging falls back to rm --cached
  assert.deepEqual(await git.gitUnstage(root, [main]), { ok: true });
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [main]: '??', [chapter]: '??' });

  assert.deepEqual(await git.gitStage(root, []), { ok: true });
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [main]: 'A ', [chapter]: 'A ' });
  assert.deepEqual(await git.gitCommit(root, '初稿 first draft'), { ok: true });
  st = await git.gitStatus(root);
  assert.deepEqual(st.entries, []);
  assert.equal(st.hasCommits, true);
  assert.match(st.head, /^[0-9a-f]{40}$/);
  assert.equal(s.sh(['log', '-1', '--format=%s']).trim(), '初稿 first draft');

  const again = await git.gitCommit(root, 'nothing staged');
  assert.equal(again.ok, false);
  assert.match(again.error, /nothing to commit|no changes added/i);
  assert.deepEqual(await git.gitCommit(root, '   '), { ok: false, error: 'A commit message is required' });

  await writeFile(chapter, '中文内容（修订）\n', 'utf8');
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [chapter]: ' M' });
  assert.deepEqual(await git.gitStage(root, [chapter]), { ok: true });
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [chapter]: 'M ' });
  assert.deepEqual(await git.gitUnstage(root, [chapter]), { ok: true });
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [chapter]: ' M' });

  await unlink(main);
  assert.deepEqual(codes((await git.gitStatus(root)).entries), { [main]: ' D', [chapter]: ' M' });
  // a name that is a pathspec pattern to git stays literal
  const bracket = await s.write('figure[1].typ', 'x\n');
  await s.write('figure1.typ', 'y\n');
  assert.deepEqual(await git.gitStage(root, [bracket]), { ok: true });
  assert.deepEqual(s.sh(['diff', '--cached', '--name-only']).trim(), 'figure[1].typ');
});

test('gitShow, gitShowAt, gitFileAt, gitLog, gitChangesIn and gitChangesSince read history', needsGit, async (t) => {
  const s = await sandbox(t);
  const { git, root } = s;
  await initRepo(s);
  const main = await s.write('main.typ', 'v1\n');
  const c1 = await commitAll(s, 'one');
  await writeFile(main, 'v2\n', 'utf8');
  const sec = await s.write(join('sections', '方法.typ'), 'method\n');
  const c2 = await commitAll(s, 'two\n\nbody text');

  assert.deepEqual(await git.gitShow(main), { ok: true, hasHead: true, content: 'v2\n' });
  await writeFile(main, 'v3 working\n', 'utf8');
  assert.deepEqual(await git.gitShow(main), { ok: true, hasHead: true, content: 'v2\n' });
  const fresh = await s.write('new.typ', 'new\n');
  assert.deepEqual(await git.gitShow(fresh), { ok: true, hasHead: false, content: '' });

  assert.deepEqual(await git.gitShowAt(main, c1), { ok: true, hasHead: true, content: 'v1\n' });
  assert.deepEqual(await git.gitShowAt(main, 'HEAD~1'), { ok: true, hasHead: true, content: 'v1\n' });
  assert.deepEqual(await git.gitShowAt(sec, c1), { ok: true, hasHead: false, content: '' });
  assert.deepEqual(await git.gitFileAt(root, main, c1), { ok: true, hasHead: true, content: 'v1\n' });
  assert.deepEqual(await git.gitFileAt(root, 'main.typ', 'HEAD'), { ok: true, hasHead: true, content: 'v2\n' });
  assert.deepEqual(await git.gitFileAt(root, sec, c2.slice(0, 8)), { ok: true, hasHead: true, content: 'method\n' });

  let log = await git.gitLog(root, 1);
  assert.equal(log.ok, true);
  assert.equal(log.hasMore, true);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].hash, c2);
  assert.equal(log.entries[0].subject, 'two');
  assert.equal(log.entries[0].body, 'body text');
  assert.equal(log.entries[0].parentCount, 1);
  assert.equal(log.entries[0].author, 'Ada');
  log = await git.gitLog(root, 10);
  assert.equal(log.hasMore, false);
  assert.deepEqual(
    log.entries.map((e) => [e.hash, e.parentCount]),
    [
      [c2, 1],
      [c1, 0]
    ]
  );

  const changesIn = await git.gitChangesIn(root, c2);
  assert.equal(changesIn.ok, true);
  assert.equal(changesIn.parent, c1);
  assert.deepEqual(Object.fromEntries(changesIn.entries.map((e) => [e.path, e.status])), { [main]: 'M', [sec]: 'A' });
  const first = await git.gitChangesIn(root, c1);
  assert.equal(first.parent, null);
  assert.deepEqual(first.entries, [{ path: main, status: 'A' }]);

  const since = await git.gitChangesSince(root, c1);
  assert.equal(since.ok, true);
  assert.deepEqual(Object.fromEntries(since.entries.map((e) => [e.path, e.status])), { [main]: 'M', [sec]: 'A' });

  // revisions that are options, ranges or commands never reach git
  const pwned = join(root, 'pwned');
  assert.deepEqual(await git.gitShowAt(main, `--output=${pwned}`), { ok: false, hasHead: false, error: 'Invalid revision' });
  assert.deepEqual(await git.gitFileAt(root, main, 'HEAD; rm -rf .'), { ok: false, hasHead: false, error: 'Invalid revision' });
  assert.deepEqual(await git.gitChangesIn(root, 'HEAD'), { ok: false, error: 'Invalid revision' });
  assert.deepEqual(await git.gitChangesSince(root, '-p'), { ok: false, error: 'Invalid revision' });
  assert.equal(existsSync(pwned), false);
  assert.equal((await git.gitLog(root, -5)).entries.length, 1);
});

test('gitBranches and gitSwitch: clean switch, dirty refusal, missing branch, option-shaped names', needsGit, async (t) => {
  const s = await sandbox(t);
  const { git, root } = s;
  await initRepo(s);
  const main = await s.write('main.typ', 'base\n');
  await commitAll(s, 'base');
  s.sh(['branch', 'feature']);

  assert.deepEqual(await git.gitSwitch(root, 'feature'), { ok: true, branch: 'feature' });
  await writeFile(main, 'feature edit\n', 'utf8');
  await commitAll(s, 'on feature');
  assert.deepEqual(await git.gitSwitch(root, 'main'), { ok: true, branch: 'main' });
  assert.equal(await readFile(main, 'utf8'), 'base\n');

  const branches = await git.gitBranches(root);
  assert.equal(branches.ok, true);
  assert.equal(branches.current, 'main');
  assert.deepEqual(branches.local.map((b) => b.name).sort(), ['feature', 'main']);
  assert.deepEqual(branches.remote, []);

  // unsaved work the switch would overwrite stops it before anything changes
  await writeFile(main, 'local edit\n', 'utf8');
  const dirty = await git.gitSwitch(root, 'feature');
  assert.equal(dirty.ok, false);
  assert.equal(dirty.failure, 'dirty');
  assert.deepEqual(dirty.files, [main]);
  assert.equal((await git.gitStatus(root)).branch, 'main');
  assert.equal(await readFile(main, 'utf8'), 'local edit\n');

  assert.deepEqual(await git.gitSwitch(root, 'nope'), { ok: false, failure: 'missing' });

  for (const name of ['--orphan=evil', '-b', '--detach', '-', 'a b', '../x', 'x..y', 'x@{1}', 'HEAD', '', 'x.lock']) {
    const r = await git.gitSwitch(root, name);
    assert.equal(r.ok, false, name);
    assert.match(r.error, /Invalid branch name/, name);
  }
  assert.equal((await git.gitStatus(root)).branch, 'main');
  assert.deepEqual(s.sh(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).trim().split('\n').sort(), ['feature', 'main']);

  // remote names and addresses that are options or command transports are refused too
  assert.equal((await git.gitAddRemote(root, '--upload-pack=evil', 'https://example.com/r.git')).ok, false);
  assert.equal((await git.gitAddRemote(root, 'origin', '--upload-pack=touch pwned')).ok, false);
  assert.equal((await git.gitAddRemote(root, 'origin', 'ext::sh -c touch% pwned')).ok, false);
  assert.equal((await git.gitPublish(root, '--force')).ok, false);
  assert.equal((await git.gitPublish(root, 'origin')).ok, false);
  assert.deepEqual((await git.gitRemotes(root)).remotes, []);
});

test('gitDiscard restores tracked files; gitRestore writes an old version forward as a new commit', needsGit, async (t) => {
  const s = await sandbox(t);
  const { git, root } = s;
  await initRepo(s);
  const main = await s.write('main.typ', 'v1\n');
  const c1 = await commitAll(s, 'v1');
  await writeFile(main, 'v2\n', 'utf8');
  await commitAll(s, 'v2');

  await writeFile(main, 'scratch\n', 'utf8');
  assert.deepEqual(await git.gitDiscard(root, [main]), { ok: true });
  assert.equal(await readFile(main, 'utf8'), 'v2\n');
  assert.deepEqual(await git.gitDiscard(root, []), { ok: false, error: 'No files to discard' });

  // uncommitted work the restore would overwrite is named first, and the restore refuses over it
  await writeFile(main, 'unsaved\n', 'utf8');
  assert.deepEqual(await git.gitRestoreInTheWay(root, c1), { ok: true, files: [main] });
  const refused = await git.gitRestore(root, c1, 'Restore v1');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Save a version first/);
  assert.equal(await readFile(main, 'utf8'), 'unsaved\n');
  assert.deepEqual(await git.gitDiscard(root, [main]), { ok: true });

  assert.deepEqual(await git.gitRestore(root, c1, 'Restore v1'), { ok: true });
  assert.equal(await readFile(main, 'utf8'), 'v1\n');
  const log = await git.gitLog(root, 10);
  assert.deepEqual(
    log.entries.map((e) => e.subject),
    ['Restore v1', 'v2', 'v1']
  );
  assert.deepEqual(await git.gitStatus(root).then((r) => r.entries), []);
  const same = await git.gitRestore(root, c1, 'again');
  assert.equal(same.ok, false);
  assert.equal(same.failure, 'same');

  // a new file at a name the old version had is never replaced without a word
  const extra = await s.write('extra.typ', 'kept in a version\n');
  const withExtra = await commitAll(s, 'add extra');
  await unlink(extra);
  await commitAll(s, 'drop extra');
  await writeFile(extra, 'new, never saved\n', 'utf8');
  const inTheWay = await git.gitRestore(root, withExtra, 'Restore with extra');
  assert.equal(inTheWay.ok, false);
  assert.deepEqual(inTheWay.untracked, [extra]);
  assert.equal(await readFile(extra, 'utf8'), 'new, never saved\n');

  assert.deepEqual(await git.gitRestore(root, '--hard', 'x'), { ok: false, error: 'Invalid revision' });
  assert.deepEqual(await git.gitRestore(root, c1, ''), { ok: false, error: 'A message is required' });
});

test('every root and file argument is confined to allowedRoots (EACCES)', needsGit, async (t) => {
  const s = await sandbox(t);
  const { git, root, outside } = s;
  await initRepo(s);
  const main = await s.write('main.typ', 'mine\n');
  await commitAll(s, 'mine');
  // a real repository right next to the paper folder, with a file worth stealing
  s.sh(['init', '-q', '-b', 'main', outside], s.base);
  const secret = await s.write('secret.typ', 'top secret\n', outside);
  s.sh(['add', '.'], outside);
  s.sh(['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'secret'], outside);
  const eacces = { code: 'EACCES' };

  await assert.rejects(git.gitStatus(outside), eacces);
  await assert.rejects(git.gitStatus(join(root, '..', 'outside')), eacces);
  await assert.rejects(git.gitShow(secret), eacces);
  await assert.rejects(git.gitShow(join(root, '..', 'outside', 'secret.typ')), eacces);
  await assert.rejects(git.gitShowAt(secret, 'HEAD'), eacces);
  await assert.rejects(git.gitFileAt(root, join('..', 'outside', 'secret.typ'), 'HEAD'), eacces);
  await assert.rejects(git.gitFileAt(outside, secret, 'HEAD'), eacces);
  await assert.rejects(git.gitLog(outside, 5), eacces);
  await assert.rejects(git.gitStage(root, [secret]), eacces);
  await writeFile(main, 'dirty\n', 'utf8');
  await assert.rejects(git.gitDiscard(root, [main, secret]), eacces);
  assert.equal(await readFile(main, 'utf8'), 'dirty\n');
  await assert.rejects(git.gitKeepSide(root, secret, 'mine'), eacces);
  await assert.rejects(git.gitIdentity(outside), eacces);
  await assert.rejects(git.gitSetIdentity(outside, 'x', 'x@example.com'), eacces);
  await assert.rejects(git.gitTrustRepo(outside), eacces);
  await assert.rejects(git.gitSwitch(outside, 'main'), eacces);
  await assert.rejects(git.gitCommit(outside, 'x'), eacces);

  const elsewhere = join(s.base, 'elsewhere');
  await mkdir(elsewhere);
  await assert.rejects(git.gitInit(elsewhere), eacces);
  assert.equal(existsSync(join(elsewhere, '.git')), false);

  await assert.rejects(git.gitStatus(null), eacces);
  await assert.rejects(git.gitStage(root, [42]), eacces);
  await assert.rejects(createOrcaGit({ allowedRoots: () => [], env: s.env }).gitStatus(root), eacces);

  // a junction / symlink inside the folder that points outside it does not open a way out
  const link = join(root, 'link');
  let linked = true;
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    linked = false;
  }
  if (linked) {
    await assert.rejects(git.gitShow(join(link, 'secret.typ')), eacces);
    await assert.rejects(git.gitStage(root, [join(link, 'secret.typ')]), eacces);
  }

  // nothing outside was touched
  assert.equal(await readFile(secret, 'utf8'), 'top secret\n');
  assert.equal(s.sh(['status', '--porcelain'], outside).trim(), '');
});

test('a folder inside a larger repository is scoped to the folder; whole-tree operations are refused', needsGit, async (t) => {
  const s = await sandbox(t);
  const mono = join(s.base, 'mono');
  const thesis = join(mono, 'thesis');
  await mkdir(thesis, { recursive: true });
  s.sh(['init', '-q', '-b', 'main', mono], s.base);
  s.sh(['config', 'user.name', 'Ada'], mono);
  s.sh(['config', 'user.email', 'ada@example.com'], mono);
  const git = createOrcaGit({ allowedRoots: () => [thesis], env: s.env });
  const paper = await s.write('main.typ', '= Thesis\n', thesis);
  await s.write(join('code', 'app.js'), 'console.log(1)\n', mono);

  const st = await git.gitStatus(thesis);
  assert.equal(st.ok, true);
  assert.equal(st.repoRoot, mono);
  assert.deepEqual(codes(st.entries), { [paper]: '??' });

  // the whole folder, and nothing else of the repository
  assert.deepEqual(await git.gitStage(thesis, []), { ok: true });
  assert.equal(s.sh(['diff', '--cached', '--name-only'], mono).trim(), 'thesis/main.typ');
  // something staged outside the folder in a terminal stays staged and out of the version
  s.sh(['add', 'code/app.js'], mono);
  assert.deepEqual(await git.gitCommit(thesis, 'thesis only'), { ok: true });
  assert.equal(s.sh(['show', '--name-only', '--format=', 'HEAD'], mono).trim(), 'thesis/main.typ');
  assert.equal(s.sh(['diff', '--cached', '--name-only'], mono).trim(), 'code/app.js');

  assert.equal((await git.gitLog(thesis, 10)).entries.length, 1);
  assert.deepEqual(await git.gitShow(paper), { ok: true, hasHead: true, content: '= Thesis\n' });
  assert.equal((await git.gitRemotes(thesis)).atTopLevel, false);

  for (const run of [
    () => git.gitSwitch(thesis, 'main'),
    () => git.gitSync(thesis, ''),
    () => git.gitCombine(thesis, ''),
    () => git.gitFinishCombine(thesis),
    () => git.gitCancelCombine(thesis)
  ]) {
    const r = await run();
    assert.equal(r.ok, false);
    assert.match(r.error, /larger repository/);
  }
});

test('gitPublish, gitFetch, gitSync and the combine steps against a local bare remote', needsGit, async (t) => {
  const s = await sandbox(t);
  // a remote's address may not contain whitespace (isRemoteUrl), and the bare repository lives in the temp folder
  if (/\s/.test(s.base)) return t.skip('the temp folder path contains whitespace');
  const { git, root } = s;
  await initRepo(s);
  const main = await s.write('main.typ', 'l1\nl2\n');
  await commitAll(s, 'first');
  const bare = join(s.base, 'remote.git');
  s.sh(['init', '-q', '--bare', '-b', 'main', bare], s.base);

  assert.deepEqual(await git.gitFetch(root), { ok: false, failure: 'no-upstream' });
  assert.deepEqual(await git.gitAddRemote(root, 'origin', bare), { ok: true });
  assert.equal((await git.gitAddRemote(root, 'origin', bare)).ok, false);
  const remotes = await git.gitRemotes(root);
  assert.deepEqual(remotes.remotes.map((r) => r.name), ['origin']);
  assert.equal(remotes.atTopLevel, true);
  assert.deepEqual(await git.gitPublish(root, 'origin'), { ok: true, remote: 'origin' });
  let st = await git.gitStatus(root);
  assert.equal(st.tracking, 'origin/main');
  assert.equal(st.ahead, 0);
  assert.equal(st.behind, 0);

  // a co-author uploads a version
  const other = join(s.base, 'other');
  s.sh(['clone', '-q', bare, other], s.base);
  s.sh(['config', 'user.name', 'Bo'], other);
  s.sh(['config', 'user.email', 'bo@example.com'], other);
  const coauthor = async (text, message) => {
    // catch up first: the paper's own Sync may have uploaded since (a fast-forward for the co-author)
    s.sh(['pull', '-q', '--ff-only', 'origin', 'main'], other);
    await writeFile(join(other, 'main.typ'), text, 'utf8');
    s.sh(['commit', '-q', '-am', message], other);
    s.sh(['push', '-q', 'origin', 'HEAD'], other);
  };
  await coauthor('L1 theirs\nl2\n', 'theirs');

  assert.deepEqual(await git.gitFetch(root), { ok: true, remote: 'origin', ahead: 0, behind: 1 });
  assert.deepEqual(await git.gitFetchQuiet(root), { ok: true, remote: 'origin', ahead: 0, behind: 1 });
  assert.deepEqual(await git.gitSync(root, ''), { ok: true, remote: 'origin', pulled: 1, pushed: 0 });
  assert.equal(await readFile(main, 'utf8'), 'L1 theirs\nl2\n');

  // both sides change the same line: Sync undoes the attempt and names the file
  await coauthor('L1 other again\nl2\n', 'theirs again');
  await writeFile(main, 'L1 mine\nl2\n', 'utf8');
  await commitAll(s, 'mine');
  const conflict = await git.gitSync(root, '');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.failure, 'conflict');
  assert.deepEqual(conflict.files, ['main.typ']);
  assert.equal((await git.gitStatus(root)).operation, null);
  assert.equal(await readFile(main, 'utf8'), 'L1 mine\nl2\n');

  // Combine leaves the place marked; Finish refuses until it is chosen
  assert.deepEqual(await git.gitCombine(root, ''), { ok: true, with: 'origin/main', conflicts: [main] });
  st = await git.gitStatus(root);
  assert.equal(st.operation, 'merge');
  assert.deepEqual(
    st.entries.map((e) => [e.path, e.x + e.y, e.markers]),
    [[main, 'UU', true]]
  );
  assert.deepEqual(await git.gitFinishCombine(root), { ok: false, failure: 'markers', files: [main] });
  assert.equal((await git.gitCombine(root, '')).failure, 'busy');
  assert.deepEqual(await git.gitKeepSide(root, main, 'mine'), { ok: true });
  assert.equal(await readFile(main, 'utf8'), 'L1 mine\nl2\n');
  assert.equal((await git.gitStatus(root)).entries[0].markers, false);
  assert.deepEqual(await git.gitFinishCombine(root), { ok: true });
  assert.equal((await git.gitStatus(root)).operation, null);
  assert.equal((await git.gitLog(root, 1)).entries[0].parentCount, 2);
  const synced = await git.gitSync(root, '');
  assert.equal(synced.ok, true);
  assert.equal(synced.pulled, 0);
  assert.ok(synced.pushed >= 1);

  // Cancel puts everything back as it was before the merge started
  await coauthor('L1 x\nl2\n', 'x');
  await writeFile(main, 'L1 y\nl2\n', 'utf8');
  await commitAll(s, 'y');
  assert.equal((await git.gitSync(root, '')).failure, 'conflict');
  assert.equal((await git.gitCombine(root, 'Combine with Bo')).conflicts.length, 1);
  assert.deepEqual(await git.gitCancelCombine(root), { ok: true });
  assert.equal((await git.gitStatus(root)).operation, null);
  assert.equal(await readFile(main, 'utf8'), 'L1 y\nl2\n');
  assert.deepEqual(await git.gitCancelCombine(root), { ok: true });
  assert.deepEqual(await git.gitFinishCombine(root), { ok: false, failure: 'not-combining' });

  // a branch only on the remote is checked out as a local branch that follows it
  s.sh(['checkout', '-q', '-b', 'review'], other);
  await writeFile(join(other, 'notes.typ'), 'notes\n', 'utf8');
  s.sh(['add', 'notes.typ'], other);
  s.sh(['commit', '-q', '-m', 'review notes'], other);
  s.sh(['push', '-q', 'origin', 'review'], other);
  assert.equal((await git.gitFetch(root)).ok, true);
  const branches = await git.gitBranches(root);
  assert.deepEqual(branches.remote.map((b) => b.name), ['origin/review']);
  assert.deepEqual(await git.gitSwitch(root, 'origin/review'), { ok: true, branch: 'review' });
  assert.equal(s.sh(['config', '--get', 'branch.review.remote']).trim(), 'origin');
  assert.deepEqual(await git.gitSwitch(root, 'main'), { ok: true, branch: 'main' });
});

test('a big folder of new files is one status row; gitTrustRepo leaves a trusted repository alone', needsGit, async (t) => {
  const s = await sandbox(t);
  const { git, root } = s;
  await initRepo(s);
  const lone = await s.write('main.typ', 'x\n');
  await mkdir(join(root, 'data'));
  await Promise.all(Array.from({ length: 205 }, (_, i) => writeFile(join(root, 'data', `row-${i}.csv`), `${i}\n`)));
  const st = await git.gitStatus(root);
  assert.deepEqual(
    st.entries.map((e) => [e.path, e.x + e.y, e.files ?? null]),
    [
      [join(root, 'data'), '??', 205],
      [lone, '??', null]
    ]
  );

  assert.deepEqual(await git.gitTrustRepo(root), { ok: true });
  assert.equal(await readFile(s.gitconfig, 'utf8'), '');
  assert.deepEqual(await git.gitRecheck(), { ok: true });
  assert.deepEqual(gitRecheck(), { ok: true });
});

test('pure helpers: porcelain v2, revisions, branch and remote names, push failures, markers', () => {
  const raw = [
    '# branch.oid 1111111111111111111111111111111111111111',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 aaaa aaaa notes with space.typ',
    '2 R. N... 100644 100644 100644 bbbb bbbb R100 新名.typ',
    '旧名.typ',
    'u UU N... 100644 100644 100644 100644 c1 c2 c3 conflict.typ',
    '? 图/figure 1.png',
    ''
  ].join('\0');
  assert.deepEqual(parseStatusV2(raw), {
    branch: 'main',
    detached: false,
    head: '1111111111111111111111111111111111111111',
    upstream: 'origin/main',
    ab: [2, 1],
    files: [
      { path: 'notes with space.typ', x: ' ', y: 'M' },
      { path: '新名.typ', x: 'R', y: ' ', from: '旧名.typ' },
      { path: 'conflict.typ', x: 'U', y: 'U' },
      { path: '图/figure 1.png', x: '?', y: '?' }
    ]
  });
  const unborn = parseStatusV2('# branch.oid (initial)\0# branch.head (detached)\0');
  assert.equal(unborn.head, '');
  assert.equal(unborn.detached, true);
  assert.equal(unborn.branch, null);

  for (const ok of ['HEAD', 'HEAD~1', 'HEAD^', 'abc1234', 'ABCDEF0123456789']) assert.equal(isShowableRef(ok), true, ok);
  for (const bad of ['--output=x', '-1', 'HEAD;rm', 'main', 'abc', 'HEAD~99999', 'a..b', '', null]) assert.equal(isShowableRef(bad), false, String(bad));

  for (const ok of ['main', 'feature/x', '论文-v2', 'origin/main', 'v1.2']) assert.equal(isBranchName(ok), true, ok);
  for (const bad of ['-x', '--orphan', 'a b', 'a..b', 'x.lock', '/x', 'x/', 'HEAD', '@', 'a@{1}', 'a~1', 'a^', 'a:b', '.hidden', 'x/.y', 'a\\b', 'x//y', '', null]) {
    assert.equal(isBranchName(bad), false, String(bad));
  }
  assert.equal(isRemoteName('origin'), true);
  assert.equal(isRemoteName('-origin'), false);
  assert.equal(isRemoteName('a..b'), false);
  assert.equal(isRemoteUrl('https://github.com/a/b.git'), true);
  assert.equal(isRemoteUrl('git@github.com:a/b.git'), true);
  assert.equal(isRemoteUrl('D:/backup/thesis.git'), true);
  for (const bad of ['-u', '--upload-pack=x', 'ext::sh -c x', 'fd::17', 'a b', 'x\ny', '']) assert.equal(isRemoteUrl(bad), false, bad);

  assert.equal(classifyPushError('! [rejected] main -> main (fetch first)'), 'rejected');
  assert.equal(classifyPushError('fatal: Authentication failed for https://x'), 'auth');
  assert.equal(classifyPushError('remote: Permission to a/b.git denied to c. The requested URL returned error: 403'), 'forbidden');
  assert.equal(classifyPushError('fatal: unable to access: Could not resolve host: github.com'), 'network');
  assert.equal(classifyPushError('remote: error: GH013: Repository rule violations found'), 'protected');
  assert.equal(classifyPushError('something else'), 'other');

  assert.equal(hasConflictMarkers('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> origin/main\n'), true);
  assert.equal(hasConflictMarkers('Heading\n=======\ntext\n', ['Heading\n=======\ntext\n']), false);
  assert.equal(hasConflictMarkers('plain\n'), false);

  const refusal = [
    "fatal: detected dubious ownership in repository at 'D:/usb/thesis'",
    'To add an exception for this directory, call:',
    '',
    '\tgit config --global --add safe.directory D:/usb/thesis'
  ].join('\n');
  assert.equal(unsafeRepoFrom(refusal), 'D:/usb/thesis');
  assert.equal(unsafeRepoFrom('fatal: not a git repository'), null);
  assert.deepEqual(
    parseBlockingFiles(
      'error: Your local changes to the following files would be overwritten by checkout:\n\tmain.typ\n\t章节/一.typ\nPlease commit your changes\nAborting'
    ),
    ['main.typ', '章节/一.typ']
  );

  const entries = Array.from({ length: 3 }, (_, i) => ({ path: join('r', 'big', `${i}`), x: '?', y: '?' }));
  assert.deepEqual(collapseUntracked(entries, [join('r', 'big')], 3), [{ path: join('r', 'big'), x: '?', y: '?', files: 3 }]);
  assert.deepEqual(capRows([1, 2, 3, 4], (n) => n === 4, 2), { rows: [1, 4], truncated: 4 });
});

test('every git channel maps to an engine method and is exposed by the browser shim', async () => {
  const engine = createOrcaGit({ allowedRoots: () => [] });
  const shim = await readFile(join(HERE, '..', 'browser', 'shim.js'), 'utf8');
  for (const [channel, method] of Object.entries(GIT_CHANNELS)) {
    assert.equal(typeof engine[method], 'function', method);
    assert.match(shim, new RegExp(`\\b${method}: function`), `texpileNative.${method}`);
    assert.ok(shim.includes(`invoke('${channel}'`), channel);
  }
  assert.ok(shim.includes("invoke('orca:openDiff'"));
  // long-running network ops never time out client-side; read-only queries may be retried
  const patient = new Function(`${/var PATIENT = (\/.*\/);/.exec(shim)[1].replace(/^/, 'return ')}`)();
  const idempotent = new Function(`${/var IDEMPOTENT = (\/.*\/);/.exec(shim)[1].replace(/^/, 'return ')}`)();
  for (const fn of ['git:fetch', 'git:fetchQuiet', 'git:sync', 'git:publish', 'git:combine', 'git:clone', 'git:commit']) assert.ok(patient.test(fn), fn);
  for (const fn of ['git:status', 'git:show', 'git:showAt', 'git:fileAt', 'git:log', 'git:changesIn', 'git:changesSince', 'git:branches', 'git:remotes', 'git:identity']) {
    assert.ok(idempotent.test(fn), fn);
    assert.ok(!patient.test(fn), fn);
  }
  // every Orca Diff string exists in all five locales
  for (const key of ['orcaDiffBtn', 'orcaDiffTitle', 'orcaDiffFileTitle', 'orcaDiffFailed']) {
    assert.equal((shim.match(new RegExp(`\\b${key}:`, 'g')) || []).length, 5, key);
  }
});

test('createOrcaDispatch routes git:*, orca:openDiff and orca:openSourceControl through the sandbox', needsGit, async (t) => {
  const s = await sandbox(t);
  await initRepo(s);
  const main = await s.write('main.typ', 'x\n');
  const secret = await s.write('secret.typ', 'no\n', s.outside);
  const calls = [];
  const fakeCli = {
    runOrcaJson: async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd });
      return { ok: true, result: {} };
    }
  };
  let toolchainDir = null;
  const store = {
    root: s.base,
    state: { activeRoot: s.root },
    getActiveRoot: async () => s.root,
    getSettings: async () => ({}),
    setSettings: async (partial) => partial,
    save: async () => {}
  };
  const dispatch = createOrcaDispatch({
    store,
    terminals: {},
    lsp: {},
    acp: {},
    appDir: s.base,
    binDir: s.base,
    clearPendingLsp: () => {},
    previewServer: null,
    logger: { write: () => {} },
    watcher: null,
    emit: () => {},
    allowedRoots: () => [s.root],
    orcaSession: { cli: fakeCli },
    orcaEnv: {},
    onToolchainDirChange: (dir) => {
      toolchainDir = dir;
    }
  });
  // the env-isolated engine stands in for the default one, as the channels are what is tested here
  for (const [channel, method] of Object.entries(GIT_CHANNELS)) dispatch.handlers[channel] = (...args) => s.git[method](...args);

  const st = await dispatch.call('git:status', [s.root]);
  assert.equal(st.ok, true);
  assert.deepEqual(codes(st.entries), { [main]: '??' });
  await assert.rejects(dispatch.call('git:status', [s.outside]), { code: 'EACCES' });

  assert.deepEqual(await dispatch.call('orca:openDiff', [main]), { ok: true });
  assert.deepEqual(calls.at(-1), { args: ['file', 'diff', main, '--focus'], cwd: s.root });
  assert.deepEqual(await dispatch.call('orca:openDiff', []), { ok: true });
  assert.deepEqual(calls.at(-1), { args: ['file', 'open-changed', '--focus'], cwd: s.root });
  await assert.rejects(dispatch.call('orca:openDiff', [secret]), { code: 'EACCES' });
  assert.equal(calls.length, 2);

  assert.deepEqual(await dispatch.call('orca:openSourceControl', []), { ok: false, error: 'unavailable' });
  dispatch.setOpenSourceControl(async () => ({ ok: true }));
  assert.deepEqual(await dispatch.call('orca:openSourceControl', []), { ok: true });

  // the existing settings path is untouched: the first toolchain dir still reaches the worker
  await dispatch.call('settings:set', [{ toolchainDirs: ['  ', ' C:\\tools\\typst ', 'D:\\x'] }]);
  await new Promise((wake) => setImmediate(wake));
  assert.equal(toolchainDir, 'C:\\tools\\typst');

  // the default engine is wired too: confinement comes from allowedRoots
  const real = createOrcaDispatch({
    store,
    terminals: {},
    lsp: {},
    acp: {},
    appDir: s.base,
    binDir: s.base,
    allowedRoots: () => [s.root],
    orcaSession: { cli: fakeCli },
    orcaEnv: {}
  });
  assert.equal(typeof real.git.gitStatus, 'function');
  assert.equal((await real.call('git:status', [s.root])).ok, true);
  await assert.rejects(real.call('git:log', [s.outside, 5]), { code: 'EACCES' });
});

test('openOrcaDiff refuses relative paths and reports CLI failures without throwing', async () => {
  let called = 0;
  const cli = {
    runOrcaJson: async () => {
      called += 1;
      return { ok: false, error: 'not a git worktree' };
    }
  };
  assert.deepEqual(await openOrcaDiff({ root: tmpdir(), filePath: 'relative/main.typ', cli }), { ok: false, error: 'Not an absolute file path' });
  assert.equal(called, 0);
  assert.deepEqual(await openOrcaDiff({ root: tmpdir(), cli }), { ok: false, error: 'not a git worktree' });
  const throwing = { runOrcaJson: async () => Promise.reject(new Error('boom')) };
  assert.deepEqual(await openOrcaDiff({ root: tmpdir(), cli: throwing }), { ok: false, error: 'boom' });
});
