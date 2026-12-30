// Local History, as VS Code keeps it (workbench.localHistory): every save of a file puts a copy of
// it under the app's own data, so the work between two versions is not protected only by undo.
// Same layout as VS Code's User/History: a folder per file, named by a hash of its path, holding
// the copies and an entries.json that lists them.
//
// Ported from dsh-typwriter's electron/src/localHistory.ts; it was pure Node there too, so the
// logic is kept as it was. Only the IPC wrapper differs: Orca's is in src/orca/orca-rpc.js, which
// confines every path to the open workspace before it reaches here.
//
// VS Code's rules assume saving by hand. Typwriter saves 1.5 s after typing stops, so they are tuned
// for that, as writing tools keep history (Obsidian: a snapshot at most every 5 minutes, kept 7
// days):
// - saves from the same source go into the current copy until it is 5 minutes old, then a new one
//   starts: an hour of writing is about twelve copies, however often it paused. A copy kept before
//   a Reload, Discard or Restore, and one the author named, stays as it is
// - copies are kept by age: every one for 7 days, then the last of each day for 30 days. A copy the
//   author named is kept until they delete it
// - files up to 1 MB (a long .bib is well over VS Code's 256 KB), and all of it together under a cap
//   that removes the oldest first
// A rename or move carries the entries along.
//
// A portable Typwriter files a project on its own drive by the path from that drive's root, so the
// history travels with the drive whatever letter it is given on the next computer, and stays put
// when the app's folder is moved about on it.
//
// Nothing here reads the file being tracked: the window hands over what it saved, so a path can
// never be used to pull an arbitrary file into the history and read it back out.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, normalize, parse, resolve, sep } from 'node:path';

export const LOCAL_HISTORY_LIMITS = Object.freeze({
  mergeWindowMs: 5 * 60_000,
  maxFileSize: 1024 * 1024,
  keepAllMs: 7 * 24 * 60 * 60_000,
  keepDailyMs: 30 * 24 * 60 * 60_000,
  /** a backstop for a file saved without pause for weeks; age decides long before this */
  maxEntries: 1000,
  maxTotalBytes: 300 * 1024 * 1024
});

/** what Typwriter records on its own; any other source is a name the author gave the copy */
const RECORDED = new Set([undefined, 'restored', 'renamed', 'moved', 'before-discard', 'before-restore', 'before-reload', 'shared']);

const ENTRIES_FILE = 'entries.json';
const ID_RE = /^[A-Za-z0-9]{4}(\.[^\\/]{1,32})?$/;

/** an entry the author named, which stays until they delete it */
const named = (entry) => !RECORDED.has(entry.source);

/** four characters and the file's extension, as VS Code names a copy; never one the file already
 *  has, compared as macOS's and Windows's disks do, without case: "aB3d" there is "Ab3D", and the
 *  new copy would be written over an older one */
function randomId(resource, taken) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const ext = extname(resource);
  const used = new Set(taken.map((e) => e.id.toLowerCase()));
  for (;;) {
    const stem = [...randomBytes(4)].map((b) => alphabet[b % alphabet.length]).join('');
    // an extension load() would not recognise (too long, or a name ending in ".") is left off:
    // a copy it cannot list is never shown, trimmed or removed
    const id = ID_RE.test(stem + ext) ? stem + ext : stem;
    if (!used.has(id.toLowerCase())) return id;
  }
}

/** the calendar day a time falls on, where the author is */
function dayOf(timestamp) {
  return new Date(timestamp).toDateString();
}

// Preserve order (including ties in snapshot timestamps) without opening every file at once.
async function statCopies(items, pathOf, project) {
  const out = [];
  const batch = 16;
  for (let i = 0; i < items.length; i += batch) {
    const group = items.slice(i, i + batch);
    const stats = await Promise.all(group.map((item) => stat(pathOf(item)).catch(() => null)));
    stats.forEach((info, j) => {
      if (info) out.push(project(group[j], info));
    });
  }
  return out;
}

export class LocalHistory {
  #pending = new Map();
  #barrier = Promise.resolve();
  #limits;
  #home;
  #base;

  /** `home`: where the history lives. `limits`: overrides for tests. `base`: the portable app's
   *  folder; a project on its drive is filed from the drive's root */
  constructor(home, limits = {}, base = undefined) {
    this.#home = home;
    this.#limits = { ...LOCAL_HISTORY_LIMITS, ...limits };
    this.#base = base;
  }

