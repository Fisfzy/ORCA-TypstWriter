// Orca Native Agent Session Manager for Typwriter.
// Adapts Orca's installed agent CLIs (`orca agent list/installed/models/launch/send/wait/read`
// and `orca worktree ps`) into the `window.texpileSession` WireEvent contract consumed by
// Typwriter's Agent Panel (`nativeBridge.ts`).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runOrcaJson } from './orca-cli.js';

const MODEL_CACHE_TTL_MS = 5 * 60_000;
const MODEL_PROBE_TIMEOUT_MS = 8_000;
const WORKTREE_CACHE_TTL_MS = 15_000;

export function normPath(p) {
  const s = String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function readableTitle(text) {
  const raw = String(text || '').trim();
  if (!raw) return 'New Chat';
  const m = /\[AG-EDIT\]\s*file:\/\/(.+?)#L(\d+):(\d+)/.exec(raw);
  if (m) {
    const file = decodeURIComponent(m[1]).split(/[\\/]/).pop() || m[1];
    const intent = /\[意图\]\s*([^\n]+)/.exec(raw)?.[1]?.trim() || '';
    return intent ? `${file} L${m[2]}–${m[3]} · ${intent.slice(0, 28)}` : `${file} L${m[2]}–${m[3]}`;
  }
  return raw.split(/\r?\n/)[0].slice(0, 48);
}

/**
 * Translate `orca agent read` entries into Typwriter's `WireEvent[]` contract.
 * @param {Array<Record<string, any>>} entries
 * @param {{ ownRpcIds?: Set<string>, startSeq?: number, now?: number }} [opts]
 */
export function entriesToWireEvents(entries, { ownRpcIds, startSeq = 1, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const events = [];
  let seq = startSeq;

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') continue;
    const t = typeof entry.timestamp === 'number' ? entry.timestamp : now + i;

    if (entry.kind === 'message') {
      const text = typeof entry.text === 'string' ? entry.text : String(entry.content || '');
      if (!text) continue;
      if (entry.role === 'user') {
        const rpcId = entry.rpcId || entry.requestId;
        const source = rpcId && ownRpcIds?.has(rpcId) ? { kind: 'user-rpc', rpcId } : undefined;
        events.push({
          type: 'user/message',
          seq: seq++,
          time: t,
          data: {
            message: {
              role: 'user',
              content: [{ type: 'text', text }],
              ...(source ? { source } : {})
            }
          }
        });
      } else if (entry.role === 'assistant') {
        events.push({
          type: 'assistant/message',
          seq: seq++,
          time: t,
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text }]
            }
          }
        });
      }
      continue;
    }

    if (entry.kind === 'tool') {
      const callId = String(entry.callId || entry.id || `tool-${i}-${seq}`);
      const name = String(entry.name || entry.tool || 'tool');
      events.push({
        type: 'tool/call',
        seq: seq++,
        time: t,
        data: { callId, name }
      });
      if (entry.state === 'completed' || entry.state === 'done' || entry.state === 'error' || entry.output !== undefined) {
        const outText =
          typeof entry.output === 'string'
            ? entry.output
            : typeof entry.detail === 'string'
              ? entry.detail
              : '';
        events.push({
          type: 'tool/result',
          seq: seq++,
          time: t,
          data: {
            callId,
            name,
            message: {
              content: outText ? [{ type: 'text', text: outText.slice(0, 400) }] : []
            }
          }
        });
      }
    }
  }

  return events;
}

export class OrcaSessionManager {
  /**
   * @param {{ store: any, logger?: any, cli?: { runOrcaJson: typeof runOrcaJson } }} opts
   */
  constructor({ store, logger = null, cli = { runOrcaJson }, pollIntervalMs = 1200 }) {
    this.store = store;
    this.logger = logger;
    this.cli = cli;
    this.pollIntervalMs = pollIntervalMs;
    this.sessionsFile = join(store.root, 'orca-sessions.json');
    this.sessions = null;
    this.saving = null;

    /** @type {Map<string, Set<{ req: any, res: any, ping: ReturnType<typeof setInterval>, closed: boolean }>>} */
    this.followers = new Map();
    /** @type {Map<string, number>} */
    this.seqCounters = new Map();
    /** @type {Map<string, { cancelled: boolean }>} */
    this.activeTurns = new Map();
    /** @type {Set<string>} */
    this.ownRpcIds = new Set();

    this.modelCache = { at: 0, groups: null, installed: null };
    this.worktreeCache = { at: 0, list: [] };
    this.closed = false;
  }

