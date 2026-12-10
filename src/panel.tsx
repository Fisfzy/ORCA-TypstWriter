// Orca native Components sidebar panel for Typwriter.
// Controls the loopback Typwriter workbench, workspace binding, Typst compilation,
// outline inspection, and toolchain / Word (MathType) setup.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca';
import type {
  CompileResult,
  DeploySkillResult,
  OutlineResult,
  TypwriterStatus,
  WordDoctorResult
} from './protocol';

const statusAtom = atom<TypwriterStatus | null>(null);
const activeTabAtom = atom('tab', 'workbench', { persist: 'plugin' });
const busyActionAtom = atom<string | null>(null);
const noticeAtom = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(null);
const outlineAtom = atom<OutlineResult | null>(null);
const doctorAtom = atom<WordDoctorResult | null>(null);
const skillDeployAtom = atom<DeploySkillResult | null>(null);

async function refreshStatus(): Promise<void> {
  try {
    const s = await plugin.request('typwriter.status');
    set(statusAtom, s);
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: `Failed to reach Typwriter worker: ${String((err as Error)?.message || err)}` });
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
        text: res.reused ? 'Focused existing Typwriter tab in Orca.' : 'Opened Typwriter workbench in Orca browser tab.'
      });
    } else if (res.url) {
      set(noticeAtom, {
        tone: 'warning',
        text: `Server ready at ${res.url}. Could not open Orca tab automatically (${res.error ?? 'use External Browser'}).`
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

async function handleSyncWorkspace(): Promise<void> {
  set(busyActionAtom, 'sync');
  set(noticeAtom, null);
  try {
    const s = await plugin.request('typwriter.syncWorkspace');
    set(statusAtom, s);
    set(noticeAtom, {
      tone: s.activeRoot ? 'success' : 'warning',
      text: s.activeRoot ? `Bound workspace: ${s.activeRoot}` : 'No focused Orca workspace path found.'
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
      set(noticeAtom, { tone: 'success', text: `Selected folder: ${res.picked}` });
    }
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
      set(noticeAtom, { tone: 'success', text: `Compiled ${c.main ?? 'paper'} -> ${c.rel ?? 'PDF'} (${c.ms ?? 0}ms)` });
    } else {
      set(noticeAtom, { tone: 'danger', text: c.detail || c.error || 'Compilation failed.' });
    }
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

async function handleInstallToolchain(): Promise<void> {
  set(busyActionAtom, 'install');
  set(noticeAtom, { tone: 'neutral', text: 'Downloading Tinymist & Typst into ~/.orca-typwriter/bin…' });
  try {
    const res = await plugin.request('typwriter.installToolchain', undefined, { timeoutMs: 120000 });
    set(statusAtom, res.status);
    set(noticeAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.ok ? 'Tinymist & Typst installed successfully.' : `Install failed: ${res.error ?? 'unknown error'}`
    });
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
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
    set(skillDeployAtom, res);
  } catch (err) {
    set(skillDeployAtom, { ok: false, error: String((err as Error)?.message || err) });
  } finally {
    set(busyActionAtom, null);
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('typwriter.state', (next) => {
      set(statusAtom, next);
    })
  );
  void refreshStatus();
}

function WorkbenchTab(status: TypwriterStatus, busy: string | null) {
  const compile = status.lastCompile;
  return (
    <Stack gap="md">
      <Card title="Paper Workbench" description="Full 3-column WYSIWYG + live tinymist preview inside Orca.">
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="open-external"
              disabled={busy !== null}
              onPress={handleOpenWorkbench}
            >
              Open Workbench
            </Button>
            {status.workbenchUrl ? (
              <Button variant="outline" icon="globe" disabled={busy !== null} onPress={handleOpenExternal}>
                Browser
              </Button>
            ) : null}
          </Row>
          <KeyValue
            items={[
              {
                label: 'Workbench URL',
                value: status.running ? `http://127.0.0.1:${status.port}` : 'Idle (starts on open)',
                tone: status.running ? 'success' : 'neutral',
                code: status.running
              },
              {
                label: 'Paper Root',
                value: status.activeRoot ?? 'Not bound',
                tone: status.activeRoot ? 'neutral' : 'warning',
                code: Boolean(status.activeRoot)
              },
              {
                label: 'Entry File',
                value: status.mainFile ?? 'No .typ detected',
                code: Boolean(status.mainFile)
              }
            ]}
          />
          <Row gap="xs" wrap>
            <Button variant="outline" size="sm" icon="refresh" disabled={busy !== null} onPress={handleSyncWorkspace}>
              Sync Orca Workspace
            </Button>
            <Button variant="ghost" size="sm" icon="folder" disabled={busy !== null} onPress={handlePickFolder}>
              Browse Folder
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="Build & Diagnostics">
        <Stack gap="sm">
          <Row gap="xs" align="center" justify="between">
            <Button
              variant="solid"
              tone="neutral"
              icon="play"
              disabled={busy !== null || !status.activeRoot}
              onPress={handleCompile}
            >
              {busy === 'compile' || status.compiling ? 'Compiling…' : 'Compile Paper'}
            </Button>
            {compile ? (
              <Badge tone={compile.ok ? 'success' : 'danger'}>
                {compile.ok ? `OK · ${compile.ms ?? 0}ms` : 'Failed'}
              </Badge>
            ) : null}
          </Row>
          {compile && compile.ok && compile.rel ? (
            <Text size="xs" muted>
              Output: {compile.rel}
            </Text>
          ) : null}
          {compile && !compile.ok ? (
            <Callout tone="danger" title={compile.error ?? 'Compile error'}>
              <Code block>{compile.detail ?? compile.error ?? 'Unknown error'}</Code>
            </Callout>
          ) : null}
        </Stack>
      </Card>

      {status.typFiles.length > 0 ? (
        <Card title={`Typst Files (${status.typFiles.length})`}>
          <List label="Typst files">
            {status.typFiles.slice(0, 12).map((f) => (
              <ListItem
                key={f}
                title={f}
                icon="file-text"
                current={f === status.mainFile}
                description={f === status.mainFile ? 'Main entry' : undefined}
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
          {outline?.file ?? status.mainFile ?? 'No .typ file selected'}
        </Text>
        <Button size="sm" variant="outline" icon="refresh" disabled={busy !== null} onPress={refreshOutline}>
          Scan
        </Button>
      </Row>

      {!outline ? (
        <EmptyState
          title="Outline not scanned yet"
          description="Scan the active .typ entry to inspect headings, labels, citations, and figures."
          icon="book"
        >
          <Button variant="solid" tone="accent" disabled={busy !== null} onPress={refreshOutline}>
            Scan Outline
          </Button>
        </EmptyState>
      ) : !outline.ok ? (
        <Callout tone="warning" title="Could not parse outline">
          <Text size="xs">{outline.error ?? 'No active .typ file.'}</Text>
        </Callout>
      ) : (
        <Stack gap="sm">
          <KeyValue
            items={[
              { label: 'Headings', value: outline.headings.length },
              { label: 'Labels', value: outline.labelsCount },
              { label: 'Citations', value: outline.citationsCount },
              { label: 'Figures', value: outline.figuresCount }
            ]}
          />
          <Separator />
          {outline.headings.length === 0 ? (
            <Text muted size="xs">
              No headings found in {outline.file}.
            </Text>
          ) : (
            <List label="Document headings">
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

function ToolchainTab(
  status: TypwriterStatus,
  doctor: WordDoctorResult | null,
  skillRes: DeploySkillResult | null,
  busy: string | null
) {
  const { tinymist, typst, l2wordBundled } = status.toolchain;
  return (
    <Stack gap="md">
      <Card title="Typst & Tinymist" description="Required for live preview, LSP diagnostics, and PDF export.">
        <Stack gap="sm">
          <KeyValue
            items={[
              {
                label: 'Tinymist',
                value: tinymist.available ? (tinymist.version ?? 'Available') : 'Missing',
                tone: tinymist.available ? 'success' : 'danger'
              },
              {
                label: 'Typst CLI',
                value: typst.available ? (typst.version ?? 'Available') : 'Missing (falls back to tinymist)',
                tone: typst.available ? 'success' : 'warning'
              }
            ]}
          />
          <Button
            variant={tinymist.available ? 'outline' : 'solid'}
            tone={tinymist.available ? 'neutral' : 'accent'}
            icon="download"
            disabled={busy !== null}
            onPress={handleInstallToolchain}
          >
            {busy === 'install' ? 'Installing…' : tinymist.available ? 'Reinstall / Update Binaries' : 'Install Tinymist & Typst'}
          </Button>
        </Stack>
      </Card>

      <Card
        title="Word Export (MathType / L2Word)"
        description="Convert .typ papers to .docx with editable Equation.DSMT4 objects and zero OMML."
      >
        <Stack gap="sm">
          <KeyValue
            items={[
              {
                label: 'L2Word Bundle',
                value: l2wordBundled ? 'Bundled (MIT)' : 'Missing',
                tone: l2wordBundled ? 'success' : 'danger'
              }
            ]}
          />
          <Row gap="xs" wrap>
            <Button size="sm" variant="outline" icon="wrench" disabled={busy !== null} onPress={handleWordDoctor}>
              {busy === 'doctor' ? 'Checking…' : 'Run Doctor'}
            </Button>
            <Button size="sm" variant="ghost" icon="package" disabled={busy !== null} onPress={handleDeploySkill}>
              Install Agent Skill
            </Button>
          </Row>
          {doctor ? (
            <Callout
              tone={doctor.ok && !doctor.blocked ? 'success' : 'warning'}
              title={doctor.ok && !doctor.blocked ? 'Word + MathType ready' : 'Environment check reported issues'}
            >
              <Text size="xs">
                {doctor.error ?? (doctor.blocked ? 'Some dependencies are missing; check report details.' : 'All checks passed.')}
              </Text>
            </Callout>
          ) : null}
          {skillRes ? (
            <Callout tone={skillRes.ok ? 'success' : 'danger'} title={skillRes.ok ? 'Skill deployed' : 'Deploy failed'}>
              <Text size="xs">{skillRes.message ?? skillRes.error ?? skillRes.path ?? ''}</Text>
            </Callout>
          ) : null}
        </Stack>
      </Card>
    </Stack>
  );
}

export default function Panel() {
  const status = read(statusAtom);
  const tab = read(activeTabAtom);
  const busy = read(busyActionAtom);
  const notice = read(noticeAtom);
  const outline = read(outlineAtom);
  const doctor = read(doctorAtom);
  const skillRes = read(skillDeployAtom);

  if (!status) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="Loading Typwriter" />
          <Text muted size="sm">
            Connecting to Typwriter worker…
          </Text>
        </Row>
      </Stack>
    );
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Typwriter</Heading>
        <Badge tone={status.running ? 'success' : 'neutral'}>{status.running ? 'Live' : 'Ready'}</Badge>
      </Row>

      {notice ? (
        <Callout tone={notice.tone}>
          <Text size="xs">{notice.text}</Text>
        </Callout>
      ) : null}

      <Tabs label="Typwriter sections" value={tab} onChange={(v) => set(activeTabAtom, v)}>
        <Tab value="workbench" label="Workbench" icon="file-text">
          {WorkbenchTab(status, busy)}
        </Tab>
        <Tab value="outline" label="Outline" icon="book">
          {OutlineTab(status, outline, busy)}
        </Tab>
        <Tab value="toolchain" label="Toolchain" icon="wrench">
          {ToolchainTab(status, doctor, skillRes, busy)}
        </Tab>
      </Tabs>
    </Stack>
  );
}
