// 确保本机有一个「验证过」的桥：bridge.json 说的不算，token 握手拿到 welcome 才算。
//
// 为什么不信 bridge.json：它是上一个桥留下的。重启机器、桥被 kill -9、崩溃，
// 文件都还在，里面的 pid 可能已经被别的进程复用、端口可能被别的程序占着。
// 以前 doctor 拿 process.kill(pid, 0) 判活，pid 被复用时就是一个假绿；更糟的是
// 换代时直接对文件里的 pid 发 SIGTERM——那可能是一个毫不相干的进程。
// 这里的原则：只有用文件里的 token 在 loopback 上握手成功，才认这个桥，也才认它的 pid。
//
// 启动权用排它锁收敛（N 个会话可能同时冷启动）。锁里记着持锁进程和它拉起的子进程，
// 父进程秒退（CLI install / doctor）也不会让锁卡死 30 秒：两者都不在了，锁就作废。
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { LOCK_FILE, LOG_FILE, readBridgeInfo, ensureHome } from './paths.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');

const LOCK_STALE_MS = 15000;    // 锁最长有效期：正常启动远小于 1 秒
const LOCK_EMPTY_GRACE_MS = 2000; // 刚建还没来得及写内容的锁
const LOCK_HOLD_MS = 10000;     // tryStartBridge（同步、不等就绪）最多替子进程占锁这么久
const VERIFY_MS = 1500;         // 单次握手上限
const RECHECK_FAILED_MS = 1000; // 同一份验证失败的元数据，多久后再试一次
const MAX_LAUNCHES = 3;         // 一次 ensure 里最多拉几次
const POLL_MS = 150;

export const BRIDGE_UNAVAILABLE = 'BRIDGE_UNAVAILABLE';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 文件里的东西长得像不像一个桥的连接信息。不判活，只判形状。 */
export function isBridgeInfo(info) {
  return !!info && typeof info === 'object'
    && Number.isInteger(info.port) && info.port > 0 && info.port < 65536
    && typeof info.token === 'string' && info.token.length > 0;
}

// 只用来判断「锁的主人还在不在」。信号 0 不投递任何东西；pid 被复用时会误判成活着，
// 那就退回按锁的年龄判，最多多等 LOCK_STALE_MS。
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * 用 token 在 loopback 上握手，拿到 welcome 才 resolve(welcome)。
 * 错误信息一律通用，不带 token。用 ws 依赖：Node 20 没有稳定的全局 WebSocket，
 * 而且 ws 客户端默认不发 Origin——桥正是靠这点区分 agent 和扩展。
 */
