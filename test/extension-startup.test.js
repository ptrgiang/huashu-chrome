// Extension startup and reconnect, simulated end to end without Chrome or a bridge.
//
// What used to go wrong after a first install or a Chrome/PC restart:
//   - the offscreen connect waited for every probe, so one port that accepted a
//     TCP connection and never answered held the winner back for the full timeout;
//   - a kick that arrived while a connect was already running returned "not
//     connected" at once, so the service worker opened its own competing socket;
//   - a half-open socket (readyState still 1) blocked the manual reconnect;
//   - the service worker's direct fallback ran several overlapping rounds, and
//     closing it after the offscreen leg came up turned the badge grey;
//   - retries backed off to 15 s, longer than the CLI's 8 s wait for a late bridge;
//   - every round opened five WebSocket handshakes that failed, and Chromium
//     throttles repeated failed handshakes, so even the real one came late.
//     Ports are now checked with a short plain HTTP GET first: the bridge's ws
//     server answers 426 Upgrade Required, and only those ports get a WebSocket.
//
// Everything here runs on a fake clock, a fake WebSocket network with a fake
// bridge, and a fake chrome.runtime message bus. offscreen.js runs in its own vm
// context (it is a separate document in Chrome); background.js is imported as a
// module with the fakes installed on globalThis.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const OFFSCREEN_SRC = fs.readFileSync(new URL('../extension/offscreen.js', import.meta.url), 'utf8');
const BACKGROUND_URL = new URL('../extension/background.js', import.meta.url);
const realSetImmediate = setImmediate;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => realSetImmediate(r)); };

// ---------- fake clock ----------

class Clock {
  constructor() {
    this.now = T0;
    this.seq = 0;
    this.timers = new Map();
    this.setTimeout = (fn, ms = 0, ...args) => this.add(fn, ms, 0, args);
    this.setInterval = (fn, ms = 0, ...args) => this.add(fn, ms, Math.max(1, ms), args);
    this.clearTimeout = (id) => { this.timers.delete(id); };
    this.clearInterval = this.clearTimeout;
    this.Date = { now: () => this.now };
  }
  add(fn, ms, every, args) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + Math.max(0, Number(ms) || 0), fn, every, args, seq: id });
    return id;
  }
  next(limit) {
    let best = null;
    for (const [id, t] of this.timers) {
      if (t.at > limit) continue;
      if (!best || t.at < best.t.at || (t.at === best.t.at && t.seq < best.t.seq)) best = { id, t };
    }
    return best;
  }
  async advance(ms) {
    const end = this.now + ms;
    await flush();
    for (;;) {
      const hit = this.next(end);
      if (!hit) break;
      this.now = Math.max(this.now, hit.t.at);
      if (hit.t.every) { hit.t.at += hit.t.every; hit.t.seq = ++this.seq; } else this.timers.delete(hit.id);
      hit.t.fn(...hit.t.args);
      await flush();
    }
    this.now = end;
    await flush();
  }
  // Wall clock jumps without timers running: a machine that slept.
  jump(ms) { this.now += ms; }
}

// ---------- fake network and bridge ----------

