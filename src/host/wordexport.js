// Word 导出（L2Word-mathtype 流水线）的宿主侧：
// - doctor 体检：spawn L2Word 的 doctor.py --json，把环境逐项（MathType / Word / pandoc / Python 依赖）
//   的结构化结果交回给设置面板、导出入口与 MCP。缺没缺件由 evaluateDoctorReport() 从报告里算。
// - skill 部署：把 vendor/L2Word 的 scripts/references 复制进 DSH 的技能目录，并生成一份
//   Typst 入口的 SKILL.md——AGENT 对话驱动导出时读的就是这份操作手册。
// L2Word（MIT）本体在 vendor/L2Word，随插件分发。
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideRoots } from './fsops.js';
import { buildToolEnv, extraDirsOf, findExecutable } from './programs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, '..', '..', 'vendor', 'L2Word');
const SKILL_DIR_NAME = 'l2word-typst';

/**
 * Python 解释器候选，按尝试顺序：python、python3（非 Windows 上 python3 在前，那边 `python` 可能是 2 或没有），
 * Windows 再加 py 启动器（命令是 `py -3`）。用户配置的工具目录（extraDirs）排在 PATH 前面。
 * 找不到的候选不列；一个都没有时保留裸的 `python`，让启动时拿到系统给的错误再报给用户。
 */
export function pythonCandidates({ binDir, extraDirs = [], env = process.env } = {}) {
	const names = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
	const out = [];
	for (const name of names) {
		const command = findExecutable(name, { binDir, extraDirs, env });
		if (command) out.push({ command, args: [] });
	}
	if (process.platform === 'win32') {
		const launcher = findExecutable('py', { binDir, extraDirs, env });
		if (launcher) out.push({ command: launcher, args: ['-3'] });
	}
	return out.length ? out : [{ command: 'python', args: [] }];
}

/**
 * 跑一段 python 脚本收集 stdout，逐个候选解释器试，第一个正常退出（退出码 0）的为准。
 * 不能把「启动成功」当成「有 Python」：Windows 上 `python` 常是微软商店的占位程序，
 * 起得来、却以 9009 退出——所以每个候选都要看退出码，不行就换下一个。
 * 不经过 shell：参数原样交给解释器，路径里有空格、有引号都不用拼命令行。
 *
 * 返回 { ok, code, out, err, python }；全都起不来时返回 { ok: false, error }。
 * spawn 可选：起进程的实现，默认 node:child_process 的（测试用它替身）。
 */
function runPython(args, { cwd, binDir, extraDirs = [], env = process.env, timeoutMs = 90_000, spawn: spawnImpl = spawn } = {}) {
	return new Promise((resolve) => {
		const candidates = pythonCandidates({ binDir, extraDirs, env });
		const childEnv = buildToolEnv({ binDir, extraDirs, env });
		let child = null;
		/** 第一个「起得来但没跑成」的结果：所有候选都不行时拿它报错，比 ENOENT 有信息量 */
		let failed = null;
		const finish = (result) => {
			clearTimeout(timer);
			resolve(result);
		};
		const next = (i) => {
			if (i >= candidates.length) {
				finish(
					failed ?? {
						ok: false,
						error: 'python 不可用（ENOENT）。请安装 Python 3，或把它所在目录加进偏好设置的工具目录。'
					}
				);
				return;
			}
			const { command, args: prefix } = candidates[i];
			const current = { out: '', err: '' };
			let done = false;
			try {
				child = spawnImpl(command, [...prefix, ...args], { cwd, env: childEnv, windowsHide: true });
			} catch (e) {
				failed ??= { ok: false, error: `无法启动 python：${String(e?.message || e)}` };
				next(i + 1);
				return;
			}
			child.stdout?.on('data', (d) => (current.out += d));
			child.stderr?.on('data', (d) => (current.err += d));
			// 一个候选只结算一次（error 之后有的平台还会再来 close）
			child.once('error', (e) => {
				if (done) return;
				done = true;
				// ENOENT 不值得报给用户（后面还有候选）；别的启动错误（EACCES 等）留作最终的错误说明
				if (e?.code && e.code !== 'ENOENT') failed ??= { ok: false, error: `无法启动 python（${e.code}）` };
				next(i + 1);
			});
			child.once('close', (code) => {
				if (done) return;
				done = true;
				if (code === 0) {
					finish({ ok: true, code, out: current.out, err: current.err, python: { command, args: prefix } });
					return;
				}
				failed ??= { ok: false, code, out: current.out, err: current.err };
				next(i + 1);
			});
		};
		const timer = setTimeout(() => {
			child?.kill();
			finish({ ok: false, error: `体检超时（${Math.round(timeoutMs / 1000)}s）` });
		}, timeoutMs);
		next(0);
	});
}

