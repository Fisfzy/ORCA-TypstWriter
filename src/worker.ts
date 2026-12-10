// Orca trusted-worker entry point for Typwriter.
// Runs a loopback 127.0.0.1 HTTP host serving the full Typwriter SPA + tinymist LSP + L2Word,
// keeps alive via the statusBarItem, syncs with the focused Orca workspace, and drives
// Orca's embedded browser tab + sidebar Components panel.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import type { CompileResult, TypwriterStatus } from './protocol';
import { OrcaTypwriterHostServer, listTypFiles } from './orca/host-server.js';
import { openInOrcaTab } from './orca/open-tab.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..');
const DEFAULT_PORT = 24780;

/** Orca's worker IPC requires strict JSON (no `undefined` properties). */
function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

let activeHost: OrcaTypwriterHostServer | null = null;
let currentOrcaWorkspace: { id: string | null; name: string | null; path: string | null } = {
  id: null,
  name: null,
  path: null
};
let isCompiling = false;
let lastCompile: CompileResult | null = null;

async function readSetting<T>(orca: OrcaWorkerApi, key: string, fallback: T): Promise<T> {
  try {
    const v = await orca.settings.get(key);
    return (v === undefined || v === null ? fallback : v) as T;
  } catch {
    return fallback;
  }
}

async function resolveFocusedOrcaWorkspace(orca: OrcaWorkerApi): Promise<{
  id: string | null;
  name: string | null;
  path: string | null;
}> {
  try {
    const ctx = await orca.host.call('workspace.readContext');
    if (!ctx?.workspaceId) {
      currentOrcaWorkspace = { id: null, name: ctx?.displayName ?? null, path: null };
      return currentOrcaWorkspace;
    }
    const list = await orca.host.call('workspace.list');
    const hit = list?.workspaces?.find((w) => w.id === ctx.workspaceId);
    currentOrcaWorkspace = {
      id: ctx.workspaceId,
      name: hit?.name ?? ctx.displayName ?? null,
      path: hit?.path ?? null
    };
    return currentOrcaWorkspace;
  } catch {
    return currentOrcaWorkspace;
  }
}

async function updateStatusBar(
  orca: OrcaWorkerApi,
  opts: { text: string; tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; tooltip?: string }
): Promise<void> {
  if (!orca.host.has('statusBar.update')) return;
  try {
    await orca.host.call('statusBar.update', {
      id: 'typwriter',
      icon: 'file-text',
      text: opts.text,
      tone: opts.tone ?? 'neutral',
      tooltip: opts.tooltip ?? 'Open Typwriter Workbench',
      visible: true
    });
  } catch {
    /* statusBar not available in headless/mock hosts */
  }
}

async function buildStatus(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer): Promise<TypwriterStatus> {
  const endpoint = host.endpointInfo();
  const activeRoot = await host.store.getActiveRoot();
  const [typFiles, mainFile, toolchain] = await Promise.all([
    activeRoot ? listTypFiles(activeRoot, 50) : Promise.resolve([]),
    activeRoot ? host.detectMainTypFile(activeRoot) : Promise.resolve(null),
    host.probeToolchain()
  ]);

  return {
    running: endpoint.running,
    port: endpoint.port,
    workbenchUrl: endpoint.workbenchUrl,
    activeRoot,
    orcaWorkspacePath: currentOrcaWorkspace.path,
    orcaWorkspaceName: currentOrcaWorkspace.name,
    mainFile,
    typFiles,
    compiling: isCompiling,
    lastCompile,
    toolchain
  };
}

async function pushStatus(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer): Promise<TypwriterStatus> {
  const status = toJson(await buildStatus(orca, host));
  orca.panels.post('typwriter.state', status);
  return status;
}

async function applySettingsToHost(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer): Promise<void> {
  const customBinDir = await readSetting<string>(orca, 'toolchainBinDir', '');
  if (customBinDir && customBinDir.trim()) {
    host.applyCustomBinDirs([customBinDir.trim()]);
  }
}

