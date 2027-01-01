import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing';
import { setImmediate } from 'node:timers/promises';
import * as panelModule from './panel';
import type { TypwriterStatus, WordDoctorResult } from './protocol';

let panel: TestPanel | undefined;
afterEach(() => panel?.unmount());

/** The Word doctor's per-item list: the KeyValue holding rows marked Ready or Missing. */
function doctorRows(panel: TestPanel): { label: string; value: string; tone?: string }[] | undefined {
  const found = panel.findAll({ type: 'KeyValue' }).find((el) => {
    const items: unknown = el.props.items;
    return Array.isArray(items) && items.some((i) => i?.value === 'Missing' || i?.value === 'Ready');
  });
  return found?.props.items as { label: string; value: string; tone?: string }[] | undefined;
}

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

const missingTinymist: TypwriterStatus = {
  ...sampleStatus,
  toolchain: {
    ...sampleStatus.toolchain,
    tinymist: { available: false, path: null, source: null, version: null }
  }
};

const orcaWorkspaces = [
  { id: 'ws-1', name: 'demo', path: '/papers/demo', kind: 'folder' },
  { id: 'ws-2', name: 'demo-review', path: '/papers/demo-review', kind: 'worktree' }
];
const activeAgent = { provider: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
const noActiveAgent = { provider: null, model: null, reasoningEffort: null };
const installedAgents = [
  { id: 'claude', name: 'Claude', default: true },
  { id: 'codex', name: 'Codex', default: false }
];

/** A workspace row: with `onPress` Orca draws a ListItem as a button named after its title. */
const workspaceRow = (name: string) => ({ role: 'button', label: name });
/** The sidebar agent switcher. */
const agentSwitcher = { type: 'Select' };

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

test('installs missing Tinymist directly from Workbench and clears the warning on success', async () => {
  const calls: unknown[] = [];
  let preparing = false;
  const host = mockHost({
    requests: {
      'typwriter.status': missingTinymist,
      'typwriter.installToolchain': async (input) => {
        calls.push(input);
        if (calls.length === 1) return { pending: 42 };
        // Let Orca draw the pending request before the mock returns the installed status.
        await setImmediate();
        preparing = Boolean(panel?.find({ type: 'Spinner', label: 'Preparing…' }));
        return { ok: true, version: '0.15.12', typstVersion: '0.15.1', status: sampleStatus };
      }
    }
  });
  panel = await mount(panelModule, { host });
  assert.equal(panel.valueOf({ type: 'Tabs' }), 'workbench');
  const warning = panel.find({ type: 'Callout', text: /live preview and compilation/i });
  assert.equal(warning?.props.tone, 'warning');
  assert.equal(warning?.props.title, 'Tinymist not found');
  const install = { role: 'button', text: 'Install Tinymist & Typst' };
  assert.equal(panel.find(install)?.disabled, false);
  await panel.press(install);
  assert.deepEqual(calls, [undefined, { waitFor: 42 }]);
  assert.equal(preparing, true);
  const success = panel.find({ type: 'Callout', text: /tinymist v0\.15\.12 · typst 0\.15\.1/ });
  assert.equal(success?.props.tone, 'success');
  assert.equal(success?.props.title, 'Installation complete');
  assert.equal(panel.valueOf({ type: 'Tabs' }), 'workbench');
  assert.equal(panel.find({ type: 'Callout', text: /live preview and compilation/i }), null);
  assert.equal(panel.find(install), null);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
  assert.deepEqual(panel.warnings, []);
});

test('live downloads follow the selected tab, report unknown sizes and cancel through the worker', async () => {
  let cancels = 0;
  const host = mockHost({
    requests: {
      'typwriter.status': missingTinymist,
      'typwriter.cancelInstallToolchain': () => {
        cancels++;
        return { ok: true };
      }
    }
  });
  panel = await mount(panelModule, { host });
  const mb = 1024 * 1024;
  const cancel = { role: 'button', text: 'Cancel' };
  await panel.post('typwriter.installProgress', {
    active: true, phase: 'download', tool: 'tinymist', received: Math.round(12.4 * mb), total: 38 * mb
  });
  for (const tab of ['workbench', 'toolchain']) {
    await panel.select({ type: 'Tabs' }, tab);
    const bar = panel.find({ type: 'Progress', label: 'Downloading Tinymist…' });
    assert.equal(bar?.props.value, 33);
    assert.ok(panel.find({ type: 'Text', text: '12.4 / 38.0 MB · 33%' }));
    assert.equal(panel.find(cancel)?.disabled, false);
    assert.equal(panel.find({ role: 'button', text: 'Install Tinymist & Typst' }), null);
  }

  for (const [phase, tool, label] of [
    ['verify', 'tinymist', 'Verifying SHA-256…'],
    ['extract', 'tinymist', 'Extracting Tinymist…'],
    ['prepare', 'typst', 'Preparing Typst…']
  ] as const) {
    await panel.post('typwriter.installProgress', { active: true, phase, tool });
    assert.ok(panel.find({ type: 'Spinner', label }));
    assert.equal(panel.find({ type: 'Progress' }), null);
  }
  await panel.post('typwriter.installProgress', {
    active: true, phase: 'download', tool: 'typst', received: 5 * mb, total: 0
  });
  const unknown = panel.find({ type: 'Progress', label: 'Downloading Typst…' });
  assert.ok(unknown);
  assert.equal(unknown.props.value, undefined);
  assert.ok(panel.find({ type: 'Text', text: '5.0 MB' }));
  await panel.press(cancel);
  assert.equal(cancels, 1);
  assert.equal(panel.find({ role: 'button', text: 'Cancelling…' })?.disabled, true);
  await panel.post('typwriter.installProgress', { active: false, phase: 'finished', ok: false, reason: 'cancelled' });
  assert.equal(panel.find({ type: 'Callout', text: 'Installation cancelled' })?.props.tone, 'neutral');
  assert.equal(panel.find({ type: 'Progress' }), null);
  assert.equal(panel.find({ role: 'button', text: 'Install Tinymist & Typst' })?.disabled, false);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
  assert.deepEqual(panel.warnings, []);
});

test('Toolchain reports exact installation errors, falls back to the reason and treats cancellation as neutral', async () => {
  const error = 'SHA-256 verification failed for tinymist.tar.gz';
  const outcomes = [
    { reason: 'checksum', error },
    { reason: 'offline' },
    { reason: 'cancelled', error: 'aborted' }
  ];
  const host = mockHost({
    requests: {
      'typwriter.status': missingTinymist,
      'typwriter.installToolchain': () => ({ ok: false, ...outcomes.shift(), status: missingTinymist })
    }
  });
  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  for (const [text, tone] of [[error, 'danger'], ['offline', 'danger'], ['Installation cancelled', 'neutral']]) {
    await panel.press({ role: 'button', text: 'Install Tinymist & Typst' });
    assert.equal(panel.find({ type: 'Callout' })?.props.tone, tone);
    assert.ok(panel.find({ type: 'Text', text }));
    assert.equal(panel.find({ role: 'button', text: 'Cancel' }), null);
  }
  assert.deepEqual(panel.errors, []);
});

test('Typst verification, extraction and results are localized for a browser-initiated install', async () => {
  const host = mockHost({ requests: { 'typwriter.status': missingTinymist } });
  panel = await mount(panelModule, { host, locale: 'zh-CN' });
  await panel.post('typwriter.installProgress', { active: true, phase: 'verify', tool: 'typst' });
  assert.ok(panel.find({ type: 'Spinner', label: '正在校验 Typst…' }));
  assert.ok(panel.find({ role: 'button', text: '取消' }));
  await panel.post('typwriter.installProgress', { active: true, phase: 'extract', tool: 'typst' });
  assert.ok(panel.find({ type: 'Spinner', label: '正在解压 Typst…' }));
  await panel.post('typwriter.installProgress', {
    active: false, phase: 'finished', ok: true, version: 'v0.15.12', typstVersion: '0.15.1'
  });
  await panel.post('typwriter.state', sampleStatus);
  assert.equal(panel.find({ type: 'Callout', text: /tinymist v0\.15\.12 · typst 0\.15\.1/ })?.props.title, '安装完成');
  assert.equal(panel.find({ type: 'Spinner' }), null);
  assert.deepEqual(panel.errors, []);
});

test('the Chinese Workbench warning links directly to Toolchain without installing', async () => {
  const host = mockHost({ requests: { 'typwriter.status': missingTinymist } });
  panel = await mount(panelModule, { host, locale: 'zh-CN' });
  const warning = panel.find({ type: 'Callout', text: /实时预览和编译/ });
  assert.equal(warning?.props.tone, 'warning');
  assert.equal(warning?.props.title, '未找到 Tinymist');
  assert.ok(panel.find({ role: 'button', text: '下载并安装 Tinymist 与 Typst' }));
  await panel.press({ role: 'button', text: '工具链' });
  assert.equal(panel.valueOf({ type: 'Tabs' }), 'toolchain');
  assert.ok(panel.find({ type: 'KeyValue', text: /Tinymist 未安装/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('available tools show their own localized sources beside the versions without a Workbench warning', async () => {
  for (const [locale, managed, user, path] of [
    ['en-US', 'Managed by plugin', 'Custom directory', 'System PATH'],
    ['zh-CN', '插件托管', '自定义目录', '系统 PATH']
  ]) {
    const host = mockHost({ requests: { 'typwriter.status': sampleStatus } });
    panel = await mount(panelModule, { host, locale });
    assert.equal(panel.find({ type: 'Callout' }), null);
    await panel.select({ type: 'Tabs' }, 'toolchain');
    const { tinymist, typst } = sampleStatus.toolchain;
    for (const [source, label, cliSource, cliLabel] of [
      ['managed', managed, 'user', user],
      ['user', user, 'path', path],
      ['path', path, 'managed', managed]
    ]) {
      await panel.post('typwriter.state', {
        ...sampleStatus,
        toolchain: {
          ...sampleStatus.toolchain,
          tinymist: { ...tinymist, source },
          typst: { ...typst, source: cliSource }
        }
      });
      const card = panel.find({ type: 'KeyValue', text: /Tinymist/ });
      assert.ok(card?.text.includes(`${tinymist.version} · ${label}`));
      assert.ok(card?.text.includes(`${typst.version} · ${cliLabel}`));
    }
    assert.deepEqual(panel.errors, []);
    assert.deepEqual(panel.refusals, []);
    await panel.unmount();
    panel = undefined;
  }
});

test('Toolchain offers selectable MCP paths and copyable JSON in all five locales', async () => {
  const mcpConfig: TypwriterStatus['mcpConfig'] = {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\Orca plugins\\Typwriter\\src\\mcp\\server.mjs']
  };
  for (const [locale, title, copyLabel] of [
    ['en-US', 'MCP setup (optional)', 'Select all and copy JSON'],
    ['zh-CN', 'MCP 手动配置（可选）', '全选并复制 JSON'],
    ['zh-TW', 'MCP 手動設定（選用）', '全選並複製 JSON'],
    ['de', 'MCP einrichten (optional)', 'JSON markieren und kopieren'],
    ['pt-BR', 'Configurar MCP (opcional)', 'Selecionar e copiar o JSON']
  ]) {
    const host = mockHost({ requests: { 'typwriter.status': { ...sampleStatus, mcpConfig } } });
    panel = await mount(panelModule, { host, locale });
    await panel.select({ type: 'Tabs' }, 'toolchain');
    const setup = panel.find({ type: 'Collapsible' });
    assert.ok(setup);
    assert.equal(setup.props.title, title);
    assert.equal(panel.find({ type: 'Textarea' }), null);
    await panel.toggle(setup);
    assert.ok(panel.find({ type: 'Text', text: /Orca.*MCP|MCP.*Orca/ }));
    const fields = panel.findAll({ type: 'Input' });
    assert.deepEqual(fields.map((field) => field.props.value), [mcpConfig.command, ...mcpConfig.args]);
    const snippet = panel.find({ type: 'Textarea', label: copyLabel });
    assert.ok(snippet);
    assert.deepEqual(JSON.parse(String(snippet.props.value)), { mcpServers: { typwriter: mcpConfig } });
    assert.ok([...fields, snippet].every((field) => !field.disabled && !field.props.onChange));
    assert.deepEqual(panel.errors, []);
    assert.deepEqual(panel.refusals, []);
    assert.deepEqual(panel.warnings, []);
    await panel.unmount();
    panel = undefined;
  }
});

test('Toolchain hides MCP setup for older workers and explains a missing Node installation', async () => {
  const host = mockHost({ requests: { 'typwriter.status': sampleStatus } });
  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  assert.equal(panel.find({ type: 'Collapsible' }), null);
  await panel.post('typwriter.state', { ...sampleStatus, mcpConfig: null });
  await panel.toggle({ type: 'Collapsible' });
  assert.ok(panel.find({ type: 'Text', text: /Node\.js.*PATH/ }));
  assert.equal(panel.find({ type: 'Textarea' }), null);
  assert.deepEqual(panel.errors, []);
});

test('Toolchain handles unknown or omitted sources and only suggests a fallback when Tinymist is available', async () => {
  const { tinymist, typst } = sampleStatus.toolchain;
  const host = mockHost({
    requests: {
      'typwriter.status': {
        ...sampleStatus,
        toolchain: { ...sampleStatus.toolchain, tinymist: { ...tinymist, source: 'unknown' } }
      }
    }
  });
  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  const card = { type: 'KeyValue', text: /Tinymist/ };
  assert.equal(panel.find(card)?.text, `Tinymist ${tinymist.version} Typst CLI ${typst.version}`);

  const missing = { available: false, path: null, version: null };
  await panel.post('typwriter.state', { ...sampleStatus, toolchain: { ...sampleStatus.toolchain, typst: missing } });
  assert.ok(panel.find({ type: 'KeyValue', text: /falls back to tinymist/ }));
  await panel.post('typwriter.state', { ...missingTinymist, toolchain: { ...missingTinymist.toolchain, typst: missing } });
  assert.equal(panel.find(card)?.text, 'Tinymist Missing Typst CLI Missing');
  assert.deepEqual(panel.errors, []);
});

/** The status after "Close Typwriter": the server is down, and nothing points at it any more. */
const idleStatus: TypwriterStatus = { ...sampleStatus, running: false, port: 0, workbenchUrl: null };
/** Shown only while the workbench runs. */
const closeButton = { role: 'button', text: /^Close Typwriter$/ };

test('closes Typwriter from the sidebar: the workbench goes idle and the button goes with it', async () => {
  const closeInputs: unknown[] = [];
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.closeWorkbench': (input) => {
        closeInputs.push(input);
        return { ok: true, closedTabs: 1, status: idleStatus };
      }
    }
  });

  panel = await mount(panelModule, { host });
  // Only a running workbench offers to be closed.
  assert.ok(panel.find(closeButton));
  assert.equal(panel.find(closeButton)?.disabled, false);
  assert.deepEqual(closeInputs, []);

  await panel.press(closeButton);

  assert.deepEqual(closeInputs, [undefined]);
  assert.ok(panel.find({ text: 'Closed Typwriter workbench and stopped the background server.' }));
  // The status on screen is the idle one closeWorkbench answered with.
  assert.ok(panel.find({ type: 'KeyValue', text: /Workbench URL Idle \(starts on open\)/ }));
  assert.ok(panel.find({ text: 'Ready' }));
  assert.equal(panel.find({ text: 'Live' }), null);
  assert.equal(panel.find(closeButton), null);
  assert.equal(panel.find({ role: 'button', text: /^Browser$/ }), null);
  // Starting it again is one press away.
  assert.equal(panel.find({ role: 'button', text: /Open Workbench/ })?.disabled, false);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
  assert.deepEqual(host.refusals, []);
  assert.deepEqual(panel.warnings, []);
});

test('reports a failed close as a notice and leaves the running workbench as it was', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.closeWorkbench': () => {
        throw new Error('loopback server did not stop');
      }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.press(closeButton);
  assert.ok(panel.find({ text: /loopback server did not stop/ }));
  // The workbench on screen is untouched, and it can be closed again.
  assert.ok(panel.find({ type: 'KeyValue', text: /Workbench URL http:\/\/127\.0\.0\.1:49210/ }));
  assert.equal(panel.find(closeButton)?.disabled, false);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('warns, and still shows the workbench as closed, when the server stopped but Orca would not close its tab', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.closeWorkbench': { ok: true, closedTabs: 0, error: 'Orca CLI 超时（15s）', status: idleStatus }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.press(closeButton);
  assert.equal(panel.find({ type: 'Callout' })?.props.tone, 'warning');
  assert.ok(panel.find({ text: /Closed Typwriter workbench and stopped the background server\. \(Orca CLI 超时（15s）\)/ }));
  assert.equal(panel.find(closeButton), null);
  assert.ok(panel.find({ type: 'KeyValue', text: /Workbench URL Idle \(starts on open\)/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test("names the Close button and its notice in the panel's language", async () => {
  const closed = { ok: true, closedTabs: 1, status: idleStatus };
  for (const [locale, button, notice] of [
    ['zh-CN', '关闭 Typwriter', '已关闭 Typwriter 工作台并停止后台服务。'],
    ['zh-TW', '關閉 Typwriter', '已關閉 Typwriter 工作台並停止背景服務。'],
    ['de-DE', 'Typwriter schließen', 'Typwriter-Arbeitsbereich und Hintergrunddienst wurden beendet.'],
    ['pt-BR', 'Fechar Typwriter', 'Bancada Typwriter e serviço em segundo plano encerrados.'],
    ['en-US', 'Close Typwriter', 'Closed Typwriter workbench and stopped the background server.']
  ]) {
    const host = mockHost({ requests: { 'typwriter.status': sampleStatus, 'typwriter.closeWorkbench': closed } });
    panel = await mount(panelModule, { host, locale });
    assert.ok(panel.find({ role: 'button', text: button }), `${locale}: the button is named`);

    await panel.press({ role: 'button', text: button });

    assert.ok(panel.find({ text: notice }), `${locale}: the notice is shown`);
    assert.equal(panel.find({ role: 'button', text: button }), null, `${locale}: the button is gone once closed`);
    assert.deepEqual(panel.errors, []);
    assert.deepEqual(panel.refusals, []);
    await panel.unmount();
    panel = undefined;
  }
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

test('binds an Orca workspace in one click and shows the refreshed status', async () => {
  const bound: TypwriterStatus = {
    ...sampleStatus,
    activeRoot: '/papers/demo-review',
    mainFile: 'paper.typ',
    orcaWorkspaces,
    activeAgent
  };
  const bindInputs: unknown[] = [];
  const host = mockHost({
    requests: {
      'typwriter.status': { ...sampleStatus, orcaWorkspaces, activeAgent },
      'typwriter.bindFolder': (input) => {
        bindInputs.push(input);
        return bound;
      }
    }
  });

  panel = await mount(panelModule, { host });
  // Both new surfaces are drawn before anything is pressed.
  assert.ok(panel.find({ type: 'KeyValue', text: /Active Agent claude · claude-opus-5-5 · high/ }));
  assert.ok(panel.find({ ...workspaceRow('demo-review'), text: /\/papers\/demo-review/ }));
  assert.deepEqual(bindInputs, []);

  await panel.press(workspaceRow('demo-review'));

  assert.deepEqual(bindInputs, [{ path: '/papers/demo-review' }]);
  assert.ok(panel.find({ text: /Bound workspace: \/papers\/demo-review/ }));
  // The status on screen is the one bindFolder answered with.
  assert.ok(panel.find({ type: 'KeyValue', text: /Paper Root \/papers\/demo-review/ }));
  assert.ok(panel.find({ type: 'KeyValue', text: /Entry File paper\.typ/ }));
  assert.equal(panel.find(workspaceRow('demo'))?.props.current, false);
  assert.equal(panel.find(workspaceRow('demo-review'))?.props.current, true);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
  assert.deepEqual(host.refusals, []);
});

test('marks only the bound workspace current, whatever way each side spells its path', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': {
        ...sampleStatus,
        activeRoot: 'D:\\Papers\\Demo\\',
        orcaWorkspaces: [
          { id: 'ws-1', name: 'demo', path: 'd:/papers/demo', kind: 'worktree' },
          { id: 'ws-2', name: 'demo-review', path: 'D:\\papers\\demo-review', kind: 'worktree' }
        ],
        activeAgent: { provider: 'codex', model: null, reasoningEffort: null }
      }
    }
  });

  panel = await mount(panelModule, { host });
  assert.equal(panel.find(workspaceRow('demo'))?.props.current, true);
  assert.equal(panel.find(workspaceRow('demo-review'))?.props.current, false);
  // A provider without a model still names the agent.
  assert.ok(panel.find({ type: 'KeyValue', text: /Entry File main\.typ Active Agent codex$/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('hides the Orca Workspaces card, agent switcher and Active Agent row when the host reports none', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': { ...sampleStatus, orcaWorkspaces: [], activeAgent: noActiveAgent }
    }
  });

  panel = await mount(panelModule, { host });
  assert.equal(panel.find({ text: /Orca Workspaces/ }), null);
  assert.equal(panel.find({ type: 'KeyValue', text: /Active Agent/ }), null);
  assert.equal(panel.find(agentSwitcher), null);
  assert.ok(panel.find({ type: 'KeyValue', text: /Entry File main\.typ$/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('switches the Orca agent from the sidebar and shows the newly active one', async () => {
  const switched: TypwriterStatus = {
    ...sampleStatus,
    orcaWorkspaces,
    installedAgents,
    activeAgent: { provider: 'codex', model: null, reasoningEffort: null }
  };
  const selectInputs: unknown[] = [];
  const host = mockHost({
    requests: {
      'typwriter.status': { ...sampleStatus, orcaWorkspaces, installedAgents, activeAgent },
      'typwriter.selectAgent': (input) => {
        selectInputs.push(input);
        return switched;
      }
    }
  });

  panel = await mount(panelModule, { host });
  // Every installed agent is an option; Orca's default is marked, and the active agent is the one chosen.
  assert.equal(panel.find(agentSwitcher)?.label, 'Orca Agent');
  assert.deepEqual(panel.find(agentSwitcher)?.props.options, [
    { value: 'claude', label: 'Claude (Default)' },
    { value: 'codex', label: 'Codex' }
  ]);
  assert.equal(panel.valueOf(agentSwitcher), 'claude');
  assert.deepEqual(selectInputs, []);

  await panel.select(agentSwitcher, 'codex');

  assert.deepEqual(selectInputs, [{ provider: 'codex' }]);
  // The status on screen is the one selectAgent answered with.
  assert.ok(panel.find({ type: 'KeyValue', text: /Active Agent codex$/ }));
  assert.equal(panel.valueOf(agentSwitcher), 'codex');
  assert.ok(panel.find({ text: /Switched Orca Agent: codex/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
  assert.deepEqual(host.refusals, []);
});

test('reports a failed agent switch as a notice and keeps the switcher usable', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': { ...sampleStatus, installedAgents, activeAgent },
      'typwriter.selectAgent': () => {
        throw new Error('agent not installed: codex');
      }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.select(agentSwitcher, 'codex');
  assert.ok(panel.find({ text: /agent not installed: codex/ }));
  // The agent on screen before the failure is untouched, and the switcher is usable again.
  assert.ok(panel.find({ type: 'KeyValue', text: /Active Agent claude · claude-opus-5-5 · high/ }));
  assert.equal(panel.find(agentSwitcher)?.disabled, false);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('reports a failed bind as a notice and keeps the panel usable', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': { ...sampleStatus, orcaWorkspaces, activeAgent },
      'typwriter.bindFolder': () => {
        throw new Error('Directory does not exist: /papers/demo-review');
      }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.press(workspaceRow('demo-review'));
  assert.ok(panel.find({ text: /Directory does not exist: \/papers\/demo-review/ }));
  // The binding on screen before the failure is untouched, and the rows are pressable again.
  assert.equal(panel.find(workspaceRow('demo'))?.props.current, true);
  assert.equal(panel.find(workspaceRow('demo-review'))?.disabled, false);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('adapts UI language to Orca locale (zh-CN) and exposes global skill removal', async () => {
  let removed = false;
  const host = mockHost({
    requests: {
      'typwriter.status': { ...sampleStatus, wordSkillInstalled: true },
      'typwriter.removeWordSkill': () => {
        removed = true;
        return {
          ok: true,
          action: 'remove',
          removed: true,
          message: '已移除 ~/.agents/skills/l2word-typst',
          status: { ...sampleStatus, wordSkillInstalled: false }
        };
      }
    }
  });

  panel = await mount(panelModule, { host, locale: 'zh-CN' });
  assert.ok(panel.find({ text: /论文工作台/ }));
  assert.ok(panel.find({ role: 'button', text: /打开工作台/ }));
  await panel.select({ type: 'Tabs' }, 'toolchain');
  await panel.press({ role: 'button', text: /卸载全局技能/ });
  assert.equal(removed, true);
  assert.ok(panel.find({ text: /已卸载全局技能/ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('shows the Word doctor result per item and names what is missing', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      // doctor.py --json exits 0 with pieces missing, so neither the exit code nor a `blocked` flag
      // beside the report says anything: the verdict has to come from the report itself
      'typwriter.wordDoctor': {
        ok: true,
        report: {
          mathType: { dir: null, prog_id: null, addin_dotm: null },
          word: { registered: true, version: 'Word.Application.16', addin: false },
          deps: { pywin32: true, lxml: true, 'python-docx': true, PyMuPDF: false },
          interpreters: [],
          tools: { pandoc: null }
        }
      }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  await panel.press({ role: 'button', text: /Run Doctor/ });

  // Every item gets its own row; the optional PyMuPDF is not one of them.
  const rows = doctorRows(panel);
  assert.deepEqual(
    rows?.map((r) => `${r.label} ${r.value}`),
    [
      'MathType install Missing',
      'Equation.DSMT4 registration Missing',
      'MathType add-in template Missing',
      'Desktop Word Ready',
      'Word STARTUP add-in Missing',
      'Python lxml Ready',
      'python-docx Ready',
      'pywin32 Ready',
      'pandoc Missing'
    ]
  );
  assert.deepEqual(
    rows?.filter((r) => r.tone === 'danger').map((r) => r.label),
    ['MathType install', 'Equation.DSMT4 registration', 'MathType add-in template', 'Word STARTUP add-in', 'pandoc']
  );
  // The verdict lists the missing items instead of a generic warning.
  assert.ok(
    panel.find({
      text: /Missing: MathType install, Equation\.DSMT4 registration, MathType add-in template, Word STARTUP add-in, pandoc/
    })
  );
  assert.equal(panel.find({ text: /Word \+ MathType ready/ }), null);
  assert.equal(panel.find({ text: /Some dependencies are missing/ }), null);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('the Word card explains the Windows requirement and keeps local checks on unsupported hosts', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.wordDoctor': {
        ok: true,
        platformSupported: false,
        report: { tools: { pandoc: '/bin/pandoc' }, deps: { lxml: true, 'python-docx': false } }
      }
    }
  });
  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  await panel.press({ role: 'button', text: /Run Doctor/ });
  assert.ok(panel.find({ text: /Native MathType OLE requires Windows, desktop Word, MathType 7 and pywin32/ }));
  assert.ok(panel.find({ text: /checks local pandoc and Python/ }));
  assert.deepEqual(doctorRows(panel)?.map((r) => [r.label, r.value]), [
    ['Python lxml', 'Ready'],
    ['python-docx', 'Missing'],
    ['pandoc', 'Ready']
  ]);
  assert.equal(panel.find({ text: /Word \+ MathType ready|Missing: MathType install/ }), null);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('the localized platform note survives a failed doctor with only a platform name', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.wordDoctor': {
        ok: false,
        platform: 'darwin',
        error: 'Python ENOENT',
        localTools: { python: false, pandoc: true }
      }
    }
  });
  panel = await mount(panelModule, { host, locale: 'zh-CN' });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  await panel.press({ role: 'button', text: /环境体检/ });
  assert.ok(panel.find({ text: /原生 MathType OLE 需要 Windows、桌面版 Word、MathType 7/ }));
  assert.ok(panel.find({ text: /Python ENOENT/ }));
  const rows = panel.findAll({ type: 'KeyValue' }).flatMap((el) => Array.isArray(el.props.items) ? el.props.items : []);
  assert.ok(rows.some((row) => row.label === 'Python' && row.value === '缺失'));
  assert.ok(rows.some((row) => row.label === 'pandoc' && row.value === '已找到'));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('renders the checks the host evaluated, with a ready environment and an item the panel does not know', async () => {
  // `checks` / `blockers` are extras protocol.ts does not type, so they are declared beside the typed result.
  const evaluated: WordDoctorResult & { checks: unknown; blockers: unknown } = {
    ok: true,
    platform: 'win32',
    platformSupported: true,
    blocked: false,
    checks: [
      { id: 'mathType.dir', label: 'MathType', ok: true },
      { id: 'mathType.prog_id', label: 'Equation.DSMT4 ProgID', ok: true },
      { id: 'mathType.addin_dotm', label: 'MathType Commands add-in', ok: true },
      { id: 'word.registered', label: 'Microsoft Word', ok: true },
      { id: 'word.addin', label: 'Word STARTUP add-in', ok: true },
      { id: 'deps.lxml', label: 'Python lxml', ok: true },
      { id: 'deps.python-docx', label: 'python-docx', ok: true },
      // Missing here but satisfied by another interpreter: the host has already made that call.
      { id: 'deps.pywin32', label: 'pywin32', ok: true },
      { id: 'tools.pandoc', label: 'pandoc', ok: true },
      { id: 'vendor.future', label: 'Vendor plugin', ok: true }
    ],
    blockers: []
  };
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.wordDoctor': () => evaluated
    }
  });

  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  await panel.press({ role: 'button', text: /Run Doctor/ });

  const rows = doctorRows(panel);
  assert.equal(rows?.length, 10);
  assert.ok(rows?.every((r) => r.value === 'Ready' && r.tone === 'success'));
  // Known ids are named in the panel's language; an unknown one keeps the label the host sent.
  assert.ok(rows?.some((r) => r.label === 'Desktop Word'));
  assert.ok(rows?.some((r) => r.label === 'Vendor plugin'));
  assert.ok(panel.find({ text: /Word \+ MathType ready/ }));
  assert.equal(panel.find({ text: /Native MathType OLE requires Windows/ }), null);
  assert.ok(panel.find({ text: /All checks passed\./ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('reports a Word doctor that could not run as a failure, without any check rows', async () => {
  const host = mockHost({
    requests: {
      'typwriter.status': sampleStatus,
      'typwriter.wordDoctor': { ok: false, error: 'python 不可用（ENOENT）' }
    }
  });

  panel = await mount(panelModule, { host });
  await panel.select({ type: 'Tabs' }, 'toolchain');
  await panel.press({ role: 'button', text: /Run Doctor/ });

  assert.equal(doctorRows(panel), undefined);
  assert.ok(panel.find({ text: /python 不可用（ENOENT）/ }));
  assert.equal(panel.find({ text: /All checks passed\./ }), null);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
});

test('shows Orca worktree branch and opens Orca Diff on button press', async () => {
  let diffCalls = 0;
  const host = mockHost({
    requests: {
      'typwriter.status': {
        ...sampleStatus,
        orcaWorkspaceBranch: 'feat/paper-draft',
        orcaWorkspaces: [
          { id: 'ws-1', name: 'demo', path: '/papers/demo', kind: 'worktree', branch: 'feat/paper-draft' }
        ]
      },
      'typwriter.openOrcaDiff': () => {
        diffCalls += 1;
        return { ok: true };
      }
    }
  });

  panel = await mount(panelModule, { host });
  assert.ok(panel.find({ type: 'KeyValue', text: /Branch feat\/paper-draft/ }));
  assert.ok(panel.find({ ...workspaceRow('demo'), text: /\/papers\/demo · feat\/paper-draft/ }));

  await panel.press({ role: 'button', text: /Orca Diff/ });
  assert.equal(diffCalls, 1);
  assert.ok(panel.find({ text: /Opened changed files diff in Orca\./ }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.refusals, []);
  assert.deepEqual(host.refusals, []);
});
