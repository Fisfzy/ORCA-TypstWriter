import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Store } from '../host/state.js';
import { OrcaSessionManager, diffTypFiles, entriesToWireEvents, normPath, snapshotTypFiles } from './orca-session.js';
import { listPlugins, listSkills, mcpList, mcpSet, permissionGet, permissionSet, wordDeploySkill, wordRemoveSkill, wordSkillDeployed } from './orca-env.js';

// ---- Doubles shared by the OrcaSessionManager tests below ----

/** `orca` CLI double: `handlers` maps `"agent launch"`-style commands to `(args) => result`. */
function fakeCli(handlers = {}) {
  const calls = [];
  const options = [];
  return {
    calls,
    options,
    async runOrcaJson(args, opts) {
      calls.push(args);
      options.push(opts);
      const handler = handlers[`${args[0]} ${args[1] || ''}`.trim()];
      return handler ? handler(args) : { ok: false, error: `unexpected command: ${args.join(' ')}` };
    }
  };
}

const callsFor = (cli, sub) => cli.calls.filter((c) => c[0] === 'agent' && c[1] === sub);

/** CLI double whose fake agent stays `working` until `state.working` is cleared. */
function workingAgentCli(state, extra = {}) {
  return fakeCli({
    'agent installed': () => ({ ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } }),
    'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
    'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-launch-1' } }),
    'agent read': () => ({ ok: true, result: { state: state.working ? 'working' : 'done', entries: [] } }),
    ...extra
  });
}

/** Attach an SSE follower to `sessionId` and return the frames the manager pushes to it. */
async function attachFollower(mgr, sessionId, onFrame) {
  const frames = [];
  const res = {
    writeHead() {},
    write(chunk) {
      const m = /data:\s*(\{.*\})/.exec(String(chunk));
      if (!m) return;
      const frame = JSON.parse(m[1]);
      frames.push(frame);
      onFrame?.(frame); // runs synchronously inside the manager's own push
    },
    end() {}
  };
  await mgr.follow(sessionId, { on() {} }, res);
  return frames;
}

const eventTypes = (frames, from = 0) => frames.slice(from).filter((f) => f.type === 'event').map((f) => f.event.type);

async function waitFor(predicate, what, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));

/** Launch a turn, run `edit()` while the fake agent is `working`, then return the turn's events. */
async function turnWithEdits(mgr, cli, state, frames, sessionId, text, edit) {
  const from = frames.length;
  await mgr.prompt({ sessionId, text, requestId: `req-${from}` });
  await waitFor(() => callsFor(cli, 'read').length >= 3, 'the agent to start working');
  await edit();
  state.working = false;
  await waitFor(() => eventTypes(frames, from).includes('turn/end'), 'turn/end');
  return frames.slice(from).filter((f) => f.type === 'event').map((f) => f.event);
}

test('entriesToWireEvents converts user, tool, and assistant entries into WireEvents', () => {
  const own = new Set(['req-1']);
  const events = entriesToWireEvents(
    [
      { kind: 'message', role: 'user', text: 'Compile main.typ', rpcId: 'req-1', timestamp: 100 },
      { kind: 'tool', callId: 'c1', name: 'typwriter_compile', state: 'completed', output: 'ok', timestamp: 101 },
      { kind: 'message', role: 'assistant', text: 'Compiled cleanly.', timestamp: 102 }
    ],
    { ownRpcIds: own }
  );

  assert.equal(events.length, 4);
  assert.equal(events[0].type, 'user/message');
  assert.equal(events[0].data.message.source.rpcId, 'req-1');
  assert.equal(events[1].type, 'tool/call');
  assert.equal(events[2].type, 'tool/result');
  assert.equal(events[3].type, 'assistant/message');
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4]);
});

