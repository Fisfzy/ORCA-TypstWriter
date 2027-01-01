// Orca native Components sidebar panel for Typwriter.
// Controls the loopback Typwriter workbench, workspace binding, Typst compilation,
// outline inspection, and toolchain / Word (MathType) setup.
// Automatically follows Orca's UI language (`env.locale`).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  env,
  Heading,
  Input,
  KeyValue,
  List,
  ListItem,
  on,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type KeyValueItem,
  type PanelContext
} from 'orca';
import { resolvePanelLocale, t, type PanelMessageKey } from './i18n';
import { downloadPercent } from './protocol';
import type {
  CompileResult,
  DeploySkillResult,
  InstallOutcome,
  InstallProgressEvent,
  OutlineResult,
  ToolchainItem,
  TypwriterStatus,
  WordDoctorResult
} from './protocol';

const statusAtom = atom<TypwriterStatus | null>(null);
const activeTabAtom = atom('tab', 'workbench', { persist: 'plugin' });
const busyActionAtom = atom<string | null>(null);
const noticeAtom = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; title?: string; text: string } | null>(null);
const installAtom = atom<InstallProgressEvent | null>(null);
const cancellingAtom = atom(false);
const outlineAtom = atom<OutlineResult | null>(null);
const doctorAtom = atom<WordDoctorResult | null>(null);
const skillDeployAtom = atom<DeploySkillResult | null>(null);

function tr(key: PanelMessageKey): string {
  return t(env.locale, key);
}

const TOOLCHAIN_MESSAGES = {
  en: {
    title: 'Tinymist not found',
    description: 'Live preview and compilation require Tinymist.',
    managed: 'Managed by plugin',
    user: 'Custom directory',
    path: 'System PATH'
  },
  'zh-Hans': {
    title: '未找到 Tinymist',
    description: '实时预览和编译需要 Tinymist。',
    managed: '插件托管',
    user: '自定义目录',
    path: '系统 PATH'
  },
  'zh-Hant': {
    title: '找不到 Tinymist',
    description: '即時預覽和編譯需要 Tinymist。',
    managed: '外掛程式管理',
    user: '自訂目錄',
    path: '系統 PATH'
  },
  de: {
    title: 'Tinymist fehlt',
    description: 'Live-Vorschau und Kompilierung benötigen Tinymist.',
    managed: 'Vom Plugin verwaltet',
    user: 'Eigenes Verzeichnis',
    path: 'System-PATH'
  },
  'pt-BR': {
    title: 'Tinymist não encontrado',
    description: 'A prévia ao vivo e a compilação exigem o Tinymist.',
    managed: 'Gerenciado pelo plugin',
    user: 'Diretório personalizado',
    path: 'PATH do sistema'
  }
};

/** Orca and the worker may spell one path differently (separator, drive-letter case, trailing slash). */
function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** `claude · claude-opus-5-5 · high`, dropping whatever is not selected; null while no agent is active. */
function activeAgentLabel(agent: TypwriterStatus['activeAgent']): string | null {
  if (!agent?.provider) return null;
  return [agent.provider, agent.model, agent.reasoningEffort].filter(Boolean).join(' · ');
}

/** One item of the Word doctor's verdict; `id` is the field path inside the doctor's report. */
type DoctorCheck = { id: string; label?: string; ok: boolean };
type DoctorDetails = { checks: DoctorCheck[]; blockers: { id: string; message?: string }[] };

/** Localized names of the doctor's items; an id the panel does not know falls back to the host's label. */
const DOCTOR_CHECK_KEYS: Record<string, PanelMessageKey> = {
  'mathType.dir': 'doctorCheckMathtype',
  'mathType.prog_id': 'doctorCheckProgid',
  'mathType.addin_dotm': 'doctorCheckAddinTemplate',
  'word.registered': 'doctorCheckWord',
  'word.addin': 'doctorCheckWordAddin',
  'deps.lxml': 'doctorCheckLxml',
  'deps.python-docx': 'doctorCheckPythonDocx',
  'deps.pywin32': 'doctorCheckPywin32',
  'tools.pandoc': 'doctorCheckPandoc'
};

const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/**
 * The same rules the host applies to the report (src/host/wordexport.js#evaluateDoctorReport), for a
 * worker that sends only `report`: `doctor.py --json` exits 0 even with Word / MathType / pandoc
 * missing, so neither the exit code nor the `blocked` flag beside the report can be trusted.
 */
