// 自带 tinymist / typst 的下载安装器。
//
// 为什么需要它：插件包在 npm 上不带 `bin/`（gitignore 掉了，打包时也没有），而写作台的
// 预览、LSP 诊断、终端里的 `typst compile` 全指望 `bin/` 里那两份二进制（见 lsp.js#exe()
// 与 term.js 的 PATH 前置）。干净机器上 PATH 里同样没有 → 开箱即用不成立。
//
// 所以这里把「安装」做成真的：按当前平台挑官方 release 的 asset，下载 → 校验（能跑起来才算
// 装好）→ 解包 → 落到 <插件>/bin/，并把进度和结果用 SSE 广播给面板（契约见 app.d.ts 的
// TinymistInstallStep / TinymistInstallResult）。
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** 与随包测试过的那两份对齐（tinymist v0.15.12 / typst 0.15.1） */
export const TINYMIST_VERSION = '0.15.12';
export const TYPST_VERSION = '0.15.1';

/**
 * Which releases the digests below were taken from, written down separately from the versions so a
 * bump of TINYMIST_VERSION / TYPST_VERSION that forgets the digests is caught by
 * pinnedDigestMismatch() BEFORE anything is downloaded, instead of by a failed verification after
 * the whole archive is in ("expected 5f77…, got c3e8…", which reads like a corrupt download).
 */
export const PINNED_SHA256_RELEASES = Object.freeze({ tinymist: '0.15.12', typst: '0.15.1' });

/**
 * Null when the digest table was taken from the release being installed; otherwise why it was not.
 * Digests name one archive of one release: the macOS ARM64 tinymist archive is 5f773625… in
 * v0.15.12 and c3e8673f… in v0.15.8, so a table cannot be right for both.
 */
export function pinnedDigestMismatch(
  cli,
  { releases = PINNED_SHA256_RELEASES, versions = { tinymist: TINYMIST_VERSION, typst: TYPST_VERSION } } = {}
) {
  const pinned = releases?.[cli];
  const wanted = versions?.[cli];
  if (typeof pinned !== 'string' || typeof wanted !== 'string') return `No pinned release recorded for ${cli}`;
  if (pinned !== wanted) {
    return `PINNED_SHA256 holds ${cli} ${pinned} digests but the installer wants ${wanted}: take the new release's digests (GitHub's own asset digests) before installing it`;
  }
  return null;
}

/** Pinned official GitHub Release SHA-256 checksums for every supported platform/arch. */
export const PINNED_SHA256 = Object.freeze({
	'tinymist-x86_64-pc-windows-msvc.zip': '7dfa68a764363bf825871c7d0ea302b6590a33b5b3ae43585e34d04296e987b1',
	'tinymist-aarch64-pc-windows-msvc.zip': 'c97b019b99be096000352975fff5ac5e7d6c58c31b63af3712091768f9dec455',
	'tinymist-x86_64-unknown-linux-gnu.tar.gz': '95f98715f2bc3ecff528124dd691db074c15de1fe0ed2dfa8be43dda6dbbb967',
	'tinymist-aarch64-unknown-linux-gnu.tar.gz': 'd75cabad569b8fc7d24fa326a36ce0c2e3a287c5a4f66204c1fc302185225678',
	'tinymist-aarch64-apple-darwin.tar.gz': '5f77362580b0bfc8a31b47718dfe3f426ce854d59f04030ade398f1926167b06',
	'tinymist-x86_64-apple-darwin.tar.gz': '557a9febd4320b190970ca37b8536e3789c853dcf4b435828c355b3fdb967e9d',
	'typst-x86_64-pc-windows-msvc.zip': '19ce3551153c2fe7ee9fa2f95208310c8f4d3209fedb699e0333faf8913f6736',
	'typst-aarch64-pc-windows-msvc.zip': '4ab28e1b71ec3184d38d580ab797f499b6770d952b6b19167be5cea5c2662e14',
	'typst-x86_64-unknown-linux-musl.tar.xz': 'a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c',
	'typst-aarch64-unknown-linux-musl.tar.xz': '5aa8d74a3d906e60ea12a66ac2f37f8eef1b14cbad7182a745e393a10c23dcee',
	'typst-aarch64-apple-darwin.tar.xz': '48f62ed034aa3a7978309579ac6ca00045e2ef0da73114e8af27cfd8e74dc05a',
	'typst-x86_64-apple-darwin.tar.xz': '7f9fdd9584866245de9a79e0add8f9236fae6f40a8a45e2c4771ccc14db4e0fa'
});

