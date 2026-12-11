import assert from 'node:assert/strict';
import test from 'node:test';

import { closeOrcaTabs } from './open-tab.js';

const baseUrl = 'http://127.0.0.1:24780';
const workbench = `${baseUrl}/typwriter/#/workspace`;

/** One embedded-browser tab as `orca tab list --json` reports it. */
const tab = (browserPageId, url) => ({ browserPageId, profileId: 'default', index: 0, url, title: 'Typwriter', active: false });

/**
 * `orca` CLI double over the tabs Orca has open. Every call is recorded in `calls`; `refuse` answers
 * a call with a result of its own instead of the double's.
 */
function fakeCli(tabs, { refuse } = {}) {
  const calls = [];
  const open = [...tabs];
  return {
    calls,
    open,
    async runOrcaJson(args) {
      calls.push(args);
      const command = args.slice(0, 2).join(' ');
      const forced = refuse?.(args, command);
      if (forced !== undefined) return forced;
      if (command === 'tab list') return { ok: true, result: { tabs: [...open] } };
      if (command === 'tab close') {
        open.splice(
          open.findIndex((t) => t.browserPageId === args[3]),
          1
        );
        return { ok: true, result: {} };
      }
      return { ok: false, error: `unexpected command: ${args.join(' ')}` };
    }
  };
}

test('closeOrcaTabs closes every tab of this Typwriter server, and no other page', async () => {
  const cli = fakeCli([
    tab('page-main', `${baseUrl}/typwriter/?token=s3cret&root=D%3A%5Cpapers#/workspace`),
    tab('page-second', `${baseUrl}/typwriter/#/file/main.typ`),
    // Another Typwriter server (another port, or another name for 127.0.0.1), the preview page it
    // serves from its own port, and an unrelated site.
    tab('page-other-port', 'http://127.0.0.1:24781/typwriter/#/workspace'),
    tab('page-localhost', 'http://localhost:24780/typwriter/#/workspace'),
    tab('page-preview', 'http://127.0.0.1:35123/p/0123456789abcdef'),
    tab('page-site', 'https://typst.app/docs')
  ]);

  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli }), { ok: true, closedCount: 2 });
  assert.deepEqual(cli.calls, [
    ['tab', 'list'],
    ['tab', 'close', '--page', 'page-main'],
    ['tab', 'close', '--page', 'page-second']
  ]);
  assert.deepEqual(
    cli.open.map((t) => t.browserPageId),
    ['page-other-port', 'page-localhost', 'page-preview', 'page-site']
  );
});

test('closeOrcaTabs matches by the origin alone, and reads the tabs wherever the CLI put them', async () => {
  // What the worker hands over is the server address; a full workbench address serves just as well.
  const one = fakeCli([tab('page-main', workbench)]);
  assert.deepEqual(await closeOrcaTabs(`${workbench}?token=s3cret`, { cli: one }), { ok: true, closedCount: 1 });

  // `orca tab list` answers `result.tabs`; an older CLI wraps it in `data`, as openInOrcaTab allows for.
  const flat = {
    calls: [],
    async runOrcaJson(args) {
      this.calls.push(args);
      return args[1] === 'list' ? { ok: true, data: { tabs: [tab('page-flat', workbench)] } } : { ok: true, result: {} };
    }
  };
  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli: flat }), { ok: true, closedCount: 1 });
  assert.deepEqual(flat.calls, [
    ['tab', 'list'],
    ['tab', 'close', '--page', 'page-flat']
  ]);
});

test('closeOrcaTabs answers ok when there is nothing to close', async () => {
  // The server runs, but Orca has no tab showing it.
  const other = fakeCli([tab('page-site', 'https://typst.app/docs')]);
  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli: other }), { ok: true, closedCount: 0 });
  assert.deepEqual(other.calls, [['tab', 'list']]);

  // No server address (the workbench never started): there is no origin to match tabs by, so the
  // Orca CLI is not even asked.
  const idle = fakeCli([tab('page-main', workbench)]);
  for (const none of ['', null, undefined]) {
    assert.deepEqual(await closeOrcaTabs(none, { cli: idle }), { ok: true, closedCount: 0 });
  }
  assert.deepEqual(idle.calls, []);
});

test('closeOrcaTabs reports tabs it could not list or close, and goes on closing the rest', async () => {
  // Nothing can be closed when nothing can be listed.
  const unlisted = fakeCli([], { refuse: () => ({ ok: false, error: '未找到 Orca CLI（orca.exe）' }) });
  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli: unlisted }), {
    ok: false,
    closedCount: 0,
    error: '未找到 Orca CLI（orca.exe）'
  });
  assert.deepEqual(unlisted.calls, [['tab', 'list']]);

  // A tab Orca refuses to close does not keep the others open.
  const half = fakeCli([tab('page-1', workbench), tab('page-2', workbench), tab('page-3', workbench)], {
    refuse: (args, command) => (command === 'tab close' && args[3] === 'page-2' ? { ok: false, error: 'tab is pinned' } : undefined)
  });
  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli: half }), { ok: false, closedCount: 2, error: 'tab is pinned' });
  assert.deepEqual(
    half.open.map((t) => t.browserPageId),
    ['page-2']
  );

  // A tab without the page id `tab close --page` needs is reported, and nothing else is closed for it.
  const anonymous = fakeCli([{ url: workbench }]);
  const noPageId = await closeOrcaTabs(baseUrl, { cli: anonymous });
  assert.equal(noPageId.ok, false);
  assert.equal(noPageId.closedCount, 0);
  assert.match(noPageId.error, /no page id/);
  assert.deepEqual(anonymous.calls, [['tab', 'list']]);
});

test('closeOrcaTabs never throws, whatever the CLI does', async () => {
  const throwing = {
    async runOrcaJson(args) {
      throw new Error(`boom: ${args.join(' ')}`);
    }
  };
  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli: throwing }), { ok: false, closedCount: 0, error: 'boom: tab list' });

  // The tab closed before the CLI fell over is still counted.
  const flaky = {
    async runOrcaJson(args) {
      if (args[1] === 'list') return { ok: true, result: { tabs: [tab('page-1', workbench), tab('page-2', workbench)] } };
      if (args[3] === 'page-2') throw new Error('boom');
      return { ok: true, result: {} };
    }
  };
  assert.deepEqual(await closeOrcaTabs(baseUrl, { cli: flaky }), { ok: false, closedCount: 1, error: 'boom' });

  // No address to match by, and no CLI to ask.
  assert.equal((await closeOrcaTabs('not a url', { cli: throwing })).ok, false);
  assert.equal((await closeOrcaTabs(baseUrl, { cli: null })).ok, false);
});
