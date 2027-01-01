// Shared panel <-> worker RPC & event contract for Typwriter in Orca.
export {}

export type ToolchainItem = {
  available: boolean
  path: string | null
  source?: string | null
  version: string | null
}

/** An Orca workspace (folder or worktree) that Typwriter can be bound to in one click. */
export type OrcaWorkspaceInfo = {
  id: string
  name: string
  path: string
  kind: string
  /** The worktree's branch as Orca lists it; `null` for a folder workspace or a detached worktree. */
  branch?: string | null
}

/** The model the active Orca agent session runs on; `null` while nothing is selected. */
export type ActiveAgentInfo = {
  provider: string | null
  model: string | null
  reasoningEffort: string | null
}

export type InstalledAgentInfo = { id: string; name: string; default?: boolean };

export type TypwriterStatus = {
  running: boolean
  port: number
  workbenchUrl: string | null
  activeRoot: string | null
  orcaWorkspacePath: string | null
  orcaWorkspaceName: string | null
  /** Branch of the focused Orca workspace (worktree); optional, a worker that predates it never sends it. */
  orcaWorkspaceBranch?: string | null
  mainFile: string | null
  typFiles: string[]
  compiling: boolean
  lastCompile: CompileResult | null
  toolchain: {
    tinymist: ToolchainItem
    typst: ToolchainItem
    l2wordBundled: boolean
  }
  /** Manual stdio setup only. Null when the worker cannot locate Node.js. */
  mcpConfig?: { command: string; args: [string] } | null
  /** Optional: a worker that predates them simply never sends them. */
  orcaWorkspaces?: OrcaWorkspaceInfo[]
  activeAgent?: ActiveAgentInfo
  /** Agent CLIs Orca has installed, the choices of the sidebar agent switcher; empty when none is. */
  installedAgents?: InstalledAgentInfo[]
  /** Whether the optional ~/.agents/skills/l2word-typst global skill is installed. */
  wordSkillInstalled?: boolean
  /** Current normalized locale tracked by the worker/host. */
  locale?: string
  /** Current Orca color scheme tracked by the worker/host. */
  theme?: 'light' | 'dark'
}

export type OpenWorkbenchResult = {
  ok: boolean
  reused?: boolean
  url: string | null
  pageId?: string | null
  error?: string
}

export type CompileResult = {
  ok: boolean
  pdf?: string
  rel?: string
  main?: string
  ms?: number
  error?: string
  detail?: string
}

export type InstallOutcome = {
  ok: boolean
  error?: string
  reason?: string
  version?: string
  typstVersion?: string
}

export type InstallProgressEvent = Partial<InstallOutcome> & {
  active: boolean
  phase: 'prepare' | 'download' | 'verify' | 'extract' | 'finished'
  tool?: 'tinymist' | 'typst'
  received?: number
  total?: number
  percent?: number
}

export type InstallToolchainResult = InstallOutcome & { status: TypwriterStatus }

export function downloadPercent(received = 0, total = 0): number | undefined {
  return total > 0 ? Math.max(0, Math.min(100, Math.round(received / total * 100))) : undefined;
}

export type OutlineHeading = {
  line: number
  level: number
  title: string
  label: string | null
}

export type OutlineResult = {
  ok: boolean
  file: string | null
  headings: OutlineHeading[]
  labelsCount: number
  citationsCount: number
  figuresCount: number
  error?: string
}

export type WordDoctorResult = {
  ok: boolean
  platform?: string
  platformSupported?: boolean
  platformNote?: string
  vendorDir?: string
  localTools?: { python: boolean; pandoc: boolean }
  blocked?: boolean
  error?: string
  report?: Record<string, unknown>
}

export type DeploySkillResult = {
  ok: boolean
  action?: 'install' | 'remove'
  removed?: boolean
  path?: string
  message?: string
  error?: string
  status?: TypwriterStatus
}

/** Outcome of handing something over to Orca's own UI (its diff tab, its Source Control sidebar). */
export type OrcaActionResult = {
  ok: boolean
  error?: string
  /** Host error code when Orca refused (`capability_denied`, `unavailable`, ...). */
  code?: string
}

declare module 'orca' {
  interface PluginRequests {
    'typwriter.status': { input?: { locale?: string; theme?: 'light' | 'dark' }; output: TypwriterStatus }
    'typwriter.setLocale': { input: { locale: string }; output: { ok: boolean; locale: string } }
    'typwriter.setTheme': { input: { colorScheme: 'light' | 'dark' }; output: { ok: boolean; colorScheme: 'light' | 'dark' } }
    'typwriter.openWorkbench': { input?: { root?: string }; output: OpenWorkbenchResult }
    /**
     * Closes the workbench's Orca tabs and stops its loopback server. `status` is the idle status
     * after the stop; `error` names a tab Orca would not close, which does not keep `ok` down.
     */
    'typwriter.closeWorkbench': { output: { ok: boolean; closedTabs: number; status: TypwriterStatus; error?: string } }
    'typwriter.syncWorkspace': { output: TypwriterStatus }
    'typwriter.bindFolder': { input: { path: string }; output: TypwriterStatus }
    'typwriter.pickFolder': { output: { picked: string | null; status: TypwriterStatus } }
    'typwriter.compile': { input?: { file?: string }; output: { compile: CompileResult; status: TypwriterStatus } }
    'typwriter.outline': { input?: { file?: string }; output: OutlineResult }
    /** A slow install can outlive Orca's 120 s request limit. Rejoin the same job until it settles. */
    'typwriter.installToolchain': {
      input: { waitFor: number } | undefined
      output: InstallToolchainResult | { pending: number }
    }
    'typwriter.cancelInstallToolchain': { output: { ok: true } }
    'typwriter.wordDoctor': { output: WordDoctorResult }
    'typwriter.deployWordSkill': { output: DeploySkillResult }
    'typwriter.removeWordSkill': { output: DeploySkillResult }
    'typwriter.selectAgent': { input: { provider: string; model?: string | null }; output: TypwriterStatus }
    /** Opens git changes in Orca's native diff tab: one file (absolute, or relative to the bound folder) or all of them. */
    'typwriter.openOrcaDiff': { input?: { file?: string }; output: OrcaActionResult }
    /** Toggles Orca's Source Control sidebar (`commands.run`), when this Orca lets the plugin do so. */
    'typwriter.openSourceControl': { output: OrcaActionResult }
  }
  interface PluginPanelEvents {
    'typwriter.state': TypwriterStatus
    'typwriter.installProgress': InstallProgressEvent
  }
}
