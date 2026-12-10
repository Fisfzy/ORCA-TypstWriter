import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse, sep } from 'node:path';
import { test } from 'node:test';
import {
  buildWindowsFilter,
  messageBoxDialog,
  openFileDialog,
  openFolderDialog,
  saveFileDialog
} from '../host/dialog.js';
import { browseList, browseMkdir } from './fs-browse.js';

const WINDOWS = process.platform === 'win32';
const COMPUTER = { name: 'Computer', path: '__DRIVES__' };

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'typwriter-dialog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('原生对话框导出选择文件夹、打开、保存和消息接口', () => {
  for (const dialog of [openFolderDialog, openFileDialog, saveFileDialog, messageBoxDialog]) {
    assert.equal(typeof dialog, 'function');
  }
});

test('Windows 文件筛选器支持分组、扩展名列表和默认值', () => {
  assert.equal(buildWindowsFilter([
    { name: '论文源文件', extensions: ['typ', '.TYPST'] },
    { name: 'PDF 文档', extensions: ['pdf'] }
  ], ['txt']), '论文源文件|*.typ;*.typst|PDF 文档|*.pdf');
  assert.equal(buildWindowsFilter(null, ['.TYP', 'pdf', 'typ']), 'TYP, PDF (*.typ;*.pdf)|*.typ;*.pdf');
  assert.equal(buildWindowsFilter(null, '.PDF'), 'PDF (*.pdf)|*.pdf');
  assert.equal(buildWindowsFilter(), 'All files (*.*)|*.*');
  assert.equal(buildWindowsFilter([], []), 'All files (*.*)|*.*');
});

test('Windows 虚拟根目录列出可用驱动器', { skip: !WINDOWS }, async () => {
  const drives = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => letter + ':\\').filter(existsSync);
  assert.ok(drives.length > 0);
  assert.deepEqual(await browseList({ path: '__DRIVES__', mode: 'file' }), {
    path: '__DRIVES__',
    home: homedir(),
    crumbs: [COMPUTER],
    entries: drives.map((root) => ({ name: root, path: root, kind: 'dir' })),
    truncated: false
  });
});

test('默认路径使用后备目录，并生成可逐级返回的面包屑', async (t) => {
  const base = await tempDirectory(t);
  const nested = join(base, '工作区', '论文');
  await mkdir(nested, { recursive: true });

  const result = await browseList({ fallbackRoot: nested });
  const { root } = parse(nested);
  const expected = WINDOWS ? [COMPUTER, { name: root.slice(0, -1), path: root }] : [{ name: '/', path: '/' }];
  const segments = nested.slice(root.length).split(sep);
  expected.push(...segments.map((name, index) => ({ name, path: join(root, ...segments.slice(0, index + 1)) })));
  assert.deepEqual(result, { path: nested, home: homedir(), crumbs: expected, entries: [], truncated: false });

  const withoutFallback = await browseList({ path: '', fallbackRoot: join(base, '不存在') });
  assert.equal(withoutFallback.path, homedir());
  assert.equal(withoutFallback.crumbs.at(-1)?.path, homedir());
});

test('浏览目录和文件时保留中文名称，按类型排序并筛选扩展名', async (t) => {
  const root = await tempDirectory(t);
  const names = ['zeta', 'alpha', '论文与图表'];
  await Promise.all([
    ...names.map((name) => mkdir(join(root, name))),
    writeFile(join(root, 'a.typ'), ''),
    writeFile(join(root, '研究结果.TYP'), ''),
    writeFile(join(root, '.隐藏.typ'), ''),
    writeFile(join(root, 'notes.md'), '')
  ]);

  const directories = names.sort((a, b) => a.localeCompare(b)).map((name) => ({
    name, path: join(root, name), kind: 'dir'
  }));
  assert.deepEqual((await browseList({ path: root, mode: 'folder' })).entries, directories);

  const files = ['a.typ', '.隐藏.typ', '研究结果.TYP'].sort((a, b) => a.localeCompare(b)).map((name) => ({
    name, path: join(root, name), kind: 'file', ...(name.startsWith('.') ? { hidden: true } : {})
  }));
  assert.deepEqual((await browseList({ path: root, mode: 'file', extensions: ['.tYp'] })).entries, [...directories, ...files]);
  const unfiltered = await browseList({ path: root, mode: 'file' });
  assert.equal(unfiltered.entries.length, directories.length + files.length + 1);
  assert.ok(unfiltered.entries.some((entry) => entry.name === 'notes.md' && entry.kind === 'file'));
});

test('将目录链接识别为文件夹，并报告无法读取的路径', async (t) => {
  const root = await tempDirectory(t);
  const directory = join(root, '真实目录');
  const link = join(root, '目录链接');
  const file = join(root, '文件.typ');
  await mkdir(directory);
  await symlink(directory, link, WINDOWS ? 'junction' : 'dir');
  await writeFile(file, '');

  assert.ok((await browseList({ path: root })).entries.some((entry) => entry.path === link && entry.kind === 'dir'));
  await assert.rejects(browseList({ path: join(root, '不存在') }), /无法读取目录.*ENOENT/u);
  await assert.rejects(browseList({ path: file }), /无法读取目录.*ENOTDIR/u);
});

test('浏览结果在 500 项处截断，并按排序结果返回', async (t) => {
  const root = await tempDirectory(t);
  const names = Array.from({ length: 500 }, (_, index) => '目录-' + String(index).padStart(3, '0'));
  await Promise.all(names.map((name) => mkdir(join(root, name))));
  const full = await browseList({ path: root });
  assert.equal(full.entries.length, 500);
  assert.equal(full.truncated, false);

  await mkdir(join(root, '目录-500'));
  const truncated = await browseList({ path: root });
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.entries.map((entry) => entry.name), names);
});

test('创建目录接受修剪后的名称，并拒绝非法名称、无效父目录和同名路径', async (t) => {
  const root = await tempDirectory(t);
  const created = join(root, '新的文件夹');
  assert.deepEqual(await browseMkdir({ parent: root, name: ' 新的文件夹 ' }), { path: created });
  assert.ok((await stat(created)).isDirectory());
  for (const name of ['.', '..', 'foo/bar', 'foo\\bar', 'bad:name', '', '   ', '换行\n']) {
    await assert.rejects(browseMkdir({ parent: root, name }), /文件夹名称无效/u);
  }
  await assert.rejects(browseMkdir({ parent: root, name: '新的文件夹' }), /已存在/u);
  await assert.rejects(browseMkdir({ parent: join(root, '不存在'), name: '新目录' }), /无法访问父文件夹/u);

  const file = join(root, '文件.typ');
  await writeFile(file, '');
  await assert.rejects(browseMkdir({ parent: file, name: '新目录' }), /不是文件夹/u);
});
