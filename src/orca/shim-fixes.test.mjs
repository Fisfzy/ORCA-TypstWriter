import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { fetchThumbnail } from '../host/templates.js';

const script = new Script(await readFile(new URL('../browser/shim.js', import.meta.url), 'utf8'), { filename: 'shim.js' });

// Run the unmodified shim via the same public window APIs the page calls.
function browser(t, { rpc = () => true, polling = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { documentElement: {}, body: {}, scans: 0 });
  document.querySelector = () => { document.scans++; return null; };
  const streams = [];
  class EventSource extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      streams.push(this);
    }
    close() { this.closed = true; }
    emit(type, data) {
      this.dispatchEvent(Object.assign(new Event(type), { data }));
      if (type === 'error') this.onerror?.();
    }
  }
  class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe() { document.mutate = this.callback; }
    disconnect() { document.mutate = null; }
  }
  if (!polling) {
    window.requestAnimationFrame = (cb) => setTimeout(cb, 16);
    window.cancelAnimationFrame = clearTimeout;
  }
  const calls = [];
  script.runInNewContext({
    window, document, EventSource, MutationObserver: polling ? undefined : MutationObserver,
    URL, AbortController, Uint8Array, atob, setTimeout, clearTimeout, setInterval, clearInterval,
    console: { log() {}, warn() {}, error() {} },
    async fetch(_url, { body, signal }) {
      const { fn, args, oneway } = JSON.parse(body);
      if (oneway) return;
      calls.push(fn);
      return Response.json({ ok: true, value: await rpc(fn, args, signal) });
    }
  });
  return { window, document, streams, calls, tick: (ms) => t.mock.timers.tick(ms) };
}

test('locale events update the Orca locale while respecting the workbench language', (t) => {
  const { window, document, streams } = browser(t);
  const settings = { uiLocale: 'en' };
  window.__TEXPILE_BOOTSTRAP__ = { settings };
  const change = (locale) => streams[0].emit('orca:locale-changed', JSON.stringify({ locale }));
  change('zh-Hans');
  assert.equal(window.__TYPWRITER_LOCALE__, 'zh-Hans');
  assert.equal(window.texpileNative.bootstrap.settings.uiLocale, 'zh-Hans');
  assert.equal(document.documentElement.lang, 'zh-Hans');

  Object.assign(settings, { uiLocaleOverride: true, uiLocale: 'de' });
  change('zh-Hant');
  assert.equal(window.__TYPWRITER_LOCALE__, 'zh-Hant');
  assert.equal(window.texpileNative.bootstrap.settings.uiLocale, 'de');
  assert.equal(document.documentElement.lang, 'de');
});

test('agent panel coalesces DOM changes per frame and schedules subsequent frames', (t) => {
  const { window, document, tick } = browser(t);
  assert.equal(document.scans, 1);
  document.mutate();
  document.mutate();
  tick(16);
  assert.equal(document.scans, 2);
  document.mutate();
  tick(16);
  assert.equal(document.scans, 3);
  window.dispatchEvent(new Event('resize'));
  window.dispatchEvent(new Event('pagehide'));
  tick(16);
  assert.equal(document.scans, 3);
  assert.equal(document.mutate, null);
});

test('agent polling and fallback frames stop on pagehide and resume once on pageshow', (t) => {
  const { window, document, tick } = browser(t, { polling: true });
  window.dispatchEvent(new Event('resize'));
  tick(50);
  window.dispatchEvent(new Event('resize'));
  tick(50);
  assert.equal(document.scans, 3);
  tick(1400);
  assert.equal(document.scans, 4);
  window.dispatchEvent(new Event('pagehide'));
  tick(3000);
  assert.equal(document.scans, 4);
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('pageshow'));
  tick(1500);
  assert.equal(document.scans, 6);
});

