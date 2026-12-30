// tinymist 语言服务器（LSP）宿主：spawn `tinymist lsp`，自己实现 Content-Length 分帧，
// 把裸 JSON 字符串双向转发。
// 这一步同时换来两件事：
//   1) 补全 / 诊断 / 悬停（IntelliSense）
//   2) tinymist 的实时预览 —— 它自带"点 PDF 跳源码"和"光标跟随"，这是 Typst 没有 SyncTeX 的替代品
//
// 2026-11-10 加固（桌面端首次启动偶发「无法启动 Typst 预览」）：
//   - initialize 应答之前，客户端的其它消息一律排队，等握手完成再发。否则 executeCommand
//     会落到「not initialized yet」，预览直接失败。
//   - 握手完成前的排队有上限与超时，且进程被替换/退出时清空，避免越积越多。
//   - 旧进程被 stop 替换后，它的 close/error 事件不再清掉新进程的引用（以前会丢消息），
//     也会从追踪表里移除；stop/teardown 会杀掉所有遗留子进程。
//   - initialize 消息不再用 8KB 长度猜：直接解析（≤1MB），请求内容大时也能正确重放。
//
// 2026-12-11 工具链目录动态化：找 tinymist 不再只看托管 binDir，而是每次 start() 时按
// 「用户配置目录 → 托管 → 随包 → PATH」现解析（programs.js）。正在运行的进程不会被悄悄换掉
// （渲染端还连着它）；目录变了走 invalidate() / restartIfRunning()，见这两个方法的注释。
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildToolEnv, extraDirsOf, findTinymist } from './programs.js';

const MAX_HEADER_BYTES = 8 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_FRAMES = 4096;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
/** 超过这个长度的客户端消息不再尝试解析（正常 LSP 消息远小于它） */
const MAX_PARSE_BYTES = 1024 * 1024;
/** 握手前最多排队的客户端消息数 */
const QUEUE_LIMIT = 400;
/** 握手迟迟不来也不要永久卡住：超时后照常发出去，让服务端自己去报错 */
const QUEUE_TIMEOUT_MS = 20_000;

// Only look up positive, individual PIDs. Never interpret a corrupt ledger as a process group.
function validPid(pid) {
  return Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

// Record only the start time, never the command line. Missing ps, inaccessible processes,
// wrappers and unsupported platforms all leave the process unverified.
function inspectLsp(pid, verified) {
  if (process.platform === 'win32') return;
  try {
    execFile('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'args='],
      { timeout: 1500, maxBuffer: 8192, env: { LC_ALL: 'C', TZ: 'UTC' } }, (err, stdout) => {
        if (err) return;
        const match = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(?:.*\/)?tinymist\s+lsp$/.exec(stdout.trim());
        if (match) verified(match[1]);
      });
  } catch {
    // Some sandboxes deny spawning ps synchronously.
  }
}

/** 每个子进程独享解析器。头只扫描一次，正文按块保留，收齐才合并。 */
class FrameReader {
  header = Buffer.allocUnsafe(MAX_HEADER_BYTES);
  used = 0;
  remaining = 0;
  parts = [];
  filled = 0;

  *read(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.remaining) {
        if (this.used === this.header.length) throw new Error('LSP header too large');
        this.header[this.used++] = chunk[offset++];
        if (this.used < 4 || this.header.readUInt32BE(this.used - 4) !== 0x0d0a0d0a) continue;
        const lines = this.header.toString('latin1', 0, this.used - 4).split('\r\n');
        this.used = 0;
        for (const line of lines) {
          const field = /^([\w-]+):[ \t]*([^\r\n]*)$/.exec(line);
          if (!field) throw new Error('Malformed LSP header');
          if (field[1].toLowerCase() !== 'content-length') continue;
          const value = field[2].trim();
          if (this.remaining || !/^\d+$/.test(value) || !Number(value) || Number(value) > MAX_FRAME_BYTES) {
            throw new Error('Invalid LSP Content-Length');
          }
          this.remaining = Number(value);
        }
        if (!this.remaining) throw new Error('Missing LSP Content-Length');
        continue;
      }
      // 即使每次只到一个字节，也只保留有限个块。整帧在本块内时直接解码。
      if (!this.parts.length && chunk.length - offset >= this.remaining) {
        const end = offset + this.remaining;
        this.remaining = 0;
        yield chunk.toString('utf8', offset, end);
        offset = end;
        continue;
      }
      if (!this.filled) this.parts.push(Buffer.allocUnsafe(Math.min(this.remaining, 64 * 1024)));
      const part = this.parts.at(-1);
      const count = Math.min(part.length - this.filled, chunk.length - offset);
      chunk.copy(part, this.filled, offset, offset + count);
      this.filled += count;
      if (this.filled === part.length) this.filled = 0;
      offset += count;
      this.remaining -= count;
      if (this.remaining) continue;
      const body = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
      this.parts = [];
      yield body.toString('utf8');
    }
  }
}

