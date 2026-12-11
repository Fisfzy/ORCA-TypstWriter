import { assert, mockHost, mountWorker, test } from 'orca/testing';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as main from './worker';

/**
 * The worker builds its host on a data home, ~/.orca-typwriter by default: the one the plugin the
 * person is running uses. Every test in this file runs on a temp folder of its own instead, so none
 * of them reads or changes the real state.
 */
const stateDir = mkdtempSync(join(tmpdir(), 'typwriter-worker-state-'));
process.env.TYPWRITER_STATE_DIR = stateDir;
process.on('exit', () => {
  try {
    rmSync(stateDir, { recursive: true, force: true });
  } catch {
    /* a file still in use on Windows: a temp folder left behind is harmless */
  }
});

const mockOrca = () =>
  mockHost({
    capabilities: ['workspace:read', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'demo',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'folder',
            name: 'demo',
            path: process.cwd(),
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true }
    },
    settings: {
      autoSyncWorkspace: false,
      serverPort: 0,
      toolchainBinDir: ''
    }
  });

type Brief = { running: boolean; port: number; workbenchUrl: string | null };

/** Puts an environment variable back as it was (`undefined` means it was not set). */
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('starts loopback server, reports status, and shuts down cleanly', async () => {
  const worker = await mountWorker(main, { host: mockOrca() });
  try {
    const status = (await worker.request('typwriter.status')) as Brief & { toolchain: { l2wordBundled: boolean } };
    assert.equal(status.running, true);
    assert.ok(status.port > 0);
    assert.ok(status.workbenchUrl?.startsWith('http://127.0.0.1:'));
    assert.equal(status.toolchain.l2wordBundled, true);

    // Verify the loopback server actually serves /health (without leaking token/internals)
    const res = await fetch(`http://127.0.0.1:${status.port}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean };
    assert.equal(body.ok, true);
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
  }
});

test('closeWorkbench stops the loopback server, and Open Workbench starts it again on the same worker', async () => {
  // The person's real Typwriter tab is not closed from a test, and no real tab is opened or switched
  // either: the worker gets an Orca CLI that does not exist. Open Workbench then reports the tab it
  // could not open, next to the server it started regardless.
  const saved = {
    skipTabClose: process.env.TYPWRITER_SKIP_TAB_CLOSE,
    cliCommand: process.env.ORCA_CLI_COMMAND
  };
  process.env.TYPWRITER_SKIP_TAB_CLOSE = '1';
  process.env.ORCA_CLI_COMMAND = join(stateDir, 'no-orca', 'orca.exe');
  const host = mockOrca();
  const worker = await mountWorker(main, { host });
  try {
    const running = (await worker.request('typwriter.status')) as Brief;
    assert.equal(running.running, true);
    assert.ok(running.port > 0);
    // This worker runs on the temp folder, not on the real data home.
    assert.match(readFileSync(join(stateDir, 'host.log'), 'utf8'), /listening on http:\/\/127\.0\.0\.1:/);

    const closed = (await worker.request('typwriter.closeWorkbench')) as {
      ok: boolean;
      closedTabs: number;
      status: Brief;
      error?: string;
    };
    assert.equal(closed.ok, true);
    assert.equal(closed.closedTabs, 0);
    assert.equal(closed.error, undefined);
    assert.equal(closed.status.running, false);
    assert.equal(closed.status.port, 0);
    assert.equal(closed.status.workbenchUrl, null);
    // The port is really gone.
    await assert.rejects(() => fetch(`http://127.0.0.1:${running.port}/health`));
    // The panel hears the idle status, and the status bar is back to neutral.
    const posted = worker.posts.at(-1) as { event: string; payload: Brief };
    assert.equal(posted.event, 'typwriter.state');
    assert.equal(posted.payload.running, false);
    assert.equal(posted.payload.port, 0);
    const idleBar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string };
    assert.equal(idleBar.text, 'Typwriter');
    assert.equal(idleBar.tone, 'neutral');
    const idle = (await worker.request('typwriter.status')) as Brief;
    assert.equal(idle.running, false);
    assert.equal(idle.port, 0);

    // Open Workbench again: nothing was reloaded, it is the same worker and the same host.
    const reopened = (await worker.request('typwriter.openWorkbench')) as {
      ok: boolean;
      url: string | null;
      error?: string;
    };
    assert.equal(reopened.ok, false);
    assert.ok(reopened.error);
    const again = (await worker.request('typwriter.status')) as Brief;
    assert.equal(again.running, true);
    assert.ok(again.port > 0);
    assert.ok(again.workbenchUrl?.startsWith('http://127.0.0.1:'));
    assert.equal((await fetch(`http://127.0.0.1:${again.port}/health`)).status, 200);
    const liveBar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string };
    assert.equal(liveBar.text, 'Typwriter');
    assert.equal(liveBar.tone, 'accent');
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
    restoreEnv('TYPWRITER_SKIP_TAB_CLOSE', saved.skipTabClose);
    restoreEnv('ORCA_CLI_COMMAND', saved.cliCommand);
  }
});
