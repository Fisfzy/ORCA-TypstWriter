// Orca-native RPC override layer wrapping upstream `createDispatch` (`../host/rpc.js`).
// Enforces:
//   - realpath workspace boundary confinement on ALL fs:*, shell:revealItem, and terminal:spawn
//   - TopMost OS native dialogs via ../host/dialog.js with localized titles
//   - Orca-native agent ecosystem (skills, plugins, models, MCP, permissions, opt-in L2Word skill)
//   - Legacy DSH ACP is disabled: acp:* and agent:run never reach the upstream handlers that spawn `dsh`
//   - git:* runs the sandboxed engine in ./orca-git.js (replacing the upstream "not a repo" stubs), and
//     orca:openDiff / orca:openSourceControl hand changes over to Orca's own diff tab and sidebar
import { dirname } from 'node:path';
import { openFileDialog, openFolderDialog, saveFileDialog, messageBoxDialog } from '../host/dialog.js';
import { assertInsideRoots, createScopedFsOps } from '../host/fsops.js';
import { createDispatch } from '../host/rpc.js';
import { runOrcaJson } from './orca-cli.js';
import { GIT_CHANNELS, createOrcaGit, openOrcaDiff } from './orca-git.js';
import { normalizeOrcaLocale, workerStrings } from './locale.js';

