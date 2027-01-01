// Orca trusted-worker entry point for Typwriter.
// Runs a loopback 127.0.0.1 HTTP host serving the full Typwriter SPA + tinymist LSP + L2Word,
// keeps alive via the statusBarItem, syncs with the focused Orca workspace, and drives
// Orca's embedded browser tab + sidebar Components panel.
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import { downloadPercent } from './protocol';
import type {
  ActiveAgentInfo,
  CompileResult,
  InstalledAgentInfo,
  InstallOutcome,
  InstallProgressEvent,
  InstallToolchainResult,
  OrcaActionResult,
  OrcaWorkspaceInfo,
  TypwriterStatus
} from './protocol';
import { assertInsideRoots } from './host/fsops.js';
import { OrcaTypwriterHostServer } from './orca/host-server.js';
import { runOrcaJson } from './orca/orca-cli.js';
import { standaloneMcpConfig } from './orca/orca-env.js';
import { openOrcaDiff } from './orca/orca-git.js';
import { closeOrcaTabs, openInOrcaTab } from './orca/open-tab.js';
import { normalizeOrcaLocale, workerStrings } from './orca/locale.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..');
const MCP_CONFIG = standaloneMcpConfig(PLUGIN_ROOT);
const DEFAULT_PORT = 24780;

/** Orca's worker IPC requires strict JSON (no `undefined` properties). */
function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

let activeHost: OrcaTypwriterHostServer | null = null;
let disposeInstallEvents: (() => void) | undefined;
type FocusedOrcaWorkspace = { id: string | null; name: string | null; path: string | null; branch: string | null };
let currentOrcaWorkspace: FocusedOrcaWorkspace = {
  id: null,
  name: null,
  path: null,
  branch: null
};
let cachedOrcaWorkspaces: OrcaWorkspaceInfo[] = [];
const statusByHost = new WeakMap<OrcaTypwriterHostServer, TypwriterStatus>();
let activeCompiles = 0;
let lastCompile: CompileResult | null = null;
let sessionTabAuthenticated = false;

/** A branch as Orca reports it; a folder workspace or a detached worktree has none. */
function cleanBranch(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function systemLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en';
  } catch {
    return 'en';
  }
}

async function readSetting<T>(orca: OrcaWorkerApi, key: string, fallback: T): Promise<T> {
  try {
    const v = await orca.settings.get(key);
    return (v === undefined || v === null ? fallback : v) as T;
  } catch {
    return fallback;
  }
}

