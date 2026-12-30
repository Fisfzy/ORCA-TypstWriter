import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { fetchThumbnail } from '../host/templates.js';

const script = new Script(await readFile(new URL('../browser/shim.js', import.meta.url), 'utf8'), { filename: 'shim.js' });

// Run the unmodified shim via the same public window APIs the page calls.
function browser(t, { rpc = () => true, polling = false, dom } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { documentElement: {}, body: {}, scans: 0 }, dom);
  document.querySelector = (selector) => {
    document.scans++;
    return document.documentElement.querySelector?.(selector) ?? null;
  };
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
  document.observed = new Map();
  class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe(node, options) {
      document.observed.set(node, options);
      document.mutate = this.callback;
    }
    disconnect() { document.observed.clear(); document.mutate = null; }
  }
  class ResizeObserver {
    constructor(callback) { this.callback = callback; }
    observe(node) { document.resizeTarget = node; document.resize = this.callback; }
    unobserve(node) { if (node === document.resizeTarget) document.resizeTarget = null; }
  }
  if (!polling) {
    document.frames = 0;
    window.requestAnimationFrame = (cb) => {
      document.frames++;
      return setTimeout(cb, 16);
    };
    window.cancelAnimationFrame = clearTimeout;
  }
  const calls = [];
  const logs = [];
  script.runInNewContext({
    window, document, EventSource, MutationObserver: polling ? undefined : MutationObserver,
    ResizeObserver, getComputedStyle: (node) => node.computedStyle,
    URL, AbortController, Uint8Array, atob, Date, setTimeout, clearTimeout, setInterval, clearInterval,
    console: { log() {}, warn() {}, error() {} },
    async fetch(url, { body, signal }) {
      if (url.startsWith('/typwriter/api/orca-session/')) {
        const endpoint = url.split('/').pop();
        calls.push(endpoint);
        const value = await rpc(endpoint, JSON.parse(body), signal);
        return Response.json({ ok: true, value });
      }
      const { fn, args, oneway } = JSON.parse(body);
      if (fn === 'debug:log') logs.push(args[0]);
      if (oneway) return;
      calls.push(fn);
      return Response.json({ ok: true, value: await rpc(fn, args, signal) });
    }
  });
  return { window, document, streams, calls, logs, tick: (ms) => t.mock.timers.tick(ms) };
}

function catalog(provider) {
  return { default: { provider }, groups: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }] };
}

test('modelCatalog shares one POST, reuses the result for 30s and logs only failures by default', async (t) => {
  let fail = false;
  const { window, calls, logs, tick } = browser(t, {
    rpc() {
      if (fail) throw new Error('catalog unavailable');
      return catalog('a');
    }
  });
  const api = window.texpileSession;
  const first = api.modelCatalog();
  assert.equal(api.modelCatalog(), first);
  assert.equal((await first).default.provider, 'a');
  tick(29999);
  await api.modelCatalog();
  assert.deepEqual(calls, ['modelCatalog']);
  tick(1);
  await api.modelCatalog();
  assert.deepEqual(calls, ['modelCatalog', 'modelCatalog']);
  assert.deepEqual(logs, []);

  fail = true;
  const refresh = api.modelCatalog({ refresh: true });
  assert.equal(api.modelCatalog(), refresh);
  await assert.rejects(refresh, /catalog unavailable/);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /modelCatalog FAIL .*catalog unavailable/);
  fail = false;
  await api.modelCatalog();
  assert.deepEqual(calls, Array(4).fill('modelCatalog'));
});

test('selection and Orca agent changes invalidate the catalog without extra success logs', async (t) => {
  let provider = 'a';
  const { window, calls, logs, streams } = browser(t, {
    rpc: (fn) => fn === 'selectModel' ? { selected: { provider } } : catalog(provider)
  });
  const api = window.texpileSession;
  await api.modelCatalog();
  provider = 'b';
  await api.selectModel('chat', { provider });
  assert.equal((await api.modelCatalog()).default.provider, 'b');
  streams[0].emit('orca:agent-changed', JSON.stringify({ provider, name: 'Beta' }));
  await api.modelCatalog();
  assert.deepEqual(calls, ['modelCatalog', 'selectModel', 'modelCatalog']);
  streams[0].emit('orca:agent-changed', JSON.stringify({ name: 'Renamed' }));
  await api.modelCatalog();
  assert.equal(calls.length, 4);
  assert.deepEqual(logs, []);
});

