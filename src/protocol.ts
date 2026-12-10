// Shared panel <-> worker RPC & event contract for Typwriter in Orca.
export {}

export type ToolchainItem = {
  available: boolean
  path: string | null
  source?: string | null
  version: string | null
}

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
  path?: string
  message?: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'typwriter.status': { output: TypwriterStatus }
    'typwriter.openWorkbench': { input?: { root?: string }; output: OpenWorkbenchResult }
    'typwriter.syncWorkspace': { output: TypwriterStatus }
    'typwriter.pickFolder': { output: { picked: string | null; status: TypwriterStatus } }
    'typwriter.compile': { input?: { file?: string }; output: { compile: CompileResult; status: TypwriterStatus } }
    'typwriter.outline': { input?: { file?: string }; output: OutlineResult }
    'typwriter.installToolchain': { output: { ok: boolean; error?: string; status: TypwriterStatus } }
    'typwriter.wordDoctor': { output: WordDoctorResult }
    'typwriter.deployWordSkill': { output: DeploySkillResult }
  }
  interface PluginPanelEvents {
    'typwriter.state': TypwriterStatus
  }
}