function doctorChecksOfReport(report: Record<string, unknown>): DoctorCheck[] {
  const mathType = objectOf(report.mathType);
  const word = objectOf(report.word);
  const deps = objectOf(report.deps);
  const tools = objectOf(report.tools);
  // Another interpreter with win32com + lxml + docx can run the pipeline, so pywin32 here is not fatal
  const otherReady = (Array.isArray(report.interpreters) ? report.interpreters : []).some(
    (i) => objectOf(i).ready === true
  );
  const flag = (id: string, ok: unknown): DoctorCheck => ({ id, ok: Boolean(ok) });
  return [
    flag('mathType.dir', mathType.dir),
    flag('mathType.prog_id', mathType.prog_id),
    flag('mathType.addin_dotm', mathType.addin_dotm),
    flag('word.registered', word.registered),
    flag('word.addin', word.addin),
    flag('deps.lxml', deps.lxml),
    flag('deps.python-docx', deps['python-docx']),
    flag('deps.pywin32', deps.pywin32 || otherReady),
    flag('tools.pandoc', tools.pandoc)
  ];
}

/**
 * The doctor's per-item results, read defensively: `protocol.ts` only types `report`, so `checks` /
 * `blockers` are untyped extras that a worker predating them never sends — then they are derived
 * from `report`. Nothing to show when there is neither.
 */
function doctorDetailsOf(doctor: WordDoctorResult): DoctorDetails {
  const extra = doctor as WordDoctorResult & { checks?: unknown; blockers?: unknown };
  const checks: DoctorCheck[] = Array.isArray(extra.checks)
    ? extra.checks.flatMap((c) => {
        const { id, label, ok } = objectOf(c);
        return typeof id === 'string' && id
          ? [{ id, ...(typeof label === 'string' ? { label } : {}), ok: ok === true }]
          : [];
      })
    : doctor.report && typeof doctor.report === 'object'
      ? doctorChecksOfReport(doctor.report)
      : [];
  const blockers = (Array.isArray(extra.blockers) ? extra.blockers : []).flatMap((b) => {
    const { id, message } = objectOf(b);
    return typeof id === 'string' && id ? [{ id, ...(typeof message === 'string' ? { message } : {}) }] : [];
  });
  return { checks, blockers };
}

function doctorCheckLabel(check: DoctorCheck): string {
  const key = DOCTOR_CHECK_KEYS[check.id];
  return key ? tr(key) : (check.label ?? check.id);
}

/** The doctor's answer inside the Word card: one line per item, then a verdict naming what is missing. */
function WordDoctorView(doctor: WordDoctorResult) {
  const { checks, blockers } = doctorDetailsOf(doctor);
  const unsupported = doctor.platformSupported === false || (Boolean(doctor.platform) && doctor.platform !== 'win32');
  // Only the local tools are actionable here. The full OLE checklist stays in the host report.
  const visibleChecks = unsupported
    ? checks.filter((c) => c.id === 'tools.pandoc' || c.id === 'deps.lxml' || c.id === 'deps.python-docx')
    : checks;
  const failed = new Set([...checks.filter((c) => !c.ok).map((c) => c.id), ...blockers.map((b) => b.id)]);
  const rows: KeyValueItem[] = visibleChecks.map((c) => ({
    label: doctorCheckLabel(c),
    value: tr(failed.has(c.id) ? 'doctorItemMissing' : 'doctorItemOk'),
    tone: failed.has(c.id) ? 'danger' : 'success'
  }));
  if (unsupported && !doctor.ok && doctor.localTools && !rows.length) {
    for (const [label, found] of [['Python', doctor.localTools.python], ['pandoc', doctor.localTools.pandoc]] as const) {
      rows.push({ label, value: tr(found ? 'doctorItemFound' : 'doctorItemMissing'), tone: found ? 'neutral' : 'danger' });
    }
  }
  const healthy = !unsupported && doctor.ok && doctor.blocked !== true && failed.size === 0;
  const failedNames = checks.filter((c) => failed.has(c.id)).map(doctorCheckLabel);
  for (const b of blockers) {
    if (!checks.some((c) => c.id === b.id)) failedNames.push(b.message ?? b.id);
  }
  const body = !doctor.ok
    ? (doctor.error ?? tr('doctorWarnBody'))
    : healthy
      ? tr('doctorOkBody')
      : failedNames.length
        ? `${tr('doctorMissingPrefix')}${failedNames.join(tr('doctorListSeparator'))}`
        : tr('doctorWarnBody');
  return (
    <Stack gap="sm">
      {unsupported ? (
        <Callout tone="warning">
          <Text size="xs">{tr('doctorPlatformNote')}</Text>
        </Callout>
      ) : null}
      {rows.length > 0 ? <KeyValue label={tr('doctorChecksLabel')} items={rows} /> : null}
      {!unsupported || !doctor.ok ? (
        <Callout
          tone={!doctor.ok ? 'danger' : healthy ? 'success' : 'warning'}
          title={healthy ? tr('doctorReadyTitle') : tr('doctorWarnTitle')}
        >
          <Text size="xs">{body}</Text>
        </Callout>
      ) : null}
    </Stack>
  );
}