class Net {
  constructor(clock) {
    this.clock = clock;
    this.ports = new Map();   // port -> { kind: 'refuse'|'stall'|'bridge'|'http', delay, bridge }
    this.sockets = [];
    this.fetches = [];
    this.fetchBlocked = false; // fetch rejects everywhere, as if the browser refused it
  }
  set(port, behavior) { this.ports.set(port, behavior); }
  fetchFor(leg) {
    return (url, opts = {}) => {
      const u = new URL(url);
      const port = Number(u.port);
      this.fetches.push({ leg, url, port, opts, at: this.clock.now });
      const b = this.ports.get(port) || { kind: 'refuse', delay: 1 };
      return new Promise((resolve, reject) => {
        const fail = () => reject(new TypeError('Failed to fetch'));
        opts.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        if (this.fetchBlocked) return void this.clock.setTimeout(fail, 1);
        if (b.kind === 'stall') return;
        if (b.kind === 'refuse') return void this.clock.setTimeout(fail, b.delay ?? 1);
        const status = b.kind === 'bridge' ? 426 : (b.status ?? 200);
        this.clock.setTimeout(() => resolve({ status, body: { cancel: () => Promise.resolve() } }), 1);
      });
    };
  }
  socketClass(leg) {
    const net = this;
    return class FakeWebSocket {
      constructor(url) {
        this.url = url;
        this.port = Number(String(url).split(':').pop());
        this.leg = leg;
        this.readyState = 0;
        this.createdAt = net.clock.now;
        this.onopen = this.onmessage = this.onerror = this.onclose = null;
        net.sockets.push(this);
        net.dial(this);
      }
      send(data) {
        if (this.readyState !== 1) throw new Error('WebSocket is not open');
        this.server?.receive(this, data);
      }
      close() {
        if (this.readyState >= 2) return;
        this.readyState = 3;
        this.closedAt = net.clock.now;
        this.server?.forget(this);
        net.clock.setTimeout(() => this.onclose?.({}), 0);
      }
    };
  }
  dial(sock) {
    const b = this.ports.get(sock.port) || { kind: 'refuse', delay: 1 };
    if (b.kind === 'stall') return;
    if (b.kind === 'refuse') {
      this.clock.setTimeout(() => {
        if (sock.readyState !== 0) return;
        sock.readyState = 3;
        sock.onerror?.({});
        sock.onclose?.({});
      }, b.delay ?? 1);
      return;
    }
    this.clock.setTimeout(() => {
      if (sock.readyState !== 0) return;
      sock.readyState = 1;
      sock.server = b.bridge;
      sock.onopen?.({});
    }, 1);
  }
  byLeg(leg) { return this.sockets.filter((s) => s.leg === leg); }
}

class FakeBridge {
  constructor(clock, { welcomeDelay = 1, afterWelcome = [] } = {}) {
    this.clock = clock;
    this.welcomeDelay = welcomeDelay;
    this.afterWelcome = afterWelcome;
    this.conns = new Set();       // adopted extension connections
    this.hellos = [];
    this.replaced = 0;            // same-instance replacements: two legs fighting
    this.deaf = new Set();        // half-open: bridge side is gone, client never hears a close
    this.received = [];
  }
  receive(sock, raw) {
    if (this.deaf.has(sock)) return;
    const m = JSON.parse(raw);
    if (m.type === 'hello' && m.role === 'extension') {
      this.hellos.push({ leg: sock.leg, at: this.clock.now, ...m });
      this.clock.setTimeout(() => {
        if (sock.readyState !== 1) return;
        for (const old of this.conns) {
          if (old !== sock && old.instanceId === m.instanceId) { this.replaced++; this.serverClose(old); }
        }
        sock.instanceId = m.instanceId;
        this.conns.add(sock);
        this.push(sock, { type: 'welcome', bridge: '1.4.0', v: '1.3' });
        for (const x of this.afterWelcome) this.push(sock, x);
      }, this.welcomeDelay);
      return;
    }
    if (m.type === 'ping') return this.push(sock, { type: 'pong' });
    this.received.push(m);
  }
  push(sock, msg) {
    this.clock.setTimeout(() => {
      if (sock.readyState === 1 && !this.deaf.has(sock)) sock.onmessage?.({ data: JSON.stringify(msg) });
    }, 0);
  }
  forget(sock) { this.conns.delete(sock); }
  serverClose(sock) {
    this.conns.delete(sock);
    if (sock.readyState >= 2) return;
    sock.readyState = 3;
    this.clock.setTimeout(() => sock.onclose?.({}), 0);
  }
  open() { return [...this.conns].filter((s) => s.readyState === 1); }
}

// ---------- fake chrome.runtime message bus ----------

