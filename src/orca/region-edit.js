// Selection ("圈选") edits in a throwaway Orca agent.
//
// Each edit launches its own terminal agent in the paper folder's workspace, with the model the AI
// settings name (`regionEditModel`), watches it through `orca agent list` until it finishes, and
// once the writer keeps or reverts the change closes its terminal for good (`orca terminal close`
// ends the agent process and removes the tab). Orca offers no way to delete a chat, which is why the
// edit runs as a terminal agent rather than a chat.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runOrcaJson } from './orca-cli.js';
import { AGENT_EDIT_NOTE, diffSnapshot, paperDirectoryNote, presetHeader, restoreSnapshot, scanTypFiles } from './orca-session.js';

const POLL_MS = 1500;
/** An agent that has not reported to Orca by then may be stuck on a prompt in its terminal. */
const PROBE_AFTER_MS = 20_000;
const PROBE_EVERY_MS = 6_000;
const EDIT_TIMEOUT_MS = 10 * 60_000;
const LAUNCH_TIMEOUT_MS = 60_000;

/** Terminal screens that wait on a person before the agent starts (first-run warnings, trust dialogs). */
const WAITING_SCREENS = [
  /Bypass Permissions mode/i,
  /Enter to confirm/i,
  /Do you trust/i,
  /trust (?:this|the) (?:folder|files|directory|workspace)/i,
  /Yes, I accept/i,
  /\(y\/n\)|\[y\/N\]|\[Y\/n\]/
];

const ACTIVE = new Set(['working', 'attention']);