async function refreshStatus(): Promise<void> {
  try {
    const s = await plugin.request('typwriter.status', {
      locale: env.locale,
      ...(env.theme?.colorScheme ? { theme: env.theme.colorScheme } : {})
    });
    set(statusAtom, s);
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: `${tr('noticeWorkerError')}${String((err as Error)?.message || err)}` });
  }
}

async function refreshOutline(): Promise<void> {
  set(busyActionAtom, 'outline');
  try {
    const res = await plugin.request('typwriter.outline');
    set(outlineAtom, res);
  } catch (err) {
    set(outlineAtom, {
      ok: false,
      file: null,
      headings: [],
      labelsCount: 0,
      citationsCount: 0,
      figuresCount: 0,
      error: String((err as Error)?.message || err)
    });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleOpenWorkbench(): Promise<void> {
  set(busyActionAtom, 'open');
  set(noticeAtom, null);
  try {
    const res = await plugin.request('typwriter.openWorkbench');
    if (res.ok) {
      set(noticeAtom, {
        tone: 'success',
        text: res.reused ? tr('noticeFocusedTab') : tr('noticeOpenedTab')
      });
    } else if (res.url) {
      set(noticeAtom, {
        tone: 'warning',
        text: `${tr('noticeTabFallback')} (${res.error ?? res.url})`
      });
    } else {
      set(noticeAtom, { tone: 'danger', text: res.error ?? 'Failed to open workbench.' });
    }
    await refreshStatus();
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleOpenExternal(): Promise<void> {
  const s = read(statusAtom);
  if (!s?.workbenchUrl) return;
  try {
    await shell.openExternal(s.workbenchUrl);
  } catch (err) {
    set(noticeAtom, { tone: 'warning', text: String((err as Error)?.message || err) });
  }
}

/** Closes the workbench's Orca tabs and stops its server; a tab Orca would not close is a warning, not a failure. */
async function handleCloseWorkbench(): Promise<void> {
  set(busyActionAtom, 'close');
  set(noticeAtom, null);
  try {
    // Closing the tabs goes through the Orca CLI, which may be slow to answer
    const res = await plugin.request('typwriter.closeWorkbench', undefined, { timeoutMs: 120000 });
    set(statusAtom, res.status);
    if (!res.ok) {
      set(noticeAtom, { tone: 'danger', text: res.error ?? 'Failed to close workbench.' });
    } else {
      set(noticeAtom, {
        tone: res.error ? 'warning' : 'success',
        text: res.error ? `${tr('noticeClosedWorkbench')} (${res.error})` : tr('noticeClosedWorkbench')
      });
    }
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleSyncWorkspace(): Promise<void> {
  set(busyActionAtom, 'sync');
  set(noticeAtom, null);
  try {
    const s = await plugin.request('typwriter.syncWorkspace');
    set(statusAtom, s);
    set(noticeAtom, {
      tone: s.activeRoot ? 'success' : 'warning',
      text: s.activeRoot ? `${tr('noticeBoundWorkspace')}${s.activeRoot}` : tr('noticeNoFocusedWorkspace')
    });
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handlePickFolder(): Promise<void> {
  set(busyActionAtom, 'pick');
  set(noticeAtom, null);
  try {
    const res = await plugin.request('typwriter.pickFolder', undefined, { timeoutMs: 120000 });
    set(statusAtom, res.status);
    if (res.picked) {
      set(noticeAtom, { tone: 'success', text: `${tr('noticeSelectedFolder')}${res.picked}` });
    }
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleOpenOrcaDiff(): Promise<void> {
  set(busyActionAtom, 'diff');
  set(noticeAtom, null);
  try {
    const res = await plugin.request('typwriter.openOrcaDiff');
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: tr('noticeOpenedDiff') });
    } else {
      set(noticeAtom, { tone: 'warning', text: `${tr('noticeDiffFailed')}${res.error ?? 'unavailable'}` });
    }
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: `${tr('noticeDiffFailed')}${String((err as Error)?.message || err)}` });
  } finally {
    set(busyActionAtom, null);
  }
}

/** One-click bind from the Orca Workspaces list. */
async function handleBindFolder(path: string): Promise<void> {
  set(busyActionAtom, 'bind');
  set(noticeAtom, null);
  try {
    const s = await plugin.request('typwriter.bindFolder', { path });
    set(statusAtom, s);
    set(noticeAtom, {
      tone: s.activeRoot ? 'success' : 'warning',
      text: s.activeRoot ? `${tr('noticeBoundWorkspace')}${s.activeRoot}` : path
    });
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleSelectAgent(provider: string): Promise<void> {
  set(busyActionAtom, 'agent');
  set(noticeAtom, null);
  try {
    const s = await plugin.request('typwriter.selectAgent', { provider });
    set(statusAtom, s);
    set(noticeAtom, { tone: 'success', text: `${tr('noticeSwitchedAgent')}${provider}` });
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleCompile(): Promise<void> {
  set(busyActionAtom, 'compile');
  set(noticeAtom, null);
  try {
    const res = await plugin.request('typwriter.compile', undefined, { timeoutMs: 120000 });
    set(statusAtom, res.status);
    const c: CompileResult = res.compile;
    if (c.ok) {
      set(noticeAtom, {
        tone: 'success',
        text: `${tr('noticeCompiledPrefix')}${c.main ?? 'paper'} -> ${c.rel ?? 'PDF'} (${c.ms ?? 0}ms)`
      });
    } else {
      set(noticeAtom, { tone: 'danger', text: c.detail || c.error || tr('compileErrorTitle') });
    }
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

function finishInstall(result: Partial<InstallOutcome>, status?: TypwriterStatus) {
  set(installAtom, null);
  set(cancellingAtom, false);
  if (result.reason === 'cancelled') {
    set(noticeAtom, { tone: 'neutral', text: tr('noticeInstallCancelled') });
  } else if (result.ok) {
    // Tinymist can report its embedded Typst version even if the optional CLI failed to install.
    const hasCli = status?.toolchain.typst.available !== false;
    const versions = [
      result.version ? `tinymist v${result.version.replace(/^v/, '')}` : status?.toolchain.tinymist.version,
      hasCli && (result.typstVersion ? `typst ${result.typstVersion}` : status?.toolchain.typst.version)
    ].filter(Boolean).join(' · ');
    set(noticeAtom, {
      tone: 'success',
      title: versions ? tr('noticeInstallOk') : undefined,
      text: versions || tr('noticeInstallOk')
    });
  } else {
    const error = result.error || result.reason;
    set(noticeAtom, {
      tone: 'danger',
      title: error ? tr('noticeInstallFail') : undefined,
      text: error || tr('noticeInstallFail')
    });
  }
}

async function handleInstallToolchain(): Promise<void> {
  // The finished event can precede the refreshed status. Don't allow a retry in that gap.
  set(busyActionAtom, 'install');
  set(noticeAtom, null);
  set(installAtom, { active: true, phase: 'prepare', tool: 'tinymist' });
  try {
    // Orca limits each request to two minutes. Keep waiting for this job until it finishes or is cancelled.
    const options = { timeoutMs: 120_000 };
    let res = await plugin.request('typwriter.installToolchain', undefined, options);
    while ('pending' in res) {
      res = await plugin.request('typwriter.installToolchain', { waitFor: res.pending }, options);
    }
    set(statusAtom, res.status);
    finishInstall(res, res.status);
  } catch (err) {
    if (read(installAtom)) finishInstall({ error: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleCancelInstall(): Promise<void> {
  set(cancellingAtom, true);
  try {
    await plugin.request('typwriter.cancelInstallToolchain');
  } catch (err) {
    set(cancellingAtom, false);
    if (read(installAtom)) set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  }
}

async function handleWordDoctor(): Promise<void> {
  set(busyActionAtom, 'doctor');
  try {
    const res = await plugin.request('typwriter.wordDoctor', undefined, { timeoutMs: 60000 });
    set(doctorAtom, res);
  } catch (err) {
    set(doctorAtom, { ok: false, error: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleDeploySkill(): Promise<void> {
  set(busyActionAtom, 'skill');
  try {
    const res = await plugin.request('typwriter.deployWordSkill');
    if (res.status) set(statusAtom, res.status);
    set(skillDeployAtom, { ...res, action: 'install' });
  } catch (err) {
    set(skillDeployAtom, { ok: false, action: 'install', error: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleRemoveSkill(): Promise<void> {
  set(busyActionAtom, 'skill-remove');
  try {
    const res = await plugin.request('typwriter.removeWordSkill');
    if (res.status) set(statusAtom, res.status);
    set(skillDeployAtom, { ...res, action: 'remove' });
  } catch (err) {
    set(skillDeployAtom, { ok: false, action: 'remove', error: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('typwriter.state', (next) => {
      set(statusAtom, next);
    }),
    plugin.on('typwriter.installProgress', (event) => {
      if (!event.active) return finishInstall(event);
      if (!read(installAtom)) set(noticeAtom, null);
      set(installAtom, event);
    })
  );
  if (typeof on === 'function') {
    ctx.subscriptions.push(
      on('theme', ({ colorScheme }) => {
        void plugin.request('typwriter.setTheme', { colorScheme }).catch(() => {});
      })
    );
  }
  void refreshStatus();
}

const INSTALL_STAGES = {
  tinymist: {
    prepare: 'installPrepare', download: 'installDownloadTinymist',
    verify: 'installVerifyTinymist', extract: 'installExtractTinymist'
  },
  typst: {
    prepare: 'installPrepareTypst', download: 'installDownloadTypst',
    verify: 'installVerifyTypst', extract: 'installExtractTypst'
  }
} as const;

function InstallProgress(event: InstallProgressEvent) {
  const { phase, tool, received = 0, total = 0 } = event;
  if (phase === 'finished') return null;
  const label = tr(INSTALL_STAGES[tool ?? 'tinymist'][phase]);
  const cancelling = read(cancellingAtom);
  const percent = total > 0 ? event.percent ?? downloadPercent(received, total) : undefined;
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toLocaleString(resolvePanelLocale(env.locale), {
    minimumFractionDigits: 1, maximumFractionDigits: 1
  });
  const size = total > 0 ? `${mb(received)} / ${mb(total)} MB · ${percent}%` : `${mb(received)} MB`;
  return (
    <Stack gap="xs">
      {phase === 'download' ? (
        <Progress label={label} value={percent} />
      ) : (
        <Spinner label={label} />
      )}
      <Row gap="xs" wrap align="center" justify="between">
        {phase === 'download' ? <Text size="xs" muted>{size}</Text> : null}
        <Button size="sm" variant="outline" disabled={cancelling} onPress={handleCancelInstall}>
          {tr(cancelling ? 'btnCancelling' : 'btnCancelInstall')}
        </Button>
      </Row>
    </Stack>
  );
}

function InstallToolchainButton(busy: string | null, reinstall = false) {
  return (
    <Button
      variant={reinstall ? 'outline' : 'solid'}
      tone={reinstall ? 'neutral' : 'accent'}
      icon="download"
      disabled={busy !== null}
      onPress={handleInstallToolchain}
    >
      {reinstall ? tr('btnReinstallBinaries') : tr('btnInstallBinaries')}
    </Button>
  );
}

function WorkbenchTab(status: TypwriterStatus, busy: string | null) {
  const install = read(installAtom);
  const messages = TOOLCHAIN_MESSAGES[resolvePanelLocale(env.locale)];
  const compile = status.lastCompile;
  const agent = activeAgentLabel(status.activeAgent);
  const workspaces = status.orcaWorkspaces ?? [];
  const agents = status.installedAgents ?? [];
  const info: KeyValueItem[] = [
    {
      label: tr('kvWorkbenchUrl'),
      value: status.running ? `http://127.0.0.1:${status.port}` : tr('kvIdle'),
      tone: status.running ? 'success' : 'neutral',
      code: status.running
    },
    {
      label: tr('kvPaperRoot'),
      value: status.activeRoot ?? tr('kvNotBound'),
      tone: status.activeRoot ? 'neutral' : 'warning',
      code: Boolean(status.activeRoot)
    },
    {
      label: tr('kvEntryFile'),
      value: status.mainFile ?? tr('kvNoTyp'),
      code: Boolean(status.mainFile)
    }
  ];
  if (status.orcaWorkspaceBranch) {
    info.push({ label: tr('kvBranch'), value: status.orcaWorkspaceBranch, code: true });
  }
  if (agent) info.push({ label: tr('kvActiveAgent'), value: agent, tone: 'accent' });
  return (
    <Stack gap="md">
      {install ? (
        <Callout tone="neutral">{InstallProgress(install)}</Callout>
      ) : !status.toolchain.tinymist.available && busy !== 'install' ? (
        <Callout tone="warning" title={messages.title}>
          <Stack gap="sm">
            <Text size="sm">{messages.description}</Text>
            <Row gap="xs" wrap>
              {InstallToolchainButton(busy)}
              <Button variant="outline" icon="wrench" onPress={() => set(activeTabAtom, 'toolchain')}>
                {tr('tabToolchain')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      <Card title={tr('cardWorkbenchTitle')} description={tr('cardWorkbenchDesc')}>
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="open-external"
              disabled={busy !== null}
              onPress={handleOpenWorkbench}
            >
              {tr('btnOpenWorkbench')}
            </Button>
            {status.workbenchUrl ? (
              <Button variant="outline" icon="globe" disabled={busy !== null} onPress={handleOpenExternal}>
                {tr('btnExternalBrowser')}
              </Button>
            ) : null}
            {status.running ? (
              <Button variant="outline" tone="danger" icon="close" disabled={busy !== null} onPress={handleCloseWorkbench}>
                {tr('btnCloseWorkbench')}
              </Button>
            ) : null}
          </Row>
          <KeyValue items={info} />
          {agents.length > 0 ? (
            <Select
              label={tr('labelSelectAgent')}
              value={status.activeAgent?.provider ?? ''}
              options={agents.map((a) => ({
                value: a.id,
                label: a.default ? `${a.name}${tr('agentDefaultSuffix')}` : a.name
              }))}
              disabled={busy !== null}
              onChange={(v) => {
                if (v) void handleSelectAgent(v);
              }}
            />
          ) : null}
          <Row gap="xs" wrap>
            <Button variant="outline" size="sm" icon="refresh" disabled={busy !== null} onPress={handleSyncWorkspace}>
              {tr('btnSyncWorkspace')}
            </Button>
            <Button variant="ghost" size="sm" icon="folder" disabled={busy !== null} onPress={handlePickFolder}>
              {tr('btnBrowseFolder')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon="branch"
              disabled={busy !== null || !status.activeRoot}
              onPress={handleOpenOrcaDiff}
            >
              {tr('btnOrcaDiff')}
            </Button>
          </Row>
        </Stack>
      </Card>

      {workspaces.length > 0 ? (
        <Card title={tr('cardOrcaWorkspacesTitle')} description={tr('cardOrcaWorkspacesDesc')}>
          <List label={tr('cardOrcaWorkspacesTitle')}>
            {workspaces.map((w) => (
              <ListItem
                key={w.id}
                title={w.name}
                description={w.branch ? `${w.path} · ${w.branch}` : w.path}
                icon="folder"
                current={samePath(w.path, status.activeRoot)}
                disabled={busy !== null}
                onPress={() => void handleBindFolder(w.path)}
              />
            ))}
          </List>
        </Card>
      ) : null}

      <Card title={tr('cardBuildTitle')}>
        <Stack gap="sm">
          <Row gap="xs" align="center" justify="between">
            <Button
              variant="solid"
              tone="neutral"
              icon="play"
              disabled={busy !== null || !status.activeRoot}
              onPress={handleCompile}
            >
              {busy === 'compile' || status.compiling ? tr('btnCompiling') : tr('btnCompile')}
            </Button>
            {compile ? (
              <Badge tone={compile.ok ? 'success' : 'danger'}>
                {compile.ok ? `OK · ${compile.ms ?? 0}ms` : tr('badgeFailed')}
              </Badge>
            ) : null}
          </Row>
          {compile && compile.ok && compile.rel ? (
            <Text size="xs" muted>
              {tr('outputPrefix')}
              {compile.rel}
            </Text>
          ) : null}
          {compile && !compile.ok ? (
            <Callout tone="danger" title={compile.error ?? tr('compileErrorTitle')}>
              <Code block>{compile.detail ?? compile.error ?? 'Unknown error'}</Code>
            </Callout>
          ) : null}
        </Stack>
      </Card>

      {status.typFiles.length > 0 ? (
        <Card title={`${tr('cardFilesTitle')} (${status.typFiles.length})`}>
          <List label={tr('cardFilesTitle')}>
            {status.typFiles.slice(0, 12).map((f) => (
              <ListItem
                key={f}
                title={f}
                icon="file-text"
                current={f === status.mainFile}
                description={f === status.mainFile ? tr('mainEntryTag') : undefined}
              />
            ))}
          </List>
        </Card>
      ) : null}
    </Stack>
  );
}

function OutlineTab(status: TypwriterStatus, outline: OutlineResult | null, busy: string | null) {
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Text size="sm" weight="medium">
          {outline?.file ?? status.mainFile ?? tr('noFileSelected')}
        </Text>
        <Button size="sm" variant="outline" icon="refresh" disabled={busy !== null} onPress={refreshOutline}>
          {tr('btnScan')}
        </Button>
      </Row>

      {!outline ? (
        <EmptyState title={tr('emptyOutlineTitle')} description={tr('emptyOutlineDesc')} icon="book">
          <Button variant="solid" tone="accent" disabled={busy !== null} onPress={refreshOutline}>
            {tr('btnScanOutline')}
          </Button>
        </EmptyState>
      ) : !outline.ok ? (
        <Callout tone="warning" title={tr('outlineParseError')}>
          <Text size="xs">{outline.error ?? tr('noFileSelected')}</Text>
        </Callout>
      ) : (
        <Stack gap="sm">
          <KeyValue
            items={[
              { label: tr('kvHeadings'), value: outline.headings.length },
              { label: tr('kvLabels'), value: outline.labelsCount },
              { label: tr('kvCitations'), value: outline.citationsCount },
              { label: tr('kvFigures'), value: outline.figuresCount }
            ]}
          />
          <Separator />
          {outline.headings.length === 0 ? (
            <Text muted size="xs">
              {tr('noHeadingsFound')}
            </Text>
          ) : (
            <List label={tr('kvHeadings')}>
              {outline.headings.slice(0, 40).map((h) => (
                <ListItem
                  key={`${h.line}:${h.title}`}
                  title={`${'· '.repeat(Math.max(0, h.level - 1))}${h.title}`}
                  description={`L${h.line}${h.label ? ` · <${h.label}>` : ''}`}
                  icon="file-text"
                />
              ))}
            </List>
          )}
        </Stack>
      )}
    </Stack>
  );
}

function toolchainValue({ available, version, source }: ToolchainItem, missing: PanelMessageKey): string {
  if (!available) return tr(missing);
  const label = version ?? tr('availableFallback');
  if (source !== 'managed' && source !== 'user' && source !== 'path') return label;
  return `${label} · ${TOOLCHAIN_MESSAGES[resolvePanelLocale(env.locale)][source]}`;
}

function ToolchainTab(
  status: TypwriterStatus,
  doctor: WordDoctorResult | null,
  skillRes: DeploySkillResult | null,
  busy: string | null
) {
  const { tinymist, typst, l2wordBundled } = status.toolchain;
  const { mcpConfig } = status;
  const install = read(installAtom);
  const skillInstalled = Boolean(status.wordSkillInstalled);
  return (
    <Stack gap="md">
      <Card title={tr('cardTypstTitle')} description={tr('cardTypstDesc')}>
        <Stack gap="sm">
          <KeyValue
            items={[
              {
                label: tr('kvTinymist'),
                value: toolchainValue(tinymist, 'missing'),
                tone: tinymist.available ? 'success' : 'danger'
              },
              {
                label: tr('kvTypstCli'),
                value: toolchainValue(typst, tinymist.available ? 'missingFallbackTinymist' : 'missing'),
                tone: typst.available ? 'success' : 'warning'
              }
            ]}
          />
          {install ? InstallProgress(install) : InstallToolchainButton(busy, tinymist.available)}
        </Stack>
      </Card>

      <Card title={tr('cardWordTitle')} description={tr('cardWordDesc')}>
        <Stack gap="sm">
          <KeyValue
            items={[
              {
                label: tr('kvL2Word'),
                value: l2wordBundled ? tr('kvBundledMit') : tr('kvMissing'),
                tone: l2wordBundled ? 'success' : 'danger'
              },
              {
                label: tr('kvGlobalSkill'),
                value: skillInstalled ? tr('kvSkillInstalled') : tr('kvSkillOptional'),
                tone: skillInstalled ? 'success' : 'neutral'
              }
            ]}
          />
          <Text size="xs" muted>~/.agents/skills/l2word-typst</Text>
          <Row gap="xs" wrap>
            <Button size="sm" variant="outline" icon="wrench" disabled={busy !== null} onPress={handleWordDoctor}>
              {busy === 'doctor' ? tr('btnChecking') : tr('btnRunDoctor')}
            </Button>
            {skillInstalled ? (
              <Button size="sm" variant="ghost" icon="trash" disabled={busy !== null} onPress={handleRemoveSkill}>
                {tr('btnRemoveSkill')}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" icon="package" disabled={busy !== null} onPress={handleDeploySkill}>
                {tr('btnInstallSkill')}
              </Button>
            )}
          </Row>
          {doctor ? WordDoctorView(doctor) : null}
          {skillRes ? (
            <Callout
              tone={skillRes.ok ? 'success' : 'danger'}
              title={
                skillRes.ok
                  ? skillRes.action === 'remove'
                    ? tr('skillRemovedTitle')
                    : tr('skillInstalledTitle')
                  : tr('skillFailedTitle')
              }
            >
              <Text size="xs">{skillRes.message ?? skillRes.error ?? skillRes.path ?? ''}</Text>
            </Callout>
          ) : null}
        </Stack>
      </Card>

      {mcpConfig !== undefined ? (
        <Collapsible title={tr('mcpTitle')}>
          {mcpConfig ? (
            <Stack gap="sm">
              <Text size="xs" muted>{tr('mcpSetup')}</Text>
              <Input label={tr('mcpCommand')} value={mcpConfig.command} />
              <Input label={tr('mcpArgument')} value={mcpConfig.args[0]} />
              <Textarea
                label={tr('mcpCopyJson')}
                rows={6}
                value={JSON.stringify({ mcpServers: { typwriter: mcpConfig } }, null, 2)}
              />
            </Stack>
          ) : (
            <Text size="xs">{tr('mcpNodeMissing')}</Text>
          )}
        </Collapsible>
      ) : null}
    </Stack>
  );
}

export default function Panel() {
  const status = read(statusAtom);
  const tab = read(activeTabAtom);
  const busy = read(installAtom) ? 'install' : read(busyActionAtom);
  const notice = read(noticeAtom);
  const outline = read(outlineAtom);
  const doctor = read(doctorAtom);
  const skillRes = read(skillDeployAtom);

  if (!status) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label={tr('loadingSpinner')} />
          <Text muted size="sm">
            {tr('connecting')}
          </Text>
        </Row>
      </Stack>
    );
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{tr('heading')}</Heading>
        <Badge tone={status.running ? 'success' : 'neutral'}>
          {status.running ? tr('badgeLive') : tr('badgeReady')}
        </Badge>
      </Row>

      {notice ? (
        <Callout tone={notice.tone} title={notice.title}>
          <Text size="xs">{notice.text}</Text>
        </Callout>
      ) : null}

      <Tabs label={tr('heading')} value={tab} onChange={(v) => set(activeTabAtom, v)}>
        <Tab value="workbench" label={tr('tabWorkbench')} icon="file-text">
          {WorkbenchTab(status, busy)}
        </Tab>
        <Tab value="outline" label={tr('tabOutline')} icon="book">
          {OutlineTab(status, outline, busy)}
        </Tab>
        <Tab value="toolchain" label={tr('tabToolchain')} icon="wrench">
          {ToolchainTab(status, doctor, skillRes, busy)}
        </Tab>
      </Tabs>
    </Stack>
  );
}