test('a late catalog cannot overwrite the active agent or displace a newer request', async (t) => {
  const pending = [];
  const { window, calls } = browser(t, {
    rpc: () => new Promise((resolve) => pending.push(resolve))
  });
  const api = window.texpileSession;
  const stale = api.modelCatalog();
  const detail = { selected: { provider: 'b' }, newAgent: 'Beta' };
  window.dispatchEvent(Object.assign(new Event('typwriter:agent-selected'), { detail }));
  const fresh = api.modelCatalog();
  assert.deepEqual(calls, ['modelCatalog', 'modelCatalog']);
  pending[0](catalog('a'));
  await stale;
  assert.equal(window.__TYPWRITER_ACTIVE_AGENT_NAME__, 'Beta');
  assert.equal(api.modelCatalog(), fresh);
  pending[1](catalog('b'));
  assert.equal((await fresh).default.provider, 'b');
});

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

// Only the elements and selectors used by the pill and diff bar. Record layout
// access in order so a style change followed by another read fails the test.
function agentDom() {
  const layout = [];
  class Element extends EventTarget {
    nodeType = 1;
    children = [];
    classList = { add() {}, remove() {}, toggle() {} };
    style = new Proxy({}, {
      set(obj, key, value) { layout.push('write'); obj[key] = value; return true; }
    });
    constructor(tag) { super(); this.tagName = tag.toUpperCase(); }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0]; }
    get firstElementChild() { return this.firstChild; }
    get isConnected() { return documentElement.contains(this); }
    contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
    setAttribute(name, value) { this[name] = value; }
    insertBefore(node, before) {
      node.remove();
      node.parentNode = this;
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
      return node;
    }
    appendChild(node) { return this.insertBefore(node, null); }
    remove() {
      if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
    matches(selector) {
      if (selector === 'textarea[aria-autocomplete="list"]') {
        return this.tagName === 'TEXTAREA' && this['aria-autocomplete'] === 'list';
      }
      return this.tagName === selector.replace(':scope > ', '').toUpperCase();
    }
    closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector); }
    querySelectorAll(selector) { return this.children.filter((child) => child.matches(selector)); }
    querySelector(selector) {
      for (const child of this.children) {
        const found = child.matches(selector) ? child : child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    get clientWidth() { layout.push('width'); return this.width ?? 320; }
    get computedStyle() { layout.push('css'); return { columnGap: '8px' }; }
    getBoundingClientRect() {
      layout.push(this.tagName);
      return { top: 20, left: 800, right: 1180, width: this.tagName === 'ASIDE' ? 380 : 20 };
    }
  }
  const documentElement = new Element('html');
  const body = documentElement.appendChild(new Element('body'));
  return {
    documentElement, body, layout,
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    getElementById: (id) => [...documentElement.children, ...body.children].find((el) => el.id === id)
  };
}

function childList(target, addedNodes = [], removedNodes = []) {
  return { type: 'childList', target, addedNodes, removedNodes };
}

test('floating pill and SPA share one POST across mounting and panel replacement', async (t) => {
  const { window, document, tick, calls, logs } = browser(t, { dom: agentDom(), rpc: () => catalog('a') });
  window.innerWidth = 1200;
  const { body, layout, createElement: el, observed } = document;
  const aside = body.appendChild(el('aside'));
  const input = aside.appendChild(el('textarea'));
  input.setAttribute('aria-autocomplete', 'list');
  document.mutate([{ type: 'attributes', target: input, attributeName: 'aria-autocomplete' }]);
  tick(16);
  assert.deepEqual(calls, ['modelCatalog']);
  await window.texpileSession.modelCatalog();
  assert.deepEqual(calls, ['modelCatalog']);
  assert.deepEqual(logs, []);
  const pill = body.children.at(-1);
  assert.equal(pill.firstChild.value, 'a');
  assert.equal(pill.style.right, '32px');
  assert.equal(pill.style.top, '28px');
  assert.equal(layout[0], 'ASIDE');
  assert.ok(layout.slice(1).every((op) => op === 'write'));

  const replacement = body.appendChild(el('aside'));
  const header = replacement.appendChild(el('header'));
  replacement.appendChild(el('textarea')).setAttribute('aria-autocomplete', 'list');
  aside.remove();
  document.mutate([childList(body, [replacement], [aside])]);
  tick(16);
  assert.equal(observed.has(aside), false);
  assert.equal(observed.get(replacement).subtree, true);
  assert.equal(header.firstChild, pill);
  assert.equal(pill.style.right, '');
  assert.deepEqual(calls, ['modelCatalog']);
});

