import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing';
import * as panelModule from './panel';

let panel: TestPanel | undefined;
afterEach(() => panel?.unmount());

const sampleStatus = {
  running: true,
  port: 49210,
  workbenchUrl: 'http://127.0.0.1:49210/typwriter/#/workspace',
  activeRoot: '/papers/demo',
  orcaWorkspacePath: '/papers/demo',
  orcaWorkspaceName: 'demo',
  mainFile: 'main.typ',
  typFiles: ['main.typ', 'ch1.typ'],
  compiling: false,
  lastCompile: null,
  toolchain: {
    tinymist: { available: true, path: '/bin/tinymist', source: 'managed', version: 'tinymist 0.15.12' },
    typst: { available: true, path: '/bin/typst', version: 'typst 0.15.1' },
    l2wordBundled: true
  }
};

test('renders workbench status and opens workbench on button press', async () => {
  let openCalls = 0;
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.openWorkbench': () => {
        openCalls += 1;
        return { ok: true, reused: false, url: sampleStatus.workbenchUrl, pageId: 'page_1' };
      }
    }
  });

  panel = await mount(panelModule, { host });
  assert.ok(panel.find({ text: /Typwriter/ }));
  assert.ok(panel.find({ text: /main\.typ/ }));

  await panel.press({ role: 'button', text: /Open Workbench/ });
  assert.equal(openCalls, 1);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('compiles paper and displays diagnostics on error', async () => {
  const failed = { ok: false, error: 'compile-failed', detail: 'error: missing brace at main.typ:4', ms: 120 };
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.compile': {
        compile: failed,
        status: { ...sampleStatus, lastCompile: failed }
      }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.press({ role: 'button', text: /Compile Paper/ });
  assert.ok(panel.find({ text: /missing brace/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});
