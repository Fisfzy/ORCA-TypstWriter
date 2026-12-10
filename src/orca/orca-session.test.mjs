import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Store } from '../host/state.js';
import { OrcaSessionManager, entriesToWireEvents, normPath } from './orca-session.js';
import { listPlugins, listSkills, mcpList, mcpSet, permissionGet, permissionSet, wordDeploySkill, wordRemoveSkill, wordSkillDeployed } from './orca-env.js';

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

    // Listed sessions normalize path & merge existing Orca chats
    const listed = await mgr.listSessions();
    assert.ok(listed.items.some((i) => i.sessionId === created.sessionId && i.cwd === 'C:/Papers/Thesis'));
    assert.ok(listed.items.some((i) => i.sessionId === 'orca-real-9' && normPath(i.cwd) === normPath('C:/Papers/Thesis')));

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