function normalizeCwd(cwd) {
  return String(cwd || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

export class RegionEditManager {
  /**
   * @param {{
   *   store: any,
   *   sessions: { getCurrentSelection(): Promise<{ provider: string, model: string | null, reasoningEffort: string | null }>,
   *               findWorkspaceSelector(cwd: string): Promise<{ selector: string | null, isSubfolder: boolean }> },
   *   cli?: { runOrcaJson: typeof runOrcaJson }, logger?: any,
   *   pollMs?: number, probeAfterMs?: number, probeEveryMs?: number, timeoutMs?: number
   * }} opts
   */
  constructor({ store, sessions, cli = { runOrcaJson }, logger = null, pollMs = POLL_MS, probeAfterMs = PROBE_AFTER_MS, probeEveryMs = PROBE_EVERY_MS, timeoutMs = EDIT_TIMEOUT_MS }) {
    this.store = store;
    this.sessions = sessions;
    this.cli = cli;
    this.logger = logger;
    this.pollMs = pollMs;
    this.probeAfterMs = probeAfterMs;
    this.probeEveryMs = probeEveryMs;
    this.timeoutMs = timeoutMs;
    this.file = join(store.root, 'orca-region-edits.json');
    /** @type {Map<string, any>} */
    this.edits = new Map();
    this.saving = Promise.resolve();
    this.cleaned = null;
  }

  /** The agent, model and effort selection edits launch with. */
  async resolveModel() {
    const settings = (await this.store.getSettings()) || {};
    const pref = settings.regionEditModel;
    if (pref && typeof pref === 'object' && pref.mode === 'custom' && pref.provider) {
      const model = pref.model ? String(pref.model) : null;
      return {
        provider: String(pref.provider),
        model,
        reasoningEffort: model && pref.reasoningEffort ? String(pref.reasoningEffort) : null,
        source: 'custom',
        settings
      };
    }
    const sel = await this.sessions.getCurrentSelection();
    const model = sel?.model ? String(sel.model) : null;
    return {
      provider: String(sel?.provider || 'claude'),
      model,
      reasoningEffort: model && sel?.reasoningEffort ? String(sel.reasoningEffort) : null,
      source: 'follow',
      settings
    };
  }

  /**
   * Launch a throwaway agent for one selection edit of the paper in `cwd`. `text` is the edit prompt
   * the canvas builds. Resolves to the edit's status.
   */
  async start({ cwd, text } = {}) {
    const paper = normalizeCwd(cwd);
    if (!paper || !existsSync(paper)) throw new Error('The paper folder does not exist');
    const body = String(text || '').trim();
    if (!body) throw new Error('Empty selection edit');
    await this.cleanupLeftovers();

    const { provider, model, reasoningEffort, source, settings } = await this.resolveModel();
    const ws = await this.sessions.findWorkspaceSelector(paper);
    const parts = [];
    const preset = presetHeader(settings);
    if (preset) parts.push(preset);
    if (!ws.selector || ws.isSubfolder) parts.push(paperDirectoryNote(paper));
    parts.push(body.includes('[AG-EDIT]') ? `${body}${AGENT_EDIT_NOTE}` : body);
    const prompt = parts.join('\n\n');

    // Snapshot first: whatever the agent writes is measured, and can be reverted, against this.
    const scan = await scanTypFiles(paper);
    const snap = { cwd: paper, before: scan.files, complete: scan.complete };

    const args = (withEffort) => {
      const a = ['agent', 'launch', '--agent', provider, '--surface', 'terminal', '--prompt', prompt];
      if (ws.selector) a.push('--worktree', ws.selector);
      if (model && model !== 'default') {
        a.push('--model', model);
        if (withEffort && reasoningEffort) a.push('--effort', reasoningEffort);
      }
      return a;
    };
    let r = await this.cli.runOrcaJson(args(true), { timeoutMs: LAUNCH_TIMEOUT_MS });
    let effortDropped = false;
    // Orca can refuse an effort its own model list offers ("model haiku does not support effort low").
    if (!r.ok && reasoningEffort && model && /effort/i.test(String(r.error || ''))) {
      r = await this.cli.runOrcaJson(args(false), { timeoutMs: LAUNCH_TIMEOUT_MS });
      effortDropped = r.ok;
    }
    if (!r.ok) throw new Error(r.error || 'Failed to launch the selection agent in Orca');

    const outcome = r.result?.outcome || {};
    const edit = {
      editId: `region-${randomUUID()}`,
      cwd: paper,
      agent: provider,
      model,
      reasoningEffort: effortDropped ? null : reasoningEffort,
      effortDropped,
      source,
      handle: typeof outcome.handle === 'string' ? outcome.handle : null,
      paneKey: typeof outcome.paneKey === 'string' ? outcome.paneKey : null,
      closable: outcome.kind === 'terminal' && typeof outcome.handle === 'string',
      worktreeId: r.result?.worktreeId || null,
      startedAt: Date.now(),
      finishedAt: null,
      state: 'working',
      reason: null,
      orcaSessionId: null,
      seenWorking: false,
      lastMessage: null,
      screen: null,
      files: [],
      partial: false,
      snap,
      closed: false,
      terminalClosed: false
    };
    this.edits.set(edit.editId, edit);
    await this.#persist();
    void this.#track(edit).catch((err) => this.logger?.write?.(`[region-edit] tracking failed: ${err?.message || err}`));
    return this.#view(edit);
  }

  /** Where the edit stands: `working`, `attention` (waiting on a person), `done` or `failed`. */
  status({ editId } = {}) {
    const edit = editId ? this.edits.get(editId) : null;
    if (!edit) return { ok: false, error: 'Unknown or finished selection edit' };
    return this.#view(edit);
  }

  /**
   * Keep (`keep !== false`) or revert the edit, then close its agent for good. Reverting while the
   * agent is still at work stops it first, so it cannot write after the files were restored.
   */
  async finish({ editId, keep = true } = {}) {
    const edit = editId ? this.edits.get(editId) : null;
    if (!edit) return { ok: false, error: 'Unknown or finished selection edit' };
    edit.closed = true;
    const closed = await this.#closeTerminal(edit);
    let reverted = [];
    if (keep === false) {
      const r = await restoreSnapshot(edit.snap);
      // Keep the edit (and its snapshot) so the revert can be tried again.
      if (!r.ok) return { ok: false, error: r.error, closed };
      reverted = r.restored;
    }
    this.edits.delete(edit.editId);
    await this.#persist();
    return { ok: true, kept: keep !== false, reverted, closed };
  }

  /** Bring the edit's terminal forward in Orca, to answer whatever it waits on. */
  async open({ editId } = {}) {
    const edit = editId ? this.edits.get(editId) : null;
    if (!edit) return { ok: false, error: 'Unknown or finished selection edit' };
    if (!edit.handle) return { ok: false, error: 'This edit has no terminal to show' };
    const r = await this.cli.runOrcaJson(['terminal', 'switch', '--terminal', edit.handle], { timeoutMs: 10_000 });
    return r.ok ? { ok: true } : { ok: false, error: r.error || 'Could not show the terminal in Orca' };
  }

  /**
   * Close the terminals of edits a previous run left open (the workbench closed before they were
   * kept or reverted). Their file changes stay as they are. Runs once per manager.
   */
  async cleanupLeftovers() {
    this.cleaned ??= (async () => {
      let saved = [];
      try {
        const parsed = JSON.parse(await readFile(this.file, 'utf8'));
        saved = Array.isArray(parsed?.edits) ? parsed.edits : [];
      } catch {
        saved = [];
      }
      let closedCount = 0;
      for (const e of saved) {
        if (!e?.handle || this.edits.has(e.editId)) continue;
        const r = await this.cli.runOrcaJson(['terminal', 'close', '--terminal', String(e.handle), '--tab'], { timeoutMs: 15_000 });
        if (r.ok) closedCount++;
      }
      if (saved.length) await this.#persist();
      return closedCount;
    })();
    return this.cleaned;
  }

  /** The workbench is closing: stop watching and close every edit's agent; their changes stay. */
  async close() {
    const edits = [...this.edits.values()];
    for (const edit of edits) edit.closed = true;
    await Promise.all(edits.map((edit) => this.#closeTerminal(edit)));
    this.edits.clear();
    await this.#persist();
  }

  #view(edit) {
    return {
      ok: true,
      editId: edit.editId,
      state: edit.state,
      reason: edit.reason,
      agent: edit.agent,
      model: edit.model,
      reasoningEffort: edit.reasoningEffort,
      effortDropped: edit.effortDropped,
      source: edit.source,
      closable: edit.closable,
      startedAt: edit.startedAt,
      finishedAt: edit.finishedAt,
      lastMessage: edit.lastMessage,
      screen: edit.screen,
      files: edit.files.map(({ path, status, added, removed, diff }) => ({ path, status, added, removed, diff })),
      partial: edit.partial
    };
  }

  async #track(edit) {
    let lastProbe = 0;
    while (!edit.closed && ACTIVE.has(edit.state)) {
      await new Promise((r) => setTimeout(r, this.pollMs).unref?.());
      if (edit.closed) return;
      const now = Date.now();
      const listed = await this.cli.runOrcaJson(['agent', 'list'], { timeoutMs: 10_000 });
      if (edit.closed) return;
      const agents = listed.ok && Array.isArray(listed.result?.agents) ? listed.result.agents : [];
      // `agent list` names a terminal agent by its pane, not by the terminal handle.
      const mine = edit.paneKey ? agents.find((a) => a && a.paneKey === edit.paneKey) : null;
      // Until the prompt is submitted the pane reports without a session, often as `done` (an idle TUI):
      // only states that carry the agent's session say anything about the edit.
      const sid = mine?.orcaSessionId ? String(mine.orcaSessionId) : null;
      if (sid) {
        edit.orcaSessionId = sid;
        if (mine.lastAssistantMessage) edit.lastMessage = String(mine.lastAssistantMessage);
        if (mine.state === 'done') {
          // A finished turn: seen at work before, or it answered, or it changed the paper.
          let finished = edit.seenWorking || Boolean(mine.lastAssistantMessage);
          if (!finished) {
            await this.#measure(edit);
            finished = edit.files.length > 0;
          }
          if (finished) {
            await this.#measure(edit);
            edit.state = 'done';
            edit.reason = null;
            edit.screen = null;
            edit.finishedAt = Date.now();
            return;
          }
        } else if (mine.state === 'blocked' || mine.state === 'waiting') {
          edit.state = 'attention';
          edit.reason = 'agent-waiting';
        } else {
          if (mine.state === 'working') edit.seenWorking = true;
          edit.state = 'working';
          edit.reason = null;
          edit.screen = null;
        }
      } else if (now - edit.startedAt >= this.probeAfterMs && now - lastProbe >= this.probeEveryMs) {
        // No session yet: the agent may be stuck on a prompt in its terminal before it starts.
        lastProbe = now;
        const screen = await this.#screen(edit);
        if (edit.closed) return;
        if (screen === null) {
          await this.#measure(edit);
          edit.state = 'failed';
          edit.reason = 'terminal-closed';
          edit.finishedAt = Date.now();
          return;
        }
        if (WAITING_SCREENS.some((re) => screen.some((line) => re.test(line)))) {
          edit.state = 'attention';
          edit.reason = 'terminal-prompt';
          edit.screen = screen.slice(-8);
        }
      }
      if (Date.now() - edit.startedAt >= this.timeoutMs) {
        await this.#measure(edit);
        edit.state = 'failed';
        edit.reason = 'timeout';
        edit.finishedAt = Date.now();
        return;
      }
    }
  }

  /** What the edit changed so far. */
  async #measure(edit) {
    try {
      const { files, partial } = await diffSnapshot(edit.snap);
      edit.files = files;
      edit.partial = partial;
    } catch (err) {
      this.logger?.write?.(`[region-edit] diff failed: ${err?.message || err}`);
    }
  }

  /** The last lines of the edit's terminal, `[]` when unreadable, `null` once the terminal is gone. */
  async #screen(edit) {
    if (!edit.handle) return [];
    const r = await this.cli.runOrcaJson(['terminal', 'read', '--terminal', edit.handle], { timeoutMs: 8000 });
    if (r.ok) {
      const tail = r.result?.terminal?.tail;
      return Array.isArray(tail) ? tail.map((l) => String(l)) : [];
    }
    const listed = await this.cli.runOrcaJson(['terminal', 'list'], { timeoutMs: 8000 });
    if (listed.ok && !JSON.stringify(listed.result ?? null).includes(edit.handle)) return null;
    return [];
  }

  async #closeTerminal(edit) {
    if (!edit.closable || edit.terminalClosed) return true;
    const r = await this.cli.runOrcaJson(['terminal', 'close', '--terminal', edit.handle, '--tab'], { timeoutMs: 15_000 });
    if (r.ok) edit.terminalClosed = true;
    else this.logger?.write?.(`[region-edit] terminal close failed for ${edit.handle}: ${r.error}`);
    return r.ok;
  }

  /** Remember which terminals are open, so a later run can close the ones this run never did. */
  async #persist() {
    const edits = [...this.edits.values()]
      .filter((e) => e.closable && !e.terminalClosed)
      .map((e) => ({ editId: e.editId, handle: e.handle, cwd: e.cwd, startedAt: e.startedAt }));
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, JSON.stringify({ edits }, null, 2), 'utf8');
        await rename(tmp, this.file);
      })
      .catch((err) => this.logger?.write?.(`[region-edit] save failed: ${err?.message || err}`));
    return this.saving;
  }
}