/**
 * 从 doctor.py --json 的报告里算出每一项的状态。
 *
 * 为什么不看看退出码了事：`doctor.py --json` 的分支先于结论判定，缺 pandoc / Word / MathType
 * 时照样退出 0——按退出码算出来的 blocked 永远是 false。规则与 doctor.py 的 verdict() 一致，
 * 多出一条：当前解释器没有 pywin32 时，只要机器上另有一套装齐了（interpreters 里的 ready）也算过。
 *
 * 返回 { blocked, checks, blockers }：
 *   checks   每项 { id, label, ok, detail? }，id 就是报告里的字段路径
 *   blockers 没过的那些 { id, message }，message 是照搬 doctor.py 的处置建议
 */
export function evaluateDoctorReport(report) {
	const r = report && typeof report === 'object' ? report : {};
	const section = (v) => (v && typeof v === 'object' ? v : {});
	const mathType = section(r.mathType);
	const word = section(r.word);
	const deps = section(r.deps);
	const tools = section(r.tools);
	const interpreters = Array.isArray(r.interpreters) ? r.interpreters.filter((i) => i && typeof i === 'object') : [];
	// 另一套能跑流水线的 Python（interpreters 里的 ready = win32com + lxml + docx 都能导入）
	const alternative = interpreters.find((i) => i.ready === true) ?? null;

	const checks = [];
	const blockers = [];
	const check = (id, label, ok, message, detail) => {
		checks.push({ id, label, ok: Boolean(ok), ...(detail ? { detail } : {}) });
		if (!ok) blockers.push({ id, message });
	};

	const dotm = typeof mathType.addin_dotm === 'string' ? mathType.addin_dotm : '';
	check(
		'mathType.dir',
		'MathType',
		mathType.dir,
		'未找到 MathType 安装 —— 后端无法落地，必须先装 MathType 7 桌面完整版',
		mathType.dir
	);
	check(
		'mathType.prog_id',
		'Equation.DSMT4 ProgID',
		mathType.prog_id,
		'Equation.DSMT4 未注册 —— Word 无法创建 MathType OLE 对象'
	);
	check(
		'mathType.addin_dotm',
		'MathType Commands add-in',
		mathType.addin_dotm,
		'MathType 安装目录里没有 Office Support\\*\\MathType Commands*.dotm —— 安装不完整，需要修复安装',
		dotm.split(/[\\/]/).pop()
	);
	check('word.registered', 'Microsoft Word', word.registered, '未检测到桌面版 Word（LibreOffice/WPS 不替代）', word.version);
	check(
		'word.addin',
		'Word STARTUP add-in',
		word.addin,
		'加载项不在 Word STARTUP 中 —— S4 无法调用 Toggle TeX。' +
			(dotm
				? `把 "${dotm}" 复制到 ${word.startup_dir ?? '%APPDATA%\\Microsoft\\Word\\STARTUP'}`
				: '先修复 MathType 安装')
	);
	check('deps.lxml', 'Python lxml', deps.lxml, '缺少 Python 依赖 lxml（pip install lxml）');
	check('deps.python-docx', 'python-docx', deps['python-docx'], '缺少 Python 依赖 python-docx（pip install python-docx）');
	// 当前解释器没有 pywin32 时，机器上另有一套装齐了的（ready）也算过：流水线换那套解释器跑
	check(
		'deps.pywin32',
		'pywin32',
		deps.pywin32 || alternative,
		'全机找不到装了 pywin32 的 Python（pip install pywin32）',
		!deps.pywin32 && alternative ? alternative.path : undefined
	);
	check(
		'tools.pandoc',
		'pandoc',
		tools.pandoc,
		'未找到 pandoc —— S3 无法生成 docx（winget install JohnMacFarlane.Pandoc）',
		tools.pandoc
	);
	return { blocked: blockers.length > 0, checks, blockers };
}