test('pill backs off after failure and checks expiry on remount instead of every resize', async (t) => {
  const dom = agentDom();
  const aside = dom.body.appendChild(dom.createElement('aside'));
  const header = aside.appendChild(dom.createElement('header'));
  aside.appendChild(dom.createElement('textarea')).setAttribute('aria-autocomplete', 'list');
  let fail = true;
  const { window, document, tick, calls } = browser(t, {
    dom, rpc() {
      if (fail) throw new Error('retry later');
      return catalog('a');
    }
  });
  await assert.rejects(window.texpileSession.modelCatalog(), /retry later/);
  fail = false;
  tick(29983);
  document.resize();
  tick(16);
  assert.equal(calls.length, 1);
  document.resize();
  tick(16);
  assert.equal(calls.length, 2);
  await window.texpileSession.modelCatalog();
  tick(30000);
  document.resize();
  tick(16);
  assert.equal(calls.length, 2);

  aside.remove();
  document.mutate([childList(dom.body, [], [aside])]);
  tick(16);
  dom.body.appendChild(aside);
  document.mutate([childList(dom.body, [aside])]);
  tick(16);
  assert.equal(header.children.length, 1);
  assert.deepEqual(calls, Array(3).fill('modelCatalog'));
  await window.texpileSession.modelCatalog();
});

test('agent panel ignores unrelated changes and batches pill and diff bar layout per frame', async (t) => {
  const { window, document, tick } = browser(t, { dom: agentDom(), rpc: () => catalog('a') });
  window.innerWidth = 1200;
  const { documentElement, body, layout, createElement: el, observed } = document;
  const editor = body.appendChild(el('main'));
  editor.appendChild(el('div'));
  document.mutate([childList(body, [editor]), childList(editor, [{ nodeType: 3 }])]);
  tick(16);
  assert.equal(document.frames, 0);
  assert.equal(document.scans, 1);
  assert.deepEqual(layout, []);

  const aside = body.appendChild(el('aside'));
  const header = aside.appendChild(el('header'));
  header.appendChild(el('span'));
  const close = header.appendChild(el('button'));
  const input = aside.appendChild(el('textarea'));
  input.setAttribute('aria-autocomplete', 'list');
  document.mutate([childList(body, [aside])]);
  document.mutate([childList(aside, [input])]);
  tick(16);
  assert.equal(document.frames, 1);
  assert.equal(document.scans, 2);
  assert.equal(observed.get(aside).subtree, true);
  assert.ok(!observed.get(body).subtree && !observed.get(documentElement).subtree);
  assert.equal(document.resizeTarget, header);
  await window.texpileSession.modelCatalog();
  const pill = header.children[1];
  assert.equal(header.children[2], close);
  assert.equal(pill.firstChild.value, 'a');
  assert.equal(pill.firstChild.style.maxWidth, '150px');

  layout.length = 0;
  document.mutate([childList(body, [el('nav')]), childList(editor, [el('div')])]);
  document.mutate([childList(header, [pill]), childList(pill.firstChild, [el('option')])]);
  tick(16);
  assert.equal(document.frames, 1);
  assert.deepEqual(layout, []);
  assert.equal(document.scans, 2);

  const detail = { files: [{ path: 'a.typ' }] };
  window.dispatchEvent(Object.assign(new Event('typwriter:turn-diff'), { detail }));
  document.mutate([childList(header, [el('span')])]);
  document.resize();
  layout.length = 0;
  tick(16);
  assert.equal(document.frames, 2);
  const firstWrite = layout.indexOf('write');
  assert.deepEqual(layout.slice(0, firstWrite).sort(), ['ASIDE', 'BUTTON', 'SPAN', 'css', 'width']);
  assert.ok(layout.slice(firstWrite).every((op) => op === 'write'));
  const bar = document.getElementById('typwriter-turn-diff-bar');
  assert.equal(bar.style.right, '412px');
  header.width = 165;
  document.resize();
  tick(16);
  assert.equal(pill.firstChild.style.maxWidth, '28px');
  assert.equal(document.scans, 2);

  aside.remove();
  document.mutate([childList(body, [], [aside])]);
  tick(16);
  assert.equal(document.scans, 3);
  assert.equal(bar.style.right, '');
  assert.equal(document.resizeTarget, null);
  assert.equal(observed.get(documentElement).subtree, true);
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
