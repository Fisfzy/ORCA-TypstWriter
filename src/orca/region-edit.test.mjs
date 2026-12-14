import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Store } from '../host/state.js';
import { RegionEditManager } from './region-edit.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until `fn()` is truthy (polling), or fail after `ms`. */
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

/** An `orca` CLI double: records calls, answers by `"<group> <verb>"`. */
function fakeCli(handlers) {
  const calls = [];
  return {
    calls,
    of: (group, verb) => calls.filter((c) => c[0] === group && c[1] === verb),
    async runOrcaJson(args) {
      calls.push(args);
      const h = handlers[`${args[0]} ${args[1] || ''}`.trim()];
      return h ? h(args) : { ok: false, error: `unexpected ${args.join(' ')}` };
    }
  };
}

const sessions = (selection, selector = 'id:repo::C:/Papers/Thesis') => ({
  async getCurrentSelection() {
    return selection;
  },
  async findWorkspaceSelector() {
    return { selector, isSubfolder: false };
  }
});

async function paperDir() {
  const dir = await mkdtemp(join(tmpdir(), 'typwriter-region-'));
  await writeFile(join(dir, 'main.typ'), '= Intro\nThe quick alpha fox.\nLine three stays.\n', 'utf8');
  return dir;
}

const EDIT = '[AG-EDIT] file:///C:/Papers/Thesis/main.typ#L2:2\n[意图] alpha -> beta';