/**
 * 环境体检：doctor.py --json 的结构化结果（mathType/word/python/deps 各项）加上逐项判定。
 * extraDirs / getExtraDirs 二选一：用户配置的工具目录，找 python 与 pandoc 时排在 PATH 前面。
 * env / spawn 可选：找解释器时读的环境、起进程的实现（测试用）。
 */
export async function doctor({ binDir, extraDirs, getExtraDirs, env, spawn } = {}) {
	const dirs = extraDirs ?? extraDirsOf(getExtraDirs);
	const metadata = { platform: process.platform, platformSupported: process.platform === 'win32', vendorDir: VENDOR };
	if (!metadata.platformSupported) {
		metadata.platformNote = 'Native MathType OLE (Equation.DSMT4) requires Windows, desktop Microsoft Word, MathType 7 and pywin32.';
	}
	const failure = (error) => {
		const result = { ...metadata, ok: false, error };
		// Keep checks/report absent on failure. Local executable discovery works even without doctor.py.
		if (!metadata.platformSupported) {
			const options = { binDir, extraDirs: dirs, env };
			result.localTools = {
				python: Boolean(findExecutable('python3', options) || findExecutable('python', options)),
				pandoc: Boolean(findExecutable('pandoc', options))
			};
		}
		return result;
	};
	if (!existsSync(join(VENDOR, 'scripts', 'doctor.py'))) {
		return failure('vendor/L2Word 缺失（插件安装不完整）');
	}
	const r = await runPython(['scripts/doctor.py', '--json'], { cwd: VENDOR, binDir, extraDirs: dirs, env, spawn });
	if (!r.ok && !r.out) return failure(r.error || r.err || `doctor 退出码 ${r.code}`);
	// doctor 在缺件时也会打印 JSON（--json 分支先于退出码判定），优先解析
	const jsonStart = r.out.indexOf('{');
	const jsonEnd = r.out.lastIndexOf('}');
	if (jsonStart >= 0 && jsonEnd > jsonStart) {
		try {
			const report = JSON.parse(r.out.slice(jsonStart, jsonEnd + 1));
			// 出口码不可信（恒为 0）：缺没缺件只能从报告里算
			const { blocked, checks, blockers } = evaluateDoctorReport(report);
			return { ...metadata, ok: true, report, blocked: blocked || !metadata.platformSupported, checks, blockers, python: r.python };
		} catch {
			/* 落到通用错误 */
		}
	}
	return failure((r.err || r.out || '').slice(-400) || `doctor 退出码 ${r.code}`);
}

// Match complete commands before looking for literal [ref...] text, so a valid
// \hyperref[ref:one]{...} and image filenames are never counted as citations.
const TEX_TOKENS = new RegExp([
	/\\[%$\\]|%[^\r\n]*/,
	/\\begin\{verbatim\}[\s\S]*?\\end\{verbatim\}/,
	/\\hyperref\s*\[[^\]]*\]\s*\{(?<empty>\s*\})?/,
	/\\includegraphics\*?\s*(?:\[[^\]]*\]\s*)?\{(?<image>[^{}]*)\}/,
	/(?<ref>(?<![\w.+-])@(?:ref|eq)[\w.:-]*|\[ref[^[\]\r\n]*\]|\{\[\}ref[^\r\n{}]*\{\]\})/,
	/(?<call>\\?#(?:cite|ref|figure)\s*\((?:(?:[^()\r\n]|\([^()\r\n]*\))*\))?)/,
	/\\begin\{(?<env>math|displaymath|equation|eqnarray|align|alignat|flalign|gather|multline)\*?\}/,
	/(?<display>\\\[|\$\$)/
].map((pattern) => pattern.source).join('|'), 'g');

