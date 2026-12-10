import { assert, mockHost, mountWorker, test } from 'orca/testing';
import * as main from './worker';

test('starts loopback server, reports status, and shuts down cleanly', async () => {
  const host = mockHost({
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

  const worker = await mountWorker(main, { host });
  try {
    const status = (await worker.request('typwriter.status')) as {
      running: boolean;
      port: number;
      workbenchUrl: string | null;
      toolchain: { l2wordBundled: boolean };
    };
    assert.equal(status.running, true);
    assert.ok(status.port > 0);
    assert.ok(status.workbenchUrl?.startsWith('http://127.0.0.1:'));
    assert.equal(status.toolchain.l2wordBundled, true);

    // Verify the loopback server actually serves /health
    const res = await fetch(`http://127.0.0.1:${status.port}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; port: number };
    assert.equal(body.ok, true);
    assert.equal(body.port, status.port);
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
  }
});
