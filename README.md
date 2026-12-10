# Typwriter for Orca (`ORCA-TypstWriter`)

**Typwriter** is a full academic Typst paper-writing workbench ported from [dsh-typwriter](https://github.com/Fisfzy/dsh-typwriter) to **Orca**.

## Features

- **Full 3-Column Typst Workbench**: ProseMirror WYSIWYG + source editing, live `tinymist` SVG/WebSocket preview with bidirectional source-to-preview jump, PDF export, and file tree — served on a fixed local address **`http://127.0.0.1:24780`** (configurable via `serverPort`, auto-fallback if occupied) by Orca's persistent `trusted-worker` and opened directly inside Orca's embedded browser tab (`Mod+Shift+Y` or Status Bar `Typwriter`). Because the origin stays fixed, Typwriter's UI layout, theme, and pinned Orca browser tabs persist across restarts.
- **Native Orca Sidebar Control Panel**: Built with Orca declarative Components (`ui: "components"`):
  - One-click **Open Workbench** (Orca embedded tab or external browser)
  - Automatic & manual **Orca Workspace Sync** (`workspace.changed`)
  - One-click **Compile Paper** with inline diagnostics
  - **Document Outline** (headings, labels, citations, figures)
  - **Toolchain Manager** (`tinymist` + `typst` on-demand installer into `~/.orca-typwriter/bin`) and **Word MathType (L2Word)** environment doctor + Agent skill deployer (`~/.agents/skills/l2word-typst`)
- **Typst Editor Support**: `.typ` TextMate syntax highlighting (`contributes.syntaxes`) and **New Typst Paper** template (`contributes.newFiles`).
- **Agent MCP Server**: Exposes `typwriter_status`, `typwriter_open_project`, `typwriter_compile`, `typwriter_export`, and `typwriter_outline` to Orca agents via `contributes.mcpServers`.

## Installation in Orca

```bash
# Install directly from GitHub
orca plugin install Fisfzy/ORCA-TypstWriter --json
# Follow the printed --approve <fingerprint> command to grant trusted-worker access
```

Or load a local checkout for development:

```bash
orca plugin dev load /path/to/typwriter-orca --json
```

## Toolchain (`tinymist` & `typst`)

To keep the plugin bundle well below Orca's 50 MiB limit (~23.5 MiB), `tinymist` and `typst` binaries are **not** committed to the repository.

Typwriter resolves them automatically in this order:
1. Custom directory configured in Orca Settings → Plugins → Typwriter (`toolchainBinDir`)
2. Managed directory `~/.orca-typwriter/bin` (click **Install Tinymist & Typst** in the Toolchain tab to download official releases automatically)
3. System `PATH`

## Keeping in Sync with `dsh-typwriter`

This repository is completely isolated from `dsh-typwriter` and never writes back to it. To pull updated frontend/host assets one-way from a sibling `../dsh-typwriter` checkout:

```bash
npm run sync:dsh
```

## Validation & Tests

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License & Attribution

- Licensed under **AGPL-3.0-or-later** (see [LICENSE](./LICENSE) and [NOTICE](./NOTICE)).
- Derived from [Texpile](https://github.com/texpile/texpile) (AGPL-3.0). Complete Corresponding Source for the modified frontend is published at [Fisfzy/dsh-typwriter](https://github.com/Fisfzy/dsh-typwriter).
- `vendor/L2Word/` is licensed under the MIT License (see `vendor/L2Word/LICENSE`).
