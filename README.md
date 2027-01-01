# Typwriter for Orca (`ORCA-TypstWriter`)

**Agent-friendly Typst academic paper-writing workbench for Orca** — combining Markdown-level visual editing, real-time `tinymist` preview, native Orca Agent co-authoring, and zero-OMML Microsoft Word (MathType) export in a single local workspace.

> **基于 Typst 的 Agent 友好高效论文写作台**：支持实时预览与 Markdown 级可视化文档修改、Orca Agent 深度协同编写、一键切换工作区，以及零 OMML 的原生 MathType Word 导出。

---

## Why Typwriter?

- **Markdown-Level Visual + Source Editing**: Switch seamlessly between ProseMirror WYSIWYG visual blocks (headings, math equations, tables, figures, citations, cross-references) and raw `.typ` source with full TextMate syntax highlighting.
- **Instant `tinymist` Live Preview & PDF Export**: Sub-second incremental compilation with bidirectional source-to-preview jump and inline diagnostics — served on a fixed local origin (`http://127.0.0.1:24780`, configurable via `serverPort`) so your Orca browser tab, theme, and layout persist across restarts.
- **Native Orca Agent Co-Authoring**:
  - Works directly with your installed Orca agents (`Claude`, `Codex`, `Antigravity`, `ZCode`) for region-targeted paper edits (`[AG-EDIT]`), literature checks, and LaTeX/Typst refactoring.
  - **Selection edits in a throwaway agent**: each preview box-select or visual selection you hand to the AI starts its own short-lived Orca terminal agent in the paper folder's workspace, with the model you pick under **Preferences › AI › Selection edits** (or the panel's current one). When it finishes you **Keep** or **Revert** the change, and the agent is closed for good — its terminal and process end, so nothing piles up in Orca and your ongoing chat is untouched.
  - Includes an **optional standalone MCP server** with `typwriter_status`, `typwriter_open_project`, `typwriter_compile`, `typwriter_export`, `typwriter_outline`, `typwriter_word_doctor`, `typwriter_word_audit_tex`, and `typwriter_word_guide`.
- **Zero-OMML Word (`.docx`) Export with Native MathType**: Bundles [L2Word](https://github.com/Fisfzy/dsh-typwriter) (MIT) to convert `.typ` / `.tex` papers into journal-ready Microsoft Word documents with double-click-editable `Equation.DSMT4` MathType objects.
- **Native Orca Sidebar & Multi-Language UI**:
  - One-click **Open Workbench** (`Mod+Shift+Y` or Status Bar `Typwriter`), one-click **Orca Workspaces / Worktrees** binding, **Compile Paper**, **Document Outline** (headings, labels, citations, figures), and **Toolchain Manager**.
  - Automatically follows Orca's UI language (`zh-Hans`, `zh-Hant`, `en`, `de`, `pt-BR`).

---

## Installation in Orca

```bash
# Install from GitHub
orca plugin install Fisfzy/ORCA-TypstWriter --json
# Follow the printed --approve <fingerprint> command to grant trusted-worker access
```

Or load a local checkout for development:

```bash
orca plugin dev load /path/to/typwriter-orca --json
```

---

## Toolchain (`tinymist` & `typst`)

To keep the plugin bundle lightweight and well below Orca's 50 MiB limit (~23.5 MiB), `tinymist` and `typst` binaries are **not** bundled in this repository.

Typwriter resolves them automatically in this order:
1. Custom directory in Orca Settings → Plugins → Typwriter (`toolchainBinDir`)
2. Managed directory `~/.orca-typwriter/bin` — click **Install Tinymist & Typst** in the Toolchain tab to download official GitHub releases with **mandatory pinned SHA-256 verification** before extraction
3. System `PATH`

### Optional MCP setup

Enabling Typwriter leaves Orca’s MCP configuration unchanged. To use the tools, open **Typwriter → Toolchain → MCP setup (optional)**. In **Orca Settings → MCP servers**, add a command server named `typwriter`. Copy the displayed absolute Node.js path into the command field and the full `src/mcp/server.mjs` path as a single argument, even if it contains spaces. The panel also provides selectable JSON with both paths.

These paths work from any workspace. If you move the plugin or change your Node.js installation, refresh the paths in Settings using the panel.

---

## Security & Permissions Transparency

Typwriter runs as a `trusted-worker` plugin to host `tinymist`, `typst`, and the local workbench server:

- **Authenticated Loopback Server**: Every worker session generates a fresh 256-bit cryptographically random bearer token (`X-Typwriter-Token` / `Authorization: Bearer` / `HttpOnly; SameSite=Strict` cookie). All API endpoints enforce strict `Host: 127.0.0.1:<port>`, same-origin `Origin`, and `Content-Type: application/json` checks.
- **Workspace Boundary Confinement**: All `fs:*` file reads, writes, renames, and deletes are confined to the active/claimed paper workspace root(s) via `realpath` boundary verification.
- **Verified Binary Downloads**: Official `tinymist v0.15.12` and `typst v0.15.1` release archives are verified against pinned SHA-256 digests prior to extraction or execution; mismatched archives are deleted immediately.
- **Opt-in Global Skill**: The optional `typwriter` MCP server provides the Word export checks and guide independently of the global skill. You can install or remove the standalone agent skill at `~/.agents/skills/l2word-typst` from the **Toolchain** tab.

---

## Reproducibility & Upstream Sync

- The prebuilt frontend in `app/` is synced one-way from [Fisfzy/dsh-typwriter](https://github.com/Fisfzy/dsh-typwriter).
- Exact pinned upstream commit SHA, build commands, and WASM SHA-256 fingerprints are recorded in [UPSTREAM.json](./UPSTREAM.json).
- To pull updated upstream assets locally from a sibling checkout without writing back: `npm run sync:dsh`.

---

## Validation & Tests

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

---

## License & Attribution

- Licensed under **AGPL-3.0-or-later** (see [LICENSE](./LICENSE) and [NOTICE](./NOTICE)).
- Derived from [Texpile](https://github.com/texpile/texpile) (AGPL-3.0). Complete Corresponding Source for the modified frontend is published at [Fisfzy/dsh-typwriter](https://github.com/Fisfzy/dsh-typwriter).
- `vendor/L2Word/` is licensed under the MIT License (see `vendor/L2Word/LICENSE`).
