// Templates: the ones a user saves from their own projects, and the Typst Universe gallery.
//
// Ported from dsh-typwriter's electron/src/templates/* (userTemplates, templateCopy, templateNaming,
// templateStaging, templateSurvey, typstUniverse, universeUnpack) into one module; the IPC lived in
// ipc/templatesIpc.ts and is, here, in src/orca/orca-rpc.js, which confines every project folder to
// the open workspace before it reaches this file. The registry's addresses and `fetch` are
// injected, so a test can serve the whole gallery from one loopback server.
//
// A saved template is one folder under <data>/templates: template.json is what the starter picker
// shows, files/ is the project as it was saved. A template saved as its Git remote has no files/:
// the renderer clones the address each time it is used. Typst Universe goes online only when the
// gallery asks: its index, a thumbnail, and the one package the author picked.

import { execFile } from 'node:child_process';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buffer, text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { isRemoteUrl, withoutSignIn } from '../orca/orca-git.js';
import { discardBody, limitedBody } from './doi.js';

// ---- naming -----------------------------------------------------------------------------------------

const MAX_SLUG = 48;
// a folder called con or aux cannot be created on Windows, extension or not
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/;

/** the name as a folder name: lowercase ASCII letters, digits and dashes */
export function templateSlug(name) {
  const slug = name
    .normalize('NFKD')
    // eslint-disable-next-line no-misleading-character-class
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_SLUG)
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'template';
  return WINDOWS_RESERVED.test(slug) ? `template-${slug}` : slug;
}

/**
 * The slug, or the slug with the first free number after it.
 *
 * Compared without case: macOS and Windows filesystems treat "Paper" and "paper" as one folder, and
 * two names differing only in punctuation ("My paper!" and "my paper?") share a slug anyway.
 */
export function uniqueTemplateId(name, taken) {
  const base = templateSlug(name);
  const used = new Set(taken.map((id) => id.toLowerCase()));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** an id the renderer sent back: one plain folder name, never a path or a hidden folder */
export function isTemplateId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(id) && id.length <= MAX_SLUG + 12;
}

// ---- copying, without ever overwriting ----------------------------------------------------------------

/**
 * A root-relative path the renderer named, checked before anything is read or written through it:
 * relative, and never climbing out of the folder it is joined to.
 */
export function isInsidePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  const parts = normalize(rel).split(/[\\/]/);
  return !parts.includes('..');
}

/** copy one file, creating its folders; false when the destination already exists */
export async function copyNew(from, to) {
  await mkdir(dirname(to), { recursive: true });
  try {
    // EXCL, not a stat first: the check and the write are one step, so a file that appears in
    // between is still never replaced
    await copyFile(from, to, constants.COPYFILE_EXCL);
    return true;
  } catch (e) {
    if (e?.code === 'EEXIST') return false;
    throw e;
  }
}

/**
 * Copy every file under `from` into the same place under `to`, keeping any file already there.
 *
 * The folder a template lands in is the user's: it may already hold a references.bib or a figure,
 * and those win. Symbolic links are skipped rather than followed, so a link can never pull in
 * something from outside the template, and so is any `.git`.
 */
export async function copyMissing(from, to) {
  const entries = await readdir(from, { withFileTypes: true });
  for (const e of entries) {
    // a clone's history stays behind: the folder becomes the author's project, not the template's repository
    if (e.name === '.git') continue;
    const src = join(from, e.name);
    const dest = join(to, e.name);
    if (e.isDirectory()) await copyMissing(src, dest);
    else if (e.isFile()) await copyNew(src, dest);
  }
}

/** a root-relative path in the platform's own separators */
export function nativeRel(rel) {
  return rel.split(/[\\/]/).join(sep);
}

// ---- saved templates ----------------------------------------------------------------------------------

export const TEMPLATE_LANGS = Object.freeze(['latex', 'typst']);