class Bus {
  constructor() { this.ctxs = new Map(); }
  ctx(name) {
    if (!this.ctxs.has(name)) this.ctxs.set(name, { name, listeners: [] });
    return this.ctxs.get(name);
  }
  runtime(name, extra = {}) {
    const me = this.ctx(name);
    return {
      id: 'hcextid',
      onMessage: { addListener: (fn) => me.listeners.push(fn) },
      sendMessage: (m) => this.send(name, m),
      ...extra,
    };
  }
  send(from, m) {
    return new Promise((resolve, reject) => {
      queueMicrotask(() => {
        const targets = [...this.ctxs.values()].filter((c) => c.name !== from && c.listeners.length);
        if (!targets.length) return reject(new Error('Could not establish connection. Receiving end does not exist.'));
        let answered = false;
        let pending = false;
        const sendResponse = (r) => { if (!answered) { answered = true; resolve(r); } };
        for (const c of targets) {
          for (const fn of c.listeners) {
            if (fn(m, { id: 'hcextid' }, sendResponse) === true) pending = true;
          }
        }
        if (!answered && !pending) resolve(undefined);
      });
    });
  }
}

function loadOffscreen(env) {
  const context = vm.createContext({
    chrome: { runtime: env.bus.runtime('offscreen') },
    WebSocket: env.net.socketClass('offscreen'),
    ...(env.noFetch ? {} : { fetch: env.net.fetchFor('offscreen'), AbortController }),
    setTimeout: env.clock.setTimeout,
    clearTimeout: env.clock.clearTimeout,
    setInterval: env.clock.setInterval,
    clearInterval: env.clock.clearInterval,
    Date: env.clock.Date,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' },
    console,
  });
  vm.runInContext(OFFSCREEN_SRC, context, { filename: 'offscreen.js' });
  return context;
}

function makeEnv({ noFetch = false } = {}) {
  const clock = new Clock();
  const net = new Net(clock);
  const bus = new Bus();
  return { clock, net, bus, noFetch };
}

const T0 = 1_700_000_000_000;
// WebSockets opened to a port that is not a live bridge: each one is a failed
// handshake that Chromium counts toward its throttle.
const failedHandshakes = (env, leg) => env.net.byLeg(leg).filter((s) => {
  const b = env.net.ports.get(s.port);
  return !b || b.kind !== 'bridge';
}).length;

const IDENTITY = { extId: 'hcextid', version: '1.4.0', instanceId: 'inst-1', profileLabel: 'Work', loadedAt: 1, headless: false };

// A stand-in service worker for the offscreen-only tests: answers identity
// (or not), records everything the offscreen document posts.
function stubWorker(env, { identity = () => IDENTITY } = {}) {
  const posts = [];
  env.bus.runtime('sw').onMessage.addListener((m, _s, sendResponse) => {
    if (m?.__hcBridge === 'identity') {
      const r = identity();
      if (r === 'hang') return true;
      sendResponse(r);
      return true;
    }
    posts.push({ at: env.clock.now, ...m });
    return false;
  });
  return posts;
}

const kick = (env) => {
  const started = env.clock.now;
  let reply;
  env.bus.send('sw', { __hcBridge: 'kick' }).then((r) => { reply = { at: env.clock.now - started, ...r }; });
  return () => reply;
};

// ---------- offscreen leg ----------

test('offscreen adopts the first welcome without waiting for a stalled port', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'stall' });
  env.net.set(8900, { kind: 'bridge', bridge });
  env.net.set(8901, { kind: 'stall' });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(100);

  const up = posts.find((p) => p.__hcBridge === 'up');
  assert.ok(up, 'offscreen should report up');
  assert.ok(up.at - T0 < 50, `up should come within a few ms, came after ${up.at - T0} ms`);
  assert.equal(bridge.open().length, 1, 'exactly one extension connection on the bridge');
  assert.equal(failedHandshakes(env, 'offscreen'), 0, 'no WebSocket to ports that did not answer 426');
  assert.deepEqual(env.net.fetches.map((f) => f.port).sort(), [8899, 8900, 8901, 8902, 8903], 'every fixed port checked once');
  assert.equal(bridge.hellos[0].instanceId, 'inst-1', 'hello carries the profile instanceId');
  assert.equal(bridge.hellos[0].profileLabel, 'Work');
});

