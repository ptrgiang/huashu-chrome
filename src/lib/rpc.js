// MCP server 侧的桥客户端：确保桥活着（不在就拉起），连上，发 cmd 收 res。
//
// 「确保桥活着」是这里最容易写错的地方：N 个 agent 会话可能同时冷启动，
// 都发现桥没跑、都去 spawn，就会有 N-1 个进程撞 EADDRINUSE 后死掉，
// 顺带把 bridge.json 里的 token 写乱。用排它文件锁把启动权收敛到一个进程。
import fs from 'node:fs';
import WebSocket from 'ws';
import { BRIDGE_FILE, readBridgeInfo } from './paths.js';
import { VERSION } from './version.js';
import { cmpVersion } from '../../extension/compat.js';
import { ensureBridgeWith, ensureLocalBridge, tryStartBridge, probeBridge, BRIDGE_UNAVAILABLE } from './bridge-start.js';

// 启动/验证逻辑在 bridge-start.js；这里转出去，老的 import 路径不变
export { ensureLocalBridge, tryStartBridge, BRIDGE_UNAVAILABLE };

// 会话身份。扩展用它认领「我的受控标签页」，所以它必须比桥活得久——
// 桥会因为版本换代、空闲自杀、崩溃而重启，而每次重启都会让桥自己的连接序号
// 从 1 重新数起。以前拿那个序号当身份，结果是：桥一重启，所有会话的受控标签页
// 集体丢失，然后各自去继承「最近被谁碰过的那个 tab」——两个 agent 撞进同一个
// 页面，或者莫名其妙落在一个陌生页面上。实测一晚上桥重启 38 次。
//
// 用父进程 pid：同一个 Claude Code 窗口里 MCP server 重启也不变，
// 不同窗口天然互异，而且不需要落盘。pid 被系统回收复用时会跟一个早已结束的
// 会话撞号——但那个会话已经不在线，它的标签页本来就该可被继承，
// 撞上的后果和今天的默认行为一样，不额外制造问题。
function makeSessionId(client) {
  const ppid = process.ppid;
  if (!ppid || ppid <= 1) return `${client}:r${Math.random().toString(36).slice(2, 10)}`;
  return `${client}:p${ppid}`;
}

export class BridgeClient {
  // sessionId 可以由调用方指定：宿主如果自己有一个稳定的会话标识，那个比
  // 从 ppid 猜出来的更准。不指定就用默认那套。
  constructor({ client = 'unknown', sessionId, label } = {}) {
    this.client = client;
    this.label = label;
    this.pinnedSid = !!sessionId;
    this.sessionId = sessionId || makeSessionId(client);
    this.ws = null;
    this.connecting = null; // 进行中的 connect：同一实例的并发调用共用它
    this.gen = 0;           // close() 一次加一，让关闭前发起的 connect 作废
    this.seq = 0;
    this.waiting = new Map();
    this.extensionOnline = false;
    this.onEvent = () => {};
  }

  // 宿主的真名要到 MCP initialize 之后才知道（见 src/lib/host.js），而桥要到
  // 第一条命令才连——中间这段窗口允许改口。连上之后 sid 已经在扩展那边认领了
  // 标签页，再改就是换了个人，所以连上后一律拒绝。
  identify(client, label) {
    if (this.ws || this.connecting) return false;
    this.client = client;
    this.label = label;
    if (!this.pinnedSid) this.sessionId = makeSessionId(client);
    return true;
  }