export async function sha256File(filePath, signal) {
	return new Promise((resolve, reject) => {
		const hash = createHash('sha256');
		const s = createReadStream(filePath, { signal });
		s.on('data', (chunk) => hash.update(chunk));
		s.on('end', () => resolve(hash.digest('hex')));
		s.on('error', reject);
	});
}

/**
 * Verify a downloaded archive against its pinned SHA-256 digest before extraction.
 * Deletes the downloaded file immediately if no digest is pinned or verification fails.
 */
export async function verifyArchiveSha256(filePath, assetName, checksums = PINNED_SHA256, signal) {
	const expected = checksums?.[assetName];
	if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) {
		await rm(filePath, { force: true }).catch(() => {});
		throw Object.assign(new Error(`Missing pinned SHA-256 digest for ${assetName}`), { reason: 'checksum' });
	}
	const actual = await sha256File(filePath, signal);
	const expectedBuf = Buffer.from(expected.toLowerCase(), 'hex');
	const actualBuf = Buffer.from(actual.toLowerCase(), 'hex');
	if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
		await rm(filePath, { force: true }).catch(() => {});
		throw Object.assign(
			new Error(`SHA-256 verification failed for ${assetName}: expected ${expected}, got ${actual}`),
			{ reason: 'checksum' }
		);
	}
	return actual;
}

const TINYMIST_REPO = 'Myriad-Dreamin/tinymist';
const TYPST_REPO = 'typst/typst';

/** 平台三元组：只列我们真正验证过「官方有对应 asset」的组合，其余报 unsupported 而不是瞎猜 */
const TARGETS = {
	'win32-x64': { triple: 'x86_64-pc-windows-msvc', kind: 'zip', exe: 'tinymist.exe', typstExe: 'typst.exe' },
	'win32-arm64': { triple: 'aarch64-pc-windows-msvc', kind: 'zip', exe: 'tinymist.exe', typstExe: 'typst.exe' },
	'linux-x64': { triple: 'x86_64-unknown-linux-gnu', kind: 'tar.gz', exe: 'tinymist', typstExe: 'typst' },
	'linux-arm64': { triple: 'aarch64-unknown-linux-gnu', kind: 'tar.gz', exe: 'tinymist', typstExe: 'typst' },
	'darwin-arm64': { triple: 'aarch64-apple-darwin', kind: 'tar.gz', exe: 'tinymist', typstExe: 'typst' },
	'darwin-x64': { triple: 'x86_64-apple-darwin', kind: 'tar.gz', exe: 'tinymist', typstExe: 'typst' }
};

export function targetFor(platform = process.platform, arch = process.arch) {
	return TARGETS[`${platform}-${arch}`] ?? null;
}

export function typstArchiveFor(target) {
	const triple = target.triple.replace(/-linux-gnu$/, '-linux-musl');
	return { triple, ext: target.kind === 'zip' ? '.zip' : '.tar.xz' };
}