  get home() {
    return this.#home;
  }

  // Only operations sharing an entries.json must wait for one another.
  #queueFile(resource, op) {
    const key = this.#key(resource);
    const next = (this.#pending.get(key) ?? this.#barrier).then(op);
    const release = () => {
      if (this.#pending.get(key) === tail) this.#pending.delete(key);
    };
    const tail = next.then(release, release);
    this.#pending.set(key, tail);
    return next;
  }

  // Moves, scans and global mutations fence all preceding and subsequent file operations.
  #queue(op) {
    const next = Promise.all([this.#barrier, ...this.#pending.values()]).then(op);
    this.#pending.clear();
    this.#barrier = next.then(() => undefined, () => undefined);
    return next;
  }

  /** how a path is written down: from the root of the portable app's drive when it is on it. Not
   *  from the app's folder, which the author may move to another folder on the drive */
  #stored(path) {
    const abs = resolve(path);
    if (!this.#base) return abs;
    const root = parse(abs).root;
    return root.toLowerCase() === parse(resolve(this.#base)).root.toLowerCase() ? abs.slice(root.length) || '.' : abs;
  }

  /** a path as it was written down, back to where it is on this computer */
  #absolute(stored) {
    return isAbsolute(stored) || !this.#base ? stored : resolve(parse(resolve(this.#base)).root, stored);
  }

  /** a path as it names a file here, case-folded where the file system folds case */
  #key(path) {
    const s = normalize(this.#stored(path));
    return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
  }

  #folder(resource) {
    return join(this.#home, createHash('sha1').update(this.#key(resource)).digest('hex').slice(0, 16));
  }

  /** the path a history folder's listing names, or null when it cannot be read */
  async #listedPath(name) {
    try {
      const resource = JSON.parse(await readFile(join(this.#home, name, ENTRIES_FILE), 'utf8')).resource;
      return typeof resource === 'string' ? this.#absolute(resource) : null;
    } catch {
      return null;
    }
  }

  /**
   * The file's entries, rebuilt from the copies in its folder as VS Code rebuilds them: entries.json
   * adds the labels and times. A listing lost or cut short (a crash while it was written) then
   * costs only labels; the copies stay listed, and are trimmed and removed like any other.
   */
  async #load(resource) {
    const dir = this.#folder(resource);
    let names;
    try {
      names = (await readdir(dir)).filter((n) => n !== ENTRIES_FILE && ID_RE.test(n));
    } catch {
      return { version: 1, resource: resolve(resource), entries: [] };
    }
    let listed = [];
    let path = resolve(resource);
    try {
      const parsed = JSON.parse(await readFile(join(dir, ENTRIES_FILE), 'utf8'));
      if (parsed && Array.isArray(parsed.entries)) listed = parsed.entries.filter((e) => ID_RE.test(e.id));
      if (typeof parsed?.resource === 'string') path = this.#absolute(parsed.resource);
    } catch {
      // no listing, or one that cannot be read: the copies alone, timed by when they were written
    }
    const present = new Set(names);
    const entries = listed.filter((e) => present.has(e.id));
    const known = new Set(entries.map((e) => e.id));
    const recovered = await statCopies(
      names.filter((id) => !known.has(id)),
      (id) => join(dir, id),
      (id, info) => ({ id, timestamp: info.mtimeMs })
    );
    for (const entry of recovered) entries.push(entry);
    entries.sort((a, b) => a.timestamp - b.timestamp);
    return { version: 1, resource: path, entries };
  }

  async #store(resource, model) {
    const dir = this.#folder(resource);
    if (!model.entries.length) {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    await mkdir(dir, { recursive: true });
    // written aside and renamed over the old one, so a crash leaves one listing or the other
    const aside = join(dir, `.${ENTRIES_FILE}.${randomBytes(4).toString('hex')}`);
    await writeFile(aside, JSON.stringify({ ...model, resource: this.#stored(model.resource) }));
    await rename(aside, join(dir, ENTRIES_FILE));
  }

  /**
   * Keep by age: every copy from the last 7 days, the last of each day before that up to 30 days,
   * nothing older; a copy the author named stays. The newest copy always stays, however old, so a
   * file left alone for a month keeps the text it was left with. Returns the ids dropped.
   */
  #thin(model, now) {
    const newest = model.entries.at(-1);
    const lastOfDay = new Map();
    for (const e of model.entries) lastOfDay.set(dayOf(e.timestamp), e);
    const kept = model.entries.filter((e) => {
      if (e === newest || named(e)) return true;
      const age = now - e.timestamp;
      if (age <= this.#limits.keepAllMs) return true;
      return age <= this.#limits.keepDailyMs && lastOfDay.get(dayOf(e.timestamp)) === e;
    });
    let excess = kept.length - this.#limits.maxEntries;
    const final = kept.filter((e) => !(excess > 0 && e !== newest && !named(e) && excess-- > 0));
    const retained = new Set(final);
    const dropped = model.entries.filter((e) => !retained.has(e)).map((e) => e.id);
    model.entries = final;
    return dropped;
  }

  async #trim(resource, model, now) {
    for (const id of this.#thin(model, now)) await rm(join(this.#folder(resource), id), { force: true });
  }

  /**
   * A save: a new entry, or the current one replaced when it came from the same kind of save and is
   * less than 5 minutes old. Nothing when the file is over the size limit, or the content is what
   * the last entry already holds. Resolves to the entry, or null when nothing was kept.
   */
  async add(resource, content, source, sourceDescription, timestamp = Date.now()) {
    if (Buffer.byteLength(content, 'utf8') > this.#limits.maxFileSize) return null;
    return this.#queueFile(resource, async () => {
      const model = await this.#load(resource);
      const dir = this.#folder(resource);
      const last = model.entries.at(-1);
      // a save that changed nothing adds nothing, whatever made the last entry: Ctrl+S right after a
      // rename or a restore would otherwise make a second copy of it (VS Code's tracker skips it
      // too). An entry the author asked for by name is kept regardless
      if (last && (last.source === source || !source)) {
        const previous = await readFile(join(dir, last.id), 'utf8').catch(() => null);
        if (previous === content) return last;
      }
      // only copies of the file as it is saved gather: one kept before a Reload, Discard or Restore
      // holds text nothing else has, and so does one the author named. A second Reload a minute
      // later would otherwise write over the first one's text
      const gathers = !source || source === 'shared' || source === 'renamed' || source === 'moved';
      if (last && gathers && last.source === source && timestamp - (last.started ?? last.timestamp) < this.#limits.mergeWindowMs) {
        await writeFile(join(dir, last.id), content);
        last.started ??= last.timestamp;
        last.timestamp = timestamp;
        // the window replacing a rename's entry with what is on disk keeps where it came from
        last.sourceDescription = sourceDescription ?? last.sourceDescription;
        await this.#store(resource, model);
        return last;
      }
      await mkdir(dir, { recursive: true });
      const entry = {
        id: randomId(resource, model.entries),
        timestamp,
        started: timestamp,
        ...(source ? { source } : {}),
        ...(sourceDescription ? { sourceDescription } : {})
      };
      model.entries.push(entry);
      // a file's first copy: its listing goes first, so the folder says whose it is before any copy
      // is in it. Copies with no listing belong to no file that all() or move() can name; a listing
      // whose copy never arrived loses only that entry (load() skips it)
      if (model.entries.length === 1) await this.#store(resource, model);
      await writeFile(join(dir, entry.id), content);
      await this.#trim(resource, model, timestamp);
      await this.#store(resource, model);
      return entry;
    });
  }

  /** oldest first, as VS Code keeps them */
  list(resource) {
    return this.#queueFile(resource, async () => (await this.#load(resource)).entries);
  }

  /** an entry's contents; null for an id the file's history does not list */
  read(resource, id) {
    return this.#queueFile(resource, async () => {
      const model = await this.#load(resource);
      if (!model.entries.some((e) => e.id === id)) return null;
      return readFile(join(this.#folder(resource), id), 'utf8').catch(() => null);
    });
  }

  /** Share one listing and one place in the file queue across all requested snapshots. */
  async readMany(resource, ids) {
    if (!Array.isArray(ids)) throw new TypeError('Expected an array of history ids');
    // Only scalar ids have meaningful map keys. Never coerce an object into a file name.
    const requested = [...new Set(ids.filter((id) => id === null || typeof id !== 'object'))];
    // Define even invalid keys (including "__proto__") as ordinary own properties.
    const contents = Object.fromEntries(requested.map((id) => [id, null]));
    const valid = requested.filter((id) => typeof id === 'string' && ID_RE.test(id));
    if (!valid.length) return contents;
    return this.#queueFile(resource, async () => {
      const model = await this.#load(resource);
      const present = new Set(model.entries.map((entry) => entry.id));
      const matches = valid.filter((id) => present.has(id));
      const dir = this.#folder(resource);
      const batch = 8;
      for (let i = 0; i < matches.length; i += batch) {
        await Promise.all(matches.slice(i, i + batch).map(async (id) => {
          contents[id] = await readFile(join(dir, id), 'utf8').catch(() => null);
        }));
      }
      return contents;
    });
  }

  remove(resource, id) {
    return this.#queueFile(resource, async () => {
      const model = await this.#load(resource);
      const at = model.entries.findIndex((e) => e.id === id);
      if (at < 0) return false;
      model.entries.splice(at, 1);
      await rm(join(this.#folder(resource), id), { force: true });
      await this.#store(resource, model);
      return true;
    });
  }

  /** VS Code's Rename: the entry's label, which is its source */
  rename(resource, id, label) {
    return this.#queueFile(resource, async () => {
      const name = label.trim();
      const model = await this.#load(resource);
      const entry = model.entries.find((e) => e.id === id);
      if (!entry || !name) return false;
      entry.source = name;
      await this.#store(resource, model);
      return true;
    });
  }

  /**
   * Every file with history under `under`, newest first, whether or not it is still there: VS
   * Code's Find Entry to Restore, which is how a deleted file's copies are found at all.
   */
  all(under) {
    return this.#queue(async () => {
      // a project at the root of a drive already ends in a separator; the portable app's own drive
      // root is stored as '.', and everything on it is under it
      const key = this.#key(under);
      const prefix = key === '.' ? '' : key.endsWith(sep) ? key : key + sep;
      let folders;
      try {
        folders = await readdir(this.#home);
      } catch {
        return [];
      }
      const found = [];
      for (const name of folders) {
        const resource = await this.#listedPath(name);
        if (resource === null || !this.#key(resource).startsWith(prefix)) continue;
        const { entries } = await this.#load(resource);
        if (entries.length) found.push({ resource, count: entries.length, newest: entries.at(-1).timestamp });
      }
      return found.sort((a, b) => b.newest - a.newest);
    });
  }

  /** VS Code's Delete All: every entry of every file */
  removeAll() {
    return this.#queue(() => rm(this.#home, { recursive: true, force: true }));
  }

  /** the space every copy together takes, in bytes */
  usage() {
    return this.#queue(async () => (await this.#sizes()).reduce((sum, c) => sum + c.size, 0));
  }

  /** every copy on disk, with its size and the file it belongs to */
  async #sizes(pruneAt) {
    let folders;
    try {
      folders = await readdir(this.#home);
    } catch {
      return [];
    }
    const copies = [];
    for (const name of folders) {
      const resource = await this.#listedPath(name);
      if (resource === null) continue;
      const model = await this.#load(resource);
      if (pruneAt !== undefined) {
        const before = model.entries.length;
        await this.#trim(resource, model, pruneAt);
        if (model.entries.length !== before) await this.#store(resource, model);
      }
      for (const entry of model.entries) copies.push({ name, resource, entry });
    }
    return statCopies(
      copies,
      ({ name, entry }) => join(this.#home, name, entry.id),
      ({ resource, entry }, info) => ({ resource, entry, size: info.size })
    );
  }

  /**
   * Housekeeping, run once in a while rather than on every save: every file's history thinned by
   * age (one left alone is otherwise never trimmed, since that happens on a save), then the oldest
   * copies removed, across every file, while all of it together is over the cap. A file's newest
   * copy goes last, and a named one not at all.
   */
  prune(now = Date.now()) {
    return this.#queue(async () => {
      const copies = await this.#sizes(now);
      let total = copies.reduce((sum, c) => sum + c.size, 0);
      if (total <= this.#limits.maxTotalBytes) return;
      const newest = new Map();
      for (const c of copies) newest.set(c.resource, Math.max(newest.get(c.resource) ?? 0, c.entry.timestamp));
      // oldest first, and each file's newest after every other copy. A named copy is not in it: the
      // author was told it stays until they delete it, and it is usually the oldest
      const order = copies
        .filter((c) => !named(c.entry))
        .sort(
          (a, b) =>
            Number(a.entry.timestamp === newest.get(a.resource)) - Number(b.entry.timestamp === newest.get(b.resource)) ||
            a.entry.timestamp - b.entry.timestamp
        );
      const drop = new Map();
      for (const c of order) {
        if (total <= this.#limits.maxTotalBytes) break;
        total -= c.size;
        drop.set(c.resource, (drop.get(c.resource) ?? new Set()).add(c.entry.id));
      }
      for (const [resource, ids] of drop) {
        const model = await this.#load(resource);
        model.entries = model.entries.filter((e) => !ids.has(e.id));
        for (const id of ids) await rm(join(this.#folder(resource), id), { force: true });
        await this.#store(resource, model);
      }
    });
  }

  /**
   * A file or folder was renamed or moved: every file under `from` takes its entries to its new
   * path, merged with any the new path already had, and gets one more entry saying where it was.
   * Nothing is read from disk here, so that entry starts as a copy of the file's own newest one; the
   * window then hands over what the file holds now (moveLocalHistory), which replaces it inside the
   * merge window, as VS Code's entry is a copy of the file itself. Resolves to the new paths.
   * `record` false (Keep local history turned off) takes the entries along and adds none.
   */
  move(from, to, record = true) {
    return this.#queue(async () => {
      const src = this.#key(from);
      // The file itself is found by its own folder, whose name comes from its path, so a listing
      // that cannot be read does not strand its copies under the old name (load() rebuilds it).
      // Files under a moved folder can only be found by their listings, where their paths are.
      const sources = [];
      if ((await this.#load(from)).entries.length) sources.push(resolve(from));
      let folders = [];
      try {
        folders = await readdir(this.#home);
      } catch {
        // nothing kept yet
      }
      for (const name of folders) {
        const resource = await this.#listedPath(name);
        if (resource !== null && this.#key(resource).startsWith(src + sep)) sources.push(resource);
      }
      const moved = [];
      for (const source of sources) {
        const target = resolve(to) + resolve(source).slice(resolve(from).length);
        if (await this.#carry(source, target, record)) moved.push(target);
      }
      return moved;
    });
  }

  /** One file's entries to its new path; false when it had none. The old folder is removed only
   *  once every copy is across: one another program holds open for a moment (an indexer, a virus
   *  scan on Windows) keeps the folder, and the rest with it, rather than being lost. */
  async #carry(source, target, record) {
    const carried = (await this.#load(source)).entries;
    if (!carried.length) return false;
    const fromDir = this.#folder(source);
    const toDir = this.#folder(target);
    // a rename that only changes case on macOS or Windows keeps the same folder: nothing to carry
    const same = fromDir === toDir;
    const into = same ? { version: 1, resource: target, entries: carried } : await this.#load(target);
    let complete = true;
    // this file's newest copy that made it across, which the entry below repeats: the newest in
    // `into` may be another file's, one deleted from the new path earlier
    let newest = same ? carried.at(-1) : undefined;
    if (!same) {
      await mkdir(toDir, { recursive: true });
      for (const entry of carried) {
        let bytes;
        try {
          bytes = await readFile(join(fromDir, entry.id));
        } catch (e) {
          if (e?.code !== 'ENOENT') complete = false;
          continue;
        }
        // compared without case, as macOS's and Windows's disks compare names: a copy the new path
        // already has under the same name would be written over, so this one gets a name of its own
        const taken = into.entries.some((e) => e.id.toLowerCase() === entry.id.toLowerCase());
        const copy = taken ? { ...entry, id: randomId(target, into.entries) } : entry;
        await writeFile(join(toDir, copy.id), bytes);
        into.entries.push(copy);
        newest = copy;
      }
      into.entries.sort((a, b) => a.timestamp - b.timestamp);
    }
    into.resource = target;
    const now = Date.now();
    if (newest && record) {
      const entry = {
        id: randomId(target, into.entries),
        timestamp: now,
        started: now,
        source: resolve(target, '..') === resolve(source, '..') ? 'renamed' : 'moved',
        sourceDescription: source
      };
      const bytes = await readFile(join(toDir, newest.id)).catch(() => null);
      if (bytes) {
        await writeFile(join(toDir, entry.id), bytes);
        into.entries.push(entry);
      }
    }
    // not thinned here: a move is not a reason to let go of anything, and the next save or prune()
    // does it by the same rules
    await this.#store(target, into);
    if (!same && complete) await rm(fromDir, { recursive: true, force: true });
    return true;
  }
}

/** The store for one Typwriter: `dataRoot` is the app's own data folder (never the project's). */
export function createLocalHistory(dataRoot, limits = {}) {
  return new LocalHistory(join(dataRoot, 'History'), limits);
}