async function ensureServerStarted(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer) {
  await applySettingsToHost(orca, host);
  const info = await host.start();
  // Allow short-lived test/check processes to exit cleanly even if deactivate is not awaited
  host.server?.unref?.();
  await updateStatusBar(orca, {
    text: 'Typwriter',
    tone: 'accent',
    tooltip: info.workbenchUrl ? `Typwriter ready at ${info.workbenchUrl}` : 'Open Typwriter Workbench'
  });
  return info;
}

async function openWorkbench(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer, rootOverride?: string) {
  const info = await ensureServerStarted(orca, host);
  let targetRoot = rootOverride || (await host.store.getActiveRoot());
  if (!targetRoot) {
    const ws = await resolveFocusedOrcaWorkspace(orca);
    if (ws.path) {
      targetRoot = ws.path;
      await host.setActiveRoot(ws.path);
    }
  } else if (rootOverride) {
    await host.setActiveRoot(rootOverride);
  }

  const base = info.workbenchUrl;
  const openUrl =
    base && targetRoot
      ? `${info.baseUrl}/typwriter/?root=${encodeURIComponent(targetRoot)}#/workspace`
      : base;

  if (!openUrl) {
    return toJson({ ok: false, reused: false, url: null, pageId: null, error: 'Typwriter loopback server did not start' });
  }

  const tabResult = await openInOrcaTab(openUrl, { forceNavigate: Boolean(rootOverride) });
  await pushStatus(orca, host);
  return toJson({
    ok: Boolean(tabResult.ok),
    reused: Boolean(tabResult.reused),
    url: openUrl,
    pageId: tabResult.pageId ?? null,
    ...(tabResult.error ? { error: tabResult.error } : {})
  });
}

