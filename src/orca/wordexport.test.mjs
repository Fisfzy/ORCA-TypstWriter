import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store } from '../host/state.js';
import { auditConvertedTex, doctor, stripFrontmatter, typstSkillMarkdown } from '../host/wordexport.js';
import { createOrcaDispatch } from './orca-rpc.js';

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-word-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('stripFrontmatter removes only the leading fenced block and preserves the body verbatim', () => {
  assert.equal(stripFrontmatter('---\n---\nBody'), 'Body');
  assert.equal(stripFrontmatter('---\nname: old\ndescription: old\n---\nBody'), 'Body');
  const body = '\n# Title\n\n---\nBody\n';
  assert.equal(stripFrontmatter('---\nname: old\ndescription: |\n  ---\n  text\nlicense: MIT\n---\n' + body), body);
  assert.equal(stripFrontmatter('---\r\nname: old\r\n---\r\nBody\r\n'), 'Body\r\n');
  assert.equal(stripFrontmatter('\uFEFF---\nname: old\n---'), '');
  for (const original of ['', 'No header', '---\nname: unclosed\n----\nBody', body, 'Before\n---\nx\n---\nAfter']) {
    assert.equal(stripFrontmatter(original), original);
  }
});

test('typstSkillMarkdown emits one header without upstream keys or a dangling fence', () => {
  const source = '---\r\nname: upstream\r\ndescription: |\r\n  Old description\r\nextra: old\r\n---\r\n# Upstream rules\r\n';
  const result = typstSkillMarkdown(source);
  assert.match(result, /^---\nname: l2word-typst\ndescription: .+\n---\n/);
  assert.equal(result.match(/^---$/gm)?.length, 2);
  assert.doesNotMatch(result, /name: upstream|Old description|extra: old/);
  assert.ok(result.includes('# Upstream rules\r\n'));
  assert.ok(typstSkillMarkdown('First line\nSecond line').includes('First line\nSecond line'));
});

test('the audit reports Typst remnants and empty links with 1-based source lines', () => {
  const tex = [
    'See @refA and @eq:energy',
    '[ref42] {[}refB{]}',
    '\\hyperref[ref:empty]{}',
    '\\hyperref[eq:one]',
    '{  }',
    '#cite(<book>) \\#ref(<fig>)',
    '#figure(image("chart.png"))'
  ].join('\r\n');
  const result = auditConvertedTex(tex);
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues.map(({ kind, line, match }) => [kind, line, match]), [
    ['unresolved-ref', 1, '@refA'],
    ['unresolved-ref', 1, '@eq:energy'],
    ['unresolved-ref', 2, '[ref42]'],
    ['unresolved-ref', 2, '{[}refB{]}'],
    ['empty-hyperref', 3, '\\hyperref[ref:empty]{}'],
    ['empty-hyperref', 4, '\\hyperref[eq:one]\r\n{  }'],
    ['typst-call', 6, '#cite(<book>)'],
    ['typst-call', 6, '\\#ref(<fig>)'],
    ['typst-call', 7, '#figure(image("chart.png"))']
  ]);
  assert.ok(result.issues.every(({ message }) => message.length > 0));
  assert.deepEqual(auditConvertedTex(tex), result);
});

test('clean LaTeX counts displays once, skipping comments, code and inline math', () => {
  const tex = [
    '\\ref{eq:x} \\cite{key} \\hyperref[ref:real]{text} author@ref.example $x$ \\(a\\)',
    '% @refX [ref42] #cite(<a>) \\hyperref[x]{} \\[x\\]',
    '\\begin{verbatim}\n#figure() @eq1 $$z$$\n\\end{verbatim}',
    '\\begin{equation}x\\end{equation} \\begin{align*}y\\end{align*}',
    '50\\% \\[a\\] $$b$$',
    '$$\nc\n$$'
  ].join('\n');
  const result = auditConvertedTex(tex);
  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
  assert.equal(result.stats.mathEnvironments, 2);
  assert.equal(result.stats.displayEquations, 5);
});

test('images are listed without a base and checked relative to a supplied directory', async (t) => {
  const baseDir = await tempDir(t);
  await writeFile(join(baseDir, 'a_b.png'), '');
  const tex = '\\includegraphics[width=4cm]{a\\_b.png}\n\\includegraphics{gone.png}';
  const textOnly = auditConvertedTex(tex);
  assert.equal(textOnly.ok, true);
  assert.equal(textOnly.stats.images, 2);
  assert.deepEqual(textOnly.stats.imagePaths, ['a_b.png', 'gone.png']);
  const checked = auditConvertedTex(tex, { baseDir });
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.issues.map(({ kind, line, match }) => [kind, line, match]), [
    ['missing-image', 2, '\\includegraphics{gone.png}']
  ]);
  const repeated = auditConvertedTex(tex + ' @refOne \\includegraphics{gone.png}', { baseDir });
  assert.equal(repeated.stats.images, 3);
  assert.deepEqual(repeated.stats.imagePaths, textOnly.stats.imagePaths);
  assert.deepEqual(repeated.issues.map((i) => i.kind), ['missing-image', 'unresolved-ref', 'missing-image']);
  await writeFile(join(baseDir, 'gone.png'), '');
  assert.equal(auditConvertedTex(tex, { baseDir }).ok, true);
});