test('a selection edit runs in its own terminal agent with the configured model, then closes for good when kept', async () => {
  const dir = await paperDir();
  const storeDir = await mkdtemp(join(tmpdir(), 'typwriter-region-store-'));
  try {
    const store = new Store(storeDir);
    await store.setSettings({
      regionEditModel: { mode: 'custom', provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'medium' },
      agentPersona: 'Keep an academic tone.'
    });
    let state = 'working';
    const cli = fakeCli({
      'agent launch': () => ({
        ok: true,
        result: { outcome: { kind: 'terminal', handle: 'term_1', paneKey: 'pane-1:a' }, worktreeId: 'repo::C:/Papers/Thesis' }
      }),
      'agent list': () => ({
        ok: true,
        result: {
          agents: [
            { orcaSessionId: 'other', paneKey: 'pane-9:z', state: 'done', lastAssistantMessage: 'not mine' },
            { orcaSessionId: 'orca-term-1', kind: 'terminal', paneKey: 'pane-1:a', state, lastAssistantMessage: state === 'done' ? 'SPIKE-DONE' : null }
          ]
        }
      }),
      'terminal close': () => ({ ok: true, result: { close: { handle: 'term_1', closeMode: 'tab' } } })
    });
    const mgr = new RegionEditManager({ store, sessions: sessions({ provider: 'claude', model: null, reasoningEffort: null }), cli, pollMs: 5 });

    const started = await mgr.start({ cwd: dir, text: EDIT });
    assert.equal(started.state, 'working');
    assert.equal(started.agent, 'antigravity');
    const launch = cli.of('agent', 'launch')[0];
    const flag = (f) => launch[launch.indexOf(f) + 1];
    assert.equal(flag('--surface'), 'terminal');
    assert.equal(flag('--agent'), 'antigravity');
    assert.equal(flag('--model'), 'gemini-4-hydrogen');
    assert.equal(flag('--effort'), 'medium');
    assert.equal(flag('--worktree'), 'id:repo::C:/Papers/Thesis');
    const prompt = flag('--prompt');
    assert.match(prompt, /^\[Typwriter Assistant Preset\]/);
    assert.match(prompt, /\[AG-EDIT\] file:\/\/\/C:\/Papers\/Thesis\/main\.typ#L2:2/);
    assert.match(prompt, /\[Orca Edit Note\]/);
    // The open terminal is remembered, so a later run could close it
    const saved = JSON.parse(await readFile(join(storeDir, 'orca-region-edits.json'), 'utf8'));
    assert.deepEqual(saved.edits.map((e) => e.handle), ['term_1']);

    // The agent edits the file and reports done
    await writeFile(join(dir, 'main.typ'), '= Intro\nThe quick beta fox.\nLine three stays.\n', 'utf8');
    state = 'done';
    const done = await until(() => {
      const s = mgr.status({ editId: started.editId });
      return s.state === 'done' && s;
    });
    assert.equal(done.lastMessage, 'SPIKE-DONE');
    assert.deepEqual(done.files.map((f) => [f.path, f.status, f.added, f.removed]), [['main.typ', 'modified', 1, 1]]);

    // Keep: the change stays, the terminal is closed and forgotten
    const kept = await mgr.finish({ editId: started.editId, keep: true });
    assert.deepEqual(kept, { ok: true, kept: true, reverted: [], closed: true });
    assert.deepEqual(cli.of('terminal', 'close')[0], ['terminal', 'close', '--terminal', 'term_1', '--tab']);
    assert.match(await readFile(join(dir, 'main.typ'), 'utf8'), /beta/);
    assert.equal(mgr.status({ editId: started.editId }).ok, false);
    assert.deepEqual(JSON.parse(await readFile(join(storeDir, 'orca-region-edits.json'), 'utf8')).edits, []);
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(storeDir, { recursive: true, force: true });
  }
});

test('reverting restores the paper and closes the agent; a refused effort is retried without it', async () => {
  const dir = await paperDir();
  const storeDir = await mkdtemp(join(tmpdir(), 'typwriter-region-store-'));
  try {
    const store = new Store(storeDir);
    // What Orca reports for a terminal agent: an idle `done` without a session before the prompt is
    // submitted, then the session at work, then its real `done`.
    const states = [
      { paneKey: 'pane-2:b', state: 'done', lastAssistantMessage: null },
      { paneKey: 'pane-2:b', state: 'waiting', lastAssistantMessage: null },
      { paneKey: 'pane-2:b', orcaSessionId: 'orca-2', state: 'working', lastAssistantMessage: null },
      { paneKey: 'pane-2:b', orcaSessionId: 'orca-2', state: 'done', lastAssistantMessage: 'ok' }
    ];
    let polls = 0;
    let finished = false; // the agent stays at work until the test has written its edits
    const cli = fakeCli({
      'agent launch': (args) =>
        args.includes('--effort')
          ? { ok: false, error: 'Agent claude model haiku does not support effort low.' }
          : { ok: true, result: { outcome: { kind: 'terminal', handle: 'term_2', paneKey: 'pane-2:b' } } },
      'agent list': () => ({ ok: true, result: { agents: [states[Math.min(polls++, finished ? 3 : 2)]] } }),
      'terminal close': () => ({ ok: true, result: {} })
    });
    // "Follow" mode: the saved selection of the chat panel
    const mgr = new RegionEditManager({ store, sessions: sessions({ provider: 'claude', model: 'haiku', reasoningEffort: 'low' }), cli, pollMs: 5 });
    const started = await mgr.start({ cwd: dir, text: EDIT });
    assert.equal(cli.of('agent', 'launch').length, 2);
    assert.ok(!cli.of('agent', 'launch')[1].includes('--effort'));
    assert.equal(started.effortDropped, true);
    assert.equal(started.reasoningEffort, null);
    assert.equal(started.source, 'follow');

    // The idle `done` and `waiting` before the session are not the edit's outcome
    await until(() => polls >= 4);
    assert.equal(mgr.status({ editId: started.editId }).state, 'working');
    await writeFile(join(dir, 'main.typ'), 'rewritten by the agent\n', 'utf8');
    await writeFile(join(dir, 'extra.typ'), 'a file the agent created\n', 'utf8');
    finished = true;
    const done = await until(() => {
      const s = mgr.status({ editId: started.editId });
      return s.state === 'done' && s;
    });
    assert.equal(done.lastMessage, 'ok');
    assert.deepEqual(done.files.map((f) => [f.path, f.status]), [['extra.typ', 'created'], ['main.typ', 'modified']]);

    const reverted = await mgr.finish({ editId: started.editId, keep: false });
    assert.equal(reverted.ok, true);
    assert.deepEqual([...reverted.reverted].sort(), ['extra.typ', 'main.typ']);
    assert.equal(await readFile(join(dir, 'main.typ'), 'utf8'), '= Intro\nThe quick alpha fox.\nLine three stays.\n');
    await assert.rejects(readFile(join(dir, 'extra.typ'), 'utf8'));
    assert.equal(cli.of('terminal', 'close').length, 1);
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(storeDir, { recursive: true, force: true });
  }
});

test('an agent stuck on a terminal prompt asks for attention, and can be shown in Orca or cancelled', async () => {
  const dir = await paperDir();
  const storeDir = await mkdtemp(join(tmpdir(), 'typwriter-region-store-'));
  try {
    const store = new Store(storeDir);
    const cli = fakeCli({
      'agent launch': () => ({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term_3', paneKey: 'pane-3:c' } } }),
      'agent list': () => ({ ok: true, result: { agents: [] } }), // never reports to Orca
      'terminal read': () => ({
        ok: true,
        result: {
          terminal: {
            tail: ['  WARNING: Claude Code running in Bypass Permissions mode', '  ❯ No, exit', '    Yes, I accept', '  Enter to confirm · Esc to cancel']
          }
        }
      }),
      'terminal switch': () => ({ ok: true, result: {} }),
      'terminal close': () => ({ ok: true, result: {} })
    });
    const mgr = new RegionEditManager({
      store,
      sessions: sessions({ provider: 'claude', model: null, reasoningEffort: null }),
      cli,
      pollMs: 5,
      probeAfterMs: 0,
      probeEveryMs: 0
    });
    const started = await mgr.start({ cwd: dir, text: EDIT });
    assert.ok(!cli.of('agent', 'launch')[0].includes('--model'), 'no model chosen: the agent picks its own');
    const stuck = await until(() => {
      const s = mgr.status({ editId: started.editId });
      return s.state === 'attention' && s;
    });
    assert.equal(stuck.reason, 'terminal-prompt');
    assert.ok(stuck.screen.some((l) => /Bypass Permissions mode/.test(l)));

    assert.deepEqual(await mgr.open({ editId: started.editId }), { ok: true });
    assert.deepEqual(cli.of('terminal', 'switch')[0], ['terminal', 'switch', '--terminal', 'term_3']);

    // Cancelling an edit that never ran reverts nothing and still closes the agent
    const cancelled = await mgr.finish({ editId: started.editId, keep: false });
    assert.deepEqual(cancelled, { ok: true, kept: false, reverted: [], closed: true });
    await mgr.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(storeDir, { recursive: true, force: true });
  }
});

test('terminals a previous run left open are closed once, and closing the workbench closes open edits', async () => {
  const dir = await paperDir();
  const storeDir = await mkdtemp(join(tmpdir(), 'typwriter-region-store-'));
  try {
    const store = new Store(storeDir);
    await writeFile(
      join(storeDir, 'orca-region-edits.json'),
      JSON.stringify({ edits: [{ editId: 'region-old', handle: 'term_old', cwd: dir, startedAt: 1 }] }),
      'utf8'
    );
    const cli = fakeCli({
      'terminal close': () => ({ ok: true, result: {} }),
      'agent launch': () => ({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term_4', paneKey: 'pane-4:d' } } }),
      'agent list': () => ({ ok: true, result: { agents: [{ paneKey: 'pane-4:d', state: 'working' }] } })
    });
    const mgr = new RegionEditManager({ store, sessions: sessions({ provider: 'claude', model: null, reasoningEffort: null }), cli, pollMs: 5 });
    assert.equal(await mgr.cleanupLeftovers(), 1);
    assert.equal(await mgr.cleanupLeftovers(), 1); // once per run
    assert.deepEqual(cli.of('terminal', 'close').map((c) => c[3]), ['term_old']);
    assert.deepEqual(JSON.parse(await readFile(join(storeDir, 'orca-region-edits.json'), 'utf8')).edits, []);

    const started = await mgr.start({ cwd: dir, text: EDIT });
    await until(() => cli.of('agent', 'list').length > 0);
    await mgr.close();
    assert.deepEqual(cli.of('terminal', 'close').map((c) => c[3]), ['term_old', 'term_4']);
    assert.equal(mgr.status({ editId: started.editId }).ok, false);
    assert.deepEqual(JSON.parse(await readFile(join(storeDir, 'orca-region-edits.json'), 'utf8')).edits, []);

    // A missing paper folder or an empty prompt never launches anything
    await assert.rejects(mgr.start({ cwd: join(dir, 'missing'), text: EDIT }), /does not exist/);
    await assert.rejects(mgr.start({ cwd: dir, text: '   ' }), /Empty/);
    assert.equal(cli.of('agent', 'launch').length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(storeDir, { recursive: true, force: true });
  }
});