async function runCompile(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer, file?: string) {
  isCompiling = true;
  await updateStatusBar(orca, { text: 'Typwriter: Compiling…', tone: 'warning' });
  await pushStatus(orca, host);
  try {
    const result = (await host.compile(null, file ?? null)) as CompileResult;
    lastCompile = result;
    await updateStatusBar(orca, {
      text: result.ok ? 'Typwriter' : 'Typwriter: Error',
      tone: result.ok ? 'success' : 'danger',
      tooltip: result.ok
        ? `Compiled ${result.main ?? 'paper'} in ${result.ms ?? 0}ms`
        : result.detail || result.error || 'Compilation failed'
    });
    const status = await pushStatus(orca, host);
    return { compile: result, status };
  } finally {
    isCompiling = false;
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const configuredPort = await readSetting<number>(orca, 'serverPort', DEFAULT_PORT);
  const preferredPort = configuredPort > 0 ? configuredPort : DEFAULT_PORT;
  const customBinDir = await readSetting<string>(orca, 'toolchainBinDir', '');

  const host = new OrcaTypwriterHostServer({
    pluginRoot: PLUGIN_ROOT,
    preferredPort,
    extraBinDirs: customBinDir ? [customBinDir] : [],
    onLog: (msg: string) => orca.log(msg)
  });
  activeHost = host;

  await resolveFocusedOrcaWorkspace(orca);

  // Sync automatically if the user has autoSyncWorkspace enabled and the workspace has .typ files
  const maybeAutoSync = async () => {
    const autoSync = await readSetting<boolean>(orca, 'autoSyncWorkspace', true);
    if (!autoSync || !currentOrcaWorkspace.path) return;
    const files = await listTypFiles(currentOrcaWorkspace.path, 5);
    if (files.length > 0) {
      await host.setActiveRoot(currentOrcaWorkspace.path);
    }
  };
  await maybeAutoSync();

  // Start server immediately on real desktop activation unless suppressed for unit tests
  if (process.env.TYPWRITER_LAZY_SERVER !== '1') {
    await ensureServerStarted(orca, host).catch((err) => {
      orca.log(`[typwriter] deferred server start: ${String(err?.message || err)}`);
    });
  }

  // ---- Panel RPC handlers ----
  orca.panels.handle('typwriter.status', async () => {
    await resolveFocusedOrcaWorkspace(orca);
    return toJson(await buildStatus(orca, host));
  });

  orca.panels.handle('typwriter.openWorkbench', async (input) => {
    return toJson(await openWorkbench(orca, host, input?.root));
  });

  orca.panels.handle('typwriter.syncWorkspace', async () => {
    const ws = await resolveFocusedOrcaWorkspace(orca);
    if (ws.path) {
      await host.setActiveRoot(ws.path);
    }
    return toJson(await pushStatus(orca, host));
  });

  orca.panels.handle('typwriter.pickFolder', async () => {
    const picked = await host.pickFolder();
    const status = await pushStatus(orca, host);
    return toJson({ picked: picked ?? null, status });
  });

  orca.panels.handle('typwriter.compile', async (input) => {
    return toJson(await runCompile(orca, host, input?.file));
  });

  orca.panels.handle('typwriter.outline', async (input) => {
    return toJson(await host.getOutline(null, input?.file ?? null));
  });

  orca.panels.handle('typwriter.installToolchain', async () => {
    await updateStatusBar(orca, { text: 'Typwriter: Installing…', tone: 'warning' });
    try {
      const res = await host.installToolchain();
      await updateStatusBar(orca, {
        text: res?.ok ? 'Typwriter' : 'Typwriter: Install Failed',
        tone: res?.ok ? 'success' : 'danger'
      });
      const status = await pushStatus(orca, host);
      return toJson({ ok: Boolean(res?.ok), ...(res?.error ? { error: res.error } : {}), status });
    } catch (err) {
      const status = await pushStatus(orca, host);
      return toJson({ ok: false, error: String((err as Error)?.message || err), status });
    }
  });

  orca.panels.handle('typwriter.wordDoctor', async () => {
    return toJson(await host.doctorWordExport());
  });

  orca.panels.handle('typwriter.deployWordSkill', async () => {
    try {
      const res = await host.deployWordSkillToOrca();
      return toJson({
        ok: true,
        ...(res?.path ? { path: res.path } : {}),
        message: res?.message || 'Deployed l2word-typst skill to ~/.agents/skills'
      });
    } catch (err) {
      return toJson({ ok: false, error: String((err as Error)?.message || err) });
    }
  });

  // ---- Command palette & status bar commands ----
  orca.commands.register('typwriter.open', async () => {
    const res = await openWorkbench(orca, host);
    if (res.ok) return `Opened Typwriter at ${res.url}`;
    return res.url ? `Typwriter server running at ${res.url} (${res.error ?? 'open manually'})` : (res.error ?? 'Failed');
  });

  orca.commands.register('typwriter.compile', async () => {
    const { compile } = await runCompile(orca, host);
    if (compile.ok) return `Compiled ${compile.main} -> ${compile.rel} (${compile.ms}ms)`;
    return `Compile failed: ${compile.detail || compile.error || 'unknown error'}`;
  });

  orca.commands.register('typwriter.syncWorkspace', async () => {
    const ws = await resolveFocusedOrcaWorkspace(orca);
    if (!ws.path) return 'No active Orca workspace to bind.';
    await host.setActiveRoot(ws.path);
    await pushStatus(orca, host);
    return `Bound Typwriter to ${ws.path}`;
  });

  // ---- Orca workspace & settings events ----
  orca.events.on('workspace.changed', async () => {
    await resolveFocusedOrcaWorkspace(orca);
    await maybeAutoSync();
    await pushStatus(orca, host);
  });

  orca.settings.onDidChange(async () => {
    await applySettingsToHost(orca, host);
    await pushStatus(orca, host);
  });
}

export async function deactivate(): Promise<void> {
  if (activeHost) {
    const host = activeHost;
    activeHost = null;
    await host.close();
  }
}
