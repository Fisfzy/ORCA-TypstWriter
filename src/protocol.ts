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
  mainFile: string | null
  typFiles: string[]
  compiling: boolean
  lastCompile: CompileResult | null
  toolchain: {
    tinymist: ToolchainItem
    typst: ToolchainItem
    l2wordBundled: boolean
  }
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

declare module 'orca' {
  interface PluginRequests {
    'typwriter.status': { input?: { locale?: string; theme?: 'light' | 'dark' }; output: TypwriterStatus }
    'typwriter.setLocale': { input: { locale: string }; output: { ok: boolean; locale: string } }
    'typwriter.setTheme': { input: { colorScheme: 'light' | 'dark' }; output: { ok: boolean; colorScheme: 'light' | 'dark' } }
    'typwriter.openWorkbench': { input?: { root?: string }; output: OpenWorkbenchResult }
    'typwriter.syncWorkspace': { output: TypwriterStatus }
    'typwriter.bindFolder': { input: { path: string }; output: TypwriterStatus }
    'typwriter.pickFolder': { output: { picked: string | null; status: TypwriterStatus } }
    'typwriter.compile': { input?: { file?: string }; output: { compile: CompileResult; status: TypwriterStatus } }
    'typwriter.outline': { input?: { file?: string }; output: OutlineResult }
    'typwriter.installToolchain': { output: { ok: boolean; error?: string; status: TypwriterStatus } }
    'typwriter.wordDoctor': { output: WordDoctorResult }
    'typwriter.deployWordSkill': { output: DeploySkillResult }
    'typwriter.removeWordSkill': { output: DeploySkillResult }
    'typwriter.selectAgent': { input: { provider: string; model?: string | null }; output: TypwriterStatus }
  }
  interface PluginPanelEvents {
    'typwriter.state': TypwriterStatus
  }
}