test('messages right after the welcome are kept and arrive after up, in order', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock, { afterWelcome: [{ type: 'live', sids: ['a'] }, { type: 'cmd', id: 'c1' }] });
  env.net.set(8899, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(50);

  const seq = posts.map((p) => (p.__hcBridge === 'in' ? `in:${p.msg.type}` : p.__hcBridge));
  assert.deepEqual(seq, ['status', 'up', 'in:live', 'in:cmd']);
});

test('only one of two welcoming probes is kept; the other is closed', async () => {
  const env = makeEnv();
  const a = new FakeBridge(env.clock);
  const b = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge: a });
  env.net.set(8902, { kind: 'bridge', bridge: b });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(100);

  assert.equal(a.open().length + b.open().length, 1, 'exactly one adopted socket');
  assert.equal(posts.filter((p) => p.__hcBridge === 'up').length, 1);
});

test('a late local bridge is picked up within the 4 s backoff cap, without waking the worker each round', async () => {
  const env = makeEnv();
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(20_000);

  const rounds = env.net.fetches.length / 5;
  assert.ok(rounds >= 5 && rounds <= 12, `retries should be bounded by backoff, saw ${rounds} rounds in 20 s`);
  assert.equal(env.net.byLeg('offscreen').length, 0, 'no failed WebSocket handshakes while nothing answers 426');
  assert.equal(posts.filter((p) => p.__hcBridge === 'status').length, 1, 'status false is reported once, not every round');

  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  const appeared = env.clock.now;
  await env.clock.advance(5_000);
  const up = posts.find((p) => p.__hcBridge === 'up');
  assert.ok(up, 'should connect once the bridge appears');
  assert.ok(up.at - appeared <= 4_100, `connected ${up.at - appeared} ms after the bridge appeared; the CLI waits only 8 s`);
});

test('kick during a running connect waits for that attempt instead of answering at once', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock, { welcomeDelay: 800 });
  env.net.set(8899, { kind: 'bridge', bridge });
  stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(5);
  const reply = kick(env);
  await env.clock.advance(5);
  assert.equal(reply(), undefined, 'must not answer before the attempt finishes');
  await env.clock.advance(1_000);

  assert.equal(reply()?.connected, true, 'kick reports the result of the joined attempt');
  assert.equal(env.net.fetches.length, 5, 'single flight: one probe round, not two');
  assert.equal(env.net.byLeg('offscreen').length, 1, 'one WebSocket, to the bridge');
});

test('manual kick during backoff connects immediately', async () => {
  const env = makeEnv();
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(12_000);         // backoff is now at its 4 s cap
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  const reply = kick(env);
  await env.clock.advance(50);

  assert.equal(reply()?.connected, true);
  assert.ok(reply().at < 50, `kick should not wait for the retry timer (took ${reply().at} ms)`);
  await env.clock.advance(10_000);
  assert.equal(bridge.open().length, 1, 'the cancelled retry must not open a second connection');
  assert.equal(posts.filter((p) => p.__hcBridge === 'up').length, 1);
});