async function macSystemProxyArgs(signal) {
	if (process.platform !== 'darwin') return [];
	if (process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY || process.env.all_proxy || process.env.ALL_PROXY) {
		return [];
	}
	try {
		const raw = await runTool('scutil', ['--proxy'], signal, 3000);
		const read = (key) => {
			const m = new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)`, 'm').exec(raw);
			return m ? m[1] : '';
		};
		if (read('HTTPSEnable') === '1' && read('HTTPSProxy') && read('HTTPSPort')) {
			return ['--proxy', `http://${read('HTTPSProxy')}:${read('HTTPSPort')}`];
		}
		if (read('HTTPEnable') === '1' && read('HTTPProxy') && read('HTTPPort')) {
			return ['--proxy', `http://${read('HTTPProxy')}:${read('HTTPPort')}`];
		}
		if (read('SOCKSEnable') === '1' && read('SOCKSProxy') && read('SOCKSPort')) {
			return ['--proxy', `socks5h://${read('SOCKSProxy')}:${read('SOCKSPort')}`];
		}
	} catch {
		signal.throwIfAborted();
	}
	return [];
}

/** GitHub release 的 asset 清单（一次安装只问一次；限流时退回按名字直接拼） */
const releaseAssets = new Map();
async function assetsOf(repo, tag, signal) {
	signal.throwIfAborted();
	const key = `${repo}@${tag}`;
	if (releaseAssets.has(key)) return releaseAssets.get(key);
	const url = `https://api.github.com/repos/${repo}/releases/tags/v${tag}`;
	let json = null;
	// 优先走 curl：macOS 主动读取 scutil 系统代理，避免 GUI 启动的 worker 里无代理环境变量直连卡死
	if (await hasCurl(signal)) {
		try {
			const proxyArgs = await macSystemProxyArgs(signal);
			const raw = await runTool(
				'curl',
				[
					...proxyArgs,
					'-L',
					'--fail',
					'--silent',
					'--show-error',
					'--connect-timeout',
					'10',
					'--max-time',
					'20',
					'-H',
					'accept: application/vnd.github+json',
					'-H',
					'user-agent: orca-typwriter',
					url
				],
				signal,
				25_000,
				2 * 1024 * 1024
			);
			json = JSON.parse(raw);
		} catch {
			signal.throwIfAborted();
		}
	}
	if (!json) {
		const timeoutSignal = AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : signal;
		const res = await fetch(url, {
			signal: timeoutSignal,
			headers: { accept: 'application/vnd.github+json', 'user-agent': 'orca-typwriter' }
		});
		if (!res.ok) throw new Error(`release ${repo} v${tag}: HTTP ${res.status}`);
		json = await res.json();
	}
	const assets = (json.assets || []).map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size }));
	releaseAssets.set(key, assets);
	return assets;
}

/** 在 asset 清单里挑出当前平台的那一个；挑不到就 null（调用方按 unsupported 处理）
 *
 * 必须按「<cli>-<三元组>.<ext>」精确取：同一个 release 里还有 tinymist-docs-tool-<三元组>.zip
 * 这种同名兄弟，宽松的 includes() 会先撞上它，解出来是个看不懂文档的工具。
 */
function pickAsset(assets, target, ext, cliName) {
	const wanted = assets.filter((a) => a.name.endsWith(ext) && !a.name.endsWith('.sha256'));
	const exact = wanted.find((a) => a.name === `${cliName}-${target.triple}${ext}`);
	if (exact) return exact;
	return (
		wanted.find(
			(a) => a.name.startsWith(`${cliName}-`) && a.name.includes(target.triple) && !/docs-tool|debug|\.pdb$/i.test(a.name)
		) ?? null
	);
}