  async #loadSessions() {
    if (this.sessions) return this.sessions;
    try {
      const raw = await readFile(this.sessionsFile, 'utf8');
      const parsed = JSON.parse(raw);
      this.sessions = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      this.sessions = {};
    }
    return this.sessions;
  }

  async #saveSessions() {
    const map = await this.#loadSessions();
    this.saving = (this.saving || Promise.resolve())
      .then(async () => {
        await mkdir(dirname(this.sessionsFile), { recursive: true });
        const tmp = `${this.sessionsFile}.tmp`;
        await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8');
        await rename(tmp, this.sessionsFile);
      })
      .catch((err) => {
        this.logger?.write?.(`[orca-session] saveSessions failed: ${err?.message || err}`);
      });
    return this.saving;
  }

  #nextSeq(sessionId) {
    const cur = this.seqCounters.get(sessionId) || 1;
    this.seqCounters.set(sessionId, cur + 1);
    return cur;
  }

  #pushFrame(sessionId, frame) {
    const set = this.followers.get(sessionId);
    if (!set || set.size === 0) return;
    const payload = `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;
    for (const sub of [...set]) {
      if (sub.closed) {
        set.delete(sub);
        continue;
      }
      try {
        sub.res.write(payload);
      } catch {
        this.#removeFollower(sessionId, sub);
      }
    }
  }

  #pushEvent(sessionId, event) {
    const seq = typeof event.seq === 'number' ? event.seq : this.#nextSeq(sessionId);
    const cur = this.seqCounters.get(sessionId) || 1;
    if (seq >= cur) this.seqCounters.set(sessionId, seq + 1);
    this.#pushFrame(sessionId, {
      type: 'event',
      event: { time: Date.now(), ...event, seq }
    });
  }

  #removeFollower(sessionId, sub) {
    if (!sub || sub.closed) return;
    sub.closed = true;
    clearInterval(sub.ping);
    const set = this.followers.get(sessionId);
    if (set) {
      set.delete(sub);
      if (set.size === 0) this.followers.delete(sessionId);
    }
  }

  async #getWorktrees(force = false) {
    if (!force && this.worktreeCache.list.length && Date.now() - this.worktreeCache.at < WORKTREE_CACHE_TTL_MS) {
      return this.worktreeCache.list;
    }
    const r = await this.cli.runOrcaJson(['worktree', 'ps', '--limit', '50'], { timeoutMs: 10_000 });
    const list = r.ok && Array.isArray(r.result?.worktrees) ? r.result.worktrees : [];
    if (r.ok) {
      this.worktreeCache = { at: Date.now(), list };
    }
    return list;
  }

  async #findWorktreeSelector(cwd) {
    if (!cwd) return null;
    const target = normPath(cwd);
    const list = await this.#getWorktrees();
    const hit = list.find((w) => normPath(w?.path) === target);
    if (!hit) return null;
    if (hit.identity?.key) return `identity:${hit.identity.key}`;
    if (hit.address?.worktree) return hit.address.worktree;
    if (hit.worktreeId) return `id:${hit.worktreeId}`;
    return null;
  }

  async #getInstalledAgents() {
    if (this.modelCache.installed && Date.now() - this.modelCache.at < MODEL_CACHE_TTL_MS) {
      return this.modelCache.installed;
    }
    const r = await this.cli.runOrcaJson(['agent', 'installed'], { timeoutMs: 10_000 });
    const agents = r.ok && Array.isArray(r.result?.agents) ? r.result.agents : [];
    if (agents.length) {
      this.modelCache.installed = agents;
    }
    return agents;
  }

  async getInstalledAgentsMap() {
    const agents = await this.#getInstalledAgents();
    const out = {};
    for (const a of agents) {
      if (a?.id) out[String(a.id)] = true;
    }
    return out;
  }

  async getCurrentSelection() {
    const settings = (await this.store.getSettings()) || {};
    const saved = settings.orcaAgentSelection;
    if (saved && typeof saved === 'object' && saved.provider) {
      return {
        provider: String(saved.provider),
        model: saved.model ? String(saved.model) : null,
        reasoningEffort: saved.reasoningEffort ? String(saved.reasoningEffort) : null
      };
    }
    const installed = await this.#getInstalledAgents();
    const def = installed.find((a) => a.default) || installed[0] || { id: 'claude' };
    return {
      provider: String(def.id),
      model: null,
      reasoningEffort: null
    };
  }

  invalidateModelCache() {
    this.modelCache = { at: 0, groups: null, installed: null };
  }

  async modelCatalog() {
    const current = await this.getCurrentSelection();
    if (this.modelCache.groups && Date.now() - this.modelCache.at < MODEL_CACHE_TTL_MS) {
      return { default: current, groups: this.modelCache.groups };
    }

    const installed = await this.#getInstalledAgents();
    const agents = installed.length
      ? installed
      : [
          { id: 'claude', name: 'Claude', default: true },
          { id: 'codex', name: 'Codex', default: false },
          { id: 'antigravity', name: 'Antigravity', default: false },
          { id: 'zcode', name: 'ZCode', default: false }
        ];

    const groups = await Promise.all(
      agents.map(async (agent) => {
        const id = String(agent.id);
        const name = String(agent.name || id);
        let models = [];
        try {
          const r = await this.cli.runOrcaJson(['agent', 'models', '--agent', id], {
            timeoutMs: MODEL_PROBE_TIMEOUT_MS
          });
          if (r.ok && Array.isArray(r.result?.models)) {
            models = r.result.models
              .filter((m) => m && m.id)
              .map((m) => {
                const efforts = Array.isArray(m.efforts)
                  ? m.efforts.map((e) => (typeof e === 'string' ? e : e?.value)).filter(Boolean)
                  : [];
                return {
                  id: String(m.id),
                  name: String(m.label || m.name || m.id),
                  ...(efforts.length
                    ? {
                        reasoning: {
                          efforts,
                          ...(m.defaultEffort ? { defaultEffort: String(m.defaultEffort) } : {})
                        }
                      }
                    : {})
                };
              });
          }
        } catch {
          /* fall back to default entry */
        }
        if (!models.length) {
          models = [{ id: 'default', name: `${name} (Default)` }];
        }
        return { id, name, models };
      })
    );

    this.modelCache = { at: Date.now(), groups, installed: agents };
    return { default: current, groups };
  }

  async selectModel({ sessionId, provider, model, reasoningEffort } = {}) {
    const prev = await this.getCurrentSelection();
    const next = {
      provider: provider !== undefined ? (provider ? String(provider) : prev.provider) : prev.provider,
      model: model !== undefined ? (model ? String(model) : null) : prev.model,
      reasoningEffort:
        reasoningEffort !== undefined ? (reasoningEffort ? String(reasoningEffort) : null) : prev.reasoningEffort
    };
    await this.store.setSettings({ orcaAgentSelection: next });

    if (sessionId) {
      const map = await this.#loadSessions();
      if (map[sessionId]) {
        map[sessionId].agent = next.provider || map[sessionId].agent;
        map[sessionId].model = next.model;
        map[sessionId].reasoningEffort = next.reasoningEffort;
        await this.#saveSessions();
      }
    }
    return { selected: next };
  }

  async modelInfo() {
    const cat = await this.modelCatalog();
    const models = [];
    const effortSet = new Set();
    for (const g of cat.groups) {
      for (const m of g.models) {
        const efforts = m.reasoning?.efforts ? [...m.reasoning.efforts] : null;
        if (efforts) efforts.forEach((e) => effortSet.add(e));
        models.push({
          provider: g.id,
          id: m.id,
          name: m.name,
          contextWindow: null,
          efforts
        });
      }
    }
    return {
      ok: true,
      models,
      current: cat.default,
      efforts: effortSet.size ? [...effortSet] : ['low', 'medium', 'high', 'xhigh']
    };
  }

  async listSessions() {
    const map = await this.#loadSessions();
    const [agentRes, worktrees] = await Promise.all([
      this.cli.runOrcaJson(['agent', 'list'], { timeoutMs: 10_000 }),
      this.#getWorktrees()
    ]);

    const worktreePathById = new Map();
    for (const w of worktrees) {
      if (w?.worktreeId && w?.path) worktreePathById.set(w.worktreeId, w.path);
    }

    const byKey = new Map();
    for (const entry of Object.values(map)) {
      if (!entry || !entry.sessionId) continue;
      byKey.set(entry.sessionId, {
        sessionId: entry.sessionId,
        updatedAt: entry.updatedAt || entry.createdAt || Date.now(),
        cwd: String(entry.cwd || '').replace(/\\/g, '/'),
        blank: Boolean(entry.blank),
        agent: entry.agent || 'claude',
        title: entry.title || null
      });
    }

    // Track real orcaSessionIds already mapped to a draft/local entry
    const mappedRealIds = new Set(
      Object.values(map)
        .map((e) => e?.orcaSessionId)
        .filter(Boolean)
    );

    const liveAgents = agentRes.ok && Array.isArray(agentRes.result?.agents) ? agentRes.result.agents : [];
    for (const a of liveAgents) {
      if (!a?.orcaSessionId || a.kind !== 'chat') continue;
      const realId = String(a.orcaSessionId);
      if (mappedRealIds.has(realId)) {
        // Update timestamp & title of the matching local entry
        for (const entry of Object.values(map)) {
          if (entry?.orcaSessionId === realId) {
            const existing = byKey.get(entry.sessionId);
            if (existing) {
              existing.updatedAt = Math.max(existing.updatedAt, Number(a.updatedAt) || 0);
              if (!existing.title && a.title) existing.title = a.title;
            }
          }
        }
        continue;
      }
      const cwd = (worktreePathById.get(a.worktreeId) || '').replace(/\\/g, '/');
      if (!cwd) continue;
      byKey.set(realId, {
        sessionId: realId,
        updatedAt: Number(a.updatedAt) || Date.now(),
        cwd,
        blank: false,
        agent: String(a.agent || 'claude'),
        title: a.title || null
      });
    }

    const items = [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    return { items };
  }

  async createSession({ cwd, sessionId } = {}) {
    const map = await this.#loadSessions();
    const sel = await this.getCurrentSelection();
    const cleanCwd = String(cwd || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');

    if (sessionId) {
      if (map[sessionId]) {
        return { sessionId, agentPreset: map[sessionId].agent || sel.provider || 'claude' };
      }
      // If sessionId is an existing Orca session ID, register it locally with cwd
      map[sessionId] = {
        sessionId,
        orcaSessionId: sessionId,
        cwd: cleanCwd,
        agent: sel.provider || 'claude',
        model: sel.model,
        reasoningEffort: sel.reasoningEffort,
        title: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        blank: false
      };
      await this.#saveSessions();
      return { sessionId, agentPreset: map[sessionId].agent };
    }

    const draftId = `draft-${randomUUID()}`;
    map[draftId] = {
      sessionId: draftId,
      orcaSessionId: null,
      cwd: cleanCwd,
      agent: sel.provider || 'claude',
      model: sel.model,
      reasoningEffort: sel.reasoningEffort,
      title: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      blank: true
    };
    await this.#saveSessions();
    return { sessionId: draftId, agentPreset: map[draftId].agent };
  }

  async #resolveSessionEntry(sessionId) {
    const map = await this.#loadSessions();
    if (map[sessionId]) return map[sessionId];
    return {
      sessionId,
      orcaSessionId: sessionId.startsWith('draft-') ? null : sessionId,
      cwd: '',
      agent: (await this.getCurrentSelection()).provider || 'claude',
      model: null,
      reasoningEffort: null,
      blank: false
    };
  }

  async page({ sessionId, maxMessages = 100 } = {}) {
    const entry = await this.#resolveSessionEntry(sessionId);
    if (!entry.orcaSessionId) {
      return { records: [], hasMore: false };
    }
    const limit = Math.min(100, Math.max(1, Number(maxMessages) || 100));
    const r = await this.cli.runOrcaJson(
      ['agent', 'read', `orca_session_id:${entry.orcaSessionId}`, '--limit', String(limit)],
      { timeoutMs: 15_000 }
    );
    if (!r.ok || !Array.isArray(r.result?.entries)) {
      return { records: [], hasMore: false };
    }
    const records = entriesToWireEvents(r.result.entries, { ownRpcIds: this.ownRpcIds });
    if (records.length) {
      this.seqCounters.set(sessionId, records[records.length - 1].seq + 1);
    }
    return { records, hasMore: Boolean(r.result?.limited) };
  }

  async prompt({ sessionId, text, requestId } = {}) {
    if (!sessionId) throw new Error('Missing sessionId');
    const body = String(text || '').trim();
    if (!body) throw new Error('Empty prompt');

    const map = await this.#loadSessions();
    const entry = await this.#resolveSessionEntry(sessionId);
    const sel = await this.getCurrentSelection();
    const agent = entry.agent || sel.provider || 'claude';
    const model = entry.model ?? sel.model;
    const effort = entry.reasoningEffort ?? sel.reasoningEffort;

    entry.blank = false;
    entry.updatedAt = Date.now();
    if (!entry.title) {
      entry.title = readableTitle(body);
      this.#pushEvent(sessionId, { type: 'session/title', data: { title: entry.title } });
    }
    map[sessionId] = entry;
    await this.#saveSessions();

    if (requestId) this.ownRpcIds.add(requestId);
    const turnState = { cancelled: false };
    this.activeTurns.set(sessionId, turnState);

    if (!entry.orcaSessionId) {
      const worktreeSelector = await this.#findWorktreeSelector(entry.cwd);
      const launchPrompt =
        !worktreeSelector && entry.cwd
          ? `[Typwriter Paper Directory: ${entry.cwd}]\nPlease operate on files inside this directory.\n\n${body}`
          : body;

      const args = ['agent', 'launch', '--agent', agent, '--surface', 'chat', '--prompt', launchPrompt];
      if (worktreeSelector) args.push('--worktree', worktreeSelector);
      if (model && model !== 'default') {
        args.push('--model', model);
        if (effort) args.push('--effort', effort);
      }

      const r = await this.cli.runOrcaJson(args, { timeoutMs: 45_000 });
      if (!r.ok) {
        this.activeTurns.delete(sessionId);
        const msg = r.error || 'Failed to launch Orca agent';
        this.#pushEvent(sessionId, { type: 'turn/error', data: { error: msg } });
        throw new Error(msg);
      }

      const realId =
        r.result?.outcome?.sessionId ||
        r.result?.outcome?.orcaSessionId ||
        r.result?.orcaSessionId ||
        r.result?.sessionId ||
        r.result?.agent?.orcaSessionId ||
        null;

      if (realId) {
        entry.orcaSessionId = String(realId);
        map[sessionId] = entry;
        await this.#saveSessions();
        void this.#trackTurnCompletion(sessionId, entry.orcaSessionId, null, turnState);
      } else {
        this.activeTurns.delete(sessionId);
        this.#pushEvent(sessionId, {
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Agent started in Orca.' }] } }
        });
        this.#pushEvent(sessionId, { type: 'turn/end' });
      }
      return { accepted: true, sessionId };
    }

    const r = await this.cli.runOrcaJson(
      ['agent', 'send', `orca_session_id:${entry.orcaSessionId}`, '--text', body],
      { timeoutMs: 30_000 }
    );
    if (!r.ok) {
      this.activeTurns.delete(sessionId);
      const msg = r.error || 'Failed to send message to Orca agent';
      this.#pushEvent(sessionId, { type: 'turn/error', data: { error: msg } });
      throw new Error(msg);
    }

    const sendRequestId =
      r.result?.receipt?.requestId ||
      r.result?.mutation?.requestId ||
      r.result?.requestId ||
      r.result?.id ||
      null;
    void this.#trackTurnCompletion(sessionId, entry.orcaSessionId, sendRequestId, turnState);
    return { accepted: true, sessionId };
  }

  async #trackTurnCompletion(sessionId, orcaSessionId, sendRequestId, turnState) {
    try {
      const beforePage = await this.page({ sessionId, maxMessages: 100 });
      const seenTools = new Set(
        beforePage.records.filter((r) => r.type === 'tool/call' || r.type === 'tool/result').map((r) => `${r.type}:${r.data?.callId}`)
      );
      const initialAssistantCount = beforePage.records.filter((r) => r.type === 'assistant/message').length;
      let pushedAssistantCount = initialAssistantCount;
      let seenWorking = false;

      const ACTIVE_STATES = new Set(['working', 'running', 'queued', 'thinking', 'streaming']);
      const ERROR_STATES = new Set(['error', 'failed']);
      const ABORT_STATES = new Set(['interrupted', 'cancelled']);

      const pushNewEvents = (events) => {
        for (const ev of events) {
          if (ev.type === 'tool/call' || ev.type === 'tool/result') {
            const key = `${ev.type}:${ev.data?.callId}`;
            if (!seenTools.has(key)) {
              seenTools.add(key);
              this.#pushEvent(sessionId, ev);
            }
          }
        }
        const assistants = events.filter((e) => e.type === 'assistant/message');
        if (assistants.length > pushedAssistantCount) {
          for (let i = pushedAssistantCount; i < assistants.length; i++) {
            this.#pushEvent(sessionId, assistants[i]);
          }
          pushedAssistantCount = assistants.length;
        }
        return assistants;
      };

      let waitSettled = false;
      const waitPromise = sendRequestId
        ? this.cli.runOrcaJson(['agent', 'wait', String(sendRequestId), '--timeout', '300'], { timeoutMs: 310_000 }).finally(() => {
            waitSettled = true;
          })
        : null;

      const startedAt = Date.now();
      const deadline = startedAt + 300_000;
      while (!this.closed && !turnState.cancelled && Date.now() < deadline) {
        if (waitPromise && waitSettled) break;
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
        if (this.closed || turnState.cancelled) break;
        if (waitPromise && waitSettled) break;

        const r = await this.cli.runOrcaJson(
          ['agent', 'read', `orca_session_id:${orcaSessionId}`, '--limit', '100'],
          { timeoutMs: 12_000 }
        );
        if (!r.ok || !Array.isArray(r.result?.entries)) continue;

        const events = entriesToWireEvents(r.result.entries, { ownRpcIds: this.ownRpcIds });
        pushNewEvents(events);

        const state = typeof r.result?.state === 'string' ? r.result.state.toLowerCase() : '';
        if (ACTIVE_STATES.has(state)) {
          seenWorking = true;
        }

        // When `agent wait` is tracking an `agent send` turn, let waitPromise authoritatively
        // decide turn completion so we never mistake the previous turn's lingering `done` state.
        if (!waitPromise) {
          if (ERROR_STATES.has(state)) {
            this.#pushEvent(sessionId, { type: 'turn/error', data: { error: r.error || 'Agent turn failed' } });
            return;
          }
          if (ABORT_STATES.has(state)) {
            this.#pushEvent(sessionId, { type: 'turn/aborted' });
            return;
          }
          if (state === 'done' && (pushedAssistantCount > initialAssistantCount || seenWorking || Date.now() - startedAt >= 5000)) {
            this.#pushEvent(sessionId, { type: 'turn/end' });
            return;
          }
          if (!state && pushedAssistantCount > initialAssistantCount) {
            this.#pushEvent(sessionId, { type: 'turn/end' });
            return;
          }
        }
      }

      if (this.closed || turnState.cancelled) return;

      if (waitPromise) {
        const wr = await waitPromise;
        const r = await this.cli.runOrcaJson(
          ['agent', 'read', `orca_session_id:${orcaSessionId}`, '--limit', '100'],
          { timeoutMs: 12_000 }
        );
        const events = r.ok && Array.isArray(r.result?.entries) ? entriesToWireEvents(r.result.entries, { ownRpcIds: this.ownRpcIds }) : [];
        pushNewEvents(events);

        const status = wr.result?.status;
        if (wr.ok || status === 'done' || status === 'shared') {
          this.#pushEvent(sessionId, { type: 'turn/end' });
        } else {
          this.#pushEvent(sessionId, { type: 'turn/error', data: { error: wr.error || 'Agent turn failed' } });
        }
      } else {
        this.#pushEvent(sessionId, { type: 'turn/end' });
      }
    } catch (err) {
      if (!this.closed && !turnState.cancelled) {
        this.#pushEvent(sessionId, { type: 'turn/error', data: { error: err?.message || String(err) } });
      }
    } finally {
      if (this.activeTurns.get(sessionId) === turnState) {
        this.activeTurns.delete(sessionId);
      }
    }
  }

  async cancel({ sessionId } = {}) {
    if (!sessionId) return { ok: true };
    const turn = this.activeTurns.get(sessionId);
    if (turn) {
      turn.cancelled = true;
      this.activeTurns.delete(sessionId);
    }
    this.#pushEvent(sessionId, { type: 'turn/aborted' });
    return { ok: true };
  }

  async follow(sessionId, req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.write(': orca-session\n\n');

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        this.#removeFollower(sessionId, sub);
      }
    }, 25_000);
    ping.unref?.();

    const sub = { req, res, ping, closed: false };
    let set = this.followers.get(sessionId);
    if (!set) {
      set = new Set();
      this.followers.set(sessionId, set);
    }
    set.add(sub);

    req.on('close', () => this.#removeFollower(sessionId, sub));

    try {
      const { records } = await this.page({ sessionId, maxMessages: 100 });
      if (!sub.closed && !this.closed) {
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', records })}\n\n`);
      }
    } catch {
      if (!sub.closed && !this.closed) {
        res.write(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', records: [] })}\n\n`);
      }
    }
  }

  async close() {
    this.closed = true;
    for (const turn of this.activeTurns.values()) {
      turn.cancelled = true;
    }
    this.activeTurns.clear();
    for (const [sessionId, set] of [...this.followers.entries()]) {
      for (const sub of [...set]) {
        this.#removeFollower(sessionId, sub);
        try {
          sub.res.end();
        } catch {
          /* ignore */
        }
      }
    }
    this.followers.clear();
  }
}
