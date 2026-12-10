// Orca Typwriter persistent state: ~/.orca-typwriter/state.json
// Isolated from DSH (~/.dsh/typwriter) and Antigravity (~/.gemini/antigravity/typwriter).
// Worker and MCP server share this file via force-reloading reads and atomic writes.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function orcaDataHome(env = process.env) {
  if (env.TYPWRITER_STATE_DIR) return env.TYPWRITER_STATE_DIR;
  if (env.ORCA_TYPWRITER_HOME) return env.ORCA_TYPWRITER_HOME;
  return join(homedir(), '.orca-typwriter');
}

export function orcaBinDir(env = process.env) {
  if (env.TYPWRITER_BIN_DIR) return env.TYPWRITER_BIN_DIR;
  return join(orcaDataHome(env), 'bin');
}

// Compatibility alias for upstream host modules synced from dsh-typwriter (rpc.js / acp.js)
export const dshHome = orcaDataHome;

const EMPTY = { activeRoot: null, settings: {} };

export class Store {
  constructor(root = orcaDataHome()) {
    this.root = root;
    this.file = join(root, 'state.json');
    this.state = null;
    this.saving = null;
  }

  async load(force = false) {
    if (this.state && !force) return this.state;
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = { ...EMPTY, ...parsed };
    } catch {
      this.state = { ...EMPTY };
    }
    return this.state;
  }

  /** Serialized atomic writes (tmp + rename) */
  async save(patch) {
    const next = { ...(await this.load(true)), ...patch };
    this.state = next;
    this.saving = (this.saving || Promise.resolve())
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
        await rename(tmp, this.file);
      })
      .catch((e) => {
        console.error('[typwriter] state save failed', e);
      });
    return this.saving.then(() => next);
  }

  async getSettings() {
    return (await this.load(true)).settings || {};
  }

  async setSettings(partial) {
    const cur = await this.getSettings();
    const next = { ...cur, ...(partial || {}) };
    await this.save({ settings: next });
    return next;
  }

  async getActiveRoot() {
    return (await this.load(true)).activeRoot || null;
  }

  async setActiveRoot(root) {
    await this.save({ activeRoot: root });
    return root;
  }
}