export function probeBridge(info, { timeoutMs = VERIFY_MS, client = 'probe' } = {}) {
  return new Promise((resolve, reject) => {
    if (!isBridgeInfo(info)) return reject(new Error('invalid bridge metadata'));
    let settled = false;
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}`, { handshakeTimeout: timeoutMs });
    const finish = (err, welcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.removeAllListeners('message'); ws.terminate(); } catch { /* 已经断了 */ }
      err ? reject(new Error('bridge handshake failed')) : resolve(welcome);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    ws.on('error', () => finish(true));
    ws.on('close', () => finish(true));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: info.token, client, v: 1 })));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return finish(true); }
      msg?.type === 'welcome' ? finish(null, msg) : finish(true);
    });
  });
}

// ---- 启动锁 ----

function readLock() {
  let st;
  try { st = fs.statSync(LOCK_FILE); } catch { return null; }
  let body = null;
  try { body = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { /* 空的或写了一半 */ }
  return { mtimeMs: st.mtimeMs, body };
}

function lockIsStale(lock, now = Date.now()) {
  const age = now - lock.mtimeMs;
  const b = lock.body;
  if (!b || typeof b !== 'object') return age > LOCK_EMPTY_GRACE_MS;
  if (age > LOCK_STALE_MS || age < -LOCK_STALE_MS) return true; // 时钟被拨过也算
  if (pidAlive(b.pid)) return false;
  if (pidAlive(b.child)) return false;
  return true; // 持锁进程和它拉起的桥都不在了
}

/** 抢锁。成功返回句柄 { fd, nonce }，失败返回 null。不抛。 */
export function acquireLaunchLock() {
  ensureHome();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx', 0o600); // O_EXCL：只有一个进程能建成功
      const handle = { fd, nonce: crypto.randomBytes(12).toString('hex'), at: Date.now(), child: null };
      writeLockBody(handle);
      return handle;
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
    }
    const lock = readLock();
    if (!lock) continue; // 刚被释放，再抢一次
    if (!lockIsStale(lock)) return null;
    // 删之前再看一眼还是不是刚才判死的那把，缩小「把别人刚建的新锁删掉」的窗口。
    // 就算真撞上，后果也只是多拉一个桥，它会因 EADDRINUSE 退出、不写 bridge.json。
    const again = readLock();
    if (!again || again.mtimeMs !== lock.mtimeMs || again.body?.nonce !== lock.body?.nonce) continue;
    try { fs.unlinkSync(LOCK_FILE); } catch { /* 别人已经删了 */ }
  }
  return null;
}

function writeLockBody(handle) {
  const body = JSON.stringify({ pid: process.pid, child: handle.child, nonce: handle.nonce, at: handle.at });
  try {
    if (handle.fd != null) {
      fs.ftruncateSync(handle.fd, 0);
      fs.writeSync(handle.fd, body, 0);
    }
  } catch { /* 锁内容写不进去也不致命：按年龄过期 */ }
}

/** 只删自己那把锁：nonce 对不上说明已经被判过期、换了主人，不能动。 */
export function releaseLaunchLock(handle) {
  if (!handle || handle.released) return;
  handle.released = true;
  if (handle.fd != null) { try { fs.closeSync(handle.fd); } catch {} handle.fd = null; }
  const lock = readLock();
  if (lock?.body?.nonce === handle.nonce) { try { fs.unlinkSync(LOCK_FILE); } catch {} }
}

// ---- 拉起 ----

/** 真正 spawn 桥进程。spawnImpl 只给测试注入。 */
export function spawnBridgeProcess(spawnImpl = spawn) {
  let out;
  try {
    out = fs.openSync(LOG_FILE, 'a');
    return spawnImpl(process.execPath, [CLI, 'bridge'], {
      detached: true,
      windowsHide: true, // Windows 上 detached 会弹一个控制台窗口
      stdio: ['ignore', out, out],
    });
  } finally {
    // 子进程拿到的是自己那份句柄，父进程这份用完就关，别一直漏着
    if (out !== undefined) { try { fs.closeSync(out); } catch {} }
  }
}

/** 持锁拉起一个桥。返回 { handle, child } 或 null（没抢到锁 / spawn 失败）。 */
export function launchWithLock({ spawnBridge = spawnBridgeProcess } = {}) {
  const handle = acquireLaunchLock();
  if (!handle) return null;
  let child;
  try {
    child = spawnBridge();
  } catch {
    releaseLaunchLock(handle);
    return null;
  }
  if (child && Number.isInteger(child.pid)) { handle.child = child.pid; writeLockBody(handle); }
  // 锁内容写完就关 fd：之后靠 nonce 认领，父进程秒退也不留句柄
  if (handle.fd != null) { try { fs.closeSync(handle.fd); } catch {} handle.fd = null; }
  if (child) {
    child.exited = false;
    child.once?.('error', () => { child.exited = true; });
    child.once?.('exit', () => { child.exited = true; });
    child.unref?.();
  }
  return { handle, child };
}

/**
 * 老接口：抢到锁就 spawn，返回是否真的拉了。不等就绪。
 * 锁在子进程退出（起不来）或 LOCK_HOLD_MS 后释放；父进程先走了，锁里记的子进程 pid
 * 让别人能判断它是不是还在启动中。
 */
export function tryStartBridge(opts) {
  const r = launchWithLock(opts);
  if (!r) return false;
  const release = () => releaseLaunchLock(r.handle);
  r.child?.once?.('exit', release);
  r.child?.once?.('error', release);
  setTimeout(release, LOCK_HOLD_MS).unref?.();
  return true;
}

/**
 * 核心循环。verify 负责「拿 info 握手」，成功返回任意值（BridgeClient 传自己的 open，
 * 这样验证用的连接就是会话连接，不用多握一次）。
 * 返回 { info, welcome }；超时抛通用错误（code BRIDGE_UNAVAILABLE），不含 token。
 */
export async function ensureBridgeWith({ timeoutMs = 8000, verify = (i, ms) => probeBridge(i, { timeoutMs: ms }), launch = launchWithLock } = {}) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let held = null;     // 本次 ensure 自己拉起时持有的锁
  let launches = 0;
  let failed = null;   // { token, at }：最近一次握手失败的元数据
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const info = readBridgeInfo();
      if (isBridgeInfo(info) && !(failed && failed.token === info.token && Date.now() - failed.at < RECHECK_FAILED_MS)) {
        try {
          const welcome = await verify(info, Math.min(VERIFY_MS, left));
          return { info, welcome };
        } catch {
          failed = { token: info.token, at: Date.now() };
        }
      }
      // 自己拉的那个死了（多半端口被占、或起不来）：放锁，允许有限次重试
      if (held && (!held.child || held.child.exited)) { releaseLaunchLock(held.handle); held = null; }
      if (!held && launches < MAX_LAUNCHES && deadline - Date.now() > 0) {
        const r = launch();
        if (r) { held = r; launches++; }
      }
      const wait = Math.min(POLL_MS, deadline - Date.now());
      if (wait > 0) await sleep(wait);
    }
  } finally {
    if (held) releaseLaunchLock(held.handle);
  }
  throw Object.assign(new Error('huashu-chrome bridge is not available'), { code: BRIDGE_UNAVAILABLE });
}

// 同进程并发的 ensureLocalBridge 共用一次尝试（install / doctor / MCP 预热可能叠在一起）
let inflight = null;

/** 解析为验证过的 bridge.json 内容 { port, pid, token, version, ... }。 */
export function ensureLocalBridge({ timeoutMs = 8000 } = {}) {
  if (!inflight) {
    inflight = ensureBridgeWith({ timeoutMs }).then((r) => r.info).finally(() => { inflight = null; });
  }
  return inflight;
}