test('identical slow reads share one deadline and release the key on timeout', async (t) => {
  const { window, calls, tick } = browser(t, {
    rpc: (_fn, _args, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  });
  const api = window.texpileNative;
  const first = api.fsRead('a');
  tick(15000);
  await setImmediate();
  assert.equal(api.fsRead('a'), first);
  assert.deepEqual(calls, ['fs:read']);
  tick(15000);
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(calls.length, 1);
  const next = api.fsRead('a');
  assert.notEqual(next, first);
  tick(30000);
  await assert.rejects(next, { name: 'AbortError' });
});

test('a caller joining an active retry shares the original deadline', async (t) => {
  let attempts = 0;
  const { window, calls, tick } = browser(t, {
    rpc: (_fn, _args, signal) => new Promise((_, reject) => {
      if (++attempts === 1) setTimeout(() => reject(new TypeError('Failed to fetch')), 25000);
      else signal.addEventListener('abort', () => reject(signal.reason));
    })
  });
  const first = window.texpileNative.getSettings();
  tick(25000);
  await setImmediate();
  assert.equal(window.texpileNative.getSettings(), first);
  assert.equal(calls.length, 2);
  tick(5000);
  await assert.rejects(first, { name: 'AbortError' });
});

test('read retries are shared, distinct arguments and identical writes remain independent', async (t) => {
  let attempts = 0;
  const { window, calls } = browser(t, {
    rpc(fn, args) {
      if (fn === 'settings:get' && ++attempts === 1) throw new TypeError('Failed to fetch');
      return args[0] ?? attempts;
    }
  });
  const api = window.texpileNative;
  const first = api.getSettings();
  assert.equal(api.getSettings(), first);
  assert.equal(await first, 2);
  assert.equal(await api.getSettings(), 3);
  assert.deepEqual(await Promise.all([api.fsRead('a'), api.fsRead('b')]), ['a', 'b']);
  await Promise.all([api.fsWrite('x', 'y'), api.fsWrite('x', 'y')]);
  assert.deepEqual(calls.slice(3), ['fs:read', 'fs:read', 'fs:write', 'fs:write']);
});

test('LSP waits for the next SSE open after disconnect, with a bounded fallback', async (t) => {
  const { window, streams: [bus], calls, tick } = browser(t);
  const api = window.texpileTypst;
  bus.emit('open');
  await api.startLsp('a');
  bus.emit('error');
  const reconnect = api.startLsp('b');
  bus.emit('error');
  await setImmediate();
  assert.deepEqual(calls, ['typst:lsp:start']);
  bus.emit('open');
  await reconnect;
  bus.emit('error');
  const stalled = api.startLsp('c');
  tick(2999);
  await setImmediate();
  assert.equal(calls.length, 2);
  tick(1);
  await stalled;
  assert.equal(calls.length, 3);
});

test('a permanently closed bus is replaced on demand with existing subscriptions', async (t) => {
  const { window, streams } = browser(t);
  const api = window.texpileTypst;
  const messages = [];
  const off = api.onMessage((message) => messages.push(message));
  const old = streams[0];
  old.emit('open');
  old.readyState = 2;
  old.emit('error');
  const start = api.startLsp('new');
  assert.equal(streams.length, 2);
  streams[1].emit('open');
  await start;
  streams[1].emit('typst:lsp:message', '"ready"');
  off();
  streams[1].emit('typst:lsp:message', '"ignored"');
  assert.deepEqual(messages, ['ready']);
});

test('follow closes a stalled stream once, reports timeout and resolves a safe cancel', async (t) => {
  const { window, streams, tick } = browser(t);
  const errors = [];
  const pending = window.texpileSession.follow('a', { onError: (err) => errors.push(err.message), onFrame: assert.fail });
  const stream = streams.at(-1);
  tick(20000);
  const cancel = await pending;
  assert.equal(stream.closed, true);
  cancel();
  stream.emit('error');
  stream.emit('frame', '{}');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /timeout.*follow/i);
});

test('follow clears its initial deadline on open or the first valid frame', async (t) => {
  const { window, streams, tick } = browser(t);
  for (const event of ['open', 'frame']) {
    const pending = window.texpileSession.follow('a', { onError: assert.fail });
    const stream = streams.at(-1);
    stream.emit(event, '{}');
    const cancel = await pending;
    tick(60000);
    assert.equal(stream.closed, false);
    cancel();
    assert.equal(stream.closed, true);
  }
});

test('a 64 KiB Universe thumbnail survives the host, JSON RPC and browser Blob', async (t) => {
  const original = Buffer.alloc(64 * 1024);
  for (let i = 0; i < original.length; i++) original[i] = i;
  const image = async () => new Response(original, { headers: { 'content-type': 'image/webp' } });
  const { window } = browser(t, {
    rpc: (_fn, [args]) => fetchThumbnail(image, 'Typwriter/test', args.name, args.version)
  });
  const api = window.texpileTemplates;
  const result = await api.universeThumbnail('paper', '1.0.0');
  assert.equal(result.ok, true);
  assert.equal(result.type, 'image/webp');
  assert.ok(result.bytes instanceof Uint8Array);
  const blob = new Blob([result.bytes], { type: result.type });
  assert.equal(blob.size, original.length);
  assert.ok(original.equals(Buffer.from(await blob.arrayBuffer())));
  assert.deepEqual(await api.universeThumbnail('bad name', '1.0.0'), { ok: false });
});