/* fetch 后备下载：按 Range 续传，pipeline 统一处理背压、取消和流错误。 */
async function fetchOnce(url, dest, { signal, onProgress, received, total }) {
	const headers = { 'user-agent': 'orca-typwriter' };
	// 续传：只取还没下到的部分。GitHub 的对象存储对 Range 支持很好（206）
	if (received > 0) headers.range = `bytes=${received}-`;
	const res = await fetch(url, { signal, redirect: 'follow', headers });
	if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
	const status = res.status;
	const length = Number(res.headers.get('content-length') || 0);
	// 206：content-length 是「剩余长度」，全长要从上次的 total 推回来
	const full = status === 206 ? total || received + length : length;
	const source = res.body.getReader ? Readable.fromWeb(res.body) : res.body;
	let got = status === 206 ? received : 0;
	let last = 0;
	async function* progress(chunks) {
		for await (const chunk of chunks) {
			got += chunk.length;
			const now = Date.now();
			if (now - last > 120) {
				last = now;
				onProgress({ phase: 'download', received: got, total: full });
			}
			yield chunk;
		}
	}
	await pipeline(source, progress, createWriteStream(dest, { flags: status === 206 ? 'a' : 'w' }), { signal });
	signal.throwIfAborted();
	onProgress({ phase: 'download', received: got, total: full || got });
	return { received: got, total: full };
}

async function download(url, dest, { signal, onProgress, total }) {
	// curl 优先：它跟随系统代理设置（Windows 的 WinINET / macOS 的系统代理），而这台机器上
	// Node 的直连会 UND_ERR_CONNECT_TIMEOUT；curl 还自带重试与断点续传（-C -）。
	signal.throwIfAborted();
	if (await hasCurl(signal)) return downloadViaCurl(url, dest, { signal, onProgress, total });

	let received = 0;
	let known = total || 0;
	// 四次尝试 + Range 续传：GitHub release 的直连会中途断
	for (let attempt = 0; attempt < 4; attempt++) {
		signal.throwIfAborted();
		const r = await fetchOnce(url, dest, { signal, onProgress, received, total: known });
		if (r.total) known = r.total;
		received = r.received;
		if (!known || received >= known) return received;
	}
	throw new Error(`下载未完成（${received}/${known || '?'} 字节）`);
}

// 取消和超时都等到 close 再返回，避免清理临时目录时子进程仍在写文件。
function runTool(command, args, signal, timeoutMs, maxOutput = 8192) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		let stdoutBytes = 0;
		let failure;
		const stop = (error) => {
			if (failure) return;
			failure = error;
			try {
				child.kill('SIGKILL');
			} catch {
				/* 子进程已退出时仍等 close 收尾 */
			}
		};
		const abort = () => stop(signal.reason);
		const timer = setTimeout(() => stop(new Error(`${command} timed out`)), timeoutMs);
		const capture = (chunk, isStdout) => {
			if (isStdout && maxOutput > 8192) {
				stdoutBytes += chunk.length;
				if (stdoutBytes > maxOutput) {
					stop(new Error(`${command} output exceeded ${maxOutput} bytes`));
					return;
				}
				output += chunk;
				return;
			}
			output = (output + chunk).slice(-8192);
		};
		child.stdout?.on('data', (chunk) => capture(chunk, true));
		child.stderr?.on('data', (chunk) => capture(chunk, false));
		for (const stream of [child.stdout, child.stderr]) {
			stream?.on('error', stop);
		}
		child.on('error', (error) => { failure ??= error; });
		child.once('close', (code) => {
			clearTimeout(timer);
			signal.removeEventListener('abort', abort);
			if (failure) reject(failure);
			else if (code === 0) resolve(output);
			else reject(new Error(output.trim() || `${command} exit ${code}`));
		});
		signal.addEventListener('abort', abort, { once: true });
		if (signal.aborted) abort();
	});
}

async function hasCurl(signal) {
	try {
		await runTool('curl', ['--version'], signal, 5000);
		return true;
	} catch {
		signal.throwIfAborted();
		return false;
	}
}