async function resolveFocusedOrcaWorkspace(orca: OrcaWorkerApi): Promise<FocusedOrcaWorkspace> {
  try {
    const [ctx, list] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null)
    ]);
    if (Array.isArray(list?.workspaces)) {
      cachedOrcaWorkspaces = list.workspaces
        .filter((w) => typeof w?.path === 'string' && w.path.trim().length > 0)
        .map((w) => ({
          id: String(w.id),
          name: String(w.name || w.path),
          path: String(w.path),
          kind: String(w.kind || 'folder'),
          branch: cleanBranch(w.branch)
        }));
    }
    if (!ctx?.workspaceId) {
      currentOrcaWorkspace = { id: null, name: ctx?.displayName ?? null, path: null, branch: cleanBranch(ctx?.branch) };
      return currentOrcaWorkspace;
    }
    const hit = list?.workspaces?.find((w) => w.id === ctx.workspaceId);
    currentOrcaWorkspace = {
      id: ctx.workspaceId,
      name: hit?.name ?? ctx.displayName ?? null,
      path: hit?.path ?? null,
      // the list names the worktree's branch; the focused context says it too, for older hosts
      branch: cleanBranch(hit?.branch) ?? cleanBranch(ctx.branch)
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

async function resolveActiveAgent(host: OrcaTypwriterHostServer): Promise<ActiveAgentInfo> {
  try {
    const settings = (await host.store.getSettings()) || {};
    const saved = settings.orcaAgentSelection;
    if (saved && typeof saved === 'object' && saved.provider) {
      return {
        provider: String(saved.provider),
        model: saved.model ? String(saved.model) : null,
        reasoningEffort: saved.reasoningEffort ? String(saved.reasoningEffort) : null
      };
    }
    if (process.env.TYPWRITER_SKIP_AGENT_PROBE === '1') {
      return { provider: null, model: null, reasoningEffort: null };
    }
    const sel = await host.orcaSession.getCurrentSelection();
    return {
      provider: sel?.provider ?? null,
      model: sel?.model ?? null,
      reasoningEffort: sel?.reasoningEffort ?? null
    };
  } catch {
    return { provider: null, model: null, reasoningEffort: null };
  }
}

/** The agent CLIs Orca has installed, the choices of the sidebar switcher; `[]` when probing is off or fails. */
async function resolveInstalledAgents(host: OrcaTypwriterHostServer): Promise<InstalledAgentInfo[]> {
  if (process.env.TYPWRITER_SKIP_AGENT_PROBE === '1') return [];
  try {
    const list =
      typeof host.orcaSession.getInstalledAgents === 'function' ? await host.orcaSession.getInstalledAgents() : [];
    const out: InstalledAgentInfo[] = [];
    for (const a of Array.isArray(list) ? list : []) {
      if (typeof a?.id !== 'string' || !a.id) continue;
      out.push({ id: a.id, name: String(a.name || a.id), ...(a.default ? { default: true } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

async function buildStatus(host: OrcaTypwriterHostServer): Promise<TypwriterStatus> {
  const endpoint = host.endpointInfo();
  const activeRoot = await host.store.getActiveRoot();
  const [typFiles, mainFile, toolchain, activeAgent, installedAgents] = await Promise.all([
    activeRoot ? host.listProjectFiles(activeRoot) : Promise.resolve([]),
    activeRoot ? host.detectMainTypFile(activeRoot) : Promise.resolve(null),
    host.probeToolchain(),
    resolveActiveAgent(host),
    resolveInstalledAgents(host)
  ]);

  const status: TypwriterStatus = {
    running: endpoint.running,
    port: endpoint.port,
    workbenchUrl: endpoint.running ? host.authenticatedWorkbenchUrl(activeRoot) : null,
    activeRoot,
    orcaWorkspacePath: currentOrcaWorkspace.path,
    orcaWorkspaceName: currentOrcaWorkspace.name,
    orcaWorkspaceBranch: currentOrcaWorkspace.branch,
    mainFile,
    typFiles,
    compiling: activeCompiles > 0,
    lastCompile,
    toolchain,
    mcpConfig: MCP_CONFIG,
    orcaWorkspaces: cachedOrcaWorkspaces,
    activeAgent,
    installedAgents,
    wordSkillInstalled: host.isWordSkillDeployed(),
    locale: normalizeOrcaLocale(host.orcaLocale),
    theme: host.orcaTheme ?? undefined
  };
  statusByHost.set(host, status);
  return status;
}

async function pushStatus(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer): Promise<TypwriterStatus> {
  const status = toJson(await buildStatus(host));
  if (host === activeHost) orca.panels.post('typwriter.state', status);
  return status;
}

// The installer uses "detail" for failures and also returns a local command path.
function installOutcome(result: InstallOutcome & { detail?: string }): InstallOutcome {
  const { ok, error, detail, reason, version, typstVersion } = result;
  return { ok, error: error || detail, reason, version, typstVersion };
}

async function runInstall(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer): Promise<InstallToolchainResult> {
  const s = workerStrings(host.orcaLocale);
  const starting = updateStatusBar(orca, { text: s.statusInstalling, tone: 'warning' });
  let result: InstallOutcome;
  try {
    result = installOutcome(await host.installToolchain());
  } catch (err) {
    result = { ok: false, error: String((err as Error)?.message || err) };
  }
  await starting;
  const cancelled = result.reason === 'cancelled';
  if (host === activeHost) {
    await updateStatusBar(orca, {
      text: result.ok || cancelled ? s.statusReady : s.statusInstallFailed,
      tone: cancelled ? 'neutral' : result.ok ? 'success' : 'danger'
    });
  }
  const status = await pushStatus(orca, host);
  return toJson({ ...result, status });
}

function registerInstaller(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer) {
  let jobId = 0;
  let running = false;
  let result: Promise<InstallToolchainResult> | undefined;
  let last: InstallProgressEvent | undefined;
  let lastPost = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: InstallProgressEvent | undefined;

  // Keep the latest sample in a burst. A phase change or completion supersedes it immediately.
  function post(event: InstallProgressEvent) {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
    last = event;
    lastPost = Date.now();
    try {
      orca.panels.post('typwriter.installProgress', toJson(event));
    } catch {
      // A closing panel must never interrupt the installer or the browser's SSE stream.
    }
  }
  function progress({ phase, tool, received, total }: Omit<InstallProgressEvent, 'active'>) {
    const percent = phase === 'download' ? downloadPercent(received, total) : undefined;
    const event = { active: true, phase, tool, received, total, percent };
    const wait = 160 - (Date.now() - lastPost);
    if (wait <= 0 || last?.phase !== phase || last.tool !== tool) return post(event);
    pending = event;
    timer ??= setTimeout(() => { if (pending) post(pending); }, wait);
  }
  function finished(result: InstallOutcome) {
    post({ active: false, phase: 'finished', ...installOutcome(result) });
    // Browser-initiated installs have no panel RPC to refresh the toolchain.
    if (!running) void pushStatus(orca, host).catch(() => {});
  }
  host.installEvents.on('typst:tinymist:progress', progress);
  host.installEvents.on('typst:tinymist:finished', finished);

  orca.panels.handle('typwriter.installToolchain', async (input) => {
    // Orca caps a request at 120 s. Keep the same promise (even if it settled between
    // requests) so waiting for the final status can never start another download.
    if (input?.waitFor === undefined && !running) {
      jobId++;
      running = true;
      result = runInstall(orca, host).finally(() => { running = false; });
    }
    if (!result || (input?.waitFor !== undefined && input.waitFor !== jobId)) {
      throw new Error('Installation is no longer available');
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        result,
        new Promise<{ pending: number }>((resolve) => {
          timeout = setTimeout(() => resolve({ pending: jobId }), 90_000);
        })
      ]);
    } finally {
      clearTimeout(timeout);
    }
  });
  orca.panels.handle('typwriter.cancelInstallToolchain', async () => {
    await host.cancelInstallToolchain();
    return { ok: true as const };
  });
  return () => {
    clearTimeout(timer);
    host.installEvents.off('typst:tinymist:progress', progress);
    host.installEvents.off('typst:tinymist:finished', finished);
  };
}

async function applySettingsToHost(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer): Promise<void> {
  const customBinDir = await readSetting<string>(orca, 'toolchainBinDir', '');
  const trimmed = typeof customBinDir === 'string' ? customBinDir.trim() : '';
  host.setOrcaToolchainBinDir(trimmed);
  host.applyCustomBinDirs(trimmed ? [trimmed] : []);
}

async function ensureServerStarted(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer) {
  await applySettingsToHost(orca, host);
  const info = await host.start();
  // Allow short-lived test/check processes to exit cleanly even if deactivate is not awaited
  host.server?.unref?.();
  const s = workerStrings(host.orcaLocale);
  await updateStatusBar(orca, {
    text: s.statusReady,
    tone: 'accent',
    tooltip: info.workbenchUrl ? s.readyTooltip(info.workbenchUrl) : s.openTooltip
  });
  return info;
}

async function openWorkbench(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer, rootOverride?: string) {
  await ensureServerStarted(orca, host);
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

  const openUrl = host.authenticatedWorkbenchUrl(targetRoot);

  if (!openUrl) {
    return toJson({ ok: false, reused: false, url: null, pageId: null, error: 'Typwriter loopback server did not start' });
  }

  const tabResult = await openInOrcaTab(openUrl, {
    forceNavigate: Boolean(rootOverride) || !sessionTabAuthenticated
  });
  if (tabResult.ok) {
    sessionTabAuthenticated = true;
  }
  await pushStatus(orca, host);
  return toJson({
    ok: Boolean(tabResult.ok),
    reused: Boolean(tabResult.reused),
    url: openUrl,
    pageId: tabResult.pageId ?? null,
    ...(tabResult.error ? { error: tabResult.error } : {})
  });
}

/**
 * Closes the workbench: its Orca tabs first, so no page is left watching its own server go, then
 * the loopback server with everything it runs. The tabs are best-effort (a host without the Orca
 * CLI has none to close, and `TYPWRITER_SKIP_TAB_CLOSE=1` leaves them to the user), so a tab Orca
 * would not close is named in `error` while `ok` says whether the server stopped.
 */
async function closeWorkbench(
  orca: OrcaWorkerApi,
  host: OrcaTypwriterHostServer
): Promise<{ ok: boolean; closedTabs: number; status: TypwriterStatus; error?: string }> {
  const errors: string[] = [];
  let closedTabs = 0;
  const baseUrl = host.endpointInfo().baseUrl;
  if (baseUrl && process.env.TYPWRITER_SKIP_TAB_CLOSE !== '1') {
    const tabs = await closeOrcaTabs(baseUrl);
    closedTabs = tabs.closedCount;
    if (!tabs.ok) errors.push(tabs.error);
  }
  // The tab that held the authenticated page is gone: the next open navigates a fresh one
  sessionTabAuthenticated = false;
  try {
    await host.close();
  } catch (err) {
    errors.push(String((err as Error)?.message || err));
  }
  const s = workerStrings(host.orcaLocale);
  await updateStatusBar(orca, { text: s.statusReady, tone: 'neutral', tooltip: s.openTooltip });
  const status = await pushStatus(orca, host);
  return toJson({ ok: !status.running, closedTabs, status, ...(errors.length ? { error: errors.join('; ') } : {}) });
}

// Compile events carry the full panel contract, but only the compile fields change.
// The first compile can start before the panel has ever requested a status.
async function pushCompileState(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer) {
  const previous = statusByHost.get(host);
  if (!previous || previous.activeRoot !== host.store.state?.activeRoot || previous.port !== host.port) {
    return pushStatus(orca, host);
  }
  const status = toJson({ ...previous, compiling: activeCompiles > 0, lastCompile });
  statusByHost.set(host, status);
  orca.panels.post('typwriter.state', status);
  return status;
}

async function runCompile(orca: OrcaWorkerApi, host: OrcaTypwriterHostServer, file?: string) {
  activeCompiles++;
  const s = workerStrings(host.orcaLocale);
  let result: CompileResult;
  try {
    // A failed panel refresh must not report a still-running compile as failed.
    const [compiled] = await Promise.allSettled([
      host.compile(null, file ?? null),
      pushCompileState(orca, host),
      updateStatusBar(orca, { text: s.statusCompiling, tone: 'warning' })
    ]);
    result = compiled.status === 'fulfilled'
      ? compiled.value as CompileResult
      : { ok: false, error: String(compiled.reason?.message || compiled.reason) };
  } finally {
    activeCompiles--;
  }
  lastCompile = result;
  if (!activeCompiles) await updateStatusBar(orca, {
    text: result.ok ? s.statusReady : s.statusError,
    tone: result.ok ? 'success' : 'danger',
    tooltip: result.ok
      ? s.compiledTooltip(result.main ?? 'paper', result.ms ?? 0)
      : result.detail || result.error || 'Compilation failed'
  });
  const status = await pushCompileState(orca, host);
  return { compile: result, status };
}

/**
 * Orca's own diff tab for the bound paper: one file (confined to the bound folder or the focused
 * workspace) or every git-changed file. Never throws.
 */
async function openDiffInOrca(host: OrcaTypwriterHostServer, file?: unknown): Promise<OrcaActionResult> {
  const roots = [await host.store.getActiveRoot(), currentOrcaWorkspace.path].filter(
    (r): r is string => typeof r === 'string' && r.trim().length > 0
  );
  if (!roots.length) return { ok: false, error: 'No paper folder or Orca workspace is bound' };
  try {
    const root: string = await assertInsideRoots(roots[0], roots);
    const wanted = typeof file === 'string' && file.trim() ? file.trim() : null;
    const filePath: string | null = wanted ? await assertInsideRoots(isAbsolute(wanted) ? wanted : resolve(root, wanted), roots) : null;
    return (await openOrcaDiff({ root, filePath, cli: { runOrcaJson } })) as OrcaActionResult;
  } catch (err) {
    const e = err as { message?: string; code?: string };
    return { ok: false, error: String(e?.message || err), ...(typeof e?.code === 'string' ? { code: e.code } : {}) };
  }
}

/**
 * Toggle Orca's Source Control sidebar. `commands.run` needs the `workspace:write` capability, which
 * the manifest does not ask for: without that grant this answers at once instead of making a call
 * Orca would refuse, and any other refusal (an older host) is reported, never thrown.
 */
async function openSourceControl(orca: OrcaWorkerApi): Promise<OrcaActionResult> {
  if (!orca.host.has('commands.run')) {
    return { ok: false, error: 'This Orca does not let plugins open Source Control', code: 'unavailable' };
  }
  if (!orca.grantedCapabilities?.includes('workspace:write')) {
    return { ok: false, error: 'Opening Source Control needs the workspace:write capability', code: 'capability_denied' };
  }
  try {
    await orca.host.call('commands.run', { action: 'sidebar.sourceControl.toggle' });
    return { ok: true };
  } catch (err) {
    const e = err as { message?: string; code?: string };
    return { ok: false, error: String(e?.message || err), ...(typeof e?.code === 'string' ? { code: e.code } : {}) };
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
    locale: systemLocale(),
    onToolchainDirChange: async (dir: string) => {
      try {
        await orca.settings.set('toolchainBinDir', dir);
      } catch {
        /* ignore settings write errors in mock hosts */
      }
    },
    onLog: (msg: string) => orca.log(msg)
  });
  activeHost = host;
  disposeInstallEvents = registerInstaller(orca, host);
  // the workbench page's "Open Source Control" (RPC orca:openSourceControl) needs Orca's window,
  // which only this worker can reach
  host.dispatch?.setOpenSourceControl?.(() => openSourceControl(orca));

  if (orca.host.has('editor.readTypography')) {
    const typo = await orca.host.call('editor.readTypography').catch(() => null);
    if (typo) {
      host.setOrcaTypography(typo);
    }
  }

  await resolveFocusedOrcaWorkspace(orca);

  // Sync automatically if the user has autoSyncWorkspace enabled and the workspace has .typ files
  const maybeAutoSync = async () => {
    const autoSync = await readSetting<boolean>(orca, 'autoSyncWorkspace', true);
    if (!autoSync || !currentOrcaWorkspace.path) return;
    const files = await host.listProjectFiles(currentOrcaWorkspace.path);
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
  orca.panels.handle('typwriter.status', async (input, { panel }) => {
    // A sidebar opened mid-install must be able to cancel even while the network is stalled.
    const step = host.installer?.step;
    if (step) orca.panels.post('typwriter.installProgress', { active: true, ...step }, { panel: panel.id });
    if (input?.locale && typeof input.locale === 'string') {
      host.setOrcaLocale(input.locale);
    }
    if (input?.theme === 'light' || input?.theme === 'dark') {
      host.setOrcaTheme(input.theme);
    }
    await resolveFocusedOrcaWorkspace(orca);
    return toJson(await buildStatus(host));
  });

  orca.panels.handle('typwriter.setTheme', async (input) => {
    const colorScheme = input?.colorScheme === 'dark' || input?.colorScheme === 'light' ? input.colorScheme : null;
    if (!colorScheme) {
      throw new Error('colorScheme must be "light" or "dark"');
    }
    host.setOrcaTheme(colorScheme);
    return toJson({ ok: true, colorScheme });
  });

  orca.panels.handle('typwriter.setLocale', async (input) => {
    if (input?.locale) {
      host.setOrcaLocale(input.locale);
      const s = workerStrings(host.orcaLocale);
      const info = host.endpointInfo();
      await updateStatusBar(orca, {
        text: s.statusReady,
        tone: info.running ? 'accent' : 'neutral',
        tooltip: info.workbenchUrl ? s.readyTooltip(info.workbenchUrl) : s.openTooltip
      });
    }
    return toJson({ ok: true, locale: normalizeOrcaLocale(host.orcaLocale) });
  });

  orca.panels.handle('typwriter.openWorkbench', async (input) => {
    return toJson(await openWorkbench(orca, host, input?.root));
  });

  orca.panels.handle('typwriter.closeWorkbench', async () => {
    return toJson(await closeWorkbench(orca, host));
  });

  orca.panels.handle('typwriter.syncWorkspace', async () => {
    const ws = await resolveFocusedOrcaWorkspace(orca);
    if (ws.path) {
      await host.setActiveRoot(ws.path);
    }
    return toJson(await pushStatus(orca, host));
  });

  orca.panels.handle('typwriter.bindFolder', async (input) => {
    if (!input?.path || typeof input.path !== 'string') {
      throw new Error('Folder path is required');
    }
    await host.setActiveRoot(input.path);
    return toJson(await pushStatus(orca, host));
  });

  orca.panels.handle('typwriter.pickFolder', async () => {
    const picked = await host.pickFolder();
    const status = await pushStatus(orca, host);
    return toJson({ picked: picked ?? null, status });
  });

  // Sets the agent new Typwriter sessions run on.
  orca.panels.handle('typwriter.selectAgent', async (input) => {
    const provider = typeof input?.provider === 'string' ? input.provider.trim() : '';
    if (!provider) {
      throw new Error('Agent provider is required');
    }
    const res = await host.orcaSession.selectModel({ provider, model: input.model });
    host.emit('orca:agent-changed', {
      selected: res?.selected ?? { provider, model: input.model ?? null, reasoningEffort: null }
    });
    return toJson(await pushStatus(orca, host));
  });

  orca.panels.handle('typwriter.compile', async (input) => {
    return toJson(await runCompile(orca, host, input?.file));
  });

  orca.panels.handle('typwriter.outline', async (input) => {
    return toJson(await host.getOutline(null, input?.file ?? null));
  });

  orca.panels.handle('typwriter.wordDoctor', async () => {
    return toJson(await host.doctorWordExport());
  });

  orca.panels.handle('typwriter.deployWordSkill', async () => {
    try {
      const res = await host.deployWordSkillToOrca();
      const status = await pushStatus(orca, host);
      return toJson({
        ok: true,
        action: 'install' as const,
        ...(res?.path ? { path: res.path } : {}),
        message: res?.message || 'Installed l2word-typst skill to ~/.agents/skills/l2word-typst',
        status
      });
    } catch (err) {
      return toJson({ ok: false, action: 'install' as const, error: String((err as Error)?.message || err) });
    }
  });

  orca.panels.handle('typwriter.removeWordSkill', async () => {
    try {
      const res = await host.removeWordSkillFromOrca();
      const status = await pushStatus(orca, host);
      return toJson({
        ok: true,
        action: 'remove' as const,
        removed: Boolean(res?.removed),
        ...(res?.path ? { path: res.path } : {}),
        message: res?.message || 'Removed ~/.agents/skills/l2word-typst',
        status
      });
    } catch (err) {
      return toJson({ ok: false, action: 'remove' as const, error: String((err as Error)?.message || err) });
    }
  });

  // ---- Orca-native git views ----
  orca.panels.handle('typwriter.openOrcaDiff', async (input) => {
    return toJson(await openDiffInOrca(host, input?.file));
  });

  orca.panels.handle('typwriter.openSourceControl', async () => {
    return toJson(await openSourceControl(orca));
  });

  // ---- Command palette & status bar commands ----
  orca.commands.register('typwriter.open', async () => {
    const s = workerStrings(host.orcaLocale);
    const res = await openWorkbench(orca, host);
    if (res.ok && res.url) return s.openOk(res.url);
    return res.url ? s.openFallback(res.url, res.error ?? 'open manually') : (res.error ?? 'Failed');
  });

  orca.commands.register('typwriter.compile', async () => {
    const s = workerStrings(host.orcaLocale);
    const { compile } = await runCompile(orca, host);
    if (compile.ok) return s.compileOk(compile.main ?? 'paper', compile.rel ?? 'PDF', compile.ms ?? 0);
    return s.compileFail(compile.detail || compile.error || 'unknown error');
  });

  orca.commands.register('typwriter.syncWorkspace', async () => {
    const s = workerStrings(host.orcaLocale);
    const ws = await resolveFocusedOrcaWorkspace(orca);
    if (!ws.path) return s.noWorkspace;
    await host.setActiveRoot(ws.path);
    await pushStatus(orca, host);
    return s.boundWorkspace(ws.path);
  });

  // ---- Orca workspace, typography & settings events ----
  orca.events.on('workspace.changed', async () => {
    await resolveFocusedOrcaWorkspace(orca);
    await maybeAutoSync();
    await pushStatus(orca, host);
  });

  orca.events.on('editor.typography.changed', (typo) => {
    host.setOrcaTypography(typo);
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
    disposeInstallEvents?.();
    disposeInstallEvents = undefined;
    await host.close();
  }
}