test('a stale half-open socket does not block reconnect, and its late close does not clobber the winner', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(50);
  const first = bridge.open()[0];
  assert.ok(first);

  bridge.deaf.add(first);                   // the bridge side died; readyState stays 1 here
  env.clock.jump(50_000);                   // nothing heard for longer than the dead line

  const before = posts.length;
  const reply = kick(env);
  await env.clock.advance(50);
  assert.equal(reply()?.connected, true, 'kick replaces the stale socket');
  const second = bridge.open()[0];
  assert.ok(second && second !== first, 'a new socket is the winner');
  assert.equal(first.readyState, 3, 'the stale socket is closed');

  // The old socket's close event fires late; it must not touch the new winner.
  first.onclose?.({});
  await env.clock.advance(5_000);
  const after = posts.slice(before);
  assert.equal(after.filter((p) => p.__hcBridge === 'status' && p.connected === false).length, 0, 'no false disconnect after the new up');
  assert.equal(bridge.open().length, 1);
  assert.equal(bridge.open()[0], second, 'the winner stays');
  assert.equal(env.net.fetches.length, 10, 'exactly one extra probe round');
  assert.equal(env.net.byLeg('offscreen').length, 2);
});

test('the identity request is bounded: a silent worker cannot hang the connect forever', async () => {
  const env = makeEnv();
  let mode = 'hang';
  const posts = stubWorker(env, { identity: () => (mode === 'hang' ? 'hang' : IDENTITY) });
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  loadOffscreen(env);
  const reply = kick(env);
  await env.clock.advance(2_100);

  assert.equal(reply()?.connected, false, 'kick answers once the identity wait times out');
  assert.equal(reply().error, 'identity');
  assert.equal(env.net.byLeg('offscreen').length + env.net.fetches.length, 0, 'no probing without a real identity');

  mode = 'answer';
  await env.clock.advance(6_000);
  assert.ok(posts.some((p) => p.__hcBridge === 'up'), 'connects once the worker answers');
});

test('the watchdog still replaces a half-open connection on its own', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(50);
  const first = bridge.open()[0];
  bridge.deaf.add(first);
  await env.clock.advance(61_000);

  assert.equal(bridge.open().length, 1);
  assert.notEqual(bridge.open()[0], first, 'replaced after three silent heartbeats');
  assert.equal(posts.filter((p) => p.__hcBridge === 'up').length, 2);
});

// ---------- service worker + offscreen together ----------

function memoryArea(onChanged, area) {
  const data = new Map();
  const pick = (keys) => {
    if (keys == null) return Object.fromEntries(data);
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => data.has(k)).map((k) => [k, data.get(k)]));
    return Object.fromEntries(Object.keys(keys).map((k) => [k, data.has(k) ? data.get(k) : keys[k]]));
  };
  return {
    data,
    get: async (keys) => pick(keys),
    set: async (obj) => {
      const changes = {};
      for (const [k, v] of Object.entries(obj)) { changes[k] = { oldValue: data.get(k), newValue: v }; data.set(k, v); }
      for (const fn of onChanged) fn(changes, area);
    },
    remove: async (keys) => { for (const k of [].concat(keys)) data.delete(k); },
  };
}

function permissive() {
  const fn = function () {};
  return new Proxy(fn, {
    get: (_t, prop) => (prop === 'then' ? undefined : permissive()),
    apply: () => Promise.resolve(undefined),
  });
}

function event() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn), fire: (...a) => listeners.map((fn) => fn(...a)) };
}

let importCount = 0;