export class LspHost {
  /** 起进程的实现（构造时可替换） */
  #spawn;
  #outbox = [];
  #pendingBytes = 0;
  #blockedBytes = 0;

  /**
   * @param binDir 自带 tinymist 的目录
   * @param emit   (channel, payload) => void  单向下发
   * @param logger 可选：{ write(line) } 宿主持久日志
   * @param pidFile 可选：孤儿清理账本
   * @param opts.getExtraDirs 可选：() => string[] 用户配置的工具目录（每次 start 现问，读到的是最新设置）
   * @param opts.spawn 可选：起进程的实现，默认 node:child_process 的 spawn（测试用它替身）
   */
  constructor(binDir, emit, logger, pidFile, { getExtraDirs, spawn: spawnImpl } = {}) {
    this.binDir = binDir;
    this.emit = emit;
    this.logger = logger;
    this.getExtraDirs = typeof getExtraDirs === 'function' ? getExtraDirs : () => [];
    this.#spawn = spawnImpl ?? nodeSpawn;
    /** 当前进程是从哪个可执行文件起的：stopIfRunningFrom() 据此判断是不是托管的那一份 */
    this.command = null;
    /** 工具链目录变过：下一次 start(root) 不复用在跑的进程（见 invalidate） */
    this.stale = false;
    /** 孤儿清理账本：宿主代际更替（进程被杀/重启）后，旧 LSP 子进程会成为无主孤儿——
     *  编辑器重连只会开新进程，孤儿继续吃内存并让状态排查混乱。构造时按账本收割。 */
    this.pidFile = pidFile ?? null;
    this.#reapOrphans();
    this.child = null;
    this.root = null;
    this.stderrTail = '';
    /** 所有还活着的子进程：stop/teardown 时全部收掉，避免遗留占用内存的 tinymist */
    this.children = new Set();
    this.#resetProtocol();
    /** 每次 start 递增：旧进程的异步事件靠它识别 */
    this.gen = 0;
  }