test('doctor returns platform and bundle metadata even when Python cannot run', async (t) => {
  const binDir = await tempDir(t);
  await writeFile(join(binDir, 'pandoc'), '', { mode: 0o755 });
  const env = { PATH: binDir };
  const success = await doctor({
    env,
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      setImmediate(() => {
        child.stdout.emit('data', '{"tools":{"pandoc":"pandoc"}}');
        child.emit('close', 0);
      });
      return child;
    }
  });
  const failure = await doctor({
    env,
    spawn: () => { throw new Error('no interpreter'); }
  });
  assert.equal(success.ok, true);
  assert.equal(success.checks.find((check) => check.id === 'tools.pandoc').ok, true);
  assert.equal(failure.ok, false);
  assert.match(failure.error, /no interpreter/);
  assert.equal(failure.checks, undefined);
  if (process.platform !== 'win32') assert.deepEqual(failure.localTools, { python: false, pandoc: true });
  for (const result of [success, failure]) {
    assert.equal(result.platform, process.platform);
    assert.equal(result.platformSupported, process.platform === 'win32');
    assert.equal(result.vendorDir, fileURLToPath(new URL('../../vendor/L2Word', import.meta.url)));
    if (!result.platformSupported) {
      assert.match(result.platformNote, /Equation\.DSMT4.*Windows.*desktop Microsoft Word.*MathType 7.*pywin32/);
    }
  }
});

async function workspace(t) {
  const dataRoot = await tempDir(t);
  const root = join(dataRoot, 'paper');
  const outside = join(dataRoot, 'other');
  await mkdir(join(root, 'build'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(root, 'chart.png'), '');
  await writeFile(join(outside, 'chart.png'), '');
  await writeFile(join(outside, 'other.tex'), '@refOutside');
  await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const file = join(root, 'build', 'paper.tex');
  await writeFile(file, [
    '\\includegraphics{../chart.png}',
    '\\includegraphics{../linked/chart.png}',
    '\\includegraphics{../../other/chart.png}',
    '@refOne'
  ].join('\n'));
  const store = new Store(dataRoot);
  await store.setActiveRoot(root);
  return { root, outside, dataRoot, file, store };
}

test('wordExport:auditTex confines both the document and image checks to allowed roots', async (t) => {
  const { root, outside, dataRoot, file, store } = await workspace(t);
  let roots = [root];
  const dispatch = createOrcaDispatch({ store, dataRoot, binDir: join(dataRoot, 'bin'), allowedRoots: () => roots });
  t.after(() => dispatch.dispose());
  const audit = (body) => dispatch.call('wordExport:auditTex', [body]);
  const result = await audit({ texPath: file });
  assert.deepEqual(await audit('build/paper.tex'), result);
  assert.deepEqual(result.issues.map(({ kind, line }) => [kind, line]), [
    ['missing-image', 2], ['missing-image', 3], ['unresolved-ref', 4]
  ]);
  await assert.rejects(audit({ texPath: join(outside, 'other.tex'), baseDir: outside }), { code: 'EACCES' });
  await assert.rejects(audit('linked/other.tex'), { code: 'EACCES' });
  await assert.rejects(audit('chart.png'), /\.tex/);
  roots = [];
  await assert.rejects(audit(file), { code: 'EACCES' });
});

test('the read-only MCP audit uses the active workspace even with an untrusted project_root', async (t) => {
  const { dataRoot, outside } = await workspace(t);
  const name = 'typwriter_word_audit_tex';
  const requests = [
    { method: 'tools/list' },
    ...['build/paper.tex', '../other/other.tex', 'linked/other.tex'].map((tex_path) => ({
      method: 'tools/call', params: { name, arguments: { tex_path, project_root: outside } }
    }))
  ];
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], {
    env: { ...process.env, TYPWRITER_STATE_DIR: dataRoot },
    input: requests.map((req, id) => JSON.stringify({ jsonrpc: '2.0', id, ...req }) + '\n').join(''),
    encoding: 'utf8',
    timeout: 15_000
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = new Map(child.stdout.trim().split('\n').map((line) => {
    const { id, result } = JSON.parse(line);
    return [id, result];
  }));
  assert.ok(replies.get(0).tools.some((tool) => tool.name === name));
  const report = JSON.parse(replies.get(1).content[0].text);
  assert.deepEqual(report.issues.map(({ kind, line }) => [kind, line]), [
    ['missing-image', 2], ['missing-image', 3], ['unresolved-ref', 4]
  ]);
  for (const id of [2, 3]) {
    assert.equal(replies.get(id).isError, true);
    assert.match(replies.get(id).content[0].text, /EACCES/);
  }
});
