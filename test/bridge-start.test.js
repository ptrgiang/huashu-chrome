// ensureLocalBridge / 启动锁 / BridgeClient 换代的单测。
// 不起真桥、不碰默认端口：桥用一个只会回 welcome 的 ws mock 代替，监听临时端口；
// 配置目录用一次性的 HUASHU_CHROME_HOME。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'huashu-bridge-start-'));
process.env.HUASHU_CHROME_HOME = HOME;
after(() => { try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} });

const { BRIDGE_FILE, LOCK_FILE, LOG_FILE, writeBridgeInfo, newToken } = await import('../src/lib/paths.js');
const { VERSION } = await import('../src/lib/version.js');
const bs = await import('../src/lib/bridge-start.js');
const { BridgeClient, ensureLocalBridge } = await import('../src/lib/rpc.js');

const mocks = new Set();
after(() => { for (const m of mocks) m.close(); });

// 只认 token 的假桥：对的回 welcome，错的按真桥的方式关掉
async function startMock({ version = VERSION, token = newToken(), write = true } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const port = wss.address().port;
  const stats = { hellos: 0 };
  wss.on('connection', (ws) => ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === 'cmd') {
      // 回显，可选延迟：用来制造「在途命令」
      setTimeout(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'res', id: m.id, ok: true, data: { cmd: m.cmd } })); }, m.params?.delay || 0);
      return;
    }
    if (m.type === 'hello' && m.token === token) {
      stats.hellos++;
      ws.send(JSON.stringify({ type: 'welcome', bridge: version, extensionOnline: false }));
    } else ws.close(4001, 'bad token');
  }));
  const info = { port, token, pid: process.pid, version };
  if (write) writeBridgeInfo(info);
  const mock = { info, stats, wss, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); mocks.delete(mock); } };
  mocks.add(mock);
  return mock;
}

async function closedPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function reset() {
  for (const m of [...mocks]) m.close();
  for (const f of [BRIDGE_FILE, LOCK_FILE]) { try { fs.unlinkSync(f); } catch {} }
}

// 记下所有真的发出去的信号（signal 0 只是探活，不算）
function watchSignals() {
  const real = process.kill;
  const sent = [];
  process.kill = function (pid, sig) {
    if (sig !== 0) sent.push({ pid, sig });
    return real.call(process, pid, sig);
  };
  return { sent, restore: () => { process.kill = real; } };
}

// 一个活着、但和桥毫无关系的进程：模拟重启后被复用的 pid
function bystander() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  return child;
}

test('probeBridge: 对的 token 拿到 welcome，错的 token 拒绝且错误里没有 token', async () => {
  reset();
  const m = await startMock();
  const w = await bs.probeBridge(m.info);
  assert.equal(w.type, 'welcome');
  const bad = { ...m.info, token: 'secret-' + newToken() };
  await assert.rejects(bs.probeBridge(bad), (e) => !String(e.message).includes(bad.token) && !String(e.stack).includes(bad.token));
  await assert.rejects(bs.probeBridge({ port: await closedPort(), token: 'x' }));
  await assert.rejects(bs.probeBridge({ port: 'nope', token: 'x' }));
});

test('活着的桥直接复用，不拉新的', async () => {
  reset();
  const m = await startMock();
  let launches = 0;
  const r = await bs.ensureBridgeWith({ timeoutMs: 2000, launch: () => { launches++; return null; } });
  assert.equal(r.info.token, m.info.token);
  assert.equal(launches, 0);
  // 公共入口：桥在线时同样只握手、不 spawn
  const info = await ensureLocalBridge({ timeoutMs: 2000 });
  assert.equal(info.port, m.info.port);
  assert.equal(info.token, m.info.token);
});

test('陈旧的 bridge.json（端口没人、pid 被复用）：不发信号，拉新桥后返回新信息', async () => {
  reset();
  const other = bystander();
  try {
    writeBridgeInfo({ port: await closedPort(), token: newToken(), pid: other.pid, version: '0.0.1' });
    const sig = watchSignals();
    let fresh;
    let launches = 0;
    try {
      const r = await bs.ensureBridgeWith({
        timeoutMs: 3000,
        launch: () => { launches++; startMock().then((m) => { fresh = m; }); return { handle: null, child: { exited: false } }; },
      });
      assert.equal(r.info.token, fresh.info.token);
    } finally { sig.restore(); }
    assert.equal(launches, 1);
    assert.deepEqual(sig.sent, [], '不能对文件里的 pid 发信号');
    assert.equal(other.exitCode, null, '无关进程必须还活着');
  } finally { other.kill(); }
});