test('OrcaSessionManager handles lazy launch, worktree identity matching, follow/cancel, and close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-sess-'));
  try {
    const store = new Store(dir);
    const calls = [];
    const cli = {
      async runOrcaJson(args) {
        calls.push(args);
        const cmd = `${args[0]} ${args[1] || ''}`.trim();
        if (cmd === 'agent installed') {
          return {
            ok: true,
            result: {
              agents: [
                { id: 'claude', name: 'Claude', default: true },
                { id: 'codex', name: 'Codex', default: false }
              ]
            }
          };
        }
        if (cmd === 'agent models') {
          const agent = args[args.indexOf('--agent') + 1];
          return {
            ok: true,
            result: {
              models: [
                {
                  id: `${agent}-pro`,
                  label: `${agent} Pro`,
                  efforts: [{ value: 'low' }, { value: 'high' }],
                  defaultEffort: 'high'
                }
              ]
            }
          };
        }
        if (cmd === 'worktree ps') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'repo::C:/Papers/Thesis',
                  path: 'C:\\Papers\\Thesis',
                  identity: { key: 'wt2:local:abc' }
                }
              ]
            }
          };
        }
        if (cmd === 'agent list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'orca-real-9',
                  kind: 'chat',
                  agent: 'codex',
                  worktreeId: 'repo::C:/Papers/Thesis',
                  title: 'Existing Thesis Chat',
                  updatedAt: 5000
                }
              ]
            }
          };
        }
        if (cmd === 'agent launch') {
          return { ok: true, result: { orcaSessionId: 'orca-launched-1' } };
        }
        if (cmd === 'agent send') {
          return { ok: true, result: { requestId: 'req-send-2' } };
        }
        if (cmd === 'agent wait') {
          return { ok: true, result: { status: 'done' } };
        }
        if (cmd === 'agent read') {
          return {
            ok: true,
            result: {
              state: 'done',
              entries: [
                { kind: 'message', role: 'user', text: 'Check intro' },
                { kind: 'message', role: 'assistant', text: 'Intro looks solid.' }
              ]
            }
          };
        }
        return { ok: false, error: 'unexpected command' };
      }
    };

    const mgr = new OrcaSessionManager({ store, cli });
    const catalog = await mgr.modelCatalog();
    assert.equal(catalog.default.provider, 'claude');
    assert.equal(catalog.groups.length, 2);
    assert.deepEqual(catalog.groups[0].models[0].reasoning.efforts, ['low', 'high']);

    await mgr.selectModel({ provider: 'codex', model: 'codex-pro', reasoningEffort: 'high' });
    const created = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis\\' });
    assert.ok(created.sessionId.startsWith('draft-'));

    // Launching first prompt matches exact identity:<key> and NEVER --worktree path:...
    const p1 = await mgr.prompt({ sessionId: created.sessionId, text: 'Check intro', requestId: 'r1' });
    assert.equal(p1.accepted, true);
    const launchCall = calls.find((c) => c[0] === 'agent' && c[1] === 'launch');
    assert.ok(launchCall);
    assert.equal(launchCall[launchCall.indexOf('--worktree') + 1], 'identity:wt2:local:abc');
    assert.equal(launchCall[launchCall.indexOf('--model') + 1], 'codex-pro');
    assert.equal(launchCall[launchCall.indexOf('--effort') + 1], 'high');

    // Second prompt routes via `agent send`
    const p2 = await mgr.prompt({ sessionId: created.sessionId, text: 'Revise section 2', requestId: 'r2' });
    assert.equal(p2.accepted, true);
    const sendCall = calls.find((c) => c[0] === 'agent' && c[1] === 'send');
    assert.ok(sendCall);
    assert.equal(sendCall[2], 'orca_session_id:orca-launched-1');

    // Listed sessions normalize the path and carry what each conversation runs; Orca's own chats in
    // the same workspace (orca-real-9) never appear in Typwriter
    const listed = await mgr.listSessions();
    const mine = listed.items.find((i) => i.sessionId === created.sessionId);
    assert.equal(mine?.cwd, 'C:/Papers/Thesis');
    assert.equal(mine.agent, 'codex');
    assert.equal(mine.model, 'codex-pro');
    assert.equal(mine.reasoningEffort, 'high');
    assert.equal(mine.launched, true);
    assert.ok(!listed.items.some((i) => i.sessionId === 'orca-real-9'));
    assert.equal(listed.items.length, 1);

    // Cancel & close cleanly with no dangling SSE or timers
    await mgr.cancel({ sessionId: created.sessionId });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('orca-env manages skills, plugins, MCP settings, permissions, and opt-in L2Word skill lifecycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-env-'));
  try {
    const store = new Store(dir);
    const fakeHome = join(dir, 'home');
    const localSkillDir = join(dir, 'ws', '.agents', 'skills', 'custom-typst');
    await mkdir(localSkillDir, { recursive: true });
    await writeFile(join(localSkillDir, 'SKILL.md'), '---\nname: custom-typst\ndescription: Local helper\n---\nBody\n');

    const cli = {
      async runOrcaJson(args) {
        if (args[0] === 'skills') {
          return { ok: true, result: { skills: [{ id: 's1', name: 'orca-cli', description: 'Orca CLI' }] } };
        }
        if (args[0] === 'plugin') {
          return { ok: true, result: { plugins: [{ name: 'Typwriter', version: '1.7.8', status: 'running' }] } };
        }
        if (args[0] === 'mcp') {
          return { ok: true, result: { servers: [{ name: 'typwriter', transport: 'command' }] } };
        }
        return { ok: false };
      }
    };

    const skills = await listSkills(join(dir, 'ws'), { cli, homeDir: fakeHome });
    assert.ok(skills.some((s) => s.name === 'orca-cli'));
    assert.ok(skills.some((s) => s.name === 'custom-typst'));

    const plugins = await listPlugins({ cli });
    assert.deepEqual(plugins, [{ name: 'Typwriter', version: '1.7.8', enabled: true }]);

    await mcpSet([{ name: 'zotero', url: 'http://127.0.0.1:23119/mcp', token: 'abc' }], store);
    const mcps = await mcpList(await store.getSettings(), { cli });
    assert.ok(mcps.some((m) => m.name === 'zotero'));
    assert.ok(mcps.some((m) => m.name === 'typwriter' && m.managedByOrca));

    assert.equal((await permissionGet(store)).preset, 'workspace-write');
    await permissionSet('read-only', store);
    assert.equal((await permissionGet(store)).preset, 'read-only');

    // Opt-in L2Word skill deploy + uninstall under fakeHome/.agents/skills/l2word-typst
    assert.equal(wordSkillDeployed(fakeHome), false);
    const deployed = await wordDeploySkill(fakeHome);
    assert.equal(deployed.ok, true);
    assert.equal(wordSkillDeployed(fakeHome), true);
    assert.equal(existsSync(join(fakeHome, '.agents', 'skills', 'l2word-typst', 'SKILL.md')), true);

    const removed = await wordRemoveSkill(fakeHome);
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(wordSkillDeployed(fakeHome), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OrcaSessionManager waits for done across intermediate messages and ignores stale done while agent wait is active', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-turn-'));
  try {
    const store = new Store(dir);
    let readCall = 0;
    let releaseWait = null;
    const waitGate = new Promise((r) => {
      releaseWait = r;
    });

    const cli = {
      async runOrcaJson(args) {
        const cmd = `${args[0]} ${args[1] || ''}`.trim();
        if (cmd === 'agent installed') {
          return { ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } };
        }
        if (cmd === 'worktree ps') {
          return { ok: true, result: { worktrees: [] } };
        }
        if (cmd === 'agent launch') {
          return { ok: true, result: { outcome: { kind: 'structured', sessionId: 'orca-multi-1' } } };
        }
        if (cmd === 'agent send') {
          return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-wait-2' } } };
        }
        if (cmd === 'agent wait') {
          await waitGate;
          return { ok: true, result: { status: 'done', outcome: 'success' } };
        }
        if (cmd === 'agent read') {
          readCall += 1;
          // Call 1: beforePage on launch (empty)
          if (readCall === 1) {
            return { ok: true, result: { state: 'working', entries: [] } };
          }
          // Call 2: intermediate assistant text while still working + tool call
          if (readCall === 2) {
            return {
              ok: true,
              result: {
                state: 'working',
                entries: [
                  { kind: 'message', role: 'user', text: 'Edit intro' },
                  { kind: 'message', role: 'assistant', text: 'Checking main.typ first...' },
                  { kind: 'tool', name: 'edit_file', state: 'completed' }
                ]
              }
            };
          }
          // Call 3: launch finishes with final assistant message
          if (readCall === 3) {
            return {
              ok: true,
              result: {
                state: 'done',
                entries: [
                  { kind: 'message', role: 'user', text: 'Edit intro' },
                  { kind: 'message', role: 'assistant', text: 'Checking main.typ first...' },
                  { kind: 'tool', name: 'edit_file', state: 'completed' },
                  { kind: 'message', role: 'assistant', text: 'Updated intro cleanly.' }
                ]
              }
            };
          }
          // Call 4 (beforePage on send) & Call 5 (first poll while waitGate still pending): stale 'done' from turn 1
          if (readCall === 4 || readCall === 5) {
            if (readCall === 5) setTimeout(() => releaseWait?.(), 15);
            return {
              ok: true,
              result: {
                state: 'done',
                entries: [
                  { kind: 'message', role: 'user', text: 'Edit intro' },
                  { kind: 'message', role: 'assistant', text: 'Checking main.typ first...' },
                  { kind: 'tool', name: 'edit_file', state: 'completed' },
                  { kind: 'message', role: 'assistant', text: 'Updated intro cleanly.' }
                ]
              }
            };
          }
          // Call 6+: final read after waitGate resolves with turn 2 reply
          return {
            ok: true,
            result: {
              state: 'done',
              entries: [
                { kind: 'message', role: 'user', text: 'Edit intro' },
                { kind: 'message', role: 'assistant', text: 'Checking main.typ first...' },
                { kind: 'tool', name: 'edit_file', state: 'completed' },
                { kind: 'message', role: 'assistant', text: 'Updated intro cleanly.' },
                { kind: 'message', role: 'user', text: 'Now compile it' },
                { kind: 'message', role: 'assistant', text: 'Compiled with 0 errors.' }
              ]
            }
          };
        }
        return { ok: false, error: 'unexpected' };
      }
    };

    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 10 });
    const created = await mgr.createSession({ cwd: dir });

    const frames = [];
    const fakeReq = { on() {} };
    const fakeRes = {
      writeHead() {},
      write(chunk) {
        const m = /data:\s*(\{.*\})/.exec(String(chunk));
        if (m) frames.push(JSON.parse(m[1]));
      },
      end() {}
    };
    await mgr.follow(created.sessionId, fakeReq, fakeRes);

    // Turn 1 (launch): must NOT stop on intermediate assistant message
    await mgr.prompt({ sessionId: created.sessionId, text: 'Edit intro', requestId: 'r-1' });
    await new Promise((r) => setTimeout(r, 90));

    const t1Events = frames.filter((f) => f.type === 'event').map((f) => f.event);
    const t1Texts = t1Events
      .filter((e) => e.type === 'assistant/message')
      .map((e) => e.data.message.content[0].text);
    assert.deepEqual(t1Texts, ['Checking main.typ first...', 'Updated intro cleanly.']);
    assert.equal(t1Events.filter((e) => e.type === 'turn/end').length, 1);

    // Turn 2 (send): must NOT stop on stale 'done' before agent wait finishes
    const beforeCount = frames.length;
    await mgr.prompt({ sessionId: created.sessionId, text: 'Now compile it', requestId: 'r-2' });
    await new Promise((r) => setTimeout(r, 120));

    const t2Events = frames
      .slice(beforeCount)
      .filter((f) => f.type === 'event')
      .map((f) => f.event);
    const t2Texts = t2Events
      .filter((e) => e.type === 'assistant/message')
      .map((e) => e.data.message.content[0].text);
    assert.deepEqual(t2Texts, ['Compiled with 0 errors.']);
    assert.equal(t2Events.filter((e) => e.type === 'turn/end').length, 1);

    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OrcaSessionManager close() lets go of a turn parked on `agent wait`, and reopen() takes sessions again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-reopen-'));
  try {
    const store = new Store(dir);
    const state = { working: true };
    let waits = 0;
    let releaseWait = null;
    const cli = workingAgentCli(state, {
      'agent send': () => ({ ok: true, result: { receipt: { requestId: 'req-send' } } }),
      // Like the real CLI, the call stays pending until the agent's turn is over
      'agent wait': async () => {
        waits += 1;
        await new Promise((r) => {
          releaseWait = r;
        });
        return { ok: true, result: { status: 'done' } };
      }
    });
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: dir });
    const frames = await attachFollower(mgr, sessionId);

    // Turn 1 (launch) comes to an end, as in the other tests
    await mgr.prompt({ sessionId, text: 'Read the paper', requestId: 'req-0' });
    await waitFor(() => callsFor(cli, 'read').length >= 3, 'the agent to start working');
    state.working = false;
    await waitFor(() => eventTypes(frames).includes('turn/end'), 'the launch turn to end');

    // Turn 2 (send) is tracked by an `agent wait` child when the workbench closes
    await mgr.prompt({ sessionId, text: 'Revise the intro', requestId: 'req-1' });
    await waitFor(() => waits === 1, 'the turn to be tracked by `agent wait`');
    const waitOptions = cli.options[cli.calls.findIndex((c) => c[0] === 'agent' && c[1] === 'wait')];
    assert.equal(waitOptions.signal.aborted, false);
    assert.equal(mgr.activeTurns.size, 1);

    // ---- close(): the workbench goes away under a turn that is still running ----
    const atClose = frames.length;
    await mgr.close();
    assert.equal(mgr.closed, true);
    // The `agent wait` child is told to stop: nobody is left to hear what the agent does next
    assert.equal(waitOptions.signal.aborted, true);
    assert.equal(mgr.activeTurns.size, 0);
    assert.equal(mgr.followers.size, 0);
    releaseWait();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(frames.length, atClose, 'nothing more reaches the page that was closed');

    // ---- reopen(): the next workbench gets its sessions again ----
    mgr.reopen();
    assert.equal(mgr.closed, false);
    const again = await attachFollower(mgr, sessionId);
    assert.deepEqual(
      again.map((f) => f.type),
      ['snapshot']
    );
    await mgr.prompt({ sessionId, text: 'Tighten it', requestId: 'req-2' });
    await waitFor(() => waits === 2, 'the new turn to be tracked by `agent wait`');
    releaseWait();
    await waitFor(() => eventTypes(again).includes('turn/end'), 'the turn after the reopen to end');
    // One turn ended: the new one, not the one the close cancelled
    assert.deepEqual(eventTypes(again), ['turn/end']);

    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Enriched tool names ----