  // 同一实例单飞：MCP 预热刚结束、几个工具调用同时进来时，以前每个都看到 ws 还是 null，
  // 各自握手一条连接，后来的覆盖前面的，被丢下的那条一断就把别人的在途命令全判失败。
  // launch 只给测试注入（避免真去拉默认端口上的桥），平时不传
  connect(opts = {}) {
    if (this.#live()) return Promise.resolve(this);
    if (!this.connecting) {
      this.connecting = this.#connect(opts).finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  #live() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  async #connect({ timeoutMs = 15000, launch } = {}) {
    const gen = this.gen;
    if (this.ws) this.#detach(); // 半死不活的旧连接（CLOSING）：先放掉，它的在途命令照常判失败
    const deadline = Date.now() + timeoutMs;
    let replaced = false;
    while (Date.now() < deadline && gen === this.gen) {
      let r;
      try {
        // 验证用的握手就是会话连接本身：拿到 welcome 才算桥活着，bridge.json 只是线索
        r = await ensureBridgeWith({ timeoutMs: deadline - Date.now(), verify: (info, ms) => this.#open(info, ms), ...(launch ? { launch } : {}) });
      } catch {
        break;
      }
      // 桥是长驻单例：它一旦起来就再也不会读磁盘上的代码。用户 npm update 之后
      // 老桥还在跑老逻辑，症状是「新版本的修复没生效」，而且不报错。
      // 版本对不上就当场换掉——这是唯一能自动发现的时机。
      // 只换**比自己旧**的桥。以前是「不一样就换」：同一台机器上 npx 拉的旧版和本地仓库的
      // 新版各连一个 agent，两边每次重连都把对方的桥杀掉，所有会话一起断。新桥兼容旧客户端，
      // 让最新的那个留下来。
      // 只在 token 握手通过之后才换：那说明这份 bridge.json 就是正在监听的桥写的，
      // 里面的 pid 才可信。没验证过的 pid（重启后被复用的）绝不发信号。
      const running = typeof r.welcome?.bridge === 'string' ? r.welcome.bridge : r.info.version;
      if (!replaced && running && shouldReplaceBridge(running)) {
        replaced = true;
        this.#detach();
        if (stopBridge(r.info)) await waitUntilGone(r.info, deadline);
        continue;
      }
      // 等握手的时候被 close() 了：别留一条没人管的连接把进程吊住
      if (gen !== this.gen) {
        this.#detach();
        throw new Error('客户端已关闭');
      }
      return this;
    }
    throw new Error('连不上 huashu-chrome 桥。跑 `huashu-chrome doctor` 看看哪儿卡住了');
  }

  // 用 ws 依赖而不是全局 WebSocket：Node 20 没有稳定的全局实现。
  // ws 客户端默认不发 Origin 头 —— 桥正是靠这一点区分 agent 和扩展。
  #open(info, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}`, { handshakeTimeout: timeoutMs });
      let done = false;
      const fail = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        try { ws.terminate(); } catch { /* 已经断了 */ }
        reject(new Error('桥连接失败'));
      };
      const t = setTimeout(fail, timeoutMs);

      ws.onerror = fail;
      ws.onclose = fail;
      ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: info.token, client: this.client, label: this.label, sessionId: this.sessionId, v: 1 }));
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch { return fail(); }
        if (msg?.type !== 'welcome') return fail();
        done = true;
        clearTimeout(t);
        if (this.ws && this.ws !== ws) this.#detach();
        this.ws = ws;
        this.extensionOnline = !!msg.extensionOnline;
        this.extensionVersion = msg.extensionVersion;
        this.versionMismatch = !!msg.versionMismatch;
        this.extensionProtocol = msg.extensionProtocol;
        ws.onmessage = (e2) => { try { this.#dispatch(JSON.parse(String(e2.data))); } catch { /* 坏帧丢掉 */ } };
        // 只判这条连接上发出去的命令。被替换掉的旧连接晚到的 close 不能连累新连接上的命令
        ws.onclose = () => { if (this.ws === ws) this.ws = null; this.#failAll('桥连接已断开', ws); };
        ws.onerror = () => {};
        resolve(msg);
      };
    });
  }

  // 放掉当前连接（换代、或被新连接取代）。挂在它上面的在途命令回不来了，就地判失败；
  // 别的连接上的命令不动。
  #detach() {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onclose = null;
    ws.onmessage = null;
    ws.onerror = () => {};
    try { ws.terminate(); } catch { /* 已经断了 */ }
    this.#failAll('桥连接已断开', ws);
  }

  #dispatch(msg) {
    if (msg.type === 'res') {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      clearTimeout(w.timer);
      msg.ok ? w.resolve(msg.data ?? {}) : w.reject(Object.assign(new Error(msg.error?.message || '命令失败'), { code: msg.error?.code || 'INTERNAL' }));
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'extension_online') this.extensionOnline = true;
      if (msg.event === 'extension_offline') this.extensionOnline = false;
      this.onEvent(msg);
    }
  }

  // 主动断开。少了这个方法，进程会被一条开着的 WebSocket 一直吊着不退出——
  // 测试跑完不返回、MCP server 关不干净，都是这个原因。
  close() {
    this.gen++;
    this.#failAll('客户端主动关闭');
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try { ws.close(1000, 'bye'); } catch { /* 已经断了 */ }
    }
  }

  // onlyWs 给定时只判那条连接上发出的命令
  #failAll(reason, onlyWs) {
    for (const [id, w] of this.waiting) {
      if (onlyWs && w.ws !== onlyWs) continue;
      clearTimeout(w.timer);
      this.waiting.delete(id);
      w.reject(Object.assign(new Error(reason), { code: 'INTERNAL' }));
    }
  }

  // 桥侧已有 30s 超时兜底；这里的 35s 只防「桥自己也没了」的情况
  async call(cmd, params = {}, { tabId, timeoutMs = 35000 } = {}) {
    if (!this.#live()) await this.connect();
    const ws = this.ws;
    // 刚连上又断了（桥换代的瞬间）：报一个干净的错，别在 null 上 send
    if (!ws || ws.readyState !== WebSocket.OPEN) throw Object.assign(new Error('桥连接已断开'), { code: 'INTERNAL' });
    const id = 'c' + ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(Object.assign(new Error('桥无响应'), { code: 'TIMEOUT' }));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer, ws });
      // 桥侧也要知道这条命令能等多久，否则它按默认 30s 就把慢命令判死了
      try {
        ws.send(JSON.stringify({ type: 'cmd', id, cmd, params, tabId, timeout: timeoutMs - 3000 }));
      } catch {
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(Object.assign(new Error('桥连接已断开'), { code: 'INTERNAL' }));
      }
    });
  }
}