test('起不来时有限次重试，最后给通用错误', async () => {
  reset();
  const token = newToken();
  writeBridgeInfo({ port: await closedPort(), token, pid: 999999 });
  let launches = 0;
  const t0 = Date.now();
  await assert.rejects(
    bs.ensureBridgeWith({ timeoutMs: 800, launch: () => { launches++; return { handle: null, child: { exited: true } }; } }),
    (e) => e.code === bs.BRIDGE_UNAVAILABLE && !e.message.includes(token),
  );
  assert.ok(Date.now() - t0 < 2500, '超时要守住');
  assert.ok(launches >= 1 && launches <= 3, `重试有上限，实际 ${launches}`);
});

test('并发 ensure 只 spawn 一次，就绪后释放锁', async () => {
  reset();
  let spawns = 0;
  const spawnBridge = () => {
    spawns++;
    setTimeout(() => startMock(), 150);
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  };
  const launch = () => bs.launchWithLock({ spawnBridge });
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => bs.ensureBridgeWith({ timeoutMs: 3000, launch })));
  assert.equal(spawns, 1);
  assert.equal(a.info.token, b.info.token);
  assert.equal(b.info.token, c.info.token);
  assert.equal(fs.existsSync(LOCK_FILE), false, '就绪后锁要放掉');
});

test('启动锁：活主人挡住别人；主人和子进程都死了或锁太老就作废；只删自己的锁', async () => {
  reset();
  const h = bs.acquireLaunchLock();
  assert.ok(h);
  assert.equal(bs.acquireLaunchLock(), null, '主人还活着（就是本进程）');
  bs.releaseLaunchLock(h);
  assert.equal(fs.existsSync(LOCK_FILE), false);

  // 父进程秒退、子进程也没起来：锁立刻作废，不用干等
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => dead.once('exit', r));
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: dead.pid, child: dead.pid, nonce: 'old', at: Date.now() }));
  const h2 = bs.acquireLaunchLock();
  assert.ok(h2, '主人和子进程都不在了');
  bs.releaseLaunchLock(h2);

  // 主人看似活着（pid 复用），但锁已经很老
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, child: null, nonce: 'old', at: 0 }));
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(LOCK_FILE, old, old);
  const h3 = bs.acquireLaunchLock();
  assert.ok(h3, '过期的锁要能抢');

  // 锁被别人接管后，旧句柄的释放不能删掉别人的锁
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, child: null, nonce: 'someone-else', at: Date.now() }));
  bs.releaseLaunchLock(h3);
  assert.equal(fs.existsSync(LOCK_FILE), true);
  fs.unlinkSync(LOCK_FILE);
});

test('spawnBridgeProcess：隐藏窗口、脱离父进程，日志句柄在父进程里关掉', () => {
  reset();
  let seen;
  const fake = (cmd, args, opts) => { seen = { cmd, args, opts }; return new EventEmitter(); };
  bs.spawnBridgeProcess(fake);
  assert.equal(seen.cmd, process.execPath);
  assert.deepEqual(seen.args.slice(-1), ['bridge']);
  assert.equal(seen.opts.detached, true);
  assert.equal(seen.opts.windowsHide, true);
  const fd = seen.opts.stdio[1];
  assert.throws(() => fs.fstatSync(fd), /EBADF/, '父进程的日志 fd 要关掉');
  assert.ok(fs.existsSync(LOG_FILE));
});