test('entriesToWireEvents names tool calls after the file they touched', () => {
  const names = (tool) =>
    entriesToWireEvents([{ kind: 'tool', callId: 'c1', state: 'completed', output: 'ok', timestamp: 1, ...tool }], {}).map(
      (e) => e.data.name
    );

  assert.deepEqual(names({ name: 'edit_file', path: 'C:\\Papers\\Thesis\\chapters\\intro.typ' }), [
    'edit_file (intro.typ)',
    'edit_file (intro.typ)'
  ]);
  assert.deepEqual(names({ name: 'read_file', file: '/papers/thesis/main.typ' }), ['read_file (main.typ)', 'read_file (main.typ)']);
  assert.deepEqual(names({ tool: 'write_file', target: 'notes.typ' }), ['write_file (notes.typ)', 'write_file (notes.typ)']);
  assert.deepEqual(names({ name: 'edit', input: { path: 'file:///C:/Papers/Thesis/main.typ#L10:20' } }), ['edit (main.typ)', 'edit (main.typ)']);
  assert.deepEqual(names({ name: 'edit', input: { file: 'D:\\papers\\refs.typ' } }), ['edit (refs.typ)', 'edit (refs.typ)']);
  assert.deepEqual(names({ name: 'apply_patch', args: { path: './ch1/section.typ' } }), [
    'apply_patch (section.typ)',
    'apply_patch (section.typ)'
  ]);

  // No usable target: the raw tool name is kept as it was
  for (const tool of [{ name: 'bash' }, { name: 'bash', path: '' }, { name: 'bash', path: 42 }, { name: 'bash', path: { nested: true } }]) {
    assert.deepEqual(names(tool), ['bash', 'bash']);
  }
  assert.deepEqual(names({ path: 'x.typ' }), ['tool (x.typ)', 'tool (x.typ)']);

  // Long names stay bounded
  const [long] = names({ name: 'n'.repeat(400), path: `${'d'.repeat(300)}\\${'f'.repeat(300)}.typ` });
  assert.ok(long.length <= 210, `tool name is ${long.length} chars`);
  assert.ok(long.endsWith(')'));
});

// ---- Model catalog & agent selection ----

