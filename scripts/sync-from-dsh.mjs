#!/usr/bin/env node
/**
 * One-way read-only sync from ../dsh-typwriter (and ../../publish for LICENSE & icon)
 * into this standalone Orca plugin directory.
 *
 * NEVER modifies anything in ../dsh-typwriter or ../../publish.
 * Preserves Orca-owned hardened modules (src/browser/shim.js, src/host/state.js,
 * src/host/static.js, src/host/dialog.js, src/host/fsops.js, src/host/tinymist.js) and records exact
 * upstream provenance in UPSTREAM.json for reproducible builds.
 */
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ORCA_ROOT = resolve(HERE, '..');
const DSH_ROOT = resolve(process.env.DSH_TYPWRITER_DIR || join(ORCA_ROOT, '..', 'dsh-typwriter'));
const PUBLISH_ROOT = resolve(process.env.TYPWRITER_PUBLISH_DIR || join(ORCA_ROOT, '..', '..', 'publish'));

/** Platform-neutral host modules copied verbatim; Orca owns state.js, static.js, dialog.js, fsops.js, tinymist.js */
const HOST_FILES = [
  'acp.js',
  'agentlist.js',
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
  'term.js',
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

async function sha256(file) {
  const buf = await readFile(file);
  return createHash('sha256').update(buf).digest('hex');
}

async function main() {
  if (!existsSync(DSH_ROOT)) {
    throw new Error(`DSH upstream not found at ${DSH_ROOT}. Set DSH_TYPWRITER_DIR to override.`);
  }
  // The commit app/ was built from. It cannot be read off any checkout here: ../dsh-typwriter is not a
  // repository, and ../../publish (which older versions of this script read) is not where app/ comes from.
  const upstreamCommit = String(process.env.DSH_UPSTREAM_COMMIT || '').trim();
  if (!/^[0-9a-f]{40}$/.test(upstreamCommit)) {
    throw new Error(
      'Set DSH_UPSTREAM_COMMIT to the full dsh-typwriter commit ../dsh-typwriter/app was built from ' +
        '(see UPSTREAM.json reproduceSteps for the build).'
    );
  }

  // 1. Built Typwriter SPA (pruned, ~23 MB)
  await copyDirClean(join(DSH_ROOT, 'app'), join(ORCA_ROOT, 'app'));
  console.log('[sync] app/ synced');

  // 2. Shared platform-neutral host modules (Orca-hardened fsops/tinymist/dialog/state/static/shim are preserved)
  await mkdir(join(ORCA_ROOT, 'src', 'host'), { recursive: true });
  for (const name of HOST_FILES) {
    const src = join(DSH_ROOT, 'src', 'host', name);
    if (!existsSync(src)) {
      console.warn(`[sync] skip missing host file: ${name}`);
      continue;
    }
    await copyFile(src, join(ORCA_ROOT, 'src', 'host', name));
  }
  console.log(`[sync] ${HOST_FILES.length} neutral src/host/*.js modules synced`);

  // 3. L2Word (MIT) MathType Word export vendor
  if (existsSync(join(DSH_ROOT, 'vendor', 'L2Word'))) {
    await copyDirClean(join(DSH_ROOT, 'vendor', 'L2Word'), join(ORCA_ROOT, 'vendor', 'L2Word'));
    await rm(join(ORCA_ROOT, 'vendor', 'L2Word', '.git'), { recursive: true, force: true });
    console.log('[sync] vendor/L2Word/ synced');
  }

  // 4. Original Typwriter PNG icon (512x512) & AGPL-3.0 LICENSE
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

  // 5. Record upstream commit + key artifact digests for auditability
  const { readdir } = await import('node:fs/promises');
  const assetFiles = await readdir(join(ORCA_ROOT, 'app', 'assets')).catch(() => []);
  const wasmFile = assetFiles.find((f) => /^texpile_typst_syntax_wasm_bg-.*\.wasm$/.test(f));
  const provenance = {
    upstreamRepository: 'https://github.com/Fisfzy/dsh-typwriter',
    upstreamCommit,
    syncedAt: new Date().toISOString(),
    reproduceSteps: [
      `git clone https://github.com/Fisfzy/dsh-typwriter.git && cd dsh-typwriter && git checkout ${upstreamCommit}`,
      'pnpm install --frozen-lockfile',
      'cd apps/texpile-editor && npx vite build --base /typwriter/app/   (in Git Bash on Windows, export MSYS_NO_PATHCONV=1 first so the base path is not rewritten)',
      'node ../../plugin/dsh-typwriter/scripts/prune-app.mjs dist',
      'Copy apps/texpile-editor/dist/* into plugin/typwriter-orca/app/'
    ],
    artifacts: {
      'app/index.html': await sha256(join(ORCA_ROOT, 'app', 'index.html')),
      ...(wasmFile ? { [`app/assets/${wasmFile}`]: await sha256(join(ORCA_ROOT, 'app', 'assets', wasmFile)) } : {})
    }
  };
  await writeFile(join(ORCA_ROOT, 'UPSTREAM.json'), JSON.stringify(provenance, null, 2) + '\n', 'utf8');

  const st = await stat(join(ORCA_ROOT, 'app', 'index.html'));
  console.log(`[sync] done (app/index.html ${st.size} B, UPSTREAM.json updated)`);
}

main().catch((err) => {
  console.error('[sync] failed:', err);
  process.exit(1);
});