test('tryStartBridge：子进程退出（起不来）就放锁', () => {
  reset();
  const child = new EventEmitter();
  child.pid = process.pid;
  child.unref = () => {};
  assert.equal(bs.tryStartBridge({ spawnBridge: () => child }), true);
  assert.equal(JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')).child, process.pid, '锁里记着子进程');
  assert.equal(bs.tryStartBridge({ spawnBridge: () => child }), false, '锁还在，别人不再 spawn');
  child.emit('exit', 3);
  assert.equal(fs.existsSync(LOCK_FILE), false);
});

test('BridgeClient：握手验证过的旧桥会被换掉', async () => {
  reset();
  // 旧桥跑在一个子进程里，bridge.json 里的 pid 就是它
  const token = newToken();
  const script = `
    const { WebSocketServer } = require('ws');
    const fs = require('fs'); const path = require('path');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () => {
      fs.writeFileSync(path.join(process.env.HUASHU_CHROME_HOME, 'bridge.json'),
        JSON.stringify({ port: wss.address().port, token: process.env.T, pid: process.pid, version: '0.0.1' }));
      process.stdout.write('ready');
    });
    wss.on('connection', (ws) => ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.token === process.env.T) ws.send(JSON.stringify({ type: 'welcome', bridge: '0.0.1' })); else ws.close(4001);
    }));`;
  const old = spawn(process.execPath, ['-e', script], { cwd: ROOT, env: { ...process.env, T: token }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  await new Promise((r) => old.stdout.once('data', r));
  const gone = new Promise((r) => old.once('exit', r));
  let launches = 0;
  const c = new BridgeClient({ client: 'test', sessionId: 'bridge-start-test' });
  try {
    await c.connect({ timeoutMs: 5000, launch: () => { launches++; startMock(); return { handle: null, child: { exited: false } }; } });
    await gone;
    assert.equal(launches, 1);
    assert.ok(c.ws, '连上了新桥');
    assert.notEqual(JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8')).token, token, 'bridge.json 换成了新桥');
  } finally {
    c.close();
    if (old.exitCode === null) old.kill();
  }
});

test('BridgeClient：没验证过的旧版本元数据，绝不对里面的 pid 发信号', async () => {
  reset();
  const other = bystander();
  const sig = watchSignals();
  const c = new BridgeClient({ client: 'test', sessionId: 'bridge-start-test-2' });
  try {
    writeBridgeInfo({ port: await closedPort(), token: newToken(), pid: other.pid, version: '0.0.1' });
    await c.connect({ timeoutMs: 3000, launch: () => { startMock(); return { handle: null, child: { exited: false } }; } });
    assert.ok(c.ws);
    assert.deepEqual(sig.sent, []);
    assert.equal(other.exitCode, null);
  } finally {
    sig.restore();
    c.close();
    other.kill();
  }
});

const noLaunch = () => null;

test('BridgeClient：同一实例并发 connect / call 只握一次手', async () => {
  reset();
  const m = await startMock();
  const c = new BridgeClient({ client: 'test', sessionId: 'bridge-start-sf' });
  try {
    const p = c.connect({ timeoutMs: 3000, launch: noLaunch });
    assert.equal(c.identify('other'), false, '连接中不能再改身份');
    const [a, b] = await Promise.all([p, c.connect({ timeoutMs: 3000, launch: noLaunch })]);
    assert.equal(a, c);
    assert.equal(b, c);
    const res = await Promise.all([c.call('x'), c.call('y'), c.call('z')]);
    assert.deepEqual(res.map((r) => r.cmd), ['x', 'y', 'z']);
    assert.equal(m.stats.hellos, 1);
    assert.equal(m.wss.clients.size, 1, '只留一条连接');
  } finally { c.close(); }
});

test('BridgeClient：并发的首个 call（预热刚结束）也只握一次手', async () => {
  reset();
  const m = await startMock();
  const c = new BridgeClient({ client: 'test', sessionId: 'bridge-start-sf2' });
  try {
    // call() 内部用默认 connect，桥在线所以不会走到 launch
    const res = await Promise.all([c.call('a'), c.call('b'), c.call('c')]);
    assert.deepEqual(res.map((r) => r.cmd), ['a', 'b', 'c']);
    assert.equal(m.stats.hellos, 1);
  } finally { c.close(); }
});

test('BridgeClient：被替换的旧连接晚到的 close 不连累新连接上的命令', async () => {
  reset();
  await startMock();
  const c = new BridgeClient({ client: 'test', sessionId: 'bridge-start-stale' });
  try {
    await c.connect({ timeoutMs: 3000, launch: noLaunch });
    const old = c.ws;
    const a = c.call('slow-old', { delay: 400 });
    old.close(); // 进入 CLOSING，close 事件稍后才到
    const b = c.call('new', { delay: 200 });
    await assert.rejects(a, /断开/, '旧连接上的命令判失败');
    assert.deepEqual(await b, { cmd: 'new' }, '新连接上的命令不受旧连接 close 影响');
    assert.notEqual(c.ws, old);
  } finally { c.close(); }
});

test('BridgeClient：连接中 close()，不留下没人管的连接', async () => {
  reset();
  const m = await startMock();
  const c = new BridgeClient({ client: 'test', sessionId: 'bridge-start-close' });
  const p = c.connect({ timeoutMs: 3000, launch: noLaunch });
  c.close();
  await assert.rejects(p);
  assert.equal(c.ws, null);
  for (let i = 0; i < 20 && m.wss.clients.size; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(m.wss.clients.size, 0);
});