const MANIFEST = 'template.json';
const FILES_DIR = 'files';
const MAX_NAME = 120;
const MAX_DESCRIPTION = 500;
// a save or a download that died halfway leaves its work folder behind; old enough, nobody owns it
const STALE_WORK_MS = 60 * 60 * 1000;

const cleanText = (text, max) => (typeof text === 'string' ? text.trim().slice(0, max) : '');

function manifestOf(raw, id) {
  if (!raw || typeof raw !== 'object') return null;
  const name = cleanText(raw.name, MAX_NAME);
  const lang = TEMPLATE_LANGS.includes(raw.lang) ? raw.lang : null;
  if (!name || !lang || !isInsidePath(raw.mainFile)) return null;
  const remote = typeof raw.remote === 'string' && isRemoteUrl(raw.remote) ? raw.remote.trim() : undefined;
  return {
    id,
    name,
    description: cleanText(raw.description, MAX_DESCRIPTION),
    lang,
    mainFile: raw.mainFile,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    ...(remote ? { remote } : {})
  };
}

async function readManifest(dir, id) {
  try {
    return manifestOf(JSON.parse(await readFile(join(dir, id, MANIFEST), 'utf8')), id);
  } catch {
    return null;
  }
}

async function writeManifest(folder, t) {
  // the id is the folder's name, so it is not stored twice
  const stored = { name: t.name, description: t.description, lang: t.lang, mainFile: t.mainFile, createdAt: t.createdAt, remote: t.remote };
  await writeFile(join(folder, MANIFEST), `${JSON.stringify(stored, null, '\t')}\n`, 'utf8');
}

/** drops work folders (".saving-*", ".staging/*") that a crash left behind */
async function sweepStaleWork(dir) {
  const now = Date.now();
  async function sweep(parent, match) {
    let names;
    try {
      names = await readdir(parent);
    } catch {
      return;
    }
    for (const name of names.filter(match)) {
      const path = join(parent, name);
      const age = now - (await stat(path).catch(() => ({ mtimeMs: now }))).mtimeMs;
      if (age > STALE_WORK_MS) await rm(path, { recursive: true, force: true }).catch(() => {});
    }
  }
  await sweep(dir, (name) => name.startsWith('.saving-'));
  await sweep(join(dir, '.staging'), () => true);
}

/** every readable template, by name; a folder without a valid template.json is not one */
export async function listUserTemplates(dir) {
  await sweepStaleWork(dir);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = await Promise.all(entries.filter((e) => e.isDirectory() && isTemplateId(e.name)).map((e) => readManifest(dir, e.name)));
  return found.filter((t) => !!t).sort((a, b) => a.name.localeCompare(b.name));
}

function checkRequest(req) {
  if (!cleanText(req.name, MAX_NAME)) throw new Error('A template needs a name.');
  if (!TEMPLATE_LANGS.includes(req.lang)) throw new Error('Unknown template format.');
  if (req.replaceId !== undefined && !isTemplateId(req.replaceId)) throw new Error('Unknown template.');
  if (req.remote !== undefined) {
    // the main file is only where a clone should open, if the repository still has it
    if (typeof req.remote !== 'string' || !isRemoteUrl(req.remote)) throw new Error('That Git address cannot be used.');
    if (!isInsidePath(req.mainFile)) throw new Error('The main file lies outside the folder.');
    return;
  }
  if (!Array.isArray(req.files) || !req.files.every(isInsidePath)) throw new Error('A template file lies outside the folder.');
  if (!isInsidePath(req.mainFile) || !req.files.includes(req.mainFile)) throw new Error('The main file is not among the files to save.');
}

/** rename `work` to `dest`, setting the old `dest` aside first and putting it back on failure */
async function replaceWith(work, dest) {
  const previous = `${work}-previous`;
  const hadPrevious = await rename(dest, previous).then(
    () => true,
    () => false
  );
  try {
    await rename(work, dest);
  } catch (e) {
    if (hadPrevious) await rename(previous, dest).catch(() => {});
    throw e;
  }
  if (hadPrevious) await rm(previous, { recursive: true, force: true }).catch(() => {});
}

