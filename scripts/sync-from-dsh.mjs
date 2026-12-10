#!/usr/bin/env node
/**
 * One-way read-only sync from ../dsh-typwriter (and ../../publish for LICENSE & icon)
 * into this standalone Orca plugin directory.
 *
 * NEVER modifies anything in ../dsh-typwriter or ../../publish.
 * Excludes bin/ (Orca enforces a 50 MiB plugin bundle limit; tinymist/typst are
 * resolved from PATH, ~/.orca-typwriter/bin, or downloaded on demand).
 */
import { copyFile, cp, mkdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ORCA_ROOT = resolve(HERE, '..');
const DSH_ROOT = resolve(process.env.DSH_TYPWRITER_DIR || join(ORCA_ROOT, '..', 'dsh-typwriter'));
const PUBLISH_ROOT = resolve(process.env.TYPWRITER_PUBLISH_DIR || join(ORCA_ROOT, '..', '..', 'publish'));

/** Host modules copied verbatim from dsh-typwriter (Orca owns state.js & dialog.js) */
const HOST_FILES = [
  'acp.js',
  'agentlist.js',
  'fsops.js',
  'host-build.js',
  'log.js',
  'lsp.js',
  'mcplist.js',
  'permissions.js',
  'previewPage.js',
  'previewServer.js',
  'programs.js',
  'rpc.js',
  'search-worker.js',
  'static.js',
  'term.js',
  'tinymist.js',
  'typst-compile.js',
  'watch.js',
  'wordexport.js'
];

async function copyDirClean(src, dst) {
  if (!existsSync(src)) throw new Error(`Missing upstream directory: ${src}`);
  await rm(dst, { recursive: true, force: true });
  await mkdir(dirname(dst), { recursive: true });
  await cp(src, dst, { recursive: true, force: true });
}

async function main() {
  if (!existsSync(DSH_ROOT)) {
    throw new Error(`DSH upstream not found at ${DSH_ROOT}. Set DSH_TYPWRITER_DIR to override.`);
  }

  // 1. Built Typwriter SPA (pruned, ~23 MB)
  await copyDirClean(join(DSH_ROOT, 'app'), join(ORCA_ROOT, 'app'));
  console.log('[sync] app/ synced');

  // 2. Browser preload shim
  await mkdir(join(ORCA_ROOT, 'src', 'browser'), { recursive: true });
  await copyFile(join(DSH_ROOT, 'src', 'browser', 'shim.js'), join(ORCA_ROOT, 'src', 'browser', 'shim.js'));
  console.log('[sync] src/browser/shim.js synced');

  // 3. Shared host modules (read-only copy; Orca keeps its own state.js & dialog.js)
  await mkdir(join(ORCA_ROOT, 'src', 'host'), { recursive: true });
  for (const name of HOST_FILES) {
    const src = join(DSH_ROOT, 'src', 'host', name);
    if (!existsSync(src)) {
      console.warn(`[sync] skip missing host file: ${name}`);
      continue;
    }
    await copyFile(src, join(ORCA_ROOT, 'src', 'host', name));
  }
  console.log(`[sync] ${HOST_FILES.length} src/host/*.js modules synced`);

  // 4. L2Word (MIT) MathType Word export vendor
  if (existsSync(join(DSH_ROOT, 'vendor', 'L2Word'))) {
    await copyDirClean(join(DSH_ROOT, 'vendor', 'L2Word'), join(ORCA_ROOT, 'vendor', 'L2Word'));
    // Remove test artifacts inside vendor/L2Word/tests if present to keep file count lean
    await rm(join(ORCA_ROOT, 'vendor', 'L2Word', '.git'), { recursive: true, force: true });
    console.log('[sync] vendor/L2Word/ synced');
  }

  // 5. Original Typwriter PNG icon (512x512) & AGPL-3.0 LICENSE
  await mkdir(join(ORCA_ROOT, 'assets'), { recursive: true });
  const iconPng = join(PUBLISH_ROOT, 'electron', 'icon.png');
  if (existsSync(iconPng)) {
    await copyFile(iconPng, join(ORCA_ROOT, 'assets', 'icon.png'));
    console.log('[sync] assets/icon.png synced');
  }
  const licenseFile = join(PUBLISH_ROOT, 'LICENSE');
  if (existsSync(licenseFile)) {
    await copyFile(licenseFile, join(ORCA_ROOT, 'LICENSE'));
    console.log('[sync] LICENSE (AGPL-3.0) synced');
  }

  const st = await stat(join(ORCA_ROOT, 'app', 'index.html'));
  console.log(`[sync] done (app/index.html ${st.size} B)`);
}

main().catch((err) => {
  console.error('[sync] failed:', err);
  process.exit(1);
});