test('modelCatalog resolves the default model/effort and lists installed agents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-catalog-'));
  try {
    const store = new Store(dir);
    let installed = [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex' },
      { id: 'pi', name: 'Pi', default: false }
    ];
    const cli = fakeCli({
      'agent installed': () => ({ ok: true, result: { agents: installed } }),
      'agent models': (args) => {
        if (!installed.length) return { ok: false, error: 'probe failed' };
        const models = {
          claude: [
            { id: 'claude-opus', label: 'Opus', isDefault: false },
            { id: 'claude-sonnet', label: 'Sonnet', isDefault: true, efforts: ['low', { value: 'high' }], defaultEffort: 'high' }
          ],
          codex: [{ id: 'codex-pro', label: 'Codex Pro', isDefault: true, defaultEffort: 'medium' }]
        }[args[args.indexOf('--agent') + 1]];
        return models ? { ok: true, result: { models } } : { ok: false, error: 'probe failed' };
      }
    });
    const mgr = new OrcaSessionManager({ store, cli });
    const agents = [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
      { id: 'pi', name: 'Pi', default: false }
    ];

    // No saved selection: the default agent's own default model and effort
    let catalog = await mgr.modelCatalog();
    assert.deepEqual(catalog.agents, agents);
    assert.deepEqual(catalog.default, { provider: 'claude', model: 'claude-sonnet', reasoningEffort: 'high' });
    assert.deepEqual(catalog.groups.find((g) => g.id === 'claude').models, [
      { id: 'claude-opus', name: 'Opus', isDefault: false, defaultEffort: null },
      {
        id: 'claude-sonnet',
        name: 'Sonnet',
        isDefault: true,
        defaultEffort: 'high',
        reasoning: { efforts: ['low', 'high'], defaultEffort: 'high' }
      }
    ]);
    assert.deepEqual(catalog.groups.find((g) => g.id === 'codex').models, [
      { id: 'codex-pro', name: 'Codex Pro', isDefault: true, defaultEffort: 'medium', reasoning: { defaultEffort: 'medium' } }
    ]);
    // A failed probe leaves only the placeholder entry, which is never reported as a selectable model
    assert.deepEqual(catalog.groups.find((g) => g.id === 'pi').models, [
      { id: 'default', name: 'Pi (Default)', isDefault: true, defaultEffort: null }
    ]);

    // A saved provider without a model resolves to that agent's default; a saved effort wins over the model's
    await store.setSettings({ orcaAgentSelection: { provider: 'codex', model: null, reasoningEffort: 'low' } });
    mgr.invalidateModelCache();
    catalog = await mgr.modelCatalog();
    assert.deepEqual(catalog.default, { provider: 'codex', model: 'codex-pro', reasoningEffort: 'low' });
    assert.deepEqual(catalog.agents, agents);

    // An explicitly saved model is left alone, and the cached branch resolves without new probes
    const probes = callsFor(cli, 'models').length;
    await store.setSettings({ orcaAgentSelection: { provider: 'codex', model: 'codex-mini', reasoningEffort: null } });
    catalog = await mgr.modelCatalog();
    assert.deepEqual(catalog.default, { provider: 'codex', model: 'codex-mini', reasoningEffort: null });
    await store.setSettings({ orcaAgentSelection: { provider: 'codex', model: null, reasoningEffort: null } });
    catalog = await mgr.modelCatalog();
    assert.deepEqual(catalog.default, { provider: 'codex', model: 'codex-pro', reasoningEffort: 'medium' });
    assert.equal(callsFor(cli, 'models').length, probes);
    assert.deepEqual(catalog.agents, agents);

    // When the CLI lists nothing, the bundled four are offered
    assert.deepEqual(await mgr.getInstalledAgents(), agents);
    installed = [];
    mgr.invalidateModelCache();
    const fallback = [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
      { id: 'antigravity', name: 'Antigravity', default: false },
      { id: 'zcode', name: 'ZCode', default: false }
    ];
    assert.deepEqual(await mgr.getInstalledAgents(), fallback);
    catalog = await mgr.modelCatalog();
    assert.deepEqual(catalog.agents, fallback);
    assert.deepEqual(catalog.groups.map((g) => g.id), ['claude', 'codex', 'antigravity', 'zcode']);
    // Only placeholder models exist, so no model id is resolved
    assert.deepEqual(catalog.default, { provider: 'codex', model: null, reasoningEffort: null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('selectModel switches agent on a live session through a fresh draft and leaves that session on its agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-select-'));
  try {
    const store = new Store(dir);
    const cli = fakeCli({
      'agent installed': () => ({
        ok: true,
        result: {
          agents: [
            { id: 'claude', name: 'Claude', default: true },
            { id: 'codex', name: 'Codex', default: false },
            { id: 'pi', name: 'Pi', default: false }
          ]
        }
      }),
      'agent models': (args) => {
        const agent = args[args.indexOf('--agent') + 1];
        if (agent === 'pi') return { ok: false, error: 'probe failed' };
        return {
          ok: true,
          result: {
            models: [
              { id: `${agent}-big`, label: 'Big', isDefault: false },
              { id: `${agent}-fast`, label: 'Fast', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'low' }
            ]
          }
        };
      },
      'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-live-1' } }),
      'agent read': () => ({ ok: true, result: { state: 'working', entries: [] } }),
      'agent send': () => ({ ok: true, result: { receipt: { requestId: 'req-send-1' } } }),
      'agent wait': () => ({ ok: true, result: { status: 'done' } })
    });
    const sessionsFile = join(dir, 'orca-sessions.json');
    const mgr = new OrcaSessionManager({ store, cli });
    await mgr.modelCatalog();

    const created = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis\\' });
    await mgr.prompt({ sessionId: created.sessionId, text: 'Check intro', requestId: 'r1' });
    await mgr.cancel({ sessionId: created.sessionId }); // stop polling the fake turn

    // Switching to another agent without naming a model takes that agent's default model and effort
    const switched = await mgr.selectModel({ sessionId: created.sessionId, provider: 'codex' });
    assert.deepEqual(switched.selected, { provider: 'codex', model: 'codex-fast', reasoningEffort: 'low' });
    assert.equal(switched.switchedAgentOnLiveSession, true);
    assert.equal(switched.previousAgent, 'claude');
    assert.equal(switched.newAgent, 'codex');
    assert.ok(switched.nextSessionId.startsWith('draft-'));
    assert.notEqual(switched.nextSessionId, created.sessionId);
    assert.deepEqual((await store.getSettings()).orcaAgentSelection, switched.selected);

    let map = await readJson(sessionsFile);
    assert.equal(map[created.sessionId].agent, 'claude'); // `agent send` cannot change a live session's agent
    assert.equal(map[created.sessionId].orcaSessionId, 'orca-live-1');
    assert.equal(map[switched.nextSessionId].agent, 'codex');
    assert.equal(map[switched.nextSessionId].model, 'codex-fast');
    assert.equal(map[switched.nextSessionId].reasoningEffort, 'low');
    assert.equal(map[switched.nextSessionId].orcaSessionId, null);
    assert.equal(map[switched.nextSessionId].cwd, 'C:/Papers/Thesis');

    // Opting out of the automatic draft still reports the switch, but creates nothing
    const kept = await mgr.selectModel({ sessionId: created.sessionId, provider: 'codex', autoSwitchSession: false });
    assert.deepEqual(kept, {
      selected: { provider: 'codex', model: 'codex-fast', reasoningEffort: 'low' },
      switchedAgentOnLiveSession: true,
      previousAgent: 'claude',
      newAgent: 'codex',
      nextSessionId: null
    });
    map = await readJson(sessionsFile);
    assert.equal(Object.keys(map).length, 2);
    assert.equal(map[created.sessionId].agent, 'claude');

    // An explicitly named model and effort are stored verbatim on a fresh draft
    const explicit = await mgr.selectModel({ sessionId: created.sessionId, provider: 'codex', model: 'codex-big', reasoningEffort: 'high' });
    assert.deepEqual(explicit.selected, { provider: 'codex', model: 'codex-big', reasoningEffort: 'high' });
    assert.ok(explicit.nextSessionId.startsWith('draft-'));
    assert.deepEqual((await store.getSettings()).orcaAgentSelection, explicit.selected);

    // Back to the live session's own agent: no new draft, and the launched conversation keeps the
    // model it started with (agent default here) while the choice is saved for new conversations.
    // An explicit effort keeps the agent's default model.
    const launchedWith = { provider: 'claude', model: null, reasoningEffort: null };
    const effortOnly = await mgr.selectModel({ sessionId: created.sessionId, provider: 'claude', reasoningEffort: 'high' });
    assert.deepEqual(effortOnly, {
      selected: { provider: 'claude', model: 'claude-fast', reasoningEffort: 'high' },
      keptLiveSession: true,
      sessionModel: launchedWith
    });
    assert.deepEqual(await mgr.selectModel({ sessionId: created.sessionId, provider: 'claude', model: 'claude-big', reasoningEffort: 'high' }), {
      selected: { provider: 'claude', model: 'claude-big', reasoningEffort: 'high' },
      keptLiveSession: true,
      sessionModel: launchedWith
    });
    assert.deepEqual((await store.getSettings()).orcaAgentSelection, { provider: 'claude', model: 'claude-big', reasoningEffort: 'high' });
    map = await readJson(sessionsFile);
    assert.equal(Object.keys(map).length, 3);
    assert.equal(map[created.sessionId].agent, 'claude');
    assert.equal(map[created.sessionId].model, null);
    assert.equal(map[created.sessionId].reasoningEffort, null);

    // A draft that has not launched yet simply takes the new agent
    const draft = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    assert.deepEqual(await mgr.selectModel({ sessionId: draft.sessionId, provider: 'codex', model: 'codex-big', reasoningEffort: 'high' }), {
      selected: { provider: 'codex', model: 'codex-big', reasoningEffort: 'high' }
    });
    map = await readJson(sessionsFile);
    assert.equal(map[draft.sessionId].agent, 'codex');
    assert.equal(map[draft.sessionId].model, 'codex-big');
    assert.equal(map[draft.sessionId].reasoningEffort, 'high');

    // Unknown session ids only persist the selection
    assert.deepEqual(await mgr.selectModel({ sessionId: 'draft-unknown', provider: 'claude', model: 'claude-fast', reasoningEffort: 'low' }), {
      selected: { provider: 'claude', model: 'claude-fast', reasoningEffort: 'low' }
    });

    // The old live session keeps talking to the Orca session it was launched with
    await mgr.prompt({ sessionId: created.sessionId, text: 'Revise section 2', requestId: 'r2' });
    const send = callsFor(cli, 'send').at(-1);
    assert.equal(send[2], 'orca_session_id:orca-live-1');
    assert.equal(send[send.indexOf('--text') + 1], 'Revise section 2');

    // A cold catalog is probed so the default model can still be resolved
    const cold = new OrcaSessionManager({ store, cli });
    const claudeBig = { provider: 'claude', model: 'claude-big', reasoningEffort: 'high' };
    await store.setSettings({ orcaAgentSelection: claudeBig });
    const probesBefore = callsFor(cli, 'models').length;
    assert.deepEqual(await cold.selectModel({ provider: 'codex' }), {
      selected: { provider: 'codex', model: 'codex-fast', reasoningEffort: 'low' }
    });
    assert.ok(callsFor(cli, 'models').length > probesBefore);

    // The workbench switches agent with an explicit `model: null`: it means the same as naming no model
    await store.setSettings({ orcaAgentSelection: claudeBig });
    assert.deepEqual(await cold.selectModel({ provider: 'codex', model: null }), {
      selected: { provider: 'codex', model: 'codex-fast', reasoningEffort: 'low' }
    });
    // Without an agent change, `null` still clears the model and leaves the effort alone
    assert.deepEqual(await cold.selectModel({ provider: 'codex', model: null }), {
      selected: { provider: 'codex', model: null, reasoningEffort: 'low' }
    });

    // An agent without any usable model resets both the model and the effort
    await store.setSettings({ orcaAgentSelection: claudeBig });
    assert.deepEqual(await cold.selectModel({ provider: 'pi' }), { selected: { provider: 'pi', model: null, reasoningEffort: null } });
    await cold.close();
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Typwriter lists and reattaches only its own conversations, and a draft never borrows another agent's model", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-own-'));
  try {
    const store = new Store(dir);
    const sessionsFile = join(dir, 'orca-sessions.json');
    const week = 7 * 24 * 60 * 60_000;
    // An older build adopted an Orca chat (keyed by its Orca id, no origin) and left a blank draft behind
    await writeFile(
      sessionsFile,
      JSON.stringify({
        'orca-adopted-1': {
          sessionId: 'orca-adopted-1',
          orcaSessionId: 'orca-adopted-1',
          cwd: 'C:/Papers/Thesis',
          agent: 'antigravity',
          model: 'gemini-x',
          reasoningEffort: 'medium',
          createdAt: 1,
          updatedAt: 1,
          blank: false
        },
        'draft-stale': {
          sessionId: 'draft-stale',
          orcaSessionId: null,
          cwd: 'C:/Papers/Thesis',
          agent: 'claude',
          model: null,
          reasoningEffort: null,
          createdAt: Date.now() - week - 60_000,
          updatedAt: Date.now() - week - 60_000,
          blank: true
        }
      }),
      'utf8'
    );
    let launches = 0;
    const cli = fakeCli({
      'agent installed': () => ({
        ok: true,
        result: { agents: [{ id: 'claude', name: 'Claude', default: true }, { id: 'antigravity', name: 'Antigravity' }] }
      }),
      'agent models': () => ({ ok: true, result: { models: [] } }),
      'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
      'agent list': () => ({
        ok: true,
        result: {
          agents: [
            { orcaSessionId: 'orca-native-7', kind: 'chat', agent: 'codex', worktreeId: 'w1', title: 'Native chat', updatedAt: Date.now() },
            { orcaSessionId: 'orca-launch-1', kind: 'chat', agent: 'claude', title: 'Orca title', updatedAt: 9e12 }
          ]
        }
      }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: `orca-launch-${++launches}` } }),
      'agent read': () => ({ ok: true, result: { state: 'done', entries: [] } })
    });
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });

    // Neither Orca's own chats nor the adopted legacy entry are listed; the week-old blank draft goes
    let listed = await mgr.listSessions();
    assert.deepEqual(listed.items, []);
    let map = await readJson(sessionsFile);
    assert.ok(!('draft-stale' in map));
    assert.ok('orca-adopted-1' in map); // kept on disk, never shown

    // Reattaching an Orca chat id, or the adopted entry, starts a fresh Typwriter draft instead
    const fromNative = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis', sessionId: 'orca-native-7' });
    const fromAdopted = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis', sessionId: 'orca-adopted-1' });
    assert.ok(fromNative.sessionId.startsWith('draft-'));
    assert.ok(fromAdopted.sessionId.startsWith('draft-'));
    map = await readJson(sessionsFile);
    assert.equal(map[fromNative.sessionId].origin, 'typwriter');
    assert.ok(!('orca-native-7' in map));
    // An id Typwriter does not know is never read as an Orca chat
    assert.deepEqual(await mgr.page({ sessionId: 'orca-native-7' }), { records: [], hasMore: false });
    assert.equal(callsFor(cli, 'read').length, 0);

    // fromNative was made under claude with no model; the saved selection then moves to antigravity
    await mgr.selectModel({ provider: 'antigravity', model: 'gemini-x', reasoningEffort: 'medium' });
    await mgr.prompt({
      sessionId: fromNative.sessionId,
      text: '[AG-EDIT] file:///C:/Papers/Thesis/main.typ#L1:2\n[意图] tighten',
      requestId: 'r1'
    });
    let launch = callsFor(cli, 'launch').at(-1);
    assert.equal(launch[launch.indexOf('--agent') + 1], 'claude');
    assert.ok(!launch.includes('--model'), 'a claude draft must not launch with a Gemini model id');
    assert.ok(!launch.includes('--effort'));

    // A draft of the saved agent takes the saved model; each records what it launched with
    const same = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    await mgr.prompt({ sessionId: same.sessionId, text: 'Check intro', requestId: 'r2' });
    launch = callsFor(cli, 'launch').at(-1);
    assert.equal(launch[launch.indexOf('--agent') + 1], 'antigravity');
    assert.equal(launch[launch.indexOf('--model') + 1], 'gemini-x');
    assert.equal(launch[launch.indexOf('--effort') + 1], 'medium');
    map = await readJson(sessionsFile);
    const ran = (id) => [map[id].agent, map[id].model, map[id].reasoningEffort];
    assert.deepEqual(ran(fromNative.sessionId), ['claude', null, null]);
    assert.deepEqual(ran(same.sessionId), ['antigravity', 'gemini-x', 'medium']);

    // Only Typwriter's three conversations list; Orca's time reaches the one Typwriter launched
    listed = await mgr.listSessions();
    assert.deepEqual(
      listed.items.map((i) => i.sessionId).sort(),
      [fromNative.sessionId, fromAdopted.sessionId, same.sessionId].sort()
    );
    const native = listed.items.find((i) => i.sessionId === fromNative.sessionId);
    assert.equal(native.updatedAt, 9e12);
    assert.equal(native.launched, true);
    assert.equal(listed.items.find((i) => i.sessionId === fromAdopted.sessionId).launched, false);
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('renaming a launched conversation renames it in Orca too, and forgetting drops it from the list only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-rename-'));
  try {
    const store = new Store(dir);
    const cli = fakeCli({
      'agent installed': () => ({ ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } }),
      'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-r-1' } }),
      'agent read': () => ({ ok: true, result: { state: 'done', entries: [] } }),
      'agent list': () => ({ ok: true, result: { agents: [] } }),
      'chat rename': () => ({ ok: true, result: {} })
    });
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const draft = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    const launched = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    await mgr.prompt({ sessionId: launched.sessionId, text: 'Check intro', requestId: 'r1' });

    // A draft is renamed locally only
    assert.deepEqual(await mgr.renameSession({ sessionId: draft.sessionId, title: '  Methods  ' }), { ok: true, title: 'Methods', renamedInOrca: false });
    assert.equal(callsFor(cli, 'rename').length, 0);
    // A launched conversation is renamed in Orca as well
    assert.deepEqual(await mgr.renameSession({ sessionId: launched.sessionId, title: 'Intro pass' }), { ok: true, title: 'Intro pass', renamedInOrca: true });
    assert.deepEqual(cli.calls.find((c) => c[0] === 'chat'), ['chat', 'rename', '--session', 'orca-r-1', '--name', 'Intro pass']);
    let listed = await mgr.listSessions();
    assert.equal(listed.items.find((i) => i.sessionId === launched.sessionId).title, 'Intro pass');
    assert.deepEqual(await mgr.renameSession({ sessionId: launched.sessionId, title: '   ' }), { ok: false, error: 'Empty title' });
    assert.deepEqual(await mgr.renameSession({ sessionId: 'orca-native-1', title: 'x' }), { ok: false, error: 'Unknown conversation' });

    // Forgetting removes it from Typwriter; nothing is asked of Orca
    const before = cli.calls.length;
    assert.deepEqual(await mgr.forgetSession({ sessionId: launched.sessionId }), { ok: true });
    assert.equal(cli.calls.slice(before).filter((c) => c[0] !== 'agent' || c[1] !== 'read').length, 0);
    listed = await mgr.listSessions();
    assert.deepEqual(listed.items.map((i) => i.sessionId), [draft.sessionId]);
    assert.deepEqual(await mgr.forgetSession({ sessionId: launched.sessionId }), { ok: false, error: 'Unknown conversation' });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Launch: worktree matching, preset header, edit note ----