/**
 * Copy the chosen files into a new template (or over `replaceId`).
 *
 * Built in a hidden work folder and renamed into place only once complete, so a failure halfway -
 * a file that cannot be read, a full disk - never leaves a half template in the picker. A replace
 * swaps the folders: the old template is only removed once the new one is in its place.
 */
export async function saveUserTemplate(dir, req) {
  if (!req || typeof req !== 'object') throw new Error('A template needs a name.');
  checkRequest(req);
  if (typeof req.root !== 'string' || !req.root) throw new Error('Missing folder');
  await mkdir(dir, { recursive: true });
  const work = join(dir, `.saving-${randomUUID().slice(0, 8)}`);
  try {
    await mkdir(work);
    // a token in the address stays out of template.json; a private repository asks to sign in instead
    const remote = req.remote === undefined ? undefined : withoutSignIn(req.remote.trim());
    if (!remote) for (const rel of req.files) await copyNew(join(req.root, nativeRel(rel)), join(work, FILES_DIR, nativeRel(rel)));
    const taken = (await readdir(dir)).filter(isTemplateId);
    const id = req.replaceId ?? uniqueTemplateId(req.name, taken);
    const template = {
      id,
      name: cleanText(req.name, MAX_NAME),
      description: cleanText(req.description, MAX_DESCRIPTION),
      lang: req.lang,
      mainFile: req.mainFile,
      createdAt: Date.now(),
      ...(remote ? { remote } : {})
    };
    await writeManifest(work, template);
    if (req.replaceId) await replaceWith(work, join(dir, id));
    else await rename(work, join(dir, id));
    return template;
  } catch (e) {
    await rm(work, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

export async function updateUserTemplate(dir, id, name, description) {
  if (!isTemplateId(id)) throw new Error('Unknown template.');
  const current = await readManifest(dir, id);
  if (!current) throw new Error('That template no longer exists.');
  const next = { ...current, name: cleanText(name, MAX_NAME) || current.name, description: cleanText(description, MAX_DESCRIPTION) };
  await writeManifest(join(dir, id), next);
  return next;
}

export async function deleteUserTemplate(dir, id) {
  if (!isTemplateId(id)) throw new Error('Unknown template.');
  await rm(join(dir, id), { recursive: true, force: true });
}

/** copy a template into `root`, keeping the user's own files; returns the absolute main file */
export async function applyUserTemplate(dir, id, root) {
  if (!isTemplateId(id)) throw new Error('Unknown template.');
  const template = await readManifest(dir, id);
  if (!template) throw new Error('That template no longer exists.');
  if (template.remote) throw new Error('That template is cloned from its Git address.');
  await copyMissing(join(dir, id, FILES_DIR), root);
  return join(root, nativeRel(template.mainFile));
}

// ---- staging: where a Universe template is unpacked before it joins the project ----------------------------
//
// tinymist's init refuses a folder that is not empty, and a project folder rarely is: .git,
// .texpile or a file the user dropped in first all count. So a template is unpacked into an empty
// folder of ours, and the result is copied across the way a saved template is, keeping the user's files.

const stagingRoot = (templatesDir) => join(templatesDir, '.staging');

/** a folder the renderer handed back, accepted only if it is one of ours */
export function ownStagedDir(templatesDir, dir) {
  if (typeof dir !== 'string') throw new Error('Unknown staging folder.');
  const inside = relative(stagingRoot(templatesDir), resolve(dir));
  if (!inside || inside.startsWith('..') || isAbsolute(inside) || /[\\/]/.test(inside)) throw new Error('Unknown staging folder.');
  return resolve(dir);
}

/** a fresh, empty folder to unpack a template into */
export async function createStagedDir(templatesDir) {
  const dir = join(stagingRoot(templatesDir), randomUUID());
  await mkdir(dir, { recursive: true });
  return dir;
}

/** copy what was unpacked into `root` (never overwriting), then drop the staging folder */
export async function adoptStagedDir(templatesDir, dir, root) {
  const staged = ownStagedDir(templatesDir, dir);
  try {
    await copyMissing(staged, root);
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}

export async function discardStagedDir(templatesDir, dir) {
  await rm(ownStagedDir(templatesDir, dir), { recursive: true, force: true });
}

// ---- what "Save as template" would copy ----------------------------------------------------------------
//
// Every file, with its size, minus the folders the scan and search treat as noise (dot folders
// such as .git and .texpile, node_modules, Draft mode's _draft, and build output). Which of these
// files are compile scratch is the renderer's call.

export const SCAN_IGNORE_DIRS = Object.freeze(new Set(['node_modules', '_draft', 'build', 'dist', 'out', 'output']));
export const SURVEY_MAX_FILES = 2000;
const MAX_DEPTH = 16;

const skipDir = (name) => name.startsWith('.') || SCAN_IGNORE_DIRS.has(name);

class SurveyWalk {
  files = [];
  truncated = false;

  constructor(maxFiles) {
    this.maxFiles = maxFiles;
  }

  async walk(dir, rel, depth) {
    if (depth > MAX_DEPTH || this.truncated) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (this.truncated) return;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      // symbolic links are not followed: a link to a parent folder would never end, and one to a
      // library elsewhere on disk is not part of the project
      if (e.isDirectory()) {
        if (!skipDir(e.name)) await this.walk(join(dir, e.name), childRel, depth + 1);
      } else if (e.isFile()) {
        await this.add(join(dir, e.name), childRel);
      }
    }
  }

  async add(abs, rel) {
    if (this.files.length >= this.maxFiles) {
      this.truncated = true;
      return;
    }
    try {
      this.files.push({ path: rel, size: (await stat(abs)).size });
    } catch {
      /* vanished mid-walk */
    }
  }
}

/** the project's files, stopping once there are more than `maxFiles` of them */
export async function surveyProject(root, maxFiles = SURVEY_MAX_FILES) {
  const walk = new SurveyWalk(maxFiles);
  await walk.walk(root, '', 0);
  return { files: walk.files, truncated: walk.truncated, limit: maxFiles };
}

// ---- the Typst Universe gallery -------------------------------------------------------------------------
//
// packages.typst.org's package index, cut down to the entries that are templates, at the newest
// version the user's tinymist can compile. Fetched only when the user opens the gallery.

export const UNIVERSE_ENDPOINTS = Object.freeze({
  index: 'https://packages.typst.org/preview/index.json',
  thumbnails: 'https://packages.typst.org/preview/thumbnails',
  packages: 'https://packages.typst.org/preview'
});

const UNIVERSE_TIMEOUT_MS = 20_000;
const INDEX_BYTES = 16 * 1024 * 1024;
const THUMBNAIL_BYTES = 2 * 1024 * 1024;
const ARCHIVE_BYTES = 64 * 1024 * 1024;
// the list barely changes within a sitting; reopening the gallery should not download it again
const INDEX_FRESH_MS = 15 * 60 * 1000;
const PACKAGE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const PACKAGE_VERSION = /^\d+\.\d+\.\d+$/;

const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);

// a manifest names an author as "Name <email, url or @handle>"
function authorName(author) {
  const contact = author.indexOf('<');
  return (contact < 0 ? author : author.slice(0, contact)).trim();
}

/** true when version `a` is newer than `b` (both start X.Y.Z) */
export function newer(a, b) {
  const pa = a.split(/[.-]/, 3).map(Number);
  const pb = b.split(/[.-]/, 3).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}

/** the manifest's `compiler`, the oldest Typst the version builds with, is not newer than `typst` */
function buildsWith(entry, typst) {
  const compiler = entry.compiler;
  if (!typst || !/^\d+\.\d+\.\d+/.test(typst) || typeof compiler !== 'string' || !PACKAGE_VERSION.test(compiler)) return true;
  return !newer(compiler, typst);
}

function templateOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const template = entry.template;
  if (typeof entry.name !== 'string' || !PACKAGE_NAME.test(entry.name)) return null;
  if (typeof entry.version !== 'string' || !PACKAGE_VERSION.test(entry.version)) return null;
  if (!template || typeof template !== 'object' || typeof template.entrypoint !== 'string') return null;
  return {
    name: entry.name,
    version: entry.version,
    description: typeof entry.description === 'string' ? entry.description : '',
    authors: strings(entry.authors).map(authorName).filter(Boolean),
    keywords: strings(entry.keywords),
    categories: strings(entry.categories),
    thumbnail: typeof template.thumbnail === 'string'
  };
}

/**
 * The templates in a package index, one per package at its newest version, by name. With `typst`,
 * the Typst version tinymist compiles with, a version that needs a newer Typst is passed over.
 *
 * The index lists every version of every package; only the ones with a `template` section are
 * templates. Anything malformed is skipped rather than failing the list: the name and version end
 * up in a URL and in the package spec handed to tinymist, so they are checked strictly.
 */
export function templatesFromIndex(index, typst = null) {
  const newest = new Map();
  for (const entry of Array.isArray(index) ? index : []) {
    const t = templateOf(entry);
    if (!t || !buildsWith(entry, typst)) continue;
    const seen = newest.get(t.name);
    if (!seen || newer(t.version, seen.version)) newest.set(t.name, t);
  }
  return [...newest.values()].sort((a, b) => a.name.localeCompare(b.name));
}

let cached = null;

/** forget the cached list; for tests */
export function clearTemplateIndexCache() {
  cached = null;
}

async function downloadIndex(fetch, userAgent, url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(UNIVERSE_TIMEOUT_MS) });
    if (!res.ok) {
      discardBody(res);
      return { ok: false, reason: 'failed', error: `HTTP ${res.status}` };
    }
    const index = JSON.parse(await text(limitedBody(res, INDEX_BYTES)));
    if (!Array.isArray(index) || !index.some(templateOf)) return { ok: false, reason: 'failed', error: 'The index lists no templates.' };
    return { ok: true, index };
  } catch (e) {
    const reason = e instanceof RangeError || e instanceof SyntaxError ? 'failed' : 'offline';
    return { ok: false, reason, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Share the raw index even during a cold fetch. Each caller filters for its own Typst version. */
export async function fetchTemplateIndex(fetch, userAgent, typst = null, endpoints = UNIVERSE_ENDPOINTS) {
  if (!cached || cached.url !== endpoints.index || Date.now() >= cached.expires) {
    const entry = { url: endpoints.index, expires: Infinity };
    entry.result = downloadIndex(fetch, userAgent, entry.url).then((result) => {
      if (result.ok) entry.expires = Date.now() + INDEX_FRESH_MS;
      else if (cached === entry) cached = null;
      return result;
    });
    cached = entry;
  }
  const result = await cached.result;
  return result.ok ? { ok: true, templates: templatesFromIndex(result.index, typst) } : result;
}

/** the address of a package's files, strictly by name and version: both end up in the address */
export function packageUrl(name, version, endpoints = UNIVERSE_ENDPOINTS) {
  if (typeof name !== 'string' || typeof version !== 'string' || !PACKAGE_NAME.test(name) || !PACKAGE_VERSION.test(version)) return null;
  return `${endpoints.packages}/${name}-${version}.tar.gz`;
}

export function thumbnailUrl(name, version, endpoints = UNIVERSE_ENDPOINTS) {
  if (!PACKAGE_NAME.test(name) || !PACKAGE_VERSION.test(version)) return null;
  return `${endpoints.thumbnails}/${name}-${version}-small.webp`;
}

/** a template's preview image; the page cannot load it itself, its CSP allows no remote images */
export async function fetchThumbnail(fetch, userAgent, name, version, endpoints = UNIVERSE_ENDPOINTS) {
  const url = typeof name === 'string' && typeof version === 'string' ? thumbnailUrl(name, version, endpoints) : null;
  if (!url) return { ok: false };
  try {
    const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(UNIVERSE_TIMEOUT_MS) });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !type.startsWith('image/')) {
      discardBody(res);
      return { ok: false };
    }
    const bytes = await buffer(limitedBody(res, THUMBNAIL_BYTES));
    return { ok: true, bytes: { base64: bytes.toString('base64') }, type };
  } catch {
    return { ok: false };
  }
}