/** Scan once in source order. File checks are separate so RPC and MCP can gate every path. */
function scanConvertedTex(tex) {
	const stats = { mathEnvironments: 0, displayEquations: 0, images: 0 };
	const imagePaths = new Set();
	const findings = [];
	let line = 1;
	let cursor = 0;
	let inDollars = false;
	for (const token of tex.matchAll(TEX_TOKENS)) {
		while (cursor < token.index) {
			if (tex[cursor++] === '\n') line++;
		}
		const match = token[0];
		const { ref, empty, call, image, env, display } = token.groups;
		if (ref) {
			findings.push({ kind: 'unresolved-ref', line, match, message: 'Replace the unresolved Typst reference.' });
		} else if (empty) {
			findings.push({ kind: 'empty-hyperref', line, match, message: 'Add visible text to the empty hyperlink.' });
		} else if (call) {
			findings.push({ kind: 'typst-call', line, match, message: 'Convert the remaining Typst call to LaTeX.' });
		} else if (image !== undefined) {
			const path = image.trim().replace(/\\([_#%& ])/g, '$1');
			stats.images++;
			imagePaths.add(path);
			findings.push({ line, match, path });
		} else if (env) {
			stats.mathEnvironments++;
			if (env !== 'math') stats.displayEquations++;
		} else if (display) {
			if (display === '$$') inDollars = !inDollars;
			if (display !== '$$' || inDollars) stats.displayEquations++;
		}
	}
	return { stats: { ...stats, imagePaths: [...imagePaths] }, findings };
}

// Check each distinct path once, then report every occurrence in source order.
function auditSummary({ stats, findings }, missing) {
	const issues = [];
	for (const item of findings) {
		if (item.kind) {
			issues.push(item);
		} else if (missing.has(item.path)) {
			issues.push({ kind: 'missing-image', line: item.line, match: item.match, message: 'Image file is missing or inaccessible.' });
		}
	}
	return { ok: issues.length === 0, stats, issues };
}

/** With no baseDir the scan is text-only. Never read image contents. */
export function auditConvertedTex(tex, { baseDir } = {}) {
	const scan = scanConvertedTex(tex);
	const missing = new Set();
	if (!baseDir) return auditSummary(scan, missing);
	for (const path of scan.stats.imagePaths) {
		try {
			if (statSync(resolve(baseDir, path)).isFile()) continue;
		} catch {
			// Missing and inaccessible files both need attention before export.
		}
		missing.add(path);
	}
	return auditSummary(scan, missing);
}

/** Both front ends supply trusted workspace roots, never a root from the request. */
export async function auditTexFile(texPath, roots, activeRoot) {
	if (typeof texPath !== 'string' || !/\.tex$/i.test(texPath)) throw new Error('Expected a .tex file');
	if (!isAbsolute(texPath) && !activeRoot) throw new Error('Open a paper workspace first');
	const target = await assertInsideRoots(isAbsolute(texPath) ? texPath : resolve(activeRoot, texPath), roots);
	if (!/\.tex$/i.test(target) || !(await stat(target)).isFile()) throw new Error('Expected a .tex file');
	const scan = scanConvertedTex(await readFile(target, 'utf8'));
	const missing = new Set();
	for (const path of scan.stats.imagePaths) {
		try {
			const file = await assertInsideRoots(resolve(dirname(target), path), roots);
			if ((await stat(file)).isFile()) continue;
		} catch {
			// Treat out-of-workspace images exactly like missing files, including symlink escapes.
		}
		missing.add(path);
	}
	return auditSummary(scan, missing);
}

/** Only remove a complete leading YAML block. Preserve body whitespace and line endings. */
export function stripFrontmatter(text) {
	const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
	if (!opening) return text;
	const rest = text.slice(opening[0].length);
	const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
	return closing ? rest.slice(closing.index + closing[0].length) : text;
}

/** Typst 入口的 SKILL.md：pandoc 语际转换 + L2Word 五阶段，步骤即 AGENT 的操作手册 */
export function typstSkillMarkdown(vendorSkill) {
	const upstream = stripFrontmatter(vendorSkill);
	return `---
name: l2word-typst
description: 把 Typst 论文转换成 Word（.docx），公式落地为可双击编辑的原生 MathType 对象，全程零 OMML。当用户要求"导出 Word"、"转 docx"、"论文转 Word 且公式要 MathType 格式"、"可编辑的 Word"时使用。先 pandoc 把 Typst 转成 LaTeX，再走 L2Word 五阶段流水线。
---

# Typst → Word（MathType 公式，无 OMML）

本技能是 L2word-mathtype（同目录上游文档见文末）的 Typst 前端。输入是 Typst 论文（.typ），
第一步先做语际转换，之后完全走 L2Word 的五阶段流水线。公式落地为 Equation.DSMT4 对象——
**任何中间产物都不允许出现 OMML；交付前 verify 的 OMML 计数必须为 0。**

## 流程

### 第 0 步 · Typst → LaTeX（语际转换）

\`\`\`bash
pandoc -f typst -t latex "<论文.typ>" -o build/paper.tex
\`\`\`

- 在论文所在目录执行，图片相对路径（如 ../figures/Fig01.png）会原样保留，S3 阶段继续用。
- 转换后**必须抽查**：打开 build/paper.tex，检查 (1) 数学宏（\\mathbf/\\mathrm/上下标）；
  (2) @ref/@eq 引用——pandoc 会把它们转成字面文本 [refX] 或空 \\hyperref，需要按
  references/ 里的对照表把引用文本补回（LaTeX 侧用 \\ref 或 L2Word 的域引用）。
- 已知无伤的转换差异：Typst 的 #scale/#h 等版式微调会被丢弃（docx 不追求像素级复刻）。

### 第 1-5 步 · L2Word 五阶段

按下方上游文档执行。入口命令（在 build/ 或论文目录）：

\`\`\`bash
python scripts/doctor.py --json        # 已由宿主跑过，结果见对话上下文
python scripts/run.py build/paper.tex -o <论文.docx> --auto-style --build-dir build
\`\`\`

- 版式模式三选一：--auto-style / --style-pdf <我们导出的 PDF> / --reference-doc <模板>。
  用户给了对照 PDF 时优先 --style-pdf（最准）。
- S4（MathType 落地）是分钟级：Word 窗口会被自动操作，提醒用户勿干预；
  **每落地约 50 个公式向用户报告一次计数（如 128/296）**。
- S4 结束后读 verify 产物，**必须**把交付判定卡贴进对话：
  MathType 对象数 / OMML 残留（必须 0）/ 残留分隔符 / 题注域数 / 文献条数对账。
  OMML 残留 > 0 判定失败：列出失败公式，给出"重跑 S4 仅失败项"的命令建议。

## 硬约束（上游原文，与本前端同等效力）

${upstream}
`;
}

/** 部署 skill 到 DSH 技能目录（幂等：内容一致则跳过）。返回给 UI 的说明。 */
export async function deploySkill(dshHome) {
	const src = VENDOR;
	const dest = join(dshHome(), 'skills', SKILL_DIR_NAME);
	if (!existsSync(join(src, 'SKILL.md'))) return { ok: false, error: 'vendor/L2Word 缺失' };
	const upstream = await readFile(join(src, 'SKILL.md'), 'utf8');
	await mkdir(join(dest, 'scripts'), { recursive: true });
	await cp(join(src, 'scripts'), join(dest, 'scripts'), { recursive: true });
	if (existsSync(join(src, 'references'))) {
		await mkdir(join(dest, 'references'), { recursive: true });
		await cp(join(src, 'references'), join(dest, 'references'), { recursive: true });
	}
	await writeFile(join(dest, 'SKILL.md'), typstSkillMarkdown(upstream), 'utf8');
	return { ok: true, skillDir: dest, name: SKILL_DIR_NAME };
}

/** skill 是否已部署 */
export function skillDeployed(dshHome) {
	return existsSync(join(dshHome(), 'skills', SKILL_DIR_NAME, 'SKILL.md'));
}