/** 桥比本进程旧才换；一样或更新都留着（新桥向下兼容旧客户端）。 */
export function shouldReplaceBridge(bridgeVersion, mine = VERSION) {
  return cmpVersion(bridgeVersion, mine) < 0;
}

// 停掉旧桥。发的是 SIGTERM——桥收到会先把在途命令回成错误再退，不会让 agent 干等到超时。
// 调用方负责先用 token 握手验证过 info（见 connect）；这里再确认 bridge.json 仍指着
// 同一个桥（pid 和 token 都对得上），否则不发信号、也不删文件——别的进程可能已经
// 把它换成了新桥，文件里的 pid 也可能早被复用。
export function stopBridge(info) {
  if (!Number.isInteger(info?.pid) || info.pid <= 0 || info.pid === process.pid) return false;
  const cur = readBridgeInfo();
  if (!cur || cur.pid !== info.pid || cur.token !== info.token) return false;
  try {
    process.kill(info.pid, 'SIGTERM');
  } catch {
    return false; // 早就死了
  }
  const still = readBridgeInfo();
  if (still && still.pid === info.pid && still.token === info.token) { try { fs.unlinkSync(BRIDGE_FILE); } catch {} }
  return true;
}

// 等被换掉的桥真的让出端口，再去拉新的——太早拉，新桥撞 EADDRINUSE 白死一次
async function waitUntilGone(info, deadline) {
  const until = Math.min(deadline, Date.now() + 2500);
  while (Date.now() < until) {
    try { await probeBridge(info, { timeoutMs: 300 }); } catch { return; }
    await sleep(100);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