// ---- unpacking the package the author picked -------------------------------------------------------------

const DOWNLOAD_TIMEOUT_MS = 120_000;
const EXTRACT_TIMEOUT_MS = 60_000;

/** the tar that can read the archive: Windows 10 1803 and later ship bsdtar in System32, named by
 *  absolute path (it reads zip as well as tar); elsewhere any tar on PATH reads .tar.gz */
export function tarCommand(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return 'tar';
  return join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tar.exe');
}

/** the [template] table of a package's typst.toml; null when the package is not a template */
export function templateManifest(toml) {
  const table = /^\s*\[template\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(toml)?.[1];
  if (table === undefined) return null;
  const stringKey = (name) => new RegExp(`^\\s*${name}\\s*=\\s*(?:"([^"\\\\]*)"|'([^']*)')`, 'm').exec(table);
  const path = stringKey('path');
  const entrypoint = stringKey('entrypoint');
  if (!path || !entrypoint) return null;
  return { path: path[1] ?? path[2], entrypoint: entrypoint[1] ?? entrypoint[2] };
}

/** `rel` under `base`, or null when it climbs out; manifest paths are written with forward slashes */
function inside(base, rel) {
  const full = resolve(base, ...rel.split('/'));
  return full === base || full.startsWith(base + sep) ? full : null;
}

function untar(archive, into, platform = process.platform, env = process.env) {
  return new Promise((done, fail) => {
    execFile(
      tarCommand(platform, env),
      ['-xzf', archive, '-C', into],
      { timeout: EXTRACT_TIMEOUT_MS, windowsHide: true },
      (err, _out, stderr) => (err ? fail(new Error(String(stderr).trim().split(/\r?\n/)[0] || err.message)) : done())
    );
  });
}

/**
 * Download `name`:`version` and copy its template into the empty folder `dir`; resolves to the entry
 * file, relative to `dir`. The tarball is unpacked with the system tar into a private work folder,
 * and only the folder the manifest names is copied on, so a package can put nothing where it was
 * not asked to.
 */
export async function unpackUniverseTemplate(fetch, userAgent, name, version, dir, endpoints = UNIVERSE_ENDPOINTS, tar = {}) {
  const url = packageUrl(name, version, endpoints);
  if (!url) throw new Error('Unknown template.');
  const work = await mkdtemp(join(tmpdir(), 'typwriter-universe-'));
  try {
    const archive = join(work, 'package.tar.gz');
    try {
      const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
      const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal });
      if (!res.ok) {
        discardBody(res);
        throw new Error(`HTTP ${res.status}`);
      }
      await pipeline(limitedBody(res, ARCHIVE_BYTES), createWriteStream(archive), { signal });
    } catch (e) {
      throw new Error(`failed to download package (${e instanceof Error ? e.message : String(e)})`, { cause: e });
    }
    const pkg = join(work, 'package');
    await mkdir(pkg);
    await untar(archive, pkg, tar.platform, tar.env);
    const manifest = templateManifest(await readFile(join(pkg, 'typst.toml'), 'utf8'));
    if (!manifest) throw new Error(`${name} is not a template`);
    const templateDir = inside(pkg, manifest.path);
    const entry = templateDir && inside(templateDir, manifest.entrypoint);
    if (!templateDir || !entry || !(await stat(entry).catch(() => null))?.isFile()) throw new Error(`${name} names a template entry file it does not ship`);
    await cp(templateDir, dir, { recursive: true, force: false, errorOnExist: false });
    return { entryPath: manifest.entrypoint.split('/').filter((p) => p && p !== '.').join('/') };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}
