// RPC 派发：把渲染端 `window.texpileNative.*` 的调用映射到宿主实现。
// 通道名与 electron/preload.ts 里的 ipcRenderer.invoke 通道一一对应，
// 所以 shim 可以直接把 fn 名字透传过来。
import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as fsops from './fsops.js';
import * as agentlist from './agentlist.js';
import * as mcplist from './mcplist.js';
import * as wordexport from './wordexport.js';
import * as permissions from './permissions.js';
import { AcpHost } from './acp.js';
import { TinymistInstaller } from './tinymist.js';
import { TypstProjectCompiler } from './typst-compile.js';
import { saveFileDialog } from './dialog.js';
import { dshHome } from './state.js';
import { preparedPreviewHtml } from './previewPage.js';
import { cleanDirList, findExecutable, findTinymist, resolveToolDirs, userToolDirs } from './programs.js';

/** 需要"真实现"的通道→实现表；其余走桩 */
let originHint = '';
/** index.js 在转发 /api/rpc 时回报 app 页面的 Origin（web=http://127.0.0.1:port，桌面=dsh-app://app）。 */
export function setOriginHint(h) {
	originHint = String(h ?? '');
}

export function createDispatch({ store, terminals, lsp, acp, appDir, binDir, clearPendingLsp, previewServer, pickDirectory, logger, watcher, emit, getOrcaToolchainBinDir }) {
  // 选择器列出的是论文助手实际会看到的家目录：与 index.js 里 ACP 的 env() 同一规则
  const agentHome = async () => {
    const s = await store.getSettings();
    if (s.agentInheritHostPlugins === false) return join(dshHome(), 'typwriter-agent');
    return dshHome();
  };

  // ---- 工具目录（动态）----
  // Orca 那一层（orca-rpc.js）包着本函数，调用时不透传 getOrcaToolchainBinDir；
  // 宿主拿到 dispatch 之后用 setOrcaToolchainBinDirSource() 把它接上。
  let orcaToolchainBinDir = () => (typeof getOrcaToolchainBinDir === 'function' ? getOrcaToolchainBinDir() : '');
  const orcaBinDir = () => {
    try {
      const dir = orcaToolchainBinDir();
      return typeof dir === 'string' ? dir.trim() : '';
    } catch {
      return '';
    }
  };

  /** 用户配置的工具目录，优先级从高到低：Orca 设置的 toolchainBinDir，然后工作台偏好设置的 toolchainDirs。
   *  同步版读的是 store 内存里的设置；每次调用都现算，设置里删掉的目录立刻不再参与。 */
  function extraBinDirs() {
    return userToolDirs({ toolchainBinDir: orcaBinDir(), toolchainDirs: store.state?.settings?.toolchainDirs });
  }

  /** 同上，但先把设置从磁盘重读一遍（宿主进程之间共享同一份 state.json）。异步调用方用这个。 */
  async function getExtraBinDirs() {
    try {
      await store.getSettings();
    } catch {
      /* 设置读不出来：就按内存里的算 */
    }
    return extraBinDirs();
  }

  const toolchainKey = () => JSON.stringify(extraBinDirs());

  /** 工具目录变了，或者自带二进制被装/删了：丢掉所有缓存下来的探测结果
   *  （工具探测 probeTools + tinymist 版本探测），并让 LSP 下次 start 不再复用在跑的进程。 */
  function invalidateToolchainCache() {
    probeCache = { key: '', at: 0, value: null };
    tinymistProbes.clear();
    lsp?.invalidate?.();
  }

  // 保存 .typ 之后把磁盘上的 PDF 重新生成：只在显式保存（保存命令 / Ctrl+S）时由前端调用，
  // 自动保存只写源码。实时预览只在内存里，磁盘上的 PDF 不会自己更新。
  const typstCompiler = new TypstProjectCompiler({ binDir, logger, store, getExtraDirs: extraBinDirs });

  // 自带 tinymist 的安装器：插件包不再随附 bin/，所以「安装」必须真的能装（issue #22）。
  // 整个宿主只有这一个实例：typst:tinymist:install 与宿主的 installToolchain() 共用，
  // 以前宿主另建过一个，它的 probe 在没装时返回 { available: false }——对象恒为真，
  // install() 第一行就返回成功，于是从不下载。
  const tinymistProbes = new Map();
  const tinymist = new TinymistInstaller({
    binDir,
    emit,
    logger,
    // 只看托管目录：没装、或装了却跑不起来 → null，install() 才会真的去下载
    probe: () => tinymistInfo(findTinymist(binDir, true), tinymistProbes),
    forget: invalidateToolchainCache,
    // 删/覆盖托管二进制之前，先收掉从这个目录启动的 lsp（Windows 上运行中的 exe 删不掉也覆盖不了）
    beforeRemove: () => {
      lsp?.stopIfRunningFrom?.(binDir);
    }
  });

  // ---- 润色（Refine）：起一个临时 ACP 会话，收完文本就关掉 ----
  // 不用 `dsh --profile headless`：那个 profile 会被用户级 cordis.patch.yml 里失败的插件拖垮
  // （实测 "plugin tree failed to load"）。复用已经跑通的 acp 会话最稳，也不污染面板里的对话。
  let refineHost = null;

  async function runRefine({ prompt, system } = {}) {
    if (refineHost) return { ok: false, error: '上一次润色还在进行' };
    const message = system ? `${system}\n\n${prompt ?? ''}` : String(prompt ?? '');
    let text = '';
    const host = new AcpHost(
      (channel, payload) => {
        if (channel !== 'acp:event') return;
        if (payload?.type === 'update' && payload.update?.sessionUpdate === 'agent_message_chunk') {
          const c = payload.update.content;
          if (c?.type === 'text' && typeof c.text === 'string') text += c.text;
        }
      },
      {
        binDir,
        command: 'dsh',
        argsFor: () => ['--profile', 'acp'],
        workspace: () => store.state?.activeRoot || null
      }
    );
    refineHost = host;
    try {
      const st = await host.start();
      if (!st.ok) return { ok: false, error: 'DSH 未能启动（检查 dsh 是否在 PATH）' };
      const r = await host.prompt([{ type: 'text', text: message }]);
      if (!r.ok) return { ok: false, error: r.error || '润色失败' };
      const out = text.trim();
      return out ? { ok: true, text: out } : { ok: false, error: 'DSH 没有返回内容' };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    } finally {
      host.close();
      refineHost = null;
    }
  }

  const handlers = {
    // ---- 设置 / 启动 ----
    'settings:get': () => store.getSettings(),
    'settings:set': async (partial) => {
      const saved = await store.setSettings(partial);
      if (partial && typeof partial === 'object' && Array.isArray(partial.toolchainDirs)) {
        invalidateToolchainCache();
      }
      return saved;
    },
    'settings:replace': async (full) => {
      await store.save({ settings: full || {} });
      invalidateToolchainCache();
      return undefined;
    },
    'window:bootstrap': async () => ({
      open: (await store.getActiveRoot()) ? { kind: 'folder', path: await store.getActiveRoot() } : null,
      settings: await store.getSettings()
    }),
    'session:claimStartupTasks': () => true,

    // ---- 对话框 ----
    // 目录选择走 DSH 平台的 directoryPicker 服务（desktop 是原生 IFileOpenDialog，
    // remote 场景是 browse 后端）。以前这里直接返回 null，界面上的「打开文件夹」
    // 就永远打不开别的目录——实机安装的第一个故障。
    'dialog:openFolder': async () => {
      try {
        const picked = (await pickDirectory?.()) ?? null;
        logger?.write?.(`[dialog] openFolder -> ${picked ?? 'null'}`);
        return picked;
      } catch (e) {
        logger?.write?.(`[dialog] openFolder failed: ${e?.message || e}`);
        console.error('[typwriter] open folder dialog failed:', e?.message || e);
        return null;
      }
    },
    'dialog:pickFolder': async () => {
      try {
        return (await pickDirectory?.()) ?? null;
      } catch (e) {
        console.error('[typwriter] pick folder dialog failed:', e?.message || e);
        return null;
      }
    },
    // 原生「保存为…」：Typst 的导出入口（pickExportTarget）要它；平台只给目录选择器，
    // 单文件保存由 host/dialog.js 弹系统对话框（Windows/macOS，其它平台返回 null）
    'dialog:saveFile': (opts) => saveFileDialog({ ...(opts || {}), logger }),
    // 平台只提供目录选择器，没有「选任意已有文件」的能力；返回 null 让渲染端静默跳过
    'dialog:pickFile': () => null,
    'dialog:messageBox': () => null,
    'menu:popup': () => null,

    // ---- 工作区 ----
    // claim 是"这个目录现在归我"：落盘 + 起文件监视（外部改动靠它通知渲染端）
    'workspace:claim': async (root) => {
      if (typeof root === 'string' && root.trim()) {
        await store.setActiveRoot(root);
        watcher?.setRoot(root);
      }
      return { ok: true };
    },
    // 关闭工作区：清掉落盘的 activeRoot 并停止监视，下次打开回到开始页
    'workspace:release': async () => {
      watcher?.stop();
      await store.setActiveRoot(null);
      return { ok: true };
    },
    'shell:revealItem': async (path) => {
      const target = String(path || '');
      if (!target) return { ok: false, error: 'missing path' };
      try {
        let child;
        if (process.platform === 'win32') {
          // /select, 与路径必须是两个 argv 元素；detached 避免拖住宿主
          child = spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore', windowsHide: true });
        } else if (process.platform === 'darwin') {
          child = spawn('open', ['-R', target], { detached: true, stdio: 'ignore' });
        } else {
          const absolute = resolve(target);
          const isDirectory = await stat(absolute).then((s) => s.isDirectory(), () => false);
          child = spawn('xdg-open', [isDirectory ? absolute : dirname(absolute)], { detached: true, stdio: 'ignore' });
        }
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        child.unref();
        return { ok: true };
      } catch (e) {
        logger?.write?.(`[reveal] ${e?.message || e}`);
        return { ok: false, error: String(e?.message || e) };
      }
    },

    // ---- 文件系统 ----
    'fs:scan': (root, exts) => fsops.fsScan(root, exts),
    'fs:tree': (root) => fsops.fsTree(root),
    'fs:treeScan': (root, exts) => fsops.fsTreeScan(root, exts),
    'fs:read': (path) => fsops.fsRead(path),
    'fs:write': async (path, content) => fsops.fsWrite(path, content),
    'fs:writeBinary': (path, bytes) => fsops.fsWriteBinary(path, bytes),
    'fs:stat': (path) => fsops.fsStat(path),
    'fs:probe': (path) => fsops.fsProbe(path),
    'fs:op': (body) => fsops.fsOp(body),
    'fs:trash': (body) => fsops.fsTrash(body),
    'fs:purgeUndo': () => fsops.fsPurgeUndo(),
    'fs:search': (root, q, regex, caseSensitive) => fsops.fsSearch(root, q, regex, caseSensitive),
    'fs:realRelative': (root, rel) => fsops.fsRealRelative(root, rel),
    'fs:formatLatex': (path, text) => fsops.fsFormatLatex(path, text),

    // ---- Typst 出片（保存命令 / Ctrl+S 触发；自动保存不出片） ----
    'typst:compile': async (opts = {}) => {
      const root = typeof opts?.root === 'string' && opts.root ? opts.root : await store.getActiveRoot();
      if (!root) return { ok: false, error: 'no-workspace', ms: 0 };
      return typstCompiler.compile(root, { saved: typeof opts?.path === 'string' ? opts.path : undefined });
    },

    // ---- 终端（= 编译通道） ----
    'terminal:available': () => terminals.available(),
    'terminal:spawn': (opts) => terminals.spawn(opts),
    'terminal:input': (opts) => { terminals.input(opts); return { ok: true }; },
    'terminal:resize': (opts) => { terminals.resize(opts); return { ok: true }; },
    'terminal:interrupt': (opts) => terminals.interrupt(opts),
    'terminal:kill': (opts) => { terminals.kill(opts); return { ok: true }; },

    // ---- Typst 工具链 ----
    // 形状必须与 Texpile 的 TinymistInfo 完全一致：{command, version, typstVersion, source}。
    // 少 version 时 Preferences 会把内置 tinymist 判成「无法运行」，typstVersion/source
    // 缺了则详情行显示 "null (Typst undefined, ...)"——这也是"连不上 tinymist"观感的一部分。
    // 按当时的工具目录设置现解析：用户配置的目录 → 托管 → 随包 → PATH。
    'typst:resolve': async () => tinymistInfo(findTinymist(binDir, false, await getExtraBinDirs()), tinymistProbes),
    // 形状见 app.d.ts 的 ManagedTinymistStatus：{pinned, supported, installed, step}
    'typst:tinymist:status': () => tinymist.status(),
    // 插件包不带 bin/（见 tinymist.js 的头注），这里是真的下载安装：进度走 SSE
    // typst:tinymist:progress，结果走 typst:tinymist:finished
    'typst:tinymist:install': () => tinymist.install(),
    'typst:tinymist:remove': () => tinymist.remove(),
    'typst:tinymist:cancel': () => {
      tinymist.cancel();
      return null;
    },
    // 只读：把缓存里一个 Typst 包的源码/清单交给渲染端，供「公式跳回源码」解析包里的定义
    'typst:packageFiles': async (spec) => typstPackageFiles(spec),

    // ---- 工具链探测（Preferences › Toolchain 的数据源） ----
    // 返回类型必须对齐 Texpile：probeToolchain → ToolProbe[]，distros → ToolDistro[]，
    // dirForms → 单个对象。以前这些通道返回 null，toolchainProbe.run() 会把 probes 置成
    // null，Preferences 一渲染就 TypeError——观感上就是"工具链/ tinymist 连不上"。
    'toolchain:probe': async (opts) => probeTools({ binDir, extraDirs: await getExtraBinDirs() }, !!(opts && opts.refresh)),
    'toolchain:distros': () => [],
    'toolchain:dirForms': (entry) => dirForms(entry),

    // ---- 诊断：页面/桥脚本把关键阶段写进宿主日志（桌面端没有 DevTools 时靠它定位） ----
    'debug:log': (text) => {
      try {
        logger?.write?.('[app] ' + String(text).slice(0, 4000));
      } catch {
        /* ignore */
      }
      return null;
    },

    // ---- tinymist LSP：补全/诊断/悬停，以及预览（点击跳转靠它） ----
    'typst:lsp:start': (root) => {
      if (typeof clearPendingLsp === 'function') clearPendingLsp();
      return lsp.start(root);
    },
    'typst:lsp:send': (json) => { lsp.send(json); return null; },
    'typst:lsp:stop': () => { lsp.stop(); return null; },

	// ---- Typst 实时预览 ----
	// 预览页从本机 loopback http 原点提供（previewServer.js）。原因只有一个：tinymist 的
	// 数据面会校验 WebSocket 握手的 Origin，且只接受它自己、vscode-webview:// 与
	// http://127.0.0.1 / http://localhost 上的页面。DSH 桌面端的页面原点是 dsh-app://app，
	// 同源提供会被 tinymist 直接断开（1006）→ 界面报「预览页面无法连接到 tinymist」。
	'typst:preview:prepare': async (opts = {}) => {
		const host = opts && typeof opts.host === 'string' ? opts.host : null;
		if (!host) return { ok: false, error: 'missing preview host' };
		if (!/^127\.0\.0\.1:\d+$/.test(host)) return { ok: false, error: 'refusing a non-loopback preview host' };
		// web 宿主（app 原点是 http://127.0.0.1/localhost）优先同源页：画布框选的合成角点
		// 只在同源页生效（loopback 跨源页不触发查看器点击处理，实测）。桌面宿主
		// （dsh-app://app 原点）必须走 loopback（tinymist 校验 Origin，同源被断连）。
		// origin 由 shim 显式上报（同源 fetch 的 Origin 头可能缺省，不可靠）。
		const preferSameOrigin = /https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(opts.origin || ''));
		try {
			if (preferSameOrigin) {
				const q = new URLSearchParams({
					host,
					bg: String(opts.background ?? '#ffffff'),
					fg: String(opts.foreground ?? '#000000'),
					thumb: String(opts.scrollbarThumb ?? '#888888'),
					radius: String(opts.scrollbarRadius ?? 6),
					dark: opts.dark ? '1' : '0'
				});
				return { ok: true, url: `/typwriter/preview-page?${q.toString()}`, sameOrigin: true };
			}
			const html = await preparedPreviewHtml({
				host,
				background: String(opts.background ?? '#ffffff'),
				foreground: String(opts.foreground ?? '#000000'),
				scrollbarThumb: String(opts.scrollbarThumb ?? '#888888'),
				scrollbarRadius: opts.scrollbarRadius ?? 6,
				dark: opts.dark === true || opts.dark === '1' || opts.dark === 'true'
			});
			if (!previewServer) {
				// 没有 loopback 服务时的退路：老的同源地址（只在 http 原点的宿主里可用）
				const q = new URLSearchParams({
					host,
					bg: String(opts.background ?? '#ffffff'),
					fg: String(opts.foreground ?? '#000000'),
					thumb: String(opts.scrollbarThumb ?? '#888888'),
					radius: String(opts.scrollbarRadius ?? 6),
					dark: opts.dark ? '1' : '0'
				});
				return { ok: true, url: `/typwriter/preview-page?${q.toString()}`, sameOrigin: true };
			}
			const url = await previewServer.serve(html);
			logger?.write?.(`[preview] prepared ${host} -> ${url}`);
			return { ok: true, url };
		} catch (e) {
			logger?.write?.(`[preview] prepare failed host=${host}: ${String(e?.message || e)}`);
			return { ok: false, error: String(e?.message || e) };
		}
	},
    'typst:preview:release': () => null,
    'typst:preview:pageHtml': () => ({ ok: false, error: 'unsupported' }),
    'typst:preview:prepareGuest': () => ({ ok: false, error: 'unsupported' }),
    'typst:relay:open': () => null,
    'typst:relay:send': () => null,
    'typst:relay:close': () => null,

    // ---- ACP：底部 Agent 面板（这里接的是 DSH） ----
    'acp:detect': () => acp.detect(),
    'acp:start': () => acp.start(),
    // 预热：dsh --profile acp 冷启动实测 9-16s（node_modules 冷读 + Defender 扫描 + 插件装载），
    // 用户打开 Typwriter 时就把它拉起待命，之后点开 AGENT 面板即秒进。start() 幂等：
    // 已活复用、并发复用，面板真开时不会二次起动
    'acp:prewarm': async () => {
      const root = store.state?.activeRoot;
      if (!root) return { ok: false, reason: 'no-folder' };
      try {
        const st = await acp.start();
        return st?.ok ? { ok: true } : st;
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
    'acp:prompt': (blocks) => acp.prompt(blocks),
    'acp:cancel': () => { acp.cancel(); return null; },
    'acp:answer': (body) => { acp.answer(body?.id, body?.optionId ?? null); return null; },
    'acp:config': (body) => acp.setConfig(body?.configId, body?.value),
    'acp:chats': () => acp.chats(),
    'acp:openChat': (id) => acp.openChat(id),
    'acp:close': () => { acp.close(); return null; },
    // 润色用的命令行 agent：DSH 走 `--profile headless`（一句话任务、文本输出）
    'agent:detect': () => ({ claude: false, codex: false, agy: false, dsh: true }),
    // 预设选择器的数据源：读本机 DSH 的技能 / 插件
    'agent:listSkills': async () => ({ ok: true, skills: await agentlist.listSkills(await agentHome()) }),
    'agent:listPlugins': async () => ({ ok: true, plugins: await agentlist.listPlugins(await agentHome()) }),
    // AGENT 工具栏的模型 / 思考强度（写 <home>/settings.json，新 agent 生效）
    'agent:modelInfo': async () => ({ ok: true, ...(await agentlist.modelInfo(await agentHome())) }),
    'agent:setModel': async (sel) => ({ ok: true, ...(await agentlist.setModel(await agentHome(), sel || {})) }),
    // MCP 服务器管理（配置存插件设置，生成 DSH profile patch；改动重启对话生效）
    'agent:mcpList': async () => {
      const s = await store.getSettings();
      return { ok: true, servers: await mcplist.mcpList(s) };
    },
    'agent:mcpSet': async (servers) => {
      const r = await mcplist.mcpSet(servers || [], dshHome());
      // 配置的源头是插件设置：patch 是派生物，两边一起落
      await store.setSettings({ mcpServers: r.servers });
      return { ok: true, servers: r.servers };
    },
    'agent:mcpTest': async (server) => mcplist.mcpTest(server || {}),
    'agent:zoteroToken': async () => ({ ok: true, token: await mcplist.zoteroMcpToken() }),
    // Word 导出（L2Word 流水线）：环境体检 + skill 部署（AGENT 对话按 skill 驱动五阶段）
    'wordExport:doctor': async () => wordexport.doctor({ binDir, extraDirs: await getExtraBinDirs() }),
    'wordExport:deploySkill': async () => wordexport.deploySkill(dshHome),
    'wordExport:skillDeployed': async () => ({ ok: true, deployed: wordexport.skillDeployed(dshHome) }),
    // AGENT 会话权限预设（面板下拉；写 profile patch 的 defaultPreset，新对话生效）
    'agent:permissionGet': async () => permissions.permissionGet(dshHome()),
    'agent:permissionSet': async (preset) => permissions.permissionSet(dshHome(), preset),
    'agent:run': (body) => runRefine(body || {}),
    'agent:cancel': () => {
      if (refineHost) {
        refineHost.close();
        refineHost = null;
      }
      return null;
    },

    // ---- Git：明确不支持，让面板降级而不是报错 ----
    'git:status': () => ({ ok: false, reason: 'not-a-repo' }),
    'git:show': () => ({ ok: false, error: 'unsupported' }),
    'git:identity': () => ({ ok: true, name: null, email: null }),

    // ---- 更新：不支持 ----
    'update:check': () => ({ status: 'unsupported' })
  };

  // 无害桩：只要返回 ok / null，渲染端就会静默跳过
  const SILENT = new Set([
    'window:appearance', 'window:close', 'window:close-decision', 'window:cursorScreenPoint',
    'window:glassWorks', 'window:isMaximized', 'window:menu-state', 'window:minimize',
    'window:new', 'window:openFolderNew', 'window:overlay', 'window:reload-workspace',
    'window:setGlass', 'window:setZoom', 'window:toggle-devtools', 'window:toggleMaximize',
    'startup:mainStats', 'toolchain:texBib', 'mcp:status', 'mcp:setEnabled', 'mcp:publishState',
    'acp:detect', 'zotero:probe', 'doi:search', 'templates:universeIndex'
  ]);

  async function call(fn, args) {
    if (typeof fn !== 'string') throw new Error('missing fn');
    if (process.env.TYPWRITER_TRACE) {
      console.log(`[rpc] ${fn} ${JSON.stringify(args || []).slice(0, 140)}`);
    }
    const h = handlers[fn];
    if (!h) {
      if (SILENT.has(fn)) return null;
      throw new Error(`typwriter: 未实现的通道 ${fn}`);
    }
    // 保存设置时工具目录真变了才作废缓存。放在 call() 里而不是 settings:set 的处理函数里：
    // 宿主层（orca-rpc.js）会整个替换那个处理函数，这里是所有通道的必经之路。
    let dirsBefore = null;
    if (fn === 'settings:set' || fn === 'settings:replace') {
      // 先把设置读进来，否则「之前」看到的可能是一个还没加载的空状态
      try {
        await store.getSettings();
      } catch {
        /* 读不到就按现状比较 */
      }
      dirsBefore = toolchainKey();
    }
    const value = await h(...args);
    if (dirsBefore !== null && toolchainKey() !== dirsBefore) invalidateToolchainCache();
    return value;
  }

  return {
    call,
    handlers,
    SILENT,
    /** 宿主与 typst:tinymist:* 共用的那一个安装器（见上） */
    tinymistInstaller: tinymist,
    invalidateToolchainCache,
    getExtraBinDirs,
    /** 接上 Orca 设置里的 toolchainBinDir（宿主调用；createDispatch 的调用方不透传它） */
    setOrcaToolchainBinDirSource: (get) => {
      orcaToolchainBinDir = typeof get === 'function' ? get : () => '';
    }
  };
}

/** tinymist --version 只跑一次：结果缓存，`source` 是 Texpile 的 TinymistInfo 契约字段。
 *  必须是异步的：宿主与整个 DSH 共用一条事件循环，同步 spawn 会把面板正要加载的那批静态文件
 *  全卡在后面（杀毒软件第一次扫一个大体积 exe 可能要好几秒）。
 *
 *  没装（program 为 null）或跑不起来时返回 null——安装器的 probe 就是它，靠这个 null 判断要不要下载。
 *  `run` 只为测试替换：默认真的去跑 `<command> --version`。 */
export function tinymistInfo(program, probes, run = runVersion) {
  if (!program?.command) return null;
  const { command, source } = program;
  if (probes.has(command)) return probes.get(command);
  const probe = (async () => {
    let out = '';
    try {
      out = await run(command);
    } catch {
      return null;
    }
    const version =
      /Build Git Describe:\s*v?([0-9][^\s]*)/i.exec(out)?.[1] ??
      /^\s*tinymist\s+v?([0-9][^\s]*)/im.exec(out)?.[1] ??
      null;
    const typstVersion = /Typst Version:\s*v?([0-9][^\s]*)/i.exec(out)?.[1] ?? null;
    return {
      command,
      version: version ?? 'unknown',
      typstVersion: typstVersion ?? 'unknown',
      source
    };
  })();
  probes.set(command, probe);
  return probe;
}

function runVersion(command) {
  return new Promise((resolve, reject) => {
    execFile(command, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** Preferences 里逐行显示的探测结果，每次进面板都会问一遍。
 *  tinymist 那一行的版本读的是 typst:resolve，但探针里也得有它（应用按 id 取）；
 *  typst / pandoc / python / git 与 TeX 工具一起报，Word 导出和 MCP 用的也是同一批目录。 */
const PROBE_TOOLS = [
  'tinymist',
  'typst',
  'pandoc',
  'python',
  'git',
  'latexmk',
  'pdflatex',
  'lualatex',
  'xelatex',
  'biber',
  'bibtex',
  'latexindent',
  'synctex'
];
const PROBE_TTL_MS = 10 * 60_000;
let probeCache = { key: '', at: 0, value: null };

/** 逐个工具找可执行文件，返回 Texpile 的 ToolProbe[]：{ id, found, command, detail }。
 *  结果缓存十分钟，`refresh` 强制重探。缓存键带上工具目录：目录一变就不会端出旧结果，
 *  invalidateToolchainCache() 则把缓存整个丢掉。 */
async function probeTools({ binDir, extraDirs = [] } = {}, refresh = false) {
  const key = JSON.stringify([String(binDir || ''), ...userToolDirs({ toolchainDirs: extraDirs })]);
  const fresh = probeCache.key === key && probeCache.value && Date.now() - probeCache.at < PROBE_TTL_MS;
  if (fresh && !refresh) return probeCache.value;
  const dirs = resolveToolDirs({ binDir, extraDirs });
  const value = await Promise.all(
    PROBE_TOOLS.map(async (id) => {
      const command = findExecutable(id, { dirs });
      return command
        ? { id, found: true, command, detail: command }
        : { id, found: false, command: id };
    })
  );
  probeCache = { key, at: Date.now(), value };
  return value;
}

/** toolchain:dirForms —— Texpile 用它把设置里的目录写法补成绝对/真实路径 */
function dirForms(entry) {
  const text = String(entry ?? '').trim();
  const absolute = text ? resolve(text) : '';
  let real = absolute;
  try {
    real = realpathSync(absolute);
  } catch {
    /* 目录不存在：real 与 absolute 相同即可 */
  }
  return {
    absolute,
    // 网页宿主没有"便携版应用"概念，永远返回绝对路径写法
    relative: null,
    exists: !!absolute && existsSync(absolute),
    real
  };
}

// ---- Typst 包（只读）----

/** 包说明：`@命名空间/包名:主.次.修订`。三段都只允许字母、数字、下划线、连字符——它们会原样拼成
 *  缓存目录下的路径，所以正则就得把 `..`、斜杠、反斜杠、盘符、冒号全部挡在外面。 */
const PACKAGE_SPEC = /^@([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+):(\d+\.\d+\.\d+)$/;
/** 包里只读这些文本文件：源码、清单，以及 typst 能读进来的数据。图片、字体与「跳回源码」无关。 */
const PACKAGE_TEXT_EXT = new Set(['.typ', '.toml', '.txt', '.md', '.json', '.yaml', '.yml', '.csv', '.tsv', '.bib', '.xml']);
/** 一个包最多读多少：一个异常大的包不该把宿主的事件循环和内存吃光 */
const PACKAGE_FILE_LIMIT = 2000;
const PACKAGE_FILE_BYTES = 2 * 1024 * 1024;
const PACKAGE_TOTAL_BYTES = 16 * 1024 * 1024;

/** 解析包说明，得到 { namespace, name, version }；不合规返回 null */
export function parseTypstPackageSpec(spec) {
  const m = PACKAGE_SPEC.exec(typeof spec === 'string' ? spec.trim() : '');
  return m ? { namespace: m[1], name: m[2], version: m[3] } : null;
}

/** Typst 的包缓存目录，优先级从高到低：TYPST_PACKAGE_CACHE_PATH / TYPST_PACKAGE_PATH
 *  （typst 自己认的环境变量，多个目录按平台分隔符拆开），然后是各平台的默认数据目录。 */
export function typstPackageDirs(env = process.env) {
  const configured = env.HOME || env.USERPROFILE;
  const home = typeof configured === 'string' && configured ? configured : homedir();
  const xdg = (name, fallback) => (typeof env[name] === 'string' && env[name].trim() ? env[name] : fallback);
  const out = [];
  for (const key of ['TYPST_PACKAGE_CACHE_PATH', 'TYPST_PACKAGE_PATH']) {
    if (typeof env[key] === 'string') out.push(...env[key].split(delimiter));
  }
  if (typeof env.LOCALAPPDATA === 'string') out.push(join(env.LOCALAPPDATA, 'typst', 'packages'));
  if (typeof env.APPDATA === 'string') out.push(join(env.APPDATA, 'typst', 'packages'));
  out.push(join(home, 'Library', 'Caches', 'typst', 'packages'));
  out.push(join(home, 'Library', 'Application Support', 'typst', 'packages'));
  out.push(join(xdg('XDG_CACHE_HOME', join(home, '.cache')), 'typst', 'packages'));
  out.push(join(xdg('XDG_DATA_HOME', join(home, '.local', 'share')), 'typst', 'packages'));
  out.push(join(home, '.cache', 'typst', 'packages'));
  out.push(join(home, '.local', 'share', 'typst', 'packages'));
  return cleanDirList(out);
}

/** 递归读一个包目录里的文本文件，返回 { "包内相对路径": 内容 }（正斜杠分隔）；一个都没有返回 null。
 *  不跟随符号链接：包目录里的链接可能指向缓存之外。 */
async function readPackageFiles(dir) {
  const files = {};
  let count = 0;
  let total = 0;
  const walk = async (at, rel) => {
    const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (count >= PACKAGE_FILE_LIMIT || total >= PACKAGE_TOTAL_BYTES) return;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(at, e.name), path);
      else if (e.isFile() && PACKAGE_TEXT_EXT.has(extname(e.name).toLowerCase())) {
        const file = join(at, e.name);
        const size = (await stat(file).catch(() => null))?.size ?? 0;
        if (size > PACKAGE_FILE_BYTES) continue;
        const text = await readFile(file, 'utf8').catch(() => null);
        if (text === null) continue;
        files[path] = text;
        count += 1;
        total += size;
      }
    }
  };
  await walk(dir, '');
  return count ? files : null;
}

/**
 * typst:packageFiles —— 渲染端用包里的源码解析 `@preview/...` 里的定义（「公式跳回源码」）。
 * 返回 { "typst.toml": "...", "lib.typ": "...", "src/x.typ": "..." }；包不存在、说明不合规、
 * 或者目录经符号链接指到了缓存之外，一律返回 null（渲染端拿 null 当「这个包读不到」）。
 */
export async function typstPackageFiles(spec, env = process.env) {
  const parsed = parseTypstPackageSpec(spec);
  if (!parsed) return null;
  for (const root of typstPackageDirs(env)) {
    const dir = join(root, parsed.namespace, parsed.name, parsed.version);
    // 真实路径必须还在缓存根目录里：三段路径已过正则，能越界的只剩符号链接
    const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)].map((p) => p.catch(() => null)));
    if (!realRoot || !realDir) continue;
    const inside = relative(realRoot, realDir);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue;
    const files = await readPackageFiles(dir);
    if (files) return files;
  }
  return null;
}