  #log(line) {
    try {
      this.logger?.write?.(line);
    } catch {
      /* 日志失败不影响协议 */
    }
  }

  #pidFileRead() {
    if (!this.pidFile) return [];
    try {
      const raw = readFileSync(this.pidFile, 'utf8');
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      // 旧格式是裸 pid 数组；新格式 [{pid, owner}]，owner 是写账本的宿主进程。
      // owner 用来避免多实例（desktop + dsh web + dev-server 共用 ~/.dsh）互相误杀。
      return arr
        .map((x) => (Number.isFinite(x) ? { pid: x, owner: null } : x))
        .filter((x) => validPid(x?.pid));
    } catch {
      return [];
    }
  }

  #pidFileWrite(entries) {
    if (!this.pidFile) return;
    try {
      const seen = new Set();
      const out = [];
      for (const e of entries) {
        const pid = e.pid;
        if (!validPid(pid) || seen.has(pid)) continue;
        seen.add(pid);
        out.push({ pid, owner: e.owner ?? null, started: e.started });
      }
      writeFileSync(this.pidFile, JSON.stringify(out));
    } catch {
      /* 账本写失败不影响协议 */
    }
  }

  #alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code !== 'ESRCH';
    }
  }

  /** 按账本收割上一代宿主遗留的 LSP 孤儿（新宿主自己的进程不在此列）。
   *  多实例共用一个 DSH_HOME 时，别的**活着的**宿主登记的进程绝不能杀——
   *  实测旧逻辑会杀掉 dsh web 实例的 tinymist。 */
  #reapOrphans() {
    const keep = [];
    for (const entry of this.#pidFileRead()) {
      if (entry.pid === process.pid || !validPid(entry.owner)) continue;
      if (this.#alive(entry.owner)) {
        keep.push(entry); // 另一个活着的实例的进程：保留账本条目，不动进程
        continue;
      }
      if (!entry.started) continue;
      inspectLsp(entry.pid, (started) => {
        if (started !== entry.started || this.#alive(entry.owner)) return;
        try {
          process.kill(entry.pid, 'SIGKILL');
          this.#log(`[lsp] reaped orphan pid=${entry.pid} owner=${entry.owner}`);
        } catch {
          /* 已退出或没有权限 */
        }
      });
    }
    this.#pidFileWrite(keep);
  }

  #recordPid(child) {
    const { pid } = child;
    if (!this.pidFile || !validPid(pid)) return;
    const entries = this.#pidFileRead().filter((x) => x.pid !== pid);
    this.#pidFileWrite([...entries, { pid, owner: process.pid }]);
    inspectLsp(pid, (started) => {
      if (!this.children.has(child)) return;
      const current = this.#pidFileRead();
      const entry = current.find((x) => x.pid === pid && x.owner === process.pid);
      if (entry) {
        entry.started = started;
        this.#pidFileWrite(current);
      }
    });
  }

  #forgetPid(pid) {
    if (!this.pidFile) return;
    try {
      this.#pidFileWrite(this.#pidFileRead().filter((x) => x.pid !== pid || x.owner !== process.pid));
    } catch {
      /* ignore */
    }
  }

  /** 用户配置的工具目录（每次 start 现问，读到的是最新设置；读失败按「没有」处理，见 programs.js#extraDirsOf） */
  #extraDirs() {
    return extraDirsOf(this.getExtraDirs);
  }

  #exe() {
    return findTinymist(this.binDir, false, this.#extraDirs())?.command ?? 'tinymist';
  }

  #env() {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const sysDirs = process.platform === 'win32' ? [
      join(sysRoot, 'System32'),
      join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0')
    ] : [];
    return buildToolEnv({ binDir: this.binDir, extraDirs: this.#extraDirs(), windowsDirs: sysDirs });
  }

  /** 工具链目录变了。正在跑的 server 不动（它的会话照常），但下一次 start(root) 不再复用它：
   *  新目录可能把 tinymist 解析到别处，得重新起进程才用得上。 */
  invalidate() {
    this.stale = true;
  }

  /** 显式重启：有进程在跑才动。旧进程收掉后补发一次 `typst:lsp:exit` 再按新目录重新起一个——
   *  渲染端只在收到 exit 时重建会话、对新进程重新 initialize；不发的话它会继续对着一个
   *  没握过手的进程发请求。没有进程在跑时什么都不做（下次 start 本来就会用新目录）。 */
  restartIfRunning() {
    if (!this.child) return { restarted: false, root: this.root };
    const root = this.root;
    this.stop();
    this.emit('typst:lsp:exit', null);
    this.start(root);
    return { restarted: true, root };
  }

  /** 只收掉从 `dir` 里启动的 server：删除/覆盖托管二进制之前用（Windows 上运行中的 exe 删不掉）。
   *  不在这里重启——文件马上要被换掉，渲染端收到 exit 后重连时 start() 会自己重新解析。 */
  stopIfRunningFrom(dir) {
    if (!this.child || !this.command || !dir) return false;
    let fromDir = false;
    try {
      const a = dirname(resolve(this.command));
      const b = resolve(dir);
      fromDir = process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    } catch {
      fromDir = false;
    }
    if (!fromDir) return false;
    this.stop();
    this.emit('typst:lsp:exit', null);
    return true;
  }

  /** 起一个 server；同一根目录且进程活着就复用（不重启）。
   *  渲染端会在开关预览面板、会话重建时短时间内重复 start——无条件 stop+重启会把
   *  刚拿到 preview 端口的进程杀掉，还会跟渲染端的会话重建互相触发成无限循环
   *  （重启→exit→重建→又 start）。已握过手的进程由 send() 重放 initialize 响应接客。
   *  例外是工具链目录变过（invalidate）：渲染端每次 start 都会重新 initialize，所以换成新进程是安全的。 */
  start(root) {
    if (this.child && this.root === root && !this.stale) {
      return { ok: true, command: this.command ?? this.#exe(), reused: true };
    }
    this.stop();
    const exe = this.#exe();
    let child;
    try {
      child = this.#spawn(exe, ['lsp'], {
        cwd: root && existsSync(root) ? root : process.cwd(),
        env: this.#env(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      this.#log(`[lsp] spawn failed root=${root}: ${e?.message || e}`);
      return { ok: false, error: `无法启动 tinymist: ${e?.message || e}` };
    }
    this.child = child;
    this.root = root;
    this.command = exe;
    this.stale = false;
    this.gen += 1;
    const gen = this.gen;
    this.children.add(child);
    this.#recordPid(child);
    this.stderrTail = '';
    this.#log(`[lsp] start gen=${gen} pid=${child.pid} root=${root}`);

    const reader = new FrameReader();
    const fail = (error) => this.#fail(child, error);
    child.on('error', fail);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
    child.stdin.on('drain', () => {
      if (this.child !== child || !this.#blockedBytes) return;
      this.#pendingBytes -= this.#blockedBytes;
      this.#blockedBytes = 0;
      this.#pump(child);
    });
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      try {
        for (const body of reader.read(chunk)) {
          this.#message(child, body);
          if (this.child !== child) return;
        }
      } catch (error) {
        fail(error);
      }
    });
    // tinymist 把日志写 stderr；留着最后一小段，进程异常退出时能说明原因
    child.stderr.on('data', (chunk) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4000);
    });
    child.on('close', (code) => {
      this.children.delete(child);
      if (this.child === child || this.child?.pid !== child.pid) this.#forgetPid(child.pid);
      // 只有"当前"进程退出才通知渲染端；被替换掉的旧进程退出发出的 exit
      // 会让渲染端误以为服务挂了，触发会话重建→再 start 的循环
      if (this.child !== child) {
        this.#log(`[lsp] stale child exited gen=${gen} pid=${child.pid} code=${code}`);
        return;
      }
      this.#log(`[lsp] exit gen=${gen} pid=${child.pid} code=${code}${this.stderrTail ? ` stderr=${this.stderrTail.slice(-300)}` : ''}`);
      this.child = null;
      this.#resetProtocol();
      this.emit('typst:lsp:exit', code);
    });
    return { ok: true, command: exe };
  }

  #fail(child, error) {
    if (this.child !== child) return;
    this.#log(`[lsp] error gen=${this.gen} pid=${child.pid}: ${error?.message || error}`);
    this.stop();
    this.emit('typst:lsp:exit', null);
  }

  #message(child, body) {
    // initialize 应答同样受 MAX_FRAME_BYTES 限制；大 capabilities 也要能完成握手和重放。
    if (!this.initialized && this.initReqId !== null) {
      const res = JSON.parse(body);
      if (res.id === this.initReqId && res.result?.capabilities) {
        this.initialized = true;
        this.initResult = res.result;
        // 先补发 initialized，再放行积压请求。客户端随后发来的那一条由 send() 吞掉。
        if (!this.clientInitializedSent) {
          this.synthInitialized = true;
          this.#write(child, JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
          if (this.child !== child) return;
        }
        this.#log(`[lsp] initialized gen=${this.gen} pid=${child.pid} queued=${this.queue.length}`);
      }
    }
    if (body.includes('"window/showDocument"')) {
      this.#log(`[lsp] <- showDocument ${body.slice(0, 260)}`);
    }
    this.emit('typst:lsp:message', body);
    if (this.child === child && this.initialized && this.queue.length) this.#flushQueue();
  }

  // 握手队列、待写队列和已被 write(false) 接收的帧共用一个字节预算。
  #write(child, json, waitForInit = false) {
    const length = Buffer.byteLength(json);
    const header = `Content-Length: ${length}\r\n\r\n`;
    if (this.#pendingBytes + header.length + length > MAX_PENDING_BYTES ||
        (waitForInit && this.queue.length >= QUEUE_LIMIT) || this.#outbox.length >= MAX_PENDING_FRAMES) {
      this.#fail(child, new Error('LSP stdin queue overflow'));
      return;
    }
    const frame = Buffer.from(header + json);
    this.#pendingBytes += frame.length;
    if (waitForInit) {
      this.#queueFrame(frame);
      return;
    }
    this.#outbox.push(frame);
    this.#pump(child);
  }

  #pump(child) {
    try {
      while (this.child === child && !this.#blockedBytes && this.#outbox.length) {
        const frame = this.#outbox.shift();
        const accepted = child.stdin.write(frame);
        if (this.child !== child) return;
        if (accepted === false) this.#blockedBytes = frame.length;
        else this.#pendingBytes -= frame.length;
      }
    } catch (error) {
      this.#fail(child, error);
    }
  }

  /** 握手完成前暂存；有上限，超时后强制放行 */
  #queueFrame(frame) {
    this.queue.push(frame);
    if (!this.queueTimer) {
      this.queueTimer = setTimeout(() => {
        this.queueTimer = null;
        if (!this.initialized && this.queue.length) {
          this.#log(`[lsp] handshake timeout (${QUEUE_TIMEOUT_MS}ms), flushing ${this.queue.length} queued frame(s)`);
          this.#flushQueue();
        }
      }, QUEUE_TIMEOUT_MS);
      this.queueTimer.unref?.();
    }
  }

  #flushQueue() {
    if (this.queueTimer) {
      clearTimeout(this.queueTimer);
      this.queueTimer = null;
    }
    const pending = this.queue;
    this.queue = [];
    const child = this.child;
    if (!child) return;
    this.#outbox.push(...pending);
    this.#pump(child);
    if (pending.length) this.#log(`[lsp] flushed ${pending.length} queued frame(s) gen=${this.gen}`);
  }

  #resetProtocol() {
    // initialize 应答只在同一个进程内可重放，退出时释放可能很大的 capabilities。
    this.initialized = false;
    this.initReqId = null;
    this.initResult = null;
    this.clientInitializedSent = false;
    this.synthInitialized = false;
    this.#outbox = [];
    this.#blockedBytes = 0;
    this.#pendingBytes = 0;
    this.queue = [];
    clearTimeout(this.queueTimer);
    this.queueTimer = null;
  }

  /** 渲染端发来的裸 JSON 字符串 */
  send(json) {
    if (!this.child || typeof json !== 'string') return;
    if (json.includes('"result":{"success"')) {
      this.#log(`[lsp] -> showDocument reply ${json.slice(0, 200)}`);
    }
    let head = null;
    if (json.length <= MAX_PARSE_BYTES) {
      try {
        head = JSON.parse(json);
      } catch {
        head = null;
      }
    }
    // LSP 的握手只吃一次：进程已握过手时，新客户端的 initialize 由这里重放原响应接住，
    // 不再转发（tinymist 对第二次 initialize 不应答，客户端会等超时——预览"等待首次渲染"的根因）
    if (head?.method === 'initialize' && head.id !== undefined) {
      if (this.initialized && this.initResult) {
        const replay = JSON.stringify({ jsonrpc: '2.0', id: head.id, result: this.initResult });
        this.emit('typst:lsp:message', replay);
        this.#log(`[lsp] replayed initialize id=${head.id} gen=${this.gen}`);
        return; // initialized 通知等后续帧照常转发，tinymist 幂等接受
      }
      this.initReqId = head.id;
      this.#write(this.child, json);
      return;
    }
    // initialized 通知：如果宿主已经替客户端补发过，吞掉这一条
    if (head?.method === 'initialized') {
      if (this.synthInitialized) {
        this.synthInitialized = false;
        this.clientInitializedSent = true;
        return;
      }
      if (!this.initialized) {
        this.#write(this.child, json, true);
        return;
      }
      this.clientInitializedSent = true;
      this.#write(this.child, json);
      return;
    }
    // 还没握手：先排队，等 initialize 应答（预览的 executeCommand 提前到达时就是这里兜住的）
    if (!this.initialized) {
      this.#write(this.child, json, true);
      return;
    }
    this.#write(this.child, json);
  }

  stop() {
    const kids = [...this.children];
    this.children.clear();
    this.child = null;
    this.#resetProtocol();
    for (const child of kids) {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      // spawn 还没完成时 kill 可能落空：等 spawn 事件再补一刀
      if (!child.pid) child.once('spawn', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      });
    }
    if (kids.length) this.#log(`[lsp] stop killed ${kids.length} child(ren)`);
  }
}