async function startWorker(env, { offscreen = 'ok', docDelay = 100 } = {}) {
  const onChanged = [];
  const badges = [];
  const ev = { installed: event(), startup: event(), alarm: event() };
  let hasDoc = false;
  const offscreenApi = offscreen === 'missing' ? undefined : {
    hasDocument: async () => hasDoc,
    createDocument: async () => {
      if (offscreen === 'fail') throw new Error('offscreen blocked');
      hasDoc = true;
      // The document's script runs a little after createDocument resolves:
      // a kick sent in between finds no receiver yet.
      env.clock.setTimeout(() => loadOffscreen(env), docDelay);
    },
  };
  const local = memoryArea(onChanged, 'local');
  const session = memoryArea(onChanged, 'session');
  const base = {
    runtime: env.bus.runtime('sw', {
      getManifest: () => ({ version: '1.4.0' }),
      getURL: (p) => `chrome-extension://hcextid/${p}`,
      onInstalled: ev.installed,
      onStartup: ev.startup,
    }),
    storage: { local, session, onChanged: { addListener: (fn) => onChanged.push(fn) } },
    alarms: { create: () => {}, onAlarm: ev.alarm },
    offscreen: offscreenApi,
    action: {
      setBadgeText: ({ text }) => { badges.push({ at: env.clock.now, text }); return Promise.resolve(); },
      setBadgeBackgroundColor: () => Promise.resolve(),
      setTitle: () => Promise.resolve(),
    },
    tabs: new Proxy({ query: async () => [] }, { get: (t, p) => (p in t ? t[p] : permissive()) }),
    i18n: { getMessage: () => '' },
  };
  const chromeApi = new Proxy(base, { get: (t, p) => (p in t ? t[p] : permissive()) });

  const saved = {};
  for (const k of ['chrome', 'WebSocket', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) saved[k] = globalThis[k];
  const savedNow = Date.now;
  globalThis.chrome = chromeApi;
  globalThis.fetch = env.noFetch ? undefined : env.net.fetchFor('sw');
  globalThis.WebSocket = env.net.socketClass('sw');
  globalThis.setTimeout = env.clock.setTimeout;
  globalThis.clearTimeout = env.clock.clearTimeout;
  globalThis.setInterval = env.clock.setInterval;
  globalThis.clearInterval = env.clock.clearInterval;
  Date.now = env.clock.Date.now;
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) globalThis[k] = v;
    Date.now = savedNow;
  };
  try {
    await import(`${BACKGROUND_URL.href}?startup=${++importCount}`);
  } catch (e) {
    restore();
    throw e;
  }
  return { ev, badges, local, restore, badge: () => badges.at(-1)?.text };
}

// Runs a worker scenario with globals patched; always restores them.
async function withWorker(env, opts, body) {
  const w = await startWorker(env, opts);
  try { await body(w); } finally { w.restore(); }
}

test('worker startup: one connection through offscreen, no competing worker socket, green badge', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  env.net.set(8901, { kind: 'stall' });
  await withWorker(env, {}, async (w) => {
    w.ev.startup.fire();
    w.ev.installed.fire({ reason: 'install' });
    await env.clock.advance(3_000);

    assert.equal(env.net.byLeg('sw').length, 0, 'the worker must not open its own socket while offscreen connects');
    assert.equal(bridge.open().length, 1);
    assert.equal(bridge.open()[0].leg, 'offscreen');
    assert.equal(bridge.replaced, 0, 'no same-instance replacement fights');
    assert.equal(w.badge(), '', 'badge is green');
    assert.equal(bridge.hellos[0].instanceId, w.local.data.get('hcInstanceId'), 'offscreen hello uses the profile instanceId');
  });
});

test('worker startup before the bridge exists (Chrome restart, CLI later): no fallback socket, connects once the bridge appears', async () => {
  const env = makeEnv();
  await withWorker(env, {}, async (w) => {
    await env.clock.advance(10_000);
    assert.equal(env.net.byLeg('sw').length, 0, 'offscreen says the bridge is unreachable; the worker does not race it');
    assert.equal(w.badge(), '·');

    const bridge = new FakeBridge(env.clock);
    env.net.set(8900, { kind: 'bridge', bridge });
    const appeared = env.clock.now;
    await env.clock.advance(4_200);
    assert.equal(bridge.open().length, 1, `connected within ${env.clock.now - appeared} ms`);
    assert.equal(w.badge(), '');

    w.ev.alarm.fire({ name: 'hc-keepalive' });
    await env.clock.advance(3_000);
    assert.equal(env.net.byLeg('sw').length, 0, 'alarm with a live offscreen leg opens nothing');
    assert.equal(bridge.replaced, 0);
    assert.equal(bridge.open().length, 1);
  });
});