test('launch uses the longest ancestor worktree for a subfolder and names the paper directory in the prompt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-subfolder-'));
  try {
    const store = new Store(dir);
    const cli = fakeCli({
      'agent installed': () => ({ ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } }),
      'worktree ps': () => ({
        ok: true,
        result: {
          worktrees: [
            { path: 'C:\\Papers', identity: { key: 'wt:local:papers' } },
            { path: 'C:\\Papers\\Thesis\\', address: { worktree: 'thesis-address' } },
            { path: 'C:\\Papers\\Thesis\\data', worktreeId: 'wt-data' },
            { path: 'D:\\Elsewhere', identity: { key: 'wt:elsewhere' } }
          ]
        }
      }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-worktree-1' } }),
      'agent read': () => ({ ok: true, result: { state: 'working', entries: [] } })
    });
    const mgr = new OrcaSessionManager({ store, cli });
    const launchFor = async (cwd) => {
      const { sessionId } = await mgr.createSession({ cwd });
      await mgr.prompt({ sessionId, text: 'Check intro', requestId: sessionId });
      await mgr.cancel({ sessionId }); // stop polling the fake turn
      const launch = callsFor(cli, 'launch').at(-1);
      return {
        worktree: launch.includes('--worktree') ? launch[launch.indexOf('--worktree') + 1] : null,
        prompt: launch[launch.indexOf('--prompt') + 1]
      };
    };
    const note = (cwd) => `[Typwriter Paper Directory: ${cwd}]\nPlease operate on files inside this directory.\n\n`;

    // A deep subfolder goes to the longest listed ancestor, scoped by the prompt
    let result = await launchFor('C:\\Papers\\Thesis\\data\\ch1\\');
    assert.equal(result.worktree, 'id:wt-data');
    assert.equal(result.prompt, `${note('C:/Papers/Thesis/data/ch1')}Check intro`);

    result = await launchFor('C:\\Papers\\Thesis\\figures');
    assert.equal(result.worktree, 'thesis-address');
    assert.equal(result.prompt, `${note('C:/Papers/Thesis/figures')}Check intro`);

    // The worktree itself needs no directory note
    result = await launchFor('C:\\Papers\\Thesis');
    assert.equal(result.worktree, 'thesis-address');
    assert.equal(result.prompt, 'Check intro');

    // Only the outer worktree is an ancestor
    result = await launchFor('C:\\Papers\\Letters');
    assert.equal(result.worktree, 'identity:wt:local:papers');
    assert.equal(result.prompt, `${note('C:/Papers/Letters')}Check intro`);

    // A shared path prefix is not an ancestor: no worktree, so the directory is named instead
    result = await launchFor('C:\\Papers2\\Standalone');
    assert.equal(result.worktree, null);
    assert.equal(result.prompt, `${note('C:/Papers2/Standalone')}Check intro`);

    // An existing folder that `worktree ps` does not list
    result = await launchFor(dir);
    assert.equal(result.worktree, `path:${dir.replace(/\\/g, '/')}`);
    assert.equal(result.prompt, 'Check intro');
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('first launch prepends the persona/preset header and every [AG-EDIT] prompt carries the edit note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-preset-'));
  try {
    const store = new Store(dir);
    await store.setSettings({
      agentPersona: '  You are a meticulous Typst academic editor.\nPrefer concise prose.  ',
      agentPresetSkills: ['typst-layout', '  zotero-cite ', '', 'typst-math', 'typst-layout']
    });
    const cli = fakeCli({
      'agent installed': () => ({ ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } }),
      'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-preset-1' } }),
      'agent send': () => ({ ok: true, result: { receipt: { requestId: 'req-preset' } } }),
      'agent wait': () => ({ ok: true, result: { status: 'done' } }),
      'agent read': () => ({ ok: true, result: { state: 'done', entries: [] } })
    });
    const NOTE =
      '\n\n[Orca Edit Note] If your edit tool requires reading the file first, read only the cited line range and keep your edit strictly within those bounds.';
    const lastPrompt = () => {
      const call = callsFor(cli, 'launch').at(-1);
      return call[call.indexOf('--prompt') + 1];
    };
    const lastSentText = () => {
      const call = callsFor(cli, 'send').at(-1);
      return call[call.indexOf('--text') + 1];
    };
    const launchText = async (manager, text) => {
      const { sessionId } = await manager.createSession({ cwd: 'C:\\Papers\\Thesis' });
      await manager.prompt({ sessionId, text, requestId: sessionId });
      await manager.cancel({ sessionId }); // stop polling the fake turn
      return lastPrompt();
    };

    const mgr = new OrcaSessionManager({ store, cli });
    const { sessionId } = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    const frames = await attachFollower(mgr, sessionId);
    const edit = '[AG-EDIT] file:///C:/Papers/Thesis/main.typ#L10:20\n[意图] Tighten the intro';
    await mgr.prompt({ sessionId, text: edit, requestId: 'r1' });
    await mgr.cancel({ sessionId }); // stop polling the fake turn

    assert.equal(
      lastPrompt(),
      '[Typwriter Assistant Preset]\n' +
        'Persona: You are a meticulous Typst academic editor.\nPrefer concise prose.\n' +
        'Preferred Skills: typst-layout, zotero-cite, typst-math\n' +
        '\n' +
        '[Typwriter Paper Directory: C:/Papers/Thesis]\nPlease operate on files inside this directory.\n' +
        '\n' +
        `${edit}${NOTE}`
    );
    // The title still comes from the user's own text
    assert.equal(frames.find((f) => f.event?.type === 'session/title')?.event.data.title, 'main.typ L10–20 · Tighten the intro');

    // Later turns are plain sends: the preset is first-launch only, the note follows every [AG-EDIT]
    await mgr.prompt({ sessionId, text: 'Now summarize the changes', requestId: 'r2' });
    assert.equal(lastSentText(), 'Now summarize the changes');
    await mgr.prompt({ sessionId, text: '[AG-EDIT] file:///C:/Papers/Thesis/main.typ#L40:44 fix', requestId: 'r3' });
    assert.equal(lastSentText(), `[AG-EDIT] file:///C:/Papers/Thesis/main.typ#L40:44 fix${NOTE}`);

    // Skills also arrive as a comma-separated string, and either field works alone
    const other = new Store(join(dir, 'other'));
    await other.setSettings({ agentPresetSkills: 'typst-layout, zotero-cite，typst-math\n' });
    const b = new OrcaSessionManager({ store: other, cli });
    assert.ok(
      (await launchText(b, 'Hello')).startsWith(
        '[Typwriter Assistant Preset]\nPreferred Skills: typst-layout, zotero-cite, typst-math\n\n[Typwriter Paper Directory: C:/Papers/Thesis]\n'
      )
    );
    assert.equal(lastPrompt().includes('[Orca Edit Note]'), false);

    await other.setSettings({ agentPersona: ` ${'P'.repeat(5000)} `, agentPresetSkills: [] });
    assert.ok(
      (await launchText(b, 'Hello')).startsWith(
        `[Typwriter Assistant Preset]\nPersona: ${'P'.repeat(4000)}\n\n[Typwriter Paper Directory: C:/Papers/Thesis]\n`
      )
    );
    assert.equal(lastPrompt().includes('Preferred Skills'), false);

    // Without either setting there is no preset header at all
    await other.setSettings({ agentPersona: '   ', agentPresetSkills: '' });
    assert.equal(
      await launchText(b, 'Hello'),
      '[Typwriter Paper Directory: C:/Papers/Thesis]\nPlease operate on files inside this directory.\n\nHello'
    );
    await b.close();
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Turn diff & revert ----