async function downloadViaCurl(url, dest, { signal, onProgress, total }) {
	const proxyArgs = await macSystemProxyArgs(signal);
	const args = [...proxyArgs, '-L', '--fail', '--silent', '--show-error', '--connect-timeout', '15', '--retry', '3', '--retry-delay', '2', '-C', '-', '-o', dest, url];
	// curl 的进度在 stderr 上是一堆 \r，不如直接看落盘大小：稳定、也不依赖版本
	let active = true;
	const tick = setInterval(() => {
		stat(dest).then((s) => {
			if (active && !signal.aborted) onProgress({ phase: 'download', received: s.size, total: total || 0 });
		}).catch(() => {});
	}, 300);
	try {
		await runTool('curl', args, signal, 15 * 60_000);
	} finally {
		active = false;
		clearInterval(tick);
	}
}

/** 用系统 tar 解包：Windows 10+ 的 bsdtar 能读 zip，GNU tar / bsdtar 都能读 tar.gz 和 tar.xz */
function untar(archive, dir, signal) {
	return runTool('tar', ['-xf', archive, '-C', dir], signal, 120_000);
}

/** 解包目录里按文件名找可执行文件（release 里可能在根，也可能套一层目录） */
async function findBinary(dir, name, signal) {
	const stack = [dir];
	while (stack.length) {
		signal.throwIfAborted();
		const at = stack.pop();
		let entries;
		try {
			entries = await readdir(at, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const full = join(at, e.name);
			if (e.isDirectory()) stack.push(full);
			else if (e.name === name) return full;
		}
	}
	return null;
}

/** 跑一次 --version 拿到版本号；跑不起来 = 这份二进制在这个平台上不能用。
 *  文件不是可执行的格式时 spawn 会同步抛错（Windows 上 EFTYPE），这里一并算作跑不起来。 */
async function probeVersion(exe, signal) {
	try {
		return { ok: true, out: await runTool(exe, ['--version'], signal, 15_000) };
	} catch {
		signal.throwIfAborted();
		return { ok: false, out: '' };
	}
}

function tinymistVersionOf(out) {
	return (
		/Build Git Describe:\s*v?([0-9][^\s]*)/i.exec(out)?.[1] ??
		/^\s*tinymist\s+v?([0-9][^\s]*)/im.exec(out)?.[1] ??
		null
	);
}

/**
 * 一次安装 = 一份 pin 住的 tinymist（+ typst CLI）。
 *
 * probe / forget 由宿主注入（rpc.js），约定如下：
 *   probe() → 托管目录里**没有**可用的 tinymist 时返回 null；有则返回
 *             { command, version, typstVersion, source }。install() 用它判断要不要下载，
 *             所以「没装」必须是 null：以前宿主另建过一个安装器，probe 在没装时返回
 *             { available: false }——对象恒为真，install() 第一行就直接返回成功，什么也不下载。
 *   forget() → 丢掉宿主缓存的探测结果（版本探测 + 工具探测），下次 probe() 重新读盘、重新跑 --version。
 *
 * beforeRemove 可选：删/覆盖托管二进制之前调用。Windows 上正在运行的 exe 删不掉也覆盖不了，
 * 宿主用它先收掉从这个目录启动的 tinymist lsp。
 */
export class TinymistInstaller {
	constructor({ binDir, emit, logger, probe, forget, beforeRemove }) {
		this.binDir = binDir;
		this.emit = emit || (() => {});
		this.logger = logger;
		this.probe = probe;
		this.forget = forget;
		this.beforeRemove = beforeRemove;
		this.running = null;
		this.abort = null;
		this.step = null;
	}

	/** 当前平台能不能装：不联网，只看有没有对应三元组 */
	get supported() {
		return !!targetFor();
	}

	async status() {
		// installed 只反映「托管目录里那份能跑」：probe 在没装或装坏了时都返回 null
		const info = (await this.probe?.()) ?? null;
		return {
			pinned: TINYMIST_VERSION,
			supported: this.supported,
			installed: info?.command ? { command: info.command, version: info.version, typstVersion: info.typstVersion } : null,
			step: this.step
		};
	}

	#progress(step) {
		this.step = step;
		this.emit('typst:tinymist:progress', step);
	}

	#finish(result) {
		this.step = null;
		this.emit('typst:tinymist:finished', result);
		return result;
	}

	install() {
		if (this.running) return this.running;
		this.abort = new AbortController();
		this.running = this.#run(this.abort.signal).finally(() => {
			this.running = null;
			this.abort = null;
		});
		return this.running;
	}

	async cancel() {
		const running = this.running;
		this.abort?.abort();
		await running;
	}

	async #run(signal) {
		let work = null;
		try {
			// 初次探测也属于本次安装，期间收到 cancel 不应再发起下载。
			this.#progress({ phase: 'prepare', tool: 'tinymist', received: 0, total: 0 });
			const now = await this.probe?.();
			signal.throwIfAborted();
			if (now?.command) {
				return this.#finish({ ok: true, command: now.command, version: now.version, typstVersion: now.typstVersion });
			}

			const target = targetFor();
			if (!target) {
				return this.#finish({
					ok: false,
					reason: 'unsupported',
					detail: `没有为 ${process.platform}/${process.arch} 提供预编译的 tinymist；请自行安装后放进 PATH。`
				});
			}

			// the digest table must belong to the release about to be downloaded: said before a
			// single byte is fetched, not after the whole archive has arrived and fails verification
			const stale = pinnedDigestMismatch('tinymist');
			if (stale) return this.#finish({ ok: false, reason: 'checksum', detail: stale });
			await mkdir(this.binDir, { recursive: true });
			work = await mkdtemp(join(tmpdir(), 'typwriter-tinymist-'));

			const tinymist = await this.#asset(TINYMIST_REPO, TINYMIST_VERSION, target, target.kind === 'zip' ? '.zip' : '.tar.gz', signal);
			if (!tinymist) {
				return this.#finish({
					ok: false,
					reason: 'unsupported',
					detail: `tinymist v${TINYMIST_VERSION} 的发布里没有 ${target.triple} 的包。`
				});
			}
			await this.#place('tinymist', tinymist, target.exe, work, signal);

			// typst CLI：编译走终端里的 `typst compile`，缺了它只有预览能看、编译仍会失败。
			// 属于尽力而为：失败只记日志，不让整次「安装 tinymist」失败。
			try {
				const staleTypst = pinnedDigestMismatch('typst');
				if (staleTypst) throw Object.assign(new Error(staleTypst), { reason: 'checksum' });
				const archive = typstArchiveFor(target);
				this.#progress({ phase: 'prepare', tool: 'typst', received: 0, total: 0 });
				const typst = await this.#asset(TYPST_REPO, TYPST_VERSION, archive, archive.ext, signal);
				if (typst) await this.#place('typst', typst, target.typstExe, work, signal);
				else this.logger?.write?.(`[tinymist] typst v${TYPST_VERSION} 没有 ${archive.triple} 的包，跳过`);
			} catch (e) {
				signal.throwIfAborted();
				this.logger?.write?.(`[tinymist] typst CLI 安装失败（不影响 tinymist）: ${e.message || e}`);
			}

			this.forget?.();
			const info = await this.probe?.();
			signal.throwIfAborted();
			if (!info?.command) {
				return this.#finish({
					ok: false,
					reason: 'broken',
					detail: '文件已解出，但 tinymist 跑不起来（版本号读不到）。请检查杀毒软件或系统架构。'
				});
			}
			return this.#finish({ ok: true, command: info.command, version: info.version, typstVersion: info.typstVersion });
		} catch (e) {
			if (signal.aborted) {
				return this.#finish({ ok: false, reason: 'cancelled', detail: '安装已取消。' });
			}
			const reason =
				e?.reason ??
				(e?.code === 'ENOSPC'
					? 'disk'
					: /fetch failed|ENOTFOUND|EAI_AGAIN|network|HTTP \d/i.test(String(e?.message))
						? 'offline'
						: 'download');
			this.logger?.write?.(`[tinymist] install failed: ${e?.stack || e}`);
			return this.#finish({ ok: false, reason, detail: String(e?.message || e) });
		} finally {
			if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
		}
	}

	async #asset(repo, version, target, ext, signal) {
		const cliName = repo.split('/')[1].toLowerCase();
		let assets;
		try {
			assets = await assetsOf(repo, version, signal);
			signal.throwIfAborted();
		} catch (e) {
			signal.throwIfAborted();
			// 限流/断网时退回按发布页的命名直接拼（GitHub 会 302 到对象存储）
			const name = `${cliName}-${target.triple}${ext}`;
			this.logger?.write?.(`[tinymist] release API 不可用（${e.message || e}），改按命名猜测 ${name}`);
			return { name, url: `https://github.com/${repo}/releases/download/v${version}/${name}` };
		}
		return pickAsset(assets, target, ext, cliName);
	}

	async #place(tool, asset, exeName, work, signal) {
		const archive = join(work, asset.name);
		const step = (s) => this.#progress({ ...s, tool });
		step({ phase: 'download', received: 0, total: asset.size || 0 });
		await download(asset.url, archive, {
			signal,
			total: asset.size || 0,
			onProgress: step
		});
		signal.throwIfAborted();
		const archiveBytes = (await stat(archive)).size;
		if (!archiveBytes) throw new Error('下载得到空文件');

		step({ phase: 'verify', received: archiveBytes, total: archiveBytes });
		if (asset.size && archiveBytes !== asset.size) {
			await rm(archive, { force: true }).catch(() => {});
			throw Object.assign(new Error(`大小不符：期望 ${asset.size}，实际 ${archiveBytes}`), { reason: 'checksum' });
		}
		await verifyArchiveSha256(archive, asset.name, PINNED_SHA256, signal);
		signal.throwIfAborted();

		step({ phase: 'extract', received: archiveBytes, total: archiveBytes });
		const dir = join(work, `x-${exeName}`);
		await mkdir(dir, { recursive: true });
		await untar(archive, dir, signal);

		const found = await findBinary(dir, exeName, signal);
		signal.throwIfAborted();
		if (!found) {
			const seen = await readdir(dir, { recursive: true }).catch(() => []);
			throw Object.assign(new Error(`包内找不到 ${exeName}（解出：${seen.slice(0, 6).join(', ')}）`), { reason: 'extract' });
		}

		const dest = join(this.binDir, exeName);
		// 覆盖之前先让宿主收掉可能正在运行的那一份：Windows 上运行中的 exe 覆盖不了
		if (tool === 'tinymist') await this.beforeRemove?.();
		signal.throwIfAborted();
		await copyFile(found, dest);
		if (process.platform !== 'win32') await chmod(dest, 0o755);

		const version = await probeVersion(dest, signal);
		if (!version.ok) throw Object.assign(new Error(`${exeName} 解出后无法运行`), { reason: 'broken' });
		this.logger?.write?.(`[tinymist] ${exeName} 已安装（${tinymistVersionOf(version.out) ?? 'unknown'}）`);
	}

	async remove() {
		// Windows 上运行中的 exe 删不掉：先让宿主收掉从这个目录启动的 tinymist lsp
		await this.beforeRemove?.();
		const left = [];
		for (const n of ['tinymist.exe', 'tinymist', 'typst.exe', 'typst']) {
			const target = join(this.binDir, n);
			await rm(target, { force: true }).catch(() => {});
			// rm 的错误上面吞掉了（没装是正常的）：删完再看一眼磁盘，还留着就是被占用
			if (await stat(target).then(() => true, () => false)) left.push(n);
		}
		this.forget?.();
		if (left.length) {
			return {
				ok: false,
				reason: 'disk',
				detail: `未能删除 ${left.join('、')}：文件正在被使用，请关闭预览和终端后重试。`
			};
		}
		return { ok: true };
	}
}