export function createOrcaDispatch({
  store,
  terminals,
  lsp,
  acp,
  appDir,
  binDir,
  clearPendingLsp,
  previewServer,
  logger,
  watcher,
  emit,
  allowedRoots,
  orcaSession,
  orcaEnv,
  getLocale = () => 'en',
  getOrcaTypography = () => null,
  getOrcaToolchainBinDir = () => '',
  onToolchainDirChange = null,
  onOpenSourceControl = null,
  cli = null
}) {
  const str = () => workerStrings(getLocale());

  const pickDirectory = async (opts) => {
    const def = (opts && typeof opts === 'object' ? opts.defaultPath : null) || (await store.getActiveRoot()) || '';
    const title = (typeof opts === 'string' ? opts : opts?.title) || str().pickFolderTitle;
    return openFolderDialog({ defaultPath: def, title, logger });
  };

  const base = createDispatch({
    store,
    terminals,
    lsp,
    acp,
    appDir,
    binDir,
    clearPendingLsp,
    previewServer,
    pickDirectory,
    logger,
    watcher,
    emit
  });

  const scopedFs = createScopedFsOps(allowedRoots);

  const effectiveSettings = async () => {
    const raw = (await store.getSettings()) || {};
    const uiLocale = raw.uiLocaleOverride && raw.uiLocale ? raw.uiLocale : normalizeOrcaLocale(getLocale());
    const out = { ...raw, uiLocale };
    const typo = getOrcaTypography?.();
    if (!raw.sourceLineWrapOverride && typo && typeof typo.wordWrap === 'string') {
      out.sourceLineWrap = typo.wordWrap !== 'off';
    }
    const orcaBin = String(getOrcaToolchainBinDir?.() || '').trim();
    if (orcaBin) {
      const existingDirs = Array.isArray(raw.toolchainDirs) ? raw.toolchainDirs : [];
      const key = (d) => (process.platform === 'win32' ? String(d).trim().toLowerCase() : String(d).trim());
      const orcaKey = key(orcaBin);
      out.toolchainDirs = [
        orcaBin,
        ...existingDirs.filter((d) => typeof d === 'string' && d.trim() && key(d) !== orcaKey)
      ];
    }
    return out;
  };
  base.effectiveSettings = effectiveSettings;

  // ---- Workspace-confined fs:* handlers ----
  base.handlers['fs:scan'] = (root, exts) => scopedFs.fsScan(root, exts);
  base.handlers['fs:tree'] = (root) => scopedFs.fsTree(root);
  base.handlers['fs:treeScan'] = (root, exts) => scopedFs.fsTreeScan(root, exts);
  base.handlers['fs:read'] = (p) => scopedFs.fsRead(p);
  base.handlers['fs:write'] = (p, content) => scopedFs.fsWrite(p, content);
  base.handlers['fs:writeBinary'] = (p, bytes) => scopedFs.fsWriteBinary(p, bytes);
  base.handlers['fs:stat'] = (p) => scopedFs.fsStat(p);
  base.handlers['fs:probe'] = (p) => scopedFs.fsProbe(p);
  base.handlers['fs:op'] = (body) => scopedFs.fsOp(body);
  base.handlers['fs:trash'] = (body) => scopedFs.fsTrash(body);
  base.handlers['fs:purgeUndo'] = () => scopedFs.fsPurgeUndo();
  base.handlers['fs:search'] = (root, q, regex, caseSensitive) => scopedFs.fsSearch(root, q, regex, caseSensitive);
  base.handlers['fs:realRelative'] = (root, rel) => scopedFs.fsRealRelative(root, rel);
  base.handlers['fs:formatLatex'] = (p, text) => scopedFs.fsFormatLatex(p, text);

  // ---- Confined revealItem & terminal:spawn ----
  const baseReveal = base.handlers['shell:revealItem'];
  base.handlers['shell:revealItem'] = async (targetPath) => {
    const safe = await assertInsideRoots(String(targetPath || ''), allowedRoots());
    return baseReveal(safe);
  };

  const baseTerminalSpawn = base.handlers['terminal:spawn'];
  base.handlers['terminal:spawn'] = async (opts = {}) => {
    const targetCwd = opts?.cwd ? String(opts.cwd) : await store.getActiveRoot();
    if (!targetCwd) {
      throw Object.assign(new Error('EACCES: open a workspace before starting a terminal'), { code: 'EACCES' });
    }
    const safeCwd = await assertInsideRoots(targetCwd, allowedRoots());
    return baseTerminalSpawn({ ...(opts || {}), cwd: safeCwd });
  };

  // ---- Settings / Bootstrap with Orca UI locale default ----
  base.handlers['settings:get'] = () => effectiveSettings();
  base.handlers['settings:set'] = async (partial) => {
    if (partial && typeof partial === 'object') {
      const next = { ...partial };
      if (typeof partial.uiLocale === 'string') {
        next.uiLocaleOverride = true;
      }
      if (typeof partial.sourceLineWrap === 'boolean') {
        next.sourceLineWrapOverride = true;
      }
      const saved = await store.setSettings(next);
      if (Array.isArray(partial.toolchainDirs)) {
        base.invalidateToolchainCache?.();
        const firstDir = partial.toolchainDirs.find((d) => typeof d === 'string' && d.trim())?.trim() || '';
        Promise.resolve(onToolchainDirChange?.(firstDir)).catch(() => {});
      }
      return saved;
    }
    return store.setSettings(partial);
  };
  base.handlers['settings:replace'] = async (full) => {
    await store.save({ settings: full || {} });
    base.invalidateToolchainCache?.();
    if (full && typeof full === 'object' && Array.isArray(full.toolchainDirs)) {
      const firstDir = full.toolchainDirs.find((d) => typeof d === 'string' && d.trim())?.trim() || '';
      Promise.resolve(onToolchainDirChange?.(firstDir)).catch(() => {});
    }
    return undefined;
  };
  base.handlers['window:bootstrap'] = async () => {
    const active = await store.getActiveRoot();
    return {
      open: active ? { kind: 'folder', path: active } : null,
      settings: await effectiveSettings()
    };
  };

  // ---- Native OS dialogs (Windows TopMost + macOS + Linux) ----
  base.handlers['dialog:openFolder'] = async (opts) => {
    const picked = await pickDirectory(opts);
    logger?.write?.(`[dialog] openFolder -> ${picked ?? 'null'}`);
    return picked;
  };
  base.handlers['dialog:pickFolder'] = async (opts) => pickDirectory(opts);
  base.handlers['dialog:pickFile'] = async (opts) => {
    const active = (await store.getActiveRoot()) || '';
    const o = typeof opts === 'string' ? { title: opts } : opts && typeof opts === 'object' ? opts : {};
    const picked = await openFileDialog({
      defaultPath: o.defaultPath || active,
      title: o.title || str().pickFileTitle,
      filters: o.filters ?? null,
      extensions: o.extensions ?? null,
      logger
    });
    return picked;
  };
  base.handlers['dialog:saveFile'] = async (opts) => {
    const active = (await store.getActiveRoot()) || '';
    const o = opts && typeof opts === 'object' ? opts : {};
    return saveFileDialog({
      defaultPath: o.defaultPath || active,
      title: o.title || str().saveFileTitle,
      extension: o.extension || 'pdf',
      logger
    });
  };
  base.handlers['dialog:messageBox'] = async (opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    return messageBoxDialog({ ...o, logger });
  };

  // ---- Legacy DSH ACP: disabled ----
  // The upstream acp:* handlers drive `acp.start()` (a `dsh --profile acp` process) and agent:run
  // starts a throwaway ACP session of its own. None of them may run in Orca, so each is answered here.
  const legacyAcpRefusal = () => ({
    ok: false,
    reason: 'orca-native',
    error: 'Legacy ACP is disabled; use Orca native session bridge'
  });
  base.handlers['acp:start'] = async () => legacyAcpRefusal();
  base.handlers['acp:prewarm'] = async () => legacyAcpRefusal();
  base.handlers['acp:prompt'] = async () => legacyAcpRefusal();
  base.handlers['acp:config'] = async () => legacyAcpRefusal();
  base.handlers['acp:openChat'] = async () => legacyAcpRefusal();
  base.handlers['acp:chats'] = async () => [];
  base.handlers['acp:cancel'] = () => null;
  base.handlers['acp:answer'] = () => null;
  base.handlers['acp:close'] = () => null;
  base.handlers['agent:cancel'] = () => null;
  base.handlers['agent:run'] = async () => ({
    ok: false,
    error: 'Inline refine is replaced by Orca Agent selection editing'
  });

  // ---- Orca-native Agent & Ecosystem adapters ----
  base.handlers['agent:detect'] = () => orcaSession.getInstalledAgentsMap();
  base.handlers['acp:detect'] = () => orcaSession.getInstalledAgentsMap();
  base.handlers['agent:listSkills'] = async () => ({
    ok: true,
    skills: await orcaEnv.listSkills(await store.getActiveRoot())
  });
  base.handlers['agent:listPlugins'] = async () => ({
    ok: true,
    plugins: await orcaEnv.listPlugins()
  });
  base.handlers['agent:modelInfo'] = () => orcaSession.modelInfo();
  base.handlers['agent:setModel'] = async (sel) => ({
    ok: true,
    current: (await orcaSession.selectModel(sel || {})).selected
  });
  base.handlers['agent:mcpList'] = async () => ({
    ok: true,
    servers: await orcaEnv.mcpList(await store.getSettings())
  });
  base.handlers['agent:mcpSet'] = (servers) => orcaEnv.mcpSet(servers || [], store);
  base.handlers['agent:mcpTest'] = (server) => orcaEnv.mcpTest(server || {});
  base.handlers['agent:zoteroToken'] = async () => ({
    ok: true,
    token: await orcaEnv.zoteroMcpToken()
  });
  base.handlers['agent:permissionGet'] = () => orcaEnv.permissionGet(store);
  base.handlers['agent:permissionSet'] = (preset) => orcaEnv.permissionSet(preset, store);

  base.handlers['wordExport:deploySkill'] = () => orcaEnv.wordDeploySkill();
  base.handlers['wordExport:removeSkill'] = () => orcaEnv.wordRemoveSkill();
  base.handlers['wordExport:skillDeployed'] = async () => ({
    ok: true,
    deployed: orcaEnv.wordSkillDeployed()
  });

  // ---- Git: the sandboxed engine replaces the upstream stubs ----
  // Every root and file argument is confined to allowedRoots() inside the engine (EACCES otherwise).
  const git = createOrcaGit({ allowedRoots });
  for (const [channel, method] of Object.entries(GIT_CHANNELS)) {
    base.handlers[channel] = (...args) => git[method](...args);
  }
  base.git = git;

  // ---- Orca's native diff tab & Source Control sidebar ----
  const orcaCli =
    cli && typeof cli.runOrcaJson === 'function'
      ? cli
      : orcaSession?.cli && typeof orcaSession.cli.runOrcaJson === 'function'
        ? orcaSession.cli
        : { runOrcaJson };

  // One file's diff (absolute path inside an allowed root) or, without a path, every git-changed file.
  base.handlers['orca:openDiff'] = async (filePath) => {
    const roots = allowedRoots();
    const target = typeof filePath === 'string' && filePath.trim() ? await assertInsideRoots(filePath, roots) : null;
    const active = await store.getActiveRoot();
    let root = active ? await assertInsideRoots(active, roots).catch(() => null) : null;
    if (!root && target) root = dirname(target);
    if (!root) return { ok: false, error: 'Open a paper folder first' };
    return openOrcaDiff({ root, filePath: target, cli: orcaCli });
  };

  // Only the worker can reach Orca's window; it installs the callback (worker.ts) once it has the host.
  let openSourceControlHandler = typeof onOpenSourceControl === 'function' ? onOpenSourceControl : null;
  base.setOpenSourceControl = (fn) => {
    openSourceControlHandler = typeof fn === 'function' ? fn : null;
  };
  base.handlers['orca:openSourceControl'] = async () => {
    if (!openSourceControlHandler) return { ok: false, error: 'unavailable' };
    try {
      const res = await openSourceControlHandler();
      return res && typeof res === 'object' ? res : { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  };

  return base;
}