test('a finished turn emits typwriter/turn-diff right before turn/end and revertLastTurn restores the .typ files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-revert-'));
  try {
    const paper = join(dir, 'paper');
    const main = join(paper, 'main.typ');
    const intro = join(paper, 'chapters', 'intro.typ');
    const notes = join(paper, 'chapters', 'notes.typ');
    const fresh = join(paper, 'new.typ');
    const refs = join(paper, 'refs.bib');
    const dep = join(paper, 'node_modules', 'pkg', 'dep.typ');
    const MAIN_BEFORE = '= Title\n\nThe quick brown fox.\n\nOld conclusion.\n';
    const MAIN_AFTER = MAIN_BEFORE.replace('Old conclusion.', 'New conclusion.\nAdded line.');
    const INTRO_BEFORE = '= Intro\n\nWelcome.\n';
    for (const sub of ['chapters', 'node_modules/pkg', '.git', 'bin', '.orca']) {
      await mkdir(join(paper, sub), { recursive: true });
    }
    await writeFile(main, MAIN_BEFORE);
    await writeFile(intro, INTRO_BEFORE);
    await writeFile(refs, '@book{a}\n');
    await writeFile(dep, '// dependency\n');
    for (const sub of ['.git', 'bin', '.orca']) await writeFile(join(paper, sub, 'scratch.typ'), '// ignored\n');

    const store = new Store(dir);
    const state = { working: true };
    const cli = workingAgentCli(state);
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: paper });
    const frames = await attachFollower(mgr, sessionId);

    let snap;
    const events = await turnWithEdits(mgr, cli, state, frames, sessionId, 'Revise the conclusion', async () => {
      // The snapshot is taken before the agent starts working
      snap = mgr.turnSnapshots.get(sessionId);
      assert.ok(snap.turnId);
      assert.equal(snap.complete, true);
      assert.deepEqual([...snap.before.keys()].sort(), ['chapters/intro.typ', 'main.typ']);

      await writeFile(main, MAIN_AFTER);
      await rm(intro);
      await writeFile(notes, '= Notes\n\nFresh notes.\n');
      await writeFile(fresh, '= New\n');
      await writeFile(refs, '@book{a}\n@book{b}\n'); // not a .typ file: never tracked
      await writeFile(dep, '// rewritten\n'); // inside a skipped folder
      for (const sub of ['.git', 'bin', '.orca']) await writeFile(join(paper, sub, 'scratch.typ'), '// changed\n');
    });

    assert.deepEqual(events.map((e) => e.type), ['session/title', 'typwriter/turn-diff', 'turn/end']);
    const diff = events[1].data;
    assert.equal(diff.sessionId, sessionId);
    assert.equal(diff.turnId, snap.turnId);
    assert.equal(diff.cwd, paper.replace(/\\/g, '/'));
    assert.equal(diff.partial, false);
    assert.deepEqual(
      diff.files.map((f) => [f.path, f.status, f.addedLines, f.removedLines]),
      [
        ['chapters/intro.typ', 'deleted', 0, 3],
        ['chapters/notes.typ', 'created', 3, 0],
        ['main.typ', 'modified', 2, 1],
        ['new.typ', 'created', 1, 0]
      ]
    );
    const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f]));
    assert.equal(
      byPath['main.typ'].diffPreview,
      '--- a/main.typ\n+++ b/main.typ\n@@ -2,4 +2,5 @@\n \n The quick brown fox.\n \n-Old conclusion.\n+New conclusion.\n+Added line.'
    );
    assert.equal(
      byPath['chapters/intro.typ'].diffPreview,
      '--- a/chapters/intro.typ\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-= Intro\n-\n-Welcome.'
    );
    assert.equal(
      byPath['chapters/notes.typ'].diffPreview,
      '--- /dev/null\n+++ b/chapters/notes.typ\n@@ -0,0 +1,3 @@\n+= Notes\n+\n+Fresh notes.'
    );
    assert.equal(byPath['new.typ'].diffPreview, '--- /dev/null\n+++ b/new.typ\n@@ -0,0 +1 @@\n+= New');
    // Every entry carries the canonical counts/preview and the shorter names the workbench shim renders
    assert.deepEqual(Object.keys(diff.files[0]).sort(), [
      'added',
      'addedLines',
      'diff',
      'diffPreview',
      'path',
      'removed',
      'removedLines',
      'status'
    ]);
    for (const f of diff.files) {
      assert.equal(f.added, f.addedLines);
      assert.equal(f.removed, f.removedLines);
      assert.equal(f.diff, f.diffPreview);
    }

    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff });
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId: 'draft-unknown' }), { ok: true, diff: null });
    assert.deepEqual(await mgr.getLastTurnDiff({}), { ok: true, diff: null });

    // A turnId from another turn never reverts this one
    const notFound = { ok: false, error: 'No revertable snapshot found for this turn' };
    assert.deepEqual(await mgr.revertLastTurn({ sessionId, turnId: 'some-older-turn' }), notFound);
    assert.equal(await readFile(main, 'utf8'), MAIN_AFTER);

    assert.deepEqual(await mgr.revertLastTurn({ sessionId, turnId: diff.turnId }), {
      ok: true,
      restored: ['chapters/intro.typ', 'chapters/notes.typ', 'main.typ', 'new.typ']
    });
    assert.equal(await readFile(main, 'utf8'), MAIN_BEFORE);
    assert.equal(await readFile(intro, 'utf8'), INTRO_BEFORE);
    assert.equal(existsSync(notes), false);
    assert.equal(existsSync(fresh), false);
    assert.equal(await readFile(refs, 'utf8'), '@book{a}\n@book{b}\n');
    assert.equal(await readFile(dep, 'utf8'), '// rewritten\n');
    assert.equal(await readFile(join(paper, '.git', 'scratch.typ'), 'utf8'), '// changed\n');

    // The snapshot is consumed
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff: null });
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), notFound);
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('send turns diff after `agent wait`; clean, aborted and failed turns emit no diff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-sendiff-'));
  try {
    const paper = join(dir, 'paper');
    await mkdir(paper, { recursive: true });
    const main = join(paper, 'main.typ');
    const MAIN = '= Title\n\nOriginal paragraph.\n';
    await writeFile(main, MAIN);

    const store = new Store(dir);
    const state = { working: true };
    let waitOutcome = { ok: true, result: { status: 'done' } };
    let agentWaitStarted = null;
    let releaseAgentWait = null;
    const cli = workingAgentCli(state, {
      'agent send': () => ({ ok: true, result: { receipt: { requestId: 'req-send' } } }),
      'agent wait': async () => {
        agentWaitStarted?.();
        await new Promise((r) => {
          releaseAgentWait = r;
        });
        return waitOutcome;
      }
    });
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: paper });
    const frames = await attachFollower(mgr, sessionId);

    const settledTypes = async (from) => {
      await waitFor(
        () => eventTypes(frames, from).some((t) => ['turn/end', 'turn/error', 'turn/aborted'].includes(t)),
        'the turn to settle'
      );
      return eventTypes(frames, from);
    };
    const sendAndPark = async (text) => {
      const from = frames.length;
      const started = new Promise((r) => {
        agentWaitStarted = r;
      });
      await mgr.prompt({ sessionId, text, requestId: `req-${from}` });
      await started; // the tracker is now parked on `agent wait`
      return from;
    };

    // Turn 1 (launch): nothing changed, so there is no diff event at all
    await mgr.prompt({ sessionId, text: 'Read the paper', requestId: 'req-0' });
    await waitFor(() => callsFor(cli, 'read').length >= 3, 'the agent to start working');
    state.working = false;
    assert.deepEqual(await settledTypes(0), ['session/title', 'turn/end']);
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff: null });

    // Turn 2 (send): the agent edits while `agent wait` is still pending
    let from = await sendAndPark('Rewrite the paragraph');
    await writeFile(main, MAIN.replace('Original paragraph.', 'Rewritten paragraph.'));
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), {
      ok: false,
      error: 'Cannot revert while the agent is still working on this turn'
    });
    releaseAgentWait();
    assert.deepEqual(await settledTypes(from), ['typwriter/turn-diff', 'turn/end']);
    const diff = frames.slice(from).find((f) => f.event?.type === 'typwriter/turn-diff').event.data;
    assert.deepEqual(diff.files.map((f) => [f.path, f.status, f.addedLines, f.removedLines]), [['main.typ', 'modified', 1, 1]]);
    assert.equal(
      diff.files[0].diffPreview,
      '--- a/main.typ\n+++ b/main.typ\n@@ -1,3 +1,3 @@\n = Title\n \n-Original paragraph.\n+Rewritten paragraph.'
    );

    // The sessionId alone is enough to revert, and it consumes the snapshot
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), { ok: true, restored: ['main.typ'] });
    assert.equal(await readFile(main, 'utf8'), MAIN);
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), { ok: false, error: 'No revertable snapshot found for this turn' });

    // Turn 3: a clean turn replaces the snapshot and reports nothing
    from = await sendAndPark('Thanks');
    releaseAgentWait();
    assert.deepEqual(await settledTypes(from), ['turn/end']);
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff: null });

    // Turn 4: aborted mid-edit, so no summary is emitted, but the half-done edit can still be undone
    from = await sendAndPark('Delete the title');
    await writeFile(main, 'broken\n');
    await mgr.cancel({ sessionId });
    releaseAgentWait();
    await new Promise((r) => setTimeout(r, 30)); // give the tracker time to unwind without emitting
    assert.deepEqual(eventTypes(frames, from), ['turn/aborted']);
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff: null });
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), { ok: true, restored: ['main.typ'] });
    assert.equal(await readFile(main, 'utf8'), MAIN);

    // Turn 5: a failed turn
    waitOutcome = { ok: false, error: 'Agent turn failed' };
    from = await sendAndPark('Break something');
    await writeFile(main, 'still broken\n');
    releaseAgentWait();
    assert.deepEqual(await settledTypes(from), ['turn/error']);
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff: null });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an over-cap snapshot never lets revertLastTurn delete .typ files it did not capture', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-cap-'));
  try {
    const paper = join(dir, 'paper');
    await mkdir(paper, { recursive: true });
    const name = (i) => `f${String(i).padStart(3, '0')}.typ`;
    for (let i = 0; i < 62; i++) await writeFile(join(paper, name(i)), `// file ${i}\n`);

    const store = new Store(dir);
    const state = { working: true };
    const cli = workingAgentCli(state);
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: paper });
    const frames = await attachFollower(mgr, sessionId);

    let gone;
    let edited;
    const events = await turnWithEdits(mgr, cli, state, frames, sessionId, 'Tidy up', async () => {
      const snap = mgr.turnSnapshots.get(sessionId);
      assert.equal(snap.before.size, 60);
      assert.equal(snap.complete, false);
      // Two captured files vanish, so files the capped "before" scan never saw are part of the "after" scan.
      const captured = [...snap.before.keys()];
      gone = captured.slice(0, 2);
      edited = captured[2];
      for (const rel of gone) await rm(join(paper, rel));
      await writeFile(join(paper, edited), '// edited by the agent\n');
    });

    assert.deepEqual(events.map((e) => e.type), ['session/title', 'typwriter/turn-diff', 'turn/end']);
    const diff = events[1].data;
    assert.equal(diff.partial, true);
    const byPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const expected = [...gone.map((rel) => [rel, 'deleted']), [edited, 'modified']].sort(byPath);
    assert.deepEqual(diff.files.map((f) => [f.path, f.status]), expected);

    // Revert restores what it captured and removes nothing it cannot vouch for
    assert.deepEqual(await mgr.revertLastTurn({ sessionId, turnId: diff.turnId }), {
      ok: true,
      restored: expected.map(([rel]) => rel)
    });
    for (let i = 0; i < 62; i++) assert.ok(existsSync(join(paper, name(i))), `${name(i)} did not survive the revert`);
    assert.equal(await readFile(join(paper, edited), 'utf8'), `// file ${Number(edited.slice(1, 4))}\n`);
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('revertLastTurn refuses snapshot paths outside the paper directory before touching any file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-traversal-'));
  try {
    const paper = join(dir, 'paper');
    await mkdir(join(paper, 'chapters'), { recursive: true });
    await mkdir(join(dir, 'outside'), { recursive: true });
    const main = join(paper, 'main.typ');
    const chapter = join(paper, 'chapters', 'extra.typ');
    const MAIN_BEFORE = '= Title\n\nOriginal.\n';
    const MAIN_AFTER = '= Title\n\nEdited by the agent.\n';
    await writeFile(main, MAIN_BEFORE);
    await writeFile(chapter, '= Extra\n');

    const store = new Store(dir);
    const state = { working: true };
    const cli = workingAgentCli(state);
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: paper });
    const frames = await attachFollower(mgr, sessionId);
    await turnWithEdits(mgr, cli, state, frames, sessionId, 'Edit the body', async () => {
      await writeFile(main, MAIN_AFTER);
      await rm(join(paper, 'chapters'), { recursive: true, force: true });
    });

    const snap = mgr.turnSnapshots.get(sessionId);
    const outside = { ok: false, error: 'Snapshot contains a path outside the paper directory' };

    // A relative path that climbs out of the paper directory
    snap.before.set('../outside/evil.typ', 'pwned\n');
    assert.deepEqual(await mgr.revertLastTurn({ sessionId, turnId: snap.turnId }), outside);
    assert.equal(existsSync(join(dir, 'outside', 'evil.typ')), false);
    assert.equal(await readFile(main, 'utf8'), MAIN_AFTER); // nothing was written before the check failed
    assert.equal(existsSync(chapter), false);

    // ...and an absolute one
    snap.before.delete('../outside/evil.typ');
    snap.before.set(join(dir, 'evil.typ'), 'pwned\n');
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), outside);
    assert.equal(existsSync(join(dir, 'evil.typ')), false);
    assert.equal(await readFile(main, 'utf8'), MAIN_AFTER);

    // Without the rogue entry the same snapshot reverts cleanly, recreating the deleted folder
    snap.before.delete(join(dir, 'evil.typ'));
    assert.deepEqual(await mgr.revertLastTurn({ sessionId }), { ok: true, restored: ['chapters/extra.typ', 'main.typ'] });
    assert.equal(await readFile(main, 'utf8'), MAIN_BEFORE);
    assert.equal(await readFile(chapter, 'utf8'), '= Extra\n');
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('openInOrca reports where the live Orca session is and refuses sessions never launched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-show-'));
  try {
    const store = new Store(dir);
    let showFails = false;
    const shown = { worktree: { path: 'C:\\Papers' }, panes: ['right'] };
    const cli = fakeCli({
      'agent installed': () => ({ ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } }),
      'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-show-1' } }),
      'agent read': () => ({ ok: true, result: { state: 'working', entries: [] } }),
      'agent show': () => (showFails ? { ok: false, error: 'not found' } : { ok: true, result: shown })
    });
    const mgr = new OrcaSessionManager({ store, cli });
    const { sessionId } = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    const notLaunched = { ok: false, error: 'Session has not been launched in Orca yet' };
    assert.deepEqual(await mgr.openInOrca({ sessionId }), notLaunched);
    assert.deepEqual(await mgr.openInOrca({}), notLaunched);

    await mgr.prompt({ sessionId, text: 'Check intro', requestId: 'r1' });
    await mgr.cancel({ sessionId }); // stop polling the fake turn
    assert.deepEqual(await mgr.openInOrca({ sessionId }), {
      ok: true,
      orcaSessionId: 'orca-show-1',
      agent: 'claude',
      show: shown
    });
    const show = callsFor(cli, 'show').at(-1);
    assert.deepEqual(show, ['agent', 'show', 'orca_session_id:orca-show-1']);
    assert.equal(cli.options[cli.calls.indexOf(show)].timeoutMs, 5000);

    // A failing `agent show` still answers; only `show` is dropped
    showFails = true;
    assert.deepEqual(await mgr.openInOrca({ sessionId }), { ok: true, orcaSessionId: 'orca-show-1', agent: 'claude', show: null });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a turn tracker that outlives its turn never reports the newer turn that replaced its snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-superseded-'));
  try {
    const paper = join(dir, 'paper');
    await mkdir(paper, { recursive: true });
    const main = join(paper, 'main.typ');
    await writeFile(main, '= Title\n\nOriginal.\n');

    const store = new Store(dir);
    const state = { working: true };
    let noteWaitCalled = null;
    let releaseAgentWait = null;
    const cli = workingAgentCli(state, {
      'agent send': () => ({ ok: true, result: { receipt: { requestId: 'req-send' } } }),
      'agent wait': () => {
        noteWaitCalled?.();
        return new Promise((r) => {
          releaseAgentWait = () => r({ ok: true, result: { status: 'done' } });
        });
      }
    });
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: paper });
    const frames = await attachFollower(mgr, sessionId);

    // Turn 1 (launch) is still polling when turn 2 is sent on the same session
    await mgr.prompt({ sessionId, text: 'Take a first look', requestId: 'req-1' });
    await waitFor(() => callsFor(cli, 'read').length >= 3, 'the first turn to start polling');
    const waitCalled = new Promise((r) => {
      noteWaitCalled = r;
    });
    await mgr.prompt({ sessionId, text: 'Rewrite the body', requestId: 'req-2' });
    await waitCalled;
    await writeFile(main, '= Title\n\nRewritten.\n');
    releaseAgentWait();
    await waitFor(() => eventTypes(frames).includes('turn/end'), 'the second turn to end');
    const diff = frames.find((f) => f.event?.type === 'typwriter/turn-diff')?.event.data;
    assert.deepEqual(diff.files.map((f) => [f.path, f.status]), [['main.typ', 'modified']]);

    // Turn 1's tracker only sees now that its turn is over; it must not summarize turn 2 a second time
    state.working = false;
    await waitFor(() => !mgr.activeTurns.has(sessionId), 'the first tracker to unwind');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(frames.filter((f) => f.event?.type === 'typwriter/turn-diff').length, 1);
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a turn cancelled while it is being finalized is not summarized after its turn/aborted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-late-cancel-'));
  try {
    const paper = join(dir, 'paper');
    await mkdir(paper, { recursive: true });
    const main = join(paper, 'main.typ');
    await writeFile(main, '= Title\n\nOriginal.\n');

    const store = new Store(dir);
    const state = { working: true };
    const cli = workingAgentCli(state, {
      'agent read': () => ({
        ok: true,
        result: {
          state: state.working ? 'working' : 'done',
          entries: state.working ? [] : [{ kind: 'message', role: 'assistant', text: 'Rewritten.' }]
        }
      })
    });
    const mgr = new OrcaSessionManager({ store, cli, pollIntervalMs: 5 });
    const { sessionId } = await mgr.createSession({ cwd: paper });
    // The tracker pushes the final message and only then scans for the diff, so cancelling the moment
    // that message arrives lands the abort inside that window every time.
    const frames = await attachFollower(mgr, sessionId, (frame) => {
      if (frame.event?.type === 'assistant/message') mgr.cancel({ sessionId });
    });

    await mgr.prompt({ sessionId, text: 'Rewrite the body', requestId: 'req-1' });
    await waitFor(() => callsFor(cli, 'read').length >= 3, 'the agent to start working');
    await writeFile(main, '= Title\n\nRewritten.\n');
    state.working = false;
    await waitFor(() => eventTypes(frames).includes('turn/aborted'), 'turn/aborted');
    await new Promise((r) => setTimeout(r, 50)); // give the tracker time to run and discard its diff scan

    assert.deepEqual(eventTypes(frames), ['session/title', 'assistant/message', 'turn/aborted']);
    assert.deepEqual(await mgr.getLastTurnDiff({ sessionId }), { ok: true, diff: null });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Snapshot & diff helpers ----

test('snapshotTypFiles reads only .typ text files within its caps; diffTypFiles renders compact line-level previews', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-helpers-'));
  try {
    const root = join(dir, 'paper');
    const skipped = ['.git', 'node_modules', 'bin', '.orca'];
    await mkdir(join(root, 'chapters', 'deep'), { recursive: true });
    for (const sub of skipped) await mkdir(join(root, sub), { recursive: true });
    await writeFile(join(root, 'main.typ'), '= Title\r\n\r\nBody.\r\n'); // line endings are kept verbatim
    await writeFile(join(root, 'chapters', 'deep', 'part.typ'), '= Part\n');
    await writeFile(join(root, 'refs.bib'), '@book{a}\n'); // not a .typ file
    await writeFile(join(root, 'oversize.typ'), `x`.repeat(512 * 1024 + 1));
    await writeFile(join(root, 'latin1.typ'), Buffer.from([0x3d, 0x20, 0xe9, 0x0a])); // not UTF-8: never re-encoded
    for (const sub of skipped) await writeFile(join(root, sub, 'ignored.typ'), 'x\n');

    const snap = await snapshotTypFiles(root);
    assert.deepEqual([...snap.keys()].sort(), ['chapters/deep/part.typ', 'main.typ']);
    assert.equal(snap.get('main.typ'), '= Title\r\n\r\nBody.\r\n');
    assert.equal((await snapshotTypFiles('')).size, 0);
    assert.equal((await snapshotTypFiles(undefined)).size, 0);
    assert.equal((await snapshotTypFiles(join(dir, 'missing'))).size, 0);

    // At most 60 .typ files are read
    const many = join(dir, 'many');
    await mkdir(many, { recursive: true });
    for (let i = 0; i < 62; i++) await writeFile(join(many, `${i}.typ`), `${i}\n`);
    assert.equal((await snapshotTypFiles(many)).size, 60);

    // Two separate edits become two hunks with three lines of context each
    const context = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');
    const OLD = context(20).replace('line 3\n', 'line three\n').replace('line 18\n', 'line eighteen\n');
    const NEW = context(20).replace('line 3\n', 'line 3 edited\n').replace('line 18\n', 'line 18 edited\nline 18a\n');
    const before = new Map([
      ['a.typ', OLD],
      ['gone.typ', 'bye\n'],
      ['same.typ', 'same\n'],
      ['eol.typ', 'a\r\nb\r\n']
    ]);
    const after = new Map([
      ['a.typ', NEW],
      ['same.typ', 'same\n'],
      ['eol.typ', 'a\nb\n'], // line endings alone are not a change
      ['new.typ', 'hello\n']
    ]);
    const files = diffTypFiles(before, after);
    assert.deepEqual(
      files.map((f) => [f.path, f.status, f.addedLines, f.removedLines]),
      [
        ['a.typ', 'modified', 3, 2],
        ['gone.typ', 'deleted', 0, 1],
        ['new.typ', 'created', 1, 0]
      ]
    );
    assert.equal(
      files[0].diffPreview,
      [
        '--- a/a.typ',
        '+++ b/a.typ',
        '@@ -1,6 +1,6 @@',
        ' line 1',
        ' line 2',
        '-line three',
        '+line 3 edited',
        ' line 4',
        ' line 5',
        ' line 6',
        '@@ -15,6 +15,7 @@',
        ' line 15',
        ' line 16',
        ' line 17',
        '-line eighteen',
        '+line 18 edited',
        '+line 18a',
        ' line 19',
        ' line 20'
      ].join('\n')
    );
    assert.equal(files[1].diffPreview, '--- a/gone.typ\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye');
    assert.equal(files[2].diffPreview, '--- /dev/null\n+++ b/new.typ\n@@ -0,0 +1 @@\n+hello');
    // New files are only reported when the caller vouches for the "before" scan
    assert.deepEqual(diffTypFiles(before, after, { created: false }).map((f) => f.path), ['a.typ', 'gone.typ']);

    // A lost trailing newline is still a change to the last line
    const [eolLost] = diffTypFiles(new Map([['x.typ', 'a\nb\n']]), new Map([['x.typ', 'a\nb']]));
    assert.deepEqual(
      [eolLost.addedLines, eolLost.removedLines, eolLost.diffPreview],
      [1, 1, '--- a/x.typ\n+++ b/x.typ\n@@ -1,2 +1,2 @@\n a\n-b\n+b']
    );
    const [empty] = diffTypFiles(new Map(), new Map([['empty.typ', '']]));
    assert.deepEqual(empty, {
      path: 'empty.typ',
      status: 'created',
      addedLines: 0,
      removedLines: 0,
      diffPreview: '--- /dev/null\n+++ b/empty.typ',
      added: 0,
      removed: 0,
      diff: '--- /dev/null\n+++ b/empty.typ'
    });

    // Previews are capped at 4000 characters per file
    const [big] = diffTypFiles(new Map(), new Map([['big.typ', context(3000)]]));
    assert.equal(big.addedLines, 3000);
    assert.ok(big.diffPreview.length <= 4000, `preview is ${big.diffPreview.length} chars`);
    assert.ok(big.diffPreview.endsWith('\n… (diff truncated)'));

    // A changed region too large to align is reported as a whole block, but every line is still counted
    const [huge] = diffTypFiles(new Map([['huge.typ', context(4000)]]), new Map([['huge.typ', context(4000).replace(/line/g, 'row')]]));
    assert.deepEqual([huge.addedLines, huge.removedLines], [4000, 4000]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Adaptive polling ----

test('turn tracking polls every 400ms for the first 15s of a turn and every 1000ms after that', async (t) => {
  await new Promise((r) => setTimeout(r, 20)); // let trackers from earlier tests unwind on real timers
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-orca-poll-'));
  try {
    const store = new Store(dir);
    const cli = fakeCli({
      'agent installed': () => ({ ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: true }] } }),
      'worktree ps': () => ({ ok: true, result: { worktrees: [] } }),
      'agent launch': () => ({ ok: true, result: { orcaSessionId: 'orca-poll-1' } }),
      'agent read': () => ({ ok: true, result: { state: 'working', entries: [] } })
    });
    const mgr = new OrcaSessionManager({ store, cli }); // the default pollIntervalMs of 1200
    const flush = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    };
    const polls = () => callsFor(cli, 'read').length - 1; // minus the page read taken before the turn is tracked

    const { sessionId } = await mgr.createSession({ cwd: 'C:\\Papers\\Thesis' });
    await mgr.prompt({ sessionId, text: 'Take your time', requestId: 'r1' });
    await flush();
    assert.equal(polls(), 0);

    t.mock.timers.tick(399);
    await flush();
    assert.equal(polls(), 0); // early in a turn, the first poll waits the full 400ms
    t.mock.timers.tick(1);
    await flush();
    assert.equal(polls(), 1);

    t.mock.timers.tick(15_000);
    await flush();
    assert.equal(polls(), 2); // past 15s, the next poll is a full second away
    t.mock.timers.tick(999);
    await flush();
    assert.equal(polls(), 2);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(polls(), 3);
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