test('offscreen unavailable: overlapping startup, alarm and manual reconnect share one direct attempt that adopts the first welcome', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'stall' });
  env.net.set(8900, { kind: 'bridge', bridge });
  await withWorker(env, { offscreen: 'missing' }, async (w) => {
    w.ev.startup.fire();
    w.ev.alarm.fire({ name: 'hc-keepalive' });
    let popup;
    env.bus.send('panel', { __hcPopup: 'connect' }).then((r) => { popup = r; });
    await env.clock.advance(100);

    assert.equal(env.net.fetches.filter((f) => f.leg === 'sw').length, 5, 'one probe round for all triggers');
    assert.equal(env.net.byLeg('sw').length, 1, 'one WebSocket, to the port that answered 426');
    assert.equal(bridge.open().length, 1);
    assert.equal(bridge.replaced, 0);
    assert.equal(popup?.connected, true, 'manual reconnect reports connected');
    assert.equal(popup.leg, 'direct');
    assert.equal(w.badge(), '');
    assert.equal(failedHandshakes(env, 'sw'), 0, 'stalled port never gets a WebSocket');
    assert.equal(bridge.hellos[0].instanceId, w.local.data.get('hcInstanceId'));
  });
});

test('offscreen unavailable and the bridge is late: the direct leg retries within the 4 s cap', async () => {
  const env = makeEnv();
  await withWorker(env, { offscreen: 'fail' }, async (w) => {
    await env.clock.advance(15_000);
    const rounds = env.net.fetches.filter((f) => f.leg === 'sw').length / 5;
    assert.ok(rounds >= 3 && rounds <= 10, `bounded retries, saw ${rounds} rounds`);
    assert.equal(env.net.byLeg('sw').length, 0, 'the direct leg does not repeat failing WebSocket probes');
    const bridge = new FakeBridge(env.clock);
    env.net.set(8899, { kind: 'bridge', bridge });
    await env.clock.advance(4_200);
    assert.equal(bridge.open().length, 1);
    assert.equal(w.badge(), '');
  });
});

test('handover: closing the direct leg after offscreen comes up keeps the badge green', async () => {
  const env = makeEnv();
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  await withWorker(env, { offscreen: 'fail' }, async (w) => {
    await env.clock.advance(100);
    const direct = bridge.open()[0];
    assert.equal(direct?.leg, 'sw', 'fallback connected');

    // Offscreen (here a stub document) reports it went down first, then up.
    env.bus.runtime('offscreen');
    await env.bus.send('offscreen', { __hcBridge: 'status', connected: false });
    await env.clock.advance(10);
    assert.equal(w.badge(), '', 'offscreen being down does not grey out a live direct leg');

    await env.bus.send('offscreen', { __hcBridge: 'up', bridge: '1.4.0' });
    await env.clock.advance(100);
    assert.equal(direct.readyState, 3, 'direct leg closed on handover');
    assert.equal(w.badge(), '', 'no grey badge from the closed fallback');
    assert.ok(!w.badges.some((b) => b.at > T0 + 100 && b.text === '·'), 'never flashed grey');
  });
});

// ---------- the HTTP 426 gate ----------

test('real-Chrome scenario: Chrome up 20 s before the bridge, one port accepts and never answers; no failed handshakes, connects within 4 s', async () => {
  const env = makeEnv();
  env.net.set(8901, { kind: 'stall' });
  await withWorker(env, {}, async (w) => {
    await env.clock.advance(20_000);
    const bridge = new FakeBridge(env.clock);
    env.net.set(8899, { kind: 'bridge', bridge });
    const appeared = env.clock.now;
    await env.clock.advance(4_200);

    assert.equal(bridge.open().length, 1, 'connected');
    const at = bridge.hellos[0].at - appeared;
    assert.ok(at <= 4_100, `hello ${at} ms after the bridge appeared`);
    assert.equal(failedHandshakes(env, 'offscreen'), 0, 'offscreen opened no doomed WebSocket');
    assert.equal(failedHandshakes(env, 'sw'), 0, 'worker opened no doomed WebSocket');
    assert.equal(w.badge(), '');
  });
});

