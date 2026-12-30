// Orca-native RPC override layer wrapping upstream `createDispatch` (`../host/rpc.js`).
// Enforces:
//   - realpath workspace boundary confinement on ALL fs:*, shell:revealItem, and terminal:spawn
//   - TopMost OS native dialogs via ../host/dialog.js with localized titles
//   - Orca-native agent ecosystem (skills, plugins, models, MCP, permissions, opt-in L2Word skill)
//   - Legacy DSH ACP is disabled: acp:* and agent:run never reach the upstream handlers that spawn `dsh`
//   - git:* runs the sandboxed engine in ./orca-git.js (replacing the upstream "not a repo" stubs), and
//     orca:openDiff / orca:openSourceControl hand changes over to Orca's own diff tab and sidebar
//   - Academic features, ported from dsh-typwriter: Local History (history:*), Zotero Better BibTeX
//     (zotero:*), citation lookups (doi:*) and templates / Typst Universe (templates:*). Every path
//     the window names is confined to the open workspace first; the data lives under dataRoot.
import { dirname, isAbsolute, join } from 'node:path';
import { existsSync } from 'node:fs';
import { openFileDialog, openFolderDialog, saveFileDialog, messageBoxDialog } from '../host/dialog.js';
import { assertInsideRoots, createScopedFsOps } from '../host/fsops.js';
import { createDispatch } from '../host/rpc.js';
import { auditTexFile } from '../host/wordexport.js';
import { orcaDataHome } from '../host/state.js';
import { createLocalHistory } from '../host/localHistory.js';
import { zoteroProbe, zoteroSearch, zoteroExport } from '../host/zotero.js';
import { lookupDoi, searchWorks, lookupIsbn, lookupPmid } from '../host/doi.js';
import {
  adoptStagedDir,
  applyUserTemplate,
  createStagedDir,
  deleteUserTemplate,
  discardStagedDir,
  fetchTemplateIndex,
  fetchThumbnail,
  listUserTemplates,
  ownStagedDir,
  saveUserTemplate,
  surveyProject,
  unpackUniverseTemplate,
  updateUserTemplate,
  SURVEY_MAX_FILES
} from '../host/templates.js';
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
  cli = null,
  // where Local History and saved templates live: the plugin's own data folder, never the project's
  dataRoot = null,
  // the Typst version of the installed tinymist, for the Universe gallery's "builds with" filter
  getTypstVersion = null,
  // injectable for tests: the network the citation and gallery calls go through
  fetch = globalThis.fetch,
  zoteroBase = undefined,
  doiEndpoints = undefined,
  universeEndpoints = undefined
}) {
  const str = () => workerStrings(getLocale());
  const data = dataRoot || orcaDataHome();
  const userAgent = 'Typwriter/orca';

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

  base.handlers['wordExport:auditTex'] = async (body) => {
    const texPath = typeof body === 'string' ? body : body?.texPath;
    const activeRoot = await store.getActiveRoot();
    return auditTexFile(texPath, allowedRoots(), activeRoot);
  };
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
  // A clone reports its progress as it goes, on the event the window's onGitCloneProgress listens to.
  // The window sends (url, parent, name, opts); the progress sink is the host's to add, so no
  // argument from the page can land where it goes.
  base.handlers['git:clone'] = (url, parent, name, opts) =>
    git.gitClone(url, parent, name, opts, typeof emit === 'function' ? (p) => emit('git:cloneProgress', p) : null);
  base.git = git;

  // ---- Academic features, ported from dsh-typwriter ----
  // Every path the window names is gated by assertInsideRoots (EACCES outside the open workspace);
  // the path the window sent is then what the stores key on, so a save and a later read of the same
  // file always agree. Arguments the upstream IPC validated (absolute path, bounded string) are
  // validated the same way here.

  const confined = async (p, roots = allowedRoots()) => {
    if (typeof p !== 'string' || !isAbsolute(p)) throw new Error('Not an absolute path');
    await assertInsideRoots(p, roots);
    return p;
  };
  const text = (s, max = Infinity) => {
    if (typeof s !== 'string' || s.length > max) throw new Error('Not a string');
    return s;
  };

  // Local History (../host/localHistory.js): kept in the app's own data, so it is there for a folder
  // that never had git and never travels with the project.
  let history = null;
  const historyStore = () => (history ??= createLocalHistory(data));
  /** Keep local history, in Preferences, read here too: a window opened before it was turned off
   *  still asks, and a rename's entry is written here, not by the window */
  const recording = async () => {
    const settings = (await store.getSettings()) || {};
    return settings.localHistory !== false;
  };
  base.handlers['history:add'] = async (p, content, source) =>
    (await recording()) ? historyStore().add(await confined(p), text(content), source === undefined ? undefined : text(source, 200)) : null;
  base.handlers['history:list'] = async (p) => historyStore().list(await confined(p));
  base.handlers['history:read'] = async (p, id) => historyStore().read(await confined(p), text(id, 64));
  base.handlers['history:readBatch'] = async (root, file, ids) => {
    const workspace = await confined(root);
    const resource = await confined(file, [workspace]);
    return { ok: true, contents: await historyStore().readMany(resource, ids) };
  };
  base.handlers['history:remove'] = async (p, id) => historyStore().remove(await confined(p), text(id, 64));
  base.handlers['history:rename'] = async (p, id, label) => historyStore().rename(await confined(p), text(id, 64), text(label, 200));
  base.handlers['history:removeAll'] = async () => historyStore().removeAll();
  // the project's files with history, and whether each is still there
  base.handlers['history:all'] = async (root) =>
    (await historyStore().all(await confined(root))).map((f) => ({ ...f, exists: existsSync(f.resource) }));
  // the entries go along either way: turning it off keeps what was kept, which a rename must not strand
  base.handlers['history:move'] = async (from, to) => {
    const [src, dest] = [await confined(from), await confined(to)];
    return historyStore().move(src, dest, await recording());
  };
  // what Preferences shows beside Clear Local History
  base.handlers['history:usage'] = async () => historyStore().usage();
  // thinning by age and the size cap, a minute after start rather than on every save, and again
  // each day for a window left open
  const pruneHistory = () => void history?.prune().catch(() => undefined);
  let pruneTimer;
  let pruneInterval;
  base.startHistoryPruning = () => {
    if (pruneInterval) return;
    pruneTimer = setTimeout(pruneHistory, 60_000);
    pruneInterval = setInterval(pruneHistory, 24 * 60 * 60_000);
    pruneTimer.unref?.();
    pruneInterval.unref?.();
  };
  base.dispose = () => {
    clearTimeout(pruneTimer);
    clearInterval(pruneInterval);
    pruneTimer = pruneInterval = undefined;
  };
  base.startHistoryPruning();

  // Zotero through Better BibTeX's localhost server (../host/zotero.js)
  const zotero = { fetch, ...(zoteroBase ? { base: zoteroBase } : {}) };
  base.handlers['zotero:probe'] = async () => zoteroProbe(zotero);
  base.handlers['zotero:search'] = async (body) => zoteroSearch(body && typeof body === 'object' ? body.query : body, zotero);
  base.handlers['zotero:export'] = async (body) => {
    const b = body && typeof body === 'object' ? body : {};
    return zoteroExport(b.keys, b.translator, zotero);
  };

  // Citation lookups (../host/doi.js): the dialog sends { doi } | { query } | { isbn } | { pmid };
  // anything that did not come as a string is taken as nothing asked
  const arg = (body, name) => {
    const v = body && typeof body === 'object' ? body[name] : body;
    return typeof v === 'string' ? v.trim() : '';
  };
  base.handlers['doi:lookup'] = async (body) => lookupDoi(arg(body, 'doi'), fetch, userAgent, doiEndpoints);
  base.handlers['doi:search'] = async (body) => searchWorks(arg(body, 'query'), fetch, userAgent, doiEndpoints);
  base.handlers['doi:isbn'] = async (body) => lookupIsbn(arg(body, 'isbn'), fetch, userAgent, doiEndpoints);
  base.handlers['doi:pmid'] = async (body) => lookupPmid(arg(body, 'pmid'), fetch, userAgent, doiEndpoints);

  // Templates: the user's own, saved under the plugin's data folder, and the Typst Universe gallery
  // (../host/templates.js), whose requests only ever run when the gallery asks.
  const templatesDir = join(data, 'templates');
  const requireRoot = (root) => {
    if (typeof root !== 'string' || !root) throw new Error('Missing folder');
    return root;
  };
  base.handlers['templates:list'] = async () => listUserTemplates(templatesDir);
  base.handlers['templates:survey'] = async (root) => surveyProject(await confined(requireRoot(root)), SURVEY_MAX_FILES);
  base.handlers['templates:save'] = async (req) => {
    if (!req || typeof req !== 'object') throw new Error('A template needs a name.');
    return saveUserTemplate(templatesDir, { ...req, root: await confined(requireRoot(req.root)) });
  };
  base.handlers['templates:update'] = async (body) => {
    const b = body && typeof body === 'object' ? body : {};
    return updateUserTemplate(templatesDir, b.id, b.name, b.description);
  };
  base.handlers['templates:delete'] = async (id) => deleteUserTemplate(templatesDir, id);
  base.handlers['templates:apply'] = async (body) => {
    const b = body && typeof body === 'object' ? body : {};
    return applyUserTemplate(templatesDir, b.id, await confined(requireRoot(b.root)));
  };
  base.handlers['templates:stage'] = async () => createStagedDir(templatesDir);
  base.handlers['templates:adopt'] = async (body) => {
    const b = body && typeof body === 'object' ? body : {};
    const root = await confined(requireRoot(b.root));
    await adoptStagedDir(templatesDir, b.dir, root);
    return undefined;
  };
  base.handlers['templates:discard'] = async (dir) => {
    await discardStagedDir(templatesDir, dir);
    return undefined;
  };
  // the Typst version the project will compile with: null shows every template
  const typstVersion = async () => {
    if (typeof getTypstVersion === 'function') return (await getTypstVersion()) ?? null;
    try {
      const info = await base.handlers['typst:resolve']?.();
      return info && /^\d+\.\d+\.\d+/.test(String(info.typstVersion)) ? String(info.typstVersion) : null;
    } catch {
      return null;
    }
  };
  base.handlers['templates:universeIndex'] = async () => fetchTemplateIndex(fetch, userAgent, await typstVersion(), universeEndpoints);
  base.handlers['templates:universeThumbnail'] = async (body) => {
    const b = body && typeof body === 'object' ? body : {};
    return fetchThumbnail(fetch, userAgent, b.name, b.version, universeEndpoints);
  };
  base.handlers['templates:universeUnpack'] = async (body) => {
    const b = body && typeof body === 'object' ? body : {};
    return unpackUniverseTemplate(fetch, userAgent, b.name, b.version, ownStagedDir(templatesDir, b.dir), universeEndpoints);
  };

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