test('the gate is a bare loopback GET: fixed ports only, no credentials, no cache, no redirects; non-426 answers get no WebSocket', async () => {
  const env = makeEnv();
  env.net.set(8899, { kind: 'http', status: 200 });     // some other local web server
  env.net.set(8900, { kind: 'http', status: 302 });
  const bridge = new FakeBridge(env.clock);
  env.net.set(8903, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(100);

  assert.ok(posts.some((p) => p.__hcBridge === 'up'));
  assert.deepEqual(env.net.byLeg('offscreen').map((s) => s.port), [8903], 'only the 426 port gets a WebSocket');
  for (const f of env.net.fetches) {
    assert.match(f.url, /^http:\/\/127\.0\.0\.1:(8899|8900|8901|8902|8903)\/$/);
    assert.equal(f.opts.method, 'GET');
    assert.equal(f.opts.credentials, 'omit');
    assert.equal(f.opts.cache, 'no-store');
    assert.equal(f.opts.redirect, 'error');
    assert.equal(f.opts.headers, undefined, 'no extra headers');
    assert.equal(f.opts.body, undefined);
    assert.ok(f.opts.signal, 'bounded by an abort signal');
  }
});

test('a stalled gate is aborted after a bounded wait and the first viable port is not held back by it', async () => {
  const env = makeEnv();
  for (const p of [8899, 8900, 8901, 8902]) env.net.set(p, { kind: 'stall' });
  const bridge = new FakeBridge(env.clock);
  env.net.set(8903, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(20);
  assert.ok(posts.some((p) => p.__hcBridge === 'up'), 'connected before the stalled gates time out');
  const signals = env.net.fetches.filter((f) => f.port !== 8903).map((f) => f.opts.signal);
  assert.ok(signals.every((sg) => sg.aborted), 'pending gate requests are aborted once a winner is adopted');
});

test('without fetch the extension falls back to direct WebSocket probes', async () => {
  const env = makeEnv({ noFetch: true });
  env.net.set(8899, { kind: 'stall' });
  const bridge = new FakeBridge(env.clock);
  env.net.set(8900, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(100);
  assert.ok(posts.some((p) => p.__hcBridge === 'up'));
  assert.equal(env.net.byLeg('offscreen').length, 5, 'all five ports probed by WebSocket');
  assert.equal(bridge.open().length, 1);
});

test('if fetch never gets any HTTP answer, a rate-limited WebSocket round still reaches the bridge; a manual reconnect does it at once', async () => {
  const env = makeEnv();
  env.net.fetchBlocked = true;
  const bridge = new FakeBridge(env.clock);
  env.net.set(8899, { kind: 'bridge', bridge });
  const posts = stubWorker(env);
  loadOffscreen(env);
  await env.clock.advance(30_000);
  assert.equal(env.net.byLeg('offscreen').length, 0, 'no blind WebSocket rounds in the first minute');
  await env.clock.advance(35_000);
  assert.ok(posts.some((p) => p.__hcBridge === 'up'), 'safety-net round connects within about a minute');
  assert.ok(env.net.byLeg('offscreen').length <= 5, 'one blind round, not one per retry');

  const env2 = makeEnv();
  env2.net.fetchBlocked = true;
  const bridge2 = new FakeBridge(env2.clock);
  env2.net.set(8899, { kind: 'bridge', bridge: bridge2 });
  stubWorker(env2);
  loadOffscreen(env2);
  await env2.clock.advance(3_000);
  let reply;
  env2.bus.send('sw', { __hcBridge: 'kick', manual: true }).then((r) => { reply = r; });
  await env2.clock.advance(100);
  assert.equal(reply?.connected, true, 'manual reconnect tries a blind round immediately');
});
